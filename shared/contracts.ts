import { DesktopQaStatusOutputSchema } from "./freefall-contracts.ts";
import { DesktopQaDeciderProviderSchema, DesktopQaSettingsPatchSchema } from "./desktop-qa-settings.ts";
import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { AgentMessageQueueSummarySchema } from "./message-queue.ts";
import {
  AgentSyncStatusSchema, EffectiveDecisionSourceSchema, MemberResolutionStatusSchema,
  ResolvedModelSpecSchema, RosterCallSourceSchema, RosterSnapshotSchema,
} from "./roster-timeline.ts";
import { FeatureValueSchema, MAX_MEMBER_CONCURRENCY, SessionMemberOverridesMapSchema, TeamPresetSchema } from "./settings.ts";
import { SessionTitleManagementStatusSchema } from "./session-title.ts";
import {
  detectSensitiveSwarmSecret, SwarmBoardSnapshotSchema, SwarmIntegrationStatusSchema, SwarmMessageKindSchema,
  SwarmRunStatusSchema, SwarmTaskStatusSchema,
} from "./swarm-board.ts";
import { SwarmAuthoritativeCapacitySchema } from "./swarm-capacity.ts";
import { SwarmCapacitySummarySchema, SwarmMaxDepthSchema, SwarmModeSettingsSchema, SwarmModeSummarySchema } from "./swarm-mode.ts";
import { SwarmWatchdogSummarySchema } from "./swarm-watchdog.ts";

export { AgentSyncStatusSchema, EffectiveDecisionSourceSchema, MemberResolutionStatusSchema, ResolvedModelSpecSchema };
export { RosterSwarmProgressSchema, type ResolvedModelSpec, type RosterSwarmProgress } from "./roster-timeline.ts";
export type { SwarmRoleKind } from "./swarm-scope.ts";

const providerControlFields = {
  key: z.string(),
  label: z.string(),
  description: z.string().optional(),
  tooltip: z.string().optional(),
  icon: z.string().optional(),
};
export const ProviderCatalogControlSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("toggle"), ...providerControlFields, defaultValue: z.boolean().optional() }),
  z.object({
    type: z.literal("select"),
    ...providerControlFields,
    desktopTrigger: z.enum(["icon", "label"]).optional(),
    defaultValue: z.string().optional(),
    choices: z.array(z.object({ value: z.string(), label: z.string(), description: z.string().optional() })),
  }),
]);
export const ProviderCatalogModeSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});
export const ProviderCatalogThinkingOptionSchema = ProviderCatalogModeSchema.extend({
  isDefault: z.boolean().optional(),
});
export const ProviderCatalogModelSchema = ProviderCatalogModeSchema.extend({
  isSelectable: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  defaultThinkingOptionId: z.string().optional(),
  thinkingOptions: z.array(ProviderCatalogThinkingOptionSchema),
});
export const ResolvedMemberSummarySchema = z.object({
  memberId: z.string(),
  roleId: z.string(),
  status: MemberResolutionStatusSchema,
  configuredProvider: z.string(),
  configuredModel: z.string(),
  provider: z.string(),
  model: z.string(),
  thinkingOptionId: z.string(),
  modeId: z.string(),
  features: z.record(z.string(), FeatureValueSchema),
  poolModels: z.array(ResolvedModelSpecSchema).default([]),
  maxConcurrency: z.number().int().min(1).max(MAX_MEMBER_CONCURRENCY).default(1),
  baseMaxConcurrency: z.number().int().min(1).max(MAX_MEMBER_CONCURRENCY).optional(),
  fallbackReason: z.string().nullable(),
  overriddenInSession: z.boolean().default(false),
  swarmProviderVerified: z.boolean().optional(),
  swarmProviderOverridden: z.boolean().optional(),
  swarmPoolTrimmed: z.boolean().optional(),
});
export const ProviderCatalogEntrySchema = z.object({
  provider: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  status: z.enum(["ready", "loading", "error", "unavailable"]),
  error: z.string().optional(),
  defaultModeId: z.string().nullable(),
  modes: z.array(ProviderCatalogModeSchema),
  models: z.array(ProviderCatalogModelSchema),
  controls: z.array(ProviderCatalogControlSchema),
});
export const SessionKindSchema = z.enum([
  "root-commander", "nested-commander", "team-member", "unmanaged-child", "conflict", "background",
]);
const commanderSource = z.enum(["top-level", "label", "metadata"]).nullable();
const conflictReason = z.enum(["parent-mismatch", "role-and-commander-conflict"]).nullable();

