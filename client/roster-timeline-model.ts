import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import type { AgentSyncStatus } from "../shared/contracts.ts";
import {
  extractEmbeddedRosterOutput,
  formatToolCallErrorText,
  resolveRosterToolCall,
  ROSTER_TIMELINE_KIND,
  ROSTER_TIMELINE_VERSION,
  type ResolvedModelSpec,
  type RosterSnapshot,
  type RosterSnapshotMember,
  type RosterTimelineItemData,
} from "../shared/roster-timeline.ts";
import { AUTO_PROVIDER, formatProviderModel } from "../shared/settings.ts";
import {
  deriveAgentQueueBadge,
  describeAgentQueueBadge,
  type AgentQueueBadge,
} from "./settings-layout-model.ts";
import {
  isBusyAgentStatus,
  localizeModeLabel,
  localizeThinkingLabel,
} from "./team-state.ts";

export { deriveAgentQueueBadge, describeAgentQueueBadge, type AgentQueueBadge };

export type ThemeColorToken = keyof PluginTheme["colors"];

export interface GroupedRosterMembers {
  readonly enabled: readonly RosterSnapshotMember[];
  readonly optional: readonly RosterSnapshotMember[];
}

export interface RosterSnapshotSummaryStats {
  readonly enabledCount: number;
  readonly optionalCount: number;
  readonly totalMembers: number;
  readonly liveAgentCount: number;
  readonly runningAgentCount: number;
  readonly pendingSyncCount: number;
}

export type RosterCardHeaderState =
  | {
      readonly kind: "snapshot";
      readonly presetName: string;
      readonly enabledCount: number;
      readonly totalMembers: number;
      readonly liveAgentCount: number;
      readonly runningAgentCount: number;
      readonly pendingSyncCount: number;
    }
  | { readonly kind: "running" }
  | { readonly kind: "failed" }
  | { readonly kind: "canceled" }
  | { readonly kind: "text" }
  | { readonly kind: "lazy" };

export type AgentStatusLabelKey =
  | "panel.agentStatuses.initializing"
  | "panel.agentStatuses.idle"
  | "panel.agentStatuses.running"
  | "panel.agentStatuses.error"
  | "panel.agentStatuses.closed";

export const transformRosterToolCall: PluginTimelineTransformerContribution<"tool_call">["transform"] =
  ({ item, phase }) => {
    const resolved = resolveRosterToolCall(item);
    if (!resolved) {
      return undefined;
    }

    const embedded = extractEmbeddedRosterOutput(resolved.output);
    const isFailed = item.status === "failed";
    const errorText = isFailed
      ? (formatToolCallErrorText(item.error) ?? embedded.text)
      : null;

    const data: RosterTimelineItemData = {
      callId: item.callId,
      toolName: resolved.toolName,
      status: item.status,
      phase,
      errorText,
      embeddedSnapshot: isFailed ? null : embedded.snapshot,
      embeddedText: isFailed ? null : embedded.text,
    };

    return {
      items: [
        {
          type: "plugin",
          id: item.callId,
          kind: ROSTER_TIMELINE_KIND,
          version: ROSTER_TIMELINE_VERSION,
          data,
        },
      ],
    };
  };

export function groupRosterMembers(
  members: readonly RosterSnapshotMember[],
): GroupedRosterMembers {
  const enabled: RosterSnapshotMember[] = [];
  const optional: RosterSnapshotMember[] = [];
  for (const member of members) {
    if (member.enabled) {
      enabled.push(member);
    } else {
      optional.push(member);
    }
  }
  return { enabled, optional };
}

export function isPendingSyncStatus(
  syncStatus: AgentSyncStatus | null | undefined,
): boolean {
  return (
    syncStatus === "update-in-place" ||
    syncStatus === "replace-provider" ||
    syncStatus === "unresolved"
  );
}

export function summarizeRosterSnapshot(
  snapshot: RosterSnapshot,
): RosterSnapshotSummaryStats {
  let enabledCount = 0;
  let optionalCount = 0;
  for (const member of snapshot.members) {
    if (member.enabled) {
      enabledCount += 1;
    } else {
      optionalCount += 1;
    }
  }

  let liveAgentCount = 0;
  let runningAgentCount = 0;
  let pendingSyncCount = 0;
  for (const agent of snapshot.agents) {
    if (agent.status === "closed") continue;
    liveAgentCount += 1;
    if (isBusyAgentStatus(agent.status)) {
      runningAgentCount += 1;
    }
    if (isPendingSyncStatus(agent.syncStatus)) {
      pendingSyncCount += 1;
    }
  }

  return {
    enabledCount,
    optionalCount,
    totalMembers: snapshot.members.length,
    liveAgentCount,
    runningAgentCount,
    pendingSyncCount,
  };
}

