import { formatQueueWaitMinutes, type AgentMessageQueueSummary } from "../shared/message-queue.ts";
import { hasLocalParent, readLiveAgentMessageQueues, type QueueSettings } from "./agent-message-queue.ts";
import { isDeepStrictEqual } from "node:util";
import { resolveDesktopQaSettings } from "../shared/desktop-qa-settings.ts";
import { defineAgentTool, type PluginHookRequests } from "@getpaseo/plugin/server";
import { z } from "zod";
import { describeHostQaLanes, detectHostPlatform, planDesktopQaDispatch, resolveFreefallRoleTier, type HostPlatform } from "../shared/freefall-qa.ts";
import type { DesktopQaCoordinator } from "./desktop-qa-lock.ts";
import {
  archiveStaleSubagentsInputSchema, archiveStaleSubagentsOutputSchema, type ArchiveStaleSubagentsInput, type ArchiveStaleSubagentsOutput,
  reloadIdleSessionsOutputSchema, type ClearSessionOverridesInput, type ClearSessionOverridesOutput, type ProviderCatalogEntry,
  type ReloadIdleSessionsOutput, type WorkspaceTeamAgent, type WorkspaceTeamAgentSchema,
} from "../shared/contracts.ts";
import {
  findSelectableModel, getCatalogControlDefaults, resolvePresetMembers, resolveTeamMember,
  summarizeResolvedMember, type ResolvedTeamMember,
} from "../shared/catalog-defaults.ts";
import { resolveSessionIdentity, normalizeDirectoryPath, readLabelValue, resolveEffectiveTeamConfig, resolveSubagentRoleId } from "../shared/policy.ts";
import {
  isSessionTitleTeamEnabled, MAX_SESSION_TITLE_CHARS, normalizeStoredSessionTitle, parseManagedSessionTitle,
  resolveSessionTitleManagementState, sanitizeCommanderSessionTitle,
} from "../shared/session-title.ts";
import { managedSessionTitlePatch, probeSessionTitleCapability, sessionTitleFailureMessage, type SessionTitleWriter } from "./session-title.ts";
import { buildMemberCreateAgentParams, formatModelPoolCandidates, formatSwarmCollabGuidance, formatSwarmDispatchStyleGuidance, formatSwarmModeInstructions, type DriftedSubagentPromptItem } from "../shared/prompt-builder.ts";
import {
  computeSwarmCapacitySummary, isCommanderSwarmPoolChild, resolveSwarmModeState, resolveSwarmTotalConcurrencyCap,
  shouldOverrideMemberProviderForSwarm, type ResolvedSwarmModeState, type SwarmCapacitySummary,
} from "../shared/swarm-mode.ts";
import { isSwarmMemberDispatchable } from "../shared/swarm-plan.ts";
import { formatToolCallErrorText, RosterSnapshotSchema } from "../shared/roster-timeline.ts";
import { evaluateSubagentSync, selectSubagentTargetSpec } from "../shared/team-sync.ts";
import {
  CLOSED_ARCHIVE_GRACE_MS, selectSubagentsToArchive, selectSwarmManagedArchivePlan, type SubagentHygieneCandidate,
} from "../shared/subagent-hygiene.ts";
import { parseSwarmAgentMarkers } from "../shared/swarm-scope.ts";
import { getSwarmReservationEffectiveExpiryMs, type SwarmAuthoritativeCapacity } from "../shared/swarm-capacity.ts";
import type { SwarmRuntimeService } from "./swarm-runtime.ts";
import type { SwarmRootRuntimeState } from "./swarm-store.ts";
import {
  AUTO_PROVIDER, computeMemberConfigFingerprint, FeatureValueSchema, formatProviderModel, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL,
  parseSessionMemberOverrides, SessionMemberOverrideSchema, type SessionMemberOverridesMap, type TeamMember, type TeamPreset, type TeamSettingsValues,
} from "../shared/settings.ts";
import { asCatalogRead, sameSwarmSnapshot, sessionModeKey, swarmServerId, type CatalogSnapshotInput, type SessionRuntime } from "./hooks.ts";
import type { ProviderCatalogCache, ProviderCatalogReadResult } from "./provider-catalog-cache.ts";
import type { HostAgent, HostAgentListOptions, HostPaseoApi } from "./paseo-types.ts";
import type { RosterHistory } from "./roster-history.ts";

type PaseoAgent = HostAgent;
type PaseoApi = HostPaseoApi;
export type CatalogCache = Pick<ProviderCatalogCache, "ensureFreshDetailed"> | Pick<ProviderCatalogCache, "ensureFresh">;
const emptyCatalog: ProviderCatalogReadResult = { providers: [], fresh: false, unchanged: true };

export async function readToolCatalog(
  cache: CatalogCache | undefined, paseo: PaseoApi, cwd: string, options: { timeoutMs?: number } = {},
): Promise<ProviderCatalogReadResult> {
  if (!cache) return emptyCatalog;
  if ("ensureFreshDetailed" in cache) return cache.ensureFreshDetailed(paseo, { cwd, ...options });
  // Older catalog sources have no way to confirm the snapshot's epoch.
  return { providers: await cache.ensureFresh(paseo, { cwd, ...options }), fresh: false, unchanged: true };
}

const activeAgentStatuses: HostAgent["status"][] = ["initializing", "idle", "running", "error"];
const cleanupStatuses: HostAgent["status"][] = [...activeAgentStatuses, "closed"];

export function isActiveCommander(agent: PaseoAgent): boolean {
  return !agent.archivedAt && resolveSessionIdentity(agent).isCommander && activeAgentStatuses.includes(agent.status);
}

function matchesCommander(current: PaseoAgent | undefined, caller: { id: string; parentAgentId: string | null; background: boolean }): current is PaseoAgent {
  return !!current && current.id === caller.id && !caller.background && isActiveCommander(current) &&
    (!caller.parentAgentId || resolveSessionIdentity(current).parentAgentId === caller.parentAgentId);
}

export function isBusyAgentStatus(status: string): boolean {
  return status === "running" || status === "initializing";
}

class AgentListAbortedError extends Error {
  readonly name = "AbortError";
}

async function listAgents(
  paseo: PaseoApi,
  options: Pick<HostAgentListOptions, "includeBackground" | "filter">,
  matches: (agent: PaseoAgent) => boolean,
  signal?: AbortSignal,
  includeArchived = false,
): Promise<PaseoAgent[]> {
  const agents = new Map<string, PaseoAgent>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    if (signal?.aborted) throw new AgentListAbortedError();
    const { entries, pageInfo } = await paseo.agents.list({ ...options, page: { limit: 200, cursor } });
    if (signal?.aborted) throw new AgentListAbortedError();
    for (const { agent } of entries) {
      if (matches(agent) && (includeArchived || !agent.archivedAt) && (options.includeBackground || !agent.background)) agents.set(agent.id, agent);
    }
    cursor = pageInfo.nextCursor ?? undefined;
    if (pageInfo.hasMore && !cursor?.trim()) throw new Error("会话列表分页不完整，已暂停归档。");
    if (!cursor) break;
    if (seenCursors.size >= 99) throw new Error("会话列表分页超限，已暂停归档。");
    if (seenCursors.has(cursor)) throw new Error("会话列表分页重复，无法确认列表完整。");
    seenCursors.add(cursor);
    // Let concurrent panel reads propagate cancellation before requesting another page.
    if (signal && includeArchived) await new Promise<void>(resolve => setImmediate(resolve));
  } while (cursor);
  return [...agents.values()];
}

interface BatchOptions { concurrency?: number; timeoutMs?: number }

async function processBatch<T>(items: T[], options: BatchOptions, processItem: (item: T) => Promise<void>) {
  const queue = items.values();
  const limit = options.concurrency ?? 6;
  async function worker() {
    for (const item of queue) await processItem(item);
  }
  await Promise.all(Array.from({ length: Math.min(items.length, Number.isSafeInteger(limit) && limit > 0 ? limit : 6) }, worker));
}

