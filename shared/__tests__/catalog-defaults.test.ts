import assert from "node:assert/strict";
import { test } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { evaluateSubagentSync, isAntigravityNativeModel, isHighCostModelId, pickCatalogDefaultModel, resolvePresetMembers, resolveRoleFromCatalog, resolveTeamMember } from "../catalog-defaults.ts";
import { TEAM_MANAGER_ICON } from "../icon.ts";
import { applySessionMemberOverridesToPreset, createDefaultPresets, getMemberModelSpecs, TeamMemberSchema } from "../settings.ts";
import type { ProviderCatalogEntry } from "../contracts.ts";
import { isSwarmMemberDispatchable } from "../swarm-plan.ts";

function catalogEntry(provider: string, models: ProviderCatalogEntry["models"], options: Partial<ProviderCatalogEntry> = {}): ProviderCatalogEntry {
  return {
    provider,
    label: provider,
    enabled: true,
    status: "ready",
    defaultModeId: "full-access",
    modes: [
      { id: "full-access", label: "Full Access" },
      { id: "auto", label: "Auto" },
      { id: "plan", label: "Plan" },
      { id: "read-only", label: "Read only" },
      { id: "default", label: "Default" },
    ],
    models,
    controls: [],
    ...options,
  };
}

const thinking = (id: string, isDefault = false) => ({ id, label: id, isDefault });
const codex = catalogEntry("codex", [
  { id: "auto/gpt-6.2-sol", label: "Sol", isDefault: true, thinkingOptions: [thinking("xhigh", true), thinking("high")] },
  { id: "auto/gpt-6.2-astra", label: "Astra", thinkingOptions: [thinking("xhigh", true)] },
  { id: "auto/gpt-6.1-fable", label: "Fable", thinkingOptions: [thinking("high", true)] },
  { id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [thinking("high", true)] },
  { id: "auto/gpt-6-luna", label: "Luna", thinkingOptions: [thinking("medium", true)] },
  { id: "auto/gpt-6.1-terra", label: "Terra", thinkingOptions: [thinking("medium", true)] },
], {
  controls: [{ type: "select", key: "service_tier", label: "Speed", choices: [{ value: "default", label: "Default" }] }],
});
const legacyAstraDefault = { ...codex, models: [
  { ...codex.models[1], isDefault: true }, { ...codex.models[0], isDefault: false },
] };
const helium = {
  id: "gemini-helium", label: "Helium",
  thinkingOptions: [thinking("low"), thinking("medium"), thinking("high", true), thinking("xhigh")],
};
const antigravity = catalogEntry("antigravity", [
  { id: "gemini-4-neon", label: "Neon", isDefault: true, thinkingOptions: [thinking("high", true), thinking("medium"), thinking("xhigh")] },
  { id: "gemini-4-carbon", label: "Carbon", thinkingOptions: [thinking("high", true)] },
  { id: "gemini-4-hydrogen", label: "Hydrogen", thinkingOptions: [thinking("medium", true)] },
  { id: "gemini-4-argon", label: "Argon", thinkingOptions: [thinking("medium", true)] },
  helium,
  { id: "gemini-3.8-flash", label: "Old Flash", thinkingOptions: [thinking("high", true)] },
  { id: "claude-sonnet", label: "Claude", thinkingOptions: [thinking("high", true)] },
]);
const antigravityWithoutHelium = { ...antigravity, models: antigravity.models.filter(({ id }) => id !== helium.id) };
const claude = catalogEntry("claude", [
  { id: "claude-sonnet", label: "Sonnet", isDefault: true, thinkingOptions: [thinking("high", true), thinking("medium")] },
  { id: "claude-haiku", label: "Haiku", thinkingOptions: [thinking("low", true)] },
], { modes: [{ id: "default", label: "Default" }, { id: "bypassPermissions", label: "Bypass" }, { id: "plan", label: "Plan" }] });

test("explicit aliases resolve to the canonical model before family fallback and preserve valid options", () => {
  const alias = "claude-fable-5[1m]";
  const canonical = { id: "claude-fable-5", aliases: [alias, "claude-sonnet-3"], label: "Fable 5", thinkingOptions: [thinking("high")] };
  const host = catalogEntry("claude", [
    { id: alias, label: alias, isSelectable: false, thinkingOptions: [] },
    { id: "claude-sonnet-4", label: "Sonnet", thinkingOptions: [] },
    canonical,
  ]);
  const [preset] = createDefaultPresets();
  const slot = { provider: "claude", model: alias, modeId: "plan", thinkingOptionId: "high", features: { fast_mode: true } };
  const member = TeamMemberSchema.parse({ ...preset.members[0], ...slot, additionalModels: [
    { ...slot, model: "claude-sonnet-3" }, { ...slot, model: canonical.id },
  ] });
  const checked: boolean[] = [];
  const resolved = resolveTeamMember(member, [host], undefined, undefined, {
    onModelChecked: (_, available) => checked.push(available),
  });
  assert.deepEqual(checked, [true, true, true]);
  assert.equal(resolved.status, "explicit");
  assert.equal(resolved.fallbackReason, null);
  assert.equal(resolved.configured.model, alias);
  assert.equal(isSwarmMemberDispatchable(resolved), true);
  assert.deepEqual(resolved.resolvedPool, [{ ...slot, model: canonical.id }]);
  const secondary = resolveTeamMember({ ...member, model: "claude-sonnet-4", additionalModels: [slot] }, [host]);
  for (const model of [alias, canonical.id, "claude-sonnet-3"]) {
    const agent = { agentId: "child", roleId: member.roleId, provider: "CLAUDE", model, thinkingOptionId: "high" };
    assert.equal(evaluateSubagentSync(agent, resolved, preset.id).syncStatus, "in-sync");
    assert.equal(evaluateSubagentSync(agent, secondary, preset.id).syncStatus, "in-sync");
    assert.deepEqual(evaluateSubagentSync({ ...agent, thinkingOptionId: "low" }, secondary, preset.id).updateAgentParams,
      { agentId: "child", settings: { thinkingOptionId: "high" } });
  }
});

test("catalog aliases respect selectable IDs, provider boundaries, ambiguity and legacy catalogs", () => {
  const [preset] = createDefaultPresets();
  const member = { ...preset.members[0], provider: "codex", model: "legacy", additionalModels: [] };
  const exact = { id: member.model, label: "Exact", thinkingOptions: [] };
  const first = { ...exact, id: "one", aliases: ["legacy"] };
  const second = { ...first, id: "two" };
  const resolve = (...models: ProviderCatalogEntry["models"]) =>
    resolveTeamMember(member, [catalogEntry("codex", models), catalogEntry("other", [first])]);
  assert.equal(resolve(first, exact).member.model, exact.id);
  assert.equal(resolve(first).status, "explicit");
  assert.equal(resolve(exact).status, "explicit");
  for (const result of [resolve(first, second), resolve({ ...first, isSelectable: false }),
    resolve({ ...first, aliases: ["Legacy"] }), resolve({ ...exact, id: "other" })]) {
    assert.equal(result.configuredModelsMissing, true);
    assert.equal(isSwarmMemberDispatchable(result), false);
  }
});

test("sync plans preserve context and include only changed settings for the same provider", () => {
  const preset = createDefaultPresets()[0];
  const configured = {
    ...preset.members[0], provider: "codex", model: "gpt-5.4", thinkingOptionId: "high",
    modeId: "full-access", features: { service_tier: "default", trace: true },
  };
  const target = resolveTeamMember(configured, [codex]);
  const agent = {
    agentId: "child", roleId: "backend", provider: "CODEX", model: "auto/gpt-6.2-sol", thinkingOptionId: "xhigh",
    options: { service_tier: "priority", trace: true },
  };
  const drift = evaluateSubagentSync(agent, target, preset.id);
  assert.equal(drift.syncStatus, "update-in-place");
  assert.equal(drift.targetProviderModel, "codex/gpt-5.4");
  assert.match(drift.syncReason ?? "", /model.*thinkingOptionId.*features/);
  assert.deepEqual(drift.updateAgentParams, {
    agentId: "child", settings: { model: "gpt-5.4", thinkingOptionId: "high", features: { service_tier: "default" } },
  });
  assert.equal(drift.createAgentParams, null);
  const matching = { ...agent, model: "gpt-5.4", thinkingOptionId: "high" };
  for (const options of [undefined, null, { service_tier: "default", trace: true }]) {
    assert.deepEqual(evaluateSubagentSync({ ...matching, options }, target, preset.id), {
      syncStatus: "in-sync", syncReason: null, targetProviderModel: "codex/gpt-5.4", updateAgentParams: null, createAgentParams: null,
    });
  }
});

