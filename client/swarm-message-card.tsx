import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useState } from "react";
import {
  PixelRatio,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { MAX_SWARM_MESSAGE_CHARS } from "../shared/swarm-board.ts";
import {
  getAccentTextColor,
  getMarkedTextStyle,
  getToneTextColor,
} from "./accent-text.ts";
import { clampSafeFontScale } from "./platform.ts";
import {
  SWARM_BOARD_COLLAPSED_BODY_LINES,
  type BoardMessageKindFilter,
  type BoardMessagePresentation,
  type BoardParticipantDisplay,
  type BoardReferenceToken,
  type BoardTaskCounts,
  type SwarmFindingRulingDecision,
} from "./swarm-board-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

type PluginTheme = PluginSurfaceProps["theme"];

const BODY_LINE_HEIGHT = 18;

export type SwarmMessageBoardTranslator = (
  key: string,
  params?: Record<string, string | number>,
) => string;

/** The texts of the message board, or `override` in their place. */
export function useMessageBoardTranslator(
  override: SwarmMessageBoardTranslator | undefined,
): SwarmMessageBoardTranslator {
  const { t } = useTranslation(swarmMessages);
  return override ?? (t as unknown as SwarmMessageBoardTranslator);
}

export const KIND_LABEL_KEY: Record<BoardMessageKindFilter, string> = {
  all: "board.filterKindAll",
  finding: "board.filterKindFinding",
  evidence: "board.filterKindEvidence",
  mention: "board.filterKindMention",
  handoff: "board.filterKindHandoff",
  contract: "board.filterKindContract",
  blocker: "board.filterKindBlocker",
};

export function createMessageCardStyles(theme: PluginTheme, compact: boolean) {
  const pillTint = `${theme.colors.accent}16`;

  return StyleSheet.create({
    messageCard: {
      padding: compact ? 10 : 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
      gap: 7,
    },
    messageCardBlocker: {
      borderColor: `${theme.colors.statusDanger}55`,
    },
    messageCardContract: {
      borderColor: `${theme.colors.accent}45`,
    },
    messageCardHighlighted: {
      borderColor: theme.colors.accent,
      backgroundColor: `${theme.colors.accent}18`,
    },
    cardHeader: {
      flexDirection: "row",
      alignItems: "flex-start",
      justifyContent: "space-between",
      gap: 8,
      flexWrap: "wrap",
    },
    routeCluster: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 5,
      flex: 1,
      minWidth: 0,
    },
    metaCluster: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      flexShrink: 0,
    },
    participantChip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      maxWidth: "100%",
      flexShrink: 1,
    },
    participantChipInteractive: {
      borderColor: `${theme.colors.accent}45`,
      backgroundColor: `${theme.colors.accent}10`,
    },
    participantLabel: {
      color: theme.colors.foreground,
      fontSize: 11.5,
      fontWeight: "700",
      flexShrink: 1,
      minWidth: 0,
    },
    disambiguatorTag: {
      color: theme.colors.foregroundMuted,
      fontSize: 10,
      fontWeight: "600",
      flexShrink: 0,
    },
    arrowText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11.5,
      fontWeight: "700",
    },
    pill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 3,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 999,
      borderWidth: 1,
    },
    pillMuted: {
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    pillAccent: {
      borderColor: `${theme.colors.accent}50`,
      backgroundColor: pillTint,
    },
    pillSuccess: {
      borderColor: `${theme.colors.statusSuccess}50`,
      backgroundColor: `${theme.colors.statusSuccess}16`,
    },
    pillWarning: {
      borderColor: `${theme.colors.statusWarning}50`,
      backgroundColor: `${theme.colors.statusWarning}16`,
    },
    pillDanger: {
      borderColor: `${theme.colors.statusDanger}55`,
      backgroundColor: `${theme.colors.statusDanger}18`,
    },
    pillTextMuted: {
      color: theme.colors.foregroundMuted,
      fontSize: 10.5,
      fontWeight: "600",
    },
    pillTextAccent: {
      color: getAccentTextColor(theme.colors, [
        theme.colors.surface0,
        pillTint,
      ]),
      fontSize: 10.5,
      fontWeight: "700",
    },
    pillTextSuccess: {
      color: theme.colors.statusSuccess,
      fontSize: 10.5,
      fontWeight: "700",
    },
    pillTextWarning: {
      color: theme.colors.statusWarning,
      fontSize: 10.5,
      fontWeight: "700",
    },
    pillTextDanger: {
      color: theme.colors.statusDanger,
      fontSize: 10.5,
      fontWeight: "700",
    },
    numberLabel: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "700",
    },
    timeLabel: {
      color: theme.colors.foregroundMuted,
      fontSize: 10.5,
    },
    bodyText: {
      color: theme.colors.foreground,
      fontSize: 12.5,
      lineHeight: BODY_LINE_HEIGHT,
    },
    inlineReferenceLink: {
      color: getAccentTextColor(theme.colors, [theme.colors.surface0]),
      fontWeight: "700",
      textDecorationLine: "underline",
    },
    privatePlaceholderBox: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 9,
      paddingVertical: 7,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    privatePlaceholderText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11.5,
      fontStyle: "italic",
      flexShrink: 1,
    },
    footerRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 6,
      // As high as the button for the text, so that a card without one is no lower.
      minHeight: 18,
    },
    bodyToggle: {
      flexDirection: "row",
      alignItems: "center",
      gap: 2,
      height: 18,
      marginLeft: "auto",
    },
    bodyToggleText: {
      color: theme.colors.foreground,
      fontSize: 11,
      fontWeight: "700",
    },
    mutedText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      lineHeight: 15,
    },
    rulingBlock: {
      gap: 4,
      paddingHorizontal: 9,
      paddingVertical: 7,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    rulingBlockAccepted: {
      borderColor: `${theme.colors.statusSuccess}50`,
    },
    rulingBlockRejected: {
      borderColor: `${theme.colors.statusWarning}55`,
    },
    rulingBlockHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: 6,
    },
    rulingBlockTitleRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
      flexShrink: 1,
    },
    rulingBlockTitle: {
      fontSize: 11.5,
      fontWeight: "700",
    },
    rulingBlockReason: {
      color: theme.colors.foreground,
      fontSize: 12,
      lineHeight: 17,
    },
    rulingActionsRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 6,
    },
    rulingForm: {
      gap: 6,
      paddingTop: 6,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    rulingChoice: {
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    rulingChoiceSelected: {
      borderColor: theme.colors.accent,
      backgroundColor: `${theme.colors.accent}20`,
    },
    rulingChoiceText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "600",
    },
    rulingChoiceTextSelected: getMarkedTextStyle(
      theme.colors,
      "bold",
      [theme.colors.surface0, `${theme.colors.accent}20`],
      [theme.colors.surface1, `${theme.colors.accent}20`],
    ),
    rulingInput: {
      width: "100%",
      paddingHorizontal: 9,
      paddingVertical: 6,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      color: theme.colors.foreground,
      fontSize: 12,
      minHeight: 54,
      textAlignVertical: "top",
    },
    rulingBtn: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 4,
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    rulingBtnPrimary: {
      borderColor: theme.colors.accent,
      backgroundColor: theme.colors.accent,
    },
    rulingBtnDanger: {
      borderColor: `${theme.colors.statusDanger}50`,
      backgroundColor: `${theme.colors.statusDanger}18`,
    },
    rulingBtnDisabled: {
      opacity: 0.5,
    },
    rulingBtnText: {
      fontSize: 11,
      fontWeight: "600",
      color: theme.colors.foreground,
    },
    rulingBtnTextPrimary: {
      color: theme.colors.accentForeground,
    },
    rulingBtnTextDanger: {
      color: getToneTextColor(theme.colors, theme.colors.statusDanger, [
        theme.colors.surface0,
        `${theme.colors.statusDanger}18`,
      ]),
    },
  });
}