class SessionTimeout extends Error {}
async function sessionCall<T>(op: "refresh" | "reload" | "archive", call: () => Promise<T>, { timeoutMs = 6000 }: BatchOptions) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SessionTimeout(`${op} 超时（${timeoutMs} ms），未自动重试。`)), timeoutMs);
    });
    // The host does not expose cancellation. Never continue a timed-out refresh into a mutation.
    return await Promise.race([call(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function markConfiguration(runtime: SessionRuntime | undefined, agentId: string, mode: string) {
  const previous = runtime?.configGeneration.get(agentId);
  const config = {
    generation: (previous?.generation ?? 0) + 1,
    openedGeneration: previous?.openedGeneration ?? 0,
    mode, reloading: false,
  };
  runtime?.configGeneration.set(agentId, config);
  return config;
}

// An open.before callback is only an attempted launch. Keep this generation
// pending until the host actually completes it, including after a batch timeout.
export async function reloadGeneration(
  handle: ReturnType<PaseoApi["agents"]["ref"]>, current: PaseoAgent, runtime?: SessionRuntime,
) {
  const mode = sessionModeKey(current.metadata);
  const config = runtime?.configGeneration.get(current.id) ?? markConfiguration(runtime, current.id, mode);
  config.mode = mode;
  config.reloading = true;
  config.openedGeneration = Math.min(config.openedGeneration, config.generation - 1);
  try {
    await handle.reload();
    config.openedGeneration = config.generation;
  } finally {
    config.reloading = false;
  }
}

export async function handleReloadIdleSessions(
  paseo: PaseoApi, options: BatchOptions & { runtime?: SessionRuntime } = {},
): Promise<ReloadIdleSessionsOutput> {
  const statuses: HostAgent["status"][] = ["idle", "running", "initializing"];
  let agents: PaseoAgent[];
  try {
    // Finish every page before changing any sessions, even if a later page fails.
    agents = await listAgents(paseo, { includeBackground: false, filter: { statuses } },
      (agent) => statuses.includes(agent.status));
  } catch (error) {
    return reloadIdleSessionsOutputSchema.parse({
      ok: false, reloadedCount: 0, skippedRunningCount: 0, failedCount: 0,
      error: formatToolCallErrorText(error) ?? "无法获取会话列表。",
    });
  }

  let reloadedCount = 0;
  let skippedRunningCount = 0;
  let failedCount = 0;
  let firstError: string | null = null;
  await processBatch(agents, options, agent => queueCommanderWrite(agent.id, async hold => {
    if (isBusyAgentStatus(agent.status)) {
      skippedRunningCount++;
      return;
    }
    try {
      const ref = paseo.agents.ref(agent.id);
      // reload() can interrupt a turn. Recheck each candidate immediately before calling it.
      if (typeof ref.refresh !== "function") throw new Error("无法确认会话仍为空闲。");
      const current = (await sessionCall("refresh", () => ref.refresh(), options))?.agent;
      if (!current || current.id !== agent.id) throw new Error("无法确认会话仍为空闲。");
      if (current.archivedAt || current.background) return;
      if (current.status !== "idle") {
        if (isBusyAgentStatus(current.status)) skippedRunningCount++;
        return;
      }
      const reload = reloadGeneration(ref, current, options.runtime);
      hold(reload);
      await sessionCall("reload", () => reload, options);
      reloadedCount++;
    } catch (error) {
      failedCount++;
      firstError ??= formatToolCallErrorText(error) ?? "无法重载空闲会话。";
    }
  }));
  return reloadIdleSessionsOutputSchema.parse({
    ok: failedCount === 0, reloadedCount, skippedRunningCount, failedCount, error: firstError,
  });
}

export function listWorkspaceAgents(
  paseo: PaseoApi,
  { workspaceId, cwd, homeDir, includeBackground = false, signal }: {
    workspaceId: string | null;
    cwd?: string;
    homeDir: string;
    includeBackground?: boolean;
    signal?: AbortSignal;
  },
): Promise<PaseoAgent[]> {
  const directory = cwd && normalizeDirectoryPath(cwd, homeDir);
  return listAgents(paseo, { includeBackground }, (agent) => workspaceId
    ? agent.workspaceId === workspaceId
    : Boolean(directory && normalizeDirectoryPath(agent.cwd, homeDir) === directory), signal);
}

function listCommanderChildren(paseo: PaseoApi, commanderId: string, statuses: HostAgent["status"][], signal?: AbortSignal) {
  return listAgents(paseo, {
    includeBackground: false,
    filter: { labels: { [PARENT_AGENT_ID_LABEL]: commanderId }, statuses },
  }, agent => hasLocalParent(paseo, resolveSessionIdentity(agent), commanderId) && statuses.includes(agent.status), signal);
}

export function listCommanderActiveChildren(paseo: PaseoApi, commanderId: string, signal?: AbortSignal): Promise<PaseoAgent[]> {
  return listCommanderChildren(paseo, commanderId, activeAgentStatuses, signal);
}

// A second scan can invalidate an earlier workspace row. Keep tombstones and
// changed identities for existing IDs, only appending verified active children.
export function listCommanderPanelSnapshots(
  paseo: PaseoApi, commanderId: string, workspaceAgents: ReadonlyMap<string, PaseoAgent>, signal?: AbortSignal,
): Promise<PaseoAgent[]> {
  return listAgents(paseo, {
    includeBackground: true,
    filter: { labels: { [PARENT_AGENT_ID_LABEL]: commanderId }, statuses: cleanupStatuses },
  }, agent => workspaceAgents.has(agent.id) || (
    !agent.archivedAt && !agent.background && activeAgentStatuses.includes(agent.status) &&
    hasLocalParent(paseo, resolveSessionIdentity(agent), commanderId)
  ), signal, true);
}

// Panel scans can return tombstones. Count only after the caller merges and scopes the rows.
export function projectSwarmCapacity(capacity: SwarmAuthoritativeCapacity): SwarmCapacitySummary | undefined {
  if (!capacity.totalCap) return;
  return {
    totalCap: capacity.totalCap, totalRunning: capacity.totalRunning, totalIdle: capacity.totalStandby,
    totalAvailableSlots: capacity.totalAvailableSlots, capacityKnown: capacity.capacityKnown,
    reservedCount: capacity.totalReserved, pendingWakeupCount: capacity.totalPendingWakeup, authoritative: true,
  };
}

export function createRoleCapacityLookup(
  agents: readonly Pick<WorkspaceTeamAgent, "roleId" | "status" | "sessionKind">[], totalCap?: number | null,
  authoritative?: SwarmAuthoritativeCapacity,
) {
  const countsByRole = new Map<string, { runningCount: number; idleCount: number }>();
  let totalRunning = 0;
  for (const { roleId, status, sessionKind } of agents) {
    const busy = isBusyAgentStatus(status);
    if (busy) totalRunning++;
    if (!roleId || (sessionKind !== undefined && sessionKind !== "team-member")) continue;
    const key = roleId.toLowerCase();
    const counts = countsByRole.get(key) ?? { runningCount: 0, idleCount: 0 };
    if (busy) counts.runningCount++;
    if (status === "idle") counts.idleCount++;
    countsByRole.set(key, counts);
  }
  const totalAvailableSlots = totalCap == null ? Infinity : Math.max(0, totalCap - totalRunning);
  return ({ roleId, maxConcurrency }: { roleId: string; maxConcurrency: number }) => {
    const { runningCount, idleCount } = countsByRole.get(roleId.toLowerCase()) ?? { runningCount: 0, idleCount: 0 };
    const role = authoritative?.byRole[roleId.toLowerCase()];
    if (role) return { runningCount: role.running, idleCount, availableSlots: role.available };
    const effectiveCap = Math.min(maxConcurrency, totalCap ?? Infinity);
    const availableSlots = Math.min(Math.max(0, effectiveCap - runningCount), totalAvailableSlots);
    return { runningCount, idleCount, availableSlots };
  };
}

export function toWorkspaceTeamAgent(agent: PaseoAgent, panelWorkspaceId?: string | null): z.output<typeof WorkspaceTeamAgentSchema> {
  const { parentAgentId, roleId, kind, isCommander, commanderSource, conflictReason, protectedFromParentArchive } = resolveSessionIdentity(agent);
  const background = agent.background === true;
  const metadataPreset = agent.metadata?.[METADATA_KEYS.presetId];
  const labeledPreset = readLabelValue(agent.labels, LABEL_KEYS.preset);
  const storedPreset = typeof metadataPreset === "string" ? metadataPreset.trim() : undefined;
  const presetId = (kind === "team-member" && labeledPreset) || storedPreset || labeledPreset || null;
  return {
    agentId: agent.id,
    title: agent.title,
    roleId, sessionKind: kind, commanderSource, conflictReason, protectedFromParentArchive,
    presetId,
    parentAgentId,
    provider: agent.provider,
    model: agent.model,
    modeId: agent.currentModeId,
    thinkingOptionId: agent.thinkingOptionId ?? agent.effectiveThinkingOptionId ?? null,
    status: agent.status,
    agentWorkspaceId: agent.workspaceId ?? null,
    cwd: agent.cwd || null,
    isExternalWorktree: Boolean(panelWorkspaceId && agent.workspaceId && agent.workspaceId !== panelWorkspaceId),
    isCommander,
    background,
    updatedAt: agent.updatedAt,
  };
}

export function planWorkspaceAgentSync(
  agent: PaseoAgent,
  view: WorkspaceTeamAgent,
  commanderId: string,
  resolved: readonly ResolvedTeamMember[],
  presetId: string,
  catalogProviders: readonly ProviderCatalogEntry[] = [],
  paseo?: PaseoApi,
) {
  const identity = resolveSessionIdentity(agent);
  const { roleId, parentAgentId, kind } = identity;
  if (kind !== "team-member" || !roleId || parentAgentId !== commanderId || agent.status === "closed" || agent.archivedAt) return null;
  if (identity.parentServerId && (!paseo || !hasLocalParent(paseo, identity, commanderId))) return null;
  const target = resolved.find(({ member }) => member.roleId.toLowerCase() === roleId);
  const spec = selectSubagentTargetSpec(agent, target);
  return evaluateSubagentSync({
    ...view,
    thinkingOptionId: agent.thinkingOptionId ?? null,
    effectiveThinkingOptionId: agent.effectiveThinkingOptionId,
    options: agent.options,
  }, target, presetId, spec && getCatalogControlDefaults(spec, catalogProviders));
}

function hygieneCandidate(agent: PaseoAgent, syncStatus?: string | null): SubagentHygieneCandidate {
  // A title prefix helps display a role but does not establish ownership for cleanup.
  const { id, labels, metadata, status, archivedAt, background, workspaceId, updatedAt } = agent;
  return {
    agentId: id, roleId: resolveSubagentRoleId({ labels, metadata }),
    status, archivedAt, background, workspaceId, updatedAt, syncStatus,
    protectedFromParentArchive: agent.nextTurnPending || resolveSessionIdentity(agent).protectedFromParentArchive,
  };
}

function swarmArchiveFlags(agent: PaseoAgent, state?: SwarmRootRuntimeState | null): Partial<SubagentHygieneCandidate> {
  const markers = parseSwarmAgentMarkers(agent.labels, agent.metadata);
  if (!state || state.corrupted) return { hasActiveSwarmTask: !!markers.runId };
  // A native single-ticket member can be bound before it claims the task or has any run labels.
  const bound = state.reservations.find(ticket => ticket.status === "bound" &&
    ticket.boundAgentId === agent.id && ticket.runId === state.board.runId && ticket.generation === state.runGeneration);
  const worker = state.workerPool?.workers.find(row => row.agentId === agent.id);
  const retiring = worker?.state === "retiring" || worker?.state === "retired";
  const tasks = state.board.tasks.filter(task => task.ownerAgentId === agent.id ||
    task.participations?.some(item => item.agentId === agent.id) ||
    (bound?.taskId === task.taskId && (bound.taskAttempt ?? 1) === task.attempt) ||
    (markers.runId === state.board.runId && markers.taskId === task.taskId));
  return {
    isSwarmPoolWorker: !!worker, swarmWorkerState: worker?.state,
    hasActiveSwarmClaim: state.board.claims?.some(claim => claim.agentId === agent.id),
    swarmPoolRetireRequested: retiring,
    swarmPoolKeepIdle: !!worker && !retiring && state.board.status === "active" &&
      (state.workerPool?.desiredByRole[worker.roleId.toLowerCase()] ?? 0) > 0,
    hasUnmergedWorktree: !!state.board.returnedWorktrees?.some(tree => tree.ownerAgentId === agent.id) ||
      tasks.some(task => task.isolation === "worktree" && task.integrationStatus !== "merged" && !task.dropped),
    hasActiveSwarmTask: !!state.board.fileClaims?.some(claim => claim.ownerAgentId === agent.id) ||
      (state.board.status !== "completed" && tasks.some(task => task.status !== "done" && task.status !== "failed")),
    hasPendingSwarmReservation: state.reservations.some(ticket => ticket.status === "reserved" &&
      getSwarmReservationEffectiveExpiryMs(ticket) > Date.now() &&
      ticket.runId === markers.runId && ticket.dispatchId === markers.dispatchId),
  };
}

// Closed Helpers have already left the live tree. Verify both parent edges
// and their original run before selecting them from the cleanup directory.
function isManagedHelper(paseo: PaseoApi, child: PaseoAgent, lead: PaseoAgent, state: SwarmRootRuntimeState) {
  const identity = resolveSessionIdentity(child);
  const parent = resolveSessionIdentity(lead);
  const helper = parseSwarmAgentMarkers(child.labels, child.metadata);
  const markers = parseSwarmAgentMarkers(lead.labels, lead.metadata);
  const { serverId, board } = state;
  if (state.corrupted || helper.runId !== board.runId || markers.runId !== board.runId) return false;
  const task = board.tasks.find(item => item.taskId === helper.taskId);
  const parentTask = board.tasks.find(item => item.taskId === markers.taskId);
  return identity.kind === "team-member" && identity.roleSource !== "title" &&
    parent.kind === "team-member" && parent.roleSource !== "title" && markers.leadFlag &&
    parentTask?.allowLeadSpawn && parentTask.ownerAgentId === lead.id && parentTask.roleId === parent.roleId &&
    helper.declaredDepth === 2 && task?.parentTaskId === parentTask.taskId && task.roleId === identity.roleId &&
    (!task.ownerAgentId || task.ownerAgentId === child.id) &&
    hasLocalParent(paseo, identity, lead.id) &&
    swarmServerId(paseo, lead.id) === serverId && swarmServerId(paseo, child.id) === serverId;
}

function listCleanupDirectory(paseo: PaseoApi, signal?: AbortSignal) {
  // Background descendants can cascade too, even though they are never candidates.
  return listAgents(paseo, { includeBackground: true, filter: { statuses: cleanupStatuses } },
    (agent) => cleanupStatuses.includes(agent.status), signal);
}

function liveParents(directory: readonly PaseoAgent[]) {
  const ids = new Set<string>();
  // Every ancestor has at least one outgoing edge. Include both sides of
  // conflicting parent signals: the daemon follows the stored label.
  for (const child of directory) {
    const label = readLabelValue(child.labels, PARENT_AGENT_ID_LABEL);
    if (label) ids.add(label);
    if (child.parentAgentId?.trim()) ids.add(child.parentAgentId.trim());
  }
  return ids;
}

async function cleanupCandidates(
  paseo: PaseoApi, children: readonly PaseoAgent[], signal?: AbortSignal, indexed?: ReadonlySet<string>,
) {
  const candidates = children.map(child => hygieneCandidate(child));
  const roles = new Set<string>();
  const needsIndex = candidates.some(child => {
    if (child.protectedFromParentArchive) return false;
    if (child.status === "closed") return true;
    if (child.status !== "idle" || !child.roleId) return false;
    if (roles.has(child.roleId)) return true;
    roles.add(child.roleId);
    return false;
  });
  if (needsIndex || indexed) {
    const parents = indexed ?? liveParents(await listCleanupDirectory(paseo, signal));
    for (const candidate of candidates) candidate.hasLiveChildren = parents.has(candidate.agentId);
  }
  return candidates;
}

async function hasLiveChildren(paseo: PaseoApi, id: string, signal?: AbortSignal) {
  const children = await listAgents(paseo, {
    includeBackground: true, filter: { labels: { [PARENT_AGENT_ID_LABEL]: id }, statuses: cleanupStatuses },
  }, child => readLabelValue(child.labels, PARENT_AGENT_ID_LABEL) === id || child.parentAgentId?.trim() === id, signal);
  return children.length > 0;
}

type ArchiveSettings = TeamSettingsValues | (() => TeamSettingsValues);

interface PendingArchive {
  agent: PaseoAgent;
  parentId: string;
  lead?: PaseoAgent;
  serverId?: string | null;
  commanderWorkspaceId?: string | null;
  plannedSwarm?: ResolvedSwarmModeState;
  overrideCatalog?: ProviderCatalogReadResult;
}

interface ArchiveOptions extends BatchOptions {
  catalogCache?: CatalogCache;
  protectedAgentIds?: ReadonlySet<string>;
  getProtectedAgentIds?: () => ReadonlySet<string>;
  swarmRuntime?: SwarmRuntimeService;
  signal?: AbortSignal;
  openingCommander?: PluginHookRequests["agent.open.before"];
}

export function handleArchiveStaleSubagents(
  paseo: PaseoApi, input: ArchiveStaleSubagentsInput, settings: ArchiveSettings, homeDir: string, options: ArchiveOptions = {},
) {
  const parsed = archiveStaleSubagentsInputSchema.safeParse(input);
  if (!parsed.success) return Promise.resolve({
    ok: false, archivedCount: 0, keptWarmCount: 0, skippedBusyCount: 0, skippedWorktreeCount: 0,
    failedCount: 0, error: "归档范围无效，请指定单个指挥或明确选择全部指挥。",
  });
  return archiveSubagents(paseo, parsed.data.commanderId, settings, homeDir, "manual", options);
}

export function autoArchiveCommanderSubagents(
  paseo: PaseoApi, commanderId: string, settings: ArchiveSettings, homeDir: string, options: ArchiveOptions = {},
) {
  return archiveSubagents(paseo, commanderId, settings, homeDir, "auto", options);
}

async function archiveSubagents(
  paseo: PaseoApi, commanderId: string | undefined, settings: ArchiveSettings, homeDir: string,
  mode: "manual" | "auto", options: ArchiveOptions,
): Promise<ArchiveStaleSubagentsOutput> {
  const result: ArchiveStaleSubagentsOutput = {
    ok: true, archivedCount: 0, keptWarmCount: 0, skippedBusyCount: 0, skippedWorktreeCount: 0, failedCount: 0, error: null,
  };
  const readSettings = typeof settings === "function" ? settings : () => settings;
  if (mode === "auto") {
    const initial = readSettings();
    if (!commanderId || !initial.enabled || !initial.autoArchiveStaleSubagents) return result;
  }
  const { signal, catalogCache, swarmRuntime } = options;
  const cancelled = (error: unknown) => signal?.aborted || error instanceof AgentListAbortedError;
  const protectedIds = (rootId: string, serverId: string | null | undefined) => {
    const rootIds = serverId && swarmRuntime ? swarmRuntime.getProtectedAgentIdsForRoot(serverId, rootId) : [];
    return new Set([
      ...(options.protectedAgentIds ?? []), ...(options.getProtectedAgentIds?.() ?? []), ...rootIds,
    ]);
  };
  const closedGraceMs = mode === "auto" ? CLOSED_ARCHIVE_GRACE_MS : 0;
  const pending: PendingArchive[] = [];
  const warmByParent = new Map<string, number>();
  const replanParents = new Set<string>();
  const attempted = new Set<string>();
  const leadsWithHelpers = new Set<string>();

  async function planArchive(targetId: string | undefined, idleOnly = false) {
    // Read every page before modifying the directory. Host scans also supply the parent snapshots.
    const agents = targetId
      ? await listCommanderChildren(paseo, targetId, idleOnly ? ["idle"] : cleanupStatuses, signal)
      : await listCleanupDirectory(paseo, signal);
    let directory = targetId ? undefined : agents;
    let indexed = directory && liveParents(directory);
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    const groups = new Map<string, PaseoAgent[]>();
    if (targetId) groups.set(targetId, []);
    for (const agent of agents) {
      // A lagging directory can still list a child whose archive succeeded or timed out.
      if (attempted.has(agent.id)) continue;
      const identity = resolveSessionIdentity(agent);
      const parentId = identity.parentAgentId;
      if (identity.protectedFromParentArchive || !parentId) continue;
      if (!hasLocalParent(paseo, identity, parentId)) continue;
      const group = groups.get(parentId) ?? [];
      group.push(agent);
      groups.set(parentId, group);
    }

    for (const [parentId, group] of groups) {
      if (signal?.aborted) return;
      // A resumed commander can still appear closed in the directory during agent.open.before.
      const opening = mode === "auto" && options.openingCommander?.agentId === parentId ? options.openingCommander : undefined;
      const listed = !opening && targetId
        ? (await sessionCall("refresh", () => paseo.agents.ref(parentId).refresh(), options))?.agent
        : byId.get(parentId);
      if (signal?.aborted) return;
      const parent = opening ?? listed;
      if ((parent && !resolveSessionIdentity(parent).isCommander) ||
          (targetId && !opening && (!listed || listed.id !== parentId || !isActiveCommander(listed)))) {
        if (targetId && !idleOnly) throw new Error("当前团队指挥会话不可用。");
        continue;
      }
      const active = Boolean(opening) || (listed && isActiveCommander(listed));
      const effective = parent && active ? resolveEffectiveTeamConfig({ ...parent, settings: readSettings(), homeDir }) : undefined;
      if (mode === "auto" && !effective?.enabled) continue;
      const commanderWorkspaceId = parent?.workspaceId;
      const serverId = swarmRuntime && swarmServerId(paseo, parentId);
      const marked = group.filter(child => parseSwarmAgentMarkers(child.labels, child.metadata).runId);
      if (swarmRuntime && group.length) {
        const protection = serverId && await swarmRuntime.ensureRootProtectionLoaded(serverId, parentId);
        if (!protection || !protection.ok) {
          result.ok = false;
          result.failedCount++;
          result.error ??= "无法核验指挥的蜂群保护记录，已暂停该指挥的归档。";
          continue;
        }
      }
      const leads = new Map(marked.filter(child => parseSwarmAgentMarkers(child.labels, child.metadata).leadFlag)
        .map(child => [child.id, child]));
      const helpers: PaseoAgent[] = [];
      const run = serverId && swarmRuntime ? swarmRuntime.getRootRunSnapshot(serverId, parentId) : null;
      if (run && leads.size) {
        directory ??= await listCleanupDirectory(paseo, signal);
        indexed ??= liveParents(directory);
        for (const child of directory) {
          const lead = leads.get(resolveSessionIdentity(child).parentAgentId ?? "");
          if (!lead || attempted.has(child.id) || !isManagedHelper(paseo, child, lead, run)) continue;
          helpers.push(child);
          leadsWithHelpers.add(lead.id);
          byId.set(child.id, child);
        }
      }
      const candidates = await cleanupCandidates(paseo, group, signal, indexed);
      const helperCandidates = await cleanupCandidates(paseo, helpers, signal, indexed);
      for (const [index, candidate] of helperCandidates.entries()) {
        candidate.parentAgentId = resolveSessionIdentity(helpers[index]).parentAgentId;
        candidate.swarmDepth = 2;
        candidate.swarmRoleKind = "helper";
      }
      if (signal?.aborted) return;
      let plannedSwarm: ResolvedSwarmModeState | undefined;
      let overrideCatalog: ProviderCatalogReadResult | undefined;
      // Manual cleanup can still reach closed children when a parent is missing or no longer active.
      if (parent && effective?.enabled && candidates.some((item) => item.status === "idle" && item.roleId)) {
        const catalog = await readToolCatalog(catalogCache, paseo, parent.cwd);
        if (signal?.aborted) return;
        const { providers, fresh } = catalog;
        plannedSwarm = resolveSwarmModeState(readSettings().swarmMode);
        if (shouldOverrideMemberProviderForSwarm(plannedSwarm)) overrideCatalog = catalog;
        const { resolved } = resolvePresetMembers(effective.preset, providers, parent.provider, plannedSwarm, { catalogFresh: fresh });
        for (const [index, candidate] of candidates.entries()) {
          if (candidate.status !== "idle" || !candidate.roleId) continue;
          const child = group[index];
          candidate.syncStatus = planWorkspaceAgentSync(child, toWorkspaceTeamAgent(child), parentId,
            resolved, effective.presetId, providers, paseo)?.syncStatus;
        }
      } else {
        for (const candidate of candidates) candidate.roleId = null;
      }
      const state = serverId && swarmRuntime ? swarmRuntime.getRootRunSnapshot(serverId, parentId) : null;
      for (const candidate of [...candidates, ...helperCandidates]) {
        if (leadsWithHelpers.has(candidate.agentId)) candidate.hasLiveChildren = true;
        Object.assign(candidate, swarmArchiveFlags(byId.get(candidate.agentId)!, state));
      }
      const policy = { mode, commanderWorkspaceId, protectedAgentIds: protectedIds(parentId, serverId), nowMs: Date.now(), closedGraceMs };
      const plan = helperCandidates.length
        ? selectSwarmManagedArchivePlan({ ...policy, helpers: helperCandidates, directChildren: candidates })
        : selectSubagentsToArchive({ ...policy, agents: candidates });
      warmByParent.set(parentId, plan.keptWarmIds.length);
      if (!idleOnly) {
        result.skippedBusyCount += plan.skippedBusyIds.length;
        result.skippedWorktreeCount += plan.skippedWorktreeIds.length;
      }
      const selected = "archiveCandidates" in plan ? plan.archiveCandidates : [...plan.helperLeafCandidates, ...plan.directChildCandidates];
      for (const { agentId, reason } of selected) {
        const agent = byId.get(agentId)!;
        const lead = leads.get(resolveSessionIdentity(agent).parentAgentId ?? "");
        pending.push({
          agent: structuredClone(agent), parentId, lead, serverId, commanderWorkspaceId,
          ...(reason === "closed" ? {} : { plannedSwarm, overrideCatalog }),
        });
      }
    }
  }

  const archiveOne = ({
    agent, parentId, lead, serverId, commanderWorkspaceId, plannedSwarm, overrideCatalog,
  }: PendingArchive) => queueCommanderWrite(agent.id, async hold => {
    if (signal?.aborted) return;
    try {
      const ref = paseo.agents.ref(agent.id);
      const refresh = async () => (await sessionCall("refresh", () => ref.refresh(), options).catch(error => {
        if (error instanceof SessionTimeout) throw error;
        return null;
      }))?.agent;
      const eligible = (current: PaseoAgent | undefined) => {
        if (!current || current.id !== agent.id || signal?.aborted || current.archivedAt || current.background) return false;
        if (isBusyAgentStatus(current.status)) {
          result.skippedBusyCount++;
          return false;
        }
        if (swarmRuntime && (!serverId || swarmServerId(paseo, parentId) !== serverId)) return false;
        if (current.status !== agent.status || current.nextTurnPending || protectedIds(parentId, serverId).has(agent.id)) return false;
        const state = serverId && swarmRuntime ? swarmRuntime.getRootRunSnapshot(serverId, parentId) : null;
        const flags = swarmArchiveFlags(current, state);
        if (flags.hasActiveSwarmTask || flags.hasActiveSwarmClaim || flags.hasPendingSwarmReservation ||
            flags.hasUnmergedWorktree || (current.status === "idle" && flags.swarmWorkerState === "idle" &&
              flags.swarmPoolKeepIdle && !flags.swarmPoolRetireRequested)) return false;
        const identity = resolveSessionIdentity(current);
        if (identity.protectedFromParentArchive || !hasLocalParent(paseo, identity, lead?.id ?? parentId)) return false;
        if (current.status === "idle") {
          if (overrideCatalog?.unchanged === false ||
              (plannedSwarm && !sameSwarmSnapshot(plannedSwarm, resolveSwarmModeState(readSettings().swarmMode)))) {
            replanParents.add(parentId);
            return false;
          }
          if (commanderWorkspaceId && current.workspaceId && current.workspaceId !== commanderWorkspaceId) {
            result.skippedWorktreeCount++;
            return false;
          }
        } else if (current.status !== "closed" || (closedGraceMs && Date.now() - Date.parse(current.updatedAt) < closedGraceMs)) {
          return false;
        }
        return isDeepStrictEqual(current, agent);
      };
      if (!eligible(await refresh())) return;
      // The child lookup may span several pages. Recheck the target for turns
      // that started during that read, then check the leaf one last time.
      if (await sessionCall("refresh", () => hasLiveChildren(paseo, agent.id, signal), options)) return;
      if (lead) {
        const current = (await sessionCall("refresh", () => paseo.agents.ref(lead.id).refresh(), options))?.agent;
        const run = serverId && swarmRuntime?.getRootRunSnapshot(serverId, parentId);
        if (!current || current.id !== lead.id || current.archivedAt || !run ||
            !hasLocalParent(paseo, resolveSessionIdentity(current), parentId) || !isManagedHelper(paseo, agent, current, run)) return;
      }
      const final = await refresh();
      if (!eligible(final)) return;
      // A descendant can appear while the final target refresh is in flight.
      if (await sessionCall("refresh", () => hasLiveChildren(paseo, agent.id, signal), options)) return;
      const postLeaf = await refresh();
      if (!eligible(postLeaf)) return;
      attempted.add(agent.id);
      const archive = ref.archive();
      hold(archive);
      await sessionCall("archive", () => archive, options);
      result.archivedCount++;
    } catch (error) {
      if (cancelled(error)) return;
      result.ok = false;
      result.failedCount++;
      result.error ??= formatToolCallErrorText(error) ?? "无法归档子智能体。";
    }
  });

  async function archivePlanned() {
    await processBatch(pending.filter(item => item.lead), options, archiveOne);
    await processBatch(pending.filter(item => !item.lead), options, archiveOne);
  }
  try {
    await planArchive(commanderId);
    await archivePlanned();
    if (replanParents.size && !signal?.aborted) {
      // Re-rank only affected idle groups once. A second change simply vetoes the write.
      pending.length = 0;
      for (const parentId of replanParents) {
        warmByParent.delete(parentId);
        await planArchive(parentId, true);
      }
      await archivePlanned();
    }
  } catch (error) {
    if (!cancelled(error)) {
      result.ok = false;
      result.error ??= formatToolCallErrorText(error) ?? "无法获取子智能体列表。";
    }
  }
  for (const count of warmByParent.values()) result.keptWarmCount += count;
  return archiveStaleSubagentsOutputSchema.parse(result);
}

function planTeamAgents(
  paseo: PaseoApi,
  commanderId: string,
  children: readonly PaseoAgent[] | null,
  resolved: readonly ResolvedTeamMember[],
  presetId: string,
  { enabled, affectedRoles, catalogProviders, panelWorkspaceId, desktopOperators }: {
    enabled: boolean;
    affectedRoles?: ReadonlySet<string>;
    catalogProviders: readonly ProviderCatalogEntry[];
    panelWorkspaceId?: string | null;
    desktopOperators?: Set<string>;
  },
) {
  const unavailable = { agents: [], poolAgents: [], agentListError: "agent-list-unavailable" };
  if (!children) return unavailable;
  try {
    const poolAgents: WorkspaceTeamAgent[] = [];
    const agents = children.flatMap((agent) => {
      const view = toWorkspaceTeamAgent(agent, panelWorkspaceId);
      if (!isCommanderSwarmPoolChild(view)) return [];
      poolAgents.push(view);
      const { roleId } = view;
      if (view.sessionKind !== "team-member" || !roleId) return [];
      if (desktopOperators && agent.metadata?.[METADATA_KEYS.teamEnabled] !== false &&
          resolveFreefallRoleTier(resolveSubagentRoleId({ labels: agent.labels, metadata: agent.metadata }) ?? "") === "operator") {
        desktopOperators.add(agent.id);
      }
      const plan = enabled ? planWorkspaceAgentSync(agent, view, commanderId, resolved, presetId, catalogProviders, paseo) : null;
      if (affectedRoles && (!plan || !affectedRoles.has(roleId))) return [];
      if (plan && isBusyAgentStatus(view.status)) {
        return [{ ...view, ...plan, roleId, updateAgentParams: null, createAgentParams: null }];
      }
      return [{ ...view, ...plan, roleId }];
    });
    return { agents, poolAgents, agentListError: null };
  } catch {
    return unavailable;
  }
}

export async function listCommanderDriftedSubagents(
  paseo: PaseoApi,
  commanderId: string,
  resolved: readonly ResolvedTeamMember[],
  presetId: string,
  { timeoutMs = 1000, catalogProviders = [], onCapacityKnown }: {
    timeoutMs?: number; catalogProviders?: readonly ProviderCatalogEntry[]; onCapacityKnown?: () => void;
  } = {},
): Promise<DriftedSubagentPromptItem[]> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const listing = listCommanderActiveChildren(paseo, commanderId, controller.signal)
      .then(children => {
        const listing = planTeamAgents(paseo, commanderId, children, resolved, presetId, { enabled: true, catalogProviders });
        if (!controller.signal.aborted && listing.agentListError === null) onCapacityKnown?.();
        return listing;
      });
    const deadline = new Promise<DriftedSubagentPromptItem[]>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve([]);
      }, timeoutMs);
    });
    const drifted = listing.then(({ agents }) => agents.flatMap((agent): DriftedSubagentPromptItem[] => {
      if (isBusyAgentStatus(agent.status)) return [];
      if (agent.syncStatus !== "update-in-place" && agent.syncStatus !== "replace-provider") return [];
      const { agentId, roleId, title, provider, model, syncStatus, syncReason, targetProviderModel, updateAgentParams, createAgentParams } = agent;
      return [{
        agentId, roleId, title, provider, model, syncStatus, syncReason: syncReason ?? null, targetProviderModel: targetProviderModel ?? null,
        updateAgentParams: updateAgentParams ?? null, createAgentParams: createAgentParams ?? null,
      }];
    }));
    return await Promise.race([drifted, deadline]).catch(() => []);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type TeamAgentListing = ReturnType<typeof planTeamAgents>;

