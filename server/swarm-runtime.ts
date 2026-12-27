import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { resolvePresetMembers, type ResolvedTeamMember } from "../shared/catalog-defaults.ts";
import {
  RosterSwarmProgressSchema, swarmUpdatesEventSchema, WorkspaceSwarmBoardSummarySchema,
  type SessionCapabilitiesSummary, type SwarmUpdatesEvent, type WorkspaceSwarmBoardCounts,
  type WorkspaceSwarmTaskSummary, createSwarmWaitingRefResolver, type SwarmBriefDecisionInput,
  type SwarmChangedSection, type SwarmEventsInput, type SwarmChangesInput,
} from "../shared/contracts.ts";
import { readLabelValue, resolveEffectiveTeamConfig, resolveSessionIdentity } from "../shared/policy.ts";
import { computeTeamSyncFingerprint, METADATA_KEYS, PARENT_AGENT_ID_LABEL, type TeamSettingsValues } from "../shared/settings.ts";
import {
  claimSwarmFilesWithReplay, releaseSwarmFiles, type SwarmClaimReplayCache, sendBackSwarmTask, settleSwarmItem,
  settleSwarmReturnedWorktree, setSwarmBrief, decideSwarmBrief,
  claimSwarmTask, createSwarmBoard, detectSensitiveSwarmSecret, findSwarmOperation, MAX_SWARM_PLAN_OPERATION_DIGESTS,
  postSwarmMessage, readSwarmBoardView, registerSwarmTasks, resolveSwarmItem, sanitizeSwarmText, updateSwarmTask,
  type SwarmActor, type SwarmBoard, type SwarmBoardError, type SwarmBoardWriteResult, type SwarmOperationReceipt, type SwarmTask,
} from "../shared/swarm-board.ts";
import {
  bindSwarmReservation, consumeSwarmReservation, computeSwarmAuthoritativeCapacity, computeSwarmProtectedAgentIds,
  indexSwarmBindingEvidence, reconcileSwarmReservations, releaseSwarmReservation, reserveSwarmSlots,
  resolveSwarmReservationDeadline,
  type SwarmAuthoritativeCapacity, type SwarmCapacityInput, type SwarmLiveAgent,
  type SwarmReservation, type SwarmReservationLedger, type SwarmReservationRequest,
} from "../shared/swarm-capacity.ts";
import {
  computeSwarmGeneration, isProviderIncludedInSwarm, resolveEffectiveMemberConcurrency,
  resolveSwarmManagedTotalCap, resolveSwarmModeState, type SwarmMaxDepth,
} from "../shared/swarm-mode.ts";
import {
  analyzeSwarmBatchConflicts, buildSwarmNativeDispatchSpec, expandSwarmPlanInput, isSwarmMemberDispatchable,
  isSafeSwarmPublicText, serializeSwarmPlanRequest, validateSwarmTaskDag, type ExpandedSwarmTask, type SwarmNativeDispatchSpec,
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
  resolveCreationParentRoot, verifySwarmRootAncestors, type LiveSwarmContext,
  type SwarmHostScanResult,
} from "./swarm-scope.ts";
import { findSwarmFileConflicts } from "../shared/swarm-claims.ts";
import { checkSwarmBriefPlan, summarizeSwarmBrief, type SwarmBriefFields } from "../shared/swarm-brief.ts";
import { readSwarmEvents, readSwarmJournal, type SwarmEvent, type JournalWarning } from "./swarm-journal.ts";
import { WorkspaceClaimCoordinator, type WorkspaceClaimLease, type WorkspaceClaimRoot } from "./workspace-claim-coordinator.ts";
import {
  fileName as swarmSnapshotFileName, InvalidSwarmSnapshotError, SwarmStore, type SwarmPersistedRootState,
  type SwarmRootRuntimeState, type SwarmRootPatch, type SwarmStoreOptions, type SwarmStoreResult,
} from "./swarm-store.ts";
import {
  swarmBoardInputSchema, swarmPlanInputSchema, type SwarmBoardInput, type SwarmPlanToolInput,
} from "./swarm-tools.ts";
import { SwarmWatchdogScheduler } from "./swarm-watchdog.ts";
import { readToolCatalog, type CatalogCache } from "./tools.ts";

export class BriefConfirmationRequired extends Error {
  constructor(code: "BRIEF_CONFIRMATION_REQUIRED" | "BRIEF_VERIFICATION_UNAVAILABLE" = "BRIEF_CONFIRMATION_REQUIRED") {
    super(code);
  }
}

// The ancestry resolver looks up each trusted ancestor before refreshing it. A damaged
// snapshot can only be identified by hashing that ancestor, never by its payload.
class BriefParentIndex extends Map<string, string> {
  private readonly serverId: string;
  private readonly corruptKeys: ReadonlySet<string>;

  constructor(serverId: string, corruptKeys: ReadonlySet<string>) {
    super();
    this.serverId = serverId;
    this.corruptKeys = corruptKeys;
  }