interface MessageCardTaskCounts extends BoardTaskCounts {
  /** How many seats the task has. Null for a single-worker task. */
  readonly seatCount: number | null;
}

/** What a card shows of its message, apart from the state of the board around it. */
export interface SwarmMessageCardModel {
  readonly messageId: string;
  readonly presentation: BoardMessagePresentation;
  /** The text in parts. A reference to a redacted message is plain text. */
  readonly bodyTokens: readonly BoardReferenceToken[];
  /** The participants whose session a press opens. For the others it sets the filter. */
  readonly openableAgentIds: readonly string[];
  /** Null without a worker pool, which leaves the task pills as they were in v0.21. */
  readonly sourceTaskCounts: MessageCardTaskCounts | null;
  readonly targetTaskCounts: MessageCardTaskCounts | null;
}

export interface SwarmMessageCardProps {
  readonly card: SwarmMessageCardModel;
  readonly isHighlighted: boolean;
  /** Whether all recipients are listed instead of the first few. */
  readonly isExpanded: boolean;
  /** How much of the text is there. A "whole" one can't be collapsed. */
  readonly bodyView: "whole" | "collapsed" | "expanded";
  readonly theme: PluginTheme;
  readonly styles: ReturnType<typeof createMessageCardStyles>;
  /** Replaces the texts, as on the board. */
  readonly t: SwarmMessageBoardTranslator | undefined;
  readonly onAttach: (messageId: string, node: View | null) => void;
  readonly onCardLayout: (messageId: string, y: number) => void;
  readonly onPressParticipant: (participant: BoardParticipantDisplay) => void;
  readonly onToggleRecipients: (messageId: string) => void;
  readonly onToggleBody: (messageId: string) => void;
  readonly onJumpToMessage: (revision: number) => void;
  readonly onJumpToTask: ((taskId: string) => void) | undefined;
  readonly onJumpToContract:
    | ((contractKey: string, contractVersion?: number | null) => void)
    | undefined;
  readonly rulingLocked?: boolean;
  readonly isRulingSubmitting?: boolean;
  readonly onDecideFinding?: (
    messageId: string,
    decision: SwarmFindingRulingDecision,
    reason: string,
    expectedVersion?: number,
  ) => Promise<boolean>;
  readonly onRulingFormToggle?: (messageId: string) => void;
}

