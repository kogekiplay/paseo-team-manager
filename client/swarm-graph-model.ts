/**
 * Deterministic, pure TypeScript topology & geometry engine for the v0.20.0
 * React Native Swarm Relationship Graph (Blueprint Section 6.1–6.7).
 *
 * Hard invariants:
 * - Zero React, DOM, SVG, Canvas, timers, randomness, or wall-clock dependencies.
 * - Inputs are never mutated; identical inputs always yield deeply identical outputs.
 * - Node coordinates depend ONLY on hierarchy/identity structure and viewport width -
 *   never on node title, status, badge counts, input array order, or active focus.
 * - Reporting lines, messages, and shared tasks come from separate sources. Shared
 *   tasks never add to message counts, make a message edge bidirectional, or count
 *   as upstream/downstream.
 */

import type { SwarmCoParticipationEdge } from "../shared/contracts.ts";

export type SwarmGraphRoleKind = "commander" | "lead" | "worker" | "helper";

export type SwarmGraphNodeTier = "root" | "depth1" | "depth2" | "fallback";

export type SwarmGraphAnomalyReason =
  | "cycle"
  | "orphan"
  | "missing_parent"
  | "depth_exceeded"
  | "invalid_parent";

export type SwarmGraphEdgeKind =
  | "hierarchy"
  | "peer_wake"
  | "message"
  | "dependency"
  | "contract"
  | "blocker"
  | "co_participation";

/** What the relationship filter offers. Values match the `graph.relation.*` locale keys. */
export const SWARM_GRAPH_RELATIONS = [
  "parent",
  "message",
  "coParticipation",
] as const;
export type SwarmGraphRelation = (typeof SWARM_GRAPH_RELATIONS)[number];

export type SwarmGraphLane = "center" | "positive" | "negative";

export type SwarmGraphEdgePriorityBucket =
  | "focus_incident"
  | "node_strongest"
  | "root_lead"
  | "frequency_recency";

export type SwarmGraphDensityTierId = "1-10" | "11-30" | "31-64" | "65-129";

export type SwarmGraphBadgeOverflowReason =
  | "collision"
  | "budget_exceeded"
  | "degenerate_edge";

export type SwarmGraphFocusMode = "direct" | "transitive";

export type SwarmGraphFocusNodeRole =
  | "focused"
  | "upstream"
  | "downstream"
  | "both"
  | "co_participant"
  | "dimmed"
  | "normal";

export type SwarmGraphFocusEdgeRole =
  | "incoming"
  | "outgoing"
  | "upstream"
  | "downstream"
  | "co_participation"
  | "dimmed"
  | "normal";

export interface SwarmGraphPoint {
  readonly x: number;
  readonly y: number;
}

export interface SwarmGraphRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SwarmGraphLayoutConfig {
  readonly nodeWidth: number;
  readonly rootNodeWidth: number;
  readonly nodeHeight: number;
  readonly gapX: number;
  readonly gapY: number;
  readonly padding: number;
  readonly minColumns: number;
  readonly maxColumns: number;
}

export interface SwarmGraphDensityBudget {
  readonly tier: SwarmGraphDensityTierId;
  readonly minNodes: number;
  readonly maxNodes: number;
  readonly maxVisibleEdges: number;
  readonly maxVisibleBadges: number;
}

export const SWARM_GRAPH_DEFAULT_NODE_WIDTH = 160;
export const SWARM_GRAPH_DEFAULT_ROOT_NODE_WIDTH = 196;
export const SWARM_GRAPH_DEFAULT_NODE_HEIGHT = 46;
export const SWARM_GRAPH_DEFAULT_GAP_X = 28;
export const SWARM_GRAPH_DEFAULT_GAP_Y = 64;
export const SWARM_GRAPH_DEFAULT_PADDING = 24;
export const SWARM_GRAPH_MIN_COLUMNS = 2;
export const SWARM_GRAPH_MAX_COLUMNS = 6;

export const SWARM_GRAPH_DEFAULT_LAYOUT_CONFIG: Readonly<SwarmGraphLayoutConfig> =
  Object.freeze({
    nodeWidth: SWARM_GRAPH_DEFAULT_NODE_WIDTH,
    rootNodeWidth: SWARM_GRAPH_DEFAULT_ROOT_NODE_WIDTH,
    nodeHeight: SWARM_GRAPH_DEFAULT_NODE_HEIGHT,
    gapX: SWARM_GRAPH_DEFAULT_GAP_X,
    gapY: SWARM_GRAPH_DEFAULT_GAP_Y,
    padding: SWARM_GRAPH_DEFAULT_PADDING,
    minColumns: SWARM_GRAPH_MIN_COLUMNS,
    maxColumns: SWARM_GRAPH_MAX_COLUMNS,
  });

export const SWARM_GRAPH_DEFAULT_STROKE_WIDTH = 1.5;
export const SWARM_GRAPH_ARROW_CLEARANCE = 4;
export const SWARM_GRAPH_ARROW_HEAD_LENGTH = 7;
export const SWARM_GRAPH_ARROW_HEAD_ANGLE_DEG = 28;
export const SWARM_GRAPH_BIDIRECTIONAL_LANE_OFFSET = 5;
export const SWARM_GRAPH_BIDIRECTIONAL_BADGE_T = Object.freeze({
  positive: 0.42,
  negative: 0.58,
} as const);
export const SWARM_GRAPH_BADGE_CANDIDATE_T: readonly number[] = Object.freeze([
  0.5, 0.42, 0.58, 0.33, 0.67,
]);
export const SWARM_GRAPH_DEFAULT_BADGE_WIDTH = 56;
export const SWARM_GRAPH_DEFAULT_BADGE_HEIGHT = 20;
export const SWARM_GRAPH_DEFAULT_BADGE_CLEARANCE = 4;

export const SWARM_GRAPH_DENSITY_TIERS: readonly SwarmGraphDensityBudget[] =
  Object.freeze([
    Object.freeze({
      tier: "1-10",
      minNodes: 1,
      maxNodes: 10,
      maxVisibleEdges: 36,
      maxVisibleBadges: 24,
    }),
    Object.freeze({
      tier: "11-30",
      minNodes: 11,
      maxNodes: 30,
      maxVisibleEdges: 60,
      maxVisibleBadges: 32,
    }),
    Object.freeze({
      tier: "31-64",
      minNodes: 31,
      maxNodes: 64,
      maxVisibleEdges: 72,
      maxVisibleBadges: 24,
    }),
    Object.freeze({
      tier: "65-129",
      minNodes: 65,
      maxNodes: 129,
      maxVisibleEdges: 96,
      maxVisibleBadges: 24,
    }),
  ]);

export interface SwarmGraphNodeInput {
  readonly id: string;
  readonly agentId?: string | null;
  readonly taskId?: string | null;
  readonly roleId?: string | null;
  readonly roleKind: SwarmGraphRoleKind;
  readonly depth?: number | null;
  readonly parentId?: string | null;
  readonly title?: string | null;
  readonly status?: string | null;
  readonly isRoot?: boolean;
  readonly isActive?: boolean;
  readonly isBlocked?: boolean;
  readonly badgeCount?: number;
  readonly worktreeBranch?: string | null;
}

export interface SwarmGraphLayoutNode extends SwarmGraphRect {
  readonly id: string;
  readonly agentId: string | null;
  readonly taskId: string | null;
  readonly roleId: string | null;
  readonly roleKind: SwarmGraphRoleKind;
  readonly parentId: string | null;
  readonly resolvedParentId: string | null;
  readonly tier: SwarmGraphNodeTier;
  readonly depth: number;
  readonly anomalyReason: SwarmGraphAnomalyReason | null;
  readonly title: string | null;
  readonly status: string | null;
  readonly isRoot: boolean;
  readonly isActive: boolean;
  readonly isBlocked: boolean;
  readonly badgeCount: number;
  readonly worktreeBranch: string | null;
  readonly centerX: number;
  readonly centerY: number;
  readonly rowIndex: number;
  readonly columnIndex: number;
  readonly groupKey: string;
}

export interface SwarmGraphLayoutRow {
  readonly rowIndex: number;
  readonly tier: SwarmGraphNodeTier;
  readonly groupKey: string;
  readonly parentId: string | null;
  readonly y: number;
  readonly height: number;
  readonly nodeIds: readonly string[];
}

export interface SwarmGraphLayoutResult {
  readonly config: SwarmGraphLayoutConfig;
  readonly viewportWidth: number;
  readonly columns: number;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly rootNodeId: string | null;
  readonly nodes: readonly SwarmGraphLayoutNode[];
  readonly nodeById: ReadonlyMap<string, SwarmGraphLayoutNode>;
  readonly rows: readonly SwarmGraphLayoutRow[];
  readonly fallbackNodeIds: readonly string[];
}

export interface SwarmGraphEdgeInput {
  readonly id?: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly kind?: SwarmGraphEdgeKind;
  readonly count?: number;
  readonly weight?: number;
  readonly lastSeq?: number;
  readonly lastAtMs?: number;
  readonly label?: string | null;
  readonly badgeWidth?: number;
  readonly badgeHeight?: number;
}

/** One undirected line per pair of members, however many tasks they share. */
export interface SwarmGraphCoParticipationEdge extends SwarmGraphEdgeInput {
  readonly id: string;
  readonly kind: "co_participation";
  /** Number of shared tasks. Never a message count. */
  readonly count: number;
  readonly sharedTaskIds: readonly string[];
  readonly claimIds: readonly string[];
}

/** The three edge sources, kept apart so each can be counted and filtered on its own. */
export interface SwarmGraphRelationEdges {
  readonly parent: readonly SwarmGraphEdgeInput[];
  readonly message: readonly SwarmGraphEdgeInput[];
  readonly coParticipation: readonly SwarmGraphCoParticipationEdge[];
}

export interface SwarmGraphTopology {
  /** Changes only when the layout has to be computed again. */
  readonly key: string;
  /** The nodes to pass to `layoutSwarmGraph`. */
  readonly nodes: readonly SwarmGraphNodeInput[];
}

export interface SwarmGraphNormalizedEdge {
  readonly id: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly kind: SwarmGraphEdgeKind;
  readonly count: number;
  readonly weight: number;
  readonly lastSeq: number;
  readonly lastAtMs: number;
  readonly label: string | null;
  readonly badgeWidth: number | null;
  readonly badgeHeight: number | null;
  readonly bidirectional: boolean;
}

export interface SwarmEdgeGeometryOptions {
  /** False draws a plain line, without arrowheads or the gap in front of them. */
  readonly directed?: boolean;
  readonly bidirectional?: boolean;
  readonly thickness?: number;
  readonly arrowClearance?: number;
  readonly arrowHeadLength?: number;
  readonly arrowHeadAngleDeg?: number;
  readonly bidirectionalLaneOffset?: number;
}

export interface SwarmGraphRotatedSegment {
  readonly start: SwarmGraphPoint;
  readonly end: SwarmGraphPoint;
  readonly midpoint: SwarmGraphPoint;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly length: number;
  readonly angleDeg: number;
}

export interface SwarmGraphEdgeGeometry {
  readonly sourceId: string;
  readonly targetId: string;
  readonly isDegenerate: boolean;
  readonly bidirectional: boolean;
  readonly lane: SwarmGraphLane;
  readonly laneOffsetPx: number;
  readonly canonicalNormal: SwarmGraphPoint;
  readonly start: SwarmGraphPoint;
  readonly end: SwarmGraphPoint;
  readonly targetBoundary: SwarmGraphPoint;
  readonly canonicalStart: SwarmGraphPoint;
  readonly canonicalEnd: SwarmGraphPoint;
  readonly preferredBadgeT: number;
  readonly badgeAnchorPoint: SwarmGraphPoint;
  readonly shaft: SwarmGraphRotatedSegment;
  readonly arrowSegments: readonly SwarmGraphRotatedSegment[];
  readonly arrowClearance: number;
  readonly thickness: number;
}

export interface SwarmGraphComputedEdge extends SwarmGraphNormalizedEdge {
  readonly geometry: SwarmGraphEdgeGeometry;
}

