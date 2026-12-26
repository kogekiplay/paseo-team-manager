import type { ProviderCatalogEntry, ProviderCatalogOutput } from "../shared/contracts.ts";
import { normalizeDirectoryPath } from "../shared/settings.ts";
import { fetchProviderCatalogSnapshot } from "./rpc.ts";
import type { HostPaseoApi } from "./paseo-types.ts";

type CatalogSnapshot = Pick<ProviderCatalogOutput, "fetchedAt" | "providers">;
type DetailedCatalogSnapshot = CatalogSnapshot & { readonly fresh: boolean; readonly version: string | null };
type RefreshOptions = { cwd?: string; forceRefresh?: boolean };
type CatalogRequest = { epoch: number; forceRefresh: boolean; promise: Promise<CatalogSnapshot> };
type CatalogEntry = {
  snapshot?: CatalogSnapshot;
  snapshotEpoch?: number;
  snapshotVersion?: string;
  pending?: CatalogRequest;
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

export interface ProviderCatalogCache {
  getCachedProviders(cwd?: string): readonly ProviderCatalogEntry[];
  refresh(paseo: HostPaseoApi, options?: RefreshOptions): Promise<CatalogSnapshot>;
  refreshDetailed(paseo: HostPaseoApi, options?: RefreshOptions): Promise<DetailedCatalogSnapshot>;
  ensureFresh(paseo: HostPaseoApi, options?: { cwd?: string; timeoutMs?: number }): Promise<readonly ProviderCatalogEntry[]>;
  ensureFreshDetailed(paseo: HostPaseoApi, options?: { cwd?: string; timeoutMs?: number }): Promise<ProviderCatalogReadResult>;
  bind(paseo: HostPaseoApi): void;
  dispose(): void;
}

export function createProviderCatalogCache(homeDir = "/"): ProviderCatalogCache {
  const entries = new Map<string, CatalogEntry>();
  let epoch = 0;
  let snapshotSeq = 0;
  let unsubscribe: (() => void) | null = null;

  const normalizeCwd = (cwd?: string) => cwd ? normalizeDirectoryPath(cwd, homeDir) || undefined : undefined;
  const getCachedProviders = (cwd?: string) => entries.get(normalizeCwd(cwd) ?? "*")?.snapshot?.providers ?? [];

  function bind(paseo: HostPaseoApi): void {
    if (unsubscribe || typeof paseo.providers?.subscribe !== "function") return;
    unsubscribe = paseo.providers.subscribe(() => { epoch++; });
  }

  function isCurrentSnapshot(key: string, snapshot: CatalogSnapshot, startEpoch: number): boolean {
    const current = entries.get(key);
    return startEpoch === epoch && current?.snapshot === snapshot && current.snapshotEpoch === startEpoch;
  }

  async function refresh(paseo: HostPaseoApi, { cwd, forceRefresh = false }: RefreshOptions = {}) {
    bind(paseo);
    const directory = normalizeCwd(cwd);
    const key = directory ?? "*";
    const entry = entries.get(key) ?? {};
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > 32) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }

    if (entry.pending?.epoch === epoch && (!forceRefresh || entry.pending.forceRefresh)) return entry.pending.promise;
    if (!forceRefresh && entry.snapshot && entry.snapshotEpoch === epoch) return entry.snapshot;

    const startEpoch = epoch;
    const promise = fetchProviderCatalogSnapshot(paseo, { cwd: directory, refresh: forceRefresh, homeDir })
      .then((snapshot) => {
        if (epoch === startEpoch && entries.get(key) === entry && entry.pending?.promise === promise) {
          entry.snapshot = snapshot;
          entry.snapshotEpoch = startEpoch;
          entry.snapshotVersion = `${startEpoch}:${++snapshotSeq}`;
        }
        return snapshot;
      })
      .finally(() => {
        if (entry.pending?.promise === promise) entry.pending = undefined;
      });
    entry.pending = { epoch: startEpoch, forceRefresh, promise };
    return promise;
  }

  async function ensureFreshDetailed(
    paseo: HostPaseoApi, { cwd, timeoutMs = 2000 }: { cwd?: string; timeoutMs?: number } = {},
  ): Promise<Required<ProviderCatalogReadResult>> {
    const key = normalizeCwd(cwd) ?? "*";
    const pending = refresh(paseo, { cwd }).catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    try {
      await Promise.race([pending, timeout]);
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
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    getCachedProviders,
    refresh,
    async refreshDetailed(paseo, options) {
      const key = normalizeCwd(options?.cwd) ?? "*";
      const startEpoch = epoch;
      const snapshot = await refresh(paseo, options);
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
      epoch++;
      entries.clear();
      const remove = unsubscribe;
      unsubscribe = null;
      remove?.();
    },
  };
}
