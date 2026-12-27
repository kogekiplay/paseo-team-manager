import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { defineTranslations } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = path.resolve(CURRENT_DIR, "..", "locales");

type Str = string;
type UnknownVal = unknown;
type LocaleMap = Map<Str, Str>;

function flattenResource(resource: UnknownVal, prefix = ""): LocaleMap {
  assert.ok(
    resource !== null && typeof resource === "object" && !Array.isArray(resource),
    `Locale resource at "${prefix || "(root)"}" must be a plain object`,
  );
  const result: LocaleMap = new Map();
  for (const [key, value] of Object.entries(resource as Record<Str, UnknownVal>)) {
    assert.ok(key.length > 0, "Locale key must not be empty");
    assert.ok(!key.includes("."), `Locale key segment must not contain ".": ${key}`);
    assert.ok(
      !["__proto__", "constructor", "prototype"].includes(key),
      `Forbidden locale key segment: ${key}`,
    );
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      result.set(fullKey, value);
    } else {
      for (const [nestedKey, nestedValue] of flattenResource(value, fullKey)) {
        result.set(nestedKey, nestedValue);
      }
    }
  }
  return result;
}

function extractPlaceholders(template: Str): Str[] {
  const matches = [...template.matchAll(/{{-?\s*([^},\s]+)(?:[^}]*)}}/g)];
  return matches.map((match) => match[1]).sort();
}