export interface SwarmGraphCrossRowHint {
  readonly edgeId: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly crossedNodeIds: readonly string[];
  readonly crossesIntermediateRow: boolean;
  readonly keptVisible: boolean;
  readonly demoted: boolean;
}

export interface SwarmGraphSelectedEdge extends SwarmGraphComputedEdge {
  readonly priorityBucket: SwarmGraphEdgePriorityBucket;
  readonly priorityRank: number;
  readonly crossesIntermediateNode: boolean;
  readonly crossesIntermediateRow: boolean;
  readonly crossedNodeIds: readonly string[];
  readonly demotedByCrossing: boolean;
}

export interface SelectVisibleSwarmEdgesOptions {
  readonly focusNodeId?: string | null;
  readonly budget?: Partial<
    Pick<SwarmGraphDensityBudget, "maxVisibleEdges" | "maxVisibleBadges">
  >;
}

export interface SwarmGraphEdgeSelectionResult {
  readonly budget: SwarmGraphDensityBudget;
  readonly visibleEdges: readonly SwarmGraphSelectedEdge[];
  readonly hiddenEdges: readonly SwarmGraphSelectedEdge[];
  readonly hiddenEdgeCount: number;
  readonly crossRowCrossingHints: readonly SwarmGraphCrossRowHint[];
  readonly crossRowDemotedCount: number;
}

export interface SwarmGraphBadgePlacementOptions {
  readonly maxVisibleBadges?: number;
  readonly candidateTs?: readonly number[];
  readonly defaultBadgeWidth?: number;
  readonly defaultBadgeHeight?: number;
  readonly clearancePadding?: number;
  readonly canvasBounds?: {
    readonly width: number;
    readonly height: number;
  };
}

export interface SwarmGraphPlacedBadge {
  readonly edgeId: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly label: string;
  readonly t: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly candidateIndex: number;
}

export interface SwarmGraphDetailOnlyEdge {
  readonly edgeId: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly label: string;
  readonly reason: SwarmGraphBadgeOverflowReason;
}

export interface SwarmGraphBadgePlacementResult {
  readonly badges: readonly SwarmGraphPlacedBadge[];
  readonly detailOnlyEdges: readonly SwarmGraphDetailOnlyEdge[];
  readonly detailOnlyEdgeIds: readonly string[];
  readonly maxVisibleBadges: number;
  readonly collisionSkippedCount: number;
  readonly budgetSkippedCount: number;
}

export interface ResolveGraphFocusOptions {
  readonly mode?: SwarmGraphFocusMode;
}

export interface SwarmGraphFocusResolution {
  readonly active: boolean;
  readonly mode: SwarmGraphFocusMode;
  readonly focusNodeId: string | null;
  readonly upstreamNodeIds: readonly string[];
  readonly downstreamNodeIds: readonly string[];
  readonly transitiveUpstreamNodeIds: readonly string[];
  readonly transitiveDownstreamNodeIds: readonly string[];
  readonly incomingEdgeIds: readonly string[];
  readonly outgoingEdgeIds: readonly string[];
  readonly incidentEdgeIds: readonly string[];
  readonly transitiveUpstreamEdgeIds: readonly string[];
  readonly transitiveDownstreamEdgeIds: readonly string[];
  /** Members that share a task with the focused one. Not part of upstream or downstream. */
  readonly coParticipantNodeIds: readonly string[];
  readonly coParticipationEdgeIds: readonly string[];
  readonly highlightedNodeIds: readonly string[];
  readonly highlightedEdgeIds: readonly string[];
  readonly dimmedNodeIds: readonly string[];
  readonly dimmedEdgeIds: readonly string[];
  readonly nodeRoles: Readonly<Record<string, SwarmGraphFocusNodeRole>>;
  readonly edgeRoles: Readonly<Record<string, SwarmGraphFocusEdgeRole>>;
}

export interface BuildSwarmGraphModelInput {
  readonly nodes: readonly SwarmGraphNodeInput[];
  readonly edges: readonly SwarmGraphEdgeInput[];
  readonly viewportWidth: number;
  readonly focusNodeId?: string | null;
  readonly focusMode?: SwarmGraphFocusMode;
  readonly layout?: Partial<SwarmGraphLayoutConfig>;
  readonly geometry?: Partial<SwarmEdgeGeometryOptions>;
  readonly badge?: Partial<SwarmGraphBadgePlacementOptions>;
  readonly budgetOverride?: Partial<
    Pick<SwarmGraphDensityBudget, "maxVisibleEdges" | "maxVisibleBadges">
  >;
}

export interface SwarmGraphModel {
  readonly layout: SwarmGraphLayoutResult;
  readonly nodes: readonly SwarmGraphLayoutNode[];
  readonly allEdges: readonly SwarmGraphComputedEdge[];
  readonly visibleEdges: readonly SwarmGraphSelectedEdge[];
  readonly hiddenEdges: readonly SwarmGraphSelectedEdge[];
  readonly hiddenEdgeCount: number;
  readonly droppedEdgeCount: number;
  readonly budget: SwarmGraphDensityBudget;
  readonly crossRowCrossingHints: readonly SwarmGraphCrossRowHint[];
  readonly crossRowDemotedCount: number;
  readonly badges: readonly SwarmGraphPlacedBadge[];
  readonly detailOnlyEdges: readonly SwarmGraphDetailOnlyEdge[];
  readonly detailOnlyEdgeIds: readonly string[];
  readonly focus: SwarmGraphFocusResolution;
}

const EPS = 1e-9;

const ROLE_KIND_ORDER: Readonly<Record<SwarmGraphRoleKind, number>> =
  Object.freeze({
    commander: 0,
    lead: 1,
    worker: 2,
    helper: 3,
  });

const TIER_ORDER: Readonly<Record<SwarmGraphNodeTier, number>> = Object.freeze({
  root: 0,
  depth1: 1,
  depth2: 2,
  fallback: 3,
});

const PRIORITY_BUCKET_ORDER: Readonly<
  Record<SwarmGraphEdgePriorityBucket, number>
> = Object.freeze({
  focus_incident: 1,
  node_strongest: 2,
  root_lead: 3,
  frequency_recency: 4,
});

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function compareAscii(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareNullableId(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return compareAscii(a, b);
}

function normalizeOptionalId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizePositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function sanitizeNonNegative(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function resolveLayoutConfig(
  overrides?: Partial<SwarmGraphLayoutConfig>,
): SwarmGraphLayoutConfig {
  const minColumns = Math.max(
    1,
    Math.trunc(
      sanitizePositive(
        overrides?.minColumns,
        SWARM_GRAPH_DEFAULT_LAYOUT_CONFIG.minColumns,
      ),
    ),
  );
  const maxColumns = Math.max(
    minColumns,
    Math.trunc(
      sanitizePositive(
        overrides?.maxColumns,
        SWARM_GRAPH_DEFAULT_LAYOUT_CONFIG.maxColumns,
      ),
    ),
  );
  return {
    nodeWidth: sanitizePositive(
      overrides?.nodeWidth,
      SWARM_GRAPH_DEFAULT_LAYOUT_CONFIG.nodeWidth,
    ),
    rootNodeWidth: sanitizePositive(
      overrides?.rootNodeWidth,
      SWARM_GRAPH_DEFAULT_LAYOUT_CONFIG.rootNodeWidth,
    ),
    nodeHeight: sanitizePositive(
      overrides?.nodeHeight,
      SWARM_GRAPH_DEFAULT_LAYOUT_CONFIG.nodeHeight,
    ),
    gapX: sanitizeNonNegative(
      overrides?.gapX,
      SWARM_GRAPH_DEFAULT_LAYOUT_CONFIG.gapX,
    ),
    gapY: sanitizeNonNegative(
      overrides?.gapY,
      SWARM_GRAPH_DEFAULT_LAYOUT_CONFIG.gapY,
    ),
    padding: sanitizeNonNegative(
      overrides?.padding,
      SWARM_GRAPH_DEFAULT_LAYOUT_CONFIG.padding,
    ),
    minColumns,
    maxColumns,
  };
}

/**
 * Computes responsive grid column count:
 * `clamp(floor((viewportWidth - 2 * padding + gapX) / (nodeWidth + gapX)), minColumns, maxColumns)`.
 */
export function computeSwarmGraphColumns(
  viewportWidth: number,
  overrides?: Partial<SwarmGraphLayoutConfig>,
): number {
  const config = resolveLayoutConfig(overrides);
  if (!Number.isFinite(viewportWidth)) {
    return config.minColumns;
  }
  const raw = Math.floor(
    (viewportWidth - 2 * config.padding + config.gapX) /
      (config.nodeWidth + config.gapX),
  );
  return clamp(raw, config.minColumns, config.maxColumns);
}

/**
 * Resolves the 4-tier density budget by node count:
 * 1-10 -> (36 / 24), 11-30 -> (60 / 32), 31-64 -> (72 / 24), 65-129+ -> (96 / 24).
 */
export function resolveSwarmGraphDensityBudget(
  nodeCount: number,
): SwarmGraphDensityBudget {
  const safeCount = Number.isFinite(nodeCount)
    ? Math.max(0, Math.trunc(nodeCount))
    : 0;
  if (safeCount <= 10) return SWARM_GRAPH_DENSITY_TIERS[0];
  if (safeCount <= 30) return SWARM_GRAPH_DENSITY_TIERS[1];
  if (safeCount <= 64) return SWARM_GRAPH_DENSITY_TIERS[2];
  return SWARM_GRAPH_DENSITY_TIERS[3];
}

interface NormalizedNodeRecord {
  readonly id: string;
  readonly agentId: string | null;
  readonly taskId: string | null;
  readonly roleId: string | null;
  readonly roleKind: SwarmGraphRoleKind;
  readonly declaredDepth: number | null;
  readonly parentId: string | null;
  readonly title: string | null;
  readonly status: string | null;
  readonly isRootFlag: boolean;
  readonly isActive: boolean;
  readonly isBlocked: boolean;
  readonly badgeCount: number;
  readonly worktreeBranch: string | null;
}

interface ClassifiedNode {
  readonly record: NormalizedNodeRecord;
  readonly tier: SwarmGraphNodeTier;
  readonly depth: number;
  readonly resolvedParentId: string | null;
  readonly anomalyReason: SwarmGraphAnomalyReason | null;
}

function normalizeNodeInput(
  input: SwarmGraphNodeInput,
): NormalizedNodeRecord | null {
  const id = normalizeOptionalId(input.id);
  if (!id) return null;
  const agentId =
    input.agentId === undefined ? id : normalizeOptionalId(input.agentId);
  const taskId = normalizeOptionalId(input.taskId);
  const roleId = normalizeOptionalId(input.roleId);
  const parentId = normalizeOptionalId(input.parentId);
  const declaredDepth =
    typeof input.depth === "number" && Number.isFinite(input.depth)
      ? Math.trunc(input.depth)
      : null;
  const title =
    typeof input.title === "string" && input.title.trim().length > 0
      ? input.title
      : null;
  const status =
    typeof input.status === "string" && input.status.trim().length > 0
      ? input.status
      : null;
  const badgeCount =
    typeof input.badgeCount === "number" &&
    Number.isFinite(input.badgeCount) &&
    input.badgeCount > 0
      ? Math.trunc(input.badgeCount)
      : 0;
  return {
    id,
    agentId,
    taskId,
    roleId,
    roleKind: input.roleKind,
    declaredDepth,
    parentId,
    title,
    status,
    isRootFlag: input.isRoot === true,
    isActive: input.isActive === true,
    isBlocked: input.isBlocked === true,
    badgeCount,
    worktreeBranch: normalizeOptionalId(input.worktreeBranch),
  };
}

function compareStructuralNodeIdentity(
  a: NormalizedNodeRecord,
  b: NormalizedNodeRecord,
): number {
  const roleDiff = ROLE_KIND_ORDER[a.roleKind] - ROLE_KIND_ORDER[b.roleKind];
  if (roleDiff !== 0) return roleDiff;
  const taskDiff = compareNullableId(a.taskId, b.taskId);
  if (taskDiff !== 0) return taskDiff;
  const agentDiff = compareNullableId(a.agentId, b.agentId);
  if (agentDiff !== 0) return agentDiff;
  return compareAscii(a.id, b.id);
}

function selectPrimaryRootId(
  records: readonly NormalizedNodeRecord[],
): string | null {
  const candidates = records.filter(
    (node) =>
      node.parentId === null &&
      (node.isRootFlag ||
        (node.roleKind === "commander" &&
          (node.declaredDepth === null || node.declaredDepth === 0)) ||
        node.declaredDepth === 0),
  );
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const flagDiff = (a.isRootFlag ? 0 : 1) - (b.isRootFlag ? 0 : 1);
    if (flagDiff !== 0) return flagDiff;
    const cmdDiff =
      (a.roleKind === "commander" ? 0 : 1) -
      (b.roleKind === "commander" ? 0 : 1);
    if (cmdDiff !== 0) return cmdDiff;
    return compareStructuralNodeIdentity(a, b);
  });
  return sorted[0].id;
}

