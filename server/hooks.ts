import { createHash } from "node:crypto";
import { isValidSwarmTicket, SWARM_TICKET_LABEL_KEY } from "../shared/swarm-plan.ts";
import { isDeepStrictEqual } from "node:util";
import { resolveDesktopQaSettings } from "../shared/desktop-qa-settings.ts";
import type { AgentToolDefinition, PluginHookRequests } from "@getpaseo/plugin/server";
import { resolveMemberModelId, resolvePresetMembers, resolveTeamMember } from "../shared/catalog-defaults.ts";
import type { HostPaseoApi } from "./paseo-types.ts";
import type { ProviderCatalogReadResult } from "./provider-catalog-cache.ts";
import type { ProviderCatalogEntry, SessionCapabilitiesSummary } from "../shared/contracts.ts";
import { detectHostPlatform, resolveFreefallRoleTier, type HostPlatform } from "../shared/freefall-qa.ts";
import {
  explicitCommanderSource, findMemberByRole, normalizeLabelKey, readLabelValue, readTeamEnabled, resolveEffectiveTeamConfig,
  resolveSessionIdentity, resolveSubagentRoleId, type EffectiveTeamConfig, type SessionIdentity,
} from "../shared/policy.ts";
import { isSessionTitleTeamEnabled, resolveSessionTitleManagementState } from "../shared/session-title.ts";
import { buildCommanderPrompt, buildSubagentRolePrompt, type DriftedSubagentPromptItem } from "../shared/prompt-builder.ts";
import { LABEL_KEYS, METADATA_KEYS, PLUGIN_ID, type TeamSettingsValues } from "../shared/settings.ts";
import { checkSwarmBriefPlan } from "../shared/swarm-brief.ts";
import { resolveSwarmModeState, type ResolvedSwarmModeState } from "../shared/swarm-mode.ts";
import {
  parseSwarmAgentMarkers, parseSwarmWorkerMarkers, SWARM_WORKER_LABEL_KEYS, resolveSwarmMemberRoot, SWARM_LABEL_KEYS, SWARM_METADATA_KEYS, type SwarmScopeAgentRecord, type SwarmManualBindingRecord,
} from "../shared/swarm-scope.ts";
import type { SwarmRootRuntimeState } from "./swarm-store.ts";
import { boundedRead } from "./swarm-scope.ts";

type OpenRequest = PluginHookRequests["agent.open.before"];

export interface SessionRuntime {
  opened: Map<string, {
    identity: SessionIdentity;
    capabilities: SessionCapabilitiesSummary;
    openSeq?: number;
    swarmNonce?: string | null;
    swarmRootCommanderId?: string;
    swarmMarked?: boolean;
    swarmLabels?: OpenRequest["labels"];
  }>;
  configGeneration: Map<string, {
    generation: number;
    openedGeneration: number;
    mode: string;
    reloading: boolean;
  }>;
  cancelAutoArchive?: (agentId: string) => void;
  loadSwarmRun?: (paseo: HostPaseoApi, rootCommanderId: string) => Promise<SwarmRootRuntimeState | null>;
}

// Compare only the metadata written by set_session_mode. A delayed open may
// carry a snapshot from before the last write. Missing and cleared keys agree.
export function sessionModeKey(metadata?: Readonly<Record<string, unknown>> | null) {
  return JSON.stringify([
    readLabelValue(metadata, METADATA_KEYS.kind), readTeamEnabled(metadata), readLabelValue(metadata, METADATA_KEYS.presetId),
  ]);
}

const presetKeys = new Set<string>([LABEL_KEYS.preset, METADATA_KEYS.presetId]);
const unverifiedDispatchKey = PLUGIN_ID + ".swarmUnverified";
const memberKeys = new Set<string>([unverifiedDispatchKey, LABEL_KEYS.role, METADATA_KEYS.roleId]);