export function describeRosterCardHeaderState(input: {
  readonly status: RosterTimelineItemData["status"];
  readonly snapshot: RosterSnapshot | null;
  readonly hasEmbeddedText: boolean;
  readonly hasError: boolean;
}): RosterCardHeaderState {
  if (input.status === "failed") {
    return { kind: "failed" };
  }
  if (input.status === "canceled") {
    return { kind: "canceled" };
  }
  if (input.snapshot) {
    const stats = summarizeRosterSnapshot(input.snapshot);
    return {
      kind: "snapshot",
      presetName: input.snapshot.presetName || input.snapshot.presetId,
      enabledCount: stats.enabledCount,
      totalMembers: stats.totalMembers,
      liveAgentCount: stats.liveAgentCount,
      runningAgentCount: stats.runningAgentCount,
      pendingSyncCount: stats.pendingSyncCount,
    };
  }
  if (input.status === "running") {
    return { kind: "running" };
  }
  if (input.hasError) {
    return { kind: "failed" };
  }
  if (input.hasEmbeddedText) {
    return { kind: "text" };
  }
  return { kind: "lazy" };
}

export function getHeaderSummaryTone(
  state: RosterCardHeaderState,
): ThemeColorToken {
  if (state.kind === "failed") return "statusDanger";
  if (state.kind === "running") return "accent";
  if (state.kind === "snapshot" && state.pendingSyncCount > 0) {
    return "statusWarning";
  }
  return "foregroundMuted";
}

export function getAgentSyncStatusTone(
  syncStatus: AgentSyncStatus | null | undefined,
): ThemeColorToken {
  if (syncStatus === "in-sync") return "statusSuccess";
  if (syncStatus === "update-in-place") return "statusWarning";
  if (syncStatus === "replace-provider") return "statusDanger";
  if (syncStatus === "unresolved") return "statusDanger";
  return "foregroundMuted";
}

export function getAgentRuntimeStatusTone(status: string): ThemeColorToken {
  if (status === "running") return "accent";
  if (status === "idle") return "statusSuccess";
  if (status === "initializing") return "statusWarning";
  if (status === "error") return "statusDanger";
  return "foregroundMuted";
}

export function getAgentQueueBadgeTone(
  tone: AgentQueueBadge["tone"],
): ThemeColorToken {
  if (tone === "warning") return "statusWarning";
  if (tone === "neutral") return "foreground";
  return "foregroundMuted";
}

export function getAgentStatusLabelKey(status: string): AgentStatusLabelKey {
  if (status === "initializing") return "panel.agentStatuses.initializing";
  if (status === "idle") return "panel.agentStatuses.idle";
  if (status === "running") return "panel.agentStatuses.running";
  if (status === "error") return "panel.agentStatuses.error";
  return "panel.agentStatuses.closed";
}

export function getRosterMemberPoolSpecs(
  member: Pick<
    RosterSnapshotMember,
    "provider" | "model" | "thinkingOptionId" | "modeId" | "poolModels"
  >,
): ResolvedModelSpec[] {
  if (member.poolModels && member.poolModels.length > 0) {
    return member.poolModels;
  }
  const provider = member.provider.trim();
  if (!provider || provider.toLowerCase() === AUTO_PROVIDER) {
    return [];
  }
  return [
    {
      provider,
      model: member.model.trim(),
      thinkingOptionId: member.thinkingOptionId.trim(),
      modeId: member.modeId.trim(),
      features: {},
    },
  ];
}

export function formatRosterMemberConfig(
  member: Pick<
    RosterSnapshotMember,
    "provider" | "model" | "thinkingOptionId" | "modeId"
  >,
  locale?: string,
): string {
  const provider = member.provider.trim();
  const model = member.model.trim();
  if (!provider || provider === AUTO_PROVIDER) {
    return "";
  }
  const parts: string[] = [formatProviderModel(provider, model)];
  const thinking = member.thinkingOptionId.trim();
  if (thinking) {
    parts.push(localizeThinkingLabel(thinking, thinking, locale));
  }
  const mode = member.modeId.trim();
  if (mode) {
    parts.push(localizeModeLabel(mode, mode, locale));
  }
  return parts.join(" · ");
}

export function formatLocalTimeHms(
  input: Date | string | null | undefined,
): string | null {
  if (input == null) return null;
  if (typeof input === "string" && !input.trim()) return null;
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return null;
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}

export function toSafeIsoTimestamp(
  input: Date | string | null | undefined,
): string | undefined {
  if (input == null) return undefined;
  if (typeof input === "string" && !input.trim()) return undefined;
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

export function shouldAutoFetchRosterDetail(
  data: Pick<
    RosterTimelineItemData,
    "status" | "embeddedSnapshot" | "embeddedText" | "errorText"
  >,
): boolean {
  if (data.embeddedSnapshot !== null) return false;
  if (data.status === "running") return false;
  if (data.status === "canceled") return false;
  if (data.status === "failed") return false;
  return true;
}

export function shouldRenderEmbeddedRosterText(input: {
  readonly status: RosterTimelineItemData["status"];
  readonly isWaiting: boolean;
  readonly hasActiveSnapshot: boolean;
  readonly embeddedText: string | null;
}): boolean {
  return (
    !input.isWaiting &&
    input.status !== "failed" &&
    !input.hasActiveSnapshot &&
    input.embeddedText !== null
  );
}
