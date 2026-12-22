import assert from "node:assert/strict";
import { test } from "node:test";
import { RosterSnapshotSchema } from "../../shared/roster-timeline.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { createRosterTool } from "../tools.ts";
import { handleRosterCallDetail } from "../rpc.ts";
import { commanderSnapshot, notifications } from "./test-helpers.ts";
import { createRosterHistory } from "../roster-history.ts";

const base = Date.parse("2026-12-01T10:00:00.000Z");
const timestamp = (offset: number) => new Date(base + offset).toISOString();
const entry = (presetId: string, startedAt: number, completedAt = startedAt) => ({
  startedAtMs: base + startedAt,
  completedAtMs: base + completedAt,
  snapshot: RosterSnapshotSchema.parse({ enabled: true, presetId, presetName: presetId, members: [], agents: [] }),
});

test("prefers the call window and uses endpoint distance among equally eligible entries", () => {
  const history = createRosterHistory();
  history.record("agent", entry("near-end", 0, 1_000));
  history.record("agent", entry("long-running", 25_000, 120_000));
  assert.equal(history.findMatch("agent", { timestamp: timestamp(14_000) })?.snapshot.presetId, "near-end");
  assert.equal(history.findMatch("agent", { timestamp: timestamp(21_000) })?.snapshot.presetId, "long-running");
  assert.equal(history.findMatch("agent", { timestamp: timestamp(5_000) })?.snapshot.presetId, "near-end");
  assert.equal(history.findMatch("agent", { timestamp: timestamp(147_000) })?.snapshot.presetId, "long-running");
  assert.equal(history.findMatch("agent", { timestamp: timestamp(181_000) }), null);
});

test("accepts tolerance boundaries and only binds an unbound call with a valid ISO timestamp", () => {
  const history = createRosterHistory();
  const captured = entry("recorded", 0, 1_000);
  history.record("agent", captured);
  const expected = { snapshot: captured.snapshot, recordedAt: timestamp(1_000) };
  assert.deepEqual(history.findMatch("agent", { timestamp: timestamp(-60_000) }), expected);
  assert.deepEqual(history.findMatch("agent", { timestamp: timestamp(61_000) }), expected);
  assert.deepEqual(history.findMatch("agent", { timestamp: "2026-12-01T18:00:00+08:00" }), expected);
  for (const value of [undefined, "", "not an ISO timestamp", "2026-12-01", "2026-11-31T10:00:00.000Z", timestamp(-60_001), timestamp(61_001)]) {
    assert.equal(history.findMatch("agent", { callId: "unbound", timestamp: value }), null);
  }
  assert.equal(history.findMatch("agent", { callId: "unbound" }), null);
});

test("assigns overlapping calls to unbound entries and keeps repeat lookups agent-scoped", () => {
  const history = createRosterHistory();
  const first = entry("first", 0, 2_000);
  const second = entry("second", 8_000, 10_000);
  history.record("agent", first);
  history.record("agent", second);
  assert.equal(history.findMatch("agent", { timestamp: timestamp(1_000), callId: "a" })?.snapshot, first.snapshot);
  assert.equal(history.findMatch("agent", { timestamp: timestamp(1_000), callId: "b" })?.snapshot, second.snapshot);
  assert.equal(history.findMatch("agent", { timestamp: timestamp(10_000), callId: "a" })?.snapshot, first.snapshot);
  assert.equal(history.findMatch("agent", { callId: "b" })?.snapshot, second.snapshot);
  assert.equal(history.findMatch("agent", { callId: "c", timestamp: timestamp(1_000) }), null);
  assert.equal(history.findMatch("other", { callId: "a", timestamp: timestamp(1_000) }), null);
});

test("evicts the least recently used agent and entry, clearing bindings to evicted entries", () => {
  const history = createRosterHistory({ maxAgents: 2, maxEntriesPerAgent: 2 });
  history.record("active", entry("keep", 0));
  history.record("active", entry("evict", 10_000));
  history.record("inactive", entry("inactive", 20_000));
  history.findMatch("active", { callId: "a", timestamp: timestamp(0) });
  history.findMatch("active", { callId: "b", timestamp: timestamp(10_000) });
  history.findMatch("active", { callId: "a" });
  history.record("third", entry("third", 30_000));
  history.record("active", entry("new", 40_000));

  assert.equal(history.findMatch("inactive", { timestamp: timestamp(20_000) }), null);
  assert.equal(history.findMatch("active", { callId: "a" })?.snapshot.presetId, "keep");
  assert.equal(history.findMatch("active", { callId: "b" }), null);
  assert.equal(history.findMatch("active", { callId: "new", timestamp: timestamp(40_000) })?.snapshot.presetId, "new");
});