function classifyNodes(
  records: readonly NormalizedNodeRecord[],
): {
  readonly rootId: string | null;
  readonly classified: readonly ClassifiedNode[];
} {
  const byId = new Map<string, NormalizedNodeRecord>();
  for (const record of records) {
    if (!byId.has(record.id)) {
      byId.set(record.id, record);
    }
  }
  const uniqueRecords = [...byId.values()];
  const rootId = selectPrimaryRootId(uniqueRecords);

  const cycleNodeIds = new Set<string>();
  const visitState = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done

  for (const record of uniqueRecords) {
    if (visitState.has(record.id)) continue;
    const pathStack: string[] = [];
    const indexInStack = new Map<string, number>();
    let currentId: string | null = record.id;

    while (currentId !== null) {
      if (currentId === rootId) {
        break;
      }
      const existingState = visitState.get(currentId);
      if (existingState === 2) {
        if (cycleNodeIds.has(currentId)) {
          for (const idOnPath of pathStack) {
            cycleNodeIds.add(idOnPath);
          }
        }
        break;
      }
      const loopStart = indexInStack.get(currentId);
      if (loopStart !== undefined) {
        for (const idOnPath of pathStack) {
          cycleNodeIds.add(idOnPath);
        }
        break;
      }

      const currentNode = byId.get(currentId);
      if (!currentNode) break;
      visitState.set(currentId, 1);
      indexInStack.set(currentId, pathStack.length);
      pathStack.push(currentId);
      currentId = currentNode.parentId;
    }

    for (const idOnPath of pathStack) {
      visitState.set(idOnPath, 2);
    }
  }

  const classifiedById = new Map<string, ClassifiedNode>();

  if (rootId !== null) {
    const rootRecord = byId.get(rootId)!;
    // If the designated root has a self-loop or parent cycle, treat root itself as root only if parentId === null,
    // otherwise root still anchors only when acyclic.
    if (rootRecord.parentId === rootId) {
      classifiedById.set(rootId, {
        record: rootRecord,
        tier: "fallback",
        depth: 3,
        resolvedParentId: null,
        anomalyReason: "cycle",
      });
    } else {
      classifiedById.set(rootId, {
        record: rootRecord,
        tier: "root",
        depth: 0,
        resolvedParentId: null,
        anomalyReason: null,
      });
    }
  }

  const validRootId =
    rootId !== null && classifiedById.get(rootId)?.tier === "root"
      ? rootId
      : null;

  // Pass 1: Depth 1 (direct Lead / Worker children of valid Root)
  for (const record of uniqueRecords) {
    if (classifiedById.has(record.id)) continue;
    if (cycleNodeIds.has(record.id)) {
      classifiedById.set(record.id, {
        record,
        tier: "fallback",
        depth: 3,
        resolvedParentId: null,
        anomalyReason: "cycle",
      });
      continue;
    }
    if (validRootId === null) {
      classifiedById.set(record.id, {
        record,
        tier: "fallback",
        depth: 3,
        resolvedParentId: null,
        anomalyReason:
          record.parentId !== null && !byId.has(record.parentId)
            ? "missing_parent"
            : "orphan",
      });
      continue;
    }
    if (record.parentId === null) {
      classifiedById.set(record.id, {
        record,
        tier: "fallback",
        depth: 3,
        resolvedParentId: null,
        anomalyReason: "orphan",
      });
      continue;
    }
    if (!byId.has(record.parentId)) {
      classifiedById.set(record.id, {
        record,
        tier: "fallback",
        depth: 3,
        resolvedParentId: null,
        anomalyReason: "missing_parent",
      });
      continue;
    }
    if (record.parentId === validRootId) {
      const validDepth1Role =
        record.roleKind === "lead" || record.roleKind === "worker";
      const validDeclaredDepth =
        record.declaredDepth === null || record.declaredDepth === 1;
      if (validDepth1Role && validDeclaredDepth) {
        classifiedById.set(record.id, {
          record,
          tier: "depth1",
          depth: 1,
          resolvedParentId: validRootId,
          anomalyReason: null,
        });
      } else {
        classifiedById.set(record.id, {
          record,
          tier: "fallback",
          depth: 3,
          resolvedParentId: null,
          anomalyReason: "invalid_parent",
        });
      }
    }
  }

  // Pass 2: Depth 2 (Helpers whose parent is a valid Depth 1 Lead)
  // Snapshot depth1 ids first so Pass 2 never depends on input iteration order.
  const depth1ClassifiedById = new Map<string, ClassifiedNode>();
  for (const [id, cls] of classifiedById) {
    if (cls.tier === "depth1") {
      depth1ClassifiedById.set(id, cls);
    }
  }
  for (const record of uniqueRecords) {
    if (classifiedById.has(record.id)) continue;
    const parentId = record.parentId;
    if (parentId === null) {
      classifiedById.set(record.id, {
        record,
        tier: "fallback",
        depth: 3,
        resolvedParentId: null,
        anomalyReason: "orphan",
      });
      continue;
    }
    const parentClassified = depth1ClassifiedById.get(parentId);
    if (!parentClassified) {
      // Parent is depth2, deeper, or fallback -> resolved in Pass 3
      continue;
    }
    if (
      parentClassified.record.roleKind === "lead" &&
      record.roleKind === "helper" &&
      (record.declaredDepth === null || record.declaredDepth === 2)
    ) {
      classifiedById.set(record.id, {
        record,
        tier: "depth2",
        depth: 2,
        resolvedParentId: parentId,
        anomalyReason: null,
      });
    } else {
      classifiedById.set(record.id, {
        record,
        tier: "fallback",
        depth: 3,
        resolvedParentId: null,
        anomalyReason: "invalid_parent",
      });
    }
  }

  // Pass 3: Remaining nodes (depth >= 3 or children of fallback/depth2 nodes)
  for (const record of uniqueRecords) {
    if (classifiedById.has(record.id)) continue;
    const parentId = record.parentId;
    let reason: SwarmGraphAnomalyReason = "invalid_parent";
    if (parentId === null) {
      reason = "orphan";
    } else if (!byId.has(parentId)) {
      reason = "missing_parent";
    } else {
      // Walk up parent chain to see if it reaches valid root at depth >= 3
      let depthCount = 0;
      let cursor: string | null = parentId;
      const seen = new Set<string>([record.id]);
      while (cursor !== null && !seen.has(cursor)) {
        seen.add(cursor);
        depthCount += 1;
        if (cursor === validRootId) {
          reason = depthCount > 2 ? "depth_exceeded" : "invalid_parent";
          break;
        }
        const parentCls = classifiedById.get(cursor);
        if (parentCls?.tier === "depth2") {
          reason = "depth_exceeded";
          break;
        }
        cursor = byId.get(cursor)?.parentId ?? null;
      }
    }
    classifiedById.set(record.id, {
      record,
      tier: "fallback",
      depth: 3,
      resolvedParentId: null,
      anomalyReason: reason,
    });
  }

  return {
    rootId: validRootId,
    classified: [...classifiedById.values()],
  };
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

/**
 * Deterministic hierarchical topology layout for the Swarm Graph:
 * - Root centered at top row (width 196, height 46).
 * - Depth 1 (Leads & direct Workers) placed below Root, stably sorted by
 *   `(tier -> parentOrder -> roleKind -> taskId -> agentId -> id)`.
 * - Depth 2 Helpers grouped by parent Lead with per-group row wrapping.
 * - Cycles, orphans, missing parents, and invalid/too-deep parents placed in
 *   isolated fallback rows at the bottom.
 * - Coordinates are strictly invariant to title, status, focus, and input order.
 */
export function layoutSwarmGraph(
  nodes: readonly SwarmGraphNodeInput[],
  viewportWidth: number,
  configOverrides?: Partial<SwarmGraphLayoutConfig>,
): SwarmGraphLayoutResult {
  const config = resolveLayoutConfig(configOverrides);
  const safeViewportWidth =
    Number.isFinite(viewportWidth) && viewportWidth > 0
      ? viewportWidth
      : config.nodeWidth * config.minColumns +
        config.gapX * (config.minColumns - 1) +
        2 * config.padding;
  const columns = computeSwarmGraphColumns(safeViewportWidth, config);

  const normalizedRecords: NormalizedNodeRecord[] = [];
  for (const input of nodes) {
    const normalized = normalizeNodeInput(input);
    if (normalized) {
      normalizedRecords.push(normalized);
    }
  }

  const gridWidth =
    columns * config.nodeWidth + Math.max(0, columns - 1) * config.gapX;
  const canvasWidth = Math.max(
    safeViewportWidth,
    gridWidth + 2 * config.padding,
    config.rootNodeWidth + 2 * config.padding,
  );

  if (normalizedRecords.length === 0) {
    return {
      config,
      viewportWidth: safeViewportWidth,
      columns,
      canvasWidth,
      canvasHeight: 2 * config.padding,
      rootNodeId: null,
      nodes: [],
      nodeById: new Map(),
      rows: [],
      fallbackNodeIds: [],
    };
  }

  const { rootId, classified } = classifyNodes(normalizedRecords);

  const rootItems = classified.filter((item) => item.tier === "root");
  const depth1Items = classified
    .filter((item) => item.tier === "depth1")
    .sort((a, b) => compareStructuralNodeIdentity(a.record, b.record));

  const depth1OrderById = new Map<string, number>();
  depth1Items.forEach((item, index) => {
    depth1OrderById.set(item.record.id, index);
  });

  const depth2Items = classified
    .filter((item) => item.tier === "depth2")
    .sort((a, b) => {
      const parentOrderA =
        a.resolvedParentId !== null
          ? (depth1OrderById.get(a.resolvedParentId) ?? Number.MAX_SAFE_INTEGER)
          : Number.MAX_SAFE_INTEGER;
      const parentOrderB =
        b.resolvedParentId !== null
          ? (depth1OrderById.get(b.resolvedParentId) ?? Number.MAX_SAFE_INTEGER)
          : Number.MAX_SAFE_INTEGER;
      if (parentOrderA !== parentOrderB) return parentOrderA - parentOrderB;
      return compareStructuralNodeIdentity(a.record, b.record);
    });

  const fallbackItems = classified
    .filter((item) => item.tier === "fallback")
    .sort((a, b) => {
      const tierDiff = TIER_ORDER[a.tier] - TIER_ORDER[b.tier];
      if (tierDiff !== 0) return tierDiff;
      return compareStructuralNodeIdentity(a.record, b.record);
    });

  const placedNodes: SwarmGraphLayoutNode[] = [];
  const nodeById = new Map<string, SwarmGraphLayoutNode>();
  const rows: SwarmGraphLayoutRow[] = [];

  let cursorY = config.padding;
  let rowIndex = 0;

  const placeRow = (params: {
    readonly items: readonly ClassifiedNode[];
    readonly tier: SwarmGraphNodeTier;
    readonly groupKey: string;
    readonly parentId: string | null;
    readonly anchorCenterX?: number;
  }): void => {
    const { items, tier, groupKey, parentId, anchorCenterX } = params;
    if (items.length === 0) return;

    const itemWidth =
      tier === "root" ? config.rootNodeWidth : config.nodeWidth;
    const rowWidth =
      items.length * itemWidth + Math.max(0, items.length - 1) * config.gapX;
    const minStartX = config.padding;
    const maxStartX = Math.max(
      minStartX,
      canvasWidth - config.padding - rowWidth,
    );
    const desiredStartX =
      typeof anchorCenterX === "number" && Number.isFinite(anchorCenterX)
        ? anchorCenterX - rowWidth / 2
        : (canvasWidth - rowWidth) / 2;
    const startX = clamp(desiredStartX, minStartX, maxStartX);
    const y = cursorY;
    const rowNodeIds: string[] = [];

    items.forEach((item, colIndex) => {
      const x = startX + colIndex * (itemWidth + config.gapX);
      const layoutNode: SwarmGraphLayoutNode = {
        id: item.record.id,
        agentId: item.record.agentId,
        taskId: item.record.taskId,
        roleId: item.record.roleId,
        roleKind: item.record.roleKind,
        parentId: item.record.parentId,
        resolvedParentId: item.resolvedParentId,
        tier: item.tier,
        depth: item.depth,
        anomalyReason: item.anomalyReason,
        title: item.record.title,
        status: item.record.status,
        isRoot: item.tier === "root",
        isActive: item.record.isActive,
        isBlocked: item.record.isBlocked,
        badgeCount: item.record.badgeCount,
        worktreeBranch: item.record.worktreeBranch,
        x,
        y,
        width: itemWidth,
        height: config.nodeHeight,
        centerX: x + itemWidth / 2,
        centerY: y + config.nodeHeight / 2,
        rowIndex,
        columnIndex: colIndex,
        groupKey,
      };
      placedNodes.push(layoutNode);
      nodeById.set(layoutNode.id, layoutNode);
      rowNodeIds.push(layoutNode.id);
    });

    rows.push({
      rowIndex,
      tier,
      groupKey,
      parentId,
      y,
      height: config.nodeHeight,
      nodeIds: rowNodeIds,
    });

    rowIndex += 1;
    cursorY += config.nodeHeight + config.gapY;
  };

  // Row 0: Root centered at top
  if (rootItems.length > 0) {
    placeRow({
      items: [rootItems[0]],
      tier: "root",
      groupKey: "root",
      parentId: null,
    });
  }

  // Depth 1 rows: Leads & direct Workers
  for (const rowChunk of chunkArray(depth1Items, columns)) {
    placeRow({
      items: rowChunk,
      tier: "depth1",
      groupKey: "depth1",
      parentId: rootId,
    });
  }

  // Depth 2 rows: Helpers grouped by parent Lead in parent Lead order, wrapping per group
  const helpersByLeadId = new Map<string, ClassifiedNode[]>();
  for (const helper of depth2Items) {
    const parentId = helper.resolvedParentId;
    if (!parentId) continue;
    let list = helpersByLeadId.get(parentId);
    if (!list) {
      list = [];
      helpersByLeadId.set(parentId, list);
    }
    list.push(helper);
  }
  for (const depth1Item of depth1Items) {
    const leadHelpers = helpersByLeadId.get(depth1Item.record.id);
    if (!leadHelpers || leadHelpers.length === 0) continue;
    const parentLayoutNode = nodeById.get(depth1Item.record.id);
    for (const helperRow of chunkArray(leadHelpers, columns)) {
      placeRow({
        items: helperRow,
        tier: "depth2",
        groupKey: `depth2:${depth1Item.record.id}`,
        parentId: depth1Item.record.id,
        anchorCenterX: parentLayoutNode?.centerX,
      });
    }
  }

  // Fallback rows: cycles, orphans, missing/invalid parents
  for (const fallbackRow of chunkArray(fallbackItems, columns)) {
    placeRow({
      items: fallbackRow,
      tier: "fallback",
      groupKey: "fallback",
      parentId: null,
    });
  }

  const canvasHeight =
    rows.length === 0
      ? 2 * config.padding
      : rows[rows.length - 1].y + config.nodeHeight + config.padding;

  return {
    config,
    viewportWidth: safeViewportWidth,
    columns,
    canvasWidth,
    canvasHeight,
    rootNodeId: rootId,
    nodes: placedNodes,
    nodeById,
    rows,
    fallbackNodeIds: fallbackItems.map((item) => item.record.id),
  };
}

/**
 * Converts a 2D line segment into React Native center-rotated View coordinates:
 * `left = M.x - L / 2`, `top = M.y - thickness / 2`, `angleDeg = atan2(dy, dx) * 180 / PI`.
 */
export function computeCenterRotatedSegment(
  start: SwarmGraphPoint,
  end: SwarmGraphPoint,
  thickness = SWARM_GRAPH_DEFAULT_STROKE_WIDTH,
): SwarmGraphRotatedSegment {
  const safeThickness = sanitizePositive(
    thickness,
    SWARM_GRAPH_DEFAULT_STROKE_WIDTH,
  );
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  const midpoint: SwarmGraphPoint = {
    x: (start.x + end.x) / 2,
    y: (start.y + end.y) / 2,
  };
  if (length <= EPS) {
    return {
      start,
      end,
      midpoint,
      left: midpoint.x,
      top: midpoint.y - safeThickness / 2,
      width: 0,
      height: safeThickness,
      length: 0,
      angleDeg: 0,
    };
  }
  const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
  return {
    start,
    end,
    midpoint,
    left: midpoint.x - length / 2,
    top: midpoint.y - safeThickness / 2,
    width: length,
    height: safeThickness,
    length,
    angleDeg,
  };
}

/**
 * Liang–Barsky intersection of segment `P(t) = start + t * (end - start)` (`t in [0, 1]`)
 * with an axis-aligned rectangle. Returns `[tEnter, tExit]` or `null` if disjoint.
 */
export function clipSegmentToRect(
  start: SwarmGraphPoint,
  end: SwarmGraphPoint,
  rect: SwarmGraphRect,
): readonly [number, number] | null {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const minX = rect.x;
  const maxX = rect.x + rect.width;
  const minY = rect.y;
  const maxY = rect.y + rect.height;

  let t0 = 0;
  let t1 = 1;

  const clipAxis = (p: number, q: number): boolean => {
    if (Math.abs(p) <= EPS) {
      return q >= -EPS;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1 + EPS) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0 - EPS) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };

  if (
    !clipAxis(-dx, start.x - minX) ||
    !clipAxis(dx, maxX - start.x) ||
    !clipAxis(-dy, start.y - minY) ||
    !clipAxis(dy, maxY - start.y)
  ) {
    return null;
  }

  const clampedEnter = clamp(t0, 0, 1);
  const clampedExit = clamp(t1, 0, 1);
  if (clampedExit + EPS < clampedEnter) {
    return null;
  }
  return [clampedEnter, clampedExit];
}

