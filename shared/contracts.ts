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
  detectSensitiveSwarmSecret, MAX_SWARM_MESSAGE_CHARS, MAX_SWARM_MESSAGES, MAX_SWARM_TASKS,
  SwarmBoardSnapshotSchema, SwarmClaimStatusSchema, SwarmContractStatusSchema,
  SwarmReviewRulingDecisionSchema, SwarmReviewRulingSchema,
  SwarmFailureSchema, SwarmIntegrationStatusSchema, SwarmMessageKindSchema, SwarmFeedbackSchema, SwarmHintSchema, SwarmRunStatusSchema, SwarmTaskStatusSchema,
} from "./swarm-board.ts";
import { refineSwarmId, SwarmAuthoritativeCapacitySchema } from "./swarm-capacity.ts";
import {
  DEFAULT_SWARM_MAX_PARTICIPANTS, MAX_SWARM_DATE_MS, MAX_SWARM_PENDING_PROPOSALS, MAX_SWARM_PLAN_BATCH,
  MAX_SWARM_WORKER_POST_BATCH, SwarmCapacitySummarySchema, SwarmDispatchStyleSchema, SwarmMaxDepthSchema,
  SwarmModeSettingsSchema, SwarmModeSummarySchema, SwarmTaskClaimModeSchema, SwarmTaskSettlementSchema,
} from "./swarm-mode.ts";
import { PoolWorkerStateSchema } from "./swarm-worker-pool.ts";
import { SwarmWatchdogSummarySchema } from "./swarm-watchdog.ts";
import {
  detectSensitiveSwarmUrlUserinfo, isSafeSwarmPublicId, isSafeSwarmPublicText, redactSwarmReadableText,
  sanitizeSwarmReadableSummary, SwarmCollaborativeSlotInputSchema, SwarmPlanRequestSchema, SwarmPlanTaskSchema,
  SwarmPoolTargetSchema, swarmContractKeyInput, swarmMessageText, swarmUtf8ByteLength, validSwarmWorkspaceTargets,
} from "./swarm-plan.ts";
import { SwarmBriefFieldsSchema, SwarmBriefSummarySchema } from "./swarm-brief.ts";
import { MAX_SWARM_CLAIM_PATHS, SwarmClaimPathSchema, SwarmClaimPathsInputSchema, SwarmFileConflictSchema } from "./swarm-claims.ts";
import {
  SwarmEventKindSchema, SwarmEventQuerySchema, SwarmEventSchema, MAX_SWARM_EVENT_PAGE, DEFAULT_SWARM_EVENT_PAGE,
} from "./swarm-events.ts";
import {
  projectTeamsListInputSchema, projectTeamsListOutputSchema, projectTeamPreviewInputSchema, projectTeamPreviewOutputSchema,
  projectTeamExportInputSchema, projectTeamExportOutputSchema,
} from "./project-team.ts";
import {
  TeamPlanningRequestSchema, prepareTeamPlanningOutputSchema, validateTeamProposalInputSchema, validateTeamProposalOutputSchema,
} from "./team-planning.ts";

export * from "./project-team.ts";
export * from "./team-planning.ts";
export { SwarmModeSummarySchema, type SwarmModeSummary } from "./swarm-mode.ts";
export { SwarmEventSchema, SwarmEventKindSchema, type SwarmEvent, type SwarmEventKind } from "./swarm-events.ts";
export { SwarmBriefSummarySchema, type SwarmBriefSummary } from "./swarm-brief.ts";
export { SwarmFileClaimSchema, SwarmFileConflictSchema, type SwarmFileClaim, type SwarmFileConflict } from "./swarm-claims.ts";
export { SwarmHintSchema, SwarmFailureSchema, type SwarmFailure } from "./swarm-board.ts";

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
  aliases: z.array(z.string()).optional(),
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

// Spread these shapes into the two flat MCP tool schemas before their action refinements.
const mcpId = swarmId.superRefine(refineSwarmId);
const runTarget = { runId: mcpId.optional(), generation: z.int().positive().optional() };
const planAndBoardFields = { ...runTarget, ...SwarmBriefFieldsSchema.partial().shape };
export const swarmPlanExtensionFields = { ...planAndBoardFields, autoDispatch: z.boolean().optional() };
// Expand only into the tasks[] object. The fanout shape shares all other plan fields.
export const swarmPlanTaskExtensionFields = { existingWorkspaceId: SwarmPlanTaskSchema.shape.existingWorkspaceId };
export const swarmBoardExtensionFields = {
  ...planAndBoardFields, paths: SwarmClaimPathsInputSchema.optional(), feedback: SwarmFeedbackSchema.optional(),
  toTaskId: mcpId.optional(),
  kind: SwarmEventKindSchema.optional(), afterSeq: swarmCount.optional(), beforeSeq: z.int().positive().optional(),
};
export const SwarmBoardActionV018Schema = z.enum([
  "read", "claim", "update", "post", "resolve", "complete_run", "reset_corrupted",
  "events", "claim_files", "release_files", "send_back", "set_brief",
]);
export type SwarmBoardActionV018 = z.infer<typeof SwarmBoardActionV018Schema>;

export const SwarmBoardActionV022Schema = z.enum([
  ...SwarmBoardActionV018Schema.options, "claim_next", "post_tasks", "propose_tasks",
]);
export const SwarmResolutionV022Schema = z.enum([
  "accept_contract", "unblock_task", "reassign_task", "drop_task", "set_integration_status", "settle_returned_worktree",
  "reprioritize", "cancel_task", "split_task", "settle_task", "approve_task", "reject_task", "rule_finding",
]);
export type SwarmBoardActionV022 = z.infer<typeof SwarmBoardActionV022Schema>;
export type SwarmResolutionV022 = z.infer<typeof SwarmResolutionV022Schema>;

// Use the plan decoder's compact strings and normalized slot paths on both MCP entry points.
const planTask = SwarmPlanTaskSchema.shape;
export const SwarmWorkerPostTaskSchema = z.strictObject({
  roleId: planTask.roleId, title: planTask.title, goal: planTask.goal,
  writePaths: SwarmCollaborativeSlotInputSchema.shape.writePaths.unwrap().min(1).max(16).optional(),
  dependsOn: planTask.dependsOn.unwrap().min(1).max(16).optional(),
});
export type SwarmWorkerPostTask = z.infer<typeof SwarmWorkerPostTaskSchema>;
export const swarmPlanV022ExtensionFields = {
  ...swarmPlanExtensionFields, pool: SwarmPlanRequestSchema.shape.pool, expectedVersion: SwarmPlanRequestSchema.shape.expectedVersion,
};
export const swarmPlanTaskV022ExtensionFields = {
  ...swarmPlanTaskExtensionFields, candidate: planTask.candidate, priority: planTask.priority, claimMode: planTask.claimMode,
  maxParticipants: planTask.maxParticipants, quorum: planTask.quorum, settlement: planTask.settlement, slots: planTask.slots,
};
export const swarmPlanV022InputSchema = SwarmPlanRequestSchema;
export type SwarmPlanV022Input = z.infer<typeof swarmPlanV022InputSchema>;

const claimId = mcpId.max(64).refine(isSafeSwarmPublicId).refine(value => !detectSensitiveSwarmUrlUserinfo(value));
export const swarmBoardV022ExtensionFields = {
  ...swarmBoardExtensionFields, claimId: claimId.optional(), priority: planTask.priority, next: z.boolean().optional(),
  tasks: z.array(SwarmWorkerPostTaskSchema).min(1).max(MAX_SWARM_WORKER_POST_BATCH).optional(),
};

