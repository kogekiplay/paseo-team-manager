import { normalizeLabelKey, readLabelValue, resolveSessionIdentity, type SessionIdentity } from "./policy.ts";
import { METADATA_KEYS, PLUGIN_ID } from "./settings.ts";
import { isCommanderSwarmPoolChild, type SwarmMaxDepth } from "./swarm-mode.ts";
import type { SwarmBoard } from "./swarm-board.ts";
import type { SwarmReservationLedger } from "./swarm-capacity.ts";

export const SWARM_LABEL_KEYS = {
  runId: `${PLUGIN_ID}.swarm-run-id`,
  taskId: `${PLUGIN_ID}.swarm-task-id`,
  dispatchId: `${PLUGIN_ID}.swarm-dispatch-id`,
  depth: `${PLUGIN_ID}.swarm-depth`,
  lead: `${PLUGIN_ID}.swarm-lead`,
} as const;
export const SWARM_METADATA_KEYS = {
  ...SWARM_LABEL_KEYS,
  createNonce: `${PLUGIN_ID}.swarm-create-nonce`,
} as const;
export const SWARM_WORKER_LABEL_KEYS = {
  rootCommanderId: `${PLUGIN_ID}.swarm-root-commander-id`,
  runId: SWARM_LABEL_KEYS.runId,
  generation: `${PLUGIN_ID}.swarm-generation`,
  workerId: `${PLUGIN_ID}.swarm-worker-id`,
  depth: SWARM_LABEL_KEYS.depth,
} as const;

export type SwarmRoleKind = "commander" | "lead" | "worker" | "helper";
type SwarmDepth = 0 | 1 | 2;

export type SwarmRunScope = Pick<SwarmBoard, "serverId" | "rootCommanderId" | "runId" | "generation">;

export interface SwarmManualBindingRecord extends SwarmRunScope {
  agentId: string;
  parentAgentId: string;
  roleId: string;
  presetId: string;
  taskId: string;
  dispatchId: string;
  attempt: number;
  depth: 1 | 2;
  leadFlag: boolean;
  workspaceId: string;
  provider: string;
}

// Input from the live host resolver, never from tool arguments or persisted labels alone.
export interface SwarmRunMember extends SwarmRunScope {
  agentId: string;
  roleId: string;
  roleKind: SwarmRoleKind;
  parentAgentId: string | null;
  parentServerId?: string | null;
  bound: boolean;
  status: string;
  background?: boolean;
  archived?: boolean;
  archivedAt?: string | null;
  taskId?: string;
  attempt?: number;
  dispatchId?: string;
  workspaceId?: string | null;
  provider?: string | null;
  createNonce?: string | null;
}

export function matchesSwarmRunScope(board: SwarmRunScope, member: SwarmRunScope): boolean {
  return member.serverId === board.serverId && member.rootCommanderId === board.rootCommanderId
    && member.runId === board.runId && member.generation === board.generation;
}

