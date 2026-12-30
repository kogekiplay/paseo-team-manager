import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import type {
  SwarmBriefSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import {
  groupDashboardTasks,
  IDLE_SWARM_POOL_DETAIL,
  isSwarmBriefPendingConfirmation,
  resolveSwarmAgentNavigation,
  type SwarmAgentDirectory,
  type SwarmAgentDisplayParts,
  type SwarmDashboardTaskFilter,
  type SwarmPoolDetailState,
  type SwarmWorkerStopReason,
} from "./swarm-dashboard-model.ts";
import {
  StoppedNotice,
  type DashboardPartProps,
} from "./swarm-dashboard-parts.tsx";
import type { SwarmPoolWorkerItem } from "./swarm-members-model.ts";
import {
  SwarmTaskDependencyBadges,
  SwarmTaskMetaBadges,
  SwarmTaskOwnerLink,
  SwarmTaskParticipants,
  SwarmTaskPoolBadges,
  type SwarmTaskParticipantsProps,
} from "./swarm-task-links.tsx";
import {
  buildSwarmTaskCardModel,
  normalizeTaskDependencies,
  type SwarmNavigationCapabilities,
  type SwarmTaskGroupKey,
} from "./swarm-task-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

type PluginTheme = PluginSurfaceProps["theme"];

function getTaskStatusLabelKey(
  status: WorkspaceSwarmTaskSummary["status"],
):
  | "dashboard.taskStatusPending"
  | "dashboard.taskStatusClaimed"
  | "dashboard.taskStatusInProgress"
  | "dashboard.taskStatusBlocked"
  | "dashboard.taskStatusDone"
  | "dashboard.taskStatusFailed" {
  switch (status) {
    case "pending":
      return "dashboard.taskStatusPending";
    case "claimed":
      return "dashboard.taskStatusClaimed";
    case "in_progress":
      return "dashboard.taskStatusInProgress";
    case "blocked":
      return "dashboard.taskStatusBlocked";
    case "done":
      return "dashboard.taskStatusDone";
    case "failed":
      return "dashboard.taskStatusFailed";
  }
}

function getTaskStatusColor(
  status: WorkspaceSwarmTaskSummary["status"],
  colors: PluginTheme["colors"],
): string {
  switch (status) {
    case "in_progress":
      return colors.accent;
    case "claimed":
    case "pending":
      return colors.statusWarning;
    case "blocked":
    case "failed":
      return colors.statusDanger;
    case "done":
      return colors.statusSuccess;
  }
}

interface StoppedTaskWorker {
  readonly workerId: string;
  readonly name: string;
  readonly reason: SwarmWorkerStopReason;
  /** Null when Members has no row for the worker. */
  readonly memberId: string | null;
}

/** What one card shows of the run. */
export interface SwarmTaskCardData {
  readonly taskId: string;
  readonly task: WorkspaceSwarmTaskSummary;
  /** Null while nobody owns the task. */
  readonly owner: {
    readonly label: string;
    readonly disambiguator: string | null;
    readonly navigable: boolean;
    readonly workspaceId: string | null;
  } | null;
  /** The tasks it depends on, as far as the board has them. */
  readonly knownTaskIds: ReadonlySet<string>;
  readonly stoppedWorkers: readonly StoppedTaskWorker[];
}

export interface SwarmTaskGroups
  extends Readonly<Record<SwarmTaskGroupKey, readonly SwarmTaskCardData[]>> {
  readonly taskCount: number;
}

/** Splits the tasks into the columns of the task board. */
export function buildSwarmTaskGroups({
  tasks,
  workers,
  memberIds,
  agentDisplayPartsById,
  agentDirectory,
  directoryRevoked,
}: {
  readonly tasks: readonly WorkspaceSwarmTaskSummary[];
  readonly workers: readonly SwarmPoolWorkerItem[];
  readonly memberIds: ReadonlySet<string>;
  readonly agentDisplayPartsById: ReadonlyMap<string, SwarmAgentDisplayParts>;
  readonly agentDirectory: SwarmAgentDirectory | null;
  readonly directoryRevoked: boolean;
}): SwarmTaskGroups {
  const taskIds = new Set(tasks.map((task) => task.taskId));
  const stoppedByTaskId = new Map<string, StoppedTaskWorker[]>();
  for (const worker of workers) {
    const { workerId, agentId, currentTaskId, display, stopReason } = worker;
    if (!stopReason || !currentTaskId) continue;
    const stopped = stoppedByTaskId.get(currentTaskId) ?? [];
    stoppedByTaskId.set(currentTaskId, stopped);
    stopped.push({
      workerId,
      name: display.fullLabel,
      reason: stopReason,
      memberId: agentId && memberIds.has(agentId) ? agentId : null,
    });
  }

  const toCard = (task: WorkspaceSwarmTaskSummary): SwarmTaskCardData => {
    const { taskId, ownerAgentId } = task;
    const ownerDisplay = agentDisplayPartsById.get(ownerAgentId ?? "");
    return {
      taskId,
      task,
      owner: ownerAgentId
        ? {
            label: ownerDisplay?.label ?? ownerAgentId,
            disambiguator: ownerDisplay?.disambiguator ?? null,
            ...resolveSwarmAgentNavigation({
              agentId: ownerAgentId,
              directoryRevoked,
              dashboard: agentDirectory,
              fallbackOwnerNavigable: task.ownerNavigable,
              fallbackWorkspaceId: task.ownerWorkspaceId,
            }),
          }
        : null,
      knownTaskIds: new Set(
        normalizeTaskDependencies(task, taskIds).flatMap((dependency) =>
          dependency.kind === "task" && dependency.existsOnBoard
            ? [dependency.taskId]
            : [],
        ),
      ),
      stoppedWorkers: stoppedByTaskId.get(taskId) ?? [],
    };
  };

  const { active, blocked, pending, done } = groupDashboardTasks(tasks);
  return {
    taskCount: tasks.length,
    active: active.map(toCard),
    blocked: blocked.map(toCard),
    pending: pending.map(toCard),
    done: done.map(toCard),
  };
}

/** Everything a card can lead to. */
export interface SwarmTaskActions {
  readonly onViewTaskMessages: (taskId: string) => void;
  readonly onOpenTaskEvents: (taskId: string) => void;
  readonly onJumpToTask: (taskId: string) => void;
  readonly onJumpToContract: (
    contractKey: string,
    version: number | null,
  ) => void;
  readonly onOpenAgent: SwarmTaskParticipantsProps["onOpenAgent"];
  readonly onLoadPoolDetail: (taskId: string) => void;
  readonly onClosePoolDetail: () => void;
  /** `memberId` is the worker's row on Members, or null without one. */
  readonly onOpenStoppedWorker: (memberId: string | null) => void;
  readonly onToast: (message: string) => void;
}

/** Reports where the parts of the task board are, each relative to its parent. */
export interface SwarmTaskBoardLayout {
  readonly onBoardLayout: (y: number) => void;
  readonly onColumnsLayout: (y: number) => void;
  readonly onColumnLayout: (group: SwarmTaskGroupKey, y: number) => void;
  readonly onTaskListLayout: (group: SwarmTaskGroupKey, y: number) => void;
  readonly onTaskLayout: (
    taskId: string,
    group: SwarmTaskGroupKey,
    y: number,
  ) => void;
}

/** What every card of the board gets alike. */
interface TaskCardContext extends DashboardPartProps {
  readonly hasPool: boolean;
  readonly directoryRevoked: boolean;
  readonly currentWorkspaceId: string;
  readonly navigation: SwarmNavigationCapabilities;
  readonly layout: SwarmTaskBoardLayout;
  readonly actions: SwarmTaskActions;
}

type ParticipantAgents = Pick<
  SwarmTaskParticipantsProps,
  "agentDisplayMap" | "canNavigateAgent"
>;

interface SwarmTaskCardProps extends TaskCardContext {
  readonly card: SwarmTaskCardData;
  readonly groupKey: SwarmTaskGroupKey;
  readonly isHighlighted: boolean;
  readonly poolDetail: SwarmPoolDetailState;
  /** Null for a task with a single owner, whose card names nobody else. */
  readonly participantAgents: ParticipantAgents | null;
}

const SwarmTaskCard = memo(function SwarmTaskCard({
  card: { task, owner, knownTaskIds, stoppedWorkers },
  groupKey,
  isHighlighted,
  poolDetail,
  participantAgents,
  hasPool,
  directoryRevoked,
  currentWorkspaceId,
  navigation,
  layout,
  actions,
  theme,
  styles,
}: SwarmTaskCardProps) {
  const { t } = useTranslation(swarmMessages);
  const statusColor = getTaskStatusColor(task.status, theme.colors);
  const poolCard = hasPool ? buildSwarmTaskCardModel(task) : null;

  return (
    <View
      onLayout={(event) =>
        layout.onTaskLayout(task.taskId, groupKey, event.nativeEvent.layout.y)
      }
      style={[
        styles.taskCard,
        isHighlighted ? styles.taskCardHighlighted : null,
      ]}
    >
      <View style={styles.taskTopRow}>
        <View style={styles.taskBadgesRow}>
          <Text style={styles.taskIdText}>{task.taskId}</Text>
          <View
            style={[
              styles.pill,
              {
                borderColor: `${statusColor}55`,
                backgroundColor: `${statusColor}18`,
              },
            ]}
          >
            <Text style={[styles.pillTextMuted, { color: statusColor }]}>
              {t(getTaskStatusLabelKey(task.status))}
            </Text>
          </View>
          {poolCard ? (
            <SwarmTaskPoolBadges
              taskId={task.taskId}
              card={poolCard}
              theme={theme}
            />
          ) : null}
          <View style={[styles.pill, styles.pillMuted]}>
            <Text style={styles.pillTextMuted}>{task.roleId}</Text>
          </View>
          {typeof task.attempt === "number" && task.attempt > 1 ? (
            <View style={[styles.pill, styles.pillWarning]}>
              <Text style={styles.pillTextWarning}>
                {t("dashboard.taskAttemptBadge", { attempt: task.attempt })}
              </Text>
            </View>
          ) : null}
          {task.isolation === "worktree" ? (
            <View style={[styles.pill, styles.pillAccent]}>
              <Text style={styles.pillTextAccent}>
                {t("dashboard.taskWorktreeBadge")}
              </Text>
            </View>
          ) : null}
          {task.allowLeadSpawn ? (
            <View style={[styles.pill, styles.pillAccent]}>
              <Text style={styles.pillTextAccent}>
                {t("dashboard.taskLeadBadge")}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={styles.taskActionsRow}>
          {!directoryRevoked ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => actions.onViewTaskMessages(task.taskId)}
              style={styles.btn}
            >
              <Icon
                name="MessageSquare"
                size={11}
                color={theme.colors.foregroundMuted}
              />
              <Text style={styles.btnText}>
                {t("overview.viewTaskMessages")}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            onPress={() => actions.onOpenTaskEvents(task.taskId)}
            style={styles.btn}
          >
            <Icon
              name="Activity"
              size={11}
              color={theme.colors.foregroundMuted}
            />
            <Text style={styles.btnText}>
              {t("dashboard.taskFilterEventsAction")}
            </Text>
          </Pressable>
        </View>
      </View>

      <Text style={styles.taskTitle}>{task.title}</Text>

      <SwarmTaskDependencyBadges
        task={task}
        boardTaskIds={knownTaskIds}
        theme={theme}
        onJumpToTask={actions.onJumpToTask}
        onJumpToContract={actions.onJumpToContract}
        onToast={actions.onToast}
      />

      <SwarmTaskMetaBadges task={task} theme={theme} />

      {poolCard?.collaboration && participantAgents ? (
        <SwarmTaskParticipants
          task={task}
          collaboration={poolCard.collaboration}
          poolDetail={poolDetail}
          theme={theme}
          onOpenAgent={actions.onOpenAgent}
          onLoadDetail={actions.onLoadPoolDetail}
          onCloseDetail={actions.onClosePoolDetail}
          {...participantAgents}
        />
      ) : (
        <View style={styles.taskFooter}>
          {owner ? (
            <View style={styles.taskOwnerWrap}>
              <SwarmTaskOwnerLink
                task={{
                  ...task,
                  ownerNavigable: owner.navigable,
                  ownerWorkspaceId: owner.workspaceId,
                }}
                ownerLabel={owner.label}
                ownerDisambiguator={owner.disambiguator}
                currentWorkspaceId={currentWorkspaceId}
                navigation={navigation}
                theme={theme}
                onToast={actions.onToast}
              />
            </View>
          ) : (
            <Text style={styles.mutedText}>
              {t("dashboard.taskUnassigned")}
            </Text>
          )}
        </View>
      )}

      {stoppedWorkers.map(({ workerId, name, reason, memberId }) => (
        <StoppedNotice
          key={workerId}
          testID={`swarm-task-stopped-${task.taskId}-${workerId}`}
          title={t("overview.taskWorkerStopped", { worker: name })}
          reason={t(`members.workerPool.pauseReason.${reason}`)}
          theme={theme}
          styles={styles}
          onPress={() => actions.onOpenStoppedWorker(memberId)}
        />
      ))}
    </View>
  );
});

interface TaskColumnProps extends TaskCardContext {
  readonly groupKey: SwarmTaskGroupKey;
  readonly title: string;
  readonly cards: readonly SwarmTaskCardData[];
  readonly isExpanded: boolean;
  readonly highlightedTaskId: string | null;
  readonly poolDetail: SwarmPoolDetailState;
  readonly participantAgents: ParticipantAgents;
  /** Set only for a column that can be folded. */
  readonly onToggle?: () => void;
}

const TaskColumn = memo(function TaskColumn({
  groupKey,
  title,
  cards,
  isExpanded,
  highlightedTaskId,
  poolDetail,
  participantAgents,
  onToggle,
  ...context
}: TaskColumnProps) {
  const { t } = useTranslation(swarmMessages);
  const { layout, theme, styles } = context;
  return (
    <View
      style={styles.columnCard}
      onLayout={(event) =>
        layout.onColumnLayout(groupKey, event.nativeEvent.layout.y)
      }
    >
      <Pressable
        accessibilityRole="button"
        disabled={!onToggle}
        onPress={() => onToggle?.()}
        style={styles.columnHeader}
      >
        <Text style={styles.columnTitle}>
          {title} ({cards.length})
        </Text>
        {onToggle ? (
          <Icon
            name={isExpanded ? "ChevronDown" : "ChevronRight"}
            size={14}
            color={theme.colors.foregroundMuted}
          />
        ) : null}
      </Pressable>

      {isExpanded ? (
        cards.length === 0 ? (
          <Text style={styles.mutedText}>{t("dashboard.columnEmpty")}</Text>
        ) : (
          <View
            style={styles.taskList}
            onLayout={(event) =>
              layout.onTaskListLayout(groupKey, event.nativeEvent.layout.y)
            }
          >
            {cards.map((card) => (
              <SwarmTaskCard
                key={card.taskId}
                card={card}
                groupKey={groupKey}
                isHighlighted={highlightedTaskId === card.taskId}
                poolDetail={
                  poolDetail.status !== "idle" &&
                  poolDetail.taskId === card.taskId
                    ? poolDetail
                    : IDLE_SWARM_POOL_DETAIL
                }
                participantAgents={
                  card.task.claimMode === "collaborative"
                    ? participantAgents
                    : null
                }
                {...context}
              />
            ))}
          </View>
        )
      ) : null}
    </View>
  );
});

interface SwarmBriefBannerProps extends DashboardPartProps {
  readonly brief: SwarmBriefSummary;
  readonly busyAction: "confirm" | "cancel" | null;
  readonly onDecide: (decision: "confirm" | "cancel") => void;
}

const SwarmBriefBanner = memo(function SwarmBriefBanner({
  brief,
  busyAction,
  theme,
  styles,
  onDecide,
}: SwarmBriefBannerProps) {
  const { t } = useTranslation(swarmMessages);
  const busy = busyAction !== null;
  return (
    <View style={styles.briefBanner}>
      <View style={styles.briefHeader}>
        <View style={styles.briefTitleRow}>
          <Icon
            name="ShieldAlert"
            size={15}
            color={theme.colors.statusWarning}
          />
          <Text style={styles.briefTitle}>{t("dashboard.brief.title")}</Text>
          <View style={[styles.pill, styles.pillWarning]}>
            <Text style={styles.pillTextWarning}>
              {t("dashboard.brief.statusPending")}
            </Text>
          </View>
          <View style={[styles.pill, styles.pillMuted]}>
            <Text style={styles.pillTextMuted}>
              {t("dashboard.brief.versionBadge", { version: brief.version })}
            </Text>
          </View>
        </View>
      </View>

      <Text style={styles.briefNotice}>
        {t("dashboard.brief.pendingNotice")}
      </Text>

      <View>
        <Text style={styles.briefLabel}>{t("dashboard.brief.goalLabel")}</Text>
        <Text style={styles.briefBody}>{brief.goal}</Text>
      </View>

      {brief.acceptance.length > 0 ? (
        <View>
          <Text style={styles.briefLabel}>
            {t("dashboard.brief.acceptanceLabel")}
          </Text>
          {brief.acceptance.map((item, idx) => (
            <Text key={`b-acc-${idx}`} style={styles.briefBullet}>
              • {item}
            </Text>
          ))}
        </View>
      ) : null}

      {brief.writePaths.length > 0 ? (
        <View>
          <Text style={styles.briefLabel}>
            {t("dashboard.brief.writePathsLabel")}
          </Text>
          {brief.writePaths.map((item, idx) => (
            <Text key={`b-wp-${idx}`} style={styles.briefBullet}>
              • {item}
            </Text>
          ))}
        </View>
      ) : null}

      {brief.nonGoals.length > 0 ? (
        <View>
          <Text style={styles.briefLabel}>
            {t("dashboard.brief.nonGoalsLabel")}
          </Text>
          {brief.nonGoals.map((item, idx) => (
            <Text key={`b-ng-${idx}`} style={styles.briefBullet}>
              • {item}
            </Text>
          ))}
        </View>
      ) : null}

      <View style={styles.actionsRow}>
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          accessibilityState={{ disabled: busy, busy: busyAction === "confirm" }}
          onPress={() => onDecide("confirm")}
          style={[
            styles.btn,
            styles.btnPrimary,
            busy ? styles.btnDisabled : null,
          ]}
        >
          <Icon name="Check" size={13} color={theme.colors.accentForeground} />
          <Text style={styles.btnTextPrimary}>
            {busyAction === "confirm"
              ? t("dashboard.brief.confirmingAction")
              : t("dashboard.brief.confirmAction")}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          disabled={busy}
          accessibilityState={{ disabled: busy, busy: busyAction === "cancel" }}
          onPress={() => onDecide("cancel")}
          style={[styles.btn, busy ? styles.btnDisabled : null]}
        >
          <Icon name="X" size={13} color={theme.colors.foreground} />
          <Text style={styles.btnText}>
            {busyAction === "cancel"
              ? t("dashboard.brief.cancellingAction")
              : t("dashboard.brief.cancelAction")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
});

const COLUMNS = [
  { groupKey: "active", titleKey: "dashboard.columnActive" },
  { groupKey: "blocked", titleKey: "dashboard.columnBlocked" },
  { groupKey: "pending", titleKey: "dashboard.columnPending" },
  { groupKey: "done", titleKey: "dashboard.columnDone" },
] as const;

export interface SwarmTaskBoardProps
  extends TaskCardContext,
    ParticipantAgents {
  readonly groups: SwarmTaskGroups;
  readonly brief: SwarmBriefSummary | null;
  readonly briefBusyAction: SwarmBriefBannerProps["busyAction"];
  readonly taskFilter: SwarmDashboardTaskFilter;
  readonly doneExpanded: boolean;
  readonly highlightedTaskId: string | null;
  readonly poolDetail: SwarmPoolDetailState;
  readonly onDecideBrief: SwarmBriefBannerProps["onDecide"];
  readonly onSelectFilter: (filter: SwarmDashboardTaskFilter) => void;
  readonly onToggleDone: () => void;
}

/** The tasks of the run in columns, below the Brief while it needs a decision. */
export const SwarmTaskBoard = memo(function SwarmTaskBoard({
  groups,
  brief,
  briefBusyAction,
  taskFilter,
  doneExpanded,
  highlightedTaskId,
  poolDetail,
  agentDisplayMap,
  canNavigateAgent,
  onDecideBrief,
  onSelectFilter,
  onToggleDone,
  ...context
}: SwarmTaskBoardProps) {
  const { t } = useTranslation(swarmMessages);
  const { layout, theme, styles } = context;
  const participantAgents = useMemo(
    () => ({ agentDisplayMap, canNavigateAgent }),
    [agentDisplayMap, canNavigateAgent],
  );
  const filters: readonly {
    readonly id: SwarmDashboardTaskFilter;
    readonly label: string;
  }[] = [
    { id: "all", label: t("dashboard.filterAll", { count: groups.taskCount }) },
    {
      id: "active",
      label: t("dashboard.filterActive", { count: groups.active.length }),
    },
    {
      id: "blocked",
      label: t("dashboard.filterBlocked", { count: groups.blocked.length }),
    },
    {
      id: "pending",
      label: t("dashboard.filterPending", { count: groups.pending.length }),
    },
    {
      id: "done",
      label: t("dashboard.filterDone", { count: groups.done.length }),
    },
  ];

  return (
    <View
      style={styles.taskList}
      onLayout={(event) => layout.onBoardLayout(event.nativeEvent.layout.y)}
    >
      {brief && isSwarmBriefPendingConfirmation(brief) ? (
        <SwarmBriefBanner
          brief={brief}
          busyAction={briefBusyAction}
          theme={theme}
          styles={styles}
          onDecide={onDecideBrief}
        />
      ) : null}

      <View style={styles.filterRow}>
        {filters.map((item) => {
          const active = taskFilter === item.id;
          return (
            <Pressable
              key={`filter-${item.id}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => onSelectFilter(item.id)}
              style={[
                styles.filterPill,
                active ? styles.filterPillActive : null,
              ]}
            >
              <Text
                style={active ? styles.pillTextAccent : styles.pillTextMuted}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View
        style={styles.columnsGrid}
        onLayout={(event) => layout.onColumnsLayout(event.nativeEvent.layout.y)}
      >
        {COLUMNS.filter(
          ({ groupKey }) => taskFilter === "all" || taskFilter === groupKey,
        ).map(({ groupKey, titleKey }) => (
          <TaskColumn
            key={`col-${groupKey}`}
            groupKey={groupKey}
            title={t(titleKey)}
            cards={groups[groupKey]}
            isExpanded={
              groupKey !== "done" || taskFilter === "done" || doneExpanded
            }
            highlightedTaskId={highlightedTaskId}
            poolDetail={poolDetail}
            participantAgents={participantAgents}
            onToggle={groupKey === "done" ? onToggleDone : undefined}
            {...context}
          />
        ))}
      </View>
    </View>
  );
});
