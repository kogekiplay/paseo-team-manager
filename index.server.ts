import { join } from "node:path";
import { FreefallModelHealthService } from "./server/freefall-model-health.ts";
import { FreefallPixelAdapter } from "./server/freefall-pixel-adapter.ts";
import { createFreefallAxAdapter } from "./server/freefall-ax-adapter.ts";
import { FreefallHealthService } from "./server/freefall-health.ts";
import { MacAccessibilityReader } from "./server/macos-ax-reader.ts";
import { applyDesktopQaPatch, resolveDesktopQaSettings, resolveDesktopQaDeciderPolicy } from "./shared/desktop-qa-settings.ts";
import { WorkflowStore } from "./server/workflow-store.ts";
import { homedir } from "node:os";
import type { AgentToolDefinition, PluginHookAgent, PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import { resolvePresetMembers } from "./shared/catalog-defaults.ts";
import { resolveSessionIdentity, readLabelValue, readTeamEnabled, resolveEffectiveTeamConfig } from "./shared/policy.ts";
import { computeTeamSyncFingerprint, LABEL_KEYS, PARENT_AGENT_ID_LABEL, SESSION_KIND_COMMANDER } from "./shared/settings.ts";
import { resolveSwarmModeState } from "./shared/swarm-mode.ts";
import { parseSwarmAgentMarkers, parseSwarmWorkerMarkers, SWARM_METADATA_KEYS, SWARM_WORKER_LABEL_KEYS } from "./shared/swarm-scope.ts";
import {
  applyAgentCreateBefore, applyAgentOpenBefore, canOfferSessionRename, resolveAgentCreateMember, readAgentBounded,
  hasSwarmMarkers, readSwarmTicket, resolveSwarmBinding, sessionModeKey, stripSwarmMarkers,
  summarizeCapabilities, swarmServerId, type SessionRuntime, type SwarmPromptContext,
} from "./server/hooks.ts";
import type { HostAgent, HostPaseoApi } from "./server/paseo-types.ts";
import { hasLocalParent } from "./server/agent-message-queue.ts";
import { registerTeamRpcs } from "./server/rpc.ts";
import { createRosterHistory } from "./server/roster-history.ts";
import { createSettingsCache } from "./server/settings-cache.ts";
import { autoArchiveCommanderSubagents, createRenameSessionTool, createRosterTool, createUpdateMemberModelTool, listCommanderDriftedSubagents, SessionTitleTurns } from "./server/tools.ts";
import { createPaseoCliSessionTitleWriter, probeSessionTitleCapability, type SessionTitleWriter } from "./server/session-title.ts";
import { createProviderCatalogCache } from "./server/provider-catalog-cache.ts";
import { DesktopQaCoordinator } from "./server/desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "./server/desktop-qa-tool.ts";
import { SWARM_LAUNCH_DIGEST_KEY } from "./server/swarm-dispatch.ts";
import {
  BriefConfirmationRequired, SwarmDispatchVerificationError, SwarmLaunchRejected, SwarmPlanRequiredError, SwarmRuntimeService,
  type SwarmLaunchRejectReason,
} from "./server/swarm-runtime.ts";
import { SwarmStore } from "./server/swarm-store.ts";
import { createSwarmBoardTool, createSwarmPlanTool } from "./server/swarm-tools.ts";

const MAX_OPEN_DISPATCH_CHECKS = 3;
const MAX_RECENT_ENDED_LABELS = 4096;
const PARENT_SERVER_ID_LABEL = "paseo.parent-server-id";
const IDENTITY_LABEL_KEYS = [PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL, LABEL_KEYS.role, LABEL_KEYS.kind];
type OpenedSession = NonNullable<ReturnType<SessionRuntime["opened"]["get"]>> & {
  openLabels: Record<string, string>;
  workspaceManage: boolean;
  resident: boolean;
};
type PendingEndLookup = { labels?: Readonly<Record<string, string>> };

function extractIdentityLabels(labels: Readonly<Record<string, string>>) {
  const result: Record<string, string> = {};
  for (const key of IDENTITY_LABEL_KEYS) {
    const value = readLabelValue(labels, key);
    if (value) result[key] = value;
  }
  return result;
}

export default function contribute(server: PluginServerContext, sessionTitleWriter: SessionTitleWriter = createPaseoCliSessionTitleWriter()) {
  const homeDir = homedir();
  let desktopQaCoordinator: DesktopQaCoordinator | undefined;
  const earlyTurns = new Map<string, string | null>();
  const recentEndedLabels = new Map<string, Readonly<Record<string, string>>>();
  const closedLabelCommanderLabels = new Map<string, Readonly<Record<string, string>>>();
  const inFlightEndTokens = new Map<string, Set<PendingEndLookup>>();
  const getDesktopProtectedAgentIds = () => desktopQaCoordinator?.getProtectedAgentIds() ?? new Set<string>();
  const archiveJobs = new Map<string, AbortController>();
  const archiveCooldowns = new Map<string, ReturnType<typeof setTimeout>>();
  const runtime: Omit<SessionRuntime, "opened"> & { opened: Map<string, OpenedSession> } = {
    opened: new Map(), configGeneration: new Map(),
    loadSwarmRun: loadRun,
    cancelAutoArchive(id) {
      archiveJobs.get(id)?.abort();
      archiveJobs.delete(id);
      clearTimeout(archiveCooldowns.get(id));
      archiveCooldowns.delete(id);
    },
  };
  let disposed = false;
  let openSeq = 0;
  function cancelAutoArchive() {
    for (const job of archiveJobs.values()) job.abort();
    archiveJobs.clear();
    for (const timer of archiveCooldowns.values()) clearTimeout(timer);
    archiveCooldowns.clear();
  }
  let rpcServices: ReturnType<typeof registerTeamRpcs>;
  const cache = createSettingsCache(server, () => {
    // Registration can synchronously report an invalid initial settings state.
    rpcServices?.invalidate("settings");
    desktopQaCoordinator?.reset();
    cancelAutoArchive();
  });
  const desktopEnabled = () => !disposed && cache.getStatus() === "ready" && cache.getSettings().enabled && cache.getSettings().desktopQA.enabled;
  const effectiveSettings = () => cache.getStatus() === "ready" ? cache.getSettings()
    : applyDesktopQaPatch(cache.getSettings(), { enabled: false });
  const isReady = () => !disposed && cache.isReady() && cache.getStatus() === "ready";
  const catalogCache = createProviderCatalogCache(homeDir);
  const swarmStore = new SwarmStore();
  const emptyRoots = new Map<string, string>();
  const pendingWakeups = new Map<string, { serverId: string; rootCommanderId: string; confirmed: boolean }>();
  const swarmRuntime = new SwarmRuntimeService({
    homeDir, getSettings: effectiveSettings, isReady, catalogCache, store: swarmStore,
    getOpenSeq: id => runtime.opened.get(id)?.openSeq,
    needsWorkerBoard(id) {
      const opened = runtime.opened.get(id);
      return !!opened?.resident && !opened.swarmRootCommanderId;
    },
    getDesktopProtectedAgentIds,
    async renameWorkerTitle(paseo, serverId, agentId, title, previousTitle) {
      const result = await sessionTitleWriter.rename({ agentId, title, expectedServerId: serverId, signal: swarmRuntime.signal });
      if (!result.ok || disposed) return;
      swarmRuntime.rememberAgentTitle(paseo, serverId, agentId, title, previousTitle);
      rpcServices.invalidate("directory", { id: agentId }, paseo);
    },
    getAgentCapabilities(id) {
      const opened = runtime.opened.get(id);
      return opened && { ...opened.capabilities, workspaceManage: opened.workspaceManage };
    },
    getPendingWakeupAgentIds: (serverId, rootCommanderId) => new Set(
      [...pendingWakeups].filter(([, scope]) => scope.confirmed && scope.serverId === serverId && scope.rootCommanderId === rootCommanderId)
        .map(([id]) => id),
    ),
  });
  const getProtectedAgentIds = () => new Set([...getDesktopProtectedAgentIds(), ...swarmRuntime.getAllProtectedAgentIds()]);
  const observePaseo = (paseo: HostPaseoApi) => swarmRuntime.observePaseo(paseo);
  const unsubscribeReady = cache.subscribeReady(() => swarmRuntime.onSettingsReady());
  function observeTool(tool: AgentToolDefinition): AgentToolDefinition {
    return { ...tool, execute(input, context) {
      observePaseo(context.paseo);
      return tool.execute(input, context);
    } };
  }
  const boardTool = observeTool(createSwarmBoardTool(swarmRuntime));
  const planTool = observeTool(createSwarmPlanTool(swarmRuntime));
  const swarmTools = [boardTool, planTool];
  const trackingSwarm = () => isReady() && cache.getSettings().enabled && (
    resolveSwarmModeState(cache.getSettings().swarmMode).active ||
    swarmStore.listLoadedRoots().some(state => state.board.status !== "completed")
  );
  async function loadRun(paseo: HostPaseoApi, id: string) {
    const serverId = swarmServerId(paseo, id);
    if (!serverId || !isReady()) return null;
    // Reuse an empty lookup until a run is published, settings change or the session closes.
    if (emptyRoots.get(id) === serverId && !swarmStore.getState(serverId, id)) return null;
    const state = await swarmRuntime.loadRun(serverId, id);
    if (!state && isReady()) emptyRoots.set(id, serverId);
    return state;
  }
  let workflowStore: WorkflowStore | undefined;
  let desktopQaTool: ReturnType<typeof createDesktopQaLockTool> | undefined;
  const coordinator = () => {
    if (!desktopEnabled()) return;
    if (!desktopQaCoordinator) {
      const directory = join(process.env.PASEO_HOME || join(homeDir, ".paseo"), "plugin-data", "paseo-team-manager");
      const reader = new MacAccessibilityReader();
      workflowStore = new WorkflowStore({ directory, enabled: () => desktopEnabled() && cache.getSettings().desktopQA.reuseWorkflows });
      desktopQaCoordinator = new DesktopQaCoordinator({ workflowStore, isEnabled: desktopEnabled,
        onResourceReleased: id => { void swarmRuntime.onDesktopReleased(id).catch(() => {}); },
        health: new FreefallHealthService({ baselinePath: join(directory, "v3", "health-baseline.json"),
          checkAccessibilityTrusted: () => reader.checkAccessibilityTrusted() }),
        reader, axAdapter: createFreefallAxAdapter(), pixelAdapter: new FreefallPixelAdapter({ reader }),
        modelHealth: new FreefallModelHealthService(),
        getDeciderPolicy: () => resolveDesktopQaDeciderPolicy(cache.getSettings()),
        getPolicy: () => resolveDesktopQaSettings(cache.getSettings()),
      });
      for (const [id, turn] of earlyTurns) desktopQaCoordinator.onAgentTurnBefore(id, turn);
      earlyTurns.clear();
    }
    return desktopQaCoordinator;
  };
  const desktopTool = () => {
    const lock = coordinator();
    if (lock) return desktopQaTool ??= observeTool(createDesktopQaLockTool(cache.getSettings, homeDir, lock, cache.getStatus,
      id => runtime.configGeneration.get(id)?.generation ?? 0));
  };
  let syncRevision = 0;
  function modelAuthorization(settings: ReturnType<typeof cache.getSettings>) {
    const { planner, decider } = resolveDesktopQaSettings(settings);
    const { fallbackEnabled, fallbackProviders, authorizedProviders } = resolveDesktopQaDeciderPolicy(settings);
    // Fallback order is significant, authorization membership is not ordered.
    return JSON.stringify([planner, decider, fallbackEnabled, fallbackProviders, [...authorizedProviders].sort()]);
  }
  const unsubscribeSettings = cache.subscribe((next, prev) => {
    emptyRoots.clear();
    swarmRuntime.ensureStartupPermissionRecovery();
    rpcServices.invalidate("settings");
    void swarmRuntime.onSettingsChanged(next, prev).catch(() => {});
    const modelChanged = modelAuthorization(next) !== modelAuthorization(prev);
    if (!desktopEnabled() || modelChanged || JSON.stringify(resolveDesktopQaSettings(next)) !== JSON.stringify(resolveDesktopQaSettings(prev)))
      desktopQaCoordinator?.reset(modelChanged);
    if (computeTeamSyncFingerprint(next) !== computeTeamSyncFingerprint(prev)) {
      syncRevision++;
      cancelAutoArchive();
    } else if (!next.autoArchiveStaleSubagents) cancelAutoArchive();
  });
  const rosterHistory = createRosterHistory();
  const rosterTool = observeTool(createRosterTool(effectiveSettings, homeDir, catalogCache, rosterHistory, coordinator, undefined, isReady, swarmRuntime));
  const updateMemberModelTool = observeTool(createUpdateMemberModelTool(cache.getSettings, homeDir, catalogCache));
  const commanderTools = [rosterTool, updateMemberModelTool];
  const titleTurns = new SessionTitleTurns();
  const titleSettingsStatus = () => disposed ? "invalid" : cache.getStatus();
  const renameTool = observeTool(createRenameSessionTool(cache.getSettings, homeDir, sessionTitleWriter, titleSettingsStatus,
    titleTurns, (paseo, agentId, title, previousTitle) => {
      const serverId = swarmServerId(paseo, agentId);
      if (serverId) swarmRuntime.rememberAgentTitle(paseo, serverId, agentId, title, previousTitle);
      rpcServices.invalidate("directory", { id: agentId }, paseo);
    }));
  function scheduleAutoArchive(paseo: HostPaseoApi, commanderId: string, openingCommander?: PluginHookRequests["agent.open.before"]) {
    const generation = runtime.configGeneration.get(commanderId);
    void cache.waitReady().then(async () => {
      if (generation !== runtime.configGeneration.get(commanderId)) return;
      const settings = cache.getSettings();
      if (disposed || cache.getStatus() !== "ready" || !settings.enabled || !settings.autoArchiveStaleSubagents ||
          archiveJobs.has(commanderId) || archiveCooldowns.has(commanderId)) return;
      const job = new AbortController();
      archiveJobs.set(commanderId, job);
      try {
        await autoArchiveCommanderSubagents(paseo, commanderId, cache.getSettings, homeDir, {
          catalogCache, getProtectedAgentIds, signal: job.signal, openingCommander, swarmRuntime,
        });
      } finally {
        if (!job.signal.aborted) {
          archiveJobs.delete(commanderId);
          const timer = setTimeout(() => archiveCooldowns.delete(commanderId), 30_000);
          timer.unref();
          archiveCooldowns.set(commanderId, timer);
        }
      }
    }).catch(() => {}); // Cleanup must never delay or fail a lifecycle hook.
  }
  const removeCreateHook = server.addHook("agent.create.before", async ({ request }, context) => {
    observePaseo(context.paseo);
    const marked = hasSwarmMarkers(request);
    try {
      await cache.waitReady();
      if (request.metadata?.[SWARM_LAUNCH_DIGEST_KEY] !== undefined ||
          request.metadata?.[SWARM_WORKER_LABEL_KEYS.workerId] !== undefined) {
        if (!isReady()) throw new SwarmLaunchRejected();
        return await swarmRuntime.authorizeCreateBefore(context.paseo, request, context.signal);
      }
      if (!cache.isReady()) return marked ? stripSwarmMarkers(request) : undefined;
      let defaults;
      if (resolveAgentCreateMember(request, cache.getSettings(), homeDir)) {
        const catalog = await catalogCache.ensureFreshDetailed(context.paseo, { cwd: request.config.cwd });
        defaults = applyAgentCreateBefore(request, cache.getSettings(), homeDir, catalog);
      }
      const result = await swarmRuntime.authorizeCreateBefore(context.paseo, defaults ?? request, context.signal);
      return marked ? result : defaults;
    } catch (error) {
      if (!marked || error instanceof BriefConfirmationRequired || error instanceof SwarmLaunchRejected) throw error;
      return stripSwarmMarkers(request);
    }
  });
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.purpose === "history") return;
    if (!disposed && !request.background) {
      swarmRuntime.onAgentLifecycleOpened(context.paseo, request.agentId, request.labels, request.metadata);
    }
    observePaseo(context.paseo);
    const workerMarkers = parseSwarmWorkerMarkers(request.labels, request.metadata);
    const reopeningWorker = !!workerMarkers && (request.reason === "resume" || request.reason === "refresh");
    const needsReceipt = request.reason === "create" && (request.metadata?.[SWARM_LAUNCH_DIGEST_KEY] !== undefined ||
      request.metadata?.[SWARM_METADATA_KEYS.createNonce] !== undefined);
    let guarded = needsReceipt || !!workerMarkers || request.labels?.[SWARM_WORKER_LABEL_KEYS.workerId] !== undefined ||
      request.metadata?.[SWARM_WORKER_LABEL_KEYS.workerId] !== undefined;
    let detachedMember = false;
    let previous: ReturnType<typeof runtime.opened.get>;
    let provisionalSeq: number | undefined;
    const rollbackOpen = () => {
      // A rejected first open never receives a close hook. Roll back only
      // this registration, preserving any newer open that raced the check.
      if (provisionalSeq !== undefined && runtime.opened.get(request.agentId)?.openSeq === provisionalSeq) {
        if (previous) runtime.opened.set(request.agentId, previous);
        else runtime.opened.delete(request.agentId);
      }
    };
    const skip = (reason?: SwarmLaunchRejectReason) => {
      if (!guarded) return undefined;
      rollbackOpen();
      if (detachedMember) throw new SwarmPlanRequiredError();
      throw new SwarmLaunchRejected(reason ?? (reopeningWorker ? "WORKER_VERIFICATION_UNAVAILABLE" : undefined));
    };
    if (disposed) return skip();
    const markers = parseSwarmAgentMarkers(request.labels, request.metadata);
    const ticket = readSwarmTicket(request);
    // The gate checks swarmUnverified. Only a ticket or binding fields can
    // proceed to authorization after a detached create lost its parent label.
    const marked = ticket !== undefined || !!markers.runId || !!markers.dispatchId;
    let identity = resolveSessionIdentity(request);
    const checkCreate = request.reason === "create" && !request.background;
    // The cache replaces the settings object on each ready update. Include
    // readiness because recovery may publish the very same settings again.
    const dispatchSettings = () => isReady() ? cache.getSettings() : null;
    let checkedSettings: ReturnType<typeof dispatchSettings> | undefined;
    let dispatchChecks = 0;
    const needsCheck = () => checkCreate && checkedSettings !== dispatchSettings();
    const injectionSettings = () => {
      if (checkedSettings) return checkedSettings;
      // Existing opens and ordinary role prompts can use the last valid settings
      // with desktop QA disabled. A create needs a live check for active Swarm.
      const fallback = effectiveSettings();
      if (checkCreate && resolveSwarmModeState(fallback.swarmMode).active) return;
      return fallback;
    };
    const checkDispatch = async () => {
      if (++dispatchChecks > MAX_OPEN_DISPATCH_CHECKS) {
        rollbackOpen();
        throw new SwarmDispatchVerificationError("派发设置连续变更，暂时无法确认当前策略");
      }
      // Only publish a decision for the snapshot that produced it. Leaving
      // checkedSettings unset forces the caller to retry either stale outcome.
      checkedSettings = undefined;
      const snapshot = dispatchSettings();
      let gate: Awaited<ReturnType<typeof swarmRuntime.checkOpenDispatchGate>>;
      try {
        gate = await swarmRuntime.checkOpenDispatchGate(context.paseo, request, { signal: context.signal });
      } catch (error) {
        if (snapshot !== dispatchSettings() && !disposed && !context.signal?.aborted &&
            (error instanceof SwarmPlanRequiredError || error instanceof SwarmDispatchVerificationError)) return;
        rollbackOpen();
        throw error;
      }
      if (snapshot !== dispatchSettings()) return;
      checkedSettings = snapshot;
      guarded ||= gate === "require-authorization";
      detachedMember = gate === "require-authorization" && !identity.parentAgentId;
      if (detachedMember && !marked) return skip();
      // A ticket can arrive before the host supplies its parent label. An
      // unresolved parent must never turn that create into an unbound session.
      if (marked && request.purpose === "interactive" && checkedSettings?.enabled &&
          resolveSwarmModeState(checkedSettings.swarmMode).enforceSwarmDispatchEnabled) guarded = true;
    };
    if (checkCreate) {
      await cache.waitReady();
      await swarmRuntime.checkOpenBrief(context.paseo, request, context.signal);
      while (needsCheck()) await checkDispatch();
    }
    const config = runtime.configGeneration.get(request.agentId);
    if (config && config.openedGeneration < config.generation && config.mode !== sessionModeKey(request.metadata)) return skip();
    if (config && !config.reloading) config.openedGeneration = config.generation;
    const notifyOpen = () => rpcServices.invalidate("directory",
      { id: request.agentId, parentAgentId: identity.parentAgentId }, context.paseo);
    const workerTeamDisabled = () => reopeningWorker && isReady() &&
      (!cache.getSettings().enabled || readTeamEnabled(request.metadata) === false);
    if (!guarded) notifyOpen();
    const capabilities = summarizeCapabilities(request.capabilities);
    // Keep the Swarm permission on the same open snapshot as the public session summary.
    const workspaceManage = "workspaceManage" in request.capabilities && typeof request.capabilities.workspaceManage === "boolean"
      ? request.capabilities.workspaceManage
      : capabilities.tools === true && !capabilities.disabledTools.includes("create_workspace");
    const opened = {
      identity, openLabels: extractIdentityLabels(request.labels),
      capabilities, workspaceManage, swarmMarked: marked, resident: !!workerMarkers,
      openSeq: ++openSeq, swarmNonce: markers.createNonce,
    };
    previous = runtime.opened.get(request.agentId);
    if (guarded && previous?.swarmMarked && (!workerMarkers || checkCreate)) {
      return skip(ticket ? "TICKET_ALREADY_USED" : undefined);
    }
    provisionalSeq = opened.openSeq;
    recentEndedLabels.delete(request.agentId);
    closedLabelCommanderLabels.delete(request.agentId);
    inFlightEndTokens.delete(request.agentId);
    runtime.opened.set(request.agentId, opened);
    if (request.background) return skip();
    await cache.waitReady();
    while (needsCheck()) await checkDispatch();
    if (!cache.isReady() || runtime.opened.get(request.agentId) !== opened) return skip();
    const settings = injectionSettings();
    if (workerTeamDisabled()) return notifyOpen();
    if (!settings?.enabled) return skip();
    // The open request has no parentAgentId. If the host also omitted its
    // parent label, a dispatch must not inherit top-level Commander rights.
    if (ticket === null) return skip("TICKET_NOT_FOUND");
    if (identity.isCommander && marked) {
      const host = await readAgentBounded(context.paseo, request.agentId, swarmRuntime.signal);
      if (!host || host.archivedAt || host.background || host.workspaceId !== request.workspaceId ||
          context.signal?.aborted || disposed || runtime.opened.get(request.agentId) !== opened) return skip();
      const source = resolveSessionIdentity(host);
      if (!source.parentAgentId || !hasLocalParent(context.paseo, source, source.parentAgentId) ||
          source.kind === "conflict") return skip();
      opened.openLabels[PARENT_AGENT_ID_LABEL] = source.parentAgentId;
      if (source.parentServerId) opened.openLabels[PARENT_SERVER_ID_LABEL] = source.parentServerId;
      identity = resolveSessionIdentity({ ...request, parentAgentId: source.parentAgentId });
      if (identity.kind !== "team-member" && !(ticket && identity.kind === "unmanaged-child")) return skip();
      opened.identity = identity;
    }
    if (identity.kind === "team-member" || (ticket && identity.kind === "unmanaged-child")) {
      if (readTeamEnabled(request.metadata) === false) return skip();
      const presetLabel = readLabelValue(request.labels, LABEL_KEYS.preset);
      const local = resolveEffectiveTeamConfig({ settings, workspaceId: request.workspaceId, cwd: request.cwd, metadata: request.metadata, homeDir });
      const needParent = marked || !local.enabled || !settings.presets.some(({ id }) => id === presetLabel);
      const { paseo } = context;
      const parent = needParent && identity.parentAgentId && hasLocalParent(paseo, identity, identity.parentAgentId)
        ? await readAgentBounded(paseo, identity.parentAgentId, swarmRuntime.signal) : null;
      const parentIdentity = parent && (!parent.archivedAt || reopeningWorker) ? resolveSessionIdentity(parent) : null;
      let root = parentIdentity?.isCommander ? parent : null;
      const serverId = marked && swarmServerId(paseo, request.agentId);
      if (serverId && request.workspaceId && parent && parentIdentity?.parentAgentId &&
          (parentIdentity.kind === "team-member" || (parentIdentity.kind === "unmanaged-child" && readSwarmTicket(parent))) &&
          swarmServerId(paseo, parent.id) === serverId &&
          hasLocalParent(paseo, parentIdentity, parentIdentity.parentAgentId)) {
        const grandparent = await readAgentBounded(paseo, parentIdentity.parentAgentId, swarmRuntime.signal);
        if (grandparent && (!grandparent.archivedAt || reopeningWorker) &&
            swarmServerId(paseo, grandparent.id) === serverId && resolveSessionIdentity(grandparent).isCommander) {
          root = grandparent;
        }
      }
      const authorization = root && parent && marked && request.purpose === "interactive"
        ? await swarmRuntime.authorizeOpenBefore(paseo, request, {
          root, parent, maxDepth: resolveSwarmModeState(effectiveSettings().swarmMode).maxDepth,
          signal: context.signal, openSeq: opened.openSeq,
        }).catch(error => {
          if (!guarded) throw error;
          return null;
        }) : null;
      // An archived commander may have disappeared from the host directory.
      // Only a conclusive snapshot lookup can release its former worker.
      const formerWorker = !root && reopeningWorker && isReady() &&
        await swarmRuntime.isFormerWorker(paseo, request.agentId, workerMarkers).catch(() => false);
      while (needsCheck()) await checkDispatch();
      if (disposed || context.signal?.aborted || runtime.opened.get(request.agentId) !== opened) return skip();
      if (workerTeamDisabled()) return notifyOpen();
      const ordinaryMember = formerWorker || (reopeningWorker && authorization?.authorized === false && authorization.ordinaryMember);
      if (guarded && !ordinaryMember && (!authorization?.authorized || (needsReceipt && !authorization.recordTools) ||
          (request.metadata?.[SWARM_LAUNCH_DIGEST_KEY] !== undefined && request.capabilities.disabledTools.length))) {
        return skip(authorization?.authorized === false ? authorization.rejectReason : undefined);
      }
      const currentSettings = injectionSettings();
      if (!currentSettings?.enabled) return skip();
      let parentEffective = root && resolveEffectiveTeamConfig({ ...root, settings: currentSettings, homeDir });
      const swarm = resolveSwarmModeState(currentSettings.swarmMode);
      let swarmContext: SwarmPromptContext | undefined;
      if (isReady() && root && parent && parentEffective?.enabled && authorization?.authorized &&
          (swarm.active || authorization.status === "draining")) {
        const { roleKind, task } = authorization.binding;
        if (ticket) {
          identity = resolveSessionIdentity({ ...request, parentAgentId: parent.id,
            labels: { ...request.labels, [LABEL_KEYS.role]: task.roleId } });
          opened.identity = identity;
        }
        const allowLeadSpawn = swarm.active && authorization.status === "active" && roleKind === "lead" &&
          swarm.maxDepth === 2 && request.capabilities.tools && !request.capabilities.disabledTools.includes("create_agent");
        swarmContext = {
          active: swarm.active && authorization.status === "active", roleKind, maxDepth: swarm.maxDepth,
          dispatchStyle: swarm.dispatchStyle, taskId: task.taskId, allowLeadSpawn,
          ...(workerMarkers && { workerId: workerMarkers.workerId }),
        };
      }
      // A ticket-only child has no independent role or Commander authority.
      if (identity.kind !== "team-member" || (guarded && !ordinaryMember && !swarmContext)) return skip();
      if (!swarmContext && !parentIdentity?.isCommander) parentEffective = null;
      const memberTools = swarmContext?.allowLeadSpawn ? swarmTools : swarmContext ? [boardTool] : [];
      const result = applyAgentOpenBefore(request, currentSettings, commanderTools, homeDir, [], [], parentEffective,
        ordinaryMember ? undefined : desktopTool, undefined, memberTools, swarmContext, identity);
      if (reopeningWorker && swarmContext && !result?.tools.includes(boardTool)) return skip("WORKER_TOOLS_CHANGED");
      if (authorization?.authorized && authorization.recordTools) {
        if (!swarmContext || !result?.tools.includes(boardTool) ||
            (result.appendSystemPrompt?.length ?? 0) <= (request.appendSystemPrompt?.length ?? 0) ||
            !await authorization.recordTools().catch(() => false) || context.signal?.aborted || disposed ||
            runtime.opened.get(request.agentId) !== opened) return skip();
      }
      if (swarmContext && root && parent) {
        runtime.opened.set(request.agentId, { ...opened, swarmRootCommanderId: root.id, swarmLabels: request.labels });
        void trackWakeup(paseo, request.agentId).catch(() => {});
        void swarmRuntime.onAgentOpened(paseo, { id: request.agentId, parentAgentId: parent.id, title: request.title }).catch(() => {});
      }
      if (guarded) notifyOpen();
      return result;
    }
    if (!identity.isCommander || !resolveEffectiveTeamConfig({ ...request, settings, homeDir }).enabled) return skip();
    if (guarded) return skip();
    const initialSwarm = resolveSwarmModeState(settings.swarmMode);
    const scoped = initialSwarm.active && initialSwarm.providers.length > 0;
    const driftCatalog = await catalogCache.ensureFreshDetailed(context.paseo, {
      cwd: request.cwd, timeoutMs: scoped ? undefined : 2000, waitForReady: scoped,
    });
    const revision = syncRevision;
    const openSettings = cache.getSettings();
    const { enabled, preset, presetId } = resolveEffectiveTeamConfig({ ...request, settings: openSettings, homeDir });
    if (!enabled) return;
    const openSwarm = resolveSwarmModeState(openSettings.swarmMode);
    const { providers, fresh } = driftCatalog;
    const { resolved } = resolvePresetMembers(preset, providers, request.provider, openSwarm, { catalogFresh: fresh });
    let swarmCapacityKnown = false;
    const driftedSubagents = await listCommanderDriftedSubagents(
      context.paseo, request.agentId, resolved, presetId, {
        catalogProviders: providers, onCapacityKnown: () => { swarmCapacityKnown = true; },
      },
    );
    const canRename = titleSettingsStatus() === "ready" && canOfferSessionRename(request, cache.getSettings(), homeDir) &&
      (await probeSessionTitleCapability(sessionTitleWriter, () => context.paseo.agents.ref(request.agentId)?.address?.serverId, context.signal)).available;
    let catalog = driftCatalog;
    const latestSwarm = resolveSwarmModeState(cache.getSettings().swarmMode);
    if (latestSwarm.active && latestSwarm.providers.length > 0 && !catalog.fresh && !disposed && !context.signal?.aborted) {
      const refreshed = await catalogCache.ensureFreshDetailed(context.paseo, { cwd: request.cwd, timeoutMs: 2000 });
      const postSwarm = resolveSwarmModeState(cache.getSettings().swarmMode);
      if (refreshed.fresh && postSwarm.active && postSwarm.providers.length > 0) catalog = refreshed;
    }
    const serverId = swarmServerId(context.paseo, request.agentId);
    // A recent drain may resume when the commander opens after a settings change.
    const cached = serverId && resolveSwarmModeState(cache.getSettings().swarmMode).active
      ? swarmStore.getState(serverId, request.agentId) : null;
    const run = cached && cached.board.status !== "draining" ? cached
      : await loadRun(context.paseo, request.agentId).catch(() => cached);
    while (needsCheck()) await checkDispatch();
    if (guarded) return skip();
    const currentSettings = injectionSettings();
    if (!currentSettings?.enabled) return skip();
    const tools = canRename && revision === syncRevision && titleSettingsStatus() === "ready" && !context.signal?.aborted
      ? [...commanderTools, renameTool] : commanderTools;
    if (disposed || runtime.configGeneration.get(request.agentId) !== config || runtime.opened.get(request.agentId) !== opened) return;
    const active = resolveSwarmModeState(currentSettings.swarmMode).active;
    const attachSwarm = isReady() && !context.signal?.aborted && (active || run?.board.status === "draining") &&
      resolveEffectiveTeamConfig({ ...request, settings: currentSettings, homeDir }).enabled;
    if (attachSwarm) {
      void swarmRuntime.onAgentOpened(context.paseo, { id: request.agentId, title: request.title }).catch(() => {});
    }
    if (revision === syncRevision) scheduleAutoArchive(context.paseo, request.agentId, request);
    const driftCurrent = revision === syncRevision && catalog === driftCatalog && fresh === catalog.fresh;
    const allTools = attachSwarm ? [...tools, ...(active ? swarmTools : [boardTool])] : tools;
    const promptSettings = run?.board.status === "draining" ? { ...currentSettings, swarmMode: undefined } : currentSettings;
    const result = applyAgentOpenBefore(request, promptSettings, allTools, homeDir, catalog, {
      driftedSubagents: driftCurrent ? driftedSubagents : [], swarmMode: openSwarm,
      swarmCapacityKnown: swarmCapacityKnown && !run?.corrupted,
    });
    if (run?.board.status === "draining" && result?.tools.includes(boardTool) && request.capabilities.appendSystemPrompt) {
      const guidance = "### Swarm 排空中\n用 team_swarm_board 核对现有任务，待成员提交证据、所有任务结算后调用 complete_run。" +
        (active ? "如需继续本轮，调用 team_swarm_plan 提交任务或 pool，省略 newRun。" : "");
      return { ...result, appendSystemPrompt: [...(result.appendSystemPrompt ?? []), guidance] };
    }
    return result;
  });
  function rememberEndedLabels(agentId: string, labels: Readonly<Record<string, string>>) {
    const immutable = extractIdentityLabels(labels);
    // An overlapping archive can outlive this entry in either bounded cache.
    for (const pending of inFlightEndTokens.get(agentId) ?? []) pending.labels = immutable;
    const commander = immutable[LABEL_KEYS.kind]?.toLowerCase() === SESSION_KIND_COMMANDER && !immutable[LABEL_KEYS.role];
    const cache = commander ? closedLabelCommanderLabels : recentEndedLabels;
    recentEndedLabels.delete(agentId);
    closedLabelCommanderLabels.delete(agentId);
    cache.set(agentId, immutable);
    if (cache.size > MAX_RECENT_ENDED_LABELS) cache.delete(cache.keys().next().value!);
  }

  async function onAgentEnded(
    paseo: HostPaseoApi, agent: PluginHookAgent & { openSeq?: number; labels?: Readonly<Record<string, string>> }, archived = false,
  ) {
    if (disposed) return;
    observePaseo(paseo);
    const agentId = agent.id;
    const opened = runtime.opened.get(agentId);
    const nonce = parseSwarmAgentMarkers(null, agent.metadata).createNonce;
    if (opened && agent.openSeq != null && agent.openSeq !== opened.openSeq) return;
    if (nonce && opened && opened.swarmNonce !== nonce) return;
    // An empty label set is a known observation. Only a missing one needs a host read.
    let labels = agent.labels ?? opened?.openLabels ?? closedLabelCommanderLabels.get(agentId) ?? recentEndedLabels.get(agentId);
    const recoverLabels = labels === undefined && !!agent.parentAgentId;
    // Native close/archive events have no open sequence. A live host row after
    // delivery can belong to a newer open, even with the same creation nonce.
    const verifyOpen = agent.openSeq == null && opened && (opened.swarmMarked || (opened.identity.isCommander && trackingSwarm()));
    if (recoverLabels || verifyOpen) {
      // A session can reopen and close again before this read returns. Its
      // new open invalidates every outstanding read for the previous lifetime.
      const pending: PendingEndLookup | undefined = opened ? undefined : {};
      if (pending) {
        const tokens = inFlightEndTokens.get(agentId) ?? new Set<PendingEndLookup>();
        tokens.add(pending);
        inFlightEndTokens.set(agentId, tokens);
      }
      try {
        const current: HostAgent | null = await readAgentBounded(paseo, agentId, swarmRuntime.signal);
        if (disposed || (pending && !inFlightEndTokens.get(agentId)?.has(pending))) return;
        if (opened && runtime.opened.get(agentId)?.openSeq !== opened.openSeq) return;
        if (agent.openSeq == null && current && !current.archivedAt && current.status !== "closed" && current.status !== "error") return;
        if (recoverLabels) {
          if (current) {
            labels = current.labels;
            agent = {
              ...agent, parentAgentId: agent.parentAgentId ?? current.parentAgentId ?? null,
              metadata: agent.metadata ?? current.metadata,
            };
          } else {
            // A concurrent close may have recovered this lifetime's labels during the read.
            labels = pending?.labels ?? closedLabelCommanderLabels.get(agentId) ?? recentEndedLabels.get(agentId);
          }
        }
      } finally {
        if (pending) {
          const tokens = inFlightEndTokens.get(agentId);
          if (tokens?.delete(pending) && !tokens.size) inFlightEndTokens.delete(agentId);
        }
      }
    }
    const identity = resolveSessionIdentity({ ...agent, labels });
    if (archived) {
      inFlightEndTokens.delete(agentId);
      recentEndedLabels.delete(agentId);
      closedLabelCommanderLabels.delete(agentId);
    } else if (labels !== undefined) {
      rememberEndedLabels(agentId, labels);
    }
    void swarmRuntime.onAgentEnded(paseo, {
      ...agent, labels: opened?.swarmLabels ? { ...opened.swarmLabels, ...labels } : labels,
      identity, openSeq: agent.openSeq ?? opened?.openSeq, parentServerId: identity.parentServerId,
    }, archived).catch(() => {});
    rpcServices.invalidate("directory", agent, paseo);
    pendingWakeups.delete(agentId);
    emptyRoots.delete(agentId);
    runtime.opened.delete(agentId);
    if (archived) {
      runtime.configGeneration.delete(agentId);
      runtime.cancelAutoArchive?.(agentId);
    }
    earlyTurns.delete(agentId);
    titleTurns.end(agentId);
    desktopQaCoordinator?.onAgentEnded(agentId);
  }
  async function turnCommander(paseo: HostPaseoApi, agent: PluginHookAgent) {
    const parentId = agent.parentAgentId;
    if (!parentId) return;
    const cached = runtime.opened.get(agent.id);
    const current = cached ? null : await readAgentBounded(paseo, agent.id, swarmRuntime.signal);
    if (!cached && (!current || current.archivedAt)) return;
    const identity = cached?.identity ?? resolveSessionIdentity(current!);
    if ((identity.kind !== "team-member" && identity.kind !== "unmanaged-child") ||
        !hasLocalParent(paseo, identity, parentId)) return;
    const markers = parseSwarmAgentMarkers(current?.labels, current?.metadata ?? agent.metadata);
    const knownParent = runtime.opened.get(parentId)?.identity;
    if (!cached?.swarmMarked && !markers.runId && knownParent?.kind !== "team-member") return parentId;
    const serverId = swarmServerId(paseo, agent.id);
    if (!serverId || swarmServerId(paseo, parentId) !== serverId) return;
    if (cached?.swarmRootCommanderId) {
      if (swarmServerId(paseo, cached.swarmRootCommanderId) === serverId) return cached.swarmRootCommanderId;
      return;
    }
    const parent = await readAgentBounded(paseo, parentId, swarmRuntime.signal);
    if (!parent || parent.archivedAt) return;
    const parentIdentity = resolveSessionIdentity(parent);
    if (parentIdentity.isCommander) return parentId;
    const rootId = parentIdentity.parentAgentId;
    if (parentIdentity.kind !== "team-member" || !rootId || !hasLocalParent(paseo, parentIdentity, rootId) ||
        swarmServerId(paseo, rootId) !== serverId) return;
    const root = await readAgentBounded(paseo, rootId, swarmRuntime.signal);
    if (!root || root.archivedAt || !resolveSessionIdentity(root).isCommander) return;
    const child = current ?? await readAgentBounded(paseo, agent.id, swarmRuntime.signal);
    if (!child) return;
    const state = await loadRun(paseo, rootId);
    const chain = new Map([[rootId, root], [parentId, parent], [agent.id, child]]);
    if (state && resolveSwarmBinding(state, agent.id, chain, 2)?.roleKind === "helper") return rootId;
  }
  async function trackWakeup(paseo: HostPaseoApi, id: string) {
    const opened = runtime.opened.get(id);
    const rootCommanderId = opened?.swarmRootCommanderId;
    if (!rootCommanderId) return;
    const serverId = swarmServerId(paseo, id);
    if (!serverId) return;
    // A newer turn or a close invalidates an in-flight host read.
    const check = { serverId, rootCommanderId, confirmed: false };
    pendingWakeups.set(id, check);
    const current = await readAgentBounded(paseo, id, swarmRuntime.signal);
    if (pendingWakeups.get(id) !== check) return;
    if (opened === runtime.opened.get(id) && current?.nextTurnPending && !current.archivedAt && current.status !== "closed") {
      check.confirmed = true;
    } else pendingWakeups.delete(id);
  }
  const lifecycleHooks = [
    server.addHook("agent.create.after", async ({ agent }, context) => {
      observePaseo(context.paseo);
      rpcServices.invalidate("directory", agent, context.paseo);
      if (trackingSwarm() && !agent.background) void swarmRuntime.onAgentCreated(context.paseo, agent).catch(() => {});
    }),
    server.addHook("agent.turn.before", async ({ agent, turnId }, context) => {
      observePaseo(context.paseo);
      if (agent.background || disposed) return;
      pendingWakeups.delete(agent.id);
      rpcServices.invalidate("directory", agent, context.paseo);
      if (trackingSwarm()) {
        const openSeq = runtime.opened.get(agent.id)?.openSeq;
        void swarmRuntime.onAgentTurnBefore(context.paseo, { ...agent, openSeq }, turnId).catch(() => {});
      }
      titleTurns.begin(agent.id, turnId);
      if (!agent.parentAgentId) return;
      // Record the host turn synchronously, even before settings or labels
      // are available. This token alone never authorizes a QA operation.
      const identity = runtime.opened.get(agent.id)?.identity ?? resolveSessionIdentity(agent);
      if (identity.isCommander || identity.kind === "conflict" || identity.kind === "background") return;
      if (desktopQaCoordinator) desktopQaCoordinator.onAgentTurnBefore(agent.id, turnId);
      else earlyTurns.set(agent.id, turnId);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
      observePaseo(context.paseo);
      titleTurns.end(agent.id, turnId);
      if (earlyTurns.get(agent.id) === turnId) earlyTurns.delete(agent.id);
      // Fence a failed/canceled delivery before releasing any Desktop QA waiter.
      if (!disposed && !agent.background && trackingSwarm()) {
        const openSeq = runtime.opened.get(agent.id)?.openSeq;
        void swarmRuntime.onAgentTurnAfter(context.paseo, { ...agent, openSeq }, turnId, outcome?.kind ?? "completed")
          .catch(() => {});
        void trackWakeup(context.paseo, agent.id).catch(() => {});
      }
      desktopQaCoordinator?.onAgentTurnAfter(agent.id, turnId);
      if (disposed || agent.background) return;
      rpcServices.invalidate("directory", agent, context.paseo);
      void turnCommander(context.paseo, agent).then(rootId => {
        if (rootId && !disposed) scheduleAutoArchive(context.paseo, rootId);
      }).catch(() => {});
    }),
    server.addHook("agent.permission.before", async ({ agent, request }, context) => {
      observePaseo(context.paseo);
      if (agent.background || disposed || !isReady() || !cache.getSettings().enabled) return;
      void swarmRuntime.onAgentPermissionRequested(context.paseo, agent, request).catch(() => {});
      rpcServices.invalidate("directory", agent, context.paseo);
    }),
    server.addHook("agent.permission.after", async ({ agent, requestId, resolution }, context) => {
      observePaseo(context.paseo);
      if (agent.background || disposed) return;
      void swarmRuntime.onAgentPermissionResolved(context.paseo, agent, requestId, resolution).catch(() => {});
      rpcServices.invalidate("directory", agent, context.paseo);
    }),
    server.addHook("agent.close.after", async ({ agent }, context) => onAgentEnded(context.paseo, agent)),
    server.addHook("agent.archive.after", async ({ agent }, context) => onAgentEnded(context.paseo, agent, true)),
  ];
  rpcServices = registerTeamRpcs(server, { ...cache, getStatus: titleSettingsStatus }, homeDir, catalogCache, rosterHistory,
    getProtectedAgentIds, coordinator, sessionTitleWriter, runtime, swarmRuntime);

  return async () => {
    disposed = true;
    runtime.opened.clear();
    recentEndedLabels.clear();
    closedLabelCommanderLabels.clear();
    inFlightEndTokens.clear();
    runtime.configGeneration.clear();
    pendingWakeups.clear();
    emptyRoots.clear();
    earlyTurns.clear();
    titleTurns.clear();
    sessionTitleWriter.clearCache();
    cancelAutoArchive();
    const swarmCleanup = swarmRuntime.dispose();
    desktopQaCoordinator?.dispose();
    const results = await Promise.allSettled([
      rpcServices.dispose(), swarmCleanup, workflowStore?.flush(),
      Promise.resolve().then(removeCreateHook),
      Promise.resolve().then(removeOpenHook),
      ...lifecycleHooks.map((remove) => Promise.resolve().then(remove)),
      Promise.resolve().then(unsubscribeReady),
      Promise.resolve().then(unsubscribeSettings),
      cache.dispose(),
      Promise.resolve().then(() => catalogCache.dispose()),
      Promise.resolve().then(() => rosterHistory.clear()),
    ]);
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Unable to release all team manager plugin resources.");
  };
}