export function isSwarmRunMember(
  board: SwarmBoard, member: SwarmRunMember, reservations: SwarmReservationLedger,
): boolean {
  if (!member.bound || !matchesSwarmRunScope(board, member) || member.background || member.archived || member.archivedAt
    || (member.parentServerId && member.parentServerId !== board.serverId)
    || !activeStatuses.has(member.status)) return false;
  if (member.agentId === board.rootCommanderId) {
    return member.roleKind === "commander" && member.parentAgentId === null && !member.taskId && !member.dispatchId;
  }
  const task = board.tasks.find(task => task.taskId === member.taskId);
  if (!task || task.attempt !== member.attempt || task.roleId !== member.roleId || task.dropped ||
      task.awaitingRedispatch || task.returnedBy === member.agentId ||
      (task.ownerAgentId && task.ownerAgentId !== member.agentId)) return false;
  const ticket = reservations.find(item => item.dispatchId === member.dispatchId);
  if (!ticket || ticket.status !== "bound" || ticket.boundAgentId !== member.agentId ||
      ticket.rootCommanderId !== board.rootCommanderId || ticket.runId !== board.runId || ticket.generation !== board.generation ||
      ticket.taskId !== task.taskId || (ticket.taskAttempt ?? 1) !== task.attempt || ticket.returnedBy === member.agentId ||
      ticket.roleId !== task.roleId || ticket.parentAgentId !== member.parentAgentId ||
      ticket.targetProvider.toLowerCase() !== member.provider?.trim().toLowerCase() ||
      (ticket.autoDispatch && !ticket.createNonce) ||
      (ticket.consumedAtMs != null && (ticket.consumedAtMs < ticket.createdAtMs || ticket.consumedAtMs > ticket.expiresAtMs)) ||
      (ticket.createNonce ?? null) !== (member.createNonce ?? null)) return false;
  const workspace = ticket.consumedWorkspaceId ?? ticket.targetWorkspaceId ?? ticket.workspaceId;
  if (workspace !== member.workspaceId || (ticket.targetWorkspaceId && ticket.targetWorkspaceId !== workspace) ||
      (task.workspaceId && task.workspaceId !== workspace) ||
      board.returnedWorktrees?.some(tree => tree.workspaceId === workspace)) return false;
  if (task.parentTaskId) {
    const parent = board.tasks.find(item => item.taskId === task.parentTaskId);
    return ticket.depth === 2 && member.roleKind === "helper" && !!parent?.allowLeadSpawn &&
      !!parent.ownerAgentId && parent.ownerAgentId === member.parentAgentId && !parent.parentTaskId;
  }
  return ticket.depth === 1 && member.parentAgentId === board.rootCommanderId &&
    member.roleKind === (task.allowLeadSpawn ? "lead" : "worker");
}

export interface SwarmScopeAgentRecord {
  readonly id: string;
  readonly parentAgentId?: string | null;
  readonly parentServerId?: string | null;
  readonly status: string;
  readonly background?: boolean;
  readonly archived?: boolean;
  readonly archivedAt?: string | null;
  readonly workspaceId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly title?: string | null;
  readonly provider?: string | null;
  readonly model?: string | null;
}

export interface SwarmAgentMarkers {
  readonly runId: string | null;
  readonly taskId: string | null;
  readonly dispatchId: string | null;
  readonly createNonce: string | null;
  readonly declaredDepth: SwarmDepth | null;
  readonly leadFlag: boolean;
}

function markerId(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 256 || /[\s\p{Cc}]/u.test(value)) return null;
  return value;
}

function markerDepth(value: unknown): SwarmDepth | null {
  if (value === 0 || value === "0") return 0;
  if (value === 1 || value === "1") return 1;
  if (value === 2 || value === "2") return 2;
  return null;
}

export function parseSwarmAgentMarkers(
  labels?: SwarmScopeAgentRecord["labels"], metadata?: SwarmScopeAgentRecord["metadata"],
): SwarmAgentMarkers {
  function marker(key: string) {
    const value = readLabelValue(labels, key) ?? metadata?.[key];
    return typeof value === "string" ? value.trim() : value;
  }
  const lead = marker(SWARM_LABEL_KEYS.lead);
  return {
    runId: markerId(marker(SWARM_LABEL_KEYS.runId)),
    taskId: markerId(marker(SWARM_LABEL_KEYS.taskId)),
    dispatchId: markerId(marker(SWARM_LABEL_KEYS.dispatchId)),
    createNonce: markerId(metadata?.[SWARM_METADATA_KEYS.createNonce]),
    declaredDepth: markerDepth(marker(SWARM_LABEL_KEYS.depth)),
    leadFlag: lead === true || lead === "1" || (typeof lead === "string" && lead.toLowerCase() === "true"),
  };
}

// Resident identity survives assignment changes. Only the live host can attest to the agent and server.
export interface SwarmWorkerMarkers {
  rootCommanderId: string;
  runId: string;
  generation: number;
  workerId: string;
  depth: 1 | 2;
  createNonce: string | null;
}

