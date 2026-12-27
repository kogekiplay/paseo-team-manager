import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  getSwarmBoardDetailRpc,
  getSwarmChangesRpc,
  getSwarmEventsRpc,
  swarmUpdatesSubscription,
  type SwarmBoardDetailInput,
  type SwarmBoardDetailOutput,
  type SwarmChangesInput,
  type SwarmChangesOutput,
  type SwarmEventsInput,
  type SwarmEventsOutput,
  type SwarmUpdatesEvent,
  type SwarmUpdatesInput,
  type WorkspaceSwarmBoardSummary,
} from "../shared/contracts.ts";
import {
  DEFAULT_SWARM_EVENT_PAGE,
  mergeSwarmEvents,
  type SwarmEvent,
  type SwarmEventKind,
} from "../shared/swarm-events.ts";
import {
  applySwarmChangesToBoard,
  classifySwarmUpdateEvent,
  collectReferencedSwarmAgentIds,
  isNewActiveRunAfterCompletedBoard,
  reconcileSwarmAgentTitles,
  reconcileSwarmFullLoadAgentTitles,
  type SwarmAgentTitleDeltaEntry,
  type SwarmAgentTitleEntry,
} from "./swarm-dashboard-model.ts";

export const EMPTY_SWARM_AGENT_TITLES: ReadonlyMap<string, string> = new Map();

type WithOptionalAgentTitles = {
  readonly agentTitles?: readonly SwarmAgentTitleEntry[];
  readonly removedAgentTitleIds?: readonly string[];
  readonly agentTitlesAuthoritative?: boolean;
};

export const SWARM_ACTIVITY_COALESCE_DELAY_MS = 350;

const DEFAULT_RECONNECT_DELAYS_MS = [
  1_000, 2_000, 5_000, 10_000, 15_000,
] as const;
const DEFAULT_CATCHUP_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000] as const;
const MAX_FULL_LOAD_CATCHUP_PAGES = 10;
const MAX_FULL_LOAD_RESYNC_ATTEMPTS = 2;

export type SwarmUpdatesSubscriptionHandle = (() => void) & {
  readonly ready?: Promise<void>;
};

export interface SwarmActivityTransport {
  getBoardDetail(input: SwarmBoardDetailInput): Promise<SwarmBoardDetailOutput>;
  getChanges(input: SwarmChangesInput): Promise<SwarmChangesOutput>;
  getEvents(input: SwarmEventsInput): Promise<SwarmEventsOutput>;
  subscribeUpdates(
    input: SwarmUpdatesInput,
    onEvent: (event: SwarmUpdatesEvent) => void,
    options?: { onClosed?: (closed: { error?: Error }) => void },
  ): SwarmUpdatesSubscriptionHandle;
}

export interface SwarmActivityTimerApi {
  readonly setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface SwarmActivityFilter {
  readonly taskId: string | null;
  readonly kind: SwarmEventKind | null;
}

export type SwarmSubscriptionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

export interface SwarmActivitySnapshot {
  readonly board: WorkspaceSwarmBoardSummary | null;
  readonly agentTitlesById: ReadonlyMap<string, string>;
  readonly events: readonly SwarmEvent[];
  readonly filteredEvents: readonly SwarmEvent[];
  readonly loading: boolean;
  readonly syncing: boolean;
  readonly loadingOlder: boolean;
  readonly error: string | null;
  readonly hasMoreOlder: boolean;
  readonly nextBeforeSeq: number | null;
  /** Highest journal event seq actually consumed and applied to board/events. */
  readonly consumedSeq: number;
  /** Highest journal head seq reported by server (may be ahead while paging). */
  readonly latestEventSeq: number;
  /** Alias of `consumedSeq` for existing callers/displays. */
  readonly latestSeq: number;
  readonly evictedThroughSeq: number;
  readonly needsResync: boolean;
  readonly subscribed: boolean;
  readonly subscriptionState: SwarmSubscriptionState;
  readonly filter: SwarmActivityFilter;
}

export function createClientSwarmActivityTransport(
  client: Pick<PluginClientContext, "rpc" | "subscribe">,
): SwarmActivityTransport {
  return {
    getBoardDetail: (input) => client.rpc(getSwarmBoardDetailRpc, input),
    getChanges: (input) => client.rpc(getSwarmChangesRpc, input),
    getEvents: (input) => client.rpc(getSwarmEventsRpc, input),
    subscribeUpdates: (input, onEvent, options) => {
      const handle = client.subscribe(
        swarmUpdatesSubscription,
        input,
        onEvent,
        options,
      );
      return Object.assign(
        () => {
          handle();
        },
        { ready: handle.ready },
      );
    },
  };
}

type SwarmEventWithOptionalTargetTask = SwarmEvent & {
  readonly toTaskId?: string;
};

export function filterSwarmEvents(
  events: readonly SwarmEvent[],
  filter: SwarmActivityFilter,
): readonly SwarmEvent[] {
  const taskId = filter.taskId?.trim() || null;
  const kind = filter.kind ?? null;
  if (!taskId && !kind) {
    return events;
  }
  return events.filter((event) => {
    if (taskId) {
      const eventWithTarget: SwarmEventWithOptionalTargetTask = event;
      const matchesSourceTask = event.taskId === taskId;
      const matchesTargetTask =
        typeof eventWithTarget.toTaskId === "string" &&
        eventWithTarget.toTaskId === taskId;
      if (!matchesSourceTask && !matchesTargetTask) return false;
    }
    if (kind && event.kind !== kind) return false;
    return true;
  });
}

function getOldestSeq(events: readonly SwarmEvent[]): number | null {
  let min: number | null = null;
  for (const event of events) {
    if (min === null || event.seq < min) {
      min = event.seq;
    }
  }
  return min;
}

function getLatestSeq(
  events: readonly SwarmEvent[],
  fallbackSeq: number,
): number {
  let max = fallbackSeq;
  for (const event of events) {
    if (event.seq > max) {
      max = event.seq;
    }
  }
  return max;
}

/**
 * Extracts the latest contiguous event segment from a sorted/deduplicated list
 * of events above `evictedThroughSeq`. If an internal un-evicted gap exists,
 * only the latest contiguous tail is retained and `truncatedByGap` is true.
 */
export function extractLatestContiguousEvents(
  events: readonly SwarmEvent[],
  evictedThroughSeq: number,
): {
  readonly events: readonly SwarmEvent[];
  readonly truncatedByGap: boolean;
} {
  const bySeq = new Map<number, SwarmEvent>();
  for (const event of events) {
    if (event.seq > evictedThroughSeq) {
      bySeq.set(event.seq, event);
    }
  }
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  if (sorted.length <= 1) {
    return { events: sorted, truncatedByGap: false };
  }
  let startIdx = sorted.length - 1;
  while (startIdx > 0) {
    const prev = sorted[startIdx - 1]!;
    const curr = sorted[startIdx]!;
    if (curr.seq - prev.seq <= 1 || curr.seq - 1 <= evictedThroughSeq) {
      startIdx -= 1;
    } else {
      break;
    }
  }
  return {
    events: sorted.slice(startIdx),
    truncatedByGap: startIdx > 0,
  };
}

export interface SwarmActivityControllerOptions {
  readonly workspaceId: string;
  readonly rootCommanderId: string;
  readonly transport: SwarmActivityTransport;
  readonly coalesceDelayMs?: number;
  readonly pageSize?: number;
  readonly reconnectDelaysMs?: readonly number[];
  readonly catchupRetryDelaysMs?: readonly number[];
  readonly timers?: SwarmActivityTimerApi;
}

/**
 * Headless incremental Swarm board + activity stream store.
 *
 * Key guarantees:
 * - Never calls full `team.workspace_state`; uses `getSwarmBoardDetailRpc` for
 *   initial load / resync and `getSwarmChangesRpc` / `getSwarmEventsRpc` for
 *   incremental sync and pagination.
 * - Retains a 350ms coalescer (single-shot `setTimeout` only, zero periodic
 *   polling timers) over `team.swarm_updates` bursts.
 * - Separates `consumedSeq` from server head `latestEventSeq` so multi-page
 *   incremental sync strictly advances page-by-page via `nextAfterSeq` without
 *   skipping intermediate pages or downgrading a queued full refresh.
 * - Commits full loads atomically against the committed run snapshot and
 *   catches up board+events from `board_detail`'s own cursor baseline.
 * - Uses an independent `historyEpoch` token for unfiltered `loadOlder()`
 *   pagination so live incremental syncs never stall pagination and active
 *   filters never pollute the full history cursor.
 * - Surfaces honest subscription state (`connected`/`reconnecting`/`disconnected`)
 *   with bounded single-shot reconnect on `onClosed`, manual-refresh resubscribe,
 *   and post-reconnect catch-up from `consumedSeq`.
 * - Restartable across `setVisible(false)` / `setVisible(true)` for React
 *   Strict Mode double-mount/unmount cycles.
 */
export class SwarmActivityController {
  private readonly workspaceId: string;
  private readonly rootCommanderId: string;
  private readonly transport: SwarmActivityTransport;
  private readonly coalesceDelayMs: number;
  private readonly pageSize: number;
  private readonly reconnectDelaysMs: readonly number[];
  private readonly catchupRetryDelaysMs: readonly number[];
  private readonly timers: SwarmActivityTimerApi;

