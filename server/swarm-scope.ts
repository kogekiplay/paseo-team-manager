import { readLabelValue, resolveEffectiveTeamConfig, resolveSessionIdentity, type EffectiveTeamConfig } from "../shared/policy.ts";
import { PARENT_AGENT_ID_LABEL, type TeamSettingsValues } from "../shared/settings.ts";
import type { SwarmActor } from "../shared/swarm-board.ts";
import type { SwarmCapacityAgent, SwarmLiveAgent } from "../shared/swarm-capacity.ts";
import { resolveSwarmModeState, type ResolvedSwarmModeState } from "../shared/swarm-mode.ts";
import {
  buildSwarmRootTree, parseSwarmAgentMarkers, resolveSwarmCapabilities, resolveSwarmMemberRoot,
  type SwarmHierarchyNode, type SwarmRootTree, type SwarmScopeAgentRecord, type SwarmScopeFailure,
} from "../shared/swarm-scope.ts";
import type { HostAgent, HostPaseoApi } from "./paseo-types.ts";

const SCAN_TIMEOUT_MS = 10_000;
const MAX_OVERLAP_RETRIES = 2;
let scanSequence = 0;
let closeBoundary = 0;
let evictionBoundary = 0;

export function nextSwarmScanSeq() {
  return ++scanSequence;
}

export function noteSwarmCloseBoundary() {
  closeBoundary++;
}

export function currentSwarmCloseBoundary() {
  return closeBoundary;
}

export function noteSwarmEvictionBoundary() {
  evictionBoundary++;
}

export function currentSwarmEvictionBoundary() {
  return evictionBoundary;
}

const REFRESH_TIMEOUT_MS = 500;
const PARENT_SERVER_ID_LABEL = "paseo.parent-server-id";

export interface SwarmHostAgentRecord extends SwarmScopeAgentRecord {
  readonly interrupted?: boolean;
  readonly cwd: string | null;
  readonly updatedAt: string | null;
  readonly nextTurnPending: boolean;
  readonly snapshot: HostAgent;
  readonly pendingPermission: boolean;
  readonly pendingPermissionsCount: number;
  readonly waitingOn: boolean;
  readonly dispatchId: string | null;
  readonly roleId: string | null;
}

export interface SwarmHostScanOptions {
  localServerId?: string | null;
  getOpenSeq?: (agentId: string) => number | undefined;
  isScanClosed?: (serverId: string, ids: Iterable<string>, scanSeq: number) => boolean;
  signal?: AbortSignal;
  includeArchived?: boolean;
  workspaceId?: string;
  cwd?: string;
  statuses?: readonly string[];
  maxPages?: number;
  pageLimit?: number;
}

type ScanErrorCode = "aborted" | "agent-list-unavailable" | "scan-truncated" | "scan-overlap" | "invalid-scan-options";
export type SwarmHostScanResult = {
  readonly agentsById: ReadonlyMap<string, SwarmHostAgentRecord>;
  readonly openSeqs?: ReadonlyMap<string, number | undefined>;
  readonly openSeqsOverlappedClose?: true;
  // Host-wide observations. Reservation reconciliation uses the Root-scoped map on LiveSwarmContext.
  readonly liveAgentsById: ReadonlyMap<string, SwarmLiveAgent>;
} & (
  | { ok: true; truncated: false; scanSeq: number }
  | { ok: false; errorCode: ScanErrorCode; truncated: boolean }
);

// A reusable directory belongs to the host that produced it, even if two hosts share agent IDs.
const scanHosts = new WeakMap<SwarmHostScanResult, { paseo: HostPaseoApi; serverId: string | null }>();

