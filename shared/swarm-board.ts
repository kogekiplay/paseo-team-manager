import { z } from "zod";
import { MemberModelSpecSchema } from "./settings.ts";
import {
  detectSensitiveSwarmSecret, hasSwarmBatchConflict, isSafeSwarmPublicId, isSafeSwarmPublicText, isSensitiveSwarmIssue,
  MAX_MEMBER_MODEL_POOL, MAX_SWARM_CONTRACT_CHARS, MAX_SWARM_PLAN_BATCH, MAX_SWARM_SNAPSHOT_BYTES,
  normalizeSwarmClaimPath, normalizeSwarmWritePath, sanitizeSwarmHint, sanitizeSwarmReadableMessage, sanitizeSwarmReadableSummary,
  sanitizeSwarmText, swarmMessageText, swarmUtf8ByteLength, swarmWritePathsConflict,
  validateSwarmTaskDag, validSwarmWorkspaceTargets, type ExpandedSwarmTask,
} from "./swarm-plan.ts";
import {
  findSwarmFileConflicts, MAX_SWARM_FILE_CLAIMS, MAX_SWARM_TASK_CLAIMS, SwarmClaimPathsInputSchema, SwarmClaimPathsSchema,
  SwarmFileClaimSchema, validSwarmFileClaims, withinSwarmClaimScope, type SwarmClaimContext, type SwarmFileConflict,
} from "./swarm-claims.ts";
import {
  buildSwarmBrief, checkSwarmBriefPlan, SwarmBriefModeSchema, SwarmBriefFieldsSchema, SwarmBriefSchema, withinSwarmBriefScope, type SwarmBriefFields,
} from "./swarm-brief.ts";
import { retireSwarmReservationsForTask, type SwarmReservation, type SwarmReservationLedger } from "./swarm-capacity.ts";
import { matchesSwarmRunScope } from "./swarm-scope.ts";
import {
  DEFAULT_SWARM_MAX_PARTICIPANTS, DEFAULT_SWARM_MAX_POSTING_DEPTH, MAX_SWARM_PARTICIPATION_SUMMARY_CHARS,
  MAX_SWARM_SLOT_AUTO_RETRIES, MAX_SWARM_TASK_PRIORITY, MIN_SWARM_TASK_PRIORITY, SWARM_POOL_PROTOCOL_VERSION,
  SwarmTaskClaimModeSchema, SwarmTaskSettlementSchema,
} from "./swarm-mode.ts";

export { detectSensitiveSwarmSecret, sanitizeSwarmText, sanitizeSwarmHint };

export const SWARM_BOARD_VERSION = 1;
export const MAX_SWARM_TASKS = 512;
export const MAX_SWARM_HANDOFF_NOTES = 64;
export const MAX_SWARM_MESSAGES = 256;
export const MAX_SWARM_MESSAGE_CHARS = 1500;
export { MAX_SWARM_CONTRACT_CHARS, MAX_SWARM_SNAPSHOT_BYTES };
export const DEFAULT_SWARM_INCREMENTAL_LIMIT = 40;
export const SWARM_SNAPSHOT_RETENTION_MS = 24 * 60 * 60 * 1000;
export const MAX_SWARM_OPERATION_RECEIPTS = 1024;
export const MAX_SWARM_POST_DIGESTS = 4096;
export const MAX_SWARM_PLAN_OPERATION_DIGESTS = 1024;
// One retry per worker at 128 seats, about 40 KiB at 320 bytes per receipt.
export const MAX_SWARM_RECENT_POOL_RECEIPTS = 128;
export const SWARM_SNAPSHOT_SOFT_BYTES = 1536 * 1024;
export const SWARM_SNAPSHOT_PRESSURE_BYTES = Math.floor(MAX_SWARM_SNAPSHOT_BYTES * 0.9);
export const SWARM_SNAPSHOT_WARNING = "本次运行的记录快满了，请先让已认领的工人提交结果，结束本次运行后再新开一次。";

export const SwarmRunStatusSchema = z.enum(["active", "draining", "completed"]);
export const SwarmTaskStatusSchema = z.enum(["pending", "claimed", "in_progress", "blocked", "done", "failed"]);
export const SwarmIntegrationStatusSchema = z.enum(["none", "pending_review", "accepted", "merged"]);
export const SwarmMessageKindSchema = z.enum(["finding", "contract", "mention", "evidence", "blocker"]);
export const SwarmContractStatusSchema = z.enum(["proposed", "accepted", "superseded"]);
export const SwarmBoardErrorCodeSchema = z.enum([
  "VERSION_CONFLICT", "OPERATION_ID_CONFLICT", "RUN_DRAINING", "TASK_NOT_FOUND", "TASK_LIMIT_EXCEEDED",
  "UNAUTHORIZED", "INVALID_TRANSITION", "UNMET_DEPENDENCY", "ROLE_MISMATCH", "SENSITIVE_CONTENT_REJECTED",
  "PLAN_IDEMPOTENCY_LIMIT_REACHED", "PAYLOAD_TOO_LARGE", "POST_DIGEST_LIMIT_EXCEEDED", "CONTRACT_NOT_FOUND", "SNAPSHOT_TOO_LARGE", "INVALID_SNAPSHOT",
  "FILE_CLAIM_CONFLICT", "CLAIM_SCOPE_VIOLATION", "CLAIM_LIMIT_EXCEEDED", "CLAIM_INDEX_UNAVAILABLE",
  "REVIEW_NOT_ALLOWED", "REVIEW_ALREADY_INTEGRATED", "DEPENDENT_ALREADY_STARTED", "ACTIVE_HELPERS", "RETURNED_OWNER_EXCLUDED",
  "BRIEF_CONFIRMATION_REQUIRED", "BRIEF_SCOPE_VIOLATION", "BRIEF_FROZEN", "FANOUT_LIMIT",
  "POSTING_LIMIT_EXCEEDED", "NO_READY_TASK", "WORKER_BUSY", "CLAIM_NOT_FOUND", "VERIFICATION_REQUIRED",
]);
export type SwarmRunStatus = z.infer<typeof SwarmRunStatusSchema>;
export type SwarmTaskStatus = z.infer<typeof SwarmTaskStatusSchema>;
export type SwarmIntegrationStatus = z.infer<typeof SwarmIntegrationStatusSchema>;
export type SwarmMessageKind = z.infer<typeof SwarmMessageKindSchema>;
export type SwarmContractStatus = z.infer<typeof SwarmContractStatusSchema>;
export type SwarmBoardErrorCode = z.infer<typeof SwarmBoardErrorCodeSchema>;

export const SwarmHintSchema = z.string().min(1).max(240).refine(value => sanitizeSwarmHint(value) === value);
const SwarmExpectedVersionSchema = z.strictObject({
  name: z.enum(["claimVersion", "taskVersion", "workerVersion", "boardRevision", "contractVersion", "poolVersion", "messageRevision"]),
  current: z.int().nonnegative(),
});
export const SwarmFailureSchema = z.strictObject({
  ok: z.literal(false), code: z.string().min(1).max(80).regex(/^[A-Z][A-Z_0-9]*$/), hint: SwarmHintSchema.optional(),
  retry: z.enum(["same", "read", "no"]).optional(),
  issues: z.array(z.strictObject({ field: SwarmHintSchema, reason: SwarmHintSchema })).min(1).max(3).optional(),
  expected: SwarmExpectedVersionSchema.optional(), currentStatus: SwarmHintSchema.optional(),
  runId: SwarmHintSchema.optional(), generation: z.int().nonnegative().optional(),
});
export type SwarmFailure = z.infer<typeof SwarmFailureSchema>;

const positive = z.int().positive();
const nonnegative = z.int().nonnegative();
const safeText = (max: number) => z.string().min(1).max(max)
  .refine(value => value.trim().length > 0)
  .refine(value => !detectSensitiveSwarmSecret(value), "SENSITIVE_CONTENT_REJECTED");
const id = safeText(256).refine(value => value.trim() === value && !/[\u0000-\u001f]/.test(value));
const note = safeText(MAX_SWARM_MESSAGE_CHARS);
const contractBody = safeText(MAX_SWARM_CONTRACT_CHARS);
const ids = z.array(id).max(MAX_SWARM_TASKS);
const writePath = z.codec(safeText(1024), z.string().min(1).max(1024), {
  decode(path, ctx) {
    try {
      return normalizeSwarmWritePath(path, false);
    } catch {
      ctx.issues.push({ code: "custom", input: path, message: "Invalid write path" });
      return z.NEVER;
    }
  },
  encode: path => path,
});
const scope = { serverId: id, rootCommanderId: id, runId: id, generation: nonnegative };

// Supplied by the host's current identity resolver on every call. A persisted owner ID
// identifies the assignment for reconciliation but cannot attest to a live binding.
export const SwarmActorSchema = z.strictObject({
  ...scope, agentId: id, roleId: id, bound: z.boolean(), leadTaskId: id.optional(),
});
export type SwarmActor = z.infer<typeof SwarmActorSchema>;

const contractRef = z.strictObject({ contractKey: id, version: positive.nullable() });
const inputRef = z.codec(z.union([contractRef, id]), contractRef, {
  decode(value) {
    if (typeof value !== "string") return value;
    const suffix = /@([0-9]+)$/.exec(value);
    return suffix ? { contractKey: value.slice(0, suffix.index), version: Number(suffix[1]) }
      : { contractKey: value, version: null };
  },
  encode: value => value,
});
const taskFields = {
  taskId: id, parentTaskId: id.nullable(), roleId: id, title: note, goal: contractBody,
  dependsOn: ids, writePaths: z.array(writePath).max(MAX_SWARM_TASKS), resources: ids,
  isolation: z.enum(["inherit", "worktree"]), workspaceId: id.nullable(), baseRef: id.nullable(), branchName: id.optional(),
  allowLeadSpawn: z.boolean(), contractRefs: z.array(contractRef).max(MAX_SWARM_TASKS),
};
// Handoff notes are private. Keep the input and persisted fields identical.
const handoffNote = z.string()
  .refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value))
  .trim().min(1).max(MAX_SWARM_MESSAGE_CHARS)
  .refine(value => !detectSensitiveSwarmSecret(value), "SENSITIVE_CONTENT_REJECTED");
const handoffNotes = z.array(handoffNote).max(MAX_SWARM_HANDOFF_NOTES).optional();
export const swarmHandoffFields = {
  blueprintRefs: handoffNotes, decisions: handoffNotes, acceptance: handoffNotes, forbidden: handoffNotes,
};
// Only new registrations need dispatch-safe IDs. Legacy board records retain their original decoder.
export const SwarmDispatchIdentifierSchema = id.refine(isSafeSwarmPublicId);
const candidateIndex = z.int().min(1).max(MAX_MEMBER_MODEL_POOL).optional();
export const SwarmTaskInputSchema = z.strictObject({
  candidate: candidateIndex,
  existingWorkspaceId: SwarmDispatchIdentifierSchema.optional(),
  ...taskFields, taskId: SwarmDispatchIdentifierSchema, roleId: SwarmDispatchIdentifierSchema,
  branchName: SwarmDispatchIdentifierSchema.optional(),
  parentTaskId: taskFields.parentTaskId.default(null), dependsOn: ids.default([]),
  claimScopes: SwarmClaimPathsInputSchema.optional(),
  // Removing a leading "./" can expose whitespace that would change the path on reload.
  writePaths: taskFields.writePaths.refine(paths => paths.every(path =>
    path === path.trim() && !detectSensitiveSwarmSecret(path))).default([]),
  resources: ids.default([]),
  isolation: taskFields.isolation.default("inherit"), workspaceId: SwarmDispatchIdentifierSchema.nullable().default(null),
  baseRef: taskFields.baseRef.default(null), allowLeadSpawn: z.boolean().default(false),
  contractRefs: z.array(inputRef).max(MAX_SWARM_TASKS).default([]),
  ...swarmHandoffFields,
});
export type SwarmTaskInput = z.input<typeof SwarmTaskInputSchema>;
const terminalStatus = z.enum(["done", "failed"]);
const lateProposal = z.strictObject({
  authorAgentId: id, attempt: positive, status: terminalStatus, evidence: note.nullable(),
  blocker: note.nullable(), createdAtMs: nonnegative, revision: positive,
  claimId: id.optional(),
});
export const SwarmFeedbackSchema = note;
export const SwarmReviewRulingDecisionSchema = z.enum(["accepted", "rejected"]);
export const SwarmReviewRulingSchema = z.strictObject({
  decision: SwarmReviewRulingDecisionSchema, reason: SwarmFeedbackSchema,
  decidedByAgentId: id, decidedByRoleId: id, decidedAtMs: nonnegative, revision: positive,
});
export type SwarmReviewRuling = z.infer<typeof SwarmReviewRulingSchema>;
export const SwarmReviewReturnSchema = z.strictObject({
  attempt: positive, returnedBy: id, reviewedBy: id, feedback: SwarmFeedbackSchema, returnedAtMs: nonnegative,
  previousEvidence: safeText(300).optional(), previousWorkspaceId: id.optional(), previousBranchName: id.optional(),
});
export type SwarmReviewReturn = z.infer<typeof SwarmReviewReturnSchema>;
const returnedWorktree = z.strictObject({
  taskId: id, attempt: positive, ownerAgentId: id, workspaceId: id.optional(), branchName: id.optional(),
});
const priority = z.int().min(MIN_SWARM_TASK_PRIORITY).max(MAX_SWARM_TASK_PRIORITY);
const participantCount = z.int().min(2).max(DEFAULT_SWARM_MAX_PARTICIPANTS);
const summary = safeText(MAX_SWARM_PARTICIPATION_SUMMARY_CHARS);
const poolScopes = z.union([z.tuple([]), SwarmClaimPathsSchema]);
export const SwarmClaimStatusSchema = z.enum(["claimed", "in_progress", "blocked", "submitted", "failed", "revoked"]);
export const SwarmClaimSchema = z.strictObject({
  claimId: id, taskId: id, taskAttempt: positive, slotId: id, slotAttempt: positive,
  workerId: id, workerEpoch: positive, agentId: id, roleId: id,
  version: positive, status: SwarmClaimStatusSchema, claimedAtMs: nonnegative, lastProgressAtMs: nonnegative.nullable(),
  workspaceId: id, writePaths: taskFields.writePaths, claimScopes: poolScopes,
  progressNote: note.nullable(), evidence: note.nullable(), blocker: note.nullable(),
  waitingOn: ids.optional(),
}).refine(claim => (claim.status !== "submitted" || !!claim.evidence)
  && (claim.status !== "blocked" || !!claim.blocker || !!claim.waitingOn?.length)
  && (claim.lastProgressAtMs === null || claim.lastProgressAtMs >= claim.claimedAtMs));
export type SwarmClaim = z.infer<typeof SwarmClaimSchema>;

export function isActiveSwarmClaim(claim: SwarmClaim) {
  return claim.status === "claimed" || claim.status === "in_progress" || claim.status === "blocked";
}