function formatMessageQueue(summary: AgentMessageQueueSummary | null | undefined): string[] {
  if (summary === undefined) return [];
  if (summary === null) return ["  消息队列状态未知"];
  if (!summary.queuedCount) return summary.held ? ["  消息队列已暂停"] : [];
  const minutes = formatQueueWaitMinutes(summary.oldestWaitMs);
  return [`  消息排队 ${summary.queuedCount}（指挥 ${summary.commanderQueuedCount}、人类 ${summary.humanQueuedCount}）` +
    (minutes === null ? "" : `，最早等待 ${minutes} 分钟`) + (summary.held ? "，队列已暂停" : "")];
}

function formatTeamAgents({ agents, agentListError }: TeamAgentListing): string[] {
  if (agentListError !== null) return ["读取子智能体列表失败。请重新查询，核实容量和同步状态后再派发。"];
  if (agents.length === 0) return ["当前没有匹配的存活团队子智能体。"];
  const lines = agents.map((agent) => {
    const { agentId, roleId, title, provider, model, status, syncStatus, syncReason, targetProviderModel,
      updateAgentParams, createAgentParams, isExternalWorktree, cwd, agentWorkspaceId } = agent;
    const deferred = isBusyAgentStatus(status) && (syncStatus === "update-in-place" || syncStatus === "replace-provider");
    return [
      `- \`${agentId}\` · \`${roleId}\` · ${title ?? agentId} · ${status} · 当前 \`${formatProviderModel(provider, model ?? "")}\`${isExternalWorktree ? ` · worktree \`${cwd ?? agentWorkspaceId}\`` : ""}`,
      ...formatMessageQueue(agent.messageQueue),
      ...(syncStatus ? [`  同步 \`${syncStatus}\`${targetProviderModel ? ` · 目标 \`${targetProviderModel}\`` : ""}` +
        (deferred ? " · 运行中（待本轮完成后再同步，切勿中途变更）" : syncReason ? ` · ${syncReason}` : "")] : []),
      ...(updateAgentParams ? [`  \`update_agent\` 参数 \`${JSON.stringify(updateAgentParams)}\``] : []),
      ...(createAgentParams ? [`  \`create_agent\` 参数 \`${JSON.stringify(createAgentParams)}\``] : []),
    ].join("\n");
  });
  const drifted = agents.filter(({ syncStatus }) => syncStatus === "update-in-place" || syncStatus === "replace-provider");
  if (drifted.length) {
    lines.push("");
    if (drifted.some(({ status }) => status === "idle")) lines.push("空闲漂移实例可在下次派发前按计划同步或复用匹配会话。");
    if (drifted.some(({ status }) => isBusyAgentStatus(status))) lines.push("运行中漂移实例待本轮完成后再同步。");
    if (drifted.some(({ syncStatus }) => syncStatus === "replace-provider")) {
      lines.push("仅按实际任务需求新建替代会话，勿 1:1 克隆多个旧会话。");
    }
  }
  if (agents.some(({ status }) => isBusyAgentStatus(status))) {
    lines.push("", '忙时合并指令，已有积压勿再发 steer。目标作废或紧急止损，确认可安全切向后仅发一次 send_agent_prompt(..., activeTurnBehavior: "interrupt")。持锁、外部任务或人类排队先核实。');
  }
  if (agents.some(({ status }) => status === "idle")) {
    lines.push("", "待命（idle）不占并行上限。每角色仅留最新 1 个健康 idle，多余副本、已合入 worktree 和已关闭子智能体及时用 archive_agent 归档。");
  }
  return lines;
}

