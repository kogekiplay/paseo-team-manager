import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";

type PluginTheme = PluginSurfaceProps["theme"];
import { FlatList, Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type {
  SwarmDeliveryStatus,
  SwarmEvent,
  SwarmEventKind,
} from "../shared/swarm-events.ts";
import type { SwarmActivityFilter } from "./swarm-activity-store.ts";
import {
  buildPeerWakeDisplayModel,
  PEER_WAKE_DELIVERY_STATUS_LABEL_KEYS,
  PEER_WAKE_REASON_LABEL_KEYS,
  resolveSwarmEventActorDisplay,
  type SwarmAgentDisplayParts,
} from "./swarm-dashboard-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

const QUICK_EVENT_KIND_FILTERS: readonly SwarmEventKind[] = [
  "brief",
  "peer_wake",
  "status_changed",
  "review_rejected",
  "blocked",
  "file_conflict",
  "contract_updated",
  "watchdog_flagged",
  "message_posted",
  "verified",
  "merged",
];

function formatEventTimestamp(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "";
  try {
    const date = new Date(tsMs);
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    const ss = String(date.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  } catch {
    return "";
  }
}

function getEventKindTone(
  kind: SwarmEventKind,
  colors: PluginTheme["colors"],
): string {
  switch (kind) {
    case "review_rejected":
    case "blocked":
    case "file_conflict":
    case "binding_reverted":
      return colors.statusDanger;
    case "watchdog_flagged":
    case "contract_updated":
    case "reassigned":
      return colors.statusWarning;
    case "verified":
    case "merged":
      return colors.statusSuccess;
    default:
      return colors.accent;
  }
}

function getPeerWakeDeliveryTone(
  status: SwarmDeliveryStatus | null,
  colors: PluginTheme["colors"],
): string {
  switch (status) {
    case "queued":
      return colors.accent;
    case "deferred":
      return colors.statusWarning;
    case "failed":
      return colors.statusDanger;
    case "suppressed":
      return colors.foregroundMuted;
    default:
      return colors.accent;
  }
}

export interface SwarmEventFeedProps {
  readonly events: readonly SwarmEvent[];
  readonly totalEventCount: number;
  readonly filter: SwarmActivityFilter;
  readonly evictedThroughSeq: number;
  readonly needsResync: boolean;
  readonly hasMoreOlder: boolean;
  readonly loadingOlder: boolean;
  readonly agentLabelById?: ReadonlyMap<string, string>;
  readonly agentDisplayPartsById?: ReadonlyMap<string, SwarmAgentDisplayParts>;
  readonly theme: PluginTheme;
  readonly embedded?: boolean;
  readonly onChangeFilter: (next: Partial<SwarmActivityFilter>) => void;
  readonly onLoadOlder: () => void;
  readonly onResync: () => void;
  readonly onJumpToTask?: (taskId: string) => void;
}

export function SwarmEventFeed({
  events,
  totalEventCount,
  filter,
  evictedThroughSeq,
  needsResync,
  hasMoreOlder,
  loadingOlder,
  agentLabelById,
  agentDisplayPartsById,
  theme,
  embedded = false,
  onChangeFilter,
  onLoadOlder,
  onResync,
  onJumpToTask,
}: SwarmEventFeedProps) {
  const { t } = useTranslation(swarmMessages);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        root: {
          gap: 10,
          flex: embedded ? undefined : 1,
        },
        filterScroll: {
          flexGrow: 0,
        },
        filterRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingVertical: 2,
        },
        filterChip: {
          paddingHorizontal: 9,
          paddingVertical: 4,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        filterChipActive: {
          borderColor: theme.colors.accent,
          backgroundColor: `${theme.colors.accent}20`,
        },
        filterChipText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600",
        },
        filterChipTextActive: {
          color: theme.colors.accent,
        },
        taskBanner: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: `${theme.colors.accent}48`,
          backgroundColor: `${theme.colors.accent}14`,
        },
        taskBannerText: {
          color: theme.colors.accent,
          fontSize: 11.5,
          fontWeight: "600",
          flexShrink: 1,
        },
        noticeWarn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: `${theme.colors.statusWarning}55`,
          backgroundColor: `${theme.colors.statusWarning}14`,
        },
        noticeError: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: `${theme.colors.statusDanger}55`,
          backgroundColor: `${theme.colors.statusDanger}14`,
        },
        noticeText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          lineHeight: 16,
          flex: 1,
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
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        btnDisabled: {
          opacity: 0.5,
        },
        btnText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          fontWeight: "600",
        },
        listGap: {
          gap: 8,
        },
        itemCard: {
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          gap: 5,
        },
        itemHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        },
        itemHeaderLeft: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexWrap: "wrap",
          flexShrink: 1,
        },
        kindBadge: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          borderWidth: 1,
        },
        kindBadgeText: {
          fontSize: 10.5,
          fontWeight: "700",
        },
        wakeRouteText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "600",
          lineHeight: 17,
          flexShrink: 1,
          minWidth: 0,
        },
        wakeRouteRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          flexShrink: 1,
          minWidth: 0,
          maxWidth: "100%",
        },
        actorRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          flexShrink: 1,
          minWidth: 0,
          maxWidth: "100%",
        },
        truncatableText: {
          flexShrink: 1,
          minWidth: 0,
        },
        disambiguatorTag: {
          color: theme.colors.foregroundMuted,
          fontSize: 10,
          fontWeight: "600",
          flexShrink: 0,
        },
        metaText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
        },
        summaryText: {
          color: theme.colors.foreground,
          fontSize: 12,
          lineHeight: 17,
        },
        itemFooter: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
        },
        taskPill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: `${theme.colors.accent}48`,
          backgroundColor: `${theme.colors.accent}14`,
        },
        taskPillText: {
          color: theme.colors.accent,
          fontSize: 10.5,
          fontWeight: "600",
        },
        emptyText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          paddingVertical: 12,
          textAlign: "center",
        },
        footerWrap: {
          paddingTop: 6,
          alignItems: "center",
        },
      }),
    [theme, embedded],
  );

  // Display newest events first
  const orderedEvents = useMemo(
    () => [...events].sort((a, b) => b.seq - a.seq),
    [events],
  );

  const renderEventItem = (item: SwarmEvent) => {
    const peerWake = buildPeerWakeDisplayModel(item, agentLabelById);
    const toneColor = peerWake
      ? getPeerWakeDeliveryTone(peerWake.deliveryStatus, theme.colors)
      : getEventKindTone(item.kind, theme.colors);
    const kindLabel = t(`events.kind.${item.kind}` as never);
    const tsLabel = formatEventTimestamp(item.atMs);
    const actorDisplay = resolveSwarmEventActorDisplay(
      item,
      agentDisplayPartsById,
      agentLabelById,
    );
    const actorLabel = actorDisplay.label;
    const actorDisambiguator = actorDisplay.disambiguator;
    const wakeSourceParts = item.actorAgentId
      ? agentDisplayPartsById?.get(item.actorAgentId)
      : undefined;
    const wakeTargetParts = item.targetAgentId
      ? agentDisplayPartsById?.get(item.targetAgentId)
      : undefined;

    const wakeReasonLabel = peerWake?.wakeReason
      ? t(PEER_WAKE_REASON_LABEL_KEYS[peerWake.wakeReason])
      : kindLabel;
    const wakeDeliveryLabel = peerWake?.deliveryStatus
      ? t(PEER_WAKE_DELIVERY_STATUS_LABEL_KEYS[peerWake.deliveryStatus])
      : null;
    const wakeRouteLine = peerWake
      ? t("events.peerWakeRoute", {
          source: peerWake.sourceLabel ?? t("events.peerWakeSystemActor"),
          target: peerWake.targetLabel ?? t("events.peerWakeSystemActor"),
          reason: wakeReasonLabel,
        })
      : null;

    const summaryText = peerWake
      ? peerWake.summary
      : (item.summary ??
        (item.path
          ? item.path
          : item.contractKey
            ? `${item.contractKey}${item.contractVersion ? ` v${item.contractVersion}` : ""}`
            : item.toStatus
              ? `${item.fromStatus ? `${item.fromStatus} → ` : ""}${item.toStatus}`
              : kindLabel));

    return (
      <View key={`ev-${item.seq}`} style={styles.itemCard}>
        <View style={styles.itemHeader}>
          <View style={styles.itemHeaderLeft}>
            <View
              style={[
                styles.kindBadge,
                {
                  borderColor: `${toneColor}55`,
                  backgroundColor: `${toneColor}18`,
                },
              ]}
            >
              {peerWake ? (
                <Icon name="Bell" size={10} color={toneColor} />
              ) : null}
              <Text style={[styles.kindBadgeText, { color: toneColor }]}>
                {kindLabel}
              </Text>
            </View>
            {wakeDeliveryLabel ? (
              <View
                style={[
                  styles.kindBadge,
                  {
                    borderColor: `${toneColor}55`,
                    backgroundColor: `${toneColor}12`,
                  },
                ]}
              >
                <Text style={[styles.kindBadgeText, { color: toneColor }]}>
                  {wakeDeliveryLabel}
                </Text>
              </View>
            ) : null}
            <Text style={styles.metaText}>
              {t("events.seqLabel", { seq: item.seq })} ·{" "}
              {t("events.revLabel", { revision: item.revision })}
            </Text>
          </View>
          {tsLabel ? <Text style={styles.metaText}>{tsLabel}</Text> : null}
        </View>

        {wakeRouteLine ? (
          wakeSourceParts?.disambiguator || wakeTargetParts?.disambiguator ? (
            <View style={styles.wakeRouteRow}>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={styles.wakeRouteText}
              >
                {wakeSourceParts?.label ??
                  peerWake?.sourceLabel ??
                  t("events.peerWakeSystemActor")}
              </Text>
              {wakeSourceParts?.disambiguator ? (
                <Text numberOfLines={1} style={styles.disambiguatorTag}>
                  {wakeSourceParts.disambiguator}
                </Text>
              ) : null}
              <Text style={styles.wakeRouteText}>→</Text>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={styles.wakeRouteText}
              >
                {wakeTargetParts?.label ??
                  peerWake?.targetLabel ??
                  t("events.peerWakeSystemActor")}
              </Text>
              {wakeTargetParts?.disambiguator ? (
                <Text numberOfLines={1} style={styles.disambiguatorTag}>
                  {wakeTargetParts.disambiguator}
                </Text>
              ) : null}
              <Text numberOfLines={1} style={styles.metaText}>
                · {wakeReasonLabel}
              </Text>
            </View>
          ) : (
            <Text
              numberOfLines={2}
              ellipsizeMode="tail"
              style={styles.wakeRouteText}
            >
              {wakeRouteLine}
            </Text>
          )
        ) : null}

        {summaryText ? (
          <Text style={styles.summaryText}>{summaryText}</Text>
        ) : null}

        <View style={styles.itemFooter}>
          {item.taskId ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => onJumpToTask?.(item.taskId!)}
              style={styles.taskPill}
            >
              <Icon name="CornerDownRight" size={10} color={theme.colors.accent} />
              <Text style={styles.taskPillText}>
                {t("events.taskRefLabel", { taskId: item.taskId })}
              </Text>
            </Pressable>
          ) : null}
          {peerWake && peerWake.count !== null && peerWake.count > 1 ? (
            <Text style={styles.metaText}>
              {t("events.peerWakeMergedCount", { count: peerWake.count })}
            </Text>
          ) : null}
          {peerWake && peerWake.hasSeqRange ? (
            <Text style={styles.metaText}>
              {t("events.peerWakeSeqRange", {
                fromSeq: peerWake.fromSeq!,
                throughSeq: peerWake.throughSeq!,
              })}
            </Text>
          ) : null}
          {!peerWake && actorLabel ? (
            <View style={styles.actorRow}>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[styles.metaText, styles.truncatableText]}
              >
                {t("events.actorLabel", { actor: actorLabel })}
              </Text>
              {actorDisambiguator ? (
                <Text numberOfLines={1} style={styles.disambiguatorTag}>
                  {actorDisambiguator}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      </View>
    );
  };

  const footer = hasMoreOlder ? (
    <View style={styles.footerWrap}>
      <Pressable
        accessibilityRole="button"
        disabled={loadingOlder}
        onPress={onLoadOlder}
        style={[styles.btn, loadingOlder ? styles.btnDisabled : null]}
      >
        <Icon name="History" size={12} color={theme.colors.foreground} />
        <Text style={styles.btnText}>
          {loadingOlder
            ? t("events.loadingOlderAction")
            : t("events.loadOlderAction")}
        </Text>
      </Pressable>
    </View>
  ) : null;

  const emptyMessage =
    totalEventCount > 0 ? t("events.emptyFiltered") : t("events.empty");

  return (
    <View style={styles.root}>
      {filter.taskId ? (
        <View style={styles.taskBanner}>
          <Text numberOfLines={1} style={styles.taskBannerText}>
            {t("events.taskFilterBanner", { taskId: filter.taskId })}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => onChangeFilter({ taskId: null })}
            style={styles.btn}
          >
            <Text style={styles.btnText}>
              {t("events.clearTaskFilterAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <ScrollView
        horizontal={true}
        showsHorizontalScrollIndicator={false}
        style={styles.filterScroll}
        contentContainerStyle={styles.filterRow}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: filter.kind === null }}
          onPress={() => onChangeFilter({ kind: null })}
          style={[
            styles.filterChip,
            filter.kind === null ? styles.filterChipActive : null,
          ]}
        >
          <Text
            style={[
              styles.filterChipText,
              filter.kind === null ? styles.filterChipTextActive : null,
            ]}
          >
            {t("events.allKindsFilter")}
          </Text>
        </Pressable>
        {QUICK_EVENT_KIND_FILTERS.map((kind) => {
          const active = filter.kind === kind;
          return (
            <Pressable
              key={`kind-${kind}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => onChangeFilter({ kind: active ? null : kind })}
              style={[
                styles.filterChip,
                active ? styles.filterChipActive : null,
              ]}
            >
              <Text
                style={[
                  styles.filterChipText,
                  active ? styles.filterChipTextActive : null,
                ]}
              >
                {t(`events.kind.${kind}` as never)}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {needsResync ? (
        <View style={styles.noticeError}>
          <Text style={styles.noticeText}>{t("events.needsResyncNotice")}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={onResync}
            style={styles.btn}
          >
            <Icon name="RefreshCw" size={11} color={theme.colors.foreground} />
            <Text style={styles.btnText}>{t("events.resyncNowAction")}</Text>
          </Pressable>
        </View>
      ) : null}

      {evictedThroughSeq > 0 ? (
        <View style={styles.noticeWarn}>
          <Text style={styles.noticeText}>
            {t("events.evictedNotice", { seq: evictedThroughSeq })}
          </Text>
        </View>
      ) : null}

      {embedded ? (
        orderedEvents.length === 0 ? (
          <View style={styles.listGap}>
            <Text style={styles.emptyText}>{emptyMessage}</Text>
            {footer}
          </View>
        ) : (
          <View style={styles.listGap}>
            {orderedEvents.map(renderEventItem)}
            {footer}
          </View>
        )
      ) : (
        <FlatList
          data={orderedEvents}
          keyExtractor={(item) => `ev-${item.seq}`}
          contentContainerStyle={styles.listGap}
          renderItem={({ item }) => renderEventItem(item)}
          ListEmptyComponent={
            <Text style={styles.emptyText}>{emptyMessage}</Text>
          }
          ListFooterComponent={footer}
        />
      )}
    </View>
  );
}

export interface SwarmEventDrawerProps extends SwarmEventFeedProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function SwarmEventDrawer({
  open,
  onOpenChange,
  ...feedProps
}: SwarmEventDrawerProps) {
  const { t } = useTranslation(swarmMessages);
  const { theme } = feedProps;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t("events.drawerTitle")}
      icon={<Icon name="Activity" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content scrollable={false}>
        <SwarmEventFeed {...feedProps} embedded={false} />
      </Modal.Content>
    </Modal>
  );
}
