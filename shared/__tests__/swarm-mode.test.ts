import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { buildCommanderPrompt } from "../prompt-builder.ts";
import {
  computeMemberConfigFingerprint, computeTeamSyncFingerprint, downgradeTeamSettingsV015ToV014,
  MAX_MEMBER_CONCURRENCY, parseTeamSettings, SETTINGS_VERSION, teamSettingsSchema,
} from "../settings.ts";
import {
  applySwarmModePatch, buildSwarmModeTogglePatch, DEFAULT_SWARM_MODE_SETTINGS,
  MAX_SWARM_MULTIPLIER, normalizeSwarmModeSettings, resolveEffectiveMemberConcurrency, resolveSwarmModeState,
  SWARM_DURATION_PRESETS_HOURS, SWARM_MULTIPLIER_PRESETS, SWARM_TARGET_PRESETS,
  SwarmModeSettingsSchema, SwarmModeSummarySchema, toSwarmModeSummary,
} from "../swarm-mode.ts";

const nowMs = 1_800_000_000_000;
const hour = 3_600_000;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

test("v9 omits unused Swarm settings and preserves both v0.14.0 fingerprints and built-in capacities", () => {
  assert.equal(SETTINGS_VERSION, 9);
  assert.equal(MAX_MEMBER_CONCURRENCY, 128);
  const initial = parseTeamSettings({});
  assert.ok(!Object.hasOwn(initial, "swarmMode"));
  const presets = structuredClone(initial.presets);
  assert.deepEqual(presets.map(({ members }) => members.map(({ maxConcurrency }) => maxConcurrency)), [
    [2, 2, 2, 1, 2, 3, 3], [2, 2, 2, 1, 1, 2, 3],
  ]);
  for (const settings of [initial, parseTeamSettings({ swarmMode: {} }),
    parseTeamSettings({ swarmMode: buildSwarmModeTogglePatch(undefined, true, { nowMs }) })]) {
    const swarm = resolveSwarmModeState(settings.swarmMode, nowMs);
    assert.equal(resolveEffectiveMemberConcurrency(settings.presets[0].members[0], swarm), swarm.active ? 8 : 2);
    assert.deepEqual(settings.presets, presets);
    assert.equal(sha256(computeTeamSyncFingerprint(settings)),
      "bc4cb5cfc5f5f87872e884115d3b82d65d3cfc549a79ea6b7aa442ca735f9391");
    assert.equal(sha256(computeMemberConfigFingerprint(settings.presets[0].members[0])),
      "4cd4b66b2a112c85b65c18c58a0f34680d79c391289c8d08904991ee39c92202");
    assert.equal(settings.desktopQA.maxDesktopConcurrency, 1);
  }
  assert.equal(teamSettingsSchema.safeParse({ swarmMode: { enabled: true }, desktopQA: { maxDesktopConcurrency: 2 } }).success, false);
});

test("Swarm validation rejects bad wire values while normalization recovers individual preferences", () => {
  assert.deepEqual(SWARM_DURATION_PRESETS_HOURS, [2, 6, 12, 24]);
  assert.deepEqual(SWARM_MULTIPLIER_PRESETS, [2, 3, 4, 8]);
  assert.deepEqual(SWARM_TARGET_PRESETS, [8, 16, 32, 64, 128]);
  assert.equal(MAX_SWARM_MULTIPLIER, 16);
  assert.deepEqual(SwarmModeSettingsSchema.parse({}), {
    enabled: false, concurrencyMode: "multiplier", multiplier: 4, targetConcurrency: 16,
    durationHours: 24, activatedAt: null, expiresAt: null,
  });
  for (const raw of [undefined, null, false, "enabled", [], { get enabled() { throw new Error("bad field"); } }]) {
    assert.deepEqual(normalizeSwarmModeSettings(raw), DEFAULT_SWARM_MODE_SETTINGS);
  }
  for (const raw of [{ enabled: 1 }, { concurrencyMode: "other" }, { multiplier: 1 }, { multiplier: 17 },
    { targetConcurrency: 0 }, { targetConcurrency: 129 }, { durationHours: 1 }, { activatedAt: 0 }, { expiresAt: -1 }]) {
    assert.equal(SwarmModeSettingsSchema.safeParse(raw).success, false);
    assert.deepEqual(normalizeSwarmModeSettings(raw), DEFAULT_SWARM_MODE_SETTINGS);
  }
  assert.deepEqual(normalizeSwarmModeSettings({ multiplier: 17, durationHours: null, targetConcurrency: 123, enabled: true }),
    { ...DEFAULT_SWARM_MODE_SETTINGS, durationHours: null, targetConcurrency: 123, enabled: true });
});

