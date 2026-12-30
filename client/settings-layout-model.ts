import type {
  PluginTabLocation,
  PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import type {
  DesktopQaStatusOutput,
  PreviewCommanderPromptOutput,
  ProviderCatalogEntry,
  ProviderCatalogOutput,
  ResolvedMemberSummary,
  RosterSwarmProgress,
  SessionKind,
  SessionTeamStateOutput,
  SessionTitleManagementSummary,
  SetSessionTitleManagementOutput,
  SwarmRoleKind,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmTaskSummary,
  WorkspaceTeamAgent,
  WorkspaceTeamBadge,
  WorkspaceTeamStateOutput,
} from "../shared/contracts.ts";
import type { ModelHealth } from "../shared/freefall-model-health.ts";
import {
  buildMessageQueueSignature,
  formatQueueWaitMinutes,
  isQueueAttentionNeeded,
  type AgentMessageQueueSummary,
} from "../shared/message-queue.ts";
import { readLabelValue, resolveSessionIdentity } from "../shared/policy.ts";
import type {
  RosterCallSource,
  RosterSnapshot,
} from "../shared/roster-timeline.ts";
import type { SessionTitleManagementStatus } from "../shared/session-title.ts";
import {
  DEFAULT_TEAM_SETTINGS,
  getMemberMaxConcurrency,
  LABEL_KEYS,
  MAX_MEMBER_CONCURRENCY,
  METADATA_KEYS,
  teamSettingsSchema,
  type MemberModelSpec,
  type TeamMember,
  type TeamSettingsValues,
} from "../shared/settings.ts";
import type { SwarmAuthoritativeCapacity } from "../shared/swarm-capacity.ts";
import {
  computeSwarmCapacitySummary,
  DEFAULT_SWARM_DISPATCH_STYLE,
  DEFAULT_SWARM_MAX_DEPTH,
  DEFAULT_SWARM_MODE_SETTINGS,
  isCommanderSwarmPoolChild,
  isProviderIncludedInSwarm,
  isSwarmFixedExpiryInPast,
  MAX_SWARM_DATE_MS,
  MAX_SWARM_PROVIDERS,
  normalizeSwarmModeSettings,
  normalizeSwarmProviders,
  resolveEffectiveMemberConcurrency,
  resolveSwarmExpiryMode,
  resolveSwarmModeState,
  resolveSwarmTotalConcurrencyCap,
  type ResolvedSwarmModeState,
  type SwarmCapacitySummary,
  type SwarmConcurrencyMode,
  type SwarmDispatchStyle,
  type SwarmDurationHours,
  type SwarmExpiryMode,
  type SwarmMaxDepth,
  type SwarmModeSettings,
  type SwarmModeSettingsPatch,
  type SwarmModeSummary,
  type SwarmProviderPolicy,
} from "../shared/swarm-mode.ts";
import type {
  SwarmBottleneckReason,
  SwarmWatchdogSummary,
  SwarmWatchdogWarning,
} from "../shared/swarm-watchdog.ts";

export type ResponsiveWidthTier = "wide" | "medium" | "narrow";
export type SettingsTabId = "orchestration" | "swarm" | "desktop-qa" | "general";
export type DesktopQaTabIndicator = "off" | "ok" | "warning" | "error";
export type SwarmTabIndicator = "off" | "active" | "expired";
export type SessionModeSegment = "auto" | "on" | "off";

export const SETTINGS_TAB_ORDER = [
  "orchestration",
  "swarm",
  "desktop-qa",
  "general",
] as const satisfies readonly SettingsTabId[];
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

export interface SwarmSettingsLayoutConfig {
  readonly widthTier: ResponsiveWidthTier;
  readonly controlColumns: 1 | 2;
  readonly tabBarWrap: boolean;
  readonly tabBarCompact: boolean;
  readonly overviewColumns: 1 | 3;
}

export function deriveSwarmSettingsLayout(
  width: number | null | undefined,
  fallbackCompact = false,
): SwarmSettingsLayoutConfig {
  const widthTier = classifyResponsiveWidth(width, fallbackCompact);
  return {
    widthTier,
    controlColumns: widthTier === "wide" ? 2 : 1,
    tabBarWrap: widthTier !== "wide",
    tabBarCompact: widthTier === "narrow",
    overviewColumns: widthTier === "wide" ? 3 : 1,
  };
}

export function classifySwarmTabIndicator(
  banner: Pick<SwarmBannerView, "active" | "expired"> | null | undefined,
): SwarmTabIndicator {
  if (!banner) return "off";
  if (banner.active) return "active";
  if (banner.expired) return "expired";
  return "off";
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

interface PanelAgentKeySource {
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
}

export function buildPanelAgentGroupKey(agent: PanelAgentKeySource): string {
  return joinPanelAgentKey(agent, {
    status: agent.status,
    modeId: agent.currentModeId ?? agent.modeId ?? "",
    title: agent.title ?? "",
  });
}

/**
 * Changes only when the host has to look at the team again: a session came, went or moved,
 * changed its role or its model. The panel can show any other change by itself.
 */
export function buildPanelAgentStructureKey(agent: PanelAgentKeySource): string {
  const { status } = agent;
  return joinPanelAgentKey(agent, {
    // A closed session can leave the team, and a new one is only complete once it runs.
    status: status === "closed" || status === "initializing" ? status : "",
    modeId: "",
    // The settings for a commander's title depend on that title.
    title: resolveSessionIdentity(agent).isCommander ? (agent.title ?? "") : "",
  });
}

function joinPanelAgentKey(
  agent: PanelAgentKeySource,
  shown: {
    readonly status: string;
    readonly modeId: string;
    readonly title: string;
  },
): string {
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
    shown.status,
    agent.workspaceId,
    agent.provider ?? "",
    agent.model ?? "",
    shown.modeId,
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
    shown.title,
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
  const canReloadNow = showPendingReload && (liveStatus === "idle" || liveStatus === "closed");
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
  readonly onState: (next: TState | null, scopeKey?: string | null) => void;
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
      callbacks.onState(next, expectedScopeKey);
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
        callbacks.onState(null, null);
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

/** How long a change that only the host knows about can stay unseen. */
export const PANEL_WHOLE_READ_DELAY_MS = 120_000;

/** What is left to ask the host for while the team itself stays the same. */
export type PanelStatePart = "board" | "queues";

export interface PanelStateReaderOptions<TState> {
  /** Whether the panel can work out by itself everything but the parts. */
  readonly canReadParts: () => boolean;
  /** Returns null when it takes the whole state to tell what changed. */
  readonly readParts: (
    parts: ReadonlySet<PanelStatePart>,
  ) => Promise<TState | null>;
  readonly onWholeReadDue: () => void;
}

export interface PanelStateReader<TState> {
  /** Adds to what the next `read` asks for. */
  require(needed: "whole" | readonly PanelStatePart[]): void;
  /** Reads what is due. `createScopedPanelLoader` runs one read at a time. */
  read(readWhole: () => Promise<TState>): Promise<TState>;
  dispose(): void;
}

/**
 * Keeps the panel current with as little as possible. The app knows its sessions, so mostly
 * only the board and the waiting messages are left to ask for. The whole workspace state,
 * for which the host goes through every session and catalog, is for all the rest.
 */
export function createPanelStateReader<TState>({
  canReadParts,
  readParts,
  onWholeReadDue,
}: PanelStateReaderOptions<TState>): PanelStateReader<TState> {
  const dueParts = new Set<PanelStatePart>();
  let isWholeDue = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposeCount = 0;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  return {
    require(needed) {
      if (needed === "whole") {
        isWholeDue = true;
        return;
      }
      for (const part of needed) dueParts.add(part);
    },
    async read(readWhole) {
      const parts = new Set(dueParts);
      dueParts.clear();
      const startedAt = disposeCount;
      if (!isWholeDue && canReadParts()) {
        const state = await readParts(parts);
        if (state) {
          // Some changes reach nobody, such as a new session option or model catalog.
          if (startedAt === disposeCount) {
            timer ??= setTimeout(() => {
              timer = null;
              onWholeReadDue();
            }, PANEL_WHOLE_READ_DELAY_MS);
          }
          return state;
        }
      }
      // Cleared first, so that a request during this read leads to another one.
      isWholeDue = false;
      try {
        const state = await readWhole();
        clearTimer();
        return state;
      } catch (error) {
        isWholeDue = true;
        throw error;
      }
    },
    dispose() {
      disposeCount += 1;
      clearTimer();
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
  readonly expiryMode: SwarmExpiryMode;
  readonly fixedExpiresAt: number | null;
  readonly remainingMs: number | null;
  readonly expiresAt: number | null;
  readonly providers: readonly string[];
  readonly providerPolicy: SwarmProviderPolicy;
  readonly maxDepth: SwarmMaxDepth;
  readonly dispatchStyle: SwarmDispatchStyle;
  readonly concurrencyMode: SwarmConcurrencyMode;
  readonly multiplier: number;
  readonly targetConcurrency: number;
  readonly durationHours: SwarmDurationHours;
  readonly autoDispatch: boolean;
  readonly peerWake: boolean;
  readonly enforceSwarmDispatch: boolean;
  readonly autoDispatchActive: boolean;
  readonly peerWakeActive: boolean;
  readonly enforceSwarmDispatchActive: boolean;
}

export interface SwarmProviderOption {
  readonly id: string;
  readonly label: string;
  readonly ready: boolean;
  readonly modelCount: number;
  readonly configuredOnly?: boolean;
}

export function buildSwarmProviderOptions(params: {
  readonly catalogProviders?: readonly ProviderCatalogEntry[];
  readonly configuredProviders?: readonly string[];
  readonly memberProviders?: readonly (string | null | undefined)[];
}): SwarmProviderOption[] {
  const optionsById = new Map<string, SwarmProviderOption>();

  for (const entry of params.catalogProviders ?? []) {
    const id = normalizeSwarmProviders([entry.provider])[0];
    if (!id) continue;
    const ready = entry.enabled && entry.status === "ready";
    const modelCount = (entry.models ?? []).filter(
      (model) => model.isSelectable !== false,
    ).length;
    const existing = optionsById.get(id);
    if (!existing || (!existing.ready && ready)) {
      optionsById.set(id, {
        id,
        label: entry.label.trim() || id,
        ready,
        modelCount,
      });
    }
  }

  for (const id of normalizeSwarmProviders(params.memberProviders ?? [])) {
    if (!optionsById.has(id)) {
      optionsById.set(id, {
        id,
        label: id,
        ready: false,
        modelCount: 0,
      });
    }
  }

  for (const id of normalizeSwarmProviders(params.configuredProviders ?? [])) {
    if (!optionsById.has(id)) {
      optionsById.set(id, {
        id,
        label: id,
        ready: false,
        modelCount: 0,
        configuredOnly: true,
      });
    }
  }

  return [...optionsById.values()];
}

export interface PartitionedSwarmProviderOptions {
  readonly visible: readonly SwarmProviderOption[];
  readonly online: readonly SwarmProviderOption[];
  readonly selectedOffline: readonly SwarmProviderOption[];
  readonly collapsedOffline: readonly SwarmProviderOption[];
  readonly hiddenOfflineCount: number;
}

export function partitionSwarmProviderOptions(
  options: readonly SwarmProviderOption[],
  selectedProviders: readonly string[] = [],
): PartitionedSwarmProviderOptions {
  const selectedSet = new Set(normalizeSwarmProviders(selectedProviders));
  const online: SwarmProviderOption[] = [];
  const selectedOffline: SwarmProviderOption[] = [];
  const collapsedOffline: SwarmProviderOption[] = [];

  for (const option of options) {
    if (option.ready) {
      online.push(option);
    } else if (selectedSet.has(option.id.trim().toLowerCase())) {
      selectedOffline.push(option);
    } else {
      collapsedOffline.push(option);
    }
  }

  return {
    visible: [...online, ...selectedOffline],
    online,
    selectedOffline,
    collapsedOffline,
    hiddenOfflineCount: collapsedOffline.length,
  };
}

export type SwarmOverrideResolutionStatus =
  | "not-applicable"
  | "applied"
  | "partial"
  | "unverified";

export function deriveSwarmOverrideResolutionStatus(params: {
  readonly swarm: Pick<
    ResolvedSwarmModeState,
    "active" | "providers" | "providerPolicy"
  >;
  readonly members?:
    | readonly {
        readonly provider?: string | null;
        readonly swarmProviderVerified?: boolean;
        readonly catalogVerifiedProvider?: string | null;
        readonly swarmProviderOverridden?: boolean;
      }[]
    | null;
  readonly panelCatalogFresh?: boolean | null;
}): SwarmOverrideResolutionStatus {
  const normalizedProviders = normalizeSwarmProviders(params.swarm.providers);
  if (
    !params.swarm.active ||
    normalizedProviders.length === 0 ||
    params.swarm.providerPolicy !== "override"
  ) {
    return "not-applicable";
  }
  if (params.panelCatalogFresh === false) {
    return "unverified";
  }
  const members = params.members;
  if (!members || members.length === 0) {
    return "unverified";
  }
  const swarmScope = {
    active: params.swarm.active,
    providers: normalizedProviders,
  };
  let matchedCount = 0;
  for (const member of members) {
    const verifiedProvider =
      "catalogVerifiedProvider" in member
        ? (member.catalogVerifiedProvider ?? null)
        : member.swarmProviderVerified === true
          ? (member.provider ?? null)
          : null;
    if (isProviderIncludedInSwarm(verifiedProvider, swarmScope)) {
      matchedCount += 1;
    }
  }
  if (matchedCount === 0) {
    return "unverified";
  }
  if (matchedCount === members.length) {
    return "applied";
  }
  return "partial";
}

export function toggleSwarmProviderSelection(
  currentProviders: readonly string[],
  targetProvider: string | null,
): string[] {
  if (targetProvider === null) return [];
  const current = normalizeSwarmProviders(currentProviders);
  const target = normalizeSwarmProviders([targetProvider])[0];
  if (!target) return current;
  return applySwarmProviderMutation(current, {
    kind: "set_provider",
    provider: target,
    selected: !current.includes(target),
  });
}

export function formatSwarmProviderScope(params: {
  readonly providers: readonly string[];
  readonly providerPolicy: SwarmProviderPolicy;
  readonly providerLabels?: ReadonlyMap<string, string>;
  readonly locale: string;
  readonly overrideResolution?: SwarmOverrideResolutionStatus;
}): string | null {
  const normalized = normalizeSwarmProviders(params.providers);
  if (normalized.length === 0) return null;
  const isZh = params.locale.trim().toLowerCase().startsWith("zh");
  const displayNames = normalized.map(
    (id) => params.providerLabels?.get(id)?.trim() || id,
  );
  const joined = isZh ? displayNames.join("、") : displayNames.join(", ");
  if (params.providerPolicy === "override") {
    if (params.overrideResolution === "applied") {
      return isZh ? `全员 ${joined}` : `Switch all → ${joined}`;
    }
    if (params.overrideResolution === "partial") {
      return isZh ? `部分切至 ${joined}` : `Partial → ${joined}`;
    }
    if (params.overrideResolution === "unverified") {
      return isZh
        ? `目标 ${joined} 不可用（保持原模型）`
        : `${joined} unavailable (base models)`;
    }
    return isZh ? `开启后切至 ${joined}` : `On enable → ${joined}`;
  }
  return isZh ? `仅 ${joined}` : `${joined} only`;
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

function padTwoDigits(value: number): string {
  return String(Math.trunc(value)).padStart(2, "0");
}

export function formatSwarmLocalDateTimeInput(timestampMs: number): string {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) {
    return "";
  }
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) {
    return "";
  }
  const yyyy = String(d.getFullYear()).padStart(4, "0");
  const mm = padTwoDigits(d.getMonth() + 1);
  const dd = padTwoDigits(d.getDate());
  const hh = padTwoDigits(d.getHours());
  const min = padTwoDigits(d.getMinutes());
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export function formatSwarmLocalDeadlineShort(
  timestampMs: number | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (
    timestampMs === null ||
    timestampMs === undefined ||
    typeof timestampMs !== "number" ||
    !Number.isFinite(timestampMs)
  ) {
    return null;
  }
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) {
    return null;
  }
  const mm = padTwoDigits(d.getMonth() + 1);
  const dd = padTwoDigits(d.getDate());
  const hh = padTwoDigits(d.getHours());
  const min = padTwoDigits(d.getMinutes());
  const nowDate = new Date(nowMs);
  if (
    !Number.isNaN(nowDate.getTime()) &&
    d.getFullYear() !== nowDate.getFullYear()
  ) {
    const yyyy = String(d.getFullYear()).padStart(4, "0");
    return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
  }
  return `${mm}-${dd} ${hh}:${min}`;
}

export type SwarmFixedExpiryValidationError =
  | "empty"
  | "invalid_format"
  | "invalid_date"
  | "in_past";

export type SwarmLocalDateTimeParseResult =
  | {
      readonly ok: true;
      readonly timestampMs: number;
      readonly normalizedInput: string;
    }
  | {
      readonly ok: false;
      readonly error: SwarmFixedExpiryValidationError;
    };

const SWARM_LOCAL_DATETIME_RE =
  /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+)(\d{1,2}):(\d{1,2})$/;
const SWARM_LOCAL_TIME_ONLY_RE = /^(\d{1,2}):(\d{1,2})$/;

const DST_OFFSET_PROBE_HOURS = [-6, -2, -1, 0, 1, 2, 6] as const;
const MAX_SHORTHAND_DAY_SEARCH = 7;

/**
 * Returns every real Unix timestamp (sorted ascending) where the host local
 * timezone wall-clock matches `(year, monthIndex, day, hour, minute, 0, 0)`.
 *
 * - Normal day: 1 instant.
 * - Fall-back DST ambiguous hour (e.g. America/New_York 2026-11-01 01:30): 2 instants.
 * - Spring-forward DST non-existent hour (e.g. America/New_York 2026-03-08 02:30)
 *   or invalid calendar date (e.g. Feb 30): 0 instants.
 */
function findMatchingLocalWallClockInstants(
  year: number,
  monthIndex: number,
  day: number,
  hour: number,
  minute: number,
): number[] {
  const approxUtcMs = Date.UTC(year, monthIndex, day, hour, minute, 0, 0);
  if (!Number.isFinite(approxUtcMs)) {
    return [];
  }
  const approxDate = new Date(approxUtcMs);
  if (
    approxDate.getUTCFullYear() !== year ||
    approxDate.getUTCMonth() !== monthIndex ||
    approxDate.getUTCDate() !== day ||
    approxDate.getUTCHours() !== hour ||
    approxDate.getUTCMinutes() !== minute
  ) {
    return [];
  }

  const baseLocalMs = new Date(year, monthIndex, day, hour, minute, 0, 0).getTime();
  const anchorMs = Number.isFinite(baseLocalMs) ? baseLocalMs : approxUtcMs;
  const observedOffsets = new Set<number>();
  for (const deltaHours of DST_OFFSET_PROBE_HOURS) {
    const probe = new Date(anchorMs + deltaHours * 3_600_000);
    if (!Number.isNaN(probe.getTime())) {
      observedOffsets.add(probe.getTimezoneOffset());
    }
  }

  const matches: number[] = [];
  for (const offsetMin of observedOffsets) {
    const candidateMs = approxUtcMs + offsetMin * 60_000;
    if (!Number.isFinite(candidateMs) || candidateMs <= 0) {
      continue;
    }
    const localDate = new Date(candidateMs);
    if (
      localDate.getFullYear() === year &&
      localDate.getMonth() === monthIndex &&
      localDate.getDate() === day &&
      localDate.getHours() === hour &&
      localDate.getMinutes() === minute &&
      localDate.getSeconds() === 0 &&
      localDate.getMilliseconds() === 0
    ) {
      if (!matches.includes(candidateMs)) {
        matches.push(candidateMs);
      }
    }
  }
  matches.sort((a, b) => a - b);
  return matches;
}

export function parseSwarmLocalDateTimeInput(
  raw: string,
  nowMs = Date.now(),
): SwarmLocalDateTimeParseResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "empty" };
  }

  const timeOnlyMatch = SWARM_LOCAL_TIME_ONLY_RE.exec(trimmed);
  if (timeOnlyMatch) {
    const hour = Number.parseInt(timeOnlyMatch[1]!, 10);
    const minute = Number.parseInt(timeOnlyMatch[2]!, 10);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return { ok: false, error: "invalid_date" };
    }
    const nowDate = new Date(nowMs);
    if (Number.isNaN(nowDate.getTime())) {
      return { ok: false, error: "invalid_date" };
    }
    const baseYear = nowDate.getFullYear();
    const baseMonth = nowDate.getMonth();
    const baseDay = nowDate.getDate();

    let resolvedMs: number | null = null;
    for (let dayOffset = 0; dayOffset <= MAX_SHORTHAND_DAY_SEARCH; dayOffset += 1) {
      // Step via local noon so midnight DST shifts never skip or duplicate a day.
      const dayProbe = new Date(baseYear, baseMonth, baseDay + dayOffset, 12, 0, 0, 0);
      const instants = findMatchingLocalWallClockInstants(
        dayProbe.getFullYear(),
        dayProbe.getMonth(),
        dayProbe.getDate(),
        hour,
        minute,
      );
      const firstFuture = instants.find((ms) => !isSwarmFixedExpiryInPast(ms, nowMs));
      if (firstFuture !== undefined) {
        resolvedMs = firstFuture;
        break;
      }
    }

    if (
      resolvedMs === null ||
      !Number.isFinite(resolvedMs) ||
      resolvedMs <= 0 ||
      resolvedMs > MAX_SWARM_DATE_MS
    ) {
      return { ok: false, error: "invalid_date" };
    }
    return {
      ok: true,
      timestampMs: resolvedMs,
      normalizedInput: formatSwarmLocalDateTimeInput(resolvedMs),
    };
  }

  const match = SWARM_LOCAL_DATETIME_RE.exec(trimmed);
  if (!match) {
    return { ok: false, error: "invalid_format" };
  }
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const hour = Number.parseInt(match[4]!, 10);
  const minute = Number.parseInt(match[5]!, 10);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return { ok: false, error: "invalid_date" };
  }

  const matchingInstants = findMatchingLocalWallClockInstants(
    year,
    month - 1,
    day,
    hour,
    minute,
  );
  if (matchingInstants.length === 0) {
    return { ok: false, error: "invalid_date" };
  }

  // On ambiguous fall-back DST hours, choose the earliest real occurrence
  // strictly after `nowMs` so re-applying a backfilled `YYYY-MM-DD HH:mm`
  // round-trips to the exact same future instant.
  const futureInstant = matchingInstants.find(
    (ms) => !isSwarmFixedExpiryInPast(ms, nowMs),
  );
  if (futureInstant === undefined) {
    return { ok: false, error: "in_past" };
  }
  if (!Number.isFinite(futureInstant) || futureInstant > MAX_SWARM_DATE_MS) {
    return { ok: false, error: "invalid_date" };
  }

  return {
    ok: true,
    timestampMs: futureInstant,
    normalizedInput: formatSwarmLocalDateTimeInput(futureInstant),
  };
}

export const parseFixedExpiryInput = parseSwarmLocalDateTimeInput;

/**
 * Computes the single-shot delay until the next relative preset boundary
 * (today 23:59:00 when still before it, otherwise local midnight 00:00:00,
 * or an earlier active draft deadline when provided), so open fixed-expiry
 * preset pills and auto-drafts refresh without periodic polling.
 */
