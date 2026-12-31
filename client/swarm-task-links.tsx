import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";

type PluginTheme = PluginSurfaceProps["theme"];
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type {
  SwarmPendingReason,
  SwarmTaskParticipantSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import {
  getAccentTextColor,
  getMarkedTextStyle,
  getToneTextColor,
} from "./accent-text.ts";
import en from "./locales/swarm.en.json";
import {
  resolveBoardParticipantDisplay,
  type BoardAgentDisplayMap,
} from "./swarm-board-model.ts";
import { swarmMessages } from "./swarm-translations.ts";
import {
  describeSwarmTaskNote,
  isSwarmTaskOwnerInteractive,
  type SwarmPoolDetailState,
} from "./swarm-dashboard-model.ts";
import {
  isCrossWorkspaceOwner,
  navigateToSwarmAgent,
  normalizeTaskDependencies,
  type NormalizedSwarmDependency,
  type SwarmNavigationCapabilities,
  type SwarmTaskCardModel,
  type SwarmTaskCollaborationModel,
} from "./swarm-task-model.ts";

function useSwarmTranslator() {
  return useTranslation(swarmMessages).t;
}

export type SwarmTranslator = ReturnType<typeof useSwarmTranslator>;

type PoolErrorCode = Exclude<keyof typeof en.pool.error, "unknown">;

function isPoolErrorCode(code: string): code is PoolErrorCode {
  return code !== "unknown" && Object.hasOwn(en.pool.error, code);
}

/** Says why the server refused a worker pool request. */
export function describeSwarmPoolError(
  code: string,
  t: SwarmTranslator,
): string {
  // The server's code for a request that fails validation has no wording of its own.
  const known = code === "INVALID_INPUT" ? "INVALID_REQUEST" : code;
  return isPoolErrorCode(known)
    ? t(`pool.error.${known}`)
    : t("pool.error.unknown", { code });
}

export interface SwarmTaskDependencyBadgesProps {
  readonly task: WorkspaceSwarmTaskSummary;
  readonly boardTaskIds?: ReadonlySet<string>;
  readonly theme: PluginTheme;
  readonly onJumpToTask?: (taskId: string) => void;
  readonly onJumpToContract?: (
    contractKey: string,
    version: number | null,
  ) => void;
  readonly onToast?: (message: string) => void;
}

export function SwarmTaskDependencyBadges({
  task,
  boardTaskIds,
  theme,
  onJumpToTask,
  onJumpToContract,
  onToast,
}: SwarmTaskDependencyBadgesProps) {
  const { t } = useTranslation(swarmMessages);
  const deps = useMemo(
    () => normalizeTaskDependencies(task, boardTaskIds),
    [task, boardTaskIds],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        row: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 5,
        },
        pill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
        },
        pillTask: {
          backgroundColor: `${theme.colors.accent}18`,
          borderColor: `${theme.colors.accent}48`,
        },
        pillTaskMissing: {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          opacity: 0.78,
        },
        pillContract: {
          backgroundColor: `${theme.colors.statusWarning}18`,
          borderColor: `${theme.colors.statusWarning}48`,
        },
        pillExternal: {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
        },
        textTask: {
          color: getAccentTextColor(
            theme.colors,
            [theme.colors.surface0, `${theme.colors.accent}18`],
            [theme.colors.surface2, `${theme.colors.accent}18`],
          ),
          fontSize: 10.5,
          fontWeight: "600",
        },
        textContract: {
          color: theme.colors.statusWarning,
          fontSize: 10.5,
          fontWeight: "600",
        },
        textMuted: {
          color: theme.colors.foregroundMuted,
          fontSize: 10.5,
          fontWeight: "500",
        },
      }),
    [theme],
  );

  if (deps.length === 0) {
    return null;
  }

  const handlePress = (dep: NormalizedSwarmDependency) => {
    if (dep.kind === "task") {
      if (!dep.existsOnBoard) {
        onToast?.(t("panel.dependencyTargetMissing", { taskId: dep.taskId }));
        return;
      }
      if (onJumpToTask) {
        onJumpToTask(dep.taskId);
      } else {
        onToast?.(t("panel.jumpToTaskHint", { taskId: dep.taskId }));
      }
      return;
    }

    if (dep.kind === "contract") {
      if (onJumpToContract) {
        onJumpToContract(dep.contractKey, dep.version);
      } else {
        onToast?.(t("panel.dependencyContractHint", { contract: dep.label }));
      }
      return;
    }

    onToast?.(t("panel.dependencyExternalHint", { label: dep.label }));
  };

  return (
    <View style={styles.row}>
      {deps.map((dep) => {
        const iconName =
          dep.kind === "task"
            ? "CornerDownRight"
            : dep.kind === "contract"
              ? "FileText"
              : "Clock";
        const iconColor =
          dep.kind === "task"
            ? dep.existsOnBoard
              ? theme.colors.accent
              : theme.colors.foregroundMuted
            : dep.kind === "contract"
              ? theme.colors.statusWarning
              : theme.colors.foregroundMuted;
        const pillStyle =
          dep.kind === "task"
            ? dep.existsOnBoard
              ? styles.pillTask
              : styles.pillTaskMissing
            : dep.kind === "contract"
              ? styles.pillContract
              : styles.pillExternal;
        const textStyle =
          dep.kind === "task"
            ? dep.existsOnBoard
              ? styles.textTask
              : styles.textMuted
            : dep.kind === "contract"
              ? styles.textContract
              : styles.textMuted;

        const prefix =
          dep.kind === "task"
            ? t("panel.dependencyTaskPrefix")
            : dep.kind === "contract"
              ? t("panel.dependencyContractPrefix")
              : t("panel.dependencyExternalPrefix");

        const accessibilityLabel =
          dep.kind === "task"
            ? t("panel.jumpToTaskHint", { taskId: dep.taskId })
            : `${prefix}: ${dep.label}`;

        return (
          <Pressable
            key={dep.id}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            onPress={() => handlePress(dep)}
            style={[styles.pill, pillStyle]}
          >
            <Icon name={iconName} size={10} color={iconColor} />
            <Text numberOfLines={1} style={textStyle}>
              {dep.kind === "task" ? dep.label : `${prefix}: ${dep.label}`}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export interface SwarmTaskOwnerLinkProps {
  readonly task: WorkspaceSwarmTaskSummary;
  readonly ownerLabel: string;
  readonly ownerDisambiguator?: string | null;
  readonly currentWorkspaceId: string;
  readonly navigation: SwarmNavigationCapabilities;
  readonly theme: PluginTheme;
  readonly onToast?: (message: string) => void;
}

export function SwarmTaskOwnerLink({
  task,
  ownerLabel,
  ownerDisambiguator,
  currentWorkspaceId,
  navigation,
  theme,
  onToast,
}: SwarmTaskOwnerLinkProps) {
  const { t } = useTranslation(swarmMessages);
  const fullOwnerLabel = ownerDisambiguator
    ? `${ownerLabel} · ${ownerDisambiguator}`
    : ownerLabel;
  const crossWorkspace = isCrossWorkspaceOwner({
    ownerWorkspaceId: task.ownerWorkspaceId,
    fallbackWorkspaceId: task.workspaceId,
    currentWorkspaceId,
  });
  const navigable = isSwarmTaskOwnerInteractive({
    ownerAgentId: task.ownerAgentId,
    ownerNavigable: task.ownerNavigable,
    crossWorkspace,
    hasOpenAgent: typeof navigation.openAgent === "function",
    hasOpenWorkspace: typeof navigation.openWorkspace === "function",
    hasWorkspaceLayoutOpen: typeof navigation.workspaceLayout?.open === "function",
  });

  const styles = useMemo(
    () =>
      StyleSheet.create({
        btn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 3,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: navigable ? `${theme.colors.accent}48` : theme.colors.border,
          backgroundColor: navigable
            ? `${theme.colors.accent}14`
            : theme.colors.surface0,
          opacity: navigable ? 1 : 0.72,
          flexShrink: 1,
          minWidth: 0,
          maxWidth: "100%",
        },
        text: {
          color: navigable
            ? getAccentTextColor(
                theme.colors,
                [theme.colors.surface0, `${theme.colors.accent}14`],
                [theme.colors.surface2, `${theme.colors.accent}14`],
              )
            : theme.colors.foregroundMuted,
          fontSize: 11,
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
        crossTag: {
          color: theme.colors.statusWarning,
          fontSize: 10,
          fontWeight: "600",
          flexShrink: 0,
        },
      }),
    [theme, navigable],
  );

  if (!task.ownerAgentId) {
    return null;
  }

  const handlePress = () => {
    const result = navigateToSwarmAgent(
      {
        agentId: task.ownerAgentId,
        ownerWorkspaceId: task.ownerWorkspaceId,
        ownerNavigable: task.ownerNavigable,
        fallbackWorkspaceId: task.workspaceId,
        currentWorkspaceId,
      },
      navigation,
    );

    if (result.ok) {
      if (result.degradedToWorkspace) {
        onToast?.(
          t("panel.ownerNavigationWorkspaceFallbackToast", {
            owner: fullOwnerLabel,
          }),
        );
      }
      return;
    }

    if (result.reason === "not_navigable") {
      onToast?.(t("panel.ownerNotNavigableToast", { owner: fullOwnerLabel }));
    } else if (result.reason === "navigation_unavailable") {
      onToast?.(t("panel.ownerNavigationUnavailableToast"));
    } else if (result.reason === "error") {
      onToast?.(
        t("panel.ownerNavigationFailedToast", {
          owner: fullOwnerLabel,
          error: result.detail ?? "unknown error",
        }),
      );
    }
  };

  if (!navigable) {
    return (
      <View
        style={styles.btn}
        testID={`swarm-task-owner-static-${task.taskId}`}
      >
        <Icon
          name={crossWorkspace ? "GitBranch" : "User"}
          size={11}
          color={theme.colors.foregroundMuted}
        />
        <Text numberOfLines={1} ellipsizeMode="tail" style={styles.text}>
          {ownerLabel}
        </Text>
        {ownerDisambiguator ? (
          <Text numberOfLines={1} style={styles.disambiguatorTag}>
            {ownerDisambiguator}
          </Text>
        ) : null}
        {crossWorkspace ? (
          <Text numberOfLines={1} style={styles.crossTag}>
            {t("panel.ownerExternalWorkspaceBadge")}
          </Text>
        ) : null}
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("panel.jumpToOwnerHint", { owner: fullOwnerLabel })}
      onPress={handlePress}
      style={styles.btn}
    >
      <Icon
        name={crossWorkspace ? "GitBranch" : "ExternalLink"}
        size={11}
        color={theme.colors.accent}
      />
      <Text numberOfLines={1} ellipsizeMode="tail" style={styles.text}>
        {ownerLabel}
      </Text>
      {ownerDisambiguator ? (
        <Text numberOfLines={1} style={styles.disambiguatorTag}>
          {ownerDisambiguator}
        </Text>
      ) : null}
      {crossWorkspace ? (
        <Text numberOfLines={1} style={styles.crossTag}>
          {t("panel.ownerExternalWorkspaceBadge")}
        </Text>
      ) : null}
    </Pressable>
  );
}

export interface SwarmTaskMetaBadgesProps {
  readonly task: WorkspaceSwarmTaskSummary;
  readonly theme: PluginTheme;
}

export function SwarmTaskMetaBadges({ task, theme }: SwarmTaskMetaBadgesProps) {
  const { t } = useTranslation(swarmMessages);

  const claimCount =
    typeof task.claimCount === "number" && task.claimCount > 0
      ? Math.trunc(task.claimCount)
      : 0;
  const hasReview = Boolean(task.reviewSummary);
  const needsContractReview = task.needsContractReview === true;
  const blockerSummary =
    typeof task.blockerSummary === "string" && task.blockerSummary.trim()
      ? task.blockerSummary.trim()
      : null;

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          gap: 4,
        },
        badgeRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 5,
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
        pillClaim: {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
        },
        pillWarning: {
          backgroundColor: `${theme.colors.statusWarning}18`,
          borderColor: `${theme.colors.statusWarning}48`,
        },
        pillDanger: {
          backgroundColor: `${theme.colors.statusDanger}18`,
          borderColor: `${theme.colors.statusDanger}48`,
        },
        textMuted: {
          color: theme.colors.foregroundMuted,
          fontSize: 10.5,
          fontWeight: "600",
        },
        textWarning: {
          color: theme.colors.statusWarning,
          fontSize: 10.5,
          fontWeight: "600",
        },
        textDanger: {
          color: theme.colors.statusDanger,
          fontSize: 10.5,
          fontWeight: "600",
        },
        feedbackBox: {
          paddingHorizontal: 8,
          paddingVertical: 6,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: `${theme.colors.statusWarning}44`,
          backgroundColor: `${theme.colors.statusWarning}10`,
        },
        feedbackText: {
          color: theme.colors.foreground,
          fontSize: 11,
          lineHeight: 15,
        },
        blockerText: {
          color: theme.colors.statusDanger,
          fontSize: 11,
          lineHeight: 15,
        },
      }),
    [theme],
  );

  if (
    claimCount === 0 &&
    !hasReview &&
    !needsContractReview &&
    !blockerSummary
  ) {
    return null;
  }

  return (
    <View style={styles.container}>
      {claimCount > 0 || needsContractReview || hasReview ? (
        <View style={styles.badgeRow}>
          {claimCount > 0 ? (
            <View style={[styles.pill, styles.pillClaim]}>
              <Icon
                name="FileCode"
                size={10}
                color={theme.colors.foregroundMuted}
              />
              <Text style={styles.textMuted}>
                {t("panel.fileClaimsCountBadge", { count: claimCount })}
              </Text>
            </View>
          ) : null}

          {needsContractReview ? (
            <View style={[styles.pill, styles.pillWarning]}>
              <Icon
                name="AlertTriangle"
                size={10}
                color={theme.colors.statusWarning}
              />
              <Text style={styles.textWarning}>
                {t("panel.contractReviewNeededBadge")}
              </Text>
            </View>
          ) : null}

          {task.reviewSummary ? (
            <View style={[styles.pill, styles.pillDanger]}>
              <Icon
                name="RotateCcw"
                size={10}
                color={theme.colors.statusDanger}
              />
              <Text style={styles.textDanger}>
                {t("panel.reviewReturnedBadge", {
                  attempt: task.reviewSummary.attempt,
                })}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {task.reviewSummary ? (
        <View style={styles.feedbackBox}>
          <Text style={styles.feedbackText}>
            {t("panel.reviewReturnedBy", {
              reviewer:
                task.reviewSummary.reviewedBy || task.reviewSummary.returnedBy,
              feedback: task.reviewSummary.feedback,
            })}
          </Text>
        </View>
      ) : null}

      {blockerSummary ? (
        <Text style={styles.blockerText}>
          {t("panel.blockerSummaryPrefix", {
            summary: describeSwarmTaskNote(blockerSummary, t),
          })}
        </Text>
      ) : null}
    </View>
  );
}

type ParticipantStatus = SwarmTaskParticipantSummary["status"];

/** P9 is the most urgent priority and P0 the least. */
function getPriorityColor(
  priority: number,
  colors: PluginTheme["colors"],
): string {
  if (priority >= 8) return colors.statusDanger;
  if (priority >= 6) return colors.statusWarning;
  if (priority >= 3) return colors.accent;
  return colors.foregroundMuted;
}

/** Warning marks the reasons that wait for the user, not for other tasks. */
function getPendingReasonColor(
  reason: SwarmPendingReason,
  colors: PluginTheme["colors"],
): string {
  switch (reason) {
    case "ready":
      return colors.statusSuccess;
    case "waiting_role_capacity":
    case "waiting_approval":
      return colors.statusWarning;
    case "waiting_dependency":
    case "waiting_resource":
      return colors.foregroundMuted;
  }
}

function getParticipantStatusColor(
  status: ParticipantStatus,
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

type PoolTaskStyles = ReturnType<typeof createPoolTaskStyles>;

function createPoolTaskStyles({ colors }: PluginTheme) {
  return StyleSheet.create({
    block: {
      gap: 6,
    },
    row: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      gap: 6,
    },
    pill: {
      paddingHorizontal: 7,
      paddingVertical: 3,
      borderRadius: 999,
      borderWidth: 1,
    },
    pillText: {
      fontSize: 10.5,
      fontWeight: "600",
    },
    avatar: {
      width: 24,
      height: 24,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
    },
    avatarLink: {
      borderColor: `${colors.accent}48`,
    },
    statusDot: {
      position: "absolute",
      right: -2,
      bottom: -2,
      width: 8,
      height: 8,
      borderRadius: 4,
      borderWidth: 1.5,
      borderColor: colors.surface0,
    },
    btn: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 7,
      paddingVertical: 3,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
    },
    btnText: {
      color: colors.foreground,
      fontSize: 11,
      fontWeight: "600",
    },
    detail: {
      gap: 8,
      paddingTop: 8,
      borderTopWidth: 1,
      borderTopColor: colors.border,
    },
    entry: {
      gap: 3,
    },
    entryName: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      flexShrink: 1,
      minWidth: 0,
    },
    entryNameText: {
      color: colors.foreground,
      fontSize: 11.5,
      fontWeight: "600",
      flexShrink: 1,
      minWidth: 0,
    },
    entryNameLink: getMarkedTextStyle(colors, "underline", [colors.surface0]),
    entryDisambiguator: {
      color: colors.foregroundMuted,
      fontSize: 10,
      fontWeight: "600",
      flexShrink: 0,
    },
    entrySummary: {
      color: colors.foreground,
      fontSize: 11,
      lineHeight: 15,
    },
    subheading: {
      color: colors.foreground,
      fontSize: 11,
      fontWeight: "700",
    },
    mutedText: {
      color: colors.foregroundMuted,
      fontSize: 11,
      lineHeight: 15,
    },
    errorText: {
      color: colors.statusDanger,
      fontSize: 11,
      lineHeight: 15,
      flexShrink: 1,
    },
  });
}

interface TonePillProps {
  readonly testID: string;
  readonly label: string;
  readonly color: string;
  readonly theme: PluginTheme;
  readonly styles: PoolTaskStyles;
  readonly accessibilityLabel?: string;
  readonly accessibilityHint?: string;
}

function TonePill({
  testID,
  label,
  color,
  theme: { colors },
  styles,
  accessibilityLabel,
  accessibilityHint,
}: TonePillProps) {
  const tint = `${color}18`;
  return (
    <View
      testID={testID}
      style={[
        styles.pill,
        color === colors.foregroundMuted
          ? { borderColor: colors.border, backgroundColor: colors.surface0 }
          : { borderColor: `${color}48`, backgroundColor: tint },
      ]}
    >
      <Text
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        style={[
          styles.pillText,
          { color: getToneTextColor(colors, color, [colors.surface0, tint]) },
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

export interface SwarmTaskPoolBadgesProps {
  readonly taskId: string;
  readonly card: Pick<SwarmTaskCardModel, "pendingReason" | "priorityBadge">;
  readonly theme: PluginTheme;
}

/** Why a pending task is waiting, and how urgent it is. */
export function SwarmTaskPoolBadges({
  taskId,
  card: { pendingReason, priorityBadge },
  theme,
}: SwarmTaskPoolBadgesProps) {
  const t = useSwarmTranslator();
  const styles = useMemo(() => createPoolTaskStyles(theme), [theme]);

  return (
    <>
      {pendingReason ? (
        <TonePill
          testID={`swarm-task-pending-reason-${taskId}`}
          label={t(`pool.pendingReason.${pendingReason}`)}
          color={getPendingReasonColor(pendingReason, theme.colors)}
          accessibilityHint={t(`pool.pendingReasonHint.${pendingReason}`)}
          theme={theme}
          styles={styles}
        />
      ) : null}
      {priorityBadge ? (
        <TonePill
          testID={`swarm-task-priority-${taskId}`}
          label={priorityBadge.label}
          color={getPriorityColor(priorityBadge.value, theme.colors)}
          accessibilityLabel={t("overview.priorityBadge", {
            priority: priorityBadge.value,
          })}
          theme={theme}
          styles={styles}
        />
      ) : null}
    </>
  );
}

interface ParticipantPartProps {
  readonly agentDisplayMap: BoardAgentDisplayMap;
  readonly theme: PluginTheme;
  readonly styles: PoolTaskStyles;
  readonly t: SwarmTranslator;
  readonly canNavigateAgent: (agentId: string) => boolean;
  readonly onOpenAgent: (agentId: string, workspaceId: string | null) => void;
}

interface ParticipantAvatarProps extends ParticipantPartProps {
  readonly participant: SwarmTaskParticipantSummary;
}

function ParticipantAvatar({
  participant: { claimId, agentId, roleId, workspaceId, status },
  agentDisplayMap,
  theme,
  styles,
  t,
  canNavigateAgent,
  onOpenAgent,
}: ParticipantAvatarProps) {
  const member = resolveBoardParticipantDisplay(
    agentId,
    roleId,
    agentDisplayMap,
  );
  const testID = `swarm-task-participant-${claimId}`;
  const label = `${member.fullLabel} · ${t(`pool.participantStatus.${status}`)}`;
  const face = (
    <>
      <Icon name={member.iconName} size={12} color={theme.colors.foreground} />
      <View
        style={[
          styles.statusDot,
          { backgroundColor: getParticipantStatusColor(status, theme.colors) },
        ]}
      />
    </>
  );

  if (!canNavigateAgent(agentId)) {
    return (
      <View
        testID={testID}
        accessible
        accessibilityLabel={label}
        style={styles.avatar}
      >
        {face}
      </View>
    );
  }
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={t("graph.detailOpenSessionAction")}
      hitSlop={3}
      onPress={() => onOpenAgent(agentId, workspaceId ?? null)}
      style={[styles.avatar, styles.avatarLink]}
    >
      {face}
    </Pressable>
  );
}

interface ParticipationEntryProps extends ParticipantPartProps {
  readonly testID: string;
  readonly agentId: string;
  readonly roleId?: string;
  readonly workspaceId?: string;
  readonly status: ParticipantStatus;
  /** The attempt the work was for, unless it is the current one. */
  readonly earlierAttempt?: number;
  readonly summary?: string;
}

function ParticipationEntry({
  testID,
  agentId,
  roleId,
  workspaceId,
  status,
  earlierAttempt,
  summary,
  agentDisplayMap,
  theme,
  styles,
  t,
  canNavigateAgent,
  onOpenAgent,
}: ParticipationEntryProps) {
  const member = resolveBoardParticipantDisplay(
    agentId,
    roleId,
    agentDisplayMap,
  );
  const navigable = canNavigateAgent(agentId);
  const name = (
    <>
      <Icon
        name={member.iconName}
        size={12}
        color={navigable ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        style={[styles.entryNameText, navigable ? styles.entryNameLink : null]}
      >
        {member.label}
      </Text>
      {member.disambiguator ? (
        <Text numberOfLines={1} style={styles.entryDisambiguator}>
          {member.disambiguator}
        </Text>
      ) : null}
    </>
  );

  return (
    <View testID={testID} style={styles.entry}>
      <View style={styles.row}>
        {navigable ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={member.fullLabel}
            accessibilityHint={t("graph.detailOpenSessionAction")}
            onPress={() => onOpenAgent(agentId, workspaceId ?? null)}
            style={styles.entryName}
          >
            {name}
          </Pressable>
        ) : (
          <View style={styles.entryName}>{name}</View>
        )}
        <TonePill
          testID={`${testID}-status`}
          label={t(`pool.participantStatus.${status}`)}
          color={getParticipantStatusColor(status, theme.colors)}
          theme={theme}
          styles={styles}
        />
        {earlierAttempt !== undefined ? (
          <TonePill
            testID={`${testID}-attempt`}
            label={t("dashboard.taskAttemptBadge", { attempt: earlierAttempt })}
            color={theme.colors.foregroundMuted}
            theme={theme}
            styles={styles}
          />
        ) : null}
      </View>
      {/* Without a reason, the server repeats the status, which is there already. */}
      {summary && summary !== status ? (
        <Text style={styles.entrySummary}>
          {describeSwarmTaskNote(summary, t)}
        </Text>
      ) : null}
    </View>
  );
}

interface ParticipationDetailProps extends ParticipantPartProps {
  readonly task: WorkspaceSwarmTaskSummary;
  /** Participants the board already knows, shown until the details arrive. */
  readonly participants: readonly SwarmTaskParticipantSummary[];
  readonly state: Exclude<SwarmPoolDetailState, { readonly status: "idle" }>;
  readonly onRetry: () => void;
}

/** What each participant delivered, in every attempt, plus results that came too late. */
function ParticipationDetail({
  task,
  participants,
  state,
  onRetry,
  ...part
}: ParticipationDetailProps) {
  const { styles, t } = part;
  const { detail } = state;
  const entries: readonly (SwarmTaskParticipantSummary & {
    readonly taskAttempt?: number;
  })[] = detail
    ? [...detail.participants, ...detail.participations]
    : participants;
  const lateProposals = detail?.lateProposals ?? [];
  const currentAttempt = task.attempt ?? 1;
  const toEarlierAttempt = (attempt: number | undefined) =>
    attempt !== undefined && attempt < currentAttempt ? attempt : undefined;

  return (
    <View
      testID={`swarm-task-participation-detail-${task.taskId}`}
      style={styles.detail}
    >
      {entries.map((entry) => (
        <ParticipationEntry
          key={entry.claimId}
          testID={`swarm-task-participation-${entry.claimId}`}
          agentId={entry.agentId}
          roleId={entry.roleId}
          workspaceId={entry.workspaceId}
          status={entry.status}
          earlierAttempt={toEarlierAttempt(entry.taskAttempt)}
          summary={entry.summary}
          {...part}
        />
      ))}
      {entries.length === 0 && state.status === "ready" ? (
        <Text style={styles.mutedText}>{t("board.openSeat")}</Text>
      ) : null}
      {state.status === "loading" && !detail ? (
        <Text style={styles.mutedText}>{t("events.loadingOlderAction")}</Text>
      ) : null}

      {lateProposals.length > 0 ? (
        <View
          testID={`swarm-task-late-results-${task.taskId}`}
          style={styles.block}
        >
          <Text style={styles.subheading}>
            {t("board.settle.lateTitle", { count: lateProposals.length })}
          </Text>
          <Text style={styles.mutedText}>{t("board.settle.lateHint")}</Text>
          {lateProposals.map((proposal) => (
            <ParticipationEntry
              key={`late-${proposal.authorAgentId}-${proposal.revision}`}
              testID={`swarm-task-late-result-${proposal.revision}`}
              agentId={proposal.authorAgentId}
              roleId={
                entries.find(
                  ({ agentId }) => agentId === proposal.authorAgentId,
                )?.roleId
              }
              status={proposal.status === "done" ? "submitted" : "failed"}
              earlierAttempt={toEarlierAttempt(proposal.attempt)}
              summary={proposal.summary}
              {...part}
            />
          ))}
        </View>
      ) : null}

      {state.status === "error" ? (
        <View
          testID={`swarm-task-participation-error-${task.taskId}`}
          accessibilityRole="alert"
          style={styles.row}
        >
          <Text style={styles.errorText}>
            {state.code !== null
              ? describeSwarmPoolError(state.code, t)
              : t("pool.requestFailed", {
                  error: state.error ?? "unknown error",
                })}
          </Text>
          <Pressable
            testID={`swarm-task-participation-retry-${task.taskId}`}
            accessibilityRole="button"
            onPress={onRetry}
            style={styles.btn}
          >
            <Text style={styles.btnText}>{t("dashboard.retryAction")}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

export interface SwarmTaskParticipantsProps
  extends Omit<ParticipantPartProps, "styles" | "t"> {
  readonly task: WorkspaceSwarmTaskSummary;
  readonly collaboration: SwarmTaskCollaborationModel;
  /** The details are open while this state is about `task`. */
  readonly poolDetail: SwarmPoolDetailState;
  readonly onLoadDetail: (taskId: string) => void;
  readonly onCloseDetail: () => void;
}

/** Who works on a collaborative task and how close it is to settling. */
export function SwarmTaskParticipants({
  task,
  collaboration,
  poolDetail,
  onLoadDetail,
  onCloseDetail,
  ...shared
}: SwarmTaskParticipantsProps) {
  const t = useSwarmTranslator();
  const { theme } = shared;
  const styles = useMemo(() => createPoolTaskStyles(theme), [theme]);
  const part: ParticipantPartProps = { ...shared, styles, t };
  const { taskId, status } = task;
  const {
    participants,
    visibleParticipants,
    overflowCount,
    participantCount,
    submittedCount,
    maxParticipants,
    settlement,
    quorumTarget,
  } = collaboration;
  const seatCount = maxParticipants ?? participantCount;
  const quorum = quorumTarget ?? seatCount;
  const quorumReached =
    settlement !== "all" &&
    submittedCount >= quorum &&
    status !== "done" &&
    status !== "failed";
  const openDetail =
    poolDetail.status !== "idle" && poolDetail.taskId === taskId
      ? poolDetail
      : null;

  return (
    <View testID={`swarm-task-participants-${taskId}`} style={styles.block}>
      <View style={styles.row}>
        {visibleParticipants.map((participant) => (
          <ParticipantAvatar
            key={participant.claimId}
            participant={participant}
            {...part}
          />
        ))}
        {overflowCount > 0 ? (
          <Text
            testID={`swarm-task-participants-overflow-${taskId}`}
            style={styles.mutedText}
          >
            {t("board.recipientsOverflowBadge", { count: overflowCount })}
          </Text>
        ) : null}
        <Pressable
          testID={`swarm-task-participants-toggle-${taskId}`}
          accessibilityRole="button"
          accessibilityState={{ expanded: openDetail !== null }}
          onPress={() => {
            if (openDetail) onCloseDetail();
            else onLoadDetail(taskId);
          }}
          style={styles.btn}
        >
          <Text style={styles.btnText}>
            {maxParticipants === null
              ? t("board.participantsTitle", { count: participantCount })
              : t("overview.participantCount", {
                  count: participantCount,
                  max: maxParticipants,
                })}
          </Text>
          <Icon
            name={openDetail ? "ChevronDown" : "ChevronRight"}
            size={12}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>
      </View>

      <View style={styles.row}>
        <TonePill
          testID={`swarm-task-participants-progress-${taskId}`}
          label={
            settlement === "all"
              ? t("overview.submittedProgress", {
                  submitted: submittedCount,
                  total: seatCount,
                })
              : t("overview.quorumProgress", {
                  submitted: submittedCount,
                  quorum,
                })
          }
          color={theme.colors.foregroundMuted}
          accessibilityLabel={t("overview.progressA11y", {
            submitted: submittedCount,
            total: seatCount,
            quorum,
          })}
          theme={theme}
          styles={styles}
        />
        {settlement === "quorum" ? null : (
          <TonePill
            testID={`swarm-task-participants-settlement-${taskId}`}
            label={t(`pool.settlement.${settlement}`)}
            color={theme.colors.foregroundMuted}
            theme={theme}
            styles={styles}
          />
        )}
        {quorumReached ? (
          <TonePill
            testID={`swarm-task-participants-quorum-${taskId}`}
            label={t("overview.quorumReached")}
            color={theme.colors.accent}
            theme={theme}
            styles={styles}
          />
        ) : null}
      </View>

      {openDetail ? (
        <ParticipationDetail
          task={task}
          participants={participants}
          state={openDetail}
          onRetry={() => onLoadDetail(taskId)}
          {...part}
        />
      ) : null}
    </View>
  );
}
