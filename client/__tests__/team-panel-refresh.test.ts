import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import { createElement, useEffect, useRef, useState } from "react";
import {
  createRoleCapacityLookup,
  planWorkspaceAgentSync,
  projectSwarmCapacity,
  toWorkspaceTeamAgent,
} from "../../server/tools.ts";
import { resolvePresetMembers, summarizeResolvedMember } from "../../shared/catalog-defaults.ts";
import * as contractsModule from "../../shared/contracts.ts";
import type {
  MemberQueuesInput,
  ProviderCatalogEntry,
  SwarmChangesInput,
  SwarmEvent,
  SwarmPoolProjection,
  SwarmPoolWorkerSummary,
  SwarmUpdatesEvent,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmTaskSummary,
  WorkspaceTeamAgent,
  WorkspaceTeamStateInput,
  WorkspaceTeamStateOutput,
} from "../../shared/contracts.ts";
import type { AgentMessageQueueSummary } from "../../shared/message-queue.ts";
import * as settingsModule from "../../shared/settings.ts";
import * as swarmModeModule from "../../shared/swarm-mode.ts";
import { createPanelStateReader, PANEL_WHOLE_READ_DELAY_MS } from "../settings-layout-model.ts";
import type * as SwarmPanelSectionModule from "../swarm-panel-section.tsx";
import type * as TeamPanelModule from "../team-panel.tsx";
import { createUseTranslation, readTexts, setAppState } from "./helpers/app.ts";
import {
  act,
  collectNodesByPredicate,
  createRenderer,
  createTestTheme,
  press,
  settle,
  type VChild,
} from "./helpers/renderer.ts";

// ---------------------------------------------------------------------------
// How often the team panel asks the host for data, and how soon it shows a change.
// The panel runs with its real models against a host in memory, on a mocked clock.
// ---------------------------------------------------------------------------

const START_MS = Date.parse("2026-12-31T08:00:00.000Z");
/** How far the clock moves before the view shows what changed. */
const STEP_MS = 50;
const RPC_LATENCY_MS = 40;
const PUSH_LATENCY_MS = 20;

const WORKSPACE_ID = "ws-1";
const COMMANDER_ID = "cmd-1";
const RUN = { runId: "run-1", generation: 1 };
const PROVIDER = "codex";
const MODEL = "gpt-6.3-astra";
const OTHER_MODEL = "gpt-6.3-nova";

const STATE_RPC = contractsModule.getWorkspaceTeamStateRpc.name;
const QUEUES_RPC = contractsModule.getMemberQueuesRpc.name;
const BOARD_RPC = contractsModule.getSwarmBoardDetailRpc.name;
const CHANGES_RPC = contractsModule.getSwarmChangesRpc.name;
const CATALOG_RPC = contractsModule.getProviderCatalogRpc.name;

// ---------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------

type HostAgent = PluginAgentSnapshot;

const CATALOG: readonly ProviderCatalogEntry[] = [
  {
    provider: PROVIDER,
    label: "Codex",
    enabled: true,
    status: "ready",
    defaultModeId: null,
    modes: [],
    models: [MODEL, OTHER_MODEL].map((id) => ({
      id,
      label: id,
      isDefault: id === MODEL,
      thinkingOptions: [],
    })),
    controls: [],
  },
];

const PRESET = {
  ...settingsModule.DEFAULT_TEAM_SETTINGS.presets[0]!,
  members: settingsModule.DEFAULT_TEAM_SETTINGS.presets[0]!.members.map(
    (member) => ({
      ...member,
      provider: PROVIDER,
      model: MODEL,
      maxConcurrency: 4,
    }),
  ),
};

const EMPTY_QUEUE: AgentMessageQueueSummary = {
  queuedCount: 0,
  commanderQueuedCount: 0,
  humanQueuedCount: 0,
  dispatchingCount: 0,
  held: false,
  oldestWaitMs: null,
};

type NewEvent = Omit<SwarmEvent, "seq" | "revision" | "atMs">;

interface Subscriber {
  readonly onEvent: (event: SwarmUpdatesEvent) => void;
  readonly onStatus: (status: "live" | "closed" | "error") => void;
}

interface HostOptions {
  readonly taskCount?: number;
  /** A host before `team.member_queues`, which the panel can only ask for everything. */
  readonly isOld?: boolean;
  /** Whether the run has a pool of workers, instead of a member for each task. */
  readonly hasPool?: boolean;
  /** Whether `team.member_queues` tells who is about to wake up. */
  readonly hasWakeupList?: boolean;
  /** Whether the host says what the panel needs to count the free slots. */
  readonly hasLiveRefresh?: boolean;
  /** Slots of each role that the host keeps back for a reason of its own. */
  readonly keptBackSlots?: number;
  /** How long the host takes for the whole workspace state. */
  readonly stateLatencyMs?: number;
}