function formatSwarmCapacity({
  totalCap, totalRunning, totalIdle, totalAvailableSlots, capacityKnown, reservedCount, pendingWakeupCount, authoritative,
}: SwarmCapacitySummary) {
  if (!capacityKnown) return `Swarm 总并发上限：${totalCap}（子智能体列表读取失败，当前总占用未知，请重新查询后再派发）`;
  if (authoritative) {
    return `Swarm 总并发：运行中 ${totalRunning}/${totalCap} · 已预留 ${reservedCount} · 待唤醒 ${pendingWakeupCount}` +
      ` · 剩余总槽位 ${totalAvailableSlots} · 待命 ${totalIdle}。`;
  }
  return `Swarm 总并发：运行中 ${totalRunning}/${totalCap} · 待命 ${totalIdle} · 剩余总槽位 ${totalAvailableSlots}（本指挥下全部运行中子智能体合计不超过 ${totalCap}）`;
}

function formatRoleCapacity(
  { maxConcurrency, baseMaxConcurrency, runningCount, idleCount, availableSlots }: {
    maxConcurrency: number; baseMaxConcurrency?: number; runningCount: number; idleCount: number; availableSlots: number;
  },
  swarmCapacity: SwarmCapacitySummary | undefined,
  capacityKnown: boolean,
  undispatchable: boolean,
) {
  const limit = `  并行上限 ${maxConcurrency}` +
    (baseMaxConcurrency !== undefined && maxConcurrency !== baseMaxConcurrency ? `（常规 ${baseMaxConcurrency}，Swarm 生效）` : "");
  const modelNotice = "当前模型不可派发，请先在设置或会话中配置可用模型";
  if (!capacityKnown) {
    return limit + " · 当前占用未知，请重新查询后再派发（可派槽位 0）" + (undispatchable ? " · " + modelNotice : "");
  }
  const counts = `${limit} · 运行中 ${runningCount}/${maxConcurrency} · 待命 ${idleCount} · 剩余槽位 ${availableSlots}`;
  if (undispatchable) return counts + `（${modelNotice}）`;
  if (swarmCapacity && availableSlots < maxConcurrency - runningCount) {
    return counts + (availableSlots === 0
      ? `（已达 Swarm 总并发上限 ${swarmCapacity.totalCap}，严禁再派发，请等完成回调）`
      : `（受 Swarm 总上限 ${swarmCapacity.totalCap} 约束，本轮复用+新建合计不超过 ${availableSlots}）`);
  }
  return counts + (availableSlots === 0
    ? "（已达并行上限，严禁再派发，请等完成回调）"
    : `（本轮复用+新建合计不超过 ${availableSlots}）`);
}

