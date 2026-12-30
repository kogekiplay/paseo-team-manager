import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import type {
  SwarmDashboardOtherAgent,
  SwarmDashboardProjectionV1,
  SwarmPoolMutateInput,
  SwarmPoolProjection,
  SwarmRoleKind,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import { MAX_MEMBER_CONCURRENCY } from "../shared/member-concurrency.ts";
import {
  formatLocalTimeHHMM,
  resolveSwarmRoleIconName,
  type BoardAgentDisplayMap,
} from "./swarm-board-model.ts";
import {
  createSwarmPoolOperationId,
  resolveSwarmWorkerPauseReason,
  type SwarmDashboardLayoutMode,
} from "./swarm-dashboard-model.ts";
import {
  buildOfficialMembersModel,
  buildOtherAgentsModel,
  buildSwarmPoolScaleInput,
  SWARM_OTHER_AGENTS_DEFAULT_PREVIEW_LIMIT,
  type BuildSwarmPoolScaleInputParams,
  type SwarmMemberHistoryTask,
  type SwarmMemberItem,
  type SwarmMemberStatusBadge,
  type SwarmOtherAgentItem,
  type SwarmOtherAgentStatusBadge,
  type SwarmPoolRoleStats,
  type SwarmPoolWorkerItem,
  type SwarmWorkerPoolModel,
} from "./swarm-members-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

type PluginTheme = PluginSurfaceProps["theme"];
type SwarmTranslator = ReturnType<typeof useSwarmTranslator>;

function useSwarmTranslator() {
  return useTranslation(swarmMessages).t;
}

export type SwarmAuthorizationDecision =
  | "approve_authorization"
  | "reject_authorization";

export interface SwarmMembersViewProps {
  readonly board?: WorkspaceSwarmBoardSummary | null;
  readonly dashboard?: SwarmDashboardProjectionV1 | null;
  readonly rootCommanderId?: string | null;
  readonly currentWorkspaceId?: string | null;
  readonly agentDisplayPartsById?: BoardAgentDisplayMap | null;
  readonly agentLabelById?: ReadonlyMap<string, string> | null;
  readonly focusedMemberId?: string | null;
  readonly scrollTargetMemberId?: string | null;
  readonly scrollRequestSeq?: number;
  readonly onScrollMemberHandled?: (seq: number) => void;
  readonly onRequestExternalScroll?: (offsetYInMembers: number) => boolean;
  readonly externalScrollLayoutVersion?: number;
  readonly layoutMode?: SwarmDashboardLayoutMode;
  readonly directoryRevoked?: boolean;
  readonly isLegacyServer?: boolean;
  /**
   * The run's worker pool. Pass `pool` from the activity store's snapshot, since
   * the copy on `dashboard` can be older. Without it, the view stays as in v0.21.
   */
  readonly pool?: SwarmPoolProjection | null;
  /** The run `pool` belongs to. Set both, or leave both out to use the run of `board`. */
  readonly runId?: string | null;
  readonly generation?: number | null;
  /** Sends new worker targets. Without it, the pool is read-only. */
  readonly onScalePool?: (
    input: SwarmPoolMutateInput,
  ) => Promise<unknown> | void;
  /**
   * Approves or rejects a worker that waits for the user's authorization. Without
   * it, the worker only shows why it waits.
   */
  readonly onDecideAuthorization?: (
    workerId: string,
    decision: SwarmAuthorizationDecision,
  ) => Promise<unknown> | void;
  /** Locks every pool control while a change is on its way. */
  readonly poolActionPending?: boolean;
  /** The decision on its way. Set it along with `poolActionPending`. */
  readonly pendingAuthorization?: {
    readonly workerId: string;
    readonly decision: SwarmAuthorizationDecision;
  } | null;
  /** How the last pool change went. */
  readonly poolActionNotice?: {
    readonly kind: "applied" | "proposed" | "pending" | "rejected" | "failed";
    readonly text: string;
  } | null;
  readonly theme: PluginTheme;
  readonly onOpenAgent?: (agentId: string, workspaceId: string | null) => void;
  /**
   * Whether `onOpenAgent` gets to the session itself here. A stopped worker's row
   * sends the user there only if so. Without it, every session counts as in reach.
   */
  readonly canOpenAgent?: (
    agentId: string,
    workspaceId: string | null,
  ) => boolean;
  readonly onJumpToTask?: (taskId: string) => void;
  readonly onFilterBoardByMember?: (agentId: string) => void;
  readonly onFocusMemberInGraph?: (agentId: string) => void;
}

export interface SwarmOtherAgentsSummaryCardProps {
  readonly dashboard?: SwarmDashboardProjectionV1 | null;
  readonly otherAgents?: readonly SwarmDashboardOtherAgent[] | null;
  readonly otherAgentsTotal?: number;
  readonly otherAgentsActiveCount?: number;
  readonly truncated?: boolean;
  readonly rootCommanderId?: string | null;
  readonly officialMemberIds?: ReadonlySet<string> | null;
  readonly currentWorkspaceId?: string | null;
  readonly agentDisplayPartsById?: BoardAgentDisplayMap | null;
  readonly agentLabelById?: ReadonlyMap<string, string> | null;
  readonly previewLimit?: number;
  readonly layoutMode?: SwarmDashboardLayoutMode;
  readonly directoryRevoked?: boolean;
  readonly isLegacyServer?: boolean;
  readonly theme: PluginTheme;
  readonly onOpenAgent?: (agentId: string, workspaceId: string | null) => void;
  readonly onOpenMembersTab?: () => void;
}

function mergeAgentDisplayMap(
  agentDisplayPartsById?: BoardAgentDisplayMap | null,
  agentLabelById?: ReadonlyMap<string, string> | null,
): BoardAgentDisplayMap | null {
  if (!agentDisplayPartsById && !agentLabelById) {
    return null;
  }
  if (!agentLabelById || agentLabelById.size === 0) {
    return agentDisplayPartsById ?? null;
  }
  if (!agentDisplayPartsById || agentDisplayPartsById.size === 0) {
    return agentLabelById;
  }
  const merged = new Map<string, ReturnType<BoardAgentDisplayMap["get"]> & {}>();
  for (const [id, label] of agentLabelById.entries()) {
    merged.set(id, label);
  }
  for (const [id, parts] of agentDisplayPartsById.entries()) {
    merged.set(id, parts);
  }
  return merged;
}

function getStatusColor(
  badge: SwarmMemberStatusBadge | SwarmOtherAgentStatusBadge,
  colors: PluginTheme["colors"],
): string {
  switch (badge) {
    case "running":
      return colors.statusSuccess;
    case "initializing":
      return colors.accent;
    case "pendingWakeup":
      return colors.statusWarning;
    case "error":
      return colors.statusDanger;
    case "idle":
      return colors.foregroundMuted;
  }
}

function getStatusLabelKey(
  badge: SwarmMemberStatusBadge | SwarmOtherAgentStatusBadge,
):
  | "members.status.running"
  | "members.status.initializing"
  | "members.status.idle"
  | "members.status.pendingWakeup"
  | "members.status.error" {
  switch (badge) {
    case "running":
      return "members.status.running";
    case "initializing":
      return "members.status.initializing";
    case "pendingWakeup":
      return "members.status.pendingWakeup";
    case "error":
      return "members.status.error";
    case "idle":
      return "members.status.idle";
  }
}

function getRoleKindLabelKey(
  roleKind: SwarmRoleKind,
):
  | "members.roleKind.commander"
  | "members.roleKind.lead"
  | "members.roleKind.worker"
  | "members.roleKind.helper" {
  switch (roleKind) {
    case "commander":
      return "members.roleKind.commander";
    case "lead":
      return "members.roleKind.lead";
    case "worker":
      return "members.roleKind.worker";
    case "helper":
      return "members.roleKind.helper";
  }
}

function getTaskStatusColor(
  status: WorkspaceSwarmTaskSummary["status"] | null,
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
    default:
      return colors.accent;
  }
}

function formatPeerCountSegment(
  incomingPeerCount: number,
  outgoingPeerCount: number,
): string | null {
  if (incomingPeerCount <= 0 && outgoingPeerCount <= 0) {
    return null;
  }
  return `${incomingPeerCount}/${outgoingPeerCount}`;
}

function getWorkerStateColor(
  state: SwarmPoolWorkerItem["state"],
  colors: PluginTheme["colors"],
): string {
  switch (state) {
    case "working":
      return colors.statusSuccess;
    case "provisioning":
    case "opening":
    case "assigned":
      return colors.accent;
    case "paused":
    case "unknown":
      return colors.statusWarning;
    case "blocked":
      return colors.statusDanger;
    case "idle":
    case "retiring":
    case "retired":
      return colors.foregroundMuted;
  }
}

/** The status shown for a worker. A stop outranks the state the server still reports. */
function describeWorkerStatus(
  { state, stopReason }: SwarmPoolWorkerItem,
  theme: PluginTheme,
  t: SwarmTranslator,
): { readonly label: string; readonly color: string } {
  return stopReason
    ? {
        label: t("members.workerPool.stoppedStatus"),
        color: theme.colors.statusWarning,
      }
    : {
        label: t(`pool.workerState.${state}`),
        color: getWorkerStateColor(state, theme.colors),
      };
}

function getHistoryOutcomeColor(
  outcome: SwarmMemberHistoryTask["outcome"],
  colors: PluginTheme["colors"],
): string {
  switch (outcome) {
    case "submitted":
      return colors.statusSuccess;
    case "failed":
      return colors.statusDanger;
    case "revoked":
      return colors.foregroundMuted;
  }
}

/** Adds the title to a task badge, unless it only repeats the task ID. */
function formatTaskLabel(
  badge: string,
  taskId: string,
  title: string | null,
): string {
  const trimmed = title?.trim();
  return trimmed && trimmed !== taskId ? `${badge} · ${trimmed}` : badge;
}

