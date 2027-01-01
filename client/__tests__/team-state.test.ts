import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { sampleWorkspace } from "./helpers/samples.ts";
import { settle, collectNodesByPredicate, createRenderer, press } from "./helpers/renderer.ts";
import type { SwarmDashboardPresenceRegistry } from "../settings-layout-model.ts";
import { findSvgIconProblem, settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  isAntigravityNativeModel,
  pickCatalogDefaultModel,
  resolvePresetMembers,
} from "../../shared/catalog-defaults.ts";
import {
  previewCommanderPromptOutputSchema,
  workspaceTeamStateOutputSchema,
  type DesktopQaStatusOutput,
  type ProviderCatalogEntry,
  type WorkspaceTeamAgent,
} from "../../shared/contracts.ts";
import * as desktopQaSettingsShared from "../../shared/desktop-qa-settings.ts";
import {
  DEFAULT_DESKTOP_QA_SETTINGS,
  DesktopQaSettingsPatchSchema,
  ResolvedDesktopQaSettingsSchema,
  applyDesktopQaPatch,
  resolveDesktopQaSettings,
} from "../../shared/desktop-qa-settings.ts";
import { TEAM_MANAGER_ICON } from "../../shared/icon.ts";
import {
  buildCommanderPrompt,
  buildSubagentRolePrompt,
} from "../../shared/prompt-builder.ts";
import {
  AUTO_PROVIDER,
  computeTeamSyncFingerprint,
  DEFAULT_TEAM_SETTINGS,
  METADATA_KEYS,
  SETTINGS_VERSION,
  TeamMemberSchema,
  TeamPresetSchema,
  teamSettings,
  teamSettingsSchema,
  type MemberModelSpec,
  type TeamSettingsValues,
} from "../../shared/settings.ts";
import type * as DesktopQaSettingsModule from "../desktop-qa-settings.tsx";
import {
  buildAgentDisplaySignature,
  buildComposerSwarmPillPolicySignature,
  buildComposerSwarmPillTargetCacheKey,
  buildPanelAgentGroupKey,
  classifyDesktopQaTabIndicator,
  classifyResponsiveWidth,
  classifySessionTitleMutationFeedback,
  createHostTeamSettingsReader,
  createSwarmDashboardPresenceRegistry,
  DEFAULT_SETTINGS_TAB,
  deriveSessionModeSegment,
  deriveSessionTitlePanelView,
  deriveSwarmBannerView,
  getCompactMemberPoolSummary,
  listConfirmedRightSideSwarmDashboardRootIds,
  openSwarmDashboardForRootTarget,
  resolveEffectivePanelSwarmSource,
  SwarmDashboardOpenError,
  SWARM_DASHBOARD_RIGHT_SPLIT_SHARE,
  shouldCommitSwarmPillTargetResolution,
  shouldFetchDesktopQaStatus,
  shouldHideComposerSwarmPillForRightDashboard,
  slashArgsRequireHostPresets,
  splitPresetMembers,
} from "../settings-layout-model.ts";
import {
  bindSettingsStore,
  getSettingsStoreSnapshot,
  patchTeamSettings,
  refreshTeamSettings,
} from "../settings-store.ts";
import {
  addExcludedDirectory,
  applyModelSelectionToSlot,
  applyPresetTextFieldPatches,
  applyResolvedFallbackToMember,
  buildComposerMetadataPatch,
  buildModelPickerItems,
  buildModelSpecPills,
  classifyArchiveStaleOutcome,
  COMPOSER_AUTO_VALUE,
  COMPOSER_OFF_VALUE,
  computeRoleSlotCounts,
  createNewPreset,
  decodeComposerPresetId,
  deleteMember,
  deletePreset,
  duplicatePreset,
  encodeComposerTeamValue,
  filterModelPickerItems,
  findNextCandidateSpec,
  formatMemberSummary,
  formatSessionOverrideTarget,
  formatWorktreeShortPath,
  groupPanelSubagents,
  hasDuplicatePoolModel,
  hasEligibleBusyQueueMembers,
  hasExcludedDirectory,
  inspectManualPoolAvailability,
  isBusyAgentStatus,
  isDarkSurfaceColor,
  isValidRoleId,
  localizeModeLabel,
  localizeProviderControl,
  localizeThinkingLabel,
  lockPresetMembersToHost,
  normalizeExcludedDirectories,
  parseTeamSlashArgs,
  promotePoolSlotToPrimary,
  removeExcludedDirectory,
  removePoolSlot,
  removeSessionMemberOverride,
  resolveCatalogModelLabel,
  resolveProviderBrandKey,
  resolveSwarmRootCommanderId,
  resolveSwarmRootTarget,
  resolveTeamSlashCommand,
  setAllPresetMembersAuto,
  shouldApplyModelPickerSelection,
  shouldUseModelPicker,
  toggleMemberEnabled,
  updateMemberSlotModel,
  updatePreset,
  updateWorkspaceOverride,
  upsertMember,
} from "../team-state.ts";

describe("composer metadata encoding and patches", () => {
  const presets = DEFAULT_TEAM_SETTINGS.presets;

  it("encodes undefined or empty metadata as auto", () => {
    assert.equal(encodeComposerTeamValue(undefined, presets), COMPOSER_AUTO_VALUE);
    assert.equal(encodeComposerTeamValue({}, presets), COMPOSER_AUTO_VALUE);
  });

  it("encodes explicit false as off even if presetId is present", () => {
    assert.equal(
      encodeComposerTeamValue(
        {
          [METADATA_KEYS.teamEnabled]: false,
          [METADATA_KEYS.presetId]: "default-fullstack",
        },
        presets,
      ),
      COMPOSER_OFF_VALUE,
    );
  });

  it("encodes explicit true and known presetId as preset:ID", () => {
    assert.equal(
      encodeComposerTeamValue(
        {
          [METADATA_KEYS.teamEnabled]: true,
          [METADATA_KEYS.presetId]: "default-fullstack",
        },
        presets,
      ),
      "preset:default-fullstack",
    );
  });

  it("falls back to fallbackPresetId before presets[0] when enabled is true and presetId is omitted or unknown", () => {
    const { presets: multiPresets, created } = createNewPreset(
      presets,
      "Mobile Squad",
    );
    assert.equal(
      encodeComposerTeamValue(
        {
          [METADATA_KEYS.teamEnabled]: true,
        },
        multiPresets,
        created.id,
      ),
      `preset:${created.id}`,
    );
    assert.equal(
      encodeComposerTeamValue(
        {
          [METADATA_KEYS.teamEnabled]: true,
          [METADATA_KEYS.presetId]: "non-existent",
        },
        multiPresets,
        created.id,
      ),
      `preset:${created.id}`,
    );
    assert.equal(
      encodeComposerTeamValue(
        {
          [METADATA_KEYS.teamEnabled]: true,
          [METADATA_KEYS.presetId]: "non-existent",
        },
        presets,
      ),
      "preset:default-fullstack",
    );
  });

  it("builds exact setMetadata patches for off, auto, and preset values", () => {
    assert.deepEqual(buildComposerMetadataPatch(COMPOSER_OFF_VALUE), {
      [METADATA_KEYS.teamEnabled]: false,
      [METADATA_KEYS.presetId]: null,
    });
    assert.deepEqual(buildComposerMetadataPatch(COMPOSER_AUTO_VALUE), {
      [METADATA_KEYS.teamEnabled]: null,
      [METADATA_KEYS.presetId]: null,
    });
    assert.deepEqual(buildComposerMetadataPatch("preset:default-fullstack"), {
      [METADATA_KEYS.teamEnabled]: true,
      [METADATA_KEYS.presetId]: "default-fullstack",
    });
    assert.equal(decodeComposerPresetId("preset:default-fullstack"), "default-fullstack");
    assert.equal(decodeComposerPresetId(COMPOSER_AUTO_VALUE), null);
  });
});

describe("parseTeamSlashArgs", () => {
  it("parses panel, settings, on, off, auto, and preset commands", () => {
    assert.deepEqual(parseTeamSlashArgs(""), { kind: "panel" });
    assert.deepEqual(parseTeamSlashArgs("   "), { kind: "panel" });
    assert.deepEqual(parseTeamSlashArgs("status"), { kind: "panel" });
    assert.deepEqual(parseTeamSlashArgs("PANEL"), { kind: "panel" });
    assert.deepEqual(parseTeamSlashArgs("settings"), { kind: "settings" });
    assert.deepEqual(parseTeamSlashArgs("config"), { kind: "settings" });
    assert.deepEqual(parseTeamSlashArgs("on"), { kind: "on" });
    assert.deepEqual(parseTeamSlashArgs("OFF"), { kind: "off" });
    assert.deepEqual(parseTeamSlashArgs("auto"), { kind: "auto" });
    assert.deepEqual(parseTeamSlashArgs("default"), { kind: "auto" });
    assert.deepEqual(parseTeamSlashArgs("reset-overrides"), {
      kind: "reset-overrides",
    });
    assert.deepEqual(parseTeamSlashArgs("RESET"), {
      kind: "reset-overrides",
    });
    assert.deepEqual(parseTeamSlashArgs("prune"), { kind: "prune" });
    assert.deepEqual(parseTeamSlashArgs("PRUNE"), { kind: "prune" });
    assert.deepEqual(parseTeamSlashArgs("clean"), { kind: "prune" });
    assert.deepEqual(parseTeamSlashArgs("preset default-fullstack"), {
      kind: "preset",
      presetId: "default-fullstack",
    });
    assert.deepEqual(parseTeamSlashArgs("  preset   Custom_Team  "), {
      kind: "preset",
      presetId: "Custom_Team",
    });
  });

  it("reports invalid arguments cleanly", () => {
    assert.deepEqual(parseTeamSlashArgs("preset"), { kind: "invalid", raw: "preset" });
    assert.deepEqual(parseTeamSlashArgs("preset a b"), { kind: "invalid", raw: "preset a b" });
    assert.deepEqual(parseTeamSlashArgs("unknown"), { kind: "invalid", raw: "unknown" });
  });
});

describe("excluded directory helpers", () => {
  const homeDir = "/Users/alex";

  it("normalizes and deduplicates tilde and expanded paths", () => {
    const dirs = normalizeExcludedDirectories(
      [" ~/Downloads/ ", "/Users/alex/Downloads", "", "/tmp//scratch/"],
      homeDir,
    );
    assert.deepEqual(dirs, ["~/Downloads/", "/tmp//scratch/"]);
    assert.equal(hasExcludedDirectory(dirs, "/Users/alex/Downloads", homeDir), true);
    assert.equal(hasExcludedDirectory(dirs, "~/Desktop", homeDir), false);
  });

  it("adds and removes excluded directories symmetrically", () => {
    const added = addExcludedDirectory([], "~/Downloads", homeDir);
    assert.deepEqual(added, ["~/Downloads"]);
    const duplicateAdded = addExcludedDirectory(added, "/Users/alex/Downloads/", homeDir);
    assert.deepEqual(duplicateAdded, ["~/Downloads"]);
    const removed = removeExcludedDirectory(added, "/Users/alex/Downloads", homeDir);
    assert.deepEqual(removed, []);
  });
});

describe("preset and member draft mutations", () => {
  it("creates, duplicates, updates, and safely deletes presets", () => {
    const createdRes = createNewPreset(DEFAULT_TEAM_SETTINGS.presets, "Backend Squad", "API focus");
    assert.equal(createdRes.presets.length, 3);
    assert.equal(createdRes.created.id, "backend-squad");

    const dupRes = duplicatePreset(createdRes.presets, "default-fullstack", "Copy");
    assert.ok(dupRes !== null);
    assert.equal(dupRes.presets.length, 4);
    assert.equal(dupRes.created.members.length, DEFAULT_TEAM_SETTINGS.presets[0].members.length);

    const updated = updatePreset(dupRes.presets, createdRes.created.id, {
      commanderNoDirectEdit: false,
      name: "Renamed Squad",
    });
    assert.equal(updated.find((p) => p.id === createdRes.created.id)?.name, "Renamed Squad");
    assert.equal(updated.find((p) => p.id === createdRes.created.id)?.commanderNoDirectEdit, false);

    // Deleting the default preset shifts defaultPresetId to the first remaining preset
    // ("default-3d-modeling") and cleans up orphan workspaceOverrides referencing the deleted preset
    const afterDeleteDefault = deletePreset(
      {
        ...DEFAULT_TEAM_SETTINGS,
        presets: createdRes.presets,
        defaultPresetId: "default-fullstack",
        workspaceOverrides: {
          "ws-only-preset": { presetId: "default-fullstack" },
          "ws-enabled-and-preset": { enabled: true, presetId: "default-fullstack" },
          "ws-other-preset": { enabled: true, presetId: createdRes.created.id },
        },
      },
      "default-fullstack",
    );
    assert.equal(afterDeleteDefault.presets.length, 2);
    assert.equal(afterDeleteDefault.defaultPresetId, "default-3d-modeling");
    assert.deepEqual(afterDeleteDefault.workspaceOverrides, {
      "ws-enabled-and-preset": { enabled: true },
      "ws-other-preset": { enabled: true, presetId: createdRes.created.id },
    });

    // Deleting down to one preset shifts defaultPresetId to the sole remaining preset
    const afterDeleteSecond = deletePreset(afterDeleteDefault, "default-3d-modeling");
    assert.equal(afterDeleteSecond.presets.length, 1);
    assert.equal(afterDeleteSecond.defaultPresetId, createdRes.created.id);

    // Cannot delete the last remaining preset
    const afterRefusedDelete = deletePreset(afterDeleteSecond, createdRes.created.id);
    assert.equal(afterRefusedDelete.presets.length, 1);
    assert.equal(afterRefusedDelete.defaultPresetId, createdRes.created.id);
  });

  it("replays dirty preset text field patches onto newer remote settings without clobbering non-dirty fields", () => {
    const remoteUpdated = {
      ...DEFAULT_TEAM_SETTINGS,
      enabled: false,
      workspaceOverrides: { "ws-mobile": { enabled: false } },
    };
    const replayed = applyPresetTextFieldPatches(remoteUpdated, [
      {
        presetId: "default-fullstack",
        field: "description",
        value: "Updated description while phone toggled master switch",
      },
      {
        presetId: "default-fullstack",
        field: "commanderExtraInstructions",
        value: "Always run unit tests",
      },
    ]);
    assert.equal(replayed.enabled, false);
    assert.deepEqual(replayed.workspaceOverrides, { "ws-mobile": { enabled: false } });
    assert.equal(
      replayed.presets[0].description,
      "Updated description while phone toggled master switch",
    );
    assert.equal(replayed.presets[0].commanderExtraInstructions, "Always run unit tests");
  });

  it("upserts, toggles, deletes, validates, and formats members", () => {
    const preset = DEFAULT_TEAM_SETTINGS.presets[0];
    const customMember = TeamMemberSchema.parse({
      id: "docs-writer",
      roleId: "docs",
      name: "Docs Writer",
      enabled: true,
      provider: "codex",
      model: "auto/gpt-6.2-sol",
      thinkingOptionId: "xhigh",
      modeId: "full-access",
      features: { service_tier: "default", plan_mode: false },
    });

    const withNew = upsertMember(preset, customMember);
    assert.equal(withNew.members.length, preset.members.length + 1);

    const withUpdated = upsertMember(withNew, { ...customMember, name: "Technical Writer" });
    assert.equal(withUpdated.members.length, preset.members.length + 1);
    assert.equal(withUpdated.members.find((m) => m.id === "docs-writer")?.name, "Technical Writer");

    const toggled = toggleMemberEnabled(withUpdated, "docs-writer", false);
    assert.equal(toggled.members.find((m) => m.id === "docs-writer")?.enabled, false);

    const deleted = deleteMember(toggled, "docs-writer");
    assert.equal(deleted.members.length, preset.members.length);

    assert.equal(isValidRoleId("backend"), true);
    assert.equal(isValidRoleId("qa_2-lead"), true);
    assert.equal(isValidRoleId("-bad"), false);
    assert.equal(isValidRoleId("bad space"), false);

    assert.equal(
      formatMemberSummary(customMember),
      "codex/auto/gpt-6.2-sol · xhigh · full-access · plan_mode=false · service_tier=default",
    );

    const backendMember = preset.members.find((m) => m.roleId === "backend");
    assert.ok(backendMember);
    assert.equal(backendMember.provider, AUTO_PROVIDER);
    assert.equal(formatMemberSummary(backendMember), AUTO_PROVIDER);
  });

  it("sets and clears workspace overrides cleanly", () => {
    const withOverride = updateWorkspaceOverride(DEFAULT_TEAM_SETTINGS, "ws-1", {
      enabled: false,
    });
    assert.deepEqual(withOverride.workspaceOverrides["ws-1"], { enabled: false });

    const cleared = updateWorkspaceOverride(withOverride, "ws-1", null);
    assert.equal(cleared.workspaceOverrides["ws-1"], undefined);
  });
});

describe("dynamic provider label localization", () => {
  it("localizes thinking levels in zh locales and preserves original labels in en", () => {
    assert.equal(localizeThinkingLabel("low", "Low", "zh-CN"), "轻度");
    assert.equal(localizeThinkingLabel("medium", "Medium", "zh-CN"), "中");
    assert.equal(localizeThinkingLabel("high", "High", "zh-CN"), "高");
    assert.equal(localizeThinkingLabel("xhigh", "Extra High", "zh-CN"), "极高");
    assert.equal(localizeThinkingLabel("max", "Max", "zh-CN"), "最大");
    assert.equal(localizeThinkingLabel("ultra", "Ultra", "zh-CN"), "Ultra");
    assert.equal(localizeThinkingLabel("persistent", "persistent", "zh-CN"), "持久");
    assert.equal(localizeThinkingLabel("persistent", "Persistent", "zh-CN"), "持久");
    assert.equal(localizeThinkingLabel("persistent", "persistent", "en"), "persistent");
    assert.equal(localizeThinkingLabel("minimal", "Minimal", "zh-CN"), "最低");
    assert.equal(localizeThinkingLabel("none", "None", "zh-CN"), "无");
    assert.equal(localizeThinkingLabel("xhigh", "Extra High", "en"), "Extra High");
  });

  it("localizes session modes in zh locales and preserves original labels in en", () => {
    assert.equal(localizeModeLabel("default", "Default", "zh-CN"), "默认");
    assert.equal(localizeModeLabel("auto", "Default Permissions", "zh-CN"), "默认权限");
    assert.equal(localizeModeLabel("accept-edits", "Accept edits", "zh-CN"), "自动接受编辑");
    assert.equal(localizeModeLabel("auto", "Auto", "zh-CN"), "自动");
    assert.equal(localizeModeLabel("auto-review", "Auto-review", "zh-CN"), "自动审查");
    assert.equal(localizeModeLabel("plan", "Plan", "zh-CN"), "计划");
    assert.equal(localizeModeLabel("full-access", "Full Access", "zh-CN"), "完全访问");
    assert.equal(localizeModeLabel("bypass", "Bypass Permissions", "zh-CN"), "跳过权限确认");
    assert.equal(localizeModeLabel("read-only", "Read-only", "zh-CN"), "只读");
    assert.equal(localizeModeLabel("full-access", "Full Access", "en"), "Full Access");
  });

  it("localizes dynamic provider controls and formatted member summaries in zh locales", () => {
    const speedControl = localizeProviderControl(
      {
        type: "select",
        key: "service_tier",
        label: "Speed",
        description: "Choose processing speed. Faster tiers consume more usage.",
        choices: [
          { value: "default", label: "Normal" },
          { value: "flex", label: "Flex" },
          { value: "priority", label: "Fast" },
          { value: "ultrafast", label: "Ultrafast" },
          { value: "standard", label: "Standard" },
        ],
      },
      "zh-CN",
    );
    assert.equal(speedControl.label, "速度");
    assert.equal(speedControl.description, "选择处理速度。更快的层级会增加用量。");
    assert.equal(speedControl.type, "select");
    if (speedControl.type === "select") {
      assert.deepEqual(
        speedControl.choices.map((c) => c.label),
        ["普通", "弹性", "快速", "超级快速", "标准"],
      );
    }

    const planControl = localizeProviderControl(
      {
        type: "toggle",
        key: "plan_mode",
        label: "Plan mode",
        description: "Switch Codex into planning-only collaboration mode",
      },
      "zh-CN",
    );
    assert.equal(planControl.label, "计划模式");
    assert.equal(planControl.description, "将 Codex 切换为仅规划协作模式");

    const fastControl = localizeProviderControl(
      { type: "toggle", key: "fast_mode", label: "Fast mode" },
      "zh-CN",
    );
    assert.equal(fastControl.label, "快速模式");

    const autoAcceptControl = localizeProviderControl(
      { type: "toggle", key: "auto_accept", label: "Auto accept" },
      "zh-CN",
    );
    assert.equal(autoAcceptControl.label, "自动接受");

    const untouchedEn = localizeProviderControl(
      { type: "toggle", key: "plan_mode", label: "Plan mode" },
      "en",
    );
    assert.equal(untouchedEn.label, "Plan mode");

    const explicitCodexMember = TeamMemberSchema.parse({
      id: "backend",
      roleId: "backend",
      name: "后端开发",
      provider: "codex",
      model: "auto/gpt-6.2-sol",
      thinkingOptionId: "xhigh",
      modeId: "full-access",
      features: { service_tier: "default" },
    });
    assert.equal(
      formatMemberSummary(explicitCodexMember, "zh-CN"),
      "codex/auto/gpt-6.2-sol · 极高 · 完全访问 · 速度=普通",
    );
  });
});

describe("brand SVG icon and host auto-match helpers", () => {
  const sampleCatalog: ProviderCatalogEntry[] = [
    {
      provider: "codex",
      label: "Codex",
      enabled: true,
      status: "ready",
      defaultModeId: "auto",
      modes: [
        { id: "auto", label: "Default Permissions" },
        { id: "full-access", label: "Full Access" },
      ],
      models: [
        {
          id: "auto/gpt-6.2-sol",
          label: "GPT-6.2 Sol",
          isDefault: true,
          thinkingOptions: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
        },
      ],
      controls: [
        {
          type: "select",
          key: "service_tier",
          label: "Speed",
          defaultValue: "default",
          choices: [
            { value: "default", label: "Normal" },
            { value: "priority", label: "Fast" },
          ],
        },
      ],
    },
    {
      provider: "antigravity",
      label: "Antigravity",
      enabled: true,
      status: "ready",
      defaultModeId: "full-access",
      modes: [
        { id: "plan", label: "Plan" },
        { id: "full-access", label: "Full access" },
      ],
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          isDefault: true,
          thinkingOptions: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
        },
      ],
      controls: [],
    },
  ];

  it("validates TEAM_MANAGER_ICON SVG markup with Paseo SDK validator", () => {
    assert.equal(findSvgIconProblem(TEAM_MANAGER_ICON.svg), null);
  });

  it("locks auto/fallback members to host defaults, applies single fallback, and resets all to auto", () => {
    const defaultPreset = DEFAULT_TEAM_SETTINGS.presets[0];
    assert.equal(defaultPreset.members.length, 7);
    const { preset: locked, lockedCount } = lockPresetMembersToHost(
      defaultPreset,
      sampleCatalog,
    );
    assert.equal(lockedCount, 7);
    const lockedBackend = locked.members.find((m) => m.roleId === "backend");
    const lockedFrontend = locked.members.find((m) => m.roleId === "frontend");
    const lockedAdvisor = locked.members.find((m) => m.roleId === "advisor");
    const lockedDevops = locked.members.find((m) => m.roleId === "devops");
    assert.equal(lockedBackend?.provider, "codex");
    assert.equal(lockedBackend?.model, "auto/gpt-6.2-sol");
    assert.equal(lockedBackend?.thinkingOptionId, "xhigh");
    assert.equal(lockedBackend?.modeId, "");
    assert.deepEqual(lockedBackend?.features, { service_tier: "default" });
    assert.equal(lockedFrontend?.provider, "antigravity");
    assert.equal(lockedFrontend?.model, "gemini-4-neon");
    assert.equal(lockedFrontend?.modeId, "");
    assert.equal(lockedAdvisor?.enabled, true);
    assert.equal(lockedAdvisor?.provider, "codex");
    assert.equal(lockedAdvisor?.model, "auto/gpt-6.2-sol");
    assert.equal(lockedAdvisor?.thinkingOptionId, "xhigh");
    assert.equal(lockedAdvisor?.modeId, "");
    assert.deepEqual(lockedAdvisor?.features, { service_tier: "default" });
    assert.equal(lockedDevops?.enabled, true);
    assert.equal(lockedDevops?.maxConcurrency, 1);
    assert.equal(lockedDevops?.provider, "codex");
    assert.equal(lockedDevops?.model, "auto/gpt-6.2-sol");
    assert.equal(lockedDevops?.thinkingOptionId, "medium");
    assert.equal(lockedDevops?.modeId, "");
    assert.deepEqual(lockedDevops?.features, { service_tier: "default" });

    // Explicit same-provider modeId is preserved when locking host defaults
    const withExplicitMode = upsertMember(locked, {
      ...lockedBackend!,
      modeId: "full-access",
    });
    const relocked = lockPresetMembersToHost(withExplicitMode, sampleCatalog);
    assert.equal(
      relocked.preset.members.find((m) => m.roleId === "backend")?.modeId,
      "full-access",
    );

    // Cross-provider fallback must clear modeId rather than carrying over or elevating permissions
    const withUnavailable = upsertMember(locked, {
      ...lockedBackend!,
      provider: "missing-provider",
      model: "missing-model",
      modeId: "full-access",
    });
    const { resolved } = resolvePresetMembers(withUnavailable, sampleCatalog);
    const fallbackItem = resolved.find((r) => r.configured.roleId === "backend");
    assert.equal(fallbackItem?.status, "fallback-host");
    const applied = applyResolvedFallbackToMember(withUnavailable, fallbackItem!);
    const appliedBackend = applied.members.find((m) => m.roleId === "backend");
    assert.equal(appliedBackend?.provider, "codex");
    assert.equal(appliedBackend?.modeId, "");

    const allAuto = setAllPresetMembersAuto(locked);
    for (const member of allAuto.members) {
      assert.equal(member.provider, AUTO_PROVIDER);
      assert.equal(member.model, "");
      assert.equal(member.thinkingOptionId, "");
      assert.equal(member.modeId, "");
      assert.deepEqual(member.features, {});
    }
    const autoDevops = allAuto.members.find((m) => m.roleId === "devops");
    assert.equal(autoDevops?.enabled, true);
    assert.equal(autoDevops?.maxConcurrency, 1);
  });

  it("formats and removes session-scoped member overrides cleanly", () => {
    const overrides = {
      backend: {
        provider: "codex",
        model: "auto/gpt-6.2-sol",
        thinkingOptionId: "xhigh",
        features: { service_tier: "default" },
        baseFingerprint: "fp-backend-v1",
      },
      frontend: {
        provider: AUTO_PROVIDER,
        model: "",
        baseFingerprint: "fp-frontend-v1",
      },
    };

    assert.equal(
      formatSessionOverrideTarget(overrides.backend, "zh-CN"),
      "codex/auto/gpt-6.2-sol · 极高 · 速度=普通",
    );
    assert.equal(
      formatSessionOverrideTarget(overrides.frontend, "zh-CN"),
      "自动匹配",
    );
    assert.equal(
      formatSessionOverrideTarget(overrides.frontend, "en"),
      AUTO_PROVIDER,
    );

    const afterOne = removeSessionMemberOverride(overrides, "BACKEND");
    assert.ok(afterOne !== null);
    assert.deepEqual(Object.keys(afterOne), ["frontend"]);
    assert.equal(afterOne.frontend.baseFingerprint, "fp-frontend-v1");

    const afterAll = removeSessionMemberOverride(afterOne, "frontend");
    assert.equal(afterAll, null);
  });
});