  private listeners = new Set<() => void>();
  private disposed = false;
  private visible = false;

  private unsubscribeUpdates: (() => void) | null = null;
  private subscriptionToken = 0;
  private subscriptionConfirmed = false;
  private awaitingSubscriptionCatchup = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private catchupRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private catchupRetryAttempt = 0;
  private pendingCatchupKind: "incremental" | "full" = "incremental";

  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingFullResync = false;
  private pendingIncremental = false;
  private announcedStateVersion = 0;
  private announcedHead: {
    readonly runId: string;
    readonly generation: number;
    readonly eventSeq: number;
    readonly revision: number;
    readonly forceFull: boolean;
    readonly stateDirtyVersion: number;
    readonly allowGenerationReset: boolean;
  } | null = null;

  private requestEpoch = 0;
  private historyEpoch = 0;
  private briefMutationSeq = 0;
  private committedRunFloor: {
    readonly runId: string;
    readonly generation: number;
    readonly minRevision: number;
    readonly mutationSeq: number;
  } | null = null;
  private syncInFlight = false;
  private queuedSyncAfterFlight: "none" | "incremental" | "full" = "none";

  private snapshot: SwarmActivitySnapshot = {
    board: null,
    agentTitlesById: EMPTY_SWARM_AGENT_TITLES,
    events: [],
    filteredEvents: [],
    loading: false,
    syncing: false,
    loadingOlder: false,
    error: null,
    hasMoreOlder: false,
    nextBeforeSeq: null,
    consumedSeq: 0,
    latestEventSeq: 0,
    latestSeq: 0,
    evictedThroughSeq: 0,
    needsResync: false,
    subscribed: false,
    subscriptionState: "disconnected",
    filter: { taskId: null, kind: null },
  };

  constructor(options: SwarmActivityControllerOptions) {
    this.workspaceId = options.workspaceId;
    this.rootCommanderId = options.rootCommanderId;
    this.transport = options.transport;
    this.coalesceDelayMs =
      options.coalesceDelayMs ?? SWARM_ACTIVITY_COALESCE_DELAY_MS;
    this.pageSize = options.pageSize ?? DEFAULT_SWARM_EVENT_PAGE;
    this.reconnectDelaysMs =
      options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    this.catchupRetryDelaysMs =
      options.catchupRetryDelaysMs ?? DEFAULT_CATCHUP_RETRY_DELAYS_MS;
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle),
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): SwarmActivitySnapshot => {
    return this.snapshot;
  };

  private emit(patch: Partial<SwarmActivitySnapshot>): void {
    const nextEvents = patch.events ?? this.snapshot.events;
    const nextFilter = patch.filter ?? this.snapshot.filter;
    const shouldRecomputeFiltered =
      patch.events !== undefined || patch.filter !== undefined;
    const nextFiltered = shouldRecomputeFiltered
      ? filterSwarmEvents(nextEvents, nextFilter)
      : this.snapshot.filteredEvents;

    const nextConsumed = patch.consumedSeq ?? this.snapshot.consumedSeq;
    const nextLatestEvent = Math.max(
      patch.latestEventSeq ?? this.snapshot.latestEventSeq,
      nextConsumed,
    );

    this.snapshot = {
      ...this.snapshot,
      ...patch,
      events: nextEvents,
      filter: nextFilter,
      filteredEvents: nextFiltered,
      consumedSeq: nextConsumed,
      latestEventSeq: nextLatestEvent,
      latestSeq: patch.latestSeq ?? nextConsumed,
    };

    for (const listener of this.listeners) {
      listener();
    }
  }

