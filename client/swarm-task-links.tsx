import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";

type PluginTheme = PluginSurfaceProps["theme"];
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { WorkspaceSwarmTaskSummary } from "../shared/contracts.ts";
import { swarmMessages } from "./swarm-translations.ts";
import { isSwarmTaskOwnerInteractive } from "./swarm-dashboard-model.ts";
import {
  isCrossWorkspaceOwner,
  navigateToSwarmAgent,
  normalizeTaskDependencies,
  type NormalizedSwarmDependency,
  type SwarmNavigationCapabilities,
} from "./swarm-task-model.ts";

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
          color: theme.colors.accent,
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
          color: navigable ? theme.colors.accent : theme.colors.foregroundMuted,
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
          {t("panel.blockerSummaryPrefix", { summary: blockerSummary })}
        </Text>
      ) : null}
    </View>
  );
}