async function buildRosterResult(
  paseo: PaseoApi,
  agent: PaseoAgent,
  getSettings: () => TeamSettingsValues,
  homeDir: string,
  catalog: ProviderCatalogReadResult,
  signal?: AbortSignal,
  desktopQaCoordinator?: DesktopQaCoordinator,
  hostPlatform: HostPlatform = detectHostPlatform(),
  getProtectedAgentIds?: () => ReadonlySet<string>,
  queueSettings: QueueSettings = getSettings,
  catalogCache?: CatalogCache,
  swarmRuntime?: SwarmRuntimeService,
) {
  const settings = getSettings();
  const { workspaceId = null, cwd, provider } = agent;
  const { preset, presetId, enabled, source, excludedByDirectory, sessionMemberOverrides } = resolveEffectiveTeamConfig({
    ...agent, settings, homeDir,
  });
  const { enabled: desktopEnabled, strategy, settleMs, reuseWorkflows } = resolveDesktopQaSettings(settings);
  const desktopOperators = desktopEnabled && desktopQaCoordinator ? new Set<string>() : undefined;
  const children = await listCommanderChildren(paseo, agent.id, cleanupStatuses, signal).catch(() => null);
  const candidates = await cleanupCandidates(paseo, children ?? [], signal).catch(() => []);
  const queues = enabled && children?.length
    ? await readLiveAgentMessageQueues(paseo, children, agent, homeDir, queueSettings, signal)
    : undefined;
  if (catalogCache && "ensureFreshDetailed" in catalogCache && !catalog.fresh && !signal?.aborted) {
    const refreshed = await readToolCatalog(catalogCache, paseo, cwd, { timeoutMs: 2000 });
    if (refreshed.fresh) catalog = refreshed;
  }
  const serverId = enabled && swarmRuntime?.isReady() && swarmServerId(paseo, agent.id);
  const status = serverId && swarmRuntime?.getRootRunSnapshot(serverId, agent.id)?.board.status;
  const snapshotRead = serverId && swarmRuntime && children && !signal?.aborted &&
    (resolveSwarmModeState(getSettings().swarmMode).active || status === "active" || status === "draining")
    ? await swarmRuntime.getWorkspaceBoardSnapshot(paseo, agent.id, {
      signal, workspaceId: agent.workspaceId ?? undefined,
    }).catch(() => null) : null;
  const board = swarmRuntime?.isReady() && !signal?.aborted && snapshotRead?.summary.status !== "completed"
    ? snapshotRead?.summary : undefined;
  const swarmProgress = board && swarmRuntime?.rosterProgress(board);
  const authoritative = board?.authoritativeCapacity;
  // Plan only after the final host read, so expiry or a provider change cannot leave stale sync actions.
  const swarmMode = resolveSwarmModeState(getSettings().swarmMode);
  const { providers: catalogProviders, fresh } = catalog;
  const { resolved } = resolvePresetMembers(preset, catalogProviders, provider, swarmMode, { catalogFresh: fresh });
  const listing = planTeamAgents(paseo, agent.id, signal?.aborted ? null : children, resolved, presetId, {
    enabled, catalogProviders, panelWorkspaceId: workspaceId, desktopOperators,
  });
  for (const view of listing.agents) {
    const summary = queues?.get(view.agentId);
    if (summary !== undefined) view.messageQueue = summary;
  }
  const capacityKnown = listing.agentListError === null;
  const syncById = new Map(listing.agents.map((item) => [item.agentId, item.syncStatus]));
  const state = snapshotRead?.state ?? (serverId && swarmRuntime ? swarmRuntime.getRootRunSnapshot(serverId, agent.id) : null);
  for (const [index, item] of candidates.entries()) {
    item.syncStatus = syncById.get(item.agentId);
    if (children) Object.assign(item, swarmArchiveFlags(children[index], state));
  }
  const { archiveCandidates } = selectSubagentsToArchive({
    agents: capacityKnown ? candidates.filter(child => enabled || child.status === "closed") : [],
    commanderWorkspaceId: workspaceId, mode: "manual", nowMs: Date.now(), closedGraceMs: 0,
    protectedAgentIds: new Set([
      ...(desktopQaCoordinator?.getProtectedAgentIds() ?? []), ...(getProtectedAgentIds?.() ?? []),
      ...(serverId && swarmRuntime ? swarmRuntime.getProtectedAgentIdsForRoot(serverId, agent.id) : []),
    ]),
  });
  const undispatchableRoles = new Set(swarmMode.active
    ? resolved.filter(item => !isSwarmMemberDispatchable(item)).map(item => item.member.roleId)
    : []);
  const dispatchable = resolved.filter(item => !undispatchableRoles.has(item.member.roleId));
  const totalCap = resolveSwarmTotalConcurrencyCap(swarmMode, dispatchable);
  const swarmCapacity = authoritative ? projectSwarmCapacity(authoritative)
    : computeSwarmCapacitySummary(listing.poolAgents, totalCap, capacityKnown);
  const capacity = createRoleCapacityLookup(listing.poolAgents, capacityKnown ? totalCap : null, authoritative);
  const members = resolved.map((item) => {
    const roleId = item.member.roleId.toLowerCase();
    const summary = summarizeResolvedMember(item, Object.hasOwn(sessionMemberOverrides, roleId), swarmMode);
    return {
      ...summary,
      ...capacity(undispatchableRoles.has(summary.roleId) ? { ...summary, maxConcurrency: 0 } : summary),
      ...(!capacityKnown ? { availableSlots: 0 } : {}),
      name: item.member.name,
      enabled: item.member.enabled,
      responsibilities: item.member.responsibilities,
      createAgentParams: buildMemberCreateAgentParams(item.member, presetId, item.status),
    };
  });
  // Live history fallbacks know the platform and policy, but have no lock coordinator.
  const occupancy = desktopOperators && desktopQaCoordinator && {
    ...desktopQaCoordinator.getRosterSummary(agent.id, workspaceId),
    ...desktopQaCoordinator.rosterDiagnostics(),
  };
  const desktopQa = desktopEnabled ? { hostPlatform, strategy, settleMs, reuseWorkflows, ...occupancy } : undefined;
  const desktopQaDispatch = occupancy && desktopOperators && planDesktopQaDispatch({
    members, agents: listing.agents.filter((item) => desktopOperators.has(item.agentId)), desktopQa: occupancy,
    capacityKnown: enabled && capacityKnown && !signal?.aborted,
  });
  const text = [
    ...(swarmMode.active || swarmProgress ? [
      "## Swarm 并行模式",
      ...(swarmMode.active && swarmProgress?.status !== "draining" ? [
        formatSwarmModeInstructions(swarmMode, dispatchable),
        formatSwarmDispatchStyleGuidance(swarmMode, dispatchable, swarmCapacity?.capacityKnown ?? capacityKnown),
        formatSwarmCollabGuidance(swarmMode),
      ] : []),
      ...(swarmCapacity ? [formatSwarmCapacity(swarmCapacity)] : []),
      ...(swarmProgress ? [
        `黑板${swarmProgress.status === "draining" ? "（排空中）" : ""}：完成 ${swarmProgress.doneTasks}/${swarmProgress.totalTasks}` +
        `，进行中 ${swarmProgress.activeTasks}，阻塞 ${swarmProgress.blockedTasks}，预留 ${swarmProgress.reservedCount}` +
        `，告警 ${swarmProgress.warningCount + swarmProgress.errorCount}，权威可用槽位 ${authoritative?.totalAvailableSlots ?? "未知"}。`,
        `swarmProgress ${JSON.stringify(swarmProgress)}`,
      ] : []),
      "",
    ] : []),
    `## ${preset.name}（\`${presetId}\`）`,
    "",
    `团队模式 ${enabled ? "已开启" : "已关闭"}。`,
    "",
    "### 团队成员",
    "调用 `create_agent` / `update_agent` 时未使用的可选字段（`settings` / `features` / `labels` / `modeId`）直接省略，禁止传 `null`。",
    "`worktree` 隔离拉新分支传 `branchName`（基线 `baseBranch`），勿传 `branch`（仅 `checkout-branch` 用）。",
    ...members.flatMap(({ name, roleId, enabled: memberEnabled, responsibilities, createAgentParams, status, fallbackReason,
      overriddenInSession, swarmProviderOverridden, provider, poolModels, ...limits }) => [
      `- ${name}（\`${roleId}\`，${memberEnabled ? "常驻" : "按需"}，${status}）${overriddenInSession ? " · 当前会话覆盖" : ""}` +
        (swarmProviderOverridden ? ` · Swarm 临时切至 ${provider}` : "") + (responsibilities ? ` · ${responsibilities}` : ""),
      formatRoleCapacity(limits, swarmCapacity, capacityKnown, undispatchableRoles.has(roleId)),
      `  \`${JSON.stringify(createAgentParams)}\``,
      ...formatModelPoolCandidates(poolModels).map((line) => `  ${line}`),
      ...(fallbackReason ? [`  提示：${fallbackReason}`] : []),
    ]),
    "",
    "### 指挥所属团队子智能体",
    ...formatTeamAgents(listing),
    ...(desktopQa ? [
      "", "### 同机桌面验收",
      `desktopQa ${JSON.stringify(desktopQa)}`,
      describeHostQaLanes(hostPlatform).rosterNote + "同一模拟器/仿真器须按设备 ID 互斥。",
      desktopQaDispatch
        ? `同一目标与授权范围的完整场景只派发一个 QA，禁止按检查点拆分。占用时由同一 QA 排队。派发计划 ${JSON.stringify(desktopQaDispatch)}`
        : "桌面占用未知，请查 team_get_roster 确认后再派发。",
    ] : []),
    ...(archiveCandidates.length ? [`可归档 ${archiveCandidates.length} 个（archive_agent）：` +
      archiveCandidates.slice(0, 8).map(({ agentId, reason }) => `${agentId}(${reason})`).join(" ")] : []),
  ].join("\n");
  const structuredContent = {
    workspaceId, cwd, enabled, source, excludedByDirectory, presetId, presetName: preset.name, members, sessionMemberOverrides,
    agents: listing.agents, agentListError: listing.agentListError,
    ...(swarmProgress ? { swarmProgress } : {}),
    ...(swarmCapacity ? { swarmCapacity } : {}),
    ...(swarmCapacity || (swarmMode.active && swarmMode.expiresAt != null) ? {
      swarmExpiresAt: swarmMode.expiresAt === null ? null : new Date(swarmMode.expiresAt).toJSON(),
    } : {}),
    ...(desktopQa ? { desktopQa } : {}),
    ...(desktopQaDispatch ? { desktopQaDispatch } : {}),
  };
  const snapshot = RosterSnapshotSchema.parse({ ...structuredContent, markdownText: text });
  return { text, structuredContent, snapshot };
}

