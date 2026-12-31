import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";

type PluginTheme = PluginSurfaceProps["theme"];
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useMemo, useRef } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type {
  SwarmDashboardProjectionV1,
  SwarmPoolProjection,
  SwarmTaskParticipantSummary,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmContractSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import { getAccentTextColor, getToneTextColor } from "./accent-text.ts";
import { compareBy, compareProps } from "./stable-data.ts";
import { useStableCallback, useStableMemo } from "./stable-hooks.ts";
import {
  buildBoardFileOccupancy,
  isRedactedSwarmText,
  listBoardCollaborators,
  resolveBoardParticipantDisplay,
  type BoardAgentDisplayMap,
  type BoardFileOccupancy,
} from "./swarm-board-model.ts";
import {
  formatSwarmCollaborationMessageRoute,
  formatSwarmMessageRouteText,
  matchesFocusedContract,
  resolveSwarmFileClaimOwnerNavigation,
  SWARM_COLLAB_MESSAGE_KIND_LABEL_KEYS,
  type FocusedContractTarget,
  type SwarmAgentDirectory,
  type SwarmAgentDisplayParts,
  type SwarmFileClaimOwnerNavigation,
} from "./swarm-dashboard-model.ts";
import { swarmMessages } from "./swarm-translations.ts";
import {
  buildSwarmTaskCardModel,
  navigateToSwarmAgent,
  type SwarmNavigationCapabilities,
  type SwarmTaskCollaborationModel,
} from "./swarm-task-model.ts";

export interface SwarmCollaborationViewProps {
  /** The parts of the board that this view shows. `isSameCollaboration` covers the same. */
  readonly board: Pick<
    WorkspaceSwarmBoardSummary,
    "brief" | "contracts" | "fileClaims" | "recentMessages" | "tasks"
  >;
  /**
   * The run's worker pool, from the activity store's snapshot. Adds the seats and
   * settlement of collaborative tasks. Without it, the view stays as in v0.21.
   */
  readonly pool?: SwarmPoolProjection | null;
  readonly currentWorkspaceId: string;
  readonly agentLabelById: ReadonlyMap<string, string>;
  readonly agentDisplayPartsById?: ReadonlyMap<string, SwarmAgentDisplayParts>;
  /** Where the owners of the files are, to open their sessions. */
  readonly dashboard?: SwarmDashboardProjectionV1 | SwarmAgentDirectory | null;
  readonly directoryRevoked?: boolean;
  readonly isLegacyServer?: boolean;
  readonly focusedContract?: FocusedContractTarget | null;
  readonly navigation: SwarmNavigationCapabilities;
  readonly theme: PluginTheme;
  readonly onJumpToTask?: (taskId: string) => void;
  readonly onContractCardLayout?: (
    contractKey: string,
    version: number,
    offsetYInCollaboration: number,
  ) => void;
  readonly onToast?: (message: string) => void;
}

function getContractStatusLabelKey(
  status: WorkspaceSwarmContractSummary["status"],
):
  | "collaboration.contractStatusProposed"
  | "collaboration.contractStatusAccepted"
  | "collaboration.contractStatusSuperseded" {
  switch (status) {
    case "proposed":
      return "collaboration.contractStatusProposed";
    case "accepted":
      return "collaboration.contractStatusAccepted";
    case "superseded":
      return "collaboration.contractStatusSuperseded";
  }
}

function getSeatStatusColor(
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

/** The text of a pill that is tinted in the color of its status. */
function getStatusTextColor(
  statusColor: string,
  colors: PluginTheme["colors"],
): string {
  return getToneTextColor(colors, statusColor, [
    colors.surface0,
    `${statusColor}18`,
  ]);
}

function formatShortTime(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "";
  try {
    const d = new Date(tsMs);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  } catch {
    return "";
  }
}

function createStyles(theme: PluginTheme) {
  const pillTint = `${theme.colors.accent}18`;
  const linkTint = `${theme.colors.accent}14`;

  return StyleSheet.create({
    root: {
      gap: 12,
    },
    sectionCard: {
      padding: 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      gap: 8,
    },
    sectionHeader: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    sectionTitle: {
      color: theme.colors.foreground,
      fontSize: 13,
      fontWeight: "700",
    },
    listGap: {
      gap: 7,
    },
    itemCard: {
      padding: 9,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
      gap: 5,
    },
    itemCardFocused: {
      borderColor: theme.colors.accent,
      backgroundColor: `${theme.colors.accent}12`,
    },
    itemHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      flexWrap: "wrap",
    },
    titleRow: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 5,
      flexShrink: 1,
      minWidth: 0,
    },
    itemTitle: {
      color: theme.colors.foreground,
      fontSize: 12,
      fontWeight: "700",
      flexShrink: 1,
      minWidth: 0,
    },
    bodyText: {
      color: theme.colors.foreground,
      fontSize: 11.5,
      lineHeight: 16,
    },
    mutedText: {
      color: theme.colors.foregroundMuted,
      fontSize: 11,
      lineHeight: 15,
    },
    bulletText: {
      color: theme.colors.foreground,
      fontSize: 11.5,
      lineHeight: 16,
      paddingLeft: 6,
    },
    subLabel: {
      color: theme.colors.foregroundMuted,
      fontSize: 10.5,
      fontWeight: "700",
      marginTop: 2,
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
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
    },
    pillAccent: {
      backgroundColor: pillTint,
      borderColor: `${theme.colors.accent}48`,
    },
    pillSuccess: {
      backgroundColor: `${theme.colors.statusSuccess}18`,
      borderColor: `${theme.colors.statusSuccess}48`,
    },
    pillWarning: {
      backgroundColor: `${theme.colors.statusWarning}18`,
      borderColor: `${theme.colors.statusWarning}48`,
    },
    pillDanger: {
      backgroundColor: `${theme.colors.statusDanger}18`,
      borderColor: `${theme.colors.statusDanger}48`,
    },
    pillTextMuted: {
      color: theme.colors.foregroundMuted,
      fontSize: 10.5,
      fontWeight: "600",
    },
    pillTextAccent: {
      color: getAccentTextColor(
        theme.colors,
        [theme.colors.surface0, pillTint],
        [theme.colors.surface0, linkTint],
      ),
      fontSize: 10.5,
      fontWeight: "600",
    },
    pillTextSuccess: {
      color: theme.colors.statusSuccess,
      fontSize: 10.5,
      fontWeight: "600",
    },
    pillTextWarning: {
      color: theme.colors.statusWarning,
      fontSize: 10.5,
      fontWeight: "600",
    },
    pillTextDanger: {
      color: theme.colors.statusDanger,
      fontSize: 10.5,
      fontWeight: "700",
    },
    linkPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: `${theme.colors.accent}48`,
      backgroundColor: linkTint,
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
    routeInlineRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      flexShrink: 1,
      minWidth: 0,
      maxWidth: "100%",
    },
    seatRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 5,
    },
    seatStatus: {
      flexShrink: 0,
    },
  });
}

