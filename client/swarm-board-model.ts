import type {
  SwarmDashboardMessageRoute,
  SwarmEvent,
  SwarmPoolWorkerSummary,
  SwarmRoleKind,
  SwarmTaskParticipantSummary,
  WorkspaceSwarmFileClaimSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import type { SwarmReviewRuling } from "../shared/swarm-board.ts";
import {
  formatShortAgentIdTag,
  type SwarmAgentDisplayParts,
} from "./swarm-dashboard-model.ts";
import { buildSwarmTaskCollaboration } from "./swarm-task-model.ts";

/**
 * Pure, deterministic Board message indexing, search, filtering, reference
 * tokenization, `#N` jump resolution, and card presentation model for v0.20.0.
 * Since v0.22.0 it also covers collaborators, file occupancy, and pool activity.
 *
 * Hard invariants:
 * - Zero React, DOM, timers, or user-input `RegExp` compilation.
 * - Message `#N` numbers come ONLY from server `route.revision` or an exact
 *   positive safe-integer `^message-([1-9][0-9]*)$` match (never array index
 *   or `eventSeq`).
 * - A redacted text is NEVER indexed for search and NEVER surfaced as raw body
 *   text. Every other text is shown, no matter whom the message is for.
 * - The server uses "claim" for both a held file and a seat in a task. Files count
 *   toward `claimCount`, seats toward `participantCount` and `submittedCount`.
 */

export const SWARM_BOARD_SEARCH_MAX_LENGTH = 128;
export const SWARM_BOARD_DEFAULT_COLLAPSED_RECIPIENT_LIMIT = 2;
/** A longer text starts out with this many lines. */
export const SWARM_BOARD_COLLAPSED_BODY_LINES = 6;
const COLLAPSED_BODY_MAX_LENGTH = 300;
/** What the server sends in place of a text that may contain a secret. */
const REDACTED_TEXT = "[REDACTED]";

const MESSAGE_ID_REVISION_RE = /^message-([1-9][0-9]*)$/;

export const BOARD_MESSAGE_FILTER_KINDS = [
  "all",
  "finding",
  "evidence",
  "mention",
  "handoff",
  "contract",
  "blocker",
] as const;
export type BoardMessageKindFilter =
  (typeof BOARD_MESSAGE_FILTER_KINDS)[number];

export type BoardMessageAudience = SwarmDashboardMessageRoute["audience"];

export const BOARD_MESSAGE_SCOPE_FILTERS = [
  "all",
  "ordinary",
  "direct",
  "announcement",
] as const;
export type BoardMessageScopeFilter =
  (typeof BOARD_MESSAGE_SCOPE_FILTERS)[number];

export type BoardAgentDisplayMap = ReadonlyMap<
  string,
  SwarmAgentDisplayParts | string
>;

/** What the Board reads of a task. A change in any other field leaves it as it is. */
export const BOARD_TASK_FIELDS = [
  "taskId",
  "claimMode",
  "claimCount",
  "participants",
  "participantCount",
  "submittedCount",
  "maxParticipants",
  "settlement",
  "quorum",
] as const satisfies readonly (keyof WorkspaceSwarmTaskSummary)[];

export type BoardTask = Pick<
  WorkspaceSwarmTaskSummary,
  (typeof BOARD_TASK_FIELDS)[number]
>;

export interface BoardParticipantDisplay {
  readonly agentId: string;
  readonly label: string;
  readonly disambiguator: string | null;
  readonly fullLabel: string;
  readonly roleId: string | null;
  readonly iconName: string;
}

export type SwarmFindingRulingDecision = "accept_finding" | "reject_finding";

export interface BoardMessageRulingPresentation extends SwarmReviewRuling {
  readonly decidedBy: BoardParticipantDisplay;
  readonly decidedTimeLabel: string;
}

export interface BoardMessageEntry {
  readonly message: WorkspaceSwarmMessageSummary;
  readonly messageId: string;
  readonly kind: WorkspaceSwarmMessageSummary["kind"];
  readonly revision: number | null;
  /** Positive integer revision explicitly projected by the server on the message itself. */
  readonly messageRevision: number | null;
  readonly ruling: SwarmReviewRuling | null;
  readonly fromAgentId: string;
  readonly fromRoleId: string;
  readonly toAgentIds: readonly string[];
  readonly toRoleId: string | null;
  readonly taskId: string | null;
  readonly toTaskId: string | null;
  readonly audience: BoardMessageAudience;
  readonly recipientCount: number;
  readonly recipientsTruncated: boolean;
  readonly contractKey: string | null;
  readonly contractVersion: number | null;
  readonly createdAtMs: number;
  readonly participantAgentIds: readonly string[];
  readonly relatedTaskIds: readonly string[];
  readonly isRedacted: boolean;
  readonly routeDegraded: boolean;
  readonly searchableText: string;
}

export interface BoardMessageIndex {
  readonly entries: readonly BoardMessageEntry[];
  readonly byMessageId: ReadonlyMap<string, BoardMessageEntry>;
  readonly byRevision: ReadonlyMap<number, BoardMessageEntry>;
  readonly byTaskId: ReadonlyMap<string, readonly BoardMessageEntry[]>;
  readonly byMemberId: ReadonlyMap<string, readonly BoardMessageEntry[]>;
  readonly knownTaskIds: ReadonlySet<string>;
  readonly minRevision: number | null;
  readonly maxRevision: number | null;
  readonly routesDegraded: boolean;
}

export interface BoardMessageFilter {
  readonly query?: string | null;
  readonly kind?: BoardMessageKindFilter | null;
  readonly fromAgentId?: string | null;
  readonly toAgentId?: string | null;
  readonly participantAgentId?: string | null;
  /** Keeps messages from or to any of these members, such as everyone sharing a task. */
  readonly participantAgentIds?: readonly string[] | null;
  readonly taskId?: string | null;
  readonly scope?: BoardMessageScopeFilter | null;
  readonly focusMemberId?: string | null;
}

export type BoardMessageFilterKey =
  | "query"
  | "kind"
  | "fromAgentId"
  | "toAgentId"
  | "participantAgentId"
  | "participantAgentIds"
  | "taskId"
  | "scope"
  | "focusMemberId";

export const DEFAULT_BOARD_MESSAGE_FILTER: Readonly<BoardMessageFilter> =
  Object.freeze({
    query: "",
    kind: "all",
    fromAgentId: null,
    toAgentId: null,
    participantAgentId: null,
    participantAgentIds: null,
    taskId: null,
    scope: "all",
    focusMemberId: null,
  });

export interface BoardMessageFilterResult {
  readonly items: readonly BoardMessageEntry[];
  readonly totalCount: number;
  readonly matchedCount: number;
  readonly normalizedQuery: string;
  readonly hasActiveFilter: boolean;
}

export type BoardReferenceToken =
  | { readonly kind: "text"; readonly raw: string }
  | { readonly kind: "message"; readonly raw: string; readonly revision: number }
  | { readonly kind: "task"; readonly raw: string; readonly taskId: string };

export type BoardReferenceInput =
  | { readonly kind: "message"; readonly revision: number }
  | { readonly kind: "messageId"; readonly messageId: string }
  | { readonly kind: "task"; readonly taskId: string };

export interface BoardOutOfWindowActivityClue {
  readonly seq: number;
  readonly revision: number;
  readonly messageId: string | null;
  readonly taskId: string | null;
  readonly toTaskId: string | null;
  readonly actorAgentId: string | null;
  readonly summary: string | null;
  readonly atMs: number;
}

export type BoardReferenceResolution =
  | {
      readonly kind: "message";
      readonly status: "found";
      readonly revision: number | null;
      readonly messageId: string;
      readonly entry: BoardMessageEntry;
      readonly activityEvent: null;
    }
  | {
      readonly kind: "message";
      readonly status: "out-of-window";
      readonly revision: number | null;
      readonly messageId: string | null;
      readonly entry: null;
      readonly activityEvent: BoardOutOfWindowActivityClue | null;
    }
  | {
      readonly kind: "message";
      readonly status: "invalid";
      readonly revision: number | null;
      readonly messageId: string | null;
      readonly entry: null;
      readonly activityEvent: null;
    }
  | {
      readonly kind: "task";
      readonly status: "found" | "not_found";
      readonly taskId: string;
    };

export type BoardJumpTarget =
  | { readonly kind: "message"; readonly revision: number }
  | { readonly kind: "messageId"; readonly messageId: string };

export interface BoardJumpResolution {
  readonly status: "visible" | "unfiltered" | "out-of-window" | "blocked" | "invalid";
  readonly targetMessageId: string | null;
  readonly targetRevision: number | null;
  readonly entry: BoardMessageEntry | null;
  readonly clearedFilterKeys: readonly BoardMessageFilterKey[];
  readonly nextFilter: BoardMessageFilter;
  readonly previousFilter: BoardMessageFilter | null;
  readonly activityEvent: BoardOutOfWindowActivityClue | null;
}

export interface BoardMessagePresentationOptions {
  readonly agentDisplayMap?: BoardAgentDisplayMap | null;
  readonly collapsedRecipientLimit?: number;
  readonly formatTime?: (timestampMs: number) => string;
  readonly roleKindByAgentId?: ReadonlyMap<string, SwarmRoleKind> | null;
  /** When false, disables interactive ruling controls while keeping read-only ruling state. */
  readonly canRuleFindings?: boolean;
  /** Root commander ID, used to prevent self-ruling controls on commander-authored posts. */
  readonly rootCommanderId?: string | null;
}

export interface BoardMessagePresentation {
  readonly messageId: string;
  readonly kind: WorkspaceSwarmMessageSummary["kind"];
  readonly revision: number | null;
  readonly hasReviewRevision: boolean;
  readonly ruling: BoardMessageRulingPresentation | null;
  readonly canRule: boolean;
  readonly showRulingStatus: boolean;
  readonly numberLabel: string | null;
  readonly fallbackIdLabel: string;
  readonly canReferenceByNumber: boolean;
  readonly timeLabel: string;
  readonly createdAtMs: number;
  readonly from: BoardParticipantDisplay;
  readonly recipients: readonly BoardParticipantDisplay[];
  readonly visibleRecipients: readonly BoardParticipantDisplay[];
  readonly hiddenRecipientCount: number;
  readonly totalRecipientCount: number;
  readonly recipientsTruncated: boolean;
  readonly truncatedRecipientCount: number;
  readonly toRoleId: string | null;
  readonly audience: BoardMessageAudience;
  readonly isAnnouncement: boolean;
  readonly isBlocker: boolean;
  readonly isContract: boolean;
  readonly sourceTaskId: string | null;
  readonly targetTaskId: string | null;
  readonly contractKey: string | null;
  readonly contractVersion: number | null;
  readonly isRedacted: boolean;
  /** Null when the text is redacted. */
  readonly displayBody: string | null;
  /** Whether the text is too long to show all of it from the start. */
  readonly isLongBody: boolean;
  readonly routeDegraded: boolean;
}

/** An option in the participant filter. */
export interface BoardCollaborator extends BoardParticipantDisplay {
  /** Collaborative tasks this member has, or had, a seat in. */
  readonly taskIds: readonly string[];
}

/** The server's file claim plus its holder. One row per claim, workspace, and path. */
export interface BoardFileOccupancy extends Readonly<WorkspaceSwarmFileClaimSummary> {
  /** Unique within the list, so it can serve as a React key. */
  readonly key: string;
  readonly holder: BoardParticipantDisplay;
}

export interface BoardTaskCounts {
  /** Files the task holds. Null when neither the task nor a claim list tells. */
  readonly claimCount: number | null;
  /** Seats taken in a collaborative task. Null for a single-worker task. */
  readonly participantCount: number | null;
  /** Seats already submitted. Null for a single-worker task. */
  readonly submittedCount: number | null;
}

export type BoardActivityNote =
  /** A pool worker added a task to the board. */
  | {
      readonly kind: "worker_post";
      readonly worker: SwarmAgentDisplayParts;
      readonly taskId: string;
      /** The task is still waiting for approval. */
      readonly awaitingApproval: boolean;
    }
  /** A worker's claim on a task changed status. */
  | {
      readonly kind: "claim";
      readonly worker: SwarmAgentDisplayParts;
      readonly taskId: string;
      readonly status: SwarmTaskParticipantSummary["status"];
    }
  /** A worker submitted one task and claimed the next in the same commit. */
  | {
      readonly kind: "handoff";
      readonly worker: SwarmAgentDisplayParts;
      readonly fromTaskId: string;
      readonly toTaskId: string;
    }
  | {
      readonly kind: "worker_state";
      readonly worker: SwarmAgentDisplayParts;
      readonly state: SwarmPoolWorkerSummary["state"] | "removed";
      readonly taskId: string | null;
    }
  /** Worker targets or the pool roster changed. The scheduler acts without an actor. */
  | {
      readonly kind: "pool";
      readonly actor: SwarmAgentDisplayParts | null;
    };

export interface BoardActivityContext {
  readonly tasks?: readonly WorkspaceSwarmTaskSummary[] | null;
  readonly workerSummaries?: readonly SwarmPoolWorkerSummary[] | null;
  readonly agentDisplayMap?: BoardAgentDisplayMap | null;
}

function normalizeOptionalId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const REVIEW_AUTHOR_ROLES: ReadonlySet<string> = new Set([
  "reviewer",
  "advisor",
]);

export function isReviewAuthorRole(roleId: string | null | undefined): boolean {
  const normalized = (roleId ?? "").trim().toLowerCase();
  return REVIEW_AUTHOR_ROLES.has(normalized);
}

export function getReviewRulingRevision(
  message: Pick<WorkspaceSwarmMessageSummary, "revision">,
): number | null {
  return typeof message.revision === "number" &&
    Number.isSafeInteger(message.revision) &&
    message.revision >= 1
    ? message.revision
    : null;
}

export function getReviewRulingExpectedVersion(
  message: Pick<WorkspaceSwarmMessageSummary, "revision" | "ruling">,
): number | null {
  const rulingRev = message.ruling?.revision;
  if (
    typeof rulingRev === "number" &&
    Number.isSafeInteger(rulingRev) &&
    rulingRev >= 1
  ) {
    return rulingRev;
  }
  return getReviewRulingRevision(message);
}

export function canRuleBoardMessage(
  message: Pick<WorkspaceSwarmMessageSummary, "kind" | "revision" | "fromAgentId">,
  rootCommanderId?: string | null,
): boolean {
  if (message.kind !== "blocker" && message.kind !== "finding") {
    return false;
  }
  if (getReviewRulingRevision(message) === null) {
    return false;
  }
  const normalizedRoot = normalizeOptionalId(rootCommanderId);
  if (normalizedRoot && normalizeOptionalId(message.fromAgentId) === normalizedRoot) {
    return false;
  }
  return true;
}

export function isPendingReviewRulingMessage(
  message: WorkspaceSwarmMessageSummary,
  rootCommanderId?: string | null,
): boolean {
  if (message.ruling) return false;
  if (!canRuleBoardMessage(message, rootCommanderId)) return false;
  return (
    message.kind === "blocker" ||
    (message.kind === "finding" && isReviewAuthorRole(message.fromRoleId))
  );
}

export interface SwarmReviewRulingGroups {
  readonly pending: readonly WorkspaceSwarmMessageSummary[];
  readonly ruled: readonly WorkspaceSwarmMessageSummary[];
}

export function groupReviewRulingMessages(
  messages: readonly WorkspaceSwarmMessageSummary[],
  rootCommanderId?: string | null,
): SwarmReviewRulingGroups {
  const pending: WorkspaceSwarmMessageSummary[] = [];
  const ruled: WorkspaceSwarmMessageSummary[] = [];
  for (const msg of messages) {
    if (getReviewRulingRevision(msg) === null) continue;
    if (msg.kind !== "blocker" && msg.kind !== "finding") continue;
    if (msg.ruling) {
      ruled.push(msg);
    } else if (isPendingReviewRulingMessage(msg, rootCommanderId)) {
      pending.push(msg);
    }
  }
  pending.sort(
    (a, b) =>
      b.createdAtMs - a.createdAtMs || (b.revision ?? 0) - (a.revision ?? 0),
  );
  ruled.sort(
    (a, b) =>
      (b.ruling?.decidedAtMs ?? b.createdAtMs) -
        (a.ruling?.decidedAtMs ?? a.createdAtMs) ||
      (b.ruling?.revision ?? b.revision ?? 0) -
        (a.ruling?.revision ?? a.revision ?? 0),
  );
  return { pending, ruled };
}

/** An empty selection matches everything. */
function matchesAnyMember(
  selectedIds: readonly string[] | null | undefined,
  memberIds: readonly (string | null | undefined)[],
): boolean {
  return !selectedIds?.length || selectedIds.some((id) => memberIds.includes(id));
}

/** Whether the server has replaced a message or contract, as it may contain a secret. */
export function isRedactedSwarmText(text: string | null | undefined): boolean {
  return text?.trim() === REDACTED_TEXT;
}

function isLongBody(body: string): boolean {
  return (
    body.length > COLLAPSED_BODY_MAX_LENGTH ||
    body.trimEnd().split("\n").length > SWARM_BOARD_COLLAPSED_BODY_LINES
  );
}

function hasNonEmptyIdList(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.some(
    (item) => typeof item === "string" && item.trim().length > 0,
  );
}

function readOptionalExtraField(
  source: object | null | undefined,
  key: string,
): unknown {
  if (!source) return undefined;
  return (source as Record<string, unknown>)[key];
}

function hasExtraDirectedTargetFields(source: object | null | undefined): boolean {
  if (!source) return false;
  const toAgentId = readOptionalExtraField(source, "toAgentId");
  const toRoleId = readOptionalExtraField(source, "toRoleId");
  const toTaskId = readOptionalExtraField(source, "toTaskId");
  if (
    (typeof toAgentId === "string" && toAgentId.trim().length > 0) ||
    (typeof toRoleId === "string" && toRoleId.trim().length > 0) ||
    (typeof toTaskId === "string" && toTaskId.trim().length > 0)
  ) {
    return true;
  }
  return (
    hasNonEmptyIdList(readOptionalExtraField(source, "toAgentIds")) ||
    hasNonEmptyIdList(readOptionalExtraField(source, "toRoleIds")) ||
    hasNonEmptyIdList(readOptionalExtraField(source, "toTaskIds"))
  );
}

function hasNonEmptyContractMarker(source: object | null | undefined): boolean {
  if (!source) return false;
  const contractKey = readOptionalExtraField(source, "contractKey");
  if (typeof contractKey === "string" && contractKey.trim().length > 0) {
    return true;
  }
  const contractVersion = readOptionalExtraField(source, "contractVersion");
  if (
    typeof contractVersion === "number" &&
    Number.isFinite(contractVersion) &&
    contractVersion > 0
  ) {
    return true;
  }
  return false;
}

/**
 * Shared legacy-server (no v1 `route`) announcement predicate used by both
 * Board message indexing and Graph `@all` aggregation so both views classify
 * commander broadcasts identically.
 */
export function isLegacySwarmAnnouncementMessage(
  msg: WorkspaceSwarmMessageSummary,
  rootCommanderId?: string | null,
): boolean {
  const normalizedRootId = normalizeOptionalId(rootCommanderId);
  if (!normalizedRootId) return false;
  if (normalizeOptionalId(msg.fromAgentId) !== normalizedRootId) {
    return false;
  }
  if (msg.kind === "contract" || hasNonEmptyContractMarker(msg)) {
    return false;
  }
  if (
    normalizeOptionalId(msg.toAgentId) !== null ||
    normalizeOptionalId(msg.toRoleId) !== null ||
    normalizeOptionalId(msg.toTaskId) !== null ||
    hasExtraDirectedTargetFields(msg)
  ) {
    return false;
  }
  if (normalizeOptionalId(msg.taskId) !== null) {
    return false;
  }
  return true;
}

/**
 * Resolves a stable positive safe-integer message revision number (`#N`).
 * Priority:
 * 1. Explicit positive safe integer from server `SwarmDashboardMessageRoute.revision`.
 * 2. Strict full match `^message-([1-9][0-9]*)$` where the parsed integer is safe.
 * 3. `null` otherwise (never falls back to list index or `eventSeq`).
 */
export function parseBoardMessageRevision(
  messageId: string,
  routeRevision?: number | null,
): number | null {
  if (
    typeof routeRevision === "number" &&
    Number.isSafeInteger(routeRevision) &&
    routeRevision >= 1
  ) {
    return routeRevision;
  }
  const trimmed = messageId.trim();
  const match = MESSAGE_ID_REVISION_RE.exec(trimmed);
  if (!match?.[1]) {
    return null;
  }
  const parsed = Number(match[1]);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return null;
  }
  return parsed;
}

