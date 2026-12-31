import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractRoleIdFromTitle, findMatchingExcludedDirectory, findMemberByRole, isSubagentLabels,
  normalizeDirectoryPath, readLabelValue, resolveEffectiveTeamConfig, resolveSessionIdentity, resolveSubagentRoleId, resolveWorkspaceOverride,
} from "../policy.ts";
import {
  applySessionMemberOverridesToPreset, computeMemberConfigFingerprint, computeTeamSyncFingerprint, createDefault3dModelingPreset, createDefaultPresets,
  downgradeTeamSettingsV017ToV016, downgradeTeamSettingsV016ToV015, downgradeTeamSettingsV015ToV014,
  DEFAULT_TEAM_SETTINGS, filterActiveSessionMemberOverrides, formatProviderModel, getMemberModelSpecs, LABEL_KEYS, METADATA_KEYS, migrateTeamSettings, migrateToV8,
  PARENT_AGENT_ID_LABEL, parseSessionMemberOverrides, parseTeamSettings, teamSettings, TeamMemberSchema, TeamPresetSchema,
  type TeamSettingsValues,
} from "../settings.ts";

const homeDir = "/Users/tester";
const modelingPreset = createDefault3dModelingPreset();

test("v9 saves an explicit Swarm depth and keeps legacy settings free of an implicit depth", () => {
  assert.equal(Object.hasOwn(DEFAULT_TEAM_SETTINGS, "swarmMode"), false);
  const legacy = parseTeamSettings({ swarmMode: { enabled: true, durationHours: null } });
  assert.ok(legacy.swarmMode);
  assert.equal(Object.hasOwn(legacy.swarmMode, "maxDepth"), false);
  for (const maxDepth of [1, 2] as const) {
    const raw: TeamSettingsValues = { ...legacy, swarmMode: { ...legacy.swarmMode, maxDepth } };
    const saved = parseTeamSettings(migrateTeamSettings(raw, 9));
    assert.deepEqual(saved, raw);
    assert.deepEqual(downgradeTeamSettingsV017ToV016(saved), legacy);
  }
});

test("v0.17 rollback strips only swarmMode.maxDepth and composes through v0.14 for raw and wrapped settings", () => {
  const swarm = {
    enabled: true, concurrencyMode: "target", targetConcurrency: 128, multiplier: 8, durationHours: 2,
    activatedAt: 1_800_000_000_000, expiresAt: 1_800_007_200_000, custom: { maxDepth: 7 },
  };
  const scoped = { ...swarm, providers: ["codex"], providerPolicy: "override" };
  const common = {
    maxDepth: "custom", workspaceOverrides: { "/project": { enabled: true } },
    presets: [{ id: "a", members: [{ maxConcurrency: 128, maxDepth: 4 }] }, { id: "b", members: [{ maxConcurrency: 2 }] }],
  };
  const values = { ...common, swarmMode: { ...scoped, maxDepth: 1 } };
  const v014 = {
    ...common, presets: [{ id: "a", members: [{ maxConcurrency: 6, maxDepth: 4 }] }, common.presets[1]],
  };
  for (const wrap of [(values: unknown) => values, (values: unknown) => ({ version: 9, values, extra: "preserve" })]) {
    const raw = wrap(values);
    const saved = structuredClone(raw);
    const v016 = downgradeTeamSettingsV017ToV016(raw);
    assert.deepEqual(v016, wrap({ ...common, swarmMode: scoped }));
    assert.deepEqual(downgradeTeamSettingsV017ToV016(v016), v016);
    const v015 = downgradeTeamSettingsV016ToV015(v016);
    assert.deepEqual(v015, wrap({ ...common, swarmMode: swarm }));
    assert.deepEqual(downgradeTeamSettingsV015ToV014(v015), wrap(v014));
    assert.deepEqual(raw, saved);
  }
  for (const raw of [null, undefined, 1, "x", [], {}, { swarmMode: null }, { swarmMode: [] }, { version: 9, values: null }]) {
    assert.deepEqual(downgradeTeamSettingsV017ToV016(raw), raw);
  }
});

test("single-model fingerprints match the v3 canonical bytes and long-value hash", () => {
  const primary = { provider: " CODEX ", model: " gpt-5.4 ", thinkingOptionId: " high ", modeId: " plan ", features: { z: false, a: "ok" } };
  const long = { ...primary, features: { a: "顾问🚀".repeat(170) } };
  for (const fields of [{}, { additionalModels: [] }]) {
    assert.equal(computeMemberConfigFingerprint({ ...primary, ...fields }),
      '{"provider":"codex","model":"gpt-5.4","thinkingOptionId":"high","modeId":"plan","features":{"a":"ok","z":false}}');
    assert.equal(computeMemberConfigFingerprint({ ...long, ...fields }), "[780,1628940704,576220406]");
  }
});

test("model pool validation caps candidates and rejects auto or duplicate provider and model pairs", () => {
  const [preset] = createDefaultPresets();
  const primary = { ...preset.members[0], provider: "Codex", model: " one " };
  const candidate = { provider: " Claude ", model: " two " };
  const saved = TeamMemberSchema.parse({ ...primary, additionalModels: [candidate, { provider: "codex", model: "two" }] });
  assert.deepEqual(getMemberModelSpecs(saved), [
    { provider: "Codex", model: "one", thinkingOptionId: "", modeId: "", features: {} },
    { provider: "Claude", model: "two", thinkingOptionId: "", modeId: "", features: {} },
    { provider: "codex", model: "two", thinkingOptionId: "", modeId: "", features: {} },
  ]);
  assert.deepEqual(getMemberModelSpecs({ ...saved, provider: " AUTO " }), []);
  for (const additionalModels of [
    [{ provider: "codex", model: "one" }],
    [candidate, { provider: "claude", model: "two" }],
    [{ provider: " aUtO ", model: "two" }],
    Array.from({ length: 6 }, (_, index) => ({ provider: "codex", model: `model-${index}` })),
  ]) assert.equal(TeamMemberSchema.safeParse({ ...primary, additionalModels }).success, false);
  assert.equal(TeamMemberSchema.safeParse({ ...primary, provider: " AUTO ", additionalModels: [candidate] }).success, false);
  assert.equal(TeamMemberSchema.safeParse({
    ...primary, model: "group/one", additionalModels: [{ provider: "codex/group", model: "one" }],
  }).success, false);
});

