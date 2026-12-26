import { z } from "zod";
import {
  analyzeSwarmBatchConflicts, MAX_SWARM_PLAN_BATCH, normalizeSwarmWritePath, validateSwarmTaskDag, type ExpandedSwarmTask,
} from "./swarm-plan.ts";

export const SWARM_BOARD_VERSION = 1;
export const MAX_SWARM_TASKS = 512;
export const MAX_SWARM_MESSAGES = 256;
export const MAX_SWARM_MESSAGE_CHARS = 1500;
export const MAX_SWARM_CONTRACT_CHARS = 4096;
export const DEFAULT_SWARM_INCREMENTAL_LIMIT = 20;
export const MAX_SWARM_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const SWARM_SNAPSHOT_RETENTION_MS = 24 * 60 * 60 * 1000;
export const MAX_SWARM_OPERATION_RECEIPTS = 1024;
export const MAX_SWARM_POST_DIGESTS = 4096;
export const MAX_SWARM_PLAN_OPERATION_DIGESTS = 1024;

export const SwarmRunStatusSchema = z.enum(["active", "draining", "completed"]);
export const SwarmTaskStatusSchema = z.enum(["pending", "claimed", "in_progress", "blocked", "done", "failed"]);
export const SwarmIntegrationStatusSchema = z.enum(["none", "pending_review", "accepted", "merged"]);
export const SwarmMessageKindSchema = z.enum(["finding", "contract", "mention", "evidence"]);
export const SwarmContractStatusSchema = z.enum(["proposed", "accepted", "superseded"]);
export const SwarmBoardErrorCodeSchema = z.enum([
  "VERSION_CONFLICT", "OPERATION_ID_CONFLICT", "RUN_DRAINING", "TASK_NOT_FOUND", "TASK_LIMIT_EXCEEDED",
  "UNAUTHORIZED", "INVALID_TRANSITION", "UNMET_DEPENDENCY", "ROLE_MISMATCH", "SENSITIVE_CONTENT_REJECTED",
  "PLAN_IDEMPOTENCY_LIMIT_REACHED", "PAYLOAD_TOO_LARGE", "POST_DIGEST_LIMIT_EXCEEDED", "CONTRACT_NOT_FOUND", "SNAPSHOT_TOO_LARGE", "INVALID_SNAPSHOT",
]);
export type SwarmRunStatus = z.infer<typeof SwarmRunStatusSchema>;
export type SwarmTaskStatus = z.infer<typeof SwarmTaskStatusSchema>;
export type SwarmIntegrationStatus = z.infer<typeof SwarmIntegrationStatusSchema>;
export type SwarmMessageKind = z.infer<typeof SwarmMessageKindSchema>;
export type SwarmContractStatus = z.infer<typeof SwarmContractStatusSchema>;
export type SwarmBoardErrorCode = z.infer<typeof SwarmBoardErrorCodeSchema>;

