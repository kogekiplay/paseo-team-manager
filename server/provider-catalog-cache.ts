import { isDeepStrictEqual } from "node:util";
import type { ProviderCatalogEntry } from "../shared/contracts.ts";
import { normalizeDirectoryPath } from "../shared/settings.ts";
import { fetchProviderCatalogSnapshot, readCatalogWithinBudget } from "./rpc.ts";
import type { HostPaseoApi } from "./paseo-types.ts";

type CatalogSnapshot = Awaited<ReturnType<typeof fetchProviderCatalogSnapshot>>;
type DetailedCatalogSnapshot = CatalogSnapshot & { readonly fresh: boolean; readonly version: string | null };
type RefreshOptions = { cwd?: string; forceRefresh?: boolean; modelRecovery?: AbortSignal };
type ReadOptions = { cwd?: string; timeoutMs?: number; waitForReady?: boolean };
type CatalogRequest = {
  epoch: number;
  forceRefresh: boolean;
  modelRecovery?: AbortSignal;
  controller: AbortController;
  promise: Promise<CatalogSnapshot>;
};
type CatalogEntry = {
  snapshot?: CatalogSnapshot;
  snapshotEpoch?: number;
  snapshotVersion?: string;
  pending?: CatalogRequest;
  immediate?: CatalogRequest;
};

export interface ProviderCatalogReadResult {
  readonly providers: readonly ProviderCatalogEntry[];
  /** Recheck after asynchronous work, immediately before resolving scoped Swarm. */
  readonly fresh: boolean;
  /** Identifies the committed snapshot while it is current. */
  readonly version?: string | null;
  /** Live cache reads track invalidation and recovery. Static providers may omit this check. */
  readonly unchanged?: boolean;
}

function trackedRead(read: Required<ProviderCatalogReadResult>) {
  // Keep the live check local to the read instead of copying it into serialized snapshots.
  return Object.defineProperty(read, "unchanged", { enumerable: false });
}

function shouldReplaceSnapshot(current: CatalogSnapshot, next: CatalogSnapshot, waitForReady: boolean, modelRecovery: boolean): boolean {
  // Ordinary reads cannot downgrade a complete snapshot. A recovery only advances on actual changes.
  if (!modelRecovery && !current.incomplete) return waitForReady && !next.incomplete;
  if (current.incomplete !== next.incomplete || current.providers.length !== next.providers.length) return true;

  // Ignore generation time and provider order only. Each parsed row includes
  // availability, errors, models, modes and the complete control definitions.
  const byProvider = new Map(current.providers.map(entry => [entry.provider, entry]));
  if (byProvider.size !== current.providers.length) return true;
  return next.providers.some(entry => {
    const previous = byProvider.get(entry.provider);
    byProvider.delete(entry.provider);
    return !isDeepStrictEqual(previous, entry);
  });
}

export interface ProviderCatalogCache {
  getCachedProviders(cwd?: string): readonly ProviderCatalogEntry[];
  refresh(paseo: HostPaseoApi, options?: RefreshOptions): Promise<CatalogSnapshot>;
  refreshDetailed(paseo: HostPaseoApi, options?: RefreshOptions): Promise<DetailedCatalogSnapshot>;
  ensureFresh(paseo: HostPaseoApi, options?: ReadOptions): Promise<readonly ProviderCatalogEntry[]>;
  ensureFreshDetailed(paseo: HostPaseoApi, options?: ReadOptions): Promise<ProviderCatalogReadResult>;
  bind(paseo: HostPaseoApi): void;
  dispose(): void;
}

