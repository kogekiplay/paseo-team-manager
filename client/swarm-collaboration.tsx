import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";

type PluginTheme = PluginSurfaceProps["theme"];
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useRef } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type {
  SwarmDashboardProjectionV1,
  SwarmPoolProjection,
  SwarmTaskParticipantSummary,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmContractSummary,
  WorkspaceSwarmFileClaimSummary,
} from "../shared/contracts.ts";
import {
  buildBoardFileOccupancy,
  listBoardCollaborators,
  resolveBoardParticipantDisplay,
} from "./swarm-board-model.ts";
import {
  formatSwarmCollaborationMessageRoute,
  formatSwarmMessageRouteText,
  matchesFocusedContract,
  resolveSwarmFileClaimOwnerNavigation,
  SWARM_COLLAB_MESSAGE_KIND_LABEL_KEYS,
  type FocusedContractTarget,
  type SwarmAgentDisplayParts,
  type SwarmFileClaimOwnerNavigation,
} from "./swarm-dashboard-model.ts";
import { swarmMessages } from "./swarm-translations.ts";
import {
  buildSwarmTaskCardModel,
  navigateToSwarmAgent,
  type SwarmNavigationCapabilities,
} from "./swarm-task-model.ts";

export interface SwarmCollaborationViewProps {
  readonly board: WorkspaceSwarmBoardSummary;
  /**
   * The run's worker pool, from the activity store's snapshot. Adds the seats and
   * settlement of collaborative tasks. Without it, the view stays as in v0.21.
   */
  readonly pool?: SwarmPoolProjection | null;
  readonly currentWorkspaceId: string;
  readonly agentLabelById: ReadonlyMap<string, string>;
  readonly agentDisplayPartsById?: ReadonlyMap<string, SwarmAgentDisplayParts>;
  readonly dashboard?: SwarmDashboardProjectionV1 | null;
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

export function SwarmCollaborationView({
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
  const fileOccupancy = useMemo(
    () => buildBoardFileOccupancy(board.fileClaims),
    [board.fileClaims],
  );
  const recentMessages = board.recentMessages ?? [];
  const brief = board.brief ?? null;

  const hasPool = pool != null;
  const collaborativeTasks = useMemo(() => {
    if (!hasPool) return [];
    return board.tasks
      .flatMap((task) => {
        const { collaboration, group } = buildSwarmTaskCardModel(task);
        return collaboration
          ? [{ task, collaboration, finished: group === "done" }]
          : [];
      })
      .sort((a, b) => Number(a.finished) - Number(b.finished));
  }, [board.tasks, hasPool]);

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

  const styles = useMemo(
    () =>
      StyleSheet.create({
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
          backgroundColor: `${theme.colors.accent}18`,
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
          color: theme.colors.accent,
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
          backgroundColor: `${theme.colors.accent}14`,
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
      }),
    [theme],
  );

  const handleOpenClaimOwner = (
    claim: WorkspaceSwarmFileClaimSummary,
    claimNav: SwarmFileClaimOwnerNavigation,
  ) => {
    if (!claimNav.navigable || !claimNav.workspaceId) {
      return;
    }
    const label = agentLabelById.get(claim.ownerAgentId) ?? claim.ownerAgentId;
    const res = navigateToSwarmAgent(
      {
        agentId: claim.ownerAgentId,
        ownerWorkspaceId: claimNav.workspaceId,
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
  };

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
            {contracts.map((contract) => {
              const isFocused = matchesFocusedContract(
                contract,
                focusedContract,
              );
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
                  key={`contract-${contract.contractKey}-${contract.version}`}
                  testID={`swarm-contract-card-${contract.contractKey}-v${contract.version}`}
                  onLayout={(event) => {
                    const cardY = event.nativeEvent.layout.y;
                    contractCardYByKeyRef.current.set(
                      `${contract.contractKey}\0${contract.version}`,
                      {
                        contractKey: contract.contractKey,
                        version: contract.version,
                        y: cardY,
                      },
                    );
                    reportContractCardLayout(
                      contract.contractKey,
                      contract.version,
                      cardY,
                    );
                  }}
                  style={[
                    styles.itemCard,
                    isFocused ? styles.itemCardFocused : null,
                  ]}
                >
                  <View style={styles.itemHeader}>
                    <View style={styles.titleRow}>
                      <Text style={styles.itemTitle}>
                        {contract.contractKey}
                      </Text>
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
                        <Icon
                          name="CornerDownRight"
                          size={10}
                          color={theme.colors.accent}
                        />
                        <Text style={styles.pillTextAccent}>
                          {t("collaboration.contractTaskLink", {
                            taskId: contract.taskId,
                          })}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>

                  {contract.summary ? (
                    <Text style={styles.bodyText}>{contract.summary}</Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        )}
      </View>

      {/* 3. Participants: seats and settlement of collaborative tasks (pool only) */}
      {collaborativeTasks.length > 0 ? (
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
            {collaborativeTasks.map(({ task, collaboration, finished }) => {
              const {
                participants,
                participantCount,
                submittedCount,
                maxParticipants,
                settlement,
                quorumTarget,
              } = collaboration;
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
                  key={task.taskId}
                  style={styles.itemCard}
                  testID={`swarm-collaboration-task-${task.taskId}`}
                >
                  <View style={styles.itemHeader}>
                    <Text
                      numberOfLines={2}
                      ellipsizeMode="tail"
                      style={styles.itemTitle}
                    >
                      {task.title}
                    </Text>
                    {onJumpToTask ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => onJumpToTask(task.taskId)}
                        style={styles.linkPill}
                      >
                        <Icon
                          name="CornerDownRight"
                          size={10}
                          color={theme.colors.accent}
                        />
                        <Text style={styles.pillTextAccent}>
                          {t("collaboration.contractTaskLink", {
                            taskId: task.taskId,
                          })}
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
                            { color: outcome.color },
                          ]}
                        >
                          {outcome.label}
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  {finished
                    ? null
                    : seats.map((seat) => {
                        const member = resolveBoardParticipantDisplay(
                          seat.agentId,
                          seat.roleId,
                          agentDisplayPartsById ?? agentLabelById,
                        );
                        const statusColor = getSeatStatusColor(
                          seat.status,
                          theme.colors,
                        );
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
                              <Text
                                numberOfLines={1}
                                style={styles.disambiguatorTag}
                              >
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
                                  { color: statusColor },
                                ]}
                              >
                                {t(`pool.participantStatus.${seat.status}`)}
                              </Text>
                            </View>
                          </View>
                        );
                      })}

                  {!finished && seatCount > participantCount ? (
                    <View
                      style={styles.titleRow}
                      testID={`swarm-collaboration-open-seats-${task.taskId}`}
                    >
                      {Array.from(
                        { length: seatCount - participantCount },
                        (_, index) => (
                          <View
                            key={`open-${index}`}
                            style={[styles.pill, styles.pillMuted]}
                          >
                            <Text style={styles.pillTextMuted}>
                              {t("board.openSeat")}
                            </Text>
                          </View>
                        ),
                      )}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* 4. File Claims: one row per claim, workspace, and path */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <Icon name="FileCode" size={14} color={theme.colors.accent} />
          <Text style={styles.sectionTitle}>
            {t("collaboration.fileClaimsTitle", {
              count: fileOccupancy.length,
            })}
          </Text>
        </View>

        {fileOccupancy.length === 0 ? (
          <Text style={styles.mutedText}>
            {t("collaboration.fileClaimsEmpty")}
          </Text>
        ) : (
          <View style={styles.listGap}>
            {fileOccupancy.map((claim) => {
              const ownerName =
                agentLabelById.get(claim.ownerAgentId) ?? claim.ownerAgentId;
              return (
                <View key={claim.key} style={styles.itemCard}>
                  <View style={styles.itemHeader}>
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="middle"
                      style={styles.itemTitle}
                    >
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
                    {(() => {
                      const ownerParts = agentDisplayPartsById?.get(
                        claim.ownerAgentId,
                      );
                      const ownerDisplayName = ownerParts?.label ?? ownerName;
                      const ownerDisambiguator =
                        ownerParts?.disambiguator ?? null;
                      const claimNav = resolveSwarmFileClaimOwnerNavigation({
                        ownerAgentId: claim.ownerAgentId,
                        claimWorkspaceId: claim.workspaceId,
                        currentWorkspaceId,
                        directoryRevoked,
                        dashboard,
                        isLegacyServer,
                        hasOpenAgent: typeof navigation.openAgent === "function",
                        hasOpenWorkspace:
                          typeof navigation.openWorkspace === "function",
                        hasWorkspaceLayoutOpen:
                          typeof navigation.workspaceLayout?.open ===
                          "function",
                      });
                      const ownerBadgeLabel = t(
                        "collaboration.claimOwnerLabel",
                        {
                          role: claim.ownerRoleId,
                          agent: ownerDisplayName,
                        },
                      );
                      if (!claimNav.navigable) {
                        return (
                          <View
                            style={[styles.pill, styles.pillMuted]}
                            testID={`swarm-claim-owner-static-${claim.taskId}-${claim.path}`}
                          >
                            <Icon
                              name={claimNav.crossWorkspace ? "GitBranch" : "User"}
                              size={10}
                              color={theme.colors.foregroundMuted}
                            />
                            <Text
                              numberOfLines={1}
                              ellipsizeMode="tail"
                              style={[
                                styles.pillTextMuted,
                                styles.truncatableText,
                              ]}
                            >
                              {ownerBadgeLabel}
                            </Text>
                            {ownerDisambiguator ? (
                              <Text
                                numberOfLines={1}
                                style={styles.disambiguatorTag}
                              >
                                {ownerDisambiguator}
                              </Text>
                            ) : null}
                          </View>
                        );
                      }
                      return (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => handleOpenClaimOwner(claim, claimNav)}
                          style={styles.linkPill}
                          testID={`swarm-claim-owner-link-${claim.taskId}-${claim.path}`}
                        >
                          <Icon
                            name={
                              claimNav.crossWorkspace
                                ? "GitBranch"
                                : "ExternalLink"
                            }
                            size={10}
                            color={theme.colors.accent}
                          />
                          <Text
                            numberOfLines={1}
                            ellipsizeMode="tail"
                            style={[
                              styles.pillTextAccent,
                              styles.truncatableText,
                            ]}
                          >
                            {ownerBadgeLabel}
                          </Text>
                          {ownerDisambiguator ? (
                            <Text
                              numberOfLines={1}
                              style={styles.disambiguatorTag}
                            >
                              {ownerDisambiguator}
                            </Text>
                          ) : null}
                        </Pressable>
                      );
                    })()}

                    {onJumpToTask ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => onJumpToTask(claim.taskId)}
                        style={styles.linkPill}
                      >
                        <Icon
                          name="CornerDownRight"
                          size={10}
                          color={theme.colors.accent}
                        />
                        <Text style={styles.pillTextAccent}>
                          {t("collaboration.contractTaskLink", {
                            taskId: claim.taskId,
                          })}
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
            })}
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
            {recentMessages.map((msg) => {
              const route = formatSwarmCollaborationMessageRoute(
                msg,
                agentLabelById,
              );
              const routeText = formatSwarmMessageRouteText(route, {
                toTaskTarget: (taskId) =>
                  t("collaboration.messageToTaskTarget", { taskId }),
                broadcast: t("collaboration.messageBroadcast"),
              });
              const timeStr = formatShortTime(msg.createdAtMs);
              const kindPillStyle = route.isBlocker
                ? styles.pillDanger
                : msg.kind === "evidence"
                  ? styles.pillSuccess
                  : msg.kind === "mention"
                    ? styles.pillWarning
                    : msg.kind === "finding"
                      ? styles.pillMuted
                      : styles.pillAccent;
              const kindTextStyle = route.isBlocker
                ? styles.pillTextDanger
                : msg.kind === "evidence"
                  ? styles.pillTextSuccess
                  : msg.kind === "mention"
                    ? styles.pillTextWarning
                    : msg.kind === "finding"
                      ? styles.pillTextMuted
                      : styles.pillTextAccent;
              const showDirectedTaskPill = Boolean(route.directedTaskId);
              const showSourceTaskPill = Boolean(
                route.sourceTaskId &&
                  route.sourceTaskId !== route.directedTaskId,
              );

              return (
                <View key={msg.messageId} style={styles.itemCard}>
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
                          {t(SWARM_COLLAB_MESSAGE_KIND_LABEL_KEYS[msg.kind])}
                        </Text>
                      </View>
                      {(() => {
                        const fromParts = msg.fromAgentId
                          ? agentDisplayPartsById?.get(msg.fromAgentId)
                          : undefined;
                        const toParts = msg.toAgentId
                          ? agentDisplayPartsById?.get(msg.toAgentId)
                          : undefined;
                        if (
                          fromParts?.disambiguator ||
                          toParts?.disambiguator
                        ) {
                          const targetLabel = route.toDirectLabel
                            ? (toParts?.label ?? route.toDirectLabel)
                            : route.directedTaskId
                              ? t("collaboration.messageToTaskTarget", {
                                  taskId: route.directedTaskId,
                                })
                              : t("collaboration.messageBroadcast");
                          return (
                            <View style={styles.routeInlineRow}>
                              <Text
                                numberOfLines={1}
                                ellipsizeMode="tail"
                                style={[
                                  styles.mutedText,
                                  styles.truncatableText,
                                ]}
                              >
                                {fromParts?.label ?? route.fromLabel}
                              </Text>
                              {fromParts?.disambiguator ? (
                                <Text
                                  numberOfLines={1}
                                  style={styles.disambiguatorTag}
                                >
                                  {fromParts.disambiguator}
                                </Text>
                              ) : null}
                              <Text style={styles.mutedText}>→</Text>
                              <Text
                                numberOfLines={1}
                                ellipsizeMode="tail"
                                style={[
                                  styles.mutedText,
                                  styles.truncatableText,
                                ]}
                              >
                                {targetLabel}
                              </Text>
                              {toParts?.disambiguator ? (
                                <Text
                                  numberOfLines={1}
                                  style={styles.disambiguatorTag}
                                >
                                  {toParts.disambiguator}
                                </Text>
                              ) : null}
                            </View>
                          );
                        }
                        return (
                          <Text
                            numberOfLines={2}
                            ellipsizeMode="tail"
                            style={[styles.mutedText, styles.truncatableText]}
                          >
                            {routeText}
                          </Text>
                        );
                      })()}
                    </View>
                    {timeStr ? (
                      <Text style={styles.mutedText}>{timeStr}</Text>
                    ) : null}
                  </View>

                  <Text style={styles.bodyText}>{msg.body}</Text>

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
                      {showSourceTaskPill &&
                      route.sourceTaskId &&
                      onJumpToTask ? (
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
            })}
          </View>
        )}
      </View>
    </View>
  );
}