/**
 * Exact segment vs axis-aligned rectangle intersection test.
 */
export function segmentIntersectsRect(
  start: SwarmGraphPoint,
  end: SwarmGraphPoint,
  rect: SwarmGraphRect,
): boolean {
  if (
    Math.hypot(end.x - start.x, end.y - start.y) <= EPS
  ) {
    return (
      start.x >= rect.x - EPS &&
      start.x <= rect.x + rect.width + EPS &&
      start.y >= rect.y - EPS &&
      start.y <= rect.y + rect.height + EPS
    );
  }
  return clipSegmentToRect(start, end, rect) !== null;
}

/**
 * Exact AABB overlap test with optional symmetric clearance padding.
 */
export function rectsOverlap(
  a: SwarmGraphRect,
  b: SwarmGraphRect,
  padding = 0,
): boolean {
  const pad = sanitizeNonNegative(padding, 0);
  return (
    a.x < b.x + b.width + pad - EPS &&
    a.x + a.width + pad > b.x + EPS &&
    a.y < b.y + b.height + pad - EPS &&
    a.y + a.height + pad > b.y + EPS
  );
}

function interpolatePoint(
  a: SwarmGraphPoint,
  b: SwarmGraphPoint,
  t: number,
): SwarmGraphPoint {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  };
}

function buildDegenerateEdgeGeometry(params: {
  readonly sourceId: string;
  readonly targetId: string;
  readonly origin: SwarmGraphPoint;
  readonly targetCenter: SwarmGraphPoint;
  readonly bidirectional: boolean;
  readonly lane: SwarmGraphLane;
  readonly laneOffsetPx: number;
  readonly canonicalNormal: SwarmGraphPoint;
  readonly preferredBadgeT: number;
  readonly arrowClearance: number;
  readonly thickness: number;
}): SwarmGraphEdgeGeometry {
  const shaft = computeCenterRotatedSegment(
    params.origin,
    params.origin,
    params.thickness,
  );
  return {
    sourceId: params.sourceId,
    targetId: params.targetId,
    isDegenerate: true,
    bidirectional: params.bidirectional,
    lane: params.lane,
    laneOffsetPx: params.laneOffsetPx,
    canonicalNormal: params.canonicalNormal,
    start: params.origin,
    end: params.origin,
    targetBoundary: params.targetCenter,
    canonicalStart: params.origin,
    canonicalEnd: params.origin,
    preferredBadgeT: params.preferredBadgeT,
    badgeAnchorPoint: params.origin,
    shaft,
    arrowSegments: [],
    arrowClearance: params.arrowClearance,
    thickness: params.thickness,
  };
}

/**
 * Computes pure RN center-rotated edge geometry with:
 * - Axis-aligned rectangle boundary clipping on both source and target nodes.
 * - 4px arrow tip clearance from target node boundary.
 * - Two 7px / 28° center-rotated arrowhead wing segments meeting at the tip.
 * - Bidirectional dual-lane separation using the unordered endpoint lexicographical
 *   canonical normal `n = (-uy, ux)`: `+5px` (42%) vs `-5px` (58%), with recomputed
 *   rectangle boundary intersections.
 * - `directed: false` for plain lines that reach both nodes and have no arrowhead.
 */