export const SessionCapabilitiesSummarySchema = z.object({
  tools: z.boolean(),
  appendSystemPrompt: z.boolean(),
  disabledTools: z.array(z.string()),
  limited: z.boolean(),
  reasons: z.array(z.string()),
});

export const sessionTeamStateInputSchema = z.strictObject({
  agentId: z.string().trim().min(1),
  workspaceId: z.string().trim().min(1).optional(),
  cwd: z.string().optional(),
});
export const sessionTeamStateOutputSchema = z.object({
  agentId: z.string(),
  sessionKind: SessionKindSchema,
  isCommander: z.boolean(),
  isNestedCommander: z.boolean(),
  commanderSource,
  conflictReason,
  protectedFromParentArchive: z.boolean(),
  parentAgentId: z.string().nullable(),
  parentTitle: z.string().nullable().optional(),
  roleId: z.string().nullable(),
  roleSource: z.enum(["label", "metadata", "title"]).nullable(),
  globalEnabled: z.boolean(),
  effectiveEnabled: z.boolean(),
  decisionSource: EffectiveDecisionSourceSchema,
  excludedByDirectory: z.string().nullable(),
  activePresetId: z.string(),
  activePresetName: z.string(),
  autoModePreview: z.object({
    effectiveEnabled: z.boolean(),
    decisionSource: EffectiveDecisionSourceSchema,
    excludedByDirectory: z.string().nullable(),
    presetId: z.string(),
    presetName: z.string(),
  }).nullable().optional(),
  explicitTeamEnabled: z.boolean().nullable(),
  explicitPresetId: z.string().nullable(),
  hasPendingHistoricalConfirmation: z.boolean(),
  pendingReload: z.boolean(),
  capabilities: SessionCapabilitiesSummarySchema.nullable(),
  status: z.string(),
  workspaceId: z.string().nullable(),
  cwd: z.string().nullable(),
});
export const setSessionTeamModeInputSchema = z.strictObject({
  agentId: z.string().trim().min(1),
  action: z.enum(["auto", "off", "preset", "enable_nested_commander", "disable_nested_commander", "reload_if_idle"]),
  presetId: z.string().trim().min(1).optional(),
});
export const setSessionTeamModeOutputSchema = z.object({
  ok: z.boolean(),
  reason: z.string().nullable(),
  error: z.string().nullable(),
  reloaded: z.boolean(),
  reloadRequired: z.boolean(),
});

const swarmSummaryText = z.string().refine(value => !detectSensitiveSwarmSecret(value), "SENSITIVE_CONTENT_REJECTED");
export const SwarmRoleKindSchema = z.enum(["commander", "lead", "worker", "helper"]);
export const WorkspaceTeamAgentSchema = z.object({
  agentId: z.string(),
  title: z.string().nullable(),
  roleId: z.string().nullable(),
  presetId: z.string().nullable(),
  parentAgentId: z.string().nullable(),
  provider: z.string(),
  model: z.string().nullable(),
  modeId: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
  status: z.string(),
  messageQueue: AgentMessageQueueSummarySchema.nullable().optional(),
  agentWorkspaceId: z.string().nullable().default(null),
  cwd: z.string().nullable().default(null),
  isExternalWorktree: z.boolean().default(false),
  isCommander: z.boolean(),
  sessionKind: SessionKindSchema.optional(),
  commanderSource: commanderSource.optional(),
  conflictReason: conflictReason.optional(),
  protectedFromParentArchive: z.boolean().optional(),
  background: z.boolean(),
  updatedAt: z.string(),
  syncStatus: AgentSyncStatusSchema.nullable().optional(),
  syncReason: z.string().nullable().optional(),
  targetProviderModel: z.string().nullable().optional(),
  swarmSyncAffected: z.boolean().optional(),
  swarmRootCommanderId: z.string().nullable().optional(),
  swarmDepth: z.number().int().min(0).max(2).nullable().optional(),
  swarmRoleKind: SwarmRoleKindSchema.optional(),
  swarmTaskId: z.string().nullable().optional(),
  swarmRunId: z.string().nullable().optional(),
  swarmPendingWakeup: z.boolean().optional(),
  swarmWaitingOn: swarmSummaryText.nullable().optional(),
  swarmWorktreeBranch: z.string().nullable().optional(),
});

