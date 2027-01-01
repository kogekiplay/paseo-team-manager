import { hasLocalParent, readLiveAgentMessageQueues, type QueueSettings } from "./agent-message-queue.ts";
import {
  asCatalogRead, readAgentBounded, resolveMemberTemplate, resolveSwarmBinding, sessionModeKey, swarmServerId,
  type CatalogSnapshotInput, type SessionRuntime, type SwarmPromptContext,
} from "./hooks.ts";
import { WorkspaceBadgeHub, type BadgeChange, type BadgeDirectoryPage, type WorkspaceBadgePorts } from "./workspace-badges.ts";
import { ProjectTeamFiles } from "./project-team-files.ts";
import { createTeamPlanningSession, type TeamPlanningSession } from "./team-planning.ts";
import { safeSessionTitle, type SwarmCaller, type SwarmRuntimeService } from "./swarm-runtime.ts";
import { collectSwarmDashboardAgentIds, projectSwarmBoardSnapshot } from "./swarm-dashboard.ts";
import { boundedRead } from "./swarm-scope.ts";
import type { DesktopQaCoordinator } from "./desktop-qa-lock.ts";
import { applyDesktopQaPatch, resolveDesktopQaSettings } from "../shared/desktop-qa-settings.ts";
import { detectHostPlatform, type HostPlatform } from "../shared/freefall-qa.ts";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  getSessionTeamStateRpc, setSessionTeamModeRpc, type SessionTeamStateInput, type SessionTeamStateOutput,
  type SetSessionTeamModeInput, type SetSessionTeamModeOutput,
  refreshDesktopQaRpc, RefreshDesktopQaOutputSchema, type RefreshDesktopQaOutput,
  getDesktopQaStatusRpc, clearSessionOverridesRpc, getProviderCatalogRpc, getProviderControlsRpc, getRosterCallDetailRpc, getWorkspaceTeamStateRpc, previewCommanderPromptRpc,
  ProviderCatalogEntrySchema, ProviderCatalogControlSchema, reloadIdleSessionsRpc, archiveStaleSubagentsRpc,
  setSessionTitleManagementRpc, type SessionTitleManagementSummary, type SetSessionTitleManagementInput, type SetSessionTitleManagementOutput,
  type ProviderCatalogInput, type ProviderCatalogOutput, type ProviderControlsInput, type ProviderControlsOutput,
  type WorkspaceTeamStateInput, type WorkspaceTeamStateOutput, getMemberQueuesRpc, type MemberQueuesInput, type MemberQueuesOutput,
  WorkspaceSwarmAgentTitleSchema, type WorkspaceSwarmAgentTitle, type WorkspaceSwarmBoardSummary, getSwarmRuntimeStatusRpc,
  swarmRuntimeStatusSubscription,
  SWARM_DASHBOARD_PROJECTION_VERSION, SWARM_POOL_PROJECTION_VERSION, SwarmPoolProjectionVersionSchema, swarmDirectoryUpdatesSubscription,
  type SwarmDirectoryUpdatesInput, type SwarmDirectoryUpdatesEvent, type SwarmDashboardProjectionV1,
  type PreviewCommanderPromptInput, type PreviewCommanderPromptOutput,
  type RosterCallDetailInput, type RosterCallDetailOutput,
  getSwarmBoardDetailRpc, swarmUpdatesSubscription, type SwarmUpdatesEvent, getSwarmEventsRpc, getSwarmChangesRpc, decideSwarmBriefRpc,
  mutateSwarmPoolRpc, decideSwarmPoolRpc, getSwarmPoolDetailRpc, type SwarmPoolDetailInput,
  type SwarmPoolMutateInput, type SwarmPoolDecideInput, type SwarmPoolDetailOutput,
  workspaceBadgesSubscription, getWorkspaceBadgesSnapshotRpc, listProjectTeamsRpc, previewProjectTeamRpc, exportProjectTeamRpc,
  prepareTeamPlanningRpc, validateTeamProposalRpc, type SwarmEventsOutput, type SwarmChangesOutput, type SwarmBriefDecisionOutput,
} from "../shared/contracts.ts";
import { pickCatalogDefaultModel, resolvePresetMembers, selectableModelAliases, summarizeResolvedMember } from "../shared/catalog-defaults.ts";
import { resolveEffectiveTeamConfig, resolveSessionIdentity } from "../shared/policy.ts";
import { isSessionTitleTeamEnabled, MAX_SESSION_TITLE_CHARS, resolveSessionTitleManagementState } from "../shared/session-title.ts";
import {
  createPaseoCliSessionTitleWriter, managedSessionTitlePatch, probeSessionTitleCapability, sessionTitleFailureMessage, type SessionTitleWriter,
} from "./session-title.ts";
import { buildCommanderPrompt, buildSubagentRolePrompt } from "../shared/prompt-builder.ts";
import { RosterSnapshotSchema } from "../shared/roster-timeline.ts";
import { FeatureValueSchema, formatProviderModel, METADATA_KEYS, SESSION_KIND_COMMANDER, type TeamSettingsValues } from "../shared/settings.ts";
import {
  computeSwarmCapacitySummary, isCommanderSwarmPoolChild, resolveSwarmModeState, resolveSwarmTotalConcurrencyCap,
  shouldOverrideMemberProviderForSwarm, toSwarmModeSummary,
} from "../shared/swarm-mode.ts";
import { isSafeSwarmPublicId, isSafeSwarmPublicText, isSwarmMemberDispatchable } from "../shared/swarm-plan.ts";
import type { ProviderCatalogCache, ProviderCatalogReadResult } from "./provider-catalog-cache.ts";
import type { RosterHistory } from "./roster-history.ts";
import type { createSettingsCache } from "./settings-cache.ts";
import {
  clearCommanderSessionOverrides, createRoleCapacityLookup, handleReloadIdleSessions, isActiveCommander, projectSwarmCapacity,
  listCommanderActiveChildren, listCommanderPanelSnapshots, listWorkspaceAgents, planWorkspaceAgentSync,
  handleArchiveStaleSubagents, markConfiguration, queueCommanderWrite, readToolCatalog, reloadGeneration, resolveAgentLiveRosterSnapshot,
  toWorkspaceTeamAgent, type CatalogCache,
} from "./tools.ts";
import type { HostAgent, HostPaseoApi, HostProviderControlsInput } from "./paseo-types.ts";

type PaseoApi = HostPaseoApi;
const providerDefaultValueSchema = FeatureValueSchema.nullable();

function catalogAbortError() {
  return Object.assign(new Error("Provider catalog read aborted."), { name: "AbortError" });
}

async function readCatalogHost<T>(
  read: () => Promise<T>, signal?: AbortSignal, timeoutMs?: number, disposed?: AbortSignal,
): Promise<T> {
  if (signal?.aborted || disposed?.aborted) throw catalogAbortError();
  // A host call can synchronously dispose the cache and throw before a race is attached.
  const pending = read();
  if (!signal && !disposed && timeoutMs === undefined) return pending;
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal?.aborted || disposed?.aborted ? catalogAbortError() : new Error("Timed out reading the provider catalog."));
  });
  const timer = timeoutMs === undefined ? undefined : setTimeout(stop, timeoutMs);
  try {
    if (signal?.aborted || disposed?.aborted) stop();
    else {
      signal?.addEventListener("abort", stop, { once: true });
      disposed?.addEventListener("abort", stop, { once: true });
    }
    return await Promise.race([stopped, pending]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    disposed?.removeEventListener("abort", stop);
  }
}

export function readCatalogWithinBudget<T>(
  read: () => Promise<T>, timeoutMs: number, signal?: AbortSignal,
): Promise<T | undefined> {
  return readCatalogHost(read, signal, timeoutMs).catch(() => undefined);
}

