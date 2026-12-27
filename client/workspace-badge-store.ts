import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  getWorkspaceBadgesSnapshotRpc,
  workspaceBadgesSubscription,
  type WorkspaceBadgesEvent,
  type WorkspaceBadgesSnapshot,
  type WorkspaceTeamBadge,
} from "../shared/contracts.ts";

export type WorkspaceBadgeSubscriptionHandle = (() => void) & {
  readonly ready?: Promise<void>;
  readonly awaitingReady?: boolean;
};

export interface WorkspaceBadgeTransport {
  subscribe(
    onEvent: (event: WorkspaceBadgesEvent) => void,
    options?: {
      onClosed?: (closed: { error?: Error }) => void;
      onReady?: () => void;
    },
  ): WorkspaceBadgeSubscriptionHandle;
  getSnapshot(): Promise<WorkspaceBadgesSnapshot>;
}

export interface WorkspaceBadgeTimerApi {
  readonly setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface WorkspaceBadgeHostStoreSnapshot {
  readonly epoch: string;
  readonly seq: number;
  readonly complete: boolean;
  readonly connected: boolean;
  readonly byWorkspaceId: ReadonlyMap<string, WorkspaceTeamBadge>;
}

export type WorkspaceBadgeTone = "muted" | "success" | "warning" | "danger" | "info";

export type WorkspaceRowBadgeLabelSpec =
  | {
      readonly labelKey: "badge.runningAndAttentionShort";
      readonly labelParams: {
        readonly running: number;
        readonly attention: number;
      };
    }
  | {
      readonly labelKey: "badge.attentionShort";
      readonly labelParams: { readonly count: number };
    }
  | {
      readonly labelKey: "badge.runningShort";
      readonly labelParams: { readonly count: number };
    }
  | {
      readonly labelKey: "badge.activeRunsShort";
      readonly labelParams: { readonly count: number };
    }
  | {
      readonly labelKey: "badge.drainingShort";
      readonly labelParams: Readonly<Record<string, never>>;
    };

export type WorkspaceRowBadgeA11ySpec =
  | {
      readonly a11yKey: "badge.a11yAttention";
      readonly a11yParams: {
        readonly running: number;
        readonly attention: number;
        readonly errors: number;
        readonly warnings: number;
        readonly blocked: number;
      };
    }
  | {
      readonly a11yKey: "badge.a11yRunning";
      readonly a11yParams: {
        readonly running: number;
        readonly activeRuns: number;
      };
    }
  | {
      readonly a11yKey: "badge.a11yRunningMembersOnly";
      readonly a11yParams: { readonly running: number };
    }
  | {
      readonly a11yKey: "badge.a11yActiveRuns";
      readonly a11yParams: { readonly activeRuns: number };
    }
  | {
      readonly a11yKey: "badge.a11yDraining";
      readonly a11yParams: { readonly drainingRuns: number };
    };

export type WorkspaceRowBadgePresentation = {
  readonly visible: boolean;
  readonly tone: WorkspaceBadgeTone;
  readonly icon: "AlertTriangle" | "Zap" | "Clock";
} & WorkspaceRowBadgeLabelSpec &
  WorkspaceRowBadgeA11ySpec;

export function deriveWorkspaceRowBadgePresentation(
  badge: WorkspaceTeamBadge | null | undefined,
): WorkspaceRowBadgePresentation | null {
  if (!badge) return null;

  const running = Math.max(0, Math.trunc(badge.running));
  const attention = Math.max(0, Math.trunc(badge.attention));
  const activeRuns = Math.max(0, Math.trunc(badge.activeRuns));
  const drainingRuns = Math.max(0, Math.trunc(badge.drainingRuns));
  const blockedTasks = Math.max(0, Math.trunc(badge.blockedTasks));
  const warnings = Math.max(0, Math.trunc(badge.warnings));
  const errors = Math.max(0, Math.trunc(badge.errors));

  const effectiveAttention = Math.max(attention, errors + warnings + blockedTasks);
  if (
    running === 0 &&
    effectiveAttention === 0 &&
    activeRuns === 0 &&
    drainingRuns === 0
  ) {
    return null;
  }

  const tone: WorkspaceBadgeTone =
    errors > 0
      ? "danger"
      : effectiveAttention > 0
        ? "warning"
        : running > 0 || activeRuns > 0
          ? "info"
          : "muted";

  if (effectiveAttention > 0) {
    const labelSpec: WorkspaceRowBadgeLabelSpec =
      running > 0
        ? {
            labelKey: "badge.runningAndAttentionShort",
            labelParams: { running, attention: effectiveAttention },
          }
        : {
            labelKey: "badge.attentionShort",
            labelParams: { count: effectiveAttention },
          };
    return {
      visible: true,
      tone,
      icon: "AlertTriangle",
      ...labelSpec,
      a11yKey: "badge.a11yAttention",
      a11yParams: {
        running,
        attention: effectiveAttention,
        errors,
        warnings,
        blocked: blockedTasks,
      },
    };
  }

  if (running > 0) {
    const a11ySpec: WorkspaceRowBadgeA11ySpec =
      activeRuns > 0
        ? {
            a11yKey: "badge.a11yRunning",
            a11yParams: { running, activeRuns },
          }
        : {
            a11yKey: "badge.a11yRunningMembersOnly",
            a11yParams: { running },
          };
    return {
      visible: true,
      tone,
      icon: "Zap",
      labelKey: "badge.runningShort",
      labelParams: { count: running },
      ...a11ySpec,
    };
  }

  if (activeRuns > 0) {
    return {
      visible: true,
      tone,
      icon: "Zap",
      labelKey: "badge.activeRunsShort",
      labelParams: { count: activeRuns },
      a11yKey: "badge.a11yActiveRuns",
      a11yParams: { activeRuns },
    };
  }

  return {
    visible: true,
    tone: "muted",
    icon: "Clock",
    labelKey: "badge.drainingShort",
    labelParams: {},
    a11yKey: "badge.a11yDraining",
    a11yParams: { drainingRuns },
  };
}

const DEFAULT_RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000] as const;
const MAX_FAST_PROGRESS_CATCHUPS = 1;

