import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef } from "react";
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
  SwarmRoleKind,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import type { BoardAgentDisplayMap } from "./swarm-board-model.ts";
import type { SwarmDashboardLayoutMode } from "./swarm-dashboard-model.ts";
import {
  buildOfficialMembersModel,
  buildOtherAgentsModel,
  SWARM_OTHER_AGENTS_DEFAULT_PREVIEW_LIMIT,
  type SwarmMemberItem,
  type SwarmMemberStatusBadge,
  type SwarmOtherAgentItem,
  type SwarmOtherAgentStatusBadge,
} from "./swarm-members-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

type PluginTheme = PluginSurfaceProps["theme"];
type SwarmTranslator = ReturnType<typeof useSwarmTranslator>;

function useSwarmTranslator() {
  return useTranslation(swarmMessages).t;
}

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
  readonly theme: PluginTheme;
  readonly onOpenAgent?: (agentId: string, workspaceId: string | null) => void;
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
  });
}

type MemberStyles = ReturnType<typeof createMemberStyles>;

interface OfficialMemberRowProps {
  readonly member: SwarmMemberItem;
  readonly focused: boolean;
  readonly isLegacyServer: boolean;
  readonly directoryRevoked: boolean;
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
  const statusColor = getStatusColor(member.statusBadge, theme.colors);
  const statusLabel = t(getStatusLabelKey(member.statusBadge));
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
            </View>
          </View>
        </View>

        <View
          testID={`swarm-member-status-${member.agentId}`}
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

      <View style={styles.metaRow}>
        <View style={styles.metaLeft}>
          {member.boundTaskIds.length > 0 ? (
            member.boundTaskIds.map((taskId) => {
              const isPrimary = taskId === member.taskId;
              const taskColor = isPrimary
                ? getTaskStatusColor(member.taskStatus, theme.colors)
                : theme.colors.accent;
              const badgeBase = t("members.taskBadge", { taskId });
              const badgeText =
                isPrimary &&
                member.taskTitle &&
                member.taskTitle.trim() &&
                member.taskTitle.trim() !== taskId
                  ? `${badgeBase} · ${member.taskTitle.trim()}`
                  : badgeBase;

              if (onJumpToTask) {
                return (
                  <Pressable
                    key={`task-${member.agentId}-${taskId}`}
                    testID={`swarm-member-task-${member.agentId}-${taskId}`}
                    accessibilityRole="button"
                    accessibilityLabel={`${t("members.locateTaskAction")}: ${taskId}`}
                    onPress={() => onJumpToTask(taskId)}
                    style={[
                      styles.pill,
                      styles.pillShrinkable,
                      {
                        borderColor: `${taskColor}50`,
                        backgroundColor: `${taskColor}14`,
                      },
                    ]}
                  >
                    <Icon
                      name="CornerDownRight"
                      size={10}
                      color={taskColor}
                    />
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="tail"
                      style={[styles.taskPillText, { color: taskColor }]}
                    >
                      {badgeText}
                    </Text>
                  </Pressable>
                );
              }

              return (
                <View
                  key={`task-${member.agentId}-${taskId}`}
                  testID={`swarm-member-task-${member.agentId}-${taskId}`}
                  style={[
                    styles.pill,
                    styles.pillShrinkable,
                    styles.pillMuted,
                  ]}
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
                    {badgeText}
                  </Text>
                </View>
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

      {member.isCrossWorkspace && member.agentWorkspaceId ? (
        <Text style={styles.mutedText}>
          {t("members.crossWorkspaceOpenHint", {
            workspaceId: member.agentWorkspaceId,
          })}
        </Text>
      ) : null}

      <View style={styles.actionsRow}>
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
            canOpenSession ? styles.actionBtnPrimary : styles.actionBtnDisabled,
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

interface MemberRowLayoutMeta {
  readonly y: number;
  readonly groupKey: "commander" | "leads" | "workers" | "orphan-helpers" | "other";
  readonly leadGroupKey?: string;
  readonly indentKey?: string;
}

/**
 * Full Members tab view (Blueprint Sections 4.3, 5.3, 8.1, 8.3).
 * Renders two strictly isolated sections:
 * - Section A: Official Swarm members (Root -> Leads + indented Helpers -> Workers -> Orphan Helpers).
 * - Section B: Active subagents outside the current task board (`otherAgents`), with independent counts.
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
  theme,
  onOpenAgent,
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
      meta.groupKey === "other"
        ? ["other-section", "other-list"]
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
