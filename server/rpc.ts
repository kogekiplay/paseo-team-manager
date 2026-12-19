import type { DesktopQaCoordinator } from "./desktop-qa-lock.ts";
import { applyDesktopQaPatch, resolveDesktopQaSettings } from "../shared/desktop-qa-settings.ts";
import { detectHostPlatform, type HostPlatform } from "../shared/freefall-qa.ts";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  getDesktopQaStatusRpc, clearSessionOverridesRpc, getProviderCatalogRpc, getProviderControlsRpc, getRosterCallDetailRpc, getWorkspaceTeamStateRpc, previewCommanderPromptRpc,
  ProviderCatalogEntrySchema, ProviderCatalogControlSchema, reloadIdleSessionsRpc, archiveStaleSubagentsRpc,
  setSessionTitleManagementRpc, type SessionTitleManagementSummary, type SetSessionTitleManagementInput, type SetSessionTitleManagementOutput,
  type ProviderCatalogEntry, type ProviderCatalogInput, type ProviderCatalogOutput, type ProviderControlsInput, type ProviderControlsOutput,
  type WorkspaceTeamStateInput, type WorkspaceTeamStateOutput,
  type PreviewCommanderPromptInput, type PreviewCommanderPromptOutput,
  type RosterCallDetailInput, type RosterCallDetailOutput,
} from "../shared/contracts.ts";
import { pickCatalogDefaultModel, resolvePresetMembers, summarizeResolvedMember } from "../shared/catalog-defaults.ts";
import { resolveEffectiveTeamConfig } from "../shared/policy.ts";
import { isSessionTitleTeamEnabled, resolveSessionTitleManagementState } from "../shared/session-title.ts";
import {
  createPaseoCliSessionTitleWriter, managedSessionTitlePatch, probeSessionTitleCapability, sessionTitleFailureMessage, type SessionTitleWriter,
} from "./session-title.ts";
import { buildCommanderPrompt, buildSubagentRolePrompt } from "../shared/prompt-builder.ts";
import { formatToolCallErrorText, RosterSnapshotSchema } from "../shared/roster-timeline.ts";
import { FeatureValueSchema, formatProviderModel, METADATA_KEYS, type TeamSettingsValues } from "../shared/settings.ts";
import type { ProviderCatalogCache } from "./provider-catalog-cache.ts";
import type { RosterHistory } from "./roster-history.ts";
import type { createSettingsCache } from "./settings-cache.ts";
import {
  clearCommanderSessionOverrides, handleReloadIdleSessions, isActiveCommander, listCommanderActiveChildren, listWorkspaceAgents, planWorkspaceAgentSync,
  handleArchiveStaleSubagents, queueCommanderWrite, resolveAgentLiveRosterSnapshot, toWorkspaceTeamAgent,
} from "./tools.ts";
import type { HostAgent, HostPaseoApi, HostProviderControlsInput } from "./paseo-types.ts";

type PaseoApi = HostPaseoApi;
const providerDefaultValueSchema = FeatureValueSchema.nullable();