export function computeSwarmEdgeGeometry(
  sourceNode: Pick<
    SwarmGraphLayoutNode,
    "id" | "x" | "y" | "width" | "height" | "centerX" | "centerY"
  >,
  targetNode: Pick<
    SwarmGraphLayoutNode,
    "id" | "x" | "y" | "width" | "height" | "centerX" | "centerY"
  >,
  options?: SwarmEdgeGeometryOptions,
): SwarmGraphEdgeGeometry {
  const directed = options?.directed !== false;
  const bidirectional = options?.bidirectional === true;
  const thickness = sanitizePositive(
    options?.thickness,
    SWARM_GRAPH_DEFAULT_STROKE_WIDTH,
  );
  const arrowClearance = directed
    ? sanitizeNonNegative(options?.arrowClearance, SWARM_GRAPH_ARROW_CLEARANCE)
    : 0;
  const arrowHeadLength = sanitizePositive(
    options?.arrowHeadLength,
    SWARM_GRAPH_ARROW_HEAD_LENGTH,
  );
  const arrowHeadAngleDeg = sanitizePositive(
    options?.arrowHeadAngleDeg,
    SWARM_GRAPH_ARROW_HEAD_ANGLE_DEG,
  );
  const laneMagnitude = sanitizeNonNegative(
    options?.bidirectionalLaneOffset,
    SWARM_GRAPH_BIDIRECTIONAL_LANE_OFFSET,
  );

  const srcCenter: SwarmGraphPoint = {
    x: sourceNode.centerX,
    y: sourceNode.centerY,
  };
  const tgtCenter: SwarmGraphPoint = {
    x: targetNode.centerX,
    y: targetNode.centerY,
  };

  const dx = tgtCenter.x - srcCenter.x;
  const dy = tgtCenter.y - srcCenter.y;
  const centerDist = Math.hypot(dx, dy);

  if (sourceNode.id === targetNode.id || centerDist <= EPS) {
    return buildDegenerateEdgeGeometry({
      sourceId: sourceNode.id,
      targetId: targetNode.id,
      origin: srcCenter,
      targetCenter: tgtCenter,
      bidirectional: false,
      lane: "center",
      laneOffsetPx: 0,
      canonicalNormal: { x: 0, y: 0 },
      preferredBadgeT: 0.5,
      arrowClearance,
      thickness,
    });
  }

  // Canonical unordered pair ordering for deterministic normal `n = (-uy, ux)`
  const isCanonicalForward = compareAscii(sourceNode.id, targetNode.id) <= 0;
  const canonicalDx = isCanonicalForward ? dx : -dx;
  const canonicalDy = isCanonicalForward ? dy : -dy;
  const canonicalUx = canonicalDx / centerDist;
  const canonicalUy = canonicalDy / centerDist;
  const canonicalNormal: SwarmGraphPoint = {
    x: -canonicalUy,
    y: canonicalUx,
  };

  let lane: SwarmGraphLane = "center";
  let laneOffsetPx = 0;
  let preferredBadgeT = 0.5;
  if (bidirectional) {
    if (isCanonicalForward) {
      lane = "positive";
      laneOffsetPx = laneMagnitude;
      preferredBadgeT = SWARM_GRAPH_BIDIRECTIONAL_BADGE_T.positive;
    } else {
      lane = "negative";
      laneOffsetPx = -laneMagnitude;
      preferredBadgeT = SWARM_GRAPH_BIDIRECTIONAL_BADGE_T.negative;
    }
  }

  // Shift both endpoints along the canonical normal and recompute rect intersections
  const shiftedSrc: SwarmGraphPoint = {
    x: srcCenter.x + canonicalNormal.x * laneOffsetPx,
    y: srcCenter.y + canonicalNormal.y * laneOffsetPx,
  };
  const shiftedTgt: SwarmGraphPoint = {
    x: tgtCenter.x + canonicalNormal.x * laneOffsetPx,
    y: tgtCenter.y + canonicalNormal.y * laneOffsetPx,
  };

  const ux = dx / centerDist;
  const uy = dy / centerDist;

  const srcClip = clipSegmentToRect(shiftedSrc, shiftedTgt, sourceNode);
  const tgtClip = clipSegmentToRect(shiftedSrc, shiftedTgt, targetNode);

  const start =
    srcClip !== null ? interpolatePoint(shiftedSrc, shiftedTgt, srcClip[1]) : shiftedSrc;
  const targetBoundary =
    tgtClip !== null ? interpolatePoint(shiftedSrc, shiftedTgt, tgtClip[0]) : shiftedTgt;

  const boundarySpan =
    (targetBoundary.x - start.x) * ux + (targetBoundary.y - start.y) * uy;
  const effectiveLength = boundarySpan - arrowClearance;

  if (effectiveLength <= EPS) {
    return buildDegenerateEdgeGeometry({
      sourceId: sourceNode.id,
      targetId: targetNode.id,
      origin: start,
      targetCenter: targetBoundary,
      bidirectional,
      lane,
      laneOffsetPx,
      canonicalNormal,
      preferredBadgeT,
      arrowClearance,
      thickness,
    });
  }

  const end: SwarmGraphPoint = {
    x: targetBoundary.x - ux * arrowClearance,
    y: targetBoundary.y - uy * arrowClearance,
  };

  const shaft = computeCenterRotatedSegment(start, end, thickness);

  // Two 7px / 28° arrowhead wing segments originating at `end` (arrow tip)
  const thetaRad = (arrowHeadAngleDeg * Math.PI) / 180;
  const cosT = Math.cos(thetaRad);
  const sinT = Math.sin(thetaRad);
  const revX = -ux;
  const revY = -uy;

  const wing1End: SwarmGraphPoint = {
    x: end.x + arrowHeadLength * (revX * cosT - revY * sinT),
    y: end.y + arrowHeadLength * (revX * sinT + revY * cosT),
  };
  const wing2End: SwarmGraphPoint = {
    x: end.x + arrowHeadLength * (revX * cosT + revY * sinT),
    y: end.y + arrowHeadLength * (-revX * sinT + revY * cosT),
  };

  const arrowSegments: readonly SwarmGraphRotatedSegment[] = directed
    ? [
        computeCenterRotatedSegment(end, wing1End, thickness),
        computeCenterRotatedSegment(end, wing2End, thickness),
      ]
    : [];

  // Canonical endpoints always run from lexicographically smaller endpoint toward larger endpoint,
  // so 42% (+5px lane) and 58% (-5px lane) are guaranteed to stagger along opposite sides.
  const canonicalStart =
    bidirectional && !isCanonicalForward ? end : start;
  const canonicalEnd =
    bidirectional && !isCanonicalForward ? start : end;
  const badgeAnchorPoint = interpolatePoint(
    canonicalStart,
    canonicalEnd,
    preferredBadgeT,
  );

  return {
    sourceId: sourceNode.id,
    targetId: targetNode.id,
    isDegenerate: false,
    bidirectional,
    lane,
    laneOffsetPx,
    canonicalNormal,
    start,
    end,
    targetBoundary,
    canonicalStart,
    canonicalEnd,
    preferredBadgeT,
    badgeAnchorPoint,
    shaft,
    arrowSegments,
    arrowClearance,
    thickness,
  };
}

/** A node is represented by its messages first, then shared tasks, then its reporting line. */
const RELATION_STRENGTH_ORDER: Readonly<Record<SwarmGraphRelation, number>> =
  Object.freeze({
    message: 0,
    coParticipation: 1,
    parent: 2,
  });

function compareEdgeStrengthDesc(
  a: SwarmGraphComputedEdge,
  b: SwarmGraphComputedEdge,
): number {
  const relationDiff =
    RELATION_STRENGTH_ORDER[resolveSwarmGraphRelation(a.kind)] -
    RELATION_STRENGTH_ORDER[resolveSwarmGraphRelation(b.kind)];
  if (relationDiff !== 0) return relationDiff;
  if (a.weight !== b.weight) return b.weight - a.weight;
  if (a.count !== b.count) return b.count - a.count;
  if (a.lastSeq !== b.lastSeq) return b.lastSeq - a.lastSeq;
  if (a.lastAtMs !== b.lastAtMs) return b.lastAtMs - a.lastAtMs;
  return compareAscii(a.id, b.id);
}

function detectCrossedIntermediateNodes(
  edge: SwarmGraphComputedEdge,
  sourceNode: SwarmGraphLayoutNode,
  targetNode: SwarmGraphLayoutNode,
  nodes: readonly SwarmGraphLayoutNode[],
): {
  readonly crossedNodeIds: readonly string[];
  readonly crossesIntermediateRow: boolean;
} {
  if (edge.geometry.isDegenerate) {
    return { crossedNodeIds: [], crossesIntermediateRow: false };
  }
  const { start, end } = edge.geometry;
  const segMinX = Math.min(start.x, end.x);
  const segMaxX = Math.max(start.x, end.x);
  const segMinY = Math.min(start.y, end.y);
  const segMaxY = Math.max(start.y, end.y);

  const minRow = Math.min(sourceNode.rowIndex, targetNode.rowIndex);
  const maxRow = Math.max(sourceNode.rowIndex, targetNode.rowIndex);
  const spansIntermediateRow = maxRow - minRow >= 2;

  const crossed: string[] = [];
  let crossesIntermediateRow = false;

  for (const node of nodes) {
    if (node.id === sourceNode.id || node.id === targetNode.id) continue;
    // Fast bounding-box reject
    if (
      node.x > segMaxX + EPS ||
      node.x + node.width < segMinX - EPS ||
      node.y > segMaxY + EPS ||
      node.y + node.height < segMinY - EPS
    ) {
      continue;
    }
    if (segmentIntersectsRect(start, end, node)) {
      crossed.push(node.id);
      if (
        spansIntermediateRow &&
        node.rowIndex > minRow &&
        node.rowIndex < maxRow
      ) {
        crossesIntermediateRow = true;
      }
    }
  }

  crossed.sort(compareAscii);
  return { crossedNodeIds: crossed, crossesIntermediateRow };
}

/**
 * Selects visible edges under the 4-tier density budget:
 * 1. Focus incident edges (`focus_incident`)
 * 2. Per-node strongest interaction edge (`node_strongest`)
 * 3. Root <-> Lead edges (`root_lead`)
 * 4. High-frequency & recent edges (`frequency_recency`)
 *
 * Edges crossing intermediate nodes across rows are demoted within their priority tier
 * and reported in `crossRowCrossingHints` so the UI can surface a focus-to-inspect hint.
 * Within a tier, shared-task lines come after every message and reporting line.
 */