// Keep the board's identifier checks, but allow only the fields intended for the panel.
const swarmId = SwarmBoardSnapshotSchema.shape.runId;
const swarmCount = z.number().int().nonnegative();
export const WorkspaceSwarmTaskSummarySchema = z.strictObject({
  taskId: swarmId,
  parentTaskId: swarmId.nullable(),
  roleId: swarmId,
  title: swarmSummaryText.max(160),
  status: SwarmTaskStatusSchema,
  ownerAgentId: swarmId.nullable(),
  ownerRoleId: swarmId.nullable(),
  dependsOn: z.array(swarmId),
  isolation: z.enum(["inherit", "worktree"]),
  workspaceId: swarmId.nullable(),
  branchName: swarmId.nullable(),
  allowLeadSpawn: z.boolean(),
  waitingOn: swarmSummaryText.nullable(),
  integrationStatus: SwarmIntegrationStatusSchema,
  updatedAtMs: swarmCount,
  version: swarmCount,
});
export const WorkspaceSwarmMessageSummarySchema = z.strictObject({
  messageId: swarmId,
  kind: SwarmMessageKindSchema,
  fromAgentId: swarmId,
  fromRoleId: swarmId,
  toAgentId: swarmId.nullable(),
  toRoleId: swarmId.nullable(),
  taskId: swarmId.nullable(),
  body: swarmSummaryText.max(300),
  createdAtMs: swarmCount,
});
export const WorkspaceSwarmBoardCountsSchema = z.strictObject({
  total: swarmCount,
  pending: swarmCount,
  claimed: swarmCount,
  inProgress: swarmCount,
  blocked: swarmCount,
  done: swarmCount,
  failed: swarmCount,
  cancelled: swarmCount,
});
export const WorkspaceSwarmBoardSummarySchema = z.strictObject({
  runId: swarmId,
  generation: swarmCount,
  status: SwarmRunStatusSchema,
  revision: swarmCount,
  snapshotUpdatedAtMs: swarmCount.optional(),
  maxDepth: SwarmMaxDepthSchema,
  authoritativeCapacity: SwarmAuthoritativeCapacitySchema,
  counts: WorkspaceSwarmBoardCountsSchema,
  tasks: z.array(WorkspaceSwarmTaskSummarySchema),
  recentMessages: z.array(WorkspaceSwarmMessageSummarySchema).max(50),
  watchdog: SwarmWatchdogSummarySchema,
}).refine(({ authoritativeCapacity }) => Object.entries(authoritativeCapacity.byRole).every(
  ([key, role]) => !detectSensitiveSwarmSecret(key) && !detectSensitiveSwarmSecret(role.roleId),
), "SENSITIVE_CONTENT_REJECTED");

