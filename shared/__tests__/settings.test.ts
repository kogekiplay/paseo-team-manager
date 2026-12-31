import {
  applyDesktopQaPatch, DEFAULT_DESKTOP_QA_SETTINGS, DesktopQaSettingsSchema, downgradeTeamSettingsV9ToV8,
  resolveDesktopQaSettings,
} from "../desktop-qa-settings.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeMemberConfigFingerprint, computeTeamSyncFingerprint, createDefaultPresets, filterActiveSessionMemberOverrides,
  getMemberMaxConcurrency, MAX_MEMBER_CONCURRENCY, migrateTeamSettings, migrateToV8, parseTeamSettings, TeamMemberSchema, TeamPresetSchema,
  teamSettings, teamSettingsSchema, SETTINGS_VERSION, downgradeTeamSettingsV010ToV090, downgradeTeamSettingsV020ToV019,
  downgradeTeamSettingsV10ToV9, migrateV9ToV10,
  type SessionMemberOverridesMap,
} from "../settings.ts";

const [preset, modelingPreset] = createDefaultPresets();
const [backend, frontend, advisor, devops, reviewer] = preset.members;

const v9Reviewer = "按影响程度列出发现，附文件位置、触发条件与建议。保持只读。";
const v9Advisor = "仅做只读分析与决策建议，绝不编辑、创建或删除任何文件，不编写业务代码。先独立审视问题、约束、备选方案与已排除路径，再给出明确推荐结论、权衡依据与关键风险。";

test("review governance defaults separate reproducible blockers from optional hardening", () => {
  assert.match(reviewer.rolePrompt, /只读.*真实路径阻断.*正常使用.*复现.*前置条件.*文件位置.*影响/);
  assert.match(reviewer.rolePrompt, /理论边界\/可选加固.*不得.*阻断/);
  assert.match(reviewer.rolePrompt, /禁止.*防御性校验.*阻断.*收紧正常路径/);
  assert.match(advisor.rolePrompt, /只读分析与决策建议.*绝不编辑、创建或删除任何文件.*不编写业务代码/);
  assert.match(advisor.rolePrompt, /真实风险.*理论边界.*明确推荐.*权衡依据.*误伤.*极低概率.*过度校验/);
});

test("review governance migrates only exact v9 role defaults through the host entry point", () => {
  const members = [
    { ...reviewer, rolePrompt: v9Reviewer, enabled: true, maxConcurrency: 5 },
    { ...advisor, rolePrompt: v9Advisor, id: "advisor-2", roleId: "AdViSoR", model: "custom" },
    { ...backend, rolePrompt: v9Reviewer },
  ];
  const saved = { ...parseTeamSettings({}), presets: [{ ...preset, members }, modelingPreset] };
  const original = structuredClone(saved);
  const expected = { ...saved, presets: [{ ...preset, members: [
    { ...members[0], rolePrompt: reviewer.rolePrompt }, { ...members[1], rolePrompt: advisor.rolePrompt }, members[2],
  ] }, modelingPreset] };
  assert.deepEqual(migrateV9ToV10(saved), expected);
  for (const version of [8, 9]) {
    const migrated = migrateTeamSettings(saved, version);
    assert.deepEqual(migrated, expected);
    assert.notEqual(migrated, saved);
    assert.equal(migrateTeamSettings(migrated, 9), migrated);
  }
  assert.deepEqual(saved, original);
  assert.equal(migrateTeamSettings(saved, 10), saved);
  assert.equal(migrateTeamSettings(saved, 11), saved);
  assert.equal(computeTeamSyncFingerprint(saved), computeTeamSyncFingerprint(expected));
  assert.deepEqual(downgradeTeamSettingsV10ToV9(expected), original);
  const wrapped = { version: 10, revision: 7, values: expected };
  const projected = downgradeTeamSettingsV10ToV9(wrapped);
  assert.deepEqual(projected, { version: 9, revision: 7, values: original });
  assert.equal(downgradeTeamSettingsV10ToV9(projected), projected);
  assert.deepEqual(wrapped, { version: 10, revision: 7, values: migrateV9ToV10(original) });
});