function text(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

export function normalizeAgent(agent: HostAgent & {
  parentServerId?: string | null; archived?: boolean; pendingPermission?: boolean; pendingPermissionsCount?: number;
}): SwarmHostAgentRecord {
  const { id, status } = agent;
  if (!text(id) || !text(status)) throw new Error("Invalid host snapshot");
  const labels = { ...agent.labels };
  const metadata = { ...agent.metadata };
  const parentAgentId = text(agent.parentAgentId) ?? text(metadata?.[PARENT_AGENT_ID_LABEL])
    ?? text(metadata?.parentAgentId) ?? readLabelValue(labels, PARENT_AGENT_ID_LABEL);
  const parentServerId = text(agent.parentServerId) ?? text(metadata?.[PARENT_SERVER_ID_LABEL])
    ?? text(metadata?.parentServerId) ?? readLabelValue(labels, PARENT_SERVER_ID_LABEL);
  const identity = resolveSessionIdentity({ parentAgentId, labels, metadata, title: agent.title, background: agent.background });
  const pending = agent.pendingPermission === true || agent.attentionReason === "permission";
  const pendingPermissionsCount = Math.max(
    agent.pendingPermissions?.length ?? 0, pending ? 1 : 0,
    Number.isSafeInteger(agent.pendingPermissionsCount) ? agent.pendingPermissionsCount! : 0,
  );
  return {
    id, status, labels, metadata, parentAgentId, parentServerId,
    nextTurnPending: Boolean(agent.nextTurnPending), snapshot: { ...agent, labels, metadata, parentAgentId },
    workspaceId: text(agent.workspaceId) ?? text(metadata?.workspaceId)
      ?? text(metadata?.["paseo.workspace-id"]) ?? readLabelValue(labels, "paseo.workspace-id"),
    cwd: text(agent.cwd) ?? text(metadata?.cwd) ?? readLabelValue(labels, "paseo.cwd"),
    archived: agent.archived === true, archivedAt: agent.archivedAt ?? null, background: agent.background === true,
    provider: agent.provider ?? null, model: agent.model ?? null, title: agent.title ?? null, updatedAt: agent.updatedAt ?? null,
    pendingPermission: pendingPermissionsCount > 0, pendingPermissionsCount,
    waitingOn: (agent.waitingOn ?? 0) > 0 || (agent.localWaitingOn ?? 0) > 0,
    roleId: identity.roleSource === "title" ? null : identity.roleId,
    dispatchId: parseSwarmAgentMarkers(labels, metadata).dispatchId,
  };
}

function liveAgent(record: SwarmHostAgentRecord): SwarmLiveAgent {
  const { dispatchId, labels, parentAgentId, roleId, workspaceId, status } = record;
  return {
    dispatchId, labels, parentAgentId, roleId, workspaceId, status, provider: record.provider,
    createNonce: parseSwarmAgentMarkers(labels, record.metadata).createNonce,
  };
}

function hasForeignParent(record: SwarmHostAgentRecord, localServerId: string): boolean {
  const label = readLabelValue(record.labels, PARENT_SERVER_ID_LABEL);
  return (record.parentServerId != null && record.parentServerId !== localServerId) || (label !== null && label !== localServerId);
}

// Some host versions ignore cancellation. Race the read itself and detach listeners on every exit.
export async function boundedRead<T>(read: () => Promise<T>, signal: AbortSignal | undefined, timeoutMs: number): Promise<T> {
  if (signal?.aborted || timeoutMs <= 0) throw new Error("Host read stopped");
  const request = read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(new Error("Host read stopped"));
    timer = setTimeout(stop, timeoutMs);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
  try {
    const result = await Promise.race([request, stopped]);
    if (signal?.aborted) throw new Error("Host read stopped");
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

function scanFailure(errorCode: ScanErrorCode): SwarmHostScanResult {
  return { ok: false, errorCode, agentsById: new Map(), liveAgentsById: new Map(), truncated: errorCode === "scan-truncated" };
}

export function scanSwarmHostAgents(paseo: HostPaseoApi, options: SwarmHostScanOptions = {}) {
  return readDirectory(paseo, options, Date.now() + SCAN_TIMEOUT_MS);
}

// Internal readers can restart pagination. Explicit callers retain the original scan and its provenance.
export async function scanConsistentSwarmHostAgents(paseo: HostPaseoApi, options: SwarmHostScanOptions) {
  const deadline = Date.now() + SCAN_TIMEOUT_MS;
  for (let attempt = 0; attempt <= MAX_OVERLAP_RETRIES; attempt++) {
    const scan = await readDirectory(paseo, options, deadline);
    if (!scan.ok || !scan.openSeqsOverlappedClose) return scan;
  }
  return scanFailure("scan-overlap");
}

async function readDirectory(
  paseo: HostPaseoApi,
  { localServerId, getOpenSeq, isScanClosed, signal, includeArchived = false, workspaceId, cwd, statuses,
    maxPages = 50, pageLimit = 100 }: SwarmHostScanOptions,
  deadline: number,
): Promise<SwarmHostScanResult> {
  if (signal?.aborted) return scanFailure("aborted");
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || !Number.isSafeInteger(pageLimit) || pageLimit < 1) {
    return scanFailure("invalid-scan-options");
  }
  if (statuses && !statuses.every((status): status is HostAgent["status"] =>
    ["running", "initializing", "idle", "error", "closed"].includes(status))) return scanFailure("invalid-scan-options");
  const agentsById = new Map<string, SwarmHostAgentRecord>();
  const liveAgentsById = new Map<string, SwarmLiveAgent>();
  const seen = new Set<string>();
  const local = text(localServerId);
  const directory = text(cwd);
  const scanSeq = nextSwarmScanSeq();
  const closeBefore = currentSwarmCloseBoundary();
  const evictionBefore = currentSwarmEvictionBoundary();
  let cursor: string | undefined;
  let serverId: string | null = null;
  try {
    for (let index = 0; index < maxPages; index++) {
      const page = cursor ? { limit: pageLimit, cursor } : { limit: pageLimit };
      const readPage = () => {
        // Keep SDK filters and lightweight adapters' flat options in sync, including on fallback.
        const filter = {
          includeBackground: true,
          ...(includeArchived && { includeArchived: true }),
          ...(workspaceId !== undefined && { workspaceId }),
          ...(directory && { cwd: directory }),
          ...(statuses !== undefined && { statuses: [...statuses] }),
        };
        const query = { page, ...page, ...filter, filter, signal };
        return boundedRead(() => paseo.agents.list(query), signal, deadline - Date.now());
      };
      let result;
      try {
        result = await readPage();
      } catch (error) {
        // Targeted scans need archive coverage to establish that a checkout is idle.
        if (!includeArchived || workspaceId !== undefined || directory || statuses !== undefined || cursor ||
            signal?.aborted || !(error instanceof Error) || error.name === "AbortError" ||
            !/includeArchived/i.test(error.message) ||
            !/unknown|unsupported|not supported|unrecognized|unexpected/i.test(error.message)) throw error;
        includeArchived = false;
        result = await readPage();
      }
      if (signal?.aborted) return scanFailure("aborted");
      if (!Array.isArray(result.entries) || ("error" in result && result.error) || ("ok" in result && result.ok === false)) {
        return scanFailure("agent-list-unavailable");
      }
      for (const { agent } of result.entries) {
        const record = normalizeAgent(agent);
        if (!agentsById.size) serverId = serverIdFor(paseo, record.id);
        agentsById.set(record.id, record);
        // A later page can supersede a previously live snapshot.
        liveAgentsById.delete(record.id);
        if (record.archived || record.archivedAt || record.background || record.status === "closed") continue;
        if (local && hasForeignParent(record, local)) continue;
        liveAgentsById.set(record.id, liveAgent(record));
      }
      const next = result.pageInfo?.nextCursor ?? ("nextCursor" in result ? result.nextCursor : null);
      if (next == null || next === "") {
        if (result.pageInfo?.hasMore) return scanFailure("scan-truncated");
        // A row may have been captured before a close and delivered after the next open.
        // Sample generations once for the final directory, guarding the entire pagination interval.
        const openSeqs = getOpenSeq && new Map<string, number | undefined>();
        if (getOpenSeq && openSeqs) {
          for (const id of agentsById.keys()) openSeqs.set(id, getOpenSeq(id));
        }
        const overlap = evictionBefore !== currentSwarmEvictionBoundary() || (closeBefore !== currentSwarmCloseBoundary() &&
          (!isScanClosed || !serverId || isScanClosed(serverId, agentsById.keys(), scanSeq)));
        const scan: SwarmHostScanResult = {
          ok: true, agentsById, liveAgentsById, truncated: false, scanSeq,
          ...(overlap ? { openSeqsOverlappedClose: true as const } : openSeqs && { openSeqs }),
        };
        scanHosts.set(scan, { paseo, serverId });
        return scan;
      }
      if (typeof next !== "string" || !next.trim() || seen.has(next)) return scanFailure("scan-truncated");
      seen.add(next);
      cursor = next;
    }
    return scanFailure("scan-truncated");
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) return scanFailure("aborted");
    return scanFailure("agent-list-unavailable");
  }
}

export interface ResolveLiveSwarmContextInput {
  actorAgentId: string;
  getOpenSeq?: SwarmHostScanOptions["getOpenSeq"];
  isScanClosed?: SwarmHostScanOptions["isScanClosed"];
  settings: TeamSettingsValues;
  homeDir?: string;
  signal?: AbortSignal;
  scanResult?: SwarmHostScanResult;
  /** The dashboard may inspect a closed Commander only as that Commander. */
  allowClosedRootRead?: boolean;
  /** Member tools verify the whole chain before loading a sleeping parent. normalizeBindings decides how to treat those rows. */
  inspectSleepingAncestors?: boolean;
  /** Runtime discovery distinguishes failed lookups from missing members. Standalone scope checks deny both as orphans. */
  reportRefreshFailures?: boolean;
  normalizeBindings?: (serverId: string, rootCommanderId: string, directory: Map<string, SwarmHostAgentRecord>) => Promise<void>;
  nowMs?: number;
  knownRunId?: string | null;
  authorizedLeadAgentIds?: ReadonlySet<string>;
  allowLeadSpawn?: boolean;
  hasNativeCreate?: boolean;
  isReadOnlyRole?: boolean;
}

export interface LiveSwarmContext {
  readonly ok: true;
  readonly resumeDeadlineMs?: number;
  readonly resumingOwners?: ReadonlySet<string>;
  readonly scanSeq: number;
  readonly agentOpenSeqs?: ReadonlyMap<string, number | undefined>;
  readonly directory: ReadonlyMap<string, SwarmHostAgentRecord>;
  readonly localServerId: string;
  readonly rootCommanderId: string;
  readonly root: SwarmHostAgentRecord;
  readonly member: SwarmHierarchyNode;
  readonly team: EffectiveTeamConfig;
  readonly swarm: ResolvedSwarmModeState;
  readonly tree: SwarmRootTree;
  readonly capabilities: ReturnType<typeof resolveSwarmCapabilities>;
  readonly agentsById: ReadonlyMap<string, SwarmHostAgentRecord>;
  readonly liveAgentsById: ReadonlyMap<string, SwarmLiveAgent>;
}

type ContextFailure = ScanErrorCode | SwarmScopeFailure | "server-id-unavailable";
export type LiveSwarmContextResult = LiveSwarmContext | { ok: false; code: ContextFailure; reason: string };

function serverIdFor(paseo: HostPaseoApi, agentId: string) {
  try {
    return text(paseo.agents.ref(agentId)?.address?.serverId);
  } catch {
    return null;
  }
}

// Nested Commanders form independent pools, but their local upstream edges
// must also be acyclic before a create or open hook can grant membership.
export async function verifySwarmRootAncestors(
  paseo: HostPaseoApi, root: SwarmScopeAgentRecord, chain: Map<string, SwarmScopeAgentRecord>,
  localServerId: string, signal: AbortSignal, memberIds: readonly string[],
): Promise<boolean> {
  const visited = new Set([root.id, ...memberIds]);
  return !await completeRootAncestors(paseo, root, chain, localServerId, signal, visited);
}

async function completeRootAncestors(
  paseo: HostPaseoApi, root: SwarmScopeAgentRecord, chain: Map<string, SwarmScopeAgentRecord>,
  localServerId: string, signal: AbortSignal | undefined, visited: Set<string>,
): Promise<ContextFailure | undefined> {
  let current = root;
  for (let hops = 0; ; hops++) {
    if (signal?.aborted) return "aborted";
    const identity = resolveSessionIdentity(current);
    const parentId = identity.parentAgentId;
    if (identity.kind === "conflict") return "role-conflict";
    if (!parentId || (current.parentServerId && current.parentServerId !== localServerId) ||
        (identity.parentServerId && identity.parentServerId !== localServerId)) return;
    if (visited.has(parentId)) return "cycle";
    if (hops >= 16) return "depth-overflow";
    visited.add(parentId);
    let parent = chain.get(parentId);
    if (!parent) {
      try {
        const ref = paseo.agents.ref(parentId);
        if (!text(ref?.address?.serverId)) return "server-id-unavailable";
        if (ref.address.serverId !== localServerId) return "cross-host";
        const snapshot = await boundedRead(() => ref.refresh(), signal, REFRESH_TIMEOUT_MS);
        if (!text(ref?.address?.serverId)) return "server-id-unavailable";
        if (ref.address.serverId !== localServerId) return "cross-host";
        if (snapshot === null) return "orphan-parent";
        if (!snapshot || !("agent" in snapshot) || ("error" in snapshot && snapshot.error) ||
            ("ok" in snapshot && snapshot.ok === false)) return "agent-list-unavailable";
        if (snapshot.agent === null) return;
        if (snapshot.agent === undefined) return "orphan-parent";
        if (snapshot.agent.id !== parentId) return "agent-list-unavailable";
        parent = normalizeAgent(snapshot.agent);
        chain.set(parentId, parent);
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) return "aborted";
        return "agent-list-unavailable";
      }
    }
    current = parent;
  }
}