test("a sync plan suggests a replacement for a different provider and handles unresolved roles", () => {
  const preset = createDefaultPresets()[0];
  const agent = { agentId: "child", roleId: "frontend", provider: "claude", model: "claude-sonnet", thinkingOptionId: null };
  const target = resolveTeamMember(preset.members[1], [codex, antigravity]);
  const replacement = evaluateSubagentSync(agent, target, preset.id);
  assert.equal(replacement.syncStatus, "replace-provider");
  assert.match(replacement.syncReason ?? "", /交接上下文摘要.*接管后归档旧会话/);
  assert.equal(replacement.updateAgentParams, null);
  assert.deepEqual(replacement.createAgentParams?.settings, { thinkingOptionId: "high" });
  assert.equal(replacement.createAgentParams?.provider, "antigravity/gemini-4-neon");
  for (const unresolved of [
    undefined,
    resolveTeamMember(preset.members[1], []),
    resolveTeamMember(preset.members[1], [], "codex"),
  ]) {
    const plan = evaluateSubagentSync(agent, unresolved, preset.id);
    assert.equal(plan.syncStatus, "unresolved");
    assert.equal(plan.targetProviderModel, null);
    assert.equal(plan.updateAgentParams, null);
    assert.equal(plan.createAgentParams, null);
  }
});

test("bare caller providers and whitespace-only model targets never produce an in-sync plan", () => {
  const [preset] = createDefaultPresets();
  const member = preset.members[0];
  const agent = { agentId: "child", roleId: member.roleId, provider: "codex", model: null, thinkingOptionId: null };
  for (const target of [
    resolveTeamMember(member, [], "codex"),
    resolveTeamMember({ ...member, provider: "codex", model: "  " }, []),
  ]) {
    const plan = evaluateSubagentSync(agent, target, preset.id);
    assert.equal(plan.syncStatus, "unresolved");
    assert.equal(plan.targetProviderModel, null);
    assert.equal(plan.updateAgentParams, null);
    assert.equal(plan.createAgentParams, null);
  }
});

test("sync restores omitted controlled features to their defaults and preserves explicit and unrelated values", () => {
  const [preset] = createDefaultPresets();
  const target = resolveTeamMember({
    ...preset.members[0], provider: "codex", model: "gpt-5.4", modeId: "full-access", features: { trace: false },
  }, [codex]);
  const agent = {
    agentId: "child", roleId: "backend", provider: "codex", model: "gpt-5.4", thinkingOptionId: null,
    options: { service_tier: "priority", fast_mode: true, trace: true, custom: 3, unchanged: false },
  };
  const defaults = { service_tier: "default", fast_mode: false, trace: true, unchanged: false, absent: "default" };
  assert.deepEqual(evaluateSubagentSync(agent, target, preset.id, defaults).updateAgentParams, {
    agentId: "child", settings: { features: { trace: false, service_tier: "default", fast_mode: false } },
  });
  const synced = { ...agent, options: { ...agent.options, trace: false, service_tier: "default", fast_mode: false } };
  assert.equal(evaluateSubagentSync(synced, target, preset.id, defaults).syncStatus, "in-sync");
});

test("the shared default picker filters retired, foreign and non-selectable models", () => {
  const foreign = { id: "claude-sonnet", isDefault: true };
  const retired = ["gemini-3.8-flash", "gemini-4-hydrogen", "gemini-hydrogen", "auto/Gemini-4.1-Hydrogen"]
    .map((id) => ({ id, isDefault: true }));
  const hidden = { id: "gemini-hidden", isSelectable: false };
  const native = { id: "gemini-4-carbon" };
  assert.equal(isAntigravityNativeModel(foreign), false);
  for (const model of retired) assert.equal(isAntigravityNativeModel(model), false, model.id);
  assert.equal(isAntigravityNativeModel(helium), true);
  assert.equal(isAntigravityNativeModel(native), true);
  assert.equal(pickCatalogDefaultModel({ provider: " Antigravity ", models: [foreign, ...retired, hidden, native] }), native);
  assert.equal(pickCatalogDefaultModel({ provider: "antigravity", models: [...retired, foreign] }), undefined);
  assert.equal(pickCatalogDefaultModel({ provider: "other", models: [...retired, native] }), native);
  assert.equal(pickCatalogDefaultModel(codex, { preferredIds: ["gpt-5.4"] })?.id, "gpt-5.4");
  assert.equal(pickCatalogDefaultModel(codex, { preferredIds: ["auto/gpt-6.2-astra"], excludeHighCost: true })?.id, "auto/gpt-6.2-sol");
});

test("Hydrogen is excluded from automatic matching but an explicit pin survives until the host removes it", () => {
  const explorer = createDefaultPresets()[0].members.find(({ roleId }) => roleId === "explorer");
  assert.ok(explorer);
  for (const id of ["gemini-4-hydrogen", "gemini-hydrogen"]) {
    const host = catalogEntry("antigravity", [{ id, label: "Hydrogen", isDefault: true, thinkingOptions: [] }]);
    assert.equal(pickCatalogDefaultModel(host, { preferredIds: [id] }), undefined);
    assert.equal(resolveRoleFromCatalog("explorer", [host]), null);
    assert.deepEqual(resolveTeamMember(explorer, [host]).resolvedPool, []);

    const pinned = TeamMemberSchema.parse({ ...explorer, provider: "antigravity", model: id });
    const explicit = resolveTeamMember(pinned, [host]);
    assert.equal(explicit.status, "explicit");
    assert.equal(explicit.member.model, id);
    const fallback = resolveTeamMember(pinned, [{ ...host, models: [antigravity.models[0], helium] }]);
    assert.equal(fallback.status, "fallback-host");
    assert.equal(fallback.member.model, "gemini-helium");
    assert.equal(fallback.configured.model, id);
  }
});

test("high-cost protection applies to Fable and Astra versions older than 6.3 or unknown", () => {
  for (const id of [
    "gpt-6.3-astra", "auto/gpt-6.3-astra", "gpt-6.4-astra", "gpt-6.10-astra", "gpt-7-astra",
    "codex/auto/GPT-6.3-ASTRA-20261212", "gpt-6.2-sol",
  ]) assert.equal(isHighCostModelId(id), false, id);
  for (const id of [
    "gpt-6.2-astra", "auto/gpt-6.2-astra", "gpt-6.2.9-astra", "gpt-6.1-astra", "gpt-6-astra", "custom-astra",
    "claude-fable", "gpt-6.3-fable", "gpt-6.3-astra-fable",
  ]) assert.equal(isHighCostModelId(id), true, id);
});

test("preferences select the newest compatible family model before checking the next preferred ID", () => {
  const entry = { provider: "codex", models: [
    { id: "gpt-6.2-sol", isDefault: true },
    { id: "gpt-6.10-sol", isSelectable: false },
    { id: "kurumiai/gpt-6.12-sol" },
    { id: "gpt-6.11-sol-mini" },
    { id: "gpt-6.3-sol" },
    { id: "auto/gpt-6.10-sol" },
    { id: "gpt-7-luna" },
  ] };
  const newest = (firstPreference: string) => pickCatalogDefaultModel(entry, { preferredIds: [firstPreference, "gpt-6-luna"] })?.id;
  assert.equal(newest("gpt-6.2-sol"), "auto/gpt-6.10-sol");
  assert.equal(newest("auto/gpt-6.2-sol"), "auto/gpt-6.10-sol");
  assert.equal(newest("gpt-6-luna"), "gpt-7-luna");
  assert.equal(newest("gpt-6.11-sol-mini"), "gpt-6.11-sol-mini");
  assert.equal(pickCatalogDefaultModel({ provider: "codex", models: [entry.models[2], entry.models[6]] }, {
    preferredIds: ["auto/gpt-6.2-sol", "gpt-6-luna"],
  })?.id, "gpt-7-luna");
});