export async function fetchProviderCatalogSnapshot(
  paseo: PaseoApi,
  { cwd, refresh = false, homeDir = "/" }: { cwd?: string; refresh?: boolean; homeDir?: string } = {},
): Promise<Pick<ProviderCatalogOutput, "fetchedAt" | "providers">> {
  if (refresh) await paseo.providers.refresh({ cwd });
  const snapshot = await paseo.providers.snapshot({ cwd });
  const providers = await Promise.all(snapshot.entries.map(async (entry) => {
    const { provider, status } = entry;
    const enabled = entry.enabled ?? true;
    const defaultModeId = entry.defaultModeId ?? null;
    const defaultModel = pickCatalogDefaultModel(entry);
    const result = enabled && status === "ready" && defaultModel
      ? await handleProviderControls({ provider, model: defaultModel.id, modeId: defaultModeId ?? undefined, cwd }, paseo, homeDir)
      : undefined;
    return ProviderCatalogEntrySchema.parse({
      provider, enabled, status, defaultModeId,
      label: entry.label ?? provider,
      error: entry.error ?? result?.error ?? undefined,
      modes: entry.modes ?? [],
      // The editor filters non-selectable models. Retain those flags so validation can distinguish an empty catalog from a disabled model list.
      models: (entry.models ?? []).map((model) => ({ ...model, thinkingOptions: model.thinkingOptions ?? [] })),
      controls: result?.controls ?? [],
    });
  }));
  return { fetchedAt: snapshot.generatedAt, providers };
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
  return { homeDir, ...snapshot };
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

export async function handleWorkspaceTeamState(
  { workspaceId, agentId, cwd }: WorkspaceTeamStateInput,
  paseo: PaseoApi,
  settings: TeamSettingsValues,
  homeDir: string,
  catalog: readonly ProviderCatalogEntry[] | ((cwd?: string) => Promise<readonly ProviderCatalogEntry[]>) = [],
  sessionTitleWriter?: SessionTitleWriter,
): Promise<WorkspaceTeamStateOutput> {
  const [workspace, agents] = await Promise.all([
    Promise.resolve().then(() => paseo.workspaces.ref(workspaceId).refresh()).catch(() => null),
    listWorkspaceAgents(paseo, { workspaceId, homeDir, includeBackground: true }).catch(() => []),
  ]);
  let agent = agents.find((item) => item.id === agentId);
  if (!agent && agentId) {
    const result = await Promise.resolve().then(() => paseo.agents.ref(agentId).refresh()).catch(() => null);
    if (result?.agent?.workspaceId === workspaceId) agent = result.agent;
  }
  const directory = cwd ?? (agentId ? agent?.cwd : undefined) ?? workspace?.workspaceDirectory ?? agents[0]?.cwd ?? null;
  const getProviders = (directory: string | null) => typeof catalog === "function" ? catalog(directory ?? undefined) : catalog;
  const scope = { settings, workspaceId, homeDir };
  const effective = resolveEffectiveTeamConfig({
    ...scope, cwd: directory, metadata: agent?.metadata, labels: agent?.labels,
  });
  const { preset, presetId, enabled } = effective;
  const selectedCommander = agent && isActiveCommander(agent) ? agent : undefined;
  const commanders = selectedCommander ? [] : agents.filter(isActiveCommander);
  const childLists = await Promise.all((selectedCommander ? [selectedCommander] : commanders)
    .map(({ id }) => listCommanderActiveChildren(paseo, id).catch(() => [])));
  const visibleAgents = new Map(agents.map((item) => [item.id, item]));
  for (const children of childLists) {
    for (const child of children) {
      if (child.workspaceId && child.workspaceId !== workspaceId && !visibleAgents.has(child.id)) {
        visibleAgents.set(child.id, child);
      }
    }
  }
  const views = [...visibleAgents.values()].map((item) => ({ item, view: toWorkspaceTeamAgent(item, workspaceId) }));
  const contexts = commanders.map((commander) => ({
    commander,
    effective: resolveEffectiveTeamConfig({ ...commander, ...scope }),
  }));
  const activeCommander = !agentId && contexts.length === 1 ? contexts[0] : undefined;
  const parentIds = new Set(views.map(({ view }) => view.parentAgentId));
  const [catalogProviders, sessionTitleManagement, parentPlans] = await Promise.all([
    getProviders(directory),
    getSessionTitleManagementSummary(selectedCommander ?? activeCommander?.commander, paseo, settings, homeDir, sessionTitleWriter),
    Promise.all(contexts.filter(({ commander, effective }) => effective.enabled && parentIds.has(commander.id))
      .map(async ({ commander, effective }) => {
        const providers = await getProviders(commander.cwd);
        const { resolved } = resolvePresetMembers(effective.preset, providers, commander.provider);
        return [commander.id, { resolved, presetId: effective.presetId, providers }] as const;
      })),
  ]);
  const { resolved } = resolvePresetMembers(preset, catalogProviders, agent?.provider ?? null);
  const plansByCommander = new Map(parentPlans);
  if (enabled && selectedCommander) {
    plansByCommander.set(selectedCommander.id, { resolved, presetId, providers: catalogProviders });
  }
  return {
    workspaceId,
    cwd: directory,
    homeDir,
    effectiveEnabled: enabled,
    decisionSource: effective.source,
    excludedByDirectory: effective.excludedByDirectory,
    activePresetId: presetId,
    activePreset: preset,
    ...(!agentId ? { activeCommanderId: activeCommander?.commander.id ?? null } : {}),
    ...(sessionTitleManagement ? { sessionTitleManagement } : {}),
    sessionMemberOverrides: activeCommander?.effective.sessionMemberOverrides ?? effective.sessionMemberOverrides,
    resolvedMembers: resolved.map((item) => summarizeResolvedMember(item, Object.hasOwn(effective.sessionMemberOverrides, item.member.roleId.toLowerCase()))),
    agents: views.map(({ item, view }) => {
      const parentId = view.parentAgentId;
      const parentPlan = parentId ? plansByCommander.get(parentId) : undefined;
      const plan = parentId && parentPlan
        ? planWorkspaceAgentSync(item, view, parentId, parentPlan.resolved, parentPlan.presetId, parentPlan.providers)
        : null;
      if (!plan) return view;
      const { syncStatus, syncReason, targetProviderModel } = plan;
      return { ...view, syncStatus, syncReason, targetProviderModel };
    }),
  };
}

export async function handleSetSessionTitleManagement(
  input: SetSessionTitleManagementInput,
  paseo: PaseoApi,
  getStatus: () => string,
  sessionTitleWriter: SessionTitleWriter,
  getSettings?: () => TeamSettingsValues,
  homeDir?: string,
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
    if (!current || current.id !== agentId || !isActiveCommander(current)) return fail("当前团队指挥会话不可用。");
    const allowByDefault = getSettings?.().allowCommanderSessionRename === true;
    state = resolveSessionTitleManagementState(current.title, current.metadata, agentId, { allowByDefault });
    const teamEnabled = () => getSettings !== undefined && homeDir !== undefined &&
      isSessionTitleTeamEnabled(current, getSettings(), homeDir);
    const teamDisabled = () => fail("当前工作区或会话未启用团队模式。");
    if (enabled) {
      if (!teamEnabled()) return teamDisabled();
      const capability = await probeSessionTitleCapability(sessionTitleWriter, () => handle.address?.serverId);
      if (!capability.available) return fail(sessionTitleFailureMessage(capability.reason));
    }
    // Settings can change during a cold probe. Revocation needs neither team mode nor the CLI.
    if (getStatus() !== "ready") return fail("团队设置尚未就绪。");
    if (enabled && !teamEnabled()) return teamDisabled();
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
    let reloaded = false;
    let currentTitle = current.title;
    if (current.status === "idle") {
      try {
        // A turn may have started during the probe or metadata write. Reload interrupts running turns.
        const latest = (await handle.refresh())?.agent;
        if (latest?.id === agentId) currentTitle = latest.title;
        if (latest?.id === agentId && latest.status === "idle" && isActiveCommander(latest)) {
          await handle.reload();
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
  { preset: draft, presetId, cwd, workspaceId, roleId, desktopQA: preview, enableFreefallMcp: previewFreefall }: PreviewCommanderPromptInput,
  settings: TeamSettingsValues,
  homeDir: string,
  catalogProviders: readonly ProviderCatalogEntry[] = [],
  hostPlatform: HostPlatform = detectHostPlatform(),
): PreviewCommanderPromptOutput {
  const preset = draft ?? resolveEffectiveTeamConfig({
    settings, cwd, workspaceId, homeDir, metadata: { [METADATA_KEYS.presetId]: presetId },
  }).preset;
  const patched = applyDesktopQaPatch(settings, {
    ...preview, enabled: preview?.enabled ?? previewFreefall,
  });
  const desktopQA = resolveDesktopQaSettings(patched);
  const enableFreefallMcp = desktopQA.enabled;
  const { resolved } = resolvePresetMembers(preset, catalogProviders);
  const role = roleId?.trim().toLowerCase();
  const member = role && (
    resolved.find((item) => item.member.roleId.toLowerCase() === role)?.member
    ?? preset.members.find((item) => item.roleId.toLowerCase() === role)
  );
  return {
    presetId: preset.id,
    commanderPrompt: buildCommanderPrompt({ preset, cwd, workspaceId, resolvedMembers: resolved, desktopQA, enableFreefallMcp, hostPlatform }),
    rolePrompt: member ? buildSubagentRolePrompt({ preset, member, cwd, desktopQA, enableFreefallMcp, hostPlatform }) : null,
    resolvedMembers: resolved.map((item) => summarizeResolvedMember(item)),
  };
}

export async function handleRosterCallDetail(
  { agentId, callId, timestamp }: RosterCallDetailInput,
  paseo: PaseoApi,
  settings: Pick<ReturnType<typeof createSettingsCache>, "waitReady" | "getSettings">,
  homeDir: string,
  catalogCache?: Pick<ProviderCatalogCache, "bind" | "ensureFresh">,
  rosterHistory?: Pick<RosterHistory, "findMatch">,
  getProtectedAgentIds?: () => ReadonlySet<string>,
): Promise<RosterCallDetailOutput> {
  const missing = { found: false, source: null, recordedAt: null, snapshot: null } as const;
  try {
    const match = rosterHistory?.findMatch(agentId, { callId, timestamp });
    if (match) return { found: true, source: "recorded", ...match, snapshot: RosterSnapshotSchema.parse(match.snapshot), error: null };

    await settings.waitReady();
    const snapshot = await resolveAgentLiveRosterSnapshot(
      paseo, agentId, settings.getSettings(), homeDir, catalogCache ? (cwd) => {
        catalogCache.bind(paseo);
        return catalogCache.ensureFresh(paseo, { cwd });
      } : [], undefined, getProtectedAgentIds,
    );
    if (!snapshot) return { ...missing, error: `Agent ${agentId} was not found.` };
    return { found: true, source: "live-fallback", recordedAt: new Date().toISOString(), snapshot, error: null };
  } catch (error) {
    return { ...missing, error: formatToolCallErrorText(error) ?? `Unable to load the roster for agent ${agentId}.` };
  }
}

export function registerTeamRpcs(
  server: Pick<PluginServerContext, "handle">,
  cache: Pick<ReturnType<typeof createSettingsCache>, "waitReady" | "getSettings" | "isReady"> &
    Partial<Pick<ReturnType<typeof createSettingsCache>, "getStatus">>,
  homeDir: string,
  catalogCache?: ProviderCatalogCache,
  rosterHistory?: RosterHistory,
  getProtectedAgentIds?: () => ReadonlySet<string>,
  getDesktopCoordinator?: () => Pick<DesktopQaCoordinator, "getManagementStatus"> | undefined,
  sessionTitleWriter: SessionTitleWriter = createPaseoCliSessionTitleWriter({ homeDir }),
): void {
  server.handle(getDesktopQaStatusRpc, async ({ workspaceId }) => {
    const settings = cache.getSettings();
    if (!cache.isReady() || !settings.enabled || !resolveDesktopQaSettings(settings).enabled) return { enabled: false as const };
    return getDesktopCoordinator?.()?.getManagementStatus(workspaceId) ?? { enabled: false as const };
  });
  server.handle(getProviderCatalogRpc, async (input, { paseo }) => {
    if (!catalogCache) return handleProviderCatalog(input, paseo, homeDir);
    const snapshot = await catalogCache.refresh(paseo, { cwd: input.cwd, forceRefresh: input.refresh });
    return { homeDir, ...snapshot };
  });
  server.handle(getProviderControlsRpc, (input, { paseo }) => {
    catalogCache?.bind(paseo);
    return handleProviderControls(input, paseo, homeDir);
  });
  server.handle(getWorkspaceTeamStateRpc, async (input, { paseo }) => {
    await cache.waitReady();
    return handleWorkspaceTeamState(input, paseo, cache.getSettings(), homeDir,
      catalogCache && ((cwd) => catalogCache.ensureFresh(paseo, { cwd })),
      cache.getStatus?.() === "ready" ? sessionTitleWriter : undefined);
  });
  server.handle(previewCommanderPromptRpc, async (input, { paseo }) => {
    await cache.waitReady();
    catalogCache?.bind(paseo);
    const providers = catalogCache ? await catalogCache.ensureFresh(paseo, { cwd: input.cwd }) : [];
    return handlePreviewCommanderPrompt(input, cache.getSettings(), homeDir, providers);
  });
  server.handle(getRosterCallDetailRpc, (input, { paseo }) =>
    handleRosterCallDetail(input, paseo, cache, homeDir, catalogCache, rosterHistory, getProtectedAgentIds));
  server.handle(clearSessionOverridesRpc, async (input, { paseo }) => {
    await cache.waitReady();
    if (!cache.isReady()) return { ok: false, sessionMemberOverrides: {}, error: "团队设置尚未就绪。" };
    return clearCommanderSessionOverrides(paseo, input, cache.getSettings, homeDir);
  });
  server.handle(setSessionTitleManagementRpc, async (input, { paseo }) => {
    await cache.waitReady();
    return handleSetSessionTitleManagement(
      input, paseo, () => cache.getStatus?.() ?? "invalid", sessionTitleWriter, cache.getSettings, homeDir,
    );
  });
  server.handle(reloadIdleSessionsRpc, (_input, { paseo }) => handleReloadIdleSessions(paseo));
  server.handle(archiveStaleSubagentsRpc, async (input, { paseo }) => {
    await cache.waitReady();
    if (!cache.isReady()) {
      return {
        ok: false, archivedCount: 0, keptWarmCount: 0, skippedBusyCount: 0, skippedWorktreeCount: 0, failedCount: 0,
        error: "团队设置尚未就绪。",
      };
    }
    return handleArchiveStaleSubagents(paseo, input, cache.getSettings(), homeDir, { catalogCache, getProtectedAgentIds });
  });
}
