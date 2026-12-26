import { isDeepStrictEqual } from "node:util";
import { resolveDesktopQaSettings } from "../shared/desktop-qa-settings.ts";
import type { AgentToolDefinition, PluginHookRequests } from "@getpaseo/plugin/server";
import { resolvePresetMembers, resolveTeamMember } from "../shared/catalog-defaults.ts";
import type { HostPaseoApi } from "./paseo-types.ts";
import type { ProviderCatalogReadResult } from "./provider-catalog-cache.ts";
import type { ProviderCatalogEntry, SessionCapabilitiesSummary } from "../shared/contracts.ts";
import { detectHostPlatform, resolveFreefallRoleTier, type HostPlatform } from "../shared/freefall-qa.ts";
import { findMemberByRole, resolveSessionIdentity, readLabelValue, resolveEffectiveTeamConfig, resolveSubagentRoleId, type EffectiveTeamConfig, type SessionIdentity } from "../shared/policy.ts";
import { isSessionTitleTeamEnabled, resolveSessionTitleManagementState } from "../shared/session-title.ts";
import { buildCommanderPrompt, buildSubagentRolePrompt, type DriftedSubagentPromptItem } from "../shared/prompt-builder.ts";
import { LABEL_KEYS, METADATA_KEYS, SESSION_KIND_COMMANDER, type TeamSettingsValues } from "../shared/settings.ts";
import { resolveSwarmModeState, type ResolvedSwarmModeState } from "../shared/swarm-mode.ts";

type OpenRequest = PluginHookRequests["agent.open.before"];

export interface SessionRuntime {
  opened: Map<string, { identity: SessionIdentity; capabilities: SessionCapabilitiesSummary }>;
  configGeneration: Map<string, {
    generation: number;
    openedGeneration: number;
    mode: string;
    reloading: boolean;
  }>;
  cancelAutoArchive?: (agentId: string) => void;
}

// Compare only the metadata written by set_session_mode. A delayed open may
// carry a snapshot from before the last write. Missing and cleared keys agree.
export function sessionModeKey(metadata?: Readonly<Record<string, unknown>> | null) {
  return JSON.stringify([METADATA_KEYS.kind, METADATA_KEYS.teamEnabled, METADATA_KEYS.presetId]
    .map(key => metadata?.[key] ?? null));
}

export function resolveMemberTemplate(
  settings: TeamSettingsValues, roleId: string, scope: Pick<OpenRequest, "labels"> & {
    metadata?: Readonly<Record<string, unknown>> | null;
    workspaceId?: string | null;
    cwd?: string | null;
  }, homeDir: string, parent?: EffectiveTeamConfig | null,
) {
  const { labels, metadata, workspaceId, cwd } = scope;
  const ids = [readLabelValue(labels, LABEL_KEYS.preset), metadata?.[METADATA_KEYS.presetId], parent?.presetId];
  const preferred = ids.map(id => typeof id === "string" ? settings.presets.find(p => p.id === id.trim()) : undefined)
    .find(preset => preset !== undefined) ?? resolveEffectiveTeamConfig({ settings, workspaceId, cwd, homeDir }).basePreset;
  return findMemberByRole(settings, roleId, preferred);
}

export function summarizeCapabilities({ tools, appendSystemPrompt, disabledTools }: OpenRequest["capabilities"]): SessionCapabilitiesSummary {
  const reasons = [];
  if (!tools) reasons.push("tools-unavailable");
  if (!appendSystemPrompt) reasons.push("prompt-unavailable");
  if (disabledTools.length) reasons.push("disabled-tools");
  return { tools, appendSystemPrompt, disabledTools: [...disabledTools], limited: reasons.length > 0, reasons };
}