// Set by the host after plan validation, never by an MCP caller.
const candidateModel = z.strictObject({
  provider: MemberModelSpecSchema.shape.provider, model: MemberModelSpecSchema.shape.model,
}).optional();
export const SwarmSlotSchema = z.strictObject({
  candidate: candidateIndex,
  candidateModel,
  slotId: id, slotAttempt: positive, roleId: id, goal: contractBody.optional(), writePaths: taskFields.writePaths.optional(),
  priority, retries: nonnegative.max(MAX_SWARM_SLOT_AUTO_RETRIES), claimId: id.nullable(), feedback: SwarmFeedbackSchema.optional(),
});
export type SwarmSlot = z.infer<typeof SwarmSlotSchema>;

export const SwarmParticipationSchema = z.strictObject({
  claimId: id, taskAttempt: positive, slotId: id, slotAttempt: positive, workerId: id, workerEpoch: positive,
  agentId: id, roleId: id, workspaceId: id, version: positive,
  status: z.enum(["submitted", "failed", "revoked"]), summary, updatedAtMs: nonnegative,
});
export type SwarmParticipation = z.infer<typeof SwarmParticipationSchema>;

const poolTaskFields = {
  candidate: candidateIndex,
  candidateModel,
  claimMode: SwarmTaskClaimModeSchema.optional(), priority: priority.optional(), enqueueSeq: positive.optional(),
  maxParticipants: participantCount.optional(), settlement: SwarmTaskSettlementSchema.optional(),
  quorum: positive.max(DEFAULT_SWARM_MAX_PARTICIPANTS).optional(),
  slots: z.array(SwarmSlotSchema).min(2).max(DEFAULT_SWARM_MAX_PARTICIPANTS).optional(),
  originTaskId: id.optional(), originClaimId: id.optional(), postedByAgentId: id.optional(), postedByWorkerId: id.optional(),
  postingDepth: z.int().min(0).max(DEFAULT_SWARM_MAX_POSTING_DEPTH).optional(),
  approvalState: z.enum(["approved", "proposed", "rejected"]).optional(), cancelRequested: z.boolean().optional(),
  settlementSummary: summary.optional(), settledClaimIds: z.array(id).max(DEFAULT_SWARM_MAX_PARTICIPANTS).optional(),
  participations: z.array(SwarmParticipationSchema).optional(),
};
export const SwarmTaskSchema = z.strictObject({
  claimScopes: poolScopes.optional(), claimedAtMs: nonnegative.nullish(),
  returnedBy: id.nullish(), reviewedBy: id.nullish(), feedback: SwarmFeedbackSchema.nullish(),
  reviewHistory: z.array(SwarmReviewReturnSchema).max(8).optional(), dropped: z.literal(true).optional(),
  awaitingRedispatch: z.literal(true).optional(),
  ...taskFields, ownerAgentId: id.nullable(), attempt: positive, status: SwarmTaskStatusSchema,
  integrationStatus: SwarmIntegrationStatusSchema, version: positive, needsContractReview: z.boolean(),
  waitingOn: ids, progressNote: note.nullable(), createdAtMs: nonnegative, updatedAtMs: nonnegative,
  lastProgressAtMs: nonnegative.nullable(), evidence: note.nullable(), blocker: note.nullable(),
  previousOwnerAgentIds: z.array(id.nullable()), lateProposals: z.array(lateProposal),
  ...poolTaskFields,
}).refine(task =>
  (task.claimMode === "collaborative"
    ? task.ownerAgentId === null && task.claimedAtMs == null && !!task.slots && !!task.settlement
      && task.slots.length === task.maxParticipants && new Set(task.slots.map(slot => slot.slotId)).size === task.slots.length
      && (task.settlement !== "quorum" || !!task.quorum) && (task.quorum ?? 1) <= task.maxParticipants
      && (task.isolation === "worktree" ? !task.workspaceId && !task.branchName
        : !task.writePaths.length && !task.claimScopes?.length && !task.slots.some(slot => slot.writePaths?.length))
      && (!task.dropped || task.status === "failed" && !!task.blocker)
    : !task.slots && !task.maxParticipants && !task.quorum && !task.settlement && task.claimScopes?.length !== 0
      && (task.dropped ? task.status === "failed" && !!task.blocker : (task.ownerAgentId === null) === (task.status === "pending")))
  && (!task.awaitingRedispatch || (task.status === "pending" && task.returnedBy && task.previousOwnerAgentIds.at(-1) === task.returnedBy))
  && (task.claimedAtMs == null || (task.ownerAgentId !== null && task.claimedAtMs >= task.createdAtMs && task.claimedAtMs <= task.updatedAtMs))
  && (!task.reviewHistory || task.reviewHistory.every((review, index, history) =>
    review.attempt > (history[index - 1]?.attempt ?? 0) && review.attempt < task.attempt
    && review.returnedBy !== review.reviewedBy && task.previousOwnerAgentIds[review.attempt - 1] === review.returnedBy
    && review.returnedAtMs >= task.createdAtMs && review.returnedAtMs <= task.updatedAtMs))
  && (task.returnedBy ? task.returnedBy !== task.ownerAgentId && task.reviewHistory?.at(-1)?.returnedBy === task.returnedBy
    && task.reviewedBy === task.reviewHistory.at(-1)?.reviewedBy && task.feedback === task.reviewHistory.at(-1)?.feedback
    : !task.reviewedBy && !task.feedback && !task.reviewHistory?.length)
  && (task.integrationStatus === "none" || task.status === "done")
  && (task.status !== "done" || !!task.evidence)
  && (task.status !== "blocked" || !!task.blocker || task.waitingOn.length > 0 || task.needsContractReview)
  && task.previousOwnerAgentIds.length === task.attempt - 1
  && task.lateProposals.every(item => !!(item.evidence || item.blocker) && (item.claimId
    ? !!task.claimMode && task.participations?.some(p => p.claimId === item.claimId && p.taskAttempt === item.attempt
      && p.agentId === item.authorAgentId)
    : task.previousOwnerAgentIds[item.attempt - 1] === item.authorAgentId))
  && task.updatedAtMs >= task.createdAtMs
  && (task.lastProgressAtMs === null
    || (task.lastProgressAtMs >= task.createdAtMs && task.lastProgressAtMs <= task.updatedAtMs)));
export type SwarmTask = z.infer<typeof SwarmTaskSchema>;

export const SwarmContractSchema = z.strictObject({
  contractKey: id, version: positive, status: SwarmContractStatusSchema, title: note, body: contractBody,
  breaking: z.boolean(), proposedByAgentId: id, acceptedByAgentId: id.nullable(), taskId: id.optional(),
  revision: positive, createdAtMs: nonnegative, updatedAtMs: nonnegative,
}).refine(contract => contract.updatedAtMs >= contract.createdAtMs
  && (contract.status === "superseded" || (contract.status === "accepted") === (contract.acceptedByAgentId !== null)));
export type SwarmContract = z.infer<typeof SwarmContractSchema>;

const targetFields = z.strictObject({ toAgentIds: ids.default([]), toTaskIds: ids, toRoleIds: ids });
type Targets = z.infer<typeof targetFields>;
function directed(message: Targets) {
  return message.toAgentIds.length + message.toTaskIds.length + message.toRoleIds.length > 0;
}

const planFingerprint = z.string().regex(/^plan:[a-f0-9]{64}$/);
const operationFingerprint = z.union([z.string().regex(/^\d+:\d+:\d+$/), planFingerprint]);
const messageFields = {
  kind: SwarmMessageKindSchema, taskId: id.optional(), contractKey: id.optional(), toTaskId: id.optional(),
  ...targetFields.shape, summary: note, body: note,
};
const recipientBinding = z.strictObject({
  agentId: id, taskId: id, attempt: positive, claimId: id.optional(), slotAttempt: positive.optional(), workerEpoch: positive.optional(),
});
type RecipientBinding = z.infer<typeof recipientBinding>;
export const SwarmMessageSchema = z.strictObject({
  ruling: SwarmReviewRulingSchema.optional(),
  recipientBindings: z.array(recipientBinding).max(128).optional(),
  ...messageFields, messageId: id, revision: positive, authorAgentId: id, authorRoleId: id,
  operationId: id.nullish(), fingerprint: operationFingerprint.optional(), contractVersion: positive.optional(), createdAtMs: nonnegative,
}).refine(message => !message.ruling || message.kind === "blocker" || message.kind === "finding")
  .refine(message => !message.toTaskId || message.toAgentIds.length > 0)
  .refine(message => !message.recipientBindings || (
    new Set(message.recipientBindings.map(binding => binding.agentId)).size === message.recipientBindings.length &&
    message.recipientBindings.every(binding => message.toAgentIds.includes(binding.agentId) &&
      (!message.toTaskId || binding.taskId === message.toTaskId))))
  .refine(message => message.kind === "contract" ? !!message.contractKey && !!message.contractVersion
  : message.contractVersion === undefined && (message.kind !== "mention" || directed(message)));
export type SwarmMessage = z.infer<typeof SwarmMessageSchema>;

const planIds = z.array(id).min(1).max(MAX_SWARM_PLAN_BATCH).refine(items => new Set(items).size === items.length);
const planDetails = z.strictObject({
  taskIds: planIds, ticketIds: planIds, branchNames: z.array(id.nullable()).max(MAX_SWARM_PLAN_BATCH),
  recordedAtMs: nonnegative,
}).refine(plan => plan.taskIds.length === plan.ticketIds.length && plan.taskIds.length === plan.branchNames.length);
const planDigestSchema = planDetails.safeExtend({
  agentId: id, operationId: id, fingerprint: planFingerprint, revision: positive,
});
export type SwarmPlanOperationDigest = z.infer<typeof planDigestSchema>;

const receiptPaths = z.array(SwarmClaimPathsSchema.element).max(16).optional();
const receiptSchema = z.strictObject({
  rulingDecision: SwarmReviewRulingDecisionSchema.optional(),
  taskIds: planIds.optional(), claimId: id.optional(), claimVersion: positive.optional(), nextClaimId: id.nullable().optional(),
  revokedClaimIds: ids.optional(),
  plan: planDetails.optional(),
  claimedPaths: receiptPaths, alreadyHeldPaths: receiptPaths, releasedPaths: receiptPaths,
  returnedBy: id.optional(), reviewedBy: id.optional(), feedback: SwarmFeedbackSchema.optional(),
  briefVersion: positive.optional(), dropped: z.literal(true).optional(),
  agentId: id, operationId: id, fingerprint: operationFingerprint, revision: positive,
  taskId: id.optional(), taskVersion: positive.optional(), attempt: positive.optional(), lateProposal: z.boolean().optional(),
  messageId: id.optional(), deduplicated: z.boolean().optional(), contractKey: id.optional(), contractVersion: positive.optional(),
});
const postDigestSchema = receiptSchema.pick({
  agentId: true, operationId: true, fingerprint: true, revision: true, messageId: true, taskId: true,
  contractKey: true, contractVersion: true, deduplicated: true,
}).refine(item => item.deduplicated ? !item.messageId : item.messageId === "message-" + item.revision);
export type SwarmOperationReceipt = z.infer<typeof receiptSchema>;

// An origin records provenance. Only an explicit wait creates an edge back to a posted task.
export function validSwarmPoolGraph(tasks: readonly SwarmTask[], claims: readonly SwarmClaim[] = []): boolean {
  // Older snapshots can have a cleared task projection while a seat still waits.
  const waits = new Map(tasks.map(task => [task.taskId, new Set(task.waitingOn)]));
  for (const claim of claims) {
    if (!isActiveSwarmClaim(claim)) continue;
    const refs = waits.get(claim.taskId);
    for (const ref of claim.waitingOn ?? []) refs?.add(ref);
  }
  const edges = tasks.map(task => {
    const waitingOn = [...waits.get(task.taskId)!].filter(ref => waits.has(ref));
    return { taskId: task.taskId, dependsOn: [...task.dependsOn, ...waitingOn] };
  });
  const ancestry = edges.map((edge, index) => {
    const parent = tasks[index].parentTaskId;
    return parent ? { ...edge, dependsOn: [...edge.dependsOn, parent] } : edge;
  });
  if (!validateSwarmTaskDag(new Set(), new Map(), ancestry).ok) return false;
  const byId = new Map(edges.map(edge => [edge.taskId, edge.dependsOn]));
  for (const task of tasks) {
    if (!task.parentTaskId) continue;
    const parent = byId.get(task.parentTaskId);
    if (!parent) return false;
    // Leads cannot finish until their Helpers have settled.
    parent.push(task.taskId);
  }
  return validateSwarmTaskDag(new Set(), new Map(), edges).ok;
}

export function currentSwarmSubmissions(task: SwarmTask) {
  return (task.participations ?? []).filter(p => p.taskAttempt === task.attempt && p.status === "submitted"
    && (!task.slots || task.slots.some(s => s.claimId === p.claimId && s.slotAttempt === p.slotAttempt)));
}

export function aggregateSwarmPoolTask(task: SwarmTask, active: readonly SwarmClaim[]): SwarmTask {
  const claims = active.filter(c => c.taskId === task.taskId);
  const waitingOn = [...new Set(claims.flatMap(c => c.waitingOn ?? []))];
  const submitted = currentSwarmSubmissions(task);
  const blocked = claims.length > 0 && claims.every(c => c.status === "blocked");
  const reviewing = !claims.length && task.settlement === "review" && submitted.length >= (task.quorum ?? 1);
  let status: SwarmTask["status"] = "pending";
  if (blocked || reviewing) status = "blocked";
  else if (claims.some(c => c.status === "in_progress") || submitted.length) status = "in_progress";
  else if (claims.length) status = "claimed";
  return {
    ...task, status, waitingOn,
    blocker: task.cancelRequested ? task.blocker : reviewing ? "AWAITING_REVIEW"
      : blocked ? claims.find(c => c.blocker)?.blocker ?? null : null,
  };
}

