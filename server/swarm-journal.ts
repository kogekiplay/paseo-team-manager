import { createHash } from "node:crypto";
import {
  compactSwarmBoard, compactSwarmSettlement, MAX_SWARM_SNAPSHOT_BYTES, pruneSwarmPoolReceipts,
  sanitizeSwarmText, swarmSettlementReserve, SWARM_SNAPSHOT_SOFT_BYTES, type SwarmBoard,
} from "../shared/swarm-board.ts";
import { isSafeSwarmPublicText, sanitizeSwarmPublicSummary } from "../shared/swarm-plan.ts";
import {
  MAX_SWARM_EVENTS, MAX_SWARM_EVENT_BYTES, MAX_SWARM_EVENT_SUMMARY_CHARS,
  SwarmEventIdSchema, SwarmEventQuerySchema, SwarmEventSchema,
  type SwarmEvent, type SwarmEventDraft, type SwarmEventQuery, type SwarmJournal,
} from "../shared/swarm-events.ts";

export {
  MAX_SWARM_EVENTS, MAX_SWARM_EVENT_BYTES, MAX_SWARM_EVENT_SUMMARY_CHARS, DEFAULT_SWARM_EVENT_PAGE, MAX_SWARM_EVENT_PAGE,
  type SwarmEvent, type SwarmEventDraft, type SwarmEventKind, type SwarmEventQuery, type SwarmJournal,
} from "../shared/swarm-events.ts";

export interface SwarmCommitContext {
  actorAgentId?: string;
  actorRoleId?: string;
  action?: string;
  operationId?: string;
  atMs: number;
  explicitEvents?: readonly SwarmEventDraft[];
}
export interface JournalRoot {
  serverId: string;
  rootCommanderId: string;
  runGeneration: number;
  board: SwarmBoard | { runId: string; revision: number };
  journal?: SwarmJournal;
}
export type DeriveSwarmEvents<T extends JournalRoot> =
  (previous: T | null, candidate: T, context: SwarmCommitContext) => readonly SwarmEventDraft[];