  override get(agentId: string) {
    if (this.corruptKeys.size && this.corruptKeys.has(swarmSnapshotFileName(this.serverId, agentId))) {
      throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE");
    }
    return super.get(agentId);
  }
}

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
  cwd?: string | null;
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
  | "INVALID_CLAIM_PATH" | "INVALID_INPUT" | "HOST_UNAVAILABLE" | "ABORTED";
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
  scanSeq: number;
  registeredAt: ReadonlyMap<string, number>;
  paseo: HostPaseoApi;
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
type DiscoveredRoot = LiveSwarmContext & {
  teamSyncFingerprint?: string;
  checkedWorktrees?: ReadonlyMap<string, {
    checked: ReadonlySet<string>;
    workspace: Awaited<ReturnType<typeof readTargetWorkspace>>;
  }>;
};
type PreparedRoot = {
  context: DiscoveredRoot;
  catalog: ProviderCatalogReadResult;
  members: Map<string, ResolvedTeamMember>;
  view: RootView;
  configGeneration: string;
  current: boolean | null; // null when the host could not refresh the commander.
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

function briefFields(input: SwarmBoardInput | SwarmPlanToolInput): SwarmBriefFields | undefined {
  const { brief, briefAcceptance, briefWritePaths, briefNonGoals, briefApproval } = input;
  return brief ? { brief, briefAcceptance, briefWritePaths, briefNonGoals, briefApproval } : undefined;
}

function matchesRun(state: SwarmRootRuntimeState | null, target: { runId?: string; generation?: number }) {
  return (!target.runId || target.runId === state?.board.runId) &&
    (target.generation === undefined || target.generation === state?.runGeneration);
}

function journalPosition(state: SwarmRootRuntimeState) {
  const { seq, evictedThroughSeq } = readSwarmJournal(state);
  return { eventSeq: seq, evictedThroughSeq };
}

function publicSummary(text: string) {
  const line = text.replace(/[\r\n\t]+/g, " ").trim();
  return line && isSafeSwarmPublicText(line) ? sanitizeSwarmText(line, 300) : "[REDACTED]";
}

function changedFields(events: readonly SwarmEvent[]) {
  const sections = new Set<SwarmChangedSection>();
  const ids = new Set<string>();
  if (events.length) sections.add("events");
  for (const event of events) {
    if (event.taskId) {
      ids.add(event.taskId);
      sections.add("tasks");
    }
    switch (event.kind) {
      case "file_claimed": case "file_released": sections.add("claims"); break;
      case "contract_updated": sections.add("contracts"); break;
      case "message_posted": sections.add("messages"); break;
      case "brief": sections.add("brief"); break;
      case "watchdog_flagged": sections.add("watchdog"); break;
      case "reserved": case "bound": case "reservation_released": case "binding_reverted": sections.add("capacity"); break;
    }
  }
  return { sections, ids };
}

function activeTask(task: SwarmTask) {
  return task.status !== "done" && task.status !== "failed";
}

// An isolated task has no filesystem footprint until the host verifies its worktree.
function claimRoot({ serverId, rootCommanderId, board, reservations }: Pick<SwarmPersistedRootState,
  "serverId" | "rootCommanderId" | "board" | "reservations">): WorkspaceClaimRoot {
  const current = new Map(reservations.filter(ticket => ticket.runId === board.runId && ticket.consumedWorkspaceId)
    .map(ticket => [ticket.taskId, ticket]));
  const tasks = board.tasks.filter(activeTask).map(task => {
    if (task.isolation !== "worktree") return task;
    const ticket = current.get(task.taskId);
    const workspaceId = (ticket?.taskAttempt ?? 1) === task.attempt ? ticket?.consumedWorkspaceId : null;
    return workspaceId ? { ...task, workspaceId } : { ...task, writePaths: [] };
  });
  return { serverId, rootCommanderId, board: { status: board.status, tasks, fileClaims: board.fileClaims } };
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

const REGISTRATION_GRACE_MS = 30_000;

// Native open commits before the host starts the provider and publishes its session.
// After a restart a bound ticket with no registration evidence keeps the same startup deadline.
function registrationPending(view: RootView, ticket: SwarmReservation, nowMs: number) {
  if (ticket.status !== "bound") return false;
  const registeredAt = view.registeredAt.get(ticket.dispatchId);
  return registeredAt == null ? nowMs < ticket.updatedAtMs + REGISTRATION_GRACE_MS : view.scanSeq <= registeredAt;
}

function capacityInput(view: RootView, state: SwarmRootRuntimeState, nowMs: number): SwarmCapacityInput {
  // Project only the occupied slot. The original dispatch deadline stays in the persisted ledger.
  const reservations = state.reservations.map(ticket =>
    ticket.expiresAtMs <= nowMs && registrationPending(view, ticket, nowMs)
      ? { ...ticket, expiresAtMs: nowMs + 1 } : ticket);
  return {
    rootCommanderId: state.rootCommanderId, localServerId: state.serverId, currentGeneration: state.runGeneration,
    agents: view.agents, roleCaps: view.roleCaps, totalCap: view.totalCap, reservations, nowMs,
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

function worktreesStillClear(board: SwarmBoard, checked?: ReadonlySet<string>) {
  return !board.returnedWorktrees?.some(tree => !tree.workspaceId || !checked?.has(tree.workspaceId));
}

// An unused ticket is never proof of creation, even if the labels were copied verbatim.
function verifiedLiveAgents(state: SwarmRootRuntimeState, context: DiscoveredRoot) {
  const liveAgentsById = new Map<string, SwarmLiveAgent>();
  for (const [agentId, live] of context.liveAgentsById) {
    const binding = resolveSwarmBinding(state, agentId, context.agentsById, context.swarm.maxDepth);
    if (!binding) continue;
    if (live.workspaceProvenanceVerified === false ||
        !worktreesStillClear(state.board, context.checkedWorktrees?.get(agentId)?.checked)) continue;
    if (binding.task.isolation === "worktree" && binding.task.status === "pending") {
      const ticket = state.reservations.find(item => item.dispatchId === live.dispatchId);
      if (ticket?.status === "reserved" &&
          (!live.workspaceProvenanceVerified || live.branchName !== ticket.targetBranchName)) continue;
    }
    liveAgentsById.set(agentId, { ...live, taskAttempt: binding.task.attempt });
  }
  return liveAgentsById;
}

function reconcileLedger(state: SwarmRootRuntimeState, view: RootView, nowMs: number) {
  const ledger = reconcileSwarmReservations(state.reservations, {
    liveAgentsById: view.liveAgentsById, currentGeneration: state.runGeneration, nowMs,
  });
  // A live member can lose its checkout or role verification. That revokes its
  // authority, but only an absence from the host pool can retire a bound ticket.
  const present = new Set(view.agents.map(agent => agent.agentId));
  return ledger.map((next, index) => {
    const ticket = state.reservations[index];
    if (next.status !== "expired" || ticket.status !== "bound") return next;
    if (ticket.boundAgentId && present.has(ticket.boundAgentId)) return ticket;
    return registrationPending(view, ticket, nowMs) ? ticket : next;
  });
}

// Receipt reads and subscription handshakes need current occupancy without publishing a
// ledger or opening the cold-start fence for the next writer.
function projectReconciledState(state: SwarmRootRuntimeState, view: RootView, nowMs: number) {
  return { ...state, reservations: [...reconcileLedger(state, view, nowMs)], reconciled: true };
}

// A registration may arrive while a conditional snapshot write is in flight.
function exitsStillValid(
  state: SwarmRootRuntimeState, view: RootView, ledger: SwarmReservationLedger, nowMs: number,
) {
  return !state.reservations.some((ticket, index) =>
    ledger[index].status !== "bound" && registrationPending(view, ticket, nowMs));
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
async function readTargetWorkspace(
  paseo: HostPaseoApi, workspaceId: string, ticket: SwarmReservation, signal: AbortSignal,
) {
  if (workspaceId === ticket.workspaceId && !ticket.targetBranchName) return null;
  if (!ticket.targetBranchName || workspaceId === ticket.workspaceId) throw new Error("Invalid Swarm workspace");
  const workspace = await boundedRead(() => paseo.workspaces.ref(workspaceId).refresh(), signal, 3000);
  if (!workspace || workspace.id !== workspaceId || workspace.workspaceKind !== "worktree" ||
      workspace.parentWorkspaceId !== ticket.workspaceId ||
      workspace.branch !== ticket.targetBranchName) throw new Error("Invalid Swarm worktree");
  return workspace;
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

function resolveActor(context: DiscoveredRoot, state: SwarmRootRuntimeState, capabilities?: SessionCapabilitiesSummary) {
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
  if (!binding || ticket?.boundAgentId !== actor.agentId || ticket.status !== "bound" ||
      context.liveAgentsById.get(actor.agentId)?.workspaceProvenanceVerified === false ||
      !worktreesStillClear(board, context.checkedWorktrees?.get(actor.agentId)?.checked)) actor.bound = false;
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
  const projected = projectReconciledState(state, view, nowMs);
  const { board, reservations } = projected;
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
    ...journalPosition(state), status: board.status, replayed: true, dispatches: [] as SwarmDispatch[], existingReservations, tasks,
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
    if (!task.awaitingRedispatch && (task.attempt === 1 || tickets.some(ticket => (ticket.taskAttempt ?? 1) === task.attempt))) {
      replans.add(task.taskId);
    }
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
      returnedBy: previous?.returnedBy, feedback: previous?.feedback, brief: input.brief ?? board.brief?.goal,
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
      ...(previous?.returnedBy && { returnedBy: previous.returnedBy }),
      ...(spec.kind === "worktree" ? { targetBranchName: spec.createWorkspaceParams.branchName } :
        { targetWorkspaceId: task.workspaceId }),
    });
  }

  const registered = registerSwarmTasks(board, {
    actor, operationId: input.operationId, tasks, nowMs, reassignTaskIds: replacements, replanTaskIds: replans,
    brief: briefFields(input),
    plan: { fingerprint: planFingerprint(input), ticketIds: requests.map(request => request.dispatchId) },
  });
  if (!registered.ok) return registered;
  const batch = reserveSwarmSlots(capacity.reservations!, requests, capacity, nowMs);
  if (batch.granted.length !== tasks.length) {
    return { ...fail("CAPACITY_EXCEEDED"), authoritativeCapacity: computeSwarmAuthoritativeCapacity(capacity) };
  }
  const reservations = [...state.reservations, ...batch.granted];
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
      authoritativeCapacity: computeSwarmAuthoritativeCapacity({ ...capacity, reservations: batch.ledger }),
    },
  };
}

function visibleTask(actor: SwarmActor, taskId: string | null, task: SwarmTask) {
  return actor.agentId === actor.rootCommanderId || task.taskId === taskId ||
    (!!actor.leadTaskId && task.parentTaskId === actor.leadTaskId);
}

function readEvents(context: LiveSwarmContext, state: SwarmRootRuntimeState, actor: SwarmActor, input: SwarmBoardInput) {
  const { board } = state;
  const { afterSeq, beforeSeq, kind, taskId, limit } = input;
  const own = context.member.markers.taskId;
  const visible = board.tasks.filter(task => visibleTask(actor, own, task));
  const ids = new Set(visible.map(task => task.taskId));
  const keys = new Set(visible.flatMap(task => task.contractRefs.map(ref => ref.contractKey)));
  const messages = new Map(board.messages.map(message => [message.messageId, message]));
  const page = readSwarmEvents(state, { afterSeq, beforeSeq, kind, taskId, limit }, event => {
    if (actor.agentId === actor.rootCommanderId) return true;
    if (event.messageId) {
      const message = messages.get(event.messageId);
      if (!message) return false;
      if (message.toAgentIds.length || message.toRoleIds.length || message.toTaskIds.length) {
        return message.toAgentIds.includes(actor.agentId) ||
          (!!own && message.toTaskIds.includes(own)) ||
          (message.toRoleIds.includes(actor.roleId) &&
            (message.authorAgentId === actor.rootCommanderId || message.authorAgentId === context.member.parentAgentId));
      }
    }
    return !!(event.taskId && ids.has(event.taskId)) || !!(event.contractKey && keys.has(event.contractKey));
  });
  return { ...page, ok: true as const, status: board.status };
}

function readBoard(context: LiveSwarmContext, state: SwarmRootRuntimeState, actor: SwarmActor, input: SwarmBoardInput) {
  const { board } = state;
  const { sinceRevision, limit, includeCompleted } = input;
  const view = readSwarmBoardView(board, { actor, sinceRevision, limit, includeCompleted });
  if (!view.ok) return view;
  const visible = board.tasks.filter(task => visibleTask(actor, context.member.markers.taskId, task));
  const taskIds = new Set(visible.map(task => task.taskId));
  const keys = new Set(visible.flatMap(task => task.contractRefs.map(ref => ref.contractKey)));
  const commander = actor.agentId === actor.rootCommanderId;
  return {
    ...view, runId: board.runId, generation: board.generation, ...journalPosition(state),
    brief: board.brief ? summarizeSwarmBrief(board.brief) : null,
    fileClaims: (board.fileClaims ?? []).filter(claim => taskIds.has(claim.taskId)),
    ...(commander && { returnedWorktrees: board.returnedWorktrees ?? [] }),
    tasks: view.tasks.filter(task => taskIds.has(task.taskId)).map(task => ({
      claimScopes: task.claimScopes, feedback: task.feedback, returnedBy: task.returnedBy, reviewedBy: task.reviewedBy,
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
  return !!task?.ownerAgentId && agentExited(context, task.ownerAgentId);
}

function agentExited(context: LiveSwarmContext, id: string) {
  const owner = context.directory.get(id);
  return !owner || !!owner.archived || !!owner.archivedAt || ["closed", "archived", "error", "errored"].includes(owner.status);
}

function ticketExited(context: LiveSwarmContext, ticket: SwarmReservation, nowMs: number) {
  if (ticket.status === "bound") return !!ticket.boundAgentId && agentExited(context, ticket.boundAgentId);
  // SDK creation can precede directory publication. An empty scan during recovery proves nothing.
  let observed = false;
  for (const agent of context.directory.values()) {
    const markers = parseSwarmAgentMarkers(agent.labels, agent.metadata);
    if (markers.dispatchId !== ticket.dispatchId || !ticket.createNonce || markers.createNonce !== ticket.createNonce) continue;
    if (!agentExited(context, agent.id)) return false;
    observed = true;
  }
  return observed || resolveSwarmReservationDeadline(ticket, nowMs).expired;
}

function boardWrite(
  root: PreparedRoot, state: SwarmRootRuntimeState, actor: SwarmActor, input: SwarmBoardInput, nowMs: number,
): (SwarmBoardWriteResult & { reservations?: SwarmReservationLedger }) | SwarmRuntimeFailure {
  const { context, view } = root;
  const { board, reservations } = state;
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
    case "set_brief":
      if (!commander) return fail("FORBIDDEN_ROLE");
      return setSwarmBrief(board, { ...write, ...briefFields(input)!, expectedVersion: input.expectedVersion! });
    case "send_back":
      if (!commander && (!actor.leadTaskId || task?.parentTaskId !== actor.leadTaskId)) return fail("FORBIDDEN_ROLE");
      return sendBackSwarmTask(board, { ...write, ...target, attempt: input.attempt!, feedback: input.feedback! }, reservations);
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
      if (kind === "settle_returned_worktree") {
        if (!commander) return fail("FORBIDDEN_ROLE");
        return settleSwarmReturnedWorktree(board, { ...write, ...target, attempt: input.attempt! });
      }
      if (kind === "reassign_task" || kind === "drop_task") {
        const pendingOwner = reservations.some(ticket => ticket.boundAgentId === task?.ownerAgentId &&
          ticket.taskId === taskId && registrationPending(view, ticket, nowMs));
        const common = { ...target, ownerExited: !pendingOwner && ownerExited(context, task) };
        const resolution = kind === "drop_task"
          ? { kind, ...common, attempt: input.attempt, blocker: input.blocker } : { kind, ...common };
        return settleSwarmItem(board, { ...write, resolution }, reservations, ticket =>
          !registrationPending(view, ticket, nowMs) && ticketExited(context, ticket, nowMs));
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

type SubscriptionSyncResult =
  | { kind: "event"; event: SwarmUpdatesEvent }
  | { kind: "retryable" }
  | { kind: "none" };
type UpdateListener = (event: SwarmUpdatesEvent) => void;
type UpdateFilter = { serverId?: string; workspaceId?: string; rootCommanderId?: string };

export class SwarmRuntimeService {
  private readonly options: SwarmRuntimeServiceOptions;
  private readonly store: SwarmStore;
  private readonly watchdog: SwarmWatchdogScheduler;
  private readonly now: () => number;
  private readonly coordinators = new Map<string, WorkspaceClaimCoordinator>();
  private readonly conflictCache = new Map<string, SwarmClaimReplayCache>();
  // The bounded replay cache retains the original conflicts array for each operation.
  private readonly conflictAudits = new WeakMap<SwarmClaimReplayCache[number]["conflicts"], { eventSeq?: number; hint?: string }>();
  private readonly warningEdges = new Map<string, readonly JournalWarning[]>();
  private readonly publishedSeq = new Map<string, number>();
  private readonly views = new Map<string, RootView>();
  private readonly pendingOpenViews = new Map<string,
    { view: RootView; scanSeq: number } | { rollbackWorkspaceId: string | null }>();
  private readonly listeners = new Set<{ filter: UpdateFilter; listener: UpdateListener }>();
  private readonly unsubscribeStore: () => void;
  private readonly unsubscribeWatchdog: () => void;
  private disposed = false;
  private readonly disposeController = new AbortController();
  private readonly lastCommittedScanSeq = new Map<string, number>();
  // A drop relies on absence. An independent SDK open can still use its own positive evidence.
  private readonly lastBindingSeq = new Map<string, number>();
  private readonly registrations = new Map<string, Map<string, number>>();
  private readonly inFlightScansByRoot = new Map<string, number>();
  private settingsSeq = 0;
  private pruning?: Promise<number>;
  private readonly coldPrunes = new Map<string, Promise<{ ok: boolean }>>();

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
      expiresAtMs: key => {
        const settings = this.options.getSettings();
        const swarm = resolveSwarmModeState(settings.swarmMode, this.now());
        if (!settings.enabled || !swarm.enabled) return null;
        const view = this.views.get(key);
        const state = view && this.store.getState(view.localServerId, view.rootCommanderId);
        let deadline = swarm.expiresAt;
        for (const ticket of state?.reservations ?? []) {
          if (ticket.status !== "reserved") continue;
          const { expiry } = resolveSwarmReservationDeadline(ticket, this.now());
          deadline = Math.min(deadline ?? expiry, expiry);
        }
        return deadline;
      },
      evaluateRoot: async (key, nowMs) => {
        let view = this.views.get(key);
        if (!view) return null;
        let state = this.store.getState(view.localServerId, view.rootCommanderId);
        if (!state || state.corrupted || state.board.status !== "active") return null;
        if (!this.enabled()) {
          await this.loadRun(state.serverId, state.rootCommanderId);
          return null;
        }
        if (state.reservations.some(ticket =>
          ticket.status === "reserved" && resolveSwarmReservationDeadline(ticket, nowMs).expired)) {
          await this.reconcileDeadline(key, view, state);
          view = this.views.get(key);
          if (!view) return null;
          state = this.store.getState(view.localServerId, view.rootCommanderId);
          if (!state || state.corrupted || state.board.status !== "active") return null;
        }
        const summary = this.evaluate(state, view, nowMs);
        if (summary.warnings.length || state.journal?.watchdogSignature) {
          const saved = await this.store.saveWatchdogEdges(state, summary.warnings, this.warningEdges.get(key) ?? [], nowMs);
          if (saved.ok) this.warningEdges.set(key, summary.warnings);
        }
        return summary;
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
      if (event.reason === "reset" || (event.reason === "lifecycle" && event.status === "active")) {
        const key = rootKey(event.serverId, event.rootCommanderId);
        this.conflictCache.delete(key);
        this.warningEdges.delete(key);
        this.publishedSeq.delete(key);
      }
      const key = rootKey(state.serverId, state.rootCommanderId);
      const observed = this.views.get(key)?.liveAgentsById;
      const registered = this.registrations.get(key);
      if (registered) {
        for (const ticket of state.reservations) {
          if (ticket.status !== "bound") registered.delete(ticket.dispatchId);
          else if (ticket.boundAgentId && observed?.has(ticket.boundAgentId) && !registered.has(ticket.dispatchId)) {
            registered.set(ticket.dispatchId, nextSwarmScanSeq());
          }
        }
      }
      this.emit(state, event.reason, rollbackWorkspaceId);
      if (event.journalOnly) return;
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

  private coordinator(paseo: HostPaseoApi, serverId: string) {
    let coordinator = this.coordinators.get(serverId);
    if (!coordinator) {
      coordinator = new WorkspaceClaimCoordinator({
        loadRoots: async server => {
          await this.coldPrunes.get(server);
          const { complete, roots } = await this.store.readClaimRoots(server);
          return { complete, roots: roots.map(claimRoot) };
        },
        resolveWorkspace: async (server, id) => {
          if (server !== serverId || !this.isReady()) return null;
          return boundedRead(() => paseo.workspaces.ref(id).refresh(), this.signal, 2000);
        },
      });
      this.coordinators.set(serverId, coordinator);
    }
    return coordinator;
  }

  // Include all current holders because lease.commit replaces the entire Root's index.
  private async withClaimLocks<T>(
    paseo: HostPaseoApi, serverId: string, rootCommanderId: string, extra: readonly string[],
    run: (lease?: WorkspaceClaimLease) => Promise<T>,
  ) {
    const state = await this.store.ensureLoaded(serverId, rootCommanderId, { readOnly: !this.enabled() });
    const ids = new Set(extra);
    if (state && state.board.status !== "completed") {
      const { board } = claimRoot(state);
      for (const task of board.tasks) if (task.writePaths.length && task.workspaceId) ids.add(task.workspaceId);
      for (const claim of board.fileClaims ?? []) ids.add(claim.workspaceId);
    }
    if (!ids.size) return run();
    return this.coordinator(paseo, serverId).withWorkspaceLocks({
      serverId, rootCommanderId, workspaceIds: [...ids],
    }, run);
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
      // Pending briefs have no work to drain. Only a user decision can settle them.
      if (!checkSwarmBriefPlan(state.board.brief, state.board).ok) return state;
      const drained = await this.store.markDraining(serverId, rootCommanderId);
      if (!drained.ok) throw new Error(drained.code);
      return drained.state;
    });
  }

  private captureScanRollback(key: string, rollbackWorkspaceId: string | null) {
    const previousView = this.views.get(key);
    const previousScanSeq = this.lastCommittedScanSeq.get(key);
    const previousBindingSeq = this.lastBindingSeq.get(key);
    return () => {
      if (previousView) this.views.set(key, previousView);
      else this.views.delete(key);
      if (previousScanSeq != null) this.lastCommittedScanSeq.set(key, previousScanSeq);
      else this.lastCommittedScanSeq.delete(key);
      if (previousBindingSeq != null) this.lastBindingSeq.set(key, previousBindingSeq);
      else this.lastBindingSeq.delete(key);
      // A cold rollback has no previous view or persisted Root workspace.
      // Keep the verified scope until subscribers receive this event.
      this.pendingOpenViews.set(key, { rollbackWorkspaceId });
    };
  }

  // Host workspace IDs may alias a single checkout. Resolve directories outside the Root
  // queue, then require every still-protected ID to have been checked when the lock is taken.
  private async checkReturnedWorktrees(
    paseo: HostPaseoApi, state: SwarmRootRuntimeState, target: string, cwd: string | null | undefined,
    workspace: Awaited<ReturnType<typeof readTargetWorkspace>>,
  ) {
    const checked = new Set<string>();
    for (const { workspaceId } of state.board.returnedWorktrees ?? []) {
      if (!workspaceId || workspaceId === target) throw new Error("Protected Swarm worktree");
      checked.add(workspaceId);
    }
    if (workspace || checked.size) {
      await this.coordinator(paseo, state.serverId).verifyCheckout(
        state.serverId, target, cwd, checked, workspace?.workspaceDirectory,
      );
    }
    return checked;
  }

  // Only the first verified association gives a worktree's static writes a physical location.
  private async withBindingLocks<T>(
    paseo: HostPaseoApi, state: SwarmRootRuntimeState, ticket: SwarmReservation, workspaceId: string,
    cwd: string | null | undefined, workspace: Awaited<ReturnType<typeof readTargetWorkspace>>, denied: T,
    authorize: (lease?: WorkspaceClaimLease) => Promise<T>,
  ): Promise<T> {
    const { serverId, rootCommanderId } = state;
    const checked = await this.checkReturnedWorktrees(paseo, state, workspaceId, cwd, workspace);
    const run = (lease?: WorkspaceClaimLease) => this.store.withRootLock(serverId, rootCommanderId, async () => {
      const current = this.store.getState(serverId, rootCommanderId);
      if (!current || !worktreesStillClear(current.board, checked)) return denied;
      return authorize(lease);
    });
    if (!ticket.targetBranchName || ticket.consumedWorkspaceId ||
        !state.board.tasks.some(task => task.taskId === ticket.taskId && task.writePaths.length)) return run();
    const result = await this.withClaimLocks(paseo, serverId, rootCommanderId, [workspaceId],
      async lease => ({ value: await run(lease) }));
    return "value" in result ? result.value : denied;
  }

  private async saveBinding(
    state: SwarmRootRuntimeState, patch: SwarmRootPatch & { reservations: SwarmReservationLedger },
    lease: WorkspaceClaimLease | undefined, current: () => boolean, rollbackScan: () => void,
  ) {
    const persist = async (): Promise<SwarmStoreResult> => {
      const saved = await this.store.saveState(state, patch);
      if (!saved.ok || current()) return saved;
      // Keep compensation inside both locks, so the index never advertises a reverted binding.
      const restored = await this.store.restoreState(saved.state, state, { beforePublish: rollbackScan }).catch(() => null);
      return restored?.ok ? { ok: false, code: "VERSION_CONFLICT" }
        : { ok: false, code: "WRITE_FAILED", committedOnDisk: true };
    };
    return lease ? lease.commit(claimRoot({ ...state, reservations: [...patch.reservations] }), persist) : persist();
  }

  async checkOpenBrief(paseo: HostPaseoApi, request: SwarmOpenRequest, signal?: AbortSignal) {
    if (request.reason !== "create" || request.purpose !== "interactive" || request.background || !this.enabled()) return;
    // The native create hook has no parent. Only the host's exact open labels establish this relationship.
    const parent = request.labels?.[PARENT_AGENT_ID_LABEL]?.trim();
    if (!parent) return;
    if (resolveSessionIdentity({ labels: request.labels, metadata: request.metadata }).isNestedCommander) return;
    const parentServerId = request.labels?.["paseo.parent-server-id"]?.trim();
    await this.checkParentBrief(paseo, parent, request.agentId, parentServerId, signal);
  }

  private async checkParentBrief(
    paseo: HostPaseoApi, parent: string, agentId: string, parentServerId?: string | null, signal?: AbortSignal,
  ) {
    const { roots: pending, corruptKeys } = await this.store.readPendingBriefGateState().catch(() => {
      throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE");
    });
    if (!pending.length && !corruptKeys.size) return;
    const serverId = swarmServerId(paseo, agentId);
    if (!serverId) throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE");
    if (parentServerId && parentServerId !== serverId) return;
    const parentHost = swarmServerId(paseo, parent);
    if (parentHost && parentHost !== serverId) return;

    const pendingByAgent = new BriefParentIndex(serverId, corruptKeys);
    for (const root of pending) {
      if (root.serverId !== serverId) continue;
      const id = root.rootCommanderId;
      pendingByAgent.set(id, id);
      for (const memberId of root.memberIds) pendingByAgent.set(memberId, id);
      const view = this.views.get(rootKey(serverId, id));
      for (const agent of view?.agents ?? []) {
        if (agent.sessionKind === "team-member") pendingByAgent.set(agent.agentId, id);
      }
    }
    if (!pendingByAgent.size && !corruptKeys.size) return;
    const result = await resolveCreationParentRoot(paseo, parent, serverId, pendingByAgent, signal ?? this.signal)
      .catch(() => { throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE"); });
    if (result.kind === "verified_unrelated" || !this.enabled()) return;
    if (result.kind === "lookup_failed") {
      const current = await this.store.readPendingBriefGateState();
      if (current.corruptKeys.size || current.roots.some(root => root.serverId === serverId)) {
        throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE");
      }
      return;
    }
    const rootId = result.rootCommanderId;
    await this.store.withRootLock(serverId, rootId, async () => {
      const state = await this.store.ensureLoaded(serverId, rootId, { readOnly: true }).catch(() => null);
      if (!this.enabled()) return;
      if (!state || state.corrupted || this.store.hasCorruptBriefKey(serverId, rootId)) {
        throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE");
      }
      const { brief, briefMode, status } = state.board;
      if (!checkSwarmBriefPlan(brief, { briefMode, newRun: status === "completed" }).ok) {
        throw new BriefConfirmationRequired();
      }
    });
  }

  async authorizeCreateBefore(
    paseo: HostPaseoApi, request: SwarmCreateRequest, requestSignal?: AbortSignal,
  ): Promise<SwarmCreateRequest> {
    const identity = resolveSessionIdentity(request);
    const parent = identity.parentAgentId ?? request.metadata?.[PARENT_AGENT_ID_LABEL];
    if (typeof parent === "string" && parent.trim() && this.enabled() && !identity.isNestedCommander &&
        identity.kind !== "background") {
      await this.checkParentBrief(paseo, parent.trim(), parent.trim(), identity.parentServerId, requestSignal);
    }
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
      const workspace = await readTargetWorkspace(paseo, request.workspaceId, prior, signal);
      const branchName = workspace?.branch ?? null;
      const key = rootKey(serverId, rootId);
      const { view: verifiedView } = this.prepareView(paseo, context);
      verifiedView.liveAgentsById = verifiedLiveAgents(loaded, context);
      return await this.withBindingLocks<SwarmCreateRequest>(
        paseo, loaded, prior, request.workspaceId, request.config.cwd, workspace, stripped, async lease => {
        const state = this.store.getState(serverId, rootId);
        if (state && !checkSwarmBriefPlan(state.board.brief, state.board).ok) throw new BriefConfirmationRequired();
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
        const ledger = reconcileLedger(state, verifiedView, nowMs);
        const createNonce = randomUUID();
        const consumed = consumeSwarmReservation(ledger, {
          dispatchId, nowMs, createNonce, provider: request.config.provider,
          workspaceId: request.workspaceId, branchName, workspaceProvenanceVerified: branchName != null,
        });
        if (!current() || (!consumed.ok && ledger.every((item, i) => item === state.reservations[i]))) return stripped;
        const rollbackScan = this.captureScanRollback(key, verifiedView.workspaceId);
        try {
          const saved = await this.saveBinding(state, {
            reservations: consumed.ledger, markReconciled: true,
            shouldCommit: () => current() && (!consumed.ok || this.now() < ticket.expiresAtMs) &&
              exitsStillValid(state, verifiedView, consumed.ledger, nowMs),
            beforePublish: () => {
              this.views.set(key, verifiedView);
              this.lastCommittedScanSeq.set(key, context.scanSeq);
              if (consumed.ok) this.lastBindingSeq.set(key, nextSwarmScanSeq());
            },
          }, lease, current, rollbackScan);
          if (!saved.ok && "committedOnDisk" in saved && saved.committedOnDisk) {
            console.warn("Swarm create rollback failed. Retained committed reservations.", saved.code);
          }
          if (!saved.ok || !consumed.ok || !current()) return stripped;
        } finally {
          this.pendingOpenViews.delete(key);
        }
        return { ...request, metadata: { ...metadata, [SWARM_METADATA_KEYS.createNonce]: createNonce } };
      });
    } catch (error) {
      if (error instanceof BriefConfirmationRequired) throw error;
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
      const observed = scan?.liveAgentsById.get(agentId);
      const matches = observed?.dispatchId === dispatchId && observed.workspaceId === workspaceId;
      if (matches && observed.workspaceProvenanceVerified === false) return denied;
      const workspace = (matches && scan?.checkedWorktrees?.get(agentId)?.workspace) ||
        await readTargetWorkspace(paseo, workspaceId, prior, signal);
      const branchName = workspace?.branch ?? null;
      const member = {
        ...request, id: agentId, status: "initializing", parentAgentId: request.parentAgentId ?? parent.id,
      };
      const chain = new Map<string, SwarmScopeAgentRecord>(scan?.directory);
      chain.set(root.id, root);
      chain.set(parent.id, parent);
      chain.set(agentId, member);
      if (!await verifySwarmRootAncestors(paseo, root, chain, serverId, signal, [parent.id, agentId])) return denied;
      const prepared = scan ? await this.prepare(paseo, scan, { signal, workspaceId: root.workspaceId ?? undefined }) : null;
      return await this.withBindingLocks<SwarmOpenAuthorization>(
        paseo, loaded, prior, workspaceId, request.cwd, workspace, denied, async lease => {
        const state = await this.loadRun(serverId, root.id);
        if (!current() || !state || state.corrupted || !checkSwarmBriefPlan(state.board.brief, state.board).ok ||
            state.board.runId !== runId || state.board.status === "completed" ||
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
        if (prepared) prepared.view.liveAgentsById = liveAgentsById;
        const ledger = !state.reconciled && prepared ? reconcileLedger(state, prepared.view, nowMs) : state.reservations;
        const reservations = ledger.map(item => item.dispatchId === dispatchId ? bound : item);
        const binding = resolveSwarmBinding({ ...state, reservations }, agentId, chain, maxDepth);
        if (!binding) return denied;
        const evidence = indexSwarmBindingEvidence(liveAgentsById);
        const shouldCommit = () => current() && this.enabled() &&
          !resolveSwarmReservationDeadline(ticket, this.now(), evidence).expired &&
          (!prepared || exitsStillValid(state, prepared.view, reservations, nowMs));
        if (!shouldCommit()) return denied;
        const rollbackScan = this.captureScanRollback(key, prepared?.view.workspaceId ?? root.workspaceId ?? null);
        if (prepared) this.pendingOpenViews.set(key, {
          view: prepared.view, scanSeq: prepared.context.scanSeq,
        });
        try {
          const active = () => current() && this.enabled();
          const saved = await this.saveBinding(state, {
            reservations, markReconciled: true, shouldCommit,
            beforePublish: () => this.lastBindingSeq.set(key, nextSwarmScanSeq()),
          }, lease, active, rollbackScan);
          if (!saved.ok && "committedOnDisk" in saved && saved.committedOnDisk) {
            console.warn("Swarm open rollback failed. Retained committed binding.", saved.code);
          }
          return saved.ok && active() ? { authorized: true, binding, status: "active" } : denied;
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

  private registrationsFor(key: string) {
    let registered = this.registrations.get(key);
    if (!registered) {
      registered = new Map();
      this.registrations.set(key, registered);
    }
    return registered;
  }

  private observeRegistrations(state: SwarmRootRuntimeState, observed: { has(id: string): boolean }) {
    const registered = this.registrationsFor(rootKey(state.serverId, state.rootCommanderId));
    for (const ticket of state.reservations) {
      if (ticket.status === "bound" && ticket.boundAgentId && observed.has(ticket.boundAgentId) &&
          !registered.has(ticket.dispatchId)) registered.set(ticket.dispatchId, nextSwarmScanSeq());
    }
  }

  // A directory scan can recover a consumed SDK ticket without an open callback.
  // Recheck existing bindings too, as host workspace aliases can move across restarts.
  private async verifyRecoveryWorktrees(paseo: HostPaseoApi, context: LiveSwarmContext, signal: AbortSignal): Promise<DiscoveredRoot> {
    const { liveAgentsById, localServerId, rootCommanderId } = context;
    if (!liveAgentsById.size) return context;
    const state = await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: !this.enabled() });
    if (!state || state.corrupted) return context;
    this.observeRegistrations(state, liveAgentsById);
    const protectedTrees = !!state.board.returnedWorktrees?.length;
    const live = new Map(liveAgentsById);
    const checkedWorktrees = new Map<string, { checked: Set<string>; workspace: Awaited<ReturnType<typeof readTargetWorkspace>> }>();
    const tickets = new Map(state.reservations.map(ticket => [ticket.dispatchId, ticket]));
    for (const [id, agent] of live) {
      const ticket = agent.dispatchId && tickets.get(agent.dispatchId);
      if (!ticket || !agent.workspaceId) continue;
      const recovering = ticket.status === "reserved" && ticket.createNonce && agent.createNonce === ticket.createNonce &&
        agent.workspaceId === ticket.consumedWorkspaceId;
      if (!recovering && !(ticket.status === "bound" && ticket.boundAgentId === id)) continue;
      try {
        if (!protectedTrees && !ticket.targetBranchName) continue;
        const workspace = await readTargetWorkspace(paseo, agent.workspaceId, ticket, signal);
        const cwd = context.agentsById.get(id)?.snapshot.cwd;
        const checked = await this.checkReturnedWorktrees(paseo, state, agent.workspaceId, cwd, workspace);
        checkedWorktrees.set(id, { checked, workspace });
        live.set(id, { ...agent, branchName: workspace?.branch ?? null, workspaceProvenanceVerified: true });
      } catch (error) {
        if (signal.aborted) throw error;
        // A missing or foreign worktree invalidates this candidate only.
        live.set(id, { ...agent, branchName: null, workspaceProvenanceVerified: false });
      }
    }
    return { ...context, liveAgentsById: live, checkedWorktrees };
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
      scanResult: options.scanResult, reportRefreshFailures: true,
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

  private async isCurrentCommander(paseo: HostPaseoApi, context: DiscoveredRoot, options: SwarmRootReadOptions) {
    const { root, localServerId, rootCommanderId } = context;
    // Listing and catalog reads can overlap a Root migration, archive or policy change.
    let refreshed;
    try {
      refreshed = await boundedRead(() => paseo.agents.ref(rootCommanderId).refresh(), options.signal ?? this.signal, 1000);
    } catch (error) {
      return error instanceof Error && error.name === "AbortError" ? false : null;
    }
    const agent = refreshed?.agent;
    if (!agent || agent.id !== rootCommanderId || agent.archivedAt || agent.status === "closed" ||
        (agent.workspaceId ?? null) !== (options.workspaceId ?? root.workspaceId ?? null)) return false;
    const currentServerId = swarmServerId(paseo, agent.id);
    if (!currentServerId) return null;
    return currentServerId === localServerId && resolveSessionIdentity(agent).isCommander &&
      resolveEffectiveTeamConfig({ ...agent, settings: this.options.getSettings(), homeDir: this.options.homeDir }).enabled;
  }

  private async prepare(paseo: HostPaseoApi, context: DiscoveredRoot, options: SwarmRootReadOptions): Promise<PreparedRoot> {
    const { root } = context;
    const fingerprint = context.teamSyncFingerprint ?? computeTeamSyncFingerprint(this.options.getSettings());
    const catalog: ProviderCatalogReadResult = await readToolCatalog(
      this.options.catalogCache, paseo, root.cwd ?? this.options.homeDir, { timeoutMs: 2000 },
    ).catch(() => ({ providers: [], fresh: false }));
    const current = await this.isCurrentCommander(paseo, context, options);
    return {
      context, catalog, current, workspaceId: options.workspaceId, configGeneration: generation(context, catalog, fingerprint),
      ...this.prepareView(paseo, context, catalog, options.pendingWakeupAgentIds),
    };
  }

  private prepareView(
    paseo: HostPaseoApi, context: LiveSwarmContext, read?: ProviderCatalogReadResult, pendingWakeups?: ReadonlySet<string>,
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
        paseo, localServerId, rootCommanderId, root, catalog, workspaceId: root.workspaceId ?? null,
        scanSeq: context.scanSeq, registeredAt: this.registrationsFor(rootKey(localServerId, rootCommanderId)),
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

  private async reconcileDeadline(key: string, previous: RootView, expected: SwarmRootRuntimeState) {
    const { paseo, localServerId, rootCommanderId, workspaceId } = previous;
    const options = { workspaceId: workspaceId ?? undefined, signal: this.signal };
    const context = await this.discover(paseo, { id: rootCommanderId }, options);
    if (!context.ok || context.localServerId !== localServerId || context.rootCommanderId !== rootCommanderId ||
        !await this.isCurrentCommander(paseo, context, options)) throw new Error("HOST_UNAVAILABLE");
    await this.store.withRootLock(localServerId, rootCommanderId, async () => {
      if (!this.enabled() || this.store.getState(localServerId, rootCommanderId) !== expected ||
          context.scanSeq < (this.lastCommittedScanSeq.get(key) ?? 0)) throw new Error("VERSION_CONFLICT");
      const { view } = this.prepareView(paseo, context);
      view.liveAgentsById = verifiedLiveAgents(expected, context);
      const saved = await this.reconcileLocked(expected, view);
      if (!saved.ok) throw new Error(saved.code);
      this.views.set(key, view);
      this.lastCommittedScanSeq.set(key, context.scanSeq);
    });
  }

  private async reconcileLocked(state: SwarmRootRuntimeState, view: RootView): Promise<SwarmStoreResult> {
    if (state.corrupted) return { ok: true, state };
    const nowMs = Math.max(this.now(), state.updatedAtMs);
    const ledger = reconcileLedger(state, view, nowMs);
    const previous = state.reservations;
    if (ledger.some((ticket, index) => ticket !== previous[index])) {
      return this.store.saveState(state, {
        reservations: ledger, markReconciled: true, shouldCommit: () => exitsStillValid(state, view, ledger, nowMs),
      });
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
      if (operation !== "plan" && operation?.resolution === "drop_task" &&
          root.context.scanSeq < (this.lastBindingSeq.get(key) ?? 0)) return fail("VERSION_CONFLICT");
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
      if (command?.action === "events") {
        const state = await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: true });
        return validate() ?? fn(state);
      }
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
      if (operation === "plan" || !state || command?.action === "send_back" ||
          command?.resolution === "reassign_task" || command?.resolution === "drop_task") {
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
    } else if (this.enabled() && !readOnlyPlan && (operation === "plan" || operation?.action !== "events")) await this.watchdog.notifyRootActivity(key);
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
    if (!commander && (input.newRun || input.resetCorrupted || input.brief || input.briefApproval)) return fail("FORBIDDEN_ROLE");
    if (!commander && (member.depth > 1 || context.swarm.maxDepth === 1)) return fail("DEPTH_EXCEEDED");
    const root = await this.prepare(paseo, context, { signal });
    const run = (lease?: WorkspaceClaimLease) => this.transact(root, signal, async current => {
      if (!matchesRun(current, input)) return fail("VERSION_CONFLICT");
      if (current?.corrupted && !input.newRun && !input.resetCorrupted) return fail("SNAPSHOT_CORRUPTED");
      if (replayRunId && current?.board.runId !== replayRunId) return fail("VERSION_CONFLICT");
      const capabilities = this.options.getAgentCapabilities?.(member.agentId);
      const start = !current || !!input.newRun || current.corrupted || current.board.status === "completed";
      if (current && !current.corrupted) {
        const actor = resolveActor(context, current, capabilities);
        if (!actor.bound || (!commander && !actor.leadTaskId)) return fail("FORBIDDEN_ROLE");
        const prior = findSwarmOperation(current.board, actor.agentId, input.operationId);
        if (prior) return replayPlan(root.view, current, prior, input, Math.max(this.now(), current.updatedAtMs));
        if (replayRunId) return fail("VERSION_CONFLICT");
      }
      if (!commander && start) return fail("FORBIDDEN_ROLE");
      // A completed run can implicitly start another, but its approval belongs to that run only.
      const gate = checkSwarmBriefPlan(current?.board.brief, {
        newRun: start, briefMode: current?.board.briefMode, briefApproval: input.briefApproval,
      });
      if (!gate.ok) {
        // Persist an empty policy-bearing board before rejecting the first required request.
        // Its revision stays zero for the subsequent set_brief. Never replace an active batch.
        if (commander && input.briefApproval === "required" && current?.board.briefMode !== "required" && !current?.corrupted) {
          const saved = await this.requireBrief(root, current);
          if (!saved.ok) return saved;
        }
        return gate;
      }
      if (start && current?.board.returnedWorktrees?.length) return fail("INVALID_TRANSITION");
      if (current && !current.corrupted) {
        const loaded = await this.reconcileLocked(current, root.view);
        if (!loaded.ok) return loaded;
        const denied = this.validateRoot(root, signal, true);
        if (denied) return denied;
        current = loaded.state;
      }
      if (context.swarm.providers.length && !root.catalog.fresh) return fail("CATALOG_STALE");
      if (root.view.providerScopeLimited) return fail("PROVIDER_SCOPE");
      if (input.resetCorrupted && !current?.corrupted) return fail("INVALID_TRANSITION");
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
        const create = () => this.store.getOrCreateRun(localServerId, rootCommanderId, root.configGeneration, {
          newRun: input.newRun || input.resetCorrupted,
          initial: { board: checked.board, reservations: [...checked.reservations] },
        });
        const created = lease ? await lease.commit(claimRoot({
          serverId: localServerId, rootCommanderId, board: checked.board, reservations: [...checked.reservations],
        }), create) : await create();
        return created.ok ? { ...checked.result, ...journalPosition(created.state) } : created;
      }
      if (!current) return fail("ROOT_NOT_FOUND");
      // A Lead's native tool capabilities may have changed during reconciliation.
      const actor = resolveActor(context, current, this.options.getAgentCapabilities?.(member.agentId));
      if (!actor.bound || (!commander && !actor.leadTaskId)) return fail("FORBIDDEN_ROLE");
      const staged = stagePlan(root, current, actor, input, nowMs);
      if (!staged.ok) return staged;
      const base = current;
      const save = () => this.store.saveState(base, {
        board: staged.board, reservations: staged.reservations, context: { actorAgentId: actor.agentId, actorRoleId: actor.roleId },
      });
      const saved = lease ? await lease.commit(claimRoot({
        ...base, board: staged.board, reservations: [...staged.reservations],
      }), save) : await save();
      return saved.ok ? { ...staged.result, ...journalPosition(saved.state) } : saved;
    }, "plan");
    const writes = input.tasks?.some(task => task.writePaths?.length && task.isolation !== "worktree") ||
      (input.fanout?.writePaths?.length && input.fanout.isolation !== "worktree");
    const workspaceId = member.workspaceId ?? context.root.workspaceId;
    if (writes && !workspaceId) return fail("CLAIM_INDEX_UNAVAILABLE");
    return this.withClaimLocks(paseo, localServerId, rootCommanderId, writes ? [workspaceId!] : [], run);
  }

  // Store lifecycle transitions use internal operation IDs. Reserve the zero
  // length fingerprint namespace (ordinary board commands always have JSON)
  // for caller retries of these two commands across a process restart.
  private async lifecycle(root: PreparedRoot, state: SwarmRootRuntimeState, input: SwarmBoardInput, lease?: WorkspaceClaimLease) {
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
    const save = () => reset
      ? this.store.resetCorruptedRoot(serverId, rootCommanderId, root.configGeneration, receipt)
      : this.store.completeRun(serverId, rootCommanderId, prior ? undefined : receipt);
    const committed = lease ? await lease.commit({
      serverId, rootCommanderId, board: { status: "completed", tasks: [] },
    }, save) : await save();
    return committed.ok ? boardResult(committed.state.board, !!prior) : committed;
  }

  async executeBoardAction(paseo: HostPaseoApi, caller: SwarmCaller, rawInput: unknown, signal?: AbortSignal) {
    const parsed = swarmBoardInputSchema.safeParse(rawInput);
    if (!parsed.success) return inputFailure(parsed.error.issues);
    return this.trackScan(swarmServerId(paseo, caller.id), caller.id, () => this.boardAction(paseo, caller, parsed.data, signal));
  }

  private async requireBrief(root: PreparedRoot, state: SwarmRootRuntimeState | null) {
    if (state && state.board.status !== "completed") {
      if (state.board.status !== "active" || state.board.tasks.length) return fail("BRIEF_FROZEN");
      return this.store.saveState(state, { board: { ...state.board, briefMode: "required" } });
    }
    const { localServerId: serverId, rootCommanderId } = root.context;
    const draft = createSwarmBoard({
      serverId, rootCommanderId, runId: randomUUID(), generation: (state?.runGeneration ?? 0) + 1,
      nowMs: Math.max(this.now(), state?.updatedAtMs ?? 0), briefMode: "required",
    });
    if (!draft.ok) return draft;
    return this.store.getOrCreateRun(serverId, rootCommanderId, root.configGeneration, {
      initial: { board: draft.board, reservations: state?.reservations.filter(ticket => ticket.status === "bound") ?? [] },
    });
  }

  private async createBrief(root: PreparedRoot, input: SwarmBoardInput, previous: SwarmRootRuntimeState | null) {
    const { context, configGeneration } = root;
    if (context.member.depth !== 0) return fail("FORBIDDEN_ROLE");
    const { localServerId: serverId, rootCommanderId } = context;
    const nowMs = Math.max(this.now(), previous?.updatedAtMs ?? 0);
    const generation = (previous?.runGeneration ?? 0) + 1;
    const draft = createSwarmBoard({
      serverId, rootCommanderId, runId: randomUUID(), generation, nowMs, briefMode: previous?.board.briefMode ?? "auto",
    });
    if (!draft.ok) return draft;
    const actor = buildSwarmActorFromContext(context, draft.board);
    const result = setSwarmBrief(draft.board, {
      actor, operationId: input.operationId!, expectedVersion: input.expectedVersion!, nowMs, ...briefFields(input)!,
    });
    if (!result.ok) return result;
    const created = await this.store.getOrCreateRun(serverId, rootCommanderId, configGeneration, {
      initial: { board: result.board, reservations: [] },
    });
    return created.ok ? {
      ...boardResult(result.board, false), ...journalPosition(created.state), brief: summarizeSwarmBrief(result.board.brief!),
    } : created;
  }

  private async changeFiles(
    state: SwarmRootRuntimeState, context: LiveSwarmContext, actor: SwarmActor, input: SwarmBoardInput,
    lease: WorkspaceClaimLease, nowMs: number,
  ) {
    const { serverId, rootCommanderId, board } = state;
    const { workspaceId, markers } = context.member;
    if (!workspaceId || markers.taskId !== input.taskId || actor.agentId === rootCommanderId) return fail("FORBIDDEN_ROLE");
    const target = {
      actor, operationId: input.operationId!, nowMs, taskId: input.taskId!,
      paths: input.paths!, attempt: input.attempt!, expectedVersion: input.expectedVersion!,
    };
    const scope = { ...lease.claimContext(workspaceId), taskWorkspaces: taskWorkspaces(context, state) };
    if (input.action === "release_files") return releaseSwarmFiles(board, target, scope);
    try {
      scope.pathTypes = await lease.pathTypes(workspaceId, target.paths);
    } catch {
      return fail("INVALID_CLAIM_PATH");
    }
    const key = rootKey(serverId, rootCommanderId);
    const { result, cache, replayed } = claimSwarmFilesWithReplay(board, target, scope, this.conflictCache.get(key));
    if (result.ok || !result.conflicts) return result;
    if (replayed) return { ...result, ...this.conflictAudits.get(result.conflicts) };
    // An external holder deliberately omits the path. Record only our own matching request.
    const conflict = result.conflicts[0];
    const path = "requestedPath" in conflict ? conflict.requestedPath
      : target.paths.find(path => findSwarmFileConflicts(board, target.taskId, [path], scope).length);
    const saved = await this.store.saveState(state, {
      context: {
        actorAgentId: actor.agentId, actorRoleId: actor.roleId,
        explicitEvents: [{
          kind: "file_conflict", taskId: target.taskId, attempt: target.attempt,
          path,
          summary: "文件已被认领",
        }],
      },
    }).catch(() => null);
    const audit = saved?.ok ? { eventSeq: saved.state.journal?.seq ?? 0 }
      : { hint: "文件认领冲突，日志写入失败。请重新读取黑板后使用新的 operationId 重试。" };
    this.conflictCache.set(key, cache);
    this.conflictAudits.set(result.conflicts, audit);
    return { ...result, ...audit };
  }

  private async boardAction(paseo: HostPaseoApi, caller: SwarmCaller, input: SwarmBoardInput, signal?: AbortSignal) {
    const context = await this.discover(paseo, caller, { signal });
    if (!context.ok) return context;
    const root = await this.prepare(paseo, context, { signal });
    const { action, resolution } = input;
    const files = action === "claim_files" || action === "release_files";
    const run = (lease?: WorkspaceClaimLease) => this.transact(root, signal, async state => {
      if (!matchesRun(state, input)) return fail("VERSION_CONFLICT");
      const integration = action === "resolve" && (resolution === "set_integration_status" ||
        resolution === "drop_task" || resolution === "settle_returned_worktree" ||
        (!resolution && !input.contractKey && !!input.integrationStatus));
      if (state && (action === "complete_run" || (action === "reset_corrupted" && this.enabled()))) {
        return this.lifecycle(root, state, input, lease);
      }
      if (state?.board.status === "draining") {
        if (!integration && action !== "read" && action !== "events" && action !== "update" && action !== "release_files") {
          return fail(this.enabled() ? "RUN_DRAINING" : "SWARM_INACTIVE");
        }
      } else if (!this.enabled()) return fail("SWARM_INACTIVE");
      if (action === "set_brief" && (!state || state.board.status === "completed")) return this.createBrief(root, input, state);
      if (!state) return fail("ROOT_NOT_FOUND");
      if (state.corrupted) return fail("SNAPSHOT_CORRUPTED");
      const actor = resolveActor(context, state, this.options.getAgentCapabilities?.(caller.id));
      if (!actor.bound) return fail("FORBIDDEN_ROLE");
      if (action === "read") return readBoard(context, state, actor, input);
      if (action === "events") return readEvents(context, state, actor, input);
      const nowMs = Math.max(this.now(), state.updatedAtMs);
      const result = files && lease ? await this.changeFiles(state, context, actor, input, lease, nowMs)
        : boardWrite(root, state, actor, input, nowMs);
      if (!result.ok) return result;
      let committed = state;
      if (!result.replayed) {
        const reservations = "reservations" in result && Array.isArray(result.reservations) ? result.reservations : state.reservations;
        const save = () => this.store.saveState(state, {
          board: result.board, reservations,
          shouldCommit: resolution === "drop_task" ? () => exitsStillValid(state, root.view, reservations, nowMs) : undefined,
          context: { action, actorAgentId: actor.agentId, actorRoleId: actor.roleId },
        });
        const saved = lease ? await lease.commit(claimRoot({
          ...state, board: result.board, reservations: [...reservations],
        }), save) : await save();
        if (!saved.ok) return saved;
        committed = saved.state;
      }
      const { taskId, taskVersion, messageId, contractKey, contractVersion, attempt, deduplicated, dropped,
        claimedPaths, alreadyHeldPaths, releasedPaths, returnedBy, reviewedBy, feedback } = result.receipt;
      return {
        ...boardResult(result.board, result.replayed), eventSeq: committed.journal?.seq ?? 0, taskId, taskVersion, attempt,
        ...(action === "send_back" && { taskStatus: "pending" as const, returnedBy, reviewedBy, feedback }),
        ...(action === "set_brief" && { brief: summarizeSwarmBrief(result.board.brief!) }),
        ...(files ? { claimedPaths, alreadyHeldPaths, releasedPaths } : { messageId, contractKey, contractVersion, deduplicated, dropped }),
      };
    }, input);
    if (files && (!context.member.workspaceId || context.member.markers.taskId !== input.taskId)) return fail("FORBIDDEN_ROLE");
    const terminal = action === "update" && (input.status === "done" || input.status === "failed");
    const settle = action === "send_back" || action === "complete_run" || resolution === "drop_task" || resolution === "reassign_task";
    if (!files && !terminal && !settle) return run();
    return this.withClaimLocks(paseo, context.localServerId, context.rootCommanderId,
      files ? [context.member.workspaceId!] : [], run);
  }

  async decideBrief(paseo: HostPaseoApi, input: SwarmBriefDecisionInput, signal?: AbortSignal) {
    const { rootCommanderId, workspaceId, operationId, expectedVersion, briefVersion, decision } = input;
    const context = await this.discover(paseo, { id: rootCommanderId }, { workspaceId, signal });
    if (!context.ok || context.rootCommanderId !== rootCommanderId || context.member.depth !== 0) return fail("FORBIDDEN_ROLE");
    const root = await this.prepare(paseo, context, { workspaceId, signal });
    return this.transact(root, signal, async state => {
      if (!state || !matchesRun(state, input)) return fail("VERSION_CONFLICT");
      if (!this.enabled()) return fail("SWARM_INACTIVE");
      const actor = resolveActor(context, state);
      const result = decideSwarmBrief(state.board, {
        actor, operationId, expectedVersion, briefVersion, decision, nowMs: Math.max(state.updatedAtMs, this.now()),
      });
      if (!result.ok) return result;
      const saved = result.replayed ? { ok: true as const, state } : await this.store.saveState(state, {
        board: result.board, context: { action: "decide_brief", actorAgentId: rootCommanderId, actorRoleId: actor.roleId },
        shouldCommit: () => !signal?.aborted && this.enabled(),
      });
      if (!saved.ok) return saved;
      return {
        ok: true as const, boardStatus: result.board.status, revision: result.board.revision, eventSeq: saved.state.journal?.seq ?? 0,
        brief: result.board.brief ? summarizeSwarmBrief(result.board.brief) : null,
      };
    });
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
    // A watchdog edge can commit immediately after the business snapshot.
    const latest = this.store.getState(localServerId, rootCommanderId);
    const state = latest?.board.runId === result.state.board.runId && latest.board.revision === result.state.board.revision
      ? latest : result.state;
    const { board } = state;
    const nowMs = this.now();
    const counts: WorkspaceSwarmBoardCounts = {
      total: board.tasks.length, pending: 0, claimed: 0, inProgress: 0, blocked: 0, done: 0, failed: 0, cancelled: 0,
    };
    const workspaces = taskWorkspaces(context, state);
    const waitingRefs = createSwarmWaitingRefResolver(board.tasks, board.contracts);
    const claimCounts = new Map<string, number>();
    const isolation = new Map(board.tasks.map(task => [task.taskId, task.isolation]));
    for (const claim of board.fileClaims ?? []) claimCounts.set(claim.taskId, (claimCounts.get(claim.taskId) ?? 0) + 1);
    const tasks = board.tasks.map(task => {
      counts[task.status === "in_progress" ? "inProgress" : task.status]++;
      const owner = task.ownerAgentId && root.view.liveAgentsById.get(task.ownerAgentId);
      const ownerWorkspaceId = (owner && owner.workspaceId) || null;
      const review = task.reviewHistory?.at(-1);
      return {
        ...taskSummary(task, ownerWorkspaceId ?? workspaces.get(task.taskId) ?? task.workspaceId),
        waitingRefs: waitingRefs(task.waitingOn, task.taskId), attempt: task.attempt,
        blockerSummary: task.blocker ? publicSummary(task.blocker) : null,
        needsContractReview: task.needsContractReview, ownerWorkspaceId, ownerNavigable: !!ownerWorkspaceId && !ownerExited(context, task),
        claimCount: claimCounts.get(task.taskId) ?? 0,
        reviewSummary: review ? {
          returnedBy: review.returnedBy, reviewedBy: review.reviewedBy, feedback: publicSummary(review.feedback),
          attempt: review.attempt, returnedAtMs: review.returnedAtMs,
        } : null,
      };
    });
    const contracts = board.contracts.slice(-64).map(contract => ({
      contractKey: contract.contractKey, version: contract.version, status: contract.status, summary: publicSummary(contract.title),
      taskId: contract.taskId ?? null, breaking: contract.breaking, updatedAtMs: contract.updatedAtMs,
    }));
    const fileClaims = (board.fileClaims ?? []).slice(-128).map(claim => ({
      path: claim.path, taskId: claim.taskId, ownerAgentId: claim.ownerAgentId, ownerRoleId: claim.roleId,
      isolation: isolation.get(claim.taskId), workspaceId: claim.workspaceId, claimedAtMs: claim.claimedAtMs,
    }));
    const recentMessages = board.messages.slice(-50).map(message => ({
      messageId: message.messageId, kind: message.kind, fromAgentId: message.authorAgentId,
      fromRoleId: message.authorRoleId, toAgentId: message.toAgentIds[0] ?? null, toRoleId: message.toRoleIds[0] ?? null,
      taskId: message.taskId ?? null, body: sanitizeSwarmText(message.body, 300), createdAtMs: message.createdAtMs,
    }));
    const summary = WorkspaceSwarmBoardSummarySchema.parse({
      snapshotUpdatedAtMs: nowMs, contracts, fileClaims, ...journalPosition(state),
      brief: board.brief ? summarizeSwarmBrief(board.brief) : null,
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

  async eventPage(paseo: HostPaseoApi, input: SwarmEventsInput, signal?: AbortSignal) {
    const { rootCommanderId, workspaceId, runId, generation, ...query } = input;
    const context = await this.discover(paseo, { id: rootCommanderId }, { signal, workspaceId });
    if (!context.ok || context.rootCommanderId !== rootCommanderId || context.member.depth !== 0) return null;
    const state = await this.store.ensureLoaded(context.localServerId, rootCommanderId, { readOnly: true });
    if (!state || state.corrupted || !matchesRun(state, input)) return null;
    if (!await this.isCurrentCommander(paseo, context, { workspaceId, signal }) || !this.isReady() || signal?.aborted) return null;
    return readSwarmEvents(state, query);
  }

  async changes(paseo: HostPaseoApi, input: SwarmChangesInput, signal?: AbortSignal) {
    const { rootCommanderId, workspaceId, afterSeq, limit } = input;
    const snapshot = await this.getWorkspaceBoardSnapshot(paseo, rootCommanderId, { workspaceId, signal });
    if (!snapshot || snapshot.state.corrupted || !matchesRun(snapshot.state, input)) return null;
    const { nextBeforeSeq, ...page } = readSwarmEvents(snapshot.state, { afterSeq, limit });
    const { sections, ids } = changedFields(page.events);
    const { tasks, counts, contracts, fileClaims, recentMessages, authoritativeCapacity, watchdog, brief } = snapshot.summary;
    return {
      ...page, changedSections: [...sections], tasks: tasks.filter(task => ids.has(task.taskId)),
      counts, contracts, fileClaims, recentMessages, authoritativeCapacity, watchdog, brief,
    };
  }

  badgeRuns(serverId: string) {
    return this.store.listLoadedRoots().filter(state => state.serverId === serverId && !state.corrupted).map(state => {
      const watchdog = this.watchdog.getSummary(rootKey(serverId, state.rootCommanderId));
      return {
        rootCommanderId: state.rootCommanderId, status: state.board.status,
        blockedTasks: state.board.tasks.filter(task => task.status === "blocked").length,
        warnings: watchdog?.warningCount ?? 0, errors: (watchdog?.errorCount ?? 0) + Number(state.board.brief?.status === "pending"),
      };
    });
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
    for (const claim of state.board.fileClaims ?? []) protectedIds.add(claim.ownerAgentId);
    for (const tree of state.board.returnedWorktrees ?? []) protectedIds.add(tree.ownerAgentId);
    for (const task of state.board.tasks) {
      if (task.ownerAgentId && (activeTask(task) || (task.isolation === "worktree" && task.integrationStatus !== "merged" && !task.dropped))) {
        protectedIds.add(task.ownerAgentId);
      }
    }
    for (const ticket of state.reservations) {
      if (ticket.status === "bound" && ticket.boundAgentId &&
          (!state.reconciled || !view || registrationPending(view, ticket, this.now()))) protectedIds.add(ticket.boundAgentId);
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
    // Record create.after synchronously so a scan already awaiting the host cannot prove exit.
    const serverId = swarmServerId(paseo, agent.id);
    if (serverId && !this.disposed && !agent.background) {
      const observed = new Set([agent.id]);
      for (const state of this.store.listLoadedRoots()) {
        if (state.serverId === serverId) this.observeRegistrations(state, observed);
      }
    }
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
          if (!checkSwarmBriefPlan(state.board.brief, state.board).ok) return;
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

  // A handshake is private to its subscriber. It must not advance the shared publication cursor.
  async subscriptionSync(
    paseo: HostPaseoApi, serverId: string, workspaceId: string, rootCommanderId: string, signal: AbortSignal,
  ): Promise<SubscriptionSyncResult> {
    const stopped = () => signal.aborted || !this.isReady();
    const readFailure = (error: unknown): SubscriptionSyncResult => {
      if (stopped() || error instanceof InvalidSwarmSnapshotError ||
          (error instanceof Error && error.name === "AbortError")) return { kind: "none" };
      return { kind: "retryable" };
    };
    try {
      const context = await this.discover(paseo, { id: rootCommanderId }, { workspaceId, signal });
      if (stopped()) return { kind: "none" };
      if (!context.ok) return context.code === "HOST_UNAVAILABLE" ? { kind: "retryable" } : { kind: "none" };
      if (context.localServerId !== serverId || context.rootCommanderId !== rootCommanderId) return { kind: "none" };
      const root = await this.prepare(paseo, context, { workspaceId, signal });
      if (stopped() || root.current === false) return { kind: "none" };
      if (root.current === null) return { kind: "retryable" };
      return await this.store.withRootLock<SubscriptionSyncResult>(serverId, rootCommanderId, async () => {
        const state = await this.store.ensureLoaded(serverId, rootCommanderId, { readOnly: true });
        if (this.validateRoot(root, signal)) return { kind: "none" };
        const currentServerId = swarmServerId(paseo, rootCommanderId);
        if (!currentServerId) return { kind: "retryable" };
        if (currentServerId !== serverId) return { kind: "none" };
        const nowMs = this.now();
        const key = rootKey(serverId, rootCommanderId);
        const latest = this.views.get(key);
        if (latest && latest.workspaceId !== workspaceId) return { kind: "none" };
        const view = latest && context.scanSeq < (this.lastCommittedScanSeq.get(key) ?? 0) ? latest : root.view;
        if (state && view === root.view) view.liveAgentsById = verifiedLiveAgents(state, context);
        const projected = state && !state.corrupted ? projectReconciledState(state, view, nowMs) : state;
        const capacity = projected && computeSwarmAuthoritativeCapacity(capacityInput(view, projected, nowMs));
        const watchdog = projected && this.evaluate(projected, view, nowMs);
        const event = swarmUpdatesEventSchema.parse({
          reason: "sync", rootCommanderId, runId: state?.board.runId ?? null, generation: state?.board.generation ?? 0,
          revision: state?.board.revision ?? 0, status: state?.board.status ?? null,
          ...(state ? journalPosition(state) : { eventSeq: 0, evictedThroughSeq: 0 }),
          warningCount: watchdog?.warningCount ?? 0, errorCount: watchdog?.errorCount ?? 0,
          totalAvailableSlots: capacity?.totalAvailableSlots ?? 0, totalReserved: capacity?.totalReserved ?? 0,
          updatedAtMs: Math.max(nowMs, state?.updatedAtMs ?? 0),
        });
        return { kind: "event", event };
      });
    } catch (error) {
      return readFailure(error);
    }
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
    const { eventSeq, evictedThroughSeq } = journalPosition(state);
    const since = this.publishedSeq.get(key) ?? 0;
    const { sections, ids } = changedFields((state.journal?.events ?? []).filter(event => event.seq > since));
    if (reason === "watchdog") sections.add("watchdog");
    if (reason === "capacity") sections.add("capacity");
    this.publishedSeq.set(key, eventSeq);
    const event = swarmUpdatesEventSchema.parse({
      eventSeq, evictedThroughSeq, changedTaskIds: [...ids].slice(0, 32), changedSections: [...sections],
      requiresFullRefresh: since < evictedThroughSeq || ids.size > 32 || reason === "lifecycle" || reason === "reset",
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
    const removed = await this.store.pruneExpiredSnapshots(nowMs, limit, async ({ serverId, rootCommanderId }, remove) => {
      const coordinator = this.coordinators.get(serverId);
      if (coordinator) {
        // The coordinator includes every current key held by this Root, even if its workspace was removed.
        return coordinator.withWorkspaceLocks({ serverId, rootCommanderId, workspaceIds: [] }, lease =>
          lease.commit({ serverId, rootCommanderId, board: { status: "completed", tasks: [] } }, remove));
      }
      // A first index build racing a cold sweep must observe the post-unlink snapshot.
      const pending = remove();
      this.coldPrunes.set(serverId, pending);
      try {
        await pending;
      } finally {
        this.coldPrunes.delete(serverId);
      }
    });
    for (const [key, view] of this.views) {
      if (!this.store.getState(view.localServerId, view.rootCommanderId)) {
        this.watchdog.removeRoot(key);
        this.conflictCache.delete(key);
        this.publishedSeq.delete(key);
        this.warningEdges.delete(key);
        this.views.delete(key);
      }
    }
    const loadedKeys = new Set(this.store.listLoadedRoots().map(state => rootKey(state.serverId, state.rootCommanderId)));
    for (const key of this.registrations.keys()) {
      if (!loadedKeys.has(key)) this.registrations.delete(key);
    }
    for (const key of this.lastBindingSeq.keys()) {
      if (!loadedKeys.has(key)) this.lastBindingSeq.delete(key);
    }
    for (const key of this.lastCommittedScanSeq.keys()) {
      if (!loadedKeys.has(key) && !this.views.has(key) && !this.inFlightScansByRoot.has(key)) {
        this.lastCommittedScanSeq.delete(key);
      }
    }
    return removed;
  }

  async flush() {
    await this.watchdog.flush();
    await this.store.flush();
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
    this.lastBindingSeq.clear();
    this.registrations.clear();
    this.inFlightScansByRoot.clear();
    this.warningEdges.clear();
    this.publishedSeq.clear();
    this.conflictCache.clear();
    this.coordinators.clear();
  }
}

export type SwarmPlanResult = Awaited<ReturnType<SwarmRuntimeService["planDispatch"]>>;
export type SwarmBoardActionResult = Awaited<ReturnType<SwarmRuntimeService["executeBoardAction"]>>;