export function buildSwarmWorkerMarkers(input: SwarmWorkerMarkers) {
  if (!markerId(input.rootCommanderId) || !markerId(input.runId) || !markerId(input.workerId) ||
      !Number.isSafeInteger(input.generation) || input.generation < 0 || (input.depth !== 1 && input.depth !== 2) ||
      (input.createNonce !== null && !markerId(input.createNonce))) throw new TypeError("Invalid Swarm worker markers");
  const keys = SWARM_WORKER_LABEL_KEYS;
  const labels = {
    [keys.rootCommanderId]: input.rootCommanderId, [keys.runId]: input.runId,
    [keys.generation]: String(input.generation), [keys.workerId]: input.workerId, [keys.depth]: String(input.depth),
  };
  const metadata = { ...labels, ...(input.createNonce && { [SWARM_METADATA_KEYS.createNonce]: input.createNonce }) };
  return { labels, metadata };
}

const workerMarkerKeys = new Set<string>(Object.values(SWARM_WORKER_LABEL_KEYS));

export function parseSwarmWorkerMarkers(
  labels?: SwarmScopeAgentRecord["labels"], metadata?: SwarmScopeAgentRecord["metadata"],
): SwarmWorkerMarkers | null {
  const keys = SWARM_WORKER_LABEL_KEYS;
  const values = new Map<string, string>();
  let createNonce: string | null = null;
  for (const source of [labels, metadata]) {
    for (const [rawKey, raw] of Object.entries(source ?? {})) {
      const key = normalizeLabelKey(rawKey);
      if (key === SWARM_LABEL_KEYS.taskId || key === SWARM_LABEL_KEYS.dispatchId) return null;
      if (key === SWARM_METADATA_KEYS.createNonce) {
        createNonce = markerId(raw);
        if (source === labels || rawKey !== key || !createNonce) return null;
        continue;
      }
      if (!workerMarkerKeys.has(key)) continue;
      const numeric = key === keys.generation || key === keys.depth;
      const value = numeric && typeof raw === "number" ? String(raw) : markerId(raw);
      if (!value || (values.has(key) && values.get(key) !== value)) return null;
      values.set(key, value);
    }
  }
  const rootCommanderId = values.get(keys.rootCommanderId);
  const runId = values.get(keys.runId);
  const workerId = values.get(keys.workerId);
  const depth = markerDepth(values.get(keys.depth));
  const generation = Number(values.get(keys.generation));
  if (!rootCommanderId || !runId || !workerId || !depth || !Number.isSafeInteger(generation) ||
      generation < 0 || String(generation) !== values.get(keys.generation)) return null;
  return { rootCommanderId, runId, workerId, generation, depth, createNonce };
}

interface SwarmScopeOptions {
  localServerId: string | null | undefined;
  maxDepth: SwarmMaxDepth;
  authorizedLeadAgentIds?: ReadonlySet<string>;
  allowClosedRootRead?: boolean;
}

export interface SwarmScopedAgent {
  readonly agentId: string;
  readonly serverId: string | null;
  readonly rootCommanderId: string;
  readonly parentAgentId: string | null;
  readonly parentServerId: string | null;
  readonly roleId: string | null;
  readonly sessionKind: SessionIdentity["kind"];
  readonly workspaceId: string | null;
  readonly status: string;
  readonly provider: string | null;
  readonly model: string | null;
}

export interface SwarmHierarchyNode extends SwarmScopedAgent {
  readonly roleKind: SwarmRoleKind;
  readonly depth: SwarmDepth;
  readonly markers: SwarmAgentMarkers;
}

export type SwarmScopeFailure =
  | "cycle" | "cross-host" | "orphan-parent" | "depth-overflow" | "archived" | "background"
  | "inactive" | "role-conflict" | "team-disabled" | "unmanaged-child" | "run-mismatch";

export type SwarmMemberResolution =
  | (SwarmHierarchyNode & { ok: true; reason: null })
  | { ok: false; agentId: string; reason: SwarmScopeFailure };