const { operationId: boardId, runId, brief, briefAcceptance, briefNonGoals, briefWritePaths } = SwarmPlanRequestSchema.shape;
export const swarmBoardV022InputSchema = z.strictObject({
  action: SwarmBoardActionV022Schema,
  ...swarmBoardV022ExtensionFields,
  // Both MCP tools refuse or clean the same text, and name the field at fault.
  runId, brief, briefAcceptance, briefNonGoals, briefWritePaths,
  toTaskId: boardId.optional(), feedback: swarmMessageText("feedback").optional(),
  operationId: boardId.optional(), taskId: boardId.optional(), expectedVersion: swarmCount.optional(),
  attempt: z.int().positive().optional(), status: SwarmTaskStatusSchema.optional(),
  waitingOn: z.array(boardId).max(64).optional(),
  integrationStatus: SwarmIntegrationStatusSchema.exclude(["none"]).optional(),
  summary: swarmMessageText("summary").optional(), evidence: swarmMessageText("evidence").optional(),
  blocker: swarmMessageText("blocker").optional(), body: swarmMessageText("body").optional(),
  messageKind: SwarmMessageKindSchema.optional(),
  toAgentId: boardId.optional(), toRoleId: planTask.roleId.optional(),
  contractKey: swarmContractKeyInput.optional(), contractValue: planTask.goal.optional(), breaking: z.boolean().optional(),
  resolution: SwarmResolutionV022Schema.optional(),
  messageId: boardId.optional(), decision: SwarmReviewRulingDecisionSchema.optional(), reason: swarmMessageText("reason").optional(),
  sinceRevision: swarmCount.optional(), beforeRevision: z.int().positive().optional(),
  includeCompleted: z.boolean().optional(), limit: z.int().min(1).max(MAX_SWARM_MESSAGES).optional(),
}).superRefine((data, ctx) => {
  const { action, operationId, taskId, expectedVersion, messageKind, resolution } = data;
  function invalid(field: keyof typeof data, message = `${action} 需要填写 ${field}。`) {
    ctx.addIssue({ code: "custom", path: [field], message });
  }
  const posting = action === "post_tasks" || action === "propose_tasks";
  const files = action === "claim_files" || action === "release_files";
  const returning = action === "send_back";
  const accept = action === "resolve" && (resolution === "accept_contract" || (!resolution && data.contractKey));
  const ruling = action === "resolve" && resolution === "rule_finding";
  if (action !== "read" && action !== "events") {
    if (!operationId) invalid("operationId");
    const append = action === "post" && messageKind && messageKind !== "contract";
    const allowZero = action === "set_brief" || action === "complete_run" || action === "reset_corrupted" || action === "post";
    if ((!append && expectedVersion === undefined) || (!allowZero && expectedVersion === 0)) {
      let source = "taskVersion（任务的 version）";
      if (action === "claim_next") source = "workerVersion";
      else if (posting || (action === "update" && data.claimId)) source = "claimVersion";
      else if (accept) source = "contractVersion（契约提案的 version）";
      else if (ruling) source = "messageRevision（首次用消息 revision，改判用 ruling.revision）";
      else if (action === "post") source = "来源任务的 taskVersion，指挥未指定任务时用黑板 revision";
      else if (resolution === "settle_returned_worktree") source = "黑板 revision";
      else if (allowZero) source = "黑板 revision（首次 set_brief 或重置损坏运行时填 0）";
      invalid("expectedVersion", `${action} 的 expectedVersion 请填 ${source}。`);
    }
  }
  if ((files || returning || action === "claim" || action === "update" || (action === "resolve" && !accept && !ruling)) && !taskId) {
    invalid("taskId");
  }
  if (ruling) {
    if (!data.messageId) invalid("messageId");
    if (!data.decision) invalid("decision");
    if (!data.reason) invalid("reason");
  } else {
    if (data.messageId) invalid("messageId", "仅 rule_finding 使用 messageId。");
    if (data.decision) invalid("decision", "仅 rule_finding 使用 decision。");
    if (data.reason && resolution !== "approve_task" && resolution !== "reject_task" && resolution !== "cancel_task") {
      invalid("reason", "仅 rule_finding、approve_task、reject_task、cancel_task 使用 reason。");
    }
  }
  if (accept && !data.contractKey) invalid("contractKey");
  if (resolution && action !== "resolve") invalid("resolution", "仅 resolve 使用 resolution，请移除此字段。");
  if (resolution === "set_integration_status" && !data.integrationStatus) invalid("integrationStatus");
  if ((files || returning || resolution === "settle_returned_worktree") && !data.attempt) invalid("attempt");
  if (files !== !!data.paths) invalid("paths", "claim_files 和 release_files 需要 paths，其他操作请省略。");
  if (returning !== !!data.feedback) invalid("feedback", "send_back 需要 feedback，其他操作请省略。");
  if (action === "set_brief" ? !data.brief : Object.keys(data).some(key => key.startsWith("brief"))) {
    invalid("brief", "set_brief 需要 brief，其他操作请省略所有 brief 字段。");
  }
  if (action === "update" && !data.status) invalid("status");
  if (data.beforeRevision !== undefined && (action !== "read" || data.sinceRevision !== undefined)) {
    invalid("beforeRevision", "仅 read 可用 beforeRevision，与 sinceRevision 二选一。");
  }
  if (action === "events") {
    if (data.beforeSeq !== undefined && data.afterSeq !== undefined) invalid("afterSeq", "afterSeq 与 beforeSeq 二选一。");
    if (data.limit && data.limit > MAX_SWARM_EVENT_PAGE) {
      invalid("limit", `events 的 limit 上限为 ${MAX_SWARM_EVENT_PAGE}，实际为 ${data.limit}，请减小每页条数。`);
    }
  } else if (data.kind || data.beforeSeq !== undefined || data.afterSeq !== undefined) {
    invalid(data.kind ? "kind" : data.beforeSeq !== undefined ? "beforeSeq" : "afterSeq", "仅 events 可用 kind、beforeSeq 和 afterSeq。");
  }
  if (action === "post") {
    if (!messageKind) invalid("messageKind");
    if (messageKind === "contract" && !data.contractKey) invalid("contractKey");
    if (messageKind !== "contract" && (data.contractValue || data.breaking !== undefined)) {
      invalid(data.contractValue ? "contractValue" : "breaking", "仅 contract 可用 contractValue 和 breaking，普通消息请填 body。");
    }
    if (!data.body && !data.contractValue && !data.summary) invalid("body", "请填写消息 body 或 summary，契约可填写 contractValue。");
    const targets = [data.toAgentId, data.toRoleId, data.toTaskId].filter(Boolean).length;
    if (targets > 1 || (messageKind === "mention" && !targets) || (messageKind === "contract" && targets)) {
      invalid(data.toTaskId ? "toTaskId" : data.toRoleId ? "toRoleId" : "toAgentId",
        "toAgentId、toRoleId、toTaskId 至多填一个，mention 必填一个，contract 全部省略。");
    }
  }
  if (posting && !data.claimId) invalid("claimId");
  if (data.claimId && !(posting || files || returning || action === "update" || resolution === "settle_task")) {
    invalid("claimId", `${action} 请省略 claimId。`);
  }
  if ((posting || resolution === "split_task") !== !!data.tasks) {
    invalid("tasks", "post_tasks、propose_tasks 和 split_task 需要 tasks，其他操作请省略。");
  }
  if (resolution === "split_task" && data.tasks?.length === 1) invalid("tasks", "split_task 至少需要两个子任务。");
  if ((resolution === "reprioritize") !== (data.priority !== undefined)) invalid("priority", "仅 reprioritize 需要 priority。");
  if (data.next !== undefined && (action !== "update" || data.status !== "done" || !data.claimId)) {
    invalid("next", "仅 update 到 done 且带 claimId 时可用 next。");
  }
  if (resolution === "settle_task" && !data.evidence) invalid("evidence", "settle_task 需要在 evidence 中填写结算依据。");
  if (action === "update" && data.status === "done") {
    if (!data.evidence && (data.claimId || !data.summary)) invalid("evidence", "done 需要 evidence，请填写完成事项和验证结果。");
    if (data.claimId && data.waitingOn?.length) invalid("waitingOn", "done 时请清空 waitingOn。");
    if (data.next && data.blocker) invalid("blocker", "done 并续领时请省略 blocker。");
  }
  if (action === "update" && data.claimId && data.status === "failed" && !data.evidence && !data.blocker) {
    invalid("blocker", "failed 需要填写 blocker 或 evidence。");
  }
  if (action === "update" && data.status === "blocked" && !data.blocker && !data.waitingOn?.length) {
    invalid("blocker", "blocked 需要填写 blocker 或 waitingOn。");
  }
});
export type SwarmBoardV022Input = z.infer<typeof swarmBoardV022InputSchema>;