describe("semantic model spec pills and model pool helpers", () => {
  it("builds split provider/model semantic pills with brand keys, thinkingTier, and modeTone", () => {
    const zhPills = buildModelSpecPills(
      {
        provider: "codex",
        model: "auto/gpt-6.2-sol",
        thinkingOptionId: "xhigh",
        modeId: "full-access",
        features: { service_tier: "default", plan_mode: false },
      },
      "zh-CN",
    );
    assert.deepEqual(zhPills, [
      {
        key: "provider:codex",
        kind: "provider",
        label: "codex",
        providerKey: "codex",
      },
      {
        key: "model:auto/gpt-6.2-sol",
        kind: "model",
        label: "auto/gpt-6.2-sol",
        providerKey: "codex",
      },
      {
        key: "thinking:xhigh",
        kind: "thinking",
        label: "极高",
        thinkingTier: "max",
      },
      {
        key: "mode:full-access",
        kind: "mode",
        label: "完全访问",
        modeTone: "elevated",
        elevated: true,
      },
      { key: "feature:plan_mode", kind: "feature", label: "计划模式=关" },
      { key: "feature:service_tier", kind: "feature", label: "速度=普通" },
    ]);

    // Auto or empty model omits the model pill cleanly
    const autoPills = buildModelSpecPills(
      {
        provider: "auto",
        model: "",
        thinkingOptionId: "",
        modeId: "",
      },
      "en",
    );
    assert.deepEqual(autoPills, [
      {
        key: "provider:auto",
        kind: "provider",
        label: "auto",
        providerKey: "auto",
      },
    ]);

    // Thinking tiers
    const thinkingCases: ReadonlyArray<[string, "max" | "high" | "standard"]> = [
      ["xhigh", "max"],
      ["max", "max"],
      ["ultra", "max"],
      ["persistent", "max"],
      ["high", "high"],
      ["medium", "standard"],
      ["low", "standard"],
      ["minimal", "standard"],
    ];
    for (const [thinkingId, expectedTier] of thinkingCases) {
      const pills = buildModelSpecPills(
        {
          provider: "antigravity",
          model: "gemini-4-neon",
          thinkingOptionId: thinkingId,
          modeId: "",
        },
        "en",
      );
      const thinkingPill = pills.find((p) => p.kind === "thinking");
      assert.equal(
        thinkingPill?.thinkingTier,
        expectedTier,
        `Expected ${thinkingId} -> ${expectedTier}`,
      );
    }

    // Persistent thinking pill gets max-tier styling and localized Chinese label
    const persistentZhPills = buildModelSpecPills(
      {
        provider: "codex",
        model: "gpt-6.3-astra",
        thinkingOptionId: "persistent",
        modeId: "",
        features: { service_tier: "default" },
      },
      "zh-CN",
    );
    assert.deepEqual(
      persistentZhPills.find((p) => p.kind === "thinking"),
      {
        key: "thinking:persistent",
        kind: "thinking",
        label: "持久",
        thinkingTier: "max",
      },
    );
    const persistentEnPills = buildModelSpecPills(
      {
        provider: "codex",
        model: "gpt-6.3-astra",
        thinkingOptionId: "persistent",
        modeId: "",
      },
      "en",
    );
    assert.deepEqual(
      persistentEnPills.find((p) => p.kind === "thinking"),
      {
        key: "thinking:persistent",
        kind: "thinking",
        label: "persistent",
        thinkingTier: "max",
      },
    );

    // Mode tones & elevated flag compatibility
    const modeCases: ReadonlyArray<
      [string, "elevated" | "auto" | "safe" | "neutral", boolean]
    > = [
      ["full-access", "elevated", true],
      ["bypassPermissions", "elevated", true],
      ["bypass", "elevated", true],
      ["yolo", "elevated", true],
      ["auto", "auto", false],
      ["accept-edits", "auto", false],
      ["default", "auto", false],
      ["plan", "safe", false],
      ["read-only", "safe", false],
      ["readonly", "safe", false],
      ["custom-sandbox", "neutral", false],
    ];
    for (const [modeId, expectedTone, expectedElevated] of modeCases) {
      const pills = buildModelSpecPills(
        {
          provider: "claude",
          model: "claude-opus-5-5",
          thinkingOptionId: "",
          modeId,
        },
        "en",
      );
      const modePill = pills.find((p) => p.kind === "mode");
      assert.equal(modePill?.modeTone, expectedTone, `Expected ${modeId} tone`);
      assert.equal(
        modePill?.elevated,
        expectedElevated,
        `Expected ${modeId} elevated=${expectedElevated}`,
      );
      assert.equal(pills.some((p) => p.kind === "thinking"), false);
    }
  });

  it("resolves catalog model friendly labels and wires them into buildModelSpecPills while keeping raw model keys stable", () => {
    const rawModelId =
      "nexus-plan/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
    const friendlyLabel =
      "DeepSeek V4.1 Flash 1214 Ultra-fast · Fireworks Nexus";
    const providers: ProviderCatalogEntry[] = [
      {
        provider: "Codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        defaultModeId: "auto",
        modes: [],
        models: [
          {
            id: rawModelId,
            label: "   ",
            thinkingOptions: [],
          },
          {
            id: rawModelId,
            label: `  ${friendlyLabel}  `,
            thinkingOptions: [],
          },
          {
            id: "codex/blank-label",
            label: "   ",
            thinkingOptions: [],
          },
          {
            id: "codex/empty-label",
            label: "",
            thinkingOptions: [],
          },
        ],
        controls: [],
      },
    ];

    // Exact match resolves friendly label and supports case-insensitive + trimmed provider matching
    assert.equal(
      resolveCatalogModelLabel("codex", rawModelId, providers),
      friendlyLabel,
    );
    assert.equal(
      resolveCatalogModelLabel("  CODEX  ", `  ${rawModelId}  `, providers),
      friendlyLabel,
    );

    // Fallback to trimmed raw model ID when providers omitted, unknown model/provider, or empty/whitespace catalog label
    assert.equal(resolveCatalogModelLabel("codex", rawModelId), rawModelId);
    assert.equal(
      resolveCatalogModelLabel("codex", "unknown/model", providers),
      "unknown/model",
    );
    assert.equal(
      resolveCatalogModelLabel("claude", rawModelId, providers),
      rawModelId,
    );
    assert.equal(
      resolveCatalogModelLabel("codex", "codex/blank-label", providers),
      "codex/blank-label",
    );
    assert.equal(
      resolveCatalogModelLabel("codex", "codex/empty-label", providers),
      "codex/empty-label",
    );
    assert.equal(resolveCatalogModelLabel("codex", "   ", providers), "");

    // buildModelSpecPills renders friendly label on model pill while preserving stable raw model key
    const pillsWithCatalog = buildModelSpecPills(
      {
        provider: "codex",
        model: rawModelId,
        thinkingOptionId: "xhigh",
        modeId: "",
      },
      "zh-CN",
      providers,
    );
    assert.deepEqual(
      pillsWithCatalog.find((pill) => pill.kind === "model"),
      {
        key: `model:${rawModelId}`,
        kind: "model",
        label: friendlyLabel,
        providerKey: "codex",
      },
    );

    // Case-insensitive provider match inside buildModelSpecPills
    const upperProviderPills = buildModelSpecPills(
      {
        provider: "CODEX",
        model: rawModelId,
        thinkingOptionId: "",
        modeId: "",
      },
      "en",
      providers,
    );
    assert.deepEqual(
      upperProviderPills.find((pill) => pill.kind === "model"),
      {
        key: `model:${rawModelId}`,
        kind: "model",
        label: friendlyLabel,
        providerKey: "codex",
      },
    );

    // Omitting providers or hitting unknown/blank-label entries falls back to raw model ID
    const pillsWithoutCatalog = buildModelSpecPills(
      {
        provider: "codex",
        model: rawModelId,
        thinkingOptionId: "",
        modeId: "",
      },
      "zh-CN",
    );
    assert.deepEqual(
      pillsWithoutCatalog.find((pill) => pill.kind === "model"),
      {
        key: `model:${rawModelId}`,
        kind: "model",
        label: rawModelId,
        providerKey: "codex",
      },
    );

    const pillsWithBlankLabel = buildModelSpecPills(
      {
        provider: "codex",
        model: "codex/blank-label",
        thinkingOptionId: "",
        modeId: "",
      },
      "zh-CN",
      providers,
    );
    assert.deepEqual(
      pillsWithBlankLabel.find((pill) => pill.kind === "model"),
      {
        key: "model:codex/blank-label",
        kind: "model",
        label: "codex/blank-label",
        providerKey: "codex",
      },
    );

    const pillsWithUnknownModel = buildModelSpecPills(
      {
        provider: "codex",
        model: "codex/unknown-model",
        thinkingOptionId: "",
        modeId: "",
      },
      "zh-CN",
      providers,
    );
    assert.deepEqual(
      pillsWithUnknownModel.find((pill) => pill.kind === "model"),
      {
        key: "model:codex/unknown-model",
        kind: "model",
        label: "codex/unknown-model",
        providerKey: "codex",
      },
    );
  });

  it("resolves provider brand keys and detects dark surface colors accurately", () => {
    assert.equal(resolveProviderBrandKey("codex"), "codex");
    assert.equal(resolveProviderBrandKey("OpenAI"), "codex");
    assert.equal(resolveProviderBrandKey("antigravity"), "antigravity");
    assert.equal(resolveProviderBrandKey("Gemini"), "antigravity");
    assert.equal(resolveProviderBrandKey("google"), "antigravity");
    assert.equal(resolveProviderBrandKey("claude"), "claude");
    assert.equal(resolveProviderBrandKey("Anthropic"), "claude");
    assert.equal(resolveProviderBrandKey("cc"), "claude");
    assert.equal(resolveProviderBrandKey("CC"), "claude");
    assert.equal(resolveProviderBrandKey("deepseek"), "deepseek");
    assert.equal(resolveProviderBrandKey("account"), "account");

    assert.equal(isDarkSurfaceColor("#000"), true);
    assert.equal(isDarkSurfaceColor("#111827"), true);
    assert.equal(isDarkSurfaceColor("#1e1e2eff"), true);
    assert.equal(isDarkSurfaceColor("rgb(18, 22, 28)"), true);
    assert.equal(isDarkSurfaceColor("rgba(15, 23, 42, 0.9)"), true);
    assert.equal(isDarkSurfaceColor("rgb(18 22 28)"), true);
    assert.equal(isDarkSurfaceColor("rgba(15 23 42 / 0.9)"), true);
    assert.equal(isDarkSurfaceColor("hsl(220, 30%, 14%)"), true);
    assert.equal(isDarkSurfaceColor("hsla(220, 30%, 14%, 0.85)"), true);
    assert.equal(isDarkSurfaceColor("hsl(220deg 30% 14% / 90%)"), true);

    assert.equal(isDarkSurfaceColor("#fff"), false);
    assert.equal(isDarkSurfaceColor("#FFFFFF"), false);
    assert.equal(isDarkSurfaceColor("#F8FAFCFF"), false);
    assert.equal(isDarkSurfaceColor("rgb(248, 250, 252)"), false);
    assert.equal(isDarkSurfaceColor("rgba(255, 255, 255, 1)"), false);
    assert.equal(isDarkSurfaceColor("rgb(248 250 252 / 1)"), false);
    assert.equal(isDarkSurfaceColor("hsl(210, 40%, 96%)"), false);
    assert.equal(isDarkSurfaceColor("hsl(0.5turn 20% 92% / 1)"), false);

    // Optional foreground color comparison refines mid-tone third-party themes
    assert.equal(isDarkSurfaceColor("#888888", "#F8FAFC"), true);
    assert.equal(isDarkSurfaceColor("#888888", "#111827"), false);
    assert.equal(isDarkSurfaceColor("hsl(30 10% 52%)", "hsl(30 10% 95%)"), true);
    assert.equal(isDarkSurfaceColor("hsl(30 10% 52%)", "hsl(30 10% 12%)"), false);

    assert.equal(isDarkSurfaceColor(""), false);
    assert.equal(isDarkSurfaceColor("transparent"), false);
    assert.equal(isDarkSurfaceColor("#zzzzzz"), false);
    assert.equal(isDarkSurfaceColor("rgb(999, 0, 0)"), false);
    assert.equal(isDarkSurfaceColor("hsl(220, 120%, 50%)"), false);
  });

  it("promotes, removes, and deduplicates model pool slots safely", () => {
    const slots: MemberModelSpec[] = [
      {
        provider: "antigravity",
        model: "gemini-4-carbon",
        thinkingOptionId: "high",
        modeId: "",
        features: {},
      },
      {
        provider: "codex",
        model: "auto/gpt-6.2-sol",
        thinkingOptionId: "xhigh",
        modeId: "",
        features: { service_tier: "default" },
      },
      {
        provider: "claude",
        model: "claude-sonnet",
        thinkingOptionId: "medium",
        modeId: "plan",
        features: {},
      },
    ];

    const promoted = promotePoolSlotToPrimary(slots, 2);
    assert.deepEqual(
      promoted.map((s) => `${s.provider}/${s.model}`),
      [
        "claude/claude-sonnet",
        "antigravity/gemini-4-carbon",
        "codex/auto/gpt-6.2-sol",
      ],
    );

    const removedPrimary = removePoolSlot(slots, 0);
    assert.deepEqual(
      removedPrimary.map((s) => `${s.provider}/${s.model}`),
      ["codex/auto/gpt-6.2-sol", "claude/claude-sonnet"],
    );

    const single = removePoolSlot([slots[0]], 0);
    assert.equal(single.length, 1);

    assert.equal(hasDuplicatePoolModel(slots), false);
    assert.equal(
      hasDuplicatePoolModel([
        slots[0],
        { provider: "ANTIGRAVITY", model: "gemini-4-carbon" },
      ]),
      true,
    );
    assert.equal(
      hasDuplicatePoolModel([
        slots[0],
        { provider: "codex", model: "" },
        { provider: "codex", model: "" },
      ]),
      false,
    );
  });

  it("suggests next candidate model preferring unused ready provider, avoiding high-cost models, and keeping modeId empty", () => {
    const catalog: ProviderCatalogEntry[] = [
      {
        provider: "codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        defaultModeId: "full-access",
        modes: [{ id: "full-access", label: "Full Access" }],
        models: [
          {
            id: "auto/gpt-6.2-astra",
            label: "Astra",
            isDefault: true,
            thinkingOptions: [{ id: "xhigh", label: "Extra High" }],
          },
          {
            id: "auto/gpt-6.2-sol",
            label: "Sol",
            thinkingOptions: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          {
            id: "auto/gpt-6.1-terra",
            label: "Terra",
            defaultThinkingOptionId: "high",
            thinkingOptions: [{ id: "high", label: "High" }],
          },
        ],
        controls: [
          {
            type: "select",
            key: "service_tier",
            label: "Speed",
            defaultValue: "default",
            choices: [{ value: "default", label: "Normal" }],
          },
        ],
      },
      {
        provider: "antigravity",
        label: "Antigravity",
        enabled: true,
        status: "ready",
        defaultModeId: "full-access",
        modes: [{ id: "full-access", label: "Full Access" }],
        models: [
          {
            id: "gemini-4-carbon",
            label: "Carbon",
            isDefault: true,
            defaultThinkingOptionId: "high",
            thinkingOptions: [{ id: "high", label: "High" }],
          },
        ],
        controls: [],
      },
      {
        provider: "claude",
        label: "Claude",
        enabled: true,
        status: "unavailable",
        defaultModeId: null,
        modes: [],
        models: [{ id: "claude-sonnet", label: "Sonnet", thinkingOptions: [] }],
        controls: [],
      },
    ];

    // Prefers unused ready provider (antigravity) over already-used codex
    const firstCandidate = findNextCandidateSpec(catalog, [
      { provider: "codex", model: "auto/gpt-6.2-sol" },
    ]);
    assert.deepEqual(firstCandidate, {
      provider: "antigravity",
      model: "gemini-4-carbon",
      thinkingOptionId: "high",
      modeId: "",
      features: {},
    });

    // Once both ready providers are in pool, picks next affordable model on codex (skipping high-cost astra)
    const secondCandidate = findNextCandidateSpec(catalog, [
      { provider: "codex", model: "auto/gpt-6.2-sol" },
      { provider: "antigravity", model: "gemini-4-carbon" },
    ]);
    assert.deepEqual(secondCandidate, {
      provider: "codex",
      model: "auto/gpt-6.1-terra",
      thinkingOptionId: "high",
      modeId: "",
      features: { service_tier: "default" },
    });

    // When only high-cost models remain unused, returns null
    const exhausted = findNextCandidateSpec(catalog, [
      { provider: "codex", model: "auto/gpt-6.2-sol" },
      { provider: "codex", model: "auto/gpt-6.1-terra" },
      { provider: "antigravity", model: "gemini-4-carbon" },
    ]);
    assert.equal(exhausted, null);

    // Filters retired gemini-3.8-flash, gemini-4-hydrogen, gemini-hydrogen, and non-native Antigravity models
    assert.equal(isAntigravityNativeModel({ id: "claude-sonnet-4-5" }), false);
    assert.equal(isAntigravityNativeModel({ id: "gemini-3.8-flash" }), false);
    assert.equal(isAntigravityNativeModel({ id: "gemini-4-hydrogen" }), false);
    assert.equal(isAntigravityNativeModel({ id: "gemini-hydrogen" }), false);
    assert.equal(isAntigravityNativeModel({ id: "gemini-helium" }), true);
    assert.equal(isAntigravityNativeModel({ id: "gemini-4-neon" }), true);

    const antigravityFilteredCatalog: ProviderCatalogEntry[] = [
      {
        provider: "antigravity",
        label: "Antigravity",
        enabled: true,
        status: "ready",
        defaultModeId: "auto",
        modes: [],
        models: [
          { id: "claude-sonnet-4-5", label: "Claude Sonnet", isDefault: true, thinkingOptions: [] },
          { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", thinkingOptions: [] },
          { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", thinkingOptions: [] },
          { id: "gemini-hydrogen", label: "Gemini Hydrogen", thinkingOptions: [] },
          { id: "gemini-4-neon", label: "Gemini 4 Neon", thinkingOptions: [] },
        ],
        controls: [],
      },
    ];
    assert.equal(pickCatalogDefaultModel(antigravityFilteredCatalog[0])?.id, "gemini-4-neon");
    const nativeCandidate = findNextCandidateSpec(antigravityFilteredCatalog, []);
    assert.equal(nativeCandidate?.provider, "antigravity");
    assert.equal(nativeCandidate?.model, "gemini-4-neon");
    assert.equal(
      findNextCandidateSpec(antigravityFilteredCatalog, [
        { provider: "antigravity", model: "gemini-4-neon" },
      ]),
      null,
    );

    const antigravityWithHeliumCatalog: ProviderCatalogEntry[] = [
      {
        ...antigravityFilteredCatalog[0],
        models: [
          ...antigravityFilteredCatalog[0].models,
          {
            id: "gemini-helium",
            label: "Gemini Helium",
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
            ],
          },
        ],
      },
    ];
    const heliumCandidate = findNextCandidateSpec(antigravityWithHeliumCatalog, [
      { provider: "antigravity", model: "gemini-4-neon" },
    ]);
    assert.deepEqual(heliumCandidate, {
      provider: "antigravity",
      model: "gemini-helium",
      thinkingOptionId: "high",
      modeId: "",
      features: {},
    });
    assert.equal(
      findNextCandidateSpec(antigravityWithHeliumCatalog, [
        { provider: "antigravity", model: "gemini-4-neon" },
        { provider: "antigravity", model: "gemini-helium" },
      ]),
      null,
    );
  });

  it("detects unavailable slots and active primary promotion in manual multi-model pools", () => {
    const hostCatalog: ProviderCatalogEntry[] = [
      {
        provider: "antigravity",
        label: "Antigravity",
        enabled: true,
        status: "ready",
        defaultModeId: "auto",
        modes: [],
        models: [
          {
            id: "gemini-4-carbon",
            label: "Carbon",
            isDefault: true,
            thinkingOptions: [{ id: "high", label: "High" }],
          },
        ],
        controls: [],
      },
    ];

    const manualPreset = TeamPresetSchema.parse({
      ...DEFAULT_TEAM_SETTINGS.presets[0],
      members: [
        {
          id: "advisor",
          roleId: "advisor",
          name: "Advisor",
          enabled: true,
          provider: "codex",
          model: "auto/gpt-6.2-astra",
          thinkingOptionId: "xhigh",
          modeId: "",
          features: {},
          additionalModels: [
            {
              provider: "antigravity",
              model: "gemini-4-carbon",
              thinkingOptionId: "high",
              modeId: "",
              features: {},
            },
          ],
        },
      ],
    });
    const { resolved } = resolvePresetMembers(manualPreset, hostCatalog);
    const configuredSpecs = [
      {
        provider: manualPreset.members[0].provider,
        model: manualPreset.members[0].model,
        thinkingOptionId: manualPreset.members[0].thinkingOptionId,
        modeId: manualPreset.members[0].modeId,
        features: manualPreset.members[0].features,
      },
      ...manualPreset.members[0].additionalModels,
    ];
    const summary = inspectManualPoolAvailability(
      configuredSpecs,
      resolved[0],
      true,
    );
    assert.ok(summary !== null);
    assert.deepEqual(summary.unavailableIndices, [0]);
    assert.deepEqual(summary.unavailableLabels, ["codex/auto/gpt-6.2-astra"]);
    assert.equal(summary.primaryPromoted, true);
    assert.equal(summary.activeSpec?.provider, "antigravity");
    assert.equal(summary.activeSpec?.model, "gemini-4-carbon");
  });

  it("locks advisor dual-model pool to host defaults and clears additionalModels when resetting all to auto", () => {
    const dualPoolCatalog: ProviderCatalogEntry[] = [
      {
        provider: "antigravity",
        label: "Antigravity",
        enabled: true,
        status: "ready",
        defaultModeId: "full-access",
        modes: [{ id: "full-access", label: "Full Access" }],
        models: [
          {
            id: "gemini-4-carbon",
            label: "Gemini 4 Carbon",
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
          {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            isDefault: true,
            defaultThinkingOptionId: "high",
            thinkingOptions: [{ id: "high", label: "High" }],
          },
        ],
        controls: [],
      },
      {
        provider: "codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        defaultModeId: "auto",
        modes: [{ id: "auto", label: "Auto" }],
        models: [
          {
            id: "auto/gpt-6.2-sol",
            label: "GPT-6.2 Sol",
            thinkingOptions: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          {
            id: "auto/gpt-6.2-astra",
            label: "GPT-6.2 Astra",
            thinkingOptions: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          {
            id: "gpt-6.3-astra",
            label: "GPT-6.3 Astra",
            isDefault: true,
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
              { id: "persistent", label: "Persistent" },
            ],
          },
        ],
        controls: [
          {
            type: "select",
            key: "service_tier",
            label: "Speed",
            defaultValue: "default",
            choices: [{ value: "default", label: "Normal" }],
          },
        ],
      },
    ];

    const defaultPreset = DEFAULT_TEAM_SETTINGS.presets[0];
    const { preset: locked, lockedCount } = lockPresetMembersToHost(
      defaultPreset,
      dualPoolCatalog,
    );
    assert.equal(lockedCount, 7);
    assert.equal(TeamPresetSchema.safeParse(locked).success, true);

    const lockedAdvisor = locked.members.find((m) => m.roleId === "advisor");
    assert.ok(lockedAdvisor);
    assert.equal(lockedAdvisor.provider, "codex");
    assert.equal(lockedAdvisor.model, "gpt-6.3-astra");
    assert.equal(lockedAdvisor.thinkingOptionId, "max");
    assert.equal(lockedAdvisor.modeId, "");
    assert.deepEqual(lockedAdvisor.features, { service_tier: "default" });
    assert.deepEqual(lockedAdvisor.additionalModels, [
      {
        provider: "antigravity",
        model: "gemini-4-carbon",
        thinkingOptionId: "high",
        modeId: "",
        features: {},
      },
    ]);

    const lockedBackend = locked.members.find((m) => m.roleId === "backend");
    assert.ok(lockedBackend);
    assert.equal(lockedBackend.provider, "codex");
    assert.equal(lockedBackend.model, "gpt-6.3-astra");
    assert.equal(lockedBackend.thinkingOptionId, "xhigh");
    assert.equal(lockedBackend.modeId, "");
    assert.deepEqual(lockedBackend.features, { service_tier: "default" });

    const lockedDevops = locked.members.find((m) => m.roleId === "devops");
    assert.ok(lockedDevops);
    assert.equal(lockedDevops.enabled, true);
    assert.equal(lockedDevops.maxConcurrency, 1);
    assert.equal(lockedDevops.provider, "codex");
    assert.equal(lockedDevops.model, "gpt-6.3-astra");
    assert.notEqual(lockedDevops.model, "gemini-4-neon");
    assert.equal(lockedDevops.thinkingOptionId, "medium");
    assert.equal(lockedDevops.modeId, "");
    assert.deepEqual(lockedDevops.features, { service_tier: "default" });
    assert.deepEqual(lockedDevops.additionalModels, []);

    const lockedReviewer = locked.members.find((m) => m.roleId === "reviewer");
    const lockedQa = locked.members.find((m) => m.roleId === "qa");
    assert.equal(lockedReviewer?.provider, "codex");
    assert.equal(lockedReviewer?.model, "gpt-6.3-astra");
    assert.equal(lockedReviewer?.thinkingOptionId, "xhigh");
    assert.equal(lockedQa?.provider, "codex");
    assert.equal(lockedQa?.model, "gpt-6.3-astra");
    assert.equal(lockedQa?.thinkingOptionId, "xhigh");

    // Even when gpt-6-luna is available on Codex, devops skips Luna and locks to codex/gpt-6.3-astra (medium)
    // while backend, reviewer, and qa keep codex/gpt-6.3-astra (xhigh)
    const lunaPoolCatalog: ProviderCatalogEntry[] = dualPoolCatalog.map((entry) =>
      entry.provider === "codex"
        ? {
            ...entry,
            models: [
              ...entry.models,
              {
                id: "gpt-6-luna",
                label: "GPT-6 Luna",
                thinkingOptions: [
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "Extra High" },
                ],
              },
            ],
          }
        : entry,
    );
    const { preset: lockedWithLuna, lockedCount: lockedWithLunaCount } =
      lockPresetMembersToHost(defaultPreset, lunaPoolCatalog);
    assert.equal(lockedWithLunaCount, 7);
    assert.equal(TeamPresetSchema.safeParse(lockedWithLuna).success, true);

    const lunaDevops = lockedWithLuna.members.find((m) => m.roleId === "devops");
    assert.ok(lunaDevops);
    assert.equal(lunaDevops.enabled, true);
    assert.equal(lunaDevops.maxConcurrency, 1);
    assert.equal(lunaDevops.provider, "codex");
    assert.equal(lunaDevops.model, "gpt-6.3-astra");
    assert.notEqual(lunaDevops.model, "gemini-4-neon");
    assert.equal(lunaDevops.thinkingOptionId, "medium");
    assert.equal(lunaDevops.modeId, "");
    assert.deepEqual(lunaDevops.features, { service_tier: "default" });
    assert.deepEqual(lunaDevops.additionalModels, []);

    for (const roleId of ["backend", "reviewer", "qa"] as const) {
      const member = lockedWithLuna.members.find((m) => m.roleId === roleId);
      assert.ok(member, `Expected locked ${roleId} in Luna catalog`);
      assert.equal(member.provider, "codex");
      assert.equal(member.model, "gpt-6.3-astra");
      assert.equal(member.thinkingOptionId, "xhigh");
      assert.equal(member.modeId, "");
      assert.deepEqual(member.features, { service_tier: "default" });
    }

    // Duplicating a preset with a multi-model pool deep-copies primary and candidate features
    const duplicated = duplicatePreset([locked], locked.id, "Copy");
    assert.ok(duplicated);
    const dupAdvisor = duplicated.created.members.find((m) => m.roleId === "advisor");
    assert.deepEqual(dupAdvisor?.features, lockedAdvisor.features);
    assert.notEqual(dupAdvisor?.features, lockedAdvisor.features);
    assert.deepEqual(dupAdvisor?.additionalModels, lockedAdvisor.additionalModels);
    assert.notEqual(
      dupAdvisor?.additionalModels?.[0]?.features,
      lockedAdvisor.additionalModels?.[0]?.features,
    );
    const dupDevops = duplicated.created.members.find((m) => m.roleId === "devops");
    assert.equal(dupDevops?.enabled, true);
    assert.equal(dupDevops?.maxConcurrency, 1);

    // Resetting all members to auto MUST clear additionalModels to pass v4 schema validation
    const allAuto = setAllPresetMembersAuto(locked);
    const parsedAllAuto = TeamPresetSchema.safeParse(allAuto);
    assert.equal(parsedAllAuto.success, true);
    for (const member of allAuto.members) {
      assert.equal(member.provider, AUTO_PROVIDER);
      assert.deepEqual(member.additionalModels, []);
    }
    const autoDevops = allAuto.members.find((m) => m.roleId === "devops");
    assert.equal(autoDevops?.enabled, true);
    assert.equal(autoDevops?.maxConcurrency, 1);
  });

  it("locks default-fullstack devops to Helium + Codex Astra dual-model pool and explorer to Helium while excluding retired Hydrogen", () => {
    const modernHeliumCatalog: ProviderCatalogEntry[] = [
      {
        provider: "antigravity",
        label: "Antigravity",
        enabled: true,
        status: "ready",
        defaultModeId: "full-access",
        modes: [{ id: "full-access", label: "Full Access" }],
        models: [
          {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            isDefault: true,
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
          {
            id: "gemini-4-carbon",
            label: "Gemini 4 Carbon",
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
          {
            id: "gemini-4-hydrogen",
            label: "Gemini 4 Hydrogen",
            defaultThinkingOptionId: "medium",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
          {
            id: "gemini-helium",
            label: "Gemini Helium",
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
            ],
          },
        ],
        controls: [],
      },
      {
        provider: "codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        defaultModeId: "auto",
        modes: [{ id: "auto", label: "Auto" }],
        models: [
          {
            id: "gpt-6.3-astra",
            label: "GPT-6.3 Astra",
            isDefault: true,
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
            ],
          },
          {
            id: "gpt-6-luna",
            label: "GPT-6 Luna",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
        ],
        controls: [
          {
            type: "select",
            key: "service_tier",
            label: "Speed",
            defaultValue: "default",
            choices: [{ value: "default", label: "Normal" }],
          },
        ],
      },
    ];

    const defaultPreset = DEFAULT_TEAM_SETTINGS.presets[0];
    const { preset: locked, lockedCount } = lockPresetMembersToHost(
      defaultPreset,
      modernHeliumCatalog,
    );
    assert.equal(lockedCount, 7);
    assert.equal(TeamPresetSchema.safeParse(locked).success, true);

    const lockedDevops = locked.members.find((m) => m.roleId === "devops");
    assert.ok(lockedDevops);
    assert.equal(lockedDevops.enabled, true);
    assert.equal(lockedDevops.maxConcurrency, 1);
    assert.equal(lockedDevops.provider, "antigravity");
    assert.equal(lockedDevops.model, "gemini-helium");
    assert.equal(lockedDevops.thinkingOptionId, "high");
    assert.equal(lockedDevops.modeId, "");
    assert.deepEqual(lockedDevops.features, {});
    assert.deepEqual(lockedDevops.additionalModels, [
      {
        provider: "codex",
        model: "gpt-6.3-astra",
        thinkingOptionId: "medium",
        modeId: "",
        features: { service_tier: "default" },
      },
    ]);

    const lockedExplorer = locked.members.find((m) => m.roleId === "explorer");
    assert.ok(lockedExplorer);
    assert.equal(lockedExplorer.enabled, false);
    assert.equal(lockedExplorer.maxConcurrency, 3);
    assert.equal(lockedExplorer.provider, "antigravity");
    assert.equal(lockedExplorer.model, "gemini-helium");
    assert.notEqual(lockedExplorer.model, "gemini-4-hydrogen");
    assert.equal(lockedExplorer.thinkingOptionId, "medium");
    assert.equal(lockedExplorer.modeId, "");
    assert.deepEqual(lockedExplorer.features, {});
    assert.deepEqual(lockedExplorer.additionalModels, []);

    const duplicated = duplicatePreset([locked], locked.id, "Helium Copy");
    assert.ok(duplicated);
    const dupDevops = duplicated.created.members.find((m) => m.roleId === "devops");
    assert.deepEqual(dupDevops?.additionalModels, lockedDevops.additionalModels);
    assert.notEqual(
      dupDevops?.additionalModels?.[0]?.features,
      lockedDevops.additionalModels[0]?.features,
    );

    const resetAuto = setAllPresetMembersAuto(locked);
    assert.equal(TeamPresetSchema.safeParse(resetAuto).success, true);
    const autoDevops = resetAuto.members.find((m) => m.roleId === "devops");
    assert.equal(autoDevops?.provider, AUTO_PROVIDER);
    assert.deepEqual(autoDevops?.additionalModels, []);
  });

  it("locks all 7 default-3d-modeling roles to host defaults including lookdev and art-director dual-model pools", () => {
    const modelingCatalog: ProviderCatalogEntry[] = [
      {
        provider: "codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        defaultModeId: "auto",
        modes: [{ id: "auto", label: "Auto" }],
        models: [
          {
            id: "gpt-6.3-astra",
            label: "GPT-6.3 Astra",
            isDefault: true,
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
            ],
          },
          {
            id: "gpt-6-luna",
            label: "GPT-6 Luna",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
        ],
        controls: [
          {
            type: "select",
            key: "service_tier",
            label: "Speed",
            defaultValue: "default",
            choices: [{ value: "default", label: "Normal" }],
          },
        ],
      },
      {
        provider: "antigravity",
        label: "Antigravity",
        enabled: true,
        status: "ready",
        defaultModeId: "full-access",
        modes: [{ id: "full-access", label: "Full Access" }],
        models: [
          {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            isDefault: true,
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
          {
            id: "gemini-4-carbon",
            label: "Gemini 4 Carbon",
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
          {
            id: "gemini-helium",
            label: "Gemini Helium",
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          {
            id: "gemini-4-hydrogen",
            label: "Gemini 4 Hydrogen",
            defaultThinkingOptionId: "medium",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
        ],
        controls: [],
      },
    ];

    const modelingPreset = DEFAULT_TEAM_SETTINGS.presets[1];
    assert.ok(modelingPreset);
    assert.equal(modelingPreset.id, "default-3d-modeling");
    assert.equal(modelingPreset.members.length, 7);

    const { preset: locked, lockedCount } = lockPresetMembersToHost(
      modelingPreset,
      modelingCatalog,
    );
    assert.equal(lockedCount, 7);
    assert.equal(TeamPresetSchema.safeParse(locked).success, true);

    const byRole = (roleId: string) => {
      const member = locked.members.find((m) => m.roleId === roleId);
      assert.ok(member, `Expected locked ${roleId}`);
      return member;
    };

    const modeler = byRole("modeler");
    assert.equal(modeler.enabled, true);
    assert.equal(modeler.maxConcurrency, 2);
    assert.equal(modeler.provider, "codex");
    assert.equal(modeler.model, "gpt-6.3-astra");
    assert.equal(modeler.thinkingOptionId, "xhigh");
    assert.equal(modeler.modeId, "");
    assert.deepEqual(modeler.features, { service_tier: "default" });
    assert.deepEqual(modeler.additionalModels, []);

    const lookdev = byRole("lookdev");
    assert.equal(lookdev.enabled, true);
    assert.equal(lookdev.maxConcurrency, 2);
    assert.equal(lookdev.provider, "codex");
    assert.equal(lookdev.model, "gpt-6.3-astra");
    assert.equal(lookdev.thinkingOptionId, "xhigh");
    assert.equal(lookdev.modeId, "");
    assert.deepEqual(lookdev.features, { service_tier: "default" });
    assert.deepEqual(lookdev.additionalModels, [
      {
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "high",
        modeId: "",
        features: {},
      },
    ]);

    const artDirector = byRole("art-director");
    assert.equal(artDirector.enabled, true);
    assert.equal(artDirector.maxConcurrency, 2);
    assert.equal(artDirector.provider, "codex");
    assert.equal(artDirector.model, "gpt-6.3-astra");
    assert.equal(artDirector.thinkingOptionId, "max");
    assert.equal(artDirector.modeId, "");
    assert.deepEqual(artDirector.features, { service_tier: "default" });
    assert.deepEqual(artDirector.additionalModels, [
      {
        provider: "antigravity",
        model: "gemini-4-carbon",
        thinkingOptionId: "high",
        modeId: "",
        features: {},
      },
    ]);

    const exporter = byRole("exporter");
    assert.equal(exporter.enabled, true);
    assert.equal(exporter.maxConcurrency, 1);
    assert.equal(exporter.provider, "codex");
    assert.equal(exporter.model, "gpt-6-luna");
    assert.equal(exporter.thinkingOptionId, "high");
    assert.equal(exporter.modeId, "");
    assert.deepEqual(exporter.features, { service_tier: "default" });
    assert.deepEqual(exporter.additionalModels, []);

    const rigger = byRole("rigger");
    assert.equal(rigger.enabled, false);
    assert.equal(rigger.maxConcurrency, 1);
    assert.equal(rigger.provider, "codex");
    assert.equal(rigger.model, "gpt-6.3-astra");
    assert.equal(rigger.thinkingOptionId, "xhigh");
    assert.equal(rigger.modeId, "");
    assert.deepEqual(rigger.features, { service_tier: "default" });
    assert.deepEqual(rigger.additionalModels, []);

    const concept = byRole("concept");
    assert.equal(concept.enabled, false);
    assert.equal(concept.maxConcurrency, 2);
    assert.equal(concept.provider, "antigravity");
    assert.equal(concept.model, "gemini-4-neon");
    assert.equal(concept.thinkingOptionId, "high");
    assert.equal(concept.modeId, "");
    assert.deepEqual(concept.features, {});
    assert.deepEqual(concept.additionalModels, []);

    const sceneScout = byRole("scene-scout");
    assert.equal(sceneScout.enabled, false);
    assert.equal(sceneScout.maxConcurrency, 3);
    assert.equal(sceneScout.provider, "antigravity");
    assert.equal(sceneScout.model, "gemini-helium");
    assert.notEqual(sceneScout.model, "gemini-4-hydrogen");
    assert.equal(sceneScout.thinkingOptionId, "medium");
    assert.equal(sceneScout.modeId, "");
    assert.deepEqual(sceneScout.features, {});
    assert.deepEqual(sceneScout.additionalModels, []);

    for (const member of locked.members) {
      assert.equal(member.modeId, "", `Expected empty modeId for ${member.roleId}`);
      for (const candidate of member.additionalModels) {
        assert.equal(candidate.modeId, "", `Expected empty candidate modeId for ${member.roleId}`);
      }
    }
  });

  it("falls back to gpt-6.2-sol on legacy hosts without 6.3-astra and applies v0.5.6 high-cost filtering in findNextCandidateSpec", () => {
    const legacyCodexCatalog: ProviderCatalogEntry[] = [
      {
        provider: "codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        defaultModeId: "auto",
        modes: [{ id: "auto", label: "Auto" }],
        models: [
          {
            id: "auto/gpt-6.2-astra",
            label: "GPT-6.2 Astra",
            isDefault: true,
            thinkingOptions: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          {
            id: "auto/gpt-6.2-sol",
            label: "GPT-6.2 Sol",
            thinkingOptions: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          {
            id: "gpt-6.2-fable",
            label: "GPT-6.2 Fable",
            thinkingOptions: [{ id: "xhigh", label: "Extra High" }],
          },
        ],
        controls: [
          {
            type: "select",
            key: "service_tier",
            label: "Speed",
            defaultValue: "default",
            choices: [{ value: "default", label: "Normal" }],
          },
        ],
      },
      {
        provider: "antigravity",
        label: "Antigravity",
        enabled: true,
        status: "ready",
        defaultModeId: "full-access",
        modes: [{ id: "full-access", label: "Full Access" }],
        models: [
          {
            id: "gemini-4-carbon",
            label: "Gemini 4 Carbon",
            defaultThinkingOptionId: "high",
            thinkingOptions: [{ id: "high", label: "High" }],
          },
          {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            isDefault: true,
            defaultThinkingOptionId: "high",
            thinkingOptions: [{ id: "high", label: "High" }],
          },
        ],
        controls: [],
      },
    ];

    const { preset: lockedLegacy, lockedCount } = lockPresetMembersToHost(
      DEFAULT_TEAM_SETTINGS.presets[0],
      legacyCodexCatalog,
    );
    assert.equal(lockedCount, 7);
    assert.equal(TeamPresetSchema.safeParse(lockedLegacy).success, true);

    for (const roleId of ["backend", "reviewer", "qa"] as const) {
      const member = lockedLegacy.members.find((m) => m.roleId === roleId);
      assert.ok(member, `Expected locked ${roleId}`);
      assert.equal(member.provider, "codex");
      assert.equal(member.model, "auto/gpt-6.2-sol");
      assert.equal(member.thinkingOptionId, "xhigh");
      assert.equal(member.modeId, "");
      assert.deepEqual(member.features, { service_tier: "default" });
    }

    const lockedLegacyDevops = lockedLegacy.members.find((m) => m.roleId === "devops");
    assert.ok(lockedLegacyDevops, "Expected locked devops");
    assert.equal(lockedLegacyDevops.enabled, true);
    assert.equal(lockedLegacyDevops.maxConcurrency, 1);
    assert.equal(lockedLegacyDevops.provider, "codex");
    assert.equal(lockedLegacyDevops.model, "auto/gpt-6.2-sol");
    assert.equal(lockedLegacyDevops.thinkingOptionId, "high");
    assert.equal(lockedLegacyDevops.modeId, "");
    assert.deepEqual(lockedLegacyDevops.features, { service_tier: "default" });

    // Advisor can still lock legacy 6.2-astra primary + carbon candidate on legacy hosts
    // and smoothly falls back to xhigh when max is not supported
    const lockedAdvisor = lockedLegacy.members.find((m) => m.roleId === "advisor");
    assert.equal(lockedAdvisor?.provider, "codex");
    assert.equal(lockedAdvisor?.model, "auto/gpt-6.2-astra");
    assert.equal(lockedAdvisor?.thinkingOptionId, "xhigh");
    assert.deepEqual(lockedAdvisor?.additionalModels, [
      {
        provider: "antigravity",
        model: "gemini-4-carbon",
        thinkingOptionId: "high",
        modeId: "",
        features: {},
      },
    ]);

    // On legacy hosts without 6.3-astra, default-3d-modeling lookdev falls back to codex/auto/gpt-6.2-sol
    // (filtering out legacy 6.2-astra) + antigravity/gemini-4-neon candidate, while concept stays Neon single-model
    const legacyModelingPreset = DEFAULT_TEAM_SETTINGS.presets[1];
    assert.ok(legacyModelingPreset);
    assert.equal(legacyModelingPreset.id, "default-3d-modeling");
    const { preset: lockedLegacyModeling, lockedCount: legacyModelingLockedCount } =
      lockPresetMembersToHost(legacyModelingPreset, legacyCodexCatalog);
    assert.equal(legacyModelingLockedCount, 7);
    assert.equal(TeamPresetSchema.safeParse(lockedLegacyModeling).success, true);

    const legacyLookdev = lockedLegacyModeling.members.find((m) => m.roleId === "lookdev");
    assert.ok(legacyLookdev, "Expected locked legacy lookdev");
    assert.equal(legacyLookdev.provider, "codex");
    assert.equal(legacyLookdev.model, "auto/gpt-6.2-sol");
    assert.equal(legacyLookdev.thinkingOptionId, "xhigh");
    assert.equal(legacyLookdev.modeId, "");
    assert.deepEqual(legacyLookdev.features, { service_tier: "default" });
    assert.deepEqual(legacyLookdev.additionalModels, [
      {
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "high",
        modeId: "",
        features: {},
      },
    ]);

    const legacyConcept = lockedLegacyModeling.members.find((m) => m.roleId === "concept");
    assert.ok(legacyConcept, "Expected locked legacy concept");
    assert.equal(legacyConcept.provider, "antigravity");
    assert.equal(legacyConcept.model, "gemini-4-neon");
    assert.equal(legacyConcept.thinkingOptionId, "high");
    assert.equal(legacyConcept.modeId, "");
    assert.deepEqual(legacyConcept.features, {});
    assert.deepEqual(legacyConcept.additionalModels, []);

    // findNextCandidateSpec treats gpt-6.3-astra as standard cost while still excluding legacy/unversioned astra and fable
    const v056CandidateCatalog: ProviderCatalogEntry[] = [
      {
        provider: "codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        defaultModeId: "auto",
        modes: [{ id: "auto", label: "Auto" }],
        models: [
          {
            id: "gpt-6.3-astra",
            label: "GPT-6.3 Astra",
            isDefault: true,
            thinkingOptions: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          {
            id: "auto/gpt-6.2-astra",
            label: "GPT-6.2 Astra",
            thinkingOptions: [{ id: "xhigh", label: "Extra High" }],
          },
          {
            id: "gpt-astra",
            label: "GPT Astra",
            thinkingOptions: [{ id: "xhigh", label: "Extra High" }],
          },
          {
            id: "gpt-6.2-fable",
            label: "GPT-6.2 Fable",
            thinkingOptions: [{ id: "xhigh", label: "Extra High" }],
          },
          {
            id: "auto/gpt-6.2-sol",
            label: "GPT-6.2 Sol",
            thinkingOptions: [{ id: "xhigh", label: "Extra High" }],
          },
        ],
        controls: [
          {
            type: "select",
            key: "service_tier",
            label: "Speed",
            defaultValue: "default",
            choices: [{ value: "default", label: "Normal" }],
          },
        ],
      },
    ];

    const astra63Candidate = findNextCandidateSpec(v056CandidateCatalog, [
      { provider: "codex", model: "auto/gpt-6.2-sol" },
    ]);
    assert.deepEqual(astra63Candidate, {
      provider: "codex",
      model: "gpt-6.3-astra",
      thinkingOptionId: "xhigh",
      modeId: "",
      features: { service_tier: "default" },
    });

    const onlyHighCostLeft = findNextCandidateSpec(v056CandidateCatalog, [
      { provider: "codex", model: "auto/gpt-6.2-sol" },
      { provider: "codex", model: "gpt-6.3-astra" },
    ]);
    assert.equal(onlyHighCostLeft, null);
  });

  it("applyResolvedFallbackToMember saves full same-family substituted model pool, keeps maxConcurrency, and clears modeId on replaced slots", () => {
    const upgradedCatalog: ProviderCatalogEntry[] = [
      {
        provider: "codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        defaultModeId: "auto",
        modes: [
          { id: "auto", label: "Auto" },
          { id: "full-access", label: "Full Access" },
        ],
        models: [
          {
            id: "gpt-6.3-astra",
            label: "GPT-6.3 Astra",
            isDefault: true,
            thinkingOptions: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
              { id: "max", label: "Max" },
              { id: "persistent", label: "Persistent" },
            ],
          },
        ],
        controls: [
          {
            type: "select",
            key: "service_tier",
            label: "Speed",
            defaultValue: "default",
            choices: [{ value: "default", label: "Normal" }],
          },
        ],
      },
      {
        provider: "antigravity",
        label: "Antigravity",
        enabled: true,
        status: "ready",
        defaultModeId: "full-access",
        modes: [
          { id: "plan", label: "Plan" },
          { id: "full-access", label: "Full Access" },
        ],
        models: [
          {
            id: "gemini-4-carbon",
            label: "Gemini 4 Carbon",
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
        ],
        controls: [],
      },
    ];

    // Case 1: Primary slot substituted (codex/gpt-6.2-astra -> codex/gpt-6.3-astra)
    const primaryRetiredPreset = TeamPresetSchema.parse({
      ...DEFAULT_TEAM_SETTINGS.presets[0],
      members: [
        {
          id: "advisor",
          roleId: "advisor",
          name: "Advisor",
          enabled: true,
          maxConcurrency: 3,
          provider: "codex",
          model: "gpt-6.2-astra",
          thinkingOptionId: "xhigh",
          modeId: "full-access",
          features: { service_tier: "default" },
          additionalModels: [
            {
              provider: "antigravity",
              model: "gemini-4-carbon",
              thinkingOptionId: "high",
              modeId: "full-access",
              features: {},
            },
          ],
        },
      ],
    });
    const primaryRes = resolvePresetMembers(primaryRetiredPreset, upgradedCatalog);
    const primaryFallback = primaryRes.resolved[0];
    assert.equal(primaryFallback.status, "fallback-host");
    assert.ok(primaryFallback.fallbackReason?.includes("gpt-6.2-astra"));
    assert.ok(primaryFallback.fallbackReason?.includes("gpt-6.3-astra"));

    const appliedPrimary = applyResolvedFallbackToMember(
      primaryRetiredPreset,
      primaryFallback,
    );
    assert.equal(TeamPresetSchema.safeParse(appliedPrimary).success, true);
    const savedPrimary = appliedPrimary.members[0];
    assert.equal(savedPrimary.maxConcurrency, 3);
    assert.equal(savedPrimary.provider, "codex");
    assert.equal(savedPrimary.model, "gpt-6.3-astra");
    assert.equal(savedPrimary.thinkingOptionId, "xhigh");
    assert.equal(savedPrimary.modeId, "");
    assert.deepEqual(savedPrimary.features, { service_tier: "default" });
    assert.deepEqual(savedPrimary.additionalModels, [
      {
        provider: "antigravity",
        model: "gemini-4-carbon",
        thinkingOptionId: "high",
        modeId: "full-access",
        features: {},
      },
    ]);

    // Case 2: Candidate slot substituted (codex/auto/gpt-6.2-astra -> codex/gpt-6.3-astra)
    const candidateRetiredPreset = TeamPresetSchema.parse({
      ...DEFAULT_TEAM_SETTINGS.presets[0],
      members: [
        {
          id: "advisor",
          roleId: "advisor",
          name: "Advisor",
          enabled: true,
          maxConcurrency: 4,
          provider: "antigravity",
          model: "gemini-4-carbon",
          thinkingOptionId: "high",
          modeId: "full-access",
          features: {},
          additionalModels: [
            {
              provider: "codex",
              model: "auto/gpt-6.2-astra",
              thinkingOptionId: "xhigh",
              modeId: "full-access",
              features: { service_tier: "default" },
            },
          ],
        },
      ],
    });
    const candidateRes = resolvePresetMembers(candidateRetiredPreset, upgradedCatalog);
    const candidateFallback = candidateRes.resolved[0];
    assert.equal(candidateFallback.status, "fallback-host");
    assert.ok(candidateFallback.fallbackReason?.includes("auto/gpt-6.2-astra"));
    assert.ok(candidateFallback.fallbackReason?.includes("gpt-6.3-astra"));

    const appliedCandidate = applyResolvedFallbackToMember(
      candidateRetiredPreset,
      candidateFallback,
    );
    assert.equal(TeamPresetSchema.safeParse(appliedCandidate).success, true);
    const savedCandidate = appliedCandidate.members[0];
    assert.equal(savedCandidate.maxConcurrency, 4);
    assert.equal(savedCandidate.provider, "antigravity");
    assert.equal(savedCandidate.model, "gemini-4-carbon");
    assert.equal(savedCandidate.thinkingOptionId, "high");
    assert.equal(savedCandidate.modeId, "full-access");
    assert.deepEqual(savedCandidate.additionalModels, [
      {
        provider: "codex",
        model: "gpt-6.3-astra",
        thinkingOptionId: "xhigh",
        modeId: "",
        features: { service_tier: "default" },
      },
    ]);
  });
});

describe("concurrency preservation, slot counting, subagent grouping, and worktree paths", () => {
  const sampleCatalog: ProviderCatalogEntry[] = [
    {
      provider: "codex",
      label: "Codex",
      enabled: true,
      status: "ready",
      defaultModeId: "auto",
      modes: [{ id: "auto", label: "Auto" }],
      models: [
        {
          id: "auto/gpt-6.2-sol",
          label: "GPT-6.2 Sol",
          isDefault: true,
          thinkingOptions: [{ id: "xhigh", label: "Extra High" }],
        },
      ],
      controls: [],
    },
  ];

  function makeAgent(
    overrides: Partial<WorkspaceTeamAgent> & { agentId: string },
  ): WorkspaceTeamAgent {
    return {
      title: null,
      roleId: null,
      presetId: "default-fullstack",
      parentAgentId: null,
      provider: "codex",
      model: "auto/gpt-6.2-sol",
      modeId: null,
      thinkingOptionId: "xhigh",
      status: "idle",
      agentWorkspaceId: "ws-main",
      cwd: "/Users/dev/project",
      isExternalWorktree: false,
      isCommander: false,
      background: false,
      updatedAt: "2026-05-01T10:00:00.000Z",
      ...overrides,
    };
  }

  it("preserves maxConcurrency across duplicatePreset, lockPresetMembersToHost, setAllPresetMembersAuto, applyResolvedFallbackToMember, and upsertMember", () => {
    const basePreset = DEFAULT_TEAM_SETTINGS.presets[0];
    const withCustomCapacity = upsertMember(basePreset, {
      ...basePreset.members.find((m) => m.roleId === "backend")!,
      maxConcurrency: 4,
    });
    assert.equal(
      withCustomCapacity.members.find((m) => m.roleId === "backend")?.maxConcurrency,
      4,
    );
    assert.equal(
      withCustomCapacity.members.find((m) => m.roleId === "explorer")?.maxConcurrency,
      3,
    );
    assert.equal(
      withCustomCapacity.members.find((m) => m.roleId === "devops")?.enabled,
      true,
    );
    assert.equal(
      withCustomCapacity.members.find((m) => m.roleId === "devops")?.maxConcurrency,
      1,
    );

    const dup = duplicatePreset([withCustomCapacity], withCustomCapacity.id, "Copy");
    assert.ok(dup);
    assert.equal(
      dup.created.members.find((m) => m.roleId === "backend")?.maxConcurrency,
      4,
    );
    assert.equal(
      dup.created.members.find((m) => m.roleId === "explorer")?.maxConcurrency,
      3,
    );
    assert.equal(
      dup.created.members.find((m) => m.roleId === "devops")?.enabled,
      true,
    );
    assert.equal(
      dup.created.members.find((m) => m.roleId === "devops")?.maxConcurrency,
      1,
    );

    const { preset: locked } = lockPresetMembersToHost(withCustomCapacity, sampleCatalog);
    assert.equal(
      locked.members.find((m) => m.roleId === "backend")?.maxConcurrency,
      4,
    );
    assert.equal(
      locked.members.find((m) => m.roleId === "explorer")?.maxConcurrency,
      3,
    );
    assert.equal(
      locked.members.find((m) => m.roleId === "devops")?.enabled,
      true,
    );
    assert.equal(
      locked.members.find((m) => m.roleId === "devops")?.maxConcurrency,
      1,
    );

    const withUnavailable = upsertMember(locked, {
      ...locked.members.find((m) => m.roleId === "backend")!,
      provider: "missing-provider",
      model: "missing-model",
      maxConcurrency: 5,
    });
    const { resolved } = resolvePresetMembers(withUnavailable, sampleCatalog);
    const fallbackItem = resolved.find((item) => item.configured.roleId === "backend");
    assert.equal(fallbackItem?.status, "fallback-host");
    const afterFallback = applyResolvedFallbackToMember(withUnavailable, fallbackItem!);
    assert.equal(
      afterFallback.members.find((m) => m.roleId === "backend")?.maxConcurrency,
      5,
    );

    const allAuto = setAllPresetMembersAuto(afterFallback);
    assert.equal(
      allAuto.members.find((m) => m.roleId === "backend")?.maxConcurrency,
      5,
    );
    assert.equal(
      allAuto.members.find((m) => m.roleId === "explorer")?.maxConcurrency,
      3,
    );
    assert.equal(
      allAuto.members.find((m) => m.roleId === "devops")?.enabled,
      true,
    );
    assert.equal(
      allAuto.members.find((m) => m.roleId === "devops")?.maxConcurrency,
      1,
    );
  });

  it("identifies busy agent statuses and aggregates role slot counts with optional commander filter", () => {
    assert.equal(isBusyAgentStatus("running"), true);
    assert.equal(isBusyAgentStatus("initializing"), true);
    assert.equal(isBusyAgentStatus("idle"), false);
    assert.equal(isBusyAgentStatus("error"), false);
    assert.equal(isBusyAgentStatus("closed"), false);

    const agents: WorkspaceTeamAgent[] = [
      makeAgent({ agentId: "cmd-1", isCommander: true, status: "running" }),
      makeAgent({ agentId: "cmd-2", isCommander: true, status: "idle" }),
      makeAgent({
        agentId: "be-1",
        roleId: "Backend",
        parentAgentId: "cmd-1",
        status: "running",
      }),
      makeAgent({
        agentId: "be-2",
        roleId: "backend",
        parentAgentId: "cmd-1",
        status: "initializing",
      }),
      makeAgent({
        agentId: "be-3",
        roleId: "backend",
        parentAgentId: "cmd-1",
        status: "idle",
      }),
      makeAgent({
        agentId: "be-err",
        roleId: "backend",
        parentAgentId: "cmd-1",
        status: "error",
      }),
      makeAgent({
        agentId: "be-closed",
        roleId: "backend",
        parentAgentId: "cmd-1",
        status: "closed",
      }),
      makeAgent({
        agentId: "be-bg",
        roleId: "backend",
        parentAgentId: "cmd-1",
        status: "running",
        background: true,
      }),
      makeAgent({
        agentId: "be-other-cmd",
        roleId: "backend",
        parentAgentId: "cmd-2",
        status: "running",
      }),
      makeAgent({
        agentId: "fe-1",
        roleId: "frontend",
        parentAgentId: "cmd-1",
        status: "idle",
      }),
      makeAgent({
        agentId: "unroled",
        roleId: null,
        parentAgentId: "cmd-1",
        status: "running",
      }),
    ];

    assert.deepEqual(computeRoleSlotCounts(agents, "cmd-1"), {
      backend: { runningCount: 2, idleCount: 1, totalActiveCount: 4 },
      frontend: { runningCount: 0, idleCount: 1, totalActiveCount: 1 },
    });

    // Multiple commanders present with no selected commander -> never mixes capacities across commanders.
    assert.deepEqual(computeRoleSlotCounts(agents), {});
    assert.deepEqual(computeRoleSlotCounts(agents, null), {});

    // Single commander present with no commanderId still aggregates that commander's direct children.
    const singleCommanderAgents = agents.filter(
      (agent) => agent.agentId !== "cmd-2" && agent.parentAgentId !== "cmd-2",
    );
    assert.deepEqual(computeRoleSlotCounts(singleCommanderAgents), {
      backend: { runningCount: 2, idleCount: 1, totalActiveCount: 4 },
      frontend: { runningCount: 0, idleCount: 1, totalActiveCount: 1 },
    });
  });

  it("pins commanders on top, groups multi-instance roles with status/time order, and keeps single-instance roles flat", () => {
    const agents: WorkspaceTeamAgent[] = [
      makeAgent({
        agentId: "fe-solo",
        roleId: "frontend",
        parentAgentId: "cmd-1",
        status: "idle",
        updatedAt: "2026-05-01T10:05:00.000Z",
      }),
      makeAgent({
        agentId: "be-closed",
        roleId: "backend",
        parentAgentId: "cmd-1",
        status: "closed",
        updatedAt: "2026-05-01T10:09:00.000Z",
      }),
      makeAgent({
        agentId: "be-idle-old",
        roleId: "backend",
        parentAgentId: "cmd-1",
        status: "idle",
        updatedAt: "2026-05-01T10:01:00.000Z",
      }),
      makeAgent({
        agentId: "be-init-new",
        roleId: "Backend",
        parentAgentId: "cmd-1",
        status: "initializing",
        updatedAt: "2026-05-01T10:08:00.000Z",
      }),
      makeAgent({
        agentId: "be-run-older",
        roleId: "backend",
        parentAgentId: "cmd-1",
        status: "running",
        updatedAt: "2026-05-01T10:06:00.000Z",
      }),
      makeAgent({
        agentId: "be-error",
        roleId: "backend",
        parentAgentId: "cmd-1",
        status: "error",
        updatedAt: "2026-05-01T10:07:00.000Z",
      }),
      makeAgent({
        agentId: "cmd-1",
        isCommander: true,
        status: "idle",
        updatedAt: "2026-05-01T10:00:00.000Z",
      }),
      makeAgent({
        agentId: "bg-helper",
        roleId: "explorer",
        parentAgentId: "cmd-1",
        status: "running",
        background: true,
        updatedAt: "2026-05-01T10:10:00.000Z",
      }),
    ];

    const grouped = groupPanelSubagents(agents);
    assert.equal(grouped.length, 4);

    // 1. Commander pinned at top
    assert.equal(grouped[0].kind, "agent");
    if (grouped[0].kind === "agent") {
      assert.equal(grouped[0].agent.agentId, "cmd-1");
    }

    // 2. Multi-instance backend group (lead is busy -> before idle frontend)
    assert.equal(grouped[1].kind, "role-group");
    if (grouped[1].kind === "role-group") {
      assert.equal(grouped[1].roleId, "backend");
      assert.equal(grouped[1].runningCount, 2);
      assert.equal(grouped[1].idleCount, 1);
      assert.deepEqual(
        grouped[1].agents.map((a) => a.agentId),
        ["be-init-new", "be-run-older", "be-idle-old", "be-error", "be-closed"],
      );
    }

    // 3. Single-instance frontend stays flat
    assert.equal(grouped[2].kind, "agent");
    if (grouped[2].kind === "agent") {
      assert.equal(grouped[2].agent.agentId, "fe-solo");
    }

    // 4. Background helper stays flat at bottom
    assert.equal(grouped[3].kind, "agent");
    if (grouped[3].kind === "agent") {
      assert.equal(grouped[3].agent.agentId, "bg-helper");
    }
  });

  it("extracts compact tail directory names from worktree paths with safe fallbacks", () => {
    assert.equal(
      formatWorktreeShortPath("/Users/alex/.paseo/worktrees/wt-backend-2"),
      "wt-backend-2",
    );
    assert.equal(
      formatWorktreeShortPath("/Users/alex/.paseo/worktrees/wt-fe-1///"),
      "wt-fe-1",
    );
    assert.equal(
      formatWorktreeShortPath("C:\\Users\\alex\\worktrees\\wt-win-3\\"),
      "wt-win-3",
    );
    assert.equal(formatWorktreeShortPath("wt-relative"), "wt-relative");
    assert.equal(formatWorktreeShortPath("/"), "/");
    assert.equal(formatWorktreeShortPath("", "ws-wt-fallback"), "ws-wt-fallback");
    assert.equal(formatWorktreeShortPath(null, "ws-wt-9"), "ws-wt-9");
    assert.equal(formatWorktreeShortPath(undefined, "  "), null);
    assert.equal(formatWorktreeShortPath(null, null), null);
  });
});

describe("model picker helpers and multi-model pool selection", () => {
  const formatUnavailable = (modelId: string) =>
    `${modelId} (Custom / Unavailable)`;

  it("shouldUseModelPicker only enables picker for non-auto providers with selectable models", () => {
    assert.equal(shouldUseModelPicker(true, 0), false);
    assert.equal(shouldUseModelPicker(true, 5), false);
    assert.equal(shouldUseModelPicker(false, 0), false);
    assert.equal(shouldUseModelPicker(false, -1), false);
    assert.equal(shouldUseModelPicker(false, 1), true);
    assert.equal(shouldUseModelPicker(false, 25), true);

    // Catalog where all models have isSelectable: false yields 0 selectable models
    const nonSelectableCatalog = [
      { id: "model-a", label: "Model A", isSelectable: false },
      { id: "model-b", label: "Model B", isSelectable: false },
    ];
    const selectableCount = nonSelectableCatalog.filter(
      (model) => model.isSelectable !== false,
    ).length;
    assert.equal(shouldUseModelPicker(false, selectableCount), false);

    // Offline / empty catalog with an existing custom value typed by user stays in manual TextInput mode
    let typedModel = "custom-model";
    for (const ch of ["-v2", "/fast"]) {
      typedModel += ch;
      assert.equal(shouldUseModelPicker(false, 0), false);
      assert.equal(typedModel.startsWith("custom-model"), true);
    }
  });

  it("shows canonical labels, selection and occupied slots for aliases without a missing-pool warning", () => {
    const provider = "codex";
    const models = [
      { id: "primary", aliases: ["legacy"], label: "Current Model", thinkingOptions: [] },
      { id: "secondary", aliases: ["previous"], label: "Second Model", thinkingOptions: [] },
    ];
    const providers: ProviderCatalogEntry[] = [{
      provider, label: "Codex", enabled: true, status: "ready", defaultModeId: null, modes: [], controls: [], models,
    }];
    const slot = { provider, model: "legacy", modeId: "", thinkingOptionId: "", features: {} };
    const slots = [slot, { ...slot, model: "previous" }];
    assert.equal(resolveCatalogModelLabel(provider, slot.model, providers), "Current Model");
    assert.equal(buildModelSpecPills(slot, "en", providers).find(pill => pill.kind === "model")?.label, "Current Model");
    const items = buildModelPickerItems({
      selectableModels: models, activeSlotModel: slot.model, activeSlotProvider: provider,
      allSlots: slots, activeSlotIndex: 0, formatUnavailableLabel: () => "missing",
    });
    assert.equal(items.length, 2);
    assert.partialDeepStrictEqual(items[0], { value: "primary", isSelected: true, isUnavailable: false });
    assert.equal(items[1].occupiedBySlotIndex, 1);
    assert.equal(findNextCandidateSpec(providers, slots), null);
    assert.equal(hasDuplicatePoolModel([slot, { ...slot, model: "primary" }], providers), true);
    const [preset] = DEFAULT_TEAM_SETTINGS.presets;
    const member = { ...preset.members[0], ...slot, additionalModels: slots.slice(1) };
    const { resolved } = resolvePresetMembers({ ...preset, members: [member] }, providers);
    assert.equal(inspectManualPoolAvailability(slots, resolved[0], true), null);
  });

  it("buildModelPickerItems tracks active slot selection, occupied slots, cross-provider coexistence, and unavailable top entry", () => {
    const codexModels = [
      { id: "auto/gpt-6.2-sol", label: "GPT-6.2 Sol" },
      { id: "auto/gpt-6.1-terra", label: "GPT-6.1 Terra" },
      { id: "shared-id", label: "shared-id" },
    ];
    const antigravityModels = [
      { id: "gemini-4-neon", label: "Gemini 4 Neon" },
      { id: "shared-id", label: "Shared Model" },
    ];

    // Multi-model pool: Primary (codex/auto/gpt-6.2-sol), Candidate 2 (codex/auto/gpt-6.1-terra), Candidate 3 (antigravity/shared-id)
    const slots: MemberModelSpec[] = [
      {
        provider: "codex",
        model: "auto/gpt-6.2-sol",
        thinkingOptionId: "xhigh",
        modeId: "",
        features: { service_tier: "default" },
      },
      {
        provider: "codex",
        model: "auto/gpt-6.1-terra",
        thinkingOptionId: "high",
        modeId: "",
        features: {},
      },
      {
        provider: "antigravity",
        model: "shared-id",
        thinkingOptionId: "high",
        modeId: "",
        features: {},
      },
    ];

    // Editing Candidate 2 (index 1, same provider as Primary)
    const candidate2Items = buildModelPickerItems({
      selectableModels: codexModels,
      activeSlotModel: slots[1].model,
      activeSlotProvider: "  CODEX ",
      allSlots: slots,
      activeSlotIndex: 1,
      formatUnavailableLabel: formatUnavailable,
    });
    assert.deepEqual(candidate2Items, [
      {
        value: "auto/gpt-6.2-sol",
        label: "GPT-6.2 Sol",
        secondaryId: "auto/gpt-6.2-sol",
        isUnavailable: false,
        isSelected: false,
        occupiedBySlotIndex: 0,
      },
      {
        value: "auto/gpt-6.1-terra",
        label: "GPT-6.1 Terra",
        secondaryId: "auto/gpt-6.1-terra",
        isUnavailable: false,
        isSelected: true,
        occupiedBySlotIndex: null,
      },
      {
        // Same model ID exists on antigravity (slot 2), which is a different provider -> allowed to coexist
        value: "shared-id",
        label: "shared-id",
        secondaryId: null,
        isUnavailable: false,
        isSelected: false,
        occupiedBySlotIndex: null,
      },
    ]);

    // Editing Primary (index 0): Candidate 2 is marked occupied at index 1
    const primaryItems = buildModelPickerItems({
      selectableModels: codexModels,
      activeSlotModel: slots[0].model,
      activeSlotProvider: "codex",
      allSlots: slots,
      activeSlotIndex: 0,
      formatUnavailableLabel: formatUnavailable,
    });
    assert.equal(primaryItems[0].isSelected, true);
    assert.equal(primaryItems[0].occupiedBySlotIndex, null);
    assert.equal(primaryItems[1].isSelected, false);
    assert.equal(primaryItems[1].occupiedBySlotIndex, 1);

    // Editing Candidate 3 (index 2, cross-provider): model ID case-sensitivity & coexistence verified
    const candidate3Items = buildModelPickerItems({
      selectableModels: antigravityModels,
      activeSlotModel: slots[2].model,
      activeSlotProvider: "antigravity",
      allSlots: [
        { provider: "codex", model: "shared-id" },
        { provider: "antigravity", model: "SHARED-ID" },
        slots[2],
      ],
      activeSlotIndex: 2,
      formatUnavailableLabel: formatUnavailable,
    });
    const sharedItem = candidate3Items.find((item) => item.value === "shared-id");
    assert.deepEqual(sharedItem, {
      value: "shared-id",
      label: "Shared Model",
      secondaryId: "shared-id",
      isUnavailable: false,
      isSelected: true,
      occupiedBySlotIndex: null,
    });

    // Out-of-catalog saved model is prepended at top and marked isUnavailable
    const withUnavailable = buildModelPickerItems({
      selectableModels: codexModels,
      activeSlotModel: "legacy/gpt-5-custom",
      activeSlotProvider: "codex",
      allSlots: [
        { provider: "codex", model: "legacy/gpt-5-custom" },
        { provider: "codex", model: "auto/gpt-6.2-sol" },
      ],
      activeSlotIndex: 0,
      formatUnavailableLabel: formatUnavailable,
    });
    assert.equal(withUnavailable.length, 4);
    assert.deepEqual(withUnavailable[0], {
      value: "legacy/gpt-5-custom",
      label: "legacy/gpt-5-custom (Custom / Unavailable)",
      secondaryId: "legacy/gpt-5-custom",
      isUnavailable: true,
      isSelected: true,
      occupiedBySlotIndex: null,
    });
    assert.equal(withUnavailable[1].occupiedBySlotIndex, 1);

    // Blank / whitespace-only activeSlotModel does not synthesize an unavailable row
    const withBlankActive = buildModelPickerItems({
      selectableModels: codexModels,
      activeSlotModel: "   ",
      activeSlotProvider: "codex",
      allSlots: [{ provider: "codex", model: "" }],
      activeSlotIndex: 0,
      formatUnavailableLabel: formatUnavailable,
    });
    assert.equal(withBlankActive.length, 3);
    assert.equal(withBlankActive.some((item) => item.isUnavailable), false);
    assert.equal(withBlankActive.some((item) => item.isSelected), false);
  });

  it("shouldApplyModelPickerSelection protects current model config and blocks occupied slots", () => {
    // Re-selecting current model (including out-of-catalog custom model) returns false to preserve thinking/features
    assert.equal(
      shouldApplyModelPickerSelection(
        "legacy/gpt-5-custom",
        "legacy/gpt-5-custom",
        null,
      ),
      false,
    );
    assert.equal(
      shouldApplyModelPickerSelection(
        "auto/gpt-6.2-sol",
        "auto/gpt-6.2-sol",
        null,
      ),
      false,
    );

    // Clicking a model occupied by primary (0) or candidate (1+) returns false
    assert.equal(
      shouldApplyModelPickerSelection(
        "auto/gpt-6.1-terra",
        "auto/gpt-6.2-sol",
        0,
      ),
      false,
    );
    assert.equal(
      shouldApplyModelPickerSelection(
        "auto/gpt-6.2-sol",
        "auto/gpt-6.1-terra",
        1,
      ),
      false,
    );

    // Selecting a different unoccupied model returns true
    assert.equal(
      shouldApplyModelPickerSelection(
        "auto/gpt-6.1-terra",
        "auto/gpt-6.2-sol",
        null,
      ),
      true,
    );
  });

  it("filterModelPickerItems matches by label or full ID ignoring case and surrounding whitespace", () => {
    const items = buildModelPickerItems({
      selectableModels: [
        { id: "auto/gpt-6.2-sol", label: "GPT-6.2 Sol" },
        { id: "openrouter/anthropic/claude-sonnet-4", label: "Claude Sonnet 4" },
        { id: "gemini-4-neon", label: "Gemini 4 Neon" },
      ],
      activeSlotModel: "auto/gpt-6.2-sol",
      activeSlotProvider: "codex",
      allSlots: [{ provider: "codex", model: "auto/gpt-6.2-sol" }],
      activeSlotIndex: 0,
      formatUnavailableLabel: formatUnavailable,
    });

    assert.equal(filterModelPickerItems(items, "").length, 3);
    assert.equal(filterModelPickerItems(items, "   \t  ").length, 3);

    // Match by display label (case-insensitive + trimmed)
    const byLabel = filterModelPickerItems(items, "  sOnNeT 4  ");
    assert.deepEqual(
      byLabel.map((item) => item.value),
      ["openrouter/anthropic/claude-sonnet-4"],
    );

    // Match by full model ID route prefix while preserving original value
    const byId = filterModelPickerItems(items, "OPENROUTER/ANTHROPIC");
    assert.deepEqual(
      byId.map((item) => item.value),
      ["openrouter/anthropic/claude-sonnet-4"],
    );

    // Match by partial ID
    const byShortId = filterModelPickerItems(items, "gpt-6.2-sol");
    assert.deepEqual(
      byShortId.map((item) => item.value),
      ["auto/gpt-6.2-sol"],
    );

    // Zero matches returns empty array
    assert.deepEqual(filterModelPickerItems(items, "nonexistent-xyz"), []);
  });

  it("updates only the targeted candidate slot in a multi-model pool while preserving primary, sibling slots, and maxConcurrency: 4", () => {
    const codexCatalogModels = [
      {
        id: "auto/gpt-6.2-sol",
        label: "GPT-6.2 Sol",
        defaultThinkingOptionId: "high",
        thinkingOptions: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High" },
        ],
      },
      {
        id: "auto/gpt-6.1-terra",
        label: "GPT-6.1 Terra",
        defaultThinkingOptionId: "medium",
        thinkingOptions: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
      {
        id: "auto/gpt-6.2-mini",
        label: "GPT-6.2 Mini",
        defaultThinkingOptionId: "low",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
    ];

    const member = TeamMemberSchema.parse({
      id: "backend",
      roleId: "backend",
      name: "Backend Engineer",
      enabled: true,
      maxConcurrency: 4,
      provider: "codex",
      model: "auto/gpt-6.2-sol",
      thinkingOptionId: "xhigh",
      modeId: "full-access",
      features: { service_tier: "priority" },
      additionalModels: [
        {
          provider: "codex",
          model: "auto/gpt-6.1-terra",
          thinkingOptionId: "high",
          modeId: "auto",
          features: { service_tier: "default" },
        },
        {
          provider: "antigravity",
          model: "gemini-4-neon",
          thinkingOptionId: "xhigh",
          modeId: "plan",
          features: {},
        },
      ],
    });

    const slots: MemberModelSpec[] = [
      {
        provider: member.provider,
        model: member.model,
        thinkingOptionId: member.thinkingOptionId,
        modeId: member.modeId,
        features: { ...member.features },
      },
      ...member.additionalModels,
    ];

    // Inspect candidate 2 (slotIndex = 1)
    const pickerItems = buildModelPickerItems({
      selectableModels: codexCatalogModels,
      activeSlotModel: slots[1].model,
      activeSlotProvider: slots[1].provider,
      allSlots: slots,
      activeSlotIndex: 1,
      formatUnavailableLabel: formatUnavailable,
    });
    const primaryItem = pickerItems.find(
      (item) => item.value === "auto/gpt-6.2-sol",
    );
    const currentCandidateItem = pickerItems.find(
      (item) => item.value === "auto/gpt-6.1-terra",
    );
    const nextCandidateItem = pickerItems.find(
      (item) => item.value === "auto/gpt-6.2-mini",
    );
    assert.equal(primaryItem?.occupiedBySlotIndex, 0);
    assert.equal(currentCandidateItem?.isSelected, true);
    assert.equal(nextCandidateItem?.occupiedBySlotIndex, null);

    // Guard blocks primary (occupied) and current (no-op), allows new model
    assert.equal(
      shouldApplyModelPickerSelection(
        slots[1].model,
        primaryItem!.value,
        primaryItem!.occupiedBySlotIndex,
      ),
      false,
    );
    assert.equal(
      shouldApplyModelPickerSelection(
        slots[1].model,
        currentCandidateItem!.value,
        currentCandidateItem!.occupiedBySlotIndex,
      ),
      false,
    );
    assert.equal(
      shouldApplyModelPickerSelection(
        slots[1].model,
        nextCandidateItem!.value,
        nextCandidateItem!.occupiedBySlotIndex,
      ),
      true,
    );

    // Apply selection to candidate 2 (slotIndex = 1) and upsert into preset
    const updatedMember = updateMemberSlotModel(
      member,
      1,
      nextCandidateItem!.value,
      codexCatalogModels,
    );
    const updatedPreset = upsertMember(
      DEFAULT_TEAM_SETTINGS.presets[0],
      updatedMember,
    );
    const saved = updatedPreset.members.find((m) => m.id === "backend");
    assert.ok(saved);

    // Primary slot is completely untouched
    assert.equal(saved.provider, "codex");
    assert.equal(saved.model, "auto/gpt-6.2-sol");
    assert.equal(saved.thinkingOptionId, "xhigh");
    assert.equal(saved.modeId, "full-access");
    assert.deepEqual(saved.features, { service_tier: "priority" });

    // maxConcurrency: 4 is completely preserved
    assert.equal(saved.maxConcurrency, 4);

    // Only additionalModels[0] (candidate 2) changed model while keeping valid thinking ("high"), modeId, and features
    assert.equal(saved.additionalModels.length, 2);
    assert.deepEqual(saved.additionalModels[0], {
      provider: "codex",
      model: "auto/gpt-6.2-mini",
      thinkingOptionId: "high",
      modeId: "auto",
      features: { service_tier: "default" },
    });

    // Sibling candidate 3 (additionalModels[1]) is completely untouched
    assert.deepEqual(saved.additionalModels[1], {
      provider: "antigravity",
      model: "gemini-4-neon",
      thinkingOptionId: "xhigh",
      modeId: "plan",
      features: {},
    });

    // Also verify applyModelSelectionToSlot falls back to defaultThinkingOptionId when old thinking is unsupported
    const fallbackThinkingSlot = applyModelSelectionToSlot(
      {
        provider: "codex",
        model: "auto/gpt-6.2-sol",
        thinkingOptionId: "xhigh",
        modeId: "auto",
        features: { service_tier: "default" },
      },
      "auto/gpt-6.2-mini",
      codexCatalogModels,
    );
    assert.equal(fallbackThinkingSlot.model, "auto/gpt-6.2-mini");
    assert.equal(fallbackThinkingSlot.thinkingOptionId, "low");
    assert.deepEqual(fallbackThinkingSlot.features, { service_tier: "default" });
  });
});

describe("Freefall MCP toggle defaults and commander prompt preview", () => {
  it("defaults enableFreefallMcp to false and sets built-in qa maxConcurrency to 3 while keeping devops at 1", () => {
    assert.equal(DEFAULT_TEAM_SETTINGS.enableFreefallMcp, false);
    const fullstack = DEFAULT_TEAM_SETTINGS.presets[0];
    const qa = fullstack.members.find((member) => member.roleId === "qa");
    const devops = fullstack.members.find((member) => member.roleId === "devops");
    assert.equal(qa?.maxConcurrency, 3);
    assert.equal(devops?.maxConcurrency, 1);
  });

  it("toggles macOS Freefall MCP and multi-lane QA section in buildCommanderPrompt when hostPlatform is darwin", () => {
    const preset = DEFAULT_TEAM_SETTINGS.presets[0];
    const promptDefault = buildCommanderPrompt({ preset, hostPlatform: "darwin" });
    const promptOff = buildCommanderPrompt({
      preset,
      enableFreefallMcp: false,
      hostPlatform: "darwin",
    });
    const promptOn = buildCommanderPrompt({
      preset,
      enableFreefallMcp: true,
      hostPlatform: "darwin",
    });

    assert.equal(promptDefault, promptOff);
    assert.equal(promptOff.includes("### 桌面操作（Freefall MCP）"), false);
    assert.equal(promptOff.includes("Freefall MCP"), false);
    assert.equal(promptOff.includes("team_get_roster 桌面占用"), false);
    assert.equal(promptOff.includes("跨工作区占用"), false);
    assert.equal(promptOff.includes("bsk/Playwright"), false);
    assert.equal(promptOff.includes("xcrun simctl"), false);
    assert.equal(promptOff.includes("adb/Maestro/Appium"), false);
    assert.equal(promptOff.includes("maxDesktopConcurrency=1"), false);
    assert.equal(
      promptOff.includes("原生 Freefall / 独立浏览器 / iOS/Android 模拟器 / 模拟测试分别计分附证"),
      false,
    );

    assert.equal(promptOn.includes("### 桌面操作（Freefall MCP）"), true);
    assert.equal(promptOn.includes("team_get_roster 桌面占用"), true);
    assert.equal(promptOn.includes("只派 1 个 `qa`"), true);
    assert.equal(promptOn.includes("跨工作区占用时原QA排队"), true);
    assert.equal(promptOn.includes("`frontend`/`devops`按需只读隔离目标，忙时避让"), true);
    assert.equal(promptOn.includes("bsk/Playwright"), true);
    assert.equal(promptOn.includes("xcrun simctl"), true);
    assert.equal(promptOn.includes("adb/Maestro/Appium"), true);
    assert.equal(promptOn.includes("maxDesktopConcurrency=1"), true);
    assert.equal(
      promptOn.includes("原生 Freefall / 独立浏览器 / iOS/Android 模拟器 / 模拟测试分别计分附证"),
      true,
    );
  });

  it("adapts commander prompt desktop QA lanes dynamically for win32, linux, and other platforms and stays silent when disabled", () => {
    const preset = DEFAULT_TEAM_SETTINGS.presets[0];
    const enabledQa = { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true };
    const disabledQa = { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: false };

    // Disabled desktopQA injects zero desktop QA instructions across all host platforms
    for (const hostPlatform of ["darwin", "win32", "linux", "other"] as const) {
      const offPrompt = buildCommanderPrompt({
        preset,
        enableFreefallMcp: true,
        desktopQA: disabledQa,
        hostPlatform,
      });
      assert.equal(offPrompt.includes("### 桌面操作（"), false, `Expected no desktop QA header on ${hostPlatform}`);
      assert.equal(offPrompt.includes("team_get_roster 桌面占用"), false, `Expected no roster lock hint on ${hostPlatform}`);
      assert.equal(offPrompt.includes("bsk/Playwright"), false, `Expected no web lane hint on ${hostPlatform}`);
      assert.equal(offPrompt.includes("maxDesktopConcurrency=1"), false, `Expected no concurrency lock hint on ${hostPlatform}`);
    }

    // Windows (win32)
    const winPrompt = buildCommanderPrompt({
      preset,
      desktopQA: enabledQa,
      hostPlatform: "win32",
    });
    assert.equal(winPrompt.includes("### 桌面操作（Windows）"), true);
    assert.equal(winPrompt.includes("WinAppDriver"), true);
    assert.equal(winPrompt.includes("adb"), true);
    assert.equal(winPrompt.includes("bsk/Playwright"), true);
    assert.equal(winPrompt.includes("maxDesktopConcurrency=1"), true);
    assert.equal(
      winPrompt.includes("本机不支持 iOS 模拟器（xcrun simctl）与 macOS 专属 Freefall"),
      true,
    );
    assert.equal(
      winPrompt.includes("Windows 桌面自动化 / 独立浏览器 / Android 模拟器 / 模拟测试分别计分附证"),
      true,
    );

    // Linux (linux)
    const linuxPrompt = buildCommanderPrompt({
      preset,
      desktopQA: enabledQa,
      hostPlatform: "linux",
    });
    assert.equal(linuxPrompt.includes("### 桌面操作（Linux）"), true);
    assert.equal(linuxPrompt.includes("AT-SPI"), true);
    assert.equal(linuxPrompt.includes("Xvfb"), true);
    assert.equal(linuxPrompt.includes("adb"), true);
    assert.equal(linuxPrompt.includes("bsk/Playwright"), true);
    assert.equal(linuxPrompt.includes("maxDesktopConcurrency=1"), true);
    assert.equal(
      linuxPrompt.includes("本机不支持 iOS 模拟器（xcrun simctl）与 macOS 专属 Freefall"),
      true,
    );
    assert.equal(
      linuxPrompt.includes("Linux 桌面自动化 / 独立浏览器 / Android 模拟器 / 模拟测试分别计分附证"),
      true,
    );

    // Generic / offline fallback (other)
    const otherPrompt = buildCommanderPrompt({
      preset,
      desktopQA: enabledQa,
      hostPlatform: "other",
    });
    assert.equal(otherPrompt.includes("### 桌面操作（通用）"), true);
    assert.equal(otherPrompt.includes("按宿主机 OS 动态适配"), true);
    assert.equal(otherPrompt.includes("bsk/Playwright"), true);
    assert.equal(otherPrompt.includes("maxDesktopConcurrency=1"), true);
    assert.equal(
      otherPrompt.includes("宿主机桌面自动化 / 独立浏览器 / 移动模拟器 / 模拟测试分别计分附证"),
      true,
    );
  });

  it("collaborates via resolveDesktopQaSettings/applyDesktopQaPatch and syncs commander/subagent prompts with desktopQA strategy on darwin", () => {
    const preset = DEFAULT_TEAM_SETTINGS.presets[0];

    // Defaults start disabled with hybrid strategy and standard wait timings
    assert.deepEqual(DEFAULT_TEAM_SETTINGS.desktopQA, DEFAULT_DESKTOP_QA_SETTINGS);
    assert.equal(DEFAULT_TEAM_SETTINGS.desktopQA.enabled, false);
    assert.equal(DEFAULT_TEAM_SETTINGS.desktopQA.strategy, "hybrid");
    assert.equal(DEFAULT_TEAM_SETTINGS.desktopQA.settleMs, 350);
    assert.equal(DEFAULT_TEAM_SETTINGS.desktopQA.framePollMs, 80);
    assert.equal(DEFAULT_TEAM_SETTINGS.desktopQA.frameTimeoutMs, 3000);
    assert.equal(DEFAULT_TEAM_SETTINGS.desktopQA.maxStepRetries, 1);

    // Legacy enableFreefallMcp=true resolves cleanly when desktopQA is omitted
    const fromLegacy = resolveDesktopQaSettings({ enableFreefallMcp: true });
    assert.equal(fromLegacy.enabled, true);
    assert.equal(fromLegacy.strategy, "hybrid");

    // Sequential patches preserve sibling fields and keep enableFreefallMcp mirrored
    const step1 = applyDesktopQaPatch(DEFAULT_TEAM_SETTINGS, {
      enabled: true,
      strategy: "fast",
      settleMs: 600,
    });
    assert.equal(step1.enableFreefallMcp, true);
    assert.equal(step1.desktopQA.enabled, true);
    assert.equal(step1.desktopQA.strategy, "fast");
    assert.equal(step1.desktopQA.settleMs, 600);
    assert.equal(step1.desktopQA.frameTimeoutMs, 3000);

    const step2 = applyDesktopQaPatch(step1, {
      strategy: "explore",
      reuseWorkflows: false,
    });
    assert.equal(step2.enableFreefallMcp, true);
    assert.equal(step2.desktopQA.strategy, "explore");
    assert.equal(step2.desktopQA.settleMs, 600);
    assert.equal(step2.desktopQA.reuseWorkflows, false);

    const step3 = applyDesktopQaPatch(step2, { enabled: false });
    assert.equal(step3.enableFreefallMcp, false);
    assert.equal(step3.desktopQA.enabled, false);
    assert.equal(step3.desktopQA.strategy, "explore");
    assert.equal(step3.desktopQA.settleMs, 600);

    // Invalid bounds (frameTimeoutMs <= settleMs) throw during validation
    assert.throws(() =>
      applyDesktopQaPatch(step1, { settleMs: 1200, frameTimeoutMs: 1000 }),
    );

    // Explicit desktopQA.enabled=false suppresses prompt even if enableFreefallMcp=true is passed
    const suppressedPrompt = buildCommanderPrompt({
      preset,
      enableFreefallMcp: true,
      desktopQA: resolveDesktopQaSettings(step3),
      hostPlatform: "darwin",
    });
    assert.equal(suppressedPrompt.includes("### 桌面操作（Freefall MCP）"), false);
    assert.equal(suppressedPrompt.includes("bsk/Playwright"), false);
    assert.equal(suppressedPrompt.includes("xcrun simctl"), false);
    assert.equal(suppressedPrompt.includes("maxDesktopConcurrency=1"), false);
    assert.equal(
      suppressedPrompt.includes("原生 Freefall / 独立浏览器 / iOS/Android 模拟器 / 模拟测试分别计分附证"),
      false,
    );

    // Commander prompt reflects desktopQA.strategy dynamically along with macOS multi-lane QA guidance
    const hybridPrompt = buildCommanderPrompt({
      preset,
      desktopQA: { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true, strategy: "hybrid" },
      hostPlatform: "darwin",
    });
    const fastPrompt = buildCommanderPrompt({
      preset,
      desktopQA: { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true, strategy: "fast" },
      hostPlatform: "darwin",
    });
    const explorePrompt = buildCommanderPrompt({
      preset,
      desktopQA: { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true, strategy: "explore" },
      hostPlatform: "darwin",
    });
    assert.equal(hybridPrompt.includes("按hybrid自动降级"), true);
    assert.equal(hybridPrompt.includes("bsk/Playwright"), true);
    assert.equal(hybridPrompt.includes("xcrun simctl"), true);
    assert.equal(hybridPrompt.includes("adb/Maestro/Appium"), true);
    assert.equal(hybridPrompt.includes("maxDesktopConcurrency=1"), true);
    assert.equal(
      hybridPrompt.includes("原生 Freefall / 独立浏览器 / iOS/Android 模拟器 / 模拟测试分别计分附证"),
      true,
    );
    assert.equal(fastPrompt.includes("按fast自动降级"), true);
    assert.equal(explorePrompt.includes("按explore自动降级"), true);

    // Subagent QA role prompt reflects strategy and settleMs on darwin
    const qaMember = preset.members.find((member) => member.roleId === "qa");
    assert.ok(qaMember);
    const qaPrompt = buildSubagentRolePrompt({
      preset,
      member: qaMember,
      desktopQA: resolveDesktopQaSettings(step1),
      hostPlatform: "darwin",
    });
    assert.equal(qaPrompt.includes("策略 fast，settleMs=600"), true);
  });
});

describe("v0.9.0 stale subagent auto-archive defaults and toast classification", () => {
  it("defaults autoArchiveStaleSubagents to true in DEFAULT_TEAM_SETTINGS", () => {
    assert.equal(DEFAULT_TEAM_SETTINGS.autoArchiveStaleSubagents, true);
  });

  it("classifies archiveStaleSubagentsRpc outcomes cleanly for success, no-op, partial error, and failure", () => {
    assert.deepEqual(
      classifyArchiveStaleOutcome({
        ok: true,
        archivedCount: 3,
        keptWarmCount: 2,
        skippedBusyCount: 1,
        skippedWorktreeCount: 1,
        failedCount: 0,
        error: null,
      }),
      {
        variant: "success",
        kind: "archived",
        archivedCount: 3,
        keptWarmCount: 2,
        skippedBusyCount: 1,
        skippedWorktreeCount: 1,
      },
    );

    assert.deepEqual(
      classifyArchiveStaleOutcome({
        ok: true,
        archivedCount: 0,
        keptWarmCount: 2,
        skippedBusyCount: 0,
        skippedWorktreeCount: 1,
        failedCount: 0,
        error: null,
      }),
      {
        variant: "info",
        kind: "none",
        keptWarmCount: 2,
        skippedBusyCount: 0,
        skippedWorktreeCount: 1,
      },
    );

    assert.deepEqual(
      classifyArchiveStaleOutcome({
        ok: false,
        archivedCount: 2,
        keptWarmCount: 1,
        skippedBusyCount: 0,
        skippedWorktreeCount: 0,
        failedCount: 1,
        error: "archive failed",
      }),
      {
        variant: "error",
        kind: "partial",
        archivedCount: 2,
        failedCount: 1,
        error: "archive failed",
      },
    );

    assert.deepEqual(
      classifyArchiveStaleOutcome({
        ok: false,
        archivedCount: 0,
        keptWarmCount: 0,
        skippedBusyCount: 0,
        skippedWorktreeCount: 0,
        failedCount: 0,
        error: "host offline",
      }),
      {
        variant: "error",
        kind: "failed",
        archivedCount: 0,
        failedCount: 0,
        error: "host offline",
      },
    );
  });
});

function loadDesktopQaSettingsHelpers(): Pick<
  typeof DesktopQaSettingsModule,
  | "classifyDesktopQaGeminiStatus"
  | "classifyDesktopQaLockHolder"
  | "formatDesktopQaDuration"
  | "formatDesktopQaPercent"
  | "parseNonNegativeInt"
  | "summarizeDesktopQaStatusView"
  | "validateDesktopQaNumericDrafts"
> {
  const renderer = createRenderer();
  Object.assign(renderer.modules, { "../shared/desktop-qa-settings.ts": desktopQaSettingsShared });
  return renderer.load("desktop-qa-settings.tsx");
}

describe("v0.10.0 desktopQA options, settings-store persistence, and status diagnostics helpers", () => {
  it("resolves and patches v0.10.0 desktopQA options while preserving v0.9 wire compatibility", () => {
    const defaults = resolveDesktopQaSettings({});
    assert.equal(defaults.planner, "inherit");
    assert.equal(defaults.decider, "inherit");
    assert.equal(defaults.requireOutcomeCheck, true);
    assert.equal(defaults.requireVisualVerification, true);
    assert.equal(defaults.allowLocalRecovery, true);

    // Patching v0.9-only fields does not invent desktopQAOptions
    const v09Patched = applyDesktopQaPatch(DEFAULT_TEAM_SETTINGS, {
      enabled: true,
      strategy: "fast",
      settleMs: 500,
    });
    assert.equal(Object.hasOwn(v09Patched, "desktopQAOptions"), false);
    assert.equal(v09Patched.desktopQA.strategy, "fast");
    assert.equal(v09Patched.enableFreefallMcp, true);

    // Patching v0.10.0 options keeps v0.9 wire placeholders on desktopQA and persists desktopQAOptions
    const v010Patched = applyDesktopQaPatch(v09Patched, {
      planner: "ollama:codex/gpt-6.1-terra",
      decider: "gemini:gemini-decision-2",
      requireOutcomeCheck: false,
      requireVisualVerification: false,
      allowLocalRecovery: false,
    });
    assert.equal(v010Patched.desktopQA.planner, "inherit");
    assert.equal(v010Patched.desktopQA.decider, "inherit");
    assert.deepEqual(v010Patched.desktopQAOptions, {
      planner: "ollama:codex/gpt-6.1-terra",
      decider: "gemini:gemini-decision-2",
      requireOutcomeCheck: false,
      requireVisualVerification: false,
      allowLocalRecovery: false,
    });

    const resolved = resolveDesktopQaSettings(v010Patched);
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.strategy, "fast");
    assert.equal(resolved.settleMs, 500);
    assert.equal(resolved.planner, "ollama:codex/gpt-6.1-terra");
    assert.equal(resolved.decider, "gemini:gemini-decision-2");
    assert.equal(resolved.requireOutcomeCheck, false);
    assert.equal(resolved.requireVisualVerification, false);
    assert.equal(resolved.allowLocalRecovery, false);

    // Subsequent v0.9-only patch preserves existing desktopQAOptions untouched
    const followUp = applyDesktopQaPatch(v010Patched, { strategy: "hybrid" });
    assert.equal(followUp.desktopQA.strategy, "hybrid");
    assert.deepEqual(followUp.desktopQAOptions, v010Patched.desktopQAOptions);
  });

  it("retains and writes desktopQAOptions through client/settings-store without inventing it for v0.9 patches", async () => {
    let serverRevision = "rev-1";
    let serverValues: TeamSettingsValues = { ...DEFAULT_TEAM_SETTINGS };
    const writtenPayloads: TeamSettingsValues[] = [];

    const client = {
      rpc: (async (
        contract: { readonly name: string },
        input: unknown,
      ): Promise<unknown> => {
        if (contract.name === "settings.team.read") {
          return {
            status: "ready",
            revision: serverRevision,
            values: serverValues,
          };
        }
        if (contract.name === "settings.team.write") {
          const req = input as { revision: string; values: TeamSettingsValues };
          writtenPayloads.push(req.values);
          serverRevision = `rev-${writtenPayloads.length + 1}`;
          serverValues = req.values;
          return {
            status: "saved",
            revision: serverRevision,
            values: serverValues,
          };
        }
        throw new Error(`Unexpected RPC: ${contract.name}`);
      }) as PluginClientContext["rpc"],
      openSettings: () => {},
    } as unknown as PluginClientContext;

    const unbind = bindSettingsStore(client);
    try {
      await refreshTeamSettings();

      // 1. v0.9-only patch must not invent desktopQAOptions
      assert.equal(
        await patchTeamSettings({ desktopQA: { enabled: true, strategy: "fast" } }),
        true,
      );
      assert.equal(writtenPayloads.length, 1);
      assert.equal(Object.hasOwn(writtenPayloads[0], "desktopQAOptions"), false);
      assert.equal(writtenPayloads[0].enableFreefallMcp, true);

      // 2. Patching v0.10.0 options via desktopQA writes desktopQAOptions alongside desktopQA & enableFreefallMcp
      assert.equal(
        await patchTeamSettings({
          desktopQA: {
            decider: "gemini:gemini-decision-2",
            requireOutcomeCheck: false,
          },
        }),
        true,
      );
      assert.equal(writtenPayloads.length, 2);
      assert.equal(writtenPayloads[1].desktopQA.decider, "inherit");
      assert.equal(writtenPayloads[1].enableFreefallMcp, true);
      assert.deepEqual(writtenPayloads[1].desktopQAOptions, {
        planner: "inherit",
        decider: "gemini:gemini-decision-2",
        requireOutcomeCheck: false,
        requireVisualVerification: true,
        allowLocalRecovery: true,
      });

      // 3. Subsequent v0.9 field patch retains desktopQAOptions
      assert.equal(
        await patchTeamSettings({ desktopQA: { strategy: "hybrid" } }),
        true,
      );
      assert.equal(writtenPayloads.length, 3);
      assert.equal(writtenPayloads[2].desktopQA.strategy, "hybrid");
      assert.deepEqual(writtenPayloads[2].desktopQAOptions, {
        planner: "inherit",
        decider: "gemini:gemini-decision-2",
        requireOutcomeCheck: false,
        requireVisualVerification: true,
        allowLocalRecovery: true,
      });

      // 4. Partial desktopQAOptions patch merges cleanly without clobbering sibling options
      assert.equal(
        await patchTeamSettings({
          desktopQAOptions: {
            planner: "openai-compatible:codex/gpt-6.1-terra",
            allowLocalRecovery: false,
          },
        }),
        true,
      );
      assert.equal(writtenPayloads.length, 4);
      assert.deepEqual(getSettingsStoreSnapshot().values.desktopQAOptions, {
        planner: "openai-compatible:codex/gpt-6.1-terra",
        decider: "gemini:gemini-decision-2",
        requireOutcomeCheck: false,
        requireVisualVerification: true,
        allowLocalRecovery: false,
      });
    } finally {
      unbind();
    }
  });

  it("validates numeric drafts against v0.10.0 resolved settings and maps status, lock, Gemini, and metrics views accurately", () => {
    const helpers = loadDesktopQaSettingsHelpers();

    // Numeric validation works cleanly with non-inherit v0.10.0 decider/planner options
    const v010Resolved = resolveDesktopQaSettings({
      desktopQA: { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true },
      desktopQAOptions: {
        planner: "ollama:codex/gpt-6.1-terra",
        decider: "gemini:gemini-decision-2",
        requireOutcomeCheck: false,
        requireVisualVerification: true,
        allowLocalRecovery: true,
      },
    });
    const validRes = helpers.validateDesktopQaNumericDrafts(
      {
        settleMs: "450",
        framePollMs: "75",
        frameTimeoutMs: "4500",
        maxStepRetries: "0",
      },
      v010Resolved,
    );
    assert.deepEqual(validRes.errors, {});
    assert.deepEqual(validRes.parsed, {
      settleMs: 450,
      framePollMs: 75,
      frameTimeoutMs: 4500,
      maxStepRetries: 0,
    });
    assert.equal(
      ResolvedDesktopQaSettingsSchema.safeParse({
        ...v010Resolved,
        ...DesktopQaSettingsPatchSchema.parse(validRes.parsed),
      }).success,
      true,
    );

    const invalidRes = helpers.validateDesktopQaNumericDrafts(
      {
        settleMs: "1500",
        framePollMs: "20",
        frameTimeoutMs: "1000",
        maxStepRetries: "3",
      },
      v010Resolved,
    );
    assert.deepEqual(invalidRes.errors.framePollMs, { kind: "range", min: 50, max: 100 });
    assert.deepEqual(invalidRes.errors.maxStepRetries, { kind: "range", min: 0, max: 1 });
    assert.deepEqual(invalidRes.errors.settleMs, {
      kind: "settle-gte-timeout",
      frameTimeoutMs: 1000,
    });
    assert.deepEqual(invalidRes.errors.frameTimeoutMs, {
      kind: "timeout-lte-settle",
      settleMs: 1500,
    });

    // Formatting & classification helpers
    assert.equal(helpers.formatDesktopQaDuration(null), null);
    assert.equal(helpers.formatDesktopQaDuration(350), "350 ms");
    assert.equal(helpers.formatDesktopQaDuration(2450), "2.5 s");
    assert.equal(helpers.formatDesktopQaDuration(65000), "1m 5s");
    assert.equal(helpers.formatDesktopQaPercent(null), null);
    assert.equal(helpers.formatDesktopQaPercent(0.925), "92.5%");
    assert.equal(helpers.formatDesktopQaPercent(1), "100%");

    assert.equal(
      helpers.classifyDesktopQaGeminiStatus({
        geminiConfigured: false,
        geminiAuthorized: false,
      }),
      "not-configured",
    );
    assert.equal(
      helpers.classifyDesktopQaGeminiStatus({
        geminiConfigured: true,
        geminiAuthorized: false,
      }),
      "pending-auth",
    );
    assert.equal(
      helpers.classifyDesktopQaGeminiStatus({
        geminiConfigured: true,
        geminiAuthorized: true,
      }),
      "ready",
    );

    assert.equal(
      helpers.classifyDesktopQaLockHolder({
        state: "idle",
        queueLength: 0,
        ownedByCurrentTeam: false,
        occupiedByOtherWorkspace: false,
        waitMs: null,
      }),
      "idle",
    );
    assert.equal(
      helpers.classifyDesktopQaLockHolder({
        state: "held",
        queueLength: 1,
        ownedByCurrentTeam: true,
        occupiedByOtherWorkspace: false,
        waitMs: 500,
      }),
      "current-team",
    );
    assert.equal(
      helpers.classifyDesktopQaLockHolder({
        state: "held",
        queueLength: 2,
        ownedByCurrentTeam: false,
        occupiedByOtherWorkspace: true,
        waitMs: 2500,
      }),
      "other-workspace",
    );
    assert.equal(
      helpers.classifyDesktopQaLockHolder({
        state: "waiting-external",
        queueLength: 1,
        ownedByCurrentTeam: false,
        occupiedByOtherWorkspace: false,
        waitMs: 1200,
      }),
      "external-busy",
    );
    assert.equal(
      helpers.classifyDesktopQaLockHolder({
        state: "recovering",
        queueLength: 0,
        ownedByCurrentTeam: false,
        occupiedByOtherWorkspace: false,
        waitMs: null,
      }),
      "recovering",
    );

    // Status summary when disabled or absent
    assert.deepEqual(helpers.summarizeDesktopQaStatusView(null), {
      available: false,
    });
    assert.deepEqual(helpers.summarizeDesktopQaStatusView({ enabled: false }), {
      available: false,
    });

    // Status summary when enabled without metrics & Gemini unconfigured (Luna unaffected)
    const noMetricsStatus: DesktopQaStatusOutput = {
      enabled: true,
      health: {
        checkedAt: 1700000000000,
        ageMs: 120,
        platform: "darwin",
        source: "live",
        installed: true,
        appVersion: "0.3.0",
        build: "42",
        freefallRunning: true,
        brainOnline: true,
        clientConnected: true,
        mcpAvailable: true,
        routeVerified: true,
        mode: "background",
        screenRecording: "granted",
        accessibility: "granted",
        microphone: "denied",
        talkShortcut: "conflict",
        diagnosticFreshness: "recent",
        privateBinding: "verified",
        targetVerified: true,
        frameAvailable: true,
        configuredPlanner: "inherit",
        runningPlanner: "ollama:codex/gpt-6.1-terra",
        configuredDecider: "inherit",
        runningDecider: "openai:gpt-6-luna",
        decisionBackend: "openai:gpt-6-luna",
        geminiConfigured: false,
        geminiAuthorized: false,
        axCapabilities: {
          axTrusted: true,
          semanticTreeAvailable: true,
          targetValidated: true,
          coordinateMappingAvailable: true,
          freefallElementTableAvailable: false,
          fastExecutionAvailable: false,
          failureReason: "ax-table-unavailable",
        },
        axAdapterAvailable: false,
        blockedReason: null,
      },
      metrics: null,
      lock: {
        state: "held",
        queueLength: 2,
        ownedByCurrentTeam: false,
        occupiedByOtherWorkspace: true,
        waitMs: 2500,
      },
    };
    const noMetricsView = helpers.summarizeDesktopQaStatusView(noMetricsStatus);
    assert.equal(noMetricsView.available, true);
    if (noMetricsView.available) {
      assert.equal(noMetricsView.versionLabel, "v0.3.0 (42)");
      assert.equal(noMetricsView.models.geminiStatus, "not-configured");
      assert.equal(noMetricsView.models.effectiveDecider, "openai:gpt-6-luna");
      assert.equal(noMetricsView.ax.available, false);
      assert.equal(noMetricsView.ax.failureReason, "ax-table-unavailable");
      assert.equal(noMetricsView.lock.holder, "other-workspace");
      assert.equal(noMetricsView.lock.waitFormatted, "2.5 s");
      assert.equal(noMetricsView.metrics.hasData, false);
      assert.equal(noMetricsView.metrics.sampleCount, 0);
    }

    // Status summary with real metrics
    const withMetricsStatus: DesktopQaStatusOutput = {
      ...noMetricsStatus,
      metrics: {
        sampleCount: 12,
        successRate: 0.9167,
        firstAttemptPassRate: 0.75,
        p50Ms: 920,
        p95Ms: 2800,
        operationToVisibleP50Ms: 310,
        lastDurationMs: 1450,
        lastFailureReason: null,
        lastTaskOutcome: "completed",
        lastVerificationResult: "passed",
      },
    };
    const withMetricsView = helpers.summarizeDesktopQaStatusView(withMetricsStatus);
    assert.equal(withMetricsView.available, true);
    if (withMetricsView.available) {
      assert.equal(withMetricsView.metrics.hasData, true);
      assert.equal(withMetricsView.metrics.sampleCount, 12);
      assert.equal(withMetricsView.metrics.lastDurationFormatted, "1.5 s");
      assert.equal(withMetricsView.metrics.p50Formatted, "920 ms");
      assert.equal(withMetricsView.metrics.p95Formatted, "2.8 s");
      assert.equal(
        withMetricsView.metrics.operationToVisibleP50Formatted,
        "310 ms",
      );
      assert.equal(withMetricsView.metrics.successRateFormatted, "91.7%");
      assert.equal(
        withMetricsView.metrics.firstAttemptPassRateFormatted,
        "75%",
      );
      assert.equal(withMetricsView.metrics.lastTaskOutcome, "completed");
      assert.equal(withMetricsView.metrics.lastVerificationResult, "passed");
      assert.equal(withMetricsView.metrics.lastFailureReason, null);
    }
  });
});

describe("v0.11.0 Wave 2B layout, tab, and commander auto-rename view-model helpers", () => {
  it("classifies responsive width tiers and desktop QA tab fetch gating", () => {
    assert.equal(DEFAULT_SETTINGS_TAB, "orchestration");
    assert.equal(classifyResponsiveWidth(820, false), "wide");
    assert.equal(classifyResponsiveWidth(720, true), "wide");
    assert.equal(classifyResponsiveWidth(640, false), "medium");
    assert.equal(classifyResponsiveWidth(480, true), "medium");
    assert.equal(classifyResponsiveWidth(479, false), "narrow");
    assert.equal(classifyResponsiveWidth(null, true), "narrow");
    assert.equal(classifyResponsiveWidth(null, false), "wide");

    // Lazy RPC gating: only fetch when enabled AND on desktop-qa tab
    assert.equal(shouldFetchDesktopQaStatus(false, "desktop-qa"), false);
    assert.equal(shouldFetchDesktopQaStatus(true, "orchestration"), false);
    assert.equal(shouldFetchDesktopQaStatus(true, "general"), false);
    assert.equal(shouldFetchDesktopQaStatus(true, "desktop-qa"), true);

    assert.equal(
      classifyDesktopQaTabIndicator(false, null, null, "inherit"),
      "off",
    );
    assert.equal(
      classifyDesktopQaTabIndicator(true, null, null, "inherit"),
      "ok",
    );
    assert.equal(
      classifyDesktopQaTabIndicator(true, null, "rpc timeout", "inherit"),
      "error",
    );
    assert.equal(
      classifyDesktopQaTabIndicator(
        true,
        {
          enabled: true,
          health: {
            checkedAt: 1700000000000,
            ageMs: 120,
            platform: "darwin",
            source: "live",
            installed: true,
            appVersion: "0.3.0",
            build: "42",
            freefallRunning: true,
            brainOnline: true,
            clientConnected: true,
            mcpAvailable: true,
            routeVerified: true,
            mode: "background",
            screenRecording: "granted",
            accessibility: "granted",
            microphone: "unknown",
            talkShortcut: "unknown",
            diagnosticFreshness: "recent",
            privateBinding: "verified",
            targetVerified: true,
            frameAvailable: true,
            configuredPlanner: "inherit",
            runningPlanner: "ollama:codex/gpt-6.1-terra",
            configuredDecider: "gemini:gemini-decision-2",
            runningDecider: "openai:gpt-6-luna",
            decisionBackend: "openai:gpt-6-luna",
            geminiConfigured: false,
            geminiAuthorized: false,
            axCapabilities: {
              axTrusted: true,
              semanticTreeAvailable: true,
              targetValidated: true,
              coordinateMappingAvailable: true,
              freefallElementTableAvailable: true,
              fastExecutionAvailable: true,
              failureReason: null,
            },
            axAdapterAvailable: true,
            blockedReason: null,
          },
          lock: {
            state: "idle",
            queueLength: 0,
            ownedByCurrentTeam: false,
            occupiedByOtherWorkspace: false,
            waitMs: 0,
          },
          metrics: null,
        },
        null,
        "gemini:gemini-decision-2",
      ),
      "warning",
    );
  });

  it("splits preset members and summarizes compact model pools", () => {
    const preset = DEFAULT_TEAM_SETTINGS.presets[0]!;
    const { core, onDemand } = splitPresetMembers(preset.members);
    assert.ok(core.length > 0);
    assert.ok(onDemand.length > 0);
    assert.equal(core.every((m) => m.enabled), true);
    assert.equal(onDemand.every((m) => !m.enabled), true);

    const summary = getCompactMemberPoolSummary([
      { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "xhigh", modeId: "" },
      { provider: "antigravity", model: "gemini-4-carbon", thinkingOptionId: "high", modeId: "" },
      { provider: "claude", model: "claude-sonnet", thinkingOptionId: "", modeId: "" },
    ]);
    assert.equal(summary.primarySpec?.provider, "codex");
    assert.equal(summary.extraCount, 2);
    assert.deepEqual(getCompactMemberPoolSummary([]), {
      primarySpec: null,
      extraCount: 0,
    });
  });

  it("enforces strict visibility and state transitions for commander session auto-rename UI", () => {
    const activeSummary = {
      status: "active" as const,
      capabilityAvailable: true,
      capabilityReason: null,
      managedTitle: "Wave 2B",
      currentTitle: "Wave 2B",
    };

    // Hidden in TeamWorkspacePanel (no explicit agentId) — never falls back to activeCommanderId
    assert.equal(
      deriveSessionTitlePanelView({
        agentId: undefined,
        isCommanderSession: true,
        agentStatus: "idle",
        effectiveEnabled: true,
        summary: activeSummary,
      }).visible,
      false,
    );
    // Hidden in subagent sessions
    assert.equal(
      deriveSessionTitlePanelView({
        agentId: "subagent-1",
        isCommanderSession: false,
        agentStatus: "idle",
        effectiveEnabled: true,
        summary: activeSummary,
      }).visible,
      false,
    );
    // Hidden in closed sessions
    assert.equal(
      deriveSessionTitlePanelView({
        agentId: "cmd-1",
        isCommanderSession: true,
        agentStatus: "closed",
        effectiveEnabled: true,
        summary: activeSummary,
      }).visible,
      false,
    );
    // Hidden when team mode is effectively disabled
    assert.equal(
      deriveSessionTitlePanelView({
        agentId: "cmd-1",
        isCommanderSession: true,
        agentStatus: "idle",
        effectiveEnabled: false,
        summary: activeSummary,
      }).visible,
      false,
    );

    // Disabled + CLI unavailable -> cannot enable, cannot disable
    const disabledNoCli = deriveSessionTitlePanelView({
      agentId: "cmd-1",
      isCommanderSession: true,
      agentStatus: "idle",
      effectiveEnabled: true,
      summary: {
        status: "disabled",
        capabilityAvailable: false,
        capabilityReason: "cli-unavailable",
        managedTitle: null,
        currentTitle: "Initial",
      },
    });
    assert.equal(disabledNoCli.visible, true);
    assert.equal(disabledNoCli.canEnable, false);
    assert.equal(disabledNoCli.canDisable, false);
    assert.equal(disabledNoCli.capabilityReason, "cli-unavailable");

    // Active + CLI unavailable -> MUST still allow disabling authorization
    const activeNoCli = deriveSessionTitlePanelView({
      agentId: "cmd-1",
      isCommanderSession: true,
      agentStatus: "idle",
      effectiveEnabled: true,
      summary: {
        status: "active",
        capabilityAvailable: false,
        capabilityReason: "host-mismatch",
        managedTitle: "Wave 2B",
        currentTitle: "Wave 2B",
      },
    });
    assert.equal(activeNoCli.visible, true);
    assert.equal(activeNoCli.canEnable, false);
    assert.equal(activeNoCli.canDisable, true);

    // Paused external + CLI unavailable -> reauthorize disabled, disable ALWAYS allowed
    const pausedNoCli = deriveSessionTitlePanelView({
      agentId: "cmd-1",
      isCommanderSession: true,
      agentStatus: "running",
      effectiveEnabled: true,
      summary: {
        status: "paused_external",
        capabilityAvailable: false,
        capabilityReason: "cli-unavailable",
        managedTitle: "Wave 2B",
        currentTitle: "Manual Title",
      },
    });
    assert.equal(pausedNoCli.visible, true);
    assert.equal(pausedNoCli.status, "paused_external");
    assert.equal(pausedNoCli.canEnable, false);
    assert.equal(pausedNoCli.canDisable, true);

    // Paused external + CLI available -> both reauthorize and disable allowed
    const pausedReady = deriveSessionTitlePanelView({
      agentId: "cmd-1",
      isCommanderSession: true,
      agentStatus: "idle",
      effectiveEnabled: true,
      summary: {
        status: "paused_external",
        capabilityAvailable: true,
        capabilityReason: null,
        managedTitle: "Wave 2B",
        currentTitle: "Manual Title",
      },
    });
    assert.equal(pausedReady.canEnable, true);
    assert.equal(pausedReady.canDisable, true);
  });

  it("classifies setSessionTitleManagement mutation feedback and session mode segments", () => {
    assert.equal(deriveSessionModeSegment(null), "auto");
    assert.equal(deriveSessionModeSegment(undefined), "auto");
    assert.equal(deriveSessionModeSegment(true), "on");
    assert.equal(deriveSessionModeSegment(false), "off");

    assert.deepEqual(
      classifySessionTitleMutationFeedback(true, {
        ok: true,
        reloaded: true,
        reloadRequired: false,
        error: null,
      }),
      { kind: "enabled-reloaded", variant: "success", error: null },
    );
    assert.deepEqual(
      classifySessionTitleMutationFeedback(true, {
        ok: true,
        reloaded: false,
        reloadRequired: true,
        error: null,
      }),
      { kind: "enabled-pending-reload", variant: "info", error: null },
    );
    assert.deepEqual(
      classifySessionTitleMutationFeedback(false, {
        ok: true,
        reloaded: true,
        reloadRequired: false,
        error: null,
      }),
      { kind: "disabled-reloaded", variant: "success", error: null },
    );
    assert.deepEqual(
      classifySessionTitleMutationFeedback(false, {
        ok: true,
        reloaded: false,
        reloadRequired: true,
        error: null,
      }),
      { kind: "disabled-pending-reload", variant: "info", error: null },
    );
    assert.deepEqual(
      classifySessionTitleMutationFeedback(true, {
        ok: false,
        reloaded: false,
        reloadRequired: false,
        error: "CLI unavailable",
      }),
      { kind: "error", variant: "error", error: "CLI unavailable" },
    );
  });

  it("tracks title and managedTitle changes in panel agent group keys and display signatures", () => {
    const baseAgent = {
      id: "cmd-1",
      status: "idle",
      workspaceId: "ws-1",
      provider: "codex",
      model: "gpt-6.3-astra",
      currentModeId: null,
      thinkingOptionId: "high",
      title: "Initial Session",
      metadata: {
        [METADATA_KEYS.teamEnabled]: true,
        [METADATA_KEYS.presetId]: "default-fullstack",
        [METADATA_KEYS.managedTitle]: {
          enabled: true,
          lastManagedTitle: "Initial Session",
          updatedAt: "2026-12-19T00:00:00Z",
        },
      },
    };

    const renamedAgent = { ...baseAgent, title: "User Manual Title" };
    const updatedMetaAgent = {
      ...baseAgent,
      metadata: {
        ...baseAgent.metadata,
        [METADATA_KEYS.managedTitle]: {
          enabled: false,
          lastManagedTitle: "Initial Session",
          updatedAt: "2026-12-19T00:05:00Z",
        },
      },
    };

    assert.notEqual(
      buildPanelAgentGroupKey(baseAgent),
      buildPanelAgentGroupKey(renamedAgent),
    );
    assert.notEqual(
      buildPanelAgentGroupKey(baseAgent),
      buildPanelAgentGroupKey(updatedMetaAgent),
    );
    assert.notEqual(
      buildAgentDisplaySignature(baseAgent),
      buildAgentDisplaySignature(renamedAgent),
    );
    assert.notEqual(
      buildAgentDisplaySignature(baseAgent),
      buildAgentDisplaySignature(updatedMetaAgent),
    );
  });

  it("validates global allowCommanderSessionRename default, schema parsing, and unchanged sync fingerprint (v0.11.1)", () => {
    assert.equal(SETTINGS_VERSION, 10);
    assert.equal(DEFAULT_TEAM_SETTINGS.allowCommanderSessionRename, false);

    const parsedDefault = teamSettingsSchema.parse(DEFAULT_TEAM_SETTINGS);
    assert.equal(parsedDefault.allowCommanderSessionRename, false);

    const parsedEnabled = teamSettingsSchema.parse({
      ...DEFAULT_TEAM_SETTINGS,
      allowCommanderSessionRename: true,
    });
    assert.equal(parsedEnabled.allowCommanderSessionRename, true);

    // Other fields remain intact when toggling allowCommanderSessionRename
    const {
      allowCommanderSessionRename: defaultFlag,
      ...defaultRest
    } = parsedDefault;
    const {
      allowCommanderSessionRename: enabledFlag,
      ...enabledRest
    } = parsedEnabled;
    assert.equal(defaultFlag, false);
    assert.equal(enabledFlag, true);
    assert.deepEqual(enabledRest, defaultRest);

    // Sync fingerprint must remain unaffected by allowCommanderSessionRename
    assert.equal(
      computeTeamSyncFingerprint(parsedEnabled),
      computeTeamSyncFingerprint(parsedDefault),
    );
  });

  it("evaluates hasEligibleBusyQueueMembers strictly by resolved commander and direct busy team-members (v0.13.0)", () => {
    const makeAgent = (
      overrides: Partial<WorkspaceTeamAgent> & { readonly agentId: string },
    ): WorkspaceTeamAgent => ({
      title: overrides.agentId,
      roleId: null,
      presetId: "default-fullstack",
      parentAgentId: null,
      provider: "codex",
      model: "gpt-6.3-astra",
      modeId: null,
      thinkingOptionId: "xhigh",
      status: "idle",
      agentWorkspaceId: "ws-1",
      cwd: "/repo",
      isExternalWorktree: false,
      isCommander: false,
      background: false,
      updatedAt: "2026-12-22T12:00:00.000Z",
      ...overrides,
    });

    const baseAgents: WorkspaceTeamAgent[] = [
      makeAgent({
        agentId: "cmd-root",
        isCommander: true,
        sessionKind: "root-commander",
        status: "idle",
      }),
      makeAgent({
        agentId: "cmd-nested",
        isCommander: true,
        sessionKind: "nested-commander",
        parentAgentId: "cmd-root",
        status: "running",
      }),
      makeAgent({
        agentId: "be-busy-wt",
        roleId: "backend",
        parentAgentId: "cmd-root",
        sessionKind: "team-member",
        status: "running",
        agentWorkspaceId: "ws-wt-1",
        isExternalWorktree: true,
        messageQueue: {
          queuedCount: 0,
          commanderQueuedCount: 0,
          humanQueuedCount: 0,
          dispatchingCount: 0,
          held: false,
          oldestWaitMs: null,
        },
      }),
      makeAgent({
        agentId: "fe-init-nested",
        roleId: "frontend",
        parentAgentId: "cmd-nested",
        sessionKind: "team-member",
        status: "initializing",
        messageQueue: null,
      }),
      makeAgent({
        agentId: "qa-title-only",
        roleId: "qa",
        parentAgentId: "cmd-root",
        sessionKind: "team-member",
        status: "running",
        messageQueue: undefined,
      }),
      makeAgent({
        agentId: "bg-busy",
        roleId: "explorer",
        parentAgentId: "cmd-root",
        sessionKind: "team-member",
        status: "running",
        background: true,
        messageQueue: null,
      }),
      makeAgent({
        agentId: "unmanaged-busy",
        parentAgentId: "cmd-root",
        sessionKind: "unmanaged-child",
        status: "running",
        messageQueue: null,
      }),
      makeAgent({
        agentId: "conflict-busy",
        roleId: "qa",
        parentAgentId: "cmd-root",
        sessionKind: "conflict",
        status: "running",
        messageQueue: null,
      }),
    ];

    assert.equal(
      hasEligibleBusyQueueMembers(
        { activeCommanderId: null, agents: baseAgents },
        "cmd-root",
      ),
      true,
    );
    assert.equal(
      hasEligibleBusyQueueMembers(
        { activeCommanderId: null, agents: baseAgents },
        "cmd-nested",
      ),
      true,
    );
    assert.equal(
      hasEligibleBusyQueueMembers(
        { activeCommanderId: null, agents: baseAgents },
        undefined,
      ),
      false,
    );
    assert.equal(
      hasEligibleBusyQueueMembers(
        { activeCommanderId: "cmd-root", agents: baseAgents },
        undefined,
      ),
      true,
    );
    assert.equal(
      hasEligibleBusyQueueMembers(
        { activeCommanderId: "cmd-root", agents: baseAgents },
        "be-busy-wt",
      ),
      false,
    );

    // Removing the sampled direct busy member leaves only title-only (messageQueue: undefined) + bg/unmanaged/conflict -> false
    const noSampledDirectBusyMembers = baseAgents.filter(
      (agent) => agent.agentId !== "be-busy-wt",
    );
    assert.equal(
      hasEligibleBusyQueueMembers(
        { activeCommanderId: "cmd-root", agents: noSampledDirectBusyMembers },
        "cmd-root",
      ),
      false,
    );
    assert.equal(hasEligibleBusyQueueMembers(null, "cmd-root"), false);
  });

  it("classifies v0.14.0 desktop QA tab indicators for quota/auth, upgrade permissions, executionPath, and frame health", () => {
    const baseEnabledStatus: Extract<DesktopQaStatusOutput, { enabled: true }> = {
      enabled: true,
      health: {
        checkedAt: 1735000000000,
        ageMs: 100,
        platform: "darwin",
        source: "live",
        installed: true,
        appVersion: "0.3.1",
        build: "310",
        freefallRunning: true,
        brainOnline: true,
        clientConnected: true,
        mcpAvailable: true,
        routeVerified: true,
        mode: "background",
        screenRecording: "granted",
        accessibility: "granted",
        microphone: "unknown",
        talkShortcut: "unknown",
        diagnosticFreshness: "recent",
        privateBinding: "verified",
        targetVerified: true,
        frameAvailable: true,
        configuredPlanner: "inherit",
        runningPlanner: "ollama:codex/gpt-6.1-terra",
        configuredDecider: "inherit",
        runningDecider: "openai:gpt-6-luna",
        decisionBackend: "openai:gpt-6-luna",
        geminiConfigured: false,
        geminiAuthorized: false,
        axCapabilities: {
          axTrusted: true,
          semanticTreeAvailable: true,
          targetValidated: true,
          coordinateMappingAvailable: true,
          freefallElementTableAvailable: true,
          fastExecutionAvailable: true,
          failureReason: null,
        },
        axAdapterAvailable: true,
        blockedReason: null,
      },
      metrics: null,
      lock: {
        state: "idle",
        queueLength: 0,
        ownedByCurrentTeam: false,
        occupiedByOtherWorkspace: false,
        waitMs: null,
      },
    };

    assert.equal(
      classifyDesktopQaTabIndicator(true, baseEnabledStatus, null),
      "ok",
    );
    assert.equal(
      classifyDesktopQaTabIndicator(
        true,
        {
          ...baseEnabledStatus,
          v2: {
            modelHealth: {
              decider: { state: "quota_exhausted" },
            },
          },
        },
        null,
      ),
      "error",
    );
    assert.equal(
      classifyDesktopQaTabIndicator(
        true,
        {
          ...baseEnabledStatus,
          health: {
            ...baseEnabledStatus.health,
            accessibility: "denied",
          },
          v2: { clientUpgraded: true },
        },
        null,
      ),
      "error",
    );
    assert.equal(
      classifyDesktopQaTabIndicator(
        true,
        {
          ...baseEnabledStatus,
          v2: {
            clientUpgraded: true,
          },
        },
        null,
      ),
      "warning",
    );
    assert.equal(
      classifyDesktopQaTabIndicator(
        true,
        {
          ...baseEnabledStatus,
          v2: {
            modelHealth: {
              decider: { state: "local_fallback", localReason: "configured" },
            },
          },
        },
        null,
      ),
      "ok",
    );
    assert.equal(
      classifyDesktopQaTabIndicator(
        true,
        {
          ...baseEnabledStatus,
          v2: {
            modelHealth: {
              decider: { state: "local_fallback", localReason: "remote-failed" },
            },
          },
        },
        null,
      ),
      "warning",
    );
  });
});

describe("v0.16.0 Wave 11 overview & UI synchronization", () => {
  it("keeps OVERVIEW.md em-dash free and documents shared total team cap and Standby/待命 slot semantics", () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
    );
    const overviewEn = fs.readFileSync(path.join(repoRoot, "OVERVIEW.md"), "utf8");
    const overviewZh = fs.readFileSync(
      path.join(repoRoot, "OVERVIEW.zh-CN.md"),
      "utf8",
    );

    assert.equal(overviewEn.includes("—"), false, "OVERVIEW.md must not contain em-dash (—)");
    assert.match(overviewEn, /Total team cap/);
    assert.match(overviewEn, /Standby/);
    assert.match(overviewZh, /全团队总上限/);
    assert.match(overviewZh, /待命/);
  });

  it("[v0.18.0 Wave 2B] parses /team dashboard and /team board slash commands cleanly", () => {
    assert.deepEqual(parseTeamSlashArgs("dashboard"), { kind: "dashboard" });
    assert.deepEqual(parseTeamSlashArgs("  DASHBOARD  "), { kind: "dashboard" });
    assert.deepEqual(parseTeamSlashArgs("board"), { kind: "dashboard" });
    assert.deepEqual(parseTeamSlashArgs("swarm-dashboard"), {
      kind: "dashboard",
    });
  });

  it("[v0.18.0 Fix Wave 4B P2-8] preserves colliding preset IDs 'board'/'dashboard' on bare /team <id> while keeping /team swarm-dashboard unambiguous", () => {
    const basePresets = DEFAULT_TEAM_SETTINGS.presets;

    // 1. Without colliding presets, /team dashboard and /team board open dashboard
    assert.deepEqual(resolveTeamSlashCommand("dashboard", basePresets), {
      kind: "dashboard",
    });
    assert.deepEqual(resolveTeamSlashCommand("board", basePresets), {
      kind: "dashboard",
    });
    assert.deepEqual(resolveTeamSlashCommand("swarm-dashboard", basePresets), {
      kind: "dashboard",
    });

    // 2. With user presets literally named "board" and "dashboard", bare /team <id> selects the preset!
    const boardPreset = TeamPresetSchema.parse({
      ...basePresets[0],
      id: "board",
      name: "Board Preset",
    });
    const dashboardPreset = TeamPresetSchema.parse({
      ...basePresets[0],
      id: "dashboard",
      name: "Dashboard Preset",
    });
    const collidingPresets = [...basePresets, boardPreset, dashboardPreset];

    assert.deepEqual(resolveTeamSlashCommand("board", collidingPresets), {
      kind: "preset",
      presetId: "board",
    });
    assert.deepEqual(resolveTeamSlashCommand("dashboard", collidingPresets), {
      kind: "preset",
      presetId: "dashboard",
    });
    assert.deepEqual(resolveTeamSlashCommand("BOARD", collidingPresets), {
      kind: "preset",
      presetId: "board",
    });

    // 3. Explicit /team swarm-dashboard ALWAYS opens dashboard even with collisions!
    assert.deepEqual(
      resolveTeamSlashCommand("swarm-dashboard", collidingPresets),
      { kind: "dashboard" },
    );
  });

  it("[v0.18.0 Fix Wave 4B P2-6] resolves authoritative rootCommanderId for Commander, Lead, Worker, and returns null when unresolved", () => {
    const makeWsAgent = (
      overrides: Partial<WorkspaceTeamAgent> & { agentId: string },
    ): WorkspaceTeamAgent & {
      readonly agentWorkspaceId: string | null;
      readonly cwd: string | null;
      readonly isExternalWorktree: boolean;
    } => ({
      title: overrides.agentId,
      roleId: null,
      presetId: "default-fullstack",
      parentAgentId: null,
      agentWorkspaceId: null,
      cwd: null,
      isExternalWorktree: false,
      provider: "codex",
      model: "gpt-6.3-astra",
      modeId: null,
      thinkingOptionId: null,
      status: "running",
      isCommander: false,
      background: false,
      updatedAt: "2026-12-27T00:00:00.000Z",
      ...overrides,
    });

    const workspaceState = {
      activeCommanderId: "cmd-root",
      agents: [
        makeWsAgent({
          agentId: "cmd-root",
          isCommander: true,
          sessionKind: "root-commander",
        }),
        makeWsAgent({
          agentId: "lead-fe",
          roleId: "frontend",
          parentAgentId: "cmd-root",
          swarmRootCommanderId: "cmd-root",
          sessionKind: "team-member",
        }),
        makeWsAgent({
          agentId: "worker-ui",
          roleId: "frontend",
          parentAgentId: "lead-fe",
          // No explicit swarmRootCommanderId -> must walk parentAgentId chain!
          sessionKind: "team-member",
        }),
      ],
    };

    // Commander resolves to itself
    assert.equal(
      resolveSwarmRootCommanderId({ agentId: "cmd-root", workspaceState }),
      "cmd-root",
    );
    // Lead resolves to root commander (NOT lead-fe!)
    assert.equal(
      resolveSwarmRootCommanderId({ agentId: "lead-fe", workspaceState }),
      "cmd-root",
    );
    // Worker walks parent chain lead-fe -> cmd-root (NOT worker-ui!)
    assert.equal(
      resolveSwarmRootCommanderId({ agentId: "worker-ui", workspaceState }),
      "cmd-root",
    );

    // Unresolved workspace with ONLY a regular non-commander agent returns null (NEVER returns worker's own agentId!)
    assert.equal(
      resolveSwarmRootCommanderId({
        agentId: "solo-worker",
        workspaceState: {
          activeCommanderId: null,
          agents: [
            makeWsAgent({
              agentId: "solo-worker",
              roleId: "backend",
              isCommander: false,
            }),
          ],
        },
      }),
      null,
    );
  });

  it("[v0.18.0 Fix Wave 5B R2-P2-3] stops at nested-commander boundary without piercing to outer commander and returns Root Commander's workspaceId for cross-worktree workers", () => {
    const makeWsAgent = (
      overrides: Partial<WorkspaceTeamAgent> & { agentId: string },
    ): WorkspaceTeamAgent & {
      readonly agentWorkspaceId: string | null;
      readonly cwd: string | null;
      readonly isExternalWorktree: boolean;
    } => ({
      title: overrides.agentId,
      roleId: null,
      presetId: "default-fullstack",
      parentAgentId: null,
      agentWorkspaceId: "ws-main",
      cwd: null,
      isExternalWorktree: false,
      provider: "codex",
      model: "gpt-6.3-astra",
      modeId: null,
      thinkingOptionId: null,
      status: "running",
      isCommander: false,
      background: false,
      updatedAt: "2026-12-27T00:00:00.000Z",
      ...overrides,
    });

    // 1. worker -> nested-commander -> outer-commander MUST stop at nested-commander!
    const nestedWorkspaceState = {
      workspaceId: "ws-nested",
      activeCommanderId: "outer-cmd",
      agents: [
        makeWsAgent({
          agentId: "outer-cmd",
          isCommander: true,
          sessionKind: "root-commander",
          agentWorkspaceId: "ws-outer",
        }),
        makeWsAgent({
          agentId: "nested-cmd",
          parentAgentId: "outer-cmd",
          isCommander: true,
          sessionKind: "nested-commander",
          agentWorkspaceId: "ws-nested",
        }),
        makeWsAgent({
          agentId: "worker-under-nested",
          roleId: "frontend",
          parentAgentId: "nested-cmd",
          isCommander: false,
          sessionKind: "team-member",
          agentWorkspaceId: "ws-worker-wt",
          isExternalWorktree: true,
        }),
      ],
    };

    const workerTarget = resolveSwarmRootTarget({
      agentId: "worker-under-nested",
      workspaceState: nestedWorkspaceState,
    });
    assert.deepEqual(workerTarget, {
      rootCommanderId: "nested-cmd",
      workspaceId: "ws-nested",
    });

    const nestedSelfTarget = resolveSwarmRootTarget({
      agentId: "nested-cmd",
      workspaceState: nestedWorkspaceState,
    });
    assert.deepEqual(nestedSelfTarget, {
      rootCommanderId: "nested-cmd",
      workspaceId: "ws-nested",
    });

    // 2. Cross-worktree worker resolved via ancestorSessions MUST carry Root Commander's workspaceId (not worktree workspaceId)!
    const crossWorktreeTarget = resolveSwarmRootTarget({
      agentId: "worker-wt",
      sessionState: {
        agentId: "worker-wt",
        sessionKind: "team-member",
        isCommander: false,
        isNestedCommander: false,
        parentAgentId: "lead-wt",
        workspaceId: "ws-worktree-2",
        roleSource: "metadata",
      },
      ancestorSessions: [
        {
          agentId: "lead-wt",
          sessionKind: "team-member",
          isCommander: false,
          isNestedCommander: false,
          parentAgentId: "root-cmd-main",
          workspaceId: "ws-worktree-1",
          roleSource: "metadata",
        },
        {
          agentId: "root-cmd-main",
          sessionKind: "root-commander",
          isCommander: true,
          isNestedCommander: false,
          parentAgentId: null,
          workspaceId: "ws-main",
        },
      ],
      workspaceState: null,
    });
    assert.deepEqual(crossWorktreeTarget, {
      rootCommanderId: "root-cmd-main",
      workspaceId: "ws-main",
    });

    // 3. unmanaged-child / conflict MUST return null instead of falling back to activeCommanderId.
    assert.equal(
      resolveSwarmRootTarget({
        agentId: "rogue-child",
        sessionState: {
          agentId: "rogue-child",
          sessionKind: "unmanaged-child",
          isCommander: false,
          isNestedCommander: false,
          parentAgentId: "outer-cmd",
          workspaceId: "ws-outer",
        },
        workspaceState: nestedWorkspaceState,
      }),
      null,
    );
  });

  it("[v0.18.0 Fix Wave 5B R2-P2-4] gives colliding preset 'swarm-dashboard' precedence, offers collision-free multi-word dashboard commands, and reads host-scoped settings in index.client.tsx", () => {
    const basePresets = DEFAULT_TEAM_SETTINGS.presets;
    const swarmDashPreset = TeamPresetSchema.parse({
      ...basePresets[0],
      id: "swarm-dashboard",
      name: "Swarm Dashboard Preset",
    });
    const boardPreset = TeamPresetSchema.parse({
      ...basePresets[0],
      id: "board",
      name: "Board Preset",
    });
    const dashboardPreset = TeamPresetSchema.parse({
      ...basePresets[0],
      id: "dashboard",
      name: "Dashboard Preset",
    });
    const allColliding = [
      ...basePresets,
      swarmDashPreset,
      boardPreset,
      dashboardPreset,
    ];

    // ALL bare aliases prefer existing presets with the same ID!
    assert.deepEqual(resolveTeamSlashCommand("swarm-dashboard", allColliding), {
      kind: "preset",
      presetId: "swarm-dashboard",
    });
    assert.deepEqual(resolveTeamSlashCommand("SWARM-DASHBOARD", allColliding), {
      kind: "preset",
      presetId: "swarm-dashboard",
    });
    assert.deepEqual(resolveTeamSlashCommand("board", allColliding), {
      kind: "preset",
      presetId: "board",
    });
    assert.deepEqual(resolveTeamSlashCommand("dashboard", allColliding), {
      kind: "preset",
      presetId: "dashboard",
    });

    // Multi-word commands are guaranteed collision-free (preset IDs cannot contain spaces).
    assert.deepEqual(resolveTeamSlashCommand("swarm dashboard", allColliding), {
      kind: "dashboard",
    });
    assert.deepEqual(resolveTeamSlashCommand("open dashboard", allColliding), {
      kind: "dashboard",
    });
    assert.deepEqual(resolveTeamSlashCommand("open board", allColliding), {
      kind: "dashboard",
    });
  });

  it("[v0.18.0 Fix Wave 6B P2-2 (R2-P2-3)] cross-workspace dashboard open explicitly switches foreground to Root workspace even when workspaceLayout.open succeeds", () => {
    const layoutOpens: Array<{ wsId: string; target: unknown }> = [];
    const clientOpenPanels: Array<{
      readonly panelId: string;
      readonly options: {
        readonly workspaceId: string;
        readonly agentId?: string;
        readonly location?: "workspace" | "explorer";
      };
    }> = [];
    const navOpenWorkspaces: Array<{ workspaceId: string }> = [];
    const fallbacks: string[] = [];

    // 1. Cross-workspace WITHOUT navigation.openWorkspace (standard PluginAgentCommandContext):
    // First opens/moves the dashboard into Root's main workspace pane via getWorkspaceLayout(ws-root),
    // THEN invokes client.openPanel with Root workspaceId, agentId, and location: "workspace"
    // so Paseo switches foreground to Root's workspace with the panel already in the main pane!
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "root-cmd-1", workspaceId: "ws-root" },
      currentWorkspaceId: "ws-worker-worktree",
      currentWorkspaceLayout: {
        open(target) {
          layoutOpens.push({ wsId: "ws-worker-worktree", target });
        },
      },
      getWorkspaceLayout(wsId) {
        return {
          open(target) {
            layoutOpens.push({ wsId, target });
          },
        };
      },
      openPanelOnClient(panelId, options) {
        clientOpenPanels.push({ panelId, options });
      },
      openPanelFallback(panelId) {
        fallbacks.push(panelId);
      },
      panelId: "swarm-dashboard",
    });

    assert.equal(layoutOpens.length, 1);
    assert.equal(layoutOpens[0]?.wsId, "ws-root");
    assert.deepEqual(clientOpenPanels, [
      {
        panelId: "swarm-dashboard",
        options: {
          workspaceId: "ws-root",
          agentId: "root-cmd-1",
          location: "workspace",
        },
      },
    ]);
    assert.equal(fallbacks.length, 0);

    // 2. Cross-workspace WITH navigation.openWorkspace:
    // Opens panel in Root's workspaceLayout AND explicitly navigates foreground to Root's workspace!
    clientOpenPanels.length = 0;
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "root-cmd-1", workspaceId: "ws-root" },
      currentWorkspaceId: "ws-worker-worktree",
      currentWorkspaceLayout: undefined,
      getWorkspaceLayout(wsId) {
        return {
          open(target) {
            layoutOpens.push({ wsId, target });
          },
        };
      },
      openPanelOnClient(panelId, options) {
        clientOpenPanels.push({ panelId, options });
      },
      openPanelFallback(panelId) {
        fallbacks.push(panelId);
      },
      navigation: {
        openWorkspace(input) {
          navOpenWorkspaces.push({ workspaceId: input.workspaceId });
        },
      },
      panelId: "swarm-dashboard",
    });

    assert.equal(layoutOpens.length, 2);
    assert.equal(layoutOpens[1]?.wsId, "ws-root");
    assert.deepEqual(navOpenWorkspaces, [{ workspaceId: "ws-root" }]);
    assert.equal(clientOpenPanels.length, 0);

    // 3. Same-workspace keeps currentWorkspaceLayout.open(...) without calling client.openPanel
    layoutOpens.length = 0;
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "root-cmd-1", workspaceId: "ws-root" },
      currentWorkspaceId: "ws-root",
      currentWorkspaceLayout: {
        open(target) {
          layoutOpens.push({ wsId: "ws-root", target });
        },
      },
      getWorkspaceLayout() {
        throw new Error("should not be called for same workspace");
      },
      openPanelOnClient(panelId, options) {
        clientOpenPanels.push({ panelId, options });
      },
      openPanelFallback(panelId) {
        fallbacks.push(panelId);
      },
      panelId: "swarm-dashboard",
    });

    assert.equal(layoutOpens.length, 1);
    assert.equal(clientOpenPanels.length, 0);
  });

  it("[v0.19.1 Wave 4B P1-2] cross-worktree dashboard open moves target Explorer tab to main pane before switching foreground and preserves rootCommanderId on last-resort fallback", () => {
    const events: string[] = [];
    const targetLayoutWithExplorerTab = {
      get: () => ({
        focusedPaneId: "pane-exp",
        focusedTabId: "tab-dash-root",
        explorer: { visible: true, width: 320, paneId: "pane-exp" },
        panes: [
          {
            id: "pane-exp",
            kind: "explorer" as const,
            tabIds: ["tab-dash-root"],
            activeTabId: "tab-dash-root",
          },
          {
            id: "pane-main-root",
            kind: "main" as const,
            tabIds: ["tab-chat"],
            activeTabId: "tab-chat",
          },
        ],
        tabs: [
          {
            id: "tab-dash-root",
            paneId: "pane-exp",
            panelId: "paseo-team-manager/swarm-dashboard",
            locations: ["workspace", "explorer"] as const,
            title: "Swarm Dashboard",
            modified: false,
            params: { agentId: "root-cmd-1" },
          },
        ],
      }),
      move: (tabId: string, placement: unknown) => {
        events.push(`move:${tabId}:${JSON.stringify(placement)}`);
      },
      focus: (tabId: string) => {
        events.push(`focus:${tabId}`);
      },
      open: () => {
        events.push("open:unexpected");
      },
    };

    // 1. Cross-worktree WITH navigation: moves Explorer tab to main pane & focuses BEFORE navigation.openWorkspace
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "root-cmd-1", workspaceId: "ws-root" },
      currentWorkspaceId: "ws-worker",
      currentWorkspaceLayout: undefined,
      getWorkspaceLayout: (wsId) =>
        wsId === "ws-root" ? targetLayoutWithExplorerTab : undefined,
      navigation: {
        openWorkspace: ({ workspaceId }) => {
          events.push(`nav:${workspaceId}`);
        },
      },
      openPanelFallback: () => {
        events.push("fallback:unexpected");
      },
      panelId: "swarm-dashboard",
    });

    assert.deepEqual(events, [
      `move:tab-dash-root:${JSON.stringify({
        type: "split",
        paneId: "pane-main-root",
        side: "right",
        size: SWARM_DASHBOARD_RIGHT_SPLIT_SHARE,
      })}`,
      "focus:tab-dash-root",
      "nav:ws-root",
    ]);

    // 2. Cross-worktree WITHOUT navigation or openPanelOnClient: moves Explorer tab into 1/3 right split THEN calls openPanelFallback with resolved target
    events.length = 0;
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "root-cmd-1", workspaceId: "ws-root" },
      currentWorkspaceId: "ws-worker",
      currentWorkspaceLayout: undefined,
      getWorkspaceLayout: (wsId) =>
        wsId === "ws-root" ? targetLayoutWithExplorerTab : undefined,
      openPanelFallback: (panelId, resolvedTarget) => {
        events.push(
          `fallback:${panelId}:${resolvedTarget?.workspaceId}:${resolvedTarget?.rootCommanderId}`,
        );
      },
      panelId: "swarm-dashboard",
    });

    assert.deepEqual(events, [
      `move:tab-dash-root:${JSON.stringify({
        type: "split",
        paneId: "pane-main-root",
        side: "right",
        size: SWARM_DASHBOARD_RIGHT_SPLIT_SHARE,
      })}`,
      "focus:tab-dash-root",
      "fallback:swarm-dashboard:ws-root:root-cmd-1",
    ]);

    // 3. Cross-worktree when target workspace already has two main panes: reuses rightmost main pane directly
    events.length = 0;
    const dualPaneTargetLayout = {
      get: () => ({
        focusedPaneId: "pane-main-left",
        focusedTabId: "tab-chat",
        explorer: { visible: false },
        panes: [
          {
            id: "pane-main-left",
            kind: "main" as const,
            tabIds: ["tab-chat"],
            activeTabId: "tab-chat",
          },
          {
            id: "pane-main-right",
            kind: "main" as const,
            tabIds: ["tab-diff"],
            activeTabId: "tab-diff",
          },
        ],
        tabs: [],
      }),
      open: (_target: unknown, options?: { placement?: unknown }) => {
        events.push(`open:${JSON.stringify(options?.placement)}`);
      },
    };
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "root-cmd-1", workspaceId: "ws-root" },
      currentWorkspaceId: "ws-worker",
      currentWorkspaceLayout: undefined,
      getWorkspaceLayout: (wsId) =>
        wsId === "ws-root" ? dualPaneTargetLayout : undefined,
      navigation: {
        openWorkspace: ({ workspaceId }) => {
          events.push(`nav:${workspaceId}`);
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(events, [
      'open:{"type":"pane","paneId":"pane-main-right"}',
      "nav:ws-root",
    ]);
  });

  it("[v0.19.1 Wave 5B R3-2-P1] enforces explicit Root contract on fallback and handles cross-workspace foreground switch errors without opening wrong session", () => {
    // 1. Member B -> Root A (same workspace): layout & client.openPanel unavailable -> MUST NOT call command-level openPanel, throws clear SwarmDashboardOpenError
    const currentSessionCalls: Array<{ panelId: string; options: { location: "workspace" } }> = [];
    assert.throws(
      () => {
        openSwarmDashboardForRootTarget({
          target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
          currentWorkspaceId: "ws-1",
          currentAgentId: "member-B",
          currentWorkspaceLayout: undefined,
          getWorkspaceLayout: () => undefined,
          openPanelOnClient: undefined,
          openCurrentSessionPanel: (panelId, options) => {
            currentSessionCalls.push({ panelId, options });
          },
          panelId: "swarm-dashboard",
          openFailedMessage: "Unable to open the team commander's Swarm Dashboard from this session.",
        });
      },
      (err: unknown) =>
        err instanceof SwarmDashboardOpenError &&
        err.code === "explicit_root_unavailable" &&
        err.message.includes("Swarm Dashboard"),
    );
    assert.equal(
      currentSessionCalls.length,
      0,
      "Command-level openPanel MUST NOT be called when target rootCommanderId !== currentAgentId",
    );

    // 2. Current session IS Root A in same workspace: layout & client.openPanel unavailable -> degrades cleanly to openCurrentSessionPanel(panelId, { location: "workspace" })
    currentSessionCalls.length = 0;
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
      currentWorkspaceId: "ws-1",
      currentAgentId: "root-A",
      currentWorkspaceLayout: {
        open: () => {
          throw new Error("layout unavailable");
        },
      },
      getWorkspaceLayout: () => undefined,
      openPanelOnClient: undefined,
      openCurrentSessionPanel: (panelId, options) => {
        currentSessionCalls.push({ panelId, options });
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(currentSessionCalls, [
      { panelId: "swarm-dashboard", options: { location: "workspace" } },
    ]);

    // 3a. Cross-workspace: targetLayout opens in main pane, navigation.openWorkspace throws "Plugin panel context is unavailable",
    //     openPanelOnClient succeeds -> safely recovers foreground switch via explicit Root client.openPanel
    const events: string[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "root-A", workspaceId: "ws-root" },
      currentWorkspaceId: "ws-worker",
      currentAgentId: "member-B",
      currentWorkspaceLayout: undefined,
      getWorkspaceLayout: (wsId) =>
        wsId === "ws-root"
          ? {
              open: (target) => {
                events.push(`targetLayout.open:${target.params?.agentId}`);
              },
            }
          : undefined,
      navigation: {
        openWorkspace: () => {
          events.push("nav.openWorkspace:throw");
          throw new Error("Plugin panel context is unavailable");
        },
      },
      openPanelOnClient: (panelId, options) => {
        events.push(`client.openPanel:${panelId}:${options.workspaceId}:${options.agentId}:${options.location}`);
      },
      openCurrentSessionPanel: () => {
        events.push("currentSessionPanel:unexpected");
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(events, [
      "targetLayout.open:root-A",
      "nav.openWorkspace:throw",
      "client.openPanel:swarm-dashboard:ws-root:root-A:workspace",
    ]);

    // 3b. Cross-workspace: targetLayout opens in main pane, BOTH navigation.openWorkspace AND client.openPanel throw
    //     "Plugin panel context is unavailable" -> NEVER calls openCurrentSessionPanel (never opens member B), throws foreground_switch_failed
    const events3b: string[] = [];
    assert.throws(
      () => {
        openSwarmDashboardForRootTarget({
          target: { rootCommanderId: "root-A", workspaceId: "ws-root" },
          currentWorkspaceId: "ws-worker",
          currentAgentId: "member-B",
          currentWorkspaceLayout: undefined,
          getWorkspaceLayout: (wsId) =>
            wsId === "ws-root"
              ? {
                  open: (target) => {
                    events3b.push(`targetLayout.open:${target.params?.agentId}`);
                  },
                }
              : undefined,
          navigation: {
            openWorkspace: () => {
              events3b.push("nav.openWorkspace:throw");
              throw new Error("Plugin panel context is unavailable");
            },
          },
          openPanelOnClient: () => {
            events3b.push("client.openPanel:throw");
            throw new Error("Plugin panel context is unavailable");
          },
          openCurrentSessionPanel: () => {
            events3b.push("currentSessionPanel:unexpected");
          },
          panelId: "swarm-dashboard",
          openFailedMessage: "无法从当前会话打开团队指挥的 Swarm 看板。",
        });
      },
      (err: unknown) =>
        err instanceof SwarmDashboardOpenError &&
        err.code === "foreground_switch_failed" &&
        err.message === "无法从当前会话打开团队指挥的 Swarm 看板。",
    );
    assert.deepEqual(events3b, [
      "targetLayout.open:root-A",
      "nav.openWorkspace:throw",
      "client.openPanel:throw",
    ]);
  });

  it("[v0.19.1 Wave 6B R4-2-P2 (1)] catches errors thrown by getWorkspaceLayout(targetWorkspaceId) and falls back to explicit-Root client.openPanel or localized SwarmDashboardOpenError", () => {
    // 1. getWorkspaceLayout throws raw Error -> safely caught and falls back to explicit-Root openPanelOnClient
    const events: string[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "root-A", workspaceId: "ws-root" },
      currentWorkspaceId: "ws-worker",
      currentAgentId: "member-B",
      currentWorkspaceLayout: undefined,
      getWorkspaceLayout: () => {
        events.push("getWorkspaceLayout:throw");
        throw new Error("workspaceLayout registry unavailable");
      },
      openPanelOnClient: (panelId, options) => {
        events.push(
          `client.openPanel:${panelId}:${options.workspaceId}:${options.agentId}:${options.location}`,
        );
      },
      openCurrentSessionPanel: () => {
        events.push("currentSessionPanel:unexpected");
      },
      panelId: "swarm-dashboard",
      openFailedMessage: "无法从当前会话打开团队指挥的 Swarm 看板。",
    });
    assert.deepEqual(events, [
      "getWorkspaceLayout:throw",
      "client.openPanel:swarm-dashboard:ws-root:root-A:workspace",
    ]);

    // 2. getWorkspaceLayout throws AND openPanelOnClient unavailable -> throws localized SwarmDashboardOpenError (never raw Error, never calls openCurrentSessionPanel)
    const events2: string[] = [];
    assert.throws(
      () => {
        openSwarmDashboardForRootTarget({
          target: { rootCommanderId: "root-A", workspaceId: "ws-root" },
          currentWorkspaceId: "ws-worker",
          currentAgentId: "member-B",
          currentWorkspaceLayout: undefined,
          getWorkspaceLayout: () => {
            events2.push("getWorkspaceLayout:throw");
            throw new Error("raw workspaceLayout handle failure");
          },
          openPanelOnClient: undefined,
          openCurrentSessionPanel: () => {
            events2.push("currentSessionPanel:unexpected");
          },
          panelId: "swarm-dashboard",
          openFailedMessage: "Unable to open the team commander's Swarm Dashboard from this session.",
        });
      },
      (err: unknown) =>
        err instanceof SwarmDashboardOpenError &&
        err.code === "explicit_root_unavailable" &&
        err.message ===
          "Unable to open the team commander's Swarm Dashboard from this session.",
    );
    assert.deepEqual(events2, ["getWorkspaceLayout:throw"]);
  });

  it("[v0.19.1 Wave 7B R5-2-P2 (1)] wraps raw errors thrown by openPanelFallback (cross-workspace and same-workspace) into localized SwarmDashboardOpenError", () => {
    const rawCrossErr = new Error("raw fallback failure (cross-workspace)");
    assert.throws(
      () => {
        openSwarmDashboardForRootTarget({
          target: { rootCommanderId: "root-A", workspaceId: "ws-root" },
          currentWorkspaceId: "ws-worker",
          currentAgentId: "member-B",
          currentWorkspaceLayout: undefined,
          getWorkspaceLayout: undefined,
          openPanelOnClient: undefined,
          openPanelFallback: () => {
            throw rawCrossErr;
          },
          panelId: "swarm-dashboard",
          openFailedMessage: "无法从当前会话打开团队指挥的 Swarm 看板。",
        });
      },
      (err: unknown) =>
        err instanceof SwarmDashboardOpenError &&
        err.code === "explicit_root_unavailable" &&
        err.message === "无法从当前会话打开团队指挥的 Swarm 看板。" &&
        err.cause === rawCrossErr,
    );

    const rawSameErr = new Error("raw fallback failure (same-workspace)");
    assert.throws(
      () => {
        openSwarmDashboardForRootTarget({
          target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
          currentWorkspaceId: "ws-1",
          currentAgentId: "member-B",
          currentWorkspaceLayout: undefined,
          openPanelOnClient: undefined,
          openPanelFallback: () => {
            throw rawSameErr;
          },
          panelId: "swarm-dashboard",
          openFailedMessage: "Unable to open the team commander's Swarm Dashboard from this session.",
        });
      },
      (err: unknown) =>
        err instanceof SwarmDashboardOpenError &&
        err.code === "explicit_root_unavailable" &&
        err.message ===
          "Unable to open the team commander's Swarm Dashboard from this session." &&
        err.cause === rawSameErr,
    );

    // Already a SwarmDashboardOpenError -> rethrown as-is without double wrapping
    const existingErr = new SwarmDashboardOpenError(
      "foreground_switch_failed",
      "Custom localized switch error",
    );
    assert.throws(
      () => {
        openSwarmDashboardForRootTarget({
          target: { rootCommanderId: "root-A", workspaceId: "ws-root" },
          currentWorkspaceId: "ws-worker",
          currentAgentId: "member-B",
          currentWorkspaceLayout: undefined,
          openPanelFallback: () => {
            throw existingErr;
          },
          panelId: "swarm-dashboard",
          openFailedMessage: "Fallback message should not override",
        });
      },
      (err: unknown) => err === existingErr,
    );
  });

  it("[v0.19.1 Wave 7B R5-2-P2 (1)] wraps raw errors thrown by same-session openCurrentSessionPanel fallback into localized SwarmDashboardOpenError", () => {
    const rawSessionPanelErr = new Error("raw host openPanel IPC error");
    assert.throws(
      () => {
        openSwarmDashboardForRootTarget({
          target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
          currentWorkspaceId: "ws-1",
          currentAgentId: "root-A",
          currentWorkspaceLayout: undefined,
          openPanelOnClient: undefined,
          openCurrentSessionPanel: () => {
            throw rawSessionPanelErr;
          },
          panelId: "swarm-dashboard",
          openFailedMessage: "无法从当前会话打开团队指挥的 Swarm 看板。",
        });
      },
      (err: unknown) =>
        err instanceof SwarmDashboardOpenError &&
        err.code === "explicit_root_unavailable" &&
        err.message === "无法从当前会话打开团队指挥的 Swarm 看板。" &&
        err.cause === rawSessionPanelErr,
    );
  });

  it("[v0.18.0 Fix Wave 6B P2-3 (R2-P2-4)] distinguishes host settings read failure from missing colliding preset across cold/hot states and isolates hosts", async () => {
    const basePresets = DEFAULT_TEAM_SETTINGS.presets;
    const hostASettings = {
      ...DEFAULT_TEAM_SETTINGS,
      presets: [
        ...basePresets,
        TeamPresetSchema.parse({
          ...basePresets[0],
          id: "swarm-dashboard",
          name: "Host A Custom Swarm Dashboard Preset",
        }),
      ],
    };

    const readerHostA = createHostTeamSettingsReader();
    const readerHostB = createHostTeamSettingsReader();

    // 1. Cold-state RPC failure on Host A -> ok: false (NEVER silently treated as no colliding preset!)
    const coldFailA = await readerHostA.read(async () => {
      throw new Error("temporary RPC timeout");
    });
    assert.equal(coldFailA.ok, false);
    assert.equal(slashArgsRequireHostPresets("swarm-dashboard"), true);
    assert.equal(slashArgsRequireHostPresets("dashboard"), true);
    assert.equal(slashArgsRequireHostPresets("board"), true);
    assert.equal(slashArgsRequireHostPresets("custom-preset"), true);
    assert.equal(slashArgsRequireHostPresets("preset my-team"), true);
    // Explicit non-preset commands still allowed during cold settings failure
    assert.equal(slashArgsRequireHostPresets(""), false);
    assert.equal(slashArgsRequireHostPresets("panel"), false);
    assert.equal(slashArgsRequireHostPresets("settings"), false);
    assert.equal(slashArgsRequireHostPresets("swarm dashboard"), false);
    assert.equal(slashArgsRequireHostPresets("open dashboard"), false);

    // 2. Host A succeeds once -> caches Host A's confirmed presets
    const hotOkA = await readerHostA.read(async () => ({
      status: "ready",
      values: hostASettings,
    }));
    assert.equal(hotOkA.ok, true);
    if (hotOkA.ok) {
      assert.equal(hotOkA.fromCache, false);
    }

    // 3. Subsequent transient RPC failure on Host A uses Host A's own cache -> preset wins, NOT dashboard!
    const hotFallbackA = await readerHostA.read(async () => {
      throw new Error("transient host A read error");
    });
    assert.equal(hotFallbackA.ok, true);
    if (hotFallbackA.ok) {
      assert.equal(hotFallbackA.fromCache, true);
      assert.deepEqual(
        resolveTeamSlashCommand("swarm-dashboard", hotFallbackA.values.presets),
        { kind: "preset", presetId: "swarm-dashboard" },
      );
    }

    // 4. Multi-host isolation: Host B has NEVER confirmed settings -> Host A's cache MUST NOT leak to Host B!
    assert.equal(readerHostB.getLastConfirmed(), null);
    const coldFailB = await readerHostB.read(async () => {
      throw new Error("transient host B read error");
    });
    assert.equal(coldFailB.ok, false);

    // When Host B succeeds without a colliding preset, /team swarm-dashboard opens dashboard on Host B.
    const okB = await readerHostB.read(async () => ({
      status: "ready",
      values: DEFAULT_TEAM_SETTINGS,
    }));
    assert.equal(okB.ok, true);
    assert.deepEqual(
      resolveTeamSlashCommand("swarm-dashboard", okB.values.presets),
      { kind: "dashboard" },
    );
  });

  it("[v0.19.2 R11 P2-1/P2-2/P2-3] keeps the pill visible when workspace ownership is unknown or resolution fails", () => {
    // Verify end-to-end invariant: unknown workspaceId or error never hides pill even with confirmed right-side presence
    const registry = createSwarmDashboardPresenceRegistry();
    registry.upsert("d1", {
      workspaceId: "ws-1",
      tabId: "tab-board",
      rootCommanderId: "root-A",
      rect: { x: 640, y: 40, width: 560, height: 780 },
    });
    const confirmed = listConfirmedRightSideSwarmDashboardRootIds({
      layoutState: {
        focusedPaneId: "pane-left",
        focusedTabId: "tab-chat",
        explorer: { visible: false },
        panes: [
          {
            id: "pane-left",
            kind: "main",
            tabIds: ["tab-chat"],
            activeTabId: "tab-chat",
          },
          {
            id: "pane-right",
            kind: "main",
            tabIds: ["tab-board"],
            activeTabId: "tab-board",
          },
        ],
        tabs: [
          {
            id: "tab-chat",
            paneId: "pane-left",
            panelId: "paseo/agent",
            locations: ["workspace"],
            title: "Commander",
            modified: false,
            params: { agentId: "root-A" },
          },
          {
            id: "tab-board",
            paneId: "pane-right",
            panelId: "paseo-team-manager/swarm-dashboard",
            locations: ["workspace", "explorer"],
            title: "Swarm Dashboard",
            modified: false,
            params: { agentId: "root-A" },
          },
        ],
      },
      panelId: "swarm-dashboard",
      workspaceId: "ws-1",
      currentAgentId: "root-A",
      supportsDesktopSplitPanes: true,
      presenceEntries: registry.getWorkspaceEntries("ws-1"),
      pillRect: { x: 100, y: 740, width: 110, height: 28 },
    });
    assert.deepEqual(confirmed, ["root-A"]);

    const key = buildComposerSwarmPillTargetCacheKey({
      workspaceId: "ws-1",
      agentId: "root-A",
      swarmActive: true,
      verifiedRootCommanderIds: ["root-A"],
    });
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["root-A"],
        currentWorkspaceId: "ws-1",
        currentTargetKey: key,
        visibleRightDashboardRootIds: confirmed,
        resolvedTargetCache: {
          key,
          status: "ready",
          target: { rootCommanderId: "root-A", workspaceId: null },
        },
      }),
      false,
    );
    assert.equal(
      shouldCommitSwarmPillTargetResolution({
        mounted: true,
        requestSeq: 1,
        latestSeq: 2,
        requestCacheKey: key,
        currentCacheKey: key,
      }),
      false,
    );
    // P2-1 contract: path-key workspaceOverrides invalidate policy signature when workspaceId has no exact override
    const sigBase = buildComposerSwarmPillPolicySignature(
      { enabled: true, workspaceOverrides: {} },
      "ws-1",
      "/repo",
    );
    const sigTilde = buildComposerSwarmPillPolicySignature(
      { enabled: true, workspaceOverrides: { "~/repo": { enabled: false } } },
      "ws-1",
      "/repo",
    );
    assert.notEqual(sigBase, sigTilde);
    registry.clear();
  });

  it("v0.21.0 Wave 2B: handles top-level swarmDispatchStyle wire compatibility (present & legacy omitted) and confirmed settings priority", async () => {
    const { buildSwarmModeTogglePatch, resolveSwarmModeState, toSwarmModeSummary } =
      await import("../../shared/swarm-mode.ts");

    const nowMs = 1_771_000_000_000;
    const activeSwarm = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 6,
      concurrencyMode: "target",
      targetConcurrency: 128,
      dispatchStyle: "aggressive",
      nowMs,
    });
    const summary = toSwarmModeSummary(resolveSwarmModeState(activeSwarm, nowMs));
    const baseWorkspaceState = {
      workspaceId: "ws-v021",
      cwd: "/repo",
      homeDir: "/Users/test",
      effectiveEnabled: true,
      decisionSource: "global-default" as const,
      excludedByDirectory: null,
      activePresetId: DEFAULT_TEAM_SETTINGS.defaultPresetId,
      activePreset: DEFAULT_TEAM_SETTINGS.presets[0]!,
      swarmMode: summary,
      swarmEnforceDispatch: true,
      sessionMemberOverrides: {},
      resolvedMembers: [],
      agents: [],
    };

    // 1. Legacy server omitting top-level swarmDispatchStyle parses cleanly and falls back to balanced
    const legacyParsed = workspaceTeamStateOutputSchema.parse(baseWorkspaceState);
    assert.equal(legacyParsed.swarmDispatchStyle, undefined);
    const legacyBanner = deriveSwarmBannerView(
      resolveEffectivePanelSwarmSource({
        scopedSwarmMode: legacyParsed.swarmMode,
        confirmedSwarmMode: undefined,
        fallbackSwarmMode: undefined,
        nowMs,
      }),
      nowMs,
      {
        enforceSwarmDispatch: legacyParsed.swarmEnforceDispatch,
        dispatchStyle: legacyParsed.swarmDispatchStyle,
      },
    );
    assert.equal(legacyBanner.dispatchStyle, "balanced");

    // 2. New server returning top-level swarmDispatchStyle="aggressive" flows into TeamPanel banner
    const aggressiveParsed = workspaceTeamStateOutputSchema.parse({
      ...baseWorkspaceState,
      swarmDispatchStyle: "aggressive",
    });
    assert.equal(aggressiveParsed.swarmDispatchStyle, "aggressive");
    const remoteBanner = deriveSwarmBannerView(
      resolveEffectivePanelSwarmSource({
        scopedSwarmMode: aggressiveParsed.swarmMode,
        confirmedSwarmMode: undefined,
        fallbackSwarmMode: undefined,
        nowMs,
      }),
      nowMs,
      {
        enforceSwarmDispatch: aggressiveParsed.swarmEnforceDispatch,
        dispatchStyle: aggressiveParsed.swarmDispatchStyle,
      },
    );
    assert.equal(remoteBanner.dispatchStyle, "aggressive");

    // 3. Locally confirmed balanced settings override stale aggressive workspace snapshot
    const confirmedBalanced = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 6,
      concurrencyMode: "target",
      targetConcurrency: 128,
      dispatchStyle: "balanced",
      nowMs,
    });
    const confirmedBanner = deriveSwarmBannerView(
      resolveEffectivePanelSwarmSource({
        scopedSwarmMode: aggressiveParsed.swarmMode,
        confirmedSwarmMode: confirmedBalanced,
        fallbackSwarmMode: confirmedBalanced,
        nowMs,
      }),
      nowMs,
      {
        enforceSwarmDispatch: aggressiveParsed.swarmEnforceDispatch,
        dispatchStyle: aggressiveParsed.swarmDispatchStyle,
      },
    );
    assert.equal(confirmedBanner.dispatchStyle, "balanced");

    // 4. previewCommanderPromptOutputSchema accepts both omitted (legacy) and explicit swarmDispatchStyle
    const previewLegacy = previewCommanderPromptOutputSchema.parse({
      presetId: DEFAULT_TEAM_SETTINGS.defaultPresetId,
      swarmMode: summary,
      commanderPrompt: "ok",
      rolePrompt: null,
      resolvedMembers: [],
    });
    assert.equal(previewLegacy.swarmDispatchStyle, undefined);
    const previewAggressive = previewCommanderPromptOutputSchema.parse({
      presetId: DEFAULT_TEAM_SETTINGS.defaultPresetId,
      swarmMode: summary,
      swarmDispatchStyle: "aggressive",
      commanderPrompt: "ok",
      rolePrompt: null,
      resolvedMembers: [],
    });
    assert.equal(previewAggressive.swarmDispatchStyle, "aggressive");
  });
});