export function detectSensitiveSwarmSecret(text: string): boolean {
  return /authorization["']?\s*[:=]|\bbearer\s+\S|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(text)
    || /\b(?:sk-|AIza|ghp_|gho_|xoxb-|AKIA)[\w-]+/.test(text)
    || /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@?#]*:[^\s/@?#]+@/i.test(text)
    || /(?:^|\s)["']?(?:--(?:proxy-)?user(?:=|["']?\s+)|-[uU](?:=|["']?\s+)?)(?:"[^"\r\n:]*:[^"\r\n]+"|'[^'\r\n:]*:[^'\r\n]+'|[^\s:'"]*:[^\s]+)/.test(text)
    || /(?:^|[^\w-])--(?:api[_-]?key|(?:(?:auth|access|refresh|api)[_-]?)?token|(?:client[_-]?)?secret|password)\s+(?!--)\S/i.test(text)
    || /(?:api[_-]?key|secret|password|\bpwd)["']?\s*[:=]/i.test(text)
    || /(?<!\b(?:design|color|style|theme|spacing|font|layout|css|ui|motion)[_-])token["']?\s*[:=]/i.test(text);
}

export function sanitizeSwarmText(text: string, maxChars: number): string {
  // Redact the entire field before truncation, including multiline or incomplete PEM blocks.
  const safe = detectSensitiveSwarmSecret(text) ? "[REDACTED]" : text;
  return safe.slice(0, Math.max(0, maxChars)).replace(/[\ud800-\udbff]$/, "");
}

const positive = z.int().positive();
const nonnegative = z.int().nonnegative();
const safeText = (max: number) => z.string().min(1).max(max)
  .refine(value => value.trim().length > 0)
  .refine(value => !detectSensitiveSwarmSecret(value), "SENSITIVE_CONTENT_REJECTED");
const id = safeText(256).refine(value => value.trim() === value && !/[\u0000-\u001f]/.test(value));
const note = safeText(MAX_SWARM_MESSAGE_CHARS);
const contractBody = safeText(MAX_SWARM_CONTRACT_CHARS);
const ids = z.array(id).max(MAX_SWARM_TASKS);
const writePath = safeText(1024).transform((path, ctx) => {
  try {
    return normalizeSwarmWritePath(path, false);
  } catch {
    ctx.addIssue({ code: "custom", message: "Invalid write path" });
    return z.NEVER;
  }
});
const scope = { serverId: id, rootCommanderId: id, runId: id, generation: nonnegative };

// Supplied by the host's current identity resolver on every call. A persisted owner ID
// identifies the assignment for reconciliation but cannot attest to a live binding.
export const SwarmActorSchema = z.strictObject({
  ...scope, agentId: id, roleId: id, bound: z.boolean(), leadTaskId: id.optional(),
});
export type SwarmActor = z.infer<typeof SwarmActorSchema>;

const contractRef = z.strictObject({ contractKey: id, version: positive.nullable() });
const inputRef = z.union([contractRef, id.transform(value => {
  const suffix = /@([0-9]+)$/.exec(value);
  return suffix ? { contractKey: value.slice(0, suffix.index), version: Number(suffix[1]) }
    : { contractKey: value, version: null };
}).pipe(contractRef)]);
const taskFields = {
  taskId: id, parentTaskId: id.nullable(), roleId: id, title: note, goal: contractBody,
  dependsOn: ids, writePaths: z.array(writePath).max(MAX_SWARM_TASKS), resources: ids,
  isolation: z.enum(["inherit", "worktree"]), workspaceId: id.nullable(), baseRef: id.nullable(), branchName: id.optional(),
  allowLeadSpawn: z.boolean(), contractRefs: z.array(contractRef).max(MAX_SWARM_TASKS),
};
const handoffNotes = z.array(note).max(MAX_SWARM_TASKS).optional();
export const SwarmTaskInputSchema = z.strictObject({
  ...taskFields, parentTaskId: taskFields.parentTaskId.default(null), dependsOn: ids.default([]),
  writePaths: taskFields.writePaths.default([]), resources: ids.default([]),
  isolation: taskFields.isolation.default("inherit"), workspaceId: taskFields.workspaceId.default(null),
  baseRef: taskFields.baseRef.default(null), allowLeadSpawn: z.boolean().default(false),
  contractRefs: z.array(inputRef).max(MAX_SWARM_TASKS).default([]),
  blueprintRefs: handoffNotes, decisions: handoffNotes, acceptance: handoffNotes, forbidden: handoffNotes,
});
export type SwarmTaskInput = z.input<typeof SwarmTaskInputSchema>;
const terminalStatus = z.enum(["done", "failed"]);
const lateProposal = z.strictObject({
  authorAgentId: id, attempt: positive, status: terminalStatus, evidence: note.nullable(),
  blocker: note.nullable(), createdAtMs: nonnegative, revision: positive,
});
export const SwarmTaskSchema = z.strictObject({
  ...taskFields, ownerAgentId: id.nullable(), attempt: positive, status: SwarmTaskStatusSchema,
  integrationStatus: SwarmIntegrationStatusSchema, version: positive, needsContractReview: z.boolean(),
  waitingOn: ids, progressNote: note.nullable(), createdAtMs: nonnegative, updatedAtMs: nonnegative,
  lastProgressAtMs: nonnegative.nullable(), evidence: note.nullable(), blocker: note.nullable(),
  previousOwnerAgentIds: z.array(id.nullable()), lateProposals: z.array(lateProposal),
}).refine(task =>
  (task.ownerAgentId === null) === (task.status === "pending")
  && (task.integrationStatus === "none" || task.status === "done")
  && (task.status !== "done" || !!task.evidence)
  && (task.status !== "blocked" || !!task.blocker || task.waitingOn.length > 0 || task.needsContractReview)
  && task.previousOwnerAgentIds.length === task.attempt - 1
  && task.lateProposals.every(item => task.previousOwnerAgentIds[item.attempt - 1] === item.authorAgentId
    && !!(item.evidence || item.blocker))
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

const targetFields = z.strictObject({ toAgentIds: ids, toTaskIds: ids, toRoleIds: ids });
type Targets = z.infer<typeof targetFields>;
function directed(message: Targets) {
  return message.toAgentIds.length + message.toTaskIds.length + message.toRoleIds.length > 0;
}

const planFingerprint = z.string().regex(/^plan:[a-f0-9]{64}$/);
const operationFingerprint = z.union([z.string().regex(/^\d+:\d+:\d+$/), planFingerprint]);
const messageFields = {
  kind: SwarmMessageKindSchema, taskId: id.optional(), contractKey: id.optional(),
  ...targetFields.shape, summary: note, body: note,
};
export const SwarmMessageSchema = z.strictObject({
  ...messageFields, messageId: id, revision: positive, authorAgentId: id, authorRoleId: id,
  operationId: id.nullish(), fingerprint: operationFingerprint.optional(), contractVersion: positive.optional(), createdAtMs: nonnegative,
}).refine(message => message.kind === "contract" ? !!message.contractKey && !!message.contractVersion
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

const receiptSchema = z.strictObject({
  plan: planDetails.optional(),
  agentId: id, operationId: id, fingerprint: operationFingerprint, revision: positive,
  taskId: id.optional(), taskVersion: positive.optional(), attempt: positive.optional(), lateProposal: z.boolean().optional(),
  messageId: id.optional(), deduplicated: z.boolean().optional(), contractKey: id.optional(), contractVersion: positive.optional(),
});
const postDigestSchema = receiptSchema.pick({
  agentId: true, operationId: true, fingerprint: true, revision: true, messageId: true, taskId: true,
  contractKey: true, contractVersion: true, deduplicated: true,
}).refine(item => item.deduplicated ? !item.messageId : item.messageId === "message-" + item.revision);
export type SwarmOperationReceipt = z.infer<typeof receiptSchema>;

function validTaskGraph(tasks: SwarmTask[]): boolean {
  const parents = tasks.map(({ taskId, parentTaskId }) => ({ taskId, dependsOn: parentTaskId ? [parentTaskId] : [] }));
  return validateSwarmTaskDag(new Set(), new Map(), tasks).ok
    && validateSwarmTaskDag(new Set(), new Map(), parents).ok;
}

export const SwarmBoardSnapshotSchema = z.strictObject({
  version: z.literal(SWARM_BOARD_VERSION), ...scope, status: SwarmRunStatusSchema,
  revision: nonnegative, oldestAvailableRevision: nonnegative, createdAtMs: nonnegative, updatedAtMs: nonnegative,
  tasks: z.array(SwarmTaskSchema).max(MAX_SWARM_TASKS), contracts: z.array(SwarmContractSchema),
  messages: z.array(SwarmMessageSchema).max(MAX_SWARM_MESSAGES),
  operationReceipts: z.array(receiptSchema).max(MAX_SWARM_OPERATION_RECEIPTS),
  postOperationDigests: z.array(postDigestSchema).max(MAX_SWARM_POST_DIGESTS).optional(),
  planOperationDigests: z.record(z.string(), planDigestSchema)
    .refine(plans => Object.keys(plans).length <= MAX_SWARM_PLAN_OPERATION_DIGESTS).optional(),
}).refine(board => {
  if (board.createdAtMs > board.updatedAtMs || board.oldestAvailableRevision > board.revision
    || !validTaskGraph(board.tasks)) return false;
  const taskIds = new Set(board.tasks.map(task => task.taskId));
  if (board.status === "completed" && board.tasks.some(live)) return false;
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
    if (board.planOperationDigests?.[key] || posts.has(key) || post.revision > board.revision || (post.taskId && !taskIds.has(post.taskId))) return false;
    posts.add(key);
  }
  return board.messages.every((message, index) => message.revision <= board.revision
    && message.messageId === "message-" + message.revision
    && (!message.taskId || taskIds.has(message.taskId)) && message.toTaskIds.every(id => taskIds.has(id))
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
export interface SwarmBoardError {
  ok: false;
  code: SwarmBoardErrorCode;
  latestTask?: ReturnType<typeof taskSummary>;
}
export type SwarmBoardResult = { ok: true; board: SwarmBoard } | SwarmBoardError;
export type SwarmBoardWriteResult =
  | { ok: true; board: SwarmBoard; receipt: SwarmOperationReceipt; replayed: boolean }
  | SwarmBoardError;

function failure(code: SwarmBoardErrorCode, task?: SwarmTask): SwarmBoardError {
  return task ? { ok: false, code, latestTask: taskSummary(task) } : { ok: false, code };
}

function invalid(error: z.ZodError, fallback: SwarmBoardErrorCode = "INVALID_TRANSITION") {
  if (error.issues.some(issue => issue.message === "SENSITIVE_CONTENT_REJECTED")) {
    return failure("SENSITIVE_CONTENT_REJECTED");
  }
  if (fallback !== "INVALID_SNAPSHOT" && error.issues.some(issue => issue.code === "too_big")) {
    return failure("PAYLOAD_TOO_LARGE");
  }
  return failure(fallback);
}

// All external inputs pass through Zod first. Freeze only the new, structurally shared branches.
function immutable<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}

const createInput = z.strictObject({ ...scope, nowMs: nonnegative });
export function createSwarmBoard(input: z.input<typeof createInput>): SwarmBoardResult {
  const parsed = createInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const { nowMs, ...identity } = parsed.data;
  return { ok: true, board: immutable({
    ...identity, version: SWARM_BOARD_VERSION, status: "active", revision: 0, oldestAvailableRevision: 0,
    createdAtMs: nowMs, updatedAtMs: nowMs, tasks: [], contracts: [], messages: [], operationReceipts: [],
  }) };
}

const encoder = new TextEncoder();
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
  return actor.bound && actor.serverId === board.serverId && actor.rootCommanderId === board.rootCommanderId
    && actor.runId === board.runId && actor.generation === board.generation;
}

function live(task: SwarmTask) {
  return task.status === "claimed" || task.status === "in_progress" || task.status === "blocked";
}

function mayManage(board: SwarmBoard, actor: SwarmActor, task: SwarmTask) {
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
  const digest = board.planOperationDigests?.[JSON.stringify([agentId, operationId])];
  if (!digest) return board.postOperationDigests?.find(sameOperation);
  const { fingerprint, revision, taskIds, ticketIds, branchNames, recordedAtMs } = digest;
  return { agentId, operationId, fingerprint, revision, plan: { taskIds, ticketIds, branchNames, recordedAtMs } };
}

const writeFields = { actor: SwarmActorSchema, operationId: id, nowMs: nonnegative };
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
  patch: Partial<Pick<SwarmBoard, "status" | "tasks" | "messages" | "contracts" | "oldestAvailableRevision">>;
  result?: Omit<SwarmOperationReceipt, "agentId" | "operationId" | "fingerprint" | "revision">;
};

function write<T extends WriteInput & WriteContext>(
  board: SwarmBoard, action: string, schema: z.ZodType<T>, input: unknown,
  apply: (data: T, revision: number, digest: string) => Change | SwarmBoardError,
): SwarmBoardWriteResult {
  const parsed = schema.safeParse(input);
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
  const next = {
    ...board, ...change.patch, revision, updatedAtMs: change.result?.deduplicated ? board.updatedAtMs : updatedAtMs,
    operationReceipts: [...board.operationReceipts, receipt].slice(-MAX_SWARM_OPERATION_RECEIPTS),
  };
  if (receipt.plan) {
    next.planOperationDigests = {
      ...board.planOperationDigests,
      [JSON.stringify([actor.agentId, operationId])]: {
        agentId: actor.agentId, operationId, fingerprint: digest, revision, ...receipt.plan,
      },
    };
  }
  if (action === "post") next.postOperationDigests = [...board.postOperationDigests ?? [], receipt];
  if (oversized(JSON.stringify(next))) return failure("SNAPSHOT_TOO_LARGE");
  return { ok: true, board: immutable(next), receipt, replayed: false };
}

function acceptedContract(board: SwarmBoard, key: string) {
  return board.contracts.find(contract => contract.contractKey === key && contract.status === "accepted");
}

const registerInput = z.strictObject({
  ...writeFields, plan: planInput.optional(), tasks: z.array(SwarmTaskInputSchema).min(1), reassignTaskIds: z.set(id).max(MAX_SWARM_TASKS).optional(),
  replanTaskIds: z.set(id).max(MAX_SWARM_TASKS).optional(),
});
export function registerSwarmTasks(
  board: SwarmBoard, input: WriteInput & {
    tasks: readonly (SwarmTaskInput | ExpandedSwarmTask)[];
    plan?: z.infer<typeof planInput>;
    reassignTaskIds?: ReadonlySet<string>;
    replanTaskIds?: ReadonlySet<string>;
  },
): SwarmBoardWriteResult {
  return write(board, "register", registerInput, input, ({ actor, tasks, plan, nowMs, reassignTaskIds, replanTaskIds }) => {
    if (plan && plan.ticketIds.length !== tasks.length) return failure("INVALID_TRANSITION");
    if (board.status !== "active") return failure("RUN_DRAINING");
    if (tasks.length > MAX_SWARM_TASKS) return failure("TASK_LIMIT_EXCEEDED");
    const byId = new Map(board.tasks.map(task => [task.taskId, task]));
    const incoming = new Set<string>();
    // Accept expanded plans directly while leaving handoff-only instructions out of the snapshot.
    for (const { blueprintRefs, decisions, acceptance, forbidden, ...spec } of tasks) {
      const previous = byId.get(spec.taskId);
      if (incoming.has(spec.taskId)) return failure("UNMET_DEPENDENCY");
      incoming.add(spec.taskId);
      const replan = replanTaskIds?.has(spec.taskId) ?? false;
      if (previous && (previous.status !== "pending" || previous.ownerAgentId !== null ||
          (!replan && (!reassignTaskIds?.has(spec.taskId) || previous.attempt <= 1)))) return failure("UNMET_DEPENDENCY");
      // Explicit reassign already advanced the attempt. An expired unused dispatch advances here.
      const attempt = previous ? previous.attempt + Number(replan) : 1;
      const task: SwarmTask = {
        ...spec, ownerAgentId: null, attempt, status: "pending", integrationStatus: "none",
        version: (previous?.version ?? 0) + 1, createdAtMs: previous?.createdAtMs ?? nowMs,
        previousOwnerAgentIds: previous && replan ? [...previous.previousOwnerAgentIds, null] : previous?.previousOwnerAgentIds ?? [],
        lateProposals: previous?.lateProposals ?? [],
        contractRefs: spec.contractRefs.map(({ contractKey, version }) => ({
          contractKey, version: version ?? acceptedContract(board, contractKey)?.version ?? null,
        })),
        needsContractReview: spec.contractRefs.some(ref =>
          ref.version !== null && ref.version < (acceptedContract(board, ref.contractKey)?.version ?? 0)),
        waitingOn: [], updatedAtMs: nowMs, lastProgressAtMs: null, progressNote: null, evidence: null, blocker: null,
      };
      if (actor.agentId !== board.rootCommanderId && (task.allowLeadSpawn || !mayManage(board, actor, task)
        || (previous && !mayManage(board, actor, previous)))) return failure("UNAUTHORIZED");
      byId.set(task.taskId, task);
    }
    if (byId.size > MAX_SWARM_TASKS) return failure("TASK_LIMIT_EXCEEDED");
    const all = [...byId.values()];
    if (!validTaskGraph(all)) return failure("UNMET_DEPENDENCY");
    if (replanTaskIds?.size) {
      const existing = board.tasks.filter(task => !incoming.has(task.taskId) && (live(task) || task.status === "pending"));
      if (analyzeSwarmBatchConflicts(existing, all.filter(task => incoming.has(task.taskId))).conflicts.length) {
        return failure("UNMET_DEPENDENCY");
      }
    }
    return {
      ok: true, patch: { tasks: all },
      result: plan && { plan: {
        taskIds: tasks.map(task => task.taskId), ticketIds: plan.ticketIds,
        branchNames: tasks.map(task => task.branchName ?? null), recordedAtMs: nowMs,
      } },
    };
  });
}

function ready(board: SwarmBoard, task: SwarmTask) {
  if (board.status !== "active" || task.status !== "pending" || task.needsContractReview) return false;
  if (!task.dependsOn.every(id => board.tasks.some(other => other.taskId === id && other.status === "done"))) return false;
  if (!task.contractRefs.every(ref => acceptedContract(board, ref.contractKey)?.version === ref.version)) return false;
  return analyzeSwarmBatchConflicts(board.tasks.filter(live), [task]).conflicts.length === 0;
}

function replaceTask(board: SwarmBoard, task: SwarmTask, proposal = false): Change {
  return {
    ok: true, patch: { tasks: board.tasks.map(current => current.taskId === task.taskId ? task : current) },
    result: { taskId: task.taskId, taskVersion: task.version, attempt: task.attempt, ...(proposal && { lateProposal: true }) },
  };
}

const taskTarget = { taskId: id, expectedVersion: positive };
const claimInput = z.strictObject({ ...writeFields, ...taskTarget });
export function claimSwarmTask(board: SwarmBoard, input: z.input<typeof claimInput>): SwarmBoardWriteResult {
  return write(board, "claim", claimInput, input, ({ actor, taskId, expectedVersion, nowMs }) => {
    if (board.status !== "active") return failure("RUN_DRAINING");
    const task = board.tasks.find(item => item.taskId === taskId);
    if (!task) return failure("TASK_NOT_FOUND");
    if (actor.agentId === board.rootCommanderId) return failure("UNAUTHORIZED");
    if (task.version !== expectedVersion) return failure("VERSION_CONFLICT", task);
    if (task.status !== "pending") return failure("INVALID_TRANSITION");
    if (task.roleId !== actor.roleId) return failure("ROLE_MISMATCH");
    if (!ready(board, task)) return failure("UNMET_DEPENDENCY");
    return replaceTask(board, {
      ...task, ownerAgentId: actor.agentId, status: "claimed", version: task.version + 1, updatedAtMs: nowMs,
    });
  });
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
    if (actor.agentId === board.rootCommanderId) {
      if (data.confirmedOwnerExited !== true) return failure("UNAUTHORIZED");
      if (board.status !== "draining" || !live(task) || status !== "failed") return failure("INVALID_TRANSITION");
      if (task.version !== expectedVersion || (data.attempt !== undefined && data.attempt !== task.attempt)) {
        return failure("VERSION_CONFLICT", task);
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
    if (task.version !== expectedVersion || attempt !== task.attempt) return failure("VERSION_CONFLICT", task);
    if (board.status === "draining") {
      if (!terminal || !live(task) || !evidence) return failure("RUN_DRAINING");
    } else if (!transitions[task.status].includes(status)) {
      return failure("INVALID_TRANSITION");
    }
    if ((status === "done" && !evidence) || (status === "blocked" && !blocker && !waitingOn?.length)) {
      return failure("INVALID_TRANSITION");
    }
    if (status === task.status && !progressNote && !evidence && !waitingOn) return failure("INVALID_TRANSITION");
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
function newMentionTargets(board: SwarmBoard, author: string, message: z.infer<typeof postInput>): Targets {
  // Compare the exact summary within the bounded ring. A partial overlap should notify only new recipients.
  const matches = board.messages.filter(item =>
    item.kind === "mention" && item.authorAgentId === author && item.summary === message.summary);
  function fresh(field: keyof Targets) {
    const seen = new Set(matches.flatMap(item => item[field]));
    return [...new Set(message[field])].filter(target => !seen.has(target));
  }
  return { toAgentIds: fresh("toAgentIds"), toRoleIds: fresh("toRoleIds"), toTaskIds: fresh("toTaskIds") };
}

function messageReceipt({ messageId, taskId, contractKey, contractVersion }: SwarmMessage) {
  return {
    messageId, ...(taskId && { taskId }),
    ...(contractKey && { contractKey }), ...(contractVersion && { contractVersion }),
  };
}

export function postSwarmMessage(board: SwarmBoard, input: z.input<typeof postInput>): SwarmBoardWriteResult {
  return write(board, "post", postInput, input, (data, revision, digest) => {
    if (board.status !== "active") return failure("RUN_DRAINING");
    const { actor, kind, taskId, contractKey, summary, body, breaking, nowMs } = data;
    if ((taskId && !board.tasks.some(task => task.taskId === taskId))
      || data.toTaskIds.some(target => !board.tasks.some(task => task.taskId === target))) {
      return failure("TASK_NOT_FOUND");
    }
    if (kind !== "contract" && body.length > MAX_SWARM_MESSAGE_CHARS) return failure("PAYLOAD_TOO_LARGE");
    if (kind !== "contract" && breaking !== undefined) return failure("INVALID_TRANSITION");
    let targets: Targets = { toAgentIds: data.toAgentIds, toRoleIds: data.toRoleIds, toTaskIds: data.toTaskIds };
    if (kind === "mention") {
      if (!directed(targets)) return failure("INVALID_TRANSITION");
      targets = newMentionTargets(board, actor.agentId, data);
      if (!directed(targets)) return { ok: true, patch: {}, result: { deduplicated: true } };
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
    const message: SwarmMessage = {
      messageId, operationId: data.operationId, fingerprint: digest, revision, kind, summary, ...taskLink, ...contractLink, ...targets,
      body: kind === "contract" ? sanitizeSwarmText(body.trim(), MAX_SWARM_MESSAGE_CHARS) : body,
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

export const SwarmResolutionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("accept_contract"), contractKey: id, version: positive }),
  z.strictObject({ kind: z.literal("unblock_task"), ...taskTarget }),
  z.strictObject({ kind: z.literal("reassign_task"), ...taskTarget, ownerExited: z.boolean() }),
  z.strictObject({
    kind: z.literal("set_integration_status"), ...taskTarget,
    integrationStatus: SwarmIntegrationStatusSchema.exclude(["none"]),
  }),
  z.strictObject({ kind: z.literal("transition_run"), status: SwarmRunStatusSchema.exclude(["active"]) }),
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
  if (!proposal) return failure("CONTRACT_NOT_FOUND");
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
  if (proposal.status !== "proposed") return failure("INVALID_TRANSITION");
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
  return write(board, "resolve", resolveInput, input, ({ actor, resolution, nowMs }, revision) => {
    if (resolution.kind === "transition_run") {
      if (actor.agentId !== board.rootCommanderId) return failure("UNAUTHORIZED");
      const allowed = board.status === "active" ? resolution.status === "draining"
        : resolution.status === "completed" && !board.tasks.some(live);
      return allowed ? { ok: true, patch: { status: resolution.status } } : failure("INVALID_TRANSITION");
    }
    if (board.status === "draining" && resolution.kind !== "set_integration_status") return failure("RUN_DRAINING");
    if (resolution.kind === "accept_contract") {
      return acceptContract(board, actor, resolution.contractKey, resolution.version, revision, nowMs);
    }
    const task = board.tasks.find(item => item.taskId === resolution.taskId);
    if (!task) return failure("TASK_NOT_FOUND");
    if (!mayManage(board, actor, task)) return failure("UNAUTHORIZED");
    if (resolution.expectedVersion !== task.version) return failure("VERSION_CONFLICT", task);
    const next = { ...task, version: task.version + 1, updatedAtMs: nowMs };
    if (resolution.kind === "reassign_task") {
      if (task.status === "done" || (task.ownerAgentId !== null && !resolution.ownerExited)) {
        return failure("INVALID_TRANSITION");
      }
      return replaceTask(board, {
        ...next, status: "pending", ownerAgentId: null, attempt: task.attempt + 1,
        previousOwnerAgentIds: [...task.previousOwnerAgentIds, task.ownerAgentId], progressNote: null,
        lastProgressAtMs: null, waitingOn: [], blocker: null, evidence: null,
      });
    }
    if (resolution.kind === "set_integration_status") {
      if (task.status !== "done" || task.needsContractReview
        || resolution.integrationStatus !== nextIntegration[task.integrationStatus]) return failure("INVALID_TRANSITION");
      return replaceTask(board, { ...next, integrationStatus: resolution.integrationStatus });
    }
    if (task.status !== "blocked" && !task.needsContractReview) return failure("INVALID_TRANSITION");
    const refs = task.contractRefs.map(ref => {
      const accepted = acceptedContract(board, ref.contractKey);
      return accepted && accepted.version >= (ref.version ?? 0) ? { ...ref, version: accepted.version } : ref;
    });
    if (!refs.every(ref => acceptedContract(board, ref.contractKey)?.version === ref.version)) {
      return failure("UNMET_DEPENDENCY");
    }
    return replaceTask(board, {
      ...next, status: task.status === "blocked" ? "in_progress" : task.status,
      needsContractReview: false, contractRefs: refs, waitingOn: [], blocker: null,
    });
  });
}

const readInput = z.strictObject({
  actor: SwarmActorSchema, sinceRevision: nonnegative.optional(),
  limit: positive.max(MAX_SWARM_MESSAGES).default(DEFAULT_SWARM_INCREMENTAL_LIMIT),
  includeCompleted: z.boolean().default(false),
});

export function readSwarmBoardView(board: SwarmBoard, input: z.input<typeof readInput>) {
  const parsed = readInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const { actor, sinceRevision, limit, includeCompleted } = parsed.data;
  if (!authorized(board, actor)) return failure("UNAUTHORIZED");
  const counts = { total: board.tasks.length, pending: 0, claimed: 0, in_progress: 0, blocked: 0, done: 0, failed: 0 };
  const owned = new Set<string>();
  const tasks: SwarmTask[] = [];
  const readyTaskIds: string[] = [];
  for (const task of board.tasks) {
    counts[task.status]++;
    if (task.ownerAgentId === actor.agentId) owned.add(task.taskId);
    const managed = mayManage(board, actor, task);
    const candidate = (managed || task.roleId === actor.roleId) && ready(board, task);
    if (candidate) readyTaskIds.push(task.taskId);
    if ((managed || owned.has(task.taskId) || candidate)
      && (includeCompleted || (task.status !== "done" && task.status !== "failed"))) tasks.push(task);
  }
  const needsResync = sinceRevision !== undefined
    && (sinceRevision < board.oldestAvailableRevision || sinceRevision > board.revision);
  const since = needsResync ? 0 : sinceRevision ?? 0;
  const directedToActor = (message: SwarmMessage) => !directed(message) || message.toAgentIds.includes(actor.agentId)
    || message.toRoleIds.includes(actor.roleId) || message.toTaskIds.some(taskId => owned.has(taskId));
  const messages = board.messages.filter(message => message.revision > since && directedToActor(message));
  const contracts = board.contracts.filter(contract => contract.revision > since)
    .sort((a, b) => a.revision - b.revision);
  // Keep changes from one atomic revision together. A cursor can continue a truncated page
  // even when both the proposal message and the contract changed at the same revision.
  const revisions = [...new Set([...messages, ...contracts].map(item => item.revision))].sort((a, b) => a - b);
  const page = sinceRevision === undefined || needsResync ? revisions.slice(-limit) : revisions.slice(0, limit);
  const start = page[0] ?? 0;
  const nextRevision = page.at(-1) === revisions.at(-1) ? board.revision : page.at(-1)!;
  const inPage = (item: { revision: number }) => item.revision >= start && item.revision <= nextRevision;
  return {
    ok: true as const, status: board.status, revision: board.revision, oldestAvailableRevision: board.oldestAvailableRevision,
    needsResync, nextRevision, counts, tasks, readyTaskIds, contracts: contracts.filter(inPage),
    messages: messages.filter(inPage).map(({ operationId, fingerprint, ...message }) => message),
  };
}
export type SwarmBoardView = Extract<ReturnType<typeof readSwarmBoardView>, { ok: true }>;