export interface SwarmRootTree {
  readonly rootCommanderId: string;
  // Only verified members are eligible for tools. The pool and archive edges also cover untrusted rows.
  readonly nodesById: ReadonlyMap<string, SwarmHierarchyNode>;
  readonly poolAgents: readonly SwarmScopedAgent[];
  readonly parentByAgentId: ReadonlyMap<string, string>;
  readonly childrenByParentId: ReadonlyMap<string, readonly string[]>;
  // Watchdog input and the direct branches whose allowLeadSpawn must be withheld.
  readonly depthOverflowAgentIds: readonly string[];
  readonly frozenBranchAgentIds: ReadonlySet<string>;
}

// Same host checks as the server's hasLocalParent, with the address supplied by the caller.
function hasLocalParentServer(
  agent: SwarmScopeAgentRecord, identity: SessionIdentity, localServerId: SwarmScopeOptions["localServerId"],
) {
  const local = localServerId?.trim() || undefined;
  const explicit = agent.parentServerId?.trim();
  return (!explicit || explicit === local) && (identity.parentServerId === null || identity.parentServerId === local);
}

const activeStatuses = new Set(["initializing", "idle", "running", "error"]);

// A nested Commander owns a separate pool, but its local parent edges still have to be acyclic.
function hasCommanderCycle(
  commander: SwarmScopeAgentRecord, visited: Set<string>, localServerId: SwarmScopeOptions["localServerId"],
  lookup: (id: string) => SwarmScopeAgentRecord | undefined,
): boolean {
  let current = commander;
  for (;;) {
    const identity = resolveSessionIdentity(current);
    const parentId = identity.parentAgentId;
    if (!parentId || !hasLocalParentServer(current, identity, localServerId)) return false;
    if (visited.has(parentId)) return true;
    const parent = lookup(parentId);
    if (!parent || parent.id !== parentId) return false;
    visited.add(parentId);
    current = parent;
  }
}

function membershipFailure(
  agent: SwarmScopeAgentRecord, identity: SessionIdentity, rootRead?: SwarmScopeOptions,
): SwarmScopeFailure | null {
  if (agent.archived || agent.archivedAt) return "archived";
  if (agent.background) return "background";
  if (!activeStatuses.has(agent.status)) {
    if (agent.status !== "closed" || !identity.isCommander || rootRead?.allowClosedRootRead !== true) return "inactive";
    if (!hasLocalParentServer(agent, identity, rootRead.localServerId)) return "cross-host";
  }
  if (identity.kind === "conflict") return "role-conflict";
  if (agent.metadata?.[METADATA_KEYS.teamEnabled] === false) return "team-disabled";
  // Title prefixes and historical presets are display hints, not proof of membership.
  if (identity.kind === "unmanaged-child" || identity.roleSource === "title") return "unmanaged-child";
  return null;
}

function scopedAgent(
  agent: SwarmScopeAgentRecord, identity: SessionIdentity, rootCommanderId: string, localServerId: SwarmScopeOptions["localServerId"],
): SwarmScopedAgent {
  return {
    agentId: agent.id, serverId: localServerId?.trim() || null, rootCommanderId,
    parentAgentId: identity.isCommander ? null : identity.parentAgentId,
    parentServerId: identity.isCommander ? null : agent.parentServerId?.trim() || identity.parentServerId,
    roleId: identity.roleId, sessionKind: identity.kind, workspaceId: agent.workspaceId ?? null,
    status: agent.status, provider: agent.provider ?? null, model: agent.model ?? null,
  };
}

function hierarchyNode(
  agent: SwarmScopedAgent, markers: SwarmAgentMarkers, depth: SwarmDepth, options: SwarmScopeOptions,
): SwarmHierarchyNode {
  // Reducing the configured depth revokes future delegation. Existing Helpers still belong to the Root.
  let roleKind: SwarmRoleKind = "worker";
  if (depth === 0) roleKind = "commander";
  else if (depth === 2) roleKind = "helper";
  else if (options.maxDepth === 2 && options.authorizedLeadAgentIds?.has(agent.agentId)) roleKind = "lead";
  return { ...agent, roleKind, depth, markers };
}