test("bounds call ID bindings independently of entries and clears all history", () => {
  const history = createRosterHistory({ maxBindingsPerAgent: 2 });
  history.record("agent", entry("first", 0));
  history.record("agent", entry("second", 10_000));
  history.record("agent", entry("third", 20_000));
  history.findMatch("agent", { callId: "recently-used", timestamp: timestamp(0) });
  history.findMatch("agent", { callId: "old", timestamp: timestamp(10_000) });
  history.findMatch("agent", { callId: "recently-used" });
  history.findMatch("agent", { callId: "new", timestamp: timestamp(20_000) });

  assert.equal(history.findMatch("agent", { callId: "old" }), null);
  assert.equal(history.findMatch("agent", { callId: "recently-used" })?.snapshot.presetId, "first");
  assert.equal(history.findMatch("agent", { callId: "new" })?.snapshot.presetId, "third");
  assert.equal(history.findMatch("agent", { callId: "trespass", timestamp: timestamp(10_000) }), null);
  assert.equal(history.findMatch("agent", { callId: "old", timestamp: timestamp(10_000) })?.snapshot.presetId, "second");
  history.clear();
  assert.equal(history.findMatch("agent", { callId: "new", timestamp: timestamp(0) }), null);
});

test("recorded rosters retain only the sampled queue summary and never fetch current messages on playback", async () => {
  const history = createRosterHistory();
  const agent = commanderSnapshot("A");
  const labels = { [PARENT_AGENT_ID_LABEL]: agent.id, [LABEL_KEYS.role]: "qa" };
  const entries = ["B", "C"].map(id => ({ agent: { ...agent, id, labels, model: null } }));
  const items = [{
    state: "queued", sender: { kind: "user", title: "PRIVATE-SENDER" }, text: "PRIVATE-BODY", id: "PRIVATE-ID", seq: 989182,
    attachments: [{ url: "PRIVATE-URL" }], providerSwitch: { model: "PRIVATE-MODEL" },
  }];
  const reads: string[] = [];
  const paseo = { agents: {
    ref: (id: string) => ({
      refresh: async () => id === agent.id ? { agent } : entries.find(entry => entry.agent.id === id),
      queue: { list: async () => {
        reads.push(id);
        if (id === "C") throw new Error("PRIVATE-ERROR");
        return { held: false, items };
      } },
    }),
    list: async () => ({ entries, pageInfo: { nextCursor: null } }),
  } } as unknown as HostPaseoApi;
  const settings = { getSettings: () => DEFAULT_TEAM_SETTINGS, waitReady: async () => {} };
  const roster = createRosterTool(settings.getSettings, "/tmp", undefined, history);
  const input = { agentId: agent.id, callId: "call", timestamp: new Date().toISOString() };
  const result = await roster.execute({}, { agent, paseo, notifications, signal: new AbortController().signal });
  items.length = 0;
  const saved = history.findMatch(agent.id, input);
  const replay = await handleRosterCallDetail(input, paseo, {
    ...settings, isReady: () => false, getStatus: () => "invalid",
    waitReady: async () => assert.fail("recorded history must not wait for settings"),
  }, "/tmp", undefined, history);
  assert.equal(replay.source, "recorded");
  assert.deepEqual(replay.snapshot, saved?.snapshot);
  assert.deepEqual(replay.snapshot?.agents.map(a => a.messageQueue), [{
    queuedCount: 1, commanderQueuedCount: 0, humanQueuedCount: 1, dispatchingCount: 0, held: false, oldestWaitMs: null,
  }, null]);
  assert.doesNotMatch(JSON.stringify([result, saved, replay]), /PRIVATE|989182|attachments|providerSwitch/);
  assert.deepEqual(reads, ["B", "C"]);
});