/** The start of a message or contract, or why it is hidden. The message board has all of it. */
function renderText(
  text: string,
  placeholder: string,
  styles: ReturnType<typeof createStyles>,
) {
  const isRedacted = isRedactedSwarmText(text);
  return (
    <Text
      numberOfLines={3}
      style={isRedacted ? styles.mutedText : styles.bodyText}
    >
      {isRedacted ? placeholder : text}
    </Text>
  );
}

interface CollaborationPartProps {
  readonly theme: PluginTheme;
  readonly styles: ReturnType<typeof createStyles>;
  readonly onJumpToTask: SwarmCollaborationViewProps["onJumpToTask"];
}

interface ContractCardProps extends CollaborationPartProps {
  readonly contract: WorkspaceSwarmContractSummary;
  readonly isFocused: boolean;
  readonly onCardLayout: (contractKey: string, version: number, y: number) => void;
}

const ContractCard = memo(function ContractCard({
  contract,
  isFocused,
  theme,
  styles,
  onJumpToTask,
  onCardLayout,
}: ContractCardProps) {
  const { t } = useTranslation(swarmMessages);
  const statusStyle =
    contract.status === "accepted"
      ? styles.pillSuccess
      : contract.status === "proposed"
        ? styles.pillAccent
        : styles.pillMuted;
  const statusTextStyle =
    contract.status === "accepted"
      ? styles.pillTextSuccess
      : contract.status === "proposed"
        ? styles.pillTextAccent
        : styles.pillTextMuted;

  return (
    <View
      testID={`swarm-contract-card-${contract.contractKey}-v${contract.version}`}
      onLayout={(event) =>
        onCardLayout(
          contract.contractKey,
          contract.version,
          event.nativeEvent.layout.y,
        )
      }
      style={[styles.itemCard, isFocused ? styles.itemCardFocused : null]}
    >
      <View style={styles.itemHeader}>
        <View style={styles.titleRow}>
          <Text style={styles.itemTitle}>{contract.contractKey}</Text>
          <View style={[styles.pill, styles.pillMuted]}>
            <Text style={styles.pillTextMuted}>
              {t("collaboration.contractVersionBadge", {
                version: contract.version,
              })}
            </Text>
          </View>
          <View style={[styles.pill, statusStyle]}>
            <Text style={statusTextStyle}>
              {t(getContractStatusLabelKey(contract.status))}
            </Text>
          </View>
          {contract.breaking ? (
            <View style={[styles.pill, styles.pillDanger]}>
              <Icon
                name="AlertTriangle"
                size={10}
                color={theme.colors.statusDanger}
              />
              <Text style={styles.pillTextDanger}>
                {t("collaboration.contractBreakingBadge")}
              </Text>
            </View>
          ) : null}
        </View>

        {contract.taskId && onJumpToTask ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onJumpToTask(contract.taskId!)}
            style={styles.linkPill}
          >
            <Icon name="CornerDownRight" size={10} color={theme.colors.accent} />
            <Text style={styles.pillTextAccent}>
              {t("collaboration.contractTaskLink", { taskId: contract.taskId })}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {contract.summary
        ? renderText(contract.summary, t("board.privateMessagePlaceholder"), styles)
        : null}
    </View>
  );
});