export function formatBoardMessageShortId(messageId: string): string {
  const trimmed = messageId.trim();
  return trimmed.length <= 16
    ? trimmed
    : `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

/**
 * Maps a Swarm role ID and optional role kind to a valid Paseo Lucide icon name.
 */
export function resolveSwarmRoleIconName(
  roleId: string | null | undefined,
  roleKind?: SwarmRoleKind | null,
): string {
  if (roleKind === "commander") return "Crown";
  const normalized = (roleId ?? "").trim().toLowerCase();
  if (
    normalized === "commander" ||
    normalized.includes("commander") ||
    normalized.includes("coordinator")
  ) {
    return "Crown";
  }
  if (roleKind === "lead") return "Compass";
  if (
    normalized.includes("architect") ||
    normalized.includes("advisor") ||
    normalized.includes("planner")
  ) {
    return "Compass";
  }
  if (
    normalized.includes("frontend") ||
    normalized.includes("ui") ||
    normalized.includes("web") ||
    normalized.includes("mobile")
  ) {
    return "Layout";
  }
  if (
    normalized.includes("backend") ||
    normalized.includes("server") ||
    normalized.includes("api")
  ) {
    return "Server";
  }
  if (
    normalized.includes("review") ||
    normalized.includes("security") ||
    normalized.includes("audit")
  ) {
    return "ShieldCheck";
  }
  if (normalized.includes("qa") || normalized.includes("test")) {
    return "CheckCircle";
  }
  if (
    normalized.includes("devops") ||
    normalized.includes("infra") ||
    normalized.includes("ops")
  ) {
    return "Terminal";
  }
  if (normalized.includes("data") || normalized.includes("db")) {
    return "Database";
  }
  if (normalized.includes("doc") || normalized.includes("writer")) {
    return "FileText";
  }
  if (normalized.includes("research") || normalized.includes("analyst")) {
    return "Search";
  }
  if (normalized.includes("design")) {
    return "Palette";
  }
  if (roleKind === "helper") return "Sparkles";
  return "Bot";
}

export function formatLocalTimeHHMM(
  timestampMs: number,
  options?: { readonly utc?: boolean },
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "";
  }
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const hours = options?.utc ? date.getUTCHours() : date.getHours();
  const minutes = options?.utc ? date.getUTCMinutes() : date.getMinutes();
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export function resolveBoardParticipantDisplay(
  agentId: string,
  roleId: string | null | undefined,
  agentDisplayMap?: BoardAgentDisplayMap | null,
  roleKind?: SwarmRoleKind | null,
): BoardParticipantDisplay {
  const cleanId = agentId.trim();
  const cleanRole = normalizeOptionalId(roleId);
  const mapped = agentDisplayMap?.get(cleanId);
  let label: string;
  let disambiguator: string | null;
  let fullLabel: string;

  if (mapped && typeof mapped === "object") {
    label = mapped.label;
    disambiguator = mapped.disambiguator;
    fullLabel = mapped.fullLabel;
  } else if (typeof mapped === "string" && mapped.trim().length > 0) {
    const trimmed = mapped.trim();
    label = trimmed;
    disambiguator = null;
    fullLabel = trimmed;
  } else if (cleanRole) {
    const shortTag = formatShortAgentIdTag(cleanId);
    label = cleanRole;
    disambiguator = shortTag;
    fullLabel = `${cleanRole} · ${shortTag}`;
  } else {
    const shortTag = formatShortAgentIdTag(cleanId);
    label = shortTag;
    disambiguator = null;
    fullLabel = shortTag;
  }

  return {
    agentId: cleanId,
    label,
    disambiguator,
    fullLabel,
    roleId: cleanRole,
    iconName: resolveSwarmRoleIconName(cleanRole, roleKind),
  };
}

/**
 * Normalizes board search input:
 * 1. Trims leading/trailing whitespace.
 * 2. Applies Unicode NFKC normalization.
 * 3. Collapses consecutive whitespace into a single space.
 * 4. Lowercases for case-insensitive literal matching.
 * 5. Clamps to `maxLength` (default 128) without splitting surrogate pairs.
 */
export function normalizeBoardSearchText(
  raw: string | null | undefined,
  maxLength = SWARM_BOARD_SEARCH_MAX_LENGTH,
): string {
  if (typeof raw !== "string" || maxLength <= 0) {
    return "";
  }
  const normalized = raw
    .trim()
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return normalized
    .slice(0, maxLength)
    .replace(/[\ud800-\udbff]$/, "")
    .trimEnd();
}

function normalizeSearchableDocument(parts: readonly (string | null | undefined)[]): string {
  const joined: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string") continue;
    const trimmed = part.trim();
    if (!trimmed) continue;
    joined.push(trimmed.normalize("NFKC").replace(/\s+/g, " ").toLowerCase());
  }
  return joined.join("\n");
}

function inferLegacyAudience(
  msg: WorkspaceSwarmMessageSummary,
  rootCommanderId?: string | null,
): BoardMessageAudience {
  if (normalizeOptionalId(msg.toAgentId)) return "direct";
  if (normalizeOptionalId(msg.toRoleId)) return "role";
  if (normalizeOptionalId(msg.toTaskId)) return "task";
  if (
    normalizeOptionalId(msg.taskId) ||
    msg.kind === "contract" ||
    hasNonEmptyContractMarker(msg)
  ) {
    return "scoped";
  }
  if (isLegacySwarmAnnouncementMessage(msg, rootCommanderId)) {
    return "announcement";
  }
  return "unknown";
}

export function buildBoardMessageIndex(
  messages: readonly WorkspaceSwarmMessageSummary[],
  messageRoutes?: readonly SwarmDashboardMessageRoute[] | null,
  tasks?: readonly BoardTask[] | null,
  agentDisplayMap?: BoardAgentDisplayMap | null,
  rootCommanderId?: string | null,
): BoardMessageIndex {
  const routesById = new Map<string, SwarmDashboardMessageRoute>();
  const hasRoutesPayload = Array.isArray(messageRoutes);
  if (hasRoutesPayload) {
    for (const route of messageRoutes) {
      const id = normalizeOptionalId(route.messageId);
      if (id && !routesById.has(id)) {
        routesById.set(id, route);
      }
    }
  }

  const knownTaskIds = new Set<string>();
  if (tasks) {
    for (const task of tasks) {
      const id = normalizeOptionalId(task.taskId);
      if (id) knownTaskIds.add(id);
    }
  }

  const entries: BoardMessageEntry[] = [];
  const byMessageId = new Map<string, BoardMessageEntry>();
  const byRevision = new Map<number, BoardMessageEntry>();
  const byTaskIdMutable = new Map<string, BoardMessageEntry[]>();
  const byMemberIdMutable = new Map<string, BoardMessageEntry[]>();

  let minRevision: number | null = null;
  let maxRevision: number | null = null;
  let routesDegraded = !hasRoutesPayload;

  const appendToListMap = (
    map: Map<string, BoardMessageEntry[]>,
    key: string,
    entry: BoardMessageEntry,
  ) => {
    const existing = map.get(key);
    if (existing) {
      existing.push(entry);
    } else {
      map.set(key, [entry]);
    }
  };

  for (const msg of messages) {
    const messageId = normalizeOptionalId(msg.messageId);
    if (!messageId || byMessageId.has(messageId)) {
      continue;
    }

    const route = routesById.get(messageId) ?? null;
    const routeDegraded = route === null;
    if (routeDegraded) {
      routesDegraded = true;
    }

    const messageRevision = getReviewRulingRevision(msg);
    const ruling = msg.ruling ?? null;
    const revision = parseBoardMessageRevision(
      messageId,
      messageRevision ?? (route ? route.revision : null),
    );
    const fromAgentId = msg.fromAgentId.trim();
    const fromRoleId = msg.fromRoleId.trim();
    const toRoleId = normalizeOptionalId(msg.toRoleId);
    const taskId = normalizeOptionalId(msg.taskId);
    const toTaskId = normalizeOptionalId(msg.toTaskId);

    const toAgentIds: string[] = [];
    const seenRecipients = new Set<string>();
    if (route) {
      for (const rawRecipient of route.toAgentIds) {
        const clean = normalizeOptionalId(rawRecipient);
        if (clean && !seenRecipients.has(clean)) {
          seenRecipients.add(clean);
          toAgentIds.push(clean);
        }
      }
    } else {
      const legacyRecipient = normalizeOptionalId(msg.toAgentId);
      if (legacyRecipient) {
        seenRecipients.add(legacyRecipient);
        toAgentIds.push(legacyRecipient);
      }
    }

    const audience: BoardMessageAudience = route
      ? route.audience
      : inferLegacyAudience(msg, rootCommanderId);
    const recipientCount = route ? route.recipientCount : toAgentIds.length;
    const recipientsTruncated = route ? route.recipientsTruncated : false;
    const contractKey = normalizeOptionalId(route?.contractKey ?? null);
    const contractVersion =
      contractKey !== null &&
      typeof route?.contractVersion === "number" &&
      Number.isSafeInteger(route.contractVersion) &&
      route.contractVersion >= 1
        ? route.contractVersion
        : null;

    const participantSet = new Set<string>();
    if (fromAgentId) participantSet.add(fromAgentId);
    for (const recipientId of toAgentIds) {
      participantSet.add(recipientId);
    }
    const participantAgentIds = [...participantSet];

    const taskSet = new Set<string>();
    if (taskId) taskSet.add(taskId);
    if (toTaskId) taskSet.add(toTaskId);
    const relatedTaskIds = [...taskSet];

    const isRedacted = isRedactedSwarmText(msg.body);

    const fromDisplay = resolveBoardParticipantDisplay(
      fromAgentId,
      fromRoleId,
      agentDisplayMap,
    );
    const recipientDisplays = toAgentIds.map((recipientId) =>
      resolveBoardParticipantDisplay(
        recipientId,
        toAgentIds.length === 1 ? toRoleId : null,
        agentDisplayMap,
      ),
    );

    // Redacted entries MUST NOT index body, contractKey/contractVersion, revision (#N),
    // sender/recipient labels, or task metadata.
    let searchableText = "";
    if (!isRedacted) {
      const searchableParts: (string | null)[] = [
        msg.body,
        fromDisplay.fullLabel,
        fromDisplay.label,
        fromDisplay.disambiguator,
        fromRoleId,
        toRoleId,
        taskId,
        toTaskId,
        contractKey,
        contractKey && contractVersion !== null
          ? `${contractKey}@v${contractVersion}`
          : null,
        revision !== null ? `#${revision}` : null,
      ];
      for (const recipientDisplay of recipientDisplays) {
        searchableParts.push(
          recipientDisplay.fullLabel,
          recipientDisplay.label,
          recipientDisplay.disambiguator,
        );
      }
      if (ruling) {
        const deciderDisplay = resolveBoardParticipantDisplay(
          ruling.decidedByAgentId,
          ruling.decidedByRoleId,
          agentDisplayMap,
        );
        searchableParts.push(
          ruling.reason,
          deciderDisplay.fullLabel,
          deciderDisplay.label,
          ruling.decidedByRoleId,
        );
      }
      searchableText = normalizeSearchableDocument(searchableParts);
    }

    const entry: BoardMessageEntry = {
      message: msg,
      messageId,
      kind: msg.kind,
      revision,
      messageRevision,
      ruling,
      fromAgentId,
      fromRoleId,
      toAgentIds,
      toRoleId,
      taskId,
      toTaskId,
      audience,
      recipientCount,
      recipientsTruncated,
      contractKey,
      contractVersion,
      createdAtMs: msg.createdAtMs,
      participantAgentIds,
      relatedTaskIds,
      isRedacted,
      routeDegraded,
      searchableText,
    };

    entries.push(entry);
    byMessageId.set(messageId, entry);
    if (revision !== null) {
      if (!byRevision.has(revision)) {
        byRevision.set(revision, entry);
      }
      if (minRevision === null || revision < minRevision) {
        minRevision = revision;
      }
      if (maxRevision === null || revision > maxRevision) {
        maxRevision = revision;
      }
    }
    for (const relatedTaskId of relatedTaskIds) {
      appendToListMap(byTaskIdMutable, relatedTaskId, entry);
    }
    for (const memberId of participantAgentIds) {
      appendToListMap(byMemberIdMutable, memberId, entry);
    }
  }

  return {
    entries,
    byMessageId,
    byRevision,
    byTaskId: byTaskIdMutable,
    byMemberId: byMemberIdMutable,
    knownTaskIds,
    minRevision,
    maxRevision,
    routesDegraded,
  };
}

