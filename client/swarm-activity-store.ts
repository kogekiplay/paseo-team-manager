import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  decideSwarmPoolRpc,
  getSwarmBoardDetailRpc,
  getSwarmChangesRpc,
  getSwarmEventsRpc,
  getSwarmPoolDetailRpc,
  mutateSwarmPoolRpc,
  SWARM_DASHBOARD_PROJECTION_VERSION,
  SWARM_POOL_PROJECTION_VERSION,
  swarmDirectoryUpdatesSubscription,
  swarmUpdatesSubscription,
  type SwarmBoardDetailInput,
  type SwarmBoardDetailOutput,
  type SwarmChangesInput,
  type SwarmChangesOutput,
  type SwarmDashboardProjectionV1,
  type SwarmDashboardProjectionVersion,
  type SwarmDirectoryUpdatesEvent,
  type SwarmDirectoryUpdatesInput,
  type SwarmEventsInput,
  type SwarmEventsOutput,
  type SwarmPoolDecideInput,
  type SwarmPoolDecideOutput,
  type SwarmPoolDetailInput,
  type SwarmPoolDetailOutput,
  type SwarmPoolMutateInput,
  type SwarmPoolMutateOutput,
  type SwarmPoolProjection,
  type SwarmPoolProjectionVersion,
  type SwarmUpdatesEvent,
  type SwarmUpdatesInput,
  type WorkspaceSwarmBoardSummary,
} from "../shared/contracts.ts";
import type { SwarmAuthoritativeCapacity } from "../shared/swarm-capacity.ts";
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
  createSwarmPoolOperationId,
  IDLE_SWARM_POOL_DETAIL,
  isNewActiveRunAfterCompletedBoard,
  mergeSwarmPoolIntoBoard,
  readSwarmPoolProjection,
  reconcileSwarmAgentTitles,
  reconcileSwarmFullLoadAgentTitles,
  type SwarmAgentTitleDeltaEntry,
  type SwarmAgentTitleEntry,
  type SwarmPoolDetailState,
} from "./swarm-dashboard-model.ts";

export const EMPTY_SWARM_AGENT_TITLES: ReadonlyMap<string, string> = new Map();

export interface SwarmActivityScopeIdentity {
  readonly hostId: string | null;
  readonly workspaceId: string;
  readonly rootCommanderId: string;
  readonly runId: string | null;
  readonly generation: number;
}

/**
 * Builds an unambiguous structured scope key from the 5-tuple
 * `[hostId, workspaceId, rootCommanderId, runId, generation]`.
 */
export function buildSwarmActivityScopeKey(
  scope: SwarmActivityScopeIdentity,
): string {
  return JSON.stringify([
    scope.hostId?.trim() || null,
    scope.workspaceId.trim(),
    scope.rootCommanderId.trim(),
    scope.runId?.trim() || null,
    scope.generation,
  ]);
}

type WithOptionalAgentTitles = {
  readonly agentTitles?: readonly SwarmAgentTitleEntry[];
  readonly removedAgentTitleIds?: readonly string[];
  readonly agentTitlesAuthoritative?: boolean;
};

