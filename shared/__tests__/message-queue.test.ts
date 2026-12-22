import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AgentMessageQueueSummarySchema, buildMessageQueueSignature, formatQueueWaitMinutes,
  isQueueAttentionNeeded, summarizeAgentMessageQueue,
} from "../message-queue.ts";

const nowMs = Date.parse("2026-12-22T12:00:00Z");
const options = { commanderId: "A", localServerId: "local", nowMs };
const empty = {
  queuedCount: 0, commanderQueuedCount: 0, humanQueuedCount: 0, dispatchingCount: 0, held: false, oldestWaitMs: null,
};
const queued = (kind: string, agentId = "A", serverId?: string, enqueuedAt = "2026-12-22T11:59:30Z") => ({
  state: "queued", enqueuedAt, sender: { kind, agentId, serverId, title: "private-title" },
  id: "private-id", text: "private-body", seq: 17399, url: "private-url",
  attachments: [{ text: "private-attachment" }], providerSwitch: { model: "private-model" },
});

test("projects only six fields, counting local direct messages separately from events and delivery", () => {
  const raw = { held: true, items: [
    queued("agent_message", "A", "local"), queued("agent_message"),
    queued("agent_message", "A", "remote"), queued("agent_message", "B"),
    queued("user", "A", undefined, "2026-12-22T19:57:00.000+08:00"),
    queued("agent_notification"), queued("change_request_update"),
    { ...queued("agent_message"), state: "dispatching", enqueuedAt: "2026-12-10T00:00:00Z" },
    { ...queued("user"), state: "dispatching" },
  ] };
  const expected = { ...empty, held: true, queuedCount: 7, commanderQueuedCount: 2,
    humanQueuedCount: 1, dispatchingCount: 2, oldestWaitMs: 180_000 };
  assert.deepEqual(summarizeAgentMessageQueue(raw, options), expected);
  assert.deepEqual(summarizeAgentMessageQueue(raw, { commanderId: "A", nowMs }), { ...expected, commanderQueuedCount: 3 });
  assert.deepEqual(AgentMessageQueueSummarySchema.parse({ ...expected, ...raw }), expected);
  for (const key of ["queuedCount", "commanderQueuedCount", "humanQueuedCount", "dispatchingCount"]) {
    for (const value of [-1, 0.5]) assert.equal(AgentMessageQueueSummarySchema.safeParse({ ...empty, [key]: value }).success, false);
  }
  assert.equal(AgentMessageQueueSummarySchema.safeParse({ ...empty, oldestWaitMs: -1 }).success, false);
});

test("invalid enqueue times do not change counts, only queued messages contribute to age, future age clamps to zero", () => {
  const sample = (...times: string[]) => summarizeAgentMessageQueue({
    held: false, items: times.map(time => queued("user", "", undefined, time)),
  }, options);
  assert.deepEqual(sample(), empty);
  assert.deepEqual(sample("invalid", "2026-02-30T11:55:00Z"), { ...empty, queuedCount: 2, humanQueuedCount: 2 });
  assert.equal(sample("invalid", "2026-12-22T13:00:00Z").oldestWaitMs, 0);
  assert.equal(sample("2026-12-22T11:59:59.875Z", "invalid", "2026-12-22T13:00:00Z").oldestWaitMs, 125);
  assert.deepEqual(summarizeAgentMessageQueue({ held: false, items: [{ ...queued("user"), state: "dispatching" }] }, options),
    { ...empty, dispatchingCount: 1 });
});

test("attention and minute signatures distinguish unknown, unqueried, empty, held and every count", () => {
  assert.deepEqual([null, 0, 59_999, 60_000, 119_999, 120_000].map(formatQueueWaitMinutes), [null, "<1", "<1", "1", "1", "2"]);
  const backlog = { ...empty, queuedCount: 2, commanderQueuedCount: 1, oldestWaitMs: 60_000 };
  for (const summary of [undefined, null, empty, { ...backlog, oldestWaitMs: 119_999 }]) {
    assert.equal(isQueueAttentionNeeded(summary), false);
  }
  for (const patch of [{ held: true }, { commanderQueuedCount: 2 }, { oldestWaitMs: 120_000 }]) {
    assert.equal(isQueueAttentionNeeded({ ...backlog, ...patch }), true);
  }
  const variants = [undefined, null, empty, backlog, ...[
    { queuedCount: 3 }, { commanderQueuedCount: 2 }, { humanQueuedCount: 1 }, { dispatchingCount: 1 },
    { held: true }, { oldestWaitMs: null }, { oldestWaitMs: 0 }, { oldestWaitMs: 120_000 },
  ].map(patch => ({ ...backlog, ...patch }))];
  assert.equal(new Set(variants.map(buildMessageQueueSignature)).size, variants.length);
  assert.equal(buildMessageQueueSignature(backlog), buildMessageQueueSignature({ ...backlog, oldestWaitMs: 119_999 }));
});
