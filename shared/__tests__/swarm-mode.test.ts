import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { resolvePresetMembers, resolveTeamMember, summarizeResolvedMember } from "../catalog-defaults.ts";
import { ResolvedMemberSummarySchema, type ProviderCatalogEntry } from "../contracts.ts";
import { buildCommanderPrompt, formatSwarmModeInstructions } from "../prompt-builder.ts";
import {
  computeMemberConfigFingerprint, computeTeamSyncFingerprint, downgradeTeamSettingsV015ToV014, downgradeTeamSettingsV019ToV018,
  MAX_MEMBER_CONCURRENCY, parseTeamSettings, SETTINGS_VERSION, teamSettingsSchema,
} from "../settings.ts";
import {
  applySwarmModePatch, buildSwarmModeTogglePatch, computeSwarmCapacitySummary, computeSwarmGeneration,
  DEFAULT_SWARM_MAX_DEPTH, DEFAULT_SWARM_MODE_SETTINGS, downgradeTeamSettingsV016ToV015, isSwarmFixedExpiryInPast, MAX_SWARM_DATE_MS,
  isCommanderSwarmPoolChild, isProviderIncludedInSwarm, MAX_SWARM_MULTIPLIER, MAX_SWARM_PROVIDERS, normalizeSwarmModeSettings, normalizeSwarmProviders,
  resolveEffectiveMemberConcurrency, resolveSwarmExpiryMode, resolveSwarmManagedTotalCap, resolveSwarmModeState, resolveSwarmTotalConcurrencyCap,
  shouldOverrideMemberProviderForSwarm, SWARM_PROVIDER_POLICIES, SWARM_DURATION_PRESETS_HOURS, SWARM_MAX_DEPTH_VALUES,
  SWARM_MULTIPLIER_PRESETS, SWARM_TARGET_PRESETS, SwarmCapacitySummarySchema, SwarmMaxDepthSchema,
  SwarmModeSettingsSchema, SwarmModeSummarySchema, toSwarmModeSummary, type SwarmGenerationInput, type SwarmModeSettings,
} from "../swarm-mode.ts";

const nowMs = 1_800_000_000_000;
const hour = 3_600_000;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const catalog: ProviderCatalogEntry[] = [
  {
    provider: "codex", label: "Codex", enabled: true, status: "ready",
    defaultModeId: "plan", modes: [{ id: "plan", label: "Plan" }],
    models: [{
      id: "gpt-6.3-astra", label: "Astra", isDefault: true,
      thinkingOptions: ["medium", "high", "xhigh", "max"].map(id => ({ id, label: id })),
    }],
    controls: [{ type: "select", key: "service_tier", label: "Speed", choices: [{ value: "default", label: "Default" }] }],
  },
  {
    provider: "antigravity", label: "Antigravity", enabled: true, status: "ready",
    defaultModeId: "review", modes: [{ id: "review", label: "Review" }],
    models: ["gemini-4-neon", "gemini-helium", "gemini-4-carbon"].map(id => ({ id, label: id, thinkingOptions: [] })),
    controls: [],
  },
];

function mixedPreset() {
  const [preset] = parseTeamSettings({}).presets;
  const codex = { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "medium", modeId: "", features: {} };
  const helium = { provider: "antigravity", model: "gemini-helium", thinkingOptionId: "", modeId: "review", features: {} };
  for (const member of preset.members) {
    if (member.roleId === "frontend") Object.assign(member, helium, { model: "gemini-4-neon" });
    if (member.roleId === "qa") Object.assign(member, helium);
    if (member.roleId === "devops") Object.assign(member, helium, { additionalModels: [codex] });
    if (member.roleId === "advisor") Object.assign(member, codex, { additionalModels: [{ ...helium, model: "gemini-4-carbon" }] });
  }
  return preset;
}

const scopedSettings = buildSwarmModeTogglePatch(undefined, true, {
  nowMs, durationHours: 2, providers: [" CodeX ", "codex"] as const,
});
const overrideSettings = applySwarmModePatch(scopedSettings, { providerPolicy: "override" }, nowMs);

test("maxDepth stays optional in v9 settings and defaults to 2 in resolved states and legacy summaries", () => {
  assert.deepEqual(SWARM_MAX_DEPTH_VALUES, [1, 2]);
  assert.equal(DEFAULT_SWARM_MAX_DEPTH, 2);
  for (const settings of [undefined, scopedSettings]) {
    const state = resolveSwarmModeState(settings, nowMs);
    assert.equal(Object.hasOwn(state.configured, "maxDepth"), false);
    assert.equal(state.maxDepth, 2);
    const { maxDepth, ...legacy } = toSwarmModeSummary(state);
    assert.equal(maxDepth, 2);
    assert.deepEqual(SwarmModeSummarySchema.parse(legacy), { ...legacy, maxDepth: 2 });
  }
  for (const maxDepth of SWARM_MAX_DEPTH_VALUES) {
    const raw = { ...overrideSettings, maxDepth };
    assert.deepEqual(SwarmModeSettingsSchema.parse(raw), raw);
    assert.deepEqual(normalizeSwarmModeSettings(raw), raw);
    const summary = toSwarmModeSummary(resolveSwarmModeState(raw, nowMs));
    assert.equal(summary.maxDepth, maxDepth);
    assert.deepEqual(SwarmModeSummarySchema.parse(summary), summary);
  }
});

test("toggling dispatch enforcement preserves all nine v0.19.0 generation encodings in a live window", () => {
  const legacy = SwarmModeSettingsSchema.parse({ enabled: true, activatedAt: 123, durationHours: null });
  const optional = applySwarmModePatch(legacy, { enforceSwarmDispatch: false }, 124);
  const enforced = applySwarmModePatch(optional, { enforceSwarmDispatch: true }, 125);
  assert.deepEqual(optional, { ...legacy, enforceSwarmDispatch: false });
  assert.deepEqual(enforced, { ...legacy, enforceSwarmDispatch: true });
  const states = [legacy, optional, enforced].map(settings => resolveSwarmModeState(settings, 126));
  assert.deepEqual(states.map(state => state.enforceSwarmDispatchEnabled), [true, false, true]);
  const context = { presetId: "default-fullstack", teamSyncFingerprint: "fixture", catalogVersion: null };
  for (const [autoDispatch, peerWake, fingerprint] of [
    [true, true, "ab42c6a49995717c"], [undefined, undefined, "a70231b0ca3debbc"],
    [false, undefined, "a70231b0ca3debbc"], [undefined, false, "a70231b0ca3debbc"],
    [true, undefined, "d3deaf2377a0cd33"], [undefined, true, "35d233b12cfc0d3d"],
    [true, false, "d3deaf2377a0cd33"], [false, true, "35d233b12cfc0d3d"], [false, false, "a70231b0ca3debbc"],
  ] as const) {
    for (const state of states) {
      assert.equal(computeSwarmGeneration({ ...state, ...context, autoDispatch, peerWake }), fingerprint);
    }
  }
});