export const providerCatalogInputSchema = z.object({ cwd: z.string().optional(), refresh: z.boolean().optional() });
export const providerCatalogOutputSchema = z.object({
  homeDir: z.string(),
  fetchedAt: z.string(),
  providers: z.array(ProviderCatalogEntrySchema),
  catalogFresh: z.boolean().optional(),
  catalogVersion: z.string().nullable().optional(),
});
export const providerControlsInputSchema = z.object({
  provider: z.string().min(1),
  model: z.string().optional(),
  modeId: z.string().optional(),
  cwd: z.string().optional(),
});
export const providerControlsOutputSchema = z.object({
  provider: z.string(),
  controls: z.array(ProviderCatalogControlSchema),
  defaults: z.record(z.string(), FeatureValueSchema.nullable()),
  error: z.string().nullable(),
});
export const workspaceTeamStateInputSchema = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().optional(),
  cwd: z.string().optional(),
});
export const SessionTitleManagementSummarySchema = z.object({
  capabilityAvailable: z.boolean(),
  capabilityReason: z.string().nullable(),
  status: SessionTitleManagementStatusSchema,
  managedTitle: z.string().nullable(),
  currentTitle: z.string().nullable(),
});
export const workspaceTeamStateOutputSchema = z.object({
  workspaceId: z.string(),
  cwd: z.string().nullable(),
  homeDir: z.string(),
  catalogFresh: z.boolean().optional(),
  catalogVersion: z.string().nullable().optional(),
  effectiveEnabled: z.boolean(),
  decisionSource: EffectiveDecisionSourceSchema,
  excludedByDirectory: z.string().nullable(),
  activePresetId: z.string(),
  activePreset: TeamPresetSchema,
  swarmMode: SwarmModeSummarySchema.optional(),
  swarmCapacity: SwarmCapacitySummarySchema.optional(),
  swarmBoard: WorkspaceSwarmBoardSummarySchema.optional(),
  activeCommanderId: z.string().nullable().optional(),
  sessionTitleManagement: SessionTitleManagementSummarySchema.optional(),
  sessionMemberOverrides: SessionMemberOverridesMapSchema.default({}),
  resolvedMembers: z.array(ResolvedMemberSummarySchema.extend({
    runningCount: z.number().int().nonnegative().optional(),
    idleCount: z.number().int().nonnegative().optional(),
    availableSlots: z.number().int().nonnegative().optional(),
  })),
  agents: z.array(WorkspaceTeamAgentSchema),
});
export const swarmUpdatesInputSchema = z.strictObject({
  workspaceId: z.string().trim().min(1),
  rootCommanderId: z.string().trim().min(1).optional(),
});
export const swarmUpdatesEventSchema = z.strictObject({
  rootCommanderId: z.string().min(1),
  runId: z.string().nullable(),
  generation: swarmCount,
  revision: swarmCount,
  status: SwarmRunStatusSchema.nullable(),
  reason: z.enum(["board", "capacity", "watchdog", "lifecycle", "reset"]),
  warningCount: swarmCount,
  errorCount: swarmCount,
  totalAvailableSlots: swarmCount,
  totalReserved: swarmCount,
  updatedAtMs: swarmCount,
});
export const swarmBoardDetailInputSchema = z.strictObject({
  workspaceId: z.string().trim().min(1),
  rootCommanderId: z.string().trim().min(1).optional(),
});
export const swarmBoardDetailOutputSchema = z.object({
  found: z.boolean(),
  board: WorkspaceSwarmBoardSummarySchema.nullable(),
  ok: z.boolean().optional(),
  error: z.string().nullable().optional(),
});
export const previewCommanderPromptInputSchema = z.object({
  preset: TeamPresetSchema.optional(),
  presetId: z.string().optional(),
  cwd: z.string().optional(),
  workspaceId: z.string().optional(),
  roleId: z.string().optional(),
  enableFreefallMcp: z.boolean().optional(),
  desktopQA: DesktopQaSettingsPatchSchema.optional(),
  swarmMode: SwarmModeSettingsSchema.optional(),
  swarmRoleKind: SwarmRoleKindSchema.optional(),
});
export {
  workspaceTeamStateOutputSchema as WorkspaceTeamStateOutputSchema,
  previewCommanderPromptInputSchema as PreviewCommanderPromptInputSchema,
};
export const previewCommanderPromptOutputSchema = z.object({
  presetId: z.string(),
  catalogFresh: z.boolean().optional(),
  catalogVersion: z.string().nullable().optional(),
  swarmMode: SwarmModeSummarySchema.optional(),
  commanderPrompt: z.string(),
  rolePrompt: z.string().nullable(),
  resolvedMembers: z.array(ResolvedMemberSummarySchema),
});
export const rosterCallDetailInputSchema = z.object({
  agentId: z.string().min(1),
  callId: z.string().min(1).optional(),
  timestamp: z.string().optional(),
});
export const rosterCallDetailOutputSchema = z.object({
  found: z.boolean(),
  source: RosterCallSourceSchema.nullable(),
  recordedAt: z.string().nullable(),
  snapshot: RosterSnapshotSchema.nullable(),
  error: z.string().nullable(),
});
export const clearSessionOverridesInputSchema = z.object({
  agentId: z.string().min(1),
  roleId: z.string().trim().min(1).max(48).optional(),
  clearAll: z.boolean().optional(),
});
export const clearSessionOverridesOutputSchema = z.object({
  ok: z.boolean(),
  sessionMemberOverrides: SessionMemberOverridesMapSchema,
  error: z.string().nullable(),
});
export const setSessionTitleManagementInputSchema = z.strictObject({
  agentId: z.string().trim().min(1),
  enabled: z.boolean(),
});
export const setSessionTitleManagementOutputSchema = SessionTitleManagementSummarySchema.omit({ capabilityReason: true }).extend({
  ok: z.boolean(),
  reloaded: z.boolean(),
  reloadRequired: z.boolean(),
  error: z.string().nullable(),
});
export const reloadIdleSessionsInputSchema = z.object({});
export const reloadIdleSessionsOutputSchema = z.object({
  ok: z.boolean(),
  reloadedCount: z.number().int().min(0),
  skippedRunningCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  error: z.string().nullable(),
});
export const archiveStaleSubagentsInputSchema = z.strictObject({
  commanderId: z.string().trim().min(1).optional(),
  includeAllCommanders: z.boolean().optional(),
}).refine(input => {
  // Only a literally empty object may use the legacy host-wide default.
  if (Object.keys(input).length === 0) return true;
  if (input.commanderId) return input.includeAllCommanders !== true;
  return !Object.hasOwn(input, "commanderId") && input.includeAllCommanders === true;
}, "请指定单个指挥或明确选择全部指挥。");
export const archiveStaleSubagentsOutputSchema = z.object({
  ok: z.boolean(),
  archivedCount: z.number().int().min(0),
  keptWarmCount: z.number().int().min(0),
  skippedBusyCount: z.number().int().min(0),
  skippedWorktreeCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  error: z.string().nullable(),
});