/**
 * Per-host ref-counted external store for workspace team badges.
 *
 * Guarantees:
 * - N mounted `<WorkspaceTeamBadge>` rows (e.g. 300 rows) share exactly 1
 *   upstream `team.workspace_badges` subscription.
 * - Releasing the final listener immediately releases the upstream subscription
 *   and clears any pending reconnect/recovery timers.
 * - Zero periodic polling timers: idle for 60s triggers 0 RPCs.
 * - Epoch fencing discards stale-epoch events and immediately invalidates
 *   in-flight snapshot RPCs when the stream switches epoch.
 * - Tracks highest seen sequence during gap recovery and shares a single
 *   cross-subscription bounded exponential backoff across snapshot failures,
 *   incomplete (`complete: false`) responses, and insufficient coverage.
 */
export class WorkspaceBadgeHostStore {
  private readonly transport: WorkspaceBadgeTransport;
  private readonly timers: WorkspaceBadgeTimerApi;
  private readonly reconnectDelaysMs: readonly number[];
  private readonly maxRecoveryAttempts: number;

  private listeners = new Set<() => void>();
  private retiredEpochs = new Set<string>();
  private unsubscribeUpstream: (() => void) | null = null;
  private subscriptionToken = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryAttempt = 0;
  private fastCatchupUsed = 0;
  private snapshotFetchInFlight = false;
  private snapshotFetchEpoch = 0;
  private highestSeenSeq = 0;
  private disposed = false;

  private state: WorkspaceBadgeHostStoreSnapshot = {
    epoch: "",
    seq: 0,
    complete: false,
    connected: false,
    byWorkspaceId: new Map<string, WorkspaceTeamBadge>(),
  };