test("review governance preserves customized prompts including whitespace, missing roles and custom teams", () => {
  for (const rolePrompt of ["", "我自己的审查规则", v9Reviewer + " ", "\n" + v9Advisor]) {
    const values = { presets: [
      { ...preset, members: [{ ...reviewer, rolePrompt }, { ...advisor, rolePrompt }] },
      { id: "custom", members: [{ ...advisor, rolePrompt }, backend] },
      { id: "empty", members: [] },
    ] };
    const original = structuredClone(values);
    assert.equal(migrateTeamSettings(values, 9), values);
    assert.equal(downgradeTeamSettingsV10ToV9(values), values);
    assert.deepEqual(values, original);
  }
  for (const raw of [null, 42, [], {}, { presets: null }, { presets: [null, {}, { members: [null] }] }]) {
    assert.equal(migrateTeamSettings(raw, 9), raw);
  }
});

test("v9 Swarm settings accept v0.15 data and exclude provider preferences from sync fingerprints", () => {
  const legacy = parseTeamSettings({ swarmMode: { enabled: true, durationHours: null } });
  assert.deepEqual(legacy.swarmMode?.providers, []);
  assert.equal(legacy.swarmMode?.providerPolicy, "filter");
  const scoped = parseTeamSettings({ ...legacy, swarmMode: { ...legacy.swarmMode, providers: ["codex"], providerPolicy: "override" } });
  assert.deepEqual(scoped.swarmMode, { ...legacy.swarmMode, providers: ["codex"], providerPolicy: "override" });
  assert.equal(computeTeamSyncFingerprint(scoped), computeTeamSyncFingerprint(legacy));
  assert.deepEqual(scoped.presets, legacy.presets);
  assert.equal(teamSettingsSchema.safeParse({ swarmMode: { providers: ["codex", " AUTO "] } }).success, false);
  assert.equal(teamSettingsSchema.safeParse({ swarmMode: { providerPolicy: "unknown" } }).success, false);
});

test("v10 stores explicit dispatch enforcement and v0.19 rollback strips only that Swarm field", () => {
  assert.equal(SETTINGS_VERSION, 10);
  const swarmMode = { enabled: true, autoDispatch: false, peerWake: true, fixedExpiresAt: 100 };
  const legacy = parseTeamSettings({ swarmMode });
  assert.equal(Object.hasOwn(legacy.swarmMode!, "enforceSwarmDispatch"), false);
  assert.equal(teamSettingsSchema.safeParse({ swarmMode: { enforceSwarmDispatch: "false" } }).success, false);
  const previous = { swarmMode: { ...swarmMode, extra: 1 }, enforceSwarmDispatch: "unrelated" };
  for (const enforceSwarmDispatch of [true, false]) {
    const settings = parseTeamSettings({ swarmMode: { ...swarmMode, enforceSwarmDispatch } });
    assert.deepEqual(settings.swarmMode, { ...legacy.swarmMode, enforceSwarmDispatch });
    assert.equal(computeTeamSyncFingerprint(settings), computeTeamSyncFingerprint(legacy));
    const values = { ...previous, swarmMode: { ...previous.swarmMode, enforceSwarmDispatch } };
    const envelope = { version: 9, revision: 7, values };
    const original = structuredClone(envelope);
    const raw = downgradeTeamSettingsV020ToV019(values);
    const projected = downgradeTeamSettingsV020ToV019(envelope);
    assert.deepEqual(raw, previous);
    assert.deepEqual(projected, { ...envelope, values: previous });
    assert.equal(downgradeTeamSettingsV020ToV019(raw), raw);
    assert.equal(downgradeTeamSettingsV020ToV019(projected), projected);
    assert.deepEqual(envelope, original);
  }
  for (const raw of [null, [], {}, { swarmMode: null }, previous, { version: 9, values: previous }]) {
    assert.equal(downgradeTeamSettingsV020ToV019(raw), raw);
  }
});

test("existing v9 settings gain automatic archiving without invalidating either sync fingerprint", () => {
  const { autoArchiveStaleSubagents, ...legacy } = parseTeamSettings({});
  assert.equal(autoArchiveStaleSubagents, true);
  assert.equal(teamSettings.version, 10);
  const current = parseTeamSettings(migrateTeamSettings(legacy, 9));
  assert.deepEqual(current, { ...legacy, autoArchiveStaleSubagents: true });
  const disabled = parseTeamSettings({ ...legacy, autoArchiveStaleSubagents: false });
  assert.equal(disabled.autoArchiveStaleSubagents, false);
  assert.equal(computeTeamSyncFingerprint(current), computeTeamSyncFingerprint(disabled));
  assert.equal(computeMemberConfigFingerprint(current.presets[0].members[0]), computeMemberConfigFingerprint(disabled.presets[0].members[0]));
  assert.equal(teamSettingsSchema.safeParse({ autoArchiveStaleSubagents: "false" }).success, false);
});