function createMemberStyles(theme: PluginTheme, isNarrow: boolean) {
  return StyleSheet.create({
    root: {
      gap: 12,
    },
    sectionCard: {
      padding: isNarrow ? 10 : 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      gap: 10,
    },
    stoppedSectionCard: {
      padding: isNarrow ? 10 : 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: `${theme.colors.statusWarning}80`,
      backgroundColor: theme.colors.surface1,
      gap: 10,
    },
    otherSectionCard: {
      padding: isNarrow ? 10 : 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: `${theme.colors.statusWarning}40`,
      backgroundColor: theme.colors.surface1,
      gap: 9,
    },
    summaryCard: {
      padding: isNarrow ? 10 : 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: `${theme.colors.statusWarning}40`,
      backgroundColor: theme.colors.surface1,
      gap: 8,
    },
    sectionHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: 6,
    },
    sectionHeaderLeft: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      flexShrink: 1,
      minWidth: 0,
    },
    sectionTitle: {
      color: theme.colors.foreground,
      fontSize: 13,
      fontWeight: "700",
      flexShrink: 1,
    },
    sectionDescription: {
      color: theme.colors.foregroundMuted,
      fontSize: 11.5,
      lineHeight: 16,
    },
    noticeBanner: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 7,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: `${theme.colors.statusWarning}48`,
      backgroundColor: `${theme.colors.statusWarning}12`,
    },
    noticeBannerInfo: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 7,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
    },
    noticeText: {
      color: theme.colors.foreground,
      fontSize: 11,
      lineHeight: 15,
      flex: 1,
    },
    noticeMutedText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      lineHeight: 15,
      flex: 1,
    },
    stopNoticeCopy: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    stopReasonText: {
      color: theme.colors.foreground,
      fontSize: 11.5,
      lineHeight: 16,
      fontWeight: "700",
    },
    stopNextStepText: {
      color: theme.colors.foreground,
      fontSize: 11.5,
      lineHeight: 16,
    },
    groupBlock: {
      gap: 6,
    },
    groupHeaderText: {
      color: theme.colors.foregroundMuted,
      fontSize: 10.5,
      fontWeight: "700",
      letterSpacing: 0.3,
      textTransform: "uppercase",
    },
    listGap: {
      gap: 7,
    },
    helperIndentWrapper: {
      marginLeft: isNarrow ? 12 : 20,
      paddingLeft: 10,
      borderLeftWidth: 2,
      borderLeftColor: theme.colors.border,
    },
    memberCard: {
      padding: isNarrow ? 9 : 10,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
      gap: 7,
    },
    memberCardFocused: {
      borderColor: theme.colors.accent,
      backgroundColor: `${theme.colors.accent}10`,
    },
    commanderCard: {
      borderColor: `${theme.colors.accent}48`,
    },
    compactRowCard: {
      padding: 8,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
      gap: 6,
    },
    rowTop: {
      flexDirection: "row",
      alignItems: "flex-start",
      justifyContent: "space-between",
      gap: 8,
      flexWrap: isNarrow ? "wrap" : "nowrap",
    },
    identityCluster: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      flex: 1,
      minWidth: 0,
    },
    iconAvatar: {
      width: 28,
      height: 28,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
    },
    iconAvatarCompact: {
      width: 24,
      height: 24,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
    },
    iconAvatarCommander: {
      borderColor: `${theme.colors.accent}52`,
      backgroundColor: `${theme.colors.accent}14`,
    },
    statusDotOverlay: {
      position: "absolute",
      right: -2,
      bottom: -2,
      width: 8,
      height: 8,
      borderRadius: 4,
      borderWidth: 1.5,
      borderColor: theme.colors.surface0,
    },
    identityTextCol: {
      flex: 1,
      minWidth: 0,
      gap: 3,
    },
    nameLine: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      minWidth: 0,
      flexShrink: 1,
    },
    memberName: {
      color: theme.colors.foreground,
      fontSize: 12.5,
      fontWeight: "700",
      flexShrink: 1,
      minWidth: 0,
    },
    compactMemberName: {
      color: theme.colors.foreground,
      fontSize: 12,
      fontWeight: "600",
      flexShrink: 1,
      minWidth: 0,
    },
    disambiguatorTag: {
      color: theme.colors.foregroundMuted,
      fontSize: 10,
      fontWeight: "600",
      flexShrink: 0,
    },
    badgeRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 5,
    },
    metaRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      justifyContent: "space-between",
      gap: 6,
    },
    metaLeft: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 5,
      flexShrink: 1,
      minWidth: 0,
    },
    pill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 999,
      borderWidth: 1,
      flexShrink: 0,
    },
    pillShrinkable: {
      flexShrink: 1,
      minWidth: 0,
      maxWidth: "100%",
    },
    pillMuted: {
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
    },
    pillAccent: {
      backgroundColor: `${theme.colors.accent}16`,
      borderColor: `${theme.colors.accent}48`,
    },
    pillWarning: {
      backgroundColor: `${theme.colors.statusWarning}16`,
      borderColor: `${theme.colors.statusWarning}48`,
    },
    pillTextMuted: {
      color: theme.colors.foregroundMuted,
      fontSize: 10.5,
      fontWeight: "600",
    },
    pillTextAccent: {
      color: theme.colors.accent,
      fontSize: 10.5,
      fontWeight: "600",
    },
    pillTextWarning: {
      color: theme.colors.statusWarning,
      fontSize: 10.5,
      fontWeight: "600",
    },
    statusDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
      flexShrink: 0,
    },
    statusBadgeText: {
      fontSize: 10.5,
      fontWeight: "700",
    },
    taskPillText: {
      fontSize: 10.5,
      fontWeight: "600",
      flexShrink: 1,
      minWidth: 0,
    },
    mutedText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      lineHeight: 15,
    },
    actionsRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 6,
    },
    actionBtn: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    actionBtnPrimary: {
      borderColor: `${theme.colors.accent}52`,
      backgroundColor: `${theme.colors.accent}14`,
    },
    actionBtnDisabled: {
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      opacity: 0.48,
    },
    actionBtnText: {
      color: theme.colors.foreground,
      fontSize: 11,
      fontWeight: "600",
    },
    actionBtnPrimaryText: {
      color: theme.colors.accent,
      fontSize: 11,
      fontWeight: "600",
    },
    actionBtnDisabledText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "600",
    },
    viewAllBtn: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 4,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 7,
      borderWidth: 1,
      borderColor: `${theme.colors.accent}48`,
      backgroundColor: `${theme.colors.accent}12`,
    },
    emptyBox: {
      padding: 12,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
      gap: 4,
    },
    emptyTitle: {
      color: theme.colors.foreground,
      fontSize: 12,
      fontWeight: "700",
    },
    emptyBody: {
      color: theme.colors.foregroundMuted,
      fontSize: 11.5,
      lineHeight: 16,
    },
    historyBlock: {
      gap: 6,
      paddingTop: 7,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    historyToggle: {
      flexDirection: "row",
      alignItems: "center",
      alignSelf: "flex-start",
      gap: 4,
    },
    historyEntry: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    historyFixedText: {
      flexShrink: 0,
    },
    poolRoleGrid: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 7,
    },
    poolRoleCell: {
      flexGrow: 1,
      flexBasis: "48%",
    },
    poolRowHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
    },
    poolCountRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      columnGap: 10,
      rowGap: 4,
    },
    poolCount: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
    },
    poolCountText: {
      color: theme.colors.foreground,
      fontSize: 11,
      fontWeight: "600",
    },
    stepper: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      flexShrink: 0,
    },
    stepButton: {
      width: isNarrow ? 32 : 26,
      height: isNarrow ? 32 : 26,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      alignItems: "center",
      justifyContent: "center",
    },
    stepValue: {
      minWidth: 28,
      color: theme.colors.foreground,
      fontSize: 13,
      fontWeight: "700",
      textAlign: "center",
    },
    scaleFooter: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: 8,
    },
    scaleSummary: {
      flexGrow: 1,
      flexShrink: 1,
      flexBasis: 200,
      gap: 2,
    },
  });
}

type MemberStyles = ReturnType<typeof createMemberStyles>;

interface MemberPartProps {
  readonly theme: PluginTheme;
  readonly styles: MemberStyles;
  readonly t: SwarmTranslator;
  readonly onJumpToTask?: (taskId: string) => void;
}

interface StatusPillProps {
  readonly testID: string;
  readonly label: string;
  readonly color: string;
  readonly styles: MemberStyles;
}

function StatusPill({ testID, label, color, styles }: StatusPillProps) {
  return (
    <View
      testID={testID}
      style={[
        styles.pill,
        { borderColor: `${color}55`, backgroundColor: `${color}16` },
      ]}
    >
      <View style={[styles.statusDot, { backgroundColor: color }]} />
      <Text style={[styles.statusBadgeText, { color }]}>{label}</Text>
    </View>
  );
}

interface TaskPillProps extends MemberPartProps {
  readonly testID: string;
  readonly taskId: string;
  readonly label: string;
  readonly color: string;
}

function TaskPill({
  testID,
  taskId,
  label,
  color,
  theme,
  styles,
  t,
  onJumpToTask,
}: TaskPillProps) {
  if (onJumpToTask) {
    return (
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={`${t("members.locateTaskAction")}: ${taskId}`}
        onPress={() => onJumpToTask(taskId)}
        style={[
          styles.pill,
          styles.pillShrinkable,
          { borderColor: `${color}50`, backgroundColor: `${color}14` },
        ]}
      >
        <Icon name="CornerDownRight" size={10} color={color} />
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={[styles.taskPillText, { color }]}
        >
          {label}
        </Text>
      </Pressable>
    );
  }

  return (
    <View
      testID={testID}
      style={[styles.pill, styles.pillShrinkable, styles.pillMuted]}
    >
      <Icon
        name="CornerDownRight"
        size={10}
        color={theme.colors.foregroundMuted}
      />
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        style={styles.pillTextMuted}
      >
        {label}
      </Text>
    </View>
  );
}

interface WorkerProgressProps extends MemberPartProps {
  readonly worker: SwarmPoolWorkerItem;
  readonly testIdPrefix: string;
  /** Tells apart the rows that share a prefix. */
  readonly rowId: string;
}

/**
 * The task a pool worker holds now, how many it has completed, and why it is on
 * hold. A worker that has stopped gets a `WorkerStopNotice` instead of the last part.
 */
function WorkerProgress({
  worker,
  testIdPrefix,
  rowId,
  theme,
  styles,
  t,
  onJumpToTask,
}: WorkerProgressProps) {
  const { currentTaskId } = worker;
  const pauseReason = worker.stopReason
    ? null
    : resolveSwarmWorkerPauseReason(worker);
  return (
    <>
      {currentTaskId ? (
        <TaskPill
          testID={`${testIdPrefix}-task-${rowId}-${currentTaskId}`}
          taskId={currentTaskId}
          label={formatTaskLabel(
            t("members.workerPool.currentTask", { taskId: currentTaskId }),
            currentTaskId,
            worker.currentTaskTitle,
          )}
          color={getTaskStatusColor(worker.currentTaskStatus, theme.colors)}
          theme={theme}
          styles={styles}
          t={t}
          onJumpToTask={onJumpToTask}
        />
      ) : (
        <Text style={styles.mutedText}>{t("members.workerPool.noTask")}</Text>
      )}

      {/* The server's own total. The history below can be shorter or longer. */}
      <View
        testID={`${testIdPrefix}-completed-${rowId}`}
        style={[styles.pill, styles.pillMuted]}
      >
        <Icon name="Check" size={10} color={theme.colors.foregroundMuted} />
        <Text style={styles.pillTextMuted}>
          {t("members.workerPool.completed", { count: worker.completedCount })}
        </Text>
      </View>

      {pauseReason ? (
        <Text
          testID={`${testIdPrefix}-pause-reason-${rowId}`}
          style={styles.mutedText}
        >
          {t(`members.workerPool.pauseReason.${pauseReason}`)}
        </Text>
      ) : null}
    </>
  );
}

interface WorkerStopNoticeProps extends WorkerProgressProps {
  readonly canOpenSession: boolean;
}

/** Why a worker has stopped and what to do about it. Renders nothing for any other. */
function WorkerStopNotice({
  worker: { stopReason },
  testIdPrefix,
  rowId,
  canOpenSession,
  theme,
  styles,
  t,
}: WorkerStopNoticeProps) {
  if (!stopReason) return null;
  // A closed session can't be opened either, and its reason already says so.
  const nextStep =
    canOpenSession || stopReason === "closed" ? stopReason : "unreachable";
  return (
    <View
      testID={`${testIdPrefix}-stopped-${rowId}`}
      style={styles.noticeBanner}
    >
      <Icon
        name="AlertTriangle"
        size={13}
        color={theme.colors.statusWarning}
      />
      <View style={styles.stopNoticeCopy}>
        <Text style={styles.stopReasonText}>
          {t(`members.workerPool.pauseReason.${stopReason}`)}
        </Text>
        <Text style={styles.stopNextStepText}>
          {t(`members.workerPool.nextStep.${nextStep}`)}
        </Text>
      </View>
    </View>
  );
}

interface AuthorizationControls {
  readonly onDecide: NonNullable<
    SwarmMembersViewProps["onDecideAuthorization"]
  >;
  readonly locked: boolean;
  /** The decision on its way, which can be about another worker. */
  readonly submitting: SwarmMembersViewProps["pendingAuthorization"];
}

const AUTHORIZATION_CHOICES = [
  { id: "approve", decision: "approve_authorization", iconName: "Check" },
  { id: "reject", decision: "reject_authorization", iconName: "X" },
] as const;

interface WorkerAuthorizationProps extends MemberPartProps {
  readonly worker: SwarmPoolWorkerItem;
  /** Left out when the pool can't be changed. */
  readonly controls?: AuthorizationControls;
}