interface SharedTask
  extends Pick<WorkspaceSwarmTaskSummary, "taskId" | "title" | "status"> {
  readonly collaboration: SwarmTaskCollaborationModel;
  readonly finished: boolean;
}

interface SharedTaskCardProps extends CollaborationPartProps {
  readonly task: SharedTask;
  readonly agentDisplayMap: BoardAgentDisplayMap;
}

const SharedTaskCard = memo(function SharedTaskCard({
  task,
  agentDisplayMap,
  theme,
  styles,
  onJumpToTask,
}: SharedTaskCardProps) {
  const { t } = useTranslation(swarmMessages);
  const {
    participants,
    participantCount,
    submittedCount,
    maxParticipants,
    settlement,
    quorumTarget,
  } = task.collaboration;
  const seatCount = maxParticipants ?? participantCount;
  // A participant moves to the end of the server's list when they submit.
  // Sorting by seat keeps every row in place.
  const seats = [...participants].sort((a, b) =>
    (a.slotId ?? "").localeCompare(b.slotId ?? "", undefined, {
      numeric: true,
    }),
  );
  const outcome =
    task.status === "done"
      ? {
          label: t("board.settle.settledBadge"),
          color: theme.colors.statusSuccess,
        }
      : task.status === "failed"
        ? {
            label: t("dashboard.taskStatusFailed"),
            color: theme.colors.statusDanger,
          }
        : quorumTarget !== null && submittedCount >= quorumTarget
          ? {
              label: t("overview.quorumReached"),
              color: theme.colors.accent,
            }
          : null;

  return (
    <View
      style={styles.itemCard}
      testID={`swarm-collaboration-task-${task.taskId}`}
    >
      <View style={styles.itemHeader}>
        <Text numberOfLines={2} ellipsizeMode="tail" style={styles.itemTitle}>
          {task.title}
        </Text>
        {onJumpToTask ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onJumpToTask(task.taskId)}
            style={styles.linkPill}
          >
            <Icon name="CornerDownRight" size={10} color={theme.colors.accent} />
            <Text style={styles.pillTextAccent}>
              {t("collaboration.contractTaskLink", { taskId: task.taskId })}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.titleRow}>
        <View style={[styles.pill, styles.pillMuted]}>
          <Text style={styles.pillTextMuted}>
            {t("overview.participantCount", {
              count: participantCount,
              max: seatCount,
            })}
          </Text>
        </View>
        {settlement === "quorum" ? null : (
          <View style={[styles.pill, styles.pillMuted]}>
            <Text style={styles.pillTextMuted}>
              {t(`pool.settlement.${settlement}`)}
            </Text>
          </View>
        )}
        <View
          style={[styles.pill, styles.pillMuted]}
          testID={`swarm-collaboration-progress-${task.taskId}`}
        >
          <Text
            accessibilityLabel={t("overview.progressA11y", {
              submitted: submittedCount,
              total: seatCount,
              quorum: quorumTarget ?? seatCount,
            })}
            style={styles.pillTextMuted}
          >
            {settlement === "all"
              ? t("overview.submittedProgress", {
                  submitted: submittedCount,
                  total: seatCount,
                })
              : t("overview.quorumProgress", {
                  submitted: submittedCount,
                  quorum: quorumTarget ?? seatCount,
                })}
          </Text>
        </View>
        {outcome ? (
          <View
            style={[
              styles.pill,
              {
                backgroundColor: `${outcome.color}18`,
                borderColor: `${outcome.color}48`,
              },
            ]}
            testID={`swarm-collaboration-outcome-${task.taskId}`}
          >
            <Text
              style={[
                styles.pillTextMuted,
                { color: getStatusTextColor(outcome.color, theme.colors) },
              ]}
            >
              {outcome.label}
            </Text>
          </View>
        ) : null}
      </View>

      {task.finished
        ? null
        : seats.map((seat) => {
            const member = resolveBoardParticipantDisplay(
              seat.agentId,
              seat.roleId,
              agentDisplayMap,
            );
            const statusColor = getSeatStatusColor(seat.status, theme.colors);
            return (
              <View
                key={seat.claimId}
                style={styles.seatRow}
                testID={`swarm-collaboration-seat-${seat.claimId}`}
              >
                {seat.slotId ? (
                  <Text style={styles.disambiguatorTag}>
                    {t("board.seatLabel", {
                      seat: seat.slotId.replace("slot-", ""),
                    })}
                  </Text>
                ) : null}
                <Icon
                  name={member.iconName}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={[styles.bodyText, styles.truncatableText]}
                >
                  {member.label}
                </Text>
                {member.disambiguator ? (
                  <Text numberOfLines={1} style={styles.disambiguatorTag}>
                    {member.disambiguator}
                  </Text>
                ) : null}
                <View
                  style={[
                    styles.pill,
                    styles.seatStatus,
                    {
                      backgroundColor: `${statusColor}18`,
                      borderColor: `${statusColor}48`,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.pillTextMuted,
                      { color: getStatusTextColor(statusColor, theme.colors) },
                    ]}
                  >
                    {t(`pool.participantStatus.${seat.status}`)}
                  </Text>
                </View>
              </View>
            );
          })}

      {!task.finished && seatCount > participantCount ? (
        <View
          style={styles.titleRow}
          testID={`swarm-collaboration-open-seats-${task.taskId}`}
        >
          {Array.from({ length: seatCount - participantCount }, (_, index) => (
            <View key={`open-${index}`} style={[styles.pill, styles.pillMuted]}>
              <Text style={styles.pillTextMuted}>{t("board.openSeat")}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
});

interface FileClaim extends BoardFileOccupancy {
  readonly owner: Pick<SwarmAgentDisplayParts, "label" | "disambiguator">;
  readonly ownerNavigation: SwarmFileClaimOwnerNavigation;
}

interface FileClaimCardProps extends CollaborationPartProps {
  readonly claim: FileClaim;
  readonly hasPool: boolean;
  readonly onOpenOwner: (claim: FileClaim) => void;
}

const FileClaimCard = memo(function FileClaimCard({
  claim,
  hasPool,
  theme,
  styles,
  onOpenOwner,
  onJumpToTask,
}: FileClaimCardProps) {
  const { t } = useTranslation(swarmMessages);
  const { ownerNavigation } = claim;
  const ownerLabel = t("collaboration.claimOwnerLabel", {
    role: claim.ownerRoleId,
    agent: claim.owner.label,
  });
  const ownerTag = claim.owner.disambiguator ? (
    <Text numberOfLines={1} style={styles.disambiguatorTag}>
      {claim.owner.disambiguator}
    </Text>
  ) : null;

  return (
    <View style={styles.itemCard}>
      <View style={styles.itemHeader}>
        <Text numberOfLines={1} ellipsizeMode="middle" style={styles.itemTitle}>
          {claim.path}
        </Text>
        <View
          style={[
            styles.pill,
            claim.isolation === "worktree"
              ? styles.pillWarning
              : styles.pillMuted,
          ]}
        >
          <Text
            style={
              claim.isolation === "worktree"
                ? styles.pillTextWarning
                : styles.pillTextMuted
            }
          >
            {claim.isolation === "worktree"
              ? t("collaboration.claimIsolationWorktree")
              : t("collaboration.claimIsolationInherit")}
          </Text>
        </View>
      </View>

      <View style={styles.titleRow}>
        {ownerNavigation.navigable ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenOwner(claim)}
            style={styles.linkPill}
            testID={`swarm-claim-owner-link-${claim.taskId}-${claim.path}`}
          >
            <Icon
              name={ownerNavigation.crossWorkspace ? "GitBranch" : "ExternalLink"}
              size={10}
              color={theme.colors.accent}
            />
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={[styles.pillTextAccent, styles.truncatableText]}
            >
              {ownerLabel}
            </Text>
            {ownerTag}
          </Pressable>
        ) : (
          <View
            style={[styles.pill, styles.pillMuted]}
            testID={`swarm-claim-owner-static-${claim.taskId}-${claim.path}`}
          >
            <Icon
              name={ownerNavigation.crossWorkspace ? "GitBranch" : "User"}
              size={10}
              color={theme.colors.foregroundMuted}
            />
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={[styles.pillTextMuted, styles.truncatableText]}
            >
              {ownerLabel}
            </Text>
            {ownerTag}
          </View>
        )}

        {onJumpToTask ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onJumpToTask(claim.taskId)}
            style={styles.linkPill}
          >
            <Icon name="CornerDownRight" size={10} color={theme.colors.accent} />
            <Text style={styles.pillTextAccent}>
              {t("collaboration.contractTaskLink", { taskId: claim.taskId })}
            </Text>
          </Pressable>
        ) : null}

        {hasPool && claim.claimId ? (
          <View style={[styles.pill, styles.pillMuted]}>
            <Text style={styles.pillTextMuted}>
              {t("board.fileClaimRef", { claimId: claim.claimId })}
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  );
});

interface CollaborationMessageProps
  extends CollaborationPartProps,
    Pick<
      SwarmCollaborationViewProps,
      "agentLabelById" | "agentDisplayPartsById"
    > {
  readonly message: WorkspaceSwarmMessageSummary;
}

const CollaborationMessage = memo(function CollaborationMessage({
  message,
  agentLabelById,
  agentDisplayPartsById,
  theme,
  styles,
  onJumpToTask,
}: CollaborationMessageProps) {
  const { t } = useTranslation(swarmMessages);
  const route = formatSwarmCollaborationMessageRoute(message, agentLabelById);
  const routeText = formatSwarmMessageRouteText(route, {
    toTaskTarget: (taskId) =>
      t("collaboration.messageToTaskTarget", { taskId }),
    broadcast: t("collaboration.messageBroadcast"),
  });
  const fromParts = message.fromAgentId
    ? agentDisplayPartsById?.get(message.fromAgentId)
    : undefined;
  const toParts = message.toAgentId
    ? agentDisplayPartsById?.get(message.toAgentId)
    : undefined;
  const timeStr = formatShortTime(message.createdAtMs);
  const kindPillStyle = route.isBlocker
    ? styles.pillDanger
    : message.kind === "evidence"
      ? styles.pillSuccess
      : message.kind === "mention"
        ? styles.pillWarning
        : message.kind === "finding"
          ? styles.pillMuted
          : styles.pillAccent;
  const kindTextStyle = route.isBlocker
    ? styles.pillTextDanger
    : message.kind === "evidence"
      ? styles.pillTextSuccess
      : message.kind === "mention"
        ? styles.pillTextWarning
        : message.kind === "finding"
          ? styles.pillTextMuted
          : styles.pillTextAccent;
  const showDirectedTaskPill = Boolean(route.directedTaskId);
  const showSourceTaskPill = Boolean(
    route.sourceTaskId && route.sourceTaskId !== route.directedTaskId,
  );

  return (
    <View style={styles.itemCard}>
      <View style={styles.itemHeader}>
        <View style={styles.titleRow}>
          <View style={[styles.pill, kindPillStyle]}>
            {route.isBlocker ? (
              <Icon
                name="AlertTriangle"
                size={10}
                color={theme.colors.statusDanger}
              />
            ) : null}
            <Text style={kindTextStyle}>
              {t(SWARM_COLLAB_MESSAGE_KIND_LABEL_KEYS[message.kind])}
            </Text>
          </View>
          {fromParts?.disambiguator || toParts?.disambiguator ? (
            <View style={styles.routeInlineRow}>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[styles.mutedText, styles.truncatableText]}
              >
                {fromParts?.label ?? route.fromLabel}
              </Text>
              {fromParts?.disambiguator ? (
                <Text numberOfLines={1} style={styles.disambiguatorTag}>
                  {fromParts.disambiguator}
                </Text>
              ) : null}
              <Text style={styles.mutedText}>→</Text>
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[styles.mutedText, styles.truncatableText]}
              >
                {route.toDirectLabel
                  ? (toParts?.label ?? route.toDirectLabel)
                  : route.directedTaskId
                    ? t("collaboration.messageToTaskTarget", {
                        taskId: route.directedTaskId,
                      })
                    : t("collaboration.messageBroadcast")}
              </Text>
              {toParts?.disambiguator ? (
                <Text numberOfLines={1} style={styles.disambiguatorTag}>
                  {toParts.disambiguator}
                </Text>
              ) : null}
            </View>
          ) : (
            <Text
              numberOfLines={2}
              ellipsizeMode="tail"
              style={[styles.mutedText, styles.truncatableText]}
            >
              {routeText}
            </Text>
          )}
        </View>
        {timeStr ? <Text style={styles.mutedText}>{timeStr}</Text> : null}
      </View>

      {renderText(message.body, t("board.privateMessagePlaceholder"), styles)}

      {showDirectedTaskPill || showSourceTaskPill ? (
        <View style={styles.titleRow}>
          {showDirectedTaskPill && route.directedTaskId ? (
            onJumpToTask ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onJumpToTask(route.directedTaskId!)}
                style={styles.linkPill}
              >
                <Icon
                  name="CornerDownRight"
                  size={10}
                  color={theme.colors.accent}
                />
                <Text style={styles.pillTextAccent}>
                  {t("collaboration.messageToTaskBadge", {
                    taskId: route.directedTaskId,
                  })}
                </Text>
              </Pressable>
            ) : (
              <View style={[styles.pill, styles.pillAccent]}>
                <Text style={styles.pillTextAccent}>
                  {t("collaboration.messageToTaskBadge", {
                    taskId: route.directedTaskId,
                  })}
                </Text>
              </View>
            )
          ) : null}
          {showSourceTaskPill && route.sourceTaskId && onJumpToTask ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => onJumpToTask(route.sourceTaskId!)}
              style={styles.linkPill}
            >
              <Icon
                name="CornerDownRight"
                size={10}
                color={theme.colors.accent}
              />
              <Text style={styles.pillTextAccent}>
                {t("collaboration.contractTaskLink", {
                  taskId: route.sourceTaskId,
                })}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

/** Whether two sets of props lead to the same view. */
export const isSameCollaboration = compareProps<SwarmCollaborationViewProps>({
  board: compareBy(({ brief, contracts, fileClaims, recentMessages, tasks }) => [
    brief,
    contracts,
    fileClaims,
    recentMessages,
    ...tasks.filter((task) => task.claimMode === "collaborative"),
  ]),
  pool: compareBy((pool) => [pool != null]),
});

export const SwarmCollaborationView = memo(function SwarmCollaborationView({
  board,
  pool,
  currentWorkspaceId,
  agentLabelById,
  agentDisplayPartsById,
  dashboard = null,
  directoryRevoked = false,
  isLegacyServer = false,
  focusedContract,
  navigation,
  theme,
  onJumpToTask,
  onContractCardLayout,
  onToast,
}: SwarmCollaborationViewProps) {
  const { t } = useTranslation(swarmMessages);
  const contracts = board.contracts ?? [];
  const recentMessages = board.recentMessages ?? [];
  const brief = board.brief ?? null;
  const hasPool = pool != null;

  const styles = useMemo(() => createStyles(theme), [theme]);
  const part = { theme, styles, onJumpToTask };

  const sharedTasks = useStableMemo<readonly SharedTask[]>(() => {
    if (!hasPool) return [];
    return board.tasks
      .flatMap((task) => {
        const { collaboration, group } = buildSwarmTaskCardModel(task);
        const { taskId, title, status } = task;
        return collaboration
          ? [{ taskId, title, status, collaboration, finished: group === "done" }]
          : [];
      })
      .sort((a, b) => Number(a.finished) - Number(b.finished));
  }, [board.tasks, hasPool]);

  const fileClaims = useStableMemo<readonly FileClaim[]>(
    () =>
      buildBoardFileOccupancy(board.fileClaims).map((claim) => ({
        ...claim,
        owner: agentDisplayPartsById?.get(claim.ownerAgentId) ?? {
          label: agentLabelById.get(claim.ownerAgentId) ?? claim.ownerAgentId,
          disambiguator: null,
        },
        ownerNavigation: resolveSwarmFileClaimOwnerNavigation({
          ownerAgentId: claim.ownerAgentId,
          claimWorkspaceId: claim.workspaceId,
          currentWorkspaceId,
          directoryRevoked,
          dashboard,
          isLegacyServer,
          hasOpenAgent: typeof navigation.openAgent === "function",
          hasOpenWorkspace: typeof navigation.openWorkspace === "function",
          hasWorkspaceLayoutOpen:
            typeof navigation.workspaceLayout?.open === "function",
        }),
      })),
    [
      agentDisplayPartsById,
      agentLabelById,
      board.fileClaims,
      currentWorkspaceId,
      dashboard,
      directoryRevoked,
      isLegacyServer,
      navigation,
    ],
  );

  const contractsSectionOffsetYRef = useRef<number | null>(null);
  const contractsListOffsetYRef = useRef<number | null>(null);
  const contractCardYByKeyRef = useRef<
    Map<
      string,
      {
        readonly contractKey: string;
        readonly version: number;
        readonly y: number;
      }
    >
  >(new Map());

  const reportContractCardLayout = useCallback(
    (contractKey: string, version: number, cardY: number) => {
      const sectionY = contractsSectionOffsetYRef.current;
      const listY = contractsListOffsetYRef.current;
      if (
        sectionY === null ||
        listY === null ||
        !Number.isFinite(sectionY) ||
        !Number.isFinite(listY) ||
        !Number.isFinite(cardY)
      ) {
        return;
      }
      onContractCardLayout?.(contractKey, version, sectionY + listY + cardY);
    },
    [onContractCardLayout],
  );

  const flushContractCardLayouts = useCallback(() => {
    for (const entry of contractCardYByKeyRef.current.values()) {
      reportContractCardLayout(entry.contractKey, entry.version, entry.y);
    }
  }, [reportContractCardLayout]);

  const handleContractCardLayout = useCallback(
    (contractKey: string, version: number, y: number) => {
      contractCardYByKeyRef.current.set(`${contractKey}\0${version}`, {
        contractKey,
        version,
        y,
      });
      reportContractCardLayout(contractKey, version, y);
    },
    [reportContractCardLayout],
  );

  const handleOpenClaimOwner = useStableCallback(
    ({ ownerAgentId, ownerNavigation }: FileClaim) => {
      if (!ownerNavigation.navigable || !ownerNavigation.workspaceId) {
        return;
      }
      const label = agentLabelById.get(ownerAgentId) ?? ownerAgentId;
      const res = navigateToSwarmAgent(
        {
          agentId: ownerAgentId,
          ownerWorkspaceId: ownerNavigation.workspaceId,
          currentWorkspaceId,
        },
        navigation,
      );
      if (res.ok) {
        if (res.degradedToWorkspace) {
          onToast?.(
            t("panel.ownerNavigationWorkspaceFallbackToast", { owner: label }),
          );
        }
        return;
      }
      if (res.reason === "navigation_unavailable") {
        onToast?.(t("panel.ownerNavigationUnavailableToast"));
      } else if (res.reason === "error") {
        onToast?.(
          t("panel.ownerNavigationFailedToast", {
            owner: label,
            error: res.detail ?? "unknown error",
          }),
        );
      }
    },
  );

  return (
    <View style={styles.root}>
      {/* 1. Brief Summary */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <Icon name="Compass" size={14} color={theme.colors.accent} />
          <Text style={styles.sectionTitle}>
            {t("collaboration.briefTitle")}
          </Text>
          {brief ? (
            <View
              style={[
                styles.pill,
                brief.status === "pending"
                  ? styles.pillWarning
                  : brief.status === "confirmed"
                    ? styles.pillSuccess
                    : styles.pillAccent,
              ]}
            >
              <Text
                style={
                  brief.status === "pending"
                    ? styles.pillTextWarning
                    : brief.status === "confirmed"
                      ? styles.pillTextSuccess
                      : styles.pillTextAccent
                }
              >
                {brief.status === "pending"
                  ? t("dashboard.brief.statusPending")
                  : brief.status === "confirmed"
                    ? t("dashboard.brief.statusConfirmed")
                    : t("dashboard.brief.statusAuto")}
              </Text>
            </View>
          ) : null}
        </View>

        {!brief ? (
          <Text style={styles.mutedText}>{t("collaboration.briefEmpty")}</Text>
        ) : (
          <View style={styles.itemCard}>
            <Text style={styles.subLabel}>{t("dashboard.brief.goalLabel")}</Text>
            <Text style={styles.bodyText}>{brief.goal}</Text>

            {brief.acceptance.length > 0 ? (
              <>
                <Text style={styles.subLabel}>
                  {t("dashboard.brief.acceptanceLabel")}
                </Text>
                {brief.acceptance.map((item, idx) => (
                  <Text key={`acc-${idx}`} style={styles.bulletText}>
                    • {item}
                  </Text>
                ))}
              </>
            ) : null}

            {brief.writePaths.length > 0 ? (
              <>
                <Text style={styles.subLabel}>
                  {t("dashboard.brief.writePathsLabel")}
                </Text>
                {brief.writePaths.map((item, idx) => (
                  <Text key={`wp-${idx}`} style={styles.bulletText}>
                    • {item}
                  </Text>
                ))}
              </>
            ) : null}

            {brief.nonGoals.length > 0 ? (
              <>
                <Text style={styles.subLabel}>
                  {t("dashboard.brief.nonGoalsLabel")}
                </Text>
                {brief.nonGoals.map((item, idx) => (
                  <Text key={`ng-${idx}`} style={styles.bulletText}>
                    • {item}
                  </Text>
                ))}
              </>
            ) : null}
          </View>
        )}
      </View>

      {/* 2. Contracts */}
      <View
        style={styles.sectionCard}
        testID="swarm-collaboration-contracts-section"
        onLayout={(event) => {
          contractsSectionOffsetYRef.current = event.nativeEvent.layout.y;
          flushContractCardLayouts();
        }}
      >
        <View style={styles.sectionHeader}>
          <Icon name="FileText" size={14} color={theme.colors.accent} />
          <Text style={styles.sectionTitle}>
            {t("collaboration.contractsTitle", { count: contracts.length })}
          </Text>
        </View>

        {contracts.length === 0 ? (
          <Text style={styles.mutedText}>
            {t("collaboration.contractsEmpty")}
          </Text>
        ) : (
          <View
            style={styles.listGap}
            testID="swarm-collaboration-contracts-list"
            onLayout={(event) => {
              contractsListOffsetYRef.current = event.nativeEvent.layout.y;
              flushContractCardLayouts();
            }}
          >
            {contracts.map((contract) => (
              <ContractCard
                key={`contract-${contract.contractKey}-${contract.version}`}
                contract={contract}
                isFocused={matchesFocusedContract(contract, focusedContract)}
                onCardLayout={handleContractCardLayout}
                {...part}
              />
            ))}
          </View>
        )}
      </View>

      {/* 3. Participants: seats and settlement of collaborative tasks (pool only) */}
      {sharedTasks.length > 0 ? (
        <View
          style={styles.sectionCard}
          testID="swarm-collaboration-participants-section"
        >
          <View style={styles.sectionHeader}>
            <Icon name="Users" size={14} color={theme.colors.accent} />
            <Text style={styles.sectionTitle}>
              {t("board.participantsTitle", {
                count: listBoardCollaborators(board.tasks).length,
              })}
            </Text>
          </View>

          <View style={styles.listGap}>
            {sharedTasks.map((task) => (
              <SharedTaskCard
                key={task.taskId}
                task={task}
                agentDisplayMap={agentDisplayPartsById ?? agentLabelById}
                {...part}
              />
            ))}
          </View>
        </View>
      ) : null}

      {/* 4. File Claims: one row per claim, workspace, and path */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <Icon name="FileCode" size={14} color={theme.colors.accent} />
          <Text style={styles.sectionTitle}>
            {t("collaboration.fileClaimsTitle", { count: fileClaims.length })}
          </Text>
        </View>

        {fileClaims.length === 0 ? (
          <Text style={styles.mutedText}>
            {t("collaboration.fileClaimsEmpty")}
          </Text>
        ) : (
          <View style={styles.listGap}>
            {fileClaims.map((claim) => (
              <FileClaimCard
                key={claim.key}
                claim={claim}
                hasPool={hasPool}
                onOpenOwner={handleOpenClaimOwner}
                {...part}
              />
            ))}
          </View>
        )}
      </View>

      {/* 5. Recent Messages */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <Icon name="MessageSquare" size={14} color={theme.colors.accent} />
          <Text style={styles.sectionTitle}>
            {t("collaboration.messagesTitle", { count: recentMessages.length })}
          </Text>
        </View>

        {recentMessages.length === 0 ? (
          <Text style={styles.mutedText}>
            {t("collaboration.messagesEmpty")}
          </Text>
        ) : (
          <View style={styles.listGap}>
            {recentMessages.map((message) => (
              <CollaborationMessage
                key={message.messageId}
                message={message}
                agentLabelById={agentLabelById}
                agentDisplayPartsById={agentDisplayPartsById}
                {...part}
              />
            ))}
          </View>
        )}
      </View>
    </View>
  );
}, isSameCollaboration);
