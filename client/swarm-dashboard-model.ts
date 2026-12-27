import type {
  SwarmBriefDecisionInput,
  SwarmChangesOutput,
  SwarmUpdatesEvent,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmContractSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import type { SwarmBriefSummary } from "../shared/swarm-brief.ts";
import type {
  SwarmDeliveryStatus,
  SwarmEvent,
  SwarmWakeReason,
} from "../shared/swarm-events.ts";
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
 * Defense-in-depth for cross-generation transitions: when the locally held board
 * is already in terminal `completed` state and an update announces a DIFFERENT
 * `runId` that is actively running (`active` or `draining`), never discard it as
 * an older generation even if a legacy server restarted generations at 1 after
 * 24h snapshot cleanup.
 */
export function isNewActiveRunAfterCompletedBoard(
  currentBoard: WorkspaceSwarmBoardSummary | null,
  event: Pick<SwarmUpdatesEvent, "runId" | "status">,
): boolean {
  return (
    currentBoard !== null &&
    currentBoard.status === "completed" &&
    event.runId !== null &&
    event.runId !== currentBoard.runId &&
    (event.status === "active" || event.status === "draining")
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
  if (
    event.runId !== null &&
    event.generation < currentBoard.generation &&
    !isNewActiveRunAfterCompletedBoard(currentBoard, event)
  ) {
    return "ignore";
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
    if (event.reason === "peer_wake") {
      return "incremental";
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
  const pageMaxSeq = getMaxEventSeq(delta.events);
  const incomingMaxSeq = Math.max(delta.eventSeq, pageMaxSeq);
  if (delta.revision < currentBoard.revision) {
    return currentBoard;
  }
  if (delta.revision === currentBoard.revision && incomingMaxSeq < currentSeq) {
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
  const appliedSeq = delta.hasMore
    ? Math.max(currentSeq, delta.nextAfterSeq, pageMaxSeq)
    : Math.max(currentSeq, delta.nextAfterSeq, delta.eventSeq, pageMaxSeq);
  const nextEvictedThrough = Math.max(
    currentBoard.evictedThroughSeq ?? 0,
    delta.evictedThroughSeq ?? 0,
  );

  const currentTitles = (
    currentBoard as WorkspaceSwarmBoardSummary & WithOptionalAgentTitles
  ).agentTitles;
  const deltaWithTitles = delta as SwarmChangesOutput &
    WithOptionalAgentTitles & {
      readonly removedAgentTitleIds?: readonly string[];
    };
  const deltaTitles = deltaWithTitles.agentTitles;
  const deltaRemovedTitleIds = deltaWithTitles.removedAgentTitleIds;
  let mergedAgentTitles: readonly SwarmAgentTitleEntry[] | undefined =
    currentTitles;
  if (
    (deltaTitles && deltaTitles.length > 0) ||
    (deltaRemovedTitleIds && deltaRemovedTitleIds.length > 0)
  ) {
    // Incremental swarm_changes deltas never replace the whole title map (which
    // would wipe titles for previously loaded older history pages); they merge
    // incoming titles and remove explicitly deleted IDs only.
    const baseMap = mergeSwarmAgentTitles(
      new Map<string, string>(),
      currentTitles,
    );
    const reconciledMap = reconcileSwarmAgentTitles({
      existing: baseMap,
      incoming: deltaTitles,
      removedIds: deltaRemovedTitleIds,
      authoritative: false,
      resetAll: false,
    });
    mergedAgentTitles = [...reconciledMap.entries()].map(
      ([agentId, title]) => ({
        agentId,
        title,
      }),
    );
  }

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
    ...(mergedAgentTitles !== undefined
      ? { agentTitles: mergedAgentTitles }
      : {}),
  } as WorkspaceSwarmBoardSummary;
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

export const PEER_WAKE_REASON_LABEL_KEYS: Readonly<
  Record<
    SwarmWakeReason,
    | "events.wakeReason.mention"
    | "events.wakeReason.contract"
    | "events.wakeReason.dependency"
    | "events.wakeReason.completion"
    | "events.wakeReason.blocker"
    | "events.wakeReason.stall"
  >
> = {
  mention: "events.wakeReason.mention",
  contract: "events.wakeReason.contract",
  dependency: "events.wakeReason.dependency",
  completion: "events.wakeReason.completion",
  blocker: "events.wakeReason.blocker",
  stall: "events.wakeReason.stall",
};

export const PEER_WAKE_DELIVERY_STATUS_LABEL_KEYS: Readonly<
  Record<
    SwarmDeliveryStatus,
    | "events.deliveryStatus.queued"
    | "events.deliveryStatus.deferred"
    | "events.deliveryStatus.failed"
    | "events.deliveryStatus.suppressed"
  >
> = {
  queued: "events.deliveryStatus.queued",
  deferred: "events.deliveryStatus.deferred",
  failed: "events.deliveryStatus.failed",
  suppressed: "events.deliveryStatus.suppressed",
};

export const SWARM_COLLAB_MESSAGE_KIND_LABEL_KEYS: Readonly<
  Record<
    WorkspaceSwarmMessageSummary["kind"],
    | "collaboration.messageKind.finding"
    | "collaboration.messageKind.contract"
    | "collaboration.messageKind.mention"
    | "collaboration.messageKind.evidence"
    | "collaboration.messageKind.blocker"
  >
> = {
  finding: "collaboration.messageKind.finding",
  contract: "collaboration.messageKind.contract",
  mention: "collaboration.messageKind.mention",
  evidence: "collaboration.messageKind.evidence",
  blocker: "collaboration.messageKind.blocker",
};

export interface PeerWakeDisplayModel {
  readonly sourceLabel: string | null;
  readonly targetLabel: string | null;
  readonly wakeReason: SwarmWakeReason | null;
  readonly deliveryStatus: SwarmDeliveryStatus | null;
  readonly count: number | null;
  readonly fromSeq: number | null;
  readonly throughSeq: number | null;
  readonly hasSeqRange: boolean;
  readonly summary: string | null;
}

export function formatShortAgentIdTag(agentId: string): string {
  return agentId.length <= 16
    ? agentId
    : `${agentId.slice(0, 6)}…${agentId.slice(-4)}`;
}

function buildDistinctIdFragments(
  ids: readonly string[],
): ReadonlyMap<string, string> {
  const uniqueIds = [...new Set(ids)];
  const result = new Map<string, string>();
  if (uniqueIds.length <= 1) {
    for (const id of uniqueIds) {
      result.set(id, formatShortAgentIdTag(id));
    }
    return result;
  }

  // First try compact head…tail tags if all unique.
  const shortTags = new Map<string, string>();
  const shortCounts = new Map<string, number>();
  for (const id of uniqueIds) {
    const tag = formatShortAgentIdTag(id);
    shortTags.set(id, tag);
    shortCounts.set(tag, (shortCounts.get(tag) ?? 0) + 1);
  }
  if ([...shortCounts.values()].every((count) => count === 1)) {
    return shortTags;
  }

  // Find longest common prefix across the colliding group to pick a compact
  // distinguishing slice around the first differing character, falling back to
  // full IDs whenever compact slices would still collide or IDs are already concise.
  let prefixLen = uniqueIds[0]!.length;
  for (let i = 1; i < uniqueIds.length; i += 1) {
    const candidate = uniqueIds[i]!;
    let j = 0;
    const limit = Math.min(prefixLen, candidate.length);
    while (j < limit && uniqueIds[0]![j] === candidate[j]) {
      j += 1;
    }
    prefixLen = j;
  }

  const fragmentCounts = new Map<string, number>();
  const fragments = new Map<string, string>();
  for (const id of uniqueIds) {
    let frag: string;
    if (id.length <= 28) {
      frag = id;
    } else {
      const start = Math.max(0, prefixLen - 2);
      const end = Math.min(id.length, prefixLen + 10);
      const lead = start > 0 ? "…" : "";
      const tail = end < id.length ? "…" : "";
      frag = `${lead}${id.slice(start, end)}${tail}`;
    }
    fragments.set(id, frag);
    fragmentCounts.set(frag, (fragmentCounts.get(frag) ?? 0) + 1);
  }

  for (const id of uniqueIds) {
    const frag = fragments.get(id)!;
    result.set(id, (fragmentCounts.get(frag) ?? 0) === 1 ? frag : id);
  }
  return result;
}

/**
 * Ensures no two distinct agent IDs share the same display label in a lookup map
 * (e.g., when long agent IDs collide under the `prefix…suffix` short tag).
 */
export interface SwarmAgentDisplayParts {
  /** Base display title that may truncate cleanly with tail ellipsis. */
  readonly label: string;
  /** Independent non-truncating disambiguator shown when 2+ agents share `label`. */
  readonly disambiguator: string | null;
  /** Combined plain-text representation for accessibility labels and single-string views. */
  readonly fullLabel: string;
}

export function deduplicateSwarmAgentDisplayPartsMap(
  rawMap: ReadonlyMap<string, string>,
): ReadonlyMap<string, SwarmAgentDisplayParts> {
  const byLabel = new Map<string, string[]>();
  for (const [agentId, label] of rawMap) {
    const bucket = byLabel.get(label);
    if (bucket) {
      bucket.push(agentId);
    } else {
      byLabel.set(label, [agentId]);
    }
  }
  const parts = new Map<string, SwarmAgentDisplayParts>();
  for (const [agentId, label] of rawMap) {
    parts.set(agentId, { label, disambiguator: null, fullLabel: label });
  }

  let hasCollision = false;
  for (const ids of byLabel.values()) {
    if (ids.length > 1) {
      hasCollision = true;
      break;
    }
  }
  if (!hasCollision) {
    return parts;
  }

  for (const [label, ids] of byLabel) {
    if (ids.length <= 1) continue;
    const distinctTags = buildDistinctIdFragments(ids);
    for (const id of ids) {
      const shortTag = formatShortAgentIdTag(id);
      const suffix = ` · ${shortTag}`;
      const base = label.endsWith(suffix)
        ? label.slice(0, -suffix.length)
        : label;
      const tag = distinctTags.get(id) ?? id;
      parts.set(id, {
        label: base,
        disambiguator: tag,
        fullLabel: `${base} · ${tag}`,
      });
    }
  }

  // Final safety pass: if replacing a colliding label accidentally matched an
  // existing unrelated entry, fall back to full agentId for any remaining pair.
  const verifyByFullLabel = new Map<string, string[]>();
  for (const [agentId, entry] of parts) {
    const bucket = verifyByFullLabel.get(entry.fullLabel);
    if (bucket) {
      bucket.push(agentId);
    } else {
      verifyByFullLabel.set(entry.fullLabel, [agentId]);
    }
  }
  for (const [fullLabel, ids] of verifyByFullLabel) {
    if (ids.length <= 1) continue;
    for (const id of ids) {
      const existing = parts.get(id);
      parts.set(id, {
        label: existing?.label ?? fullLabel,
        disambiguator: id,
        fullLabel: `${fullLabel} (${id})`,
      });
    }
  }
  return parts;
}

export function deduplicateSwarmAgentLabelMap(
  rawMap: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const byLabel = new Map<string, string[]>();
  for (const [agentId, label] of rawMap) {
    const bucket = byLabel.get(label);
    if (bucket) {
      bucket.push(agentId);
    } else {
      byLabel.set(label, [agentId]);
    }
  }
  let hasCollision = false;
  for (const ids of byLabel.values()) {
    if (ids.length > 1) {
      hasCollision = true;
      break;
    }
  }
  if (!hasCollision) {
    return rawMap;
  }
  const parts = deduplicateSwarmAgentDisplayPartsMap(rawMap);
  const next = new Map<string, string>();
  for (const [agentId, entry] of parts) {
    next.set(agentId, entry.fullLabel);
  }
  return next;
}

export interface SwarmAgentTitleEntry {
  readonly agentId: string;
  readonly title: string;
}

type WithOptionalAgentTitles = {
  readonly agentTitles?: readonly SwarmAgentTitleEntry[];
};

const EMPTY_AGENT_TITLE_MAP: ReadonlyMap<string, string> = new Map();

/**
 * Replaces the cached title lookup map atomically with an authoritative title
 * list from the server (full board reload or authoritative delta). Stale
 * entries absent from `incoming` are cleared; empty/omitted input clears all.
 */
export function replaceSwarmAgentTitles(
  incoming: readonly SwarmAgentTitleEntry[] | null | undefined,
): ReadonlyMap<string, string> {
  if (!incoming || incoming.length === 0) {
    return EMPTY_AGENT_TITLE_MAP;
  }
  const next = new Map<string, string>();
  for (const entry of incoming) {
    const id = entry.agentId?.trim();
    const title = entry.title?.trim();
    if (!id || !title) continue;
    next.set(id, title);
  }
  return next.size > 0 ? next : EMPTY_AGENT_TITLE_MAP;
}

/**
 * Collects every agent ID currently referenced by the committed board or
 * retained event stream so authoritative full-reload pruning never drops titles
 * still needed by loaded historical events.
 */
export function collectReferencedSwarmAgentIds(
  board: WorkspaceSwarmBoardSummary | null | undefined,
  events: readonly SwarmEvent[] = [],
): ReadonlySet<string> {
  const refs = new Set<string>();
  const add = (id: string | null | undefined) => {
    const trimmed = id?.trim();
    if (trimmed) refs.add(trimmed);
  };
  if (board) {
    for (const task of board.tasks) {
      add(task.ownerAgentId);
    }
    for (const claim of board.fileClaims ?? []) {
      add(claim.ownerAgentId);
    }
    for (const msg of board.recentMessages) {
      add(msg.fromAgentId);
      add(msg.toAgentId);
    }
  }
  for (const ev of events) {
    add(ev.actorAgentId);
    add(ev.targetAgentId);
    add(ev.ownerAgentId);
  }
  return refs;
}

/**
 * Reconciles cached `agentTitlesById` against a full reload or incremental delta:
 * - On Run change (`resetAll: true`), clears previous run titles and rebuilds
 *   from `incoming` (excluding any explicitly removed IDs).
 * - On same-Run incremental delta (`authoritative: false`), ONLY deletes
 *   `removedIds` and merges `incoming`, preserving titles for retained older
 *   history pages (and never clearing on server lookup timeouts).
 * - On same-Run full reload with `authoritative: true`, deletes `removedIds`,
 *   merges `incoming`, and prunes stale keys no longer present in `incoming`
 *   AND no longer referenced by any retained board participant or event.
 */
export function reconcileSwarmAgentTitles(params: {
  readonly existing: ReadonlyMap<string, string>;
  readonly incoming?: readonly SwarmAgentTitleEntry[] | null;
  readonly removedIds?: readonly string[] | null;
  readonly authoritative?: boolean;
  readonly resetAll?: boolean;
  readonly referencedAgentIds?: ReadonlySet<string> | null;
}): ReadonlyMap<string, string> {
  const removedSet = new Set<string>();
  if (params.removedIds) {
    for (const rawId of params.removedIds) {
      const trimmed = rawId?.trim();
      if (trimmed) removedSet.add(trimmed);
    }
  }

  if (params.resetAll) {
    if (!params.incoming || params.incoming.length === 0) {
      return EMPTY_AGENT_TITLE_MAP;
    }
    const rebuilt = new Map<string, string>();
    for (const entry of params.incoming) {
      const id = entry.agentId?.trim();
      const title = entry.title?.trim();
      if (!id || !title) continue;
      rebuilt.set(id, title);
    }
    return rebuilt.size > 0 ? rebuilt : EMPTY_AGENT_TITLE_MAP;
  }

  let next: Map<string, string> | null = null;

  for (const removedId of removedSet) {
    if ((next ?? params.existing).has(removedId)) {
      if (!next) {
        next = new Map(params.existing);
      }
      next.delete(removedId);
    }
  }

  const incomingIds = new Set<string>();
  if (params.incoming) {
    for (const entry of params.incoming) {
      const id = entry.agentId?.trim();
      const title = entry.title?.trim();
      if (!id || !title) continue;
      incomingIds.add(id);
      if ((next ?? params.existing).get(id) !== title) {
        if (!next) {
          next = new Map(params.existing);
        }
        next.set(id, title);
      }
    }
  }

  if (params.authoritative === true) {
    const currentView = next ?? params.existing;
    for (const existingId of [...currentView.keys()]) {
      if (incomingIds.has(existingId)) continue;
      if (params.referencedAgentIds?.has(existingId)) continue;
      if (!next) {
        next = new Map(params.existing);
      }
      next.delete(existingId);
    }
  }

  if (!next) {
    return params.existing;
  }
  return next.size > 0 ? next : EMPTY_AGENT_TITLE_MAP;
}

export interface SwarmAgentTitleDeltaEntry {
  readonly incoming?: readonly SwarmAgentTitleEntry[] | null;
  readonly removedIds?: readonly string[] | null;
}

/**
 * Reconciles `agentTitlesById` for a full board reload that may have executed
 * one or more sequential catch-up `getChanges` pages after `getBoardDetail`:
 * 1. Applies the full-load baseline (`baselineIncoming`, `baselineRemovedIds`,
 *    `baselineAuthoritative`, `resetAll`, `referencedAgentIds`).
 * 2. Applies each catch-up page's `incoming` writes and `removedIds` deletions
 *    in exact page order (`authoritative: false`, preserving older history-page
 *    actor titles while ensuring explicit deletions in catch-up pages are never
 *    dropped on same-run reloads).
 */
export function reconcileSwarmFullLoadAgentTitles(params: {
  readonly existing: ReadonlyMap<string, string>;
  readonly baselineIncoming?: readonly SwarmAgentTitleEntry[] | null;
  readonly baselineRemovedIds?: readonly string[] | null;
  readonly baselineAuthoritative?: boolean;
  readonly resetAll?: boolean;
  readonly referencedAgentIds?: ReadonlySet<string> | null;
  readonly catchupDeltas?: readonly SwarmAgentTitleDeltaEntry[] | null;
}): ReadonlyMap<string, string> {
  let current = reconcileSwarmAgentTitles({
    existing: params.existing,
    incoming: params.baselineIncoming,
    removedIds: params.baselineRemovedIds,
    authoritative: params.baselineAuthoritative,
    resetAll: params.resetAll,
    referencedAgentIds: params.referencedAgentIds,
  });
  if (params.catchupDeltas && params.catchupDeltas.length > 0) {
    for (const delta of params.catchupDeltas) {
      current = reconcileSwarmAgentTitles({
        existing: current,
        incoming: delta.incoming,
        removedIds: delta.removedIds,
        authoritative: false,
        resetAll: false,
      });
    }
  }
  return current;
}

/**
 * Incrementally merges incoming `(agentId, title)` entries into an existing
 * immutable lookup map, returning the original reference when nothing changes.
 */
export function mergeSwarmAgentTitles(
  existing: ReadonlyMap<string, string>,
  incoming: readonly SwarmAgentTitleEntry[] | null | undefined,
): ReadonlyMap<string, string> {
  if (!incoming || incoming.length === 0) {
    return existing;
  }
  let next: Map<string, string> | null = null;
  for (const entry of incoming) {
    const id = entry.agentId?.trim();
    const title = entry.title?.trim();
    if (!id || !title) continue;
    if ((next ?? existing).get(id) === title) continue;
    if (!next) {
      next = new Map(existing);
    }
    next.set(id, title);
  }
  return next ?? existing;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Formats a real session title for Swarm UI display.
 *
 * When the title starts with a redundant `[roleId]` prefix (case-insensitive,
 * tolerant of surrounding spaces) and still has a non-empty body after stripping
 * it, formats it cleanly as `${roleId} · ${body}` so the role is never shown
 * twice. Titles without that matching prefix are preserved intact.
 */
export function formatSwarmAgentDisplayTitle(
  title: string,
  roleId?: string | null,
): string {
  const trimmedTitle = title.trim();
  if (!trimmedTitle) {
    return "";
  }
  const trimmedRole = roleId?.trim() || "";
  if (!trimmedRole) {
    return trimmedTitle;
  }
  const prefixRe = new RegExp(
    `^\\[\\s*${escapeRegExp(trimmedRole)}\\s*\\]\\s*`,
    "i",
  );
  if (!prefixRe.test(trimmedTitle)) {
    return trimmedTitle;
  }
  const body = trimmedTitle.replace(prefixRe, "").trim();
  if (!body) {
    return trimmedTitle;
  }
  return `${trimmedRole} · ${body}`;
}

/**
 * Builds the deduplicated `agentId -> display label` map for the full-width
 * Swarm Dashboard from board participants, loaded journal events, and resolved
 * real session titles (from `agentTitlesById` and `board.agentTitles`).
 */
function buildRawSwarmDashboardAgentLabelMap(
  board: WorkspaceSwarmBoardSummary | null | undefined,
  events: readonly SwarmEvent[] = [],
  agentTitlesById?: ReadonlyMap<string, string> | null,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!board) return map;

  const resolvedTitles = new Map<string, string>();
  const boardTitles = (
    board as WorkspaceSwarmBoardSummary & WithOptionalAgentTitles
  ).agentTitles;
  if (boardTitles) {
    for (const entry of boardTitles) {
      const id = entry.agentId?.trim();
      const title = entry.title?.trim();
      if (id && title) {
        resolvedTitles.set(id, title);
      }
    }
  }
  if (agentTitlesById) {
    for (const [rawId, rawTitle] of agentTitlesById) {
      const id = rawId.trim();
      const title = rawTitle.trim();
      if (id && title) {
        resolvedTitles.set(id, title);
      }
    }
  }

  const register = (id: string | null | undefined, role?: string | null) => {
    const trimmedId = id?.trim();
    if (!trimmedId || map.has(trimmedId)) return;
    const trimmedRole = role?.trim();
    const realTitle = resolvedTitles.get(trimmedId);
    if (realTitle) {
      const formatted = formatSwarmAgentDisplayTitle(realTitle, trimmedRole);
      if (formatted) {
        map.set(trimmedId, formatted);
        return;
      }
    }
    map.set(
      trimmedId,
      trimmedRole
        ? `${trimmedRole} · ${formatShortAgentIdTag(trimmedId)}`
        : trimmedId,
    );
  };
  for (const task of board.tasks) {
    register(task.ownerAgentId, task.ownerRoleId ?? task.roleId);
  }
  for (const claim of board.fileClaims ?? []) {
    register(claim.ownerAgentId, claim.ownerRoleId);
  }
  for (const msg of board.recentMessages) {
    register(msg.fromAgentId, msg.fromRoleId);
    register(msg.toAgentId, msg.toRoleId);
  }
  for (const ev of events) {
    register(ev.actorAgentId, ev.actorRoleId);
    register(ev.targetAgentId, ev.targetRoleId);
  }
  for (const id of resolvedTitles.keys()) {
    register(id, null);
  }
  return map;
}

/**
 * Builds structured `{ label, disambiguator, fullLabel }` display entries so
 * components can keep `disambiguator` outside the truncated `<Text>` node and
 * never clip colliding same-title agent tags under narrow widths.
 */
export function buildSwarmDashboardAgentDisplayPartsMap(
  board: WorkspaceSwarmBoardSummary | null | undefined,
  events: readonly SwarmEvent[] = [],
  agentTitlesById?: ReadonlyMap<string, string> | null,
): ReadonlyMap<string, SwarmAgentDisplayParts> {
  const rawMap = buildRawSwarmDashboardAgentLabelMap(
    board,
    events,
    agentTitlesById,
  );
  return deduplicateSwarmAgentDisplayPartsMap(rawMap);
}

/**
 * Builds the deduplicated `agentId -> display label` map for the full-width
 * Swarm Dashboard from board participants, loaded journal events, and resolved
 * real session titles (from `agentTitlesById` and `board.agentTitles`).
 */
export function buildSwarmDashboardAgentLabelMap(
  board: WorkspaceSwarmBoardSummary | null | undefined,
  events: readonly SwarmEvent[] = [],
  agentTitlesById?: ReadonlyMap<string, string> | null,
): ReadonlyMap<string, string> {
  const rawMap = buildRawSwarmDashboardAgentLabelMap(
    board,
    events,
    agentTitlesById,
  );
  return deduplicateSwarmAgentLabelMap(rawMap);
}

function disambiguateDistinctEndpointLabels(params: {
  readonly firstId: string | null;
  readonly secondId: string | null;
  readonly firstLabel: string | null;
  readonly secondLabel: string | null;
}): readonly [string | null, string | null] {
  const { firstId, secondId, firstLabel, secondLabel } = params;
  if (
    !firstId ||
    !secondId ||
    firstId === secondId ||
    !firstLabel ||
    !secondLabel ||
    firstLabel !== secondLabel
  ) {
    return [firstLabel, secondLabel];
  }
  const distinctTags = buildDistinctIdFragments([firstId, secondId]);
  const firstTag = distinctTags.get(firstId) ?? firstId;
  const secondTag = distinctTags.get(secondId) ?? secondId;
  const firstShortSuffix = ` · ${formatShortAgentIdTag(firstId)}`;
  const secondShortSuffix = ` · ${formatShortAgentIdTag(secondId)}`;
  if (
    firstLabel.endsWith(firstShortSuffix) &&
    secondLabel.endsWith(secondShortSuffix)
  ) {
    const firstBase = firstLabel.slice(0, -firstShortSuffix.length);
    const secondBase = secondLabel.slice(0, -secondShortSuffix.length);
    const candA = `${firstBase} · ${firstTag}`;
    const candB = `${secondBase} · ${secondTag}`;
    if (candA !== candB) {
      return [candA, candB];
    }
  }
  return [`${firstLabel} (${firstTag})`, `${secondLabel} (${secondTag})`];
}

function resolveDirectedParticipantLabel(params: {
  readonly agentId?: string | null;
  readonly roleId?: string | null;
  readonly agentLabelById?: ReadonlyMap<string, string>;
  readonly disambiguateWithAgentId?: boolean;
}): string | null {
  const agentId = params.agentId?.trim() || null;
  const roleId = params.roleId?.trim() || null;
  if (agentId) {
    const mapped = params.agentLabelById?.get(agentId)?.trim() || null;
    if (mapped) {
      return mapped;
    }
    if (roleId) {
      return params.disambiguateWithAgentId ? `${roleId} (${agentId})` : roleId;
    }
    return agentId;
  }
  return roleId;
}

export interface SwarmEventActorDisplay {
  readonly label: string | null;
  readonly disambiguator: string | null;
}

/**
 * Resolves the display label and non-shrinking short-ID disambiguator for a
 * non-`peer_wake` activity event:
 * 1. Prioritizes `actorAgentId` via `agentDisplayPartsById` / `agentLabelById`
 *    so two same-role, same-title members always keep their real title and
 *    distinct short-ID tag even when `actorRoleId` is present.
 * 2. Falls back to `actorRoleId` only when `actorAgentId` is absent.
 * 3. Finally falls back to `ownerAgentId` (also through display maps).
 */
export function resolveSwarmEventActorDisplay(
  event: Pick<SwarmEvent, "actorAgentId" | "actorRoleId" | "ownerAgentId">,
  agentDisplayPartsById?: ReadonlyMap<string, SwarmAgentDisplayParts>,
  agentLabelById?: ReadonlyMap<string, string>,
): SwarmEventActorDisplay {
  const actorAgentId = event.actorAgentId?.trim() || null;
  const actorRoleId = event.actorRoleId?.trim() || null;
  if (actorAgentId) {
    const parts = agentDisplayPartsById?.get(actorAgentId);
    if (parts) {
      return { label: parts.label, disambiguator: parts.disambiguator };
    }
    const mapped = agentLabelById?.get(actorAgentId)?.trim() || null;
    if (mapped) {
      return { label: mapped, disambiguator: null };
    }
    if (actorRoleId) {
      return {
        label: actorRoleId,
        disambiguator: formatShortAgentIdTag(actorAgentId),
      };
    }
    return { label: actorAgentId, disambiguator: null };
  }
  if (actorRoleId) {
    return { label: actorRoleId, disambiguator: null };
  }
  const ownerAgentId = event.ownerAgentId?.trim() || null;
  if (ownerAgentId) {
    const ownerParts = agentDisplayPartsById?.get(ownerAgentId);
    if (ownerParts) {
      return {
        label: ownerParts.label,
        disambiguator: ownerParts.disambiguator,
      };
    }
    const mappedOwner = agentLabelById?.get(ownerAgentId)?.trim() || null;
    return {
      label: mappedOwner ?? ownerAgentId,
      disambiguator: null,
    };
  }
  return { label: null, disambiguator: null };
}

export function buildPeerWakeDisplayModel(
  event: SwarmEvent,
  agentLabelById?: ReadonlyMap<string, string>,
): PeerWakeDisplayModel | null {
  if (event.kind !== "peer_wake") {
    return null;
  }
  const actorAgentId = event.actorAgentId?.trim() || null;
  const targetAgentId = event.targetAgentId?.trim() || null;
  const actorRoleId = event.actorRoleId?.trim() || null;
  const targetRoleId = event.targetRoleId?.trim() || null;
  const sameRoleDistinctAgents = Boolean(
    actorRoleId &&
      targetRoleId &&
      actorRoleId === targetRoleId &&
      actorAgentId &&
      targetAgentId &&
      actorAgentId !== targetAgentId,
  );
  const rawSourceLabel = resolveDirectedParticipantLabel({
    agentId: actorAgentId,
    roleId: actorRoleId,
    agentLabelById,
    disambiguateWithAgentId: sameRoleDistinctAgents,
  });
  const rawTargetLabel = resolveDirectedParticipantLabel({
    agentId: targetAgentId,
    roleId: targetRoleId,
    agentLabelById,
    disambiguateWithAgentId: sameRoleDistinctAgents,
  });
  const [sourceLabel, targetLabel] = disambiguateDistinctEndpointLabels({
    firstId: actorAgentId,
    secondId: targetAgentId,
    firstLabel: rawSourceLabel,
    secondLabel: rawTargetLabel,
  });
  const fromSeq = typeof event.fromSeq === "number" ? event.fromSeq : null;
  const throughSeq =
    typeof event.throughSeq === "number" ? event.throughSeq : null;
  const count =
    typeof event.count === "number" && event.count > 0 ? event.count : null;
  return {
    sourceLabel,
    targetLabel,
    wakeReason: event.wakeReason ?? null,
    deliveryStatus: event.deliveryStatus ?? null,
    count,
    fromSeq,
    throughSeq,
    hasSeqRange:
      fromSeq !== null && throughSeq !== null && throughSeq >= fromSeq,
    summary: event.summary ?? null,
  };
}

export interface SwarmCollaborationMessageRoute {
  readonly fromLabel: string;
  readonly toDirectLabel: string | null;
  readonly directedTaskId: string | null;
  readonly sourceTaskId: string | null;
  readonly isBroadcast: boolean;
  readonly isBlocker: boolean;
}

export function formatSwarmCollaborationMessageRoute(
  msg: WorkspaceSwarmMessageSummary,
  agentLabelById?: ReadonlyMap<string, string>,
): SwarmCollaborationMessageRoute {
  const fromAgentId = msg.fromAgentId?.trim() || null;
  const toAgentId = msg.toAgentId?.trim() || null;
  const fromRoleId = msg.fromRoleId?.trim() || null;
  const toRoleId = msg.toRoleId?.trim() || null;
  const sameRoleDistinctAgents = Boolean(
    fromRoleId &&
      toRoleId &&
      fromRoleId === toRoleId &&
      fromAgentId &&
      toAgentId &&
      fromAgentId !== toAgentId,
  );
  const rawFromLabel =
    resolveDirectedParticipantLabel({
      agentId: fromAgentId,
      roleId: fromRoleId,
      agentLabelById,
      disambiguateWithAgentId: sameRoleDistinctAgents,
    }) ??
    msg.fromRoleId ??
    msg.fromAgentId;
  const rawToDirectLabel = resolveDirectedParticipantLabel({
    agentId: toAgentId,
    roleId: toRoleId,
    agentLabelById,
    disambiguateWithAgentId: sameRoleDistinctAgents,
  });
  const [resolvedFromLabel, toDirectLabel] = disambiguateDistinctEndpointLabels(
    {
      firstId: fromAgentId,
      secondId: toAgentId,
      firstLabel: rawFromLabel,
      secondLabel: rawToDirectLabel,
    },
  );
  const fromLabel = resolvedFromLabel ?? rawFromLabel;
  const directedTaskId = msg.toTaskId?.trim() || null;
  const sourceTaskId = msg.taskId?.trim() || null;
  return {
    fromLabel,
    toDirectLabel,
    directedTaskId,
    sourceTaskId,
    isBroadcast: toDirectLabel === null && directedTaskId === null,
    isBlocker: msg.kind === "blocker",
  };
}

export function formatSwarmMessageRouteText(
  route: SwarmCollaborationMessageRoute,
  labels: {
    readonly toTaskTarget: (taskId: string) => string;
    readonly broadcast: string;
  },
): string {
  const target = route.toDirectLabel
    ? route.toDirectLabel
    : route.directedTaskId
      ? labels.toTaskTarget(route.directedTaskId)
      : labels.broadcast;
  return `${route.fromLabel} → ${target}`;
}