function matchesBoardScope(
  entry: BoardMessageEntry,
  scope: BoardMessageScopeFilter,
): boolean {
  if (scope === "all") return true;
  if (scope === "announcement") return entry.audience === "announcement";
  if (scope === "direct") {
    return (
      entry.audience === "direct" ||
      entry.audience === "role" ||
      entry.audience === "task"
    );
  }
  // "ordinary": non-directed, non-announcement (task-scoped or legacy unknown)
  return entry.audience === "scoped" || entry.audience === "unknown";
}

function matchesNormalizedQuery(
  entry: BoardMessageEntry,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  if (entry.isRedacted) return false;
  return entry.searchableText.includes(normalizedQuery);
}

export function hasActiveBoardMessageFilter(
  filter: BoardMessageFilter | null | undefined,
): boolean {
  if (!filter) return false;
  if (normalizeBoardSearchText(filter.query).length > 0) return true;
  if (filter.kind && filter.kind !== "all") return true;
  if (normalizeOptionalId(filter.fromAgentId)) return true;
  if (normalizeOptionalId(filter.toAgentId)) return true;
  if (normalizeOptionalId(filter.participantAgentId)) return true;
  if (filter.participantAgentIds?.length) return true;
  if (normalizeOptionalId(filter.taskId)) return true;
  if (filter.scope && filter.scope !== "all") return true;
  if (normalizeOptionalId(filter.focusMemberId)) return true;
  return false;
}