/** One workspace with a commander, its workers, and the board of one run. */
function createHost({
  taskCount = 0,
  isOld = false,
  hasPool = true,
  hasWakeupList = true,
  hasLiveRefresh = !isOld,
  keptBackSlots = 0,
  stateLatencyMs = RPC_LATENCY_MS,
}: HostOptions = {}) {
  const settings = {
    ...settingsModule.DEFAULT_TEAM_SETTINGS,
    presets: [PRESET],
    defaultPresetId: PRESET.id,
    swarmMode: swarmModeModule.buildSwarmModeTogglePatch(undefined, true, {
      nowMs: Date.now(),
      concurrencyMode: "target",
      targetConcurrency: 16,
    }),
  };
  const calls = new Map<string, number>();
  const failing = new Set<string>();
  const agents = new Map<string, HostAgent>();
  const queues = new Map<string, AgentMessageQueueSummary>();
  const waking = new Set<string>();
  const agentListeners = new Set<() => void>();
  const unlistedIds = new Set<string>();
  const subscribers = new Set<Subscriber>();
  const workers = new Map<string, SwarmPoolWorkerSummary>();
  const events: SwarmEvent[] = [];
  let isPushing = true;
  let tasks: readonly WorkspaceSwarmTaskSummary[] = Array.from(
    { length: taskCount },
    (_, index) => ({
      taskId: `task-${index + 1}`,
      parentTaskId: null,
      roleId: index % 2 === 0 ? "backend" : "frontend",
      title: `Task ${index + 1}`,
      status: "pending",
      ownerAgentId: null,
      ownerRoleId: null,
      dependsOn: [],
      isolation: "inherit",
      workspaceId: null,
      branchName: null,
      allowLeadSpawn: false,
      waitingOn: null,
      integrationStatus: "none",
      updatedAtMs: Date.now(),
      version: 1,
    }),
  );
  let revision = 1;

  const tellAgentListeners = () =>
    act(() => {
      for (const listener of agentListeners) listener();
    });

  function setAgent(id: string, patch: Partial<HostAgent>): void {
    agents.set(id, {
      ...agents.get(id)!,
      ...patch,
      id,
      updatedAt: new Date().toISOString(),
    } as HostAgent);
    tellAgentListeners();
  }

  function addAgent(id: string, patch: Partial<HostAgent> = {}): void {
    setAgent(id, {
      hostId: "host-1",
      workspaceId: WORKSPACE_ID,
      provider: PROVIDER,
      model: MODEL,
      title: id,
      status: "idle",
      currentModeId: null,
      thinkingOptionId: null,
      background: false,
      cwd: "/repo",
      labels: {},
      metadata: {},
      ...patch,
    } as Partial<HostAgent>);
  }

  function addWorker(id: string, roleId: string, parentId = COMMANDER_ID): void {
    workers.set(id, {
      workerId: `worker-${id}`,
      agentId: id,
      roleId,
      provider: PROVIDER,
      workspaceId: WORKSPACE_ID,
      state: "idle",
      currentClaimId: null,
      currentTaskId: null,
      completedCount: 0,
      lastActiveAtMs: Date.now(),
      idleSinceMs: Date.now(),
      retireRequested: false,
    });
    addAgent(id, {
      labels: {
        [settingsModule.PARENT_AGENT_ID_LABEL]: parentId,
        [settingsModule.LABEL_KEYS.role]: roleId,
        [settingsModule.LABEL_KEYS.preset]: PRESET.id,
      },
    });
  }

  function removeAgent(id: string): void {
    agents.delete(id);
    workers.delete(id);
    tellAgentListeners();
  }

  const listAgents = (): readonly HostAgent[] => [...agents.values()];
  const isBusy = ({ status }: { readonly status: string }) =>
    status === "running" || status === "initializing";
  const listRows = () =>
    listAgents().map((agent) =>
      toWorkspaceTeamAgent(
        agent as unknown as Parameters<typeof toWorkspaceTeamAgent>[0],
        WORKSPACE_ID,
      ),
    );
  const listChildren = () =>
    listRows().filter(
      (row) =>
        row.parentAgentId === COMMANDER_ID &&
        swarmModeModule.isCommanderSwarmPoolChild(row),
    );

  function readCapacity(): WorkspaceSwarmBoardSummary["authoritativeCapacity"] {
    const children = listChildren();
    const totalRunning = children.filter(isBusy).length;
    // The workers of a pool keep their slots.
    const totalPendingWakeup = hasPool ? 0 : waking.size;
    const byRole = Object.fromEntries(
      [...new Set(children.flatMap(({ roleId }) => roleId ?? []))].map((roleId) => {
        const running = children.filter(
          (row) => row.roleId === roleId && isBusy(row),
        ).length;
        return [
          roleId,
          {
            roleId,
            effectiveCap: 4,
            running,
            reserved: 0,
            available: Math.max(0, 4 - running),
          },
        ];
      }),
    );
    return {
      totalCap: 16,
      totalRunning,
      totalStandby: children.filter(({ status }) => status === "idle").length,
      totalReserved: 0,
      totalPendingWakeup,
      totalAvailableSlots: 16 - totalRunning - totalPendingWakeup,
      capacityKnown: true,
      overSubscribedBy: 0,
      byRole,
    };
  }

  function readBoard(): WorkspaceSwarmBoardSummary {
    const count = (status: string) =>
      tasks.filter((task) => task.status === status).length;
    return {
      ...RUN,
      status: "active",
      revision,
      eventSeq: events.length,
      evictedThroughSeq: 0,
      snapshotUpdatedAtMs: Date.now(),
      maxDepth: 1,
      authoritativeCapacity: readCapacity(),
      counts: {
        total: tasks.length,
        pending: count("pending"),
        claimed: count("claimed"),
        inProgress: count("in_progress"),
        blocked: count("blocked"),
        done: count("done"),
        failed: count("failed"),
        cancelled: 0,
      },
      tasks: [...tasks],
      recentMessages: [],
      watchdog: {
        evaluatedAtMs: Date.now(),
        warnings: [],
        warningCount: 0,
        errorCount: 0,
        nextDeadlineMs: null,
        bottleneckReason: "none",
        recommendedAction: "none",
      },
      contracts: [],
      fileClaims: [],
      agentTitles: listAgents().flatMap(({ id, title }) =>
        title ? [{ agentId: id, title }] : [],
      ),
      removedAgentTitleIds: [],
      agentTitlesAuthoritative: true,
    };
  }

  function readPool(): SwarmPoolProjection {
    return {
      poolProjectionVersion: 1,
      poolVersion: 1,
      desiredByRole: { backend: 4, frontend: 4 },
      workerSummaries: [...workers.values()],
      queueSummary: {
        ready: tasks.filter(({ status }) => status === "pending").length,
        waitingDependency: 0,
        waitingResource: 0,
        waitingRoleCapacity: 0,
        waitingApproval: 0,
        pendingProposals: 0,
      },
    };
  }

  function readUpdate(
    overrides: Partial<SwarmUpdatesEvent> = {},
  ): SwarmUpdatesEvent {
    const capacity = readCapacity();
    return {
      ...RUN,
      rootCommanderId: COMMANDER_ID,
      status: "active",
      revision,
      eventSeq: events.length,
      evictedThroughSeq: 0,
      reason: "board",
      warningCount: 0,
      errorCount: 0,
      totalAvailableSlots: capacity.totalAvailableSlots,
      totalReserved: 0,
      updatedAtMs: Date.now(),
      ...overrides,
    };
  }

  function push(event: SwarmUpdatesEvent): void {
    if (!isPushing) return;
    setTimeout(() => {
      for (const { onEvent } of subscribers) onEvent(event);
    }, PUSH_LATENCY_MS);
  }

  /** The Doorbell tells no more than that the slots changed. */
  function setWaking(id: string, isWaking: boolean): void {
    if (isWaking) waking.add(id);
    else waking.delete(id);
    push(readUpdate({ reason: "capacity", changedTaskIds: [], changedSections: ["capacity"] }));
  }

  /** The host greets each subscriber that it accepts. */
  function subscribe(subscriber: Subscriber): () => void {
    const timer = setTimeout(() => {
      if (isPushing) subscribers.add(subscriber);
      subscriber.onStatus(isPushing ? "live" : "error");
      if (isPushing) subscriber.onEvent(readUpdate({ reason: "sync" }));
    }, PUSH_LATENCY_MS);
    return () => {
      clearTimeout(timer);
      subscribers.delete(subscriber);
    };
  }

  /** Writes one change of the board and tells every subscriber, as the server does. */
  function commit(
    taskId: string,
    patch: Partial<WorkspaceSwarmTaskSummary>,
    newEvents: readonly NewEvent[],
  ): void {
    revision += 1;
    tasks = tasks.map((task) =>
      task.taskId === taskId
        ? {
            ...task,
            ...patch,
            version: task.version + 1,
            updatedAtMs: Date.now(),
          }
        : task,
    );
    for (const event of newEvents) {
      events.push({
        ...event,
        seq: events.length + 1,
        revision,
        atMs: Date.now(),
      } as SwarmEvent);
    }
    push(readUpdate({ changedTaskIds: [taskId], changedSections: ["tasks", "events"] }));
  }

  function setWorker(agentId: string, patch: Partial<SwarmPoolWorkerSummary>): void {
    workers.set(agentId, {
      ...workers.get(agentId)!,
      lastActiveAtMs: Date.now(),
      ...patch,
    });
  }

  function claim(agentId: string, taskId: string): void {
    const { roleId, workerId } = workers.get(agentId)!;
    const claimId = `claim-${taskId}`;
    setWorker(agentId, {
      state: "working",
      currentClaimId: claimId,
      currentTaskId: taskId,
      idleSinceMs: null,
    });
    commit(
      taskId,
      { status: "claimed", ownerAgentId: agentId, ownerRoleId: roleId },
      [
        { kind: "claimed", taskId, attempt: 1, ownerAgentId: agentId },
        { kind: "worker_changed", workerId },
      ],
    );
  }

  function start(taskId: string): void {
    commit(taskId, { status: "in_progress" }, [
      { kind: "status_changed", taskId, fromStatus: "claimed", toStatus: "in_progress" },
    ]);
  }

  function reportProgress(taskId: string): void {
    commit(taskId, {}, [{ kind: "task_updated", taskId }]);
  }

  function finish(agentId: string, taskId: string): void {
    const { completedCount, workerId } = workers.get(agentId)!;
    setWorker(agentId, {
      state: "idle",
      currentClaimId: null,
      currentTaskId: null,
      completedCount: completedCount + 1,
      idleSinceMs: Date.now(),
    });
    commit(taskId, { status: "done" }, [
      { kind: "status_changed", taskId, fromStatus: "in_progress", toStatus: "done" },
      { kind: "worker_changed", workerId },
    ]);
  }

  const readQueue = (agentId: string) => queues.get(agentId) ?? EMPTY_QUEUE;

  /** Without a pool, the row of a member also shows its task. */
  function readTicket({ agentId, parentAgentId }: WorkspaceTeamAgent) {
    const task = tasks.find(({ ownerAgentId }) => ownerAgentId === agentId);
    if (hasPool || !task) return {};
    const isHelper = parentAgentId !== COMMANDER_ID;
    return {
      swarmRootCommanderId: COMMANDER_ID,
      swarmDepth: isHelper ? 2 : 1,
      swarmRoleKind: isHelper ? ("helper" as const) : ("worker" as const),
      swarmRunId: RUN.runId,
      swarmTaskId: task.taskId,
      swarmWorktreeBranch: task.branchName,
      swarmPendingWakeup: waking.has(agentId),
      swarmWaitingOn: task.waitingOn,
    };
  }

  /** Only a commander has a board, slots, and waiting messages. */
  function readWorkspaceState({
    agentId,
  }: WorkspaceTeamStateInput): WorkspaceTeamStateOutput {
    const isOnlyCommander =
      listRows().filter(({ isCommander }) => isCommander).length === 1;
    const isLead = agentId ? agentId === COMMANDER_ID : isOnlyCommander;
    const swarmMode = swarmModeModule.resolveSwarmModeState(settings.swarmMode);
    const { resolved } = resolvePresetMembers(PRESET, CATALOG, PROVIDER, swarmMode, {
      catalogFresh: true,
    });
    const totalCap = swarmModeModule.resolveSwarmTotalConcurrencyCap(
      swarmMode,
      resolved,
    );
    const board = isLead && taskCount > 0 ? readBoard() : null;
    const authoritative = board?.authoritativeCapacity;
    const readSlots = createRoleCapacityLookup(
      listChildren(),
      totalCap,
      authoritative,
    );
    const capacity = authoritative
      ? projectSwarmCapacity(authoritative)
      : isLead
        ? swarmModeModule.computeSwarmCapacitySummary(listChildren(), totalCap)
        : undefined;
    return {
      workspaceId: WORKSPACE_ID,
      dashboardVersion: 1,
      poolProjectionVersion: 1,
      cwd: "/repo",
      homeDir: "/home/me",
      catalogFresh: true,
      catalogVersion: "1",
      effectiveEnabled: true,
      decisionSource: "global-default",
      excludedByDirectory: null,
      activePresetId: PRESET.id,
      activePreset: PRESET,
      ...(agentId ? {} : { activeCommanderId: isLead ? COMMANDER_ID : null }),
      sessionMemberOverrides: {},
      swarmMode: swarmModeModule.toSwarmModeSummary(swarmMode),
      swarmDispatchStyle: swarmMode.dispatchStyle,
      swarmEnforceDispatch: true,
      ...(board ? { swarmBoard: board } : {}),
      ...(capacity ? { swarmCapacity: capacity } : {}),
      ...(hasLiveRefresh
        ? { liveRefresh: { totalCap, undispatchableMemberIds: [] } }
        : {}),
      resolvedMembers: resolved.map((member) => {
        const summary = summarizeResolvedMember(member, false, swarmMode);
        if (!isLead) return summary;
        const { availableSlots, ...counts } = readSlots(summary);
        return {
          ...summary,
          ...counts,
          availableSlots: Math.max(0, availableSlots - keptBackSlots),
        };
      }),
      agents: listRows().map((row) => {
        const agent = agents.get(row.agentId)!;
        const plan = planWorkspaceAgentSync(
          agent as unknown as Parameters<typeof planWorkspaceAgentSync>[0],
          row,
          COMMANDER_ID,
          resolved,
          PRESET.id,
          CATALOG,
        );
        return {
          ...row,
          ...(board ? readTicket(row) : {}),
          ...(isLead && row.parentAgentId === COMMANDER_ID && isBusy(row)
            ? { messageQueue: readQueue(row.agentId) }
            : {}),
          ...(plan
            ? {
                syncStatus: plan.syncStatus,
                syncReason: plan.syncReason,
                targetProviderModel: plan.targetProviderModel,
              }
            : {}),
        };
      }),
    };
  }

  function readChanges({ afterSeq, limit = 40, poolProjectionVersion }: SwarmChangesInput) {
    const page = events.filter(({ seq }) => seq > afterSeq).slice(0, limit);
    const nextAfterSeq = page.at(-1)?.seq ?? afterSeq;
    const changedIds = new Set(page.map(({ taskId }) => taskId));
    const board = readBoard();
    return {
      ok: true,
      ...RUN,
      revision,
      eventSeq: events.length,
      evictedThroughSeq: 0,
      events: page,
      nextAfterSeq,
      hasMore: nextAfterSeq < events.length,
      needsResync: false,
      changedSections: ["tasks", "events"],
      tasks: tasks.filter(
        ({ taskId, status }) =>
          changedIds.has(taskId) ||
          (hasPool && poolProjectionVersion && status === "pending"),
      ),
      counts: board.counts,
      contracts: board.contracts,
      fileClaims: board.fileClaims,
      recentMessages: board.recentMessages,
      authoritativeCapacity: board.authoritativeCapacity,
      watchdog: board.watchdog,
      agentTitles: board.agentTitles,
      removedAgentTitleIds: [],
      agentTitlesAuthoritative: true,
      ...(hasPool && poolProjectionVersion ? readPool() : {}),
    };
  }

  const answers: Readonly<Record<string, (input: never) => unknown>> = {
    [STATE_RPC]: (input: WorkspaceTeamStateInput) =>
      contractsModule.workspaceTeamStateOutputSchema.parse(readWorkspaceState(input)),
    [BOARD_RPC]: () =>
      contractsModule.swarmBoardDetailOutputSchema.parse({
        found: true,
        ok: true,
        board: { ...readBoard(), ...(hasPool ? readPool() : {}) },
      }),
    [CATALOG_RPC]: () => ({
      homeDir: "/home/me",
      fetchedAt: new Date().toISOString(),
      providers: CATALOG,
      catalogFresh: true,
      catalogVersion: "1",
    }),
    ...(isOld
      ? {}
      : {
          [CHANGES_RPC]: (input: SwarmChangesInput) =>
            contractsModule.swarmChangesOutputSchema.parse(readChanges(input)),
          [QUEUES_RPC]: ({ commanderId }: MemberQueuesInput) =>
            contractsModule.memberQueuesOutputSchema.parse({
              ok: commanderId === COMMANDER_ID,
              members: listChildren().map((row) => ({
                agentId: row.agentId,
                updatedAt: row.updatedAt,
                ...(isBusy(row) ? { messageQueue: readQueue(row.agentId) } : {}),
              })),
              ...(hasWakeupList ? { pendingWakeupAgentIds: [...waking] } : {}),
            }),
        }),
  };

  // The panel depends on the request function, so it must stay the same one.
  const requests = new Map<string, (input: never) => Promise<unknown>>();
  function useRpc({ name }: { readonly name: string }) {
    const known = requests.get(name);
    if (known) return known;
    const request = async (input: never) => {
      calls.set(name, (calls.get(name) ?? 0) + 1);
      const latencyMs = name === STATE_RPC ? stateLatencyMs : RPC_LATENCY_MS;
      await new Promise((resolve) => setTimeout(resolve, latencyMs));
      const answer = answers[name];
      if (!answer) throw new Error(`Unknown RPC: ${name}`);
      if (failing.has(name)) throw new Error("The host does not answer");
      return structuredClone(answer(input));
    };
    requests.set(name, request);
    return request;
  }

  addAgent(COMMANDER_ID, { title: "Commander", status: "running" });

  return {
    settings,
    addAgent,
    addWorker,
    setAgent,
    removeAgent,
    listAgents,
    queues,
    waking,
    setWaking,
    /** The names of the requests that fail from now on. */
    failing,
    claim,
    start,
    reportProgress,
    finish,
    useRpc,
    subscribe,
    countCalls: (name: string) => calls.get(name) ?? 0,
    /** The host greets a panel again whose connection was lost for a while. */
    greetAgain: () => push(readUpdate({ reason: "sync" })),
    /** Ends all subscriptions, and accepts no new one. */
    stopPushing(): void {
      isPushing = false;
      act(() => {
        for (const { onStatus } of subscribers) onStatus("closed");
      });
      subscribers.clear();
    },
    /** The sessions that the app knows about. */
    listKnownAgents: () => listAgents().filter(({ id }) => !unlistedIds.has(id)),
    hideFromApp(id: string): void {
      unlistedIds.add(id);
      tellAgentListeners();
    },
    onAgentsChanged(listener: () => void) {
      agentListeners.add(listener);
      return () => void agentListeners.delete(listener);
    },
  };
}