const taskMutation = {
  ...runTarget, operationId: mcpId, taskId: mcpId, expectedVersion: z.int().positive(), attempt: z.int().positive(),
};
export const ClaimFilesInputSchema = z.strictObject({
  ...taskMutation, action: z.literal("claim_files"), paths: SwarmClaimPathsInputSchema,
});
export const ReleaseFilesInputSchema = ClaimFilesInputSchema.extend({ action: z.literal("release_files") });
export const SendBackInputSchema = z.strictObject({
  ...taskMutation, action: z.literal("send_back"), feedback: SwarmFeedbackSchema,
});
export const SetBriefInputSchema = SwarmBriefFieldsSchema.extend({
  ...runTarget, action: z.literal("set_brief"), operationId: mcpId, expectedVersion: swarmCount,
});
export const ClaimFilesConflictOutputSchema = z.strictObject({
  ok: z.literal(false), code: z.literal("FILE_CLAIM_CONFLICT"), conflicts: z.array(SwarmFileConflictSchema).min(1).max(16),
  eventSeq: swarmCount.optional(), hint: SwarmHintSchema.optional(), retry: SwarmFailureSchema.shape.retry,
});
const taskMutationResult = {
  ok: z.literal(true), status: SwarmRunStatusSchema, runId: swarmId, generation: z.int().positive(),
  revision: swarmCount, eventSeq: swarmCount, taskId: swarmId, taskVersion: z.int().positive(),
  attempt: z.int().positive(), replayed: z.boolean(),
};
const fileResults = z.array(SwarmClaimPathSchema).max(MAX_SWARM_CLAIM_PATHS);
export const ClaimFilesOutputSchema = z.strictObject({
  ...taskMutationResult, claimedPaths: fileResults, alreadyHeldPaths: fileResults,
});
export const ReleaseFilesOutputSchema = z.strictObject({ ...taskMutationResult, releasedPaths: fileResults });
export const SendBackOutputSchema = z.strictObject({
  ...taskMutationResult, status: z.literal("active"), taskStatus: z.literal("pending"),
  returnedBy: swarmId, reviewedBy: swarmId, feedback: SwarmFeedbackSchema,
});
export type ClaimFilesInput = z.input<typeof ClaimFilesInputSchema>;
export type ClaimFilesOutput = z.infer<typeof ClaimFilesOutputSchema>;
export type ClaimFilesConflictOutput = z.infer<typeof ClaimFilesConflictOutputSchema>;
export type ReleaseFilesInput = z.input<typeof ReleaseFilesInputSchema>;
export type ReleaseFilesOutput = z.infer<typeof ReleaseFilesOutputSchema>;
export type SendBackInput = z.input<typeof SendBackInputSchema>;
export type SendBackOutput = z.infer<typeof SendBackOutputSchema>;
export type SetBriefInput = z.input<typeof SetBriefInputSchema>;

const publicSummary = swarmSummaryText.min(1).max(300).refine(isSafeSwarmPublicText);
const readableText = z.string().refine(value => redactSwarmReadableText(value) === value);
const collaborationSummary = readableText.max(300);
const readableSummary = z.string().min(1).max(300).refine(value => sanitizeSwarmReadableSummary(value) === value);
export const SwarmWaitingRefSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("task"), taskId: swarmId }),
  z.strictObject({ kind: z.literal("contract"), contractKey: swarmId, version: z.int().positive().nullable() }),
  z.strictObject({ kind: z.literal("external"), label: readableSummary }),
]);
export type SwarmWaitingRef = z.infer<typeof SwarmWaitingRefSchema>;
export const SwarmReviewSummarySchema = z.strictObject({
  returnedBy: swarmId, reviewedBy: swarmId, feedback: readableSummary,
  attempt: z.int().positive(), returnedAtMs: swarmCount,
});
export type SwarmReviewSummary = z.infer<typeof SwarmReviewSummarySchema>;

// Build once per authorized view. An ID with an @ suffix can still be a literal task or contract key.
export function createSwarmWaitingRefResolver(
  tasks: readonly { taskId: string }[], contracts: readonly { contractKey: string; version: number }[],
) {
  const taskIds = new Set(tasks.map(task => task.taskId));
  const keys = new Set(contracts.map(item => item.contractKey));
  const versions = new Map(contracts.map(item => [item.contractKey + "@" + item.version, item]));
  return (waitingOn: readonly string[], self?: string): SwarmWaitingRef[] => {
    const refs = new Map<string, SwarmWaitingRef>();
    for (const value of waitingOn) {
      const contract = versions.get(value);
      let ref: SwarmWaitingRef;
      if (value !== self && taskIds.has(value)) ref = { kind: "task", taskId: value };
      else if (value !== self && keys.has(value)) ref = { kind: "contract", contractKey: value, version: null };
      else if (value !== self && contract) ref = { kind: "contract", contractKey: contract.contractKey, version: contract.version };
      else ref = { kind: "external", label: sanitizeSwarmReadableSummary(value) };
      if (ref.kind !== "external" && (!isSafeSwarmPublicId(value) || redactSwarmReadableText(value) !== value)) {
        ref = { kind: "external", label: "[REDACTED]" };
      }
      refs.set(JSON.stringify(ref), ref);
      if (refs.size === 512) break;
    }
    return [...refs.values()];
  };
}

const collaborationId = swarmId.refine(isSafeSwarmPublicId);
const poolId = collaborationId.refine(value => !detectSensitiveSwarmUrlUserinfo(value));
const poolSummary = publicSummary.refine(value => !detectSensitiveSwarmUrlUserinfo(value));
const participantCount = swarmCount.max(DEFAULT_SWARM_MAX_PARTICIPANTS);
export const SwarmTaskParticipantSummarySchema = z.strictObject({
  claimId, slotId: poolId.optional(), workerId: poolId, agentId: poolId, roleId: poolId, workspaceId: poolId.optional(),
  status: SwarmClaimStatusSchema, summary: collaborationSummary.optional(), updatedAtMs: swarmCount,
});
export type SwarmTaskParticipantSummary = z.infer<typeof SwarmTaskParticipantSummarySchema>;
const participants = z.array(SwarmTaskParticipantSummarySchema).max(DEFAULT_SWARM_MAX_PARTICIPANTS)
  .refine(rows => new Set(rows.map(row => row.claimId)).size === rows.length);