export function filterBoardMessages(
  index: BoardMessageIndex,
  filter?: BoardMessageFilter | null,
): BoardMessageFilterResult {
  const normalizedQuery = normalizeBoardSearchText(filter?.query);
  const kind = filter?.kind ?? "all";
  const fromAgentId = normalizeOptionalId(filter?.fromAgentId);
  const toAgentId = normalizeOptionalId(filter?.toAgentId);
  const participantAgentId = normalizeOptionalId(filter?.participantAgentId);
  const participantAgentIds = filter?.participantAgentIds ?? [];
  const taskId = normalizeOptionalId(filter?.taskId);
  const scope = filter?.scope ?? "all";
  const focusMemberId = normalizeOptionalId(filter?.focusMemberId);

  const active =
    normalizedQuery.length > 0 ||
    kind !== "all" ||
    fromAgentId !== null ||
    toAgentId !== null ||
    participantAgentId !== null ||
    participantAgentIds.length > 0 ||
    taskId !== null ||
    scope !== "all" ||
    focusMemberId !== null;

  if (!active) {
    return {
      items: index.entries,
      totalCount: index.entries.length,
      matchedCount: index.entries.length,
      normalizedQuery,
      hasActiveFilter: false,
    };
  }

  const matched: BoardMessageEntry[] = [];
  for (const entry of index.entries) {
    if (kind !== "all" && (entry.kind as string) !== kind) {
      continue;
    }
    if (fromAgentId !== null && entry.fromAgentId !== fromAgentId) {
      continue;
    }
    if (toAgentId !== null && !entry.toAgentIds.includes(toAgentId)) {
      continue;
    }
    if (
      participantAgentId !== null &&
      !entry.participantAgentIds.includes(participantAgentId)
    ) {
      continue;
    }
    if (!matchesAnyMember(participantAgentIds, entry.participantAgentIds)) {
      continue;
    }
    if (
      taskId !== null &&
      entry.taskId !== taskId &&
      entry.toTaskId !== taskId
    ) {
      continue;
    }
    if (scope !== "all" && !matchesBoardScope(entry, scope)) {
      continue;
    }
    if (
      focusMemberId !== null &&
      !entry.participantAgentIds.includes(focusMemberId)
    ) {
      continue;
    }
    if (!matchesNormalizedQuery(entry, normalizedQuery)) {
      continue;
    }
    matched.push(entry);
  }

  return {
    items: matched,
    totalCount: index.entries.length,
    matchedCount: matched.length,
    normalizedQuery,
    hasActiveFilter: true,
  };
}

function isAsciiWordOrPathChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  ) {
    return true;
  }
  return ch === "#" || ch === "/" || ch === "\\";
}

function isAsciiWordOrDashChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 45
  );
}

function isDigitChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isWhitespaceChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return /\s/.test(ch);
}

const TRAILING_TASK_PUNCTUATION = new Set([
  ",",
  ".",
  ";",
  ":",
  "!",
  "?",
  ")",
  "]",
  "}",
  ">",
  '"',
  "'",
  "`",
  "，",
  "。",
  "；",
  "：",
  "！",
  "？",
  "）",
  "】",
  "」",
  "』",
  "、",
  "”",
  "’",
]);

function tryMatchMessageRefAt(
  text: string,
  pos: number,
): { readonly end: number; readonly revision: number } | null {
  if (text[pos] !== "#") return null;
  const prev = pos > 0 ? text[pos - 1] : undefined;
  if (isAsciiWordOrPathChar(prev)) {
    return null;
  }

  // Must start with [1-9] (no #0, no #01)
  const firstDigit = text[pos + 1];
  if (!firstDigit || firstDigit < "1" || firstDigit > "9") {
    return null;
  }

  let end = pos + 2;
  while (end < text.length && isDigitChar(text[end])) {
    end += 1;
  }

  // Right boundary: reject #24a, #24_x, #24-1, #24#25, #24.5
  const next = text[end];
  if (
    isAsciiWordOrDashChar(next) ||
    next === "#" ||
    (next === "." && isDigitChar(text[end + 1]))
  ) {
    return null;
  }

  const digits = text.slice(pos + 1, end);
  const revision = Number(digits);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    return null;
  }
  return { end, revision };
}

function tryMatchExplicitTaskRefAt(
  text: string,
  pos: number,
  knownTaskIds: ReadonlySet<string>,
): { readonly end: number; readonly taskId: string } | null {
  if (knownTaskIds.size === 0) return null;

  let afterPrefix = -1;
  const slice4 = text.slice(pos, pos + 4);
  if (slice4.toLowerCase() === "task") {
    const prev = pos > 0 ? text[pos - 1] : undefined;
    if (isAsciiWordOrDashChar(prev)) {
      return null;
    }
    let cursor = pos + 4;
    if (text[cursor] === ":" || text[cursor] === "：") {
      cursor += 1;
      while (cursor < text.length && text[cursor] === " ") {
        cursor += 1;
      }
      afterPrefix = cursor;
    } else if (text[cursor] === " ") {
      while (cursor < text.length && text[cursor] === " ") {
        cursor += 1;
      }
      afterPrefix = cursor;
    }
  } else if (text.startsWith("任务", pos)) {
    let cursor = pos + 2;
    if (text[cursor] === ":" || text[cursor] === "：") {
      cursor += 1;
      while (cursor < text.length && text[cursor] === " ") {
        cursor += 1;
      }
      afterPrefix = cursor;
    } else if (text[cursor] === " ") {
      while (cursor < text.length && text[cursor] === " ") {
        cursor += 1;
      }
      afterPrefix = cursor;
    }
  }

  if (afterPrefix < 0 || afterPrefix >= text.length) {
    return null;
  }

  // Collect contiguous non-whitespace token, then trim trailing punctuation
  // iteratively until a knownTaskId matches (preserving IDs that contain `.` or `-`).
  let tokenEnd = afterPrefix;
  while (tokenEnd < text.length && !isWhitespaceChar(text[tokenEnd])) {
    tokenEnd += 1;
  }
  let candidateEnd = tokenEnd;
  while (candidateEnd > afterPrefix) {
    const candidate = text.slice(afterPrefix, candidateEnd);
    if (knownTaskIds.has(candidate)) {
      return { end: candidateEnd, taskId: candidate };
    }
    const lastChar = text[candidateEnd - 1];
    if (lastChar && TRAILING_TASK_PUNCTUATION.has(lastChar)) {
      candidateEnd -= 1;
      continue;
    }
    break;
  }
  return null;
}