type Host = ReturnType<typeof createHost>;

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

/** `useAgents` of the SDK. The answer stays the same object until it changes. */
function createUseAgents(host: Host) {
  interface AgentQuery {
    readonly where: (agent: HostAgent) => boolean;
    readonly groupBy?: (agent: HostAgent) => string;
  }
  return ({ where, groupBy }: AgentQuery): readonly unknown[] => {
    const [, setVersion] = useState(0);
    useEffect(
      () => host.onAgentsChanged(() => setVersion((version) => version + 1)),
      [],
    );
    const last = useRef<{ signature: string; answer: readonly unknown[] }>({
      signature: "",
      answer: [],
    });
    const matches = host.listKnownAgents().filter(where);
    const groups = new Map<string, Array<{ readonly id: string }>>();
    for (const agent of matches) {
      const key = groupBy ? groupBy(agent) : "";
      groups.set(key, [...(groups.get(key) ?? []), { id: agent.id }]);
    }
    const answer = groupBy
      ? [...groups].map(([key, items]) => ({ key, title: null, color: null, items }))
      : matches.map(({ id }) => ({ id }));
    const signature = JSON.stringify(answer);
    if (last.current.signature !== signature) last.current = { signature, answer };
    return last.current.answer;
  };
}

/** `useAgent` of the SDK. */
function createUseAgent(host: Host) {
  return (id: string, select: (agent: HostAgent) => unknown): unknown => {
    const [, setVersion] = useState(0);
    useEffect(
      () => host.onAgentsChanged(() => setVersion((version) => version + 1)),
      [],
    );
    const agent = host.listKnownAgents().find((item) => item.id === id);
    return agent && select(agent);
  };
}