export async function resolveAgentLiveRosterSnapshot(
  paseo: PaseoApi,
  agentId: string,
  settings: TeamSettingsValues | (() => TeamSettingsValues),
  homeDir: string,
  catalog: CatalogSnapshotInput | ((cwd: string) => Promise<CatalogSnapshotInput>),
  hostPlatform: HostPlatform = detectHostPlatform(),
  getProtectedAgentIds?: () => ReadonlySet<string>,
  queueSettings?: QueueSettings,
  catalogCache?: CatalogCache,
  swarmRuntime?: SwarmRuntimeService,
) {
  const result = await paseo.agents.ref(agentId).refresh();
  const agent = result?.agent;
  if (!agent || agent.id !== agentId || !isActiveCommander(agent)) return null;
  const read = asCatalogRead(typeof catalog === "function" ? await catalog(agent.cwd) : catalog);
  const getSettings = typeof settings === "function" ? settings : () => settings;
  const { snapshot, structuredContent } = await buildRosterResult(
    paseo, agent, getSettings, homeDir, read, undefined, undefined, hostPlatform, getProtectedAgentIds, queueSettings,
    catalogCache, swarmRuntime,
  );
  // The compact timeline schema only preserves the markdown representation of desktop QA.
  return { ...snapshot, ...(structuredContent.desktopQa ? { desktopQa: structuredContent.desktopQa } : {}) };
}