export function planSwarmFixedExpiryPresetsRefreshDelayMs(
  nowMs = Date.now(),
  maxTimeoutMs = MAX_SAFE_TIMEOUT_MS,
  extraBoundaryMs?: number | null,
): number | null {
  const now = new Date(nowMs);
  if (Number.isNaN(now.getTime())) {
    return null;
  }
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  const tonightMs = new Date(year, month, day, 23, 59, 0, 0).getTime();
  const nextMidnightMs = new Date(year, month, day + 1, 0, 0, 0, 0).getTime();
  let boundaryMs = nowMs < tonightMs ? tonightMs : nextMidnightMs;
  if (
    typeof extraBoundaryMs === "number" &&
    Number.isFinite(extraBoundaryMs) &&
    extraBoundaryMs > nowMs &&
    extraBoundaryMs < boundaryMs
  ) {
    boundaryMs = extraBoundaryMs;
  }
  const remainingMs = boundaryMs - nowMs;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return 1_000;
  }
  const cap =
    Number.isFinite(maxTimeoutMs) && maxTimeoutMs > 0
      ? Math.trunc(maxTimeoutMs)
      : MAX_SAFE_TIMEOUT_MS;
  return Math.min(Math.max(1_000, remainingMs + 50), cap);
}

export type SwarmFixedExpiryDraftSource = "saved" | "auto" | "user";

export interface SwarmFixedExpiryDraftState {
  readonly input: string;
  readonly source: SwarmFixedExpiryDraftSource;
  /** Exact saved timestamp (including non-zero seconds) preserved while `source === "saved"`. */
  readonly preservedSavedTimestampMs: number | null;
  /** Target timestamp of an auto-generated default draft while `source === "auto"`. */
  readonly autoDraftTimestampMs: number | null;
}

/**
 * Builds the initial fixed-expiry editor draft, clearly separating a valid saved
 * deadline (`source: "saved"`) from a generated future auto-draft (`source: "auto"`).
 */
export function createInitialSwarmFixedExpiryDraft(
  fixedExpiresAt: number | null,
  nowMs = Date.now(),
): SwarmFixedExpiryDraftState {
  if (
    fixedExpiresAt !== null &&
    Number.isFinite(fixedExpiresAt) &&
    !isSwarmFixedExpiryInPast(fixedExpiresAt, nowMs)
  ) {
    const formatted = formatSwarmLocalDateTimeInput(fixedExpiresAt);
    if (formatted) {
      return {
        input: formatted,
        source: "saved",
        preservedSavedTimestampMs: fixedExpiresAt,
        autoDraftTimestampMs: null,
      };
    }
  }
  const presets = computeSwarmFixedExpiryPresets(nowMs);
  const firstAvailable = presets.find((item) => !item.disabled) ?? presets[1];
  return {
    input: firstAvailable?.formattedInput ?? "",
    source: "auto",
    preservedSavedTimestampMs: null,
    autoDraftTimestampMs: firstAvailable?.timestampMs ?? null,
  };
}

/**
 * Refreshes the fixed-expiry draft across preset/midnight/deadline boundaries:
 * - Never overwrites a user-edited draft (`source === "user"`).
 * - Preserves a still-future saved deadline (`source === "saved"`).
 * - Replaces an expired saved deadline or an auto-draft (`source === "auto"`)
 *   with the freshest future default preset.
 */
export function refreshSwarmFixedExpiryDraftOnBoundary(
  current: SwarmFixedExpiryDraftState,
  fixedExpiresAt: number | null,
  nowMs = Date.now(),
): SwarmFixedExpiryDraftState {
  if (current.source === "user") {
    return current;
  }
  if (
    current.source === "saved" &&
    fixedExpiresAt !== null &&
    Number.isFinite(fixedExpiresAt) &&
    !isSwarmFixedExpiryInPast(fixedExpiresAt, nowMs) &&
    current.preservedSavedTimestampMs === fixedExpiresAt
  ) {
    return current;
  }
  return createInitialSwarmFixedExpiryDraft(fixedExpiresAt, nowMs);
}

/**
 * Resolves the timestamp to commit when clicking Apply in the fixed-expiry editor:
 * - When the user has NOT edited a persisted deadline (`source === "saved"`),
 *   preserves the exact original timestamp (including legacy non-zero seconds)
 *   as long as it is still in the future.
 * - Otherwise parses and strictly validates the text input (rejecting seconds).
 */
export function resolveSwarmFixedExpiryApply(params: {
  readonly draft: SwarmFixedExpiryDraftState;
  readonly nowMs?: number;
}): SwarmLocalDateTimeParseResult {
  const nowMs = params.nowMs ?? Date.now();
  const { draft } = params;
  if (
    draft.source === "saved" &&
    draft.preservedSavedTimestampMs !== null &&
    Number.isFinite(draft.preservedSavedTimestampMs)
  ) {
    const formattedSaved = formatSwarmLocalDateTimeInput(
      draft.preservedSavedTimestampMs,
    );
    if (formattedSaved && formattedSaved === draft.input.trim()) {
      if (isSwarmFixedExpiryInPast(draft.preservedSavedTimestampMs, nowMs)) {
        return { ok: false, error: "in_past" };
      }
      if (draft.preservedSavedTimestampMs > MAX_SWARM_DATE_MS) {
        return { ok: false, error: "invalid_date" };
      }
      return {
        ok: true,
        timestampMs: draft.preservedSavedTimestampMs,
        normalizedInput: formattedSaved,
      };
    }
  }
  return parseSwarmLocalDateTimeInput(draft.input, nowMs);
}

export type SwarmFixedExpiryPresetId =
  | "tonight_2359"
  | "tomorrow_0900"
  | "tomorrow_2359";

export interface SwarmFixedExpiryPresetOption {
  readonly id: SwarmFixedExpiryPresetId;
  readonly timestampMs: number;
  readonly formattedInput: string;
  readonly disabled: boolean;
}

export function computeSwarmFixedExpiryPresets(
  nowMs = Date.now(),
): readonly SwarmFixedExpiryPresetOption[] {
  const now = new Date(nowMs);
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();

  const tonightMs = new Date(year, month, day, 23, 59, 0, 0).getTime();
  const tomorrowMorningMs = new Date(year, month, day + 1, 9, 0, 0, 0).getTime();
  const tomorrowNightMs = new Date(year, month, day + 1, 23, 59, 0, 0).getTime();

  return [
    {
      id: "tonight_2359",
      timestampMs: tonightMs,
      formattedInput: formatSwarmLocalDateTimeInput(tonightMs),
      disabled: !Number.isFinite(tonightMs) || tonightMs <= nowMs,
    },
    {
      id: "tomorrow_0900",
      timestampMs: tomorrowMorningMs,
      formattedInput: formatSwarmLocalDateTimeInput(tomorrowMorningMs),
      disabled: !Number.isFinite(tomorrowMorningMs) || tomorrowMorningMs <= nowMs,
    },
    {
      id: "tomorrow_2359",
      timestampMs: tomorrowNightMs,
      formattedInput: formatSwarmLocalDateTimeInput(tomorrowNightMs),
      disabled: !Number.isFinite(tomorrowNightMs) || tomorrowNightMs <= nowMs,
    },
  ];
}

export function buildSwarmFixedExpiryPatch(
  timestampMs: number,
): SwarmModeSettingsPatch {
  // Intentionally omits `enabled` so adjusting the deadline while active preserves
  // original `activatedAt` and `generation`, and editing while expired never revives it.
  return { fixedExpiresAt: Math.trunc(timestampMs) };
}

function isSwarmModeSummary(
  swarm: SwarmModeSettings | SwarmModeSummary,
): swarm is SwarmModeSummary {
  return "active" in swarm && "expired" in swarm && "remainingMs" in swarm;
}

function normalizeSwarmDispatchStyleOption(
  value: SwarmDispatchStyle | undefined,
): SwarmDispatchStyle | undefined {
  return value === "balanced" || value === "aggressive" ? value : undefined;
}

export function resolveSwarmDispatchStyleLabelKey(
  dispatchStyle: SwarmDispatchStyle,
):
  | "settings.swarm.dispatchStyleAggressive"
  | "settings.swarm.dispatchStyleBalanced" {
  return dispatchStyle === "aggressive"
    ? "settings.swarm.dispatchStyleAggressive"
    : "settings.swarm.dispatchStyleBalanced";
}

export function resolveSwarmDispatchStyleHintKey(
  dispatchStyle: SwarmDispatchStyle,
):
  | "settings.swarm.dispatchStyleAggressiveHint"
  | "settings.swarm.dispatchStyleBalancedHint" {
  return dispatchStyle === "aggressive"
    ? "settings.swarm.dispatchStyleAggressiveHint"
    : "settings.swarm.dispatchStyleBalancedHint";
}

export function formatSwarmStrategyWithDispatchStyle(
  strategyLabel: string,
  dispatchStyleLabel: string,
): string {
  return `${strategyLabel} · ${dispatchStyleLabel}`;
}

export interface DeriveSwarmBannerViewOptions {
  readonly enforceSwarmDispatch?: boolean;
  readonly dispatchStyle?: SwarmDispatchStyle;
}