/** Approves or rejects a worker that waits for authorization. Renders nothing for any other. */
function WorkerAuthorization({
  worker,
  controls,
  theme,
  styles,
  t,
}: WorkerAuthorizationProps) {
  const { workerId, display, state } = worker;
  const reason = resolveSwarmWorkerPauseReason(worker);
  // A worker is already `opening` when the host refuses to create its session.
  if (
    !controls ||
    (state !== "provisioning" && state !== "opening") ||
    (reason !== "awaiting_authorization" && reason !== "settings_changed")
  ) {
    return null;
  }

  const { onDecide, locked, submitting } = controls;
  return (
    <View
      testID={`swarm-pool-worker-authorization-${workerId}`}
      style={styles.actionsRow}
    >
      {AUTHORIZATION_CHOICES.map(({ id, decision, iconName }) => {
        const isPrimary = decision === "approve_authorization";
        const isSubmitting =
          submitting?.workerId === workerId && submitting.decision === decision;
        const label = isSubmitting
          ? t("pool.submittingAction")
          : t(`pool.action.${decision}`);
        return (
          <Pressable
            key={id}
            testID={`swarm-pool-worker-${id}-${workerId}`}
            accessibilityRole="button"
            accessibilityLabel={`${label}: ${display.fullLabel}`}
            accessibilityState={{ disabled: locked, busy: isSubmitting }}
            disabled={locked}
            onPress={() => void onDecide(workerId, decision)}
            style={[
              styles.actionBtn,
              isPrimary ? styles.actionBtnPrimary : null,
              locked ? styles.actionBtnDisabled : null,
            ]}
          >
            <Icon
              name={iconName}
              size={11}
              color={
                locked
                  ? theme.colors.foregroundMuted
                  : isPrimary
                    ? theme.colors.accent
                    : theme.colors.foreground
              }
            />
            <Text
              style={
                locked
                  ? styles.actionBtnDisabledText
                  : isPrimary
                    ? styles.actionBtnPrimaryText
                    : styles.actionBtnText
              }
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

interface TaskHistoryProps extends MemberPartProps {
  readonly tasks: readonly SwarmMemberHistoryTask[];
  readonly testIdPrefix: string;
  readonly rowId: string;
}

/** Tasks a member no longer holds, in a block of their own that starts collapsed. */
function TaskHistory({
  tasks,
  testIdPrefix,
  rowId,
  theme,
  styles,
  t,
  onJumpToTask,
}: TaskHistoryProps) {
  const [expanded, setExpanded] = useState(false);

  return (
    <View
      testID={`${testIdPrefix}-history-${rowId}`}
      style={styles.historyBlock}
    >
      <Pressable
        testID={`${testIdPrefix}-history-toggle-${rowId}`}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        hitSlop={6}
        onPress={() => setExpanded((prev) => !prev)}
        style={styles.historyToggle}
      >
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={12}
          color={theme.colors.foregroundMuted}
        />
        <Text style={styles.pillTextMuted}>
          {`${t("members.workerPool.historyTitle")} · ${tasks.length}`}
        </Text>
      </Pressable>

      {expanded && tasks.length === 0 ? (
        <Text style={styles.mutedText}>
          {t("members.workerPool.historyEmpty")}
        </Text>
      ) : null}

      {expanded
        ? tasks.map(({ taskId, title, outcome, updatedAtMs }) => {
            const color = getHistoryOutcomeColor(outcome, theme.colors);
            return (
              <View key={taskId} style={styles.historyEntry}>
                <Text
                  style={[
                    styles.statusBadgeText,
                    styles.historyFixedText,
                    { color },
                  ]}
                >
                  {t(`pool.participantStatus.${outcome}`)}
                </Text>
                <TaskPill
                  testID={`${testIdPrefix}-history-task-${rowId}-${taskId}`}
                  taskId={taskId}
                  label={formatTaskLabel(
                    t("members.taskBadge", { taskId }),
                    taskId,
                    title,
                  )}
                  color={color}
                  theme={theme}
                  styles={styles}
                  t={t}
                  onJumpToTask={onJumpToTask}
                />
                <Text style={[styles.mutedText, styles.historyFixedText]}>
                  {formatLocalTimeHHMM(updatedAtMs)}
                </Text>
              </View>
            );
          })
        : null}
    </View>
  );
}

interface OfficialMemberRowProps {
  readonly member: SwarmMemberItem;
  readonly focused: boolean;
  readonly isLegacyServer: boolean;
  readonly directoryRevoked: boolean;
  readonly authorization?: AuthorizationControls;
  readonly theme: PluginTheme;
  readonly styles: MemberStyles;
  readonly t: SwarmTranslator;
  readonly onOpenAgent?: (agentId: string, workspaceId: string | null) => void;
  readonly onJumpToTask?: (taskId: string) => void;
  readonly onFilterBoardByMember?: (agentId: string) => void;
  readonly onFocusMemberInGraph?: (agentId: string) => void;
  readonly onRowLayout?: (y: number) => void;
  readonly onIndentLayout?: (y: number) => void;
}

function OfficialMemberRow({
  member,
  focused,
  isLegacyServer,
  directoryRevoked,
  authorization,
  theme,
  styles,
  t,
  onOpenAgent,
  onJumpToTask,
  onFilterBoardByMember,
  onFocusMemberInGraph,
  onRowLayout,
  onIndentLayout,
}: OfficialMemberRowProps) {
  const { poolWorker, historyTasks = [] } = member;
  const { label: statusLabel, color: statusColor } = poolWorker
    ? describeWorkerStatus(poolWorker, theme, t)
    : {
        label: t(getStatusLabelKey(member.statusBadge)),
        color: getStatusColor(member.statusBadge, theme.colors),
      };
  const roleKindLabel = t(getRoleKindLabelKey(member.roleKind));
  const showRoleIdPill = Boolean(
    member.roleId &&
      member.roleId.toLowerCase() !== member.roleKind.toLowerCase(),
  );
  const canOpenSession = Boolean(
    member.navigable &&
      member.agentWorkspaceId !== null &&
      !directoryRevoked &&
      onOpenAgent,
  );
  // With its session out of reach, a stopped worker gets no dead button or hint,
  // since its notice names another way on.
  const offersSession = canOpenSession || !poolWorker?.stopReason;
  const showDegradedStats =
    member.interactions.degraded || isLegacyServer;
  const peerSegment = formatPeerCountSegment(
    member.interactions.incomingPeerCount,
    member.interactions.outgoingPeerCount,
  );
  const interactionSummary = t("members.interactionsSummary", {
    incoming: member.interactions.incomingCount,
    outgoing: member.interactions.outgoingCount,
  });
  const statsLabel = peerSegment
    ? `${interactionSummary} · ${peerSegment}`
    : interactionSummary;

  const rolePillStyle =
    member.roleKind === "commander"
      ? styles.pillAccent
      : member.roleKind === "lead"
        ? styles.pillWarning
        : styles.pillMuted;
  const rolePillTextStyle =
    member.roleKind === "commander"
      ? styles.pillTextAccent
      : member.roleKind === "lead"
        ? styles.pillTextWarning
        : styles.pillTextMuted;

  const rowCard = (
    <View
      testID={`swarm-member-row-${member.agentId}`}
      onLayout={
        onRowLayout
          ? (event: LayoutChangeEvent) => onRowLayout(event.nativeEvent.layout.y)
          : undefined
      }
      style={[
        styles.memberCard,
        member.isRootCommander ? styles.commanderCard : null,
        focused ? styles.memberCardFocused : null,
      ]}
    >
      <View style={styles.rowTop}>
        <View style={styles.identityCluster}>
          <View
            style={[
              styles.iconAvatar,
              member.isRootCommander ? styles.iconAvatarCommander : null,
            ]}
          >
            <Icon
              name={member.iconName}
              size={14}
              color={
                member.isRootCommander
                  ? theme.colors.accent
                  : theme.colors.foreground
              }
            />
            <View
              style={[
                styles.statusDotOverlay,
                { backgroundColor: statusColor },
              ]}
            />
          </View>

          <View style={styles.identityTextCol}>
            <View style={styles.nameLine}>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={styles.memberName}
              >
                {member.display.label}
              </Text>
              {member.display.disambiguator ? (
                <Text numberOfLines={1} style={styles.disambiguatorTag}>
                  {member.display.disambiguator}
                </Text>
              ) : null}
            </View>

            <View style={styles.badgeRow}>
              <View style={[styles.pill, rolePillStyle]}>
                <Text style={rolePillTextStyle}>{roleKindLabel}</Text>
              </View>

              {showRoleIdPill && member.roleId ? (
                <View style={[styles.pill, styles.pillMuted]}>
                  <Text style={styles.pillTextMuted}>{member.roleId}</Text>
                </View>
              ) : null}

              {member.isCrossWorkspace ? (
                <View
                  testID={`swarm-member-cross-ws-${member.agentId}`}
                  style={[styles.pill, styles.pillWarning]}
                >
                  <Icon
                    name="FolderGit2"
                    size={10}
                    color={theme.colors.statusWarning}
                  />
                  <Text style={styles.pillTextWarning}>
                    {t("members.crossWorkspaceBadge")}
                  </Text>
                </View>
              ) : null}

              {/* The worker state alone would hide that the session failed. */}
              {poolWorker && member.statusBadge === "error" ? (
                <StatusPill
                  testID={`swarm-member-session-error-${member.agentId}`}
                  label={t("members.status.error")}
                  color={theme.colors.statusDanger}
                  styles={styles}
                />
              ) : null}
            </View>
          </View>
        </View>

        <StatusPill
          testID={`swarm-member-status-${member.agentId}`}
          label={statusLabel}
          color={statusColor}
          styles={styles}
        />
      </View>

      <View style={styles.metaRow}>
        <View style={styles.metaLeft}>
          {poolWorker ? (
            <WorkerProgress
              worker={poolWorker}
              testIdPrefix="swarm-member"
              rowId={member.agentId}
              theme={theme}
              styles={styles}
              t={t}
              onJumpToTask={onJumpToTask}
            />
          ) : member.boundTaskIds.length > 0 ? (
            member.boundTaskIds.map((taskId) => {
              const isPrimary = taskId === member.taskId;
              return (
                <TaskPill
                  key={`task-${member.agentId}-${taskId}`}
                  testID={`swarm-member-task-${member.agentId}-${taskId}`}
                  taskId={taskId}
                  label={formatTaskLabel(
                    t("members.taskBadge", { taskId }),
                    taskId,
                    isPrimary ? member.taskTitle : null,
                  )}
                  color={
                    isPrimary
                      ? getTaskStatusColor(member.taskStatus, theme.colors)
                      : theme.colors.accent
                  }
                  theme={theme}
                  styles={styles}
                  t={t}
                  onJumpToTask={onJumpToTask}
                />
              );
            })
          ) : (
            <Text style={styles.mutedText}>{t("members.noTaskSubtitle")}</Text>
          )}
        </View>

        <View
          testID={`swarm-member-stats-${member.agentId}`}
          style={[
            styles.pill,
            showDegradedStats ? styles.pillWarning : styles.pillMuted,
          ]}
        >
          <Icon
            name={showDegradedStats ? "AlertCircle" : "MessageSquare"}
            size={10}
            color={
              showDegradedStats
                ? theme.colors.statusWarning
                : theme.colors.foregroundMuted
            }
          />
          <Text
            style={
              showDegradedStats ? styles.pillTextWarning : styles.pillTextMuted
            }
          >
            {statsLabel}
          </Text>
        </View>
      </View>

      {offersSession && member.isCrossWorkspace && member.agentWorkspaceId ? (
        <Text style={styles.mutedText}>
          {t("members.crossWorkspaceOpenHint", {
            workspaceId: member.agentWorkspaceId,
          })}
        </Text>
      ) : null}

      {poolWorker ? (
        <>
          <WorkerStopNotice
            worker={poolWorker}
            testIdPrefix="swarm-member"
            rowId={member.agentId}
            canOpenSession={canOpenSession}
            theme={theme}
            styles={styles}
            t={t}
          />
          <WorkerAuthorization
            worker={poolWorker}
            controls={authorization}
            theme={theme}
            styles={styles}
            t={t}
          />
        </>
      ) : null}

      <View style={styles.actionsRow}>
        {offersSession ? (
          <Pressable
            testID={`swarm-member-open-${member.agentId}`}
            accessibilityRole="button"
            accessibilityState={{ disabled: !canOpenSession }}
            accessibilityLabel={t("members.openSessionAction")}
            accessibilityHint={
              !member.navigable
                ? t("members.sessionNotNavigableHint")
                : undefined
            }
            disabled={!canOpenSession}
            onPress={
              canOpenSession
                ? () => onOpenAgent?.(member.agentId, member.agentWorkspaceId)
                : undefined
            }
            style={[
              styles.actionBtn,
              canOpenSession
                ? styles.actionBtnPrimary
                : styles.actionBtnDisabled,
            ]}
          >
            <Icon
              name={member.isCrossWorkspace ? "FolderGit2" : "ExternalLink"}
              size={11}
              color={
                canOpenSession
                  ? theme.colors.accent
                  : theme.colors.foregroundMuted
              }
            />
            <Text
              style={
                canOpenSession
                  ? styles.actionBtnPrimaryText
                  : styles.actionBtnDisabledText
              }
            >
              {t("members.openSessionAction")}
            </Text>
          </Pressable>
        ) : null}

        <Pressable
          testID={`swarm-member-messages-${member.agentId}`}
          accessibilityRole="button"
          accessibilityState={{ disabled: !onFilterBoardByMember }}
          accessibilityLabel={t("members.viewMessagesAction")}
          disabled={!onFilterBoardByMember}
          onPress={
            onFilterBoardByMember
              ? () => onFilterBoardByMember(member.agentId)
              : undefined
          }
          style={[
            styles.actionBtn,
            !onFilterBoardByMember ? styles.actionBtnDisabled : null,
          ]}
        >
          <Icon
            name="MessageSquare"
            size={11}
            color={
              onFilterBoardByMember
                ? theme.colors.foreground
                : theme.colors.foregroundMuted
            }
          />
          <Text
            style={
              onFilterBoardByMember
                ? styles.actionBtnText
                : styles.actionBtnDisabledText
            }
          >
            {t("members.viewMessagesAction")}
          </Text>
        </Pressable>

        <Pressable
          testID={`swarm-member-graph-${member.agentId}`}
          accessibilityRole="button"
          accessibilityState={{ disabled: !onFocusMemberInGraph }}
          accessibilityLabel={t("members.focusInGraphAction")}
          disabled={!onFocusMemberInGraph}
          onPress={
            onFocusMemberInGraph
              ? () => onFocusMemberInGraph(member.agentId)
              : undefined
          }
          style={[
            styles.actionBtn,
            !onFocusMemberInGraph ? styles.actionBtnDisabled : null,
          ]}
        >
          <Icon
            name="Compass"
            size={11}
            color={
              onFocusMemberInGraph
                ? theme.colors.foreground
                : theme.colors.foregroundMuted
            }
          />
          <Text
            style={
              onFocusMemberInGraph
                ? styles.actionBtnText
                : styles.actionBtnDisabledText
            }
          >
            {t("members.focusInGraphAction")}
          </Text>
        </Pressable>
      </View>

      {poolWorker || historyTasks.length > 0 ? (
        <TaskHistory
          tasks={historyTasks}
          testIdPrefix="swarm-member"
          rowId={member.agentId}
          theme={theme}
          styles={styles}
          t={t}
          onJumpToTask={onJumpToTask}
        />
      ) : null}
    </View>
  );

  if (member.indentLevel === 1) {
    return (
      <View
        testID={`swarm-member-indent-${member.agentId}`}
        onLayout={
          onIndentLayout
            ? (event: LayoutChangeEvent) =>
                onIndentLayout(event.nativeEvent.layout.y)
            : undefined
        }
        style={styles.helperIndentWrapper}
      >
        {rowCard}
      </View>
    );
  }

  return rowCard;
}

interface OtherAgentRowProps {
  readonly agent: SwarmOtherAgentItem;
  readonly compact: boolean;
  readonly focused?: boolean;
  readonly directoryRevoked: boolean;
  readonly testIdPrefix: string;
  readonly theme: PluginTheme;
  readonly styles: MemberStyles;
  readonly t: SwarmTranslator;
  readonly onOpenAgent?: (agentId: string, workspaceId: string | null) => void;
  readonly onRowLayout?: (y: number) => void;
}

function OtherAgentRow({
  agent,
  compact,
  focused = false,
  directoryRevoked,
  testIdPrefix,
  theme,
  styles,
  t,
  onOpenAgent,
  onRowLayout,
}: OtherAgentRowProps) {
  const statusColor = getStatusColor(agent.statusBadge, theme.colors);
  const statusLabel = t(getStatusLabelKey(agent.statusBadge));
  const canOpenSession = Boolean(
    agent.navigable &&
      agent.agentWorkspaceId !== null &&
      !directoryRevoked &&
      onOpenAgent,
  );

  return (
    <View
      testID={`${testIdPrefix}-row-${agent.agentId}`}
      onLayout={
        onRowLayout
          ? (event: LayoutChangeEvent) => onRowLayout(event.nativeEvent.layout.y)
          : undefined
      }
      style={[
        compact ? styles.compactRowCard : styles.memberCard,
        !compact && focused ? styles.memberCardFocused : null,
      ]}
    >
      <View style={styles.rowTop}>
        <View style={styles.identityCluster}>
          <View
            style={compact ? styles.iconAvatarCompact : styles.iconAvatar}
          >
            <Icon
              name={agent.iconName}
              size={compact ? 12 : 14}
              color={theme.colors.foreground}
            />
            <View
              style={[
                styles.statusDotOverlay,
                { backgroundColor: statusColor },
              ]}
            />
          </View>

          <View style={styles.identityTextCol}>
            <View style={styles.nameLine}>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={compact ? styles.compactMemberName : styles.memberName}
              >
                {agent.display.label}
              </Text>
              {agent.display.disambiguator ? (
                <Text numberOfLines={1} style={styles.disambiguatorTag}>
                  {agent.display.disambiguator}
                </Text>
              ) : null}
            </View>

            <View style={styles.badgeRow}>
              {agent.roleId ? (
                <View style={[styles.pill, styles.pillMuted]}>
                  <Text style={styles.pillTextMuted}>{agent.roleId}</Text>
                </View>
              ) : null}

              {!compact ? (
                <Text style={styles.mutedText}>
                  {t("members.otherAgentsOutsideBoardSubtitle")}
                </Text>
              ) : null}

              {agent.consumesCapacitySlot ? (
                <View
                  testID={`${testIdPrefix}-capacity-${agent.agentId}`}
                  style={[styles.pill, styles.pillWarning]}
                >
                  <Icon
                    name="Zap"
                    size={10}
                    color={theme.colors.statusWarning}
                  />
                  <Text style={styles.pillTextWarning}>
                    {t("members.otherAgentsUsesCapacityBadge")}
                  </Text>
                </View>
              ) : null}

              {agent.isCrossWorkspace ? (
                <View
                  testID={`${testIdPrefix}-cross-ws-${agent.agentId}`}
                  style={[styles.pill, styles.pillWarning]}
                >
                  <Icon
                    name="FolderGit2"
                    size={10}
                    color={theme.colors.statusWarning}
                  />
                  <Text style={styles.pillTextWarning}>
                    {t("members.crossWorkspaceBadge")}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>
        </View>

        <View
          testID={`${testIdPrefix}-status-${agent.agentId}`}
          style={[
            styles.pill,
            {
              borderColor: `${statusColor}55`,
              backgroundColor: `${statusColor}16`,
            },
          ]}
        >
          <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
          <Text style={[styles.statusBadgeText, { color: statusColor }]}>
            {statusLabel}
          </Text>
        </View>
      </View>

      {!compact && agent.isCrossWorkspace && agent.agentWorkspaceId ? (
        <Text style={styles.mutedText}>
          {t("members.crossWorkspaceOpenHint", {
            workspaceId: agent.agentWorkspaceId,
          })}
        </Text>
      ) : null}

      <View style={styles.actionsRow}>
        <Pressable
          testID={`${testIdPrefix}-open-${agent.agentId}`}
          accessibilityRole="button"
          accessibilityState={{ disabled: !canOpenSession }}
          accessibilityLabel={t("members.openSessionAction")}
          accessibilityHint={
            !agent.navigable
              ? t("members.sessionNotNavigableHint")
              : undefined
          }
          disabled={!canOpenSession}
          onPress={
            canOpenSession
              ? () => onOpenAgent?.(agent.agentId, agent.agentWorkspaceId)
              : undefined
          }
          style={[
            styles.actionBtn,
            canOpenSession ? styles.actionBtnPrimary : styles.actionBtnDisabled,
          ]}
        >
          <Icon
            name={agent.isCrossWorkspace ? "FolderGit2" : "ExternalLink"}
            size={11}
            color={
              canOpenSession
                ? theme.colors.accent
                : theme.colors.foregroundMuted
            }
          />
          <Text
            style={
              canOpenSession
                ? styles.actionBtnPrimaryText
                : styles.actionBtnDisabledText
            }
          >
            {t("members.openSessionAction")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Worker counts of a role. `state` picks the color, and rare counts are left out at zero. */
const POOL_ROLE_COUNTS = [
  { key: "working", state: "working", rare: false },
  { key: "idle", state: "idle", rare: false },
  { key: "starting", state: "opening", rare: false },
  { key: "stopped", state: "paused", rare: true },
  { key: "blocked", state: "blocked", rare: true },
  { key: "paused", state: "paused", rare: true },
  { key: "retiring", state: "retiring", rare: true },
  { key: "unknown", state: "unknown", rare: true },
] as const;

/** A new target for one role. It lapses once the role's current target is no longer `from`. */
interface RoleTargetEdit {
  readonly from: number;
  readonly to: number;
}

type RoleTargetEdits = Readonly<Record<string, RoleTargetEdit>>;

function dropLapsedEdits(
  edits: RoleTargetEdits,
  roles: readonly SwarmPoolRoleStats[],
): RoleTargetEdits {
  const entries = Object.entries(edits);
  const valid = entries.filter(([roleId, { from }]) =>
    roles.some((role) => role.roleId === roleId && role.desired === from),
  );
  return valid.length === entries.length ? edits : Object.fromEntries(valid);
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

interface StepButtonProps {
  readonly testID: string;
  readonly iconName: "Minus" | "Plus";
  readonly label: string;
  readonly disabled: boolean;
  readonly theme: PluginTheme;
  readonly styles: MemberStyles;
  readonly onPress: () => void;
}

function StepButton({
  testID,
  iconName,
  label,
  disabled,
  theme,
  styles,
  onPress,
}: StepButtonProps) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={6}
      onPress={onPress}
      style={[styles.stepButton, disabled ? styles.actionBtnDisabled : null]}
    >
      <Icon
        name={iconName}
        size={12}
        color={
          disabled ? theme.colors.foregroundMuted : theme.colors.foreground
        }
      />
    </Pressable>
  );
}

interface PoolRoleRowProps {
  readonly role: SwarmPoolRoleStats;
  /** The role's target, or the user's unsent edit of it. */
  readonly target: number;
  readonly isWide: boolean;
  readonly pending: boolean;
  readonly theme: PluginTheme;
  readonly styles: MemberStyles;
  readonly t: SwarmTranslator;
  /** Left out when the target can't be changed. */
  readonly onStep?: (delta: 1 | -1) => void;
}

function PoolRoleRow({
  role,
  target,
  isWide,
  pending,
  theme,
  styles,
  t,
  onStep,
}: PoolRoleRowProps) {
  const { roleId } = role;
  return (
    <View
      testID={`swarm-pool-role-${roleId}`}
      style={[styles.compactRowCard, isWide ? styles.poolRoleCell : null]}
    >
      <View style={styles.poolRowHeader}>
        <View style={styles.identityCluster}>
          <View style={styles.iconAvatarCompact}>
            <Icon
              name={resolveSwarmRoleIconName(roleId)}
              size={12}
              color={theme.colors.foreground}
            />
          </View>
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={styles.compactMemberName}
          >
            {roleId}
          </Text>
        </View>

        {onStep ? (
          <View style={styles.stepper}>
            <StepButton
              testID={`swarm-pool-decrease-${roleId}`}
              iconName="Minus"
              label={t("members.scale.decreaseA11y", { role: roleId })}
              disabled={pending || target <= 0}
              theme={theme}
              styles={styles}
              onPress={() => onStep(-1)}
            />
            <Text
              testID={`swarm-pool-next-target-${roleId}`}
              style={[
                styles.stepValue,
                target !== role.desired ? { color: theme.colors.accent } : null,
              ]}
            >
              {target}
            </Text>
            <StepButton
              testID={`swarm-pool-increase-${roleId}`}
              iconName="Plus"
              label={t("members.scale.increaseA11y", { role: roleId })}
              disabled={pending || target >= MAX_MEMBER_CONCURRENCY}
              theme={theme}
              styles={styles}
              onPress={() => onStep(1)}
            />
          </View>
        ) : null}
      </View>

      <View style={styles.poolCountRow}>
        <Text style={styles.poolCountText}>
          {t("members.workerPool.target", { count: role.desired })}
        </Text>
        {POOL_ROLE_COUNTS.map(({ key, state, rare }) => {
          const count = role[key];
          if (rare && count === 0) return null;
          return (
            <View key={key} style={styles.poolCount}>
              <View
                style={[
                  styles.statusDot,
                  { backgroundColor: getWorkerStateColor(state, theme.colors) },
                ]}
              />
              <Text style={count > 0 ? styles.poolCountText : styles.mutedText}>
                {key === "unknown"
                  ? `${t("pool.workerState.unknown")} ${count}`
                  : t(`members.workerPool.${key}`, { count })}
              </Text>
            </View>
          );
        })}
      </View>
    </View>
  );
}

interface UnlistedWorkerRowProps extends MemberPartProps {
  readonly worker: SwarmPoolWorkerItem;
  readonly authorization?: AuthorizationControls;
}

/** A pool worker without a member row, such as one that is still starting. */
function UnlistedWorkerRow({
  worker,
  authorization,
  theme,
  styles,
  t,
  onJumpToTask,
}: UnlistedWorkerRowProps) {
  const { workerId, display, historyTasks } = worker;
  const status = describeWorkerStatus(worker, theme, t);
  return (
    <View
      testID={`swarm-pool-worker-row-${workerId}`}
      style={styles.compactRowCard}
    >
      <View style={styles.poolRowHeader}>
        <View style={styles.identityCluster}>
          <View style={styles.iconAvatarCompact}>
            <Icon
              name={resolveSwarmRoleIconName(worker.roleId)}
              size={12}
              color={theme.colors.foreground}
            />
            <View
              style={[
                styles.statusDotOverlay,
                { backgroundColor: status.color },
              ]}
            />
          </View>
          <View style={styles.nameLine}>
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={styles.compactMemberName}
            >
              {display.label}
            </Text>
            {display.disambiguator ? (
              <Text numberOfLines={1} style={styles.disambiguatorTag}>
                {display.disambiguator}
              </Text>
            ) : null}
          </View>
        </View>
        <StatusPill
          testID={`swarm-pool-worker-status-${workerId}`}
          label={status.label}
          color={status.color}
          styles={styles}
        />
      </View>

      <View style={styles.metaLeft}>
        <WorkerProgress
          worker={worker}
          testIdPrefix="swarm-pool-worker"
          rowId={workerId}
          theme={theme}
          styles={styles}
          t={t}
          onJumpToTask={onJumpToTask}
        />
      </View>

      {/* The dashboard can only open sessions that have a member row. */}
      <WorkerStopNotice
        worker={worker}
        testIdPrefix="swarm-pool-worker"
        rowId={workerId}
        canOpenSession={false}
        theme={theme}
        styles={styles}
        t={t}
      />

      <WorkerAuthorization
        worker={worker}
        controls={authorization}
        theme={theme}
        styles={styles}
        t={t}
      />

      {historyTasks.length > 0 ? (
        <TaskHistory
          tasks={historyTasks}
          testIdPrefix="swarm-pool-worker"
          rowId={workerId}
          theme={theme}
          styles={styles}
          t={t}
          onJumpToTask={onJumpToTask}
        />
      ) : null}
    </View>
  );
}

type PoolActionNotice = NonNullable<SwarmMembersViewProps["poolActionNotice"]>;

function getNoticeColor(
  kind: PoolActionNotice["kind"],
  colors: PluginTheme["colors"],
): string {
  switch (kind) {
    case "applied":
      return colors.statusSuccess;
    case "proposed":
    case "pending":
      return colors.statusWarning;
    case "rejected":
    case "failed":
      return colors.statusDanger;
  }
}

interface PoolNoticeBannerProps {
  readonly notice: PoolActionNotice;
  readonly theme: PluginTheme;
  readonly styles: MemberStyles;
}

function PoolNoticeBanner({ notice, theme, styles }: PoolNoticeBannerProps) {
  const color = getNoticeColor(notice.kind, theme.colors);
  return (
    <View
      testID="swarm-pool-notice"
      accessibilityRole="alert"
      style={[
        styles.noticeBanner,
        { borderColor: `${color}48`, backgroundColor: `${color}12` },
      ]}
    >
      <Icon
        name={notice.kind === "applied" ? "CheckCircle2" : "AlertCircle"}
        size={13}
        color={color}
      />
      <Text style={styles.noticeText}>{notice.text}</Text>
    </View>
  );
}

interface WorkerPoolCardProps extends MemberPartProps {
  readonly pool: SwarmWorkerPoolModel;
  /** Where to send new targets. Null when the pool is read-only. */
  readonly scaleScope: Pick<
    BuildSwarmPoolScaleInputParams,
    "workspaceId" | "rootCommanderId" | "board"
  > | null;
  readonly runActive: boolean;
  readonly isWide: boolean;
  readonly pending: boolean;
  readonly notice: PoolActionNotice | null;
  readonly authorization?: AuthorizationControls;
  readonly onScalePool?: SwarmMembersViewProps["onScalePool"];
}

/**
 * Workers and targets of each role. Needs a new `key` for each run, so that an
 * unsent edit never reaches the next run.
 */
function WorkerPoolCard({
  pool,
  scaleScope,
  runActive,
  isWide,
  pending,
  notice,
  authorization,
  theme,
  styles,
  t,
  onScalePool,
  onJumpToTask,
}: WorkerPoolCardProps) {
  const { roles, unlistedWorkers } = pool;
  const [storedEdits, setEdits] = useState<RoleTargetEdits>({});
  const edits = dropLapsedEdits(storedEdits, roles);
  // Forget lapsed edits, or they would come back once a target returns to its old value.
  if (edits !== storedEdits) setEdits(edits);
  const lastInputRef = useRef<SwarmPoolMutateInput | null>(null);
  const awaitingResultRef = useRef(false);

  // A proposal leaves the targets as they are, so its edits would still look unsent.
  useEffect(() => {
    if (pending || !notice || !awaitingResultRef.current) return;
    awaitingResultRef.current = false;
    if (notice.kind === "proposed") setEdits({});
  }, [notice, pending]);

  const canScale = scaleScope !== null && runActive && roles.length > 0;
  const changes = roles.flatMap(({ roleId }) =>
    edits[roleId] ? [{ roleId, ...edits[roleId] }] : [],
  );
  const canSubmit = changes.length > 0 && !pending;
  // A decision on a worker locks this card too, but it is not a resize.
  const isScaling = pending && !authorization?.submitting;
  const added = sum(changes.map(({ from, to }) => Math.max(0, to - from)));
  const removed = sum(changes.map(({ from, to }) => Math.max(0, from - to)));
  const actual = sum(roles.map((role) => role.total));
  const target = sum(roles.map((role) => role.desired));

  const step = ({ roleId, desired }: SwarmPoolRoleStats, delta: 1 | -1) => {
    setEdits((prev) => {
      const { [roleId]: edit, ...others } = prev;
      const to = Math.min(
        MAX_MEMBER_CONCURRENCY,
        Math.max(0, (edit?.to ?? desired) + delta),
      );
      return to === desired
        ? others
        : { ...others, [roleId]: { from: desired, to } };
    });
  };

  const submit = () => {
    if (!scaleScope) return;
    const build = (operationId: string) =>
      buildSwarmPoolScaleInput({
        ...scaleScope,
        pool,
        targets: Object.fromEntries(
          changes.map(({ roleId, to }) => [roleId, to]),
        ),
        operationId,
      });
    // Sending the same change again is a retry, and a retry must keep its ID.
    const last = lastInputRef.current;
    const isRetry =
      last !== null &&
      JSON.stringify(build(last.operationId)) === JSON.stringify(last);
    const input = isRetry ? last : build(createSwarmPoolOperationId());
    if (!input) return;
    lastInputRef.current = input;
    awaitingResultRef.current = true;
    void onScalePool?.(input);
  };

  return (
    <View testID="swarm-pool-card" style={styles.sectionCard}>
      <View style={styles.sectionHeader}>
        <View style={styles.sectionHeaderLeft}>
          <Icon name="Users" size={14} color={theme.colors.accent} />
          <Text style={styles.sectionTitle}>
            {t("members.workerPool.title")}
          </Text>
        </View>
        <View
          testID="swarm-pool-headcount"
          style={[styles.pill, styles.pillMuted]}
        >
          <Text style={styles.pillTextMuted}>
            {t("members.workerPool.headcount", { actual, target })}
          </Text>
        </View>
      </View>

      {scaleScope && !runActive ? (
        <View testID="swarm-pool-draining" style={styles.noticeBannerInfo}>
          <Icon name="Info" size={12} color={theme.colors.foregroundMuted} />
          <Text style={styles.noticeMutedText}>
            {t("pool.notice.draining")}
          </Text>
        </View>
      ) : null}

      {actual === 0 && target === 0 ? (
        <View testID="swarm-pool-empty" style={styles.emptyBox}>
          <Text style={styles.emptyTitle}>
            {t("members.workerPool.emptyTitle")}
          </Text>
          {canScale ? (
            <Text style={styles.emptyBody}>
              {t("members.workerPool.emptyBody")}
            </Text>
          ) : null}
        </View>
      ) : null}

      {roles.length > 0 ? (
        <View style={isWide ? styles.poolRoleGrid : styles.listGap}>
          {roles.map((role) => (
            <PoolRoleRow
              key={role.roleId}
              role={role}
              target={edits[role.roleId]?.to ?? role.desired}
              isWide={isWide}
              pending={pending}
              theme={theme}
              styles={styles}
              t={t}
              onStep={canScale ? (delta) => step(role, delta) : undefined}
            />
          ))}
        </View>
      ) : null}

      {canScale ? (
        <View style={styles.scaleFooter}>
          <View testID="swarm-pool-scale-summary" style={styles.scaleSummary}>
            {changes.length > 0 ? (
              <Text style={styles.poolCountText}>
                {changes
                  .map(({ roleId, from, to }) =>
                    t("members.scale.change", { role: roleId, from, to }),
                  )
                  .join(" · ")}
              </Text>
            ) : (
              <Text style={styles.mutedText}>{t("members.scale.hint")}</Text>
            )}
            {added > 0 ? (
              <Text style={styles.mutedText}>
                {t("members.scale.upNotice", { count: added })}
              </Text>
            ) : null}
            {removed > 0 ? (
              <Text style={styles.mutedText}>
                {t("members.scale.downNotice", { count: removed })}
              </Text>
            ) : null}
          </View>
          <Pressable
            testID="swarm-pool-scale-confirm"
            accessibilityRole="button"
            accessibilityState={{ disabled: !canSubmit, busy: isScaling }}
            accessibilityHint={
              changes.length === 0 ? t("members.scale.unchanged") : undefined
            }
            disabled={!canSubmit}
            onPress={submit}
            style={[
              styles.actionBtn,
              canSubmit ? styles.actionBtnPrimary : styles.actionBtnDisabled,
            ]}
          >
            <Text
              style={
                canSubmit
                  ? styles.actionBtnPrimaryText
                  : styles.actionBtnDisabledText
              }
            >
              {isScaling
                ? t("members.scale.submittingAction")
                : t("members.scale.confirmAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {notice ? (
        <PoolNoticeBanner notice={notice} theme={theme} styles={styles} />
      ) : null}

      {unlistedWorkers.length > 0 ? (
        <View testID="swarm-pool-unlisted-workers" style={styles.listGap}>
          {unlistedWorkers.map((worker) => (
            <UnlistedWorkerRow
              key={worker.workerId}
              worker={worker}
              authorization={authorization}
              theme={theme}
              styles={styles}
              t={t}
              onJumpToTask={onJumpToTask}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

interface MemberRowLayoutMeta {
  readonly y: number;
  readonly groupKey:
    | "stopped"
    | "commander"
    | "leads"
    | "workers"
    | "orphan-helpers"
    | "other";
  readonly leadGroupKey?: string;
  readonly indentKey?: string;
}

/**
 * Full Members tab view (Blueprint Sections 4.3, 5.3, 8.1, 8.3).
 * Renders two strictly isolated sections:
 * - Section A: Official Swarm members (Root -> Leads + indented Helpers -> Workers -> Orphan Helpers).
 * - Section B: Active subagents outside the current task board (`otherAgents`), with independent counts.
 * With a v0.22 `pool`, a worker pool card comes before both, and above it a section
 * for stopped workers, if there are any.
 */
export function SwarmMembersView({
  board,
  dashboard,
  rootCommanderId,
  currentWorkspaceId,
  agentDisplayPartsById,
  agentLabelById,
  focusedMemberId,
  scrollTargetMemberId,
  scrollRequestSeq,
  onScrollMemberHandled,
  onRequestExternalScroll,
  externalScrollLayoutVersion,
  layoutMode = "medium",
  directoryRevoked = false,
  isLegacyServer,
  pool,
  runId,
  generation,
  onScalePool,
  onDecideAuthorization,
  poolActionPending = false,
  pendingAuthorization = null,
  poolActionNotice = null,
  theme,
  onOpenAgent,
  canOpenAgent = () => true,
  onJumpToTask,
  onFilterBoardByMember,
  onFocusMemberInGraph,
}: SwarmMembersViewProps) {
  const { t } = useTranslation(swarmMessages);
  const isNarrow = layoutMode === "narrow";
  const styles = useMemo(
    () => createMemberStyles(theme, isNarrow),
    [theme, isNarrow],
  );

  const effectiveIsLegacyServer = Boolean(
    isLegacyServer || (dashboard == null && board != null),
  );
  const effectiveRootCommanderId =
    rootCommanderId ?? dashboard?.rootCommanderId ?? null;

  const mergedDisplayMap = useMemo(
    () => mergeAgentDisplayMap(agentDisplayPartsById, agentLabelById),
    [agentDisplayPartsById, agentLabelById],
  );

  const officialModel = useMemo(
    () =>
      buildOfficialMembersModel({
        members: directoryRevoked ? [] : (dashboard?.members ?? []),
        rootCommanderId: effectiveRootCommanderId,
        membersTotal: directoryRevoked ? 0 : dashboard?.membersTotal,
        truncated: directoryRevoked ? false : dashboard?.truncated,
        tasks: directoryRevoked ? [] : (board?.tasks ?? []),
        graph:
          directoryRevoked || effectiveIsLegacyServer
            ? null
            : (dashboard?.graph ?? null),
        recentMessages: directoryRevoked ? [] : (board?.recentMessages ?? []),
        currentWorkspaceId,
        agentDisplayMap: mergedDisplayMap,
        pool: directoryRevoked ? null : pool,
      }),
    [
      board?.recentMessages,
      board?.tasks,
      currentWorkspaceId,
      dashboard?.graph,
      dashboard?.members,
      dashboard?.membersTotal,
      dashboard?.truncated,
      directoryRevoked,
      effectiveIsLegacyServer,
      effectiveRootCommanderId,
      mergedDisplayMap,
      pool,
    ],
  );

  const officialMemberIds = useMemo(() => {
    const ids = new Set<string>();
    for (const agentId of officialModel.byAgentId.keys()) {
      ids.add(agentId);
    }
    return ids;
  }, [officialModel.byAgentId]);

  const otherModel = useMemo(
    () =>
      buildOtherAgentsModel({
        otherAgents: directoryRevoked ? [] : (dashboard?.otherAgents ?? []),
        otherAgentsTotal: directoryRevoked ? 0 : dashboard?.otherAgentsTotal,
        otherAgentsActiveCount: directoryRevoked
          ? 0
          : dashboard?.otherAgentsActiveCount,
        truncated: directoryRevoked ? false : dashboard?.truncated,
        rootCommanderId: effectiveRootCommanderId,
        officialMemberIds,
        currentWorkspaceId,
        agentDisplayMap: mergedDisplayMap,
      }),
    [
      currentWorkspaceId,
      dashboard?.otherAgents,
      dashboard?.otherAgentsActiveCount,
      dashboard?.otherAgentsTotal,
      dashboard?.truncated,
      directoryRevoked,
      effectiveRootCommanderId,
      mergedDisplayMap,
      officialMemberIds,
    ],
  );

  const activeMemberIds = useMemo(() => {
    const ids = new Set<string>();
    if (directoryRevoked) return ids;
    for (const member of officialModel.orderedRows) {
      ids.add(member.agentId);
    }
    for (const agent of otherModel.items) {
      ids.add(agent.agentId);
    }
    return ids;
  }, [directoryRevoked, officialModel.orderedRows, otherModel.items]);

  const activeContainerKeys = useMemo(() => {
    const keys = new Set<string>();
    if (directoryRevoked) return keys;
    if (officialModel.stoppedRows.length > 0) {
      keys.add("stopped-section");
      keys.add("stopped-list");
    }
    keys.add("official-section");
    if (officialModel.orderedRows.length > 0) {
      keys.add("official-groups");
      if (officialModel.commander) {
        keys.add("group:commander");
      }
      if (officialModel.leadGroups.length > 0) {
        keys.add("group:leads");
        keys.add("group-list:leads");
        for (const group of officialModel.leadGroups) {
          keys.add(`lead-group:${group.lead.agentId}`);
          for (const helper of group.helpers) {
            if (helper.indentLevel === 1) {
              keys.add(`indent:${helper.agentId}`);
            }
          }
        }
      }
      if (officialModel.directWorkers.length > 0) {
        keys.add("group:workers");
        keys.add("group-list:workers");
      }
      if (officialModel.orphanHelpers.length > 0) {
        keys.add("group:orphan-helpers");
        keys.add("group-list:orphan-helpers");
        for (const orphan of officialModel.orphanHelpers) {
          if (orphan.indentLevel === 1) {
            keys.add(`indent:${orphan.agentId}`);
          }
        }
      }
    }
    if (otherModel.items.length > 0) {
      keys.add("other-section");
      keys.add("other-list");
    }
    return keys;
  }, [
    directoryRevoked,
    officialModel.commander,
    officialModel.directWorkers.length,
    officialModel.leadGroups,
    officialModel.orderedRows.length,
    officialModel.orphanHelpers,
    officialModel.stoppedRows.length,
    otherModel.items.length,
  ]);

  const containerYRef = useRef<Map<string, number | null>>(new Map());
  const rowLayoutRef = useRef<Map<string, MemberRowLayoutMeta>>(new Map());
  const activeMemberIdsRef = useRef<ReadonlySet<string>>(activeMemberIds);
  const activeContainerKeysRef = useRef<ReadonlySet<string>>(
    activeContainerKeys,
  );
  const pendingScrollRef = useRef<{ memberId: string; seq: number } | null>(
    null,
  );
  const handledScrollSeqRef = useRef<number | null>(null);

  activeMemberIdsRef.current = activeMemberIds;
  activeContainerKeysRef.current = activeContainerKeys;

  // Synchronously prune unmounted rows and containers whenever rendered members
  // or containers change so stale coordinates can never fire an external scroll.
  for (const cachedMemberId of [...rowLayoutRef.current.keys()]) {
    if (!activeMemberIds.has(cachedMemberId)) {
      rowLayoutRef.current.delete(cachedMemberId);
    }
  }
  for (const cachedContainerKey of [...containerYRef.current.keys()]) {
    if (!activeContainerKeys.has(cachedContainerKey)) {
      containerYRef.current.delete(cachedContainerKey);
    }
  }

  const computeMemberOffsetY = useCallback((memberId: string): number | null => {
    if (!activeMemberIdsRef.current.has(memberId)) return null;
    const meta = rowLayoutRef.current.get(memberId);
    if (!meta || !Number.isFinite(meta.y)) return null;
    const containers = containerYRef.current;
    const liveContainers = activeContainerKeysRef.current;
    const requiredKeys: string[] =
      meta.groupKey === "other" || meta.groupKey === "stopped"
        ? [`${meta.groupKey}-section`, `${meta.groupKey}-list`]
        : [
            "official-section",
            "official-groups",
            `group:${meta.groupKey}`,
            ...(meta.groupKey !== "commander"
              ? [`group-list:${meta.groupKey}`]
              : []),
            ...(meta.leadGroupKey ? [`lead-group:${meta.leadGroupKey}`] : []),
            ...(meta.indentKey ? [`indent:${meta.indentKey}`] : []),
          ];

    let total = 0;
    for (const key of requiredKeys) {
      if (!liveContainers.has(key)) {
        return null;
      }
      const containerY = containers.get(key);
      if (
        containerY === undefined ||
        containerY === null ||
        !Number.isFinite(containerY)
      ) {
        return null;
      }
      total += containerY;
    }
    return total + meta.y;
  }, []);

  const tryFlushPendingMemberScroll = useCallback((): boolean => {
    const pending = pendingScrollRef.current;
    if (!pending) return false;
    if (handledScrollSeqRef.current === pending.seq) {
      pendingScrollRef.current = null;
      return true;
    }
    if (!activeMemberIdsRef.current.has(pending.memberId)) {
      return false;
    }
    const offsetY = computeMemberOffsetY(pending.memberId);
    if (offsetY === null) return false;
    if (typeof onRequestExternalScroll !== "function") {
      return false;
    }
    const scrolled = onRequestExternalScroll(Math.max(0, offsetY)) === true;
    if (!scrolled) {
      return false;
    }
    pendingScrollRef.current = null;
    handledScrollSeqRef.current = pending.seq;
    onScrollMemberHandled?.(pending.seq);
    return true;
  }, [computeMemberOffsetY, onRequestExternalScroll, onScrollMemberHandled]);

  const recordContainerY = useCallback(
    (key: string, y: number) => {
      if (!Number.isFinite(y)) return;
      if (!activeContainerKeysRef.current.has(key)) return;
      containerYRef.current.set(key, y);
      tryFlushPendingMemberScroll();
    },
    [tryFlushPendingMemberScroll],
  );

  const recordRowLayout = useCallback(
    (memberId: string, meta: MemberRowLayoutMeta) => {
      if (!Number.isFinite(meta.y)) return;
      if (!activeMemberIdsRef.current.has(memberId)) return;
      rowLayoutRef.current.set(memberId, meta);
      tryFlushPendingMemberScroll();
    },
    [tryFlushPendingMemberScroll],
  );

  useEffect(() => {
    containerYRef.current.clear();
    rowLayoutRef.current.clear();
  }, [layoutMode]);

  useEffect(() => {
    if (directoryRevoked) {
      containerYRef.current.clear();
      rowLayoutRef.current.clear();
      pendingScrollRef.current = null;
      return;
    }
    const normalizedTarget =
      typeof scrollTargetMemberId === "string"
        ? scrollTargetMemberId.trim()
        : "";
    if (
      !normalizedTarget ||
      typeof scrollRequestSeq !== "number" ||
      !Number.isFinite(scrollRequestSeq) ||
      scrollRequestSeq <= 0
    ) {
      return;
    }
    if (handledScrollSeqRef.current === scrollRequestSeq) {
      return;
    }
    pendingScrollRef.current = {
      memberId: normalizedTarget,
      seq: scrollRequestSeq,
    };
    tryFlushPendingMemberScroll();
  }, [
    directoryRevoked,
    scrollRequestSeq,
    scrollTargetMemberId,
    tryFlushPendingMemberScroll,
  ]);

  useEffect(() => {
    if (directoryRevoked) return;
    tryFlushPendingMemberScroll();
  }, [
    directoryRevoked,
    externalScrollLayoutVersion,
    tryFlushPendingMemberScroll,
  ]);

  if (directoryRevoked) {
    return (
      <View testID="swarm-members-view" style={styles.root}>
        <View
          testID="swarm-members-revoked-empty"
          style={styles.sectionCard}
        >
          <View style={styles.sectionHeaderLeft}>
            <Icon
              name="ShieldAlert"
              size={15}
              color={theme.colors.statusWarning}
            />
            <Text style={styles.emptyTitle}>
              {t("dashboard.unresolvedRootTitle")}
            </Text>
          </View>
          <Text style={styles.emptyBody}>
            {t("dashboard.unresolvedRootBody")}
          </Text>
        </View>
      </View>
    );
  }

  const showDirectoryIncomplete = Boolean(
    dashboard != null && !dashboard.directoryComplete,
  );
  const showInteractionsDegradedNote = Boolean(
    effectiveIsLegacyServer || officialModel.interactionsDegraded,
  );
  const run =
    runId != null && generation != null ? { runId, generation } : board;
  const scaleScope =
    onScalePool && run && currentWorkspaceId && effectiveRootCommanderId
      ? {
          workspaceId: currentWorkspaceId,
          rootCommanderId: effectiveRootCommanderId,
          board: run,
        }
      : null;
  const runActive = !board || board.status === "active";
  const unlistedStoppedWorkers =
    officialModel.pool?.unlistedStoppedWorkers ?? [];
  const stoppedCount =
    officialModel.stoppedRows.length + unlistedStoppedWorkers.length;
  const authorization =
    onDecideAuthorization && runActive
      ? {
          onDecide: onDecideAuthorization,
          locked: poolActionPending,
          submitting: pendingAuthorization,
        }
      : undefined;

  return (
    <View testID="swarm-members-view" style={styles.root}>
      {effectiveIsLegacyServer ? (
        <View
          testID="swarm-members-legacy-notice"
          style={styles.noticeBanner}
        >
          <Icon name="Info" size={13} color={theme.colors.statusWarning} />
          <Text style={styles.noticeText}>
            {t("dashboard.legacyServerLimitedNotice")}
          </Text>
        </View>
      ) : null}

      {showDirectoryIncomplete ? (
        <View
          testID="swarm-members-directory-incomplete"
          style={styles.noticeBannerInfo}
        >
          <Icon
            name="RefreshCw"
            size={12}
            color={theme.colors.foregroundMuted}
          />
          <Text style={styles.noticeMutedText}>
            {t("dashboard.directoryIncompleteNotice")}
          </Text>
        </View>
      ) : null}

      {stoppedCount > 0 ? (
        <View
          testID="swarm-members-stopped-section"
          onLayout={(event: LayoutChangeEvent) =>
            recordContainerY("stopped-section", event.nativeEvent.layout.y)
          }
          style={styles.stoppedSectionCard}
        >
          <View style={styles.sectionHeaderLeft}>
            <Icon
              name="AlertTriangle"
              size={14}
              color={theme.colors.statusWarning}
            />
            <Text
              testID="swarm-members-stopped-title"
              style={styles.sectionTitle}
            >
              {t("members.workerPool.stoppedTitle", { count: stoppedCount })}
            </Text>
          </View>
          <View
            testID="swarm-members-stopped-list"
            onLayout={(event: LayoutChangeEvent) =>
              recordContainerY("stopped-list", event.nativeEvent.layout.y)
            }
            style={styles.listGap}
          >
            {officialModel.stoppedRows.map((member) => (
              <OfficialMemberRow
                key={`stopped-${member.agentId}`}
                member={member}
                focused={focusedMemberId === member.agentId}
                isLegacyServer={effectiveIsLegacyServer}
                directoryRevoked={directoryRevoked}
                theme={theme}
                styles={styles}
                t={t}
                onOpenAgent={
                  canOpenAgent(member.agentId, member.agentWorkspaceId)
                    ? onOpenAgent
                    : undefined
                }
                onJumpToTask={onJumpToTask}
                onFilterBoardByMember={onFilterBoardByMember}
                onFocusMemberInGraph={onFocusMemberInGraph}
                onRowLayout={(y) =>
                  recordRowLayout(member.agentId, { y, groupKey: "stopped" })
                }
              />
            ))}
            {unlistedStoppedWorkers.map((worker) => (
              <UnlistedWorkerRow
                key={`stopped-${worker.workerId}`}
                worker={worker}
                theme={theme}
                styles={styles}
                t={t}
                onJumpToTask={onJumpToTask}
              />
            ))}
          </View>
        </View>
      ) : null}

      {officialModel.pool ? (
        <WorkerPoolCard
          key={`pool-${run?.runId}-${run?.generation}`}
          pool={officialModel.pool}
          scaleScope={scaleScope}
          runActive={runActive}
          isWide={layoutMode === "wide"}
          pending={poolActionPending}
          notice={poolActionNotice}
          authorization={authorization}
          theme={theme}
          styles={styles}
          t={t}
          onScalePool={onScalePool}
          onJumpToTask={onJumpToTask}
        />
      ) : null}

      {/* Section A: Official Swarm Members */}
      <View
        testID="swarm-members-official-section"
        onLayout={(event: LayoutChangeEvent) =>
          recordContainerY("official-section", event.nativeEvent.layout.y)
        }
        style={styles.sectionCard}
      >
        <View style={styles.sectionHeader}>
          <View style={styles.sectionHeaderLeft}>
            <Icon name="Shield" size={14} color={theme.colors.accent} />
            <Text
              testID="swarm-members-official-title"
              style={styles.sectionTitle}
            >
              {t("members.officialSectionTitle", {
                count: officialModel.totalMemberCount,
              })}
            </Text>
          </View>
        </View>

        {showInteractionsDegradedNote ? (
          <View
            testID="swarm-members-interactions-degraded-note"
            style={styles.noticeBannerInfo}
          >
            <Icon
              name="AlertCircle"
              size={12}
              color={theme.colors.statusWarning}
            />
            <Text style={styles.noticeMutedText}>
              {t("members.interactionsLimitedNote")}
            </Text>
          </View>
        ) : null}

        {officialModel.truncated ? (
          <View
            testID="swarm-members-official-truncated"
            style={styles.noticeBannerInfo}
          >
            <Icon name="Info" size={12} color={theme.colors.foregroundMuted} />
            <Text style={styles.noticeMutedText}>
              {t("dashboard.projectionTruncatedNotice")}
            </Text>
          </View>
        ) : null}

        {officialModel.orderedRows.length === 0 ? (
          <View
            testID="swarm-members-official-empty"
            style={styles.emptyBox}
          >
            <Text style={styles.emptyTitle}>
              {t("members.emptyOfficialTitle")}
            </Text>
            <Text style={styles.emptyBody}>
              {t("members.emptyOfficialBody")}
            </Text>
          </View>
        ) : (
          <View
            testID="swarm-members-official-groups"
            onLayout={(event: LayoutChangeEvent) =>
              recordContainerY("official-groups", event.nativeEvent.layout.y)
            }
            style={styles.listGap}
          >
            {officialModel.commander ? (
              <View
                testID="swarm-members-group-commander"
                onLayout={(event: LayoutChangeEvent) =>
                  recordContainerY("group:commander", event.nativeEvent.layout.y)
                }
                style={styles.groupBlock}
              >
                <Text style={styles.groupHeaderText}>
                  {t("members.commanderGroupTitle")}
                </Text>
                <OfficialMemberRow
                  member={officialModel.commander}
                  focused={focusedMemberId === officialModel.commander.agentId}
                  isLegacyServer={effectiveIsLegacyServer}
                  directoryRevoked={directoryRevoked}
                  theme={theme}
                  styles={styles}
                  t={t}
                  onOpenAgent={onOpenAgent}
                  onJumpToTask={onJumpToTask}
                  onFilterBoardByMember={onFilterBoardByMember}
                  onFocusMemberInGraph={onFocusMemberInGraph}
                  onRowLayout={(y) =>
                    recordRowLayout(officialModel.commander!.agentId, {
                      y,
                      groupKey: "commander",
                    })
                  }
                />
              </View>
            ) : null}

            {officialModel.leadGroups.length > 0 ? (
              <View
                testID="swarm-members-group-leads"
                onLayout={(event: LayoutChangeEvent) =>
                  recordContainerY("group:leads", event.nativeEvent.layout.y)
                }
                style={styles.groupBlock}
              >
                <Text style={styles.groupHeaderText}>
                  {t("members.leadsGroupTitle")}
                </Text>
                <View
                  testID="swarm-members-group-list-leads"
                  onLayout={(event: LayoutChangeEvent) =>
                    recordContainerY(
                      "group-list:leads",
                      event.nativeEvent.layout.y,
                    )
                  }
                  style={styles.listGap}
                >
                  {officialModel.leadGroups.map((group) => (
                    <View
                      key={`lead-group-${group.lead.agentId}`}
                      testID={`swarm-members-lead-group-${group.lead.agentId}`}
                      onLayout={(event: LayoutChangeEvent) =>
                        recordContainerY(
                          `lead-group:${group.lead.agentId}`,
                          event.nativeEvent.layout.y,
                        )
                      }
                      style={styles.listGap}
                    >
                      <OfficialMemberRow
                        member={group.lead}
                        focused={focusedMemberId === group.lead.agentId}
                        isLegacyServer={effectiveIsLegacyServer}
                        directoryRevoked={directoryRevoked}
                        authorization={authorization}
                        theme={theme}
                        styles={styles}
                        t={t}
                        onOpenAgent={onOpenAgent}
                        onJumpToTask={onJumpToTask}
                        onFilterBoardByMember={onFilterBoardByMember}
                        onFocusMemberInGraph={onFocusMemberInGraph}
                        onRowLayout={(y) =>
                          recordRowLayout(group.lead.agentId, {
                            y,
                            groupKey: "leads",
                            leadGroupKey: group.lead.agentId,
                          })
                        }
                      />
                      {group.helpers.map((helper) => (
                        <OfficialMemberRow
                          key={`helper-${helper.agentId}`}
                          member={helper}
                          focused={focusedMemberId === helper.agentId}
                          isLegacyServer={effectiveIsLegacyServer}
                          directoryRevoked={directoryRevoked}
                          authorization={authorization}
                          theme={theme}
                          styles={styles}
                          t={t}
                          onOpenAgent={onOpenAgent}
                          onJumpToTask={onJumpToTask}
                          onFilterBoardByMember={onFilterBoardByMember}
                          onFocusMemberInGraph={onFocusMemberInGraph}
                          onIndentLayout={(y) =>
                            recordContainerY(`indent:${helper.agentId}`, y)
                          }
                          onRowLayout={(y) =>
                            recordRowLayout(helper.agentId, {
                              y,
                              groupKey: "leads",
                              leadGroupKey: group.lead.agentId,
                              indentKey: helper.agentId,
                            })
                          }
                        />
                      ))}
                    </View>
                  ))}
                </View>
              </View>
            ) : null}

            {officialModel.directWorkers.length > 0 ? (
              <View
                testID="swarm-members-group-workers"
                onLayout={(event: LayoutChangeEvent) =>
                  recordContainerY("group:workers", event.nativeEvent.layout.y)
                }
                style={styles.groupBlock}
              >
                <Text style={styles.groupHeaderText}>
                  {t("members.workersGroupTitle")}
                </Text>
                <View
                  testID="swarm-members-group-list-workers"
                  onLayout={(event: LayoutChangeEvent) =>
                    recordContainerY(
                      "group-list:workers",
                      event.nativeEvent.layout.y,
                    )
                  }
                  style={styles.listGap}
                >
                  {officialModel.directWorkers.map((worker) => (
                    <OfficialMemberRow
                      key={`worker-${worker.agentId}`}
                      member={worker}
                      focused={focusedMemberId === worker.agentId}
                      isLegacyServer={effectiveIsLegacyServer}
                      directoryRevoked={directoryRevoked}
                      authorization={authorization}
                      theme={theme}
                      styles={styles}
                      t={t}
                      onOpenAgent={onOpenAgent}
                      onJumpToTask={onJumpToTask}
                      onFilterBoardByMember={onFilterBoardByMember}
                      onFocusMemberInGraph={onFocusMemberInGraph}
                      onRowLayout={(y) =>
                        recordRowLayout(worker.agentId, {
                          y,
                          groupKey: "workers",
                        })
                      }
                    />
                  ))}
                </View>
              </View>
            ) : null}

            {officialModel.orphanHelpers.length > 0 ? (
              <View
                testID="swarm-members-group-orphan-helpers"
                onLayout={(event: LayoutChangeEvent) =>
                  recordContainerY(
                    "group:orphan-helpers",
                    event.nativeEvent.layout.y,
                  )
                }
                style={styles.groupBlock}
              >
                <Text style={styles.groupHeaderText}>
                  {t("members.roleKind.helper")}
                </Text>
                <View
                  testID="swarm-members-group-list-orphan-helpers"
                  onLayout={(event: LayoutChangeEvent) =>
                    recordContainerY(
                      "group-list:orphan-helpers",
                      event.nativeEvent.layout.y,
                    )
                  }
                  style={styles.listGap}
                >
                  {officialModel.orphanHelpers.map((orphan) => (
                    <OfficialMemberRow
                      key={`orphan-helper-${orphan.agentId}`}
                      member={orphan}
                      focused={focusedMemberId === orphan.agentId}
                      isLegacyServer={effectiveIsLegacyServer}
                      directoryRevoked={directoryRevoked}
                      authorization={authorization}
                      theme={theme}
                      styles={styles}
                      t={t}
                      onOpenAgent={onOpenAgent}
                      onJumpToTask={onJumpToTask}
                      onFilterBoardByMember={onFilterBoardByMember}
                      onFocusMemberInGraph={onFocusMemberInGraph}
                      onIndentLayout={(y) =>
                        recordContainerY(`indent:${orphan.agentId}`, y)
                      }
                      onRowLayout={(y) =>
                        recordRowLayout(orphan.agentId, {
                          y,
                          groupKey: "orphan-helpers",
                          indentKey:
                            orphan.indentLevel === 1
                              ? orphan.agentId
                              : undefined,
                        })
                      }
                    />
                  ))}
                </View>
              </View>
            ) : null}
          </View>
        )}
      </View>

      {/* Section B: Active Subagents Outside This Board */}
      <View
        testID="swarm-members-other-section"
        onLayout={(event: LayoutChangeEvent) =>
          recordContainerY("other-section", event.nativeEvent.layout.y)
        }
        style={styles.otherSectionCard}
      >
        <View style={styles.sectionHeader}>
          <View style={styles.sectionHeaderLeft}>
            <Icon name="Layers" size={14} color={theme.colors.statusWarning} />
            <Text
              testID="swarm-other-agents-title"
              style={styles.sectionTitle}
            >
              {t("members.otherAgentsTitle", { count: otherModel.totalCount })}
            </Text>
          </View>

          {otherModel.capacityUsingCount > 0 ? (
            <View
              testID="swarm-other-agents-capacity-pill"
              style={[styles.pill, styles.pillWarning]}
            >
              <Icon name="Zap" size={10} color={theme.colors.statusWarning} />
              <Text style={styles.pillTextWarning}>
                {`${t("members.otherAgentsUsesCapacityBadge")} · ${otherModel.capacityUsingCount}`}
              </Text>
            </View>
          ) : null}
        </View>

        <Text
          testID="swarm-other-agents-description"
          style={styles.sectionDescription}
        >
          {t("members.otherAgentsDescription")}
        </Text>

        {otherModel.items.length === 0 ? (
          <View
            testID="swarm-other-agents-empty"
            style={styles.emptyBox}
          >
            <Text style={styles.emptyBody}>
              {t("members.otherAgentsEmpty")}
            </Text>
          </View>
        ) : (
          <View
            testID="swarm-members-other-list"
            onLayout={(event: LayoutChangeEvent) =>
              recordContainerY("other-list", event.nativeEvent.layout.y)
            }
            style={styles.listGap}
          >
            {otherModel.items.map((agent) => (
              <OtherAgentRow
                key={`other-${agent.agentId}`}
                agent={agent}
                compact={false}
                focused={focusedMemberId === agent.agentId}
                directoryRevoked={directoryRevoked}
                testIdPrefix="swarm-other-agent"
                theme={theme}
                styles={styles}
                t={t}
                onOpenAgent={onOpenAgent}
                onRowLayout={(y) =>
                  recordRowLayout(agent.agentId, {
                    y,
                    groupKey: "other",
                  })
                }
              />
            ))}
          </View>
        )}

        {otherModel.truncated ? (
          <Text
            testID="swarm-other-agents-truncated"
            style={styles.mutedText}
          >
            {t("members.otherAgentsTruncatedNote", {
              shown: otherModel.count,
              total: otherModel.totalCount,
            })}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/**
 * Compact summary card for active subagents outside the current task board,
 * designed for the Overview tab (Blueprint Sections 2.3, 4.1, 4.3, 5.3).
 * Returns `null` when empty or revoked so no empty placeholder clutter is rendered.
 */
export function SwarmOtherAgentsSummaryCard({
  dashboard,
  otherAgents,
  otherAgentsTotal,
  otherAgentsActiveCount,
  truncated,
  rootCommanderId,
  officialMemberIds,
  currentWorkspaceId,
  agentDisplayPartsById,
  agentLabelById,
  previewLimit = SWARM_OTHER_AGENTS_DEFAULT_PREVIEW_LIMIT,
  layoutMode = "medium",
  directoryRevoked = false,
  theme,
  onOpenAgent,
  onOpenMembersTab,
}: SwarmOtherAgentsSummaryCardProps) {
  const { t } = useTranslation(swarmMessages);
  const isNarrow = layoutMode === "narrow";
  const styles = useMemo(
    () => createMemberStyles(theme, isNarrow),
    [theme, isNarrow],
  );

  const mergedDisplayMap = useMemo(
    () => mergeAgentDisplayMap(agentDisplayPartsById, agentLabelById),
    [agentDisplayPartsById, agentLabelById],
  );

  const effectiveOfficialIds = useMemo(() => {
    const ids = new Set<string>();
    if (officialMemberIds) {
      for (const id of officialMemberIds) {
        ids.add(id);
      }
    }
    if (dashboard?.members) {
      for (const member of dashboard.members) {
        const trimmed = member.agentId.trim();
        if (trimmed) ids.add(trimmed);
      }
    }
    return ids;
  }, [dashboard?.members, officialMemberIds]);

  const effectiveOtherAgents = otherAgents ?? dashboard?.otherAgents ?? [];
  const effectiveOtherAgentsTotal =
    otherAgentsTotal ?? dashboard?.otherAgentsTotal;
  const effectiveOtherAgentsActiveCount =
    otherAgentsActiveCount ?? dashboard?.otherAgentsActiveCount;
  const effectiveTruncated = truncated ?? dashboard?.truncated;
  const effectiveRootCommanderId =
    rootCommanderId ?? dashboard?.rootCommanderId ?? null;

  const otherModel = useMemo(
    () =>
      buildOtherAgentsModel({
        otherAgents: directoryRevoked ? [] : effectiveOtherAgents,
        otherAgentsTotal: directoryRevoked ? 0 : effectiveOtherAgentsTotal,
        otherAgentsActiveCount: directoryRevoked
          ? 0
          : effectiveOtherAgentsActiveCount,
        truncated: directoryRevoked ? false : effectiveTruncated,
        rootCommanderId: effectiveRootCommanderId,
        officialMemberIds: effectiveOfficialIds,
        currentWorkspaceId,
        agentDisplayMap: mergedDisplayMap,
        previewLimit,
      }),
    [
      currentWorkspaceId,
      directoryRevoked,
      effectiveOfficialIds,
      effectiveOtherAgents,
      effectiveOtherAgentsActiveCount,
      effectiveOtherAgentsTotal,
      effectiveRootCommanderId,
      effectiveTruncated,
      mergedDisplayMap,
      previewLimit,
    ],
  );

  if (directoryRevoked || otherModel.items.length === 0) {
    return null;
  }

  return (
    <View
      testID="swarm-other-agents-summary-card"
      style={styles.summaryCard}
    >
      <View style={styles.sectionHeader}>
        <View style={styles.sectionHeaderLeft}>
          <Icon name="Layers" size={14} color={theme.colors.statusWarning} />
          <Text
            testID="swarm-other-summary-title"
            style={styles.sectionTitle}
          >
            {t("members.otherAgentsTitle", { count: otherModel.totalCount })}
          </Text>
        </View>

        {otherModel.capacityUsingCount > 0 ? (
          <View
            testID="swarm-other-summary-capacity-pill"
            style={[styles.pill, styles.pillWarning]}
          >
            <Icon name="Zap" size={10} color={theme.colors.statusWarning} />
            <Text style={styles.pillTextWarning}>
              {`${t("members.otherAgentsUsesCapacityBadge")} · ${otherModel.capacityUsingCount}`}
            </Text>
          </View>
        ) : null}
      </View>

      <Text
        testID="swarm-other-summary-description"
        style={styles.sectionDescription}
      >
        {t("members.otherAgentsDescription")}
      </Text>

      <View style={styles.listGap}>
        {otherModel.previewItems.map((agent) => (
          <OtherAgentRow
            key={`other-summary-${agent.agentId}`}
            agent={agent}
            compact
            directoryRevoked={directoryRevoked}
            testIdPrefix="swarm-other-summary"
            theme={theme}
            styles={styles}
            t={t}
            onOpenAgent={onOpenAgent}
          />
        ))}
      </View>

      {otherModel.hasOverflow ? (
        <Pressable
          testID="swarm-other-summary-view-all"
          accessibilityRole="button"
          accessibilityState={{ disabled: !onOpenMembersTab }}
          accessibilityLabel={t("members.otherAgentsViewAllAction", {
            count: otherModel.totalCount,
          })}
          disabled={!onOpenMembersTab}
          onPress={onOpenMembersTab ? () => onOpenMembersTab() : undefined}
          style={[
            styles.viewAllBtn,
            !onOpenMembersTab ? styles.actionBtnDisabled : null,
          ]}
        >
          <Text
            style={
              onOpenMembersTab
                ? styles.actionBtnPrimaryText
                : styles.actionBtnDisabledText
            }
          >
            {t("members.otherAgentsViewAllAction", {
              count: otherModel.totalCount,
            })}
          </Text>
          <Icon
            name="ChevronRight"
            size={12}
            color={
              onOpenMembersTab
                ? theme.colors.accent
                : theme.colors.foregroundMuted
            }
          />
        </Pressable>
      ) : null}
    </View>
  );
}
