import { summarizeAgentMessageQueue, type AgentMessageQueueSummary } from "../shared/message-queue.ts";
import { matchesParentAddress, resolveEffectiveTeamConfig, resolveSessionIdentity, type SessionIdentity } from "../shared/policy.ts";
import type { TeamSettingsValues } from "../shared/settings.ts";
import { readAgentBounded } from "./hooks.ts";
import type { HostAgent, HostAgentQueue, HostAgentQueueState, HostPaseoApi } from "./paseo-types.ts";

const MAX_READS = 4;
const READ_TIMEOUT_MS = 250;
const BATCH_TIMEOUT_MS = 500;
const STALE_SLOT_MS = 10_000;
type Result = AgentMessageQueueSummary | null;
type HostQueuePool = {
  inFlight: Map<string, Promise<Result>>;
  checking: Set<string>;
  slotWaiters: Set<() => void>;
};
const pools = new WeakMap<HostPaseoApi, HostQueuePool>();

function poolFor(paseo: HostPaseoApi): HostQueuePool {
  let pool = pools.get(paseo);
  if (!pool) {
    pool = { inFlight: new Map(), checking: new Set(), slotWaiters: new Set() };
    pools.set(paseo, pool);
  }
  return pool;
}

function commanderServerId(paseo: HostPaseoApi, commanderId: string): string | undefined {
  try {
    return paseo.agents.ref(commanderId)?.address?.serverId?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function hasLocalParent(paseo: HostPaseoApi, identity: SessionIdentity, commanderId: string) {
  return matchesParentAddress(identity, commanderId, identity.parentServerId ? commanderServerId(paseo, commanderId) : undefined);
}

async function readSummary(queue: HostAgentQueue, commanderId: string, localServerId?: string) {
  const raw: HostAgentQueueState = await queue.list({ timeout: READ_TIMEOUT_MS });
  return summarizeAgentMessageQueue(raw, { commanderId, localServerId });
}

function startRead(
  pool: HostQueuePool, key: string, queue: HostAgentQueue, commanderId: string,
  localServerId: string | undefined, staleSlotMs: number,
) {
  let finish!: (value: Result) => void;
  const result = new Promise<Result>(resolve => { finish = resolve; });
  pool.inFlight.set(key, result);
  const timer = setTimeout(() => finish(null), READ_TIMEOUT_MS);
  // A local timeout cannot cancel the SDK. Retain the slot for late settlement,
  // but eventually retire a hung call. Its late cleanup must not delete a newer read.
  function release(value: Result) {
    clearTimeout(timer);
    clearTimeout(stale);
    finish(value);
    if (pool.inFlight.get(key) !== result) return;
    pool.inFlight.delete(key);
    for (const wake of pool.slotWaiters) wake();
  }
  const stale = setTimeout(() => release(null), staleSlotMs);
  stale.unref?.();
  void readSummary(queue, commanderId, localServerId).then(release, () => release(null));
  return result;
}

function isDirectBusyMember(agent: HostAgent, commanderId: string, localServerId?: string) {
  if (agent.archivedAt || agent.background || (agent.status !== "running" && agent.status !== "initializing")) return false;
  const identity = resolveSessionIdentity(agent);
  return identity.kind === "team-member" && matchesParentAddress(identity, commanderId, localServerId) &&
    (identity.roleSource === "label" || identity.roleSource === "metadata");
}

type MemberSnapshot = HostAgent | { agent: HostAgent } | null | undefined;
type MemberRef = ReturnType<HostPaseoApi["agents"]["ref"]> & {
  getSnapshot?: () => MemberSnapshot | Promise<MemberSnapshot>;
};

async function readMemberSnapshot(ref: MemberRef, end: number, stopped: Promise<void>) {
  const deadline = Math.min(end, Date.now() + READ_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), deadline - Date.now()); });
  try {
    const request = typeof ref?.refresh === "function" ? ref.refresh() : ref?.getSnapshot?.();
    const snapshot = await Promise.race([request, timeout, stopped]);
    if (!snapshot || Date.now() >= deadline) return null;
    return "agent" in snapshot ? snapshot.agent : snapshot;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

type QueueScope = {
  enabled: boolean;
  commander?: HostAgent;
  signal?: AbortSignal;
  isStillAuthorized?: () => boolean;
  refreshAuthorization?: () => Promise<boolean>;
  staleSlotMs?: number;
};

export async function readAgentMessageQueues(
  paseo: HostPaseoApi,
  agents: Iterable<HostAgent>,
  { enabled, commander, signal, isStillAuthorized, refreshAuthorization, staleSlotMs = STALE_SLOT_MS }: QueueScope,
): Promise<Map<string, Result>> {
  const summaries = new Map<string, Result>();
  if (!enabled || !commander?.id || commander.archivedAt || commander.status === "closed" ||
      !resolveSessionIdentity(commander).isCommander || signal?.aborted) return summaries;
  const commanderId = commander.id;
  const localServerId = commanderServerId(paseo, commanderId);
  const end = Date.now() + BATCH_TIMEOUT_MS;
  for (const agent of agents) {
    if (isDirectBusyMember(agent, commanderId, localServerId)) {
      summaries.set(agent.id, null);
    }
  }
  if (!summaries.size) return summaries;

  const pool = poolFor(paseo);
  const { inFlight, checking, slotWaiters } = pool;
  const entries = summaries.keys();
  const mustWait = (key: string) => checking.has(key) || (!inFlight.has(key) && inFlight.size + checking.size >= MAX_READS);
  const budget = new AbortController();
  const stop = () => budget.abort();
  const expired = () => budget.signal.aborted || Date.now() >= end;
  const stopped = new Promise<void>(resolve => budget.signal.addEventListener("abort", () => resolve(), { once: true }));
  const timer = setTimeout(stop, Math.max(0, end - Date.now()));
  signal?.addEventListener("abort", stop, { once: true });

  function revoke() {
    summaries.clear();
    stop();
    return false;
  }
  function authorized() {
    try {
      return !isStillAuthorized || isStillAuthorized() || revoke();
    } catch {
      return revoke();
    }
  }

  async function confirmCommander(refresh: () => Promise<boolean>) {
    try {
      const valid = await Promise.race([refresh(), stopped]);
      return valid === true && !expired() && commanderServerId(paseo, commanderId) === localServerId && authorized();
    } catch {
      return false;
    }
  }

  async function sampleMember(key: string, id: string) {
    const ref: MemberRef = paseo.agents.ref(id);
    const shared = inFlight.get(key);
    // Reserve the slot through verification and dispatch. A caller joining an
    // existing read verifies membership independently without a second slot.
    if (!shared) checking.add(key);
    let pending: Promise<Result>;
    try {
      const latest = await readMemberSnapshot(ref, end, stopped);
      if (latest?.id !== id || !isDirectBusyMember(latest, commanderId, localServerId)) {
        summaries.delete(id);
        return;
      }
      const queue = ref?.queue;
      if (typeof queue?.list !== "function" || expired() || !authorized()) return;
      // The wave's Commander check predates this member's asynchronous refresh.
      if (refreshAuthorization) {
        if (!await confirmCommander(refreshAuthorization)) { revoke(); return; }
        if (expired() || !authorized()) return;
      }
      pending = shared ?? startRead(pool, key, queue, commanderId, localServerId, staleSlotMs);
    } finally {
      if (!shared) {
        checking.delete(key);
        for (const wake of slotWaiters) wake();
      }
    }
    const result = await Promise.race([pending, stopped]);
    if (result !== undefined && !expired() && authorized()) summaries.set(id, result);
  }

  // Workers sharing a dispatch wave can share its commander refresh. A worker
  // that had to wait for a free slot always rechecks before issuing a read.
  let refreshing: Promise<boolean> | undefined;
  async function worker() {
    for (const id of entries) {
      const key = JSON.stringify([id, commanderId, localServerId]);
      while (!expired() && authorized()) {
        if (mustWait(key)) {
          let wake!: () => void;
          const available = new Promise<void>(resolve => { wake = resolve; });
          slotWaiters.add(wake);
          await Promise.race([available, stopped]);
          slotWaiters.delete(wake);
          continue;
        }
        if (refreshAuthorization) {
          refreshing ??= confirmCommander(refreshAuthorization).finally(() => { refreshing = undefined; });
          if (!await refreshing) { revoke(); return; }
          if (mustWait(key)) continue;
        }
        try {
          await sampleMember(key, id);
        } catch {
          // Missing capability or synchronous host failure. Leave this member unknown.
        }
        break;
      }
      if (expired()) return;
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(MAX_READS, summaries.size) }, worker));
    // The last wave has no subsequent dispatch to observe a mode change.
    if (summaries.size && authorized() && refreshAuthorization) {
      if (expired() || !await confirmCommander(refreshAuthorization)) revoke();
    }
    return summaries;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    stop();
  }
}

