import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { swarmHost } from "./helpers/swarm-host.ts";
import sample from "./helpers/swarm-timeline-page.json" with { type: "json" };

async function history(t: TestContext) {
  const host = await swarmHost(t, { timers: t.mock.timers });
  await host.start();
  await host.complete(host.root, 1);
  await host.complete(host.root, 0, true);
  return host.timeline;
}

// Paseo 0.23.2 via the installed SDK, first delivered message. The sample shortens the
// history and keeps only the agent snapshot fields used by this timeline fixture.
test("a provider echo folds into the projected SDK delivery and remains visible after its first sequence", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  await host.start();
  await host.before(host.root, "turn", {
    id: "message", text: "Example", sourceAgentId: "sender", sourceAgentServerId: "local",
  });
  const pending = await host.timeline.refetch({ direction: "tail", limit: 1 });
  assert.equal(pending.entries.at(-1)?.turnId, "turn");
  assert.ok(pending.agent && "lastSettledTurnId" in pending.agent);
  assert.equal(pending.agent.lastSettledTurnId, null);
  await host.after(host.root, "turn", "completed", 0);
  const page = await host.timeline.refetch({
    requestId: "request", direction: "after", cursor: { epoch: sample.epoch, seq: 0 }, limit: 1, projection: "canonical",
  });
  assert.ok(page.agent);
  assert.equal(page.agent.cwd, host.root.cwd);
  assert.equal(page.entries[0].timestamp, new Date().toISOString());
  assert.deepEqual({
    ...page, agent: { ...page.agent, cwd: "/workspace" },
    entries: page.entries.map(entry => ({ ...entry, timestamp: "2000-01-01T00:00:00.000Z" })),
  }, sample);
  const update = await host.timeline.refetch({ cursor: { epoch: page.epoch, seq: 1 }, limit: 1 });
  assert.deepEqual(update.entries, page.entries);
  assert.equal(update.startCursor?.seq, 2);
  assert.equal(update.hasOlder, true);
});

test("without a provider echo, reading after the delivery returns the assistant reply", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, providerEcho: false });
  await host.start();
  await host.complete(host.root, 0, true);
  const page = await host.timeline.refetch({ projection: "canonical" });
  assert.equal(page.projection, "projected");
  assert.equal(page.entries.length, 2);
  const [delivery, reply] = page.entries;
  assert.ok(delivery.item.type === "tool_call" && delivery.item.name === "agent_message");
  assert.deepEqual([delivery.seqStart, delivery.seqEnd], [1, 1]);
  assert.deepEqual(delivery.sourceSeqRanges, [{ startSeq: 1, endSeq: 1 }]);
  assert.deepEqual(delivery.collapsed, []);
  assert.equal(reply.item.type, "assistant_message");
  const next = await host.timeline.refetch({ direction: "after", cursor: { epoch: page.epoch, seq: 1 }, limit: 1 });
  assert.deepEqual(next.entries, [reply]);
  assert.deepEqual([next.startCursor?.seq, next.endCursor?.seq], [2, 2]);
  assert.equal(next.hasNewer, false);
});

test("consuming a queued alert projects its delivery ID, sender and text", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  await host.start();
  await host.pause(host.agent(), "failure");
  for (let step = 0; step < 20 && !host.alerts().length; step++) await host.advance(500);
  const wake = host.notifications.find(row => row.recipient === host.root.id);
  assert.ok(wake);
  await host.consumeWake();
  const page = await host.timeline.refetch();
  const item = page.entries[0].item;
  assert.equal(page.projection, "projected");
  assert.ok(item.type === "tool_call" && item.name === "agent_message");
  assert.equal(item.callId, "paseo-agent-message:" + wake.id);
  assert.equal(Object.hasOwn(item, "messageId"), false);
  assert.equal(item.agentMessage?.sender.id, host.agent().id);
  assert.equal(item.agentMessage?.text, host.sent[0]);
});

test("only the legacy host returns canonical pages and it still distinguishes a peer from a user", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers, legacyCanonical: true });
  await host.start();
  await host.pause(host.root, "stop", "canceled");
  await host.complete(host.root, 0, true);
  assert.deepEqual(host.pauses(), ["user_canceled"]);
  const page = await host.timeline.refetch({ projection: "projected" });
  assert.equal(page.projection, "canonical");
  await host.complete(host.root);
  assert.deepEqual(host.pauses(), []);
});

