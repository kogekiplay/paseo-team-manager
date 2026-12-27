import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readLabelValue, resolveSessionIdentity } from "../shared/policy.ts";
import { LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, PLUGIN_ID } from "../shared/settings.ts";
import { detectSensitiveSwarmSecret } from "../shared/swarm-board.ts";
import { isSafeSwarmPublicId, SWARM_TICKET_LABEL_KEY } from "../shared/swarm-plan.ts";
import type { HostAgent, HostAgentListOptions, HostPaseoApi } from "./paseo-types.ts";

export interface WorkspaceTeamBadge {
  workspaceId: string;
  running: number;
  swarmRunning: number;
  swarmRootCommanderIds: string[];
  attention: number;
  activeRuns: number;
  drainingRuns: number;
  blockedTasks: number;
  warnings: number;
  errors: number;
}
export type WorkspaceBadgesSnapshot = {
  type: "snapshot"; epoch: string; seq: number; rows: WorkspaceTeamBadge[]; complete: boolean;
};
type Snapshot = WorkspaceBadgesSnapshot;
export type WorkspaceBadgesEvent = Snapshot
  | { type: "delta"; epoch: string; seq: number; rows: WorkspaceTeamBadge[]; removedWorkspaceIds: string[] }
  | { type: "reset"; epoch: string; seq: number };

type Agent = Pick<HostAgent, "id" | "status"> & Partial<Pick<HostAgent, "workspaceId" | "cwd" | "labels" | "metadata"
  | "parentAgentId" | "background" | "archivedAt" | "pendingPermissions" | "requiresAttention" | "attentionReason">>
  & { archived?: boolean; parentServerId?: string | null; pendingPermission?: boolean; pendingPermissionsCount?: number };

export interface BadgeDirectoryPage {
  entries: readonly { agent: Agent }[];
  pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
  complete?: boolean;
  subscriptionId?: string | null;
  subscription?: {
    subscribe(observer: {
      snapshot(page: BadgeDirectoryPage): void;
      update(message: unknown): void;
      error(error: unknown): void;
    }): () => void;
    release(): Promise<void>;
  };
}
export interface BadgeRun {
  rootCommanderId: string;
  boundAgentIds?: ReadonlySet<string>;
  status: "active" | "draining" | "completed";
  blockedTasks: number;
  warnings: number;
  errors: number;
}
export type BadgeChange = "directory" | "runs" | "settings";
export interface WorkspaceBadgePorts {
  serverId: string;
  list(options: HostAgentListOptions): Promise<BadgeDirectoryPage>;
  loadRuns?(rootCommanderIds: readonly string[], signal: AbortSignal): Promise<void>;
  readRuns?(): Iterable<BadgeRun>;
  isEnabled?(rootCommanderId: string, root: CommanderScope): boolean;
  subscribeChanges?(listener: (change: BadgeChange) => void): () => void;
  flushMs?: number;
}

const PAGE_LIMIT = 200;
const MAX_PAGES = 20;
const MAX_AGENTS = PAGE_LIMIT * MAX_PAGES;
const MAX_ROWS = 2048;
const MAX_RUN_LOAD_PASSES = 3;
const RUN_LOAD_RETRY_MS = [250, 500, 1000, 2000, 4000, 15_000, 30_000, 60_000];

