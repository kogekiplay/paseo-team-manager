import { join } from "node:path";
import { FreefallHealthService } from "./server/freefall-health.ts";
import { MacAccessibilityReader } from "./server/macos-ax-reader.ts";
import { applyDesktopQaPatch, resolveDesktopQaSettings } from "./shared/desktop-qa-settings.ts";
import { WorkflowStore } from "./server/workflow-store.ts";
import { homedir } from "node:os";
import type { PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import { resolvePresetMembers } from "./shared/catalog-defaults.ts";
import { isSubagentLabels, readLabelValue, resolveEffectiveTeamConfig } from "./shared/policy.ts";
import { computeTeamSyncFingerprint, METADATA_KEYS, PARENT_AGENT_ID_LABEL } from "./shared/settings.ts";
import { applyAgentCreateBefore, applyAgentOpenBefore, canOfferSessionRename, resolveAgentCreateMember } from "./server/hooks.ts";
import type { HostPaseoApi } from "./server/paseo-types.ts";
import { registerTeamRpcs } from "./server/rpc.ts";
import { createRosterHistory } from "./server/roster-history.ts";
import { createSettingsCache } from "./server/settings-cache.ts";
import { autoArchiveCommanderSubagents, createRenameSessionTool, createRosterTool, createUpdateMemberModelTool, listCommanderDriftedSubagents, SessionTitleTurns } from "./server/tools.ts";
import { createPaseoCliSessionTitleWriter, probeSessionTitleCapability, type SessionTitleWriter } from "./server/session-title.ts";
import { createProviderCatalogCache } from "./server/provider-catalog-cache.ts";
import { DesktopQaCoordinator } from "./server/desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "./server/desktop-qa-tool.ts";

async function readParentAgent(paseo: HostPaseoApi, parentId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 500); });
  try {
    const result = await Promise.race([paseo.agents.ref(parentId).refresh(), timeout]);
    return result?.agent ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export default function contribute(server: PluginServerContext, sessionTitleWriter: SessionTitleWriter = createPaseoCliSessionTitleWriter()) {
  const homeDir = homedir();
  let desktopQaCoordinator: DesktopQaCoordinator | undefined;
  const getProtectedAgentIds = () => desktopQaCoordinator?.getProtectedAgentIds() ?? new Set<string>();
  const archiveJobs = new Map<string, AbortController>();
  const archiveCooldowns = new Map<string, ReturnType<typeof setTimeout>>();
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
  const desktopEnabled = () => cache.getStatus() === "ready" && cache.getSettings().enabled && cache.getSettings().desktopQA.enabled;
  const effectiveSettings = () => cache.getStatus() === "ready" ? cache.getSettings()
    : applyDesktopQaPatch(cache.getSettings(), { enabled: false });
  let workflowStore: WorkflowStore | undefined;
  let desktopQaTool: ReturnType<typeof createDesktopQaLockTool> | undefined;
  const coordinator = () => {
    if (!desktopEnabled()) return;
    if (!desktopQaCoordinator) {
      const directory = join(process.env.PASEO_HOME || join(homeDir, ".paseo"), "plugin-data", "paseo-team-manager", "v2");
      workflowStore = new WorkflowStore({ directory, enabled: () => desktopEnabled() && cache.getSettings().desktopQA.reuseWorkflows });
      desktopQaCoordinator = new DesktopQaCoordinator({ workflowStore, isEnabled: desktopEnabled,
        health: new FreefallHealthService(), reader: new MacAccessibilityReader(),
        getPolicy: () => resolveDesktopQaSettings(cache.getSettings()),
      });
    }
    return desktopQaCoordinator;
  };
  const desktopTool = () => {
    const lock = coordinator();
    if (lock) return desktopQaTool ??= createDesktopQaLockTool(cache.getSettings, homeDir, lock, cache.getStatus);
  };
  let syncRevision = 0;
  const unsubscribeSettings = cache.subscribe((next, prev) => {
    if (!desktopEnabled() || JSON.stringify(resolveDesktopQaSettings(next)) !== JSON.stringify(resolveDesktopQaSettings(prev))) desktopQaCoordinator?.reset();
    if (computeTeamSyncFingerprint(next) !== computeTeamSyncFingerprint(prev)) {
      syncRevision++;
      cancelAutoArchive();
    } else if (!next.autoArchiveStaleSubagents) cancelAutoArchive();
  });
  const catalogCache = createProviderCatalogCache(homeDir);
  const rosterHistory = createRosterHistory();
  const rosterTool = createRosterTool(effectiveSettings, homeDir, catalogCache, rosterHistory, coordinator);
  const updateMemberModelTool = createUpdateMemberModelTool(cache.getSettings, homeDir, catalogCache);
  const commanderTools = [rosterTool, updateMemberModelTool];
  const titleTurns = new SessionTitleTurns();
  const titleSettingsStatus = () => disposed ? "invalid" : cache.getStatus();
  const renameTool = createRenameSessionTool(cache.getSettings, homeDir, sessionTitleWriter, titleSettingsStatus, titleTurns);
  function scheduleAutoArchive(paseo: HostPaseoApi, commanderId: string, openingCommander?: PluginHookRequests["agent.open.before"]) {
    void cache.waitReady().then(async () => {
      const settings = cache.getSettings();
      if (disposed || cache.getStatus() !== "ready" || !settings.enabled || !settings.autoArchiveStaleSubagents ||
          archiveJobs.has(commanderId) || archiveCooldowns.has(commanderId)) return;
      const job = new AbortController();
      archiveJobs.set(commanderId, job);
      try {
        await autoArchiveCommanderSubagents(paseo, commanderId, settings, homeDir, {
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
    const providers = await catalogCache.ensureFresh(context.paseo, { cwd: request.config.cwd });
    return applyAgentCreateBefore(request, cache.getSettings(), homeDir, providers);
  });
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.purpose === "history" || request.background) return;
    await cache.waitReady();
    if (!cache.isReady()) return;
    const settings = cache.getSettings();
    if (!settings.enabled) return;
    const effective = resolveEffectiveTeamConfig({ ...request, settings, homeDir });
    if (isSubagentLabels(request.labels)) {
      if (request.metadata?.[METADATA_KEYS.teamEnabled] === false) return;
      const parentId = readLabelValue(request.labels, PARENT_AGENT_ID_LABEL);
      const parent = !effective.enabled && parentId ? await readParentAgent(context.paseo, parentId) : null;
      const currentSettings = effectiveSettings();
      const parentEffective = parent && resolveEffectiveTeamConfig({ ...parent, settings: currentSettings, homeDir });
      return applyAgentOpenBefore(request, currentSettings, commanderTools, homeDir, [], [], parentEffective, desktopTool());
    }
    if (!effective.enabled) return;
    const providers = await catalogCache.ensureFresh(context.paseo, { cwd: request.cwd });
    const revision = syncRevision;
    const { enabled, preset, presetId } = resolveEffectiveTeamConfig({ ...request, settings: cache.getSettings(), homeDir });
    if (!enabled) return;
    const { resolved } = resolvePresetMembers(preset, providers, request.provider);
    const driftedSubagents = await listCommanderDriftedSubagents(
      context.paseo, request.agentId, resolved, presetId, { catalogProviders: providers },
    );
    const canRename = titleSettingsStatus() === "ready" && canOfferSessionRename(request, cache.getSettings(), homeDir) &&
      (await probeSessionTitleCapability(sessionTitleWriter, () => context.paseo.agents.ref(request.agentId)?.address?.serverId, context.signal)).available;
    const currentSettings = effectiveSettings();
    const tools = canRename && revision === syncRevision && titleSettingsStatus() === "ready" && !context.signal?.aborted
      ? [...commanderTools, renameTool] : commanderTools;
    if (revision === syncRevision) scheduleAutoArchive(context.paseo, request.agentId, request);
    return applyAgentOpenBefore(request, currentSettings, tools, homeDir, providers,
      revision === syncRevision ? driftedSubagents : []);
  });
  function onAgentEnded(agentId: string) {
    titleTurns.end(agentId);
    desktopQaCoordinator?.onAgentEnded(agentId);
  }
  const lifecycleHooks = [
    server.addHook("agent.turn.before", async ({ agent, turnId }) => {
      if (!agent.parentAgentId && !agent.background) titleTurns.begin(agent.id, turnId);
      if (agent.parentAgentId && !agent.background) coordinator()?.onAgentTurnBefore(agent.id, turnId);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId }, context) => {
      titleTurns.end(agent.id, turnId);
      desktopQaCoordinator?.onAgentTurnAfter(agent.id, turnId);
      if (agent.parentAgentId && !agent.background) scheduleAutoArchive(context.paseo, agent.parentAgentId);
    }),
    server.addHook("agent.close.after", async ({ agent }) => onAgentEnded(agent.id)),
    server.addHook("agent.archive.after", async ({ agent }) => onAgentEnded(agent.id)),
  ];
  registerTeamRpcs(server, { ...cache, getStatus: titleSettingsStatus }, homeDir, catalogCache, rosterHistory, getProtectedAgentIds, coordinator, sessionTitleWriter);

  return async () => {
    disposed = true;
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
