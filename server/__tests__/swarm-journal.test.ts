import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendSwarmEvents, fitSwarmSnapshot, MAX_SWARM_EVENT_BYTES, prepareSwarmJournalCommit,
  prepareWatchdogJournalCommit, readSwarmEvents, readSwarmJournal, watchdogSignature,
  type JournalRoot, type SwarmEventDraft, type JournalWarning,
} from "../swarm-journal.ts";

const root: JournalRoot = {
  serverId: "server", rootCommanderId: "chief", runGeneration: 1, board: { runId: "run", revision: 5 },
};
const drafts: SwarmEventDraft[] = [
  { kind: "contract_updated", contractKey: "api", contractVersion: 1 },
  { kind: "message_posted", messageId: "message-5", taskId: "task" },
];
const empty = readSwarmJournal(root);

test("one revision can publish multiple events and replay, compensate and change run without cursor collisions", () => {
  assert.deepEqual(empty, { seq: 0, events: [], evictedThroughSeq: 0 });
  assert.ok(!("journal" in root));
  const result = prepareSwarmJournalCommit(root, root, { atMs: 10, operationId: "secret" }, () => drafts);
  assert.ok(result.ok);
  const { state } = result;
  assert.deepEqual(state.journal.events.map(({ seq, revision }) => [seq, revision]), [[1, 5], [2, 5]]);
  assert.ok(!JSON.stringify(state).includes("secret"));
  const first = readSwarmEvents(state, { afterSeq: 0, limit: 1 });
  assert.equal(first.nextAfterSeq, 1);
  assert.equal(first.hasMore, true);
  assert.equal(readSwarmEvents(state, { afterSeq: first.nextAfterSeq }).events[0].kind, "message_posted");
  assert.equal(readSwarmEvents(state, { taskId: "missing", afterSeq: 0 }).nextAfterSeq, 2);
  assert.equal(readSwarmEvents(state, { limit: 1 }).nextBeforeSeq, 2);
  assert.equal(readSwarmEvents(state, { beforeSeq: 2 }).events[0].seq, 1);
  assert.equal(readSwarmEvents(state, { afterSeq: 0, limit: 1 }, event => event.seq === 2).events[0].seq, 2);
  assert.throws(() => readSwarmEvents(state, { afterSeq: 0, beforeSeq: 2 }));
  assert.equal(readSwarmEvents(state, { afterSeq: 3 }).needsResync, true);
  const replay = prepareSwarmJournalCommit(state, state, { atMs: 11 }, () => []);
  assert.ok(replay.ok);
  assert.deepEqual(replay.state, state);
  const undo = prepareSwarmJournalCommit(state, root, { atMs: 12, explicitEvents: [{ kind: "binding_reverted" }] });
  assert.ok(undo.ok);
  assert.equal(undo.state.journal.seq, 3);
  assert.equal(state.journal.seq, 2);
  const next = prepareSwarmJournalCommit(state, { ...root, runGeneration: 2 }, { atMs: 13, explicitEvents: drafts });
  assert.ok(next.ok);
  assert.equal(next.state.journal.seq, 2);
});

test("bounded UTF-8 ring keeps a contiguous tail and drops old events before business data", () => {
  const journal = appendSwarmEvents(empty, 10, 1, Array(600).fill({ kind: "brief" }));
  assert.equal(journal.evictedThroughSeq, 88);
  assert.equal(journal.events.length, 512);
  assert.equal(readSwarmEvents({ ...root, journal }, { afterSeq: 87 }).needsResync, true);
  assert.equal(readSwarmEvents({ ...root, journal }, { afterSeq: 88 }).needsResync, false);
  const full = appendSwarmEvents(journal, 10, 2, Array(512).fill({ kind: "brief", summary: "界".repeat(300) }));
  assert.ok(Buffer.byteLength(JSON.stringify(full)) <= MAX_SWARM_EVENT_BYTES);
  assert.ok(full.events.length < 512);
  assert.equal(full.events[0].seq, full.evictedThroughSeq + 1);
  assert.equal(full.events.at(-1)?.summary?.length, 240);
  const large = { ...root, business: "x".repeat(2 * 1024 * 1024 - 1200) };
  const result = fitSwarmSnapshot(large, full);
  assert.ok(result.ok);
  assert.ok(Buffer.byteLength(JSON.stringify(result.state)) <= 2 * 1024 * 1024);
  assert.equal(result.state.business, large.business);
  assert.equal(result.state.journal.events.length, 1);
  assert.equal(result.state.journal.seq, 1112);
  assert.deepEqual(fitSwarmSnapshot({ ...large, more: "x".repeat(1200) }, full),
    { ok: false, code: "SNAPSHOT_TOO_LARGE" });
});