type CommanderScope = Pick<Agent, "workspaceId" | "cwd" | "labels" | "metadata" | "parentAgentId">;
interface Member {
  workspaceId?: string;
  parent: string | null;
  commander?: CommanderScope;
  ticketOnly: boolean;
  running: boolean;
  attention: boolean;
}
type Directory = Map<string, Member>;
function member(agent: Agent, serverId: string): Member | null {
  if (agent.archivedAt || agent.archived || agent.background || agent.status === "closed") return null;
  const workspace = agent.workspaceId;
  if (workspace && (workspace.length > 256 || workspace.trim() !== workspace || detectSensitiveSwarmSecret(workspace)
      || /nonce|file:\/\/|^(?:\/|\\|[a-z]:[\\/])|[\p{Cc}\p{Cs}\p{Bidi_Control}]/iu.test(workspace))) return null;
  const metadata = agent.metadata;
  const parent = metadata?.[PARENT_AGENT_ID_LABEL] ?? metadata?.parentAgentId;
  const identity = resolveSessionIdentity({
    labels: agent.labels, metadata, parentAgentId: agent.parentAgentId ?? (typeof parent === "string" ? parent : null),
  });
  const ticketOnly = identity.kind === "unmanaged-child" && Boolean(
    readLabelValue(agent.labels, SWARM_TICKET_LABEL_KEY) ?? readLabelValue(agent.labels, PLUGIN_ID + "." + SWARM_TICKET_LABEL_KEY),
  );
  if (!identity.isCommander && !ticketOnly && (identity.kind !== "team-member" || identity.roleSource === "title")) return null;
  if (parent && parent !== identity.parentAgentId) return null;
  for (const server of [identity.parentServerId, agent.parentServerId, metadata?.["paseo.parent-server-id"], metadata?.parentServerId]) {
    if (server && server !== serverId) return null;
  }
  return {
    workspaceId: agent.workspaceId, parent: identity.parentAgentId, ticketOnly,
    commander: identity.isCommander ? {
      workspaceId: workspace, cwd: agent.cwd, parentAgentId: identity.parentAgentId,
      labels: { [LABEL_KEYS.kind]: readLabelValue(agent.labels, LABEL_KEYS.kind) ?? "" },
      metadata: {
        [METADATA_KEYS.kind]: metadata?.[METADATA_KEYS.kind] ?? null,
        [METADATA_KEYS.teamEnabled]: metadata?.[METADATA_KEYS.teamEnabled] ?? null,
      },
    } : undefined,
    running: agent.status === "running" || agent.status === "initializing",
    attention: !!(agent.requiresAttention || agent.pendingPermission || agent.pendingPermissions?.length
      || (agent.pendingPermissionsCount ?? 0) > 0 || agent.attentionReason === "permission"),
  };
}

function aggregate(directory: Directory, ports: WorkspaceBadgePorts) {
  const result = new Map<string, WorkspaceTeamBadge>();
  function row(workspaceId: string) {
    let item = result.get(workspaceId);
    if (!item) {
      item = {
        workspaceId, running: 0, swarmRunning: 0, swarmRootCommanderIds: [], attention: 0,
        activeRuns: 0, drainingRuns: 0, blockedTasks: 0, warnings: 0, errors: 0,
      };
      result.set(workspaceId, item);
    }
    return item;
  }
  const enabledRoots = new Map<string, boolean>();
  function enabled(root: string) {
    const scope = directory.get(root)?.commander;
    if (!scope) return false;
    if (!enabledRoots.has(root)) enabledRoots.set(root, ports.isEnabled?.(root, scope) !== false);
    return enabledRoots.get(root);
  }
  const roots = new Map<string, string>();
  for (const [id, agent] of directory) {
    if (agent.commander || !agent.workspaceId || (!agent.running && !agent.attention)) continue;
    const seen = new Set<string>();
    let current: string | null = id;
    while (current && !seen.has(current) && !roots.has(current) && !directory.get(current)?.commander) {
      seen.add(current);
      current = directory.get(current)?.parent ?? null;
    }
    if (!current || seen.has(current)) continue;
    const root = roots.get(current) ?? current;
    for (const child of seen) roots.set(child, root);
    if (!enabled(root) || agent.ticketOnly) continue;
    const item = row(agent.workspaceId);
    if (agent.running) item.running++;
    if (agent.attention) item.attention++;
  }
  const counted = new Map<string, { run: BadgeRun; item: WorkspaceTeamBadge }>();
  for (const run of ports.readRuns?.() ?? []) {
    const root = directory.get(run.rootCommanderId);
    if (!root?.commander || !root.workspaceId || run.status === "completed" || counted.has(run.rootCommanderId)
        || !enabled(run.rootCommanderId) || run.rootCommanderId.length > 256 ||
        run.rootCommanderId.trim() !== run.rootCommanderId || !isSafeSwarmPublicId(run.rootCommanderId)) continue;
    if (![run.blockedTasks, run.warnings, run.errors].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error("INVALID_RUN_SUMMARY");
    }
    const item = row(root.workspaceId);
    counted.set(run.rootCommanderId, { run, item });
    item.swarmRootCommanderIds.push(run.rootCommanderId);
    if (run.status === "active") item.activeRuns++;
    else item.drainingRuns++;
    item.blockedTasks += run.blockedTasks;
    item.warnings += run.warnings;
    item.errors += run.errors;
  }
  for (const item of result.values()) {
    item.swarmRootCommanderIds = item.swarmRootCommanderIds.sort().slice(0, 32);
  }
  // Attribute worktree descendants to their board's workspace. The ordinary
  // running counter above continues to describe the physical workspace.
  for (const [id, root] of roots) {
    const binding = counted.get(root);
    if (!directory.get(id)?.running || !binding?.run.boundAgentIds?.has(id)) continue;
    if (binding.item.swarmRootCommanderIds.includes(root)) binding.item.swarmRunning++;
  }
  return result;
}