/**
 * Splits public message text into plain text, valid `#N` message references,
 * and explicit task references (`task:<id>`, `task <id>`, `任务:<id>`, `任务：<id>`,
 * `任务 <id>`) whose IDs exist in `knownTaskIds`.
 *
 * Invariant: `tokens.map((t) => t.raw).join("") === text`.
 */
export function tokenizeBoardReferences(
  text: string,
  knownTaskIds?: ReadonlySet<string> | readonly string[] | null,
): readonly BoardReferenceToken[] {
  if (!text) return [];
  const taskIdSet: ReadonlySet<string> =
    knownTaskIds instanceof Set
      ? knownTaskIds
      : Array.isArray(knownTaskIds)
        ? new Set(knownTaskIds)
        : new Set<string>();

  const tokens: BoardReferenceToken[] = [];
  let textStart = 0;
  let pos = 0;

  const flushText = (end: number) => {
    if (end <= textStart) return;
    const raw = text.slice(textStart, end);
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === "text") {
      tokens[tokens.length - 1] = { kind: "text", raw: prev.raw + raw };
    } else {
      tokens.push({ kind: "text", raw });
    }
  };

  while (pos < text.length) {
    const ch = text[pos];
    if (ch === "#") {
      const msgMatch = tryMatchMessageRefAt(text, pos);
      if (msgMatch) {
        flushText(pos);
        tokens.push({
          kind: "message",
          raw: text.slice(pos, msgMatch.end),
          revision: msgMatch.revision,
        });
        pos = msgMatch.end;
        textStart = pos;
        continue;
      }
    } else if (
      taskIdSet.size > 0 &&
      (ch === "t" || ch === "T" || ch === "任")
    ) {
      const taskMatch = tryMatchExplicitTaskRefAt(text, pos, taskIdSet);
      if (taskMatch) {
        flushText(pos);
        tokens.push({
          kind: "task",
          raw: text.slice(pos, taskMatch.end),
          taskId: taskMatch.taskId,
        });
        pos = taskMatch.end;
        textStart = pos;
        continue;
      }
    }
    pos += 1;
  }

  flushText(text.length);
  return tokens;
}

function findOutOfWindowActivityClue(
  params: { readonly revision?: number | null; readonly messageId?: string | null },
  events?: readonly SwarmEvent[] | null,
): BoardOutOfWindowActivityClue | null {
  if (!events || events.length === 0) return null;
  const targetMessageId = normalizeOptionalId(params.messageId);
  const targetRevision =
    typeof params.revision === "number" &&
    Number.isSafeInteger(params.revision) &&
    params.revision >= 1
      ? params.revision
      : null;

  for (const ev of events) {
    if (ev.kind !== "message_posted") continue;
    const evMessageId = normalizeOptionalId(ev.messageId);
    const evRevision =
      parseBoardMessageRevision(evMessageId ?? "", null) ??
      (Number.isSafeInteger(ev.revision) && ev.revision >= 1
        ? ev.revision
        : null);

    const matchesById =
      targetMessageId !== null && evMessageId === targetMessageId;
    const matchesByRev =
      targetRevision !== null &&
      (evRevision === targetRevision || ev.revision === targetRevision);

    if (matchesById || matchesByRev) {
      return {
        seq: ev.seq,
        revision: ev.revision,
        messageId: evMessageId,
        taskId: normalizeOptionalId(ev.taskId),
        toTaskId: normalizeOptionalId(ev.toTaskId),
        actorAgentId: normalizeOptionalId(ev.actorAgentId),
        summary: ev.summary ?? null,
        atMs: ev.atMs,
      };
    }
  }
  return null;
}

export function resolveBoardReference(
  ref: BoardReferenceInput,
  index: BoardMessageIndex,
  events?: readonly SwarmEvent[] | null,
): BoardReferenceResolution {
  if (ref.kind === "task") {
    const taskId = ref.taskId.trim();
    return {
      kind: "task",
      status: index.knownTaskIds.has(taskId) ? "found" : "not_found",
      taskId,
    };
  }

  if (ref.kind === "message") {
    if (!Number.isSafeInteger(ref.revision) || ref.revision < 1) {
      return {
        kind: "message",
        status: "invalid",
        revision: null,
        messageId: null,
        entry: null,
        activityEvent: null,
      };
    }
    const entry = index.byRevision.get(ref.revision);
    if (entry) {
      return {
        kind: "message",
        status: "found",
        revision: entry.revision,
        messageId: entry.messageId,
        entry,
        activityEvent: null,
      };
    }
    const clue = findOutOfWindowActivityClue({ revision: ref.revision }, events);
    return {
      kind: "message",
      status: "out-of-window",
      revision: ref.revision,
      messageId: clue?.messageId ?? `message-${ref.revision}`,
      entry: null,
      activityEvent: clue,
    };
  }

  // ref.kind === "messageId"
  const messageId = normalizeOptionalId(ref.messageId);
  if (!messageId) {
    return {
      kind: "message",
      status: "invalid",
      revision: null,
      messageId: null,
      entry: null,
      activityEvent: null,
    };
  }
  const entry = index.byMessageId.get(messageId);
  if (entry) {
    return {
      kind: "message",
      status: "found",
      revision: entry.revision,
      messageId: entry.messageId,
      entry,
      activityEvent: null,
    };
  }
  const parsedRev = parseBoardMessageRevision(messageId, null);
  const clue = findOutOfWindowActivityClue(
    { messageId, revision: parsedRev },
    events,
  );
  return {
    kind: "message",
    status: "out-of-window",
    revision: parsedRev,
    messageId,
    entry: null,
    activityEvent: clue,
  };
}

/**
 * Resolves a jump to a message (`#N` or `messageId`) against the current Board
 * filter. If the message is in the recent window but hidden by active filters,
 * computes the minimal set of conflicting filter fields to clear while
 * returning `previousFilter` so the UI can restore filters in one click.
 */