export function resolveSwarmMemberRoot(input: SwarmScopeOptions & {
  agentId: string;
  agentsById: ReadonlyMap<string, SwarmScopeAgentRecord>;
  knownRunId?: string | null;
}): SwarmMemberResolution {
  const { agentId, agentsById, localServerId, knownRunId } = input;
  const fail = (reason: SwarmScopeFailure): SwarmMemberResolution => ({ ok: false, agentId, reason });
  const visited = new Set<string>();
  let currentId = agentId;
  let member: { agent: SwarmScopeAgentRecord; identity: SessionIdentity; markers: SwarmAgentMarkers } | undefined;
  // Report broken parent chains even for untagged agents, without granting them a role.
  let unmanaged = false;
  for (const depth of [0, 1, 2] as const) {
    const agent = agentsById.get(currentId);
    if (!agent || agent.id !== currentId) return fail("orphan-parent");
    visited.add(currentId);
    const identity = resolveSessionIdentity(agent);
    // A closed Commander can inspect its own board, never authorize a descendant.
    const failure = membershipFailure(agent, identity, depth === 0 ? input : undefined);
    if (failure === "unmanaged-child") unmanaged = true;
    else if (failure) return fail(failure);
    const markers = parseSwarmAgentMarkers(agent.labels, agent.metadata);
    member ??= { agent, identity, markers };
    const parentId = identity.parentAgentId;
    if (identity.isCommander) {
      if (parentId && hasCommanderCycle(agent, visited, localServerId, id => agentsById.get(id))) return fail("cycle");
      if (unmanaged) return fail("unmanaged-child");
      const scoped = scopedAgent(member.agent, member.identity, currentId, localServerId);
      return { ok: true, reason: null, ...hierarchyNode(scoped, member.markers, depth, input) };
    }
    if (!parentId) return fail("orphan-parent");
    if (!hasLocalParentServer(agent, identity, localServerId)) return fail("cross-host");
    if (visited.has(parentId)) return fail("cycle");
    if (knownRunId != null && markers.runId !== knownRunId.trim()) return fail("run-mismatch");
    currentId = parentId;
  }
  return fail("depth-overflow");
}

export function buildSwarmRootTree(input: SwarmScopeOptions & {
  rootCommanderId: string;
  agents: readonly SwarmScopeAgentRecord[];
}): SwarmRootTree {
  const { rootCommanderId, agents, localServerId } = input;
  const nodesById = new Map<string, SwarmHierarchyNode>();
  const poolAgents: SwarmScopedAgent[] = [];
  const parentByAgentId = new Map<string, string>();
  const childrenByParentId = new Map<string, string[]>();
  const depthOverflowAgentIds: string[] = [];
  const frozenBranchAgentIds = new Set<string>();
  const tree = {
    rootCommanderId, nodesById, poolAgents, parentByAgentId, childrenByParentId, depthOverflowAgentIds, frozenBranchAgentIds,
  };

  const directory = new Map<string, { agent: SwarmScopeAgentRecord; identity: SessionIdentity }>();
  const children = new Map<string, Set<string>>();
  for (const agent of agents) {
    // A later snapshot can move or archive an agent from an earlier page.
    const previous = directory.get(agent.id)?.identity.parentAgentId;
    if (previous) children.get(previous)?.delete(agent.id);
    const identity = resolveSessionIdentity(agent);
    directory.set(agent.id, { agent, identity });
    const parentId = identity.parentAgentId;
    if (!parentId || !hasLocalParentServer(agent, identity, localServerId)) continue;
    const siblings = children.get(parentId) ?? new Set<string>();
    siblings.add(agent.id);
    children.set(parentId, siblings);
  }

  const root = directory.get(rootCommanderId);
  if (!root?.identity.isCommander || membershipFailure(root.agent, root.identity, input)) return tree;
  if (root.identity.parentAgentId &&
      hasCommanderCycle(root.agent, new Set([rootCommanderId]), localServerId, id => directory.get(id)?.agent)) return tree;
  const commander = scopedAgent(root.agent, root.identity, rootCommanderId, localServerId);
  const rootMarkers = parseSwarmAgentMarkers(root.agent.labels, root.agent.metadata);
  nodesById.set(rootCommanderId, hierarchyNode(commander, rootMarkers, 0, input));

  // Traverse beyond the authorization boundary for capacity and archive protection only.
  const queue = [{ id: rootCommanderId, depth: 0, branchId: rootCommanderId }];
  for (const parent of queue) {
    const childIds: string[] = [];
    for (const id of children.get(parent.id) ?? []) {
      const { agent, identity } = directory.get(id)!;
      // A closed parent is still a path to occupied slots, but cannot grant membership.
      if (agent.archived || !isCommanderSwarmPoolChild({
        background: agent.background, archivedAt: agent.archivedAt, isCommander: identity.isCommander,
      })) continue;
      if (agent.status === "closed" && !children.get(id)?.size) continue;
      const depth = parent.depth + 1;
      const branchId = depth === 1 ? id : parent.branchId;
      childIds.push(id);
      parentByAgentId.set(id, parent.id);
      queue.push({ id, depth, branchId });
      if (agent.status === "closed") continue;
      const scoped = scopedAgent(agent, identity, rootCommanderId, localServerId);
      poolAgents.push(scoped);
      if (depth > 2) {
        depthOverflowAgentIds.push(id);
        frozenBranchAgentIds.add(branchId);
      } else if (nodesById.has(parent.id) && !membershipFailure(agent, identity)) {
        const markers = parseSwarmAgentMarkers(agent.labels, agent.metadata);
        nodesById.set(id, hierarchyNode(scoped, markers, depth === 1 ? 1 : 2, input));
      }
    }
    if (childIds.length) childrenByParentId.set(parent.id, childIds);
  }
  return tree;
}

