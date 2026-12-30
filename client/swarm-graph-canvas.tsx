import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { memo } from "react";
import { Pressable, Text, View } from "react-native";
import {
  resolveSwarmGraphRelation,
  type SwarmGraphFocusEdgeRole,
  type SwarmGraphFocusNodeRole,
  type SwarmGraphFocusResolution,
  type SwarmGraphLayoutNode,
  type SwarmGraphLayoutResult,
  type SwarmGraphPlacedBadge,
  type SwarmGraphRotatedSegment,
  type SwarmGraphSelectedEdge,
} from "./swarm-graph-model.ts";
import {
  getMemberStatusLabelKey,
  getRoleKindLabelKey,
  resolveStatusDotColor,
  type SwarmGraphStyles,
} from "./swarm-graph-parts.tsx";
import type { SwarmMemberItem } from "./swarm-members-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

type PluginTheme = PluginSurfaceProps["theme"];

const SHARED_TASK_LINE_HEIGHT = 4;

function resolveEdgeStrokeStyle(
  edge: SwarmGraphSelectedEdge,
  role: SwarmGraphFocusEdgeRole,
  theme: PluginTheme,
): { readonly color: string; readonly opacity: number } {
  switch (role) {
    case "outgoing":
    case "downstream":
      return { color: theme.colors.statusSuccess, opacity: 0.95 };
    case "incoming":
    case "upstream":
      return { color: theme.colors.statusWarning, opacity: 0.95 };
    case "co_participation":
      return { color: theme.colors.foreground, opacity: 0.85 };
    case "dimmed":
      return { color: theme.colors.border, opacity: 0.24 };
    case "normal":
    default:
      switch (resolveSwarmGraphRelation(edge.kind)) {
        case "parent":
          return { color: theme.colors.foregroundMuted, opacity: 0.35 };
        case "coParticipation":
          return { color: theme.colors.foreground, opacity: 0.6 };
        case "message":
          return edge.count >= 3
            ? { color: theme.colors.accent, opacity: 0.85 }
            : { color: theme.colors.foregroundMuted, opacity: 0.65 };
      }
  }
}

function resolveNodeContainerStyle(
  role: SwarmGraphFocusNodeRole,
  isRoot: boolean,
  theme: PluginTheme,
): {
  readonly borderColor: string;
  readonly backgroundColor: string;
  readonly borderWidth: number;
  readonly opacity: number;
} {
  switch (role) {
    case "focused":
      return {
        borderColor: theme.colors.accent,
        backgroundColor: `${theme.colors.accent}1C`,
        borderWidth: 2,
        opacity: 1,
      };
    case "upstream":
      return {
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1.5,
        opacity: 1,
      };
    case "downstream":
      return {
        borderColor: theme.colors.statusSuccess,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1.5,
        opacity: 1,
      };
    case "both":
      return {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1.5,
        opacity: 1,
      };
    case "co_participant":
      return {
        borderColor: theme.colors.foregroundMuted,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1.5,
        opacity: 1,
      };
    case "dimmed":
      return {
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        opacity: 0.36,
      };
    case "normal":
    default:
      return isRoot
        ? {
            borderColor: `${theme.colors.accent}88`,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1.5,
            opacity: 1,
          }
        : {
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            opacity: 1,
          };
  }
}

function buildRotatedSegmentStyle(
  segment: SwarmGraphRotatedSegment,
  color: string,
  opacity: number,
) {
  return {
    position: "absolute" as const,
    left: segment.left,
    top: segment.top,
    width: segment.width,
    height: segment.height,
    backgroundColor: color,
    opacity,
    borderRadius: segment.height / 2,
    transform: [{ rotate: `${segment.angleDeg}deg` }],
  };
}

/** A shared task is a double line, so it differs from a message by more than color. */
function buildSharedTaskLineStyle(
  segment: SwarmGraphRotatedSegment,
  color: string,
  opacity: number,
) {
  return {
    ...buildRotatedSegmentStyle(segment, "transparent", opacity),
    top: segment.midpoint.y - SHARED_TASK_LINE_HEIGHT / 2,
    height: SHARED_TASK_LINE_HEIGHT,
    borderRadius: 0,
    borderColor: color,
    borderTopWidth: 1,
    borderBottomWidth: 1,
  };
}

interface GraphSegmentProps {
  readonly testID: string;
  readonly segment: SwarmGraphRotatedSegment;
  readonly color: string;
  readonly opacity: number;
  readonly isSharedTask?: boolean;
}

/** The line of an edge, or one stroke of its arrowhead. */
const GraphSegment = memo(function GraphSegment({
  testID,
  segment,
  color,
  opacity,
  isSharedTask = false,
}: GraphSegmentProps) {
  const buildStyle = isSharedTask
    ? buildSharedTaskLineStyle
    : buildRotatedSegmentStyle;
  return <View testID={testID} style={buildStyle(segment, color, opacity)} />;
});