export function selectVisibleSwarmEdges(
  nodes: readonly SwarmGraphLayoutNode[],
  edges: readonly SwarmGraphComputedEdge[],
  options?: SelectVisibleSwarmEdgesOptions,
): SwarmGraphEdgeSelectionResult {
  const baseBudget = resolveSwarmGraphDensityBudget(nodes.length);
  const budget: SwarmGraphDensityBudget = {
    ...baseBudget,
    maxVisibleEdges:
      options?.budget?.maxVisibleEdges !== undefined
        ? Math.max(0, Math.trunc(sanitizeNonNegative(options.budget.maxVisibleEdges, baseBudget.maxVisibleEdges)))
        : baseBudget.maxVisibleEdges,
    maxVisibleBadges:
      options?.budget?.maxVisibleBadges !== undefined
        ? Math.max(0, Math.trunc(sanitizeNonNegative(options.budget.maxVisibleBadges, baseBudget.maxVisibleBadges)))
        : baseBudget.maxVisibleBadges,
  };

  const nodeById = new Map<string, SwarmGraphLayoutNode>();
  for (const node of nodes) {
    nodeById.set(node.id, node);
  }

  const normalizedFocusId = normalizeOptionalId(options?.focusNodeId);
  const activeFocusId =
    normalizedFocusId !== null && nodeById.has(normalizedFocusId)
      ? normalizedFocusId
      : null;

  const validEdges = edges.filter(
    (edge) => nodeById.has(edge.sourceId) && nodeById.has(edge.targetId),
  );

  // Precompute intermediate-node crossings for every edge
  const crossingByEdgeId = new Map<
    string,
    {
      readonly crossedNodeIds: readonly string[];
      readonly crossesIntermediateRow: boolean;
    }
  >();
  for (const edge of validEdges) {
    const src = nodeById.get(edge.sourceId)!;
    const tgt = nodeById.get(edge.targetId)!;
    crossingByEdgeId.set(
      edge.id,
      detectCrossedIntermediateNodes(edge, src, tgt, nodes),
    );
  }

  // Determine each node's single strongest interaction edge
  const strongestEdgeIds = new Set<string>();
  const incidentByNode = new Map<string, SwarmGraphComputedEdge[]>();
  for (const edge of validEdges) {
    let srcList = incidentByNode.get(edge.sourceId);
    if (!srcList) {
      srcList = [];
      incidentByNode.set(edge.sourceId, srcList);
    }
    srcList.push(edge);
    if (edge.targetId !== edge.sourceId) {
      let tgtList = incidentByNode.get(edge.targetId);
      if (!tgtList) {
        tgtList = [];
        incidentByNode.set(edge.targetId, tgtList);
      }
      tgtList.push(edge);
    }
  }

  for (const incidentEdges of incidentByNode.values()) {
    const sortedIncident = [...incidentEdges].sort((a, b) => {
      const strengthDiff = compareEdgeStrengthDesc(a, b);
      if (strengthDiff !== 0) return strengthDiff;
      const aCross =
        (crossingByEdgeId.get(a.id)?.crossedNodeIds.length ?? 0) > 0 ? 1 : 0;
      const bCross =
        (crossingByEdgeId.get(b.id)?.crossedNodeIds.length ?? 0) > 0 ? 1 : 0;
      if (aCross !== bCross) return aCross - bCross;
      return compareAscii(a.id, b.id);
    });
    if (sortedIncident.length > 0) {
      strongestEdgeIds.add(sortedIncident[0].id);
    }
  }

  const isRootLeadEdge = (edge: SwarmGraphComputedEdge): boolean => {
    const src = nodeById.get(edge.sourceId);
    const tgt = nodeById.get(edge.targetId);
    if (!src || !tgt) return false;
    return (
      (src.tier === "root" && tgt.tier === "depth1" && tgt.roleKind === "lead") ||
      (tgt.tier === "root" && src.tier === "depth1" && src.roleKind === "lead")
    );
  };

  interface AnnotatedEdge {
    readonly edge: SwarmGraphComputedEdge;
    readonly bucket: SwarmGraphEdgePriorityBucket;
    readonly crossedNodeIds: readonly string[];
    readonly crossesIntermediateRow: boolean;
    readonly crossesIntermediateNode: boolean;
    readonly demotedByCrossing: boolean;
  }

  const annotated: AnnotatedEdge[] = validEdges.map((edge) => {
    const crossing = crossingByEdgeId.get(edge.id) ?? {
      crossedNodeIds: [],
      crossesIntermediateRow: false,
    };
    const crossesIntermediateNode = crossing.crossedNodeIds.length > 0;
    let bucket: SwarmGraphEdgePriorityBucket = "frequency_recency";
    if (
      activeFocusId !== null &&
      (edge.sourceId === activeFocusId || edge.targetId === activeFocusId)
    ) {
      bucket = "focus_incident";
    } else if (strongestEdgeIds.has(edge.id)) {
      bucket = "node_strongest";
    } else if (isRootLeadEdge(edge)) {
      bucket = "root_lead";
    }
    return {
      edge,
      bucket,
      crossedNodeIds: crossing.crossedNodeIds,
      crossesIntermediateRow: crossing.crossesIntermediateRow,
      crossesIntermediateNode,
      demotedByCrossing: crossesIntermediateNode,
    };
  });

  annotated.sort((a, b) => {
    const bucketDiff =
      PRIORITY_BUCKET_ORDER[a.bucket] - PRIORITY_BUCKET_ORDER[b.bucket];
    if (bucketDiff !== 0) return bucketDiff;

    // Shared tasks and messages count different things, so their weights cannot be
    // compared. Within a bucket, shared-task lines only take the room left over.
    const sharedDiff =
      Number(a.edge.kind === "co_participation") -
      Number(b.edge.kind === "co_participation");
    if (sharedDiff !== 0) return sharedDiff;

    // Cross-row / intermediate-node crossing edges are demoted within their priority bucket
    const crossDiff =
      (a.crossesIntermediateNode ? 1 : 0) - (b.crossesIntermediateNode ? 1 : 0);
    if (crossDiff !== 0) return crossDiff;
    if (a.crossedNodeIds.length !== b.crossedNodeIds.length) {
      return a.crossedNodeIds.length - b.crossedNodeIds.length;
    }

    if (a.edge.weight !== b.edge.weight) return b.edge.weight - a.edge.weight;
    if (a.edge.count !== b.edge.count) return b.edge.count - a.edge.count;
    if (a.edge.lastSeq !== b.edge.lastSeq) return b.edge.lastSeq - a.edge.lastSeq;
    if (a.edge.lastAtMs !== b.edge.lastAtMs) {
      return b.edge.lastAtMs - a.edge.lastAtMs;
    }
    return compareAscii(a.edge.id, b.edge.id);
  });

  const ranked: SwarmGraphSelectedEdge[] = annotated.map((entry, index) => ({
    ...entry.edge,
    priorityBucket: entry.bucket,
    priorityRank: index,
    crossesIntermediateNode: entry.crossesIntermediateNode,
    crossesIntermediateRow: entry.crossesIntermediateRow,
    crossedNodeIds: entry.crossedNodeIds,
    demotedByCrossing: entry.demotedByCrossing,
  }));

  const visibleEdges = ranked.slice(0, budget.maxVisibleEdges);
  const hiddenEdges = ranked.slice(budget.maxVisibleEdges);
  const visibleIdSet = new Set(visibleEdges.map((edge) => edge.id));

  const crossRowCrossingHints: SwarmGraphCrossRowHint[] = [];
  for (const edge of ranked) {
    if (!edge.crossesIntermediateNode) continue;
    crossRowCrossingHints.push({
      edgeId: edge.id,
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      crossedNodeIds: edge.crossedNodeIds,
      crossesIntermediateRow: edge.crossesIntermediateRow,
      keptVisible: visibleIdSet.has(edge.id),
      demoted: edge.demotedByCrossing,
    });
  }

  return {
    budget,
    visibleEdges,
    hiddenEdges,
    hiddenEdgeCount: hiddenEdges.length,
    crossRowCrossingHints,
    crossRowDemotedCount: crossRowCrossingHints.length,
  };
}

function estimateBadgeWidth(label: string): number {
  return clamp(Math.round(label.length * 7 + 16), 32, 128);
}

function resolveCandidateTSequence(
  edge: SwarmGraphComputedEdge,
  baseCandidates: readonly number[],
): readonly number[] {
  const uniqueBase: number[] = [];
  for (const t of baseCandidates) {
    if (Number.isFinite(t) && t >= 0 && t <= 1 && !uniqueBase.includes(t)) {
      uniqueBase.push(t);
    }
  }
  if (uniqueBase.length === 0) {
    uniqueBase.push(...SWARM_GRAPH_BADGE_CANDIDATE_T);
  }
  if (!edge.geometry.bidirectional) {
    return uniqueBase;
  }

  const preferred = edge.geometry.preferredBadgeT;
  const outwardOrder =
    edge.geometry.lane === "positive"
      ? [preferred, 0.33, 0.5, 0.58, 0.67]
      : [preferred, 0.67, 0.5, 0.42, 0.33];

  const ordered: number[] = [];
  for (const t of outwardOrder) {
    if (uniqueBase.includes(t) && !ordered.includes(t)) {
      ordered.push(t);
    }
  }
  for (const t of uniqueBase) {
    if (!ordered.includes(t)) {
      ordered.push(t);
    }
  }
  return ordered;
}

function rectIntersectsSegmentWithClearance(
  rect: SwarmGraphRect,
  segment: SwarmGraphRotatedSegment,
  clearance: number,
): boolean {
  if (segment.length <= EPS) return false;
  const pad = segment.height / 2 + sanitizeNonNegative(clearance, 0);
  const expanded: SwarmGraphRect = {
    x: rect.x - pad,
    y: rect.y - pad,
    width: rect.width + pad * 2,
    height: rect.height + pad * 2,
  };
  return segmentIntersectsRect(segment.start, segment.end, expanded);
}

/**
 * Places edge badges deterministically by trying `t` candidates in order
 * (`0.5 / 0.42 / 0.58 / 0.33 / 0.67`, starting at `0.42` / `0.58` for
 * bidirectional lanes). Bidirectional lanes offset their badges outward along
 * their own lane's outward normal and check collisions against all visible
 * edge shafts, arrowheads, nodes, and previously placed badges. Badges that
 * exceed the density budget or cannot be placed collision-free are recorded in
 * `detailOnlyEdges`.
 */
export function placeSwarmEdgeBadges(
  visibleEdges: readonly SwarmGraphComputedEdge[],
  nodes: readonly SwarmGraphLayoutNode[],
  options?: SwarmGraphBadgePlacementOptions,
): SwarmGraphBadgePlacementResult {
  const defaultBudget = resolveSwarmGraphDensityBudget(nodes.length);
  const maxVisibleBadges =
    options?.maxVisibleBadges !== undefined
      ? Math.max(
          0,
          Math.trunc(
            sanitizeNonNegative(
              options.maxVisibleBadges,
              defaultBudget.maxVisibleBadges,
            ),
          ),
        )
      : defaultBudget.maxVisibleBadges;
  const candidateTs = options?.candidateTs ?? SWARM_GRAPH_BADGE_CANDIDATE_T;
  const explicitDefaultWidth =
    options?.defaultBadgeWidth !== undefined &&
    Number.isFinite(options.defaultBadgeWidth) &&
    options.defaultBadgeWidth > 0
      ? options.defaultBadgeWidth
      : null;
  const defaultBadgeHeight = sanitizePositive(
    options?.defaultBadgeHeight,
    SWARM_GRAPH_DEFAULT_BADGE_HEIGHT,
  );
  const clearancePadding = sanitizeNonNegative(
    options?.clearancePadding,
    SWARM_GRAPH_DEFAULT_BADGE_CLEARANCE,
  );
  const segmentClearance = Math.min(clearancePadding, 3);
  const canvasBounds =
    options?.canvasBounds &&
    Number.isFinite(options.canvasBounds.width) &&
    Number.isFinite(options.canvasBounds.height) &&
    options.canvasBounds.width > 0 &&
    options.canvasBounds.height > 0
      ? options.canvasBounds
      : null;

  const badges: SwarmGraphPlacedBadge[] = [];
  const detailOnlyEdges: SwarmGraphDetailOnlyEdge[] = [];
  const placedRects: SwarmGraphRect[] = [];
  let collisionSkippedCount = 0;
  let budgetSkippedCount = 0;

  // A shared-task line often runs right beside the pair's message edge. Message badges
  // go first and may cover those lines, so adding them never hides a message count.
  const isSharedTaskLine = (edge: SwarmGraphComputedEdge) =>
    edge.kind === "co_participation";
  const placementOrder = [
    ...visibleEdges.filter((edge) => !isSharedTaskLine(edge)),
    ...visibleEdges.filter(isSharedTaskLine),
  ];

  for (const edge of placementOrder) {
    const label = typeof edge.label === "string" ? edge.label.trim() : "";
    if (!label) continue;

    if (edge.geometry.isDegenerate) {
      detailOnlyEdges.push({
        edgeId: edge.id,
        sourceId: edge.sourceId,
        targetId: edge.targetId,
        label,
        reason: "degenerate_edge",
      });
      continue;
    }

    if (badges.length >= maxVisibleBadges) {
      budgetSkippedCount += 1;
      detailOnlyEdges.push({
        edgeId: edge.id,
        sourceId: edge.sourceId,
        targetId: edge.targetId,
        label,
        reason: "budget_exceeded",
      });
      continue;
    }

    const badgeWidth =
      edge.badgeWidth !== null && edge.badgeWidth > 0
        ? edge.badgeWidth
        : (explicitDefaultWidth ?? estimateBadgeWidth(label));
    const badgeHeight =
      edge.badgeHeight !== null && edge.badgeHeight > 0
        ? edge.badgeHeight
        : defaultBadgeHeight;

    const isBidirectional = edge.geometry.bidirectional;
    const laneSign = edge.geometry.lane === "negative" ? -1 : 1;
    const outwardNormal: SwarmGraphPoint = {
      x: edge.geometry.canonicalNormal.x * laneSign,
      y: edge.geometry.canonicalNormal.y * laneSign,
    };
    const outwardOffset = isBidirectional
      ? (badgeWidth / 2) * Math.abs(outwardNormal.x) +
        (badgeHeight / 2) * Math.abs(outwardNormal.y) +
        (edge.geometry.thickness / 2 + segmentClearance) *
          (Math.abs(outwardNormal.x) + Math.abs(outwardNormal.y)) +
        1
      : 0;

    const candidates = resolveCandidateTSequence(edge, candidateTs);
    let placed: SwarmGraphPlacedBadge | null = null;

    for (let i = 0; i < candidates.length; i += 1) {
      const t = candidates[i];
      const laneAnchor = interpolatePoint(
        edge.geometry.canonicalStart,
        edge.geometry.canonicalEnd,
        t,
      );
      const anchor: SwarmGraphPoint = isBidirectional
        ? {
            x: laneAnchor.x + outwardNormal.x * outwardOffset,
            y: laneAnchor.y + outwardNormal.y * outwardOffset,
          }
        : laneAnchor;
      const rect: SwarmGraphRect = {
        x: anchor.x - badgeWidth / 2,
        y: anchor.y - badgeHeight / 2,
        width: badgeWidth,
        height: badgeHeight,
      };

      let collides = false;
      if (
        canvasBounds &&
        (rect.x < 0 ||
          rect.y < 0 ||
          rect.x + rect.width > canvasBounds.width ||
          rect.y + rect.height > canvasBounds.height)
      ) {
        collides = true;
      }

      if (!collides) {
        for (const node of nodes) {
          if (rectsOverlap(rect, node, clearancePadding)) {
            collides = true;
            break;
          }
        }
      }

      if (!collides) {
        for (const existing of placedRects) {
          if (rectsOverlap(rect, existing, clearancePadding)) {
            collides = true;
            break;
          }
        }
      }

      if (!collides) {
        for (const otherEdge of visibleEdges) {
          if (otherEdge.geometry.isDegenerate) continue;
          if (isSharedTaskLine(otherEdge) && !isSharedTaskLine(edge)) continue;
          // Bidirectional badges must sit strictly clear of ALL visible shafts
          // (both their own lane and the reverse lane). Unidirectional badges
          // sit centered on their own shaft but must stay clear of all other
          // shafts and all arrowheads (including their own).
          if (isBidirectional || otherEdge.id !== edge.id) {
            if (
              rectIntersectsSegmentWithClearance(
                rect,
                otherEdge.geometry.shaft,
                segmentClearance,
              )
            ) {
              collides = true;
              break;
            }
          }
          for (const arrowSeg of otherEdge.geometry.arrowSegments) {
            if (
              rectIntersectsSegmentWithClearance(
                rect,
                arrowSeg,
                segmentClearance,
              )
            ) {
              collides = true;
              break;
            }
          }
          if (collides) break;
        }
      }

      if (!collides) {
        placed = {
          edgeId: edge.id,
          sourceId: edge.sourceId,
          targetId: edge.targetId,
          label,
          t,
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          centerX: anchor.x,
          centerY: anchor.y,
          candidateIndex: i,
        };
        placedRects.push(rect);
        break;
      }
    }

    if (placed) {
      badges.push(placed);
    } else {
      collisionSkippedCount += 1;
      detailOnlyEdges.push({
        edgeId: edge.id,
        sourceId: edge.sourceId,
        targetId: edge.targetId,
        label,
        reason: "collision",
      });
    }
  }

  return {
    badges,
    detailOnlyEdges,
    detailOnlyEdgeIds: detailOnlyEdges.map((item) => item.edgeId),
    maxVisibleBadges,
    collisionSkippedCount,
    budgetSkippedCount,
  };
}