export function createProviderCatalogCache(homeDir = "/"): ProviderCatalogCache {
  const entries = new Map<string, CatalogEntry>();
  const activeRequests = new Set<AbortController>();
  let disposed = false;
  let epoch = 0;
  let snapshotSeq = 0;
  let unsubscribe: (() => void) | null = null;

  const normalizeCwd = (cwd?: string) => cwd ? normalizeDirectoryPath(cwd, homeDir) || undefined : undefined;
  const getCachedProviders = (cwd?: string) => entries.get(normalizeCwd(cwd) ?? "*")?.snapshot?.providers ?? [];

  function bind(paseo: HostPaseoApi): void {
    if (disposed || unsubscribe || typeof paseo.providers?.subscribe !== "function") return;
    unsubscribe = paseo.providers.subscribe(() => { epoch++; });
  }

  function isCurrentSnapshot(key: string, snapshot: CatalogSnapshot, startEpoch: number): boolean {
    const current = entries.get(key);
    return startEpoch === epoch && current?.snapshot === snapshot && current.snapshotEpoch === startEpoch;
  }

  async function refresh(
    paseo: HostPaseoApi, { cwd, forceRefresh = false, waitForReady = true, modelRecovery }: RefreshOptions & { waitForReady?: boolean } = {},
  ) {
    bind(paseo);
    if (disposed) throw new Error("Provider catalog cache is disposed.");
    const directory = normalizeCwd(cwd);
    const key = directory ?? "*";
    const entry: CatalogEntry = entries.get(key) ?? {};
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > 32) {
      const oldest = entries.entries().next().value;
      if (oldest) {
        const [oldestKey, oldestEntry] = oldest;
        entries.delete(oldestKey);
        oldestEntry.pending?.controller.abort();
        oldestEntry.immediate?.controller.abort();
      }
    }

    // A Commander opening without scoped Swarm can use loading entries immediately.
    // Concurrent scoped readers still need their own discovery request.
    const slot = waitForReady ? "pending" : "immediate";
    const pending = entry[slot];
    // A missing role's recovery must not stall callers that can use the current directory.
    if (pending?.modelRecovery && !forceRefresh && entry.snapshot && entry.snapshotEpoch === epoch) return entry.snapshot;
    if (pending?.epoch === epoch && !pending.controller.signal.aborted && (!forceRefresh || pending.forceRefresh)) {
      return pending.promise;
    }
    // An incomplete snapshot can serve this read, but the next reader should try again.
    if (!forceRefresh && entry.snapshot && !entry.snapshot.incomplete && entry.snapshotEpoch === epoch) return entry.snapshot;

    const startEpoch = epoch;
    for (const request of [entry.pending, entry.immediate]) {
      if (request && (request.epoch !== startEpoch || forceRefresh)) request.controller.abort();
    }
    const controller = new AbortController();
    activeRequests.add(controller);
    const abort = () => controller.abort();
    if (modelRecovery?.aborted) abort();
    else modelRecovery?.addEventListener("abort", abort, { once: true });
    const { signal } = controller;
    const promise = fetchProviderCatalogSnapshot(paseo, {
      cwd: directory, refresh: forceRefresh, homeDir, waitForReady, signal,
    })
      .then((snapshot) => {
        if (signal.aborted || epoch !== startEpoch || entries.get(key) !== entry ||
            entry[slot]?.controller !== controller) return snapshot;
        if ((!forceRefresh || modelRecovery) && entry.snapshotEpoch === epoch && entry.snapshot &&
            !shouldReplaceSnapshot(entry.snapshot, snapshot, waitForReady, !!modelRecovery)) return entry.snapshot;
        entry.snapshot = snapshot;
        entry.snapshotEpoch = startEpoch;
        entry.snapshotVersion = `${startEpoch}:${++snapshotSeq}`;
        return snapshot;
      })
      .finally(() => {
        modelRecovery?.removeEventListener("abort", abort);
        activeRequests.delete(controller);
        if (entry[slot]?.controller === controller) entry[slot] = undefined;
      })
      .catch(error => {
        if (disposed || modelRecovery?.aborted || !controller.signal.aborted) throw error;
        // A same-epoch force refresh takes over ordinary reads. Invalidated callers
        // can finish independently, without committing a snapshot for the new epoch.
        if (entry.pending?.epoch === startEpoch) return entry.pending.promise;
        return entry.snapshot ?? { fetchedAt: "", providers: [] };
      });
    entry[slot] = { epoch: startEpoch, forceRefresh, controller, promise, modelRecovery };
    return promise;
  }

  async function ensureFreshDetailed(
    paseo: HostPaseoApi, { cwd, timeoutMs = 6000, waitForReady = true }: ReadOptions = {},
  ): Promise<Required<ProviderCatalogReadResult>> {
    const deadline = performance.now() + timeoutMs;
    const key = normalizeCwd(cwd) ?? "*";
    const slot = waitForReady ? "pending" : "immediate";
    for (let attempt = 0; attempt < 3 && !disposed; attempt++) {
      const startEpoch = epoch;
      // A superseded request follows its same-epoch successor. Bound only this reader.
      const pending = refresh(paseo, { cwd, waitForReady }).catch(() => null);
      const entry = entries.get(key);
      if (!entry?.[slot]) break;
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) break;
      const result = await readCatalogWithinBudget(() => pending, remaining);
      // A new epoch may only have an immediate loading snapshot. Let refresh check completeness.
      if (result === undefined || epoch === startEpoch || entries.get(key) !== entry || performance.now() >= deadline) break;
    }
    // A newer request may have committed while this read was blocked, even across epochs.
    const current = entries.get(key);
    if (current?.snapshot && current.snapshotEpoch === epoch) {
      const committed = current.snapshot;
      const committedEpoch = epoch;
      const committedVersion = current.snapshotVersion ?? null;
      return trackedRead({
        providers: committed.providers,
        get fresh() { return isCurrentSnapshot(key, committed, committedEpoch); },
        get version() { return this.fresh ? committedVersion : null; },
        get unchanged() { return this.fresh; },
      });
    }

    const baselineEpoch = epoch;
    const baselineSnapshot = current?.snapshot;
    const baselineSnapshotEpoch = current?.snapshotEpoch;
    return trackedRead({
      providers: baselineSnapshot?.providers ?? [],
      fresh: false,
      version: null,
      get unchanged() {
        const latest = entries.get(key);
        return epoch === baselineEpoch && latest?.snapshot === baselineSnapshot &&
          latest?.snapshotEpoch === baselineSnapshotEpoch;
      },
    });
  }

  return {
    getCachedProviders,
    refresh,
    async refreshDetailed(paseo, options) {
      const key = normalizeCwd(options?.cwd) ?? "*";
      let startEpoch = epoch;
      const pending = refresh(paseo, options);
      const entry = entries.get(key);
      let snapshot = await pending;
      // The initial settings read can race discovery. A forced RPC describes its own refresh.
      if (!disposed && !options?.forceRefresh && startEpoch !== epoch && entries.get(key) === entry) {
        startEpoch = epoch;
        // Keep the first response as stale data if the host goes offline during recovery.
        snapshot = await refresh(paseo, options).catch(error => {
          if (disposed) throw error;
          return snapshot;
        });
      }
      const isCurrent = () => isCurrentSnapshot(key, snapshot, startEpoch);
      const version = entries.get(key)?.snapshotVersion ?? null;
      return {
        ...snapshot,
        get fresh() { return isCurrent(); },
        get version() { return isCurrent() ? version : null; },
      };
    },
    ensureFreshDetailed,
    async ensureFresh(paseo, options) {
      return (await ensureFreshDetailed(paseo, options)).providers;
    },
    bind,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const controller of activeRequests) controller.abort();
      activeRequests.clear();
      epoch++;
      entries.clear();
      const remove = unsubscribe;
      unsubscribe = null;
      remove?.();
    },
  };
}