export function deriveSwarmBannerView(
  swarm: SwarmModeSettings | SwarmModeSummary | null | undefined,
  nowMs = Date.now(),
  options?: DeriveSwarmBannerViewOptions,
): SwarmBannerView {
  if (!swarm) {
    const resolved = resolveSwarmModeState(undefined, nowMs);
    const expiryMode = resolveSwarmExpiryMode(resolved);
    const enforceSwarmDispatch =
      options?.enforceSwarmDispatch !== undefined
        ? options.enforceSwarmDispatch
        : resolved.configured.enforceSwarmDispatch !== false;
    const dispatchStyle =
      normalizeSwarmDispatchStyleOption(options?.dispatchStyle) ??
      resolved.dispatchStyle;
    return {
      active: resolved.active,
      expired: resolved.expired,
      enabled: resolved.enabled,
      manual: expiryMode === "manual",
      expiryMode,
      fixedExpiresAt: resolved.fixedExpiresAt ?? null,
      remainingMs: resolved.remainingMs,
      expiresAt: resolved.expiresAt,
      providers: [...resolved.providers],
      providerPolicy: resolved.providerPolicy,
      maxDepth: resolved.maxDepth,
      dispatchStyle,
      concurrencyMode: resolved.concurrencyMode,
      multiplier: resolved.multiplier,
      targetConcurrency: resolved.targetConcurrency,
      durationHours: resolved.durationHours,
      autoDispatch: resolved.configured.autoDispatch !== false,
      peerWake: resolved.configured.peerWake !== false,
      enforceSwarmDispatch,
      autoDispatchActive:
        resolved.active && resolved.configured.autoDispatch !== false,
      peerWakeActive:
        resolved.active && resolved.configured.peerWake !== false,
      enforceSwarmDispatchActive: resolved.active && enforceSwarmDispatch,
    };
  }

  const fromSummary = isSwarmModeSummary(swarm);

  if (
    fromSummary &&
    swarm.expiresAt === null &&
    swarm.fixedExpiresAt == null &&
    !(swarm.enabled && swarm.activatedAt !== null && swarm.durationHours !== null)
  ) {
    const autoDispatch = swarm.autoDispatch !== false;
    const peerWake = swarm.peerWake !== false;
    const enforceSwarmDispatch = options?.enforceSwarmDispatch ?? true;
    const dispatchStyle =
      normalizeSwarmDispatchStyleOption(options?.dispatchStyle) ??
      DEFAULT_SWARM_DISPATCH_STYLE;
    const autoDispatchActive = swarm.active && autoDispatch;
    const peerWakeActive = swarm.active && peerWake;
    const enforceSwarmDispatchActive = swarm.active && enforceSwarmDispatch;
    const expiryMode = resolveSwarmExpiryMode({
      durationHours: swarm.durationHours,
      fixedExpiresAt: swarm.fixedExpiresAt ?? null,
    });
    return {
      active: swarm.active,
      expired: swarm.expired,
      enabled: swarm.enabled,
      manual:
        expiryMode === "manual" ||
        (swarm.active && swarm.expiresAt === null),
      expiryMode,
      fixedExpiresAt: null,
      remainingMs: swarm.active ? swarm.remainingMs : null,
      expiresAt: null,
      providers: normalizeSwarmProviders(swarm.providers),
      providerPolicy:
        swarm.providerPolicy === "override" ? "override" : "filter",
      maxDepth: swarm.maxDepth === 1 ? 1 : DEFAULT_SWARM_MAX_DEPTH,
      dispatchStyle,
      concurrencyMode: swarm.concurrencyMode,
      multiplier: swarm.multiplier,
      targetConcurrency: swarm.targetConcurrency,
      durationHours: swarm.durationHours,
      autoDispatch,
      peerWake,
      enforceSwarmDispatch,
      autoDispatchActive,
      peerWakeActive,
      enforceSwarmDispatchActive,
    };
  }

  const resolved = resolveSwarmModeState(swarm, nowMs);
  const expiryMode = resolveSwarmExpiryMode(resolved);
  const autoDispatch = resolved.configured.autoDispatch !== false;
  const peerWake = resolved.configured.peerWake !== false;
  const enforceSwarmDispatch = fromSummary
    ? (options?.enforceSwarmDispatch ?? true)
    : resolved.configured.enforceSwarmDispatch !== false;
  const dispatchStyle = fromSummary
    ? (normalizeSwarmDispatchStyleOption(options?.dispatchStyle) ??
      DEFAULT_SWARM_DISPATCH_STYLE)
    : resolved.dispatchStyle;
  return {
    active: resolved.active,
    expired: resolved.expired,
    enabled: resolved.enabled,
    manual:
      expiryMode === "manual" ||
      (resolved.active && resolved.expiresAt === null),
    expiryMode,
    fixedExpiresAt: resolved.fixedExpiresAt ?? null,
    remainingMs: resolved.remainingMs,
    expiresAt: resolved.expiresAt,
    providers: [...resolved.providers],
    providerPolicy: resolved.providerPolicy,
    maxDepth: resolved.maxDepth,
    dispatchStyle,
    concurrencyMode: resolved.concurrencyMode,
    multiplier: resolved.multiplier,
    targetConcurrency: resolved.targetConcurrency,
    durationHours: resolved.durationHours,
    autoDispatch,
    peerWake,
    enforceSwarmDispatch,
    autoDispatchActive: resolved.active && autoDispatch,
    peerWakeActive: resolved.active && peerWake,
    enforceSwarmDispatchActive: resolved.active && enforceSwarmDispatch,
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

export const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;

/**
 * Schedules a single-shot wakeup directly at `expiresAt` (chunked only when
 * the remaining delay exceeds JavaScript's 32-bit signed `setTimeout` limit),
 * eliminating periodic countdown wakeups for components that only need to
 * react when a Swarm window actually expires (e.g. `ComposerSwarmPill`).
 */
export function planSwarmExpiryWakeup(params: {
  readonly active: boolean;
  readonly expiresAt: number | null;
  readonly nowMs?: number;
  readonly maxTimeoutMs?: number;
}): SwarmCountdownSchedulePlan {
  const nowMs = params.nowMs ?? Date.now();
  if (
    !params.active ||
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
  const cap =
    params.maxTimeoutMs !== undefined &&
    Number.isFinite(params.maxTimeoutMs) &&
    params.maxTimeoutMs > 0
      ? Math.trunc(params.maxTimeoutMs)
      : MAX_SAFE_TIMEOUT_MS;
  const delayMs = Math.max(1, Math.min(liveRemainingMs, cap));
  return {
    action: "schedule",
    delayMs,
    isFinalDeadlineTick: liveRemainingMs <= cap,
    nowMs,
  };
}

export interface AppStateSubscriptionLike {
  readonly remove?: () => void;
}

export interface AppStateLike {
  readonly currentState?: string;
  readonly addEventListener?: (
    type: "change",
    listener: (nextAppState: string) => void,
  ) => AppStateSubscriptionLike | void;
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
  readonly appState?: AppStateLike;
}

function isAppStateBackgrounded(state: string | undefined): boolean {
  return state === "background" || state === "inactive";
}

function createAppStateTracker(appState: AppStateLike | undefined): {
  readonly hasListenerSupport: boolean;
  readonly recordPush: (nextState: string) => void;
  readonly isBackgrounded: () => boolean;
} {
  const hasListenerSupport = typeof appState?.addEventListener === "function";
  let pushedState: string | undefined = undefined;
  let currentStateAtLastPush: string | undefined = undefined;

  return {
    hasListenerSupport,
    recordPush(nextState: string) {
      pushedState = nextState;
      currentStateAtLastPush = appState?.currentState;
    },
    isBackgrounded() {
      const liveState = appState?.currentState;
      if (!hasListenerSupport || pushedState === undefined) {
        return isAppStateBackgrounded(liveState);
      }
      if (liveState !== undefined && liveState !== currentStateAtLastPush) {
        return isAppStateBackgrounded(liveState);
      }
      return isAppStateBackgrounded(pushedState);
    },
  };
}

export function subscribeSwarmVisibilityRefresh(
  onRefresh: () => void,
  env: VisibilityRefreshTarget = globalThis as unknown as VisibilityRefreshTarget,
  options?: {
    readonly onHide?: () => void;
    readonly appState?: AppStateLike;
    readonly onAppStateChange?: (nextState: string) => void;
  },
): () => void {
  const doc = env.document;
  const win = env.window;
  const appState = options?.appState ?? env.appState;
  const appStateTracker = createAppStateTracker(appState);

  const handleVisibilityChange = () => {
    if (doc?.visibilityState === "hidden") {
      options?.onHide?.();
      return;
    }
    if (
      !appStateTracker.isBackgrounded() &&
      (!doc ||
        doc.visibilityState === undefined ||
        doc.visibilityState === "visible")
    ) {
      onRefresh();
    }
  };
  const handleFocus = () => {
    if (doc?.visibilityState === "hidden" || appStateTracker.isBackgrounded()) {
      return;
    }
    onRefresh();
  };
  const handleAppStateChange = (nextState: string) => {
    appStateTracker.recordPush(nextState);
    options?.onAppStateChange?.(nextState);
    if (isAppStateBackgrounded(nextState)) {
      options?.onHide?.();
      return;
    }
    if (nextState === "active") {
      if (doc?.visibilityState === "hidden") {
        return;
      }
      onRefresh();
    }
  };

  doc?.addEventListener?.("visibilitychange", handleVisibilityChange);
  win?.addEventListener?.("focus", handleFocus);
  const appStateSubscription = appStateTracker.hasListenerSupport
    ? appState?.addEventListener?.("change", handleAppStateChange)
    : undefined;

  return () => {
    doc?.removeEventListener?.("visibilitychange", handleVisibilityChange);
    win?.removeEventListener?.("focus", handleFocus);
    appStateSubscription?.remove?.();
  };
}

export interface SwarmExpiryWakeupControllerOptions {
  readonly active: boolean;
  readonly expiresAt: number | null;
  readonly onTick: (nowMs: number) => void;
  readonly maxTimeoutMs?: number;
  readonly now?: () => number;
  readonly setTimeoutFn?: (
    fn: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
  readonly env?: VisibilityRefreshTarget;
  readonly appState?: AppStateLike;
}

/**
 * Single-shot expiry wakeup controller for UI surfaces (such as ComposerSwarmPill)
 * that only need to refresh when the Swarm deadline arrives:
 * - Single-shot timer only (never uses periodic interval polling).
 * - Immediately cancels any pending `setTimeout` when `document.visibilityState`
 *   transitions to `"hidden"` or React Native `AppState` transitions to
 *   `"background"` / `"inactive"`.
 * - Reads live `now()` at scheduling time and upon visibility/focus/AppState
 *   resume (never relying on a stale render-time clock snapshot).
 */
export function createSwarmExpiryWakeupController(
  options: SwarmExpiryWakeupControllerOptions,
): { readonly dispose: () => void } {
  const now = options.now ?? (() => Date.now());
  const setTimeoutFn =
    options.setTimeoutFn ??
    ((fn: () => void, delayMs: number) => setTimeout(fn, delayMs));
  const clearTimeoutFn =
    options.clearTimeoutFn ??
    ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
  const env =
    options.env ?? (globalThis as unknown as VisibilityRefreshTarget);
  const appState = options.appState ?? env.appState;
  const appStateTracker = createAppStateTracker(appState);

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingTimer = () => {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  };

  const isHidden = () =>
    env.document?.visibilityState === "hidden" ||
    appStateTracker.isBackgrounded();

  const scheduleFromLiveClock = (notifyCurrentClock: boolean) => {
    if (disposed) return;
    clearPendingTimer();
    const liveNowMs = now();
    if (notifyCurrentClock) {
      options.onTick(liveNowMs);
    }
    if (disposed || isHidden()) {
      return;
    }
    const plan = planSwarmExpiryWakeup({
      active: options.active,
      expiresAt: options.expiresAt,
      nowMs: liveNowMs,
      maxTimeoutMs: options.maxTimeoutMs,
    });
    if (plan.action === "refresh_now") {
      if (!notifyCurrentClock) {
        options.onTick(plan.nowMs);
      }
      return;
    }
    if (plan.action !== "schedule" || plan.delayMs === null) {
      return;
    }
    timer = setTimeoutFn(() => {
      timer = null;
      if (disposed || isHidden()) {
        return;
      }
      const liveNowMs = now();
      options.onTick(liveNowMs);
      if (
        !disposed &&
        options.active &&
        options.expiresAt !== null &&
        liveNowMs < options.expiresAt
      ) {
        scheduleFromLiveClock(false);
      }
    }, plan.delayMs);
  };

  const unsubscribeVisibility = subscribeSwarmVisibilityRefresh(
    () => {
      scheduleFromLiveClock(true);
    },
    env,
    {
      appState,
      onAppStateChange: (nextState) => {
        appStateTracker.recordPush(nextState);
      },
      onHide: () => {
        clearPendingTimer();
      },
    },
  );

  if (!isHidden()) {
    scheduleFromLiveClock(false);
  }

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearPendingTimer();
      unsubscribeVisibility();
    },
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
  readonly reservedCount?: number;
  readonly pendingWakeupCount?: number;
  readonly availableSlots?: number;
  readonly showSlotSummary: boolean;
  readonly isAtCapacity: boolean;
}

export function deriveLiveSwarmCapacityView(params: {
  readonly liveSwarm: Pick<
    ResolvedSwarmModeState,
    "active" | "concurrencyMode" | "targetConcurrency" | "providers"
  > | null | undefined;
  readonly resolvedMembers: readonly {
    readonly catalogVerifiedProvider?: string | null;
    readonly provider?: string | null;
    readonly swarmProviderVerified?: boolean;
  }[];
  readonly authoritativeCapacity?: SwarmAuthoritativeCapacity | null;
  readonly serverSwarmCapacity?: SwarmCapacitySummary | null;
  readonly serverMembersHaveCapacity: boolean;
  readonly commanderTeamChildren: readonly {
    readonly status: string;
    readonly sessionKind?: string | null;
    readonly isCommander?: boolean;
    readonly background?: boolean;
    readonly archivedAt?: string | null;
  }[];
  readonly panelCatalogFresh?: boolean | null;
}): SwarmCapacitySummary | null {
  if (!params.liveSwarm?.active) {
    return null;
  }
  const auth = params.authoritativeCapacity;
  if (auth != null) {
    const authTotalCap =
      typeof auth.totalCap === "number" &&
      Number.isFinite(auth.totalCap) &&
      auth.totalCap > 0
        ? Math.trunc(auth.totalCap)
        : null;
    // When the authoritative board explicitly reports unknown totalCap (null, e.g. unverified
    // provider), NEVER fall back to stale liveTotalCap or stale serverSwarmCapacity - top bar
    // and capacity bar must agree that totalCap is unknown (null).
    if (authTotalCap === null) {
      return null;
    }
    const reservedCount = Math.max(0, Math.trunc(auth.totalReserved));
    const pendingWakeupCount = Math.max(0, Math.trunc(auth.totalPendingWakeup));
    if (!auth.capacityKnown) {
      return {
        totalCap: authTotalCap,
        totalRunning: 0,
        totalIdle: 0,
        totalAvailableSlots: 0,
        capacityKnown: false,
        reservedCount,
        pendingWakeupCount,
        authoritative: true,
      };
    }
    const totalRunning = Math.max(0, Math.trunc(auth.totalRunning));
    const totalIdle = Math.max(0, Math.trunc(auth.totalStandby));
    const totalAvailableSlots = Math.max(
      0,
      Math.trunc(auth.totalAvailableSlots),
    );
    return {
      totalCap: authTotalCap,
      totalRunning,
      totalIdle,
      totalAvailableSlots,
      capacityKnown: true,
      reservedCount,
      pendingWakeupCount,
      authoritative: true,
    };
  }
  if (
    (params.liveSwarm.providers.length ?? 0) > 0 &&
    params.panelCatalogFresh === false
  ) {
    return null;
  }
  const liveTotalCap = resolveSwarmTotalConcurrencyCap(
    params.liveSwarm,
    params.resolvedMembers,
  );
  if (liveTotalCap === null) {
    if (params.liveSwarm.concurrencyMode === "multiplier") {
      const srv = params.serverSwarmCapacity;
      if (
        srv != null &&
        srv.authoritative === true &&
        typeof srv.totalCap === "number" &&
        Number.isFinite(srv.totalCap) &&
        srv.totalCap > 0
      ) {
        const cap = Math.trunc(srv.totalCap);
        const reservedCount =
          srv.reservedCount !== undefined
            ? Math.max(0, Math.trunc(srv.reservedCount))
            : undefined;
        const pendingWakeupCount =
          srv.pendingWakeupCount !== undefined
            ? Math.max(0, Math.trunc(srv.pendingWakeupCount))
            : undefined;
        if (!srv.capacityKnown) {
          return {
            totalCap: cap,
            totalRunning: 0,
            totalIdle: 0,
            totalAvailableSlots: 0,
            capacityKnown: false,
            ...(reservedCount !== undefined ? { reservedCount } : {}),
            ...(pendingWakeupCount !== undefined ? { pendingWakeupCount } : {}),
            authoritative: true,
          };
        }
        return {
          totalCap: cap,
          totalRunning: Math.max(0, Math.trunc(srv.totalRunning)),
          totalIdle: Math.max(0, Math.trunc(srv.totalIdle)),
          totalAvailableSlots: Math.max(0, Math.trunc(srv.totalAvailableSlots)),
          capacityKnown: true,
          ...(reservedCount !== undefined ? { reservedCount } : {}),
          ...(pendingWakeupCount !== undefined ? { pendingWakeupCount } : {}),
          authoritative: true,
        };
      }
    }
    return null;
  }
  if (params.serverSwarmCapacity != null) {
    const isServerAuthoritative = params.serverSwarmCapacity.authoritative === true;
    const reservedCount =
      params.serverSwarmCapacity.reservedCount !== undefined
        ? Math.max(0, Math.trunc(params.serverSwarmCapacity.reservedCount))
        : undefined;
    const pendingWakeupCount =
      params.serverSwarmCapacity.pendingWakeupCount !== undefined
        ? Math.max(0, Math.trunc(params.serverSwarmCapacity.pendingWakeupCount))
        : undefined;
    if (!params.serverSwarmCapacity.capacityKnown) {
      return {
        totalCap: liveTotalCap,
        totalRunning: 0,
        totalIdle: 0,
        totalAvailableSlots: 0,
        capacityKnown: false,
        ...(reservedCount !== undefined ? { reservedCount } : {}),
        ...(pendingWakeupCount !== undefined ? { pendingWakeupCount } : {}),
        ...(isServerAuthoritative ? { authoritative: true } : {}),
      };
    }
    const totalRunning = Math.max(
      0,
      Math.trunc(params.serverSwarmCapacity.totalRunning),
    );
    const totalIdle = Math.max(
      0,
      Math.trunc(params.serverSwarmCapacity.totalIdle),
    );
    if (isServerAuthoritative) {
      const capMatches = params.serverSwarmCapacity.totalCap === liveTotalCap;
      const totalAvailableSlots = capMatches
        ? Math.max(0, Math.trunc(params.serverSwarmCapacity.totalAvailableSlots))
        : Math.max(
            0,
            liveTotalCap -
              totalRunning -
              (reservedCount ?? 0) -
              (pendingWakeupCount ?? 0),
          );
      return {
        totalCap: liveTotalCap,
        totalRunning,
        totalIdle,
        totalAvailableSlots,
        capacityKnown: true,
        ...(reservedCount !== undefined ? { reservedCount } : {}),
        ...(pendingWakeupCount !== undefined ? { pendingWakeupCount } : {}),
        authoritative: capMatches,
      };
    }
    return {
      totalCap: liveTotalCap,
      totalRunning,
      totalIdle,
      totalAvailableSlots: Math.max(0, liveTotalCap - totalRunning),
      capacityKnown: true,
      ...(reservedCount !== undefined ? { reservedCount } : {}),
      ...(pendingWakeupCount !== undefined ? { pendingWakeupCount } : {}),
    };
  }
  if (params.serverMembersHaveCapacity) {
    const teamChildren = params.commanderTeamChildren.filter(
      (child) =>
        isCommanderSwarmPoolChild(child) &&
        child.sessionKind !== "nested-commander" &&
        child.sessionKind !== "root-commander" &&
        child.sessionKind !== "background",
    );
    return (
      computeSwarmCapacitySummary(teamChildren, liveTotalCap, true) ?? null
    );
  }
  return {
    totalCap: liveTotalCap,
    totalRunning: 0,
    totalIdle: 0,
    totalAvailableSlots: 0,
    capacityKnown: false,
  };
}

export function resolveLiveFallbackSwarmExpiresAtMs(params: {
  readonly source: RosterCallSource | string | null | undefined;
  readonly snapshot:
    | Pick<RosterSnapshot, "swarmCapacity" | "swarmProgress" | "swarmExpiresAt">
    | null
    | undefined;
}): number | null {
  if (params.source !== "live-fallback" || !params.snapshot) {
    return null;
  }
  const hasSwarmPayload =
    params.snapshot.swarmCapacity != null ||
    params.snapshot.swarmProgress != null;
  if (!hasSwarmPayload || typeof params.snapshot.swarmExpiresAt !== "string") {
    return null;
  }
  const parsed = Date.parse(params.snapshot.swarmExpiresAt.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

export function isLiveFallbackSwarmExpired(
  source: RosterCallSource | string | null | undefined,
  swarmExpiresAt: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (source !== "live-fallback") {
    return false;
  }
  if (typeof swarmExpiresAt !== "string") {
    return false;
  }
  const trimmed = swarmExpiresAt.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const expiresAtMs = Date.parse(trimmed);
  if (!Number.isFinite(expiresAtMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  return nowMs >= expiresAtMs;
}

export interface RosterTimelineCapacityView {
  readonly isLiveSwarmExpired: boolean;
  readonly effectiveSwarmCapacity: SwarmCapacitySummary | null;
  readonly effectiveSwarmProgress: RosterSwarmProgress | null;
  readonly isCapacityUnknown: boolean;
  readonly isTotalPoolFull: boolean;
}

export function deriveRosterTimelineCapacityView(params: {
  readonly source: RosterCallSource | string | null | undefined;
  readonly snapshot:
    | (Pick<RosterSnapshot, "swarmCapacity" | "swarmExpiresAt" | "agentListError"> & {
        readonly swarmProgress?: RosterSnapshot["swarmProgress"];
      })
    | null
    | undefined;
  readonly nowMs?: number;
}): RosterTimelineCapacityView {
  if (!params.snapshot) {
    return {
      isLiveSwarmExpired: false,
      effectiveSwarmCapacity: null,
      effectiveSwarmProgress: null,
      isCapacityUnknown: false,
      isTotalPoolFull: false,
    };
  }
  const isLiveSwarmExpired = isLiveFallbackSwarmExpired(
    params.source,
    params.snapshot.swarmExpiresAt,
    params.nowMs,
  );
  const effectiveSwarmCapacity = isLiveSwarmExpired
    ? null
    : (params.snapshot.swarmCapacity ?? null);
  const effectiveSwarmProgress = isLiveSwarmExpired
    ? null
    : (params.snapshot.swarmProgress ?? null);
  const isCapacityUnknown =
    params.snapshot.agentListError !== null ||
    params.snapshot.swarmCapacity?.capacityKnown === false;
  const isTotalPoolFull =
    !isCapacityUnknown &&
    Boolean(
      effectiveSwarmCapacity?.capacityKnown &&
        effectiveSwarmCapacity.totalAvailableSlots === 0,
    );
  return {
    isLiveSwarmExpired,
    effectiveSwarmCapacity,
    effectiveSwarmProgress,
    isCapacityUnknown,
    isTotalPoolFull,
  };
}

export function resolveEffectivePanelCatalogFresh(params: {
  readonly panelCatalogFresh: boolean | null;
  readonly panelCatalogVersion: string | null;
  readonly panelCatalogUpdatedSeq: number;
  readonly workspaceCatalogFresh: boolean | undefined;
  readonly workspaceCatalogVersion: string | null | undefined;
  readonly workspaceUpdatedSeq: number;
}): boolean | null {
  if (params.workspaceCatalogFresh === false) {
    return false;
  }
  const versionCmp = compareCatalogVersions(
    params.workspaceCatalogVersion,
    params.panelCatalogVersion,
  );
  if (versionCmp === 1) {
    return params.workspaceCatalogFresh ?? true;
  }
  if (versionCmp === -1) {
    return params.panelCatalogFresh;
  }
  if (versionCmp === 0) {
    if (params.panelCatalogFresh === false) {
      return false;
    }
    return params.workspaceCatalogFresh ?? params.panelCatalogFresh;
  }
  if (
    params.panelCatalogFresh === false &&
    params.workspaceCatalogFresh === true &&
    params.workspaceUpdatedSeq > params.panelCatalogUpdatedSeq
  ) {
    return true;
  }
  return params.panelCatalogFresh ?? (params.workspaceCatalogFresh ?? null);
}

export function shouldForceReloadPanelCatalogOnOpen(params: {
  readonly panelCatalogStatus: ScopedCatalogStatus;
  readonly panelCatalogFresh: boolean | null;
  readonly panelCatalogVersion: string | null;
  readonly workspaceCatalogVersion: string | null | undefined;
  readonly workspaceCatalogFresh?: boolean | undefined;
  readonly effectivePanelCatalogFresh?: boolean | null;
}): boolean {
  if (params.panelCatalogStatus === "loading") {
    return false;
  }
  if (params.panelCatalogStatus === "error") {
    return true;
  }
  if (
    params.panelCatalogFresh === false ||
    params.workspaceCatalogFresh === false ||
    params.effectivePanelCatalogFresh === false
  ) {
    return true;
  }
  if (
    params.panelCatalogStatus === "loaded" &&
    compareCatalogVersions(
      params.workspaceCatalogVersion,
      params.panelCatalogVersion,
    ) === 1
  ) {
    return true;
  }
  return false;
}

export type PanelCatalogAutoLoadDecision =
  | { readonly action: "skip" }
  | {
      readonly action: "load";
      readonly force: boolean;
      readonly refresh: boolean;
    };

export function buildPanelCatalogAutoCatchupKey(params: {
  readonly scopeKey: string;
  readonly workspaceCatalogVersion: string | null | undefined;
  readonly workspaceCatalogFresh?: boolean | undefined;
}): string {
  return `${params.scopeKey}|${params.workspaceCatalogVersion ?? ""}|${params.workspaceCatalogFresh ?? ""}`;
}

export function decidePanelCatalogAutoLoad(params: {
  readonly panelVisible: boolean;
  readonly hasTabId: boolean;
  readonly panelCatalogStatus: ScopedCatalogStatus;
  readonly panelCatalogFresh: boolean | null;
  readonly panelCatalogVersion: string | null;
  readonly workspaceCatalogVersion: string | null | undefined;
  readonly workspaceCatalogFresh?: boolean | undefined;
  readonly effectivePanelCatalogFresh?: boolean | null;
  readonly catchupKey?: string | null;
  readonly attemptedCatchupKey?: string | null;
}): PanelCatalogAutoLoadDecision {
  if (params.hasTabId && !params.panelVisible) {
    return { action: "skip" };
  }
  if (params.panelCatalogStatus === "loading") {
    return { action: "skip" };
  }
  if (
    shouldForceReloadPanelCatalogOnOpen({
      panelCatalogStatus: params.panelCatalogStatus,
      panelCatalogFresh: params.panelCatalogFresh,
      panelCatalogVersion: params.panelCatalogVersion,
      workspaceCatalogVersion: params.workspaceCatalogVersion,
      workspaceCatalogFresh: params.workspaceCatalogFresh,
      effectivePanelCatalogFresh: params.effectivePanelCatalogFresh,
    })
  ) {
    if (
      params.panelCatalogStatus === "loaded" &&
      params.catchupKey &&
      params.attemptedCatchupKey === params.catchupKey
    ) {
      return { action: "skip" };
    }
    return {
      action: "load",
      force: true,
      refresh:
        params.panelCatalogStatus === "error" ||
        params.panelCatalogFresh === false ||
        params.workspaceCatalogFresh === false ||
        params.effectivePanelCatalogFresh === false,
    };
  }
  if (params.panelCatalogStatus === "idle") {
    return {
      action: "load",
      force: false,
      refresh: false,
    };
  }
  return { action: "skip" };
}

export interface PanelCatalogWorkspaceSyncDecision {
  readonly shouldRefresh: boolean;
  readonly reason: "stale-catalog" | "newer-version" | "recovered-catalog" | null;
  readonly dedupeKey: string | null;
  readonly nextKnownVersion: string | null;
}

export function evaluatePanelCatalogWorkspaceSync(params: {
  readonly catalogScopeKey: string;
  readonly panelCatalog:
    | Pick<ProviderCatalogOutput, "catalogFresh" | "catalogVersion" | "fetchedAt">
    | null;
  readonly panelCatalogFresh: boolean | null;
  readonly liveSwarm:
    | Pick<ResolvedSwarmModeState, "active" | "providers">
    | null
    | undefined;
  readonly scopedState:
    | {
        readonly catalogFresh?: WorkspaceTeamStateOutput["catalogFresh"];
        readonly swarmCapacity?: WorkspaceTeamStateOutput["swarmCapacity"];
        readonly resolvedMembers: readonly Pick<
          ResolvedMemberSummary,
          "swarmProviderVerified" | "swarmProviderOverridden"
        >[];
        readonly swarmMode?: WorkspaceTeamStateOutput["swarmMode"];
      }
    | null;
  readonly lastKnownCatalogVersion: string | null;
  readonly lastTriggeredDedupeKey: string | null;
}): PanelCatalogWorkspaceSyncDecision {
  const incomingVersion =
    typeof params.panelCatalog?.catalogVersion === "string" &&
    params.panelCatalog.catalogVersion.trim().length > 0
      ? params.panelCatalog.catalogVersion.trim()
      : null;

  let nextKnownVersion = params.lastKnownCatalogVersion;
  let hasStrictlyNewerVersion = false;
  if (incomingVersion !== null) {
    if (params.lastKnownCatalogVersion === null) {
      nextKnownVersion = incomingVersion;
    } else if (
      compareCatalogVersions(incomingVersion, params.lastKnownCatalogVersion) ===
      1
    ) {
      hasStrictlyNewerVersion = true;
      nextKnownVersion = incomingVersion;
    }
  }

  if (!params.panelCatalog || !params.scopedState) {
    return {
      shouldRefresh: false,
      reason: null,
      dedupeKey: null,
      nextKnownVersion,
    };
  }

  const isScopedSwarmActive =
    params.liveSwarm?.active === true && params.liveSwarm.providers.length > 0;
  const scopedStateHasVerifiedSwarm =
    Boolean(params.scopedState.swarmCapacity) ||
    params.scopedState.resolvedMembers.some(
      (member) =>
        member.swarmProviderVerified === true ||
        member.swarmProviderOverridden === true,
    );

  if (
    params.panelCatalogFresh === false &&
    params.panelCatalog.catalogFresh === false &&
    isScopedSwarmActive &&
    scopedStateHasVerifiedSwarm
  ) {
    const dedupeKey = `${params.catalogScopeKey}:stale:${params.panelCatalog.fetchedAt ?? ""}:${incomingVersion ?? ""}`;
    if (params.lastTriggeredDedupeKey !== dedupeKey) {
      return {
        shouldRefresh: true,
        reason: "stale-catalog",
        dedupeKey,
        nextKnownVersion,
      };
    }
    return {
      shouldRefresh: false,
      reason: null,
      dedupeKey: null,
      nextKnownVersion,
    };
  }

  if (
    params.scopedState.catalogFresh === false &&
    params.panelCatalog.catalogFresh === true
  ) {
    const dedupeKey = `${params.catalogScopeKey}:recovered:${params.panelCatalog.fetchedAt ?? ""}:${incomingVersion ?? ""}`;
    if (params.lastTriggeredDedupeKey !== dedupeKey) {
      return {
        shouldRefresh: true,
        reason: "recovered-catalog",
        dedupeKey,
        nextKnownVersion,
      };
    }
    return {
      shouldRefresh: false,
      reason: null,
      dedupeKey: null,
      nextKnownVersion,
    };
  }

  if (hasStrictlyNewerVersion && incomingVersion !== null) {
    const dedupeKey = `${params.catalogScopeKey}:version:${incomingVersion}`;
    if (params.lastTriggeredDedupeKey !== dedupeKey) {
      return {
        shouldRefresh: true,
        reason: "newer-version",
        dedupeKey,
        nextKnownVersion,
      };
    }
  }

  return {
    shouldRefresh: false,
    reason: null,
    dedupeKey: null,
    nextKnownVersion,
  };
}

export function derivePanelMemberConcurrencyView(params: {
  readonly member: Pick<TeamMember, "maxConcurrency"> & {
    readonly provider?: string | null;
    readonly roleId?: string;
  };
  readonly roleId?: string;
  readonly resolved?: {
    readonly provider?: string | null;
    readonly swarmProviderVerified?: boolean;
    readonly baseMaxConcurrency?: number;
    readonly maxConcurrency?: number;
    readonly runningCount?: number;
    readonly idleCount?: number;
    readonly availableSlots?: number;
  };
  readonly swarm: ResolvedSwarmModeState;
  readonly liveSwarmCapacity?: SwarmCapacitySummary | null;
  readonly authoritativeCapacity?: SwarmAuthoritativeCapacity | null;
  readonly serverSwarm?: Pick<
    SwarmModeSummary,
    "active" | "concurrencyMode" | "multiplier" | "targetConcurrency"
  > | null;
  readonly serverSwarmCapacity?: SwarmCapacitySummary | null;
  readonly slotCounts?: {
    readonly runningCount: number;
    readonly idleCount: number;
  };
  readonly panelCatalogFresh?: boolean | null;
}): PanelMemberConcurrencyView {
  const baseMaxConcurrency =
    params.resolved?.baseMaxConcurrency !== undefined
      ? getMemberMaxConcurrency({
          maxConcurrency: params.resolved.baseMaxConcurrency,
        })
      : getMemberMaxConcurrency(params.member);
  const scopedCatalogStale =
    params.swarm.providers.length > 0 && params.panelCatalogFresh === false;
  const resolvedProvider =
    params.swarm.providers.length > 0
      ? scopedCatalogStale
        ? null
        : params.resolved?.swarmProviderVerified === true
          ? params.resolved.provider
          : null
      : (params.resolved?.provider ?? params.member.provider);
  const normalizedRoleId = (params.roleId ?? params.member.roleId)?.trim() || null;
  let authoritativeRole:
    | SwarmAuthoritativeCapacity["byRole"][string]
    | undefined;
  const hasAuthoritativeBoardCapacity = params.authoritativeCapacity != null;
  if (hasAuthoritativeBoardCapacity && normalizedRoleId) {
    authoritativeRole =
      params.authoritativeCapacity!.byRole[normalizedRoleId] ??
      params.authoritativeCapacity!.byRole[normalizedRoleId.toLowerCase()];
    if (!authoritativeRole) {
      const lower = normalizedRoleId.toLowerCase();
      for (const [key, entry] of Object.entries(
        params.authoritativeCapacity!.byRole,
      )) {
        if (
          key.toLowerCase() === lower ||
          entry.roleId.toLowerCase() === lower
        ) {
          authoritativeRole = entry;
          break;
        }
      }
    }
  }

  const authoritativeTotalCap =
    params.authoritativeCapacity != null &&
    typeof params.authoritativeCapacity.totalCap === "number" &&
    Number.isFinite(params.authoritativeCapacity.totalCap) &&
    params.authoritativeCapacity.totalCap > 0
      ? Math.trunc(params.authoritativeCapacity.totalCap)
      : params.liveSwarmCapacity?.authoritative === true &&
          params.liveSwarmCapacity.totalCap > 0
        ? Math.trunc(params.liveSwarmCapacity.totalCap)
        : null;

  const computedEffectiveMaxConcurrency = resolveEffectiveMemberConcurrency(
    { maxConcurrency: baseMaxConcurrency },
    params.swarm,
    resolvedProvider,
  );
  const authoritativeRoleCap =
    authoritativeRole &&
    typeof authoritativeRole.effectiveCap === "number" &&
    Number.isFinite(authoritativeRole.effectiveCap) &&
    authoritativeRole.effectiveCap > 0
      ? Math.trunc(authoritativeRole.effectiveCap)
      : null;
  const effectiveMaxConcurrency =
    authoritativeRoleCap !== null
      ? authoritativeTotalCap !== null
        ? Math.min(authoritativeRoleCap, authoritativeTotalCap)
        : authoritativeRoleCap
      : authoritativeTotalCap !== null
        ? Math.min(computedEffectiveMaxConcurrency, authoritativeTotalCap)
        : computedEffectiveMaxConcurrency;
  const isSwarmBoosted =
    params.swarm.active && effectiveMaxConcurrency > baseMaxConcurrency;
  const isTotalPoolFull = Boolean(
    params.liveSwarmCapacity?.capacityKnown &&
      params.liveSwarmCapacity.totalAvailableSlots === 0,
  );
  const serverSwarmChangedLocally =
    params.serverSwarm != null &&
    (params.serverSwarm.active !== params.swarm.active ||
      params.serverSwarm.concurrencyMode !== params.swarm.concurrencyMode ||
      (params.swarm.active &&
        params.swarm.concurrencyMode === "target" &&
        params.serverSwarm.targetConcurrency !==
          params.swarm.targetConcurrency) ||
      (params.swarm.active &&
        params.swarm.concurrencyMode === "multiplier" &&
        params.serverSwarm.multiplier !== params.swarm.multiplier));
  const serverTotalCapRevoked =
    params.serverSwarmCapacity != null && params.liveSwarmCapacity == null;
  const serverTotalCapChanged =
    params.serverSwarmCapacity != null &&
    params.liveSwarmCapacity != null &&
    params.serverSwarmCapacity.totalCap !== params.liveSwarmCapacity.totalCap;
  const serverCapMatches =
    !serverSwarmChangedLocally &&
    !scopedCatalogStale &&
    !serverTotalCapRevoked &&
    !serverTotalCapChanged &&
    (params.resolved?.maxConcurrency === undefined ||
      params.resolved.maxConcurrency === effectiveMaxConcurrency);

  const runningCount = authoritativeRole
    ? Math.max(0, Math.trunc(authoritativeRole.running))
    : (params.slotCounts?.runningCount ?? params.resolved?.runningCount ?? 0);
  const idleCount =
    params.slotCounts?.idleCount ?? params.resolved?.idleCount ?? 0;
  const reservedCount = authoritativeRole
    ? Math.max(0, Math.trunc(authoritativeRole.reserved))
    : undefined;
  const effectiveCapacityKnown =
    params.authoritativeCapacity?.capacityKnown !== false &&
    params.liveSwarmCapacity?.capacityKnown !== false;
  const authoritativeAvailableSlots = !effectiveCapacityKnown
    ? undefined
    : authoritativeRole
      ? Math.max(0, Math.trunc(authoritativeRole.available))
      : serverCapMatches && params.resolved?.availableSlots !== undefined
        ? Math.max(0, Math.trunc(params.resolved.availableSlots))
        : undefined;
  const authoritativeTotalFull = Boolean(
    effectiveCapacityKnown &&
      params.authoritativeCapacity?.capacityKnown &&
      params.authoritativeCapacity.totalCap !== null &&
      params.authoritativeCapacity.totalAvailableSlots === 0,
  );
  const showSlotSummary =
    effectiveMaxConcurrency >= 2 ||
    runningCount > 0 ||
    idleCount > 0 ||
    (reservedCount ?? 0) > 0;
  const serverReportsNoSlots =
    effectiveCapacityKnown &&
    !hasAuthoritativeBoardCapacity &&
    serverCapMatches &&
    params.resolved?.availableSlots === 0;
  // When effective capacity is unknown (capacityKnown === false on authoritativeCapacity
  // OR liveSwarmCapacity), NEVER trust fail-closed available === 0 (whether in byRole or
  // resolved.availableSlots) - never show "0 free" or falsely mark a role card full unless
  // visible running + reserved usage actually reaches effectiveMaxConcurrency.
  const isAtCapacity =
    isTotalPoolFull ||
    authoritativeTotalFull ||
    (effectiveCapacityKnown
      ? authoritativeRole
        ? authoritativeRole.available === 0
        : runningCount >= effectiveMaxConcurrency || serverReportsNoSlots
      : runningCount + (reservedCount ?? 0) >= effectiveMaxConcurrency);

  return {
    baseMaxConcurrency,
    effectiveMaxConcurrency,
    isSwarmBoosted,
    runningCount,
    idleCount,
    ...(reservedCount !== undefined ? { reservedCount } : {}),
    ...(authoritativeAvailableSlots !== undefined
      ? { availableSlots: authoritativeAvailableSlots }
      : {}),
    showSlotSummary,
    isAtCapacity,
  };
}

export type SwarmProviderMutation =
  | { readonly kind: "clear_all" }
  | {
      readonly kind: "set_provider";
      readonly provider: string;
      readonly selected: boolean;
    };

export type SwarmModePatchInput =
  | (SwarmModeSettingsPatch & { readonly enforceSwarmDispatch?: boolean })
  | ((
      confirmedSwarm: SwarmModeSettings | undefined,
    ) => SwarmModeSettingsPatch & { readonly enforceSwarmDispatch?: boolean });

export function areSwarmProviderListsEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  const a = normalizeSwarmProviders(left);
  const b = normalizeSwarmProviders(right);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function applySwarmProviderMutation(
  confirmedProviders: readonly string[] | undefined,
  mutation: SwarmProviderMutation,
): string[] {
  if (mutation.kind === "clear_all") {
    return [];
  }
  const normalizedCurrent = normalizeSwarmProviders(confirmedProviders);
  const [normalizedTarget] = normalizeSwarmProviders([mutation.provider]);
  if (!normalizedTarget) {
    return normalizedCurrent;
  }
  if (mutation.selected) {
    if (normalizedCurrent.includes(normalizedTarget)) {
      return normalizedCurrent;
    }
    if (normalizedCurrent.length >= MAX_SWARM_PROVIDERS) {
      return normalizedCurrent;
    }
    return [...normalizedCurrent, normalizedTarget];
  }
  const remaining = normalizedCurrent.filter(
    (entry) => entry !== normalizedTarget,
  );
  return remaining.length > 0 ? remaining : normalizedCurrent;
}

export function resolveScopedCatalogCwd(params: {
  readonly currentScopeKey: string;
  readonly stateScopeKey: string | null;
  readonly state: Pick<WorkspaceTeamStateOutput, "cwd" | "agents"> | null;
  readonly agentId?: string | null;
  readonly workspaceDirectory?: string | null;
}): string {
  const scopedState =
    params.state && params.stateScopeKey === params.currentScopeKey
      ? params.state
      : null;
  const currentAgentRecord =
    params.agentId && scopedState
      ? (scopedState.agents.find((item) => item.agentId === params.agentId) ??
        null)
      : null;
  return (
    currentAgentRecord?.cwd?.trim() ||
    scopedState?.cwd?.trim() ||
    params.workspaceDirectory?.trim() ||
    ""
  );
}

export function buildPanelCatalogScopeKey(
  workspaceId: string,
  agentId?: string | null,
  cwd?: string | null,
): string {
  return JSON.stringify([workspaceId, agentId ?? "", cwd ?? ""]);
}

export type ScopedCatalogStatus = "idle" | "loading" | "loaded" | "error";

export interface ScopedCatalogState<TCatalog> {
  readonly scopeKey: string;
  readonly status: ScopedCatalogStatus;
  readonly data: TCatalog | null;
  readonly error: string | null;
}

export interface ScopedCatalogLoader<TCatalog> {
  syncScope(scopeKey: string): boolean;
  setMounted(mounted: boolean): void;
  load(
    scopeKey: string,
    fetcher: () => Promise<TCatalog>,
    options?: { readonly force?: boolean },
  ): Promise<boolean>;
  getState(): ScopedCatalogState<TCatalog>;
}

export function createScopedCatalogLoader<TCatalog>(
  initialScopeKey: string,
  onChange?: (state: ScopedCatalogState<TCatalog>) => void,
): ScopedCatalogLoader<TCatalog> {
  let mounted = true;
  let generation = 0;
  let state: ScopedCatalogState<TCatalog> = {
    scopeKey: initialScopeKey,
    status: "idle",
    data: null,
    error: null,
  };

  const emit = (next: ScopedCatalogState<TCatalog>) => {
    state = next;
    if (mounted) {
      onChange?.(next);
    }
  };

  return {
    syncScope(nextScopeKey: string): boolean {
      if (state.scopeKey === nextScopeKey) {
        return false;
      }
      generation += 1;
      emit({
        scopeKey: nextScopeKey,
        status: "idle",
        data: null,
        error: null,
      });
      return true;
    },
    setMounted(nextMounted: boolean): void {
      mounted = nextMounted;
      if (!nextMounted) {
        generation += 1;
      }
    },
    async load(
      scopeKey: string,
      fetcher: () => Promise<TCatalog>,
      options?: { readonly force?: boolean },
    ): Promise<boolean> {
      if (!mounted) return false;
      if (state.scopeKey !== scopeKey) {
        generation += 1;
        emit({
          scopeKey,
          status: "idle",
          data: null,
          error: null,
        });
      }
      if (!options?.force && state.status !== "idle") {
        return false;
      }
      const reqGeneration = ++generation;
      emit({
        scopeKey,
        status: "loading",
        data: state.data,
        error: null,
      });
      try {
        const result = await fetcher();
        if (!mounted || reqGeneration !== generation || state.scopeKey !== scopeKey) {
          return false;
        }
        emit({
          scopeKey,
          status: "loaded",
          data: result,
          error: null,
        });
        return true;
      } catch (err) {
        if (!mounted || reqGeneration !== generation || state.scopeKey !== scopeKey) {
          return false;
        }
        emit({
          scopeKey,
          status: "error",
          data: null,
          error: err instanceof Error ? err.message : String(err),
        });
        return false;
      }
    },
    getState(): ScopedCatalogState<TCatalog> {
      return state;
    },
  };
}

export const SWARM_EXPIRY_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;

export function isSwarmSnapshotStaleAfterExpiry(params: {
  readonly serverSwarm: SwarmModeSummary | null | undefined;
  readonly liveSwarm: Pick<ResolvedSwarmModeState, "active">;
}): boolean {
  return params.serverSwarm?.active === true && !params.liveSwarm.active;
}

export function hasStaleSwarmOverrideModels(params: {
  readonly serverSwarm: SwarmModeSummary | null | undefined;
  readonly liveSwarm: Pick<ResolvedSwarmModeState, "active">;
}): boolean {
  if (!isSwarmSnapshotStaleAfterExpiry(params)) {
    return false;
  }
  const providers = normalizeSwarmProviders(params.serverSwarm?.providers);
  return (
    providers.length > 0 && params.serverSwarm?.providerPolicy === "override"
  );
}

export interface SwarmExpiryRetryPlan {
  readonly action: "none" | "schedule" | "exhausted";
  readonly delayMs: number | null;
  readonly nextAttempt: number;
}

export function planSwarmExpiryRefreshRetry(params: {
  readonly isStaleAfterExpiry: boolean;
  readonly isVisible: boolean;
  readonly attemptCount: number;
  readonly maxAttempts?: number;
  readonly delaysMs?: readonly number[];
}): SwarmExpiryRetryPlan {
  if (!params.isStaleAfterExpiry || !params.isVisible) {
    return {
      action: "none",
      delayMs: null,
      nextAttempt: 0,
    };
  }
  const delays =
    params.delaysMs && params.delaysMs.length > 0
      ? params.delaysMs
      : SWARM_EXPIRY_RETRY_DELAYS_MS;
  const maxAttempts =
    params.maxAttempts !== undefined && params.maxAttempts >= 0
      ? Math.trunc(params.maxAttempts)
      : delays.length;
  const safeAttempt = Math.max(0, Math.trunc(params.attemptCount));
  if (safeAttempt >= maxAttempts) {
    return {
      action: "exhausted",
      delayMs: null,
      nextAttempt: safeAttempt,
    };
  }
  const delayMs = delays[Math.min(safeAttempt, delays.length - 1)] ?? 2_000;
  return {
    action: "schedule",
    delayMs,
    nextAttempt: safeAttempt + 1,
  };
}

export function shouldHideStaleSwarmMemberOverride(params: {
  readonly hasStaleOverrideModels: boolean;
  readonly resolved?: Pick<
    ResolvedMemberSummary,
    "swarmProviderOverridden" | "swarmPoolTrimmed"
  > | null;
}): boolean {
  if (!params.hasStaleOverrideModels) {
    return false;
  }
  return Boolean(
    params.resolved?.swarmProviderOverridden ||
      params.resolved?.swarmPoolTrimmed,
  );
}

export function shouldHideStaleSwarmAgentSyncAdvice(params: {
  readonly hasStaleOverrideModels: boolean;
  readonly item: Pick<WorkspaceTeamAgent, "syncStatus" | "swarmSyncAffected">;
}): boolean {
  if (!params.hasStaleOverrideModels) {
    return false;
  }
  if (
    params.item.syncStatus !== "update-in-place" &&
    params.item.syncStatus !== "replace-provider"
  ) {
    return false;
  }
  if (params.item.swarmSyncAffected === true) {
    return true;
  }
  if (params.item.swarmSyncAffected === false) {
    return false;
  }
  return true;
}

export interface SwarmPreviewTargetOptions {
  readonly roleId?: string | null;
  readonly swarmRoleKind?: SwarmRoleKind | null;
  readonly enforceSwarmDispatch?: boolean;
  readonly dispatchStyle?: SwarmDispatchStyle;
}

export function buildSwarmPreviewStateKey(
  state: Pick<
    ResolvedSwarmModeState,
    | "active"
    | "expired"
    | "providerPolicy"
    | "concurrencyMode"
    | "multiplier"
    | "targetConcurrency"
    | "durationHours"
    | "remainingMs"
  > & {
    readonly providers: readonly string[];
    readonly fixedExpiresAt?: number | null;
    readonly maxDepth?: SwarmMaxDepth | null;
    readonly autoDispatch?: boolean;
    readonly peerWake?: boolean;
    readonly enforceSwarmDispatch?: boolean;
    readonly dispatchStyle?: SwarmDispatchStyle;
  },
  options?: SwarmPreviewTargetOptions,
): string {
  const remainingToken = !state.active
    ? "inactive"
    : state.remainingMs === null
      ? "manual"
      : String(Math.max(1, Math.ceil(state.remainingMs / 60_000)));
  const normalizedProviders = normalizeSwarmProviders(state.providers);
  const policyToken =
    state.providerPolicy === "override" ? "override" : "filter";
  const maxDepthToken: SwarmMaxDepth =
    state.maxDepth === 1 ? 1 : DEFAULT_SWARM_MAX_DEPTH;
  const activeDispatchStyle: SwarmDispatchStyle | null = state.active
    ? (normalizeSwarmDispatchStyleOption(options?.dispatchStyle) ??
      normalizeSwarmDispatchStyleOption(state.dispatchStyle) ??
      DEFAULT_SWARM_DISPATCH_STYLE)
    : null;
  const fixedExpiresAtToken =
    typeof state.fixedExpiresAt === "number" &&
    Number.isFinite(state.fixedExpiresAt)
      ? Math.trunc(state.fixedExpiresAt)
      : null;
  const expiryMode = resolveSwarmExpiryMode({
    durationHours: state.durationHours,
    fixedExpiresAt: fixedExpiresAtToken,
  });
  const normalizedRoleId = options?.roleId?.trim().toLowerCase() || null;
  const normalizedRoleKind: SwarmRoleKind | null =
    options?.swarmRoleKind && state.active
      ? options.swarmRoleKind === "lead" && maxDepthToken === 2
        ? "lead"
        : options.swarmRoleKind === "helper" && maxDepthToken === 2
          ? "helper"
          : options.swarmRoleKind === "commander"
            ? "commander"
            : "worker"
      : null;
  const effectiveEnforceSwarmDispatch =
    options?.enforceSwarmDispatch !== undefined
      ? options.enforceSwarmDispatch
      : state.enforceSwarmDispatch;
  const dispatchPolicyTokens =
    state.autoDispatch !== undefined ||
    state.peerWake !== undefined ||
    effectiveEnforceSwarmDispatch !== undefined
      ? [
          Boolean(state.autoDispatch),
          Boolean(state.peerWake),
          effectiveEnforceSwarmDispatch ?? true,
        ]
      : [];
  const baseFields = [
    state.active,
    state.expired,
    normalizedProviders,
    policyToken,
    maxDepthToken,
    activeDispatchStyle,
    state.concurrencyMode,
    state.multiplier,
    state.targetConcurrency,
    state.durationHours,
    expiryMode,
    fixedExpiresAtToken,
    ...dispatchPolicyTokens,
  ];
  if (normalizedRoleId !== null || normalizedRoleKind !== null) {
    return JSON.stringify([
      ...baseFields,
      normalizedRoleId,
      normalizedRoleKind,
      remainingToken,
    ]);
  }
  return JSON.stringify([...baseFields, remainingToken]);
}

export function isCatalogVerifiedForSwarm(params: {
  readonly catalog: Pick<ProviderCatalogOutput, "catalogFresh"> | null;
  readonly catalogLoading: boolean;
  readonly catalogError: string | null;
}): boolean {
  if (
    params.catalog === null ||
    params.catalogLoading ||
    params.catalogError !== null
  ) {
    return false;
  }
  return params.catalog.catalogFresh !== false;
}

export function parseCatalogVersion(
  version: string | null | undefined,
): { epoch: number; seq: number } | null {
  if (typeof version !== "string") {
    return null;
  }
  const match = /^(\d+):(\d+)$/.exec(version);
  if (!match) {
    return null;
  }
  const epoch = Number(match[1]);
  const seq = Number(match[2]);
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(seq)) {
    return null;
  }
  return { epoch, seq };
}

export function compareCatalogVersions(
  a: string | null | undefined,
  b: string | null | undefined,
): number | null {
  const parsedA = parseCatalogVersion(a);
  const parsedB = parseCatalogVersion(b);
  if (!parsedA || !parsedB) {
    return null;
  }
  if (parsedA.epoch !== parsedB.epoch) {
    return parsedA.epoch < parsedB.epoch ? -1 : 1;
  }
  if (parsedA.seq !== parsedB.seq) {
    return parsedA.seq < parsedB.seq ? -1 : 1;
  }
  return 0;
}

export function shouldInvalidateClientCatalogFromPreview(params: {
  readonly result: Pick<
    PreviewCommanderPromptOutput,
    "catalogFresh" | "catalogVersion"
  >;
  readonly currentCatalogFresh: boolean;
  readonly currentCatalogVersion: string | null;
}): boolean {
  if (!params.currentCatalogFresh) {
    return false;
  }
  if (params.result.catalogFresh === false) {
    return true;
  }
  const resultVersion = params.result.catalogVersion;
  if (typeof resultVersion === "string" && resultVersion.length > 0) {
    if (params.currentCatalogVersion === null) {
      return true;
    }
    return (
      compareCatalogVersions(resultVersion, params.currentCatalogVersion) === 1
    );
  }
  return false;
}

export function buildCatalogPreviewContextKey(
  catalog:
    | Pick<
        ProviderCatalogOutput,
        "fetchedAt" | "catalogFresh" | "catalogVersion" | "providers"
      >
    | null
    | undefined,
  catalogRevision = 0,
  catalogFreshOverride?: boolean,
): string {
  const effectiveFresh =
    catalogFreshOverride !== undefined
      ? catalogFreshOverride
      : catalog != null && catalog.catalogFresh !== false;
  if (!catalog) {
    return JSON.stringify([catalogRevision, effectiveFresh, null, "none"]);
  }
  const providerSummary = [...catalog.providers]
    .sort((a, b) => a.provider.localeCompare(b.provider))
    .map((entry) => [
      entry.provider,
      entry.enabled,
      entry.status,
      entry.defaultModeId ?? null,
      [...entry.models]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((model) => [
          model.id,
          model.isSelectable !== false,
          model.isDefault === true,
          model.defaultThinkingOptionId ?? null,
          model.aliases ?? [],
        ]),
    ]);
  return JSON.stringify([
    catalogRevision,
    effectiveFresh,
    catalog.catalogVersion ?? null,
    catalog.fetchedAt,
    providerSummary,
  ]);
}

export interface TaggedPreviewResult {
  readonly stateKey: string;
  readonly catalogContextKey?: string;
  readonly catalogVersion?: string | null;
  readonly text: string;
}

export type PreviewRpcResultCache = TaggedPreviewResult;

export function isPreviewRpcResultFresh(params: {
  readonly rpcPreview: TaggedPreviewResult | null;
  readonly currentStateKey: string;
  readonly currentCatalogContextKey?: string;
  readonly currentCatalogFresh?: boolean;
  readonly currentCatalogVersion?: string | null;
}): boolean {
  if (params.rpcPreview === null) {
    return false;
  }
  if (params.currentCatalogFresh === false) {
    return false;
  }
  if (params.rpcPreview.stateKey !== params.currentStateKey) {
    return false;
  }
  if (
    params.currentCatalogContextKey !== undefined &&
    params.rpcPreview.catalogContextKey !== params.currentCatalogContextKey
  ) {
    return false;
  }
  if (
    params.currentCatalogVersion !== undefined &&
    (params.rpcPreview.catalogVersion ?? null) !== params.currentCatalogVersion
  ) {
    return false;
  }
  return true;
}

export function acceptPreviewRpcResult(params: {
  readonly result: {
    readonly commanderPrompt: string;
    readonly rolePrompt?: string | null;
    readonly swarmMode?: SwarmModeSummary | null;
    readonly swarmEnforceDispatch?: boolean;
    readonly swarmDispatchStyle?: SwarmDispatchStyle;
    readonly catalogFresh?: boolean;
    readonly catalogVersion?: string | null;
  };
  readonly expectedStateKey: string;
  readonly expectedEnforceSwarmDispatch?: boolean;
  readonly expectedDispatchStyle?: SwarmDispatchStyle;
  readonly expectedCatalogContextKey?: string;
  readonly currentCatalogFresh?: boolean;
  readonly expectedCatalogVersion?: string | null;
  readonly roleId?: string | null;
  readonly swarmRoleKind?: SwarmRoleKind | null;
}): TaggedPreviewResult | null {
  if (params.result.swarmMode == null) {
    return null;
  }
  if (params.currentCatalogFresh === false) {
    return null;
  }
  if (params.result.catalogFresh === false) {
    return null;
  }
  if (params.expectedCatalogVersion !== undefined) {
    if (params.expectedCatalogVersion !== null) {
      if (
        params.result.catalogFresh !== true ||
        params.result.catalogVersion !== params.expectedCatalogVersion
      ) {
        return null;
      }
    } else if (
      params.result.catalogVersion !== undefined &&
      params.result.catalogVersion !== null
    ) {
      return null;
    }
  }
  const hasDispatchPolicyFields =
    params.result.swarmMode.autoDispatch !== undefined ||
    params.result.swarmMode.peerWake !== undefined ||
    params.result.swarmEnforceDispatch !== undefined ||
    params.expectedEnforceSwarmDispatch !== undefined;
  const resolvedResultEnforceSwarmDispatch =
    params.result.swarmEnforceDispatch ?? true;
  if (
    params.expectedEnforceSwarmDispatch !== undefined &&
    resolvedResultEnforceSwarmDispatch !== params.expectedEnforceSwarmDispatch
  ) {
    return null;
  }
  const resolvedResultDispatchStyle =
    normalizeSwarmDispatchStyleOption(params.result.swarmDispatchStyle) ??
    DEFAULT_SWARM_DISPATCH_STYLE;
  if (
    params.result.swarmMode.active &&
    params.expectedDispatchStyle !== undefined &&
    resolvedResultDispatchStyle !== params.expectedDispatchStyle
  ) {
    return null;
  }
  const normalizedRoleId = params.roleId?.trim() || null;
  const actualStateKey = buildSwarmPreviewStateKey(params.result.swarmMode, {
    roleId: normalizedRoleId,
    swarmRoleKind: params.swarmRoleKind,
    dispatchStyle: resolvedResultDispatchStyle,
    ...(hasDispatchPolicyFields
      ? { enforceSwarmDispatch: resolvedResultEnforceSwarmDispatch }
      : {}),
  });
  if (actualStateKey !== params.expectedStateKey) {
    return null;
  }
  const text =
    normalizedRoleId !== null
      ? params.result.rolePrompt
      : params.result.commanderPrompt;
  if (typeof text !== "string") {
    return null;
  }
  return {
    stateKey: actualStateKey,
    ...(params.expectedCatalogContextKey !== undefined
      ? { catalogContextKey: params.expectedCatalogContextKey }
      : {}),
    catalogVersion: params.result.catalogVersion ?? null,
    text,
  };
}

export function resolveDisplayedPreviewText(params: {
  readonly rpcPreview: TaggedPreviewResult | null;
  readonly currentStateKey: string;
  readonly currentCatalogContextKey?: string;
  readonly currentCatalogFresh?: boolean;
  readonly currentCatalogVersion?: string | null;
  readonly localFallbackPreview: string;
}): string {
  if (isPreviewRpcResultFresh(params)) {
    return params.rpcPreview!.text;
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
  readonly roleId?: string | null;
  readonly swarmRoleKind?: SwarmRoleKind | null;
  readonly nowMs?: number;
}): CopyPreviewResolution {
  const copyNowMs = params.nowMs ?? Date.now();
  const liveSwarmState = resolveSwarmModeState(params.swarmMode, copyNowMs);
  const liveKey = buildSwarmPreviewStateKey(liveSwarmState, {
    roleId: params.roleId,
    swarmRoleKind: params.swarmRoleKind,
    enforceSwarmDispatch: liveSwarmState.enforceSwarmDispatch,
    dispatchStyle: liveSwarmState.dispatchStyle,
  });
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

export class SwarmFixedExpiryPastError extends Error {
  readonly code = "SWARM_FIXED_EXPIRY_IN_PAST";
  constructor(message = "Fixed expiry timestamp is in the past") {
    super(message);
    this.name = "SwarmFixedExpiryPastError";
  }
}

export function assertSwarmFixedExpiryValidAtCommit(params: {
  readonly fixedExpiresAt: number | null | undefined;
  readonly nowMs: number;
}): void {
  const ts = params.fixedExpiresAt;
  if (
    ts == null ||
    typeof ts !== "number" ||
    !Number.isFinite(ts) ||
    ts <= 0 ||
    ts > MAX_SWARM_DATE_MS ||
    isSwarmFixedExpiryInPast(ts, params.nowMs)
  ) {
    throw new SwarmFixedExpiryPastError();
  }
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
  readonly onFixedExpiryPast?: () => void;
  readonly onError?: () => void;
}): Promise<boolean> {
  const readNow = params.now ?? Date.now;
  let savedSwarm: SwarmModeSettings | undefined;
  let ok = false;
  let rejectedPastFixedExpiry = false;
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
  } catch (err) {
    ok = false;
    if (err instanceof SwarmFixedExpiryPastError) {
      rejectedPastFixedExpiry = true;
    }
  }

  const currentLocal = params.getLocalValues();
  if (ok) {
    const confirmedNext =
      savedSwarm ?? params.getConfirmedSwarm();
    params.setLocalValues({
      ...currentLocal,
      ...(confirmedNext !== undefined
        ? {
            swarmMode: {
              ...confirmedNext,
              providers: [...confirmedNext.providers],
            },
          }
        : {}),
    });
    return true;
  }

  const confirmedHostSwarm = params.getConfirmedSwarm();
  const rolledBack: TeamSettingsValues = { ...currentLocal };
  if (confirmedHostSwarm !== undefined) {
    rolledBack.swarmMode = {
      ...confirmedHostSwarm,
      providers: [...confirmedHostSwarm.providers],
    };
  } else {
    delete rolledBack.swarmMode;
  }
  params.setLocalValues(rolledBack);
  params.onRollback?.();
  if (rejectedPastFixedExpiry && params.onFixedExpiryPast) {
    params.onFixedExpiryPast();
  } else {
    params.onError?.();
  }
  return false;
}

// ---------------------------------------------------------------------------
// v0.17.0 True Swarm view-models for Team Panel & Roster Timeline (Wave 3)
// ---------------------------------------------------------------------------

export const SWARM_PANEL_SUBTABS = ["tree", "tasks", "feed"] as const;
export type SwarmPanelSubtab = (typeof SWARM_PANEL_SUBTABS)[number];

export interface SwarmHierarchyNode {
  readonly agent: WorkspaceTeamAgent;
  readonly agentId: string;
  readonly roleId: string | null;
  readonly roleKind: SwarmRoleKind;
  readonly depth: 0 | 1 | 2;
  readonly task: WorkspaceSwarmTaskSummary | null;
  readonly swarmTaskId: string | null;
  readonly swarmPendingWakeup: boolean;
  readonly swarmWaitingOn: string | null;
  readonly swarmWorktreeBranch: string | null;
  readonly isOrphan: boolean;
  readonly isDepthOverflow: boolean;
  readonly children: readonly SwarmHierarchyNode[];
}

export interface SwarmHierarchyTree {
  readonly rootCommanderId: string | null;
  readonly root: SwarmHierarchyNode | null;
  readonly directNodes: readonly SwarmHierarchyNode[];
  readonly orphanNodes: readonly SwarmHierarchyNode[];
  readonly overflowNodes: readonly SwarmHierarchyNode[];
  readonly totalAgents: number;
  readonly leadCount: number;
  readonly workerCount: number;
  readonly helperCount: number;
}

const SWARM_TASK_PRIORITY: Readonly<Record<WorkspaceSwarmTaskSummary["status"], number>> = {
  in_progress: 0,
  claimed: 1,
  blocked: 2,
  pending: 3,
  done: 4,
  failed: 5,
};

const SWARM_AGENT_STATUS_PRIORITY: Readonly<Record<string, number>> = {
  running: 0,
  initializing: 1,
  idle: 2,
  error: 3,
  closed: 4,
};

const SWARM_ROLE_KIND_PRIORITY: Readonly<Record<SwarmRoleKind, number>> = {
  commander: 0,
  lead: 1,
  worker: 2,
  helper: 3,
};

function compareSwarmHierarchyNodes(
  a: SwarmHierarchyNode,
  b: SwarmHierarchyNode,
): number {
  const roleKindDiff =
    SWARM_ROLE_KIND_PRIORITY[a.roleKind] - SWARM_ROLE_KIND_PRIORITY[b.roleKind];
  if (roleKindDiff !== 0) return roleKindDiff;
  const statusDiff =
    (SWARM_AGENT_STATUS_PRIORITY[a.agent.status] ?? 9) -
    (SWARM_AGENT_STATUS_PRIORITY[b.agent.status] ?? 9);
  if (statusDiff !== 0) return statusDiff;
  const roleDiff = (a.roleId ?? "").localeCompare(b.roleId ?? "");
  if (roleDiff !== 0) return roleDiff;
  return a.agentId.localeCompare(b.agentId);
}

function indexSwarmTasks(board?: WorkspaceSwarmBoardSummary | null): {
  readonly byTaskId: ReadonlyMap<string, WorkspaceSwarmTaskSummary>;
  readonly byOwnerAgentId: ReadonlyMap<string, WorkspaceSwarmTaskSummary>;
} {
  const byTaskId = new Map<string, WorkspaceSwarmTaskSummary>();
  const byOwnerAgentId = new Map<string, WorkspaceSwarmTaskSummary>();
  for (const task of board?.tasks ?? []) {
    byTaskId.set(task.taskId, task);
    if (!task.ownerAgentId) continue;
    const prev = byOwnerAgentId.get(task.ownerAgentId);
    if (!prev) {
      byOwnerAgentId.set(task.ownerAgentId, task);
      continue;
    }
    const prevRank = SWARM_TASK_PRIORITY[prev.status] ?? 9;
    const nextRank = SWARM_TASK_PRIORITY[task.status] ?? 9;
    if (
      nextRank < prevRank ||
      (nextRank === prevRank &&
        (task.updatedAtMs > prev.updatedAtMs ||
          (task.updatedAtMs === prev.updatedAtMs &&
            task.taskId.localeCompare(prev.taskId) < 0)))
    ) {
      byOwnerAgentId.set(task.ownerAgentId, task);
    }
  }
  return { byTaskId, byOwnerAgentId };
}

function normalizeSwarmRoleKindValue(value: unknown): SwarmRoleKind | null {
  if (
    value === "commander" ||
    value === "lead" ||
    value === "worker" ||
    value === "helper"
  ) {
    return value;
  }
  return null;
}

export function buildSwarmHierarchyTree(
  agents: readonly WorkspaceTeamAgent[],
  rootCommanderId: string | null | undefined,
  board?: WorkspaceSwarmBoardSummary | null,
): SwarmHierarchyTree {
  const normalizedRootId = rootCommanderId?.trim() || null;
  if (!normalizedRootId) {
    return {
      rootCommanderId: null,
      root: null,
      directNodes: [],
      orphanNodes: [],
      overflowNodes: [],
      totalAgents: 0,
      leadCount: 0,
      workerCount: 0,
      helperCount: 0,
    };
  }

  const byId = new Map<string, WorkspaceTeamAgent>();
  for (const agent of agents) {
    if (!agent?.agentId) continue;
    byId.set(agent.agentId, agent);
  }

  const { byTaskId, byOwnerAgentId } = indexSwarmTasks(board);

  const isIndependentCommanderBoundary = (
    agent: WorkspaceTeamAgent,
  ): boolean =>
    agent.agentId !== normalizedRootId &&
    (agent.isCommander === true ||
      agent.sessionKind === "nested-commander" ||
      agent.sessionKind === "root-commander");

  const isActiveSwarmTaskStatus = (
    status: WorkspaceSwarmTaskSummary["status"],
  ): boolean =>
    status === "claimed" || status === "in_progress" || status === "blocked";

  // Strictly checks whether the agent row's OWN metadata belongs to the current board run.
  // Decoupled from board.tasks owner lookup so stale run-1 fields (swarmTaskId, swarmPendingWakeup,
  // swarmRoleKind, swarmWaitingOn) never leak when the same agent is reused in run-2.
  const agentRowMatchesCurrentBoardRun = (agent: WorkspaceTeamAgent): boolean => {
    if (!board) return true;
    const rawGeneration = (
      agent as WorkspaceTeamAgent & { readonly swarmGeneration?: number | null }
    ).swarmGeneration;
    if (
      typeof rawGeneration === "number" &&
      Number.isFinite(rawGeneration) &&
      Math.trunc(rawGeneration) !== board.generation
    ) {
      return false;
    }
    const agentRunId = agent.swarmRunId?.trim() || null;
    if (agentRunId !== null && agentRunId !== board.runId) {
      return false;
    }
    const agentTaskId = agent.swarmTaskId?.trim() || null;
    if (agentTaskId !== null && !byTaskId.has(agentTaskId)) {
      return false;
    }
    return true;
  };

  // Recover current-run task association directly from board.tasks; only consult
  // agent.swarmTaskId when the agent row itself matches the current run.
  const resolveLinkedTask = (
    agent: WorkspaceTeamAgent,
  ): WorkspaceSwarmTaskSummary | null => {
    if (!board) return null;
    if (agentRowMatchesCurrentBoardRun(agent)) {
      const explicitTaskId = agent.swarmTaskId?.trim() || null;
      if (explicitTaskId) {
        return byTaskId.get(explicitTaskId) ?? byOwnerAgentId.get(agent.agentId) ?? null;
      }
    }
    return byOwnerAgentId.get(agent.agentId) ?? null;
  };

  const hasActiveBoardOwnedTask = (agent: WorkspaceTeamAgent): boolean => {
    if (!board) return false;
    const owned = byOwnerAgentId.get(agent.agentId);
    if (owned && isActiveSwarmTaskStatus(owned.status)) {
      return true;
    }
    if (agentRowMatchesCurrentBoardRun(agent)) {
      const explicitTaskId = agent.swarmTaskId?.trim() || null;
      if (explicitTaskId) {
        const linked = byTaskId.get(explicitTaskId);
        if (linked && isActiveSwarmTaskStatus(linked.status)) {
          return true;
        }
      }
    }
    return false;
  };

  const hasActiveHelperBinding = (agent: WorkspaceTeamAgent): boolean => {
    const rowMatchesRun = agentRowMatchesCurrentBoardRun(agent);
    if (!rowMatchesRun) {
      // Never trust stale swarmRoleKind / swarmPendingWakeup / swarmTaskId from a previous run;
      // only recognize an active helper binding if the current board directly assigns an active task.
      return hasActiveBoardOwnedTask(agent);
    }
    const declaredKind = normalizeSwarmRoleKindValue(agent.swarmRoleKind);
    if (declaredKind === "helper") return true;
    if (declaredKind !== null) return false;
    if (agent.swarmPendingWakeup === true) return true;
    const agentRunId = agent.swarmRunId?.trim() || null;
    const agentTaskId = agent.swarmTaskId?.trim() || null;
    if (board) {
      if (agentTaskId !== null) {
        const linked = byTaskId.get(agentTaskId);
        return Boolean(linked && isActiveSwarmTaskStatus(linked.status));
      }
      if (agentRunId !== null && agentRunId === board.runId) {
        const ownedTask = byOwnerAgentId.get(agent.agentId);
        if (ownedTask) {
          return isActiveSwarmTaskStatus(ownedTask.status);
        }
        return board.status !== "completed";
      }
      const ownedTask = byOwnerAgentId.get(agent.agentId);
      return Boolean(ownedTask && isActiveSwarmTaskStatus(ownedTask.status));
    }
    return agentRunId !== null || agentTaskId !== null;
  };

  const makeNode = (params: {
    readonly agent: WorkspaceTeamAgent;
    readonly roleKind: SwarmRoleKind;
    readonly depth: 0 | 1 | 2;
    readonly isOrphan: boolean;
    readonly isDepthOverflow: boolean;
    readonly children: readonly SwarmHierarchyNode[];
  }): SwarmHierarchyNode => {
    const rowMatchesRun = agentRowMatchesCurrentBoardRun(params.agent);
    const task = resolveLinkedTask(params.agent);
    const swarmTaskId = rowMatchesRun
      ? params.agent.swarmTaskId?.trim() || task?.taskId || null
      : task?.taskId ?? null;
    const swarmWaitingOn = rowMatchesRun
      ? params.agent.swarmWaitingOn?.trim() || task?.waitingOn?.trim() || null
      : task?.waitingOn?.trim() || null;
    const swarmWorktreeBranch = rowMatchesRun
      ? params.agent.swarmWorktreeBranch?.trim() || task?.branchName?.trim() || null
      : task?.branchName?.trim() || null;
    return {
      agent: params.agent,
      agentId: params.agent.agentId,
      roleId: params.agent.roleId ?? null,
      roleKind: params.roleKind,
      depth: params.depth,
      task,
      swarmTaskId,
      swarmPendingWakeup: rowMatchesRun && params.agent.swarmPendingWakeup === true,
      swarmWaitingOn,
      swarmWorktreeBranch,
      isOrphan: params.isOrphan,
      isDepthOverflow: params.isDepthOverflow,
      children: params.children,
    };
  };

  type AncestorResolution =
    | { readonly kind: "rooted"; readonly depth: number; readonly directParentId: string }
    | { readonly kind: "excluded_boundary" }
    | { readonly kind: "unrooted" };

  const resolveAncestry = (agent: WorkspaceTeamAgent): AncestorResolution => {
    const visited = new Set<string>([agent.agentId]);
    let currentParentId = agent.parentAgentId?.trim() || null;
    let hops = 0;
    let directParentId = agent.agentId;

    while (currentParentId) {
      hops += 1;
      if (currentParentId === normalizedRootId) {
        return { kind: "rooted", depth: hops, directParentId };
      }
      if (visited.has(currentParentId)) {
        return { kind: "unrooted" };
      }
      visited.add(currentParentId);
      const parentAgent = byId.get(currentParentId);
      if (!parentAgent) {
        return { kind: "unrooted" };
      }
      if (isIndependentCommanderBoundary(parentAgent)) {
        return { kind: "excluded_boundary" };
      }
      const parentRoot = parentAgent.swarmRootCommanderId?.trim() || null;
      if (parentRoot !== null && parentRoot !== normalizedRootId) {
        return { kind: "excluded_boundary" };
      }
      directParentId = parentAgent.agentId;
      currentParentId = parentAgent.parentAgentId?.trim() || null;
    }
    return { kind: "unrooted" };
  };

  const directAgents: WorkspaceTeamAgent[] = [];
  const helpersByParentId = new Map<string, WorkspaceTeamAgent[]>();
  const orphanAgents: WorkspaceTeamAgent[] = [];
  const overflowAgents: WorkspaceTeamAgent[] = [];

  for (const agent of byId.values()) {
    if (agent.agentId === normalizedRootId) continue;
    // Any other commander / nested commander is strictly an independent boundary,
    // even if it carries a conflicting swarmRootCommanderId.
    if (isIndependentCommanderBoundary(agent)) {
      continue;
    }
    const explicitRoot = agent.swarmRootCommanderId?.trim() || null;
    if (explicitRoot !== null && explicitRoot !== normalizedRootId) {
      continue;
    }
    if (agent.background === true && explicitRoot !== normalizedRootId) {
      continue;
    }

    // Resolve ancestry BEFORE depth/orphan classification so any descendant
    // under an independent nested commander boundary is strictly excluded even
    // when it carries a conflicting swarmRootCommanderId.
    const ancestry = resolveAncestry(agent);
    if (ancestry.kind === "excluded_boundary") {
      continue;
    }

    const declaredDepth =
      typeof agent.swarmDepth === "number" && Number.isFinite(agent.swarmDepth)
        ? Math.trunc(agent.swarmDepth)
        : null;
    const declaredKind = normalizeSwarmRoleKindValue(agent.swarmRoleKind);
    const rowMatchesRun = agentRowMatchesCurrentBoardRun(agent);
    const hasBoardTask = hasActiveBoardOwnedTask(agent);

    if (declaredDepth !== null && declaredDepth > 2) {
      if (
        (rowMatchesRun &&
          (explicitRoot === normalizedRootId ||
            (ancestry.kind === "rooted" && hasActiveHelperBinding(agent)))) ||
        (ancestry.kind === "rooted" && hasBoardTask)
      ) {
        overflowAgents.push(agent);
      }
      continue;
    }

    if (ancestry.kind === "rooted") {
      if (ancestry.depth === 1) {
        directAgents.push(agent);
      } else if (ancestry.depth === 2) {
        // Depth-2 descendants are only included as Helpers when actively bound
        // to the CURRENT board run (stale helpers from previous runs are excluded).
        if (hasActiveHelperBinding(agent)) {
          const parentId = agent.parentAgentId?.trim() || ancestry.directParentId;
          const bucket = helpersByParentId.get(parentId) ?? [];
          bucket.push(agent);
          helpersByParentId.set(parentId, bucket);
        }
      } else {
        if (
          (rowMatchesRun &&
            (explicitRoot === normalizedRootId ||
              hasActiveHelperBinding(agent))) ||
          hasBoardTask
        ) {
          overflowAgents.push(agent);
        }
      }
      continue;
    }

    if (explicitRoot === normalizedRootId) {
      const isStaleRunHelper =
        !rowMatchesRun &&
        !hasBoardTask &&
        (declaredKind === "helper" || declaredDepth === 2);
      if (!isStaleRunHelper) {
        orphanAgents.push(agent);
      }
    }
  }

  const directIdSet = new Set(directAgents.map((agent) => agent.agentId));
  // Any depth-2 helper whose parent was not placed in directAgents (e.g., filtered) becomes an orphan safely.
  for (const [parentId, helpers] of helpersByParentId) {
    if (!directIdSet.has(parentId)) {
      for (const helper of helpers) {
        orphanAgents.push(helper);
      }
      helpersByParentId.delete(parentId);
    }
  }

  const directNodes: SwarmHierarchyNode[] = directAgents
    .map((agent) => {
      const helperNodes: SwarmHierarchyNode[] = (
        helpersByParentId.get(agent.agentId) ?? []
      )
        .map((helper) => {
          const helperRowMatches = agentRowMatchesCurrentBoardRun(helper);
          const helperDeclaredKind = helperRowMatches
            ? normalizeSwarmRoleKindValue(helper.swarmRoleKind)
            : null;
          return makeNode({
            agent: helper,
            roleKind: helperDeclaredKind ?? "helper",
            depth: 2,
            isOrphan: false,
            isDepthOverflow: false,
            children: [],
          });
        })
        .sort(compareSwarmHierarchyNodes);

      const linkedTask = resolveLinkedTask(agent);
      const declaredKind = agentRowMatchesCurrentBoardRun(agent)
        ? normalizeSwarmRoleKindValue(agent.swarmRoleKind)
        : null;
      // Explicit server swarmRoleKind (when matching current run) always takes precedence
      // over task flags (never relabel an explicit "worker" as "lead" due to allowLeadSpawn).
      const roleKind: SwarmRoleKind =
        declaredKind !== null
          ? declaredKind
          : linkedTask?.allowLeadSpawn === true
            ? "lead"
            : "worker";

      return makeNode({
        agent,
        roleKind,
        depth: 1,
        isOrphan: false,
        isDepthOverflow: false,
        children: helperNodes,
      });
    })
    .sort(compareSwarmHierarchyNodes);

  const orphanNodes: SwarmHierarchyNode[] = orphanAgents
    .map((agent) => {
      const linkedTask = resolveLinkedTask(agent);
      const rowMatchesRun = agentRowMatchesCurrentBoardRun(agent);
      const declaredKind = rowMatchesRun
        ? normalizeSwarmRoleKindValue(agent.swarmRoleKind)
        : null;
      const safeDepth: 0 | 1 | 2 =
        agent.swarmDepth === 0
          ? 0
          : agent.swarmDepth === 2
            ? 2
            : 1;
      const roleKind: SwarmRoleKind =
        declaredKind !== null
          ? declaredKind
          : linkedTask?.allowLeadSpawn === true
            ? "lead"
            : safeDepth === 2 && hasActiveHelperBinding(agent)
              ? "helper"
              : "worker";
      return makeNode({
        agent,
        roleKind,
        depth: safeDepth,
        isOrphan: true,
        isDepthOverflow: false,
        children: [],
      });
    })
    .sort(compareSwarmHierarchyNodes);

  const overflowNodes: SwarmHierarchyNode[] = overflowAgents
    .map((agent) => {
      const rowMatchesRun = agentRowMatchesCurrentBoardRun(agent);
      const declaredKind = rowMatchesRun
        ? normalizeSwarmRoleKindValue(agent.swarmRoleKind)
        : null;
      return makeNode({
        agent,
        roleKind: declaredKind ?? "helper",
        depth: 2,
        isOrphan: false,
        isDepthOverflow: true,
        children: [],
      });
    })
    .sort(compareSwarmHierarchyNodes);

  const rootAgent = byId.get(normalizedRootId) ?? null;
  const root: SwarmHierarchyNode | null = rootAgent
    ? makeNode({
        agent: rootAgent,
        roleKind: "commander",
        depth: 0,
        isOrphan: false,
        isDepthOverflow: false,
        children: directNodes,
      })
    : null;

  let leadCount = 0;
  let workerCount = 0;
  let helperCount = 0;

  const countNode = (node: SwarmHierarchyNode) => {
    if (node.roleKind === "lead") leadCount += 1;
    else if (node.roleKind === "worker") workerCount += 1;
    else if (node.roleKind === "helper") helperCount += 1;
    for (const child of node.children) {
      countNode(child);
    }
  };

  for (const node of directNodes) countNode(node);
  for (const node of orphanNodes) countNode(node);
  for (const node of overflowNodes) countNode(node);

  const totalDirectAndHelpers = directNodes.reduce(
    (sum, node) => sum + 1 + node.children.length,
    0,
  );
  const totalAgents =
    (root ? 1 : 0) +
    totalDirectAndHelpers +
    orphanNodes.length +
    overflowNodes.length;

  return {
    rootCommanderId: normalizedRootId,
    root,
    directNodes,
    orphanNodes,
    overflowNodes,
    totalAgents,
    leadCount,
    workerCount,
    helperCount,
  };
}

export function resolveEffectivePanelSwarmSource(params: {
  readonly scopedSwarmMode: SwarmModeSummary | null | undefined;
  readonly confirmedSwarmMode?: SwarmModeSettings | SwarmModeSummary | null;
  readonly hasConfirmedSettings?: boolean;
  readonly fallbackSwarmMode?: SwarmModeSettings | SwarmModeSummary | null;
  readonly nowMs?: number;
}): SwarmModeSettings | SwarmModeSummary | null | undefined {
  // Always prefer confirmed settings state over a potentially stale workspace snapshot:
  // - confirmed disabled / expired / shortened immediately vetoes stale active snapshot;
  // - confirmed active / extended (e.g. 2h -> 6h when silent RPC fails) keeps Swarm & subscription active;
  // - when settings are confirmed (`hasConfirmedSettings: true`) and `confirmedSwarmMode` is omitted/null
  //   (e.g. after restoring defaults where `swarmMode` is `undefined`), return the canonical disabled
  //   default settings instead of falling back to a stale workspace snapshot (preventing stale summary
  //   flags like `swarmDispatchStyle` / `swarmEnforceDispatch` from leaking through as well).
  if (params.confirmedSwarmMode != null) {
    return params.confirmedSwarmMode;
  }
  if (params.hasConfirmedSettings === true) {
    return DEFAULT_SWARM_MODE_SETTINGS;
  }
  return params.scopedSwarmMode ?? params.fallbackSwarmMode;
}

/**
 * Computes the next finite Swarm expiry timestamp across active sources, preferring
 * strictly future deadlines (`> nowMs`) so an already-elapsed stale snapshot (e.g. old 2h)
 * never blocks scheduling a confirmed extended deadline (e.g. new 6h).
 */
export function resolveEarliestSwarmExpiryMs(
  sources: readonly (SwarmModeSettings | SwarmModeSummary | null | undefined)[],
  nowMs = Date.now(),
): number | null {
  let earliestFuture: number | null = null;
  let earliestExpired: number | null = null;
  for (const source of sources) {
    if (!source || source.enabled === false) continue;
    const view = deriveSwarmBannerView(source, nowMs);
    if (view.expiresAt !== null && Number.isFinite(view.expiresAt)) {
      if (view.expiresAt > nowMs) {
        if (earliestFuture === null || view.expiresAt < earliestFuture) {
          earliestFuture = view.expiresAt;
        }
      } else {
        if (earliestExpired === null || view.expiresAt < earliestExpired) {
          earliestExpired = view.expiresAt;
        }
      }
    }
  }
  return earliestFuture ?? earliestExpired;
}

export function isConfirmedTeamModeDisabledForScope(params: {
  readonly confirmedGlobalEnabled?: boolean | null;
  readonly confirmedWorkspaceEnabled?: boolean | null;
  readonly confirmedSessionEnabled?: boolean | null;
}): boolean {
  // Strictly aligns with shared/policy.ts:174: global Team Off ALWAYS takes precedence
  // and cannot be overridden by workspace On or session On.
  if (params.confirmedGlobalEnabled === false) {
    return true;
  }
  if (params.confirmedSessionEnabled === false) {
    return true;
  }
  if (params.confirmedSessionEnabled === true) {
    return false;
  }
  if (params.confirmedWorkspaceEnabled === false) {
    return true;
  }
  if (params.confirmedWorkspaceEnabled === true) {
    return false;
  }
  return false;
}

export interface SwarmUpdatesSubscriptionGateInput {
  readonly enabled: boolean;
  readonly swarmActive: boolean;
  readonly isPanelVisible: boolean;
  readonly workspaceId: string | null | undefined;
  readonly confirmedGlobalEnabled?: boolean | null;
  readonly confirmedWorkspaceEnabled?: boolean | null;
  readonly confirmedSessionEnabled?: boolean | null;
  readonly confirmedScopedTeamDisabled?: boolean | null;
  readonly confirmedSwarmMode?: SwarmModeSettings | SwarmModeSummary | null;
  readonly hasConfirmedSettings?: boolean;
  readonly nowMs?: number;
  readonly boardStatus?: WorkspaceSwarmBoardSummary["status"] | null;
  readonly swarmBoardStatus?: WorkspaceSwarmBoardSummary["status"] | null;
  readonly hasActiveSwarmBoard?: boolean;
}

export function shouldSubscribeSwarmUpdates(
  input: SwarmUpdatesSubscriptionGateInput,
): boolean {
  if (input.enabled !== true || input.isPanelVisible !== true) {
    return false;
  }
  if (
    input.confirmedScopedTeamDisabled === true ||
    isConfirmedTeamModeDisabledForScope({
      confirmedGlobalEnabled: input.confirmedGlobalEnabled,
      confirmedWorkspaceEnabled: input.confirmedWorkspaceEnabled,
      confirmedSessionEnabled: input.confirmedSessionEnabled,
    })
  ) {
    return false;
  }
  const effectiveSwarmActive =
    input.confirmedSwarmMode != null
      ? input.confirmedSwarmMode.enabled !== false &&
        deriveSwarmBannerView(
          input.confirmedSwarmMode,
          input.nowMs ?? Date.now(),
        ).active
      : input.hasConfirmedSettings === true
        ? false
        : input.swarmActive === true;
  const boardNeedsLiveUpdates =
    input.boardStatus === "active" || input.boardStatus === "draining";
  if (!effectiveSwarmActive && !boardNeedsLiveUpdates) {
    return false;
  }
  if (
    typeof input.workspaceId !== "string" ||
    input.workspaceId.trim().length === 0
  ) {
    return false;
  }
  return true;
}

export const SWARM_SCROLL_RECONCILE_WINDOW_MS = 600;
export const SWARM_SCROLL_TOP_PADDING_PX = 12;

export interface SwarmScrollReconciler {
  onOuterLayout(nextOuterY: number): number | null;
  jumpToRelativeOffset(relativeY: number): number;
  cancel(): void;
  getOuterY(): number;
  hasPending(): boolean;
}

/**
 * Reconciles out-of-order `onLayout` updates between an inner Swarm task list
 * and its outer section container inside `TeamPanel`'s `ScrollView`.
 *
 * When a task jump is consumed using a stale outer Y (e.g. `300`) and the outer
 * `<View onLayout>` arrives immediately afterwards with the updated Y (`550`),
 * `onOuterLayout` returns the corrected target scroll offset (`Math.max(0, nextOuterY + relativeY - 12)`).
 * Bounded by a single-shot `setTimeout` window and cancelled on manual scroll,
 * subsequent jump, or unmount (no periodic polling timers).
 */
export function createSwarmScrollReconciler(options?: {
  readonly windowMs?: number;
  readonly topPaddingPx?: number;
  readonly setTimer?: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}): SwarmScrollReconciler {
  const windowMs = Math.max(
    0,
    Math.trunc(options?.windowMs ?? SWARM_SCROLL_RECONCILE_WINDOW_MS),
  );
  const topPaddingPx = options?.topPaddingPx ?? SWARM_SCROLL_TOP_PADDING_PX;
  const scheduleTimer =
    options?.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const cancelTimer =
    options?.clearTimer ?? ((handle) => globalThis.clearTimeout(handle));

  let outerY = 0;
  let pending: { readonly relativeY: number; appliedOuterY: number } | null =
    null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingTimer = () => {
    if (timer !== null) {
      cancelTimer(timer);
      timer = null;
    }
  };

  const cancel = () => {
    clearPendingTimer();
    pending = null;
  };

  return {
    onOuterLayout(nextOuterY: number): number | null {
      outerY = nextOuterY;
      if (!pending || nextOuterY === pending.appliedOuterY) {
        return null;
      }
      pending.appliedOuterY = nextOuterY;
      return Math.max(0, nextOuterY + pending.relativeY - topPaddingPx);
    },
    jumpToRelativeOffset(relativeY: number): number {
      clearPendingTimer();
      const appliedOuterY = outerY;
      pending = { relativeY, appliedOuterY };
      timer = scheduleTimer(() => {
        timer = null;
        pending = null;
      }, windowMs);
      return Math.max(0, appliedOuterY + relativeY - topPaddingPx);
    },
    cancel,
    getOuterY() {
      return outerY;
    },
    hasPending() {
      return pending !== null;
    },
  };
}

export type HostTeamSettingsReadResult =
  | {
      readonly ok: true;
      readonly values: TeamSettingsValues;
      readonly fromCache: boolean;
    }
  | {
      readonly ok: false;
      readonly values: TeamSettingsValues;
    };

export interface HostTeamSettingsReader {
  read(
    readSettings: () => Promise<{ readonly status?: string; readonly values?: unknown }>,
  ): Promise<HostTeamSettingsReadResult>;
  getLastConfirmed(): TeamSettingsValues | null;
}

/**
 * Per-host Team settings reader (Wave 6B P2-3 / R2-P2-4).
 *
 * Each `contribute(client)` closure owns its own instance so Host A's confirmed
 * presets never leak into Host B. On a transient RPC failure:
 * - If this host previously succeeded, returns `{ ok: true, values: cached, fromCache: true }`.
 * - If this host has never confirmed settings, returns `{ ok: false, values: DEFAULT_TEAM_SETTINGS }`
 *   so callers can distinguish read failure from "no colliding preset".
 */
export function createHostTeamSettingsReader(): HostTeamSettingsReader {
  let lastConfirmed: TeamSettingsValues | null = null;
  return {
    async read(readSettings): Promise<HostTeamSettingsReadResult> {
      try {
        const result = await readSettings();
        if (result.status === "ready") {
          const parsed = teamSettingsSchema.safeParse(result.values ?? {});
          if (parsed.success) {
            lastConfirmed = parsed.data;
            return {
              ok: true,
              values: parsed.data,
              fromCache: false,
            };
          }
        }
      } catch {
        // Fall through to per-host cache or explicit failure result.
      }
      if (lastConfirmed !== null) {
        return {
          ok: true,
          values: lastConfirmed,
          fromCache: true,
        };
      }
      return {
        ok: false,
        values: DEFAULT_TEAM_SETTINGS,
      };
    },
    getLastConfirmed() {
      return lastConfirmed;
    },
  };
}

const UNAMBIGUOUS_NON_PRESET_SINGLE_WORDS = new Set([
  "status",
  "panel",
  "settings",
  "config",
  "on",
  "off",
  "auto",
  "default",
  "reset-overrides",
  "reset",
  "prune",
  "clean",
]);

/**
 * Returns true when `/team <args>` depends on the host's saved preset list to
 * disambiguate colliding bare aliases (`swarm-dashboard`, `dashboard`, `board`),
 * bare preset IDs, or `preset <id>` - and therefore MUST NOT fall back to
 * `DEFAULT_TEAM_SETTINGS` or stale cached settings (`fromCache: true`) when the
 * live host settings RPC fails.
 */
export function slashArgsRequireHostPresets(rawArgs: string): boolean {
  const trimmed = rawArgs.trim();
  if (!trimmed) return false;
  const tokens = trimmed.split(/\s+/);
  const head = tokens[0]!.toLowerCase();
  if (tokens.length === 1) {
    return !UNAMBIGUOUS_NON_PRESET_SINGLE_WORDS.has(head);
  }
  if (tokens.length === 2 && head === "preset") {
    return true;
  }
  return false;
}

export type WorkspaceLayoutMainPlacement =
  | { readonly type: "focused" }
  | { readonly type: "beside" }
  | { readonly type: "pane"; readonly paneId: string };

export interface WorkspaceLayoutDashboardController {
  open(
    target: {
      readonly panelId: string;
      readonly params?: Readonly<Record<string, string | number | undefined>>;
    },
    options?: {
      readonly placement?: WorkspaceLayoutMainPlacement;
      readonly intent?: "reveal" | "background" | "new";
    },
  ): unknown;
  get?: () => PluginWorkspaceLayoutState;
  move?: (
    tabId: string,
    placement: WorkspaceLayoutMainPlacement,
  ) => PluginTabLocation | void;
  focus?: (tabId: string) => void;
}

export type SwarmDashboardOpenErrorCode =
  | "explicit_root_unavailable"
  | "foreground_switch_failed";

export class SwarmDashboardOpenError extends Error {
  readonly code: SwarmDashboardOpenErrorCode;

  constructor(
    code: SwarmDashboardOpenErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = "SwarmDashboardOpenError";
    this.code = code;
  }
}

export interface CrossWorkspaceDashboardOpenInput {
  readonly target: {
    readonly rootCommanderId: string;
    readonly workspaceId: string | null;
  };
  readonly currentWorkspaceId: string;
  readonly currentAgentId?: string;
  readonly currentWorkspaceLayout:
    | WorkspaceLayoutDashboardController
    | undefined;
  readonly getWorkspaceLayout?: (
    workspaceId: string,
  ) => WorkspaceLayoutDashboardController | undefined;
  readonly openPanelOnClient?: (
    panelId: string,
    options: {
      readonly workspaceId: string;
      readonly agentId?: string;
      readonly location?: "workspace" | "explorer";
    },
  ) => void;
  /**
   * Command-level `openPanel(panelId, { location: "workspace" })` from Paseo's
   * agent command context. Only reads `location` (always opens the current
   * session in the current workspace), so it is ONLY invoked when
   * `target.rootCommanderId === currentAgentId` and
   * `targetWorkspaceId === currentWorkspaceId`.
   */
  readonly openCurrentSessionPanel?: (
    panelId: string,
    options: { readonly location: "workspace" },
  ) => void;
  /**
   * Optional explicit-Root-capable fallback for custom/legacy callers.
   */
  readonly openPanelFallback?: (
    panelId: string,
    target?: {
      readonly rootCommanderId: string;
      readonly workspaceId: string | null;
    },
  ) => void;
  readonly navigation?: {
    readonly openWorkspace?: (input: {
      readonly workspaceId: string;
      readonly focusHost?: boolean;
    }) => void;
  };
  readonly panelId: string;
  readonly openFailedMessage?: string;
}

function isMatchingDashboardTab(
  tab: PluginWorkspaceLayoutState["tabs"][number],
  panelId: string,
  rootCommanderId: string,
): boolean {
  const matchesPanel =
    tab.panelId === panelId || tab.panelId.endsWith(`/${panelId}`);
  if (!matchesPanel) return false;
  const tabAgentId =
    typeof tab.params?.agentId === "string"
      ? tab.params.agentId.trim()
      : typeof tab.params?.rootCommanderId === "string"
        ? tab.params.rootCommanderId.trim()
        : "";
  return tabAgentId === rootCommanderId;
}

export const PASEO_DESKTOP_SPLIT_MIN_WIDTH = 600;

export type ComposerSwarmRootResolutionResult =
  | {
      readonly status: "resolved";
      readonly target: ComposerSwarmPillPressTarget | null;
    }
  | { readonly status: "error" };

export type ComposerSwarmPillResolutionStatus =
  | "idle"
  | "loading"
  | "ready"
  | "error";

export interface ComposerSwarmPillResolvedTargetCache {
  readonly key: string;
  readonly status: "ready" | "error";
  readonly target: ComposerSwarmPillPressTarget | null;
}

export interface SwarmDashboardWindowRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SwarmDashboardPresenceEntry {
  readonly workspaceId: string;
  readonly tabId: string | null;
  readonly rootCommanderId: string;
  readonly rect: SwarmDashboardWindowRect | null;
}

export interface SwarmDashboardPresenceRegistry {
  upsert(instanceId: string, entry: SwarmDashboardPresenceEntry): void;
  remove(instanceId: string): void;
  getWorkspaceEntries(
    workspaceId: string,
  ): readonly SwarmDashboardPresenceEntry[];
  subscribe(listener: () => void): () => void;
  clear(): void;
}

const EMPTY_SWARM_DASHBOARD_PRESENCE_ENTRIES: readonly SwarmDashboardPresenceEntry[] =
  Object.freeze([]);

function areWindowRectsEqual(
  a: SwarmDashboardWindowRect | null,
  b: SwarmDashboardWindowRect | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height
  );
}

function arePresenceEntriesEqual(
  a: SwarmDashboardPresenceEntry,
  b: SwarmDashboardPresenceEntry,
): boolean {
  return (
    a.workspaceId === b.workspaceId &&
    a.tabId === b.tabId &&
    a.rootCommanderId === b.rootCommanderId &&
    areWindowRectsEqual(a.rect, b.rect)
  );
}

export function createSwarmDashboardPresenceRegistry(): SwarmDashboardPresenceRegistry {
  const entries = new Map<string, SwarmDashboardPresenceEntry>();
  const cachedByWorkspace = new Map<
    string,
    readonly SwarmDashboardPresenceEntry[]
  >();
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    upsert(instanceId: string, entry: SwarmDashboardPresenceEntry): void {
      const normalizedEntry: SwarmDashboardPresenceEntry = {
        workspaceId: entry.workspaceId.trim(),
        tabId: entry.tabId?.trim() || null,
        rootCommanderId: entry.rootCommanderId.trim(),
        rect: entry.rect,
      };
      const prev = entries.get(instanceId);
      if (prev && arePresenceEntriesEqual(prev, normalizedEntry)) {
        return;
      }
      entries.set(instanceId, normalizedEntry);
      if (prev) {
        cachedByWorkspace.delete(prev.workspaceId);
      }
      cachedByWorkspace.delete(normalizedEntry.workspaceId);
      notify();
    },

    remove(instanceId: string): void {
      const prev = entries.get(instanceId);
      if (!prev) {
        return;
      }
      entries.delete(instanceId);
      cachedByWorkspace.delete(prev.workspaceId);
      notify();
    },

    getWorkspaceEntries(
      workspaceId: string,
    ): readonly SwarmDashboardPresenceEntry[] {
      const normalizedWorkspaceId = workspaceId.trim();
      if (!normalizedWorkspaceId) {
        return EMPTY_SWARM_DASHBOARD_PRESENCE_ENTRIES;
      }
      const cached = cachedByWorkspace.get(normalizedWorkspaceId);
      if (cached) {
        return cached;
      }
      const list: SwarmDashboardPresenceEntry[] = [];
      for (const entry of entries.values()) {
        if (entry.workspaceId === normalizedWorkspaceId) {
          list.push(entry);
        }
      }
      const snapshot =
        list.length === 0
          ? EMPTY_SWARM_DASHBOARD_PRESENCE_ENTRIES
          : Object.freeze(list);
      cachedByWorkspace.set(normalizedWorkspaceId, snapshot);
      return snapshot;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    clear(): void {
      if (entries.size === 0 && cachedByWorkspace.size === 0) {
        return;
      }
      entries.clear();
      cachedByWorkspace.clear();
      notify();
    },
  };
}

export function isPositiveWindowRect(
  rect: SwarmDashboardWindowRect | null | undefined,
): rect is SwarmDashboardWindowRect {
  return (
    rect !== null &&
    rect !== undefined &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

export function isSwarmDashboardVisiblyRightOfComposer(params: {
  readonly dashboardRect: SwarmDashboardWindowRect | null | undefined;
  readonly pillRect: SwarmDashboardWindowRect | null | undefined;
}): boolean {
  if (
    !isPositiveWindowRect(params.dashboardRect) ||
    !isPositiveWindowRect(params.pillRect)
  ) {
    return false;
  }
  const dash = params.dashboardRect;
  const pill = params.pillRect;
  const isStrictlyToRight =
    dash.x > pill.x && dash.x >= pill.x + pill.width - 2;
  const baselineY = pill.y + pill.height;
  const overlapsVertically =
    dash.y <= baselineY && dash.y + dash.height >= baselineY;
  return isStrictlyToRight && overlapsVertically;
}

export function buildComposerSwarmPillPolicySignature(
  settings: {
    readonly enabled?: boolean;
    readonly autoApplyToNewTopLevelAgents?: boolean;
    readonly defaultPresetId?: string;
    readonly workspaceOverrides?: Readonly<
      Record<
        string,
        {
          readonly enabled?: boolean;
          readonly presetId?: string;
        }
      >
    >;
    readonly excludedDirectories?: readonly string[];
  },
  workspaceId: string,
  agentCwd?: string | null,
): string {
  const overrides = settings.workspaceOverrides;
  const normalizedWorkspaceId = workspaceId.trim();
  const hasDirectWorkspaceOverride =
    overrides !== undefined &&
    workspaceId.length > 0 &&
    Object.prototype.hasOwnProperty.call(overrides, workspaceId);
  const hasTrimmedWorkspaceOverride =
    !hasDirectWorkspaceOverride &&
    overrides !== undefined &&
    normalizedWorkspaceId.length > 0 &&
    Object.prototype.hasOwnProperty.call(overrides, normalizedWorkspaceId);

  let workspaceOverrideSig: string;
  if (hasDirectWorkspaceOverride || hasTrimmedWorkspaceOverride) {
    const exactOverride = hasDirectWorkspaceOverride
      ? overrides![workspaceId]
      : overrides![normalizedWorkspaceId];
    const overrideEnabled =
      exactOverride?.enabled === undefined
        ? ""
        : exactOverride.enabled
          ? "1"
          : "0";
    const overridePreset = exactOverride?.presetId?.trim() ?? "";
    workspaceOverrideSig = `exact:${overrideEnabled}:${overridePreset}`;
  } else {
    const serializedOverrides = overrides
      ? Object.entries(overrides)
          .map(([rawKey, entry]) => {
            const key = rawKey.trim();
            const entryEnabled =
              entry?.enabled === undefined ? "" : entry.enabled ? "1" : "0";
            const entryPreset = entry?.presetId?.trim() ?? "";
            return `${key}=${entryEnabled}:${entryPreset}`;
          })
          .join("\u001f")
      : "";
    workspaceOverrideSig = `path:${agentCwd?.trim() ?? ""}:${serializedOverrides}`;
  }

  const excludedDirs = Array.isArray(settings.excludedDirectories)
    ? settings.excludedDirectories
        .map((dir) => (typeof dir === "string" ? dir.trim() : ""))
        .filter(Boolean)
        .sort()
        .join("\u001f")
    : "";
  return [
    settings.enabled === undefined ? "" : settings.enabled ? "1" : "0",
    settings.autoApplyToNewTopLevelAgents === undefined
      ? ""
      : settings.autoApplyToNewTopLevelAgents
        ? "1"
        : "0",
    settings.defaultPresetId?.trim() ?? "",
    workspaceOverrideSig,
    excludedDirs,
  ].join("|");
}

export function buildComposerSwarmPillTargetCacheKey(params: {
  readonly workspaceId: string;
  readonly agentId: string;
  readonly agentCwd?: string | null;
  readonly swarmActive?: boolean;
  readonly verifiedRootCommanderIds?: readonly string[];
  readonly sessionIdentitySignature?: string | null;
  readonly teamPolicySignature?: string | null;
}): string {
  const normalizedRoots = normalizeVerifiedSwarmRootIds(
    params.verifiedRootCommanderIds,
  )
    .slice()
    .sort()
    .join(",");
  const swarmFlag =
    params.swarmActive === undefined
      ? ""
      : params.swarmActive
        ? "1"
        : "0";
  const sessionSig = params.sessionIdentitySignature?.trim() ?? "";
  const policySig = params.teamPolicySignature?.trim() ?? "";
  return `${params.workspaceId.trim()}|${params.agentId.trim()}|${params.agentCwd?.trim() ?? ""}|${swarmFlag}|${normalizedRoots}|${sessionSig}|${policySig}`;
}

export function shouldCommitSwarmPillTargetResolution(params: {
  readonly mounted: boolean;
  readonly requestSeq: number;
  readonly latestSeq: number;
  readonly requestCacheKey: string;
  readonly currentCacheKey: string;
}): boolean {
  return (
    params.mounted &&
    params.requestSeq === params.latestSeq &&
    params.requestCacheKey === params.currentCacheKey
  );
}

export function listConfirmedRightSideSwarmDashboardRootIds(params: {
  readonly layoutState: PluginWorkspaceLayoutState | null | undefined;
  readonly panelId: string;
  readonly workspaceId: string;
  readonly currentAgentId: string;
  readonly supportsDesktopSplitPanes: boolean;
  readonly presenceEntries: readonly SwarmDashboardPresenceEntry[];
  readonly pillRect: SwarmDashboardWindowRect | null | undefined;
  readonly pillWindowWidth?: number;
  readonly pillWindowHeight?: number;
  readonly currentWindowWidth?: number;
  readonly currentWindowHeight?: number;
}): readonly string[] {
  if (!params.supportsDesktopSplitPanes) {
    return [];
  }
  if (
    params.currentWindowWidth !== undefined &&
    params.pillWindowWidth !== undefined &&
    params.currentWindowWidth !== params.pillWindowWidth
  ) {
    return [];
  }
  if (
    params.currentWindowHeight !== undefined &&
    params.pillWindowHeight !== undefined &&
    params.currentWindowHeight !== params.pillWindowHeight
  ) {
    return [];
  }
  if (!isPositiveWindowRect(params.pillRect)) {
    return [];
  }
  if (
    !params.layoutState ||
    !Array.isArray(params.layoutState.tabs) ||
    !Array.isArray(params.layoutState.panes) ||
    params.presenceEntries.length === 0
  ) {
    return [];
  }

  const mainPanes = params.layoutState.panes.filter(
    (pane) => pane.kind === "main",
  );
  if (mainPanes.length < 2) {
    return [];
  }

  const normalizedCurrentAgentId = params.currentAgentId.trim();
  let chatPaneId: string | null = null;
  if (normalizedCurrentAgentId) {
    const chatTab = params.layoutState.tabs.find(
      (tab) =>
        tab.panelId === "paseo/agent" &&
        typeof tab.params?.agentId === "string" &&
        tab.params.agentId.trim() === normalizedCurrentAgentId &&
        tab.paneId !== null,
    );
    if (chatTab) {
      chatPaneId = chatTab.paneId;
    }
  }
  if (chatPaneId === null) {
    chatPaneId = params.layoutState.focusedPaneId ?? null;
  }

  const activeNonChatMainPanes = new Map<string, string>();
  for (const pane of mainPanes) {
    if (pane.id === chatPaneId || !pane.activeTabId) {
      continue;
    }
    activeNonChatMainPanes.set(pane.id, pane.activeTabId);
  }
  if (activeNonChatMainPanes.size === 0) {
    return [];
  }

  const normalizedWorkspaceId = params.workspaceId.trim();
  const candidates: Array<{
    readonly rootCommanderId: string;
    readonly x: number;
    readonly right: number;
  }> = [];

  for (const tab of params.layoutState.tabs) {
    if (
      tab.paneId === null ||
      activeNonChatMainPanes.get(tab.paneId) !== tab.id
    ) {
      continue;
    }
    const matchesPanel =
      tab.panelId === params.panelId ||
      tab.panelId.endsWith(`/${params.panelId}`);
    if (!matchesPanel) {
      continue;
    }
    const tabRootId =
      typeof tab.params?.agentId === "string"
        ? tab.params.agentId.trim()
        : typeof tab.params?.rootCommanderId === "string"
          ? tab.params.rootCommanderId.trim()
          : "";
    if (!tabRootId) {
      continue;
    }

    for (const entry of params.presenceEntries) {
      if (entry.workspaceId.trim() !== normalizedWorkspaceId) {
        continue;
      }
      if (entry.rootCommanderId.trim() !== tabRootId) {
        continue;
      }
      if (entry.tabId !== null && entry.tabId.trim() !== tab.id) {
        continue;
      }
      if (
        !isSwarmDashboardVisiblyRightOfComposer({
          dashboardRect: entry.rect,
          pillRect: params.pillRect,
        })
      ) {
        continue;
      }
      const rect = entry.rect!;
      candidates.push({
        rootCommanderId: tabRootId,
        x: rect.x,
        right: rect.x + rect.width,
      });
    }
  }

  if (candidates.length === 0) {
    return [];
  }

  let bestX = -Infinity;
  let bestRight = -Infinity;
  for (const candidate of candidates) {
    if (
      candidate.x > bestX ||
      (candidate.x === bestX && candidate.right > bestRight)
    ) {
      bestX = candidate.x;
      bestRight = candidate.right;
    }
  }

  const confirmedRootIds: string[] = [];
  for (const candidate of candidates) {
    if (
      candidate.x === bestX &&
      candidate.right === bestRight &&
      !confirmedRootIds.includes(candidate.rootCommanderId)
    ) {
      confirmedRootIds.push(candidate.rootCommanderId);
    }
  }

  return confirmedRootIds;
}

export function listVisibleRightSideSwarmDashboardRootIds(
  layoutState: PluginWorkspaceLayoutState | null | undefined,
  params: {
    readonly panelId: string;
    readonly currentAgentId: string;
    readonly supportsDesktopSplitPanes: boolean;
  },
): readonly string[] {
  if (!params.supportsDesktopSplitPanes) {
    return [];
  }
  if (
    !layoutState ||
    !Array.isArray(layoutState.tabs) ||
    !Array.isArray(layoutState.panes)
  ) {
    return [];
  }

  const mainPanes = layoutState.panes.filter((pane) => pane.kind === "main");
  if (mainPanes.length < 2) {
    return [];
  }
  const rightmostMainPane = mainPanes[mainPanes.length - 1]!;
  if (!rightmostMainPane.activeTabId) {
    return [];
  }

  const normalizedCurrentAgentId = params.currentAgentId.trim();
  let chatPaneId: string | null = null;
  if (normalizedCurrentAgentId) {
    const chatTab = layoutState.tabs.find(
      (tab) =>
        tab.panelId === "paseo/agent" &&
        typeof tab.params?.agentId === "string" &&
        tab.params.agentId.trim() === normalizedCurrentAgentId &&
        tab.paneId !== null,
    );
    if (chatTab) {
      chatPaneId = chatTab.paneId;
    }
  }
  if (chatPaneId === null) {
    chatPaneId = layoutState.focusedPaneId ?? null;
  }
  if (chatPaneId === rightmostMainPane.id) {
    return [];
  }

  const visibleRootIds: string[] = [];
  for (const tab of layoutState.tabs) {
    if (
      tab.paneId !== rightmostMainPane.id ||
      tab.id !== rightmostMainPane.activeTabId
    ) {
      continue;
    }
    const matchesPanel =
      tab.panelId === params.panelId ||
      tab.panelId.endsWith(`/${params.panelId}`);
    if (!matchesPanel) {
      continue;
    }
    const tabRootId =
      typeof tab.params?.agentId === "string"
        ? tab.params.agentId.trim()
        : typeof tab.params?.rootCommanderId === "string"
          ? tab.params.rootCommanderId.trim()
          : "";
    if (tabRootId && !visibleRootIds.includes(tabRootId)) {
      visibleRootIds.push(tabRootId);
    }
  }
  return visibleRootIds;
}

export function shouldHideComposerSwarmPillForRightDashboard(params: {
  readonly visible: boolean;
  readonly swarmActive: boolean;
  readonly verifiedRootCommanderIds: readonly string[];
  readonly currentWorkspaceId: string;
  readonly currentTargetKey: string;
  readonly visibleRightDashboardRootIds: readonly string[];
  readonly resolvedTargetCache: ComposerSwarmPillResolvedTargetCache | null;
  readonly resolutionStatus?: ComposerSwarmPillResolutionStatus;
}): boolean {
  if (!params.visible || params.visibleRightDashboardRootIds.length === 0) {
    return false;
  }
  if (
    params.resolutionStatus !== undefined &&
    params.resolutionStatus !== "ready"
  ) {
    return false;
  }
  const cache = params.resolvedTargetCache;
  if (
    !cache ||
    cache.status !== "ready" ||
    cache.key !== params.currentTargetKey
  ) {
    return false;
  }
  const outcome = resolveComposerSwarmPillClickOutcome({
    swarmActive: params.swarmActive,
    resolvedTarget: cache.target,
    verifiedRootCommanderIds: params.verifiedRootCommanderIds,
    currentWorkspaceId: params.currentWorkspaceId,
  });
  if (outcome.action !== "open") {
    return false;
  }
  const normalizedCurrentWorkspaceId = params.currentWorkspaceId.trim();
  const targetWorkspaceId = outcome.target.workspaceId?.trim() || "";
  if (
    !normalizedCurrentWorkspaceId ||
    !targetWorkspaceId ||
    targetWorkspaceId !== normalizedCurrentWorkspaceId
  ) {
    return false;
  }
  return params.visibleRightDashboardRootIds.includes(
    outcome.target.rootCommanderId.trim(),
  );
}

export function isSwarmDashboardVisibleInMainPane(
  layoutState: PluginWorkspaceLayoutState | null | undefined,
  params: {
    readonly panelId: string;
    readonly agentId: string;
    readonly verifiedRootCommanderIds: readonly string[];
    readonly supportsDesktopSplitPanes?: boolean;
    readonly currentWorkspaceId?: string;
    readonly swarmActive?: boolean;
    readonly resolvedTarget?: ComposerSwarmPillPressTarget | null;
    readonly hasResolvedTarget?: boolean;
  },
): boolean {
  const visibleRightIds = listVisibleRightSideSwarmDashboardRootIds(
    layoutState,
    {
      panelId: params.panelId,
      currentAgentId: params.agentId,
      supportsDesktopSplitPanes: params.supportsDesktopSplitPanes ?? true,
    },
  );
  if (visibleRightIds.length === 0) {
    return false;
  }

  if (params.hasResolvedTarget || params.resolvedTarget !== undefined) {
    const workspaceId = params.currentWorkspaceId?.trim() ?? "";
    const key = buildComposerSwarmPillTargetCacheKey({
      workspaceId,
      agentId: params.agentId,
    });
    return shouldHideComposerSwarmPillForRightDashboard({
      visible: true,
      swarmActive: params.swarmActive ?? true,
      verifiedRootCommanderIds: params.verifiedRootCommanderIds,
      currentWorkspaceId: workspaceId,
      currentTargetKey: key,
      visibleRightDashboardRootIds: visibleRightIds,
      resolvedTargetCache: {
        key,
        status: "ready",
        target: params.resolvedTarget ?? null,
      },
    });
  }

  const currentAgentId = params.agentId.trim();
  const roots = params.verifiedRootCommanderIds
    .map((id) => id.trim())
    .filter(Boolean);

  let targetRootId: string | null = null;
  if (currentAgentId && roots.includes(currentAgentId)) {
    targetRootId = currentAgentId;
  } else if (roots.length === 1) {
    targetRootId = roots[0]!;
  } else if (roots.length === 0) {
    targetRootId = currentAgentId || null;
  } else {
    return false;
  }
  if (!targetRootId) {
    return false;
  }
  return visibleRightIds.includes(targetRootId);
}

function resolveMainPanePlacementFromState(
  state: PluginWorkspaceLayoutState | null | undefined,
): WorkspaceLayoutMainPlacement {
  if (!state || !Array.isArray(state.panes) || state.panes.length === 0) {
    return { type: "focused" };
  }
  const mainPanes = state.panes.filter((pane) => pane.kind === "main");
  if (mainPanes.length === 0) {
    return { type: "focused" };
  }
  if (state.focusedPaneId) {
    const focusedMain = mainPanes.find(
      (pane) => pane.id === state.focusedPaneId,
    );
    if (focusedMain) {
      return { type: "pane", paneId: focusedMain.id };
    }
  }
  return { type: "pane", paneId: mainPanes[0]!.id };
}

function openDashboardInMainWorkspacePane(
  layout: WorkspaceLayoutDashboardController,
  panelId: string,
  rootCommanderId: string,
): void {
  const state =
    typeof layout.get === "function" ? layout.get() : undefined;
  const mainPlacement = resolveMainPanePlacementFromState(state);
  const besidePlacement: WorkspaceLayoutMainPlacement = { type: "beside" };

  if (state && Array.isArray(state.tabs)) {
    const existingTab = state.tabs.find((tab) =>
      isMatchingDashboardTab(tab, panelId, rootCommanderId),
    );
    if (existingTab) {
      const paneById = new Map(state.panes.map((pane) => [pane.id, pane]));
      const currentPane = existingTab.paneId
        ? paneById.get(existingTab.paneId)
        : undefined;
      const mainPanes = state.panes.filter((pane) => pane.kind === "main");
      const rightmostMainPane =
        mainPanes.length >= 2 ? mainPanes[mainPanes.length - 1] : undefined;
      const inIndependentRightMainPane =
        currentPane?.kind === "main" &&
        rightmostMainPane !== undefined &&
        currentPane.id === rightmostMainPane.id;
      const inExplorerPane =
        currentPane?.kind === "explorer" ||
        (existingTab.paneId !== null &&
          currentPane === undefined &&
          mainPlacement.type === "pane");
      const buriedInFocusedMainPane =
        !inIndependentRightMainPane &&
        currentPane?.kind === "main" &&
        Boolean(state.focusedPaneId) &&
        currentPane.id === state.focusedPaneId &&
        existingTab.id !== state.focusedTabId;

      if (inExplorerPane || buriedInFocusedMainPane) {
        if (typeof layout.move === "function") {
          let needsMainFallback = false;
          try {
            const moved = layout.move(existingTab.id, besidePlacement);
            if (inExplorerPane && moved && typeof moved === "object" && "paneId" in moved) {
              const movedPaneId = moved.paneId;
              const latestState =
                typeof layout.get === "function" ? layout.get() : state;
              const latestPane = movedPaneId
                ? latestState?.panes.find((pane) => pane.id === movedPaneId)
                : undefined;
              needsMainFallback =
                movedPaneId === existingTab.paneId ||
                movedPaneId === null ||
                (latestPane !== undefined && latestPane.kind !== "main");
            }
          } catch {
            needsMainFallback = true;
          }
          if (needsMainFallback) {
            try {
              layout.move(existingTab.id, mainPlacement);
            } catch {
              // Ignore fallback move errors and still focus the existing tab.
            }
          }
          layout.focus?.(existingTab.id);
          return;
        }
        if (!inExplorerPane && typeof layout.focus === "function") {
          layout.focus(existingTab.id);
          return;
        }
      } else if (
        existingTab.paneId === null ||
        currentPane?.kind === "main"
      ) {
        if (typeof layout.focus === "function") {
          layout.focus(existingTab.id);
          return;
        }
      }
    }
  }

  const target = {
    panelId,
    params: { agentId: rootCommanderId },
  };
  try {
    layout.open(target, { placement: besidePlacement, intent: "reveal" });
  } catch {
    layout.open(target, { placement: mainPlacement, intent: "reveal" });
  }
}

/**
 * Opens the Swarm Dashboard for a resolved Root target beside the focused
 * workspace pane (with automatic fallback to a main workspace pane, never
 * Explorer) (Wave 6B P2-2 / R2-P2-3 / v0.19.1 P1-5).
 *
 * - Defaults to `{ placement: { type: "beside" }, intent: "reveal" }` so desktop
 *   hosts split/reuse the right-hand side pane without covering the commander
 *   conversation, falling back to `resolveMainPanePlacementFromState(state)` if
 *   the host rejects `"beside"`.
 * - When a matching dashboard tab is already open in Explorer or buried as an
 *   inactive tab inside the currently focused main pane, moves it via
 *   `workspaceLayout.move(tabId, { type: "beside" })` (with main-pane fallback)
 *   and focuses it; if it is already in a separate main pane, mobile sheet, or
 *   already focused, only focuses it without moving.
 * - Cross-workspace (`targetWorkspaceId !== currentWorkspaceId`): opens in
 *   Root's workspace and switches foreground via `navigation.openWorkspace` or
 *   `client.openPanel(..., { workspaceId, agentId: rootCommanderId, location: "workspace" })`.
 * - Fallback paths always receive the resolved `target` (never the child's `agentId`).
 */
export function openSwarmDashboardForRootTarget(
  input: CrossWorkspaceDashboardOpenInput,
): void {
  const targetWorkspaceId =
    input.target.workspaceId?.trim() || input.currentWorkspaceId;
  const isCrossWorkspace =
    Boolean(targetWorkspaceId) &&
    targetWorkspaceId !== input.currentWorkspaceId;
  const normalizedCurrentAgentId = input.currentAgentId?.trim() || "";
  const isSameSession =
    normalizedCurrentAgentId !== "" &&
    input.target.rootCommanderId === normalizedCurrentAgentId;
  const canUseCurrentSessionFallback = !isCrossWorkspace && isSameSession;
  const failedMessage =
    input.openFailedMessage?.trim() ||
    "Unable to open the team commander's Swarm Dashboard from this session.";

  const tryOpenOnClient = ():
    | { readonly ok: true }
    | { readonly ok: false; readonly error?: unknown } => {
    if (typeof input.openPanelOnClient !== "function") {
      return { ok: false };
    }
    try {
      input.openPanelOnClient(input.panelId, {
        workspaceId: targetWorkspaceId,
        agentId: input.target.rootCommanderId,
        location: "workspace",
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    }
  };

  if (isCrossWorkspace) {
    let openedInTargetLayout = false;
    let layoutOrNavError: unknown = undefined;
    try {
      const targetLayout = input.getWorkspaceLayout?.(targetWorkspaceId);
      if (targetLayout && typeof targetLayout.open === "function") {
        openDashboardInMainWorkspacePane(
          targetLayout,
          input.panelId,
          input.target.rootCommanderId,
        );
        openedInTargetLayout = true;
        if (typeof input.navigation?.openWorkspace === "function") {
          input.navigation.openWorkspace({ workspaceId: targetWorkspaceId });
          return;
        }
      }
    } catch (error) {
      layoutOrNavError = error;
    }

    const clientResult = tryOpenOnClient();
    if (clientResult.ok) {
      return;
    }

    let fallbackError: unknown = undefined;
    if (typeof input.openPanelFallback === "function") {
      try {
        input.openPanelFallback(input.panelId, {
          rootCommanderId: input.target.rootCommanderId,
          workspaceId: targetWorkspaceId,
        });
        return;
      } catch (error) {
        if (error instanceof SwarmDashboardOpenError) {
          throw error;
        }
        fallbackError = error;
      }
    }

    throw new SwarmDashboardOpenError(
      openedInTargetLayout
        ? "foreground_switch_failed"
        : "explicit_root_unavailable",
      failedMessage,
      { cause: fallbackError ?? clientResult.error ?? layoutOrNavError },
    );
  }

  let sameWorkspaceLayoutError: unknown = undefined;
  if (
    input.currentWorkspaceLayout &&
    typeof input.currentWorkspaceLayout.open === "function"
  ) {
    try {
      openDashboardInMainWorkspacePane(
        input.currentWorkspaceLayout,
        input.panelId,
        input.target.rootCommanderId,
      );
      return;
    } catch (error) {
      sameWorkspaceLayoutError = error;
    }
  }

  const clientResult = tryOpenOnClient();
  if (clientResult.ok) {
    return;
  }

  let fallbackError: unknown = undefined;
  if (typeof input.openPanelFallback === "function") {
    try {
      input.openPanelFallback(input.panelId, {
        rootCommanderId: input.target.rootCommanderId,
        workspaceId: targetWorkspaceId || null,
      });
      return;
    } catch (error) {
      if (error instanceof SwarmDashboardOpenError) {
        throw error;
      }
      fallbackError = error;
    }
  }

  let currentSessionError: unknown = undefined;
  if (
    canUseCurrentSessionFallback &&
    typeof input.openCurrentSessionPanel === "function"
  ) {
    try {
      input.openCurrentSessionPanel(input.panelId, { location: "workspace" });
      return;
    } catch (error) {
      if (error instanceof SwarmDashboardOpenError) {
        throw error;
      }
      currentSessionError = error;
    }
  }

  throw new SwarmDashboardOpenError(
    "explicit_root_unavailable",
    failedMessage,
    {
      cause:
        currentSessionError ??
        fallbackError ??
        clientResult.error ??
        sameWorkspaceLayoutError,
    },
  );
}

export type SwarmWatchdogBannerSeverity = "none" | "warn" | "error";

export interface SwarmWatchdogBannerView {
  readonly visible: boolean;
  readonly severity: SwarmWatchdogBannerSeverity;
  readonly warningCount: number;
  readonly errorCount: number;
  readonly bottleneck: SwarmBottleneckReason;
  readonly recommendedAction: SwarmWatchdogSummary["recommendedAction"];
  readonly topWarnings: readonly SwarmWatchdogWarning[];
  readonly hasSnapshotCorrupt: boolean;
}

const WATCHDOG_SEVERITY_PRIORITY: Readonly<
  Record<SwarmWatchdogWarning["severity"], number>
> = {
  error: 0,
  warn: 1,
  info: 2,
};

export function deriveSwarmWatchdogBanner(
  watchdog: SwarmWatchdogSummary | null | undefined,
): SwarmWatchdogBannerView {
  if (!watchdog) {
    return {
      visible: false,
      severity: "none",
      warningCount: 0,
      errorCount: 0,
      bottleneck: "none",
      recommendedAction: "none",
      topWarnings: [],
      hasSnapshotCorrupt: false,
    };
  }
  const warningCount = Math.max(0, Math.trunc(watchdog.warningCount));
  const errorCount = Math.max(0, Math.trunc(watchdog.errorCount));
  const bottleneck = watchdog.bottleneckReason;
  const hasSnapshotCorrupt =
    bottleneck === "snapshot_corrupt" ||
    watchdog.warnings.some((item) => item.kind === "snapshot_corrupt");
  const severity: SwarmWatchdogBannerSeverity =
    errorCount > 0 || hasSnapshotCorrupt
      ? "error"
      : warningCount > 0
        ? "warn"
        : "none";
  const topWarnings = [...watchdog.warnings]
    .sort((a, b) => {
      const sevDiff =
        (WATCHDOG_SEVERITY_PRIORITY[a.severity] ?? 9) -
        (WATCHDOG_SEVERITY_PRIORITY[b.severity] ?? 9);
      if (sevDiff !== 0) return sevDiff;
      const elapsedDiff = b.elapsedMs - a.elapsedMs;
      if (elapsedDiff !== 0) return elapsedDiff;
      return a.id.localeCompare(b.id);
    })
    .slice(0, 3);
  const visible =
    severity !== "none" ||
    bottleneck !== "none" ||
    topWarnings.length > 0;
  return {
    visible,
    severity,
    warningCount,
    errorCount,
    bottleneck,
    recommendedAction: watchdog.recommendedAction,
    topWarnings,
    hasSnapshotCorrupt,
  };
}

export interface SwarmAuthoritativeCapacityView {
  readonly source: "authoritative" | "fallback";
  readonly isEstimated: boolean;
  readonly capacityKnown: boolean;
  readonly totalCap: number | null;
  readonly totalRunning: number;
  readonly totalStandby: number;
  readonly totalReserved: number | null;
  readonly totalPendingWakeup: number | null;
  readonly totalAvailableSlots: number;
  readonly overSubscribed: boolean;
  readonly overSubscribedBy: number;
  readonly byRole: Readonly<
    Record<string, SwarmAuthoritativeCapacity["byRole"][string]>
  >;
}

export function deriveSwarmAuthoritativeCapacityView(
  board: Pick<WorkspaceSwarmBoardSummary, "authoritativeCapacity"> | null | undefined,
  fallbackCapacity?: SwarmCapacitySummary | null,
): SwarmAuthoritativeCapacityView | null {
  const authoritative = board?.authoritativeCapacity;
  if (authoritative) {
    const overSubscribedBy = Math.max(
      0,
      Math.trunc(authoritative.overSubscribedBy),
    );
    const totalCap =
      typeof authoritative.totalCap === "number" &&
      Number.isFinite(authoritative.totalCap) &&
      authoritative.totalCap > 0
        ? Math.trunc(authoritative.totalCap)
        : null;
    return {
      source: "authoritative",
      isEstimated: false,
      capacityKnown: authoritative.capacityKnown,
      totalCap,
      totalRunning: Math.max(0, Math.trunc(authoritative.totalRunning)),
      totalStandby: Math.max(0, Math.trunc(authoritative.totalStandby)),
      totalReserved: Math.max(0, Math.trunc(authoritative.totalReserved)),
      totalPendingWakeup: Math.max(
        0,
        Math.trunc(authoritative.totalPendingWakeup),
      ),
      totalAvailableSlots: Math.max(
        0,
        Math.trunc(authoritative.totalAvailableSlots),
      ),
      overSubscribed: overSubscribedBy > 0,
      overSubscribedBy,
      byRole: authoritative.byRole,
    };
  }
  if (!fallbackCapacity) {
    return null;
  }
  const totalRunning = Math.max(0, Math.trunc(fallbackCapacity.totalRunning));
  const totalStandby = Math.max(0, Math.trunc(fallbackCapacity.totalIdle));
  const totalCap = fallbackCapacity.totalCap;
  const isAuthoritativeSummary = fallbackCapacity.authoritative === true;
  if (isAuthoritativeSummary) {
    const totalReserved =
      fallbackCapacity.reservedCount !== undefined
        ? Math.max(0, Math.trunc(fallbackCapacity.reservedCount))
        : null;
    const totalPendingWakeup =
      fallbackCapacity.pendingWakeupCount !== undefined
        ? Math.max(0, Math.trunc(fallbackCapacity.pendingWakeupCount))
        : null;
    const overSubscribedBy = fallbackCapacity.capacityKnown
      ? Math.max(
          0,
          totalRunning +
            (totalReserved ?? 0) +
            (totalPendingWakeup ?? 0) -
            totalCap,
        )
      : 0;
    return {
      source: "authoritative",
      isEstimated: false,
      capacityKnown: fallbackCapacity.capacityKnown,
      totalCap,
      totalRunning,
      totalStandby,
      totalReserved,
      totalPendingWakeup,
      totalAvailableSlots: Math.max(
        0,
        Math.trunc(fallbackCapacity.totalAvailableSlots),
      ),
      overSubscribed: overSubscribedBy > 0,
      overSubscribedBy,
      byRole: {},
    };
  }
  const totalReserved =
    fallbackCapacity.reservedCount !== undefined
      ? Math.max(0, Math.trunc(fallbackCapacity.reservedCount))
      : null;
  const totalPendingWakeup =
    fallbackCapacity.pendingWakeupCount !== undefined
      ? Math.max(0, Math.trunc(fallbackCapacity.pendingWakeupCount))
      : null;
  const overSubscribedBy = fallbackCapacity.capacityKnown
    ? Math.max(0, totalRunning - totalCap)
    : 0;
  return {
    source: "fallback",
    isEstimated: true,
    capacityKnown: fallbackCapacity.capacityKnown,
    totalCap,
    totalRunning,
    totalStandby,
    totalReserved,
    totalPendingWakeup,
    totalAvailableSlots: Math.max(
      0,
      Math.trunc(fallbackCapacity.totalAvailableSlots),
    ),
    overSubscribed: overSubscribedBy > 0,
    overSubscribedBy,
    byRole: {},
  };
}

export interface SwarmRosterProgressPillView {
  readonly runId: string;
  readonly status: RosterSwarmProgress["status"];
  readonly isDraining: boolean;
  readonly total: number;
  readonly done: number;
  readonly inProgress: number;
  readonly pending: number;
  readonly blocked: number;
  readonly failed: number;
  readonly reserved: number;
  readonly leadCount: number;
  readonly helperCount: number;
  readonly warningCount: number;
  readonly errorCount: number;
  readonly alertCount: number;
  readonly severity: SwarmWatchdogBannerSeverity;
  readonly bottleneck: SwarmBottleneckReason | null;
}

export function deriveSwarmRosterProgressPill(
  progress: RosterSwarmProgress | null | undefined,
): SwarmRosterProgressPillView | null {
  if (!progress) {
    return null;
  }
  const warningCount = Math.max(0, Math.trunc(progress.warningCount));
  const errorCount = Math.max(0, Math.trunc(progress.errorCount));
  const severity: SwarmWatchdogBannerSeverity =
    errorCount > 0 || progress.bottleneckReason === "snapshot_corrupt"
      ? "error"
      : warningCount > 0
        ? "warn"
        : "none";
  return {
    runId: progress.runId,
    status: progress.status,
    isDraining: progress.status === "draining",
    total: Math.max(0, Math.trunc(progress.totalTasks)),
    done: Math.max(0, Math.trunc(progress.doneTasks)),
    inProgress: Math.max(0, Math.trunc(progress.activeTasks)),
    pending: Math.max(0, Math.trunc(progress.pendingTasks)),
    blocked: Math.max(0, Math.trunc(progress.blockedTasks)),
    failed: Math.max(0, Math.trunc(progress.failedTasks)),
    reserved: Math.max(0, Math.trunc(progress.reservedCount)),
    leadCount: Math.max(0, Math.trunc(progress.leadCount)),
    helperCount: Math.max(0, Math.trunc(progress.helperCount)),
    warningCount,
    errorCount,
    alertCount: warningCount + errorCount,
    severity,
    bottleneck: progress.bottleneckReason ?? null,
  };
}

export interface SwarmAutoDispatchRuntimeStatus {
  readonly workspaceManageVerified?: boolean;
  readonly reasonCode?: string | null;
  readonly recordedAt?: number | null;
  readonly fallbackReasonCode?: string | null;
  readonly fallbackDetail?: string | null;
  readonly outcome?: "manual_fallback" | "policy_rejected" | null;
}

export interface SwarmAutoDispatchNoticeView {
  readonly visible: boolean;
  readonly tone: "info" | "warning";
  readonly state: "none" | "disabled" | "fallback_manual" | "policy_rejected";
  readonly reasonCode: string | null;
  readonly detail: string | null;
}

export type SwarmAutoDispatchReasonMessageKey =
  | "settings.swarm.autoDispatchReasons.modeCeilingExceeded"
  | "settings.swarm.autoDispatchReasons.modeCeilingUnverified"
  | "settings.swarm.autoDispatchReasons.modeReapprovalRequired"
  | "settings.swarm.autoDispatchReasons.leadCeilingExceeded"
  | "settings.swarm.autoDispatchReasons.toolDisabled"
  | "settings.swarm.autoDispatchReasons.providerUnavailable"
  | "settings.swarm.autoDispatchReasons.callerUnverified"
  | "settings.swarm.autoDispatchReasons.workspaceCreateUnauthorized"
  | "settings.swarm.autoDispatchReasons.launchPolicyDrift"
  | "settings.swarm.autoDispatchReasons.agentIdentityMismatch"
  | "settings.swarm.autoDispatchReasons.checkoutUnverified"
  | "settings.swarm.autoDispatchReasons.bindingRejected"
  | "settings.swarm.autoDispatchReasons.capabilityUnavailable"
  | "settings.swarm.autoDispatchReasons.hostUnavailable"
  | "settings.swarm.autoDispatchReasons.unknownRejected"
  | "settings.swarm.autoDispatchReasons.unknownFallback";

const SWARM_AUTO_DISPATCH_REASON_KEY_MAP: Readonly<
  Record<string, SwarmAutoDispatchReasonMessageKey>
> = {
  MODE_CEILING_EXCEEDED:
    "settings.swarm.autoDispatchReasons.modeCeilingExceeded",
  MODE_CEILING_UNVERIFIED:
    "settings.swarm.autoDispatchReasons.modeCeilingUnverified",
  MODE_REAPPROVAL_REQUIRED:
    "settings.swarm.autoDispatchReasons.modeReapprovalRequired",
  LEAD_CEILING_EXCEEDED:
    "settings.swarm.autoDispatchReasons.leadCeilingExceeded",
  TOOL_DISABLED: "settings.swarm.autoDispatchReasons.toolDisabled",
  PROVIDER_UNAVAILABLE:
    "settings.swarm.autoDispatchReasons.providerUnavailable",
  CALLER_UNVERIFIED: "settings.swarm.autoDispatchReasons.callerUnverified",
  WORKSPACE_CREATE_UNAUTHORIZED:
    "settings.swarm.autoDispatchReasons.workspaceCreateUnauthorized",
  LAUNCH_POLICY_DRIFT:
    "settings.swarm.autoDispatchReasons.launchPolicyDrift",
  AGENT_IDENTITY_MISMATCH:
    "settings.swarm.autoDispatchReasons.agentIdentityMismatch",
  CHECKOUT_UNVERIFIED:
    "settings.swarm.autoDispatchReasons.checkoutUnverified",
  BINDING_REJECTED: "settings.swarm.autoDispatchReasons.bindingRejected",
  CAPABILITY_UNAVAILABLE:
    "settings.swarm.autoDispatchReasons.capabilityUnavailable",
  HOST_UNAVAILABLE: "settings.swarm.autoDispatchReasons.hostUnavailable",
};

export function resolveSwarmAutoDispatchReasonKey(
  reasonCode: string | null | undefined,
  state: "fallback_manual" | "policy_rejected",
): SwarmAutoDispatchReasonMessageKey {
  const normalized = reasonCode?.trim().toUpperCase() ?? "";
  const mapped = SWARM_AUTO_DISPATCH_REASON_KEY_MAP[normalized];
  if (mapped) {
    return mapped;
  }
  return state === "policy_rejected"
    ? "settings.swarm.autoDispatchReasons.unknownRejected"
    : "settings.swarm.autoDispatchReasons.unknownFallback";
}

export function resolveSwarmAutoDispatchEnabled(
  swarm: SwarmModeSettings | SwarmModeSummary | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!swarm) {
    return false;
  }
  const banner = deriveSwarmBannerView(swarm, nowMs);
  return banner.active && banner.autoDispatch;
}

export function shouldFetchSwarmRuntimeStatus(params: {
  readonly activeTab: SettingsTabId;
  readonly swarmActive: boolean;
  readonly autoDispatch: boolean;
}): boolean {
  return (
    params.activeTab === "swarm" &&
    params.swarmActive &&
    params.autoDispatch
  );
}

/**
 * Computes whether the live Swarm runtime-status subscription should remain
 * active, taking into account both the confirmed Swarm settings AND any
 * in-flight local disable intent (`pendingSwarmDraft`):
 * - Immediately returns `false` while a user-initiated disable of Swarm or
 *   `autoDispatch` is still saving in flight, preventing late frames from
 *   flashing into the UI.
 * - Automatically returns `true` again if that pending save fails and rolls
 *   back (`pendingSwarmDraft === undefined`) while confirmed settings remain
 *   active.
 */
export function resolveSwarmRuntimeStatusSubscriptionActive(params: {
  readonly activeTab: SettingsTabId;
  readonly confirmedSwarm: SwarmModeSettings | SwarmModeSummary | null | undefined;
  readonly pendingSwarmDraft?:
    | SwarmModeSettings
    | SwarmModeSummary
    | null
    | undefined;
  readonly nowMs?: number;
}): boolean {
  const nowMs = params.nowMs ?? Date.now();
  const confirmedBanner = deriveSwarmBannerView(params.confirmedSwarm, nowMs);
  const confirmedAutoDispatch = resolveSwarmAutoDispatchEnabled(
    params.confirmedSwarm,
    nowMs,
  );
  if (
    !shouldFetchSwarmRuntimeStatus({
      activeTab: params.activeTab,
      swarmActive: confirmedBanner.active,
      autoDispatch: confirmedAutoDispatch,
    })
  ) {
    return false;
  }
  if (params.pendingSwarmDraft !== undefined) {
    return resolveSwarmAutoDispatchEnabled(params.pendingSwarmDraft, nowMs);
  }
  return true;
}

export function deriveSwarmAutoDispatchNotice(params: {
  readonly autoDispatch: boolean;
  readonly runtimeStatus?: SwarmAutoDispatchRuntimeStatus | null;
}): SwarmAutoDispatchNoticeView {
  if (!params.autoDispatch) {
    return {
      visible: false,
      tone: "info",
      state: "disabled",
      reasonCode: null,
      detail: null,
    };
  }
  const status = params.runtimeStatus;
  if (!status) {
    return {
      visible: false,
      tone: "info",
      state: "none",
      reasonCode: null,
      detail: null,
    };
  }
  if (
    status.outcome !== "policy_rejected" &&
    status.outcome !== "manual_fallback"
  ) {
    return {
      visible: false,
      tone: "info",
      state: "none",
      reasonCode: null,
      detail: null,
    };
  }
  const code =
    status.reasonCode?.trim() || status.fallbackReasonCode?.trim() || null;
  const detail = status.fallbackDetail?.trim() || null;
  return {
    visible: true,
    tone: "warning",
    state:
      status.outcome === "policy_rejected"
        ? "policy_rejected"
        : "fallback_manual",
    reasonCode: code,
    detail,
  };
}

export interface SettingsImmediateCommitPlan<TValues, TPatch> {
  readonly accepted: boolean;
  readonly reason: "ok" | "empty_preset_name";
  readonly nextLocalValues: TValues;
  readonly preserveDirtyTextPatches: boolean;
  readonly queuedUpdater: ((latestConfirmed: TValues) => TValues) | null;
}

export function planSettingsImmediateCommit<
  TValues extends { readonly presets: readonly { readonly name: string }[] },
  TPatch,
>(params: {
  readonly currentLocalValues: TValues;
  readonly updater: (current: TValues) => TValues;
  readonly dirtyTextPatches: readonly TPatch[];
  readonly applyTextPatches: (
    values: TValues,
    patches: readonly TPatch[],
  ) => TValues;
  readonly scope: "preset" | "independent";
}): SettingsImmediateCommitPlan<TValues, TPatch> {
  const nextLocalValues = params.updater(params.currentLocalValues);
  const hasEmptyPresetName = nextLocalValues.presets.some(
    (item) => item.name.trim() === "",
  );
  if (hasEmptyPresetName) {
    if (params.scope === "preset") {
      return {
        accepted: false,
        reason: "empty_preset_name",
        nextLocalValues: params.currentLocalValues,
        preserveDirtyTextPatches: true,
        queuedUpdater: null,
      };
    }
    return {
      accepted: true,
      reason: "ok",
      nextLocalValues,
      preserveDirtyTextPatches: true,
      queuedUpdater: params.updater,
    };
  }
  const pendingPatches = [...params.dirtyTextPatches];
  return {
    accepted: true,
    reason: "ok",
    nextLocalValues,
    preserveDirtyTextPatches: false,
    queuedUpdater:
      pendingPatches.length > 0
        ? (latestConfirmed) =>
            params.updater(
              params.applyTextPatches(latestConfirmed, pendingPatches),
            )
        : params.updater,
  };
}

export interface ComposerSwarmPillViewInput {
  readonly teamEnabled: boolean;
  readonly swarmMode: SwarmModeSettings | null | undefined;
  readonly badge: WorkspaceTeamBadge | null | undefined;
  readonly sessionHasActiveOrDrainingRun?: boolean;
  readonly nowMs?: number;
}

export interface ComposerSwarmPillViewModel {
  readonly visible: boolean;
  readonly swarmActive: boolean;
  readonly expiresAt: number | null;
  readonly hasActiveOrDrainingRun: boolean;
  readonly verifiedRootCommanderIds: readonly string[];
  readonly runningCount: number;
  readonly labelKind: "running" | "board";
}

function normalizeVerifiedSwarmRootIds(
  ids: readonly string[] | null | undefined,
): readonly string[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of ids) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

export function deriveComposerSwarmPillView(
  input: ComposerSwarmPillViewInput,
): ComposerSwarmPillViewModel {
  const nowMs = input.nowMs ?? Date.now();
  const swarmState = resolveSwarmModeState(input.swarmMode, nowMs);
  const activeRuns = Math.max(0, Math.trunc(input.badge?.activeRuns ?? 0));
  const drainingRuns = Math.max(0, Math.trunc(input.badge?.drainingRuns ?? 0));
  const verifiedRootCommanderIds = normalizeVerifiedSwarmRootIds(
    input.badge?.swarmRootCommanderIds,
  );
  const hasServerVerifiedRootList = Array.isArray(
    input.badge?.swarmRootCommanderIds,
  );
  const hasActiveOrDrainingRun = hasServerVerifiedRootList
    ? verifiedRootCommanderIds.length > 0 ||
      input.sessionHasActiveOrDrainingRun === true
    : activeRuns > 0 ||
      drainingRuns > 0 ||
      input.sessionHasActiveOrDrainingRun === true;
  const swarmRunning =
    typeof input.badge?.swarmRunning === "number" &&
    Number.isFinite(input.badge.swarmRunning)
      ? Math.max(0, Math.trunc(input.badge.swarmRunning))
      : 0;
  const visible =
    input.teamEnabled === true &&
    (swarmState.active || hasActiveOrDrainingRun);

  return {
    visible,
    swarmActive: swarmState.active,
    expiresAt: swarmState.expiresAt,
    hasActiveOrDrainingRun,
    verifiedRootCommanderIds,
    runningCount: swarmRunning,
    labelKind: swarmRunning > 0 ? "running" : "board",
  };
}

export interface ComposerSwarmPillPressTarget {
  readonly rootCommanderId: string;
  readonly workspaceId: string | null;
}

export type ComposerSwarmPillClickOutcome =
  | { readonly action: "open"; readonly target: ComposerSwarmPillPressTarget }
  | {
      readonly action: "pick";
      readonly candidates: readonly ComposerSwarmPillPressTarget[];
    }
  | { readonly action: "none" };

export function resolveComposerSwarmPillClickOutcome(params: {
  readonly swarmActive: boolean;
  readonly resolvedTarget: ComposerSwarmPillPressTarget | null;
  readonly verifiedRootCommanderIds?: readonly string[] | null;
  readonly currentWorkspaceId?: string | null;
}): ComposerSwarmPillClickOutcome {
  const verifiedIds = normalizeVerifiedSwarmRootIds(
    params.verifiedRootCommanderIds,
  );
  const fallbackWorkspaceId = params.currentWorkspaceId?.trim() || null;
  const toTarget = (id: string): ComposerSwarmPillPressTarget => ({
    rootCommanderId: id,
    workspaceId: fallbackWorkspaceId,
  });

  if (params.swarmActive) {
    if (params.resolvedTarget) {
      return { action: "open", target: params.resolvedTarget };
    }
    if (verifiedIds.length === 1) {
      return { action: "open", target: toTarget(verifiedIds[0]!) };
    }
    if (verifiedIds.length > 1) {
      return { action: "pick", candidates: verifiedIds.map(toTarget) };
    }
    return { action: "none" };
  }

  // Global Swarm is inactive/expired: prefer server-verified active/draining
  // root commanders so clicking from an unrelated or unmanaged session never
  // opens an empty dashboard or reports "no commander".
  if (verifiedIds.length > 0) {
    if (
      params.resolvedTarget &&
      verifiedIds.includes(params.resolvedTarget.rootCommanderId)
    ) {
      return { action: "open", target: params.resolvedTarget };
    }
    if (verifiedIds.length === 1) {
      return { action: "open", target: toTarget(verifiedIds[0]!) };
    }
    return { action: "pick", candidates: verifiedIds.map(toTarget) };
  }

  if (params.resolvedTarget) {
    return { action: "open", target: params.resolvedTarget };
  }
  return { action: "none" };
}

export type ComposerSwarmTargetPickResolution =
  | {
      readonly action: "open";
      readonly target: ComposerSwarmPillPressTarget;
    }
  | {
      readonly action: "refresh";
      readonly candidates: readonly ComposerSwarmPillPressTarget[];
    }
  | {
      readonly action: "close";
    };

/**
 * Re-validates a user's selection inside the multi-root Swarm picker against
 * the latest clock, settings, and workspace badge snapshot so clicking a run
 * that already finished never navigates to an unavailable dashboard.
 */
export function resolveComposerSwarmPickerSelection(params: {
  readonly selected: ComposerSwarmPillPressTarget;
  readonly liveView: Pick<
    ComposerSwarmPillViewModel,
    "visible" | "swarmActive" | "verifiedRootCommanderIds"
  >;
  readonly currentWorkspaceId?: string | null;
}): ComposerSwarmTargetPickResolution {
  if (!params.liveView.visible) {
    return { action: "close" };
  }
  const liveVerifiedIds = normalizeVerifiedSwarmRootIds(
    params.liveView.verifiedRootCommanderIds,
  );
  const selectedWorkspaceId =
    params.selected.workspaceId?.trim() ||
    params.currentWorkspaceId?.trim() ||
    null;

  if (liveVerifiedIds.includes(params.selected.rootCommanderId)) {
    return {
      action: "open",
      target: {
        rootCommanderId: params.selected.rootCommanderId,
        workspaceId: selectedWorkspaceId,
      },
    };
  }

  if (liveVerifiedIds.length > 0) {
    const fallbackWorkspaceId = params.currentWorkspaceId?.trim() || null;
    return {
      action: "refresh",
      candidates: liveVerifiedIds.map((rootCommanderId) => ({
        rootCommanderId,
        workspaceId: fallbackWorkspaceId,
      })),
    };
  }

  return { action: "close" };
}

export interface ComposerSwarmPillLiveViewSnapshot {
  readonly visible: boolean;
  readonly swarmActive: boolean;
  readonly verifiedRootCommanderIds: readonly string[];
}

export interface ComposerSwarmPillPressDeps {
  readonly resolveRootTarget: () => Promise<ComposerSwarmPillPressTarget | null>;
  readonly openDashboard: (target: ComposerSwarmPillPressTarget) => void;
  readonly onNoRootCommander: () => void;
  readonly onChooseTarget?: (
    candidates: readonly ComposerSwarmPillPressTarget[],
  ) => void;
  /**
   * Re-evaluated AFTER `resolveRootTarget()` settles (using latest clock,
   * badge snapshot, and swarm settings) to prevent expiry-boundary races.
   */
  readonly getLivePillView?: () => ComposerSwarmPillLiveViewSnapshot;
  /**
   * Returns true if workspaceId / agentId / clickSeq changed while the RPC was
   * in flight, cancelling navigation silently.
   */
  readonly isContextStale?: () => boolean;
  readonly getVerifiedRootCommanderIds?: () => readonly string[];
  readonly isSwarmActive?: () => boolean;
  readonly currentWorkspaceId?: string;
  readonly onError?: (error: unknown) => void;
  readonly isMounted?: () => boolean;
}

export interface ComposerSwarmPillPressController {
  readonly press: () => Promise<boolean>;
  readonly isInFlight: () => boolean;
}

export function createComposerSwarmPillPressHandler(
  deps: ComposerSwarmPillPressDeps,
): ComposerSwarmPillPressController {
  let inFlight = false;
  const readLiveState = (): ComposerSwarmPillLiveViewSnapshot => {
    if (deps.getLivePillView) {
      return deps.getLivePillView();
    }
    return {
      visible: true,
      swarmActive: deps.isSwarmActive ? deps.isSwarmActive() : true,
      verifiedRootCommanderIds: deps.getVerifiedRootCommanderIds?.() ?? [],
    };
  };
  const isAborted = (): boolean =>
    Boolean(
      (deps.isMounted && !deps.isMounted()) || deps.isContextStale?.(),
    );

  return {
    isInFlight: () => inFlight,
    async press(): Promise<boolean> {
      if (inFlight) {
        return false;
      }
      inFlight = true;
      try {
        let resolvedTarget: ComposerSwarmPillPressTarget | null = null;
        let resolveError: unknown = null;
        let hasResolveError = false;
        try {
          resolvedTarget = await deps.resolveRootTarget();
        } catch (err) {
          resolveError = err;
          hasResolveError = true;
          resolvedTarget = null;
        }
        if (isAborted()) {
          return false;
        }

        // Re-evaluate live pill visibility, expiry state, and verified roots
        // AFTER the async RPC returns so clicks crossing an expiry boundary
        // never route to a stale/non-running commander or open when hidden.
        const liveState = readLiveState();
        if (!liveState.visible) {
          return false;
        }
        const liveVerifiedIds = normalizeVerifiedSwarmRootIds(
          liveState.verifiedRootCommanderIds,
        );
        if (hasResolveError && liveVerifiedIds.length === 0) {
          throw resolveError;
        }

        const outcome = resolveComposerSwarmPillClickOutcome({
          swarmActive: liveState.swarmActive,
          resolvedTarget,
          verifiedRootCommanderIds: liveVerifiedIds,
          currentWorkspaceId: deps.currentWorkspaceId ?? null,
        });
        if (outcome.action === "open") {
          deps.openDashboard(outcome.target);
          return true;
        }
        if (outcome.action === "pick") {
          if (deps.onChooseTarget) {
            deps.onChooseTarget(outcome.candidates);
            return true;
          }
          deps.onNoRootCommander();
          return false;
        }
        deps.onNoRootCommander();
        return false;
      } catch (err) {
        if (!isAborted()) {
          if (deps.onError) {
            deps.onError(err);
          } else {
            deps.onNoRootCommander();
          }
        }
        return false;
      } finally {
        inFlight = false;
      }
    },
  };
}