function clientEntry(firstWorkspaceRead?: Promise<unknown>) {
  const { renderer, samples } = sampleWorkspace();
  type Context = Record<string, unknown>;
  type Contribution = {
    id: string;
    Component: (props: Context) => unknown;
    params: { parse(input: unknown): unknown };
    onSubmit(context: Context): Promise<void>;
    onSelect(context: Context): Promise<void>;
  };
  const items = new Map<string, Contribution>();
  function register(item: Contribution & { name?: string }) {
    const key = item.id ?? item.name;
    items.set(key, item);
    return () => items.delete(key);
  }
  const requests: Array<[string, unknown]> = [];
  const opened: unknown[] = [];
  const session = { agentId: "root", workspaceId: "workspace" as string | null, isCommander: true };
  const errors = new Set<string>();
  const rpc = async (def: { name: string }, input: unknown) => {
    requests.push([def.name, input]);
    if (def.name === "team.workspace_state" && firstWorkspaceRead) {
      const pending = firstWorkspaceRead;
      firstWorkspaceRead = undefined;
      return pending;
    }
    if (errors.has(def.name)) throw new Error("offline");
    if (def.name === "team.session_state") return session;
    if (def.name === "team.workspace_state") return {
      activeCommanderId: "root", workspaceId: "workspace", agents: [{ ...session, agentWorkspaceId: "workspace" }],
    };
    return { status: "ready", values: DEFAULT_TEAM_SETTINGS };
  };
  const settings = { values: { ...DEFAULT_TEAM_SETTINGS, enabled: true, showComposerControl: false } };
  const noop = () => {};
  const stub = () => noop;
  const client = new Proxy({
    rpc, i18n: { t: (_: unknown, key: string) => key },
    addSlashCommand: register, addCommandCenterItem: register, addComposerPillItem: register, addAgentPanel: register,
    openPanel: undefined,
    workspaceLayout: (id: string) => ({ open: (...args: unknown[]) => opened.push([id, ...args]) }),
  }, { get: (target, key) => key in target ? Reflect.get(target, key) : stub });
  Object.assign(renderer.sdk, {
    defineTranslations: (messages: object) => ({ ...messages, message: (key: string) => key }),
  });
  Object.assign(renderer.modules["react-native"], { Platform: { OS: "web" } });
  Object.assign(renderer.ui, { ComposerPill: "ComposerPill" });
  Object.assign(renderer.modules, {
    "./client/settings-store.ts": { bindSettingsStore: stub, getSettingsStoreSnapshot: () => settings, subscribeSettingsStore: stub },
    "./client/workspace-badge-store.ts": { createWorkspaceBadgeRegistry: () => ({ dispose: noop, getOrCreateStore: () => null }) },
    "./client/swarm-activity-store.ts": { createClientSwarmActivityTransport: stub },
  });
  const entry = renderer.load<{ default(client: object): () => void }>("../index.client.tsx");
  const cleanup = entry.default(client);
  const context = {
    rpc, agent: { id: "root", cwd: "/repo" }, workspace: { id: "workspace" },
    navigation: { openWorkspace: (target: object) => opened.push(target) },
    openPanel: (...args: unknown[]) => opened.push(args),
  };
  const slash = (args: string) => items.get("team")!.onSubmit({ ...context, args });
  const command = () => items.get("open-swarm-dashboard")!.onSelect(context);
  function registeredPill() {
    const contribution = items.get("composer-swarm-dashboard-pill");
    assert.ok(contribution);
    const badge = { activeRuns: 1, swarmRunning: 1 };
    const props = { ...samples.TeamWorkspacePanel[1], agentId: "root",
      store: { subscribe: stub, getWorkspaceBadge: () => badge } };
    return { type: contribution.Component, props, children: [] };
  }
  function mountPill() {
    let registry!: SwarmDashboardPresenceRegistry;
    let resolve!: (workspaceId: string, agentId: string, cwd: string) => Promise<unknown>;
    const tree = renderer.expandTree(registeredPill(), "", {
      onComponent(name, input) {
        if (name === "ComposerSwarmPill") {
          registry = input.swarmDashboardPresenceRegistry as SwarmDashboardPresenceRegistry;
          resolve = input.resolveDashboardRootTargetDetailed as typeof resolve;
        }
      },
    });
    assert.equal(collectNodesByPredicate(tree, node => node.type === "ComposerPill")[0]?.props.icon, "Zap");
    assert.ok(registry);
    assert.equal(typeof resolve, "function");
    return { registry, resolve: () => resolve("workspace", "root", "/repo") };
  }
  function mountButton() {
    const { type, props } = registeredPill();
    const view = renderer.mount(type, props);
    return () => {
      const [button] = collectNodesByPredicate(view.tree, node => node.type === "ComposerPill");
      assert.ok(button);
      return button;
    };
  }
  return { items, cleanup, slash, command, opened, errors, requests, session, context, mountPill, mountButton };
}