test("pool fingerprints preserve order and session overrides temporarily lock the configured pool", () => {
  const [base] = createDefaultPresets();
  const member = TeamMemberSchema.parse({
    ...base.members[0], provider: "codex", model: "one",
    additionalModels: [
      { provider: "codex", model: "two", features: { trace: false, detail: "normal" } },
      { provider: "claude", model: "three", modeId: "plan" },
    ],
  });
  const [one, two] = member.additionalModels;
  const fingerprint = computeMemberConfigFingerprint(member);
  assert.equal(computeMemberConfigFingerprint({
    ...member, additionalModels: [{ ...one, provider: " CODEX ", model: " two ", features: { detail: "normal", trace: false } }, two],
  }), fingerprint);
  const reordered = { ...member, additionalModels: [two, one] };
  assert.notEqual(computeMemberConfigFingerprint(reordered), fingerprint);
  const settings = parseTeamSettings({ presets: [{ ...base, members: [member] }] });
  const reconfigured = parseTeamSettings({ presets: [{ ...base, members: [reordered] }] });
  assert.notEqual(computeTeamSyncFingerprint(settings), computeTeamSyncFingerprint(reconfigured));
  const override = { provider: "codex", model: "temporary", baseFingerprint: fingerprint };
  const metadata = { [METADATA_KEYS.memberOverrides]: { backend: override } };
  assert.deepEqual(resolveEffectiveTeamConfig({ settings, metadata }).preset.members[0], {
    ...member, model: "temporary", additionalModels: [],
  });
  assert.deepEqual(resolveEffectiveTeamConfig({ settings }).preset.members[0], member);
  assert.deepEqual(resolveEffectiveTeamConfig({ settings: reconfigured, metadata }).sessionMemberOverrides, {});
});

test("member fingerprints normalize Auto and key order and fit the metadata field", () => {
  const base = { ...createDefaultPresets()[0].members[0], features: { trace: false, detail: "normal" } };
  const fingerprint = computeMemberConfigFingerprint(base);
  assert.deepEqual(JSON.parse(fingerprint), {
    provider: "auto", model: "", thinkingOptionId: "", modeId: "", features: { detail: "normal", trace: false },
  });
  assert.equal(fingerprint, computeMemberConfigFingerprint({
    ...base, provider: " AUTO ", model: "ignored", features: { detail: "normal", trace: false },
  }));
  const explicit = { ...base, provider: "codex", model: "one" };
  assert.notEqual(computeMemberConfigFingerprint(explicit), computeMemberConfigFingerprint({ ...explicit, model: "two" }));
  assert.notEqual(computeMemberConfigFingerprint(explicit), computeMemberConfigFingerprint({ ...explicit, modeId: "plan" }));
  const long = { ...explicit, features: { a: "x".repeat(600) } };
  const bounded = computeMemberConfigFingerprint(long);
  assert.ok(bounded.length <= 512);
  assert.notEqual(bounded, computeMemberConfigFingerprint({ ...long, features: { a: `${long.features.a}y` } }));
});

test("Freefall defaults off for existing v8 settings and does not change team sync plans", () => {
  const { enableFreefallMcp, desktopQA, ...legacy } = parseTeamSettings({ defaultPresetId: modelingPreset.id, showComposerControl: false });
  assert.equal(enableFreefallMcp, false);
  assert.equal(migrateToV8(legacy, 8), legacy);
  const restored = parseTeamSettings(legacy);
  assert.deepEqual(restored, { ...legacy, desktopQA, enableFreefallMcp: false });
  const optedIn = parseTeamSettings({ ...legacy, enableFreefallMcp: true });
  assert.equal(optedIn.enableFreefallMcp, true);
  assert.equal(computeTeamSyncFingerprint(restored), computeTeamSyncFingerprint(optedIn));
  assert.throws(() => parseTeamSettings({ enableFreefallMcp: "false" }));
});

test("team sync fingerprints ignore copy edits and normalize directory and override order", () => {
  const original = parseTeamSettings({
    excludedDirectories: ["~/tmp/", "/test//files"],
    workspaceOverrides: { two: { enabled: false }, one: { enabled: true } },
  });
  const changed = parseTeamSettings({
    ...original, excludedDirectories: ["/test/files/", "~/tmp"],
    workspaceOverrides: { one: { enabled: true }, two: { enabled: false } },
  });
  changed.showComposerControl = false;
  changed.enforceMemberDefaultsOnCreate = false;
  Object.assign(changed.presets[0], { name: "Team", description: "New", commanderExtraInstructions: "Extra" });
  Object.assign(changed.presets[0].members[0], { name: "New name", responsibilities: "New duty", rolePrompt: "Extra" });
  assert.equal(computeTeamSyncFingerprint(original), computeTeamSyncFingerprint(changed));
  Object.assign(changed.presets[0].members[0], { provider: "codex", model: "other" });
  assert.notEqual(computeTeamSyncFingerprint(original), computeTeamSyncFingerprint(changed));
  assert.notEqual(computeTeamSyncFingerprint(original), computeTeamSyncFingerprint({ ...original, enabled: false }));
});

test("settings take precedence over a superseded override while legacy overrides remain active", () => {
  const [preset] = createDefaultPresets();
  const overrides = {
    BACKEND: { provider: "codex", model: "session-model", baseFingerprint: computeMemberConfigFingerprint(preset.members[0]) },
    frontend: { provider: "codex", model: "legacy-model" },
    removed: { provider: "auto", model: "" },
  };
  assert.deepEqual(filterActiveSessionMemberOverrides(preset, overrides), {
    active: { backend: overrides.BACKEND, frontend: overrides.frontend },
    supersededRoleIds: ["removed"],
  });
  const changed = {
    ...preset,
    members: preset.members.map((member) => ({ ...member, provider: "codex", model: "settings-model" })),
  };
  assert.deepEqual(filterActiveSessionMemberOverrides(changed, overrides), {
    active: { frontend: overrides.frontend },
    supersededRoleIds: ["backend", "removed"],
  });
  const effective = resolveEffectiveTeamConfig({
    settings: parseTeamSettings({ presets: [changed] }),
    metadata: { [METADATA_KEYS.memberOverrides]: overrides },
  });
  assert.deepEqual(effective.sessionMemberOverrides, { frontend: overrides.frontend });
  assert.deepEqual(effective.preset.members.slice(0, 2).map(({ model }) => model), ["settings-model", "legacy-model"]);
});