export const getProviderCatalogRpc = defineRpc({
  name: "team.provider_catalog", input: providerCatalogInputSchema, output: providerCatalogOutputSchema,
});
export const getProviderControlsRpc = defineRpc({
  name: "team.provider_controls", input: providerControlsInputSchema, output: providerControlsOutputSchema,
});
export const getSessionTeamStateRpc = defineRpc({
  name: "team.session_state", input: sessionTeamStateInputSchema, output: sessionTeamStateOutputSchema,
});
export const setSessionTeamModeRpc = defineRpc({
  name: "team.set_session_mode", input: setSessionTeamModeInputSchema, output: setSessionTeamModeOutputSchema,
});
export const getWorkspaceTeamStateRpc = defineRpc({
  name: "team.workspace_state", input: workspaceTeamStateInputSchema, output: workspaceTeamStateOutputSchema,
});
export const swarmUpdatesSubscription = defineSubscription({
  name: "team.swarm_updates", input: swarmUpdatesInputSchema, event: swarmUpdatesEventSchema,
});
export const getSwarmBoardDetailRpc = defineRpc({
  name: "team.swarm_board_detail", input: swarmBoardDetailInputSchema, output: swarmBoardDetailOutputSchema,
});
export const previewCommanderPromptRpc = defineRpc({
  name: "team.preview_prompt", input: previewCommanderPromptInputSchema, output: previewCommanderPromptOutputSchema,
});
export const getRosterCallDetailRpc = defineRpc({
  name: "team.roster_call_detail", input: rosterCallDetailInputSchema, output: rosterCallDetailOutputSchema,
});
export const clearSessionOverridesRpc = defineRpc({
  name: "team.clear_session_overrides", input: clearSessionOverridesInputSchema, output: clearSessionOverridesOutputSchema,
});
export const setSessionTitleManagementRpc = defineRpc({
  name: "team.set_session_title_management", input: setSessionTitleManagementInputSchema, output: setSessionTitleManagementOutputSchema,
});
export const reloadIdleSessionsRpc = defineRpc({
  name: "team.reload_idle_sessions", input: reloadIdleSessionsInputSchema, output: reloadIdleSessionsOutputSchema,
});
export const archiveStaleSubagentsRpc = defineRpc({
  name: "team.archive_stale_subagents", input: archiveStaleSubagentsInputSchema, output: archiveStaleSubagentsOutputSchema,
});