test("invalid depths fail wire validation and recover without losing valid Swarm preferences", () => {
  const summary = toSwarmModeSummary(resolveSwarmModeState(overrideSettings, nowMs));
  for (const maxDepth of [null, false, 0, -1, 3, 1.5, "1", "2", {}, [], NaN, Infinity]) {
    const raw = { ...overrideSettings, maxDepth };
    assert.equal(SwarmMaxDepthSchema.safeParse(maxDepth).success, false);
    assert.equal(SwarmModeSettingsSchema.safeParse(raw).success, false);
    assert.equal(teamSettingsSchema.safeParse({ swarmMode: raw }).success, false);
    assert.equal(SwarmModeSummarySchema.safeParse({ ...summary, maxDepth }).success, false);
    assert.deepEqual(normalizeSwarmModeSettings(raw), { ...overrideSettings, maxDepth: 2 });
  }
});

test("depth preferences survive toggles and edits preserve active and expired deadlines", () => {
  const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs, durationHours: 2, maxDepth: 1 });
  assert.equal(opened.maxDepth, 1);
  const edited = applySwarmModePatch(opened, { maxDepth: 2 }, nowMs + hour);
  assert.deepEqual(edited, { ...opened, maxDepth: 2 });
  assert.deepEqual(applySwarmModePatch(opened, { maxDepth: undefined }, nowMs + hour), opened);
  const deadline = nowMs + 2 * hour;
  for (const current of [opened, { ...opened, expiresAt: null }]) {
    const expired = applySwarmModePatch(current, { maxDepth: 2 }, deadline);
    assert.deepEqual(expired, edited);
    assert.equal(resolveSwarmModeState(expired, deadline).expired, true);
    assert.equal(resolveSwarmModeState(expired, deadline).active, false);
  }
  const closed = buildSwarmModeTogglePatch(opened, false);
  assert.equal(closed.maxDepth, 1);
  assert.equal(buildSwarmModeTogglePatch(closed, true, { nowMs: deadline }).maxDepth, 1);
});

test("Swarm generations follow activation windows, not the countdown or object key order", () => {
  const context = {
    presetId: "default-fullstack", teamSyncFingerprint: computeTeamSyncFingerprint(parseTeamSettings({})), catalogVersion: "1:2",
  };
  const opened = resolveSwarmModeState(scopedSettings, nowMs);
  const first = computeSwarmGeneration({ ...opened, ...context });
  assert.match(first, /^[a-f0-9]{16}$/);
  const later = { ...context, ...resolveSwarmModeState(scopedSettings, nowMs + hour), nowMs: nowMs + hour };
  assert.notEqual(later.remainingMs, opened.remainingMs);
  assert.equal(computeSwarmGeneration(later), first);
  const expired = resolveSwarmModeState(scopedSettings, nowMs + 2 * hour);
  assert.notEqual(computeSwarmGeneration({ ...expired, ...context }), first);
  const closed = buildSwarmModeTogglePatch(scopedSettings, false);
  const off = computeSwarmGeneration({ ...resolveSwarmModeState(closed, nowMs), ...context });
  const reopened = buildSwarmModeTogglePatch(closed, true, { nowMs: nowMs + 1 });
  const next = computeSwarmGeneration({ ...resolveSwarmModeState(reopened, nowMs + 1), ...context });
  assert.equal(new Set([first, off, next]).size, 3);
});

test("old active windows default all dispatch policies on and preserve independent opt-outs across reactivation", () => {
  const { autoDispatch, peerWake, enforceSwarmDispatch, ...legacy } = scopedSettings;
  const state = (raw: SwarmModeSettings, time = nowMs) => {
    const resolved = resolveSwarmModeState(raw, time);
    return [resolved.autoDispatchEnabled, resolved.peerWakeEnabled, resolved.enforceSwarmDispatchEnabled];
  };
  assert.deepEqual(state(legacy), [true, true, true]);
  assert.deepEqual(parseTeamSettings({ swarmMode: legacy }).swarmMode, legacy);
  const resolved = resolveSwarmModeState(legacy, nowMs);
  assert.deepEqual(resolved.configured, legacy);
  assert.partialDeepStrictEqual(toSwarmModeSummary(resolved), { autoDispatch: true, peerWake: true });
  assert.equal(resolved.enforceSwarmDispatch, true);
  assert.equal(Object.hasOwn(toSwarmModeSummary(resolved), "enforceSwarmDispatch"), false);
  assert.deepEqual(normalizeSwarmModeSettings({
    ...legacy, autoDispatch: "bad", peerWake: null, enforceSwarmDispatch: "false",
  }), scopedSettings);
  assert.deepEqual(applySwarmModePatch(legacy, { enabled: true }, nowMs), scopedSettings);
  for (const flags of [
    { autoDispatch: false }, { peerWake: false }, { enforceSwarmDispatch: false },
    { autoDispatch: false, peerWake: false }, { autoDispatch: false, peerWake: false, enforceSwarmDispatch: false },
  ]) {
    const edited = applySwarmModePatch(legacy, flags, nowMs + hour);
    const expected = [flags.autoDispatch !== false, flags.peerWake !== false, flags.enforceSwarmDispatch !== false];
    assert.deepEqual(state(edited, nowMs + hour), expected);
    assert.equal(edited.activatedAt, legacy.activatedAt);
    assert.equal(edited.expiresAt, legacy.expiresAt);
    const closed = applySwarmModePatch(edited, { enabled: false }, nowMs + hour);
    assert.deepEqual(state(closed), [false, false, false]);
    const reopened = applySwarmModePatch(closed, { enabled: true }, nowMs + hour);
    assert.deepEqual(reopened, buildSwarmModeTogglePatch(closed, true, { nowMs: nowMs + hour }));
    assert.deepEqual(state(reopened, nowMs + hour), expected);
  }
  for (const settings of [legacy, scopedSettings]) {
    assert.deepEqual(state(settings, legacy.expiresAt!), [false, false, false]);
    assert.deepEqual(state({ ...settings, enabled: false }), [false, false, false]);
  }
});

test("Swarm generations reflect each dispatch input and normalize equivalent provider and depth settings", () => {
  const input = {
    active: true, strategy: "multiplier", multiplier: 4, targetConcurrency: 16, providers: ["codex"],
    providerPolicy: "filter", maxDepth: 2, presetId: "preset", teamSyncFingerprint: "team", catalogVersion: "0:1",
  } as const;
  const generation = computeSwarmGeneration(input);
  assert.equal(computeSwarmGeneration({ ...input, providers: [" CodeX ", "codex"], maxDepth: undefined }), generation);
  const enabled = computeSwarmGeneration({ ...input, autoDispatch: true, peerWake: true });
  const manual = computeSwarmGeneration({ ...input, peerWake: true });
  const quiet = computeSwarmGeneration({ ...input, autoDispatch: true });
  assert.equal(computeSwarmGeneration({ ...input, autoDispatch: false, peerWake: true }), manual);
  assert.equal(computeSwarmGeneration({ ...input, autoDispatch: true, peerWake: false }), quiet);
  const bothOff = computeSwarmGeneration({ ...input, autoDispatch: false, peerWake: false });
  // v0.19.0 baseline for this catalog. A loaded run compares these bytes before every SDK launch.
  assert.equal(generation, bothOff);
  assert.deepEqual([enabled, quiet, manual, bothOff],
    ["6b63ab7c47e5124a", "0df6a77b314fa86b", "b7b4e1495a77b309", "e8fd8088c0844a0a"]);
  const changes: Partial<SwarmGenerationInput>[] = [
    { active: false }, { strategy: "target" }, { multiplier: 8 }, { targetConcurrency: 128 },
    { providers: ["codex", "antigravity"] }, { providerPolicy: "override" }, { maxDepth: 1 },
    { presetId: "another" }, { teamSyncFingerprint: "updated" }, { catalogVersion: "1:2" }, { catalogVersion: null },
  ];
  for (const change of changes) {
    assert.notEqual(computeSwarmGeneration({ ...input, ...change }), generation, JSON.stringify(change));
  }
});