/** `useSubscription` of the SDK, for the changes of a board. */
function createUseSubscription(host: Host) {
  return (
    _contract: unknown,
    _input: unknown,
    onEvent: (event: SwarmUpdatesEvent) => void,
  ) => {
    const [status, setStatus] = useState("connecting");
    const onEventRef = useRef(onEvent);
    onEventRef.current = onEvent;
    useEffect(
      () =>
        host.subscribe({
          onEvent: (event) => onEventRef.current(event),
          onStatus: setStatus,
        }),
      [],
    );
    return { status };
  };
}

const POOL_FIELDS = [
  "poolProjectionVersion",
  "poolVersion",
  "desiredByRole",
  "workerSummaries",
  "queueSummary",
] as const;

/**
 * All that a view shows, in a form that can be compared. Leaves out when a board was read
 * and when a busy session was updated, as neither is shown, and the worker pool of a board,
 * which the card gets on its own.
 */
function describeView(node: VChild): unknown {
  if (!node || typeof node !== "object") return node;
  const { type, props, children } = node;
  const { agents, board, boardVersionToken: _token, ...shown } = props;
  const rows = (agents as readonly WorkspaceTeamAgent[] | undefined)?.map((row) =>
    row.status === "running" ? { ...row, updatedAt: null } : row,
  );
  const facts = board ? { ...(board as WorkspaceSwarmBoardSummary) } : null;
  if (facts) {
    delete facts.snapshotUpdatedAtMs;
    for (const field of POOL_FIELDS) delete facts[field];
    facts.watchdog = { ...facts.watchdog, evaluatedAtMs: 0 };
  }
  return JSON.parse(
    JSON.stringify({
      type,
      props: { ...shown, agents: rows, board: facts },
      children: children.map(describeView),
    }),
  );
}