interface Consumer {
  push(event: WorkspaceBadgesEvent): Promise<void> | void;
  busy: boolean;
  missed: boolean;
  release(): void;
}

interface Reading {
  live?: boolean;
  changes: Map<string, Member | null>;
  incomplete: boolean;
}
interface Stream {
  controller: AbortController;
  subscription?: BadgeDirectoryPage["subscription"];
  unsubscribe?: () => void;
  reading?: Reading;
  subscriptionId?: string | null;
  generation?: string;
  seq?: number;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function apply(directory: Directory, id: string, value: Member | null) {
  if (value) directory.set(id, value);
  else directory.delete(id);
}

function unloadedRoots(directory: Directory, loaded: ReadonlySet<string>) {
  return [...directory].filter(([id, agent]) => agent.commander && agent.workspaceId && !loaded.has(id))
    .map(([id]) => id);
}

export class WorkspaceBadgeHub {
  private readonly ports: WorkspaceBadgePorts;
  private readonly consumers = new Set<Consumer>();
  private readonly pendingSnapshots = new Set<(snapshot: Snapshot) => void>();
  private readonly releases = new Set<Promise<void>>();
  private stream?: Stream;
  private stopChanges?: () => void;
  private timer?: { handle: ReturnType<typeof setTimeout>; deadlineMs: number };
  private refreshDeadlineMs?: number;
  private retryDeadlineMs?: number;
  private disposed = false;
  private needsScan = false;
  private initialized = false;
  private directoryComplete = false;
  private runsComplete = false;
  private loadedRoots = new Set<string>();
  private runLoadRetryStep = 0;
  private directory: Directory = new Map();
  private rows = new Map<string, WorkspaceTeamBadge>();
  private epoch = randomUUID();
  private seq = 0;
  private complete = false;

  constructor(ports: WorkspaceBadgePorts) {
    this.ports = ports;
  }

  subscribe(push: Consumer["push"], signal?: AbortSignal): () => void {
    if (this.disposed || signal?.aborted) return () => {};
    const consumer: Consumer = { push, busy: false, missed: false, release: () => {
      signal?.removeEventListener("abort", consumer.release);
      if (this.consumers.delete(consumer) && !this.consumers.size) this.stop();
    } };
    this.consumers.add(consumer);
    signal?.addEventListener("abort", consumer.release, { once: true });
    if (this.consumers.size === 1) {
      this.stopChanges = this.ports.subscribeChanges?.(change => this.invalidate(change));
      void this.connect();
    } else if (this.initialized) this.send(consumer, this.snapshot());
    return consumer.release;
  }

  snapshot(): Snapshot {
    return { type: "snapshot", epoch: this.epoch, seq: this.seq, rows: [...this.rows.values()], complete: this.complete };
  }

  /** Share the first scan with live listeners, including simultaneous snapshot RPCs. */
  async readSnapshot(): Promise<Snapshot> {
    if (this.initialized || this.disposed) return this.snapshot();
    let finish!: (snapshot: Snapshot) => void;
    const ready = new Promise<Snapshot>(resolve => { finish = resolve; });
    this.pendingSnapshots.add(finish);
    const release = this.subscribe(event => {
      if (event.type === "snapshot") finish(event);
    });
    try {
      return await ready;
    } finally {
      this.pendingSnapshots.delete(finish);
      release();
    }
  }

  private send(consumer: Consumer, event: WorkspaceBadgesEvent) {
    if (consumer.busy) {
      consumer.missed = true;
      return;
    }
    consumer.busy = true;
    const push = async () => {
      try {
        await consumer.push(event);
      } catch {
        consumer.release();
      } finally {
        consumer.busy = false;
        if (consumer.missed && this.consumers.has(consumer)) {
          consumer.missed = false;
          this.send(consumer, this.snapshot());
        }
      }
    };
    void push();
  }