test("Swarm provider scope validates wire values and normalizes individual hand-edited entries", () => {
  assert.deepEqual(SWARM_PROVIDER_POLICIES, ["filter", "override"]);
  assert.equal(MAX_SWARM_PROVIDERS, 32);
  const names = Array.from({ length: 33 }, (_, i) => `provider-${i}`);
  const maxLength = "x".repeat(64);
  const mixed = ["  CoDeX", null, " AUTO ", " ", 3, "antigravity", "codex ", maxLength, maxLength + "y"];
  for (const raw of [undefined, null, "codex", {}]) assert.deepEqual(normalizeSwarmProviders(raw), []);
  assert.deepEqual(normalizeSwarmProviders(mixed), ["codex", "antigravity", maxLength]);
  assert.deepEqual(normalizeSwarmProviders(["", "auto", "PROVIDER-0", ...names]), names.slice(0, 32));
  assert.deepEqual(normalizeSwarmModeSettings({ providers: mixed, providerPolicy: "invalid", multiplier: 8 }),
    { ...DEFAULT_SWARM_MODE_SETTINGS, providers: ["codex", "antigravity", maxLength], multiplier: 8 });
  const summary = toSwarmModeSummary(resolveSwarmModeState());
  for (const providers of [[""], [" "], ["auto"], [" auto "], ["AUTO"], [maxLength + "y"], mixed, names, "codex"]) {
    assert.equal(SwarmModeSettingsSchema.safeParse({ providers }).success, false);
    assert.equal(SwarmModeSummarySchema.safeParse({ ...summary, providers }).success, false);
  }
  assert.equal(SwarmModeSettingsSchema.safeParse({ providerPolicy: "other" }).success, false);
  assert.deepEqual(SwarmModeSettingsSchema.parse({ providers: [" codex ", maxLength] }).providers, ["codex", maxLength]);
  assert.deepEqual(SwarmModeSummarySchema.parse({ ...summary, providers: [" codex ", maxLength] }).providers, ["codex", maxLength]);
  const { providers, providerPolicy, ...legacy } = summary;
  assert.deepEqual(SwarmModeSummarySchema.parse(legacy), summary);
});

test("scope edits preserve active and expired windows, including inferred deadlines", () => {
  assert.deepEqual(scopedSettings.providers, ["codex"]);
  assert.equal(scopedSettings.providerPolicy, "filter");
  const patch = { providers: [" ANTIgrAVITY ", "auto", "antigravity"], providerPolicy: "override" } as const;
  for (const time of [nowMs + hour, nowMs + 2 * hour]) {
    const edited = applySwarmModePatch(scopedSettings, patch, time);
    assert.deepEqual(edited, { ...scopedSettings, providers: ["antigravity"], providerPolicy: "override" });
    assert.equal(resolveSwarmModeState(edited, time).active, time < nowMs + 2 * hour);
    assert.deepEqual(applySwarmModePatch(edited, { providers: undefined }, time), edited);
  }
  const expired = applySwarmModePatch({ ...scopedSettings, expiresAt: null }, patch, nowMs + 3 * hour);
  assert.equal(expired.expiresAt, scopedSettings.expiresAt);
  assert.equal(resolveSwarmModeState(expired, nowMs + 3 * hour).expired, true);
});

test("filter uses the resolved primary provider and never boosts ambiguous or unselected roles", () => {
  const swarm = resolveSwarmModeState(scopedSettings, nowMs);
  assert.equal(shouldOverrideMemberProviderForSwarm(swarm), false);
  assert.equal(isProviderIncludedInSwarm(" CodeX ", swarm), true);
  assert.equal(isProviderIncludedInSwarm("codex", null), false);
  const codex = { provider: "codex", maxConcurrency: 2 };
  assert.equal(resolveEffectiveMemberConcurrency(codex, swarm), 8);
  for (const provider of [null, undefined, "", " Auto ", "unknown", "antigravity"]) {
    assert.equal(isProviderIncludedInSwarm(provider, swarm), false);
    assert.equal(resolveEffectiveMemberConcurrency({ ...codex, provider }, swarm), 2);
    if (provider !== undefined) assert.equal(resolveEffectiveMemberConcurrency(codex, swarm, provider), 2);
  }
  assert.equal(resolveEffectiveMemberConcurrency({ provider: "auto", maxConcurrency: 3 }, swarm, "CODEX"), 12);
  const all = resolveSwarmModeState({ ...overrideSettings, providers: [] }, nowMs);
  assert.equal(isProviderIncludedInSwarm(undefined, all), true);
  assert.equal(shouldOverrideMemberProviderForSwarm(all), false);
  const preset = mixedPreset();
  const { resolved } = resolvePresetMembers(preset, catalog, undefined, swarm);
  assert.deepEqual(resolved, resolvePresetMembers(preset, catalog).resolved);
  assert.deepEqual(resolved.map(item => summarizeResolvedMember(item, false, swarm).maxConcurrency), [8, 2, 8, 1, 8, 3, 3]);
  const prompt = buildCommanderPrompt({ preset, resolvedMembers: resolved, swarmMode: swarm });
  assert.match(prompt, /reviewer 并行 8/);
  assert.match(prompt, /explorer 并行 3/);
  assert.doesNotMatch(prompt, /Swarm临时切至/);
});