export type QueueSettings = () => TeamSettingsValues | undefined;

// All three live entry points re-evaluate effective team mode after preparation
// and before each read. Recorded history never enters this path.
export async function readLiveAgentMessageQueues(
  paseo: HostPaseoApi, agents: Iterable<HostAgent>, commander: HostAgent,
  homeDir: string, getSettings: QueueSettings, signal?: AbortSignal,
) {
  const original = resolveSessionIdentity(commander);
  let current = commander;
  const isStillAuthorized = () => {
    const settings = getSettings();
    if (!settings?.enabled || current.archivedAt || current.status === "closed" ||
        current.workspaceId !== commander.workspaceId || current.cwd !== commander.cwd) return false;
    const identity = resolveSessionIdentity(current);
    return identity.isCommander && identity.parentAgentId === original.parentAgentId &&
      identity.parentServerId === original.parentServerId &&
      resolveEffectiveTeamConfig({ ...current, settings, homeDir }).enabled;
  };
  if (!isStillAuthorized()) return new Map<string, Result>();
  return readAgentMessageQueues(paseo, agents, {
    enabled: true, commander, signal, isStillAuthorized,
    async refreshAuthorization() {
      const latest = await readAgentBounded(paseo, commander.id);
      if (!latest) return false;
      current = latest;
      return isStillAuthorized();
    },
  });
}