test("session override parsing normalizes roles and discards malformed entries and permission fields", () => {
  const metadata = {
    [METADATA_KEYS.memberOverrides]: {
      " Backend ": { provider: "codex", model: " gpt-5.4 ", modeId: "full-access", features: { trace: true } },
      FrontEnd: { provider: "auto" },
      qa: { provider: "codex" },
      explorer: { provider: "auto", features: { invalid: null } },
      reviewer: null,
      "invalid role": { provider: "auto" },
    },
  };
  assert.deepEqual(parseSessionMemberOverrides(metadata), {
    backend: { provider: "codex", model: "gpt-5.4", features: { trace: true } },
    frontend: { provider: "auto", model: "" },
  });
  for (const raw of [undefined, null, [], false, "broken"]) {
    assert.deepEqual(parseSessionMemberOverrides({ [METADATA_KEYS.memberOverrides]: raw }), {});
  }
});

test("session overrides inherit defaults from the exact provider/model pair", () => {
  const [base] = createDefaultPresets();
  const backend = {
    ...base.members[0], provider: "codex", model: "gpt-5.4", modeId: "full-access",
    thinkingOptionId: "high", features: { service_tier: "default" },
    additionalModels: [{ provider: "codex", model: "slot-two", modeId: "plan", thinkingOptionId: "low", features: { trace: true } }],
  };
  const preset = { ...base, members: [backend, ...base.members.slice(1)] };
  const same = applySessionMemberOverridesToPreset(preset, { backend: { provider: "CODEX", model: "gpt-5.4" } });
  assert.deepEqual(same.members[0], { ...backend, provider: "CODEX", additionalModels: [] });
  assert.notEqual(same.members[0].features, backend.features);
  assert.equal(same.members[1], preset.members[1]);
  const secondary = applySessionMemberOverridesToPreset(preset, { backend: { provider: "CODEX", model: "slot-two" } });
  assert.deepEqual(secondary.members[0], { ...backend, ...backend.additionalModels[0], provider: "CODEX", additionalModels: [] });
  for (const model of ["off-pool", "SLOT-TWO"]) {
    const unmatched = applySessionMemberOverridesToPreset(preset, { backend: { provider: "codex", model } });
    assert.deepEqual(unmatched.members[0], { ...backend, model, modeId: "", thinkingOptionId: "", features: {}, additionalModels: [] });
  }

  const other = applySessionMemberOverridesToPreset(preset, {
    backend: { provider: "claude", model: "sonnet", thinkingOptionId: "medium", features: { trace: false } },
  });
  assert.deepEqual(other.members[0], {
    ...backend, provider: "claude", model: "sonnet", modeId: "", thinkingOptionId: "medium", features: { trace: false }, additionalModels: [],
  });
  const automatic = applySessionMemberOverridesToPreset(preset, { backend: { provider: "auto", model: "ignored" } });
  assert.deepEqual(automatic.members[0], { ...backend, provider: "auto", model: "", modeId: "", thinkingOptionId: "", features: {}, additionalModels: [] });
  assert.equal(preset.members[0], backend);

  const settings = parseTeamSettings({ presets: [preset] });
  const metadata = { [METADATA_KEYS.memberOverrides]: { BACKEND: { provider: "claude", model: "sonnet" } } };
  const effective = resolveEffectiveTeamConfig({ settings, metadata });
  assert.deepEqual(effective.sessionMemberOverrides, { backend: { provider: "claude", model: "sonnet" } });
  assert.deepEqual(effective.preset.members[0], { ...backend, provider: "claude", model: "sonnet", modeId: "", thinkingOptionId: "", features: {}, additionalModels: [] });
  assert.deepEqual(resolveEffectiveTeamConfig({ settings }).preset.members[0], backend);
});

test("the host setting defines the full default team and independent snapshots", () => {
  assert.equal(teamSettings.id, "team");
  assert.equal(teamSettings.scope, "host");
  assert.equal(teamSettings.version, 10);
  assert.equal(teamSettings.migrate, migrateTeamSettings);
  assert.deepEqual(parseTeamSettings({}), DEFAULT_TEAM_SETTINGS);
  const { defaultPresetId, presets: [preset], ...settings } = DEFAULT_TEAM_SETTINGS;
  assert.deepEqual(settings, {
    enabled: true, autoApplyToNewTopLevelAgents: true, autoArchiveStaleSubagents: true, allowCommanderSessionRename: false, showComposerControl: true,
    enforceMemberDefaultsOnCreate: true, desktopQA: DEFAULT_TEAM_SETTINGS.desktopQA, enableFreefallMcp: false, excludedDirectories: [], workspaceOverrides: {},
  });
  assert.equal(defaultPresetId, "default-fullstack");
  assert.equal(preset.id, defaultPresetId);
  assert.equal(preset.name, "全栈开发团队");
  assert.equal(preset.description, "自动适配当前宿主机可用模型，指挥统筹派发不直接改代码");
  assert.equal(preset.commanderNoDirectEdit, true);
  assert.deepEqual(preset.members.map(({ roleId, enabled, provider, model, thinkingOptionId, modeId, features }) =>
    [roleId, enabled, provider, model, thinkingOptionId, modeId, features]), [
    ["backend", true, "auto", "", "", "", {}],
    ["frontend", true, "auto", "", "", "", {}],
    ["advisor", true, "auto", "", "", "", {}],
    ["devops", true, "auto", "", "", "", {}],
    ["reviewer", false, "auto", "", "", "", {}],
    ["qa", false, "auto", "", "", "", {}],
    ["explorer", false, "auto", "", "", "", {}],
  ]);
  assert.ok(preset.members.every((member) => member.responsibilities && member.rolePrompt));
  assert.equal(preset.members[2].name, "架构顾问");
  assert.match(preset.members[2].responsibilities, /只读.*独立第二意见/);
  assert.match(preset.members[2].rolePrompt, /绝不编辑、创建或删除任何文件/);
  assert.equal(preset.members[3].name, "运维与部署");
  assert.equal(preset.members[3].id, "devops");
  assert.equal(preset.members[3].maxConcurrency, 1);
  assert.deepEqual(preset.members[3].additionalModels, []);
  assert.deepEqual(new Set(preset.members.map((member) => formatProviderModel(member.provider, member.model))), new Set([
    "auto",
  ]));
  const independent = parseTeamSettings({});
  independent.presets[0].members[0].features.service_tier = "priority";
  independent.presets[0].members.pop();
  assert.deepEqual(parseTeamSettings({}).presets, createDefaultPresets());
  assert.equal(createDefaultPresets()[0].members.length, 7);
  assert.deepEqual(createDefaultPresets()[0].members[0].features, {});
});