test("scoped Swarm requires catalog verification for explicit, unresolved and caller fallback roles", () => {
  const preset = mixedPreset();
  const offline = [{ ...catalog[0], status: "unavailable" as const }];
  for (const settings of [scopedSettings, overrideSettings]) {
    const swarmMode = resolveSwarmModeState(settings, nowMs);
    const { resolved } = resolvePresetMembers(preset, [], "codex", swarmMode);
    const [, , advisor, devops, , , explorer] = resolved;
    assert.equal(advisor.status, "explicit");
    assert.deepEqual(advisor.resolvedPool.map(spec => spec.provider), ["codex", "antigravity"]);
    assert.equal(devops.member.provider, "antigravity");
    assert.equal(explorer.status, "fallback-caller");
    assert.equal(explorer.member.provider, "codex");
    const unresolved = resolveTeamMember(advisor.configured, offline, undefined, swarmMode);
    assert.equal(unresolved.status, "unresolved");
    const fallback = resolveTeamMember(advisor.configured, offline, "codex", swarmMode);
    assert.equal(fallback.status, "fallback-caller");
    for (const item of [...resolved, unresolved, fallback]) {
      assert.equal(item.catalogVerifiedProvider, null);
      const summary = summarizeResolvedMember(item, false, swarmMode);
      assert.equal(summary.maxConcurrency, item.configured.maxConcurrency);
      for (const flag of ["swarmProviderVerified", "swarmProviderOverridden", "swarmPoolTrimmed"]) {
        assert.equal(Object.hasOwn(summary, flag), false);
      }
    }
    for (const resolvedMembers of [resolved, undefined]) {
      const prompt = buildCommanderPrompt({ preset, resolvedMembers, swarmMode });
      assert.match(prompt, /advisor 并行 2/);
      assert.match(prompt, /explorer 并行 3/);
      assert.doesNotMatch(prompt, /已将非|Swarm临时切至/);
      if (settings.providerPolicy === "override") {
        assert.match(prompt, /临时改用提供商：codex；当前目录未确认可用 codex 模型，暂保持原模型与常规上限/);
      }
    }
    const global = resolveSwarmModeState({ ...settings, providers: [] }, nowMs);
    assert.equal(summarizeResolvedMember(advisor, false, global).maxConcurrency, 8);
    const prompt = buildCommanderPrompt({ preset, resolvedMembers: resolved, swarmMode: global });
    assert.match(prompt, /advisor 并行 8/);
    assert.match(prompt, /explorer 并行 12/);
  }
});

test("a stale catalog preserves normal model choices and full pools without authorizing scoped Swarm", () => {
  const preset = mixedPreset();
  const base = resolvePresetMembers(preset, catalog, "codex").resolved;
  for (const settings of [scopedSettings, overrideSettings]) {
    const swarmMode = resolveSwarmModeState(settings, nowMs);
    const { resolved } = resolvePresetMembers(preset, catalog, "codex", swarmMode, { catalogFresh: false });
    assert.deepEqual(resolved, base.map(item => ({ ...item, catalogVerifiedProvider: null })));
    for (const item of resolved) {
      const summary = summarizeResolvedMember(item, false, swarmMode);
      assert.equal(summary.maxConcurrency, item.configured.maxConcurrency);
      assert.equal(summary.swarmProviderVerified, undefined);
      assert.equal(summary.swarmProviderOverridden, undefined);
      assert.equal(summary.swarmPoolTrimmed, undefined);
    }
    const global = resolveSwarmModeState({ ...settings, providers: [] }, nowMs);
    assert.equal(summarizeResolvedMember(resolved[0], false, global).maxConcurrency, 8);
  }
});

test("override prompts use actual catalog results for unavailable targets and already matching roles", () => {
  const preset = mixedPreset();
  const swarmMode = resolveSwarmModeState(overrideSettings, nowMs);
  const providers = [{ ...catalog[0], enabled: false }, catalog[1]];
  const { resolved } = resolvePresetMembers(preset, providers, "codex", swarmMode);
  assert.equal(resolved[1].catalogVerifiedProvider, "antigravity");
  const prompt = buildCommanderPrompt({ preset, resolvedMembers: resolved, swarmMode });
  assert.match(prompt, /当前目录未确认可用 codex 模型，暂保持原模型与常规上限/);
  assert.doesNotMatch(prompt, /已将非|Swarm临时切至|临时解除/);
  const onlyCodex = resolveTeamMember(preset.members[2], [catalog[0]], undefined, swarmMode);
  assert.equal(onlyCodex.swarmProviderOverridden, undefined);
  assert.match(formatSwarmModeInstructions(swarmMode, [onlyCodex]), /已将非 codex 角色临时切至 codex/);
  const mixed = formatSwarmModeInstructions(swarmMode, [onlyCodex, resolved[1]]);
  assert.match(mixed, /仅已确认使用 codex 模型的角色按生效上限调度/);
  assert.doesNotMatch(mixed, /已将非|当前目录未确认/);
});

test("override promotes an existing candidate, trims other pools and matches missing roles without persisting changes", () => {
  const preset = mixedPreset();
  const saved = structuredClone(preset);
  const swarm = resolveSwarmModeState(overrideSettings, nowMs);
  assert.equal(shouldOverrideMemberProviderForSwarm(swarm), true);
  const { resolved } = resolvePresetMembers(preset, catalog, undefined, swarm);
  const [backend, frontend, advisor, devops, , qa, explorer] = resolved;
  assert.deepEqual(devops.resolvedPool, devops.configured.additionalModels);
  assert.partialDeepStrictEqual(devops.member, { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "medium", additionalModels: [] });
  assert.equal(devops.swarmProviderOverridden, true);
  assert.equal(devops.catalogVerifiedProvider, "codex");
  assert.equal(Object.hasOwn(devops, "swarmPoolTrimmed"), false);
  assert.equal(Object.hasOwn(summarizeResolvedMember(devops, false, swarm), "swarmPoolTrimmed"), false);
  assert.deepEqual(advisor.resolvedPool, [devops.resolvedPool[0]]);
  assert.deepEqual(advisor.member.additionalModels, []);
  assert.equal(advisor.swarmPoolTrimmed, true);
  const summary = ResolvedMemberSummarySchema.parse(summarizeResolvedMember(advisor, false, swarm));
  assert.partialDeepStrictEqual(summary, { swarmProviderVerified: true, swarmPoolTrimmed: true, maxConcurrency: 8 });
  assert.equal(summary.swarmProviderOverridden, undefined);
  assert.equal(Object.hasOwn(backend, "swarmPoolTrimmed"), false);
  for (const item of [advisor, backend]) {
    assert.equal(Object.hasOwn(item, "swarmProviderOverridden"), false);
    assert.equal(Object.hasOwn(summarizeResolvedMember(item, false, swarm), "swarmProviderOverridden"), false);
  }
  for (const item of [frontend, qa, explorer]) {
    assert.equal(item.configured, preset.members.find(member => member.id === item.member.id));
    assert.partialDeepStrictEqual(summarizeResolvedMember(item, false, swarm), {
      status: "auto-matched", fallbackReason: null, provider: "codex", model: "gpt-6.3-astra",
      modeId: "", features: { service_tier: "default" }, swarmProviderOverridden: true,
      maxConcurrency: item.configured.maxConcurrency * 4,
    });
  }
  const prompt = buildCommanderPrompt({ preset, resolvedMembers: resolved, swarmMode: swarm });
  assert.match(prompt, /已将非 codex 角色临时切至 codex/);
  assert.match(prompt, /devops 并行 4.*Swarm临时切至codex/);
  assert.match(prompt, /explorer 并行 12.*Swarm临时切至codex/);
  assert.doesNotMatch(prompt, /advisor .*Swarm临时切至|候选 2/);
  assert.deepEqual(preset, saved);
  const baseline = resolvePresetMembers(preset, catalog);
  for (const state of [resolveSwarmModeState(overrideSettings, nowMs + 2 * hour),
    resolveSwarmModeState(buildSwarmModeTogglePatch(overrideSettings, false), nowMs)]) {
    assert.equal(shouldOverrideMemberProviderForSwarm(state), false);
    const restored = resolvePresetMembers(preset, catalog, undefined, state);
    assert.deepEqual(restored, baseline);
    assert.deepEqual(restored.resolved.map(item => summarizeResolvedMember(item, false, state).maxConcurrency),
      saved.members.map(member => member.maxConcurrency));
  }
});

