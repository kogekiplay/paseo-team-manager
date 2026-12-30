import type {
  SwarmDashboardGraph,
  SwarmDashboardMember,
  SwarmDashboardOtherAgent,
  SwarmDashboardProjectionV1,
  SwarmPoolMutateInput,
  SwarmPoolProjection,
  SwarmPoolWorkerSummary,
  SwarmRoleKind,
  SwarmTaskParticipantSummary,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import { MAX_MEMBER_CONCURRENCY } from "../shared/member-concurrency.ts";
import type { SwarmAuthoritativeCapacity } from "../shared/swarm-capacity.ts";
import {
  formatShortAgentIdTag,
  resolveSwarmWorkerStopReason,
  type SwarmAgentDisplayParts,
  type SwarmWorkerStopReason,
} from "./swarm-dashboard-model.ts";
import {
  resolveSwarmRoleIconName,
  type BoardAgentDisplayMap,
} from "./swarm-board-model.ts";

/**
 * Pure, deterministic Swarm Members & Off-Board Subagents model for v0.20.0
 * (Blueprint Sections 5.3 & 8.1–8.3).
 *
 * Hard invariants:
 * - Zero React, DOM, or timers.
 * - Official Swarm members and off-board `otherAgents` are strictly isolated:
 *   off-board agents NEVER contribute to official member counts, task totals,
 *   completion rates, blocked counts, or dispatch permissions.
 * - Capacity metrics always read `authoritativeCapacity`.
 * - With a v0.22 pool projection, a worker's current claim decides its bound
 *   task. A finished task keeps its owner on the board, so ownership only feeds
 *   `historyTasks`. Without the projection, output is identical to v0.21.
 */

export const SWARM_OTHER_AGENTS_DEFAULT_PREVIEW_LIMIT = 3;

export type SwarmMemberStatusBadge =
  | "running"
  | "initializing"
  | "idle"
  | "error"
  | "pendingWakeup";

export type SwarmOtherAgentStatusBadge =
  | "running"
  | "initializing"
  | "pendingWakeup"
  | "idle";

export interface SwarmMemberInteractionStats {
  readonly incomingCount: number;
  readonly outgoingCount: number;
  readonly totalCount: number;
  readonly incomingPeerCount: number;
  readonly outgoingPeerCount: number;
  readonly source: "graph" | "recent_messages_fallback";
  readonly degraded: boolean;
}

export interface SwarmMemberInteractionStatsSummary {
  readonly byAgentId: ReadonlyMap<string, SwarmMemberInteractionStats>;
  readonly source: "graph" | "recent_messages_fallback";
  readonly degraded: boolean;
  readonly retainedMessageCount: number;
  readonly edgesTruncated: boolean;
}

export interface SwarmMemberItem {
  readonly agentId: string;
  readonly roleId: string | null;
  readonly roleKind: SwarmRoleKind;
  readonly isRootCommander: boolean;
  readonly parentAgentId: string | null;
  readonly indentLevel: 0 | 1;
  readonly isOrphanHelper: boolean;
  readonly display: SwarmAgentDisplayParts;
  readonly iconName: string;
  readonly status: SwarmDashboardMember["status"];
  readonly pendingWakeup: boolean;
  readonly statusBadge: SwarmMemberStatusBadge;
  readonly taskId: string | null;
  readonly taskTitle: string | null;
  readonly taskStatus: WorkspaceSwarmTaskSummary["status"] | null;
  readonly boundTaskIds: readonly string[];
  readonly agentWorkspaceId: string | null;
  readonly isCrossWorkspace: boolean;
  readonly navigable: boolean;
  readonly interactions: SwarmMemberInteractionStats;
  /** Pool boards only. Tasks this member no longer holds, newest first. Never overlaps `boundTaskIds`. */
  readonly historyTasks?: readonly SwarmMemberHistoryTask[];
  /** Pool boards only. The pool worker running in this session. */
  readonly poolWorker?: SwarmPoolWorkerItem;
}

export interface SwarmMemberHistoryTask {
  readonly taskId: string;
  readonly title: string;
  /** How this member's own claim ended. A shared task can stay open after one seat is submitted. */
  readonly outcome: "submitted" | "failed" | "revoked";
  readonly updatedAtMs: number;
}

/** The server's worker summary plus what the board knows about its tasks. */
export interface SwarmPoolWorkerItem extends Readonly<SwarmPoolWorkerSummary> {
  readonly display: SwarmAgentDisplayParts;
  /** Why the worker has stopped, or null if it has not. A stop outranks `state`. */
  readonly stopReason: SwarmWorkerStopReason | null;
  readonly currentTaskTitle: string | null;
  readonly currentTaskStatus: WorkspaceSwarmTaskSummary["status"] | null;
  /** Can be shorter than `completedCount`, which the server counts itself. */
  readonly historyTasks: readonly SwarmMemberHistoryTask[];
}

export interface SwarmPoolRoleStats {
  /** Lowercase, like the keys of `desiredByRole`. */
  readonly roleId: string;
  readonly desired: number;
  /** Every worker that holds a slot. Equals the sum of the counts below. */
  readonly total: number;
  /** Has stopped. The counts by state leave these workers out. */
  readonly stopped: number;
  /** Holds a task: `assigned` or `working`. */
  readonly working: number;
  readonly blocked: number;
  readonly idle: number;
  /** No usable session yet: `provisioning` or `opening`. */
  readonly starting: number;
  readonly paused: number;
  readonly retiring: number;
  readonly unknown: number;
}

export interface SwarmWorkerPoolModel {
  readonly poolVersion: number | null;
  readonly roles: readonly SwarmPoolRoleStats[];
  readonly workers: readonly SwarmPoolWorkerItem[];
  /** Workers without a member row, such as those still provisioning. Leaves out retired and stopped ones. */
  readonly unlistedWorkers: readonly SwarmPoolWorkerItem[];
  /** Stopped workers without a member row, such as one whose session is closed. */
  readonly unlistedStoppedWorkers: readonly SwarmPoolWorkerItem[];
}

export interface SwarmLeadMemberGroup {
  readonly lead: SwarmMemberItem;
  readonly helpers: readonly SwarmMemberItem[];
}

export interface SwarmOfficialMembersModel {
  /** Rows of stopped workers. They come first, so none of the groups below has them. */
  readonly stoppedRows: readonly SwarmMemberItem[];
  readonly commander: SwarmMemberItem | null;
  readonly leadGroups: readonly SwarmLeadMemberGroup[];
  readonly directWorkers: readonly SwarmMemberItem[];
  readonly orphanHelpers: readonly SwarmMemberItem[];
  readonly orderedRows: readonly SwarmMemberItem[];
  readonly byAgentId: ReadonlyMap<string, SwarmMemberItem>;
  readonly memberCount: number;
  readonly totalMemberCount: number;
  readonly interactionsDegraded: boolean;
  readonly interactionsSource: "graph" | "recent_messages_fallback";
  readonly truncated: boolean;
  /** Set only when the server sent a pool projection. */
  readonly pool?: SwarmWorkerPoolModel;
}

/**
 * Display and navigation model for off-board active subagents (`otherAgents`).
 * Strictly excludes task binding, `roleKind`, `dispatchId`, `runId`, `attempt`,
 * and any Swarm dispatch/archive authority.
 */
export interface SwarmOtherAgentItem {
  readonly agentId: string;
  readonly roleId: string | null;
  readonly display: SwarmAgentDisplayParts;
  readonly iconName: string;
  readonly status: SwarmDashboardOtherAgent["status"];
  readonly pendingWakeup: boolean;
  readonly statusBadge: SwarmOtherAgentStatusBadge;
  /** True for running, initializing, or pending-wakeup sessions (Blueprint §5.3). */
  readonly consumesCapacitySlot: boolean;
  readonly agentWorkspaceId: string | null;
  readonly isCrossWorkspace: boolean;
  readonly navigable: boolean;
  readonly isBoardMember: false;
  readonly canDispatch: false;
}

export interface SwarmOtherAgentsModel {
  readonly items: readonly SwarmOtherAgentItem[];
  readonly previewItems: readonly SwarmOtherAgentItem[];
  readonly overflowCount: number;
  readonly hasOverflow: boolean;
  readonly count: number;
  readonly totalCount: number;
  readonly activeCount: number;
  readonly capacityUsingCount: number;
  readonly truncated: boolean;
}

export interface SwarmHeaderTaskProgressSummary {
  readonly total: number;
  readonly done: number;
  readonly active: number;
  readonly pending: number;
  readonly blocked: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly completionRatio: number;
  readonly completionPercent: number;
}

export interface SwarmHeaderCapacitySummary {
  readonly known: boolean;
  readonly totalCap: number | null;
  readonly running: number;
  readonly standby: number;
  readonly reserved: number;
  readonly pendingWakeup: number;
  readonly availableSlots: number;
  readonly overSubscribedBy: number;
}

export interface SwarmHeaderMetricsSummary {
  readonly officialMemberCount: number;
  readonly otherAgentCount: number;
  readonly otherAgentCapacityUsingCount: number;
  readonly visibleMessageCount: number;
  readonly tasks: SwarmHeaderTaskProgressSummary;
  readonly capacity: SwarmHeaderCapacitySummary;
  readonly hasActiveRun: boolean;
  readonly directoryComplete: boolean;
  readonly truncated: boolean;
  readonly memberCountsDegraded: boolean;
}

const ZERO_INTERACTION_GRAPH: SwarmMemberInteractionStats = Object.freeze({
  incomingCount: 0,
  outgoingCount: 0,
  totalCount: 0,
  incomingPeerCount: 0,
  outgoingPeerCount: 0,
  source: "graph",
  degraded: false,
});

const ZERO_INTERACTION_FALLBACK: SwarmMemberInteractionStats = Object.freeze({
  incomingCount: 0,
  outgoingCount: 0,
  totalCount: 0,
  incomingPeerCount: 0,
  outgoingPeerCount: 0,
  source: "recent_messages_fallback",
  degraded: true,
});

function compareStringsAsc(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function normalizeOptionalId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveMemberDisplayParts(
  agentId: string,
  roleId: string | null,
  agentDisplayMap?: BoardAgentDisplayMap | null,
): SwarmAgentDisplayParts {
  const mapped = agentDisplayMap?.get(agentId);
  if (mapped && typeof mapped === "object") {
    return mapped;
  }
  if (typeof mapped === "string" && mapped.trim().length > 0) {
    const label = mapped.trim();
    return { label, disambiguator: null, fullLabel: label };
  }
  const shortTag = formatShortAgentIdTag(agentId);
  if (roleId) {
    return {
      label: roleId,
      disambiguator: shortTag,
      fullLabel: `${roleId} · ${shortTag}`,
    };
  }
  return {
    label: shortTag,
    disambiguator: null,
    fullLabel: shortTag,
  };
}

export function resolveMemberStatusBadge(
  status: SwarmDashboardMember["status"],
  pendingWakeup: boolean,
): SwarmMemberStatusBadge {
  if (status === "error") return "error";
  if (status === "running") return "running";
  if (status === "initializing") return "initializing";
  if (pendingWakeup) return "pendingWakeup";
  return "idle";
}

export function resolveOtherAgentStatusBadge(
  status: SwarmDashboardOtherAgent["status"],
  pendingWakeup: boolean,
): SwarmOtherAgentStatusBadge {
  if (status === "running") return "running";
  if (status === "initializing") return "initializing";
  if (pendingWakeup) return "pendingWakeup";
  return "idle";
}

const OTHER_AGENT_STATUS_RANK: Readonly<
  Record<SwarmOtherAgentStatusBadge, number>
> = Object.freeze({
  running: 0,
  initializing: 1,
  pendingWakeup: 2,
  idle: 3,
});

/**
 * Computes per-agent directed interaction counts (incoming & outgoing).
 * - Uses authoritative `graph.edges` when available.
 * - Falls back to `recentMessages` known single recipient on legacy servers,
 *   marking `degraded: true`.
 */
export function buildMemberInteractionStatsMap(
  graph?: SwarmDashboardGraph | null,
  recentMessages?: readonly WorkspaceSwarmMessageSummary[] | null,
): SwarmMemberInteractionStatsSummary {
  const incomingCounts = new Map<string, number>();
  const outgoingCounts = new Map<string, number>();
  const incomingPeers = new Map<string, Set<string>>();
  const outgoingPeers = new Map<string, Set<string>>();
  const allAgents = new Set<string>();

  const recordDirected = (fromId: string, toId: string, weight: number) => {
    if (!fromId || !toId || fromId === toId || weight <= 0) return;
    allAgents.add(fromId);
    allAgents.add(toId);
    outgoingCounts.set(fromId, (outgoingCounts.get(fromId) ?? 0) + weight);
    incomingCounts.set(toId, (incomingCounts.get(toId) ?? 0) + weight);

    let outSet = outgoingPeers.get(fromId);
    if (!outSet) {
      outSet = new Set<string>();
      outgoingPeers.set(fromId, outSet);
    }
    outSet.add(toId);

    let inSet = incomingPeers.get(toId);
    if (!inSet) {
      inSet = new Set<string>();
      incomingPeers.set(toId, inSet);
    }
    inSet.add(fromId);
  };

  if (graph != null) {
    for (const edge of graph.edges) {
      recordDirected(
        edge.fromAgentId.trim(),
        edge.toAgentId.trim(),
        edge.count,
      );
    }
    const byAgentId = new Map<string, SwarmMemberInteractionStats>();
    for (const agentId of allAgents) {
      const incomingCount = incomingCounts.get(agentId) ?? 0;
      const outgoingCount = outgoingCounts.get(agentId) ?? 0;
      byAgentId.set(agentId, {
        incomingCount,
        outgoingCount,
        totalCount: incomingCount + outgoingCount,
        incomingPeerCount: incomingPeers.get(agentId)?.size ?? 0,
        outgoingPeerCount: outgoingPeers.get(agentId)?.size ?? 0,
        source: "graph",
        degraded: false,
      });
    }
    return {
      byAgentId,
      source: "graph",
      degraded: false,
      retainedMessageCount: graph.retainedMessageCount,
      edgesTruncated: graph.edgesTruncated,
    };
  }

  // Legacy fallback: count known primary recipients in recentMessages (deduped by messageId).
  const seenMessageIds = new Set<string>();
  const messages = recentMessages ?? [];
  for (const msg of messages) {
    const messageId = normalizeOptionalId(msg.messageId);
    if (messageId) {
      if (seenMessageIds.has(messageId)) continue;
      seenMessageIds.add(messageId);
    }
    const fromId = normalizeOptionalId(msg.fromAgentId);
    const toId = normalizeOptionalId(msg.toAgentId);
    if (fromId && toId) {
      recordDirected(fromId, toId, 1);
    }
  }

  const byAgentId = new Map<string, SwarmMemberInteractionStats>();
  for (const agentId of allAgents) {
    const incomingCount = incomingCounts.get(agentId) ?? 0;
    const outgoingCount = outgoingCounts.get(agentId) ?? 0;
    byAgentId.set(agentId, {
      incomingCount,
      outgoingCount,
      totalCount: incomingCount + outgoingCount,
      incomingPeerCount: incomingPeers.get(agentId)?.size ?? 0,
      outgoingPeerCount: outgoingPeers.get(agentId)?.size ?? 0,
      source: "recent_messages_fallback",
      degraded: true,
    });
  }

  return {
    byAgentId,
    source: "recent_messages_fallback",
    degraded: true,
    retainedMessageCount: seenMessageIds.size,
    edgesTruncated: false,
  };
}

export interface BuildOfficialMembersModelParams {
  readonly members: readonly SwarmDashboardMember[];
  readonly rootCommanderId?: string | null;
  readonly membersTotal?: number;
  readonly truncated?: boolean;
  readonly tasks?: readonly WorkspaceSwarmTaskSummary[] | null;
  readonly graph?: SwarmDashboardGraph | null;
  readonly recentMessages?: readonly WorkspaceSwarmMessageSummary[] | null;
  readonly currentWorkspaceId?: string | null;
  readonly agentDisplayMap?: BoardAgentDisplayMap | null;
  /**
   * The v0.22 pool fields. Pass `pool` from the activity store's snapshot: the
   * copy on the dashboard can be older after an incremental sync. Without
   * `workerSummaries` the model behaves as in v0.21.
   */
  readonly pool?: Partial<
    Pick<SwarmPoolProjection, "poolVersion" | "desiredByRole" | "workerSummaries">
  > | null;
}

function compareOfficialSiblings(a: SwarmMemberItem, b: SwarmMemberItem): number {
  const roleCmp = compareStringsAsc(a.roleId ?? "", b.roleId ?? "");
  if (roleCmp !== 0) return roleCmp;
  const taskCmp = compareStringsAsc(a.taskId ?? "", b.taskId ?? "");
  if (taskCmp !== 0) return taskCmp;
  return compareStringsAsc(a.agentId, b.agentId);
}

/** Pool workers keep changing tasks, so sorting by task would make their rows jump. */
function comparePoolSiblings(a: SwarmMemberItem, b: SwarmMemberItem): number {
  return (
    compareStringsAsc(a.roleId ?? "", b.roleId ?? "") ||
    compareStringsAsc(a.agentId, b.agentId)
  );
}

function isFinishedTask(task: WorkspaceSwarmTaskSummary | undefined): boolean {
  return task?.status === "done" || task?.status === "failed";
}

function hasEnded(
  seat: SwarmTaskParticipantSummary,
): seat is SwarmTaskParticipantSummary & {
  status: SwarmMemberHistoryTask["outcome"];
} {
  return (
    seat.status === "submitted" ||
    seat.status === "failed" ||
    seat.status === "revoked"
  );
}

type HistoryEntries = Map<string, SwarmMemberHistoryTask[]>;

interface HistoryIndex {
  readonly byAgentId: HistoryEntries;
  /** A worker can be reopened in a new session, so its earlier seats are found by worker ID. */
  readonly byWorkerId: HistoryEntries;
}

function addHistoryEntry(
  entries: HistoryEntries,
  id: string,
  entry: SwarmMemberHistoryTask,
): void {
  const list = entries.get(id);
  if (list) list.push(entry);
  else entries.set(id, [entry]);
}

function indexHistoryTasks(
  tasks: readonly WorkspaceSwarmTaskSummary[],
): HistoryIndex {
  const byAgentId: HistoryEntries = new Map();
  const byWorkerId: HistoryEntries = new Map();

  for (const task of tasks) {
    const { taskId, title, ownerAgentId } = task;
    let ownerHasSeat = false;
    for (const seat of task.participants ?? []) {
      if (!hasEnded(seat)) continue;
      const entry: SwarmMemberHistoryTask = {
        taskId,
        title,
        outcome: seat.status,
        updatedAtMs: seat.updatedAtMs,
      };
      addHistoryEntry(byAgentId, seat.agentId, entry);
      addHistoryEntry(byWorkerId, seat.workerId, entry);
      if (seat.agentId === ownerAgentId) ownerHasSeat = true;
    }
    // Without a seat for the owner, the task status is the only record of how the work ended.
    if (ownerAgentId && !ownerHasSeat && isFinishedTask(task)) {
      addHistoryEntry(byAgentId, ownerAgentId, {
        taskId,
        title,
        outcome: task.status === "done" ? "submitted" : "failed",
        updatedAtMs: task.updatedAtMs,
      });
    }
  }
  return { byAgentId, byWorkerId };
}

/** One entry per task, newest first, without the tasks the member still holds. */
function listHistoryTasks(
  entries: readonly SwarmMemberHistoryTask[],
  heldTaskIds: readonly string[],
): readonly SwarmMemberHistoryTask[] {
  const latestByTaskId = new Map<string, SwarmMemberHistoryTask>();
  for (const entry of entries) {
    if (heldTaskIds.includes(entry.taskId)) continue;
    const known = latestByTaskId.get(entry.taskId);
    if (!known || entry.updatedAtMs > known.updatedAtMs) {
      latestByTaskId.set(entry.taskId, entry);
    }
  }
  return [...latestByTaskId.values()].sort(
    (a, b) =>
      b.updatedAtMs - a.updatedAtMs || compareStringsAsc(a.taskId, b.taskId),
  );
}

/**
 * The task a worker holds, or null once the board shows that its claim has ended.
 * After a partial update, the pool data can be older than the task list.
 */
function resolveHeldTaskId(
  { currentClaimId, currentTaskId }: SwarmPoolWorkerSummary,
  taskById: ReadonlyMap<string, WorkspaceSwarmTaskSummary>,
): string | null {
  const task = currentTaskId ? taskById.get(currentTaskId) : undefined;
  const claimEnded =
    isFinishedTask(task) ||
    task?.participants?.some(
      (seat) => seat.claimId === currentClaimId && hasEnded(seat),
    );
  return claimEnded ? null : currentTaskId;
}

function buildPoolWorkerItems(
  summaries: readonly SwarmPoolWorkerSummary[],
  taskById: ReadonlyMap<string, WorkspaceSwarmTaskSummary>,
  history: HistoryIndex,
  agentDisplayMap?: BoardAgentDisplayMap | null,
): readonly SwarmPoolWorkerItem[] {
  return summaries
    .map((summary): SwarmPoolWorkerItem => {
      const { workerId, agentId, roleId } = summary;
      const currentTaskId = resolveHeldTaskId(summary, taskById);
      const currentTask = currentTaskId ? taskById.get(currentTaskId) : undefined;
      return {
        ...summary,
        currentClaimId: currentTaskId ? summary.currentClaimId : null,
        currentTaskId,
        display: resolveMemberDisplayParts(
          agentId ?? workerId,
          roleId,
          agentDisplayMap,
        ),
        stopReason: resolveSwarmWorkerStopReason(summary),
        currentTaskTitle: currentTask?.title ?? null,
        currentTaskStatus: currentTask?.status ?? null,
        historyTasks: listHistoryTasks(
          [
            ...(history.byWorkerId.get(workerId) ?? []),
            ...((agentId && history.byAgentId.get(agentId)) || []),
          ],
          currentTaskId ? [currentTaskId] : [],
        ),
      };
    })
    .sort(
      (a, b) =>
        compareStringsAsc(a.roleId.toLowerCase(), b.roleId.toLowerCase()) ||
        compareStringsAsc(a.workerId, b.workerId),
    );
}

const POOL_STATS_KEY_BY_STATE: Readonly<
  Record<
    SwarmPoolWorkerSummary["state"],
    Exclude<keyof SwarmPoolRoleStats, "roleId" | "desired" | "total"> | null
  >
> = Object.freeze({
  provisioning: "starting",
  opening: "starting",
  idle: "idle",
  assigned: "working",
  working: "working",
  blocked: "blocked",
  paused: "paused",
  retiring: "retiring",
  unknown: "unknown",
  // A retired worker has given its slot back.
  retired: null,
});

function buildPoolRoleStats(
  workers: readonly SwarmPoolWorkerItem[],
  desiredByRole: Readonly<Record<string, number>>,
): readonly SwarmPoolRoleStats[] {
  const statsByRoleId = new Map<
    string,
    { -readonly [Key in keyof SwarmPoolRoleStats]: SwarmPoolRoleStats[Key] }
  >();
  const statsFor = (role: string) => {
    const roleId = role.toLowerCase();
    let stats = statsByRoleId.get(roleId);
    if (!stats) {
      stats = {
        roleId,
        desired: 0,
        total: 0,
        stopped: 0,
        working: 0,
        blocked: 0,
        idle: 0,
        starting: 0,
        paused: 0,
        retiring: 0,
        unknown: 0,
      };
      statsByRoleId.set(roleId, stats);
    }
    return stats;
  };

  for (const [role, desired] of Object.entries(desiredByRole)) {
    statsFor(role).desired = desired;
  }
  for (const worker of workers) {
    const key = worker.stopReason
      ? "stopped"
      : POOL_STATS_KEY_BY_STATE[worker.state];
    if (!key) continue;
    const stats = statsFor(worker.roleId);
    stats[key] += 1;
    stats.total += 1;
  }
  return [...statsByRoleId.values()].sort((a, b) =>
    compareStringsAsc(a.roleId, b.roleId),
  );
}

/**
 * Builds the grouped and deterministically ordered official Swarm members view:
 * 1. Root Commander pinned at top.
 * 2. Leads grouped with their direct Helpers indented underneath (`indentLevel: 1`).
 * 3. Direct Workers under Root (`indentLevel: 0`).
 * 4. Any orphaned Helpers whose parent Lead is absent remain visible (never dropped).
 *
 * With `params.pool`, finished tasks move from `boundTaskIds` to `historyTasks`
 * and the result gains `pool`. Stopped workers then come before the commander, and
 * the helpers of a stopped lead are listed like orphaned ones.
 */
export function buildOfficialMembersModel(
  params: BuildOfficialMembersModelParams,
): SwarmOfficialMembersModel {
  const rootId = normalizeOptionalId(params.rootCommanderId);
  const currentWorkspaceId = normalizeOptionalId(params.currentWorkspaceId);
  const interactionSummary = buildMemberInteractionStatsMap(
    params.graph,
    params.recentMessages,
  );
  const zeroStats =
    interactionSummary.source === "graph"
      ? ZERO_INTERACTION_GRAPH
      : ZERO_INTERACTION_FALLBACK;

  const taskById = new Map<string, WorkspaceSwarmTaskSummary>();
  const tasksByOwnerId = new Map<string, WorkspaceSwarmTaskSummary[]>();
  if (params.tasks) {
    for (const task of params.tasks) {
      const tid = normalizeOptionalId(task.taskId);
      if (tid) taskById.set(tid, task);
      const ownerId = normalizeOptionalId(task.ownerAgentId);
      if (ownerId) {
        const list = tasksByOwnerId.get(ownerId);
        if (list) list.push(task);
        else tasksByOwnerId.set(ownerId, [task]);
      }
    }
  }

  const workerSummaries = params.pool?.workerSummaries;
  const history = workerSummaries ? indexHistoryTasks(params.tasks ?? []) : null;
  const poolWorkers =
    workerSummaries && history
      ? buildPoolWorkerItems(
          workerSummaries,
          taskById,
          history,
          params.agentDisplayMap,
        )
      : [];
  const poolWorkerByAgentId = new Map<string, SwarmPoolWorkerItem>();
  for (const worker of poolWorkers) {
    if (worker.agentId && worker.state !== "retired") {
      poolWorkerByAgentId.set(worker.agentId, worker);
    }
  }
  const compareSiblings = history ? comparePoolSiblings : compareOfficialSiblings;

  // Deduplicate by agentId while preserving first authoritative entry.
  const dedupedMembers: SwarmDashboardMember[] = [];
  const seenIds = new Set<string>();
  for (const member of params.members) {
    const id = normalizeOptionalId(member.agentId);
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    dedupedMembers.push(member);
  }

  const effectiveRootId =
    rootId && seenIds.has(rootId)
      ? rootId
      : (dedupedMembers.find((m) => m.roleKind === "commander")?.agentId.trim() ??
        null);

  const toItem = (
    member: SwarmDashboardMember,
    indentLevel: 0 | 1,
    isOrphanHelper: boolean,
  ): SwarmMemberItem => {
    const agentId = member.agentId.trim();
    const roleId = normalizeOptionalId(member.roleId);
    const parentAgentId = normalizeOptionalId(member.parentAgentId);
    const primaryTaskId = normalizeOptionalId(member.taskId);
    const ownedTasks = tasksByOwnerId.get(agentId) ?? [];

    const boundTaskIdSet = new Set<string>();
    if (primaryTaskId) boundTaskIdSet.add(primaryTaskId);
    for (const owned of ownedTasks) {
      const tid = normalizeOptionalId(owned.taskId);
      if (tid) boundTaskIdSet.add(tid);
    }
    let boundTaskIds = [...boundTaskIdSet];
    const poolWorker = poolWorkerByAgentId.get(agentId);
    if (poolWorker) {
      boundTaskIds = poolWorker.currentTaskId ? [poolWorker.currentTaskId] : [];
    } else if (history) {
      // A member outside the pool has no claim to go by, only the state of its tasks.
      boundTaskIds = boundTaskIds.filter((id) => !isFinishedTask(taskById.get(id)));
    }
    const resolvedPrimaryTaskId = boundTaskIds[0] ?? null;
    const primaryTask = resolvedPrimaryTaskId
      ? (taskById.get(resolvedPrimaryTaskId) ?? null)
      : null;

    const agentWorkspaceId = normalizeOptionalId(member.agentWorkspaceId);
    const isCrossWorkspace = Boolean(
      currentWorkspaceId &&
        agentWorkspaceId &&
        agentWorkspaceId !== currentWorkspaceId,
    );
    const navigable = Boolean(member.navigable && agentWorkspaceId !== null);
    const isRootCommander =
      effectiveRootId !== null && agentId === effectiveRootId;

    return {
      agentId,
      roleId,
      roleKind: member.roleKind,
      isRootCommander,
      parentAgentId,
      indentLevel,
      isOrphanHelper,
      display: resolveMemberDisplayParts(agentId, roleId, params.agentDisplayMap),
      iconName: resolveSwarmRoleIconName(roleId, member.roleKind),
      status: member.status,
      pendingWakeup: member.pendingWakeup,
      statusBadge: resolveMemberStatusBadge(member.status, member.pendingWakeup),
      taskId: resolvedPrimaryTaskId,
      taskTitle: primaryTask?.title ?? null,
      taskStatus: primaryTask?.status ?? null,
      boundTaskIds,
      agentWorkspaceId,
      isCrossWorkspace,
      navigable,
      interactions: interactionSummary.byAgentId.get(agentId) ?? zeroStats,
      ...(history && {
        historyTasks:
          poolWorker?.historyTasks ??
          listHistoryTasks(history.byAgentId.get(agentId) ?? [], boundTaskIds),
      }),
      ...(poolWorker && { poolWorker }),
    };
  };

  let commander: SwarmMemberItem | null = null;
  const stoppedRows: SwarmMemberItem[] = [];
  const rawLeads: SwarmDashboardMember[] = [];
  const rawWorkers: SwarmDashboardMember[] = [];
  const rawHelpers: SwarmDashboardMember[] = [];

  for (const member of dedupedMembers) {
    const id = member.agentId.trim();
    if (effectiveRootId !== null && id === effectiveRootId) {
      commander = toItem(member, 0, false);
      continue;
    }
    if (poolWorkerByAgentId.get(id)?.stopReason) {
      stoppedRows.push(toItem(member, 0, false));
      continue;
    }
    if (member.roleKind === "lead") {
      rawLeads.push(member);
    } else if (member.roleKind === "helper") {
      rawHelpers.push(member);
    } else {
      rawWorkers.push(member);
    }
  }

  const leadItems = rawLeads
    .map((m) => toItem(m, 0, false))
    .sort(compareSiblings);
  const leadIdSet = new Set(leadItems.map((item) => item.agentId));

  const helpersByLeadId = new Map<string, SwarmMemberItem[]>();
  const orphanHelpers: SwarmMemberItem[] = [];

  for (const helper of rawHelpers) {
    const parentId = normalizeOptionalId(helper.parentAgentId);
    if (parentId && leadIdSet.has(parentId)) {
      const item = toItem(helper, 1, false);
      const bucket = helpersByLeadId.get(parentId);
      if (bucket) bucket.push(item);
      else helpersByLeadId.set(parentId, [item]);
    } else {
      orphanHelpers.push(toItem(helper, 0, true));
    }
  }

  const leadGroups: SwarmLeadMemberGroup[] = leadItems.map((lead) => {
    const helpers = (helpersByLeadId.get(lead.agentId) ?? []).sort(
      compareSiblings,
    );
    return { lead, helpers };
  });

  const directWorkers = rawWorkers
    .map((m) => toItem(m, 0, false))
    .sort(compareSiblings);

  orphanHelpers.sort(compareSiblings);
  stoppedRows.sort(compareSiblings);

  const orderedRows: SwarmMemberItem[] = [...stoppedRows];
  if (commander) orderedRows.push(commander);
  for (const group of leadGroups) {
    orderedRows.push(group.lead);
    for (const helper of group.helpers) {
      orderedRows.push(helper);
    }
  }
  for (const worker of directWorkers) {
    orderedRows.push(worker);
  }
  for (const orphan of orphanHelpers) {
    orderedRows.push(orphan);
  }

  const byAgentId = new Map<string, SwarmMemberItem>();
  for (const row of orderedRows) {
    byAgentId.set(row.agentId, row);
  }

  const totalMemberCount = Math.max(
    params.membersTotal ?? orderedRows.length,
    orderedRows.length,
  );

  const unlistedWorkers = poolWorkers.filter(
    (worker) =>
      worker.state !== "retired" &&
      !(worker.agentId && byAgentId.has(worker.agentId)),
  );

  return {
    stoppedRows,
    commander,
    leadGroups,
    directWorkers,
    orphanHelpers,
    orderedRows,
    byAgentId,
    memberCount: orderedRows.length,
    totalMemberCount,
    interactionsDegraded: interactionSummary.degraded,
    interactionsSource: interactionSummary.source,
    truncated: Boolean(params.truncated || totalMemberCount > orderedRows.length),
    ...(history && {
      pool: {
        poolVersion: params.pool?.poolVersion ?? null,
        roles: buildPoolRoleStats(poolWorkers, params.pool?.desiredByRole ?? {}),
        workers: poolWorkers,
        unlistedWorkers: unlistedWorkers.filter((worker) => !worker.stopReason),
        unlistedStoppedWorkers: unlistedWorkers.filter(
          (worker) => worker.stopReason,
        ),
      },
    }),
  };
}

export interface BuildSwarmPoolScaleInputParams {
  readonly workspaceId: string;
  readonly rootCommanderId: string;
  readonly board: Pick<WorkspaceSwarmBoardSummary, "runId" | "generation">;
  readonly pool: Pick<SwarmWorkerPoolModel, "poolVersion" | "roles">;
  /** Desired workers by role. A role left out keeps its current target. */
  readonly targets: Readonly<Record<string, number>>;
  /** Reuse the ID only to retry the same change. */
  readonly operationId: string;
}

/**
 * Builds the `team.swarm_pool_mutate` input that resizes the worker pool, with
 * counts clamped to the range a role allows. Returns null when no target would
 * change, since the RPC rejects an empty list.
 */
export function buildSwarmPoolScaleInput(
  params: BuildSwarmPoolScaleInputParams,
): SwarmPoolMutateInput | null {
  const { poolVersion, roles } = params.pool;
  if (poolVersion === null) return null;

  const pool: NonNullable<SwarmPoolMutateInput["pool"]> = [];
  for (const [role, requested] of Object.entries(params.targets)) {
    if (!Number.isFinite(requested)) continue;
    const roleId = role.toLowerCase();
    const count = Math.min(
      MAX_MEMBER_CONCURRENCY,
      Math.max(0, Math.trunc(requested)),
    );
    const desired = roles.find((stats) => stats.roleId === roleId)?.desired ?? 0;
    if (count !== desired) pool.push({ roleId, count });
  }
  if (pool.length === 0) return null;

  return {
    workspaceId: params.workspaceId,
    rootCommanderId: params.rootCommanderId,
    runId: params.board.runId,
    generation: params.board.generation,
    operationId: params.operationId,
    // Resizing is guarded by the pool version, not by the board revision.
    expectedVersion: poolVersion,
    action: "scale_pool",
    pool: pool.sort((a, b) => compareStringsAsc(a.roleId, b.roleId)),
  };
}

export interface BuildOtherAgentsModelParams {
  readonly otherAgents: readonly SwarmDashboardOtherAgent[];
  readonly otherAgentsTotal?: number;
  readonly otherAgentsActiveCount?: number;
  readonly truncated?: boolean;
  readonly rootCommanderId?: string | null;
  readonly officialMemberIds?: ReadonlySet<string> | null;
  readonly currentWorkspaceId?: string | null;
  readonly agentDisplayMap?: BoardAgentDisplayMap | null;
  readonly previewLimit?: number;
}

/**
 * Builds the strictly isolated off-board active subagents list (`otherAgents`),
 * sorted by `running -> initializing -> pendingWakeup -> idle` and stable
 * ascending `agentId`.
 */
export function buildOtherAgentsModel(
  params: BuildOtherAgentsModelParams,
): SwarmOtherAgentsModel {
  const rootId = normalizeOptionalId(params.rootCommanderId);
  const officialMemberIds = params.officialMemberIds ?? null;
  const currentWorkspaceId = normalizeOptionalId(params.currentWorkspaceId);
  const previewLimit = Math.max(
    1,
    Math.trunc(params.previewLimit ?? SWARM_OTHER_AGENTS_DEFAULT_PREVIEW_LIMIT),
  );

  const seenIds = new Set<string>();
  const items: SwarmOtherAgentItem[] = [];

  for (const agent of params.otherAgents) {
    const agentId = normalizeOptionalId(agent.agentId);
    if (!agentId || seenIds.has(agentId)) continue;
    // Defense-in-depth isolation: never allow Root or an official member in otherAgents.
    if (rootId !== null && agentId === rootId) continue;
    if (officialMemberIds?.has(agentId)) continue;
    seenIds.add(agentId);

    const roleId = normalizeOptionalId(agent.roleId);
    const agentWorkspaceId = normalizeOptionalId(agent.agentWorkspaceId);
    const statusBadge = resolveOtherAgentStatusBadge(
      agent.status,
      agent.pendingWakeup,
    );
    const consumesCapacitySlot =
      agent.status === "running" ||
      agent.status === "initializing" ||
      agent.pendingWakeup;
    const isCrossWorkspace = Boolean(
      currentWorkspaceId &&
        agentWorkspaceId &&
        agentWorkspaceId !== currentWorkspaceId,
    );
    const navigable = Boolean(agent.navigable && agentWorkspaceId !== null);

    items.push({
      agentId,
      roleId,
      display: resolveMemberDisplayParts(agentId, roleId, params.agentDisplayMap),
      iconName: resolveSwarmRoleIconName(roleId, null),
      status: agent.status,
      pendingWakeup: agent.pendingWakeup,
      statusBadge,
      consumesCapacitySlot,
      agentWorkspaceId,
      isCrossWorkspace,
      navigable,
      isBoardMember: false,
      canDispatch: false,
    });
  }

  items.sort((a, b) => {
    const rankDiff =
      OTHER_AGENT_STATUS_RANK[a.statusBadge] -
      OTHER_AGENT_STATUS_RANK[b.statusBadge];
    if (rankDiff !== 0) return rankDiff;
    return compareStringsAsc(a.agentId, b.agentId);
  });

  const totalCount = Math.max(params.otherAgentsTotal ?? items.length, items.length);
  const localActiveCount = items.reduce(
    (sum, item) =>
      sum +
      (item.status === "running" ||
      item.status === "initializing" ||
      item.pendingWakeup
        ? 1
        : 0),
    0,
  );
  // Prefer authoritative pre-truncation active count (`otherAgentsActiveCount`)
  // from Wave 6A (which already counts running, initializing, and pendingWakeup)
  // when available; fall back to local running+initializing+pendingWakeup count
  // for legacy servers that omit it.
  const activeCount =
    typeof params.otherAgentsActiveCount === "number" &&
    Number.isFinite(params.otherAgentsActiveCount) &&
    params.otherAgentsActiveCount >= 0
      ? Math.min(totalCount, Math.trunc(params.otherAgentsActiveCount))
      : localActiveCount;
  const capacityUsingCount = activeCount;
  const previewItems = items.slice(0, previewLimit);
  const overflowCount = Math.max(0, totalCount - previewItems.length);

  return {
    items,
    previewItems,
    overflowCount,
    hasOverflow: totalCount > previewItems.length,
    count: items.length,
    totalCount,
    activeCount,
    capacityUsingCount,
    truncated: Boolean(params.truncated || totalCount > items.length),
  };
}

export interface SwarmHeaderMetricsInput {
  readonly board?: WorkspaceSwarmBoardSummary | null;
  readonly dashboard?: SwarmDashboardProjectionV1 | null;
  readonly authoritativeCapacity?: SwarmAuthoritativeCapacity | null;
}

function estimateLegacyOfficialMemberCount(
  board: WorkspaceSwarmBoardSummary | null | undefined,
): number {
  if (!board) return 0;
  const ids = new Set<string>();
  for (const task of board.tasks) {
    const owner = normalizeOptionalId(task.ownerAgentId);
    if (owner) ids.add(owner);
  }
  return ids.size;
}

/**
 * Computes top-level header summary metrics with strict separation between
 * official Swarm members (`officialMemberCount`), off-board subagents
 * (`otherAgentCount`), task progress, and `authoritativeCapacity`.
 */
export function buildSwarmHeaderMetricsSummary(
  input: SwarmHeaderMetricsInput,
): SwarmHeaderMetricsSummary {
  const board = input.board ?? null;
  const dashboard = input.dashboard ?? null;
  const authoritativeCapacity =
    input.authoritativeCapacity ?? board?.authoritativeCapacity ?? null;

  const officialMemberCount = dashboard
    ? Math.max(dashboard.membersTotal, dashboard.members.length)
    : estimateLegacyOfficialMemberCount(board);

  const otherAgentCount = dashboard
    ? Math.max(dashboard.otherAgentsTotal, dashboard.otherAgents.length)
    : 0;

  const localOtherActiveCount = dashboard
    ? dashboard.otherAgents.reduce(
        (sum, agent) =>
          sum +
          (agent.status === "running" ||
          agent.status === "initializing" ||
          agent.pendingWakeup
            ? 1
            : 0),
        0,
      )
    : 0;
  const otherAgentCapacityUsingCount =
    dashboard &&
    typeof dashboard.otherAgentsActiveCount === "number" &&
    Number.isFinite(dashboard.otherAgentsActiveCount) &&
    dashboard.otherAgentsActiveCount >= 0
      ? Math.min(otherAgentCount, Math.trunc(dashboard.otherAgentsActiveCount))
      : localOtherActiveCount;

  const counts = board?.counts;
  const totalTasks = counts?.total ?? 0;
  const doneTasks = counts?.done ?? 0;
  const activeTasks = (counts?.claimed ?? 0) + (counts?.inProgress ?? 0);
  const pendingTasks = counts?.pending ?? 0;
  const blockedTasks = counts?.blocked ?? 0;
  const failedTasks = counts?.failed ?? 0;
  const cancelledTasks = counts?.cancelled ?? 0;
  const completionRatio =
    totalTasks > 0 ? Math.min(1, Math.max(0, doneTasks / totalTasks)) : 0;

  return {
    officialMemberCount,
    otherAgentCount,
    otherAgentCapacityUsingCount,
    visibleMessageCount: board?.recentMessages.length ?? 0,
    tasks: {
      total: totalTasks,
      done: doneTasks,
      active: activeTasks,
      pending: pendingTasks,
      blocked: blockedTasks,
      failed: failedTasks,
      cancelled: cancelledTasks,
      completionRatio,
      completionPercent: Math.round(completionRatio * 100),
    },
    capacity: {
      known: Boolean(authoritativeCapacity?.capacityKnown),
      totalCap: authoritativeCapacity?.totalCap ?? null,
      running: authoritativeCapacity?.totalRunning ?? 0,
      standby: authoritativeCapacity?.totalStandby ?? 0,
      reserved: authoritativeCapacity?.totalReserved ?? 0,
      pendingWakeup: authoritativeCapacity?.totalPendingWakeup ?? 0,
      availableSlots: authoritativeCapacity?.totalAvailableSlots ?? 0,
      overSubscribedBy: authoritativeCapacity?.overSubscribedBy ?? 0,
    },
    hasActiveRun: board !== null,
    directoryComplete: dashboard ? dashboard.directoryComplete : false,
    truncated: dashboard ? dashboard.truncated : false,
    memberCountsDegraded: dashboard === null,
  };
}