test("watchdog edges deduplicate churn, severity changes, recovery and restart without business callbacks", () => {
  const a = { kind: "progress_stale", taskId: "t", severity: "warn", elapsedMs: 2 } as const;
  const b: JournalWarning = { kind: "reservation_timeout", dispatchId: "private", severity: "warn" };
  assert.equal(watchdogSignature([a, b]), watchdogSignature([b, a, a]));
  const first = prepareWatchdogJournalCommit(root, [a, b], 1);
  assert.ok(first?.ok && first.journalOnly);
  assert.equal(first.state.journal.watchdogSignature?.length, 64);
  assert.ok(!JSON.stringify(first).includes("private"));
  const later = { ...a, elapsedMs: 8 };
  assert.equal(prepareWatchdogJournalCommit(first.state, [later, b], 2), null);
  const error = { ...a, severity: "error" } as const;
  const changed = prepareWatchdogJournalCommit(first.state, [error, b], 3, [a, b]);
  assert.ok(changed?.ok);
  assert.equal(changed.state.journal.seq, 3);
  const recovered = prepareWatchdogJournalCommit(changed.state, [], 4, [error, b]);
  assert.ok(recovered?.ok);
  assert.equal(recovered.state.journal.seq, 3);
  assert.equal(prepareWatchdogJournalCommit(recovered.state, [], 5), null);
  const again = prepareWatchdogJournalCommit(recovered.state, [a], 6);
  assert.ok(again?.ok);
  assert.equal(again.state.journal.seq, 4);
});

test("public journal IDs preserve business names and project legacy private IDs consistently", () => {
  const unsafe = "/Users/private";
  const result = prepareSwarmJournalCommit(root, root, { atMs: 10 }, () => [
    { kind: "task_created", taskId: "nonce-cleanup", actorAgentId: unsafe, actorRoleId: "" },
    { kind: "bound", taskId: "nonce-cleanup", ownerAgentId: unsafe },
    { kind: "task_created", taskId: "createNonce=private" },
  ]);
  assert.ok(result.ok);
  const page = readSwarmEvents(result.state, { taskId: "nonce-cleanup" });
  assert.equal(page.events.length, 2);
  assert.equal(page.events[0].actorAgentId, page.events[1].ownerAgentId);
  assert.match(page.events[0].actorAgentId!, /^legacy-[a-f0-9]{64}$/);
  assert.match(page.events[0].actorRoleId!, /^legacy-[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(result.state), /private/);
});

test("event drafts reject malformed paths and unknown properties and redact sensitive summaries", () => {
  for (const draft of [{ kind: "claimed" }, { ...drafts[0], operationId: "private" },
    { kind: "file_claimed", path: "../etc", taskId: "task" }]) {
    assert.throws(() => appendSwarmEvents(empty, 1, 1, [draft as SwarmEventDraft]), /INVALID_SWARM_EVENT/);
  }
  const journal = appendSwarmEvents(empty, 1, 1, [{ kind: "brief", summary: "secret=invalid" }]);
  assert.equal(journal.events[0].summary, "[REDACTED]");
  const unsafe = appendSwarmEvents(empty, 1, 1, [{ kind: "brief", summary: "file /private/path" }]);
  assert.equal(unsafe.events[0].summary, "[REDACTED]");
  assert.throws(() => appendSwarmEvents(empty, 1, 1, [{ kind: "brief", actorAgentId: "/private" }]));
});

test("peer wake is journal-only, projects target IDs and redacts the complete text before UTF-8 eviction", () => {
  const draft = {
    kind: "peer_wake" as const, actorAgentId: "lead", targetAgentId: "/private/session", targetRoleId: "backend",
    wakeReason: "blocker" as const, deliveryStatus: "deferred" as const, fromSeq: 1, throughSeq: 3,
    summary: "界".repeat(300) + " providerOptions={test:true}",
  };
  const result = prepareSwarmJournalCommit(root, root, { atMs: 1, explicitEvents: [draft, draft] });
  assert.ok(result.ok);
  const { state } = result;
  assert.equal(state.board.revision, root.board.revision);
  assert.equal(state.journal.seq, 2);
  assert.deepEqual(state.journal.events.map(event => event.summary), ["[REDACTED]", "[REDACTED]"]);
  assert.match(state.journal.events[0].targetAgentId!, /^legacy-[0-9a-f]{64}$/);
  assert.equal(readSwarmEvents(state, { kind: "peer_wake" }).events.length, 2);
  assert.doesNotMatch(JSON.stringify(state), /private|providerOptions/);
  const full = appendSwarmEvents(state.journal, root.board.revision, 2,
    Array(600).fill({ ...draft, targetAgentId: "worker", summary: "界".repeat(300) }));
  assert.ok(Buffer.byteLength(JSON.stringify(full)) <= MAX_SWARM_EVENT_BYTES);
  assert.equal(full.evictedThroughSeq + full.events.length, 602);
  assert.throws(() => appendSwarmEvents(empty, 1, 1, [{ kind: "peer_wake", path: "src" }]), /INVALID_SWARM_EVENT/);
});