test("toggle clamps preferences, clears timestamps on disable and starts a fresh window on reactivation", () => {
  const opened = buildSwarmModeTogglePatch(undefined, true, {
    nowMs, durationHours: 6, concurrencyMode: "target", multiplier: 33, targetConcurrency: 200,
  });
  assert.deepEqual(opened, {
    enabled: true, concurrencyMode: "target", multiplier: 16, targetConcurrency: 128, durationHours: 6,
    activatedAt: nowMs, expiresAt: nowMs + 6 * hour,
  });
  const closed = buildSwarmModeTogglePatch(opened, false);
  assert.deepEqual(closed, { ...opened, enabled: false, activatedAt: null, expiresAt: null });
  assert.deepEqual(applySwarmModePatch(opened, { enabled: false }, nowMs), closed);
  const reopened = buildSwarmModeTogglePatch(closed, true, { nowMs: nowMs + hour });
  assert.deepEqual(reopened, { ...opened, activatedAt: nowMs + hour, expiresAt: nowMs + 7 * hour });
  assert.deepEqual(applySwarmModePatch(closed, { enabled: true }, nowMs + hour), reopened);
  const lower = buildSwarmModeTogglePatch(undefined, true, { nowMs, multiplier: 1, targetConcurrency: -9 });
  assert.equal(lower.multiplier, 2);
  assert.equal(lower.targetConcurrency, 1);
});

test("partial edits preserve the current deadline unless duration changes, including manual mode", () => {
  const opened = applySwarmModePatch(undefined, { enabled: true, durationHours: 2 }, nowMs);
  const edited = applySwarmModePatch(opened, { durationHours: 2, multiplier: 8, targetConcurrency: undefined }, nowMs + hour);
  assert.deepEqual(edited, { ...opened, multiplier: 8 });
  const manual = applySwarmModePatch(edited, { durationHours: null }, nowMs + hour);
  assert.deepEqual(manual, { ...edited, durationHours: null, activatedAt: nowMs + hour, expiresAt: null });
  assert.equal(resolveSwarmModeState(manual, nowMs + 500 * hour).active, true);
  const timed = applySwarmModePatch(manual, { durationHours: 12 }, nowMs + 2 * hour);
  assert.equal(timed.activatedAt, nowMs + 2 * hour);
  assert.equal(timed.expiresAt, nowMs + 14 * hour);
  assert.equal(opened.expiresAt, nowMs + 2 * hour);
});

test("editing expired Swarm preferences preserves the original deadline until explicit activation", () => {
  const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs, durationHours: 2 });
  const end = nowMs + 2 * hour;
  const preferences = { durationHours: 6, concurrencyMode: "target", targetConcurrency: 64, multiplier: 8 } as const;
  for (const current of [opened, { ...opened, expiresAt: null }]) {
    const edited = applySwarmModePatch(current, preferences, end);
    assert.deepEqual(edited, { ...opened, ...preferences });
    const manual = applySwarmModePatch(edited, { durationHours: null }, end + 1);
    assert.deepEqual(manual, { ...edited, durationHours: null });
    for (const saved of [edited, manual]) {
      assert.partialDeepStrictEqual(resolveSwarmModeState(saved, end + 1), {
        enabled: true, active: false, expired: true, activatedAt: nowMs, expiresAt: end, remainingMs: null,
      });
    }
    const renewed = applySwarmModePatch(edited, { enabled: true }, end + 1);
    assert.deepEqual(renewed, buildSwarmModeTogglePatch(edited, true, { nowMs: end + 1 }));
    assert.equal(renewed.expiresAt, end + 1 + 6 * hour);
    assert.equal(resolveSwarmModeState(renewed, end + 1).active, true);
    assert.deepEqual(applySwarmModePatch(edited, { enabled: false }, end), buildSwarmModeTogglePatch(edited, false));
  }
});

test("expiration is inclusive, infers missing end times and never writes computed state into configuration", () => {
  const configured = { ...DEFAULT_SWARM_MODE_SETTINGS, enabled: true, activatedAt: nowMs };
  const end = nowMs + 24 * hour;
  const before = resolveSwarmModeState(configured, end - 1);
  const summary = toSwarmModeSummary(before);
  assert.deepEqual(summary, { ...configured, expiresAt: end, active: true, expired: false, remainingMs: 1 });
  assert.deepEqual(SwarmModeSummarySchema.parse(summary), summary);
  assert.deepEqual(before.configured, configured);
  assert.equal(configured.expiresAt, null);
  for (const time of [end, end + 1]) {
    const expired = resolveSwarmModeState(configured, time);
    assert.deepEqual(toSwarmModeSummary(expired), { ...summary, active: false, expired: true, remainingMs: null });
  }
  const off = resolveSwarmModeState({ ...configured, enabled: false, expiresAt: end }, end);
  assert.deepEqual([off.active, off.expired, off.remainingMs], [false, false, null]);
});

