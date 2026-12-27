import type {
  SwarmBriefDecisionInput,
  SwarmChangesOutput,
  SwarmUpdatesEvent,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmContractSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import type { SwarmBriefSummary } from "../shared/swarm-brief.ts";
import { classifySwarmTaskGroup, type SwarmTaskGroupKey } from "./swarm-task-model.ts";

export const SWARM_DASHBOARD_TABS = [
  "board",
  "collaboration",
  "activity",
] as const;
export type SwarmDashboardTab = (typeof SWARM_DASHBOARD_TABS)[number];

export type SwarmDashboardLayoutMode = "wide" | "medium" | "narrow";

export type SwarmDashboardTaskFilter =
  | "all"
  | "active"
  | "pending"
  | "blocked"
  | "done";

export const SWARM_DASHBOARD_WIDE_MIN_WIDTH = 960;
export const SWARM_DASHBOARD_MEDIUM_MIN_WIDTH = 560;

export function classifySwarmDashboardLayout(
  width: number,
  compact?: boolean,
): SwarmDashboardLayoutMode {
  if (
    compact === true ||
    !Number.isFinite(width) ||
    width < SWARM_DASHBOARD_MEDIUM_MIN_WIDTH
  ) {
    return "narrow";
  }
  if (width >= SWARM_DASHBOARD_WIDE_MIN_WIDTH) {
    return "wide";
  }
  return "medium";
}

export interface SwarmDashboardGroupedTasks {
  readonly active: readonly WorkspaceSwarmTaskSummary[];
  readonly pending: readonly WorkspaceSwarmTaskSummary[];
  readonly blocked: readonly WorkspaceSwarmTaskSummary[];
  readonly done: readonly WorkspaceSwarmTaskSummary[];
  readonly counts: {
    readonly all: number;
    readonly active: number;
    readonly pending: number;
    readonly blocked: number;
    readonly done: number;
  };
}

export function groupDashboardTasks(
  tasks: readonly WorkspaceSwarmTaskSummary[],
): SwarmDashboardGroupedTasks {
  const active: WorkspaceSwarmTaskSummary[] = [];
  const pending: WorkspaceSwarmTaskSummary[] = [];
  const blocked: WorkspaceSwarmTaskSummary[] = [];
  const done: WorkspaceSwarmTaskSummary[] = [];

  for (const task of tasks) {
    const group = classifySwarmTaskGroup(task.status);
    if (group === "active") active.push(task);
    else if (group === "pending") pending.push(task);
    else if (group === "blocked") blocked.push(task);
    else done.push(task);
  }

  return {
    active,
    pending,
    blocked,
    done,
    counts: {
      all: tasks.length,
      active: active.length,
      pending: pending.length,
      blocked: blocked.length,
      done: done.length,
    },
  };
}

export interface FocusedContractTarget {
  readonly contractKey: string;
  readonly version: number | null;
}

/**
 * Matches a contract card against a focused contract target.
 * When `focused.version` is specified, only the exact `(contractKey, version)`
 * pair matches so older/newer versions of the same key do not co-highlight.
 */
export function matchesFocusedContract(
  contract: Pick<WorkspaceSwarmContractSummary, "contractKey" | "version">,
  focused: FocusedContractTarget | null | undefined,
): boolean {
  const key = focused?.contractKey?.trim();
  if (!key) return false;
  if (contract.contractKey !== key) return false;
  if (focused?.version !== null && focused?.version !== undefined) {
    return contract.version === focused.version;
  }
  return true;
}

export interface DashboardScrollHierarchyOffsets {
  readonly layoutMode: SwarmDashboardLayoutMode;
  readonly wideSplitY: number;
  readonly wideMainY: number;
  readonly taskBoardY: number;
  readonly columnsGridY: number;
  readonly columnYByGroup: ReadonlyMap<SwarmTaskGroupKey, number>;
  readonly taskListYByGroup: ReadonlyMap<SwarmTaskGroupKey, number>;
  readonly taskOffsetById: ReadonlyMap<
    string,
    { readonly group: SwarmTaskGroupKey; readonly y: number }
  >;
}

/**
 * Computes the cumulative Y offset of a task card relative to the dashboard's
 * outer ScrollView content container by summing every ancestor layout offset.
 */
export function computeDashboardTaskScrollY(
  taskId: string,
  offsets: DashboardScrollHierarchyOffsets,
): number | null {
  const entry = offsets.taskOffsetById.get(taskId);
  if (!entry || !Number.isFinite(entry.y)) {
    return null;
  }
  const colY = offsets.columnYByGroup.get(entry.group);
  const listY = offsets.taskListYByGroup.get(entry.group);
  if (
    typeof colY !== "number" ||
    !Number.isFinite(colY) ||
    typeof listY !== "number" ||
    !Number.isFinite(listY)
  ) {
    return null;
  }
  const wideOffset =
    offsets.layoutMode === "wide" ? offsets.wideSplitY + offsets.wideMainY : 0;
  return (
    wideOffset +
    offsets.taskBoardY +
    offsets.columnsGridY +
    colY +
    listY +
    entry.y
  );
}

/**
 * Prunes cached scroll offsets ONLY for task groups that are no longer mounted
 * after a filter or collapse change, preserving valid coordinates for still-visible
 * columns and task cards that will not re-fire `onLayout`.
 */
export function pruneDashboardScrollOffsetsForFilter(
  refs: {
    readonly columnYByGroup: Map<SwarmTaskGroupKey, number>;
    readonly taskListYByGroup: Map<SwarmTaskGroupKey, number>;
    readonly taskOffsetById: Map<
      string,
      { readonly group: SwarmTaskGroupKey; readonly y: number }
    >;
  },
  taskFilter: SwarmDashboardTaskFilter,
  doneExpanded: boolean,
): void {
  const isGroupMounted = (group: SwarmTaskGroupKey): boolean => {
    if (taskFilter !== "all" && taskFilter !== group) {
      return false;
    }
    return true;
  };
  const isTaskListMounted = (group: SwarmTaskGroupKey): boolean => {
    if (!isGroupMounted(group)) return false;
    if (group === "done" && taskFilter !== "done" && !doneExpanded) {
      return false;
    }
    return true;
  };

  for (const group of [...refs.columnYByGroup.keys()]) {
    if (!isGroupMounted(group)) {
      refs.columnYByGroup.delete(group);
    }
  }
  for (const group of [...refs.taskListYByGroup.keys()]) {
    if (!isTaskListMounted(group)) {
      refs.taskListYByGroup.delete(group);
    }
  }
  for (const [taskId, entry] of [...refs.taskOffsetById.entries()]) {
    if (!isTaskListMounted(entry.group)) {
      refs.taskOffsetById.delete(taskId);
    }
  }
}

/**
 * Computes the panel-relative scroll offset for a Swarm panel task card ONLY
 * once both the tasks list container offset and the task card offset have been
 * measured, preventing premature 0-offset scrolls when child `onLayout` fires
 * before its parent container.
 */
export function resolvePanelTaskScrollOffset(
  tasksListOffsetY: number | null,
  taskCardOffsetY: number | undefined,
): number | null {
  if (
    tasksListOffsetY === null ||
    !Number.isFinite(tasksListOffsetY) ||
    typeof taskCardOffsetY !== "number" ||
    !Number.isFinite(taskCardOffsetY)
  ) {
    return null;
  }
  return tasksListOffsetY + taskCardOffsetY;
}

/**
 * Applies a contract jump to dashboard tab state unconditionally across both
 * `activeTab` and `sideRailTab` so responsive measurement changes (`>=960` to `<960`)
 * never strand the highlighted contract on an inactive tab.
 */
export function applyContractJumpToTabState<
  T extends {
    readonly activeTab: SwarmDashboardTab;
    readonly sideRailTab: "collaboration" | "activity";
  },
>(state: T): T {
  return {
    ...state,
    activeTab: "collaboration",
    sideRailTab: "collaboration",
  };
}

export function isSwarmBriefPendingConfirmation(
  brief: SwarmBriefSummary | null | undefined,
): boolean {
  return Boolean(brief && brief.status === "pending");
}

let briefOpCounter = 0;

/**
 * Strict constant character length of every generated Brief `operationId`:
 * `brief-` (6) + tag (3) + `-` (1) + runHash (16) + `-v` (2) + verHex (8)
 * + `-` (1) + tsHex (12) + `-` (1) + seqHex (8) = 58 chars.
 */
export const SWARM_BRIEF_OPERATION_ID_LENGTH = 58;

function hashRunIdShort(runId: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < runId.length; i += 1) {
    const ch = runId.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (
    h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")
  );
}

/**
 * Produces a strictly fixed-length (58-char) `operationId` independent of
 * `runId.length`, `briefVersion` digit width, timestamp width, or counter width,
 * guaranteeing schema compliance even for 240-char `runId` values.
 */
export function createSwarmBriefOperationId(
  runId: string,
  briefVersion: number,
  decision: "confirm" | "cancel",
  nowMs = Date.now(),
): string {
  briefOpCounter = (briefOpCounter + 1) >>> 0;
  const runHash = hashRunIdShort(runId);
  const safeVer = (Math.max(0, Math.trunc(briefVersion)) >>> 0)
    .toString(16)
    .padStart(8, "0");
  const safeNow = Number.isFinite(nowMs) ? Math.max(0, Math.trunc(nowMs)) : 0;
  const tsHex = (safeNow % 0x1_0000_0000_0000).toString(16).padStart(12, "0");
  const seqHex = briefOpCounter.toString(16).padStart(8, "0");
  const tag = decision === "confirm" ? "cfm" : "cxl";
  return `brief-${tag}-${runHash}-v${safeVer}-${tsHex}-${seqHex}`;
}

export function buildSwarmBriefDecisionInput(params: {
  readonly workspaceId: string;
  readonly rootCommanderId: string;
  readonly board: WorkspaceSwarmBoardSummary;
  readonly decision: "confirm" | "cancel";
  readonly operationId?: string;
}): SwarmBriefDecisionInput | null {
  const brief = params.board.brief;
  if (!brief) {
    return null;
  }
  const operationId =
    params.operationId?.trim() ||
    createSwarmBriefOperationId(
      params.board.runId,
      brief.version,
      params.decision,
    );
  return {
    workspaceId: params.workspaceId,
    rootCommanderId: params.rootCommanderId,
    runId: params.board.runId,
    generation: params.board.generation,
    expectedVersion: params.board.revision,
    briefVersion: brief.version,
    operationId,
    decision: params.decision,
  };
}

export type SwarmUpdateDecision = "ignore" | "incremental" | "full_refresh";

function hasSameCursorBoardDrift(
  currentBoard: WorkspaceSwarmBoardSummary,
  event: SwarmUpdatesEvent,
  localEvictedThroughSeq?: number,
): boolean {
  const effectiveEvicted = Math.max(
    currentBoard.evictedThroughSeq ?? 0,
    localEvictedThroughSeq ?? 0,
  );
  return (
    event.status !== currentBoard.status ||
    event.warningCount !== (currentBoard.watchdog?.warningCount ?? 0) ||
    event.errorCount !== (currentBoard.watchdog?.errorCount ?? 0) ||
    event.totalReserved !==
      (currentBoard.authoritativeCapacity?.totalReserved ?? 0) ||
    event.totalAvailableSlots !==
      (currentBoard.authoritativeCapacity?.totalAvailableSlots ?? 0) ||
    (typeof event.evictedThroughSeq === "number" &&
      event.evictedThroughSeq > effectiveEvicted) ||
    (event.changedSections !== undefined && event.changedSections.length > 0) ||
    (event.changedTaskIds !== undefined && event.changedTaskIds.length > 0)
  );
}

/**
 * Classifies an incoming `team.swarm_updates` event (including `reason: "sync"`
 * handshakes emitted on subscribe and Paseo 0.22.4 transparent reconnect) against
 * the currently held board and consumed cursor.
 */
export function classifySwarmUpdateEvent(
  currentBoard: WorkspaceSwarmBoardSummary | null,
  event: SwarmUpdatesEvent,
  localCursor?: {
    readonly consumedSeq?: number;
    readonly evictedThroughSeq?: number;
  },
): SwarmUpdateDecision {
  // Wave 6A contract: workspace with no active Root emits `rootCommanderId: null`
  // on initial `reason: "sync"` handshake. Ignore it first so it never triggers a
  // bogus resync or pollutes an already-bound Root board/cursor.
  if (event.rootCommanderId === null) {
    return "ignore";
  }
  if (!currentBoard) {
    if (event.reason === "sync" && event.runId === null) {
      return "ignore";
    }
    return "full_refresh";
  }
  if (event.requiresFullRefresh === true) {
    return "full_refresh";
  }
  if (
    event.runId === null ||
    event.runId !== currentBoard.runId ||
    event.generation !== currentBoard.generation
  ) {
    return "full_refresh";
  }

  const currentSeq = localCursor?.consumedSeq ?? (currentBoard.eventSeq ?? 0);
  if (
    typeof event.evictedThroughSeq === "number" &&
    event.evictedThroughSeq > currentSeq
  ) {
    return "full_refresh";
  }

  if (event.revision < currentBoard.revision) {
    return "ignore";
  }

  const incomingSeq = event.eventSeq;
  if (event.revision === currentBoard.revision) {
    if (typeof incomingSeq === "number") {
      if (incomingSeq > currentSeq) {
        return "incremental";
      }
      if (incomingSeq < currentSeq) {
        return "ignore";
      }
      // Same revision AND same eventSeq: still sync if capacity/watchdog/status/eviction drifted
      return hasSameCursorBoardDrift(
        currentBoard,
        event,
        localCursor?.evictedThroughSeq,
      )
        ? "incremental"
        : "ignore";
    }
    return hasSameCursorBoardDrift(
      currentBoard,
      event,
      localCursor?.evictedThroughSeq,
    )
      ? "incremental"
      : "ignore";
  }

  // Strictly newer revision
  return "incremental";
}

function getMaxEventSeq(events: readonly { readonly seq: number }[]): number {
  let max = 0;
  for (const ev of events) {
    if (ev.seq > max) max = ev.seq;
  }
  return max;
}

/**
 * Merges a `getSwarmChangesRpc` delta response into the existing board summary
 * without requiring a full `team.workspace_state` fetch.
 *
 * When `delta.hasMore` is `true`, advances `board.eventSeq` only to the consumed
 * page cursor (`delta.nextAfterSeq` / last event in page) rather than jumping
 * to the journal head `delta.eventSeq`.
 */
export function applySwarmChangesToBoard(
  currentBoard: WorkspaceSwarmBoardSummary | null,
  delta: SwarmChangesOutput,
): WorkspaceSwarmBoardSummary | null {
  if (!currentBoard || !delta.ok) {
    return currentBoard;
  }
  if (
    delta.runId !== currentBoard.runId ||
    delta.generation !== currentBoard.generation
  ) {
    return currentBoard;
  }

  const currentSeq = currentBoard.eventSeq ?? 0;
  if (delta.revision < currentBoard.revision) {
    return currentBoard;
  }
  if (delta.revision === currentBoard.revision && delta.eventSeq < currentSeq) {
    return currentBoard;
  }

  let nextTasks = currentBoard.tasks;
  if (delta.tasks.length > 0) {
    const taskMap = new Map<string, WorkspaceSwarmTaskSummary>();
    const order: string[] = [];
    for (const existing of currentBoard.tasks) {
      taskMap.set(existing.taskId, existing);
      order.push(existing.taskId);
    }
    for (const updated of delta.tasks) {
      if (!taskMap.has(updated.taskId)) {
        order.push(updated.taskId);
      }
      taskMap.set(updated.taskId, updated);
    }
    nextTasks = order
      .map((id) => taskMap.get(id))
      .filter((t): t is WorkspaceSwarmTaskSummary => t !== undefined);
  }

  const nextStatus = deriveRunStatusFromDelta(currentBoard.status, delta);
  const pageMaxSeq = getMaxEventSeq(delta.events);
  const appliedSeq = delta.hasMore
    ? Math.max(currentSeq, delta.nextAfterSeq, pageMaxSeq)
    : Math.max(currentSeq, delta.nextAfterSeq, delta.eventSeq, pageMaxSeq);
  const nextEvictedThrough = Math.max(
    currentBoard.evictedThroughSeq ?? 0,
    delta.evictedThroughSeq ?? 0,
  );

  return {
    ...currentBoard,
    status: nextStatus,
    revision: Math.max(currentBoard.revision, delta.revision),
    eventSeq: appliedSeq,
    evictedThroughSeq: nextEvictedThrough,
    tasks: nextTasks,
    counts: delta.counts ?? currentBoard.counts,
    authoritativeCapacity:
      delta.authoritativeCapacity !== undefined
        ? delta.authoritativeCapacity
        : currentBoard.authoritativeCapacity,
    watchdog:
      delta.watchdog !== undefined ? delta.watchdog : currentBoard.watchdog,
    recentMessages:
      delta.recentMessages !== undefined
        ? delta.recentMessages
        : currentBoard.recentMessages,
    brief: delta.brief !== undefined ? delta.brief : currentBoard.brief,
    contracts:
      delta.contracts !== undefined ? delta.contracts : currentBoard.contracts,
    fileClaims:
      delta.fileClaims !== undefined
        ? delta.fileClaims
        : currentBoard.fileClaims,
  };
}

function deriveRunStatusFromDelta(
  currentStatus: WorkspaceSwarmBoardSummary["status"],
  delta: SwarmChangesOutput,
): WorkspaceSwarmBoardSummary["status"] {
  for (let i = delta.events.length - 1; i >= 0; i -= 1) {
    const ev = delta.events[i];
    if (ev?.kind === "run_status_changed" && ev.runStatus) {
      return ev.runStatus;
    }
  }
  return currentStatus;
}