test("override only uses ready selectable catalog models and can fall back to a high-cost default", () => {
  const swarm = resolveSwarmModeState(overrideSettings, nowMs);
  const frontend = mixedPreset().members[1];
  const [codex, antigravity] = catalog;
  const fable = { ...codex.models[0], id: "fable" };
  const highCost = { ...codex, models: [fable] };
  const fallback = resolveTeamMember(frontend, [antigravity, highCost], undefined, swarm);
  assert.partialDeepStrictEqual(fallback.member, { provider: "codex", model: "fable", modeId: "" });
  assert.equal(fallback.swarmProviderOverridden, true);
  for (const providers of [[], [antigravity], [antigravity, { ...codex, enabled: false }],
    [antigravity, { ...codex, status: "unavailable" as const }], [antigravity, { ...codex, models: [] }],
    [antigravity, { ...codex, models: [{ ...fable, isSelectable: false }] }]]) {
    const item = resolveTeamMember(frontend, providers, undefined, swarm);
    assert.deepEqual(item, resolveTeamMember(frontend, providers));
    assert.equal(summarizeResolvedMember(item, false, swarm).maxConcurrency, 2);
  }
});

test("v10 omits unused Swarm settings and preserves both v0.14.0 fingerprints and built-in capacities", () => {
  assert.equal(SETTINGS_VERSION, 10);
  assert.equal(MAX_MEMBER_CONCURRENCY, 128);
  const initial = parseTeamSettings({});
  assert.ok(!Object.hasOwn(initial, "swarmMode"));
  const presets = structuredClone(initial.presets);
  assert.deepEqual(presets.map(({ members }) => members.map(({ maxConcurrency }) => maxConcurrency)), [
    [2, 2, 2, 1, 2, 3, 3], [2, 2, 2, 1, 1, 2, 3],
  ]);
  for (const settings of [initial, parseTeamSettings({ swarmMode: {} }),
    parseTeamSettings({ swarmMode: { maxDepth: 1 } }),
    parseTeamSettings({ swarmMode: buildSwarmModeTogglePatch(undefined, true, { nowMs, enforceSwarmDispatch: false }) }),
    parseTeamSettings({ swarmMode: buildSwarmModeTogglePatch(undefined, true, { nowMs, maxDepth: 2 }) }),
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
    enabled: false, providers: [], providerPolicy: "filter", concurrencyMode: "multiplier", multiplier: 4, targetConcurrency: 16,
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
    autoDispatch: true, peerWake: true, enforceSwarmDispatch: true,
    enabled: true, providers: [], providerPolicy: "filter", concurrencyMode: "target", multiplier: 16, targetConcurrency: 128, durationHours: 6,
    fixedExpiresAt: null, activatedAt: nowMs, expiresAt: nowMs + 6 * hour,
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

test("fixed deadlines are optional in legacy v9 settings and validated in settings and RPC summaries", () => {
  const legacy = SwarmModeSettingsSchema.parse({ durationHours: 12 });
  const summary = toSwarmModeSummary(resolveSwarmModeState(legacy, nowMs));
  for (const value of [legacy, normalizeSwarmModeSettings(legacy), SwarmModeSummarySchema.parse(summary)]) {
    assert.equal(Object.hasOwn(value, "fixedExpiresAt"), false);
    assert.equal(resolveSwarmExpiryMode(value), "duration");
  }
  for (const fixedExpiresAt of [undefined, null, nowMs]) {
    const mode = { ...legacy, fixedExpiresAt };
    assert.equal(parseTeamSettings({ swarmMode: mode }).swarmMode?.fixedExpiresAt, fixedExpiresAt);
    assert.equal(SwarmModeSummarySchema.parse({ ...summary, fixedExpiresAt }).fixedExpiresAt, fixedExpiresAt);
  }
  for (const fixedExpiresAt of [0, -1, 1.5, Infinity, NaN, "123", true, MAX_SWARM_DATE_MS + 1]) {
    const mode = { ...legacy, fixedExpiresAt };
    assert.equal(teamSettingsSchema.safeParse({ swarmMode: mode }).success, false);
    assert.equal(SwarmModeSummarySchema.safeParse({ ...summary, fixedExpiresAt }).success, false);
    assert.deepEqual(normalizeSwarmModeSettings(mode), { ...legacy, fixedExpiresAt: null });
  }
});

test("fixed expiry takes priority over duration and falls back to the preference only without a saved deadline", () => {
  const fixedExpiresAt = nowMs + hour + 1;
  const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs, durationHours: null, fixedExpiresAt });
  assert.equal(resolveSwarmExpiryMode(opened), "until");
  assert.deepEqual(applySwarmModePatch(opened, { enabled: true, fixedExpiresAt }, nowMs), opened);
  assert.partialDeepStrictEqual(opened, { enabled: true, activatedAt: nowMs, expiresAt: fixedExpiresAt });
  for (const current of [opened, { ...opened, activatedAt: null, expiresAt: null }]) {
    const state = resolveSwarmModeState(current, nowMs);
    assert.partialDeepStrictEqual(state, { active: true, expired: false, remainingMs: hour + 1, expiresAt: fixedExpiresAt });
    assert.equal(SwarmModeSummarySchema.parse(toSwarmModeSummary(state)).fixedExpiresAt, fixedExpiresAt);
    assert.match(formatSwarmModeInstructions(state), /剩余约61分钟/);
    assert.equal(resolveSwarmModeState(current, fixedExpiresAt - 1).remainingMs, 1);
    assert.partialDeepStrictEqual(resolveSwarmModeState(current, fixedExpiresAt), {
      active: false, expired: true, remainingMs: null, autoDispatchEnabled: false, peerWakeEnabled: false, enforceSwarmDispatchEnabled: false,
    });
  }
  assert.equal(resolveSwarmModeState({ ...opened, expiresAt: nowMs }, nowMs).expired, true);
  const closed = buildSwarmModeTogglePatch(opened, false);
  assert.deepEqual(closed, { ...opened, enabled: false, activatedAt: null, expiresAt: null });
  assert.deepEqual(applySwarmModePatch(opened, { enabled: false }, nowMs), closed);
  assert.equal(resolveSwarmModeState(closed, nowMs).expiresAt, null);
  assert.deepEqual(buildSwarmModeTogglePatch(closed, true, { nowMs: nowMs + 1 }), { ...opened, activatedAt: nowMs + 1 });
});

test("Swarm deadlines fit Date, including a duration inferred at the limit, and expire exactly at the deadline", () => {
  assert.equal(MAX_SWARM_DATE_MS, 8_640_000_000_000_000);
  const mode = buildSwarmModeTogglePatch(undefined, true, { nowMs: MAX_SWARM_DATE_MS - 1 });
  assert.equal(mode.expiresAt, MAX_SWARM_DATE_MS);
  const summary = toSwarmModeSummary(resolveSwarmModeState(mode, MAX_SWARM_DATE_MS - 1));
  for (const key of ["activatedAt", "expiresAt", "fixedExpiresAt"]) {
    for (const [value, valid] of [[1, true], [MAX_SWARM_DATE_MS, true], [MAX_SWARM_DATE_MS + 1, false]] as const) {
      assert.equal(SwarmModeSettingsSchema.safeParse({ ...mode, [key]: value }).success, valid);
      assert.equal(SwarmModeSummarySchema.safeParse({ ...summary, [key]: value }).success, valid);
      assert.equal(normalizeSwarmModeSettings({ ...mode, [key]: value })[key as keyof typeof mode], valid ? value : null);
    }
  }
  for (const value of [null, undefined, nowMs + 1]) assert.equal(isSwarmFixedExpiryInPast(value, nowMs), false);
  for (const value of [nowMs - 1, nowMs]) assert.equal(isSwarmFixedExpiryInPast(value, nowMs), true);
});

test("editing the live fixed deadline preserves activation and generation, switching back restarts the window", () => {
  const context = { presetId: "fullstack", teamSyncFingerprint: "team", catalogVersion: "1" };
  const generation = (settings: typeof scopedSettings) =>
    computeSwarmGeneration({ ...resolveSwarmModeState(settings, nowMs + hour), ...context });
  let current = scopedSettings;
  for (const fixedExpiresAt of [nowMs + 3 * hour, nowMs + 2 * hour]) {
    current = applySwarmModePatch(current, { fixedExpiresAt }, nowMs + hour);
    assert.deepEqual(current, { ...scopedSettings, fixedExpiresAt, expiresAt: fixedExpiresAt });
    assert.equal(generation(current), generation(scopedSettings));
    assert.deepEqual(applySwarmModePatch(current, { fixedExpiresAt: undefined }, nowMs + hour), current);
  }
  for (const durationHours of [2, 6, null] as const) {
    const next = applySwarmModePatch(current, { durationHours }, nowMs + hour);
    assert.equal(next.fixedExpiresAt, null);
    assert.equal(next.activatedAt, nowMs + hour);
    assert.equal(next.expiresAt, durationHours === null ? null : nowMs + hour + durationHours * hour);
    assert.equal(resolveSwarmExpiryMode(next), durationHours === null ? "manual" : "duration");
    assert.notEqual(generation(next), generation(current));
    assert.deepEqual(buildSwarmModeTogglePatch(current, true, { durationHours, nowMs: nowMs + hour }), next);
  }
  assert.deepEqual(applySwarmModePatch(current, { fixedExpiresAt: null }, nowMs + hour),
    applySwarmModePatch(current, { durationHours: current.durationHours }, nowMs + hour));
});

test("past fixed deadlines expire immediately, and preference changes require explicit reactivation after expiry", () => {
  const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs, durationHours: null });
  const at = nowMs + hour;
  for (const fixedExpiresAt of [at - 1, at]) {
    const activation = buildSwarmModeTogglePatch(opened, true, { fixedExpiresAt, nowMs: at });
    assert.deepEqual(applySwarmModePatch(opened, { enabled: true, fixedExpiresAt }, at), activation);
    const edited = applySwarmModePatch(opened, { fixedExpiresAt }, at);
    assert.equal(edited.activatedAt, nowMs);
    for (const current of [activation, edited, { ...edited, expiresAt: null }]) {
      assert.partialDeepStrictEqual(resolveSwarmModeState(current, at), {
        enabled: true, active: false, expired: true, expiresAt: fixedExpiresAt, remainingMs: null,
      });
      const next = applySwarmModePatch(current, {
        durationHours: 6, fixedExpiresAt: at + hour, providers: ["codex"], multiplier: 8,
      }, at);
      assert.equal(next.fixedExpiresAt, at + hour);
      assert.equal(next.activatedAt, current.activatedAt);
      assert.equal(next.expiresAt, fixedExpiresAt);
      assert.equal(resolveSwarmModeState(next, at).expired, true);
      const renewed = applySwarmModePatch(next, { enabled: true }, at);
      assert.equal(renewed.expiresAt, at + hour);
      assert.equal(resolveSwarmModeState(renewed, at).active, true);
    }
  }
});