/** Holds all that the card of the board gets. The card itself shows only a part of it. */
const BOARD_CARD = "BoardCard";

interface PanelOptions {
  /** Opens the panel of this session instead of the one of the workspace. */
  readonly agentId?: string;
}

/** Mounts the team panel and lets the clock run from there. */
async function openPanel(
  t: TestContext,
  host: Host,
  { agentId }: PanelOptions = {},
) {
  const renderer = createRenderer();
  const workspace = { id: WORKSPACE_ID, title: "Repo", directory: "/repo" };
  const layoutState = {
    focusedTabId: "team",
    explorer: { visible: true },
    panes: [{ id: "main", kind: "main", activeTabId: "team" }],
    tabs: [{ id: "team", paneId: "main" }],
  };
  const settingsStore = {
    values: host.settings,
    revision: "1",
    status: "ready",
    loaded: true,
  };
  Object.assign(renderer.sdk, {
    useAgent: createUseAgent(host),
    useAgents: createUseAgents(host),
    useRpc: host.useRpc,
    useSubscription: createUseSubscription(host),
    useTranslation: createUseTranslation("en"),
    useWorkspace: (_id: string, select: (value: unknown) => unknown) =>
      select(workspace),
    useWorkspaceLayout: (
      _id: string,
      select = (value: unknown): unknown => value,
    ) => select(layoutState),
  });
  const card = renderer.load<typeof SwarmPanelSectionModule>(
    "swarm-panel-section.tsx",
  );
  const SwarmPanelSection = (
    cardProps: SwarmPanelSectionModule.SwarmPanelSectionProps,
  ) =>
    createElement(
      BOARD_CARD,
      cardProps,
      createElement(card.SwarmPanelSection, cardProps),
    );
  Object.assign(renderer.modules, {
    "./settings-store.ts": { useTeamSettingsStore: () => settingsStore },
    "./swarm-panel-section.tsx": { ...card, SwarmPanelSection },
  });
  const { TeamAgentPanel, TeamWorkspacePanel } =
    renderer.load<typeof TeamPanelModule>("team-panel.tsx");
  const props = {
    workspaceId: WORKSPACE_ID,
    revision: 0,
    params: { agentId },
    tab: { id: "team" },
    host: { id: "host-1" },
    layout: { compact: false },
    navigation: {},
    theme: createTestTheme(),
  };
  const Panel = (agentId ? TeamAgentPanel : TeamWorkspacePanel) as unknown as (
    panelProps: typeof props,
  ) => unknown;

  const view = renderer.mount(Panel, props);
  await settle();

  /** Lets the clock run, and the view keep up with it. */
  async function advance(durationMs: number): Promise<void> {
    for (let passed = 0; passed < durationMs; passed += STEP_MS) {
      await settle(() => t.mock.timers.tick(STEP_MS));
    }
  }

  return {
    advance,
    setAppState: (next: "active" | "background") => setAppState(renderer, next),
    describe: () => describeView(view.tree),
    /** The texts on the card of one session. */
    readCard(id: string): readonly string[] {
      return collectNodesByPredicate(
        view.tree,
        ({ props: { key } }) => key === id,
      ).flatMap(readTexts);
    },
    async openRoster(): Promise<void> {
      const [toggle] = collectNodesByPredicate(view.tree, (node) =>
        readTexts(node).some((text) => text.startsWith("Team Roster")),
      ).filter(({ props }) => props.accessibilityState);
      assert.ok(toggle);
      press(toggle);
      await settle();
    },
    /** The sessions in the order of their cards. */
    readCardOrder(): readonly string[] {
      const ids = new Set(host.listAgents().map(({ id }) => id));
      return collectNodesByPredicate(view.tree, ({ props: { key } }) =>
        ids.has(key as string),
      ).map(({ props: { key } }) => key as string);
    },
    /** The board that the panel shows in its card. */
    readBoard: () =>
      collectNodesByPredicate(view.tree, ({ type }) => type === BOARD_CARD)[0]?.props as
        | {
            readonly board: WorkspaceSwarmBoardSummary | null;
            readonly pool: SwarmPoolProjection | null;
          }
        | undefined,
    /** Lets the clock run until the panel shows something, and tells how long it took. */
    async waitFor(isShown: () => boolean, limitMs: number): Promise<number> {
      for (let passed = 0; passed <= limitMs; passed += STEP_MS) {
        if (isShown()) return passed;
        await advance(STEP_MS);
      }
      assert.fail(`The panel does not show it within ${limitMs} ms`);
    },
  };
}