test("the Blender team follows the full-stack default and has four core and three on-demand auto roles", () => {
  const presets = createDefaultPresets();
  assert.deepEqual(presets.map(({ id }) => id), ["default-fullstack", "default-3d-modeling"]);
  assert.deepEqual(DEFAULT_TEAM_SETTINGS.presets, presets);
  assert.equal(resolveEffectiveTeamConfig({ settings: DEFAULT_TEAM_SETTINGS }).presetId, "default-fullstack");
  const [, preset] = presets;
  assert.deepEqual(preset, modelingPreset);
  assert.equal(preset.name, "3D 建模团队");
  assert.equal(preset.description, "面向 Blender 3D 建模、材质灯光、视觉评审与 GLB/资产导出，单场景防并发写冲突");
  assert.equal(preset.commanderNoDirectEdit, true);
  assert.match(preset.commanderExtraInstructions, /Blender.*严禁并发写.*活跃场景.*\.blend/);
  assert.deepEqual(preset.members.map(({ roleId, name, enabled, maxConcurrency }) => [roleId, name, enabled, maxConcurrency]), [
    ["modeler", "几何建模师", true, 2], ["lookdev", "材质灯光师", true, 2],
    ["art-director", "视觉顾问", true, 2], ["exporter", "导出与验收", true, 1],
    ["rigger", "绑定与动画师", false, 1], ["concept", "概念与参考设计", false, 2],
    ["scene-scout", "场景侦察员", false, 3],
  ]);
  for (const member of preset.members) {
    const { id, roleId, provider, model, thinkingOptionId, modeId, features, additionalModels } = member;
    assert.equal(id, roleId);
    assert.deepEqual([provider, model, thinkingOptionId, modeId, features, additionalModels], ["auto", "", "", "", {}, []]);
    assert.ok(member.responsibilities && member.rolePrompt, roleId);
  }
  preset.members[0].features.trace = true;
  assert.deepEqual(preset.members[1].features, {});
  assert.deepEqual(createDefault3dModelingPreset(), modelingPreset);
});

test("v7 adds only the Blender team, preserving a deleted DevOps role, custom default and active pool override", () => {
  const [fullstack] = createDefaultPresets();
  const backend = TeamMemberSchema.parse({
    ...fullstack.members[0], provider: "codex", model: "primary", maxConcurrency: 5, features: { trace: true },
    additionalModels: [{ provider: "claude", model: "second", thinkingOptionId: "high", modeId: "plan" }],
  });
  const saved = { ...fullstack, name: "My team", members: [backend, ...fullstack.members.slice(1).filter(({ roleId }) => roleId !== "devops")] };
  const custom = { ...fullstack, id: "custom", members: [] };
  const original = { defaultPresetId: custom.id, presets: [saved, custom], workspaceOverrides: { repo: { presetId: saved.id } } };
  const snapshot = structuredClone(original);
  const overrides = { backend: { provider: "claude", model: "second", baseFingerprint: computeMemberConfigFingerprint(backend) } };
  const migrated = migrateToV8(original, 7);
  assert.deepEqual(migrated, { ...snapshot, presets: [...snapshot.presets, modelingPreset] });
  assert.deepEqual(original, snapshot);
  assert.strictEqual(migrateToV8(migrated, 7), migrated);
  const settings = parseTeamSettings(migrated);
  assert.equal(resolveEffectiveTeamConfig({ settings }).presetId, custom.id);
  const effective = resolveEffectiveTeamConfig({ settings, workspaceId: "repo", metadata: { [METADATA_KEYS.memberOverrides]: overrides } });
  assert.deepEqual(effective.basePreset, saved);
  assert.deepEqual(effective.sessionMemberOverrides, overrides);
  assert.equal(effective.preset.members[0].model, "second");
  assert.equal(effective.preset.members[0].maxConcurrency, 5);
});

test("older settings keep a customized Blender preset in place and v8 never reinstates a deleted preset", () => {
  const [fullstack] = createDefaultPresets();
  for (const id of [modelingPreset.id, modelingPreset.id.toUpperCase()]) {
    const custom = { ...modelingPreset, id, name: "Studio", commanderExtraInstructions: "Custom", members: [
      { ...modelingPreset.members[0], provider: "codex", model: "gpt-6.3-astra", maxConcurrency: 4 },
    ] };
    const original = { defaultPresetId: id, presets: [custom, fullstack] };
    const snapshot = structuredClone(original);
    for (const version of [1, 5, 6, 7]) {
      assert.deepEqual(migrateToV8(original, version), snapshot);
    }
    assert.strictEqual(migrateToV8(original, 7), original);
  }
  const current = { presets: [fullstack] };
  for (const version of [8, 9]) assert.strictEqual(migrateToV8(current, version), current);
  for (const invalid of [null, [], "broken", { presets: null }]) assert.strictEqual(migrateToV8(invalid, 7), invalid);
});