/**
 * Resolves direct and transitive upstream/downstream relationships around `focusNodeId`
 * cleanly without altering node coordinates, with full cycle safety.
 *
 * Shared tasks have no direction, so they are reported as co-participants instead.
 * Only the focused node's own co-participants are highlighted, in both modes.
 */
export function resolveGraphFocus(
  nodes: readonly Pick<SwarmGraphLayoutNode, "id">[],
  edges: readonly (Pick<SwarmGraphNormalizedEdge, "id" | "sourceId" | "targetId"> &
    Partial<Pick<SwarmGraphNormalizedEdge, "kind">>)[],
  focusNodeId: string | null | undefined,
  options?: ResolveGraphFocusOptions,
): SwarmGraphFocusResolution {
  const mode: SwarmGraphFocusMode = options?.mode ?? "direct";
  const allNodeIds = [...new Set(nodes.map((node) => node.id))].sort(
    compareAscii,
  );
  const nodeIdSet = new Set(allNodeIds);
  const normalizedFocus = normalizeOptionalId(focusNodeId);

  if (normalizedFocus === null || !nodeIdSet.has(normalizedFocus)) {
    const nodeRoles: Record<string, SwarmGraphFocusNodeRole> = {};
    for (const id of allNodeIds) {
      nodeRoles[id] = "normal";
    }
    const edgeRoles: Record<string, SwarmGraphFocusEdgeRole> = {};
    for (const edge of edges) {
      edgeRoles[edge.id] = "normal";
    }
    return {
      active: false,
      mode,
      focusNodeId: null,
      upstreamNodeIds: [],
      downstreamNodeIds: [],
      transitiveUpstreamNodeIds: [],
      transitiveDownstreamNodeIds: [],
      incomingEdgeIds: [],
      outgoingEdgeIds: [],
      incidentEdgeIds: [],
      transitiveUpstreamEdgeIds: [],
      transitiveDownstreamEdgeIds: [],
      coParticipantNodeIds: [],
      coParticipationEdgeIds: [],
      highlightedNodeIds: [],
      highlightedEdgeIds: [],
      dimmedNodeIds: [],
      dimmedEdgeIds: [],
      nodeRoles,
      edgeRoles,
    };
  }

  const outgoingByNode = new Map<
    string,
    Array<Pick<SwarmGraphNormalizedEdge, "id" | "sourceId" | "targetId">>
  >();
  const incomingByNode = new Map<
    string,
    Array<Pick<SwarmGraphNormalizedEdge, "id" | "sourceId" | "targetId">>
  >();

  const coParticipantNodes = new Set<string>();
  const coParticipationEdgeSet = new Set<string>();

  for (const edge of edges) {
    if (!nodeIdSet.has(edge.sourceId) || !nodeIdSet.has(edge.targetId)) {
      continue;
    }
    if (edge.kind === "co_participation") {
      if (edge.sourceId === normalizedFocus) {
        coParticipationEdgeSet.add(edge.id);
        coParticipantNodes.add(edge.targetId);
      } else if (edge.targetId === normalizedFocus) {
        coParticipationEdgeSet.add(edge.id);
        coParticipantNodes.add(edge.sourceId);
      }
      continue;
    }
    let outList = outgoingByNode.get(edge.sourceId);
    if (!outList) {
      outList = [];
      outgoingByNode.set(edge.sourceId, outList);
    }
    outList.push(edge);

    let inList = incomingByNode.get(edge.targetId);
    if (!inList) {
      inList = [];
      incomingByNode.set(edge.targetId, inList);
    }
    inList.push(edge);
  }

  // Direct (1-hop) upstream & downstream
  const directUpstreamNodes = new Set<string>();
  const directDownstreamNodes = new Set<string>();
  const incomingEdgeSet = new Set<string>();
  const outgoingEdgeSet = new Set<string>();

  for (const edge of incomingByNode.get(normalizedFocus) ?? []) {
    incomingEdgeSet.add(edge.id);
    if (edge.sourceId !== normalizedFocus) {
      directUpstreamNodes.add(edge.sourceId);
    }
  }
  for (const edge of outgoingByNode.get(normalizedFocus) ?? []) {
    outgoingEdgeSet.add(edge.id);
    if (edge.targetId !== normalizedFocus) {
      directDownstreamNodes.add(edge.targetId);
    }
  }

  // Transitive upstream BFS (cycle-safe)
  const transitiveUpstreamNodes = new Set<string>();
  const transitiveUpstreamEdges = new Set<string>();
  const upQueue: string[] = [normalizedFocus];
  const upVisited = new Set<string>([normalizedFocus]);
  while (upQueue.length > 0) {
    const current = upQueue.shift()!;
    for (const edge of incomingByNode.get(current) ?? []) {
      transitiveUpstreamEdges.add(edge.id);
      if (!upVisited.has(edge.sourceId)) {
        upVisited.add(edge.sourceId);
        transitiveUpstreamNodes.add(edge.sourceId);
        upQueue.push(edge.sourceId);
      }
    }
  }

  // Transitive downstream BFS (cycle-safe)
  const transitiveDownstreamNodes = new Set<string>();
  const transitiveDownstreamEdges = new Set<string>();
  const downQueue: string[] = [normalizedFocus];
  const downVisited = new Set<string>([normalizedFocus]);
  while (downQueue.length > 0) {
    const current = downQueue.shift()!;
    for (const edge of outgoingByNode.get(current) ?? []) {
      transitiveDownstreamEdges.add(edge.id);
      if (!downVisited.has(edge.targetId)) {
        downVisited.add(edge.targetId);
        transitiveDownstreamNodes.add(edge.targetId);
        downQueue.push(edge.targetId);
      }
    }
  }

  const activeUpNodes =
    mode === "transitive" ? transitiveUpstreamNodes : directUpstreamNodes;
  const activeDownNodes =
    mode === "transitive" ? transitiveDownstreamNodes : directDownstreamNodes;
  const activeUpEdges =
    mode === "transitive" ? transitiveUpstreamEdges : incomingEdgeSet;
  const activeDownEdges =
    mode === "transitive" ? transitiveDownstreamEdges : outgoingEdgeSet;

  const highlightedNodeSet = new Set<string>([
    normalizedFocus,
    ...activeUpNodes,
    ...activeDownNodes,
    ...coParticipantNodes,
  ]);
  const highlightedEdgeSet = new Set<string>([
    ...activeUpEdges,
    ...activeDownEdges,
    ...coParticipationEdgeSet,
  ]);

  const nodeRoles: Record<string, SwarmGraphFocusNodeRole> = {};
  const dimmedNodeIds: string[] = [];
  for (const id of allNodeIds) {
    if (id === normalizedFocus) {
      nodeRoles[id] = "focused";
    } else {
      const isUp = activeUpNodes.has(id);
      const isDown = activeDownNodes.has(id);
      if (isUp && isDown) {
        nodeRoles[id] = "both";
      } else if (isUp) {
        nodeRoles[id] = "upstream";
      } else if (isDown) {
        nodeRoles[id] = "downstream";
      } else if (coParticipantNodes.has(id)) {
        nodeRoles[id] = "co_participant";
      } else {
        nodeRoles[id] = "dimmed";
        dimmedNodeIds.push(id);
      }
    }
  }

  const edgeRoles: Record<string, SwarmGraphFocusEdgeRole> = {};
  const dimmedEdgeIds: string[] = [];
  const sortedEdges = [...edges].sort((a, b) => compareAscii(a.id, b.id));
  for (const edge of sortedEdges) {
    if (incomingEdgeSet.has(edge.id)) {
      edgeRoles[edge.id] = "incoming";
    } else if (outgoingEdgeSet.has(edge.id)) {
      edgeRoles[edge.id] = "outgoing";
    } else if (mode === "transitive" && transitiveUpstreamEdges.has(edge.id)) {
      edgeRoles[edge.id] = "upstream";
    } else if (
      mode === "transitive" &&
      transitiveDownstreamEdges.has(edge.id)
    ) {
      edgeRoles[edge.id] = "downstream";
    } else if (coParticipationEdgeSet.has(edge.id)) {
      edgeRoles[edge.id] = "co_participation";
    } else {
      edgeRoles[edge.id] = "dimmed";
      dimmedEdgeIds.push(edge.id);
    }
  }

  const incidentEdgeIds = [
    ...new Set([...incomingEdgeSet, ...outgoingEdgeSet]),
  ].sort(compareAscii);

  return {
    active: true,
    mode,
    focusNodeId: normalizedFocus,
    upstreamNodeIds: [...directUpstreamNodes].sort(compareAscii),
    downstreamNodeIds: [...directDownstreamNodes].sort(compareAscii),
    transitiveUpstreamNodeIds: [...transitiveUpstreamNodes].sort(compareAscii),
    transitiveDownstreamNodeIds: [...transitiveDownstreamNodes].sort(
      compareAscii,
    ),
    incomingEdgeIds: [...incomingEdgeSet].sort(compareAscii),
    outgoingEdgeIds: [...outgoingEdgeSet].sort(compareAscii),
    incidentEdgeIds,
    transitiveUpstreamEdgeIds: [...transitiveUpstreamEdges].sort(compareAscii),
    transitiveDownstreamEdgeIds: [...transitiveDownstreamEdges].sort(
      compareAscii,
    ),
    coParticipantNodeIds: [...coParticipantNodes].sort(compareAscii),
    coParticipationEdgeIds: [...coParticipationEdgeSet].sort(compareAscii),
    highlightedNodeIds: [...highlightedNodeSet].sort(compareAscii),
    highlightedEdgeIds: [...highlightedEdgeSet].sort(compareAscii),
    dimmedNodeIds,
    dimmedEdgeIds,
    nodeRoles,
    edgeRoles,
  };
}

/**
 * Builds the layout inputs and a cache key for them. Titles, status, and input order
 * never change the key.
 *
 * With `poolMode`, tasks are left out of both. Pool workers keep changing tasks and
 * the layout sorts by task, so every new claim would otherwise move nodes around.
 */
