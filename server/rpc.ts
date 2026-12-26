import { hasLocalParent, readLiveAgentMessageQueues, type QueueSettings } from "./agent-message-queue.ts";
import { readAgentBounded, resolveMemberTemplate, sessionModeKey, type SessionRuntime } from "./hooks.ts";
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
  type ProviderCatalogEntry, type ProviderCatalogInput, type ProviderCatalogOutput, type ProviderControlsInput, type ProviderControlsOutput,
  type WorkspaceTeamStateInput, type WorkspaceTeamStateOutput,
  type PreviewCommanderPromptInput, type PreviewCommanderPromptOutput,
  type RosterCallDetailInput, type RosterCallDetailOutput,
} from "../shared/contracts.ts";
import { pickCatalogDefaultModel, resolvePresetMembers, summarizeResolvedMember } from "../shared/catalog-defaults.ts";
import { resolveEffectiveTeamConfig, resolveSessionIdentity } from "../shared/policy.ts";
import { isSessionTitleTeamEnabled, MAX_SESSION_TITLE_CHARS, resolveSessionTitleManagementState } from "../shared/session-title.ts";
import {
  createPaseoCliSessionTitleWriter, managedSessionTitlePatch, probeSessionTitleCapability, sessionTitleFailureMessage, type SessionTitleWriter,
} from "./session-title.ts";
import { buildCommanderPrompt, buildSubagentRolePrompt } from "../shared/prompt-builder.ts";
import { RosterSnapshotSchema } from "../shared/roster-timeline.ts";
import { FeatureValueSchema, formatProviderModel, METADATA_KEYS, SESSION_KIND_COMMANDER, type TeamSettingsValues } from "../shared/settings.ts";
import { resolveSwarmModeState, toSwarmModeSummary } from "../shared/swarm-mode.ts";
import type { ProviderCatalogCache } from "./provider-catalog-cache.ts";
import type { RosterHistory } from "./roster-history.ts";
import type { createSettingsCache } from "./settings-cache.ts";
import {
  clearCommanderSessionOverrides, createRoleCapacityLookup, handleReloadIdleSessions, isActiveCommander,
  listCommanderPanelSnapshots, listWorkspaceAgents, planWorkspaceAgentSync,
  handleArchiveStaleSubagents, markConfiguration, queueCommanderWrite, reloadGeneration, resolveAgentLiveRosterSnapshot, toWorkspaceTeamAgent,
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
  settingsSource: TeamSettingsValues | (() => TeamSettingsValues),
  homeDir: string,
  catalog: readonly ProviderCatalogEntry[] | ((cwd?: string) => Promise<readonly ProviderCatalogEntry[]>) = [],
  sessionTitleWriter?: SessionTitleWriter,
  queueSettings?: QueueSettings,
): Promise<WorkspaceTeamStateOutput> {
  const getSettings = typeof settingsSource === "function" ? settingsSource : () => settingsSource;
  const settings = getSettings();
  const [workspace, agents] = await Promise.all([
    Promise.resolve().then(() => paseo.workspaces.ref(workspaceId).refresh()).catch(() => null),
    listWorkspaceAgents(paseo, { workspaceId, homeDir, includeBackground: true }).catch(() => []),
  ]);
  let agent = agents.find((item) => item.id === agentId);
  if (!agent && agentId) {
    const result = await Promise.resolve().then(() => paseo.agents.ref(agentId).refresh()).catch(() => null);
    if (result?.agent?.id === agentId && result.agent.workspaceId === workspaceId) agent = result.agent;
  }
  const visibleAgents = new Map(agents.map((item) => [item.id, item]));
  const scanTargets = agent && isActiveCommander(agent) ? [agent] : agents.filter(isActiveCommander);
  const scannedIds = new Set(scanTargets.map(({ id }) => id));
  const childLists = await Promise.all([...scannedIds].map(async id => ({
    id, children: await listCommanderPanelSnapshots(paseo, id, visibleAgents).catch(() => null),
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
  const directory = target?.cwd || cwd || workspace?.workspaceDirectory || agents[0]?.cwd || null;
  const getProviders = (directory: string | null) => typeof catalog === "function" ? catalog(directory ?? undefined) : catalog;
  const scope = { settings, workspaceId, homeDir };
  const effective = resolveEffectiveTeamConfig({ ...target, ...scope, cwd: directory });
  const { preset, presetId, enabled } = effective;
  const views = merged.map(item => {
    const view = toWorkspaceTeamAgent(item, workspaceId);
    if (view.parentAgentId && !hasLocalParent(paseo, resolveSessionIdentity(item), view.parentAgentId)) {
      // A local workspace row may belong to a remote Commander with the same ID.
      view.parentAgentId = null;
      view.protectedFromParentArchive = true;
    }
    return { item, view };
  });
  const contexts = (active ? [] : commanders).map((commander) => ({
    commander,
    effective: resolveEffectiveTeamConfig({ ...commander, ...scope }),
  }));
  const parentIds = new Set(views.map(({ view }) => view.parentAgentId));
  const [catalogProviders, sessionTitleManagement, parentPlans] = await Promise.all([
    getProviders(directory),
    getSessionTitleManagementSummary(active, paseo, settings, homeDir, sessionTitleWriter),
    Promise.all(contexts.filter(({ commander, effective }) => effective.enabled && parentIds.has(commander.id))
      .map(async ({ commander, effective }) => {
        const providers = await getProviders(commander.cwd);
        const { resolved } = resolvePresetMembers(effective.preset, providers, commander.provider);
        return [commander.id, { resolved, presetId: effective.presetId, providers }] as const;
      })),
  ]);
  // A stale workspace-only row is never sufficient to authorize a queue read.
  const queues = enabled && active ? await readLiveAgentMessageQueues(
    paseo, views.filter(({ item, view }) => view.parentAgentId === active.id && refreshed.has(item.id)).map(({ item }) => item),
    active, homeDir, queueSettings ?? getSettings,
  ) : undefined;
  const { resolved } = resolvePresetMembers(preset, catalogProviders, target?.provider ?? null);
  const plansByCommander = new Map(parentPlans);
  if (enabled && active) {
    plansByCommander.set(active.id, { resolved, presetId, providers: catalogProviders });
  }
  const swarmMode = resolveSwarmModeState(getSettings().swarmMode);
  const capacity = active && childLists.some(({ id, children }) => id === active.id && children !== null)
    ? createRoleCapacityLookup(views.flatMap(({ view }) =>
        view.parentAgentId === active.id && view.sessionKind === "team-member" && !view.background ? [view] : []))
    : undefined;
  return {
    workspaceId,
    cwd: directory,
    homeDir,
    effectiveEnabled: enabled,
    decisionSource: effective.source,
    excludedByDirectory: effective.excludedByDirectory,
    activePresetId: presetId,
    activePreset: preset,
    ...(!agentId ? { activeCommanderId: inferred?.id ?? null } : {}),
    ...(sessionTitleManagement ? { sessionTitleManagement } : {}),
    sessionMemberOverrides: effective.sessionMemberOverrides,
    swarmMode: toSwarmModeSummary(swarmMode),
    resolvedMembers: resolved.map((item) => {
      const overridden = Object.hasOwn(effective.sessionMemberOverrides, item.member.roleId.toLowerCase());
      const summary = summarizeResolvedMember(item, overridden, swarmMode);
      return { ...summary, ...capacity?.(summary) };
    }),
    agents: views.map(({ item, view }) => {
      const parentId = view.parentAgentId;
      const parentPlan = parentId ? plansByCommander.get(parentId) : undefined;
      const plan = parentId && parentPlan
        ? planWorkspaceAgentSync(item, view, parentId, parentPlan.resolved, parentPlan.presetId, parentPlan.providers, paseo)
        : null;
      const summary = queues?.get(item.id);
      if (summary !== undefined) view.messageQueue = summary;
      if (!plan) return view;
      const { syncStatus, syncReason, targetProviderModel } = plan;
      return { ...view, syncStatus, syncReason, targetProviderModel };
    }),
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
    if (!current || current.id !== agentId || current.archivedAt) return modeFailure("not-found", "当前会话不可用。");
    if (current.background) return modeFailure("background", "后台会话不能切换或重载团队模式。");
    if (action === "reload_if_idle") {
      if (current.status !== "idle") return modeFailure("agent-busy", "会话当前正在运行，请等待空闲后再重载。", true);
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
      if (latest?.id === agentId && !latest.archivedAt && latest.status === "idle") {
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
    if (!current || current.id !== agentId || !isActiveCommander(current)) return fail("当前团队指挥会话不可用。");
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
      if (live?.id !== agentId || !isActiveCommander(live) ||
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
    if (current.status === "idle") {
      try {
        // A turn may have started during the probe or metadata write. Reload interrupts running turns.
        const latest = (await handle.refresh())?.agent;
        if (latest?.id === agentId) currentTitle = latest.title;
        if (latest?.id === agentId && latest.status === "idle" && isActiveCommander(latest)) {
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
  { preset: draft, presetId, cwd, workspaceId, roleId, desktopQA: preview,
    enableFreefallMcp: previewFreefall, swarmMode: previewSwarm }: PreviewCommanderPromptInput,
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
  const swarmMode = resolveSwarmModeState(previewSwarm ?? settings.swarmMode);
  const enableFreefallMcp = desktopQA.enabled;
  const { resolved } = resolvePresetMembers(preset, catalogProviders);
  const role = roleId?.trim().toLowerCase();
  const member = role && (
    resolved.find((item) => item.member.roleId.toLowerCase() === role)?.member
    ?? preset.members.find((item) => item.roleId.toLowerCase() === role)
  );
  return {
    presetId: preset.id,
    swarmMode: toSwarmModeSummary(swarmMode),
    commanderPrompt: buildCommanderPrompt({ preset, cwd, workspaceId, resolvedMembers: resolved, desktopQA, enableFreefallMcp, hostPlatform, swarmMode }),
    rolePrompt: member ? buildSubagentRolePrompt({ preset, member, cwd, desktopQA, enableFreefallMcp, hostPlatform }) : null,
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
      paseo, agentId, settings.getSettings, homeDir, catalogCache ? (cwd) => {
        catalogCache.bind(paseo);
        return catalogCache.ensureFresh(paseo, { cwd });
      } : [], undefined, getProtectedAgentIds, liveQueueSettings(settings),
    );
    if (!snapshot) return { ...missing, error: `Agent ${agentId} was not found.` };
    return { found: true, source: "live-fallback", recordedAt: new Date().toISOString(), snapshot, error: null };
  } catch {
    return { ...missing, error: "Unable to load the roster." };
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
  getDesktopCoordinator?: () => Pick<DesktopQaCoordinator, "getManagementStatus" | "refreshDiagnostics" | "recheckModelHealth"> | undefined,
  sessionTitleWriter: SessionTitleWriter = createPaseoCliSessionTitleWriter({ homeDir }),
  runtime: SessionRuntime = { opened: new Map(), configGeneration: new Map() },
): void {
  const desktop = () => {
    const settings = cache.getSettings();
    if (cache.isReady() && settings.enabled && resolveDesktopQaSettings(settings).enabled)
      return getDesktopCoordinator?.();
  };
  server.handle(getDesktopQaStatusRpc, async ({ workspaceId, detailVersion }) =>
    desktop()?.getManagementStatus(workspaceId, detailVersion) ?? { enabled: false as const });
  server.handle(refreshDesktopQaRpc, async (input): Promise<RefreshDesktopQaOutput> => {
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
    if (!catalogCache) return handleProviderCatalog(input, paseo, homeDir);
    const snapshot = await catalogCache.refresh(paseo, { cwd: input.cwd, forceRefresh: input.refresh });
    return { homeDir, ...snapshot };
  });
  server.handle(getProviderControlsRpc, (input, { paseo }) => {
    catalogCache?.bind(paseo);
    return handleProviderControls(input, paseo, homeDir);
  });
  server.handle(getSessionTeamStateRpc, async (input, { paseo }) => {
    await cache.waitReady();
    return handleSessionTeamState(input, paseo, cache.getSettings(), homeDir, runtime);
  });
  server.handle(setSessionTeamModeRpc, async (input, { paseo }) => {
    await cache.waitReady();
    return handleSetSessionTeamMode(input, paseo, cache.getSettings, homeDir, runtime,
      () => cache.getStatus ? cache.getStatus() === "ready" : cache.isReady());
  });
  server.handle(getWorkspaceTeamStateRpc, async (input, { paseo }) => {
    await cache.waitReady();
    return handleWorkspaceTeamState(input, paseo, cache.getSettings, homeDir,
      catalogCache && ((cwd) => catalogCache.ensureFresh(paseo, { cwd })),
      cache.getStatus?.() === "ready" ? sessionTitleWriter : undefined, liveQueueSettings(cache));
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
      input, paseo, () => cache.getStatus?.() ?? "invalid", sessionTitleWriter, cache.getSettings, homeDir, runtime,
    );
  });
  server.handle(reloadIdleSessionsRpc, (_input, { paseo }) => handleReloadIdleSessions(paseo, { runtime }));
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