test("implicit presets preserve pre-v6 full-stack limits and always use the Blender team's own limits", () => {
  for (const version of [1, 5, 6, 7]) {
    const original = { enabled: false };
    const migrated = migrateToV8(original, version);
    if (version >= 6) assert.strictEqual(migrated, original);
    const settings = parseTeamSettings(migrated);
    assert.equal(settings.enabled, false);
    assert.deepEqual(settings.presets[0].members.map(({ maxConcurrency }) => maxConcurrency),
      version < 6 ? [1, 1, 1, 1, 1, 1, 1] : [2, 2, 2, 1, 2, 3, 3]);
    assert.deepEqual(settings.presets[1], modelingPreset);
  }
});

test("settings migration replaces legacy high-cost models while preserving custom settings", () => {
  const legacy = {
    enabled: false,
    customSetting: "preserve me",
    presets: [{
      id: "custom", name: "Custom", commanderExtraInstructions: "Keep this",
      members: [
        { id: "one", roleId: "one", name: "One", provider: "codex", model: "auto/gpt-6.2-AsTrA", enabled: false },
        { id: "two", roleId: "two", name: "Two", provider: "codex", model: "auto/gpt-6.1-FABLE", features: { custom: true } },
        { id: "three", roleId: "three", name: "Three", provider: "codex", model: "auto/gpt-6.1-terra" },
      ],
    }],
  };
  const migrated = teamSettings.migrate!(legacy, 1) as typeof legacy;
  assert.equal(migrated.enabled, false);
  assert.equal(migrated.customSetting, "preserve me");
  assert.equal(migrated.presets[0].commanderExtraInstructions, "Keep this");
  assert.equal(migrated.presets[0].members[0].model, "auto/gpt-6.2-sol");
  assert.equal(migrated.presets[0].members[1].model, "auto/gpt-6.2-sol");
  assert.equal(migrated.presets[0].members[1].features?.custom, true);
  assert.equal(migrated.presets[0].members[2].model, "auto/gpt-6.1-terra");
  assert.equal((legacy.presets[0].members[0] as { model: string }).model, "auto/gpt-6.2-AsTrA");
  assert.deepEqual(teamSettings.migrate!(legacy, 2), {
    ...legacy, desktopQA: DEFAULT_TEAM_SETTINGS.desktopQA, enableFreefallMcp: false,
    presets: [...legacy.presets.map((preset) => ({
      ...preset, members: preset.members.map((member) => ({ ...member, additionalModels: [], maxConcurrency: 1 })),
    })), modelingPreset],
  });
});

test("v3 settings gain missing model arrays and DevOps while keeping active overrides", () => {
  const [preset] = createDefaultPresets();
  const { additionalModels: _defaultPool, ...backend } = {
    ...preset.members[0], provider: "codex", model: "gpt-5.4", modeId: "plan", features: { trace: true },
  };
  const [,, advisor, devops] = preset.members;
  const explicit = { ...advisor, enabled: false, name: "My advisor", provider: "codex", model: "auto/gpt-6.2-astra" };
  const original = { enabled: false, workspaceOverrides: { workspace: { enabled: true } }, presets: [
    { ...preset, commanderExtraInstructions: "Keep this", members: [backend, explicit] },
    { ...preset, id: "custom", members: [backend] },
  ] };
  const snapshot = structuredClone(original);
  const migrated = migrateToV8(original, 3);
  assert.deepEqual(migrated, { ...original, presets: [
    { ...original.presets[0], members: [{ ...backend, additionalModels: [] }, explicit, devops] },
    { ...original.presets[1], members: [{ ...backend, additionalModels: [] }] },
    modelingPreset,
  ] });
  const override = { provider: "codex", model: "session-model", baseFingerprint: computeMemberConfigFingerprint(backend) };
  assert.deepEqual(filterActiveSessionMemberOverrides(parseTeamSettings(migrated).presets[0], { backend: override }).active, { backend: override });
  assert.deepEqual(original, snapshot);
  assert.equal(migrateToV8(migrated, 4), migrated);
});

test("v2 settings add the advisor after frontend and preserve all existing configuration", () => {
  const [preset] = createDefaultPresets();
  const advisor = { ...preset.members[2], maxConcurrency: 1 };
  const backend = { ...preset.members[0], provider: "codex", model: "gpt-5.4", modeId: "plan", features: { trace: true } };
  const { members: [, frontend, , devops, reviewer] } = preset;
  const savedPreset = { ...preset, name: "My full-stack team", customField: "keep", members: [backend, frontend, reviewer] };
  const customPreset = { ...savedPreset, id: "custom" };
  const original = { enabled: false, defaultPresetId: customPreset.id, customSetting: true, presets: [savedPreset, customPreset] };
  const snapshot = structuredClone(original);
  const migrated = migrateToV8(original, 2);
  assert.deepEqual(migrated, { ...original, presets: [
    { ...savedPreset, members: [backend, frontend, advisor, devops, reviewer] }, customPreset, modelingPreset,
  ] });
  assert.deepEqual(original, snapshot);
  assert.deepEqual(migrateToV8(migrated, 2), migrated);
  assert.deepEqual(migrateToV8(original, 3), {
    ...original, presets: [{ ...savedPreset, members: [backend, frontend, devops, reviewer] }, customPreset, modelingPreset],
  });
});

test("v2 settings keep an existing customized advisor and append when frontend is absent", () => {
  const [preset] = createDefaultPresets();
  const [backend, , advisor, devops] = preset.members;
  const existing = { ...advisor, roleId: "AdViSoR", name: "Second opinion", enabled: false, provider: "codex", model: "gpt-5.4" };
  const customized = { presets: [{ ...preset, members: [existing, backend] }] };
  assert.deepEqual(migrateToV8(customized, 2), {
    presets: [{ ...preset, members: [existing, devops, backend] }, modelingPreset],
  });
  const withoutFrontend = { ...preset, members: [backend] };
  assert.deepEqual(migrateToV8({ presets: [withoutFrontend] }, 2), {
    presets: [{ ...withoutFrontend, members: [backend, { ...advisor, maxConcurrency: 1 }, devops] }, modelingPreset],
  });
});

