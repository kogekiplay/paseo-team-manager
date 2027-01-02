import { z } from "zod";
import {
  MAX_SWARM_SNAPSHOT_BYTES, SwarmBoardSnapshotSchema, SwarmIntegrationStatusSchema, SwarmRunStatusSchema,
  SwarmTaskStatusSchema, type SwarmBoard, type SwarmClaim, type SwarmParticipation, type SwarmTask,
} from "./swarm-board.ts";
import { SwarmReservationSchema, type SwarmReservationLedger } from "./swarm-capacity.ts";
import { SwarmClaimPathSchema, type SwarmFileClaim } from "./swarm-claims.ts";
import { isSafeSwarmPublicId, isSafeSwarmPublicText, sanitizeSwarmPublicSummary, sanitizeSwarmText } from "./swarm-plan.ts";
import { SwarmWarningKindSchema, SwarmWarningSeveritySchema } from "./swarm-watchdog.ts";
import type { SwarmWorkerPool } from "./swarm-worker-pool.ts";

export const MAX_SWARM_EVENTS = 512;
export const MAX_SWARM_EVENT_BYTES = 192 * 1024;
export const MAX_SWARM_EVENT_SUMMARY_CHARS = 240;
export const DEFAULT_SWARM_EVENT_PAGE = 40;
export const MAX_SWARM_EVENT_PAGE = 100;

export const SWARM_EVENT_KINDS = [
  "brief", "task_created", "reserved", "bound", "claimed", "status_changed", "blocked", "reassigned",
  "review_rejected", "verified", "merged", "file_claimed", "file_released", "file_conflict", "contract_updated",
  "message_posted", "watchdog_flagged", "binding_reverted", "run_status_changed", "task_updated", "reservation_released",
  "peer_wake", "worker_changed", "participant_changed", "pool_changed", "finding_ruled",
] as const;
export const SwarmEventKindSchema = z.enum(SWARM_EVENT_KINDS);
export type SwarmEventKind = z.infer<typeof SwarmEventKindSchema>;
const positive = z.int().positive();
const count = z.int().nonnegative();
export const SwarmEventIdSchema = SwarmBoardSnapshotSchema.shape.runId.refine(isSafeSwarmPublicId);
const id = SwarmEventIdSchema;
const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

export const SwarmWakeReasonSchema = z.enum(["mention", "contract", "dependency", "completion", "blocker", "stall"]);
export type SwarmWakeReason = z.infer<typeof SwarmWakeReasonSchema>;
export const SwarmDeliveryStatusSchema = z.enum(["queued", "deferred", "failed", "suppressed"]);
export type SwarmDeliveryStatus = z.infer<typeof SwarmDeliveryStatusSchema>;
const wakeFields = {
  targetAgentId: id.optional(), targetRoleId: id.optional(),
  wakeReason: SwarmWakeReasonSchema.optional(), deliveryStatus: SwarmDeliveryStatusSchema.optional(),
  fromSeq: count.optional(), throughSeq: count.optional(), count: count.optional(),
};
const wakeKeys = new Set([
  "seq", "revision", "atMs", "kind", "actorAgentId", "actorRoleId", "taskId", "attempt", "summary", ...Object.keys(wakeFields),
]);