test("member concurrency defaults to one and accepts integers through 128", () => {
  assert.equal(MAX_MEMBER_CONCURRENCY, 128);
  assert.equal(TeamMemberSchema.parse({ ...backend, maxConcurrency: undefined }).maxConcurrency, 1);
  for (const maxConcurrency of [1, 2, 3, 4, 5, 6, 7, 64, 128]) {
    assert.equal(TeamMemberSchema.parse({ ...backend, maxConcurrency }).maxConcurrency, maxConcurrency);
  }
  for (const maxConcurrency of [0, 129, 1.5]) {
    assert.equal(TeamMemberSchema.safeParse({ ...backend, maxConcurrency }).success, false);
  }
  assert.equal(getMemberMaxConcurrency({}), 1);
  assert.equal(getMemberMaxConcurrency({ maxConcurrency: 0 }), 1);
  assert.equal(getMemberMaxConcurrency({ maxConcurrency: 2.9 }), 2);
  assert.equal(getMemberMaxConcurrency({ maxConcurrency: 129 }), MAX_MEMBER_CONCURRENCY);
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
  const migrated = migrateToV8(original, 5);
  assert.deepEqual(parseTeamSettings(migrated).presets[0].members.map(({ roleId }) => roleId),
    ["backend", "backend-3", "Backend-2", longRole, `${longRole.slice(0, 46)}-2`, "devops"]);
  assert.deepEqual(original, saved);
  assert.strictEqual(migrateToV8(migrated, 5), migrated);
});

test("v5 migration fills saved members with one while new built-in defaults opt into parallelism", () => {
  const makeLegacyMember = ({ maxConcurrency: _maxConcurrency, ...member }: typeof backend) => member;
  const members = preset.members.filter(({ roleId }) => roleId !== "devops").map(makeLegacyMember);
  const original = { presets: [{ ...preset, members }, { ...preset, id: "custom", members: [
    { ...members[0], maxConcurrency: 4 }, members[1],
  ] }] };
  const migrated = migrateToV8(original, 5);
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
  assert.strictEqual(migrateToV8(migrated, 5), migrated);
  assert.deepEqual(parseTeamSettings(migrateToV8({}, 5)).presets[0].members.map(getMemberMaxConcurrency), [1, 1, 1, 1, 1, 1, 1]);
});

test("v6 settings using implicit presets keep the current default capacities", () => {
  const original = { showComposerControl: false };
  const migrated = migrateToV8(original, 6);
  assert.strictEqual(migrated, original);
  assert.deepEqual(parseTeamSettings(migrated).presets[0].members, preset.members);
  assert.deepEqual(parseTeamSettings({}).presets[0].members.map(({ roleId, maxConcurrency }) => [roleId, maxConcurrency]), [
    ["backend", 2], ["frontend", 2], ["advisor", 2], ["devops", 1], ["reviewer", 2], ["qa", 3], ["explorer", 3],
  ]);
});

test("the three-slot QA default preserves saved v6, v8 and v9 limits and a single desktop lease", () => {
  assert.equal(parseTeamSettings({}).desktopQA.maxDesktopConcurrency, 1);
  for (const version of [6, 8, 9]) {
    for (let maxConcurrency = 1; maxConcurrency <= MAX_MEMBER_CONCURRENCY; maxConcurrency++) {
      const members = preset.members.map((member) => member.roleId === "qa" ? { ...member, maxConcurrency } : member);
      const saved = { presets: [{ ...preset, members }] };
      const settings = parseTeamSettings(migrateTeamSettings(saved, version));
      assert.equal(settings.presets[0].members.find(({ roleId }) => roleId === "qa")!.maxConcurrency, maxConcurrency);
      assert.equal(settings.desktopQA.maxDesktopConcurrency, 1);
    }
  }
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
    const migrated = migrateToV8(original, 6) as typeof original;
    const saved = members ?? [];
    assert.deepEqual(migrated.presets[0].members, [...saved.slice(0, insertAt), devops, ...saved.slice(insertAt)]);
    assert.strictEqual(migrated.presets[1], custom);
    assert.strictEqual(migrateToV8(migrated, 6), migrated);
    assert.deepEqual(migrateToV8(original, 7), { presets: [...original.presets, modelingPreset] });
  }
});