export function collectSwarmAncestorIds(tree: SwarmRootTree, agentId: string): string[] {
  const ids: string[] = [];
  let parent = tree.parentByAgentId.get(agentId);
  while (parent) {
    ids.push(parent);
    parent = tree.parentByAgentId.get(parent);
  }
  return ids;
}

export function collectSwarmDescendantIds(tree: SwarmRootTree, agentId: string): string[] {
  const ids = [...tree.childrenByParentId.get(agentId) ?? []];
  for (const id of ids) {
    for (const child of tree.childrenByParentId.get(id) ?? []) ids.push(child);
  }
  return ids;
}

export function isWithinSwarmSubtree(tree: SwarmRootTree, actorAgentId: string, targetAgentId: string): boolean {
  const actor = tree.nodesById.get(actorAgentId);
  const target = tree.nodesById.get(targetAgentId);
  if (!actor || !target) return false;
  if (actorAgentId === targetAgentId || actor.roleKind === "commander") return true;
  return actor.roleKind === "lead" && target.roleKind === "helper" && target.parentAgentId === actorAgentId;
}

export function resolveSwarmCapabilities({
  roleKind, maxDepth, swarmActive, allowLeadSpawn, hasNativeCreate, isReadOnlyRole,
}: {
  roleKind: SwarmRoleKind;
  maxDepth: SwarmMaxDepth;
  swarmActive: boolean;
  allowLeadSpawn: boolean;
  hasNativeCreate: boolean;
  isReadOnlyRole: boolean;
}) {
  const canWriteBoard = swarmActive && !isReadOnlyRole;
  const canSpawnHelpers = canWriteBoard && roleKind === "lead" && maxDepth === 2 && allowLeadSpawn && hasNativeCreate;
  const canPlanSwarm = canSpawnHelpers || (canWriteBoard && roleKind === "commander" && hasNativeCreate);
  const maxSubtreeDepth: SwarmDepth = canSpawnHelpers ? 1 : canPlanSwarm ? maxDepth : 0;
  return {
    canReadBoard: swarmActive, canWriteBoard, canPlanSwarm, canSpawnHelpers, maxSubtreeDepth,
    needsParentRelay: swarmActive && roleKind !== "commander" && (isReadOnlyRole || !hasNativeCreate),
  };
}
