import {
  MAX_SWARM_DASHBOARD_GRAPH_EDGES, MAX_SWARM_DASHBOARD_MEMBERS, MAX_SWARM_DASHBOARD_MESSAGE_ROUTES,
  MAX_SWARM_DASHBOARD_OTHER_AGENTS, MAX_SWARM_DASHBOARD_PROJECTION_BYTES, MAX_SWARM_DASHBOARD_RECIPIENTS,
  MAX_SWARM_DASHBOARD_RETAINED_MESSAGES, SWARM_DASHBOARD_PROJECTION_VERSION, SwarmDashboardProjectionV1Schema,
  SWARM_POOL_PROJECTION_VERSION, SwarmPoolWorkerSummarySchema, SwarmTaskParticipantSummarySchema,
  WorkspaceSwarmFileClaimSummarySchema, type SwarmCoParticipationEdge, type SwarmPendingReason,
  type SwarmPoolProjection, type SwarmPoolProjectionVersion, type SwarmPoolQueueSummary, type SwarmTaskParticipantSummary,
  type WorkspaceSwarmBoardSummary, type WorkspaceSwarmTaskSummary,
  type SwarmDashboardGraph, type SwarmDashboardGraphEdge, type SwarmDashboardMember, type SwarmDashboardMessageRoute,
  type SwarmDashboardOtherAgent, type SwarmDashboardProjectionV1, type WorkspaceSwarmMessageSummary,
} from "../shared/contracts.ts";
import { readLabelValue, resolveSessionIdentity } from "../shared/policy.ts";
import { MAX_MEMBER_CONCURRENCY, METADATA_KEYS, PLUGIN_ID } from "../shared/settings.ts";
import {
  currentSwarmSubmissions, isActiveSwarmClaim, SwarmDispatchIdentifierSchema, swarmPrerequisitesMet,
  type SwarmBoard, type SwarmClaim, type SwarmTask,
} from "../shared/swarm-board.ts";
import type { SwarmReservation } from "../shared/swarm-capacity.ts";
import { visibleSwarmWorkerAgentId } from "../shared/swarm-events.ts";
import { MAX_SWARM_PENDING_PROPOSALS } from "../shared/swarm-mode.ts";
import {
  detectSensitiveSwarmUrlUserinfo, hasSwarmBatchConflict, sanitizeSwarmPublicSummary, swarmUtf8ByteLength,
  type SwarmConflictTask,
} from "../shared/swarm-plan.ts";
import { projectVisibleSwarmMessages, swarmRoutingDirectory, type SwarmRoutingContext } from "../shared/swarm-routing.ts";
import { swarmDeliveryKey } from "../shared/swarm-runtime-state.ts";
import { isSwarmRunMember, matchesSwarmRunScope, parseSwarmAgentMarkers, type SwarmScopeAgentRecord } from "../shared/swarm-scope.ts";
import type { SwarmRootRuntimeState } from "./swarm-store.ts";
import { consistentSwarmMarkers, readSwarmTicket, SWARM_GENERATION_LABEL, SWARM_ROOT_LABEL } from "./hooks.ts";

export interface SwarmDashboardInput {
  rootCommanderId: string;
  localServerId: string;
  /** Root and its local capacity pool from one host scan. Only host workspace IDs are eligible. */
  agentsById: ReadonlyMap<string, SwarmScopeAgentRecord>;
  routing: SwarmRoutingContext | null;
  pendingWakeupAgentIds?: ReadonlySet<string>;
  bindingAgentIds?: ReadonlySet<string>;
  directoryComplete?: boolean;
}

function publicId(id?: string | null) {
  return id && SwarmDispatchIdentifierSchema.safeParse(id).success ? id : null;
}