export const SwarmPendingReasonSchema = z.enum([
  "ready", "waiting_dependency", "waiting_resource", "waiting_role_capacity", "waiting_approval",
]);
export type SwarmPendingReason = z.infer<typeof SwarmPendingReasonSchema>;
export const WorkspaceSwarmTaskSummarySchema = z.strictObject({
  priority: planTask.priority, claimMode: planTask.claimMode, settlement: planTask.settlement,
  quorum: planTask.quorum, maxParticipants: planTask.maxParticipants,
  participantCount: participantCount.optional(), submittedCount: participantCount.optional(),
  pendingReason: SwarmPendingReasonSchema.optional(), participants: participants.optional(),
  attempt: z.int().positive().optional(), waitingRefs: z.array(SwarmWaitingRefSchema).max(512).optional(),
  blockerSummary: readableSummary.nullish(), needsContractReview: z.boolean().optional(),
  ownerWorkspaceId: swarmId.nullish(), ownerNavigable: z.boolean().optional(),
  claimCount: swarmCount.max(64).optional(), reviewSummary: SwarmReviewSummarySchema.nullish(),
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
  revision: z.int().positive().optional(),
  ruling: SwarmReviewRulingSchema.optional(),
  kind: SwarmMessageKindSchema,
  fromAgentId: swarmId,
  fromRoleId: swarmId,
  toAgentId: swarmId.nullable(),
  toRoleId: swarmId.nullable(),
  toTaskId: swarmId.refine(isSafeSwarmPublicId).nullish(),
  taskId: swarmId.nullable(),
  body: readableText.max(MAX_SWARM_MESSAGE_CHARS),
  createdAtMs: swarmCount,
});
export const WorkspaceSwarmContractSummarySchema = z.strictObject({
  contractKey: collaborationId,
  version: z.int().positive(),
  status: SwarmContractStatusSchema,
  summary: collaborationSummary,
  taskId: collaborationId.nullable(),
  breaking: z.boolean(),
  updatedAtMs: swarmCount,
});
export const WorkspaceSwarmFileClaimSummarySchema = z.strictObject({
  claimId: claimId.optional(), slotAttempt: z.int().positive().optional(),
  path: SwarmClaimPathSchema.refine(isSafeSwarmPublicText),
  taskId: collaborationId,
  ownerAgentId: collaborationId,
  ownerRoleId: collaborationId,
  isolation: z.enum(["inherit", "worktree"]),
  workspaceId: collaborationId.nullable(),
  claimedAtMs: swarmCount,
});
export const WorkspaceSwarmAgentTitleSchema = z.strictObject({
  agentId: swarmId,
  title: swarmSummaryText
    .refine(value => !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(value))
    .trim().min(1).max(160),
});
export type WorkspaceSwarmAgentTitle = z.infer<typeof WorkspaceSwarmAgentTitleSchema>;

const collaborationFields = {
  removedAgentTitleIds: z.array(swarmId).max(256).optional(),
  agentTitlesAuthoritative: z.boolean().optional(),
  agentTitles: z.array(WorkspaceSwarmAgentTitleSchema).max(256).optional(),
  contracts: z.array(WorkspaceSwarmContractSummarySchema).max(64).optional(),
  fileClaims: z.array(WorkspaceSwarmFileClaimSummarySchema).max(128).optional(),
};

export const SWARM_DASHBOARD_PROJECTION_VERSION = 1;
export const SwarmDashboardProjectionVersionSchema = z.literal(SWARM_DASHBOARD_PROJECTION_VERSION);
export const MAX_SWARM_DASHBOARD_PROJECTION_BYTES = 256 * 1024;
export const MAX_SWARM_DASHBOARD_MEMBERS = 1 + MAX_MEMBER_CONCURRENCY;
export const MAX_SWARM_DASHBOARD_OTHER_AGENTS = 96;
export const MAX_SWARM_DASHBOARD_MESSAGE_ROUTES = 50;
export const MAX_SWARM_DASHBOARD_RECIPIENTS = 12;
export const MAX_SWARM_DASHBOARD_GRAPH_EDGES = 512;
export const MAX_SWARM_DASHBOARD_RETAINED_MESSAGES = MAX_SWARM_MESSAGES;

export const SwarmPoolWorkerSummarySchema = z.strictObject({
  workerId: poolId, agentId: poolId.nullable(), roleId: poolId, provider: poolId, model: poolId.optional(),
  workspaceId: poolId, state: PoolWorkerStateSchema, currentClaimId: claimId.nullable(), currentTaskId: poolId.nullable(),
  completedCount: swarmCount, lastActiveAtMs: swarmCount, idleSinceMs: swarmCount.nullable(),
  retireRequested: z.boolean(), pauseReason: poolSummary.optional(),
}).refine(worker => (worker.currentClaimId === null) === (worker.currentTaskId === null));
const queueCount = swarmCount.max(MAX_SWARM_TASKS);
export const SwarmPoolQueueSummarySchema = z.strictObject({
  ready: queueCount, waitingDependency: queueCount, waitingResource: queueCount, waitingRoleCapacity: queueCount,
  waitingApproval: queueCount, pendingProposals: swarmCount.max(MAX_SWARM_PENDING_PROPOSALS),
});
export const SwarmCoParticipationEdgeSchema = z.strictObject({
  fromAgentId: poolId, toAgentId: poolId, taskId: poolId,
  claimIds: z.array(claimId).min(2).max(DEFAULT_SWARM_MAX_PARTICIPANTS).refine(ids => new Set(ids).size === ids.length),
}).refine(edge => edge.fromAgentId !== edge.toAgentId);
export const SWARM_POOL_PROJECTION_VERSION = 1;
export const SwarmPoolProjectionVersionSchema = z.literal(SWARM_POOL_PROJECTION_VERSION);
export type SwarmPoolProjectionVersion = z.infer<typeof SwarmPoolProjectionVersionSchema>;
const poolProjection = z.strictObject({
  poolProjectionVersion: SwarmPoolProjectionVersionSchema,
  poolVersion: swarmCount,
  desiredByRole: z.record(poolId, SwarmPoolTargetSchema.shape.count),
  workerSummaries: z.array(SwarmPoolWorkerSummarySchema).max(MAX_MEMBER_CONCURRENCY)
    .refine(rows => new Set(rows.map(row => row.workerId)).size === rows.length),
  queueSummary: SwarmPoolQueueSummarySchema,
  coParticipationEdges: z.array(SwarmCoParticipationEdgeSchema).max(MAX_SWARM_DASHBOARD_GRAPH_EDGES).optional(),
});
const poolProjectionFields = poolProjection.partial().shape;
function withinDashboardBudget(projection: object) {
  return swarmUtf8ByteLength(JSON.stringify(projection)) <= MAX_SWARM_DASHBOARD_PROJECTION_BYTES;
}
export const SwarmPoolProjectionSchema = poolProjection.refine(withinDashboardBudget);
export type SwarmPoolWorkerSummary = z.infer<typeof SwarmPoolWorkerSummarySchema>;
export type SwarmPoolQueueSummary = z.infer<typeof SwarmPoolQueueSummarySchema>;
export type SwarmCoParticipationEdge = z.infer<typeof SwarmCoParticipationEdgeSchema>;
export type SwarmPoolProjection = z.infer<typeof SwarmPoolProjectionSchema>;

// A board or delta can carry the negotiated pool fields without the v1 dashboard envelope.
function withinEmbeddedPoolBudget(snapshot: Partial<SwarmPoolProjection>) {
  const { poolProjectionVersion, poolVersion, desiredByRole, workerSummaries, queueSummary, coParticipationEdges } = snapshot;
  if (!desiredByRole && !workerSummaries && !coParticipationEdges) return true;
  return withinDashboardBudget({
    poolProjectionVersion, poolVersion, desiredByRole, workerSummaries, queueSummary, coParticipationEdges,
  });
}

