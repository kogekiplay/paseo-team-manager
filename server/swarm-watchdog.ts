import type { SwarmWatchdogSummary } from "../shared/swarm-watchdog.ts";

const MAX_DELAY_MS = 2_147_483_647;
const EXPIRY_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

/** A failed transition can precede creation of its first durable deadline. */
export class SwarmWatchdogRetry extends Error {}

type TimerHandle = number | { unref?(): void };

export interface SwarmWatchdogSchedulerOptions {
  evaluateRoot: (rootKey: string, nowMs: number) => Promise<SwarmWatchdogSummary | null>;
  isEnabled?: () => boolean;
  expiresAtMs?: (rootKey: string) => number | null;
  runtimeDeadlineMs?: (rootKey: string) => number | null;
  cooldownMs?: number;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimeoutFn?(handle: TimerHandle): void;
}

export interface SwarmWatchdogUpdateEvent {
  readonly rootKey: string;
  readonly summary: SwarmWatchdogSummary;
}

type Listener = (event: SwarmWatchdogUpdateEvent) => void;

interface RootState {
  summary: SwarmWatchdogSummary | null;
  deadlineMs: number | null;
  lastUpdate?: { signature: string; atMs: number };
  dirty: boolean;
  expiryRetries: number;
  pending?: Promise<void>;
}

function alertSignature(summary: SwarmWatchdogSummary) {
  const alerts = summary.warnings.map(warning => {
    const { id, kind, severity, taskId, agentId, dispatchId, claimId, workerId, workerEpoch, slotId } = warning;
    return JSON.stringify([id, kind, severity, taskId, agentId, dispatchId, claimId, workerId, workerEpoch, slotId]);
  }).sort();
  const risks = summary.taskRisks?.filter(task => task.atRisk).map(task => task.taskId).sort();
  return JSON.stringify([summary.bottleneckReason, summary.warningCount, summary.errorCount, alerts, risks]);
}

async function deliver(listener: Listener, event: SwarmWatchdogUpdateEvent) {
  try {
    await listener(event);
  } catch {
    // A failing subscriber must not interrupt other subscribers or the next evaluation.
  }
}

/** One timer across roots, with independent retry state per Root. */
export class SwarmWatchdogScheduler {
  private readonly options: SwarmWatchdogSchedulerOptions;
  private readonly now: () => number;
  private readonly setTimeoutFn: NonNullable<SwarmWatchdogSchedulerOptions["setTimeoutFn"]>;
  private readonly clearTimeoutFn: NonNullable<SwarmWatchdogSchedulerOptions["clearTimeoutFn"]>;
  private readonly roots = new Map<string, RootState>();
  private readonly listeners = new Set<Listener>();
  private timer?: { handle: TimerHandle; deadlineMs: number };
  private disposed = false;

  constructor(options: SwarmWatchdogSchedulerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
  }