test("v0.18 rollback removes the fixed preference while preserving the window and the original envelope", () => {
  const legacy = { durationHours: 2, activatedAt: nowMs, expiresAt: nowMs + hour };
  for (const fixedExpiresAt of [null, nowMs + hour]) {
    const swarmMode = { ...legacy, fixedExpiresAt };
    const values = { swarmMode, fixedExpiresAt: "unrelated" };
    const envelope = { version: 9, revision: "abc", values };
    const expected = { ...values, swarmMode: legacy };
    assert.deepEqual(downgradeTeamSettingsV019ToV018(values), expected);
    const projected = downgradeTeamSettingsV019ToV018(envelope);
    assert.deepEqual(projected, { ...envelope, values: expected });
    assert.equal(downgradeTeamSettingsV019ToV018(projected), projected);
    assert.deepEqual(envelope.values.swarmMode, { ...legacy, fixedExpiresAt });
  }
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
  assert.deepEqual(summary, {
    ...configured, autoDispatch: true, peerWake: true,
    maxDepth: 2, expiresAt: end, active: true, expired: false, remainingMs: 1,
  });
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
    assert.deepEqual(toSwarmModeSummary(state), {
      ...configured, autoDispatch: true, peerWake: true,
      maxDepth: 2, active: false, expired: false, remainingMs: null,
    });
    assert.equal(resolveEffectiveMemberConcurrency({ maxConcurrency: 2 }, state), 2);
  }
  const manual = SwarmModeSettingsSchema.parse({ enabled: true, durationHours: null });
  assert.deepEqual(toSwarmModeSummary(resolveSwarmModeState(manual, nowMs)), {
    ...manual, autoDispatch: true, peerWake: true,
    maxDepth: 2, active: true, expired: false, remainingMs: null,
  });
});

test("managed multiplier caps sum valid role limits with verified scope and leave the legacy pool disabled", () => {
  const scoped = resolveSwarmModeState(scopedSettings, nowMs);
  const global = { ...scoped, providers: [] };
  const verified = { scopeVerified: true };
  assert.equal(resolveSwarmManagedTotalCap(global, [4, 8, 1]), 13);
  assert.equal(resolveSwarmManagedTotalCap(global, [1]), 1);
  assert.equal(resolveSwarmManagedTotalCap(global, [75, 60]), 128);
  assert.equal(resolveSwarmManagedTotalCap(global, [0, -1, NaN, Infinity, 2.5, 4]), 4);
  assert.equal(resolveSwarmManagedTotalCap(global, [0, -1, NaN, Infinity, 2.5]), null);
  assert.equal(resolveSwarmManagedTotalCap(global, []), null);
  assert.equal(resolveSwarmManagedTotalCap(undefined, [4], verified), null);
  assert.equal(resolveSwarmManagedTotalCap({ ...scoped, active: false }, [4], verified), null);
  assert.equal(resolveSwarmManagedTotalCap(scoped, [4]), null);
  assert.equal(resolveSwarmManagedTotalCap(scoped, [4], verified), 4);
  const resolvedMembers = [{ catalogVerifiedProvider: "codex" }];
  assert.equal(resolveSwarmManagedTotalCap(scoped, [4], { resolvedMembers }), 4);
  assert.equal(resolveSwarmManagedTotalCap(scoped, [4], { resolvedMembers, scopeVerified: false }), null);
  assert.equal(resolveSwarmTotalConcurrencyCap(scoped, resolvedMembers), null);
  assert.equal(resolveSwarmTotalConcurrencyCap(global), null);
});