export async function readAgentBounded(paseo: HostPaseoApi, id: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 500); });
  try {
    const result = await Promise.race([paseo.agents.ref(id).refresh(), timeout]);
    return result?.agent?.id === id ? result.agent : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function resolveAgentCreateMember(
  request: PluginHookRequests["agent.create.before"],
  settings: TeamSettingsValues,
  homeDir: string,
) {
  if (!settings.enabled || !settings.enforceMemberDefaultsOnCreate) return;
  const { config, metadata } = request;
  const metadataRole = metadata?.[METADATA_KEYS.roleId];
  if (typeof metadataRole !== "string" || !metadataRole.trim()) return;
  const roleId = metadataRole.trim().toLowerCase();
  const kind = metadata?.[METADATA_KEYS.kind];
  if ((typeof kind === "string" && kind.trim().toLowerCase() === SESSION_KIND_COMMANDER) ||
      resolveSessionIdentity(request).kind === "conflict") return;
  const { workspaceId } = request;
  const effective = resolveEffectiveTeamConfig({ settings, workspaceId, cwd: config.cwd, metadata, homeDir });
  if (!effective.enabled) return;
  return findMemberByRole(settings, roleId, effective.preset);
}

export type CatalogSnapshotInput = readonly ProviderCatalogEntry[] | ProviderCatalogReadResult;

export function asCatalogRead(catalog: CatalogSnapshotInput): ProviderCatalogReadResult {
  return "providers" in catalog ? catalog : { providers: catalog, fresh: true };
}

export function applyAgentCreateBefore(
  request: PluginHookRequests["agent.create.before"],
  settings: TeamSettingsValues,
  homeDir: string,
  catalog: CatalogSnapshotInput = [],
): PluginHookRequests["agent.create.before"] | undefined {
  const match = resolveAgentCreateMember(request, settings, homeDir);
  if (!match) return;
  const { config, metadata } = request;
  const swarmMode = resolveSwarmModeState(settings.swarmMode);
  const { providers, fresh } = asCatalogRead(catalog);
  const resolved = resolveTeamMember(match.member, providers, config.provider, swarmMode, { catalogFresh: fresh });
  const provider = config.provider.trim().toLowerCase();
  const providerPool = resolved.resolvedPool.filter((spec) => spec.provider.trim().toLowerCase() === provider);
  const model = config.model?.trim();
  const candidate = model ? providerPool.find((spec) => spec.model === model) : providerPool[0];
  if (!candidate) return;

  const { member, preset } = match;
  const providerOptions = config.providerOptions ?? {};
  const missingFeatures = Object.entries(candidate.features).filter(([key]) =>
    !Object.prototype.hasOwnProperty.call(providerOptions, key) || providerOptions[key] === undefined,
  );
  return {
    ...request,
    config: {
      ...config,
      ...(!model && candidate.model ? { model: candidate.model } : {}),
      ...(config.modeId === undefined && candidate.modeId ? { modeId: candidate.modeId } : {}),
      ...(config.thinkingOptionId === undefined && candidate.thinkingOptionId ? { thinkingOptionId: candidate.thinkingOptionId } : {}),
      ...(missingFeatures.length ? { providerOptions: { ...providerOptions, ...Object.fromEntries(missingFeatures) } } : {}),
    },
    metadata: {
      ...metadata,
      [METADATA_KEYS.roleId]: metadata?.[METADATA_KEYS.roleId] ?? member.roleId,
      [METADATA_KEYS.presetId]: metadata?.[METADATA_KEYS.presetId] ?? preset.id,
    },
  };
}

export function canOfferSessionRename(
  request: PluginHookRequests["agent.open.before"] & { parentAgentId?: string | null },
  settings: TeamSettingsValues,
  homeDir: string,
) {
  if (request.purpose !== "interactive" || !resolveSessionIdentity(request).isCommander ||
      !request.capabilities.tools || request.capabilities.disabledTools.includes("team_rename_session")) return false;
  const state = resolveSessionTitleManagementState(request.title, request.metadata, request.agentId, {
    allowByDefault: settings.allowCommanderSessionRename === true,
  });
  if (state.status !== "active") return false;
  return isSessionTitleTeamEnabled(request, settings, homeDir);
}

export function sameSwarmSnapshot(initial: ResolvedSwarmModeState, current: ResolvedSwarmModeState): boolean {
  // The countdown advances during every scan. Only expiry or a settings change invalidates the plan.
  return initial.active === current.active && isDeepStrictEqual(initial.configured, current.configured);
}

export function applyAgentOpenBefore(
  request: PluginHookRequests["agent.open.before"],
  settings: TeamSettingsValues,
  commanderTools: AgentToolDefinition | readonly AgentToolDefinition[],
  homeDir: string,
  catalog: CatalogSnapshotInput = [],
  drift: readonly DriftedSubagentPromptItem[] | {
    driftedSubagents: readonly DriftedSubagentPromptItem[];
    swarmMode: ResolvedSwarmModeState;
  } = [],
  parentEffective?: EffectiveTeamConfig | null,
  desktopQaTool?: AgentToolDefinition | (() => AgentToolDefinition | undefined),
  hostPlatform: HostPlatform = detectHostPlatform(),
): PluginHookRequests["agent.open.before"] | undefined {
  if (request.purpose === "history" || request.background) return;
  const { labels, metadata, cwd, workspaceId, capabilities } = request;
  const identity = resolveSessionIdentity(request);
  const attach = (tools: readonly AgentToolDefinition[], prompt: () => string) => {
    const allowed = capabilities.tools ? tools.filter((tool) => !capabilities.disabledTools.includes(tool.name)) : [];
    if (!allowed.length && !capabilities.appendSystemPrompt) return;
    return {
      ...request,
      ...(allowed.length ? { tools: [...request.tools, ...allowed] } : {}),
      ...(capabilities.appendSystemPrompt ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt()] } : {}),
    };
  };
  const desktopQA = resolveDesktopQaSettings(settings);

  if (identity.kind === "team-member") {
    // A member may recover its own prompt under the local policy, but never commander tools.
    const effective = resolveEffectiveTeamConfig({ settings, workspaceId, cwd, metadata, homeDir });
    if (!settings.enabled || metadata?.[METADATA_KEYS.teamEnabled] === false) return;
    if (!effective.enabled && !parentEffective?.enabled) return;
    const { roleId } = identity;
    if (!roleId) return;
    const match = resolveMemberTemplate(settings, roleId, request, homeDir, parentEffective);
    if (!match) return;
    // Historical title fallback is for prompt recovery only.
    const attachDesktop = desktopQA.enabled && desktopQaTool &&
      resolveFreefallRoleTier(resolveSubagentRoleId({ labels, metadata }) ?? "") === "operator";
    const operatorTool = attachDesktop && capabilities.tools && !capabilities.disabledTools.includes("team_desktop_qa_lock")
      ? typeof desktopQaTool === "function" ? desktopQaTool() : desktopQaTool : undefined;
    return attach(operatorTool ? [operatorTool] : [], () =>
      buildSubagentRolePrompt({ ...match, cwd, desktopQA, enableFreefallMcp: desktopQA.enabled, hostPlatform }));
  }

  const effective = resolveEffectiveTeamConfig({ ...request, settings, homeDir });
  if (!effective.enabled) return;
  const swarmMode = resolveSwarmModeState(settings.swarmMode);
  const { providers, fresh } = asCatalogRead(catalog);
  const { resolved } = resolvePresetMembers(effective.preset, providers, request.provider, swarmMode, { catalogFresh: fresh });
  const driftedSubagents = "swarmMode" in drift
    ? sameSwarmSnapshot(drift.swarmMode, swarmMode) ? drift.driftedSubagents : []
    : drift;
  return attach("execute" in commanderTools ? [commanderTools] : commanderTools, () => buildCommanderPrompt({
    preset: effective.preset, cwd, workspaceId, resolvedMembers: resolved, sessionMemberOverrides: effective.sessionMemberOverrides, driftedSubagents,
    desktopQA, enableFreefallMcp: desktopQA.enabled, hostPlatform, swarmMode,
  }));
}
