import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { StyleSheet } from "react-native";
import type { SwarmRoleKind } from "../shared/contracts.ts";
import { getAccentTextColor, getMarkedTextStyle } from "./accent-text.ts";
import type {
  SwarmMemberItem,
  SwarmMemberStatusBadge,
} from "./swarm-members-model.ts";

type PluginTheme = PluginSurfaceProps["theme"];

export function getMemberStatusLabelKey(
  badge: SwarmMemberStatusBadge,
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
    default:
      return "members.status.idle";
  }
}

export function getRoleKindLabelKey(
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
    case "helper":
      return "members.roleKind.helper";
    case "worker":
    default:
      return "members.roleKind.worker";
  }
}

/** The title of the member's current task, unless it only repeats the task ID. */
export function getCurrentTaskTitle(
  member: Pick<SwarmMemberItem, "taskId" | "taskTitle">,
): string | null {
  const title = member.taskTitle?.trim();
  return title && title !== member.taskId ? title : null;
}

export function resolveStatusDotColor(
  badge: SwarmMemberStatusBadge,
  theme: PluginTheme,
): string {
  switch (badge) {
    case "running":
      return theme.colors.statusSuccess;
    case "initializing":
      return theme.colors.accent;
    case "pendingWakeup":
      return theme.colors.statusWarning;
    case "error":
      return theme.colors.statusDanger;
    case "idle":
    default:
      return theme.colors.foregroundMuted;
  }
}

export type SwarmGraphStyles = ReturnType<typeof createGraphStyles>;