test("managed targets use legacy target and catalog verification independently of the role cap sum", () => {
  const target = resolveSwarmModeState({ ...scopedSettings, concurrencyMode: "target" }, nowMs);
  assert.equal(resolveSwarmManagedTotalCap({ ...target, providers: [] }, []), 16);
  assert.equal(resolveSwarmManagedTotalCap(target, [128]), null);
  for (const resolvedMembers of [[], [{ catalogVerifiedProvider: "codex" }],
    [{ provider: "codex", swarmProviderVerified: true, catalogVerifiedProvider: null }]]) {
    assert.equal(resolveSwarmManagedTotalCap(target, [1], { resolvedMembers }),
      resolveSwarmTotalConcurrencyCap(target, resolvedMembers));
  }
});

test("only active targets with global or verified provider scope enable the Commander pool", () => {
  const target = resolveSwarmModeState({ ...scopedSettings, concurrencyMode: "target" }, nowMs);
  const global = { ...target, providers: [] };
  assert.equal(resolveSwarmTotalConcurrencyCap(), null);
  assert.equal(resolveSwarmTotalConcurrencyCap({ ...global, active: false }), null);
  assert.equal(resolveSwarmTotalConcurrencyCap({ ...global, concurrencyMode: "multiplier" }), null);
  assert.equal(resolveSwarmTotalConcurrencyCap({ ...global, targetConcurrency: 200 }), 128);
  assert.equal(resolveSwarmTotalConcurrencyCap({ ...global, targetConcurrency: 0 }), 1);
  assert.equal(resolveSwarmTotalConcurrencyCap(target), null);
  const verified = { provider: " CodeX ", swarmProviderVerified: true };
  assert.equal(resolveSwarmTotalConcurrencyCap(target, [verified]), 16);
  assert.equal(resolveSwarmTotalConcurrencyCap(target, [{ provider: "codex" }]), null);
  assert.equal(resolveSwarmTotalConcurrencyCap(target, [{ ...verified, catalogVerifiedProvider: null }]), null);
  assert.equal(resolveSwarmTotalConcurrencyCap(target, [{ ...verified, catalogVerifiedProvider: "other" }]), null);
  assert.equal(resolveSwarmTotalConcurrencyCap(target, [{}, { catalogVerifiedProvider: "codex" }]), 16);
  assert.equal(resolveEffectiveMemberConcurrency({ maxConcurrency: 32 }, target, "antigravity"), 32);
  assert.equal(resolveEffectiveMemberConcurrency({ maxConcurrency: 32 }, target, "codex"), 16);
});

test("scoped targets fail closed for offline and stale catalogs with either provider policy", () => {
  const preset = mixedPreset();
  for (const settings of [scopedSettings, overrideSettings]) {
    const swarm = resolveSwarmModeState({ ...settings, concurrencyMode: "target", targetConcurrency: 128 }, nowMs);
    const ready = resolvePresetMembers(preset, catalog, "codex", swarm).resolved;
    assert.equal(resolveSwarmTotalConcurrencyCap(swarm, ready), 128);
    assert.equal(resolveSwarmTotalConcurrencyCap(swarm, ready.map(item => summarizeResolvedMember(item, false, swarm))), 128);
    assert.match(formatSwarmModeInstructions(swarm, ready), /总上限 128.*本指挥下所有运行中子智能体合计≤128，范围内角色共享总池/);
    for (const { resolved } of [
      resolvePresetMembers(preset, [], "codex", swarm),
      resolvePresetMembers(preset, catalog, "codex", swarm, { catalogFresh: false }),
      resolvePresetMembers(preset, [catalog[1]], "codex", swarm),
    ]) {
      assert.equal(resolveSwarmTotalConcurrencyCap(swarm, resolved), null);
      assert.equal(resolveSwarmTotalConcurrencyCap(swarm, resolved.map(item => summarizeResolvedMember(item, false, swarm))), null);
      assert.doesNotMatch(formatSwarmModeInstructions(swarm, resolved), /共享总池|临时解除/);
    }
  }
});

test("the Commander pool includes roleless foreground children and excludes independent Commanders and inactive rows", () => {
  for (const sessionKind of ["team-member", "unmanaged-child", "conflict", "untagged-child", "role-conflict", null]) {
    assert.equal(isCommanderSwarmPoolChild({ sessionKind, status: "running" }), true);
  }
  for (const agent of [
    { background: true }, { archivedAt: "2026-12-01" }, { status: "closed" },
    { isCommander: true, sessionKind: "nested-commander" }, { sessionKind: "commander" },
  ]) {
    assert.equal(isCommanderSwarmPoolChild(agent), false);
  }
  const children = [
    { sessionKind: "unmanaged-child", status: "initializing" },
    { sessionKind: "conflict", status: "idle" },
    { sessionKind: "nested-commander", isCommander: true, status: "running" },
  ];
  assert.deepEqual(computeSwarmCapacitySummary(children.filter(isCommanderSwarmPoolChild), 1), {
    totalCap: 1, totalRunning: 1, totalIdle: 1, totalAvailableSlots: 0, capacityKnown: true,
  });
});

test("Swarm capacity counts busy and standby instances separately and never reports negative or unknown free slots", () => {
  const agents = ["running", "initializing", "idle", "closed", "error"].map(status => ({ status }));
  assert.equal(computeSwarmCapacitySummary(agents, null), undefined);
  assert.deepEqual(computeSwarmCapacitySummary(agents, 1), {
    totalCap: 1, totalRunning: 2, totalIdle: 1, totalAvailableSlots: 0, capacityKnown: true,
  });
  assert.deepEqual(computeSwarmCapacitySummary(agents, 128, false), {
    totalCap: 128, totalRunning: 0, totalIdle: 0, totalAvailableSlots: 0, capacityKnown: false,
  });
  const summary = { totalCap: 128, totalRunning: 2, totalIdle: 1, totalAvailableSlots: 126 };
  assert.deepEqual(SwarmCapacitySummarySchema.parse(summary), { ...summary, capacityKnown: true });
  assert.deepEqual(computeSwarmCapacitySummary(agents, 128), { ...summary, capacityKnown: true });
  for (const invalid of [{ totalCap: 0 }, { totalCap: 129 }, { totalRunning: -1 }, { totalIdle: 0.5 },
    { totalAvailableSlots: -1 }, { capacityKnown: null }]) {
    assert.equal(SwarmCapacitySummarySchema.safeParse({ ...summary, ...invalid }).success, false);
  }
});