it("isolates the registered pill by host and clears dashboard presence on disposal", async () => {
  const a = clientEntry();
  const b = clientEntry();
  const first = a.mountPill();
  const second = b.mountPill();
  await settle();
  const focus = { contractKey: "api", contractVersion: 2, tab: "overview" };
  const schema = a.items.get("swarm-dashboard")?.params;
  assert.ok(schema);
  assert.deepEqual(schema.parse(focus), focus);
  await settle(() => first.registry.upsert("tab", { workspaceId: "workspace", tabId: "tab", rootCommanderId: "root", rect: null }));
  assert.equal(first.registry.getWorkspaceEntries("workspace").length, 1);
  assert.equal(second.registry.getWorkspaceEntries("workspace").length, 0);
  await settle(a.cleanup);
  assert.equal(first.registry.getWorkspaceEntries("workspace").length, 0);
  assert.equal(a.items.has("composer-swarm-dashboard-pill"), false);
  assert.ok(b.items.has("composer-swarm-dashboard-pill"));
  b.cleanup();
});

it("resolves pill ownership without a workspace hint and reports session RPC failures", async () => {
  const host = clientEntry();
  const { resolve } = host.mountPill();
  await settle();
  host.session.workspaceId = null;
  assert.deepEqual(await resolve(), { status: "resolved", target: { rootCommanderId: "root", workspaceId: null } });
  assert.deepEqual(host.requests.find(([name]) => name === "team.session_state")?.[1], { agentId: "root", cwd: "/repo" });
  host.errors.add("team.session_state");
  assert.deepEqual(await resolve(), { status: "error" });
  host.cleanup();
});

