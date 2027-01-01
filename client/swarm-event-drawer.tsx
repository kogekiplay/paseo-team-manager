import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";

type PluginTheme = PluginSurfaceProps["theme"];
import { FlatList, Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type {
  SwarmPoolProjection,
  SwarmPoolWorkerSummary,
  SwarmTaskParticipantSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import type {
  SwarmDeliveryStatus,
  SwarmEvent,
  SwarmEventKind,
} from "../shared/swarm-events.ts";
import {
  getAccentTextColor,
  getMarkedTextStyle,
  getToneTextColor,
} from "./accent-text.ts";
import { messages } from "./messages.ts";
import { compareBy, compareProps } from "./stable-data.ts";
import { useStableMemo } from "./stable-hooks.ts";
import type {
  SwarmActivityFilter,
  SwarmSyncProblem,
} from "./swarm-activity-store.ts";
import {
  buildBoardActivityNotes,
  isRedactedSwarmText,
  parseBoardMessageRevision,
  type BoardActivityNote,
} from "./swarm-board-model.ts";
import {
  buildPeerWakeDisplayModel,
  describePeerWakeSummary,
  describeSwarmTaskNote,
  PEER_WAKE_DELIVERY_STATUS_LABEL_KEYS,
  PEER_WAKE_REASON_LABEL_KEYS,
  resolveSwarmEventActorDisplay,
  SWARM_TASK_STATUS_LABEL_KEYS,
  type SwarmAgentDisplayParts,
} from "./swarm-dashboard-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

const QUICK_EVENT_KIND_FILTERS: readonly SwarmEventKind[] = [
  "brief",
  "peer_wake",
  "status_changed",
  "review_rejected",
  "finding_ruled",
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

function getEventTone(
  { kind, severity, summary }: SwarmEvent,
  colors: PluginTheme["colors"],
): string {
  switch (kind) {
    case "finding_ruled":
      return summary === "ACCEPTED"
        ? colors.statusSuccess
        : colors.statusWarning;
    case "review_rejected":
    case "blocked":
    case "file_conflict":
    case "binding_reverted":
      return colors.statusDanger;
    case "watchdog_flagged":
      return severity === "error" ? colors.statusDanger : colors.statusWarning;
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

function getWorkerStateTone(
  state: SwarmPoolWorkerSummary["state"] | "removed",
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
    case "removed":
      return colors.foregroundMuted;
  }
}

function getParticipantStatusTone(
  status: SwarmTaskParticipantSummary["status"],
  colors: PluginTheme["colors"],
): string {
  switch (status) {
    case "claimed":
    case "in_progress":
      return colors.accent;
    case "submitted":
      return colors.statusSuccess;
    case "blocked":
    case "failed":
      return colors.statusDanger;
    case "revoked":
      return colors.foregroundMuted;
  }
}

interface PoolEventText {
  readonly badge: { readonly label: string; readonly color: string } | null;
  readonly text: string | null;
}

export interface SwarmEventFeedProps {
  readonly events: readonly SwarmEvent[];
  /**
   * Every loaded event, before filtering. A worker's handoff between tasks can only be
   * told from two events, and a filter may hide one of them. Defaults to `events`.
   */
  readonly allEvents?: readonly SwarmEvent[] | null;
  /** Current board tasks. Tell which tasks posted by a worker still await approval. */
  readonly tasks?: readonly WorkspaceSwarmTaskSummary[] | null;
  /** The run's worker pool, from the activity store's snapshot. Names its workers. */
  readonly pool?: SwarmPoolProjection | null;
  /** The run's newest messages. The event of a message only has its ID. */
  readonly recentMessages?: readonly WorkspaceSwarmMessageSummary[] | null;
  readonly totalEventCount: number;
  readonly filter: SwarmActivityFilter;
  readonly evictedThroughSeq: number;
  readonly needsResync: boolean;
  /** Why the events are out of date. The page around an embedded feed says it instead. */
  readonly syncProblem?: SwarmSyncProblem | null;
  readonly hasMoreOlder: boolean;
  readonly loadingOlder: boolean;
  readonly olderFailed?: boolean;
  readonly agentLabelById?: ReadonlyMap<string, string>;
  readonly agentDisplayPartsById?: ReadonlyMap<string, SwarmAgentDisplayParts>;
  readonly theme: PluginTheme;
  readonly embedded?: boolean;
  readonly onChangeFilter: (next: Partial<SwarmActivityFilter>) => void;
  readonly onLoadOlder: () => void;
  readonly onResync: () => void;
  readonly onJumpToTask?: (taskId: string) => void;
}

function createStyles(theme: PluginTheme, embedded: boolean) {
  const selectedTint = `${theme.colors.accent}20`;
  const taskTint = `${theme.colors.accent}14`;

  return StyleSheet.create({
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
      backgroundColor: selectedTint,
    },
    filterChipText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "600",
    },
    filterChipTextActive: getMarkedTextStyle(
      theme.colors,
      "bold",
      [theme.colors.surface0, selectedTint],
      [theme.colors.surface1, selectedTint],
    ),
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
      backgroundColor: taskTint,
    },
    taskBannerText: {
      color: getAccentTextColor(
        theme.colors,
        [theme.colors.surface0, taskTint],
        [theme.colors.surface1, taskTint],
      ),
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
      backgroundColor: taskTint,
    },
    taskPillText: {
      color: getAccentTextColor(theme.colors, [
        theme.colors.surface0,
        taskTint,
      ]),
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
      gap: 6,
    },
    footerError: {
      color: theme.colors.statusDanger,
      fontSize: 11.5,
    },
  });
}

interface SwarmEventItemProps
  extends Pick<
    SwarmEventFeedProps,
    "agentLabelById" | "agentDisplayPartsById" | "theme" | "onJumpToTask"
  > {
  readonly item: SwarmEvent;
  /** What a worker pool event says. Undefined for all other events. */
  readonly note: BoardActivityNote | undefined;
  /** For `finding_ruled`, the ruling reason from the corresponding message if in window. */
  readonly rulingReason?: string | null;
  /** For `finding_ruled`, the original message revision if in window. */
  readonly messageRevision?: number | null;
  readonly styles: ReturnType<typeof createStyles>;
}

/** All that a card says, except for the text of a message. The feed adds that. */
const SwarmEventItem = memo(function SwarmEventItem({
  item,
  note,
  rulingReason = null,
  messageRevision = null,
  agentLabelById,
  agentDisplayPartsById,
  theme,
  styles,
  onJumpToTask,
}: SwarmEventItemProps) {
  const { t } = useTranslation(swarmMessages);
  const { t: tPanel } = useTranslation(messages);

  /**
   * Words a worker pool event. Its `summary` holds an untranslated state, so it is never
   * shown, not even when the state is unknown here. Null for all other events.
   */
  const describePoolEvent = (): PoolEventText | null => {
    switch (note?.kind) {
      case "worker_post":
        return {
          badge: note.awaitingApproval
            ? {
                label: t("board.workerProposedBadge"),
                color: theme.colors.statusWarning,
              }
            : {
                label: t("board.workerPostedBadge"),
                color: theme.colors.accent,
              },
          text: t("board.workerPostedBy", { worker: note.worker.fullLabel }),
        };
      case "worker_state":
        return {
          badge: {
            label: t(`pool.workerState.${note.state}`),
            color: getWorkerStateTone(note.state, theme.colors),
          },
          text: note.worker.fullLabel,
        };
      case "claim":
        return {
          badge: {
            label: t(`pool.participantStatus.${note.status}`),
            color: getParticipantStatusTone(note.status, theme.colors),
          },
          text: t(`board.claimEvent.${note.status}`, {
            worker: note.worker.fullLabel,
            taskId: note.taskId,
          }),
        };
      case "handoff":
        return {
          badge: {
            label: t("pool.participantStatus.claimed"),
            color: getParticipantStatusTone("claimed", theme.colors),
          },
          text: t("board.claimHandoff", {
            worker: note.worker.fullLabel,
            fromTaskId: note.fromTaskId,
            toTaskId: note.toTaskId,
          }),
        };
    }
    switch (item.kind) {
      case "worker_changed":
        return {
          badge: {
            label: t("pool.workerState.unknown"),
            color: getWorkerStateTone("unknown", theme.colors),
          },
          text: null,
        };
      case "participant_changed":
      case "pool_changed":
        return { badge: null, text: null };
      default:
        return null;
    }
  };

  const peerWake = buildPeerWakeDisplayModel(item, agentLabelById);
  const poolEvent = describePoolEvent();
  const toneColor = peerWake
    ? getPeerWakeDeliveryTone(peerWake.deliveryStatus, theme.colors)
    : getEventTone(item, theme.colors);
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
  const statusBadge = peerWake?.deliveryStatus
    ? {
        label: t(PEER_WAKE_DELIVERY_STATUS_LABEL_KEYS[peerWake.deliveryStatus]),
        color: toneColor,
      }
    : item.kind === "finding_ruled"
      ? {
          label: t(
            item.summary === "ACCEPTED"
              ? "events.findingRuled.acceptedBadge"
              : "events.findingRuled.rejectedBadge",
          ),
          color:
            item.summary === "ACCEPTED"
              ? theme.colors.statusSuccess
              : theme.colors.statusWarning,
        }
      : (poolEvent?.badge ?? null);
  const wakeRouteLine = peerWake
    ? t("events.peerWakeRoute", {
        source: peerWake.sourceLabel ?? t("events.peerWakeSystemActor"),
        target: peerWake.targetLabel ?? t("events.peerWakeSystemActor"),
        reason: wakeReasonLabel,
      })
    : null;

  /** What the event says beyond its kind, if anything. */
  const describeEvent = (): string | null => {
    if (peerWake) return describePeerWakeSummary(peerWake.summary, t);
    if (poolEvent) return poolEvent.text;
    if (item.kind === "finding_ruled") {
      const accepted = item.summary === "ACCEPTED";
      const rev = parseBoardMessageRevision(
        item.messageId ?? "",
        messageRevision,
      );
      const cleanReason =
        rulingReason && !isRedactedSwarmText(rulingReason)
          ? rulingReason.trim()
          : "";
      if (rev !== null) {
        if (cleanReason) {
          return t(
            accepted
              ? "events.findingRuled.acceptedWithReason"
              : "events.findingRuled.rejectedWithReason",
            { revision: rev, reason: cleanReason },
          );
        }
        return t(
          accepted
            ? "events.findingRuled.acceptedSummary"
            : "events.findingRuled.rejectedSummary",
          { revision: rev },
        );
      }
      return t(
        accepted
          ? "events.findingRuled.acceptedFallback"
          : "events.findingRuled.rejectedFallback",
      );
    }
    if (item.kind === "watchdog_flagged") {
      // A worker that fails to start is flagged with an error code.
      if (item.workerId && item.summary) return t("events.workerStartFailed");
      if (item.warningKind) {
        return tPanel(`panel.swarm.warningKinds.${item.warningKind}`);
      }
    }
    if (item.summary) return describeSwarmTaskNote(item.summary, t);
    if (item.path) return item.path;
    if (item.contractKey) {
      return `${item.contractKey}${item.contractVersion ? ` v${item.contractVersion}` : ""}`;
    }
    if (!item.toStatus) return null;
    return [item.fromStatus, item.toStatus]
      .flatMap((status) =>
        status ? t(SWARM_TASK_STATUS_LABEL_KEYS[status]) : [],
      )
      .join(" → ");
  };
  const summaryText = describeEvent();

  /** The text of a badge that is tinted in the color it stands for. */
  const getBadgeTextColor = (tone: string, tint: string) =>
    getToneTextColor(theme.colors, tone, [
      theme.colors.surface0,
      `${tone}${tint}`,
    ]);

  // A note already names the worker. Without its own actor, such an event comes from the
  // scheduler, and `actorDisplay` would credit the worker for it.
  const showActor =
    !note ||
    (note.kind !== "worker_post" &&
      item.actorAgentId !== undefined &&
      item.actorAgentId !== item.ownerAgentId);

  return (
    <>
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
            <Text
              style={[
                styles.kindBadgeText,
                { color: getBadgeTextColor(toneColor, "18") },
              ]}
            >
              {kindLabel}
            </Text>
          </View>
          {statusBadge ? (
            <View
              style={[
                styles.kindBadge,
                {
                  borderColor: `${statusBadge.color}55`,
                  backgroundColor: `${statusBadge.color}12`,
                },
              ]}
            >
              <Text
                style={[
                  styles.kindBadgeText,
                  { color: getBadgeTextColor(statusBadge.color, "12") },
                ]}
              >
                {statusBadge.label}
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
        {!peerWake && showActor && actorLabel ? (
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
    </>
  );
});

/** Whether two sets of props lead to the same feed. The pool only names its workers. */
export const isSameEventFeed = compareProps<SwarmEventFeedProps>({
  pool: compareBy((pool) =>
    (pool?.workerSummaries ?? []).flatMap(({ workerId, agentId, roleId }) => [
      workerId,
      agentId,
      roleId,
    ]),
  ),
});

const getEventKey = ({ seq }: SwarmEvent) => `ev-${seq}`;

export const SwarmEventFeed = memo(function SwarmEventFeed({
  events,
  allEvents,
  tasks,
  pool,
  recentMessages,
  totalEventCount,
  filter,
  evictedThroughSeq,
  needsResync,
  syncProblem,
  hasMoreOlder,
  loadingOlder,
  olderFailed = false,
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
    () => createStyles(theme, embedded),
    [theme, embedded],
  );

  // Display newest events first
  const orderedEvents = useMemo(
    () => [...events].sort((a, b) => b.seq - a.seq),
    [events],
  );

  const activityNotes = useStableMemo(
    () =>
      buildBoardActivityNotes(allEvents ?? events, {
        tasks,
        workerSummaries: pool?.workerSummaries,
        agentDisplayMap: agentDisplayPartsById ?? agentLabelById,
      }),
    [
      agentDisplayPartsById,
      agentLabelById,
      allEvents,
      events,
      pool?.workerSummaries,
      tasks,
    ],
  );

  const messageById = useMemo(
    () => new Map(recentMessages?.map((msg) => [msg.messageId, msg])),
    [recentMessages],
  );

  // With each new message, the oldest of the recent ones drops out and its event loses its
  // text. The feed draws the texts itself, so that the item of that event is not drawn again.
  const hiddenMessageText = t("board.privateMessagePlaceholder");
  const renderEventItem = useCallback(
    ({ item }: { readonly item: SwarmEvent }) => {
      const matchedMessage = item.messageId
        ? messageById.get(item.messageId)
        : undefined;
      const body = matchedMessage?.body;
      const isRedacted = isRedactedSwarmText(body);
      const rulingReason =
        item.kind === "finding_ruled" &&
        matchedMessage?.ruling?.revision === item.revision
          ? matchedMessage.ruling.reason
          : null;
      const messageRevision =
        item.kind === "finding_ruled"
          ? (matchedMessage?.revision ?? null)
          : null;
      return (
        <View
          key={getEventKey(item)}
          testID={`swarm-event-item-${item.seq}`}
          style={styles.itemCard}
        >
          <SwarmEventItem
            item={item}
            note={activityNotes.get(item.seq)}
            rulingReason={rulingReason}
            messageRevision={messageRevision}
            agentLabelById={agentLabelById}
            agentDisplayPartsById={agentDisplayPartsById}
            theme={theme}
            styles={styles}
            onJumpToTask={onJumpToTask}
          />
          {body ? (
            <Text
              numberOfLines={2}
              style={isRedacted ? styles.metaText : styles.summaryText}
            >
              {isRedacted ? hiddenMessageText : body}
            </Text>
          ) : null}
        </View>
      );
    },
    [
      activityNotes,
      agentDisplayPartsById,
      agentLabelById,
      hiddenMessageText,
      messageById,
      onJumpToTask,
      styles,
      theme,
    ],
  );

  const footer = hasMoreOlder ? (
    <View style={styles.footerWrap}>
      {olderFailed ? (
        <Text accessibilityRole="alert" style={styles.footerError}>
          {t("events.loadOlderFailed")}
        </Text>
      ) : null}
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
            : olderFailed
              ? t("dashboard.retryAction")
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

      {(syncProblem ? !embedded : needsResync) ? (
        <View style={styles.noticeError}>
          <Text style={styles.noticeText}>
            {syncProblem
              ? t(`dashboard.syncProblem.${syncProblem}`)
              : t("events.needsResyncNotice")}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={onResync}
            style={styles.btn}
          >
            <Icon name="RefreshCw" size={11} color={theme.colors.foreground} />
            <Text style={styles.btnText}>
              {syncProblem
                ? t("dashboard.retryAction")
                : t("events.resyncNowAction")}
            </Text>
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
            {orderedEvents.map((item) => renderEventItem({ item }))}
            {footer}
          </View>
        )
      ) : (
        <FlatList
          data={orderedEvents}
          keyExtractor={getEventKey}
          contentContainerStyle={styles.listGap}
          renderItem={renderEventItem}
          ListEmptyComponent={
            <Text style={styles.emptyText}>{emptyMessage}</Text>
          }
          ListFooterComponent={footer}
        />
      )}
    </View>
  );
}, isSameEventFeed);

export interface SwarmEventDrawerProps extends SwarmEventFeedProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/** A closed drawer shows nothing, so it only takes the news in once it opens. */
export const SwarmEventDrawer = memo(
  function SwarmEventDrawer({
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
  },
  (prev, next) => (!prev.open && !next.open) || isSameEventFeed(prev, next),
);