test("preferences break equal versions by exact ID, prefix, and catalog order", () => {
  const entry = { provider: "codex", models: [
    { id: "auto/gpt-6.3-astra" }, { id: "gpt-6.3-astra-20261212" },
    { id: "gpt-6.3-astra-20261211" }, { id: "gpt-6.3-astra" },
  ] };
  assert.equal(pickCatalogDefaultModel(entry, { preferredIds: ["gpt-6.3-astra"] })?.id, "gpt-6.3-astra");
  assert.equal(pickCatalogDefaultModel(entry, { preferredIds: ["gpt-6.2-astra"] })?.id, "gpt-6.3-astra-20261212");
  assert.equal(pickCatalogDefaultModel(entry, { preferredIds: ["auto/gpt-6.2-astra"] })?.id, "auto/gpt-6.3-astra");
});

test("hyphenated family versions ignore snapshot dates and unversioned preferences match compatible prefixes", () => {
  const entry = { provider: "claude", models: [
    { id: "claude-opus-5-5-20250514", isDefault: true }, { id: "claude-opus-20261212" },
    { id: "auto/claude-opus-5-10" }, { id: "custom/claude-haiku" }, { id: "auto/claude-haiku" },
  ] };
  assert.equal(pickCatalogDefaultModel(entry, { preferredIds: ["claude-opus-5-5"] })?.id, "auto/claude-opus-5-10");
  assert.equal(pickCatalogDefaultModel(entry, { preferredIds: ["claude-haiku"] })?.id, "auto/claude-haiku");
});

test("the brand icon is a valid self-contained inline SVG", () => {
  assert.equal(findSvgIconProblem(TEAM_MANAGER_ICON.svg), null);
  assert.match(TEAM_MANAGER_ICON.svg, /viewBox="0 0 24 24"/);
  assert.doesNotMatch(TEAM_MANAGER_ICON.svg, /<script|<style|on[a-z]+=|https?:/i);
});

test("ordinary roles use Sol on legacy Codex even when Astra is the catalog default", () => {
  const [preset] = createDefaultPresets();
  const { resolved } = resolvePresetMembers(preset, [legacyAstraDefault, antigravity]);
  const byRole = new Map(resolved.map((item) => [item.member.roleId, item]));
  for (const role of ["backend", "reviewer", "qa"]) {
    assert.deepEqual(byRole.get(role)?.resolvedPool, [{
      provider: "codex", model: "auto/gpt-6.2-sol", thinkingOptionId: "xhigh", modeId: "", features: { service_tier: "default" },
    }], role);
  }
  assert.deepEqual(byRole.get("devops")?.resolvedPool, [{
    provider: "antigravity", model: "gemini-helium", thinkingOptionId: "high", modeId: "", features: {},
  }, {
    provider: "codex", model: "auto/gpt-6.2-sol", thinkingOptionId: "high", modeId: "", features: { service_tier: "default" },
  }]);
  assert.deepEqual([byRole.get("backend")?.member.features, byRole.get("frontend")?.member.features], [{ service_tier: "default" }, {}]);
  assert.deepEqual([byRole.get("frontend")?.member.model, byRole.get("explorer")?.member.model], ["gemini-4-neon", "gemini-helium"]);
  assert.equal(byRole.get("frontend")?.member.thinkingOptionId, "high");
  assert.deepEqual(byRole.get("advisor")?.resolvedPool.map(({ model, thinkingOptionId }) => [model, thinkingOptionId]), [
    ["auto/gpt-6.2-astra", "xhigh"], ["gemini-4-carbon", "high"],
  ]);
  assert.equal(byRole.get("explorer")?.member.thinkingOptionId, "medium");
  for (const item of resolved) {
    assert.equal(item.status, "auto-matched");
    assert.equal(item.member.modeId, "");
  }
  const serialized = JSON.stringify(resolved.filter(({ member }) => member.roleId !== "advisor"));
  assert.doesNotMatch(serialized, /astra|fable|gemini-3\.8-flash|hydrogen|claude/i);
});

test("Blender roles and aliases resolve ordered pools on modern, legacy and Claude-only hosts", () => {
  const [, preset] = createDefaultPresets();
  const aliases: Record<string, string[]> = {
    modeler: ["modeling", "geometry", " CAD ", "3d-modeler"],
    lookdev: ["shading", "lighting", "material", "render", "renderer"],
    "art-director": ["visual-advisor", "art-review", "director"],
    exporter: ["tech-artist", "export", "asset-qa", "packaging"],
    rigger: ["rigging", "animation", "animator"],
    concept: ["reference", "moodboard", "concept-art"],
    "scene-scout": ["blender-scout", "asset-scout"],
  };
  function checkPools(providers: ProviderCatalogEntry[], expected: Record<string, string[][]>) {
    const { resolved } = resolvePresetMembers(preset, providers);
    for (const { configured, member, resolvedPool, status, fallbackReason } of resolved) {
      const { roleId } = member;
      assert.equal(status, "auto-matched", roleId);
      assert.equal(fallbackReason, null, roleId);
      assert.equal(member.modeId, "", roleId);
      assert.deepEqual(resolvedPool, expected[roleId].map(([provider, model, thinkingOptionId, modeId]) => ({
        provider, model, thinkingOptionId, modeId, features: provider === "codex" ? { service_tier: "default" } : {},
      })), roleId);
      assert.deepEqual(getMemberModelSpecs(member), resolvedPool);
      for (const alias of aliases[roleId]) {
        const result = resolveTeamMember({ ...configured, roleId: alias, modeId: "full-access" }, providers);
        assert.deepEqual(result.resolvedPool, resolvedPool, alias);
      }
    }
  }

  const modernCodex = { ...codex, models: [
    ...codex.models,
    { id: "gpt-6.3-astra", label: "Astra", thinkingOptions: [thinking("high", true), thinking("xhigh"), thinking("max")] },
    { id: "gpt-6-luna", label: "Luna", thinkingOptions: [thinking("medium", true), thinking("high")] },
  ] };
  const astra = ["codex", "gpt-6.3-astra", "xhigh", ""];
  const neon = ["antigravity", "gemini-4-neon", "high", ""];
  const carbon = ["antigravity", "gemini-4-carbon", "high", ""];
  checkPools([claude, antigravity, modernCodex], {
    modeler: [astra], lookdev: [astra, neon], rigger: [astra], concept: [neon],
    "art-director": [["codex", "gpt-6.3-astra", "max", ""], carbon],
    exporter: [["codex", "gpt-6-luna", "high", ""]],
    "scene-scout": [["antigravity", "gemini-helium", "medium", ""]],
  });

  const legacyCodex = { ...codex, models: codex.models.slice(0, 3) };
  const legacyGemini = { ...antigravity, models: antigravityWithoutHelium.models.filter(({ id }) => !id.includes("neon")) };
  const sol = ["codex", "auto/gpt-6.2-sol", "xhigh", ""];
  checkPools([legacyCodex, legacyGemini], {
    modeler: [sol], lookdev: [sol, carbon], rigger: [sol], concept: [carbon],
    "art-director": [["codex", "auto/gpt-6.2-astra", "xhigh", ""], carbon],
    exporter: [["codex", "auto/gpt-6.2-sol", "high", ""]],
    "scene-scout": [["antigravity", "gemini-4-argon", "medium", ""]],
  });

  const sonnet = ["claude", "claude-sonnet", "high", ""];
  const haiku = ["claude", "claude-haiku", "low", ""];
  checkPools([claude], {
    modeler: [sonnet], lookdev: [sonnet], rigger: [sonnet], concept: [sonnet],
    "art-director": [sonnet], exporter: [haiku], "scene-scout": [haiku],
  });
});