export function resolveBoardJump(
  target: BoardJumpTarget,
  currentFilter: BoardMessageFilter | null | undefined,
  index: BoardMessageIndex,
  events?: readonly SwarmEvent[] | null,
): BoardJumpResolution {
  const baseFilter: BoardMessageFilter = {
    ...DEFAULT_BOARD_MESSAGE_FILTER,
    ...(currentFilter ?? {}),
  };

  const resolved = resolveBoardReference(target, index, events);
  if (resolved.kind !== "message") {
    return {
      status: "invalid",
      targetMessageId: null,
      targetRevision: null,
      entry: null,
      clearedFilterKeys: [],
      nextFilter: baseFilter,
      previousFilter: null,
      activityEvent: null,
    };
  }

  if (resolved.status === "invalid") {
    return {
      status: "invalid",
      targetMessageId: null,
      targetRevision: null,
      entry: null,
      clearedFilterKeys: [],
      nextFilter: baseFilter,
      previousFilter: null,
      activityEvent: null,
    };
  }

  if (resolved.status === "out-of-window") {
    return {
      status: "out-of-window",
      targetMessageId: resolved.messageId,
      targetRevision: resolved.revision,
      entry: null,
      clearedFilterKeys: [],
      nextFilter: baseFilter,
      previousFilter: null,
      activityEvent: resolved.activityEvent,
    };
  }

  const entry = resolved.entry;
  if (entry.isRedacted) {
    return {
      status: "blocked",
      targetMessageId: entry.messageId,
      targetRevision: entry.revision,
      entry: null,
      clearedFilterKeys: [],
      nextFilter: baseFilter,
      previousFilter: null,
      activityEvent: null,
    };
  }
  const clearedFilterKeys: BoardMessageFilterKey[] = [];
  let nextFilter: BoardMessageFilter = baseFilter;

  const normalizedQuery = normalizeBoardSearchText(baseFilter.query);
  if (normalizedQuery && !matchesNormalizedQuery(entry, normalizedQuery)) {
    clearedFilterKeys.push("query");
    nextFilter = { ...nextFilter, query: "" };
  }

  if (
    baseFilter.kind &&
    baseFilter.kind !== "all" &&
    (entry.kind as string) !== baseFilter.kind
  ) {
    clearedFilterKeys.push("kind");
    nextFilter = { ...nextFilter, kind: "all" };
  }

  const fromAgentId = normalizeOptionalId(baseFilter.fromAgentId);
  if (fromAgentId !== null && entry.fromAgentId !== fromAgentId) {
    clearedFilterKeys.push("fromAgentId");
    nextFilter = { ...nextFilter, fromAgentId: null };
  }

  const toAgentId = normalizeOptionalId(baseFilter.toAgentId);
  if (toAgentId !== null && !entry.toAgentIds.includes(toAgentId)) {
    clearedFilterKeys.push("toAgentId");
    nextFilter = { ...nextFilter, toAgentId: null };
  }

  const participantAgentId = normalizeOptionalId(baseFilter.participantAgentId);
  if (
    participantAgentId !== null &&
    !entry.participantAgentIds.includes(participantAgentId)
  ) {
    clearedFilterKeys.push("participantAgentId");
    nextFilter = { ...nextFilter, participantAgentId: null };
  }

  if (!matchesAnyMember(baseFilter.participantAgentIds, entry.participantAgentIds)) {
    clearedFilterKeys.push("participantAgentIds");
    nextFilter = { ...nextFilter, participantAgentIds: null };
  }

  const taskId = normalizeOptionalId(baseFilter.taskId);
  if (
    taskId !== null &&
    entry.taskId !== taskId &&
    entry.toTaskId !== taskId
  ) {
    clearedFilterKeys.push("taskId");
    nextFilter = { ...nextFilter, taskId: null };
  }

  if (
    baseFilter.scope &&
    baseFilter.scope !== "all" &&
    !matchesBoardScope(entry, baseFilter.scope)
  ) {
    clearedFilterKeys.push("scope");
    nextFilter = { ...nextFilter, scope: "all" };
  }

  const focusMemberId = normalizeOptionalId(baseFilter.focusMemberId);
  if (
    focusMemberId !== null &&
    !entry.participantAgentIds.includes(focusMemberId)
  ) {
    clearedFilterKeys.push("focusMemberId");
    nextFilter = { ...nextFilter, focusMemberId: null };
  }

  if (clearedFilterKeys.length === 0) {
    return {
      status: "visible",
      targetMessageId: entry.messageId,
      targetRevision: entry.revision,
      entry,
      clearedFilterKeys: [],
      nextFilter: baseFilter,
      previousFilter: null,
      activityEvent: null,
    };
  }

  return {
    status: "unfiltered",
    targetMessageId: entry.messageId,
    targetRevision: entry.revision,
    entry,
    clearedFilterKeys,
    nextFilter,
    previousFilter: { ...baseFilter },
    activityEvent: null,
  };
}