async function completeChain(
  paseo: HostPaseoApi, agents: Map<string, SwarmHostAgentRecord>, localServerId: string,
  { actorAgentId, signal, allowClosedRootRead, inspectSleepingAncestors }: ResolveLiveSwarmContextInput,
) {
  let id = actorAgentId;
  const visited = new Set<string>();
  // Membership stops at the Commander. Check its upstream edges separately, even through archives.
  for (let depth = 0; depth <= 2; depth++) {
    visited.add(id);
    let record = agents.get(id);
    if (!record) {
      const ref = paseo.agents.ref(id);
      const serverId = text(ref?.address?.serverId);
      if (!serverId) return "server-id-unavailable";
      if (serverId !== localServerId) return "cross-host";
      const snapshot = await boundedRead(() => ref.refresh(), signal, REFRESH_TIMEOUT_MS);
      if (snapshot === null) return;
      if (!snapshot || !("agent" in snapshot) || ("error" in snapshot && snapshot.error) ||
          ("ok" in snapshot && snapshot.ok === false)) return "agent-list-unavailable";
      if (snapshot.agent?.id !== id) return;
      record = normalizeAgent(snapshot.agent);
      agents.set(id, record);
    }
    const identity = resolveSessionIdentity(record);
    if (record.status === "closed" && !inspectSleepingAncestors && !(depth === 0 && allowClosedRootRead && identity.isCommander)) return;
    if (record.archived || record.archivedAt || record.background ||
        !identity.parentAgentId || identity.kind === "conflict" ||
        hasForeignParent(record, localServerId)) return;
    if (identity.isCommander) {
      const failure = await completeRootAncestors(paseo, record, agents, localServerId, signal, visited);
      // Independent Commanders can outlive their parent. Unavailable reads still deny scope.
      return failure === "orphan-parent" ? undefined : failure;
    }
    id = identity.parentAgentId;
  }
}