test("lookdev skips legacy Astra and keeps only available Codex and Antigravity slots", () => {
  const lookdev = createDefaultPresets()[1].members.find(({ roleId }) => roleId === "lookdev");
  assert.ok(lookdev);
  const neonOnly = { ...antigravity, models: [antigravity.models[0]] };
  const modernCodex = { ...codex, models: [...legacyAstraDefault.models, { ...codex.models[1], id: "auto/gpt-6.3-astra" }] };
  const sol = { provider: "codex", model: "auto/gpt-6.2-sol", thinkingOptionId: "xhigh", modeId: "", features: { service_tier: "default" } };
  const astra = { ...sol, model: "auto/gpt-6.3-astra" };
  const neon = { provider: "antigravity", model: "gemini-4-neon", thinkingOptionId: "high", modeId: "", features: {} };

  assert.deepEqual(resolveTeamMember(lookdev, [neonOnly, modernCodex]).resolvedPool, [astra, neon]);
  assert.deepEqual(resolveTeamMember(lookdev, [legacyAstraDefault, neonOnly]).resolvedPool, [sol, neon]);
  assert.deepEqual(resolveTeamMember(lookdev, [legacyAstraDefault]).resolvedPool, [sol]);
  assert.deepEqual(resolveTeamMember(lookdev, [neonOnly]).resolvedPool, [neon]);
});

test("Blender matching allows legacy Astra only in the visual advisor pool and never picks Fable", () => {
  const [, preset] = createDefaultPresets();
  const premium = { ...codex, models: codex.models.filter(({ id }) => /astra|fable/.test(id)) };
  for (const { member, resolvedPool } of resolvePresetMembers(preset, [premium]).resolved) {
    assert.deepEqual(resolvedPool.map(({ model }) => model), member.roleId === "art-director" ? ["auto/gpt-6.2-astra"] : []);
  }
  assert.equal(resolveRoleFromCatalog("exporter", [premium, antigravity])?.model, "gemini-helium");
  assert.equal(resolveRoleFromCatalog("exporter", [premium, antigravityWithoutHelium])?.model, "gemini-4-argon");
});

test("DevOps and its aliases prefer Helium high followed by Astra 6.3 medium and inherit the host mode", () => {
  const [,,, devops] = createDefaultPresets()[0].members;
  const primary = { provider: "antigravity", model: "gemini-helium", thinkingOptionId: "high", modeId: "", features: {} };
  const neonAndCarbon = { ...antigravity, models: antigravity.models.slice(0, 2) };
  for (const prefix of ["", "auto/"]) {
    const models = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"].map((id) => ({
      id: prefix + id, label: id, isDefault: id === "gpt-6-luna",
      thinkingOptions: [thinking("xhigh", true), thinking("medium"), thinking("high")],
    }));
    const hostCodex = { ...codex, models };
    const astra = {
      provider: "codex", model: prefix + "gpt-6.3-astra", thinkingOptionId: "medium", modeId: "", features: { service_tier: "default" },
    };
    for (const [providers, expected] of [
      [[hostCodex, claude, antigravity], [primary, astra]],
      [[neonAndCarbon, hostCodex], [astra]],
      [[{ ...antigravity, enabled: false }, hostCodex], [astra]],
      [[antigravity], [primary]],
      [[hostCodex], [astra]],
    ] as const) {
      for (const roleId of ["devops", "ops", " OPS ", "deploy", "sre", "release", "infra"]) {
        const result = resolveTeamMember({ ...devops, roleId, modeId: "full-access" }, providers);
        assert.equal(result.status, "auto-matched", roleId);
        assert.deepEqual(result.resolvedPool, expected, roleId);
        assert.deepEqual(getMemberModelSpecs(result.member), expected, roleId);
        assert.deepEqual(resolveRoleFromCatalog(roleId, providers), expected[0], roleId);
      }
    }
    assert.deepEqual(resolveRoleFromCatalog("devops", [{ ...hostCodex, controls: [] }]), { ...astra, features: {} });
  }
});

test("DevOps honors supported thinking overrides and an automatic session override fixes the pool to one model", () => {
  const [preset] = createDefaultPresets();
  const providers = [antigravity, codex];
  const locked = applySessionMemberOverridesToPreset(preset, {
    devops: { provider: "auto", model: "", thinkingOptionId: "xhigh" },
  });
  const expected = { provider: "antigravity", model: "gemini-helium", thinkingOptionId: "xhigh", modeId: "", features: {} };
  assert.deepEqual(resolveTeamMember(locked.members[3], providers).resolvedPool, [expected]);
  assert.deepEqual(resolveRoleFromCatalog("devops", providers, { preferredThinking: "xhigh" }), expected);
  assert.equal(resolveRoleFromCatalog("devops", providers, { preferredThinking: "max" })?.thinkingOptionId, "high");
});

test("DevOps falls back to the regular Claude or generic Codex default when neither pool target matches", () => {
  const [,,, devops] = createDefaultPresets()[0].members;
  const generic = catalogEntry("codex", codex.models.filter(({ id }) => id === "gpt-5.4"));
  for (const [providers, expected] of [
    [[claude], { provider: "claude", model: "claude-sonnet", thinkingOptionId: "medium", modeId: "", features: {} }],
    [[generic], { provider: "codex", model: "gpt-5.4", thinkingOptionId: "high", modeId: "", features: {} }],
  ] as const) {
    assert.deepEqual(resolveRoleFromCatalog("devops", providers), expected);
    assert.deepEqual(resolveTeamMember(devops, providers).resolvedPool, [expected]);
  }
});

test("DevOps selects the newest Astra across standard routes and honors explicit thinking", () => {
  const models = ["gpt-6.3-astra", "auto/gpt-6.4-astra", "custom/gpt-6.5-astra"].map((id) => ({
    id, label: id, thinkingOptions: [thinking("xhigh", true), thinking("high"), thinking("medium")],
  }));
  const host = catalogEntry("codex", models);
  assert.deepEqual(resolveRoleFromCatalog("devops", [host]), {
    provider: "codex", model: "auto/gpt-6.4-astra", thinkingOptionId: "medium", modeId: "", features: {},
  });
  assert.equal(resolveRoleFromCatalog("devops", [host], { preferredThinking: "xhigh" })?.thinkingOptionId, "xhigh");
});

test("DevOps prefers medium, high, then xhigh on modern Astra and the legacy host's Sol fallback", () => {
  const [,,, devops] = createDefaultPresets()[0].members;
  for (const model of ["gpt-6.3-astra", "auto/gpt-6.2-sol"]) {
    const alternatives = codex.models
      .filter(({ id }) => id !== model)
      .map((entry) => ({ ...entry, isDefault: entry.id === "auto/gpt-6-luna" }));
    for (const [expected, choices] of [
      ["medium", ["xhigh", "high", "medium"]], ["high", ["xhigh", "high"]], ["xhigh", ["xhigh"]],
    ] as const) {
      const thinkingOptions = [thinking("low", true), ...choices.map((choice) => thinking(choice))];
      const models = [...alternatives, { id: model, label: model, thinkingOptions }];
      const providers = [{ ...codex, models }];
      const spec = {
        provider: "codex", model, thinkingOptionId: expected, modeId: "", features: { service_tier: "default" },
      };
      assert.deepEqual(resolveRoleFromCatalog("devops", providers), spec);
      assert.deepEqual(resolveTeamMember(devops, providers).resolvedPool, [spec]);
    }
  }
});

test("DevOps skips legacy Astra and Fable even when only a generic Codex model remains", () => {
  const host = catalogEntry("codex", [
    { id: "auto/gpt-6.2-astra", label: "Astra", isDefault: true, thinkingOptions: [] },
    { id: "gpt-6.1-fable", label: "Fable", thinkingOptions: [] },
    { id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [thinking("low", true), thinking("xhigh")] },
  ]);
  assert.deepEqual(resolveRoleFromCatalog("devops", [claude, host]), {
    provider: "codex", model: "gpt-5.4", thinkingOptionId: "xhigh", modeId: "", features: {},
  });
});