function validPoolState(tasks: SwarmTask[], claims: SwarmClaim[], root: string, updatedAtMs: number) {
  if (!validSwarmPoolGraph(tasks, claims)) return false;
  const byId = new Map(tasks.map(task => [task.taskId, task]));
  const claimIds = new Set<string>();
  const workers = new Set<string>();
  const agents = new Set<string>();
  const seats = new Set<string>();
  const sequences = new Set<number>();
  const activeByTask = new Map<string, SwarmClaim[]>();
  for (const claim of claims) {
    const task = byId.get(claim.taskId);
    const key = JSON.stringify([claim.workerId, claim.workerEpoch]);
    const seat = JSON.stringify([claim.taskId, claim.slotId]);
    if (!task?.claimMode || !live(task) || task.attempt !== claim.taskAttempt || !isActiveSwarmClaim(claim)
      || claim.agentId === root || agents.has(claim.agentId) || workers.has(key) || seats.has(seat) || claimIds.has(claim.claimId)
      || claim.claimedAtMs < task.createdAtMs || (claim.lastProgressAtMs ?? claim.claimedAtMs) > updatedAtMs) return false;
    const slot = task.slots?.find(s => s.slotId === claim.slotId);
    if (task.slots ? !slot || slot.claimId !== claim.claimId || slot.slotAttempt !== claim.slotAttempt
      : task.ownerAgentId !== claim.agentId || claim.slotId !== "exclusive" || claim.slotAttempt !== task.attempt) return false;
    if ((slot?.roleId ?? task.roleId) !== claim.roleId || task.workspaceId && task.workspaceId !== claim.workspaceId
      || JSON.stringify(claim.writePaths) !== JSON.stringify(slot?.writePaths ?? task.writePaths)
      || JSON.stringify(claim.claimScopes) !== JSON.stringify(task.claimScopes ?? [])) return false;
    workers.add(key);
    agents.add(claim.agentId);
    seats.add(seat);
    claimIds.add(claim.claimId);
    const active = activeByTask.get(task.taskId) ?? [];
    active.push(claim);
    activeByTask.set(task.taskId, active);
  }
  for (const task of tasks) {
    if (!task.claimMode) continue;
    if (!task.enqueueSeq || sequences.has(task.enqueueSeq) || task.priority === undefined || !task.approvalState
      || (task.approvalState !== "approved" && (live(task) || task.status === "done"))) return false;
    sequences.add(task.enqueueSeq);
    const active = activeByTask.get(task.taskId) ?? [];
    if (!task.slots && live(task) !== !!active.length) return false;
    if (task.approvalState === "rejected" && !task.dropped) return false;
    if (task.cancelRequested && !active.length && !task.dropped) return false;
    const results = currentSwarmSubmissions(task);
    const participants = [...active, ...results];
    if (live(task) && !participants.length) return false;
    if (task.status === "pending" && participants.length) return false;
    if (task.status === "done" && !task.slots && results[0]?.agentId !== task.ownerAgentId) return false;
    if (new Set(participants.map(p => p.workerId)).size !== participants.length
      || (!task.slots && participants.length > 1)
      || (task.slots && task.isolation === "worktree" &&
        new Set(participants.map(p => p.workspaceId)).size !== participants.length)) return false;
    for (const p of task.participations ?? []) {
      if (claimIds.has(p.claimId) || p.agentId === root || p.taskAttempt > task.attempt
        || p.updatedAtMs < task.createdAtMs || p.updatedAtMs > updatedAtMs) return false;
      claimIds.add(p.claimId);
    }
    if (task.slots?.some(slot => slot.claimId && ![...active, ...task.participations ?? []].some(p =>
      p.claimId === slot.claimId && p.slotId === slot.slotId && p.slotAttempt === slot.slotAttempt
      && p.taskAttempt === task.attempt && p.roleId === slot.roleId))) return false;
    const settled = task.settledClaimIds ?? [];
    if (new Set(settled).size !== settled.length || settled.some(id => !results.some(p => p.claimId === id))
      || (task.status === "done" ? settled.length < (task.settlement === "all" ? task.maxParticipants! : task.quorum ?? 1)
        : !!settled.length)) return false;
    const origin = task.originTaskId && byId.get(task.originTaskId);
    if (origin) {
      const source = [...activeByTask.get(origin.taskId) ?? [], ...origin.participations ?? []]
        .find(p => p.claimId === task.originClaimId);
      if (!source || source.workerId !== task.postedByWorkerId || source.agentId !== task.postedByAgentId
        || task.postingDepth !== (origin.postingDepth ?? 0) + 1) return false;
    } else if (task.originTaskId || task.postingDepth || task.originClaimId || task.postedByAgentId || task.postedByWorkerId) return false;
  }
  return !hasSwarmBatchConflict([], claims.map(claim => ({
    ...claim, resources: byId.get(claim.taskId)!.resources,
  })), false);
}

function validTaskGraph(tasks: SwarmTask[]): boolean {
  const parents = tasks.map(({ taskId, parentTaskId }) => ({ taskId, dependsOn: parentTaskId ? [parentTaskId] : [] }));
  return validateSwarmTaskDag(new Set(), new Map(), tasks).ok
    && validateSwarmTaskDag(new Set(), new Map(), parents).ok;
}

export const SwarmBoardSnapshotSchema = z.strictObject({
  version: z.literal(SWARM_BOARD_VERSION), ...scope, status: SwarmRunStatusSchema,
  revision: nonnegative, oldestAvailableRevision: nonnegative, createdAtMs: nonnegative, updatedAtMs: nonnegative,
  tasks: z.array(SwarmTaskSchema).max(MAX_SWARM_TASKS), contracts: z.array(SwarmContractSchema),
  briefMode: SwarmBriefModeSchema.optional(),
  brief: SwarmBriefSchema.optional(), fileClaims: z.array(SwarmFileClaimSchema).max(MAX_SWARM_FILE_CLAIMS).optional(),
  returnedWorktrees: z.array(returnedWorktree).optional(),
  messages: z.array(SwarmMessageSchema).max(MAX_SWARM_MESSAGES),
  operationReceipts: z.array(receiptSchema).max(MAX_SWARM_OPERATION_RECEIPTS),
  postOperationDigests: z.array(postDigestSchema).max(MAX_SWARM_POST_DIGESTS).optional(),
  planOperationDigests: z.record(z.string(), planDigestSchema)
    .refine(plans => Object.keys(plans).length <= MAX_SWARM_PLAN_OPERATION_DIGESTS).optional(),
  poolProtocol: z.literal(SWARM_POOL_PROTOCOL_VERSION).optional(), claims: z.array(SwarmClaimSchema).optional(),
  poolOperationDigests: z.record(z.string(), receiptSchema).optional(),
}).refine(board => {
  if (board.createdAtMs > board.updatedAtMs || board.oldestAvailableRevision > board.revision
    || !validTaskGraph(board.tasks)) return false;
  const taskIds = new Set(board.tasks.map(task => task.taskId));
  if (board.poolProtocol) {
    if (!validPoolState(board.tasks, board.claims ?? [], board.rootCommanderId, board.updatedAtMs)) return false;
  } else if (board.claims || board.poolOperationDigests || board.tasks.some(task => task.claimMode)) return false;
  if (board.status === "completed" && board.tasks.some(live)) return false;
  if (board.brief && (board.brief.createdByAgentId !== board.rootCommanderId
    || board.brief.createdAtMs < board.createdAtMs || board.brief.updatedAtMs > board.updatedAtMs
    || (board.brief.status === "pending" && (board.tasks.length || board.status !== "active"))
    || board.tasks.some(task => !withinSwarmBriefScope(board.brief, task)
      || task.slots?.some(slot => !withinSwarmBriefScope(board.brief, slot))))) return false;
  if (!validSwarmFileClaims(board) || board.fileClaims?.some(item =>
    item.claimedAtMs < board.createdAtMs || item.claimedAtMs > board.updatedAtMs)) return false;
  if (board.returnedWorktrees?.some(tree => board.tasks.find(task => task.taskId === tree.taskId)
    ?.previousOwnerAgentIds[tree.attempt - 1] !== tree.ownerAgentId)) return false;
  const versions = new Map<string, number>();
  const accepted = new Set<string>();
  for (const contract of board.contracts) {
    if (contract.revision > board.revision || contract.version !== (versions.get(contract.contractKey) ?? 0) + 1
      || (contract.taskId && !taskIds.has(contract.taskId))) return false;
    versions.set(contract.contractKey, contract.version);
    if (contract.status !== "accepted") continue;
    if (accepted.has(contract.contractKey)) return false;
    accepted.add(contract.contractKey);
  }
  for (const [key, plan] of Object.entries(board.planOperationDigests ?? {})) {
    if (key !== JSON.stringify([plan.agentId, plan.operationId]) || plan.revision > board.revision ||
        plan.recordedAtMs < board.createdAtMs || plan.recordedAtMs > board.updatedAtMs ||
        plan.taskIds.some(taskId => !taskIds.has(taskId))) return false;
  }
  const keys = new Set<string>();
  for (const [key, receipt] of Object.entries(board.poolOperationDigests ?? {})) {
    if (key !== JSON.stringify([receipt.agentId, receipt.operationId]) || receipt.revision > board.revision
      || board.planOperationDigests?.[key] || (receipt.taskId && !taskIds.has(receipt.taskId))
      || receipt.taskIds?.some(id => !taskIds.has(id))) return false;
    keys.add(key);
  }
  for (const receipt of board.operationReceipts) {
    const key = JSON.stringify([receipt.agentId, receipt.operationId]);
    if (keys.has(key) || receipt.revision > board.revision || (receipt.taskId && !taskIds.has(receipt.taskId))) return false;
    const plan = board.planOperationDigests?.[key];
    if (receipt.plan && (!receipt.fingerprint.startsWith("plan:") ||
        receipt.plan.taskIds.some(taskId => !taskIds.has(taskId)))) return false;
    if (plan) {
      const cached = receipt.plan;
      if (!cached || plan.fingerprint !== receipt.fingerprint || plan.revision !== receipt.revision ||
          cached.recordedAtMs !== plan.recordedAtMs || cached.taskIds.length !== plan.taskIds.length ||
          cached.taskIds.some((taskId, index) => taskId !== plan.taskIds[index] ||
            cached.ticketIds[index] !== plan.ticketIds[index] || cached.branchNames[index] !== plan.branchNames[index])) return false;
    }
    keys.add(key);
  }
  const posts = new Set<string>();
  for (const post of board.postOperationDigests ?? []) {
    const key = JSON.stringify([post.agentId, post.operationId]);
    if (board.planOperationDigests?.[key] || board.poolOperationDigests?.[key] || posts.has(key)
      || post.revision > board.revision || (post.taskId && !taskIds.has(post.taskId))) return false;
    posts.add(key);
  }
  return board.messages.every((message, index) => message.revision <= board.revision
    && message.messageId === "message-" + message.revision
    && (!message.ruling || (message.ruling.revision > message.revision && message.ruling.revision <= board.revision
      && message.ruling.decidedAtMs >= message.createdAtMs && message.ruling.decidedAtMs <= board.updatedAtMs
      && message.ruling.decidedByAgentId !== message.authorAgentId))
    && (!message.taskId || taskIds.has(message.taskId)) && message.toTaskIds.every(id => taskIds.has(id))
    && (!message.toTaskId || taskIds.has(message.toTaskId))
    && (!message.contractVersion || message.contractVersion <= (versions.get(message.contractKey!) ?? 0))
    && message.revision > (board.messages[index - 1]?.revision ?? board.oldestAvailableRevision))
    && board.tasks.every(task => task.version <= board.revision && task.ownerAgentId !== board.rootCommanderId
      && task.createdAtMs >= board.createdAtMs && task.updatedAtMs <= board.updatedAtMs
      && task.lateProposals.every(proposal => proposal.revision <= board.revision));
});
export type SwarmBoardSnapshot = z.infer<typeof SwarmBoardSnapshotSchema>;
export type SwarmBoard = SwarmBoardSnapshot;

function taskSummary({ taskId, ownerAgentId, status, version, attempt }: SwarmTask) {
  return { taskId, ownerAgentId, status, version, attempt };
}
export interface SwarmBoardError extends SwarmFailure {
  code: SwarmBoardErrorCode;
  latestTask?: ReturnType<typeof taskSummary>;
  conflicts?: SwarmFileConflict[];
  dependentTaskIds?: string[];
}
export type SwarmBoardResult = { ok: true; board: SwarmBoard } | SwarmBoardError;
export type SwarmBoardWriteResult =
  | { ok: true; board: SwarmBoard; receipt: SwarmOperationReceipt; replayed: boolean; revokedClaimIds?: string[] }
  | SwarmBoardError;

function failure(code: SwarmBoardErrorCode, hint?: string): SwarmBoardError {
  return hint ? { ok: false, code, hint } : { ok: false, code };
}

export function swarmVersionConflict(
  name: z.infer<typeof SwarmExpectedVersionSchema>["name"], current: number, currentStatus: string,
): SwarmBoardError {
  return { ok: false, code: "VERSION_CONFLICT", expected: { name, current }, currentStatus, retry: "read" };
}

export function swarmTaskConflict(task: SwarmTask): SwarmBoardError {
  return { ...swarmVersionConflict("taskVersion", task.version, task.status), latestTask: taskSummary(task) };
}

// Only schema-defined paths and diagnostics are public. In particular, Zod's
// unrecognized_keys message can contain arbitrary user-supplied strings.
export function swarmInputIssues(issues: readonly z.core.$ZodIssue[]) {
  return issues.slice(0, 3).map(issue => {
    const field = sanitizeSwarmHint(issue.path.join(".")) || "input";
    let reason = "请按字段要求填写有效值。";
    switch (issue.code) {
      case "too_big": {
        const value = issue.input;
        const size = typeof value === "string" || Array.isArray(value) ? value.length : undefined;
        reason = `上限为 ${issue.maximum}` + (size === undefined ? "。" : `，实际长度为 ${size}，请缩短。`);
        break;
      }
      case "too_small": reason = `最小值或最小长度为 ${issue.minimum}。`; break;
      case "invalid_type": reason = `请填写 ${issue.expected} 类型的值。`; break;
      case "invalid_format": reason = "请检查字段格式，标识符须去掉空格和控制字符。"; break;
      case "invalid_value": reason = `请选用以下值之一：${issue.values.join("、")}。`; break;
      case "unrecognized_keys": reason = "请移除工具定义之外的字段。"; break;
      case "custom":
        if (issue.message === "SENSITIVE_CONTENT_REJECTED") reason = "疑似包含密钥、密码或令牌，请移除后重新提交。";
        else if (issue.message !== "Invalid input") reason = issue.message;
        break;
    }
    return { field, reason: sanitizeSwarmHint(reason) ?? "请检查字段格式。" };
  });
}

function invalid(error: z.ZodError, fallback: SwarmBoardErrorCode = "INVALID_TRANSITION") {
  const sensitive = error.issues.filter(isSensitiveSwarmIssue);
  if (fallback === "INVALID_SNAPSHOT") return failure(sensitive.length ? "SENSITIVE_CONTENT_REJECTED" : fallback);
  if (sensitive.length) return { ...failure("SENSITIVE_CONTENT_REJECTED"), issues: swarmInputIssues(sensitive) };
  const code = error.issues.some(issue => issue.code === "too_big") ? "PAYLOAD_TOO_LARGE" : fallback;
  return { ...failure(code), issues: swarmInputIssues(error.issues) };
}

// All external inputs pass through Zod first. Freeze only the new, structurally shared branches.
function immutable<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}

const createInput = z.strictObject({
  ...scope, nowMs: nonnegative, briefMode: SwarmBriefModeSchema.optional(), poolProtocol: SwarmBoardSnapshotSchema.shape.poolProtocol,
});
export function createSwarmBoard(input: z.input<typeof createInput>): SwarmBoardResult {
  const parsed = createInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const { nowMs, ...identity } = parsed.data;
  return { ok: true, board: immutable({
    briefMode: "auto", ...identity, version: SWARM_BOARD_VERSION, status: "active", revision: 0, oldestAvailableRevision: 0,
    createdAtMs: nowMs, updatedAtMs: nowMs, tasks: [], contracts: [], messages: [], operationReceipts: [],
  }) };
}

const encoder = new TextEncoder();
const shortened = "\n…[Swarm 已精简]";

export function isShortenedSwarmText(text?: string | null) {
  return text?.endsWith(shortened) === true;
}

function excerpt(text: string, limit: number) {
  if (text.length <= limit + shortened.length) return text;
  return sanitizeSwarmText(text, limit).trimEnd() + shortened;
}

