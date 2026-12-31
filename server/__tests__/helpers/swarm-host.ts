import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { isActiveSwarmClaim, MAX_SWARM_SNAPSHOT_BYTES } from "../../../shared/swarm-board.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS } from "../../../shared/settings.ts";
import { setTimeout as delay } from "node:timers/promises";
import { buildSwarmModeTogglePatch, MAX_SWARM_PLAN_BATCH } from "../../../shared/swarm-mode.ts";
import { initialSwarmDeliveryState, swarmDeliveryKey } from "../../../shared/swarm-runtime-state.ts";
import type { HostPaseoApi } from "../../paseo-types.ts";
import { SwarmRuntimeService, type SwarmCaller, type SwarmRuntimeServiceOptions } from "../../swarm-runtime.ts";
import { SwarmStore, fileName, type SwarmPersistedRootState, SwarmPersistedRootStateSchema } from "../../swarm-store.ts";
import { agentMessageItem } from "../test-helpers.ts";

type Refetch = ReturnType<HostPaseoApi["agents"]["ref"]>["timeline"]["refetch"];
type Page = Awaited<ReturnType<Refetch>>;
type Entry = Page["entries"][number];
type TimelineRequest = NonNullable<Parameters<Refetch>[0]> & { mergeWindow?: boolean };
type Delivery = { id: string; text: string; sourceAgentId: string; sourceAgentServerId?: string };

// Paseo 0.23.2 protocol/timeline-turn.js. Explicit turn IDs take precedence over trigger items.
const deliveredPrompts = new Set([
  "heartbeat", "agent_message", "agent_finished", "agent_errored", "agent_needs_permission", "agent_closed",
]);

function timelinePage(agentId: string, rows: Entry[], projection: Page["projection"], options: TimelineRequest = {}): Page {
  const { cursor, direction = cursor ? "after" : "tail", limit = 200, wholeTurns, mergeWindow } = options;
  const epoch = "epoch-" + agentId;
  const maxSeq = rows.at(-1)?.seqEnd ?? 0;
  const minSeq = maxSeq ? 1 : 0;
  const staleCursor = cursor !== undefined && cursor.epoch !== epoch;
  const gap = !staleCursor && direction === "after" && cursor !== undefined &&
    (cursor.seq > maxSeq || (maxSeq > 0 && cursor.seq < minSeq - 1));
  const reset = staleCursor || gap;
  const selection = reset ? "tail" : direction;
  const size = Math.max(0, Math.floor(limit)) || rows.length;

  function continues(index: number) {
    const previous = rows[index - 1];
    const next = rows[index];
    if (!previous || !next) return false;
    if (previous.turnId !== undefined && next.turnId !== undefined) return previous.turnId === next.turnId;
    return next.item.type !== "user_message" && next.item.type !== "provider_switch" &&
      !(next.item.type === "tool_call" && deliveredPrompts.has(next.item.name));
  }

  // The fixture has contiguous ranges, including two-sequence delivered tool calls.
  // Before selects by anchor. After can include the update of an earlier anchor.
  const cursorSeq = cursor?.seq ?? (selection === "before" ? maxSeq + 1 : minSeq - 1);
  let start = 0;
  let end = rows.length;
  let endSeq = maxSeq;
  if (selection === "after") {
    start = rows.findLastIndex(row => row.seqEnd <= cursorSeq) + 1;
    end = Math.min(rows.length, start + size);
    endSeq = rows[end - 1]?.seqEnd ?? 0;
  } else {
    if (selection === "before") {
      endSeq = Math.min(maxSeq, cursorSeq - 1);
      end = rows.findLastIndex(row => row.seqStart <= endSeq) + 1;
    }
    start = Math.max(0, end - size);
    if (wholeTurns) {
      while (continues(start)) start--;
      if (mergeWindow && end) {
        while (continues(end)) end++;
        endSeq = rows[end - 1].seqEnd;
      }
    }
  }
  const startSeq = selection === "after" ? cursorSeq + 1 : rows[start]?.seqStart;
  const hasOlder = selection === "after" ? cursorSeq >= minSeq : start > 0;
  const hasNewer = endSeq < maxSeq;
  return {
    agentId, agent: null, requestId: options.requestId ?? "timeline-" + agentId, error: null,
    projection, direction, epoch, reset, staleCursor, gap, retirements: [], activeSegmentStartSeq: 0,
    ...(mergeWindow && { mergeWindow }),
    window: { minSeq, maxSeq, nextSeq: maxSeq + 1 },
    startCursor: start < end ? { epoch, seq: startSeq } : null,
    endCursor: start < end ? { epoch, seq: endSeq } : null,
    hasOlder: !rows.length && selection === "before" ? cursorSeq > minSeq : hasOlder,
    hasNewer: !rows.length && selection === "before" ? cursorSeq <= maxSeq : hasNewer,
    entries: rows.slice(start, end),
  };
}