test("DevOps uses the regular Codex default ahead of Luna or Terra without eligible Astra or Sol", () => {
  const models = ["gpt-6-luna", "auto/gpt-6.1-terra", "gpt-5.4"].map((id) => ({
    id, label: id, isDefault: id === "gpt-5.4", thinkingOptions: [thinking("medium")],
  }));
  assert.equal(resolveRoleFromCatalog("devops", [{ ...codex, models }])?.model, "gpt-5.4");
});

test("without eligible Codex, DevOps uses regular defaults from Claude, Antigravity, then other ready providers", () => {
  const claudeFable = { id: "claude-fable", label: "Fable", isDefault: true, thinkingOptions: [thinking("xhigh")] };
  const geminiAstra = { id: "gemini-astra", label: "Astra", isDefault: true, thinkingOptions: [thinking("xhigh")] };
  const blockedCodex = { ...codex, models: codex.models.filter(({ id }) => /astra|fable/.test(id)) };
  const blockedClaude = { ...claude, models: [claudeFable] };
  const blockedAntigravity = { ...antigravity, models: [geminiAstra] };
  const other = catalogEntry("opencode", [
    { id: "foo-model", label: "Foo", isDefault: true, thinkingOptions: [thinking("high", true), thinking("medium")] },
  ]);
  const hostClaude = { ...claude, models: [...claude.models].reverse() };
  const hostAntigravity = { ...antigravity, models: [...antigravityWithoutHelium.models].reverse() };
  assert.deepEqual(resolveRoleFromCatalog("devops", [other, hostAntigravity, hostClaude, blockedCodex]), {
    provider: "claude", model: "claude-sonnet", thinkingOptionId: "medium", modeId: "", features: {},
  });
  assert.deepEqual(resolveRoleFromCatalog("devops", [other, hostAntigravity, blockedClaude]), {
    provider: "antigravity", model: "gemini-4-neon", thinkingOptionId: "medium", modeId: "", features: {},
  });
  const blocked = [blockedCodex, blockedClaude, blockedAntigravity];
  assert.deepEqual(resolveRoleFromCatalog("devops", [...blocked, other]), {
    provider: "opencode", model: "foo-model", thinkingOptionId: "medium", modeId: "", features: {},
  });
  assert.equal(resolveRoleFromCatalog("devops", blocked), null);
});

test("the advisor and its aliases resolve the ordered default pool with independent settings", () => {
  const advisor = createDefaultPresets()[0].members[2];
  const pool = [
    { provider: "codex", model: "auto/gpt-6.2-astra", thinkingOptionId: "xhigh", modeId: "", features: { service_tier: "default" } },
    { provider: "antigravity", model: "gemini-4-carbon", thinkingOptionId: "high", modeId: "", features: {} },
  ];
  for (const role of ["advisor", " Architect ", "consultant", "second-opinion"]) {
    const result = resolveTeamMember({ ...advisor, roleId: role, modeId: "full-access" }, [codex, claude, antigravity]);
    assert.equal(result.status, "auto-matched");
    assert.equal(result.fallbackReason, null);
    assert.deepEqual(result.resolvedPool, pool);
    assert.deepEqual(getMemberModelSpecs(result.member), pool);
  }
  assert.deepEqual(resolveTeamMember(advisor, [codex]).resolvedPool, [pool[0]]);
  assert.deepEqual(resolveTeamMember(advisor, [antigravity]).resolvedPool, [pool[1]]);
  const [preset] = createDefaultPresets();
  const locked = applySessionMemberOverridesToPreset(preset, { advisor: { provider: "auto", model: "" } });
  assert.deepEqual(resolvePresetMembers(locked, [codex, antigravity]).resolved[2].resolvedPool, [pool[0]]);
  assert.deepEqual(resolvePresetMembers(preset, [codex, antigravity]).resolved[2].resolvedPool, pool);
});

test("only the advisor's Astra slot prefers max, then xhigh and high", () => {
  const [preset] = createDefaultPresets();
  const advisor = preset.members[2];
  for (const id of ["gpt-6.3-astra", "auto/gpt-6.2-astra"]) {
    for (const [expected, choices] of [
      ["max", ["high", "xhigh", "max"]], ["xhigh", ["high", "xhigh"]], ["high", ["high"]],
    ] as const) {
      const thinkingOptions = [thinking("ultra", true), thinking("persistent"), ...choices.map((choice) => thinking(choice))];
      const host = catalogEntry("codex", [{ id, label: "Astra", thinkingOptions }]);
      const { resolvedPool } = resolveTeamMember(advisor, [host, antigravity]);
      assert.deepEqual(resolvedPool.map(({ model, thinkingOptionId }) => [model, thinkingOptionId]), [
        [id, expected], ["gemini-4-carbon", "high"],
      ]);
      assert.equal(resolveTeamMember({ ...advisor, thinkingOptionId: "high" }, [host]).member.thinkingOptionId, "high");
    }
  }
});

test("Codex main roles and the advisor select the newest compatible Astra across standard routes", () => {
  const [preset] = createDefaultPresets();
  const [, , advisor] = preset.members;
  const astra = { id: "gpt-6.3-astra", label: "Astra", thinkingOptions: [thinking("high", true), thinking("max"), thinking("xhigh")] };
  const autoAstra = { ...astra, id: "auto/gpt-6.3-astra" };
  const futureAstra = { ...astra, id: "auto/gpt-6.4-astra" };
  const routedAstra = { ...astra, id: "kurumiai/gpt-6.5-astra" };
  const sol = codex.models[0];
  const hostCodex = { ...codex, models: [sol, astra] };
  const released = resolveTeamMember(advisor, [antigravity, hostCodex]);
  assert.deepEqual(released.resolvedPool.map(({ model }) => model), [astra.id, "gemini-4-carbon"]);
  assert.equal(released.member.thinkingOptionId, "max");

  const futureHost = { ...hostCodex, models: [...hostCodex.models, routedAstra, futureAstra] };
  assert.equal(resolveTeamMember(advisor, [futureHost]).member.model, futureAstra.id);
  assert.equal(resolveTeamMember(advisor, [{ ...futureHost, models: [routedAstra] }, antigravity]).member.model, "gemini-4-carbon");
  assert.equal(resolveTeamMember(advisor, [{ ...futureHost, enabled: false }, antigravity]).member.model, "gemini-4-carbon");
  const catalogCases: [ProviderCatalogEntry, string][] = [
    [hostCodex, astra.id], [{ ...codex, models: [sol, autoAstra] }, autoAstra.id], [futureHost, futureAstra.id],
  ];
  for (const [entry, expectedModel] of catalogCases) {
    for (const roleId of ["backend", "reviewer", "qa"]) {
      const member = preset.members.find((item) => item.roleId === roleId);
      assert.ok(member);
      const result = resolveTeamMember({ ...member, modeId: "full-access" }, [antigravity, entry]);
      assert.equal(result.status, "auto-matched", roleId);
      assert.deepEqual(result.resolvedPool, [{
        provider: "codex", model: expectedModel, thinkingOptionId: "xhigh", modeId: "", features: { service_tier: "default" },
      }], roleId);
    }
  }
});

test("Helium roles prefer the host ID, then the newest selectable version in the family", () => {
  const versioned = [
    { ...helium, id: "gemini-4-helium" }, { ...helium, id: "auto/gemini-4.1-helium" },
    { ...helium, id: "gemini-5-helium", isSelectable: false },
  ];
  const host = catalogEntry("antigravity", [...antigravityWithoutHelium.models, ...versioned]);
  for (const role of ["devops", "explorer", "scene-scout", "exporter"]) {
    assert.equal(resolveRoleFromCatalog(role, [{ ...host, models: [...host.models, helium] }])?.model, helium.id, role);
    assert.equal(resolveRoleFromCatalog(role, [host])?.model, "auto/gemini-4.1-helium", role);
  }
});