const dashboardAgentFields = {
  agentId: collaborationId,
  roleId: collaborationId.nullable(),
  pendingWakeup: z.boolean(),
  agentWorkspaceId: collaborationId.nullable(),
  navigable: z.boolean(),
};
function validDashboardNavigation(agent: { navigable: boolean; agentWorkspaceId: string | null }) {
  return !agent.navigable || agent.agentWorkspaceId !== null;
}
export const SwarmDashboardMemberSchema = z.strictObject({
  ...dashboardAgentFields,
  roleKind: SwarmRoleKindSchema,
  parentAgentId: collaborationId.nullable(),
  taskId: collaborationId.nullable(),
  status: z.enum(["initializing", "running", "idle", "error"]),
}).refine(validDashboardNavigation);

// Display and navigation only. Directory presence grants no Swarm membership or dispatch rights.
export const SwarmDashboardOtherAgentSchema = z.strictObject({
  ...dashboardAgentFields,
  status: SwarmDashboardMemberSchema.shape.status.exclude(["error"]),
}).refine(validDashboardNavigation);

// Join with recentMessages by messageId. The route never carries a second copy of message text.
export const SwarmDashboardMessageRouteSchema = z.strictObject({
  messageId: collaborationId,
  revision: z.int().positive(),
  toAgentIds: z.array(collaborationId).max(MAX_SWARM_DASHBOARD_RECIPIENTS)
    .refine(ids => new Set(ids).size === ids.length),
  audience: z.enum(["direct", "role", "task", "announcement", "scoped", "unknown"]),
  recipientCount: swarmCount,
  recipientsTruncated: z.boolean(),
  contractKey: collaborationId.optional(),
  contractVersion: z.int().positive().optional(),
}).refine(route => route.recipientsTruncated
  ? route.recipientCount > route.toAgentIds.length
  : route.recipientCount === route.toAgentIds.length)
  .refine(route => route.contractVersion === undefined || route.contractKey !== undefined)
  .refine(route => route.audience !== "announcement" || (route.recipientCount === 0 && route.contractKey === undefined));

export const SwarmDashboardGraphEdgeSchema = z.strictObject({
  fromAgentId: collaborationId,
  toAgentId: collaborationId,
  count: z.int().min(1).max(MAX_SWARM_DASHBOARD_RETAINED_MESSAGES),
  lastRevision: z.int().positive(),
}).refine(edge => edge.fromAgentId !== edge.toAgentId);
const retainedMessageCount = swarmCount.max(MAX_SWARM_DASHBOARD_RETAINED_MESSAGES);
export const SwarmDashboardGraphSchema = z.strictObject({
  edges: z.array(SwarmDashboardGraphEdgeSchema).max(MAX_SWARM_DASHBOARD_GRAPH_EDGES),
  rootAnnouncementCount: retainedMessageCount,
  retainedMessageCount,
  evictedThroughRevision: swarmCount,
  edgesTruncated: z.boolean(),
}).refine(graph => {
  const directedMessages = graph.retainedMessageCount - graph.rootAnnouncementCount;
  const pairs = new Set(graph.edges.map(edge => JSON.stringify([edge.fromAgentId, edge.toAgentId])));
  return directedMessages >= 0 && pairs.size === graph.edges.length &&
    graph.edges.every(edge => edge.count <= directedMessages && edge.lastRevision > graph.evictedThroughRevision);
});

export const SwarmDashboardProjectionV1Schema = z.strictObject({
  ...poolProjectionFields,
  version: SwarmDashboardProjectionVersionSchema,
  rootCommanderId: collaborationId,
  runId: collaborationId.nullable(),
  generation: swarmCount,
  revision: swarmCount,
  members: z.array(SwarmDashboardMemberSchema).max(MAX_SWARM_DASHBOARD_MEMBERS),
  otherAgents: z.array(SwarmDashboardOtherAgentSchema).max(MAX_SWARM_DASHBOARD_OTHER_AGENTS),
  messageRoutes: z.array(SwarmDashboardMessageRouteSchema).max(MAX_SWARM_DASHBOARD_MESSAGE_ROUTES),
  graph: SwarmDashboardGraphSchema,
  membersTotal: swarmCount,
  otherAgentsTotal: swarmCount,
  otherAgentsActiveCount: swarmCount.optional(),
  truncated: z.boolean(),
  directoryComplete: z.boolean(),
}).refine(({ members, otherAgents, rootCommanderId, membersTotal, otherAgentsTotal, otherAgentsActiveCount, truncated }) => {
  const ids = new Set([...members, ...otherAgents].map(agent => agent.agentId));
  return ids.size === members.length + otherAgents.length && otherAgents.every(agent => agent.agentId !== rootCommanderId)
    && membersTotal >= members.length && otherAgentsTotal >= otherAgents.length
    && (otherAgentsActiveCount === undefined || otherAgentsActiveCount <= otherAgentsTotal)
    && (truncated || (membersTotal === members.length && otherAgentsTotal === otherAgents.length));
}).refine(({ graph, messageRoutes, revision, runId }) =>
  (runId !== null || graph.retainedMessageCount === 0) &&
  graph.evictedThroughRevision <= revision && graph.edges.every(edge => edge.lastRevision <= revision) &&
  messageRoutes.length <= graph.retainedMessageCount &&
  new Set(messageRoutes.map(route => route.messageId)).size === messageRoutes.length &&
  messageRoutes.every(route => route.revision > graph.evictedThroughRevision && route.revision <= revision))
  .refine(withinDashboardBudget, "Dashboard projection exceeds the UTF-8 byte limit");