interface GraphBadgeProps {
  readonly badge: SwarmGraphPlacedBadge;
  readonly isHighlighted: boolean;
  readonly isDimmed: boolean;
  readonly styles: SwarmGraphStyles;
}

/** The message count of an edge. */
const GraphBadge = memo(function GraphBadge({
  badge,
  isHighlighted,
  isDimmed,
  styles,
}: GraphBadgeProps) {
  return (
    <View
      testID={`swarm-graph-badge-${badge.edgeId}`}
      style={[
        styles.badgePill,
        isHighlighted ? styles.badgePillHighlighted : null,
        {
          left: badge.x,
          top: badge.y,
          width: badge.width,
          height: badge.height,
          opacity: isDimmed ? 0.3 : 1,
        },
      ]}
    >
      <Text style={styles.badgeText} numberOfLines={1}>
        {badge.label}
      </Text>
    </View>
  );
});

/** What a node shows, apart from its part in the current focus. */
export interface SwarmGraphNodeCard
  extends Pick<
    SwarmMemberItem,
    "agentId" | "display" | "iconName" | "roleKind" | "statusBadge" | "taskId"
  > {
  readonly node: SwarmGraphLayoutNode;
  /** Whether the node says what its member works on. On pool boards only. */
  readonly showsTask: boolean;
  /** Null as well for a title that only repeats the task ID. */
  readonly taskTitle: string | null;
  /** Whether the member is a pool worker without a task. */
  readonly isIdleWorker: boolean;
  /** Messages to everyone, which only the commander's node shows. */
  readonly announcementCount: number;
}

interface GraphNodeProps {
  readonly card: SwarmGraphNodeCard;
  readonly focusRole: SwarmGraphFocusNodeRole;
  readonly theme: PluginTheme;
  readonly styles: SwarmGraphStyles;
  readonly onToggleFocus: (nodeId: string) => void;
}