  setVisible(nextVisible: boolean): void {
    if (this.disposed) return;
    if (this.visible === nextVisible) return;
    this.visible = nextVisible;

    if (!nextVisible) {
      this.teardownSubscriptionAndTimers();
      // Invalidate any in-flight live/history responses while hidden so late
      // arrivals cannot mutate state; controller remains restartable.
      this.requestEpoch += 1;
      this.historyEpoch += 1;
      this.syncInFlight = false;
      this.queuedSyncAfterFlight = "none";
      this.emit({
        subscribed: false,
        subscriptionState: "disconnected",
        loading: false,
        syncing: false,
        loadingOlder: false,
      });
      return;
    }

    this.reconnectAttempt = 0;
    this.ensureSubscription({
      isReconnect: false,
      skipSyncImmediateCatchup: true,
    });
    if (!this.snapshot.board) {
      void this.loadFull({ showLoading: true });
    } else if (this.snapshot.needsResync) {
      void this.loadFull({ showLoading: false });
    } else {
      void this.syncIncremental();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.visible = false;
    this.requestEpoch += 1;
    this.historyEpoch += 1;
    this.syncInFlight = false;
    this.queuedSyncAfterFlight = "none";
    this.announcedHead = null;
    this.teardownSubscriptionAndTimers();
    this.listeners.clear();
  }

  setFilter(next: Partial<SwarmActivityFilter>): void {
    if (this.disposed) return;
    const merged: SwarmActivityFilter = {
      taskId:
        next.taskId !== undefined
          ? next.taskId?.trim() || null
          : this.snapshot.filter.taskId,
      kind: next.kind !== undefined ? next.kind : this.snapshot.filter.kind,
    };
    if (
      merged.taskId === this.snapshot.filter.taskId &&
      merged.kind === this.snapshot.filter.kind
    ) {
      return;
    }
    this.emit({ filter: merged });
  }

  /**
   * Optimistically applies a Brief decision receipt after validating
   * `(runId, generation, revision)`.
   *
   * - Applies the authoritative `boardStatus` returned by Wave 5A immediately
   *   (e.g., cancelled empty runs transition to `completed` without waiting
   *   for a follow-up RPC).
   * - Advances a monotonic per-run revision/mutation fence so any earlier
   *   in-flight `loadFull` cannot roll back the Brief confirmation/cancellation.
   * - NEVER advances `consumedSeq` or `board.eventSeq`, so the subsequent
   *   incremental catch-up still consumes the `brief` and `run_status_changed`
   *   audit events written by the decision.
   */
  applyExternalBoardPatch(patch: {
    readonly runId?: string;
    readonly generation?: number;
    readonly revision?: number;
    readonly eventSeq?: number;
    readonly brief?: WorkspaceSwarmBoardSummary["brief"];
    readonly boardStatus?: WorkspaceSwarmBoardSummary["status"];
  }): void {
    if (this.disposed) return;
    const board = this.snapshot.board;
    if (!board) return;
    if (patch.runId !== undefined && patch.runId !== board.runId) {
      return;
    }
    if (
      patch.generation !== undefined &&
      patch.generation !== board.generation
    ) {
      return;
    }
    if (typeof patch.revision === "number" && patch.revision < board.revision) {
      return;
    }

    const nextRevision =
      typeof patch.revision === "number"
        ? Math.max(board.revision, patch.revision)
        : board.revision;
    const reportedEventSeq =
      typeof patch.eventSeq === "number"
        ? Math.max(this.snapshot.latestEventSeq, patch.eventSeq)
        : this.snapshot.latestEventSeq;

    this.briefMutationSeq += 1;
    const existingFloorRev =
      this.committedRunFloor &&
      this.committedRunFloor.runId === board.runId &&
      this.committedRunFloor.generation === board.generation
        ? this.committedRunFloor.minRevision
        : 0;
    this.committedRunFloor = {
      runId: board.runId,
      generation: board.generation,
      minRevision: Math.max(existingFloorRev, nextRevision),
      mutationSeq: this.briefMutationSeq,
    };

    this.emit({
      board: {
        ...board,
        status: patch.boardStatus ?? board.status,
        revision: nextRevision,
        brief: patch.brief !== undefined ? patch.brief : board.brief,
      },
      latestEventSeq: reportedEventSeq,
    });
  }

  /**
   * Typed alias for applying an authoritative Brief decision receipt from
   * `decideSwarmBriefRpc`.
   */
  applyBriefDecision(receipt: {
    readonly runId: string;
    readonly generation: number;
    readonly revision: number;
    readonly eventSeq: number;
    readonly brief: WorkspaceSwarmBoardSummary["brief"];
    readonly boardStatus?: WorkspaceSwarmBoardSummary["status"];
  }): void {
    this.applyExternalBoardPatch(receipt);
  }

  async refreshFull(): Promise<void> {
    if (this.disposed) return;
    this.clearCatchupRetryTimer();
    this.catchupRetryAttempt = 0;
    // If the subscription was previously dropped while visible, re-establish it
    // on manual refresh and reset backoff attempts. For async `ready` handles,
    // `onReady` will ALWAYS trigger a post-confirmation catch-up before marking
    // the connection `"connected"`.
    if (this.visible && !this.unsubscribeUpdates) {
      this.clearReconnectTimer();
      this.reconnectAttempt = 0;
      this.ensureSubscription({
        isReconnect: true,
        skipSyncImmediateCatchup: true,
      });
    }
    await this.loadFull({ showLoading: this.snapshot.board === null });
  }

  async loadFull(options?: {
    readonly showLoading?: boolean;
    readonly attempt?: number;
  }): Promise<void> {
    if (this.disposed) return;
    const showLoading = options?.showLoading ?? false;
    const attempt = options?.attempt ?? 0;
    this.clearCoalesceTimer();
    this.pendingFullResync = false;
    this.pendingIncremental = false;

    const epoch = ++this.requestEpoch;
    const startBriefMutationSeq = this.briefMutationSeq;
    const startAnnouncedHead = this.announcedHead;
    const stateVersionAtStart = this.announcedStateVersion;
    this.syncInFlight = true;
    this.queuedSyncAfterFlight = "none";
    let loadSucceeded = false;

    this.emit({
      loading: showLoading ? true : this.snapshot.loading,
      syncing: true,
      error: null,
    });

    try {
      const detail = await this.transport.getBoardDetail({
        workspaceId: this.workspaceId,
        rootCommanderId: this.rootCommanderId,
      });

      if (this.disposed || epoch !== this.requestEpoch) {
        return;
      }

      if (detail.ok === false) {
        this.emit({
          loading: false,
          syncing: false,
          error: detail.error ?? "Failed to load Swarm board",
        });
        return;
      }

      if (!detail.found || !detail.board) {
        this.historyEpoch += 1;
        this.committedRunFloor = null;
        if (this.announcedHead === startAnnouncedHead) {
          this.announcedHead = null;
        }
        this.emit({
          board: null,
          agentTitlesById: EMPTY_SWARM_AGENT_TITLES,
          events: [],
          loading: false,
          syncing: false,
          loadingOlder: false,
          error: null,
          hasMoreOlder: false,
          nextBeforeSeq: null,
          consumedSeq: 0,
          latestEventSeq: 0,
          latestSeq: 0,
          evictedThroughSeq: 0,
          needsResync: false,
        });
        loadSucceeded = true;
        return;
      }

      const detailBoard = detail.board;
      const detailSeq = detailBoard.eventSeq ?? 0;
      const detailRev = detailBoard.revision;

      const eventsResult = await this.transport.getEvents({
        workspaceId: this.workspaceId,
        rootCommanderId: this.rootCommanderId,
        runId: detailBoard.runId,
        generation: detailBoard.generation,
        limit: this.pageSize,
      });

      if (this.disposed || epoch !== this.requestEpoch) {
        return;
      }

      // Check run-fence failure / needsResync BEFORE publishing anything.
      // Never commit a stale `detailBoard` when `getEvents` reports resync or failure.
      const eventsRunMismatch =
        eventsResult.runId !== detailBoard.runId ||
        eventsResult.generation !== detailBoard.generation;
      if (eventsResult.needsResync || eventsRunMismatch) {
        if (attempt < MAX_FULL_LOAD_RESYNC_ATTEMPTS) {
          this.syncInFlight = false;
          await this.loadFull({
            showLoading,
            attempt: attempt + 1,
          });
          return;
        }
        this.emit({
          loading: false,
          syncing: false,
          needsResync: true,
          error:
            eventsResult.error ??
            "Swarm run changed during full refresh; resync required",
        });
        return;
      }

      if (!eventsResult.ok) {
        this.emit({
          loading: false,
          syncing: false,
          needsResync: true,
          error: eventsResult.error ?? "Failed to load Swarm events",
        });
        return;
      }

      // Start from board_detail's authoritative baseline (revision, eventSeq).
      let workingBoard: WorkspaceSwarmBoardSummary = detailBoard;
      let workingConsumedSeq = detailSeq;
      let workingLatestEventSeq = Math.max(detailSeq, eventsResult.eventSeq);
      let workingEvictedThrough = Math.max(
        detailBoard.evictedThroughSeq ?? 0,
        eventsResult.evictedThroughSeq,
      );
      const catchupEvents: SwarmEvent[] = [];
      const catchupTitleDeltas: SwarmAgentTitleDeltaEntry[] = [];

      // If events moved ahead while board_detail and getEvents were in flight,
      // catch up board + events strictly from detailSeq until completely caught
      // up (`hasMore === false`). NEVER publish a torn intermediate snapshot
      // where `revision`/`counts` are ahead of `tasks`!
      if (
        eventsResult.revision > detailRev ||
        eventsResult.eventSeq > detailSeq
      ) {
        let cursor = detailSeq;
        let pages = 0;
        let catchupComplete = false;
        let retryRequired = false;
        let catchupError: string | null = null;

        while (pages < MAX_FULL_LOAD_CATCHUP_PAGES) {
          pages += 1;
          let delta: SwarmChangesOutput;
          try {
            delta = await this.transport.getChanges({
              workspaceId: this.workspaceId,
              rootCommanderId: this.rootCommanderId,
              runId: detailBoard.runId,
              generation: detailBoard.generation,
              afterSeq: cursor,
              limit: this.pageSize,
            });
          } catch (err) {
            catchupError = err instanceof Error ? err.message : String(err);
            break;
          }

          if (this.disposed || epoch !== this.requestEpoch) {
            return;
          }

          // Check needsResync & run identity BEFORE `!delta.ok` so run switches
          // returning `{ ok: false, needsResync: true }` trigger clean retry.
          const deltaRunMismatch =
            delta.runId !== detailBoard.runId ||
            delta.generation !== detailBoard.generation;
          if (delta.needsResync || (delta.ok && deltaRunMismatch)) {
            retryRequired = true;
            catchupError =
              delta.error ?? "Swarm state requires resync during catch-up";
            break;
          }

          if (!delta.ok) {
            catchupError = delta.error ?? "Failed to catch up Swarm changes";
            break;
          }

          const prevWorkingRev = workingBoard.revision;
          const prevWorkingSeq = workingBoard.eventSeq ?? 0;
          const deltaPageMaxSeq = getLatestSeq(delta.events, 0);
          const deltaIncomingMaxSeq = Math.max(delta.eventSeq, deltaPageMaxSeq);
          const passesCatchupDeltaGuard =
            delta.revision > prevWorkingRev ||
            (delta.revision === prevWorkingRev &&
              deltaIncomingMaxSeq >= prevWorkingSeq);

          const updatedBoard = applySwarmChangesToBoard(workingBoard, delta);
          if (updatedBoard) {
            workingBoard = updatedBoard;
          }
          if (passesCatchupDeltaGuard) {
            const deltaWithTitles = delta as SwarmChangesOutput &
              WithOptionalAgentTitles;
            if (
              (deltaWithTitles.agentTitles &&
                deltaWithTitles.agentTitles.length > 0) ||
              (deltaWithTitles.removedAgentTitleIds &&
                deltaWithTitles.removedAgentTitleIds.length > 0)
            ) {
              catchupTitleDeltas.push({
                incoming: deltaWithTitles.agentTitles,
                removedIds: deltaWithTitles.removedAgentTitleIds,
              });
            }
          }
          if (delta.events.length > 0) {
            catchupEvents.push(...delta.events);
          }
          workingEvictedThrough = Math.max(
            workingEvictedThrough,
            delta.evictedThroughSeq ?? 0,
          );
          const pageMaxSeq = getLatestSeq(delta.events, cursor);
          const nextCursor = delta.hasMore
            ? Math.max(cursor, delta.nextAfterSeq, pageMaxSeq)
            : Math.max(cursor, delta.nextAfterSeq, delta.eventSeq, pageMaxSeq);
          workingConsumedSeq = Math.max(workingConsumedSeq, nextCursor);
          workingLatestEventSeq = Math.max(
            workingLatestEventSeq,
            delta.eventSeq,
            workingConsumedSeq,
          );

          if (!delta.hasMore) {
            catchupComplete = true;
            break;
          }
          if (nextCursor <= cursor) {
            // Non-advancing cursor -> do not publish torn state; retry fresh detail.
            retryRequired = true;
            catchupError = "Swarm catch-up cursor stalled; resync required";
            break;
          }
          cursor = nextCursor;
        }

        if (!catchupComplete) {
          // Exceeded MAX_FULL_LOAD_CATCHUP_PAGES (still hasMore) or needsResync:
          // Retry with a fresh `getBoardDetail` up to MAX_FULL_LOAD_RESYNC_ATTEMPTS
          // so we never commit torn "stale tasks + newer revision/counts".
          const budgetExceeded = !catchupError && !retryRequired;
          if (
            (retryRequired || budgetExceeded) &&
            attempt < MAX_FULL_LOAD_RESYNC_ATTEMPTS
          ) {
            this.syncInFlight = false;
            await this.loadFull({
              showLoading,
              attempt: attempt + 1,
            });
            return;
          }
          this.emit({
            loading: false,
            syncing: false,
            needsResync: true,
            error:
              catchupError ??
              "Swarm catch-up exceeded pagination budget; resync required",
          });
          return;
        }
      }

      // Guard against stale full-load overwriting a newer Brief decision receipt
      // or higher revision/generation already committed while this load was in flight.
      const committedBoard = this.snapshot.board;
      const isSameCommittedRun =
        committedBoard !== null &&
        committedBoard.runId === detailBoard.runId &&
        committedBoard.generation === detailBoard.generation;

      if (
        committedBoard !== null &&
        committedBoard.runId === detailBoard.runId &&
        detailBoard.generation < committedBoard.generation
      ) {
        this.emit({ loading: false, syncing: false });
        return;
      }

      if (isSameCommittedRun && committedBoard !== null) {
        const floorMatchesRun =
          this.committedRunFloor !== null &&
          this.committedRunFloor.runId === detailBoard.runId &&
          this.committedRunFloor.generation === detailBoard.generation;
        const minAllowedRev = Math.max(
          committedBoard.revision,
          floorMatchesRun ? this.committedRunFloor!.minRevision : 0,
        );
        const staleAgainstBrief =
          workingBoard.revision < minAllowedRev ||
          (this.briefMutationSeq !== startBriefMutationSeq &&
            workingBoard.revision <= committedBoard.revision);
        // Same-revision peer_wake events advance eventSeq without bumping
        // board.revision. Never let an older in-flight full-load regress
        // consumedSeq or drop newer peer_wake events.
        const staleAgainstSeq =
          workingBoard.revision === committedBoard.revision &&
          workingConsumedSeq < this.snapshot.consumedSeq;
        if (staleAgainstBrief || staleAgainstSeq) {
          this.emit({ loading: false, syncing: false });
          if (
            this.snapshot.latestEventSeq > this.snapshot.consumedSeq ||
            this.briefMutationSeq !== startBriefMutationSeq ||
            this.awaitingSubscriptionCatchup
          ) {
            this.queueSync("incremental");
          }
          return;
        }
      }

      let historyInvalidated = !isSameCommittedRun;
      if (!isSameCommittedRun) {
        this.historyEpoch += 1;
        this.committedRunFloor = null;
      }

      // Keep only events at or below workingConsumedSeq so events & board
      // state are atomically aligned at workingConsumedSeq.
      const baseIncomingEvents = eventsResult.events.filter(
        (ev) => ev.seq <= workingConsumedSeq,
      );
      const incomingAll =
        catchupEvents.length > 0
          ? [...baseIncomingEvents, ...catchupEvents]
          : baseIncomingEvents;

      const incomingContiguous = extractLatestContiguousEvents(
        incomingAll,
        workingEvictedThrough,
      );
      const incomingSegment = incomingContiguous.events;
      const incomingMinSeq = getOldestSeq(incomingSegment);

      let mergedEvents: readonly SwarmEvent[];
      let nextEvictedThrough = workingEvictedThrough;
      let nextHasMoreOlder: boolean;
      let nextBeforeSeq: number | null;

      if (isSameCommittedRun && this.snapshot.events.length > 0) {
        const existingValid = this.snapshot.events.filter(
          (ev) => ev.seq > workingEvictedThrough,
        );
        const existingMaxSeq = getLatestSeq(existingValid, 0);
        const existingMinSeq = getOldestSeq(existingValid);

        // Continuity check (R2-P1-5): only merge existing older events with the
        // new full-load window when they overlap or touch without an un-evicted gap!
        const hasUnEvictedGap =
          existingValid.length > 0 &&
          incomingMinSeq !== null &&
          existingMaxSeq < incomingMinSeq - 1 &&
          incomingMinSeq - 1 > workingEvictedThrough;

        if (hasUnEvictedGap) {
          // Do NOT stitch `[1..40]` + `[101..140]` with a hidden hole (`41..100`).
          // Keep the latest contiguous window (`101..140`), point pagination at `101`,
          // and invalidate any in-flight `loadOlder()` from the old window along
          // with its `loadingOlder` flag (Wave 6B P1-2).
          this.historyEpoch += 1;
          historyInvalidated = true;
          mergedEvents = incomingSegment;
          nextHasMoreOlder =
            incomingMinSeq !== null && incomingMinSeq > nextEvictedThrough + 1;
          nextBeforeSeq = nextHasMoreOlder ? incomingMinSeq : null;
        } else {
          if (existingValid.length === 0) {
            // All previously held events were evicted; invalidate any stale
            // in-flight `loadOlder()` cursor and reset `loadingOlder`.
            this.historyEpoch += 1;
            historyInvalidated = true;
          }
          const mergedWindow = mergeSwarmEvents(
            {
              serverId: this.workspaceId,
              rootCommanderId: this.rootCommanderId,
              runId: detailBoard.runId,
              generation: detailBoard.generation,
              evictedThroughSeq: this.snapshot.evictedThroughSeq,
              events: existingValid,
            },
            {
              serverId: this.workspaceId,
              rootCommanderId: this.rootCommanderId,
              runId: detailBoard.runId,
              generation: detailBoard.generation,
              evictedThroughSeq: workingEvictedThrough,
              events: incomingSegment,
            },
          );
          mergedEvents = mergedWindow.events;
          nextEvictedThrough = Math.max(
            workingEvictedThrough,
            mergedWindow.evictedThroughSeq,
          );
          const mergedOldestSeq = getOldestSeq(mergedEvents);
          const keptOlderThanIncoming =
            existingMinSeq !== null &&
            (incomingMinSeq === null || existingMinSeq < incomingMinSeq);

          if (keptOlderThanIncoming) {
            nextHasMoreOlder =
              this.snapshot.hasMoreOlder &&
              (mergedOldestSeq === null ||
                mergedOldestSeq > nextEvictedThrough + 1);
            nextBeforeSeq = nextHasMoreOlder
              ? (this.snapshot.nextBeforeSeq ?? mergedOldestSeq)
              : null;
          } else {
            nextHasMoreOlder =
              (eventsResult.hasMore || incomingContiguous.truncatedByGap) &&
              (mergedOldestSeq === null ||
                mergedOldestSeq > nextEvictedThrough + 1);
            nextBeforeSeq = nextHasMoreOlder
              ? incomingContiguous.truncatedByGap
                ? mergedOldestSeq
                : (eventsResult.nextBeforeSeq ?? mergedOldestSeq)
              : null;
          }
        }
      } else {
        mergedEvents = incomingSegment;
        const oldestSeq = getOldestSeq(mergedEvents);
        nextHasMoreOlder =
          (eventsResult.hasMore || incomingContiguous.truncatedByGap) &&
          (oldestSeq === null || oldestSeq > nextEvictedThrough + 1);
        nextBeforeSeq = nextHasMoreOlder
          ? incomingContiguous.truncatedByGap
            ? oldestSeq
            : (eventsResult.nextBeforeSeq ?? oldestSeq)
          : null;
      }

      const committedNextBoard: WorkspaceSwarmBoardSummary = {
        ...workingBoard,
        eventSeq: workingConsumedSeq,
        evictedThroughSeq: nextEvictedThrough,
      };

      this.reconcileAnnouncedHeadAfterCommit(
        committedNextBoard,
        workingConsumedSeq,
        true,
        stateVersionAtStart,
      );

      const detailBoardWithTitles = detailBoard as WorkspaceSwarmBoardSummary &
        WithOptionalAgentTitles;
      // Full reload title reconciliation (R2 P2-7 / R3-2-P2-7):
      // 1. Reconcile the full-load baseline from `detailBoard` (clearing old run
      //    titles on run change, or pruning stale unreferenced keys when
      //    `agentTitlesAuthoritative === true` on same-run reload).
      // 2. Sequentially apply every catch-up page's `agentTitles` writes and
      //    `removedAgentTitleIds` deletions in exact page order so deletions
      //    emitted during catch-up (e.g. rev 1 -> rev 2) are never lost from
      //    `agentTitlesById` or lingering in historical events.
      const nextAgentTitles = reconcileSwarmFullLoadAgentTitles({
        existing: this.snapshot.agentTitlesById,
        baselineIncoming: detailBoardWithTitles.agentTitles,
        baselineRemovedIds: detailBoardWithTitles.removedAgentTitleIds,
        baselineAuthoritative:
          detailBoardWithTitles.agentTitlesAuthoritative === true,
        resetAll: !isSameCommittedRun,
        referencedAgentIds: collectReferencedSwarmAgentIds(
          committedNextBoard,
          mergedEvents,
        ),
        catchupDeltas: catchupTitleDeltas,
      });

      this.emit({
        board: committedNextBoard,
        agentTitlesById: nextAgentTitles,
        events: mergedEvents,
        loading: false,
        syncing: false,
        loadingOlder: historyInvalidated ? false : this.snapshot.loadingOlder,
        error: null,
        hasMoreOlder: nextHasMoreOlder,
        nextBeforeSeq,
        consumedSeq: workingConsumedSeq,
        latestEventSeq: Math.max(
          workingLatestEventSeq,
          workingConsumedSeq,
          this.getAnnouncedSeqForBoard(committedNextBoard),
        ),
        latestSeq: workingConsumedSeq,
        evictedThroughSeq: nextEvictedThrough,
        needsResync: false,
      });
      loadSucceeded = true;
    } catch (err) {
      if (this.disposed || epoch !== this.requestEpoch) {
        return;
      }
      this.emit({
        loading: false,
        syncing: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (!this.disposed && epoch === this.requestEpoch) {
        this.syncInFlight = false;
        if (this.queuedSyncAfterFlight !== "none") {
          this.drainQueuedSync();
        } else {
          const announcedPending = this.resolvePendingAnnouncedCatchupKind();
          if (loadSucceeded && announcedPending === "none") {
            this.awaitingSubscriptionCatchup = false;
            this.catchupRetryAttempt = 0;
            this.clearCatchupRetryTimer();
            this.finalizeConnectedIfReady();
          } else if (loadSucceeded && announcedPending !== "none") {
            if (this.unsubscribeUpdates) {
              this.scheduleCatchupRetry(announcedPending);
            }
          } else if (
            this.unsubscribeUpdates &&
            (this.awaitingSubscriptionCatchup || announcedPending !== "none")
          ) {
            const retryKind =
              this.snapshot.needsResync ||
              announcedPending === "full" ||
              !this.snapshot.board
                ? "full"
                : announcedPending === "incremental"
                  ? "incremental"
                  : "full";
            this.scheduleCatchupRetry(retryKind);
          }
        }
      }
    }
  }

  async syncIncremental(): Promise<void> {
    if (this.disposed) return;
    const board = this.snapshot.board;
    if (!board) {
      await this.loadFull({ showLoading: true });
      return;
    }

    if (this.syncInFlight) {
      this.queueSync("incremental");
      return;
    }

    const epoch = ++this.requestEpoch;
    this.syncInFlight = true;
    const afterSeq = this.snapshot.consumedSeq;
    const stateVersionAtStart = this.announcedStateVersion;
    let syncSucceeded = false;

    this.emit({ syncing: true, error: null });

    try {
      const delta = await this.transport.getChanges({
        workspaceId: this.workspaceId,
        rootCommanderId: this.rootCommanderId,
        runId: board.runId,
        generation: board.generation,
        afterSeq,
        limit: this.pageSize,
      });

      if (this.disposed || epoch !== this.requestEpoch) {
        return;
      }

      // Check needsResync & run identity BEFORE `!delta.ok` so run-switch errors
      // returning `{ ok: false, needsResync: true }` immediately trigger full reload.
      const runMismatch =
        delta.runId !== board.runId || delta.generation !== board.generation;
      if (delta.needsResync || (delta.ok && runMismatch)) {
        this.syncInFlight = false;
        this.emit({ syncing: false, needsResync: true });
        await this.loadFull({ showLoading: false });
        return;
      }

      if (!delta.ok) {
        this.emit({
          syncing: false,
          error: delta.error ?? "Failed to sync Swarm changes",
        });
        return;
      }

      const floorMatchesRun =
        this.committedRunFloor !== null &&
        this.committedRunFloor.runId === board.runId &&
        this.committedRunFloor.generation === board.generation;
      const skipBoardRegression =
        floorMatchesRun &&
        delta.revision < this.committedRunFloor!.minRevision;
      const currentBoardSnapshot = this.snapshot.board;
      const currentSeq = currentBoardSnapshot?.eventSeq ?? 0;
      const pageMaxSeqForGuard = getLatestSeq(delta.events, afterSeq);
      const incomingMaxSeqForGuard = Math.max(delta.eventSeq, pageMaxSeqForGuard);
      const passesBoardRevisionGuard =
        !skipBoardRegression &&
        currentBoardSnapshot !== null &&
        delta.runId === currentBoardSnapshot.runId &&
        delta.generation === currentBoardSnapshot.generation &&
        (delta.revision > currentBoardSnapshot.revision ||
          (delta.revision === currentBoardSnapshot.revision &&
            incomingMaxSeqForGuard >= currentSeq));
      const nextBoard = skipBoardRegression
        ? this.snapshot.board
        : applySwarmChangesToBoard(this.snapshot.board, delta);
      const nextEvictedThrough = Math.max(
        this.snapshot.evictedThroughSeq,
        delta.evictedThroughSeq ?? 0,
      );

      let nextEvents: readonly SwarmEvent[];
      if (delta.events.length > 0) {
        const mergedDeltaWindow = mergeSwarmEvents(
          {
            serverId: this.workspaceId,
            rootCommanderId: this.rootCommanderId,
            runId: board.runId,
            generation: board.generation,
            evictedThroughSeq: this.snapshot.evictedThroughSeq,
            events: this.snapshot.events,
          },
          {
            serverId: this.workspaceId,
            rootCommanderId: this.rootCommanderId,
            runId: board.runId,
            generation: board.generation,
            evictedThroughSeq: nextEvictedThrough,
            events: delta.events,
          },
        );
        nextEvents = mergedDeltaWindow.events;
      } else if (nextEvictedThrough > this.snapshot.evictedThroughSeq) {
        // Apply eviction watermark even on empty event pages so evicted entries are pruned.
        nextEvents = this.snapshot.events.filter(
          (ev) => ev.seq > nextEvictedThrough,
        );
      } else {
        nextEvents = this.snapshot.events;
      }

      const pageMaxSeq = getLatestSeq(delta.events, afterSeq);
      const nextConsumedSeq = delta.hasMore
        ? Math.max(afterSeq, delta.nextAfterSeq, pageMaxSeq)
        : Math.max(afterSeq, delta.nextAfterSeq, delta.eventSeq, pageMaxSeq);
      const nextLatestEventSeq = Math.max(
        this.snapshot.latestEventSeq,
        delta.eventSeq,
        nextConsumedSeq,
        this.getAnnouncedSeqForBoard(nextBoard),
      );

      const oldestSeq = getOldestSeq(nextEvents);
      const nextHasMoreOlder =
        this.snapshot.hasMoreOlder &&
        (oldestSeq === null || oldestSeq > nextEvictedThrough + 1);
      const nextBeforeSeq = nextHasMoreOlder
        ? (this.snapshot.nextBeforeSeq ?? oldestSeq)
        : null;

      if (nextBoard) {
        this.reconcileAnnouncedHeadAfterCommit(
          nextBoard,
          nextConsumedSeq,
          false,
          delta.hasMore ? 0 : stateVersionAtStart,
        );
      }

      const deltaWithTitles = delta as SwarmChangesOutput &
        WithOptionalAgentTitles;
      let nextAgentTitles = this.snapshot.agentTitlesById;
      if (passesBoardRevisionGuard) {
        // Incremental deltas NEVER replace the full title map (which would wipe
        // titles for retained older history pages); merge incoming and delete
        // explicitly removed IDs only.
        nextAgentTitles = reconcileSwarmAgentTitles({
          existing: this.snapshot.agentTitlesById,
          incoming: deltaWithTitles.agentTitles,
          removedIds: deltaWithTitles.removedAgentTitleIds,
          authoritative: false,
          resetAll: false,
        });
      }

      this.emit({
        board: nextBoard,
        agentTitlesById: nextAgentTitles,
        events: nextEvents,
        syncing: false,
        consumedSeq: nextConsumedSeq,
        latestEventSeq: nextLatestEventSeq,
        latestSeq: nextConsumedSeq,
        evictedThroughSeq: nextEvictedThrough,
        hasMoreOlder: nextHasMoreOlder,
        nextBeforeSeq,
        needsResync: false,
      });

      // If more incremental pages remain immediately behind, chain a follow-up
      // incremental pull without downgrading any already-queued full refresh.
      if (delta.hasMore) {
        if (nextConsumedSeq > afterSeq) {
          this.queueSync("incremental");
        } else {
          this.emit({ needsResync: true });
        }
      } else {
        syncSucceeded = true;
      }
    } catch (err) {
      if (this.disposed || epoch !== this.requestEpoch) {
        return;
      }
      this.emit({
        syncing: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (!this.disposed && epoch === this.requestEpoch) {
        this.syncInFlight = false;
        if (this.queuedSyncAfterFlight !== "none") {
          this.drainQueuedSync();
        } else {
          const announcedPending = this.resolvePendingAnnouncedCatchupKind();
          if (syncSucceeded && announcedPending === "none") {
            this.awaitingSubscriptionCatchup = false;
            this.catchupRetryAttempt = 0;
            this.clearCatchupRetryTimer();
            this.finalizeConnectedIfReady();
          } else if (syncSucceeded && announcedPending !== "none") {
            if (this.unsubscribeUpdates) {
              this.scheduleCatchupRetry(announcedPending);
            }
          } else if (
            this.unsubscribeUpdates &&
            (this.awaitingSubscriptionCatchup || announcedPending !== "none")
          ) {
            const retryKind =
              this.snapshot.needsResync || announcedPending === "full"
                ? "full"
                : "incremental";
            this.scheduleCatchupRetry(retryKind);
          }
        }
      }
    }
  }

  /**
   * Loads an older page of unfiltered journal history using a token independent
   * of live `requestEpoch`, so concurrent incremental syncs never stall pagination
   * and active client filters never pollute the full history cursor.
   */
  async loadOlder(): Promise<void> {
    if (this.disposed) return;
    const board = this.snapshot.board;
    if (!board || this.snapshot.loadingOlder || !this.snapshot.hasMoreOlder) {
      return;
    }

    const beforeSeq =
      this.snapshot.nextBeforeSeq ?? getOldestSeq(this.snapshot.events);
    if (beforeSeq === null || beforeSeq <= 1) {
      this.emit({ hasMoreOlder: false, nextBeforeSeq: null });
      return;
    }

    const histToken = ++this.historyEpoch;
    const targetRunId = board.runId;
    const targetGeneration = board.generation;
    this.emit({ loadingOlder: true, error: null });

    try {
      const result = await this.transport.getEvents({
        workspaceId: this.workspaceId,
        rootCommanderId: this.rootCommanderId,
        runId: targetRunId,
        generation: targetGeneration,
        beforeSeq,
        limit: this.pageSize,
      });

      const currentBoard = this.snapshot.board;
      if (
        this.disposed ||
        histToken !== this.historyEpoch ||
        !currentBoard ||
        currentBoard.runId !== targetRunId ||
        currentBoard.generation !== targetGeneration
      ) {
        return;
      }

      if (!result.ok) {
        this.emit({
          loadingOlder: false,
          error: result.error ?? "Failed to load older Swarm events",
        });
        return;
      }

      const mergedWindow = mergeSwarmEvents(
        {
          serverId: this.workspaceId,
          rootCommanderId: this.rootCommanderId,
          runId: targetRunId,
          generation: targetGeneration,
          evictedThroughSeq: this.snapshot.evictedThroughSeq,
          events: this.snapshot.events,
        },
        {
          serverId: this.workspaceId,
          rootCommanderId: this.rootCommanderId,
          runId: targetRunId,
          generation: targetGeneration,
          evictedThroughSeq: result.evictedThroughSeq,
          events: result.events,
        },
      );
      const merged = mergedWindow.events;
      const oldestSeq = getOldestSeq(merged);
      const nextEvicted = Math.max(
        this.snapshot.evictedThroughSeq,
        mergedWindow.evictedThroughSeq,
      );
      const nextHasMoreOlder =
        result.hasMore &&
        (oldestSeq === null || oldestSeq > nextEvicted + 1);

      this.emit({
        events: merged,
        loadingOlder: false,
        hasMoreOlder: nextHasMoreOlder,
        nextBeforeSeq: nextHasMoreOlder
          ? (result.nextBeforeSeq ?? oldestSeq)
          : null,
        evictedThroughSeq: nextEvicted,
        needsResync: this.snapshot.needsResync || result.needsResync,
      });
    } catch (err) {
      if (this.disposed || histToken !== this.historyEpoch) {
        return;
      }
      this.emit({
        loadingOlder: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (
        !this.disposed &&
        histToken === this.historyEpoch &&
        this.snapshot.loadingOlder
      ) {
        this.emit({ loadingOlder: false });
      }
    }
  }

  handleUpdateEvent = (event: SwarmUpdatesEvent): void => {
    if (this.disposed || !this.visible) return;

    // Wave 6A contract: `rootCommanderId` may be `null` on an initial `sync`
    // handshake when no active Root exists yet. Branch on `null` first so we
    // never crash or pollute an already-bound Root controller's state.
    if (event.rootCommanderId === null) {
      if (event.reason === "sync") {
        this.subscriptionConfirmed = true;
        if (
          !this.syncInFlight &&
          this.queuedSyncAfterFlight === "none" &&
          !this.snapshot.needsResync &&
          this.snapshot.error === null &&
          this.resolvePendingAnnouncedCatchupKind() === "none"
        ) {
          this.awaitingSubscriptionCatchup = false;
          this.catchupRetryAttempt = 0;
          this.clearCatchupRetryTimer();
          this.finalizeConnectedIfReady();
        }
      }
      return;
    }
    const incomingRoot = event.rootCommanderId.trim() || null;
    if (incomingRoot === null) {
      return;
    }
    const boundRoot = this.rootCommanderId.trim();
    if (boundRoot.length > 0 && incomingRoot !== boundRoot) {
      return;
    }

    this.subscriptionConfirmed = true;

    const decision = classifySwarmUpdateEvent(this.snapshot.board, event, {
      consumedSeq: this.snapshot.consumedSeq,
      evictedThroughSeq: this.snapshot.evictedThroughSeq,
    });

    if (decision !== "ignore") {
      this.recordAnnouncedEventHead(event, decision);
    }

    // Wave 5A `reason: "sync"` fires on initial subscribe AND Paseo 0.22.4
    // transparent transport reconnect. Compare against local run/generation/
    // revision/consumedSeq/evictedThroughSeq/status and catch up immediately
    // before presenting `"connected"`.
    if (event.reason === "sync") {
      const announcedPending = this.resolvePendingAnnouncedCatchupKind();
      if (decision === "ignore") {
        // R2-3-P1-1(a): An ignored `sync` (e.g. stale/equal cursor `seq=5` while
        // `announcedHead` still tracks unsatisfied `seq=6` or pending state drift)
        // MUST preserve `announcedHead` and any armed catch-up backoff timer.
        if (announcedPending !== "none") {
          if (
            !this.syncInFlight &&
            this.queuedSyncAfterFlight === "none" &&
            this.catchupRetryTimer === null &&
            !this.snapshot.needsResync
          ) {
            this.scheduleCatchupRetry(announcedPending);
          }
          return;
        }
        if (
          !this.syncInFlight &&
          this.queuedSyncAfterFlight === "none" &&
          !this.snapshot.needsResync &&
          this.snapshot.error === null
        ) {
          this.clearCatchupRetryTimer();
          this.catchupRetryAttempt = 0;
          this.awaitingSubscriptionCatchup = false;
          this.finalizeConnectedIfReady();
        }
        return;
      }

      this.clearCatchupRetryTimer();
      this.catchupRetryAttempt = 0;
      const effectiveSyncKind: "full" | "incremental" =
        decision === "full_refresh" || announcedPending === "full"
          ? "full"
          : "incremental";

      this.awaitingSubscriptionCatchup = true;
      this.pendingCatchupKind = effectiveSyncKind;
      this.emit({
        subscribed: false,
        subscriptionState: "reconnecting",
      });
      this.clearCoalesceTimer();
      this.pendingFullResync = false;
      this.pendingIncremental = false;

      if (effectiveSyncKind === "full") {
        if (this.syncInFlight) {
          this.queueSync("full");
        } else {
          void this.loadFull({ showLoading: false });
        }
      } else if (this.syncInFlight) {
        this.queueSync("incremental");
      } else {
        void this.syncIncremental();
      }
      return;
    }

    if (
      !this.awaitingSubscriptionCatchup &&
      this.snapshot.subscriptionState !== "connected"
    ) {
      this.finalizeConnectedIfReady();
    }

    if (decision === "ignore") {
      return;
    }
    // A fresh live event arrived: cancel any pending catch-up backoff retry so
    // the coalesced flush drives the next sync with fresh backoff budget.
    if (this.catchupRetryTimer !== null) {
      this.clearCatchupRetryTimer();
      this.catchupRetryAttempt = 0;
    }
    if (decision === "full_refresh") {
      this.pendingFullResync = true;
      if (this.awaitingSubscriptionCatchup) {
        this.pendingCatchupKind = "full";
      }
    } else {
      this.pendingIncremental = true;
    }
    this.scheduleCoalescedFlush();
  };

  private recordAnnouncedEventHead(
    event: SwarmUpdatesEvent,
    decision: "incremental" | "full_refresh",
  ): void {
    if (!event.runId) {
      return;
    }
    const board = this.snapshot.board;
    const allowCompletedToNewActiveRun = isNewActiveRunAfterCompletedBoard(
      board,
      event,
    );
    // R2-3-P1-1(c) + R3-3-P1-1: Drop older generation pushes, except when a
    // completed terminal board transitions to a different active/draining Run.
    if (
      board !== null &&
      event.generation < board.generation &&
      !allowCompletedToNewActiveRun
    ) {
      return;
    }
    const prev = this.announcedHead;
    if (
      prev !== null &&
      event.generation < prev.generation &&
      !allowCompletedToNewActiveRun
    ) {
      return;
    }
    const sameAsBoard =
      board !== null &&
      board.runId === event.runId &&
      board.generation === event.generation;
    const targetSeq =
      typeof event.eventSeq === "number"
        ? event.eventSeq
        : event.reason === "peer_wake" && sameAsBoard
          ? this.snapshot.consumedSeq + 1
          : 0;
    const forceFull = decision === "full_refresh";
    // R2-3-P1-1(b): Track same-cursor (equal seq & revision) state/watchdog
    // changes so backoff retries continue until a successful fetch covers them.
    const isSameCursorStateDrift =
      sameAsBoard &&
      targetSeq <= this.snapshot.consumedSeq &&
      event.revision <= board.revision;
    const nextStateDirtyVersion = isSameCursorStateDrift
      ? ++this.announcedStateVersion
      : 0;
    if (
      prev &&
      prev.runId === event.runId &&
      prev.generation === event.generation
    ) {
      this.announcedHead = {
        runId: event.runId,
        generation: event.generation,
        eventSeq: Math.max(prev.eventSeq, targetSeq),
        revision: Math.max(prev.revision, event.revision),
        forceFull: prev.forceFull || forceFull,
        stateDirtyVersion: Math.max(
          prev.stateDirtyVersion,
          nextStateDirtyVersion,
        ),
        allowGenerationReset:
          prev.allowGenerationReset || allowCompletedToNewActiveRun,
      };
    } else if (
      !prev ||
      allowCompletedToNewActiveRun ||
      event.generation > prev.generation ||
      (event.generation === prev.generation && prev.runId !== event.runId)
    ) {
      this.announcedHead = {
        runId: event.runId,
        generation: event.generation,
        eventSeq: targetSeq,
        revision: event.revision,
        forceFull,
        stateDirtyVersion: nextStateDirtyVersion,
        allowGenerationReset: allowCompletedToNewActiveRun,
      };
    }
    if (sameAsBoard && targetSeq > this.snapshot.latestEventSeq) {
      this.emit({ latestEventSeq: targetSeq });
    }
  }

  private getAnnouncedSeqForBoard(
    board: WorkspaceSwarmBoardSummary | null,
  ): number {
    if (
      !board ||
      !this.announcedHead ||
      this.announcedHead.runId !== board.runId ||
      this.announcedHead.generation !== board.generation
    ) {
      return 0;
    }
    return this.announcedHead.eventSeq;
  }

  private reconcileAnnouncedHeadAfterCommit(
    board: WorkspaceSwarmBoardSummary,
    consumedSeq: number,
    fullLoadCompleted: boolean,
    syncedStateVersion: number,
  ): void {
    const head = this.announcedHead;
    if (!head) return;
    if (head.generation < board.generation && !head.allowGenerationReset) {
      this.announcedHead = null;
      return;
    }
    if (head.runId !== board.runId || head.generation !== board.generation) {
      return;
    }
    const remainingForceFull = fullLoadCompleted ? false : head.forceFull;
    const remainingStateDirtyVersion =
      syncedStateVersion >= head.stateDirtyVersion ? 0 : head.stateDirtyVersion;
    if (
      !remainingForceFull &&
      remainingStateDirtyVersion === 0 &&
      consumedSeq >= head.eventSeq &&
      board.revision >= head.revision
    ) {
      this.announcedHead = null;
      return;
    }
    if (
      remainingForceFull !== head.forceFull ||
      remainingStateDirtyVersion !== head.stateDirtyVersion
    ) {
      this.announcedHead = {
        ...head,
        forceFull: remainingForceFull,
        stateDirtyVersion: remainingStateDirtyVersion,
      };
    }
  }

  private resolvePendingAnnouncedCatchupKind(): "none" | "incremental" | "full" {
    if (this.snapshot.needsResync) {
      return "full";
    }
    const head = this.announcedHead;
    if (!head) {
      return "none";
    }
    const board = this.snapshot.board;
    if (!board) {
      return "full";
    }
    if (head.generation < board.generation && !head.allowGenerationReset) {
      this.announcedHead = null;
      return "none";
    }
    if (head.runId !== board.runId || head.generation !== board.generation) {
      return "full";
    }
    const behindSeq = head.eventSeq > this.snapshot.consumedSeq;
    const behindRev = head.revision > board.revision;
    const behindState = head.stateDirtyVersion > 0;
    if (!behindSeq && !behindRev && !head.forceFull && !behindState) {
      this.announcedHead = null;
      return "none";
    }
    return head.forceFull ? "full" : "incremental";
  }

  private finalizeConnectedIfReady(): void {
    if (
      this.disposed ||
      !this.visible ||
      !this.unsubscribeUpdates ||
      !this.subscriptionConfirmed ||
      this.awaitingSubscriptionCatchup ||
      this.syncInFlight ||
      this.queuedSyncAfterFlight !== "none" ||
      this.snapshot.needsResync ||
      this.snapshot.error !== null ||
      this.resolvePendingAnnouncedCatchupKind() !== "none"
    ) {
      return;
    }
    this.reconnectAttempt = 0;
    this.catchupRetryAttempt = 0;
    this.clearCatchupRetryTimer();
    if (
      !this.snapshot.subscribed ||
      this.snapshot.subscriptionState !== "connected"
    ) {
      this.emit({
        subscribed: true,
        subscriptionState: "connected",
      });
    }
  }

  private queueSync(kind: "incremental" | "full"): void {
    if (kind === "full" || this.queuedSyncAfterFlight === "none") {
      this.queuedSyncAfterFlight = kind;
    }
  }

  private scheduleCoalescedFlush(): void {
    if (this.coalesceTimer !== null) {
      return;
    }
    this.coalesceTimer = this.timers.setTimeout(() => {
      this.coalesceTimer = null;
      if (this.disposed || !this.visible) return;
      const shouldFull = this.pendingFullResync;
      const shouldInc = this.pendingIncremental;
      this.pendingFullResync = false;
      this.pendingIncremental = false;

      if (shouldFull) {
        if (this.syncInFlight) {
          this.queueSync("full");
        } else {
          void this.loadFull({ showLoading: false });
        }
      } else if (shouldInc) {
        void this.syncIncremental();
      }
    }, this.coalesceDelayMs);
  }

  private drainQueuedSync(): void {
    if (this.disposed || !this.visible || this.syncInFlight) {
      return;
    }
    const next = this.queuedSyncAfterFlight;
    this.queuedSyncAfterFlight = "none";
    if (next === "full") {
      void this.loadFull({ showLoading: false });
    } else if (next === "incremental") {
      void this.syncIncremental();
    }
  }

  private ensureSubscription(options: {
    readonly isReconnect: boolean;
    readonly skipSyncImmediateCatchup?: boolean;
  }): void {
    if (this.unsubscribeUpdates || this.disposed || !this.visible) {
      return;
    }
    this.clearReconnectTimer();
    const token = ++this.subscriptionToken;
    this.subscriptionConfirmed = false;
    this.awaitingSubscriptionCatchup = true;

    let handle: SwarmUpdatesSubscriptionHandle;
    try {
      handle = this.transport.subscribeUpdates(
        {
          workspaceId: this.workspaceId,
          rootCommanderId: this.rootCommanderId,
        },
        this.handleUpdateEvent,
        {
          onClosed: () => {
            if (this.disposed || token !== this.subscriptionToken) return;
            this.unsubscribeUpdates = null;
            this.subscriptionConfirmed = false;
            this.awaitingSubscriptionCatchup = false;
            this.clearCatchupRetryTimer();
            this.catchupRetryAttempt = 0;
            this.emit({
              subscribed: false,
              subscriptionState: "disconnected",
            });
            if (this.visible) {
              this.scheduleReconnect();
            }
          },
        },
      );
    } catch {
      this.unsubscribeUpdates = null;
      this.subscriptionConfirmed = false;
      this.awaitingSubscriptionCatchup = false;
      this.emit({
        subscribed: false,
        subscriptionState: "disconnected",
      });
      if (this.visible) {
        this.scheduleReconnect();
      }
      return;
    }

    this.unsubscribeUpdates = handle;
    const hasAsyncReady = Boolean(
      handle.ready && typeof handle.ready.then === "function",
    );

    const onReady = () => {
      if (this.disposed || !this.visible || token !== this.subscriptionToken) {
        return;
      }
      this.subscriptionConfirmed = true;
      this.awaitingSubscriptionCatchup = true;

      // For synchronous mock handles where caller immediately starts loadFull/
      // syncIncremental on the next line, let that load act as the catch-up and
      // flip `"connected"` only once it succeeds.
      if (!hasAsyncReady && options.skipSyncImmediateCatchup) {
        return;
      }

      // Async `ready` (including manual refresh resubscribe and auto reconnect):
      // NEVER claim `"connected"` before catching up updates missed prior to
      // subscription confirmation!
      this.clearCatchupRetryTimer();
      this.catchupRetryAttempt = 0;
      if (!this.snapshot.board || this.snapshot.needsResync) {
        this.pendingCatchupKind = "full";
        if (this.syncInFlight) {
          this.queueSync("full");
        } else {
          void this.loadFull({ showLoading: false });
        }
      } else if (this.syncInFlight) {
        this.pendingCatchupKind = "incremental";
        this.queueSync("incremental");
      } else {
        this.pendingCatchupKind = "incremental";
        void this.syncIncremental();
      }
    };

    this.emit({
      subscribed: false,
      subscriptionState: options.isReconnect ? "reconnecting" : "connecting",
    });

    if (hasAsyncReady && handle.ready) {
      handle.ready.then(onReady, () => {
        if (this.disposed || token !== this.subscriptionToken) return;
        const current = this.unsubscribeUpdates;
        this.unsubscribeUpdates = null;
        this.subscriptionConfirmed = false;
        this.awaitingSubscriptionCatchup = false;
        this.clearCatchupRetryTimer();
        this.catchupRetryAttempt = 0;
        if (current) {
          try {
            current();
          } catch {
            // Ignore cleanup errors on failed subscribe
          }
        }
        this.emit({
          subscribed: false,
          subscriptionState: "disconnected",
        });
        if (this.visible) {
          this.scheduleReconnect();
        }
      });
    } else {
      onReady();
    }
  }

  private scheduleReconnect(): void {
    if (
      this.disposed ||
      !this.visible ||
      this.reconnectTimer !== null ||
      this.reconnectDelaysMs.length === 0 ||
      this.reconnectAttempt >= this.reconnectDelaysMs.length
    ) {
      return;
    }

    const delayMs = this.reconnectDelaysMs[this.reconnectAttempt] ?? 2_000;
    this.reconnectAttempt += 1;

    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || !this.visible || this.unsubscribeUpdates) {
        return;
      }
      this.emit({
        subscribed: false,
        subscriptionState: "reconnecting",
      });
      this.ensureSubscription({ isReconnect: true });
    }, delayMs);
  }

  private scheduleCatchupRetry(kind: "incremental" | "full"): void {
    const announcedPending = this.resolvePendingAnnouncedCatchupKind();
    const needsCatchup =
      this.awaitingSubscriptionCatchup || announcedPending !== "none";
    if (
      this.disposed ||
      !this.visible ||
      !this.unsubscribeUpdates ||
      !needsCatchup
    ) {
      return;
    }
    const resolvedKind: "incremental" | "full" =
      kind === "full" ||
      this.snapshot.needsResync ||
      announcedPending === "full" ||
      !this.snapshot.board
        ? "full"
        : "incremental";
    this.pendingCatchupKind = resolvedKind;
    if (this.catchupRetryTimer !== null) {
      return;
    }
    if (
      this.catchupRetryDelaysMs.length === 0 ||
      this.catchupRetryAttempt >= this.catchupRetryDelaysMs.length
    ) {
      // Bounded backoff budget exhausted while still behind announced head or
      // requiring full resync: expose honest degraded resync state.
      this.emit({
        subscribed: false,
        needsResync: true,
      });
      return;
    }
    if (
      this.snapshot.subscribed ||
      this.snapshot.subscriptionState === "connected"
    ) {
      this.emit({
        subscribed: false,
        subscriptionState: "reconnecting",
      });
    }
    const delayMs = this.catchupRetryDelaysMs[this.catchupRetryAttempt] ?? 2_000;
    this.catchupRetryAttempt += 1;
    this.catchupRetryTimer = this.timers.setTimeout(() => {
      this.catchupRetryTimer = null;
      const stillPending = this.resolvePendingAnnouncedCatchupKind();
      if (
        this.disposed ||
        !this.visible ||
        !this.unsubscribeUpdates ||
        (!this.awaitingSubscriptionCatchup && stillPending === "none")
      ) {
        return;
      }
      const activeKind: "incremental" | "full" =
        this.pendingCatchupKind === "full" ||
        this.snapshot.needsResync ||
        stillPending === "full" ||
        !this.snapshot.board
          ? "full"
          : "incremental";
      if (this.syncInFlight) {
        this.queueSync(activeKind);
        return;
      }
      if (activeKind === "full") {
        void this.loadFull({ showLoading: false });
      } else {
        void this.syncIncremental();
      }
    }, delayMs);
  }

  private clearCatchupRetryTimer(): void {
    if (this.catchupRetryTimer !== null) {
      this.timers.clearTimeout(this.catchupRetryTimer);
      this.catchupRetryTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearCoalesceTimer(): void {
    if (this.coalesceTimer !== null) {
      this.timers.clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
  }

  private teardownSubscriptionAndTimers(): void {
    this.clearCoalesceTimer();
    this.clearReconnectTimer();
    this.clearCatchupRetryTimer();
    this.catchupRetryAttempt = 0;
    this.pendingCatchupKind = "incremental";
    this.pendingFullResync = false;
    this.pendingIncremental = false;
    this.subscriptionConfirmed = false;
    this.awaitingSubscriptionCatchup = false;
    this.subscriptionToken += 1;
    if (this.unsubscribeUpdates) {
      const release = this.unsubscribeUpdates;
      this.unsubscribeUpdates = null;
      try {
        release();
      } catch {
        // Ignore teardown errors
      }
    }
  }
}