export type SwarmDashboardProjectionVersion = z.infer<typeof SwarmDashboardProjectionVersionSchema>;
export type SwarmDashboardMember = z.infer<typeof SwarmDashboardMemberSchema>;
export type SwarmDashboardOtherAgent = z.infer<typeof SwarmDashboardOtherAgentSchema>;
export type SwarmDashboardMessageRoute = z.infer<typeof SwarmDashboardMessageRouteSchema>;
export type SwarmDashboardGraphEdge = z.infer<typeof SwarmDashboardGraphEdgeSchema>;
export type SwarmDashboardGraph = z.infer<typeof SwarmDashboardGraphSchema>;
export type SwarmDashboardProjectionV1 = z.infer<typeof SwarmDashboardProjectionV1Schema>;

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
  ...collaborationFields,
  ...poolProjectionFields,
  runId: swarmId,
  generation: swarmCount,
  status: SwarmRunStatusSchema,
  revision: swarmCount,
  snapshotUpdatedAtMs: swarmCount.optional(),
  brief: SwarmBriefSummarySchema.nullish(), eventSeq: swarmCount.optional(), evictedThroughSeq: swarmCount.optional(),
  maxDepth: SwarmMaxDepthSchema,
  authoritativeCapacity: SwarmAuthoritativeCapacitySchema,
  counts: WorkspaceSwarmBoardCountsSchema,
  tasks: z.array(WorkspaceSwarmTaskSummarySchema),
  recentMessages: z.array(WorkspaceSwarmMessageSummarySchema).max(MAX_SWARM_DASHBOARD_MESSAGE_ROUTES),
  watchdog: SwarmWatchdogSummarySchema,
}).refine(({ authoritativeCapacity }) => Object.entries(authoritativeCapacity.byRole).every(
  ([key, role]) => !detectSensitiveSwarmSecret(key) && !detectSensitiveSwarmSecret(role.roleId),
), "SENSITIVE_CONTENT_REJECTED").refine(withinEmbeddedPoolBudget);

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
  swarmEnforceDispatch: z.boolean().optional(),
  swarmDispatchStyle: SwarmDispatchStyleSchema.optional(),
  swarmCapacity: SwarmCapacitySummarySchema.optional(),
  swarmBoard: WorkspaceSwarmBoardSummarySchema.optional(),
  dashboardVersion: SwarmDashboardProjectionVersionSchema.optional(),
  poolProjectionVersion: SwarmPoolProjectionVersionSchema.optional(),
  reviewRulingsSupported: z.boolean().optional(),
  activeCommanderId: z.string().nullable().optional(),
  sessionTitleManagement: SessionTitleManagementSummarySchema.optional(),
  sessionMemberOverrides: SessionMemberOverridesMapSchema.default({}),
  resolvedMembers: z.array(ResolvedMemberSummarySchema.extend({
    runningCount: z.number().int().nonnegative().optional(),
    idleCount: z.number().int().nonnegative().optional(),
    availableSlots: z.number().int().nonnegative().optional(),
  })),
  agents: z.array(WorkspaceTeamAgentSchema),
  // Set by hosts that have `team.member_queues`. The panel then keeps its sessions, slots and
  // board current by itself, and reads this whole state again only when the team changes.
  liveRefresh: z.object({
    totalCap: z.number().int().positive().nullable(),
    undispatchableMemberIds: z.array(z.string()),
  }).optional(),
});
export const memberQueuesInputSchema = z.strictObject({
  workspaceId: z.string().min(1),
  commanderId: z.string().min(1),
});
export const memberQueuesOutputSchema = z.object({
  // False once this session no longer leads a team in the workspace.
  ok: z.boolean(),
  members: z.array(WorkspaceTeamAgentSchema.pick({ agentId: true, updatedAt: true, messageQueue: true })),
  // Everyone in the run who is about to wake up, helpers included. Older hosts leave it out,
  // and so does a host that has not read the run yet.
  pendingWakeupAgentIds: z.array(z.string()).optional(),
});
export const swarmUpdatesInputSchema = z.strictObject({
  workspaceId: z.string().trim().min(1),
  rootCommanderId: z.string().trim().min(1).optional(),
});
export const swarmDirectoryUpdatesInputSchema = z.strictObject({
  workspaceId: collaborationId,
  rootCommanderId: collaborationId,
});
export const swarmDirectoryUpdatesEventSchema = z.strictObject({
  ...swarmDirectoryUpdatesInputSchema.shape,
  revision: swarmCount,
  changedAt: swarmCount.max(MAX_SWARM_DATE_MS),
  reason: z.enum(["sync", "dirty", "revoked"]),
});
export const SwarmChangedSectionSchema = z.enum([
  "tasks", "brief", "claims", "contracts", "messages", "events", "capacity", "watchdog",
]);
export type SwarmChangedSection = z.infer<typeof SwarmChangedSectionSchema>;
const sections = z.array(SwarmChangedSectionSchema).max(SwarmChangedSectionSchema.options.length);
export const swarmUpdatesEventSchema = z.strictObject({
  eventSeq: swarmCount.optional(), evictedThroughSeq: swarmCount.optional(), changedTaskIds: z.array(swarmId).max(32).optional(),
  changedSections: sections.optional(), requiresFullRefresh: z.boolean().optional(),
  rootCommanderId: z.string().min(1).nullable(),
  runId: z.string().nullable(),
  generation: swarmCount,
  revision: swarmCount,
  status: SwarmRunStatusSchema.nullable(),
  reason: z.enum(["board", "capacity", "watchdog", "lifecycle", "reset", "sync", "peer_wake"]),
  warningCount: swarmCount,
  errorCount: swarmCount,
  totalAvailableSlots: swarmCount,
  totalReserved: swarmCount,
  updatedAtMs: swarmCount,
}).superRefine((event, ctx) => {
  if (event.rootCommanderId !== null) return;
  if (event.reason !== "sync" || event.runId !== null || event.status !== null ||
      event.revision !== 0 || event.generation !== 0 ||
      event.warningCount !== 0 || event.errorCount !== 0 || event.totalAvailableSlots !== 0 || event.totalReserved !== 0 ||
      (event.eventSeq ?? 0) !== 0 || (event.evictedThroughSeq ?? 0) !== 0 ||
      event.changedTaskIds?.length || event.changedSections?.length || event.requiresFullRefresh) {
    ctx.addIssue({ code: "custom", path: ["rootCommanderId"], message: "Only an empty workspace sync can omit the Root." });
  }
});
const swarmReadProjectionFields = {
  poolProjectionVersion: SwarmPoolProjectionVersionSchema.optional(),
  includeReviewRulings: z.boolean().optional(),
};
export const swarmBoardDetailInputSchema = z.strictObject({
  ...swarmUpdatesInputSchema.shape,
  dashboardVersion: SwarmDashboardProjectionVersionSchema.optional(),
  ...swarmReadProjectionFields,
});
function matchesDashboardSnapshot(
  dashboard: SwarmDashboardProjectionV1,
  snapshot: { runId: string | null; generation: number; revision: number } | null,
) {
  if (!snapshot) return dashboard.runId === null;
  return dashboard.runId === snapshot.runId && dashboard.generation === snapshot.generation &&
    dashboard.revision === snapshot.revision;
}
export const swarmBoardDetailOutputSchema = z.object({
  found: z.boolean(),
  board: WorkspaceSwarmBoardSummarySchema.nullable(),
  dashboard: SwarmDashboardProjectionV1Schema.nullish(),
  // A verified Root can have a directory and capacity before its first run.
  agentTitles: collaborationFields.agentTitles.unwrap().refine(titles =>
    titles.every(({ agentId, title }) => isSafeSwarmPublicId(agentId) && isSafeSwarmPublicText(title))).optional(),
  removedAgentTitleIds: collaborationFields.removedAgentTitleIds.unwrap().refine(ids => ids.every(isSafeSwarmPublicId)).optional(),
  agentTitlesAuthoritative: collaborationFields.agentTitlesAuthoritative,
  authoritativeCapacity: SwarmAuthoritativeCapacitySchema.refine(capacity =>
    Object.entries(capacity.byRole).every(([key, role]) => isSafeSwarmPublicId(key) && isSafeSwarmPublicId(role.roleId))).optional(),
  ok: z.boolean().optional(),
  error: z.string().nullable().optional(),
}).refine(({ dashboard, board }) => !dashboard || matchesDashboardSnapshot(dashboard, board));
const runScope = { workspaceId: swarmId, rootCommanderId: swarmId, runId: swarmId, generation: z.int().positive() };
const rpcError = publicSummary.optional();
const pageFields = {
  ok: z.boolean(), runId: swarmId.nullable(), generation: swarmCount, revision: swarmCount,
  eventSeq: swarmCount, events: z.array(SwarmEventSchema).max(MAX_SWARM_EVENT_PAGE),
  nextAfterSeq: swarmCount, hasMore: z.boolean(), needsResync: z.boolean(), error: rpcError,
};
export const swarmEventsInputSchema = SwarmEventQuerySchema.safeExtend({ ...runScope, ...swarmReadProjectionFields });
export const swarmEventsOutputSchema = z.strictObject({
  ...pageFields, evictedThroughSeq: swarmCount, nextBeforeSeq: z.int().positive().nullable(),
});
export const swarmChangesInputSchema = z.strictObject({
  ...runScope, afterSeq: swarmCount, limit: z.int().min(1).max(MAX_SWARM_EVENT_PAGE).default(DEFAULT_SWARM_EVENT_PAGE),
  dashboardVersion: SwarmDashboardProjectionVersionSchema.optional(),
  ...swarmReadProjectionFields,
});
export const swarmChangesOutputSchema = z.strictObject({
  ...collaborationFields,
  ...poolProjectionFields,
  dashboard: SwarmDashboardProjectionV1Schema.nullish(),
  ...pageFields, evictedThroughSeq: swarmCount.optional(), tasks: z.array(WorkspaceSwarmTaskSummarySchema).max(512), counts: WorkspaceSwarmBoardCountsSchema.optional(),
  authoritativeCapacity: SwarmAuthoritativeCapacitySchema.optional(), watchdog: SwarmWatchdogSummarySchema.optional(),
  recentMessages: z.array(WorkspaceSwarmMessageSummarySchema).max(MAX_SWARM_DASHBOARD_MESSAGE_ROUTES).optional(), brief: SwarmBriefSummarySchema.nullish(),
  changedSections: sections,
}).refine(page => !page.dashboard || matchesDashboardSnapshot(page.dashboard, page))
  .refine(withinEmbeddedPoolBudget);