test("Swarm without either timestamp requires explicit manual duration to grant slots", () => {
  for (const raw of [{ enabled: true }, { enabled: true, durationHours: 2, activatedAt: null, expiresAt: null }]) {
    const configured = SwarmModeSettingsSchema.parse(raw);
    const state = resolveSwarmModeState(configured, nowMs);
    assert.deepEqual(toSwarmModeSummary(state), { ...configured, active: false, expired: false, remainingMs: null });
    assert.equal(resolveEffectiveMemberConcurrency({ maxConcurrency: 2 }, state), 2);
  }
  const manual = SwarmModeSettingsSchema.parse({ enabled: true, durationHours: null });
  assert.deepEqual(toSwarmModeSummary(resolveSwarmModeState(manual, nowMs)),
    { ...manual, active: true, expired: false, remainingMs: null });
});

test("effective limits saturate at 128, never shrink a role, and revert to base when inactive", () => {
  const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs, durationHours: 2, multiplier: 3 });
  const multiplied = resolveSwarmModeState(opened, nowMs);
  const target = resolveSwarmModeState({ ...opened, concurrencyMode: "target" }, nowMs);
  const expired = resolveSwarmModeState(opened, nowMs + 2 * hour);
  for (const [maxConcurrency, boosted, raised] of [[2, 6, 16], [64, 128, 64], [128, 128, 128]]) {
    const member = { maxConcurrency };
    assert.equal(resolveEffectiveMemberConcurrency(member, multiplied), boosted);
    assert.equal(resolveEffectiveMemberConcurrency(member, target), raised);
    assert.equal(resolveEffectiveMemberConcurrency(member, expired), maxConcurrency);
    assert.equal(resolveEffectiveMemberConcurrency(member), maxConcurrency);
  }
  assert.equal(resolveEffectiveMemberConcurrency({}, multiplied), 3);
});

test("inactive Commander prompts retain v0.14.0 bytes and active prompts describe elevated limits and lock rules", () => {
  const [preset] = parseTeamSettings({}).presets;
  const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs, concurrencyMode: "target", targetConcurrency: 128 });
  for (const swarmMode of [undefined, resolveSwarmModeState(), resolveSwarmModeState(opened, nowMs + 24 * hour)]) {
    const prompt = buildCommanderPrompt({ preset, hostPlatform: "darwin", swarmMode });
    assert.equal(prompt.length, 1798);
    assert.equal(sha256(prompt), "a83d5a7bf5edbbf7486e532029c13183834fbadf7b827909a1aac0c700ae5d0a");
  }
  const prompt = buildCommanderPrompt({
    preset: { ...preset, commanderExtraInstructions: "extra" }, hostPlatform: "darwin",
    swarmMode: resolveSwarmModeState(opened, nowMs), enableFreefallMcp: true,
  });
  assert.match(prompt, /backend 并行 128/);
  assert.match(prompt, /explorer 并行 128/);
  assert.match(prompt, /### 调度与协作[\s\S]*### Swarm 并行模式[\s\S]*### 桌面操作[\s\S]*### 补充指令/);
  const section = prompt.slice(prompt.indexOf("### Swarm"), prompt.indexOf("### 桌面操作")).trim();
  assert.ok(section.length <= 240);
  assert.match(section, /目标 128.*剩余.*1440.*临时解除.*fable.*6.0–6.2.*astra.*≤1/);
  assert.match(section, /拆片并行扇出.*create_workspace\(isolation: "worktree"\).*审diff合入/);
  assert.match(section, /Freefall=1.*设备锁严格串行.*恢复常规上限.*不中断/);
});

test("v0.15 to v0.14 rollback handles values and v9 envelopes without mutating any preset", () => {
  const values = {
    swarmMode: buildSwarmModeTogglePatch(undefined, true, { nowMs }),
    presets: [{ members: [{ maxConcurrency: 128, id: "a" }, { maxConcurrency: 6 }] },
      { members: [{ maxConcurrency: 1 }, { maxConcurrency: 7 }, {}] }],
    desktopQA: { maxDesktopConcurrency: 1 }, extra: true,
  };
  const saved = structuredClone(values);
  const expected = {
    presets: [{ members: [{ maxConcurrency: 6, id: "a" }, { maxConcurrency: 6 }] },
      { members: [{ maxConcurrency: 1 }, { maxConcurrency: 6 }, {}] }],
    desktopQA: { maxDesktopConcurrency: 1 }, extra: true,
  };
  assert.deepEqual(downgradeTeamSettingsV015ToV014(values), expected);
  assert.deepEqual(downgradeTeamSettingsV015ToV014({ version: 9, values }), { version: 9, values: expected });
  assert.deepEqual(downgradeTeamSettingsV015ToV014(expected), expected);
  assert.deepEqual(values, saved);
  assert.equal(downgradeTeamSettingsV015ToV014(null), null);
});
