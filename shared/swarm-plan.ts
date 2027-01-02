import { z } from "zod";
import { hasConcreteProviderModel, isCatalogModelVerified, resolveMemberModelId, type ResolvedTeamMember } from "./catalog-defaults.ts";
import type { ProviderCatalogEntry } from "./contracts.ts";
import { buildMemberCreateAgentParams, resolveFreefallRoleTier } from "./prompt-builder.ts";
import { LABEL_KEYS, MAX_MEMBER_CONCURRENCY, TeamMemberSchema, type MemberModelSpec } from "./settings.ts";
import { refineSwarmId } from "./swarm-capacity.ts";
import {
  DEFAULT_SWARM_MAX_PARTICIPANTS, MAX_SWARM_PLAN_BATCH, MAX_SWARM_TASK_PRIORITY, MIN_SWARM_TASK_PRIORITY,
  isProviderIncludedInSwarm, SwarmTaskClaimModeSchema, SwarmTaskSettlementSchema, type ResolvedSwarmModeState,
} from "./swarm-mode.ts";
import { SWARM_LABEL_KEYS } from "./swarm-scope.ts";

export { DEFAULT_LEAD_MAX_HELPERS, MAX_SWARM_PLAN_BATCH } from "./swarm-mode.ts";
export const MAX_SWARM_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_SWARM_CONTRACT_CHARS = 4096;
export const MAX_MEMBER_MODEL_POOL = 6;
const MAX_BRANCH_CHARS = 256;
const MAX_PLAN_WRITE_PATHS = 64;
export const SWARM_HANDOFF_MAX_CHARS = 1500;
export const MAX_AGENT_TITLE_CHARS = 60;
export const SWARM_TICKET_LABEL_KEY = "ptm_swarm";
export const SWARM_DISPATCH_PHASES = [
  "staged", "provisioning", "workspace_ready", "creating", "bound", "queued", "started",
  "waiting_dependency", "manual", "failed", "outcome_unknown", "cancelled",
] as const;
export type SwarmDispatchPhase = typeof SWARM_DISPATCH_PHASES[number];

export interface SwarmDispatchResultItem {
  taskId: string;
  attempt: number;
  state: SwarmDispatchPhase;
  workspaceId?: string;
  branchName?: string;
  agentId?: string;
  roleId: string;
  mode: "auto" | "manual";
  errorCode?: string;
  hint?: string;
}

// Structural check only. The host issues the random value and stores only its digest.
export function isValidSwarmTicket(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{22,256}$/.test(value);
}

const encoder = new TextEncoder();
export function swarmUtf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