function startClock(t: TestContext): void {
  t.mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: START_MS,
  });
}

// ---------------------------------------------------------------------------
// How often the panel asks
// ---------------------------------------------------------------------------

const WORKER_COUNT = 8;
const TASKS_PER_WORKER = 3;

/**
 * Eight workers finish three tasks each. A task takes four minutes: its session is woken
 * up, starts, claims it, starts on it, reports progress once, finishes, and rests.
 */
function planTeamwork(host: Host) {
  const steps: Array<{ readonly atMs: number; readonly run: () => void }> = [];
  for (let worker = 0; worker < WORKER_COUNT; worker += 1) {
    const agentId = `agent-${worker + 1}`;
    host.addWorker(agentId, worker % 2 === 0 ? "backend" : "frontend");
    for (let turn = 0; turn < TASKS_PER_WORKER; turn += 1) {
      const taskId = `task-${turn * WORKER_COUNT + worker + 1}`;
      const startMs = 5_000 + worker * 3_000 + turn * 260_000;
      steps.push(
        { atMs: startMs - 2_000, run: () => host.setWaking(agentId, true) },
        { atMs: startMs, run: () => host.setAgent(agentId, { status: "running" }) },
        { atMs: startMs + 500, run: () => host.setWaking(agentId, false) },
        { atMs: startMs + 1_000, run: () => host.claim(agentId, taskId) },
        { atMs: startMs + 3_000, run: () => host.start(taskId) },
        { atMs: startMs + 120_000, run: () => host.reportProgress(taskId) },
        { atMs: startMs + 240_000, run: () => host.finish(agentId, taskId) },
        {
          atMs: startMs + 243_000,
          run: () => host.setAgent(agentId, { status: "idle" }),
        },
      );
    }
  }
  return steps.sort((left, right) => left.atMs - right.atMs);
}

/** When nothing has changed for a while, so that the view no longer depends on timing. */
const CHECKPOINTS_MS = [60_000, 200_000, 340_000, 460_000, 600_000, 720_000];

async function runTeamwork(t: TestContext, options?: HostOptions) {
  startClock(t);
  const host = createHost({
    taskCount: WORKER_COUNT * TASKS_PER_WORKER,
    ...options,
  });
  const steps = planTeamwork(host);
  const panel = await openPanel(t, host);
  const views: unknown[] = [];
  const checks = CHECKPOINTS_MS.map((atMs) => ({
    atMs,
    run: () => void views.push(panel.describe()),
  }));
  for (const step of [...steps, ...checks].sort((a, b) => a.atMs - b.atMs)) {
    await panel.advance(START_MS + step.atMs - Date.now());
    step.run();
  }
  await panel.advance(15_000);
  views.push(panel.describe());
  const names = [STATE_RPC, BOARD_RPC, CHANGES_RPC, QUEUES_RPC, CATALOG_RPC];
  t.diagnostic(names.map((name) => `${name}: ${host.countCalls(name)}`).join(", "));
  return { countCalls: host.countCalls, views };
}

type Teamwork = Awaited<ReturnType<typeof runTeamwork>>;

describe("team panel requests while 8 workers finish 3 tasks each", () => {
  let before: Teamwork;
  let after: Teamwork;

  it("asks an old host for everything, as it always did", async (t) => {
    before = await runTeamwork(t, { isOld: true });
    assert.equal(before.countCalls(QUEUES_RPC), 0);
    assert.equal(before.countCalls(CHANGES_RPC), 0);
  });

  it("asks a new host for the whole state at least 80% less often", async (t) => {
    after = await runTeamwork(t);
    for (const name of [STATE_RPC, BOARD_RPC]) {
      assert.ok(
        after.countCalls(name) <= before.countCalls(name) * 0.2,
        `${name}: ${before.countCalls(name)} before, ${after.countCalls(name)} after`,
      );
    }
  });

  it("shows the same either way", () => {
    assert.equal(after.views.length, CHECKPOINTS_MS.length + 1);
    after.views.forEach((view, index) => {
      assert.deepEqual(view, before.views[index], `Checkpoint ${index + 1}`);
    });
  });
});

// ---------------------------------------------------------------------------
// How soon the panel shows a change
// ---------------------------------------------------------------------------

const TWO_MESSAGES: AgentMessageQueueSummary = {
  ...EMPTY_QUEUE,
  queuedCount: 2,
  commanderQueuedCount: 2,
};

/**
 * Two members, the first one at work, with the panel open and up to date. Without a pool,
 * both have a task, and the first one has a helper.
 */
async function openTeam(
  t: TestContext,
  { agentId, ...options }: HostOptions & PanelOptions = {},
) {
  startClock(t);
  const host = createHost({ taskCount: 4, ...options });
  host.addWorker("agent-1", "backend");
  host.addWorker("agent-2", "frontend");
  host.setAgent("agent-1", { status: "running" });
  if (options.hasPool === false) {
    host.addWorker("helper-1", "backend", "agent-1");
    host.claim("agent-1", "task-1");
    host.claim("agent-2", "task-2");
    host.claim("helper-1", "task-3");
  }
  const panel = await openPanel(t, host, { agentId });
  await panel.advance(1_000 + (options.stateLatencyMs ?? 0));
  const readTask = (taskId: string) =>
    panel.readBoard()?.board?.tasks.find((task) => task.taskId === taskId);
  /** The sessions with the badge in the tree of the board's card. */
  const readWaking = () =>
    host
      .listAgents()
      .map(({ id }) => id)
      .filter((id) => panel.readCard(`swarm-tree-tree-${id}`).includes("Pending wakeup"));
  return {
    host,
    panel,
    readTask,
    readWaking,
    waitForCard: (id: string, text: string, limitMs = 1_000) =>
      panel.waitFor(() => panel.readCard(id).includes(text), limitMs),
  };
}