/** The styles that the parts of the graph share. */
export function createGraphStyles(theme: PluginTheme) {
  const selectedTint = `${theme.colors.accent}20`;
  const countTint = `${theme.colors.accent}1A`;
  const buttonTint = `${theme.colors.accent}1C`;

  return StyleSheet.create({
    root: {
      gap: 10,
    },
    toolbar: {
      padding: 10,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      gap: 8,
    },
    toolbarRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      gap: 6,
    },
    chip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
    },
    chipActive: {
      borderColor: theme.colors.accent,
      backgroundColor: selectedTint,
    },
    chipText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11.5,
      fontWeight: "600",
    },
    chipTextActive: getMarkedTextStyle(theme.colors, "bold", [
      theme.colors.surface1,
      selectedTint,
    ]),
    dividerDot: {
      width: 3,
      height: 3,
      borderRadius: 999,
      backgroundColor: theme.colors.border,
      marginHorizontal: 2,
    },
    metaRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 6,
    },
    scopeRow: {
      flexShrink: 1,
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      gap: 6,
    },
    scopeText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "500",
    },
    announcementPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: `${theme.colors.statusWarning}66`,
      backgroundColor: `${theme.colors.statusWarning}18`,
    },
    announcementPillText: {
      color: theme.colors.statusWarning,
      fontSize: 11,
      fontWeight: "700",
    },
    announcementCard: {
      padding: 9,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: `${theme.colors.statusWarning}55`,
      backgroundColor: theme.colors.surface0,
      gap: 6,
    },
    announcementTitle: {
      color: theme.colors.foreground,
      fontSize: 12,
      fontWeight: "700",
    },
    announcementBody: {
      color: theme.colors.foregroundMuted,
      fontSize: 11.5,
      lineHeight: 16,
    },
    noticeRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 8,
      paddingVertical: 5,
      borderRadius: 7,
      borderWidth: 1,
      borderColor: `${theme.colors.statusWarning}48`,
      backgroundColor: `${theme.colors.statusWarning}12`,
    },
    noticeText: {
      flex: 1,
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      lineHeight: 15,
    },
    focusBanner: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      paddingHorizontal: 9,
      paddingVertical: 6,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: `${theme.colors.accent}55`,
      backgroundColor: `${theme.colors.accent}14`,
    },
    focusBannerText: {
      flex: 1,
      color: theme.colors.foreground,
      fontSize: 11.5,
      fontWeight: "600",
    },
    clearFocusButton: {
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
    },
    clearFocusText: {
      color: theme.colors.foreground,
      fontSize: 11,
      fontWeight: "600",
    },
    emptyCard: {
      padding: 20,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      alignItems: "center",
      gap: 6,
    },
    emptyInlineBanner: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
    },
    emptyTitle: {
      color: theme.colors.foreground,
      fontSize: 13,
      fontWeight: "700",
    },
    emptyBody: {
      color: theme.colors.foregroundMuted,
      fontSize: 12,
      lineHeight: 17,
    },
    canvasFrame: {
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
      overflow: "hidden",
    },
    verticalScrollContent: {
      flexGrow: 1,
    },
    horizontalScrollContent: {
      flexGrow: 1,
      justifyContent: "center",
    },
    canvas: {
      position: "relative",
    },
    overlayLayer: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
    },
    badgePill: {
      position: "absolute",
      alignItems: "center",
      justifyContent: "center",
      borderRadius: 999,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      paddingHorizontal: 6,
    },
    badgePillHighlighted: {
      borderColor: theme.colors.accent,
      backgroundColor: theme.colors.surface2,
    },
    badgeText: {
      color: theme.colors.foreground,
      fontSize: 10.5,
      fontWeight: "700",
    },
    nodeCapsule: {
      position: "absolute",
      borderRadius: 12,
      paddingHorizontal: 10,
      paddingVertical: 6,
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    statusDot: {
      width: 7,
      height: 7,
      borderRadius: 999,
    },
    nodeTextGroup: {
      flex: 1,
      minWidth: 0,
    },
    nodeLabelRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
    },
    nodeLabel: {
      flexShrink: 1,
      color: theme.colors.foreground,
      fontSize: 12,
      fontWeight: "600",
    },
    nodeDisambiguator: {
      flexShrink: 0,
      color: theme.colors.foregroundMuted,
      fontSize: 10,
      fontWeight: "600",
    },
    nodeTask: {
      color: theme.colors.foregroundMuted,
      fontSize: 10,
    },
    rootAnnouncementMini: {
      flexShrink: 0,
      paddingHorizontal: 5,
      paddingVertical: 1,
      borderRadius: 999,
      backgroundColor: `${theme.colors.statusWarning}22`,
    },
    rootAnnouncementMiniText: {
      color: theme.colors.statusWarning,
      fontSize: 9.5,
      fontWeight: "700",
    },
    detailCard: {
      padding: 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      gap: 10,
    },
    detailHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
    },
    detailTitleRow: {
      flex: 1,
      minWidth: 0,
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    detailTitle: {
      flexShrink: 1,
      color: theme.colors.foreground,
      fontSize: 13.5,
      fontWeight: "700",
    },
    detailTagRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      gap: 6,
    },
    detailTag: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 7,
      paddingVertical: 2.5,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
    },
    detailTagShrinkable: {
      flexShrink: 1,
      minWidth: 0,
    },
    detailTagText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "600",
    },
    detailSection: {
      gap: 5,
    },
    detailSectionHeading: {
      color: theme.colors.foregroundMuted,
      fontSize: 11.5,
      fontWeight: "700",
    },
    detailEdgeRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      paddingHorizontal: 8,
      paddingVertical: 6,
      borderRadius: 7,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
    },
    detailEdgePeer: {
      flex: 1,
      minWidth: 0,
      color: theme.colors.foreground,
      fontSize: 12,
      fontWeight: "500",
    },
    detailEdgeCountPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: 999,
      backgroundColor: countTint,
    },
    detailEdgeCountText: {
      color: getAccentTextColor(theme.colors, [
        theme.colors.surface0,
        countTint,
      ]),
      fontSize: 11,
      fontWeight: "700",
    },
    detailSharedPeer: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    detailSharedPeerName: {
      color: theme.colors.foreground,
      fontSize: 12,
      fontWeight: "500",
    },
    detailSharedPill: {
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: 999,
      backgroundColor: theme.colors.surface2,
    },
    detailSharedPillText: {
      color: theme.colors.foreground,
      fontSize: 11,
      fontWeight: "600",
    },
    detailActionsRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      gap: 8,
    },
    actionButton: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 7,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
    },
    actionButtonPrimary: {
      borderColor: theme.colors.accent,
      backgroundColor: buttonTint,
    },
    actionButtonDisabled: {
      opacity: 0.45,
    },
    actionButtonText: {
      color: theme.colors.foreground,
      fontSize: 12,
      fontWeight: "600",
    },
    actionButtonTextPrimary: {
      color: getAccentTextColor(
        theme.colors,
        [theme.colors.surface0, buttonTint],
        [theme.colors.surface1, buttonTint],
      ),
    },
    detailHintText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
    },
  });
}
