import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useCallback } from "react";
import { Pressable, Text, View } from "react-native";
import type {
  SwarmDashboardProjectionV1,
  SwarmPoolProjection,
  WorkspaceSwarmBoardSummary,
} from "../shared/contracts.ts";
import type { SwarmAuthoritativeCapacity } from "../shared/swarm-capacity.ts";
import { compareProps } from "./stable-data.ts";
import { useStableMemo } from "./stable-hooks.ts";
import {
  isSameCollaboration,
  SwarmCollaborationView,
  type SwarmCollaborationViewProps,
} from "./swarm-collaboration.tsx";
import {
  buildSwarmPoolMetrics,
  type SwarmAgentDirectory,
  type SwarmAgentDisplayParts,
  type SwarmDashboardLayoutMode,
  type SwarmDashboardPersistedTabState,
  type SwarmDashboardSideRailTab,
} from "./swarm-dashboard-model.ts";
import {
  StoppedNotice,
  type DashboardPartProps,
} from "./swarm-dashboard-parts.tsx";
import {
  findPoolProposals,
  findPoolProposers,
  findReviewRulings,
  listPoolDependencies,
  listPoolRoleIds,
  SwarmPoolSection,
  type SwarmPoolSectionProps,
} from "./swarm-dashboard-pool.tsx";
import {
  buildSwarmTaskGroups,
  SwarmTaskBoard,
  type SwarmTaskActions,
  type SwarmTaskBoardLayout,
  type SwarmTaskBoardProps,
} from "./swarm-dashboard-tasks.tsx";
import {
  isSameEventFeed,
  SwarmEventFeed,
  type SwarmEventFeedProps,
} from "./swarm-event-drawer.tsx";
import type { SwarmPoolWorkerItem } from "./swarm-members-model.ts";
import { SwarmOtherAgentsSummaryCard } from "./swarm-members.tsx";
import { swarmMessages } from "./swarm-translations.ts";

/**
 * Reports where the parts of the overview are, each relative to its parent. A report
 * can arrive after a switch to another run, so some name the scope that they are from.
 */
export interface SwarmOverviewLayout extends SwarmTaskBoardLayout {
  readonly onWideSplitLayout: (y: number) => void;
  readonly onWideMainLayout: (y: number) => void;
  readonly onNarrowLayout: (scopeKey: string | null, y: number) => void;
  readonly onSidePanelsLayout: (scopeKey: string | null, y: number) => void;
  readonly onCollaborationLayout: (scopeKey: string | null, y: number) => void;
  readonly onContractCardLayout: (
    scopeKey: string | null,
    contractKey: string,
    version: number,
    y: number,
  ) => void;
}

export interface SwarmOverviewActions
  extends SwarmTaskActions,
    Pick<
      SwarmTaskBoardProps,
      "onDecideBrief" | "onSelectFilter" | "onToggleDone"
    >,
    Pick<
      SwarmPoolSectionProps,
      | "onTogglePanel"
      | "onOpenWorkerPool"
      | "onEnqueueTasks"
      | "onDecideProposal"
      | "onDecideFinding"
    > {
  readonly onSelectSidePanel: (panel: SwarmDashboardSideRailTab) => void;
  readonly onOpenMembersTab: () => void;
}

interface SwarmOverviewSidePanelsProps extends DashboardPartProps {
  readonly scopeKey: string | null;
  readonly openPanel: SwarmDashboardSideRailTab;
  readonly collaboration: Omit<
    SwarmCollaborationViewProps,
    "onContractCardLayout"
  >;
  readonly feed: SwarmEventFeedProps;
  readonly layout: SwarmOverviewLayout;
  readonly onSelectPanel: SwarmOverviewActions["onSelectSidePanel"];
}