it("retries the registered swarm pill immediately when session lookup fails before workspace lookup", async t => {
  const host = clientEntry(new Promise(() => {}));
  t.after(host.cleanup);
  host.errors.add("team.session_state");
  const button = host.mountButton();
  const reads = () => host.requests.filter(([name]) => name === "team.workspace_state").length;
  await settle(() => press(button()));
  assert.equal(reads(), 2, "the fallback must start while the first workspace read is pending");
  assert.equal(button().props.disabled, false);
  host.errors.clear();
  await settle(() => press(button()));
  assert.equal(reads(), 3);
  assert.equal(button().props.disabled, false);
});

it("reads host presets and restricts command fallbacks to the current root session", async () => {
  const host = clientEntry();
  const read = settingsRpc(teamSettings.id).read.name;
  host.errors.add(read);
  await assert.rejects(host.slash("preset custom"), /slash.settingsReadFailed/);
  assert.deepEqual(host.requests[0], [read, {}]);
  host.errors.clear();
  await host.slash("dashboard");
  await host.command();
  assert.deepEqual(host.opened, Array(2).fill(["swarm-dashboard", { location: "workspace" }]));
  host.context.agent.id = "worker";
  await assert.rejects(host.command(), /panel.dashboardOpenFailed/);
  await assert.rejects(host.slash("dashboard"), /panel.dashboardOpenFailed/);
  assert.equal(host.opened.length, 2);
  host.session.workspaceId = "remote";
  await host.command();
  assert.deepEqual(host.opened.slice(2), [
    ["remote", { panelId: "swarm-dashboard", params: { agentId: "root" } }, { placement: { type: "beside" }, intent: "reveal" }],
    { workspaceId: "remote" },
  ]);
  host.cleanup();
});
