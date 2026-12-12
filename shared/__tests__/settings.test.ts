import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeMemberConfigFingerprint, computeTeamSyncFingerprint, createDefaultPresets, filterActiveSessionMemberOverrides,
  getMemberMaxConcurrency, MAX_MEMBER_CONCURRENCY, migrateTeamSettings, parseTeamSettings, TeamMemberSchema, TeamPresetSchema,
  type SessionMemberOverridesMap,
} from "../settings.ts";

const [preset, modelingPreset] = createDefaultPresets();
const [backend, frontend, advisor, devops, reviewer] = preset.members;

test("member concurrency defaults to one and the schema accepts only integers from one to six", () => {
  assert.equal(MAX_MEMBER_CONCURRENCY, 6);
  assert.equal(TeamMemberSchema.parse({ ...backend, maxConcurrency: undefined }).maxConcurrency, 1);
  for (const maxConcurrency of [1, 2, 3, 4, 5, 6]) {
    assert.equal(TeamMemberSchema.parse({ ...backend, maxConcurrency }).maxConcurrency, maxConcurrency);
  }
  for (const maxConcurrency of [0, 7, 1.5]) {
    assert.equal(TeamMemberSchema.safeParse({ ...backend, maxConcurrency }).success, false);
  }
  assert.equal(getMemberMaxConcurrency({}), 1);
  assert.equal(getMemberMaxConcurrency({ maxConcurrency: 0 }), 1);
  assert.equal(getMemberMaxConcurrency({ maxConcurrency: 2.9 }), 2);
  assert.equal(getMemberMaxConcurrency({ maxConcurrency: 12 }), MAX_MEMBER_CONCURRENCY);
  assert.equal(getMemberMaxConcurrency({ maxConcurrency: Number.NaN }), 1);
});

test("v6 migration repairs case-insensitive role duplicates without claiming reserved suffixes", () => {
  const longRole = "b".repeat(48);
  const original = { presets: [{ ...preset, members: [
    backend,
    { ...frontend, roleId: "  BACKEND  " },
    { ...backend, id: "reserved", roleId: "Backend-2" },
    { ...backend, id: "long-1", roleId: longRole },
    { ...backend, id: "long-2", roleId: longRole.toUpperCase() },
  ] }] };
  const invalid = TeamPresetSchema.safeParse(original.presets[0]);
  assert.equal(invalid.success, false);
  if (!invalid.success) {
    assert.deepEqual(invalid.error.issues.map(({ message, path }) => ({ message, path })), [1, 4].map((index) => ({
      message: "Duplicate team member roleId.", path: ["members", index, "roleId"],
    })));
  }
  const saved = structuredClone(original);
  const migrated = migrateTeamSettings(original, 5);
  assert.deepEqual(parseTeamSettings(migrated).presets[0].members.map(({ roleId }) => roleId),
    ["backend", "backend-3", "Backend-2", longRole, `${longRole.slice(0, 46)}-2`, "devops"]);
  assert.deepEqual(original, saved);
  assert.strictEqual(migrateTeamSettings(migrated, 5), migrated);
});

test("v5 migration fills saved members with one while new built-in defaults opt into parallelism", () => {
  const makeLegacyMember = ({ maxConcurrency: _maxConcurrency, ...member }: typeof backend) => member;
  const members = preset.members.filter(({ roleId }) => roleId !== "devops").map(makeLegacyMember);
  const original = { presets: [{ ...preset, members }, { ...preset, id: "custom", members: [
    { ...members[0], maxConcurrency: 4 }, members[1],
  ] }] };
  const migrated = migrateTeamSettings(original, 5);
  assert.deepEqual(migrated, { presets: [
    { ...original.presets[0], members: [
      ...members.slice(0, 3).map((member) => ({ ...member, maxConcurrency: 1 })),
      devops,
      ...members.slice(3).map((member) => ({ ...member, maxConcurrency: 1 })),
    ] },
    { ...original.presets[1], members: [original.presets[1].members[0], { ...members[1], maxConcurrency: 1 }] },
    modelingPreset,
  ] });
  assert.ok(members.every((member) => !Object.hasOwn(member, "maxConcurrency")));
  assert.strictEqual(migrateTeamSettings(migrated, 5), migrated);
  assert.deepEqual(parseTeamSettings(migrateTeamSettings({}, 5)).presets[0].members.map(getMemberMaxConcurrency), [1, 1, 1, 1, 1, 1, 1]);
});

test("v6 settings using implicit presets keep the current default capacities", () => {
  const original = { showComposerControl: false };
  const migrated = migrateTeamSettings(original, 6);
  assert.strictEqual(migrated, original);
  assert.deepEqual(parseTeamSettings(migrated).presets[0].members, preset.members);
  assert.deepEqual(parseTeamSettings({}).presets[0].members.map(({ roleId, maxConcurrency }) => [roleId, maxConcurrency]), [
    ["backend", 2], ["frontend", 2], ["advisor", 2], ["devops", 1], ["reviewer", 2], ["qa", 1], ["explorer", 3],
  ]);
});