type Create = Parameters<ReturnType<HostPaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
export function createdModel(input: Create) {
  return input.config?.provider?.slice("codex/".length);
}

const modes = [{ id: "plan", label: "Plan", isUnattended: false }];
export const roleId = "backend";
const task = (taskId: string) => ({ roleId, taskId, title: "Review " + taskId, goal: "Inspect the changes" });
const pool = (count: number) => [{ roleId, count }];
const scope = { serverId: "local", workspaceId: "main" };

export function success<T extends { ok: boolean }>(result: T) {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

type Endpoint = "catalog" | "hosts.list" | "agents.list" | "agents.refresh" | "agents.create" | "agents.send" | "agents.reload"
  | "queue.list" | "queue.withdraw" | "timeline.refetch" | "workspaces.list" | "workspaces.refresh"
  | "providers.waitForReady" | "providers.listControls";

type HostConfig = {
  model?: string;
  cached?: string[];
  refreshed?: string[];
  concurrency?: number;
  collaborativeSeats?: number;
  pluginRows?: number;
  legacyCanonical?: boolean;
  providerEcho?: boolean;
  pageSize?: number;
  timers?: TestContext["mock"]["timers"];
  idleRuntimeCleanup?: boolean;
  firstReload?: "closeAgain" | "lostReply" | "lostReplyAndRead";
  faults?: Partial<Record<Endpoint, { delayMs?: number; failAt?: number[]; code?: string }>>;
};

function checkBoard({ board, workerPool }: SwarmPersistedRootState, versions: Map<string, number>) {
  // Board, pool and claim counters start over on a new run.
  const generation = versions.get("generation") ?? 0;
  assert.ok(board.generation >= generation);
  if (board.generation > generation) {
    versions.clear();
    versions.set("generation", board.generation);
  }
  function track(key: string, version: number) {
    const last = versions.get(key) ?? 0;
    assert.ok(version >= last, key + " regressed from " + last + " to " + version);
    versions.set(key, version);
  }
  track("board", board.revision);
  if (workerPool) {
    track("pool", workerPool.poolVersion);
    for (const worker of workerPool.workers) track("worker:" + worker.workerId, worker.workerVersion);
  }
  const slots = new Map<string, Set<string>>();
  for (const task of board.tasks) {
    track("task:" + task.taskId, task.version);
    slots.set(task.taskId, new Set(task.slots?.map(slot => slot.slotId) ?? ["exclusive"]));
  }
  for (const claim of board.claims ?? []) {
    track("claim:" + claim.claimId, claim.version);
    if (isActiveSwarmClaim(claim)) {
      assert.ok(slots.get(claim.taskId)?.delete(claim.slotId),
        "Unknown or duplicate active seat: " + claim.taskId + "/" + claim.slotId);
    }
  }
}

export async function swarmHost(t: { after(cleanup: () => Promise<void>): void }, config: HostConfig = {}) {
  const calls = new Map<Endpoint, number>();
  const timeouts = new Set<Endpoint>();
  async function request(name: Endpoint) {
    const call = (calls.get(name) ?? 0) + 1;
    calls.set(name, call);
    const fault = config.faults?.[name];
    if (fault?.delayMs) await delay(fault.delayMs);
    if (timeouts.delete(name) || fault?.failAt?.includes(call)) {
      throw Object.assign(new Error(name + " failed"), { code: fault?.code ?? "ETIMEDOUT" });
    }
  }
  config.timers?.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  if (config.pageSize !== undefined) assert.ok(Number.isInteger(config.pageSize) && config.pageSize > 0);
  const { model = "main", cached = ["main"], refreshed = cached } = config;
  const creates: Create[] = [];
  let scans = 0;
  let forced = false;
  const timeline = new Map<string, Entry[]>();
  const projection = config.legacyCanonical ? "canonical" : "projected";
  const activeTurns = new Map<string, { turnId: string; startedAt: string }>();
  const directory = await mkdtemp(join(tmpdir(), "swarm-host-"));
  const previous = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, PASEO_HOME: process.env.PASEO_HOME };
  process.env.HOME = directory;
  process.env.CODEX_HOME = join(directory, ".codex");
  process.env.PASEO_HOME = join(directory, ".paseo");
  function restoreEnvironment() {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const { serverId, workspaceId } = scope;
  const root = {
    id: "root", workspaceId, cwd: directory, status: "idle", provider: "codex", model: "main",
    lastSettledTurnId: null as string | null,
    availableModes: modes, currentModeId: "plan", options: { auto_accept: false },
  };
  type Row = typeof root & SwarmCaller;
  const rows = new Map<string, Row>([[root.id, root]]);
  const lastActivity = new Map<string, number>();
  const opens: { id: string; trigger: "reload" | "message" | "startup" }[] = [];
  const unreadable = new Set<string>();
  let closeOnScan: Row | undefined;
  const capabilities = { tools: true, disabledTools: [], workspaceManage: true, appendSystemPrompt: true, mcpServers: true };
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(member => ({
      ...member, provider: "codex", model: member.roleId === roleId ? model : "main",
      modeId: "", thinkingOptionId: "", features: {}, additionalModels: [],
    })) }],
    swarmMode: { ...buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, concurrencyMode: "target", targetConcurrency: config.concurrency ?? 32,
    }), poolEnabled: true },
  };
  async function readCatalog(_paseo: HostPaseoApi, options?: { cwd?: string; forceRefresh?: boolean }) {
    await request("catalog");
    if (options?.forceRefresh) forced = true;
    return {
      fetchedAt: new Date().toISOString(), fresh: true, version: forced ? "0:2" : "0:1",
      providers: [{
        provider: "codex", status: "ready" as const, label: "Codex",
        enabled: true, defaultModeId: "plan", modes, controls: [],
        models: (forced ? refreshed : cached).map((id, index) => ({
          id, label: id, isDefault: index === 0, thinkingOptions: [],
        })),
      }],
    };
  }
  const catalogCache = {
    ensureFreshDetailed: readCatalog,
    refreshDetailed: readCatalog,
    refresh: readCatalog,
  };
  const options: SwarmRuntimeServiceOptions = {
    getOpenSeq: id => rows.get(id)?.openSeq,
    directory: join(directory, "state"), homeDir: directory, getSettings: () => settings, isReady: () => true,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], limited: false, reasons: [], appendSystemPrompt: true }),
    catalogCache,
  };
  const versions = new Map<string, number>();
  const failures: unknown[] = [];
  let writes = 0;
  function openStore() {
    const store = new SwarmStore(options);
    store.subscribe((_event, bindings) => {
      if (bindings === undefined) return;
      writes++;
      // Store observers are isolated from the writer. Surface errors at the test boundary.
      try {
        checkBoard(store.getState(serverId, root.id)!, versions);
      } catch (error) {
        failures.push(error);
      }
    });
    return store;
  }
  let store = openStore();
  let runtime = new SwarmRuntimeService({ ...options, store });
  const state = () => store.getState(serverId, root.id)!;
  const sent: string[] = [];
  const queue = new Map<string, Delivery & { recipient: string }>();
  const notifications: { id: string; recipient: string }[] = [];
  t.after(async () => {
    try {
      await runtime.dispose();
    } finally {
      restoreEnvironment();
      await rm(directory, { recursive: true, force: true });
    }
    assert.deepEqual(failures, []);
  });
  function ref(id: string) {
    return {
      address: { serverId, agentId: id },
      async refresh() {
        await request("agents.refresh");
        if (unreadable.delete(id)) throw Object.assign(new Error("Read timed out"), { code: "ETIMEDOUT" });
        return rows.has(id) ? { agent: rows.get(id) } : null;
      },
      async reload() {
        await request("agents.reload");
        await loadSession(id, "reload");
        if (calls.get("agents.reload") !== 1 || !config.firstReload) return;
        if (config.firstReload === "closeAgain") {
          closeOnScan = rows.get(id);
          return;
        }
        if (config.firstReload === "lostReplyAndRead") unreadable.add(id);
        throw Object.assign(new Error("Reload timed out"), { code: "ETIMEDOUT" });
      },
      timeline: { async refetch(options?: TimelineRequest) {
        await request("timeline.refetch");
        const page = timelinePage(id, timeline.get(id) ?? [], projection, options);
        const actor = rows.get(id);
        if (!actor) return page;
        const { provider, workspaceId, cwd, status, lastSettledTurnId } = actor;
        return { ...page, agent: { id, provider, workspaceId, cwd, status, lastSettledTurnId,
          activeTurn: activeTurns.get(id) ?? null } };
      } },
      queue: {
        async list() {
          await request("queue.list");
          return { held: false, items: [...queue.values()].filter(item => item.recipient === id)
            .map(({ id, recipient, text }) => ({ id, recipient, text })) };
        },
        async withdraw(messageId: string) {
          await request("queue.withdraw");
          return { withdrawn: queue.delete(messageId) };
        },
      },
      async send(text: string, { messageId, sourceAgentId, sourceAgentServerId }: {
        messageId: string; sourceAgentId: string; sourceAgentServerId?: string;
      }) {
        await request("agents.send");
        const recipient = rows.get(id);
        if (recipient?.status === "closed") await loadSession(id, "message");
        if (recipient && id !== root.id && !lastActivity.has(id)) recipient.status = "running";
        lastActivity.set(id, Date.now());
        notifications.push({ id: messageId, recipient: id });
        if (id === root.id) {
          sent.push(text);
          queue.set(messageId, { id: messageId, recipient: id, text, sourceAgentId, sourceAgentServerId });
        }
      },
    };
  }
  const workspace = { id: workspaceId, workspaceDirectory: directory, workspaceKind: "directory",
    projectId: "project", parentWorkspaceId: "", branch: "main", metadata: {} };
  const workspaces = new Map([[workspaceId, workspace]]);
  const paseo = {
    hosts: { async list() {
      await request("hosts.list");
      return { self: { serverId } };
    } },
    agents: { ref, async list({ page, cursor, limit }: {
      page?: { cursor?: string; limit?: number }; cursor?: string; limit?: number;
    } = {}) {
      const start = Number(page?.cursor ?? cursor ?? 0);
      if (!start && closeOnScan) {
        const actor = closeOnScan;
        closeOnScan = undefined;
        await close(actor);
      }
      if (!start) scans++;
      await request("agents.list");
      const size = Math.min(config.pageSize ?? rows.size, page?.limit ?? limit ?? rows.size);
      const entries = [...rows.values()].slice(start, start + size).map(agent => ({ agent: { ...agent } }));
      const nextCursor = start + size < rows.size ? String(start + size) : null;
      return { entries, pageInfo: { nextCursor } };
    } },
    providers: {
      async waitForReady() {
        await request("providers.waitForReady");
        return { entries: [{ provider: "codex", status: "ready", modes, models: refreshed.map(id => ({ id })) }] };
      },
      async listControls() {
        await request("providers.listControls");
        return { provider: "codex", options: root.options, controls: [] };
      },
    },
    workspaces: {
      async list() {
        await request("workspaces.list");
        return { entries: [...workspaces.values()], pageInfo: { nextCursor: null } };
      },
      ref: (workspaceId: string) => ({
        async refresh() {
          await request("workspaces.refresh");
          return workspaces.get(workspaceId);
        },
        agents: { create: (input: Create) => createWorker(workspaceId, input) },
      }),
    },
  } as unknown as HostPaseoApi;

  async function loadSession(id: string, trigger: "reload" | "message" | "startup") {
    const actor = rows.get(id);
    assert.ok(actor && actor.status === "closed" && !actor.archivedAt);
    runtime.onAgentLifecycleOpened(paseo, actor.id, actor.labels, actor.metadata);
    if (actor !== root) {
      const auth = await runtime.authorizeOpenBefore(paseo, {
        agentId: id, workspaceId: actor.workspaceId, cwd: actor.cwd, provider: actor.provider,
        parentAgentId: actor.parentAgentId, labels: actor.labels, metadata: actor.metadata,
        purpose: "interactive", reason: "resume", background: false,
        capabilities,
      }, { root, parent: root, maxDepth: 2 });
      assert.ok(auth.authorized);
    }
    opens.push({ id, trigger });
    // The host publishes the new session only after agent.open.before returns.
    actor.openSeq = (actor.openSeq ?? 0) + 1;
    await runtime.onAgentOpened(paseo, actor);
    actor.status = "idle";
    lastActivity.set(id, Date.now());
  }

  async function createWorker(workspaceId: string, input: Create) {
    await request("agents.create");
    try {
      creates.push(input);
      const cwd = workspaces.get(workspaceId)!.workspaceDirectory;
      const creation = { workspaceId, metadata: input.metadata, parentAgentId: root.id, config: {
        cwd, provider: root.provider, model: createdModel(input),
        modeId: input.config?.modeId, providerOptions: input.config?.options,
      } };
      await runtime.authorizeCreateBefore(paseo, creation);
      const opening = { workspaceId, agentId: input.agentId!, provider: root.provider, cwd,
        labels: input.labels!, metadata: input.metadata!, purpose: "interactive" as const, reason: "create" as const,
        background: false, parentAgentId: root.id,
        capabilities };
      const auth = await runtime.authorizeOpenBefore(paseo, opening, { root, parent: root, maxDepth: 2 });
      assert.ok(auth.authorized);
      assert.ok(await auth.recordTools?.());
      rows.set(opening.agentId, { ...root, workspaceId, cwd, id: opening.agentId, parentAgentId: root.id, title: input.title,
        status: "idle", lastSettledTurnId: null, model: createdModel(input) ?? root.model,
        labels: input.labels, metadata: input.metadata });
      return ref(opening.agentId);
    } catch (error) {
      failures.push(error);
      throw error;
    }
  }
  // A session created outside the plan shares the limit without joining the pool.
  function addMember(id: string, role?: string) {
    const actor: Row = { ...root, id, parentAgentId: root.id, title: id, ...(role && { labels: { [LABEL_KEYS.role]: role } }) };
    rows.set(id, actor);
    return actor;
  }
  async function snapshot() {
    const data = await readFile(join(options.directory!, fileName(serverId, root.id)));
    assert.ok(data.length <= MAX_SWARM_SNAPSHOT_BYTES, "Snapshot bytes: " + data.length);
    const saved = SwarmPersistedRootStateSchema.parse(JSON.parse(data.toString()));
    return { saved, bytes: data.length };
  }
  const enqueue = (offset: number, count: number) => runtime.planSwarm(paseo, root, {
    operationId: "enqueue-" + offset, tasks: Array.from({ length: count }, (_, i) => task("job-" + (offset + i))),
    pool: [],
  });
  const plan = (count = 1, workers = count) => runtime.planSwarm(paseo, root, {
    operationId: "launch", pool: pool(workers),
    tasks: Array.from({ length: count }, (_, i) => ({
      ...task("job-" + i),
      ...(config.collaborativeSeats && {
        claimMode: "collaborative", settlement: "all", maxParticipants: config.collaborativeSeats,
      }),
    })),
  });
  const submit = (input: unknown) => runtime.planSwarm(paseo, root, input);
  const board = (input: unknown, caller: SwarmCaller = root) => runtime.executeBoardAction(paseo, caller, input);
  const start = async (count = 1, tasks = count) => {
    success(await plan(Math.min(tasks, MAX_SWARM_PLAN_BATCH), count));
    for (let i = MAX_SWARM_PLAN_BATCH; i < tasks; i += MAX_SWARM_PLAN_BATCH) {
      success(await enqueue(i, Math.min(tasks - i, MAX_SWARM_PLAN_BATCH)));
    }
    const claims = [];
    for (const worker of state().workerPool!.workers) {
      const agent = rows.get(worker.agentId!)!;
      const result = success(await board({
        action: "claim_next", operationId: "pull-" + worker.workerId, expectedVersion: worker.workerVersion,
      }, agent));
      assert.ok("claim" in result && result.claim, JSON.stringify(result));
      claims.push(result.claim);
    }
    assert.equal(claims.length, count);
    return claims;
  };
  const agent = (index = 0) => rows.get(state().workerPool!.workers[index].agentId!)!;
  let sequence = 0;
  // Codex echoes the delivery with the same call ID. Other providers may only have the host receipt.
  const { providerEcho = true } = config;
  function appendTimeline(actor: Row, item: Entry["item"], turnId?: string) {
    const entries = timeline.get(actor.id) ?? [];
    const seqStart = (entries.at(-1)?.seqEnd ?? 0) + 1;
    const folded = providerEcho && projection === "projected" &&
      item.type === "tool_call" && item.name === "agent_message";
    const seqEnd = folded ? seqStart + 1 : seqStart;
    entries.push({
      timestamp: new Date().toISOString(), item, ...(turnId !== undefined && { turnId }), provider: actor.provider,
      seqStart, seqEnd, sourceSeqRanges: [{ startSeq: seqStart, endSeq: seqEnd }], collapsed: folded ? ["tool_lifecycle"] : [],
    });
    timeline.set(actor.id, entries);
  }
  async function before(actor: Row, id: string, peer: boolean | Delivery = false) {
    actor.status = "running";
    activeTurns.set(actor.id, { turnId: id, startedAt: new Date().toISOString() });
    // An accepted prompt is durable before the provider finishes the turn.
    const message = peer === true ? {
      id: "message-" + id, text: "Continue", sourceAgentId: actor === root ? agent().id : root.id, sourceAgentServerId: serverId,
    } : peer;
    appendTimeline(actor, message
      ? agentMessageItem(message.id, message.sourceAgentId, message.sourceAgentServerId, message.text)
      : { type: "user_message", text: "Continue" }, id);
    await runtime.onAgentTurnBefore(paseo, actor, id);
  }
  async function after(actor: Row, id: string, outcome: "failed" | "completed" | "canceled",
    tail = config.pluginRows ?? 0, text = "Done") {
    actor.status = "idle";
    if (activeTurns.get(actor.id)?.turnId === id) {
      activeTurns.delete(actor.id);
      actor.lastSettledTurnId = id;
    }
    lastActivity.set(actor.id, Date.now());
    if (outcome === "completed") appendTimeline(actor, { type: "assistant_message", text }, id);
    for (let i = 0; i < tail; i++) {
      appendTimeline(actor, { type: "plugin", id: id + "-" + i, pluginId: "other", kind: "status", version: 1, data: {} });
    }
    await runtime.onAgentTurnAfter(paseo, actor, id, outcome);
  }
  async function pause(actor: Row, id: string, outcome: "failed" | "canceled" = "failed") {
    await before(actor, id);
    await after(actor, id, outcome);
    assert.ok(Object.values(state().deliveryState ?? {}).some(cursor =>
      cursor.lastOutcomeTurnId === id && cursor.pausedReason === (outcome === "failed" ? "turn_failed" : "user_canceled")));
  }
  async function complete(actor: Row, tail = config.pluginRows ?? 0, peer: boolean | Delivery = false, text = "Done") {
    const turnId = "resume-" + ++sequence;
    await before(actor, turnId, peer);
    await after(actor, turnId, "completed", tail, text);
  }
  async function consumeWake() {
    const [message] = queue.values();
    assert.ok(message, "Expected a queued commander wake");
    queue.delete(message.id);
    await complete(root, config.pluginRows, message, "Received");
  }
  async function reload() {
    await runtime.dispose();
    store = openStore();
    runtime = new SwarmRuntimeService({ ...options, store });
    await store.ensureLoaded(serverId, root.id);
    if (root.status === "closed") await runtime["recoverStartupPermissions"](paseo);
    else success(await board({ action: "read" }));
  }
  async function restart(resumeOnStartup = false) {
    // A daemon crash loses the live hooks. prepareStartup repairs running
    // records to closed before plugins see them, retaining the stored history.
    const pending = [...rows.values()].filter(actor => actor !== root && actor.status === "running");
    for (const actor of pending) actor.status = "closed";
    activeTurns.clear();
    await reload();
    if (resumeOnStartup) {
      // The host limits concurrent resume dispatches to four.
      const queue = pending.values();
      await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
        for (const actor of queue) {
          if (actor.status !== "closed" || actor.archivedAt) continue;
          await loadSession(actor.id, "startup");
          await before(actor, "startup-" + ++sequence);
        }
      }));
    }
  }
  async function seedClosedCursor() {
    const { board, workerDispatchJobs } = state();
    const job = workerDispatchJobs![0];
    const key = swarmDeliveryKey({ ...board, agentId: job.preallocatedAgentId,
      dispatchId: job.workerId, attempt: job.workerEpoch });
    success(await store.mutateRoot(serverId, root.id, current => ({
      deliveryState: { ...current.deliveryState, [key]: { ...initialSwarmDeliveryState(0), pausedReason: "closed" } },
    })));
  }
  async function close(actor: Row, reason?: "archive" | "delete") {
    actor.status = "closed";
    activeTurns.delete(actor.id);
    if (reason === "archive") actor.archivedAt = new Date().toISOString();
    if (reason === "delete") rows.delete(actor.id);
    await runtime.onAgentEnded(paseo, actor, reason === "archive");
  }
  async function reopen(actor: Row) {
    actor.status = "idle";
    actor.openSeq = (actor.openSeq ?? 0) + 1;
    runtime.onAgentLifecycleOpened(paseo, actor.id, actor.labels, actor.metadata);
    await runtime.onAgentOpened(paseo, actor);
  }
  async function advance(ms: number) {
    assert.ok(config.timers, "Pass t.mock.timers to swarmHost before advancing time");
    config.timers.tick(ms);
    await runtime.flush();
    if (config.idleRuntimeCleanup) {
      // The fixture keeps the commander open and has only leaf workers.
      for (const actor of rows.values()) {
        if (actor !== root && actor.status === "idle" && !activeTurns.has(actor.id) &&
            Date.now() - (lastActivity.get(actor.id) ?? Date.now()) >= 60 * 60_000) await close(actor);
      }
    }
  }
  const pauses = () => Object.values(state().deliveryState ?? {}).flatMap(c => c.pausedReason ? [c.pausedReason] : []);
  const alerts = () => sent.filter(text => text.includes("这一轮失败了"));
  const observedAlerts = new Set<string>();
  async function checkAlert(actor: Row, outcome: "failed" | "canceled") {
    const claim = state().board.claims?.find(item => item.agentId === actor.id && isActiveSwarmClaim(item));
    assert.ok(claim, "Expected an active worker claim");
    const kind = outcome === "failed" ? "turn_failed" : "turn_canceled";
    const alert = state().parentAlerts?.findLast(item =>
      item.sourceAgentId === actor.id && item.kind === kind && item.claimId === claim.claimId);
    const read = success(await board({ action: "read" }));
    const reason = outcome === "failed" ? "turn_failed" : "user_canceled";
    const visible = "pausedMembers" in read && read.pausedMembers?.some(member =>
      member.agentId === actor.id && member.reason === reason && member.taskId === claim.taskId &&
      member.attempt === claim.taskAttempt);
    const delivered = alert && notifications.some(item => item.recipient === root.id && item.id === alert.messageId);
    assert.ok(visible || delivered, "Missing failure alert for " + actor.id);
    if (alert && visible) observedAlerts.add(alert.messageId);
  }
  async function verify() {
    assert.deepEqual(pauses(), [], "Unresolved pause");
    for (const alert of state().parentAlerts ?? []) {
      if (alert.kind !== "turn_failed" && alert.kind !== "turn_canceled") continue;
      assert.ok(observedAlerts.has(alert.messageId) ||
        notifications.some(item => item.recipient === root.id && item.id === alert.messageId),
        "Unaccounted alert for " + alert.taskId);
    }
    // Complete the review so that an outstanding review reminder is not mistaken for idle churn.
    success(await board({ action: "complete_run", operationId: "finish-run", expectedVersion: state().board.revision }));
    for (const actor of rows.values()) {
      if (actor.status === "running") actor.status = "idle";
    }
    await advance(10_000);
    const baseline = { writes, notifications: notifications.length };
    for (let minute = 0; minute < 30; minute++) await advance(60_000);
    assert.deepEqual({ writes, notifications: notifications.length }, baseline, "Idle host changed");
    const { saved } = await snapshot();
    checkBoard(saved, versions);
    assert.deepEqual(failures, []);
  }
  return {
    get runtime() { return runtime; }, paseo, settings, rows,
    timeline: ref(root.id).timeline, appendTimeline,
    plan, start, snapshot, state, agent, root, board, before, after, pause, complete, consumeWake, pauses,
    sent, alerts, creates, calls, notifications, reload, restart, close, reopen, advance, verify, checkAlert, opens,
    submit, enqueue, workspaces, addMember, seedClosedCursor, summary: () => runtime.getWorkspaceBoardSummary(paseo, root.id),
    flushScheduler: () => runtime["scheduler"](paseo, serverId).flush(),
    setConcurrency(count: number) { settings.swarmMode.targetConcurrency = count; },
    timeoutNext: (name: Endpoint) => timeouts.add(name),
    writes: () => writes, scans: () => scans, forced: () => forced,
  };
}