export function compactedReviewError(task: SwarmTask): SwarmBoardError | undefined {
  if (isShortenedSwarmText(task.goal) || isShortenedSwarmText(task.evidence) ||
      currentSwarmSubmissions(task).some(entry => isShortenedSwarmText(entry.summary))) {
    return { ok: false, code: "REVIEW_NOT_ALLOWED", retry: "no", hint: "这个任务的说明已精简，请新建任务并写全目标。" };
  }
}

function compactTask(task: SwarmTask, limit: number) {
  const goal = excerpt(task.goal, limit);
  const evidence = task.evidence && excerpt(task.evidence, limit);
  const progressNote = task.progressNote && excerpt(task.progressNote, limit);
  const summaryLimit = Math.min(limit, 64);
  const trimSeats = task.participations?.some(entry => entry.summary.length > summaryLimit + shortened.length);
  if (goal === task.goal && evidence === task.evidence && progressNote === task.progressNote &&
      !trimSeats && !task.settlementSummary) return task;
  // Keep seat identities, versions, settlement and origin references. The
  // settlement summary is derived from evidence on every completion path.
  const { settlementSummary, participations, ...rest } = task;
  return {
    ...rest, goal, evidence, progressNote,
    ...(participations && { participations: trimSeats ? participations.map(entry =>
      ({ ...entry, summary: excerpt(entry.summary, summaryLimit) })) : participations }),
  };
}

// Measure changes by row so a batch crossing the threshold serializes the
// whole board only once. The store supplies the full envelope and journal size.
export function compactSwarmBoard(board: SwarmBoard, size: number): SwarmBoard {
  if (size <= SWARM_SNAPSHOT_SOFT_BYTES) return board;
  // Match the downstream checks in sendBackSwarmTask and sendBackSwarmPoolTask.
  const started = new Set(board.tasks.filter(task => task.claimMode
    ? task.status !== "pending" || task.attempt > 1 || task.participations?.length
    : live(task) || task.status === "done" || (task.status === "failed" && task.ownerAgentId) ||
      task.previousOwnerAgentIds.some(Boolean)).flatMap(task => task.dependsOn));
  const final: number[] = [];
  const review: number[] = [];
  const pendingReview: number[] = [];
  for (const [index, task] of board.tasks.entries()) {
    if (task.dropped) final.push(index);
    if (task.status !== "done") continue;
    if (task.integrationStatus === "accepted" || task.integrationStatus === "merged" || started.has(task.taskId)) final.push(index);
    else if (task.integrationStatus === "pending_review") pendingReview.push(index);
    else review.push(index);
  }
  const tasks = board.tasks.slice();
  const finishedAt = (task: SwarmTask) => task.status === "done" ? task.lastProgressAtMs ?? task.updatedAtMs : task.updatedAtMs;
  const oldest = (a: number, b: number) => finishedAt(tasks[a]) - finishedAt(tasks[b]);
  const ordered = [...final.sort(oldest), ...review.sort(oldest)];
  // At 128 simultaneous claims the settlement reserve is 256 KiB, slightly
  // larger than the normal 10% margin. Do not spend that space on past reports.
  const pressure = Math.min(SWARM_SNAPSHOT_PRESSURE_BYTES, MAX_SWARM_SNAPSHOT_BYTES - swarmSettlementReserve(board));
  const passes = [
    { limit: 600, target: SWARM_SNAPSHOT_SOFT_BYTES, indices: ordered },
    // Shortening even a seat summary can disable send_back. Exhaust the other
    // completed tasks before touching a review that can still be returned.
    { limit: 96, target: pressure, indices: [...ordered, ...pendingReview.sort(oldest)] },
  ];
  let changed = false;
  for (const { limit, target, indices } of passes) {
    if (size <= target) break;
    for (const index of indices) {
      const task = tasks[index];
      const next = compactTask(task, limit);
      if (next === task) continue;
      size -= encoder.encode(JSON.stringify(task)).length - encoder.encode(JSON.stringify(next)).length;
      tasks[index] = next;
      changed = true;
      if (size <= target) return { ...board, tasks };
    }
  }
  return changed ? { ...board, tasks } : board;
}

// Reserve room for an archived seat, its receipt and a bounded terminal report.
// A retryable failed task must retain its original goal for reassignment.
export function swarmSettlementReserve(board: SwarmBoard) {
  const active = board.claims?.length ?? board.tasks.filter(live).length;
  return Math.min(MAX_SWARM_SNAPSHOT_BYTES - SWARM_SNAPSHOT_SOFT_BYTES, active * 2048);
}

export function compactSwarmSettlement(previous: SwarmBoard, board: SwarmBoard): SwarmBoard {
  const active = new Set(board.claims?.map(claim => claim.claimId));
  const closing = new Set(previous.claims?.filter(claim => !active.has(claim.claimId)).map(claim => claim.taskId));
  if (!board.poolProtocol) {
    const outstanding = new Set(previous.tasks.filter(live).map(task => task.taskId));
    for (const task of board.tasks) {
      if (outstanding.has(task.taskId) && (task.status === "done" || task.status === "failed")) closing.add(task.taskId);
    }
  }
  if (!closing.size) return board;
  const tasks = board.tasks.map(task => {
    if (!closing.has(task.taskId)) return task;
    const short = compactTask(task, 64);
    return { ...short, goal: task.goal, blocker: task.blocker && excerpt(task.blocker, 64) };
  });
  // The durable post and plan indexes already cover these replay cache entries.
  const posts = new Set(board.postOperationDigests?.map(item => JSON.stringify([item.agentId, item.operationId])));
  const operationReceipts = board.operationReceipts.filter(item => {
    const key = JSON.stringify([item.agentId, item.operationId]);
    return !board.planOperationDigests?.[key] && !posts.has(key);
  });
  return { ...board, tasks, operationReceipts };
}

function oversized(json: string) {
  return json.length > MAX_SWARM_SNAPSHOT_BYTES || encoder.encode(json).byteLength > MAX_SWARM_SNAPSHOT_BYTES;
}

export function serializeSwarmBoardSnapshot(board: SwarmBoard): { ok: true; json: string } | SwarmBoardError {
  const parsed = SwarmBoardSnapshotSchema.safeParse(board);
  if (!parsed.success) return invalid(parsed.error, "INVALID_SNAPSHOT");
  const json = JSON.stringify(parsed.data);
  return oversized(json) ? failure("SNAPSHOT_TOO_LARGE") : { ok: true, json };
}

export function parseSwarmBoardSnapshot(raw: unknown): SwarmBoardResult {
  if (typeof raw !== "string") return failure("INVALID_SNAPSHOT");
  if (oversized(raw)) return failure("SNAPSHOT_TOO_LARGE");
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(raw);
  } catch {
    return failure("INVALID_SNAPSHOT");
  }
  const parsed = SwarmBoardSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) return invalid(parsed.error, "INVALID_SNAPSHOT");
  return { ok: true, board: immutable(parsed.data) };
}

function authorized(board: SwarmBoard, actor: SwarmActor) {
  return actor.bound && matchesSwarmRunScope(board, actor);
}

function live(task: SwarmTask) {
  return task.status === "claimed" || task.status === "in_progress" || task.status === "blocked";
}

export function mayManage(board: SwarmBoard, actor: SwarmActor, task: SwarmTask) {
  if (actor.agentId === board.rootCommanderId) return true;
  if (!actor.leadTaskId) return false;
  let parentId = task.parentTaskId;
  while (parentId) {
    const parent = board.tasks.find(candidate => candidate.taskId === parentId);
    if (!parent) return false;
    if (parent.taskId === actor.leadTaskId) {
      return parent.allowLeadSpawn && live(parent) && parent.ownerAgentId === actor.agentId && parent.roleId === actor.roleId;
    }
    parentId = parent.parentTaskId;
  }
  return false;
}

// Strict input schemas fix property order. The server clock and live authorization
// context can change on retries. Keep only a bounded fingerprint of the command.
function fingerprint(action: string, payload: unknown) {
  const text = JSON.stringify([action, payload]);
  let forward = 0x811c9dc5;
  let reverse = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    forward = Math.imul(forward ^ text.charCodeAt(i), 0x01000193);
    reverse = Math.imul(reverse ^ text.charCodeAt(text.length - i - 1), 0x01000193);
  }
  return [text.length, forward >>> 0, reverse >>> 0].join(":");
}

export function findSwarmOperation(board: SwarmBoard, agentId: string, operationId: string): SwarmOperationReceipt | undefined {
  const sameOperation = (item: SwarmOperationReceipt) => item.agentId === agentId && item.operationId === operationId;
  const receipt = board.operationReceipts.find(sameOperation);
  if (receipt) return receipt;
  const key = JSON.stringify([agentId, operationId]);
  const pool = board.poolOperationDigests?.[key];
  if (pool) return pool;
  const digest = board.planOperationDigests?.[key];
  if (!digest) return board.postOperationDigests?.find(sameOperation);
  const { fingerprint, revision, taskIds, ticketIds, branchNames, recordedAtMs } = digest;
  return { agentId, operationId, fingerprint, revision, plan: { taskIds, ticketIds, branchNames, recordedAtMs } };
}

// A creation receipt is bounded by the tasks it created. Older messages without
// recipientBindings need the original claim or done+next revision for addressedTo.
export function pruneSwarmPoolReceipts(board: SwarmBoard) {
  const entries = Object.entries(board.poolOperationDigests ?? {});
  const recent = entries.filter(([, receipt]) => !receipt.taskIds);
  if (recent.length <= MAX_SWARM_RECENT_POOL_RECEIPTS) return board;
  recent.sort(([, a], [, b]) => a.revision - b.revision);
  const active = new Map(board.claims?.map(claim => [claim.claimId, claim]));
  const poolOperationDigests = { ...board.poolOperationDigests };
  for (const [key, receipt] of recent.slice(0, -MAX_SWARM_RECENT_POOL_RECEIPTS)) {
    const claim = active.get(receipt.nextClaimId ?? receipt.claimId ?? "");
    if (claim && claim.agentId === receipt.agentId &&
        (receipt.nextClaimId || (claim.taskId === receipt.taskId && claim.taskAttempt === receipt.attempt))) {
      active.delete(claim.claimId);
      continue;
    }
    delete poolOperationDigests[key];
  }
  return { ...board, poolOperationDigests };
}

const writeFields = { actor: SwarmActorSchema, operationId: id, nowMs: nonnegative };
export const swarmPoolWriteFields = { ...writeFields, operationId: SwarmDispatchIdentifierSchema };
type WriteInput = { actor: SwarmActor; operationId: string; nowMs: number };
const planInput = z.strictObject({ fingerprint: planFingerprint, ticketIds: planIds });
type WriteContext = {
  plan?: z.infer<typeof planInput>;
  reassignTaskIds?: ReadonlySet<string>;
  replanTaskIds?: ReadonlySet<string>;
  confirmedOwnerExited?: boolean;
};
type Change = {
  ok: true;
  patch: Partial<Pick<SwarmBoard, "status" | "tasks" | "messages" | "contracts" | "oldestAvailableRevision"
    | "fileClaims" | "brief" | "briefMode" | "returnedWorktrees" | "claims" | "poolProtocol">>;
  result?: Omit<SwarmOperationReceipt, "agentId" | "operationId" | "fingerprint" | "revision">;
};

function write<T extends WriteInput & WriteContext>(
  board: SwarmBoard, action: string, schema: z.ZodType<T>, input: unknown,
  apply: (data: T, revision: number, digest: string) => Change | SwarmBoardError,
): SwarmBoardWriteResult {
  const parsed = schema.safeParse(input, { reportInput: true });
  if (!parsed.success) return invalid(parsed.error);
  const { actor, operationId, nowMs, plan, reassignTaskIds, replanTaskIds, confirmedOwnerExited, ...payload } = parsed.data;
  if (!authorized(board, actor)) return failure("UNAUTHORIZED");
  const digest = plan?.fingerprint ?? fingerprint(action, payload);
  const prior = findSwarmOperation(board, actor.agentId, operationId);
  if (prior) {
    return prior.fingerprint === digest ? { ok: true, board, receipt: prior, replayed: true }
      : failure("OPERATION_ID_CONFLICT");
  }
  // Older snapshots may have the message without a dedicated post receipt.
  const message = board.messages.find(item => item.operationId === operationId && item.authorAgentId === actor.agentId);
  if (message) {
    if (action !== "post" || message.fingerprint !== digest) return failure("OPERATION_ID_CONFLICT");
    const receipt = immutable({
      agentId: actor.agentId, operationId, fingerprint: digest, revision: message.revision, ...messageReceipt(message),
    });
    return { ok: true, board, receipt, replayed: true };
  }
  if (plan && Object.keys(board.planOperationDigests ?? {}).length >= MAX_SWARM_PLAN_OPERATION_DIGESTS) {
    return failure("PLAN_IDEMPOTENCY_LIMIT_REACHED");
  }
  if (action === "post" && (board.postOperationDigests?.length ?? 0) >= MAX_SWARM_POST_DIGESTS) {
    return failure("POST_DIGEST_LIMIT_EXCEEDED");
  }
  if (board.status === "completed") return failure("RUN_DRAINING");
  if (board.revision === Number.MAX_SAFE_INTEGER) return failure("INVALID_TRANSITION");
  const updatedAtMs = Math.max(nowMs, board.updatedAtMs);
  const change = apply({ ...parsed.data, nowMs: updatedAtMs }, board.revision + 1, digest);
  if (!change.ok) return change;
  const revision = change.result?.deduplicated ? board.revision : board.revision + 1;
  const receipt = { agentId: actor.agentId, operationId, fingerprint: digest, revision, ...change.result };
  const poolWrite = change.patch.poolProtocol !== undefined;
  let next: SwarmBoard = {
    ...board, ...change.patch, revision, updatedAtMs: change.result?.deduplicated ? board.updatedAtMs : updatedAtMs,
    operationReceipts: poolWrite ? board.operationReceipts : [...board.operationReceipts, receipt].slice(-MAX_SWARM_OPERATION_RECEIPTS),
  };
  if (poolWrite) {
    next.poolOperationDigests = {
      ...board.poolOperationDigests, [JSON.stringify([actor.agentId, operationId])]: receipt,
    };
  }
  if (next.brief === undefined) delete next.brief;
  if (receipt.plan) {
    next.planOperationDigests = {
      ...board.planOperationDigests,
      [JSON.stringify([actor.agentId, operationId])]: {
        agentId: actor.agentId, operationId, fingerprint: digest, revision, ...receipt.plan,
      },
    };
  }
  if (action === "post") next.postOperationDigests = [...board.postOperationDigests ?? [], receipt];
  if (next.poolOperationDigests) next = pruneSwarmPoolReceipts(next);
  const bytes = encoder.encode(JSON.stringify(next)).length;
  next = compactSwarmBoard(next, bytes);
  if (bytes > MAX_SWARM_SNAPSHOT_BYTES && oversized(JSON.stringify(next))) {
    next = compactSwarmSettlement(board, next);
    if (oversized(JSON.stringify(next))) return failure("SNAPSHOT_TOO_LARGE");
  }
  if (next.poolProtocol && !SwarmBoardSnapshotSchema.safeParse(next).success) return failure("INVALID_SNAPSHOT");
  return { ok: true, board: immutable(next), receipt, replayed: false };
}