  constructor(options: {
    readonly transport: WorkspaceBadgeTransport;
    readonly timers?: WorkspaceBadgeTimerApi;
    readonly reconnectDelaysMs?: readonly number[];
    readonly maxRecoveryAttempts?: number;
  }) {
    this.transport = options.transport;
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle),
    };
    this.reconnectDelaysMs =
      options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    this.maxRecoveryAttempts =
      options.maxRecoveryAttempts ?? Math.max(1, this.reconnectDelaysMs.length);
  }

  getListenerCount(): number {
    return this.listeners.size;
  }

  hasActiveSubscription(): boolean {
    return this.unsubscribeUpstream !== null;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  getSnapshot = (): WorkspaceBadgeHostStoreSnapshot => {
    return this.state;
  };

  getWorkspaceBadge(workspaceId: string): WorkspaceTeamBadge | null {
    return this.state.byWorkspaceId.get(workspaceId) ?? null;
  }

  subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) {
      return () => {};
    }
    const wasEmpty = this.listeners.size === 0;
    this.listeners.add(listener);

    if (wasEmpty) {
      this.startUpstreamSubscription();
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.stopUpstreamSubscription();
      }
    };
  };

  /**
   * Manual or gap-triggered one-shot snapshot fallback (`team.workspace_badges_snapshot`).
   */
  async refreshSnapshot(): Promise<void> {
    if (this.disposed || this.listeners.size === 0) return;
    if (this.snapshotFetchInFlight) return;

    this.clearRecoveryTimer();
    this.snapshotFetchInFlight = true;
    const token = ++this.snapshotFetchEpoch;
    const seqBefore = this.state.seq;
    const epochBefore = this.state.epoch;

    let applied = false;
    try {
      const snap = await this.transport.getSnapshot();
      if (
        this.disposed ||
        this.listeners.size === 0 ||
        token !== this.snapshotFetchEpoch
      ) {
        return;
      }
      this.applyEvent(snap, "snapshot_rpc");
      applied = true;
    } catch {
      // Fall through to bounded exponential backoff recovery below so a transient
      // snapshot RPC failure never stalls a connected store on an outdated seq.
    } finally {
      if (token === this.snapshotFetchEpoch) {
        this.snapshotFetchInFlight = false;
      }
    }

    if (
      this.disposed ||
      this.listeners.size === 0 ||
      token !== this.snapshotFetchEpoch
    ) {
      return;
    }

    const isHealthy =
      this.state.epoch !== "" &&
      this.state.complete &&
      this.state.seq >= this.highestSeenSeq;

    if (applied && isHealthy) {
      this.resetRecoveryBudget();
      return;
    }

    // If the snapshot RPC failed while we are still missing coverage, schedule
    // bounded exponential backoff retry instead of stalling forever.
    if (!applied) {
      if (!isHealthy) {
        this.scheduleSnapshotRecovery("snapshot_retry");
      }
      return;
    }

    // Snapshot succeeded, but is either incomplete (`complete: false`) or lagged
    // behind stream deltas that arrived mid-RPC (`seq < highestSeenSeq`).
    const madeProgress =
      this.state.epoch !== epochBefore || this.state.seq > seqBefore;
    if (
      this.state.complete &&
      madeProgress &&
      this.fastCatchupUsed < MAX_FAST_PROGRESS_CATCHUPS
    ) {
      this.fastCatchupUsed += 1;
      void this.refreshSnapshot();
      return;
    }

    // Persistent `complete: false` or repeated insufficient coverage: use the
    // shared cross-subscription bounded exponential backoff timer (never zero-delay
    // tight-loop retries or unbounded resubscribe storms).
    const shouldResubscribe =
      this.maxRecoveryAttempts >= 2 &&
      this.recoveryAttempt === this.maxRecoveryAttempts - 2;
    this.scheduleSnapshotRecovery(
      shouldResubscribe ? "resubscribe" : "snapshot_retry",
    );
  }

  applyEvent(
    event: WorkspaceBadgesEvent,
    source: "stream" | "snapshot_rpc" = "stream",
  ): void {
    if (this.disposed) return;

    // 1. Epoch fencing: strictly ignore events from already-retired epochs
    if (
      this.state.epoch !== "" &&
      event.epoch !== this.state.epoch &&
      this.retiredEpochs.has(event.epoch)
    ) {
      return;
    }

    // 2. Newer epoch transition (first epoch or fresh unseen epoch)
    if (event.epoch !== this.state.epoch) {
      if (source === "stream") {
        // Immediately invalidate any in-flight snapshot RPC from the prior epoch
        // so a late response from an intermediate/older epoch can never reverse epochs.
        this.snapshotFetchEpoch += 1;
        this.snapshotFetchInFlight = false;
        this.fastCatchupUsed = 0;
        this.clearRecoveryTimer();
      }
      if (this.state.epoch !== "") {
        this.retiredEpochs.add(this.state.epoch);
      }
      this.highestSeenSeq = event.seq;

      if (event.type === "snapshot") {
        const nextMap = new Map<string, WorkspaceTeamBadge>();
        for (const row of event.rows) {
          nextMap.set(row.workspaceId, row);
        }
        this.updateState({
          epoch: event.epoch,
          seq: event.seq,
          complete: event.complete,
          byWorkspaceId: nextMap,
        });
        if (event.complete) {
          this.resetRecoveryBudget();
        } else if (source === "stream") {
          this.triggerIncompleteRecovery();
        }
        return;
      }

      // Delta or reset on a newer epoch without a snapshot yet:
      // clear stale epoch state and request an authoritative snapshot.
      this.updateState({
        epoch: event.epoch,
        seq: event.type === "reset" ? event.seq : 0,
        complete: false,
        byWorkspaceId: new Map<string, WorkspaceTeamBadge>(),
      });
      this.triggerIncompleteRecovery();
      return;
    }

    // 3. Same epoch handling
    if (source === "stream") {
      this.highestSeenSeq = Math.max(this.highestSeenSeq, event.seq);
    }

    if (event.type === "snapshot") {
      if (event.seq < this.state.seq) {
        return;
      }
      const nextMap = new Map<string, WorkspaceTeamBadge>();
      for (const row of event.rows) {
        nextMap.set(row.workspaceId, row);
      }
      this.updateState({
        epoch: event.epoch,
        seq: event.seq,
        complete: event.complete,
        byWorkspaceId: nextMap,
      });
      if (event.complete && event.seq >= this.highestSeenSeq) {
        this.resetRecoveryBudget();
      } else if (!event.complete && source === "stream") {
        this.triggerIncompleteRecovery();
      }
      return;
    }

    if (event.type === "reset") {
      if (
        event.seq <= this.state.seq &&
        this.state.byWorkspaceId.size === 0 &&
        !this.state.complete
      ) {
        return;
      }
      this.updateState({
        epoch: event.epoch,
        seq: Math.max(this.state.seq, event.seq),
        complete: false,
        byWorkspaceId: new Map<string, WorkspaceTeamBadge>(),
      });
      this.triggerIncompleteRecovery();
      return;
    }

    // event.type === "delta" in same epoch
    if (event.seq <= this.state.seq) {
      return;
    }

    // Sequence gap or incomplete base snapshot -> request authoritative snapshot
    if (!this.state.complete || event.seq > this.state.seq + 1) {
      this.triggerIncompleteRecovery();
      return;
    }

    const nextMap = new Map(this.state.byWorkspaceId);
    for (const removedId of event.removedWorkspaceIds) {
      nextMap.delete(removedId);
    }
    for (const row of event.rows) {
      nextMap.set(row.workspaceId, row);
    }
    this.updateState({
      epoch: event.epoch,
      seq: event.seq,
      byWorkspaceId: nextMap,
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopUpstreamSubscription();
    this.listeners.clear();
  }

  private resetRecoveryBudget(): void {
    this.clearRecoveryTimer();
    this.recoveryAttempt = 0;
    this.fastCatchupUsed = 0;
  }

  private triggerIncompleteRecovery(): void {
    if (this.disposed || this.listeners.size === 0) return;
    if (this.snapshotFetchInFlight || this.recoveryTimer !== null) return;
    if (this.recoveryAttempt === 0) {
      void this.refreshSnapshot();
      return;
    }
    this.scheduleSnapshotRecovery("snapshot_retry");
  }

  private scheduleSnapshotRecovery(
    mode: "snapshot_retry" | "resubscribe",
  ): void {
    if (
      this.disposed ||
      this.listeners.size === 0 ||
      this.recoveryTimer !== null ||
      this.recoveryAttempt >= this.maxRecoveryAttempts
    ) {
      return;
    }
    const idx = Math.min(
      this.recoveryAttempt,
      Math.max(0, this.reconnectDelaysMs.length - 1),
    );
    const delayMs = this.reconnectDelaysMs[idx] ?? 2_000;
    this.recoveryAttempt += 1;

    this.recoveryTimer = this.timers.setTimeout(() => {
      this.recoveryTimer = null;
      if (this.disposed || this.listeners.size === 0) return;
      if (mode === "resubscribe") {
        this.resubscribeUpstream();
      } else {
        void this.refreshSnapshot();
      }
    }, delayMs);
  }

  private clearRecoveryTimer(): void {
    if (this.recoveryTimer !== null) {
      this.timers.clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  private resubscribeUpstream(): void {
    if (this.disposed || this.listeners.size === 0) return;
    // Preserve `recoveryAttempt` across resubscription so persistent
    // `complete: false` responses never trigger an unthrottled resubscribe storm.
    this.teardownUpstreamConnection({ resetRecoveryBudget: false });
    this.startUpstreamSubscription();
  }

  private startUpstreamSubscription(): void {
    if (this.disposed || this.unsubscribeUpstream !== null) {
      return;
    }
    this.clearReconnectTimer();
    const token = ++this.subscriptionToken;

    const handleReady = () => {
      if (this.disposed || this.listeners.size === 0 || token !== this.subscriptionToken) {
        return;
      }
      this.reconnectAttempt = 0;
      if (!this.state.connected) {
        this.updateState({ connected: true });
      }
    };

    const handleClosed = () => {
      if (token !== this.subscriptionToken) {
        return;
      }
      this.unsubscribeUpstream = null;
      if (this.disposed || this.listeners.size === 0) {
        return;
      }
      this.updateState({ connected: false });
      this.scheduleReconnect();
    };

    let handle: WorkspaceBadgeSubscriptionHandle;
    try {
      handle = this.transport.subscribe(
        (event) => {
          if (
            this.disposed ||
            this.listeners.size === 0 ||
            token !== this.subscriptionToken
          ) {
            return;
          }
          this.reconnectAttempt = 0;
          if (!this.state.connected) {
            this.updateState({ connected: true });
          }
          this.applyEvent(event, "stream");
        },
        {
          onReady: handleReady,
          onClosed: handleClosed,
        },
      );
    } catch {
      this.unsubscribeUpstream = null;
      this.updateState({ connected: false });
      this.scheduleReconnect();
      return;
    }

    this.unsubscribeUpstream = handle;

    if (handle.ready && typeof handle.ready.then === "function") {
      handle.ready.then(handleReady, () => {
        if (token !== this.subscriptionToken) return;
        const current = this.unsubscribeUpstream;
        this.unsubscribeUpstream = null;
        if (current) {
          try {
            current();
          } catch {
            // Ignore cleanup errors after handshake failure
          }
        }
        if (this.disposed || this.listeners.size === 0) return;
        this.updateState({ connected: false });
        this.scheduleReconnect();
      });
    } else if (!handle.awaitingReady) {
      handleReady();
    }
  }

  private stopUpstreamSubscription(): void {
    this.teardownUpstreamConnection({ resetRecoveryBudget: true });
  }

  private teardownUpstreamConnection(options: {
    readonly resetRecoveryBudget: boolean;
  }): void {
    this.clearReconnectTimer();
    this.clearRecoveryTimer();
    this.subscriptionToken += 1;
    this.snapshotFetchEpoch += 1;
    this.snapshotFetchInFlight = false;
    this.reconnectAttempt = 0;
    if (options.resetRecoveryBudget) {
      this.recoveryAttempt = 0;
      this.fastCatchupUsed = 0;
    }

    if (this.unsubscribeUpstream) {
      const release = this.unsubscribeUpstream;
      this.unsubscribeUpstream = null;
      try {
        release();
      } catch {
        // Ignore release errors during unmount/shutdown
      }
    }

    if (this.state.connected) {
      this.state = { ...this.state, connected: false };
    }
  }

  private scheduleReconnect(): void {
    if (
      this.disposed ||
      this.listeners.size === 0 ||
      this.reconnectTimer !== null
    ) {
      return;
    }
    const idx = Math.min(
      this.reconnectAttempt,
      Math.max(0, this.reconnectDelaysMs.length - 1),
    );
    const delayMs = this.reconnectDelaysMs[idx] ?? 2_000;
    this.reconnectAttempt += 1;

    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.listeners.size === 0) return;
      this.startUpstreamSubscription();
      void this.refreshSnapshot();
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private updateState(patch: Partial<WorkspaceBadgeHostStoreSnapshot>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export function createClientWorkspaceBadgeTransport(
  client: Pick<PluginClientContext, "rpc" | "subscribe">,
): WorkspaceBadgeTransport {
  return {
    subscribe: (onEvent, options) => {
      let closed = false;
      let released = false;
      const notifyClosed = (closedInfo: { error?: Error }) => {
        if (closed || released) return;
        closed = true;
        options?.onClosed?.(closedInfo);
      };

      const handle = client.subscribe(
        workspaceBadgesSubscription,
        {},
        (event) => {
          if (closed || released) return;
          onEvent(event);
        },
        {
          onClosed: (info) => {
            notifyClosed(info ?? {});
          },
        },
      );

      const hasReady = Boolean(
        handle.ready && typeof handle.ready.then === "function",
      );
      if (hasReady && handle.ready) {
        // Always attach both fulfillment and rejection handlers to SDK `ready`
        // so handshake failures or early releases NEVER trigger `unhandledRejection`.
        handle.ready.then(
          () => {
            if (closed || released) return;
            options?.onReady?.();
          },
          (err) => {
            if (released) return;
            try {
              handle();
            } catch {
              // Ignore cleanup errors on failed handshake
            }
            const error = err instanceof Error ? err : new Error(String(err));
            notifyClosed({ error });
          },
        );
      }

      const releaseFn = () => {
        if (released) return;
        released = true;
        handle();
      };

      return Object.assign(releaseFn, { awaitingReady: hasReady });
    },
    getSnapshot: () => client.rpc(getWorkspaceBadgesSnapshotRpc, {}),
  };
}

/**
 * Per-contribution isolated registry for WorkspaceBadgeHostStore instances.
 * Each `contribute(client)` registration owns its own registry and cleanup
 * boundary so multiple hosts never share or overwrite transport bindings, and
 * unloading one host never disposes another host's badge store.
 */
export class WorkspaceBadgeRegistry {
  private readonly transportFactory: (
    hostId: string,
  ) => WorkspaceBadgeTransport | null;
  private readonly stores = new Map<string, WorkspaceBadgeHostStore>();
  private disposed = false;

  constructor(
    transportFactory: (hostId: string) => WorkspaceBadgeTransport | null,
  ) {
    this.transportFactory = transportFactory;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  getOrCreateStore(
    hostId: string,
    transportOverride?: WorkspaceBadgeTransport,
  ): WorkspaceBadgeHostStore | null {
    if (this.disposed) {
      return null;
    }
    const key = hostId.trim() || "default";
    const existing = this.stores.get(key);
    if (existing && !existing.isDisposed()) {
      return existing;
    }
    const transport = transportOverride ?? this.transportFactory(key);
    if (!transport) {
      return null;
    }
    const created = new WorkspaceBadgeHostStore({ transport });
    this.stores.set(key, created);
    return created;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const store of this.stores.values()) {
      store.dispose();
    }
    this.stores.clear();
  }
}

export function createWorkspaceBadgeRegistry(
  clientOrFactory:
    | Pick<PluginClientContext, "rpc" | "subscribe">
    | ((hostId: string) => WorkspaceBadgeTransport | null),
): WorkspaceBadgeRegistry {
  const factory =
    typeof clientOrFactory === "function"
      ? clientOrFactory
      : () => createClientWorkspaceBadgeTransport(clientOrFactory);
  return new WorkspaceBadgeRegistry(factory);
}