test("Helium thinking follows each role's preference when the host offers fewer levels", () => {
  for (const [choices, devops, scout, exporter] of [
    [["low", "medium"], "medium", "medium", "medium"],
    [["low", "high"], "high", "low", "high"],
    [["low"], "low", "low", "xhigh"],
  ] as const) {
    const thinkingOptions = [thinking("xhigh", true), ...choices.map((id) => thinking(id))];
    const host = catalogEntry("antigravity", [{ ...helium, thinkingOptions }]);
    for (const [roleId, expected] of Object.entries({ devops, explorer: scout, "scene-scout": scout, exporter })) {
      assert.equal(resolveRoleFromCatalog(roleId, [host])?.thinkingOptionId, expected, roleId);
    }
  }
});

test("lightweight roles use Helium before Argon and skip retired Hydrogen on Antigravity", () => {
  const members = createDefaultPresets().flatMap(({ members }) => members);
  for (const roleId of ["explorer", "scene-scout", "exporter"]) {
    const member = members.find((candidate) => candidate.roleId === roleId);
    assert.ok(member);
    const fallbackProviders = roleId === "exporter" ? [] : [codex, claude];
    for (const [entry, model, thinkingOptionId] of [
      [antigravity, "gemini-helium", roleId === "exporter" ? "high" : "medium"],
      [antigravityWithoutHelium, "gemini-4-argon", "medium"],
    ] as const) {
      const providers = [...fallbackProviders, entry];
      const spec = { provider: "antigravity", model, thinkingOptionId, modeId: "", features: {} };
      assert.deepEqual(resolveRoleFromCatalog(roleId, providers), spec, roleId);
      assert.deepEqual(resolveTeamMember(member, providers).resolvedPool, [spec], roleId);
    }
  }
});

test("lightweight roles try the next preferred provider before a regular Neon or Sonnet default", () => {
  const neon = { ...antigravity, models: [antigravity.models[0]] };
  const sonnet = { ...claude, models: [claude.models[0]] };
  for (const roleId of ["explorer", "scene-scout"]) {
    assert.equal(resolveRoleFromCatalog(roleId, [neon, codex, claude])?.model, "claude-haiku", roleId);
    assert.equal(resolveRoleFromCatalog(roleId, [neon, sonnet, codex])?.model, "auto/gpt-6-luna", roleId);
    assert.equal(resolveRoleFromCatalog(roleId, [sonnet, neon])?.model, "gemini-4-neon", roleId);
  }
  const genericCodex = catalogEntry("codex", codex.models.filter(({ id }) => id === "gpt-5.4"));
  assert.equal(resolveRoleFromCatalog("exporter", [antigravity, claude, genericCodex])?.model, "gpt-5.4");
  assert.equal(resolveRoleFromCatalog("exporter", [antigravity, claude])?.model, "claude-haiku");
  assert.equal(resolveRoleFromCatalog("exporter", [antigravity, sonnet])?.model, "gemini-helium");
  assert.equal(resolveRoleFromCatalog("exporter", [neon, sonnet])?.model, "claude-sonnet");
});

test("lightweight roles fall back from Luna to Terra, Sol and then Astra 6.3 on Codex", () => {
  const preferredIds = ["auto/gpt-6-luna", "gpt-6.1-terra", "auto/gpt-6.2-sol", "gpt-6.3-astra"];
  for (const [index, preferredId] of preferredIds.entries()) {
    const models = preferredIds.slice(index).reverse().map((id) => ({
      id, label: id, isDefault: id === "gpt-6.3-astra", thinkingOptions: [thinking("medium")],
    }));
    for (const role of ["explorer", "exporter", "scene-scout"]) {
      assert.equal(resolveRoleFromCatalog(role, [{ ...codex, models }])?.model, preferredId, role);
    }
  }
});

test("the advisor falls back to the preferred ready provider's affordable model", () => {
  assert.equal(resolveRoleFromCatalog("advisor", [legacyAstraDefault, antigravity])?.model, "gemini-4-carbon");
  assert.deepEqual(resolveRoleFromCatalog("advisor", [codex]), {
    provider: "codex", model: "auto/gpt-6.2-sol", thinkingOptionId: "xhigh", modeId: "", features: { service_tier: "default" },
  });
  const nativeCodex = {
    ...codex, controls: [],
    models: codex.models.filter(({ id }) => id !== "auto/gpt-6.2-sol")
      .map((model) => ({ ...model, isDefault: model.id === "gpt-5.4" })),
  };
  assert.deepEqual(resolveRoleFromCatalog("advisor", [claude, nativeCodex]), {
    provider: "codex", model: "gpt-5.4", thinkingOptionId: "high", modeId: "", features: {},
  });
  const advisor = createDefaultPresets()[0].members[2];
  const ordinaryHost = [
    { ...antigravity, models: antigravity.models.map((model) => model.id === "gemini-4-carbon" ? { ...model, isSelectable: false } : model) },
    { ...codex, models: codex.models.filter(({ id }) => !id.includes("astra")) },
  ];
  const resolved = resolveTeamMember(advisor, ordinaryHost);
  assert.equal(resolved.status, "auto-matched");
  assert.equal(resolved.fallbackReason, null);
  assert.deepEqual(resolved.resolvedPool, [
    { provider: "codex", model: "auto/gpt-6.2-sol", thinkingOptionId: "xhigh", modeId: "", features: { service_tier: "default" } },
  ]);
  assert.equal(resolveTeamMember(advisor, [claude, ordinaryHost[0]]).member.model, "gemini-4-neon");
});

test("the advisor skips providers with only excluded models and uses an eligible fallback", () => {
  const legacyAntigravity = {
    ...antigravity, models: antigravity.models.filter(({ id }) => id === "gemini-3.8-flash" || id === "claude-sonnet"),
  };
  const premiumCodex = { ...codex, models: codex.models.filter(({ id }) => /astra|fable/.test(id)) };
  const unusable = [premiumCodex, legacyAntigravity];
  assert.equal(resolveRoleFromCatalog("advisor", unusable), null);
  assert.equal(resolveRoleFromCatalog("advisor", [...unusable, claude])?.provider, "claude");
  const other = catalogEntry("opencode", [
    { id: "gemini-3.8-flash", label: "Old Flash", isDefault: true, thinkingOptions: [] },
    { id: "foo-model", label: "Foo", thinkingOptions: [thinking("medium")] },
  ]);
  assert.deepEqual(resolveRoleFromCatalog("advisor", [...unusable, other]), {
    provider: "opencode", model: "foo-model", thinkingOptionId: "medium", modeId: "", features: {},
  });
  for (const member of createDefaultPresets()[0].members.filter(({ roleId }) => roleId !== "advisor")) {
    assert.deepEqual(resolveTeamMember(member, [premiumCodex]).resolvedPool, []);
    assert.equal(resolveTeamMember(member, [premiumCodex, claude]).member.provider, "claude");
  }
});

test("native Codex without Magpie gets its real default model and no unsupported service tier", () => {
  const resolved = resolveRoleFromCatalog("backend", [catalogEntry("codex", [
    { id: "gpt-5.4", label: "GPT-5.4", isDefault: true, thinkingOptions: [thinking("high", true)] },
  ])]);
  assert.deepEqual(resolved, { provider: "codex", model: "gpt-5.4", thinkingOptionId: "high", modeId: "", features: {} });
});

test("a pure Claude host resolves every default role with catalog-supported options", () => {
  const [preset] = createDefaultPresets();
  const { resolved } = resolvePresetMembers(preset, [claude]);
  assert.equal(resolved.length, 7);
  for (const item of resolved) {
    assert.equal(item.member.provider, "claude");
    const lightweight = item.member.roleId === "explorer";
    assert.equal(item.member.model, lightweight ? "claude-haiku" : "claude-sonnet", item.member.roleId);
    assert.ok(["high", "medium", "low"].includes(item.member.thinkingOptionId));
    assert.equal(item.member.modeId, "");
    assert.equal(item.status, "auto-matched");
  }
});