export function buildSwarmGraphTopology(
  nodes: readonly SwarmGraphNodeInput[],
  options?: { readonly poolMode?: boolean },
): SwarmGraphTopology {
  const layoutNodes = options?.poolMode
    ? nodes.map((node) => ({ ...node, taskId: null }))
    : nodes;
  const rows: string[] = [];
  for (const node of layoutNodes) {
    const record = normalizeNodeInput(node);
    if (!record) continue;
    rows.push(
      JSON.stringify([
        record.id,
        record.agentId,
        record.taskId,
        record.roleId,
        record.roleKind,
        record.parentId,
        record.declaredDepth,
        record.isRootFlag,
      ]),
    );
  }
  return { key: rows.sort(compareAscii).join("\n"), nodes: layoutNodes };
}

export function resolveSwarmGraphRelation(
  kind: SwarmGraphEdgeKind,
): SwarmGraphRelation {
  if (kind === "hierarchy") return "parent";
  return kind === "co_participation" ? "coParticipation" : "message";
}

/** Reporting lines as the layout resolved them: commander to members, leads to helpers. */
export function buildSwarmGraphParentEdges(
  nodes: readonly Pick<SwarmGraphLayoutNode, "id" | "resolvedParentId">[],
): readonly SwarmGraphEdgeInput[] {
  const edges: SwarmGraphEdgeInput[] = [];
  for (const { id, resolvedParentId } of nodes) {
    if (resolvedParentId === null) continue;
    edges.push({
      id: `${resolvedParentId}->${id}:hierarchy`,
      sourceId: resolvedParentId,
      targetId: id,
      kind: "hierarchy",
    });
  }
  return edges;
}

/**
 * Merges the server's edges, one per shared task, into one line per pair of members.
 * Lines carry no label, because a bare number would read as a message count.
 */
export function buildSwarmGraphCoParticipationEdges(
  edges: readonly SwarmCoParticipationEdge[] | null | undefined,
): readonly SwarmGraphCoParticipationEdge[] {
  const pairs = new Map<
    string,
    {
      readonly sourceId: string;
      readonly targetId: string;
      readonly taskIds: Set<string>;
      readonly claimIds: Set<string>;
    }
  >();
  for (const { fromAgentId, toAgentId, taskId, claimIds } of edges ?? []) {
    const [sourceId, targetId] = [fromAgentId, toAgentId].sort(compareAscii);
    const key = `${sourceId}\0${targetId}`;
    let pair = pairs.get(key);
    if (!pair) {
      pair = { sourceId, targetId, taskIds: new Set(), claimIds: new Set() };
      pairs.set(key, pair);
    }
    pair.taskIds.add(taskId);
    for (const claimId of claimIds) pair.claimIds.add(claimId);
  }
  return [...pairs.values()]
    .map(
      ({ sourceId, targetId, taskIds, claimIds }): SwarmGraphCoParticipationEdge => ({
        id: `${sourceId}->${targetId}:co_participation`,
        sourceId,
        targetId,
        kind: "co_participation",
        count: taskIds.size,
        sharedTaskIds: [...taskIds].sort(compareAscii),
        claimIds: [...claimIds].sort(compareAscii),
      }),
    )
    .sort((a, b) => compareAscii(a.id, b.id));
}

export function filterSwarmGraphEdgesByRelation(
  edges: SwarmGraphRelationEdges,
  relation: SwarmGraphRelation | "all",
): readonly SwarmGraphEdgeInput[] {
  return relation === "all"
    ? [...edges.parent, ...edges.message, ...edges.coParticipation]
    : edges[relation];
}

function normalizeEdges(
  rawEdges: readonly SwarmGraphEdgeInput[],
  nodeById: ReadonlyMap<string, SwarmGraphLayoutNode>,
): {
  readonly edges: readonly SwarmGraphNormalizedEdge[];
  /** `source\0target` of every edge that has a direction. */
  readonly directedPairs: ReadonlySet<string>;
  readonly droppedCount: number;
} {
  interface RawEdgeDraft {
    readonly id: string;
    readonly sourceId: string;
    readonly targetId: string;
    readonly kind: SwarmGraphEdgeKind;
    readonly count: number;
    readonly weight: number;
    readonly lastSeq: number;
    readonly lastAtMs: number;
    readonly label: string | null;
    readonly badgeWidth: number | null;
    readonly badgeHeight: number | null;
  }

  const preDrafts: Array<{
    readonly explicitId: string | null;
    readonly sourceId: string;
    readonly targetId: string;
    readonly kind: SwarmGraphEdgeKind;
    readonly count: number;
    readonly weight: number;
    readonly lastSeq: number;
    readonly lastAtMs: number;
    readonly label: string | null;
    readonly badgeWidth: number | null;
    readonly badgeHeight: number | null;
  }> = [];
  const directedPairs = new Set<string>();
  let droppedCount = 0;

  for (const input of rawEdges) {
    const sourceId = normalizeOptionalId(input.sourceId);
    const targetId = normalizeOptionalId(input.targetId);
    if (
      sourceId === null ||
      targetId === null ||
      !nodeById.has(sourceId) ||
      !nodeById.has(targetId)
    ) {
      droppedCount += 1;
      continue;
    }

    const kind: SwarmGraphEdgeKind = input.kind ?? "message";
    const count =
      typeof input.count === "number" &&
      Number.isFinite(input.count) &&
      input.count > 0
        ? Math.trunc(input.count)
        : 1;
    const weight =
      typeof input.weight === "number" &&
      Number.isFinite(input.weight) &&
      input.weight > 0
        ? input.weight
        : count;
    const lastSeq =
      typeof input.lastSeq === "number" &&
      Number.isFinite(input.lastSeq) &&
      input.lastSeq >= 0
        ? Math.trunc(input.lastSeq)
        : 0;
    const lastAtMs =
      typeof input.lastAtMs === "number" &&
      Number.isFinite(input.lastAtMs) &&
      input.lastAtMs >= 0
        ? Math.trunc(input.lastAtMs)
        : 0;
    const label =
      typeof input.label === "string" && input.label.trim().length > 0
        ? input.label.trim()
        : null;
    const badgeWidth =
      typeof input.badgeWidth === "number" &&
      Number.isFinite(input.badgeWidth) &&
      input.badgeWidth > 0
        ? input.badgeWidth
        : null;
    const badgeHeight =
      typeof input.badgeHeight === "number" &&
      Number.isFinite(input.badgeHeight) &&
      input.badgeHeight > 0
        ? input.badgeHeight
        : null;

    if (sourceId !== targetId && kind !== "co_participation") {
      directedPairs.add(`${sourceId}\0${targetId}`);
    }

    preDrafts.push({
      explicitId: normalizeOptionalId(input.id),
      sourceId,
      targetId,
      kind,
      count,
      weight,
      lastSeq,
      lastAtMs,
      label,
      badgeWidth,
      badgeHeight,
    });
  }

  // Sort pre-drafts deterministically before generating fallback IDs so input permutation never alters IDs
  preDrafts.sort((a, b) => {
    const idA = a.explicitId ?? `${a.sourceId}->${a.targetId}:${a.kind}`;
    const idB = b.explicitId ?? `${b.sourceId}->${b.targetId}:${b.kind}`;
    const idDiff = compareAscii(idA, idB);
    if (idDiff !== 0) return idDiff;
    if (a.weight !== b.weight) return b.weight - a.weight;
    if (a.count !== b.count) return b.count - a.count;
    if (a.lastSeq !== b.lastSeq) return b.lastSeq - a.lastSeq;
    if (a.lastAtMs !== b.lastAtMs) return b.lastAtMs - a.lastAtMs;
    return compareNullableId(a.label, b.label);
  });

  const drafts: RawEdgeDraft[] = [];
  const usedIds = new Set<string>();
  for (const pre of preDrafts) {
    const baseId = pre.explicitId ?? `${pre.sourceId}->${pre.targetId}:${pre.kind}`;
    let id = baseId;
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${baseId}#${suffix}`)) {
        suffix += 1;
      }
      id = `${baseId}#${suffix}`;
    }
    usedIds.add(id);
    drafts.push({
      id,
      sourceId: pre.sourceId,
      targetId: pre.targetId,
      kind: pre.kind,
      count: pre.count,
      weight: pre.weight,
      lastSeq: pre.lastSeq,
      lastAtMs: pre.lastAtMs,
      label: pre.label,
      badgeWidth: pre.badgeWidth,
      badgeHeight: pre.badgeHeight,
    });
  }

  const normalized: SwarmGraphNormalizedEdge[] = drafts.map((draft) => ({
    ...draft,
    bidirectional:
      draft.kind !== "co_participation" &&
      draft.sourceId !== draft.targetId &&
      directedPairs.has(`${draft.targetId}\0${draft.sourceId}`),
  }));

  normalized.sort((a, b) => compareAscii(a.id, b.id));
  return { edges: normalized, directedPairs, droppedCount };
}

/**
 * Normalizes edges against the layout and computes their geometry.
 *
 * A shared-task line is undirected. It runs down the middle of the pair, or in a side
 * lane when a single directed edge already takes the middle.
 */
export function computeSwarmGraphEdges(
  layout: Pick<SwarmGraphLayoutResult, "nodeById">,
  edges: readonly SwarmGraphEdgeInput[],
  geometryOptions?: Partial<SwarmEdgeGeometryOptions>,
): {
  readonly edges: readonly SwarmGraphComputedEdge[];
  readonly droppedCount: number;
} {
  const normalized = normalizeEdges(edges, layout.nodeById);
  const { directedPairs } = normalized;
  return {
    edges: normalized.edges.map((edge) => {
      const directed = edge.kind !== "co_participation";
      const sideLane = directed
        ? edge.bidirectional
        : directedPairs.has(`${edge.sourceId}\0${edge.targetId}`) !==
          directedPairs.has(`${edge.targetId}\0${edge.sourceId}`);
      return {
        ...edge,
        geometry: computeSwarmEdgeGeometry(
          layout.nodeById.get(edge.sourceId)!,
          layout.nodeById.get(edge.targetId)!,
          { ...geometryOptions, directed, bidirectional: sideLane },
        ),
      };
    }),
    droppedCount: normalized.droppedCount,
  };
}

/**
 * End-to-end pure pipeline building the complete deterministic Swarm Graph model:
 * layout -> geometry -> density-budget edge selection -> badge placement -> focus resolution.
 */
export function buildSwarmGraphModel(
  input: BuildSwarmGraphModelInput,
): SwarmGraphModel {
  const layout = layoutSwarmGraph(
    input.nodes,
    input.viewportWidth,
    input.layout,
  );
  const { edges: allEdges, droppedCount: droppedEdgeCount } =
    computeSwarmGraphEdges(layout, input.edges, input.geometry);

  const selection = selectVisibleSwarmEdges(layout.nodes, allEdges, {
    focusNodeId: input.focusNodeId,
    budget: input.budgetOverride,
  });

  const badgeResult = placeSwarmEdgeBadges(
    selection.visibleEdges,
    layout.nodes,
    {
      ...input.badge,
      maxVisibleBadges:
        input.badge?.maxVisibleBadges ?? selection.budget.maxVisibleBadges,
      canvasBounds: input.badge?.canvasBounds ?? {
        width: layout.canvasWidth,
        height: layout.canvasHeight,
      },
    },
  );

  const focus = resolveGraphFocus(layout.nodes, allEdges, input.focusNodeId, {
    mode: input.focusMode,
  });

  return {
    layout,
    nodes: layout.nodes,
    allEdges,
    visibleEdges: selection.visibleEdges,
    hiddenEdges: selection.hiddenEdges,
    hiddenEdgeCount: selection.hiddenEdgeCount,
    droppedEdgeCount,
    budget: selection.budget,
    crossRowCrossingHints: selection.crossRowCrossingHints,
    crossRowDemotedCount: selection.crossRowDemotedCount,
    badges: badgeResult.badges,
    detailOnlyEdges: badgeResult.detailOnlyEdges,
    detailOnlyEdgeIds: badgeResult.detailOnlyEdgeIds,
    focus,
  };
}
