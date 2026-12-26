import { join } from "node:path";
import { FreefallModelHealthService } from "./server/freefall-model-health.ts";
import { FreefallPixelAdapter } from "./server/freefall-pixel-adapter.ts";
import { createFreefallAxAdapter } from "./server/freefall-ax-adapter.ts";
import { FreefallHealthService } from "./server/freefall-health.ts";
import { MacAccessibilityReader } from "./server/macos-ax-reader.ts";
import { applyDesktopQaPatch, resolveDesktopQaSettings, resolveDesktopQaDeciderPolicy } from "./shared/desktop-qa-settings.ts";
import { WorkflowStore } from "./server/workflow-store.ts";
import { homedir } from "node:os";
import type { PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import { resolvePresetMembers } from "./shared/catalog-defaults.ts";
import { resolveSessionIdentity, readLabelValue, resolveEffectiveTeamConfig } from "./shared/policy.ts";
import { computeTeamSyncFingerprint, METADATA_KEYS, LABEL_KEYS } from "./shared/settings.ts";
import { resolveSwarmModeState } from "./shared/swarm-mode.ts";
import { applyAgentCreateBefore, applyAgentOpenBefore, canOfferSessionRename, resolveAgentCreateMember, readAgentBounded, sessionModeKey, summarizeCapabilities, type SessionRuntime } from "./server/hooks.ts";
import type { HostPaseoApi } from "./server/paseo-types.ts";
import { hasLocalParent } from "./server/agent-message-queue.ts";
import { registerTeamRpcs } from "./server/rpc.ts";
import { createRosterHistory } from "./server/roster-history.ts";
import { createSettingsCache } from "./server/settings-cache.ts";
import { autoArchiveCommanderSubagents, createRenameSessionTool, createRosterTool, createUpdateMemberModelTool, listCommanderDriftedSubagents, SessionTitleTurns } from "./server/tools.ts";
import { createPaseoCliSessionTitleWriter, probeSessionTitleCapability, type SessionTitleWriter } from "./server/session-title.ts";
import { createProviderCatalogCache } from "./server/provider-catalog-cache.ts";
import { DesktopQaCoordinator } from "./server/desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "./server/desktop-qa-tool.ts";

export default function contribute(server: PluginServerContext, sessionTitleWriter: SessionTitleWriter = createPaseoCliSessionTitleWriter()) {
  const homeDir = homedir();
  let desktopQaCoordinator: DesktopQaCoordinator | undefined;
  const earlyTurns = new Map<string, string | null>();
  const getProtectedAgentIds = () => desktopQaCoordinator?.getProtectedAgentIds() ?? new Set<string>();
  const archiveJobs = new Map<string, AbortController>();
  const archiveCooldowns = new Map<string, ReturnType<typeof setTimeout>>();
  const runtime: SessionRuntime = {
    opened: new Map(), configGeneration: new Map(),
    cancelAutoArchive(id) {
      archiveJobs.get(id)?.abort();
      archiveJobs.delete(id);
      clearTimeout(archiveCooldowns.get(id));
      archiveCooldowns.delete(id);
    },
  };
  let disposed = false;
  function cancelAutoArchive() {
    for (const job of archiveJobs.values()) job.abort();
    archiveJobs.clear();
    for (const timer of archiveCooldowns.values()) clearTimeout(timer);
    archiveCooldowns.clear();
  }
  const cache = createSettingsCache(server, () => {
    desktopQaCoordinator?.reset();
    cancelAutoArchive();
  });
  const desktopEnabled = () => !disposed && cache.getStatus() === "ready" && cache.getSettings().enabled && cache.getSettings().desktopQA.enabled;
  const effectiveSettings = () => cache.getStatus() === "ready" ? cache.getSettings()
    : applyDesktopQaPatch(cache.getSettings(), { enabled: false });
  let workflowStore: WorkflowStore | undefined;
  let desktopQaTool: ReturnType<typeof createDesktopQaLockTool> | undefined;
  const coordinator = () => {
    if (!desktopEnabled()) return;
    if (!desktopQaCoordinator) {
      const directory = join(process.env.PASEO_HOME || join(homeDir, ".paseo"), "plugin-data", "paseo-team-manager");
      const reader = new MacAccessibilityReader();
      workflowStore = new WorkflowStore({ directory, enabled: () => desktopEnabled() && cache.getSettings().desktopQA.reuseWorkflows });
      desktopQaCoordinator = new DesktopQaCoordinator({ workflowStore, isEnabled: desktopEnabled,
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
    if (lock) return desktopQaTool ??= createDesktopQaLockTool(cache.getSettings, homeDir, lock, cache.getStatus,
      id => runtime.configGeneration.get(id)?.generation ?? 0);
  };
  let syncRevision = 0;
  function modelAuthorization(settings: ReturnType<typeof cache.getSettings>) {
    const { planner, decider } = resolveDesktopQaSettings(settings);
    const { fallbackEnabled, fallbackProviders, authorizedProviders } = resolveDesktopQaDeciderPolicy(settings);
    // Fallback order is significant, authorization membership is not ordered.
    return JSON.stringify([planner, decider, fallbackEnabled, fallbackProviders, [...authorizedProviders].sort()]);
  }
  const unsubscribeSettings = cache.subscribe((next, prev) => {
    const modelChanged = modelAuthorization(next) !== modelAuthorization(prev);
    if (!desktopEnabled() || modelChanged || JSON.stringify(resolveDesktopQaSettings(next)) !== JSON.stringify(resolveDesktopQaSettings(prev)))
      desktopQaCoordinator?.reset(modelChanged);
    if (computeTeamSyncFingerprint(next) !== computeTeamSyncFingerprint(prev)) {
      syncRevision++;
      cancelAutoArchive();
    } else if (!next.autoArchiveStaleSubagents) cancelAutoArchive();
  });
  const catalogCache = createProviderCatalogCache(homeDir);
  const rosterHistory = createRosterHistory();
  const rosterTool = createRosterTool(effectiveSettings, homeDir, catalogCache, rosterHistory, coordinator, undefined,
    () => !disposed && cache.isReady() && cache.getStatus() === "ready");
  const updateMemberModelTool = createUpdateMemberModelTool(cache.getSettings, homeDir, catalogCache);
  const commanderTools = [rosterTool, updateMemberModelTool];
  const titleTurns = new SessionTitleTurns();
  const titleSettingsStatus = () => disposed ? "invalid" : cache.getStatus();
  const renameTool = createRenameSessionTool(cache.getSettings, homeDir, sessionTitleWriter, titleSettingsStatus, titleTurns);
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
          catalogCache, getProtectedAgentIds, signal: job.signal, openingCommander,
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
    await cache.waitReady();
    if (!cache.isReady() || !resolveAgentCreateMember(request, cache.getSettings(), homeDir)) return;
    const catalog = await catalogCache.ensureFreshDetailed(context.paseo, { cwd: request.config.cwd });
    return applyAgentCreateBefore(request, cache.getSettings(), homeDir, catalog);
  });
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.purpose === "history" || disposed) return;
    const config = runtime.configGeneration.get(request.agentId);
    if (config && config.openedGeneration < config.generation && config.mode !== sessionModeKey(request.metadata)) return;
    if (config && !config.reloading) config.openedGeneration = config.generation;
    const identity = resolveSessionIdentity(request);
    runtime.opened.set(request.agentId, { identity, capabilities: summarizeCapabilities(request.capabilities) });
    if (request.background) return;
    await cache.waitReady();
    if (!cache.isReady()) return;
    const settings = cache.getSettings();
    if (!settings.enabled) return;
    if (identity.kind === "team-member") {
      if (request.metadata?.[METADATA_KEYS.teamEnabled] === false) return;
      const presetLabel = readLabelValue(request.labels, LABEL_KEYS.preset);
      const local = resolveEffectiveTeamConfig({ settings, workspaceId: request.workspaceId, cwd: request.cwd, metadata: request.metadata, homeDir });
      const needParent = !local.enabled || !settings.presets.some(({ id }) => id === presetLabel);
      const parent = needParent && identity.parentAgentId && hasLocalParent(context.paseo, identity, identity.parentAgentId)
        ? await readAgentBounded(context.paseo, identity.parentAgentId) : null;
      const currentSettings = effectiveSettings();
      const parentEffective = parent && !parent.archivedAt && resolveSessionIdentity(parent).isCommander
        ? resolveEffectiveTeamConfig({ ...parent, settings: currentSettings, homeDir }) : null;
      return applyAgentOpenBefore(request, currentSettings, commanderTools, homeDir, [], [], parentEffective, desktopTool);
    }
    if (!identity.isCommander || !resolveEffectiveTeamConfig({ ...request, settings, homeDir }).enabled) return;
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
    const driftedSubagents = await listCommanderDriftedSubagents(
      context.paseo, request.agentId, resolved, presetId, { catalogProviders: providers },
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
    const currentSettings = effectiveSettings();
    const tools = canRename && revision === syncRevision && titleSettingsStatus() === "ready" && !context.signal?.aborted
      ? [...commanderTools, renameTool] : commanderTools;
    if (runtime.configGeneration.get(request.agentId) !== config) return;
    if (revision === syncRevision) scheduleAutoArchive(context.paseo, request.agentId, request);
    const driftCurrent = revision === syncRevision && catalog === driftCatalog && fresh === catalog.fresh;
    return applyAgentOpenBefore(request, currentSettings, tools, homeDir, catalog,
      driftCurrent ? { driftedSubagents, swarmMode: openSwarm } : []);
  });
  function onAgentEnded(agentId: string, archived = false) {
    runtime.opened.delete(agentId);
    if (archived) {
      runtime.configGeneration.delete(agentId);
      runtime.cancelAutoArchive?.(agentId);
    }
    earlyTurns.delete(agentId);
    titleTurns.end(agentId);
    desktopQaCoordinator?.onAgentEnded(agentId);
  }
  async function turnIdentity(paseo: HostPaseoApi, agent: { id: string; parentAgentId: string | null }) {
    const cached = runtime.opened.get(agent.id)?.identity;
    if (cached) return cached.parentAgentId === agent.parentAgentId ? cached : null;
    const current = await readAgentBounded(paseo, agent.id);
    if (!current || current.archivedAt) return null;
    const identity = resolveSessionIdentity(current);
    return identity.parentAgentId === agent.parentAgentId ? identity : null;
  }
  const lifecycleHooks = [
    server.addHook("agent.turn.before", async ({ agent, turnId }) => {
      if (agent.background || disposed) return;
      titleTurns.begin(agent.id, turnId);
      if (!agent.parentAgentId) return;
      // Record the host turn synchronously, even before settings or labels
      // are available. This token alone never authorizes a QA operation.
      const identity = runtime.opened.get(agent.id)?.identity ?? resolveSessionIdentity(agent);
      if (identity.isCommander || identity.kind === "conflict" || identity.kind === "background") return;
      if (desktopQaCoordinator) desktopQaCoordinator.onAgentTurnBefore(agent.id, turnId);
      else earlyTurns.set(agent.id, turnId);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId }, context) => {
      titleTurns.end(agent.id, turnId);
      if (earlyTurns.get(agent.id) === turnId) earlyTurns.delete(agent.id);
      desktopQaCoordinator?.onAgentTurnAfter(agent.id, turnId);
      if (!agent.parentAgentId || agent.background) return;
      const identity = await turnIdentity(context.paseo, agent);
      if (identity && (identity.kind === "team-member" || identity.kind === "unmanaged-child") &&
          hasLocalParent(context.paseo, identity, agent.parentAgentId)) {
        scheduleAutoArchive(context.paseo, agent.parentAgentId);
      }
    }),
    server.addHook("agent.close.after", async ({ agent }) => onAgentEnded(agent.id)),
    server.addHook("agent.archive.after", async ({ agent }) => onAgentEnded(agent.id, true)),
  ];
  registerTeamRpcs(server, { ...cache, getStatus: titleSettingsStatus }, homeDir, catalogCache, rosterHistory, getProtectedAgentIds, coordinator, sessionTitleWriter, runtime);

  return async () => {
    disposed = true;
    runtime.opened.clear();
    runtime.configGeneration.clear();
    earlyTurns.clear();
    titleTurns.clear();
    sessionTitleWriter.clearCache();
    cancelAutoArchive();
    desktopQaCoordinator?.dispose();
    await workflowStore?.flush();
    const results = await Promise.allSettled([
      Promise.resolve().then(removeCreateHook),
      Promise.resolve().then(removeOpenHook),
      ...lifecycleHooks.map((remove) => Promise.resolve().then(remove)),
      Promise.resolve().then(unsubscribeSettings),
      cache.dispose(),
      Promise.resolve().then(() => catalogCache.dispose()),
      Promise.resolve().then(() => rosterHistory.clear()),
    ]);
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Unable to release all team manager plugin resources.");
  };
}