describe("client locale resources (en.json & zh-CN.json)", () => {
  const enRaw = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, "en.json"), "utf8"));
  const zhRaw = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, "zh-CN.json"), "utf8"));
  const en = flattenResource(enRaw);
  const zhCN = flattenResource(zhRaw);

  it("contains non-empty translations for all keys", () => {
    assert.ok(en.size > 0, "en.json must not be empty");
    for (const [key, value] of en) {
      assert.ok(value.trim().length > 0, `Empty en.json translation for key: ${key}`);
    }
    for (const [key, value] of zhCN) {
      assert.ok(value.trim().length > 0, `Empty zh-CN.json translation for key: ${key}`);
    }
  });

  it("has exact key parity between en.json and zh-CN.json", () => {
    const unknownInZh = [...zhCN.keys()].filter((key) => !en.has(key));
    const missingInZh = [...en.keys()].filter((key) => !zhCN.has(key));
    assert.deepEqual(unknownInZh, [], `Unknown keys in zh-CN.json: ${unknownInZh.join(", ")}`);
    assert.deepEqual(missingInZh, [], `Missing keys in zh-CN.json: ${missingInZh.join(", ")}`);
  });

  it("matches every interpolation placeholder exactly across locales", () => {
    for (const [key, enValue] of en) {
      const zhValue = zhCN.get(key);
      assert.ok(zhValue !== undefined, `Missing zh-CN key: ${key}`);
      const enVars = extractPlaceholders(enValue);
      const zhVars = extractPlaceholders(zhValue);
      assert.deepEqual(
        zhVars,
        enVars,
        `Placeholder mismatch for "${key}": en=[${enVars.join(",")}] vs zh-CN=[${zhVars.join(",")}]`,
      );
    }
  });

  it("includes all v0.5.0 concurrency, slot summary, and worktree keys in both locales", () => {
    const requiredKeys = [
      "settings.members.parallelBadge",
      "memberModal.maxConcurrencyLabel",
      "memberModal.maxConcurrencyHint",
      "memberModal.maxConcurrencySingleOption",
      "memberModal.maxConcurrencyParallelOption",
      "panel.parallelBadge",
      "panel.slotSummaryBadge",
      "panel.roleGroupSlots",
      "panel.worktreeBadge",
      "panel.worktreePathLabel",
      "rosterTimeline.snapshotSummaryRunning",
      "rosterTimeline.snapshotSummaryRunningWithDrift",
      "rosterTimeline.parallelBadge",
      "rosterTimeline.slotSummaryBadge",
      "rosterTimeline.worktreeBadge",
      "rosterTimeline.worktreePathLabel",
    ];
    for (const key of requiredKeys) {
      assert.ok(en.has(key), `Missing key in en.json: ${key}`);
      assert.ok(zhCN.has(key), `Missing key in zh-CN.json: ${key}`);
    }
  });

  it("includes all model picker keys and excludes removed legacy keys in both locales", () => {
    const modelPickerKeys = [
      "memberModal.modelFieldA11y",
      "memberModal.modelPickerTitle",
      "memberModal.modelPickerCurrentSummary",
      "memberModal.modelPickerSlotSummary",
      "memberModal.modelPickerSearchPlaceholder",
      "memberModal.modelPickerClearSearch",
      "memberModal.modelPickerNoMatches",
      "memberModal.modelPickerUsedPrimary",
      "memberModal.modelPickerUsedCandidate",
      "memberModal.modelPickerOptionOccupiedA11y",
    ];
    for (const key of modelPickerKeys) {
      assert.ok(en.has(key), `Missing key in en.json: ${key}`);
      assert.ok(zhCN.has(key), `Missing key in zh-CN.json: ${key}`);
    }
    assert.equal(en.has("memberModal.modelPickerBack"), false);
    assert.equal(zhCN.has("memberModal.modelPickerBack"), false);
  });

  it("includes Freefall MCP toggle keys with v0.7.0 copy in both locales", () => {
    const freefallKeys = [
      "settings.general.enableFreefallMcpLabel",
      "settings.general.enableFreefallMcpHint",
    ];
    for (const key of freefallKeys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
    const enHint = en.get("settings.general.enableFreefallMcpHint") ?? "";
    const zhHint = zhCN.get("settings.general.enableFreefallMcpHint") ?? "";
    assert.equal(enHint.includes("team_desktop_qa_lock"), false);
    assert.equal(zhHint.includes("team_desktop_qa_lock"), false);
    assert.ok(enHint.includes("background"));
    assert.ok(enHint.toLowerCase().includes("single-task locking"));
    assert.ok(zhHint.includes("background"));
    assert.ok(zhHint.includes("串行防冲突"));
  });

  it("includes all v0.8.0 desktopQA configuration, validation, and fallback notice keys in both locales", () => {
    const desktopQaKeys = [
      "settings.desktopQA.enabledLabel",
      "settings.desktopQA.enabledHint",
      "settings.desktopQA.strategyLabel",
      "settings.desktopQA.strategyOptions.hybrid",
      "settings.desktopQA.strategyOptions.fast",
      "settings.desktopQA.strategyOptions.explore",
      "settings.desktopQA.strategyHints.hybrid",
      "settings.desktopQA.strategyHints.fast",
      "settings.desktopQA.strategyHints.explore",
      "settings.desktopQA.reuseWorkflowsLabel",
      "settings.desktopQA.reuseWorkflowsHint",
      "settings.desktopQA.performanceReportLabel",
      "settings.desktopQA.performanceReportHint",
      "settings.desktopQA.advancedToggleShow",
      "settings.desktopQA.advancedToggleHide",
      "settings.desktopQA.advancedSummary",
      "settings.desktopQA.settleMsLabel",
      "settings.desktopQA.settleMsHint",
      "settings.desktopQA.framePollMsLabel",
      "settings.desktopQA.framePollMsHint",
      "settings.desktopQA.frameTimeoutMsLabel",
      "settings.desktopQA.frameTimeoutMsHint",
      "settings.desktopQA.maxStepRetriesLabel",
      "settings.desktopQA.maxStepRetriesHint",
      "settings.desktopQA.adaptiveWaitLabel",
      "settings.desktopQA.adaptiveWaitHint",
      "settings.desktopQA.preferPrivateModeLabel",
      "settings.desktopQA.preferPrivateModeHint",
      "settings.desktopQA.preferAccessibilityLabel",
      "settings.desktopQA.preferAccessibilityHint",
      "settings.desktopQA.batchActionsLabel",
      "settings.desktopQA.batchActionsHint",
      "settings.desktopQA.batchVerificationLabel",
      "settings.desktopQA.batchVerificationHint",
      "settings.desktopQA.validationInteger",
      "settings.desktopQA.validationRange",
      "settings.desktopQA.validationTimeoutExceedsSettle",
      "settings.desktopQA.validationSettleBelowTimeout",
      "settings.desktopQA.readonlyNotice",
    ];
    for (const key of desktopQaKeys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
    const enNotice = en.get("settings.desktopQA.readonlyNotice") ?? "";
    const zhNotice = zhCN.get("settings.desktopQA.readonlyNotice") ?? "";
    for (const token of [
      "Background",
      "inherit",
      "explore",
      "xcrun simctl",
      "iOS",
      "bsk",
      "Playwright",
      "Windows",
      "Linux",
      "adb",
    ]) {
      assert.ok(
        enNotice.includes(token),
        `en.json readonlyNotice missing token: ${token}`,
      );
      assert.ok(
        zhNotice.includes(token),
        `zh-CN.json readonlyNotice missing token: ${token}`,
      );
    }
  });

  it("includes all v0.8.2 reload-all-idle-sessions action and toast keys in both locales", () => {
    const reloadKeys = [
      "settings.general.reloadIdleSessionsLabel",
      "settings.general.reloadIdleSessionsHint",
      "settings.general.reloadIdleSessionsAction",
      "settings.general.reloadingIdleSessionsAction",
      "settings.general.reloadIdleSessionsSuccessToast",
      "settings.general.reloadIdleSessionsSuccessWithSkippedToast",
      "settings.general.reloadIdleSessionsNoneToast",
      "settings.general.reloadIdleSessionsNoneWithSkippedToast",
      "settings.general.reloadIdleSessionsPartialErrorToast",
      "settings.general.reloadIdleSessionsErrorToast",
      "settings.general.reloadIdleSessionsFallbackError",
    ];
    for (const key of reloadKeys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
  });

  it("includes all v0.9.0 stale subagent auto-archive switch, action, toast, panel, and slash keys in both locales", () => {
    const v090Keys = [
      "settings.general.autoArchiveStaleLabel",
      "settings.general.autoArchiveStaleHint",
      "settings.general.archiveStaleSubagentsLabel",
      "settings.general.archiveStaleSubagentsHint",
      "settings.general.archiveStaleSubagentsAction",
      "settings.general.archivingStaleSubagentsAction",
      "settings.general.archiveStaleSubagentsSuccessToast",
      "settings.general.archiveStaleSubagentsSuccessWithSkippedToast",
      "settings.general.archiveStaleSubagentsNoneToast",
      "settings.general.archiveStaleSubagentsNoneWithDetailsToast",
      "settings.general.archiveStaleSubagentsPartialErrorToast",
      "settings.general.archiveStaleSubagentsErrorToast",
      "settings.general.archiveStaleSubagentsFallbackError",
      "settings.general.archiveKeptWarmPart",
      "settings.general.archiveSkippedBusyPart",
      "settings.general.archiveSkippedWorktreePart",
      "settings.general.archiveListSeparator",
      "panel.archiveStaleSubagentsAction",
      "panel.archivingStaleSubagentsAction",
      "slash.argumentHint",
      "slash.invalidArgs",
      "slash.pruneRequiresCommander",
    ];
    for (const key of v090Keys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
    assert.ok((en.get("slash.argumentHint") ?? "").includes("prune"));
    assert.ok((zhCN.get("slash.argumentHint") ?? "").includes("prune"));
    assert.ok((en.get("slash.invalidArgs") ?? "").includes("prune"));
    assert.ok((zhCN.get("slash.invalidArgs") ?? "").includes("prune"));
  });

  it("includes all v0.10.0 desktopQA status panel, decider/planner, reliability switches, and v0.3.0 copy in both locales", () => {
    const v010Keys = [
      "settings.desktopQA.deciderLabel",
      "settings.desktopQA.deciderHint",
      "settings.desktopQA.deciderOptions.inherit",
      "settings.desktopQA.deciderOptions.openaiLuna",
      "settings.desktopQA.deciderOptions.geminiDecision2",
      "settings.desktopQA.plannerLabel",
      "settings.desktopQA.plannerHint",
      "settings.desktopQA.plannerOptions.inherit",
      "settings.desktopQA.plannerOptions.ollamaTerra",
      "settings.desktopQA.plannerOptions.openaiCompatibleTerra",
      "settings.desktopQA.requireOutcomeCheckLabel",
      "settings.desktopQA.requireOutcomeCheckHint",
      "settings.desktopQA.requireVisualVerificationLabel",
      "settings.desktopQA.requireVisualVerificationHint",
      "settings.desktopQA.allowLocalRecoveryLabel",
      "settings.desktopQA.allowLocalRecoveryHint",
      "settings.desktopQA.statusPanel.title",
      "settings.desktopQA.statusPanel.refreshAction",
      "settings.desktopQA.statusPanel.refreshingAction",
      "settings.desktopQA.statusPanel.loading",
      "settings.desktopQA.statusPanel.unavailable",
      "settings.desktopQA.statusPanel.errorPrefix",
      "settings.desktopQA.statusPanel.notInstalled",
      "settings.desktopQA.statusPanel.connectionTitle",
      "settings.desktopQA.statusPanel.permissionsTitle",
      "settings.desktopQA.statusPanel.modelsAxTitle",
      "settings.desktopQA.statusPanel.lockTitle",
      "settings.desktopQA.statusPanel.metricsTitle",
      "settings.desktopQA.statusPanel.microphoneNote",
      "settings.desktopQA.statusPanel.talkShortcutNote",
      "settings.desktopQA.statusPanel.geminiStates.not-configured",
      "settings.desktopQA.statusPanel.geminiStates.pending-auth",
      "settings.desktopQA.statusPanel.geminiStates.ready",
      "settings.desktopQA.statusPanel.lockHolders.idle",
      "settings.desktopQA.statusPanel.lockHolders.current-team",
      "settings.desktopQA.statusPanel.lockHolders.other-workspace",
      "settings.desktopQA.statusPanel.lockHolders.external-busy",
      "settings.desktopQA.statusPanel.lockHolders.recovering",
      "settings.desktopQA.statusPanel.noMetrics",
      "settings.desktopQA.statusPanel.p50P95Value",
      "settings.desktopQA.statusPanel.axReasons.ax-table-unavailable",
      "settings.desktopQA.statusPanel.reasons.awaiting-confirmation",
      "settings.desktopQA.statusPanel.outcomes.needs_input",
      "settings.desktopQA.statusPanel.verifications.passed",
    ];
    for (const key of v010Keys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
    const enHint = en.get("settings.general.enableFreefallMcpHint") ?? "";
    const zhHint = zhCN.get("settings.general.enableFreefallMcpHint") ?? "";
    const enNotice = en.get("settings.desktopQA.readonlyNotice") ?? "";
    const zhNotice = zhCN.get("settings.desktopQA.readonlyNotice") ?? "";
    for (const text of [enHint, zhHint, enNotice, zhNotice]) {
      assert.ok(text.includes("outcome"), `Expected v0.3.0 outcome wording in: ${text}`);
      assert.ok(text.includes("v0.3.0"), `Expected v0.3.0 version wording in: ${text}`);
    }
  });

  it("includes v0.11.0 3-tab settings and commander session auto-rename locale keys", () => {
    const v011Keys = [
      "settings.overview.teamModeLabel",
      "settings.overview.desktopQaLabel",
      "settings.overview.statusSaved",
      "settings.overview.statusSaving",
      "settings.overview.statusPaused",
      "settings.overview.statusError",
      "settings.tabs.orchestration",
      "settings.tabs.desktopQa",
      "settings.tabs.general",
      "settings.tabs.desktopQaBadgeOn",
      "settings.tabs.desktopQaBadgeAlert",
      "settings.orchestration.editingPresetLabel",
      "settings.orchestration.editingPresetHint",
      "settings.orchestration.managePresetsAction",
      "settings.orchestration.managePresetsTitle",
      "settings.orchestration.commanderRulesAction",
      "settings.orchestration.commanderRulesTitle",
      "settings.orchestration.previewPromptAction",
      "settings.orchestration.previewPromptTitle",
      "settings.orchestration.extraInstructionsCharCount",
      "settings.orchestration.coreMembersTitle",
      "settings.orchestration.onDemandMembersTitle",
      "settings.orchestration.extraCandidatesBadge",
      "settings.orchestration.catalogSyncTitle",
      "settings.orchestration.catalogSyncSummaryError",
      "settings.desktopQA.disabledGuideTitle",
      "settings.desktopQA.disabledGuideBody",
      "settings.desktopQA.coreSectionTitle",
      "settings.desktopQA.healthAccordionTitle",
      "settings.desktopQA.healthSummaryConnected",
      "settings.desktopQA.healthSummaryDisconnected",
      "settings.desktopQA.healthAlertNotInstalled",
      "settings.desktopQA.healthAlertGeminiUnready",
      "settings.desktopQA.noticeAccordionTitle",
      "settings.generalTab.maintenanceTitle",
      "settings.generalTab.behaviorTitle",
      "settings.generalTab.excludedDirsAccordionTitle",
      "settings.generalTab.dangerZoneTitle",
      "panel.segmentAuto",
      "panel.segmentOn",
      "panel.segmentOff",
      "panel.compactReloadAction",
      "panel.rosterAccordionTitle",
      "panel.moreInfoTitle",
      "panel.workspacePathLabel",
      "panel.presetIdLabel",
      "panel.sessionTitle.label",
      "panel.sessionTitle.statusDisabled",
      "panel.sessionTitle.statusActive",
      "panel.sessionTitle.statusPausedExternal",
      "panel.sessionTitle.enableAction",
      "panel.sessionTitle.reauthorizeAction",
      "panel.sessionTitle.disableAction",
      "panel.sessionTitle.updatingAction",
      "panel.sessionTitle.unavailableHint",
      "panel.sessionTitle.unavailableFallback",
      "panel.sessionTitle.reasons.server-id-unavailable",
      "panel.sessionTitle.reasons.host-mismatch",
      "panel.sessionTitle.reasons.cli-unavailable",
      "panel.sessionTitle.reasons.cli-timeout",
      "panel.sessionTitle.reasons.invalid-response",
      "panel.sessionTitle.reasons.aborted",
      "panel.sessionTitle.reasons.cli-failed",
      "panel.sessionTitle.enabledReloadedToast",
      "panel.sessionTitle.enabledPendingReloadToast",
      "panel.sessionTitle.disabledReloadedToast",
      "panel.sessionTitle.disabledPendingReloadToast",
      "panel.sessionTitle.failedToast",
    ];
    for (const key of v011Keys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
  });

  it("includes v0.11.1 global allowCommanderSessionRename settings keys in both locales", () => {
    const v0111Keys = [
      "settings.general.allowCommanderSessionRenameLabel",
      "settings.general.allowCommanderSessionRenameHint",
    ];
    for (const key of v0111Keys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
    const enHint = en.get("settings.general.allowCommanderSessionRenameHint") ?? "";
    const zhHint = zhCN.get("settings.general.allowCommanderSessionRenameHint") ?? "";
    assert.equal(enHint.includes("team_rename_session"), false);
    assert.ok(enHint.includes("Paseo CLI"));
    assert.equal(zhHint.includes("team_rename_session"), false);
    assert.ok(zhHint.includes("Paseo CLI"));
  });

  it("includes all v0.12.0 ComposerTeamPill, nested commander panel, command center, and agent-scoped /team keys in both locales", () => {
    const v012Keys = [
      "composer.autoDescNestedDefault",
      "composer.autoDescWorkspaceDisabled",
      "composer.autoDescExcludedDirectory",
      "composer.loadingLabel",
      "composer.errorLabel",
      "composer.globalDisabledLabel",
      "composer.globalDisabledHint",
      "composer.openSettingsAction",
      "composer.retryAction",
      "composer.rootDefaultLabel",
      "composer.rootOffLabel",
      "composer.nestedActiveLabel",
      "composer.nestedOffLabel",
      "composer.unmanagedChildLabel",
      "composer.unmanagedChildPendingLabel",
      "composer.memberLabel",
      "composer.conflictLabel",
      "composer.pendingReloadSuffix",
      "composer.limitedToolsSuffix",
      "composer.popoverTitle",
      "composer.parentLabel",
      "composer.roleLabel",
      "composer.presetLabel",
      "composer.excludedDirectoryHint",
      "composer.pendingReloadTitle",
      "composer.pendingReloadIdleHint",
      "composer.pendingReloadBusyHint",
      "composer.pendingReloadNotIdleHint",
      "composer.reloadNowAction",
      "composer.reloadingAction",
      "composer.capabilitiesLimitedTitle",
      "composer.capabilityReasons.tools-unavailable",
      "composer.capabilityReasons.prompt-unavailable",
      "composer.capabilityReasons.disabled-tools",
      "composer.capabilityReasons.disabled-tools-generic",
      "composer.unmanagedChildHint",
      "composer.historicalConfirmationTitle",
      "composer.historicalConfirmationHint",
      "composer.enableNestedCommanderAction",
      "composer.enableNestedCommanderPresetLabel",
      "composer.disableNestedCommanderAction",
      "composer.disableNestedCommanderLabelManagedHint",
      "composer.memberReadOnlyHint",
      "composer.conflictReasons.parent-mismatch",
      "composer.conflictReasons.role-and-commander-conflict",
      "composer.conflictReasons.unknown",
      "composer.modeSavedReloadedToast",
      "composer.modeSavedPendingReloadToast",
      "composer.modeUpdateFailedToast",
      "composer.labelManagedBlockedToast",
      "composer.modeSectionTitle",
      "composer.presetSectionTitle",
      "composer.loadingDetail",
      "panel.nestedCommanderBadge",
      "panel.unmanagedChildBadge",
      "panel.historicalPendingBadge",
      "panel.conflictBadge",
      "panel.parentAssociationLabel",
      "panel.roleGroupOwnerLabel",
      "panel.reloadIdleOnlyHint",
      "panel.unmanagedChildNoticeTitle",
      "panel.unmanagedChildNoticeBody",
      "panel.unmanagedChildHistoricalHint",
      "panel.enableNestedCommanderAction",
      "panel.enablingNestedCommanderAction",
      "panel.disableNestedCommanderAction",
      "panel.disableNestedCommanderLabelHint",
      "panel.conflictNoticeTitle",
      "panel.memberSessionHint",
      "commands.toggleGlobalDisabled",
      "commands.toggleBlockedMember",
      "commands.toggleBlockedConflict",
      "commands.toggleBlockedUnsupported",
      "commands.toggleUnmanagedChildConfirm",
      "commands.sessionActionInProgress",
      "slash.resetOverridesRequiresCommander",
      "slash.memberCannotSwitchMode",
      "slash.conflictCannotSwitchMode",
      "slash.unmanagedChildConfirmRequired",
      "slash.unsupportedSessionKind",
      "slash.globalDisabled",
    ];
    for (const key of v012Keys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
  });

  it("includes all v0.13.0 read-only message queue badge and detail keys in both locales", () => {
    const v013QueueKeys = [
      "panel.queueUnknownBadge",
      "panel.queueHeldBadge",
      "panel.queueHeldCountBadge",
      "panel.queueQueuedBadge",
      "panel.queueQueuedCommanderBadge",
      "panel.queueHumanDetail",
      "panel.queueWaitLessThanMinute",
      "panel.queueWaitMinutes",
    ];
    for (const key of v013QueueKeys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
    assert.equal(en.get("panel.queueUnknownBadge"), "Queue unknown");
    assert.equal(zhCN.get("panel.queueUnknownBadge"), "队列未知");
    assert.equal(en.get("panel.queueHeldBadge"), "Queue paused");
    assert.equal(zhCN.get("panel.queueHeldBadge"), "队列暂停");
    assert.equal(en.get("panel.queueWaitLessThanMinute"), "Oldest <1m");
    assert.equal(zhCN.get("panel.queueWaitLessThanMinute"), "最早等待 <1 分钟");
  });

  it("includes all v0.14.0 Freefall v0.3.1 diagnostics, fallback policy, and refresh enum keys in both locales", () => {
    const v014Keys = [
      "settings.desktopQA.healthAlertModelQuotaOrAuth",
      "settings.desktopQA.healthAlertExecutionBlocked",
      "settings.desktopQA.healthAlertModelDegraded",
      "settings.desktopQA.healthAlertFrameOrTarget",
      "settings.desktopQA.healthAlertUpgradePermission",
      "settings.desktopQA.deciderPolicy.title",
      "settings.desktopQA.deciderPolicy.summaryEnabled",
      "settings.desktopQA.deciderPolicy.summaryDisabled",
      "settings.desktopQA.deciderPolicy.fallbackEnabledLabel",
      "settings.desktopQA.deciderPolicy.fallbackEnabledHint",
      "settings.desktopQA.deciderPolicy.fallbackProvidersLabel",
      "settings.desktopQA.deciderPolicy.fallbackProvidersHint",
      "settings.desktopQA.deciderPolicy.authorizedProvidersLabel",
      "settings.desktopQA.deciderPolicy.authorizedProvidersHint",
      "settings.desktopQA.deciderPolicy.noAuthorizedOverlapHint",
      "settings.desktopQA.deciderPolicy.maxRetriesLabel",
      "settings.desktopQA.deciderPolicy.maxRetriesHint",
      "settings.desktopQA.deciderPolicy.maxRetriesOptions.zero",
      "settings.desktopQA.deciderPolicy.maxRetriesOptions.one",
      "settings.desktopQA.deciderPolicy.detectQuotaExhaustionLabel",
      "settings.desktopQA.deciderPolicy.detectQuotaExhaustionHint",
      "settings.desktopQA.deciderPolicy.reportActualBackendLabel",
      "settings.desktopQA.deciderPolicy.reportActualBackendHint",
      "settings.desktopQA.deciderPolicy.scopeNotice",
      "settings.desktopQA.refresh.recheckState.not_requested",
      "settings.desktopQA.refresh.recheckState.pending_authorized_check",
      "settings.desktopQA.refresh.recheckState.verified_available",
      "settings.desktopQA.refresh.recheckState.still_blocked",
      "settings.desktopQA.refresh.recheckState.unavailable",
      "settings.desktopQA.refresh.message.disabled",
      "settings.desktopQA.refresh.message.diagnostics_refreshed",
      "settings.desktopQA.refresh.message.refresh_failed",
      "settings.desktopQA.refresh.message.not_requested",
      "settings.desktopQA.refresh.message.pending_authorized_check",
      "settings.desktopQA.refresh.message.verified_available",
      "settings.desktopQA.refresh.message.still_blocked",
      "settings.desktopQA.refresh.message.unavailable",
      "settings.desktopQA.refresh.error.disabled",
      "settings.desktopQA.refresh.error.not_configured",
      "settings.desktopQA.refresh.error.not_authorized",
      "settings.desktopQA.refresh.error.unavailable",
      "settings.desktopQA.refresh.error.timeout",
      "settings.desktopQA.refresh.error.refresh_failed",
      "settings.desktopQA.refresh.error.quota_exhausted",
      "settings.desktopQA.refresh.error.rate_limited",
      "settings.desktopQA.refresh.error.authentication_failed",
      "settings.desktopQA.refresh.error.provider_unavailable",
      "settings.desktopQA.refresh.error.unknown",
      "settings.desktopQA.statusPanel.refreshDiagnosticsAction",
      "settings.desktopQA.statusPanel.recheckModelsAction",
      "settings.desktopQA.statusPanel.recheckingModelsAction",
      "settings.desktopQA.statusPanel.cliVersionLabel",
      "settings.desktopQA.statusPanel.coreVersionLabel",
      "settings.desktopQA.statusPanel.diagnosticCheckedAtLabel",
      "settings.desktopQA.statusPanel.upgradeReminder",
      "settings.desktopQA.statusPanel.upgradeFlags.clientUpgraded",
      "settings.desktopQA.statusPanel.upgradeFlags.clientRestarted",
      "settings.desktopQA.statusPanel.upgradeFlags.versionMismatch",
      "settings.desktopQA.statusPanel.clientAppPermissionNote",
      "settings.desktopQA.statusPanel.readerAxTrustedLabel",
      "settings.desktopQA.statusPanel.readerAxTrustedNote",
      "settings.desktopQA.statusPanel.axTrustStates.trusted",
      "settings.desktopQA.statusPanel.axTrustStates.untrusted",
      "settings.desktopQA.statusPanel.actualDecisionBackendLabel",
      "settings.desktopQA.statusPanel.plannerHealthLabel",
      "settings.desktopQA.statusPanel.deciderHealthLabel",
      "settings.desktopQA.statusPanel.retryPausedNotice",
      "settings.desktopQA.statusPanel.modelHealthStates.available",
      "settings.desktopQA.statusPanel.modelHealthStates.rate_limited",
      "settings.desktopQA.statusPanel.modelHealthStates.quota_exhausted",
      "settings.desktopQA.statusPanel.modelHealthStates.authentication_failed",
      "settings.desktopQA.statusPanel.modelHealthStates.timeout",
      "settings.desktopQA.statusPanel.modelHealthStates.provider_unavailable",
      "settings.desktopQA.statusPanel.modelHealthStates.local_fallback",
      "settings.desktopQA.statusPanel.modelHealthStates.unknown",
      "settings.desktopQA.statusPanel.executionPathLabel",
      "settings.desktopQA.statusPanel.semanticDiscoveryLabel",
      "settings.desktopQA.statusPanel.officialTableExecutionLabel",
      "settings.desktopQA.statusPanel.pixelExecutionLabel",
      "settings.desktopQA.statusPanel.axV2ReasonLabel",
      "settings.desktopQA.statusPanel.executionPaths.official-table",
      "settings.desktopQA.statusPanel.executionPaths.verified-pixel",
      "settings.desktopQA.statusPanel.executionPaths.explore",
      "settings.desktopQA.statusPanel.executionPaths.blocked",
      "settings.desktopQA.statusPanel.axV2Reasons.geometry-unverified",
      "settings.desktopQA.statusPanel.axV2Reasons.session-mismatch",
      "settings.desktopQA.statusPanel.axV2Reasons.stale-frame",
      "settings.desktopQA.statusPanel.axV2Reasons.mapping-unverified",
      "settings.desktopQA.statusPanel.axV2Reasons.target-ambiguous",
      "settings.desktopQA.statusPanel.axV2Reasons.target-occluded",
      "settings.desktopQA.statusPanel.axV2Reasons.target-not-visible",
      "settings.desktopQA.statusPanel.frameHealthLabel",
      "settings.desktopQA.statusPanel.frameAffectsAssertionNote",
      "settings.desktopQA.statusPanel.frameHealthStates.privacy_masked",
      "settings.desktopQA.statusPanel.frameHealthStates.screen_permission_missing",
      "settings.desktopQA.statusPanel.frameHealthStates.empty_capture",
      "settings.desktopQA.statusPanel.frameHealthStates.target_unbound",
      "settings.desktopQA.statusPanel.frameHealthStates.dark_ui",
      "settings.desktopQA.statusPanel.frameHealthStates.static_frame",
      "settings.desktopQA.statusPanel.frameHealthStates.stream_interrupted",
      "settings.desktopQA.statusPanel.frameHealthStates.unknown",
      "settings.desktopQA.statusPanel.targetPhaseLabel",
      "settings.desktopQA.statusPanel.targetPhases.unverified",
      "settings.desktopQA.statusPanel.targetPhases.checking",
      "settings.desktopQA.statusPanel.targetPhases.launching",
      "settings.desktopQA.statusPanel.targetPhases.waiting-window",
      "settings.desktopQA.statusPanel.targetPhases.waiting-page",
      "settings.desktopQA.statusPanel.targetPhases.ready",
      "settings.desktopQA.statusPanel.targetPhases.lost",
      "settings.desktopQA.statusPanel.targetPhases.blocked",
      "settings.desktopQA.statusPanel.lastResultStatusLabel",
      "settings.desktopQA.statusPanel.resultStatuses.passed",
      "settings.desktopQA.statusPanel.resultStatuses.failed",
      "settings.desktopQA.statusPanel.resultStatuses.needs_user_input",
      "settings.desktopQA.statusPanel.resultStatuses.blocked_by_permission",
      "settings.desktopQA.statusPanel.resultStatuses.blocked_by_quota",
      "settings.desktopQA.statusPanel.resultStatuses.blocked_by_confirmation",
      "settings.desktopQA.statusPanel.resultStatuses.execution_completed_unverified",
      "settings.desktopQA.statusPanel.resultStatuses.stopped_no_progress",
      "settings.desktopQA.statusPanel.resultStatuses.target_unavailable",
      "settings.desktopQA.statusPanel.resultStatuses.cancelled",
      "settings.desktopQA.statusPanel.splitCounts.settleTimeouts",
      "settings.desktopQA.statusPanel.splitCounts.decisionTimeouts",
      "settings.desktopQA.statusPanel.splitCounts.riskTimeouts",
      "settings.desktopQA.statusPanel.splitCounts.outerPlanCount",
      "settings.desktopQA.statusPanel.splitCounts.noProgressStreak",
      "settings.desktopQA.statusPanel.splitCounts.confirmationCount",
      "settings.desktopQA.statusPanel.splitCounts.quotaEvents",
      "settings.desktopQA.statusPanel.splitCounts.rateLimitEvents",
      "settings.desktopQA.statusPanel.unavailableValue",
    ];
    for (const key of v014Keys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
    assert.match(en.get("settings.desktopQA.deciderPolicy.scopeNotice") ?? "", /freefall_run_task/);
    assert.match(zhCN.get("settings.desktopQA.deciderPolicy.scopeNotice") ?? "", /freefall_run_task/);
  });

  it("includes all v0.15.0 Swarm mode and 1-128 concurrency keys in both locales", () => {
    const v015Keys = [
      "settings.overview.swarmModeLabel",
      "settings.overview.swarmStatusOff",
      "settings.overview.swarmStatusExpired",
      "settings.overview.swarmStatusManual",
      "settings.overview.swarmStatusActiveTimed",
      "settings.overview.swarmStatusActiveManual",
      "settings.overview.swarmEnableAction",
      "settings.overview.swarmDisableAction",
      "settings.overview.swarmReenableAction",
      "settings.orchestration.swarmConcurrencyBadge",
      "settings.swarm.title",
      "settings.swarm.subtitleOff",
      "settings.swarm.subtitleActiveTimed",
      "settings.swarm.subtitleActiveManual",
      "settings.swarm.subtitleExpired",
      "settings.swarm.badgeActive",
      "settings.swarm.badgeExpired",
      "settings.swarm.badgeOff",
      "settings.swarm.strategyMultiplierShort",
      "settings.swarm.strategyTargetShort",
      "settings.swarm.switchLabel",
      "settings.swarm.switchHint",
      "settings.swarm.expiredNotice",
      "settings.swarm.reenableAction",
      "settings.swarm.configureAction",
      "settings.swarm.collapseAction",
      "settings.swarm.modeLabel",
      "settings.swarm.modeMultiplier",
      "settings.swarm.modeTarget",
      "settings.swarm.multiplierLabel",
      "settings.swarm.multiplierHint",
      "settings.swarm.multiplierCustomLabel",
      "settings.swarm.targetLabel",
      "settings.swarm.targetHint",
      "settings.swarm.targetCustomLabel",
      "settings.swarm.durationLabel",
      "settings.swarm.durationHint",
      "settings.swarm.durationHoursOption",
      "settings.swarm.durationManualOption",
      "settings.swarm.safetyNoticeTitle",
      "settings.swarm.safetyNoticeBody",
      "memberModal.maxConcurrencyRangeHint",
      "memberModal.maxConcurrencyInputA11y",
      "panel.swarm.label",
      "panel.swarm.statusOff",
      "panel.swarm.statusExpired",
      "panel.swarm.statusActiveTimed",
      "panel.swarm.statusActiveManual",
      "panel.swarm.strategyMultiplierShort",
      "panel.swarm.strategyTargetShort",
      "panel.swarm.enableAction",
      "panel.swarm.disableAction",
      "panel.swarm.reenableAction",
      "panel.swarm.updatingAction",
      "panel.swarm.enabledToast",
      "panel.swarm.disabledToast",
      "panel.swarm.failedToast",
      "panel.swarm.effectiveConcurrencyBadge",
    ];
    for (const key of v015Keys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
    assert.ok((en.get("memberModal.maxConcurrencyHint") ?? "").includes("1–128"));
    assert.ok((zhCN.get("memberModal.maxConcurrencyHint") ?? "").includes("1–128"));
  });

  it("includes all v0.16.0 Swarm provider scope and policy keys in both locales", () => {
    const v016Keys = [
      "settings.orchestration.swarmProviderOverriddenBadge",
      "settings.orchestration.swarmProviderOverriddenHint",
      "settings.orchestration.swarmPoolTrimmedBadge",
      "settings.orchestration.swarmPoolTrimmedHint",
      "settings.swarm.providerScopeLabel",
      "settings.swarm.providerScopeHint",
      "settings.swarm.providerAllOption",
      "settings.swarm.providerOfflineTag",
      "settings.swarm.useAllProvidersToClearToast",
      "settings.swarm.providerPolicyLabel",
      "settings.swarm.providerPolicyFilter",
      "settings.swarm.providerPolicyOverride",
      "settings.swarm.providerPolicyFilterHint",
      "settings.swarm.providerPolicyOverrideHint",
      "panel.swarm.scopeUpdatedToast",
      "panel.swarm.providerOverriddenBadge",
      "panel.swarm.poolTrimmedBadge",
      "panel.swarm.scopeToggleAction",
      "panel.swarm.providerAllOption",
      "panel.swarm.providerOfflineTag",
      "panel.swarm.useAllProvidersHint",
      "panel.swarm.useAllProvidersToClearToast",
      "panel.swarm.loadingProvidersHint",
      "panel.swarm.catalogLoadFailedHint",
      "panel.swarm.retryProvidersAction",
      "panel.swarm.expirySyncingModelHint",
      "panel.swarm.expiryRefreshFailedHint",
      "panel.swarm.refreshAfterExpiryAction",
      "panel.swarm.providerPolicyFilter",
      "panel.swarm.providerPolicyOverride",
      "panel.swarm.providerPolicyFilterHint",
      "panel.swarm.providerPolicyOverrideHint",
      "rosterTimeline.swarmProviderOverriddenBadge",
    ];
    for (const key of v016Keys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
  });

  it("includes v0.16.0 Wave 11 shared total team cap, total capacity badges, and Standby/待命 slot copy in both locales", () => {
    const wave11Keys = [
      "panel.swarm.totalCapacityBadge",
      "panel.swarm.totalCapacityUnknownBadge",
      "rosterTimeline.swarmTotalCapacityBadge",
      "rosterTimeline.swarmTotalCapacityUnknownBadge",
    ];
    for (const key of wave11Keys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }

    // Slot summary badges use 待命 / Standby while single-agent idle status stays 空闲 / Idle
    assert.equal(zhCN.get("panel.slotSummaryBadge"), "运行 {{running}}/{{max}} · 待命 {{idle}}");
    assert.equal(en.get("panel.slotSummaryBadge"), "Running {{running}}/{{max}} · Standby {{idle}}");
    assert.equal(zhCN.get("panel.roleGroupSlots"), "运行 {{running}} · 待命 {{idle}}");
    assert.equal(en.get("panel.roleGroupSlots"), "Running {{running}} · Standby {{idle}}");
    assert.equal(zhCN.get("rosterTimeline.slotSummaryBadge"), "运行 {{running}}/{{max}} · 待命 {{idle}}");
    assert.equal(en.get("rosterTimeline.slotSummaryBadge"), "Running {{running}}/{{max}} · Standby {{idle}}");
    assert.equal(zhCN.get("rosterTimeline.slotSummaryUnknownBadge"), "上限 {{max}} · 占用未知");
    assert.equal(en.get("rosterTimeline.slotSummaryUnknownBadge"), "Cap {{max}} · Usage unknown");
    assert.equal(zhCN.get("panel.agentStatuses.idle"), "空闲");
    assert.equal(en.get("panel.agentStatuses.idle"), "Idle");

    // Swarm target mode uses Total team cap / 全团队总上限 and keeps {{max}} placeholder
    assert.equal(zhCN.get("settings.swarm.modeTarget"), "全团队总上限");
    assert.equal(en.get("settings.swarm.modeTarget"), "Total team cap");
    assert.equal(zhCN.get("settings.swarm.strategyTargetShort"), "总上限 {{target}}");
    assert.equal(en.get("settings.swarm.strategyTargetShort"), "Total cap {{target}}");
    assert.equal(zhCN.get("panel.swarm.strategyTargetShort"), "总上限 {{target}}");
    assert.equal(en.get("panel.swarm.strategyTargetShort"), "Total cap {{target}}");
    assert.ok((zhCN.get("settings.swarm.targetLabel") ?? "").includes("{{max}}"));
    assert.ok((en.get("settings.swarm.targetLabel") ?? "").includes("{{max}}"));
    assert.ok((zhCN.get("settings.swarm.targetHint") ?? "").includes("总池"));
    assert.ok((en.get("settings.swarm.targetHint") ?? "").includes("shared pool"));
  });

  it("includes all v0.17.0 True Swarm maxDepth, preview role kind, panel tree/tasks/feed/watchdog, and roster progress keys in both locales", () => {
    const v017Keys = [
      "settings.swarm.maxDepthLabel",
      "settings.swarm.maxDepth1",
      "settings.swarm.maxDepth2",
      "settings.swarm.maxDepthHint",
      "settings.swarm.previewRoleKindLabel",
      "settings.swarm.previewRoleKindWorker",
      "settings.swarm.previewRoleKindLead",
      "settings.swarm.previewRoleKindHelper",
      "settings.preview.targetLabel",
      "settings.preview.targetCommander",
      "panel.slotSummaryWithReservedBadge",
      "panel.swarm.totalCapacityAuthoritativeBadge",
      "panel.swarm.subtabs.tree",
      "panel.swarm.subtabs.tasks",
      "panel.swarm.subtabs.feed",
      "panel.swarm.roleKinds.commander",
      "panel.swarm.roleKinds.lead",
      "panel.swarm.roleKinds.worker",
      "panel.swarm.roleKinds.helper",
      "panel.swarm.authoritativeCapacityBadge",
      "panel.swarm.authoritativeCapacityUncappedBadge",
      "panel.swarm.authoritativeCapacityUnknownBadge",
      "panel.swarm.authoritativeCapacityOversubscribedBadge",
      "panel.swarm.authoritativeCapacityEstimatedBadge",
      "panel.swarm.pendingWakeupCountBadge",
      "panel.swarm.taskStatuses.pending",
      "panel.swarm.taskStatuses.claimed",
      "panel.swarm.taskStatuses.in_progress",
      "panel.swarm.taskStatuses.blocked",
      "panel.swarm.taskStatuses.done",
      "panel.swarm.taskStatuses.failed",
      "panel.swarm.taskStatuses.cancelled",
      "panel.swarm.integrationStatuses.unmerged",
      "panel.swarm.integrationStatuses.merged",
      "panel.swarm.integrationStatuses.none",
      "panel.swarm.integrationStatuses.pending_review",
      "panel.swarm.integrationStatuses.accepted",
      "panel.swarm.messageKinds.finding",
      "panel.swarm.messageKinds.contract",
      "panel.swarm.messageKinds.mention",
      "panel.swarm.messageKinds.evidence",
      "panel.swarm.watchdogBannerTitle",
      "panel.swarm.watchdogSummaryError",
      "panel.swarm.watchdogSummaryWarn",
      "panel.swarm.watchdogSummaryInfo",
      "panel.slotSummaryWithAvailableBadge",
      "panel.slotSummaryWithReservedAndAvailableBadge",
      "panel.swarm.watchdogBottleneckLabel",
      "panel.swarm.bottlenecks.none",
      "panel.swarm.bottlenecks.insufficient_tasks",
      "panel.swarm.bottlenecks.dependency_wait",
      "panel.swarm.bottlenecks.capacity_limit",
      "panel.swarm.bottlenecks.provider_scope",
      "panel.swarm.bottlenecks.permission_wait",
      "panel.swarm.bottlenecks.desktop_lock",
      "panel.swarm.bottlenecks.snapshot_corrupt",
      "panel.swarm.bottlenecks.draining",
      "panel.swarm.warningKinds.reservation_timeout",
      "panel.swarm.warningKinds.claimed_not_started",
      "panel.swarm.warningKinds.progress_stale",
      "panel.swarm.warningKinds.suspected_stall",
      "panel.swarm.warningKinds.agent_exited_unsubmitted",
      "panel.swarm.warningKinds.awaiting_permission",
      "panel.swarm.warningKinds.awaiting_desktop_lock",
      "panel.swarm.warningKinds.awaiting_dependency",
      "panel.swarm.warningKinds.capacity_oversubscribed",
      "panel.swarm.warningKinds.depth_overflow",
      "panel.swarm.warningKinds.snapshot_corrupt",
      "panel.swarm.boardLoading",
      "panel.swarm.boardDetailErrorFallback",
      "panel.swarm.detailUnavailableError",
      "panel.swarm.detailLoadFailed",
      "panel.swarm.expandDetailsAction",
      "panel.swarm.collapseDetailsAction",
      "panel.swarm.emptyTasks",
      "panel.swarm.emptyFeed",
      "panel.swarm.emptyTree",
      "panel.swarm.snapshotCorruptNotice",
      "panel.swarm.pendingWakeupBadge",
      "panel.swarm.waitingOnLabel",
      "panel.swarm.taskDeps",
      "panel.swarm.worktreeBranchBadge",
      "panel.swarm.orphanNodeBadge",
      "panel.swarm.depthOverflowBadge",
      "panel.swarm.maxDepthBadge",
      "rosterTimeline.swarmProgressBadge",
      "rosterTimeline.swarmProgressWithAlertsBadge",
      "rosterTimeline.swarmProgressBlockedSuffix",
      "rosterTimeline.swarmProgressDrainingSuffix",
    ];
    for (const key of v017Keys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
    assert.equal(
      zhCN.get("panel.swarm.authoritativeCapacityBadge"),
      "运行 {{running}} · 预留 {{reserved}} · 剩 {{available}} / {{cap}}",
    );
    assert.equal(
      zhCN.get("rosterTimeline.swarmProgressBadge"),
      "Swarm 任务 {{done}}/{{total}} · 进行 {{inProgress}} · 预留 {{reserved}}",
    );
  });

  it("includes all v0.18.0 Wave 2C project teams, AI planner, and dashboard slash keys in both locales", () => {
    const v018Wave2cKeys = [
      "settings.orchestration.projectTeamsAction",
      "settings.orchestration.aiPlannerAction",
      "settings.presets.setDefaultToast",
      "settings.projectTeams.modalTitle",
      "settings.projectTeams.subtitle",
      "settings.projectTeams.tabs.discoverImport",
      "settings.projectTeams.tabs.exportPreset",
      "settings.projectTeams.discoverFilesAction",
      "settings.projectTeams.preview.untrustedStrippedNotice",
      "settings.projectTeams.preview.savedLocalMemberNameHint",
      "settings.projectTeams.preview.desktopQaWarning",
      "settings.projectTeams.preview.modelUnavailableWarning",
      "settings.projectTeams.preview.importAsNewPresetAction",
      "settings.projectTeams.export.copyJsonAction",
      "settings.projectTeams.export.exportFileAction",
      "settings.projectTeams.export.emptyPresetError",
      "settings.projectTeams.export.tooManyMembersError",
      "settings.projectTeams.export.exceedsMaxBytesError",
      "settings.projectTeams.export.serializeFailedError",
      "settings.projectTeams.export.overwriteTitle",
      "settings.projectTeams.export.overwriteDescriptionDiff",
      "settings.projectTeams.export.overwritePurposeChangedTag",
      "settings.projectTeams.export.overwriteDiffFailedError",
      "settings.projectTeams.export.overwriteUnparsedBlockedHint",
      "settings.projectTeams.export.confirmOverwriteLabel",
      "settings.projectTeams.export.writeUnsupportedError",
      "settings.projectTeams.export.contentChangedError",
      "settings.teamPlanner.modalTitle",
      "settings.teamPlanner.subtitle",
      "settings.teamPlanner.safetyNotice",
      "settings.teamPlanner.scopedCatalogLoadingStatus",
      "settings.teamPlanner.scopedCatalogErrorStatus",
      "settings.teamPlanner.composerTargetUnavailableHint",
      "settings.teamPlanner.preparePromptAction",
      "settings.teamPlanner.insertComposerAction",
      "settings.teamPlanner.copyPromptAction",
      "settings.teamPlanner.readTimelineAction",
      "settings.teamPlanner.validateProposalAction",
      "settings.teamPlanner.preview.savePresetAction",
    ];
    for (const key of v018Wave2cKeys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
    }
    // R3-P2-5 / R3-P2-6: slug hints must match ProjectTeamSlugSchema (no underscores, reserved & sensitive patterns anywhere)
    assert.match(en.get("settings.projectTeams.export.invalidSlugHint") ?? "", /no underscores/i);
    assert.match(en.get("settings.projectTeams.export.invalidSlugHint") ?? "", /nonce/i);
    assert.match(en.get("settings.projectTeams.export.invalidSlugHint") ?? "", /anywhere/i);
    assert.match(zhCN.get("settings.projectTeams.export.invalidSlugHint") ?? "", /不允许下划线/);
    assert.match(zhCN.get("settings.projectTeams.export.invalidSlugHint") ?? "", /nonce/i);
    assert.match(zhCN.get("settings.projectTeams.export.invalidSlugHint") ?? "", /任意位置/);
    assert.equal((zhCN.get("settings.projectTeams.export.invalidSlugHint") ?? "").includes("前缀"), false);

    // Wave 6B / 6C contract: symmetric slash.settingsReadFailed key
    assert.equal(
      en.get("slash.settingsReadFailed"),
      "Could not read team settings for this host. Please try again.",
    );
    assert.equal(
      zhCN.get("slash.settingsReadFailed"),
      "无法读取当前宿主机团队配置，请稍后重试。",
    );

    // P2-4: entire client/locales/en.json must contain zero em-dash (—) characters
    const enEmDashKeys = Array.from(en.entries())
      .filter(([, value]) => value.includes("—"))
      .map(([key]) => key);
    assert.deepEqual(
      enEmDashKeys,
      [],
      `client/locales/en.json must not contain any em-dash (—); found in: ${enEmDashKeys.join(", ")}`,
    );

    // R3-P1-3: overwrite diff detail keys exist in both locales
    for (const key of [
      "settings.projectTeams.export.overwriteRoleNameDiff",
      "settings.projectTeams.export.overwritePurposeDiff",
      "settings.projectTeams.export.overwriteModelHintDiff",
      "settings.projectTeams.export.overwriteConcurrencyDiff",
      "settings.projectTeams.export.overwriteNoChanges",
    ]) {
      assert.ok(en.has(key), `Missing en.json key: ${key}`);
      assert.ok(zhCN.has(key), `Missing zh-CN.json key: ${key}`);
    }

    // R3-P2-8: no-workspace / no-active-session copy guides user to open a workspace/session first
    assert.match(en.get("settings.teamPlanner.noWorkspacesHint") ?? "", /active session/i);
    assert.match(zhCN.get("settings.teamPlanner.noWorkspacesHint") ?? "", /活跃会话/);
    assert.match(en.get("settings.teamPlanner.noAgentsHint") ?? "", /start an active session/i);
    assert.match(zhCN.get("settings.teamPlanner.noAgentsHint") ?? "", /启动一个活跃会话/);
    assert.equal((en.get("settings.teamPlanner.noAgentsHint") ?? "").includes("use Copy Prompt"), false);
    assert.equal((zhCN.get("settings.teamPlanner.noAgentsHint") ?? "").includes("请复制提示词"), false);
    assert.ok((en.get("slash.argumentHint") ?? "").includes("dashboard"));
    assert.ok((zhCN.get("slash.argumentHint") ?? "").includes("dashboard"));
    assert.ok((en.get("slash.invalidArgs") ?? "").includes("dashboard"));
    assert.ok((zhCN.get("slash.invalidArgs") ?? "").includes("dashboard"));
  });

  it("enforces v0.19.0 OVERVIEW.md and OVERVIEW.zh-CN.md coverage and marketplace compliance", () => {
    const repoRoot = path.resolve(CURRENT_DIR, "..", "..");
    const enOverview = fs.readFileSync(path.join(repoRoot, "OVERVIEW.md"), "utf8");
    const zhOverview = fs.readFileSync(path.join(repoRoot, "OVERVIEW.zh-CN.md"), "utf8");

    assert.equal(
      enOverview.includes("—"),
      false,
      "OVERVIEW.md must not contain any em-dash (—)",
    );

    const installCommandRe =
      /\b(npm\s+install|npm\s+i\b|pnpm\s+add|yarn\s+add|paseo\s+plugin\s+install|npx\s|git\s+clone)\b/i;
    assert.equal(
      installCommandRe.test(enOverview),
      false,
      "OVERVIEW.md must not contain install commands",
    );
    assert.equal(
      installCommandRe.test(zhOverview),
      false,
      "OVERVIEW.zh-CN.md must not contain install commands",
    );

    // Core v0.19.1 feature coverage in English overview
    assert.match(enOverview, /v0\.19\.1/);
    assert.match(enOverview, /@getpaseo\/plugin`\s+0\.22\.3/);
    assert.match(enOverview, /four focused tabs/i);
    assert.match(enOverview, /Swarm Concurrency/);
    assert.match(enOverview, /autoDispatch/);
    assert.match(enOverview, /automatic worker creation/i);
    assert.match(enOverview, /auto-wake teammates|automatic teammate wake/i);
    assert.match(enOverview, /real session titles/i);
    assert.match(enOverview, /Advanced options/i);
    assert.match(enOverview, /peerWake/);
    assert.match(enOverview, /Stall Detector/);
    assert.match(enOverview, /clickable task dependencies/i);
    assert.match(enOverview, /one-click assignee/i);
    assert.match(enOverview, /Swarm Dashboard/);
    assert.match(enOverview, /\/team dashboard/);
    assert.match(enOverview, /Workspace status badges/);
    assert.match(enOverview, /zero polling/i);
    assert.match(enOverview, /\.agents\/teams\/\*\.team\.json/);
    assert.match(enOverview, /AI Team Planner/);
    assert.match(enOverview, /no extra third-party API keys/i);
    assert.doesNotMatch(enOverview, /zero extra API billing/i);
    assert.match(enOverview, /main workspace area/i);
    assert.doesNotMatch(enOverview, /MODE_CEILING_EXCEEDED/);
    assert.doesNotMatch(enOverview, /team_desktop_qa_lock/);

    // Core v0.19.1 feature coverage in Chinese overview
    assert.match(zhOverview, /v0\.19\.1/);
    assert.match(zhOverview, /@getpaseo\/plugin`\s+0\.22\.3/);
    assert.match(zhOverview, /四个聚焦分页/);
    assert.match(zhOverview, /Swarm 并发/);
    assert.match(zhOverview, /autoDispatch/);
    assert.match(zhOverview, /自动创建成员/);
    assert.match(zhOverview, /成员间自动唤醒/);
    assert.match(zhOverview, /真实会话名称/);
    assert.match(zhOverview, /高级选项/);
    assert.match(zhOverview, /peerWake/);
    assert.match(zhOverview, /停滞检测器/);
    assert.match(zhOverview, /可点击任务依赖/);
    assert.match(zhOverview, /负责人一键跳转/);
    assert.match(zhOverview, /Swarm 仪表盘/);
    assert.match(zhOverview, /\/team dashboard/);
    assert.match(zhOverview, /Workspace 实时状态徽标/);
    assert.match(zhOverview, /零轮询/);
    assert.match(zhOverview, /\.agents\/teams\/\*\.team\.json/);
    assert.match(zhOverview, /AI 规划团队助手/);
    assert.match(zhOverview, /无需额外配置第三方 API 密钥/);
    assert.doesNotMatch(zhOverview, /零额外 API 计费/);
    assert.match(zhOverview, /工作区主区域/);
    assert.doesNotMatch(zhOverview, /MODE_CEILING_EXCEEDED/);
    assert.doesNotMatch(zhOverview, /team_desktop_qa_lock/);
  });

  it("enforces zero single-brace placeholders across all 4 locale files and full swarm locale parity", () => {
    const swarmEnRaw = JSON.parse(
      fs.readFileSync(path.join(LOCALES_DIR, "swarm.en.json"), "utf8"),
    );
    const swarmZhRaw = JSON.parse(
      fs.readFileSync(path.join(LOCALES_DIR, "swarm.zh-CN.json"), "utf8"),
    );
    const swarmEn = flattenResource(swarmEnRaw);
    const swarmZh = flattenResource(swarmZhRaw);

    assert.ok(swarmEn.size > 0, "swarm.en.json must not be empty");
    for (const [key, value] of swarmEn) {
      assert.ok(
        value.trim().length > 0,
        `Empty swarm.en.json translation for key: ${key}`,
      );
      assert.equal(
        value.includes("—"),
        false,
        `swarm.en.json key "${key}" must not contain em-dash (—)`,
      );
    }
    for (const [key, value] of swarmZh) {
      assert.ok(
        value.trim().length > 0,
        `Empty swarm.zh-CN.json translation for key: ${key}`,
      );
    }

    const unknownInSwarmZh = [...swarmZh.keys()].filter((k) => !swarmEn.has(k));
    const missingInSwarmZh = [...swarmEn.keys()].filter((k) => !swarmZh.has(k));
    assert.deepEqual(
      unknownInSwarmZh,
      [],
      `Unknown keys in swarm.zh-CN.json: ${unknownInSwarmZh.join(", ")}`,
    );
    assert.deepEqual(
      missingInSwarmZh,
      [],
      `Missing keys in swarm.zh-CN.json: ${missingInSwarmZh.join(", ")}`,
    );

    for (const [key, enVal] of swarmEn) {
      const zhVal = swarmZh.get(key);
      assert.ok(zhVal !== undefined, `Missing swarm.zh-CN.json key: ${key}`);
      assert.deepEqual(
        extractPlaceholders(zhVal),
        extractPlaceholders(enVal),
        `Swarm placeholder mismatch for "${key}"`,
      );
    }

    // Zero single-brace {identifier} remnants across all 4 locale files
    const singleBraceRe = /(?<!\{)\{[a-zA-Z0-9_]+\}(?!\})/g;
    const allBundles: ReadonlyArray<readonly [string, LocaleMap]> = [
      ["en.json", en],
      ["zh-CN.json", zhCN],
      ["swarm.en.json", swarmEn],
      ["swarm.zh-CN.json", swarmZh],
    ];
    for (const [fileName, bundle] of allBundles) {
      const offenders: string[] = [];
      for (const [key, value] of bundle) {
        const hits = [...value.matchAll(singleBraceRe)].map((m) => m[0]);
        if (hits.length > 0) {
          offenders.push(`${key}: ${hits.join(", ")}`);
        }
      }
      assert.deepEqual(
        offenders,
        [],
        `${fileName} contains single-brace placeholders that i18next will not interpolate: ${offenders.join("; ")}`,
      );
    }
  });

  it("interpolates all 55 swarm locale placeholder keys cleanly via Paseo SDK PluginTranslationRuntime in en and zh-CN", () => {
    const swarmEnRaw = JSON.parse(
      fs.readFileSync(path.join(LOCALES_DIR, "swarm.en.json"), "utf8"),
    ) as Record<string, unknown>;
    const swarmZhRaw = JSON.parse(
      fs.readFileSync(path.join(LOCALES_DIR, "swarm.zh-CN.json"), "utf8"),
    ) as Record<string, unknown>;
    const swarmEn = flattenResource(swarmEnRaw);

    const swarmBundle = defineTranslations({
      resources: {
        en: swarmEnRaw as Record<string, never>,
        "zh-CN": swarmZhRaw as Record<string, never>,
      },
    });

    let activeLocale = "en";
    const listeners = new Set<() => void>();
    const runtime = new PluginTranslationRuntime({
      getLocale: () => activeLocale,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    });

    const sampleValueFor = (name: string): string | number => {
      switch (name) {
        case "count":
          return 7;
        case "running":
          return 3;
        case "cap":
          return 8;
        case "reserved":
          return 2;
        case "available":
          return 3;
        case "errors":
          return 1;
        case "warnings":
          return 2;
        case "attention":
          return 4;
        case "blocked":
          return 1;
        case "activeRuns":
          return 2;
        case "drainingRuns":
          return 1;
        case "attempt":
          return 2;
        case "revision":
          return 14;
        case "eventSeq":
          return 42;
        case "seq":
          return 19;
        case "version":
          return 3;
        case "runId":
          return "run_abc123";
        case "taskId":
          return "T-12";
        case "contract":
          return "api-v2";
        case "label":
          return "waiting-ci";
        case "owner":
          return "backend-1";
        case "error":
          return "timeout";
        case "reviewer":
          return "reviewer-1";
        case "feedback":
          return "add tests";
        case "summary":
          return "db locked";
        case "actor":
          return "commander";
        case "role":
          return "frontend";
        case "agent":
          return "agent-9";
        case "source":
          return "backend";
        case "target":
          return "frontend";
        case "reason":
          return "Contract update";
        case "fromSeq":
          return 12;
        case "throughSeq":
          return 15;
        default:
          return `val_${name}`;
      }
    };

    try {
      const interpolatedKeys = [...swarmEn.entries()].filter(
        ([, template]) => extractPlaceholders(template).length > 0,
      );
      assert.equal(
        interpolatedKeys.length,
        55,
        "Expected all 55 interpolated swarm locale keys to be covered",
      );

      for (const locale of ["en", "zh-CN"] as const) {
        activeLocale = locale;
        for (const listener of listeners) listener();

        for (const [key, template] of interpolatedKeys) {
          const vars = extractPlaceholders(template);
          const params: Record<string, string | number> = {};
          for (const varName of vars) {
            params[varName] = sampleValueFor(varName);
          }
          const rendered = (
            runtime.t as (
              messages: typeof swarmBundle,
              k: string,
              opts?: Record<string, string | number>,
            ) => string
          )(swarmBundle, key, params);

          assert.equal(
            rendered.includes("{") || rendered.includes("}"),
            false,
            `Uninterpolated brace in [${locale}] "${key}": ${rendered}`,
          );
          for (const varName of vars) {
            const expected = String(params[varName]);
            assert.ok(
              rendered.includes(expected),
              `Rendered [${locale}] "${key}" missing value "${expected}" for "${varName}": ${rendered}`,
            );
          }
        }
      }

      // Explicit spot-checks for UI surfaces observed in screenshots (Dashboard + Workspace badges)
      const tSwarm = (
        locale: "en" | "zh-CN",
        key: string,
        opts?: Record<string, string | number>,
      ): string => {
        activeLocale = locale;
        for (const listener of listeners) listener();
        return (
          runtime.t as (
            messages: typeof swarmBundle,
            k: string,
            o?: Record<string, string | number>,
          ) => string
        )(swarmBundle, key, opts);
      };

      // Dashboard header, toolbar, filters, capacity, watchdog
      assert.equal(
        tSwarm("zh-CN", "dashboard.subtitle", {
          runId: "run-9",
          revision: 5,
          eventSeq: 12,
        }),
        "运行 run-9 · 版本 5 · 序号 12",
      );
      assert.equal(
        tSwarm("en", "dashboard.subtitle", {
          runId: "run-9",
          revision: 5,
          eventSeq: 12,
        }),
        "Run run-9 · rev 5 · seq 12",
      );
      assert.equal(
        tSwarm("zh-CN", "dashboard.openEventsAction", { count: 18 }),
        "活动流（18）",
      );
      assert.equal(
        tSwarm("en", "dashboard.openEventsAction", { count: 18 }),
        "Activity (18)",
      );
      assert.equal(
        tSwarm("zh-CN", "dashboard.capacitySummary", {
          running: 3,
          cap: 8,
          reserved: 1,
          available: 4,
        }),
        "运行 3/8 · 预留 1 · 可用 4",
      );
      assert.equal(
        tSwarm("en", "dashboard.capacitySummary", {
          running: 3,
          cap: 8,
          reserved: 1,
          available: 4,
        }),
        "Running 3/8 · Reserved 1 · Available 4",
      );
      assert.equal(
        tSwarm("zh-CN", "dashboard.watchdogSummary", {
          errors: 2,
          warnings: 5,
        }),
        "2 错误 · 5 警告",
      );
      assert.equal(
        tSwarm("en", "dashboard.watchdogSummary", {
          errors: 2,
          warnings: 5,
        }),
        "2 errors · 5 warnings",
      );

      for (const [key, zhPrefix, enPrefix] of [
        ["dashboard.filterAll", "全部", "All"],
        ["dashboard.filterActive", "进行中", "Active"],
        ["dashboard.filterPending", "待执行", "Pending"],
        ["dashboard.filterBlocked", "已阻塞", "Blocked"],
        ["dashboard.filterDone", "已结束", "Finished"],
      ] as const) {
        assert.equal(tSwarm("zh-CN", key, { count: 4 }), `${zhPrefix}（4）`);
        assert.equal(tSwarm("en", key, { count: 4 }), `${enPrefix} (4)`);
      }

      // Sidebar Workspace status badges (all badge.* keys)
      assert.equal(tSwarm("zh-CN", "badge.runningShort", { count: 2 }), "2 运行中");
      assert.equal(tSwarm("en", "badge.runningShort", { count: 2 }), "2 running");
      assert.equal(
        tSwarm("zh-CN", "badge.activeRunsShort", { count: 1 }),
        "1 活跃运行",
      );
      assert.equal(
        tSwarm("en", "badge.activeRunsShort", { count: 1 }),
        "1 active",
      );
      assert.equal(
        tSwarm("zh-CN", "badge.attentionShort", { count: 3 }),
        "3 告警",
      );
      assert.equal(
        tSwarm("en", "badge.attentionShort", { count: 3 }),
        "3 alert",
      );
      assert.equal(
        tSwarm("zh-CN", "badge.runningAndAttentionShort", {
          running: 2,
          attention: 1,
        }),
        "2 · !1",
      );
      assert.equal(
        tSwarm("en", "badge.runningAndAttentionShort", {
          running: 2,
          attention: 1,
        }),
        "2 · !1",
      );
      assert.equal(tSwarm("zh-CN", "badge.drainingShort"), "收尾中");
      assert.equal(tSwarm("en", "badge.drainingShort"), "draining");
      assert.equal(
        tSwarm("zh-CN", "badge.a11yRunning", { running: 2, activeRuns: 1 }),
        "团队 Swarm：2 个运行中成员，共 1 个活跃运行",
      );
      assert.equal(
        tSwarm("en", "badge.a11yRunning", { running: 2, activeRuns: 1 }),
        "Team Swarm: 2 running members across 1 active runs",
      );
      assert.equal(
        tSwarm("zh-CN", "badge.a11yRunningMembersOnly", { running: 2 }),
        "团队 Swarm：2 个运行中成员",
      );
      assert.equal(
        tSwarm("en", "badge.a11yRunningMembersOnly", { running: 2 }),
        "Team Swarm: 2 running members",
      );
      assert.equal(
        tSwarm("zh-CN", "badge.a11yActiveRuns", { activeRuns: 1 }),
        "团队 Swarm：1 个活跃运行，0 个运行中成员",
      );
      assert.equal(
        tSwarm("en", "badge.a11yActiveRuns", { activeRuns: 1 }),
        "Team Swarm: 1 active runs, 0 running members",
      );
      assert.equal(
        tSwarm("zh-CN", "badge.a11yAttention", {
          running: 2,
          attention: 4,
          errors: 1,
          warnings: 2,
          blocked: 1,
        }),
        "团队 Swarm：2 个运行中，4 项需关注（1 错误，2 警告，1 阻塞任务）",
      );
      assert.equal(
        tSwarm("en", "badge.a11yAttention", {
          running: 2,
          attention: 4,
          errors: 1,
          warnings: 2,
          blocked: 1,
        }),
        "Team Swarm: 2 running, 4 attention items (1 errors, 2 warnings, 1 blocked tasks)",
      );
      assert.equal(
        tSwarm("zh-CN", "badge.a11yDraining", { drainingRuns: 2 }),
        "团队 Swarm：2 个收尾中运行",
      );
      assert.equal(
        tSwarm("en", "badge.a11yDraining", { drainingRuns: 2 }),
        "Team Swarm: 2 draining runs",
      );

      // Wave 2C peer_wake & toTaskId spot-checks (distinguishing queued from read!)
      assert.equal(
        tSwarm("zh-CN", "events.deliveryStatus.queued"),
        "已入队（待唤醒）",
      );
      assert.equal(
        tSwarm("zh-CN", "events.deliveryStatus.queued").includes("已读"),
        false,
      );
      assert.equal(
        tSwarm("en", "events.deliveryStatus.queued"),
        "Queued (pending wake)",
      );
      assert.equal(
        /\bread\b/i.test(tSwarm("en", "events.deliveryStatus.queued")),
        false,
      );
      assert.equal(
        tSwarm("zh-CN", "events.peerWakeRoute", {
          source: "backend",
          target: "frontend",
          reason: "契约更新",
        }),
        "backend → frontend · 契约更新",
      );
      assert.equal(
        tSwarm("en", "events.peerWakeRoute", {
          source: "backend",
          target: "frontend",
          reason: "Contract update",
        }),
        "backend → frontend · Contract update",
      );
      assert.equal(
        tSwarm("zh-CN", "collaboration.messageToTaskBadge", { taskId: "T-7" }),
        "定向任务 T-7",
      );
      assert.equal(
        tSwarm("en", "collaboration.messageToTaskBadge", { taskId: "T-7" }),
        "To task T-7",
      );
    } finally {
      runtime.dispose();
    }
  });

  it("includes all v0.19.0 Wave 1C 4-tab settings, offline provider toggle, and safety accordion keys with clean interpolation", () => {
    const wave1cKeys = [
      "settings.tabs.swarm",
      "settings.tabs.swarmBadgeActive",
      "settings.tabs.swarmBadgeExpired",
      "settings.tabs.swarmBadgeOff",
      "settings.overview.openSwarmTabA11y",
      "settings.swarm.showOfflineProvidersAction",
      "settings.swarm.hideOfflineProvidersAction",
      "settings.swarm.advancedNotesTitle",
      "settings.swarm.advancedNotesSummary",
    ];
    for (const key of wave1cKeys) {
      const enVal = en.get(key);
      const zhVal = zhCN.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing or empty en.json key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing or empty zh-CN.json key: ${key}`);
      assert.equal(
        enVal.includes("—"),
        false,
        `en.json key "${key}" must not contain em-dash`,
      );
    }

    const mainBundle = defineTranslations({
      resources: {
        en: enRaw as Record<string, never>,
        "zh-CN": zhRaw as Record<string, never>,
      },
    });
    let activeLocale = "en";
    const listeners = new Set<() => void>();
    const runtime = new PluginTranslationRuntime({
      getLocale: () => activeLocale,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    });

    const tMain = (
      locale: "en" | "zh-CN",
      key: string,
      opts?: Record<string, string | number>,
    ): string => {
      activeLocale = locale;
      for (const listener of listeners) listener();
      return (
        runtime.t as (
          messages: typeof mainBundle,
          k: string,
          o?: Record<string, string | number>,
        ) => string
      )(mainBundle, key, opts);
    };

    try {
      assert.equal(
        tMain("zh-CN", "settings.swarm.showOfflineProvidersAction", { count: 8 }),
        "显示 8 个离线提供商",
      );
      assert.equal(
        tMain("en", "settings.swarm.showOfflineProvidersAction", { count: 8 }),
        "Show 8 offline provider(s)",
      );
      assert.equal(
        tMain("zh-CN", "settings.swarm.hideOfflineProvidersAction", { count: 8 }),
        "收起 8 个离线提供商",
      );
      assert.equal(
        tMain("en", "settings.swarm.hideOfflineProvidersAction", { count: 8 }),
        "Hide 8 offline provider(s)",
      );

      // Wave 2C + Fix Wave 4B + Fix Wave 5B keys in main locale bundles (autoDispatch, launch policy, peerWake, blocker, toTaskBadge)
      const wave2cMainKeys = [
        "settings.swarm.autoDispatchLabel",
        "settings.swarm.autoDispatchShortHint",
        "settings.swarm.autoDispatchHint",
        "settings.swarm.autoDispatchPolicyTitle",
        "settings.swarm.autoDispatchPolicyBody",
        "settings.swarm.autoDispatchStatusUnverifiedTitle",
        "settings.swarm.autoDispatchStatusUnverifiedBody",
        "settings.swarm.autoDispatchStatusVerifiedTitle",
        "settings.swarm.autoDispatchStatusVerifiedBody",
        "settings.swarm.autoDispatchStatusFallbackTitle",
        "settings.swarm.autoDispatchFallbackUnauthorizedBody",
        "settings.swarm.autoDispatchFallbackReasonBody",
        "settings.swarm.autoDispatchStatusRejectedTitle",
        "settings.swarm.autoDispatchRejectedReasonBody",
        "settings.swarm.peerWakeLabel",
        "settings.swarm.peerWakeShortHint",
        "settings.swarm.peerWakeHint",
        "panel.swarm.messageKinds.blocker",
        "panel.swarm.toTaskBadge",
      ];
      for (const key of wave2cMainKeys) {
        const enVal = en.get(key);
        const zhVal = zhCN.get(key);
        assert.ok(enVal && enVal.trim().length > 0, `Missing en.json key: ${key}`);
        assert.ok(zhVal && zhVal.trim().length > 0, `Missing zh-CN.json key: ${key}`);
        assert.equal(enVal.includes("—"), false, `en.json key "${key}" must not contain em-dash`);
      }
      // v0.19.1 Wave 2B: plain-language product copy (no raw internal implementation jargon)
      assert.equal(zhCN.get("settings.swarm.autoDispatchLabel"), "自动创建成员");
      assert.equal(en.get("settings.swarm.autoDispatchLabel"), "Auto-create workers");
      assert.equal(zhCN.get("settings.swarm.peerWakeLabel"), "成员间自动唤醒");
      assert.equal(en.get("settings.swarm.peerWakeLabel"), "Auto-wake teammates");
      assert.equal(zhCN.get("settings.swarm.advancedNotesTitle"), "高级选项与说明");
      assert.equal(en.get("settings.swarm.advancedNotesTitle"), "Advanced options & notes");
      assert.match(en.get("settings.swarm.autoDispatchHint") ?? "", /manual dispatch/i);
      assert.match(zhCN.get("settings.swarm.autoDispatchHint") ?? "", /手动派发/);
      assert.equal(
        tMain("en", "settings.swarm.autoDispatchFallbackReasonBody", {
          reason: "PERMISSION_CEILING",
        }).includes("PERMISSION_CEILING"),
        true,
      );
      assert.equal(
        tMain("zh-CN", "settings.swarm.autoDispatchFallbackReasonBody", {
          reason: "PERMISSION_CEILING",
        }).includes("PERMISSION_CEILING"),
        true,
      );
      assert.equal(
        tMain("en", "settings.swarm.autoDispatchRejectedReasonBody", {
          reason: "MODE_CEILING_EXCEEDED",
        }).includes("MODE_CEILING_EXCEEDED"),
        true,
      );
      assert.equal(
        tMain("zh-CN", "settings.swarm.autoDispatchRejectedReasonBody", {
          reason: "MODE_CEILING_EXCEEDED",
        }).includes("MODE_CEILING_EXCEEDED"),
        true,
      );

      // OVERVIEW.md & OVERVIEW.zh-CN.md keep consistent product descriptions on lead paragraph (line 1),
      // Swarm section (line 37), and Capabilities summary (line 68), with zero em-dash and zero install commands.
      const repoRoot = path.resolve(LOCALES_DIR, "..", "..");
      const overviewEnLines = fs
        .readFileSync(path.join(repoRoot, "OVERVIEW.md"), "utf8")
        .split("\n");
      const overviewZhLines = fs
        .readFileSync(path.join(repoRoot, "OVERVIEW.zh-CN.md"), "utf8")
        .split("\n");
      for (const idx of [0, 36, 67]) {
        const enLine = overviewEnLines[idx] ?? "";
        const zhLine = overviewZhLines[idx] ?? "";
        assert.match(enLine, /automatic worker creation/i);
        assert.match(enLine, /manual dispatch/i);
        assert.equal(enLine.includes("—"), false, `OVERVIEW.md line ${idx + 1} must not contain em-dash`);
        assert.equal(enLine.includes("MODE_CEILING_EXCEEDED"), false);
        assert.equal(enLine.includes("team_desktop_qa_lock"), false);
        assert.match(zhLine, /自动创建成员/);
        assert.match(zhLine, /手动派发/);
        assert.equal(zhLine.includes("MODE_CEILING_EXCEEDED"), false);
        assert.equal(zhLine.includes("team_desktop_qa_lock"), false);
      }
      assert.equal(
        tMain("zh-CN", "panel.swarm.toTaskBadge", { taskId: "task-9" }),
        "定向任务 task-9",
      );
      assert.equal(
        tMain("en", "panel.swarm.toTaskBadge", { taskId: "task-9" }),
        "To task task-9",
      );

      // P2-8: extractPlaceholders preserves duplicate placeholder counts (multi-set symmetry)
      assert.deepEqual(
        extractPlaceholders("{{a}} then {{b}} and {{a}} again"),
        ["a", "a", "b"],
      );

      // v0.19.1 Wave 1C, 2B & 3B: all 4 locale bundles parity, zero single-brace vars, zero em-dash in English,
      // zero internal implementation jargon, and real runtime rendering
      const swarmEnRaw = JSON.parse(
        fs.readFileSync(path.join(LOCALES_DIR, "swarm.en.json"), "utf8"),
      );
      const swarmZhRaw = JSON.parse(
        fs.readFileSync(path.join(LOCALES_DIR, "swarm.zh-CN.json"), "utf8"),
      );
      const swarmEn = flattenResource(swarmEnRaw);
      const swarmZh = flattenResource(swarmZhRaw);

      const forbiddenUiJargon = [
        "ptm_swarm",
        "existingWorkspaceId",
        "WORKSPACE_CREATE_UNAUTHORIZED",
        "MODE_CEILING_EXCEEDED",
        "workspace.manage",
        "create_workspace",
        "create_agent",
        "team_desktop_qa_lock",
        "team_rename_session",
        "paseo-team-manager.role",
        "WRITE_UNSUPPORTED",
        "CONTENT_CHANGED",
        "requestId",
        "parentAgentId",
        "paseo.parent-agent-id",
        "modelHint",
        "needs_user_input",
        "blocked_by_permission",
        "blocked_by_quota",
        "blocked_by_confirmation",
        "execution_completed_unverified",
        "stopped_no_progress",
        "target_unavailable",
      ];
      for (const [bundleName, map] of [
        ["en.json", en],
        ["zh-CN.json", zhCN],
        ["swarm.en.json", swarmEn],
        ["swarm.zh-CN.json", swarmZh],
      ] as const) {
        for (const [key, value] of map.entries()) {
          for (const token of forbiddenUiJargon) {
            assert.equal(
              value.includes(token),
              false,
              `${bundleName} key "${key}" must not expose internal jargon "${token}": ${value}`,
            );
          }
        }
      }

      assert.deepEqual(
        [...swarmZh.keys()].filter((key) => !swarmEn.has(key)),
        [],
        "swarm.zh-CN.json must have exact key parity with swarm.en.json",
      );
      assert.deepEqual(
        [...swarmEn.keys()].filter((key) => !swarmZh.has(key)),
        [],
        "swarm.en.json must have exact key parity with swarm.zh-CN.json",
      );

      // Zero single-brace interpolation across all 4 locale files
      const singleBraceRe = /(^|[^{])\{[A-Za-z_][A-Za-z0-9_]*\}([^}]|$)/;
      for (const [bundleName, map] of [
        ["en.json", en],
        ["zh-CN.json", zhCN],
        ["swarm.en.json", swarmEn],
        ["swarm.zh-CN.json", swarmZh],
      ] as const) {
        for (const [key, value] of map) {
          assert.equal(
            singleBraceRe.test(value),
            false,
            `${bundleName} key "${key}" must not use single-brace interpolation: ${value}`,
          );
        }
      }

      // Zero em-dash in English locale bundles
      for (const [bundleName, map] of [
        ["en.json", en],
        ["swarm.en.json", swarmEn],
      ] as const) {
        for (const [key, value] of map) {
          assert.equal(
            value.includes("—"),
            false,
            `${bundleName} key "${key}" must not contain em-dash`,
          );
        }
      }

      const v0191MainKeys = [
        "settings.overview.swarmStatusActiveUntil",
        "settings.swarm.subtitleActiveUntil",
        "settings.swarm.durationUntilOption",
        "settings.swarm.fixedExpiryPlaceholder",
        "settings.swarm.fixedExpiryInputA11y",
        "settings.swarm.fixedExpiryApplyAction",
        "settings.swarm.fixedExpiryPresetTonight",
        "settings.swarm.fixedExpiryPresetTomorrowMorning",
        "settings.swarm.fixedExpiryPresetTomorrowNight",
        "settings.swarm.fixedExpiryFormatHint",
        "settings.swarm.fixedExpiryErrorFormat",
        "settings.swarm.fixedExpiryErrorInvalidDate",
        "settings.swarm.fixedExpiryErrorPast",
        "settings.swarm.fixedExpiryExpiredReenableToast",
        "settings.swarm.autoDispatchReasons.workspaceCreateUnauthorized",
        "settings.swarm.autoDispatchReasons.modeCeilingExceeded",
        "settings.swarm.autoDispatchReasons.modeReapprovalRequired",
        "settings.swarm.autoDispatchReasons.launchPolicyDrift",
        "settings.swarm.autoDispatchReasons.capabilityUnavailable",
        "settings.swarm.autoDispatchReasons.hostUnavailable",
        "settings.swarm.autoDispatchReasons.unknownFallback",
        "settings.swarm.autoDispatchReasons.unknownRejected",
        "panel.swarm.statusActiveUntil",
        "panel.swarm.fixedExpiryExpiredReenableToast",
      ];
      for (const key of v0191MainKeys) {
        assert.ok((en.get(key) ?? "").trim().length > 0, `Missing en.json key: ${key}`);
        assert.ok((zhCN.get(key) ?? "").trim().length > 0, `Missing zh-CN.json key: ${key}`);
      }

      assert.equal(
        tMain("zh-CN", "settings.overview.swarmStatusActiveUntil", {
          strategy: "×4",
          until: "12-28 08:00",
          remaining: "10小时 22分",
        }),
        "×4 · 至 12-28 08:00 · 剩余 10小时 22分",
      );
      assert.equal(
        tMain("en", "settings.overview.swarmStatusActiveUntil", {
          strategy: "×4",
          until: "12-28 08:00",
          remaining: "10h 22m",
        }),
        "×4 · Until 12-28 08:00 · 10h 22m left",
      );
      assert.equal(
        tMain("zh-CN", "settings.swarm.subtitleActiveUntil", {
          strategy: "×4",
          until: "12-28 08:00",
          remaining: "10小时 22分",
        }),
        "生效中 · ×4 · 至 12-28 08:00 · 剩余 10小时 22分",
      );
      assert.equal(
        tMain("en", "settings.swarm.subtitleActiveUntil", {
          strategy: "×4",
          until: "12-28 08:00",
          remaining: "10h 22m",
        }),
        "Active · ×4 · Until 12-28 08:00 · 10h 22m left",
      );
      assert.equal(
        tMain("zh-CN", "panel.swarm.statusActiveUntil", {
          strategy: "倍率 ×4",
          until: "12-28 08:00",
          remaining: "10小时 22分",
        }),
        "倍率 ×4 · 至 12-28 08:00 · 剩余 10小时 22分",
      );
      assert.equal(
        tMain("en", "panel.swarm.statusActiveUntil", {
          strategy: "×4",
          until: "12-28 08:00",
          remaining: "10h 22m",
        }),
        "×4 · Until 12-28 08:00 · 10h 22m left",
      );

      // Render new Swarm composerPill keys via PluginTranslationRuntime
      const swarmBundle = defineTranslations({
        resources: {
          en: swarmEnRaw as Record<string, never>,
          "zh-CN": swarmZhRaw as Record<string, never>,
        },
      });
      const tSwarm = (
        locale: "en" | "zh-CN",
        key: string,
        opts?: Record<string, string | number>,
      ): string => {
        activeLocale = locale;
        for (const listener of listeners) listener();
        return (
          runtime.t as (
            messages: typeof swarmBundle,
            k: string,
            o?: Record<string, string | number>,
          ) => string
        )(swarmBundle, key, opts);
      };

      assert.equal(tSwarm("zh-CN", "composerPill.title"), "Swarm 看板");
      assert.equal(tSwarm("en", "composerPill.title"), "Swarm Board");
      assert.equal(tSwarm("zh-CN", "composerPill.boardLabel"), "Swarm 看板");
      assert.equal(tSwarm("en", "composerPill.boardLabel"), "Swarm Board");
      assert.equal(
        tSwarm("zh-CN", "composerPill.runningLabel", { count: 3 }),
        "Swarm · 3 运行",
      );
      assert.equal(
        tSwarm("en", "composerPill.runningLabel", { count: 3 }),
        "Swarm · 3 active",
      );
      assert.equal(tSwarm("zh-CN", "composerPill.a11yBoard"), "打开 Swarm 看板");
      assert.equal(tSwarm("en", "composerPill.a11yBoard"), "Open Swarm Dashboard");
      assert.equal(
        tSwarm("zh-CN", "composerPill.a11yRunning", { count: 3 }),
        "打开 Swarm 看板（3 个运行中成员）",
      );
      assert.equal(
        tSwarm("en", "composerPill.a11yRunning", { count: 3 }),
        "Open Swarm Dashboard (3 active members)",
      );
      assert.equal(
        tSwarm("zh-CN", "panel.dashboardOpenFailed"),
        "无法从当前会话打开团队指挥的 Swarm 看板。",
      );
      assert.equal(
        tSwarm("en", "panel.dashboardOpenFailed"),
        "Unable to open the team commander's Swarm Dashboard from this session.",
      );

      // v0.19.1 OVERVIEW highlights and SDK version check
      const enOverviewText = overviewEnLines.join("\n");
      const zhOverviewText = overviewZhLines.join("\n");
      assert.match(enOverviewText, /v0\.19\.1/);
      assert.match(enOverviewText, /fixedExpiresAt/);
      assert.match(enOverviewText, /composer-bar Swarm quick-entry pill/i);
      assert.match(enOverviewText, /reusing idle subagents/i);
      assert.match(
        overviewEnLines[36] ?? "",
        /hidden when Swarm is off or expired with no active or draining runs/i,
      );
      assert.match(overviewEnLines[61] ?? "", /0\.22\.3/);
      assert.match(zhOverviewText, /v0\.19\.1/);
      assert.match(zhOverviewText, /fixedExpiresAt/);
      assert.match(zhOverviewText, /Swarm 快捷胶囊/);
      assert.match(zhOverviewText, /自动改名提示/);
      assert.match(
        overviewZhLines[36] ?? "",
        /Swarm 关闭或到期且当前工作区无活跃或收尾中运行时自动隐藏/,
      );
      assert.match(overviewZhLines[61] ?? "", /0\.22\.3/);

      // Wave 4B P2-9: autoDispatchShortHint reflects both fallback and blocked/rejected outcomes
      assert.match(
        en.get("settings.swarm.autoDispatchShortHint") ?? "",
        /falls back to manual dispatch or blocks/i,
      );
      assert.match(
        zhCN.get("settings.swarm.autoDispatchShortHint") ?? "",
        /回退为手动派发或拒绝越权启动/,
      );
    } finally {
      runtime.dispose();
    }
  });
});
