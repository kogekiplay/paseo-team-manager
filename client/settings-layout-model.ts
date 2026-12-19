import type {
  DesktopQaStatusOutput,
  SessionTitleManagementSummary,
  SetSessionTitleManagementOutput,
} from "../shared/contracts.ts";
import type { SessionTitleManagementStatus } from "../shared/session-title.ts";
import {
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
  const visible =
    hasExplicitAgent &&
    ctx.isCommanderSession === true &&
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

export function buildPanelAgentGroupKey(agent: {
  readonly id: string;
  readonly status: string;
  readonly workspaceId: string;
  readonly title?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): string {
  const managedTitle = agent.metadata?.[METADATA_KEYS.managedTitle] ?? null;
  return [
    agent.id,
    agent.status,
    agent.workspaceId,
    agent.title ?? "",
    JSON.stringify(managedTitle),
  ].join("|");
}

export function buildAgentDisplaySignature(agent: {
  readonly status: string;
  readonly provider: string;
  readonly model?: string | null;
  readonly currentModeId?: string | null;
  readonly thinkingOptionId?: string | null;
  readonly title?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): string {
  const meta = agent.metadata ?? {};
  const enabled = meta[METADATA_KEYS.teamEnabled];
  const preset = meta[METADATA_KEYS.presetId];
  const overrides = meta[METADATA_KEYS.memberOverrides];
  const managedTitle = meta[METADATA_KEYS.managedTitle];
  return [
    agent.status,
    agent.provider,
    agent.model ?? "",
    agent.currentModeId ?? "",
    agent.thinkingOptionId ?? "",
    String(enabled ?? ""),
    String(preset ?? ""),
    overrides ? JSON.stringify(overrides) : "",
    agent.title ?? "",
    managedTitle ? JSON.stringify(managedTitle) : "",
  ].join("|");
}