/** Either how the members work together or what has happened. */
const SwarmOverviewSidePanels = memo(function SwarmOverviewSidePanels({
  scopeKey,
  openPanel,
  collaboration,
  feed,
  layout,
  styles,
  onSelectPanel,
}: SwarmOverviewSidePanelsProps) {
  const { t } = useTranslation(swarmMessages);
  const layoutScopeKey = scopeKey ?? "no-scope";
  const reportContractCardLayout = useCallback(
    (contractKey: string, version: number, y: number) =>
      layout.onContractCardLayout(scopeKey, contractKey, version, y),
    [layout, scopeKey],
  );
  const panels: readonly {
    readonly id: SwarmDashboardSideRailTab;
    readonly label: string;
  }[] = [
    { id: "collaboration", label: t("dashboard.tabCollaboration") },
    {
      id: "activity",
      label: `${t("dashboard.tabActivity")} (${feed.totalEventCount})`,
    },
  ];

  return (
    <View
      key={`overview-side-${layoutScopeKey}`}
      style={styles.taskList}
      testID="swarm-overview-side-panels"
      onLayout={(event) =>
        layout.onSidePanelsLayout(scopeKey, event.nativeEvent.layout.y)
      }
    >
      <View accessibilityRole="tablist" style={styles.segmentBar}>
        {panels.map(({ id, label }) => {
          const selected = openPanel === id;
          return (
            <Pressable
              key={id}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => onSelectPanel(id)}
              style={[
                styles.segmentBtn,
                selected ? styles.segmentBtnActive : null,
              ]}
            >
              <Text
                style={[
                  styles.segmentText,
                  selected ? styles.segmentTextActive : null,
                ]}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {openPanel === "collaboration" ? (
        <View
          key={`overview-collab-${layoutScopeKey}`}
          testID="swarm-overview-collaboration-wrap"
          onLayout={(event) =>
            layout.onCollaborationLayout(scopeKey, event.nativeEvent.layout.y)
          }
        >
          <SwarmCollaborationView
            key={`swarm-collab-${layoutScopeKey}`}
            {...collaboration}
            onContractCardLayout={reportContractCardLayout}
          />
        </View>
      ) : (
        <View style={styles.railCard}>
          <SwarmEventFeed {...feed} embedded />
        </View>
      )}
    </View>
  );
}, compareProps<SwarmOverviewSidePanelsProps>({
  collaboration: isSameCollaboration,
  feed: isSameEventFeed,
}));

export interface SwarmOverviewProps
  extends DashboardPartProps,
    Pick<
      SwarmTaskBoardProps,
      | "briefBusyAction"
      | "canNavigateAgent"
      | "highlightedTaskId"
      | "navigation"
      | "poolDetail"
    >,
    Pick<SwarmPoolSectionProps, "draftsRef" | "activeWrite" | "problem">,
    Pick<SwarmCollaborationViewProps, "focusedContract"> {
  readonly scopeKey: string | null;
  readonly layoutMode: SwarmDashboardLayoutMode;
  readonly tabState: SwarmDashboardPersistedTabState;
  readonly board: WorkspaceSwarmBoardSummary | null;
  readonly dashboard: SwarmDashboardProjectionV1 | null;
  readonly pool: SwarmPoolProjection | null;
  readonly capacity: SwarmAuthoritativeCapacity | null;
  readonly emptyRun: boolean;
  readonly directoryRevoked: boolean;
  readonly isLegacyServer: boolean;
  readonly reviewRulingsSupported: boolean;
  readonly workspaceId: string;
  readonly rootCommanderId: string | null;
  readonly memberIds: ReadonlySet<string>;
  readonly workers: readonly SwarmPoolWorkerItem[];
  readonly otherAgentCount: number;
  readonly agentDirectory: SwarmAgentDirectory | null;
  readonly agentDisplayPartsById: ReadonlyMap<string, SwarmAgentDisplayParts>;
  readonly agentLabelById: ReadonlyMap<string, string>;
  readonly feed: SwarmEventFeedProps;
  readonly openPoolPanel: SwarmPoolSectionProps["openPanel"];
  readonly layout: SwarmOverviewLayout;
  readonly actions: SwarmOverviewActions;
}

/** The first tab: the pool, the tasks and what goes on around them. */
export const SwarmOverview = memo(function SwarmOverview({
  scopeKey,
  layoutMode,
  tabState,
  board,
  dashboard,
  pool,
  poolDetail,
  capacity,
  emptyRun,
  directoryRevoked,
  isLegacyServer,
  reviewRulingsSupported,
  workspaceId,
  rootCommanderId,
  memberIds,
  workers,
  otherAgentCount,
  agentDirectory,
  agentDisplayPartsById,
  agentLabelById,
  canNavigateAgent,
  navigation,
  feed,
  focusedContract,
  highlightedTaskId,
  briefBusyAction,
  openPoolPanel,
  draftsRef,
  activeWrite,
  problem,
  layout,
  actions,
  theme,
  styles,
}: SwarmOverviewProps) {
  const { t } = useTranslation(swarmMessages);
  const part = { theme, styles };

  const groups = useStableMemo(
    () =>
      board &&
      buildSwarmTaskGroups({
        tasks: board.tasks,
        workers,
        memberIds,
        agentDisplayPartsById,
        agentDirectory,
        directoryRevoked,
      }),
    [
      agentDirectory,
      agentDisplayPartsById,
      board?.tasks,
      directoryRevoked,
      memberIds,
      workers,
    ],
  );
  const metrics = useStableMemo(
    () => buildSwarmPoolMetrics(board, pool),
    [board?.counts, pool],
  );
  const enqueueOptions = useStableMemo(
    () =>
      board && pool && openPoolPanel === "enqueue"
        ? {
            tasks: listPoolDependencies(board.tasks),
            roleIds: listPoolRoleIds(board, pool, capacity),
          }
        : null,
    [board?.tasks, capacity, openPoolPanel, pool],
  );
  const approvals = useStableMemo(
    () =>
      board && pool && openPoolPanel === "approvals"
        ? {
            proposals: findPoolProposals(board, pool),
            proposerByTaskId: findPoolProposers(
              feed.allEvents ?? feed.events,
              agentDisplayPartsById,
            ),
          }
        : null,
    [
      agentDisplayPartsById,
      board?.brief,
      board?.tasks,
      feed.allEvents,
      feed.events,
      openPoolPanel,
      pool,
    ],
  );
  const rulingGroups = useStableMemo(
    () =>
      board && reviewRulingsSupported
        ? findReviewRulings(board.recentMessages, rootCommanderId)
        : null,
    [board?.recentMessages, reviewRulingsSupported, rootCommanderId],
  );
  const pendingRulingsCount = rulingGroups?.pending.length ?? 0;
  const rulings = useStableMemo(
    () =>
      board && pool && openPoolPanel === "rulings"
        ? {
            pending: rulingGroups?.pending ?? [],
            ruled: rulingGroups?.ruled ?? [],
            agentDisplayMap: agentDisplayPartsById,
            rootCommanderId,
          }
        : null,
    [
      agentDisplayPartsById,
      board,
      openPoolPanel,
      pool,
      rootCommanderId,
      rulingGroups,
    ],
  );

  const otherAgents = (
    <SwarmOtherAgentsSummaryCard
      dashboard={dashboard}
      rootCommanderId={rootCommanderId}
      officialMemberIds={memberIds}
      currentWorkspaceId={workspaceId}
      agentDisplayPartsById={agentDisplayPartsById}
      agentLabelById={agentLabelById}
      layoutMode={layoutMode}
      directoryRevoked={directoryRevoked}
      isLegacyServer={isLegacyServer}
      theme={theme}
      onOpenAgent={actions.onOpenAgent}
      onOpenMembersTab={actions.onOpenMembersTab}
    />
  );

  if (!board || !groups) {
    if (directoryRevoked) {
      return null;
    }
    if (emptyRun) {
      return (
        <View style={styles.taskList}>
          <View style={styles.emptyCard}>
            <Icon name="Zap" size={22} color={theme.colors.foregroundMuted} />
            <Text style={styles.emptyTitle}>
              {t("dashboard.emptyRunTitle")}
            </Text>
            <Text style={styles.emptyBody}>{t("dashboard.emptyRunBody")}</Text>
            {otherAgentCount > 0 ? (
              <Text style={styles.mutedText}>
                {t("dashboard.emptyRunWithOtherAgentsHint", {
                  count: otherAgentCount,
                })}
              </Text>
            ) : null}
          </View>
          {otherAgents}
        </View>
      );
    }
    return (
      <View style={styles.emptyCard}>
        <Icon name="Zap" size={22} color={theme.colors.foregroundMuted} />
        <Text style={styles.emptyTitle}>{t("dashboard.emptyTitle")}</Text>
        <Text style={styles.emptyBody}>{t("dashboard.emptyBody")}</Text>
      </View>
    );
  }

  const stoppedWorkers =
    metrics && metrics.stoppedWorkers > 0 ? (
      <StoppedNotice
        testID="swarm-overview-stopped-workers"
        title={t("members.workerPool.stoppedTitle", {
          count: metrics.stoppedWorkers,
        })}
        onPress={actions.onOpenWorkerPool}
        {...part}
      />
    ) : null;

  const poolSection =
    pool && metrics ? (
      <SwarmPoolSection
        metrics={metrics}
        queue={pool.queueSummary}
        isRunActive={board.status === "active"}
        reviewRulingsSupported={reviewRulingsSupported}
        pendingRulingsCount={pendingRulingsCount}
        openPanel={openPoolPanel}
        enqueueOptions={enqueueOptions}
        approvals={approvals}
        rulings={rulings}
        draftsRef={draftsRef}
        activeWrite={activeWrite}
        problem={problem}
        onTogglePanel={actions.onTogglePanel}
        onOpenWorkerPool={actions.onOpenWorkerPool}
        onEnqueueTasks={actions.onEnqueueTasks}
        onDecideProposal={actions.onDecideProposal}
        onDecideFinding={actions.onDecideFinding}
        onJumpToTask={actions.onJumpToTask}
        {...part}
      />
    ) : null;

  const taskBoard = (
    <SwarmTaskBoard
      groups={groups}
      brief={board.brief ?? null}
      briefBusyAction={briefBusyAction}
      taskFilter={tabState.taskFilter}
      doneExpanded={tabState.doneExpanded}
      highlightedTaskId={highlightedTaskId}
      poolDetail={poolDetail}
      agentDisplayMap={agentDisplayPartsById}
      canNavigateAgent={canNavigateAgent}
      hasPool={pool !== null}
      directoryRevoked={directoryRevoked}
      currentWorkspaceId={workspaceId}
      navigation={navigation}
      layout={layout}
      actions={actions}
      onDecideBrief={actions.onDecideBrief}
      onSelectFilter={actions.onSelectFilter}
      onToggleDone={actions.onToggleDone}
      {...part}
    />
  );

  const sidePanels = (
    <SwarmOverviewSidePanels
      scopeKey={scopeKey}
      openPanel={tabState.sideRailTab}
      collaboration={{
        board,
        pool,
        dashboard: agentDirectory,
        currentWorkspaceId: workspaceId,
        agentLabelById,
        agentDisplayPartsById,
        directoryRevoked,
        isLegacyServer,
        focusedContract,
        navigation,
        theme,
        onJumpToTask: actions.onJumpToTask,
        onToast: actions.onToast,
      }}
      feed={feed}
      layout={layout}
      onSelectPanel={actions.onSelectSidePanel}
      {...part}
    />
  );

  if (layoutMode === "wide") {
    return (
      <>
        {stoppedWorkers}
        {poolSection}
        <View
          style={styles.wideSplit}
          onLayout={(event) =>
            layout.onWideSplitLayout(event.nativeEvent.layout.y)
          }
        >
          <View
            style={styles.wideMain}
            onLayout={(event) =>
              layout.onWideMainLayout(event.nativeEvent.layout.y)
            }
          >
            {taskBoard}
          </View>
          <View style={styles.wideRail}>
            {otherAgents}
            {sidePanels}
          </View>
        </View>
      </>
    );
  }

  return (
    <View
      key={`overview-narrow-${scopeKey ?? "no-scope"}`}
      style={styles.taskList}
      testID="swarm-overview-narrow-container"
      onLayout={(event) =>
        layout.onNarrowLayout(scopeKey, event.nativeEvent.layout.y)
      }
    >
      {stoppedWorkers}
      {poolSection}
      {otherAgents}
      {taskBoard}
      {sidePanels}
    </View>
  );
});
