import type { PluginTheme } from "@getpaseo/plugin";
import {
  useTranslation,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { TeamToolTimelineItemData } from "../shared/team-tool-timeline.ts";
import { messages } from "./messages.ts";
import {
  describeTeamToolTimelineRow,
  type TeamToolStatusTone,
} from "./team-tool-timeline-model.ts";

type ThemeColorToken = keyof PluginTheme["colors"];

const TONE_COLORS: Readonly<Record<TeamToolStatusTone, ThemeColorToken>> = {
  accent: "accent",
  muted: "foregroundMuted",
  destructive: "statusDanger",
  warning: "statusWarning",
};

const TITLE_COLORS: Readonly<
  Record<TeamToolTimelineItemData["status"], ThemeColorToken>
> = {
  running: "foreground",
  completed: "foregroundMuted",
  failed: "statusDanger",
  canceled: "foregroundMuted",
};

export function TeamToolTimelineRow({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<TeamToolTimelineItemData>) {
  const { t } = useTranslation(messages);
  const [expanded, setExpanded] = useState(false);
  const { data } = item;
  const { colors } = theme;
  const row = describeTeamToolTimelineRow(data, t);
  const toneColor = colors[TONE_COLORS[row.statusTone]];
  // The host's dark accent is too dim for small text, so only the dot and icon use it.
  const statusColor = data.status === "running" ? colors.foreground : toneColor;
  // Completed calls stay quiet. Other states are named, so color is never the only cue.
  const status =
    data.status === "completed" ? null : t(`toolTimeline.status.${data.status}`);
  const label = [row.title, row.target, status].filter(Boolean).join(" · ");

  const fontSize = theme.fontSize?.sm ?? 12;
  const text = { fontSize, lineHeight: Math.round(fontSize * 1.45) };
  const muted = [text, { color: colors.foregroundMuted }];
  const codeSize = theme.fontSize?.code ?? 12;

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        // The web renderer ignores accessibilityState. React Native maps this on every platform.
        aria-expanded={expanded}
        accessibilityLabel={
          expanded
            ? t("toolTimeline.ui.collapseA11y", { label })
            : t("toolTimeline.ui.expandA11y", { label })
        }
        onPress={() => setExpanded((previous) => !previous)}
        style={({ pressed }) => [
          styles.row,
          pressed || expanded ? { backgroundColor: colors.surface1 } : null,
        ]}
      >
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={12}
          color={colors.foregroundMuted}
        />
        <Icon name={row.icon} size={13} color={toneColor} />
        {/* One text line, so a narrow row cuts the target before the title. Expanding shows both in full. */}
        <Text
          numberOfLines={expanded ? undefined : 1}
          ellipsizeMode="tail"
          style={[
            styles.title,
            text,
            { color: colors[TITLE_COLORS[data.status]] },
          ]}
        >
          {row.title}
          {row.target ? (
            <Text style={{ color: colors.foregroundMuted }}>
              {"\u2003" + row.target}
            </Text>
          ) : null}
        </Text>
        {status ? (
          <View style={styles.status}>
            <View style={[styles.statusDot, { backgroundColor: toneColor }]} />
            <Text style={[text, { color: statusColor }]}>{status}</Text>
          </View>
        ) : null}
      </Pressable>

      {expanded ? (
        <View
          style={[
            styles.panel,
            layout.compact ? null : styles.panelInset,
            {
              backgroundColor: colors.surface1,
              borderLeftColor: colors.border,
            },
          ]}
        >
          {row.errorText ? (
            <View>
              <Text style={muted}>{t("toolTimeline.ui.errorHeading")}</Text>
              <Text selectable style={[text, { color: colors.statusDanger }]}>
                {row.errorText}
              </Text>
            </View>
          ) : null}
          {row.subtitle ? (
            <View>
              <Text style={muted}>{t("toolTimeline.ui.summaryHeading")}</Text>
              <Text selectable style={[text, { color: colors.foreground }]}>
                {row.subtitle}
              </Text>
            </View>
          ) : null}
          {row.detailText ? (
            <View>
              <Text style={muted}>{t("toolTimeline.ui.detailHeading")}</Text>
              <ScrollView style={styles.detailScroll} nestedScrollEnabled>
                <Text
                  selectable
                  style={{
                    color: colors.foreground,
                    fontFamily: layout.platform === "ios" ? "Menlo" : "monospace",
                    fontSize: codeSize,
                    lineHeight: Math.round(codeSize * 1.5),
                  }}
                >
                  {row.detailText}
                </Text>
              </ScrollView>
            </View>
          ) : null}
          {row.hasDetail ? null : (
            <Text style={muted}>{t("toolTimeline.ui.noDetail")}</Text>
          )}
          <Text selectable style={muted}>
            {t("toolTimeline.ui.rawToolLabel", { tool: data.rawToolName })}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 24,
    paddingVertical: 3,
    paddingHorizontal: 6,
    borderRadius: 6,
  },
  title: {
    flexShrink: 1,
    minWidth: 0,
  },
  status: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    gap: 4,
  },
  statusDot: {
    width: 5,
    height: 5,
    borderRadius: 999,
  },
  panel: {
    marginTop: 4,
    padding: 8,
    gap: 8,
    borderRadius: 6,
    borderLeftWidth: 2,
  },
  // Lines the border up with the center of the chevron.
  panelInset: {
    marginLeft: 11,
  },
  detailScroll: {
    flexGrow: 0,
    maxHeight: 220,
  },
});
