import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import {
  applyDesktopQaPatch,
  type DesktopQaDeciderPolicy,
  type DesktopQaOptions,
  type DesktopQaSettingsPatch,
} from "../shared/desktop-qa-settings.ts";
import {
  DEFAULT_TEAM_SETTINGS,
  SETTINGS_ID,
  teamSettings,
  teamSettingsSchema,
  type TeamSettingsValues,
} from "../shared/settings.ts";
import { resolvePostQueueConfirmedValues } from "./settings-layout-model.ts";
import {
  normalizeSwarmModeSettings,
  type SwarmModeSettings,
} from "../shared/swarm-mode.ts";

type BoolResult = boolean;
type AsyncBool = Promise<BoolResult>;
type VoidResult = void;
type AsyncVoid = Promise<VoidResult>;

export type SettingsStoreStatus = "loading" | "ready" | "invalid" | "error";

export type SettingsStoreSnapshotSource = "rpc" | "hook";

export interface SettingsStoreSnapshot {
  readonly values: TeamSettingsValues;
  readonly revision: string | null;
  readonly status: SettingsStoreStatus;
  readonly loaded: boolean;
  readonly saving: boolean;
  readonly source?: SettingsStoreSnapshotSource;
  readonly rpcConfirmedSeq?: number;
}

export type FreshTeamSettingsReadResult =
  | {
      readonly ok: true;
      readonly values: TeamSettingsValues;
      readonly revision: string;
      readonly rpcConfirmedSeq?: number;
    }
  | { readonly ok: false };

function isFreshTeamSettingsReadResult(
  value: unknown,
): value is FreshTeamSettingsReadResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "ok" in value &&
    typeof (value as { ok?: unknown }).ok === "boolean"
  );
}

export type TeamSettingsPatchInput = Omit<
  Partial<TeamSettingsValues>,
  "desktopQA" | "desktopQAOptions" | "desktopQADeciderPolicy" | "swarmMode"
> & {
  desktopQA?: DesktopQaSettingsPatch;
  desktopQAOptions?: Partial<DesktopQaOptions>;
  desktopQADeciderPolicy?: Partial<DesktopQaDeciderPolicy>;
  swarmMode?: SwarmModeSettings;
};

export type TeamSettingsPatch =
  | TeamSettingsPatchInput
  | ((current: TeamSettingsValues) => TeamSettingsPatchInput);

const rpcContracts = settingsRpc(teamSettings.id);
export const MAX_SETTINGS_WRITE_CONFLICT_RETRIES = 2;

let boundClient: PluginClientContext | null = null;
let bindGeneration = 0;
let rpcReadSeq = 0;
let lastRpcConfirmedSeq = 0;
let lastRpcConfirmedSnapshot: {
  readonly values: TeamSettingsValues;
  readonly revision: string;
} | null = null;
let latestInFlightRpcRead: {
  readonly seq: number;
  readonly promise: Promise<FreshTeamSettingsReadResult>;
} | null = null;
let snapshotReadyVersion = 0;
let pendingWriteCount = 0;
let writeQueue: AsyncVoid = Promise.resolve();
let snapshot: SettingsStoreSnapshot = {
  values: DEFAULT_TEAM_SETTINGS,
  revision: null,
  status: "loading",
  loaded: false,
  saving: false,
};

const listeners = new Set<() => VoidResult>();

function safeParseTeamSettings(raw: unknown): TeamSettingsValues {
  const parsed = teamSettingsSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : DEFAULT_TEAM_SETTINGS;
}

function emit(): VoidResult {
  for (const listener of listeners) {
    listener();
  }
}

function setSnapshot(next: SettingsStoreSnapshot): VoidResult {
  if (next.status === "ready") {
    snapshotReadyVersion += 1;
  }
  snapshot = next;
  emit();
}

export function getSettingsStoreSnapshot(): SettingsStoreSnapshot {
  return snapshot;
}

export function getSettingsStoreReadyVersion(): number {
  return snapshotReadyVersion;
}

export function getSettingsStoreRpcReadSeq(): number {
  return rpcReadSeq;
}