export const SwarmEventSchema = z.strictObject({
  ...wakeFields,
  seq: positive, revision: count, atMs: count, kind: SwarmEventKindSchema,
  actorAgentId: id.optional(), actorRoleId: id.optional(), taskId: id.optional(), attempt: positive.optional(),
  taskVersion: positive.optional(), ownerAgentId: id.optional(), previousOwnerAgentId: id.optional(),
  claimId: id.optional(), workerId: id.optional(), slotId: id.optional(),
  fromStatus: SwarmTaskStatusSchema.optional(), toStatus: SwarmTaskStatusSchema.optional(),
  integrationStatus: SwarmIntegrationStatusSchema.optional(), runStatus: SwarmRunStatusSchema.optional(),
  contractKey: id.optional(), contractVersion: positive.optional(), messageId: id.optional(), toTaskId: id.optional(),
  path: SwarmClaimPathSchema.optional(), conflictTaskId: id.optional(), warningKind: SwarmWarningKindSchema.optional(),
  severity: SwarmWarningSeveritySchema.optional(),
  summary: z.string().min(1).max(MAX_SWARM_EVENT_SUMMARY_CHARS).refine(isSafeSwarmPublicText).optional(),
}).superRefine((event, ctx) => {
  if (event.kind === "peer_wake") {
    if (Object.keys(event).some(key => !wakeKeys.has(key)) ||
        (event.fromSeq !== undefined && event.throughSeq !== undefined && event.throughSeq < event.fromSeq) ||
        (event.summary && sanitizeSwarmPublicSummary(event.summary) !== event.summary)) {
      ctx.addIssue({ code: "custom", message: "Invalid peer wake context" });
    }
    return;
  }
  if (event.kind !== "message_posted" && Object.hasOwn(event, "toTaskId")) {
    ctx.addIssue({ code: "custom", message: "Unexpected message target" });
  }
  if (Object.keys(wakeFields).some(key => Object.hasOwn(event, key))) {
    ctx.addIssue({ code: "custom", message: "Unexpected delivery fields" });
  }
  function valid() {
    switch (event.kind) {
      case "brief":
      case "pool_changed":
      case "binding_reverted": return true;
      case "worker_changed": return event.workerId;
      case "participant_changed": return event.taskId && event.claimId && event.ownerAgentId;
      case "run_status_changed": return event.runStatus;
      case "claimed": return event.taskId && event.attempt && event.ownerAgentId;
      case "bound": return event.taskId && event.ownerAgentId;
      case "status_changed": return event.taskId && event.toStatus;
      case "blocked": return event.taskId && event.toStatus === "blocked";
      case "review_rejected": return event.taskId && event.attempt && event.previousOwnerAgentId;
      case "verified": return event.taskId && event.integrationStatus === "accepted";
      case "merged": return event.taskId && event.integrationStatus === "merged";
      case "file_claimed":
      case "file_released": return event.taskId && event.path;
      case "file_conflict": return event.path && (event.summary || event.conflictTaskId);
      case "watchdog_flagged": return event.warningKind && event.severity;
      case "contract_updated": return event.contractKey && event.contractVersion;
      case "message_posted": return event.messageId;
      case "finding_ruled": return event.messageId && (event.summary === "ACCEPTED" || event.summary === "REJECTED");
      default: return event.taskId;
    }
  }
  if (!valid()) ctx.addIssue({ code: "custom", message: "Missing event context" });
});
export type SwarmEvent = z.infer<typeof SwarmEventSchema>;
export type SwarmEventDraft = Omit<SwarmEvent, "seq" | "revision" | "atMs">;
export const SwarmJournalSchema = z.strictObject({
  seq: count, evictedThroughSeq: count, events: z.array(SwarmEventSchema).max(MAX_SWARM_EVENTS),
  watchdogSignature: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).refine(journal => journal.events.length === journal.seq - journal.evictedThroughSeq
  && journal.events.every((event, index) => event.seq === journal.evictedThroughSeq + index + 1)
  && bytes(journal) <= MAX_SWARM_EVENT_BYTES);
export type SwarmJournal = z.infer<typeof SwarmJournalSchema>;
export interface SwarmCommitContext {
  actorAgentId?: string;
  actorRoleId?: string;
  action?: string;
  operationId?: string;
  atMs: number;
  explicitEvents?: readonly SwarmEventDraft[];
}
interface WorkerEventJob {
  workerId: string;
  phase: string;
  createNonce?: string | null;
  openedWithSwarmTools?: boolean;
  errorCode?: string | null;
}
export interface SwarmEventRoot {
  board: SwarmBoard;
  reservations: SwarmReservationLedger;
  workerPool?: SwarmWorkerPool;
  workerDispatchJobs?: readonly WorkerEventJob[];
  journal?: SwarmJournal;
}

export function readSwarmJournal(root: Pick<SwarmEventRoot, "journal"> | null): SwarmJournal {
  return root?.journal ?? { seq: 0, evictedThroughSeq: 0, events: [] };
}

export const TASK_CANCELLED = "TASK_CANCELLED";

export function isSwarmCancellation(event: SwarmEventDraft | undefined) {
  return event?.kind === "task_updated" && event.summary === TASK_CANCELLED;
}

function taskEvent(previous: SwarmTask | undefined, task: SwarmTask): SwarmEventDraft | undefined {
  const fields = {
    taskId: task.taskId, attempt: task.attempt, taskVersion: task.version,
    ...(task.ownerAgentId && { ownerAgentId: task.ownerAgentId }),
  };
  if (!previous) return { ...fields, kind: "task_created", toStatus: task.status };
  if (previous.attempt !== task.attempt) {
    return {
      ...fields, kind: task.awaitingRedispatch ? "review_rejected" : "reassigned",
      fromStatus: previous.status, toStatus: task.status,
      ...(previous.ownerAgentId && { previousOwnerAgentId: previous.ownerAgentId }),
    };
  }
  if (!previous.cancelRequested && task.cancelRequested && !task.dropped) {
    return { ...fields, kind: "task_updated", summary: TASK_CANCELLED };
  }
  if (task.status !== previous.status) {
    // Collaborative parents have no single owner. Each seat has its own event.
    const kind = task.status === "claimed" && task.ownerAgentId ? "claimed"
      : task.status === "blocked" ? "blocked" : "status_changed";
    return { ...fields, kind, fromStatus: previous.status, toStatus: task.status,
      ...(task.dropped && { summary: "drop_task" }) };
  }
  if (task.integrationStatus !== previous.integrationStatus
    && (task.integrationStatus === "merged" || task.integrationStatus === "accepted")) {
    return { ...fields, kind: task.integrationStatus === "merged" ? "merged" : "verified", integrationStatus: task.integrationStatus };
  }
  if (previous.version !== task.version || previous.lateProposals.length !== task.lateProposals.length) {
    return { ...fields, kind: "task_updated" };
  }
}

const claimKey = ({ workspaceId, taskId, attempt, path, claimId }: SwarmFileClaim) =>
  JSON.stringify([workspaceId, taskId, attempt, path, claimId]);

function participantEvent(taskId: string, claim: SwarmClaim | SwarmParticipation): SwarmEventDraft {
  const { claimId, taskAttempt, slotId, workerId, agentId, status } = claim;
  return {
    kind: "participant_changed", taskId, attempt: taskAttempt, claimId, workerId, slotId,
    ownerAgentId: agentId, summary: status,
  };
}

function participantEvents(before: SwarmBoard | undefined, board: SwarmBoard): SwarmEventDraft[] {
  const drafts: SwarmEventDraft[] = [];
  const prior = new Map(before?.claims?.map(claim => [claim.claimId, claim]));
  for (const claim of board.claims ?? []) {
    const old = prior.get(claim.claimId);
    prior.delete(claim.claimId);
    if (old?.version !== claim.version || old.status !== claim.status) drafts.push(participantEvent(claim.taskId, claim));
  }
  // Settlement can archive several seats and hand off to a new claim in a single commit.
  const closed: SwarmEventDraft[] = [];
  for (const task of board.tasks) {
    for (const entry of task.participations ?? []) {
      if (prior.delete(entry.claimId)) closed.push(participantEvent(task.taskId, entry));
    }
  }
  return [...closed, ...drafts];
}

// Staging persists the reserved ID before the first host call. The journal and
// dashboard must agree on when that ID can identify a host agent.
export function visibleSwarmWorkerAgentId(agentId: string | null, job?: WorkerEventJob) {
  if (job && !job.createNonce && !job.openedWithSwarmTools &&
      ["staged", "provisioning", "awaiting_authorization", "failed"].includes(job.phase)) return null;
  return agentId;
}

function poolEvents(before: SwarmEventRoot | undefined, current: SwarmEventRoot): SwarmEventDraft[] {
  const pool = current.workerPool;
  if (!pool) return [];
  const drafts: SwarmEventDraft[] = [];
  const targets = before?.workerPool?.desiredByRole;
  if (!targets || Object.keys(targets).length !== Object.keys(pool.desiredByRole).length ||
      Object.entries(pool.desiredByRole).some(([role, count]) => targets[role] !== count)) {
    drafts.push({ kind: "pool_changed" });
  }
  const prior = new Map(before?.workerPool?.workers.map(worker => [worker.workerId, worker]));
  const priorJobs = new Map(before?.workerDispatchJobs?.map(job => [job.workerId, job]));
  const jobs = new Map(current.workerDispatchJobs?.map(job => [job.workerId, job]));
  for (const worker of pool.workers) {
    const { workerId, state, assignment } = worker;
    const job = jobs.get(workerId);
    const agentId = visibleSwarmWorkerAgentId(worker.agentId, job);
    const old = prior.get(workerId);
    prior.delete(workerId);
    const awaiting = job?.phase === "awaiting_authorization" && priorJobs.get(workerId)?.phase !== job.phase;
    if (!awaiting && old?.state === state && visibleSwarmWorkerAgentId(old.agentId, priorJobs.get(workerId)) === agentId &&
        old.assignment?.taskId === assignment?.taskId && old.assignment?.attempt === assignment?.attempt) continue;
    // Capacity notifications refresh the live worker projection even at the same
    // journal cursor. Keep exceptional transitions, including recovery from unknown.
    if (!awaiting && ((!old && state === "provisioning") ||
        (old?.state === "provisioning" && state === "opening") ||
        (old?.state === "opening" && state === "idle") ||
        (old?.state === "assigned" && state === "working") ||
        (state === "assigned" && current.board.claims?.some(claim => claim.workerId === workerId &&
          claim.taskId === assignment?.taskId && claim.taskAttempt === assignment.attempt)))) continue;
    drafts.push({
      kind: "worker_changed", workerId, summary: state,
      ...(agentId && { ownerAgentId: agentId }), ...assignment,
    });
  }
  for (const workerId of prior.keys()) drafts.push({ kind: "worker_changed", workerId, summary: "removed" });
  return drafts;
}

// Called once with the two snapshots inside the Root commit. No inferred historical
// events for old journals, no message bodies, operation IDs or binding nonces.
export function deriveSwarmEvents(
  previous: SwarmEventRoot | null, candidate: SwarmEventRoot, context: SwarmCommitContext,
): SwarmEventDraft[] {
  const { board, reservations } = candidate;
  const sameRun = previous && previous.board.serverId === board.serverId && previous.board.rootCommanderId === board.rootCommanderId
    && previous.board.runId === board.runId && previous.board.generation === board.generation;
  const before = sameRun ? previous.board : undefined;
  const actor = {
    ...(context.actorAgentId && { actorAgentId: context.actorAgentId }),
    ...(context.actorRoleId && { actorRoleId: context.actorRoleId }),
  };
  const explicit = context.explicitEvents ?? [];
  if (explicit.some(event => event.kind === "binding_reverted")) return explicit.map(event => ({ ...actor, ...event }));
  const drafts: SwarmEventDraft[] = [];
  if (before?.brief?.version !== board.brief?.version) drafts.push({ kind: "brief" });
  const oldClaims = new Map(before?.fileClaims?.map(claim => [claimKey(claim), claim]));
  const newClaims = new Map(board.fileClaims?.map(claim => [claimKey(claim), claim]));
  const files: SwarmEventDraft[] = [];
  for (const [key, claim] of oldClaims) {
    if (!newClaims.has(key)) files.push({ kind: "file_released", taskId: claim.taskId,
      attempt: claim.attempt, path: claim.path, ownerAgentId: claim.ownerAgentId, ...(claim.claimId && { claimId: claim.claimId }) });
  }
  for (const [key, claim] of newClaims) {
    if (!oldClaims.has(key)) files.push({ kind: "file_claimed", taskId: claim.taskId,
      attempt: claim.attempt, path: claim.path, ownerAgentId: claim.ownerAgentId, ...(claim.claimId && { claimId: claim.claimId }) });
  }
  const fileTasks = new Set(files.map(event => event.taskId));
  const tasks = new Map(before?.tasks.map(task => [task.taskId, task]));
  for (const task of board.tasks) {
    const event = taskEvent(tasks.get(task.taskId), task);
    if (event && (event.kind !== "task_updated" || isSwarmCancellation(event) || !fileTasks.has(task.taskId))) drafts.push(event);
  }
  if (board.claims?.length || before?.claims?.length) drafts.push(...participantEvents(before, board));
  drafts.push(...poolEvents(sameRun ? previous : undefined, candidate));
  const tickets = new Map((sameRun ? previous.reservations : []).map(ticket => [ticket.dispatchId, ticket]));
  for (const ticket of reservations) {
    if (ticket.runId !== board.runId || ticket.generation !== board.generation || ticket.rootCommanderId !== board.rootCommanderId) continue;
    const old = tickets.get(ticket.dispatchId);
    tickets.delete(ticket.dispatchId);
    if (old?.status === ticket.status) continue;
    const fields = { taskId: ticket.taskId, attempt: ticket.taskAttempt ?? 1 };
    if (ticket.status === "reserved") drafts.push({ ...fields, kind: "reserved" });
    else if (ticket.status === "bound") drafts.push({ ...fields, kind: "bound", ownerAgentId: ticket.boundAgentId });
    else if (old) drafts.push({ ...fields, kind: "reservation_released" });
  }
  for (const ticket of tickets.values()) {
    if (ticket.runId === board.runId && ticket.generation === board.generation && ticket.rootCommanderId === board.rootCommanderId
      && (ticket.status === "reserved" || ticket.status === "bound")) {
      drafts.push({ kind: "reservation_released", taskId: ticket.taskId, attempt: ticket.taskAttempt ?? 1 });
    }
  }
  drafts.push(...files);
  for (const contract of board.contracts) {
    if (contract.revision > (before?.revision ?? 0)) drafts.push({
      kind: "contract_updated", contractKey: contract.contractKey, contractVersion: contract.version,
      ...(contract.taskId && { taskId: contract.taskId }),
    });
  }
  for (const message of board.messages) {
    if (message.revision > (before?.revision ?? 0)) drafts.push({
      kind: "message_posted", messageId: message.messageId, ...(message.toTaskId && { toTaskId: message.toTaskId }),
      ...(message.taskId && { taskId: message.taskId }),
    });
    if (message.ruling && message.ruling.revision > (before?.revision ?? 0)) drafts.push({
      kind: "finding_ruled", messageId: message.messageId, summary: message.ruling.decision.toUpperCase(),
      ...(message.taskId && { taskId: message.taskId }),
    });
  }
  if (before && before.status !== board.status) drafts.push({ kind: "run_status_changed", runStatus: board.status });
  for (const event of explicit) {
    // Each delivery has an independent outcome, even at the same task revision.
    if (event.kind === "peer_wake") {
      drafts.push(event);
      continue;
    }
    // The scheduler also supplies a legacy claim draft. The seat event already
    // identifies the actual participant without assigning the parent to them.
    if (event.kind === "claimed" && board.tasks.some(task => task.taskId === event.taskId && task.claimMode === "collaborative")
        && drafts.some(draft => draft.kind === "participant_changed" && draft.taskId === event.taskId &&
          draft.ownerAgentId === event.ownerAgentId && draft.summary === "claimed")) continue;
    const index = drafts.findIndex(draft => draft.kind === event.kind && draft.taskId === event.taskId
      && draft.claimId === event.claimId && draft.workerId === event.workerId && draft.slotId === event.slotId
      && draft.path === event.path && draft.contractKey === event.contractKey && draft.contractVersion === event.contractVersion
      && draft.messageId === event.messageId && draft.warningKind === event.warningKind && draft.ownerAgentId === event.ownerAgentId);
    if (index === -1) drafts.push({ ...event });
    else drafts[index] = { ...drafts[index], ...event };
  }
  // Legacy clients need claimed. A single exclusive grant can carry its own
  // seat, except that the activity view pairs submitted + claimed on handoff.
  const grants = new Map<string, SwarmEventDraft>();
  const submitted = new Set<string>();
  for (const event of drafts) {
    if (event.kind === "claimed" && event.taskId) grants.set(event.taskId, event);
    if (event.kind === "participant_changed" && event.summary === "submitted" && event.workerId) {
      submitted.add(event.workerId);
    }
  }
  const merged = drafts.filter(event => {
    if (event.kind !== "participant_changed" || event.summary !== "claimed" || !event.taskId) return true;
    const grant = grants.get(event.taskId);
    if (!grant || grant.ownerAgentId !== event.ownerAgentId) return true;
    const { workerId, slotId, claimId } = event;
    Object.assign(grant, { workerId, slotId, claimId });
    return !!workerId && submitted.has(workerId);
  });
  return merged.map(event => ({ ...actor, ...event }));
}

export function appendSwarmEvents(
  journal: SwarmJournal, drafts: readonly SwarmEventDraft[],
  options: { revision: number; atMs: number; maxBytes?: number; watchdogSignature?: string | null },
): SwarmJournal {
  const { revision, atMs, watchdogSignature } = options;
  const budget = Math.min(MAX_SWARM_EVENT_BYTES, options.maxBytes ?? MAX_SWARM_EVENT_BYTES);
  let seq = journal.seq;
  const events = [...journal.events];
  for (const draft of drafts) {
    const event = { ...draft, seq: ++seq, revision, atMs };
    if (event.summary) {
      if (event.kind === "peer_wake") event.summary = sanitizeSwarmPublicSummary(event.summary, MAX_SWARM_EVENT_SUMMARY_CHARS);
      else event.summary = isSafeSwarmPublicText(event.summary)
        ? sanitizeSwarmText(event.summary, MAX_SWARM_EVENT_SUMMARY_CHARS) : "[REDACTED]";
    }
    events.push(SwarmEventSchema.parse(event));
  }
  const signature = watchdogSignature === undefined ? journal.watchdogSignature : watchdogSignature;
  const next: SwarmJournal = { seq, evictedThroughSeq: seq, events: [],
    ...(signature && { watchdogSignature: signature }) };
  // Count exact UTF-8 bytes including separators and the changing decimal watermark.
  const base = bytes(next) - String(seq).length;
  let size = 0;
  let start = events.length;
  while (start && events.length - start < MAX_SWARM_EVENTS) {
    const event = events[start - 1];
    const added = bytes(event) + Number(start !== events.length);
    if (base + size + added + String(event.seq - 1).length > budget) break;
    size += added;
    next.evictedThroughSeq = event.seq - 1;
    start--;
  }
  if (base + size + String(next.evictedThroughSeq).length > budget) throw new RangeError("SNAPSHOT_TOO_LARGE");
  next.events = events.slice(start);
  return SwarmJournalSchema.parse(next);
}

export const SwarmEventQuerySchema = z.strictObject({
  afterSeq: count.optional(), beforeSeq: positive.optional(), taskId: id.optional(), kind: SwarmEventKindSchema.optional(),
  limit: positive.max(MAX_SWARM_EVENT_PAGE).default(DEFAULT_SWARM_EVENT_PAGE),
}).refine(input => input.beforeSeq === undefined || input.afterSeq === undefined);
export type SwarmEventQuery = z.input<typeof SwarmEventQuerySchema>;

export interface SwarmEventWindow {
  serverId: string;
  rootCommanderId: string;
  runId: string;
  generation: number;
  evictedThroughSeq: number;
  events: readonly SwarmEvent[];
}

// A client may receive overlapping pages while a live update and a historical
// request are in flight. Only combine events for the same Root and run.
export function mergeSwarmEvents(
  previous: SwarmEventWindow | null, incoming: SwarmEventWindow,
): SwarmEventWindow {
  const sameRoot = previous && previous.serverId === incoming.serverId && previous.rootCommanderId === incoming.rootCommanderId;
  if (sameRoot && previous.generation > incoming.generation) return previous;
  const sameRun = sameRoot && previous.runId === incoming.runId && previous.generation === incoming.generation;
  const evictedThroughSeq = Math.max(incoming.evictedThroughSeq, sameRun ? previous.evictedThroughSeq : 0);
  const events = new Map<number, SwarmEvent>();
  for (const event of [...(sameRun ? previous.events : []), ...incoming.events]) {
    if (event.seq > evictedThroughSeq) events.set(event.seq, event);
  }
  return {
    ...incoming, evictedThroughSeq,
    events: [...events.values()].sort((left, right) => left.seq - right.seq).slice(-MAX_SWARM_EVENTS),
  };
}

export function paginateSwarmEvents(
  journal: SwarmJournal, query: SwarmEventQuery = {}, visible: (event: SwarmEvent) => boolean = () => true,
) {
  const { afterSeq, beforeSeq, taskId, kind, limit } = SwarmEventQuerySchema.parse(query);
  const { seq, evictedThroughSeq } = journal;
  const needsResync = afterSeq !== undefined && (afterSeq < evictedThroughSeq || afterSeq > seq);
  const matches = needsResync ? [] : journal.events.filter(event =>
    (afterSeq === undefined || event.seq > afterSeq) && (beforeSeq === undefined || event.seq < beforeSeq)
    && visible(event) && (!taskId || event.taskId === taskId) && (!kind || event.kind === kind));
  const forward = afterSeq !== undefined;
  const events = forward ? matches.slice(0, limit) : matches.slice(-limit);
  const hasMore = matches.length > limit;
  return {
    eventSeq: seq, evictedThroughSeq, events, needsResync, hasMore,
    nextAfterSeq: forward && events.length === limit ? events.at(-1)!.seq : seq,
    nextBeforeSeq: !forward && hasMore ? events[0].seq : null,
  };
}

const persistedRoot = z.strictObject({
  version: z.literal(1), serverId: SwarmBoardSnapshotSchema.shape.serverId,
  rootCommanderId: SwarmBoardSnapshotSchema.shape.rootCommanderId,
  configGeneration: z.string().min(1), runGeneration: positive, board: SwarmBoardSnapshotSchema,
  reservations: z.array(SwarmReservationSchema.strict()), updatedAtMs: count, journal: SwarmJournalSchema.optional(),
}).refine(root => root.serverId === root.board.serverId && root.rootCommanderId === root.board.rootCommanderId
  && root.runGeneration === root.board.generation && root.updatedAtMs >= root.board.updatedAtMs
  && !/[\ud800-\udfff]/u.test(root.serverId + ":" + root.rootCommanderId)
  && new Set(root.reservations.map(ticket => ticket.dispatchId)).size === root.reservations.length
  && root.reservations.every(ticket => ticket.rootCommanderId === root.rootCommanderId
    && (ticket.generation === root.runGeneration ? ticket.runId === root.board.runId
      : ticket.generation < root.runGeneration && ticket.status !== "reserved" && ticket.runId !== root.board.runId)));

// Offline only. A pending task dropped without an actual owner cannot be expressed
// as a v0.17 failed task. Never manufacture a former owner to make it parse.
export function downgradeSwarmRootV018ToV017(raw: unknown) {
  const parsed = persistedRoot.safeParse(raw);
  if (!parsed.success) return { ok: false as const, issues: ["INVALID_SNAPSHOT"] };
  const { board, journal, reservations, ...root } = parsed.data;
  const { brief, briefMode, returnedWorktrees, fileClaims, tasks, operationReceipts, ...base } = board;
  const issues: string[] = [];
  if (fileClaims?.length) issues.push("ACTIVE_FILE_CLAIMS");
  if (brief?.status === "pending" || (briefMode === "required" && !brief)) issues.push("PENDING_BRIEF");
  if (returnedWorktrees?.length) issues.push("UNRESOLVED_WORKTREES");
  if (tasks.some(task => task.returnedBy && !["done", "failed"].includes(task.status))) issues.push("PENDING_REWORK");
  if (tasks.some(task => task.dropped && !task.ownerAgentId)) issues.push("UNOWNED_DROPPED_TASK");
  if (tasks.some(task => task.claimScopes?.length && !["done", "failed"].includes(task.status)
    && board.status !== "completed")) issues.push("ACTIVE_CLAIM_SCOPES");
  if (issues.length) return { ok: false as const, issues };
  const snapshot = {
    ...root,
    board: {
      ...base,
      tasks: tasks.map(({ claimScopes, claimedAtMs, returnedBy, reviewedBy, feedback, reviewHistory,
        awaitingRedispatch, dropped, ...task }) => task),
      operationReceipts: operationReceipts.map(({ claimedPaths, alreadyHeldPaths, releasedPaths, returnedBy,
        reviewedBy, feedback, briefVersion, dropped, ...receipt }) => receipt),
    },
    reservations: reservations.map(({ returnedBy, ...ticket }) => ticket),
  };
  if (!persistedRoot.safeParse(snapshot).success) return { ok: false as const, issues: ["INVALID_SNAPSHOT"] };
  if (bytes(snapshot) > MAX_SWARM_SNAPSHOT_BYTES) return { ok: false as const, issues: ["SNAPSHOT_TOO_LARGE"] };
  return { ok: true as const, snapshot, issues };
}