export function buildBoardMessagePresentation(
  entry: BoardMessageEntry,
  options?: BoardMessagePresentationOptions,
): BoardMessagePresentation {
  const agentDisplayMap = options?.agentDisplayMap ?? null;
  const roleKindByAgentId = options?.roleKindByAgentId ?? null;
  const collapsedLimit = Math.max(
    1,
    Math.trunc(
      options?.collapsedRecipientLimit ??
        SWARM_BOARD_DEFAULT_COLLAPSED_RECIPIENT_LIMIT,
    ),
  );
  const formatTime = options?.formatTime ?? formatLocalTimeHHMM;

  const from = resolveBoardParticipantDisplay(
    entry.fromAgentId,
    entry.fromRoleId,
    agentDisplayMap,
    roleKindByAgentId?.get(entry.fromAgentId) ?? null,
  );

  const recipients = entry.toAgentIds.map((recipientId) =>
    resolveBoardParticipantDisplay(
      recipientId,
      entry.toAgentIds.length === 1 ? entry.toRoleId : null,
      agentDisplayMap,
      roleKindByAgentId?.get(recipientId) ?? null,
    ),
  );

  const visibleRecipients = recipients.slice(0, collapsedLimit);
  const totalRecipientCount = Math.max(entry.recipientCount, recipients.length);
  const hiddenRecipientCount = Math.max(
    0,
    totalRecipientCount - visibleRecipients.length,
  );
  const truncatedRecipientCount = Math.max(
    0,
    totalRecipientCount - recipients.length,
  );

  const numberLabel = entry.revision !== null ? `#${entry.revision}` : null;
  const fallbackIdLabel =
    numberLabel ?? formatBoardMessageShortId(entry.messageId);

  const ruling: BoardMessageRulingPresentation | null = entry.ruling
    ? {
        ...entry.ruling,
        decidedBy: resolveBoardParticipantDisplay(
          entry.ruling.decidedByAgentId,
          entry.ruling.decidedByRoleId,
          agentDisplayMap,
          roleKindByAgentId?.get(entry.ruling.decidedByAgentId) ?? null,
        ),
        decidedTimeLabel: formatTime(entry.ruling.decidedAtMs),
      }
    : null;
  const structurallyRulable = canRuleBoardMessage(
    entry.message,
    options?.rootCommanderId,
  );
  const canRule = structurallyRulable && options?.canRuleFindings !== false;
  const showRulingStatus = ruling !== null || structurallyRulable;

  return {
    messageId: entry.messageId,
    kind: entry.kind,
    revision: entry.revision,
    hasReviewRevision: entry.messageRevision !== null,
    ruling,
    canRule,
    showRulingStatus,
    numberLabel,
    fallbackIdLabel,
    canReferenceByNumber: entry.revision !== null,
    timeLabel: formatTime(entry.createdAtMs),
    createdAtMs: entry.createdAtMs,
    from,
    recipients,
    visibleRecipients,
    hiddenRecipientCount,
    totalRecipientCount,
    recipientsTruncated: entry.recipientsTruncated || truncatedRecipientCount > 0,
    truncatedRecipientCount,
    toRoleId: entry.toRoleId,
    audience: entry.audience,
    isAnnouncement: entry.audience === "announcement",
    isBlocker: entry.kind === "blocker",
    isContract: entry.kind === "contract",
    sourceTaskId: entry.taskId,
    targetTaskId: entry.toTaskId,
    contractKey: entry.contractKey,
    contractVersion: entry.contractVersion,
    isRedacted: entry.isRedacted,
    displayBody: entry.isRedacted ? null : entry.message.body,
    isLongBody: isLongBody(entry.message.body),
    routeDegraded: entry.routeDegraded,
  };
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * Lists everyone with a seat in a collaborative task, submitted seats included,
 * as options for the participant filter. Sorted by role, then agent ID.
 */
export function listBoardCollaborators(
  tasks: readonly BoardTask[] | null | undefined,
  agentDisplayMap?: BoardAgentDisplayMap | null,
): readonly BoardCollaborator[] {
  const members = new Map<string, { roleId: string; taskIds: Set<string> }>();
  for (const task of tasks ?? []) {
    if (task.claimMode !== "collaborative") continue;
    for (const { agentId, roleId } of task.participants ?? []) {
      const member = members.get(agentId) ?? { roleId, taskIds: new Set() };
      member.taskIds.add(task.taskId);
      members.set(agentId, member);
    }
  }
  return [...members]
    .map(([agentId, { roleId, taskIds }]) => ({
      ...resolveBoardParticipantDisplay(agentId, roleId, agentDisplayMap),
      taskIds: [...taskIds],
    }))
    .sort(
      (a, b) =>
        compareText(a.roleId ?? "", b.roleId ?? "") ||
        compareText(a.agentId, b.agentId),
    );
}

/**
 * Groups file claims by claim ID, workspace, and path. Each isolated workspace has
 * its own copy of a file, so the same path can be listed more than once.
 */
export function buildBoardFileOccupancy(
  fileClaims: readonly WorkspaceSwarmFileClaimSummary[] | null | undefined,
  agentDisplayMap?: BoardAgentDisplayMap | null,
): readonly BoardFileOccupancy[] {
  const rows = new Map<string, BoardFileOccupancy>();
  for (const claim of fileClaims ?? []) {
    const { claimId, taskId, ownerAgentId, ownerRoleId, workspaceId, path } = claim;
    // Without the worker pool there is no claim ID, so the task and owner stand in for it.
    const key = JSON.stringify([claimId ?? [taskId, ownerAgentId], workspaceId, path]);
    const known = rows.get(key);
    if (known && known.claimedAtMs >= claim.claimedAtMs) continue;
    rows.set(key, {
      ...claim,
      key,
      holder: resolveBoardParticipantDisplay(ownerAgentId, ownerRoleId, agentDisplayMap),
    });
  }
  return [...rows.values()];
}

/** Counts the files a task holds separately from the seats taken in it. */
export function buildBoardTaskCounts(
  task: BoardTask,
  fileClaims?: readonly WorkspaceSwarmFileClaimSummary[] | null,
): BoardTaskCounts {
  const collaboration = buildSwarmTaskCollaboration(task);
  return {
    claimCount:
      task.claimCount ??
      fileClaims?.filter((claim) => claim.taskId === task.taskId).length ??
      null,
    participantCount: collaboration?.participantCount ?? null,
    submittedCount: collaboration?.submittedCount ?? null,
  };
}

/** Applies the participant filter to held files. An empty selection keeps them all. */
export function filterBoardFileOccupancy(
  rows: readonly BoardFileOccupancy[],
  participantAgentIds: readonly string[] | null | undefined,
): readonly BoardFileOccupancy[] {
  return rows.filter((row) => matchesAnyMember(participantAgentIds, [row.ownerAgentId]));
}

/** Applies the participant filter to activity. An empty selection keeps it all. */
export function filterBoardActivity(
  events: readonly SwarmEvent[],
  participantAgentIds: readonly string[] | null | undefined,
): readonly SwarmEvent[] {
  return events.filter((event) =>
    matchesAnyMember(participantAgentIds, [
      event.actorAgentId,
      event.ownerAgentId,
      event.previousOwnerAgentId,
      event.targetAgentId,
    ]),
  );
}

const CLAIM_STATUSES: Readonly<Record<SwarmTaskParticipantSummary["status"], true>> = {
  claimed: true,
  in_progress: true,
  blocked: true,
  submitted: true,
  failed: true,
  revoked: true,
};

const WORKER_STATES: Readonly<Record<SwarmPoolWorkerSummary["state"] | "removed", true>> = {
  provisioning: true,
  opening: true,
  idle: true,
  assigned: true,
  working: true,
  blocked: true,
  paused: true,
  retiring: true,
  retired: true,
  unknown: true,
  removed: true,
};

/** Events carry these as free text, which can be redacted or come from a newer server. */
function isKnown<Value extends string>(
  known: Readonly<Record<Value, true>>,
  value: string | undefined,
): value is Value {
  return value !== undefined && known[value as Value] === true;
}

interface BoardWorkerIdentity {
  readonly agentId: string | null;
  readonly roleId: string | null;
}

/** Finds pool workers by worker ID or agent ID. Later sources know more, so they win. */
function indexBoardWorkers(
  events: readonly SwarmEvent[],
  context: BoardActivityContext | null | undefined,
): ReadonlyMap<string, BoardWorkerIdentity> {
  const workers = new Map<string, BoardWorkerIdentity>();
  const add = (workerId: string, agentId: string | null, roleId: string | null) => {
    workers.set(workerId, { agentId, roleId });
    if (agentId) workers.set(agentId, { agentId, roleId });
  };
  // A removed worker is gone from the snapshot and only appears in its own events.
  for (const { workerId, ownerAgentId } of events) {
    if (workerId && ownerAgentId) add(workerId, ownerAgentId, null);
  }
  for (const task of context?.tasks ?? []) {
    for (const seat of task.participants ?? []) add(seat.workerId, seat.agentId, seat.roleId);
  }
  for (const worker of context?.workerSummaries ?? []) {
    add(worker.workerId, worker.agentId, worker.roleId);
  }
  return workers;
}

/**
 * Explains worker pool events, keyed by event `seq`. An event without a note, such as
 * any from before v0.22.0, renders as it did. Pass the unfiltered list, because a
 * handoff is recognized from two events.
 */
export function buildBoardActivityNotes(
  events: readonly SwarmEvent[] | null | undefined,
  context?: BoardActivityContext | null,
): ReadonlyMap<number, BoardActivityNote> {
  const allEvents = events ?? [];
  const workers = indexBoardWorkers(allEvents, context);
  const awaitingTaskIds = new Set(
    (context?.tasks ?? [])
      .filter((task) => task.pendingReason === "waiting_approval")
      .map((task) => task.taskId),
  );
  // One commit has one revision, and a worker submits at most one task in it.
  const commitKey = ({ revision, workerId }: SwarmEvent) =>
    JSON.stringify([revision, workerId]);
  const submittedTaskIds = new Map<string, string>();
  for (const event of allEvents) {
    const { kind, summary, taskId, workerId } = event;
    if (kind === "participant_changed" && summary === "submitted" && taskId && workerId) {
      submittedTaskIds.set(commitKey(event), taskId);
    }
  }

  function describe(id: string, roleId?: string | null): SwarmAgentDisplayParts {
    const { label, disambiguator, fullLabel } = resolveBoardParticipantDisplay(
      id,
      roleId,
      context?.agentDisplayMap,
    );
    return { label, disambiguator, fullLabel };
  }

  function describeWorker({ workerId = "", ownerAgentId }: SwarmEvent) {
    const known = workers.get(workerId) ?? workers.get(ownerAgentId ?? "");
    // A worker exists before its agent does, so its own ID is the last resort.
    return describe(ownerAgentId ?? known?.agentId ?? workerId, known?.roleId);
  }

  function explain(event: SwarmEvent): BoardActivityNote | null {
    const { taskId, actorAgentId, actorRoleId, summary } = event;
    switch (event.kind) {
      case "task_created":
        if (!taskId || !actorAgentId || !workers.has(actorAgentId)) return null;
        return {
          kind: "worker_post",
          worker: describe(actorAgentId, actorRoleId),
          taskId,
          awaitingApproval: awaitingTaskIds.has(taskId),
        };
      case "participant_changed": {
        if (!taskId || !isKnown(CLAIM_STATUSES, summary)) return null;
        const worker = describeWorker(event);
        const fromTaskId =
          summary === "claimed" ? submittedTaskIds.get(commitKey(event)) : undefined;
        return fromTaskId && fromTaskId !== taskId
          ? { kind: "handoff", worker, fromTaskId, toTaskId: taskId }
          : { kind: "claim", worker, taskId, status: summary };
      }
      case "worker_changed":
        if (!isKnown(WORKER_STATES, summary)) return null;
        return {
          kind: "worker_state",
          worker: describeWorker(event),
          state: summary,
          taskId: taskId ?? null,
        };
      case "pool_changed":
        return {
          kind: "pool",
          actor: actorAgentId ? describe(actorAgentId, actorRoleId) : null,
        };
      default:
        return null;
    }
  }

  const notes = new Map<number, BoardActivityNote>();
  for (const event of allEvents) {
    const note = explain(event);
    if (note) notes.set(event.seq, note);
  }
  return notes;
}