export const swarmBriefDecisionInputSchema = z.strictObject({
  ...runScope, expectedVersion: swarmCount, briefVersion: z.int().positive(),
  operationId: swarmId, decision: z.enum(["confirm", "cancel"]),
});
export const swarmBriefDecisionOutputSchema = z.strictObject({
  boardStatus: SwarmRunStatusSchema.optional(),
  ok: z.boolean(), revision: swarmCount, eventSeq: swarmCount, brief: SwarmBriefSummarySchema.nullable(), error: rpcError,
});

// The host verifies the caller. Scope IDs select a run and never confer a role.
const poolScope = {
  serverId: poolId.optional(), workspaceId: poolId, rootCommanderId: poolId,
  runId: poolId.optional(), generation: z.int().positive().optional(),
};
const poolWrite = { ...poolScope, operationId: boardId, expectedVersion: swarmCount };
const poolWriteResult = {
  ok: z.boolean(), mode: z.enum(["applied", "proposed", "rejected"]), code: SwarmFailureSchema.shape.code.optional(),
  revision: swarmCount.optional(), poolVersion: swarmCount.optional(), message: poolSummary.optional(), replayed: z.boolean().optional(),
};
const poolTask = SwarmPlanTaskSchema.safeExtend({ writePaths: SwarmCollaborativeSlotInputSchema.shape.writePaths });
export const swarmPoolMutateInputSchema = z.strictObject({
  ...poolWrite,
  action: z.enum(["enqueue", "scale_pool", "reprioritize", "cancel_task", "split_task", "settle_task", "send_back"]),
  pool: swarmPlanV022ExtensionFields.pool,
  tasks: z.array(poolTask).min(1).max(MAX_SWARM_PLAN_BATCH).refine(validSwarmWorkspaceTargets).optional(),
  taskId: poolId.optional(), claimId: claimId.optional(), attempt: z.int().positive().optional(),
  priority: planTask.priority, evidence: swarmMessageText("evidence").optional(), feedback: swarmMessageText("feedback").optional(),
}).superRefine((input, ctx) => {
  const { action, tasks } = input;
  function invalid(field: keyof typeof input) {
    ctx.addIssue({ code: "custom", path: [field], message: "Missing or incompatible pool mutation field" });
  }
  const targeted = action !== "enqueue" && action !== "scale_pool";
  if (targeted !== !!input.taskId) invalid("taskId");
  if (targeted && !input.expectedVersion) invalid("expectedVersion");
  if (action === "scale_pool" ? !input.pool?.length : action !== "enqueue" && input.pool) invalid("pool");
  if ((action === "enqueue" || action === "split_task") !== !!tasks) invalid("tasks");
  if (action === "split_task" && tasks?.length === 1) invalid("tasks");
  if ((action === "reprioritize") !== (input.priority !== undefined)) invalid("priority");
  if ((action === "send_back") !== !!input.attempt) invalid("attempt");
  if ((action === "send_back") !== !!input.feedback) invalid("feedback");
  if ((action === "settle_task") !== !!input.evidence) invalid("evidence");
  if (input.claimId && action !== "send_back" && action !== "settle_task") invalid("claimId");
});
export const swarmPoolMutateOutputSchema = z.strictObject({
  ...poolWriteResult, enqueued: swarmCount.max(MAX_SWARM_PLAN_BATCH).optional(),
});
export const swarmPoolDecideInputSchema = z.strictObject({
  ...poolWrite,
  decision: z.enum(["approve_task", "reject_task", "approve_authorization", "reject_authorization", "accept_finding", "reject_finding"]),
  taskId: poolId.optional(), authorizationId: poolId.optional(), messageId: poolId.optional(),
  reason: swarmMessageText("reason").optional(),
}).refine(input => {
  if (input.decision === "accept_finding" || input.decision === "reject_finding") {
    return !!input.messageId && !!input.reason && input.expectedVersion > 0 && !input.taskId && !input.authorizationId;
  }
  if (input.messageId) return false;
  return input.decision === "approve_task" || input.decision === "reject_task"
    ? !!input.taskId && !input.authorizationId
    : !!input.authorizationId && !input.taskId;
}, "Decision requires the matching target");
export const swarmPoolDecideOutputSchema = z.strictObject(poolWriteResult);
export const swarmPoolDetailInputSchema = z.strictObject({
  ...poolScope, taskId: poolId, includeLateProposals: z.boolean().optional(),
});
const participation = SwarmTaskParticipantSummarySchema.extend({
  status: SwarmClaimStatusSchema.extract(["submitted", "failed", "revoked"]),
  taskAttempt: z.int().positive().optional(), slotAttempt: z.int().positive().optional(),
});
const lateProposalSummary = z.strictObject({
  claimId: claimId.optional(), authorAgentId: poolId, attempt: z.int().positive(),
  status: z.enum(["done", "failed"]), summary: collaborationSummary.optional(), createdAtMs: swarmCount, revision: z.int().positive(),
});
export const swarmPoolDetailOutputSchema = z.strictObject({
  ok: z.boolean(), taskId: poolId, claimMode: SwarmTaskClaimModeSchema, settlement: SwarmTaskSettlementSchema.optional(),
  quorum: planTask.quorum, participants, participations: z.array(participation).max(MAX_SWARM_TASKS),
  lateProposals: z.array(lateProposalSummary).max(MAX_SWARM_TASKS).optional(), code: SwarmFailureSchema.shape.code.optional(),
});
export type SwarmPoolMutateInput = z.input<typeof swarmPoolMutateInputSchema>;
export type SwarmPoolMutateOutput = z.infer<typeof swarmPoolMutateOutputSchema>;
export type SwarmPoolDecideInput = z.input<typeof swarmPoolDecideInputSchema>;
export type SwarmPoolDecideOutput = z.infer<typeof swarmPoolDecideOutputSchema>;
export type SwarmPoolDetailInput = z.input<typeof swarmPoolDetailInputSchema>;
export type SwarmPoolDetailOutput = z.infer<typeof swarmPoolDetailOutputSchema>;

export const SWARM_AUTO_DISPATCH_REASON_CODES = [
  "MODE_CEILING_EXCEEDED", "MODE_CEILING_UNVERIFIED", "MODE_REAPPROVAL_REQUIRED", "LEAD_CEILING_EXCEEDED",
  "TOOL_DISABLED", "PROVIDER_UNAVAILABLE", "CALLER_UNVERIFIED", "WORKSPACE_CREATE_UNAUTHORIZED",
  "LAUNCH_POLICY_DRIFT", "AGENT_IDENTITY_MISMATCH", "CHECKOUT_UNVERIFIED", "BINDING_REJECTED",
] as const;
export const SwarmAutoDispatchReasonCodeSchema = z.enum(SWARM_AUTO_DISPATCH_REASON_CODES);
export type SwarmAutoDispatchReasonCode = z.infer<typeof SwarmAutoDispatchReasonCodeSchema>;
export const SwarmAutoDispatchRuntimeStatusSchema = z.strictObject({
  outcome: z.enum(["manual_fallback", "policy_rejected"]),
  reasonCode: SwarmAutoDispatchReasonCodeSchema,
  recordedAt: z.int().min(1).max(MAX_SWARM_DATE_MS),
});
export const SwarmAutoDispatchStatusSchema = SwarmAutoDispatchRuntimeStatusSchema;
export const swarmRuntimeStatusInputSchema = z.strictObject({});
export const swarmRuntimeStatusOutputSchema = z.strictObject({
  autoDispatchStatus: SwarmAutoDispatchRuntimeStatusSchema.nullable(),
});
export type SwarmAutoDispatchRuntimeStatusOutput = z.infer<typeof SwarmAutoDispatchRuntimeStatusSchema>;
export type SwarmRuntimeStatusOutput = z.infer<typeof swarmRuntimeStatusOutputSchema>;

