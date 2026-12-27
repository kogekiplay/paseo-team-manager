import {
  useRpc,
  useSubscription,
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import {
  getSwarmBoardDetailRpc,
  swarmUpdatesSubscription,
  type SwarmRoleKind,
  type SwarmUpdatesEvent,
  type WorkspaceSwarmBoardSummary,
  type WorkspaceSwarmMessageSummary,
  type WorkspaceSwarmTaskSummary,
  type WorkspaceTeamAgent,
} from "../shared/contracts.ts";
import type { SwarmMaxDepth } from "../shared/swarm-mode.ts";
import type {
  SwarmBottleneckReason,
  SwarmWarningKind,
} from "../shared/swarm-watchdog.ts";
import { messages } from "./messages.ts";
import {
  getSwarmBadgePalette,
  getWorktreeBadgePalette,
} from "./model-spec-pills.tsx";
import {
  buildSwarmHierarchyTree,
  deriveSwarmWatchdogBanner,
  SWARM_PANEL_SUBTABS,
  type SwarmAuthoritativeCapacityView,
  type SwarmHierarchyNode,
  type SwarmHierarchyTree,
  type SwarmPanelSubtab,
} from "./settings-layout-model.ts";
import {
  SwarmTaskDependencyBadges,
  SwarmTaskMetaBadges,
  SwarmTaskOwnerLink,
} from "./swarm-task-links.tsx";
import {
  clearTaskHighlightIfMatching,
  INITIAL_TASK_HIGHLIGHT_STATE,
  resolveTaskJumpTarget,
  SWARM_TASK_HIGHLIGHT_DURATION_MS,
  triggerTaskHighlight,
  type SwarmWorkspaceLayoutLike,
  type TaskHighlightState,
} from "./swarm-task-model.ts";
import { resolvePanelTaskScrollOffset } from "./swarm-dashboard-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

// --- Pure Swarm Panel Helpers (zero React/RN runtime dependencies) ---

type Str = string;
type Bool = boolean;
type NullableStr = Str | null;

export const SWARM_UPDATE_DEBOUNCE_MS = 350;
export const MAX_SWARM_FEED_DISPLAY = 50;

export interface SwarmUpdateEventCursor {
  readonly rootCommanderId: NullableStr;
  readonly runId: NullableStr;
  readonly generation: number;
  readonly revision: number;
  readonly updatedAtMs: number;
  readonly reason: SwarmUpdatesEvent["reason"];
  readonly seenSignatures?: readonly Str[];
}

function stableSerializeSwarmValue(value: unknown): Str {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerializeSwarmValue(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<Str, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerializeSwarmValue(v)}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function buildSwarmUpdateEventSignature(
  event: SwarmUpdatesEvent,
): Str {
  return stableSerializeSwarmValue(event);
}

export function shouldRefreshFromSwarmUpdateEvent(params: {
  readonly event: SwarmUpdatesEvent;
  readonly expectedRootCommanderId?: NullableStr;
  readonly lastCursor: SwarmUpdateEventCursor | null;
}): {
  readonly shouldRefresh: Bool;
  readonly nextCursor: SwarmUpdateEventCursor | null;
} {
  // Wave 6A: initial `sync` handshake with `rootCommanderId: null` (when no
  // active Root exists in the workspace) must never crash or pollute state.
  if (params.event.rootCommanderId === null) {
    return { shouldRefresh: false, nextCursor: params.lastCursor };
  }
  const incomingRoot = params.event.rootCommanderId.trim() || null;
  if (incomingRoot === null) {
    return { shouldRefresh: false, nextCursor: params.lastCursor };
  }
  const expectedRoot = params.expectedRootCommanderId?.trim() || null;
  if (expectedRoot !== null && incomingRoot !== expectedRoot) {
    return { shouldRefresh: false, nextCursor: params.lastCursor };
  }
  const signature = buildSwarmUpdateEventSignature(params.event);
  const candidateBase = {
    rootCommanderId: incomingRoot,
    runId: params.event.runId,
    generation: params.event.generation,
    revision: params.event.revision,
    updatedAtMs: params.event.updatedAtMs,
    reason: params.event.reason,
  };
  const freshCursor: SwarmUpdateEventCursor = {
    ...candidateBase,
    seenSignatures: [signature],
  };
  const prev = params.lastCursor;
  if (!prev || prev.rootCommanderId !== candidateBase.rootCommanderId) {
    return { shouldRefresh: true, nextCursor: freshCursor };
  }
  // Strictly monotonic generation per rootCommanderId: reject late events from older generations.
  if (candidateBase.generation < prev.generation) {
    return { shouldRefresh: false, nextCursor: prev };
  }
  if (candidateBase.generation > prev.generation) {
    return { shouldRefresh: true, nextCursor: freshCursor };
  }
  // Same generation: strictly monotonic revision (reject lower revision even if updatedAtMs is larger).
  if (candidateBase.revision < prev.revision) {
    return { shouldRefresh: false, nextCursor: prev };
  }
  if (candidateBase.revision > prev.revision) {
    return { shouldRefresh: true, nextCursor: freshCursor };
  }
  // Same generation & same revision: reject older timestamps; reset seenSignatures when timestamp advances.
  if (candidateBase.updatedAtMs < prev.updatedAtMs) {
    return { shouldRefresh: false, nextCursor: prev };
  }
  if (candidateBase.updatedAtMs > prev.updatedAtMs) {
    return { shouldRefresh: true, nextCursor: freshCursor };
  }
  // Same (generation, revision, updatedAtMs): deduplicate by full payload signature set.
  const prevSeen = new Set<Str>(prev.seenSignatures ?? []);
  if (prevSeen.size === 0) {
    // Backwards-compatibility if a caller passed a hand-crafted cursor without seenSignatures.
    if (
      prev.runId === candidateBase.runId &&
      prev.reason === candidateBase.reason
    ) {
      return { shouldRefresh: false, nextCursor: prev };
    }
    return {
      shouldRefresh: true,
      nextCursor: {
        ...candidateBase,
        seenSignatures: [signature],
      },
    };
  }
  if (prevSeen.has(signature)) {
    return { shouldRefresh: false, nextCursor: prev };
  }
  prevSeen.add(signature);
  return {
    shouldRefresh: true,
    nextCursor: {
      ...candidateBase,
      seenSignatures: [...prevSeen],
    },
  };
}

export interface SwarmUpdateCoalescer {
  push(
    event: SwarmUpdatesEvent,
    expectedRootCommanderId?: NullableStr,
    expectedGeneration?: number,
  ): Bool;
  resetScope(): number;
  getGeneration(): number;
  isDisposed(): Bool;
  dispose(): void;
  hasPending(): Bool;
}

export function createSwarmUpdateCoalescer(options: {
  readonly debounceMs?: number;
  readonly onTrigger: (generation: number) => void;
  readonly setTimer?: (
    fn: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}): SwarmUpdateCoalescer {
  const debounceMs = Math.max(
    0,
    Math.trunc(options.debounceMs ?? SWARM_UPDATE_DEBOUNCE_MS),
  );
  const scheduleTimer =
    options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));

  let disposed = false;
  let scopeGeneration = 0;
  const cursorsByRoot = new Map<Str, SwarmUpdateEventCursor>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingTimer = () => {
    if (timer !== null) {
      cancelTimer(timer);
      timer = null;
    }
  };

  return {
    push(event, expectedRootCommanderId, expectedGeneration) {
      if (disposed) return false;
      if (
        expectedGeneration !== undefined &&
        expectedGeneration !== scopeGeneration
      ) {
        return false;
      }
      if (event.rootCommanderId === null) {
        return false;
      }
      const incomingRoot = event.rootCommanderId.trim() || null;
      if (incomingRoot === null) {
        return false;
      }
      const prevCursor = cursorsByRoot.get(incomingRoot) ?? null;
      const decision = shouldRefreshFromSwarmUpdateEvent({
        event,
        expectedRootCommanderId,
        lastCursor: prevCursor,
      });
      if (!decision.shouldRefresh) {
        return false;
      }
      if (decision.nextCursor) {
        cursorsByRoot.set(incomingRoot, decision.nextCursor);
      }
      if (timer === null) {
        const scheduledGeneration = scopeGeneration;
        timer = scheduleTimer(() => {
          timer = null;
          if (!disposed && scheduledGeneration === scopeGeneration) {
            options.onTrigger(scheduledGeneration);
          }
        }, debounceMs);
      }
      return true;
    },
    resetScope() {
      scopeGeneration += 1;
      clearPendingTimer();
      cursorsByRoot.clear();
      return scopeGeneration;
    },
    getGeneration() {
      return scopeGeneration;
    },
    isDisposed() {
      return disposed;
    },
    dispose() {
      disposed = true;
      scopeGeneration += 1;
      clearPendingTimer();
      cursorsByRoot.clear();
    },
    hasPending() {
      return timer !== null;
    },
  };
}

export interface SwarmUpdateCoalescerLifecycle {
  setup(): number;
  cleanup(): void;
  push(
    event: SwarmUpdatesEvent,
    expectedRootCommanderId?: NullableStr,
  ): Bool;
  isActive(): Bool;
  hasPending(): Bool;
  getEpoch(): number;
}

/**
 * Symmetric Effect lifecycle host for SwarmUpdateCoalescer so React Strict Mode
 * `setup -> cleanup -> setup` always cleans old timers and creates a fresh live instance.
 */
export function createSwarmUpdateCoalescerLifecycle(options: {
  readonly debounceMs?: number;
  readonly onTrigger: (epoch: number) => void;
  readonly setTimer?: (
    fn: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}): SwarmUpdateCoalescerLifecycle {
  let epoch = 0;
  let activeCoalescer: SwarmUpdateCoalescer | null = null;

  return {
    setup() {
      if (activeCoalescer) {
        activeCoalescer.dispose();
        activeCoalescer = null;
      }
      epoch += 1;
      const myEpoch = epoch;
      activeCoalescer = createSwarmUpdateCoalescer({
        debounceMs: options.debounceMs,
        setTimer: options.setTimer,
        clearTimer: options.clearTimer,
        onTrigger: () => {
          if (myEpoch === epoch && activeCoalescer && !activeCoalescer.isDisposed()) {
            options.onTrigger(myEpoch);
          }
        },
      });
      return myEpoch;
    },
    cleanup() {
      epoch += 1;
      if (activeCoalescer) {
        activeCoalescer.dispose();
        activeCoalescer = null;
      }
    },
    push(event, expectedRootCommanderId) {
      if (!activeCoalescer || activeCoalescer.isDisposed()) {
        return false;
      }
      return activeCoalescer.push(
        event,
        expectedRootCommanderId,
        activeCoalescer.getGeneration(),
      );
    },
    isActive() {
      return Boolean(activeCoalescer && !activeCoalescer.isDisposed());
    },
    hasPending() {
      return Boolean(activeCoalescer?.hasPending());
    },
    getEpoch() {
      return epoch;
    },
  };
}

export const SWARM_BOARD_DETAIL_ERROR_FALLBACK = "__SWARM_BOARD_DETAIL_FAILED__";

export type SwarmBoardDetailErrorCode =
  | "swarm-board-unavailable"
  | "swarm-board-load-failed";

export function normalizeSwarmBoardDetailErrorCode(
  rawError: unknown,
): SwarmBoardDetailErrorCode {
  if (typeof rawError === "string") {
    const normalized = rawError.trim().toLowerCase();
    if (normalized === "swarm-board-unavailable") {
      return "swarm-board-unavailable";
    }
  }
  return "swarm-board-load-failed";
}

export function resolveSwarmBoardDetailErrorKey(
  code: SwarmBoardDetailErrorCode | NullableStr,
): "panel.swarm.detailUnavailableError" | "panel.swarm.detailLoadFailed" {
  return normalizeSwarmBoardDetailErrorCode(code) === "swarm-board-unavailable"
    ? "panel.swarm.detailUnavailableError"
    : "panel.swarm.detailLoadFailed";
}

export interface SwarmBoardDetailState {
  readonly scopeKey: Str;
  readonly loading: Bool;
  readonly board: WorkspaceSwarmBoardSummary | null;
  readonly error: SwarmBoardDetailErrorCode | null;
}

export interface SwarmBoardDetailLoader {
  syncScope(scopeKey: Str): Bool;
  clearCache(): void;
  setMounted(mounted: Bool): void;
  getGeneration(): number;
  load(
    scopeKey: Str,
    fetcher: () => Promise<{
      readonly found: Bool;
      readonly board: WorkspaceSwarmBoardSummary | null;
      readonly ok?: Bool;
      readonly error?: NullableStr;
    }>,
  ): Promise<Bool>;
  getState(): SwarmBoardDetailState;
}

export function createSwarmBoardDetailLoader(
  initialScopeKey: Str,
  onChange?: (state: SwarmBoardDetailState) => void,
): SwarmBoardDetailLoader {
  let mounted = true;
  let generation = 0;
  let state: SwarmBoardDetailState = {
    scopeKey: initialScopeKey,
    loading: false,
    board: null,
    error: null,
  };

  const emit = (next: SwarmBoardDetailState) => {
    state = next;
    if (mounted) {
      onChange?.(next);
    }
  };

  return {
    syncScope(nextScopeKey) {
      if (state.scopeKey === nextScopeKey) return false;
      generation += 1;
      emit({
        scopeKey: nextScopeKey,
        loading: false,
        board: null,
        error: null,
      });
      return true;
    },
    clearCache() {
      generation += 1;
      if (state.board !== null || state.error !== null || state.loading) {
        emit({
          scopeKey: state.scopeKey,
          loading: false,
          board: null,
          error: null,
        });
      }
    },
    setMounted(nextMounted) {
      mounted = nextMounted;
      if (!nextMounted) {
        generation += 1;
      }
    },
    getGeneration() {
      return generation;
    },
    async load(scopeKey, fetcher) {
      // Strictly reject requests for any scope other than the currently active scope.
      if (!mounted || state.scopeKey !== scopeKey) {
        return false;
      }
      const reqGen = ++generation;
      emit({
        scopeKey,
        loading: true,
        board: state.board,
        error: null,
      });
      try {
        const result = await fetcher();
        if (!mounted || reqGen !== generation || state.scopeKey !== scopeKey) {
          return false;
        }
        const hasRawError =
          typeof result.error === "string" && result.error.trim().length > 0;
        if (result.ok === false || hasRawError) {
          emit({
            scopeKey,
            loading: false,
            board: result.found && result.board ? result.board : state.board,
            error: normalizeSwarmBoardDetailErrorCode(result.error),
          });
          return false;
        }
        emit({
          scopeKey,
          loading: false,
          board: result.found ? result.board : null,
          error: null,
        });
        return true;
      } catch {
        if (!mounted || reqGen !== generation || state.scopeKey !== scopeKey) {
          return false;
        }
        emit({
          scopeKey,
          loading: false,
          board: state.board,
          error: "swarm-board-load-failed",
        });
        return false;
      }
    },
    getState() {
      return state;
    },
  };
}

export function selectFresherSwarmBoard(
  parentBoard: WorkspaceSwarmBoardSummary | null | undefined,
  detailBoard: WorkspaceSwarmBoardSummary | null | undefined,
): WorkspaceSwarmBoardSummary | null {
  if (!parentBoard) return detailBoard ?? null;
  if (!detailBoard) return parentBoard;
  if (detailBoard.generation !== parentBoard.generation) {
    return detailBoard.generation > parentBoard.generation
      ? detailBoard
      : parentBoard;
  }
  if (detailBoard.runId !== parentBoard.runId) {
    return parentBoard;
  }
  if (detailBoard.revision !== parentBoard.revision) {
    return detailBoard.revision > parentBoard.revision
      ? detailBoard
      : parentBoard;
  }
  const parentTs = parentBoard.snapshotUpdatedAtMs ?? 0;
  const detailTs = detailBoard.snapshotUpdatedAtMs ?? 0;
  return detailTs > parentTs ? detailBoard : parentBoard;
}

export function shouldClearSwarmDetailCache(params: {
  readonly prevParentBoard: WorkspaceSwarmBoardSummary | null | undefined;
  readonly nextParentBoard: WorkspaceSwarmBoardSummary | null | undefined;
  readonly detailBoard: WorkspaceSwarmBoardSummary | null | undefined;
  readonly prevScopeKey?: NullableStr;
  readonly nextScopeKey?: NullableStr;
}): Bool {
  if (
    params.prevScopeKey !== undefined &&
    params.nextScopeKey !== undefined &&
    params.prevScopeKey !== params.nextScopeKey
  ) {
    return true;
  }
  // External workspace snapshot explicitly transitioned from a board to no board:
  // ALWAYS invalidate even if detailBoard is still null so an in-flight first detail fetch cannot resurrect it.
  if (params.prevParentBoard != null && params.nextParentBoard == null) {
    return true;
  }
  const detail = params.detailBoard;
  const next = params.nextParentBoard;
  // When detailBoard is still null, any run/generation switch on parentBoard MUST invalidate
  // in-flight first detail fetches for the previous run.
  if (!detail) {
    if (
      params.prevParentBoard != null &&
      next != null &&
      (next.runId !== params.prevParentBoard.runId ||
        next.generation !== params.prevParentBoard.generation)
    ) {
      return true;
    }
    return false;
  }
  if (!next) {
    return false;
  }
  // Compare incoming parent generation against accepted detail generation FIRST:
  // a delayed older workspace snapshot (e.g. A(gen 1) -> B(gen 2) while detail holds C(gen 3))
  // MUST NEVER clear the newer-generation detailBoard.
  if (next.generation > detail.generation) {
    return true;
  }
  if (next.generation < detail.generation) {
    return false;
  }
  if (next.runId !== detail.runId) {
    return true;
  }
  // Same run: ONLY clear when external snapshot is strictly newer than accepted detail.
  if (next.revision > detail.revision) {
    return true;
  }
  if (next.revision < detail.revision) {
    return false;
  }
  return (next.snapshotUpdatedAtMs ?? 0) > (detail.snapshotUpdatedAtMs ?? 0);
}

export interface ClearedSwarmRunMarker {
  readonly scopeKey: Str;
  readonly runId: Str;
  readonly generation: number;
}

export function shouldAcceptSwarmDetailBoardUpdate(params: {
  readonly expectedScopeKey: Str;
  readonly incomingScopeKey: Str;
  readonly incomingBoard: WorkspaceSwarmBoardSummary | null;
  readonly currentParentBoard: WorkspaceSwarmBoardSummary | null | undefined;
  readonly clearedRunMarker?: ClearedSwarmRunMarker | null;
}): Bool {
  if (params.incomingScopeKey !== params.expectedScopeKey) {
    return false;
  }
  const incoming = params.incomingBoard;
  if (!incoming) {
    return true;
  }
  const parent = params.currentParentBoard;
  if (parent) {
    if (incoming.generation < parent.generation) {
      return false;
    }
    if (
      incoming.generation === parent.generation &&
      incoming.runId !== parent.runId
    ) {
      return false;
    }
    return true;
  }
  const cleared = params.clearedRunMarker;
  if (cleared && cleared.scopeKey === params.expectedScopeKey) {
    if (
      incoming.generation < cleared.generation ||
      (incoming.generation === cleared.generation &&
        incoming.runId === cleared.runId)
    ) {
      return false;
    }
  }
  return true;
}

export function shouldTriggerSwarmDetailLoadOnExpand(params: {
  readonly nextExpanded: Bool;
  readonly hasParentBoard: Bool;
  readonly expectedScopeKey: Str;
  readonly loaderState: Pick<
    SwarmBoardDetailState,
    "scopeKey" | "board" | "loading"
  >;
}): Bool {
  if (!params.nextExpanded || params.hasParentBoard) {
    return false;
  }
  return (
    params.loaderState.scopeKey === params.expectedScopeKey &&
    params.loaderState.board === null &&
    !params.loaderState.loading
  );
}

export function resolveScopedEffectiveSwarmBoard(params: {
  readonly expectedScopeKey: Str;
  readonly detailScopeKey: Str;
  readonly parentBoard: WorkspaceSwarmBoardSummary | null | undefined;
  readonly detailBoard: WorkspaceSwarmBoardSummary | null | undefined;
  readonly parentCleared?: Bool;
  readonly clearedRunMarker?: ClearedSwarmRunMarker | null;
}): WorkspaceSwarmBoardSummary | null {
  const validDetail =
    params.parentCleared !== true &&
    params.detailScopeKey === params.expectedScopeKey &&
    params.detailBoard != null &&
    shouldAcceptSwarmDetailBoardUpdate({
      expectedScopeKey: params.expectedScopeKey,
      incomingScopeKey: params.detailScopeKey,
      incomingBoard: params.detailBoard,
      currentParentBoard: params.parentBoard,
      clearedRunMarker: params.clearedRunMarker,
    })
      ? params.detailBoard
      : null;
  return selectFresherSwarmBoard(params.parentBoard, validDetail);
}

export interface FlatSwarmHierarchyRow {
  readonly node: SwarmHierarchyNode;
  readonly indentLevel: 0 | 1 | 2;
  readonly section: "tree" | "orphan" | "overflow";
}

export function flattenSwarmHierarchyTree(
  tree: SwarmHierarchyTree,
): FlatSwarmHierarchyRow[] {
  const rows: FlatSwarmHierarchyRow[] = [];
  if (tree.root) {
    rows.push({ node: tree.root, indentLevel: 0, section: "tree" });
  }
  for (const direct of tree.directNodes) {
    rows.push({
      node: direct,
      indentLevel: tree.root ? 1 : 0,
      section: "tree",
    });
    for (const helper of direct.children) {
      rows.push({
        node: helper,
        indentLevel: tree.root ? 2 : 1,
        section: "tree",
      });
    }
  }
  for (const orphan of tree.orphanNodes) {
    rows.push({ node: orphan, indentLevel: 0, section: "orphan" });
  }
  for (const overflow of tree.overflowNodes) {
    rows.push({ node: overflow, indentLevel: 2, section: "overflow" });
  }
  return rows;
}

export interface FlatSwarmTaskRow {
  readonly task: WorkspaceSwarmTaskSummary;
  readonly indentLevel: 0 | 1;
}

const TASK_DISPLAY_PRIORITY: Readonly<
  Record<WorkspaceSwarmTaskSummary["status"], number>
> = {
  in_progress: 0,
  claimed: 1,
  blocked: 2,
  pending: 3,
  failed: 4,
  done: 5,
};

function compareSwarmTasks(
  a: WorkspaceSwarmTaskSummary,
  b: WorkspaceSwarmTaskSummary,
): number {
  const statusDiff =
    (TASK_DISPLAY_PRIORITY[a.status] ?? 9) -
    (TASK_DISPLAY_PRIORITY[b.status] ?? 9);
  if (statusDiff !== 0) return statusDiff;
  const updatedDiff = b.updatedAtMs - a.updatedAtMs;
  if (updatedDiff !== 0) return updatedDiff;
  return a.taskId.localeCompare(b.taskId);
}

export function orderSwarmTasksForDisplay(
  tasks: readonly WorkspaceSwarmTaskSummary[],
): FlatSwarmTaskRow[] {
  const byId = new Map<Str, WorkspaceSwarmTaskSummary>();
  for (const task of tasks) {
    byId.set(task.taskId, task);
  }
  const childrenByParent = new Map<Str, WorkspaceSwarmTaskSummary[]>();
  const topLevel: WorkspaceSwarmTaskSummary[] = [];

  for (const task of tasks) {
    const parentId = task.parentTaskId?.trim() || null;
    if (parentId && parentId !== task.taskId && byId.has(parentId)) {
      const bucket = childrenByParent.get(parentId) ?? [];
      bucket.push(task);
      childrenByParent.set(parentId, bucket);
    } else {
      topLevel.push(task);
    }
  }

  topLevel.sort(compareSwarmTasks);
  const visited = new Set<Str>();
  const rows: FlatSwarmTaskRow[] = [];

  const appendSubtree = (task: WorkspaceSwarmTaskSummary, indent: 0 | 1) => {
    if (visited.has(task.taskId)) return;
    visited.add(task.taskId);
    rows.push({ task, indentLevel: indent });
    const children = childrenByParent.get(task.taskId);
    if (!children || children.length === 0) return;
    const sorted = [...children].sort(compareSwarmTasks);
    for (const child of sorted) {
      appendSubtree(child, 1);
    }
  };

  for (const rootTask of topLevel) {
    appendSubtree(rootTask, 0);
  }
  // Safely include any remaining tasks that formed a parentTaskId cycle.
  const remaining = tasks
    .filter((task) => !visited.has(task.taskId))
    .sort(compareSwarmTasks);
  for (const task of remaining) {
    appendSubtree(task, 0);
  }
  return rows;
}

export type SwarmIntegrationDisplayStatus =
  | "none"
  | "unmerged"
  | "pending_review"
  | "accepted"
  | "merged";

export function formatSwarmIntegrationDisplayStatus(
  status: WorkspaceSwarmTaskSummary["integrationStatus"],
  isolation: WorkspaceSwarmTaskSummary["isolation"],
): SwarmIntegrationDisplayStatus {
  if (status === "merged") return "merged";
  if (status === "pending_review") return "pending_review";
  if (status === "accepted") return "accepted";
  return isolation === "worktree" ? "unmerged" : "none";
}

export function orderSwarmFeedMessages(
  recentMessages: readonly WorkspaceSwarmMessageSummary[],
): WorkspaceSwarmMessageSummary[] {
  return [...recentMessages]
    .sort((a, b) => {
      const timeDiff = b.createdAtMs - a.createdAtMs;
      if (timeDiff !== 0) return timeDiff;
      return b.messageId.localeCompare(a.messageId);
    })
    .slice(0, MAX_SWARM_FEED_DISPLAY);
}

export function formatSwarmMessageTime(createdAtMs: number): Str {
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) return "";
  const date = new Date(createdAtMs);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// --- End Pure Swarm Panel Helpers ---

export interface SwarmLiveUpdatesBridgeProps {
  readonly workspaceId: Str;
  readonly rootCommanderId?: NullableStr;
  readonly onEvent: (event: SwarmUpdatesEvent) => void;
}

/**
 * Mount ONLY when shouldSubscribeSwarmUpdates(...) === true so that turning off
 * Team/Swarm mode or hiding the panel guarantees zero active host subscriptions.
 */
export function SwarmLiveUpdatesBridge({
  workspaceId,
  rootCommanderId,
  onEvent,
}: SwarmLiveUpdatesBridgeProps) {
  const normalizedRoot = rootCommanderId?.trim() || undefined;
  const subscriptionInput = useMemo(
    () => ({
      workspaceId,
      ...(normalizedRoot ? { rootCommanderId: normalizedRoot } : {}),
    }),
    [workspaceId, normalizedRoot],
  );
  useSubscription(swarmUpdatesSubscription, subscriptionInput, onEvent);
  return null;
}

const ROLE_KIND_LABEL_KEYS: Readonly<
  Record<
    SwarmRoleKind,
    | "panel.swarm.roleKinds.commander"
    | "panel.swarm.roleKinds.lead"
    | "panel.swarm.roleKinds.worker"
    | "panel.swarm.roleKinds.helper"
  >
> = {
  commander: "panel.swarm.roleKinds.commander",
  lead: "panel.swarm.roleKinds.lead",
  worker: "panel.swarm.roleKinds.worker",
  helper: "panel.swarm.roleKinds.helper",
};

const TASK_STATUS_LABEL_KEYS: Readonly<
  Record<
    WorkspaceSwarmTaskSummary["status"],
    | "panel.swarm.taskStatuses.pending"
    | "panel.swarm.taskStatuses.claimed"
    | "panel.swarm.taskStatuses.in_progress"
    | "panel.swarm.taskStatuses.blocked"
    | "panel.swarm.taskStatuses.done"
    | "panel.swarm.taskStatuses.failed"
  >
> = {
  pending: "panel.swarm.taskStatuses.pending",
  claimed: "panel.swarm.taskStatuses.claimed",
  in_progress: "panel.swarm.taskStatuses.in_progress",
  blocked: "panel.swarm.taskStatuses.blocked",
  done: "panel.swarm.taskStatuses.done",
  failed: "panel.swarm.taskStatuses.failed",
};

const INTEGRATION_STATUS_LABEL_KEYS: Readonly<
  Record<
    SwarmIntegrationDisplayStatus,
    | "panel.swarm.integrationStatuses.none"
    | "panel.swarm.integrationStatuses.unmerged"
    | "panel.swarm.integrationStatuses.pending_review"
    | "panel.swarm.integrationStatuses.accepted"
    | "panel.swarm.integrationStatuses.merged"
  >
> = {
  none: "panel.swarm.integrationStatuses.none",
  unmerged: "panel.swarm.integrationStatuses.unmerged",
  pending_review: "panel.swarm.integrationStatuses.pending_review",
  accepted: "panel.swarm.integrationStatuses.accepted",
  merged: "panel.swarm.integrationStatuses.merged",
};

const MESSAGE_KIND_LABEL_KEYS: Readonly<
  Record<
    WorkspaceSwarmMessageSummary["kind"],
    | "panel.swarm.messageKinds.finding"
    | "panel.swarm.messageKinds.contract"
    | "panel.swarm.messageKinds.mention"
    | "panel.swarm.messageKinds.evidence"
  >
> = {
  finding: "panel.swarm.messageKinds.finding",
  contract: "panel.swarm.messageKinds.contract",
  mention: "panel.swarm.messageKinds.mention",
  evidence: "panel.swarm.messageKinds.evidence",
};

const BOTTLENECK_LABEL_KEYS: Readonly<
  Record<
    SwarmBottleneckReason,
    | "panel.swarm.bottlenecks.none"
    | "panel.swarm.bottlenecks.insufficient_tasks"
    | "panel.swarm.bottlenecks.dependency_wait"
    | "panel.swarm.bottlenecks.capacity_limit"
    | "panel.swarm.bottlenecks.provider_scope"
    | "panel.swarm.bottlenecks.permission_wait"
    | "panel.swarm.bottlenecks.desktop_lock"
    | "panel.swarm.bottlenecks.snapshot_corrupt"
    | "panel.swarm.bottlenecks.draining"
  >
> = {
  none: "panel.swarm.bottlenecks.none",
  insufficient_tasks: "panel.swarm.bottlenecks.insufficient_tasks",
  dependency_wait: "panel.swarm.bottlenecks.dependency_wait",
  capacity_limit: "panel.swarm.bottlenecks.capacity_limit",
  provider_scope: "panel.swarm.bottlenecks.provider_scope",
  permission_wait: "panel.swarm.bottlenecks.permission_wait",
  desktop_lock: "panel.swarm.bottlenecks.desktop_lock",
  snapshot_corrupt: "panel.swarm.bottlenecks.snapshot_corrupt",
  draining: "panel.swarm.bottlenecks.draining",
};

const WARNING_KIND_LABEL_KEYS: Readonly<
  Record<
    SwarmWarningKind,
    | "panel.swarm.warningKinds.reservation_timeout"
    | "panel.swarm.warningKinds.claimed_not_started"
    | "panel.swarm.warningKinds.progress_stale"
    | "panel.swarm.warningKinds.suspected_stall"
    | "panel.swarm.warningKinds.agent_exited_unsubmitted"
    | "panel.swarm.warningKinds.awaiting_permission"
    | "panel.swarm.warningKinds.awaiting_desktop_lock"
    | "panel.swarm.warningKinds.awaiting_dependency"
    | "panel.swarm.warningKinds.capacity_oversubscribed"
    | "panel.swarm.warningKinds.depth_overflow"
    | "panel.swarm.warningKinds.snapshot_corrupt"
  >
> = {
  reservation_timeout: "panel.swarm.warningKinds.reservation_timeout",
  claimed_not_started: "panel.swarm.warningKinds.claimed_not_started",
  progress_stale: "panel.swarm.warningKinds.progress_stale",
  suspected_stall: "panel.swarm.warningKinds.suspected_stall",
  agent_exited_unsubmitted: "panel.swarm.warningKinds.agent_exited_unsubmitted",
  awaiting_permission: "panel.swarm.warningKinds.awaiting_permission",
  awaiting_desktop_lock: "panel.swarm.warningKinds.awaiting_desktop_lock",
  awaiting_dependency: "panel.swarm.warningKinds.awaiting_dependency",
  capacity_oversubscribed: "panel.swarm.warningKinds.capacity_oversubscribed",
  depth_overflow: "panel.swarm.warningKinds.depth_overflow",
  snapshot_corrupt: "panel.swarm.warningKinds.snapshot_corrupt",
};

function getAgentDotColor(
  status: Str,
  colors: PluginSurfaceProps["theme"]["colors"],
): Str {
  if (status === "running") return colors.accent;
  if (status === "idle") return colors.statusSuccess;
  if (status === "initializing") return colors.statusWarning;
  if (status === "error") return colors.statusDanger;
  return colors.foregroundMuted;
}

function getTaskStatusColor(
  status: WorkspaceSwarmTaskSummary["status"],
  colors: PluginSurfaceProps["theme"]["colors"],
): Str {
  if (status === "in_progress") return colors.accent;
  if (status === "done") return colors.statusSuccess;
  if (status === "blocked" || status === "claimed") return colors.statusWarning;
  if (status === "failed") return colors.statusDanger;
  return colors.foregroundMuted;
}

export interface SwarmPanelSectionProps {
  readonly workspaceId: Str;
  readonly rootCommanderId: NullableStr;
  readonly maxDepth: SwarmMaxDepth;
  readonly agents: readonly WorkspaceTeamAgent[];
  readonly board: WorkspaceSwarmBoardSummary | null | undefined;
  readonly boardVersionToken?: number;
  readonly authoritativeCapacityView: SwarmAuthoritativeCapacityView | null;
  readonly theme: PluginSurfaceProps["theme"];
  readonly isNarrow: Bool;
  readonly hostId?: Str;
  readonly navigation?: PluginSurfaceProps["navigation"];
  readonly workspaceLayout?: SwarmWorkspaceLayoutLike | null;
  readonly onOpenAgent?: (agentId: Str) => void;
  readonly onOpenDashboard?: (focus?: {
    readonly focusTaskId?: Str;
    readonly focusContractKey?: Str;
    readonly focusContractVersion?: number | null;
  }) => void;
  readonly onScrollToOffset?: (relativeY: number) => void;
  readonly scrollContentContainerRef?: { readonly current: unknown };
  readonly onScrollToAbsoluteOffset?: (absoluteY: number) => void;
  readonly onRefreshBoard?: () => Promise<unknown> | void;
  readonly onDetailBoardChange?: (
    scopeKey: Str,
    board: WorkspaceSwarmBoardSummary | null,
  ) => void;
}

export function SwarmPanelSection({
  workspaceId,
  rootCommanderId,
  maxDepth,
  agents,
  board,
  authoritativeCapacityView,
  theme,
  isNarrow,
  hostId,
  navigation,
  workspaceLayout,
  onOpenAgent,
  onOpenDashboard,
  onScrollToOffset,
  scrollContentContainerRef,
  onScrollToAbsoluteOffset,
  onRefreshBoard,
  onDetailBoardChange,
}: SwarmPanelSectionProps) {
  const { t } = useTranslation(messages);
  const { t: ts } = useTranslation(swarmMessages);
  const toast = useToast();
  const fetchSwarmBoardDetail = useRpc(getSwarmBoardDetailRpc);

  const detailScopeKey = `${workspaceId}:${rootCommanderId ?? ""}`;
  const currentDetailScopeKeyRef = useRef<Str>(detailScopeKey);
  currentDetailScopeKeyRef.current = detailScopeKey;
  const mountedRef = useRef<Bool>(true);
  const onDetailBoardChangeRef = useRef(onDetailBoardChange);
  onDetailBoardChangeRef.current = onDetailBoardChange;

  const [activeSubtab, setActiveSubtab] = useState<SwarmPanelSubtab>("tree");
  const [detailsExpanded, setDetailsExpanded] = useState<Bool>(true);
  const [showFinishedTasks, setShowFinishedTasks] = useState<Bool>(false);
  const [taskHighlight, setTaskHighlight] = useState<TaskHighlightState>(
    INITIAL_TASK_HIGHLIGHT_STATE,
  );
  const tasksListOffsetYRef = useRef<number | null>(null);
  const taskRowOffsetYRef = useRef<Map<Str, number>>(new Map());
  const taskRowNodeRef = useRef<Map<Str, unknown>>(new Map());
  const pendingScrollTaskIdRef = useRef<NullableStr>(null);
  const scrollMeasureRequestSeqRef = useRef<number>(0);
  const [detailState, setDetailState] = useState<SwarmBoardDetailState>(() => ({
    scopeKey: detailScopeKey,
    loading: false,
    board: null,
    error: null,
  }));

  const detailLoaderRef = useRef<SwarmBoardDetailLoader | null>(null);
  if (!detailLoaderRef.current) {
    detailLoaderRef.current = createSwarmBoardDetailLoader(
      detailScopeKey,
      (next) => {
        setDetailState(next);
        onDetailBoardChangeRef.current?.(next.scopeKey, next.board);
      },
    );
  }
  const prevParentBoardByScopeRef = useRef<{
    scopeKey: Str;
    board: WorkspaceSwarmBoardSummary | null | undefined;
  }>({
    scopeKey: detailScopeKey,
    board,
  });
  const clearedRunMarkerRef = useRef<ClearedSwarmRunMarker | null>(null);

  // Synchronously detect whether external parent board was cleared to null within the same scope.
  const prevParentForSameScope =
    prevParentBoardByScopeRef.current.scopeKey === detailScopeKey
      ? prevParentBoardByScopeRef.current.board
      : undefined;
  const parentBoardCleared =
    prevParentForSameScope != null && board == null;
  const activeClearedRunMarker =
    clearedRunMarkerRef.current &&
    clearedRunMarkerRef.current.scopeKey === detailScopeKey
      ? clearedRunMarkerRef.current
      : null;

  useEffect(() => {
    mountedRef.current = true;
    detailLoaderRef.current?.setMounted(true);
    return () => {
      mountedRef.current = false;
      detailLoaderRef.current?.setMounted(false);
    };
  }, []);

  // Auto-clear task highlight outside React state updaters; cleans up on unmount or re-trigger.
  useEffect(() => {
    if (!taskHighlight.taskId || taskHighlight.nonce === 0) return;
    const targetNonce = taskHighlight.nonce;
    const timer = setTimeout(() => {
      if (!mountedRef.current) return;
      setTaskHighlight((current) =>
        clearTaskHighlightIfMatching(current, targetNonce),
      );
    }, SWARM_TASK_HIGHLIGHT_DURATION_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [taskHighlight.taskId, taskHighlight.nonce]);

  useEffect(() => {
    clearedRunMarkerRef.current = null;
    pendingScrollTaskIdRef.current = null;
    scrollMeasureRequestSeqRef.current += 1;
    detailLoaderRef.current?.syncScope(detailScopeKey);
  }, [detailScopeKey]);

  useEffect(() => {
    const prevBoard =
      prevParentBoardByScopeRef.current.scopeKey === detailScopeKey
        ? prevParentBoardByScopeRef.current.board
        : undefined;
    prevParentBoardByScopeRef.current = { scopeKey: detailScopeKey, board };
    if (prevBoard != null && board == null) {
      clearedRunMarkerRef.current = {
        scopeKey: detailScopeKey,
        runId: prevBoard.runId,
        generation: prevBoard.generation,
      };
    } else if (board != null) {
      clearedRunMarkerRef.current = null;
    }
    const loader = detailLoaderRef.current;
    if (!loader) return;
    const currentDetail = loader.getState();
    if (currentDetail.scopeKey !== detailScopeKey) {
      return;
    }
    if (
      shouldClearSwarmDetailCache({
        prevParentBoard: prevBoard,
        nextParentBoard: board,
        detailBoard: currentDetail.board,
      })
    ) {
      loader.clearCache();
    }
  }, [board, detailScopeKey]);

  const loadBoardDetail = useCallback(() => {
    const trimmedRoot = rootCommanderId?.trim();
    const loader = detailLoaderRef.current;
    if (!trimmedRoot || !workspaceId.trim() || !loader) {
      return Promise.resolve(false);
    }
    if (currentDetailScopeKeyRef.current !== detailScopeKey) {
      return Promise.resolve(false);
    }
    return loader.load(detailScopeKey, () =>
      fetchSwarmBoardDetail({
        workspaceId,
        rootCommanderId: trimmedRoot,
      }),
    );
  }, [detailScopeKey, fetchSwarmBoardDetail, rootCommanderId, workspaceId]);

  const handleManualRefresh = useCallback(async () => {
    const capturedScopeKey = detailScopeKey;
    const loader = detailLoaderRef.current;
    const capturedGeneration = loader?.getGeneration() ?? 0;
    try {
      await onRefreshBoard?.();
    } catch {
      // Parent panel handles its own loadState errors.
    }
    if (
      !mountedRef.current ||
      currentDetailScopeKeyRef.current !== capturedScopeKey ||
      !loader ||
      loader.getState().scopeKey !== capturedScopeKey ||
      loader.getGeneration() !== capturedGeneration
    ) {
      return;
    }
    await loadBoardDetail();
  }, [detailScopeKey, loadBoardDetail, onRefreshBoard]);

  // Scope-gate loading, error, and board synchronously during render so scope switches
  // immediately clear stale error/loading/board on the very same frame.
  const isDetailStateInScope = detailState.scopeKey === detailScopeKey;
  const scopedDetailLoading = isDetailStateInScope
    ? detailState.loading
    : false;
  const scopedDetailError = isDetailStateInScope ? detailState.error : null;
  const scopedDetailBoard = isDetailStateInScope ? detailState.board : null;

  // Side-effect-free state toggle: compute nextExpanded in the event handler so React Strict Mode
  // updater replays can never fire duplicate detail RPCs.
  const handleToggleExpanded = useCallback(() => {
    const nextExpanded = !detailsExpanded;
    setDetailsExpanded(nextExpanded);
    const loader = detailLoaderRef.current;
    if (
      loader &&
      shouldTriggerSwarmDetailLoadOnExpand({
        nextExpanded,
        hasParentBoard: board != null,
        expectedScopeKey: detailScopeKey,
        loaderState: loader.getState(),
      })
    ) {
      void loadBoardDetail();
    }
  }, [detailsExpanded, board, detailScopeKey, loadBoardDetail]);

  const effectiveBoard = useMemo(
    () =>
      resolveScopedEffectiveSwarmBoard({
        expectedScopeKey: detailScopeKey,
        detailScopeKey: detailState.scopeKey,
        parentBoard: board,
        detailBoard: scopedDetailBoard,
        parentCleared: parentBoardCleared,
        clearedRunMarker: activeClearedRunMarker,
      }),
    [
      detailScopeKey,
      detailState.scopeKey,
      board,
      scopedDetailBoard,
      parentBoardCleared,
      activeClearedRunMarker,
    ],
  );

  // Single source of truth: always render parent-provided unified authoritativeCapacityView
  // directly (zero secondary capacity derivation inside SwarmPanelSection).
  const authoritativeCapacity = authoritativeCapacityView;

  const watchdogBanner = useMemo(
    () => deriveSwarmWatchdogBanner(effectiveBoard?.watchdog),
    [effectiveBoard?.watchdog],
  );

  const hierarchyTree = useMemo(
    () => buildSwarmHierarchyTree(agents, rootCommanderId, effectiveBoard),
    [agents, rootCommanderId, effectiveBoard],
  );

  const flatTreeRows = useMemo(
    () => flattenSwarmHierarchyTree(hierarchyTree),
    [hierarchyTree],
  );

  const orderedTasks = useMemo(
    () => orderSwarmTasksForDisplay(effectiveBoard?.tasks ?? []),
    [effectiveBoard?.tasks],
  );

  const boardTaskIds = useMemo(
    () => new Set(orderedTasks.map(({ task }) => task.taskId)),
    [orderedTasks],
  );

  const activeOrderedTasks = useMemo(
    () =>
      orderedTasks.filter(
        ({ task }) => task.status !== "done" && task.status !== "failed",
      ),
    [orderedTasks],
  );

  const finishedOrderedTasks = useMemo(
    () =>
      orderedTasks.filter(
        ({ task }) => task.status === "done" || task.status === "failed",
      ),
    [orderedTasks],
  );

  // Invalidate cached task coordinates when the task list collapses or switches subtab
  // so re-expanding waits for BOTH container and target row `onLayout` coordinates
  // instead of scrolling prematurely with a stale 0 container offset.
  useEffect(() => {
    if (!detailsExpanded || activeSubtab !== "tasks") {
      tasksListOffsetYRef.current = null;
      taskRowOffsetYRef.current.clear();
      scrollMeasureRequestSeqRef.current += 1;
    }
  }, [detailsExpanded, activeSubtab]);

  useEffect(() => {
    return () => {
      pendingScrollTaskIdRef.current = null;
      scrollMeasureRequestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!showFinishedTasks && activeOrderedTasks.length > 0) {
      for (const { task } of finishedOrderedTasks) {
        taskRowOffsetYRef.current.delete(task.taskId);
      }
    }
  }, [showFinishedTasks, activeOrderedTasks.length, finishedOrderedTasks]);

  const scrollToTaskCardWithRelativeOffset = useCallback(
    (taskId: Str): Bool => {
      const targetOffset = resolvePanelTaskScrollOffset(
        tasksListOffsetYRef.current,
        taskRowOffsetYRef.current.get(taskId),
      );
      if (targetOffset === null) return false;
      onScrollToOffset?.(targetOffset);
      return true;
    },
    [onScrollToOffset],
  );

  /**
   * Attempts to scroll to `taskId`:
   * 1. Prefer direct `measureLayout` against the shared `ScrollView` content
   *    container ref so out-of-order outer `<View onLayout>` events can never
   *    supply a stale outer Y; only consume `pendingScrollTaskIdRef` once
   *    measurement succeeds.
   * 2. Fall back to `onLayout` relative offset (`onScrollToOffset`), which the
   *    parent `TeamPanel` reconciles if the outer section Y settles later.
   */
  const attemptScrollToTaskCard = useCallback(
    (taskId: Str, options?: { readonly requireLayoutReady?: Bool }): Bool => {
      const layoutReady =
        resolvePanelTaskScrollOffset(
          tasksListOffsetYRef.current,
          taskRowOffsetYRef.current.get(taskId),
        ) !== null;
      if (options?.requireLayoutReady && !layoutReady) {
        return false;
      }

      const rowNode = taskRowNodeRef.current.get(taskId) as
        | {
            measureLayout?: (
              relativeToNativeNode: unknown,
              onSuccess: (
                x: number,
                y: number,
                width: number,
                height: number,
              ) => void,
              onFail?: () => void,
            ) => void;
          }
        | undefined;
      const containerNode = scrollContentContainerRef?.current;

      if (
        rowNode &&
        typeof rowNode.measureLayout === "function" &&
        containerNode != null &&
        onScrollToAbsoluteOffset
      ) {
        const requestSeq = ++scrollMeasureRequestSeqRef.current;
        let settled = false;
        try {
          rowNode.measureLayout(
            containerNode,
            (_x, y) => {
              settled = true;
              if (
                !mountedRef.current ||
                scrollMeasureRequestSeqRef.current !== requestSeq
              ) {
                return;
              }
              if (pendingScrollTaskIdRef.current === taskId) {
                pendingScrollTaskIdRef.current = null;
              }
              onScrollToAbsoluteOffset(y);
            },
            () => {
              settled = true;
              if (
                !mountedRef.current ||
                scrollMeasureRequestSeqRef.current !== requestSeq
              ) {
                return;
              }
              if (
                pendingScrollTaskIdRef.current === taskId &&
                scrollToTaskCardWithRelativeOffset(taskId)
              ) {
                pendingScrollTaskIdRef.current = null;
              }
            },
          );
          // Pending target is consumed inside `onSuccess` (or fallback `onFail`),
          // never prematurely before measurement completes.
          return settled;
        } catch {
          // Fall through to relative `onLayout` path if native measureLayout throws.
        }
      }

      scrollMeasureRequestSeqRef.current += 1;
      if (scrollToTaskCardWithRelativeOffset(taskId)) {
        if (pendingScrollTaskIdRef.current === taskId) {
          pendingScrollTaskIdRef.current = null;
        }
        return true;
      }
      return false;
    },
    [
      onScrollToAbsoluteOffset,
      scrollContentContainerRef,
      scrollToTaskCardWithRelativeOffset,
    ],
  );

  const flushPendingTaskScroll = useCallback(() => {
    const pendingId = pendingScrollTaskIdRef.current;
    if (!pendingId) return;
    attemptScrollToTaskCard(pendingId, { requireLayoutReady: true });
  }, [attemptScrollToTaskCard]);

  const handleJumpToTask = useCallback(
    (targetTaskId: Str) => {
      const resolution = resolveTaskJumpTarget(
        effectiveBoard?.tasks ?? [],
        targetTaskId,
      );
      if (!resolution.found) {
        toast.show(
          ts("panel.dependencyTargetMissing", { taskId: targetTaskId }),
          { variant: "warning" },
        );
        return;
      }
      const needsExpandDetails = !detailsExpanded;
      const needsSwitchSubtab =
        resolution.shouldSwitchToTasksView && activeSubtab !== "tasks";
      const needsExpandFinished =
        resolution.shouldExpandFinished &&
        !showFinishedTasks &&
        activeOrderedTasks.length > 0;
      const requiresRelayout =
        needsExpandDetails || needsSwitchSubtab || needsExpandFinished;

      if (needsExpandDetails) {
        setDetailsExpanded(true);
      }
      if (needsSwitchSubtab) {
        setActiveSubtab("tasks");
      }
      if (needsExpandFinished) {
        setShowFinishedTasks(true);
      }
      setTaskHighlight((prev) => triggerTaskHighlight(prev, resolution.taskId));
      scrollMeasureRequestSeqRef.current += 1;
      pendingScrollTaskIdRef.current = resolution.taskId;
      if (requiresRelayout) {
        // Clear stale container/row coordinates immediately so child `onLayout`
        // cannot consume the pending jump before the tasks container offset lands.
        if (needsExpandDetails || needsSwitchSubtab) {
          tasksListOffsetYRef.current = null;
        }
        taskRowOffsetYRef.current.delete(resolution.taskId);
      } else {
        attemptScrollToTaskCard(resolution.taskId);
      }
    },
    [
      activeOrderedTasks.length,
      activeSubtab,
      attemptScrollToTaskCard,
      detailsExpanded,
      effectiveBoard?.tasks,
      showFinishedTasks,
      toast,
      ts,
    ],
  );

  const handleJumpToContract = useCallback(
    (contractKey: Str, version: number | null) => {
      if (onOpenDashboard) {
        onOpenDashboard({
          focusContractKey: contractKey,
          focusContractVersion: version,
        });
        return;
      }
      toast.show(
        ts("panel.dependencyContractHint", {
          contract: version !== null ? `${contractKey}@v${version}` : contractKey,
        }),
        { variant: "info" },
      );
    },
    [onOpenDashboard, toast, ts],
  );

  const ownerNavigationCapabilities = useMemo(
    () => ({
      openAgent:
        navigation?.openAgent ??
        (onOpenAgent
          ? ({ agentId: targetAgentId }: { readonly agentId: string }) =>
              onOpenAgent(targetAgentId)
          : undefined),
      openWorkspace: navigation?.openWorkspace,
      workspaceLayout: workspaceLayout ?? undefined,
      serverId: hostId,
    }),
    [hostId, navigation, onOpenAgent, workspaceLayout],
  );

  const handleLinkToast = useCallback(
    (message: string) => {
      toast.show(message, { variant: "warning" });
    },
    [toast],
  );

  const handleTasksListLayout = useCallback(
    (event: LayoutChangeEvent) => {
      tasksListOffsetYRef.current = event.nativeEvent.layout.y;
      flushPendingTaskScroll();
    },
    [flushPendingTaskScroll],
  );

  const handleTaskCardLayout = useCallback(
    (taskId: Str, event: LayoutChangeEvent) => {
      taskRowOffsetYRef.current.set(taskId, event.nativeEvent.layout.y);
      if (pendingScrollTaskIdRef.current === taskId) {
        flushPendingTaskScroll();
      }
    },
    [flushPendingTaskScroll],
  );

  const orderedFeed = useMemo(
    () => orderSwarmFeedMessages(effectiveBoard?.recentMessages ?? []),
    [effectiveBoard?.recentMessages],
  );

  const agentTitleById = useMemo(() => {
    const map = new Map<Str, Str>();
    for (const agent of agents) {
      map.set(agent.agentId, agent.title || agent.agentId);
    }
    return map;
  }, [agents]);

  const swarmPalette = useMemo(
    () => getSwarmBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const worktreePalette = useMemo(
    () =>
      getWorktreeBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        card: {
          backgroundColor: theme.colors.surface1,
          borderColor: swarmPalette.border,
          borderWidth: 1,
          borderRadius: 12,
          padding: isNarrow ? 10 : 12,
          gap: 9,
        },
        headerRow: {
          flexDirection: isNarrow ? "column" : "row",
          alignItems: isNarrow ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 8,
        },
        headerLeft: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          flex: 1,
        },
        headerTitle: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "600",
        },
        headerActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        rowCardHighlighted: {
          borderColor: theme.colors.accent,
          backgroundColor: `${theme.colors.accent}18`,
        },
        finishedToggleBtn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
        },
        btnDashboard: {
          backgroundColor: `${theme.colors.accent}18`,
          borderColor: `${theme.colors.accent}55`,
          borderWidth: 1,
          borderRadius: 7,
          paddingHorizontal: 8,
          paddingVertical: 4,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        },
        btnDashboardText: {
          color: theme.colors.accent,
          fontSize: 11.5,
          fontWeight: "600",
        },
        btn: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 7,
          paddingHorizontal: 8,
          paddingVertical: 4,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        },
        btnDisabled: {
          opacity: 0.45,
        },
        btnText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          fontWeight: "500",
        },
        pillRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        pill: {
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          paddingHorizontal: 7,
          paddingVertical: 2,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        },
        pillSwarm: {
          backgroundColor: swarmPalette.bg,
          borderColor: swarmPalette.border,
        },
        pillWorktree: {
          backgroundColor: worktreePalette.bg,
          borderColor: worktreePalette.border,
        },
        pillWarning: {
          borderColor: theme.colors.statusWarning,
        },
        pillDanger: {
          borderColor: theme.colors.statusDanger,
        },
        pillSuccess: {
          borderColor: theme.colors.statusSuccess,
        },
        pillAccent: {
          borderColor: theme.colors.accent,
        },
        pillText: {
          color: theme.colors.foreground,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextMuted: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "500",
        },
        pillTextSwarm: {
          color: swarmPalette.text,
          fontSize: 11,
          fontWeight: "700",
        },
        pillTextWorktree: {
          color: worktreePalette.text,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextWarning: {
          color: theme.colors.statusWarning,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextDanger: {
          color: theme.colors.statusDanger,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextSuccess: {
          color: theme.colors.statusSuccess,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextAccent: {
          color: theme.colors.accent,
          fontSize: 11,
          fontWeight: "600",
        },
        watchdogBox: {
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          gap: 4,
        },
        watchdogInfo: {
          borderColor: theme.colors.accent,
        },
        watchdogWarn: {
          borderColor: theme.colors.statusWarning,
        },
        watchdogError: {
          borderColor: theme.colors.statusDanger,
        },
        watchdogTitleRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        watchdogTitleInfo: {
          color: theme.colors.accent,
          fontSize: 12,
          fontWeight: "600",
        },
        watchdogTitleWarn: {
          color: theme.colors.statusWarning,
          fontSize: 12,
          fontWeight: "600",
        },
        watchdogTitleError: {
          color: theme.colors.statusDanger,
          fontSize: 12,
          fontWeight: "600",
        },
        segmentBar: {
          flexDirection: "row",
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          padding: 3,
          gap: 3,
        },
        segmentBtn: {
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: 6,
          paddingHorizontal: 6,
          paddingVertical: 5,
          minHeight: 28,
        },
        segmentBtnActive: {
          backgroundColor: swarmPalette.bg,
          borderColor: swarmPalette.border,
          borderWidth: 1,
        },
        segmentText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "500",
        },
        segmentTextActive: {
          color: swarmPalette.text,
          fontWeight: "700",
        },
        listGap: {
          gap: 6,
        },
        rowCard: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: isNarrow ? 8 : 10,
          paddingVertical: 7,
          gap: 4,
        },
        rowHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        },
        rowLeft: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 5,
          flex: 1,
          minWidth: 0,
        },
        statusDot: {
          width: 7,
          height: 7,
          borderRadius: 999,
          flexShrink: 0,
        },
        itemTitle: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "600",
          flexShrink: 1,
        },
        bodyText: {
          color: theme.colors.foreground,
          fontSize: 12,
          lineHeight: 17,
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 16,
        },
        warningText: {
          color: theme.colors.statusWarning,
          fontSize: 11.5,
          lineHeight: 16,
        },
        dangerText: {
          color: theme.colors.statusDanger,
          fontSize: 11.5,
          lineHeight: 16,
        },
      }),
    [theme, isNarrow, swarmPalette, worktreePalette],
  );

  const effectiveDepth = effectiveBoard?.maxDepth ?? maxDepth;
  const subtabCounts: Readonly<Record<SwarmPanelSubtab, number>> = {
    tree: flatTreeRows.length,
    tasks: orderedTasks.length,
    feed: orderedFeed.length,
  };

  return (
    <View style={styles.card}>
      {/* Header & Depth / Capacity Summary */}
      <View style={styles.headerRow}>
        <View style={styles.headerLeft}>
          <Icon name="Zap" size={14} color={swarmPalette.text} />
          <Text style={styles.headerTitle}>{t("panel.swarm.label")}</Text>
          <View style={[styles.pill, styles.pillSwarm]}>
            <Text style={styles.pillTextSwarm}>
              {t("panel.swarm.maxDepthBadge", { depth: effectiveDepth })}
            </Text>
          </View>
        </View>
        <View style={styles.headerActions}>
          {onOpenDashboard ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => onOpenDashboard()}
              style={styles.btnDashboard}
            >
              <Icon
                name="LayoutDashboard"
                size={11}
                color={theme.colors.accent}
              />
              <Text style={styles.btnDashboardText}>
                {ts("panel.openDashboardAction")}
              </Text>
            </Pressable>
          ) : null}
          {rootCommanderId ? (
            <Pressable
              accessibilityRole="button"
              disabled={scopedDetailLoading}
              onPress={handleManualRefresh}
              style={[
                styles.btn,
                scopedDetailLoading ? styles.btnDisabled : null,
              ]}
            >
              <Icon
                name="RefreshCw"
                size={11}
                color={theme.colors.foreground}
              />
              <Text style={styles.btnText}>{t("panel.refreshAction")}</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: detailsExpanded }}
            onPress={handleToggleExpanded}
            style={styles.btn}
          >
            <Text style={styles.btnText}>
              {detailsExpanded
                ? t("panel.swarm.collapseDetailsAction")
                : t("panel.swarm.expandDetailsAction")}
            </Text>
            <Icon
              name={detailsExpanded ? "ChevronDown" : "ChevronRight"}
              size={11}
              color={theme.colors.foregroundMuted}
            />
          </Pressable>
        </View>
      </View>

      {/* Authoritative Capacity Strip */}
      {authoritativeCapacity ? (
        <View style={styles.pillRow}>
          <View
            style={[
              styles.pill,
              authoritativeCapacity.overSubscribed
                ? styles.pillDanger
                : authoritativeCapacity.capacityKnown &&
                    authoritativeCapacity.totalCap !== null &&
                    authoritativeCapacity.totalAvailableSlots === 0
                  ? styles.pillWarning
                  : styles.pillSwarm,
            ]}
          >
            <Text
              style={
                authoritativeCapacity.overSubscribed
                  ? styles.pillTextDanger
                  : authoritativeCapacity.capacityKnown &&
                      authoritativeCapacity.totalCap !== null &&
                      authoritativeCapacity.totalAvailableSlots === 0
                    ? styles.pillTextWarning
                    : styles.pillTextSwarm
              }
            >
              {!authoritativeCapacity.capacityKnown
                ? t("panel.swarm.authoritativeCapacityUnknownBadge", {
                    running: authoritativeCapacity.totalRunning,
                    reserved:
                      authoritativeCapacity.totalReserved === null
                        ? "—"
                        : String(authoritativeCapacity.totalReserved),
                  })
                : authoritativeCapacity.totalCap !== null
                  ? t("panel.swarm.authoritativeCapacityBadge", {
                      running: authoritativeCapacity.totalRunning,
                      reserved:
                        authoritativeCapacity.totalReserved === null
                          ? "—"
                          : String(authoritativeCapacity.totalReserved),
                      available: authoritativeCapacity.totalAvailableSlots,
                      cap: authoritativeCapacity.totalCap,
                    })
                  : t("panel.swarm.authoritativeCapacityUncappedBadge", {
                      running: authoritativeCapacity.totalRunning,
                      reserved:
                        authoritativeCapacity.totalReserved === null
                          ? "—"
                          : String(authoritativeCapacity.totalReserved),
                      standby: authoritativeCapacity.totalStandby,
                    })}
            </Text>
          </View>
          {authoritativeCapacity.isEstimated ? (
            <View style={styles.pill}>
              <Text style={styles.pillTextMuted}>
                {t("panel.swarm.authoritativeCapacityEstimatedBadge")}
              </Text>
            </View>
          ) : null}
          {authoritativeCapacity.totalPendingWakeup !== null &&
          authoritativeCapacity.totalPendingWakeup > 0 ? (
            <View style={[styles.pill, styles.pillWarning]}>
              <Text style={styles.pillTextWarning}>
                {t("panel.swarm.pendingWakeupCountBadge", {
                  count: authoritativeCapacity.totalPendingWakeup,
                })}
              </Text>
            </View>
          ) : null}
          {authoritativeCapacity.overSubscribed ? (
            <View style={[styles.pill, styles.pillDanger]}>
              <Text style={styles.pillTextDanger}>
                {t("panel.swarm.authoritativeCapacityOversubscribedBadge", {
                  over: authoritativeCapacity.overSubscribedBy,
                })}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Watchdog Anomaly / Draining / Bottleneck Banner */}
      {watchdogBanner.visible ? (
        <View
          style={[
            styles.watchdogBox,
            watchdogBanner.severity === "error"
              ? styles.watchdogError
              : watchdogBanner.severity === "warn"
                ? styles.watchdogWarn
                : styles.watchdogInfo,
          ]}
        >
          <View style={styles.watchdogTitleRow}>
            <Icon
              name={
                watchdogBanner.severity === "none" ? "Info" : "AlertTriangle"
              }
              size={13}
              color={
                watchdogBanner.severity === "error"
                  ? theme.colors.statusDanger
                  : watchdogBanner.severity === "warn"
                    ? theme.colors.statusWarning
                    : theme.colors.accent
              }
            />
            <Text
              style={
                watchdogBanner.severity === "error"
                  ? styles.watchdogTitleError
                  : watchdogBanner.severity === "warn"
                    ? styles.watchdogTitleWarn
                    : styles.watchdogTitleInfo
              }
            >
              {t("panel.swarm.watchdogBannerTitle")} ·{" "}
              {watchdogBanner.errorCount > 0
                ? t("panel.swarm.watchdogSummaryError", {
                    errors: watchdogBanner.errorCount,
                    warnings: watchdogBanner.warningCount,
                  })
                : watchdogBanner.warningCount > 0
                  ? t("panel.swarm.watchdogSummaryWarn", {
                      warnings: watchdogBanner.warningCount,
                    })
                  : t("panel.swarm.watchdogSummaryInfo")}
            </Text>
          </View>
          {watchdogBanner.bottleneck !== "none" ? (
            <Text style={styles.mutedText}>
              {t("panel.swarm.watchdogBottleneckLabel", {
                reason: t(BOTTLENECK_LABEL_KEYS[watchdogBanner.bottleneck]),
              })}
            </Text>
          ) : null}
          {watchdogBanner.hasSnapshotCorrupt ? (
            <Text style={styles.dangerText}>
              {t("panel.swarm.snapshotCorruptNotice")}
            </Text>
          ) : null}
          {watchdogBanner.topWarnings.map((warning) => (
            <Text
              key={warning.id}
              style={
                warning.severity === "error"
                  ? styles.dangerText
                  : styles.warningText
              }
            >
              · {t(WARNING_KIND_LABEL_KEYS[warning.kind])}
              {warning.taskId
                ? ` (${warning.taskId})`
                : warning.agentId
                  ? ` (${warning.agentId})`
                  : ""}
            </Text>
          ))}
        </View>
      ) : null}

      {scopedDetailError ? (
        <Text style={styles.dangerText}>
          {t(resolveSwarmBoardDetailErrorKey(scopedDetailError))}
        </Text>
      ) : null}

      {detailsExpanded ? (
        <>
          {/* 3-Subtab Bar: Tree / Tasks / Feed */}
          <View accessibilityRole="tablist" style={styles.segmentBar}>
            {SWARM_PANEL_SUBTABS.map((subtab) => {
              const selected = activeSubtab === subtab;
              const labelKey =
                subtab === "tree"
                  ? "panel.swarm.subtabs.tree"
                  : subtab === "tasks"
                    ? "panel.swarm.subtabs.tasks"
                    : "panel.swarm.subtabs.feed";
              const count = subtabCounts[subtab];
              return (
                <Pressable
                  key={`swarm-subtab-${subtab}`}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  onPress={() => setActiveSubtab(subtab)}
                  style={[
                    styles.segmentBtn,
                    selected ? styles.segmentBtnActive : null,
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.segmentText,
                      selected ? styles.segmentTextActive : null,
                    ]}
                  >
                    {t(labelKey)}
                    {count > 0 ? ` (${count})` : ""}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {scopedDetailLoading && !effectiveBoard ? (
            <Text style={styles.mutedText}>
              {t("panel.swarm.boardLoading")}
            </Text>
          ) : null}

          {/* Subtab 1: Hierarchy Tree */}
          {activeSubtab === "tree" ? (
            flatTreeRows.length === 0 ? (
              <Text style={styles.mutedText}>{t("panel.swarm.emptyTree")}</Text>
            ) : (
              <View style={styles.listGap}>
                {flatTreeRows.map((row) => {
                  const { node } = row;
                  const indentPx = row.indentLevel * (isNarrow ? 10 : 14);
                  const dotColor = getAgentDotColor(
                    node.agent.status,
                    theme.colors,
                  );
                  const roleKindLabel = t(ROLE_KIND_LABEL_KEYS[node.roleKind]);
                  const taskColor = node.task
                    ? getTaskStatusColor(node.task.status, theme.colors)
                    : theme.colors.foregroundMuted;
                  return (
                    <Pressable
                      key={`swarm-tree-${row.section}-${node.agentId}`}
                      accessibilityRole={onOpenAgent ? "button" : undefined}
                      disabled={!onOpenAgent}
                      onPress={
                        onOpenAgent
                          ? () => onOpenAgent(node.agentId)
                          : undefined
                      }
                      style={[
                        styles.rowCard,
                        indentPx > 0 ? { marginLeft: indentPx } : null,
                      ]}
                    >
                      <View style={styles.rowHeader}>
                        <View style={styles.rowLeft}>
                          <View
                            style={[
                              styles.statusDot,
                              { backgroundColor: dotColor },
                            ]}
                          />
                          <View
                            style={[
                              styles.pill,
                              node.roleKind === "commander"
                                ? styles.pillAccent
                                : node.roleKind === "lead"
                                  ? styles.pillSwarm
                                  : null,
                            ]}
                          >
                            <Text
                              style={
                                node.roleKind === "commander"
                                  ? styles.pillTextAccent
                                  : node.roleKind === "lead"
                                    ? styles.pillTextSwarm
                                    : styles.pillText
                              }
                            >
                              {roleKindLabel}
                            </Text>
                          </View>
                          {node.roleId ? (
                            <View style={[styles.pill, styles.pillSuccess]}>
                              <Text style={styles.pillTextSuccess}>
                                {node.roleId}
                              </Text>
                            </View>
                          ) : null}
                          <Text numberOfLines={1} style={styles.itemTitle}>
                            {node.agent.title || node.agentId}
                          </Text>
                        </View>
                        {onOpenAgent ? (
                          <Icon
                            name="ExternalLink"
                            size={11}
                            color={theme.colors.foregroundMuted}
                          />
                        ) : null}
                      </View>

                      <View style={styles.pillRow}>
                        {node.task ? (
                          <View
                            style={[styles.pill, { borderColor: taskColor }]}
                          >
                            <Text style={[styles.pillText, { color: taskColor }]}>
                              {t(TASK_STATUS_LABEL_KEYS[node.task.status])} ·{" "}
                              {node.task.title}
                            </Text>
                          </View>
                        ) : null}
                        {node.swarmWorktreeBranch ? (
                          <View style={[styles.pill, styles.pillWorktree]}>
                            <Text style={styles.pillTextWorktree}>
                              {t("panel.swarm.worktreeBranchBadge", {
                                branch: node.swarmWorktreeBranch,
                              })}
                            </Text>
                          </View>
                        ) : null}
                        {node.swarmPendingWakeup ? (
                          <View style={[styles.pill, styles.pillWarning]}>
                            <Text style={styles.pillTextWarning}>
                              {t("panel.swarm.pendingWakeupBadge")}
                            </Text>
                          </View>
                        ) : null}
                        {node.isOrphan ? (
                          <View style={[styles.pill, styles.pillWarning]}>
                            <Text style={styles.pillTextWarning}>
                              {t("panel.swarm.orphanNodeBadge")}
                            </Text>
                          </View>
                        ) : null}
                        {node.isDepthOverflow ? (
                          <View style={[styles.pill, styles.pillDanger]}>
                            <Text style={styles.pillTextDanger}>
                              {t("panel.swarm.depthOverflowBadge")}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      {node.swarmWaitingOn ? (
                        <Text numberOfLines={2} style={styles.warningText}>
                          {t("panel.swarm.waitingOnLabel", {
                            reason: node.swarmWaitingOn,
                          })}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            )
          ) : null}

          {/* Subtab 2: Tasks */}
          {activeSubtab === "tasks" ? (
            !effectiveBoard || orderedTasks.length === 0 ? (
              <Text style={styles.mutedText}>
                {t("panel.swarm.emptyTasks")}
              </Text>
            ) : (
              <View style={styles.listGap} onLayout={handleTasksListLayout}>
                <View style={styles.pillRow}>
                  <View style={[styles.pill, styles.pillSuccess]}>
                    <Text style={styles.pillTextSuccess}>
                      {t("panel.swarm.taskStatuses.done")}{" "}
                      {effectiveBoard.counts.done}/{effectiveBoard.counts.total}
                    </Text>
                  </View>
                  {effectiveBoard.counts.inProgress > 0 ? (
                    <View style={[styles.pill, styles.pillAccent]}>
                      <Text style={styles.pillTextAccent}>
                        {t("panel.swarm.taskStatuses.in_progress")}{" "}
                        {effectiveBoard.counts.inProgress}
                      </Text>
                    </View>
                  ) : null}
                  {effectiveBoard.counts.blocked > 0 ? (
                    <View style={[styles.pill, styles.pillWarning]}>
                      <Text style={styles.pillTextWarning}>
                        {t("panel.swarm.taskStatuses.blocked")}{" "}
                        {effectiveBoard.counts.blocked}
                      </Text>
                    </View>
                  ) : null}
                  {effectiveBoard.counts.pending > 0 ? (
                    <View style={styles.pill}>
                      <Text style={styles.pillTextMuted}>
                        {t("panel.swarm.taskStatuses.pending")}{" "}
                        {effectiveBoard.counts.pending}
                      </Text>
                    </View>
                  ) : null}
                  {effectiveBoard.counts.failed > 0 ? (
                    <View style={[styles.pill, styles.pillDanger]}>
                      <Text style={styles.pillTextDanger}>
                        {t("panel.swarm.taskStatuses.failed")}{" "}
                        {effectiveBoard.counts.failed}
                      </Text>
                    </View>
                  ) : null}
                </View>

                {[
                  ...activeOrderedTasks,
                  ...(showFinishedTasks || activeOrderedTasks.length === 0
                    ? finishedOrderedTasks
                    : []),
                ].map(({ task, indentLevel }) => {
                  const statusColor = getTaskStatusColor(
                    task.status,
                    theme.colors,
                  );
                  const integrationDisplay =
                    formatSwarmIntegrationDisplayStatus(
                      task.integrationStatus,
                      task.isolation,
                    );
                  const ownerLabel = task.ownerAgentId
                    ? (agentTitleById.get(task.ownerAgentId) ??
                      task.ownerAgentId)
                    : null;
                  const isHighlighted = taskHighlight.taskId === task.taskId;
                  return (
                    <View
                      key={`swarm-task-${task.taskId}`}
                      ref={(node: unknown) => {
                        if (node) {
                          taskRowNodeRef.current.set(task.taskId, node);
                        } else {
                          taskRowNodeRef.current.delete(task.taskId);
                        }
                      }}
                      onLayout={(event) =>
                        handleTaskCardLayout(task.taskId, event)
                      }
                      style={[
                        styles.rowCard,
                        indentLevel > 0
                          ? { marginLeft: isNarrow ? 10 : 14 }
                          : null,
                        isHighlighted ? styles.rowCardHighlighted : null,
                      ]}
                    >
                      <View style={styles.rowHeader}>
                        <View style={styles.rowLeft}>
                          <View
                            style={[styles.pill, { borderColor: statusColor }]}
                          >
                            <Text
                              style={[styles.pillText, { color: statusColor }]}
                            >
                              {t(TASK_STATUS_LABEL_KEYS[task.status])}
                            </Text>
                          </View>
                          <View style={[styles.pill, styles.pillSuccess]}>
                            <Text style={styles.pillTextSuccess}>
                              {task.roleId}
                            </Text>
                          </View>
                          <Text numberOfLines={2} style={styles.itemTitle}>
                            {task.title}
                          </Text>
                        </View>
                      </View>

                      <View style={styles.pillRow}>
                        {ownerLabel ? (
                          <SwarmTaskOwnerLink
                            task={task}
                            ownerLabel={ownerLabel}
                            currentWorkspaceId={workspaceId}
                            navigation={ownerNavigationCapabilities}
                            theme={theme}
                            onToast={handleLinkToast}
                          />
                        ) : null}
                        {task.branchName ? (
                          <View style={[styles.pill, styles.pillWorktree]}>
                            <Text style={styles.pillTextWorktree}>
                              {t("panel.swarm.worktreeBranchBadge", {
                                branch: task.branchName,
                              })}
                            </Text>
                          </View>
                        ) : null}
                        {integrationDisplay !== "none" ? (
                          <View
                            style={[
                              styles.pill,
                              integrationDisplay === "merged"
                                ? styles.pillSuccess
                                : styles.pillWarning,
                            ]}
                          >
                            <Text
                              style={
                                integrationDisplay === "merged"
                                  ? styles.pillTextSuccess
                                  : styles.pillTextWarning
                              }
                            >
                              {t(
                                INTEGRATION_STATUS_LABEL_KEYS[
                                  integrationDisplay
                                ],
                              )}
                            </Text>
                          </View>
                        ) : null}
                      </View>

                      {task.dependsOn.length > 0 &&
                      !(task.waitingRefs && task.waitingRefs.length > 0) ? (
                        <Text numberOfLines={1} style={styles.mutedText}>
                          {t("panel.swarm.taskDeps", {
                            deps: task.dependsOn.join(", "),
                          })}
                        </Text>
                      ) : null}

                      <SwarmTaskDependencyBadges
                        task={task}
                        boardTaskIds={boardTaskIds}
                        theme={theme}
                        onJumpToTask={handleJumpToTask}
                        onJumpToContract={handleJumpToContract}
                        onToast={handleLinkToast}
                      />

                      <SwarmTaskMetaBadges task={task} theme={theme} />
                    </View>
                  );
                })}

                {activeOrderedTasks.length > 0 &&
                finishedOrderedTasks.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: showFinishedTasks }}
                    onPress={() => setShowFinishedTasks((prev) => !prev)}
                    style={styles.finishedToggleBtn}
                  >
                    <Text style={styles.btnText}>
                      {showFinishedTasks
                        ? ts("panel.hideFinishedTasksAction", {
                            count: finishedOrderedTasks.length,
                          })
                        : ts("panel.showFinishedTasksAction", {
                            count: finishedOrderedTasks.length,
                          })}
                    </Text>
                    <Icon
                      name={showFinishedTasks ? "ChevronUp" : "ChevronDown"}
                      size={12}
                      color={theme.colors.foregroundMuted}
                    />
                  </Pressable>
                ) : null}
              </View>
            )
          ) : null}

          {/* Subtab 3: Activity Feed */}
          {activeSubtab === "feed" ? (
            orderedFeed.length === 0 ? (
              <Text style={styles.mutedText}>{t("panel.swarm.emptyFeed")}</Text>
            ) : (
              <View style={styles.listGap}>
                {orderedFeed.map((msg) => {
                  const timeStr = formatSwarmMessageTime(msg.createdAtMs);
                  const targetParts = [
                    msg.toRoleId ? `@${msg.toRoleId}` : null,
                    msg.taskId ? `#${msg.taskId}` : null,
                  ].filter(Boolean);
                  return (
                    <View
                      key={`swarm-feed-${msg.messageId}`}
                      style={styles.rowCard}
                    >
                      <View style={styles.rowHeader}>
                        <View style={styles.rowLeft}>
                          <View
                            style={[
                              styles.pill,
                              msg.kind === "contract"
                                ? styles.pillAccent
                                : msg.kind === "evidence"
                                  ? styles.pillSuccess
                                  : styles.pillSwarm,
                            ]}
                          >
                            <Text
                              style={
                                msg.kind === "contract"
                                  ? styles.pillTextAccent
                                  : msg.kind === "evidence"
                                    ? styles.pillTextSuccess
                                    : styles.pillTextSwarm
                              }
                            >
                              {t(MESSAGE_KIND_LABEL_KEYS[msg.kind])}
                            </Text>
                          </View>
                          <Text style={styles.itemTitle}>
                            {msg.fromRoleId}
                            {targetParts.length > 0
                              ? ` → ${targetParts.join(" ")}`
                              : ""}
                          </Text>
                        </View>
                        {timeStr ? (
                          <Text style={styles.mutedText}>{timeStr}</Text>
                        ) : null}
                      </View>
                      <Text style={styles.bodyText}>{msg.body}</Text>
                    </View>
                  );
                })}
              </View>
            )
          ) : null}
        </>
      ) : null}
    </View>
  );
}
