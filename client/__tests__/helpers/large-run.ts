// A run as large as a run can be, on a host in memory. The host answers like the real one: it
// builds every answer anew, and with each change it sends everything around the change again.
import type {
  SwarmBoardDetailOutput,
  SwarmChangesInput,
  SwarmChangesOutput,
  SwarmDashboardProjectionV1,
  SwarmDirectoryUpdatesEvent,
  SwarmEventsInput,
  SwarmEventsOutput,
  SwarmPoolProjection,
  SwarmUpdatesEvent,
  WorkspaceSwarmBoardSummary,
} from "../../../shared/contracts.ts";
import type { SwarmEvent } from "../../../shared/swarm-events.ts";
import type { SwarmActivityTransport } from "../../swarm-activity-store.ts";

type Mutable<Value> = Value extends readonly (infer Item)[]
  ? Mutable<Item>[]
  : Value extends object
    ? { -readonly [Key in keyof Value]: Mutable<Value[Key]> }
    : Value;

type Task = Mutable<WorkspaceSwarmBoardSummary["tasks"][number]>;
type Message = Mutable<WorkspaceSwarmBoardSummary["recentMessages"][number]>;
type Member = Mutable<SwarmDashboardProjectionV1["members"][number]>;
type OtherAgent = Mutable<SwarmDashboardProjectionV1["otherAgents"][number]>;
type Route = Mutable<SwarmDashboardProjectionV1["messageRoutes"][number]>;
type Edge = Mutable<SwarmDashboardProjectionV1["graph"]["edges"][number]>;
type Worker = Mutable<SwarmPoolProjection["workerSummaries"][number]>;
type SharedEdge = NonNullable<SwarmPoolProjection["coParticipationEdges"]>[number];

export const WORKER_COUNT = 128;
export const TASK_COUNT = 512;
const WORKSPACE_ID = "workspace";
const COMMANDER_ID = "root";
const RUN = { runId: "run", generation: 1 };
const ROLES = ["backend", "frontend", "qa", "docs"];
const KINDS = ["finding", "mention", "evidence", "blocker"] as const;
const MAX_MESSAGES = 50;

const range = (count: number) => Array.from({ length: count }, (_, index) => index + 1);
const roleOf = (id: number) => ROLES[id % ROLES.length]!;

/** 1 to 128 are at work, 129 to 144 blocked, 145 to 400 pending, and the rest is done. */
function createTask(id: number, atMs: number): Task {
  const owner = id <= 144 ? ((id - 1) % WORKER_COUNT) + 1 : id > 400 ? id - 400 : null;
  return {
    taskId: `task-${id}`,
    parentTaskId: null,
    roleId: roleOf(owner ?? id),
    title: `Task number ${id}`,
    status: id <= 8 ? "claimed" : id <= 128 ? "in_progress" : id <= 144 ? "blocked" : id <= 400 ? "pending" : "done",
    ownerAgentId: owner === null ? null : `agent-${owner}`,
    ownerRoleId: owner === null ? null : roleOf(owner),
    ownerWorkspaceId: owner === null ? null : WORKSPACE_ID,
    ownerNavigable: owner !== null,
    dependsOn: owner ? [] : [`task-${id - 144}`],
    isolation: "inherit",
    workspaceId: WORKSPACE_ID,
    branchName: null,
    allowLeadSpawn: false,
    waitingOn: null,
    waitingRefs: [],
    integrationStatus: "none",
    updatedAtMs: atMs,
    version: 1,
    attempt: 1,
    claimMode: "exclusive",
    priority: id % 10,
    claimCount: id <= 8 ? 1 : 0,
    blockerSummary: id > 128 && id <= 144 ? "Waits for a decision" : null,
    reviewSummary: null,
    needsContractReview: false,
    ...(owner === null && { pendingReason: "waiting_dependency" as const }),
  };
}