  subscribe(listener: Listener): () => void {
    if (!this.disposed) this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getNextDeadlineMs(): number | null {
    return this.enabled() ? this.timer?.deadlineMs ?? null : null;
  }

  hasScheduledWork(rootKey: string): boolean {
    const root = this.roots.get(rootKey);
    // A due deadline belongs to the Root until the timer hands it off to drain().
    return !!root && (!!root.pending || root.deadlineMs !== null);
  }

  getSummary(rootKey: string): SwarmWatchdogSummary | null {
    if (!this.enabled()) return null;
    const summary = this.roots.get(rootKey)?.summary;
    return summary ? structuredClone(summary) : null;
  }

  listSummaries(): SwarmWatchdogUpdateEvent[] {
    const entries: SwarmWatchdogUpdateEvent[] = [];
    if (!this.enabled()) return entries;
    for (const [rootKey, { summary }] of this.roots) {
      if (summary) entries.push({ rootKey, summary: structuredClone(summary) });
    }
    return entries;
  }

  /** Resolves after the current burst and any activity queued during evaluation. */
  notifyRootActivity(rootKey: string): Promise<void> {
    if (!this.enabled()) return Promise.resolve();
    let root = this.roots.get(rootKey);
    if (!root) {
      root = { summary: null, deadlineMs: null, dirty: false, expiryRetries: 0 };
      this.roots.set(rootKey, root);
    }
    root.dirty = true;
    root.pending ??= Promise.resolve().then(() => this.drain(rootKey, root));
    return root.pending;
  }

  async flush(): Promise<void> {
    await Promise.all([...this.roots.values()].map(root => root.pending));
  }

  removeRoot(rootKey: string): void {
    this.roots.delete(rootKey);
    if (this.enabled()) this.reschedule();
  }

  clearAll(): void {
    this.roots.clear();
    this.cancelTimer();
  }

  dispose(): void {
    this.disposed = true;
    this.clearAll();
    this.listeners.clear();
  }

  private enabled(): boolean {
    if (this.disposed) return false;
    if (this.options.isEnabled?.() !== false) return true;
    this.clearAll();
    return false;
  }

  private async drain(rootKey: string, root: RootState) {
    // Identity also fences off late results after removal and reuse of the same key.
    while (this.roots.get(rootKey) === root && this.enabled() && root.dirty) {
      root.dirty = false;
      const nowMs = this.now();
      let summary: SwarmWatchdogSummary | null;
      try {
        summary = await this.options.evaluateRoot(rootKey, nowMs);
      } catch (error) {
        if (this.roots.get(rootKey) !== root || !this.enabled()) return;
        const deadlines = [this.options.expiresAtMs?.(rootKey), this.options.runtimeDeadlineMs?.(rootKey)]
          .filter((at): at is number => at != null && Number.isFinite(at));
        if (error instanceof SwarmWatchdogRetry) deadlines.push(0);
        if (deadlines.length) {
          const now = this.now();
          const retry = now + EXPIRY_RETRY_DELAYS_MS[root.expiryRetries];
          root.deadlineMs = Math.min(...deadlines.map(at => at <= now ? retry : at));
          root.expiryRetries = Math.min(root.expiryRetries + 1, EXPIRY_RETRY_DELAYS_MS.length - 1);
          this.reschedule();
        }
        continue;
      }
      if (this.roots.get(rootKey) !== root || !this.enabled()) return;

      root.expiryRetries = 0;
      root.summary = summary;
      // Cold Roots can own both expiry and receipt deadlines without a live summary.
      // Revisit work still due after a slow evaluation without spinning on a busy sender.
      const now = this.now();
      const deadlines = [this.options.expiresAtMs?.(rootKey), this.options.runtimeDeadlineMs?.(rootKey)]
        .filter((at): at is number => at != null && Number.isFinite(at))
        .map(at => at <= now ? now + EXPIRY_RETRY_DELAYS_MS[0] : at);
      const next = summary?.nextDeadlineMs;
      if (next != null && Number.isFinite(next) && next > nowMs) deadlines.push(next);
      root.deadlineMs = deadlines.length ? Math.min(...deadlines) : null;
      this.reschedule();
      if (summary) this.publish(rootKey, root, summary);
      else root.lastUpdate = undefined;
    }
    root.pending = undefined;
    if (!root.summary && root.deadlineMs === null && this.roots.get(rootKey) === root) this.roots.delete(rootKey);
  }

  private publish(rootKey: string, root: RootState, summary: SwarmWatchdogSummary) {
    const last = root.lastUpdate;
    if (!last && !summary.warnings.length && !summary.taskRisks?.some(task => task.atRisk) && summary.bottleneckReason === "none") return;
    const signature = alertSignature(summary);
    const atMs = this.now();
    const cooldownMs = this.options.cooldownMs ?? 60_000;
    if (last?.signature === signature && (!summary.warningCount || atMs - last.atMs < cooldownMs)) return;
    root.lastUpdate = { signature, atMs };
    // A listener may resubscribe, dispose the scheduler or remove the root synchronously.
    for (const listener of [...this.listeners]) {
      if (this.roots.get(rootKey) !== root) break;
      if (!this.listeners.has(listener)) continue;
      void deliver(listener, { rootKey, summary: structuredClone(summary) });
    }
  }

  private cancelTimer() {
    if (this.timer) this.clearTimeoutFn(this.timer.handle);
    this.timer = undefined;
  }

  private reschedule() {
    let earliest = Infinity;
    for (const { deadlineMs } of this.roots.values()) {
      if (deadlineMs !== null) earliest = Math.min(earliest, deadlineMs);
    }
    if (this.timer?.deadlineMs === earliest) return;
    this.cancelTimer();
    if (earliest === Infinity) return;

    const delayMs = Math.min(MAX_DELAY_MS, Math.max(0, earliest - this.now()));
    const handle = this.setTimeoutFn(() => {
      if (this.timer?.handle !== handle) return;
      this.timer = undefined;
      if (!this.enabled()) return;
      const nowMs = this.now();
      for (const [rootKey, root] of this.roots) {
        if (root.deadlineMs !== null && root.deadlineMs <= nowMs) {
          root.deadlineMs = null;
          void this.notifyRootActivity(rootKey);
        }
      }
      this.reschedule();
    }, delayMs);
    this.timer = { handle, deadlineMs: earliest };
    if (typeof handle !== "number") handle.unref?.();
  }
}
