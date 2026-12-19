import { resolveDesktopQaSettings } from "../shared/desktop-qa-settings.ts";
import type { AgentToolDefinition, PluginHookRequests } from "@getpaseo/plugin/server";
import { resolvePresetMembers, resolveTeamMember } from "../shared/catalog-defaults.ts";
import type { ProviderCatalogEntry } from "../shared/contracts.ts";
import { detectHostPlatform, resolveFreefallRoleTier, type HostPlatform } from "../shared/freefall-qa.ts";
import { findMemberByRole, isSubagentLabels, readLabelValue, resolveEffectiveTeamConfig, resolveSubagentRoleId, type EffectiveTeamConfig } from "../shared/policy.ts";
import { isSessionTitleTeamEnabled, resolveSessionTitleManagementState } from "../shared/session-title.ts";
import { buildCommanderPrompt, buildSubagentRolePrompt, type DriftedSubagentPromptItem } from "../shared/prompt-builder.ts";
import { LABEL_KEYS, METADATA_KEYS, type TeamSettingsValues } from "../shared/settings.ts";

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
  // The 0.17.1 hook type predates workspaceId.
  const scopedRequest = request as { workspaceId?: string | null; config: { workspaceId?: string | null } };
  const workspaceId = scopedRequest.workspaceId ?? scopedRequest.config.workspaceId;
  const effective = resolveEffectiveTeamConfig({ settings, workspaceId, cwd: config.cwd, metadata, homeDir });
  if (!effective.enabled) return;
  return findMemberByRole(settings, roleId, effective.preset);
}

export function applyAgentCreateBefore(
  request: PluginHookRequests["agent.create.before"],
  settings: TeamSettingsValues,
  homeDir: string,
  catalogProviders: readonly ProviderCatalogEntry[] = [],
): PluginHookRequests["agent.create.before"] | undefined {
  const match = resolveAgentCreateMember(request, settings, homeDir);
  if (!match) return;
  const { config, metadata } = request;
  const resolved = resolveTeamMember(match.member, catalogProviders, config.provider);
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
  if (request.purpose !== "interactive" || request.background || request.parentAgentId || isSubagentLabels(request.labels)) return false;
  const state = resolveSessionTitleManagementState(request.title, request.metadata, request.agentId, {
    allowByDefault: settings.allowCommanderSessionRename === true,
  });
  if (state.status !== "active") return false;
  return isSessionTitleTeamEnabled(request, settings, homeDir);
}

export function applyAgentOpenBefore(
  request: PluginHookRequests["agent.open.before"],
  settings: TeamSettingsValues,
  commanderTools: AgentToolDefinition | readonly AgentToolDefinition[],
  homeDir: string,
  catalogProviders: readonly ProviderCatalogEntry[] = [],
  driftedSubagents: readonly DriftedSubagentPromptItem[] = [],
  parentEffective?: EffectiveTeamConfig | null,
  desktopQaTool?: AgentToolDefinition,
  hostPlatform: HostPlatform = detectHostPlatform(),
): PluginHookRequests["agent.open.before"] | undefined {
  if (request.purpose === "history" || request.background) return;
  const { labels, metadata, cwd, workspaceId } = request;
  const effective = resolveEffectiveTeamConfig({ settings, workspaceId, cwd, metadata, labels, homeDir });
  const desktopQA = resolveDesktopQaSettings(settings);
  const prompts = request.appendSystemPrompt ?? [];

  if (isSubagentLabels(labels)) {
    if (!settings.enabled || metadata?.[METADATA_KEYS.teamEnabled] === false) return;
    if (!effective.enabled && !parentEffective?.enabled) return;
    const roleId = resolveSubagentRoleId({ labels, metadata, title: request.title });
    if (!roleId) return;
    // Creation can infer a metadata preset before it has access to the caller's labels.
    const labeledPresetId = readLabelValue(labels, LABEL_KEYS.preset);
    const labeledPreset = settings.presets.find((preset) => preset.id === labeledPresetId);
    const match = findMemberByRole(settings, roleId, labeledPreset?.id ?? parentEffective?.presetId ?? effective.presetId);
    if (!match) return;
    // Historical title fallback is for prompt recovery only.
    const attachDesktop = desktopQA.enabled && desktopQaTool &&
      resolveFreefallRoleTier(resolveSubagentRoleId({ labels, metadata }) ?? "") === "operator";
    return {
      ...request,
      ...(attachDesktop ? { tools: [...request.tools, desktopQaTool] } : {}),
      appendSystemPrompt: [...prompts, buildSubagentRolePrompt({ ...match, cwd, desktopQA, enableFreefallMcp: desktopQA.enabled, hostPlatform })],
    };
  }

  if (!effective.enabled) return;
  const { resolved } = resolvePresetMembers(effective.preset, catalogProviders, request.provider);
  return {
    ...request,
    appendSystemPrompt: [...prompts, buildCommanderPrompt({
      preset: effective.preset, cwd, workspaceId, resolvedMembers: resolved, sessionMemberOverrides: effective.sessionMemberOverrides, driftedSubagents,
      desktopQA, enableFreefallMcp: desktopQA.enabled, hostPlatform,
    })],
    tools: [...request.tools, ...("execute" in commanderTools ? [commanderTools] : commanderTools)],
  };
}