export function createRosterTool(
  getSettings: () => TeamSettingsValues,
  homeDir: string,
  catalogCache?: CatalogCache,
  rosterHistory?: Pick<RosterHistory, "record">,
  desktopQaCoordinator?: DesktopQaCoordinator | (() => DesktopQaCoordinator | undefined),
  hostPlatform: HostPlatform = detectHostPlatform(),
  isQueueReady: () => boolean = () => true,
  swarmRuntime?: SwarmRuntimeService,
) {
  return defineAgentTool({
    name: "team_get_roster",
    title: "当前工作区团队名册",
    description: "团队派发依据，无需查 list_profiles。只读查询预设、容量、同步计划及可复用直属成员。recommendedTitlePrefix 仅用于拼装 title，不可把整个模板对象原样传给 create_agent。",
    input: z.object({}),
    async execute(_input, { agent, paseo, signal }) {
      const startedAtMs = Date.now();
      const read = async () => {
        const current = (await paseo.agents.ref(agent.id).refresh())?.agent;
        if (!matchesCommander(current, agent) || !resolveEffectiveTeamConfig({ ...current, settings: getSettings(), homeDir }).enabled) return;
        return current;
      };
      const unavailable = { isError: true, text: "当前团队指挥会话不可用或已关闭团队模式。" };
      const initial = await read().catch(() => undefined);
      if (!initial) return unavailable;
      const catalog = await readToolCatalog(catalogCache, paseo, initial.cwd);
      const current = catalogCache ? await read().catch(() => undefined) : initial;
      if (!current || current.cwd !== initial.cwd || current.workspaceId !== initial.workspaceId) return unavailable;
      const before = resolveSessionIdentity(initial);
      const after = resolveSessionIdentity(current);
      if (before.parentAgentId !== after.parentAgentId || before.parentServerId !== after.parentServerId) return unavailable;
      const { text, structuredContent, snapshot } = await buildRosterResult(
        paseo, current, getSettings, homeDir, catalog, signal,
        typeof desktopQaCoordinator === "function" ? desktopQaCoordinator() : desktopQaCoordinator,
        hostPlatform, undefined, () => isQueueReady() ? getSettings() : undefined, catalogCache, swarmRuntime,
      );
      if (!signal?.aborted) rosterHistory?.record(agent.id, { startedAtMs, completedAtMs: Date.now(), snapshot });
      return { text, structuredContent };
    },
  });
}

const updateMemberModelInput = z.strictObject({
  roleId: z.string().trim().min(1).max(48).optional(),
  provider: z.string().trim().min(1).max(193).optional(),
  model: z.string().trim().max(128).optional(),
  thinkingOptionId: z.string().trim().max(64).nullable().optional(),
  features: z.record(z.string(), FeatureValueSchema).nullable().optional(),
  clear: z.boolean().optional(),
  clearAll: z.boolean().optional(),
});
type UpdateMemberModelInput = z.infer<typeof updateMemberModelInput>;

function resolveModelOverride(
  input: UpdateMemberModelInput,
  current: TeamMember,
  previous: SessionMemberOverridesMap[string] | undefined,
  providers: readonly ProviderCatalogEntry[],
) {
  let { provider, model } = input;
  if (provider?.includes("/") && model === undefined) {
    const separator = provider.indexOf("/");
    model = provider.slice(separator + 1).trim();
    provider = provider.slice(0, separator).trim();
  }
  if (provider?.toLowerCase() === AUTO_PROVIDER) {
    provider = AUTO_PROVIDER;
    model = "";
  }

  const ready = providers.filter((entry) => entry.enabled && entry.status === "ready");
  if (provider === undefined && model) {
    if (current.provider !== AUTO_PROVIDER) {
      provider = current.provider;
    } else {
      const requested = model;
      const matches = ready.filter(entry => findSelectableModel(entry.models, requested));
      const exact = matches.filter(entry => entry.models.some(item => item.isSelectable !== false && item.id === requested));
      const candidates = exact.length ? exact : matches;
      if (candidates.length !== 1) return { error: `无法为模型 \`${model}\` 确定唯一的提供方，请指定 \`provider/model\`。` };
      provider = candidates[0].provider;
    }
  }
  if (!provider || provider.includes("/") || (provider !== AUTO_PROVIDER && !model)) {
    return { error: "请指定 `provider/model`、具体 `model` 或 `provider: auto`。" };
  }

  let previousModel = previous?.model;
  if (provider !== AUTO_PROVIDER && providers.length > 0) {
    const entry = ready.find((item) => item.provider.toLowerCase() === provider?.toLowerCase());
    if (!entry) {
      return { error: `提供方 \`${provider}\` 不可用。当前可用提供方：${ready.map((item) => item.provider).join("、") || "无"}。` };
    }
    provider = entry.provider;
    const catalogModel = findSelectableModel(entry.models, model ?? "");
    if (entry.models.length > 0 && !catalogModel) {
      const selectable = entry.models.filter(({ isSelectable }) => isSelectable !== false);
      return { error: `模型 \`${model}\` 不可用。\`${provider}\` 可用模型：${selectable.map(({ id }) => id).join("、") || "无"}。` };
    }
    if (catalogModel) model = catalogModel.id;
    if (previousModel) previousModel = findSelectableModel(entry.models, previousModel)?.id ?? previousModel;
    if (input.thinkingOptionId) {
      const options = new Set(catalogModel?.thinkingOptions.map(({ id }) => id));
      if (catalogModel?.defaultThinkingOptionId) options.add(catalogModel.defaultThinkingOptionId);
      if (!options.has(input.thinkingOptionId)) {
        return { error: `思考选项 \`${input.thinkingOptionId}\` 不可用。该模型列出的选项：${[...options].join("、") || "无"}。` };
      }
    }
  }

  const prior = previous?.provider.toLowerCase() === provider.toLowerCase() && previousModel === model ? previous : undefined;
  const thinkingOptionId = input.thinkingOptionId === undefined ? prior?.thinkingOptionId : input.thinkingOptionId ?? undefined;
  const features = input.features === undefined ? prior?.features : input.features ?? undefined;
  const parsed = SessionMemberOverrideSchema.safeParse({
    provider, model, updatedAt: new Date().toISOString(),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
    ...(features !== undefined ? { features } : {}),
  });
  return parsed.success ? { override: parsed.data } : { error: "提供方、模型或成员配置的格式无效。" };
}

const pendingCommanderWrites = new Map<string, Promise<unknown>>();

// The SDK cannot cancel an archive or reload. A caller can time out, but another write
// must not enter the same session until that host operation actually settles.
export function queueCommanderWrite<T>(
  agentId: string, operation: (hold: (hostMutation: Promise<unknown>) => void) => Promise<T>,
): Promise<T> {
  const previous = pendingCommanderWrites.get(agentId) ?? Promise.resolve();
  let mutation: Promise<unknown> | undefined;
  const pending = previous.then(() => operation(hostMutation => { mutation = hostMutation.catch(() => {}); }));
  const settled = pending.then(() => mutation, () => mutation);
  pendingCommanderWrites.set(agentId, settled);
  void settled.then(() => {
    if (pendingCommanderWrites.get(agentId) === settled) pendingCommanderWrites.delete(agentId);
  });
  return pending;
}

type SessionTitleTurn = { turnId: string | null; renamed: boolean };

// Each contribution owns its turn tokens. Hosts may omit turn.before or supply a null turnId.
export class SessionTitleTurns {
  private readonly turns = new Map<string, SessionTitleTurn>();

  current(agentId: string) {
    let turn = this.turns.get(agentId);
    if (!turn) {
      turn = { turnId: null, renamed: false };
      this.turns.set(agentId, turn);
    }
    return turn;
  }

  begin(agentId: string, turnId: string | null) {
    const turn = this.current(agentId);
    if (!turn.turnId) turn.turnId = turnId;
    else if (turn.turnId !== turnId) this.turns.set(agentId, { turnId, renamed: false });
  }

  isCurrent(agentId: string, turn: SessionTitleTurn) {
    return this.turns.get(agentId) === turn;
  }

  end(agentId: string, turnId?: string | null) {
    const currentId = this.turns.get(agentId)?.turnId;
    if (!turnId || !currentId || currentId === turnId) this.turns.delete(agentId);
  }

  clear() {
    this.turns.clear();
  }
}

const renameSessionInput = z.strictObject({ title: z.string().min(1).max(MAX_SESSION_TITLE_CHARS) });

function workspaceUnavailable(workspace: {
  background?: boolean; archiving?: boolean; archivingAt?: string | null; archivedAt?: string | null;
} | null) {
  return workspace && (workspace.background || workspace.archiving || workspace.archivingAt || workspace.archivedAt);
}