export async function fetchProviderCatalogSnapshot(
  paseo: PaseoApi,
  { cwd, refresh = false, homeDir = "/", waitForReady = true, waitReadyTimeoutMs = 3500, controlTimeoutMs = 5000, signal }: {
    cwd?: string;
    refresh?: boolean;
    homeDir?: string;
    waitForReady?: boolean;
    waitReadyTimeoutMs?: number;
    controlTimeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Pick<ProviderCatalogOutput, "fetchedAt" | "providers"> & { readonly incomplete?: true }> {
  if (refresh) await readCatalogHost(() => paseo.providers.refresh({ cwd }), signal);
  let snapshot = await readCatalogHost(() => paseo.providers.snapshot({ cwd }), signal);
  const hasLoadingProvider = () => snapshot.entries.some(entry => entry.enabled !== false && entry.status === "loading");
  if (waitForReady && waitReadyTimeoutMs > 0 && typeof paseo.providers.waitForReady === "function" && hasLoadingProvider()) {
    const ready = await readCatalogWithinBudget(
      () => paseo.providers.waitForReady({ cwd, timeoutMs: waitReadyTimeoutMs }), waitReadyTimeoutMs, signal,
    );
    // Recheck after a failed wait, preserving already-ready providers if the host still fails.
    snapshot = ready ?? await readCatalogWithinBudget(
      () => paseo.providers.snapshot({ cwd }), waitReadyTimeoutMs, signal,
    ) ?? snapshot;
  }
  let incomplete = hasLoadingProvider();
  const providers = await Promise.all(snapshot.entries.map(async (entry) => {
    const { provider, status } = entry;
    const enabled = entry.enabled ?? true;
    const defaultModeId = entry.defaultModeId ?? null;
    const defaultModel = pickCatalogDefaultModel(entry);
    let result;
    if (enabled && status === "ready" && defaultModel && !signal?.aborted) {
      const input = { provider, model: defaultModel.id, modeId: defaultModeId ?? undefined, cwd };
      result = await readCatalogWithinBudget(
        () => handleProviderControls(input, paseo, homeDir), controlTimeoutMs, signal,
      );
      if (!result) {
        incomplete = true;
        result = { controls: [], error: "Timed out loading provider controls." };
      }
    }
    return ProviderCatalogEntrySchema.parse({
      provider, enabled, status, defaultModeId,
      label: entry.label ?? provider,
      error: entry.error ?? result?.error ?? undefined,
      modes: entry.modes ?? [],
      // Keep aliases and compatibility rows. Only selectable rows participate in ID and alias lookup.
      models: (entry.models ?? []).map((model) => ({ ...model, thinkingOptions: model.thinkingOptions ?? [] })),
      controls: result?.controls ?? [],
    });
  }));
  // A cancelled discovery or controls read must not be mistaken for a partial success.
  if (signal?.aborted) throw catalogAbortError();
  const catalog = { fetchedAt: snapshot.generatedAt, providers };
  // Keep cache retry metadata out of RPC spreads and serialized snapshots.
  if (incomplete) Object.defineProperty(catalog, "incomplete", { value: true });
  return catalog;
}

export async function handleProviderControls(
  { provider, model, modeId, cwd }: ProviderControlsInput,
  paseo: PaseoApi,
  homeDir: string,
): Promise<ProviderControlsOutput> {
  try {
    if (!model) {
      const snapshot = await paseo.providers.snapshot({ cwd });
      model = pickCatalogDefaultModel(snapshot.entries.find((entry) => entry.provider === provider))?.id;
      if (!model) return { provider, controls: [], defaults: {}, error: `No model is available for ${provider}.` };
    }
    const controlsInput: HostProviderControlsInput = { provider: formatProviderModel(provider, model), modeId, cwd: cwd || homeDir };
    const result = await paseo.providers.listControls(controlsInput);
    const controls = ProviderCatalogControlSchema.array().parse(result.controls ?? []);
    const controlDefaults = controls.flatMap(({ key, defaultValue }) => defaultValue === undefined ? [] : [[key, defaultValue] as const]);
    const effectiveDefaults = Object.entries(result.options ?? {}).flatMap(([key, value]) => {
      const parsed = providerDefaultValueSchema.safeParse(value);
      return parsed.success ? [[key, parsed.data] as const] : [];
    });
    const defaults = Object.fromEntries([...controlDefaults, ...effectiveDefaults]);
    return { provider, controls, defaults, error: result.error ?? null };
  } catch (error) {
    return { provider, controls: [], defaults: {}, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function handleProviderCatalog(
  { cwd, refresh }: ProviderCatalogInput,
  paseo: PaseoApi,
  homeDir: string,
): Promise<ProviderCatalogOutput> {
  const snapshot = await fetchProviderCatalogSnapshot(paseo, { cwd, refresh, homeDir });
  return { homeDir, ...snapshot, catalogFresh: true, catalogVersion: null };
}

async function getSessionTitleManagementSummary(
  commander: HostAgent | undefined,
  paseo: PaseoApi,
  settings: TeamSettingsValues,
  homeDir: string,
  writer?: SessionTitleWriter,
): Promise<SessionTitleManagementSummary | undefined> {
  if (!commander) return;
  const state = resolveSessionTitleManagementState(commander.title, commander.metadata, commander.id, {
    allowByDefault: settings.allowCommanderSessionRename === true,
  });
  if (!writer) return { ...state, capabilityAvailable: false, capabilityReason: "settings-not-ready" };
  if (!isSessionTitleTeamEnabled(commander, settings, homeDir)) {
    return { ...state, capabilityAvailable: false, capabilityReason: "team-disabled" };
  }
  const capability = await probeSessionTitleCapability(writer, () => paseo.agents.ref(commander.id)?.address?.serverId);
  return { ...state, capabilityAvailable: capability.available, capabilityReason: capability.available ? null : capability.reason };
}

const SWARM_SYNC_RETRY_MS = [250, 500, 1000, 2000, 4000];

function isArchivedSession(agent: HostAgent & { archived?: boolean }) {
  return agent.archived === true || !!agent.archivedAt;
}

function isUnarchivedCommander(agent: HostAgent) {
  return !isArchivedSession(agent) && !agent.background && resolveSessionIdentity(agent).isCommander;
}

async function scanWorkspaceCommanders(
  paseo: PaseoApi, workspaceId: string, homeDir: string, agentId?: string | null, signal?: AbortSignal,
) {
  const scanAbort = new AbortController();
  const abort = () => scanAbort.abort();
  function onScanError(error: unknown) {
    if (error instanceof Error && error.name === "AbortError") abort();
    return null;
  }
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  try {
    const listed = await listWorkspaceAgents(paseo, {
      workspaceId, homeDir, includeBackground: true, signal: scanAbort.signal,
    }).catch(onScanError);
    const agents = listed ?? [];
    let agent = agents.find((item) => item.id === agentId);
    if (!scanAbort.signal.aborted && !agent && agentId) {
      const result = await Promise.resolve().then(() => paseo.agents.ref(agentId).refresh()).catch(onScanError);
      if (result?.agent?.id === agentId && result.agent.workspaceId === workspaceId) agent = result.agent;
    }
    const visibleAgents = new Map(agents.map((item) => [item.id, item]));
    const scanTargets = agent && isActiveCommander(agent) ? [agent] : agents.filter(isActiveCommander);
    const scannedIds = new Set(scanTargets.map(({ id }) => id));
    const childLists = scanAbort.signal.aborted ? [] : await Promise.all([...scannedIds].map(async id => ({
      id, children: await listCommanderPanelSnapshots(paseo, id, visibleAgents, scanAbort.signal).catch(onScanError),
    })));
    const refreshed = new Set<string>();
    for (const { children } of childLists) {
      if (!children) continue;
      for (const child of children) {
        refreshed.add(child.id);
        if (child.archivedAt) {
          visibleAgents.delete(child.id);
          continue;
        }
        if (child.workspaceId !== workspaceId) {
          const identity = resolveSessionIdentity(child);
          const parent = identity.parentAgentId;
          if (!child.workspaceId || child.background || child.status === "closed" ||
              !parent || !scannedIds.has(parent) || !hasLocalParent(paseo, identity, parent)) {
            visibleAgents.delete(child.id);
            continue;
          }
        }
        visibleAgents.set(child.id, child);
      }
    }
    // The child scan can promote or remove a local Commander. Worktree rows
    // remain visible but cannot determine this workspace's active Commander.
    const merged = [...visibleAgents.values()];
    const commanders = merged.filter(item => item.workspaceId === workspaceId && isActiveCommander(item));
    const inferred = !agentId && commanders.length === 1 ? commanders[0] : undefined;
    const selected = agentId && refreshed.has(agentId) ? visibleAgents.get(agentId) : agent;
    const target = selected?.workspaceId === workspaceId ? selected : inferred;
    const active = target && isActiveCommander(target) ? target : undefined;
    const { aborted } = scanAbort.signal;
    const listFailed = !aborted && listed === null;
    let closedFallback: HostAgent | undefined;
    if (!active && !aborted && !listFailed) {
      const closed = merged.filter(item => item.workspaceId === workspaceId && item.status === "closed" && isUnarchivedCommander(item));
      if (agentId) closedFallback = closed.find(item => item.id === agentId);
      else if (closed.length === 1) closedFallback = closed[0];
    }
    return { agents, visibleAgents, merged, commanders, childLists, refreshed, inferred, target, active, closedFallback, listFailed, aborted };
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

type TitleSource = { readonly id: string; readonly title?: string | null; readonly status?: string };
type TitleDirectory = ReadonlyMap<string, TitleSource>;
type TitleSnapshot = TitleSource | { agent: TitleSource } | null | undefined;
type TitleHandle = ReturnType<PaseoApi["agents"]["ref"]> & {
  getSnapshot?: () => TitleSnapshot | Promise<TitleSnapshot>;
};

const MAX_SWARM_AGENT_TITLES = 256;
const CACHED_TITLE_BUDGET_MS = 30;

// Before projection negotiation the client strictly decodes the original message shape.
function legacySwarmMessages(messages: WorkspaceSwarmBoardSummary["recentMessages"]) {
  return messages.map(({ revision, ruling, ...message }) => message);
}

async function swarmAgentTitles(
  paseo: PaseoApi, runtime: SwarmRuntimeService, serverId: string, rootCommanderId: string,
  board: Pick<WorkspaceSwarmBoardSummary, "tasks" | "fileClaims" | "recentMessages" | "workerSummaries"> & Partial<Pick<SwarmChangesOutput, "events">>,
  agents: TitleDirectory, workspaceId: string, readStartSeq: number, poolRun: boolean, workspace?: TitleDirectory,
  dashboard?: SwarmDashboardProjectionV1,
) {
  const { signal } = runtime;
  const ids = new Set(dashboard ? collectSwarmDashboardAgentIds(dashboard) : [rootCommanderId]);
  for (const worker of board.workerSummaries ?? []) if (worker.agentId) ids.add(worker.agentId);
  for (const task of board.tasks) {
    if (task.ownerAgentId) ids.add(task.ownerAgentId);
    for (const row of task.participants ?? []) ids.add(row.agentId);
  }
  for (const claim of board.fileClaims ?? []) ids.add(claim.ownerAgentId);
  for (const message of board.recentMessages ?? []) {
    ids.add(message.fromAgentId);
    if (message.toAgentId) ids.add(message.toAgentId);
    if (message.ruling) ids.add(message.ruling.decidedByAgentId);
  }
  for (const event of board.events ?? []) {
    if (event.actorAgentId) ids.add(event.actorAgentId);
    if (event.targetAgentId) ids.add(event.targetAgentId);
    if (dashboard && event.ownerAgentId) ids.add(event.ownerAgentId);
  }

  // Missing keys are unresolved. A null entry is positive evidence to delete a title.
  const resolved = new Map<string, string | null>();
  // Keep the v1 projection's priority order. An old graph can reference more
  // agents than the whole title budget, including every current member.
  const publicOnly = !!dashboard || poolRun || !!board.workerSummaries;
  const ordered = publicOnly ? [...ids].filter(isSafeSwarmPublicId).slice(0, MAX_SWARM_AGENT_TITLES) : [...ids].sort();
  const resolveTitle = (id: string, title?: string | null) => {
    const unsafe = publicOnly && title && !isSafeSwarmPublicText(title.replace(/[\r\n\t]+/g, " "));
    resolved.set(id, unsafe ? null : title ?? null);
  };
  const missing: string[] = [];
  for (const id of ordered) {
    if (signal.aborted) break;
    if (swarmServerId(paseo, id) !== serverId) continue;
    const source = agents.get(id) ?? workspace?.get(id);
    if (source) {
      if (source.id === id) resolveTitle(id, source.title);
      continue;
    }
    // A historical title can be cleared without a live directory update.
    if (missing.length < MAX_SWARM_AGENT_TITLES) missing.push(id);
  }

  // SDK 0.22.3 creates a fresh, empty handle per ref(). All lookups, including
  // refresh after an empty adapter snapshot, share the same deadline.
  let accepting = true;
  const deadline = performance.now() + CACHED_TITLE_BUDGET_MS;
  const withinBudget = () => accepting && !signal.aborted && performance.now() < deadline;
  function snapshotAgent(snapshot: TitleSnapshot) {
    return snapshot && "agent" in snapshot ? snapshot.agent : snapshot;
  }
  async function lookup() {
    while (withinBudget()) {
      const id = missing.shift();
      if (!id) return;
      try {
        const handle: TitleHandle = paseo.agents.ref(id);
        if (handle.address.serverId !== serverId) continue;
        let agent = snapshotAgent(await handle.getSnapshot?.());
        if (!agent?.id && withinBudget() && handle.refresh) agent = snapshotAgent(await handle.refresh());
        if (!withinBudget() || agent?.id !== id || handle.address.serverId !== serverId ||
            swarmServerId(paseo, rootCommanderId) !== serverId || swarmServerId(paseo, id) !== serverId) continue;
        resolveTitle(id, agent.title);
      } catch {
        // Preserve the client's value until the host supplies an authoritative row.
      }
    }
  }
  if (missing.length) {
    const workers = Math.min(8, missing.length);
    await boundedRead(() => Promise.all(Array.from({ length: workers }, lookup)), signal, CACHED_TITLE_BUDGET_MS)
      .catch(() => undefined);
    accepting = false;
  }

  // Even a same-daemon move invalidates the whole staged board, including its titles.
  const allowClosedRootRead = agents.get(rootCommanderId)?.status === "closed";
  if (signal.aborted || !runtime.isReady() || swarmServerId(paseo, rootCommanderId) !== serverId ||
      !await runtime.verifyWorkspaceCommander(paseo, serverId, rootCommanderId, workspaceId, signal, allowClosedRootRead)
        .catch(() => false)) return null;

  return () => {
    const agentTitles: WorkspaceSwarmAgentTitle[] = [];
    const removedAgentTitleIds: string[] = [];
    for (const id of ordered) {
      const title = runtime.commitAgentTitleRead(paseo, serverId, id, readStartSeq, resolved.get(id));
      if (title === undefined) continue;
      const parsed = WorkspaceSwarmAgentTitleSchema.safeParse({ agentId: id, title });
      if (parsed.success && (!publicOnly || isSafeSwarmPublicText(parsed.data.title))) agentTitles.push(parsed.data);
      else removedAgentTitleIds.push(id);
    }
    const complete = !signal.aborted && resolved.size === ids.size &&
      agentTitles.length + removedAgentTitleIds.length === ids.size &&
      agentTitles.length <= MAX_SWARM_AGENT_TITLES && removedAgentTitleIds.length <= MAX_SWARM_AGENT_TITLES;
    return {
      agentTitles: agentTitles.slice(0, MAX_SWARM_AGENT_TITLES),
      removedAgentTitleIds: removedAgentTitleIds.slice(0, MAX_SWARM_AGENT_TITLES),
      agentTitlesAuthoritative: complete,
    };
  };
}

export async function handleWorkspaceTeamState(
  { workspaceId, agentId, cwd }: WorkspaceTeamStateInput,
  paseo: PaseoApi,
  settingsSource: TeamSettingsValues | (() => TeamSettingsValues),
  homeDir: string,
  catalog: CatalogSnapshotInput | ((cwd?: string, options?: { timeoutMs?: number }) => Promise<CatalogSnapshotInput>) = [],
  sessionTitleWriter?: SessionTitleWriter,
  queueSettings?: QueueSettings,
  swarmRuntime?: SwarmRuntimeService,
  loadSwarmRun?: SessionRuntime["loadSwarmRun"],
  runtimeHost: PaseoApi = paseo,
): Promise<WorkspaceTeamStateOutput> {
  const getSettings = typeof settingsSource === "function" ? settingsSource : () => settingsSource;
  const settings = getSettings();
  const titleReadSeq = swarmRuntime?.beginAgentTitleRead();
  const [workspace, directoryScan] = await Promise.all([
    Promise.resolve().then(() => paseo.workspaces.ref(workspaceId).refresh()).catch(() => null),
    scanWorkspaceCommanders(paseo, workspaceId, homeDir, agentId),
  ]);
  const { agents, merged, commanders, childLists, refreshed, inferred, target, active } = directoryScan;
  const directory = target?.cwd || cwd || workspace?.workspaceDirectory || agents[0]?.cwd || null;
  const scope = { settings, workspaceId, homeDir };
  const effective = resolveEffectiveTeamConfig({ ...target, ...scope, cwd: directory });
  const { preset, presetId, enabled } = effective;
  function panelRow(item: HostAgent) {
    const view = toWorkspaceTeamAgent(item, workspaceId);
    if (view.parentAgentId && !hasLocalParent(paseo, resolveSessionIdentity(item), view.parentAgentId)) {
      // A local workspace row may belong to a remote Commander with the same ID.
      view.parentAgentId = null;
      view.protectedFromParentArchive = true;
    }
    return { item, view };
  }
  const views = merged.map(panelRow);
  const contexts = (active ? [] : commanders).map((commander) => ({
    commander,
    effective: resolveEffectiveTeamConfig({ ...commander, ...scope }),
  }));
  const parentIds = new Set(views.map(({ view }) => view.parentAgentId));
  const parents = contexts.filter(({ commander, effective }) => effective.enabled && parentIds.has(commander.id));
  const directories = new Set([directory, ...parents.map(({ commander }) => commander.cwd)]);
  const catalogs = new Map<string | null, ProviderCatalogReadResult>();
  async function loadCatalog(dir: string | null, options?: { timeoutMs?: number }) {
    const read = asCatalogRead(typeof catalog === "function" ? await catalog(dir ?? undefined, options) : catalog);
    if (read.fresh || !catalogs.has(dir)) catalogs.set(dir, read);
  }
  const [sessionTitleManagement] = await Promise.all([
    getSessionTitleManagementSummary(active, paseo, settings, homeDir, sessionTitleWriter),
    ...Array.from(directories, dir => loadCatalog(dir)),
  ]);
  // A stale workspace-only row is never sufficient to authorize a queue read.
  const canReadLive = enabled && !directoryScan.aborted;
  const queues = canReadLive && active ? await readLiveAgentMessageQueues(
    paseo, views.filter(({ item, view }) => view.parentAgentId === active.id && refreshed.has(item.id)).map(({ item }) => item),
    active, homeDir, queueSettings ?? getSettings,
  ) : undefined;
  const boardRoot = active ?? directoryScan.closedFallback;
  const serverId = canReadLive && boardRoot && swarmRuntime?.isReady() ? swarmServerId(paseo, boardRoot.id) : null;
  // A cold disabled panel can discover a draining run without starting a host-wide Swarm scan.
  const readBoard = !!serverId && boardRoot && (!active || resolveSwarmModeState(getSettings().swarmMode).active ||
    !loadSwarmRun || (await loadSwarmRun(paseo, boardRoot.id).catch(() => null))?.board.status === "draining");
  if (typeof catalog === "function") {
    const deadline = performance.now() + 2000;
    for (let round = 0; round < 2; round++) {
      const stale = [...directories].filter(dir => !catalogs.get(dir)!.fresh);
      const timeoutMs = Math.ceil(deadline - performance.now());
      if (!stale.length || timeoutMs <= 0) break;
      const completed = await readCatalogWithinBudget(
        () => Promise.all(stale.map(dir => loadCatalog(dir, { timeoutMs }))), timeoutMs,
      );
      if (!completed) break;
    }
  }
  const targetCatalog = catalogs.get(directory)!;
  // The snapshot owns its ledger, directory and pending set through rendering.
  const snapshot = readBoard && swarmRuntime
    ? await swarmRuntime.getWorkspaceBoardSnapshot(runtimeHost, boardRoot.id, {
      workspaceId, publicMessagesOnly: true, allowClosedRootRead: !active,
    }).catch(() => null) : null;
  // workspace_state advertises support before clients can request the pool projection.
  const summary = snapshot && projectSwarmBoardSnapshot(snapshot).summary;
  const commitTitles = snapshot && summary && boardRoot && swarmRuntime && serverId && snapshot.state.serverId === serverId && titleReadSeq !== undefined
    ? await swarmAgentTitles(paseo, swarmRuntime, serverId, boardRoot.id, summary,
      snapshot.titleDirectory ?? snapshot.agentsById, workspaceId, titleReadSeq, !!snapshot.state.board.poolProtocol,
      directoryScan.visibleAgents) : undefined;
  const swarmMode = resolveSwarmModeState(getSettings().swarmMode);
  const swarmBoard = snapshot && commitTitles && boardRoot && swarmRuntime?.isReady() && swarmServerId(paseo, boardRoot.id) === serverId &&
    summary && (swarmMode.active || summary.status === "draining")
    ? { ...summary, recentMessages: legacySwarmMessages(summary.recentMessages), ...commitTitles() } : null;
  const authoritative = swarmBoard?.authoritativeCapacity;
  if (swarmBoard && snapshot && active && serverId) {
    // The panel can also display these titles from its existing fallback fields.
    if (sessionTitleManagement) {
      if (!safeSessionTitle(sessionTitleManagement.currentTitle)) sessionTitleManagement.currentTitle = null;
      if (!safeSessionTitle(sessionTitleManagement.managedTitle)) sessionTitleManagement.managedTitle = null;
    }
    const rows = new Map(views.map((row, index) => [row.item.id, index]));
    for (const [id, record] of snapshot.agentsById) {
      if (id === active.id || !record.parentAgentId || swarmServerId(paseo, record.parentAgentId) !== serverId ||
          swarmServerId(paseo, id) !== serverId) continue;
      const member = resolveSwarmBinding(snapshot.state, id, snapshot.agentsById, swarmBoard.maxDepth);
      if (!member) continue;
      const task = swarmBoard.tasks.find(row => row.taskId === member.task.taskId);
      if (!task) continue;
      // Single-ticket children may lack a host role label. Use the verified binding for panel identity.
      const row = panelRow({ ...record.snapshot, labels: record.labels ?? record.snapshot.labels });
      Object.assign(row.view, {
        swarmRootCommanderId: active.id, swarmDepth: member.depth, swarmRoleKind: member.roleKind,
        swarmRunId: swarmBoard.runId, swarmTaskId: task.taskId, swarmWorktreeBranch: task.branchName,
        swarmPendingWakeup: snapshot.pendingWakeupAgentIds.has(id), swarmWaitingOn: task.waitingOn,
      });
      const index = rows.get(id);
      if (index === undefined) views.push(row);
      else views[index] = row;
    }
  }
  const compareSwarm = shouldOverrideMemberProviderForSwarm(swarmMode);
  // A later notification can revoke a different parent's catalog during recovery.
  // Only authorize scoped Swarm when every directory used by this response is current.
  const catalogFresh = [...catalogs.values()].every(read => read.fresh);
  function resolvePlan(config: typeof effective, provider: string | null, { providers }: ProviderCatalogReadResult) {
    const options = { catalogFresh };
    const { resolved } = resolvePresetMembers(config.preset, providers, provider, swarmMode, options);
    const baseResolved = compareSwarm
      ? resolvePresetMembers(config.preset, providers, provider, null, options).resolved
      : undefined;
    return { resolved, baseResolved, presetId: config.presetId, providers };
  }
  const targetPlan = resolvePlan(effective, target?.provider ?? null, targetCatalog);
  const plansByCommander = new Map(parents.map(({ commander, effective }) =>
    [commander.id, resolvePlan(effective, commander.provider, catalogs.get(commander.cwd)!)] as const));
  if (enabled && active) plansByCommander.set(active.id, targetPlan);
  const dispatchable = swarmMode.active ? targetPlan.resolved.filter(isSwarmMemberDispatchable) : targetPlan.resolved;
  const totalCap = resolveSwarmTotalConcurrencyCap(swarmMode, dispatchable);
  const capacityKnown = Boolean(active && childLists.some(({ id, children }) => id === active.id && children !== null));
  const activePoolChildren = capacityKnown && active ? views.flatMap(({ view }) =>
    view.parentAgentId === active.id && isCommanderSwarmPoolChild(view) ? [view] : []) : [];
  const capacity = capacityKnown || authoritative ? createRoleCapacityLookup(activePoolChildren, totalCap, authoritative) : undefined;
  const swarmCapacity = authoritative ? projectSwarmCapacity(authoritative)
    : active ? computeSwarmCapacitySummary(activePoolChildren, totalCap, capacityKnown) : undefined;
  return {
    workspaceId,
    dashboardVersion: SWARM_DASHBOARD_PROJECTION_VERSION,
    poolProjectionVersion: SWARM_POOL_PROJECTION_VERSION,
    cwd: directory,
    homeDir,
    catalogFresh,
    catalogVersion: catalogFresh ? targetCatalog.version : null,
    effectiveEnabled: enabled,
    decisionSource: effective.source,
    excludedByDirectory: effective.excludedByDirectory,
    activePresetId: presetId,
    activePreset: preset,
    ...(!agentId ? { activeCommanderId: inferred?.id ?? null } : {}),
    ...(sessionTitleManagement ? { sessionTitleManagement } : {}),
    sessionMemberOverrides: effective.sessionMemberOverrides,
    swarmMode: toSwarmModeSummary(swarmMode),
    swarmDispatchStyle: swarmMode.dispatchStyle,
    swarmEnforceDispatch: swarmMode.configured.enforceSwarmDispatch !== false,
    ...(swarmBoard ? { swarmBoard } : {}),
    ...(swarmCapacity ? { swarmCapacity } : {}),
    liveRefresh: {
      totalCap,
      undispatchableMemberIds: targetPlan.resolved.filter(item => !dispatchable.includes(item)).map(({ configured }) => configured.id),
    },
    resolvedMembers: targetPlan.resolved.map((item) => {
      const overridden = Object.hasOwn(effective.sessionMemberOverrides, item.member.roleId.toLowerCase());
      const summary = summarizeResolvedMember(item, overridden, swarmMode);
      const undispatchable = swarmMode.active && !isSwarmMemberDispatchable(item);
      const limits = undispatchable ? { ...summary, maxConcurrency: 0 } : summary;
      return { ...summary, ...capacity?.(limits), ...(undispatchable ? { availableSlots: 0 } : {}) };
    }),
    agents: views.map(({ item, view }) => {
      if (swarmBoard && !safeSessionTitle(view.title)) view.title = null;
      const summary = queues?.get(item.id);
      if (summary !== undefined) view.messageQueue = summary;
      const parentId = view.parentAgentId;
      const parentPlan = parentId ? plansByCommander.get(parentId) : undefined;
      if (!parentId || !parentPlan) return view;
      const { resolved, baseResolved, presetId, providers } = parentPlan;
      const plan = planWorkspaceAgentSync(item, view, parentId, resolved, presetId, providers, paseo);
      if (!plan) return view;
      const { syncStatus, syncReason, targetProviderModel } = plan;
      if (baseResolved && (syncStatus === "update-in-place" || syncStatus === "replace-provider")) {
        const basePlan = planWorkspaceAgentSync(item, view, parentId, baseResolved, presetId, providers, paseo);
        if (basePlan) {
          view.swarmSyncAffected = basePlan.syncStatus !== syncStatus || basePlan.syncReason !== syncReason ||
            basePlan.targetProviderModel !== targetProviderModel;
        }
      }
      return { ...view, syncStatus, syncReason, targetProviderModel };
    }),
  };
}

// The message counts change without any notice from the host, so the panel asks for them
// every few seconds. This leaves out the workspace, the catalogs and the board.
export async function handleMemberQueues(
  { workspaceId, commanderId }: MemberQueuesInput, paseo: PaseoApi, homeDir: string, getSettings: QueueSettings,
  swarmRuntime?: SwarmRuntimeService,
): Promise<MemberQueuesOutput> {
  const commander = await readAgentBounded(paseo, commanderId);
  if (!commander) throw new Error("暂时读不到指挥会话。");
  if (commander.workspaceId !== workspaceId || !isActiveCommander(commander)) return { ok: false, members: [] };
  const members = await listCommanderActiveChildren(paseo, commanderId);
  const queues = await readLiveAgentMessageQueues(paseo, members, commander, homeDir, getSettings);
  const serverId = swarmRuntime?.isReady() ? swarmServerId(paseo, commanderId) : null;
  const pendingWakeups = serverId ? swarmRuntime?.getPendingWakeupAgentIds(serverId, commanderId) : undefined;
  return {
    ok: true,
    members: members.map(({ id, updatedAt }) => ({ agentId: id, updatedAt, messageQueue: queues.get(id) })),
    ...(pendingWakeups && { pendingWakeupAgentIds: [...pendingWakeups] }),
  };
}

export async function handleSessionTeamState(
  input: SessionTeamStateInput, paseo: PaseoApi, settings: TeamSettingsValues, homeDir: string, runtime?: SessionRuntime,
): Promise<SessionTeamStateOutput> {
  const { agentId } = input;
  const current = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!current || current.id !== agentId || current.archivedAt) throw new Error("当前会话不可用。");
  const address = resolveSessionIdentity(current);
  const { kind, parentServerId, ...identity } = address;
  if (parentServerId && identity.parentAgentId && !hasLocalParent(paseo, address, identity.parentAgentId)) {
    identity.parentAgentId = null;
    identity.protectedFromParentArchive = true;
  }
  const workspaceId = current.workspaceId ?? input.workspaceId ?? null;
  const cwd = current.cwd || input.cwd || null;
  const scope = { ...current, workspaceId, cwd, settings, homeDir };
  const effective = resolveEffectiveTeamConfig(scope);
  const auto = identity.isCommander ? resolveEffectiveTeamConfig({
    ...scope,
    metadata: { ...current.metadata, [METADATA_KEYS.teamEnabled]: null, [METADATA_KEYS.presetId]: null },
  }) : null;
  const parent = identity.parentAgentId ? await readAgentBounded(paseo, identity.parentAgentId) : null;
  const parentEffective = parent && !parent.archivedAt && resolveSessionIdentity(parent).isCommander
    ? resolveEffectiveTeamConfig({ ...parent, settings, homeDir }) : null;
  const activePreset = kind === "team-member" && identity.roleId
    ? resolveMemberTemplate(settings, identity.roleId, { ...current, workspaceId, cwd }, homeDir, parentEffective)?.preset ?? effective.preset
    : effective.preset;
  const config = runtime?.configGeneration.get(agentId);
  const enabled = current.metadata?.[METADATA_KEYS.teamEnabled];
  const preset = current.metadata?.[METADATA_KEYS.presetId];
  return {
    agentId, sessionKind: kind, ...identity, parentTitle: parent?.title?.slice(0, MAX_SESSION_TITLE_CHARS) ?? null,
    globalEnabled: settings.enabled, effectiveEnabled: effective.enabled, decisionSource: effective.source,
    excludedByDirectory: effective.excludedByDirectory, activePresetId: activePreset.id, activePresetName: activePreset.name,
    autoModePreview: auto && {
      effectiveEnabled: auto.enabled, decisionSource: auto.source, excludedByDirectory: auto.excludedByDirectory,
      presetId: auto.presetId, presetName: auto.preset.name,
    },
    explicitTeamEnabled: typeof enabled === "boolean" ? enabled : null,
    explicitPresetId: typeof preset === "string" ? preset.trim() || null : null,
    hasPendingHistoricalConfirmation: kind === "unmanaged-child" && identity.protectedFromParentArchive,
    pendingReload: !!config && config.openedGeneration < config.generation,
    capabilities: runtime?.opened.get(agentId)?.capabilities ?? null, status: current.status, workspaceId, cwd,
  };
}

function modeFailure(reason: string, error: string, reloadRequired = false): SetSessionTeamModeOutput {
  return { ok: false, reason, error, reloaded: false, reloadRequired };
}

const isReloadableAgentStatus = (status: string) => status === "idle" || status === "closed";

export async function handleSetSessionTeamMode(
  input: SetSessionTeamModeInput, paseo: PaseoApi, getSettings: () => TeamSettingsValues, homeDir: string,
  runtime?: SessionRuntime, ready: () => boolean = () => true,
): Promise<SetSessionTeamModeOutput> {
  const parsed = setSessionTeamModeRpc.input.safeParse(input);
  if (!parsed.success) return modeFailure("invalid-input", "团队模式参数无效。");
  const { action, agentId, presetId } = parsed.data;
  return queueCommanderWrite(agentId, async (): Promise<SetSessionTeamModeOutput> => {
    const handle = paseo.agents.ref(agentId);
    const current = (await handle.refresh())?.agent;
    if (!current || current.id !== agentId || isArchivedSession(current)) return modeFailure("not-found", "当前会话不可用。");
    if (current.background) return modeFailure("background", "后台会话不能切换或重载团队模式。");
    if (action === "reload_if_idle") {
      if (!isReloadableAgentStatus(current.status)) return modeFailure("agent-busy", "会话当前正在运行，请等待空闲后再重载。", true);
      try {
        await reloadGeneration(handle, current, runtime);
      } catch {
        return modeFailure("reload-failed", "重载会话失败，请稍后重试。", true);
      }
      return { ok: true, reason: null, error: null, reloaded: true, reloadRequired: false };
    }
    if (!ready()) return modeFailure("settings-not-ready", "团队设置尚未就绪。");
    const identity = resolveSessionIdentity(current);
    if (!identity.isCommander && identity.kind !== "unmanaged-child") {
      return modeFailure(identity.kind, "后台会话、团队成员和身份冲突会话不能切换团队模式。");
    }
    const promote = action === "enable_nested_commander";
    const demote = action === "disable_nested_commander";
    if (identity.kind === "unmanaged-child" && !promote) {
      return modeFailure("unmanaged-child", "请先确认启用下级指挥。");
    }
    if ((promote && identity.kind !== "unmanaged-child") || (demote && !identity.isNestedCommander)) {
      return modeFailure("invalid-action", "当前指挥身份不支持该操作。");
    }
    if (demote && identity.commanderSource === "label") {
      return modeFailure("label-managed", "指挥身份由标签指定，无法移除，请改用“关闭”。");
    }
    const settings = getSettings();
    const select = action === "preset" || promote;
    if ((action === "preset" && !presetId) || (select && presetId && !settings.presets.some(p => p.id === presetId))) {
      return modeFailure("invalid-preset", "请选择有效的团队模板。");
    }
    const patch = {
      ...(promote || demote ? { [METADATA_KEYS.kind]: promote ? SESSION_KIND_COMMANDER : null } : {}),
      [METADATA_KEYS.teamEnabled]: select ? true : action === "off" ? false : null,
      [METADATA_KEYS.presetId]: select ? presetId ?? resolveEffectiveTeamConfig({ ...current, settings, homeDir }).presetId : null,
    };
    runtime?.cancelAutoArchive?.(agentId);
    try {
      await handle.setMetadata(patch);
    } catch {
      return modeFailure("write-failed", "无法保存团队模式。");
    }
    runtime?.cancelAutoArchive?.(agentId);
    markConfiguration(runtime, agentId, sessionModeKey({ ...current.metadata, ...patch }));
    const opened = runtime?.opened.get(agentId);
    const expected = resolveSessionIdentity({ ...current, metadata: { ...current.metadata, ...patch } });
    if (opened) opened.identity = expected;
    let reloaded = false;
    try {
      const latest = (await handle.refresh())?.agent;
      if (latest?.id === agentId && !isArchivedSession(latest) && isReloadableAgentStatus(latest.status)) {
        const live = resolveSessionIdentity(latest);
        if (live.kind === expected.kind && live.parentAgentId === expected.parentAgentId) {
          await reloadGeneration(handle, latest, runtime);
          reloaded = true;
        }
      }
    } catch {
      // A persisted change survives a failed refresh/reload. The next open applies it.
    }
    return { ok: true, reason: null, error: null, reloaded, reloadRequired: !reloaded };
  }).catch(() => modeFailure("read-failed", "无法读取当前会话。"));
}

export async function handleSetSessionTitleManagement(
  input: SetSessionTitleManagementInput,
  paseo: PaseoApi,
  getStatus: () => string,
  sessionTitleWriter: SessionTitleWriter,
  getSettings?: () => TeamSettingsValues,
  homeDir?: string,
  runtime?: SessionRuntime,
): Promise<SetSessionTitleManagementOutput> {
  let state = resolveSessionTitleManagementState(null, null, "");
  let capabilityAvailable = false;
  const fail = (error: string): SetSessionTitleManagementOutput => ({
    ...state, ok: false, capabilityAvailable, reloaded: false, reloadRequired: false, error,
  });
  const parsed = setSessionTitleManagementRpc.input.safeParse(input);
  if (!parsed.success) return fail("会话标题授权参数无效。");
  const { agentId, enabled } = parsed.data;
  return queueCommanderWrite(agentId, async () => {
    if (getStatus() !== "ready") return fail("团队设置尚未就绪。");
    const handle = paseo.agents.ref(agentId);
    const current = (await handle.refresh())?.agent;
    if (!current || current.id !== agentId || !isUnarchivedCommander(current)) return fail("当前团队指挥会话不可用。");
    const allowByDefault = getSettings?.().allowCommanderSessionRename === true;
    state = resolveSessionTitleManagementState(current.title, current.metadata, agentId, { allowByDefault });
    const teamEnabled = (target: HostAgent) => getSettings !== undefined && homeDir !== undefined &&
      isSessionTitleTeamEnabled(target, getSettings(), homeDir);
    const teamDisabled = () => fail("当前工作区或会话未启用团队模式。");
    if (enabled) {
      if (!teamEnabled(current)) return teamDisabled();
      const capability = await probeSessionTitleCapability(sessionTitleWriter, () => handle.address?.serverId);
      if (!capability.available) return fail(sessionTitleFailureMessage(capability.reason));
      // A cold CLI probe may outlive the caller's identity or its team authorization.
      const live = (await handle.refresh())?.agent;
      if (live?.id !== agentId || !isUnarchivedCommander(live) ||
          resolveSessionIdentity(live).parentAgentId !== resolveSessionIdentity(current).parentAgentId ||
          live.title !== current.title) return fail("当前指挥身份或标题已变化，请刷新后重试。");
      if (!teamEnabled(live)) return teamDisabled();
    }
    if (getStatus() !== "ready") return fail("团队设置尚未就绪。");
    capabilityAvailable = enabled;
    const patch = enabled
      ? managedSessionTitlePatch(agentId, state.currentTitle, { origin: allowByDefault ? "global" : "session" })
      : allowByDefault
        ? managedSessionTitlePatch(agentId, null, { disabled: true })
        : { [METADATA_KEYS.managedTitle]: null };
    if (!patch) return fail("当前会话标识或标题过长，无法保存管理基准。");
    try {
      await handle.setMetadata(patch);
    } catch {
      return fail("无法保存会话标题授权。");
    }
    markConfiguration(runtime, agentId, sessionModeKey(current.metadata));
    let reloaded = false;
    let currentTitle = current.title;
    if (isReloadableAgentStatus(current.status)) {
      try {
        // A turn may have started during the probe or metadata write. Reload interrupts running turns.
        const latest = (await handle.refresh())?.agent;
        if (latest?.id === agentId) currentTitle = latest.title;
        if (latest?.id === agentId && isReloadableAgentStatus(latest.status) && isUnarchivedCommander(latest)) {
          await reloadGeneration(handle, latest, runtime);
          reloaded = true;
        }
      } catch {
        // The authorization is already persisted. The next session open will pick it up.
      }
    }
    return {
      ...resolveSessionTitleManagementState(currentTitle, patch, agentId, { allowByDefault }),
      ok: true, capabilityAvailable, reloaded, reloadRequired: !reloaded, error: null,
    };
  }).catch(() => fail("无法读取当前团队指挥会话。"));
}

export function handlePreviewCommanderPrompt(
  { preset: draft, presetId, cwd, workspaceId, roleId, swarmRoleKind, desktopQA: preview,
    enableFreefallMcp: previewFreefall, swarmMode: previewSwarm }: PreviewCommanderPromptInput,
  settings: TeamSettingsValues,
  homeDir: string,
  catalog: CatalogSnapshotInput = [],
  hostPlatform: HostPlatform = detectHostPlatform(),
): PreviewCommanderPromptOutput {
  const preset = draft ?? resolveEffectiveTeamConfig({
    settings, cwd, workspaceId, homeDir, metadata: { [METADATA_KEYS.presetId]: presetId },
  }).preset;
  const patched = applyDesktopQaPatch(settings, {
    ...preview, enabled: preview?.enabled ?? previewFreefall,
  });
  const desktopQA = resolveDesktopQaSettings(patched);
  const swarmMode = resolveSwarmModeState(previewSwarm ?? settings.swarmMode);
  const enableFreefallMcp = desktopQA.enabled;
  const { providers, fresh, version } = asCatalogRead(catalog);
  const { resolved } = resolvePresetMembers(preset, providers, undefined, swarmMode, { catalogFresh: fresh });
  const role = roleId?.trim().toLowerCase();
  const member = role && (
    resolved.find((item) => item.member.roleId.toLowerCase() === role)?.member
    ?? preset.members.find((item) => item.roleId.toLowerCase() === role)
  );
  const swarmContext: SwarmPromptContext | undefined = swarmRoleKind && swarmRoleKind !== "commander" ? {
    active: swarmMode.active, roleKind: swarmRoleKind, maxDepth: swarmMode.maxDepth, taskId: "preview-task",
    dispatchStyle: swarmMode.dispatchStyle,
    allowLeadSpawn: swarmMode.active && swarmRoleKind === "lead" && swarmMode.maxDepth === 2,
  } : undefined;
  return {
    presetId: preset.id,
    catalogFresh: fresh,
    catalogVersion: version,
    swarmMode: toSwarmModeSummary(swarmMode),
    swarmDispatchStyle: swarmMode.dispatchStyle,
    swarmEnforceDispatch: swarmMode.configured.enforceSwarmDispatch !== false,
    commanderPrompt: buildCommanderPrompt({
      preset, cwd, workspaceId, resolvedMembers: resolved, desktopQA, enableFreefallMcp, hostPlatform, swarmMode,
      swarmCapacityKnown: fresh,
    }),
    rolePrompt: member ? buildSubagentRolePrompt({ preset, member, cwd, desktopQA, enableFreefallMcp, hostPlatform, swarmContext }) : null,
    resolvedMembers: resolved.map((item) => summarizeResolvedMember(item, false, swarmMode)),
  };
}

type RosterSettingsCache = Pick<ReturnType<typeof createSettingsCache>, "waitReady" | "getSettings"> &
  Partial<Pick<ReturnType<typeof createSettingsCache>, "isReady" | "getStatus">>;

function liveQueueSettings(cache: RosterSettingsCache): QueueSettings {
  return () => cache.isReady?.() && cache.getStatus?.() === "ready" ? cache.getSettings() : undefined;
}

export async function handleRosterCallDetail(
  { agentId, callId, timestamp }: RosterCallDetailInput,
  paseo: PaseoApi,
  settings: RosterSettingsCache,
  homeDir: string,
  catalogCache?: Pick<ProviderCatalogCache, "bind"> & CatalogCache,
  rosterHistory?: Pick<RosterHistory, "findMatch">,
  getProtectedAgentIds?: () => ReadonlySet<string>,
  swarmRuntime?: SwarmRuntimeService,
): Promise<RosterCallDetailOutput> {
  const missing = { found: false, source: null, recordedAt: null, snapshot: null } as const;
  try {
    const match = rosterHistory?.findMatch(agentId, { callId, timestamp });
    if (match) return { found: true, source: "recorded", ...match, snapshot: RosterSnapshotSchema.parse(match.snapshot), error: null };

    await settings.waitReady();
    const snapshot = await resolveAgentLiveRosterSnapshot(
      paseo, agentId, settings.getSettings, homeDir, catalogCache ? (cwd) => {
        catalogCache.bind(paseo);
        return readToolCatalog(catalogCache, paseo, cwd);
      } : [], undefined, getProtectedAgentIds, liveQueueSettings(settings), catalogCache, swarmRuntime,
    );
    if (!snapshot) return { ...missing, error: `Agent ${agentId} was not found.` };
    return { found: true, source: "live-fallback", recordedAt: new Date().toISOString(), snapshot, error: null };
  } catch {
    return { ...missing, error: "Unable to load the roster." };
  }
}

type DirectoryAgent = { id: string; parentAgentId?: string | null };
type DirectoryRow = BadgeDirectoryPage["entries"][number]["agent"];
type DirectoryListener = {
  send(event: SwarmDirectoryUpdatesEvent): void;
  stop(): void;
};

// Tap the owned subscription before badge aggregation drops unmanaged rows
// and equal-count changes. Keep only bounded parent hints for routing deletes
// and worktree children. These hints never authorize a read or a subscription.
function directoryFeed(
  paseo: PaseoApi, serverId: string, notify: (ids?: ReadonlySet<string>, changedId?: string) => void,
  runtime?: SwarmRuntimeService,
) {
  const parents = new Map<string, string>();
  function remember(row: DirectoryRow) {
    const identity = resolveSessionIdentity(row);
    parents.delete(row.id);
    if (identity.isCommander || !identity.parentAgentId || (identity.parentServerId && identity.parentServerId !== serverId) ||
        (row.parentServerId && row.parentServerId !== serverId)) return;
    if (parents.size >= 4000) parents.delete(parents.keys().next().value!);
    parents.set(row.id, identity.parentAgentId);
  }
  function changed(agent?: DirectoryAgent, row?: DirectoryRow, removed = false) {
    if (!agent) return notify();
    const ids = new Set([agent.id]);
    const previous = parents.get(agent.id);
    if (previous) ids.add(previous);
    if (row) remember(row);
    if (removed) parents.delete(agent.id);
    const parent = row ? parents.get(agent.id) : agent.parentAgentId ?? previous;
    if (parent) ids.add(parent);
    for (const id of [previous, parent]) {
      const root = id && parents.get(id);
      if (root) ids.add(root);
    }
    notify(ids, agent.id);
  }
  const list: WorkspaceBadgePorts["list"] = async query => {
    const page: BadgeDirectoryPage = await paseo.agents.list(query);
    if (query.signal?.aborted) return page;
    if (query.subscribe) {
      parents.clear();
      query.signal?.addEventListener("abort", () => parents.clear(), { once: true });
    }
    for (const { agent } of page.entries) remember(agent);
    const upstream = page.subscription;
    if (!upstream) return page;
    let subscriptionId = page.subscriptionId;
    let generation: string | undefined;
    let seq: number | undefined;
    return { ...page, subscription: {
      release: () => upstream.release(),
      subscribe(observer) {
        let attaching = true;
        const unsubscribe = upstream.subscribe({
          snapshot(next) {
            observer.snapshot(next);
            if (query.signal?.aborted || (attaching && next.subscriptionId === subscriptionId)) return;
            subscriptionId = next.subscriptionId;
            generation = undefined;
            seq = undefined;
            parents.clear();
            for (const { agent } of next.entries) remember(agent);
            notify();
          },
          update(message) {
            observer.update(message);
            if (query.signal?.aborted) return;
            const event = message as { type?: string; payload?: {
              subscriptionId?: string; kind?: string; agent?: DirectoryRow & { title?: string | null };
              agentId?: string; windowChanged?: boolean; complete?: boolean; generation?: string; seq?: number;
            } } | null;
            const payload = event?.payload;
            if (event?.type !== "agent_update" || !payload ||
                (subscriptionId && payload.subscriptionId && payload.subscriptionId !== subscriptionId)) return;
            // Mirror the hub's window checks before accepting a title or parent hint.
            let lost = payload.windowChanged || payload.complete === false;
            if (typeof payload.generation === "string" && payload.generation !== generation) {
              if (generation !== undefined) lost = true;
              generation = payload.generation;
              seq = undefined;
            }
            if (typeof payload.seq === "number") {
              if (seq !== undefined && payload.seq <= seq) {
                if (lost) notify();
                return;
              }
              if (seq !== undefined && payload.seq !== seq + 1) lost = true;
              seq = payload.seq;
            }
            if (lost) return notify();
            if (payload.kind === "remove" && payload.agentId) return changed({ id: payload.agentId }, undefined, true);
            const row = payload.agent;
            if (payload.kind !== "upsert" || !row?.id || !row.status) return notify();
            if ("title" in row) runtime?.rememberAgentTitle(paseo, serverId, row.id, row.title);
            changed(row, row);
          },
          error(error) {
            if (query.signal?.aborted) return;
            observer.error(error);
            notify();
          },
        });
        attaching = false;
        return unsubscribe;
      },
    } };
  };
  return { list, changed };
}

function directoryScope(
  input: SwarmDirectoryUpdatesInput, verify: (signal: AbortSignal) => Promise<boolean | null>,
  windowState: () => { active: boolean; expiresAt: number | null }, release: () => void,
) {
  const listeners = new Set<DirectoryListener>();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let retryWindowActive: boolean | undefined;
  let revision = 0;
  let checking = false;
  let recheck = false;
  let dirtyPending = false;
  function stop() {
    if (controller.signal.aborted) return;
    controller.abort();
    clearTimeout(timer);
    clearTimeout(retry);
    clearTimeout(expiry);
    for (const listener of listeners) listener.stop();
    release();
  }
  function event(reason: SwarmDirectoryUpdatesEvent["reason"]): SwarmDirectoryUpdatesEvent {
    return { workspaceId: input.workspaceId, rootCommanderId: input.rootCommanderId, reason, revision, changedAt: Date.now() };
  }
  function publish(reason: "revoked" | "dirty") {
    revision++;
    const update = event(reason);
    for (const listener of listeners) listener.send(update);
    if (reason === "revoked") stop();
  }
  function scheduleExpiry() {
    clearTimeout(expiry);
    const { active, expiresAt: end } = windowState();
    if (!active || end === null || controller.signal.aborted) return;
    expiry = setTimeout(() => {
      if (Date.now() < end) scheduleExpiry();
      else void check();
    }, Math.min(2_147_483_647, Math.max(0, end - Date.now())));
    expiry.unref?.();
  }
  async function check() {
    if (controller.signal.aborted) return;
    clearTimeout(retry);
    retry = undefined;
    if (checking) {
      recheck = true;
      return;
    }
    checking = true;
    do {
      recheck = false;
      const { active } = windowState();
      // Expiry starts a fresh authorization budget even during a dirty retry.
      if (active !== retryWindowActive) {
        if (retryWindowActive !== undefined) scheduleExpiry();
        retryWindowActive = active;
        attempt = 0;
      }
      const permitted = await verify(controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      if (active !== windowState().active) {
        recheck = true;
        continue;
      }
      if (permitted === false) return publish("revoked");
      if (permitted === null) {
        const delay = SWARM_SYNC_RETRY_MS[attempt];
        if (delay === undefined && !active) return publish("revoked");
        if (delay !== undefined) attempt++;
        if (!recheck && (delay !== undefined || dirtyPending)) {
          retry = setTimeout(() => void check(), delay ?? SWARM_SYNC_RETRY_MS.at(-1)!);
          retry.unref?.();
        }
        continue;
      }
      attempt = 0;
      if (dirtyPending && !recheck) {
        dirtyPending = false;
        publish("dirty");
      }
    } while (recheck);
    checking = false;
  }
  return {
    check,
    invalidate(immediate: boolean) {
      timer ??= setTimeout(() => {
        timer = undefined;
        dirtyPending = true;
        if (!retry) void check();
      }, 350);
      // Only dirty signals wait for the merge window. Recheck permissions now.
      if (immediate) {
        scheduleExpiry();
        void check();
      }
    },
    listen(signal: AbortSignal, push: (event: SwarmDirectoryUpdatesEvent) => Promise<void>) {
      let pushing = false;
      let pending: SwarmDirectoryUpdatesEvent | undefined;
      const listener: DirectoryListener = {
        stop() {
          signal.removeEventListener("abort", listener.stop);
          pending = undefined;
          if (listeners.delete(listener) && !listeners.size) stop();
        },
        async send(update) {
          if (pushing && update.reason !== "revoked") {
            pending = update;
            return;
          }
          pushing = true;
          try {
            await push(update);
          } catch {
            listener.stop();
          } finally {
            pushing = false;
            const next = pending;
            pending = undefined;
            if (next && listeners.has(listener)) listener.send(next);
          }
        },
      };
      listeners.add(listener);
      if (listeners.size === 1) scheduleExpiry();
      signal.addEventListener("abort", listener.stop, { once: true });
      listener.send(event("sync"));
      return listener.stop;
    },
    stop,
  };
}

// The 0.22 SDK types predate the host-owned service API and RPC caller metadata.
interface PoolRpcContext {
  paseo: PaseoApi;
  account?: { id: string; service: boolean; permissions: readonly string[] };
  origin?: { agentId?: string; scheduleId?: string };
}

export function registerTeamRpcs(
  server: Pick<PluginServerContext, "handle"> & { paseo?: PaseoApi },
  cache: Pick<ReturnType<typeof createSettingsCache>, "waitReady" | "getSettings" | "isReady"> &
    Partial<Pick<ReturnType<typeof createSettingsCache>, "getStatus">>,
  homeDir: string,
  catalogCache?: ProviderCatalogCache,
  rosterHistory?: RosterHistory,
  getProtectedAgentIds?: () => ReadonlySet<string>,
  getDesktopCoordinator?: () => Pick<DesktopQaCoordinator, "getManagementStatus" | "refreshDiagnostics" | "recheckModelHealth"> | undefined,
  sessionTitleWriter: SessionTitleWriter = createPaseoCliSessionTitleWriter({ homeDir }),
  runtime: SessionRuntime = { opened: new Map(), configGeneration: new Map() },
  swarmRuntime?: SwarmRuntimeService,
) {
  // On pre-scoping hosts the handler itself provides the shared API. Once the
  // service API exists, recovery and persistent watches must always use it.
  const serviceHost = server.paseo;
  const observePaseo = (paseo: PaseoApi) => swarmRuntime?.observePaseo(serviceHost ?? paseo);
  const hubs = new Map<string, WorkspaceBadgeHub>();
  const feeds = new Map<string, ReturnType<typeof directoryFeed>>();
  const directoryScopes = new Map<string, ReturnType<typeof directoryScope> & SwarmDirectoryUpdatesInput & { serverId: string }>();
  const directoryLifetime = new AbortController();
  const files = new Map<string, ProjectTeamFiles>();
  const planning = new Map<string, TeamPlanningSession>();
  const statusSubscriptions = new Set<() => void>();
  let disposed = false;
  const ready = () => !disposed && cache.isReady() && (!cache.getStatus || cache.getStatus() === "ready");
  async function localHost(paseo: PaseoApi, signal?: AbortSignal) {
    if (signal) await readCatalogHost(() => cache.waitReady(), signal);
    else await cache.waitReady();
    if (!ready()) return null;
    const hosts = await readCatalogWithinBudget(() => paseo.hosts.list(), 2000, signal ?? swarmRuntime?.signal);
    return ready() && hosts?.self.serverId || null;
  }

  async function badgeHub(paseo: PaseoApi, verifiedHost?: string) {
    const serverId = verifiedHost ?? await localHost(paseo);
    if (!serverId) throw new Error("无法确认工作区徽标范围。");
    let hub = hubs.get(serverId);
    if (!hub) {
      const feed = directoryFeed(serviceHost ?? paseo, serverId, (ids, changedId) => {
        for (const scope of directoryScopes.values()) {
          if (scope.serverId !== serverId || (ids && !ids.has(scope.rootCommanderId))) continue;
          scope.invalidate(!ids || changedId === scope.rootCommanderId);
        }
      }, swarmRuntime);
      feeds.set(serverId, feed);
      hub = new WorkspaceBadgeHub({
        list: feed.list,
        serverId, isEnabled: (_id, root) => ready() &&
          resolveEffectiveTeamConfig({ ...root, homeDir, settings: cache.getSettings() }).enabled,
        loadRuns: swarmRuntime && ((roots, signal) => swarmRuntime.loadBadgeRuns(serverId, roots, signal)),
        readRuns: () => swarmRuntime?.badgeRuns(serverId) ?? [],
        subscribeChanges: listener => swarmRuntime?.subscribeUpdates({ serverId }, event => {
          listener("runs");
          if (event.status !== "completed") return;
          for (const scope of directoryScopes.values()) {
            if (scope.serverId === serverId && scope.rootCommanderId === event.rootCommanderId) void scope.check();
          }
        }) ?? (() => {}),
      });
      hubs.set(serverId, hub);
    }
    return hub;
  }
  function invalidate(change: BadgeChange, agent?: DirectoryAgent, paseo?: PaseoApi) {
    if (disposed) return;
    if (change === "settings") planning.clear();
    if (!hubs.size) return;
    const serverId = agent && paseo ? swarmServerId(paseo, agent.id) : undefined;
    for (const [id, hub] of hubs) {
      if (serverId !== undefined && id !== serverId) continue;
      hub.invalidate(change);
      if (change !== "runs") feeds.get(id)?.changed(agent);
    }
  }

  async function projectFiles(paseo: PaseoApi, workspaceId: string) {
    const serverId = await localHost(paseo);
    if (!serverId) return null;
    const key = JSON.stringify([serverId, workspaceId]);
    const existing = files.get(key);
    if (existing) return existing;
    const service = new ProjectTeamFiles({
      serverId,
      refreshWorkspace: async id => {
        if (!ready() || workspaceId !== id) return null;
        const workspace = await paseo.workspaces.ref(id).refresh();
        return ready() ? workspace : null;
      },
      readPreset: id => ready() ? cache.getSettings().presets.find(preset => preset.id === id) ?? null : null,
      readModelAvailability: async cwd => {
        const catalog = await readCatalogWithinBudget(() => readCatalog(paseo, cwd, { timeoutMs: 2000 }),
          2000, swarmRuntime?.signal);
        if (!catalog?.fresh) return undefined;
        return catalog.providers.filter(entry => entry.enabled && entry.status === "ready")
          .flatMap(entry => entry.models.filter(item => item.isSelectable !== false).flatMap(item => {
            const aliases = selectableModelAliases(entry.models, item);
            return [item.id, ...aliases].map(model => ({ provider: entry.provider, model }));
          }));
      },
    });
    if (files.size >= 64) files.delete(files.keys().next().value!);
    files.set(key, service);
    return service;
  }

  async function planningScope(paseo: PaseoApi, input: { workspaceId: string; agentId: string; requestId: string }) {
    const serverId = await localHost(paseo);
    if (!serverId || serverId !== swarmServerId(paseo, input.agentId)) return null;
    const readSession = async () => {
      const agent = await readAgentBounded(paseo, input.agentId, swarmRuntime?.signal);
      if (!agent || agent.workspaceId !== input.workspaceId || agent.background || agent.archivedAt ||
          ("archived" in agent && agent.archived === true) || !["initializing", "idle", "running"].includes(agent.status)) return null;
      return { cwd: agent.cwd ?? undefined };
    };
    const initial = await readSession();
    if (!initial) return null;
    const catalog = await readCatalog(paseo, initial.cwd, { timeoutMs: 2000 }).catch(() => null);
    const current = await readSession();
    if (!current || current.cwd !== initial.cwd || !ready() || serverId !== swarmServerId(paseo, input.agentId)) return null;
    return {
      key: JSON.stringify([serverId, input.workspaceId, input.agentId, input.requestId]),
      catalog: { providers: catalog?.providers ?? [], catalogFresh: catalog?.fresh, catalogVersion: catalog?.version },
    };
  }
  const desktop = () => {
    const settings = cache.getSettings();
    if (cache.isReady() && settings.enabled && resolveDesktopQaSettings(settings).enabled)
      return getDesktopCoordinator?.();
  };
  server.handle(getDesktopQaStatusRpc, async ({ workspaceId, detailVersion }, context) => {
    observePaseo(context?.paseo);
    return desktop()?.getManagementStatus(workspaceId, detailVersion) ?? { enabled: false as const };
  });
  server.handle(refreshDesktopQaRpc, async (input, context): Promise<RefreshDesktopQaOutput> => {
    observePaseo(context?.paseo);
    const { scope } = input;
    try {
      const lock = desktop();
      if (!lock) return { ok: false, enabled: false, scope, refreshedAt: Date.now(), recheckState: "not_requested",
        message: "disabled", error: "disabled" };
      return RefreshDesktopQaOutputSchema.parse(await (scope === "diagnostics"
        ? lock.refreshDiagnostics(input) : lock.recheckModelHealth(input)));
    } catch {
      return { ok: false, enabled: true, scope, refreshedAt: Date.now(),
        recheckState: scope === "diagnostics" ? "not_requested" : "unavailable",
        message: "refresh_failed", error: "refresh_failed" };
    }
  });
  server.handle(getProviderCatalogRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    if (!catalogCache) return handleProviderCatalog(input, paseo, homeDir);
    const snapshot = await catalogCache.refreshDetailed(paseo, { cwd: input.cwd, forceRefresh: input.refresh });
    return {
      homeDir, fetchedAt: snapshot.fetchedAt, providers: snapshot.providers,
      catalogFresh: snapshot.fresh, catalogVersion: snapshot.fresh ? snapshot.version : null,
    };
  });
  server.handle(getProviderControlsRpc, (input, { paseo }) => {
    observePaseo(paseo);
    catalogCache?.bind(paseo);
    return handleProviderControls(input, paseo, homeDir);
  });
  server.handle(getSessionTeamStateRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await cache.waitReady();
    return handleSessionTeamState(input, paseo, cache.getSettings(), homeDir, runtime);
  });
  server.handle(setSessionTeamModeRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await cache.waitReady();
    const result = await handleSetSessionTeamMode(input, paseo, cache.getSettings, homeDir, runtime,
      () => cache.getStatus ? cache.getStatus() === "ready" : cache.isReady());
    if (result.ok) invalidate("directory", { id: input.agentId }, paseo);
    return result;
  });
  async function readCatalog(paseo: PaseoApi, cwd?: string, options?: { timeoutMs?: number }): Promise<ProviderCatalogReadResult> {
    if (catalogCache) return catalogCache.ensureFreshDetailed(paseo, { cwd, ...options });
    const read = () => fetchProviderCatalogSnapshot(paseo, { cwd, homeDir });
    const snapshot = options?.timeoutMs === undefined
      ? await read().catch(() => undefined)
      : await readCatalogWithinBudget(read, options.timeoutMs);
    return { providers: snapshot?.providers ?? [], fresh: !!snapshot };
  }
  server.handle(getWorkspaceTeamStateRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await cache.waitReady();
    return handleWorkspaceTeamState(input, paseo, cache.getSettings, homeDir,
      (cwd, options) => readCatalog(serviceHost ?? paseo, cwd, options),
      cache.getStatus?.() === "ready" ? sessionTitleWriter : undefined, liveQueueSettings(cache), swarmRuntime, runtime.loadSwarmRun, serviceHost);
  });
  server.handle(getMemberQueuesRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await cache.waitReady();
    return handleMemberQueues(input, paseo, homeDir, liveQueueSettings(cache), swarmRuntime);
  });
  server.handle(getSwarmBoardDetailRpc, async ({ workspaceId, rootCommanderId, dashboardVersion, poolProjectionVersion }, { paseo }) => {
    observePaseo(paseo);
    const missing = { found: false, ok: false, board: null, error: "swarm-board-unavailable" } as const;
    try {
      await cache.waitReady();
      if (!swarmRuntime?.isReady()) return missing;
      const titleReadSeq = swarmRuntime.beginAgentTitleRead();
      const active = resolveSwarmModeState(cache.getSettings().swarmMode).active;
      let workspaceAgents: TitleDirectory | undefined;
      let closedFallback = false;
      if (!rootCommanderId || !active) {
        const scan = await scanWorkspaceCommanders(paseo, workspaceId, homeDir, rootCommanderId);
        const commander = scan.active ?? scan.closedFallback;
        if (scan.aborted || !commander) return missing;
        rootCommanderId = commander.id;
        closedFallback = !!scan.closedFallback;
        workspaceAgents = scan.visibleAgents;
      }
      const serverId = swarmServerId(paseo, rootCommanderId);
      if (!serverId) return missing;
      if (!active && !closedFallback && runtime.loadSwarmRun &&
          (await runtime.loadSwarmRun(paseo, rootCommanderId))?.board.status !== "draining") {
        return missing;
      }
      const snapshot = await swarmRuntime.getWorkspaceBoardSnapshot(serviceHost ?? paseo, rootCommanderId, {
        workspaceId, dashboardVersion, allowClosedRootRead: true, publicMessagesOnly: poolProjectionVersion === SWARM_POOL_PROJECTION_VERSION,
      });
      if (!snapshot || (snapshot.state ? snapshot.state.serverId : snapshot.serverId) !== serverId) return missing;
      const { summary: projected, dashboard } = snapshot.state
        ? projectSwarmBoardSnapshot(snapshot, poolProjectionVersion) : snapshot;
      const summary = projected && poolProjectionVersion !== SWARM_POOL_PROJECTION_VERSION
        ? { ...projected, recentMessages: legacySwarmMessages(projected.recentMessages) } : projected;
      if (dashboardVersion === 1 && !dashboard) return missing;
      const commitTitles = await swarmAgentTitles(paseo, swarmRuntime, serverId, rootCommanderId,
        summary ?? { tasks: [], recentMessages: [] }, snapshot.titleDirectory ?? snapshot.agentsById,
        workspaceId, titleReadSeq, !!snapshot.state?.board.poolProtocol, workspaceAgents, dashboard);
      if (!commitTitles || !ready() || !swarmRuntime.isReady() || serverId !== swarmServerId(paseo, rootCommanderId)) return missing;
      const titles = commitTitles();
      if (dashboardVersion === 1) {
        const authoritativeCapacity = snapshot.state ? snapshot.summary.authoritativeCapacity : snapshot.authoritativeCapacity;
        return { found: !!snapshot.state, ok: true, board: summary, dashboard, authoritativeCapacity, ...titles };
      }
      if (!summary) return missing;
      return { found: true, ok: true, board: { ...summary, ...titles } };
    } catch {
      return missing;
    }
  });
  server.handle(swarmUpdatesSubscription, async ({ workspaceId, rootCommanderId }, { paseo, push, signal }) => {
    observePaseo(paseo);
    if (!swarmRuntime || swarmRuntime.signal.aborted) throw new Error("蜂群订阅尚未就绪或已关闭。");
    if (!swarmRuntime.isReady()) await readCatalogHost(() => cache.waitReady(), signal, undefined, swarmRuntime.signal);
    if (!swarmRuntime.isReady() || signal.aborted) throw new Error("蜂群订阅尚未就绪或已关闭。");
    let resolvedServerId: string | null = null;
    let unsubscribe: (() => void) | null = null;
    let active = true;
    let receivedRoot = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const isActive = () => active && swarmRuntime.isReady() && !signal.aborted;
    const onUpdate = (event: SwarmUpdatesEvent) => {
      if (!isActive()) return;
      if (!receivedRoot && event.rootCommanderId !== null && (!rootCommanderId || event.rootCommanderId === rootCommanderId)) {
        receivedRoot = true;
        clearTimeout(retry);
      }
      return push(event);
    };
    const cleanup = () => {
      if (!active) return;
      active = false;
      clearTimeout(retry);
      signal.removeEventListener("abort", cleanup);
      swarmRuntime.signal.removeEventListener("abort", cleanup);
      unsubscribe?.();
    };
    signal.addEventListener("abort", cleanup, { once: true });
    swarmRuntime.signal.addEventListener("abort", cleanup, { once: true });
    const scheduleRetry = (attempt: number) => {
      const delay = SWARM_SYNC_RETRY_MS[attempt];
      if (delay === undefined || !isActive() || receivedRoot) return;
      retry = setTimeout(() => { void handshake(attempt + 1); }, delay);
    };
    // The host recreates this handler on transparent reconnect, even when the client receives no second ready.
    const handshake = async (attempt = 0) => {
      if (!isActive() || receivedRoot) return;
      let event: SwarmUpdatesEvent;
      try {
        if (!resolvedServerId) {
          if (rootCommanderId) {
            resolvedServerId = swarmServerId(paseo, rootCommanderId);
          } else {
            const hosts = await readCatalogHost(() => paseo.hosts.list(), signal, undefined, swarmRuntime.signal);
            resolvedServerId = hosts.self.serverId?.trim() || null;
          }
          if (!isActive()) return;
          if (!resolvedServerId) return scheduleRetry(attempt);
        }
        if (!unsubscribe) {
          unsubscribe = swarmRuntime.subscribeUpdates({ serverId: resolvedServerId, workspaceId, rootCommanderId }, onUpdate);
        }
        let id = rootCommanderId;
        if (!id) {
          const scan = await scanWorkspaceCommanders(paseo, workspaceId, homeDir, undefined, signal);
          if (scan.aborted || !isActive() || receivedRoot) return;
          if (scan.listFailed) return scheduleRetry(attempt);
          id = scan.active?.id ?? scan.closedFallback?.id;
        }
        if (id) {
          const sync = await swarmRuntime.subscriptionSync(paseo, resolvedServerId, workspaceId, id, signal);
          if (sync.kind === "retryable") return scheduleRetry(attempt);
          if (sync.kind === "none") return;
          event = sync.event;
        } else {
          event = {
            rootCommanderId: null, runId: null, generation: 0, revision: 0, status: null, reason: "sync",
            warningCount: 0, errorCount: 0, totalAvailableSlots: 0, totalReserved: 0, updatedAtMs: Date.now(),
            eventSeq: 0, evictedThroughSeq: 0,
          };
        }
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
        return scheduleRetry(attempt);
      }
      if (!isActive() || receivedRoot) return;
      try {
        await push(event);
      } catch {
        // The subscriber may have disconnected during delivery.
      }
    };
    void Promise.resolve().then(() => handshake());
    return cleanup;
  });
  server.handle(swarmDirectoryUpdatesSubscription, async (input, { paseo, push, signal }) => {
    observePaseo(paseo);
    const { workspaceId, rootCommanderId } = input;
    const unavailable = () => new Error("无法确认蜂群目录访问范围。");
    if (!swarmRuntime) throw unavailable();
    const sources = [signal, swarmRuntime.signal, directoryLifetime.signal];
    if (sources.some(source => source.aborted)) throw unavailable();
    const controller = new AbortController();
    const opening = controller.signal;
    const cancel = () => controller.abort();
    for (const source of sources) source.addEventListener("abort", cancel, { once: true });
    try {
      const serverId = await localHost(paseo, opening).catch(() => null);
      if (!serverId || !swarmRuntime.isReady() || opening.aborted) throw unavailable();
      const windowState = () => {
        const settings = cache.getSettings();
        const { active, expiresAt } = resolveSwarmModeState(settings.swarmMode);
        return { active: ready() && swarmRuntime.isReady() && settings.enabled && active, expiresAt };
      };
      const verify = async (abort: AbortSignal) => {
        if (abort.aborted || !ready() || !swarmRuntime.isReady()) return null;
        if (!cache.getSettings().enabled) return false;
        const host = swarmServerId(paseo, rootCommanderId);
        if (!host) return null;
        if (host !== serverId) return false;
        if (!windowState().active) {
          const agent = await readAgentBounded(paseo, rootCommanderId, abort);
          if (!agent) return null;
          const state = await boundedRead(async () => {
            if (agent.status !== "closed") return swarmRuntime.loadRun(serverId, rootCommanderId);
            const saved = await swarmRuntime.ensureRootProtectionLoaded(serverId, rootCommanderId);
            return saved.ok ? saved.state : null;
          }, abort, 1000);
          if (!state || state.corrupted || (state.board.status !== "active" && state.board.status !== "draining")) return false;
        }
        return swarmRuntime.verifyWorkspaceCommander(paseo, serverId, rootCommanderId, workspaceId, abort, true);
      };
      const openedInWindow = windowState().active;
      if (!await verify(opening).catch(() => false) || opening.aborted) throw unavailable();
      const hub = await badgeHub(paseo, serverId);
      // The expiry timer only starts after the handshake. Close that gap if
      // the initial Commander refresh crossed the window boundary.
      if (openedInWindow && !windowState().active && !await verify(opening).catch(() => false)) throw unavailable();
      if (!ready() || opening.aborted) throw unavailable();
      const key = JSON.stringify([serverId, workspaceId, rootCommanderId]);
      let scope = directoryScopes.get(key);
      if (!scope) {
        const unsubscribe = hub.subscribe(() => {});
        if (opening.aborted) {
          unsubscribe();
          throw unavailable();
        }
        const subscription = directoryScope(input, verify, windowState, () => {
          directoryScopes.delete(key);
          swarmRuntime.signal.removeEventListener("abort", subscription.stop);
          unsubscribe();
        });
        swarmRuntime.signal.addEventListener("abort", subscription.stop, { once: true });
        scope = { ...subscription, serverId, workspaceId, rootCommanderId };
        directoryScopes.set(key, scope);
      }
      return scope.listen(signal, push);
    } finally {
      for (const source of sources) source.removeEventListener("abort", cancel);
    }
  });
  const missingPage = {
    ok: false, runId: null, generation: 0, revision: 0, eventSeq: 0, evictedThroughSeq: 0, events: [],
    nextAfterSeq: 0, hasMore: false, needsResync: true, error: "swarm-board-unavailable",
  };
  const eventsRpc = {
    ...getSwarmEventsRpc,
    input: getSwarmEventsRpc.input.safeExtend({ poolProjectionVersion: SwarmPoolProjectionVersionSchema.optional() }),
  };
  server.handle(eventsRpc, async (input, { paseo }): Promise<SwarmEventsOutput> => {
    observePaseo(paseo);
    await cache.waitReady();
    const page = await swarmRuntime?.eventPage(paseo, input, swarmRuntime.signal).catch(() => null);
    return page ?? { ...missingPage, nextBeforeSeq: null };
  });
  server.handle(getSwarmRuntimeStatusRpc, async (_input, { paseo }) => {
    observePaseo(paseo);
    const serverId = await localHost(paseo).catch(() => null);
    return { autoDispatchStatus: serverId && swarmRuntime ? swarmRuntime.autoDispatchStatus(serverId) : null };
  });
  server.handle(swarmRuntimeStatusSubscription, async (_input, { paseo, push, signal }) => {
    observePaseo(paseo);
    const serverId = await localHost(paseo);
    if (!serverId || !swarmRuntime?.isReady() || signal.aborted) throw new Error("无法确认蜂群派发状态范围。");
    let unsubscribe: (() => void) | undefined;
    let pending = Promise.resolve();
    const cleanup = () => {
      signal.removeEventListener("abort", cleanup);
      swarmRuntime.signal.removeEventListener("abort", cleanup);
      unsubscribe?.();
      unsubscribe = undefined;
      statusSubscriptions.delete(cleanup);
    };
    statusSubscriptions.add(cleanup);
    signal.addEventListener("abort", cleanup, { once: true });
    swarmRuntime.signal.addEventListener("abort", cleanup, { once: true });
    unsubscribe = swarmRuntime.subscribeDispatchStatus(serverId, autoDispatchStatus => {
      pending = pending.then(async () => {
        if (unsubscribe && ready()) await push({ autoDispatchStatus });
      }).catch(cleanup);
    });
    return cleanup;
  });
  server.handle(getSwarmChangesRpc, async (input, { paseo }): Promise<SwarmChangesOutput> => {
    observePaseo(paseo);
    await cache.waitReady();
    const missing = { ...missingPage, tasks: [], changedSections: [] };
    if (!swarmRuntime?.isReady()) return missing;
    const { signal } = swarmRuntime;
    const { rootCommanderId } = input;
    const titleReadSeq = swarmRuntime.beginAgentTitleRead();
    let board: { agents: TitleDirectory; serverId: string; summary: WorkspaceSwarmBoardSummary;
      state: ReturnType<SwarmRuntimeService["getRootRunSnapshot"]> } | undefined;
    // Pool-only callers also need the public message projection. The dashboard
    // envelope is returned only to clients requesting dashboardVersion.
    const request = input.poolProjectionVersion === SWARM_POOL_PROJECTION_VERSION
      ? { ...input, dashboardVersion: SWARM_DASHBOARD_PROJECTION_VERSION } as const : input;
    const changes = await swarmRuntime.changes(serviceHost ?? paseo, request, signal, (agents, serverId, summary) => {
      board = { agents, serverId, summary, state: swarmRuntime.getRootRunSnapshot(serverId, rootCommanderId) };
    }).catch(() => null);
    if (!changes || !board || !board.serverId || swarmServerId(paseo, rootCommanderId) !== board.serverId) return missing;
    const { state } = board;
    // The journal page can race a newer store commit. Never join two revisions.
    if (state?.board.poolProtocol && (state.board.runId !== changes.runId || state.board.generation !== changes.generation ||
        state.board.revision !== changes.revision || (state.journal?.seq ?? 0) !== changes.eventSeq)) return missing;
    const commitTitles = await swarmAgentTitles(paseo, swarmRuntime, board.serverId, rootCommanderId,
      { ...board.summary, events: changes.events }, board.agents, input.workspaceId, titleReadSeq,
      !!state?.board.poolProtocol, undefined, changes.dashboard);
    if (!commitTitles || signal.aborted || !ready() || !swarmRuntime.isReady() ||
        swarmServerId(paseo, rootCommanderId) !== board.serverId) return missing;
    const { dashboard, ...delta } = changes;
    return { ...delta, ...commitTitles(), agentTitlesAuthoritative: false,
      ...(delta.recentMessages && input.poolProjectionVersion !== SWARM_POOL_PROJECTION_VERSION &&
        { recentMessages: legacySwarmMessages(delta.recentMessages) }),
      ...(input.dashboardVersion && dashboard && { dashboard }) };
  });
  server.handle(decideSwarmBriefRpc, async (input, context): Promise<SwarmBriefDecisionOutput> => {
    const { paseo, account, origin }: PoolRpcContext = context;
    observePaseo(paseo);
    await cache.waitReady();
    const verified = await poolCaller(context, input, true);
    // A legacy host without management identity can still decide an active Brief.
    if (!verified && (serviceHost || account || origin)) {
      return { ok: false, revision: 0, eventSeq: 0, brief: null, error: "UNAUTHORIZED" };
    }
    const result = await swarmRuntime?.decideBrief(serviceHost ?? paseo, input, swarmRuntime.signal, !!verified).catch(() => null);
    return result?.ok ? result : {
      ok: false, revision: 0, eventSeq: 0, brief: null, error: result?.code ?? "HOST_UNAVAILABLE",
    };
  });
  async function poolCaller({ paseo, account, origin }: PoolRpcContext,
    scope: Pick<SwarmPoolDetailInput, "serverId" | "workspaceId" | "rootCommanderId">, write: boolean) {
    const { rootCommanderId, workspaceId } = scope;
    if (!swarmRuntime || origin?.scheduleId || (origin?.agentId != null && origin.agentId !== rootCommanderId)) return null;
    // An agent origin takes precedence over the permissions of its owner. Older
    // hosts can serve verified workspace reads without a management identity.
    if (account && (!account.id || account.service !== false || !Array.isArray(account.permissions))) return null;
    const manager = account?.permissions.includes("daemon.manage");
    if (write && (!serviceHost || (!manager && !origin?.agentId))) return null;
    if (!write && account && !manager && !origin?.agentId && !account.permissions.includes("workspace.read")) return null;
    const serverId = await localHost(paseo, swarmRuntime.signal);
    if (!serverId || (scope.serverId && scope.serverId !== serverId) || !swarmRuntime.isReady() ||
        swarmServerId(paseo, rootCommanderId) !== serverId ||
        (serviceHost && swarmServerId(serviceHost, rootCommanderId) !== serverId)) return null;
    const agent = await readAgentBounded(paseo, rootCommanderId, swarmRuntime.signal);
    if (!agent || agent.workspaceId !== workspaceId || !isUnarchivedCommander(agent) ||
        (agent.status !== "closed" && !isActiveCommander(agent)) || !ready() || swarmServerId(paseo, agent.id) !== serverId) return null;
    const identity = resolveSessionIdentity(agent);
    if (identity.kind !== "root-commander" || (identity.parentServerId && identity.parentServerId !== serverId)) return null;
    const caller: SwarmCaller = { id: agent.id, identity, openSeq: runtime.opened.get(agent.id)?.openSeq };
    return { serverId, caller };
  }
  async function writePool(input: SwarmPoolMutateInput | SwarmPoolDecideInput, context: PoolRpcContext) {
    try {
      const verified = await poolCaller(context, input, true);
      if (!verified || !serviceHost || !swarmRuntime) return { ok: false, mode: "rejected", code: "UNAUTHORIZED" } as const;
      // These operations can publish a view or start a dispatcher beyond the
      // RPC lifetime. Only the plugin's service handle may reach the runtime.
      const result = "action" in input
        ? await swarmRuntime.mutateSwarmPool(serviceHost, verified.caller, input, swarmRuntime.signal)
        : await swarmRuntime.decideSwarmPool(serviceHost, verified.caller, input, swarmRuntime.signal);
      if (result.ok && (result.mode === "applied" || result.mode === "proposed")) {
        // Store commits already emit journal deltas. Refresh matching directory
        // subscribers too, including proposals with no new task event.
        const key = JSON.stringify([verified.serverId, input.workspaceId, verified.caller.id]);
        directoryScopes.get(key)?.invalidate(false);
      }
      return result;
    } catch {
      return { ok: false, mode: "rejected", code: "HOST_UNAVAILABLE" } as const;
    }
  }
  server.handle(mutateSwarmPoolRpc, writePool);
  server.handle(decideSwarmPoolRpc, writePool);
  server.handle(getSwarmPoolDetailRpc, async (input, context): Promise<SwarmPoolDetailOutput> => {
    const denied = (code: string): SwarmPoolDetailOutput => ({
      ok: false, code, taskId: input.taskId, claimMode: "exclusive", participants: [], participations: [],
    });
    try {
      const verified = await poolCaller(context, input, false);
      if (!verified || !swarmRuntime) return denied("UNAUTHORIZED");
      return await swarmRuntime.getSwarmPoolDetail(serviceHost ?? context.paseo, verified.caller, input, swarmRuntime.signal);
    } catch {
      return denied("HOST_UNAVAILABLE");
    }
  });
  server.handle(workspaceBadgesSubscription, async (_input, { paseo, push, signal }) => {
    observePaseo(paseo);
    const hub = await badgeHub(paseo);
    return hub.subscribe(event => push(event), signal);
  });
  server.handle(getWorkspaceBadgesSnapshotRpc, async (_input, { paseo }) => {
    observePaseo(paseo);
    return (await badgeHub(paseo)).readSnapshot();
  });
  server.handle(listProjectTeamsRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    const service = await projectFiles(paseo, input.workspaceId);
    return service ? service.list(input) : { ok: false, projectId: null, files: [], truncated: false, error: "UNVERIFIED_WORKSPACE" };
  });
  server.handle(previewProjectTeamRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    const service = await projectFiles(paseo, input.workspaceId);
    return service ? service.preview(input) : { ok: false, digest: null, team: null, warnings: [], error: "UNVERIFIED_WORKSPACE" };
  });
  server.handle(exportProjectTeamRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    const service = await projectFiles(paseo, input.workspaceId);
    return service ? service.export(input) : { ok: false, relativePath: null, digest: null, error: "UNVERIFIED_WORKSPACE" };
  });
  server.handle(prepareTeamPlanningRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    const scope = await planningScope(paseo, input);
    if (!scope) return { ok: false as const, error: "UNAUTHORIZED" as const };
    const prepared = createTeamPlanningSession(input, scope.catalog);
    if (!prepared.ok) return prepared;
    const { request, choices } = prepared.session;
    const previous = planning.get(scope.key);
    if (previous && JSON.stringify(previous.request) !== JSON.stringify(request)) {
      return { ok: false as const, error: "INVALID_REQUEST" as const };
    }
    if (!previous) {
      if (planning.size >= 64) planning.delete(planning.keys().next().value!);
      planning.set(scope.key, prepared.session);
    }
    return { ok: true as const, request, choices: [...(previous?.choices ?? choices)] };
  });
  server.handle(validateTeamProposalRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    const scope = await planningScope(paseo, input);
    if (!scope) return { ok: false as const, error: "UNAUTHORIZED" as const };
    const session = planning.get(scope.key);
    if (!session) return { ok: false as const, error: "REQUEST_MISMATCH" as const };
    return session.revalidate(input.json, scope.catalog);
  });
  server.handle(previewCommanderPromptRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await cache.waitReady();
    let catalog = await readCatalog(paseo, input.cwd);
    if (!catalog.fresh) {
      const refreshed = await readCatalog(paseo, input.cwd, { timeoutMs: 2000 });
      if (refreshed.fresh) catalog = refreshed;
    }
    const fresh = catalog.fresh;
    const version = fresh ? catalog.version ?? null : null;
    return handlePreviewCommanderPrompt(input, cache.getSettings(), homeDir, { providers: catalog.providers, fresh, version });
  });
  server.handle(getRosterCallDetailRpc, (input, { paseo }) => {
    observePaseo(paseo);
    return handleRosterCallDetail(input, paseo, cache, homeDir, catalogCache, rosterHistory, getProtectedAgentIds, swarmRuntime);
  });
  server.handle(clearSessionOverridesRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await cache.waitReady();
    if (!cache.isReady()) return { ok: false, sessionMemberOverrides: {}, error: "团队设置尚未就绪。" };
    return clearCommanderSessionOverrides(paseo, input, cache.getSettings, homeDir);
  });
  server.handle(setSessionTitleManagementRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await cache.waitReady();
    return handleSetSessionTitleManagement(
      input, paseo, () => cache.getStatus?.() ?? "invalid", sessionTitleWriter, cache.getSettings, homeDir, runtime,
    );
  });
  server.handle(reloadIdleSessionsRpc, (_input, { paseo }) => {
    observePaseo(paseo);
    return handleReloadIdleSessions(paseo, { runtime });
  });
  server.handle(archiveStaleSubagentsRpc, async (input, { paseo }) => {
    observePaseo(paseo);
    await cache.waitReady();
    if (!cache.isReady()) {
      return {
        ok: false, archivedCount: 0, keptWarmCount: 0, skippedBusyCount: 0, skippedWorktreeCount: 0, failedCount: 0,
        error: "团队设置尚未就绪。",
      };
    }
    return handleArchiveStaleSubagents(paseo, input, cache.getSettings, homeDir, { catalogCache, getProtectedAgentIds, swarmRuntime });
  });
  return {
    invalidate,
    async dispose() {
      disposed = true;
      directoryLifetime.abort();
      for (const scope of directoryScopes.values()) scope.stop();
      feeds.clear();
      for (const cleanup of statusSubscriptions) cleanup();
      planning.clear();
      files.clear();
      const pending = [...hubs.values()].map(hub => hub.dispose());
      hubs.clear();
      await Promise.all(pending);
    },
  };
}