test("wholeTurns expands backward and mergeWindow extends a before page through trailing plugin rows", async t => {
  const timeline = await history(t);
  const tail = await timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true, projection: "canonical" });
  assert.equal(tail.projection, "projected");
  assert.deepEqual(tail.entries.map(row => row.item.type), ["tool_call", "assistant_message"]);
  assert.deepEqual(tail.startCursor, { epoch: tail.epoch, seq: 4 });
  assert.deepEqual(tail.endCursor, { epoch: tail.epoch, seq: 6 });
  assert.equal(tail.hasOlder, true);
  assert.equal(tail.hasNewer, false);
  const before = {
    direction: "before", cursor: { epoch: tail.epoch, seq: 3 }, limit: 1, wholeTurns: true,
  } as const;
  const bounded = await timeline.refetch(before);
  assert.deepEqual(bounded.entries.map(row => row.item.type), ["user_message", "assistant_message"]);
  const page = await timeline.refetch({ ...before, mergeWindow: true });
  assert.equal(page.mergeWindow, true);
  assert.deepEqual(page.entries.map(row => row.item.type), ["user_message", "assistant_message", "plugin"]);
  assert.equal(page.hasOlder, false);
  assert.equal(page.hasNewer, true);
});

test("before and after exclude the cursor and preserve sequence boundaries", async t => {
  const timeline = await history(t);
  const tail = await timeline.refetch({ limit: 2 });
  const page = await timeline.refetch({ direction: "before", cursor: tail.startCursor!, limit: 2 });
  assert.deepEqual(page.window, { minSeq: 1, maxSeq: 6, nextSeq: 7 });
  assert.deepEqual(page.entries.map(row => [row.seqStart, row.seqEnd]), [[2, 2], [3, 3]]);
  assert.equal(page.hasOlder && page.hasNewer, true);
  const next = await timeline.refetch({ direction: "after", cursor: page.endCursor!, limit: 1, wholeTurns: true });
  assert.deepEqual(next.entries, tail.entries.slice(0, 1));
  assert.equal(next.hasNewer, true);
  const end = await timeline.refetch({ cursor: tail.endCursor! });
  assert.equal(end.direction, "after");
  assert.deepEqual(end.entries, []);
  assert.equal(end.hasNewer, false);
});

test("stale epochs and forward gaps reset to the tail", async t => {
  const timeline = await history(t);
  const tail = await timeline.refetch({ limit: 1 });
  const stale = await timeline.refetch({ direction: "before", cursor: { epoch: "old", seq: 2 }, limit: 1 });
  assert.deepEqual([stale.direction, stale.reset, stale.staleCursor, stale.gap], ["before", true, true, false]);
  assert.deepEqual(stale.entries, tail.entries);
  const gap = await timeline.refetch({ direction: "after", cursor: { epoch: tail.epoch, seq: 7 }, limit: 1 });
  assert.deepEqual([gap.reset, gap.staleCursor, gap.gap], [true, false, true]);
  assert.deepEqual(gap.entries, tail.entries);
});

test("empty history and a page before the first entry have no older cursor", async t => {
  const host = await swarmHost(t, { timers: t.mock.timers });
  const empty = await host.timeline.refetch();
  assert.deepEqual(empty.window, { minSeq: 0, maxSeq: 0, nextSeq: 1 });
  const backward = await host.timeline.refetch({ direction: "before" });
  const forward = await host.timeline.refetch({ direction: "after", cursor: { epoch: empty.epoch, seq: 0 } });
  for (const page of [backward, forward]) {
    assert.deepEqual(page.entries, []);
    assert.deepEqual([page.startCursor, page.endCursor, page.hasOlder, page.hasNewer], [null, null, true, false]);
  }
  await host.start();
  await host.complete(host.root);
  const first = await host.timeline.refetch();
  assert.equal(first.epoch, empty.epoch);
  const before = await host.timeline.refetch({ direction: "before", cursor: first.startCursor! });
  for (const page of [empty, before]) {
    assert.deepEqual(page.entries, []);
    assert.deepEqual([page.startCursor, page.endCursor, page.hasOlder], [null, null, false]);
  }
  assert.equal(before.hasNewer, true);
});

test("untagged provider switches and delivered prompts start turns unless explicit turn IDs agree", async t => {
  const host = await swarmHost(t);
  const append = host.appendTimeline;
  const tail = async () => (await host.timeline.refetch({ limit: 1, wholeTurns: true })).entries;
  const reply = { type: "assistant_message", text: "Reply" } as const;
  append(host.root, reply);
  append(host.root, { type: "provider_switch", fromProvider: "claude", toProvider: "codex",
    context: { includedItems: 0, truncated: false, charCount: 0, budgetChars: 10 } });
  assert.equal((await tail()).length, 1);
  for (const name of ["heartbeat", "agent_message", "agent_finished", "agent_errored", "agent_needs_permission", "agent_closed"]) {
    const prompt = { type: "tool_call", name, callId: "paseo-agent-message:" + name, status: "completed",
      error: null, detail: { type: "plain_text", text: "Example" } } as const;
    append(host.root, prompt);
    append(host.root, reply);
    assert.deepEqual((await tail()).map(entry => entry.item), [prompt, reply]);
  }
  append(host.root, { type: "user_message", text: "First" }, "same");
  append(host.root, { type: "user_message", text: "Steer" }, "same");
  assert.equal((await tail()).length, 2);
});
