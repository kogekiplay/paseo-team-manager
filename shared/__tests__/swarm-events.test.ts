import { postSwarmMessage } from "../swarm-board.ts";
import {
  appendSwarmEvents, deriveSwarmEvents, MAX_SWARM_EVENT_BYTES, paginateSwarmEvents,
  mergeSwarmEvents, readSwarmJournal, SwarmEventSchema, SwarmJournalSchema, type SwarmEventDraft,
} from "../swarm-events.ts";
import type { SwarmTestKit } from "./swarm-board.test.ts";

export function testSwarmEvents(kit: SwarmTestKit) {
  const { test, success, proposal, running } = kit;
  const assert: SwarmTestKit["assert"] = kit.assert;
  const journal = readSwarmJournal(null);
  const timing = { revision: 4, atMs: 9 };
  const event = { kind: "task_updated" as const, taskId: "task" };

  test("contract and message share a revision with independent sequence cursors, replay is silent", () => {
    const before = { board: running(), reservations: [] };
    const after = { board: success(postSwarmMessage(before.board, proposal)).board, reservations: [] };
    const context = { atMs: 9, actorAgentId: "a", operationId: "private" };
    const drafts = deriveSwarmEvents(before, after, context);
    assert.deepEqual(drafts.map(item => item.kind), ["contract_updated", "message_posted"]);
    assert.equal(JSON.stringify(drafts).includes("private"), false);
    assert.equal(JSON.stringify(drafts).includes(proposal.body), false);
    assert.deepEqual(deriveSwarmEvents(after, after, context), []);
    const result = appendSwarmEvents(journal, drafts, timing);
    assert.deepEqual(result.events.map(item => [item.seq, item.revision]), [[1, 4], [2, 4]]);
    const page = paginateSwarmEvents(result, { afterSeq: 0, limit: 1 });
    assert.equal(page.nextAfterSeq, 1);
    assert.equal(page.hasMore, true);
    assert.equal(paginateSwarmEvents(result, { afterSeq: page.nextAfterSeq }).events[0].seq, 2);
    const window = { ...kit.scope, events: result.events, evictedThroughSeq: 0 };
    assert.deepEqual(mergeSwarmEvents(window, { ...window, events: page.events }), window);
    const reset = { ...window, runId: "next", generation: 2, events: [] };
    assert.deepEqual(mergeSwarmEvents(window, reset), reset);
    assert.deepEqual(mergeSwarmEvents(reset, window), reset);
    assert.deepEqual(mergeSwarmEvents(window, { ...window, evictedThroughSeq: 1 }).events, result.events.slice(1));
    const reverted = deriveSwarmEvents(after, before, { ...context, explicitEvents: [{ kind: "binding_reverted" }] });
    assert.deepEqual(reverted.map(item => item.kind), ["binding_reverted"]);
    assert.equal(appendSwarmEvents(result, reverted, { ...timing, revision: 3 }).seq, 3);
  });

  test("bounded ring, permission filtering, exclusive backward pages and resync honor the scan watermark", () => {
    const result = appendSwarmEvents(journal, Array.from({ length: 515 }, () => event), timing);
    assert.equal(result.seq, 515);
    assert.equal(result.events.length, 512);
    assert.equal(result.evictedThroughSeq, 3);
    assert.equal(paginateSwarmEvents(result, { afterSeq: 2 }).needsResync, true);
    assert.equal(paginateSwarmEvents(result, { afterSeq: 516 }).needsResync, true);
    const page = paginateSwarmEvents(result, { afterSeq: 3, limit: 2 }, item => item.seq % 2 === 1);
    assert.deepEqual(page.events.map(item => item.seq), [5, 7]);
    assert.equal(page.nextAfterSeq, 7);
    const latest = paginateSwarmEvents(result);
    assert.equal(latest.events.length, 40);
    assert.equal(latest.nextBeforeSeq, 476);
    assert.equal(paginateSwarmEvents(result, { beforeSeq: 476 }).events.at(-1)?.seq, 475);
    assert.equal(paginateSwarmEvents(result, { afterSeq: 3, kind: "merged" }).nextAfterSeq, 515);
    assert.throws(() => paginateSwarmEvents(result, { beforeSeq: 2, afterSeq: 1 }));
    assert.throws(() => paginateSwarmEvents(result, { limit: 101 }));
    assert.equal(SwarmJournalSchema.safeParse({ ...result, seq: 516 }).success, false);
    assert.deepEqual(journal, { seq: 0, evictedThroughSeq: 0, events: [] });
  });

  test("UTF-8 retention handles an almost full snapshot, malformed event context and unsafe summaries", () => {
    const drafts: SwarmEventDraft[] = Array.from({ length: 512 }, () => ({ ...event, summary: "界".repeat(240) }));
    const result = appendSwarmEvents(journal, drafts, timing);
    assert.ok(result.evictedThroughSeq > 0);
    assert.ok(new TextEncoder().encode(JSON.stringify(result)).length <= MAX_SWARM_EVENT_BYTES);
    const trimmed = appendSwarmEvents(result, [], { ...timing, maxBytes: 90 });
    assert.deepEqual(trimmed, { seq: 512, events: [], evictedThroughSeq: 512 });
    assert.throws(() => appendSwarmEvents(result, [], { ...timing, maxBytes: 1 }));
    for (const invalid of [
      { kind: "claimed" }, { kind: "file_conflict", path: "a.ts" }, { kind: "verified", integrationStatus: "merged" },
      { ...event, summary: "/Users/private" }, { ...event, createNonce: "secret" }, { ...event, taskId: "token=hidden" },
    ]) {
      assert.equal(SwarmEventSchema.safeParse({ ...timing, seq: 1, ...invalid }).success, false);
    }
    const redacted = appendSwarmEvents(journal, [{ ...event, summary: "x".repeat(250) + " password=secret" }], timing);
    assert.equal(redacted.events[0].summary, "[REDACTED]");
  });
}