export function createRenameSessionTool(
  getSettings: () => TeamSettingsValues,
  homeDir: string,
  sessionTitleWriter: SessionTitleWriter,
  getStatus: () => "loading" | "ready" | "invalid",
  turns = new SessionTitleTurns(),
  onRenamed?: (paseo: HostPaseoApi, agentId: string, title: string, previousTitle: string | null) => void,
) {
  return defineAgentTool({
    name: "team_rename_session",
    title: "更新当前指挥会话名称",
    description: "仅修改当前指挥会话标题。切换独立新任务、旧标题明显过时或用户明确要求时调用。使用简短单行任务名（建议 8–24 字，不加角色前缀）。同一任务的追问、修 bug、测试验收、发布及子智能体回报均不改名。若返回受保护或失败则立即停止，不要重试。",
    input: renameSessionInput,
    async execute(input, { agent, paseo, signal }) {
      const fail = (reason: string, message: string) => {
        const structuredContent = { ok: false, reason, message };
        return { isError: true, text: JSON.stringify(structuredContent), structuredContent };
      };
      const notReady = () => fail("settings-not-ready", "团队设置尚未就绪。");
      const cancelled = () => fail("aborted", "已取消会话改名。");
      if (getStatus() !== "ready") return notReady();
      if (agent.background) return fail("commander-required", "只有指挥会话可以改名。");
      const parsed = renameSessionInput.safeParse(input);
      if (!parsed.success) return fail("invalid-input", "请仅提供 1 到 200 个字符的会话标题。");
      const cleaned = sanitizeCommanderSessionTitle(parsed.data.title);
      if (!cleaned.ok) return fail(cleaned.reason, cleaned.message);
      const { title } = cleaned;
      const success = (changed: boolean) => {
        const structuredContent = { ok: true, changed, title };
        return { text: JSON.stringify(structuredContent), structuredContent };
      };

      const turn = turns.current(agent.id);
      const unavailable = () => fail("commander-unavailable", "当前指挥会话未在运行。");
      const isRunningCommander = (current: PaseoAgent | undefined): current is PaseoAgent =>
        matchesCommander(current, agent) && current.status === "running";
      const checkTitle = (current: PaseoAgent, titleBeforeProbe?: string | null) => {
        if (signal?.aborted || !turns.isCurrent(agent.id, turn)) return cancelled();
        if (getStatus() !== "ready") return notReady();
        const settings = getSettings();
        if (!isSessionTitleTeamEnabled(current, settings, homeDir)) {
          return fail("team-disabled", "当前会话或工作区的团队模式已关闭。");
        }
        const state = resolveSessionTitleManagementState(current.title, current.metadata, agent.id, {
          allowByDefault: settings.allowCommanderSessionRename === true,
        });
        if (state.status === "disabled") return fail("not-authorized", "当前会话未授权自动改名。");
        if (state.status === "paused_external") return fail("protected-external-title", "标题已由外部修改，自动改名已暂停。");
        // Inherited permission has no saved baseline before the first successful rename.
        if (titleBeforeProbe !== undefined && state.currentTitle !== titleBeforeProbe) {
          return fail("protected-external-title", "检查期间标题已由外部修改，已跳过本次改名。");
        }
        if (state.currentTitle === title) return success(false);
        if (turn.renamed) return fail("turn-limit-reached", "本轮已改名。");
      };
      return queueCommanderWrite(agent.id, async () => {
        if (signal?.aborted || !turns.isCurrent(agent.id, turn)) return cancelled();
        const handle = paseo.agents.ref(agent.id);
        const current = (await handle.refresh())?.agent;
        if (agent.parentAgentId && !matchesCommander(current, agent)) return fail("commander-required", "只有指挥会话可以改名。");
        if (!isRunningCommander(current)) return unavailable();
        const titleBeforeProbe = normalizeStoredSessionTitle(current.title);
        if (current.workspaceId && paseo.workspaces) {
          const workspace = await paseo.workspaces.ref(current.workspaceId).refresh();
          if (workspaceUnavailable(workspace)) return fail("workspace-unavailable", "当前工作区不可用。");
        }
        const earlyResult = checkTitle(current);
        if (earlyResult) return earlyResult;

        // A cold CLI probe can take seconds. Refresh after it to catch manual edits during either lookup.
        const expectedServerId = handle.address?.serverId;
        const capability = await probeSessionTitleCapability(sessionTitleWriter, () => expectedServerId, signal);
        if (!capability.available) return fail(capability.reason, sessionTitleFailureMessage(capability.reason));
        const latest = (await handle.refresh())?.agent;
        if (!isRunningCommander(latest) || latest.workspaceId !== current.workspaceId || handle.address?.serverId !== expectedServerId) {
          return unavailable();
        }
        const finalResult = checkTitle(latest, titleBeforeProbe);
        if (finalResult) return finalResult;
        const result = await sessionTitleWriter.rename({ agentId: agent.id, title, expectedServerId, signal });
        if (!result.ok) return fail(result.reason, result.message);
        const after = (await Promise.resolve().then(() => handle.refresh()).catch(() => null))?.agent;
        if (!matchesCommander(after, agent) || normalizeStoredSessionTitle(after.title) !== title) {
          return fail("write-unconfirmed", "无法确认新标题，未更新管理基准。");
        }
        turn.renamed = true;
        onRenamed?.(paseo, agent.id, title, titleBeforeProbe);
        try {
          const existing = parseManagedSessionTitle(latest.metadata, agent.id);
          const patch = managedSessionTitlePatch(agent.id, title, {
            origin: existing && existing.origin !== "global" ? "session" : "global",
          });
          if (!patch) return fail("metadata-update-failed", "会话标题管理记录无效。");
          await handle.setMetadata(patch);
        } catch {
          return fail("metadata-update-failed", "标题已更改，但无法更新管理基准。");
        }
        return success(true);
      }).catch(() => fail("session-unavailable", "无法核实当前指挥会话或完成改名。"));
    },
  });
}

function overrideMetadataPatch(overrides: SessionMemberOverridesMap) {
  return { [METADATA_KEYS.memberOverrides]: Object.keys(overrides).length ? overrides : null };
}

export async function clearCommanderSessionOverrides(
  paseo: PaseoApi,
  { agentId, roleId, clearAll }: ClearSessionOverridesInput,
  settings: TeamSettingsValues | (() => TeamSettingsValues),
  homeDir: string,
): Promise<ClearSessionOverridesOutput> {
  const fail = (error: string) => ({ ok: false, sessionMemberOverrides: {}, error });
  const role = roleId?.trim().toLowerCase();
  if (!clearAll && !role) return fail("请指定 `roleId`，或设置 `clearAll`。");
  return queueCommanderWrite(agentId, async () => {
    const handle = paseo.agents.ref(agentId);
    const current = (await handle.refresh())?.agent;
    if (!current || current.id !== agentId || !isActiveCommander(current)) return fail("当前团队指挥会话不可用。");
    const overrides = clearAll ? {} : parseSessionMemberOverrides(current.metadata);
    if (role) delete overrides[role];
    const patch = overrideMetadataPatch(overrides);
    await handle.setMetadata(patch);
    const { sessionMemberOverrides } = resolveEffectiveTeamConfig({
      ...current, settings: typeof settings === "function" ? settings() : settings, homeDir,
      metadata: { ...current.metadata, ...patch },
    });
    return { ok: true, sessionMemberOverrides, error: null };
  }).catch((error: unknown) => fail(`无法清除会话成员模型覆盖。${error instanceof Error ? error.message : String(error)}`));
}

function formatSavedModelOverride(roleId: string, preset: TeamPreset) {
  // The updated preset includes the matching slot's mode before any temporary Swarm provider override.
  const member = preset.members.find(item => item.roleId.toLowerCase() === roleId)!;
  const { settings } = buildMemberCreateAgentParams(member, preset.id);
  const saved = { provider: formatProviderModel(member.provider, member.model), ...settings };
  return `已保存 \`${roleId}\` 的会话模型覆盖 \`${JSON.stringify(saved)}\`。`;
}

export function createUpdateMemberModelTool(
  getSettings: () => TeamSettingsValues,
  homeDir: string,
  catalogCache?: CatalogCache,
) {
  return defineAgentTool({
    name: "team_update_member_model",
    title: "更新当前会话的成员模型",
    description: "按用户要求更新或重置当前指挥会话的成员模型，并返回子智能体同步计划。支持 clear 清除单角色，或 clearAll 恢复全部默认。",
    input: updateMemberModelInput,
    async execute(input, { agent, paseo, signal }) {
      const fail = (text: string) => ({ isError: true, text });
      const request = updateMemberModelInput.safeParse(input);
      if (!request.success) return fail(`成员模型更新参数无效。${request.error.issues.map(({ message }) => message).join(" ")}`);
      if (agent.background) return fail("只有团队指挥会话可以更新成员模型。");
      const cancelled = "已取消会话成员模型更新。";
      const { clear, clearAll } = request.data;
      const roleId = request.data.roleId?.toLowerCase() ?? "";
      const outcome = await queueCommanderWrite(agent.id, async () => {
        if (signal?.aborted) return { error: cancelled };
        const handle = paseo.agents.ref(agent.id);
        let current = (await handle.refresh())?.agent;
        if (!matchesCommander(current, agent)) return { error: "当前团队指挥会话不可用。" };
        const { cwd } = current;
        const catalog = clear || clearAll ? emptyCatalog : await readToolCatalog(catalogCache, paseo, cwd);
        if (!clear && !clearAll && catalogCache) {
          current = (await handle.refresh())?.agent;
          if (!matchesCommander(current, agent) || current.cwd !== cwd) return { error: "当前团队指挥会话不可用。" };
        }
        const context = { ...current, settings: getSettings(), homeDir };
        const effective = resolveEffectiveTeamConfig({ ...context, metadata: current.metadata });
        if (!effective.enabled) return { error: "当前会话的团队模式已关闭。" };

        const nextOverrides = clearAll ? {} : { ...effective.sessionMemberOverrides };
        const affectedRoles = new Set(clearAll ? Object.keys(effective.sessionMemberOverrides) : [roleId]);
        if (!clearAll) {
          const index = effective.basePreset.members.findIndex((item) => item.roleId.toLowerCase() === roleId);
          if (index < 0) {
            return { error: `当前预设中的可用角色：${effective.preset.members.map((item) => item.roleId).join("、") || "无"}。请指定有效的 \`roleId\`。` };
          }
          if (clear) {
            delete nextOverrides[roleId];
          } else {
            // An offline caller fallback is useful only when there is no catalog to validate against.
            const { providers, fresh } = catalog;
            const resolved = resolveTeamMember(effective.preset.members[index], providers,
              providers.length === 0 ? current.provider : undefined, undefined, { catalogFresh: fresh });
            const previous = Object.hasOwn(nextOverrides, roleId) ? nextOverrides[roleId] : undefined;
            const choice = resolveModelOverride(request.data, resolved.member, previous, providers);
            if (!choice.override) return { error: choice.error };
            nextOverrides[roleId] = { ...choice.override, baseFingerprint: computeMemberConfigFingerprint(effective.basePreset.members[index]) };
          }
        }

        if (signal?.aborted) return { error: cancelled };
        const patch = overrideMetadataPatch(nextOverrides);
        await handle.setMetadata(patch);
        const { preset, presetId, sessionMemberOverrides } = resolveEffectiveTeamConfig({
          ...context, metadata: { ...current.metadata, ...patch },
        });
        return { error: null, current, preset, presetId, sessionMemberOverrides, catalog, affectedRoles };
      }).catch((error: unknown) => ({ error: `无法更新会话成员模型。${error instanceof Error ? error.message : String(error)}` }));
      if (outcome.error !== null) return fail(outcome.error);

      const { current, preset, presetId, sessionMemberOverrides, affectedRoles } = outcome;
      const catalog = clear || clearAll
        ? await readToolCatalog(catalogCache, paseo, current.cwd).catch(() => emptyCatalog)
        : outcome.catalog;
      const children = await listCommanderActiveChildren(paseo, current.id, signal).catch(() => null);
      const swarmMode = resolveSwarmModeState(getSettings().swarmMode);
      const { providers, fresh } = catalog;
      const { resolved } = resolvePresetMembers(preset, providers, current.provider, swarmMode, { catalogFresh: fresh });
      const listing = planTeamAgents(paseo, current.id, children, resolved, presetId, {
        enabled: true, affectedRoles, catalogProviders: providers, panelWorkspaceId: current.workspaceId,
      });
      return {
        text: [
          clearAll ? "已清除当前指挥会话的全部成员模型覆盖。"
            : clear ? `已清除 \`${roleId}\` 的会话覆盖。` : formatSavedModelOverride(roleId, preset),
          "", "### 子智能体同步计划", "", ...formatTeamAgents(listing),
        ].join("\n"),
        structuredContent: {
          presetId, sessionMemberOverrides, affectedAgents: listing.agents, agentListError: listing.agentListError,
          resolvedMembers: resolved.map((item) => summarizeResolvedMember(
            item, Object.hasOwn(sessionMemberOverrides, item.member.roleId.toLowerCase()), swarmMode,
          )),
        },
      };
    },
  });
}