export function subscribeSettingsStore(listener: () => VoidResult): () => VoidResult {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTeamSettingsStore(): SettingsStoreSnapshot {
  return useSyncExternalStore(
    subscribeSettingsStore,
    getSettingsStoreSnapshot,
    getSettingsStoreSnapshot,
  );
}

export function getBoundClient(): PluginClientContext | null {
  return boundClient;
}

export function openPluginSettings(screenId = SETTINGS_ID): VoidResult {
  boundClient?.openSettings(screenId);
}

export function syncSettingsSnapshot(
  values: TeamSettingsValues,
  revision: string,
): VoidResult {
  const preserveRpcSource =
    snapshot.status === "ready" &&
    snapshot.source === "rpc" &&
    snapshot.revision === revision;
  setSnapshot({
    values: safeParseTeamSettings(values),
    revision,
    status: "ready",
    loaded: true,
    saving: pendingWriteCount > 0,
    source: preserveRpcSource ? "rpc" : "hook",
    rpcConfirmedSeq: preserveRpcSource
      ? (snapshot.rpcConfirmedSeq ?? lastRpcConfirmedSeq)
      : lastRpcConfirmedSeq,
  });
}

async function resolveSupersededRpcRead(
  generation: number,
  seq: number,
): Promise<FreshTeamSettingsReadResult> {
  if (generation !== bindGeneration) {
    return { ok: false };
  }
  if (lastRpcConfirmedSeq > seq && lastRpcConfirmedSnapshot !== null) {
    return {
      ok: true,
      values: lastRpcConfirmedSnapshot.values,
      revision: lastRpcConfirmedSnapshot.revision,
      rpcConfirmedSeq: lastRpcConfirmedSeq,
    };
  }
  const newerInFlight = latestInFlightRpcRead;
  if (newerInFlight !== null && newerInFlight.seq > seq) {
    try {
      await newerInFlight.promise;
    } catch {
      // Defensive guard: readFreshTeamSettings never rejects.
    }
    if (
      generation === bindGeneration &&
      lastRpcConfirmedSeq > seq &&
      lastRpcConfirmedSnapshot !== null
    ) {
      return {
        ok: true,
        values: lastRpcConfirmedSnapshot.values,
        revision: lastRpcConfirmedSnapshot.revision,
        rpcConfirmedSeq: lastRpcConfirmedSeq,
      };
    }
  }
  return { ok: false };
}

export function readFreshTeamSettings(): Promise<FreshTeamSettingsReadResult> {
  const client = boundClient;
  const generation = bindGeneration;
  if (!client) {
    return Promise.resolve({ ok: false });
  }

  const seq = rpcReadSeq + 1;
  rpcReadSeq = seq;

  const promise = (async (): Promise<FreshTeamSettingsReadResult> => {
    try {
      const result = await client.rpc(rpcContracts.read, {});
      if (generation !== bindGeneration) {
        return { ok: false };
      }
      if (seq !== rpcReadSeq) {
        return resolveSupersededRpcRead(generation, seq);
      }

      if (result.status === "ready") {
        const parsed = teamSettingsSchema.safeParse(result.values ?? {});
        if (parsed.success) {
          lastRpcConfirmedSeq = seq;
          lastRpcConfirmedSnapshot = {
            values: parsed.data,
            revision: result.revision,
          };
          setSnapshot({
            values: parsed.data,
            revision: result.revision,
            status: "ready",
            loaded: true,
            saving: snapshot.saving,
            source: "rpc",
            rpcConfirmedSeq: lastRpcConfirmedSeq,
          });
          return {
            ok: true,
            values: parsed.data,
            revision: result.revision,
            rpcConfirmedSeq: lastRpcConfirmedSeq,
          };
        }
        lastRpcConfirmedSnapshot = null;
        setSnapshot({
          values: DEFAULT_TEAM_SETTINGS,
          revision: null,
          status: "invalid",
          loaded: true,
          saving: snapshot.saving,
          source: "rpc",
          rpcConfirmedSeq: lastRpcConfirmedSeq,
        });
        return { ok: false };
      }

      lastRpcConfirmedSnapshot = null;
      setSnapshot({
        values: DEFAULT_TEAM_SETTINGS,
        revision: null,
        status: "invalid",
        loaded: true,
        saving: snapshot.saving,
        source: "rpc",
        rpcConfirmedSeq: lastRpcConfirmedSeq,
      });
      return { ok: false };
    } catch (error) {
      if (generation !== bindGeneration) {
        return { ok: false };
      }
      if (seq !== rpcReadSeq) {
        return resolveSupersededRpcRead(generation, seq);
      }
      console.warn("[paseo-team-manager] Failed to read settings", error);
      if (snapshot.status !== "ready") {
        setSnapshot({
          ...snapshot,
          revision: null,
          status: "error",
          loaded: true,
        });
      }
      return { ok: false };
    } finally {
      if (latestInFlightRpcRead?.seq === seq) {
        latestInFlightRpcRead = null;
      }
    }
  })();

  latestInFlightRpcRead = { seq, promise };
  return promise;
}

export async function refreshTeamSettings(): Promise<SettingsStoreSnapshot> {
  await readFreshTeamSettings();
  return snapshot;
}

export function enqueueTeamSettingsWrite<T>(task: () => Promise<T>): Promise<T> {
  const generation = bindGeneration;
  pendingWriteCount += 1;
  if (!snapshot.saving) {
    setSnapshot({ ...snapshot, saving: true });
  }

  const run = async (): Promise<T> => {
    try {
      return await task();
    } finally {
      if (generation === bindGeneration) {
        pendingWriteCount = Math.max(0, pendingWriteCount - 1);
        if (pendingWriteCount === 0 && snapshot.saving) {
          setSnapshot({ ...snapshot, saving: false });
        }
      }
    }
  };

  const queued = writeQueue.then(run, run);
  writeQueue = queued.then(
    () => undefined,
    () => undefined,
  );
  return queued;
}

export interface SerializedSaveAttemptBaseline {
  readonly values: TeamSettingsValues;
  readonly revision: string | null;
}

export interface SerializedSaveBatch {
  readonly updaters: readonly ((current: TeamSettingsValues) => TeamSettingsValues)[];
  readonly resolvers: readonly ((ok: boolean) => void)[];
}

export interface RunSerializedSettingsSaveResult {
  readonly ok: boolean;
  readonly attempts: number;
  readonly resolvers: readonly ((ok: boolean) => void)[];
  readonly preparedInvalid: boolean;
  readonly savedValues: TeamSettingsValues | null;
  readonly baselineRevision?: string | null;
  readonly postWriteStoreConfirmed?: boolean;
  readonly postWriteConfirmedSnapshot?: {
    readonly values: TeamSettingsValues;
    readonly revision: string;
    readonly rpcConfirmedSeq?: number;
  } | null;
  readonly rpcIssuedSeqAfterWrite?: number;
}

export async function runWithSettingsWriteConflictRetry(params: {
  readonly initialBatch: SerializedSaveBatch;
  readonly maxRetries?: number;
  readonly getLatestBaseline: () => SerializedSaveAttemptBaseline;
  readonly getRpcIssuedSeq?: () => number;
  readonly takePendingBatch: () => SerializedSaveBatch | null;
  readonly prepare: (candidate: TeamSettingsValues) => TeamSettingsValues | null;
  readonly save: (
    values: TeamSettingsValues,
    revision: string | null,
  ) => Promise<boolean>;
  readonly reload: () => Promise<FreshTeamSettingsReadResult | void>;
}): Promise<RunSerializedSettingsSaveResult> {
  const maxRetries = Math.max(
    0,
    Math.trunc(params.maxRetries ?? MAX_SETTINGS_WRITE_CONFLICT_RETRIES),
  );
  const combinedUpdaters = [...params.initialBatch.updaters];
  const combinedResolvers = [...params.initialBatch.resolvers];
  let attempts = 0;
  let lastBaselineRevision: string | null = null;

  for (let retry = 0; retry <= maxRetries; retry += 1) {
    const extra = params.takePendingBatch();
    if (extra) {
      combinedUpdaters.push(...extra.updaters);
      combinedResolvers.push(...extra.resolvers);
    }

    const baseline = params.getLatestBaseline();
    lastBaselineRevision = baseline.revision;
    let candidate = baseline.values;
    for (const updater of combinedUpdaters) {
      candidate = updater(candidate);
    }

    const prepared = params.prepare(candidate);
    if (!prepared) {
      return {
        ok: false,
        attempts,
        resolvers: combinedResolvers,
        preparedInvalid: true,
        savedValues: null,
        baselineRevision: lastBaselineRevision,
      };
    }

    attempts += 1;
    const ok = await params.save(prepared, baseline.revision);
    if (ok) {
      const rpcIssuedSeqAfterWrite = params.getRpcIssuedSeq?.();
      return {
        ok: true,
        attempts,
        resolvers: combinedResolvers,
        preparedInvalid: false,
        savedValues: prepared,
        baselineRevision: lastBaselineRevision,
        rpcIssuedSeqAfterWrite,
      };
    }

    if (retry < maxRetries) {
      await params.reload();
    }
  }

  return {
    ok: false,
    attempts,
    resolvers: combinedResolvers,
    preparedInvalid: false,
    savedValues: null,
    baselineRevision: lastBaselineRevision,
  };
}

export async function drainSerializedSettingsSaveQueue(params: {
  readonly takePendingBatch: () => SerializedSaveBatch | null;
  readonly maxRetries?: number;
  readonly runInWriteQueue: <T>(task: () => Promise<T>) => Promise<T>;
  readonly getLatestBaseline: () => SerializedSaveAttemptBaseline;
  readonly getRpcConfirmedSeq?: () => number;
  readonly getRpcIssuedSeq?: () => number;
  readonly getStoreSnapshotRevision?: () => {
    readonly ready: boolean;
    readonly revision: string | null;
  };
  readonly prepare: (candidate: TeamSettingsValues) => TeamSettingsValues | null;
  readonly save: (
    values: TeamSettingsValues,
    revision: string | null,
  ) => Promise<boolean>;
  readonly reload: () => Promise<FreshTeamSettingsReadResult | void>;
  readonly afterSuccess?: (
    outcome: RunSerializedSettingsSaveResult,
  ) => Promise<FreshTeamSettingsReadResult | boolean | void>;
  readonly onBatchSettled?: (
    outcome: RunSerializedSettingsSaveResult,
    revisionBefore: string | null,
  ) => Promise<boolean> | boolean | void;
}): Promise<RunSerializedSettingsSaveResult[]> {
  const outcomes: RunSerializedSettingsSaveResult[] = [];

  while (true) {
    const nextBatch = params.takePendingBatch();
    if (!nextBatch) {
      break;
    }

    let revisionBefore: string | null = params.getLatestBaseline().revision;
    let outcome: RunSerializedSettingsSaveResult;
    try {
      outcome = await params.runInWriteQueue(async () => {
        revisionBefore = params.getLatestBaseline().revision;
        const storeBefore = params.getStoreSnapshotRevision?.();
        const res = await runWithSettingsWriteConflictRetry({
          initialBatch: nextBatch,
          maxRetries: params.maxRetries,
          getLatestBaseline: params.getLatestBaseline,
          getRpcIssuedSeq: params.getRpcIssuedSeq,
          takePendingBatch: params.takePendingBatch,
          prepare: params.prepare,
          save: params.save,
          reload: params.reload,
        });
        if (res.ok) {
          let afterResult: FreshTeamSettingsReadResult | boolean | void =
            undefined;
          let afterThrew = false;
          try {
            afterResult = await params.afterSuccess?.(res);
          } catch {
            afterThrew = true;
          }
          let postWriteStoreConfirmed = false;
          let postWriteConfirmedSnapshot: {
            readonly values: TeamSettingsValues;
            readonly revision: string;
            readonly rpcConfirmedSeq?: number;
          } | null = null;
          if (afterThrew) {
            postWriteStoreConfirmed = false;
          } else if (isFreshTeamSettingsReadResult(afterResult)) {
            if (afterResult.ok) {
              postWriteStoreConfirmed = true;
              postWriteConfirmedSnapshot = {
                values: afterResult.values,
                revision: afterResult.revision,
                rpcConfirmedSeq:
                  afterResult.rpcConfirmedSeq ?? params.getRpcConfirmedSeq?.(),
              };
            } else {
              postWriteStoreConfirmed = false;
            }
          } else if (typeof afterResult === "boolean") {
            postWriteStoreConfirmed = afterResult;
          } else if (params.getStoreSnapshotRevision) {
            const storeAfter = params.getStoreSnapshotRevision();
            const effectiveRevBefore = res.baselineRevision ?? revisionBefore;
            if (storeAfter.ready && storeAfter.revision !== null) {
              if (storeBefore !== undefined) {
                postWriteStoreConfirmed =
                  (!storeBefore.ready ||
                    storeBefore.revision !== storeAfter.revision) &&
                  storeAfter.revision !== effectiveRevBefore;
              } else {
                postWriteStoreConfirmed =
                  storeAfter.revision !== effectiveRevBefore;
              }
            }
          }
          return {
            ...res,
            postWriteStoreConfirmed,
            postWriteConfirmedSnapshot,
          };
        } else if (!res.preparedInvalid) {
          await params.reload();
        }
        return {
          ...res,
          postWriteStoreConfirmed: false,
          postWriteConfirmedSnapshot: null,
        };
      });
    } catch {
      outcome = {
        ok: false,
        attempts: 0,
        resolvers: nextBatch.resolvers,
        preparedInvalid: false,
        savedValues: null,
        baselineRevision: revisionBefore,
        postWriteStoreConfirmed: false,
        postWriteConfirmedSnapshot: null,
      };
    }

    const effectiveRevisionBefore = outcome.baselineRevision ?? revisionBefore;
    for (const resolve of outcome.resolvers) {
      resolve(outcome.ok);
    }
    outcomes.push(outcome);

    const shouldContinue = await params.onBatchSettled?.(
      outcome,
      effectiveRevisionBefore,
    );
    if (shouldContinue === false) {
      break;
    }
  }

  return outcomes;
}

export interface SettingsSaveQueueDriverHostState {
  readonly values: TeamSettingsValues;
  readonly revision: string | null;
}

export interface SettingsSaveQueueDriverStoreState {
  readonly ready: boolean;
  readonly values: TeamSettingsValues | null;
  readonly revision: string | null;
  readonly source?: SettingsStoreSnapshotSource;
  readonly rpcConfirmedSeq?: number;
  readonly rpcIssuedSeq?: number;
}

export interface SettingsSaveQueueRevisionGuard {
  readonly stalePreWriteRevisions: ReadonlySet<string>;
  readonly confirmedStoreRevision: string | null;
}

export interface SettingsSaveQueueDriver {
  readonly enqueue: (
    updater: (latest: TeamSettingsValues) => TeamSettingsValues,
  ) => AsyncBool;
  readonly flush: () => AsyncVoid;
  readonly onHostRevision: (
    revision: string | null,
    values: TeamSettingsValues,
  ) => void;
  readonly getPendingUpdaters: () => readonly ((
    latest: TeamSettingsValues,
  ) => TeamSettingsValues)[];
  readonly getLastSyncedRevision: () => string | null;
  readonly getRevisionGuard: () => SettingsSaveQueueRevisionGuard;
  readonly isInFlight: () => boolean;
  readonly isAwaitingRevision: () => boolean;
  readonly hasPending: () => boolean;
  readonly resetPending: () => void;
  readonly activate: () => void;
  readonly dispose: () => void;
}

export function createSettingsSaveQueueDriver(params: {
  readonly initialRevision: string | null;
  readonly revisionWaitFallbackMs?: number;
  readonly maxRetries?: number;
  readonly runInWriteQueue?: <T>(task: () => Promise<T>) => Promise<T>;
  readonly getHostState: () => SettingsSaveQueueDriverHostState;
  readonly getStoreState: () => SettingsSaveQueueDriverStoreState;
  readonly getLatestBaseline: (
    lastSyncedRevision: string | null,
    guard?: SettingsSaveQueueRevisionGuard,
  ) => SerializedSaveAttemptBaseline;
  readonly prepare: (candidate: TeamSettingsValues) => TeamSettingsValues | null;
  readonly save: (
    values: TeamSettingsValues,
    revision: string | null,
  ) => Promise<boolean>;
  readonly reload: () => Promise<FreshTeamSettingsReadResult | void>;
  readonly afterSuccess?: (
    outcome: RunSerializedSettingsSaveResult,
  ) => Promise<FreshTeamSettingsReadResult | boolean | void>;
  readonly onFlushStart?: () => void;
  readonly onAutoSavingChange?: (saving: boolean) => void;
  readonly onBatchSucceeded?: () => void;
  readonly onBatchFailed?: () => void;
  readonly onSyncHostSnapshot?: (
    values: TeamSettingsValues,
    revision: string | null,
  ) => void;
  readonly onReconcileConfirmed: (confirmedValues: TeamSettingsValues) => void;
}): SettingsSaveQueueDriver {
  const revisionWaitFallbackMs = params.revisionWaitFallbackMs ?? 250;
  const runInWriteQueue = params.runInWriteQueue ?? enqueueTeamSettingsWrite;

  let pendingSave: SerializedSaveBatch | null = null;
  let inFlight = false;
  let awaitingRevisionFrom: string | null = null;
  let revisionFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSyncedRevision: string | null = params.initialRevision;
  let sawFailureSinceLastSettle = false;
  let disposed = false;
  let hasInitialSynced = false;
  const stalePreWriteRevisions = new Set<string>();
  let confirmedStoreRevision: string | null = null;
  let latestRpcReloadBaseline: {
    readonly values: TeamSettingsValues;
    readonly revision: string;
  } | null = null;

  const getRevisionGuard = (): SettingsSaveQueueRevisionGuard => ({
    stalePreWriteRevisions: new Set(stalePreWriteRevisions),
    confirmedStoreRevision,
  });

  const recordRpcConfirmedReload = (fresh: {
    readonly values: TeamSettingsValues;
    readonly revision: string;
  }) => {
    // A live host RPC read supersedes any historical stale marker for this
    // content-hash revision (e.g., another client reverted content back to r1).
    stalePreWriteRevisions.delete(fresh.revision);
    const hostState = params.getHostState();
    confirmedStoreRevision =
      fresh.revision !== hostState.revision ? fresh.revision : null;
    latestRpcReloadBaseline = {
      values: fresh.values,
      revision: fresh.revision,
    };
  };

  const resolveSafeBaseline = (): SerializedSaveAttemptBaseline => {
    if (latestRpcReloadBaseline !== null) {
      const authoritativeReload = latestRpcReloadBaseline;
      latestRpcReloadBaseline = null;
      return authoritativeReload;
    }

    const candidate = params.getLatestBaseline(
      lastSyncedRevision,
      getRevisionGuard(),
    );
    if (
      candidate.revision !== null &&
      stalePreWriteRevisions.has(candidate.revision)
    ) {
      const storeState = params.getStoreState();
      if (
        storeState.ready &&
        storeState.values !== null &&
        storeState.revision !== null &&
        (storeState.source === "rpc" ||
          !stalePreWriteRevisions.has(storeState.revision))
      ) {
        return {
          values: storeState.values,
          revision: storeState.revision,
        };
      }
    }
    return candidate;
  };

  const clearRevisionFallbackTimer = () => {
    if (revisionFallbackTimer !== null) {
      clearTimeout(revisionFallbackTimer);
      revisionFallbackTimer = null;
    }
  };

  const getCurrentRpcIssuedSeq = (): number => {
    const s = params.getStoreState();
    return s.rpcIssuedSeq ?? s.rpcConfirmedSeq ?? 0;
  };

  const flush = async (): AsyncVoid => {
    if (inFlight || awaitingRevisionFrom !== null) {
      return;
    }
    if (!pendingSave) {
      params.onAutoSavingChange?.(false);
      return;
    }

    inFlight = true;
    const rpcIssuedSeqAtFlushStart = getCurrentRpcIssuedSeq();
    params.onAutoSavingChange?.(true);
    params.onFlushStart?.();

    type SettledBatchOutcome = {
      readonly ok: boolean;
      readonly preparedInvalid: boolean;
      readonly savedValues: TeamSettingsValues | null;
      readonly revisionBefore: string | null;
      readonly postWriteStoreConfirmed: boolean;
      readonly postWriteConfirmedSnapshot: {
        readonly values: TeamSettingsValues;
        readonly revision: string;
        readonly rpcConfirmedSeq?: number;
      } | null;
      readonly rpcIssuedSeqAfterWrite?: number;
    };
    let lastSettledOutcome: SettledBatchOutcome | null = null;
    let lastBatchPostWriteStoreConfirmed = false;
    let lastBatchConfirmedSnapshotRev: string | null = null;
    let batchFailedInPass = false;

    try {
      await drainSerializedSettingsSaveQueue({
        takePendingBatch: () => {
          const pending = pendingSave;
          pendingSave = null;
          return pending;
        },
        maxRetries: params.maxRetries,
        runInWriteQueue,
        getLatestBaseline: resolveSafeBaseline,
        getRpcConfirmedSeq: () => params.getStoreState().rpcConfirmedSeq ?? 0,
        getRpcIssuedSeq: getCurrentRpcIssuedSeq,
        getStoreSnapshotRevision: () => {
          const s = params.getStoreState();
          return { ready: s.ready, revision: s.revision };
        },
        prepare: params.prepare,
        save: params.save,
        reload: async () => {
          const res = await params.reload();
          if (isFreshTeamSettingsReadResult(res) && res.ok) {
            recordRpcConfirmedReload(res);
          }
          return res;
        },
        afterSuccess: params.afterSuccess,
        onBatchSettled: (outcome, revisionBefore) => {
          const storeConfirmedPostWrite = Boolean(
            outcome.postWriteStoreConfirmed,
          );
          const rpcSnapshot = outcome.postWriteConfirmedSnapshot ?? null;
          lastBatchPostWriteStoreConfirmed = storeConfirmedPostWrite;
          lastBatchConfirmedSnapshotRev = rpcSnapshot?.revision ?? null;
          lastSettledOutcome = {
            ok: outcome.ok,
            preparedInvalid: outcome.preparedInvalid,
            savedValues: outcome.savedValues,
            revisionBefore,
            postWriteStoreConfirmed: storeConfirmedPostWrite,
            postWriteConfirmedSnapshot: rpcSnapshot,
            rpcIssuedSeqAfterWrite: outcome.rpcIssuedSeqAfterWrite,
          };

          if (outcome.preparedInvalid) {
            return true;
          }

          if (outcome.ok) {
            latestRpcReloadBaseline = null;
            const hostState = params.getHostState();
            const storeState = params.getStoreState();
            const confirmedStoreRev =
              rpcSnapshot?.revision ??
              (storeState.ready ? storeState.revision : null);
            // When this batch's post-write RPC explicitly confirmed a snapshot,
            // trust its revision directly (even if same-content write preserved
            // revisionBefore); never fall through to a delayed host hook revision.
            const postRev =
              rpcSnapshot !== null
                ? rpcSnapshot.revision
                : storeConfirmedPostWrite &&
                    confirmedStoreRev !== null &&
                    confirmedStoreRev !== revisionBefore
                  ? confirmedStoreRev
                  : hostState.revision !== null &&
                      hostState.revision !== revisionBefore &&
                      hostState.revision !== lastSyncedRevision &&
                      !stalePreWriteRevisions.has(hostState.revision)
                    ? hostState.revision
                    : null;

            if (postRev !== null) {
              if (
                confirmedStoreRevision !== null &&
                confirmedStoreRevision !== postRev
              ) {
                stalePreWriteRevisions.add(confirmedStoreRevision);
              }
              if (revisionBefore !== null && revisionBefore !== postRev) {
                stalePreWriteRevisions.add(revisionBefore);
              }
              stalePreWriteRevisions.delete(postRev);
              if (
                (rpcSnapshot !== null || storeConfirmedPostWrite) &&
                confirmedStoreRev !== null &&
                confirmedStoreRev !== hostState.revision
              ) {
                confirmedStoreRevision = confirmedStoreRev;
              }
            }

            params.onBatchSucceeded?.();
            if (pendingSave === null) {
              return false;
            }
            // Once disposed (e.g., settings screen unmounted), React hook
            // revisions will no longer arrive; keep draining immediately.
            if (disposed) {
              return true;
            }
            const revBefore = revisionBefore ?? hostState.revision;
            const storeConfirmedAdvance =
              storeConfirmedPostWrite &&
              confirmedStoreRev !== null &&
              confirmedStoreRev !== revBefore;
            if (hostState.revision !== revBefore || storeConfirmedAdvance) {
              return true;
            }
            awaitingRevisionFrom = revBefore;
            clearRevisionFallbackTimer();
            revisionFallbackTimer = setTimeout(() => {
              revisionFallbackTimer = null;
              if (awaitingRevisionFrom === revBefore) {
                awaitingRevisionFrom = null;
                void flush();
              }
            }, revisionWaitFallbackMs);
            return false;
          }

          batchFailedInPass = true;
          sawFailureSinceLastSettle = true;
          params.onBatchFailed?.();
          return true;
        },
      });
    } finally {
      inFlight = false;
      const hasPendingWork = pendingSave !== null;
      const isWaitingRevision = awaitingRevisionFrom !== null;

      if (hasPendingWork && !isWaitingRevision) {
        // Revision arrived (or new work queued) before inFlight exited:
        // immediately resume draining so pending batches never strand.
        void flush();
      } else if (!hasPendingWork && !isWaitingRevision) {
        const hostState = params.getHostState();
        const storeState = params.getStoreState();
        const hadFailure = sawFailureSinceLastSettle || batchFailedInPass;
        sawFailureSinceLastSettle = false;

        // Monotonic watermark check BEFORE post-queue reconciliation:
        // Only an authoritative RPC read *issued strictly after* this batch's
        // successful CAS write returned (or after post-write RPC confirmation)
        // is guaranteed to linearize after the write.
        const storeRpcCandidate =
          storeState.ready &&
          storeState.values !== null &&
          storeState.revision !== null &&
          storeState.source === "rpc";
        const storeRpcSeq = storeState.rpcConfirmedSeq ?? 0;
        const settledOutcome =
          lastSettledOutcome as SettledBatchOutcome | null;
        let hasNewerRpcSnapshotInStore = false;
        if (storeRpcCandidate) {
          if (
            settledOutcome !== null &&
            settledOutcome.ok &&
            !settledOutcome.preparedInvalid
          ) {
            const postSnap = settledOutcome.postWriteConfirmedSnapshot;
            if (postSnap !== null && postSnap.rpcConfirmedSeq !== undefined) {
              hasNewerRpcSnapshotInStore =
                storeRpcSeq > postSnap.rpcConfirmedSeq;
            } else if (postSnap === null) {
              const seqAfterWrite =
                settledOutcome.rpcIssuedSeqAfterWrite ??
                rpcIssuedSeqAtFlushStart;
              hasNewerRpcSnapshotInStore = storeRpcSeq > seqAfterWrite;
            }
          } else {
            hasNewerRpcSnapshotInStore = storeRpcSeq > rpcIssuedSeqAtFlushStart;
          }
        }

        if (hasNewerRpcSnapshotInStore) {
          const rpcRev = storeState.revision!;
          const rpcVals = storeState.values!;
          if (hostState.revision === rpcRev) {
            stalePreWriteRevisions.clear();
            confirmedStoreRevision = null;
            latestRpcReloadBaseline = null;
            lastSyncedRevision = hostState.revision;
            params.onReconcileConfirmed(hostState.values);
          } else {
            const postSnapRev =
              settledOutcome?.postWriteConfirmedSnapshot?.revision ?? null;
            if (postSnapRev !== null && postSnapRev !== rpcRev) {
              stalePreWriteRevisions.add(postSnapRev);
            }
            if (
              confirmedStoreRevision !== null &&
              confirmedStoreRevision !== rpcRev
            ) {
              stalePreWriteRevisions.add(confirmedStoreRevision);
            }
            stalePreWriteRevisions.delete(rpcRev);
            confirmedStoreRevision = rpcRev;
            const hostRevCanBeMarkedSynced =
              hostState.revision === lastSyncedRevision ||
              hostState.revision === settledOutcome?.revisionBefore ||
              (hostState.revision !== null &&
                stalePreWriteRevisions.has(hostState.revision));
            if (hostRevCanBeMarkedSynced) {
              lastSyncedRevision = hostState.revision;
            }
            params.onReconcileConfirmed(rpcVals);
          }
        } else {
          const decision = resolvePostQueueConfirmedValues({
            hookValues: hostState.values,
            hookRevision: hostState.revision,
            lastSyncedRevision,
            storeReady: storeState.ready,
            storeValues: storeState.values,
            storeRevision: storeState.revision,
            lastOutcome: lastSettledOutcome,
            hadFailure,
            stalePreWriteRevisions,
          });
          if (decision.shouldReconcile && decision.confirmedValues !== null) {
            lastSyncedRevision = decision.nextSyncedRevision;
            const settledConfirmedRev =
              decision.confirmedStoreRevision ??
              lastBatchConfirmedSnapshotRev ??
              (storeState.ready ? storeState.revision : null);
            if (
              decision.adoptedHostValues &&
              (hostState.revision === null ||
                !stalePreWriteRevisions.has(hostState.revision))
            ) {
              stalePreWriteRevisions.clear();
              confirmedStoreRevision = null;
              latestRpcReloadBaseline = null;
              if (
                hostState.revision !== null &&
                (!storeState.ready || storeState.revision !== hostState.revision)
              ) {
                params.onSyncHostSnapshot?.(
                  decision.confirmedValues,
                  hostState.revision,
                );
              }
            } else if (
              settledConfirmedRev !== null &&
              settledConfirmedRev !== hostState.revision &&
              (lastBatchPostWriteStoreConfirmed ||
                decision.confirmedStoreRevision === settledConfirmedRev ||
                hadFailure)
            ) {
              if (
                confirmedStoreRevision !== null &&
                confirmedStoreRevision !== settledConfirmedRev
              ) {
                stalePreWriteRevisions.add(confirmedStoreRevision);
              }
              if (decision.stalePreWriteRevision !== null) {
                stalePreWriteRevisions.add(decision.stalePreWriteRevision);
              }
              stalePreWriteRevisions.delete(settledConfirmedRev);
              confirmedStoreRevision = settledConfirmedRev;
            }
            params.onReconcileConfirmed(decision.confirmedValues);
          }
        }
        params.onAutoSavingChange?.(false);
      }
    }
  };

  const enqueue = (
    updater: (latest: TeamSettingsValues) => TeamSettingsValues,
  ): AsyncBool =>
    new Promise<boolean>((resolve) => {
      pendingSave = {
        updaters: pendingSave ? [...pendingSave.updaters, updater] : [updater],
        resolvers: pendingSave
          ? [...pendingSave.resolvers, resolve]
          : [resolve],
      };
      params.onAutoSavingChange?.(true);
      void flush();
    });

  const onHostRevision = (
    revision: string | null,
    values: TeamSettingsValues,
  ) => {
    if (revision === lastSyncedRevision) {
      if (!hasInitialSynced) {
        hasInitialSynced = true;
        if (!inFlight && confirmedStoreRevision === null) {
          params.onSyncHostSnapshot?.(values, revision);
        }
      }
      if (
        !inFlight &&
        revision !== null &&
        confirmedStoreRevision !== null &&
        confirmedStoreRevision !== revision
      ) {
        const storeState = params.getStoreState();
        if (
          storeState.ready &&
          storeState.source === "rpc" &&
          storeState.revision === revision
        ) {
          stalePreWriteRevisions.clear();
          confirmedStoreRevision = null;
          latestRpcReloadBaseline = null;
          params.onReconcileConfirmed(values);
        }
      }
      return;
    }
    hasInitialSynced = true;

    // Gate BOTH shared store snapshot sync and local UI reconciliation behind
    // the stale intermediate revision guard before any side effects run.
    if (revision !== null && stalePreWriteRevisions.has(revision)) {
      const storeState = params.getStoreState();
      const storeHasDifferentRevision =
        storeState.ready &&
        storeState.revision !== null &&
        storeState.revision !== revision;
      const confirmedDiffersWithoutStore =
        !storeState.ready &&
        confirmedStoreRevision !== null &&
        confirmedStoreRevision !== revision;
      if (storeHasDifferentRevision || confirmedDiffersWithoutStore) {
        if (!inFlight) {
          lastSyncedRevision = revision;
        }
        return;
      }
    }

    if (awaitingRevisionFrom !== null && revision !== awaitingRevisionFrom) {
      awaitingRevisionFrom = null;
      clearRevisionFallbackTimer();
      if (pendingSave !== null) {
        void flush();
      }
    }

    // Never mark a host revision consumed while a queue pass is still inFlight;
    // the queue's finally reconciliation will align local state once settled.
    if (!inFlight) {
      stalePreWriteRevisions.clear();
      confirmedStoreRevision = null;
      lastSyncedRevision = revision;
      params.onSyncHostSnapshot?.(values, revision);
      params.onReconcileConfirmed(values);
    }
  };

  const resetPending = () => {
    clearRevisionFallbackTimer();
    awaitingRevisionFrom = null;
    sawFailureSinceLastSettle = false;
    stalePreWriteRevisions.clear();
    confirmedStoreRevision = null;
    latestRpcReloadBaseline = null;
    if (pendingSave) {
      const dropped = pendingSave;
      pendingSave = null;
      for (const resolve of dropped.resolvers) {
        resolve(false);
      }
    }
  };

  const activate = () => {
    disposed = false;
  };

  const dispose = () => {
    disposed = true;
    clearRevisionFallbackTimer();
    awaitingRevisionFrom = null;
    if (pendingSave !== null) {
      void flush();
    }
  };

  return {
    enqueue,
    flush,
    onHostRevision,
    getPendingUpdaters: () => (pendingSave ? [...pendingSave.updaters] : []),
    getLastSyncedRevision: () => lastSyncedRevision,
    getRevisionGuard,
    isInFlight: () => inFlight,
    isAwaitingRevision: () => awaitingRevisionFrom !== null,
    hasPending: () => pendingSave !== null,
    resetPending,
    activate,
    dispose,
  };
}

export function patchTeamSettings(patchOrUpdater: TeamSettingsPatch): AsyncBool {
  const client = boundClient;
  const generation = bindGeneration;
  if (!client) return Promise.resolve(false);

  return enqueueTeamSettingsWrite(async (): AsyncBool => {
    try {
      if (generation !== bindGeneration || boundClient !== client) {
        return false;
      }

      const resolvePatch = (
        current: TeamSettingsValues,
      ): TeamSettingsPatchInput =>
        typeof patchOrUpdater === "function"
          ? patchOrUpdater(current)
          : patchOrUpdater;

      const tryWrite = async (): Promise<"saved" | "conflict" | "failed"> => {
        if (snapshot.status === "invalid") {
          return "failed";
        }
        if (snapshot.status !== "ready" || snapshot.revision === null) {
          await refreshTeamSettings();
        }
        if (
          generation !== bindGeneration ||
          snapshot.status !== "ready" ||
          snapshot.revision === null
        ) {
          return "failed";
        }

        const revision = snapshot.revision;
        const patch = resolvePatch(snapshot.values);
        let mergedValues: unknown;
        try {
          const {
            desktopQA,
            desktopQAOptions,
            desktopQADeciderPolicy,
            enableFreefallMcp,
            swarmMode,
            ...restPatch
          } = patch;
          const baseValues: Record<string, unknown> = {
            ...snapshot.values,
            ...restPatch,
          };
          if (swarmMode !== undefined) {
            baseValues.swarmMode = normalizeSwarmModeSettings(swarmMode);
          }
          if (
            desktopQA !== undefined ||
            desktopQAOptions !== undefined ||
            desktopQADeciderPolicy !== undefined ||
            enableFreefallMcp !== undefined
          ) {
            const definedOptionsPatch =
              desktopQAOptions !== undefined
                ? (Object.fromEntries(
                    Object.entries(desktopQAOptions).filter(
                      ([, value]) => value !== undefined,
                    ),
                  ) as DesktopQaSettingsPatch)
                : undefined;
            const definedPolicyPatch =
              desktopQADeciderPolicy !== undefined
                ? (Object.fromEntries(
                    Object.entries(desktopQADeciderPolicy).filter(
                      ([, value]) => value !== undefined,
                    ),
                  ) as NonNullable<
                    DesktopQaSettingsPatch["desktopQADeciderPolicy"]
                  >)
                : undefined;
            const nestedPolicyPatch = desktopQA?.desktopQADeciderPolicy;
            const mergedPolicyPatch =
              nestedPolicyPatch !== undefined ||
              definedPolicyPatch !== undefined
                ? {
                    ...(nestedPolicyPatch ?? {}),
                    ...(definedPolicyPatch ?? {}),
                  }
                : undefined;
            const effectiveDesktopQaPatch: DesktopQaSettingsPatch = {
              ...(desktopQA ?? {}),
              ...(definedOptionsPatch ?? {}),
              ...(mergedPolicyPatch !== undefined
                ? { desktopQADeciderPolicy: mergedPolicyPatch }
                : {}),
              ...(desktopQA?.enabled === undefined &&
              enableFreefallMcp !== undefined
                ? { enabled: enableFreefallMcp }
                : {}),
            };
            mergedValues = applyDesktopQaPatch(
              baseValues,
              effectiveDesktopQaPatch,
            );
          } else {
            mergedValues = baseValues;
          }
        } catch {
          return "failed";
        }
        const parsed = teamSettingsSchema.safeParse(mergedValues);
        if (!parsed.success) {
          return "failed";
        }

        const result = await client.rpc(rpcContracts.write, {
          revision,
          values: parsed.data,
        });
        if (generation !== bindGeneration) return "failed";

        if (result.status === "saved") {
          rpcReadSeq += 1;
          const savedParsed = teamSettingsSchema.safeParse(result.values ?? {});
          if (savedParsed.success) {
            lastRpcConfirmedSeq = rpcReadSeq;
            lastRpcConfirmedSnapshot = {
              values: savedParsed.data,
              revision: result.revision,
            };
            setSnapshot({
              values: savedParsed.data,
              revision: result.revision,
              status: "ready",
              loaded: true,
              saving: pendingWriteCount > 1,
              source: "rpc",
              rpcConfirmedSeq: lastRpcConfirmedSeq,
            });
            return "saved";
          }
          lastRpcConfirmedSnapshot = null;
          setSnapshot({
            values: DEFAULT_TEAM_SETTINGS,
            revision: null,
            status: "invalid",
            loaded: true,
            saving: pendingWriteCount > 1,
            source: "rpc",
            rpcConfirmedSeq: lastRpcConfirmedSeq,
          });
          return "failed";
        }
        if (result.status === "conflict") {
          return "conflict";
        }
        return "failed";
      };

      for (
        let retry = 0;
        retry <= MAX_SETTINGS_WRITE_CONFLICT_RETRIES;
        retry += 1
      ) {
        const outcome = await tryWrite();
        if (outcome === "saved") return true;
        if (outcome !== "conflict") return false;
        if (retry >= MAX_SETTINGS_WRITE_CONFLICT_RETRIES) {
          return false;
        }
        await refreshTeamSettings();
        if (
          generation !== bindGeneration ||
          snapshot.status !== "ready" ||
          snapshot.revision === null
        ) {
          return false;
        }
      }
      return false;
    } catch (error) {
      if (generation === bindGeneration) {
        console.warn("[paseo-team-manager] Failed to update settings", error);
      }
      return false;
    }
  });
}

export function bindSettingsStore(client: PluginClientContext): () => VoidResult {
  bindGeneration += 1;
  rpcReadSeq += 1;
  lastRpcConfirmedSeq = 0;
  lastRpcConfirmedSnapshot = null;
  latestInFlightRpcRead = null;
  pendingWriteCount = 0;
  writeQueue = Promise.resolve();
  const generation = bindGeneration;
  boundClient = client;
  setSnapshot({
    values: DEFAULT_TEAM_SETTINGS,
    revision: null,
    status: "loading",
    loaded: false,
    saving: false,
  });

  const abortController = new AbortController();
  let releaseObservation: (() => VoidResult | AsyncVoid) | null = null;

  void refreshTeamSettings();

  try {
    const observeEvents = client.paseo?.observeEvents;
    if (typeof observeEvents === "function") {
      const observation = observeEvents.call(
        client.paseo,
        ["status.plugin_settings_changed"],
        { signal: abortController.signal },
      );
      observation.subscribe({
        snapshot: () => {
          if (generation === bindGeneration) {
            void refreshTeamSettings();
          }
        },
        update: (message) => {
          if (generation !== bindGeneration) return;
          if (message.type !== "status") return;
          if (message.payload.status !== "plugin_settings_changed") return;
          const settingsId = message.payload.settingsId;
          if (typeof settingsId === "string" && settingsId !== teamSettings.id) {
            return;
          }
          void refreshTeamSettings();
        },
      });
      releaseObservation = () => observation.release();
    }
  } catch (error) {
    console.warn(
      "[paseo-team-manager] Could not observe plugin settings events; falling back to local sync",
      error,
    );
  }

  return () => {
    abortController.abort();
    if (releaseObservation) {
      void Promise.resolve(releaseObservation()).catch(() => {});
      releaseObservation = null;
    }
    if (generation === bindGeneration) {
      boundClient = null;
      bindGeneration += 1;
      rpcReadSeq += 1;
      lastRpcConfirmedSeq = 0;
      lastRpcConfirmedSnapshot = null;
      latestInFlightRpcRead = null;
      pendingWriteCount = 0;
      writeQueue = Promise.resolve();
    }
  };
}
