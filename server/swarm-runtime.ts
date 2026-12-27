import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { resolvePresetMembers, type ResolvedTeamMember } from "../shared/catalog-defaults.ts";
import {
  RosterSwarmProgressSchema, swarmUpdatesEventSchema, WorkspaceSwarmBoardSummarySchema,
  type SessionCapabilitiesSummary, type SwarmUpdatesEvent, type WorkspaceSwarmBoardCounts,
  type WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import { readLabelValue, resolveEffectiveTeamConfig, resolveSessionIdentity } from "../shared/policy.ts";
import { computeTeamSyncFingerprint, METADATA_KEYS, PARENT_AGENT_ID_LABEL, type TeamSettingsValues } from "../shared/settings.ts";
import {
  claimSwarmTask, createSwarmBoard, detectSensitiveSwarmSecret, findSwarmOperation, MAX_SWARM_PLAN_OPERATION_DIGESTS,
  postSwarmMessage, readSwarmBoardView, registerSwarmTasks, resolveSwarmItem, sanitizeSwarmText, updateSwarmTask,
  type SwarmActor, type SwarmBoard, type SwarmBoardError, type SwarmBoardWriteResult, type SwarmOperationReceipt, type SwarmTask,
} from "../shared/swarm-board.ts";
import {
  bindSwarmReservation, consumeSwarmReservation, computeSwarmAuthoritativeCapacity, computeSwarmProtectedAgentIds,
  indexSwarmBindingEvidence, reconcileSwarmReservations, releaseSwarmReservation, reserveSwarmSlots,
  resolveSwarmReservationDeadline, retireSwarmReservationsForTask,
  type SwarmAuthoritativeCapacity, type SwarmCapacityInput, type SwarmLiveAgent,
  type SwarmReservation, type SwarmReservationLedger, type SwarmReservationRequest,
} from "../shared/swarm-capacity.ts";
import {
  computeSwarmGeneration, isProviderIncludedInSwarm, resolveEffectiveMemberConcurrency,
  resolveSwarmManagedTotalCap, resolveSwarmModeState, type SwarmMaxDepth,
} from "../shared/swarm-mode.ts";
import {
  analyzeSwarmBatchConflicts, buildSwarmNativeDispatchSpec, expandSwarmPlanInput, isSwarmMemberDispatchable,
  serializeSwarmPlanRequest, validateSwarmTaskDag, type ExpandedSwarmTask, type SwarmNativeDispatchSpec,
} from "../shared/swarm-plan.ts";
import {
  parseSwarmAgentMarkers, resolveSwarmCapabilities, SWARM_LABEL_KEYS, SWARM_METADATA_KEYS, type SwarmScopeAgentRecord,
} from "../shared/swarm-scope.ts";
import { evaluateSwarmWatchdog, type SwarmWatchdogAgent } from "../shared/swarm-watchdog.ts";
import {
  consistentSwarmMarkers, hasSwarmMarkers, resolveSwarmBinding, stripSwarmMarkers, swarmServerId,
  SWARM_GENERATION_LABEL, SWARM_ROOT_LABEL, type SwarmCreateRequest,
} from "./hooks.ts";
import type { HostPaseoApi } from "./paseo-types.ts";
import type { ProviderCatalogReadResult } from "./provider-catalog-cache.ts";
import {
  boundedRead, buildSwarmActorFromContext, nextSwarmScanSeq, resolveLiveSwarmContext, toSwarmCapacityAgents,
  verifySwarmRootAncestors, type LiveSwarmContext,
  type SwarmHostScanResult,
} from "./swarm-scope.ts";
import { SwarmStore, type SwarmRootRuntimeState, type SwarmStoreOptions, type SwarmStoreResult } from "./swarm-store.ts";
import {
  swarmBoardInputSchema, swarmPlanInputSchema, type SwarmBoardInput, type SwarmPlanToolInput,
} from "./swarm-tools.ts";
import { SwarmWatchdogScheduler } from "./swarm-watchdog.ts";
import { readToolCatalog, type CatalogCache } from "./tools.ts";

export interface SwarmRuntimeServiceOptions extends SwarmStoreOptions {
  store?: SwarmStore;
  watchdog?: SwarmWatchdogScheduler;
  getSettings: () => TeamSettingsValues;
  isReady: () => boolean;
  homeDir: string;
  catalogCache?: CatalogCache;
  getDesktopProtectedAgentIds?: () => ReadonlySet<string>;
  getPendingWakeupAgentIds?: (serverId: string, rootCommanderId: string) => ReadonlySet<string>;
  getOpenSeq?: (agentId: string) => number | undefined;
  getAgentCapabilities?: (agentId: string) => SessionCapabilitiesSummary | undefined;
}

export interface SwarmRootReadOptions {
  signal?: AbortSignal;
  workspaceId?: string;
  scanResult?: SwarmHostScanResult;
  pendingWakeupAgentIds?: ReadonlySet<string>;
}

export interface SwarmCaller {
  id: string;
  openSeq?: number;
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  parentAgentId?: string | null;
  background?: boolean;
  archivedAt?: string | null;
  parentServerId?: string | null;
}

export interface SwarmOpenRequest extends Omit<SwarmScopeAgentRecord, "id" | "status"> {
  agentId: string;
  purpose: "interactive" | "history";
  reason: "create" | "resume" | "refresh" | "import";
  provider: string;
  workspaceId: string | null;
}

interface SwarmOpenContext {
  root: SwarmScopeAgentRecord;
  parent: SwarmScopeAgentRecord;
  maxDepth: SwarmMaxDepth;
  signal?: AbortSignal;
  openSeq?: number;
}

type SwarmOpenAuthorization =
  | { authorized: false }
  | { authorized: true; binding: NonNullable<ReturnType<typeof resolveSwarmBinding>>; status: "active" | "draining" };

type RuntimeCode = Extract<SwarmStoreResult, { ok: false }>["code"]
  | "SWARM_INACTIVE" | "TEAM_DISABLED" | "FORBIDDEN_ROLE" | "DEPTH_EXCEEDED" | "CAPACITY_EXCEEDED"
  | "CATALOG_STALE" | "PROVIDER_SCOPE" | "UNRESOLVED_MODEL" | "BATCH_CONFLICT"
  | "INVALID_INPUT" | "HOST_UNAVAILABLE" | "ABORTED";
export interface SwarmRuntimeFailure {
  ok: false;
  code: RuntimeCode;
  latestTask?: SwarmBoardError["latestTask"];
  authoritativeCapacity?: SwarmAuthoritativeCapacity;
}

function fail(code: RuntimeCode): SwarmRuntimeFailure {
  return { ok: false, code };
}

function inputFailure(issues: readonly { code: string; message: string }[]) {
  if (issues.some(issue => issue.message === "SENSITIVE_CONTENT_REJECTED")) return fail("SENSITIVE_CONTENT_REJECTED");
  return fail(issues.some(issue => issue.code === "too_big") ? "PAYLOAD_TOO_LARGE" : "INVALID_INPUT");
}

type CapacityScope = Omit<SwarmCapacityInput, "reservations" | "currentGeneration" | "nowMs">;
interface RootView extends CapacityScope {
  localServerId: string;
  workspaceId: string | null;
  root: LiveSwarmContext["root"];
  catalog: ProviderCatalogReadResult;
  watchdogAgents: SwarmWatchdogAgent[];
  liveAgentsById: Map<string, SwarmLiveAgent>;
  depthOverflowAgentIds: readonly string[];
  providerScopeLimited: boolean;
  pendingWakeupAgentIds: ReadonlySet<string>;
}
type DiscoveredRoot = LiveSwarmContext & { teamSyncFingerprint?: string };
type PreparedRoot = {
  context: LiveSwarmContext;
  catalog: ProviderCatalogReadResult;
  members: Map<string, ResolvedTeamMember>;
  view: RootView;
  configGeneration: string;
  current: boolean;
  workspaceId?: string;
};
type PlanTask = ExpandedSwarmTask & { parentTaskId: string | null; workspaceId: string | null };
type NativeCreate = Extract<SwarmNativeDispatchSpec, { kind: "worktree" | "create" }>;
export type SwarmDispatch = NativeCreate & {
  reservationId: string;
  expiresAtMs: number;
  subscribeAgentParams: { agentId: string };
};

function rootKey(serverId: string, rootCommanderId: string) {
  return JSON.stringify([serverId, rootCommanderId]);
}

function activeTask(task: SwarmTask) {
  return task.status !== "done" && task.status !== "failed";
}

function taskSummary(task: SwarmTask, workspaceId = task.workspaceId): WorkspaceSwarmTaskSummary {
  const { taskId, roleId, parentTaskId, ownerAgentId, status, isolation, integrationStatus,
    allowLeadSpawn, updatedAtMs, version, dependsOn } = task;
  return {
    taskId, roleId, parentTaskId, title: sanitizeSwarmText(task.title, 160), ownerAgentId,
    ownerRoleId: ownerAgentId ? roleId : null, status, isolation, workspaceId, branchName: task.branchName ?? null,
    dependsOn, allowLeadSpawn, integrationStatus, updatedAtMs, version,
    waitingOn: task.waitingOn.length ? sanitizeSwarmText(task.waitingOn.join(", "), 300) : null,
  };
}

function generation(
  context: LiveSwarmContext, catalog: ProviderCatalogReadResult, teamSyncFingerprint: string, swarm = context.swarm,
) {
  return computeSwarmGeneration({
    ...swarm, presetId: context.team.presetId, teamSyncFingerprint, catalogVersion: catalog.version ?? null,
  });
}

function capacityInput(view: RootView, state: SwarmRootRuntimeState, nowMs: number): SwarmCapacityInput {
  return {
    rootCommanderId: state.rootCommanderId, localServerId: state.serverId, currentGeneration: state.runGeneration,
    agents: view.agents, roleCaps: view.roleCaps, totalCap: view.totalCap, reservations: state.reservations, nowMs,
    capacityKnown: view.capacityKnown && state.reconciled && state.board.status === "active",
    pendingWakeupAgentIds: view.pendingWakeupAgentIds, liveAgentsById: view.liveAgentsById,
  };
}

function taskWorkspaces(context: LiveSwarmContext, state: SwarmRootRuntimeState) {
  const workspaces = new Map<string, string>();
  for (const ticket of state.reservations) {
    if (ticket.runId !== state.board.runId || ticket.status !== "bound" || !ticket.boundAgentId) continue;
    const workspaceId = context.liveAgentsById.get(ticket.boundAgentId)?.workspaceId;
    if (workspaceId) workspaces.set(ticket.taskId, workspaceId);
  }
  return workspaces;
}

// An unused ticket is never proof of creation, even if the labels were copied verbatim.
function verifiedLiveAgents(state: SwarmRootRuntimeState, context: LiveSwarmContext) {
  const liveAgentsById = new Map<string, SwarmLiveAgent>();
  for (const [agentId, live] of context.liveAgentsById) {
    const binding = resolveSwarmBinding(state, agentId, context.agentsById, context.swarm.maxDepth);
    if (!binding) continue;
    if (binding.task.isolation === "worktree" && binding.task.status === "pending") {
      const ticket = state.reservations.find(item => item.dispatchId === live.dispatchId);
      if (ticket?.status === "reserved" &&
          (!live.workspaceProvenanceVerified || live.branchName !== ticket.targetBranchName)) continue;
    }
    liveAgentsById.set(agentId, { ...live, taskAttempt: binding.task.attempt });
  }
  return liveAgentsById;
}

function reconcileLedger(
  state: SwarmRootRuntimeState, liveAgentsById: ReadonlyMap<string, SwarmLiveAgent>, nowMs: number,
) {
  return reconcileSwarmReservations(state.reservations, {
    liveAgentsById, currentGeneration: state.runGeneration, nowMs,
  });
}

function hookSignal(lifetime: AbortSignal, request?: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (lifetime.aborted || request?.aborted) abort();
  else {
    lifetime.addEventListener("abort", abort, { once: true });
    request?.addEventListener("abort", abort, { once: true });
  }
  return {
    signal: controller.signal,
    release() {
      lifetime.removeEventListener("abort", abort);
      request?.removeEventListener("abort", abort);
    },
  };
}

// The workspace lookup is a host call. Finish it before taking the Root lock,
// then check the result against the current ticket when binding or consuming.
async function readTargetBranch(
  paseo: HostPaseoApi, workspaceId: string, ticket: SwarmReservation, signal: AbortSignal,
) {
  if (workspaceId === ticket.workspaceId && !ticket.targetBranchName) return null;
  if (!ticket.targetBranchName || workspaceId === ticket.workspaceId) throw new Error("Invalid Swarm workspace");
  const workspace = await boundedRead(() => paseo.workspaces.ref(workspaceId).refresh(), signal, 1000);
  if (!workspace || workspace.id !== workspaceId || workspace.workspaceKind !== "worktree" ||
      workspace.parentWorkspaceId !== ticket.workspaceId ||
      workspace.branch !== ticket.targetBranchName) throw new Error("Invalid Swarm worktree");
  return workspace.branch;
}

function stageOpenBinding(
  state: SwarmRootRuntimeState, ticket: SwarmReservation, request: SwarmOpenRequest,
  parent: SwarmScopeAgentRecord, branchName: string | null, nowMs: number,
  liveAgentsById: ReadonlyMap<string, SwarmLiveAgent>,
) {
  const { workspaceId, provider, agentId } = request;
  const identity = resolveSessionIdentity(request);
  const markers = parseSwarmAgentMarkers(request.labels, request.metadata);
  const task = state.board.tasks.find(item => item.taskId === ticket.taskId);
  if (state.board.status !== "active" || ticket.status !== "reserved" || !task || task.status !== "pending" ||
      task.ownerAgentId || !workspaceId || !provider?.trim() || identity.kind !== "team-member" || !identity.roleId ||
      ticket.parentAgentId !== parent.id || ticket.workspaceId !== parent.workspaceId ||
      (ticket.targetBranchName && ticket.targetBranchName !== branchName) ||
      (ticket.createNonce ?? null) !== markers.createNonce) return;
  const consumedAtMs = ticket.consumedAtMs ?? nowMs;
  const bound = bindSwarmReservation(state.reservations, {
    dispatchId: ticket.dispatchId, agentId, parentAgentId: parent.id, roleId: identity.roleId,
    generation: state.runGeneration, rootCommanderId: state.rootCommanderId, taskAttempt: task.attempt,
    provider, workspaceId, branchName, workspaceProvenanceVerified: branchName != null,
    createNonce: markers.createNonce, nowMs, liveAgentsById,
  });
  if (!bound.ok) return;
  return {
    ...bound.reservation, consumedAtMs, consumedWorkspaceId: ticket.consumedWorkspaceId ?? workspaceId, updatedAtMs: nowMs,
  };
}

function resolveActor(context: LiveSwarmContext, state: SwarmRootRuntimeState, capabilities?: SessionCapabilitiesSummary) {
  const { member, swarm, tree } = context;
  const { board } = state;
  const { taskId, dispatchId } = member.markers;
  const task = board.tasks.find(item => item.taskId === taskId);
  const lead = member.depth === 1 && swarm.maxDepth === 2 && task?.ownerAgentId === member.agentId &&
    task.roleId === member.roleId && task.allowLeadSpawn && !task.parentTaskId &&
    (task.status === "claimed" || task.status === "in_progress") && !tree.frozenBranchAgentIds.has(member.agentId);
  const hasNativeCreate = capabilities?.tools === true && !capabilities.disabledTools.includes("create_agent");
  // The tree is discovered before loading the board. Grant Lead authority only
  // from the current CAS snapshot, never from a caller-supplied Lead flag.
  const resolved = resolveSwarmCapabilities({
    roleKind: lead ? "lead" : member.roleKind, maxDepth: swarm.maxDepth, swarmActive: swarm.active,
    hasNativeCreate, isReadOnlyRole: false, allowLeadSpawn: lead,
  });
  const actor = buildSwarmActorFromContext({ ...context, capabilities: resolved }, {
    runId: board.runId, generation: board.generation, leadTaskId: lead ? taskId! : undefined,
  });
  if (member.depth === 0) return actor;
  const ticket = state.reservations.find(item => item.dispatchId === dispatchId && item.runId === board.runId);
  const binding = resolveSwarmBinding(state, actor.agentId, context.agentsById, swarm.maxDepth);
  if (!binding || (ticket && (ticket.boundAgentId !== actor.agentId || ticket.status !== "bound"))) actor.bound = false;
  return actor;
}

function expandTasks(input: SwarmPlanToolInput, actor: SwarmActor, context: LiveSwarmContext): PlanTask[] {
  const { fanout, tasks, goal } = input;
  const parentTaskId = actor.leadTaskId ?? null;
  const workspace = context.member.workspaceId ?? context.root.workspaceId ?? null;
  let expanded: ExpandedSwarmTask[];
  if (fanout) {
    const { targets, baseBranch, parentTaskId: parent, ...common } = fanout;
    if (parent && parent !== parentTaskId) throw new Error("Invalid task parent");
    expanded = expandSwarmPlanInput({ fanout: {
      ...common, baseRef: baseBranch, slices: targets.map(scope => ({ label: scope, scope })),
    } });
  } else {
    expanded = expandSwarmPlanInput({ tasks: tasks!.map(({ baseBranch, parentTaskId: parent, ...task }) => {
      if (parent && parent !== parentTaskId) throw new Error("Invalid task parent");
      return { ...task, baseRef: baseBranch };
    }) });
  }
  return expanded.map(task => ({
    ...task, roleId: task.roleId.toLowerCase(), goal: goal ? goal + "\n" + task.goal : task.goal,
    parentTaskId, workspaceId: task.isolation === "inherit" ? workspace : null,
  }));
}

function planFingerprint(input: SwarmPlanToolInput) {
  return "plan:" + createHash("sha256").update(serializeSwarmPlanRequest(input)).digest("hex");
}

function replayPlan(
  view: RootView, state: SwarmRootRuntimeState, prior: SwarmOperationReceipt, input: SwarmPlanToolInput, nowMs: number,
) {
  if (!prior.plan || prior.fingerprint !== planFingerprint(input)) return fail("OPERATION_ID_CONFLICT");
  const { board } = state;
  // Show the current scan's bindings and timeouts without publishing a ledger
  // or opening the cold-start fence for the next writer.
  const reservations = reconcileLedger(state, view.liveAgentsById, nowMs);
  const projected = { ...state, reservations: [...reservations], reconciled: true };
  const { taskIds, ticketIds, branchNames } = prior.plan;
  const tickets = new Set(ticketIds);
  const existingReservations = reservations.filter(item =>
    item.runId === board.runId && item.parentAgentId === prior.agentId && tickets.has(item.dispatchId)
  ).map(({ dispatchId, taskId, status, expiresAtMs, boundAgentId, taskAttempt, consumedAtMs }) => ({
    dispatchId, taskId, status, expiresAtMs, boundAgentId, taskAttempt, consumed: consumedAtMs != null,
  }));
  const tasks = taskIds.map((taskId, index) => ({
    ...taskSummary(board.tasks.find(task => task.taskId === taskId)!), branchName: branchNames[index],
  }));
  return {
    ok: true as const, runId: board.runId, generation: board.generation, revision: prior.revision,
    status: board.status, replayed: true, dispatches: [] as SwarmDispatch[], existingReservations, tasks,
    authoritativeCapacity: computeSwarmAuthoritativeCapacity(capacityInput(view, projected, nowMs)),
  };
}

function stagePlan(
  root: PreparedRoot, state: SwarmRootRuntimeState, actor: SwarmActor, input: SwarmPlanToolInput, nowMs: number,
) {
  const { context, members, view } = root;
  const { board } = state;
  const depth = actor.leadTaskId ? 2 : 1;
  const capacity = capacityInput(view, state, nowMs);
  if (board.status !== "active") return fail("RUN_DRAINING");
  if (Object.keys(board.planOperationDigests ?? {}).length >= MAX_SWARM_PLAN_OPERATION_DIGESTS) {
    return fail("PLAN_IDEMPOTENCY_LIMIT_REACHED");
  }
  let tasks: PlanTask[];
  try {
    tasks = expandTasks(input, actor, context);
  } catch {
    return fail("INVALID_INPUT");
  }
  const replacements = new Set<string>();
  const replans = new Set<string>();
  if (tasks.some(task => task.allowLeadSpawn) && (depth === 2 || context.swarm.maxDepth === 1)) return fail("DEPTH_EXCEEDED");
  const graph = new Map(board.tasks.map(task => [task.taskId, task.dependsOn]));
  const incoming = new Set(tasks.map(task => task.taskId));
  for (const task of board.tasks) {
    if (!incoming.has(task.taskId) || task.status !== "pending" || task.ownerAgentId) continue;
    const tickets = state.reservations.filter(ticket => ticket.runId === board.runId && ticket.taskId === task.taskId);
    if (tickets.some(ticket => ticket.status === "reserved" || ticket.status === "bound")) continue;
    replacements.add(task.taskId);
    if (task.attempt === 1 || tickets.some(ticket => (ticket.taskAttempt ?? 1) === task.attempt)) replans.add(task.taskId);
  }
  if (!validateSwarmTaskDag(new Set(graph.keys()), graph, tasks, replacements).ok) return fail("UNMET_DEPENDENCY");
  // A Helper inheriting its Lead's worktree writes into the same directory.
  const workspaces = taskWorkspaces(context, state);
  const active = board.tasks.filter(task => activeTask(task) && !replacements.has(task.taskId)).map(task => ({
    ...task, workspaceId: workspaces.get(task.taskId) ?? task.workspaceId,
  }));
  const { conflicts } = analyzeSwarmBatchConflicts(active, tasks);
  if (conflicts.length) return fail("BATCH_CONFLICT");

  const requests: SwarmReservationRequest[] = [];
  const native: NativeCreate[] = [];
  const copies = new Map<string, number>();
  for (const task of tasks) {
    const previous = board.tasks.find(item => item.taskId === task.taskId);
    const member = members.get(task.roleId);
    if (!member) return fail("ROLE_MISMATCH");
    const dispatchId = randomUUID();
    const copyIndex = (copies.get(task.roleId) ?? 0) + 1;
    copies.set(task.roleId, copyIndex);
    const spec = buildSwarmNativeDispatchSpec({
      task, resolvedMember: member, presetId: context.team.presetId, runId: board.runId, dispatchId, depth,
      parentTaskId: actor.leadTaskId, leadAuthorized: depth === 1 && context.swarm.maxDepth === 2, copyIndex,
    });
    if (!spec.ok) return fail(spec.reason === "root-qa-required" ? "FORBIDDEN_ROLE" : "UNRESOLVED_MODEL");
    if (spec.kind === "reuse") return fail("INVALID_INPUT");
    if (detectSensitiveSwarmSecret(JSON.stringify(spec))) return fail("SENSITIVE_CONTENT_REJECTED");
    if (spec.kind === "worktree") task.branchName = spec.createWorkspaceParams.branchName;
    if (task.allowLeadSpawn && !spec.createAgentParams.labels[SWARM_LABEL_KEYS.lead]) return fail("FORBIDDEN_ROLE");
    spec.createAgentParams.labels[SWARM_ROOT_LABEL] = board.rootCommanderId;
    spec.createAgentParams.labels[SWARM_GENERATION_LABEL] = String(board.generation);
    native.push(spec);
    requests.push({
      dispatchId, runId: board.runId, taskId: task.taskId, rootCommanderId: board.rootCommanderId,
      parentAgentId: actor.agentId, roleId: task.roleId, targetProvider: member.member.provider,
      workspaceId: context.member.workspaceId ?? context.root.workspaceId ?? context.rootCommanderId,
      isReuse: false, depth, generation: board.generation, taskAttempt: previous ? previous.attempt + Number(replans.has(task.taskId)) : 1,
      ...(spec.kind === "worktree" ? { targetBranchName: spec.createWorkspaceParams.branchName } :
        { targetWorkspaceId: task.workspaceId }),
    });
  }

  const registered = registerSwarmTasks(board, {
    actor, operationId: input.operationId, tasks, nowMs, reassignTaskIds: replacements, replanTaskIds: replans,
    plan: { fingerprint: planFingerprint(input), ticketIds: requests.map(request => request.dispatchId) },
  });
  if (!registered.ok) return registered;
  const batch = reserveSwarmSlots(state.reservations, requests, capacity, nowMs);
  if (batch.granted.length !== tasks.length) {
    return { ...fail("CAPACITY_EXCEEDED"), authoritativeCapacity: computeSwarmAuthoritativeCapacity(capacity) };
  }
  const reservations = batch.ledger;
  const dispatches: SwarmDispatch[] = [];
  for (const spec of native) {
    const ticket = reservations.find(item => item.dispatchId === spec.dispatchId);
    if (!ticket || ticket.status !== "reserved" || resolveSwarmReservationDeadline(ticket, nowMs).expired || board.status !== "active") continue;
    dispatches.push({
      ...spec, reservationId: ticket.dispatchId, expiresAtMs: ticket.expiresAtMs,
      subscribeAgentParams: { agentId: "$createdAgentId" },
    });
  }
  const selected = new Set(tasks.map(task => task.taskId));
  return {
    ok: true as const, board: registered.board, reservations,
    result: {
      ok: true as const, runId: board.runId, generation: board.generation, revision: registered.board.revision,
      status: board.status, replayed: false, dispatches, existingReservations: [],
      tasks: registered.board.tasks.filter(task => selected.has(task.taskId)).map(task => taskSummary(task)),
      authoritativeCapacity: computeSwarmAuthoritativeCapacity({ ...capacity, reservations }),
    },
  };
}

function visibleTask(actor: SwarmActor, taskId: string | null, task: SwarmTask) {
  return actor.agentId === actor.rootCommanderId || task.taskId === taskId ||
    (!!actor.leadTaskId && task.parentTaskId === actor.leadTaskId);
}

function readBoard(context: LiveSwarmContext, board: SwarmBoard, actor: SwarmActor, input: SwarmBoardInput) {
  const { sinceRevision, limit, includeCompleted } = input;
  const view = readSwarmBoardView(board, { actor, sinceRevision, limit, includeCompleted });
  if (!view.ok) return view;
  const visible = board.tasks.filter(task => visibleTask(actor, context.member.markers.taskId, task));
  const taskIds = new Set(visible.map(task => task.taskId));
  const keys = new Set(visible.flatMap(task => task.contractRefs.map(ref => ref.contractKey)));
  const commander = actor.agentId === actor.rootCommanderId;
  return {
    ...view, runId: board.runId, generation: board.generation,
    tasks: view.tasks.filter(task => taskIds.has(task.taskId)).map(task => ({
      ...taskSummary(task), goal: task.goal, writePaths: task.writePaths, resources: task.resources,
      attempt: task.attempt, progressNote: task.progressNote, evidence: task.evidence, blocker: task.blocker,
      contractRefs: task.contractRefs, needsContractReview: task.needsContractReview,
    })),
    readyTaskIds: view.readyTaskIds.filter(id => taskIds.has(id)),
    messages: view.messages.filter(item => commander || !item.taskId || taskIds.has(item.taskId) ||
      item.toAgentIds.includes(actor.agentId) || (item.toRoleIds.includes(actor.roleId) &&
        (item.authorAgentId === actor.rootCommanderId || item.authorAgentId === context.member.parentAgentId))),
    contracts: view.contracts.filter(item => commander || keys.has(item.contractKey) || (item.taskId && taskIds.has(item.taskId))),
  };
}

function ownerExited(context: LiveSwarmContext, task?: SwarmTask) {
  if (!task?.ownerAgentId) return false;
  const owner = context.directory.get(task.ownerAgentId);
  return !owner || !!owner.archived || !!owner.archivedAt || ["closed", "archived", "error", "errored"].includes(owner.status);
}

function boardWrite(
  context: LiveSwarmContext, board: SwarmBoard, actor: SwarmActor, input: SwarmBoardInput, nowMs: number,
): SwarmBoardWriteResult | SwarmRuntimeFailure {
  const { action, summary, contractKey, integrationStatus } = input;
  const commander = actor.agentId === actor.rootCommanderId;
  const ownTask = context.member.markers.taskId;
  const taskId = input.taskId ?? (!commander && action === "post" ? ownTask : undefined) ?? undefined;
  const task = board.tasks.find(item => item.taskId === taskId);
  const write = { actor, operationId: input.operationId!, nowMs };
  const target = { taskId: taskId!, expectedVersion: input.expectedVersion! };
  if (!commander && taskId && (!task || !visibleTask(actor, ownTask, task))) return fail("FORBIDDEN_ROLE");
  if (taskId && !task) return fail("TASK_NOT_FOUND");
  switch (action) {
    case "claim":
      if (commander || taskId !== ownTask) return fail("FORBIDDEN_ROLE");
      return claimSwarmTask(board, { ...write, ...target });
    case "update":
      if (commander ? board.status !== "draining" || input.status !== "failed" || !ownerExited(context, task)
        : taskId !== ownTask) return fail("FORBIDDEN_ROLE");
      return updateSwarmTask(board, {
        ...(commander && { confirmedOwnerExited: true }),
        ...write, ...target, attempt: input.attempt, status: input.status!, progressNote: summary,
        waitingOn: input.waitingOn, evidence: input.evidence ?? (input.status === "done" ? summary : undefined),
        blocker: input.blocker,
      });
    case "post": {
      const { toAgentId, toRoleId } = input;
      if (!commander) {
        if (!task || (taskId === ownTask && task.ownerAgentId !== actor.agentId)) return fail("FORBIDDEN_ROLE");
        const recipients = [...context.tree.nodesById.values()].filter(node => node.agentId === context.member.parentAgentId ||
          (actor.leadTaskId && node.parentAgentId === actor.agentId && node.markers.runId === board.runId &&
            board.tasks.some(child => child.parentTaskId === actor.leadTaskId && child.ownerAgentId === node.agentId)));
        if ((toAgentId && !recipients.some(node => node.agentId === toAgentId)) ||
            (toRoleId && !recipients.some(node => (node.roleId ?? "commander") === toRoleId))) return fail("FORBIDDEN_ROLE");
      }
      const body = input.contractValue ?? input.body ?? summary!;
      const result = postSwarmMessage(board, {
        ...write, kind: input.messageKind!, taskId, body, summary: summary ?? sanitizeSwarmText(body, 300),
        contractKey, breaking: input.breaking, toAgentIds: toAgentId ? [toAgentId] : [], toRoleIds: toRoleId ? [toRoleId] : [],
      });
      if (result.ok && !result.replayed && input.expectedVersion !== (task?.version ?? board.revision)) {
        return fail("VERSION_CONFLICT");
      }
      return result;
    }
    case "resolve": {
      if (!commander && !actor.leadTaskId) return fail("FORBIDDEN_ROLE");
      const kind = input.resolution ?? (contractKey ? "accept_contract" : integrationStatus ? "set_integration_status" : "unblock_task");
      if (kind === "accept_contract") {
        return resolveSwarmItem(board, { ...write, resolution: { kind, contractKey: contractKey!, version: input.expectedVersion! } });
      }
      if (!commander && task?.parentTaskId !== actor.leadTaskId) return fail("FORBIDDEN_ROLE");
      if (kind === "reassign_task") {
        return resolveSwarmItem(board, { ...write, resolution: { kind, ...target, ownerExited: ownerExited(context, task) } });
      }
      if (kind === "set_integration_status") {
        return resolveSwarmItem(board, { ...write, resolution: { kind, ...target, integrationStatus: integrationStatus! } });
      }
      return resolveSwarmItem(board, { ...write, resolution: { kind, ...target } });
    }
    default:
      return fail("INVALID_INPUT");
  }
}

function boardResult(board: SwarmBoard, replayed: boolean) {
  const { runId, generation, revision, status } = board;
  return { ok: true as const, runId, generation, revision, status, replayed };
}

type UpdateListener = (event: SwarmUpdatesEvent) => void;
type UpdateFilter = { serverId?: string; workspaceId?: string; rootCommanderId?: string };

export class SwarmRuntimeService {
  private readonly options: SwarmRuntimeServiceOptions;
  private readonly store: SwarmStore;
  private readonly watchdog: SwarmWatchdogScheduler;
  private readonly now: () => number;
  private readonly views = new Map<string, RootView>();
  private readonly pendingOpenViews = new Map<string,
    { view: RootView; scanSeq: number } | { rollbackWorkspaceId: string | null }>();
  private readonly listeners = new Set<{ filter: UpdateFilter; listener: UpdateListener }>();
  private readonly unsubscribeStore: () => void;
  private readonly unsubscribeWatchdog: () => void;
  private disposed = false;
  private readonly disposeController = new AbortController();
  private readonly lastCommittedScanSeq = new Map<string, number>();
  private readonly inFlightScansByRoot = new Map<string, number>();
  private settingsSeq = 0;
  private pruning?: Promise<number>;

  constructor(options: SwarmRuntimeServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.store = options.store ?? new SwarmStore({
      directory: options.directory, paseoHome: options.paseoHome ?? process.env.PASEO_HOME ?? join(options.homeDir, ".paseo"),
      now: this.now,
    });
    this.watchdog = options.watchdog ?? new SwarmWatchdogScheduler({
      now: this.now,
      // At the instant of expiry the timer must still be allowed to run its drain callback.
      isEnabled: () => this.isReady(),
      expiresAtMs: () => {
        const settings = this.options.getSettings();
        const swarm = resolveSwarmModeState(settings.swarmMode, this.now());
        return settings.enabled && swarm.enabled ? swarm.expiresAt : null;
      },
      evaluateRoot: async (key, nowMs) => {
        const view = this.views.get(key);
        if (!view) return null;
        const state = this.store.getState(view.localServerId, view.rootCommanderId);
        if (!state || state.corrupted || state.board.status !== "active") return null;
        if (!this.enabled()) {
          await this.loadRun(state.serverId, state.rootCommanderId);
          return null;
        }
        return this.evaluate(state, view, nowMs);
      },
    });
    this.unsubscribeStore = this.store.subscribe(event => {
      const state = this.store.getState(event.serverId, event.rootCommanderId);
      if (!state) return;
      // The store publishes under the Root lock before saveState resolves.
      // Pair the first binding event with its own scan, never an in-flight write.
      let rollbackWorkspaceId: string | null = null;
      if (event.reason === "capacity") {
        const key = rootKey(event.serverId, event.rootCommanderId);
        const pending = this.pendingOpenViews.get(key);
        if (pending && "view" in pending) {
          this.views.set(key, pending.view);
          this.lastCommittedScanSeq.set(key, pending.scanSeq);
        } else if (pending) {
          rollbackWorkspaceId = pending.rollbackWorkspaceId;
        }
      }
      this.emit(state, event.reason, rollbackWorkspaceId);
      if ((event.reason === "lifecycle" || event.reason === "reset") && event.status !== "draining" &&
          this.enabled() && !this.pruning) {
        this.pruning = this.pruneExpired(this.now(), 32).catch(() => 0).finally(() => { this.pruning = undefined; });
      }
    });
    this.unsubscribeWatchdog = this.watchdog.subscribe(({ rootKey }) => {
      const view = this.views.get(rootKey);
      const state = view && this.store.getState(view.localServerId, view.rootCommanderId);
      if (state) this.emit(state, "watchdog");
    });
  }

  isReady() {
    return !this.disposed && this.options.isReady();
  }

  private enabled() {
    if (!this.isReady()) return false;
    const settings = this.options.getSettings();
    return settings.enabled && resolveSwarmModeState(settings.swarmMode, this.now()).active;
  }

  get signal() {
    return this.disposeController.signal;
  }

  async ensureRootProtectionLoaded(serverId: string, rootCommanderId: string) {
    try {
      const state = await this.store.ensureLoaded(serverId, rootCommanderId, { readOnly: true });
      if (!state?.corrupted && !this.disposed) return { ok: true as const, state };
    } catch {
      // An unreadable snapshot cannot prove that a candidate is safe to archive.
    }
    return { ok: false as const, failClosed: true as const };
  }

  loadRun(serverId: string, rootCommanderId: string) {
    return this.store.withRootLock(serverId, rootCommanderId, async () => {
      const state = await this.store.ensureLoaded(serverId, rootCommanderId, { readOnly: !this.enabled() });
      if (!state || state.corrupted || state.board.status !== "active" || !this.isReady() || this.enabled()) return state;
      const drained = await this.store.markDraining(serverId, rootCommanderId);
      if (!drained.ok) throw new Error(drained.code);
      return drained.state;
    });
  }

  private captureScanRollback(key: string, rollbackWorkspaceId: string | null) {
    const previousView = this.views.get(key);
    const previousScanSeq = this.lastCommittedScanSeq.get(key);
    return () => {
      if (previousView) this.views.set(key, previousView);
      else this.views.delete(key);
      if (previousScanSeq != null) this.lastCommittedScanSeq.set(key, previousScanSeq);
      else this.lastCommittedScanSeq.delete(key);
      // A cold rollback has no previous view or persisted Root workspace.
      // Keep the verified scope until subscribers receive this event.
      this.pendingOpenViews.set(key, { rollbackWorkspaceId });
    };
  }

  async authorizeCreateBefore(
    paseo: HostPaseoApi, request: SwarmCreateRequest, requestSignal?: AbortSignal,
  ): Promise<SwarmCreateRequest> {
    if (!hasSwarmMarkers(request)) return request;
    const stripped = stripSwarmMarkers(request);
    const { signal, release } = hookSignal(this.signal, requestSignal);
    const current = () => !signal.aborted && this.enabled();
    try {
      if (!current() || !request.config.provider?.trim() || !request.workspaceId) return stripped;
      const { labels, metadata } = request;
      const markers = parseSwarmAgentMarkers(labels, metadata);
      const { runId, dispatchId, taskId, declaredDepth } = markers;
      if (!runId || !dispatchId || !taskId || markers.createNonce || !declaredDepth) return stripped;
      const field = (key: string) => readLabelValue(labels, key) ?? metadata?.[key];
      if (!consistentSwarmMarkers(request)) return stripped;
      const rootId = field(SWARM_ROOT_LABEL);
      if (typeof rootId !== "string") return stripped;
      const serverId = swarmServerId(paseo, rootId);
      if (!serverId) return stripped;
      const loaded = await this.store.ensureLoaded(serverId, rootId);
      if (!loaded || loaded.corrupted) return stripped;
      const prior = loaded.reservations.find(item => item.dispatchId === dispatchId);
      if (!prior) return stripped;
      const context = await this.discover(paseo, { id: prior.parentAgentId }, { signal });
      if (!context.ok || context.localServerId !== serverId || context.rootCommanderId !== rootId) return stripped;
      const chain = new Map<string, SwarmScopeAgentRecord>(context.directory);
      if (!await verifySwarmRootAncestors(paseo, context.root, chain, serverId, signal, [prior.parentAgentId])) return stripped;
      const branchName = await readTargetBranch(paseo, request.workspaceId, prior, signal);
      const key = rootKey(serverId, rootId);
      const { view: verifiedView } = this.prepareView(context);
      verifiedView.liveAgentsById = verifiedLiveAgents(loaded, context);
      return await this.store.withRootLock(serverId, rootId, async () => {
        const state = this.store.getState(serverId, rootId);
        if (!current() || !state || state.corrupted || state.board.status !== "active" || state.board.runId !== runId ||
            (this.lastCommittedScanSeq.get(key) ?? 0) > context.scanSeq ||
            !resolveEffectiveTeamConfig({ ...context.root, settings: this.options.getSettings(), homeDir: this.options.homeDir }).enabled) {
          return stripped;
        }
        const ticket = state.reservations.find(item => item.dispatchId === dispatchId);
        const task = state.board.tasks.find(item => item.taskId === taskId);
        const identity = resolveSessionIdentity({ ...request, parentAgentId: request.parentAgentId ?? prior.parentAgentId });
        const generation = field(SWARM_GENERATION_LABEL);
        if (!ticket || ticket.runId !== runId || ticket.taskId !== taskId || ticket.generation !== state.runGeneration ||
            generation !== String(ticket.generation) || ticket.depth !== declaredDepth ||
            ticket.parentAgentId !== identity.parentAgentId || (identity.parentServerId && identity.parentServerId !== serverId) ||
            (metadata?.[PARENT_AGENT_ID_LABEL] && metadata[PARENT_AGENT_ID_LABEL] !== ticket.parentAgentId) ||
            identity.kind !== "team-member" || ticket.roleId !== identity.roleId ||
            (metadata?.[METADATA_KEYS.roleId] && metadata[METADATA_KEYS.roleId] !== ticket.roleId) ||
            !task || task.roleId !== ticket.roleId || task.status !== "pending" || task.attempt !== (ticket.taskAttempt ?? 1) ||
            task.allowLeadSpawn !== markers.leadFlag || context.member.workspaceId !== ticket.workspaceId) return stripped;
        if (ticket.depth === 2) {
          const parent = resolveActor(context, state, this.options.getAgentCapabilities?.(ticket.parentAgentId));
          if (!parent.bound || !parent.leadTaskId || parent.leadTaskId !== task.parentTaskId) return stripped;
        }
        const nowMs = Math.max(this.now(), state.updatedAtMs);
        if (state !== loaded) verifiedView.liveAgentsById = verifiedLiveAgents(state, context);
        const ledger = reconcileLedger(state, verifiedView.liveAgentsById, nowMs);
        const createNonce = randomUUID();
        const consumed = consumeSwarmReservation(ledger, {
          dispatchId, nowMs, createNonce, provider: request.config.provider,
          workspaceId: request.workspaceId, branchName, workspaceProvenanceVerified: branchName != null,
        });
        if (!current() || (!consumed.ok && ledger.every((item, i) => item === state.reservations[i]))) return stripped;
        const rollbackScan = this.captureScanRollback(key, verifiedView.workspaceId);
        const saved = await this.store.saveState(state, {
          reservations: consumed.ledger, markReconciled: true,
          shouldCommit: () => current() && (!consumed.ok || this.now() < ticket.expiresAtMs),
          beforePublish: () => {
            this.views.set(key, verifiedView);
            this.lastCommittedScanSeq.set(key, context.scanSeq);
          },
        });
        if (!saved.ok) {
          if (saved.committedOnDisk) {
            console.warn("Swarm create rollback failed. Retained committed reservations.", saved.code);
          }
          return stripped;
        }
        if (!current()) {
          try {
            const restored = await this.store.restoreState(saved.state, state, { beforePublish: rollbackScan })
              .catch(() => fail("WRITE_FAILED"));
            if (!restored.ok) console.warn("Swarm create rollback failed. Retained committed reservations.", restored.code);
          } finally {
            this.pendingOpenViews.delete(key);
          }
          return stripped;
        }
        if (!consumed.ok) return stripped;
        return { ...request, metadata: { ...metadata, [SWARM_METADATA_KEYS.createNonce]: createNonce } };
      });
    } catch {
      return stripped;
    } finally {
      release();
    }
  }

  async authorizeOpenBefore(
    paseo: HostPaseoApi, request: SwarmOpenRequest, { root, parent, maxDepth, signal: requestSignal, openSeq }: SwarmOpenContext,
  ): Promise<SwarmOpenAuthorization> {
    const denied = { authorized: false } as const;
    const { agentId, labels, metadata, workspaceId } = request;
    const { signal, release } = hookSignal(this.signal, requestSignal);
    const current = () => this.isReady() && !signal.aborted &&
      (openSeq == null || this.options.getOpenSeq?.(agentId) === openSeq);
    try {
      if (!current() || request.purpose !== "interactive" || request.background || !workspaceId) return denied;
      const { runId, dispatchId } = parseSwarmAgentMarkers(labels, metadata);
      const serverId = swarmServerId(paseo, root.id);
      if (!runId || !dispatchId || !serverId || swarmServerId(paseo, agentId) !== serverId ||
          swarmServerId(paseo, parent.id) !== serverId || !consistentSwarmMarkers(request)) return denied;
      const loaded = await this.store.ensureLoaded(serverId, root.id, { readOnly: !this.enabled() });
      if (!loaded || loaded.corrupted || loaded.board.runId !== runId) return denied;
      const prior = loaded.reservations.find(item => item.dispatchId === dispatchId);
      if (!prior || (prior.status !== "reserved" && prior.status !== "bound")) return denied;
      // A consumed SDK ticket can cross its deadline while this hook is in flight.
      // Only a real, independently verified directory row may attest to that creation.
      const scan = prior.status === "reserved" && (!loaded.reconciled || prior.consumedAtMs != null) && this.enabled()
        ? await this.discover(paseo, root, { signal, workspaceId: root.workspaceId ?? undefined }) : null;
      if (scan && !scan.ok) return denied;
      let branchName: string | null = null;
      if (prior.status === "reserved" && this.enabled()) {
        // Reuse the same workspace observation as reconciliation. Native opens
        // can precede the directory row, so they still need a direct lookup.
        const observed = scan?.liveAgentsById.get(agentId);
        if (observed?.workspaceProvenanceVerified != null && observed.dispatchId === dispatchId &&
            observed.workspaceId === workspaceId) {
          if (!observed.workspaceProvenanceVerified) return denied;
          branchName = observed.branchName ?? null;
        } else {
          branchName = await readTargetBranch(paseo, workspaceId, prior, signal);
        }
      }
      const member = {
        ...request, id: agentId, status: "initializing", parentAgentId: request.parentAgentId ?? parent.id,
      };
      const chain = new Map<string, SwarmScopeAgentRecord>(scan?.directory);
      chain.set(root.id, root);
      chain.set(parent.id, parent);
      chain.set(agentId, member);
      if (!await verifySwarmRootAncestors(paseo, root, chain, serverId, signal, [parent.id, agentId])) return denied;
      const prepared = scan ? await this.prepare(paseo, scan, { signal, workspaceId: root.workspaceId ?? undefined }) : null;
      return await this.store.withRootLock<SwarmOpenAuthorization>(serverId, root.id, async () => {
        const state = await this.loadRun(serverId, root.id);
        if (!current() || !state || state.corrupted || state.board.runId !== runId || state.board.status === "completed" ||
            !resolveEffectiveTeamConfig({ ...root, settings: this.options.getSettings(), homeDir: this.options.homeDir }).enabled) {
          return denied;
        }
        const ticket = state.reservations.find(item => item.dispatchId === dispatchId);
        if (!ticket || ticket.parentAgentId !== parent.id) return denied;
        if (ticket.status === "bound") {
          const binding = resolveSwarmBinding(state, agentId, chain, maxDepth);
          return binding ? { authorized: true, binding, status: state.board.status } : denied;
        }
        if (!this.enabled()) return denied;
        const key = rootKey(serverId, root.id);
        if (prepared && this.validateRoot(prepared, signal)) return denied;
        if (scan && (scan.localServerId !== serverId || scan.rootCommanderId !== root.id ||
            scan.scanSeq < (this.lastCommittedScanSeq.get(key) ?? 0))) return denied;
        if (!state.reconciled && !scan) return denied;
        const nowMs = Math.max(this.now(), state.updatedAtMs);
        const liveAgentsById = scan ? verifiedLiveAgents(state, scan) : new Map<string, SwarmLiveAgent>();
        const bound = stageOpenBinding(state, ticket, member, parent, branchName, nowMs, liveAgentsById);
        if (!bound) return denied;

        // On restart, reconcile the rest of the directory in the same commit.
        // The opening agent may not appear in agents.list until the hook returns.
        const ledger = state.reconciled ? state.reservations : reconcileLedger(state, liveAgentsById, nowMs);
        const reservations = ledger.map(item => item.dispatchId === dispatchId ? bound : item);
        const binding = resolveSwarmBinding({ ...state, reservations }, agentId, chain, maxDepth);
        if (!binding) return denied;
        const evidence = indexSwarmBindingEvidence(liveAgentsById);
        const shouldCommit = () => current() && this.enabled() &&
          !resolveSwarmReservationDeadline(ticket, this.now(), evidence).expired;
        if (!shouldCommit()) return denied;
        const rollbackScan = this.captureScanRollback(key, prepared?.view.workspaceId ?? root.workspaceId ?? null);
        if (prepared) this.pendingOpenViews.set(key, {
          view: { ...prepared.view, liveAgentsById }, scanSeq: prepared.context.scanSeq,
        });
        try {
          const saved = await this.store.saveState(state, { reservations, markReconciled: true, shouldCommit });
          if (!saved.ok) {
            if (saved.committedOnDisk) console.warn("Swarm open rollback failed. Retained committed binding.", saved.code);
            return denied;
          }
          if (current() && this.enabled()) return { authorized: true, binding, status: "active" };

          // Until the compensating rename succeeds the bound worker must remain
          // protected and its scan must still fence out older directory reads.
          const restored = await this.store.restoreState(saved.state, state, { beforePublish: rollbackScan })
            .catch(() => fail("WRITE_FAILED"));
          if (!restored.ok) console.warn("Swarm open rollback failed. Retained committed binding.", restored.code);
          return denied;
        } finally {
          this.pendingOpenViews.delete(key);
        }
      });
    } catch {
      return denied;
    } finally {
      release();
    }
  }

  // SDK creations can be recovered by a directory scan without an open
  // callback. Verify cross-workspace origin before the scan enters the lock.
  private async verifyRecoveryWorktrees(paseo: HostPaseoApi, context: LiveSwarmContext, signal: AbortSignal) {
    const { liveAgentsById, localServerId, rootCommanderId } = context;
    if (![...liveAgentsById.values()].some(agent => agent.createNonce)) return context;
    const state = await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: !this.enabled() });
    if (!state || state.corrupted) return context;
    const live = new Map(liveAgentsById);
    for (const ticket of state.reservations) {
      if (ticket.status !== "reserved" || !ticket.targetBranchName || !ticket.createNonce) continue;
      for (const [id, agent] of live) {
        if (agent.dispatchId !== ticket.dispatchId || agent.createNonce !== ticket.createNonce ||
            !agent.workspaceId || agent.workspaceId !== ticket.consumedWorkspaceId) continue;
        try {
          const branchName = await readTargetBranch(paseo, agent.workspaceId, ticket, signal);
          live.set(id, { ...agent, branchName, workspaceProvenanceVerified: true });
        } catch (error) {
          if (signal.aborted) throw error;
          // A missing or foreign worktree invalidates this candidate only.
          live.set(id, { ...agent, branchName: null, workspaceProvenanceVerified: false });
        }
      }
    }
    return { ...context, liveAgentsById: live };
  }

  private async discover(paseo: HostPaseoApi, caller: SwarmCaller, options: SwarmRootReadOptions) {
    if (!this.isReady()) return fail("SWARM_INACTIVE");
    const settings = this.options.getSettings();
    if (!settings.enabled) return fail("TEAM_DISABLED");
    if (caller.background || caller.archivedAt) return fail("FORBIDDEN_ROLE");
    const teamSyncFingerprint = computeTeamSyncFingerprint(settings);
    const context = await resolveLiveSwarmContext(paseo, {
      actorAgentId: caller.id, settings, homeDir: this.options.homeDir, nowMs: this.now(),
      signal: options.signal ?? this.signal,
      scanResult: options.scanResult,
    });
    if (!context.ok) {
      switch (context.code) {
        case "team-disabled": return fail("TEAM_DISABLED");
        case "depth-overflow": return fail("DEPTH_EXCEEDED");
        case "aborted": return fail("ABORTED");
        case "agent-list-unavailable": case "scan-truncated": case "server-id-unavailable": return fail("HOST_UNAVAILABLE");
        default: return fail("FORBIDDEN_ROLE");
      }
    }
    const rootMarkers = parseSwarmAgentMarkers(context.root.labels, context.root.metadata);
    if (rootMarkers.runId || rootMarkers.dispatchId ||
        (caller.parentAgentId && caller.parentAgentId !== context.agentsById.get(caller.id)?.parentAgentId) ||
        (caller.parentServerId && caller.parentServerId !== context.localServerId) ||
        (options.workspaceId && options.workspaceId !== context.root.workspaceId)) return fail("FORBIDDEN_ROLE");
    try {
      const verified = await this.verifyRecoveryWorktrees(paseo, context, options.signal ?? this.signal);
      return { ...verified, teamSyncFingerprint };
    } catch {
      return fail(options.signal?.aborted ? "ABORTED" : "HOST_UNAVAILABLE");
    }
  }

  private async prepare(paseo: HostPaseoApi, context: DiscoveredRoot, options: SwarmRootReadOptions): Promise<PreparedRoot> {
    const { root, localServerId, rootCommanderId } = context;
    const fingerprint = context.teamSyncFingerprint ?? computeTeamSyncFingerprint(this.options.getSettings());
    const catalog: ProviderCatalogReadResult = await readToolCatalog(
      this.options.catalogCache, paseo, root.cwd ?? this.options.homeDir, { timeoutMs: 2000 },
    ).catch(() => ({ providers: [], fresh: false }));
    // Listing and catalog reads can overlap a Root migration, archive or policy change.
    const refreshed = await boundedRead(() => paseo.agents.ref(rootCommanderId).refresh(),
      options.signal ?? this.signal, 1000).catch(() => null);
    const agent = refreshed?.agent;
    const current = !!agent && agent.id === rootCommanderId && !agent.archivedAt && agent.status !== "closed" &&
      (agent.workspaceId ?? null) === (options.workspaceId ?? root.workspaceId ?? null) &&
      swarmServerId(paseo, agent.id) === localServerId && resolveSessionIdentity(agent).isCommander &&
      resolveEffectiveTeamConfig({ ...agent, settings: this.options.getSettings(), homeDir: this.options.homeDir }).enabled;
    return {
      context, catalog, current, workspaceId: options.workspaceId, configGeneration: generation(context, catalog, fingerprint),
      ...this.prepareView(context, catalog, options.pendingWakeupAgentIds),
    };
  }

  private prepareView(
    context: LiveSwarmContext, read?: ProviderCatalogReadResult, pendingWakeups?: ReadonlySet<string>,
  ): Pick<PreparedRoot, "members" | "view"> {
    const { root, team, swarm, tree, localServerId, rootCommanderId } = context;
    const previous = this.views.get(rootKey(localServerId, rootCommanderId));
    // Creation already has a directory scan. Reuse only a same-directory catalog
    // and its live freshness check, without starting another host read.
    const cached = previous && previous.root.cwd === root.cwd ? previous.catalog : undefined;
    const catalog = read ?? cached ?? { providers: [], fresh: false };
    const { resolved } = resolvePresetMembers(team.preset, catalog.providers, root.provider, swarm, { catalogFresh: catalog.fresh });
    // Keep every preset role, including on-demand members and roles that lost their model.
    const members = new Map(resolved.map(item => {
      const roleId = item.member.roleId.toLowerCase();
      return [roleId, { ...item, member: { ...item.member, roleId } }];
    }));
    // A zero cap retains running and reserved occupancy without granting new slots.
    const dispatchable = resolved.filter(isSwarmMemberDispatchable);
    const roleCaps = Object.fromEntries(Array.from(members.keys(), roleId => [roleId, 0]));
    for (const item of dispatchable) {
      roleCaps[item.member.roleId.toLowerCase()] = resolveEffectiveMemberConcurrency(item.configured, swarm, item.catalogVerifiedProvider);
    }
    const totalCap = resolveSwarmManagedTotalCap(swarm, Object.values(roleCaps), { resolvedMembers: dispatchable });
    const providerScopeLimited = swarm.providers.length > 0 &&
      (!catalog.fresh || !dispatchable.some(item => isProviderIncludedInSwarm(item.catalogVerifiedProvider, swarm)));
    const pendingWakeupAgentIds = new Set([
      ...pendingWakeups ?? [],
      ...this.options.getPendingWakeupAgentIds?.(localServerId, rootCommanderId) ?? [],
    ]);
    for (const agent of context.agentsById.values()) {
      if (agent.id !== rootCommanderId && agent.status === "idle" && agent.nextTurnPending) pendingWakeupAgentIds.add(agent.id);
    }
    const nowMs = this.now();
    const lastActivity = new Map(previous?.watchdogAgents.map(agent => [agent.agentId, agent.updatedAtMs]));
    const watchdogAgents = [...context.agentsById.values()].map(agent => ({
      agentId: agent.id, status: agent.status,
      updatedAtMs: Math.max(lastActivity.get(agent.id) ?? 0, Date.parse(agent.updatedAt ?? "") || 0) || nowMs,
      pendingPermissionsCount: agent.pendingPermissionsCount, waitingOn: agent.waitingOn, pendingWakeup: pendingWakeupAgentIds.has(agent.id),
    }));
    return {
      members,
      view: {
        localServerId, rootCommanderId, root, catalog, workspaceId: root.workspaceId ?? null,
        roleCaps, totalCap, capacityKnown: swarm.active && !providerScopeLimited && totalCap !== null,
        agents: toSwarmCapacityAgents(tree), pendingWakeupAgentIds, watchdogAgents, liveAgentsById: new Map(),
        depthOverflowAgentIds: tree.depthOverflowAgentIds, providerScopeLimited,
      },
    };
  }

  private evaluate(state: SwarmRootRuntimeState, view: RootView, nowMs: number) {
    return evaluateSwarmWatchdog({
      nowMs, tasks: state.board.tasks, agents: view.watchdogAgents, liveAgentsById: view.liveAgentsById,
      reservations: state.reservations.filter(item => item.generation === state.runGeneration),
      capacity: computeSwarmAuthoritativeCapacity(capacityInput(view, state, nowMs)),
      desktopLockAgentIds: this.options.getDesktopProtectedAgentIds?.(), depthOverflowAgentIds: view.depthOverflowAgentIds,
      snapshotCorrupt: state.corrupted, draining: state.board.status === "draining", providerScopeLimited: view.providerScopeLimited,
    });
  }

  private async reconcileLocked(state: SwarmRootRuntimeState, view: RootView): Promise<SwarmStoreResult> {
    if (state.corrupted) return { ok: true, state };
    const ledger = reconcileLedger(state, view.liveAgentsById, Math.max(this.now(), state.updatedAtMs));
    const previous = state.reservations;
    if (ledger.some((ticket, index) => ticket !== previous[index])) {
      return this.store.saveState(state, { reservations: ledger, markReconciled: true });
    }
    return this.store.markReconciled(state.serverId, state.rootCommanderId, state);
  }

  private validateRoot(root: PreparedRoot, signal?: AbortSignal, planning = false) {
    if (signal?.aborted) return fail("ABORTED");
    if (!this.isReady()) return fail("SWARM_INACTIVE");
    const settings = this.options.getSettings();
    if (!settings.enabled) return fail("TEAM_DISABLED");
    const swarm = resolveSwarmModeState(settings.swarmMode, this.now());
    const { context } = root;
    if (!root.current || context.root.archived || context.root.archivedAt || context.root.status === "closed" ||
        (root.workspaceId && context.root.workspaceId !== root.workspaceId) ||
        !resolveEffectiveTeamConfig({ ...context.root, settings, homeDir: this.options.homeDir }).enabled) return fail("FORBIDDEN_ROLE");
    // Only a new dispatch relies on the catalog epoch and configuration used to stage it.
    if (!planning) return;
    if (!swarm.active) return fail("SWARM_INACTIVE");
    if (root.context.swarm.providers.length && root.catalog.unchanged === false) return fail("CATALOG_STALE");
    const current = generation(root.context, root.catalog, computeTeamSyncFingerprint(settings), swarm);
    if (current !== root.configGeneration) return fail("VERSION_CONFLICT");
  }

  // Host and catalog reads finish before entering the store queue. All decisions
  // about ownership, replay and available slots use the latest locked snapshot.
  private async transact<T extends { ok: true; replayed?: boolean } | { ok: false; code: string } | null>(
    root: PreparedRoot, signal: AbortSignal | undefined, fn: (state: SwarmRootRuntimeState | null) => T | Promise<T>,
    operation?: SwarmBoardInput | "plan",
  ): Promise<T | SwarmRuntimeFailure> {
    const { localServerId, rootCommanderId } = root.context;
    const key = rootKey(localServerId, rootCommanderId);
    const validate = () => this.validateRoot(root, signal, operation === "plan");
    const result = await this.store.withRootLock(localServerId, rootCommanderId, async () => {
      if (root.context.scanSeq < (this.lastCommittedScanSeq.get(key) ?? 0)) return fail("VERSION_CONFLICT");
      const denied = validate();
      if (denied && denied.code !== "FORBIDDEN_ROLE") return denied;
      this.lastCommittedScanSeq.set(key, root.context.scanSeq);
      if (denied) {
        this.views.delete(key);
        return denied;
      }
      // Lifecycle receipts, final status and reservations must reach disk together.
      // Even a cold, expired active run can complete in one write.
      const command = operation === "plan" ? undefined : operation;
      const lifecycle = command?.action === "complete_run" || command?.action === "reset_corrupted";
      const state = lifecycle || operation === "plan"
        ? await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: !this.enabled() })
        : await this.loadRun(localServerId, rootCommanderId);
      if (state) root.view.liveAgentsById = verifiedLiveAgents(state, root.context);
      this.views.set(key, root.view);
      if (lifecycle) {
        const result = validate() ?? await fn(state);
        if (state?.board.status === "active" && !this.enabled()) await this.loadRun(localServerId, rootCommanderId);
        return result;
      }
      // A plan must check the caller's receipt before any durable reconciliation.
      if (operation === "plan" || !state || (command?.action === "resolve" && command.resolution === "reassign_task")) {
        return validate() ?? fn(state);
      }
      const loaded = await this.reconcileLocked(state, root.view);
      if (!loaded.ok) return loaded;
      return validate() ?? fn(loaded.state);
    });
    // Watchdog evaluation can persist an expiry transition. Receipt reads
    // (including fingerprint conflicts) must never start that work.
    const readOnlyPlan = operation === "plan" &&
      (result?.ok ? result.replayed : result?.code === "OPERATION_ID_CONFLICT");
    if (!this.store.getState(localServerId, rootCommanderId)) {
      this.views.delete(key);
      // A member scan can discover a different Root than the initial caller.
      if (!this.inFlightScansByRoot.has(key)) this.lastCommittedScanSeq.delete(key);
    } else if (this.enabled() && !readOnlyPlan) await this.watchdog.notifyRootActivity(key);
    if (root.context.scanSeq < (this.lastCommittedScanSeq.get(key) ?? 0) && root.workspaceId) return fail("VERSION_CONFLICT");
    return result;
  }

  // Start tracking before the first host read. A failed, empty Root still
  // needs its high-water mark until every earlier scan has left the queue.
  private async trackScan<T>(serverId: string | null, rootCommanderId: string, read: () => Promise<T>): Promise<T> {
    if (!serverId) return read();
    const key = rootKey(serverId, rootCommanderId);
    this.inFlightScansByRoot.set(key, (this.inFlightScansByRoot.get(key) ?? 0) + 1);
    try {
      return await read();
    } finally {
      const remaining = (this.inFlightScansByRoot.get(key) ?? 1) - 1;
      if (remaining > 0) this.inFlightScansByRoot.set(key, remaining);
      else {
        this.inFlightScansByRoot.delete(key);
        if (this.lastCommittedScanSeq.has(key) && !this.store.getState(serverId, rootCommanderId)) {
          this.views.delete(key);
          this.lastCommittedScanSeq.delete(key);
        }
      }
    }
  }

  async reconcileRoot(paseo: HostPaseoApi, context: LiveSwarmContext, options: SwarmRootReadOptions = {}) {
    return this.trackScan(context.localServerId, context.rootCommanderId, async () => {
      const verified = await this.verifyRecoveryWorktrees(paseo, context, options.signal ?? this.signal);
      const root = await this.prepare(paseo, verified, options);
      return this.transact(root, options.signal, state => state ? { ok: true as const, state } : fail("ROOT_NOT_FOUND"));
    });
  }

  async planDispatch(paseo: HostPaseoApi, caller: SwarmCaller, rawInput: unknown, signal?: AbortSignal) {
    const parsed = swarmPlanInputSchema.safeParse(rawInput);
    if (!parsed.success) return inputFailure(parsed.error.issues);
    return this.trackScan(swarmServerId(paseo, caller.id), caller.id, () => this.plan(paseo, caller, parsed.data, signal));
  }

  private async plan(paseo: HostPaseoApi, caller: SwarmCaller, input: SwarmPlanToolInput, signal?: AbortSignal) {
    const context = await this.discover(paseo, caller, { signal });
    if (!context.ok) return context;
    const result = await this.planFromScan(paseo, context, input, signal);
    if (result.ok || result.code !== "VERSION_CONFLICT") return result;

    // A later retry may have won the lock while this scan was still in flight.
    // Recheck identity on a fresh scan and only replay the already committed run.
    const { localServerId, rootCommanderId } = context;
    const board = this.store.getState(localServerId, rootCommanderId)?.board;
    if (!board || !findSwarmOperation(board, caller.id, input.operationId)) return result;
    const latest = await this.discover(paseo, caller, { signal });
    if (!latest.ok || latest.localServerId !== localServerId || latest.rootCommanderId !== rootCommanderId ||
        latest.root.workspaceId !== context.root.workspaceId) return result;
    return this.planFromScan(paseo, latest, input, signal, board.runId);
  }

  private async planFromScan(
    paseo: HostPaseoApi, context: DiscoveredRoot, input: SwarmPlanToolInput, signal?: AbortSignal, replayRunId?: string,
  ) {
    if (!context.swarm.active) return fail("SWARM_INACTIVE");
    const { localServerId, rootCommanderId, member } = context;
    const commander = member.depth === 0;
    if (!commander && (input.newRun || input.resetCorrupted)) return fail("FORBIDDEN_ROLE");
    if (!commander && (member.depth > 1 || context.swarm.maxDepth === 1)) return fail("DEPTH_EXCEEDED");
    const root = await this.prepare(paseo, context, { signal });
    return this.transact(root, signal, async current => {
      if (current?.corrupted && !input.newRun && !input.resetCorrupted) return fail("SNAPSHOT_CORRUPTED");
      if (replayRunId && current?.board.runId !== replayRunId) return fail("VERSION_CONFLICT");
      const capabilities = this.options.getAgentCapabilities?.(member.agentId);
      if (current && !current.corrupted) {
        const actor = resolveActor(context, current, capabilities);
        if (!actor.bound || (!commander && !actor.leadTaskId)) return fail("FORBIDDEN_ROLE");
        const prior = findSwarmOperation(current.board, actor.agentId, input.operationId);
        if (prior) return replayPlan(root.view, current, prior, input, Math.max(this.now(), current.updatedAtMs));
        if (replayRunId) return fail("VERSION_CONFLICT");
        const loaded = await this.reconcileLocked(current, root.view);
        if (!loaded.ok) return loaded;
        const denied = this.validateRoot(root, signal, true);
        if (denied) return denied;
        current = loaded.state;
      }
      if (context.swarm.providers.length && !root.catalog.fresh) return fail("CATALOG_STALE");
      if (root.view.providerScopeLimited) return fail("PROVIDER_SCOPE");
      if (input.resetCorrupted && !current?.corrupted) return fail("INVALID_TRANSITION");
      const start = !current || input.newRun || current.corrupted || current.board.status === "completed";
      if (!commander && start) return fail("FORBIDDEN_ROLE");
      const nowMs = Math.max(this.now(), current?.updatedAtMs ?? 0);
      if (start) {
        // Stage the first dispatch and the lifecycle change as one durable snapshot.
        const runGeneration = (current?.runGeneration ?? 0) + 1;
        const draft = createSwarmBoard({ serverId: localServerId, rootCommanderId, runId: randomUUID(), generation: runGeneration, nowMs });
        if (!draft.ok) return draft;
        const prospective: SwarmRootRuntimeState = {
          version: 1, serverId: localServerId, rootCommanderId, runGeneration, configGeneration: root.configGeneration,
          board: draft.board, reservations: current?.reservations.filter(item => item.status === "bound") ?? [],
          reconciled: true, corrupted: false, updatedAtMs: nowMs,
        };
        const checked = stagePlan(root, prospective, resolveActor(context, prospective, capabilities), input, nowMs);
        if (!checked.ok) return checked;
        if (current && !current.corrupted && current.board.status !== "completed" &&
            current.board.tasks.some(activeTask)) return fail("INVALID_TRANSITION");
        const created = await this.store.getOrCreateRun(localServerId, rootCommanderId, root.configGeneration, {
          newRun: input.newRun || input.resetCorrupted,
          initial: { board: checked.board, reservations: [...checked.reservations] },
        });
        return created.ok ? checked.result : created;
      }
      if (!current) return fail("ROOT_NOT_FOUND");
      // A Lead's native tool capabilities may have changed during reconciliation.
      const actor = resolveActor(context, current, this.options.getAgentCapabilities?.(member.agentId));
      if (!actor.bound || (!commander && !actor.leadTaskId)) return fail("FORBIDDEN_ROLE");
      const staged = stagePlan(root, current, actor, input, nowMs);
      if (!staged.ok) return staged;
      const saved = await this.store.saveState(current, { board: staged.board, reservations: staged.reservations });
      return saved.ok ? staged.result : saved;
    }, "plan");
  }

  // Store lifecycle transitions use internal operation IDs. Reserve the zero
  // length fingerprint namespace (ordinary board commands always have JSON)
  // for caller retries of these two commands across a process restart.
  private async lifecycle(root: PreparedRoot, state: SwarmRootRuntimeState, input: SwarmBoardInput) {
    const { serverId, rootCommanderId } = state;
    if (root.context.member.depth !== 0) return fail("FORBIDDEN_ROLE");
    const reset = input.action === "reset_corrupted";
    const operationId = input.operationId!;
    const fingerprint = (reset ? "0:1:" : "0:2:") + input.expectedVersion;
    const prior = findSwarmOperation(state.board, rootCommanderId, operationId);
    if (prior && prior.fingerprint !== fingerprint) return fail("OPERATION_ID_CONFLICT");
    if (prior && (reset || state.board.status === "completed")) return boardResult(state.board, true);
    if (!prior && input.expectedVersion !== state.board.revision) return fail("VERSION_CONFLICT");
    const receipt = { operationId, fingerprint };
    if (!reset && !prior && state.board.status === "completed") return fail("RUN_DRAINING");
    const committed = reset
      ? await this.store.resetCorruptedRoot(serverId, rootCommanderId, root.configGeneration, receipt)
      : await this.store.completeRun(serverId, rootCommanderId, prior ? undefined : receipt);
    return committed.ok ? boardResult(committed.state.board, !!prior) : committed;
  }

  async executeBoardAction(paseo: HostPaseoApi, caller: SwarmCaller, rawInput: unknown, signal?: AbortSignal) {
    const parsed = swarmBoardInputSchema.safeParse(rawInput);
    if (!parsed.success) return inputFailure(parsed.error.issues);
    return this.trackScan(swarmServerId(paseo, caller.id), caller.id, () => this.boardAction(paseo, caller, parsed.data, signal));
  }

  private async boardAction(paseo: HostPaseoApi, caller: SwarmCaller, input: SwarmBoardInput, signal?: AbortSignal) {
    const context = await this.discover(paseo, caller, { signal });
    if (!context.ok) return context;
    const root = await this.prepare(paseo, context, { signal });
    return this.transact(root, signal, async state => {
      const integration = input.action === "resolve" && (input.resolution === "set_integration_status" ||
        (!input.resolution && !input.contractKey && !!input.integrationStatus));
      if (state && (input.action === "complete_run" || (input.action === "reset_corrupted" && this.enabled()))) {
        return this.lifecycle(root, state, input);
      }
      if (state?.board.status === "draining") {
        if (!integration && input.action !== "read" && input.action !== "update") {
          return fail(this.enabled() ? "RUN_DRAINING" : "SWARM_INACTIVE");
        }
      } else if (!this.enabled()) return fail("SWARM_INACTIVE");
      if (!state) return fail("ROOT_NOT_FOUND");
      if (state.corrupted) return fail("SNAPSHOT_CORRUPTED");
      const actor = resolveActor(context, state, this.options.getAgentCapabilities?.(caller.id));
      if (!actor.bound) return fail("FORBIDDEN_ROLE");
      if (input.action === "read") return readBoard(context, state.board, actor, input);
      const result = boardWrite(context, state.board, actor, input, Math.max(this.now(), state.updatedAtMs));
      if (!result.ok) return result;
      if (!result.replayed) {
        const reservations = input.action === "resolve" && input.resolution === "reassign_task"
          ? retireSwarmReservationsForTask(state.reservations, {
            taskId: input.taskId!, nowMs: result.board.updatedAtMs, reason: "reassigned",
          }) : state.reservations;
        const saved = await this.store.saveState(state, { board: result.board, reservations });
        if (!saved.ok) return saved;
      }
      const { taskId, taskVersion, messageId, contractKey, contractVersion, attempt, deduplicated } = result.receipt;
      return {
        ...boardResult(result.board, result.replayed), taskId, taskVersion, messageId, contractKey, contractVersion, attempt, deduplicated,
      };
    }, input);
  }

  async getWorkspaceBoardSnapshot(paseo: HostPaseoApi, rootCommanderId: string, options: SwarmRootReadOptions = {}) {
    return this.trackScan(swarmServerId(paseo, rootCommanderId), rootCommanderId,
      () => this.readWorkspaceBoard(paseo, rootCommanderId, options));
  }

  private async readWorkspaceBoard(paseo: HostPaseoApi, rootCommanderId: string, options: SwarmRootReadOptions) {
    const context = await this.discover(paseo, { id: rootCommanderId }, options);
    if (!context.ok || context.rootCommanderId !== rootCommanderId) return null;
    const { localServerId, swarm } = context;
    const loaded = await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: !this.enabled() });
    if (!loaded) return null;
    const root = await this.prepare(paseo, context, options);
    const result = await this.transact(root, options.signal, state => state ? { ok: true as const, state } : null);
    if (!result?.ok) return null;
    const { state } = result;
    const { board } = state;
    const nowMs = this.now();
    const counts: WorkspaceSwarmBoardCounts = {
      total: board.tasks.length, pending: 0, claimed: 0, inProgress: 0, blocked: 0, done: 0, failed: 0, cancelled: 0,
    };
    const workspaces = taskWorkspaces(context, state);
    const tasks = board.tasks.map(task => {
      counts[task.status === "in_progress" ? "inProgress" : task.status]++;
      const owner = task.ownerAgentId && context.agentsById.get(task.ownerAgentId);
      return taskSummary(task, (owner && owner.workspaceId) || workspaces.get(task.taskId) || task.workspaceId);
    });
    const recentMessages = board.messages.slice(-50).map(message => ({
      messageId: message.messageId, kind: message.kind, fromAgentId: message.authorAgentId,
      fromRoleId: message.authorRoleId, toAgentId: message.toAgentIds[0] ?? null, toRoleId: message.toRoleIds[0] ?? null,
      taskId: message.taskId ?? null, body: sanitizeSwarmText(message.body, 300), createdAtMs: message.createdAtMs,
    }));
    const summary = WorkspaceSwarmBoardSummarySchema.parse({
      snapshotUpdatedAtMs: nowMs,
      runId: board.runId, generation: board.generation, status: board.status, revision: board.revision,
      maxDepth: swarm.maxDepth, authoritativeCapacity: computeSwarmAuthoritativeCapacity(capacityInput(root.view, state, nowMs)),
      counts, tasks, recentMessages, watchdog: this.evaluate(state, root.view, nowMs),
    });
    // Panel membership requires a completed binding. Unverified rows still
    // count toward host occupancy but cannot supply a Swarm role or task.
    const agentsById = new Map([[rootCommanderId, context.root]]);
    for (const ticket of state.reservations) {
      const id = ticket.boundAgentId;
      if (ticket.status !== "bound" || !id || !root.view.liveAgentsById.has(id)) continue;
      const member = context.agentsById.get(id);
      if (member) agentsById.set(id, member);
    }
    return { summary, state, agentsById, pendingWakeupAgentIds: root.view.pendingWakeupAgentIds };
  }

  async getWorkspaceBoardSummary(paseo: HostPaseoApi, rootCommanderId: string, options: SwarmRootReadOptions = {}) {
    return (await this.getWorkspaceBoardSnapshot(paseo, rootCommanderId, options))?.summary ?? null;
  }

  async getRosterSwarmProgress(paseo: HostPaseoApi, rootCommanderId: string, options: SwarmRootReadOptions = {}) {
    const summary = await this.getWorkspaceBoardSummary(paseo, rootCommanderId, options);
    if (!summary) return null;
    return this.rosterProgress(summary);
  }

  rosterProgress(summary: NonNullable<Awaited<ReturnType<SwarmRuntimeService["getWorkspaceBoardSummary"]>>>) {
    const { runId, revision, status, tasks, counts, authoritativeCapacity, watchdog } = summary;
    const owned = tasks.filter(task => task.ownerAgentId && task.status !== "failed" && task.status !== "done");
    return RosterSwarmProgressSchema.parse({
      runId, revision, status,
      leadCount: owned.filter(task => task.allowLeadSpawn && !task.parentTaskId).length,
      helperCount: owned.filter(task => task.parentTaskId).length,
      totalTasks: counts.total, pendingTasks: counts.pending, activeTasks: counts.claimed + counts.inProgress,
      blockedTasks: counts.blocked, doneTasks: counts.done, failedTasks: counts.failed,
      reservedCount: authoritativeCapacity.totalReserved, warningCount: watchdog.warningCount,
      errorCount: watchdog.errorCount, bottleneckReason: watchdog.bottleneckReason,
    });
  }

  getProtectedAgentIdsForRoot(serverId: string, rootCommanderId: string): Set<string> {
    const state = this.store.getState(serverId, rootCommanderId);
    if (!state || state.board.status === "completed") return new Set();
    const key = rootKey(serverId, rootCommanderId);
    const view = this.views.get(key);
    const protectedIds = computeSwarmProtectedAgentIds({
      rootCommanderId, localServerId: serverId, currentGeneration: state.runGeneration, nowMs: this.now(),
      agents: view?.agents ?? [], reservations: state.reservations, liveAgentsById: view?.liveAgentsById,
      pendingWakeupAgentIds: new Set([
        ...view?.pendingWakeupAgentIds ?? [], ...this.options.getPendingWakeupAgentIds?.(serverId, rootCommanderId) ?? [],
      ]),
    });
    for (const task of state.board.tasks) {
      if (task.ownerAgentId && (activeTask(task) || (task.isolation === "worktree" && task.integrationStatus !== "merged"))) {
        protectedIds.add(task.ownerAgentId);
      }
    }
    if (!state.reconciled) {
      for (const ticket of state.reservations) {
        if (ticket.status === "bound" && ticket.boundAgentId) protectedIds.add(ticket.boundAgentId);
      }
    }
    for (const warning of this.watchdog.getSummary(key)?.warnings ?? []) {
      if (warning.agentId) protectedIds.add(warning.agentId);
    }
    return protectedIds;
  }

  getAllProtectedAgentIds(): Set<string> {
    const ids = new Set<string>();
    for (const state of this.store.listLoadedRoots()) {
      for (const id of this.getProtectedAgentIdsForRoot(state.serverId, state.rootCommanderId)) ids.add(id);
    }
    return ids;
  }

  private async refreshAgent(paseo: HostPaseoApi, agent: SwarmCaller, turn: boolean) {
    if (!this.isReady()) return;
    const context = await this.discover(paseo, agent, { signal: this.signal });
    if (!context.ok || this.disposed) return;
    const { localServerId, rootCommanderId } = context;
    if (!await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: !this.enabled() })) return;
    const root = await this.prepare(paseo, context, { signal: this.signal });
    if (this.disposed) return;
    if (turn) {
      const current = root.view.watchdogAgents.find(item => item.agentId === agent.id);
      if (current) root.view.watchdogAgents = root.view.watchdogAgents.map(item =>
        item === current ? { ...current, updatedAtMs: this.now() } : item);
    }
    return this.transact(root, this.signal, state => state ? { ok: true as const, state } : null);
  }

  onAgentCreated(paseo: HostPaseoApi, agent: SwarmCaller) {
    return this.refreshAgent(paseo, agent, false);
  }

  onAgentOpened(paseo: HostPaseoApi, agent: SwarmCaller) {
    return this.refreshAgent(paseo, agent, false);
  }

  onAgentTurn(paseo: HostPaseoApi, agent: SwarmCaller) {
    return this.refreshAgent(paseo, agent, true);
  }

  async onAgentEnded(paseo: HostPaseoApi, agent: SwarmCaller, archived = false) {
    if (this.disposed || agent.background) return;
    const serverId = paseo.agents.ref(agent.id).address.serverId?.trim();
    if (!serverId || (agent.parentServerId && agent.parentServerId !== serverId)) return;
    const markers = parseSwarmAgentMarkers(agent.labels, agent.metadata);
    // A child may close between native creation and the first directory scan.
    // The close hook is then the only observation that can release its ticket.
    const endedTicket = (ticket: SwarmReservationLedger[number]) => ticket.status === "reserved" &&
      ticket.dispatchId === markers.dispatchId && ticket.runId === markers.runId && ticket.taskId === markers.taskId &&
      ticket.parentAgentId === agent.parentAgentId && !!ticket.createNonce && markers.createNonce === ticket.createNonce;
    for (const loaded of this.store.listLoadedRoots()) {
      if (loaded.serverId !== serverId) continue;
      const { rootCommanderId } = loaded;
      const key = rootKey(serverId, rootCommanderId);
      const view = this.views.get(key);
      const tracked = loaded.reservations.some(ticket => ticket.boundAgentId === agent.id || ticket.parentAgentId === agent.id ||
        endedTicket(ticket) || ticket.reuseAgentId === agent.id)
        || loaded.board.tasks.some(task => task.ownerAgentId === agent.id) || view?.agents.some(item => item.agentId === agent.id);
      if (!tracked && agent.id !== rootCommanderId) continue;
      await this.store.withRootLock(serverId, rootCommanderId, async () => {
        const state = this.store.getState(serverId, rootCommanderId);
        const isCloseStale = () => {
          const openSeq = this.options.getOpenSeq?.(agent.id);
          return openSeq != null && openSeq !== agent.openSeq;
        };
        if (isCloseStale() || !state || state.corrupted ||
            state.board.runId !== loaded.board.runId || state.runGeneration !== loaded.runGeneration) return;
        const nowMs = Math.max(this.now(), state.updatedAtMs);
        let ledger: SwarmReservationLedger = state.reservations;
        for (const ticket of state.reservations) {
          if (ticket.boundAgentId === agent.id || endedTicket(ticket) || (ticket.status === "reserved" &&
              (ticket.reuseAgentId === agent.id || ticket.parentAgentId === agent.id))) {
            ledger = releaseSwarmReservation(ledger, { dispatchId: ticket.dispatchId, reason: "ended", nowMs }).ledger;
          }
        }
        const advanceScan = () => { this.lastCommittedScanSeq.set(key, nextSwarmScanSeq()); };
        if (ledger !== state.reservations) {
          const saved = await this.store.saveState(state, {
            reservations: ledger, shouldCommit: () => !isCloseStale(), beforePublish: advanceScan,
          });
          if (!saved.ok) {
            if (saved.committedOnDisk) {
              console.warn("Swarm close rollback failed. Retained committed release.", saved.code);
              return;
            }
            if (saved.code === "VERSION_CONFLICT" && isCloseStale()) return;
            throw new Error(saved.code);
          }
          // The store guards rename itself. Also cover a newer open queued
          // between its publication and this continuation under the same lock.
          if (isCloseStale()) {
            const restored = await this.store.restoreState(saved.state, state);
            if (!restored.ok) throw new Error(restored.code);
            return;
          }
        } else {
          advanceScan();
        }
        const current = this.views.get(key);
        if (current) {
          current.liveAgentsById.delete(agent.id);
          current.agents = current.agents.filter(item => item.agentId !== agent.id);
          current.pendingWakeupAgentIds = new Set([...current.pendingWakeupAgentIds].filter(id => id !== agent.id));
          current.watchdogAgents = current.watchdogAgents.map(item => item.agentId === agent.id
            ? { agentId: agent.id, status: archived ? "archived" : "closed", updatedAtMs: nowMs } : item);
        }
      });
      if (this.enabled()) await this.watchdog.notifyRootActivity(key);
    }
  }

  async onSettingsChanged(_next: TeamSettingsValues, _prev: TeamSettingsValues) {
    const seq = ++this.settingsSeq;
    if (!this.enabled()) this.watchdog.clearAll();
    await Promise.all(this.store.listLoadedRoots().map(async loaded => {
      const { serverId, rootCommanderId } = loaded;
      const key = rootKey(serverId, rootCommanderId);
      try {
        await this.store.withRootLock(serverId, rootCommanderId, async () => {
          if (this.disposed || seq !== this.settingsSeq) return;
          const state = this.store.getState(serverId, rootCommanderId);
          if (!state || state.corrupted || state.board.status !== "active" ||
              state.board.runId !== loaded.board.runId || state.runGeneration !== loaded.runGeneration) return;
          const settings = this.options.getSettings();
          const view = this.views.get(key);
          if (settings.enabled && resolveSwarmModeState(settings.swarmMode, this.now()).active &&
              (!view || resolveEffectiveTeamConfig({ ...view.root, settings, homeDir: this.options.homeDir }).enabled)) return;
          this.watchdog.removeRoot(key);
          const result = await this.store.markDraining(serverId, rootCommanderId);
          if (!result.ok) throw new Error(result.code);
          this.emit(result.state, "reset");
        });
        if (seq === this.settingsSeq && this.enabled()) await this.watchdog.notifyRootActivity(key);
      } catch {
        if (!this.disposed) console.warn("Swarm settings reconciliation failed for one Root.");
      }
    }));
  }

  subscribeUpdates(filter: UpdateFilter, listener: UpdateListener): () => void {
    const subscription = { filter, listener };
    if (!this.disposed) this.listeners.add(subscription);
    return () => { this.listeners.delete(subscription); };
  }

  private emit(state: SwarmRootRuntimeState, reason: SwarmUpdatesEvent["reason"], rollbackWorkspaceId: string | null = null) {
    if (!this.listeners.size) return;
    const { serverId, rootCommanderId, board } = state;
    const key = rootKey(serverId, rootCommanderId);
    const view = this.views.get(key);
    const workspaceId = view ? view.workspaceId : rollbackWorkspaceId;
    const watchdog = this.watchdog.getSummary(key);
    const nowMs = this.now();
    const capacity = view && computeSwarmAuthoritativeCapacity(capacityInput(view, state, nowMs));
    const event = swarmUpdatesEventSchema.parse({
      rootCommanderId, runId: board.runId, generation: board.generation, revision: board.revision, status: board.status,
      reason, warningCount: watchdog?.warningCount ?? 0, errorCount: watchdog?.errorCount ?? 0,
      totalAvailableSlots: capacity?.totalAvailableSlots ?? 0, totalReserved: capacity?.totalReserved ?? 0,
      updatedAtMs: Math.max(nowMs, state.updatedAtMs),
    });
    for (const subscription of this.listeners) {
      const { filter, listener } = subscription;
      if ((filter.workspaceId && filter.workspaceId !== workspaceId) ||
          (filter.serverId && filter.serverId !== serverId) ||
          (filter.rootCommanderId && filter.rootCommanderId !== rootCommanderId)) continue;
      void Promise.resolve().then(() => {
        const current = this.views.get(key);
        if (filter.workspaceId && filter.workspaceId !== (current ? current.workspaceId : rollbackWorkspaceId)) return;
        if (this.listeners.has(subscription)) return listener({ ...event });
      }).catch(() => {});
    }
  }

  getRootRunSnapshot(serverId: string, rootCommanderId: string) {
    return this.store.getState(serverId, rootCommanderId);
  }

  async pruneExpired(nowMs = this.now(), limit?: number) {
    const removed = await this.store.pruneExpiredSnapshots(nowMs, limit);
    for (const [key, view] of this.views) {
      if (!this.store.getState(view.localServerId, view.rootCommanderId)) {
        this.watchdog.removeRoot(key);
        this.views.delete(key);
      }
    }
    const loadedKeys = new Set(this.store.listLoadedRoots().map(state => rootKey(state.serverId, state.rootCommanderId)));
    for (const key of this.lastCommittedScanSeq.keys()) {
      if (!loadedKeys.has(key) && !this.views.has(key) && !this.inFlightScansByRoot.has(key)) {
        this.lastCommittedScanSeq.delete(key);
      }
    }
    return removed;
  }

  flush() {
    return this.store.flush();
  }

  async dispose() {
    this.disposed = true;
    this.disposeController.abort();
    this.unsubscribeStore();
    this.unsubscribeWatchdog();
    this.listeners.clear();
    this.watchdog.dispose();
    await this.store.dispose();
    this.views.clear();
    this.lastCommittedScanSeq.clear();
    this.inFlightScansByRoot.clear();
  }
}

export type SwarmPlanResult = Awaited<ReturnType<SwarmRuntimeService["planDispatch"]>>;
export type SwarmBoardActionResult = Awaited<ReturnType<SwarmRuntimeService["executeBoardAction"]>>;
