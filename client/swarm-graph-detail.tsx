import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo } from "react";
import { Pressable, Text, View } from "react-native";
import {
  getCurrentTaskTitle,
  getMemberStatusLabelKey,
  getRoleKindLabelKey,
  resolveStatusDotColor,
  type SwarmGraphStyles,
} from "./swarm-graph-parts.tsx";
import type { SwarmMemberItem } from "./swarm-members-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

type PluginTheme = PluginSurfaceProps["theme"];

export interface SwarmGraphDetailEdgeItem {
  readonly edgeId: string;
  readonly direction: "incoming" | "outgoing";
  readonly peerAgentId: string;
  readonly peerLabel: string;
  readonly peerDisambiguator: string | null;
  readonly count: number;
  readonly lastSeq: number;
  readonly isDetailOnlyBadge: boolean;
  readonly isHiddenByBudget: boolean;
}

export interface SwarmGraphSelectedNodeDetail {
  readonly member: SwarmMemberItem;
  readonly incomingEdges: readonly SwarmGraphDetailEdgeItem[];
  readonly outgoingEdges: readonly SwarmGraphDetailEdgeItem[];
  readonly incomingMessageTotal: number;
  readonly outgoingMessageTotal: number;
  readonly hasDetailOnlyOverflow: boolean;
}

/** A member that shares tasks with the selected one. */
export interface SwarmGraphSharedTaskPeer {
  readonly member: SwarmMemberItem;
  readonly taskIds: readonly string[];
}

interface DetailEdgeRowProps {
  readonly edge: SwarmGraphDetailEdgeItem;
  /** Marks an edge that the canvas leaves out. */
  readonly collapsedLabel: string;
  readonly styles: SwarmGraphStyles;
  readonly onFocusMember: (agentId: string) => void;
}

const DetailEdgeRow = memo(function DetailEdgeRow({
  edge,
  collapsedLabel,
  styles,
  onFocusMember,
}: DetailEdgeRowProps) {
  const { t } = useTranslation(swarmMessages);

  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onFocusMember(edge.peerAgentId)}
      style={styles.detailEdgeRow}
      testID={`swarm-graph-detail-${edge.direction}-${edge.peerAgentId}`}
    >
      <Text style={styles.detailEdgePeer} numberOfLines={1}>
        {edge.peerDisambiguator
          ? `${edge.peerLabel} ${edge.peerDisambiguator}`
          : edge.peerLabel}
      </Text>
      <View style={styles.detailEdgeCountPill}>
        <Text style={styles.detailEdgeCountText}>
          {edge.isDetailOnlyBadge || edge.isHiddenByBudget
            ? t("graph.badgeOverflowSummary", { count: edge.count })
            : `${edge.count}`}
        </Text>
        {edge.isHiddenByBudget ? (
          <Text style={styles.detailHintText}>{collapsedLabel}</Text>
        ) : null}
      </View>
    </Pressable>
  );
});

interface SharedTaskRowProps {
  readonly agentId: string;
  readonly display: SwarmMemberItem["display"];
  readonly taskIds: readonly string[];
  readonly styles: SwarmGraphStyles;
  readonly onFocusMember: (agentId: string) => void;
}

const SharedTaskRow = memo(function SharedTaskRow({
  agentId,
  display,
  taskIds,
  styles,
  onFocusMember,
}: SharedTaskRowProps) {
  const { t } = useTranslation(swarmMessages);

  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onFocusMember(agentId)}
      style={styles.detailEdgeRow}
      testID={`swarm-graph-detail-shared-${agentId}`}
    >
      <View style={styles.detailSharedPeer}>
        <Text style={styles.detailSharedPeerName} numberOfLines={1}>
          {display.disambiguator
            ? `${display.label} ${display.disambiguator}`
            : display.label}
        </Text>
        <Text style={styles.detailHintText} numberOfLines={1}>
          {taskIds.join(" · ")}
        </Text>
      </View>
      <View style={styles.detailSharedPill}>
        <Text style={styles.detailSharedPillText}>
          {t("graph.coParticipationEdge", { count: taskIds.length })}
        </Text>
      </View>
    </Pressable>
  );
});