test("capacity projections preserve authoritative ticket and pending wakeup counts when provided", () => {
  const summary = {
    totalCap: 8, totalRunning: 2, totalIdle: 1, totalAvailableSlots: 3, capacityKnown: true,
    reservedCount: 2, pendingWakeupCount: 1, authoritative: true,
  };
  assert.deepEqual(SwarmCapacitySummarySchema.parse(summary), summary);
  for (const invalid of [{ reservedCount: -1 }, { pendingWakeupCount: 0.5 }, { authoritative: "yes" }]) {
    assert.equal(SwarmCapacitySummarySchema.safeParse({ ...summary, ...invalid }).success, false);
  }
});

test("multipliers saturate at 128, targets match the shared cap, and inactive roles revert to base", () => {
  const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs, durationHours: 2, multiplier: 3 });
  const multiplied = resolveSwarmModeState(opened, nowMs);
  const target = resolveSwarmModeState({ ...opened, concurrencyMode: "target" }, nowMs);
  const expired = resolveSwarmModeState(opened, nowMs + 2 * hour);
  for (const [maxConcurrency, boosted] of [[2, 6], [64, 128], [128, 128]]) {
    const member = { maxConcurrency };
    assert.equal(resolveEffectiveMemberConcurrency(member, multiplied), boosted);
    assert.equal(resolveEffectiveMemberConcurrency(member, target), 16);
    assert.equal(resolveEffectiveMemberConcurrency(member, expired), maxConcurrency);
    assert.equal(resolveEffectiveMemberConcurrency(member), maxConcurrency);
  }
  assert.equal(resolveEffectiveMemberConcurrency({}, multiplied), 3);
});

test("Swarm instructions preserve the global text and describe both scoped policies", () => {
  const dispatch = '按独立模块/文件/测试/多角度审查并行扇出。文件/构建/测试/git冲突仅手动用`create_workspace(isolation:"worktree")`，新分支传branchName勿传branch。统一审diff合入。' +
    "单机锁Freefall=1，同设备锁严格串行。";
  const restore = "到期/关闭恢复常规上限，不中断任务。";
  const providers = ["codex", "claude"];
  const instructions = (settings: typeof scopedSettings) => formatSwarmModeInstructions(
    resolveSwarmModeState(settings, nowMs), [{ catalogVerifiedProvider: "codex", swarmProviderOverridden: true }],
  );
  assert.equal(instructions({ ...overrideSettings, providers: [] }),
    "Swarm 已开启（倍率 ×4，剩余约120分钟）。临时解除fable、6.0–6.2或未知版astra≤1限制，按角色生效上限调度。" +
    dispatch + restore);
  assert.equal(instructions({ ...scopedSettings, providers }),
    "Swarm 已开启（倍率 ×4，剩余约120分钟，仅限提供商：codex、claude）。仅对 codex、claude 角色放大并发并临时解除fable、6.0–6.2或未知版astra≤1限制，其余提供商保持原模型与常规上限。" +
    dispatch + restore);
  assert.equal(instructions({ ...overrideSettings, providers }),
    "Swarm 已开启（倍率 ×4，剩余约120分钟，临时改用提供商：codex、claude）。已将非 codex、claude 角色临时切至 codex、claude 并按生效上限调度，临时解除fable、6.0–6.2或未知版astra≤1限制。" +
    dispatch + "到期或关闭自动恢复原模型与常规上限，不中断运行中子智能体。");
});

test("inactive Commander prompts share the same bytes and active prompts describe the total cap and lock rules", () => {
  const [preset] = parseTeamSettings({}).presets;
  const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs, concurrencyMode: "target", targetConcurrency: 128 });
  for (const swarmMode of [undefined, resolveSwarmModeState(), resolveSwarmModeState(opened, nowMs + 24 * hour),
    resolveSwarmModeState({ ...DEFAULT_SWARM_MODE_SETTINGS, maxDepth: 1 }),
    resolveSwarmModeState(overrideSettings, nowMs + 2 * hour), resolveSwarmModeState(buildSwarmModeTogglePatch(overrideSettings, false))]) {
    const prompt = buildCommanderPrompt({ preset, hostPlatform: "darwin", swarmMode });
    assert.equal(prompt.length, 1956);
    assert.equal(sha256(prompt), "84001f725ff5edaaa767c424a7b1bb81fcc0df5f6faf8680c08d6185949b4bc7");
  }
  const prompt = buildCommanderPrompt({
    preset: { ...preset, commanderExtraInstructions: "extra" }, hostPlatform: "darwin",
    swarmMode: resolveSwarmModeState(opened, nowMs), enableFreefallMcp: true,
  });
  assert.match(prompt, /backend 并行 128/);
  assert.match(prompt, /explorer 并行 128/);
  assert.match(prompt, /### 调度与协作[\s\S]*### Swarm 并行模式[\s\S]*### 桌面操作[\s\S]*### 补充指令/);
  const section = prompt.slice(prompt.indexOf("### Swarm"), prompt.indexOf("### 桌面操作")).trim();
  const lines = section.split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[0], "### Swarm 并行模式");
  assert.ok(lines.slice(0, 2).join("\n").length <= 240);
  const guidance = lines[2];
  assert.ok(guidance.length <= 140);
  assert.match(guidance, /team_swarm_plan/);
  assert.match(guidance, /team_swarm_board/);
  assert.match(guidance, /新建一律用team_swarm_plan原子预留.*禁直接create_agent.*直派后勿重复创建或订阅，仅按非空dispatches手动执行/);
  assert.ok(section.length <= 382);
  assert.match(section, /总上限 128.*剩余.*1440.*临时解除.*fable.*6\.0–6\.2或未知版astra.*≤1/);
  assert.match(section, /本指挥下所有运行中子智能体合计≤128，范围内角色共享总池/);
  assert.match(section, /模块\/文件\/测试\/审查并行.*create_workspace\(isolation:"worktree"\).*新分支传branchName勿传branch.*统一审diff合入/);
  assert.match(section, /Freefall=1.*设备锁严格串行.*恢复常规上限.*不中断/);
});

test("v0.16 rollback strips only the two scope fields from raw values or a v9 envelope", () => {
  const values = { swarmMode: { ...overrideSettings, extra: 1 }, presets: [{ members: [{ maxConcurrency: 128 }] }], providers: ["other"] };
  const saved = structuredClone(values);
  const { providers, providerPolicy, ...swarmMode } = values.swarmMode;
  const expected = { ...values, swarmMode };
  assert.deepEqual(downgradeTeamSettingsV016ToV015(values), expected);
  assert.deepEqual(downgradeTeamSettingsV016ToV015({ version: 9, values, other: true }), { version: 9, values: expected, other: true });
  assert.deepEqual(values, saved);
  for (const raw of [null, [], {}, { swarmMode: null }, expected]) assert.deepEqual(downgradeTeamSettingsV016ToV015(raw), raw);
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