/** Gives a task at work a second worker, who has already submitted and gone on to another task. */
function shareTask(task: Task, id: number, peerId: number): SharedEdge {
  const [claimId, peerClaimId] = [`claim-${id}`, `claim-${id}-${peerId}`];
  const seat = (workerId: number) => ({
    workerId: `worker-${workerId}`,
    agentId: `agent-${workerId}`,
    roleId: roleOf(workerId),
    updatedAtMs: task.updatedAtMs,
  });
  Object.assign(task, {
    claimMode: "collaborative",
    settlement: "all",
    maxParticipants: 2,
    participantCount: 2,
    submittedCount: 1,
    participants: [
      { ...seat(id), claimId, status: "in_progress" },
      { ...seat(peerId), claimId: peerClaimId, status: "submitted" },
    ],
  } satisfies Partial<Task>);
  return {
    fromAgentId: `agent-${id}`,
    toAgentId: `agent-${peerId}`,
    taskId: task.taskId,
    claimIds: [claimId, peerClaimId],
  };
}

export function createLargeRun(now: () => number) {
  const startMs = now();
  let revision = 1_000;
  let directoryRevision = 1;
  let runningCount = WORKER_COUNT;
  const tasks = range(TASK_COUNT).map((id) => createTask(id, startMs));
  const sharedEdges = [101, 102, 103, 104].map((id) => shareTask(tasks[id - 1]!, id, id - 96));
  const members = range(WORKER_COUNT + 1).map((position): Member => {
    const id = position - 1;
    return {
      agentId: id === 0 ? COMMANDER_ID : `agent-${id}`,
      roleId: id === 0 ? "commander" : roleOf(id),
      roleKind: id === 0 ? "commander" : "worker",
      parentAgentId: id === 0 ? null : COMMANDER_ID,
      taskId: id === 0 ? null : `task-${id}`,
      status: "running",
      pendingWakeup: false,
      agentWorkspaceId: WORKSPACE_ID,
      navigable: true,
    };
  });
  const otherAgents = range(6).map((id): OtherAgent => ({
    agentId: `guest-${id}`,
    roleId: null,
    status: "idle",
    pendingWakeup: false,
    agentWorkspaceId: WORKSPACE_ID,
    navigable: true,
  }));
  const workers = range(WORKER_COUNT).map((id): Worker => ({
    workerId: `worker-${id}`,
    agentId: `agent-${id}`,
    roleId: roleOf(id),
    provider: "codex",
    workspaceId: WORKSPACE_ID,
    state: "working",
    currentClaimId: `claim-${id}`,
    currentTaskId: `task-${id}`,
    completedCount: 1,
    lastActiveAtMs: startMs,
    idleSinceMs: null,
    retireRequested: false,
  }));
  const messages: Message[] = [];
  const routes: Route[] = [];
  const edges: Edge[] = range(WORKER_COUNT).flatMap((id) => [
    { fromAgentId: `agent-${id}`, toAgentId: COMMANDER_ID, count: 1, lastRevision: 10 + id },
    { fromAgentId: COMMANDER_ID, toAgentId: `agent-${id}`, count: 2, lastRevision: 200 + id },
  ]);
  const events: SwarmEvent[] = [];
  let messageCount = 0;

  function addEvent(event: Omit<SwarmEvent, "seq" | "revision" | "atMs">): void {
    events.push({ ...event, seq: events.length + 1, revision, atMs: startMs + events.length });
  }

  function addMessage(from: number, to: number, taskId: string): void {
    messageCount += 1;
    const messageId = `message-${messageCount}`;
    const [fromAgentId, toAgentId] = [`agent-${from}`, `agent-${to}`];
    messages.push({
      messageId,
      kind: KINDS[messageCount % KINDS.length]!,
      fromAgentId,
      fromRoleId: roleOf(from),
      toAgentId,
      toRoleId: roleOf(to),
      taskId,
      body: `Message ${messageCount} about ${taskId}`,
      createdAtMs: startMs + messageCount,
    });
    routes.push({
      messageId,
      revision,
      toAgentIds: [toAgentId],
      audience: "direct",
      recipientCount: 1,
      recipientsTruncated: false,
    });
    messages.splice(0, messages.length - MAX_MESSAGES);
    routes.splice(0, routes.length - MAX_MESSAGES);
    const edge = edges.find((item) => item.fromAgentId === fromAgentId && item.toAgentId === toAgentId);
    if (edge) Object.assign(edge, { count: edge.count + 1, lastRevision: revision });
    else edges.push({ fromAgentId, toAgentId, count: 1, lastRevision: revision });
    addEvent({ kind: "message_posted", messageId, taskId, actorAgentId: fromAgentId, actorRoleId: roleOf(from) });
  }

  for (const { taskId, toAgentId: ownerAgentId, claimIds } of sharedEdges) {
    revision += 1;
    const claimId = claimIds[1]!;
    addEvent({ kind: "participant_changed", taskId, claimId, ownerAgentId, summary: "submitted" });
  }
  for (const id of range(60)) {
    revision += 1;
    addMessage(id, id + 1, `task-${id}`);
  }
  for (const id of range(40)) {
    revision += 1;
    addEvent({
      kind: "status_changed",
      taskId: `task-${id}`,
      toStatus: "in_progress",
      actorAgentId: `agent-${id}`,
      actorRoleId: roleOf(id),
    });
  }

  function readPool(): SwarmPoolProjection {
    return {
      poolProjectionVersion: 1,
      poolVersion: 7,
      desiredByRole: Object.fromEntries(ROLES.map((roleId) => [roleId, WORKER_COUNT / ROLES.length])),
      workerSummaries: workers,
      coParticipationEdges: sharedEdges,
      queueSummary: {
        ready: 0,
        waitingDependency: 256,
        waitingResource: 0,
        waitingRoleCapacity: 0,
        waitingApproval: 0,
        pendingProposals: 0,
      },
    };
  }

  function readBoard(): WorkspaceSwarmBoardSummary {
    const count = (status: Task["status"]) => tasks.filter((task) => task.status === status).length;
    return {
      ...RUN,
      ...readPool(),
      status: "active",
      revision,
      eventSeq: events.length,
      evictedThroughSeq: 0,
      snapshotUpdatedAtMs: now(),
      maxDepth: 2,
      authoritativeCapacity: {
        totalCap: WORKER_COUNT,
        totalRunning: runningCount,
        totalStandby: WORKER_COUNT - runningCount,
        totalReserved: 0,
        totalPendingWakeup: 0,
        totalAvailableSlots: WORKER_COUNT - runningCount,
        capacityKnown: true,
        overSubscribedBy: 0,
        byRole: {},
      },
      counts: {
        total: tasks.length,
        pending: count("pending"),
        claimed: count("claimed"),
        inProgress: count("in_progress"),
        blocked: count("blocked"),
        done: count("done"),
        failed: 0,
        cancelled: 0,
      },
      tasks,
      recentMessages: messages,
      contracts: range(4).map((id) => ({
        contractKey: `contract-${id}`,
        version: 1,
        status: "accepted",
        summary: `Contract ${id}`,
        taskId: `task-${id}`,
        breaking: false,
        updatedAtMs: startMs,
      })),
      fileClaims: range(8).map((id) => ({
        path: `src/file-${id}.ts`,
        taskId: `task-${id}`,
        ownerAgentId: `agent-${id}`,
        ownerRoleId: roleOf(id),
        isolation: "inherit",
        workspaceId: WORKSPACE_ID,
        claimedAtMs: startMs,
      })),
      brief: {
        version: 1,
        status: "confirmed",
        goal: "Ship the release",
        acceptance: ["All tests pass"],
        writePaths: ["src"],
        nonGoals: ["A new design"],
        updatedAtMs: startMs,
      },
      watchdog: {
        evaluatedAtMs: now(),
        warnings: [],
        warningCount: 0,
        errorCount: 0,
        nextDeadlineMs: null,
        bottleneckReason: "none",
        recommendedAction: "none",
      },
    };
  }

  function readDashboard(): SwarmDashboardProjectionV1 {
    return {
      ...RUN,
      ...readPool(),
      version: 1,
      rootCommanderId: COMMANDER_ID,
      revision,
      members,
      membersTotal: members.length,
      otherAgents,
      otherAgentsTotal: otherAgents.length,
      messageRoutes: routes,
      graph: {
        edges,
        rootAnnouncementCount: 0,
        retainedMessageCount: messageCount,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
      truncated: false,
      directoryComplete: true,
    };
  }

  function readPage(shown: readonly SwarmEvent[]) {
    return {
      ok: true,
      ...RUN,
      revision,
      eventSeq: events.length,
      evictedThroughSeq: 0,
      events: [...shown],
      nextAfterSeq: events.length,
      hasMore: false,
      needsResync: false,
    };
  }

  const streams = new Set<(event: SwarmUpdatesEvent) => void>();
  const directoryStreams = new Set<(event: SwarmDirectoryUpdatesEvent) => void>();
  function subscribe<Listener>(listeners: Set<Listener>, listener: Listener) {
    listeners.add(listener);
    return Object.assign(() => void listeners.delete(listener), { ready: Promise.resolve() });
  }

  const transport: SwarmActivityTransport = {
    getBoardDetail: async (): Promise<SwarmBoardDetailOutput> =>
      structuredClone({ ok: true, found: true, board: readBoard(), dashboard: readDashboard() }),
    getEvents: async ({ beforeSeq, limit = 40 }: SwarmEventsInput): Promise<SwarmEventsOutput> => {
      const end = (beforeSeq ?? events.length + 1) - 1;
      const start = Math.max(0, end - limit);
      return structuredClone({
        ...readPage(events.slice(start, end)),
        hasMore: start > 0,
        nextBeforeSeq: start > 0 ? start + 1 : null,
      });
    },
    getChanges: async ({ afterSeq }: SwarmChangesInput): Promise<SwarmChangesOutput> => {
      const board = readBoard();
      const added = events.slice(afterSeq);
      const changed = new Set(added.map((event) => event.taskId));
      return structuredClone({
        ...readPage(added),
        ...readPool(),
        // Pending tasks come along every time, since their reason can change without an event.
        tasks: board.tasks.filter(({ taskId, status }) => changed.has(taskId) || status === "pending"),
        changedSections: [],
        counts: board.counts,
        contracts: board.contracts,
        fileClaims: board.fileClaims,
        recentMessages: board.recentMessages,
        authoritativeCapacity: board.authoritativeCapacity,
        watchdog: board.watchdog,
        brief: board.brief,
        dashboard: readDashboard(),
      });
    },
    subscribeUpdates: (_input, listener) => subscribe(streams, listener),
    subscribeDirectoryUpdates: (_input, listener) => subscribe(directoryStreams, listener),
  };

  function announceBoard(): void {
    for (const send of [...streams]) {
      send({
        ...RUN,
        rootCommanderId: COMMANDER_ID,
        status: "active",
        revision,
        eventSeq: events.length,
        evictedThroughSeq: 0,
        reason: "board",
        warningCount: 0,
        errorCount: 0,
        totalAvailableSlots: WORKER_COUNT - runningCount,
        totalReserved: 0,
        updatedAtMs: now(),
      });
    }
  }

  function announceDirectory(): void {
    directoryRevision += 1;
    for (const send of [...directoryStreams]) {
      send({
        workspaceId: WORKSPACE_ID,
        rootCommanderId: COMMANDER_ID,
        revision: directoryRevision,
        changedAt: now(),
        reason: "dirty",
      });
    }
  }

  return {
    transport,
    /** The worker is done for now, and waits for its next task. */
    restWorker(id: number): void {
      runningCount -= 1;
      members[id]!.status = "idle";
      Object.assign(workers[id - 1]!, {
        state: "idle",
        currentClaimId: null,
        currentTaskId: null,
        lastActiveAtMs: now(),
        idleSinceMs: now(),
      });
      announceDirectory();
    },
    /** The turn of the worker failed, so it no longer works on its task. */
    stopWorker(id: number): void {
      Object.assign(workers[id - 1]!, { pauseReason: "turn_failed" });
      announceDirectory();
    },
    /** An agent that is not in the run gets to work. */
    wakeOtherAgent(id: number): void {
      otherAgents[id - 1]!.status = "running";
      announceDirectory();
    },
    postMessage(from: number, to: number): void {
      revision += 1;
      addMessage(from, to, `task-${from}`);
      announceBoard();
    },
    /** A claimed task is now in progress. */
    startTask(id: number): void {
      revision += 1;
      const task = tasks[id - 1]!;
      Object.assign(task, { status: "in_progress", version: task.version + 1, updatedAtMs: now() });
      addEvent({
        kind: "status_changed",
        taskId: task.taskId,
        fromStatus: "claimed",
        toStatus: "in_progress",
        actorAgentId: `agent-${id}`,
        actorRoleId: roleOf(id),
      });
      announceBoard();
    },
    /** Something in the workspace changed, but nothing that this run shows. */
    announceDirectory,
  };
}