function normalizeTitleIdSet(
  ids: readonly string[] | null | undefined,
): Set<string> {
  const set = new Set<string>();
  if (!ids) return set;
  for (const rawId of ids) {
    const trimmed = rawId?.trim();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

function filterTitlesExcludingRemoved(
  incoming: readonly SwarmAgentTitleEntry[] | null | undefined,
  removedIds: ReadonlySet<string>,
): readonly SwarmAgentTitleEntry[] | undefined {
  if (!incoming || incoming.length === 0) return incoming ?? undefined;
  if (removedIds.size === 0) return incoming;
  return incoming.filter((entry) => {
    const id = entry.agentId?.trim();
    return Boolean(id) && !removedIds.has(id!);
  });
}

function mergeBaselineTitleEntries(
  boardTitles: readonly SwarmAgentTitleEntry[] | null | undefined,
  topLevelTitles: readonly SwarmAgentTitleEntry[] | null | undefined,
  removedIds: ReadonlySet<string>,
): readonly SwarmAgentTitleEntry[] | undefined {
  if (
    (!boardTitles || boardTitles.length === 0) &&
    (!topLevelTitles || topLevelTitles.length === 0)
  ) {
    return undefined;
  }
  const byId = new Map<string, string>();
  for (const entry of boardTitles ?? []) {
    const id = entry.agentId?.trim();
    const title = entry.title?.trim();
    if (id && title && !removedIds.has(id)) {
      byId.set(id, title);
    }
  }
  for (const entry of topLevelTitles ?? []) {
    const id = entry.agentId?.trim();
    const title = entry.title?.trim();
    if (id && title && !removedIds.has(id)) {
      byId.set(id, title);
    }
  }
  return [...byId.entries()].map(([agentId, title]) => ({ agentId, title }));
}

function collectReferencedSwarmAgentIdsWithDashboard(
  board: WorkspaceSwarmBoardSummary | null | undefined,
  events: readonly SwarmEvent[],
  dashboard: SwarmDashboardProjectionV1 | null | undefined,
): ReadonlySet<string> {
  const base = collectReferencedSwarmAgentIds(board, events);
  if (!dashboard) {
    return base;
  }
  const refs = new Set<string>(base);
  const add = (id: string | null | undefined) => {
    const trimmed = id?.trim();
    if (trimmed) refs.add(trimmed);
  };
  add(dashboard.rootCommanderId);
  for (const member of dashboard.members) {
    add(member.agentId);
    add(member.parentAgentId);
  }
  for (const other of dashboard.otherAgents) {
    add(other.agentId);
  }
  for (const route of dashboard.messageRoutes) {
    for (const toId of route.toAgentIds) {
      add(toId);
    }
  }
  for (const edge of dashboard.graph.edges) {
    add(edge.fromAgentId);
    add(edge.toAgentId);
  }
  return refs;
}

/**
 * Ensures `board.agentTitles` never retains a stale or tombstoned title that
 * could resurrect a cleared entry when downstream UI helpers inspect both
 * `board.agentTitles` and `agentTitlesById`.
 */
function sanitizeBoardAgentTitles(
  board: WorkspaceSwarmBoardSummary,
  reconciledTitles: ReadonlyMap<string, string>,
  tombstonedIds?: ReadonlySet<string>,
): WorkspaceSwarmBoardSummary {
  const existingBoardTitles = (
    board as WorkspaceSwarmBoardSummary & WithOptionalAgentTitles
  ).agentTitles;
  if (!existingBoardTitles || existingBoardTitles.length === 0) {
    return board;
  }
  let changed = false;
  const cleaned: SwarmAgentTitleEntry[] = [];
  for (const entry of existingBoardTitles) {
    const id = entry.agentId?.trim();
    if (!id) {
      changed = true;
      continue;
    }
    const latestTitle = reconciledTitles.get(id);
    if (
      latestTitle === undefined ||
      (tombstonedIds?.has(id) && !reconciledTitles.has(id))
    ) {
      changed = true;
      continue;
    }
    if (latestTitle !== entry.title) {
      cleaned.push({ agentId: id, title: latestTitle });
      changed = true;
    } else {
      cleaned.push(entry);
    }
  }
  if (!changed) {
    return board;
  }
  return {
    ...board,
    agentTitles: cleaned,
  } as WorkspaceSwarmBoardSummary;
}

export function isUnsupportedDirectorySubscriptionError(
  err: unknown,
): boolean {
  if (!err) return false;
  if (typeof err === "string") {
    return /unknown subscription|unsupported subscription|method not found|not implemented|no such subscription|subscription.*not found|not supported|does not support/i.test(
      err,
    );
  }
  if (typeof err === "object") {
    const record = err as { readonly code?: unknown; readonly message?: unknown };
    if (
      typeof record.code === "string" &&
      /^(METHOD_NOT_FOUND|UNKNOWN_SUBSCRIPTION|UNSUPPORTED|NOT_IMPLEMENTED|ERR_UNSUPPORTED|SUBSCRIPTION_NOT_FOUND)$/i.test(
        record.code.trim(),
      )
    ) {
      return true;
    }
    if (
      typeof record.message === "string" &&
      /unknown subscription|unsupported subscription|method not found|not implemented|no such subscription|subscription.*not found|not supported|does not support/i.test(
        record.message,
      )
    ) {
      return true;
    }
  }
  return false;
}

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

export type SwarmDirectoryUpdatesSubscriptionHandle = (() => void) & {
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
  subscribeDirectoryUpdates?: (
    input: SwarmDirectoryUpdatesInput,
    onEvent: (event: SwarmDirectoryUpdatesEvent) => void,
    options?: { onClosed?: (closed: { error?: Error }) => void },
  ) => SwarmDirectoryUpdatesSubscriptionHandle;
  mutatePool?: (input: SwarmPoolMutateInput) => Promise<SwarmPoolMutateOutput>;
  decidePool?: (input: SwarmPoolDecideInput) => Promise<SwarmPoolDecideOutput>;
  getPoolDetail?: (
    input: SwarmPoolDetailInput,
  ) => Promise<SwarmPoolDetailOutput>;
}

/**
 * A pool write without the parts the controller fills in: the workspace, the
 * Root and, if left out, an operation ID and the run in the current snapshot.
 * A form that can stay open while the run changes must pass the run it was
 * opened on, or its write could reach a task with the same ID in the next run.
 */
type SwarmPoolWriteRequest<
  Input extends SwarmPoolMutateInput | SwarmPoolDecideInput,
> = Omit<Input, "workspaceId" | "rootCommanderId" | "operationId"> & {
  readonly operationId?: string;
};

export type SwarmPoolMutateRequest =
  SwarmPoolWriteRequest<SwarmPoolMutateInput>;
export type SwarmPoolDecideRequest =
  SwarmPoolWriteRequest<SwarmPoolDecideInput>;

export type SwarmPoolWriteResult =
  | {
      readonly status: "applied" | "proposed" | "rejected";
      readonly operationId: string;
      readonly receipt: SwarmPoolMutateOutput;
    }
  /** No receipt arrived, so the write may have happened. Retry with this `operationId`. */
  | {
      readonly status: "failed";
      readonly operationId: string;
      readonly error: string;
    }
  /** Nothing was sent, because the server did not offer the pool. */
  | { readonly status: "unavailable" };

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

/**
 * Why the board on screen can be out of date:
 * - `noResponse`: the last read got no answer.
 * - `unavailable`: the host answered that it cannot read the board.
 * - `disconnected`: live updates stopped, and every automatic reconnect failed.
 * - `behind`: the reads work, but never caught up with the board.
 */
export type SwarmSyncProblem =
  | "noResponse"
  | "unavailable"
  | "disconnected"
  | "behind";

export interface SwarmActivitySnapshot {
  readonly board: WorkspaceSwarmBoardSummary | null;
  readonly agentTitlesById: ReadonlyMap<string, string>;
  readonly events: readonly SwarmEvent[];
  readonly filteredEvents: readonly SwarmEvent[];
  readonly loading: boolean;
  readonly syncing: boolean;
  readonly loadingOlder: boolean;
  /** True when the last `loadOlder` failed. A sync does not depend on it. */
  readonly olderFailed: boolean;
  readonly error: string | null;
  /** Set once nothing is left to retry automatically; null while it still is. */
  readonly syncProblem: SwarmSyncProblem | null;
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
  /** Negotiated dashboard projection version (`1` when enabled, `null` for legacy servers). */
  readonly dashboardVersion?: SwarmDashboardProjectionVersion | null;
  /** Authoritative v1 dashboard projection (members, otherAgents, messageRoutes, graph). */
  readonly dashboard?: SwarmDashboardProjectionV1 | null;
  /** Authoritative capacity snapshot (available for both active runs and verified empty runs). */
  readonly authoritativeCapacity?: SwarmAuthoritativeCapacity | null;
  /** True when the server authoritatively verified no active run exists (distinct from read errors/offline/revoked). */
  readonly emptyRun?: boolean;
  /** True when directory scope was revoked (`reason: "revoked"`) and sensitive state was cleared. */
  readonly directoryRevoked?: boolean;
  /** True when server advertised v1 but returned board detail without `dashboard` projection. */
  readonly projectionDegraded?: boolean;
  /** True when server explicitly rejected `team.swarm_directory_updates` as unsupported. */
  readonly directorySubscriptionDegraded?: boolean;
  /** True when v1 directory invalidation subscription is supported on this controller. */
  readonly directorySubscriptionSupported?: boolean;
  /** Connection state of the v1 directory invalidation subscription. */
  readonly directorySubscriptionState?: SwarmSubscriptionState;
  /** Structured JSON tuple key `[hostId, workspaceId, rootCommanderId, runId, generation]`. */
  readonly scopeKey?: string;
  /** Currently focused member ID within the active scope; reset automatically on scope switch or revoke. */
  readonly focusedMemberId?: string | null;
  /** Negotiated pool projection version (`1` when enabled, `null` for servers without the pool). */
  readonly poolProjectionVersion: SwarmPoolProjectionVersion | null;
  /** True when the server advertised review ruling support and the controller opts into ruling projections. */
  readonly includeReviewRulings?: boolean;
  /**
   * Worker pool of the current run, or null when it has none. Read the pool from
   * here: the copy on `dashboard` can be older after an incremental sync.
   */
  readonly pool: SwarmPoolProjection | null;
  /** The open collaboration detail; reset automatically on scope switch or revoke. */
  readonly poolDetail: SwarmPoolDetailState;
}

export const EMPTY_SWARM_ACTIVITY_SNAPSHOT: SwarmActivitySnapshot = {
  board: null,
  agentTitlesById: EMPTY_SWARM_AGENT_TITLES,
  events: [],
  filteredEvents: [],
  loading: false,
  syncing: false,
  loadingOlder: false,
  olderFailed: false,
  error: null,
  syncProblem: null,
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
  dashboardVersion: null,
  dashboard: null,
  authoritativeCapacity: null,
  emptyRun: false,
  directoryRevoked: false,
  projectionDegraded: false,
  directorySubscriptionDegraded: false,
  directorySubscriptionSupported: false,
  directorySubscriptionState: "disconnected",
  scopeKey: buildSwarmActivityScopeKey({
    hostId: null,
    workspaceId: "",
    rootCommanderId: "",
    runId: null,
    generation: 0,
  }),
  focusedMemberId: null,
  poolProjectionVersion: null,
  includeReviewRulings: false,
  pool: null,
  poolDetail: IDLE_SWARM_POOL_DETAIL,
};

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
    subscribeDirectoryUpdates: (input, onEvent, options) => {
      const handle = client.subscribe(
        swarmDirectoryUpdatesSubscription,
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
    mutatePool: (input) => client.rpc(mutateSwarmPoolRpc, input),
    decidePool: (input) => client.rpc(decideSwarmPoolRpc, input),
    getPoolDetail: (input) => client.rpc(getSwarmPoolDetailRpc, input),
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
  readonly hostId?: string | null;
  readonly workspaceId: string;
  readonly rootCommanderId: string;
  readonly transport: SwarmActivityTransport;
  /**
   * Negotiated from `team.workspace_state.dashboardVersion`.
   * Only when explicitly set to `1` does the controller send `dashboardVersion: 1`
   * on board/changes RPCs and subscribe to `team.swarm_directory_updates`.
   */
  readonly dashboardVersion?: SwarmDashboardProjectionVersion | null;
  /**
   * Negotiated from `team.workspace_state.poolProjectionVersion`, separately from
   * `dashboardVersion`. Only when explicitly set to `1` does the controller ask for
   * the worker pool or call its RPCs.
   */
  readonly poolProjectionVersion?: SwarmPoolProjectionVersion | null;
  /**
   * Negotiated from `team.workspace_state.reviewRulingsSupported`, separately from
   * `dashboardVersion` and `poolProjectionVersion`. Only when explicitly `true`
   * does the controller pass `includeReviewRulings: true` on board/changes/events
   * RPCs and permit `accept_finding`/`reject_finding` decisions.
   */
  readonly includeReviewRulings?: boolean;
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
 * - Negotiates v1 dashboard projection & `team.swarm_directory_updates` only
 *   when `dashboardVersion === 1` is explicitly supplied; legacy servers receive
 *   no new RPC inputs or directory subscription.
 * - Retains a 350ms coalescer (single-shot `setTimeout` only, zero periodic
 *   polling timers) shared across `team.swarm_updates` and directory `dirty`
 *   invalidation bursts.
 * - Separates `consumedSeq` from server head `latestEventSeq` so multi-page
 *   incremental sync strictly advances page-by-page via `nextAfterSeq` without
 *   skipping intermediate pages or downgrading a queued full refresh.
 * - Commits full loads atomically against the committed run snapshot and
 *   catches up board+events from `board_detail`'s own cursor baseline.
 * - Uses an independent `historyEpoch` token for unfiltered `loadOlder()`
 *   pagination so live incremental syncs never stall pagination and active
 *   filters never pollute the full history cursor.
 * - Surfaces honest subscription state (`connected`/`reconnecting`/`disconnected`)
 *   with bounded single-shot reconnect on `onClosed`, resubscribe on manual refresh
 *   or return to the foreground, and post-reconnect catch-up from `consumedSeq`.
 *   Once no automatic retry is left, `syncProblem` says why the board is behind.
 * - Restartable across `setVisible(false)` / `setVisible(true)` for React
 *   Strict Mode double-mount/unmount cycles.
 * - Carries the worker pool on the same board sync, with no polling of its own.
 *   Pool writes never patch the snapshot; every receipt triggers a sync instead.
 */
function swallowReadyRejection(
  handle: { readonly ready?: Promise<void> } | null | undefined,
): void {
  if (!handle?.ready) {
    return;
  }
  if (typeof handle.ready.catch === "function") {
    handle.ready.catch(() => {});
  } else if (typeof handle.ready.then === "function") {
    handle.ready.then(undefined, () => {});
  }
}

export class SwarmActivityController {
  private readonly hostId: string | null;
  private readonly workspaceId: string;
  private readonly rootCommanderId: string;
  private readonly transport: SwarmActivityTransport;
  private readonly dashboardVersion: SwarmDashboardProjectionVersion | null;
  private readonly dashboardV1Enabled: boolean;
  private readonly poolProjectionVersion: SwarmPoolProjectionVersion | null;
  private readonly includeReviewRulings: boolean;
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

  private unsubscribeDirectoryUpdates: (() => void) | null = null;
  private directorySubscriptionToken = 0;
  private directoryReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private directoryReconnectAttempt = 0;
  private projectionAvailable: boolean;
  private directorySubscriptionSupported: boolean;
  private latestDirectoryEventRevision = -1;
  private latestAppliedDirectoryRevision = -1;
  private directoryDirtyVersion = 0;
  private appliedDirectoryDirtyVersion = 0;
  private pendingDirectoryRefresh = false;
  private queuedDirectorySyncAfterFlight = false;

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
  private poolDetailEpoch = 0;
  private briefMutationSeq = 0;
  private committedRunFloor: {
    readonly runId: string;
    readonly generation: number;
    readonly minRevision: number;
    readonly mutationSeq: number;
  } | null = null;
  private hasCommittedScope = false;
  private syncInFlight = false;
  private queuedSyncAfterFlight: "none" | "incremental" | "full" = "none";
  /** Why the latest sync could not read the board, or null if it could. */
  private readFailure: "noResponse" | "unavailable" | null = null;

  private snapshot: SwarmActivitySnapshot;

  constructor(options: SwarmActivityControllerOptions) {
    this.hostId = options.hostId?.trim() || null;
    this.workspaceId = options.workspaceId;
    this.rootCommanderId = options.rootCommanderId;
    this.transport = options.transport;
    this.dashboardVersion =
      options.dashboardVersion === SWARM_DASHBOARD_PROJECTION_VERSION
        ? SWARM_DASHBOARD_PROJECTION_VERSION
        : null;
    this.dashboardV1Enabled =
      this.dashboardVersion === SWARM_DASHBOARD_PROJECTION_VERSION;
    this.poolProjectionVersion =
      options.poolProjectionVersion === SWARM_POOL_PROJECTION_VERSION
        ? SWARM_POOL_PROJECTION_VERSION
        : null;
    this.includeReviewRulings = options.includeReviewRulings === true;
    this.projectionAvailable = this.dashboardV1Enabled;
    this.directorySubscriptionSupported =
      this.dashboardV1Enabled &&
      typeof this.transport.subscribeDirectoryUpdates === "function";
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
    this.snapshot = {
      board: null,
      agentTitlesById: EMPTY_SWARM_AGENT_TITLES,
      events: [],
      filteredEvents: [],
      loading: false,
      syncing: false,
      loadingOlder: false,
      olderFailed: false,
      error: null,
      syncProblem: null,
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
      dashboardVersion: this.dashboardVersion,
      dashboard: null,
      authoritativeCapacity: null,
      emptyRun: false,
      directoryRevoked: false,
      projectionDegraded: false,
      directorySubscriptionDegraded: false,
      directorySubscriptionSupported: this.directorySubscriptionSupported,
      directorySubscriptionState: "disconnected",
      scopeKey: this.buildScopeKey(null, 0),
      focusedMemberId: null,
      poolProjectionVersion: this.poolProjectionVersion,
      includeReviewRulings: this.includeReviewRulings,
      pool: null,
      poolDetail: IDLE_SWARM_POOL_DETAIL,
    };
  }

  private buildScopeKey(runId: string | null, generation: number): string {
    return buildSwarmActivityScopeKey({
      hostId: this.hostId,
      workspaceId: this.workspaceId,
      rootCommanderId: this.rootCommanderId,
      runId,
      generation,
    });
  }

  private getEventServerId(): string {
    return this.hostId ?? this.workspaceId;
  }

  private hasActiveSubscription(): boolean {
    return Boolean(this.unsubscribeUpdates || this.unsubscribeDirectoryUpdates);
  }

  private hasPendingDirectoryDirty(): boolean {
    return (
      this.dashboardV1Enabled &&
      this.projectionAvailable &&
      this.snapshot.directoryRevoked !== true &&
      this.directoryDirtyVersion > this.appliedDirectoryDirtyVersion
    );
  }

  private buildReviewRulingsOption(): Pick<
    SwarmBoardDetailInput,
    "includeReviewRulings"
  > {
    return this.includeReviewRulings ? { includeReviewRulings: true } : {};
  }

  /** Older servers reject unknown keys, so a version is sent only once negotiated. */
  private buildProjectionVersions(): Pick<
    SwarmBoardDetailInput,
    "dashboardVersion" | "poolProjectionVersion" | "includeReviewRulings"
  > {
    return {
      ...(this.dashboardVersion !== null && {
        dashboardVersion: this.dashboardVersion,
      }),
      ...(this.poolProjectionVersion !== null && {
        poolProjectionVersion: this.poolProjectionVersion,
      }),
      ...this.buildReviewRulingsOption(),
    };
  }

  private buildBoardDetailInput(): SwarmBoardDetailInput {
    return {
      workspaceId: this.workspaceId,
      rootCommanderId: this.rootCommanderId,
      ...this.buildProjectionVersions(),
    };
  }

  private buildChangesInput(params: {
    readonly runId: string;
    readonly generation: number;
    readonly afterSeq: number;
  }): SwarmChangesInput {
    return {
      workspaceId: this.workspaceId,
      rootCommanderId: this.rootCommanderId,
      runId: params.runId,
      generation: params.generation,
      afterSeq: params.afterSeq,
      limit: this.pageSize,
      ...this.buildProjectionVersions(),
    };
  }

  private isValidDashboardForScope(
    dashboard: SwarmDashboardProjectionV1,
    expectedRunId: string | null,
    expectedGeneration: number,
    expectedRevision?: number,
  ): boolean {
    if (dashboard.version !== SWARM_DASHBOARD_PROJECTION_VERSION) {
      return false;
    }
    if (dashboard.rootCommanderId.trim() !== this.rootCommanderId.trim()) {
      return false;
    }
    if (dashboard.runId !== expectedRunId) {
      return false;
    }
    if (expectedRunId === null) {
      return true;
    }
    if (dashboard.generation !== expectedGeneration) {
      return false;
    }
    if (
      expectedRevision !== undefined &&
      dashboard.revision !== expectedRevision
    ) {
      return false;
    }
    return true;
  }

  getScopeKey = (): string => {
    return this.snapshot.scopeKey ?? this.buildScopeKey(null, 0);
  };

  setFocusedMemberId(agentId: string | null): void {
    if (this.disposed) return;
    const normalized = agentId?.trim() || null;
    if ((this.snapshot.focusedMemberId ?? null) === normalized) {
      return;
    }
    this.emit({ focusedMemberId: normalized });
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

    const next: SwarmActivitySnapshot = {
      ...this.snapshot,
      ...patch,
      events: nextEvents,
      filter: nextFilter,
      filteredEvents: nextFiltered,
      consumedSeq: nextConsumed,
      latestEventSeq: nextLatestEvent,
      latestSeq: patch.latestSeq ?? nextConsumed,
    };
    const poolSourceChanged =
      patch.board !== undefined || patch.dashboard !== undefined;
    this.snapshot = {
      ...next,
      // An empty run has no board, only a dashboard.
      pool:
        this.poolProjectionVersion !== null && poolSourceChanged
          ? readSwarmPoolProjection(next.board ?? next.dashboard)
          : next.pool,
      poolDetail:
        next.scopeKey === this.snapshot.scopeKey
          ? next.poolDetail
          : IDLE_SWARM_POOL_DETAIL,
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
      this.poolDetailEpoch += 1;
      this.syncInFlight = false;
      this.queuedSyncAfterFlight = "none";
      this.queuedDirectorySyncAfterFlight = false;
      this.readFailure = null;
      this.emit({
        subscribed: false,
        subscriptionState: "disconnected",
        directorySubscriptionState: "disconnected",
        loading: false,
        syncing: false,
        loadingOlder: false,
        syncProblem: null,
      });
      return;
    }

    this.reconnectAttempt = 0;
    this.directoryReconnectAttempt = 0;
    this.ensureSubscription({
      isReconnect: false,
      skipSyncImmediateCatchup: true,
    });
    if (this.dashboardV1Enabled) {
      this.ensureDirectorySubscription({
        isReconnect: false,
        skipSyncImmediateCatchup: true,
      });
    }
    if (!this.snapshot.board) {
      void this.loadFull({ showLoading: !this.snapshot.emptyRun });
    } else if (this.snapshot.needsResync) {
      void this.loadFull({ showLoading: false });
    } else {
      void this.syncIncremental();
    }
    if (this.snapshot.poolDetail.status === "loading") {
      // Hiding dropped this request's response, so ask again.
      this.reloadPoolDetail();
    }
  }

  /**
   * Call when the app returns to the foreground. A connection lost in the
   * background may have used up its automatic reconnects, so start over with a
   * fresh count. One return can fire several events, so a working connection and
   * a sync that is already running are left alone.
   */
  reconnectIfNeeded(): void {
    if (this.disposed || !this.visible) return;
    const { error, needsResync } = this.snapshot;
    const isSynced = this.syncInFlight || (error === null && !needsResync);
    if (isSynced && !this.hasLostSubscription()) return;
    // The same restart as hiding the tab and showing it again.
    this.setVisible(false);
    this.setVisible(true);
  }

  /** True when a subscription that should be open is closed. */
  private hasLostSubscription(): boolean {
    return (
      !this.unsubscribeUpdates ||
      (this.directorySubscriptionSupported &&
        !this.unsubscribeDirectoryUpdates &&
        this.snapshot.directoryRevoked !== true)
    );
  }

  /** True while a sync or a retry that is already under way can still fix the board. */
  private isRecovering(): boolean {
    return (
      this.syncInFlight ||
      this.coalesceTimer !== null ||
      this.catchupRetryTimer !== null ||
      this.reconnectTimer !== null ||
      this.directoryReconnectTimer !== null
    );
  }

  /**
   * Clears `syncProblem` as soon as the board is up to date again, but sets it
   * only once no automatic retry is left, so a short outage never flashes it.
   */
  private updateSyncProblem(): void {
    let syncProblem: SwarmSyncProblem | null = this.readFailure;
    if (!syncProblem && this.hasLostSubscription()) {
      syncProblem = "disconnected";
    }
    if (!syncProblem && this.snapshot.needsResync) {
      syncProblem = "behind";
    }
    if (
      syncProblem === this.snapshot.syncProblem ||
      (syncProblem !== null && this.isRecovering())
    ) {
      return;
    }
    this.emit({ syncProblem });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.visible = false;
    this.requestEpoch += 1;
    this.historyEpoch += 1;
    this.syncInFlight = false;
    this.queuedSyncAfterFlight = "none";
    this.queuedDirectorySyncAfterFlight = false;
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
    if (
      this.visible &&
      this.dashboardV1Enabled &&
      this.directorySubscriptionSupported &&
      !this.unsubscribeDirectoryUpdates
    ) {
      this.clearDirectoryReconnectTimer();
      this.directoryReconnectAttempt = 0;
      this.ensureDirectorySubscription({
        isReconnect: true,
        skipSyncImmediateCatchup: true,
      });
    }
    await this.loadFull({
      showLoading:
        this.snapshot.board === null &&
        !this.snapshot.emptyRun &&
        !this.snapshot.directoryRevoked,
    });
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
    this.pendingDirectoryRefresh = false;

    const epoch = ++this.requestEpoch;
    const startBriefMutationSeq = this.briefMutationSeq;
    const startAnnouncedHead = this.announcedHead;
    const stateVersionAtStart = this.announcedStateVersion;
    const directoryVersionAtStart = this.directoryDirtyVersion;
    const directoryRevisionAtStart = this.latestDirectoryEventRevision;
    this.syncInFlight = true;
    this.queuedSyncAfterFlight = "none";
    this.queuedDirectorySyncAfterFlight = false;
    this.readFailure = null;
    let loadSucceeded = false;

    this.emit({
      loading: showLoading ? true : this.snapshot.loading,
      syncing: true,
      error: null,
    });

    try {
      const detail = await this.transport.getBoardDetail(
        this.buildBoardDetailInput(),
      );

      if (this.disposed || epoch !== this.requestEpoch) {
        return;
      }

      if (detail.ok === false) {
        this.readFailure = "unavailable";
        this.emit({
          loading: false,
          syncing: false,
          error: detail.error ?? "Failed to load Swarm board",
        });
        return;
      }

      if (!detail.found || !detail.board) {
        const nextScopeKey = this.buildScopeKey(null, 0);
        const wasSameEmptyRun =
          this.hasCommittedScope &&
          this.snapshot.board === null &&
          this.snapshot.emptyRun === true &&
          this.snapshot.directoryRevoked !== true &&
          this.snapshot.scopeKey === nextScopeKey;
        const scopeChanged =
          this.hasCommittedScope &&
          (!wasSameEmptyRun || this.snapshot.scopeKey !== nextScopeKey);

        this.historyEpoch += 1;
        this.committedRunFloor = null;
        if (this.announcedHead === startAnnouncedHead) {
          this.announcedHead = null;
        }

        let nextDashboard: SwarmDashboardProjectionV1 | null = null;
        if (this.dashboardV1Enabled) {
          if (detail.dashboard === undefined) {
            this.projectionAvailable = false;
            nextDashboard = null;
          } else if (
            detail.dashboard !== null &&
            this.isValidDashboardForScope(detail.dashboard, null, 0)
          ) {
            this.projectionAvailable = true;
            nextDashboard = detail.dashboard;
          } else {
            nextDashboard = null;
          }
        }

        const detailWithTitles = detail as SwarmBoardDetailOutput &
          WithOptionalAgentTitles;
        const removedSet = normalizeTitleIdSet(
          detailWithTitles.removedAgentTitleIds,
        );
        const filteredIncoming = filterTitlesExcludingRemoved(
          detailWithTitles.agentTitles,
          removedSet,
        );
        const hasEmptyRunTitlePayload =
          this.dashboardV1Enabled ||
          detail.dashboard !== undefined ||
          detailWithTitles.agentTitles !== undefined ||
          detailWithTitles.removedAgentTitleIds !== undefined;

        const nextAgentTitles = hasEmptyRunTitlePayload
          ? reconcileSwarmAgentTitles({
              existing: wasSameEmptyRun
                ? this.snapshot.agentTitlesById
                : EMPTY_SWARM_AGENT_TITLES,
              incoming: filteredIncoming,
              removedIds:
                removedSet.size > 0 ? [...removedSet] : undefined,
              authoritative:
                detailWithTitles.agentTitlesAuthoritative === true,
              resetAll: !wasSameEmptyRun,
              referencedAgentIds: collectReferencedSwarmAgentIdsWithDashboard(
                null,
                [],
                nextDashboard,
              ),
            })
          : EMPTY_SWARM_AGENT_TITLES;

        if (
          scopeChanged &&
          this.directoryDirtyVersion === directoryVersionAtStart
        ) {
          this.latestDirectoryEventRevision = -1;
          this.latestAppliedDirectoryRevision = -1;
        } else {
          this.latestAppliedDirectoryRevision = Math.max(
            this.latestAppliedDirectoryRevision,
            directoryRevisionAtStart,
          );
        }
        this.appliedDirectoryDirtyVersion = Math.max(
          this.appliedDirectoryDirtyVersion,
          directoryVersionAtStart,
        );
        this.hasCommittedScope = true;

        this.emit({
          board: null,
          dashboard: nextDashboard,
          authoritativeCapacity: detail.authoritativeCapacity ?? null,
          emptyRun: true,
          directoryRevoked: false,
          projectionDegraded:
            this.dashboardV1Enabled && !this.projectionAvailable,
          scopeKey: nextScopeKey,
          ...(scopeChanged
            ? {
                focusedMemberId: null,
                filter: { taskId: null, kind: null },
              }
            : {}),
          agentTitlesById: nextAgentTitles,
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
        this.ensureDirectorySubscriptionIfNeeded();
        return;
      }

      const detailBoard = detail.board;
      const detailSeq = detailBoard.eventSeq ?? 0;
      const detailRev = detailBoard.revision;
      let workingDashboard: SwarmDashboardProjectionV1 | null = null;
      let hasAuthoritativeDetailDashboard = false;
      if (this.dashboardV1Enabled) {
        if (detail.dashboard === undefined) {
          this.projectionAvailable = false;
          workingDashboard = null;
          hasAuthoritativeDetailDashboard = true;
        } else if (
          detail.dashboard !== null &&
          this.isValidDashboardForScope(
            detail.dashboard,
            detailBoard.runId,
            detailBoard.generation,
            detailRev,
          )
        ) {
          this.projectionAvailable = true;
          workingDashboard = detail.dashboard;
          hasAuthoritativeDetailDashboard = true;
        } else if (detail.dashboard === null) {
          workingDashboard = null;
          hasAuthoritativeDetailDashboard = true;
        }
      }

      const eventsResult = await this.transport.getEvents({
        workspaceId: this.workspaceId,
        rootCommanderId: this.rootCommanderId,
        runId: detailBoard.runId,
        generation: detailBoard.generation,
        limit: this.pageSize,
        ...this.buildReviewRulingsOption(),
      });

      if (this.disposed || epoch !== this.requestEpoch) {
        return;
      }

      if (!eventsResult.ok) {
        this.readFailure = "unavailable";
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
      // The server can put the pool on the board, the dashboard or both.
      let workingBoard: WorkspaceSwarmBoardSummary = mergeSwarmPoolIntoBoard(
        detailBoard,
        workingDashboard,
      );
      let workingConsumedSeq = detailSeq;
      let workingLatestEventSeq = Math.max(detailSeq, eventsResult.eventSeq);
      let workingEvictedThrough = Math.max(
        detailBoard.evictedThroughSeq ?? 0,
        eventsResult.evictedThroughSeq,
      );
      const catchupEvents: SwarmEvent[] = [];
      const catchupTitleDeltas: SwarmAgentTitleDeltaEntry[] = [];
      const cumulativeTombstonedIds = new Set<string>();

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
            delta = await this.transport.getChanges(
              this.buildChangesInput({
                runId: detailBoard.runId,
                generation: detailBoard.generation,
                afterSeq: cursor,
              }),
            );
          } catch (err) {
            if (this.disposed || epoch !== this.requestEpoch) {
              return;
            }
            this.readFailure = "noResponse";
            catchupError = err instanceof Error ? err.message : String(err);
            break;
          }

          if (this.disposed || epoch !== this.requestEpoch) {
            return;
          }

          if (!delta.ok) {
            this.readFailure = "unavailable";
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
            if (this.dashboardV1Enabled) {
              if (
                delta.dashboard !== undefined &&
                delta.dashboard !== null &&
                this.isValidDashboardForScope(
                  delta.dashboard,
                  workingBoard.runId,
                  workingBoard.generation,
                  workingBoard.revision,
                )
              ) {
                workingDashboard = delta.dashboard;
                hasAuthoritativeDetailDashboard = true;
                workingBoard = mergeSwarmPoolIntoBoard(
                  workingBoard,
                  delta.dashboard,
                );
              } else if (delta.dashboard === null) {
                workingDashboard = null;
                hasAuthoritativeDetailDashboard = true;
              }
            }

            const deltaWithTitles = delta as SwarmChangesOutput &
              WithOptionalAgentTitles;
            const deltaRemovedSet = normalizeTitleIdSet(
              deltaWithTitles.removedAgentTitleIds,
            );
            const deltaFilteredIncoming = filterTitlesExcludingRemoved(
              deltaWithTitles.agentTitles,
              deltaRemovedSet,
            );
            for (const removedId of deltaRemovedSet) {
              cumulativeTombstonedIds.add(removedId);
            }
            for (const entry of deltaFilteredIncoming ?? []) {
              const id = entry.agentId?.trim();
              if (id) cumulativeTombstonedIds.delete(id);
            }
            if (
              (deltaFilteredIncoming && deltaFilteredIncoming.length > 0) ||
              deltaRemovedSet.size > 0
            ) {
              catchupTitleDeltas.push({
                incoming: deltaFilteredIncoming,
                removedIds:
                  deltaRemovedSet.size > 0 ? [...deltaRemovedSet] : undefined,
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

        if (this.disposed || epoch !== this.requestEpoch) {
          return;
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
              serverId: this.getEventServerId(),
              rootCommanderId: this.rootCommanderId,
              runId: detailBoard.runId,
              generation: detailBoard.generation,
              evictedThroughSeq: this.snapshot.evictedThroughSeq,
              events: existingValid,
            },
            {
              serverId: this.getEventServerId(),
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

      const nextScopeKey = this.buildScopeKey(
        workingBoard.runId,
        workingBoard.generation,
      );
      const scopeChanged =
        this.hasCommittedScope &&
        (!isSameCommittedRun || this.snapshot.scopeKey !== nextScopeKey);

      const nextDashboard: SwarmDashboardProjectionV1 | null = this
        .dashboardV1Enabled
        ? hasAuthoritativeDetailDashboard
          ? workingDashboard
          : isSameCommittedRun
            ? (this.snapshot.dashboard ?? null)
            : null
        : null;

      let committedNextBoard: WorkspaceSwarmBoardSummary = {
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
      const detailTopWithTitles = detail as SwarmBoardDetailOutput &
        WithOptionalAgentTitles;
      const baselineRemovedSet = normalizeTitleIdSet([
        ...(detailBoardWithTitles.removedAgentTitleIds ?? []),
        ...(detailTopWithTitles.removedAgentTitleIds ?? []),
      ]);
      const baselineIncoming = mergeBaselineTitleEntries(
        detailBoardWithTitles.agentTitles,
        detailTopWithTitles.agentTitles,
        baselineRemovedSet,
      );
      const baselineAuthoritative =
        detailTopWithTitles.agentTitlesAuthoritative !== undefined
          ? detailTopWithTitles.agentTitlesAuthoritative === true
          : detailBoardWithTitles.agentTitlesAuthoritative === true;

      const allTombstonedIds = new Set<string>(baselineRemovedSet);
      for (const id of cumulativeTombstonedIds) {
        allTombstonedIds.add(id);
      }

      // Full reload title reconciliation (R2 P2-7 / R3-2-P2-7 / v0.20.0 §8.2):
      // 1. Reconcile the full-load baseline from `detailBoard` + top-level
      //    `detail` titles (tombstones take precedence over stale entries,
      //    clearing old run titles on scope switch, and preserving titles
      //    referenced by `dashboard` members/otherAgents/routes/graph).
      // 2. Sequentially apply every catch-up page's `agentTitles` writes and
      //    `removedAgentTitleIds` deletions in exact page order.
      // 3. Strip any tombstoned or pruned titles from `committedNextBoard.agentTitles`
      //    so stale board copies can never resurrect cleared titles.
      const nextAgentTitles = reconcileSwarmFullLoadAgentTitles({
        existing: this.snapshot.agentTitlesById,
        baselineIncoming,
        baselineRemovedIds:
          baselineRemovedSet.size > 0 ? [...baselineRemovedSet] : undefined,
        baselineAuthoritative,
        resetAll: !isSameCommittedRun,
        referencedAgentIds: collectReferencedSwarmAgentIdsWithDashboard(
          committedNextBoard,
          mergedEvents,
          nextDashboard,
        ),
        catchupDeltas: catchupTitleDeltas,
      });

      committedNextBoard = sanitizeBoardAgentTitles(
        committedNextBoard,
        nextAgentTitles,
        allTombstonedIds,
      );

      if (
        scopeChanged &&
        this.directoryDirtyVersion === directoryVersionAtStart
      ) {
        this.latestDirectoryEventRevision = -1;
        this.latestAppliedDirectoryRevision = -1;
      } else {
        this.latestAppliedDirectoryRevision = Math.max(
          this.latestAppliedDirectoryRevision,
          directoryRevisionAtStart,
        );
      }
      this.appliedDirectoryDirtyVersion = Math.max(
        this.appliedDirectoryDirtyVersion,
        directoryVersionAtStart,
      );
      this.hasCommittedScope = true;

      this.emit({
        board: committedNextBoard,
        dashboard: nextDashboard,
        authoritativeCapacity: committedNextBoard.authoritativeCapacity,
        emptyRun: false,
        directoryRevoked: false,
        projectionDegraded:
          this.dashboardV1Enabled && !this.projectionAvailable,
        scopeKey: nextScopeKey,
        ...(scopeChanged
          ? {
              focusedMemberId: null,
              filter: { taskId: null, kind: null },
            }
          : {}),
        agentTitlesById: nextAgentTitles,
        events: mergedEvents,
        loading: false,
        syncing: false,
        loadingOlder: historyInvalidated ? false : this.snapshot.loadingOlder,
        olderFailed: historyInvalidated ? false : this.snapshot.olderFailed,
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
      this.ensureDirectorySubscriptionIfNeeded();
      this.reloadPoolDetail();
    } catch (err) {
      if (this.disposed || epoch !== this.requestEpoch) {
        return;
      }
      this.readFailure = "noResponse";
      this.emit({
        loading: false,
        syncing: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (!this.disposed && epoch === this.requestEpoch) {
        this.syncInFlight = false;
        const directoryDirtyDuringFlight =
          this.queuedDirectorySyncAfterFlight ||
          this.directoryDirtyVersion > directoryVersionAtStart;
        if (this.queuedSyncAfterFlight !== "none") {
          this.queuedDirectorySyncAfterFlight = false;
          this.drainQueuedSync();
        } else if (directoryDirtyDuringFlight) {
          this.queuedDirectorySyncAfterFlight = false;
          this.catchupRetryAttempt = 0;
          this.clearCatchupRetryTimer();
          this.drainDirectoryFollowupSync();
        } else {
          const announcedPending = this.resolvePendingAnnouncedCatchupKind();
          const directoryPending = this.hasPendingDirectoryDirty();
          if (loadSucceeded && announcedPending === "none" && !directoryPending) {
            this.awaitingSubscriptionCatchup = false;
            this.catchupRetryAttempt = 0;
            this.clearCatchupRetryTimer();
            this.finalizeConnectedIfReady();
          } else if (
            loadSucceeded &&
            (announcedPending !== "none" || directoryPending)
          ) {
            if (this.hasActiveSubscription()) {
              const retryKind =
                announcedPending === "full" ||
                (!this.snapshot.board && directoryPending)
                  ? "full"
                  : "incremental";
              this.scheduleCatchupRetry(retryKind);
            }
          } else if (
            this.hasActiveSubscription() &&
            (this.awaitingSubscriptionCatchup ||
              announcedPending !== "none" ||
              directoryPending)
          ) {
            const retryKind =
              this.snapshot.needsResync ||
              announcedPending === "full" ||
              !this.snapshot.board
                ? "full"
                : announcedPending === "incremental" || directoryPending
                  ? "incremental"
                  : "full";
            this.scheduleCatchupRetry(retryKind);
          }
        }
        this.updateSyncProblem();
      }
    }
  }

  async syncIncremental(): Promise<void> {
    if (this.disposed) return;
    const board = this.snapshot.board;
    if (!board) {
      await this.loadFull({ showLoading: !this.snapshot.emptyRun });
      return;
    }

    if (this.syncInFlight) {
      this.queueSync("incremental");
      return;
    }

    const epoch = ++this.requestEpoch;
    this.syncInFlight = true;
    this.queuedDirectorySyncAfterFlight = false;
    const afterSeq = this.snapshot.consumedSeq;
    const stateVersionAtStart = this.announcedStateVersion;
    const directoryVersionAtStart = this.directoryDirtyVersion;
    const directoryRevisionAtStart = this.latestDirectoryEventRevision;
    this.readFailure = null;
    let syncSucceeded = false;

    this.emit({ syncing: true, error: null });

    try {
      const delta = await this.transport.getChanges(
        this.buildChangesInput({
          runId: board.runId,
          generation: board.generation,
          afterSeq,
        }),
      );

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
        this.readFailure = "unavailable";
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
      let nextBoard = skipBoardRegression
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
            serverId: this.getEventServerId(),
            rootCommanderId: this.rootCommanderId,
            runId: board.runId,
            generation: board.generation,
            evictedThroughSeq: this.snapshot.evictedThroughSeq,
            events: this.snapshot.events,
          },
          {
            serverId: this.getEventServerId(),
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
      let nextDashboard = this.snapshot.dashboard ?? null;
      if (passesBoardRevisionGuard) {
        const deltaRemovedSet = normalizeTitleIdSet(
          deltaWithTitles.removedAgentTitleIds,
        );
        const deltaFilteredIncoming = filterTitlesExcludingRemoved(
          deltaWithTitles.agentTitles,
          deltaRemovedSet,
        );
        // Incremental deltas NEVER replace the full title map (which would wipe
        // titles for retained older history pages); merge incoming and delete
        // explicitly removed IDs only, with tombstones taking precedence.
        nextAgentTitles = reconcileSwarmAgentTitles({
          existing: this.snapshot.agentTitlesById,
          incoming: deltaFilteredIncoming,
          removedIds:
            deltaRemovedSet.size > 0 ? [...deltaRemovedSet] : undefined,
          authoritative: false,
          resetAll: false,
        });
        if (nextBoard) {
          nextBoard = sanitizeBoardAgentTitles(
            nextBoard,
            nextAgentTitles,
            deltaRemovedSet,
          );
        }

        if (this.dashboardV1Enabled && nextBoard) {
          if (delta.dashboard === null) {
            nextDashboard = null;
          } else if (
            delta.dashboard !== undefined &&
            this.isValidDashboardForScope(
              delta.dashboard,
              nextBoard.runId,
              nextBoard.generation,
              nextBoard.revision,
            )
          ) {
            // Complete replacement of directory, messageRoutes, and graph edges
            // (never accumulate graph counts across incremental pages).
            nextDashboard = delta.dashboard;
            nextBoard = mergeSwarmPoolIntoBoard(nextBoard, delta.dashboard);
          }
        }
      }

      this.emit({
        board: nextBoard,
        dashboard: nextDashboard,
        authoritativeCapacity:
          nextBoard?.authoritativeCapacity ??
          this.snapshot.authoritativeCapacity ??
          null,
        emptyRun: false,
        directoryRevoked: false,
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
      const { poolDetail } = this.snapshot;
      if (
        poolDetail.status !== "idle" &&
        delta.events.some((event) => event.taskId === poolDetail.taskId)
      ) {
        this.reloadPoolDetail();
      }

      // If more incremental pages remain immediately behind, chain a follow-up
      // incremental pull without downgrading any already-queued full refresh.
      if (delta.hasMore) {
        if (nextConsumedSeq > afterSeq) {
          this.queueSync("incremental");
        } else {
          this.emit({ needsResync: true });
        }
      } else {
        this.appliedDirectoryDirtyVersion = Math.max(
          this.appliedDirectoryDirtyVersion,
          directoryVersionAtStart,
        );
        this.latestAppliedDirectoryRevision = Math.max(
          this.latestAppliedDirectoryRevision,
          directoryRevisionAtStart,
        );
        syncSucceeded = true;
        this.ensureDirectorySubscriptionIfNeeded();
      }
    } catch (err) {
      if (this.disposed || epoch !== this.requestEpoch) {
        return;
      }
      this.readFailure = "noResponse";
      this.emit({
        syncing: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (!this.disposed && epoch === this.requestEpoch) {
        this.syncInFlight = false;
        const directoryDirtyDuringFlight =
          this.queuedDirectorySyncAfterFlight ||
          this.directoryDirtyVersion > directoryVersionAtStart;
        if (this.queuedSyncAfterFlight !== "none") {
          this.queuedDirectorySyncAfterFlight = false;
          this.drainQueuedSync();
        } else if (directoryDirtyDuringFlight) {
          this.queuedDirectorySyncAfterFlight = false;
          this.catchupRetryAttempt = 0;
          this.clearCatchupRetryTimer();
          this.drainDirectoryFollowupSync();
        } else {
          const announcedPending = this.resolvePendingAnnouncedCatchupKind();
          const directoryPending = this.hasPendingDirectoryDirty();
          if (syncSucceeded && announcedPending === "none" && !directoryPending) {
            this.awaitingSubscriptionCatchup = false;
            this.catchupRetryAttempt = 0;
            this.clearCatchupRetryTimer();
            this.finalizeConnectedIfReady();
          } else if (
            syncSucceeded &&
            (announcedPending !== "none" || directoryPending)
          ) {
            if (this.hasActiveSubscription()) {
              const retryKind =
                announcedPending === "full" ||
                (!this.snapshot.board && directoryPending)
                  ? "full"
                  : "incremental";
              this.scheduleCatchupRetry(retryKind);
            }
          } else if (
            this.hasActiveSubscription() &&
            (this.awaitingSubscriptionCatchup ||
              announcedPending !== "none" ||
              directoryPending)
          ) {
            const retryKind =
              this.snapshot.needsResync ||
              announcedPending === "full" ||
              !this.snapshot.board
                ? "full"
                : "incremental";
            this.scheduleCatchupRetry(retryKind);
          }
        }
        this.updateSyncProblem();
      }
    }
  }

  /**
   * Sends one change to the worker pool: enqueue, scale, reprioritize, cancel,
   * split, settle or send back.
   *
   * `expectedVersion` is the version the user saw of what changes: `poolVersion`
   * for `enqueue` and `scale_pool`, the task's own `version` for the rest. The
   * board revision is wrong for all of them.
   */
  async mutatePool(
    request: SwarmPoolMutateRequest,
  ): Promise<SwarmPoolWriteResult> {
    const send = this.transport.mutatePool?.bind(this.transport);
    if (!send || !this.canUsePool()) {
      return { status: "unavailable" };
    }
    const input = { ...request, ...this.buildPoolWriteScope(request) };
    return this.settlePoolWrite(input.operationId, () => send(input));
  }

  /**
   * Approves or rejects a proposed task, a worker waiting for authorization,
   * or a blocker/finding review ruling.
   *
   * `expectedVersion` is the task's own `version` for a proposal, `poolVersion`
   * for an authorization, and `ruling?.revision ?? revision` for a finding ruling.
   */
  async decidePool(
    request: SwarmPoolDecideRequest,
  ): Promise<SwarmPoolWriteResult> {
    const send = this.transport.decidePool?.bind(this.transport);
    const isFindingRuling =
      request.decision === "accept_finding" ||
      request.decision === "reject_finding";
    const allowed = isFindingRuling
      ? this.canRuleFindings()
      : this.canUsePool();
    if (!send || !allowed) {
      return { status: "unavailable" };
    }
    const input = { ...request, ...this.buildPoolWriteScope(request) };
    return this.settlePoolWrite(input.operationId, () => send(input));
  }

  private canUsePool(): boolean {
    return !this.disposed && this.poolProjectionVersion !== null;
  }

  private canRuleFindings(): boolean {
    return !this.disposed && this.includeReviewRulings;
  }

  private buildPoolWriteScope(request: {
    readonly runId?: string;
    readonly generation?: number;
    readonly operationId?: string;
  }) {
    const { board } = this.snapshot;
    return {
      workspaceId: this.workspaceId,
      rootCommanderId: this.rootCommanderId,
      runId: request.runId ?? board?.runId,
      generation: request.generation ?? board?.generation,
      operationId: request.operationId ?? createSwarmPoolOperationId(),
    };
  }

  /**
   * Waits for the receipt, then syncs whatever the outcome: a rejection usually
   * means the snapshot is behind, and after a lost response only the board can
   * tell whether the write happened. A hidden controller syncs once it is shown.
   */
  private async settlePoolWrite(
    operationId: string,
    send: () => Promise<SwarmPoolMutateOutput>,
  ): Promise<SwarmPoolWriteResult> {
    let result: SwarmPoolWriteResult;
    try {
      const receipt = await send();
      result = {
        status: receipt.ok ? receipt.mode : "rejected",
        operationId,
        receipt,
      };
    } catch (err) {
      result = {
        status: "failed",
        operationId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (!this.disposed && this.visible) {
      void this.syncIncremental();
    }
    return result;
  }

  /**
   * Opens the collaboration detail of one task in `snapshot.poolDetail`, in place
   * of any other. Until `closePoolDetail`, it reloads whenever a sync brings an
   * event about that task.
   */
  async loadPoolDetail(
    taskId: string,
    options?: { readonly includeLateProposals?: boolean },
  ): Promise<void> {
    const { board, poolDetail: previous } = this.snapshot;
    if (!this.transport.getPoolDetail || !this.canUsePool() || !board) {
      return;
    }
    const epoch = ++this.poolDetailEpoch;
    const target = {
      taskId,
      includeLateProposals: options?.includeLateProposals === true,
    };
    const lastDetail =
      previous.status !== "idle" && previous.taskId === taskId
        ? previous.detail
        : null;
    this.emit({
      poolDetail: { ...target, status: "loading", detail: lastDetail },
    });

    let next: SwarmPoolDetailState;
    try {
      const detail = await this.transport.getPoolDetail({
        workspaceId: this.workspaceId,
        rootCommanderId: this.rootCommanderId,
        runId: board.runId,
        generation: board.generation,
        ...target,
      });
      next = detail.ok
        ? { ...target, status: "ready", detail }
        : {
            ...target,
            status: "error",
            detail: lastDetail,
            code: detail.code ?? null,
            error: null,
          };
    } catch (err) {
      next = {
        ...target,
        status: "error",
        detail: lastDetail,
        code: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    // A run switch or revoke has already reset the detail to idle.
    if (
      this.disposed ||
      epoch !== this.poolDetailEpoch ||
      this.snapshot.poolDetail.status !== "loading"
    ) {
      return;
    }
    this.emit({ poolDetail: next });
  }

  closePoolDetail(): void {
    this.poolDetailEpoch += 1;
    if (this.disposed || this.snapshot.poolDetail.status === "idle") return;
    this.emit({ poolDetail: IDLE_SWARM_POOL_DETAIL });
  }

  private reloadPoolDetail(): void {
    const { poolDetail } = this.snapshot;
    if (poolDetail.status !== "idle") {
      void this.loadPoolDetail(poolDetail.taskId, poolDetail);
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
    this.emit({ loadingOlder: true });

    try {
      const result = await this.transport.getEvents({
        workspaceId: this.workspaceId,
        rootCommanderId: this.rootCommanderId,
        runId: targetRunId,
        generation: targetGeneration,
        beforeSeq,
        limit: this.pageSize,
        ...this.buildReviewRulingsOption(),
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
        this.emit({ loadingOlder: false, olderFailed: true });
        return;
      }

      const mergedWindow = mergeSwarmEvents(
        {
          serverId: this.getEventServerId(),
          rootCommanderId: this.rootCommanderId,
          runId: targetRunId,
          generation: targetGeneration,
          evictedThroughSeq: this.snapshot.evictedThroughSeq,
          events: this.snapshot.events,
        },
        {
          serverId: this.getEventServerId(),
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
        olderFailed: false,
        hasMoreOlder: nextHasMoreOlder,
        nextBeforeSeq: nextHasMoreOlder
          ? (result.nextBeforeSeq ?? oldestSeq)
          : null,
        evictedThroughSeq: nextEvicted,
        needsResync: this.snapshot.needsResync || result.needsResync,
      });
      this.updateSyncProblem();
    } catch {
      if (this.disposed || histToken !== this.historyEpoch) {
        return;
      }
      this.emit({ loadingOlder: false, olderFailed: true });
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

  handleDirectoryUpdateEvent = (
    event: SwarmDirectoryUpdatesEvent,
    options?: { readonly skipImmediateSyncPull?: boolean },
  ): void => {
    if (this.disposed || !this.visible || !this.dashboardV1Enabled) return;
    if (
      event.workspaceId.trim() !== this.workspaceId.trim() ||
      event.rootCommanderId.trim() !== this.rootCommanderId.trim()
    ) {
      return;
    }

    if (event.reason === "revoked") {
      // Immediately clear all sensitive members, off-board agents, titles,
      // routes, and navigation eligibility, release the revoked directory
      // subscription handle so manual refresh/recovery can re-subscribe cleanly,
      // and fence off any in-flight RPCs.
      this.requestEpoch += 1;
      this.historyEpoch += 1;
      this.syncInFlight = false;
      this.queuedSyncAfterFlight = "none";
      this.queuedDirectorySyncAfterFlight = false;
      this.clearCoalesceTimer();
      this.clearCatchupRetryTimer();
      this.clearDirectoryReconnectTimer();
      this.directoryReconnectAttempt = 0;
      this.directorySubscriptionToken += 1;
      if (this.unsubscribeDirectoryUpdates) {
        const releaseDir = this.unsubscribeDirectoryUpdates;
        this.unsubscribeDirectoryUpdates = null;
        try {
          releaseDir();
        } catch {
          // Ignore teardown errors on revoked directory subscription
        }
      }
      this.pendingFullResync = false;
      this.pendingIncremental = false;
      this.pendingDirectoryRefresh = false;
      this.announcedHead = null;
      this.committedRunFloor = null;
      this.latestDirectoryEventRevision = Math.max(
        this.latestDirectoryEventRevision,
        event.revision,
      );
      this.latestAppliedDirectoryRevision = this.latestDirectoryEventRevision;
      this.appliedDirectoryDirtyVersion = this.directoryDirtyVersion;
      this.hasCommittedScope = true;
      this.emit({
        board: null,
        dashboard: null,
        authoritativeCapacity: null,
        agentTitlesById: EMPTY_SWARM_AGENT_TITLES,
        events: [],
        emptyRun: false,
        directoryRevoked: true,
        directorySubscriptionState: "disconnected",
        scopeKey: this.buildScopeKey(null, 0),
        focusedMemberId: null,
        filter: { taskId: null, kind: null },
        loading: false,
        syncing: false,
        loadingOlder: false,
        error: null,
        syncProblem: null,
        hasMoreOlder: false,
        nextBeforeSeq: null,
        consumedSeq: 0,
        latestEventSeq: 0,
        latestSeq: 0,
        evictedThroughSeq: 0,
        needsResync: false,
      });
      return;
    }

    if (event.reason === "sync") {
      // Accept server reset/advance on reconnect handshake.
      this.latestDirectoryEventRevision = event.revision;
      if (
        this.unsubscribeDirectoryUpdates &&
        this.snapshot.directorySubscriptionState !== "connected"
      ) {
        this.directoryReconnectAttempt = 0;
        this.emit({ directorySubscriptionState: "connected" });
      }
      if (options?.skipImmediateSyncPull) {
        this.latestAppliedDirectoryRevision = event.revision;
        return;
      }
      this.directoryDirtyVersion += 1;
      if (this.catchupRetryTimer !== null) {
        this.clearCatchupRetryTimer();
        this.catchupRetryAttempt = 0;
      }
      this.pendingDirectoryRefresh = false;
      if (this.syncInFlight) {
        this.queuedDirectorySyncAfterFlight = true;
        return;
      }
      this.drainDirectoryFollowupSync();
      return;
    }

    // reason === "dirty": enforce monotonic revision order and drop stale packets.
    if (
      this.unsubscribeDirectoryUpdates &&
      this.snapshot.directorySubscriptionState !== "connected"
    ) {
      this.directoryReconnectAttempt = 0;
      this.emit({ directorySubscriptionState: "connected" });
    }
    if (event.revision <= this.latestDirectoryEventRevision) {
      return;
    }
    this.latestDirectoryEventRevision = event.revision;
    this.directoryDirtyVersion += 1;
    if (this.catchupRetryTimer !== null) {
      this.clearCatchupRetryTimer();
      this.catchupRetryAttempt = 0;
    }

    if (this.syncInFlight) {
      this.queuedDirectorySyncAfterFlight = true;
      return;
    }

    this.pendingDirectoryRefresh = true;
    this.scheduleCoalescedFlush();
  };

  private drainDirectoryFollowupSync(): void {
    if (this.disposed || !this.visible || this.syncInFlight) {
      return;
    }
    if (!this.snapshot.board || this.snapshot.needsResync) {
      void this.loadFull({ showLoading: false });
    } else {
      void this.syncIncremental();
    }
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
      this.queuedDirectorySyncAfterFlight ||
      this.hasPendingDirectoryDirty() ||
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
      const shouldDir = this.pendingDirectoryRefresh;
      this.pendingFullResync = false;
      this.pendingIncremental = false;
      this.pendingDirectoryRefresh = false;

      if (shouldFull) {
        if (this.syncInFlight) {
          this.queueSync("full");
        } else {
          void this.loadFull({ showLoading: false });
        }
      } else if (shouldDir && (!this.snapshot.board || this.snapshot.needsResync)) {
        if (this.syncInFlight) {
          this.queuedDirectorySyncAfterFlight = true;
        } else {
          void this.loadFull({ showLoading: false });
        }
      } else if (shouldInc || shouldDir) {
        if (this.syncInFlight) {
          if (shouldInc) {
            this.queueSync("incremental");
          } else {
            this.queuedDirectorySyncAfterFlight = true;
          }
        } else {
          void this.syncIncremental();
        }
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
    const attemptToken = ++this.subscriptionToken;
    let attemptClosed = false;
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
            if (
              attemptClosed ||
              this.disposed ||
              attemptToken !== this.subscriptionToken
            ) {
              return;
            }
            attemptClosed = true;
            this.subscriptionToken += 1;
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
      if (!attemptClosed && attemptToken === this.subscriptionToken) {
        attemptClosed = true;
        this.subscriptionToken += 1;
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
      }
      return;
    }

    // Guard against synchronous `onClosed`, hide, or `dispose` fired before
    // `subscribeUpdates(...)` returned. Attach a rejection handler to
    // `handle.ready` before releasing so a subsequent rejection never leaks an
    // unhandledRejection (R4-2-P1-1).
    if (
      attemptClosed ||
      this.disposed ||
      !this.visible ||
      attemptToken !== this.subscriptionToken
    ) {
      swallowReadyRejection(handle);
      try {
        handle();
      } catch {
        // Ignore cleanup errors on invalidated handle
      }
      return;
    }

    this.unsubscribeUpdates = handle;
    const hasAsyncReady = Boolean(
      handle.ready && typeof handle.ready.then === "function",
    );

    const onReady = () => {
      if (
        attemptClosed ||
        this.disposed ||
        !this.visible ||
        attemptToken !== this.subscriptionToken ||
        this.unsubscribeUpdates !== handle
      ) {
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
        if (
          attemptClosed ||
          this.disposed ||
          attemptToken !== this.subscriptionToken ||
          this.unsubscribeUpdates !== handle
        ) {
          return;
        }
        attemptClosed = true;
        this.subscriptionToken += 1;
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
    if (this.disposed || !this.visible || this.reconnectTimer !== null) {
      return;
    }
    if (this.reconnectAttempt >= this.reconnectDelaysMs.length) {
      this.updateSyncProblem();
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
    const directoryPending = this.hasPendingDirectoryDirty();
    const needsCatchup =
      this.awaitingSubscriptionCatchup ||
      announcedPending !== "none" ||
      directoryPending;
    if (
      this.disposed ||
      !this.visible ||
      !this.hasActiveSubscription() ||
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
      // Bounded backoff budget exhausted while still behind announced head,
      // pending directory invalidation, or requiring full resync: expose honest
      // degraded resync state.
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
      const stillDirectoryPending = this.hasPendingDirectoryDirty();
      if (
        this.disposed ||
        !this.visible ||
        !this.hasActiveSubscription() ||
        (!this.awaitingSubscriptionCatchup &&
          stillPending === "none" &&
          !stillDirectoryPending)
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

  private degradeDirectorySubscription(): void {
    this.directorySubscriptionSupported = false;
    this.clearDirectoryReconnectTimer();
    this.directoryReconnectAttempt = 0;
    this.appliedDirectoryDirtyVersion = this.directoryDirtyVersion;
    if (
      this.snapshot.directorySubscriptionDegraded !== true ||
      this.snapshot.directorySubscriptionSupported !== false ||
      this.snapshot.directorySubscriptionState !== "disconnected"
    ) {
      this.emit({
        directorySubscriptionDegraded: true,
        directorySubscriptionSupported: false,
        directorySubscriptionState: "disconnected",
      });
    }
  }

  /**
   * Re-establishes the v1 directory invalidation subscription whenever
   * authorization is active/restored (via board push, reconnect, or manual
   * refresh) and no active directory subscription handle or pending backoff
   * reconnect timer exists (R2-2-P1-1 / R3-2-P1-1).
   */
  private ensureDirectorySubscriptionIfNeeded(): void {
    if (
      this.disposed ||
      !this.visible ||
      !this.dashboardV1Enabled ||
      !this.directorySubscriptionSupported ||
      this.unsubscribeDirectoryUpdates ||
      this.directoryReconnectTimer !== null ||
      this.snapshot.directoryRevoked === true
    ) {
      return;
    }
    this.clearDirectoryReconnectTimer();
    this.directoryReconnectAttempt = 0;
    this.ensureDirectorySubscription({
      isReconnect: true,
      skipSyncImmediateCatchup: true,
    });
  }

  private ensureDirectorySubscription(options: {
    readonly isReconnect: boolean;
    readonly skipSyncImmediateCatchup?: boolean;
  }): void {
    if (
      !this.dashboardV1Enabled ||
      !this.directorySubscriptionSupported ||
      this.unsubscribeDirectoryUpdates ||
      this.disposed ||
      !this.visible ||
      typeof this.transport.subscribeDirectoryUpdates !== "function"
    ) {
      return;
    }
    this.clearDirectoryReconnectTimer();
    const attemptToken = ++this.directorySubscriptionToken;
    let attemptClosed = false;
    let subscribingNow = true;
    let handle: SwarmDirectoryUpdatesSubscriptionHandle;
    try {
      handle = this.transport.subscribeDirectoryUpdates(
        {
          workspaceId: this.workspaceId,
          rootCommanderId: this.rootCommanderId,
        },
        (event) => {
          if (
            attemptClosed ||
            this.disposed ||
            !this.visible ||
            attemptToken !== this.directorySubscriptionToken
          ) {
            return;
          }
          this.handleDirectoryUpdateEvent(event, {
            skipImmediateSyncPull:
              subscribingNow && options.skipSyncImmediateCatchup === true,
          });
        },
        {
          onClosed: (closed) => {
            if (
              attemptClosed ||
              this.disposed ||
              attemptToken !== this.directorySubscriptionToken
            ) {
              return;
            }
            attemptClosed = true;
            this.directorySubscriptionToken += 1;
            this.unsubscribeDirectoryUpdates = null;
            if (isUnsupportedDirectorySubscriptionError(closed?.error)) {
              this.degradeDirectorySubscription();
              return;
            }
            this.emit({ directorySubscriptionState: "disconnected" });
            if (this.visible) {
              this.scheduleDirectoryReconnect();
            }
          },
        },
      );
    } catch (err) {
      subscribingNow = false;
      if (!attemptClosed && attemptToken === this.directorySubscriptionToken) {
        attemptClosed = true;
        this.directorySubscriptionToken += 1;
        this.unsubscribeDirectoryUpdates = null;
        if (isUnsupportedDirectorySubscriptionError(err)) {
          this.degradeDirectorySubscription();
          return;
        }
        this.emit({ directorySubscriptionState: "disconnected" });
        if (this.visible) {
          this.scheduleDirectoryReconnect();
        }
      }
      return;
    }
    subscribingNow = false;

    // Guard against synchronous `onClosed`, `revoked`, hide, or `dispose` fired
    // before `subscribeDirectoryUpdates(...)` returned (R3-2-P1-1 / R4-2-P1-1).
    // Always attach a rejection handler to `handle.ready` before releasing so a
    // subsequent rejection never triggers an unhandledRejection.
    if (
      attemptClosed ||
      this.disposed ||
      !this.visible ||
      attemptToken !== this.directorySubscriptionToken
    ) {
      swallowReadyRejection(handle);
      try {
        handle();
      } catch {
        // Ignore cleanup errors on invalidated handle
      }
      return;
    }

    this.unsubscribeDirectoryUpdates = handle;
    const hasAsyncReady = Boolean(
      handle.ready && typeof handle.ready.then === "function",
    );
    if (hasAsyncReady && handle.ready) {
      this.emit({
        directorySubscriptionState: options.isReconnect
          ? "reconnecting"
          : "connecting",
      });
      handle.ready.then(
        () => {
          if (
            attemptClosed ||
            this.disposed ||
            !this.visible ||
            attemptToken !== this.directorySubscriptionToken ||
            this.unsubscribeDirectoryUpdates !== handle
          ) {
            return;
          }
          this.directoryReconnectAttempt = 0;
          this.emit({ directorySubscriptionState: "connected" });
        },
        (err) => {
          if (
            attemptClosed ||
            this.disposed ||
            attemptToken !== this.directorySubscriptionToken ||
            this.unsubscribeDirectoryUpdates !== handle
          ) {
            return;
          }
          attemptClosed = true;
          this.directorySubscriptionToken += 1;
          const current = this.unsubscribeDirectoryUpdates;
          this.unsubscribeDirectoryUpdates = null;
          if (current) {
            try {
              current();
            } catch {
              // Ignore cleanup errors on failed directory subscribe
            }
          }
          if (isUnsupportedDirectorySubscriptionError(err)) {
            this.degradeDirectorySubscription();
            return;
          }
          this.emit({ directorySubscriptionState: "disconnected" });
          if (this.visible) {
            this.scheduleDirectoryReconnect();
          }
        },
      );
    } else {
      this.directoryReconnectAttempt = 0;
      this.emit({ directorySubscriptionState: "connected" });
    }
  }

  private scheduleDirectoryReconnect(): void {
    if (
      !this.dashboardV1Enabled ||
      !this.directorySubscriptionSupported ||
      this.disposed ||
      !this.visible ||
      this.directoryReconnectTimer !== null
    ) {
      return;
    }
    if (this.directoryReconnectAttempt >= this.reconnectDelaysMs.length) {
      this.updateSyncProblem();
      return;
    }

    const delayMs =
      this.reconnectDelaysMs[this.directoryReconnectAttempt] ?? 2_000;
    this.directoryReconnectAttempt += 1;

    this.directoryReconnectTimer = this.timers.setTimeout(() => {
      this.directoryReconnectTimer = null;
      if (
        this.disposed ||
        !this.visible ||
        this.unsubscribeDirectoryUpdates ||
        !this.dashboardV1Enabled
      ) {
        return;
      }
      this.emit({ directorySubscriptionState: "reconnecting" });
      this.ensureDirectorySubscription({ isReconnect: true });
    }, delayMs);
  }

  private clearDirectoryReconnectTimer(): void {
    if (this.directoryReconnectTimer !== null) {
      this.timers.clearTimeout(this.directoryReconnectTimer);
      this.directoryReconnectTimer = null;
    }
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
    this.clearDirectoryReconnectTimer();
    this.clearCatchupRetryTimer();
    this.catchupRetryAttempt = 0;
    this.pendingCatchupKind = "incremental";
    this.pendingFullResync = false;
    this.pendingIncremental = false;
    this.pendingDirectoryRefresh = false;
    this.queuedDirectorySyncAfterFlight = false;
    this.subscriptionConfirmed = false;
    this.awaitingSubscriptionCatchup = false;
    this.subscriptionToken += 1;
    this.directorySubscriptionToken += 1;
    if (this.unsubscribeUpdates) {
      const release = this.unsubscribeUpdates;
      this.unsubscribeUpdates = null;
      try {
        release();
      } catch {
        // Ignore teardown errors
      }
    }
    if (this.unsubscribeDirectoryUpdates) {
      const release = this.unsubscribeDirectoryUpdates;
      this.unsubscribeDirectoryUpdates = null;
      try {
        release();
      } catch {
        // Ignore teardown errors
      }
    }
  }
}