test("v2 advisor insertion chooses a stable ID without claiming existing member IDs", () => {
  const [preset] = createDefaultPresets();
  const [, frontend, advisor, devops, reviewer] = preset.members;
  const architect = { ...advisor, roleId: "architect", name: "Custom Architect" };
  const other = { ...reviewer, id: "advisor-2" };
  const saved = { ...preset, members: [frontend, architect, other] };
  const original = { presets: [saved] };
  const migrated = migrateToV8(original, 2);
  assert.deepEqual(parseTeamSettings(migrated).presets[0].members, [frontend, { ...advisor, id: "advisor-3", maxConcurrency: 1 }, devops, architect, other]);
  assert.deepEqual(saved.members, [frontend, architect, other]);
  assert.strictEqual(migrateToV8(migrated, 2), migrated);
});

test("v4 duplicate member repair reserves existing IDs and preserves single-model fingerprints", () => {
  const [preset] = createDefaultPresets();
  const [backend, frontend, advisor, devops, reviewer, qa] = preset.members;
  const longId = "a".repeat(64);
  const members = [
    { ...backend, id: "advisor" },
    advisor,
    { ...frontend, id: "advisor-2" },
    { ...reviewer, id: longId },
    { ...qa, id: longId },
  ];
  const saved = { ...preset, members };
  const original = { presets: [saved] };
  const snapshot = structuredClone(original);
  const invalid = TeamPresetSchema.safeParse(saved);
  assert.equal(invalid.success, false);
  if (!invalid.success) {
    assert.deepEqual(invalid.error.issues.map(({ path }) => path), [["members", 1, "id"], ["members", 4, "id"]]);
  }
  const migrated = migrateToV8(original, 4);
  const repaired = parseTeamSettings(migrated).presets[0];
  assert.deepEqual(repaired.members.map(({ id }) => id), ["advisor", "advisor-3", "devops", "advisor-2", longId, `${longId.slice(0, 62)}-2`]);
  assert.deepEqual(repaired.members.filter(({ roleId }) => roleId !== devops.roleId).map(computeMemberConfigFingerprint),
    members.map(computeMemberConfigFingerprint));
  assert.deepEqual(original, snapshot);
  assert.strictEqual(migrateToV8(migrated, 4), migrated);
  assert.strictEqual(migrateToV8(migrated, 5), migrated);
});

test("v1 settings migrate legacy models before adding the advisor without mutating the input", () => {
  const [preset] = createDefaultPresets();
  const [backend, frontend, advisor, devops, reviewer] = preset.members;
  const oldBackend = { ...backend, provider: "codex", model: "auto/gpt-6.2-AsTrA", thinkingOptionId: "xhigh" };
  const oldReviewer = { ...reviewer, provider: "codex", model: "auto/gpt-6.1-FABLE" };
  const savedPreset = { ...preset, members: [oldBackend, frontend, oldReviewer] };
  const legacy = { presets: [savedPreset] };
  const snapshot = structuredClone(legacy);
  assert.deepEqual(migrateToV8(legacy, 1), {
    presets: [{ ...savedPreset, members: [
      { ...oldBackend, model: "auto/gpt-6.2-sol" }, frontend,
      { ...advisor, maxConcurrency: 1 }, devops, { ...oldReviewer, model: "auto/gpt-6.2-sol" },
    ] }, modelingPreset],
  });
  assert.deepEqual(legacy, snapshot);
});

test("v6 migration preserves saved capacities, model pools, and single-session override fingerprints", () => {
  const [preset] = createDefaultPresets();
  const [backend, frontend, advisor, devops, ...onDemand] = preset.members;
  const single = TeamMemberSchema.parse({
    ...backend, maxConcurrency: 5, provider: "codex", model: "one", modeId: "plan", features: { trace: true },
  });
  const pooled = TeamMemberSchema.parse({
    ...frontend, maxConcurrency: 4, provider: "codex", model: "two",
    additionalModels: [
      { provider: "claude", model: "three", modeId: "plan", features: { detail: "normal" } },
      { provider: "antigravity", model: "four", thinkingOptionId: "high" },
    ],
  });
  const original = { presets: [{ ...preset, members: [single, pooled, advisor, ...onDemand] }] };
  const overrides = {
    backend: { provider: "codex", model: "session-backend", baseFingerprint: computeMemberConfigFingerprint(single) },
    frontend: { provider: "claude", model: "three", baseFingerprint: computeMemberConfigFingerprint(pooled) },
  };
  const settings = parseTeamSettings(migrateToV8(original, 6));
  assert.deepEqual(settings.presets[1], modelingPreset);
  const effective = resolveEffectiveTeamConfig({ settings, metadata: { [METADATA_KEYS.memberOverrides]: overrides } });
  assert.deepEqual(effective.basePreset.members, [single, pooled, advisor, devops, ...onDemand]);
  assert.deepEqual(effective.sessionMemberOverrides, overrides);
  assert.deepEqual(effective.preset.members.slice(0, 2).map(({ model, maxConcurrency }) => [model, maxConcurrency]), [
    ["session-backend", 5], ["three", 4],
  ]);
});

test("settings validate required fields, role IDs, feature values and preset presence", () => {
  const member = { id: " custom ", roleId: " Api-v2 ", name: " API ", provider: " codex ", model: " model " };
  assert.deepEqual(TeamMemberSchema.parse(member), {
    id: "custom", roleId: "Api-v2", name: "API", provider: "codex", model: "model", enabled: true,
    thinkingOptionId: "", modeId: "", features: {}, additionalModels: [], maxConcurrency: 1, responsibilities: "", rolePrompt: "",
  });
  assert.equal(TeamMemberSchema.safeParse({ ...member, roleId: "bad role" }).success, false);
  assert.equal(TeamMemberSchema.safeParse({ ...member, features: { bad: [] } }).success, false);
  assert.equal(TeamMemberSchema.safeParse({ ...member, model: " " }).success, false);
  assert.deepEqual(TeamMemberSchema.parse({ ...member, provider: "auto", model: "" }).model, "");
  assert.throws(() => parseTeamSettings({ presets: [] }));
  assert.throws(() => parseTeamSettings({ enabled: "true" }));
});