export function writeSwarmPool<T extends WriteInput>(
  board: SwarmBoard, action: string, schema: z.ZodType<T>, input: unknown,
  apply: (data: T, revision: number) => Change | SwarmBoardError,
): SwarmBoardWriteResult {
  return write(board, "pool:" + action, schema, input, (data, revision) => {
    const change = apply(data, revision);
    if (!change.ok) return change;
    const { tasks, claims } = change.patch;
    if ((tasks || claims) && !validSwarmPoolGraph(tasks ?? board.tasks, claims ?? board.claims)) {
      return failure("UNMET_DEPENDENCY");
    }
    return { ...change, patch: { ...change.patch, poolProtocol: SWARM_POOL_PROTOCOL_VERSION } };
  });
}

function acceptedContract(board: SwarmBoard, key: string) {
  return board.contracts.find(contract => contract.contractKey === key && contract.status === "accepted");
}

const setBriefInput = SwarmBriefFieldsSchema.extend({ ...writeFields, expectedVersion: nonnegative });
export function setSwarmBrief(board: SwarmBoard, input: z.input<typeof setBriefInput>): SwarmBoardWriteResult {
  return write(board, "set_brief", setBriefInput, input, data => {
    if (data.actor.agentId !== board.rootCommanderId) return failure("UNAUTHORIZED");
    if (board.status !== "active") return failure("RUN_DRAINING");
    if (board.revision !== data.expectedVersion) return swarmVersionConflict("boardRevision", board.revision, board.status);
    if (board.tasks.length || board.brief?.status === "confirmed") return failure("BRIEF_FROZEN");
    const required = board.briefMode === "required" || board.brief?.status === "pending";
    if (required && data.briefApproval === "auto") return failure("BRIEF_CONFIRMATION_REQUIRED");
    const { actor, expectedVersion, operationId, nowMs, ...fields } = data;
    const briefMode = required ? "required" : fields.briefApproval ?? "auto";
    const brief = buildSwarmBrief({ ...fields, briefApproval: briefMode }, actor.agentId, nowMs, board.brief);
    return { ok: true, patch: { brief, briefMode }, result: { briefVersion: brief.version } };
  });
}

// Trusted user RPC only. MCP tools have no equivalent confirmation parameter.
const briefDecision = z.strictObject({
  ...writeFields, expectedVersion: nonnegative, briefVersion: positive, decision: z.enum(["confirm", "cancel"]),
});
export function decideSwarmBrief(board: SwarmBoard, input: z.input<typeof briefDecision>): SwarmBoardWriteResult {
  return write(board, "decide_brief", briefDecision, input, data => {
    if (data.actor.agentId !== board.rootCommanderId) return failure("UNAUTHORIZED");
    const { brief } = board;
    if (data.expectedVersion !== board.revision || data.briefVersion !== brief?.version) return failure("VERSION_CONFLICT");
    if (board.status !== "active" || brief.status !== "pending" || board.tasks.length) return failure("INVALID_TRANSITION");
    if (data.decision === "cancel") return { ok: true, patch: { status: "completed", brief: undefined } };
    const version = brief.version + 1;
    return {
      ok: true, result: { briefVersion: version },
      patch: { brief: { ...brief, version, status: "confirmed", confirmedAtMs: data.nowMs, updatedAtMs: data.nowMs } },
    };
  });
}

export function buildPendingSwarmTask(
  board: SwarmBoard, input: z.output<typeof SwarmTaskInputSchema>, nowMs: number, previous?: SwarmTask, replan = false,
): SwarmTask {
  const { blueprintRefs, decisions, acceptance, forbidden, existingWorkspaceId, candidate = 1, ...spec } = input;
  if (existingWorkspaceId) spec.workspaceId = existingWorkspaceId;
  // Explicit reassign already advanced the attempt. An expired unused dispatch advances here.
  const attempt = previous ? previous.attempt + Number(replan) : 1;
  return {
    ...spec, ownerAgentId: null, attempt, status: "pending", integrationStatus: "none",
    ...(candidate > 1 && { candidate }),
    version: (previous?.version ?? 0) + 1, createdAtMs: previous?.createdAtMs ?? nowMs,
    previousOwnerAgentIds: previous && replan ? [...previous.previousOwnerAgentIds, null] : previous?.previousOwnerAgentIds ?? [],
    lateProposals: previous?.lateProposals ?? [],
    ...(previous?.returnedBy && {
      returnedBy: previous.returnedBy, reviewedBy: previous.reviewedBy,
      feedback: previous.feedback, reviewHistory: previous.reviewHistory,
    }),
    contractRefs: spec.contractRefs.map(({ contractKey, version }) => ({
      contractKey, version: version ?? acceptedContract(board, contractKey)?.version ?? null,
    })),
    needsContractReview: spec.contractRefs.some(ref =>
      ref.version !== null && ref.version < (acceptedContract(board, ref.contractKey)?.version ?? 0)),
    waitingOn: [], updatedAtMs: nowMs, lastProgressAtMs: null, progressNote: null, evidence: null, blocker: null,
  };
}

const registerInput = z.strictObject({
  ...writeFields, operationId: SwarmDispatchIdentifierSchema, plan: planInput.optional(),
  tasks: z.array(SwarmTaskInputSchema).min(1), reassignTaskIds: z.set(id).max(MAX_SWARM_TASKS).optional(),
  replanTaskIds: z.set(id).max(MAX_SWARM_TASKS).optional(), brief: SwarmBriefFieldsSchema.optional(),
});
export function registerSwarmTasks(
  board: SwarmBoard, input: WriteInput & {
    tasks: readonly (SwarmTaskInput | ExpandedSwarmTask)[];
    plan?: z.infer<typeof planInput>;
    reassignTaskIds?: ReadonlySet<string>;
    replanTaskIds?: ReadonlySet<string>;
    brief?: SwarmBriefFields;
  },
): SwarmBoardWriteResult {
  return write(board, "register", registerInput, input, ({ actor, tasks, plan, nowMs, reassignTaskIds, replanTaskIds, brief }) => {
    const gate = checkSwarmBriefPlan(board.brief, { briefMode: board.briefMode, briefApproval: brief?.briefApproval });
    if (!gate.ok) return gate;
    if (brief && actor.agentId !== board.rootCommanderId) return failure("UNAUTHORIZED");
    if (brief && (board.tasks.length || board.brief)) return failure("BRIEF_FROZEN");
    const runBrief = brief ? buildSwarmBrief(brief, actor.agentId, nowMs) : board.brief;
    if (tasks.some(task => !withinSwarmBriefScope(runBrief, task))) return failure("BRIEF_SCOPE_VIOLATION");
    if (plan && plan.ticketIds.length !== tasks.length) return failure("INVALID_TRANSITION");
    if (!validSwarmWorkspaceTargets(tasks)) return failure("INVALID_TRANSITION");
    if (board.status !== "active") return failure("RUN_DRAINING");
    if (tasks.length > MAX_SWARM_TASKS) return failure("TASK_LIMIT_EXCEEDED");
    const byId = new Map(board.tasks.map(task => [task.taskId, task]));
    const incoming = new Set<string>();
    // Accept expanded plans directly while leaving handoff-only instructions out of the snapshot.
    for (const spec of tasks) {
      const { existingWorkspaceId } = spec;
      if (existingWorkspaceId) {
        if (spec.workspaceId && spec.workspaceId !== existingWorkspaceId) return failure("INVALID_TRANSITION");
        spec.workspaceId = existingWorkspaceId;
      }
      const previous = byId.get(spec.taskId);
      if (previous?.claimMode) return failure("INVALID_TRANSITION");
      if (incoming.has(spec.taskId)) return failure("UNMET_DEPENDENCY");
      incoming.add(spec.taskId);
      const replan = !previous?.awaitingRedispatch && replanTaskIds?.has(spec.taskId) === true;
      if (previous && (previous.status !== "pending" || previous.ownerAgentId !== null ||
          (!replan && !previous.awaitingRedispatch && (!reassignTaskIds?.has(spec.taskId) || previous.attempt <= 1)))) return failure("UNMET_DEPENDENCY");
      if (previous?.returnedBy && previous.roleId !== spec.roleId) return failure("ROLE_MISMATCH");
      if (spec.writePaths.length && board.fileClaims?.length) {
        const conflicts = board.fileClaims.some(claim => (!spec.workspaceId || claim.workspaceId === spec.workspaceId)
          && spec.writePaths.some(path => swarmWritePathsConflict(path.normalize("NFC"), claim.path)));
        if (conflicts) return failure("FILE_CLAIM_CONFLICT");
      }
      const task = buildPendingSwarmTask(board, spec, nowMs, previous, replan);
      if (actor.agentId !== board.rootCommanderId && (task.allowLeadSpawn || !mayManage(board, actor, task)
        || (previous && !mayManage(board, actor, previous)))) return failure("UNAUTHORIZED");
      byId.set(task.taskId, task);
    }
    if (byId.size > MAX_SWARM_TASKS) return failure("TASK_LIMIT_EXCEEDED");
    const all = [...byId.values()];
    if (!validTaskGraph(all)) return failure("UNMET_DEPENDENCY");
    if (replanTaskIds?.size) {
      const existing = board.tasks.filter(task => !incoming.has(task.taskId) && (live(task) || task.status === "pending"));
      if (hasSwarmBatchConflict(existing, all.filter(task => incoming.has(task.taskId)))) {
        return failure("UNMET_DEPENDENCY");
      }
    }
    return {
      ok: true, patch: { tasks: all, ...(brief && { brief: runBrief }) },
      result: plan && { plan: {
        taskIds: tasks.map(task => task.taskId), ticketIds: plan.ticketIds,
        branchNames: tasks.map(task => task.branchName ?? null), recordedAtMs: nowMs,
      } },
    };
  });
}

export function swarmPrerequisitesMet(board: SwarmBoard, task: SwarmTask) {
  return !task.needsContractReview
    && task.dependsOn.every(id => board.tasks.some(other => other.taskId === id && other.status === "done"))
    && task.contractRefs.every(ref => acceptedContract(board, ref.contractKey)?.version === ref.version);
}

export function readySwarmPoolTask(board: SwarmBoard, task: SwarmTask) {
  return board.status === "active" && !!task.claimMode && task.approvalState === "approved" && !task.cancelRequested
    && task.status !== "done" && task.status !== "failed" && swarmPrerequisitesMet(board, task)
    && (task.slots ? task.slots.some(s => !s.claimId) : task.status === "pending");
}

function ready(board: SwarmBoard, task: SwarmTask) {
  if (task.claimMode) return readySwarmPoolTask(board, task);
  if (board.status !== "active" || task.status !== "pending" || !swarmPrerequisitesMet(board, task)) return false;
  const active = board.tasks.filter(t => !t.claimMode && live(t));
  const pool = (board.claims ?? []).map(c => ({ ...c, resources: board.tasks.find(t => t.taskId === c.taskId)?.resources }));
  return !hasSwarmBatchConflict([...active, ...pool], [task]);
}

export function isSwarmTaskReady(board: SwarmBoard, taskId: string): boolean {
  const task = board.tasks.find(item => item.taskId === taskId);
  return !!task && ready(board, task);
}

function replaceTask(board: SwarmBoard, task: SwarmTask, proposal = false): Change {
  return {
    ok: true, patch: {
      tasks: board.tasks.map(current => current.taskId === task.taskId ? task : current),
      ...(!live(task) && board.fileClaims?.length
        ? { fileClaims: board.fileClaims.filter(claim => claim.taskId !== task.taskId) } : {}),
    },
    result: { taskId: task.taskId, taskVersion: task.version, attempt: task.attempt, ...(proposal && { lateProposal: true }) },
  };
}

// The replacement ends the whole attempt. Keep every binding for late evidence
// and use replaceTask to release the attempt's file locks in the same write.
export function revokeSwarmTaskClaims(board: SwarmBoard, task: SwarmTask, summary: "DROPPED" | "CANCELLED" | "REASSIGNED") {
  const revoked = (board.claims ?? []).filter(claim => claim.taskId === task.taskId);
  const revokedClaimIds = revoked.map(claim => claim.claimId);
  const participations = [...task.participations ?? [], ...revoked.map(claim => ({
    claimId: claim.claimId, taskAttempt: claim.taskAttempt, slotId: claim.slotId, slotAttempt: claim.slotAttempt,
    workerId: claim.workerId, workerEpoch: claim.workerEpoch, agentId: claim.agentId, roleId: claim.roleId,
    workspaceId: claim.workspaceId, version: claim.version + 1, updatedAtMs: task.updatedAtMs,
    status: "revoked" as const, summary,
  }))];
  const next = { ...task, participations };
  if (summary === "CANCELLED" && task.slots) {
    next.slots = task.slots.map(slot => slot.claimId && revokedClaimIds.includes(slot.claimId)
      ? { ...slot, claimId: null } : slot);
  }
  const change = replaceTask(board, next);
  change.patch.claims = (board.claims ?? []).filter(claim => claim.taskId !== task.taskId);
  change.patch.poolProtocol = board.poolProtocol;
  change.result = { ...change.result, revokedClaimIds };
  return change;
}

const taskTarget = { taskId: id, expectedVersion: positive };
const claimInput = z.strictObject({ ...writeFields, ...taskTarget });
export function claimSwarmTask(board: SwarmBoard, input: z.input<typeof claimInput>): SwarmBoardWriteResult {
  return write(board, "claim", claimInput, input, ({ actor, taskId, expectedVersion, nowMs }) => {
    if (board.status !== "active") return failure("RUN_DRAINING");
    const task = board.tasks.find(item => item.taskId === taskId);
    if (!task) return failure("TASK_NOT_FOUND");
    if (actor.agentId === board.rootCommanderId) return failure("UNAUTHORIZED");
    if (task.version !== expectedVersion) return swarmTaskConflict(task);
    if (task.claimMode) return failure("INVALID_TRANSITION", "工人池请用 claim_next，expectedVersion 填 workerVersion。");
    if (task.status !== "pending") return failure("INVALID_TRANSITION", "仅 pending 可认领。已认领时用 update 更新进度。");
    if (task.roleId !== actor.roleId) return failure("ROLE_MISMATCH");
    if (task.returnedBy === actor.agentId) return failure("RETURNED_OWNER_EXCLUDED");
    if (!ready(board, task)) return failure("UNMET_DEPENDENCY");
    const { awaitingRedispatch, ...current } = task;
    return replaceTask(board, {
      ...current, ownerAgentId: actor.agentId, status: "claimed", version: task.version + 1, updatedAtMs: nowMs, claimedAtMs: nowMs,
    });
  });
}

const fileInput = z.strictObject({
  ...writeFields, ...taskTarget, attempt: positive, paths: SwarmClaimPathsInputSchema,
});
export type SwarmFileOperation = z.input<typeof fileInput>;