test("v6 migration inserts DevOps after Advisor, then falls back to Frontend or the end", () => {
  const caseInsensitiveAdvisor = { ...advisor, roleId: "AdViSoR" };
  const caseInsensitiveFrontend = { ...frontend, roleId: "FrOnTeNd" };
  const custom = { ...preset, id: "custom", members: [backend, frontend, advisor, reviewer] };
  const scenarios = [
    { members: [backend, caseInsensitiveFrontend, caseInsensitiveAdvisor, reviewer], insertAt: 3 },
    { members: [backend, caseInsensitiveFrontend, reviewer], insertAt: 2 },
    { members: [backend, reviewer], insertAt: 2 },
    { members: undefined, insertAt: 0 },
  ];
  for (const { members, insertAt } of scenarios) {
    const original = { presets: [{ ...preset, members }, custom] };
    const migrated = migrateTeamSettings(original, 6) as typeof original;
    const saved = members ?? [];
    assert.deepEqual(migrated.presets[0].members, [...saved.slice(0, insertAt), devops, ...saved.slice(insertAt)]);
    assert.strictEqual(migrated.presets[1], custom);
    assert.strictEqual(migrateTeamSettings(migrated, 6), migrated);
    assert.deepEqual(migrateTeamSettings(original, 7), { presets: [...original.presets, modelingPreset] });
  }
});

test("v6 migration preserves existing DevOps and Ops roles regardless of case", () => {
  for (const roleId of ["DeVoPs", "OPS"]) {
    const existing = {
      ...devops, id: "my-ops", roleId, name: "Custom operations", enabled: false, maxConcurrency: 4,
      provider: "claude", model: "claude-sonnet", modeId: "plan", features: { trace: true },
    };
    const original = { presets: [{ ...preset, members: [backend, advisor, existing] }] };
    assert.deepEqual(migrateTeamSettings(original, 6), { presets: [...original.presets, modelingPreset] });
  }
});

test("v6 migration reserves DevOps IDs without filling missing saved concurrency", () => {
  const { maxConcurrency: _maxConcurrency, ...savedBackend } = { ...backend, id: "devops" };
  const savedFrontend = { ...frontend, id: "devops-2", maxConcurrency: 5 };
  const builtIn = { ...preset, members: [savedBackend, savedFrontend, reviewer] };
  const original = { presets: [builtIn] };
  const snapshot = structuredClone(original);
  const expected = { presets: [
    { ...builtIn, members: [savedBackend, savedFrontend, { ...devops, id: "devops-3" }, reviewer] },
    modelingPreset,
  ] };
  const migrated = migrateTeamSettings(original, 6);
  assert.deepEqual(migrated, expected);
  assert.deepEqual(migrateTeamSettings(original, 6), expected);
  assert.strictEqual(migrateTeamSettings(migrated, 6), migrated);
  assert.deepEqual(original, snapshot);
});

test("capacity changes the team sync fingerprint and preserves model fingerprints and overrides", () => {
  const primary = { ...backend, provider: "codex", model: "one" };
  const additionalModels = [{ provider: "claude", model: "two", modeId: "", thinkingOptionId: "", features: {} }];
  const primaryFingerprint = '{"provider":"codex","model":"one","thinkingOptionId":"","modeId":"","features":{}';
  const samples = [
    [primary, `${primaryFingerprint}}`],
    [{ ...primary, additionalModels }, `${primaryFingerprint},"additionalModels":[{"provider":"claude","model":"two","thinkingOptionId":"","modeId":"","features":{}}]}`],
  ] as const;
  for (const [member, expectedFingerprint] of samples) {
    const { maxConcurrency: _maxConcurrency, ...legacy } = member;
    const oldSettings = { presets: [{ ...preset, members: [legacy] }] };
    const upgraded = parseTeamSettings(migrateTeamSettings(oldSettings, 5));
    const latest = parseTeamSettings({ presets: [{ ...preset, members: [{ ...member, maxConcurrency: 5 }] }] });
    const fingerprint = computeMemberConfigFingerprint(legacy);
    assert.equal(fingerprint, expectedFingerprint);
    assert.notEqual(computeTeamSyncFingerprint(upgraded), computeTeamSyncFingerprint(latest));
    const overrides: SessionMemberOverridesMap = { backend: { provider: "codex", model: "session", baseFingerprint: fingerprint } };
    for (const { presets: [parsed] } of [upgraded, latest]) {
      assert.equal(computeMemberConfigFingerprint(parsed.members[0]), fingerprint);
      assert.deepEqual(filterActiveSessionMemberOverrides(parsed, overrides).active, overrides);
    }
  }
});