export const WorkspaceTeamBadgeSchema = z.strictObject({
  swarmRunning: swarmCount.optional(),
  swarmRootCommanderIds: z.array(swarmId).max(32)
    .refine(ids => ids.every((id, index) => index === 0 || ids[index - 1] < id)).optional(),
  workspaceId: swarmId, running: swarmCount, attention: swarmCount, activeRuns: swarmCount,
  drainingRuns: swarmCount, blockedTasks: swarmCount, warnings: swarmCount, errors: swarmCount,
});
export const workspaceBadgesInputSchema = z.strictObject({});
const badgeCursor = { epoch: swarmId, seq: swarmCount };
const badgeRows = z.array(WorkspaceTeamBadgeSchema).max(2048);
export const WorkspaceBadgesSnapshotSchema = z.strictObject({
  type: z.literal("snapshot"), ...badgeCursor, rows: badgeRows, complete: z.boolean(),
});
export const WorkspaceBadgesEventSchema = z.discriminatedUnion("type", [
  WorkspaceBadgesSnapshotSchema,
  z.strictObject({ type: z.literal("delta"), ...badgeCursor, rows: badgeRows, removedWorkspaceIds: z.array(swarmId).max(2048) }),
  z.strictObject({ type: z.literal("reset"), ...badgeCursor }),
]);

export type SwarmEventsInput = z.input<typeof swarmEventsInputSchema>;
export type SwarmEventsOutput = z.infer<typeof swarmEventsOutputSchema>;
export type SwarmChangesInput = z.input<typeof swarmChangesInputSchema>;
export type SwarmChangesOutput = z.infer<typeof swarmChangesOutputSchema>;
export type SwarmBriefDecisionInput = z.infer<typeof swarmBriefDecisionInputSchema>;
export type SwarmBriefDecisionOutput = z.infer<typeof swarmBriefDecisionOutputSchema>;
export type WorkspaceTeamBadge = z.infer<typeof WorkspaceTeamBadgeSchema>;
export type WorkspaceBadgesSnapshot = z.infer<typeof WorkspaceBadgesSnapshotSchema>;
export type WorkspaceBadgesEvent = z.infer<typeof WorkspaceBadgesEventSchema>;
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
  swarmEnforceDispatch: z.boolean().optional(),
  swarmDispatchStyle: SwarmDispatchStyleSchema.optional(),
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
export const getMemberQueuesRpc = defineRpc({
  name: "team.member_queues", input: memberQueuesInputSchema, output: memberQueuesOutputSchema,
});
export const swarmUpdatesSubscription = defineSubscription({
  name: "team.swarm_updates", input: swarmUpdatesInputSchema, event: swarmUpdatesEventSchema,
});
export const swarmDirectoryUpdatesSubscription = defineSubscription({
  name: "team.swarm_directory_updates", input: swarmDirectoryUpdatesInputSchema, event: swarmDirectoryUpdatesEventSchema,
});
export const getSwarmEventsRpc = defineRpc({
  name: "team.swarm_events", input: swarmEventsInputSchema, output: swarmEventsOutputSchema,
});
export const getSwarmRuntimeStatusRpc = defineRpc({
  name: "team.swarm_runtime_status",
  input: swarmRuntimeStatusInputSchema,
  output: swarmRuntimeStatusOutputSchema,
});
export const swarmRuntimeStatusSubscription = defineSubscription({
  name: "team.swarm_runtime_status_updates",
  input: swarmRuntimeStatusInputSchema,
  event: swarmRuntimeStatusOutputSchema,
});
export const getSwarmChangesRpc = defineRpc({
  name: "team.swarm_changes", input: swarmChangesInputSchema, output: swarmChangesOutputSchema,
});
export const decideSwarmBriefRpc = defineRpc({
  name: "team.swarm_brief_decide", input: swarmBriefDecisionInputSchema, output: swarmBriefDecisionOutputSchema,
});
export const mutateSwarmPoolRpc = defineRpc({
  name: "team.swarm_pool_mutate", input: swarmPoolMutateInputSchema, output: swarmPoolMutateOutputSchema,
});
export const decideSwarmPoolRpc = defineRpc({
  name: "team.swarm_pool_decide", input: swarmPoolDecideInputSchema, output: swarmPoolDecideOutputSchema,
});
export const getSwarmPoolDetailRpc = defineRpc({
  name: "team.swarm_pool_detail", input: swarmPoolDetailInputSchema, output: swarmPoolDetailOutputSchema,
});
export const workspaceBadgesSubscription = defineSubscription({
  name: "team.workspace_badges", input: workspaceBadgesInputSchema, event: WorkspaceBadgesEventSchema,
});
export const getWorkspaceBadgesSnapshotRpc = defineRpc({
  name: "team.workspace_badges_snapshot", input: workspaceBadgesInputSchema, output: WorkspaceBadgesSnapshotSchema,
});
export const listProjectTeamsRpc = defineRpc({
  name: "team.project_teams_list", input: projectTeamsListInputSchema, output: projectTeamsListOutputSchema,
});
export const previewProjectTeamRpc = defineRpc({
  name: "team.project_team_preview", input: projectTeamPreviewInputSchema, output: projectTeamPreviewOutputSchema,
});
export const exportProjectTeamRpc = defineRpc({
  name: "team.project_team_export", input: projectTeamExportInputSchema, output: projectTeamExportOutputSchema,
});
export const prepareTeamPlanningRpc = defineRpc({
  name: "team.planning_prepare", input: TeamPlanningRequestSchema, output: prepareTeamPlanningOutputSchema,
});
export const validateTeamProposalRpc = defineRpc({
  name: "team.planning_validate", input: validateTeamProposalInputSchema, output: validateTeamProposalOutputSchema,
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
export type MemberQueuesInput = z.infer<typeof memberQueuesInputSchema>;
export type MemberQueuesOutput = z.infer<typeof memberQueuesOutputSchema>;
export type WorkspaceSwarmTaskSummary = z.infer<typeof WorkspaceSwarmTaskSummarySchema>;
export type WorkspaceSwarmMessageSummary = z.infer<typeof WorkspaceSwarmMessageSummarySchema>;
export type WorkspaceSwarmContractSummary = z.infer<typeof WorkspaceSwarmContractSummarySchema>;
export type WorkspaceSwarmFileClaimSummary = z.infer<typeof WorkspaceSwarmFileClaimSummarySchema>;
export type WorkspaceSwarmBoardCounts = z.infer<typeof WorkspaceSwarmBoardCountsSchema>;
export type WorkspaceSwarmBoardSummary = z.infer<typeof WorkspaceSwarmBoardSummarySchema>;
export type SwarmUpdatesInput = z.infer<typeof swarmUpdatesInputSchema>;
export type SwarmUpdatesEvent = z.infer<typeof swarmUpdatesEventSchema>;
export type SwarmDirectoryUpdatesInput = z.infer<typeof swarmDirectoryUpdatesInputSchema>;
export type SwarmDirectoryUpdatesEvent = z.infer<typeof swarmDirectoryUpdatesEventSchema>;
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