test("v6 migration preserves existing DevOps and Ops roles regardless of case", () => {
  for (const roleId of ["DeVoPs", "OPS"]) {
    const existing = {
      ...devops, id: "my-ops", roleId, name: "Custom operations", enabled: false, maxConcurrency: 4,
      provider: "claude", model: "claude-sonnet", modeId: "plan", features: { trace: true },
    };
    const original = { presets: [{ ...preset, members: [backend, advisor, existing] }] };
    assert.deepEqual(migrateToV8(original, 6), { presets: [...original.presets, modelingPreset] });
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
  const migrated = migrateToV8(original, 6);
  assert.deepEqual(migrated, expected);
  assert.deepEqual(migrateToV8(original, 6), expected);
  assert.strictEqual(migrateToV8(migrated, 6), migrated);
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
    const upgraded = parseTeamSettings(migrateToV8(oldSettings, 5));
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

test("v10 preserves the v1–7 pipeline and projects custom v8 values and envelopes without restoring deleted roles", () => {
  assert.equal(teamSettings.version, 10);
  for (let version = 1; version < 8; version++) {
    const old = { presets: [preset], enableFreefallMcp: true };
    const migrated = migrateTeamSettings(old, version);
    assert.deepEqual(migrated, { ...migrateToV8(old, version) as object,
      desktopQA: { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true } });
    assert.equal(parseTeamSettings(migrated).desktopQA.enabled, true);
  }
  for (const enabled of [true, false]) {
    const original = {
      defaultPresetId: "custom", excludedDirectories: ["/tmp/private"],
      workspaceOverrides: { isolated: { enabled: false, presetId: "custom" } },
      presets: [{ ...preset, id: "custom", members: [
        { ...backend, roleId: "custom-role", modeId: "prompt", maxConcurrency: 6, model: "custom/model" },
        advisor,
      ] }], enableFreefallMcp: enabled,
    };
    const upgraded = migrateTeamSettings(original, 8) as typeof original & { desktopQA: typeof DEFAULT_DESKTOP_QA_SETTINGS };
    assert.deepEqual(upgraded, { ...original, desktopQA: { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled } });
    assert.equal(upgraded.presets, original.presets);
    assert.equal(migrateTeamSettings(upgraded, 9), upgraded);
    assert.deepEqual(downgradeTeamSettingsV9ToV8(upgraded), original);
    const projected = downgradeTeamSettingsV9ToV8({ version: 9, values: upgraded, revision: 42 });
    assert.deepEqual(projected, { version: 8, values: original, revision: 42 });
    assert.deepEqual(migrateTeamSettings(projected.values, projected.version), upgraded);
  }
});

test("desktopQA is authoritative and patches never reset unrelated policy or team fields", () => {
  assert.equal(parseTeamSettings({}).desktopQA.enabled, false);
  const enabled = parseTeamSettings({ enableFreefallMcp: true });
  assert.equal(enabled.desktopQA.enabled, true);
  assert.equal(resolveDesktopQaSettings({ enableFreefallMcp: true }).enabled, true);
  const changed = applyDesktopQaPatch(enabled, { strategy: "fast", settleMs: 201 });
  const disabled = applyDesktopQaPatch(changed, { enabled: false });
  assert.deepEqual(disabled.desktopQA, { ...DEFAULT_DESKTOP_QA_SETTINGS, strategy: "fast", settleMs: 201 });
  assert.equal(disabled.enableFreefallMcp, false);
  assert.equal(computeTeamSyncFingerprint(disabled), computeTeamSyncFingerprint(enabled));
  const conflict = { enableFreefallMcp: true, desktopQA: { enabled: false } };
  assert.equal(teamSettingsSchema.parse(conflict).enableFreefallMcp, false);
  assert.equal(parseTeamSettings(conflict).desktopQA.enabled, false);
  assert.deepEqual(migrateTeamSettings(conflict, 8), { ...conflict, enableFreefallMcp: false });
  assert.deepEqual(downgradeTeamSettingsV9ToV8(conflict), { enableFreefallMcp: false });
  for (const patch of [{ frameTimeoutMs: 500, settleMs: 500 }, { framePollMs: 49 }, { framePollMs: 101 },
    { settleMs: 2001 }, { frameTimeoutMs: 30001 }, { maxDesktopConcurrency: 2 }, { maxStepRetries: 2 },
    { mode: "foreground" }, { planner: "external" }, { decider: "external" }]) {
    assert.equal(DesktopQaSettingsSchema.safeParse(patch).success, false);
  }
});

test("v0.10 policy resolves 21 defaults without expanding the frozen v0.9 desktopQA wire object", () => {
  const current = parseTeamSettings({});
  assert.equal(SETTINGS_VERSION, 10);
  assert.equal(current.desktopQAOptions, undefined);
  assert.deepEqual(resolveDesktopQaSettings(current), {
    enabled: false, strategy: "hybrid", mode: "background", preferPrivateMode: true, preferAccessibility: true,
    batchActions: true, planOnce: true, reuseWorkflows: true, settleMs: 350, adaptiveWait: true, framePollMs: 80,
    frameTimeoutMs: 3000, maxStepRetries: 1, maxDesktopConcurrency: 1, batchVerification: true, planner: "inherit",
    decider: "inherit", requireOutcomeCheck: true, requireVisualVerification: true, allowLocalRecovery: true,
    performanceReport: true,
  });
  const old = parseTeamSettings({ enableFreefallMcp: true, excludedDirectories: ["/tmp/demo"] });
  const policy = { ...resolveDesktopQaSettings(old), planner: "ollama:codex/gpt-6.1-terra" as const,
    decider: "gemini:gemini-decision-2" as const, allowLocalRecovery: false, requireOutcomeCheck: false };
  assert.equal(DesktopQaSettingsSchema.safeParse(policy).success, false);
  const patched = applyDesktopQaPatch(old, policy);
  assert.deepEqual(resolveDesktopQaSettings(patched), policy);
  assert.deepEqual(patched.desktopQA, old.desktopQA);
  assert.deepEqual(patched.desktopQAOptions, { planner: policy.planner, decider: policy.decider, requireOutcomeCheck: false,
    requireVisualVerification: true, allowLocalRecovery: false });
  assert.equal(computeTeamSyncFingerprint(old), computeTeamSyncFingerprint(patched));
  const changed = applyDesktopQaPatch(patched, { enabled: false, requireVisualVerification: false });
  assert.equal(changed.enableFreefallMcp, false);
  assert.equal(changed.desktopQAOptions?.requireVisualVerification, false);
  assert.equal(changed.desktopQAOptions?.decider, policy.decider);
  assert.equal(changed.desktopQA.decider, "inherit");
  assert.deepEqual(parseTeamSettings(changed), changed);
  const envelope = { version: 9, values: patched, revision: 11 };
  const previous = downgradeTeamSettingsV010ToV090(envelope);
  assert.deepEqual(previous, { ...envelope, values: old });
  assert.equal(previous.values.presets, old.presets);
  assert.deepEqual(DesktopQaSettingsSchema.parse(previous.values.desktopQA), old.desktopQA);
  assert.deepEqual(downgradeTeamSettingsV9ToV8(envelope), downgradeTeamSettingsV9ToV8(previous));
  assert.deepEqual(downgradeTeamSettingsV010ToV090(patched), old);
  assert.equal("desktopQAOptions" in downgradeTeamSettingsV9ToV8(patched), false);
  assert.throws(() => downgradeTeamSettingsV010ToV090({ ...envelope, version: 8 }));
});

test("hand-edited options are lifted once, keep explicit overrides and reject credentials", () => {
  const desktopQA = { enabled: true, settleMs: 233, decider: "gemini:gemini-decision-2",
    requireOutcomeCheck: true, requireVisualVerification: false, allowLocalRecovery: false };
  const input = { desktopQA, desktopQAOptions: { allowLocalRecovery: true } };
  const values = teamSettingsSchema.parse(input);
  assert.equal(values.enableFreefallMcp, true);
  assert.deepEqual(values.desktopQA, { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true, settleMs: 233 });
  assert.deepEqual(values.desktopQAOptions, { planner: "inherit", decider: desktopQA.decider,
    requireOutcomeCheck: true, requireVisualVerification: false, allowLocalRecovery: true });
  assert.equal(desktopQA.allowLocalRecovery, false);
  for (const version of [8, 9]) {
    const migrated = migrateTeamSettings(input, version);
    assert.deepEqual(parseTeamSettings(migrated), values);
    assert.equal(migrateTeamSettings(migrated, 9), migrated);
  }
  for (const patch of [{ planner: "sk-test" }, { decider: "local" }, { apiKey: "fake" },
    { planner: "ollama:codex/gpt-6.1-terra?key=api" }, { requireVisualVerification: "false" }]) {
    for (const key of ["desktopQA", "desktopQAOptions"]) {
      assert.equal(teamSettingsSchema.safeParse({ [key]: patch }).success, false);
    }
  }
});