// Brief approval follows ancestry, not the role and depth rules for granting Swarm membership.
export async function resolveCreationParentRoot(
  paseo: HostPaseoApi, parentId: string, localServerId: string,
  pendingByAgent: ReadonlyMap<string, string>, signal?: AbortSignal,
): Promise<{ kind: "pending"; rootCommanderId: string } | { kind: "verified_unrelated" } | { kind: "lookup_failed" }> {
  const visited = new Set<string>();
  let directory: ReadonlyMap<string, SwarmHostAgentRecord> | undefined;
  let id = parentId;
  while (!visited.has(id) && visited.size < 16) {
    visited.add(id);
    const rootCommanderId = pendingByAgent.get(id);
    if (rootCommanderId) return { kind: "pending", rootCommanderId };
    let record = directory?.get(id);
    if (!record) {
      try {
        const ref = paseo.agents.ref(id);
        const serverId = text(ref.address?.serverId);
        if (serverId && serverId !== localServerId) return { kind: "verified_unrelated" };
        if (serverId) {
          const snapshot = await boundedRead(() => ref.refresh(), signal, REFRESH_TIMEOUT_MS);
          if (snapshot?.agent?.id === id) record = normalizeAgent(snapshot.agent);
        }
      } catch {
        // A complete local directory can still verify an ancestor when refresh is unavailable.
      }
      if (!record && !directory) {
        const scan = await scanConsistentSwarmHostAgents(paseo, { localServerId, signal });
        if (!scan.ok || scanHosts.get(scan)?.serverId !== localServerId) return { kind: "lookup_failed" };
        directory = scan.agentsById;
        record = directory.get(id);
      }
    }
    if (!record) return { kind: "lookup_failed" };
    const identity = resolveSessionIdentity(record);
    if (identity.kind === "conflict") return { kind: "lookup_failed" };
    if (identity.isNestedCommander || !identity.parentAgentId || hasForeignParent(record, localServerId)) {
      return { kind: "verified_unrelated" };
    }
    id = identity.parentAgentId;
  }
  return { kind: "lookup_failed" };
}