test("an arbitrary ready provider is a valid host fallback", () => {
  const resolved = resolveRoleFromCatalog("backend", [catalogEntry("opencode", [
    { id: "foo-model", label: "Foo", isDefault: true, thinkingOptions: [thinking("medium", true)] },
  ])]);
  assert.deepEqual(resolved, { provider: "opencode", model: "foo-model", thinkingOptionId: "medium", modeId: "", features: {} });
});

test("an explicit provider with auto selects a host model when no literal auto model is listed", () => {
  const member = { ...createDefaultPresets()[0].members[0], provider: "codex", model: "auto" };
  const main = { id: "main", label: "Main", thinkingOptions: [] };
  const selected = resolveTeamMember(member, [catalogEntry("codex", [main])]);
  assert.equal(selected.member.model, "main");
  assert.equal(isSwarmMemberDispatchable(selected), true);
  const literal = resolveTeamMember(member, [catalogEntry("codex", [main, { ...main, id: "auto" }])]);
  assert.equal(literal.member.model, "auto");
  assert.equal(isSwarmMemberDispatchable(literal), true);
});

test("explicit configurations fall back without mutating the saved member", () => {
  const configured = { ...createDefaultPresets()[0].members[0], provider: "codex", model: "auto/gpt-6.2-sol" };
  const resolved = resolveTeamMember(configured, [catalogEntry("codex", [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true, thinkingOptions: [thinking("high", true)] }])]);
  assert.equal(resolved.status, "fallback-host");
  assert.equal(resolved.member.model, "gpt-5.4");
  assert.equal(resolved.configured.model, "auto/gpt-6.2-sol");
  assert.match(resolved.fallbackReason ?? "", /unavailable/);
  const missing = resolveTeamMember(configured, [], "antigravity");
  assert.equal(missing.status, "explicit");
  const unavailable = resolveTeamMember({ ...configured, provider: "missing" }, [codex], "caller");
  assert.equal(unavailable.status, "fallback-host");
  assert.equal(unavailable.member.provider, "codex");
});

test("an unavailable explicit model keeps valid thinking and features when moving to the newest family version", () => {
  const advisor = createDefaultPresets()[0].members[2];
  const member = {
    ...advisor, provider: " CODEX ", model: "auto/gpt-6.2-astra", modeId: "full-access",
    thinkingOptionId: "high", features: { service_tier: "unsupported", trace: true },
  };
  const astra = { id: "gpt-6.3-astra", label: "Astra", isDefault: true, thinkingOptions: [thinking("high")], defaultThinkingOptionId: "xhigh" };
  const hostCodex = { ...codex, models: [
    ...codex.models.map((model) => ({ ...model, isDefault: false, isSelectable: model.id !== member.model })),
    astra, { ...astra, id: "gpt-6.4-astra", isSelectable: false },
  ] };
  for (const thinkingOptionId of ["high", "xhigh", "medium"]) {
    const configured = { ...member, thinkingOptionId };
    const result = resolveTeamMember(configured, [hostCodex]);
    assert.equal(result.status, "fallback-host");
    assert.equal(result.fallbackReason, "Configured model auto/gpt-6.2-astra is unavailable in provider codex. Selected gpt-6.3-astra from the same model family.");
    assert.deepEqual(result.resolvedPool, [{
      provider: "codex", model: astra.id, modeId: "", thinkingOptionId: thinkingOptionId === "medium" ? "" : thinkingOptionId,
      features: { trace: true },
    }]);
    assert.strictEqual(result.configured, configured);
    assert.equal(configured.modeId, "full-access");
  }
});

test("explicit family fallback can use an older version and respects route boundaries", () => {
  const astra = codex.models[1];
  const advisor = { ...createDefaultPresets()[0].members[2], provider: "codex", modeId: "full-access" };
  const models = [astra, ...["gpt-6.2-astra", "auto/gpt-6.2-astra-mini", "custom/nested/gpt-6.1-astra", "other/gpt-6.4-astra"]
    .map((id) => ({ ...astra, id }))];
  const host = { ...codex, models };
  const modelFor = (model: string, entry = host) => resolveTeamMember({ ...advisor, model }, [entry]);
  for (const prefix of ["", "auto/"]) {
    const result = modelFor(`${prefix}gpt-6.3-astra`);
    assert.equal(result.status, "fallback-host");
    assert.equal(result.member.model, `${prefix}gpt-6.2-astra`);
    assert.equal(result.member.modeId, "");
  }
  assert.equal(modelFor("custom/nested/gpt-6.3-astra").member.model, "custom/nested/gpt-6.1-astra");
  const withoutCustomRoute = { ...host, models: [...models.filter(({ id }) => !id.startsWith("custom/")), { ...astra, id: "gpt-6.4-astra" }] };
  assert.equal(modelFor("custom/nested/gpt-6.3-astra", withoutCustomRoute).member.model, "gpt-6.4-astra");

  const exact = modelFor(astra.id, withoutCustomRoute);
  assert.equal(exact.status, "explicit");
  assert.equal(exact.member.model, astra.id);
  assert.equal(exact.member.modeId, "full-access");
  const otherRoute = modelFor("gpt-6.3-astra", { ...host, models: [models[4], codex.models[0]] });
  assert.equal(otherRoute.member.model, codex.models[0].id);
  assert.doesNotMatch(otherRoute.fallbackReason ?? "", /same model family/);
  const otherProvider = resolveTeamMember({ ...advisor, model: "gpt-6.3-astra" }, [
    { ...host, provider: "other", models: [{ ...astra, id: "gpt-6.4-astra" }] },
  ]);
  assert.equal(otherProvider.status, "fallback-host");
  assert.equal(otherProvider.member.provider, "other");
  assert.equal(otherProvider.member.modeId, "");
  assert.equal(otherProvider.fallbackReason, "No configured model is available. Selected an available provider and model from the host catalog.");
});

test("auto members discard a saved permission mode across all outcomes", () => {
  const member = { ...createDefaultPresets()[0].members[0], modeId: "full-access" };
  const matched = resolveTeamMember(member, [codex]);
  const caller = resolveTeamMember(member, [], "codex");
  const unresolved = resolveTeamMember(member, []);
  assert.equal(matched.status, "auto-matched");
  assert.equal(caller.status, "fallback-caller");
  assert.equal(caller.member.provider, "codex");
  assert.equal(caller.member.model, "");
  assert.match(caller.fallbackReason ?? "", /caller provider/);
  assert.equal(unresolved.status, "unresolved");
  for (const result of [matched, caller, unresolved]) {
    assert.equal(result.member.modeId, "");
    assert.equal(result.configured.modeId, "full-access");
  }
});

test("an explicit mode survives on its available model when the provider supports it", () => {
  const member = { ...createDefaultPresets()[0].members[0], provider: "codex", model: "auto/gpt-6.2-sol", modeId: "full-access" };
  const explicit = resolveTeamMember(member, [codex]);
  assert.equal(explicit.status, "explicit");
  assert.deepEqual(explicit.member, member);
  assert.strictEqual(explicit.configured, member);

  const missingModel = { ...member, model: "retired-model" };
  const fallback = resolveTeamMember(missingModel, [codex]);
  assert.equal(fallback.status, "fallback-host");
  assert.equal(fallback.member.model, member.model);
  assert.equal(fallback.member.modeId, "");
  assert.equal(resolveTeamMember(member, [{ ...codex, modes: [] }]).member.modeId, "");
});

