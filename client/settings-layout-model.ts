import type { PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";
import type {
  DesktopQaStatusOutput,
  SessionKind,
  SessionTeamStateOutput,
  SessionTitleManagementSummary,
  SetSessionTitleManagementOutput,
  WorkspaceTeamAgent,
} from "../shared/contracts.ts";
import type { ModelHealth } from "../shared/freefall-model-health.ts";
import {
  buildMessageQueueSignature,
  formatQueueWaitMinutes,
  isQueueAttentionNeeded,
  type AgentMessageQueueSummary,
} from "../shared/message-queue.ts";
import { readLabelValue, resolveSessionIdentity } from "../shared/policy.ts";
import type { SessionTitleManagementStatus } from "../shared/session-title.ts";
import {
  getMemberMaxConcurrency,
  LABEL_KEYS,
  MAX_MEMBER_CONCURRENCY,
  METADATA_KEYS,
  type MemberModelSpec,
  type TeamMember,
  type TeamSettingsValues,
} from "../shared/settings.ts";
import {
  normalizeSwarmModeSettings,
  resolveEffectiveMemberConcurrency,
  resolveSwarmModeState,
  type ResolvedSwarmModeState,
  type SwarmConcurrencyMode,
  type SwarmDurationHours,
  type SwarmModeSettings,
  type SwarmModeSummary,
} from "../shared/swarm-mode.ts";

export type ResponsiveWidthTier = "wide" | "medium" | "narrow";
export type SettingsTabId = "orchestration" | "desktop-qa" | "general";
export type DesktopQaTabIndicator = "off" | "ok" | "warning" | "error";
export type SessionModeSegment = "auto" | "on" | "off";

export const DEFAULT_SETTINGS_TAB: SettingsTabId = "orchestration";
export const RESPONSIVE_WIDE_MIN_WIDTH = 720;
export const RESPONSIVE_MEDIUM_MIN_WIDTH = 480;

export function classifyResponsiveWidth(
  width: number | null | undefined,
  fallbackCompact = false,
): ResponsiveWidthTier {
  if (typeof width !== "number" || !Number.isFinite(width) || width <= 0) {
    return fallbackCompact ? "narrow" : "wide";
  }
  if (width >= RESPONSIVE_WIDE_MIN_WIDTH) return "wide";
  if (width >= RESPONSIVE_MEDIUM_MIN_WIDTH) return "medium";
  return "narrow";
}

export function shouldFetchDesktopQaStatus(
  desktopQaEnabled: boolean,
  activeTab: SettingsTabId,
): boolean {
  return desktopQaEnabled && activeTab === "desktop-qa";
}

function isModelHealthBlockingError(model: ModelHealth | undefined): boolean {
  if (!model) return false;
  return (
    model.state === "quota_exhausted" ||
    model.state === "authentication_failed"
  );
}

function isModelHealthWarning(model: ModelHealth | undefined): boolean {
  if (!model) return false;
  if (
    model.state === "rate_limited" ||
    model.state === "provider_unavailable" ||
    model.state === "timeout"
  ) {
    return true;
  }
  if (model.state === "local_fallback") {
    return model.localReason !== "configured";
  }
  return false;
}

export function classifyDesktopQaTabIndicator(
  desktopQaEnabled: boolean,
  status: DesktopQaStatusOutput | null | undefined,
  statusError: string | null | undefined,
  configuredDecider?: string,
): DesktopQaTabIndicator {
  if (!desktopQaEnabled) return "off";
  if (statusError) return "error";
  if (!status || !status.enabled) return "ok";

  const { health, lock, v2 } = status;
  const modelHealth = v2?.modelHealth ?? health.modelHealth;
  const clientUpgraded = Boolean(v2?.clientUpgraded ?? health.clientUpgraded);
  const clientRestarted = Boolean(
    v2?.clientRestarted ?? health.clientRestarted,
  );
  const versionMismatch = Boolean(
    v2?.versionMismatch ?? health.versionMismatch,
  );
  const frameHealth = v2?.frameHealth ?? health.frameHealth;
  const executionPath =
    v2?.executionCapabilities?.executionPath ??
    health.executionCapabilities?.executionPath;
  const targetPhase = v2?.targetPhase ?? health.targetPhase;

  const isIdle = lock.state === "idle";
  const activeRouteBroken =
    !isIdle && (!health.mcpAvailable || !health.routeVerified);

  if (
    !health.installed ||
    health.blockedReason !== null ||
    !health.clientConnected ||
    activeRouteBroken ||
    health.screenRecording === "denied" ||
    health.accessibility === "denied" ||
    lock.state === "recovering" ||
    isModelHealthBlockingError(modelHealth?.planner) ||
    isModelHealthBlockingError(modelHealth?.decider) ||
    (clientUpgraded &&
      (health.accessibility !== "granted" ||
        health.screenRecording !== "granted")) ||
    frameHealth?.state === "screen_permission_missing" ||
    executionPath === "blocked" ||
    targetPhase === "blocked"
  ) {
    return "error";
  }

  if (
    (configuredDecider === "gemini:gemini-decision-2" &&
      (!health.geminiConfigured || !health.geminiAuthorized)) ||
    isModelHealthWarning(modelHealth?.planner) ||
    isModelHealthWarning(modelHealth?.decider) ||
    clientUpgraded ||
    clientRestarted ||
    versionMismatch ||
    frameHealth?.state === "privacy_masked" ||
    frameHealth?.state === "empty_capture" ||
    frameHealth?.state === "stream_interrupted" ||
    targetPhase === "lost"
  ) {
    return "warning";
  }

  return "ok";
}

export function splitPresetMembers(members: readonly TeamMember[]): {
  readonly core: TeamMember[];
  readonly onDemand: TeamMember[];
} {
  const core: TeamMember[] = [];
  const onDemand: TeamMember[] = [];
  for (const member of members) {
    if (member.enabled) {
      core.push(member);
    } else {
      onDemand.push(member);
    }
  }
  return { core, onDemand };
}

export interface CompactSpecLike {
  readonly provider: string;
  readonly model: string;
  readonly thinkingOptionId: string;
  readonly modeId: string;
  readonly features?: Readonly<Record<string, string | number | boolean>>;
}

export function getCompactMemberPoolSummary<T extends CompactSpecLike>(
  specs: readonly T[],
  activeSpec?: CompactSpecLike | null,
): {
  readonly primarySpec: CompactSpecLike | null;
  readonly extraCount: number;
} {
  if (specs.length === 0) {
    return { primarySpec: activeSpec ?? null, extraCount: 0 };
  }
  const primarySpec = activeSpec ?? specs[0];
  return {
    primarySpec,
    extraCount: Math.max(0, specs.length - 1),
  };
}

export interface SessionTitlePanelContext {
  readonly agentId?: string | null;
  readonly isCommanderSession?: boolean | null;
  readonly sessionKind?: SessionKind | null;
  readonly agentStatus?: string | null;
  readonly effectiveEnabled: boolean;
  readonly summary?: SessionTitleManagementSummary | null;
}

export interface SessionTitlePanelViewModel {
  readonly visible: boolean;
  readonly status: SessionTitleManagementStatus;
  readonly canEnable: boolean;
  readonly canDisable: boolean;
  readonly capabilityAvailable: boolean;
  readonly capabilityReason: string | null;
  readonly managedTitle: string | null;
  readonly currentTitle: string | null;
}

export function deriveSessionTitlePanelView(
  ctx: SessionTitlePanelContext,
): SessionTitlePanelViewModel {
  const hasExplicitAgent = Boolean(ctx.agentId?.trim());
  const summary = ctx.summary ?? null;
  const isValidCommander =
    ctx.sessionKind !== undefined && ctx.sessionKind !== null
      ? (ctx.sessionKind === "root-commander" ||
          ctx.sessionKind === "nested-commander") &&
        ctx.isCommanderSession !== false
      : ctx.isCommanderSession === true;
  const visible =
    hasExplicitAgent &&
    isValidCommander &&
    ctx.agentStatus !== "closed" &&
    ctx.effectiveEnabled === true &&
    summary !== null;

  const status: SessionTitleManagementStatus = summary?.status ?? "disabled";
  const capabilityAvailable = summary?.capabilityAvailable === true;

  return {
    visible,
    status,
    // Enabling or re-authorizing requires live host CLI capability.
    canEnable:
      visible &&
      (status === "disabled" || status === "paused_external") &&
      capabilityAvailable,
    // Revocation is always allowed while authorized/paused, even when CLI is unavailable.
    canDisable:
      visible && (status === "active" || status === "paused_external"),
    capabilityAvailable,
    capabilityReason: summary?.capabilityReason ?? null,
    managedTitle: summary?.managedTitle ?? null,
    currentTitle: summary?.currentTitle ?? null,
  };
}

export type SessionTitleMutationFeedbackKind =
  | "enabled-reloaded"
  | "enabled-pending-reload"
  | "disabled-reloaded"
  | "disabled-pending-reload"
  | "error";

export interface SessionTitleMutationFeedback {
  readonly variant: "success" | "info" | "error";
  readonly kind: SessionTitleMutationFeedbackKind;
  readonly error: string | null;
}

export function classifySessionTitleMutationFeedback(
  enabled: boolean,
  result: Pick<
    SetSessionTitleManagementOutput,
    "ok" | "reloaded" | "reloadRequired" | "error"
  >,
): SessionTitleMutationFeedback {
  if (!result.ok) {
    return {
      variant: "error",
      kind: "error",
      error: result.error,
    };
  }
  if (enabled) {
    return result.reloaded
      ? { variant: "success", kind: "enabled-reloaded", error: null }
      : { variant: "info", kind: "enabled-pending-reload", error: null };
  }
  return result.reloaded
    ? { variant: "success", kind: "disabled-reloaded", error: null }
    : { variant: "info", kind: "disabled-pending-reload", error: null };
}

export function deriveSessionModeSegment(
  explicitOverride: boolean | null | undefined,
): SessionModeSegment {
  if (explicitOverride === true) return "on";
  if (explicitOverride === false) return "off";
  return "auto";
}

function serializeStableJson(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeStableJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${serializeStableJson(entryValue)}`)
    .join(",")}}`;
}

export function buildPanelAgentGroupKey(agent: {
  readonly id: string;
  readonly status: string;
  readonly workspaceId: string;
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly currentModeId?: string | null;
  readonly modeId?: string | null;
  readonly thinkingOptionId?: string | null;
  readonly title?: string | null;
  readonly background?: boolean;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): string {
  const identity = resolveSessionIdentity(agent);
  const meta = agent.metadata ?? {};
  const managedTitle = meta[METADATA_KEYS.managedTitle] ?? null;
  const overrides = meta[METADATA_KEYS.memberOverrides];
  const rawPreset = meta[METADATA_KEYS.presetId];
  const presetFromMeta = typeof rawPreset === "string" ? rawPreset.trim() : "";
  const presetFromLabel = readLabelValue(agent.labels, LABEL_KEYS.preset) ?? "";
  const presetId = presetFromMeta || presetFromLabel;
  return [
    agent.id,
    agent.status,
    agent.workspaceId,
    agent.provider ?? "",
    agent.model ?? "",
    agent.currentModeId ?? agent.modeId ?? "",
    agent.thinkingOptionId ?? "",
    identity.parentAgentId ?? "",
    identity.parentServerId ?? "",
    identity.kind,
    identity.commanderSource ?? "",
    identity.roleId ?? "",
    identity.roleSource ?? "",
    presetId,
    identity.conflictReason ?? "",
    identity.protectedFromParentArchive ? "1" : "0",
    String(meta[METADATA_KEYS.teamEnabled] ?? ""),
    overrides ? serializeStableJson(overrides) : "",
    agent.title ?? "",
    managedTitle ? serializeStableJson(managedTitle) : "",
  ].join("|");
}

export function buildAgentDisplaySignature(agent: {
  readonly status: string;
  readonly provider: string;
  readonly model?: string | null;
  readonly currentModeId?: string | null;
  readonly modeId?: string | null;
  readonly thinkingOptionId?: string | null;
  readonly title?: string | null;
  readonly background?: boolean;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): string {
  const identity = resolveSessionIdentity(agent);
  const meta = agent.metadata ?? {};
  const enabled = meta[METADATA_KEYS.teamEnabled];
  const rawPreset = meta[METADATA_KEYS.presetId];
  const presetFromMeta = typeof rawPreset === "string" ? rawPreset.trim() : "";
  const presetFromLabel = readLabelValue(agent.labels, LABEL_KEYS.preset) ?? "";
  const preset = presetFromMeta || presetFromLabel;
  const overrides = meta[METADATA_KEYS.memberOverrides];
  const managedTitle = meta[METADATA_KEYS.managedTitle];
  return [
    agent.status,
    agent.provider,
    agent.model ?? "",
    agent.currentModeId ?? agent.modeId ?? "",
    agent.thinkingOptionId ?? "",
    identity.parentAgentId ?? "",
    identity.parentServerId ?? "",
    identity.kind,
    identity.commanderSource ?? "",
    identity.roleId ?? "",
    identity.roleSource ?? "",
    identity.conflictReason ?? "",
    identity.protectedFromParentArchive ? "1" : "0",
    String(enabled ?? ""),
    preset,
    overrides ? serializeStableJson(overrides) : "",
    agent.title ?? "",
    managedTitle ? serializeStableJson(managedTitle) : "",
  ].join("|");
}

export function buildSessionPillRefreshSignature(agent: {
  readonly status: string;
  readonly workspaceId: string;
  readonly cwd?: string | null;
  readonly title?: string | null;
  readonly background?: boolean;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): string {
  const identity = resolveSessionIdentity(agent);
  const meta = agent.metadata ?? {};
  const rawPreset = meta[METADATA_KEYS.presetId];
  const presetFromMeta = typeof rawPreset === "string" ? rawPreset.trim() : "";
  const presetFromLabel = readLabelValue(agent.labels, LABEL_KEYS.preset) ?? "";
  return [
    agent.status,
    agent.workspaceId,
    agent.cwd ?? "",
    identity.parentAgentId ?? "",
    identity.parentServerId ?? "",
    identity.kind,
    identity.commanderSource ?? "",
    identity.roleId ?? "",
    identity.roleSource ?? "",
    identity.conflictReason ?? "",
    identity.protectedFromParentArchive ? "1" : "0",
    String(meta[METADATA_KEYS.teamEnabled] ?? ""),
    presetFromMeta,
    presetFromLabel,
    agent.title ?? "",
  ].join("|");
}

export type ComposerPillDisplayState =
  | "loading"
  | "error"
  | "background"
  | "global-disabled"
  | "root-commander"
  | "nested-commander"
  | "unmanaged-child"
  | "team-member"
  | "conflict";

export type ComposerPillTone =
  | "neutral"
  | "active"
  | "muted"
  | "warning"
  | "danger";

export type ComposerCommanderModeSelection =
  | "auto"
  | "off"
  | `preset:${string}`;

export interface ComposerTeamPillViewInput {
  readonly globalEnabled: boolean;
  readonly settingsLoaded: boolean;
  readonly agentReady: boolean;
  readonly liveStatus?: string | null;
  readonly sessionState: SessionTeamStateOutput | null;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface ComposerTeamPillViewModel {
  readonly visible: boolean;
  readonly state: ComposerPillDisplayState;
  readonly tone: ComposerPillTone;
  readonly pillDisabled: boolean;
  readonly canMutate: boolean;
  readonly canSwitchCommanderMode: boolean;
  readonly canEnableNestedCommander: boolean;
  readonly canDisableNestedCommander: boolean;
  readonly disableNestedCommanderBlockedByLabel: boolean;
  readonly showPendingReload: boolean;
  readonly canReloadNow: boolean;
  readonly liveStatus: string | null;
  readonly capabilitiesLimited: boolean;
  readonly capabilityReasons: readonly string[];
  readonly disabledTools: readonly string[];
  readonly hasPendingHistoricalConfirmation: boolean;
  readonly conflictReason: SessionTeamStateOutput["conflictReason"];
  readonly activeModeSelection: ComposerCommanderModeSelection | null;
  readonly isFollowingDefault: boolean;
  readonly effectiveEnabled: boolean;
  readonly activePresetId: string | null;
  readonly activePresetName: string | null;
  readonly autoModePreview: SessionTeamStateOutput["autoModePreview"];
  readonly parentAgentId: string | null;
  readonly parentTitle: string | null;
  readonly roleId: string | null;
  readonly commanderSource: SessionTeamStateOutput["commanderSource"];
  readonly excludedByDirectory: string | null;
}

export function deriveComposerTeamPillView(
  input: ComposerTeamPillViewInput,
): ComposerTeamPillViewModel {
  const s = input.sessionState;
  const liveStatus = input.liveStatus ?? s?.status ?? null;
  const baseEmpty: ComposerTeamPillViewModel = {
    visible: true,
    state: "loading",
    tone: "neutral",
    pillDisabled: true,
    canMutate: false,
    canSwitchCommanderMode: false,
    canEnableNestedCommander: false,
    canDisableNestedCommander: false,
    disableNestedCommanderBlockedByLabel: false,
    showPendingReload: false,
    canReloadNow: false,
    liveStatus,
    capabilitiesLimited: false,
    capabilityReasons: [],
    disabledTools: [],
    hasPendingHistoricalConfirmation: false,
    conflictReason: null,
    activeModeSelection: null,
    isFollowingDefault: false,
    effectiveEnabled: false,
    activePresetId: null,
    activePresetName: null,
    autoModePreview: null,
    parentAgentId: null,
    parentTitle: null,
    roleId: null,
    commanderSource: null,
    excludedByDirectory: null,
  };

  if (
    !input.agentReady ||
    (!input.settingsLoaded && !s) ||
    (input.loading && !s)
  ) {
    return baseEmpty;
  }

  if (input.error && !s) {
    return {
      ...baseEmpty,
      state: "error",
      tone: "danger",
      pillDisabled: false,
    };
  }

  if (!s) {
    return baseEmpty;
  }

  if (s.sessionKind === "background") {
    return {
      ...baseEmpty,
      visible: false,
      state: "background",
      tone: "muted",
      pillDisabled: true,
      parentAgentId: s.parentAgentId,
      parentTitle: s.parentTitle ?? null,
    };
  }

  const effectiveGlobalEnabled = input.globalEnabled && s.globalEnabled;
  const showPendingReload = s.pendingReload === true;
  const canReloadNow = showPendingReload && liveStatus === "idle";
  const capabilitiesLimited = s.capabilities?.limited === true;
  const capabilityReasons = s.capabilities?.reasons ?? [];
  const disabledTools = s.capabilities?.disabledTools ?? [];

  const common: ComposerTeamPillViewModel = {
    ...baseEmpty,
    visible: true,
    pillDisabled: false,
    showPendingReload,
    canReloadNow,
    capabilitiesLimited,
    capabilityReasons,
    disabledTools,
    hasPendingHistoricalConfirmation: s.hasPendingHistoricalConfirmation,
    conflictReason: s.conflictReason,
    activePresetId: s.activePresetId,
    activePresetName: s.activePresetName,
    autoModePreview: s.autoModePreview ?? null,
    parentAgentId: s.parentAgentId,
    parentTitle: s.parentTitle ?? null,
    roleId: s.roleId,
    commanderSource: s.commanderSource,
    excludedByDirectory: s.excludedByDirectory,
  };

  if (!effectiveGlobalEnabled) {
    return {
      ...common,
      state: "global-disabled",
      tone: "muted",
      canMutate: false,
      effectiveEnabled: false,
      showPendingReload: false,
      canReloadNow: false,
    };
  }

  if (s.sessionKind === "conflict") {
    return {
      ...common,
      state: "conflict",
      tone: "danger",
      canMutate: false,
      effectiveEnabled: false,
    };
  }

  if (s.sessionKind === "team-member") {
    return {
      ...common,
      state: "team-member",
      tone: capabilitiesLimited ? "warning" : "neutral",
      canMutate: false,
      effectiveEnabled: s.effectiveEnabled,
    };
  }

  if (s.sessionKind === "unmanaged-child") {
    return {
      ...common,
      state: "unmanaged-child",
      tone: s.hasPendingHistoricalConfirmation ? "warning" : "muted",
      canMutate: true,
      canEnableNestedCommander: true,
      effectiveEnabled: false,
    };
  }

  const isFollowingDefault =
    s.explicitTeamEnabled === null && s.explicitPresetId === null;
  const activeModeSelection: ComposerCommanderModeSelection =
    s.explicitTeamEnabled === false
      ? "off"
      : !isFollowingDefault
        ? `preset:${s.activePresetId}`
        : "auto";

  if (s.sessionKind === "nested-commander") {
    const blockedByLabel = s.commanderSource === "label";
    return {
      ...common,
      state: "nested-commander",
      tone:
        showPendingReload || (s.effectiveEnabled && capabilitiesLimited)
          ? "warning"
          : s.effectiveEnabled
            ? "active"
            : "muted",
      canMutate: true,
      canSwitchCommanderMode: true,
      canDisableNestedCommander: !blockedByLabel,
      disableNestedCommanderBlockedByLabel: blockedByLabel,
      activeModeSelection,
      isFollowingDefault,
      effectiveEnabled: s.effectiveEnabled,
    };
  }

  return {
    ...common,
    state: "root-commander",
    tone:
      showPendingReload || (s.effectiveEnabled && capabilitiesLimited)
        ? "warning"
        : s.effectiveEnabled
          ? "active"
          : "muted",
    canMutate: true,
    canSwitchCommanderMode: true,
    activeModeSelection,
    isFollowingDefault,
    effectiveEnabled: s.effectiveEnabled,
  };
}

export type ComposerAutoOptionDescriptionKind =
  | "default"
  | "nested-default"
  | "workspace-disabled"
  | "excluded-directory"
  | "disabled";

export interface ComposerAutoOptionDisplay {
  readonly kind: ComposerAutoOptionDescriptionKind;
  readonly presetName: string | null;
}

export function deriveComposerAutoOptionDescriptionKind(input: {
  readonly state: ComposerPillDisplayState;
  readonly globalEnabled: boolean;
  readonly autoApplyToNewTopLevelAgents: boolean;
  readonly workspaceOverrideEnabled?: boolean | null;
  readonly excludedByDirectory?: string | null;
  readonly hasDefaultPreset: boolean;
  readonly autoModePreview?: SessionTeamStateOutput["autoModePreview"];
}): ComposerAutoOptionDescriptionKind {
  if (!input.globalEnabled) return "disabled";
  const preview = input.autoModePreview;
  if (preview) {
    if (!preview.effectiveEnabled) {
      if (preview.decisionSource === "workspace-override") {
        return "workspace-disabled";
      }
      if (
        preview.decisionSource === "excluded-directory" ||
        Boolean(preview.excludedByDirectory)
      ) {
        return "excluded-directory";
      }
      return "disabled";
    }
    const hasPreset = Boolean(
      preview.presetName?.trim() || preview.presetId?.trim() || input.hasDefaultPreset,
    );
    if (!hasPreset) return "disabled";
    return input.state === "nested-commander" ? "nested-default" : "default";
  }

  if (input.workspaceOverrideEnabled === false) return "workspace-disabled";
  if (input.workspaceOverrideEnabled === true) {
    if (!input.hasDefaultPreset) return "disabled";
    return input.state === "nested-commander" ? "nested-default" : "default";
  }
  if (input.excludedByDirectory) return "excluded-directory";
  if (input.state === "nested-commander") {
    return input.hasDefaultPreset ? "nested-default" : "disabled";
  }
  return input.autoApplyToNewTopLevelAgents && input.hasDefaultPreset
    ? "default"
    : "disabled";
}

export function deriveComposerAutoOptionDisplay(input: {
  readonly state: ComposerPillDisplayState;
  readonly globalEnabled: boolean;
  readonly autoApplyToNewTopLevelAgents: boolean;
  readonly workspaceOverrideEnabled?: boolean | null;
  readonly excludedByDirectory?: string | null;
  readonly defaultPresetName?: string | null;
  readonly autoModePreview?: SessionTeamStateOutput["autoModePreview"];
}): ComposerAutoOptionDisplay {
  const preview = input.autoModePreview;
  const presetName =
    preview?.presetName?.trim() ||
    preview?.presetId?.trim() ||
    input.defaultPresetName?.trim() ||
    null;
  const kind = deriveComposerAutoOptionDescriptionKind({
    state: input.state,
    globalEnabled: input.globalEnabled,
    autoApplyToNewTopLevelAgents: input.autoApplyToNewTopLevelAgents,
    workspaceOverrideEnabled: input.workspaceOverrideEnabled,
    excludedByDirectory: input.excludedByDirectory,
    hasDefaultPreset: Boolean(presetName),
    autoModePreview: preview,
  });
  return { kind, presetName };
}

export const WORKSPACE_QUEUE_POLL_BASE_MS = 10_000;
export const WORKSPACE_QUEUE_POLL_MAX_MS = 60_000;

export type AgentQueueBadge =
  | {
      readonly kind: "unknown";
      readonly tone: "muted";
    }
  | {
      readonly kind: "held" | "queued";
      readonly tone: "warning" | "neutral";
      readonly queuedCount: number;
      readonly commanderQueuedCount: number;
      readonly humanQueuedCount: number;
      readonly waitMinutes: string | null;
    };

export function deriveAgentQueueBadge(
  summary: AgentMessageQueueSummary | null | undefined,
): AgentQueueBadge | null {
  if (summary === undefined) return null;
  if (summary === null) {
    return { kind: "unknown", tone: "muted" };
  }
  const waitMinutes = formatQueueWaitMinutes(summary.oldestWaitMs);
  if (summary.held) {
    return {
      kind: "held",
      tone: "warning",
      queuedCount: summary.queuedCount,
      commanderQueuedCount: summary.commanderQueuedCount,
      humanQueuedCount: summary.humanQueuedCount,
      waitMinutes,
    };
  }
  if (summary.queuedCount > 0) {
    return {
      kind: "queued",
      tone: isQueueAttentionNeeded(summary) ? "warning" : "neutral",
      queuedCount: summary.queuedCount,
      commanderQueuedCount: summary.commanderQueuedCount,
      humanQueuedCount: summary.humanQueuedCount,
      waitMinutes,
    };
  }
  return null;
}

export type AgentQueueBadgeLabelDescriptor =
  | { readonly key: "panel.queueUnknownBadge" }
  | { readonly key: "panel.queueHeldBadge" }
  | {
      readonly key: "panel.queueHeldCountBadge";
      readonly params: { readonly count: number };
    }
  | {
      readonly key: "panel.queueQueuedBadge";
      readonly params: { readonly count: number };
    }
  | {
      readonly key: "panel.queueQueuedCommanderBadge";
      readonly params: { readonly count: number; readonly commander: number };
    };

export type AgentQueueDetailPartDescriptor =
  | {
      readonly key: "panel.queueHumanDetail";
      readonly params: { readonly count: number };
    }
  | { readonly key: "panel.queueWaitLessThanMinute" }
  | {
      readonly key: "panel.queueWaitMinutes";
      readonly params: { readonly minutes: string };
    };

export function describeAgentQueueBadge(badge: AgentQueueBadge): {
  readonly label: AgentQueueBadgeLabelDescriptor;
  readonly detailParts: readonly AgentQueueDetailPartDescriptor[];
} {
  if (badge.kind === "unknown") {
    return {
      label: { key: "panel.queueUnknownBadge" },
      detailParts: [],
    };
  }

  const label: AgentQueueBadgeLabelDescriptor =
    badge.kind === "held"
      ? badge.queuedCount > 0
        ? {
            key: "panel.queueHeldCountBadge",
            params: { count: badge.queuedCount },
          }
        : { key: "panel.queueHeldBadge" }
      : badge.commanderQueuedCount > 0
        ? {
            key: "panel.queueQueuedCommanderBadge",
            params: {
              count: badge.queuedCount,
              commander: badge.commanderQueuedCount,
            },
          }
        : {
            key: "panel.queueQueuedBadge",
            params: { count: badge.queuedCount },
          };

  const detailParts: AgentQueueDetailPartDescriptor[] = [];
  if (badge.humanQueuedCount > 0) {
    detailParts.push({
      key: "panel.queueHumanDetail",
      params: { count: badge.humanQueuedCount },
    });
  }
  if (badge.waitMinutes === "<1") {
    detailParts.push({ key: "panel.queueWaitLessThanMinute" });
  } else if (badge.waitMinutes !== null) {
    detailParts.push({
      key: "panel.queueWaitMinutes",
      params: { minutes: badge.waitMinutes },
    });
  }

  return { label, detailParts };
}

export function buildWorkspaceQueueDisplaySignature(
  agents: readonly Pick<WorkspaceTeamAgent, "agentId" | "messageQueue">[],
): string {
  return JSON.stringify(
    [...agents]
      .sort((a, b) => a.agentId.localeCompare(b.agentId))
      .map((agent) => [
        agent.agentId,
        buildMessageQueueSignature(agent.messageQueue),
      ]),
  );
}

export function isPanelTabVisible(
  layoutState: PluginWorkspaceLayoutState | null | undefined,
  tabId: string | null | undefined,
): boolean {
  const normalizedTabId = tabId?.trim();
  if (!layoutState || !normalizedTabId) return false;

  const focusedTabId = layoutState.focusedTabId?.trim() || "";
  if (focusedTabId) {
    const focusedTab = layoutState.tabs.find(
      (item) => item.id === focusedTabId,
    );
    if (focusedTab && focusedTab.paneId === null) {
      return normalizedTabId === focusedTabId;
    }
  }

  const activePane = layoutState.panes.find(
    (pane) => pane.activeTabId === normalizedTabId,
  );
  if (activePane) {
    return activePane.kind === "explorer"
      ? layoutState.explorer.visible === true
      : true;
  }

  if (focusedTabId === normalizedTabId) {
    const tab = layoutState.tabs.find((item) => item.id === normalizedTabId);
    if (!tab) {
      return true;
    }
    const ownerPane = layoutState.panes.find((pane) => pane.id === tab.paneId);
    if (!ownerPane) return false;
    return ownerPane.kind === "explorer"
      ? layoutState.explorer.visible === true
      : true;
  }

  return false;
}

export function shouldPollWorkspaceMessageQueues(input: {
  readonly visible: boolean;
  readonly effectiveEnabled: boolean;
  readonly hasEligibleBusyMembers: boolean;
}): boolean {
  return (
    input.visible === true &&
    input.effectiveEnabled === true &&
    input.hasEligibleBusyMembers === true
  );
}

export function computeQueuePollDelayMs(consecutiveFailures: number): number {
  const failures =
    typeof consecutiveFailures === "number" &&
    Number.isFinite(consecutiveFailures) &&
    consecutiveFailures > 0
      ? Math.floor(consecutiveFailures)
      : 0;
  if (failures === 0) return WORKSPACE_QUEUE_POLL_BASE_MS;
  const delay = WORKSPACE_QUEUE_POLL_BASE_MS * 2 ** Math.min(failures, 10);
  return Math.min(delay, WORKSPACE_QUEUE_POLL_MAX_MS);
}

export type WorkspaceQueuePollOutcome = "ok" | "error" | "skipped";

export interface WorkspaceQueuePollerOptions<TimerId = ReturnType<typeof setTimeout>> {
  readonly runSilentRefresh: () => Promise<WorkspaceQueuePollOutcome>;
  readonly scheduleTimeout?: (fn: () => void, ms: number) => TimerId;
  readonly cancelTimeout?: (id: TimerId) => void;
}

export interface WorkspaceQueuePoller {
  setActive(active: boolean): void;
  noteExternalSuccess(): void;
  resetScope(): void;
  dispose(): void;
  getState(): {
    readonly active: boolean;
    readonly running: boolean;
    readonly consecutiveFailures: number;
    readonly hasPendingTimer: boolean;
  };
}

export function createWorkspaceQueuePoller<TimerId = ReturnType<typeof setTimeout>>(
  options: WorkspaceQueuePollerOptions<TimerId>,
): WorkspaceQueuePoller {
  const scheduleTimeout =
    options.scheduleTimeout ??
    ((fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as TimerId);
  const cancelTimeout =
    options.cancelTimeout ??
    ((id: TimerId) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>));

  let active = false;
  let disposed = false;
  let running = false;
  let consecutiveFailures = 0;
  let timer: TimerId | null = null;
  let generation = 0;

  const clearTimer = () => {
    if (timer !== null) {
      cancelTimeout(timer);
      timer = null;
    }
  };

  const scheduleNext = () => {
    if (!active || disposed || running || timer !== null) return;
    const gen = generation;
    const delay = computeQueuePollDelayMs(consecutiveFailures);
    timer = scheduleTimeout(() => {
      timer = null;
      void tick(gen);
    }, delay);
  };

  const tick = async (gen: number) => {
    if (disposed || !active || gen !== generation || running) return;
    running = true;
    let outcome: WorkspaceQueuePollOutcome = "error";
    try {
      outcome = await options.runSilentRefresh();
    } catch {
      outcome = "error";
    } finally {
      running = false;
    }
    if (disposed || !active) return;
    if (gen !== generation) {
      if (timer === null) {
        scheduleNext();
      }
      return;
    }
    if (outcome === "ok") {
      consecutiveFailures = 0;
    } else if (outcome === "error") {
      consecutiveFailures += 1;
    }
    scheduleNext();
  };

  return {
    setActive(nextActive: boolean) {
      if (disposed) return;
      if (nextActive === active) {
        if (active && !running && timer === null) {
          scheduleNext();
        }
        return;
      }
      active = nextActive;
      if (!active) {
        generation += 1;
        clearTimer();
        consecutiveFailures = 0;
      } else {
        scheduleNext();
      }
    },
    noteExternalSuccess() {
      if (disposed) return;
      consecutiveFailures = 0;
      if (active && !running && timer !== null) {
        clearTimer();
        scheduleNext();
      }
    },
    resetScope() {
      if (disposed) return;
      generation += 1;
      clearTimer();
      consecutiveFailures = 0;
      active = false;
    },
    dispose() {
      disposed = true;
      active = false;
      generation += 1;
      clearTimer();
    },
    getState() {
      return {
        active,
        running,
        consecutiveFailures,
        hasPendingTimer: timer !== null,
      };
    },
  };
}

export function resolveEffectiveParentAgentId(
  serverAgent:
    | { readonly parentAgentId: string | null }
    | null
    | undefined,
  fallbackIdentity?: { readonly parentAgentId: string | null } | null,
): string | null {
  if (serverAgent !== null && serverAgent !== undefined) {
    return serverAgent.parentAgentId ?? null;
  }
  return fallbackIdentity?.parentAgentId ?? null;
}

export function buildPanelActionScopeKey(
  workspaceId: string,
  explicitAgentId?: string | null,
  effectiveCommanderId?: string | null,
): string {
  const normalizedWorkspace = workspaceId.trim();
  const normalizedExplicit = explicitAgentId?.trim() ?? "";
  const normalizedCommander = effectiveCommanderId?.trim() ?? "";
  return `${normalizedWorkspace}:${normalizedExplicit}:${normalizedCommander}`;
}

export interface PanelActionScopeToken {
  readonly actionScopeKey: string;
  readonly generation: number;
}

export interface ScopedPanelActionOptions<TResult> {
  readonly onStart?: () => void;
  readonly execute: () => Promise<TResult>;
  readonly onAlwaysAfterSuccess?: (result: TResult) => void;
  readonly onScopedSuccess?: (result: TResult) => void | Promise<void>;
  readonly onAlwaysAfterError?: (error: unknown) => void;
  readonly onScopedError?: (error: unknown) => void | Promise<void>;
  readonly onScopedFinally?: () => void;
}

export interface PanelActionScopeGuard {
  setMounted(nextMounted: boolean): void;
  syncActionScope(actionScopeKey: string): void;
  captureToken(expectedActionScopeKey?: string): PanelActionScopeToken;
  isTokenActive(token: PanelActionScopeToken): boolean;
  isActionScopeActive(expectedActionScopeKey: string): boolean;
  runScopedAction<TResult>(
    scopeOrToken: string | PanelActionScopeToken,
    options: ScopedPanelActionOptions<TResult>,
  ): Promise<void>;
  getSnapshot(): {
    readonly mounted: boolean;
    readonly activeActionScopeKey: string;
    readonly generation: number;
  };
}

export function createPanelActionScopeGuard(
  initialActionScopeKey: string,
): PanelActionScopeGuard {
  let mounted = true;
  let activeActionScopeKey = initialActionScopeKey;
  let generation = 0;

  const isActionScopeActive = (expectedActionScopeKey: string) =>
    mounted && activeActionScopeKey === expectedActionScopeKey;

  const isTokenActive = (token: PanelActionScopeToken) =>
    mounted &&
    activeActionScopeKey === token.actionScopeKey &&
    generation === token.generation;

  const captureToken = (
    expectedActionScopeKey?: string,
  ): PanelActionScopeToken => ({
    actionScopeKey: expectedActionScopeKey ?? activeActionScopeKey,
    generation,
  });

  return {
    setMounted(nextMounted: boolean) {
      if (!nextMounted) {
        generation += 1;
      }
      mounted = nextMounted;
    },
    syncActionScope(actionScopeKey: string) {
      if (actionScopeKey !== activeActionScopeKey) {
        activeActionScopeKey = actionScopeKey;
        generation += 1;
      }
    },
    captureToken,
    isTokenActive,
    isActionScopeActive,
    async runScopedAction<TResult>(
      scopeOrToken: string | PanelActionScopeToken,
      options: ScopedPanelActionOptions<TResult>,
    ): Promise<void> {
      const token: PanelActionScopeToken =
        typeof scopeOrToken === "string"
          ? captureToken(scopeOrToken)
          : scopeOrToken;
      if (!isTokenActive(token)) {
        return;
      }
      options.onStart?.();
      try {
        const result = await options.execute();
        options.onAlwaysAfterSuccess?.(result);
        if (isTokenActive(token)) {
          await options.onScopedSuccess?.(result);
        }
      } catch (err) {
        options.onAlwaysAfterError?.(err);
        if (isTokenActive(token)) {
          await options.onScopedError?.(err);
        }
      } finally {
        if (isTokenActive(token)) {
          options.onScopedFinally?.();
        }
      }
    },
    getSnapshot() {
      return {
        mounted,
        activeActionScopeKey,
        generation,
      };
    },
  };
}

export type ScopedPanelLoadSource = "manual" | "auto" | "poll";

export interface ScopedPanelLoadOptions {
  readonly silent?: boolean;
  readonly source?: ScopedPanelLoadSource;
}

export interface ScopedPanelLoaderCallbacks<TState> {
  readonly onState: (next: TState | null) => void;
  readonly onLoadingChange: (loading: boolean) => void;
  readonly onRefreshingChange: (refreshing: boolean) => void;
  readonly onErrorChange: (error: string | null) => void;
  readonly onExternalSuccess?: () => void;
}

export interface ScopedPanelLoader<TState> {
  setMounted(nextMounted: boolean): void;
  syncActiveScope(scopeKey: string): void;
  switchScope(nextScopeKey: string): void;
  isScopeActive(scopeKey: string): boolean;
  load(
    expectedScopeKey: string,
    fetcher: () => Promise<TState>,
    options?: ScopedPanelLoadOptions,
  ): Promise<WorkspaceQueuePollOutcome>;
  getSnapshot(): {
    readonly mounted: boolean;
    readonly activeScopeKey: string;
    readonly reqId: number;
    readonly inFlightScope: string | null;
    readonly hasPendingRefresh: boolean;
    readonly state: TState | null;
  };
}

export function createScopedPanelLoader<TState>(
  initialScopeKey: string,
  callbacks: ScopedPanelLoaderCallbacks<TState>,
): ScopedPanelLoader<TState> {
  let mounted = true;
  let activeScopeKey = initialScopeKey;
  let reqId = 0;
  let inFlightScope: string | null = null;
  let currentState: TState | null = null;
  let pendingRefresh: {
    readonly silent: boolean;
    readonly fetcher: () => Promise<TState>;
  } | null = null;

  const takePendingRefresh = () => {
    const next = pendingRefresh;
    pendingRefresh = null;
    return next;
  };

  const load = async (
    expectedScopeKey: string,
    fetcher: () => Promise<TState>,
    options?: ScopedPanelLoadOptions,
  ): Promise<WorkspaceQueuePollOutcome> => {
    if (!mounted || activeScopeKey !== expectedScopeKey) {
      return "skipped";
    }

    const silent = options?.silent ?? false;
    const source: ScopedPanelLoadSource =
      options?.source ?? (silent ? "auto" : "manual");

    if (inFlightScope === expectedScopeKey) {
      if (source === "poll") {
        return "skipped";
      }
      pendingRefresh = {
        silent: pendingRefresh ? pendingRefresh.silent && silent : silent,
        fetcher,
      };
      if (!silent && currentState !== null) {
        callbacks.onRefreshingChange(true);
      }
      return "skipped";
    }

    pendingRefresh = null;
    const myReqId = reqId + 1;
    reqId = myReqId;
    inFlightScope = expectedScopeKey;

    if (currentState === null) {
      callbacks.onLoadingChange(true);
    } else if (!silent) {
      callbacks.onRefreshingChange(true);
    }
    if (!silent) {
      callbacks.onErrorChange(null);
    }

    try {
      const next = await fetcher();
      if (
        !mounted ||
        reqId !== myReqId ||
        activeScopeKey !== expectedScopeKey
      ) {
        return "skipped";
      }
      currentState = next;
      callbacks.onState(next);
      callbacks.onErrorChange(null);
      if (source !== "poll") {
        callbacks.onExternalSuccess?.();
      }
      return "ok";
    } catch (err) {
      if (
        !mounted ||
        reqId !== myReqId ||
        activeScopeKey !== expectedScopeKey
      ) {
        return "skipped";
      }
      if (currentState === null || !silent) {
        callbacks.onErrorChange(
          err instanceof Error ? err.message : String(err),
        );
      }
      return "error";
    } finally {
      if (reqId === myReqId) {
        inFlightScope = null;
        if (mounted && activeScopeKey === expectedScopeKey) {
          const queued = takePendingRefresh();
          if (queued) {
            if (queued.silent) {
              callbacks.onLoadingChange(false);
              callbacks.onRefreshingChange(false);
            }
            void load(expectedScopeKey, queued.fetcher, {
              silent: queued.silent,
              source: queued.silent ? "auto" : "manual",
            });
          } else {
            callbacks.onLoadingChange(false);
            callbacks.onRefreshingChange(false);
          }
        }
      }
    }
  };

  return {
    setMounted(nextMounted: boolean) {
      mounted = nextMounted;
    },
    syncActiveScope(scopeKey: string) {
      activeScopeKey = scopeKey;
    },
    switchScope(nextScopeKey: string) {
      activeScopeKey = nextScopeKey;
      reqId += 1;
      inFlightScope = null;
      pendingRefresh = null;
      currentState = null;
      if (mounted) {
        callbacks.onState(null);
        callbacks.onLoadingChange(true);
        callbacks.onRefreshingChange(false);
        callbacks.onErrorChange(null);
      }
    },
    isScopeActive(scopeKey: string) {
      return mounted && activeScopeKey === scopeKey;
    },
    load,
    getSnapshot() {
      return {
        mounted,
        activeScopeKey,
        reqId,
        inFlightScope,
        hasPendingRefresh: pendingRefresh !== null,
        state: currentState,
      };
    },
  };
}

export const MEMBER_CONCURRENCY_PRESETS = [
  1, 2, 4, 6, 8, 16, 32, 64, 128,
] as const;

export const SWARM_COUNTDOWN_TICK_MS = 30_000;

export interface SwarmBannerView {
  readonly active: boolean;
  readonly expired: boolean;
  readonly enabled: boolean;
  readonly manual: boolean;
  readonly remainingMs: number | null;
  readonly expiresAt: number | null;
  readonly concurrencyMode: SwarmConcurrencyMode;
  readonly multiplier: number;
  readonly targetConcurrency: number;
  readonly durationHours: SwarmDurationHours;
}

export function formatSwarmRemainingTime(
  remainingMs: number | null,
  locale: string,
): string | null {
  if (remainingMs === null || !Number.isFinite(remainingMs)) {
    return null;
  }
  const clampedMs = Math.max(0, remainingMs);
  const isZh = locale.trim().toLowerCase().startsWith("zh");
  if (clampedMs < 60_000) {
    return isZh ? "<1分钟" : "<1m";
  }
  const totalMinutes = Math.floor(clampedMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) {
    return isZh ? `${hours}小时 ${minutes}分` : `${hours}h ${minutes}m`;
  }
  if (hours > 0) {
    return isZh ? `${hours}小时` : `${hours}h`;
  }
  return isZh ? `${minutes}分钟` : `${minutes}m`;
}

function isSwarmModeSummary(
  swarm: SwarmModeSettings | SwarmModeSummary,
): swarm is SwarmModeSummary {
  return "active" in swarm && "expired" in swarm && "remainingMs" in swarm;
}

export function deriveSwarmBannerView(
  swarm: SwarmModeSettings | SwarmModeSummary | null | undefined,
  nowMs = Date.now(),
): SwarmBannerView {
  if (!swarm) {
    const resolved = resolveSwarmModeState(undefined, nowMs);
    return {
      active: resolved.active,
      expired: resolved.expired,
      enabled: resolved.enabled,
      manual: resolved.durationHours === null,
      remainingMs: resolved.remainingMs,
      expiresAt: resolved.expiresAt,
      concurrencyMode: resolved.concurrencyMode,
      multiplier: resolved.multiplier,
      targetConcurrency: resolved.targetConcurrency,
      durationHours: resolved.durationHours,
    };
  }

  if (
    isSwarmModeSummary(swarm) &&
    swarm.expiresAt === null &&
    !(swarm.enabled && swarm.activatedAt !== null && swarm.durationHours !== null)
  ) {
    return {
      active: swarm.active,
      expired: swarm.expired,
      enabled: swarm.enabled,
      manual:
        swarm.durationHours === null ||
        (swarm.active && swarm.expiresAt === null),
      remainingMs: swarm.active ? swarm.remainingMs : null,
      expiresAt: null,
      concurrencyMode: swarm.concurrencyMode,
      multiplier: swarm.multiplier,
      targetConcurrency: swarm.targetConcurrency,
      durationHours: swarm.durationHours,
    };
  }

  const resolved = resolveSwarmModeState(swarm, nowMs);
  return {
    active: resolved.active,
    expired: resolved.expired,
    enabled: resolved.enabled,
    manual:
      resolved.durationHours === null ||
      (resolved.active && resolved.expiresAt === null),
    remainingMs: resolved.remainingMs,
    expiresAt: resolved.expiresAt,
    concurrencyMode: resolved.concurrencyMode,
    multiplier: resolved.multiplier,
    targetConcurrency: resolved.targetConcurrency,
    durationHours: resolved.durationHours,
  };
}

export function shouldRunSwarmCountdownTimer(
  state: { readonly active: boolean; readonly expiresAt: number | null },
  isVisible: boolean,
): boolean {
  return (
    isVisible === true && state.active === true && state.expiresAt !== null
  );
}

export function computeSwarmCountdownDelayMs(
  remainingMs: number | null,
  maxIntervalMs = SWARM_COUNTDOWN_TICK_MS,
): number | null {
  if (
    remainingMs === null ||
    !Number.isFinite(remainingMs) ||
    remainingMs <= 0
  ) {
    return null;
  }
  const safeMax =
    Number.isFinite(maxIntervalMs) && maxIntervalMs > 0
      ? maxIntervalMs
      : SWARM_COUNTDOWN_TICK_MS;
  return Math.max(1, Math.min(safeMax, Math.ceil(remainingMs)));
}

export function resolveSwarmTimerTickNowMs(params: {
  readonly actualNowMs: number;
  readonly expiresAt: number | null;
  readonly isFinalDeadlineTick: boolean;
}): number {
  if (
    params.isFinalDeadlineTick &&
    params.expiresAt !== null &&
    Number.isFinite(params.expiresAt) &&
    params.actualNowMs >= params.expiresAt - 10
  ) {
    return Math.max(params.actualNowMs, params.expiresAt);
  }
  return params.actualNowMs;
}

export interface SwarmCountdownSchedulePlan {
  readonly action: "none" | "refresh_now" | "schedule";
  readonly delayMs: number | null;
  readonly isFinalDeadlineTick: boolean;
  readonly nowMs: number;
}

export function planSwarmCountdownSchedule(params: {
  readonly active: boolean;
  readonly expiresAt: number | null;
  readonly isVisible: boolean;
  readonly nowMs?: number;
  readonly maxIntervalMs?: number;
}): SwarmCountdownSchedulePlan {
  const nowMs = params.nowMs ?? Date.now();
  if (
    !shouldRunSwarmCountdownTimer(
      { active: params.active, expiresAt: params.expiresAt },
      params.isVisible,
    ) ||
    params.expiresAt === null ||
    !Number.isFinite(params.expiresAt)
  ) {
    return {
      action: "none",
      delayMs: null,
      isFinalDeadlineTick: false,
      nowMs,
    };
  }

  const liveRemainingMs = params.expiresAt - nowMs;
  if (liveRemainingMs <= 0) {
    return {
      action: "refresh_now",
      delayMs: null,
      isFinalDeadlineTick: true,
      nowMs,
    };
  }

  const maxIntervalMs =
    params.maxIntervalMs !== undefined &&
    Number.isFinite(params.maxIntervalMs) &&
    params.maxIntervalMs > 0
      ? params.maxIntervalMs
      : SWARM_COUNTDOWN_TICK_MS;
  const delayMs = computeSwarmCountdownDelayMs(liveRemainingMs, maxIntervalMs);
  if (delayMs === null) {
    return {
      action: "refresh_now",
      delayMs: null,
      isFinalDeadlineTick: true,
      nowMs,
    };
  }

  return {
    action: "schedule",
    delayMs,
    isFinalDeadlineTick: liveRemainingMs <= maxIntervalMs,
    nowMs,
  };
}

export interface VisibilityRefreshTarget {
  readonly document?: {
    readonly visibilityState?: string;
    readonly addEventListener?: (type: string, listener: () => void) => void;
    readonly removeEventListener?: (
      type: string,
      listener: () => void,
    ) => void;
  };
  readonly window?: {
    readonly addEventListener?: (type: string, listener: () => void) => void;
    readonly removeEventListener?: (
      type: string,
      listener: () => void,
    ) => void;
  };
}

export function subscribeSwarmVisibilityRefresh(
  onRefresh: () => void,
  env: VisibilityRefreshTarget = globalThis as unknown as VisibilityRefreshTarget,
): () => void {
  const doc = env.document;
  const win = env.window;
  const handleVisibilityChange = () => {
    if (
      !doc ||
      doc.visibilityState === undefined ||
      doc.visibilityState === "visible"
    ) {
      onRefresh();
    }
  };
  const handleFocus = () => {
    onRefresh();
  };

  doc?.addEventListener?.("visibilitychange", handleVisibilityChange);
  win?.addEventListener?.("focus", handleFocus);

  return () => {
    doc?.removeEventListener?.("visibilitychange", handleVisibilityChange);
    win?.removeEventListener?.("focus", handleFocus);
  };
}

export function parseMemberConcurrencyInput(
  raw: string,
  fallback: number,
): number {
  const safeFallback = getMemberMaxConcurrency({ maxConcurrency: fallback });
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return safeFallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return safeFallback;
  }
  return Math.min(MAX_MEMBER_CONCURRENCY, parsed);
}

export function shouldResetMemberEditorDraft(
  prev: { readonly open: boolean; readonly memberId: string | null },
  next: { readonly open: boolean; readonly memberId: string | null },
): boolean {
  if (!next.open) return false;
  if (!prev.open) return true;
  return prev.memberId !== next.memberId;
}

export interface PanelMemberConcurrencyView {
  readonly baseMaxConcurrency: number;
  readonly effectiveMaxConcurrency: number;
  readonly isSwarmBoosted: boolean;
  readonly runningCount: number;
  readonly idleCount: number;
  readonly showSlotSummary: boolean;
  readonly isAtCapacity: boolean;
}

export function derivePanelMemberConcurrencyView(params: {
  readonly member: Pick<TeamMember, "maxConcurrency">;
  readonly resolved?: {
    readonly baseMaxConcurrency?: number;
    readonly runningCount?: number;
    readonly idleCount?: number;
  };
  readonly swarm: ResolvedSwarmModeState;
  readonly slotCounts?: {
    readonly runningCount: number;
    readonly idleCount: number;
  };
}): PanelMemberConcurrencyView {
  const baseMaxConcurrency =
    params.resolved?.baseMaxConcurrency !== undefined
      ? getMemberMaxConcurrency({
          maxConcurrency: params.resolved.baseMaxConcurrency,
        })
      : getMemberMaxConcurrency(params.member);
  const effectiveMaxConcurrency = resolveEffectiveMemberConcurrency(
    { maxConcurrency: baseMaxConcurrency },
    params.swarm,
  );
  const isSwarmBoosted =
    params.swarm.active && effectiveMaxConcurrency > baseMaxConcurrency;
  const runningCount =
    params.slotCounts?.runningCount ?? params.resolved?.runningCount ?? 0;
  const idleCount =
    params.slotCounts?.idleCount ?? params.resolved?.idleCount ?? 0;
  const showSlotSummary =
    effectiveMaxConcurrency >= 2 || runningCount > 0 || idleCount > 0;
  const isAtCapacity = runningCount >= effectiveMaxConcurrency;

  return {
    baseMaxConcurrency,
    effectiveMaxConcurrency,
    isSwarmBoosted,
    runningCount,
    idleCount,
    showSlotSummary,
    isAtCapacity,
  };
}

export function buildSwarmPreviewStateKey(
  state: Pick<
    ResolvedSwarmModeState,
    | "active"
    | "expired"
    | "concurrencyMode"
    | "multiplier"
    | "targetConcurrency"
    | "durationHours"
    | "remainingMs"
  >,
): string {
  const remainingToken = !state.active
    ? "inactive"
    : state.remainingMs === null
      ? "manual"
      : String(Math.max(1, Math.ceil(state.remainingMs / 60_000)));
  return [
    state.active ? "1" : "0",
    state.expired ? "1" : "0",
    state.concurrencyMode,
    String(state.multiplier),
    String(state.targetConcurrency),
    state.durationHours === null ? "manual" : String(state.durationHours),
    remainingToken,
  ].join(":");
}

export interface TaggedPreviewResult {
  readonly stateKey: string;
  readonly text: string;
}

export function acceptPreviewRpcResult(params: {
  readonly result: {
    readonly commanderPrompt: string;
    readonly swarmMode?: SwarmModeSummary | null;
  };
  readonly expectedStateKey: string;
}): TaggedPreviewResult | null {
  if (params.result.swarmMode == null) {
    return null;
  }
  const actualStateKey = buildSwarmPreviewStateKey(params.result.swarmMode);
  if (actualStateKey !== params.expectedStateKey) {
    return null;
  }
  return {
    stateKey: actualStateKey,
    text: params.result.commanderPrompt,
  };
}

export function resolveDisplayedPreviewText(params: {
  readonly rpcPreview: TaggedPreviewResult | null;
  readonly currentStateKey: string;
  readonly localFallbackPreview: string;
}): string {
  if (
    params.rpcPreview !== null &&
    params.rpcPreview.stateKey === params.currentStateKey
  ) {
    return params.rpcPreview.text;
  }
  return params.localFallbackPreview;
}

export interface CopyPreviewResolution {
  readonly text: string;
  readonly staleSwarmState: boolean;
  readonly copyNowMs: number;
}

export function resolvePreviewTextForCopy(params: {
  readonly swarmMode: SwarmModeSettings | undefined;
  readonly renderedSwarmStateKey: string;
  readonly displayedPreview: string;
  readonly buildLiveFallbackPreview: (
    liveSwarmState: ResolvedSwarmModeState,
  ) => string;
  readonly nowMs?: number;
}): CopyPreviewResolution {
  const copyNowMs = params.nowMs ?? Date.now();
  const liveSwarmState = resolveSwarmModeState(params.swarmMode, copyNowMs);
  const liveKey = buildSwarmPreviewStateKey(liveSwarmState);
  if (liveKey !== params.renderedSwarmStateKey) {
    return {
      text: params.buildLiveFallbackPreview(liveSwarmState),
      staleSwarmState: true,
      copyNowMs,
    };
  }
  return {
    text: params.displayedPreview,
    staleSwarmState: false,
    copyNowMs,
  };
}

export function reconcileLocalSettingsAfterQueueSettle<TTextPatch>(params: {
  readonly confirmedValues: TeamSettingsValues;
  readonly pendingUpdaters?: readonly ((
    current: TeamSettingsValues,
  ) => TeamSettingsValues)[];
  readonly dirtyTextPatches?: readonly TTextPatch[];
  readonly cloneValues: (values: TeamSettingsValues) => TeamSettingsValues;
  readonly applyTextPatches?: (
    values: TeamSettingsValues,
    patches: readonly TTextPatch[],
  ) => TeamSettingsValues;
}): TeamSettingsValues {
  let next = params.cloneValues(params.confirmedValues);
  if (params.pendingUpdaters) {
    for (const updater of params.pendingUpdaters) {
      next = updater(next);
    }
  }
  if (
    params.applyTextPatches &&
    params.dirtyTextPatches &&
    params.dirtyTextPatches.length > 0
  ) {
    next = params.applyTextPatches(next, params.dirtyTextPatches);
  }
  return next;
}

export interface PostQueueConfirmedValuesInput {
  readonly hookValues: TeamSettingsValues;
  readonly hookRevision: string | null;
  readonly lastSyncedRevision: string | null;
  readonly storeReady: boolean;
  readonly storeValues: TeamSettingsValues | null;
  readonly storeRevision: string | null;
  readonly lastOutcome: {
    readonly ok: boolean;
    readonly preparedInvalid: boolean;
    readonly savedValues: TeamSettingsValues | null;
    readonly revisionBefore: string | null;
    readonly postWriteStoreConfirmed: boolean;
    readonly postWriteConfirmedSnapshot?: {
      readonly values: TeamSettingsValues;
      readonly revision: string;
      readonly rpcConfirmedSeq?: number;
    } | null;
  } | null;
  readonly hadFailure: boolean;
  readonly stalePreWriteRevisions?: ReadonlySet<string>;
}

export interface PostQueueReconcileDecision {
  readonly shouldReconcile: boolean;
  readonly confirmedValues: TeamSettingsValues | null;
  readonly adoptedHostValues: boolean;
  readonly nextSyncedRevision: string | null;
  readonly stalePreWriteRevision: string | null;
  readonly confirmedStoreRevision: string | null;
}

export function resolvePostQueueConfirmedValues(
  input: PostQueueConfirmedValuesInput,
): PostQueueReconcileDecision {
  const hookHasNewRevision = input.hookRevision !== input.lastSyncedRevision;
  const hookRevisionIsStale =
    input.hookRevision !== null &&
    Boolean(input.stalePreWriteRevisions?.has(input.hookRevision));
  const nextSyncedRevisionWhenNotAdoptingHook =
    input.hookRevision === input.lastSyncedRevision ||
    input.hookRevision === input.lastOutcome?.revisionBefore ||
    hookRevisionIsStale
      ? input.hookRevision
      : input.lastSyncedRevision;
  const lastSucceeded =
    input.lastOutcome !== null &&
    input.lastOutcome.ok &&
    !input.lastOutcome.preparedInvalid;

  if (lastSucceeded && input.lastOutcome !== null) {
    const rpcSnapshot = input.lastOutcome.postWriteConfirmedSnapshot ?? null;
    const confirmedPostWriteValues =
      rpcSnapshot !== null
        ? rpcSnapshot.values
        : input.storeReady
          ? input.storeValues
          : null;
    const confirmedPostWriteRevision =
      rpcSnapshot !== null
        ? rpcSnapshot.revision
        : input.storeReady
          ? input.storeRevision
          : null;

    const hasAuthoritativePostWriteSnapshot =
      rpcSnapshot !== null ||
      (input.lastOutcome.postWriteStoreConfirmed &&
        confirmedPostWriteValues !== null &&
        confirmedPostWriteRevision !== null &&
        confirmedPostWriteRevision !== input.lastOutcome.revisionBefore);

    if (
      hasAuthoritativePostWriteSnapshot &&
      confirmedPostWriteValues !== null &&
      confirmedPostWriteRevision !== null
    ) {
      if (input.hookRevision === confirmedPostWriteRevision) {
        return {
          shouldReconcile: true,
          confirmedValues: input.hookValues,
          adoptedHostValues: true,
          nextSyncedRevision: input.hookRevision,
          stalePreWriteRevision: null,
          confirmedStoreRevision: null,
        };
      }

      return {
        shouldReconcile: true,
        confirmedValues: confirmedPostWriteValues,
        adoptedHostValues: false,
        nextSyncedRevision: nextSyncedRevisionWhenNotAdoptingHook,
        stalePreWriteRevision:
          input.lastOutcome.revisionBefore !== confirmedPostWriteRevision
            ? input.lastOutcome.revisionBefore
            : null,
        confirmedStoreRevision: confirmedPostWriteRevision,
      };
    }

    if (
      hookHasNewRevision &&
      !hookRevisionIsStale &&
      input.hookRevision !== input.lastOutcome.revisionBefore
    ) {
      return {
        shouldReconcile: true,
        confirmedValues: input.hookValues,
        adoptedHostValues: true,
        nextSyncedRevision: input.hookRevision,
        stalePreWriteRevision: null,
        confirmedStoreRevision: null,
      };
    }

    if (input.lastOutcome.savedValues !== null) {
      return {
        shouldReconcile: true,
        confirmedValues: input.lastOutcome.savedValues,
        adoptedHostValues: false,
        nextSyncedRevision: nextSyncedRevisionWhenNotAdoptingHook,
        stalePreWriteRevision: null,
        confirmedStoreRevision: null,
      };
    }

    return {
      shouldReconcile: true,
      confirmedValues: input.hookValues,
      adoptedHostValues: !hookRevisionIsStale,
      nextSyncedRevision: !hookRevisionIsStale
        ? input.hookRevision
        : nextSyncedRevisionWhenNotAdoptingHook,
      stalePreWriteRevision: null,
      confirmedStoreRevision: null,
    };
  }

  if (input.hadFailure || hookHasNewRevision) {
    const useStoreValues =
      input.storeReady &&
      input.storeValues !== null &&
      input.storeRevision !== null &&
      input.storeRevision !== input.hookRevision &&
      (input.hookRevision === input.lastSyncedRevision || hookRevisionIsStale);

    return {
      shouldReconcile: true,
      confirmedValues: useStoreValues ? input.storeValues : input.hookValues,
      adoptedHostValues: !useStoreValues,
      nextSyncedRevision: useStoreValues
        ? nextSyncedRevisionWhenNotAdoptingHook
        : input.hookRevision,
      stalePreWriteRevision: null,
      confirmedStoreRevision: null,
    };
  }

  return {
    shouldReconcile: false,
    confirmedValues: null,
    adoptedHostValues: false,
    nextSyncedRevision: input.lastSyncedRevision,
    stalePreWriteRevision: null,
    confirmedStoreRevision: null,
  };
}

export async function commitIndependentSwarmUpdate(params: {
  readonly computeNextSwarm: (
    confirmedSwarm: SwarmModeSettings | undefined,
    nowMs: number,
  ) => SwarmModeSettings;
  readonly now?: () => number;
  readonly getConfirmedSwarm: () => SwarmModeSettings | undefined;
  readonly getLocalValues: () => TeamSettingsValues;
  readonly setLocalValues: (next: TeamSettingsValues) => void;
  readonly persistSwarm: (
    computeNext: (
      confirmedSwarm: SwarmModeSettings | undefined,
    ) => SwarmModeSettings,
  ) => Promise<{
    readonly ok: boolean;
    readonly savedSwarm?: SwarmModeSettings;
  }>;
  readonly onRollback?: () => void;
  readonly onError?: () => void;
}): Promise<boolean> {
  const readNow = params.now ?? Date.now;
  let savedSwarm: SwarmModeSettings | undefined;
  let ok = false;
  try {
    const result = await params.persistSwarm((confirmedSwarm) => {
      const next = normalizeSwarmModeSettings(
        params.computeNextSwarm(confirmedSwarm, readNow()),
      );
      savedSwarm = next;
      return next;
    });
    ok = result.ok;
    if (result.savedSwarm !== undefined) {
      savedSwarm = result.savedSwarm;
    }
  } catch {
    ok = false;
  }

  const currentLocal = params.getLocalValues();
  if (ok) {
    const confirmedNext =
      savedSwarm ?? params.getConfirmedSwarm();
    params.setLocalValues({
      ...currentLocal,
      ...(confirmedNext !== undefined ? { swarmMode: confirmedNext } : {}),
    });
    return true;
  }

  const confirmedHostSwarm = params.getConfirmedSwarm();
  const rolledBack: TeamSettingsValues = { ...currentLocal };
  if (confirmedHostSwarm !== undefined) {
    rolledBack.swarmMode = { ...confirmedHostSwarm };
  } else {
    delete rolledBack.swarmMode;
  }
  params.setLocalValues(rolledBack);
  params.onRollback?.();
  params.onError?.();
  return false;
}
