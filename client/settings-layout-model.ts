import type {
  DesktopQaStatusOutput,
  SessionKind,
  SessionTeamStateOutput,
  SessionTitleManagementSummary,
  SetSessionTitleManagementOutput,
} from "../shared/contracts.ts";
import { readLabelValue, resolveSessionIdentity } from "../shared/policy.ts";
import type { SessionTitleManagementStatus } from "../shared/session-title.ts";
import {
  LABEL_KEYS,
  METADATA_KEYS,
  type MemberModelSpec,
  type TeamMember,
} from "../shared/settings.ts";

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

export function classifyDesktopQaTabIndicator(
  desktopQaEnabled: boolean,
  status: DesktopQaStatusOutput | null | undefined,
  statusError: string | null | undefined,
  configuredDecider?: string,
): DesktopQaTabIndicator {
  if (!desktopQaEnabled) return "off";
  if (statusError) return "error";
  if (!status || !status.enabled) return "ok";

  const { health, lock } = status;
  if (
    !health.installed ||
    health.blockedReason !== null ||
    !health.freefallRunning ||
    !health.clientConnected ||
    !health.mcpAvailable ||
    health.screenRecording === "denied" ||
    health.accessibility === "denied" ||
    lock.state === "recovering"
  ) {
    return "error";
  }

  if (
    configuredDecider === "gemini:gemini-decision-2" &&
    (!health.geminiConfigured || !health.geminiAuthorized)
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
    identity.kind,
    identity.commanderSource ?? "",
    identity.roleId ?? "",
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
    identity.kind,
    identity.commanderSource ?? "",
    identity.roleId ?? "",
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