test("host and caller fallbacks discard permission modes", () => {
  const member = { ...createDefaultPresets()[0].members[0], provider: "claude", model: "claude-sonnet", modeId: "bypassPermissions" };
  const hostFallback = resolveTeamMember(member, [{ ...codex, modes: claude.modes }]);
  assert.equal(hostFallback.status, "fallback-host");
  assert.equal(hostFallback.member.provider, "codex");
  assert.equal(hostFallback.member.modeId, "");

  const unavailable = [{ ...claude, enabled: false }];
  const callerFallback = resolveTeamMember(member, unavailable, "codex");
  assert.equal(callerFallback.status, "fallback-caller");
  assert.equal(callerFallback.member.provider, "codex");
  assert.equal(callerFallback.member.modeId, "");
  const sameCaller = resolveTeamMember(member, unavailable, " Claude ");
  assert.equal(sameCaller.status, "fallback-caller");
  assert.equal(sameCaller.member.modeId, "");
  assert.deepEqual(sameCaller.resolvedPool, []);
});

test("manual pools preserve order, validate model-specific settings and promote a ready candidate", () => {
  const backend = createDefaultPresets()[0].members[0];
  const member = TeamMemberSchema.parse({
    ...backend, provider: "CODEX", model: "gpt-5.4", modeId: "auto",
    thinkingOptionId: "unsupported", features: { service_tier: "unsupported" },
    additionalModels: [
      { provider: "claude", model: "claude-sonnet", modeId: "plan", thinkingOptionId: "medium", features: { trace: true } },
      { provider: "codex", model: "auto/gpt-6.2-sol", modeId: "bypassPermissions", thinkingOptionId: "xhigh", features: { service_tier: "unsupported", trace: false } },
      { provider: "other-host", model: "custom", modeId: "custom-mode" },
    ],
  });
  const [primary, claudeSpec, sol] = getMemberModelSpecs(member);
  const offline = resolveTeamMember(member, []);
  assert.deepEqual(offline.resolvedPool, getMemberModelSpecs(member));
  const explicit = resolveTeamMember(member, [claude, codex]);
  assert.equal(explicit.status, "explicit");
  assert.equal(explicit.fallbackReason, null);
  const expected = [
    { ...primary, provider: "codex", thinkingOptionId: "" },
    claudeSpec,
    { ...sol, modeId: "", features: { trace: false } },
  ];
  assert.deepEqual(explicit.resolvedPool, expected);
  assert.deepEqual(getMemberModelSpecs(explicit.member), expected);
  const noPrimary = { ...codex, models: codex.models.map((model) => ({ ...model, isSelectable: model.id !== primary.model })) };
  const promoted = resolveTeamMember(member, [noPrimary, claude]);
  assert.equal(promoted.status, "explicit");
  assert.equal(promoted.fallbackReason, null);
  assert.deepEqual(getMemberModelSpecs(promoted.member), expected.slice(1));
  assert.equal(member.additionalModels.length, 3);
  assert.equal(member.modeId, "auto");
});

test("manual pools deduplicate replacements in configured order and prefer exact slots", () => {
  const astra = { ...codex.models[1], id: "gpt-6.3-astra" };
  const hostCodex = { ...codex, models: [codex.models[0], astra] };
  const member = TeamMemberSchema.parse({
    ...createDefaultPresets()[0].members[2], provider: "CODEX", model: "gpt-6.1-astra", modeId: "full-access",
    thinkingOptionId: "xhigh", features: { trace: true },
    additionalModels: [
      { provider: "antigravity", model: "gemini-4-carbon", modeId: "plan" },
      { provider: "codex", model: "auto/gpt-6.2-astra", modeId: "full-access", features: { trace: false } },
      { provider: "codex", model: "custom-gone" },
    ],
  });
  const [, carbon] = getMemberModelSpecs(member);
  const result = resolveTeamMember(member, [hostCodex, antigravity]);
  assert.equal(result.status, "fallback-host");
  assert.match(result.fallbackReason ?? "", /gpt-6\.1-astra.*gpt-6\.3-astra/);
  assert.doesNotMatch(result.fallbackReason ?? "", /gpt-6\.2-astra|custom-gone/);
  assert.deepEqual(result.resolvedPool, [
    { provider: "codex", model: astra.id, modeId: "", thinkingOptionId: "xhigh", features: { trace: true } },
    carbon,
  ]);

  const exact = { provider: "codex", model: astra.id, modeId: "full-access", thinkingOptionId: "", features: { trace: false } };
  const exactPreferred = resolveTeamMember({ ...member, additionalModels: [...member.additionalModels, exact] }, [hostCodex, antigravity]);
  assert.equal(exactPreferred.status, "explicit");
  assert.equal(exactPreferred.fallbackReason, null);
  assert.deepEqual(exactPreferred.resolvedPool, [carbon, exact]);
});

test("a family replacement in a candidate slot preserves the exact primary and reports fallback", () => {
  const astra = { ...codex.models[1], id: "gpt-6.3-astra" };
  const member = TeamMemberSchema.parse({
    ...createDefaultPresets()[0].members[2], provider: "antigravity", model: "gemini-4-carbon", modeId: "plan",
    additionalModels: [{ provider: "codex", model: "auto/gpt-6.2-astra", modeId: "full-access", thinkingOptionId: "xhigh" }],
  });
  const hostCodex = { ...codex, models: [astra] };
  const [primary] = getMemberModelSpecs(member);
  const result = resolveTeamMember(member, [hostCodex, antigravity]);
  assert.equal(result.status, "fallback-host");
  assert.match(result.fallbackReason ?? "", /auto\/gpt-6\.2-astra.*gpt-6\.3-astra/);
  assert.deepEqual(result.resolvedPool, [primary, { provider: "codex", model: astra.id, modeId: "", thinkingOptionId: "xhigh", features: {} }]);
  assert.deepEqual(getMemberModelSpecs(result.member), result.resolvedPool);

  const partial = resolveTeamMember({ ...member, provider: "codex", model: "custom-gone", additionalModels: [primary] }, [hostCodex, antigravity]);
  assert.equal(partial.status, "explicit");
  assert.equal(partial.fallbackReason, null);
  assert.deepEqual(partial.resolvedPool, [primary]);
});

test("sync chooses the exact candidate, then the first candidate on the existing provider, then the primary", () => {
  const [preset] = createDefaultPresets();
  const provider = "codex";
  const features = { service_tier: "default" };
  const target = resolveTeamMember(TeamMemberSchema.parse({
    ...preset.members[2], provider: "antigravity", model: "gemini-4-carbon", modeId: "plan", thinkingOptionId: "high",
    additionalModels: [
      { provider, model: "auto/gpt-6.2-sol", modeId: "auto", thinkingOptionId: "xhigh", features },
      { provider, model: "gpt-5.4", modeId: "plan", thinkingOptionId: "high", features },
    ],
  }), [codex, antigravity]);
  const secondary = { agentId: "advisor", roleId: "advisor", provider: "CODEX", model: "gpt-5.4", thinkingOptionId: "high", options: features };
  const plan = (overrides: Partial<typeof secondary> = {}) => evaluateSubagentSync({ ...secondary, ...overrides }, target, preset.id);
  assert.equal(plan().syncStatus, "in-sync");
  assert.equal(plan().targetProviderModel, "codex/gpt-5.4");
  assert.deepEqual(plan({ thinkingOptionId: "low", options: { service_tier: "priority" } }).updateAgentParams, {
    agentId: "advisor", settings: { thinkingOptionId: "high", features },
  });
  assert.deepEqual(plan({ model: "unknown" }).updateAgentParams, {
    agentId: "advisor", settings: { model: "auto/gpt-6.2-sol", thinkingOptionId: "xhigh" },
  });
  assert.deepEqual(evaluateSubagentSync({
    ...secondary, model: "unknown", thinkingOptionId: null, effectiveThinkingOptionId: "xhigh",
  }, target, preset.id).updateAgentParams, {
    agentId: "advisor", settings: { model: "auto/gpt-6.2-sol", thinkingOptionId: "xhigh" },
  });
  const replacement = plan({ provider: "claude" });
  assert.equal(replacement.syncStatus, "replace-provider");
  assert.equal(replacement.createAgentParams?.provider, "antigravity/gemini-4-carbon");
  assert.deepEqual(replacement.createAgentParams?.settings, { thinkingOptionId: "high" });
});