  private publish(snapshot: boolean) {
    let next = new Map<string, WorkspaceTeamBadge>();
    let complete = this.directoryComplete && this.runsComplete;
    if (this.directoryComplete) {
      try {
        next = aggregate(this.directory, this.ports);
      } catch {
        complete = false;
        // A failing run projection must not discard independent directory counts.
        next = aggregate(this.directory, { ...this.ports, readRuns: undefined });
      }
    }
    if (next.size > MAX_ROWS) {
      next.clear();
      complete = false;
    }
    const rows = [...next.values()].filter(row => !isDeepStrictEqual(this.rows.get(row.workspaceId), row));
    const removedWorkspaceIds = [...this.rows.keys()].filter(key => !next.has(key));
    const full = snapshot || complete !== this.complete || !this.initialized;
    if (!full && !rows.length && !removedWorkspaceIds.length) return;
    this.initialized = true;
    this.complete = complete;
    this.rows = next;
    this.seq++;
    const event: WorkspaceBadgesEvent = full ? this.snapshot()
      : { type: "delta", epoch: this.epoch, seq: this.seq, rows, removedWorkspaceIds };
    for (const consumer of this.consumers) this.send(consumer, event);
  }

  invalidate(change: BadgeChange = "directory") {
    const stream = this.stream;
    if (!stream) return;
    if (change === "directory") this.needsScan = true;
    if (stream.reading && !stream.reading.live) return;
    this.refreshDeadlineMs ??= Date.now() + (this.ports.flushMs ?? 125);
    if (!stream.reading && this.directoryComplete && !this.runsComplete) {
      this.retryDeadlineMs ??= this.refreshDeadlineMs;
    }
    this.scheduleFlush(stream);
  }

  private cancelTimer() {
    if (this.timer) clearTimeout(this.timer.handle);
    this.timer = undefined;
  }

  private resetRetry() {
    this.retryDeadlineMs = undefined;
    this.runLoadRetryStep = 0;
  }

  private runnableRetryDeadline(stream: Stream) {
    // Keep an overdue retry pending without spinning until a full directory is available.
    if (!this.directoryComplete || stream.reading) return Infinity;
    return this.retryDeadlineMs ?? Infinity;
  }

  private scheduleFlush(stream: Stream) {
    if (this.stream !== stream || (stream.reading && !stream.reading.live)) return;
    const deadlineMs = Math.min(this.refreshDeadlineMs ?? Infinity, this.runnableRetryDeadline(stream));
    if (this.timer?.deadlineMs === deadlineMs) return;
    this.cancelTimer();
    if (deadlineMs === Infinity) return;
    const handle = setTimeout(() => {
      if (this.timer?.handle !== handle || this.stream !== stream) return;
      this.timer = undefined;
      this.flush(stream);
    }, Math.max(0, deadlineMs - Date.now()));
    this.timer = { handle, deadlineMs };
  }

  private flush(stream: Stream) {
    const now = Date.now();
    if (this.refreshDeadlineMs !== undefined && this.refreshDeadlineMs <= now) {
      this.refreshDeadlineMs = undefined;
      if (this.needsScan && !stream.reading) {
        this.needsScan = false;
        void this.initialize(stream);
        return;
      }
      if (this.directoryComplete && !this.runsComplete && !unloadedRoots(this.directory, this.loadedRoots).length) {
        this.resetRetry();
        this.runsComplete = true;
      }
      this.publish(false);
      if (this.stream !== stream) return;
    }
    if (this.runnableRetryDeadline(stream) <= now) {
      const reading: Reading = { live: true, changes: new Map(), incomplete: false };
      stream.reading = reading;
      void this.loadRunsAndPublish(stream, reading, this.directory, this.loadedRoots);
    }
    this.scheduleFlush(stream);
  }

  private async connect() {
    const stream: Stream = { controller: new AbortController() };
    this.stream = stream;
    try {
      const first = await this.ports.list({ subscribe: {}, page: { limit: PAGE_LIMIT }, signal: stream.controller.signal });
      if (this.stream !== stream) {
        await first.subscription?.release();
        return;
      }
      stream.subscription = first.subscription;
      stream.subscriptionId = first.subscriptionId;
      void this.initialize(stream, first);
      let attaching = true;
      let unavailable = false;
      const unsubscribe = stream.subscription?.subscribe({
        snapshot: page => {
          if (this.stream !== stream || (attaching && page.subscriptionId === first.subscriptionId)) return;
          stream.subscriptionId = page.subscriptionId;
          stream.seq = undefined;
          stream.generation = undefined;
          void this.initialize(stream, page);
        },
        update: message => this.update(stream, message),
        error: () => {
          if (attaching) unavailable = true;
          else this.reconnect(stream);
        },
      });
      attaching = false;
      if (this.stream === stream) stream.unsubscribe = unsubscribe;
      else unsubscribe?.();
      if (unavailable) throw new Error("SUBSCRIPTION_UNAVAILABLE");
    } catch {
      if (this.stream !== stream) return;
      // Legacy hosts can reject owned subscriptions. Subsequent scans are driven by lifecycle hooks.
      this.detach(stream);
      const fallback: Stream = { controller: new AbortController() };
      this.stream = fallback;
      void this.initialize(fallback);
    }
  }

