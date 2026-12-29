import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import type {
  SwarmDashboardMember,
  SwarmDashboardProjectionV1,
  SwarmPoolProjection,
  SwarmRoleKind,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import {
  isLegacySwarmAnnouncementMessage,
  parseBoardMessageRevision,
  type BoardAgentDisplayMap,
} from "./swarm-board-model.ts";
import {
  buildSwarmGraphCoParticipationEdges,
  buildSwarmGraphParentEdges,
  buildSwarmGraphTopology,
  computeSwarmGraphEdges,
  filterSwarmGraphEdgesByRelation,
  layoutSwarmGraph,
  placeSwarmEdgeBadges,
  resolveGraphFocus,
  resolveSwarmGraphRelation,
  selectVisibleSwarmEdges,
  SWARM_GRAPH_RELATIONS,
  type SwarmGraphBadgePlacementResult,
  type SwarmGraphComputedEdge,
  type SwarmGraphCoParticipationEdge,
  type SwarmGraphEdgeInput,
  type SwarmGraphEdgeSelectionResult,
  type SwarmGraphFocusEdgeRole,
  type SwarmGraphFocusMode,
  type SwarmGraphFocusNodeRole,
  type SwarmGraphFocusResolution,
  type SwarmGraphLayoutNode,
  type SwarmGraphLayoutResult,
  type SwarmGraphNodeInput,
  type SwarmGraphRelation,
  type SwarmGraphRotatedSegment,
  type SwarmGraphSelectedEdge,
} from "./swarm-graph-model.ts";
import {
  buildOfficialMembersModel,
  type SwarmMemberItem,
  type SwarmMemberStatusBadge,
  type SwarmOfficialMembersModel,
} from "./swarm-members-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

type PluginTheme = PluginSurfaceProps["theme"];

export const SWARM_GRAPH_DEFAULT_VIEWPORT_WIDTH = 640;
export const SWARM_GRAPH_DEFAULT_MAX_CANVAS_HEIGHT = 420;
export const SWARM_GRAPH_HIGH_FREQUENCY_MIN_COUNT = 2;
const SHARED_TASK_LINE_HEIGHT = 4;

/** Narrows down the messages. Leaves reporting lines and shared tasks alone. */
export type SwarmGraphRelationFilter = "all" | "high_frequency" | "direct";
/** Which relations to draw. Only pool boards have more than messages. */
export type SwarmGraphRelationKind = "all" | SwarmGraphRelation;
const RELATION_KINDS: readonly SwarmGraphRelationKind[] = [
  "all",
  ...SWARM_GRAPH_RELATIONS,
];
export type SwarmGraphRoleFilter = "all" | SwarmRoleKind;

export interface SwarmGraphProps {
  /** Authoritative v0.20.0 dashboard projection (null/undefined on legacy server or empty run). */
  readonly dashboard?: SwarmDashboardProjectionV1 | null;
  /**
   * The run's worker pool. Pass `pool` from the activity store's snapshot, since
   * the copy on `dashboard` can be older. Without it, the graph stays as in v0.21.
   */
  readonly pool?: SwarmPoolProjection | null;
  /** Optional board summary fallback for legacy servers or when tasks/messages are passed via board. */
  readonly board?: WorkspaceSwarmBoardSummary | null;
  /** Recent board messages (fallback edge source when dashboard.graph is unavailable). */
  readonly recentMessages?: readonly WorkspaceSwarmMessageSummary[];
  /** Current run tasks (used for member task binding and detail actions). */
  readonly tasks?: readonly WorkspaceSwarmTaskSummary[];
  /** Disambiguated display parts map (from buildSwarmDashboardAgentDisplayPartsMap). */
  readonly agentDisplayMap?: BoardAgentDisplayMap | null;
  /** Current workspace ID (for cross-workspace badge and navigation hint). */
  readonly currentWorkspaceId?: string | null;
  /** Root commander agent ID fallback when dashboard is absent. */
  readonly rootCommanderId?: string | null;
  /** Paseo plugin host theme. */
  readonly theme: PluginTheme;
  /** Optional explicit locale string (falls back to useTranslation locale). */
  readonly locale?: string;
  /** True when connected to a legacy server without v0.20.0 dashboard projection. */
  readonly isLegacyServer?: boolean;
  /** Optional initial focused agent ID (uncontrolled mode). */
  readonly initialFocusAgentId?: string | null;
  /** Optional controlled focused agent ID (synced by parent shell). */
  readonly focusedAgentId?: string | null;
  /** Called whenever the focused agent ID changes (or is cleared with null). */
  readonly onFocusAgentChange?: (agentId: string | null) => void;
  /** Max bounded height for the outer vertical ScrollView (defaults to 420). */
  readonly maxCanvasHeight?: number;
  /** Callback to open a member's session (invoked only when member.navigable is true). */
  readonly onOpenAgent?: (member: SwarmMemberItem) => void;
  /** Callback to switch to Board tab filtered by this member. */
  readonly onFilterBoardByMember?: (agentId: string) => void;
  /** Callback to switch to Board tab filtered to @all commander announcements. */
  readonly onFilterBoardAnnouncements?: () => void;
  /** Callback to jump to Overview and highlight the member's bound task. */
  readonly onJumpToTask?: (taskId: string) => void;
  /** Callback to switch to Members tab and scroll to the focused member. */
  readonly onViewMemberInMembers?: (agentId: string) => void;
  /** Optional toast feedback callback. */
  readonly onToast?: (message: string) => void;
}

export interface SwarmGraphDerivedData {
  readonly officialMembers: SwarmOfficialMembersModel;
  readonly hasPool: boolean;
  /** Messages only. */
  readonly rawEdges: readonly SwarmGraphEdgeInput[];
  /** One per pair of members with a shared task. Empty without the pool. */
  readonly coParticipationEdges: readonly SwarmGraphCoParticipationEdge[];
  readonly rootCommanderId: string | null;
  readonly rootAnnouncementCount: number;
  readonly retainedMessageCount: number;
  readonly edgesTruncatedByServer: boolean;
  readonly isLegacyDegraded: boolean;
  readonly availableRoleFilters: readonly SwarmRoleKind[];
  readonly hasMembers: boolean;
}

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

export interface DeriveSwarmGraphDataInput {
  readonly dashboard?: SwarmDashboardProjectionV1 | null;
  readonly pool?: SwarmPoolProjection | null;
  readonly board?: WorkspaceSwarmBoardSummary | null;
  readonly recentMessages?: readonly WorkspaceSwarmMessageSummary[] | null;
  readonly tasks?: readonly WorkspaceSwarmTaskSummary[] | null;
  readonly agentDisplayMap?: BoardAgentDisplayMap | null;
  readonly currentWorkspaceId?: string | null;
  readonly rootCommanderId?: string | null;
  readonly isLegacyServer?: boolean;
}

export interface SwarmGraphFilterState {
  readonly relationKind: SwarmGraphRelationKind;
  readonly relationFilter: SwarmGraphRelationFilter;
  readonly roleFilter: SwarmGraphRoleFilter;
  readonly activeOnly: boolean;
  readonly focusMode: SwarmGraphFocusMode;
}

export interface SwarmGraphSceneSnapshot {
  readonly derived: SwarmGraphDerivedData;
  readonly visibleMembers: readonly SwarmMemberItem[];
  readonly topologyKey: string;
  readonly layout: SwarmGraphLayoutResult;
  readonly computedEdges: readonly SwarmGraphComputedEdge[];
  readonly edgeSelection: SwarmGraphEdgeSelectionResult;
  readonly badgePlacement: SwarmGraphBadgePlacementResult;
  readonly focus: SwarmGraphFocusResolution;
  readonly effectiveFocusNodeId: string | null;
  readonly selectedDetail: SwarmGraphSelectedNodeDetail | null;
  readonly sharedTaskPeers: readonly SwarmGraphSharedTaskPeer[];
}

function normalizeId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function compareAscii(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function isActiveStatusBadge(badge: SwarmMemberStatusBadge): boolean {
  return (
    badge === "running" ||
    badge === "initializing" ||
    badge === "pendingWakeup"
  );
}

function isZhLocale(locale: string | null | undefined): boolean {
  if (!locale) return false;
  return locale.toLowerCase().startsWith("zh");
}

function getInlineGraphLabels(locale: string | null | undefined) {
  const zh = isZhLocale(locale);
  return {
    relationHighFreq: zh ? "仅高频 (2+)" : "High freq (2+)",
    relationDirect: zh ? "仅直连" : "Direct links",
    focusModeDirect: zh ? "直连" : "Direct",
    focusModeTransitive: zh ? "传递" : "Transitive",
    hiddenEdgeBadge: zh ? "已折叠" : "Collapsed",
    closeLabel: zh ? "关闭" : "Close",
    messagesUnit: zh ? "条" : "msgs",
  } as const;
}

function getMemberStatusLabelKey(
  badge: SwarmMemberStatusBadge,
):
  | "members.status.running"
  | "members.status.initializing"
  | "members.status.idle"
  | "members.status.pendingWakeup"
  | "members.status.error" {
  switch (badge) {
    case "running":
      return "members.status.running";
    case "initializing":
      return "members.status.initializing";
    case "pendingWakeup":
      return "members.status.pendingWakeup";
    case "error":
      return "members.status.error";
    case "idle":
    default:
      return "members.status.idle";
  }
}

function getRoleKindLabelKey(
  roleKind: SwarmRoleKind,
):
  | "members.roleKind.commander"
  | "members.roleKind.lead"
  | "members.roleKind.worker"
  | "members.roleKind.helper" {
  switch (roleKind) {
    case "commander":
      return "members.roleKind.commander";
    case "lead":
      return "members.roleKind.lead";
    case "helper":
      return "members.roleKind.helper";
    case "worker":
    default:
      return "members.roleKind.worker";
  }
}

/** The title of the member's current task, unless it only repeats the task ID. */
function getCurrentTaskTitle(member: SwarmMemberItem): string | null {
  const title = member.taskTitle?.trim();
  return title && title !== member.taskId ? title : null;
}

function synthesizeLegacyMembers(
  rootCommanderId: string | null,
  tasks: readonly WorkspaceSwarmTaskSummary[],
  recentMessages: readonly WorkspaceSwarmMessageSummary[],
  currentWorkspaceId: string | null,
): readonly SwarmDashboardMember[] {
  const byId = new Map<string, SwarmDashboardMember>();

  const hasBoardSignals = tasks.length > 0 || recentMessages.length > 0;
  if (!hasBoardSignals) {
    return [];
  }

  if (rootCommanderId) {
    byId.set(rootCommanderId, {
      agentId: rootCommanderId,
      roleId: null,
      roleKind: "commander",
      parentAgentId: null,
      taskId: null,
      status: "idle",
      pendingWakeup: false,
      agentWorkspaceId: currentWorkspaceId,
      navigable: false,
    });
  }

  for (const task of tasks) {
    const ownerId = normalizeId(task.ownerAgentId);
    if (!ownerId || byId.has(ownerId)) continue;
    const roleKind: SwarmRoleKind = task.allowLeadSpawn ? "lead" : "worker";
    const status: SwarmDashboardMember["status"] =
      task.status === "in_progress"
        ? "running"
        : task.status === "failed"
          ? "error"
          : "idle";
    byId.set(ownerId, {
      agentId: ownerId,
      roleId: normalizeId(task.ownerRoleId) ?? normalizeId(task.roleId),
      roleKind,
      parentAgentId: rootCommanderId,
      taskId: normalizeId(task.taskId),
      status,
      pendingWakeup: false,
      agentWorkspaceId: normalizeId(task.workspaceId) ?? currentWorkspaceId,
      navigable: false,
    });
  }

  for (const msg of recentMessages) {
    const fromId = normalizeId(msg.fromAgentId);
    if (fromId && !byId.has(fromId)) {
      byId.set(fromId, {
        agentId: fromId,
        roleId: normalizeId(msg.fromRoleId),
        roleKind:
          rootCommanderId !== null && fromId === rootCommanderId
            ? "commander"
            : "worker",
        parentAgentId:
          rootCommanderId !== null && fromId === rootCommanderId
            ? null
            : rootCommanderId,
        taskId: normalizeId(msg.taskId),
        status: "idle",
        pendingWakeup: false,
        agentWorkspaceId: currentWorkspaceId,
        navigable: false,
      });
    }
    const toId = normalizeId(msg.toAgentId);
    if (toId && !byId.has(toId)) {
      byId.set(toId, {
        agentId: toId,
        roleId: normalizeId(msg.toRoleId),
        roleKind:
          rootCommanderId !== null && toId === rootCommanderId
            ? "commander"
            : "worker",
        parentAgentId:
          rootCommanderId !== null && toId === rootCommanderId
            ? null
            : rootCommanderId,
        taskId: normalizeId(msg.toTaskId),
        status: "idle",
        pendingWakeup: false,
        agentWorkspaceId: currentWorkspaceId,
        navigable: false,
      });
    }
  }

  return [...byId.values()];
}

function buildLegacyFallbackEdges(
  recentMessages: readonly WorkspaceSwarmMessageSummary[],
  rootCommanderId: string | null,
): {
  readonly edges: readonly SwarmGraphEdgeInput[];
  readonly rootAnnouncementCount: number;
  readonly retainedMessageCount: number;
} {
  const seenMessageIds = new Set<string>();
  const edgeMap = new Map<
    string,
    {
      sourceId: string;
      targetId: string;
      count: number;
      lastSeq: number;
      lastAtMs: number;
    }
  >();
  let rootAnnouncementCount = 0;

  for (const msg of recentMessages) {
    const messageId = normalizeId(msg.messageId);
    if (messageId) {
      if (seenMessageIds.has(messageId)) continue;
      seenMessageIds.add(messageId);
    }

    if (isLegacySwarmAnnouncementMessage(msg, rootCommanderId)) {
      rootAnnouncementCount += 1;
      continue;
    }

    const fromId = normalizeId(msg.fromAgentId);
    const toId = normalizeId(msg.toAgentId);
    if (!fromId || !toId || fromId === toId) continue;

    const key = `${fromId}\0${toId}`;
    const rev = parseBoardMessageRevision(msg.messageId) ?? 0;
    const atMs =
      typeof msg.createdAtMs === "number" && Number.isFinite(msg.createdAtMs)
        ? msg.createdAtMs
        : 0;
    const existing = edgeMap.get(key);
    if (existing) {
      existing.count += 1;
      if (rev > existing.lastSeq) existing.lastSeq = rev;
      if (atMs > existing.lastAtMs) existing.lastAtMs = atMs;
    } else {
      edgeMap.set(key, {
        sourceId: fromId,
        targetId: toId,
        count: 1,
        lastSeq: rev,
        lastAtMs: atMs,
      });
    }
  }

  const edges: SwarmGraphEdgeInput[] = [...edgeMap.values()]
    .sort((a, b) => {
      const sCmp = compareAscii(a.sourceId, b.sourceId);
      if (sCmp !== 0) return sCmp;
      return compareAscii(a.targetId, b.targetId);
    })
    .map((entry) => ({
      id: `${entry.sourceId}->${entry.targetId}`,
      sourceId: entry.sourceId,
      targetId: entry.targetId,
      kind: "message" as const,
      count: entry.count,
      weight: entry.count,
      lastSeq: entry.lastSeq,
      lastAtMs: entry.lastAtMs,
      label: String(entry.count),
    }));

  return {
    edges,
    rootAnnouncementCount,
    retainedMessageCount:
      seenMessageIds.size > 0 ? seenMessageIds.size : recentMessages.length,
  };
}

/**
 * Pure adapter that converts authoritative `SwarmDashboardProjectionV1` (or legacy
 * fallback `recentMessages` / `tasks`) into official members, directed graph edges,
 * `@all` announcement count, and window metadata. Shared tasks come from `pool` and
 * are never mixed into the messages.
 */
export function deriveSwarmGraphData(
  input: DeriveSwarmGraphDataInput,
): SwarmGraphDerivedData {
  const effectiveTasks = input.tasks ?? input.board?.tasks ?? [];
  const effectiveMessages =
    input.recentMessages ?? input.board?.recentMessages ?? [];
  const currentWorkspaceId = normalizeId(input.currentWorkspaceId);
  const effectiveRootId =
    normalizeId(input.dashboard?.rootCommanderId) ??
    normalizeId(input.rootCommanderId);

  const hasAuthoritativeDashboard =
    !input.isLegacyServer && input.dashboard != null;
  const hasAuthoritativeGraph =
    hasAuthoritativeDashboard && input.dashboard?.graph != null;

  const rawMembers: readonly SwarmDashboardMember[] = hasAuthoritativeDashboard
    ? input.dashboard!.members
    : synthesizeLegacyMembers(
        effectiveRootId,
        effectiveTasks,
        effectiveMessages,
        currentWorkspaceId,
      );

  const officialMembers = buildOfficialMembersModel({
    members: rawMembers,
    rootCommanderId: effectiveRootId,
    membersTotal: hasAuthoritativeDashboard
      ? input.dashboard!.membersTotal
      : rawMembers.length,
    truncated: hasAuthoritativeDashboard ? input.dashboard!.truncated : false,
    tasks: effectiveTasks,
    graph: hasAuthoritativeGraph ? input.dashboard!.graph : null,
    recentMessages: effectiveMessages,
    currentWorkspaceId,
    agentDisplayMap: input.agentDisplayMap,
    pool: input.pool,
  });

  const resolvedRootId = officialMembers.commander?.agentId ?? effectiveRootId;

  let rawEdges: readonly SwarmGraphEdgeInput[] = [];
  let rootAnnouncementCount = 0;
  let retainedMessageCount = 0;
  let edgesTruncatedByServer = false;
  let isLegacyDegraded = Boolean(input.isLegacyServer || !hasAuthoritativeGraph);

  if (hasAuthoritativeGraph && input.dashboard?.graph) {
    const graph = input.dashboard.graph;
    isLegacyDegraded = false;
    rootAnnouncementCount = Math.max(0, Math.trunc(graph.rootAnnouncementCount));
    retainedMessageCount = Math.max(0, Math.trunc(graph.retainedMessageCount));
    edgesTruncatedByServer = Boolean(graph.edgesTruncated);
    rawEdges = graph.edges
      .filter((edge) => {
        const from = normalizeId(edge.fromAgentId);
        const to = normalizeId(edge.toAgentId);
        return from !== null && to !== null && from !== to && edge.count > 0;
      })
      .map((edge) => {
        const from = edge.fromAgentId.trim();
        const to = edge.toAgentId.trim();
        const count = Math.max(1, Math.trunc(edge.count));
        const lastRev = Math.max(0, Math.trunc(edge.lastRevision));
        return {
          id: `${from}->${to}`,
          sourceId: from,
          targetId: to,
          kind: "message" as const,
          count,
          weight: count,
          lastSeq: lastRev,
          label: String(count),
        };
      });
  } else {
    const fallback = buildLegacyFallbackEdges(effectiveMessages, resolvedRootId);
    rawEdges = fallback.edges;
    rootAnnouncementCount = fallback.rootAnnouncementCount;
    retainedMessageCount = fallback.retainedMessageCount;
    edgesTruncatedByServer = false;
  }

  const roleSet = new Set<SwarmRoleKind>();
  for (const member of officialMembers.orderedRows) {
    if (!member.isRootCommander) {
      roleSet.add(member.roleKind);
    }
  }
  const roleOrder: readonly SwarmRoleKind[] = ["lead", "worker", "helper"];
  const availableRoleFilters = roleOrder.filter((kind) => roleSet.has(kind));

  return {
    officialMembers,
    hasPool: input.pool != null,
    rawEdges,
    coParticipationEdges: buildSwarmGraphCoParticipationEdges(
      input.pool?.coParticipationEdges,
    ),
    rootCommanderId: resolvedRootId,
    rootAnnouncementCount,
    retainedMessageCount,
    edgesTruncatedByServer,
    isLegacyDegraded,
    availableRoleFilters,
    hasMembers: officialMembers.orderedRows.length > 0,
  };
}

/**
 * Filters the official member list by explicit user role / active-only selection.
 * Root commander is kept as structural anchor when filtering by role so depth hierarchy
 * remains legible; activeOnly filters strictly to active sessions.
 */
export function filterSwarmGraphMembers(
  members: readonly SwarmMemberItem[],
  options: {
    readonly roleFilter: SwarmGraphRoleFilter;
    readonly activeOnly: boolean;
  },
): readonly SwarmMemberItem[] {
  return members.filter((member) => {
    if (options.activeOnly && !isActiveStatusBadge(member.statusBadge)) {
      return false;
    }
    if (options.roleFilter !== "all") {
      if (member.isRootCommander) return true;
      if (member.roleKind !== options.roleFilter) return false;
    }
    return true;
  });
}

/**
 * Projects members into purely structural layout inputs.
 * Intentionally omits volatile fields (display title, status, badge counts)
 * so node coordinates never jitter on renames or runtime status transitions.
 * With a pool, `buildSwarmGraphTopology` leaves out `taskId` as well.
 */
export function buildStructuralGraphNodeInputs(
  members: readonly SwarmMemberItem[],
): readonly SwarmGraphNodeInput[] {
  return members.map((member) => ({
    id: member.agentId,
    agentId: member.agentId,
    taskId: member.taskId,
    roleId: member.roleId,
    roleKind: member.roleKind,
    parentId: member.parentAgentId,
    isRoot: member.isRootCommander,
  }));
}

/**
 * Filters messages according to the selected relation filter.
 */
export function filterSwarmGraphEdges(
  rawEdges: readonly SwarmGraphEdgeInput[],
  nodeById: ReadonlyMap<string, SwarmGraphLayoutNode>,
  relationFilter: SwarmGraphRelationFilter,
  rootNodeId: string | null,
): readonly SwarmGraphEdgeInput[] {
  return rawEdges.filter((edge) => {
    const sourceNode = nodeById.get(edge.sourceId);
    const targetNode = nodeById.get(edge.targetId);
    if (!sourceNode || !targetNode || edge.sourceId === edge.targetId) {
      return false;
    }

    const count = edge.count ?? 1;
    if (relationFilter === "high_frequency") {
      return count >= SWARM_GRAPH_HIGH_FREQUENCY_MIN_COUNT;
    }

    if (relationFilter === "direct") {
      const isDirectParentChild =
        sourceNode.resolvedParentId === targetNode.id ||
        targetNode.resolvedParentId === sourceNode.id;
      const isRootDepth1 =
        rootNodeId !== null &&
        ((sourceNode.id === rootNodeId && targetNode.tier === "depth1") ||
          (targetNode.id === rootNodeId && sourceNode.tier === "depth1"));
      return isDirectParentChild || isRootDepth1;
    }

    return true;
  });
}

/**
 * Collects the edges to draw. Without a pool there are only messages, as in v0.21.
 */
export function selectSwarmGraphEdgeInputs(
  derived: Pick<
    SwarmGraphDerivedData,
    "hasPool" | "rawEdges" | "coParticipationEdges"
  >,
  layout: SwarmGraphLayoutResult,
  filter: Pick<SwarmGraphFilterState, "relationKind" | "relationFilter">,
): readonly SwarmGraphEdgeInput[] {
  const message = filterSwarmGraphEdges(
    derived.rawEdges,
    layout.nodeById,
    filter.relationFilter,
    layout.rootNodeId,
  );
  if (!derived.hasPool) return message;

  let parent = buildSwarmGraphParentEdges(layout.nodes);
  if (filter.relationKind === "all") {
    // A message from parent to child is drawn right over their reporting line. Leaving
    // that line out saves edge budget for shared tasks, which are the first to collapse.
    const pairs = new Set(
      message.map((edge) => `${edge.sourceId}\0${edge.targetId}`),
    );
    parent = parent.filter(
      (edge) => !pairs.has(`${edge.sourceId}\0${edge.targetId}`),
    );
  }
  return filterSwarmGraphEdgesByRelation(
    { parent, message, coParticipation: derived.coParticipationEdges },
    filter.relationKind,
  );
}

/** Picks the edges that count as messages, the only ones message totals may include. */
export function selectSwarmGraphMessageEdges(
  edges: readonly SwarmGraphComputedEdge[],
): readonly SwarmGraphComputedEdge[] {
  return edges.filter(
    (edge) => resolveSwarmGraphRelation(edge.kind) === "message",
  );
}

/**
 * Toggles focused node selection: tapping the currently focused node clears focus.
 */
export function toggleSwarmGraphFocus(
  currentFocusId: string | null,
  clickedNodeId: string,
): string | null {
  return currentFocusId === clickedNodeId ? null : clickedNodeId;
}

/**
 * Builds the bottom detail panel model for the selected node, including edges whose
 * canvas badge collided or was collapsed by density budgets so no count is ever lost.
 *
 * Every edge adds to the message totals, so pass messages only.
 */
export function buildSwarmGraphDetailForNode(
  nodeId: string | null,
  membersById: ReadonlyMap<string, SwarmMemberItem>,
  messageEdges: readonly SwarmGraphComputedEdge[],
  visibleEdgeIdSet: ReadonlySet<string>,
  detailOnlyEdgeIdSet: ReadonlySet<string>,
): SwarmGraphSelectedNodeDetail | null {
  if (!nodeId) return null;
  const member = membersById.get(nodeId);
  if (!member) return null;

  const incomingEdges: SwarmGraphDetailEdgeItem[] = [];
  const outgoingEdges: SwarmGraphDetailEdgeItem[] = [];
  let incomingMessageTotal = 0;
  let outgoingMessageTotal = 0;
  let hasDetailOnlyOverflow = false;

  for (const edge of messageEdges) {
    if (edge.targetId === nodeId) {
      const peer = membersById.get(edge.sourceId);
      const isDetailOnlyBadge = detailOnlyEdgeIdSet.has(edge.id);
      const isHiddenByBudget = !visibleEdgeIdSet.has(edge.id);
      if (isDetailOnlyBadge || isHiddenByBudget) {
        hasDetailOnlyOverflow = true;
      }
      incomingMessageTotal += edge.count;
      incomingEdges.push({
        edgeId: edge.id,
        direction: "incoming",
        peerAgentId: edge.sourceId,
        peerLabel: peer?.display.label ?? edge.sourceId,
        peerDisambiguator: peer?.display.disambiguator ?? null,
        count: edge.count,
        lastSeq: edge.lastSeq,
        isDetailOnlyBadge,
        isHiddenByBudget,
      });
    } else if (edge.sourceId === nodeId) {
      const peer = membersById.get(edge.targetId);
      const isDetailOnlyBadge = detailOnlyEdgeIdSet.has(edge.id);
      const isHiddenByBudget = !visibleEdgeIdSet.has(edge.id);
      if (isDetailOnlyBadge || isHiddenByBudget) {
        hasDetailOnlyOverflow = true;
      }
      outgoingMessageTotal += edge.count;
      outgoingEdges.push({
        edgeId: edge.id,
        direction: "outgoing",
        peerAgentId: edge.targetId,
        peerLabel: peer?.display.label ?? edge.targetId,
        peerDisambiguator: peer?.display.disambiguator ?? null,
        count: edge.count,
        lastSeq: edge.lastSeq,
        isDetailOnlyBadge,
        isHiddenByBudget,
      });
    }
  }

  const sortByCountDesc = (
    a: SwarmGraphDetailEdgeItem,
    b: SwarmGraphDetailEdgeItem,
  ) => {
    if (a.count !== b.count) return b.count - a.count;
    if (a.lastSeq !== b.lastSeq) return b.lastSeq - a.lastSeq;
    return compareAscii(a.peerAgentId, b.peerAgentId);
  };

  incomingEdges.sort(sortByCountDesc);
  outgoingEdges.sort(sortByCountDesc);

  return {
    member,
    incomingEdges,
    outgoingEdges,
    incomingMessageTotal,
    outgoingMessageTotal,
    hasDetailOnlyOverflow,
  };
}

/**
 * Lists the members that share tasks with the selected node, most shared tasks first.
 * `computedEdges` limits the list to what the current filters let through.
 */
export function buildSwarmGraphSharedTaskPeers(
  nodeId: string | null,
  membersById: ReadonlyMap<string, SwarmMemberItem>,
  coParticipationEdges: readonly SwarmGraphCoParticipationEdge[],
  computedEdges: readonly SwarmGraphComputedEdge[],
): readonly SwarmGraphSharedTaskPeer[] {
  if (!nodeId) return [];
  const computedIds = new Set(computedEdges.map((edge) => edge.id));
  const peers: SwarmGraphSharedTaskPeer[] = [];
  for (const { id, sourceId, targetId, sharedTaskIds } of coParticipationEdges) {
    if (!computedIds.has(id)) continue;
    if (sourceId !== nodeId && targetId !== nodeId) continue;
    const member = membersById.get(sourceId === nodeId ? targetId : sourceId);
    if (member) peers.push({ member, taskIds: sharedTaskIds });
  }
  return peers.sort(
    (a, b) =>
      b.taskIds.length - a.taskIds.length ||
      compareAscii(a.member.agentId, b.member.agentId),
  );
}

/**
 * Pure end-to-end scene snapshot helper mirroring the exact staged pipeline inside `SwarmGraph`.
 */
export function buildSwarmGraphSceneSnapshot(
  input: DeriveSwarmGraphDataInput & {
    readonly viewportWidth?: number;
    readonly filter?: Partial<SwarmGraphFilterState>;
    readonly focusNodeId?: string | null;
  },
): SwarmGraphSceneSnapshot {
  const derived = deriveSwarmGraphData(input);
  const filter: SwarmGraphFilterState = {
    relationKind: input.filter?.relationKind ?? "all",
    relationFilter: input.filter?.relationFilter ?? "all",
    roleFilter: input.filter?.roleFilter ?? "all",
    activeOnly: input.filter?.activeOnly ?? false,
    focusMode: input.filter?.focusMode ?? "direct",
  };
  const visibleMembers = filterSwarmGraphMembers(
    derived.officialMembers.orderedRows,
    {
      roleFilter: filter.roleFilter,
      activeOnly: filter.activeOnly,
    },
  );
  const topology = buildSwarmGraphTopology(
    buildStructuralGraphNodeInputs(visibleMembers),
    { poolMode: derived.hasPool },
  );
  const viewportWidth =
    typeof input.viewportWidth === "number" &&
    Number.isFinite(input.viewportWidth) &&
    input.viewportWidth > 0
      ? input.viewportWidth
      : SWARM_GRAPH_DEFAULT_VIEWPORT_WIDTH;

  const layout = layoutSwarmGraph(topology.nodes, viewportWidth);
  const { edges: computedEdges } = computeSwarmGraphEdges(
    layout,
    selectSwarmGraphEdgeInputs(derived, layout, filter),
  );
  const effectiveFocusNodeId =
    input.focusNodeId && layout.nodeById.has(input.focusNodeId)
      ? input.focusNodeId
      : null;

  const edgeSelection = selectVisibleSwarmEdges(layout.nodes, computedEdges, {
    focusNodeId: effectiveFocusNodeId,
  });
  const badgePlacement = placeSwarmEdgeBadges(
    selectSwarmGraphMessageEdges(edgeSelection.visibleEdges),
    layout.nodes,
    {
      maxVisibleBadges: edgeSelection.budget.maxVisibleBadges,
      canvasBounds: {
        width: layout.canvasWidth,
        height: layout.canvasHeight,
      },
    },
  );
  const focus = resolveGraphFocus(
    layout.nodes,
    computedEdges,
    effectiveFocusNodeId,
    { mode: filter.focusMode },
  );

  const visibleEdgeIdSet = new Set(
    edgeSelection.visibleEdges.map((edge) => edge.id),
  );
  const detailOnlyEdgeIdSet = new Set(badgePlacement.detailOnlyEdgeIds);
  const selectedDetail = buildSwarmGraphDetailForNode(
    effectiveFocusNodeId,
    derived.officialMembers.byAgentId,
    selectSwarmGraphMessageEdges(computedEdges),
    visibleEdgeIdSet,
    detailOnlyEdgeIdSet,
  );
  const sharedTaskPeers = buildSwarmGraphSharedTaskPeers(
    effectiveFocusNodeId,
    derived.officialMembers.byAgentId,
    derived.coParticipationEdges,
    computedEdges,
  );

  return {
    derived,
    visibleMembers,
    topologyKey: topology.key,
    layout,
    computedEdges,
    edgeSelection,
    badgePlacement,
    focus,
    effectiveFocusNodeId,
    selectedDetail,
    sharedTaskPeers,
  };
}

function resolveStatusDotColor(
  badge: SwarmMemberStatusBadge,
  theme: PluginTheme,
): string {
  switch (badge) {
    case "running":
      return theme.colors.statusSuccess;
    case "initializing":
      return theme.colors.accent;
    case "pendingWakeup":
      return theme.colors.statusWarning;
    case "error":
      return theme.colors.statusDanger;
    case "idle":
    default:
      return theme.colors.foregroundMuted;
  }
}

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

/**
 * Returns true iff the Members tab actually renders a row for `agentId` under
 * the current dashboard directory projection. On legacy servers (`dashboard == null`)
 * Members renders no directory rows, so Graph hides "View in Members".
 */
export function canLocateGraphMemberInMembers(
  dashboard: SwarmDashboardProjectionV1 | null | undefined,
  agentId: string | null | undefined,
): boolean {
  if (!dashboard) return false;
  const normalizedTarget = normalizeId(agentId);
  if (!normalizedTarget) return false;
  for (const member of dashboard.members) {
    if (normalizeId(member.agentId) === normalizedTarget) {
      return true;
    }
  }
  for (const other of dashboard.otherAgents) {
    if (normalizeId(other.agentId) === normalizedTarget) {
      return true;
    }
  }
  return false;
}

/**
 * Pure React Native Swarm Relationship Graph (Blueprint Section 6.1-6.7).
 *
 * Uses zero HTML, SVG, Canvas, CSS, or timers: every edge, arrowhead, count badge,
 * and member capsule is rendered with standard React Native primitives and Paseo SDK UI.
 */
export function SwarmGraph({
  dashboard,
  pool,
  board,
  recentMessages,
  tasks,
  agentDisplayMap,
  currentWorkspaceId,
  rootCommanderId,
  theme,
  locale: localeOverride,
  isLegacyServer = false,
  initialFocusAgentId = null,
  focusedAgentId,
  onFocusAgentChange,
  maxCanvasHeight = SWARM_GRAPH_DEFAULT_MAX_CANVAS_HEIGHT,
  onOpenAgent,
  onFilterBoardByMember,
  onFilterBoardAnnouncements,
  onJumpToTask,
  onViewMemberInMembers,
  onToast,
}: SwarmGraphProps) {
  const { t, locale: runtimeLocale } = useTranslation(swarmMessages);
  const effectiveLocale = localeOverride ?? runtimeLocale;
  const inlineLabels = useMemo(
    () => getInlineGraphLabels(effectiveLocale),
    [effectiveLocale],
  );

  const [measuredWidth, setMeasuredWidth] = useState<number>(
    SWARM_GRAPH_DEFAULT_VIEWPORT_WIDTH,
  );
  const [selectedRelationKind, setRelationKind] =
    useState<SwarmGraphRelationKind>("all");
  const [relationFilter, setRelationFilter] =
    useState<SwarmGraphRelationFilter>("all");
  const [roleFilter, setRoleFilter] = useState<SwarmGraphRoleFilter>("all");
  const [activeOnly, setActiveOnly] = useState<boolean>(false);
  const [focusMode, setFocusMode] = useState<SwarmGraphFocusMode>("direct");
  const [uncontrolledFocusId, setUncontrolledFocusId] = useState<string | null>(
    initialFocusAgentId,
  );
  const [announcementExplainOpen, setAnnouncementExplainOpen] =
    useState<boolean>(false);

  const rawFocusId =
    focusedAgentId !== undefined ? focusedAgentId : uncontrolledFocusId;

  const updateFocusId = useCallback(
    (nextId: string | null) => {
      if (focusedAgentId === undefined) {
        setUncontrolledFocusId(nextId);
      }
      onFocusAgentChange?.(nextId);
    },
    [focusedAgentId, onFocusAgentChange],
  );

  const handleContainerLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.floor(event.nativeEvent.layout.width);
    if (Number.isFinite(nextWidth) && nextWidth >= 240) {
      setMeasuredWidth((prev) =>
        Math.abs(prev - nextWidth) >= 4 ? nextWidth : prev,
      );
    }
  }, []);

  // Derive authoritative members, directed edges, and window scope.
  const derived = useMemo(
    () =>
      deriveSwarmGraphData({
        dashboard,
        pool,
        board,
        recentMessages,
        tasks,
        agentDisplayMap,
        currentWorkspaceId,
        rootCommanderId,
        isLegacyServer,
      }),
    [
      dashboard,
      pool,
      board,
      recentMessages,
      tasks,
      agentDisplayMap,
      currentWorkspaceId,
      rootCommanderId,
      isLegacyServer,
    ],
  );
  // Without a pool there are no buttons to undo an earlier choice, so ignore it.
  const relationKind = derived.hasPool ? selectedRelationKind : "all";
  const showsMessages = relationKind === "all" || relationKind === "message";

  // Filter visible members by explicit role/active-only toggles.
  const visibleMembers = useMemo(
    () =>
      filterSwarmGraphMembers(derived.officialMembers.orderedRows, {
        roleFilter,
        activeOnly,
      }),
    [derived.officialMembers.orderedRows, roleFilter, activeOnly],
  );

  // Stage 1: Structural layout caching. Coordinates depend ONLY on the topology key + measuredWidth.
  // Renames, status transitions, and focus changes NEVER invalidate this cache, and neither
  // does a pool worker that switches tasks.
  const topology = useMemo(
    () =>
      buildSwarmGraphTopology(buildStructuralGraphNodeInputs(visibleMembers), {
        poolMode: derived.hasPool,
      }),
    [visibleMembers, derived.hasPool],
  );
  const stableTopologyRef = useRef(topology);
  if (stableTopologyRef.current.key !== topology.key) {
    stableTopologyRef.current = topology;
  }
  const stableStructuralNodes = stableTopologyRef.current.nodes;

  const layout = useMemo(
    () => layoutSwarmGraph(stableStructuralNodes, measuredWidth),
    [stableStructuralNodes, measuredWidth],
  );

  // Stage 2: Filtered edges & geometry (reuses layout without touching node coordinates).
  const computedEdges = useMemo(
    () =>
      computeSwarmGraphEdges(
        layout,
        selectSwarmGraphEdgeInputs(derived, layout, {
          relationKind,
          relationFilter,
        }),
      ).edges,
    [derived, layout, relationKind, relationFilter],
  );

  const effectiveFocusNodeId = useMemo(
    () => (rawFocusId && layout.nodeById.has(rawFocusId) ? rawFocusId : null),
    [rawFocusId, layout.nodeById],
  );

  // Stage 3: Density-budget edge selection.
  const edgeSelection = useMemo(
    () =>
      selectVisibleSwarmEdges(layout.nodes, computedEdges, {
        focusNodeId: effectiveFocusNodeId,
      }),
    [layout.nodes, computedEdges, effectiveFocusNodeId],
  );

  // Stage 4: Collision-free count badge placement. Only messages have a count, and their
  // badges may cover the other lines.
  const badgePlacement = useMemo(
    () =>
      placeSwarmEdgeBadges(
        selectSwarmGraphMessageEdges(edgeSelection.visibleEdges),
        layout.nodes,
        {
          maxVisibleBadges: edgeSelection.budget.maxVisibleBadges,
          canvasBounds: {
            width: layout.canvasWidth,
            height: layout.canvasHeight,
          },
        },
      ),
    [
      edgeSelection.visibleEdges,
      edgeSelection.budget.maxVisibleBadges,
      layout.canvasHeight,
      layout.canvasWidth,
      layout.nodes,
    ],
  );

  // Stage 5: Upstream/downstream focus resolution.
  const focus = useMemo(
    () =>
      resolveGraphFocus(layout.nodes, computedEdges, effectiveFocusNodeId, {
        mode: focusMode,
      }),
    [layout.nodes, computedEdges, effectiveFocusNodeId, focusMode],
  );

  const visibleEdgeIdSet = useMemo(
    () => new Set(edgeSelection.visibleEdges.map((edge) => edge.id)),
    [edgeSelection.visibleEdges],
  );
  const detailOnlyEdgeIdSet = useMemo(
    () => new Set(badgePlacement.detailOnlyEdgeIds),
    [badgePlacement.detailOnlyEdgeIds],
  );

  const selectedDetail = useMemo(
    () =>
      buildSwarmGraphDetailForNode(
        effectiveFocusNodeId,
        derived.officialMembers.byAgentId,
        selectSwarmGraphMessageEdges(computedEdges),
        visibleEdgeIdSet,
        detailOnlyEdgeIdSet,
      ),
    [
      effectiveFocusNodeId,
      derived.officialMembers.byAgentId,
      computedEdges,
      visibleEdgeIdSet,
      detailOnlyEdgeIdSet,
    ],
  );
  const sharedTaskPeers = useMemo(
    () =>
      buildSwarmGraphSharedTaskPeers(
        effectiveFocusNodeId,
        derived.officialMembers.byAgentId,
        derived.coParticipationEdges,
        computedEdges,
      ),
    [
      effectiveFocusNodeId,
      derived.officialMembers.byAgentId,
      derived.coParticipationEdges,
      computedEdges,
    ],
  );

  const handleToggleNodeFocus = useCallback(
    (nodeId: string) => {
      updateFocusId(toggleSwarmGraphFocus(effectiveFocusNodeId, nodeId));
    },
    [effectiveFocusNodeId, updateFocusId],
  );

  const handleClearFocus = useCallback(() => {
    updateFocusId(null);
  }, [updateFocusId]);

  const handleOpenSelectedAgent = useCallback(
    (member: SwarmMemberItem) => {
      if (!member.navigable) {
        onToast?.(t("members.sessionNotNavigableHint"));
        return;
      }
      onOpenAgent?.(member);
    },
    [onOpenAgent, onToast, t],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        root: {
          gap: 10,
        },
        toolbar: {
          padding: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        },
        toolbarRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        chip: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 9,
          paddingVertical: 4,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        chipActive: {
          borderColor: theme.colors.accent,
          backgroundColor: `${theme.colors.accent}20`,
        },
        chipText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "600",
        },
        chipTextActive: {
          color: theme.colors.accent,
        },
        dividerDot: {
          width: 3,
          height: 3,
          borderRadius: 999,
          backgroundColor: theme.colors.border,
          marginHorizontal: 2,
        },
        metaRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        },
        scopeRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        scopeText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "500",
        },
        announcementPill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: `${theme.colors.statusWarning}66`,
          backgroundColor: `${theme.colors.statusWarning}18`,
        },
        announcementPillText: {
          color: theme.colors.statusWarning,
          fontSize: 11,
          fontWeight: "700",
        },
        announcementCard: {
          padding: 9,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: `${theme.colors.statusWarning}55`,
          backgroundColor: theme.colors.surface0,
          gap: 6,
        },
        announcementTitle: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "700",
        },
        announcementBody: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 16,
        },
        noticeRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 8,
          paddingVertical: 5,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: `${theme.colors.statusWarning}48`,
          backgroundColor: `${theme.colors.statusWarning}12`,
        },
        noticeText: {
          flex: 1,
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          lineHeight: 15,
        },
        focusBanner: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 9,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: `${theme.colors.accent}55`,
          backgroundColor: `${theme.colors.accent}14`,
        },
        focusBannerText: {
          flex: 1,
          color: theme.colors.foreground,
          fontSize: 11.5,
          fontWeight: "600",
        },
        clearFocusButton: {
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        clearFocusText: {
          color: theme.colors.foreground,
          fontSize: 11,
          fontWeight: "600",
        },
        emptyCard: {
          padding: 20,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          alignItems: "center",
          gap: 6,
        },
        emptyInlineBanner: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        emptyTitle: {
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "700",
        },
        emptyBody: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 17,
        },
        canvasFrame: {
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          overflow: "hidden",
        },
        verticalScroll: {
          maxHeight: maxCanvasHeight,
        },
        verticalScrollContent: {
          flexGrow: 1,
        },
        horizontalScrollContent: {
          flexGrow: 1,
          justifyContent: "center",
        },
        canvas: {
          position: "relative",
        },
        overlayLayer: {
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
        },
        badgePill: {
          position: "absolute",
          alignItems: "center",
          justifyContent: "center",
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          paddingHorizontal: 6,
        },
        badgePillHighlighted: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        },
        badgeText: {
          color: theme.colors.foreground,
          fontSize: 10.5,
          fontWeight: "700",
        },
        nodeCapsule: {
          position: "absolute",
          borderRadius: 12,
          paddingHorizontal: 10,
          paddingVertical: 6,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        statusDot: {
          width: 7,
          height: 7,
          borderRadius: 999,
        },
        nodeTextGroup: {
          flex: 1,
          minWidth: 0,
        },
        nodeLabelRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        },
        nodeLabel: {
          flexShrink: 1,
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "600",
        },
        nodeDisambiguator: {
          flexShrink: 0,
          color: theme.colors.foregroundMuted,
          fontSize: 10,
          fontWeight: "600",
        },
        nodeTask: {
          color: theme.colors.foregroundMuted,
          fontSize: 10,
        },
        rootAnnouncementMini: {
          flexShrink: 0,
          paddingHorizontal: 5,
          paddingVertical: 1,
          borderRadius: 999,
          backgroundColor: `${theme.colors.statusWarning}22`,
        },
        rootAnnouncementMiniText: {
          color: theme.colors.statusWarning,
          fontSize: 9.5,
          fontWeight: "700",
        },
        detailCard: {
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 10,
        },
        detailHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        detailTitleRow: {
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        detailTitle: {
          flexShrink: 1,
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "700",
        },
        detailTagRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        detailTag: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 2.5,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        detailTagShrinkable: {
          flexShrink: 1,
          minWidth: 0,
        },
        detailTagText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600",
        },
        detailSection: {
          gap: 5,
        },
        detailSectionHeading: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "700",
        },
        detailEdgeRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 8,
          paddingVertical: 6,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        detailEdgePeer: {
          flex: 1,
          minWidth: 0,
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500",
        },
        detailEdgeCountPill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          backgroundColor: `${theme.colors.accent}1A`,
        },
        detailEdgeCountText: {
          color: theme.colors.accent,
          fontSize: 11,
          fontWeight: "700",
        },
        detailSharedPeer: {
          flex: 1,
          minWidth: 0,
          gap: 1,
        },
        detailSharedPeerName: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500",
        },
        detailSharedPill: {
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          backgroundColor: theme.colors.surface2,
        },
        detailSharedPillText: {
          color: theme.colors.foreground,
          fontSize: 11,
          fontWeight: "600",
        },
        detailActionsRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
        },
        actionButton: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        actionButtonPrimary: {
          borderColor: theme.colors.accent,
          backgroundColor: `${theme.colors.accent}1C`,
        },
        actionButtonDisabled: {
          opacity: 0.45,
        },
        actionButtonText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "600",
        },
        actionButtonTextPrimary: {
          color: theme.colors.accent,
        },
        detailHintText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
        },
      }),
    [theme, maxCanvasHeight],
  );

  const focusedMemberDisplay = effectiveFocusNodeId
    ? derived.officialMembers.byAgentId.get(effectiveFocusNodeId)?.display
        .fullLabel ?? effectiveFocusNodeId
    : null;
  const detailTaskTitle =
    derived.hasPool && selectedDetail
      ? getCurrentTaskTitle(selectedDetail.member)
      : null;

  const isEmptyRun = layout.nodes.length === 0;
  const hasZeroEdges = !isEmptyRun && computedEdges.length === 0;

  return (
    <View
      style={styles.root}
      onLayout={handleContainerLayout}
      testID="swarm-graph-root"
    >
      {/* Top Filter & Scope Toolbar */}
      <View style={styles.toolbar} testID="swarm-graph-toolbar">
        {/* Relation Kind (pool boards only) */}
        {derived.hasPool ? (
          <View style={styles.toolbarRow} testID="swarm-graph-relation-kinds">
            <Text style={styles.scopeText}>
              {t("graph.filterRelationLabel")}
            </Text>
            {RELATION_KINDS.map((kind) => (
              <Pressable
                key={kind}
                accessibilityRole="button"
                accessibilityState={{ selected: relationKind === kind }}
                onPress={() => setRelationKind(kind)}
                style={[
                  styles.chip,
                  relationKind === kind ? styles.chipActive : null,
                ]}
                testID={`swarm-graph-relation-kind-${kind}`}
              >
                <Text
                  style={[
                    styles.chipText,
                    relationKind === kind ? styles.chipTextActive : null,
                  ]}
                >
                  {t(`graph.relation.${kind}`)}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {/* Relation Filter + Active Only + Role Filter + Focus Mode */}
        <View style={styles.toolbarRow}>
          {showsMessages ? (
            <>
              {derived.hasPool ? (
                <Text style={styles.scopeText}>
                  {t("graph.relation.message")}
                </Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: relationFilter === "all" }}
                onPress={() => setRelationFilter("all")}
                style={[
                  styles.chip,
                  relationFilter === "all" ? styles.chipActive : null,
                ]}
                testID="swarm-graph-filter-relation-all"
              >
                <Text
                  style={[
                    styles.chipText,
                    relationFilter === "all" ? styles.chipTextActive : null,
                  ]}
                >
                  {t("board.filterScopeAll")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityState={{
                  selected: relationFilter === "high_frequency",
                }}
                onPress={() => setRelationFilter("high_frequency")}
                style={[
                  styles.chip,
                  relationFilter === "high_frequency" ? styles.chipActive : null,
                ]}
                testID="swarm-graph-filter-relation-high-frequency"
              >
                <Text
                  style={[
                    styles.chipText,
                    relationFilter === "high_frequency"
                      ? styles.chipTextActive
                      : null,
                  ]}
                >
                  {inlineLabels.relationHighFreq}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: relationFilter === "direct" }}
                onPress={() => setRelationFilter("direct")}
                style={[
                  styles.chip,
                  relationFilter === "direct" ? styles.chipActive : null,
                ]}
                testID="swarm-graph-filter-relation-direct"
              >
                <Text
                  style={[
                    styles.chipText,
                    relationFilter === "direct" ? styles.chipTextActive : null,
                  ]}
                >
                  {inlineLabels.relationDirect}
                </Text>
              </Pressable>

              <View style={styles.dividerDot} />
            </>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: activeOnly }}
            onPress={() => setActiveOnly((prev) => !prev)}
            style={[styles.chip, activeOnly ? styles.chipActive : null]}
            testID="swarm-graph-filter-active-only"
          >
            <Text
              style={[
                styles.chipText,
                activeOnly ? styles.chipTextActive : null,
              ]}
            >
              {t("graph.filterActiveOnly")}
            </Text>
          </Pressable>

          {derived.availableRoleFilters.length > 1 ? (
            <>
              <View style={styles.dividerDot} />
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: roleFilter === "all" }}
                onPress={() => setRoleFilter("all")}
                style={[
                  styles.chip,
                  roleFilter === "all" ? styles.chipActive : null,
                ]}
                testID="swarm-graph-filter-role-all"
              >
                <Text
                  style={[
                    styles.chipText,
                    roleFilter === "all" ? styles.chipTextActive : null,
                  ]}
                >
                  {t("graph.filterAllRoles")}
                </Text>
              </Pressable>

              {derived.availableRoleFilters.map((kind) => (
                <Pressable
                  key={kind}
                  accessibilityRole="button"
                  accessibilityState={{ selected: roleFilter === kind }}
                  onPress={() => setRoleFilter(kind)}
                  style={[
                    styles.chip,
                    roleFilter === kind ? styles.chipActive : null,
                  ]}
                  testID={`swarm-graph-filter-role-${kind}`}
                >
                  <Text
                    style={[
                      styles.chipText,
                      roleFilter === kind ? styles.chipTextActive : null,
                    ]}
                  >
                    {t(getRoleKindLabelKey(kind))}
                  </Text>
                </Pressable>
              ))}
            </>
          ) : null}

          <View style={styles.dividerDot} />

          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: focusMode === "direct" }}
            onPress={() => setFocusMode("direct")}
            style={[
              styles.chip,
              focusMode === "direct" ? styles.chipActive : null,
            ]}
            testID="swarm-graph-focus-mode-direct"
          >
            <Text
              style={[
                styles.chipText,
                focusMode === "direct" ? styles.chipTextActive : null,
              ]}
            >
              {inlineLabels.focusModeDirect}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: focusMode === "transitive" }}
            onPress={() => setFocusMode("transitive")}
            style={[
              styles.chip,
              focusMode === "transitive" ? styles.chipActive : null,
            ]}
            testID="swarm-graph-focus-mode-transitive"
          >
            <Text
              style={[
                styles.chipText,
                focusMode === "transitive" ? styles.chipTextActive : null,
              ]}
            >
              {inlineLabels.focusModeTransitive}
            </Text>
          </Pressable>
        </View>

        {/* Window Scope + @all Commander Global Announcements Pill */}
        <View style={styles.metaRow}>
          <View style={styles.scopeRow}>
            <Text style={styles.scopeText} testID="swarm-graph-window-scope">
              {t("graph.windowScopeLabel", {
                count: derived.retainedMessageCount,
              })}
            </Text>
            {!derived.isLegacyDegraded ? (
              <Text style={styles.scopeText}>
                {t("graph.windowScopeMaxNote")}
              </Text>
            ) : null}
          </View>

          {derived.rootAnnouncementCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: announcementExplainOpen }}
              onPress={() => setAnnouncementExplainOpen((prev) => !prev)}
              style={styles.announcementPill}
              testID="swarm-graph-announcement-pill"
            >
              <Icon
                name="Megaphone"
                size={12}
                color={theme.colors.statusWarning}
              />
              <Text style={styles.announcementPillText}>
                {t("graph.announcementPill", {
                  count: derived.rootAnnouncementCount,
                })}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* Expanded @all Announcement Explanation Card */}
        {announcementExplainOpen && derived.rootAnnouncementCount > 0 ? (
          <View
            style={styles.announcementCard}
            testID="swarm-graph-announcement-explain"
          >
            <Text style={styles.announcementTitle}>
              {t("graph.announcementExplainTitle")}
            </Text>
            <Text style={styles.announcementBody}>
              {t("graph.announcementExplainBody")}
            </Text>
            {onFilterBoardAnnouncements ? (
              <View style={styles.detailActionsRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={onFilterBoardAnnouncements}
                  style={[styles.actionButton, styles.actionButtonPrimary]}
                  testID="swarm-graph-announcement-filter-action"
                >
                  <Icon
                    name="MessageSquare"
                    size={13}
                    color={theme.colors.accent}
                  />
                  <Text
                    style={[
                      styles.actionButtonText,
                      styles.actionButtonTextPrimary,
                    ]}
                  >
                    {t("graph.announcementFilterAction")}
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Focus Status or Hint */}
        {focus.active && focusedMemberDisplay ? (
          <View style={styles.focusBanner} testID="swarm-graph-focus-banner">
            <Text style={styles.focusBannerText} numberOfLines={1}>
              {t("graph.focusSummary", {
                member: focusedMemberDisplay,
                upstream:
                  focus.mode === "transitive"
                    ? focus.transitiveUpstreamNodeIds.length
                    : focus.upstreamNodeIds.length,
                downstream:
                  focus.mode === "transitive"
                    ? focus.transitiveDownstreamNodeIds.length
                    : focus.downstreamNodeIds.length,
              })}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={handleClearFocus}
              style={styles.clearFocusButton}
              testID="swarm-graph-clear-focus"
            >
              <Text style={styles.clearFocusText}>
                {t("graph.clearFocusAction")}
              </Text>
            </Pressable>
          </View>
        ) : !isEmptyRun ? (
          <Text style={styles.scopeText} testID="swarm-graph-focus-hint">
            {t("graph.focusHint")}
          </Text>
        ) : null}

        {/* Density Budget Collapsed Notice */}
        {edgeSelection.hiddenEdgeCount > 0 ? (
          <View
            style={styles.noticeRow}
            testID="swarm-graph-budget-collapsed-notice"
          >
            <Icon name="Info" size={13} color={theme.colors.statusWarning} />
            <Text style={styles.noticeText}>
              {t("graph.edgesBudgetCollapsedNotice", {
                count: edgeSelection.hiddenEdgeCount,
              })}
            </Text>
          </View>
        ) : null}

        {/* Server Edge Limit Notice */}
        {derived.edgesTruncatedByServer ? (
          <View
            style={styles.noticeRow}
            testID="swarm-graph-server-truncated-notice"
          >
            <Icon name="Info" size={13} color={theme.colors.statusWarning} />
            <Text style={styles.noticeText}>
              {t("graph.edgesTruncatedByServerNotice")}
            </Text>
          </View>
        ) : null}

        {/* Legacy Server Degraded Notice */}
        {derived.isLegacyDegraded ? (
          <View
            style={styles.noticeRow}
            testID="swarm-graph-legacy-degraded-notice"
          >
            <Icon name="Info" size={13} color={theme.colors.statusWarning} />
            <Text style={styles.noticeText}>
              {t("graph.legacyWindowScopeNote")}
            </Text>
          </View>
        ) : null}
      </View>

      {/* Empty Run State OR Nested Scroll Canvas */}
      {isEmptyRun ? (
        <View style={styles.emptyCard} testID="swarm-graph-empty">
          <Icon
            name="Share2"
            size={22}
            color={theme.colors.foregroundMuted}
          />
          <Text style={styles.emptyTitle}>{t("graph.emptyTitle")}</Text>
          <Text style={styles.emptyBody}>{t("graph.emptyBody")}</Text>
        </View>
      ) : (
        <>
          {hasZeroEdges ? (
            <View
              style={styles.emptyInlineBanner}
              testID="swarm-graph-empty-edges"
            >
              <Icon
                name="Share2"
                size={15}
                color={theme.colors.foregroundMuted}
              />
              {relationKind === "all" ? (
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={styles.emptyTitle}>{t("graph.emptyTitle")}</Text>
                  <Text style={styles.emptyBody}>{t("graph.emptyBody")}</Text>
                </View>
              ) : (
                <Text style={[styles.emptyBody, { flex: 1 }]}>
                  {t("graph.relationEmpty")}
                </Text>
              )}
            </View>
          ) : null}

          <View style={styles.canvasFrame}>
            <ScrollView
              style={styles.verticalScroll}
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
                    {edgeSelection.visibleEdges.map((edge) => {
                      if (
                        edge.geometry.isDegenerate ||
                        edge.geometry.shaft.length <= 0
                      ) {
                        return null;
                      }
                      const role = focus.edgeRoles[edge.id] ?? "normal";
                      const stroke = resolveEdgeStrokeStyle(edge, role, theme);
                      const buildLineStyle =
                        edge.kind === "co_participation"
                          ? buildSharedTaskLineStyle
                          : buildRotatedSegmentStyle;
                      return (
                        <View
                          key={`line:${edge.id}`}
                          testID={`swarm-graph-line-${edge.id}`}
                          style={buildLineStyle(
                            edge.geometry.shaft,
                            stroke.color,
                            stroke.opacity,
                          )}
                        />
                      );
                    })}
                  </View>

                  {/* Layer 2: Edge Arrowheads */}
                  <View
                    pointerEvents="none"
                    removeClippedSubviews={false}
                    style={styles.overlayLayer}
                    testID="swarm-graph-arrows-layer"
                  >
                    {edgeSelection.visibleEdges.map((edge) => {
                      if (edge.geometry.isDegenerate) return null;
                      const role = focus.edgeRoles[edge.id] ?? "normal";
                      const stroke = resolveEdgeStrokeStyle(edge, role, theme);
                      return edge.geometry.arrowSegments.map((segment, idx) => {
                        if (segment.length <= 0) return null;
                        return (
                          <View
                            key={`arrow:${edge.id}:${idx}`}
                            testID={`swarm-graph-arrow-${edge.id}-${idx}`}
                            style={buildRotatedSegmentStyle(
                              segment,
                              stroke.color,
                              stroke.opacity,
                            )}
                          />
                        );
                      });
                    })}
                  </View>

                  {/* Layer 3: Count Badges */}
                  <View
                    pointerEvents="none"
                    removeClippedSubviews={false}
                    style={styles.overlayLayer}
                    testID="swarm-graph-badges-layer"
                  >
                    {badgePlacement.badges.map((badge) => {
                      const role = focus.edgeRoles[badge.edgeId] ?? "normal";
                      const isDimmed = role === "dimmed";
                      const isHighlighted =
                        focus.active && role !== "dimmed" && role !== "normal";
                      return (
                        <View
                          key={`badge:${badge.edgeId}`}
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
                    })}
                  </View>

                  {/* Layer 4: Interactive Node Capsules */}
                  <View
                    style={styles.overlayLayer}
                    testID="swarm-graph-nodes-layer"
                  >
                    {layout.nodes.map((node) => {
                      const member = derived.officialMembers.byAgentId.get(
                        node.id,
                      );
                      if (!member) return null;
                      const focusRole = focus.nodeRoles[node.id] ?? "normal";
                      const isFocused = focusRole === "focused";
                      const nodeVisual = resolveNodeContainerStyle(
                        focusRole,
                        node.isRoot,
                        theme,
                      );
                      const statusColor = resolveStatusDotColor(
                        member.statusBadge,
                        theme,
                      );
                      const statusLabel = t(
                        getMemberStatusLabelKey(member.statusBadge),
                      );
                      const roleKindLabel = t(
                        getRoleKindLabelKey(member.roleKind),
                      );
                      // The layout ignores a pool worker's task, so read it from the member.
                      const taskTitle = derived.hasPool
                        ? getCurrentTaskTitle(member)
                        : null;
                      const noTaskLabel =
                        member.poolWorker && !member.taskId
                          ? t("members.workerPool.noTask")
                          : null;
                      const taskLine = derived.hasPool
                        ? (taskTitle ?? member.taskId ?? noTaskLabel)
                        : null;
                      const a11yParts = [
                        member.display.fullLabel,
                        roleKindLabel,
                        statusLabel,
                      ];
                      if (member.taskId) {
                        a11yParts.push(
                          t("members.taskBadge", { taskId: member.taskId }),
                        );
                      }
                      if (taskTitle) a11yParts.push(taskTitle);
                      if (noTaskLabel) a11yParts.push(noTaskLabel);
                      if (node.isRoot && derived.rootAnnouncementCount > 0) {
                        a11yParts.push(
                          t("graph.announcementPill", {
                            count: derived.rootAnnouncementCount,
                          }),
                        );
                      }

                      return (
                        <Pressable
                          key={`node:${node.id}`}
                          testID={`swarm-graph-node-${node.id}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected: isFocused }}
                          accessibilityLabel={a11yParts.join(", ")}
                          onPress={() => handleToggleNodeFocus(node.id)}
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
                          <View
                            style={[
                              styles.statusDot,
                              { backgroundColor: statusColor },
                            ]}
                          />
                          <Icon
                            name={member.iconName}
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
                                {member.display.label}
                              </Text>
                              {member.display.disambiguator ? (
                                <Text
                                  style={styles.nodeDisambiguator}
                                  numberOfLines={1}
                                >
                                  {member.display.disambiguator}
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
                          {node.isRoot && derived.rootAnnouncementCount > 0 ? (
                            <View style={styles.rootAnnouncementMini}>
                              <Text
                                style={styles.rootAnnouncementMiniText}
                                numberOfLines={1}
                              >
                                {t("graph.announcementPill", {
                                  count: derived.rootAnnouncementCount,
                                })}
                              </Text>
                            </View>
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              </ScrollView>
            </ScrollView>
          </View>
        </>
      )}

      {/* Selected Node Detail Panel */}
      {selectedDetail ? (
        <View style={styles.detailCard} testID="swarm-graph-detail">
          <View style={styles.detailHeader}>
            <View style={styles.detailTitleRow}>
              <View
                style={[
                  styles.statusDot,
                  {
                    backgroundColor: resolveStatusDotColor(
                      selectedDetail.member.statusBadge,
                      theme,
                    ),
                  },
                ]}
              />
              <Icon
                name={selectedDetail.member.iconName}
                size={15}
                color={theme.colors.accent}
              />
              <Text style={styles.detailTitle} numberOfLines={1}>
                {selectedDetail.member.display.fullLabel}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={inlineLabels.closeLabel}
              onPress={handleClearFocus}
              style={styles.clearFocusButton}
              testID="swarm-graph-detail-close"
            >
              <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>

          <View style={styles.detailTagRow}>
            <View style={styles.detailTag}>
              <Text style={styles.detailTagText}>
                {t(getRoleKindLabelKey(selectedDetail.member.roleKind))}
              </Text>
            </View>
            <View style={styles.detailTag}>
              <Text style={styles.detailTagText}>
                {t(getMemberStatusLabelKey(selectedDetail.member.statusBadge))}
              </Text>
            </View>
            {selectedDetail.member.taskId ? (
              <View
                style={[
                  styles.detailTag,
                  detailTaskTitle ? styles.detailTagShrinkable : null,
                ]}
              >
                <Text
                  style={styles.detailTagText}
                  numberOfLines={detailTaskTitle ? 1 : undefined}
                >
                  {[
                    t("members.taskBadge", {
                      taskId: selectedDetail.member.taskId,
                    }),
                    detailTaskTitle,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </View>
            ) : null}
            {selectedDetail.member.isCrossWorkspace ? (
              <View style={styles.detailTag}>
                <Text style={styles.detailTagText}>
                  {t("members.crossWorkspaceBadge")}
                </Text>
              </View>
            ) : null}
          </View>

          {showsMessages &&
          selectedDetail.incomingEdges.length === 0 &&
          selectedDetail.outgoingEdges.length === 0 ? (
            <Text style={styles.detailHintText} testID="swarm-graph-detail-empty">
              {t("graph.detailNoEdges")}
            </Text>
          ) : (
            <>
              {selectedDetail.outgoingEdges.length > 0 ? (
                <View style={styles.detailSection}>
                  <Text style={styles.detailSectionHeading}>
                    {t("graph.detailOutgoingLabel", {
                      count: selectedDetail.outgoingMessageTotal,
                    })}
                  </Text>
                  {selectedDetail.outgoingEdges.map((edgeItem) => (
                    <Pressable
                      key={`out:${edgeItem.edgeId}`}
                      accessibilityRole="button"
                      onPress={() => updateFocusId(edgeItem.peerAgentId)}
                      style={styles.detailEdgeRow}
                      testID={`swarm-graph-detail-outgoing-${edgeItem.peerAgentId}`}
                    >
                      <Text style={styles.detailEdgePeer} numberOfLines={1}>
                        {edgeItem.peerDisambiguator
                          ? `${edgeItem.peerLabel} ${edgeItem.peerDisambiguator}`
                          : edgeItem.peerLabel}
                      </Text>
                      <View style={styles.detailEdgeCountPill}>
                        <Text style={styles.detailEdgeCountText}>
                          {edgeItem.isDetailOnlyBadge ||
                          edgeItem.isHiddenByBudget
                            ? t("graph.badgeOverflowSummary", {
                                count: edgeItem.count,
                              })
                            : `${edgeItem.count}`}
                        </Text>
                        {edgeItem.isHiddenByBudget ? (
                          <Text style={styles.detailHintText}>
                            {inlineLabels.hiddenEdgeBadge}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                  ))}
                </View>
              ) : null}

              {selectedDetail.incomingEdges.length > 0 ? (
                <View style={styles.detailSection}>
                  <Text style={styles.detailSectionHeading}>
                    {t("graph.detailIncomingLabel", {
                      count: selectedDetail.incomingMessageTotal,
                    })}
                  </Text>
                  {selectedDetail.incomingEdges.map((edgeItem) => (
                    <Pressable
                      key={`in:${edgeItem.edgeId}`}
                      accessibilityRole="button"
                      onPress={() => updateFocusId(edgeItem.peerAgentId)}
                      style={styles.detailEdgeRow}
                      testID={`swarm-graph-detail-incoming-${edgeItem.peerAgentId}`}
                    >
                      <Text style={styles.detailEdgePeer} numberOfLines={1}>
                        {edgeItem.peerDisambiguator
                          ? `${edgeItem.peerLabel} ${edgeItem.peerDisambiguator}`
                          : edgeItem.peerLabel}
                      </Text>
                      <View style={styles.detailEdgeCountPill}>
                        <Text style={styles.detailEdgeCountText}>
                          {edgeItem.isDetailOnlyBadge ||
                          edgeItem.isHiddenByBudget
                            ? t("graph.badgeOverflowSummary", {
                                count: edgeItem.count,
                              })
                            : `${edgeItem.count}`}
                        </Text>
                        {edgeItem.isHiddenByBudget ? (
                          <Text style={styles.detailHintText}>
                            {inlineLabels.hiddenEdgeBadge}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </>
          )}

          {sharedTaskPeers.length > 0 ? (
            <View style={styles.detailSection} testID="swarm-graph-detail-shared">
              <Text style={styles.detailSectionHeading}>
                {t("graph.detailSharedTasksLabel", {
                  count: new Set(sharedTaskPeers.flatMap((peer) => peer.taskIds))
                    .size,
                })}
              </Text>
              {sharedTaskPeers.map(({ member, taskIds }) => (
                <Pressable
                  key={`shared:${member.agentId}`}
                  accessibilityRole="button"
                  onPress={() => updateFocusId(member.agentId)}
                  style={styles.detailEdgeRow}
                  testID={`swarm-graph-detail-shared-${member.agentId}`}
                >
                  <View style={styles.detailSharedPeer}>
                    <Text style={styles.detailSharedPeerName} numberOfLines={1}>
                      {member.display.disambiguator
                        ? `${member.display.label} ${member.display.disambiguator}`
                        : member.display.label}
                    </Text>
                    <Text style={styles.detailHintText} numberOfLines={1}>
                      {taskIds.join(" · ")}
                    </Text>
                  </View>
                  <View style={styles.detailSharedPill}>
                    <Text style={styles.detailSharedPillText}>
                      {t("graph.coParticipationEdge", {
                        count: taskIds.length,
                      })}
                    </Text>
                  </View>
                </Pressable>
              ))}
            </View>
          ) : null}

          {/* Action Buttons */}
          <View style={styles.detailActionsRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{
                disabled: !selectedDetail.member.navigable,
              }}
              disabled={!selectedDetail.member.navigable}
              onPress={() => handleOpenSelectedAgent(selectedDetail.member)}
              style={[
                styles.actionButton,
                selectedDetail.member.navigable
                  ? styles.actionButtonPrimary
                  : styles.actionButtonDisabled,
              ]}
              testID="swarm-graph-detail-open-session"
            >
              <Icon
                name="ExternalLink"
                size={13}
                color={
                  selectedDetail.member.navigable
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted
                }
              />
              <Text
                style={[
                  styles.actionButtonText,
                  selectedDetail.member.navigable
                    ? styles.actionButtonTextPrimary
                    : null,
                ]}
              >
                {t("graph.detailOpenSessionAction")}
              </Text>
            </Pressable>

            {onFilterBoardByMember ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  onFilterBoardByMember(selectedDetail.member.agentId)
                }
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

            {onViewMemberInMembers &&
            canLocateGraphMemberInMembers(
              dashboard,
              selectedDetail.member.agentId,
            ) ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  onViewMemberInMembers(selectedDetail.member.agentId)
                }
                style={styles.actionButton}
                testID="swarm-graph-detail-view-in-members"
              >
                <Icon
                  name="Users"
                  size={13}
                  color={theme.colors.foreground}
                />
                <Text style={styles.actionButtonText}>
                  {t("graph.viewInMembers")}
                </Text>
              </Pressable>
            ) : null}

            {selectedDetail.member.taskId && onJumpToTask ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onJumpToTask(selectedDetail.member.taskId!)}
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

          {!selectedDetail.member.navigable ? (
            <Text
              style={styles.detailHintText}
              testID="swarm-graph-detail-not-navigable-hint"
            >
              {t("members.sessionNotNavigableHint")}
            </Text>
          ) : selectedDetail.member.isCrossWorkspace &&
            selectedDetail.member.agentWorkspaceId ? (
            <Text
              style={styles.detailHintText}
              testID="swarm-graph-detail-cross-workspace-hint"
            >
              {t("members.crossWorkspaceOpenHint", {
                workspaceId: selectedDetail.member.agentWorkspaceId,
              })}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