test("excluded paths normalize home, slash runs and directory boundaries", () => {
  assert.equal(normalizeDirectoryPath(" ~//Downloads/// ", homeDir), `${homeDir}/Downloads`);
  assert.equal(normalizeDirectoryPath("~", homeDir), homeDir);
  assert.equal(normalizeDirectoryPath("~/folder/"), "~/folder");
  assert.equal(normalizeDirectoryPath("///"), "/");
  assert.equal(findMatchingExcludedDirectory(`${homeDir}/Downloads//notes/`, ["~/Downloads//"], homeDir), "~/Downloads//");
  assert.equal(findMatchingExcludedDirectory(`${homeDir}/Downloads`, ["~/Downloads"], homeDir), "~/Downloads");
  assert.equal(findMatchingExcludedDirectory(`${homeDir}/Downloads-old`, ["~/Downloads"], homeDir), null);
  assert.equal(findMatchingExcludedDirectory("/tmp/project", ["/"], homeDir), "/");
  assert.equal(findMatchingExcludedDirectory(null, ["/"], homeDir), null);
});

test("team enablement follows metadata, workspace, exclusion and global in order", () => {
  const cwd = `${homeDir}/Downloads/project`;
  const workspaceId = "workspace-1";
  const settings = parseTeamSettings({ excludedDirectories: ["~/Downloads"], workspaceOverrides: {
    [workspaceId]: { enabled: true }, "~/Downloads/project/": { enabled: false },
  } });
  const resolve = (metadata?: Record<string, unknown>, id: string | null = workspaceId, path = cwd) =>
    resolveEffectiveTeamConfig({ settings, workspaceId: id, cwd: path, metadata, homeDir });
  assert.equal(resolve({ [METADATA_KEYS.teamEnabled]: false }).enabled, false);
  assert.equal(resolve({ [METADATA_KEYS.teamEnabled]: false }).source, "agent-metadata");
  assert.equal(resolve({ [METADATA_KEYS.teamEnabled]: true }, null).enabled, true);
  assert.equal(resolve({ [METADATA_KEYS.teamEnabled]: "false" }).source, "workspace-override");
  assert.equal(resolve().enabled, true);
  assert.equal(resolve().excludedByDirectory, "~/Downloads");
  assert.equal(resolve(undefined, null).enabled, false);
  assert.equal(resolve(undefined, null).source, "workspace-override");
  assert.equal(resolve(undefined, null, `${cwd}/nested`).source, "excluded-directory");
  assert.equal(resolve(undefined, null, `/repo`).source, "global-default");
  assert.equal(resolve(undefined, null, `/repo`).enabled, true);
  for (const override of [{ enabled: false }, { autoApplyToNewTopLevelAgents: false }]) {
    assert.equal(resolveEffectiveTeamConfig({ settings: parseTeamSettings(override) }).enabled, false);
  }
  assert.deepEqual(resolveWorkspaceOverride(settings, { workspaceId, cwd, homeDir }), { enabled: true });
});

test("the global setting is a hard gate over session and workspace enablement", () => {
  const settings = parseTeamSettings({
    enabled: false,
    workspaceOverrides: { "workspace-1": { enabled: true } },
  });
  const effective = resolveEffectiveTeamConfig({
    settings,
    workspaceId: "workspace-1",
    cwd: "/project",
    metadata: { [METADATA_KEYS.teamEnabled]: true },
  });
  assert.equal(effective.enabled, false);
  assert.equal(effective.source, "global-default");
});

test("preset selection falls through valid IDs and role lookups search preferred then default", () => {
  const [base] = createDefaultPresets();
  const preset = (id: string) => TeamPresetSchema.parse({ ...base, id });
  const settings = parseTeamSettings({
    defaultPresetId: "default",
    presets: [preset("first"), preset("default"), preset("override"), preset("label"), preset("metadata")],
    workspaceOverrides: { "~/repo": { presetId: "override" } },
  });
  const context = { settings, cwd: `${homeDir}/repo/`, homeDir };
  const labels = { [LABEL_KEYS.preset]: "label" };
  assert.equal(resolveEffectiveTeamConfig({ ...context, labels, metadata: { [METADATA_KEYS.presetId]: "metadata" } }).presetId, "metadata");
  assert.equal(resolveEffectiveTeamConfig({ ...context, labels, metadata: { [METADATA_KEYS.presetId]: "missing" } }).presetId, "label");
  const quotedLabels = { [`"${LABEL_KEYS.preset}"`]: " label " };
  assert.equal(resolveEffectiveTeamConfig({ ...context, labels: quotedLabels }).presetId, "label");
  assert.equal(resolveEffectiveTeamConfig({ ...context, labels: quotedLabels, metadata: { [METADATA_KEYS.presetId]: "metadata" } }).presetId, "metadata");
  assert.equal(resolveEffectiveTeamConfig(context).presetId, "override");
  assert.equal(resolveEffectiveTeamConfig({ settings }).presetId, "default");
  assert.equal(resolveEffectiveTeamConfig({ settings: { ...settings, defaultPresetId: "missing" } }).presetId, "first");
  assert.equal(findMemberByRole(settings, " BACKEND ", "label")?.preset.id, "label");
  assert.equal(findMemberByRole(settings, "backend", "missing")?.preset.id, "default");
  assert.equal(findMemberByRole({ ...settings, defaultPresetId: "missing" }, "reviewer")?.preset.id, "first");
  assert.equal(findMemberByRole(settings, "unknown"), null);
});

