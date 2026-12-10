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
  const cache = createSettingsCache(server);
  let syncRevision = 0;
  const unsubscribeSettings = cache.subscribe((next, prev) => {
    if (computeTeamSyncFingerprint(next) !== computeTeamSyncFingerprint(prev)) syncRevision++;
  });
  const catalogCache = createProviderCatalogCache(homeDir);
  const rosterHistory = createRosterHistory();
  const rosterTool = createRosterTool(cache.getSettings, homeDir, catalogCache, rosterHistory);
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
      const currentSettings = cache.getSettings();
      const parentEffective = parent && resolveEffectiveTeamConfig({ ...parent, settings: currentSettings, homeDir });
      return applyAgentOpenBefore(request, currentSettings, commanderTools, homeDir, [], [], parentEffective);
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
    const currentSettings = cache.getSettings();
    return applyAgentOpenBefore(request, currentSettings, commanderTools, homeDir, providers,
      revision === syncRevision ? driftedSubagents : []);
  });
  registerTeamRpcs(server, cache, homeDir, catalogCache, rosterHistory);

  return async () => {
    const results = await Promise.allSettled([
      Promise.resolve().then(removeCreateHook),
      Promise.resolve().then(removeOpenHook),
      Promise.resolve().then(unsubscribeSettings),
      cache.dispose(),
      Promise.resolve().then(() => catalogCache.dispose()),
      Promise.resolve().then(() => rosterHistory.clear()),
    ]);
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Unable to release all team manager plugin resources.");
  };
}
