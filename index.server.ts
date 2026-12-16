import { applyDesktopQaPatch } from "./shared/desktop-qa-settings.ts";
import { WorkflowStore } from "./server/workflow-store.ts";
import { homedir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { resolvePresetMembers } from "./shared/catalog-defaults.ts";
import { isSubagentLabels, readLabelValue, resolveEffectiveTeamConfig } from "./shared/policy.ts";
import { computeTeamSyncFingerprint, METADATA_KEYS, PARENT_AGENT_ID_LABEL } from "./shared/settings.ts";
import { applyAgentCreateBefore, applyAgentOpenBefore, resolveAgentCreateMember } from "./server/hooks.ts";
import type { HostPaseoApi } from "./server/paseo-types.ts";
import { registerTeamRpcs } from "./server/rpc.ts";
import { createRosterHistory } from "./server/roster-history.ts";
import { createSettingsCache } from "./server/settings-cache.ts";
import { createRosterTool, createUpdateMemberModelTool, listCommanderDriftedSubagents } from "./server/tools.ts";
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

export default function contribute(server: PluginServerContext) {
  const homeDir = homedir();
  let desktopQaCoordinator: DesktopQaCoordinator | undefined;
  const cache = createSettingsCache(server, () => desktopQaCoordinator?.reset());
  const desktopEnabled = () => cache.getStatus() === "ready" && cache.getSettings().enabled && cache.getSettings().desktopQA.enabled;
  const effectiveSettings = () => cache.getStatus() === "ready" ? cache.getSettings()
    : applyDesktopQaPatch(cache.getSettings(), { enabled: false });
  let workflowStore: WorkflowStore | undefined;
  let desktopQaTool: ReturnType<typeof createDesktopQaLockTool> | undefined;
  const coordinator = () => {
    if (!desktopEnabled()) return;
    if (!desktopQaCoordinator) {
      workflowStore = new WorkflowStore({ enabled: () => desktopEnabled() && cache.getSettings().desktopQA.reuseWorkflows });
      desktopQaCoordinator = new DesktopQaCoordinator({ workflowStore, isEnabled: desktopEnabled });
    }
    return desktopQaCoordinator;
  };
  const desktopTool = () => {
    const lock = coordinator();
    if (lock) return desktopQaTool ??= createDesktopQaLockTool(cache.getSettings, homeDir, lock, cache.getStatus);
  };
  let syncRevision = 0;
  const unsubscribeSettings = cache.subscribe((next, prev) => {
    if (!desktopEnabled() || JSON.stringify(next.desktopQA) !== JSON.stringify(prev.desktopQA)) desktopQaCoordinator?.reset();
    if (computeTeamSyncFingerprint(next) !== computeTeamSyncFingerprint(prev)) syncRevision++;
  });
  const catalogCache = createProviderCatalogCache(homeDir);
  const rosterHistory = createRosterHistory();
  const rosterTool = createRosterTool(effectiveSettings, homeDir, catalogCache, rosterHistory, coordinator);
  const updateMemberModelTool = createUpdateMemberModelTool(cache.getSettings, homeDir, catalogCache);
  const commanderTools = [rosterTool, updateMemberModelTool];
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
    const currentSettings = effectiveSettings();
    return applyAgentOpenBefore(request, currentSettings, commanderTools, homeDir, providers,
      revision === syncRevision ? driftedSubagents : []);
  });
  const desktopHooks = [
    server.addHook("agent.turn.before", async ({ agent, turnId }) => {
      if (agent.parentAgentId && !agent.background) coordinator()?.onAgentTurnBefore(agent.id, turnId);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId }) => desktopQaCoordinator?.onAgentTurnAfter(agent.id, turnId)),
    server.addHook("agent.close.after", async ({ agent }) => desktopQaCoordinator?.onAgentEnded(agent.id)),
    server.addHook("agent.archive.after", async ({ agent }) => desktopQaCoordinator?.onAgentEnded(agent.id)),
  ];
  registerTeamRpcs(server, cache, homeDir, catalogCache, rosterHistory);

  return async () => {
    desktopQaCoordinator?.dispose();
    await workflowStore?.flush();
    const results = await Promise.allSettled([
      Promise.resolve().then(removeCreateHook),
      Promise.resolve().then(removeOpenHook),
      ...desktopHooks.map((remove) => Promise.resolve().then(remove)),
      Promise.resolve().then(unsubscribeSettings),
      cache.dispose(),
      Promise.resolve().then(() => catalogCache.dispose()),
      Promise.resolve().then(() => rosterHistory.clear()),
    ]);
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Unable to release all team manager plugin resources.");
  };
}