function changeFiles(
  board: SwarmBoard, action: "claim_files" | "release_files", input: SwarmFileOperation, context: SwarmClaimContext,
): SwarmBoardWriteResult {
  return write(board, action, fileInput, input, ({ taskId, actor, paths, expectedVersion, attempt, nowMs }, revision) => {
    const task = board.tasks.find(item => item.taskId === taskId);
    if (!task) return failure("TASK_NOT_FOUND");
    const { workspaceId, caseInsensitive } = context;
    const binding = board.claims?.find(c => c.taskId === taskId && c.agentId === actor.agentId && isActiveSwarmClaim(c));
    if (context.claimId && context.claimId !== binding?.claimId) return failure("UNAUTHORIZED");
    if (!live(task) || (task.claimMode ? !binding || binding.workspaceId !== workspaceId || binding.roleId !== actor.roleId
      : actor.agentId !== task.ownerAgentId || actor.roleId !== task.roleId)
      || !id.safeParse(workspaceId).success || !isSafeSwarmPublicText(workspaceId)
      || (task.workspaceId && task.workspaceId !== workspaceId)
      || (context.taskWorkspaces?.has(taskId) && context.taskWorkspaces.get(taskId) !== workspaceId)) return failure("UNAUTHORIZED");
    if (attempt !== task.attempt || task.version !== expectedVersion) return swarmTaskConflict(task);
    const claims = board.fileClaims ?? [];
    const owned = claims.filter(item => item.taskId === taskId && item.ownerAgentId === actor.agentId);
    if (owned.some(item => item.workspaceId !== workspaceId)) return failure("UNAUTHORIZED");
    const key = (path: string) => normalizeSwarmClaimPath(path, caseInsensitive);
    const requested = new Map(paths.map(path => [key(path), path]));
    const held = new Map(owned.map(claim => [key(claim.path), claim.path]));
    const alreadyHeldPaths = owned.filter(item => requested.has(key(item.path))).map(item => item.path);
    const added = [...requested.values()].filter(path => !held.has(key(path)));
    const releasing = action === "release_files";
    if (!releasing) {
      if (task.cancelRequested) return failure("INVALID_TRANSITION");
      if (board.status !== "active") return failure("RUN_DRAINING");
      if (context.indexAvailable === false) return failure("CLAIM_INDEX_UNAVAILABLE");
      if (added.some(path => !withinSwarmClaimScope(path, binding?.claimScopes ?? task.claimScopes ?? [], caseInsensitive))) {
        return failure("CLAIM_SCOPE_VIOLATION");
      }
      if (owned.length + added.length > MAX_SWARM_TASK_CLAIMS || claims.length + added.length > MAX_SWARM_FILE_CLAIMS) {
        return failure("CLAIM_LIMIT_EXCEEDED");
      }
      const conflicts = findSwarmFileConflicts(board, taskId, added, { ...context, claimId: binding?.claimId });
      if (conflicts.length) return { ...failure("FILE_CLAIM_CONFLICT"), conflicts };
    }
    const result = releasing ? { releasedPaths: alreadyHeldPaths } : { claimedPaths: added, alreadyHeldPaths };
    if (!(releasing ? alreadyHeldPaths : added).length) {
      return { ok: true, patch: {}, result: { ...result, taskId, attempt, taskVersion: task.version, deduplicated: true } };
    }
    const change = replaceTask(board, {
      ...task, version: task.version + 1, updatedAtMs: nowMs,
      ...(task.ownerAgentId && task.status === "claimed" && task.claimedAtMs == null && { claimedAtMs: task.updatedAtMs }),
    });
    change.patch.fileClaims = releasing
      ? claims.filter(item => !owned.includes(item) || !requested.has(key(item.path)))
      : [...claims, ...added.map(path => ({
        workspaceId, path, taskId, attempt, ownerAgentId: actor.agentId, roleId: actor.roleId, claimedAtMs: nowMs, revision,
        ...(binding && { claimId: binding.claimId, slotAttempt: binding.slotAttempt }),
      }))];
    return { ...change, result: { ...change.result, ...result } };
  });
}

export function claimSwarmFiles(board: SwarmBoard, input: SwarmFileOperation, context: SwarmClaimContext) {
  return changeFiles(board, "claim_files", input, context);
}

export type SwarmClaimReplayCache = readonly {
  key: string;
  digest: string;
  conflicts: SwarmFileConflict[];
}[];

// Private, bounded Root state. A rejected batch changes neither the board nor its
// revision. Publish the returned cache under the same lock as the conflict journal.
export function claimSwarmFilesWithReplay(
  board: SwarmBoard, input: SwarmFileOperation, context: SwarmClaimContext, cache: SwarmClaimReplayCache = [],
): { result: SwarmBoardWriteResult; cache: SwarmClaimReplayCache; replayed: boolean } {
  const parsed = fileInput.safeParse(input, { reportInput: true });
  if (!parsed.success) return { result: invalid(parsed.error), cache, replayed: false };
  const { actor, operationId, nowMs, ...payload } = parsed.data;
  if (!authorized(board, actor)) return { result: failure("UNAUTHORIZED"), cache, replayed: false };
  const key = JSON.stringify([board.serverId, board.rootCommanderId, board.runId, board.generation, actor.agentId, operationId]);
  const digest = fingerprint("claim_files", { ...payload, workspaceId: context.workspaceId, roleId: actor.roleId });
  const prior = cache.find(item => item.key === key);
  if (prior) {
    if (prior.digest !== digest) return { result: failure("OPERATION_ID_CONFLICT"), cache, replayed: false };
    return { result: { ...failure("FILE_CLAIM_CONFLICT"), conflicts: prior.conflicts }, cache, replayed: true };
  }
  const result = claimSwarmFiles(board, parsed.data, context);
  if (result.ok || !result.conflicts) return { result, cache, replayed: result.ok && result.replayed };
  const entry = immutable({ key, digest, conflicts: result.conflicts });
  return { result, cache: [...cache, entry].slice(-64), replayed: false };
}

export function releaseSwarmFiles(board: SwarmBoard, input: SwarmFileOperation, context: SwarmClaimContext) {
  return changeFiles(board, "release_files", input, context);
}

const updateInput = z.strictObject({
  ...writeFields, ...taskTarget, status: SwarmTaskStatusSchema, attempt: positive.optional(),
  confirmedOwnerExited: z.boolean().optional(),
  progressNote: note.optional(), waitingOn: ids.optional(), evidence: note.optional(), blocker: note.optional(),
});
const transitions: Record<SwarmTaskStatus, SwarmTaskStatus[]> = {
  pending: [], claimed: ["in_progress"], in_progress: ["in_progress", "blocked", "done", "failed"],
  blocked: ["in_progress"], done: [], failed: [],
};

export function updateSwarmTask(board: SwarmBoard, input: z.input<typeof updateInput>): SwarmBoardWriteResult {
  return write(board, "update", updateInput, input, (data, revision) => {
    const { actor, taskId, expectedVersion, status, progressNote, evidence, blocker, waitingOn, nowMs } = data;
    const task = board.tasks.find(item => item.taskId === taskId);
    if (!task) return failure("TASK_NOT_FOUND");
    if (task.claimMode) return failure("INVALID_TRANSITION", "请带上当前 claimId，expectedVersion 填 claimVersion。");
    if (actor.agentId === board.rootCommanderId) {
      if (data.confirmedOwnerExited !== true) return failure("UNAUTHORIZED");
      if (board.status !== "draining" || !live(task) || status !== "failed") return failure("INVALID_TRANSITION");
      if (task.version !== expectedVersion || (data.attempt !== undefined && data.attempt !== task.attempt)) {
        return swarmTaskConflict(task);
      }
      // Keep the last owner for reconciliation, but release the task for run completion.
      return replaceTask(board, {
        ...task, status, version: task.version + 1, updatedAtMs: nowMs, waitingOn: [],
        progressNote: progressNote ?? task.progressNote, evidence: evidence ?? task.evidence, blocker: blocker ?? task.blocker,
      });
    }
    if (data.confirmedOwnerExited) return failure("UNAUTHORIZED");
    const priorIndex = task.previousOwnerAgentIds.indexOf(actor.agentId);
    const uniqueFormerOwner = actor.agentId !== task.ownerAgentId && priorIndex >= 0
      && task.previousOwnerAgentIds.lastIndexOf(actor.agentId) === priorIndex;
    const attempt = data.attempt ?? (uniqueFormerOwner ? priorIndex + 1 : task.attempt);
    const terminal = status === "done" || status === "failed";
    if (actor.roleId !== task.roleId) return failure("ROLE_MISMATCH");
    if (attempt < task.attempt) {
      if (task.previousOwnerAgentIds[attempt - 1] !== actor.agentId) return failure("UNAUTHORIZED");
      if (board.status !== "active") return failure("RUN_DRAINING");
      if (!terminal || !(evidence || blocker)) return failure("INVALID_TRANSITION");
      // A separate append never invalidates the current worker's task CAS token or progress clock.
      const proposal = {
        authorAgentId: actor.agentId, attempt, status, evidence: evidence ?? null, blocker: blocker ?? null,
        createdAtMs: nowMs, revision,
      };
      return replaceTask(board, { ...task, lateProposals: [...task.lateProposals, proposal] }, true);
    }
    if (actor.agentId !== task.ownerAgentId) return failure("UNAUTHORIZED");
    if (task.version !== expectedVersion || attempt !== task.attempt) return swarmTaskConflict(task);
    if (board.status === "draining") {
      // The parent still needs the outcome of started work, including a new blocker.
      const report = status === "blocked" ? task.status !== "blocked" : terminal && evidence;
      if (!live(task) || !report) return failure("RUN_DRAINING");
    } else if (!transitions[task.status].includes(status)) {
      const allowed = transitions[task.status].join("、");
      return failure("INVALID_TRANSITION", allowed ? `当前状态为 ${task.status}，请先更新到 ${allowed}。` : "任务已结束，请停止更新。");
    }
    if ((status === "done" && !evidence) || (status === "blocked" && !blocker && !waitingOn?.length)) {
      const issue = status === "done" ? { field: "evidence", reason: "done 需要 evidence，请填写完成事项和验证结果。" }
        : { field: "blocker", reason: "blocked 需要填写 blocker 或 waitingOn。" };
      return { ...failure("INVALID_TRANSITION", issue.reason), issues: [issue] };
    }
    // The current owner and attempt were verified above. Losing spawn permission
    // cannot discharge responsibility for Helpers already assigned to this task.
    if (board.status === "active" && status === "done" && hasUnsettledHelpers(board, task)) {
      return failure("ACTIVE_HELPERS");
    }
    if (status === task.status && !progressNote && !evidence && !waitingOn) {
      return failure("INVALID_TRANSITION", "重复报告进度时请提供 summary、evidence 或 waitingOn。");
    }
    return replaceTask(board, {
      ...task, status, version: task.version + 1, updatedAtMs: nowMs, lastProgressAtMs: nowMs,
      progressNote: progressNote ?? task.progressNote, waitingOn: terminal ? [] : waitingOn ?? [],
      evidence: evidence ?? task.evidence, blocker: status === "blocked" || status === "failed" ? blocker ?? null : null,
      integrationStatus: status === "done" && task.isolation === "worktree" ? "pending_review" : "none",
    });
  });
}

const postInput = z.strictObject({
  ...writeFields, ...messageFields, body: contractBody, breaking: z.boolean().optional(),
  toAgentIds: ids.default([]), toTaskIds: ids.default([]), toRoleIds: ids.default([]),
});
function newMentionTargets(board: SwarmBoard, author: string, message: z.infer<typeof postInput>,
  bindings?: readonly RecipientBinding[]): Targets {
  // Compare the exact summary within the bounded ring. A partial overlap should notify only new recipients.
  const matches = board.messages.filter(item =>
    item.kind === "mention" && item.authorAgentId === author && item.summary === message.summary);
  function fresh(field: keyof Targets) {
    function key(target: string, recipients?: readonly RecipientBinding[]) {
      const binding = field === "toAgentIds" && recipients?.find(entry => entry.agentId === target);
      return binding ? JSON.stringify([target, binding.taskId, binding.attempt, binding.claimId,
        binding.slotAttempt, binding.workerEpoch]) : JSON.stringify([target]);
    }
    const seen = new Set(matches.flatMap(item => item[field].map(target => key(target, item.recipientBindings))));
    return [...new Set(message[field])].filter(target => !seen.has(key(target, bindings)));
  }
  return { toAgentIds: fresh("toAgentIds"), toRoleIds: fresh("toRoleIds"), toTaskIds: fresh("toTaskIds") };
}

function messageReceipt({ messageId, taskId, contractKey, contractVersion }: SwarmMessage) {
  return {
    messageId, ...(taskId && { taskId }),
    ...(contractKey && { contractKey }), ...(contractVersion && { contractVersion }),
  };
}

// Pass the authoritative expansion separately so a retry with a changed
// directory still matches the original operation fingerprint.
export function postSwarmMessage(
  board: SwarmBoard, input: z.input<typeof postInput>, resolvedAgentIds?: readonly string[],
  recipientBindings?: readonly RecipientBinding[],
): SwarmBoardWriteResult {
  return write(board, "post", postInput, input, (data, revision, digest) => {
    if (board.status !== "active") return failure("RUN_DRAINING");
    const { actor, kind, taskId, toTaskId, contractKey, summary, body, breaking, nowMs } = data;
    if ((taskId && !board.tasks.some(task => task.taskId === taskId))
      || (toTaskId && !board.tasks.some(task => task.taskId === toTaskId))
      || data.toTaskIds.some(target => !board.tasks.some(task => task.taskId === target))) {
      return failure("TASK_NOT_FOUND");
    }
    if (kind !== "contract" && body.length > MAX_SWARM_MESSAGE_CHARS) {
      return { ...failure("PAYLOAD_TOO_LARGE"), issues: [
        { field: "body", reason: `最多 ${MAX_SWARM_MESSAGE_CHARS} 个字符，实际 ${body.length} 个字符，请缩短内容。` },
      ] };
    }
    if (kind !== "contract" && breaking !== undefined) return failure("INVALID_TRANSITION");
    if (toTaskId && (data.toTaskIds.length || data.toRoleIds.length || kind === "contract")) {
      return failure("INVALID_TRANSITION");
    }
    const frozen = toTaskId !== undefined || (resolvedAgentIds !== undefined && (directed(data) || resolvedAgentIds.length > 0));
    if (frozen) {
      const recipients = ids.min(1).safeParse(resolvedAgentIds ?? data.toAgentIds);
      if (!recipients.success) return failure("INVALID_TRANSITION");
      data.toAgentIds = [...new Set(recipients.data)];
      if (toTaskId) {
        const target = board.tasks.find(task => task.taskId === toTaskId)!;
        if (!target.claimMode && data.toAgentIds.length !== 1) return failure("INVALID_TRANSITION");
        if (target.claimMode && !recipientBindings) {
          recipientBindings = board.claims?.filter(claim => claim.taskId === toTaskId && isActiveSwarmClaim(claim) &&
            data.toAgentIds.includes(claim.agentId)).map(({ agentId, taskId, taskAttempt, claimId, slotAttempt, workerEpoch }) =>
              ({ agentId, taskId, attempt: taskAttempt, claimId, slotAttempt, workerEpoch }));
        }
        if (target.claimMode && data.toAgentIds.some(agentId => !board.claims?.some(claim =>
          claim.agentId === agentId && claim.taskId === toTaskId && isActiveSwarmClaim(claim) &&
          recipientBindings?.some(binding => binding.agentId === agentId && binding.taskId === toTaskId &&
            binding.attempt === claim.taskAttempt && binding.claimId === claim.claimId &&
            binding.slotAttempt === claim.slotAttempt && binding.workerEpoch === claim.workerEpoch)))) {
          return failure("UNAUTHORIZED");
        }
      }
    }
    let targets: Targets = { toAgentIds: data.toAgentIds, toRoleIds: data.toRoleIds, toTaskIds: data.toTaskIds };
    if (kind === "mention") {
      if (!directed(targets)) return failure("INVALID_TRANSITION");
      targets = newMentionTargets(board, actor.agentId, data, recipientBindings);
      if (frozen ? !targets.toAgentIds.length : !directed(targets)) {
        return { ok: true, patch: {}, result: { deduplicated: true } };
      }
    }
    const taskLink = taskId ? { taskId } : {};
    let contracts = board.contracts;
    let contractLink: Pick<SwarmMessage, "contractKey" | "contractVersion"> = contractKey ? { contractKey } : {};
    if (kind === "contract") {
      if (!contractKey) return failure("INVALID_TRANSITION");
      const version = contracts.filter(contract => contract.contractKey === contractKey).length + 1;
      contracts = [...contracts, {
        contractKey, version, status: "proposed", title: summary, body, breaking: breaking ?? false, ...taskLink,
        proposedByAgentId: actor.agentId, acceptedByAgentId: null, revision, createdAtMs: nowMs, updatedAtMs: nowMs,
      }];
      contractLink = { contractKey, contractVersion: version };
    }
    const messageId = "message-" + revision;
    const bindings = recipientBindings?.filter(binding => targets.toAgentIds.includes(binding.agentId));
    const message: SwarmMessage = {
      ...(bindings?.length && { recipientBindings: bindings }),
      messageId, operationId: data.operationId, fingerprint: digest, revision, kind, summary, ...taskLink, ...contractLink, ...targets,
      ...(toTaskId && { toTaskId }),
      body: kind === "contract" ? sanitizeSwarmReadableMessage(body.trim(), MAX_SWARM_MESSAGE_CHARS) : body,
      authorAgentId: actor.agentId, authorRoleId: actor.roleId, createdAtMs: nowMs,
    };
    const messages = [...board.messages, message];
    // sinceRevision is exclusive. A reader exactly at the last evicted revision has lost nothing.
    const oldestAvailableRevision = messages.length > MAX_SWARM_MESSAGES
      ? messages.shift()!.revision : board.oldestAvailableRevision;
    return {
      ok: true, patch: { messages, contracts, oldestAvailableRevision },
      result: messageReceipt(message),
    };
  });
}