test("readLabelValue prefers nonblank exact keys and falls back to quoted keys", () => {
  const key = LABEL_KEYS.role;
  const quoted = { [`"${key}"`]: " Advisor " };
  assert.equal(readLabelValue(undefined, key), null);
  assert.equal(readLabelValue(null, key), null);
  assert.equal(readLabelValue({ ...quoted, [key]: " Backend " }, key), "Backend");
  assert.equal(readLabelValue({ ...quoted, [key]: " " }, key), "Advisor");
  const malformedLabels = { ...quoted, [key]: 42 } as unknown as Record<string, string>;
  assert.equal(readLabelValue(malformedLabels, key), "Advisor");
  assert.equal(readLabelValue(quoted, key), "Advisor");
  assert.equal(readLabelValue({ [` '${key}' `]: " REVIEWER " }, key), "REVIEWER");
  assert.equal(readLabelValue({ [`'"${key}"'`]: " 'advisor' " }, key), "'advisor'");
  assert.equal(readLabelValue({ [`"${key}"`]: " " }, key), null);
});

test("readLabelValue does not match asymmetric quotes or alter internal key characters", () => {
  const key = LABEL_KEYS.role;
  assert.equal(readLabelValue({ [`"${key}'`]: "advisor", [`"${key}`]: "advisor", [`${key}'`]: "advisor" }, key), null);
  assert.equal(readLabelValue({ [key.replace(".", ".'")]: "advisor" }, key), null);
});

test("quoted session metadata uses the same identity and policy precedence as canonical keys", () => {
  const metadata = {
    "'paseo-team-manager.kind'": " Commander ", '"paseo-team-manager.enabled"': true,
    "'paseo-team-manager.presetId'": modelingPreset.id,
  };
  const child = { parentAgentId: "root", metadata };
  assert.partialDeepStrictEqual(resolveSessionIdentity(child), { kind: "nested-commander", commanderSource: "metadata" });
  assert.partialDeepStrictEqual(resolveSessionIdentity({ ...child, metadata: {
    ...metadata, [METADATA_KEYS.roleId]: " ", '"paseo-team-manager.role"': " Backend ",
  } }), {
    kind: "conflict", conflictReason: "role-and-commander-conflict", roleId: "backend", roleSource: "metadata",
    isCommander: false,
  });
  const settings = parseTeamSettings({ workspaceOverrides: { off: { enabled: false } } });
  const scope = { ...child, settings, workspaceId: "off" };
  assert.partialDeepStrictEqual(resolveEffectiveTeamConfig(scope), {
    enabled: true, source: "agent-metadata", presetId: modelingPreset.id,
  });
  assert.equal(resolveEffectiveTeamConfig({
    ...scope, metadata: { ...metadata, [METADATA_KEYS.teamEnabled]: false },
  }).enabled, false);
});

test("only parent labels identify children and role resolution prefers explicit values", () => {
  assert.equal(isSubagentLabels(undefined), false);
  assert.equal(isSubagentLabels({ [LABEL_KEYS.role]: "backend" }), false);
  assert.equal(isSubagentLabels({ [PARENT_AGENT_ID_LABEL]: "  " }), false);
  assert.equal(isSubagentLabels({ [PARENT_AGENT_ID_LABEL]: " parent " }), true);
  assert.equal(isSubagentLabels({ [`"${PARENT_AGENT_ID_LABEL}"`]: " parent " }), true);
  assert.equal(extractRoleIdFromTitle("  [API_v2-x] work"), "api_v2-x");
  assert.equal(extractRoleIdFromTitle("work [backend]"), null);
  assert.equal(extractRoleIdFromTitle("[-backend]"), null);
  assert.equal(extractRoleIdFromTitle(null), null);
  const title = "[frontend] work";
  const metadata = { [METADATA_KEYS.roleId]: " QA " };
  assert.equal(resolveSubagentRoleId({ labels: { [LABEL_KEYS.role]: " BACKEND " }, metadata, title }), "backend");
  assert.equal(resolveSubagentRoleId({ labels: { [`"${LABEL_KEYS.role}"`]: " ADVISOR " }, metadata, title }), "advisor");
  assert.equal(resolveSubagentRoleId({ labels: { [LABEL_KEYS.role]: " " }, metadata, title }), "qa");
  assert.equal(resolveSubagentRoleId({ metadata: { [METADATA_KEYS.roleId]: false }, title }), "frontend");
});

test("v1–v10 custom teams preserve model pools, modes, capacity and workspace/session overrides with Freefall off", () => {
  const member = TeamMemberSchema.parse({
    id: "my-id", roleId: "my-tester", name: "Custom", provider: "local", model: "preferred",
    modeId: "explicit", maxConcurrency: 5, features: { trace: true }, rolePrompt: "Custom instructions",
    additionalModels: [{ provider: "other", model: "fallback", modeId: "explicit-2", thinkingOptionId: "high" }],
  });
  const preset = TeamPresetSchema.parse({ id: "custom", name: "My preset", members: [member] });
  const saved = parseTeamSettings({
    presets: [preset, modelingPreset], defaultPresetId: preset.id,
    workspaceOverrides: { "project-A": { enabled: true, presetId: preset.id }, "project-B": { enabled: false } },
  });
  const { enableFreefallMcp, desktopQA, ...raw } = saved;
  const overrides = { "my-tester": { provider: "other", model: "fallback", baseFingerprint: computeMemberConfigFingerprint(member) } };
  const metadata = { [METADATA_KEYS.memberOverrides]: overrides };
  assert.equal(teamSettings.version, 10);
  assert.equal(enableFreefallMcp, false);
  assert.equal(desktopQA.enabled, false);
  for (let version = 1; version <= 10; version++) {
    const settings = parseTeamSettings(migrateTeamSettings(structuredClone(version >= 9 ? saved : raw), version));
    assert.deepEqual(settings, saved, "v" + version);
    const effective = resolveEffectiveTeamConfig({ settings, homeDir, workspaceId: "project-A", metadata });
    assert.deepEqual(effective.sessionMemberOverrides, overrides);
    assert.deepEqual(effective.basePreset.members, [member]);
    assert.equal(effective.preset.members[0].model, "fallback");
    assert.equal(effective.basePreset.members[0].modeId, "explicit");
    assert.equal(effective.preset.members[0].modeId, "explicit-2");
    assert.equal(computeTeamSyncFingerprint(settings), computeTeamSyncFingerprint({ ...settings, enableFreefallMcp: true }));
  }
});