  private reconnect(stream: Stream) {
    if (this.stream !== stream) return;
    this.detach(stream);
    this.directory.clear();
    this.directoryComplete = false;
    this.epoch = randomUUID();
    this.seq = 0;
    this.publish(true);
    if (this.consumers.size) void this.connect();
  }

  private async initialize(stream: Stream, first?: BadgeDirectoryPage) {
    this.cancelTimer();
    this.refreshDeadlineMs = undefined;
    const reading: Reading = { changes: new Map(), incomplete: false };
    stream.reading = reading;
    const directory: Directory = new Map();
    const cursors = new Set<string>();
    const current = () => this.stream === stream && stream.reading === reading;
    let cursor: string | undefined;
    let complete = false;
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const data = page === 0 && first ? first : await this.ports.list({
          page: { limit: PAGE_LIMIT, ...(cursor && { cursor }) }, signal: stream.controller.signal,
        });
        if (!current()) return;
        if (data.complete === false || data.entries.length > PAGE_LIMIT) break;
        for (const { agent } of data.entries) {
          if (!agent.id || !agent.status) throw new Error("INVALID_HOST_SNAPSHOT");
          apply(directory, agent.id, member(agent, this.ports.serverId));
        }
        const next = data.pageInfo?.nextCursor;
        if (!next) {
          complete = data.pageInfo?.hasMore !== true && (data.pageInfo?.hasMore === false || data.entries.length < PAGE_LIMIT);
          break;
        }
        if (!data.entries.length || !next.trim() || cursors.has(next)) break;
        cursors.add(next);
        cursor = next;
      }
    } catch {
      complete = false;
    }
    if (!current()) return;
    // A lifecycle scan can refresh the directory during snapshot backoff.
    const loaded = this.retryDeadlineMs === undefined ? new Set<string>() : new Set(this.loadedRoots);
    return this.loadRunsAndPublish(stream, reading, directory, loaded, complete, !!first);
  }

  private async loadRunsAndPublish(
    stream: Stream, reading: Reading, directory: Directory, loaded: Set<string>, complete = true, first = false,
  ) {
    const deferred = this.retryDeadlineMs !== undefined && this.retryDeadlineMs > Date.now();
    const mergeChanges = () => {
      for (const [id, value] of reading.changes) apply(directory, id, value);
      reading.changes.clear();
    };
    mergeChanges();
    let runsComplete = true;
    let failed = false;
    if (complete && this.ports.loadRuns) {
      // Apply updates after each await and fetch only newly discovered Roots.
      // The final check and publication run in the same turn.
      for (let pass = 0; ; pass++) {
        const roots = unloadedRoots(directory, loaded);
        if (!roots.length) break;
        if (deferred || failed || pass === MAX_RUN_LOAD_PASSES) {
          runsComplete = false;
          break;
        }
        try {
          await this.ports.loadRuns(roots, stream.controller.signal);
        } catch {
          failed = true;
        }
        if (this.stream !== stream || stream.reading !== reading) return;
        mergeChanges();
        if (!failed) {
          for (const id of roots) loaded.add(id);
        }
      }
    }
    stream.reading = undefined;
    this.directoryComplete = complete && !reading.incomplete && directory.size <= MAX_AGENTS;
    this.runsComplete = this.directoryComplete && runsComplete;
    this.directory = this.directoryComplete ? directory : new Map();
    // Only a full directory can confirm that a previously pending Root disappeared.
    if (this.directoryComplete) {
      for (const id of loaded) {
        if (!directory.get(id)?.commander?.workspaceId) loaded.delete(id);
      }
      this.loadedRoots = loaded;
      if (runsComplete) {
        this.resetRetry();
      } else if (!deferred) {
        // Pass limits yield one batch. Read failures keep retrying at the capped delay.
        const delay = failed ? RUN_LOAD_RETRY_MS[this.runLoadRetryStep] : this.ports.flushMs ?? 125;
        this.retryDeadlineMs = Date.now() + delay;
        if (failed) this.runLoadRetryStep = Math.min(this.runLoadRetryStep + 1, RUN_LOAD_RETRY_MS.length - 1);
      }
    }
    if (first) {
      this.epoch = randomUUID();
      this.seq = 0;
    }
    if (this.needsScan || (first && !this.directoryComplete)) this.invalidate();
    else this.scheduleFlush(stream);
    this.publish(true);
  }

  private loseWindow(stream: Stream) {
    // Detach even a stalled page immediately. Its continuation checks the reading identity.
    stream.reading = undefined;
    this.directoryComplete = false;
    this.directory.clear();
    this.publish(false);
    this.invalidate();
  }

  private update(stream: Stream, message: unknown) {
    if (this.stream !== stream || !object(message) || message.type !== "agent_update") return;
    const payload = message.payload;
    if (!object(payload)) return;
    if (payload.subscriptionId && stream.subscriptionId && payload.subscriptionId !== stream.subscriptionId) return;
    let lost = payload.complete === false || payload.windowChanged === true;
    if (typeof payload.generation === "string" && stream.generation !== payload.generation) {
      if (stream.generation !== undefined) lost = true;
      stream.generation = payload.generation;
      stream.seq = undefined;
    }
    if (typeof payload.seq === "number") {
      if (stream.seq !== undefined && payload.seq <= stream.seq) {
        if (lost) this.loseWindow(stream);
        return;
      }
      if (stream.seq !== undefined && payload.seq !== stream.seq + 1) lost = true;
      stream.seq = payload.seq;
    }
    if (lost) return this.loseWindow(stream);
    const agent = payload.kind === "upsert" ? payload.agent : null;
    const id = object(agent) ? agent.id : payload.agentId;
    if (typeof id !== "string" || !id || (payload.kind !== "remove" && (!object(agent) || !agent.status))) {
      return this.loseWindow(stream);
    }
    const value = agent ? member(agent as Agent, this.ports.serverId) : null;
    const reading = stream.reading;
    // Live run reads share the published directory, so ordinary updates can
    // still flush while the snapshot read is in flight.
    if (reading && !reading.live) {
      if (reading.changes.size < MAX_AGENTS || reading.changes.has(id)) reading.changes.set(id, value);
      else {
        reading.incomplete = true;
        this.needsScan = true;
      }
      return;
    }
    if (this.directory.size >= MAX_AGENTS && !this.directory.has(id)) {
      this.invalidate();
      return;
    }
    apply(this.directory, id, value);
    if (!value?.commander?.workspaceId) {
      this.loadedRoots.delete(id);
    } else if (this.directoryComplete && this.ports.loadRuns && !this.loadedRoots.has(id) && this.runsComplete) {
      this.runsComplete = false;
      this.publish(false);
    }
    this.invalidate("runs");
  }

  private detach(stream: Stream) {
    this.cancelTimer();
    this.refreshDeadlineMs = undefined;
    this.resetRetry();
    this.stream = undefined;
    stream.controller.abort();
    try { stream.unsubscribe?.(); } catch { /* Continue releasing the owned subscription. */ }
    if (stream.subscription) {
      const released = (async () => stream.subscription?.release())().catch(() => {});
      this.releases.add(released);
      void released.finally(() => this.releases.delete(released));
    }
  }

  private stop() {
    this.needsScan = this.initialized = this.directoryComplete = this.complete = false;
    if (this.stream) this.detach(this.stream);
    this.stopChanges?.();
    this.stopChanges = undefined;
    this.directory.clear();
    this.loadedRoots.clear();
    this.rows.clear();
  }

  async dispose() {
    this.disposed = true;
    for (const consumer of this.consumers) consumer.release();
    for (const finish of this.pendingSnapshots) finish(this.snapshot());
    this.pendingSnapshots.clear();
    await Promise.all(this.releases);
  }

  get isDisposed() {
    return this.disposed;
  }
}

const hosts = new WeakMap<HostPaseoApi, Map<string, WorkspaceBadgeHub>>();

export function getWorkspaceBadgeHub(paseo: HostPaseoApi, options: Omit<WorkspaceBadgePorts, "list">) {
  const hubs = hosts.get(paseo) ?? new Map<string, WorkspaceBadgeHub>();
  hosts.set(paseo, hubs);
  let hub = hubs.get(options.serverId);
  if (!hub || hub.isDisposed) {
    hub = new WorkspaceBadgeHub({ ...options, list: query => paseo.agents.list(query) });
    hubs.set(options.serverId, hub);
  }
  return hub;
}