export function readSwarmJournal(root: Pick<JournalRoot, "journal"> | null): SwarmJournal {
  return root?.journal ?? { seq: 0, evictedThroughSeq: 0, events: [] };
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Account for UTF-8, commas and changes in the number of digits in evictedThroughSeq.
function trimJournal(journal: SwarmJournal, budget: number): SwarmJournal | null {
  const { events } = journal;
  const emptyBytes = bytes({ ...journal, events: [], evictedThroughSeq: 0 }) - 1;
  let start = Math.max(0, events.length - MAX_SWARM_EVENTS);
  let through = start ? events[start - 1].seq : journal.evictedThroughSeq;
  const sizes = events.slice(start).map(event => bytes(event) + 1);
  let size = sizes.reduce((sum, length) => sum + length, 0);
  for (const length of sizes) {
    if (emptyBytes + String(through).length + size - 1 <= budget) break;
    size -= length;
    through = events[start++].seq;
  }
  if (emptyBytes + String(through).length > budget) return null;
  return { ...journal, evictedThroughSeq: through, events: events.slice(start) };
}

export function appendSwarmEvents(
  journal: SwarmJournal, revision: number, atMs: number, drafts: readonly SwarmEventDraft[],
): SwarmJournal {
  let seq = journal.seq;
  const events = [...journal.events];
  for (const draft of drafts) {
    const event = { ...draft, seq: ++seq, revision, atMs };
    if (event.summary) {
      if (event.kind === "peer_wake") event.summary = sanitizeSwarmPublicSummary(event.summary);
      else event.summary = isSafeSwarmPublicText(event.summary)
        ? sanitizeSwarmText(event.summary, MAX_SWARM_EVENT_SUMMARY_CHARS).trim() : "[REDACTED]";
    }
    const parsed = SwarmEventSchema.safeParse(event);
    if (!parsed.success) throw new TypeError("INVALID_SWARM_EVENT");
    events.push(Object.freeze(parsed.data));
  }
  const trimmed = trimJournal({ ...journal, seq, events }, MAX_SWARM_EVENT_BYTES);
  if (!trimmed) throw new RangeError("SNAPSHOT_TOO_LARGE");
  return trimmed;
}

export type JournalCommit<T extends JournalRoot> =
  | { ok: true; state: T & { journal: SwarmJournal } }
  | { ok: false; code: "SNAPSHOT_TOO_LARGE" };

export function fitSwarmSnapshot<T extends JournalRoot>(
  root: T, journal: SwarmJournal, previous?: JournalRoot | null,
): JournalCommit<T> {
  let board = root.board;
  if ("tasks" in board && board.poolOperationDigests) board = pruneSwarmPoolReceipts(board);
  const overhead = () => bytes({ ...root, board, journal: null }) - 4;
  let room = MAX_SWARM_SNAPSHOT_BYTES - overhead();
  if ("tasks" in board && room < MAX_SWARM_SNAPSHOT_BYTES - SWARM_SNAPSHOT_SOFT_BYTES + MAX_SWARM_EVENT_BYTES) {
    const compact = compactSwarmBoard(board, MAX_SWARM_SNAPSHOT_BYTES - room + bytes(journal));
    if (compact !== board) {
      board = compact;
      room = MAX_SWARM_SNAPSHOT_BYTES - overhead();
    }
    let reserve = swarmSettlementReserve(compact);
    const minimum = bytes({ ...journal, events: [], evictedThroughSeq: journal.seq });
    if (room < minimum + reserve && previous && "tasks" in previous.board) {
      const settled = compactSwarmSettlement(previous.board, compact);
      if (settled !== compact) {
        board = settled;
        room = MAX_SWARM_SNAPSHOT_BYTES - overhead();
        // Older snapshots could fill the space now reserved for outstanding
        // workers. Allow a net release to drain them within the hard limit.
        if (swarmSettlementReserve(previous.board) > reserve) reserve = Math.min(reserve, Math.max(0, room - minimum));
      }
    }
    room -= reserve;
  }
  const trimmed = trimJournal(journal, Math.min(MAX_SWARM_EVENT_BYTES, room));
  if (!trimmed) return { ok: false, code: "SNAPSHOT_TOO_LARGE" };
  return { ok: true, state: { ...root, board, journal: trimmed } };
}

function projectEventIds(draft: SwarmEventDraft) {
  const projected = { ...draft };
  for (const field of ["actorAgentId", "actorRoleId", "taskId", "ownerAgentId", "previousOwnerAgentId",
    "contractKey", "messageId", "toTaskId", "conflictTaskId", "targetAgentId", "targetRoleId",
    "claimId", "workerId", "slotId"] as const) {
    const value = draft[field];
    if (value !== undefined && !SwarmEventIdSchema.safeParse(value).success) {
      // Historical identifiers can contain private host paths. Keep a stable reference across events.
      projected[field] = "legacy-" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
    }
  }
  return projected;
}

// The injected derivation owns the merge with explicitEvents. Restores pass the published state
// as previous and an explicit binding_reverted draft, never the older snapshot's journal.
export function prepareSwarmJournalCommit<T extends JournalRoot>(
  previous: T | null, candidate: T, context: SwarmCommitContext, derive?: DeriveSwarmEvents<T>,
): JournalCommit<T> {
  const prior = previous && previous.serverId === candidate.serverId
    && previous.rootCommanderId === candidate.rootCommanderId && previous.runGeneration === candidate.runGeneration
    && previous.board.runId === candidate.board.runId ? previous : null;
  const drafts = derive ? derive(prior, candidate, context) : context.explicitEvents ?? [];
  const journal = appendSwarmEvents(readSwarmJournal(prior), candidate.board.revision, context.atMs, drafts.map(projectEventIds));
  return fitSwarmSnapshot(candidate, journal, prior);
}

export interface JournalWarning {
  kind: NonNullable<SwarmEvent["warningKind"]>;
  severity: NonNullable<SwarmEvent["severity"]>;
  taskId?: string;
  agentId?: string;
  dispatchId?: string;
  claimId?: string;
  workerId?: string;
  workerEpoch?: number;
  slotId?: string;
}

function warningEdges(warnings: readonly JournalWarning[]) {
  return new Map(warnings.map(warning => {
    const { kind, taskId, agentId, dispatchId, severity, claimId, workerId, workerEpoch, slotId } = warning;
    // Preserve the v0.21 signature byte for byte on restart.
    const key = [kind, taskId, agentId, dispatchId, severity];
    const identity = claimId || workerId || workerEpoch || slotId ? [...key, claimId, workerId, workerEpoch, slotId] : key;
    return [JSON.stringify(identity), warning];
  }));
}

export function watchdogSignature(warnings: readonly JournalWarning[]): string | undefined {
  if (!warnings.length) return undefined;
  return createHash("sha256").update(JSON.stringify([...warningEdges(warnings).keys()].sort())).digest("hex");
}

// Pass the last *committed* warning set. A signature alone is enough for identical sets on restart.
// This pure path emits no store notifications. The caller skips watchdog evaluation for journalOnly writes.
export function prepareWatchdogJournalCommit<T extends JournalRoot>(
  root: T, warnings: readonly JournalWarning[], atMs: number, previousWarnings: readonly JournalWarning[] = [],
) {
  const journal = readSwarmJournal(root);
  const signature = watchdogSignature(warnings);
  if (signature === journal.watchdogSignature) return null;
  const prior = warningEdges(watchdogSignature(previousWarnings) === journal.watchdogSignature ? previousWarnings : []);
  const drafts: SwarmEventDraft[] = [];
  for (const [key, warning] of warningEdges(warnings)) {
    if (prior.has(key)) continue;
    const { kind, severity, taskId, agentId, claimId, workerId, slotId } = warning;
    drafts.push(projectEventIds({ kind: "watchdog_flagged", warningKind: kind, severity,
      ...(taskId && { taskId }), ...(agentId && { ownerAgentId: agentId }),
      ...(claimId && { claimId }), ...(workerId && { workerId }), ...(slotId && { slotId }) }));
  }
  const next = appendSwarmEvents(journal, root.board.revision, atMs, drafts);
  if (signature) next.watchdogSignature = signature;
  else delete next.watchdogSignature;
  return { ...fitSwarmSnapshot(root, next), journalOnly: true as const };
}



export function readSwarmEvents(
  root: JournalRoot, query: SwarmEventQuery = {}, visible: (event: SwarmEvent) => boolean = () => true,
) {
  const { afterSeq, beforeSeq, taskId, kind, limit } = SwarmEventQuerySchema.parse(query);
  const { seq, evictedThroughSeq, events } = readSwarmJournal(root);
  const needsResync = afterSeq !== undefined && (afterSeq < evictedThroughSeq || afterSeq > seq);
  const matches = needsResync ? [] : events.filter(event =>
    (afterSeq === undefined || event.seq > afterSeq) && (beforeSeq === undefined || event.seq < beforeSeq)
    && visible(event) && (!taskId || event.taskId === taskId) && (!kind || event.kind === kind));
  const forward = afterSeq !== undefined;
  const page = forward ? matches.slice(0, limit) : matches.slice(-limit);
  const hasMore = matches.length > limit;
  return {
    ok: true, runId: root.board.runId, generation: root.runGeneration, revision: root.board.revision,
    eventSeq: seq, evictedThroughSeq, events: page, needsResync, hasMore,
    nextAfterSeq: forward && page.length === limit ? page[page.length - 1].seq : seq,
    nextBeforeSeq: !forward && hasMore ? page[0].seq : null,
  };
}