function compareIds(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function priority(agent: SwarmDashboardOtherAgent) {
  if (agent.status === "running") return 0;
  if (agent.status === "initializing") return 1;
  return agent.pendingWakeup ? 2 : 3;
}

function navigation(agent: SwarmScopeAgentRecord, input: SwarmDashboardInput) {
  const agentWorkspaceId = publicId(agent.workspaceId);
  return {
    agentId: agent.id, agentWorkspaceId, navigable: agentWorkspaceId !== null,
    pendingWakeup: input.pendingWakeupAgentIds?.has(agent.id) ?? false,
  };
}

function active(agent: SwarmScopeAgentRecord): agent is SwarmScopeAgentRecord & { status: SwarmDashboardMember["status"] } {
  return !agent.archived && !agent.archivedAt && !agent.background &&
    (agent.status === "running" || agent.status === "initializing" || agent.status === "idle" || agent.status === "error");
}

function directory(input: SwarmDashboardInput) {
  const { rootCommanderId, localServerId, agentsById, routing } = input;
  const root = agentsById.get(rootCommanderId);
  if (!root || root.id !== rootCommanderId || !active(root) || !resolveSessionIdentity(root).isCommander ||
      (routing && (routing.board.serverId !== localServerId || routing.board.rootCommanderId !== rootCommanderId))) {
    throw new Error("Invalid Swarm dashboard scope");
  }
  const members = new Map<string, SwarmDashboardMember>();
  members.set(rootCommanderId, {
    ...navigation(root, input), roleKind: "commander", roleId: null, parentAgentId: null, taskId: null,
    status: root.status,
  });
  const excluded = new Set(input.bindingAgentIds);
  const historical = new Map<string, SwarmReservation>();
  if (routing) {
    const { board, reservations } = routing;
    for (const ticket of reservations) {
      if (ticket.rootCommanderId !== rootCommanderId) continue;
      const current = ticket.runId === board.runId && ticket.generation === board.generation;
      if (current && ticket.status === "reserved" && ticket.reuseAgentId) excluded.add(ticket.reuseAgentId);
      if (!ticket.boundAgentId) continue;
      if (current && ticket.status === "bound") excluded.add(ticket.boundAgentId);
      else historical.set(ticket.boundAgentId, ticket);
    }
    for (const task of board.tasks) {
      if (task.ownerAgentId) excluded.add(task.ownerAgentId);
    }
    const verified = board.poolProtocol ? swarmRoutingDirectory(routing).values()
      : routing.members.filter(member => isSwarmRunMember(board, member, reservations));
    for (const member of verified) {
      if (member.agentId === rootCommanderId) continue;
      const agent = agentsById.get(member.agentId);
      if (!agent || agent.id !== member.agentId || !active(agent) || !publicId(agent.id)) continue;
      members.set(agent.id, {
        ...navigation(agent, input), roleId: publicId(member.roleId), roleKind: member.roleKind,
        parentAgentId: publicId(member.parentAgentId), taskId: publicId(member.taskId),
        status: agent.status,
      });
    }
  }

  // A previous owner can still be a live child. A copied marker, pending open or
  // current binding with incomplete evidence must not turn into a directory entry.
  function eligible(agent: SwarmScopeAgentRecord) {
    if (members.has(agent.id)) return true;
    if (excluded.has(agent.id) || !consistentSwarmMarkers(agent)) return false;
    const digest = readSwarmTicket(agent);
    const marked = [agent.labels, agent.metadata].some(source =>
      Object.keys(source ?? {}).some(key => key.replace(/^[\s'"]+/, "").startsWith(PLUGIN_ID + ".swarm-")));
    if (!marked && digest === undefined) return true;
    const ticket = historical.get(agent.id);
    if (!ticket || ticket.parentAgentId !== agent.parentAgentId ||
        (agent.provider && ticket.targetProvider.toLowerCase() !== agent.provider.trim().toLowerCase())) return false;
    if (digest !== undefined) return !!digest && digest === ticket.ticketDigest;
    const markers = parseSwarmAgentMarkers(agent.labels, agent.metadata);
    const field = (key: string) => readLabelValue(agent.labels, key) ?? agent.metadata?.[key];
    return markers.dispatchId === ticket.dispatchId && markers.taskId === ticket.taskId && markers.runId === ticket.runId &&
      (ticket.createNonce == null || ticket.createNonce === markers.createNonce) &&
      field(SWARM_ROOT_LABEL) === rootCommanderId && field(SWARM_GENERATION_LABEL) === String(ticket.generation);
  }

  function trustedChild(agent: SwarmScopeAgentRecord, depth = 1): boolean {
    if (depth > 2 || !active(agent) || agent.metadata?.[METADATA_KEYS.teamEnabled] === false ||
        (agent.parentServerId && agent.parentServerId !== localServerId)) return false;
    const identity = resolveSessionIdentity(agent);
    const role = agent.metadata?.[METADATA_KEYS.roleId];
    if (identity.roleSource === "label" && typeof role === "string" && role.trim() &&
        identity.roleId !== role.trim().toLowerCase()) return false;
    if (identity.isCommander || identity.kind === "conflict" || !identity.parentAgentId ||
        (identity.parentServerId && identity.parentServerId !== localServerId) || !eligible(agent)) return false;
    if (identity.parentAgentId === rootCommanderId) return true;
    const parent = agentsById.get(identity.parentAgentId);
    return !!parent && parent.id === identity.parentAgentId && trustedChild(parent, depth + 1);
  }

  // Subtract the entire verified set before applying either display limit.
  const others: SwarmDashboardOtherAgent[] = [];
  for (const [id, agent] of agentsById) {
    if (id !== agent.id || members.has(id) || !publicId(id) || !trustedChild(agent)) continue;
    const { status } = agent;
    if (status !== "running" && status !== "initializing" && status !== "idle") continue;
    const identity = resolveSessionIdentity(agent);
    const roleId = identity.roleSource === "title" ? null : publicId(identity.roleId);
    others.push({ ...navigation(agent, input), roleId, status });
  }
  others.sort((a, b) => priority(a) - priority(b) || compareIds(a.agentId, b.agentId));
  // Every prefix is a rooted tree. A Lead may be listed after its helpers in
  // the reservation ledger, and an archived Lead can be absent altogether.
  const direct: SwarmDashboardMember[] = [];
  const helpers: SwarmDashboardMember[] = [];
  for (const member of members.values()) {
    if (member.parentAgentId === rootCommanderId) direct.push(member);
    else if (member.parentAgentId && members.get(member.parentAgentId)?.parentAgentId === rootCommanderId) {
      helpers.push(member);
    }
  }
  const ordered = [members.get(rootCommanderId)!, ...direct, ...helpers];
  return {
    membersTotal: members.size, otherAgentsTotal: others.length,
    otherAgentsActiveCount: others.filter(row =>
      row.status === "running" || row.status === "initializing" || row.pendingWakeup).length,
    members: ordered.slice(0, MAX_SWARM_DASHBOARD_MEMBERS),
    otherAgents: others.slice(0, MAX_SWARM_DASHBOARD_OTHER_AGENTS),
  };
}

function publicText(summary: string): string {
  const safe = sanitizeSwarmPublicSummary(summary, 300);
  return !safe || /\b(?:systemPrompt|initialPrompt|prompt|contractValue|handoff)["']?\s*[:=]/i.test(safe) ? "[REDACTED]" : safe;
}

// boardWrite synthesizes a 300-character prefix when the author supplies no summary.
// A prefix (including the whole body) cannot establish independent public text.
export function dashboardPublicSummary(summary: string, body: string): string {
  const safe = publicText(summary);
  return body.replace(/[\r\n\t]+/g, " ").trim().startsWith(safe) ? "[REDACTED]" : safe;
}

type VisibleMessage = ReturnType<typeof projectVisibleSwarmMessages>[number];

// Check the full target set before flattening it to the legacy singular fields.
export function requiresSwarmMessageRedaction(message: VisibleMessage & {
  audience?: string; toAgentId?: string | null; toRoleId?: string | null;
}): boolean {
  return message.kind === "contract" || !!message.contractKey || !!message.contractVersion ||
    (message.audience !== undefined && message.audience !== "broadcast") ||
    !!message.toAgentId || !!message.toRoleId || !!message.toTaskId ||
    message.toAgentIds.length > 0 || message.toRoleIds.length > 0 || message.toTaskIds.length > 0;
}

function audience(message: VisibleMessage, rootCommanderId: string): SwarmDashboardMessageRoute["audience"] {
  if (message.toTaskId || message.toTaskIds.length) return "task";
  if (message.toRoleIds.length) return "role";
  if (message.toAgentIds.length) return "direct";
  if (message.taskId || message.contractKey || message.contractVersion || message.kind === "contract") return "scoped";
  return message.authorAgentId === rootCommanderId ? "announcement" : "unknown";
}

function messages({ routing, rootCommanderId }: SwarmDashboardInput, members: SwarmDashboardMember[]) {
  const drawable = new Set(members.map(member => member.agentId));
  const visible = routing ? projectVisibleSwarmMessages(routing, rootCommanderId) : [];
  const graph: SwarmDashboardGraph = {
    edges: [], edgesTruncated: false, rootAnnouncementCount: 0, retainedMessageCount: 0,
    evictedThroughRevision: routing?.board.oldestAvailableRevision ?? 0,
  };
  const edges = new Map<string, SwarmDashboardGraphEdge>();
  const seen = new Set<string>();
  const messageRoutes: SwarmDashboardMessageRoute[] = [];
  const recentMessages: WorkspaceSwarmMessageSummary[] = [];
  let truncated = false;
  for (let i = visible.length - 1; i >= 0; i--) {
    const message = visible[i];
    const { messageId, revision, authorAgentId: fromAgentId, authorRoleId: fromRoleId } = message;
    if (seen.has(messageId)) continue;
    if (seen.size === MAX_SWARM_DASHBOARD_RETAINED_MESSAGES) {
      graph.evictedThroughRevision = Math.max(graph.evictedThroughRevision, revision);
      truncated = true;
      break;
    }
    seen.add(messageId);
    const target = audience(message, rootCommanderId);
    if (target === "announcement") graph.rootAnnouncementCount++;
    const sender = publicId(fromAgentId);
    const recipients = new Set<string>();
    for (const toAgentId of message.toAgentIds) {
      if (toAgentId === fromAgentId || recipients.has(toAgentId) || !publicId(toAgentId)) continue;
      recipients.add(toAgentId);
      if (!sender || !drawable.has(sender) || !drawable.has(toAgentId)) continue;
      const key = JSON.stringify([fromAgentId, toAgentId]);
      const edge = edges.get(key);
      if (edge) edge.count++;
      else edges.set(key, { fromAgentId, toAgentId, count: 1, lastRevision: revision });
    }
    if (messageRoutes.length >= MAX_SWARM_DASHBOARD_MESSAGE_ROUTES || !publicId(messageId) || !sender || !publicId(fromRoleId)) {
      truncated = true;
      continue;
    }
    const toAgentIds = [...recipients].slice(0, MAX_SWARM_DASHBOARD_RECIPIENTS);
    const recipientsTruncated = recipients.size > toAgentIds.length;
    if (recipientsTruncated) truncated = true;
    const contractKey = publicId(message.contractKey);
    messageRoutes.push({
      messageId, revision, toAgentIds, audience: target, recipientCount: recipients.size, recipientsTruncated,
      ...(contractKey && { contractKey, ...(message.contractVersion && { contractVersion: message.contractVersion }) }),
    });
    const toTaskId = publicId(message.toTaskId);
    const raw = routing?.board.messages[i];
    recentMessages.push({
      messageId, kind: message.kind, fromAgentId, fromRoleId, toAgentId: toAgentIds[0] ?? null,
      toRoleId: publicId(message.toRoleIds[0]), ...(toTaskId && { toTaskId }),
      taskId: publicId(message.taskId), createdAtMs: message.createdAtMs,
      body: requiresSwarmMessageRedaction(message) || raw?.messageId !== messageId
        ? "[REDACTED]" : dashboardPublicSummary(message.summary, raw.body),
    });
  }
  const ordered = [...edges.values()].sort((a, b) =>
    b.count - a.count || b.lastRevision - a.lastRevision ||
    compareIds(a.fromAgentId, b.fromAgentId) || compareIds(a.toAgentId, b.toAgentId));
  graph.edges = ordered.slice(0, MAX_SWARM_DASHBOARD_GRAPH_EDGES);
  graph.edgesTruncated = graph.edges.length < ordered.length;
  graph.retainedMessageCount = seen.size;
  return {
    graph, messageRoutes: messageRoutes.reverse(), recentMessages: recentMessages.reverse(),
    truncated: truncated || graph.edgesTruncated,
  };
}

type PoolSource = Pick<SwarmRootRuntimeState, "board" | "workerPool" | "workerDispatchJobs" | "deliveryState">;

const queueField = {
  ready: "ready", waiting_dependency: "waitingDependency", waiting_approval: "waitingApproval",
  waiting_resource: "waitingResource", waiting_role_capacity: "waitingRoleCapacity",
} as const;

function pendingReason(board: SwarmBoard, task: SwarmTask, held: SwarmConflictTask[], idleRoles: Set<string>): SwarmPendingReason {
  if (task.approvalState === "proposed" || board.brief?.status === "pending") return "waiting_approval";
  if (!swarmPrerequisitesMet(board, task)) return "waiting_dependency";
  const seats = task.slots?.filter(slot => !slot.claimId) ?? [task];
  let reason: SwarmPendingReason = "waiting_resource";
  for (const seat of seats) {
    const writePaths = seat.writePaths ?? task.writePaths;
    if ((writePaths.length || task.resources.length) && hasSwarmBatchConflict(held, [{ ...task, writePaths }])) continue;
    if (idleRoles.has(seat.roleId)) return "ready";
    reason = "waiting_role_capacity";
  }
  return reason;
}

function participants(task: SwarmTask, claims: SwarmClaim[]) {
  const submitted = currentSwarmSubmissions(task);
  const rows: SwarmTaskParticipantSummary[] = [];
  for (const row of [...claims, ...submitted]) {
    const { claimId, slotId, workerId, agentId, workspaceId, roleId, status } = row;
    const note = "summary" in row ? row.summary : row.progressNote ?? row.blocker;
    const parsed = SwarmTaskParticipantSummarySchema.safeParse({
      claimId, slotId, workerId, agentId, workspaceId, roleId, status,
      updatedAtMs: "updatedAtMs" in row ? row.updatedAtMs : row.lastProgressAtMs ?? row.claimedAtMs,
      ...(note && { summary: publicText(note) }),
    });
    if (parsed.success) rows.push(parsed.data);
  }
  return { participants: rows, participantCount: claims.length + submitted.length, submittedCount: submitted.length };
}

function addParticipationEdges(edges: SwarmCoParticipationEdge[], taskId: string, rows: SwarmTaskParticipantSummary[]) {
  if (!publicId(taskId) || detectSensitiveSwarmUrlUserinfo(taskId)) return;
  const byAgent = new Map<string, string[]>();
  for (const row of rows) {
    const ids = byAgent.get(row.agentId) ?? [];
    ids.push(row.claimId);
    byAgent.set(row.agentId, ids);
  }
  const agents = [...byAgent.keys()].sort(compareIds);
  for (let i = 0; i < agents.length; i++) {
    for (let j = i + 1; j < agents.length; j++) {
      // Keep one overflow row to signal truncation, even for very large runs.
      if (edges.length > MAX_SWARM_DASHBOARD_GRAPH_EDGES) return;
      const fromAgentId = agents[i], toAgentId = agents[j];
      edges.push({ fromAgentId, toAgentId, taskId, claimIds: [...byAgent.get(fromAgentId)!, ...byAgent.get(toAgentId)!] });
    }
  }
}

function poolOccupancy(board: SwarmBoard) {
  const active = new Map<string, SwarmClaim[]>();
  const byWorker = new Map<string, SwarmClaim>();
  const tasks = new Map(board.tasks.map(task => [task.taskId, task]));
  const held: SwarmConflictTask[] = [];
  for (const claim of board.claims ?? []) {
    const task = tasks.get(claim.taskId);
    if (!task || task.attempt !== claim.taskAttempt || !isActiveSwarmClaim(claim)) continue;
    if (task.slots && !task.slots.some(slot => slot.claimId === claim.claimId && slot.slotAttempt === claim.slotAttempt)) continue;
    const claims = active.get(task.taskId) ?? [];
    claims.push(claim);
    active.set(task.taskId, claims);
    byWorker.set(claim.workerId, claim);
    held.push({ taskId: task.taskId, workspaceId: claim.workspaceId, writePaths: claim.writePaths, resources: task.resources });
  }
  for (const claim of board.fileClaims ?? []) {
    held.push({ taskId: claim.taskId, workspaceId: claim.workspaceId, writePaths: [claim.path] });
  }
  const completed = new Map<string, number>();
  for (const task of board.tasks) {
    if (!task.claimMode && task.ownerAgentId && task.status !== "done" && task.status !== "failed") held.push(task);
    for (const row of task.participations ?? []) {
      if (row.status === "submitted") completed.set(row.workerId, (completed.get(row.workerId) ?? 0) + 1);
    }
  }

  return { active, byWorker, held, completed };
}

function poolProjection({ board, workerPool, workerDispatchJobs, deliveryState }: PoolSource) {
  if (!board.poolProtocol || !workerPool || !matchesSwarmRunScope(board, workerPool)) return;
  const { active, byWorker, held, completed } = poolOccupancy(board);
  const jobs = new Map(workerDispatchJobs?.map(job => [job.workerId, job]));
  const idleRoles = new Set<string>();
  const workerSummaries: SwarmPoolProjection["workerSummaries"] = [];
  const workers = workerPool.workers.slice().sort((a, b) => Number(a.state === "retired") - Number(b.state === "retired"));
  for (const worker of workers) {
    const { workerId, roleId, provider, model, workspaceId, updatedAtMs, idleSinceMs } = worker;
    if (!matchesSwarmRunScope(board, worker)) continue;
    const claim = byWorker.get(workerId);
    const job = jobs.get(workerId);
    // Legacy workspace recovery left the worker unknown even after authorization became actionable.
    const state = worker.state === "unknown" && job?.phase === "awaiting_authorization" ? "opening" : worker.state;
    const agentId = visibleSwarmWorkerAgentId(worker.agentId, job);
    const cursor = agentId && job ? deliveryState?.[swarmDeliveryKey({
      runId: board.runId, generation: board.generation, agentId,
      dispatchId: claim?.claimId ?? workerId, attempt: job.workerEpoch,
    })] : undefined;
    const pauseReason = cursor?.pausedReason ?? (job?.phase === "awaiting_authorization" || state === "paused" ? job?.errorCode : null);
    if (state === "idle" && !pauseReason && workerPool.desiredByRole[roleId] > 0) idleRoles.add(roleId);
    if (workerSummaries.length === MAX_MEMBER_CONCURRENCY) continue;
    const parsed = SwarmPoolWorkerSummarySchema.safeParse({
      workerId, agentId, roleId, provider: publicText(provider), ...(model && { model: publicText(model) }), workspaceId, state,
      currentClaimId: claim?.claimId ?? null, currentTaskId: claim?.taskId ?? null,
      completedCount: completed.get(workerId) ?? 0,
      lastActiveAtMs: Math.max(updatedAtMs, claim?.lastProgressAtMs ?? claim?.claimedAtMs ?? 0),
      idleSinceMs, retireRequested: state === "retiring" || state === "retired",
      ...(pauseReason && { pauseReason: publicText(pauseReason) }),
    });
    if (parsed.success) workerSummaries.push(parsed.data);
  }

  const queueSummary: SwarmPoolQueueSummary = {
    ready: 0, waitingDependency: 0, waitingResource: 0, waitingRoleCapacity: 0, waitingApproval: 0, pendingProposals: 0,
  };
  const coParticipationEdges: SwarmCoParticipationEdge[] = [];
  const fields = new Map<string, Partial<WorkspaceSwarmTaskSummary>>();
  for (const task of board.tasks) {
    const { taskId, priority, claimMode, settlement, quorum, maxParticipants } = task;
    const current = participants(task, active.get(taskId) ?? []);
    if (claimMode === "collaborative") addParticipationEdges(coParticipationEdges, taskId, current.participants);
    const reason = task.status === "pending" ? pendingReason(board, task, held, idleRoles) : undefined;
    if (reason) {
      queueSummary[queueField[reason]]++;
      if (task.approvalState === "proposed" && queueSummary.pendingProposals < MAX_SWARM_PENDING_PROPOSALS) {
        queueSummary.pendingProposals++;
      }
    }
    fields.set(taskId, {
      priority, claimMode, settlement, quorum, maxParticipants, ...current, ...(reason && { pendingReason: reason }),
    });
  }
  const projection: SwarmPoolProjection = {
    poolProjectionVersion: SWARM_POOL_PROJECTION_VERSION, poolVersion: workerPool.poolVersion,
    desiredByRole: Object.fromEntries(Object.entries(workerPool.desiredByRole).filter(([id]) => publicId(id) && !detectSensitiveSwarmUrlUserinfo(id))),
    workerSummaries, queueSummary, coParticipationEdges: coParticipationEdges.slice(0, MAX_SWARM_DASHBOARD_GRAPH_EDGES),
  };
  return { projection, fields, truncated: workers.length > workerSummaries.length ||
    coParticipationEdges.length > MAX_SWARM_DASHBOARD_GRAPH_EDGES };
}

function fitBudget(dashboard: SwarmDashboardProjectionV1 | SwarmPoolProjection) {
  let excess = swarmUtf8ByteLength(JSON.stringify(dashboard)) - MAX_SWARM_DASHBOARD_PROJECTION_BYTES;
  if (excess <= 0) return;
  function trim(rows: unknown[], minimum = 0, oldestFirst = false) {
    while (excess > 0 && rows.length > minimum) {
      const removed = oldestFirst ? rows.shift() : rows.pop();
      excess -= swarmUtf8ByteLength(JSON.stringify(removed)) + Number(rows.length > 0);
    }
  }
  // Account for each removed element and its comma once. Changing false to true
  // can only shrink the encoding. Keep newest routes and the highest-ranked edges.
  if (dashboard.coParticipationEdges) trim(dashboard.coParticipationEdges);
  if ("graph" in dashboard) {
    dashboard.truncated = true;
    const { graph, messageRoutes, otherAgents, members } = dashboard;
    if (excess > 0 && graph.edges.length) graph.edgesTruncated = true;
    trim(graph.edges);
    trim(messageRoutes, 0, true);
    trim(otherAgents);
    trim(members, 1);
  }
  if (dashboard.workerSummaries) trim(dashboard.workerSummaries);
  if (excess > 0 && dashboard.desiredByRole) {
    const keys = Object.keys(dashboard.desiredByRole);
    while (excess > 0 && keys.length) {
      const key = keys.pop()!;
      excess -= swarmUtf8ByteLength(JSON.stringify({ [key]: dashboard.desiredByRole[key] })) - 2 + Number(keys.length > 0);
      delete dashboard.desiredByRole[key];
    }
  }
}

// The base task, file and dashboard rows are v0.21 projections. Watchdog
// evaluation also feeds the scheduler, so omit its pool references only here.
export function projectSwarmBoardSnapshot(
  { state, summary, dashboard }: { state: PoolSource; summary: WorkspaceSwarmBoardSummary; dashboard?: SwarmDashboardProjectionV1 },
  poolProjectionVersion?: SwarmPoolProjectionVersion,
) {
  if (poolProjectionVersion !== SWARM_POOL_PROJECTION_VERSION) {
    const { taskRisks, warnings, ...watchdog } = summary.watchdog;
    const legacyWarnings = warnings.map(({ claimId, workerId, workerEpoch, slotId, ...warning }) => warning);
    return { summary: { ...summary, watchdog: { ...watchdog, warnings: legacyWarnings } }, dashboard, pool: undefined };
  }
  const data = poolProjection(state);
  if (!data) return { summary, dashboard, pool: undefined };
  const { projection: pool, fields } = data;
  const panel = dashboard && {
    ...dashboard, ...pool, truncated: dashboard.truncated || data.truncated,
    graph: { ...dashboard.graph, edges: dashboard.graph.edges.slice() }, messageRoutes: dashboard.messageRoutes.slice(),
    members: dashboard.members.slice(), otherAgents: dashboard.otherAgents.slice(),
  };
  fitBudget(panel ?? pool);
  const tasks = summary.tasks.map(task => ({ ...task, ...fields.get(task.taskId) }));
  const claims = state.board.fileClaims?.slice(-128);
  const fileClaims = summary.fileClaims?.map((row, index) => {
    const claim = claims?.[index];
    if (!claim || claim.taskId !== row.taskId || claim.ownerAgentId !== row.ownerAgentId || claim.path !== row.path) return row;
    const parsed = WorkspaceSwarmFileClaimSummarySchema.safeParse({
      ...row, ...(claim.claimId && { claimId: claim.claimId }), ...(claim.slotAttempt && { slotAttempt: claim.slotAttempt }),
    });
    return parsed.success ? parsed.data : row;
  });
  const recentMessages = panel ? summary.recentMessages.slice(summary.recentMessages.length - panel.messageRoutes.length)
    : summary.recentMessages;
  return { summary: { ...summary, ...pool, tasks, fileClaims, recentMessages }, dashboard: panel, pool };
}

export function buildSwarmDashboardProjection(input: SwarmDashboardInput): {
  dashboard: SwarmDashboardProjectionV1;
  recentMessages: WorkspaceSwarmMessageSummary[];
} {
  const { board } = input.routing ?? {};
  const agents = directory(input);
  const { graph, messageRoutes, recentMessages, truncated } = messages(input, agents.members);
  const dashboard: SwarmDashboardProjectionV1 = {
    version: SWARM_DASHBOARD_PROJECTION_VERSION, rootCommanderId: input.rootCommanderId,
    runId: board?.runId ?? null, generation: board?.generation ?? 0, revision: board?.revision ?? 0,
    ...agents, graph, messageRoutes, directoryComplete: input.directoryComplete ?? true,
    truncated: truncated || agents.membersTotal > agents.members.length || agents.otherAgentsTotal > agents.otherAgents.length,
  };
  fitBudget(dashboard);
  return {
    dashboard: SwarmDashboardProjectionV1Schema.parse(dashboard),
    recentMessages: recentMessages.slice(recentMessages.length - messageRoutes.length),
  };
}

export function collectSwarmDashboardAgentIds(dashboard: SwarmDashboardProjectionV1): string[] {
  const ids = new Set([dashboard.rootCommanderId]);
  for (const member of dashboard.members) ids.add(member.agentId);
  for (const worker of dashboard.workerSummaries ?? []) if (worker.agentId) ids.add(worker.agentId);
  for (const agent of dashboard.otherAgents) ids.add(agent.agentId);
  for (const member of dashboard.members) if (member.parentAgentId) ids.add(member.parentAgentId);
  for (const route of dashboard.messageRoutes) for (const id of route.toAgentIds) ids.add(id);
  for (const edge of dashboard.graph.edges) {
    ids.add(edge.fromAgentId);
    ids.add(edge.toAgentId);
  }
  return [...ids];
}