export async function resolveLiveSwarmContext(
  paseo: HostPaseoApi, input: ResolveLiveSwarmContextInput,
): Promise<LiveSwarmContextResult> {
  const { actorAgentId, settings, homeDir, signal, knownRunId, authorizedLeadAgentIds } = input;
  function fail(code: ContextFailure, reason: string = code): LiveSwarmContextResult {
    return { ok: false, code, reason };
  }
  if (signal?.aborted) return fail("aborted");
  if (!text(actorAgentId)) return fail("orphan-parent");
  const localServerId = serverIdFor(paseo, actorAgentId);
  if (!localServerId) return fail("server-id-unavailable");
  const scan = input.scanResult ?? await scanConsistentSwarmHostAgents(paseo, {
    localServerId, signal, getOpenSeq: input.getOpenSeq, isScanClosed: input.isScanClosed,
  });
  if (!scan.ok) return fail(scan.errorCode);
  const source = scanHosts.get(scan);
  if (source?.paseo !== paseo || (source.serverId && source.serverId !== localServerId)) return fail("cross-host");
  const directory = new Map(scan.agentsById);
  try {
    const failure = await completeChain(paseo, directory, localServerId, input);
    if (failure) return fail(failure);
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) return fail("aborted");
    return fail(input.reportRefreshFailures ? "agent-list-unavailable" : "orphan-parent");
  }
  if (signal?.aborted) return fail("aborted");
  const currentServerId = serverIdFor(paseo, actorAgentId);
  if (!currentServerId) return fail("server-id-unavailable");
  if (currentServerId !== localServerId) return fail("cross-host");

  const swarm = resolveSwarmModeState(settings.swarmMode, input.nowMs);
  if (input.normalizeBindings) {
    let ancestor = directory.get(actorAgentId);
    for (let depth = 0; ancestor && depth <= 2; depth++) {
      const identity = resolveSessionIdentity(ancestor);
      if (identity.isCommander) {
        await input.normalizeBindings(localServerId, ancestor.id, directory);
        break;
      }
      ancestor = identity.parentAgentId ? directory.get(identity.parentAgentId) : undefined;
    }
  }
  const actor = directory.get(actorAgentId);
  const allowClosedRootRead = input.allowClosedRootRead === true && actor?.status === "closed" &&
    resolveSessionIdentity(actor).isCommander;
  const scope = { localServerId, maxDepth: swarm.maxDepth, authorizedLeadAgentIds, allowClosedRootRead };
  const resolution = resolveSwarmMemberRoot({ ...scope, agentId: actorAgentId, agentsById: directory, knownRunId });
  if (!resolution.ok) return fail(resolution.reason);
  const { rootCommanderId } = resolution;
  const root = directory.get(rootCommanderId)!;
  const team = resolveEffectiveTeamConfig({ ...root, settings, homeDir });
  if (!team.enabled) return fail("team-disabled", team.source);
  const tree = buildSwarmRootTree({ ...scope, rootCommanderId, agents: [...directory.values()] });
  const member = tree.nodesById.get(actorAgentId);
  if (!member) return fail("orphan-parent");
  const capabilities = resolveSwarmCapabilities({
    roleKind: member.roleKind, maxDepth: swarm.maxDepth, swarmActive: swarm.active,
    allowLeadSpawn: input.allowLeadSpawn === true && !tree.frozenBranchAgentIds.has(actorAgentId),
    hasNativeCreate: input.hasNativeCreate === true, isReadOnlyRole: input.isReadOnlyRole === true || root.status === "closed",
  });

  // Capacity includes overflow and unmanaged rows. Only verified members can satisfy a reservation.
  const agentsById = new Map([[rootCommanderId, root]]);
  const liveAgentsById = new Map<string, SwarmLiveAgent>();
  for (const { agentId } of tree.poolAgents) {
    const agent = directory.get(agentId)!;
    agentsById.set(agentId, agent);
    if (tree.nodesById.has(agentId)) liveAgentsById.set(agentId, { ...liveAgent(agent), rootCommanderId });
  }
  return {
    ok: true, scanSeq: scan.scanSeq, directory, localServerId, rootCommanderId, root, member, team, swarm, tree,
    ...(scan.openSeqs && !scan.openSeqsOverlappedClose && { agentOpenSeqs: scan.openSeqs }),
    capabilities, agentsById, liveAgentsById,
  };
}

export function buildSwarmActorFromContext(
  context: LiveSwarmContext, { runId, generation, leadTaskId }: Pick<SwarmActor, "runId" | "generation" | "leadTaskId">,
): SwarmActor {
  const { localServerId, rootCommanderId, member, agentsById, swarm } = context;
  // Resolution for discovery may have preceded selection of the board. Check the whole chain against its run.
  const proof = resolveSwarmMemberRoot({
    agentId: member.agentId, agentsById, localServerId, maxDepth: swarm.maxDepth, knownRunId: runId,
  });
  const bound = proof.ok && proof.rootCommanderId === rootCommanderId && proof.roleId === member.roleId &&
    member.serverId === localServerId && !!text(runId) && Number.isSafeInteger(generation) && generation >= 0;
  return {
    serverId: localServerId, rootCommanderId, runId, generation, agentId: member.agentId,
    roleId: member.roleId ?? "commander", bound,
    ...(bound && context.capabilities.canSpawnHelpers && leadTaskId ? { leadTaskId } : {}),
  };
}

export function toSwarmCapacityAgents(tree: SwarmRootTree): SwarmCapacityAgent[] {
  return [...tree.poolAgents];
}