for (const isOld of [false, true]) {
  describe(`team panel with ${isOld ? "an old" : "a new"} host`, () => {
    it("shows the status, title and model of a session within a second", async (t) => {
      const { host, waitForCard } = await openTeam(t, { isOld });
      host.setAgent("agent-2", { status: "running" });
      await waitForCard("agent-2", "Running");
      host.setAgent("agent-2", { title: "Fix the login" });
      await waitForCard("agent-2", "Fix the login");
      host.setAgent("agent-2", { model: OTHER_MODEL });
      await waitForCard("agent-2", `${PROVIDER}/${OTHER_MODEL}`);
      await waitForCard("agent-2", "Update available");
      host.setAgent("agent-2", { status: "idle" });
      await waitForCard("agent-2", "Idle");
    });

    it("shows who joins, changes role or leaves within a second", async (t) => {
      const { host, panel, waitForCard } = await openTeam(t, { isOld });
      host.addWorker("agent-3", "frontend");
      await waitForCard("agent-3", "frontend");
      const { labels } = host.listAgents().find(({ id }) => id === "agent-3")!;
      host.setAgent("agent-3", {
        labels: { ...labels, [settingsModule.LABEL_KEYS.role]: "backend" },
      });
      await waitForCard("agent-3", "backend");
      host.removeAgent("agent-3");
      await panel.waitFor(() => panel.readCard("agent-3").length === 0, 1_000);
    });

    it("moves a session that starts to work to the front within a second", async (t) => {
      const { host, panel } = await openTeam(t, { isOld });
      host.setAgent(COMMANDER_ID, { status: "idle" });
      await panel.advance(1_000);
      host.addAgent("cmd-2");
      await panel.waitFor(() => panel.readCardOrder()[0] === "cmd-2", 1_000);
      host.setAgent(COMMANDER_ID, { status: "running" });
      await panel.waitFor(() => panel.readCardOrder()[0] === COMMANDER_ID, 1_000);
      host.setAgent(COMMANDER_ID, { status: "idle" });
      await panel.advance(1_000);
      host.setAgent("cmd-2", { status: "running" });
      await panel.waitFor(() => panel.readCardOrder()[0] === "cmd-2", 1_000);
      host.setAgent("agent-2", { status: "running", title: "Fix the login" });
      await panel.waitFor(
        () => panel.readCard("agent-2").includes("Fix the login"),
        1_000,
      );
    });

    it("shows a change of the board within a second", async (t) => {
      const { host, panel, readTask } = await openTeam(t, { isOld });
      host.claim("agent-1", "task-1");
      await panel.waitFor(() => readTask("task-1")?.status === "claimed", 1_000);
      await panel.waitFor(
        () => panel.readBoard()?.pool?.workerSummaries[0]?.state === "working",
        1_000,
      );
    });

    it("shows who is about to wake up within a second", async (t) => {
      const { host, panel, readWaking } = await openTeam(t, { isOld, hasPool: false });
      const wholeReads = host.countCalls(STATE_RPC);
      assert.deepEqual(readWaking(), []);
      for (const id of ["agent-2", "helper-1"]) {
        host.setWaking(id, true);
        await panel.waitFor(() => readWaking().join() === id, 1_000);
        host.setWaking(id, false);
        await panel.waitFor(() => readWaking().length === 0, 1_000);
      }
      if (!isOld) assert.equal(host.countCalls(STATE_RPC), wholeReads);
    });

    it("keeps the board current while the host cannot report changes", async (t) => {
      const { host, panel, readTask } = await openTeam(t, { isOld });
      host.stopPushing();
      await panel.advance(1_000);
      host.claim("agent-1", "task-1");
      await panel.waitFor(() => readTask("task-1")?.status === "claimed", 10_500);
    });

    it("counts waiting messages only while the app is in front", async (t) => {
      const { host, panel, waitForCard } = await openTeam(t, { isOld });
      const countReads = () => host.countCalls(isOld ? STATE_RPC : QUEUES_RPC);
      host.queues.set("agent-1", TWO_MESSAGES);
      await waitForCard("agent-1", "Queued 2 · Cmd 2", 10_500);

      const readsBefore = countReads();
      const boardReadsBefore = host.countCalls(CHANGES_RPC);
      panel.setAppState("background");
      host.queues.set("agent-1", EMPTY_QUEUE);
      await panel.advance(60_000);
      assert.equal(countReads(), readsBefore, "asked in the background");

      panel.setAppState("active");
      await panel.waitFor(
        () => !panel.readCard("agent-1").includes("Queued 2 · Cmd 2"),
        200,
      );
      assert.equal(countReads(), readsBefore + 1, "asked more than once on return");
      await panel.advance(10_500);
      assert.equal(countReads(), readsBefore + 2, "went on every 10 seconds");
      if (isOld) return;
      // The host tells when the board changes, so only the return itself reads it.
      assert.equal(host.countCalls(CHANGES_RPC), boardReadsBefore + 1);
    });
  });
}

