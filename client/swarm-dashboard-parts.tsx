import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { getAccentTextColor, getMarkedTextStyle } from "./accent-text.ts";
import type { SwarmDashboardLayoutMode } from "./swarm-dashboard-model.ts";

type PluginTheme = PluginSurfaceProps["theme"];

export type DashboardStyles = ReturnType<typeof createDashboardStyles>;

/** The styles that the blocks of the dashboard share. */
export function createDashboardStyles(
  { colors }: PluginTheme,
  layoutMode: SwarmDashboardLayoutMode,
) {
  const pillTint = `${colors.accent}18`;
  const selectedTint = `${colors.accent}20`;

  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.surface0,
    },
    content: {
      padding: layoutMode === "narrow" ? 12 : 16,
      gap: 12,
    },
    headerCard: {
      padding: 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      gap: 10,
    },
    headerTop: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 10,
      flexWrap: "wrap",
    },
    titleGroup: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      flexShrink: 1,
    },
    titleText: {
      color: colors.foreground,
      fontSize: 15,
      fontWeight: "700",
    },
    subtitleText: {
      color: colors.foregroundMuted,
      fontSize: 11.5,
    },
    actionsRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 6,
    },
    metaRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 6,
    },
    btn: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 5,
      paddingHorizontal: 9,
      paddingVertical: 5,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface0,
    },
    btnPrimary: {
      backgroundColor: colors.accent,
      borderColor: colors.accent,
    },
    btnDisabled: {
      opacity: 0.5,
    },
    btnText: {
      color: colors.foreground,
      fontSize: 11.5,
      fontWeight: "600",
    },
    btnTextPrimary: {
      color: colors.accentForeground,
      fontSize: 11.5,
      fontWeight: "700",
    },
    pill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 999,
      borderWidth: 1,
    },
    pillMuted: {
      borderColor: colors.border,
      backgroundColor: colors.surface0,
    },
    pillAccent: {
      borderColor: `${colors.accent}48`,
      backgroundColor: pillTint,
    },
    pillSuccess: {
      borderColor: `${colors.statusSuccess}48`,
      backgroundColor: `${colors.statusSuccess}18`,
    },
    pillWarning: {
      borderColor: `${colors.statusWarning}48`,
      backgroundColor: `${colors.statusWarning}18`,
    },
    pillDanger: {
      borderColor: `${colors.statusDanger}48`,
      backgroundColor: `${colors.statusDanger}18`,
    },
    pillTextMuted: {
      color: colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "600",
    },
    pillTextAccent: {
      color: getAccentTextColor(
        colors,
        [colors.surface0, pillTint],
        [colors.surface1, pillTint],
      ),
      fontSize: 11,
      fontWeight: "600",
    },
    pillTextSuccess: {
      color: colors.statusSuccess,
      fontSize: 11,
      fontWeight: "600",
    },
    pillTextWarning: {
      color: colors.statusWarning,
      fontSize: 11,
      fontWeight: "600",
    },
    pillTextDanger: {
      color: colors.statusDanger,
      fontSize: 11,
      fontWeight: "700",
    },
    briefBanner: {
      padding: 13,
      borderRadius: 10,
      borderWidth: 1.5,
      borderColor: colors.statusWarning,
      backgroundColor: `${colors.statusWarning}12`,
      gap: 8,
    },
    briefHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      flexWrap: "wrap",
    },
    briefTitleRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      flexWrap: "wrap",
    },
    briefTitle: {
      color: colors.foreground,
      fontSize: 13.5,
      fontWeight: "700",
    },
    briefLabel: {
      color: colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "700",
      marginTop: 2,
    },
    briefBody: {
      color: colors.foreground,
      fontSize: 12,
      lineHeight: 17,
    },
    briefBullet: {
      color: colors.foreground,
      fontSize: 11.5,
      lineHeight: 16,
      paddingLeft: 6,
    },
    briefNotice: {
      color: colors.statusWarning,
      fontSize: 11.5,
      fontWeight: "600",
    },
    underlineTabBar: {
      flexDirection: "row",
      alignItems: "center",
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      gap: layoutMode === "narrow" ? 4 : 8,
    },
    underlineTabBtn: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: 8,
      paddingHorizontal: layoutMode === "narrow" ? 8 : 12,
      borderBottomWidth: 2,
      borderBottomColor: "transparent",
      flexShrink: 1,
    },
    underlineTabBtnActive: {
      borderBottomColor: colors.accent,
    },
    underlineTabText: {
      color: colors.foregroundMuted,
      fontSize: layoutMode === "narrow" ? 12 : 12.5,
      fontWeight: "600",
    },
    underlineTabTextActive: {
      color: getAccentTextColor(colors, [colors.surface1]),
      fontWeight: "700",
    },
    noticeBanner: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 10,
      paddingVertical: 7,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
    },
    noticeBannerText: {
      color: colors.foregroundMuted,
      fontSize: 11.5,
      lineHeight: 16,
      flex: 1,
    },
    revokedBanner: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: 10,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: `${colors.statusDanger}66`,
      backgroundColor: `${colors.statusDanger}14`,
    },
    revokedBannerCopy: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 8,
      flex: 1,
      minWidth: 200,
    },
    revokedBannerTextWrap: {
      flex: 1,
      gap: 2,
    },
    revokedBannerTitle: {
      color: colors.statusDanger,
      fontSize: 12.5,
      fontWeight: "700",
    },
    revokedBannerBody: {
      color: colors.foregroundMuted,
      fontSize: 11.5,
      lineHeight: 16,
    },
    taskActionsRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 6,
    },
    diagnosticsText: {
      color: colors.foregroundMuted,
      fontSize: 11,
    },
    segmentBar: {
      flexDirection: "row",
      alignItems: "center",
      padding: 3,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      gap: 4,
    },
    segmentBtn: {
      flex: 1,
      paddingVertical: 6,
      paddingHorizontal: 8,
      borderRadius: 6,
      alignItems: "center",
      justifyContent: "center",
    },
    segmentBtnActive: {
      backgroundColor: colors.accent,
    },
    segmentText: {
      color: colors.foregroundMuted,
      fontSize: 12,
      fontWeight: "600",
    },
    segmentTextActive: {
      color: colors.accentForeground,
      fontWeight: "700",
    },
    wideSplit: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 14,
    },
    wideMain: {
      flex: 1.45,
      gap: 12,
      minWidth: 0,
    },
    wideRail: {
      flex: 1,
      minWidth: 300,
      gap: 10,
    },
    filterRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 6,
    },
    filterPill: {
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
    },
    filterPillActive: {
      borderColor: colors.accent,
      backgroundColor: selectedTint,
    },
    filterPillTextActive: {
      fontSize: 11,
      fontWeight: "600",
      ...getMarkedTextStyle(colors, "bold", [colors.surface0, selectedTint]),
    },
    columnsGrid: {
      flexDirection: layoutMode === "narrow" ? "column" : "row",
      flexWrap: layoutMode === "narrow" ? "nowrap" : "wrap",
      gap: 12,
    },
    columnCard: {
      flexBasis: layoutMode === "narrow" ? undefined : "48%",
      flexGrow: 1,
      minWidth: layoutMode === "narrow" ? undefined : 240,
      padding: 11,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      gap: 8,
    },
    columnHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
    },
    columnTitle: {
      color: colors.foreground,
      fontSize: 12.5,
      fontWeight: "700",
    },
    taskList: {
      gap: 8,
    },
    taskCard: {
      padding: 10,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface0,
      gap: 6,
    },
    taskCardHighlighted: {
      borderWidth: 2,
      borderColor: colors.accent,
      backgroundColor: `${colors.accent}18`,
    },
    taskTopRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 6,
      flexWrap: "wrap",
    },
    taskBadgesRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 5,
      flexShrink: 1,
    },
    taskIdText: {
      color: colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "700",
    },
    taskTitle: {
      color: colors.foreground,
      fontSize: 12.5,
      fontWeight: "600",
      lineHeight: 17,
    },
    taskFooter: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: 6,
      minWidth: 0,
    },
    taskOwnerWrap: {
      flexShrink: 1,
      maxWidth: "100%",
      minWidth: 0,
    },
    emptyCard: {
      padding: 20,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      alignItems: "center",
      gap: 8,
    },
    emptyTitle: {
      color: colors.foreground,
      fontSize: 14,
      fontWeight: "700",
      textAlign: "center",
    },
    emptyBody: {
      color: colors.foregroundMuted,
      fontSize: 12,
      lineHeight: 17,
      textAlign: "center",
      maxWidth: 440,
    },
    errorText: {
      color: colors.statusDanger,
      fontSize: 12,
      lineHeight: 17,
    },
    mutedText: {
      color: colors.foregroundMuted,
      fontSize: 11.5,
    },
    railCard: {
      padding: 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      gap: 10,
    },
    poolMetrics: {
      flexDirection: "row",
      flexWrap: "wrap",
      columnGap: 20,
      rowGap: 10,
    },
    // Lets a group wrap its own pills once it no longer fits on one line.
    poolMetricGroup: {
      flexShrink: 1,
    },
    stoppedNotice: {
      borderColor: `${colors.statusWarning}80`,
      backgroundColor: `${colors.statusWarning}18`,
    },
    stoppedNoticeCopy: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    stoppedNoticeTitle: {
      color: colors.foreground,
      fontSize: 12.5,
      lineHeight: 17,
      fontWeight: "700",
    },
    stoppedNoticeReason: {
      color: colors.foreground,
      fontSize: 11.5,
      lineHeight: 16,
    },
  });
}

export interface DashboardPartProps {
  readonly theme: PluginTheme;
  readonly styles: DashboardStyles;
}

interface StoppedNoticeProps extends DashboardPartProps {
  readonly testID: string;
  readonly title: string;
  readonly reason?: string;
  readonly onPress: () => void;
}

/** A warning about stopped workers that leads to their rows on Members. */
export const StoppedNotice = memo(function StoppedNotice({
  testID,
  title,
  reason,
  theme: { colors },
  styles,
  onPress,
}: StoppedNoticeProps) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      onPress={onPress}
      style={[styles.noticeBanner, styles.stoppedNotice]}
    >
      <Icon name="AlertTriangle" size={14} color={colors.statusWarning} />
      <View style={styles.stoppedNoticeCopy}>
        <Text style={styles.stoppedNoticeTitle}>{title}</Text>
        {reason ? (
          <Text style={styles.stoppedNoticeReason}>{reason}</Text>
        ) : null}
      </View>
      <Icon name="ChevronRight" size={14} color={colors.statusWarning} />
    </Pressable>
  );
});