export const SwarmMessageCard = memo(function SwarmMessageCard({
  card,
  isHighlighted,
  isExpanded,
  bodyView,
  theme,
  styles,
  t,
  onAttach,
  onCardLayout,
  onPressParticipant,
  onToggleRecipients,
  onToggleBody,
  onJumpToMessage,
  onJumpToTask,
  onJumpToContract,
  rulingLocked = false,
  isRulingSubmitting = false,
  onDecideFinding,
  onRulingFormToggle,
}: SwarmMessageCardProps) {
  const translate = useMessageBoardTranslator(t);
  const { messageId, presentation, bodyTokens } = card;
  const [rulingDraft, setRulingDraft] = useState<{
    readonly decision: SwarmFindingRulingDecision;
    readonly reason: string;
    readonly isOverride: boolean;
    readonly expectedVersion: number;
  } | null>(null);
  // One function for as long as the card is mounted, so that React calls it only when the
  // card comes and goes.
  const attach = useCallback(
    (node: View | null) => {
      onAttach(messageId, node);
    },
    [messageId, onAttach],
  );

  // On a wide screen, a text that counts as long can still fit. Then there is nothing to open.
  const [bodyFits, setBodyFits] = useState(false);
  const handleBodyLayout = (event: LayoutChangeEvent) => {
    const fontScale = clampSafeFontScale(
      typeof PixelRatio?.getFontScale === "function"
        ? PixelRatio.getFontScale()
        : 1,
    );
    setBodyFits(
      event.nativeEvent.layout.height <
        (SWARM_BOARD_COLLAPSED_BODY_LINES - 0.5) * BODY_LINE_HEIGHT * fontScale,
    );
  };
  const isBodyExpanded = bodyView === "expanded";

  const displayedRecipients = isExpanded
    ? presentation.recipients
    : presentation.visibleRecipients;
  const canExpandLocalRecipients =
    presentation.recipients.length > presentation.visibleRecipients.length;
  const showOverflowBadge =
    !isExpanded && presentation.hiddenRecipientCount > 0;
  const showTruncatedNote =
    presentation.recipientsTruncated &&
    presentation.truncatedRecipientCount > 0;

  const kindPillStyle = presentation.isBlocker
    ? styles.pillDanger
    : presentation.kind === "evidence"
      ? styles.pillSuccess
      : presentation.kind === "mention"
        ? styles.pillWarning
        : presentation.isContract
          ? styles.pillAccent
          : styles.pillMuted;

  const kindTextStyle = presentation.isBlocker
    ? styles.pillTextDanger
    : presentation.kind === "evidence"
      ? styles.pillTextSuccess
      : presentation.kind === "mention"
        ? styles.pillTextWarning
        : presentation.isContract
          ? styles.pillTextAccent
          : styles.pillTextMuted;

  const kindLabelKey =
    KIND_LABEL_KEY[presentation.kind as BoardMessageKindFilter] ??
    "board.filterKindFinding";

  const showSourceTaskPill = Boolean(
    presentation.sourceTaskId &&
      presentation.sourceTaskId !== presentation.targetTaskId,
  );
  const showTargetTaskPill = Boolean(presentation.targetTaskId);
  const showContractPill = Boolean(presentation.contractKey);

  const openRulingForm = (
    decision: SwarmFindingRulingDecision,
    isOverride: boolean,
  ) => {
    const expectedVersion =
      presentation.ruling?.revision ?? presentation.revision;
    if (
      typeof expectedVersion !== "number" ||
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 1
    ) {
      return;
    }
    setRulingDraft({ decision, reason: "", isOverride, expectedVersion });
    onRulingFormToggle?.(messageId);
  };

  const closeRulingForm = () => {
    setRulingDraft(null);
    onRulingFormToggle?.(messageId);
  };

  const formatRulingDecider = () => {
    const ruling = presentation.ruling;
    if (!ruling) return "";
    const trimmedRole = ruling.decidedByRoleId.trim();
    if (
      trimmedRole &&
      ruling.decidedBy.label.toLowerCase() !== trimmedRole.toLowerCase() &&
      !ruling.decidedBy.fullLabel.toLowerCase().includes(trimmedRole.toLowerCase())
    ) {
      return translate("board.ruling.decidedByWithRole", {
        decider: ruling.decidedBy.fullLabel,
        role: trimmedRole,
      });
    }
    return translate("board.ruling.decidedBy", {
      decider: ruling.decidedBy.fullLabel,
    });
  };

  const trimmedRulingReason = rulingDraft ? rulingDraft.reason.trim() : "";
  const canSubmitRuling =
    Boolean(rulingDraft) && !rulingLocked && trimmedRulingReason.length > 0;
  const canRenderRulingControls =
    presentation.canRule && typeof onDecideFinding === "function";

  useEffect(() => {
    if (!canRenderRulingControls) {
      setRulingDraft(null);
    }
  }, [canRenderRulingControls]);

  const renderParticipantChip = (
    participant: BoardParticipantDisplay,
    keyPrefix: string,
  ) => {
    const interactive = card.openableAgentIds.includes(participant.agentId);

    return (
      <Pressable
        key={`${keyPrefix}-${participant.agentId}`}
        accessibilityRole="button"
        accessibilityLabel={participant.fullLabel}
        onPress={() => onPressParticipant(participant)}
        style={[
          styles.participantChip,
          interactive ? styles.participantChipInteractive : null,
        ]}
        testID={`board-participant-${keyPrefix}-${participant.agentId}`}
      >
        <Icon
          name={participant.iconName}
          size={12}
          color={interactive ? theme.colors.accent : theme.colors.foregroundMuted}
        />
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={styles.participantLabel}
        >
          {participant.label}
        </Text>
        {participant.disambiguator ? (
          <Text numberOfLines={1} style={styles.disambiguatorTag}>
            {participant.disambiguator}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  // The server counts both seats and held files as claims, so each gets its own pill.
  const renderTaskCounts = (
    taskId: string,
    counts: MessageCardTaskCounts | null,
  ) => {
    if (!counts) return null;
    const { claimCount, participantCount, seatCount, submittedCount } = counts;

    return (
      <>
        {participantCount !== null && seatCount !== null ? (
          <View
            style={[styles.pill, styles.pillMuted]}
            testID={`board-task-participants-${messageId}-${taskId}`}
          >
            <Icon name="Users" size={10} color={theme.colors.foregroundMuted} />
            <Text style={styles.pillTextMuted}>
              {`${translate("overview.participantCount", {
                count: participantCount,
                max: seatCount,
              })} · ${translate("overview.submittedProgress", {
                submitted: submittedCount ?? 0,
                total: seatCount,
              })}`}
            </Text>
          </View>
        ) : null}
        {claimCount ? (
          <View
            style={[styles.pill, styles.pillMuted]}
            testID={`board-task-files-${messageId}-${taskId}`}
          >
            <Icon
              name="FileCode"
              size={10}
              color={theme.colors.foregroundMuted}
            />
            <Text style={styles.pillTextMuted}>
              {translate("panel.fileClaimsCountBadge", { count: claimCount })}
            </Text>
          </View>
        ) : null}
      </>
    );
  };

  return (
    <View
      ref={attach}
      onLayout={(event: LayoutChangeEvent) =>
        onCardLayout(messageId, event.nativeEvent.layout.y)
      }
      style={[
        styles.messageCard,
        presentation.isBlocker ? styles.messageCardBlocker : null,
        presentation.isContract ? styles.messageCardContract : null,
        isHighlighted ? styles.messageCardHighlighted : null,
      ]}
      testID={`board-message-card-${messageId}`}
    >
      {/* Header Row: Sender -> Recipients + Kind + #N + HH:mm */}
      <View style={styles.cardHeader}>
        <View style={styles.routeCluster}>
          {renderParticipantChip(presentation.from, "from")}
          <Text style={styles.arrowText}>→</Text>

          {presentation.isAnnouncement ? (
            <View
              style={[styles.pill, styles.pillAccent]}
              testID={`board-announcement-badge-${messageId}`}
            >
              <Icon name="Megaphone" size={10} color={theme.colors.accent} />
              <Text style={styles.pillTextAccent}>
                {translate("board.announcementBadge")}
              </Text>
            </View>
          ) : displayedRecipients.length > 0 ? (
            <>
              {displayedRecipients.map((recipient) =>
                renderParticipantChip(recipient, `to-${messageId}`),
              )}
              {showOverflowBadge ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={translate(
                    "board.recipientsExpandAction",
                    { count: presentation.totalRecipientCount },
                  )}
                  onPress={() => {
                    if (canExpandLocalRecipients) {
                      onToggleRecipients(messageId);
                    }
                  }}
                  style={[styles.pill, styles.pillAccent]}
                  testID={`board-recipients-expand-${messageId}`}
                >
                  <Text style={styles.pillTextAccent}>
                    {translate("board.recipientsOverflowBadge", {
                      count: presentation.hiddenRecipientCount,
                    })}
                  </Text>
                </Pressable>
              ) : null}
              {isExpanded && canExpandLocalRecipients ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => onToggleRecipients(messageId)}
                  style={[styles.pill, styles.pillMuted]}
                  testID={`board-recipients-collapse-${messageId}`}
                >
                  <Text style={styles.pillTextMuted}>
                    {translate("board.recipientsCollapseAction")}
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : presentation.toRoleId ? (
            <View style={[styles.pill, styles.pillMuted]}>
              <Text style={styles.pillTextMuted}>
                {translate("board.roleTargetLabel", {
                  role: presentation.toRoleId,
                })}
              </Text>
            </View>
          ) : presentation.targetTaskId ? (
            <View style={[styles.pill, styles.pillAccent]}>
              <Text style={styles.pillTextAccent}>
                {translate("board.targetTaskBadge", {
                  taskId: presentation.targetTaskId,
                })}
              </Text>
            </View>
          ) : (
            <View style={[styles.pill, styles.pillMuted]}>
              <Text style={styles.pillTextMuted}>
                {translate("collaboration.messageBroadcast")}
              </Text>
            </View>
          )}
        </View>

        <View style={styles.metaCluster}>
          <View style={[styles.pill, kindPillStyle]}>
            {presentation.isBlocker ? (
              <Icon
                name="AlertTriangle"
                size={10}
                color={theme.colors.statusDanger}
              />
            ) : null}
            <Text style={kindTextStyle}>{translate(kindLabelKey)}</Text>
          </View>
          {presentation.showRulingStatus ? (
            <View
              testID={`board-ruling-status-${messageId}`}
              style={[
                styles.pill,
                presentation.ruling?.decision === "accepted"
                  ? styles.pillSuccess
                  : styles.pillWarning,
              ]}
            >
              {presentation.ruling ? (
                <Icon
                  name={
                    presentation.ruling.decision === "accepted"
                      ? "CheckCircle2"
                      : "AlertCircle"
                  }
                  size={10}
                  color={
                    presentation.ruling.decision === "accepted"
                      ? theme.colors.statusSuccess
                      : theme.colors.statusWarning
                  }
                />
              ) : null}
              <Text
                style={
                  presentation.ruling?.decision === "accepted"
                    ? styles.pillTextSuccess
                    : styles.pillTextWarning
                }
              >
                {translate(
                  presentation.ruling
                    ? presentation.ruling.decision === "accepted"
                      ? "board.ruling.statusAccepted"
                      : "board.ruling.statusRejected"
                    : "board.ruling.statusPending",
                )}
              </Text>
            </View>
          ) : null}
          <Text
            style={styles.numberLabel}
            testID={`board-message-number-${messageId}`}
          >
            {presentation.revision !== null
              ? translate("board.messageNumber", {
                  revision: presentation.revision,
                })
              : presentation.fallbackIdLabel}
          </Text>
          {presentation.timeLabel ? (
            <Text
              style={styles.timeLabel}
              testID={`board-message-time-${messageId}`}
            >
              {presentation.timeLabel}
            </Text>
          ) : null}
        </View>
      </View>

      {/* Truncated Recipients Server Note */}
      {showTruncatedNote ? (
        <Text
          style={styles.mutedText}
          testID={`board-recipients-truncated-${messageId}`}
        >
          {translate("board.recipientsTruncatedNote", {
            count: presentation.truncatedRecipientCount,
          })}
        </Text>
      ) : null}

      {/* Body: why it is hidden OR the text with its references */}
      {presentation.isRedacted ? (
        <View
          style={styles.privatePlaceholderBox}
          testID={`board-message-private-${messageId}`}
        >
          <Icon name="Lock" size={12} color={theme.colors.foregroundMuted} />
          <Text style={styles.privatePlaceholderText}>
            {translate("board.privateMessagePlaceholder")}
          </Text>
        </View>
      ) : (
        <Text
          numberOfLines={
            bodyView === "collapsed"
              ? SWARM_BOARD_COLLAPSED_BODY_LINES
              : undefined
          }
          onLayout={presentation.isLongBody ? handleBodyLayout : undefined}
          style={styles.bodyText}
          testID={`board-message-body-${messageId}`}
        >
          {bodyTokens.map((token, idx) => {
            if (token.kind === "text") {
              return <Text key={`txt-${idx}`}>{token.raw}</Text>;
            }
            if (token.kind === "message") {
              return (
                <Text
                  key={`msgref-${idx}-${token.revision}`}
                  accessibilityRole="link"
                  accessibilityLabel={translate("board.jumpToMessageHint", {
                    revision: token.revision,
                  })}
                  onPress={() => onJumpToMessage(token.revision)}
                  style={styles.inlineReferenceLink}
                  testID={`board-ref-message-${messageId}-${token.revision}`}
                >
                  {token.raw}
                </Text>
              );
            }
            return (
              <Text
                key={`taskref-${idx}-${token.taskId}`}
                accessibilityRole="link"
                onPress={() => onJumpToTask?.(token.taskId)}
                style={styles.inlineReferenceLink}
                testID={`board-ref-task-${messageId}-${token.taskId}`}
              >
                {token.raw}
              </Text>
            );
          })}
        </Text>
      )}

      {/* Structured Review Ruling Block */}
      {presentation.ruling ? (
        <View
          testID={`board-ruling-block-${messageId}`}
          style={[
            styles.rulingBlock,
            presentation.ruling.decision === "accepted"
              ? styles.rulingBlockAccepted
              : styles.rulingBlockRejected,
          ]}
        >
          <View style={styles.rulingBlockHeader}>
            <View style={styles.rulingBlockTitleRow}>
              <Icon
                name={
                  presentation.ruling.decision === "accepted"
                    ? "CheckCircle2"
                    : "AlertCircle"
                }
                size={12}
                color={
                  presentation.ruling.decision === "accepted"
                    ? theme.colors.statusSuccess
                    : theme.colors.statusWarning
                }
              />
              <Text
                style={[
                  styles.rulingBlockTitle,
                  {
                    color:
                      presentation.ruling.decision === "accepted"
                        ? theme.colors.statusSuccess
                        : theme.colors.statusWarning,
                  },
                ]}
              >
                {translate(
                  presentation.ruling.decision === "accepted"
                    ? "board.ruling.decisionAccepted"
                    : "board.ruling.decisionRejected",
                )}
              </Text>
            </View>
            {presentation.ruling.decidedTimeLabel ? (
              <Text
                testID={`board-ruling-time-${messageId}`}
                style={styles.timeLabel}
              >
                {presentation.ruling.decidedTimeLabel}
              </Text>
            ) : null}
          </View>
          <Text
            testID={`board-ruling-decider-${messageId}`}
            style={styles.mutedText}
          >
            {formatRulingDecider()}
          </Text>
          <Text
            testID={`board-ruling-reason-${messageId}`}
            style={styles.rulingBlockReason}
          >
            {translate("board.ruling.reasonLabel", {
              reason: presentation.ruling.reason,
            })}
          </Text>
        </View>
      ) : null}

      {/* Inline Review Ruling Controls / Form */}
      {canRenderRulingControls ? (
        rulingDraft ? (
          <View
            testID={`board-ruling-form-${messageId}`}
            style={styles.rulingForm}
          >
            {rulingDraft.isOverride || Boolean(presentation.ruling) ? (
              <View style={styles.rulingActionsRow}>
                {(["accept_finding", "reject_finding"] as const).map(
                  (choice) => {
                    const selected = rulingDraft.decision === choice;
                    return (
                      <Pressable
                        key={choice}
                        testID={`board-ruling-choice-${choice === "accept_finding" ? "accept" : "reject"}-${messageId}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected, disabled: rulingLocked }}
                        disabled={rulingLocked}
                        onPress={() =>
                          setRulingDraft({ ...rulingDraft, decision: choice })
                        }
                        style={[
                          styles.rulingChoice,
                          selected ? styles.rulingChoiceSelected : null,
                        ]}
                      >
                        <Text
                          style={[
                            styles.rulingChoiceText,
                            selected ? styles.rulingChoiceTextSelected : null,
                          ]}
                        >
                          {translate(
                            choice === "accept_finding"
                              ? "board.ruling.acceptAction"
                              : "board.ruling.rejectAction",
                          )}
                        </Text>
                      </Pressable>
                    );
                  },
                )}
              </View>
            ) : null}
            <Text style={styles.mutedText}>
              {translate("board.ruling.reasonRequiredHint")}
            </Text>
            <TextInput
              testID={`board-ruling-input-${messageId}`}
              accessibilityLabel={translate("board.ruling.reasonPlaceholder")}
              value={rulingDraft.reason}
              onChangeText={(reason) =>
                setRulingDraft({ ...rulingDraft, reason })
              }
              placeholder={translate("board.ruling.reasonPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              maxLength={MAX_SWARM_MESSAGE_CHARS}
              multiline
              editable={!rulingLocked}
              style={styles.rulingInput}
            />
            <View style={styles.rulingActionsRow}>
              <Pressable
                testID={`board-ruling-submit-${messageId}`}
                accessibilityRole="button"
                accessibilityState={{
                  disabled: !canSubmitRuling,
                  busy: isRulingSubmitting,
                }}
                disabled={!canSubmitRuling}
                onPress={() => {
                  if (!trimmedRulingReason || !onDecideFinding) return;
                  void onDecideFinding(
                    messageId,
                    rulingDraft.decision,
                    trimmedRulingReason,
                    rulingDraft.expectedVersion,
                  ).then((accepted) => {
                    if (accepted) closeRulingForm();
                  });
                }}
                style={[
                  styles.rulingBtn,
                  rulingDraft.decision === "accept_finding"
                    ? styles.rulingBtnPrimary
                    : styles.rulingBtnDanger,
                  !canSubmitRuling ? styles.rulingBtnDisabled : null,
                ]}
              >
                <Text
                  style={[
                    styles.rulingBtnText,
                    rulingDraft.decision === "accept_finding"
                      ? styles.rulingBtnTextPrimary
                      : styles.rulingBtnTextDanger,
                  ]}
                >
                  {isRulingSubmitting
                    ? translate("board.ruling.submittingAction")
                    : translate(
                        rulingDraft.decision === "accept_finding"
                          ? "board.ruling.submitAcceptAction"
                          : "board.ruling.submitRejectAction",
                      )}
                </Text>
              </Pressable>
              <Pressable
                testID={`board-ruling-cancel-${messageId}`}
                accessibilityRole="button"
                accessibilityState={{ disabled: isRulingSubmitting }}
                disabled={isRulingSubmitting}
                onPress={closeRulingForm}
                style={[
                  styles.rulingBtn,
                  isRulingSubmitting ? styles.rulingBtnDisabled : null,
                ]}
              >
                <Text style={styles.rulingBtnText}>
                  {translate("board.ruling.cancelAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <View style={styles.rulingActionsRow}>
            {!presentation.ruling ? (
              <>
                <Pressable
                  testID={`board-ruling-accept-${messageId}`}
                  accessibilityRole="button"
                  accessibilityState={{
                    disabled: rulingLocked,
                    busy: isRulingSubmitting,
                  }}
                  disabled={rulingLocked}
                  onPress={() => openRulingForm("accept_finding", false)}
                  style={[
                    styles.rulingBtn,
                    styles.rulingBtnPrimary,
                    rulingLocked ? styles.rulingBtnDisabled : null,
                  ]}
                >
                  <Icon
                    name="Check"
                    size={11}
                    color={theme.colors.accentForeground}
                  />
                  <Text
                    style={[styles.rulingBtnText, styles.rulingBtnTextPrimary]}
                  >
                    {translate("board.ruling.acceptAction")}
                  </Text>
                </Pressable>
                <Pressable
                  testID={`board-ruling-reject-${messageId}`}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: rulingLocked }}
                  disabled={rulingLocked}
                  onPress={() => openRulingForm("reject_finding", false)}
                  style={[
                    styles.rulingBtn,
                    rulingLocked ? styles.rulingBtnDisabled : null,
                  ]}
                >
                  <Icon name="X" size={11} color={theme.colors.foreground} />
                  <Text style={styles.rulingBtnText}>
                    {translate("board.ruling.rejectAction")}
                  </Text>
                </Pressable>
              </>
            ) : (
              <Pressable
                testID={`board-ruling-change-${messageId}`}
                accessibilityRole="button"
                accessibilityState={{ disabled: rulingLocked }}
                disabled={rulingLocked}
                onPress={() =>
                  openRulingForm(
                    presentation.ruling!.decision === "accepted"
                      ? "reject_finding"
                      : "accept_finding",
                    true,
                  )
                }
                style={[
                  styles.rulingBtn,
                  rulingLocked ? styles.rulingBtnDisabled : null,
                ]}
              >
                <Icon
                  name="RefreshCw"
                  size={11}
                  color={theme.colors.foreground}
                />
                <Text style={styles.rulingBtnText}>
                  {translate("board.ruling.changeAction")}
                </Text>
              </Pressable>
            )}
          </View>
        )
      ) : null}

      {/* Footer Row: Source Task / Target Task / Contract Pills + Show more or less */}
      {showSourceTaskPill ||
      showTargetTaskPill ||
      showContractPill ||
      bodyView !== "whole" ? (
        <View style={styles.footerRow}>
          {showSourceTaskPill && presentation.sourceTaskId ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => onJumpToTask?.(presentation.sourceTaskId!)}
              style={[styles.pill, styles.pillMuted]}
              testID={`board-source-task-${messageId}-${presentation.sourceTaskId}`}
            >
              <Icon name="Tag" size={10} color={theme.colors.foregroundMuted} />
              <Text style={styles.pillTextMuted}>
                {translate("board.sourceTaskBadge", {
                  taskId: presentation.sourceTaskId,
                })}
              </Text>
            </Pressable>
          ) : null}
          {showSourceTaskPill && presentation.sourceTaskId
            ? renderTaskCounts(presentation.sourceTaskId, card.sourceTaskCounts)
            : null}

          {showTargetTaskPill && presentation.targetTaskId ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => onJumpToTask?.(presentation.targetTaskId!)}
              style={[styles.pill, styles.pillAccent]}
              testID={`board-target-task-${messageId}-${presentation.targetTaskId}`}
            >
              <Icon
                name="CornerDownRight"
                size={10}
                color={theme.colors.accent}
              />
              <Text style={styles.pillTextAccent}>
                {translate("board.targetTaskBadge", {
                  taskId: presentation.targetTaskId,
                })}
              </Text>
            </Pressable>
          ) : null}
          {showTargetTaskPill && presentation.targetTaskId
            ? renderTaskCounts(presentation.targetTaskId, card.targetTaskCounts)
            : null}

          {showContractPill && presentation.contractKey ? (
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                onJumpToContract?.(
                  presentation.contractKey!,
                  presentation.contractVersion,
                )
              }
              style={[styles.pill, styles.pillAccent]}
              testID={`board-contract-${messageId}-${presentation.contractKey}`}
            >
              <Icon name="FileText" size={10} color={theme.colors.accent} />
              <Text style={styles.pillTextAccent}>
                {presentation.contractVersion !== null
                  ? translate("board.contractBadge", {
                      contractKey: presentation.contractKey,
                      version: presentation.contractVersion,
                    })
                  : translate("board.contractKeyOnlyBadge", {
                      contractKey: presentation.contractKey,
                    })}
              </Text>
            </Pressable>
          ) : null}

          {bodyView !== "whole" && !bodyFits ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: isBodyExpanded }}
              hitSlop={6}
              onPress={() => onToggleBody(messageId)}
              style={styles.bodyToggle}
              testID={`board-message-toggle-${messageId}`}
            >
              <Text style={styles.bodyToggleText}>
                {translate(
                  isBodyExpanded
                    ? "board.messageCollapseAction"
                    : "board.messageExpandAction",
                )}
              </Text>
              <Icon
                name={isBodyExpanded ? "ChevronUp" : "ChevronDown"}
                size={12}
                color={theme.colors.foregroundMuted}
              />
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});