function memberTemplateMarkers(request: Pick<SwarmScopeAgentRecord, "labels" | "metadata" | "title">) {
  const { labels, metadata } = request;
  // Keep canonical label and metadata precedence ahead of host aliases.
  const presetIds = [
    readLabelValue(labels, LABEL_KEYS.preset), readLabelValue(metadata, METADATA_KEYS.presetId),
    readLabelValue(labels, METADATA_KEYS.presetId), readLabelValue(metadata, LABEL_KEYS.preset),
  ];
  // An independent Commander may choose a preset, but cannot also claim a
  // member role or override evidence that a dispatch needs verification.
  const commander = explicitCommanderSource(request);
  const conflict = !!commander && !!resolveSubagentRoleId(request);
  const marked = conflict || [labels, metadata].some(source => Object.keys(source ?? {}).some(raw => {
    const key = normalizeLabelKey(raw);
    if (memberKeys.has(key) || swarmKey(key)) return true;
    if (commander || !presetKeys.has(key)) return false;
    // Composer selects or clears a top-level preset only via the exact metadata key.
    return source === labels || key === LABEL_KEYS.preset || raw !== key;
  }));
  return { marked, presetIds };
}

export function resolveMemberTemplate(
  settings: TeamSettingsValues, roleId: string, scope: Pick<OpenRequest, "labels"> & {
    metadata?: Readonly<Record<string, unknown>> | null;
    workspaceId?: string | null;
    cwd?: string | null;
  }, homeDir: string, parent?: EffectiveTeamConfig | null,
) {
  const { workspaceId, cwd } = scope;
  const ids = [...memberTemplateMarkers(scope).presetIds, parent?.presetId];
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

export async function readAgentBounded(paseo: HostPaseoApi, id: string, signal?: AbortSignal) {
  try {
    const result = await boundedRead(() => paseo.agents.ref(id).refresh(), signal, 500);
    return result?.agent?.id === id ? result.agent : null;
  } catch {
    // A null result is inconclusive. Authorization needs independent evidence.
    return null;
  }
}

// Some host adapters expose native labels here. The SDK always exposes metadata.
export type SwarmCreateRequest = PluginHookRequests["agent.create.before"] & {
  labels?: Readonly<Record<string, string>>;
  parentAgentId?: string | null;
};

export const SWARM_ROOT_LABEL = PLUGIN_ID + ".swarm-root-commander-id";
export const SWARM_GENERATION_LABEL = PLUGIN_ID + ".swarm-generation";

const swarmIdentityKeys = new Set<string>([
  ...Object.values(SWARM_LABEL_KEYS), ...Object.values(SWARM_WORKER_LABEL_KEYS), PLUGIN_ID + ".swarm-worker-epoch",
]);
// Role and preset aliases must agree within labels. The ticket checks the metadata role separately.
const swarmLabelKeys = new Set([...swarmIdentityKeys, LABEL_KEYS.role, LABEL_KEYS.preset]);

export function consistentSwarmMarkers({ labels, metadata }: Pick<SwarmScopeAgentRecord, "labels" | "metadata">) {
  const seen = new Map<string, unknown>();
  for (const source of [labels, metadata]) {
    const isLabel = source === labels;
    const keys = isLabel ? swarmLabelKeys : swarmIdentityKeys;
    for (const [rawKey, rawValue] of Object.entries(source ?? {})) {
      const key = normalizeLabelKey(rawKey);
      if (key === SWARM_METADATA_KEYS.createNonce) {
        // Only the SDK's exact metadata key can carry a server-issued nonce.
        if (isLabel || rawKey !== key) return false;
        continue;
      }
      if (!keys.has(key) || rawValue == null) continue;
      let value = rawValue;
      if (isLabel && typeof rawValue === "string") {
        const trimmed = rawValue.trim();
        if (!trimmed) continue;
        value = key === LABEL_KEYS.role ? trimmed.toLowerCase() : trimmed;
      }
      if (key === SWARM_LABEL_KEYS.lead) value = parseSwarmAgentMarkers(undefined, { [key]: value }).leadFlag;
      if (seen.has(key) && seen.get(key) !== value) return false;
      seen.set(key, value);
    }
  }
  return true;
}

/** undefined = legacy path, null = malformed or ambiguous capability. */
export function readSwarmTicket({ labels, metadata }: Pick<SwarmScopeAgentRecord, "labels" | "metadata">) {
  const isTicket = (key: string) => [SWARM_TICKET_LABEL_KEY, PLUGIN_ID + "." + SWARM_TICKET_LABEL_KEY]
    .includes(normalizeLabelKey(key));
  const tickets = Object.entries(labels ?? {}).filter(([key]) => isTicket(key));
  if (Object.keys(metadata ?? {}).some(isTicket)) return null;
  if (!tickets.length) return undefined;
  if (tickets.length !== 1 || !isValidSwarmTicket(tickets[0][1]) ||
      [labels, metadata].some(source => Object.keys(source ?? {}).some(swarmKey)) ||
      !consistentSwarmMarkers({ labels, metadata })) return null;
  return createHash("sha256").update(tickets[0][1]).digest("hex");
}

/** Construct a private projection. The host's open labels are read-only. */
export function canonicalSwarmLabels(binding: SwarmManualBindingRecord, agent: Pick<SwarmScopeAgentRecord, "labels" | "metadata">) {
  const role = readLabelValue(agent.labels, LABEL_KEYS.role)?.toLowerCase();
  const preset = readLabelValue(agent.labels, LABEL_KEYS.preset);
  if ((role && role !== binding.roleId) || (preset && preset !== binding.presetId) ||
      (agent.metadata?.[METADATA_KEYS.roleId] && agent.metadata[METADATA_KEYS.roleId] !== binding.roleId) ||
      (agent.metadata?.[METADATA_KEYS.presetId] && agent.metadata[METADATA_KEYS.presetId] !== binding.presetId)) return;
  const labels = Object.fromEntries(Object.entries(agent.labels ?? {}).filter(([raw]) => {
    const key = normalizeLabelKey(raw);
    return key !== SWARM_TICKET_LABEL_KEY && key !== PLUGIN_ID + "." + SWARM_TICKET_LABEL_KEY;
  }));
  return {
    ...labels, [LABEL_KEYS.role]: binding.roleId, [LABEL_KEYS.preset]: binding.presetId,
    [SWARM_ROOT_LABEL]: binding.rootCommanderId, [SWARM_GENERATION_LABEL]: String(binding.generation),
    [SWARM_LABEL_KEYS.runId]: binding.runId, [SWARM_LABEL_KEYS.taskId]: binding.taskId,
    [SWARM_LABEL_KEYS.dispatchId]: binding.dispatchId, [SWARM_LABEL_KEYS.depth]: String(binding.depth),
    ...(binding.leadFlag && { [SWARM_LABEL_KEYS.lead]: "true" }),
  };
}

function swarmKey(key: string) {
  return key.replace(/^[\s'"]+/, "").startsWith(PLUGIN_ID + ".swarm-");
}

export function hasSwarmMarkers({ labels, metadata }: SwarmCreateRequest) {
  return Object.keys(labels ?? {}).some(swarmKey) || Object.keys(metadata ?? {}).some(swarmKey);
}

export function hasDetachedMemberMarkers(request: Pick<SwarmScopeAgentRecord, "labels" | "metadata" | "title">) {
  return memberTemplateMarkers(request).marked || readSwarmTicket(request) !== undefined;
}

export function stripSwarmMarkers(request: SwarmCreateRequest): SwarmCreateRequest {
  // The open hook decides policy with live settings. Preserve only the fact
  // that dispatch fields were removed, outside the credential namespace.
  return {
    ...request,
    ...(request.labels && { labels: Object.fromEntries(Object.entries(request.labels).filter(([key]) => !swarmKey(key))) }),
    metadata: {
      ...Object.fromEntries(Object.entries(request.metadata ?? {}).filter(([key]) => !swarmKey(key))),
      [unverifiedDispatchKey]: true,
    },
  };
}

export function resolveAgentCreateMember(
  request: PluginHookRequests["agent.create.before"],
  settings: TeamSettingsValues,
  homeDir: string,
) {
  if (!settings.enabled || !settings.enforceMemberDefaultsOnCreate) return;
  const { config, metadata } = request;
  const roleId = readLabelValue(metadata, METADATA_KEYS.roleId)?.toLowerCase();
  if (!roleId || explicitCommanderSource(request) || resolveSessionIdentity(request).kind === "conflict") return;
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
  const modelId = model && resolveMemberModelId(resolved, provider, model);
  const candidate = modelId ? providerPool.find((spec) => spec.model === modelId) : providerPool[0];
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
      ...(model !== candidate.model && candidate.model ? { model: candidate.model } : {}),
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

export function swarmServerId(paseo: HostPaseoApi, agentId: string) {
  try {
    return paseo.agents.ref(agentId)?.address?.serverId?.trim() || null;
  } catch {
    return null;
  }
}

export type SwarmPromptContext = NonNullable<Parameters<typeof buildSubagentRolePrompt>[0]["swarmContext"]> & {
  taskId?: string;
  workerId?: string;
};

export function resolveSwarmWorkerBinding(
  state: SwarmRootRuntimeState, agentId: string, agents: ReadonlyMap<string, SwarmScopeAgentRecord>,
  maxDepth: ResolvedSwarmModeState["maxDepth"],
) {
  const { board, workerPool, serverId, rootCommanderId } = state;
  if (!board.poolProtocol || !workerPool || state.corrupted || board.status === "completed") return;
  const agent = agents.get(agentId);
  if (!agent || !consistentSwarmMarkers(agent) || readSwarmTicket(agent) !== undefined) return;
  const markers = parseSwarmWorkerMarkers(agent.labels, agent.metadata);
  if (!markers?.createNonce || markers.runId !== board.runId || markers.generation !== board.generation ||
      markers.rootCommanderId !== rootCommanderId || markers.depth > maxDepth) return;
  const worker = workerPool.workers.find(row => row.workerId === markers.workerId && row.agentId === agentId);
  const job = state.workerDispatchJobs?.find(row => row.workerId === markers.workerId);
  if (!worker || !job || !job.openedWithSwarmTools || job.phase !== "queued" ||
      !["idle", "assigned", "working", "blocked"].includes(worker.state) ||
      job.preallocatedAgentId !== agentId || job.createNonce !== markers.createNonce ||
      String(job.workerEpoch) !== agent.metadata?.[PLUGIN_ID + ".swarm-worker-epoch"] ||
      job.configDigest !== agent.metadata?.[PLUGIN_ID + ".swarm-launch-config-digest"] ||
      job.presetId !== agent.metadata?.[METADATA_KEYS.presetId] || worker.provider !== agent.provider ||
      worker.model !== agent.model || worker.workspaceId !== agent.workspaceId ||
      worker.parentAgentId !== (resolveSessionIdentity(agent).parentAgentId ?? agent.parentAgentId) ||
      board.returnedWorktrees?.some(tree => tree.workspaceId === worker.workspaceId)) return;
  const member = resolveSwarmMemberRoot({ agentId, agentsById: agents, localServerId: serverId, maxDepth, knownRunId: board.runId });
  if (!member.ok || member.depth !== markers.depth || member.rootCommanderId !== rootCommanderId ||
      member.roleId !== worker.roleId || member.markers.dispatchId || member.markers.taskId || member.markers.leadFlag) return;
  const claim = board.claims?.find(row => row.workerId === worker.workerId);
  if (claim ? claim.workerEpoch !== job.workerEpoch || claim.agentId !== agentId || claim.roleId !== worker.roleId ||
      claim.workspaceId !== worker.workspaceId || worker.assignment?.taskId !== claim.taskId ||
      worker.assignment.attempt !== claim.taskAttempt : !!worker.assignment) return;
  return { worker, workerEpoch: job.workerEpoch, claim, job };
}

// Native labels alone cannot authorize a scan. Only an SDK creation carrying
// the server-issued nonce can be recovered before the first successful open.
export function resolveSwarmBinding(
  state: SwarmRootRuntimeState, agentId: string, agentsById: ReadonlyMap<string, SwarmScopeAgentRecord>,
  maxDepth: ResolvedSwarmModeState["maxDepth"],
): { roleKind: "helper" | "worker" | "lead"; depth: 1 | 2; task: SwarmRootRuntimeState["board"]["tasks"][number] } | undefined {
  const { board, serverId, rootCommanderId } = state;
  if (state.corrupted || board.status === "completed" || !checkSwarmBriefPlan(board.brief, board).ok) return;
  const member = resolveSwarmMemberRoot({
    agentId, agentsById, localServerId: serverId, maxDepth, knownRunId: board.runId,
  });
  if (!member.ok || member.rootCommanderId !== rootCommanderId || member.depth === 0) return;
  const { taskId, dispatchId, declaredDepth, leadFlag } = member.markers;
  if (!taskId || !dispatchId || declaredDepth !== member.depth) return;
  const task = board.tasks.find(item => item.taskId === taskId);
  if (!task || task.returnedBy === agentId || task.roleId !== member.roleId || task.allowLeadSpawn !== leadFlag ||
      (task.ownerAgentId && task.ownerAgentId !== agentId)) return;
  const ticket = state.reservations.find(item => item.dispatchId === dispatchId);
  if (!ticket || ticket.returnedBy === agentId || ticket.taskId !== taskId || ticket.runId !== board.runId || (ticket.taskAttempt ?? 1) !== task.attempt ||
      ticket.parentAgentId !== member.parentAgentId || ticket.generation !== state.runGeneration ||
      ticket.depth !== member.depth || ticket.roleId !== member.roleId) return;
  const agent = agentsById.get(agentId)!;
  const field = (key: string) => readLabelValue(agent.labels, key) ?? agent.metadata?.[key];
  const target = ticket.consumedWorkspaceId ?? ticket.targetWorkspaceId ?? ticket.workspaceId;
  if (board.returnedWorktrees?.some(tree => tree.workspaceId === target)) return;
  if (!consistentSwarmMarkers(agent) || field(SWARM_ROOT_LABEL) !== rootCommanderId ||
      field(SWARM_GENERATION_LABEL) !== String(ticket.generation) ||
      (agent.metadata?.[METADATA_KEYS.roleId] && agent.metadata[METADATA_KEYS.roleId] !== ticket.roleId) ||
      agent.provider?.trim().toLowerCase() !== ticket.targetProvider.toLowerCase() || target !== member.workspaceId ||
      (ticket.createNonce != null && ticket.createNonce !== member.markers.createNonce)) return;
  if (ticket.autoDispatch) {
    const job = state.dispatchJobs?.find(job => job.dispatchId === ticket.dispatchId);
    if (ticket.status !== "bound" || !job || job.preallocatedAgentId !== agentId || job.attempt !== task.attempt ||
        agent.metadata?.[PLUGIN_ID + ".swarm-launch-config-digest"] !== job.configDigest ||
        (agent.model && agent.model !== job.model)) return;
  }
  if (ticket.ticketDigest && !state.manualBindings?.some(record => record.agentId === agentId &&
      record.dispatchId === ticket.dispatchId && record.attempt === task.attempt)) return;
  if (ticket.status === "reserved") {
    if (board.status !== "active" || task.status !== "pending" || task.ownerAgentId || !ticket.createNonce ||
        ticket.consumedAtMs == null || ticket.consumedAtMs < ticket.createdAtMs ||
        ticket.consumedAtMs > ticket.expiresAtMs || (ticket.reuseAgentId && ticket.reuseAgentId !== agentId)) return;
  } else if (ticket.status !== "bound" || ticket.boundAgentId !== agentId) return;
  if (member.depth === 2) {
    const parent = member.parentAgentId && agentsById.get(member.parentAgentId);
    if (!parent) return;
    const lead = parseSwarmAgentMarkers(parent.labels, parent.metadata);
    const parentTask = board.tasks.find(item => item.taskId === task.parentTaskId);
    if (!parentTask?.allowLeadSpawn || parentTask.ownerAgentId !== parent.id || !lead.leadFlag ||
        lead.taskId !== parentTask.taskId || resolveSessionIdentity(parent).roleId !== parentTask.roleId) return;
    const parentBinding = resolveSwarmBinding(state, parent.id, agentsById, maxDepth);
    if (parentBinding?.roleKind !== "lead") return;
    return { roleKind: "helper" as const, depth: member.depth, task };
  }
  if (task.parentTaskId) return;
  const roleKind = leadFlag && task.allowLeadSpawn ? "lead" as const : "worker" as const;
  return { roleKind, depth: member.depth, task };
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
    swarmCapacityKnown?: boolean;
  } = [],
  parentEffective?: EffectiveTeamConfig | null,
  desktopQaTool?: AgentToolDefinition | (() => AgentToolDefinition | undefined),
  hostPlatform: HostPlatform = detectHostPlatform(),
  swarmTools: readonly AgentToolDefinition[] = [],
  swarmContext?: SwarmPromptContext,
  identity = resolveSessionIdentity(request),
): PluginHookRequests["agent.open.before"] | undefined {
  if (request.purpose === "history" || request.background) return;
  const { labels, metadata, cwd, workspaceId, capabilities } = request;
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
    if (!settings.enabled || readTeamEnabled(metadata) === false) return;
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
    const tools = operatorTool ? [operatorTool, ...swarmTools] : swarmTools;
    return attach(tools, () =>
      buildSubagentRolePrompt({ ...match, cwd, desktopQA, enableFreefallMcp: desktopQA.enabled, hostPlatform, swarmContext }));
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
    swarmCapacityKnown: "swarmMode" in drift ? drift.swarmCapacityKnown : undefined,
  }));
}