export function detectSensitiveSwarmSecret(text: string): boolean {
  return /\bptm_swarm["']?\s*[:=]|\b(?:swarm[_-]?)?ticket(?:Digest)?["']?\s*[:=]\s*["']?[A-Za-z0-9_-]{22,}/i.test(text)
    || /authorization["']?\s*[:=]|\bbearer\s+\S|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(text)
    || /\b(?:sk-|AIza|ghp_|gho_|xoxb-|AKIA)[\w-]+/.test(text)
    || /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@?#]*:[^\s/@?#]+@/i.test(text)
    || /(?:^|\s)["']?(?:--(?:proxy-)?user(?:=|["']?\s+)|-[uU](?:=|["']?\s+)?)(?:"[^"\r\n:]*:[^"\r\n]+"|'[^'\r\n:]*:[^'\r\n]+'|[^\s:'"]*:[^\s]+)/.test(text)
    || /(?:^|[^\w-])--(?:api[_-]?key|(?:(?:auth|access|refresh|api)[_-]?)?token|(?:client[_-]?)?secret|password)\s+(?!--)\S/i.test(text)
    || /(?:api[_-]?key|secret|password|\bpwd)["']?\s*[:=]/i.test(text)
    || /(?<!\b(?:design|color|style|theme|spacing|font|layout|css|ui|motion)[_-])token["']?\s*[:=]/i.test(text);
}

const contactOpenerByCloser: Record<string, string> = {
  ">": "<", ")": "(", "]": "[", "}": "{", "）": "（", '"': '"', "'": "'", "”": "“", "’": "‘",
};
const contactOpeners = new Set(Object.values(contactOpenerByCloser));
const contactPunctuation = /^[.,;!?，。；！？、]/u;
const contactMailbox = new RegExp(
  String.raw`(?<=^|[\s(<\[{（“‘"'，。：>）)\]}”’])` +
  String.raw`[A-Za-z0-9_+-]+(?:\.[A-Za-z0-9_+-]+)*@` +
  String.raw`(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9][A-Za-z0-9-]{0,61}[A-Za-z0-9]` +
  String.raw`(?=$|[\s>)\]}）”"'’，。；！？、,;!?]|\.(?=\s|$))`, "gu",
);

function hasBalancedContactDelimiters(tail: string) {
  const stack: string[] = [];
  for (const char of tail) {
    const opener = contactOpenerByCloser[char];
    // A straight quote closes a matching quote at the top or opens a new pair.
    if (opener && stack.at(-1) === opener) stack.pop();
    else if (contactOpeners.has(char)) stack.push(char);
    else if (opener) return false;
  }
  return stack.length === 0;
}

// A bare host may end before a contact list. Every @ in the remaining
// authority must belong to an independent mailbox, including the last one.
function hostFollowedByContact(raw: string, afterRaw: string, openChar: string | undefined) {
  // Match the original spelling so removing tabs or newlines cannot join a host or port.
  const match = /^(?:\[[a-f0-9:.]+\]|[\p{L}\p{N}.-]+)(?::(\d+))?/iu.exec(raw);
  if (!match) return false;
  const opener = contactOpenerByCloser[raw[match[0].length]];
  if (opener && opener !== openChar) return false;
  const host = opener ? match[0] : match[0].replace(/\.$/, "");
  if (!validHttpHost("https://" + host)) return false;
  const tail = raw.slice(host.length + (opener ? 1 : 0));
  if (!opener) {
    if (!/[.\[]|^localhost\b/i.test(host)) return false;
    // Without a paired closer, a numeric password can look like a port.
    if (match[1] && !contactPunctuation.test(tail)) return false;
    if (tail.slice(0, tail.lastIndexOf("@")).includes(":")) return false;
  }
  if (afterRaw) {
    // WHATWG strips these controls before a path, query or fragment.
    if (/[\t\r\n]$/u.test(tail)) return false;
    if (!/\p{Zs}$/u.test(tail) && !/^\?(?:$|[\s)\]）"'”’.,;!，。；！？、])/u.test(afterRaw)) return false;
  }
  if (!hasBalancedContactDelimiters(tail)) return false;
  const first = tail.search(contactMailbox);
  if (first < 0 || tail.replace(contactMailbox, "").includes("@")) return false;
  if (opener) return true;
  const intro = tail.slice(0, first);
  if (!/[\S\p{Zs}]/u.test(intro)) return false;
  return contactPunctuation.test(intro) ||
    (/^\s/.test(intro) && /[\r\n]|\b(?:and|or|contact|email|mail|reach|notify)\b|联系|邮箱|邮件/iu.test(intro));
}

// Persisted boards use the original secret predicate. Apply this stricter
// userinfo policy only to new requests and public projections.
export function detectSensitiveSwarmUrlUserinfo(text: string): boolean {
  if (!text.includes("@")) return false;
  // A tab can split the scheme itself or separate it from the previous word.
  // Look ahead from each word boundary before normalizing the candidate.
  for (const match of text.matchAll(/(?=\b([a-z][a-z0-9+.\t\r\n-]*:))/gi)) {
    const scheme = match[1].replace(/[\t\r\n]/g, "");
    const special = /^(?:https?|wss?|ftp):$/i.test(scheme);
    const rest = text.slice(match.index + match[1].length);
    if (!special && !/^[\t\r\n]*\/[\t\r\n]*\//.test(rest)) continue;
    // Spaces are valid inside userinfo. Only a path, query or fragment
    // ends the authority (backslashes also end it on special schemes).
    const suffix = special ? rest.replace(/^[\\/\t\r\n]+/, "") : rest.replace(/^[\t\r\n]*\/[\t\r\n]*\//, "");
    const raw = suffix.split(special ? /[\\/?#]/ : /[/?#]/, 1)[0];
    if (!raw.includes("@")) continue;
    const openChar = match.index > 0 ? text[match.index - 1] : undefined;
    const afterRaw = suffix.slice(raw.length);
    if (special && hostFollowedByContact(raw, afterRaw, openChar)) continue;
    const authority = raw.replace(/[\t\r\n]/g, "");
    try {
      const url = new URL(scheme + "//" + authority);
      // WHATWG normalizes away an empty username and password.
      if (url.username || url.password || /^:?@/.test(authority)) return true;
    } catch {
      // A malformed host can still have a private authority.
      return true;
    }
  }
  return false;
}

function limitSwarmText(text: string, maxChars: number) {
  return text.slice(0, Math.max(0, maxChars)).replace(/[\ud800-\udbff]$/, "");
}

export function sanitizeSwarmText(text: string, maxChars: number): string {
  // Redact the entire field before truncation, including multiline or incomplete PEM blocks.
  const safe = detectSensitiveSwarmSecret(text) || detectSensitiveSwarmUrlUserinfo(text) ? "[REDACTED]" : text;
  return limitSwarmText(safe, maxChars);
}

// Public diagnostics and projection fields must not contain host locations or private binding data.
export function isSafeSwarmPublicId(text: string): boolean {
  return !detectSensitiveSwarmSecret(text)
    && !adjacentHostPath.test(text)
    && !/(?:nonce["']?\s*[:=]|file:\/\/|(?:^|[\s("'=[\x60:：])(?:\/|\\|[a-z]:[\\/])|[\p{Cc}\p{Cs}\p{Bidi_Control}])/iu.test(text);
}

export function isSafeSwarmPublicText(text: string): boolean {
  return !/nonce/i.test(text) && isSafeSwarmPublicId(text);
}

export function containsPrivateDiagnostic(line: string) {
  return /\b(?:ptm_swarm|ticketDigest|providerOptions|sdkOptions|process\.env|stackTrace|diff --git)\b/i.test(line) ||
    /\b\w*Error:|(?:^|\s)at \S+ \(.+:\d+:\d+\)|\b(?:stack|env|ticket|toolInput|rawInput|rawError)["']?\s*[:=]/i.test(line);
}

export function sanitizeSwarmPublicSummary(text: string, maxChars = 240): string {
  const line = text.replace(/[\r\n\t]+/g, " ").trim();
  if (detectSensitiveSwarmSecret(text) || detectSensitiveSwarmUrlUserinfo(text) ||
      !isSafeSwarmPublicText(line) || containsPrivateDiagnostic(line)) {
    return "[REDACTED]";
  }
  return sanitizeSwarmText(line, maxChars);
}

const pathBoundary = /(?<![a-z0-9_~/\\+-])(?<![a-z0-9_.~-]\/[\p{L}\p{N}_.~@+-]+)/iu;
const hostRoot = /\/(?:Users|Volumes|Applications|Library|System|private|home|root|tmp|var|etc|usr|opt|mnt|srv|bin|sbin|dev|proc|run|media|boot|lib|lib64|sys|cygdrive)(?![\p{L}\p{N}_.-])/iu;
const hostPathStart = String.raw`(?:file:\/\/(?=\/?[^/\s])|\\\\(?=[^\\/\s]+[\\/])|[a-z]:[\\/]|${hostRoot.source})`;
// Without a separator only a known host root distinguishes prose followed
// by an absolute path from a relative path such as 資料/assets/logo.svg.
const adjacentHostPath = new RegExp(
  String.raw`(?<=[^\x00-\x7f])${pathBoundary.source}${hostPathStart}`, "iu",
);

function validHttpHost(candidate: string) {
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const { hostname } = url;
    if (hostname.startsWith("[")) return hostname.endsWith("]");
    if (!hostname || hostname.startsWith(".") || hostname.includes("..")) return false;
    const host = hostname.replace(/\.$/, "");
    return host.length <= 253 && host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
  } catch {
    return false;
  }
}

// Agents and people write this text for each other: paths, routes, error output and patches
// stay literal. Public IDs, events and hints have their own stricter policy.
const hiddenCharacters = /(?![\t\n\r])[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu;

export function stripSwarmControls(text: string) {
  return text.replace(hiddenCharacters, "");
}

// Writes are refused for the same reasons that would hide the text from its readers.
// Removing a control can complete a secret, or join it to the word before, so check both forms.
export function sensitiveSwarmTextReason(text: string): string | undefined {
  for (const form of new Set([text, stripSwarmControls(text)])) {
    if (detectSensitiveSwarmSecret(form)) return "疑似包含密钥、密码或令牌，请移除后重新提交。";
    if (detectSensitiveSwarmUrlUserinfo(form)) return "链接中疑似带有账号或密码，请移除后重新提交。";
    if (/nonce["']?\s*[:=]/iu.test(form)) return "疑似包含一次性随机数的赋值，请改写后重新提交。";
  }
}

export function redactSwarmReadableText(text: string) {
  return sensitiveSwarmTextReason(text) ? "[REDACTED]" : stripSwarmControls(text);
}

export function sanitizeSwarmReadableMessage(text: string, maxChars: number) {
  const readable = redactSwarmReadableText(text);
  if (readable === "[REDACTED]" || readable.length <= maxChars) return readable;
  // Half an address or option can look like a credential.
  return redactSwarmReadableText(limitSwarmText(readable, maxChars));
}

export function sanitizeSwarmReadableSummary(text: string) {
  const line = redactSwarmReadableText(text).replace(/[\r\n\t]+/g, " ").trim();
  // Flattening a line break can join an HTTP authority to a following address.
  return sanitizeSwarmReadableMessage(line, 300).trimEnd() || "[REDACTED]";
}

export function sanitizeSwarmHint(text: string): string | undefined {
  const hint = text.trim();
  const actions = hint.replace(/\b(?:resolve|send_back|complete_run)(?:\/(?:resolve|send_back|complete_run))+\b/g, "");
  if (!hint || !isSafeSwarmPublicText(hint) || /[\\/]/.test(actions)) return;
  return sanitizeSwarmText(hint, 240).trimEnd();
}

// The caller has already parsed and trimmed the request. Keep all submitted
// fields, including run controls, and preserve task and fanout target order.
export function serializeSwarmPlanRequest(request: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(request, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

export function rejectSensitiveSwarmText(value: string, ctx: z.RefinementCtx<string>) {
  const message = sensitiveSwarmTextReason(value);
  if (message) ctx.addIssue({ code: "custom", message, params: { code: "SENSITIVE_CONTENT_REJECTED" } });
}

export function isSensitiveSwarmIssue(issue: z.core.$ZodIssue) {
  return issue.code === "custom" &&
    (issue.message === "SENSITIVE_CONTENT_REJECTED" || issue.params?.code === "SENSITIVE_CONTENT_REJECTED");
}

// Validate repeated string bounds at runtime to keep both MCP JSON Schema drafts below 4 KiB.
function planText(max: number, schema = z.string().trim(), field = "") {
  return schema.superRefine((value, ctx) => {
    if (value.length > max) {
      ctx.addIssue({ code: "custom", message: `${field}最多 ${max} 个字符，实际 ${value.length} 个字符，请缩短内容。` });
    } else if (!value.trim()) {
      ctx.addIssue({ code: "custom", message: `${field}请填写非空文本。` });
    }
  });
}

const planLabel = (max: number, schema = z.string().trim()) => planText(max, schema.superRefine(rejectSensitiveSwarmText));
// Store prose exactly as its readers will see it.
const prose = z.string().superRefine(rejectSensitiveSwarmText).overwrite(stripSwarmControls);
const planProse = (max: number, field = "") => planText(max, prose.trim(), field);

export function swarmMessageText(field: string) {
  return planProse(SWARM_HANDOFF_MAX_CHARS, field + " ");
}

const planRole = TeamMemberSchema.shape.roleId.superRefine(rejectSensitiveSwarmText);
const planId = planLabel(256).superRefine(refineSwarmId);
const exactPlanId = planLabel(256, z.string()).superRefine(refineSwarmId);
const planGoal = planProse(MAX_SWARM_CONTRACT_CHARS);
const planNotes = z.array(planLabel(SWARM_HANDOFF_MAX_CHARS, z.string()
  .refine(value => stripSwarmControls(value) === value, "包含不可见的控制字符，请移除后重新提交。")
  .trim())).max(64).optional();

export const SwarmPoolTargetSchema = z.strictObject({
  roleId: planRole,
  count: z.int().min(0).max(MAX_MEMBER_CONCURRENCY),
});
export type SwarmPoolTarget = z.infer<typeof SwarmPoolTargetSchema>;

const poolTargets = z.array(SwarmPoolTargetSchema).max(MAX_SWARM_PLAN_BATCH).superRefine((targets, ctx) => {
  const roles = new Set<string>();
  for (const [index, target] of targets.entries()) {
    const roleId = target.roleId.toLowerCase();
    if (roles.has(roleId)) ctx.addIssue({ code: "custom", path: [index, "roleId"], message: "Duplicate pool roleId" });
    roles.add(roleId);
  }
});
const poolFields = z.object({
  pool: poolTargets.optional(),
  expectedVersion: z.int().nonnegative().optional(),
});

const planWritePath = z.codec(planLabel(1024), z.string(), {
  decode(value, ctx) {
    try {
      const path = normalizeSwarmWritePath(value, false);
      if (path === path.trim() && !sensitiveSwarmTextReason(path)) return path;
    } catch {
      // Never include the submitted path in a public error.
    }
    ctx.issues.push({ code: "custom", input: value, message: "Invalid write path" });
    return z.NEVER;
  },
  encode: path => path,
});

// The plan tool has a 4 KiB wire budget. Keep the bounds in the runtime decoder.
const planCandidate = z.number().superRefine((value, ctx) => {
  if (!Number.isInteger(value) || value < 1 || value > MAX_MEMBER_MODEL_POOL) {
    ctx.addIssue({ code: "custom", message: `candidate 必须是 1–${MAX_MEMBER_MODEL_POOL} 的整数。` });
  }
}).optional();

export const SwarmCollaborativeSlotInputSchema = z.strictObject({
  roleId: planRole.optional(),
  candidate: planCandidate,
  goal: planGoal.optional(),
  writePaths: z.array(planWritePath).max(MAX_PLAN_WRITE_PATHS).optional(),
});
export type SwarmCollaborativeSlotInput = z.infer<typeof SwarmCollaborativeSlotInputSchema>;

const taskOptions = z.object({
  priority: z.int().min(MIN_SWARM_TASK_PRIORITY).max(MAX_SWARM_TASK_PRIORITY).optional(),
  claimMode: SwarmTaskClaimModeSchema.optional(),
  maxParticipants: z.int().min(2).max(DEFAULT_SWARM_MAX_PARTICIPANTS).optional(),
  quorum: z.int().min(1).max(DEFAULT_SWARM_MAX_PARTICIPANTS).optional(),
  settlement: SwarmTaskSettlementSchema.optional(),
  slots: z.array(SwarmCollaborativeSlotInputSchema).min(2).max(DEFAULT_SWARM_MAX_PARTICIPANTS).optional(),
});
type TaskOptions = z.infer<typeof taskOptions>;

export interface SwarmPlanTaskSpec extends Omit<TaskOptions, "slots"> {
  candidate?: number;
  slots?: readonly (Omit<SwarmCollaborativeSlotInput, "writePaths"> & { writePaths?: readonly string[] })[];
  taskId?: string;
  roleId: string;
  title: string;
  goal: string;
  dependsOn?: readonly string[];
  writePaths?: readonly string[];
  claimScopes?: readonly string[];
  resources?: readonly string[];
  isolation?: "inherit" | "worktree";
  existingWorkspaceId?: string;
  baseRef?: string;
  branchName?: string;
  allowLeadSpawn?: boolean;
  contractRefs?: readonly string[];
  blueprintRefs?: readonly string[];
  decisions?: readonly string[];
  acceptance?: readonly string[];
  forbidden?: readonly string[];
}

export interface SwarmPlanSlice extends Pick<SwarmPlanTaskSpec, "writePaths" | "resources" | "acceptance"> {
  id?: string;
  label: string;
  scope: string;
}

export interface SwarmPlanFanout extends Omit<SwarmPlanTaskSpec,
  "taskId" | "title" | "goal" | "existingWorkspaceId" | keyof TaskOptions> {
  count: number;
  titlePrefix: string;
  goalTemplate: string;
  slices: readonly SwarmPlanSlice[];
}

export interface SwarmPlanExtensions {
  pool?: readonly SwarmPoolTarget[];
  expectedVersion?: number;
  goal?: string;
  autoDispatch?: boolean;
  runId?: string;
  generation?: number;
  brief?: string;
  briefAcceptance?: readonly string[];
  briefNonGoals?: readonly string[];
  briefWritePaths?: readonly string[];
  briefApproval?: "auto" | "required";
}
export type SwarmPlanInput = SwarmPlanExtensions & (
  | { tasks: readonly SwarmPlanTaskSpec[]; fanout?: never }
  | { fanout: SwarmPlanFanout; tasks?: never }
  | { pool: readonly SwarmPoolTarget[]; tasks?: never; fanout?: never }
);

type OptionalTaskFields = "candidate" | "baseRef" | "branchName" | "claimScopes" | "existingWorkspaceId" | keyof TaskOptions;
export type ExpandedSwarmTask = Required<Omit<SwarmPlanTaskSpec, OptionalTaskFields>>
  & Pick<SwarmPlanTaskSpec, OptionalTaskFields>;

function collaborationError(task: SwarmPlanTaskSpec): string | undefined {
  const { maxParticipants, slots, settlement, quorum } = task;
  if (task.claimMode !== "collaborative") {
    if (maxParticipants !== undefined || slots !== undefined || settlement !== undefined || quorum !== undefined) {
      return "Participant settings require claimMode collaborative";
    }
    if (task.claimScopes?.length === 0) return "Expected 1..16 claim scopes";
    return;
  }
  if (task.isolation !== "worktree") {
    if (task.writePaths?.length || task.claimScopes?.length || slots?.some(slot => slot.writePaths?.length)) {
      return "Collaborative writes require isolated worktrees";
    }
  } else if (task.existingWorkspaceId !== undefined || task.branchName !== undefined) {
    return "Collaborative worktrees require a distinct checkout per participant";
  }
  const participants = maxParticipants ?? slots?.length ?? DEFAULT_SWARM_MAX_PARTICIPANTS;
  if (slots && slots.length !== participants) return "slots.length must match maxParticipants";
  if (settlement === "quorum" && quorum === undefined) return "Missing quorum";
  if (quorum !== undefined && quorum > participants) return "quorum exceeds participant count";
}

function planScopes(min: 0 | 1) {
  const paths = z.array(z.string()).min(min).max(16);
  return z.codec(paths, paths, {
    decode(values, ctx) {
      if (!values.length) return [];
      try {
        const scopes = normalizeSwarmClaimScopes(values);
        if (!scopes.some(sensitiveSwarmTextReason)) return scopes;
      } catch {
        // Keep malformed host paths out of validation messages.
      }
      ctx.issues.push({ code: "custom", input: values, message: "Invalid claim paths" });
      return z.NEVER;
    },
    encode: values => values,
  }).optional();
}

const planIds = z.array(planId).max(64).optional();
// Contract keys are public IDs. One that readers cannot see also fails the dashboard's schema.
export const swarmContractKeyInput = planId.refine(isSafeSwarmPublicId, {
  message: "契约键不能是路径或以斜杠开头，请改用名称。",
  when: payload => !payload.issues.length,
});
const commonPlanFields = {
  roleId: planRole,
  candidate: planCandidate,
  parentTaskId: planId.optional(),
  isolation: z.enum(["inherit", "worktree"]).optional(),
  branchName: planId.optional(),
  baseBranch: planId.optional(),
  allowLeadSpawn: z.boolean().optional(),
  dependsOn: planIds,
  writePaths: z.array(planLabel(1024)).max(MAX_PLAN_WRITE_PATHS).optional(),
  resources: z.array(planProse(256)).max(64).optional(),
  contractRefs: z.array(swarmContractKeyInput).max(64).optional(),
  acceptance: planNotes,
};

export const SwarmPlanTaskSchema = z.strictObject({
  ...commonPlanFields,
  ...taskOptions.shape,
  claimScopes: planScopes(0),
  existingWorkspaceId: exactPlanId.optional(),
  taskId: planId.optional(),
  title: swarmMessageText("title"),
  goal: planGoal,
  blueprintRefs: planNotes,
  decisions: planNotes,
  forbidden: planNotes,
}).superRefine((task, ctx) => {
  const message = collaborationError(task);
  if (message) ctx.addIssue({ code: "custom", message });
});

const planBatchSize = z.int().min(1).max(MAX_SWARM_PLAN_BATCH);
const planFanout = z.strictObject({
  ...commonPlanFields,
  claimScopes: planScopes(1),
  count: planBatchSize,
  titlePrefix: planProse(160),
  goalTemplate: planGoal,
  targets: z.array(planProse(1024)).min(1).max(MAX_SWARM_PLAN_BATCH),
}).refine(fanout => fanout.count === fanout.targets.length, {
  path: ["count"], message: "fanout.count 必须等于 targets 的项数。",
});
const briefItems = z.array(planText(300, prose)).min(1).max(8).optional();

// Keep the MCP envelope flat. Internal expansion uses slices and baseRef instead of targets and baseBranch.
export const SwarmPlanRequestSchema = z.strictObject({
  ...poolFields.shape,
  operationId: z.string().trim().min(1).max(256).superRefine(rejectSensitiveSwarmText).superRefine(refineSwarmId),
  runId: exactPlanId.optional(),
  generation: z.int().positive().optional(),
  goal: planGoal.optional(),
  autoDispatch: z.boolean().optional(),
  newRun: z.boolean().optional(),
  resetCorrupted: z.boolean().optional(),
  brief: planText(1000, prose).optional(),
  briefApproval: z.enum(["auto", "required"]).optional(),
  briefAcceptance: briefItems,
  briefNonGoals: briefItems,
  briefWritePaths: planScopes(1),
  tasks: z.array(SwarmPlanTaskSchema).min(1).max(MAX_SWARM_PLAN_BATCH).optional(),
  fanout: planFanout.optional(),
}).refine(({ tasks, fanout, pool }) => tasks ? !fanout : !!fanout || !!pool?.length, {
  path: ["tasks"], message: "tasks 与 fanout 任选一个，仅调容时请填写非空 pool。",
}).refine(({ tasks }) => !tasks || validSwarmWorkspaceTargets(tasks), {
  path: ["tasks"], message: "existingWorkspaceId 须唯一且无空格，并使用 worktree 隔离。",
}).refine(data => !!data.brief || !(data.briefAcceptance || data.briefWritePaths || data.briefNonGoals), {
  path: ["brief"], message: "提交运行说明的验收项、范围或非目标时须填写 brief。",
});
export type SwarmPlanRequest = z.infer<typeof SwarmPlanRequestSchema>;

function requiredText(value: string, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${field} must be a non-empty string`);
  return value.trim();
}

function markerId(value: string, field: string): string {
  const id = requiredText(value, field);
  if (/[\s\p{Cc}]/u.test(id)) throw new TypeError(`Invalid ${field}: ${id}`);
  return id;
}

function list(values: readonly string[] | undefined, field: string): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw new TypeError(`${field} must be an array`);
  return [...new Set(Array.from(values, value => requiredText(value, field)))];
}

function checkBatchSize(count: number) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_SWARM_PLAN_BATCH) {
    throw new RangeError(`Swarm batch size must be 1..${MAX_SWARM_PLAN_BATCH}`);
  }
}

function checkPayloadSize(size: number, limit: number) {
  if (size > limit) throw new RangeError("PAYLOAD_TOO_LARGE");
}

function checkWritePaths(paths: readonly string[] = []) {
  checkPayloadSize(paths.length, MAX_PLAN_WRITE_PATHS);
  for (const path of paths) checkPayloadSize(path.length, 1024);
}

function explicitBranchName(value: string): string {
  const name = requiredText(value, "branchName");
  if (name.length > MAX_BRANCH_CHARS) throw new TypeError("Invalid branchName");
  return name;
}

function renderFanoutTemplate(
  template: string, fields: Record<"scope" | "label" | "index" | "id", string>,
  target: "goal" | "branchName", limit: number,
): string {
  // Bound each substitution before appending it, especially for repeated {{scope}}.
  let rendered = "";
  let offset = 0;
  function checkLength(length: number) {
    if (length <= limit) return;
    if (target === "branchName") throw new TypeError("Invalid branchName");
    throw new RangeError("PAYLOAD_TOO_LARGE");
  }
  for (const match of template.matchAll(/\{\{?(label|scope|index|id)\}\}?/g)) {
    const value = fields[match[1] as keyof typeof fields];
    const literal = template.slice(offset, match.index);
    checkLength(rendered.length + literal.length + value.length);
    rendered += literal + value;
    offset = match.index + match[0].length;
  }
  checkLength(rendered.length + template.length - offset);
  return rendered + template.slice(offset);
}

function expandFanout(fanout: SwarmPlanFanout, goalPrefix: string): SwarmPlanTaskSpec[] {
  if ("existingWorkspaceId" in fanout) throw new TypeError("existingWorkspaceId requires an explicit task");
  if (Object.keys(taskOptions.shape).some(key => key in fanout)) throw new TypeError("Task options require explicit tasks");
  const { count, slices, titlePrefix, goalTemplate, ...common } = fanout;
  checkBatchSize(count);
  if (!Array.isArray(slices) || slices.length !== count) throw new RangeError("slices.length must equal count");
  const prefix = requiredText(titlePrefix, "titlePrefix");
  const template = requiredText(goalTemplate, "goalTemplate");
  checkPayloadSize(template.length, MAX_SWARM_CONTRACT_CHARS);
  const branch = common.branchName === undefined ? undefined : explicitBranchName(common.branchName);
  // Charge repeated data before copying arrays or interpolating potentially large scopes.
  checkWritePaths(common.writePaths);
  for (const slice of slices) {
    checkWritePaths(slice.writePaths);
    checkPayloadSize((common.writePaths?.length ?? 0) + (slice.writePaths?.length ?? 0), MAX_PLAN_WRITE_PATHS);
  }
  const sharedBytes = swarmUtf8ByteLength(JSON.stringify(common)) + swarmUtf8ByteLength(prefix + goalPrefix);
  let projectedBytes = sharedBytes * count;
  checkPayloadSize(projectedBytes, MAX_SWARM_SNAPSHOT_BYTES);
  const seen = { label: new Set<string>(), scope: new Set<string>() };
  const prepared = Array.from(slices, (slice: SwarmPlanSlice, index) => {
    const label = requiredText(slice.label, "label");
    const scope = requiredText(slice.scope, "scope");
    for (const field of ["label", "scope"] as const) {
      const key = slice[field].trim().replace(/\s+/g, " ").toLowerCase();
      if (seen[field].has(key)) throw new TypeError(`Duplicate slice ${field}: ${key}`);
      seen[field].add(key);
    }
    const number = String(index + 1);
    const taskId = slice.id === undefined ? undefined : markerId(slice.id, "slice.id");
    const fields = { label, scope, index: number, id: taskId ?? number };
    const suffix = template.includes("{scope}") ? "" : `\n范围：${scope}`;
    const goalLimit = MAX_SWARM_CONTRACT_CHARS - goalPrefix.length - suffix.length;
    const goal = renderFanoutTemplate(template, fields, "goal", goalLimit) + suffix;
    const rendered = branch && renderFanoutTemplate(branch, fields, "branchName", MAX_BRANCH_CHARS);
    const branchName = count > 1 && branch && branch === rendered ? explicitBranchName(`${branch}-${number}`) : rendered;
    const { writePaths, resources, acceptance } = slice;
    projectedBytes += swarmUtf8ByteLength(JSON.stringify({ label, goal, writePaths, resources, acceptance }));
    checkPayloadSize(projectedBytes, MAX_SWARM_SNAPSHOT_BYTES);
    return { taskId, title: `${prefix} · ${label}`, goal, ...(branchName && { branchName }) };
  });
  return prepared.map((task, index) => {
    const slice = slices[index];
    const merge = (field: "writePaths" | "resources" | "acceptance") =>
      [...list(common[field], field), ...list(slice[field], field)];
    return {
      ...common,
      ...task,
      writePaths: merge("writePaths"),
      resources: merge("resources"),
      acceptance: merge("acceptance"),
    };
  });
}

function stableHash(content: string) {
  let hash = 2166136261;
  for (let i = 0; i < content.length; i++) hash = Math.imul(hash ^ content.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

// Stable across retries and batch reordering. Collisions are rejected like explicit duplicate IDs.
function defaultTaskId(roleId: string, title: string, goal: string, paths: string[], resources: string[],
  scopes?: string[], candidate = 1, slots?: SwarmPlanTaskSpec["slots"]) {
  const identity: (string | string[] | number | number[])[] = [roleId, title, goal, paths, resources];
  if (scopes) identity.push(scopes);
  if (candidate > 1) identity.push(candidate);
  if (slots?.some(slot => (slot.candidate ?? candidate) !== candidate)) {
    identity.push(slots.map(slot => slot.candidate ?? candidate));
  }
  const content = JSON.stringify(identity);
  return `${roleId}-${stableHash(content)}`;
}

export function validSwarmWorkspaceTargets(tasks: readonly Pick<SwarmPlanTaskSpec, "existingWorkspaceId" | "isolation">[]): boolean {
  const used = new Set<string>();
  for (const { existingWorkspaceId, isolation } of tasks) {
    if (existingWorkspaceId === undefined) continue;
    if (isolation !== "worktree" || typeof existingWorkspaceId !== "string") return false;
    const id = existingWorkspaceId.trim();
    if (!id || id.length > 256 || /\s/.test(id) || !isSafeSwarmPublicId(id) || used.has(id)) return false;
    used.add(id);
  }
  return true;
}

export function expandSwarmPlanInput(input: SwarmPlanInput): ExpandedSwarmTask[] {
  const { pool } = poolFields.parse(input);
  if ((input.tasks === undefined) === (input.fanout === undefined)) {
    if (input.tasks === undefined && pool?.length) return [];
    throw new TypeError("Choose tasks, fanout or pool");
  }
  const goalPrefix = input.goal ? requiredText(input.goal, "goal") + "\n" : "";
  const tasks = input.fanout === undefined ? input.tasks : expandFanout(input.fanout, goalPrefix);
  if (!Array.isArray(tasks)) throw new TypeError("tasks must be an array");
  checkBatchSize(tasks.length);
  let bytes = tasks.length + 1; // Array brackets and commas.
  const prefixBytes = swarmUtf8ByteLength(JSON.stringify(goalPrefix)) - 2;
  for (const task of tasks) {
    checkWritePaths(task.writePaths);
    checkPayloadSize(goalPrefix.length + requiredText(task.goal, "goal").length, MAX_SWARM_CONTRACT_CHARS);
    bytes += swarmUtf8ByteLength(JSON.stringify(task)) + prefixBytes;
    checkPayloadSize(bytes, MAX_SWARM_SNAPSHOT_BYTES);
  }
  if (!validSwarmWorkspaceTargets(tasks)) throw new TypeError("Invalid or duplicate existingWorkspaceId");
  const ids = new Set<string>();
  return Array.from(tasks, (spec: SwarmPlanTaskSpec) => {
    const options = taskOptions.parse(spec);
    const candidate = planCandidate.parse(spec.candidate);
    const message = collaborationError(spec);
    if (message) throw new TypeError(message);
    const roleId = TeamMemberSchema.shape.roleId.parse(spec.roleId);
    const title = requiredText(spec.title, "title");
    const goal = requiredText(spec.goal, "goal");
    const writePaths = [...new Set(list(spec.writePaths, "writePaths").map(path => normalizeSwarmWritePath(path, false)))];
    const claimScopes = spec.claimScopes === undefined || (Array.isArray(spec.claimScopes) && !spec.claimScopes.length)
      ? undefined : normalizeSwarmClaimScopes(spec.claimScopes);
    const resources = list(spec.resources, "resources");
    const taskId = spec.taskId === undefined
      ? defaultTaskId(roleId, title, goal, writePaths, resources, claimScopes, candidate, options.slots)
      : markerId(spec.taskId, "taskId");
    if (ids.has(taskId)) throw new TypeError(`Duplicate taskId: ${taskId}`);
    ids.add(taskId);
    const { isolation = "inherit", allowLeadSpawn = false } = spec;
    if (isolation !== "inherit" && isolation !== "worktree") throw new TypeError("Invalid isolation");
    if (typeof allowLeadSpawn !== "boolean") throw new TypeError("allowLeadSpawn must be boolean");
    return {
      taskId, roleId, title, goal: goalPrefix + goal, writePaths, resources, isolation, allowLeadSpawn,
      ...(candidate !== undefined && { candidate }),
      ...options,
      ...(spec.existingWorkspaceId && { existingWorkspaceId: spec.existingWorkspaceId.trim() }),
      ...(claimScopes && { claimScopes }),
      ...(spec.baseRef !== undefined && { baseRef: requiredText(spec.baseRef, "baseRef") }),
      ...(spec.branchName !== undefined && { branchName: explicitBranchName(spec.branchName) }),
      dependsOn: list(spec.dependsOn, "dependsOn").map(id => markerId(id, "dependsOn")),
      contractRefs: list(spec.contractRefs, "contractRefs"),
      blueprintRefs: list(spec.blueprintRefs, "blueprintRefs"),
      decisions: list(spec.decisions, "decisions"),
      acceptance: list(spec.acceptance, "acceptance"),
      forbidden: list(spec.forbidden, "forbidden"),
    };
  });
}

export type SwarmDagResult =
  | { ok: true }
  | { ok: false; reason: "duplicate-task-id"; taskId: string }
  | { ok: false; reason: "missing-dependency"; taskId: string; dependencyId: string }
  | { ok: false; reason: "self-dependency" | "cycle"; taskId: string; cyclePath: string[] };

// Edges point from a task to its prerequisites. Validate the whole snapshot before admission.
export function validateSwarmTaskDag(
  existingTaskIds: ReadonlySet<string>,
  existingEdges: ReadonlyMap<string, readonly string[]>,
  incomingTasks: readonly Pick<ExpandedSwarmTask, "taskId" | "dependsOn">[],
  reassignableTaskIds?: ReadonlySet<string>,
): SwarmDagResult {
  const edges = new Map<string, readonly string[]>();
  for (const id of existingTaskIds) edges.set(id, existingEdges.get(id) ?? []);
  const incomingIds = new Set<string>();
  for (const { taskId, dependsOn } of incomingTasks) {
    if (incomingIds.has(taskId) || (existingTaskIds.has(taskId) && !reassignableTaskIds?.has(taskId))) {
      return { ok: false, reason: "duplicate-task-id", taskId };
    }
    incomingIds.add(taskId);
    edges.set(taskId, dependsOn);
  }
  for (const [taskId, dependencies] of edges) {
    for (const dependencyId of dependencies) {
      if (dependencyId === taskId) return { ok: false, reason: "self-dependency", taskId, cyclePath: [taskId, taskId] };
      if (!edges.has(dependencyId)) return { ok: false, reason: "missing-dependency", taskId, dependencyId };
    }
  }

  const done = new Set<string>();
  const visiting = new Map<string, number>();
  for (const start of edges.keys()) {
    if (done.has(start)) continue;
    const stack = [{ id: start, next: 0 }];
    visiting.set(start, 0);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const dependency = edges.get(frame.id)![frame.next++];
      if (dependency === undefined) {
        stack.pop();
        visiting.delete(frame.id);
        done.add(frame.id);
        continue;
      }
      if (done.has(dependency)) continue;
      const index = visiting.get(dependency);
      if (index !== undefined) {
        const cyclePath = [...stack.slice(index).map(item => item.id), dependency];
        return { ok: false, reason: "cycle", taskId: frame.id, cyclePath };
      }
      visiting.set(dependency, stack.length);
      stack.push({ id: dependency, next: 0 });
    }
  }
  return { ok: true };
}

const caseInsensitivePaths = globalThis.process?.platform === "darwin" || globalThis.process?.platform === "win32";

// Keep an NFC display spelling on the board. Only comparison keys fold case.
export function normalizeSwarmClaimPath(raw: string, caseInsensitive = caseInsensitivePaths): string {
  if (typeof raw !== "string" || raw.length > 1024 || !raw.trim() || raw.trim() !== raw
    || /[\p{Cc}\p{Cs}\p{Bidi_Control}*?[\]{}:<>|"]/u.test(raw) || detectSensitiveSwarmSecret(raw)) {
    throw new TypeError("Invalid literal claim path");
  }
  const path = raw.normalize("NFC").replace(/\\/g, "/");
  const parts = path.split("/").filter(part => part !== "" && part !== ".");
  if (path.startsWith("/") || !parts.length || parts.some(part => /[. ]$/.test(part)
    || /^(?:\.git|paseo-team-manager\.data)$/i.test(part)
    || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[. ]|$)/i.test(part))) {
    throw new TypeError("Expected a safe workspace-relative path");
  }
  const normalized = parts.join("/");
  if (normalized.length > 1024 || /(?:^|\/)plugin-data\/paseo-team-manager(?:\/|$)/i.test(normalized)) {
    throw new TypeError("Invalid claim boundary");
  }
  return caseInsensitive ? normalized.toLowerCase().normalize("NFC") : normalized;
}

export function normalizeSwarmClaimScopes(paths: readonly string[]): string[] {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 16) throw new RangeError("Expected 1..16 claim scopes");
  return [...new Set(Array.from(paths, path => normalizeSwarmClaimPath(path, false)))];
}

export function normalizeSwarmWritePath(rawPath: string, caseInsensitive = caseInsensitivePaths): string {
  const path = requiredText(rawPath, "writePath").replace(/\\/g, "/");
  const parts = path.split("/").filter(part => part !== "" && part !== ".");
  if (!parts.length || path.startsWith("/") || /^[a-z]:/i.test(parts[0]) ||
      parts.includes("..") || /[\u0000-\u001f]/.test(path)) {
    throw new TypeError(`Expected a workspace-relative writePath without traversal: ${rawPath}`);
  }
  const normalized = parts.join("/");
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

// Intersect two glob patterns, once over path components (**), then over characters (*, ?).
// A star can advance past itself or consume the other side's next token and stay in place.
export type SwarmPathType = "file" | "directory" | "unknown";

function globsOverlap(
  left: string[], right: string[], star: "*" | "**", leftFile = false, rightFile = false,
): boolean {
  const paths = star === "**";
  const pending = [[0, 0]];
  const visited = new Set<number>();
  while (pending.length) {
    const [i, j] = pending.pop()!;
    const key = i * (right.length + 1) + j;
    if (visited.has(key)) continue;
    visited.add(key);
    const a = left[i];
    const b = right[j];
    if (a === undefined || b === undefined) {
      if (a === b || paths) return true; // A matched directory also covers all descendants.
      if (a === star) pending.push([i + 1, j]);
      if (b === star) pending.push([i, j + 1]);
    } else if (a === star || b === star) {
      // A recursive wildcard may consume an entire directory and still match descendants.
      // A verified file or the end of another glob must intersect the remaining suffix.
      if (!paths || !leftFile || i + 1 < left.length || j + 1 === right.length) pending.push([i + 1, j]);
      if (!paths || !rightFile || j + 1 < right.length || i + 1 === left.length) pending.push([i, j + 1]);
    } else if (a === b || (paths ? componentsOverlap(a, b) : a === "?" || b === "?")) {
      pending.push([i + 1, j + 1]);
    }
  }
  return false;
}

function componentsOverlap(a: string, b: string) {
  return (/[?*]/.test(a) || /[?*]/.test(b)) && globsOverlap([...a], [...b], "*");
}

export function swarmWritePathsConflict(
  a: string, b: string, caseInsensitive = caseInsensitivePaths,
  leftType: SwarmPathType = "unknown", rightType: SwarmPathType = "unknown",
): boolean {
  const left = normalizeSwarmWritePath(a, caseInsensitive);
  const right = normalizeSwarmWritePath(b, caseInsensitive);
  const patterns = /[*?]/.test(left) && /[*?]/.test(right);
  return globsOverlap(left.split("/"), right.split("/"), "**", patterns || leftType === "file", patterns || rightType === "file");
}

export interface SwarmConflictTask extends Pick<SwarmPlanTaskSpec, "writePaths" | "resources" | "isolation" | "branchName" | "existingWorkspaceId"> {
  taskId: string;
  workspaceId?: string | null;
}

export type SwarmBatchConflict = { taskId: string; otherTaskId: string } & (
  | { kind: "write-path"; path: string; otherPath: string; resolution: "worktree" | "serialize" }
  | { kind: "resource"; resource: string; resolution: "worktree" | "serialize" | "root-qa-lock" }
);

const desktopResource = "desktop-gui";
const workspaceResources = new Set(["build", "deps", "test", "git-commit"]);

function resourceKey(value: string): string {
  const key = value.trim().toLowerCase();
  return /^(?:desktop(?:[-_ /]?(?:gui|qa))?|gui|freefall)(?:$|[-_ ./+:])/.test(key) ? desktopResource : key;
}

function sameWorkspace(a: SwarmConflictTask, b: SwarmConflictTask): boolean {
  const left = a.existingWorkspaceId ?? a.workspaceId;
  const right = b.existingWorkspaceId ?? b.workspaceId;
  if (left && right) return left === right;
  if (a.isolation === "worktree" || b.isolation === "worktree") {
    return !!a.branchName && a.branchName === b.branchName;
  }
  return true;
}

function* swarmBatchConflicts(
  activeTasks: readonly SwarmConflictTask[], incomingTasks: readonly SwarmConflictTask[],
  caseInsensitive: boolean, rootQaTaskIds?: string[],
): Generator<SwarmBatchConflict> {
  const prepare = (task: SwarmConflictTask) => ({
    ...task,
    paths: (task.writePaths ?? []).map(raw => {
      const display = normalizeSwarmWritePath(raw, false);
      return { display, parts: (caseInsensitive ? display.toLowerCase() : display).split("/") };
    }),
    locks: new Set(task.resources?.map(resourceKey)),
  });
  const prior = activeTasks.map(prepare);
  for (const item of incomingTasks) {
    const task = prepare(item);
    if (task.locks.has(desktopResource)) rootQaTaskIds?.push(task.taskId);
    for (const other of prior) {
      const pair = { taskId: task.taskId, otherTaskId: other.taskId };
      const shared = sameWorkspace(task, other);
      const resolution = task.isolation === "worktree" ? "serialize" : "worktree";
      if (shared) {
        for (const path of task.paths) {
          for (const otherPath of other.paths) {
            if (globsOverlap(path.parts, otherPath.parts, "**")) {
              yield { ...pair, kind: "write-path", path: path.display, otherPath: otherPath.display, resolution };
            }
          }
        }
      }
      for (const resource of task.locks) {
        if (!other.locks.has(resource)) continue;
        const local = workspaceResources.has(resource);
        if (local && !shared) continue;
        yield {
          ...pair, kind: "resource", resource,
          resolution: resource === desktopResource ? "root-qa-lock" : local ? resolution : "serialize",
        };
      }
    }
    prior.push(task);
  }
}

export function hasSwarmBatchConflict(
  activeTasks: readonly SwarmConflictTask[], incomingTasks: readonly SwarmConflictTask[],
  caseInsensitive = caseInsensitivePaths,
): boolean {
  return !swarmBatchConflicts(activeTasks, incomingTasks, caseInsensitive).next().done;
}

export function analyzeSwarmBatchConflicts(
  activeTasks: readonly SwarmConflictTask[], incomingTasks: readonly SwarmConflictTask[],
  caseInsensitive = caseInsensitivePaths,
) {
  const rootQaTaskIds: string[] = [];
  const conflicts = [...swarmBatchConflicts(activeTasks, incomingTasks, caseInsensitive, rootQaTaskIds)];
  return { conflicts, rootQaTaskIds };
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "");
  return head.trimEnd() + "…";
}

export function formatSwarmAgentTitle(prefix: string, title: string, copyIndex?: number): string {
  const role = TeamMemberSchema.shape.roleId.parse(prefix.trim().replace(/^\[(.+)\]$/, "$1"));
  const copy = copyIndex !== undefined && copyIndex > 1 ? ` #${copyIndex}` : "";
  const summary = requiredText(title, "title").replace(/\s+/g, " ");
  const escapedRole = role.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sameRole = new RegExp(String.raw`^\[${escapedRole}\](?:\s*#\d+(?=\s|\[|$))?\s*`, "i");
  let body = summary;
  while (true) {
    const match = sameRole.exec(body);
    if (!match) break;
    body = body.slice(match[0].length).trimStart();
  }
  const heading = `[${role}]${copy}`;
  return truncate(body ? `${heading} ${body}` : heading, MAX_AGENT_TITLE_CHARS);
}

export type SwarmContextHandoffSpec = SwarmPlanTaskSpec & {
  taskId: string;
  parentTaskId?: string;
  feedback?: string | null;
  brief?: string;
};

export function buildSwarmContextHandoff(spec: SwarmContextHandoffSpec): string {
  const desktop = spec.resources?.some(value => resourceKey(value) === desktopResource);
  const dynamic = !!spec.claimScopes?.length;
  const lines = [
    "任务：" + spec.taskId,
    dynamic && "动态写入前须用 team_swarm_board claim_files 逐文件认领，成功后才可写，结束用 release_files 释放。",
    desktop && "桌面操作仅限 Root 直属 QA，先取得 team_desktop_qa_lock 单槽锁，禁止转派 Helper。",
    spec.feedback && "评审反馈（修正后重新验证）：" + truncate(spec.feedback, 180),
    "写入边界：" + (spec.writePaths?.length ? spec.writePaths.join("、") : dynamic ? "仅限动态认领" : "只读"),
    dynamic && "认领范围：" + spec.claimScopes!.join("、"),
    spec.contractRefs?.length && "契约：" + spec.contractRefs.join("、"),
    spec.forbidden?.length && "禁止：" + spec.forbidden.join("、"),
    spec.parentTaskId && "父任务：" + spec.parentTaskId,
    spec.dependsOn?.length && "依赖：" + spec.dependsOn.join("、"),
    spec.resources?.length && "独占资源：" + spec.resources.join("、"),
    spec.blueprintRefs?.length && "蓝图：" + spec.blueprintRefs.join("、"),
    spec.brief && "运行目标：" + truncate(spec.brief, 160),
    "标题：" + spec.title,
    "目标：" + spec.goal,
    spec.acceptance?.length && "验收：" + spec.acceptance.join("、"),
    spec.decisions?.length && "已定决策：" + spec.decisions.join("、"),
  ].filter((line): line is string => !!line);
  const full = lines.join("\n");
  if (full.length <= SWARM_HANDOFF_MAX_CHARS) return full;
  const notice = "交接已截断，执行前请按任务 ID 和引用读取完整内容，边界不明时禁止写入。";
  // Reserve the ID and a minimum for every section before expanding by priority.
  const lengths = lines.map((line, index) => Math.min(line.length, index === 0 ? 260 : 54));
  let spare = SWARM_HANDOFF_MAX_CHARS - notice.length - lines.length - lengths.reduce((sum, n) => sum + n, 0);
  const brief = lines.map((line, index) => {
    const extra = Math.min(spare, line.length - lengths[index]);
    spare -= extra;
    return truncate(line, lengths[index] + extra);
  });
  return [...brief, notice].join("\n");
}

export interface SwarmNativeDispatchInput {
  task: ExpandedSwarmTask;
  resolvedMember: Pick<ResolvedTeamMember, "member" | "status" | "catalogVerifiedModel" | "configuredModelsMissing"> | null | undefined;
  presetId: string;
  runId: string;
  dispatchId: string;
  depth: 1 | 2;
  parentTaskId?: string;
  copyIndex?: number;
  /** Authority checked by the caller, separately from the task's request. */
  leadAuthorized?: boolean;
  /** For worktrees, supply only the actual destination returned by create_workspace. */
  workspaceId?: string;
  reuseAgentId?: string;
  returnedBy?: string | null;
  feedback?: string | null;
  brief?: string;
}

function baseBranch(ref: string): string {
  // Bare branch names are local. Preserve explicit refs, remote refs, HEAD and commit IDs.
  return /^(?:refs\/|origin\/|upstream\/|HEAD(?:$|[~^])|[a-f0-9]{7,40}$|[a-f0-9]{64}$)/i.test(ref)
    ? ref : `refs/heads/${ref}`;
}

function automaticBranchName(taskId: string, dispatchId: string) {
  const identity = `${taskId}-${dispatchId}`;
  const branch = "swarm/" + identity.replace(/[^a-z0-9_-]+/gi, "-");
  if (branch.length <= MAX_BRANCH_CHARS) return branch;
  // Keep the dispatch UUID visible and distinguish tasks with the same truncated prefix.
  const tail = `-${stableHash(identity)}-${dispatchId.replace(/[^a-z0-9_-]+/gi, "-").slice(-36)}`;
  return branch.slice(0, MAX_BRANCH_CHARS - tail.length) + tail;
}

function workspaceParams(task: ExpandedSwarmTask, dispatchId: string, title: string) {
  return {
    isolation: "worktree" as const,
    title,
    branchName: task.branchName ?? automaticBranchName(task.taskId, dispatchId),
    ...(task.baseRef && { baseBranch: baseBranch(task.baseRef) }),
  };
}

export type SwarmDispatchRejection =
  | "unresolved-model" | "fallback-caller" | "role-mismatch" | "invalid-depth"
  | "root-qa-required" | "worktree-required" | "invalid-settings" | "returned-owner-excluded" | "invalid-input";

function checkSwarmDispatchMember(resolvedMember: SwarmNativeDispatchInput["resolvedMember"]) {
  if (!resolvedMember || resolvedMember.status === "unresolved" || resolvedMember.configuredModelsMissing) {
    return { ok: false, reason: "unresolved-model" } as const;
  }
  const { member, status } = resolvedMember;
  if (status === "fallback-caller") return { ok: false, reason: "fallback-caller" } as const;
  if (!hasConcreteProviderModel(member, resolvedMember.catalogVerifiedModel)) {
    return { ok: false, reason: "unresolved-model" } as const;
  }
  const features = TeamMemberSchema.shape.features.safeParse(member.features);
  if (!features.success) return { ok: false, reason: "invalid-settings" } as const;
  return { ok: true as const, member: { ...member, features: features.data }, status };
}

export function isSwarmMemberDispatchable(resolvedMember: ResolvedTeamMember | null | undefined): boolean {
  return checkSwarmDispatchMember(resolvedMember).ok;
}

export function effectiveSwarmSeatCandidate(task: { candidate?: number }, slot?: { candidate?: number }): number {
  return (slot ? slot.candidate : task.candidate) ?? 1;
}

type CandidateScope = Pick<ResolvedSwarmModeState, "active" | "providers">;
type CandidateModel = Pick<MemberModelSpec, "provider" | "model">;
type SeatSelection = { candidate?: number; candidateModel?: CandidateModel };

export function matchesSwarmSeatCandidate(seat: SeatSelection, worker: CandidateModel, workerCandidate = 1) {
  const pinned = seat.candidateModel;
  return pinned ? pinned.provider === worker.provider && pinned.model === worker.model
    : effectiveSwarmSeatCandidate(seat) === workerCandidate;
}

// Catalog refreshes can remove or reorder entries between enqueue and dispatch.
// A pinned seat follows the selected model even when its current index changes.
export function resolveSwarmSeatCandidate(
  resolved: ResolvedTeamMember, seat: SeatSelection, providers: readonly ProviderCatalogEntry[], swarmMode: CandidateScope,
) {
  if (!seat.candidateModel) return resolveSwarmCandidate(resolved, effectiveSwarmSeatCandidate(seat), providers, swarmMode);
  const index = resolved.resolvedPool.findIndex(spec => matchesSwarmSeatCandidate(seat, spec));
  if (index < 0 || !isCatalogModelVerified(resolved.resolvedPool[index], providers)) {
    return { ok: false, code: "UNRESOLVED_MODEL" } as const;
  }
  return resolveSwarmCandidate(resolved, index + 1, providers, swarmMode);
}

export function resolveSwarmCandidate(
  resolved: ResolvedTeamMember, candidate = 1, providers: readonly ProviderCatalogEntry[], swarmMode: CandidateScope,
) {
  if (!Number.isInteger(candidate) || candidate < 1 || candidate > MAX_MEMBER_MODEL_POOL) {
    return { ok: false, code: "INVALID_INPUT" } as const;
  }
  const spec = resolved.resolvedPool[candidate - 1];
  // The roster numbers the resolved pool. A missing configured entry can explain
  // a shorter pool, but must never be used as a launch target.
  const configured = candidate === 1 ? resolved.configured : resolved.configured.additionalModels?.[candidate - 2];
  if (!spec && !configured) return { ok: false, code: "INVALID_INPUT" } as const;
  if (!isSwarmMemberDispatchable(resolved)) return { ok: false, code: "UNRESOLVED_MODEL" } as const;
  if (swarmMode.active && !isProviderIncludedInSwarm(spec?.provider ?? configured?.provider, swarmMode)) {
    return { ok: false, code: "PROVIDER_SCOPE" } as const;
  }
  if (!spec) return { ok: false, code: "UNRESOLVED_MODEL" } as const;
  // Older hosts can dispatch the configured primary without publishing a model catalog.
  if (candidate === 1) return { ok: true, resolved, spec } as const;
  if (!isCatalogModelVerified(spec, providers)) return { ok: false, code: "UNRESOLVED_MODEL" } as const;
  const selected = {
    ...resolved, member: { ...resolved.member, ...spec }, catalogVerifiedModel: true, catalogVerifiedProvider: spec.provider,
  };
  if (!isSwarmMemberDispatchable(selected)) return { ok: false, code: "UNRESOLVED_MODEL" } as const;
  return { ok: true, resolved: selected, spec } as const;
}

export function findResolvedPoolCandidateIndex(
  resolved: ResolvedTeamMember, provider: string, model: string,
  providers: readonly ProviderCatalogEntry[], swarmMode: CandidateScope,
): number | null {
  const canonical = resolveMemberModelId(resolved, provider, model);
  const index = resolved.resolvedPool.findIndex(spec => spec.provider === provider && spec.model === canonical);
  if (index < 0 || !resolveSwarmCandidate(resolved, index + 1, providers, swarmMode).ok) return null;
  return index + 1;
}

export function buildSwarmNativeDispatchSpec(input: SwarmNativeDispatchInput) {
  const { task, resolvedMember, depth } = input;
  const identity = {
    taskId: markerId(task.taskId, "taskId"),
    dispatchId: markerId(input.dispatchId, "dispatchId"),
  };
  const reject = (reason: SwarmDispatchRejection) => ({ ...identity, ok: false as const, reason });
  if (task.branchName !== undefined && task.branchName.length > MAX_BRANCH_CHARS) return reject("invalid-input");
  const checked = checkSwarmDispatchMember(resolvedMember);
  if (!checked.ok) return reject(checked.reason);
  const { member, status } = checked;
  if (member.roleId !== task.roleId) return reject("role-mismatch");
  if (depth !== 1 && depth !== 2) return reject("invalid-depth");
  const desktop = task.resources.some(value => resourceKey(value) === desktopResource);
  if (desktop && (depth !== 1 || resolveFreefallRoleTier(task.roleId) !== "operator")) return reject("root-qa-required");

  const prompt = buildSwarmContextHandoff({
    ...task, parentTaskId: input.parentTaskId, feedback: input.feedback, brief: input.brief,
  });
  const workspaceId = input.workspaceId?.trim();
  if (task.existingWorkspaceId !== undefined && (task.isolation !== "worktree" ||
      workspaceId !== task.existingWorkspaceId || input.reuseAgentId !== undefined)) return reject("worktree-required");
  const target = { ...identity, ok: true as const };
  if (input.reuseAgentId !== undefined) {
    if (task.isolation === "worktree" && !workspaceId) return reject("worktree-required");
    const agentId = requiredText(input.reuseAgentId, "reuseAgentId");
    if (agentId === input.returnedBy) return reject("returned-owner-excluded");
    return {
      ...target, kind: "reuse" as const,
      subscribeAgentParams: { agentId },
      sendAgentPromptParams: { agentId, prompt, activeTurnBehavior: "queue" as const },
    };
  }

  const base = buildMemberCreateAgentParams(member, requiredText(input.presetId, "presetId"), status);
  const lead = depth === 1 && task.allowLeadSpawn === true && input.leadAuthorized === true && !desktop;
  const labels: Record<string, string> = {
    [LABEL_KEYS.role]: base.labels[LABEL_KEYS.role],
    [LABEL_KEYS.preset]: base.labels[LABEL_KEYS.preset],
    [SWARM_LABEL_KEYS.runId]: markerId(input.runId, "runId"),
    [SWARM_LABEL_KEYS.taskId]: identity.taskId,
    [SWARM_LABEL_KEYS.dispatchId]: identity.dispatchId,
    [SWARM_LABEL_KEYS.depth]: String(depth),
    ...(lead && { [SWARM_LABEL_KEYS.lead]: "true" }),
  };
  const createAgentParams = {
    provider: base.provider,
    ...(Object.keys(base.settings).length && { settings: base.settings }),
    labels,
    title: formatSwarmAgentTitle(base.recommendedTitlePrefix, task.title, input.copyIndex),
    initialPrompt: prompt,
    ...(workspaceId && { workspaceId }),
  };
  // Bind the returned workspaceId and rebuild before issuing create_agent.
  if (task.isolation === "worktree" && !workspaceId) {
    return {
      ...target, kind: "worktree" as const,
      createWorkspaceParams: workspaceParams(task, identity.dispatchId, createAgentParams.title),
      createAgentParams,
    };
  }
  return { ...target, kind: "create" as const, createAgentParams };
}

export type SwarmNativeDispatchSpec = ReturnType<typeof buildSwarmNativeDispatchSpec>;