export type ProviderCatalogControl = z.infer<typeof ProviderCatalogControlSchema>;
export type ProviderCatalogMode = z.infer<typeof ProviderCatalogModeSchema>;
export type ProviderCatalogThinkingOption = z.infer<typeof ProviderCatalogThinkingOptionSchema>;
export type ProviderCatalogModel = z.infer<typeof ProviderCatalogModelSchema>;
export type ProviderCatalogEntry = z.infer<typeof ProviderCatalogEntrySchema>;
export type MemberResolutionStatus = z.infer<typeof MemberResolutionStatusSchema>;
export type AgentSyncStatus = z.infer<typeof AgentSyncStatusSchema>;
export type ResolvedMemberSummary = z.infer<typeof ResolvedMemberSummarySchema>;
type ParsedWorkspaceTeamAgent = z.infer<typeof WorkspaceTeamAgentSchema>;
type AgentLocationFields = "agentWorkspaceId" | "cwd" | "isExternalWorktree";
export type WorkspaceTeamAgent = Omit<ParsedWorkspaceTeamAgent, AgentLocationFields> & Partial<Pick<ParsedWorkspaceTeamAgent, AgentLocationFields>>;
export type ProviderCatalogInput = z.infer<typeof providerCatalogInputSchema>;
export type ProviderCatalogOutput = z.infer<typeof providerCatalogOutputSchema>;
export type ProviderControlsInput = z.infer<typeof providerControlsInputSchema>;
export type ProviderControlsOutput = z.infer<typeof providerControlsOutputSchema>;
export type SessionKind = z.infer<typeof SessionKindSchema>;
export type SessionCapabilitiesSummary = z.infer<typeof SessionCapabilitiesSummarySchema>;
export type SessionTeamStateInput = z.infer<typeof sessionTeamStateInputSchema>;
export type SessionTeamStateOutput = z.infer<typeof sessionTeamStateOutputSchema>;
export type SetSessionTeamModeInput = z.infer<typeof setSessionTeamModeInputSchema>;
export type SetSessionTeamModeOutput = z.infer<typeof setSessionTeamModeOutputSchema>;
export type WorkspaceTeamStateInput = z.infer<typeof workspaceTeamStateInputSchema>;
export type WorkspaceTeamStateOutput = z.infer<typeof workspaceTeamStateOutputSchema>;
export type WorkspaceSwarmTaskSummary = z.infer<typeof WorkspaceSwarmTaskSummarySchema>;
export type WorkspaceSwarmMessageSummary = z.infer<typeof WorkspaceSwarmMessageSummarySchema>;
export type WorkspaceSwarmBoardCounts = z.infer<typeof WorkspaceSwarmBoardCountsSchema>;
export type WorkspaceSwarmBoardSummary = z.infer<typeof WorkspaceSwarmBoardSummarySchema>;
export type SwarmUpdatesInput = z.infer<typeof swarmUpdatesInputSchema>;
export type SwarmUpdatesEvent = z.infer<typeof swarmUpdatesEventSchema>;
export type SwarmBoardDetailInput = z.infer<typeof swarmBoardDetailInputSchema>;
export type SwarmBoardDetailOutput = z.infer<typeof swarmBoardDetailOutputSchema>;
export type SessionTitleManagementSummary = z.infer<typeof SessionTitleManagementSummarySchema>;
export type SetSessionTitleManagementInput = z.infer<typeof setSessionTitleManagementInputSchema>;
export type SetSessionTitleManagementOutput = z.infer<typeof setSessionTitleManagementOutputSchema>;
export type PreviewCommanderPromptInput = z.infer<typeof previewCommanderPromptInputSchema>;
export type PreviewCommanderPromptOutput = z.infer<typeof previewCommanderPromptOutputSchema>;
export type RosterCallDetailInput = z.infer<typeof rosterCallDetailInputSchema>;
export type RosterCallDetailOutput = z.infer<typeof rosterCallDetailOutputSchema>;
export type ClearSessionOverridesInput = z.infer<typeof clearSessionOverridesInputSchema>;
export type ClearSessionOverridesOutput = z.infer<typeof clearSessionOverridesOutputSchema>;
export type ReloadIdleSessionsInput = z.infer<typeof reloadIdleSessionsInputSchema>;
export type ReloadIdleSessionsOutput = z.infer<typeof reloadIdleSessionsOutputSchema>;
export type ArchiveStaleSubagentsInput = z.infer<typeof archiveStaleSubagentsInputSchema>;
export type ArchiveStaleSubagentsOutput = z.infer<typeof archiveStaleSubagentsOutputSchema>;