const ruleFindingInput = z.strictObject({
  ...writeFields, messageId: id, taskId: id.optional(), expectedVersion: positive,
  decision: SwarmReviewRulingDecisionSchema, reason: swarmMessageText("reason"),
});

export function ruleSwarmFinding(board: SwarmBoard, input: z.input<typeof ruleFindingInput>): SwarmBoardWriteResult {
  return write(board, "rule_finding", ruleFindingInput, input, (data, revision) => {
    if (board.status !== "active") return failure("RUN_DRAINING");
    const { actor, messageId, taskId, decision, reason, expectedVersion, nowMs } = data;
    const message = board.messages.find(item => item.messageId === messageId);
    if (!message || (message.kind !== "blocker" && message.kind !== "finding") ||
        (taskId && taskId !== message.taskId)) return failure("INVALID_TRANSITION");
    if (actor.agentId !== board.rootCommanderId) {
      const task = board.tasks.find(item => item.taskId === message.taskId);
      if (!task || !mayManage(board, actor, task)) return failure("UNAUTHORIZED");
    }
    if (actor.agentId === message.authorAgentId) return failure("REVIEW_NOT_ALLOWED");
    const current = message.ruling?.revision ?? message.revision;
    if (expectedVersion !== current) {
      return swarmVersionConflict("messageRevision", current, message.ruling?.decision ?? "pending");
    }
    const ruling = {
      decision, reason, decidedByAgentId: actor.agentId, decidedByRoleId: actor.roleId, decidedAtMs: nowMs, revision,
    };
    return {
      ok: true, patch: { messages: board.messages.map(item => item === message ? { ...message, ruling } : item) },
      result: { messageId, ...(message.taskId && { taskId: message.taskId }), rulingDecision: decision },
    };
  });
}

export function hasUnsettledHelpers(board: SwarmBoard, task: SwarmTask) {
  const parents = new Map(board.tasks.map(item => [item.taskId, item.parentTaskId]));
  return board.tasks.some(item => {
    if (item.status === "done" || item.status === "failed" || item.approvalState === "proposed") return false;
    for (let id = item.parentTaskId; id; id = parents.get(id) ?? null) {
      if (id === task.taskId) return true;
    }
    return false;
  });
}

const sendBackInput = z.strictObject({ ...writeFields, ...taskTarget, attempt: positive, feedback: SwarmFeedbackSchema });
export type SwarmSendBackInput = z.input<typeof sendBackInput>;
export type SwarmSettlementResult = SwarmBoardError | (Extract<SwarmBoardWriteResult, { ok: true }> & {
  reservations: SwarmReservationLedger;
});

function settleAttempt(
  result: SwarmBoardWriteResult, reservations: SwarmReservationLedger, reason: "reassigned" | "completed",
): SwarmSettlementResult {
  if (!result.ok) return result;
  const { board, receipt } = result;
  if (result.replayed || !receipt.taskId || !receipt.attempt) return { ...result, reservations };
  const ledger = retireSwarmReservationsForTask(reservations, {
    taskId: receipt.taskId, taskAttempt: receipt.attempt - Number(reason === "reassigned"),
    rootCommanderId: board.rootCommanderId, generation: board.generation, runId: board.runId,
    nowMs: board.updatedAtMs, reason,
  });
  return { ...result, reservations: ledger };
}

export function sendBackSwarmTask(
  board: SwarmBoard, input: SwarmSendBackInput, reservations: SwarmReservationLedger = [],
): SwarmSettlementResult {
  const result = write(board, "send_back", sendBackInput, input, data => {
    if (board.status !== "active") return failure("RUN_DRAINING");
    const { actor, taskId, nowMs, feedback } = data;
    const task = board.tasks.find(item => item.taskId === taskId);
    if (!task) return failure("TASK_NOT_FOUND");
    if (!mayManage(board, actor, task) || (actor.agentId !== board.rootCommanderId && task.parentTaskId !== actor.leadTaskId)) {
      return failure("UNAUTHORIZED");
    }
    if (task.version !== data.expectedVersion || task.attempt !== data.attempt) return swarmTaskConflict(task);
    const returnedBy = task.ownerAgentId;
    if (task.claimMode) return failure("INVALID_TRANSITION");
    const reviewedBy = actor.agentId;
    if (task.status !== "done" || !returnedBy || returnedBy === reviewedBy) return failure("REVIEW_NOT_ALLOWED");
    if (task.integrationStatus === "accepted" || task.integrationStatus === "merged") return failure("REVIEW_ALREADY_INTEGRATED");
    const compacted = compactedReviewError(task);
    if (compacted) return compacted;
    if (hasUnsettledHelpers(board, task)) return failure("ACTIVE_HELPERS");
    const dependentTaskIds = board.tasks.filter(item => item.dependsOn.includes(taskId)
      && (live(item) || item.status === "done" || (item.status === "failed" && !!item.ownerAgentId)
        || item.previousOwnerAgentIds.some(Boolean))).map(item => item.taskId);
    if (dependentTaskIds.length) return { ...failure("DEPENDENT_ALREADY_STARTED"), dependentTaskIds };
    const ticket = reservations.find(item => item.taskId === taskId && item.runId === board.runId
      && item.generation === board.generation && item.rootCommanderId === board.rootCommanderId
      && (item.taskAttempt ?? 1) === task.attempt && item.boundAgentId === returnedBy);
    const workspaceId = ticket?.consumedWorkspaceId ?? ticket?.targetWorkspaceId ?? task.workspaceId;
    const entry: SwarmReviewReturn = {
      attempt: task.attempt, returnedBy, reviewedBy, feedback, returnedAtMs: nowMs,
      ...(task.evidence && { previousEvidence: sanitizeSwarmReadableSummary(task.evidence) }),
      ...(workspaceId && { previousWorkspaceId: workspaceId }),
      ...(task.branchName && { previousBranchName: task.branchName }),
    };
    const { claimedAtMs, ...previous } = task;
    const change = replaceTask(board, {
      ...previous, returnedBy, reviewedBy, feedback, awaitingRedispatch: true,
      status: "pending", integrationStatus: "none", ownerAgentId: null, attempt: task.attempt + 1,
      version: task.version + 1, updatedAtMs: nowMs, previousOwnerAgentIds: [...task.previousOwnerAgentIds, returnedBy],
      reviewHistory: [...task.reviewHistory ?? [], entry].slice(-8),
      lastProgressAtMs: null, waitingOn: [], evidence: null, progressNote: null, blocker: null,
    });
    if (task.isolation === "worktree") {
      change.patch.returnedWorktrees = [...board.returnedWorktrees ?? [], {
        taskId, attempt: task.attempt, ownerAgentId: returnedBy, ...(workspaceId && { workspaceId }),
        ...(task.branchName && { branchName: task.branchName }),
      }];
    }
    return { ...change, result: { ...change.result, returnedBy, reviewedBy, feedback } };
  });
  return settleAttempt(result, reservations, "reassigned");
}

const worktreeDecision = z.strictObject({ ...writeFields, taskId: id, attempt: positive, expectedVersion: nonnegative });
export function settleSwarmReturnedWorktree(
  board: SwarmBoard, input: z.input<typeof worktreeDecision>,
): SwarmBoardWriteResult {
  return write(board, "settle_returned_worktree", worktreeDecision, input, data => {
    if (data.actor.agentId !== board.rootCommanderId) return failure("UNAUTHORIZED");
    if (data.expectedVersion !== board.revision) return swarmVersionConflict("boardRevision", board.revision, board.status);
    const current = board.returnedWorktrees ?? [];
    const remaining = current.filter(tree => tree.taskId !== data.taskId || tree.attempt !== data.attempt);
    if (remaining.length === current.length) return failure("INVALID_TRANSITION");
    return { ok: true, patch: { returnedWorktrees: remaining }, result: { taskId: data.taskId, attempt: data.attempt } };
  });
}

export const SwarmResolutionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("accept_contract"), contractKey: id, version: positive }),
  z.strictObject({ kind: z.literal("unblock_task"), ...taskTarget }),
  z.strictObject({ kind: z.literal("reassign_task"), ...taskTarget, ownerExited: z.boolean() }),
  z.strictObject({ kind: z.literal("drop_task"), ...taskTarget, ownerExited: z.boolean().optional(),
    attempt: positive.optional(), blocker: note.optional() }),
  z.strictObject({
    kind: z.literal("set_integration_status"), ...taskTarget,
    integrationStatus: SwarmIntegrationStatusSchema.exclude(["none"]),
  }),
  z.strictObject({ kind: z.literal("transition_run"), status: SwarmRunStatusSchema }),
]);
export type SwarmResolution = z.infer<typeof SwarmResolutionSchema>;
const resolveInput = z.strictObject({ ...writeFields, resolution: SwarmResolutionSchema });

function applyContract(task: SwarmTask, contract: SwarmContract, nowMs: number): SwarmTask {
  const { contractKey, version, breaking } = contract;
  const matches = task.contractRefs.filter(ref => ref.contractKey === contractKey && (ref.version ?? 0) <= version);
  if (!matches.length) return task;
  const review = task.needsContractReview || (breaking && matches.some(ref => ref.version !== null && ref.version < version));
  const refs = task.contractRefs.map(ref => {
    if (!matches.includes(ref) || ref.version === version || (review && ref.version !== null)) return ref;
    return { contractKey, version };
  });
  const waitingOn = task.waitingOn.filter(item => item !== contractKey && item !== contractKey + "@" + version);
  if (review === task.needsContractReview && waitingOn.length === task.waitingOn.length
    && refs.every((ref, index) => ref === task.contractRefs[index])) return task;
  const resumed = task.status === "blocked" && task.waitingOn.length > 0 && !waitingOn.length && !task.blocker && !review;
  return {
    ...task, contractRefs: refs, needsContractReview: review, waitingOn, status: resumed ? "in_progress" : task.status,
    version: task.version + 1, updatedAtMs: nowMs,
  };
}

function acceptContract(
  board: SwarmBoard, actor: SwarmActor, contractKey: string, version: number, revision: number, nowMs: number,
): Change | SwarmBoardError {
  const history = board.contracts.filter(item => item.contractKey === contractKey);
  const proposal = history.find(item => item.version === version);
  if (!history.length) return failure("CONTRACT_NOT_FOUND");
  // All versions and consumers must belong to this lead's subtree. A new proposal
  // carrying a local taskId cannot confer authority over an existing root contract.
  if (actor.agentId !== board.rootCommanderId) {
    const outside = history.some(item => {
      const source = board.tasks.find(task => task.taskId === item.taskId);
      return !source || !mayManage(board, actor, source);
    });
    if (outside || board.tasks.some(task => task.contractRefs.some(ref => ref.contractKey === contractKey)
      && !mayManage(board, actor, task))) return failure("UNAUTHORIZED");
  }
  if (!proposal) {
    const latest = history.at(-1)!;
    return swarmVersionConflict("contractVersion", latest.version, latest.status);
  }
  if (proposal.status !== "proposed") return failure("INVALID_TRANSITION", "只能接受 proposed 状态的提案，请先 read 核对契约版本。");
  const contracts = board.contracts.map((item): SwarmContract => {
    if (item.contractKey !== contractKey || item.version > version || item.status === "superseded") return item;
    if (item.version === version) {
      return { ...item, status: "accepted", acceptedByAgentId: actor.agentId, revision, updatedAtMs: nowMs };
    }
    return { ...item, status: "superseded", revision, updatedAtMs: nowMs };
  });
  const tasks = board.tasks.map(task => applyContract(task, proposal, nowMs));
  return { ok: true, patch: { contracts, tasks }, result: { contractKey, contractVersion: version } };
}