describe("what the team panel asks a new host for", () => {
  it("reads the whole state only when the team changes", async (t) => {
    const { host, panel } = await openTeam(t);
    const wholeReads = host.countCalls(STATE_RPC);
    host.setAgent("agent-2", { status: "running", title: "Fix the login" });
    host.claim("agent-2", "task-2");
    host.queues.set("agent-2", TWO_MESSAGES);
    await panel.advance(20_000);
    host.setAgent("agent-2", { status: "idle" });
    await panel.advance(1_000);
    assert.equal(host.countCalls(STATE_RPC), wholeReads);

    host.addWorker("agent-3", "frontend");
    await panel.advance(1_000);
    assert.equal(host.countCalls(STATE_RPC), wholeReads + 1);
  });

  it("does not read it again for what happens during a slow answer", async (t) => {
    const { host, panel, readTask } = await openTeam(t, { stateLatencyMs: 2_000 });
    const wholeReads = host.countCalls(STATE_RPC);
    host.addWorker("agent-3", "backend");
    await panel.advance(500);
    host.claim("agent-1", "task-1");
    await panel.advance(500);
    host.setAgent("agent-2", { status: "running" });
    await panel.advance(500);
    host.claim("agent-2", "task-2");
    await panel.advance(500);
    host.start("task-1");
    await panel.advance(2_000);
    assert.equal(host.countCalls(STATE_RPC), wholeReads + 1);
    assert.equal(readTask("task-1")?.status, "in_progress");
    assert.equal(readTask("task-2")?.status, "claimed");
  });

  it("asks who is about to wake up after a lost connection", async (t) => {
    const { host, panel, readWaking } = await openTeam(t, { hasPool: false });
    const wholeReads = host.countCalls(STATE_RPC);
    host.waking.add("agent-2");
    host.greetAgain();
    await panel.waitFor(() => readWaking().join() === "agent-2", 1_000);
    assert.equal(host.countCalls(STATE_RPC), wholeReads);
  });

  it("does not ask who is about to wake up when the workers form a pool", async (t) => {
    const { host, panel } = await openTeam(t);
    const queueReads = host.countCalls(QUEUES_RPC);
    host.setWaking("agent-2", true);
    await panel.advance(1_000);
    assert.equal(host.countCalls(QUEUES_RPC), queueReads);
  });

  it("leaves it to the next whole read when the host does not tell who wakes up", async (t) => {
    const { host, panel, readWaking } = await openTeam(t, {
      hasPool: false,
      hasWakeupList: false,
    });
    const wholeReads = host.countCalls(STATE_RPC);
    for (const isWaking of [true, false]) {
      const before = readWaking();
      host.setWaking("agent-2", isWaking);
      await panel.advance(1_000);
      assert.deepEqual(readWaking(), before);
      await panel.waitFor(() => readWaking().length === Number(isWaking), 125_000);
    }
    assert.equal(host.countCalls(STATE_RPC), wholeReads + 2);
  });

  it("reads it when another request fails", async (t) => {
    const { host, panel, readTask, waitForCard } = await openTeam(t);
    host.failing.add(CHANGES_RPC);
    host.claim("agent-1", "task-1");
    await panel.waitFor(() => readTask("task-1")?.status === "claimed", 1_000);
    host.failing.clear();
    host.failing.add(QUEUES_RPC);
    host.queues.set("agent-1", TWO_MESSAGES);
    await waitForCard("agent-1", "Queued 2 · Cmd 2", 10_500);
  });

  it("reads it after each change while the app does not know a session", async (t) => {
    const { host, panel, waitForCard } = await openTeam(t);
    host.hideFromApp("agent-2");
    await panel.advance(1_000);
    const wholeReads = host.countCalls(STATE_RPC);
    host.setAgent("agent-1", { title: "Fix the login" });
    await waitForCard("agent-1", "Fix the login");
    assert.equal(host.countCalls(STATE_RPC), wholeReads + 1);
  });

  it("reads it every time from a host that leaves out `liveRefresh`", async (t) => {
    const { host, panel, readTask, waitForCard } = await openTeam(t, {
      hasLiveRefresh: false,
    });
    let wholeReads = host.countCalls(STATE_RPC);
    host.setAgent("agent-2", { status: "running" });
    await waitForCard("agent-2", "Running");
    assert.equal(host.countCalls(STATE_RPC), (wholeReads += 1));
    host.claim("agent-1", "task-1");
    await panel.waitFor(() => readTask("task-1")?.status === "claimed", 1_000);
    assert.equal(host.countCalls(STATE_RPC), (wholeReads += 1));
    host.queues.set("agent-1", TWO_MESSAGES);
    await waitForCard("agent-1", "Queued 2 · Cmd 2", 10_500);
    assert.equal(host.countCalls(STATE_RPC), (wholeReads += 1));
    assert.equal(host.countCalls(CHANGES_RPC), 0);
    assert.equal(host.countCalls(QUEUES_RPC), 0);
  });

  it("goes back to the slots that the host counts with the next whole read", async (t) => {
    // The panel cannot know of the slots that the host keeps back.
    const { host, panel } = await openTeam(t, { taskCount: 0, keptBackSlots: 2 });
    await panel.openRoster();
    const readSlots = () =>
      ["backend", "frontend"].map((roleId) => {
        const { id } = PRESET.members.find((member) => member.roleId === roleId)!;
        return panel.readCard(id).find((text) => text.startsWith("Running "));
      });
    assert.deepEqual(readSlots(), [
      "Running 1/16 · 13 free · Standby 0",
      "Running 0/16 · 13 free · Standby 1",
    ]);

    const wholeReads = host.countCalls(STATE_RPC);
    host.setAgent("agent-2", { status: "running" });
    await panel.advance(1_000);
    const own = "Running 1/16 · 14 free · Standby 0";
    assert.deepEqual(readSlots(), [own, own]);

    const counted = "Running 1/16 · 12 free · Standby 0";
    await panel.waitFor(() => readSlots()[0] === counted, 125_000);
    assert.equal(host.countCalls(STATE_RPC), wholeReads + 1);
    await panel.advance(10 * 60_000);
    assert.deepEqual(readSlots(), [counted, counted]);
  });

  it("reads it once more after a change, for what only the host knows", async (t) => {
    const { host, panel } = await openTeam(t);
    host.setAgent("agent-1", { status: "idle" });
    await panel.advance(1_000);
    const wholeReads = host.countCalls(STATE_RPC);
    await panel.advance(10 * 60_000);
    assert.equal(host.countCalls(STATE_RPC), wholeReads + 1);
  });

  for (const agentId of [COMMANDER_ID, "agent-1"]) {
    it(`shows the same in the panel of session ${agentId}`, async (t) => {
      const views: unknown[] = [];
      for (const isOld of [true, false]) {
        await t.test(isOld ? "old host" : "new host", async (subtest) => {
          const { host, panel } = await openTeam(subtest, { agentId, isOld });
          const wholeReads = host.countCalls(STATE_RPC);
          host.setAgent("agent-2", { status: "running", title: "Fix the login" });
          host.claim("agent-2", "task-2");
          host.queues.set("agent-2", TWO_MESSAGES);
          host.setAgent("agent-1", { status: "idle" });
          await panel.advance(15_000);
          views.push(panel.describe());
          if (!isOld) assert.equal(host.countCalls(STATE_RPC), wholeReads);
        });
      }
      assert.equal(views.length, 2);
      assert.deepEqual(views[1], views[0]);
    });
  }
});

describe("createPanelStateReader", () => {
  it("plans no whole read for a panel that closed", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let answer = (_state: string): void => {};
    const onWholeReadDue = t.mock.fn();
    const reader = createPanelStateReader<string>({
      canReadParts: () => true,
      readParts: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
      onWholeReadDue,
    });
    const read = () => reader.read(async () => "whole");
    assert.equal(await read(), "whole");

    for (const isClosedFirst of [false, true]) {
      const lastRead = read();
      if (isClosedFirst) reader.dispose();
      answer("parts");
      assert.equal(await lastRead, "parts");
      if (!isClosedFirst) reader.dispose();
      t.mock.timers.tick(PANEL_WHOLE_READ_DELAY_MS);
      assert.equal(onWholeReadDue.mock.callCount(), 0);
    }

    // React's strict mode goes on with the same reader after a cleanup.
    const nextRead = read();
    answer("parts");
    await nextRead;
    t.mock.timers.tick(PANEL_WHOLE_READ_DELAY_MS);
    assert.equal(onWholeReadDue.mock.callCount(), 1);
  });
});