export { DesktopQaHealthSnapshotSchema, DesktopQaMetricsSummarySchema, DesktopQaStatusOutputSchema, DesktopQaStatusV2Schema,
  type DesktopQaHealthSnapshot, type DesktopQaMetricsSummary, type DesktopQaStatusOutput, type DesktopQaStatusV2,
} from "./freefall-contracts.ts";
const qaWorkspace = z.string().trim().min(1).optional();
export const DesktopQaStatusInputSchema = z.strictObject({
  workspaceId: qaWorkspace, detailVersion: z.union([z.literal(1), z.literal(2)]).optional(),
});
export type DesktopQaStatusInput = z.infer<typeof DesktopQaStatusInputSchema>;
export const getDesktopQaStatusRpc = defineRpc({
  name: "team.desktop_qa_status", input: DesktopQaStatusInputSchema,
  output: DesktopQaStatusOutputSchema,
});
const refreshScope = z.enum(["diagnostics", "model_recheck"]);
export const DesktopQaRecheckStateSchema = z.enum([
  "not_requested", "pending_authorized_check", "verified_available", "still_blocked", "unavailable",
]);
export const RefreshDesktopQaInputSchema = z.strictObject({
  workspaceId: qaWorkspace, scope: refreshScope, service: z.enum(["decider", "planner", "all"]).optional(),
  provider: DesktopQaDeciderProviderSchema.optional(),
});
// Codes only. The UI localizes these without forwarding provider, command or diagnostic text.
export const RefreshDesktopQaOutputSchema = z.strictObject({
  ok: z.boolean(), enabled: z.boolean(), scope: refreshScope, refreshedAt: z.int().nonnegative(),
  recheckState: DesktopQaRecheckStateSchema, status: DesktopQaStatusOutputSchema.optional(),
  message: z.enum(["disabled", "diagnostics_refreshed", "refresh_failed", ...DesktopQaRecheckStateSchema.options]).nullable(),
  error: z.enum(["disabled", "not_configured", "not_authorized", "unavailable", "timeout", "refresh_failed",
    "quota_exhausted", "rate_limited", "authentication_failed", "provider_unavailable", "unknown"]).nullable(),
}).refine(({ status, enabled, scope, recheckState }) =>
  (!status || status.enabled === enabled) && (scope === "model_recheck" || recheckState === "not_requested"));
export type DesktopQaRecheckState = z.infer<typeof DesktopQaRecheckStateSchema>;
export type RefreshDesktopQaInput = z.infer<typeof RefreshDesktopQaInputSchema>;
export type RefreshDesktopQaOutput = z.infer<typeof RefreshDesktopQaOutputSchema>;
export const refreshDesktopQaRpc = defineRpc({
  name: "team.desktop_qa_refresh", input: RefreshDesktopQaInputSchema, output: RefreshDesktopQaOutputSchema,
});