const GraphNode = memo(function GraphNode({
  card,
  focusRole,
  theme,
  styles,
  onToggleFocus,
}: GraphNodeProps) {
  const { t } = useTranslation(swarmMessages);
  const { node, display, taskId, taskTitle, announcementCount } = card;
  const isFocused = focusRole === "focused";
  const nodeVisual = resolveNodeContainerStyle(focusRole, node.isRoot, theme);
  const statusColor = resolveStatusDotColor(card.statusBadge, theme);
  const statusLabel = t(getMemberStatusLabelKey(card.statusBadge));
  const roleKindLabel = t(getRoleKindLabelKey(card.roleKind));
  const noTaskLabel = card.isIdleWorker ? t("members.workerPool.noTask") : null;
  const taskLine = card.showsTask ? (taskTitle ?? taskId ?? noTaskLabel) : null;
  const announcementLabel =
    announcementCount > 0
      ? t("graph.announcementPill", { count: announcementCount })
      : null;
  const a11yParts = [display.fullLabel, roleKindLabel, statusLabel];
  if (taskId) a11yParts.push(t("members.taskBadge", { taskId }));
  if (taskTitle) a11yParts.push(taskTitle);
  if (noTaskLabel) a11yParts.push(noTaskLabel);
  if (announcementLabel) a11yParts.push(announcementLabel);

  return (
    <Pressable
      testID={`swarm-graph-node-${node.id}`}
      accessibilityRole="button"
      accessibilityState={{ selected: isFocused }}
      accessibilityLabel={a11yParts.join(", ")}
      onPress={() => onToggleFocus(node.id)}
      style={[
        styles.nodeCapsule,
        {
          left: node.x,
          top: node.y,
          width: node.width,
          height: node.height,
          borderColor: nodeVisual.borderColor,
          backgroundColor: nodeVisual.backgroundColor,
          borderWidth: nodeVisual.borderWidth,
          opacity: nodeVisual.opacity,
        },
      ]}
    >
      <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
      <Icon
        name={card.iconName}
        size={14}
        color={
          isFocused || node.isRoot
            ? theme.colors.accent
            : theme.colors.foregroundMuted
        }
      />
      <View style={styles.nodeTextGroup}>
        <View style={styles.nodeLabelRow}>
          <Text style={styles.nodeLabel} numberOfLines={1}>
            {display.label}
          </Text>
          {display.disambiguator ? (
            <Text style={styles.nodeDisambiguator} numberOfLines={1}>
              {display.disambiguator}
            </Text>
          ) : null}
        </View>
        {taskLine ? (
          <Text
            style={styles.nodeTask}
            numberOfLines={1}
            testID={`swarm-graph-node-task-${node.id}`}
          >
            {taskLine}
          </Text>
        ) : null}
      </View>
      {announcementLabel ? (
        <View style={styles.rootAnnouncementMini}>
          <Text style={styles.rootAnnouncementMiniText} numberOfLines={1}>
            {announcementLabel}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
});

export interface SwarmGraphCanvasProps {
  readonly layout: SwarmGraphLayoutResult;
  readonly cards: readonly SwarmGraphNodeCard[];
  readonly visibleEdges: readonly SwarmGraphSelectedEdge[];
  readonly badges: readonly SwarmGraphPlacedBadge[];
  readonly focus: SwarmGraphFocusResolution;
  /** The canvas scrolls when it is higher than this. */
  readonly maxHeight: number;
  readonly theme: PluginTheme;
  readonly styles: SwarmGraphStyles;
  readonly onToggleFocus: (nodeId: string) => void;
}

/** The members of the graph and the lines between them, in a frame that scrolls both ways. */
export const SwarmGraphCanvas = memo(function SwarmGraphCanvas({
  layout,
  cards,
  visibleEdges,
  badges,
  focus,
  maxHeight,
  theme,
  styles,
  onToggleFocus,
}: SwarmGraphCanvasProps) {
  // The lines and the arrowheads are in two layers, but an edge has the same color in both.
  const drawnEdges = visibleEdges
    .filter((edge) => !edge.geometry.isDegenerate)
    .map((edge) => ({
      edge,
      stroke: resolveEdgeStrokeStyle(
        edge,
        focus.edgeRoles[edge.id] ?? "normal",
        theme,
      ),
    }));

  return (
    <View style={styles.canvasFrame}>
      <ScrollView
        style={{ maxHeight }}
        contentContainerStyle={styles.verticalScrollContent}
        nestedScrollEnabled
        removeClippedSubviews={false}
        testID="swarm-graph-vertical-scroll"
      >
        <ScrollView
          horizontal
          nestedScrollEnabled
          removeClippedSubviews={false}
          contentContainerStyle={styles.horizontalScrollContent}
          testID="swarm-graph-horizontal-scroll"
        >
          <View
            style={[
              styles.canvas,
              {
                width: layout.canvasWidth,
                height: layout.canvasHeight,
              },
            ]}
            removeClippedSubviews={false}
            testID="swarm-graph-canvas"
          >
            {/* Layer 1: Edge Shafts */}
            <View
              pointerEvents="none"
              removeClippedSubviews={false}
              style={styles.overlayLayer}
              testID="swarm-graph-lines-layer"
            >
              {drawnEdges.map(({ edge, stroke }) =>
                edge.geometry.shaft.length > 0 ? (
                  <GraphSegment
                    key={`line:${edge.id}`}
                    testID={`swarm-graph-line-${edge.id}`}
                    segment={edge.geometry.shaft}
                    color={stroke.color}
                    opacity={stroke.opacity}
                    isSharedTask={edge.kind === "co_participation"}
                  />
                ) : null,
              )}
            </View>

            {/* Layer 2: Edge Arrowheads */}
            <View
              pointerEvents="none"
              removeClippedSubviews={false}
              style={styles.overlayLayer}
              testID="swarm-graph-arrows-layer"
            >
              {/* One flat list, so that an arrowhead keeps its view when the edges change order. */}
              {drawnEdges.flatMap(({ edge, stroke }) =>
                edge.geometry.arrowSegments.map((segment, index) =>
                  segment.length > 0 ? (
                    <GraphSegment
                      key={`arrow:${edge.id}:${index}`}
                      testID={`swarm-graph-arrow-${edge.id}-${index}`}
                      segment={segment}
                      color={stroke.color}
                      opacity={stroke.opacity}
                    />
                  ) : null,
                ),
              )}
            </View>

            {/* Layer 3: Count Badges */}
            <View
              pointerEvents="none"
              removeClippedSubviews={false}
              style={styles.overlayLayer}
              testID="swarm-graph-badges-layer"
            >
              {badges.map((badge) => {
                const role = focus.edgeRoles[badge.edgeId] ?? "normal";
                return (
                  <GraphBadge
                    key={`badge:${badge.edgeId}`}
                    badge={badge}
                    isHighlighted={
                      focus.active && role !== "dimmed" && role !== "normal"
                    }
                    isDimmed={role === "dimmed"}
                    styles={styles}
                  />
                );
              })}
            </View>

            {/* Layer 4: Interactive Node Capsules */}
            <View style={styles.overlayLayer} testID="swarm-graph-nodes-layer">
              {cards.map((card) => (
                <GraphNode
                  key={`node:${card.node.id}`}
                  card={card}
                  focusRole={focus.nodeRoles[card.node.id] ?? "normal"}
                  theme={theme}
                  styles={styles}
                  onToggleFocus={onToggleFocus}
                />
              ))}
            </View>
          </View>
        </ScrollView>
      </ScrollView>
    </View>
  );
});