const nextIntegration: Partial<Record<SwarmIntegrationStatus, SwarmIntegrationStatus>> = {
  none: "pending_review", pending_review: "accepted", accepted: "merged",
};
export function resolveSwarmItem(board: SwarmBoard, input: z.input<typeof resolveInput>): SwarmBoardWriteResult {
  const result = write(board, "resolve", resolveInput, input, ({ actor, resolution, nowMs }, revision) => {
    if (resolution.kind === "transition_run") {
      if (actor.agentId !== board.rootCommanderId) return failure("UNAUTHORIZED");
      if (!checkSwarmBriefPlan(board.brief, board).ok) return failure("BRIEF_CONFIRMATION_REQUIRED");
      const allowed = board.status === "active" ? resolution.status === "draining"
        : resolution.status === "active" || (resolution.status === "completed" && !board.tasks.some(live));
      return allowed ? { ok: true, patch: { status: resolution.status } } : failure("INVALID_TRANSITION");
    }
    if (board.status === "draining" && resolution.kind !== "set_integration_status" && resolution.kind !== "drop_task") {
      return failure("RUN_DRAINING");
    }
    if (resolution.kind === "accept_contract") {
      return acceptContract(board, actor, resolution.contractKey, resolution.version, revision, nowMs);
    }
    const task = board.tasks.find(item => item.taskId === resolution.taskId);
    if (!task) return failure("TASK_NOT_FOUND");
    if (!mayManage(board, actor, task)) return failure("UNAUTHORIZED");
    if (task.claimMode && resolution.kind === "reassign_task" && !resolution.ownerExited) {
      return failure("INVALID_TRANSITION");
    }
    if (resolution.expectedVersion !== task.version) return swarmTaskConflict(task);
    const next = { ...task, version: task.version + 1, updatedAtMs: nowMs };
    if (resolution.kind === "drop_task") {
      if (actor.agentId !== board.rootCommanderId && task.parentTaskId !== actor.leadTaskId) return failure("UNAUTHORIZED");
      if (resolution.attempt !== undefined && resolution.attempt !== task.attempt) return swarmTaskConflict(task);
      if (task.status !== "pending" && (!live(task) || !resolution.ownerExited)) {
        return failure("INVALID_TRANSITION", "drop_task 仅适用于 pending 或负责人已退出的活跃任务，请先核对负责人状态。");
      }
      if (hasUnsettledHelpers(board, task)) return failure("ACTIVE_HELPERS");
      const { awaitingRedispatch, ...current } = next;
      const dropped: SwarmTask = {
        ...current, status: "failed", dropped: true, waitingOn: [], needsContractReview: false,
        blocker: resolution.blocker ?? "任务已由指挥结算。",
      };
      const change = task.claimMode
        ? revokeSwarmTaskClaims(board, { ...dropped, cancelRequested: true }, "DROPPED")
        : replaceTask(board, dropped);
      return { ...change, result: { ...change.result, dropped: true } };
    }
    if (resolution.kind === "reassign_task") {
      if (task.status === "done" || task.dropped || task.awaitingRedispatch || (task.ownerAgentId !== null && !resolution.ownerExited)) {
        return failure("INVALID_TRANSITION", "请核对任务是否已结束或已在等待重派，有负责人时需先确认其已退出。");
      }
      if (task.claimMode && hasUnsettledHelpers(board, task)) return failure("ACTIVE_HELPERS");
      const { claimedAtMs, awaitingRedispatch, dropped, settledClaimIds, settlementSummary, ...current } = next;
      const reassigned: SwarmTask = {
        ...current, status: "pending", ownerAgentId: null, attempt: task.attempt + 1,
        previousOwnerAgentIds: [...task.previousOwnerAgentIds, task.ownerAgentId], progressNote: null,
        lastProgressAtMs: null, waitingOn: [], blocker: null, evidence: null,
      };
      if (!task.claimMode) return replaceTask(board, reassigned);
      reassigned.cancelRequested = false;
      // Submitted slots also refer to the previous attempt. Their history stays in participations.
      if (task.slots) reassigned.slots = task.slots.map(slot => ({ ...slot, claimId: null, slotAttempt: 1, retries: 0 }));
      return revokeSwarmTaskClaims(board, reassigned, "REASSIGNED");
    }
    if (resolution.kind === "set_integration_status") {
      if (task.status !== "done" || task.needsContractReview
        || resolution.integrationStatus !== nextIntegration[task.integrationStatus]) {
        return failure("INVALID_TRANSITION", "完成任务和契约复核后，按 pending_review、accepted、merged 的顺序更新 integrationStatus。");
      }
      return replaceTask(board, { ...next, integrationStatus: resolution.integrationStatus });
    }
    const blockedSeat = board.claims?.some(c => c.taskId === task.taskId && c.status === "blocked");
    if (task.status !== "blocked" && !task.needsContractReview && !blockedSeat) {
      return failure("INVALID_TRANSITION", "仅对 blocked 或等待契约复核的任务使用 unblock_task。");
    }
    const refs = task.contractRefs.map(ref => {
      const accepted = acceptedContract(board, ref.contractKey);
      return accepted && accepted.version >= (ref.version ?? 0) ? { ...ref, version: accepted.version } : ref;
    });
    if (!refs.every(ref => acceptedContract(board, ref.contractKey)?.version === ref.version)) {
      return failure("UNMET_DEPENDENCY");
    }
    if (task.claimMode && live(task)) {
      const claims = (board.claims ?? []).map((claim): SwarmClaim => {
        if (claim.taskId !== task.taskId || !isActiveSwarmClaim(claim) ||
            (claim.status !== "blocked" && !claim.waitingOn?.length)) return claim;
        return {
          ...claim, version: claim.version + 1, status: "in_progress", waitingOn: [], blocker: null, lastProgressAtMs: nowMs,
        };
      });
      const resumed = aggregateSwarmPoolTask({ ...next, needsContractReview: false, contractRefs: refs }, claims);
      const change = replaceTask(board, resumed);
      change.patch.claims = claims;
      change.patch.poolProtocol = board.poolProtocol;
      return change;
    }
    return replaceTask(board, {
      ...next, status: task.status === "blocked" ? "in_progress" : task.status,
      needsContractReview: false, contractRefs: refs, waitingOn: [], blocker: null,
    });
  });
  if (result.ok && input.resolution.kind === "reassign_task" && result.receipt.revokedClaimIds) {
    return { ...result, revokedClaimIds: result.receipt.revokedClaimIds };
  }
  return result;
}

export function settleSwarmItem(
  board: SwarmBoard, input: z.input<typeof resolveInput>, reservations: SwarmReservationLedger,
  confirmedExit?: (ticket: SwarmReservation) => boolean,
): SwarmSettlementResult {
  const result = resolveSwarmItem(board, input);
  if (!result.ok) return result;
  if (input.resolution.kind === "drop_task") {
    // A member can already be running before claim assigns task.ownerAgentId.
    const { taskId, attempt } = result.receipt;
    if (!result.replayed && reservations.some(ticket =>
      ticket.rootCommanderId === board.rootCommanderId && ticket.runId === board.runId &&
      ticket.generation === board.generation && ticket.taskId === taskId && (ticket.taskAttempt ?? 1) === attempt &&
      (ticket.status === "bound" || (ticket.status === "reserved" && ticket.consumedAtMs != null)) &&
      !confirmedExit?.(ticket))) return failure("INVALID_TRANSITION");
    return settleAttempt(result, reservations, "completed");
  }
  if (input.resolution.kind === "reassign_task") return settleAttempt(result, reservations, "reassigned");
  return { ...result, reservations };
}

const readInput = z.strictObject({
  actor: SwarmActorSchema, taskId: id.optional(), sinceRevision: nonnegative.optional(), beforeRevision: positive.optional(),
  limit: positive.max(MAX_SWARM_MESSAGES).default(DEFAULT_SWARM_INCREMENTAL_LIMIT),
  includeCompleted: z.boolean().default(false),
}).refine(data => data.sinceRevision === undefined || data.beforeRevision === undefined);

function readContract({ title, ...contract }: SwarmContract) {
  return { ...contract, ...(!contract.body.startsWith(title) && { title }) };
}

type ReadContractRef = Pick<SwarmContract, "contractKey" | "version">;
type ReadPage = Pick<SwarmBoard, "messages" | "contracts">;

function readMessage({ operationId, fingerprint, recipientBindings, summary, body, ...message }: SwarmMessage,
  contracts: readonly ReadContractRef[], inline: readonly ReadContractRef[]) {
  const matches = (contract: ReadContractRef) =>
    contract.contractKey === message.contractKey && contract.version === message.contractVersion;
  const linked = message.kind === "contract" && contracts.some(matches);
  const inHandoff = message.kind === "contract" && inline.some(matches);
  // Retain the message ID for receipts. An accepted proposal can have moved
  // to a different page, in which case this page still needs its own text.
  return { ...message, ...(!linked && !inHandoff && { body }), ...(!linked && !body.startsWith(summary) && { summary }) };
}

export function compactSwarmReadPage({ messages, contracts }: ReadPage, inline: readonly ReadContractRef[] = []) {
  return { messages: messages.map(message => readMessage(message, contracts, inline)), contracts: contracts.map(readContract) };
}

// The runtime verifies live recipients and can also supply a dependency
// handoff. Use its final projection to measure each candidate page.
interface SwarmReadProjection {
  messages: SwarmMessage[];
  projectPage(page: ReadPage & Pick<SwarmBoard, "tasks">): ReturnType<typeof compactSwarmReadPage>;
}

export function readSwarmBoardView(board: SwarmBoard, input: z.input<typeof readInput>, boundTask?: SwarmTask,
  projection?: SwarmReadProjection) {
  const parsed = readInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const { actor, taskId, sinceRevision, beforeRevision, limit, includeCompleted } = parsed.data;
  if (!authorized(board, actor)) return failure("UNAUTHORIZED");
  // Only the server can supply the verified assignment. A dependency grants
  // a scoped read, never ownership, management or a ready-task grant.
  const dependency = taskId && boundTask?.dependsOn.includes(taskId);
  const owned = new Set<string>();
  const tasks: SwarmTask[] = [];
  const readyTaskIds: string[] = [];
  for (const task of board.tasks) {
    if (task.ownerAgentId === actor.agentId || board.claims?.some(c => c.taskId === task.taskId && c.agentId === actor.agentId)) {
      owned.add(task.taskId);
    }
    if (taskId && task.taskId !== taskId) continue;
    const managed = mayManage(board, actor, task);
    const matches = task.slots ? task.slots.some(slot => !slot.claimId && slot.roleId === actor.roleId) : task.roleId === actor.roleId;
    const candidate = actor.agentId !== task.returnedBy && (managed || matches) && ready(board, task)
      && (!task.claimMode || (!owned.has(task.taskId) && !currentSwarmSubmissions(task).some(p => p.agentId === actor.agentId)));
    if (candidate) readyTaskIds.push(task.taskId);
    if ((managed || owned.has(task.taskId) || candidate || dependency)
      && (taskId || includeCompleted || (task.status !== "done" && task.status !== "failed"))) tasks.push(task);
  }
  const scoped = !!taskId && actor.agentId !== board.rootCommanderId;
  const counted = scoped ? tasks : board.tasks;
  const counts = { total: counted.length, pending: 0, claimed: 0, in_progress: 0, blocked: 0, done: 0, failed: 0 };
  for (const task of counted) counts[task.status]++;
  const hidden = scoped && !tasks.length;
  const revision = hidden ? 0 : board.revision;
  const oldestAvailableRevision = hidden ? 0 : board.oldestAvailableRevision;
  const needsResync = !hidden && (sinceRevision !== undefined
    ? sinceRevision < oldestAvailableRevision || sinceRevision > revision
    : beforeRevision !== undefined && beforeRevision <= oldestAvailableRevision);
  const directedToActor = (message: SwarmMessage) => {
    if (!message.toAgentIds.length) {
      return !directed(message) || message.toRoleIds.includes(actor.roleId) || message.toTaskIds.some(id => owned.has(id));
    }
    if (!message.toAgentIds.includes(actor.agentId)) return false;
    const binding = message.recipientBindings?.find(row => row.agentId === actor.agentId);
    if (!binding) return true;
    if (!binding.claimId) return board.tasks.some(task => task.taskId === binding.taskId && task.attempt === binding.attempt);
    return board.claims?.some(claim => claim.agentId === actor.agentId && claim.claimId === binding.claimId &&
      claim.taskId === binding.taskId && claim.taskAttempt === binding.attempt && claim.slotAttempt === binding.slotAttempt &&
      claim.workerEpoch === binding.workerEpoch);
  };
  const target = taskId && tasks[0];
  const visibleMessages = (projection?.messages ?? board.messages.filter(directedToActor)).filter(message =>
    (!taskId || (target && (message.taskId === taskId || message.toTaskIds.includes(taskId) || message.toTaskId === taskId))));
  const visibleContracts = board.contracts.filter(contract => !taskId ||
    (target && (contract.taskId === taskId || target.contractRefs.some(ref => ref.contractKey === contract.contractKey))));
  const since = sinceRevision ?? 0;
  // A ruling updates an existing row. Page by its latest change while keeping the original post ID and revision.
  const changedAt = (item: SwarmMessage | SwarmContract) => "ruling" in item && item.ruling
    ? item.ruling.revision : item.revision;
  const inWindow = (item: SwarmMessage | SwarmContract) => beforeRevision === undefined
    ? changedAt(item) > since : changedAt(item) < beforeRevision;
  const messages = visibleMessages.filter(message => message.revision > oldestAvailableRevision && inWindow(message))
    .sort((a, b) => changedAt(a) - changedAt(b));
  const contracts = visibleContracts.filter(inWindow).sort((a, b) => a.revision - b.revision);
  // A proposal and the corresponding contract share a single revision.
  const revisions = [...new Set([...messages, ...contracts].map(changedAt))].sort((a, b) => a - b);
  const forward = sinceRevision !== undefined;
  const window = forward ? revisions.slice(0, limit) : revisions.slice(-limit);
  const pageRows = (page: number[]) => {
    const included = new Set(page);
    const inPage = (item: SwarmMessage | SwarmContract) => included.has(changedAt(item));
    return { messages: messages.filter(inPage), contracts: contracts.filter(inPage) };
  };
  let page = window;
  if (input.limit === undefined && window.length > 1) {
    // Measure the two serialized arrays together, including escaped text,
    // independent summaries and retained contracts. Never split a revision
    // or return an empty page when the first revision alone exceeds budget.
    const fits = (rows: number[]) => {
      const candidate = pageRows(rows);
      const { messages, contracts } = projection
        ? projection.projectPage({ ...candidate, tasks }) : compactSwarmReadPage(candidate);
      return swarmUtf8ByteLength(JSON.stringify({ messages, contracts })) <= 16 * 1024;
    };
    if (!fits(window)) {
      let low = 1;
      let high = window.length - 1;
      const take = (count: number) => forward ? window.slice(0, count) : window.slice(-count);
      while (low < high) {
        const count = Math.ceil((low + high) / 2);
        if (fits(take(count))) low = count;
        else high = count - 1;
      }
      page = take(low);
    }
  }
  const firstReturnedRevision = page[0] ?? null;
  const omittedOlderMessages = firstReturnedRevision === null ? 0
    : visibleMessages.filter(message => changedAt(message) < firstReturnedRevision).length;
  const omittedOlderContracts = firstReturnedRevision === null ? 0
    : visibleContracts.filter(contract => contract.revision < firstReturnedRevision).length;
  const last = page.at(-1);
  const nextRevision = beforeRevision === undefined && last === revisions.at(-1) ? revision : last ?? 0;
  const returned = pageRows(page);
  return {
    ok: true as const, status: board.status, revision, oldestAvailableRevision,
    needsResync, nextRevision, counts, tasks, readyTaskIds, contracts: returned.contracts,
    totalMessages: visibleMessages.length, omittedOlderMessages,
    ...(omittedOlderContracts > 0 && { omittedOlderContracts }),
    hasOlderMessages: omittedOlderMessages > 0 || omittedOlderContracts > 0, firstReturnedRevision,
    ...(!hidden && board.brief && { brief: board.brief }),
    ...(board.fileClaims || taskId ? {
      fileClaims: (board.fileClaims ?? []).filter(claim => tasks.some(task => task.taskId === claim.taskId)),
    } : {}),
    messages: returned.messages.map(({ operationId, fingerprint, ...message }) => message),
  };
}
export type SwarmBoardView = Extract<ReturnType<typeof readSwarmBoardView>, { ok: true }>;