export interface SwarmGraphDetailProps {
  readonly detail: SwarmGraphSelectedNodeDetail;
  readonly sharedTaskPeers: readonly SwarmGraphSharedTaskPeer[];
  readonly hasPool: boolean;
  /** False while the graph shows another relation than messages. */
  readonly showsMessages: boolean;
  readonly closeLabel: string;
  readonly collapsedLabel: string;
  readonly theme: PluginTheme;
  readonly styles: SwarmGraphStyles;
  readonly onClose: () => void;
  readonly onFocusMember: (agentId: string) => void;
  readonly onOpenAgent: (member: SwarmMemberItem) => void;
  readonly onFilterBoardByMember: ((agentId: string) => void) | undefined;
  /** Leave it out for a member that the members page does not list. */
  readonly onViewMemberInMembers: ((agentId: string) => void) | undefined;
  readonly onJumpToTask: ((taskId: string) => void) | undefined;
}

/** The card below the canvas about the selected member. */
export const SwarmGraphDetail = memo(function SwarmGraphDetail({
  detail,
  sharedTaskPeers,
  hasPool,
  showsMessages,
  closeLabel,
  collapsedLabel,
  theme,
  styles,
  onClose,
  onFocusMember,
  onOpenAgent,
  onFilterBoardByMember,
  onViewMemberInMembers,
  onJumpToTask,
}: SwarmGraphDetailProps) {
  const { t } = useTranslation(swarmMessages);
  const { member, incomingEdges, outgoingEdges } = detail;
  const { taskId } = member;
  const taskTitle = hasPool ? getCurrentTaskTitle(member) : null;

  return (
    <View style={styles.detailCard} testID="swarm-graph-detail">
      <View style={styles.detailHeader}>
        <View style={styles.detailTitleRow}>
          <View
            style={[
              styles.statusDot,
              { backgroundColor: resolveStatusDotColor(member.statusBadge, theme) },
            ]}
          />
          <Icon name={member.iconName} size={15} color={theme.colors.accent} />
          <Text style={styles.detailTitle} numberOfLines={1}>
            {member.display.fullLabel}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={closeLabel}
          onPress={onClose}
          style={styles.clearFocusButton}
          testID="swarm-graph-detail-close"
        >
          <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      <View style={styles.detailTagRow}>
        <View style={styles.detailTag}>
          <Text style={styles.detailTagText}>
            {t(getRoleKindLabelKey(member.roleKind))}
          </Text>
        </View>
        <View style={styles.detailTag}>
          <Text style={styles.detailTagText}>
            {t(getMemberStatusLabelKey(member.statusBadge))}
          </Text>
        </View>
        {taskId ? (
          <View
            style={[
              styles.detailTag,
              taskTitle ? styles.detailTagShrinkable : null,
            ]}
          >
            <Text
              style={styles.detailTagText}
              numberOfLines={taskTitle ? 1 : undefined}
            >
              {[t("members.taskBadge", { taskId }), taskTitle]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </View>
        ) : null}
        {member.isCrossWorkspace ? (
          <View style={styles.detailTag}>
            <Text style={styles.detailTagText}>
              {t("members.crossWorkspaceBadge")}
            </Text>
          </View>
        ) : null}
      </View>

      {showsMessages &&
      incomingEdges.length === 0 &&
      outgoingEdges.length === 0 ? (
        <Text style={styles.detailHintText} testID="swarm-graph-detail-empty">
          {t("graph.detailNoEdges")}
        </Text>
      ) : (
        <>
          {outgoingEdges.length > 0 ? (
            <View style={styles.detailSection}>
              <Text style={styles.detailSectionHeading}>
                {t("graph.detailOutgoingLabel", {
                  count: detail.outgoingMessageTotal,
                })}
              </Text>
              {outgoingEdges.map((edge) => (
                <DetailEdgeRow
                  key={`out:${edge.edgeId}`}
                  edge={edge}
                  collapsedLabel={collapsedLabel}
                  styles={styles}
                  onFocusMember={onFocusMember}
                />
              ))}
            </View>
          ) : null}

          {incomingEdges.length > 0 ? (
            <View style={styles.detailSection}>
              <Text style={styles.detailSectionHeading}>
                {t("graph.detailIncomingLabel", {
                  count: detail.incomingMessageTotal,
                })}
              </Text>
              {incomingEdges.map((edge) => (
                <DetailEdgeRow
                  key={`in:${edge.edgeId}`}
                  edge={edge}
                  collapsedLabel={collapsedLabel}
                  styles={styles}
                  onFocusMember={onFocusMember}
                />
              ))}
            </View>
          ) : null}
        </>
      )}

      {sharedTaskPeers.length > 0 ? (
        <View style={styles.detailSection} testID="swarm-graph-detail-shared">
          <Text style={styles.detailSectionHeading}>
            {t("graph.detailSharedTasksLabel", {
              count: new Set(sharedTaskPeers.flatMap((peer) => peer.taskIds)).size,
            })}
          </Text>
          {sharedTaskPeers.map(({ member: peer, taskIds }) => (
            <SharedTaskRow
              key={`shared:${peer.agentId}`}
              agentId={peer.agentId}
              display={peer.display}
              taskIds={taskIds}
              styles={styles}
              onFocusMember={onFocusMember}
            />
          ))}
        </View>
      ) : null}

      {/* Action Buttons */}
      <View style={styles.detailActionsRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: !member.navigable }}
          disabled={!member.navigable}
          onPress={() => onOpenAgent(member)}
          style={[
            styles.actionButton,
            member.navigable
              ? styles.actionButtonPrimary
              : styles.actionButtonDisabled,
          ]}
          testID="swarm-graph-detail-open-session"
        >
          <Icon
            name="ExternalLink"
            size={13}
            color={
              member.navigable
                ? theme.colors.accent
                : theme.colors.foregroundMuted
            }
          />
          <Text
            style={[
              styles.actionButtonText,
              member.navigable ? styles.actionButtonTextPrimary : null,
            ]}
          >
            {t("graph.detailOpenSessionAction")}
          </Text>
        </Pressable>

        {onFilterBoardByMember ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onFilterBoardByMember(member.agentId)}
            style={styles.actionButton}
            testID="swarm-graph-detail-view-messages"
          >
            <Icon
              name="MessageSquare"
              size={13}
              color={theme.colors.foreground}
            />
            <Text style={styles.actionButtonText}>
              {t("graph.detailViewMessagesAction")}
            </Text>
          </Pressable>
        ) : null}

        {onViewMemberInMembers ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onViewMemberInMembers(member.agentId)}
            style={styles.actionButton}
            testID="swarm-graph-detail-view-in-members"
          >
            <Icon name="Users" size={13} color={theme.colors.foreground} />
            <Text style={styles.actionButtonText}>
              {t("graph.viewInMembers")}
            </Text>
          </Pressable>
        ) : null}

        {taskId && onJumpToTask ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onJumpToTask(taskId)}
            style={styles.actionButton}
            testID="swarm-graph-detail-locate-task"
          >
            <Icon name="Target" size={13} color={theme.colors.foreground} />
            <Text style={styles.actionButtonText}>
              {t("graph.detailLocateTaskAction")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {!member.navigable ? (
        <Text
          style={styles.detailHintText}
          testID="swarm-graph-detail-not-navigable-hint"
        >
          {t("members.sessionNotNavigableHint")}
        </Text>
      ) : member.isCrossWorkspace && member.agentWorkspaceId ? (
        <Text
          style={styles.detailHintText}
          testID="swarm-graph-detail-cross-workspace-hint"
        >
          {t("members.crossWorkspaceOpenHint", {
            workspaceId: member.agentWorkspaceId,
          })}
        </Text>
      ) : null}
    </View>
  );
});
