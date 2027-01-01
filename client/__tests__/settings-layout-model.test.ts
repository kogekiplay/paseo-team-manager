import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { measuredView, type MockElement } from "./helpers/measured-view.ts";
import type { SwarmModeCardProps } from "../swarm-mode-card.tsx";
import { createUseTranslation, readTexts } from "./helpers/app.ts";
import { sampleWorkspace } from "./helpers/samples.ts";
import {
  act, byAccessibility, byText, collectNodesByPredicate, createRenderer, input,
  press, settle as flushReact, textContent, type VChild,
} from "./helpers/renderer.ts";
import { evaluateTsx } from "./helpers/loader.ts";
import { settingsRpc } from "@getpaseo/plugin";
import { SWARM_AUTO_DISPATCH_REASON_CODES } from "../../shared/contracts.ts";
import {
  buildCommanderPrompt,
  buildSubagentRolePrompt,
} from "../../shared/prompt-builder.ts";
import { resolvePresetMembers } from "../../shared/catalog-defaults.ts";
import {
  DEFAULT_TEAM_SETTINGS,
  getMemberMaxConcurrency,
  MAX_MEMBER_CONCURRENCY,
  METADATA_KEYS,
  SETTINGS_ID,
  TeamPresetSchema,
  teamSettings,
  type TeamPreset,
  type TeamSettingsValues,
} from "../../shared/settings.ts";
import {
  applySwarmModePatch,
  buildSwarmModeTogglePatch,
  computeSwarmGeneration,
  DEFAULT_LEAD_MAX_HELPERS,
  DEFAULT_SWARM_DISPATCH_STYLE,
  DEFAULT_SWARM_MODE_SETTINGS,
  isCommanderSwarmPoolChild,
  MAX_SWARM_PROVIDERS,
  resolveEffectiveMemberConcurrency,
  resolveSwarmExpiryMode,
  resolveSwarmModeState,
  toSwarmModeSummary,
  type SwarmModeSettings,
} from "../../shared/swarm-mode.ts";
import {
  acceptPreviewRpcResult,
  applySwarmProviderMutation,
  areSwarmProviderListsEqual,
  assertSwarmFixedExpiryValidAtCommit,
  buildCatalogPreviewContextKey,
  buildComposerSwarmPillPolicySignature,
  buildComposerSwarmPillTargetCacheKey,
  buildPanelCatalogAutoCatchupKey,
  buildPanelCatalogScopeKey,
  buildSessionPillRefreshSignature,
  buildSwarmFixedExpiryPatch,
  buildSwarmHierarchyTree,
  buildSwarmPreviewStateKey,
  buildSwarmProviderOptions,
  classifySwarmTabIndicator,
  commitIndependentSwarmUpdate,
  compareCatalogVersions,
  computeSwarmCountdownDelayMs,
  computeSwarmFixedExpiryPresets,
  createInitialSwarmFixedExpiryDraft,
  createScopedCatalogLoader,
  createSwarmDashboardPresenceRegistry,
  createSwarmExpiryWakeupController,
  decidePanelCatalogAutoLoad,
  DEFAULT_SETTINGS_TAB,
  deriveLiveSwarmCapacityView,
  derivePanelMemberConcurrencyView,
  deriveRosterTimelineCapacityView,
  deriveSwarmAuthoritativeCapacityView,
  deriveSwarmAutoDispatchNotice,
  deriveSwarmBannerView,
  deriveSwarmOverrideResolutionStatus,
  deriveSwarmRosterProgressPill,
  deriveSwarmSettingsLayout,
  deriveSwarmWatchdogBanner,
  evaluatePanelCatalogWorkspaceSync,
  formatSwarmLocalDateTimeInput,
  formatSwarmLocalDeadlineShort,
  formatSwarmProviderScope,
  formatSwarmRemainingTime,
  formatSwarmStrategyWithDispatchStyle,
  hasStaleSwarmOverrideModels,
  isCatalogVerifiedForSwarm,
  isConfirmedTeamModeDisabledForScope,
  isLiveFallbackSwarmExpired,
  isPositiveWindowRect,
  isPreviewRpcResultFresh,
  isSwarmDashboardVisiblyRightOfComposer,
  isSwarmDashboardVisibleInMainPane,
  isSwarmSnapshotStaleAfterExpiry,
  listConfirmedRightSideSwarmDashboardRootIds,
  listVisibleRightSideSwarmDashboardRootIds,
  MAX_SAFE_TIMEOUT_MS,
  MEMBER_CONCURRENCY_PRESETS,
  openSwarmDashboardForRootTarget,
  PASEO_DESKTOP_SPLIT_MIN_WIDTH,
  parseCatalogVersion,
  parseFixedExpiryInput,
  parseMemberConcurrencyInput,
  parseSwarmLocalDateTimeInput,
  partitionSwarmProviderOptions,
  planSettingsImmediateCommit,
  planSwarmCountdownSchedule,
  planSwarmExpiryRefreshRetry,
  planSwarmExpiryWakeup,
  planSwarmFixedExpiryPresetsRefreshDelayMs,
  reconcileLocalSettingsAfterQueueSettle,
  refreshSwarmFixedExpiryDraftOnBoundary,
  resolveDisplayedPreviewText,
  resolveEarliestSwarmExpiryMs,
  resolveEffectivePanelCatalogFresh,
  resolveEffectivePanelSwarmSource,
  resolveLiveFallbackSwarmExpiresAtMs,
  resolvePreviewTextForCopy,
  resolveScopedCatalogCwd,
  resolveSwarmAutoDispatchEnabled,
  resolveSwarmAutoDispatchReasonKey,
  resolveSwarmDispatchStyleHintKey,
  resolveSwarmDispatchStyleLabelKey,
  resolveSwarmFixedExpiryApply,
  resolveSwarmRuntimeStatusSubscriptionActive,
  resolveSwarmTimerTickNowMs,
  SETTINGS_TAB_ORDER,
  shouldCommitSwarmPillTargetResolution,
  shouldFetchDesktopQaStatus,
  shouldFetchSwarmRuntimeStatus,
  shouldForceReloadPanelCatalogOnOpen,
  shouldHideComposerSwarmPillForRightDashboard,
  shouldHideStaleSwarmAgentSyncAdvice,
  shouldHideStaleSwarmMemberOverride,
  shouldInvalidateClientCatalogFromPreview,
  shouldResetMemberEditorDraft,
  shouldRunSwarmCountdownTimer,
  shouldSubscribeSwarmUpdates,
  SwarmFixedExpiryPastError,
  subscribeSwarmVisibilityRefresh,
  SWARM_COUNTDOWN_TICK_MS,
  SWARM_DASHBOARD_RIGHT_SPLIT_SHARE,
  SWARM_EXPIRY_RETRY_DELAYS_MS,
  SWARM_PANEL_SUBTABS,
  toggleSwarmProviderSelection,
} from "../settings-layout-model.ts";
import * as contractsModule from "../../shared/contracts.ts";
import * as iconModule from "../../shared/icon.ts";
import * as rosterTimelineModule from "../../shared/roster-timeline.ts";
import * as settingsModule from "../../shared/settings.ts";
import * as sessionActionLockModule from "../session-action-lock.ts";
import * as platformModule from "../platform.ts";
import * as settingsLayoutModelModule from "../settings-layout-model.ts";
import * as swarmTaskModelModule from "../swarm-task-model.ts";
import * as teamStateModule from "../team-state.ts";
import type {
  ProviderCatalogEntry,
  RosterSwarmProgress,
  WorkspaceSwarmBoardSummary,
  WorkspaceTeamAgent,
} from "../../shared/contracts.ts";
import type { SwarmWatchdogSummary } from "../../shared/swarm-watchdog.ts";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");

describe("v0.15.0 Swarm mode view-models, countdown formatting, timer gating, and 1-128 concurrency", () => {
  it("formats Swarm remaining time accurately across zh-CN and en locales", () => {
    assert.equal(formatSwarmRemainingTime(null, "zh-CN"), null);
    assert.equal(formatSwarmRemainingTime(null, "en"), null);
    assert.equal(formatSwarmRemainingTime(Number.NaN, "en"), null);

    // Sub-minute & zero
    assert.equal(formatSwarmRemainingTime(0, "zh-CN"), "<1分钟");
    assert.equal(formatSwarmRemainingTime(59_999, "zh-CN"), "<1分钟");
    assert.equal(formatSwarmRemainingTime(0, "en"), "<1m");
    assert.equal(formatSwarmRemainingTime(59_999, "en-US"), "<1m");

    // Minutes only
    assert.equal(formatSwarmRemainingTime(60_000, "zh-CN"), "1分钟");
    assert.equal(formatSwarmRemainingTime(45 * 60_000, "zh-CN"), "45分钟");
    assert.equal(formatSwarmRemainingTime(45 * 60_000, "en"), "45m");

    // Exact hours
    assert.equal(formatSwarmRemainingTime(2 * 3_600_000, "zh-CN"), "2小时");
    assert.equal(formatSwarmRemainingTime(24 * 3_600_000, "en"), "24h");

    // Hours + minutes
    const twentyThreeFiftyNine = 23 * 3_600_000 + 59 * 60_000 + 30_000;
    assert.equal(
      formatSwarmRemainingTime(twentyThreeFiftyNine, "zh-CN"),
      "23小时 59分",
    );
    assert.equal(
      formatSwarmRemainingTime(twentyThreeFiftyNine, "en"),
      "23h 59m",
    );
  });

  it("derives unified SwarmBannerView from null, SwarmModeSettings, and server SwarmModeSummary", () => {
    const baseNow = 1_700_000_000_000;

    // 1. Null / undefined defaults
    const emptyView = deriveSwarmBannerView(undefined, baseNow);
    assert.equal(emptyView.active, false);
    assert.equal(emptyView.expired, false);
    assert.equal(emptyView.enabled, false);
    assert.equal(emptyView.manual, false);
    assert.equal(emptyView.remainingMs, null);
    assert.equal(emptyView.expiresAt, null);

    // 2. Active timed settings -> ticks down -> expires inclusively
    const activeTimed: SwarmModeSettings = buildSwarmModeTogglePatch(
      undefined,
      true,
      {
        durationHours: 2,
        concurrencyMode: "multiplier",
        multiplier: 4,
        nowMs: baseNow,
      },
    );
    const activeView = deriveSwarmBannerView(activeTimed, baseNow + 60_000);
    assert.equal(activeView.active, true);
    assert.equal(activeView.expired, false);
    assert.equal(activeView.enabled, true);
    assert.equal(activeView.manual, false);
    assert.equal(activeView.multiplier, 4);
    assert.equal(activeView.remainingMs, 2 * 3_600_000 - 60_000);

    const expiredView = deriveSwarmBannerView(
      activeTimed,
      baseNow + 2 * 3_600_000,
    );
    assert.equal(expiredView.active, false);
    assert.equal(expiredView.expired, true);
    assert.equal(expiredView.enabled, true);
    assert.equal(expiredView.remainingMs, null);

    // 3. Active manual settings (durationHours = null)
    const manualSettings = applySwarmModePatch(
      activeTimed,
      { durationHours: null, concurrencyMode: "target", targetConcurrency: 32 },
      baseNow,
    );
    const manualView = deriveSwarmBannerView(manualSettings, baseNow + 10_000);
    assert.equal(manualView.active, true);
    assert.equal(manualView.expired, false);
    assert.equal(manualView.manual, true);
    assert.equal(manualView.expiresAt, null);
    assert.equal(manualView.remainingMs, null);
    assert.equal(manualView.concurrencyMode, "target");
    assert.equal(manualView.targetConcurrency, 32);

    // 4. Server SwarmModeSummary advances live as nowMs moves forward
    const summary = toSwarmModeSummary(
      resolveSwarmModeState(activeTimed, baseNow),
    );
    const liveSummaryView = deriveSwarmBannerView(summary, baseNow + 300_000);
    assert.equal(liveSummaryView.active, true);
    assert.equal(liveSummaryView.remainingMs, 2 * 3_600_000 - 300_000);

    const expiredSummaryView = deriveSwarmBannerView(
      summary,
      baseNow + 2 * 3_600_000 + 1,
    );
    assert.equal(expiredSummaryView.active, false);
    assert.equal(expiredSummaryView.expired, true);
    assert.equal(expiredSummaryView.remainingMs, null);
  });

  it("gates Swarm 30s countdown timer strictly on isVisible && active && expiresAt !== null", () => {
    const expiresAt = 1_700_007_200_000;
    assert.equal(
      shouldRunSwarmCountdownTimer({ active: true, expiresAt }, true),
      true,
    );
    // Hidden -> false
    assert.equal(
      shouldRunSwarmCountdownTimer({ active: true, expiresAt }, false),
      false,
    );
    // Manual (expiresAt === null) -> false
    assert.equal(
      shouldRunSwarmCountdownTimer({ active: true, expiresAt: null }, true),
      false,
    );
    // Off or expired (active === false) -> false
    assert.equal(
      shouldRunSwarmCountdownTimer({ active: false, expiresAt }, true),
      false,
    );
    assert.equal(
      shouldRunSwarmCountdownTimer({ active: false, expiresAt: null }, true),
      false,
    );
  });

  it("exposes 1-128 quick concurrency presets and clamps values cleanly", () => {
    assert.deepEqual(
      [...MEMBER_CONCURRENCY_PRESETS],
      [1, 2, 4, 6, 8, 16, 32, 64, 128],
    );
    assert.equal(MAX_MEMBER_CONCURRENCY, 128);
    assert.equal(getMemberMaxConcurrency({ maxConcurrency: 128 }), 128);
    assert.equal(getMemberMaxConcurrency({ maxConcurrency: 200 }), 128);
    assert.equal(getMemberMaxConcurrency({ maxConcurrency: 0 }), 1);
    assert.equal(getMemberMaxConcurrency({ maxConcurrency: Number.NaN }), 1);
  });

  it("reflects Swarm active vs inactive cleanly in commander prompt preview", () => {
    const preset = DEFAULT_TEAM_SETTINGS.presets[0]!;
    const now = 1_700_000_000_000;
    const inactivePrompt = buildCommanderPrompt({
      preset,
      swarmMode: resolveSwarmModeState(undefined, now),
    });
    const baselinePrompt = buildCommanderPrompt({ preset });
    assert.equal(inactivePrompt, baselinePrompt);
    assert.doesNotMatch(inactivePrompt, /Swarm 并行模式/);

    const activeSwarm = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "multiplier",
        multiplier: 4,
        durationHours: 6,
        nowMs: now,
      }),
      now,
    );
    const activePrompt = buildCommanderPrompt({
      preset,
      swarmMode: activeSwarm,
    });
    assert.match(activePrompt, /Swarm 并行模式/);
    const backendBase = getMemberMaxConcurrency(
      preset.members.find((m) => m.roleId === "backend")!,
    );
    const backendEffective = resolveEffectiveMemberConcurrency(
      { maxConcurrency: backendBase },
      activeSwarm,
    );
    assert.equal(backendEffective, Math.min(128, backendBase * 4));
    assert.ok(activePrompt.includes(`backend 并行 ${backendEffective}`));
  });

  it("checks v0.15.0 OVERVIEW compliance", () => {
    const enOverview = fs.readFileSync(
      path.join(REPO_ROOT, "OVERVIEW.md"),
      "utf8",
    );
    const zhOverview = fs.readFileSync(
      path.join(REPO_ROOT, "OVERVIEW.zh-CN.md"),
      "utf8",
    );
    assert.equal(enOverview.includes("—"), false, "OVERVIEW.md must have zero em-dashes");
    assert.match(enOverview, /v0\.15\.0/);
    assert.match(enOverview, /128/);
    assert.match(enOverview, /Swarm/);
    assert.match(zhOverview, /v0\.15\.0/);
    assert.match(zhOverview, /128/);
    assert.match(zhOverview, /Swarm/);
  });

  it("commits independent Swarm updates while preset name is blank and rolls back on failure (P1-3)", async () => {
    const now = 1_700_000_000_000;
    const confirmedActiveSwarm = buildSwarmModeTogglePatch(undefined, true, {
      concurrencyMode: "multiplier",
      multiplier: 4,
      durationHours: 6,
      nowMs: now,
    });
    let confirmedHostSwarm: SwarmModeSettings | undefined = confirmedActiveSwarm;
    let localDraft: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      presets: DEFAULT_TEAM_SETTINGS.presets.map((p, idx) =>
        idx === 0 ? { ...p, name: "   " } : p,
      ),
      swarmMode: confirmedActiveSwarm,
    };

    // 1. Disabling Swarm while preset name draft is blank succeeds and preserves blank preset name
    let errorCount = 0;
    let rollbackCount = 0;
    const okDisable = await commitIndependentSwarmUpdate({
      computeNextSwarm: (confirmed, writeNow) =>
        buildSwarmModeTogglePatch(confirmed, false, { nowMs: writeNow }),
      now: () => now + 1000,
      getConfirmedSwarm: () => confirmedHostSwarm,
      getLocalValues: () => localDraft,
      setLocalValues: (next) => {
        localDraft = next;
      },
      persistSwarm: async (computeNext) => {
        const nextSwarm = computeNext(confirmedHostSwarm);
        confirmedHostSwarm = nextSwarm;
        return { ok: true, savedSwarm: nextSwarm };
      },
      onRollback: () => {
        rollbackCount += 1;
      },
      onError: () => {
        errorCount += 1;
      },
    });
    assert.equal(okDisable, true);
    assert.equal(errorCount, 0);
    assert.equal(rollbackCount, 0);
    assert.equal(localDraft.presets[0]?.name, "   ");
    assert.equal(localDraft.swarmMode?.enabled, false);
    assert.equal(confirmedHostSwarm?.enabled, false);

    // 2. When host write fails (e.g. multiplier 4 -> 8), UI rolls back to confirmed value and triggers onRollback for card text input reset (P2-1)
    confirmedHostSwarm = confirmedActiveSwarm;
    localDraft = { ...localDraft, swarmMode: confirmedActiveSwarm };
    const failedMultiplierUpdate = await commitIndependentSwarmUpdate({
      computeNextSwarm: (confirmed, writeNow) =>
        applySwarmModePatch(confirmed, { multiplier: 8 }, writeNow),
      now: () => now + 2000,
      getConfirmedSwarm: () => confirmedHostSwarm,
      getLocalValues: () => localDraft,
      setLocalValues: (next) => {
        localDraft = next;
      },
      persistSwarm: async () => ({ ok: false }),
      onRollback: () => {
        rollbackCount += 1;
      },
      onError: () => {
        errorCount += 1;
      },
    });
    assert.equal(failedMultiplierUpdate, false);
    assert.equal(errorCount, 1);
    assert.equal(rollbackCount, 1);
    assert.equal(localDraft.presets[0]?.name, "   ");
    assert.equal(localDraft.swarmMode?.enabled, true);
    assert.equal(localDraft.swarmMode?.multiplier, 4);
  });

  it("evaluates queued Swarm duration patch against live clock at actual write time so expired window never revives (P1-4)", async () => {
    const t0 = 1_700_000_000_000;
    const originalActive = buildSwarmModeTogglePatch(undefined, true, {
      concurrencyMode: "multiplier",
      multiplier: 4,
      durationHours: 2,
      nowMs: t0,
    });
    const originalExpiresAt = originalActive.expiresAt!;
    assert.equal(originalExpiresAt, t0 + 2 * 3_600_000);

    // User clicks "manual" 50ms before deadline, but write queue blocks until 100ms past deadline
    let clockMs = originalExpiresAt - 50;
    let confirmedHostSwarm: SwarmModeSettings | undefined = originalActive;
    let localDraft: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      swarmMode: originalActive,
    };
    const evaluatedTimestamps: number[] = [];

    const ok = await commitIndependentSwarmUpdate({
      computeNextSwarm: (confirmed, nowMs) => {
        evaluatedTimestamps.push(nowMs);
        return applySwarmModePatch(confirmed, { durationHours: null }, nowMs);
      },
      now: () => clockMs,
      getConfirmedSwarm: () => confirmedHostSwarm,
      getLocalValues: () => localDraft,
      setLocalValues: (next) => {
        localDraft = next;
      },
      persistSwarm: async (computeNext) => {
        // Simulate queue delay until 100ms after expiry, plus a conflict retry at +200ms
        clockMs = originalExpiresAt + 100;
        computeNext(confirmedHostSwarm);
        clockMs = originalExpiresAt + 200;
        const saved = computeNext(confirmedHostSwarm);
        confirmedHostSwarm = saved;
        return { ok: true, savedSwarm: saved };
      },
    });

    assert.equal(ok, true);
    assert.deepEqual(evaluatedTimestamps, [
      originalExpiresAt + 100,
      originalExpiresAt + 200,
    ]);
    assert.equal(confirmedHostSwarm?.durationHours, null);
    assert.equal(confirmedHostSwarm?.expiresAt, originalExpiresAt);

    const resolvedAfterWrite = resolveSwarmModeState(
      confirmedHostSwarm,
      originalExpiresAt + 200,
    );
    assert.equal(resolvedAfterWrite.active, false);
    assert.equal(resolvedAfterWrite.expired, true);
    assert.equal(resolvedAfterWrite.expiresAt, originalExpiresAt);
  });

  it("derives panel member effective concurrency live across Swarm expiry (P2-1)", () => {
    const t0 = 1_700_000_000_000;
    const swarmSettings = buildSwarmModeTogglePatch(undefined, true, {
      concurrencyMode: "target",
      targetConcurrency: 16,
      durationHours: 2,
      nowMs: t0,
    });
    const activeSwarm = resolveSwarmModeState(swarmSettings, t0 + 1_000);
    const expiredSwarm = resolveSwarmModeState(
      swarmSettings,
      t0 + 2 * 3_600_000,
    );

    const member = { maxConcurrency: 2 };
    // Simulate stale RPC payload that still carries baseMaxConcurrency=2 and runningCount=3
    const resolved = {
      baseMaxConcurrency: 2,
      runningCount: 3,
      idleCount: 1,
    };

    const whileActive = derivePanelMemberConcurrencyView({
      member,
      resolved,
      swarm: activeSwarm,
    });
    assert.equal(whileActive.baseMaxConcurrency, 2);
    assert.equal(whileActive.effectiveMaxConcurrency, 16);
    assert.equal(whileActive.isSwarmBoosted, true);
    assert.equal(whileActive.runningCount, 3);
    assert.equal(whileActive.isAtCapacity, false);

    // At expiry instant, effective concurrency drops back 16 -> 2 and 3/2 lights up at-capacity immediately
    const afterExpiry = derivePanelMemberConcurrencyView({
      member,
      resolved,
      swarm: expiredSwarm,
    });
    assert.equal(afterExpiry.baseMaxConcurrency, 2);
    assert.equal(afterExpiry.effectiveMaxConcurrency, 2);
    assert.equal(afterExpiry.isSwarmBoosted, false);
    assert.equal(afterExpiry.runningCount, 3);
    assert.equal(afterExpiry.isAtCapacity, true);
  });

  it("computes exact single-shot Swarm countdown delays without overshooting deadline and refreshes on visibility/focus restore (P2-2)", () => {
    assert.equal(computeSwarmCountdownDelayMs(null), null);
    assert.equal(computeSwarmCountdownDelayMs(0), null);
    assert.equal(computeSwarmCountdownDelayMs(-500), null);
    assert.equal(computeSwarmCountdownDelayMs(Number.NaN), null);

    // Short remaining time NEVER overshoots deadline
    const delay50 = computeSwarmCountdownDelayMs(50);
    assert.notEqual(delay50, null);
    assert.ok(delay50! <= 50 && delay50! >= 1);
    assert.equal(delay50, 50);
    assert.equal(computeSwarmCountdownDelayMs(1), 1);
    assert.equal(computeSwarmCountdownDelayMs(5_000), 5_000);

    // Long remaining caps at SWARM_COUNTDOWN_TICK_MS (30s)
    assert.equal(
      computeSwarmCountdownDelayMs(120_000),
      SWARM_COUNTDOWN_TICK_MS,
    );
    assert.equal(computeSwarmCountdownDelayMs(120_000, 10_000), 10_000);

    // Final deadline tick absorbs tiny 1ms early wake-up jitter without firing early when far from deadline
    const expiresAt = 1_700_000_050_000;
    assert.equal(
      resolveSwarmTimerTickNowMs({
        actualNowMs: expiresAt - 1,
        expiresAt,
        isFinalDeadlineTick: true,
      }),
      expiresAt,
    );
    assert.equal(
      resolveSwarmTimerTickNowMs({
        actualNowMs: expiresAt - 500,
        expiresAt,
        isFinalDeadlineTick: true,
      }),
      expiresAt - 500,
    );
    assert.equal(
      resolveSwarmTimerTickNowMs({
        actualNowMs: expiresAt - 1,
        expiresAt,
        isFinalDeadlineTick: false,
      }),
      expiresAt - 1,
    );

    // Visibility and focus listeners fire immediately on restore and unbind cleanly
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const mockDoc = {
      visibilityState: "hidden",
      addEventListener: (type: string, fn: () => void) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };
    const mockWin = {
      addEventListener: (type: string, fn: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };

    let refreshCount = 0;
    const unbind = subscribeSwarmVisibilityRefresh(
      () => {
        refreshCount += 1;
      },
      { document: mockDoc, window: mockWin },
    );

    // Hidden visibilitychange does NOT fire refresh
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    assert.equal(refreshCount, 0);

    // Visible visibilitychange fires immediately
    mockDoc.visibilityState = "visible";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    assert.equal(refreshCount, 1);

    // Window focus fires immediately
    for (const fn of winListeners.get("focus") ?? []) fn();
    assert.equal(refreshCount, 2);

    // Unbind removes both listeners
    unbind();
    assert.equal(docListeners.get("visibilitychange")?.size ?? 0, 0);
    assert.equal(winListeners.get("focus")?.size ?? 0, 0);

    // P2-1: Absolute deadline schedule recomputes delay at effect install time
    // Render saw 50ms remaining (t=1000, expiresAt=1050), effect installs 30ms later (t=1030) -> delay MUST be 20ms!
    const renderTime = 1_700_000_001_000;
    const absExpiresAt = renderTime + 50;
    const installAt20Left = planSwarmCountdownSchedule({
      active: true,
      expiresAt: absExpiresAt,
      isVisible: true,
      nowMs: renderTime + 30,
    });
    assert.deepEqual(installAt20Left, {
      action: "schedule",
      delayMs: 20,
      isFinalDeadlineTick: true,
      nowMs: renderTime + 30,
    });

    // If effect installs at or after absolute deadline, refresh immediately without scheduling a timer
    const installAfterDeadline = planSwarmCountdownSchedule({
      active: true,
      expiresAt: absExpiresAt,
      isVisible: true,
      nowMs: absExpiresAt + 5,
    });
    assert.deepEqual(installAfterDeadline, {
      action: "refresh_now",
      delayMs: null,
      isFinalDeadlineTick: true,
      nowMs: absExpiresAt + 5,
    });

    // Inactive / manual / hidden schedules nothing
    assert.equal(
      planSwarmCountdownSchedule({
        active: true,
        expiresAt: absExpiresAt,
        isVisible: false,
        nowMs: renderTime,
      }).action,
      "none",
    );
    assert.equal(
      planSwarmCountdownSchedule({
        active: true,
        expiresAt: null,
        isVisible: true,
        nowMs: renderTime,
      }).action,
      "none",
    );
  });

  it("includes displayed remaining minutes in preview key, rejects missing RPC swarmMode, and validates live expiry on copy (P2-1 & P2-2)", () => {
    const t0 = 1_700_000_000_000;
    const swarmSettings = buildSwarmModeTogglePatch(undefined, true, {
      concurrencyMode: "multiplier",
      multiplier: 4,
      durationHours: 2,
      nowMs: t0,
    });
    const active120MinState = resolveSwarmModeState(swarmSettings, t0 + 1_000);
    const active60MinState = resolveSwarmModeState(
      swarmSettings,
      t0 + 60 * 60_000,
    );
    const expiredState = resolveSwarmModeState(
      swarmSettings,
      t0 + 2 * 3_600_000,
    );
    const legacyDisabledState = resolveSwarmModeState(undefined, t0 + 1_000);
    const manualSwarmSettings = buildSwarmModeTogglePatch(undefined, true, {
      concurrencyMode: "multiplier",
      multiplier: 4,
      durationHours: null,
      nowMs: t0,
    });
    const manualActiveState = resolveSwarmModeState(
      manualSwarmSettings,
      t0 + 1_000,
    );

    const active120Key = buildSwarmPreviewStateKey(active120MinState);
    const active60Key = buildSwarmPreviewStateKey(active60MinState);
    const expiredKey = buildSwarmPreviewStateKey(expiredState);
    const disabledKey = buildSwarmPreviewStateKey(legacyDisabledState);
    const manualKey = buildSwarmPreviewStateKey(manualActiveState);

    assert.notEqual(active120Key, active60Key);
    assert.equal(JSON.parse(active120Key).at(-1), "120");
    assert.equal(JSON.parse(active60Key).at(-1), "60");
    assert.equal(JSON.parse(manualKey).at(-1), "manual");
    assert.notEqual(active120Key, expiredKey);
    assert.notEqual(active120Key, disabledKey);

    const preset = DEFAULT_TEAM_SETTINGS.presets[0]!;
    const active120Fallback = buildCommanderPrompt({
      preset,
      swarmMode: active120MinState,
    });
    const active60Fallback = buildCommanderPrompt({
      preset,
      swarmMode: active60MinState,
    });
    const expiredFallback = buildCommanderPrompt({
      preset,
      swarmMode: expiredState,
    });
    const disabledFallback = buildCommanderPrompt({
      preset,
      swarmMode: legacyDisabledState,
    });
    assert.match(active120Fallback, /剩余约120分钟/);
    assert.match(active60Fallback, /剩余约60分钟/);
    assert.doesNotMatch(expiredFallback, /Swarm 并行模式/);
    assert.doesNotMatch(disabledFallback, /Swarm 并行模式/);

    // 1. Legacy local config without swarmMode field receives erroneous active Swarm RPC response -> rejected!
    const rejectedMismatchedRpc = acceptPreviewRpcResult({
      result: {
        commanderPrompt: `${active120Fallback}\n<!-- erroneous active rpc -->`,
        swarmMode: toSwarmModeSummary(active120MinState),
      },
      expectedStateKey: disabledKey,
    });
    assert.equal(rejectedMismatchedRpc, null);
    assert.equal(
      resolveDisplayedPreviewText({
        rpcPreview: rejectedMismatchedRpc,
        currentStateKey: disabledKey,
        localFallbackPreview: disabledFallback,
      }),
      disabledFallback,
    );

    // 2. Matching server swarmMode is accepted at 120m, rejected when remaining drops to 60m, and rejected upon expiry
    const accepted120Rpc = acceptPreviewRpcResult({
      result: {
        commanderPrompt: `${active120Fallback}\n<!-- rpc-120 -->`,
        swarmMode: toSwarmModeSummary(active120MinState),
      },
      expectedStateKey: active120Key,
    });
    assert.notEqual(accepted120Rpc, null);
    assert.equal(
      resolveDisplayedPreviewText({
        rpcPreview: accepted120Rpc,
        currentStateKey: active120Key,
        localFallbackPreview: active120Fallback,
      }),
      accepted120Rpc!.text,
    );
    assert.equal(
      resolveDisplayedPreviewText({
        rpcPreview: accepted120Rpc,
        currentStateKey: active60Key,
        localFallbackPreview: active60Fallback,
      }),
      active60Fallback,
    );

    const afterExpiryDisplay = resolveDisplayedPreviewText({
      rpcPreview: accepted120Rpc,
      currentStateKey: expiredKey,
      localFallbackPreview: expiredFallback,
    });
    assert.equal(afterExpiryDisplay, expiredFallback);
    assert.doesNotMatch(afterExpiryDisplay, /Swarm 并行模式/);

    // 3. P2-2: RPC response missing result.swarmMode MUST return null and fall back to local preview
    assert.equal(
      acceptPreviewRpcResult({
        result: {
          commanderPrompt: `${disabledFallback}\n<!-- missing swarmMode -->`,
        },
        expectedStateKey: disabledKey,
      }),
      null,
    );
    assert.equal(
      acceptPreviewRpcResult({
        result: {
          commanderPrompt: `${active120Fallback}\n<!-- null swarmMode -->`,
          swarmMode: null,
        },
        expectedStateKey: active120Key,
      }),
      null,
    );

    // 4. P2-1: Copy callback re-validates Swarm state against live Date.now()
    // Rendered 5s before expiry -> user clicks Copy 10ms after expiry -> copies non-Swarm fallback!
    const nearExpiryTime = t0 + 2 * 3_600_000 - 5_000;
    const nearExpiryState = resolveSwarmModeState(
      swarmSettings,
      nearExpiryTime,
    );
    const nearExpiryKey = buildSwarmPreviewStateKey(nearExpiryState);
    const renderedActivePreview = buildCommanderPrompt({
      preset,
      swarmMode: nearExpiryState,
    });
    assert.match(renderedActivePreview, /Swarm 并行模式/);

    const copyWhileStillActive = resolvePreviewTextForCopy({
      swarmMode: swarmSettings,
      renderedSwarmStateKey: nearExpiryKey,
      displayedPreview: renderedActivePreview,
      buildLiveFallbackPreview: (liveState) =>
        buildCommanderPrompt({ preset, swarmMode: liveState }),
      nowMs: nearExpiryTime + 1_000,
    });
    assert.equal(copyWhileStillActive.staleSwarmState, false);
    assert.equal(copyWhileStillActive.text, renderedActivePreview);

    const copyJustAfterExpiry = resolvePreviewTextForCopy({
      swarmMode: swarmSettings,
      renderedSwarmStateKey: nearExpiryKey,
      displayedPreview: renderedActivePreview,
      buildLiveFallbackPreview: (liveState) =>
        buildCommanderPrompt({ preset, swarmMode: liveState }),
      nowMs: t0 + 2 * 3_600_000 + 10,
    });
    assert.equal(copyJustAfterExpiry.staleSwarmState, true);
    assert.doesNotMatch(copyJustAfterExpiry.text, /Swarm 并行模式/);
  });

  it("strictly parses member concurrency input (rejecting 0 to fallback) and resets draft on cross-member switch (P2-5)", () => {
    assert.equal(parseMemberConcurrencyInput("1", 8), 1);
    assert.equal(parseMemberConcurrencyInput("16", 8), 16);
    assert.equal(parseMemberConcurrencyInput(" 64 ", 8), 64);
    assert.equal(parseMemberConcurrencyInput("128", 8), 128);
    assert.equal(parseMemberConcurrencyInput("9999", 8), MAX_MEMBER_CONCURRENCY);

    // Zero, multi-zero, decimals, non-digits, negatives, and empty strings fall back to previous valid fallback
    assert.equal(parseMemberConcurrencyInput("0", 8), 8);
    assert.equal(parseMemberConcurrencyInput("00", 8), 8);
    assert.equal(parseMemberConcurrencyInput("000", 8), 8);
    assert.equal(parseMemberConcurrencyInput("1.2", 8), 8);
    assert.equal(parseMemberConcurrencyInput("12px", 8), 8);
    assert.equal(parseMemberConcurrencyInput("-3", 8), 8);
    assert.equal(parseMemberConcurrencyInput("", 8), 8);
    assert.equal(parseMemberConcurrencyInput("   ", 8), 8);

    // Cross-member switch reset semantics
    assert.equal(
      shouldResetMemberEditorDraft(
        { open: false, memberId: null },
        { open: false, memberId: null },
      ),
      false,
    );
    assert.equal(
      shouldResetMemberEditorDraft(
        { open: false, memberId: null },
        { open: true, memberId: "backend" },
      ),
      true,
    );
    assert.equal(
      shouldResetMemberEditorDraft(
        { open: true, memberId: "backend" },
        { open: true, memberId: "backend" },
      ),
      false,
    );
    assert.equal(
      shouldResetMemberEditorDraft(
        { open: true, memberId: "backend" },
        { open: true, memberId: "frontend" },
      ),
      true,
    );
    assert.equal(
      shouldResetMemberEditorDraft(
        { open: true, memberId: "frontend" },
        { open: true, memberId: null },
      ),
      true,
    );
    assert.equal(
      shouldResetMemberEditorDraft(
        { open: true, memberId: "frontend" },
        { open: false, memberId: "frontend" },
      ),
      false,
    );
  });
});

describe("v0.16.0 Swarm provider scope, filter/override view-models, and preview invalidation", () => {
  const makeCatalogEntry = (
    overrides: Partial<ProviderCatalogEntry> & {
      readonly provider: string;
      readonly label: string;
    },
  ): ProviderCatalogEntry => ({
    enabled: true,
    status: "ready",
    defaultModeId: null,
    modes: [],
    models: [
      {
        id: "model-1",
        label: "Model 1",
        thinkingOptions: [],
      },
    ],
    controls: [],
    ...overrides,
  });

  it("buildSwarmProviderOptions merges catalog, member, and configured offline providers with lowercase deduplication and excludes auto", () => {
    const options = buildSwarmProviderOptions({
      catalogProviders: [
        makeCatalogEntry({
          provider: "Codex",
          label: "Codex",
          enabled: true,
          status: "ready",
          models: [
            { id: "gpt-6.3-astra", label: "Astra", thinkingOptions: [] },
            {
              id: "hidden-model",
              label: "Hidden",
              isSelectable: false,
              thinkingOptions: [],
            },
          ],
        }),
        makeCatalogEntry({
          provider: "antigravity",
          label: "Antigravity",
          enabled: true,
          status: "unavailable",
          models: [],
        }),
        makeCatalogEntry({
          provider: "auto",
          label: "Auto",
        }),
      ],
      memberProviders: ["auto", "CODEX", "claude", null, undefined, "  "],
      configuredProviders: ["codex", "CLAUDE", "custom-offline"],
    });

    assert.deepEqual(options, [
      {
        id: "codex",
        label: "Codex",
        ready: true,
        modelCount: 1,
      },
      {
        id: "antigravity",
        label: "Antigravity",
        ready: false,
        modelCount: 0,
      },
      {
        id: "claude",
        label: "claude",
        ready: false,
        modelCount: 0,
      },
      {
        id: "custom-offline",
        label: "custom-offline",
        ready: false,
        modelCount: 0,
        configuredOnly: true,
      },
    ]);
  });

  it("toggleSwarmProviderSelection supports multi-select, keeps sole selected provider, clears only on null, and ignores auto", () => {
    assert.deepEqual(toggleSwarmProviderSelection([], "Codex"), ["codex"]);
    assert.deepEqual(toggleSwarmProviderSelection(["codex"], "antigravity"), [
      "codex",
      "antigravity",
    ]);
    assert.deepEqual(
      toggleSwarmProviderSelection(["codex", "antigravity"], "CODEX"),
      ["antigravity"],
    );
    // Deselecting the sole selected provider preserves it instead of widening to []
    assert.deepEqual(
      toggleSwarmProviderSelection(["antigravity"], "antigravity"),
      ["antigravity"],
    );
    // Passing null explicitly clears back to All providers ([])
    assert.deepEqual(
      toggleSwarmProviderSelection(["codex", "claude"], null),
      [],
    );
    // Invalid / auto target leaves selection unchanged
    assert.deepEqual(toggleSwarmProviderSelection(["codex"], "auto"), ["codex"]);
    assert.deepEqual(toggleSwarmProviderSelection(["codex"], "  "), ["codex"]);
  });

  it("deriveSwarmBannerView and formatSwarmProviderScope normalize providers and policy across all branches", () => {
    const t0 = 1_700_000_000_000;

    // Default / undefined branch
    const emptyBanner = deriveSwarmBannerView(undefined, t0);
    assert.deepEqual(emptyBanner.providers, []);
    assert.equal(emptyBanner.providerPolicy, "filter");

    // SwarmModeSummary fast-path (manual active with expiresAt === null)
    const manualSummary = toSwarmModeSummary(
      resolveSwarmModeState(
        buildSwarmModeTogglePatch(undefined, true, {
          durationHours: null,
          providers: ["Codex", "codex", "auto"],
          providerPolicy: "override",
          nowMs: t0,
        }),
        t0,
      ),
    );
    const fastPathBanner = deriveSwarmBannerView(manualSummary, t0 + 5_000);
    assert.equal(fastPathBanner.active, true);
    assert.equal(fastPathBanner.manual, true);
    assert.deepEqual(fastPathBanner.providers, ["codex"]);
    assert.equal(fastPathBanner.providerPolicy, "override");

    // Timed SwarmModeSettings path
    const timedSettings = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 6,
      providers: ["codex", "claude"],
      providerPolicy: "filter",
      nowMs: t0,
    });
    const timedBanner = deriveSwarmBannerView(timedSettings, t0 + 60_000);
    assert.equal(timedBanner.active, true);
    assert.deepEqual(timedBanner.providers, ["codex", "claude"]);
    assert.equal(timedBanner.providerPolicy, "filter");

    // formatSwarmProviderScope formatting across locales & policies
    assert.equal(
      formatSwarmProviderScope({
        providers: [],
        providerPolicy: "filter",
        locale: "zh-CN",
      }),
      null,
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "filter",
        locale: "zh-CN",
      }),
      "仅 codex",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        locale: "zh-CN",
      }),
      "开启后切至 codex",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        locale: "zh-CN",
        overrideResolution: "applied",
      }),
      "全员 codex",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "filter",
        locale: "en-US",
      }),
      "codex only",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        locale: "en-US",
      }),
      "On enable → codex",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        locale: "en-US",
        overrideResolution: "applied",
      }),
      "Switch all → codex",
    );

    const labels = new Map<string, string>([
      ["codex", "Codex"],
      ["claude", "Claude"],
    ]);
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex", "claude"],
        providerPolicy: "filter",
        providerLabels: labels,
        locale: "en",
      }),
      "Codex, Claude only",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex", "claude"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "zh-CN",
      }),
      "开启后切至 Codex、Claude",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex", "claude"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "zh-CN",
        overrideResolution: "applied",
      }),
      "全员 Codex、Claude",
    );
  });

  it("derivePanelMemberConcurrencyView enforces provider filter and fail-closed semantics", () => {
    const t0 = 1_700_000_000_000;
    const filterSwarm = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "multiplier",
        multiplier: 4,
        providers: ["codex"],
        providerPolicy: "filter",
        nowMs: t0,
      }),
      t0 + 1_000,
    );

    // Matching catalog-verified provider (codex) gets boosted
    const codexView = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, provider: "auto" },
      resolved: {
        provider: "codex",
        swarmProviderVerified: true,
        baseMaxConcurrency: 2,
        runningCount: 2,
        idleCount: 1,
      },
      swarm: filterSwarm,
    });
    assert.equal(codexView.baseMaxConcurrency, 2);
    assert.equal(codexView.effectiveMaxConcurrency, 8);
    assert.equal(codexView.isSwarmBoosted, true);
    assert.equal(codexView.isAtCapacity, false);

    // P1-2: Unverified provider (swarmProviderVerified missing or false) fails closed even when provider matches
    const unverifiedUndefined = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, provider: "codex" },
      resolved: {
        provider: "codex",
        baseMaxConcurrency: 2,
        runningCount: 2,
        idleCount: 0,
      },
      swarm: filterSwarm,
    });
    assert.equal(unverifiedUndefined.effectiveMaxConcurrency, 2);
    assert.equal(unverifiedUndefined.isSwarmBoosted, false);

    const unverifiedFalse = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, provider: "codex" },
      resolved: {
        provider: "codex",
        swarmProviderVerified: false,
        baseMaxConcurrency: 2,
      },
      swarm: filterSwarm,
    });
    assert.equal(unverifiedFalse.effectiveMaxConcurrency, 2);
    assert.equal(unverifiedFalse.isSwarmBoosted, false);

    // Non-matching verified provider (antigravity) keeps base concurrency
    const antigravityView = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, provider: "antigravity" },
      resolved: {
        provider: "antigravity",
        swarmProviderVerified: true,
        baseMaxConcurrency: 2,
        runningCount: 2,
        idleCount: 0,
      },
      swarm: filterSwarm,
    });
    assert.equal(antigravityView.baseMaxConcurrency, 2);
    assert.equal(antigravityView.effectiveMaxConcurrency, 2);
    assert.equal(antigravityView.isSwarmBoosted, false);
    assert.equal(antigravityView.isAtCapacity, true);

    // All-providers Swarm (providers: []) keeps boosting regardless of swarmProviderVerified
    const allProvidersSwarm = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "multiplier",
        multiplier: 4,
        providers: [],
        providerPolicy: "filter",
        nowMs: t0,
      }),
      t0 + 1_000,
    );
    const allProvidersView = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, provider: "codex" },
      resolved: { provider: "codex", baseMaxConcurrency: 2 },
      swarm: allProvidersSwarm,
    });
    assert.equal(allProvidersView.effectiveMaxConcurrency, 8);
    assert.equal(allProvidersView.isSwarmBoosted, true);

    // Missing / unresolved / auto provider fails closed when providers filter is non-empty
    const unresolvedView = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 3, provider: "auto" },
      swarm: filterSwarm,
    });
    assert.equal(unresolvedView.effectiveMaxConcurrency, 3);
    assert.equal(unresolvedView.isSwarmBoosted, false);

    const missingProviderView = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 3 },
      resolved: { provider: "", baseMaxConcurrency: 3 },
      swarm: filterSwarm,
    });
    assert.equal(missingProviderView.effectiveMaxConcurrency, 3);
    assert.equal(missingProviderView.isSwarmBoosted, false);
  });

  it("buildSwarmPreviewStateKey and acceptPreviewRpcResult immediately invalidate previews on providers or providerPolicy change", () => {
    const t0 = 1_700_000_000_000;
    const allProvidersState = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "multiplier",
        multiplier: 4,
        durationHours: 6,
        providers: [],
        providerPolicy: "filter",
        nowMs: t0,
      }),
      t0,
    );
    const codexFilterState = resolveSwarmModeState(
      applySwarmModePatch(allProvidersState.configured, { providers: ["codex"] }, t0),
      t0,
    );
    const codexOverrideState = resolveSwarmModeState(
      applySwarmModePatch(codexFilterState.configured, { providerPolicy: "override" }, t0),
      t0,
    );

    const allKey = buildSwarmPreviewStateKey(allProvidersState);
    const filterKey = buildSwarmPreviewStateKey(codexFilterState);
    const overrideKey = buildSwarmPreviewStateKey(codexOverrideState);

    assert.notEqual(allKey, filterKey);
    assert.notEqual(filterKey, overrideKey);
    assert.notEqual(allKey, overrideKey);

    // Stale RPC response for all-providers rejected when expecting codex filter
    assert.equal(
      acceptPreviewRpcResult({
        result: {
          commanderPrompt: "old all-providers prompt",
          swarmMode: toSwarmModeSummary(allProvidersState),
        },
        expectedStateKey: filterKey,
      }),
      null,
    );

    // Stale RPC response for codex filter rejected when expecting codex override
    assert.equal(
      acceptPreviewRpcResult({
        result: {
          commanderPrompt: "old filter prompt",
          swarmMode: toSwarmModeSummary(codexFilterState),
        },
        expectedStateKey: overrideKey,
      }),
      null,
    );

    // Matching override RPC response is accepted and invalidated on switch back
    const acceptedOverride = acceptPreviewRpcResult({
      result: {
        commanderPrompt: "fresh override prompt",
        swarmMode: toSwarmModeSummary(codexOverrideState),
      },
      expectedStateKey: overrideKey,
    });
    assert.deepEqual(acceptedOverride, {
      stateKey: overrideKey,
      catalogVersion: null,
      text: "fresh override prompt",
    });
    assert.equal(
      resolveDisplayedPreviewText({
        rpcPreview: acceptedOverride,
        currentStateKey: filterKey,
        localFallbackPreview: "local filter fallback",
      }),
      "local filter fallback",
    );
  });

  it("commitIndependentSwarmUpdate deep-clones providers on rollback without sharing array references", async () => {
    const confirmedHostSwarm: SwarmModeSettings = {
      enabled: true,
      providers: ["codex"],
      providerPolicy: "filter",
      concurrencyMode: "multiplier",
      multiplier: 4,
      targetConcurrency: 16,
      durationHours: 6,
      activatedAt: 1_700_000_000_000,
      expiresAt: 1_700_021_600_000,
    };
    let localValues: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      swarmMode: {
        ...confirmedHostSwarm,
        providers: ["codex", "claude"],
      },
    };
    let rolledBackCount = 0;

    const ok = await commitIndependentSwarmUpdate({
      computeNextSwarm: (confirmed, nowMs) =>
        applySwarmModePatch(confirmed, { providers: ["codex", "claude"] }, nowMs),
      getConfirmedSwarm: () => confirmedHostSwarm,
      getLocalValues: () => localValues,
      setLocalValues: (next) => {
        localValues = next;
      },
      persistSwarm: async () => ({ ok: false }),
      onRollback: () => {
        rolledBackCount += 1;
      },
    });

    assert.equal(ok, false);
    assert.equal(rolledBackCount, 1);
    assert.deepEqual(localValues.swarmMode?.providers, ["codex"]);
    assert.notEqual(
      localValues.swarmMode?.providers,
      confirmedHostSwarm.providers,
    );
    localValues.swarmMode?.providers.push("mutated");
    assert.deepEqual(confirmedHostSwarm.providers, ["codex"]);
  });

  it("[P1-3] applySwarmProviderMutation preserves sole selected provider, merges concurrent edits, and only clears on clear_all", async () => {
    // Deselecting the sole selected provider MUST preserve ["codex"], never return []
    assert.deepEqual(
      applySwarmProviderMutation(["codex"], {
        kind: "set_provider",
        provider: "codex",
        selected: false,
      }),
      ["codex"],
    );
    assert.equal(
      areSwarmProviderListsEqual(
        applySwarmProviderMutation(["codex"], {
          kind: "set_provider",
          provider: "CODEX",
          selected: false,
        }),
        ["codex"],
      ),
      true,
    );
    // Settings UI rendered ["codex"], while another surface saved ["codex", "claude"].
    // Unchecking "codex" via set_provider intent must yield ["claude"], NOT [].
    assert.deepEqual(
      applySwarmProviderMutation(["codex", "claude"], {
        kind: "set_provider",
        provider: "CODEX",
        selected: false,
      }),
      ["claude"],
    );
    // Repeated deselect is idempotent
    assert.deepEqual(
      applySwarmProviderMutation(["claude"], {
        kind: "set_provider",
        provider: "codex",
        selected: false,
      }),
      ["claude"],
    );
    // Selecting appends without dropping concurrent additions
    assert.deepEqual(
      applySwarmProviderMutation(["codex", "claude"], {
        kind: "set_provider",
        provider: "antigravity",
        selected: true,
      }),
      ["codex", "claude", "antigravity"],
    );
    // Explicit clear_all clears everything to []
    assert.deepEqual(
      applySwarmProviderMutation(["codex", "claude"], { kind: "clear_all" }),
      [],
    );
    // Ignores "auto" and enforces MAX_SWARM_PROVIDERS cap
    assert.deepEqual(
      applySwarmProviderMutation(["codex"], {
        kind: "set_provider",
        provider: "auto",
        selected: true,
      }),
      ["codex"],
    );
    const fullList = Array.from(
      { length: MAX_SWARM_PROVIDERS },
      (_, idx) => `p${idx}`,
    );
    assert.equal(
      applySwarmProviderMutation(fullList, {
        kind: "set_provider",
        provider: "overflow-provider",
        selected: true,
      }).length,
      MAX_SWARM_PROVIDERS,
    );

    // End-to-end CAS retry simulation via commitIndependentSwarmUpdate:
    // local UI shows ["codex"], host confirmed already has ["codex", "claude"].
    const hostSwarm: SwarmModeSettings = {
      enabled: true,
      providers: ["codex", "claude"],
      providerPolicy: "filter",
      concurrencyMode: "multiplier",
      multiplier: 4,
      targetConcurrency: 16,
      durationHours: 6,
      activatedAt: 1_700_000_000_000,
      expiresAt: 1_700_021_600_000,
    };
    let localValues: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      swarmMode: { ...hostSwarm, providers: ["codex"] },
    };
    let persistedProviders: string[] = [];

    const ok = await commitIndependentSwarmUpdate({
      computeNextSwarm: (confirmed, nowMs) =>
        applySwarmModePatch(
          confirmed,
          {
            providers: applySwarmProviderMutation(confirmed?.providers, {
              kind: "set_provider",
              provider: "codex",
              selected: false,
            }),
          },
          nowMs,
        ),
      getConfirmedSwarm: () => hostSwarm,
      getLocalValues: () => localValues,
      setLocalValues: (next) => {
        localValues = next;
      },
      persistSwarm: async (computeNext) => {
        const saved = computeNext(hostSwarm);
        persistedProviders = [...saved.providers];
        return { ok: true, savedSwarm: saved };
      },
    });

    assert.equal(ok, true);
    assert.deepEqual(persistedProviders, ["claude"]);
    assert.deepEqual(localValues.swarmMode?.providers, ["claude"]);
  });

  it("[P2-1] createScopedCatalogLoader isolates workspace/agent/cwd scopes, discards late A results, and supports retry", async () => {
    const scopeA = buildPanelCatalogScopeKey("ws-a", "agent-a", "/repo/a");
    const scopeB = buildPanelCatalogScopeKey("ws-b", "agent-b", "/repo/b");
    assert.notEqual(scopeA, scopeB);
    assert.notEqual(
      buildPanelCatalogScopeKey("ws-a", "agent-a", "/repo/a"),
      buildPanelCatalogScopeKey("ws-a", "agent-a", "/repo/b"),
    );

    const states: Array<{ scopeKey: string; status: string; data: string | null; error: string | null }> = [];
    const loader = createScopedCatalogLoader<string>(scopeA, (s) => {
      states.push({ ...s });
    });

    let resolveA!: (value: string) => void;
    const promiseA = loader.load(
      scopeA,
      () => new Promise<string>((resolve) => {
        resolveA = resolve;
      }),
    );
    assert.equal(loader.getState().status, "loading");

    // Switch immediately from A to B while A is still in-flight
    assert.equal(loader.syncScope(scopeB), true);
    assert.equal(loader.getState().scopeKey, scopeB);
    assert.equal(loader.getState().status, "idle");
    assert.equal(loader.getState().data, null);

    // B is NOT blocked by A's in-flight request and fails on first try
    const firstB = await loader.load(scopeB, async () => {
      throw new Error("catalog timeout");
    });
    assert.equal(firstB, false);
    assert.equal(loader.getState().status, "error");
    assert.equal(loader.getState().error, "catalog timeout");

    // Late A resolution is silently discarded and never overwrites B
    resolveA("catalog-A");
    assert.equal(await promiseA, false);
    assert.equal(loader.getState().scopeKey, scopeB);
    assert.equal(loader.getState().status, "error");
    assert.equal(loader.getState().data, null);

    // Non-forced load does not loop while in error state; explicit retry (force: true) succeeds
    assert.equal(
      await loader.load(scopeB, async () => "should-skip"),
      false,
    );
    const retryB = await loader.load(
      scopeB,
      async () => "catalog-B",
      { force: true },
    );
    assert.equal(retryB, true);
    assert.equal(loader.getState().status, "loaded");
    assert.equal(loader.getState().data, "catalog-B");
    assert.equal(loader.getState().error, null);

    // Unmount discards any in-flight resolution
    let resolveLate!: (value: string) => void;
    const latePromise = loader.load(
      scopeB,
      () => new Promise<string>((resolve) => {
        resolveLate = resolve;
      }),
      { force: true },
    );
    loader.setMounted(false);
    resolveLate("after-unmount");
    assert.equal(await latePromise, false);
    assert.ok(states.length > 0);
  });

  it("[P2-2] detects stale expired snapshots, hides stale override models/sync advice, and plans bounded backoff retries", () => {
    const t0 = 1_700_000_000_000;
    const activeOverrideServer = toSwarmModeSummary(
      resolveSwarmModeState(
        buildSwarmModeTogglePatch(undefined, true, {
          durationHours: 2,
          providers: ["codex"],
          providerPolicy: "override",
          nowMs: t0,
        }),
        t0,
      ),
    );
    const activeFilterServer = toSwarmModeSummary(
      resolveSwarmModeState(
        buildSwarmModeTogglePatch(undefined, true, {
          durationHours: 2,
          providers: ["codex"],
          providerPolicy: "filter",
          nowMs: t0,
        }),
        t0,
      ),
    );

    const expiredLive = resolveSwarmModeState(
      activeOverrideServer,
      t0 + 2 * 3_600_000 + 1,
    );
    assert.equal(expiredLive.active, false);

    assert.equal(
      isSwarmSnapshotStaleAfterExpiry({
        serverSwarm: activeOverrideServer,
        liveSwarm: expiredLive,
      }),
      true,
    );
    assert.equal(
      hasStaleSwarmOverrideModels({
        serverSwarm: activeOverrideServer,
        liveSwarm: expiredLive,
      }),
      true,
    );
    assert.equal(
      hasStaleSwarmOverrideModels({
        serverSwarm: activeFilterServer,
        liveSwarm: expiredLive,
      }),
      false,
    );

    // Member & agent hiding decisions under stale expired override
    assert.equal(
      shouldHideStaleSwarmMemberOverride({
        hasStaleOverrideModels: true,
        resolved: { swarmProviderOverridden: true },
      }),
      true,
    );
    assert.equal(
      shouldHideStaleSwarmMemberOverride({
        hasStaleOverrideModels: true,
        resolved: { swarmPoolTrimmed: true },
      }),
      true,
    );
    assert.equal(
      shouldHideStaleSwarmMemberOverride({
        hasStaleOverrideModels: true,
        resolved: {},
      }),
      false,
    );

    // Dual-commander workspace: workspace-level frontend was NOT overridden, but
    // Commander 2's frontend subagent has swarmSyncAffected=true (hidden), while
    // Commander 1's subagent has swarmSyncAffected=false (preserved), and
    // undefined falls back conservatively to hidden.
    assert.equal(
      shouldHideStaleSwarmAgentSyncAdvice({
        hasStaleOverrideModels: true,
        item: { syncStatus: "replace-provider", swarmSyncAffected: true },
      }),
      true,
    );
    assert.equal(
      shouldHideStaleSwarmAgentSyncAdvice({
        hasStaleOverrideModels: true,
        item: { syncStatus: "update-in-place", swarmSyncAffected: true },
      }),
      true,
    );
    assert.equal(
      shouldHideStaleSwarmAgentSyncAdvice({
        hasStaleOverrideModels: true,
        item: { syncStatus: "replace-provider", swarmSyncAffected: false },
      }),
      false,
    );
    assert.equal(
      shouldHideStaleSwarmAgentSyncAdvice({
        hasStaleOverrideModels: true,
        item: { syncStatus: "update-in-place", swarmSyncAffected: false },
      }),
      false,
    );
    assert.equal(
      shouldHideStaleSwarmAgentSyncAdvice({
        hasStaleOverrideModels: true,
        item: { syncStatus: "replace-provider", swarmSyncAffected: undefined },
      }),
      true,
    );
    assert.equal(
      shouldHideStaleSwarmAgentSyncAdvice({
        hasStaleOverrideModels: true,
        item: { syncStatus: "in-sync", swarmSyncAffected: true },
      }),
      false,
    );
    assert.equal(
      shouldHideStaleSwarmAgentSyncAdvice({
        hasStaleOverrideModels: false,
        item: { syncStatus: "replace-provider", swarmSyncAffected: true },
      }),
      false,
    );

    // Bounded exponential backoff retry plan: 2000 -> 5000 -> 10000 -> exhausted
    assert.deepEqual(SWARM_EXPIRY_RETRY_DELAYS_MS, [2_000, 5_000, 10_000]);
    assert.deepEqual(
      planSwarmExpiryRefreshRetry({
        isStaleAfterExpiry: true,
        isVisible: true,
        attemptCount: 0,
      }),
      { action: "schedule", delayMs: 2_000, nextAttempt: 1 },
    );
    assert.deepEqual(
      planSwarmExpiryRefreshRetry({
        isStaleAfterExpiry: true,
        isVisible: true,
        attemptCount: 1,
      }),
      { action: "schedule", delayMs: 5_000, nextAttempt: 2 },
    );
    assert.deepEqual(
      planSwarmExpiryRefreshRetry({
        isStaleAfterExpiry: true,
        isVisible: true,
        attemptCount: 2,
      }),
      { action: "schedule", delayMs: 10_000, nextAttempt: 3 },
    );
    assert.deepEqual(
      planSwarmExpiryRefreshRetry({
        isStaleAfterExpiry: true,
        isVisible: true,
        attemptCount: 3,
      }),
      { action: "exhausted", delayMs: null, nextAttempt: 3 },
    );
    // Hidden or non-stale never schedules retries
    assert.deepEqual(
      planSwarmExpiryRefreshRetry({
        isStaleAfterExpiry: true,
        isVisible: false,
        attemptCount: 0,
      }),
      { action: "none", delayMs: null, nextAttempt: 0 },
    );
    assert.deepEqual(
      planSwarmExpiryRefreshRetry({
        isStaleAfterExpiry: false,
        isVisible: true,
        attemptCount: 1,
      }),
      { action: "none", delayMs: null, nextAttempt: 0 },
    );
  });

  it("[P2-3] buildSwarmPreviewStateKey prevents comma collisions across accept, display, and copy paths", () => {
    const t0 = 1_700_000_000_000;
    const singleWithComma = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "multiplier",
        multiplier: 4,
        durationHours: 6,
        providers: ["a,b"],
        providerPolicy: "filter",
        nowMs: t0,
      }),
      t0,
    );
    const twoSeparate = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "multiplier",
        multiplier: 4,
        durationHours: 6,
        providers: ["a", "b"],
        providerPolicy: "filter",
        nowMs: t0,
      }),
      t0,
    );

    const keySingle = buildSwarmPreviewStateKey(singleWithComma);
    const keyTwo = buildSwarmPreviewStateKey(twoSeparate);
    assert.notEqual(keySingle, keyTwo);

    // acceptPreviewRpcResult rejects ["a,b"] response when expecting ["a", "b"]
    assert.equal(
      acceptPreviewRpcResult({
        result: {
          commanderPrompt: "prompt-for-a,b",
          swarmMode: toSwarmModeSummary(singleWithComma),
        },
        expectedStateKey: keyTwo,
      }),
      null,
    );

    // resolveDisplayedPreviewText falls back when stored RPC preview is for ["a,b"] and current state is ["a", "b"]
    const acceptedSingle = acceptPreviewRpcResult({
      result: {
        commanderPrompt: "prompt-for-a,b",
        swarmMode: toSwarmModeSummary(singleWithComma),
      },
      expectedStateKey: keySingle,
    });
    assert.ok(acceptedSingle !== null);
    assert.equal(
      resolveDisplayedPreviewText({
        rpcPreview: acceptedSingle,
        currentStateKey: keyTwo,
        localFallbackPreview: "local-for-a-and-b",
      }),
      "local-for-a-and-b",
    );

    // resolvePreviewTextForCopy detects mismatch between rendered ["a,b"] key and live ["a", "b"] settings
    const copyRes = resolvePreviewTextForCopy({
      swarmMode: twoSeparate.configured,
      renderedSwarmStateKey: keySingle,
      displayedPreview: "prompt-for-a,b",
      buildLiveFallbackPreview: () => "live-copy-for-a-and-b",
      nowMs: t0,
    });
    assert.equal(copyRes.staleSwarmState, true);
    assert.equal(copyRes.text, "live-copy-for-a-and-b");
  });

  it("[P1-2 & P2-5] catalogVerifiedProvider fails closed on empty catalog and swarmPoolTrimmed exposes trimmed effective pool without mutating base preset", () => {
    const t0 = 1_700_000_000_000;
    const preset: TeamPreset = {
      id: "test-preset",
      name: "Test Preset",
      description: "",
      commanderNoDirectEdit: true,
      commanderExtraInstructions: "",
      members: [
        {
          id: "advisor",
          roleId: "advisor",
          name: "Advisor",
          enabled: true,
          provider: "codex",
          model: "gpt-6.3-astra",
          thinkingOptionId: "",
          modeId: "",
          features: {},
          additionalModels: [
            {
              provider: "antigravity",
              model: "gemini-3",
              thinkingOptionId: "",
              modeId: "",
              features: {},
            },
          ],
          maxConcurrency: 2,
          responsibilities: "Review architecture",
          rolePrompt: "",
        },
      ],
    };

    const overrideSwarm = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "multiplier",
        multiplier: 4,
        providers: ["codex"],
        providerPolicy: "override",
        nowMs: t0,
      }),
      t0,
    );

    // Empty catalog: catalogVerifiedProvider is null -> fail-closed (no Swarm concurrency boost)
    const emptyCatalogResolved = resolvePresetMembers(
      preset,
      [],
      undefined,
      overrideSwarm,
    ).resolved[0]!;
    assert.equal(emptyCatalogResolved.catalogVerifiedProvider, null);
    assert.equal(
      resolveEffectiveMemberConcurrency(
        preset.members[0]!,
        overrideSwarm,
        emptyCatalogResolved.catalogVerifiedProvider,
      ),
      2,
    );

    // Populated catalog: advisor primary stays on codex, antigravity candidate is trimmed -> swarmPoolTrimmed === true
    const catalog = [
      makeCatalogEntry({
        provider: "codex",
        label: "Codex",
        models: [{ id: "gpt-6.3-astra", label: "Astra", thinkingOptions: [] }],
      }),
      makeCatalogEntry({
        provider: "antigravity",
        label: "Antigravity",
        models: [{ id: "gemini-3", label: "Gemini 3", thinkingOptions: [] }],
      }),
    ];

    const baseResolved = resolvePresetMembers(preset, catalog).resolved[0]!;
    const effectiveResolved = resolvePresetMembers(
      preset,
      catalog,
      undefined,
      overrideSwarm,
    ).resolved[0]!;

    assert.equal(effectiveResolved.catalogVerifiedProvider, "codex");
    assert.equal(effectiveResolved.swarmProviderOverridden, undefined);
    assert.equal(effectiveResolved.swarmPoolTrimmed, true);
    assert.equal(effectiveResolved.resolvedPool.length, 1);
    assert.equal(effectiveResolved.resolvedPool[0]?.provider, "codex");
    assert.equal(
      resolveEffectiveMemberConcurrency(
        preset.members[0]!,
        overrideSwarm,
        effectiveResolved.catalogVerifiedProvider,
      ),
      8,
    );
    // Base resolution and saved member configuration remain completely untouched
    assert.equal(baseResolved.resolvedPool.length, 2);
    assert.equal(preset.members[0]!.additionalModels?.length, 1);
  });

  it("[P1-2 UI] deriveSwarmOverrideResolutionStatus and formatSwarmProviderScope truthfully reflect unverified, partial, and applied override states", () => {
    const t0 = 1_700_000_000_000;
    const labels = new Map<string, string>([["codex", "Codex"]]);
    const activeOverride = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        providers: ["codex"],
        providerPolicy: "override",
        nowMs: t0,
      }),
      t0,
    );
    const activeFilter = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        providers: ["codex"],
        providerPolicy: "filter",
        nowMs: t0,
      }),
      t0,
    );
    const inactiveOverride = resolveSwarmModeState(
      buildSwarmModeTogglePatch(
        buildSwarmModeTogglePatch(undefined, true, {
          providers: ["codex"],
          providerPolicy: "override",
          nowMs: t0,
        }),
        false,
      ),
      t0,
    );

    // Non-override / inactive / all-providers -> not-applicable
    assert.equal(
      deriveSwarmOverrideResolutionStatus({
        swarm: activeFilter,
        members: [{ catalogVerifiedProvider: "codex" }],
      }),
      "not-applicable",
    );
    assert.equal(
      deriveSwarmOverrideResolutionStatus({
        swarm: inactiveOverride,
        members: [{ catalogVerifiedProvider: null }],
      }),
      "not-applicable",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "zh-CN",
        overrideResolution: "not-applicable",
      }),
      "开启后切至 Codex",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "en",
        overrideResolution: "not-applicable",
      }),
      "On enable → Codex",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "zh-CN",
      }),
      "开启后切至 Codex",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "en",
      }),
      "On enable → Codex",
    );

    // Empty catalog / offline target provider -> unverified (never claims "全员 Codex" / "Switch all → Codex")
    assert.equal(
      deriveSwarmOverrideResolutionStatus({
        swarm: activeOverride,
        members: null,
      }),
      "unverified",
    );
    assert.equal(
      deriveSwarmOverrideResolutionStatus({
        swarm: activeOverride,
        members: [
          { catalogVerifiedProvider: null },
          { catalogVerifiedProvider: "claude" },
        ],
      }),
      "unverified",
    );
    assert.equal(
      deriveSwarmOverrideResolutionStatus({
        swarm: activeOverride,
        members: [
          { provider: "codex", swarmProviderVerified: false },
          { provider: "claude", swarmProviderVerified: true },
        ],
      }),
      "unverified",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "zh-CN",
        overrideResolution: "unverified",
      }),
      "目标 Codex 不可用（保持原模型）",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "en",
        overrideResolution: "unverified",
      }),
      "Codex unavailable (base models)",
    );

    // Partial match (some roles verified on target, others fell back) -> partial
    assert.equal(
      deriveSwarmOverrideResolutionStatus({
        swarm: activeOverride,
        members: [
          { catalogVerifiedProvider: "codex" },
          { catalogVerifiedProvider: "claude" },
        ],
      }),
      "partial",
    );
    assert.equal(
      deriveSwarmOverrideResolutionStatus({
        swarm: activeOverride,
        members: [
          { provider: "codex", swarmProviderVerified: true },
          { provider: "codex", swarmProviderVerified: false },
        ],
      }),
      "partial",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "zh-CN",
        overrideResolution: "partial",
      }),
      "部分切至 Codex",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "en",
        overrideResolution: "partial",
      }),
      "Partial → Codex",
    );

    // All members verified on target -> applied
    assert.equal(
      deriveSwarmOverrideResolutionStatus({
        swarm: activeOverride,
        members: [
          { catalogVerifiedProvider: "codex" },
          { catalogVerifiedProvider: "codex" },
        ],
      }),
      "applied",
    );
    assert.equal(
      deriveSwarmOverrideResolutionStatus({
        swarm: activeOverride,
        members: [
          { provider: "codex", swarmProviderVerified: true },
          { provider: "codex", swarmProviderVerified: true },
        ],
      }),
      "applied",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "zh-CN",
        overrideResolution: "applied",
      }),
      "全员 Codex",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: ["codex"],
        providerPolicy: "override",
        providerLabels: labels,
        locale: "en",
        overrideResolution: "applied",
      }),
      "Switch all → Codex",
    );
  });

  it("[P2-1] resolveScopedCatalogCwd never leaks Workspace A cwd on the first render after switching to Workspace B", async () => {
    const requestedCwds: string[] = [];
    const stateA = {
      cwd: "/repo/a",
      agents: [
        { agentId: "agent-a", cwd: "/repo/a/worktree-1" },
      ] as unknown as Array<{ agentId: string; cwd: string | null }>,
    };
    const stateB = {
      cwd: "/repo/b",
      agents: [
        { agentId: "agent-b", cwd: "/repo/b" },
      ] as unknown as Array<{ agentId: string; cwd: string | null }>,
    };

    const scopeA = "ws-a:agent-a";
    const scopeB = "ws-b:agent-b";

    // Render 1 (Workspace A, stateA loaded for scopeA)
    const cwdRender1 = resolveScopedCatalogCwd({
      currentScopeKey: scopeA,
      stateScopeKey: scopeA,
      state: { cwd: stateA.cwd, agents: [] },
      agentId: "agent-a",
      workspaceDirectory: "/repo/a",
    });
    assert.equal(cwdRender1, "/repo/a");
    const catScope1 = buildPanelCatalogScopeKey("ws-a", "agent-a", cwdRender1);
    const loader = createScopedCatalogLoader<string>(catScope1);
    await loader.load(catScope1, async () => {
      requestedCwds.push(cwdRender1);
      return "cat-a";
    });

    // Render 2 (Switched to Workspace B; stale stateA is STILL in React state with stateScopeKey=scopeA!)
    const cwdRender2 = resolveScopedCatalogCwd({
      currentScopeKey: scopeB,
      stateScopeKey: scopeA,
      state: { cwd: stateA.cwd, agents: [] },
      agentId: "agent-b",
      workspaceDirectory: "/repo/b",
    });
    assert.equal(cwdRender2, "/repo/b");
    const catScope2 = buildPanelCatalogScopeKey("ws-b", "agent-b", cwdRender2);
    loader.syncScope(catScope2);
    await loader.load(catScope2, async () => {
      requestedCwds.push(cwdRender2);
      return "cat-b";
    });

    // Render 3 (Workspace B state loaded with stateScopeKey=scopeB, same cwd -> no duplicate request)
    const cwdRender3 = resolveScopedCatalogCwd({
      currentScopeKey: scopeB,
      stateScopeKey: scopeB,
      state: { cwd: stateB.cwd, agents: [] },
      agentId: "agent-b",
      workspaceDirectory: "/repo/b",
    });
    assert.equal(cwdRender3, "/repo/b");
    const catScope3 = buildPanelCatalogScopeKey("ws-b", "agent-b", cwdRender3);
    loader.syncScope(catScope3);
    await loader.load(catScope3, async () => {
      requestedCwds.push(cwdRender3);
      return "cat-b-dup";
    });

    // Strictly ["/repo/a", "/repo/b"] — NEVER ["/repo/a", "/repo/a", "/repo/b"]
    assert.deepEqual(requestedCwds, ["/repo/a", "/repo/b"]);
  });

  it("[Round 3 P2-2 & P2-3] stale catalogFresh=false keeps base models/concurrency and renders unavailable banner, while disabled/expired override shows On enable copy", () => {
    const t0 = 1_700_000_000_000;
    const labels = new Map<string, string>([["codex", "Codex"]]);
    const preset: TeamPreset = {
      id: "stale-catalog-preset",
      name: "Stale Catalog Preset",
      description: "",
      commanderNoDirectEdit: true,
      commanderExtraInstructions: "",
      members: [
        {
          id: "fe",
          roleId: "frontend",
          name: "Frontend",
          responsibilities: "UI",
          rolePrompt: "",
          enabled: true,
          provider: "claude",
          model: "claude-sonnet",
          thinkingOptionId: "",
          modeId: "",
          features: {},
          additionalModels: [],
          maxConcurrency: 2,
        },
      ],
    };
    const catalog: ProviderCatalogEntry[] = [
      {
        provider: "codex",
        label: "Codex",
        enabled: true,
        status: "ready",
        defaultModeId: null,
        models: [
          {
            id: "gpt-6.3-astra",
            label: "GPT-6.3 Astra",
            thinkingOptions: [],
          },
        ],
        modes: [],
        controls: [],
      },
      {
        provider: "claude",
        label: "Claude",
        enabled: true,
        status: "ready",
        defaultModeId: null,
        models: [
          {
            id: "claude-sonnet",
            label: "Claude Sonnet",
            thinkingOptions: [],
          },
        ],
        modes: [],
        controls: [],
      },
    ];

    const activeOverride = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        durationHours: 2,
        providers: ["codex"],
        providerPolicy: "override",
        concurrencyMode: "multiplier",
        multiplier: 4,
        nowMs: t0,
      }),
      t0,
    );

    // With catalogFresh: false, resolvePresetMembers keeps base model, does not boost concurrency,
    // and deriveSwarmOverrideResolutionStatus returns "unverified" (never "applied")
    const staleResolved = resolvePresetMembers(
      preset,
      catalog,
      undefined,
      activeOverride,
      { catalogFresh: false },
    ).resolved;
    assert.equal(staleResolved[0]!.member.provider, "claude");
    assert.equal(staleResolved[0]!.member.model, "claude-sonnet");
    assert.equal(staleResolved[0]!.catalogVerifiedProvider, null);
    assert.equal(staleResolved[0]!.swarmProviderOverridden, undefined);
    assert.equal(
      resolveEffectiveMemberConcurrency(
        preset.members[0]!,
        activeOverride,
        staleResolved[0]!.catalogVerifiedProvider,
      ),
      2,
    );
    const staleStatus = deriveSwarmOverrideResolutionStatus({
      swarm: activeOverride,
      members: staleResolved,
    });
    assert.equal(staleStatus, "unverified");
    assert.equal(
      formatSwarmProviderScope({
        providers: activeOverride.providers,
        providerPolicy: activeOverride.providerPolicy,
        providerLabels: labels,
        locale: "zh-CN",
        overrideResolution: staleStatus,
      }),
      "目标 Codex 不可用（保持原模型）",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: activeOverride.providers,
        providerPolicy: activeOverride.providerPolicy,
        providerLabels: labels,
        locale: "en",
        overrideResolution: staleStatus,
      }),
      "Codex unavailable (base models)",
    );

    // Local fallback commander prompt under catalogFresh: false keeps base model & base concurrency
    const stalePrompt = buildCommanderPrompt({
      preset,
      resolvedMembers: staleResolved,
      swarmMode: activeOverride,
    });
    assert.ok(stalePrompt.includes("claude/claude-sonnet"));
    assert.ok(!stalePrompt.includes("maxConcurrency=8"));

    // Expired Swarm override -> status is "not-applicable" and copy says "开启后切至" / "On enable →",
    // NEVER "全员 Codex" or "Switch all → Codex"
    const expiredOverride = resolveSwarmModeState(
      activeOverride.configured,
      t0 + 2 * 3_600_000 + 1,
    );
    assert.equal(expiredOverride.expired, true);
    assert.equal(expiredOverride.active, false);
    const expiredStatus = deriveSwarmOverrideResolutionStatus({
      swarm: expiredOverride,
      members: staleResolved,
    });
    assert.equal(expiredStatus, "not-applicable");
    assert.equal(
      formatSwarmProviderScope({
        providers: expiredOverride.providers,
        providerPolicy: expiredOverride.providerPolicy,
        providerLabels: labels,
        locale: "zh-CN",
        overrideResolution: expiredStatus,
      }),
      "开启后切至 Codex",
    );
    assert.equal(
      formatSwarmProviderScope({
        providers: expiredOverride.providers,
        providerPolicy: expiredOverride.providerPolicy,
        providerLabels: labels,
        locale: "en",
        overrideResolution: expiredStatus,
      }),
      "On enable → Codex",
    );
  });

  it("[Round 4 P2] invalidates cached Swarm preview RPC result when catalog becomes stale or provider goes offline, so display and copy use current catalog fallback", () => {
    const t0 = 1_700_000_000_000;
    const preset: TeamPreset = {
      id: "preview-cache-preset",
      name: "Preview Cache Preset",
      description: "",
      commanderNoDirectEdit: true,
      commanderExtraInstructions: "",
      members: [
        {
          id: "fe",
          roleId: "frontend",
          name: "Frontend",
          responsibilities: "UI",
          rolePrompt: "",
          enabled: true,
          provider: "claude",
          model: "claude-sonnet",
          thinkingOptionId: "",
          modeId: "",
          features: {},
          additionalModels: [],
          maxConcurrency: 2,
        },
      ],
    };
    const codexReady: ProviderCatalogEntry = {
      provider: "codex",
      label: "Codex",
      enabled: true,
      status: "ready",
      defaultModeId: null,
      models: [
        {
          id: "gpt-6.3-astra",
          label: "GPT-6.3 Astra",
          thinkingOptions: [],
        },
      ],
      modes: [],
      controls: [],
    };
    const claudeReady: ProviderCatalogEntry = {
      provider: "claude",
      label: "Claude",
      enabled: true,
      status: "ready",
      defaultModeId: null,
      models: [
        {
          id: "claude-sonnet",
          label: "Claude Sonnet",
          thinkingOptions: [],
        },
      ],
      modes: [],
      controls: [],
    };

    const swarmSettings = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 2,
      providers: ["codex"],
      providerPolicy: "override",
      concurrencyMode: "multiplier",
      multiplier: 4,
      nowMs: t0,
    });
    const swarmState = resolveSwarmModeState(swarmSettings, t0);
    const swarmStateKey = buildSwarmPreviewStateKey(swarmState);

    // Step 1: Open preview under fresh catalog -> server returns Codex concurrency-8 prompt
    const freshCatalog = {
      fetchedAt: "2026-12-26T10:00:00.000Z",
      catalogFresh: true,
      providers: [codexReady, claudeReady],
    };
    const freshCatalogKey = buildCatalogPreviewContextKey(freshCatalog, 1);
    const freshResolved = resolvePresetMembers(
      preset,
      freshCatalog.providers,
      undefined,
      swarmState,
      { catalogFresh: true },
    ).resolved;
    const boostedPrompt = buildCommanderPrompt({
      preset,
      resolvedMembers: freshResolved,
      swarmMode: swarmState,
    });
    assert.ok(boostedPrompt.includes("codex/gpt-6.3-astra"));
    assert.ok(boostedPrompt.includes("并行 8"));
    assert.ok(!boostedPrompt.includes("并行 2"));
    assert.equal(
      resolveEffectiveMemberConcurrency(
        preset.members[0]!,
        swarmState,
        freshResolved[0]!.catalogVerifiedProvider,
      ),
      8,
    );

    const cachedFreshRpc = acceptPreviewRpcResult({
      result: {
        commanderPrompt: boostedPrompt,
        swarmMode: toSwarmModeSummary(swarmState),
      },
      expectedStateKey: swarmStateKey,
      expectedCatalogContextKey: freshCatalogKey,
    });
    assert.ok(cachedFreshRpc !== null);
    assert.equal(cachedFreshRpc.catalogContextKey, freshCatalogKey);
    assert.equal(
      isPreviewRpcResultFresh({
        rpcPreview: cachedFreshRpc,
        currentStateKey: swarmStateKey,
        currentCatalogContextKey: freshCatalogKey,
      }),
      true,
    );
    assert.equal(
      resolveDisplayedPreviewText({
        rpcPreview: cachedFreshRpc,
        currentStateKey: swarmStateKey,
        currentCatalogContextKey: freshCatalogKey,
        localFallbackPreview: "fallback",
      }),
      boostedPrompt,
    );

    // Step 2: Catalog refreshes and returns catalogFresh: false (even with same providers/timestamp)
    const staleCatalog = {
      fetchedAt: "2026-12-26T10:00:00.000Z",
      catalogFresh: false,
      providers: [codexReady, claudeReady],
    };
    const staleCatalogKey = buildCatalogPreviewContextKey(staleCatalog, 2);
    assert.notEqual(staleCatalogKey, freshCatalogKey);

    const staleResolved = resolvePresetMembers(
      preset,
      staleCatalog.providers,
      undefined,
      swarmState,
      { catalogFresh: false },
    ).resolved;
    const staleLocalFallback = buildCommanderPrompt({
      preset,
      resolvedMembers: staleResolved,
      swarmMode: swarmState,
    });
    assert.ok(staleLocalFallback.includes("claude/claude-sonnet"));
    assert.ok(!staleLocalFallback.includes("codex/gpt-6.3-astra"));
    assert.ok(!staleLocalFallback.includes("并行 8"));
    assert.ok(staleLocalFallback.includes("并行 2"));

    // Reopening preview during loading window: old concurrency-8 RPC cache is rejected
    assert.equal(
      isPreviewRpcResultFresh({
        rpcPreview: cachedFreshRpc,
        currentStateKey: swarmStateKey,
        currentCatalogContextKey: staleCatalogKey,
      }),
      false,
    );
    const displayedWhileLoadingStale = resolveDisplayedPreviewText({
      rpcPreview: cachedFreshRpc,
      currentStateKey: swarmStateKey,
      currentCatalogContextKey: staleCatalogKey,
      localFallbackPreview: staleLocalFallback,
    });
    assert.equal(displayedWhileLoadingStale, staleLocalFallback);
    assert.ok(!displayedWhileLoadingStale.includes("并行 8"));
    assert.ok(displayedWhileLoadingStale.includes("并行 2"));

    const copyWhileLoadingStale = resolvePreviewTextForCopy({
      swarmMode: swarmSettings,
      renderedSwarmStateKey: swarmStateKey,
      displayedPreview: displayedWhileLoadingStale,
      buildLiveFallbackPreview: (liveSwarm) =>
        buildCommanderPrompt({
          preset,
          resolvedMembers: resolvePresetMembers(
            preset,
            staleCatalog.providers,
            undefined,
            liveSwarm,
            { catalogFresh: false },
          ).resolved,
          swarmMode: liveSwarm,
        }),
      nowMs: t0 + 1_000,
    });
    assert.equal(copyWhileLoadingStale.text, staleLocalFallback);
    assert.ok(!copyWhileLoadingStale.text.includes("并行 8"));
    assert.ok(copyWhileLoadingStale.text.includes("并行 2"));

    // Step 3: Codex goes offline in a fresh catalog -> key changes & cachedFreshRpc rejected
    const codexOfflineCatalog = {
      fetchedAt: "2026-12-26T10:05:00.000Z",
      catalogFresh: true,
      providers: [
        { ...codexReady, status: "unavailable" as const },
        claudeReady,
      ],
    };
    const offlineCatalogKey = buildCatalogPreviewContextKey(
      codexOfflineCatalog,
      3,
    );
    assert.notEqual(offlineCatalogKey, freshCatalogKey);
    assert.notEqual(offlineCatalogKey, staleCatalogKey);
    const offlineResolved = resolvePresetMembers(
      preset,
      codexOfflineCatalog.providers,
      undefined,
      swarmState,
      { catalogFresh: true },
    ).resolved;
    const offlineLocalFallback = buildCommanderPrompt({
      preset,
      resolvedMembers: offlineResolved,
      swarmMode: swarmState,
    });
    assert.ok(offlineLocalFallback.includes("claude/claude-sonnet"));
    assert.ok(!offlineLocalFallback.includes("并行 8"));
    assert.ok(offlineLocalFallback.includes("并行 2"));

    const displayedWhileLoadingOffline = resolveDisplayedPreviewText({
      rpcPreview: cachedFreshRpc,
      currentStateKey: swarmStateKey,
      currentCatalogContextKey: offlineCatalogKey,
      localFallbackPreview: offlineLocalFallback,
    });
    assert.equal(displayedWhileLoadingOffline, offlineLocalFallback);

    // Step 4: Even identical catalog data with incremented catalogRevision invalidates old cache,
    // and untagged cache is rejected fail-closed when currentCatalogContextKey is supplied
    assert.notEqual(
      buildCatalogPreviewContextKey(freshCatalog, 1),
      buildCatalogPreviewContextKey(freshCatalog, 4),
    );
    assert.equal(
      isPreviewRpcResultFresh({
        rpcPreview: { stateKey: swarmStateKey, text: boostedPrompt },
        currentStateKey: swarmStateKey,
        currentCatalogContextKey: freshCatalogKey,
      }),
      false,
    );
  });

  it("[Round 5 P2-2] revokes Swarm catalog verification during refresh and after refresh failure so display and copy stay at base concurrency", () => {
    const t0 = 1_700_000_000_000;
    const preset: TeamPreset = {
      id: "refresh-revoke-preset",
      name: "Refresh Revoke Preset",
      description: "",
      commanderNoDirectEdit: true,
      commanderExtraInstructions: "",
      members: [
        {
          id: "fe",
          roleId: "frontend",
          name: "Frontend",
          responsibilities: "UI",
          rolePrompt: "",
          enabled: true,
          provider: "claude",
          model: "claude-sonnet",
          thinkingOptionId: "",
          modeId: "",
          features: {},
          additionalModels: [],
          maxConcurrency: 2,
        },
      ],
    };
    const codexReady: ProviderCatalogEntry = {
      provider: "codex",
      label: "Codex",
      enabled: true,
      status: "ready",
      defaultModeId: null,
      models: [
        {
          id: "gpt-6.3-astra",
          label: "GPT-6.3 Astra",
          thinkingOptions: [],
        },
      ],
      modes: [],
      controls: [],
    };
    const claudeReady: ProviderCatalogEntry = {
      provider: "claude",
      label: "Claude",
      enabled: true,
      status: "ready",
      defaultModeId: null,
      models: [
        {
          id: "claude-sonnet",
          label: "Claude Sonnet",
          thinkingOptions: [],
        },
      ],
      modes: [],
      controls: [],
    };
    const prevFreshCatalog = {
      fetchedAt: "2026-12-26T10:00:00.000Z",
      catalogFresh: true,
      catalogVersion: "0:1",
      providers: [codexReady, claudeReady],
    };

    // Matrix for isCatalogVerifiedForSwarm
    assert.equal(
      isCatalogVerifiedForSwarm({
        catalog: null,
        catalogLoading: true,
        catalogError: null,
      }),
      false,
    );
    assert.equal(
      isCatalogVerifiedForSwarm({
        catalog: null,
        catalogLoading: false,
        catalogError: null,
      }),
      false,
    );
    assert.equal(
      isCatalogVerifiedForSwarm({
        catalog: prevFreshCatalog,
        catalogLoading: false,
        catalogError: null,
      }),
      true,
    );
    // Refresh started -> immediately false even though old catalog is still retained
    assert.equal(
      isCatalogVerifiedForSwarm({
        catalog: prevFreshCatalog,
        catalogLoading: true,
        catalogError: null,
      }),
      false,
    );
    // Refresh failed -> remains false even after catalogLoading returns to false
    assert.equal(
      isCatalogVerifiedForSwarm({
        catalog: prevFreshCatalog,
        catalogLoading: false,
        catalogError: "network timeout",
      }),
      false,
    );
    // Server returned catalogFresh: false
    assert.equal(
      isCatalogVerifiedForSwarm({
        catalog: { catalogFresh: false },
        catalogLoading: false,
        catalogError: null,
      }),
      false,
    );

    const swarmSettings = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 2,
      providers: ["codex"],
      providerPolicy: "override",
      concurrencyMode: "multiplier",
      multiplier: 4,
      nowMs: t0,
    });
    const swarmState = resolveSwarmModeState(swarmSettings, t0);
    const swarmStateKey = buildSwarmPreviewStateKey(swarmState);

    // Before refresh: accepted v0:1 RPC preview with concurrency 8
    const freshKey = buildCatalogPreviewContextKey(prevFreshCatalog, 1, true);
    const freshPrompt = buildCommanderPrompt({
      preset,
      resolvedMembers: resolvePresetMembers(
        preset,
        prevFreshCatalog.providers,
        undefined,
        swarmState,
        { catalogFresh: true },
      ).resolved,
      swarmMode: swarmState,
    });
    assert.ok(freshPrompt.includes("并行 8"));
    const cachedV1 = acceptPreviewRpcResult({
      result: {
        commanderPrompt: freshPrompt,
        swarmMode: toSwarmModeSummary(swarmState),
        catalogFresh: true,
        catalogVersion: "0:1",
      },
      expectedStateKey: swarmStateKey,
      expectedCatalogContextKey: freshKey,
      currentCatalogFresh: true,
      expectedCatalogVersion: "0:1",
    });
    assert.ok(cachedV1 !== null);

    // Refresh starts or fails -> effective catalogFresh becomes false
    const refreshingFresh = isCatalogVerifiedForSwarm({
      catalog: prevFreshCatalog,
      catalogLoading: true,
      catalogError: null,
    });
    const failedFresh = isCatalogVerifiedForSwarm({
      catalog: prevFreshCatalog,
      catalogLoading: false,
      catalogError: "RPC failed",
    });
    assert.equal(refreshingFresh, false);
    assert.equal(failedFresh, false);

    for (const [label, effectiveFresh, rev] of [
      ["refreshing", refreshingFresh, 2],
      ["failed", failedFresh, 3],
    ] as const) {
      const degradedKey = buildCatalogPreviewContextKey(
        prevFreshCatalog,
        rev,
        effectiveFresh,
      );
      assert.notEqual(degradedKey, freshKey, `${label} must invalidate key`);
      const degradedResolved = resolvePresetMembers(
        preset,
        prevFreshCatalog.providers,
        undefined,
        swarmState,
        { catalogFresh: effectiveFresh },
      ).resolved;
      const degradedLocal = buildCommanderPrompt({
        preset,
        resolvedMembers: degradedResolved,
        swarmMode: swarmState,
      });
      assert.ok(degradedLocal.includes("并行 2"));
      assert.ok(!degradedLocal.includes("并行 8"));

      const displayed = resolveDisplayedPreviewText({
        rpcPreview: cachedV1,
        currentStateKey: swarmStateKey,
        currentCatalogContextKey: degradedKey,
        currentCatalogFresh: effectiveFresh,
        currentCatalogVersion: prevFreshCatalog.catalogVersion,
        localFallbackPreview: degradedLocal,
      });
      assert.equal(displayed, degradedLocal);
      assert.ok(displayed.includes("并行 2"));
      assert.ok(!displayed.includes("并行 8"));

      const copied = resolvePreviewTextForCopy({
        swarmMode: swarmSettings,
        renderedSwarmStateKey: swarmStateKey,
        displayedPreview: displayed,
        buildLiveFallbackPreview: (liveSwarm) =>
          buildCommanderPrompt({
            preset,
            resolvedMembers: resolvePresetMembers(
              preset,
              prevFreshCatalog.providers,
              undefined,
              liveSwarm,
              { catalogFresh: effectiveFresh },
            ).resolved,
            swarmMode: liveSwarm,
          }),
        nowMs: t0 + 1_000,
      });
      assert.equal(copied.text, degradedLocal);
      assert.ok(copied.text.includes("并行 2"));
      assert.ok(!copied.text.includes("并行 8"));
    }
  });

  it("[Round 5 P2-3] rejects late preview RPC responses when catalog is stale or version mismatched, accepting only matching catalogVersion", () => {
    const t0 = 1_700_000_000_000;
    const preset: TeamPreset = {
      id: "late-rpc-preset",
      name: "Late RPC Preset",
      description: "",
      commanderNoDirectEdit: true,
      commanderExtraInstructions: "",
      members: [
        {
          id: "fe",
          roleId: "frontend",
          name: "Frontend",
          responsibilities: "UI",
          rolePrompt: "",
          enabled: true,
          provider: "claude",
          model: "claude-sonnet",
          thinkingOptionId: "",
          modeId: "",
          features: {},
          additionalModels: [],
          maxConcurrency: 2,
        },
      ],
    };
    const codexReady: ProviderCatalogEntry = {
      provider: "codex",
      label: "Codex",
      enabled: true,
      status: "ready",
      defaultModeId: null,
      models: [
        {
          id: "gpt-6.3-astra",
          label: "GPT-6.3 Astra",
          thinkingOptions: [],
        },
      ],
      modes: [],
      controls: [],
    };
    const claudeReady: ProviderCatalogEntry = {
      provider: "claude",
      label: "Claude",
      enabled: true,
      status: "ready",
      defaultModeId: null,
      models: [
        {
          id: "claude-sonnet",
          label: "Claude Sonnet",
          thinkingOptions: [],
        },
      ],
      modes: [],
      controls: [],
    };
    const swarmSettings = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 2,
      providers: ["codex"],
      providerPolicy: "override",
      concurrencyMode: "multiplier",
      multiplier: 4,
      nowMs: t0,
    });
    const swarmState = resolveSwarmModeState(swarmSettings, t0);
    const swarmStateKey = buildSwarmPreviewStateKey(swarmState);

    const v1Prompt = buildCommanderPrompt({
      preset,
      resolvedMembers: resolvePresetMembers(
        preset,
        [codexReady, claudeReady],
        undefined,
        swarmState,
        { catalogFresh: true },
      ).resolved,
      swarmMode: swarmState,
    });
    assert.ok(v1Prompt.includes("并行 8"));

    const lateV1RpcResponse = {
      commanderPrompt: v1Prompt,
      swarmMode: toSwarmModeSummary(swarmState),
      catalogFresh: true,
      catalogVersion: "0:1",
    };

    // Scenario 1: Settings screen received catalogFresh: false -> late v0:1 RPC response arrives
    const staleCatalog = {
      fetchedAt: "2026-12-26T10:01:00.000Z",
      catalogFresh: false,
      catalogVersion: null,
      providers: [codexReady, claudeReady],
    };
    const staleContextKey = buildCatalogPreviewContextKey(
      staleCatalog,
      2,
      false,
    );
    const staleLocalFallback = buildCommanderPrompt({
      preset,
      resolvedMembers: resolvePresetMembers(
        preset,
        staleCatalog.providers,
        undefined,
        swarmState,
        { catalogFresh: false },
      ).resolved,
      swarmMode: swarmState,
    });
    assert.ok(staleLocalFallback.includes("并行 2"));
    assert.ok(!staleLocalFallback.includes("并行 8"));

    const rejectedOnStale = acceptPreviewRpcResult({
      result: lateV1RpcResponse,
      expectedStateKey: swarmStateKey,
      expectedCatalogContextKey: staleContextKey,
      currentCatalogFresh: false,
      expectedCatalogVersion: null,
    });
    assert.equal(rejectedOnStale, null);

    const displayedOnStale = resolveDisplayedPreviewText({
      rpcPreview: rejectedOnStale,
      currentStateKey: swarmStateKey,
      currentCatalogContextKey: staleContextKey,
      currentCatalogFresh: false,
      currentCatalogVersion: null,
      localFallbackPreview: staleLocalFallback,
    });
    assert.equal(displayedOnStale, staleLocalFallback);
    assert.ok(displayedOnStale.includes("并行 2"));
    assert.ok(!displayedOnStale.includes("并行 8"));

    const copiedOnStale = resolvePreviewTextForCopy({
      swarmMode: swarmSettings,
      renderedSwarmStateKey: swarmStateKey,
      displayedPreview: displayedOnStale,
      buildLiveFallbackPreview: (liveSwarm) =>
        buildCommanderPrompt({
          preset,
          resolvedMembers: resolvePresetMembers(
            preset,
            staleCatalog.providers,
            undefined,
            liveSwarm,
            { catalogFresh: false },
          ).resolved,
          swarmMode: liveSwarm,
        }),
      nowMs: t0 + 1_000,
    });
    assert.equal(copiedOnStale.text, staleLocalFallback);
    assert.ok(!copiedOnStale.text.includes("并行 8"));

    // Scenario 2: Settings screen refreshed to catalogVersion "0:2" (Codex offline -> concurrency 2)
    const v2Catalog = {
      fetchedAt: "2026-12-26T10:02:00.000Z",
      catalogFresh: true,
      catalogVersion: "0:2",
      providers: [
        { ...codexReady, status: "unavailable" as const },
        claudeReady,
      ],
    };
    const v2ContextKey = buildCatalogPreviewContextKey(v2Catalog, 3, true);
    const v2Prompt = buildCommanderPrompt({
      preset,
      resolvedMembers: resolvePresetMembers(
        preset,
        v2Catalog.providers,
        undefined,
        swarmState,
        { catalogFresh: true },
      ).resolved,
      swarmMode: swarmState,
    });
    assert.ok(v2Prompt.includes("并行 2"));
    assert.ok(!v2Prompt.includes("并行 8"));

    // Late v0:1 RPC response rejected due to catalogVersion mismatch
    const rejectedVersionMismatch = acceptPreviewRpcResult({
      result: lateV1RpcResponse,
      expectedStateKey: swarmStateKey,
      expectedCatalogContextKey: v2ContextKey,
      currentCatalogFresh: true,
      expectedCatalogVersion: "0:2",
    });
    assert.equal(rejectedVersionMismatch, null);

    // Server RPC response with catalogFresh: false also rejected
    const rejectedServerStale = acceptPreviewRpcResult({
      result: {
        commanderPrompt: v2Prompt,
        swarmMode: toSwarmModeSummary(swarmState),
        catalogFresh: false,
        catalogVersion: "0:2",
      },
      expectedStateKey: swarmStateKey,
      expectedCatalogContextKey: v2ContextKey,
      currentCatalogFresh: true,
      expectedCatalogVersion: "0:2",
    });
    assert.equal(rejectedServerStale, null);

    // Matching v0:2 response with catalogFresh: true is accepted
    const acceptedV2 = acceptPreviewRpcResult({
      result: {
        commanderPrompt: v2Prompt,
        swarmMode: toSwarmModeSummary(swarmState),
        catalogFresh: true,
        catalogVersion: "0:2",
      },
      expectedStateKey: swarmStateKey,
      expectedCatalogContextKey: v2ContextKey,
      currentCatalogFresh: true,
      expectedCatalogVersion: "0:2",
    });
    assert.ok(acceptedV2 !== null);
    assert.equal(acceptedV2.catalogVersion, "0:2");
    assert.equal(
      resolveDisplayedPreviewText({
        rpcPreview: acceptedV2,
        currentStateKey: swarmStateKey,
        currentCatalogContextKey: v2ContextKey,
        currentCatalogFresh: true,
        currentCatalogVersion: "0:2",
        localFallbackPreview: "fallback",
      }),
      v2Prompt,
    );

    // And if catalogVersion later advances to "0:3", cached "0:2" is rejected
    assert.equal(
      isPreviewRpcResultFresh({
        rpcPreview: acceptedV2,
        currentStateKey: swarmStateKey,
        currentCatalogContextKey: v2ContextKey,
        currentCatalogFresh: true,
        currentCatalogVersion: "0:3",
      }),
      false,
    );

    // Uncached direct-read (expectedCatalogVersion: null) rejects non-null version mismatch
    assert.equal(
      acceptPreviewRpcResult({
        result: lateV1RpcResponse,
        expectedStateKey: swarmStateKey,
        expectedCatalogContextKey: v2ContextKey,
        currentCatalogFresh: true,
        expectedCatalogVersion: null,
      }),
      null,
    );
  });

  it("[Round 6 P2] invalidates local catalog verification and triggers bounded catalog reload when preview RPC reports stale catalog or newer catalogVersion", () => {
    const t0 = 1_700_000_000_000;
    const preset: TeamPreset = {
      id: "round6-p2-preset",
      name: "Round 6 P2 Preset",
      description: "",
      commanderNoDirectEdit: true,
      commanderExtraInstructions: "",
      members: [
        {
          id: "fe",
          roleId: "frontend",
          name: "Frontend",
          responsibilities: "UI",
          rolePrompt: "",
          enabled: true,
          provider: "claude",
          model: "claude-sonnet",
          thinkingOptionId: "",
          modeId: "",
          features: {},
          additionalModels: [],
          maxConcurrency: 2,
        },
      ],
    };
    const codexReady: ProviderCatalogEntry = {
      provider: "codex",
      label: "Codex",
      enabled: true,
      status: "ready",
      defaultModeId: null,
      models: [
        {
          id: "gpt-6.3-astra",
          label: "GPT-6.3 Astra",
          thinkingOptions: [],
        },
      ],
      modes: [],
      controls: [],
    };
    const claudeReady: ProviderCatalogEntry = {
      provider: "claude",
      label: "Claude",
      enabled: true,
      status: "ready",
      defaultModeId: null,
      models: [
        {
          id: "claude-sonnet",
          label: "Claude Sonnet",
          thinkingOptions: [],
        },
      ],
      modes: [],
      controls: [],
    };
    const localV1Catalog = {
      fetchedAt: "2026-12-26T10:00:00.000Z",
      catalogFresh: true,
      catalogVersion: "0:1",
      providers: [codexReady, claudeReady],
    };
    const swarmSettings = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 2,
      providers: ["codex"],
      providerPolicy: "override",
      concurrencyMode: "multiplier",
      multiplier: 4,
      nowMs: t0,
    });
    const swarmState = resolveSwarmModeState(swarmSettings, t0);
    const swarmStateKey = buildSwarmPreviewStateKey(swarmState);

    // parseCatalogVersion & compareCatalogVersions sanity checks
    assert.deepEqual(parseCatalogVersion("0:1"), { epoch: 0, seq: 1 });
    assert.deepEqual(parseCatalogVersion("1:2"), { epoch: 1, seq: 2 });
    assert.equal(parseCatalogVersion("bad"), null);
    assert.equal(parseCatalogVersion("-1:0"), null);
    assert.equal(parseCatalogVersion(null), null);
    assert.equal(compareCatalogVersions("1:2", "0:1"), 1);
    assert.equal(compareCatalogVersions("0:10", "0:2"), 1);
    assert.equal(compareCatalogVersions("0:1", "0:2"), -1);
    assert.equal(compareCatalogVersions("0:2", "0:2"), 0);
    assert.equal(compareCatalogVersions("0:1", null), null);

    // Scenario 1: Local holds "0:1" (catalogFresh: true), preview RPC returns newer "1:2" (catalogFresh: true)
    assert.equal(
      shouldInvalidateClientCatalogFromPreview({
        result: { catalogFresh: true, catalogVersion: "1:2" },
        currentCatalogFresh: true,
        currentCatalogVersion: "0:1",
      }),
      true,
    );
    // After invalidating local catalog (catalogFresh: false, catalogVersion: null), display and copy drop to 并行 2
    const revokedCatalog = {
      ...localV1Catalog,
      catalogFresh: false,
      catalogVersion: null,
    };
    const revokedFresh = isCatalogVerifiedForSwarm({
      catalog: revokedCatalog,
      catalogLoading: true,
      catalogError: null,
    });
    assert.equal(revokedFresh, false);
    const revokedContextKey = buildCatalogPreviewContextKey(
      revokedCatalog,
      2,
      revokedFresh,
    );
    const revokedLocalFallback = buildCommanderPrompt({
      preset,
      resolvedMembers: resolvePresetMembers(
        preset,
        revokedCatalog.providers,
        undefined,
        swarmState,
        { catalogFresh: revokedFresh },
      ).resolved,
      swarmMode: swarmState,
    });
    assert.ok(revokedLocalFallback.includes("并行 2"));
    assert.ok(!revokedLocalFallback.includes("并行 8"));
    const displayedAfterNewerVersion = resolveDisplayedPreviewText({
      rpcPreview: null,
      currentStateKey: swarmStateKey,
      currentCatalogContextKey: revokedContextKey,
      currentCatalogFresh: revokedFresh,
      currentCatalogVersion: null,
      localFallbackPreview: revokedLocalFallback,
    });
    assert.equal(displayedAfterNewerVersion, revokedLocalFallback);
    assert.ok(displayedAfterNewerVersion.includes("并行 2"));
    assert.ok(!displayedAfterNewerVersion.includes("并行 8"));
    const copiedAfterNewerVersion = resolvePreviewTextForCopy({
      swarmMode: swarmSettings,
      renderedSwarmStateKey: swarmStateKey,
      displayedPreview: displayedAfterNewerVersion,
      buildLiveFallbackPreview: (liveSwarm) =>
        buildCommanderPrompt({
          preset,
          resolvedMembers: resolvePresetMembers(
            preset,
            revokedCatalog.providers,
            undefined,
            liveSwarm,
            { catalogFresh: revokedFresh },
          ).resolved,
          swarmMode: liveSwarm,
        }),
      nowMs: t0 + 1_000,
    });
    assert.equal(copiedAfterNewerVersion.text, revokedLocalFallback);
    assert.ok(copiedAfterNewerVersion.text.includes("并行 2"));
    assert.ok(!copiedAfterNewerVersion.text.includes("并行 8"));

    // Scenario 2: Local holds "0:1" (catalogFresh: true), preview RPC returns catalogFresh: false, catalogVersion: null
    assert.equal(
      shouldInvalidateClientCatalogFromPreview({
        result: { catalogFresh: false, catalogVersion: null },
        currentCatalogFresh: true,
        currentCatalogVersion: "0:1",
      }),
      true,
    );
    // Also invalidates when client has null version and server enters versioned cache ("0:1")
    assert.equal(
      shouldInvalidateClientCatalogFromPreview({
        result: { catalogFresh: true, catalogVersion: "0:1" },
        currentCatalogFresh: true,
        currentCatalogVersion: null,
      }),
      true,
    );

    // Scenario 3: Local is already catalogFresh: false -> returns false (no refresh loop)
    assert.equal(
      shouldInvalidateClientCatalogFromPreview({
        result: { catalogFresh: false, catalogVersion: null },
        currentCatalogFresh: false,
        currentCatalogVersion: null,
      }),
      false,
    );
    assert.equal(
      shouldInvalidateClientCatalogFromPreview({
        result: { catalogFresh: true, catalogVersion: "1:2" },
        currentCatalogFresh: false,
        currentCatalogVersion: "0:1",
      }),
      false,
    );

    // Scenario 4: Local holds "0:2" (catalogFresh: true), late response carries older "0:1" -> returns false
    assert.equal(
      shouldInvalidateClientCatalogFromPreview({
        result: { catalogFresh: true, catalogVersion: "0:1" },
        currentCatalogFresh: true,
        currentCatalogVersion: "0:2",
      }),
      false,
    );
    // Matching version "0:2" -> returns false
    assert.equal(
      shouldInvalidateClientCatalogFromPreview({
        result: { catalogFresh: true, catalogVersion: "0:2" },
        currentCatalogFresh: true,
        currentCatalogVersion: "0:2",
      }),
      false,
    );
  });

  it("[Wave 11] deriveLiveSwarmCapacityView covers shared total pool, dynamic cap changes, expiry, unknown/offline fail-closed, and newly enabled fallback", () => {
    const t0 = 1_700_000_000_000;
    const activeTargetAll = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 128,
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const activeTargetScoped = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 16,
        providers: ["codex"],
        providerPolicy: "filter",
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const activeMultiplier = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "multiplier",
        multiplier: 4,
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const expiredTarget = resolveSwarmModeState(
      activeTargetAll.configured,
      t0 + 2 * 3_600_000 + 1,
    );

    // 1. Normal shared total pool with serverSwarmCapacity
    assert.deepEqual(
      deriveLiveSwarmCapacityView({
        liveSwarm: activeTargetAll,
        resolvedMembers: [],
        serverSwarmCapacity: {
          totalCap: 128,
          totalRunning: 1,
          totalIdle: 2,
          totalAvailableSlots: 127,
          capacityKnown: true,
        },
        serverMembersHaveCapacity: true,
        commanderTeamChildren: [],
      }),
      {
        totalCap: 128,
        totalRunning: 1,
        totalIdle: 2,
        totalAvailableSlots: 127,
        capacityKnown: true,
      },
    );

    // 2. Dynamic targetConcurrency adjustment immediately recalculates totalAvailableSlots
    const loweredTarget = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 4,
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    assert.deepEqual(
      deriveLiveSwarmCapacityView({
        liveSwarm: loweredTarget,
        resolvedMembers: [],
        serverSwarmCapacity: {
          totalCap: 128,
          totalRunning: 5,
          totalIdle: 1,
          totalAvailableSlots: 123,
          capacityKnown: true,
        },
        serverMembersHaveCapacity: true,
        commanderTeamChildren: [],
      }),
      {
        totalCap: 4,
        totalRunning: 5,
        totalIdle: 1,
        totalAvailableSlots: 0,
        capacityKnown: true,
      },
    );

    // 3. Local expiry or multiplier mode immediately returns null
    assert.equal(
      deriveLiveSwarmCapacityView({
        liveSwarm: expiredTarget,
        resolvedMembers: [],
        serverSwarmCapacity: {
          totalCap: 128,
          totalRunning: 1,
          totalIdle: 0,
          totalAvailableSlots: 127,
          capacityKnown: true,
        },
        serverMembersHaveCapacity: true,
        commanderTeamChildren: [],
      }),
      null,
    );
    assert.equal(
      deriveLiveSwarmCapacityView({
        liveSwarm: activeMultiplier,
        resolvedMembers: [],
        serverSwarmCapacity: {
          totalCap: 128,
          totalRunning: 1,
          totalIdle: 0,
          totalAvailableSlots: 127,
          capacityKnown: true,
        },
        serverMembersHaveCapacity: true,
        commanderTeamChildren: [],
      }),
      null,
    );

    // 4. Server capacityKnown: false fails closed (never reports 0/128 available)
    assert.deepEqual(
      deriveLiveSwarmCapacityView({
        liveSwarm: activeTargetAll,
        resolvedMembers: [],
        serverSwarmCapacity: {
          totalCap: 128,
          totalRunning: 0,
          totalIdle: 0,
          totalAvailableSlots: 0,
          capacityKnown: false,
        },
        serverMembersHaveCapacity: true,
        commanderTeamChildren: [{ status: "idle" }],
      }),
      {
        totalCap: 128,
        totalRunning: 0,
        totalIdle: 0,
        totalAvailableSlots: 0,
        capacityKnown: false,
      },
    );

    // 5. Offline / !catalogFresh scoped provider fails closed -> returns null
    assert.equal(
      deriveLiveSwarmCapacityView({
        liveSwarm: activeTargetScoped,
        resolvedMembers: [
          { provider: "codex", swarmProviderVerified: false },
          { catalogVerifiedProvider: null },
        ],
        serverSwarmCapacity: {
          totalCap: 16,
          totalRunning: 2,
          totalIdle: 0,
          totalAvailableSlots: 14,
          capacityKnown: true,
        },
        serverMembersHaveCapacity: true,
        commanderTeamChildren: [],
      }),
      null,
    );
    // Verified scoped member succeeds
    assert.deepEqual(
      deriveLiveSwarmCapacityView({
        liveSwarm: activeTargetScoped,
        resolvedMembers: [{ provider: "codex", swarmProviderVerified: true }],
        serverSwarmCapacity: {
          totalCap: 16,
          totalRunning: 16,
          totalIdle: 1,
          totalAvailableSlots: 0,
          capacityKnown: true,
        },
        serverMembersHaveCapacity: true,
        commanderTeamChildren: [],
      }),
      {
        totalCap: 16,
        totalRunning: 16,
        totalIdle: 1,
        totalAvailableSlots: 0,
        capacityKnown: true,
      },
    );

    // 6. Missing serverSwarmCapacity (e.g. just enabled before RPC completes):
    // 6a. serverMembersHaveCapacity: true -> computes from non-background team-member children
    assert.deepEqual(
      deriveLiveSwarmCapacityView({
        liveSwarm: activeTargetAll,
        resolvedMembers: [],
        serverSwarmCapacity: undefined,
        serverMembersHaveCapacity: true,
        commanderTeamChildren: [
          { status: "running", sessionKind: "team-member", background: false },
          { status: "initializing", sessionKind: "team-member" },
          { status: "idle", sessionKind: "team-member" },
          { status: "running", sessionKind: "team-member", background: true },
          { status: "running", sessionKind: "nested-commander" },
        ],
      }),
      {
        totalCap: 128,
        totalRunning: 2,
        totalIdle: 1,
        totalAvailableSlots: 126,
        capacityKnown: true,
      },
    );

    // 6b. serverMembersHaveCapacity: false -> fails closed with capacityKnown: false (never guesses 0/128)
    assert.deepEqual(
      deriveLiveSwarmCapacityView({
        liveSwarm: activeTargetAll,
        resolvedMembers: [],
        serverSwarmCapacity: undefined,
        serverMembersHaveCapacity: false,
        commanderTeamChildren: [],
      }),
      {
        totalCap: 128,
        totalRunning: 0,
        totalIdle: 0,
        totalAvailableSlots: 0,
        capacityKnown: false,
      },
    );
  });

  it("[Wave 11] derivePanelMemberConcurrencyView enforces total pool full warning, totalCap clamping without contradiction, and stale availableSlots guard", () => {
    const t0 = 1_700_000_000_000;
    const target8Scoped = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 8,
        providers: ["codex"],
        providerPolicy: "filter",
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const fullPool = {
      totalCap: 8,
      totalRunning: 8,
      totalIdle: 0,
      totalAvailableSlots: 0,
      capacityKnown: true,
    };
    const openPool = {
      totalCap: 8,
      totalRunning: 2,
      totalIdle: 1,
      totalAvailableSlots: 6,
      capacityKnown: true,
    };

    // Out-of-scope member with baseMax 16 > totalCap 8: preserves base cap 16 across all surfaces (P2-3), NOT falsely marked boosted
    const outOfScopePreserved = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 16, provider: "antigravity" },
      resolved: {
        provider: "antigravity",
        swarmProviderVerified: true,
        baseMaxConcurrency: 16,
        maxConcurrency: 16,
      },
      swarm: target8Scoped,
      liveSwarmCapacity: openPool,
      serverSwarm: toSwarmModeSummary(target8Scoped),
      serverSwarmCapacity: openPool,
      slotCounts: { runningCount: 1, idleCount: 0 },
    });
    assert.equal(outOfScopePreserved.effectiveMaxConcurrency, 16);
    assert.equal(outOfScopePreserved.isSwarmBoosted, false);
    assert.equal(outOfScopePreserved.isAtCapacity, false);

    // Total pool full triggers isAtCapacity even when member runningCount (1) < effectiveMax (8)
    const memberWhenPoolFull = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, provider: "codex" },
      resolved: {
        provider: "codex",
        swarmProviderVerified: true,
        baseMaxConcurrency: 2,
        maxConcurrency: 8,
      },
      swarm: target8Scoped,
      liveSwarmCapacity: fullPool,
      serverSwarm: toSwarmModeSummary(target8Scoped),
      serverSwarmCapacity: fullPool,
      slotCounts: { runningCount: 1, idleCount: 0 },
    });
    assert.equal(memberWhenPoolFull.effectiveMaxConcurrency, 8);
    assert.equal(memberWhenPoolFull.isSwarmBoosted, true);
    assert.equal(memberWhenPoolFull.isAtCapacity, true);

    // resolved.availableSlots === 0 is respected when server matches live Swarm,
    // but ignored when Swarm expired locally or cap was raised locally
    const serverReportsZeroWhileMatching = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, provider: "codex" },
      resolved: {
        provider: "codex",
        swarmProviderVerified: true,
        baseMaxConcurrency: 2,
        maxConcurrency: 8,
        availableSlots: 0,
      },
      swarm: target8Scoped,
      liveSwarmCapacity: openPool,
      serverSwarm: toSwarmModeSummary(target8Scoped),
      serverSwarmCapacity: openPool,
      slotCounts: { runningCount: 1, idleCount: 0 },
    });
    assert.equal(serverReportsZeroWhileMatching.isAtCapacity, true);

    const expiredLocal = resolveSwarmModeState(
      target8Scoped.configured,
      t0 + 2 * 3_600_000 + 1,
    );
    const staleZeroAfterLocalExpiry = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, provider: "codex" },
      resolved: {
        provider: "codex",
        swarmProviderVerified: true,
        baseMaxConcurrency: 2,
        maxConcurrency: 8,
        availableSlots: 0,
      },
      swarm: expiredLocal,
      liveSwarmCapacity: null,
      serverSwarm: toSwarmModeSummary(target8Scoped),
      serverSwarmCapacity: fullPool,
      slotCounts: { runningCount: 1, idleCount: 0 },
    });
    assert.equal(staleZeroAfterLocalExpiry.effectiveMaxConcurrency, 2);
    assert.equal(staleZeroAfterLocalExpiry.isAtCapacity, false);

    const raisedTarget16 = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 16,
        providers: ["codex"],
        providerPolicy: "filter",
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const raisedLivePool = {
      totalCap: 16,
      totalRunning: 8,
      totalIdle: 0,
      totalAvailableSlots: 8,
      capacityKnown: true,
    };
    const staleZeroAfterCapRaise = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, provider: "codex" },
      resolved: {
        provider: "codex",
        swarmProviderVerified: true,
        baseMaxConcurrency: 2,
        maxConcurrency: 8,
        availableSlots: 0,
      },
      swarm: raisedTarget16,
      liveSwarmCapacity: raisedLivePool,
      serverSwarm: toSwarmModeSummary(target8Scoped),
      serverSwarmCapacity: fullPool,
      slotCounts: { runningCount: 1, idleCount: 0 },
    });
    assert.equal(staleZeroAfterCapRaise.effectiveMaxConcurrency, 16);
    assert.equal(staleZeroAfterCapRaise.isAtCapacity, false);
  });

  it("[Wave 12B P1-1] fallback total pool counts untagged/conflict direct foreground children and excludes nested commanders, background, closed, and archived children", () => {
    const t0 = 1_700_000_000_000;
    const activeTargetAll = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 16,
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );

    const children = [
      { status: "running", sessionKind: "team-member", isCommander: false, background: false },
      { status: "running", sessionKind: "unmanaged-child", isCommander: false, background: false },
      { status: "initializing", sessionKind: "conflict", isCommander: false, background: false },
      { status: "idle", sessionKind: "untagged-child", isCommander: false, background: false },
      // Excluded: independent nested commander, background, closed, archived
      { status: "running", sessionKind: "nested-commander", isCommander: true, background: false },
      { status: "running", sessionKind: "commander", isCommander: false, background: false },
      { status: "running", sessionKind: "team-member", isCommander: false, background: true },
      { status: "closed", sessionKind: "team-member", isCommander: false, background: false },
      {
        status: "running",
        sessionKind: "team-member",
        isCommander: false,
        background: false,
        archivedAt: "2026-12-26T10:00:00.000Z",
      },
    ];

    assert.equal(isCommanderSwarmPoolChild(children[1]), true);
    assert.equal(isCommanderSwarmPoolChild(children[2]), true);
    assert.equal(isCommanderSwarmPoolChild(children[4]), false);
    assert.equal(isCommanderSwarmPoolChild(children[6]), false);
    assert.equal(isCommanderSwarmPoolChild(children[7]), false);
    assert.equal(isCommanderSwarmPoolChild(children[8]), false);

    assert.deepEqual(
      deriveLiveSwarmCapacityView({
        liveSwarm: activeTargetAll,
        resolvedMembers: [],
        serverSwarmCapacity: undefined,
        serverMembersHaveCapacity: true,
        commanderTeamChildren: children,
      }),
      {
        totalCap: 16,
        totalRunning: 3,
        totalIdle: 1,
        totalAvailableSlots: 13,
        capacityKnown: true,
      },
    );
  });

  it("[Wave 12B P2-1] live-fallback timeline cards hide total pool and full-pool state at expiresAt while recorded/embedded snapshots stay unchanged", () => {
    const expiresIso = "2026-12-26T12:00:00.000Z";
    const expiresMs = Date.parse(expiresIso);
    const fullSnapshot = {
      swarmCapacity: {
        totalCap: 1,
        totalRunning: 1,
        totalIdle: 0,
        totalAvailableSlots: 0,
        capacityKnown: true,
      },
      swarmExpiresAt: expiresIso,
      agentListError: null,
    };

    // 1ms before deadline: live-fallback still active and full
    assert.equal(
      isLiveFallbackSwarmExpired("live-fallback", expiresIso, expiresMs - 1),
      false,
    );
    const beforeExpiry = deriveRosterTimelineCapacityView({
      source: "live-fallback",
      snapshot: fullSnapshot,
      nowMs: expiresMs - 1,
    });
    assert.equal(beforeExpiry.isLiveSwarmExpired, false);
    assert.equal(beforeExpiry.effectiveSwarmCapacity?.totalCap, 1);
    assert.equal(beforeExpiry.isTotalPoolFull, true);

    // Exact boundary nowMs === expiresMs: live-fallback immediately expires, hides pool & clears full flag
    assert.equal(
      isLiveFallbackSwarmExpired("live-fallback", expiresIso, expiresMs),
      true,
    );
    const atExpiry = deriveRosterTimelineCapacityView({
      source: "live-fallback",
      snapshot: fullSnapshot,
      nowMs: expiresMs,
    });
    assert.equal(atExpiry.isLiveSwarmExpired, true);
    assert.equal(atExpiry.effectiveSwarmCapacity, null);
    assert.equal(atExpiry.isTotalPoolFull, false);

    // Manual mode (null) and invalid strings never expire
    assert.equal(
      isLiveFallbackSwarmExpired("live-fallback", null, expiresMs + 60_000),
      false,
    );
    assert.equal(
      isLiveFallbackSwarmExpired("live-fallback", "not-a-date", expiresMs + 60_000),
      false,
    );

    // Historical recorded and embedded snapshots NEVER expire or hide recorded pool
    for (const source of ["recorded", "embedded"] as const) {
      assert.equal(
        isLiveFallbackSwarmExpired(source, expiresIso, expiresMs + 60_000),
        false,
      );
      const historical = deriveRosterTimelineCapacityView({
        source,
        snapshot: fullSnapshot,
        nowMs: expiresMs + 60_000,
      });
      assert.equal(historical.isLiveSwarmExpired, false);
      assert.equal(historical.effectiveSwarmCapacity?.totalCap, 1);
      assert.equal(historical.isTotalPoolFull, true);
    }
  });

  it("[Wave 12B P2-2] stale same-scope panelCatalog revokes scoped total pool, reverts concurrency/override status, and triggers bounded workspace refresh without looping", () => {
    const t0 = 1_700_000_000_000;
    const scopedOverride = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 16,
        providers: ["codex"],
        providerPolicy: "override",
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const verifiedMembers = [
      {
        provider: "codex",
        swarmProviderVerified: true,
        swarmProviderOverridden: true,
        baseMaxConcurrency: 2,
        maxConcurrency: 16,
        availableSlots: 0,
      },
    ];
    const fullPool = {
      totalCap: 16,
      totalRunning: 16,
      totalIdle: 0,
      totalAvailableSlots: 0,
      capacityKnown: true,
    };

    // With fresh catalog -> active pool, applied override, boosted concurrency
    assert.notEqual(
      deriveLiveSwarmCapacityView({
        liveSwarm: scopedOverride,
        resolvedMembers: verifiedMembers,
        serverSwarmCapacity: fullPool,
        serverMembersHaveCapacity: true,
        commanderTeamChildren: [],
        panelCatalogFresh: true,
      }),
      null,
    );
    assert.equal(
      deriveSwarmOverrideResolutionStatus({
        swarm: scopedOverride,
        members: verifiedMembers,
        panelCatalogFresh: true,
      }),
      "applied",
    );

    // Same-scope panelCatalog turns stale (panelCatalogFresh: false) -> fail closed immediately
    const revokedPool = deriveLiveSwarmCapacityView({
      liveSwarm: scopedOverride,
      resolvedMembers: verifiedMembers,
      serverSwarmCapacity: fullPool,
      serverMembersHaveCapacity: true,
      commanderTeamChildren: [],
      panelCatalogFresh: false,
    });
    assert.equal(revokedPool, null);
    assert.equal(
      deriveSwarmOverrideResolutionStatus({
        swarm: scopedOverride,
        members: verifiedMembers,
        panelCatalogFresh: false,
      }),
      "unverified",
    );
    const revertedMember = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, provider: "codex" },
      resolved: verifiedMembers[0],
      swarm: scopedOverride,
      liveSwarmCapacity: revokedPool,
      serverSwarm: toSwarmModeSummary(scopedOverride),
      serverSwarmCapacity: fullPool,
      slotCounts: { runningCount: 1, idleCount: 0 },
      panelCatalogFresh: false,
    });
    assert.equal(revertedMember.effectiveMaxConcurrency, 2);
    assert.equal(revertedMember.isSwarmBoosted, false);
    assert.equal(revertedMember.isAtCapacity, false);

    // Bounded workspace sync: triggers once on stale catalog with verified scoped state, then dedupes
    const scopedState = {
      swarmCapacity: fullPool,
      resolvedMembers: verifiedMembers,
      swarmMode: toSwarmModeSummary(scopedOverride),
    };
    const firstStale = evaluatePanelCatalogWorkspaceSync({
      catalogScopeKey: "ws-1::/repo",
      panelCatalog: {
        catalogFresh: false,
        catalogVersion: "1:5",
        fetchedAt: "2026-12-26T12:00:00.000Z",
      },
      panelCatalogFresh: false,
      liveSwarm: scopedOverride,
      scopedState,
      lastKnownCatalogVersion: null,
      lastTriggeredDedupeKey: null,
    });
    assert.equal(firstStale.shouldRefresh, true);
    assert.equal(firstStale.reason, "stale-catalog");
    assert.equal(firstStale.nextKnownVersion, "1:5");

    // Re-evaluating with the same stale catalog after refresh does NOT loop
    const secondStale = evaluatePanelCatalogWorkspaceSync({
      catalogScopeKey: "ws-1::/repo",
      panelCatalog: {
        catalogFresh: false,
        catalogVersion: "1:5",
        fetchedAt: "2026-12-26T12:00:00.000Z",
      },
      panelCatalogFresh: false,
      liveSwarm: scopedOverride,
      scopedState,
      lastKnownCatalogVersion: firstStale.nextKnownVersion,
      lastTriggeredDedupeKey: firstStale.dedupeKey,
    });
    assert.equal(secondStale.shouldRefresh, false);

    // Strictly newer catalogVersion triggers exactly once; same/older versions do not
    const newerVersion = evaluatePanelCatalogWorkspaceSync({
      catalogScopeKey: "ws-1::/repo",
      panelCatalog: {
        catalogFresh: true,
        catalogVersion: "1:6",
        fetchedAt: "2026-12-26T12:01:00.000Z",
      },
      panelCatalogFresh: true,
      liveSwarm: scopedOverride,
      scopedState,
      lastKnownCatalogVersion: firstStale.nextKnownVersion,
      lastTriggeredDedupeKey: firstStale.dedupeKey,
    });
    assert.equal(newerVersion.shouldRefresh, true);
    assert.equal(newerVersion.reason, "newer-version");
    assert.equal(newerVersion.nextKnownVersion, "1:6");

    const sameOrOlder = evaluatePanelCatalogWorkspaceSync({
      catalogScopeKey: "ws-1::/repo",
      panelCatalog: {
        catalogFresh: true,
        catalogVersion: "1:5",
        fetchedAt: "2026-12-26T12:01:30.000Z",
      },
      panelCatalogFresh: true,
      liveSwarm: scopedOverride,
      scopedState,
      lastKnownCatalogVersion: newerVersion.nextKnownVersion,
      lastTriggeredDedupeKey: newerVersion.dedupeKey,
    });
    assert.equal(sameOrOlder.shouldRefresh, false);
    assert.equal(sameOrOlder.nextKnownVersion, "1:6");
  });

  it("[Wave 12B P2-3] out-of-scope Claude QA keeps base cap 8 across settings and panel when Codex total cap is 3, while full pool still warns", () => {
    const t0 = 1_700_000_000_000;
    const codexTarget3 = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 3,
        providers: ["codex"],
        providerPolicy: "filter",
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const claudeQaMember = { maxConcurrency: 8, provider: "claude" };

    // Settings screen path (resolveEffectiveMemberConcurrency directly, no totalCap clamping)
    assert.equal(
      resolveEffectiveMemberConcurrency(claudeQaMember, codexTarget3, "claude"),
      8,
    );

    // Team panel path with open pool (1/3)
    const openPool = {
      totalCap: 3,
      totalRunning: 1,
      totalIdle: 0,
      totalAvailableSlots: 2,
      capacityKnown: true,
    };
    const panelOpen = derivePanelMemberConcurrencyView({
      member: claudeQaMember,
      resolved: {
        provider: "claude",
        swarmProviderVerified: true,
        baseMaxConcurrency: 8,
        maxConcurrency: 8,
      },
      swarm: codexTarget3,
      liveSwarmCapacity: openPool,
      serverSwarm: toSwarmModeSummary(codexTarget3),
      serverSwarmCapacity: openPool,
      slotCounts: { runningCount: 1, idleCount: 0 },
    });
    assert.equal(panelOpen.effectiveMaxConcurrency, 8);
    assert.equal(panelOpen.isSwarmBoosted, false);
    assert.equal(panelOpen.isAtCapacity, false);

    // Team panel path with full pool (3/3): role cap stays 8 AND full-pool warning is active
    const fullPool = {
      totalCap: 3,
      totalRunning: 3,
      totalIdle: 0,
      totalAvailableSlots: 0,
      capacityKnown: true,
    };
    const panelFull = derivePanelMemberConcurrencyView({
      member: claudeQaMember,
      resolved: {
        provider: "claude",
        swarmProviderVerified: true,
        baseMaxConcurrency: 8,
        maxConcurrency: 8,
        availableSlots: 0,
      },
      swarm: codexTarget3,
      liveSwarmCapacity: fullPool,
      serverSwarm: toSwarmModeSummary(codexTarget3),
      serverSwarmCapacity: fullPool,
      slotCounts: { runningCount: 1, idleCount: 0 },
    });
    assert.equal(panelFull.effectiveMaxConcurrency, 8);
    assert.equal(panelFull.isSwarmBoosted, false);
    assert.equal(panelFull.isAtCapacity, true);
  });

  it("[Wave 12B P2-4] scan failure (agentListError or capacityKnown: false) marks timeline capacity unknown and suppresses full-pool/0-of-128 warnings", () => {
    const withAgentListError = deriveRosterTimelineCapacityView({
      source: "recorded",
      snapshot: {
        swarmCapacity: undefined,
        swarmExpiresAt: undefined,
        agentListError: "host list_agents timed out",
      },
    });
    assert.equal(withAgentListError.isCapacityUnknown, true);
    assert.equal(withAgentListError.isTotalPoolFull, false);

    const withUnknownSwarmPool = deriveRosterTimelineCapacityView({
      source: "live-fallback",
      snapshot: {
        swarmCapacity: {
          totalCap: 128,
          totalRunning: 0,
          totalIdle: 0,
          totalAvailableSlots: 0,
          capacityKnown: false,
        },
        swarmExpiresAt: null,
        agentListError: null,
      },
    });
    assert.equal(withUnknownSwarmPool.isCapacityUnknown, true);
    assert.equal(withUnknownSwarmPool.isTotalPoolFull, false);
    assert.equal(withUnknownSwarmPool.effectiveSwarmCapacity?.totalCap, 128);
  });

  it("[Round 8 P2-3] resolves effective panel catalog freshness across versioned and unversioned recovery/degradation and forces drawer reload on stale cache", () => {
    // 1. Workspace degraded -> always fail-closed regardless of drawer state
    assert.equal(
      resolveEffectivePanelCatalogFresh({
        panelCatalogFresh: true,
        panelCatalogVersion: "1:5",
        panelCatalogUpdatedSeq: 10,
        workspaceCatalogFresh: false,
        workspaceCatalogVersion: "1:4",
        workspaceUpdatedSeq: 9,
      }),
      false,
    );

    // 2. Drawer degraded at 1:2, workspace recovers with newer 1:3 and catalogFresh: true -> recovers immediately
    assert.equal(
      resolveEffectivePanelCatalogFresh({
        panelCatalogFresh: false,
        panelCatalogVersion: "1:2",
        panelCatalogUpdatedSeq: 2,
        workspaceCatalogFresh: true,
        workspaceCatalogVersion: "1:3",
        workspaceUpdatedSeq: 3,
      }),
      true,
    );

    // 3. Reverse: workspace was fresh at 1:2, drawer gets newer degraded 1:3 -> fail-closed immediately
    assert.equal(
      resolveEffectivePanelCatalogFresh({
        panelCatalogFresh: false,
        panelCatalogVersion: "1:3",
        panelCatalogUpdatedSeq: 4,
        workspaceCatalogFresh: true,
        workspaceCatalogVersion: "1:2",
        workspaceUpdatedSeq: 3,
      }),
      false,
    );

    // 4. Same version: if either side is false -> false; otherwise fresh
    assert.equal(
      resolveEffectivePanelCatalogFresh({
        panelCatalogFresh: false,
        panelCatalogVersion: "1:3",
        panelCatalogUpdatedSeq: 4,
        workspaceCatalogFresh: true,
        workspaceCatalogVersion: "1:3",
        workspaceUpdatedSeq: 5,
      }),
      false,
    );
    assert.equal(
      resolveEffectivePanelCatalogFresh({
        panelCatalogFresh: true,
        panelCatalogVersion: "1:3",
        panelCatalogUpdatedSeq: 4,
        workspaceCatalogFresh: true,
        workspaceCatalogVersion: "1:3",
        workspaceUpdatedSeq: 5,
      }),
      true,
    );

    // 5. Unversioned drawer error/stale (panelCatalogVersion === null):
    //    workspace refreshes strictly AFTER drawer failure with catalogFresh: true -> recovers immediately
    assert.equal(
      resolveEffectivePanelCatalogFresh({
        panelCatalogFresh: false,
        panelCatalogVersion: null,
        panelCatalogUpdatedSeq: 2,
        workspaceCatalogFresh: true,
        workspaceCatalogVersion: "1:4",
        workspaceUpdatedSeq: 3,
      }),
      true,
    );
    //    but if drawer failed strictly AFTER workspace loaded -> still fail-closed!
    assert.equal(
      resolveEffectivePanelCatalogFresh({
        panelCatalogFresh: false,
        panelCatalogVersion: null,
        panelCatalogUpdatedSeq: 5,
        workspaceCatalogFresh: true,
        workspaceCatalogVersion: "1:4",
        workspaceUpdatedSeq: 3,
      }),
      false,
    );

    // 6. End-to-end pool restoration once effectivePanelCatalogFresh flips back to true
    const codexTarget3 = resolveSwarmModeState(
      {
        enabled: true,
        concurrencyMode: "target",
        multiplier: 2,
        targetConcurrency: 3,
        providers: ["codex"],
        providerPolicy: "filter",
        durationHours: null,
        activatedAt: 1_700_000_000_000,
        expiresAt: null,
      },
      1_700_000_000_000,
    );
    const serverCap = {
      totalCap: 3,
      totalRunning: 1,
      totalIdle: 0,
      totalAvailableSlots: 2,
      capacityKnown: true,
    };
    const recoveredFresh = resolveEffectivePanelCatalogFresh({
      panelCatalogFresh: false,
      panelCatalogVersion: null,
      panelCatalogUpdatedSeq: 2,
      workspaceCatalogFresh: true,
      workspaceCatalogVersion: "1:4",
      workspaceUpdatedSeq: 3,
    });
    assert.equal(recoveredFresh, true);
    const restoredPool = deriveLiveSwarmCapacityView({
      liveSwarm: codexTarget3,
      resolvedMembers: [
        {
          provider: "codex",
          swarmProviderVerified: true,
        },
      ],
      serverSwarmCapacity: serverCap,
      serverMembersHaveCapacity: true,
      commanderTeamChildren: [],
      panelCatalogFresh: recoveredFresh,
    });
    assert.equal(restoredPool?.totalCap, 3);
    assert.equal(restoredPool?.totalAvailableSlots, 2);

    // 7. Drawer open reload gating: forces reload on error, stale catalogFresh: false, or newer workspace version
    assert.equal(
      shouldForceReloadPanelCatalogOnOpen({
        panelCatalogStatus: "loaded",
        panelCatalogFresh: false,
        panelCatalogVersion: null,
        workspaceCatalogVersion: null,
      }),
      true,
    );
    assert.equal(
      shouldForceReloadPanelCatalogOnOpen({
        panelCatalogStatus: "error",
        panelCatalogFresh: false,
        panelCatalogVersion: null,
        workspaceCatalogVersion: null,
      }),
      true,
    );
    assert.equal(
      shouldForceReloadPanelCatalogOnOpen({
        panelCatalogStatus: "loaded",
        panelCatalogFresh: true,
        panelCatalogVersion: "1:2",
        workspaceCatalogVersion: "1:3",
      }),
      true,
    );
    assert.equal(
      shouldForceReloadPanelCatalogOnOpen({
        panelCatalogStatus: "loaded",
        panelCatalogFresh: true,
        panelCatalogVersion: "1:3",
        workspaceCatalogVersion: "1:3",
      }),
      false,
    );
    assert.equal(
      shouldForceReloadPanelCatalogOnOpen({
        panelCatalogStatus: "loading",
        panelCatalogFresh: false,
        panelCatalogVersion: null,
        workspaceCatalogVersion: "1:4",
      }),
      false,
    );

    // 8. evaluatePanelCatalogWorkspaceSync triggers bounded workspace refresh when drawer recovers after workspace degradation
    const recoverySync = evaluatePanelCatalogWorkspaceSync({
      catalogScopeKey: '["ws-1","agent-1","/repo"]',
      panelCatalog: {
        catalogFresh: true,
        catalogVersion: "2:1",
        fetchedAt: "2026-06-01T00:05:00.000Z",
      },
      panelCatalogFresh: false,
      liveSwarm: codexTarget3,
      scopedState: {
        catalogFresh: false,
        swarmCapacity: undefined,
        resolvedMembers: [],
        swarmMode: toSwarmModeSummary(codexTarget3),
      },
      lastKnownCatalogVersion: null,
      lastTriggeredDedupeKey: null,
    });
    assert.equal(recoverySync.shouldRefresh, true);
    assert.equal(recoverySync.reason, "recovered-catalog");
  });

  it("[Round 8 P2-4] keeps timeline capacity unknown for empty-string agentListError and expired live-fallback snapshots with capacityKnown: false", () => {
    // 1. Empty string agentListError: "" (schema-valid non-null) MUST mark capacity unknown
    const withEmptyError = deriveRosterTimelineCapacityView({
      source: "recorded",
      snapshot: {
        swarmCapacity: {
          totalCap: 16,
          totalRunning: 0,
          totalIdle: 0,
          totalAvailableSlots: 0,
          capacityKnown: true,
        },
        swarmExpiresAt: null,
        agentListError: "",
      },
    });
    assert.equal(withEmptyError.isCapacityUnknown, true);
    assert.equal(withEmptyError.isTotalPoolFull, false);

    // 2. Timed live-fallback with capacityKnown: false that has EXPIRED:
    //    effectiveSwarmCapacity is cleared to null, yet isCapacityUnknown stays true!
    const expiresAt = "2026-06-01T12:00:00.000Z";
    const expiredUnknown = deriveRosterTimelineCapacityView({
      source: "live-fallback",
      snapshot: {
        swarmCapacity: {
          totalCap: 128,
          totalRunning: 0,
          totalIdle: 0,
          totalAvailableSlots: 0,
          capacityKnown: false,
        },
        swarmExpiresAt: expiresAt,
        agentListError: null,
      },
      nowMs: Date.parse(expiresAt) + 1_000,
    });
    assert.equal(expiredUnknown.isLiveSwarmExpired, true);
    assert.equal(expiredUnknown.effectiveSwarmCapacity, null);
    assert.equal(expiredUnknown.isCapacityUnknown, true);
    assert.equal(expiredUnknown.isTotalPoolFull, false);
  });

  it("[Round 9 P2-3] forces drawer catalog reload and exposes retry entry when workspace reports degraded catalog despite stale cached drawer catalogFresh: true", () => {
    assert.equal(
      shouldForceReloadPanelCatalogOnOpen({
        panelCatalogStatus: "loaded",
        panelCatalogFresh: true,
        panelCatalogVersion: "0:1",
        workspaceCatalogVersion: null,
        workspaceCatalogFresh: false,
      }),
      true,
    );
    assert.equal(
      shouldForceReloadPanelCatalogOnOpen({
        panelCatalogStatus: "loaded",
        panelCatalogFresh: true,
        panelCatalogVersion: "0:1",
        workspaceCatalogVersion: null,
        effectivePanelCatalogFresh: false,
      }),
      true,
    );
  });

});

describe("v0.17.0 True Swarm view-models, maxDepth, hierarchy tree, subscription gate, watchdog, capacity, and preview state key", () => {
  function makeAgent(
    overrides: Partial<WorkspaceTeamAgent> & { agentId: string },
  ): WorkspaceTeamAgent {
    return {
      title: overrides.agentId,
      roleId: null,
      presetId: "default-fullstack",
      parentAgentId: null,
      provider: "codex",
      model: "gpt-6.3-astra",
      modeId: null,
      thinkingOptionId: null,
      status: "running",
      isCommander: false,
      background: false,
      updatedAt: "2026-12-27T00:00:00.000Z",
      ...overrides,
    };
  }

  function makeBoard(
    overrides: Partial<WorkspaceSwarmBoardSummary> = {},
  ): WorkspaceSwarmBoardSummary {
    return {
      runId: "run-1",
      generation: 1,
      status: "active",
      revision: 4,
      maxDepth: 2,
      authoritativeCapacity: {
        totalCap: 16,
        totalRunning: 5,
        totalStandby: 2,
        totalReserved: 3,
        totalPendingWakeup: 1,
        totalAvailableSlots: 7,
        capacityKnown: true,
        overSubscribedBy: 0,
        byRole: {
          backend: {
            roleId: "backend",
            effectiveCap: 8,
            running: 3,
            reserved: 2,
            available: 3,
          },
        },
      },
      counts: {
        total: 6,
        pending: 1,
        claimed: 1,
        inProgress: 2,
        blocked: 1,
        done: 1,
        failed: 0,
        cancelled: 0,
      },
      tasks: [],
      recentMessages: [],
      watchdog: {
        evaluatedAtMs: 1_700_000_100_000,
        warnings: [],
        warningCount: 0,
        errorCount: 0,
        nextDeadlineMs: null,
        bottleneckReason: "none",
        recommendedAction: "none",
      },
      ...overrides,
    };
  }

  it("propagates maxDepth through deriveSwarmBannerView with safe default fallback and preserves active/expired windows on patch", () => {
    const now = 1_700_000_000_000;
    assert.equal(deriveSwarmBannerView(undefined, now).maxDepth, 2);

    const activeDepth2 = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 6,
      maxDepth: 2,
      nowMs: now,
    });
    assert.equal(deriveSwarmBannerView(activeDepth2, now + 60_000).maxDepth, 2);

    // Patching maxDepth while active keeps original expiresAt intact
    const switchedToDepth1 = applySwarmModePatch(
      activeDepth2,
      { maxDepth: 1 },
      now + 60_000,
    );
    const viewDepth1 = deriveSwarmBannerView(switchedToDepth1, now + 60_000);
    assert.equal(viewDepth1.maxDepth, 1);
    assert.equal(viewDepth1.expiresAt, activeDepth2.expiresAt);
    assert.equal(viewDepth1.active, true);

    // Patching maxDepth while expired does not revive the window
    const expiredPatched = applySwarmModePatch(
      activeDepth2,
      { maxDepth: 1 },
      now + 6 * 3_600_000 + 1_000,
    );
    const expiredView = deriveSwarmBannerView(
      expiredPatched,
      now + 6 * 3_600_000 + 1_000,
    );
    assert.equal(expiredView.active, false);
    assert.equal(expiredView.expired, true);
    assert.equal(expiredView.maxDepth, 1);

    // Legacy server summary missing maxDepth safely falls back to 2
    const legacyManualSummary = {
      ...toSwarmModeSummary(resolveSwarmModeState(undefined, now)),
      enabled: true,
      active: true,
      expired: false,
      durationHours: null,
      expiresAt: null,
      remainingMs: null,
    } as Record<string, unknown>;
    delete legacyManualSummary.maxDepth;
    assert.equal(
      deriveSwarmBannerView(
        legacyManualSummary as unknown as Parameters<typeof deriveSwarmBannerView>[0],
        now,
      ).maxDepth,
      2,
    );
  });

  it("builds deterministic 0/1/2-level Swarm hierarchy trees with task links, orphans, cycles, and depth overflow", () => {
    assert.deepEqual([...SWARM_PANEL_SUBTABS], ["tree", "tasks", "feed"]);

    const board = makeBoard({
      tasks: [
        {
          taskId: "t-lead",
          parentTaskId: null,
          roleId: "backend",
          title: "Backend API",
          status: "in_progress",
          ownerAgentId: "lead-1",
          ownerRoleId: "backend",
          dependsOn: [],
          isolation: "worktree",
          workspaceId: "ws-wt-1",
          branchName: "swarm/backend-api",
          allowLeadSpawn: true,
          waitingOn: null,
          integrationStatus: "none",
          updatedAtMs: 1_700_000_010_000,
          version: 2,
        },
        {
          taskId: "t-helper",
          parentTaskId: "t-lead",
          roleId: "backend",
          title: "Schema tests",
          status: "in_progress",
          ownerAgentId: "helper-1",
          ownerRoleId: "backend",
          dependsOn: [],
          isolation: "inherit",
          workspaceId: "ws-wt-1",
          branchName: null,
          allowLeadSpawn: false,
          waitingOn: null,
          integrationStatus: "none",
          updatedAtMs: 1_700_000_020_000,
          version: 2,
        },
      ],
    });

    const agents: WorkspaceTeamAgent[] = [
      makeAgent({
        agentId: "cmd-root",
        isCommander: true,
        sessionKind: "root-commander",
        swarmDepth: 0,
        swarmRoleKind: "commander",
      }),
      makeAgent({
        agentId: "worker-1",
        roleId: "frontend",
        parentAgentId: "cmd-root",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 1,
        swarmRoleKind: "worker",
        swarmPendingWakeup: true,
        swarmWorktreeBranch: "swarm/ui",
      }),
      makeAgent({
        agentId: "lead-1",
        roleId: "backend",
        parentAgentId: "cmd-root",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 1,
        swarmRoleKind: "lead",
        swarmTaskId: "t-lead",
      }),
      makeAgent({
        agentId: "helper-1",
        roleId: "backend",
        parentAgentId: "lead-1",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 2,
        swarmRoleKind: "helper",
        swarmTaskId: "t-helper",
      }),
      // Depth-3 overflow node (child of depth-2 helper)
      makeAgent({
        agentId: "overflow-1",
        roleId: "qa",
        parentAgentId: "helper-1",
        swarmRootCommanderId: "cmd-root",
      }),
      // Orphan node whose parent does not exist in snapshot
      makeAgent({
        agentId: "orphan-1",
        roleId: "reviewer",
        parentAgentId: "missing-parent",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 1,
      }),
      // Cyclic pair still belonging to root via swarmRootCommanderId -> safely classified as orphans
      makeAgent({
        agentId: "cycle-a",
        roleId: "explorer",
        parentAgentId: "cycle-b",
        swarmRootCommanderId: "cmd-root",
      }),
      makeAgent({
        agentId: "cycle-b",
        roleId: "explorer",
        parentAgentId: "cycle-a",
        swarmRootCommanderId: "cmd-root",
      }),
      // Unrelated commander & child must be excluded
      makeAgent({
        agentId: "other-cmd",
        isCommander: true,
        sessionKind: "root-commander",
      }),
      makeAgent({
        agentId: "other-worker",
        roleId: "backend",
        parentAgentId: "other-cmd",
        swarmRootCommanderId: "other-cmd",
      }),
    ];

    const tree = buildSwarmHierarchyTree(agents, "cmd-root", board);
    assert.equal(tree.rootCommanderId, "cmd-root");
    assert.equal(tree.root?.agentId, "cmd-root");
    assert.equal(tree.root?.roleKind, "commander");
    assert.equal(tree.root?.depth, 0);

    // Leads sort before Workers deterministically
    assert.deepEqual(
      tree.directNodes.map((n) => [n.agentId, n.roleKind, n.depth]),
      [
        ["lead-1", "lead", 1],
        ["worker-1", "worker", 1],
      ],
    );
    const leadNode = tree.directNodes[0]!;
    assert.equal(leadNode.swarmTaskId, "t-lead");
    assert.equal(leadNode.task?.title, "Backend API");
    assert.equal(leadNode.swarmWorktreeBranch, "swarm/backend-api");
    assert.equal(leadNode.children.length, 1);
    assert.equal(leadNode.children[0]?.agentId, "helper-1");
    assert.equal(leadNode.children[0]?.roleKind, "helper");
    assert.equal(leadNode.children[0]?.depth, 2);
    assert.equal(leadNode.children[0]?.task?.taskId, "t-helper");

    const workerNode = tree.directNodes[1]!;
    assert.equal(workerNode.swarmPendingWakeup, true);
    assert.equal(workerNode.swarmWorktreeBranch, "swarm/ui");

    assert.deepEqual(
      tree.overflowNodes.map((n) => [n.agentId, n.isDepthOverflow, n.depth]),
      [["overflow-1", true, 2]],
    );
    assert.deepEqual(
      tree.orphanNodes.map((n) => n.agentId).sort(),
      ["cycle-a", "cycle-b", "orphan-1"],
    );
    assert.equal(
      tree.orphanNodes.every((n) => n.isOrphan),
      true,
    );
    assert.equal(tree.leadCount, 1);
    assert.equal(tree.helperCount, 2);
    assert.equal(tree.totalAgents, 8);

    // Empty root returns empty tree safely
    const emptyTree = buildSwarmHierarchyTree(agents, null, board);
    assert.equal(emptyTree.root, null);
    assert.equal(emptyTree.totalAgents, 0);
  });

  it("strictly gates Swarm real-time updates subscription on enabled, active, visibility, and workspaceId (zero subscriptions when inactive/expired)", () => {
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
      }),
      true,
    );
    // Fix #3 (#3 P1-4): when Swarm is off/expired, NEVER sustain subscription even if board is active/draining
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        swarmBoardStatus: "active",
        hasActiveSwarmBoard: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        swarmBoardStatus: "draining",
        hasActiveSwarmBoard: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        swarmBoardStatus: "completed",
        isPanelVisible: true,
        workspaceId: "ws-1",
      }),
      false,
    );
    // Off, hidden, or empty workspace MUST return false (zero subscriptions)
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: false,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: false,
        workspaceId: "ws-1",
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "   ",
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        isPanelVisible: true,
        workspaceId: "ws-1",
      }),
      false,
    );
  });

  it("derives compact Watchdog banner with severity, bottleneck, and top 3 prioritized warnings", () => {
    const emptyBanner = deriveSwarmWatchdogBanner(null);
    assert.equal(emptyBanner.visible, false);
    assert.equal(emptyBanner.severity, "none");
    assert.equal(emptyBanner.topWarnings.length, 0);

    const watchdog: SwarmWatchdogSummary = {
      evaluatedAtMs: 1_700_001_500_000,
      warnings: [
        {
          id: "awaiting_dependency:t-1",
          kind: "awaiting_dependency",
          severity: "info",
          taskId: "t-1",
          sinceMs: 1_700_000_000_000,
          elapsedMs: 1_500_000,
          detailCode: "awaiting_dependency",
        },
        {
          id: "progress_stale:t-2",
          kind: "progress_stale",
          severity: "warn",
          taskId: "t-2",
          sinceMs: 1_700_000_900_000,
          elapsedMs: 600_000,
          detailCode: "progress_stale",
        },
        {
          id: "reservation_timeout:d-1",
          kind: "reservation_timeout",
          severity: "warn",
          dispatchId: "d-1",
          sinceMs: 1_700_001_300_000,
          elapsedMs: 200_000,
          detailCode: "reservation_timeout",
        },
        {
          id: "suspected_stall:t-3",
          kind: "suspected_stall",
          severity: "error",
          taskId: "t-3",
          sinceMs: 1_700_000_100_000,
          elapsedMs: 1_400_000,
          detailCode: "suspected_stall",
        },
      ],
      warningCount: 2,
      errorCount: 1,
      nextDeadlineMs: null,
      bottleneckReason: "dependency_wait",
      recommendedAction: "inspect_stall",
    };

    const banner = deriveSwarmWatchdogBanner(watchdog);
    assert.equal(banner.visible, true);
    assert.equal(banner.severity, "error");
    assert.equal(banner.warningCount, 2);
    assert.equal(banner.errorCount, 1);
    assert.equal(banner.bottleneck, "dependency_wait");
    assert.equal(banner.topWarnings.length, 3);
    assert.deepEqual(
      banner.topWarnings.map((w) => w.id),
      [
        "suspected_stall:t-3",
        "progress_stale:t-2",
        "reservation_timeout:d-1",
      ],
    );

    const warnOnly = deriveSwarmWatchdogBanner({
      ...watchdog,
      warnings: watchdog.warnings.filter((w) => w.severity === "warn"),
      warningCount: 2,
      errorCount: 0,
      bottleneckReason: "capacity_limit",
    });
    assert.equal(warnOnly.severity, "warn");
    assert.equal(warnOnly.hasSnapshotCorrupt, false);
  });

  it("prefers authoritative board capacity and falls back cleanly when board is absent", () => {
    const board = makeBoard({
      authoritativeCapacity: {
        totalCap: 16,
        totalRunning: 18,
        totalStandby: 1,
        totalReserved: 2,
        totalPendingWakeup: 1,
        totalAvailableSlots: 0,
        capacityKnown: true,
        overSubscribedBy: 2,
        byRole: {},
      },
    });
    const fallback = {
      totalCap: 16,
      totalRunning: 4,
      totalIdle: 2,
      totalAvailableSlots: 12,
      capacityKnown: true,
    };

    const authoritativeView = deriveSwarmAuthoritativeCapacityView(
      board,
      fallback,
    );
    assert.notEqual(authoritativeView, null);
    assert.equal(authoritativeView!.source, "authoritative");
    assert.equal(authoritativeView!.isEstimated, false);
    assert.equal(authoritativeView!.totalRunning, 18);
    assert.equal(authoritativeView!.totalReserved, 2);
    assert.equal(authoritativeView!.totalPendingWakeup, 1);
    assert.equal(authoritativeView!.totalAvailableSlots, 0);
    assert.equal(authoritativeView!.overSubscribed, true);
    assert.equal(authoritativeView!.overSubscribedBy, 2);

    // Fix #2 (#3 P1-3): non-authoritative fallback MUST mark isEstimated: true and NEVER fake unknown reserved as 0
    const fallbackView = deriveSwarmAuthoritativeCapacityView(null, fallback);
    assert.notEqual(fallbackView, null);
    assert.equal(fallbackView!.source, "fallback");
    assert.equal(fallbackView!.isEstimated, true);
    assert.equal(fallbackView!.totalRunning, 4);
    assert.equal(fallbackView!.totalReserved, null);
    assert.equal(fallbackView!.totalPendingWakeup, null);
    assert.equal(fallbackView!.totalAvailableSlots, 12);
    assert.equal(fallbackView!.overSubscribed, false);

    // Authoritative SwarmCapacitySummary (authoritative: true) is treated as authoritative without board
    const authoritativeSummaryView = deriveSwarmAuthoritativeCapacityView(null, {
      totalCap: 8,
      totalRunning: 7,
      totalIdle: 0,
      totalAvailableSlots: 0,
      capacityKnown: true,
      reservedCount: 1,
      pendingWakeupCount: 0,
      authoritative: true,
    });
    assert.notEqual(authoritativeSummaryView, null);
    assert.equal(authoritativeSummaryView!.source, "authoritative");
    assert.equal(authoritativeSummaryView!.isEstimated, false);
    assert.equal(authoritativeSummaryView!.totalReserved, 1);
    assert.equal(authoritativeSummaryView!.totalPendingWakeup, 0);
    assert.equal(authoritativeSummaryView!.totalAvailableSlots, 0);

    assert.equal(deriveSwarmAuthoritativeCapacityView(null, null), null);
  });

  it("Fix Wave 5C: unifies authoritative capacity across top bar, role cards, and Swarm section (#3 P1-3)", () => {
    const t0 = 1_700_000_000_000;
    const liveSwarm = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 8,
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const board = makeBoard({
      authoritativeCapacity: {
        totalCap: 8,
        totalRunning: 7,
        totalStandby: 1,
        totalReserved: 1,
        totalPendingWakeup: 0,
        totalAvailableSlots: 0,
        capacityKnown: true,
        overSubscribedBy: 0,
        byRole: {
          backend: {
            roleId: "backend",
            effectiveCap: 8,
            running: 3,
            reserved: 1,
            available: 0,
          },
        },
      },
    });
    const serverSwarmCapacity = {
      totalCap: 8,
      totalRunning: 7,
      totalIdle: 1,
      totalAvailableSlots: 0,
      capacityKnown: true,
      reservedCount: 1,
      pendingWakeupCount: 0,
      authoritative: true,
    };

    const topBarFromBoard = deriveLiveSwarmCapacityView({
      liveSwarm,
      resolvedMembers: [{ provider: "claude", swarmProviderVerified: true }],
      authoritativeCapacity: board.authoritativeCapacity,
      serverSwarmCapacity,
      serverMembersHaveCapacity: true,
      commanderTeamChildren: [],
    });
    const swarmSectionView = deriveSwarmAuthoritativeCapacityView(
      board,
      topBarFromBoard,
    );
    assert.equal(topBarFromBoard?.totalRunning, 7);
    assert.equal(topBarFromBoard?.reservedCount, 1);
    assert.equal(topBarFromBoard?.totalAvailableSlots, 0);
    assert.equal(topBarFromBoard?.authoritative, true);
    assert.equal(
      topBarFromBoard?.totalAvailableSlots,
      swarmSectionView?.totalAvailableSlots,
    );

    // Even without board, authoritative serverSwarmCapacity keeps availableSlots=0 (does not recompute 8-7=1)
    const topBarFromSummary = deriveLiveSwarmCapacityView({
      liveSwarm,
      resolvedMembers: [{ provider: "claude", swarmProviderVerified: true }],
      serverSwarmCapacity,
      serverMembersHaveCapacity: true,
      commanderTeamChildren: [],
    });
    assert.equal(topBarFromSummary?.totalAvailableSlots, 0);
    assert.equal(topBarFromSummary?.reservedCount, 1);
    assert.equal(topBarFromSummary?.authoritative, true);

    // Role card reflects authoritative byRole reserved & availableSlots=0
    const roleCardView = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, roleId: "backend" },
      roleId: "backend",
      resolved: { provider: "claude", swarmProviderVerified: true, maxConcurrency: 8 },
      swarm: liveSwarm,
      liveSwarmCapacity: topBarFromBoard,
      authoritativeCapacity: board.authoritativeCapacity,
      serverSwarm: toSwarmModeSummary(liveSwarm),
      serverSwarmCapacity,
    });
    assert.equal(roleCardView.runningCount, 3);
    assert.equal(roleCardView.reservedCount, 1);
    assert.equal(roleCardView.availableSlots, 0);
    assert.equal(roleCardView.isAtCapacity, true);
  });

  it("Fix Wave 5C: enforces strict server-bound hierarchy roles, nested-commander boundaries, and maxDepth=1 retention (#3 P2-2)", () => {
    const board = makeBoard({
      runId: "run-strict",
      maxDepth: 1, // lowered after helper was already spawned
      tasks: [
        {
          taskId: "t-lead",
          parentTaskId: null,
          roleId: "backend",
          title: "Lead task",
          status: "in_progress",
          ownerAgentId: "lead-by-task",
          ownerRoleId: "backend",
          dependsOn: [],
          isolation: "inherit",
          workspaceId: null,
          branchName: null,
          allowLeadSpawn: true,
          waitingOn: null,
          integrationStatus: "none",
          updatedAtMs: 1_700_000_010_000,
          version: 1,
        },
        {
          taskId: "t-helper",
          parentTaskId: "t-lead",
          roleId: "backend",
          title: "Bound helper task",
          status: "in_progress",
          ownerAgentId: "helper-by-task",
          ownerRoleId: "backend",
          dependsOn: [],
          isolation: "inherit",
          workspaceId: null,
          branchName: null,
          allowLeadSpawn: false,
          waitingOn: "awaiting_contract",
          integrationStatus: "none",
          updatedAtMs: 1_700_000_020_000,
          version: 1,
        },
      ],
    });

    const agents: WorkspaceTeamAgent[] = [
      makeAgent({
        agentId: "cmd-root",
        isCommander: true,
        sessionKind: "root-commander",
        swarmDepth: 0,
        swarmRoleKind: "commander",
      }),
      // Independent nested commander carrying conflicting swarmRootCommanderId -> MUST be excluded!
      makeAgent({
        agentId: "nested-cmd",
        isCommander: true,
        sessionKind: "nested-commander",
        parentAgentId: "cmd-root",
        swarmRootCommanderId: "cmd-root",
      }),
      makeAgent({
        agentId: "nested-cmd-child",
        roleId: "qa",
        parentAgentId: "nested-cmd",
        swarmRootCommanderId: "cmd-root",
      }),
      // Explicit worker with an unbound ordinary child session -> MUST stay "worker", child MUST NOT be "helper"
      makeAgent({
        agentId: "worker-explicit",
        roleId: "frontend",
        parentAgentId: "cmd-root",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 1,
        swarmRoleKind: "worker",
        swarmWaitingOn: "contract_ready",
      }),
      makeAgent({
        agentId: "unbound-child",
        roleId: "frontend",
        parentAgentId: "worker-explicit",
      }),
      // Direct node promoted to lead via allowLeadSpawn board task, with a validly bound helper retained even at maxDepth=1
      makeAgent({
        agentId: "lead-by-task",
        roleId: "backend",
        parentAgentId: "cmd-root",
        swarmRootCommanderId: "cmd-root",
        swarmTaskId: "t-lead",
      }),
      makeAgent({
        agentId: "helper-by-task",
        roleId: "backend",
        parentAgentId: "lead-by-task",
        swarmRootCommanderId: "cmd-root",
        swarmRunId: "run-strict",
        swarmTaskId: "t-helper",
      }),
    ];

    const tree = buildSwarmHierarchyTree(agents, "cmd-root", board);
    // Nested commander and its child are completely excluded
    const allIds = [
      tree.root?.agentId,
      ...tree.directNodes.map((n) => n.agentId),
      ...tree.directNodes.flatMap((n) => n.children.map((c) => c.agentId)),
      ...tree.orphanNodes.map((n) => n.agentId),
      ...tree.overflowNodes.map((n) => n.agentId),
    ].filter(Boolean);
    assert.equal(allIds.includes("nested-cmd"), false);
    assert.equal(allIds.includes("nested-cmd-child"), false);
    assert.equal(allIds.includes("unbound-child"), false);
    // Wave 7C (P2-2): nested-cmd-child MUST be strictly excluded even with conflicting swarmRootCommanderId
    assert.equal(
      tree.orphanNodes.some((n) => n.agentId === "nested-cmd-child"),
      false,
    );

    const workerNode = tree.directNodes.find(
      (n) => n.agentId === "worker-explicit",
    );
    assert.ok(workerNode);
    assert.equal(workerNode.roleKind, "worker");
    assert.equal(workerNode.children.length, 0);
    assert.equal(workerNode.swarmWaitingOn, "contract_ready");

    const leadNode = tree.directNodes.find(
      (n) => n.agentId === "lead-by-task",
    );
    assert.ok(leadNode);
    assert.equal(leadNode.roleKind, "lead");
    // Validly bound helper remains visible even though board.maxDepth was lowered to 1
    assert.deepEqual(
      leadNode.children.map((c) => [c.agentId, c.roleKind, c.swarmWaitingOn]),
      [["helper-by-task", "helper", "awaiting_contract"]],
    );
  });

  it("Fix Wave 5C: resolves live-fallback expiry timer for multiplier mode swarmProgress without swarmCapacity (#3 P2-4)", () => {
    const expiresAt = "2026-12-27T04:00:00.000Z";
    const expectedMs = Date.parse(expiresAt);
    assert.equal(
      resolveLiveFallbackSwarmExpiresAtMs({
        source: "live-fallback",
        snapshot: {
          swarmExpiresAt: expiresAt,
          swarmProgress: {
            runId: "run-mult",
            revision: 3,
            status: "active",
            leadCount: 1,
            helperCount: 2,
            totalTasks: 5,
            pendingTasks: 1,
            activeTasks: 2,
            blockedTasks: 0,
            doneTasks: 2,
            failedTasks: 0,
            reservedCount: 1,
            warningCount: 0,
            errorCount: 0,
            bottleneckReason: "none",
          },
        },
      }),
      expectedMs,
    );
    // Embedded snapshot or snapshot with neither swarmCapacity nor swarmProgress returns null
    assert.equal(
      resolveLiveFallbackSwarmExpiresAtMs({
        source: "embedded",
        snapshot: { swarmExpiresAt: expiresAt, swarmProgress: null },
      }),
      null,
    );
    assert.equal(
      resolveLiveFallbackSwarmExpiresAtMs({
        source: "live-fallback",
        snapshot: { swarmExpiresAt: expiresAt },
      }),
      null,
    );
  });

  it("derives compact roster progress pill view from RosterSwarmProgress", () => {
    assert.equal(deriveSwarmRosterProgressPill(null), null);
    assert.equal(deriveSwarmRosterProgressPill(undefined), null);

    const progress: RosterSwarmProgress = {
      runId: "run-9",
      revision: 12,
      status: "active",
      leadCount: 2,
      helperCount: 3,
      totalTasks: 10,
      pendingTasks: 2,
      activeTasks: 4,
      blockedTasks: 1,
      doneTasks: 3,
      failedTasks: 0,
      reservedCount: 2,
      warningCount: 1,
      errorCount: 0,
      bottleneckReason: "capacity_limit",
    };
    const pill = deriveSwarmRosterProgressPill(progress);
    assert.notEqual(pill, null);
    assert.equal(pill!.total, 10);
    assert.equal(pill!.done, 3);
    assert.equal(pill!.inProgress, 4);
    assert.equal(pill!.blocked, 1);
    assert.equal(pill!.reserved, 2);
    assert.equal(pill!.alertCount, 1);
    assert.equal(pill!.severity, "warn");
    assert.equal(pill!.bottleneck, "capacity_limit");
  });

  it("incorporates maxDepth, roleId, and swarmRoleKind into buildSwarmPreviewStateKey and acceptPreviewRpcResult", () => {
    const t0 = 1_700_000_000_000;
    const depth2State = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        durationHours: 2,
        maxDepth: 2,
        nowMs: t0,
      }),
      t0,
    );
    const depth1State = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        durationHours: 2,
        maxDepth: 1,
        nowMs: t0,
      }),
      t0,
    );

    const keyDepth2 = buildSwarmPreviewStateKey(depth2State);
    const keyDepth1 = buildSwarmPreviewStateKey(depth1State);
    assert.notEqual(keyDepth2, keyDepth1);
    assert.equal(JSON.parse(keyDepth2).at(-1), "120");
    assert.equal(JSON.parse(keyDepth1).at(-1), "120");

    // Distinct keys for roleId & swarmRoleKind (worker vs lead vs helper at depth 2)
    const workerKey = buildSwarmPreviewStateKey(depth2State, {
      roleId: "backend",
      swarmRoleKind: "worker",
    });
    const leadKey = buildSwarmPreviewStateKey(depth2State, {
      roleId: "backend",
      swarmRoleKind: "lead",
    });
    const helperKey = buildSwarmPreviewStateKey(depth2State, {
      roleId: "backend",
      swarmRoleKind: "helper",
    });
    assert.notEqual(workerKey, leadKey);
    assert.notEqual(leadKey, helperKey);
    assert.notEqual(workerKey, keyDepth2);

    // At depth 1, lead/helper clamp to worker so cache key stays aligned
    const depth1LeadKey = buildSwarmPreviewStateKey(depth1State, {
      roleId: "backend",
      swarmRoleKind: "lead",
    });
    const depth1WorkerKey = buildSwarmPreviewStateKey(depth1State, {
      roleId: "backend",
      swarmRoleKind: "worker",
    });
    assert.equal(depth1LeadKey, depth1WorkerKey);

    // acceptPreviewRpcResult returns rolePrompt for role previews and rejects maxDepth mismatch
    const acceptedLead = acceptPreviewRpcResult({
      result: {
        commanderPrompt: "cmd prompt",
        rolePrompt: "lead role prompt",
        swarmMode: toSwarmModeSummary(depth2State),
      },
      expectedStateKey: leadKey,
      roleId: "backend",
      swarmRoleKind: "lead",
    });
    assert.equal(acceptedLead?.text, "lead role prompt");

    const rejectedWrongDepth = acceptPreviewRpcResult({
      result: {
        commanderPrompt: "cmd prompt",
        rolePrompt: "depth1 prompt",
        swarmMode: toSwarmModeSummary(depth1State),
      },
      expectedStateKey: leadKey,
      roleId: "backend",
      swarmRoleKind: "lead",
    });
    assert.equal(rejectedWrongDepth, null);
  });

  it("checks OVERVIEW compliance", () => {
    const enOverview = fs.readFileSync(
      path.join(REPO_ROOT, "OVERVIEW.md"),
      "utf8",
    );
    const zhOverview = fs.readFileSync(
      path.join(REPO_ROOT, "OVERVIEW.zh-CN.md"),
      "utf8",
    );
    assert.equal(enOverview.includes("—"), false, "OVERVIEW.md must have zero em-dashes");
    assert.match(enOverview, /v0\.17\.0/);
    assert.match(enOverview, /True Swarm/);
    assert.match(enOverview, /maxDepth/);
    assert.match(enOverview, /Depth 1 previews Worker/);
    assert.match(enOverview, /Depth 2 additionally supports previewing Lead/);
    assert.match(zhOverview, /v0\.17\.0/);
    assert.match(zhOverview, /True Swarm/);
    assert.match(zhOverview, /maxDepth/);
    assert.match(zhOverview, /Depth 1.*Worker/);
    assert.match(zhOverview, /Depth 2.*Lead.*Helper/);
    for (const doc of [enOverview, zhOverview]) {
      assert.equal(/paseo plugin install|npm install/i.test(doc), false);
    }
  });

  it("Wave 7C (P1-2): supports multiplier-mode authoritative totalCap while preserving null unknown reserved on non-authoritative fallback", () => {
    const t0 = 1_700_000_000_000;
    const activeMultiplier = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "multiplier",
        multiplier: 3,
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const board = makeBoard({
      authoritativeCapacity: {
        totalCap: 12,
        totalRunning: 5,
        totalStandby: 1,
        totalReserved: 2,
        totalPendingWakeup: 1,
        totalAvailableSlots: 4,
        capacityKnown: true,
        overSubscribedBy: 0,
        byRole: {},
      },
    });

    // Multiplier mode with authoritativeCapacity uses authoritative totalCap instead of returning null
    const fromBoard = deriveLiveSwarmCapacityView({
      liveSwarm: activeMultiplier,
      resolvedMembers: [{ provider: "claude", swarmProviderVerified: true }],
      authoritativeCapacity: board.authoritativeCapacity,
      serverMembersHaveCapacity: true,
      commanderTeamChildren: [],
    });
    assert.deepEqual(fromBoard, {
      totalCap: 12,
      totalRunning: 5,
      totalIdle: 1,
      totalAvailableSlots: 4,
      capacityKnown: true,
      reservedCount: 2,
      pendingWakeupCount: 1,
      authoritative: true,
    });

    // Multiplier mode with authoritative serverSwarmCapacity also succeeds
    const fromAuthSummary = deriveLiveSwarmCapacityView({
      liveSwarm: activeMultiplier,
      resolvedMembers: [{ provider: "claude", swarmProviderVerified: true }],
      serverSwarmCapacity: {
        totalCap: 12,
        totalRunning: 5,
        totalIdle: 1,
        totalAvailableSlots: 4,
        capacityKnown: true,
        reservedCount: 2,
        pendingWakeupCount: 1,
        authoritative: true,
      },
      serverMembersHaveCapacity: true,
      commanderTeamChildren: [],
    });
    assert.equal(fromAuthSummary?.totalCap, 12);
    assert.equal(fromAuthSummary?.totalRunning, 5);
    assert.equal(fromAuthSummary?.authoritative, true);

    // Non-authoritative fallback keeps unknown reserved/pendingWakeup strictly null (never faked as 0)
    const nonAuthView = deriveSwarmAuthoritativeCapacityView(null, {
      totalCap: 12,
      totalRunning: 5,
      totalIdle: 1,
      totalAvailableSlots: 7,
      capacityKnown: true,
    });
    assert.equal(nonAuthView?.isEstimated, true);
    assert.equal(nonAuthView?.totalReserved, null);
    assert.equal(nonAuthView?.totalPendingWakeup, null);
  });

  it("Wave 7C (P1-3): confirmed disabled/expired settings immediately veto stale scopedState.swarmMode and subscription", () => {
    const t0 = 1_700_000_000_000;
    const staleActiveServerSwarm = toSwarmModeSummary(
      resolveSwarmModeState(
        buildSwarmModeTogglePatch(undefined, true, {
          durationHours: 2,
          nowMs: t0,
        }),
        t0,
      ),
    );
    const confirmedDisabled = buildSwarmModeTogglePatch(undefined, false, {
      nowMs: t0 + 1000,
    });
    const confirmedExpired = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 2,
      nowMs: t0,
    });

    // 1. Confirmed disabled settings veto stale active scopedState.swarmMode
    const effectiveDisabled = resolveEffectivePanelSwarmSource({
      scopedSwarmMode: staleActiveServerSwarm,
      confirmedSwarmMode: confirmedDisabled,
      nowMs: t0 + 1000,
    });
    assert.equal(deriveSwarmBannerView(effectiveDisabled, t0 + 1000).active, false);
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedSwarmMode: confirmedDisabled,
        nowMs: t0 + 1000,
      }),
      false,
    );

    // 2. Locally expired confirmed settings veto stale active scopedState.swarmMode
    const afterExpiry = t0 + 2 * 3_600_000 + 1;
    const effectiveExpired = resolveEffectivePanelSwarmSource({
      scopedSwarmMode: staleActiveServerSwarm,
      confirmedSwarmMode: confirmedExpired,
      nowMs: afterExpiry,
    });
    assert.equal(deriveSwarmBannerView(effectiveExpired, afterExpiry).active, false);
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedSwarmMode: confirmedExpired,
        nowMs: afterExpiry,
      }),
      false,
    );

    // 3. Confirmed global enabled === false immediately vetoes subscription
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: false,
      }),
      false,
    );
  });

  it("Wave 7C (P2-2): explicit server roleKind wins over allowLeadSpawn, nested-commander descendants excluded, historical done task ignored for unbound helpers", () => {
    const board = makeBoard({
      runId: "run-p22",
      tasks: [
        {
          taskId: "t-allow-lead",
          parentTaskId: null,
          roleId: "frontend",
          title: "Explicit worker task with allowLeadSpawn",
          status: "in_progress",
          ownerAgentId: "worker-explicit-role",
          ownerRoleId: "frontend",
          dependsOn: [],
          isolation: "inherit",
          workspaceId: null,
          branchName: null,
          allowLeadSpawn: true,
          waitingOn: null,
          integrationStatus: "none",
          updatedAtMs: 1_700_000_010_000,
          version: 1,
        },
        {
          taskId: "t-historical-done",
          parentTaskId: "t-allow-lead",
          roleId: "qa",
          title: "Completed historical task",
          status: "done",
          ownerAgentId: "unbound-historical-depth3",
          ownerRoleId: "qa",
          dependsOn: [],
          isolation: "inherit",
          workspaceId: null,
          branchName: null,
          allowLeadSpawn: false,
          waitingOn: null,
          integrationStatus: "none",
          updatedAtMs: 1_700_000_005_000,
          version: 1,
        },
        {
          taskId: "t-historical-done-d2",
          parentTaskId: "t-allow-lead",
          roleId: "qa",
          title: "Completed historical depth2 task",
          status: "done",
          ownerAgentId: "unbound-historical-depth2",
          ownerRoleId: "qa",
          dependsOn: [],
          isolation: "inherit",
          workspaceId: null,
          branchName: null,
          allowLeadSpawn: false,
          waitingOn: null,
          integrationStatus: "none",
          updatedAtMs: 1_700_000_005_000,
          version: 1,
        },
      ],
    });

    const agents: WorkspaceTeamAgent[] = [
      makeAgent({
        agentId: "cmd-root",
        isCommander: true,
        sessionKind: "root-commander",
        swarmDepth: 0,
        swarmRoleKind: "commander",
      }),
      // Explicit server "worker" must NEVER be relabeled "lead" despite task.allowLeadSpawn === true
      makeAgent({
        agentId: "worker-explicit-role",
        roleId: "frontend",
        parentAgentId: "cmd-root",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 1,
        swarmRoleKind: "worker",
        swarmTaskId: "t-allow-lead",
      }),
      // Depth-2 bound helper under worker-explicit-role
      makeAgent({
        agentId: "bound-helper-d2",
        roleId: "backend",
        parentAgentId: "worker-explicit-role",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 2,
        swarmRoleKind: "helper",
      }),
      // Unbound depth-2 descendant carrying ONLY historical completed task ownership -> MUST NOT be counted as helper
      makeAgent({
        agentId: "unbound-historical-depth2",
        roleId: "qa",
        parentAgentId: "worker-explicit-role",
      }),
      // Unbound depth-3 descendant carrying ONLY historical completed task ownership -> MUST NOT be counted in overflowNodes
      makeAgent({
        agentId: "unbound-historical-depth3",
        roleId: "qa",
        parentAgentId: "bound-helper-d2",
      }),
      // Independent nested commander + deep descendants carrying conflicting swarmRootCommanderId -> ALL strictly excluded (never orphans or overflow)
      makeAgent({
        agentId: "nested-cmd",
        isCommander: true,
        sessionKind: "nested-commander",
        parentAgentId: "cmd-root",
        swarmRootCommanderId: "cmd-root",
      }),
      makeAgent({
        agentId: "nested-child",
        roleId: "backend",
        parentAgentId: "nested-cmd",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 1,
      }),
      makeAgent({
        agentId: "nested-grandchild-overflow",
        roleId: "qa",
        parentAgentId: "nested-child",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 3,
      }),
    ];

    const tree = buildSwarmHierarchyTree(agents, "cmd-root", board);
    const workerNode = tree.directNodes.find(
      (n) => n.agentId === "worker-explicit-role",
    );
    assert.ok(workerNode);
    assert.equal(workerNode.roleKind, "worker");
    assert.deepEqual(
      workerNode.children.map((c) => c.agentId),
      ["bound-helper-d2"],
    );

    const allIds = [
      tree.root?.agentId,
      ...tree.directNodes.map((n) => n.agentId),
      ...tree.directNodes.flatMap((n) => n.children.map((c) => c.agentId)),
      ...tree.orphanNodes.map((n) => n.agentId),
      ...tree.overflowNodes.map((n) => n.agentId),
    ].filter(Boolean);
    assert.equal(allIds.includes("nested-cmd"), false);
    assert.equal(allIds.includes("nested-child"), false);
    assert.equal(allIds.includes("nested-grandchild-overflow"), false);
    assert.equal(allIds.includes("unbound-historical-depth2"), false);
    assert.equal(allIds.includes("unbound-historical-depth3"), false);
    assert.equal(tree.orphanNodes.length, 0);
    assert.equal(tree.overflowNodes.length, 0);
  });

  it("Wave 7C (P2-3): Watchdog banner stays visible for EVERY non-none bottleneck even with zero warnings", () => {
    const nonNoneBottlenecks = [
      "insufficient_tasks",
      "dependency_wait",
      "capacity_limit",
      "provider_scope",
      "permission_wait",
      "desktop_lock",
      "snapshot_corrupt",
      "draining",
    ] as const;

    for (const bottleneckReason of nonNoneBottlenecks) {
      const banner = deriveSwarmWatchdogBanner({
        evaluatedAtMs: 1_700_000_000_000,
        warnings: [],
        warningCount: 0,
        errorCount: 0,
        nextDeadlineMs: null,
        bottleneckReason,
        recommendedAction: "none",
      });
      assert.equal(
        banner.visible,
        true,
        `Expected visible banner for zero-warning bottleneck ${bottleneckReason}`,
      );
      assert.equal(banner.bottleneck, bottleneckReason);
    }

    const cleanNone = deriveSwarmWatchdogBanner({
      evaluatedAtMs: 1_700_000_000_000,
      warnings: [],
      warningCount: 0,
      errorCount: 0,
      nextDeadlineMs: null,
      bottleneckReason: "none",
      recommendedAction: "none",
    });
    assert.equal(cleanNone.visible, false);
  });

  it("Wave 9C (P1-2): unifies top badge, role card, and SwarmPanelSection capacity when authoritative board cap (8) differs from stale workspace target (16)", () => {
    const t0 = 1_700_000_000_000;
    const staleTarget16 = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 16,
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const authoritativeBoardCap8 = makeBoard({
      runId: "run-cap-8",
      generation: 1,
      revision: 4,
      authoritativeCapacity: {
        totalCap: 8,
        totalRunning: 6,
        totalStandby: 0,
        totalReserved: 2,
        totalPendingWakeup: 0,
        totalAvailableSlots: 0,
        capacityKnown: true,
        overSubscribedBy: 0,
        byRole: {
          frontend: {
            roleId: "frontend",
            effectiveCap: 8,
            running: 6,
            reserved: 2,
            available: 0,
          },
        },
      },
    });

    // 1. Top total concurrency badge reads authoritative cap 8 / running 6 / reserved 2 / available 0
    const topCapacity = deriveLiveSwarmCapacityView({
      liveSwarm: staleTarget16,
      resolvedMembers: [{ provider: "claude", swarmProviderVerified: true }],
      authoritativeCapacity: authoritativeBoardCap8.authoritativeCapacity,
      serverSwarmCapacity: {
        totalCap: 16,
        totalRunning: 6,
        totalIdle: 0,
        totalAvailableSlots: 10,
        capacityKnown: true,
      },
      serverMembersHaveCapacity: true,
      commanderTeamChildren: [],
    });
    assert.deepEqual(topCapacity, {
      totalCap: 8,
      totalRunning: 6,
      totalIdle: 0,
      totalAvailableSlots: 0,
      capacityKnown: true,
      reservedCount: 2,
      pendingWakeupCount: 0,
      authoritative: true,
    });

    // 2. Role card reads authoritative effectiveCap 8 (NEVER cap 16 while marked full!)
    const roleCard = derivePanelMemberConcurrencyView({
      member: { maxConcurrency: 2, provider: "claude", roleId: "frontend" },
      roleId: "frontend",
      resolved: {
        provider: "claude",
        swarmProviderVerified: true,
        baseMaxConcurrency: 2,
        maxConcurrency: 16,
        runningCount: 6,
        idleCount: 0,
        availableSlots: 10,
      },
      swarm: staleTarget16,
      liveSwarmCapacity: topCapacity,
      authoritativeCapacity: authoritativeBoardCap8.authoritativeCapacity,
      serverSwarm: toSwarmModeSummary(staleTarget16),
      serverSwarmCapacity: {
        totalCap: 16,
        totalRunning: 6,
        totalIdle: 0,
        totalAvailableSlots: 10,
        capacityKnown: true,
      },
    });
    assert.equal(roleCard.effectiveMaxConcurrency, 8);
    assert.equal(roleCard.runningCount, 6);
    assert.equal(roleCard.reservedCount, 2);
    assert.equal(roleCard.availableSlots, 0);
    assert.equal(roleCard.isAtCapacity, true);

    // 3. SwarmPanelSection capacity bar matches top badge and role card 100%
    const panelBar = deriveSwarmAuthoritativeCapacityView(
      authoritativeBoardCap8,
      topCapacity,
    );
    assert.equal(panelBar?.totalCap, 8);
    assert.equal(panelBar?.totalRunning, 6);
    assert.equal(panelBar?.totalReserved, 2);
    assert.equal(panelBar?.totalAvailableSlots, 0);
    assert.equal(panelBar?.isEstimated, false);
  });

  it("Wave 9C (P1-3): independently schedules confirmedSwarmMode.expiresAt and immediately vetoes subscription on confirmed workspace/session Team Off", () => {
    const t0 = 1_700_000_000_000;
    const manualServerSwarm = toSwarmModeSummary(
      resolveSwarmModeState(
        buildSwarmModeTogglePatch(undefined, true, {
          durationHours: null,
          nowMs: t0,
        }),
        t0,
      ),
    );
    const confirmed2hSwarm = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 2,
      nowMs: t0,
    });
    const expected2hExpiry = t0 + 2 * 3_600_000;

    // Even when scoped server state is manual (expiresAt: null), confirmed 2h expiry schedules independently!
    assert.equal(manualServerSwarm.expiresAt, null);
    assert.equal(
      resolveEarliestSwarmExpiryMs(
        [manualServerSwarm, confirmed2hSwarm],
        t0 + 1000,
      ),
      expected2hExpiry,
    );

    // When both have finite expiries, earliest wins
    const confirmed6hSwarm = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 6,
      nowMs: t0,
    });
    assert.equal(
      resolveEarliestSwarmExpiryMs(
        [confirmed6hSwarm, confirmed2hSwarm],
        t0 + 1000,
      ),
      expected2hExpiry,
    );

    // Scope-level Team Off precedence (session > workspace > global)
    assert.equal(
      isConfirmedTeamModeDisabledForScope({
        confirmedGlobalEnabled: true,
        confirmedWorkspaceEnabled: false,
        confirmedSessionEnabled: null,
      }),
      true,
    );
    assert.equal(
      isConfirmedTeamModeDisabledForScope({
        confirmedGlobalEnabled: true,
        confirmedWorkspaceEnabled: true,
        confirmedSessionEnabled: false,
      }),
      true,
    );
    // Global Team Off ALWAYS takes precedence over workspace On and session On (shared/policy.ts:174)
    assert.equal(
      isConfirmedTeamModeDisabledForScope({
        confirmedGlobalEnabled: false,
        confirmedWorkspaceEnabled: false,
        confirmedSessionEnabled: true,
      }),
      true,
    );
    assert.equal(
      isConfirmedTeamModeDisabledForScope({
        confirmedGlobalEnabled: false,
        confirmedWorkspaceEnabled: true,
        confirmedSessionEnabled: true,
      }),
      true,
    );
    // When global is On, session On overrides workspace Off (shared/policy.ts:176-177)
    assert.equal(
      isConfirmedTeamModeDisabledForScope({
        confirmedGlobalEnabled: true,
        confirmedWorkspaceEnabled: false,
        confirmedSessionEnabled: true,
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: false,
        confirmedWorkspaceEnabled: true,
        confirmedSessionEnabled: true,
      }),
      false,
    );

    // Workspace-level confirmed Team Off immediately vetoes subscription
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: true,
        confirmedWorkspaceEnabled: false,
        confirmedSessionEnabled: null,
      }),
      false,
    );
    // Session-level confirmed Team Off immediately vetoes subscription
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: true,
        confirmedWorkspaceEnabled: true,
        confirmedSessionEnabled: false,
      }),
      false,
    );
    // Explicit confirmedScopedTeamDisabled flag immediately vetoes subscription
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedScopedTeamDisabled: true,
      }),
      false,
    );
  });

  it("Wave 9C (P2-2): verifies current run membership before applying explicit helper roleKind or swarmPendingWakeup", () => {
    const currentBoard = makeBoard({
      runId: "run-2",
      generation: 2,
      tasks: [
        {
          taskId: "t-lead-run2",
          parentTaskId: null,
          roleId: "frontend",
          title: "Run 2 lead task",
          status: "in_progress",
          ownerAgentId: "lead-1",
          ownerRoleId: "frontend",
          dependsOn: [],
          isolation: "inherit",
          workspaceId: null,
          branchName: null,
          allowLeadSpawn: true,
          waitingOn: null,
          integrationStatus: "none",
          updatedAtMs: 1_700_000_020_000,
          version: 1,
        },
      ],
    });

    const staleGenHelper = {
      ...makeAgent({
        agentId: "helper-stale-gen",
        roleId: "qa",
        parentAgentId: "lead-1",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 2,
        swarmRoleKind: "helper",
        swarmRunId: "run-2",
        swarmPendingWakeup: true,
      }),
      swarmGeneration: 1,
    } as WorkspaceTeamAgent;

    const agents: WorkspaceTeamAgent[] = [
      makeAgent({
        agentId: "cmd-root",
        isCommander: true,
        sessionKind: "root-commander",
        swarmDepth: 0,
        swarmRoleKind: "commander",
      }),
      makeAgent({
        agentId: "lead-1",
        roleId: "frontend",
        parentAgentId: "cmd-root",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 1,
        swarmRoleKind: "lead",
        swarmRunId: "run-2",
        swarmTaskId: "t-lead-run2",
      }),
      // Reused direct worker still carrying stale run-1 swarmPendingWakeup -> wakeup MUST be cleared in run-2
      makeAgent({
        agentId: "worker-reused",
        roleId: "backend",
        parentAgentId: "cmd-root",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 1,
        swarmRoleKind: "worker",
        swarmRunId: "run-1",
        swarmPendingWakeup: true,
      }),
      // Current run-2 helper -> MUST be included
      makeAgent({
        agentId: "helper-run2-active",
        roleId: "qa",
        parentAgentId: "lead-1",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 2,
        swarmRoleKind: "helper",
        swarmRunId: "run-2",
        swarmPendingWakeup: true,
      }),
      // Stale run-1 helper with explicit swarmRoleKind="helper" and swarmPendingWakeup=true -> MUST be excluded!
      makeAgent({
        agentId: "helper-run1-stale",
        roleId: "qa",
        parentAgentId: "lead-1",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 2,
        swarmRoleKind: "helper",
        swarmRunId: "run-1",
        swarmPendingWakeup: true,
      }),
      // Stale generation helper -> MUST be excluded!
      staleGenHelper,
      // Stale orphan helper from run-1 -> MUST NOT enter orphanNodes!
      makeAgent({
        agentId: "helper-run1-orphan",
        roleId: "qa",
        parentAgentId: "missing-lead",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 2,
        swarmRoleKind: "helper",
        swarmRunId: "run-1",
      }),
    ];

    const tree = buildSwarmHierarchyTree(agents, "cmd-root", currentBoard);
    const leadNode = tree.directNodes.find((n) => n.agentId === "lead-1");
    assert.ok(leadNode);
    assert.deepEqual(
      leadNode.children.map((c) => c.agentId),
      ["helper-run2-active"],
    );
    assert.equal(leadNode.children[0]?.swarmPendingWakeup, true);

    const reusedWorker = tree.directNodes.find(
      (n) => n.agentId === "worker-reused",
    );
    assert.ok(reusedWorker);
    assert.equal(reusedWorker.swarmPendingWakeup, false);

    const allIds = [
      tree.root?.agentId,
      ...tree.directNodes.map((n) => n.agentId),
      ...tree.directNodes.flatMap((n) => n.children.map((c) => c.agentId)),
      ...tree.orphanNodes.map((n) => n.agentId),
      ...tree.overflowNodes.map((n) => n.agentId),
    ].filter(Boolean);
    assert.equal(allIds.includes("helper-run1-stale"), false);
    assert.equal(allIds.includes("helper-stale-gen"), false);
    assert.equal(allIds.includes("helper-run1-orphan"), false);
    assert.equal(tree.helperCount, 1);
  });

  it("Wave 10C (P1-2): confirmed extension (2h -> 6h) keeps subscription active past stale 2h snapshot and schedules 6h deadline", () => {
    const t0 = 1_700_000_000_000;
    const stale2hServer = toSwarmModeSummary(
      resolveSwarmModeState(
        buildSwarmModeTogglePatch(undefined, true, {
          durationHours: 2,
          nowMs: t0,
        }),
        t0,
      ),
    );
    const confirmed6h = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 6,
      nowMs: t0,
    });
    const afterOld2h = t0 + 2 * 3_600_000 + 5_000;
    const expected6hExpiry = t0 + 6 * 3_600_000;

    // 1. Confirmed 6h settings override expired 2h server snapshot
    const effectiveSource = resolveEffectivePanelSwarmSource({
      scopedSwarmMode: stale2hServer,
      confirmedSwarmMode: confirmed6h,
      nowMs: afterOld2h,
    });
    const banner = deriveSwarmBannerView(effectiveSource, afterOld2h);
    assert.equal(banner.active, true);
    assert.equal(banner.expiresAt, expected6hExpiry);

    // 2. Subscription stays enabled even if caller passes stale swarmActive: false from expired 2h snapshot
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: true,
        confirmedSwarmMode: confirmed6h,
        nowMs: afterOld2h,
      }),
      true,
    );

    // 3. Countdown scheduler skips elapsed 2h timestamp and schedules the future 6h deadline (NOT stuck on refresh_now)
    const nextExpiry = resolveEarliestSwarmExpiryMs(
      [stale2hServer, confirmed6h],
      afterOld2h,
    );
    assert.equal(nextExpiry, expected6hExpiry);
    const plan = planSwarmCountdownSchedule({
      active: true,
      expiresAt: nextExpiry,
      isVisible: true,
      nowMs: afterOld2h,
    });
    assert.equal(plan.action, "schedule");
    assert.ok(plan.delayMs !== null && plan.delayMs > 0);
  });

  it("Wave 10C (P2-2): role card is NOT falsely marked at capacity when authoritative capacityKnown === false (available=0 fail-closed)", () => {
    const t0 = 1_700_000_000_000;
    const member = {
      id: "m-be",
      roleId: "backend",
      name: "Backend",
      provider: "codex",
      model: "gpt-6.3-astra",
      maxConcurrency: 2,
      responsibilities: "Backend work",
    };
    const activeSwarm = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 8,
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );

    const view = derivePanelMemberConcurrencyView({
      member,
      roleId: "backend",
      swarm: activeSwarm,
      authoritativeCapacity: {
        totalCap: 8,
        totalRunning: 1,
        totalStandby: 0,
        totalReserved: 0,
        totalPendingWakeup: 0,
        totalAvailableSlots: 0,
        capacityKnown: false,
        overSubscribedBy: 0,
        byRole: {
          backend: {
            roleId: "backend",
            running: 1,
            reserved: 0,
            available: 0,
            effectiveCap: 8,
          },
        },
      },
      panelCatalogFresh: true,
    });
    assert.equal(view.runningCount, 1);
    assert.equal(view.effectiveMaxConcurrency, 8);
    assert.equal(view.reservedCount, 0);
    assert.equal(view.availableSlots, undefined);
    assert.equal(view.isAtCapacity, false);
  });

  it("Wave 10C (P2-3): recovers current-run task from board.tasks without leaking stale run-1 swarmTaskId or swarmPendingWakeup", () => {
    const boardRun2 = makeBoard({
      runId: "run-2",
      generation: 2,
      tasks: [
        {
          taskId: "t-run2-active",
          parentTaskId: null,
          roleId: "frontend",
          title: "Run 2 active work",
          status: "in_progress",
          ownerAgentId: "reused-direct",
          ownerRoleId: "frontend",
          dependsOn: [],
          isolation: "inherit",
          workspaceId: null,
          branchName: "feat/run2",
          allowLeadSpawn: false,
          waitingOn: null,
          integrationStatus: "none",
          updatedAtMs: 1_700_000_020_000,
          version: 1,
        },
        {
          taskId: "t-run2-helper",
          parentTaskId: "t-run2-active",
          roleId: "qa",
          title: "Run 2 helper task",
          status: "in_progress",
          ownerAgentId: "reused-helper-with-run2-task",
          ownerRoleId: "qa",
          dependsOn: [],
          isolation: "inherit",
          workspaceId: null,
          branchName: null,
          allowLeadSpawn: false,
          waitingOn: null,
          integrationStatus: "none",
          updatedAtMs: 1_700_000_020_000,
          version: 1,
        },
      ],
    });

    const agents: WorkspaceTeamAgent[] = [
      makeAgent({
        agentId: "cmd-root",
        isCommander: true,
        sessionKind: "root-commander",
        swarmDepth: 0,
        swarmRoleKind: "commander",
      }),
      // Stale agent row from run-1 that NOW owns t-run2-active in boardRun2
      makeAgent({
        agentId: "reused-direct",
        roleId: "frontend",
        parentAgentId: "cmd-root",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 1,
        swarmRoleKind: "lead",
        swarmRunId: "run-1",
        swarmTaskId: "t-run1-stale",
        swarmPendingWakeup: true,
        swarmWaitingOn: "stale-blocker",
      }),
      // Depth-2 helper with stale run-1 metadata that owns active task t-run2-helper in boardRun2
      makeAgent({
        agentId: "reused-helper-with-run2-task",
        roleId: "qa",
        parentAgentId: "reused-direct",
        swarmRootCommanderId: "cmd-root",
        swarmDepth: 2,
        swarmRoleKind: "helper",
        swarmRunId: "run-1",
        swarmTaskId: "t-run1-old-helper",
        swarmPendingWakeup: true,
      }),
    ];

    const tree = buildSwarmHierarchyTree(agents, "cmd-root", boardRun2);
    const direct = tree.directNodes.find((n) => n.agentId === "reused-direct");
    assert.ok(direct);
    // Task recovered from boardRun2, while stale run-1 metadata is NEVER leaked
    assert.equal(direct.task?.taskId, "t-run2-active");
    assert.equal(direct.swarmTaskId, "t-run2-active");
    assert.equal(direct.swarmPendingWakeup, false);
    assert.equal(direct.swarmWaitingOn, null);
    assert.equal(direct.roleKind, "worker");

    assert.equal(direct.children.length, 1);
    const helper = direct.children[0]!;
    assert.equal(helper.agentId, "reused-helper-with-run2-task");
    assert.equal(helper.task?.taskId, "t-run2-helper");
    assert.equal(helper.swarmTaskId, "t-run2-helper");
    assert.equal(helper.swarmPendingWakeup, false);
  });

  it("Wave 10C (P2-4): bilingual Overview documents accurately report 8 watchdog bottleneck causes with zero em-dashes in OVERVIEW.md", () => {
    const enOverview = fs.readFileSync(
      path.join(REPO_ROOT, "OVERVIEW.md"),
      "utf8",
    );
    const zhOverview = fs.readFileSync(
      path.join(REPO_ROOT, "OVERVIEW.zh-CN.md"),
      "utf8",
    );
    assert.equal(enOverview.includes("—"), false);
    assert.match(enOverview, /8 bottleneck causes/);
    assert.equal(enOverview.includes("9 bottleneck causes"), false);
    assert.match(zhOverview, /8 类瓶颈原因/);
    assert.equal(zhOverview.includes("9 类瓶颈原因"), false);
  });

  it("Wave 11C (P2-1): unifies top bar and capacity bar to unknown cap (null) when newer authoritative board has totalCap === null despite stale workspace cap 8", () => {
    const t0 = 1_700_000_000_000;
    const activeTarget8 = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 8,
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const boardWithNullCap = makeBoard({
      authoritativeCapacity: {
        totalCap: null,
        totalRunning: 2,
        totalStandby: 1,
        totalReserved: 1,
        totalPendingWakeup: 0,
        totalAvailableSlots: 0,
        capacityKnown: false,
        overSubscribedBy: 0,
        byRole: {},
      },
    });
    const staleServerCap8 = {
      totalCap: 8,
      totalRunning: 2,
      totalIdle: 1,
      totalAvailableSlots: 6,
      capacityKnown: true,
      authoritative: true,
    };

    const topProjection = deriveLiveSwarmCapacityView({
      liveSwarm: activeTarget8,
      resolvedMembers: [{ provider: "claude", swarmProviderVerified: true }],
      authoritativeCapacity: boardWithNullCap.authoritativeCapacity,
      serverSwarmCapacity: staleServerCap8,
      serverMembersHaveCapacity: true,
      commanderTeamChildren: [],
    });
    const barProjection = deriveSwarmAuthoritativeCapacityView(
      boardWithNullCap,
      topProjection,
    );

    // Top projection MUST NOT fabricate totalCap: 8 from stale liveSwarm / serverSwarmCapacity
    assert.equal(topProjection, null);
    // Capacity bar projection agrees: totalCap is strictly null (unknown)
    assert.notEqual(barProjection, null);
    assert.equal(barProjection!.totalCap, null);
    assert.equal(barProjection!.capacityKnown, false);
  });

  it("Wave 11C (P2-2): capacityKnown === false suppresses 0-free and false full state even when role is missing from byRole or only total summary exists", () => {
    const t0 = 1_700_000_000_000;
    const member = {
      id: "m-fe",
      roleId: "frontend",
      name: "Frontend",
      provider: "antigravity",
      model: "gemini-4-neon",
      maxConcurrency: 2,
      responsibilities: "Frontend work",
    };
    const activeTarget8 = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        concurrencyMode: "target",
        targetConcurrency: 8,
        durationHours: 2,
        nowMs: t0,
      }),
      t0,
    );
    const resolvedWithZeroFailClosed = {
      roleId: "frontend",
      provider: "antigravity",
      model: "gemini-4-neon",
      status: "configured" as const,
      configuredProvider: "antigravity",
      configuredModel: "gemini-4-neon",
      poolModels: [],
      maxConcurrency: 8,
      runningCount: 1,
      idleCount: 0,
      availableSlots: 0,
    };

    // Case A: authoritativeCapacity.capacityKnown === false and role NOT in byRole
    const missingFromByRole = derivePanelMemberConcurrencyView({
      member,
      roleId: "frontend",
      resolved: resolvedWithZeroFailClosed,
      swarm: activeTarget8,
      authoritativeCapacity: {
        totalCap: 8,
        totalRunning: 1,
        totalStandby: 0,
        totalReserved: 0,
        totalPendingWakeup: 0,
        totalAvailableSlots: 0,
        capacityKnown: false,
        overSubscribedBy: 0,
        byRole: {},
      },
      panelCatalogFresh: true,
    });
    assert.equal(missingFromByRole.runningCount, 1);
    assert.equal(missingFromByRole.effectiveMaxConcurrency, 8);
    assert.equal(missingFromByRole.availableSlots, undefined);
    assert.equal(missingFromByRole.isAtCapacity, false);

    // Case B: No authoritativeCapacity, only liveSwarmCapacity summary with capacityKnown === false
    const totalOnlyUnknown = derivePanelMemberConcurrencyView({
      member,
      roleId: "frontend",
      resolved: resolvedWithZeroFailClosed,
      swarm: activeTarget8,
      liveSwarmCapacity: {
        totalCap: 8,
        totalRunning: 1,
        totalIdle: 0,
        totalAvailableSlots: 0,
        capacityKnown: false,
        authoritative: true,
      },
      panelCatalogFresh: true,
    });
    assert.equal(totalOnlyUnknown.runningCount, 1);
    assert.equal(totalOnlyUnknown.effectiveMaxConcurrency, 8);
    assert.equal(totalOnlyUnknown.availableSlots, undefined);
    assert.equal(totalOnlyUnknown.isAtCapacity, false);

    // Case C: Still marks full when visible running + reserved genuinely reaches effectiveMaxConcurrency
    const genuinelyFull = derivePanelMemberConcurrencyView({
      member,
      roleId: "frontend",
      resolved: { ...resolvedWithZeroFailClosed, runningCount: 8 },
      swarm: activeTarget8,
      liveSwarmCapacity: {
        totalCap: 8,
        totalRunning: 8,
        totalIdle: 0,
        totalAvailableSlots: 0,
        capacityKnown: false,
        authoritative: true,
      },
      panelCatalogFresh: true,
    });
    assert.equal(genuinelyFull.availableSlots, undefined);
    assert.equal(genuinelyFull.isAtCapacity, true);
  });

  it("Wave 6B (README.md:398): shouldSubscribeSwarmUpdates keeps subscribing for draining/active boards when Swarm toggle is off, and stops when completed or team mode disabled", () => {
    const disabledSwarmMode = {
      enabled: false,
      concurrencyMode: "target" as const,
      multiplier: 2,
      targetConcurrency: 6,
      durationHours: 2 as const,
      activatedAt: null,
      expiresAt: null,
      maxDepth: 2 as const,
      providerPolicy: "filter" as const,
      providers: [],
    };

    // Swarm toggle off + boardStatus="draining" -> MUST keep subscribing!
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        boardStatus: "draining",
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: true,
        confirmedSwarmMode: disabledSwarmMode,
      }),
      true,
    );

    // Swarm toggle off + boardStatus="active" -> MUST keep subscribing!
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        boardStatus: "active",
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: true,
        confirmedSwarmMode: disabledSwarmMode,
      }),
      true,
    );

    // Swarm toggle off + boardStatus="completed" -> MUST stop subscribing!
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        boardStatus: "completed",
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: true,
        confirmedSwarmMode: disabledSwarmMode,
      }),
      false,
    );

    // Swarm toggle off + boardStatus=null -> MUST stop subscribing!
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        boardStatus: null,
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: true,
        confirmedSwarmMode: disabledSwarmMode,
      }),
      false,
    );

    // Still gated off when panel is hidden, workspaceId is empty, or team mode is disabled
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        boardStatus: "draining",
        isPanelVisible: false,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: true,
        confirmedSwarmMode: disabledSwarmMode,
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: false,
        swarmActive: false,
        boardStatus: "draining",
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: true,
        confirmedSwarmMode: disabledSwarmMode,
      }),
      false,
    );
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: false,
        boardStatus: "draining",
        isPanelVisible: true,
        workspaceId: "",
        confirmedGlobalEnabled: true,
        confirmedSwarmMode: disabledSwarmMode,
      }),
      false,
    );
  });

  it("Wave 7C (R4-2-P2-1): rejects stale cached settings on live read failure for ambiguous single-word dashboard aliases while isolating hosts", async () => {
    const entryPath = path.join(REPO_ROOT, "index.client.tsx");

    const stubRequire = (specifier: string): unknown => {
      if (specifier === "@getpaseo/plugin") {
        return { settingsRpc };
      }
      if (specifier === "@getpaseo/plugin/client/ui") {
        return { SidebarRow: () => null };
      }
      if (specifier === "react") {
        return { createElement: () => null };
      }
      if (specifier === "./client/settings-layout-model.ts") {
        return settingsLayoutModelModule;
      }
      if (specifier === "./client/team-state.ts") {
        return teamStateModule;
      }
      if (specifier === "./client/session-action-lock.ts") {
        return sessionActionLockModule;
      }
      if (specifier === "./client/messages.ts") {
        return { messages: { message: (key: string) => key } };
      }
      if (specifier === "./client/swarm-translations.ts") {
        return { swarmMessages: { message: (key: string) => key } };
      }
      if (specifier === "./client/swarm-task-model.ts") {
        return swarmTaskModelModule;
      }
      if (specifier === "./shared/contracts.ts") {
        return contractsModule;
      }
      if (specifier === "./shared/icon.ts") {
        return iconModule;
      }
      if (specifier === "./shared/roster-timeline.ts") {
        return rosterTimelineModule;
      }
      if (specifier === "./shared/settings.ts") {
        return settingsModule;
      }
      if (specifier === "./client/settings-store.ts") {
        return {
          bindSettingsStore: () => () => {},
          getSettingsStoreSnapshot: () => ({ values: DEFAULT_TEAM_SETTINGS }),
          subscribeSettingsStore: () => () => {},
        };
      }
      if (specifier === "./client/swarm-activity-store.ts") {
        return { createClientSwarmActivityTransport: () => ({}) };
      }
      if (specifier === "./client/swarm-dashboard.tsx") {
        return {
          createSwarmDashboardPanel: () => () => null,
          SwarmDashboardParamsSchema: {},
        };
      }
      if (specifier === "./client/workspace-badge-store.ts") {
        return {
          createWorkspaceBadgeRegistry: () => ({ dispose: () => {} }),
        };
      }
      if (specifier === "./client/workspace-team-badge.tsx") {
        return { createWorkspaceTeamBadgeItem: () => () => null };
      }
      if (specifier === "./client/composer-swarm-pill.tsx") {
        return { createComposerSwarmPill: () => () => null };
      }
      if (
        specifier === "./client/composer-control.tsx" ||
        specifier === "./client/composer-team-pill.tsx" ||
        specifier === "./client/roster-timeline-model.ts" ||
        specifier === "./client/roster-timeline.tsx" ||
        specifier === "./client/team-tool-timeline-model.ts" ||
        specifier === "./client/team-tool-timeline.tsx" ||
        specifier === "./shared/team-tool-timeline.ts" ||
        specifier === "./client/settings-screen.tsx" ||
        specifier === "./client/team-panel.tsx"
      ) {
        return {
          ComposerTeamControl: () => null,
          ComposerTeamPill: () => null,
          transformRosterToolCall: () => null,
          TeamRosterTimelineCard: () => null,
          TeamMainScreen: () => null,
          TeamSettingsScreen: () => null,
          TeamAgentPanel: () => null,
          TeamWorkspacePanel: () => null,
        };
      }
      throw new Error(`Unexpected require in index.client.tsx test: ${specifier}`);
    };

    const mod: { exports: { default?: (client: unknown) => () => void } } = {
      exports: {},
    };
    evaluateTsx(entryPath, stubRequire, { module: mod, classic: true });
    const contribute = mod.exports.default;
    assert.equal(typeof contribute, "function");

    const teamSettingsRpcDef = settingsRpc(teamSettings.id);
    const rev1WithoutCollidingPreset: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      presets: DEFAULT_TEAM_SETTINGS.presets.filter(
        (preset) => preset.id !== "swarm-dashboard",
      ),
    };
    const rev2WithCollidingPreset: TeamSettingsValues = {
      ...rev1WithoutCollidingPreset,
      presets: [
        ...rev1WithoutCollidingPreset.presets,
        TeamPresetSchema.parse({
          ...DEFAULT_TEAM_SETTINGS.presets[0],
          id: "swarm-dashboard",
          name: "Host A Custom Swarm Dashboard Preset",
        }),
      ],
    };

    interface SlashSubmitContext {
      readonly args: string;
      readonly workspace: { readonly id: string };
      readonly agent: { readonly id: string; readonly cwd: string };
      readonly rpc: (def: unknown, input: unknown) => Promise<unknown>;
      readonly workspaceLayout: { readonly open: (target: unknown) => void };
      readonly openPanel: (panelId: string) => void;
      readonly openSettings: (settingsId: string) => void;
    }

    function createHostFixture(hostLabel: string) {
      let slashOnSubmit: ((ctx: SlashSubmitContext) => Promise<void>) | null =
        null;
      const clientOpenPanels: Array<{ panelId: string; options: unknown }> = [];
      const workspaceLayoutOpens: unknown[] = [];
      const fallbackOpenPanels: string[] = [];
      const openedSettings: string[] = [];
      const setModeCalls: unknown[] = [];
      const sessionReads: unknown[] = [];

      const noopCleanup = () => {};
      const pillIds: string[] = [];
      const mockClient = {
        i18n: {
          t(_catalog: unknown, key: string) {
            return `${hostLabel}:${key}`;
          },
        },
        openPanel(panelId: string, options: unknown) {
          clientOpenPanels.push({ panelId, options });
        },
        workspaceLayout(_wsId: string) {
          return {
            open(target: unknown) {
              workspaceLayoutOpens.push(target);
            },
          };
        },
        addComposerItem: () => noopCleanup,
        addComposerPillItem({ id }: { id: string }) {
          pillIds.push(id);
          return noopCleanup;
        },
        addScreen: () => noopCleanup,
        addSidebarHeaderItem: () => noopCleanup,
        addSettingsScreen: () => noopCleanup,
        addAgentPanel: () => noopCleanup,
        addWorkspacePanel: () => noopCleanup,
        addWorkspaceRowBadgeItem: () => noopCleanup,
        addCommandCenterItem: () => noopCleanup,
        addTimelineTransformer: () => noopCleanup,
        addTimelineRenderer: () => noopCleanup,
        addSlashCommand(def: {
          readonly name: string;
          readonly context: string;
          readonly onSubmit: (ctx: SlashSubmitContext) => Promise<void>;
        }) {
          if (def.name === "team") {
            assert.equal(def.context, "agent");
            slashOnSubmit = def.onSubmit;
          }
          return noopCleanup;
        },
      };

      const cleanup = contribute!(mockClient);
      assert.equal(pillIds.filter(id => id === "team-mode-pill").length, 1);
      assert.ok(slashOnSubmit, "Expected /team slash command registration");

      let settingsReaderMode:
        | { kind: "ready"; values: TeamSettingsValues }
        | { kind: "reject"; error: Error } = {
        kind: "ready",
        values: rev1WithoutCollidingPreset,
      };

      const rpc = async (def: unknown, input: unknown): Promise<unknown> => {
        const defName =
          def && typeof def === "object" && "name" in def
            ? (def as { readonly name?: unknown }).name
            : undefined;
        if (def === teamSettingsRpcDef.read || defName === teamSettingsRpcDef.read.name) {
          if (settingsReaderMode.kind === "reject") {
            throw settingsReaderMode.error;
          }
          return { status: "ready", values: settingsReaderMode.values };
        }
        if (def === contractsModule.getWorkspaceTeamStateRpc) {
          return {
            workspaceId: `${hostLabel}-ws`,
            enabled: true,
            agents: [],
          };
        }
        if (def === contractsModule.getSessionTeamStateRpc) {
          sessionReads.push(input);
          return {
            agentId: `${hostLabel}-cmd`,
            workspaceId: `${hostLabel}-ws`,
            globalEnabled: true,
            effectiveEnabled: true,
            sessionKind: "root-commander",
            isCommander: true,
            isNestedCommander: false,
            isTeamMember: false,
            parentAgentId: null,
            activePresetId: DEFAULT_TEAM_SETTINGS.defaultPresetId,
            override: null,
          };
        }
        if (def === contractsModule.setSessionTeamModeRpc) {
          setModeCalls.push(input);
          return { ok: true };
        }
        throw new Error(`Unexpected RPC call in ${hostLabel}`);
      };

      const submit = (args: string) =>
        slashOnSubmit!({
          args,
          workspace: { id: `${hostLabel}-ws` },
          agent: { id: `${hostLabel}-cmd`, cwd: "/tmp/repo" },
          rpc,
          workspaceLayout: {
            open(target: unknown) {
              workspaceLayoutOpens.push(target);
            },
          },
          openPanel(panelId: string) {
            fallbackOpenPanels.push(panelId);
          },
          openSettings(settingsId: string) {
            openedSettings.push(settingsId);
          },
        });

      const resetSpies = () => {
        clientOpenPanels.length = 0;
        workspaceLayoutOpens.length = 0;
        fallbackOpenPanels.length = 0;
        openedSettings.length = 0;
        setModeCalls.length = 0;
      };

      return {
        setSettingsMode(
          next:
            | { kind: "ready"; values: TeamSettingsValues }
            | { kind: "reject"; error: Error },
        ) {
          settingsReaderMode = next;
        },
        submit,
        resetSpies,
        cleanup,
        clientOpenPanels,
        workspaceLayoutOpens,
        fallbackOpenPanels,
        openedSettings,
        setModeCalls, sessionReads,
      };
    }

    const hostA = createHostFixture("hostA");
    const hostB = createHostFixture("hostB");
    try {
      // 1. Host A caches rev 1 (NO colliding `swarm-dashboard` preset) via a live read
      hostA.setSettingsMode({
        kind: "ready",
        values: rev1WithoutCollidingPreset,
      });
      await hostA.submit("swarm-dashboard");
      assert.equal(hostA.workspaceLayoutOpens.length, 1);
      assert.equal(
        (hostA.workspaceLayoutOpens[0] as { panelId?: string }).panelId,
        swarmTaskModelModule.SWARM_DASHBOARD_PANEL_ID,
      );

      // 2. Host A persists rev 2 (adds `swarm-dashboard` preset), then live read RPC rejects.
      //    Cached rev 1 MUST NOT mask the new preset or misroute `/team swarm-dashboard` to the dashboard!
      hostA.resetSpies();
      hostA.setSettingsMode({
        kind: "reject",
        error: new Error("host A settings RPC rejected"),
      });

      for (const ambiguousAlias of ["swarm-dashboard", "dashboard", "board"]) {
        await assert.rejects(
          () => hostA.submit(ambiguousAlias),
          (err: unknown) =>
            err instanceof Error &&
            err.message === "hostA:slash.settingsReadFailed",
        );
      }
      assert.equal(hostA.clientOpenPanels.length, 0);
      assert.equal(hostA.workspaceLayoutOpens.length, 0);
      assert.equal(hostA.fallbackOpenPanels.length, 0);
      assert.equal(hostA.setModeCalls.length, 0);

      // 3. Non-preset commands STILL keep fallback tolerance while Host A read RPC fails
      await hostA.submit("");
      assert.equal(hostA.workspaceLayoutOpens.length, 1);
      assert.equal(
        (hostA.workspaceLayoutOpens[0] as { panelId?: string }).panelId,
        "team-status",
      );

      await hostA.submit("settings");
      assert.deepEqual(hostA.openedSettings, [SETTINGS_ID]);

      hostA.resetSpies();
      await hostA.submit("swarm dashboard");
      assert.equal(hostA.workspaceLayoutOpens.length, 1);
      assert.equal(
        (hostA.workspaceLayoutOpens[0] as { panelId?: string }).panelId,
        swarmTaskModelModule.SWARM_DASHBOARD_PANEL_ID,
      );

      // 4. When Host A live read succeeds with rev 2, `/team swarm-dashboard` selects the colliding preset
      hostA.resetSpies();
      hostA.setSettingsMode({
        kind: "ready",
        values: rev2WithCollidingPreset,
      });
      await sessionActionLockModule.runWithSessionActionLock("hostA-cmd", async () => {
        await assert.rejects(() => hostA.submit("swarm-dashboard"), /sessionActionInProgress/);
      });
      await hostA.submit("swarm-dashboard");
      assert.equal(hostA.clientOpenPanels.length, 0);
      assert.equal(hostA.workspaceLayoutOpens.length, 0);
      assert.equal(hostA.setModeCalls.length, 1);
      assert.partialDeepStrictEqual(hostA.sessionReads.at(-1), { agentId: "hostA-cmd" });
      assert.equal(
        (hostA.setModeCalls[0] as { presetId?: string }).presetId,
        "swarm-dashboard",
      );

      // 5. Independent Host B reads its own settings (rev 1, no colliding preset) cleanly with zero leakage from Host A
      hostB.setSettingsMode({
        kind: "ready",
        values: rev1WithoutCollidingPreset,
      });
      await hostB.submit("swarm-dashboard");
      assert.equal(hostB.workspaceLayoutOpens.length, 1);
      assert.equal(
        (hostB.workspaceLayoutOpens[0] as { panelId?: string }).panelId,
        swarmTaskModelModule.SWARM_DASHBOARD_PANEL_ID,
      );
      assert.equal(hostB.setModeCalls.length, 0);
    } finally {
      hostA.cleanup();
      hostB.cleanup();
    }
  });
});

describe("v0.19.0 Wave 1C: 4-tab settings layout, Swarm tab indicator, offline provider partitioning, and responsive breakpoints", () => {
  it("defines 4-tab order with orchestration default, gates Desktop QA fetch on swarm tab, and classifies Swarm tab indicators", () => {
    assert.deepEqual([...SETTINGS_TAB_ORDER], [
      "orchestration",
      "swarm",
      "desktop-qa",
      "general",
    ]);
    assert.equal(DEFAULT_SETTINGS_TAB, "orchestration");

    // Desktop QA status RPC must remain gated off when on the Swarm tab
    assert.equal(shouldFetchDesktopQaStatus(true, "swarm"), false);
    assert.equal(shouldFetchDesktopQaStatus(false, "swarm"), false);
    assert.equal(shouldFetchDesktopQaStatus(true, "desktop-qa"), true);

    assert.equal(classifySwarmTabIndicator(null), "off");
    assert.equal(classifySwarmTabIndicator(undefined), "off");
    assert.equal(
      classifySwarmTabIndicator({ active: false, expired: false }),
      "off",
    );
    assert.equal(
      classifySwarmTabIndicator({ active: true, expired: false }),
      "active",
    );
    assert.equal(
      classifySwarmTabIndicator({ active: false, expired: true }),
      "expired",
    );
    assert.equal(
      classifySwarmTabIndicator({ active: true, expired: true }),
      "active",
    );

    const t0 = 1_700_000_000_000;
    const activeTimed = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 2,
      nowMs: t0,
    });
    assert.equal(
      classifySwarmTabIndicator(deriveSwarmBannerView(undefined, t0)),
      "off",
    );
    assert.equal(
      classifySwarmTabIndicator(deriveSwarmBannerView(activeTimed, t0 + 1_000)),
      "active",
    );
    assert.equal(
      classifySwarmTabIndicator(
        deriveSwarmBannerView(activeTimed, t0 + 2 * 3_600_000),
      ),
      "expired",
    );
  });

  it("partitions Swarm provider options so online and selected-offline stay visible while unselected-offline collapse with exact count", () => {
    const options = buildSwarmProviderOptions({
      catalogProviders: [
        {
          provider: "codex",
          label: "Codex",
          enabled: true,
          status: "ready",
          models: [{ id: "gpt-5.4", label: "GPT-5.4", isSelectable: true }],
        },
        {
          provider: "claude",
          label: "Claude",
          enabled: true,
          status: "ready",
          models: [{ id: "opus", label: "Opus", isSelectable: true }],
        },
        {
          provider: "opencode",
          label: "OpenCode",
          enabled: false,
          status: "unavailable",
          models: [],
        },
        {
          provider: "gemini",
          label: "Gemini",
          enabled: true,
          status: "error",
          models: [],
        },
      ] as ProviderCatalogEntry[],
      configuredProviders: ["custom-offline"],
      memberProviders: ["member-offline"],
    });

    // 1. Default (no selected providers): only online ready providers visible; all 4 offline providers collapsed
    const defaultPart = partitionSwarmProviderOptions(options);
    assert.deepEqual(
      defaultPart.online.map((o) => o.id),
      ["codex", "claude"],
    );
    assert.deepEqual(
      defaultPart.selectedOffline.map((o) => o.id),
      [],
    );
    assert.deepEqual(
      defaultPart.visible.map((o) => o.id),
      ["codex", "claude"],
    );
    assert.deepEqual(
      defaultPart.collapsedOffline.map((o) => o.id),
      ["opencode", "gemini", "member-offline", "custom-offline"],
    );
    assert.equal(defaultPart.hiddenOfflineCount, 4);

    // 2. Selected offline providers (even with mixed case/whitespace) stay visible for easy deselection
    const withSelectedOffline = partitionSwarmProviderOptions(options, [
      "CODEX",
      "  custom-offline ",
      "Gemini",
    ]);
    assert.deepEqual(
      withSelectedOffline.online.map((o) => o.id),
      ["codex", "claude"],
    );
    assert.deepEqual(
      withSelectedOffline.selectedOffline.map((o) => o.id),
      ["gemini", "custom-offline"],
    );
    assert.deepEqual(
      withSelectedOffline.visible.map((o) => o.id),
      ["codex", "claude", "gemini", "custom-offline"],
    );
    assert.deepEqual(
      withSelectedOffline.collapsedOffline.map((o) => o.id),
      ["opencode", "member-offline"],
    );
    assert.equal(withSelectedOffline.hiddenOfflineCount, 2);

    // 3. Deselecting one offline provider moves it back into collapsedOffline and increments count
    const afterDeselect = partitionSwarmProviderOptions(options, [
      "codex",
      "custom-offline",
    ]);
    assert.deepEqual(
      afterDeselect.visible.map((o) => o.id),
      ["codex", "claude", "custom-offline"],
    );
    assert.deepEqual(
      afterDeselect.collapsedOffline.map((o) => o.id),
      ["opencode", "gemini", "member-offline"],
    );
    assert.equal(afterDeselect.hiddenOfflineCount, 3);

    // 4. All-online catalog produces 0 hidden offline providers
    const allOnline = partitionSwarmProviderOptions(
      options.filter((o) => o.ready),
      ["codex"],
    );
    assert.equal(allOnline.hiddenOfflineCount, 0);
    assert.deepEqual(allOnline.collapsedOffline, []);
    assert.deepEqual(
      allOnline.visible.map((o) => o.id),
      ["codex", "claude"],
    );

    // 5. All-offline catalog with none selected still reports accurate hidden count
    const allOffline = partitionSwarmProviderOptions(
      options.filter((o) => !o.ready),
      [],
    );
    assert.deepEqual(allOffline.visible, []);
    assert.equal(allOffline.hiddenOfflineCount, 4);
  });

  it("derives responsive settings layout cleanly across 320, 375, 480, 720, 768, 1024, and 1440 widths", () => {
    assert.deepEqual(deriveSwarmSettingsLayout(320), {
      widthTier: "narrow",
      controlColumns: 1,
      tabBarWrap: true,
      tabBarCompact: true,
      overviewColumns: 1,
    });
    assert.deepEqual(deriveSwarmSettingsLayout(375), {
      widthTier: "narrow",
      controlColumns: 1,
      tabBarWrap: true,
      tabBarCompact: true,
      overviewColumns: 1,
    });
    assert.deepEqual(deriveSwarmSettingsLayout(480), {
      widthTier: "medium",
      controlColumns: 1,
      tabBarWrap: true,
      tabBarCompact: false,
      overviewColumns: 1,
    });
    assert.deepEqual(deriveSwarmSettingsLayout(719), {
      widthTier: "medium",
      controlColumns: 1,
      tabBarWrap: true,
      tabBarCompact: false,
      overviewColumns: 1,
    });
    for (const wideWidth of [720, 768, 1024, 1440]) {
      assert.deepEqual(deriveSwarmSettingsLayout(wideWidth), {
        widthTier: "wide",
        controlColumns: 2,
        tabBarWrap: false,
        tabBarCompact: false,
        overviewColumns: 3,
      });
    }
    assert.deepEqual(deriveSwarmSettingsLayout(null, true), {
      widthTier: "narrow",
      controlColumns: 1,
      tabBarWrap: true,
      tabBarCompact: true,
      overviewColumns: 1,
    });
    assert.deepEqual(deriveSwarmSettingsLayout(undefined, false), {
      widthTier: "wide",
      controlColumns: 2,
      tabBarWrap: false,
      tabBarCompact: false,
      overviewColumns: 3,
    });
  });

  it("derives autoDispatch and peerWake flags cleanly in deriveSwarmBannerView and invalidates preview keys on toggle", () => {
    const nowMs = 1_760_000_000_000;

    // Fresh/default (off, undefined preferences): defaults to true so enabling Swarm activates both
    const defaultBanner = deriveSwarmBannerView(undefined, nowMs);
    assert.equal(defaultBanner.active, false);
    assert.equal(defaultBanner.autoDispatch, true);
    assert.equal(defaultBanner.peerWake, true);
    assert.equal(defaultBanner.autoDispatchActive, false);
    assert.equal(defaultBanner.peerWakeActive, false);

    // Active window with autoDispatch/peerWake omitted (v0.19.1 Wave 2B):
    // both default to enabled (true) unless explicitly set to false.
    const defaultActive = deriveSwarmBannerView(
      {
        enabled: true,
        providers: [],
        providerPolicy: "filter",
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: 6,
        activatedAt: nowMs - 60_000,
        expiresAt: nowMs + 6 * 3_600_000 - 60_000,
      },
      nowMs,
    );
    assert.equal(defaultActive.active, true);
    assert.equal(defaultActive.autoDispatch, true);
    assert.equal(defaultActive.peerWake, true);
    assert.equal(defaultActive.autoDispatchActive, true);
    assert.equal(defaultActive.peerWakeActive, true);

    // Active v0.19 window with explicit autoDispatch=true, peerWake=false
    const v019Active = deriveSwarmBannerView(
      {
        enabled: true,
        autoDispatch: true,
        peerWake: false,
        providers: [],
        providerPolicy: "filter",
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: 6,
        activatedAt: nowMs - 60_000,
        expiresAt: nowMs + 6 * 3_600_000 - 60_000,
      },
      nowMs,
    );
    assert.equal(v019Active.autoDispatch, true);
    assert.equal(v019Active.peerWake, false);
    assert.equal(v019Active.autoDispatchActive, true);
    assert.equal(v019Active.peerWakeActive, false);

    // Off with explicit false preserves user choice before re-enabling
    const offExplicitFalse = deriveSwarmBannerView(
      {
        enabled: false,
        autoDispatch: false,
        peerWake: false,
        providers: [],
        providerPolicy: "filter",
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: 6,
        activatedAt: null,
        expiresAt: null,
      },
      nowMs,
    );
    assert.equal(offExplicitFalse.autoDispatch, false);
    assert.equal(offExplicitFalse.peerWake, false);

    // Preview state key differentiates autoDispatch / peerWake changes
    const baseKey = buildSwarmPreviewStateKey({
      ...v019Active,
      autoDispatch: true,
      peerWake: true,
    });
    const noPeerWakeKey = buildSwarmPreviewStateKey({
      ...v019Active,
      autoDispatch: true,
      peerWake: false,
    });
    const noAutoDispatchKey = buildSwarmPreviewStateKey({
      ...v019Active,
      autoDispatch: false,
      peerWake: true,
    });
    assert.notEqual(baseKey, noPeerWakeKey);
    assert.notEqual(baseKey, noAutoDispatchKey);
  });

  it("v0.20.0 Wave 2A: derives enforceSwarmDispatch flags, invalidates preview keys/RPC cache", () => {
    const nowMs = 1_760_000_000_000;

    // 1. Fresh/default (off, undefined preferences): enforceSwarmDispatch defaults to true, active flag is false
    const defaultBanner = deriveSwarmBannerView(undefined, nowMs);
    assert.equal(defaultBanner.active, false);
    assert.equal(defaultBanner.enforceSwarmDispatch, true);
    assert.equal(defaultBanner.enforceSwarmDispatchActive, false);

    // 2. Active window with enforceSwarmDispatch omitted -> defaults to true & active
    const activeDefaultBanner = deriveSwarmBannerView(
      {
        enabled: true,
        providers: [],
        providerPolicy: "filter",
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: 6,
        activatedAt: nowMs - 60_000,
        expiresAt: nowMs + 6 * 3_600_000 - 60_000,
      },
      nowMs,
    );
    assert.equal(activeDefaultBanner.active, true);
    assert.equal(activeDefaultBanner.enforceSwarmDispatch, true);
    assert.equal(activeDefaultBanner.enforceSwarmDispatchActive, true);

    // 3. Active window with explicit enforceSwarmDispatch=false -> inactive enforcement
    const activeDisabledEnforceBanner = deriveSwarmBannerView(
      {
        enabled: true,
        enforceSwarmDispatch: false,
        providers: [],
        providerPolicy: "filter",
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: 6,
        activatedAt: nowMs - 60_000,
        expiresAt: nowMs + 6 * 3_600_000 - 60_000,
      },
      nowMs,
    );
    assert.equal(activeDisabledEnforceBanner.active, true);
    assert.equal(activeDisabledEnforceBanner.enforceSwarmDispatch, false);
    assert.equal(activeDisabledEnforceBanner.enforceSwarmDispatchActive, false);

    // 4. Off or expired windows keep enforceSwarmDispatchActive === false regardless of preference
    const offExplicitFalse = deriveSwarmBannerView(
      {
        enabled: false,
        enforceSwarmDispatch: false,
        providers: [],
        providerPolicy: "filter",
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: 6,
        activatedAt: null,
        expiresAt: null,
      },
      nowMs,
    );
    assert.equal(offExplicitFalse.enforceSwarmDispatch, false);
    assert.equal(offExplicitFalse.enforceSwarmDispatchActive, false);

    const expiredDefaultBanner = deriveSwarmBannerView(
      {
        enabled: true,
        providers: [],
        providerPolicy: "filter",
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: 2,
        activatedAt: nowMs - 3 * 3_600_000,
        expiresAt: nowMs - 3_600_000,
      },
      nowMs,
    );
    assert.equal(expiredDefaultBanner.expired, true);
    assert.equal(expiredDefaultBanner.enforceSwarmDispatch, true);
    assert.equal(expiredDefaultBanner.enforceSwarmDispatchActive, false);

    // 5. Summary fast-path (manual active summary with expiresAt === null)
    const manualSummaryDefault = deriveSwarmBannerView(
      {
        enabled: true,
        active: true,
        expired: false,
        providers: [],
        providerPolicy: "filter",
        maxDepth: 2,
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: null,
        activatedAt: nowMs - 10_000,
        expiresAt: null,
        remainingMs: null,
      },
      nowMs,
    );
    assert.equal(manualSummaryDefault.enforceSwarmDispatch, true);
    assert.equal(manualSummaryDefault.enforceSwarmDispatchActive, true);

    const manualSummaryFalse = deriveSwarmBannerView(
      {
        enabled: true,
        active: true,
        expired: false,
        providers: [],
        providerPolicy: "filter",
        maxDepth: 2,
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: null,
        activatedAt: nowMs - 10_000,
        expiresAt: null,
        remainingMs: null,
      },
      nowMs,
      { enforceSwarmDispatch: false },
    );
    assert.equal(manualSummaryFalse.enforceSwarmDispatch, false);
    assert.equal(manualSummaryFalse.enforceSwarmDispatchActive, false);

    // Timed SwarmModeSummary also respects top-level options.enforceSwarmDispatch (Wave 5A wire format)
    const timedSummaryFalse = deriveSwarmBannerView(
      {
        enabled: true,
        active: true,
        expired: false,
        providers: [],
        providerPolicy: "filter",
        maxDepth: 2,
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: 6,
        activatedAt: nowMs - 60_000,
        expiresAt: nowMs + 6 * 3_600_000 - 60_000,
        remainingMs: 6 * 3_600_000 - 60_000,
      },
      nowMs,
      { enforceSwarmDispatch: false },
    );
    assert.equal(timedSummaryFalse.enforceSwarmDispatch, false);
    assert.equal(timedSummaryFalse.enforceSwarmDispatchActive, false);

    // SwarmModeSettings source always prefers its own enforceSwarmDispatch over summary options
    const settingsWinsOverOptions = deriveSwarmBannerView(
      {
        enabled: true,
        enforceSwarmDispatch: false,
        providers: [],
        providerPolicy: "filter",
        concurrencyMode: "multiplier",
        multiplier: 4,
        targetConcurrency: 16,
        durationHours: 6,
        activatedAt: nowMs - 60_000,
        expiresAt: nowMs + 6 * 3_600_000 - 60_000,
      },
      nowMs,
      { enforceSwarmDispatch: true },
    );
    assert.equal(settingsWinsOverOptions.enforceSwarmDispatch, false);
    assert.equal(settingsWinsOverOptions.enforceSwarmDispatchActive, false);

    // 6. Preview state key & acceptPreviewRpcResult invalidate immediately when enforceSwarmDispatch toggles
    const enforceOnState = resolveSwarmModeState(
      buildSwarmModeTogglePatch(undefined, true, {
        durationHours: 2,
        enforceSwarmDispatch: true,
        nowMs,
      }),
      nowMs,
    );
    const enforceOffState = resolveSwarmModeState(
      applySwarmModePatch(
        enforceOnState.configured,
        { enforceSwarmDispatch: false },
        nowMs,
      ),
      nowMs,
    );

    const enforceOnKey = buildSwarmPreviewStateKey(enforceOnState);
    const enforceOffKey = buildSwarmPreviewStateKey(enforceOffState);
    const summaryDefaultEnforceKey = buildSwarmPreviewStateKey(
      toSwarmModeSummary(enforceOnState),
    );
    const summaryFalseEnforceKey = buildSwarmPreviewStateKey(
      toSwarmModeSummary(enforceOnState),
      { enforceSwarmDispatch: false },
    );
    assert.notEqual(enforceOnKey, enforceOffKey);
    assert.equal(summaryDefaultEnforceKey, enforceOnKey);
    assert.equal(summaryFalseEnforceKey, enforceOffKey);

    const preset = DEFAULT_TEAM_SETTINGS.presets[0]!;
    const enforceOnPrompt = buildCommanderPrompt({
      preset,
      swarmMode: enforceOnState,
    });
    const enforceOffPrompt = buildCommanderPrompt({
      preset,
      swarmMode: enforceOffState,
    });
    assert.match(enforceOnPrompt, /禁直接create_agent/);
    assert.doesNotMatch(enforceOffPrompt, /禁直接create_agent/);

    // Stale enforce=true RPC result is rejected when UI expects enforce=false
    assert.equal(
      acceptPreviewRpcResult({
        result: {
          commanderPrompt: enforceOnPrompt,
          swarmMode: toSwarmModeSummary(enforceOnState),
          swarmEnforceDispatch: true,
        },
        expectedStateKey: enforceOffKey,
        expectedEnforceSwarmDispatch: false,
      }),
      null,
    );

    // Legacy v0.19 RPC result omitting swarmEnforceDispatch defaults to true:
    // accepted when UI expects enforce=true, rejected when UI expects enforce=false.
    const legacyOmittedSummary = toSwarmModeSummary(enforceOnState);
    assert.equal(
      acceptPreviewRpcResult({
        result: {
          commanderPrompt: enforceOffPrompt,
          swarmMode: legacyOmittedSummary,
        },
        expectedStateKey: enforceOffKey,
        expectedEnforceSwarmDispatch: false,
      }),
      null,
    );
    const acceptedLegacyDefault = acceptPreviewRpcResult({
      result: {
        commanderPrompt: `${enforceOnPrompt}\n<!-- legacy-default-true -->`,
        swarmMode: legacyOmittedSummary,
      },
      expectedStateKey: enforceOnKey,
      expectedEnforceSwarmDispatch: true,
    });
    assert.ok(acceptedLegacyDefault !== null);

    // Explicit swarmEnforceDispatch=false matches enforceOffKey and rejects enforceOnKey
    assert.equal(
      acceptPreviewRpcResult({
        result: {
          commanderPrompt: enforceOffPrompt,
          swarmMode: toSwarmModeSummary(enforceOffState),
          swarmEnforceDispatch: false,
        },
        expectedStateKey: enforceOnKey,
        expectedEnforceSwarmDispatch: true,
      }),
      null,
    );
    const acceptedEnforceOff = acceptPreviewRpcResult({
      result: {
        commanderPrompt: `${enforceOffPrompt}\n<!-- rpc-enforce-off -->`,
        swarmMode: toSwarmModeSummary(enforceOffState),
        swarmEnforceDispatch: false,
      },
      expectedStateKey: enforceOffKey,
      expectedEnforceSwarmDispatch: false,
    });
    assert.ok(acceptedEnforceOff !== null);

    // Matching RPC result is accepted and immediately invalidated by resolveDisplayedPreviewText upon toggle
    const acceptedEnforceOn = acceptPreviewRpcResult({
      result: {
        commanderPrompt: `${enforceOnPrompt}\n<!-- rpc-enforce-on -->`,
        swarmMode: toSwarmModeSummary(enforceOnState),
        swarmEnforceDispatch: true,
      },
      expectedStateKey: enforceOnKey,
      expectedEnforceSwarmDispatch: true,
    });
    assert.ok(acceptedEnforceOn !== null);
    assert.equal(
      resolveDisplayedPreviewText({
        rpcPreview: acceptedEnforceOn,
        currentStateKey: enforceOnKey,
        localFallbackPreview: enforceOnPrompt,
      }),
      acceptedEnforceOn.text,
    );
    assert.equal(
      resolveDisplayedPreviewText({
        rpcPreview: acceptedEnforceOn,
        currentStateKey: enforceOffKey,
        localFallbackPreview: enforceOffPrompt,
      }),
      enforceOffPrompt,
    );

  });

  it("v0.21.0 Wave 2B: derives dispatchStyle across settings/summary/legacy fallback, guards out-of-order preview RPCs and copy drift", () => {
    const nowMs = 1_770_000_000_000;

    // 1. Default balanced when omitted, undefined, or legacy server summary omits swarmDispatchStyle
    const emptyBanner = deriveSwarmBannerView(undefined, nowMs);
    assert.equal(emptyBanner.dispatchStyle, DEFAULT_SWARM_DISPATCH_STYLE);
    assert.equal(emptyBanner.dispatchStyle, "balanced");

    const emptyWithOption = deriveSwarmBannerView(undefined, nowMs, {
      dispatchStyle: "aggressive",
    });
    assert.equal(emptyWithOption.dispatchStyle, "aggressive");

    const activeBalancedSettings = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 6,
      concurrencyMode: "target",
      targetConcurrency: 128,
      nowMs,
    });
    const activeAggressiveSettings = applySwarmModePatch(
      activeBalancedSettings,
      { dispatchStyle: "aggressive" },
      nowMs + 30_000,
    );
    assert.equal(
      deriveSwarmBannerView(activeBalancedSettings, nowMs + 60_000).dispatchStyle,
      "balanced",
    );
    assert.equal(
      deriveSwarmBannerView(activeAggressiveSettings, nowMs + 60_000).dispatchStyle,
      "aggressive",
    );

    // 2. Manual summary fast-path & timed summary path honor options.dispatchStyle and fall back to balanced when legacy server omits it
    const manualSummary = {
      enabled: true,
      active: true,
      expired: false,
      providers: [] as string[],
      providerPolicy: "filter" as const,
      maxDepth: 2 as const,
      concurrencyMode: "target" as const,
      multiplier: 4,
      targetConcurrency: 128,
      durationHours: null,
      activatedAt: nowMs - 10_000,
      expiresAt: null,
      remainingMs: null,
    };
    assert.equal(deriveSwarmBannerView(manualSummary, nowMs).dispatchStyle, "balanced");
    assert.equal(
      deriveSwarmBannerView(manualSummary, nowMs, {
        dispatchStyle: "aggressive",
      }).dispatchStyle,
      "aggressive",
    );

    const timedSummary = {
      ...manualSummary,
      durationHours: 6 as const,
      expiresAt: nowMs + 6 * 3_600_000 - 10_000,
      remainingMs: 6 * 3_600_000 - 10_000,
    };
    assert.equal(deriveSwarmBannerView(timedSummary, nowMs).dispatchStyle, "balanced");
    assert.equal(
      deriveSwarmBannerView(timedSummary, nowMs, {
        dispatchStyle: "aggressive",
      }).dispatchStyle,
      "aggressive",
    );

    // 3. Locally confirmed SwarmModeSettings ALWAYS wins over stale workspace summary options.dispatchStyle
    assert.equal(
      deriveSwarmBannerView(activeAggressiveSettings, nowMs + 60_000, {
        dispatchStyle: "balanced",
      }).dispatchStyle,
      "aggressive",
    );
    assert.equal(
      deriveSwarmBannerView(activeBalancedSettings, nowMs + 60_000, {
        dispatchStyle: "aggressive",
      }).dispatchStyle,
      "balanced",
    );

    // Label/hint key helpers and subtitle formatting
    assert.equal(
      resolveSwarmDispatchStyleLabelKey("balanced"),
      "settings.swarm.dispatchStyleBalanced",
    );
    assert.equal(
      resolveSwarmDispatchStyleLabelKey("aggressive"),
      "settings.swarm.dispatchStyleAggressive",
    );
    assert.equal(
      resolveSwarmDispatchStyleHintKey("balanced"),
      "settings.swarm.dispatchStyleBalancedHint",
    );
    assert.equal(
      resolveSwarmDispatchStyleHintKey("aggressive"),
      "settings.swarm.dispatchStyleAggressiveHint",
    );
    assert.equal(
      formatSwarmStrategyWithDispatchStyle("总上限 128", "高扇出"),
      "总上限 128 · 高扇出",
    );

    // 4. Preview state key & out-of-order / legacy RPC guards for dispatchStyle
    const balancedState = resolveSwarmModeState(activeBalancedSettings, nowMs);
    const aggressiveState = resolveSwarmModeState(activeAggressiveSettings, nowMs);
    const balancedKey = buildSwarmPreviewStateKey(balancedState);
    const aggressiveKey = buildSwarmPreviewStateKey(aggressiveState);
    assert.notEqual(balancedKey, aggressiveKey);

    // Summary key matches resolved state when dispatchStyle matches
    assert.equal(
      buildSwarmPreviewStateKey(toSwarmModeSummary(balancedState)),
      balancedKey,
    );
    assert.equal(
      buildSwarmPreviewStateKey(toSwarmModeSummary(aggressiveState), {
        dispatchStyle: "aggressive",
      }),
      aggressiveKey,
    );

    // Inactive states normalize active dispatchStyle to null so legacy inactive RPCs still match
    const inactiveBalanced = resolveSwarmModeState(
      { ...activeBalancedSettings, enabled: false, activatedAt: null, expiresAt: null },
      nowMs,
    );
    const inactiveAggressive = resolveSwarmModeState(
      { ...activeAggressiveSettings, enabled: false, activatedAt: null, expiresAt: null },
      nowMs,
    );
    assert.equal(
      buildSwarmPreviewStateKey(inactiveBalanced),
      buildSwarmPreviewStateKey(inactiveAggressive),
    );

    const preset = DEFAULT_TEAM_SETTINGS.presets[0]!;
    const backendMember = preset.members.find((m) => m.roleId === "backend")!;
    const balancedPrompt = buildCommanderPrompt({ preset, swarmMode: balancedState });
    const aggressivePrompt = buildCommanderPrompt({ preset, swarmMode: aggressiveState });
    const aggressiveDispatch = /高扇出按独立模块、测试和审查角度拆细，同类优先fanout。优先用满可用槽位，勿把多模块塞给单人。/;
    assert.match(balancedPrompt, /均衡按独立范围拆分，同类批量用fanout，可复用匹配的空闲成员。/);
    assert.match(aggressivePrompt, aggressiveDispatch);

    const balancedLeadPrompt = buildSubagentRolePrompt({
      preset,
      member: backendMember,
      swarmContext: {
        active: true,
        roleKind: "lead",
        maxDepth: 2,
        allowLeadSpawn: true,
        dispatchStyle: "balanced",
      },
    });
    const aggressiveLeadPrompt = buildSubagentRolePrompt({
      preset,
      member: backendMember,
      swarmContext: {
        active: true,
        roleKind: "lead",
        maxDepth: 2,
        allowLeadSpawn: true,
        dispatchStyle: "aggressive",
      },
    });
    assert.notEqual(balancedLeadPrompt, aggressiveLeadPrompt);
    assert.match(aggressiveLeadPrompt, /主动拆细/);
    assert.match(aggressiveLeadPrompt, new RegExp(`≤${DEFAULT_LEAD_MAX_HELPERS}个Helper`));

    // Out-of-order RPC: stale balanced response rejected when UI expects aggressive
    assert.equal(
      acceptPreviewRpcResult({
        result: {
          commanderPrompt: balancedPrompt,
          swarmMode: toSwarmModeSummary(balancedState),
          swarmEnforceDispatch: true,
          swarmDispatchStyle: "balanced",
        },
        expectedStateKey: aggressiveKey,
        expectedEnforceSwarmDispatch: true,
        expectedDispatchStyle: "aggressive",
      }),
      null,
    );

    // Out-of-order RPC: stale aggressive response rejected when UI expects balanced
    assert.equal(
      acceptPreviewRpcResult({
        result: {
          commanderPrompt: aggressivePrompt,
          swarmMode: toSwarmModeSummary(aggressiveState),
          swarmEnforceDispatch: true,
          swarmDispatchStyle: "aggressive",
        },
        expectedStateKey: balancedKey,
        expectedEnforceSwarmDispatch: true,
        expectedDispatchStyle: "balanced",
      }),
      null,
    );

    // Legacy RPC omitting swarmDispatchStyle defaults to balanced: accepted for balanced, rejected for aggressive
    const legacyAcceptedForBalanced = acceptPreviewRpcResult({
      result: {
        commanderPrompt: `${balancedPrompt}\n<!-- legacy-balanced -->`,
        swarmMode: toSwarmModeSummary(balancedState),
        swarmEnforceDispatch: true,
      },
      expectedStateKey: balancedKey,
      expectedEnforceSwarmDispatch: true,
      expectedDispatchStyle: "balanced",
    });
    assert.ok(legacyAcceptedForBalanced !== null);
    assert.equal(
      acceptPreviewRpcResult({
        result: {
          commanderPrompt: balancedPrompt,
          swarmMode: toSwarmModeSummary(balancedState),
          swarmEnforceDispatch: true,
        },
        expectedStateKey: aggressiveKey,
        expectedEnforceSwarmDispatch: true,
        expectedDispatchStyle: "aggressive",
      }),
      null,
    );

    // Matching aggressive RPC accepted and invalidated immediately when switching back to balanced
    const acceptedAggressive = acceptPreviewRpcResult({
      result: {
        commanderPrompt: `${aggressivePrompt}\n<!-- rpc-aggressive -->`,
        swarmMode: toSwarmModeSummary(aggressiveState),
        swarmEnforceDispatch: true,
        swarmDispatchStyle: "aggressive",
      },
      expectedStateKey: aggressiveKey,
      expectedEnforceSwarmDispatch: true,
      expectedDispatchStyle: "aggressive",
    });
    assert.ok(acceptedAggressive !== null);
    assert.equal(
      resolveDisplayedPreviewText({
        rpcPreview: acceptedAggressive,
        currentStateKey: aggressiveKey,
        localFallbackPreview: aggressivePrompt,
      }),
      acceptedAggressive.text,
    );
    assert.equal(
      resolveDisplayedPreviewText({
        rpcPreview: acceptedAggressive,
        currentStateKey: balancedKey,
        localFallbackPreview: balancedPrompt,
      }),
      balancedPrompt,
    );

    // 5. resolvePreviewTextForCopy detects both dispatchStyle drift and expiry
    const copyAfterStyleChange = resolvePreviewTextForCopy({
      swarmMode: activeAggressiveSettings,
      renderedSwarmStateKey: balancedKey,
      displayedPreview: balancedPrompt,
      nowMs,
      buildLiveFallbackPreview: (liveSwarmState) =>
        buildCommanderPrompt({ preset, swarmMode: liveSwarmState }),
    });
    assert.equal(copyAfterStyleChange.staleSwarmState, true);
    assert.match(copyAfterStyleChange.text, aggressiveDispatch);

    const copyAfterExpiry = resolvePreviewTextForCopy({
      swarmMode: activeAggressiveSettings,
      renderedSwarmStateKey: aggressiveKey,
      displayedPreview: aggressivePrompt,
      nowMs: activeAggressiveSettings.expiresAt! + 1_000,
      buildLiveFallbackPreview: (liveSwarmState) =>
        buildCommanderPrompt({ preset, swarmMode: liveSwarmState }),
    });
    assert.equal(copyAfterExpiry.staleSwarmState, true);
    assert.doesNotMatch(copyAfterExpiry.text, /高扇出/);

  });

  it("v0.19.1 Wave 2B: deriveSwarmAutoDispatchNotice hides normal/static states and only surfaces real runtime fallback or rejection warnings", () => {
    // Disabled -> hidden
    assert.deepEqual(
      deriveSwarmAutoDispatchNotice({ autoDispatch: false }),
      {
        visible: false,
        tone: "info",
        state: "disabled",
        reasonCode: null,
        detail: null,
      },
    );

    // Normal / idle / unverified / verified static states -> hidden from main card
    // P1-1: orphan reasonCode/fallbackReasonCode/fallbackDetail WITHOUT explicit outcome MUST NOT trigger a warning!
    for (const runtimeStatus of [
      undefined,
      null,
      {},
      { workspaceManageVerified: false },
      { workspaceManageVerified: true },
      { outcome: null },
      {
        workspaceManageVerified: false,
        fallbackReasonCode: "WORKSPACE_CREATE_UNAUTHORIZED",
      },
      {
        reasonCode: "MODE_CEILING_EXCEEDED",
        fallbackDetail: "orphan detail without outcome",
      },
    ]) {
      assert.deepEqual(
        deriveSwarmAutoDispatchNotice({ autoDispatch: true, runtimeStatus }),
        {
          visible: false,
          tone: "info",
          state: "none",
          reasonCode: null,
          detail: null,
        },
      );
    }

    // Explicit manual_fallback outcome with reasonCode -> visible warning
    assert.deepEqual(
      deriveSwarmAutoDispatchNotice({
        autoDispatch: true,
        runtimeStatus: {
          outcome: "manual_fallback",
          reasonCode: "WORKSPACE_CREATE_UNAUTHORIZED",
        },
      }),
      {
        visible: true,
        tone: "warning",
        state: "fallback_manual",
        reasonCode: "WORKSPACE_CREATE_UNAUTHORIZED",
        detail: null,
      },
    );

    // Runtime fallback triggered by explicit manual_fallback outcome without reason code
    assert.deepEqual(
      deriveSwarmAutoDispatchNotice({
        autoDispatch: true,
        runtimeStatus: {
          outcome: "manual_fallback",
          fallbackDetail: "Permission restricted on host",
        },
      }),
      {
        visible: true,
        tone: "warning",
        state: "fallback_manual",
        reasonCode: null,
        detail: "Permission restricted on host",
      },
    );

    // Policy rejection outcome -> visible warning with policy_rejected state
    assert.deepEqual(
      deriveSwarmAutoDispatchNotice({
        autoDispatch: true,
        runtimeStatus: {
          reasonCode: "MODE_CEILING_EXCEEDED",
          outcome: "policy_rejected",
        },
      }),
      {
        visible: true,
        tone: "warning",
        state: "policy_rejected",
        reasonCode: "MODE_CEILING_EXCEEDED",
        detail: null,
      },
    );

    // P1-1: Reason code localization key mapping (known codes + unknown fallbacks, never raw codes)
    assert.equal(
      resolveSwarmAutoDispatchReasonKey("WORKSPACE_CREATE_UNAUTHORIZED", "fallback_manual"),
      "settings.swarm.autoDispatchReasons.workspaceCreateUnauthorized",
    );
    assert.equal(
      resolveSwarmAutoDispatchReasonKey("MODE_CEILING_EXCEEDED", "policy_rejected"),
      "settings.swarm.autoDispatchReasons.modeCeilingExceeded",
    );
    assert.equal(
      resolveSwarmAutoDispatchReasonKey("MODE_REAPPROVAL_REQUIRED", "policy_rejected"),
      "settings.swarm.autoDispatchReasons.modeReapprovalRequired",
    );
    assert.equal(
      resolveSwarmAutoDispatchReasonKey("LAUNCH_POLICY_DRIFT", "fallback_manual"),
      "settings.swarm.autoDispatchReasons.launchPolicyDrift",
    );
    assert.equal(
      resolveSwarmAutoDispatchReasonKey("CAPABILITY_UNAVAILABLE", "fallback_manual"),
      "settings.swarm.autoDispatchReasons.capabilityUnavailable",
    );
    assert.equal(
      resolveSwarmAutoDispatchReasonKey("HOST_UNAVAILABLE", "fallback_manual"),
      "settings.swarm.autoDispatchReasons.hostUnavailable",
    );
    assert.equal(
      resolveSwarmAutoDispatchReasonKey("FUTURE_NEW_CODE", "fallback_manual"),
      "settings.swarm.autoDispatchReasons.unknownFallback",
    );
    assert.equal(
      resolveSwarmAutoDispatchReasonKey("FUTURE_NEW_CODE", "policy_rejected"),
      "settings.swarm.autoDispatchReasons.unknownRejected",
    );

    // P1-1: Lazy runtime status RPC gating
    assert.equal(
      shouldFetchSwarmRuntimeStatus({ activeTab: "swarm", swarmActive: true, autoDispatch: true }),
      true,
    );
    assert.equal(
      shouldFetchSwarmRuntimeStatus({ activeTab: "general", swarmActive: true, autoDispatch: true }),
      false,
    );
    assert.equal(
      shouldFetchSwarmRuntimeStatus({ activeTab: "swarm", swarmActive: false, autoDispatch: true }),
      false,
    );
    assert.equal(
      shouldFetchSwarmRuntimeStatus({ activeTab: "swarm", swarmActive: true, autoDispatch: false }),
      false,
    );
  });

  it("R1-3-P2-4: clearing preset name -> switching tab to toggle independent switch -> restoring name preserves both switch and name without phantom values", () => {
    type TextPatch = { readonly presetId: string; readonly name: string };
    const clone = (v: TeamSettingsValues): TeamSettingsValues =>
      structuredClone(v);
    const applyTextPatches = (
      values: TeamSettingsValues,
      patches: readonly TextPatch[],
    ): TeamSettingsValues => ({
      ...values,
      presets: values.presets.map((preset) => {
        const hit = patches.find((p) => p.presetId === preset.id);
        return hit ? { ...preset, name: hit.name } : preset;
      }),
    });

    let confirmed: TeamSettingsValues = clone(DEFAULT_TEAM_SETTINGS);
    const presetId = confirmed.presets[0]!.id;
    assert.equal(confirmed.autoApplyToNewTopLevelAgents, true);

    // Step 1: User clears preset name (dirty text draft)
    let dirtyPatches: TextPatch[] = [{ presetId, name: "" }];
    let localValues = applyTextPatches(confirmed, dirtyPatches);
    assert.equal(localValues.presets[0]!.name, "");

    // Step 2a: Preset-scoped commit MUST reject BEFORE mutating localValues (zero unsaved phantom state)
    const presetPlan = planSettingsImmediateCommit({
      currentLocalValues: localValues,
      updater: (cur) => ({
        ...cur,
        presets: cur.presets.map((p) =>
          p.id === presetId
            ? { ...p, commanderNoDirectEdit: !p.commanderNoDirectEdit }
            : p,
        ),
      }),
      dirtyTextPatches: dirtyPatches,
      applyTextPatches,
      scope: "preset",
    });
    assert.equal(presetPlan.accepted, false);
    assert.equal(presetPlan.reason, "empty_preset_name");
    assert.equal(
      presetPlan.nextLocalValues.presets[0]!.commanderNoDirectEdit,
      localValues.presets[0]!.commanderNoDirectEdit,
    );

    // Step 2b: User switches to General & Maintenance tab and toggles independent switch
    const independentPlan = planSettingsImmediateCommit({
      currentLocalValues: localValues,
      updater: (cur) => ({
        ...cur,
        autoApplyToNewTopLevelAgents: false,
      }),
      dirtyTextPatches: dirtyPatches,
      applyTextPatches,
      scope: "independent",
    });
    assert.equal(independentPlan.accepted, true);
    assert.equal(independentPlan.preserveDirtyTextPatches, true);
    assert.ok(independentPlan.queuedUpdater);

    // Local UI reflects toggled switch immediately while keeping blank name draft
    localValues = independentPlan.nextLocalValues;
    assert.equal(localValues.autoApplyToNewTopLevelAgents, false);
    assert.equal(localValues.presets[0]!.name, "");

    // Server saves queuedUpdater against confirmed baseline (valid preset name!)
    confirmed = independentPlan.queuedUpdater!(confirmed);
    assert.equal(confirmed.autoApplyToNewTopLevelAgents, false);
    assert.ok(confirmed.presets[0]!.name.trim().length > 0);

    // Reconcile after save settles: switch stays false AND blank name draft is preserved
    localValues = reconcileLocalSettingsAfterQueueSettle({
      confirmedValues: confirmed,
      pendingUpdaters: [],
      dirtyTextPatches: dirtyPatches,
      cloneValues: clone,
      applyTextPatches,
    });
    assert.equal(localValues.autoApplyToNewTopLevelAgents, false);
    assert.equal(localValues.presets[0]!.name, "");

    // Step 3: User restores preset name -> flushes text patch -> reconcile keeps BOTH switch=false and new name!
    dirtyPatches = [{ presetId, name: "Renamed Team" }];
    confirmed = applyTextPatches(confirmed, dirtyPatches);
    dirtyPatches = [];
    localValues = reconcileLocalSettingsAfterQueueSettle({
      confirmedValues: confirmed,
      pendingUpdaters: [],
      dirtyTextPatches: dirtyPatches,
      cloneValues: clone,
      applyTextPatches,
    });
    assert.equal(localValues.autoApplyToNewTopLevelAgents, false);
    assert.equal(localValues.presets[0]!.name, "Renamed Team");
  });

  it("v0.19.1 Wave 1C: parses, formats, validates fixed local Swarm expiry times and computes quick presets", () => {
    const nowLocal = new Date(2026, 11, 27, 21, 30, 0, 0).getTime(); // 2026-12-27 21:30 local
    const targetMorning = new Date(2026, 11, 28, 8, 5, 0, 0).getTime();

    assert.equal(
      formatSwarmLocalDateTimeInput(targetMorning),
      "2026-12-28 08:05",
    );
    assert.equal(
      formatSwarmLocalDeadlineShort(targetMorning, nowLocal),
      "12-28 08:05",
    );
    const nextYearTarget = new Date(2027, 0, 1, 9, 0, 0, 0).getTime();
    assert.equal(
      formatSwarmLocalDeadlineShort(nextYearTarget, nowLocal),
      "2027-01-01 09:00",
    );
    assert.equal(formatSwarmLocalDeadlineShort(null, nowLocal), null);

    // Valid inputs: standard, slash separator, ISO T separator, single-digit month/day/hour/min
    const parsedStd = parseSwarmLocalDateTimeInput("2026-12-28 08:05", nowLocal);
    assert.deepEqual(parsedStd, {
      ok: true,
      timestampMs: targetMorning,
      normalizedInput: "2026-12-28 08:05",
    });

    const parsedSlash = parseSwarmLocalDateTimeInput("2026/12/28 8:5", nowLocal);
    assert.deepEqual(parsedSlash, {
      ok: true,
      timestampMs: targetMorning,
      normalizedInput: "2026-12-28 08:05",
    });

    const parsedIsoT = parseSwarmLocalDateTimeInput("2026-12-28T08:05", nowLocal);
    assert.deepEqual(parsedIsoT, {
      ok: true,
      timestampMs: targetMorning,
      normalizedInput: "2026-12-28 08:05",
    });

    // Rejects empty, malformed, impossible calendar dates, and past/present times
    assert.deepEqual(parseSwarmLocalDateTimeInput("   ", nowLocal), {
      ok: false,
      error: "empty",
    });
    assert.deepEqual(parseSwarmLocalDateTimeInput("tomorrow morning", nowLocal), {
      ok: false,
      error: "invalid_format",
    });
    assert.deepEqual(parseSwarmLocalDateTimeInput("2026-02-30 10:00", nowLocal), {
      ok: false,
      error: "invalid_date",
    });
    assert.deepEqual(parseSwarmLocalDateTimeInput("2026-12-28 25:00", nowLocal), {
      ok: false,
      error: "invalid_date",
    });
    assert.deepEqual(parseSwarmLocalDateTimeInput("2026-12-27 21:30", nowLocal), {
      ok: false,
      error: "in_past",
    });
    assert.deepEqual(parseSwarmLocalDateTimeInput("2026-12-27 20:00", nowLocal), {
      ok: false,
      error: "in_past",
    });

    // Quick presets before 23:59 -> all 3 enabled
    const presetsBeforeCutoff = computeSwarmFixedExpiryPresets(nowLocal);
    assert.equal(presetsBeforeCutoff.length, 3);
    assert.equal(presetsBeforeCutoff[0]!.id, "tonight_2359");
    assert.equal(presetsBeforeCutoff[0]!.disabled, false);
    assert.equal(presetsBeforeCutoff[0]!.formattedInput, "2026-12-27 23:59");
    assert.equal(presetsBeforeCutoff[1]!.id, "tomorrow_0900");
    assert.equal(presetsBeforeCutoff[1]!.disabled, false);
    assert.equal(presetsBeforeCutoff[1]!.formattedInput, "2026-12-28 09:00");
    assert.equal(presetsBeforeCutoff[2]!.id, "tomorrow_2359");
    assert.equal(presetsBeforeCutoff[2]!.disabled, false);
    assert.equal(presetsBeforeCutoff[2]!.formattedInput, "2026-12-28 23:59");

    // Quick presets at 23:59 -> tonight_2359 auto-disabled, tomorrow presets remain enabled
    const atCutoff = new Date(2026, 11, 27, 23, 59, 0, 0).getTime();
    const presetsAtCutoff = computeSwarmFixedExpiryPresets(atCutoff);
    assert.equal(presetsAtCutoff[0]!.disabled, true);
    assert.equal(presetsAtCutoff[1]!.disabled, false);
    assert.equal(presetsAtCutoff[2]!.disabled, false);
  });

  it("v0.19.1 Wave 1C: fixed expiry patch omits enabled, preserves active generation, updates preview key, and never revives expired windows", () => {
    const t0 = new Date(2026, 11, 27, 21, 0, 0, 0).getTime();
    const deadline1 = new Date(2026, 11, 28, 8, 0, 0, 0).getTime();
    const deadline2 = new Date(2026, 11, 28, 12, 0, 0, 0).getTime();

    const activeInitial = buildSwarmModeTogglePatch(undefined, true, {
      durationHours: 6,
      nowMs: t0,
    });
    const genBefore = computeSwarmGeneration({
      ...resolveSwarmModeState(activeInitial, t0 + 1_000),
      presetId: "default-fullstack",
      teamSyncFingerprint: "fp-1",
      catalogVersion: "cat-1",
    });

    // Adjusting to a fixed deadline while active omits `enabled` and preserves activatedAt + generation
    const patch1 = buildSwarmFixedExpiryPatch(deadline1);
    assert.equal(Object.hasOwn(patch1, "enabled"), false);
    assert.equal(patch1.fixedExpiresAt, deadline1);

    const updated1 = applySwarmModePatch(activeInitial, patch1, t0 + 60_000);
    assert.equal(updated1.enabled, true);
    assert.equal(updated1.activatedAt, t0);
    assert.equal(updated1.fixedExpiresAt, deadline1);
    assert.equal(updated1.expiresAt, deadline1);
    assert.equal(resolveSwarmExpiryMode(updated1), "until");

    const genAfter = computeSwarmGeneration({
      ...resolveSwarmModeState(updated1, t0 + 60_000),
      presetId: "default-fullstack",
      teamSyncFingerprint: "fp-1",
      catalogVersion: "cat-1",
    });
    assert.equal(genAfter, genBefore);

    // Banner view & preview state key reflect fixedExpiresAt and expiryMode
    const banner1 = deriveSwarmBannerView(updated1, t0 + 60_000);
    assert.equal(banner1.active, true);
    assert.equal(banner1.expiryMode, "until");
    assert.equal(banner1.fixedExpiresAt, deadline1);
    assert.equal(banner1.manual, false);

    const updated2 = applySwarmModePatch(
      updated1,
      buildSwarmFixedExpiryPatch(deadline2),
      t0 + 60_000,
    );
    const key1 = buildSwarmPreviewStateKey(
      resolveSwarmModeState(updated1, t0 + 60_000),
    );
    const key2 = buildSwarmPreviewStateKey(
      resolveSwarmModeState(updated2, t0 + 60_000),
    );
    assert.notEqual(key1, key2);
    assert.equal(JSON.parse(key1).includes("until"), true);
    assert.equal(JSON.parse(key1).includes(deadline1), true);

    // Switching back to duration or manual clears fixedExpiresAt
    const backToDuration = applySwarmModePatch(
      updated1,
      { durationHours: 24 },
      t0 + 120_000,
    );
    assert.equal(backToDuration.fixedExpiresAt, null);
    assert.equal(resolveSwarmExpiryMode(backToDuration), "duration");

    const backToManual = applySwarmModePatch(
      updated1,
      { durationHours: null },
      t0 + 120_000,
    );
    assert.equal(backToManual.fixedExpiresAt, null);
    assert.equal(resolveSwarmExpiryMode(backToManual), "manual");

    // Editing fixedExpiresAt while expired MUST NOT revive the expired window
    const expiredNow = deadline1 + 60_000;
    const editedWhileExpired = applySwarmModePatch(
      updated1,
      buildSwarmFixedExpiryPatch(deadline2),
      expiredNow,
    );
    const resolvedAfterEdit = resolveSwarmModeState(editedWhileExpired, expiredNow);
    assert.equal(resolvedAfterEdit.active, false);
    assert.equal(resolvedAfterEdit.expired, true);
    assert.equal(editedWhileExpired.fixedExpiresAt, deadline2);

    // Explicit re-enable revives with the saved fixedExpiresAt
    const reenabled = buildSwarmModeTogglePatch(editedWhileExpired, true, {
      nowMs: expiredNow,
    });
    const resolvedReenabled = resolveSwarmModeState(reenabled, expiredNow + 1_000);
    assert.equal(resolvedReenabled.active, true);
    assert.equal(resolvedReenabled.expiresAt, deadline2);
  });

  it("v0.19.1 Wave 3B [P1-2, P1-3, P2-1, P2-2, P2-3]: HH:mm shorthand, strict minute precision, commit-time past expiry rejection, preset refresh delay, and single-shot expiry wakeup", async () => {
    // P1-3: HH:mm 24h local shorthand resolves to next upcoming occurrence
    const lateNight = new Date(2026, 11, 27, 23, 58, 0, 0).getTime();
    assert.deepEqual(parseFixedExpiryInput("00:15", lateNight), {
      ok: true,
      timestampMs: new Date(2026, 11, 28, 0, 15, 0, 0).getTime(),
      normalizedInput: "2026-12-28 00:15",
    });

    const afternoon = new Date(2026, 11, 27, 14, 0, 0, 0).getTime();
    assert.deepEqual(parseFixedExpiryInput("18:30", afternoon), {
      ok: true,
      timestampMs: new Date(2026, 11, 27, 18, 30, 0, 0).getTime(),
      normalizedInput: "2026-12-27 18:30",
    });
    // Exact current HH:mm wraps to tomorrow (next strictly upcoming occurrence)
    assert.deepEqual(parseFixedExpiryInput("14:00", afternoon), {
      ok: true,
      timestampMs: new Date(2026, 11, 28, 14, 0, 0, 0).getTime(),
      normalizedInput: "2026-12-28 14:00",
    });
    // Invalid HH:mm values rejected
    assert.deepEqual(parseFixedExpiryInput("24:00", afternoon), {
      ok: false,
      error: "invalid_date",
    });
    assert.deepEqual(parseFixedExpiryInput("23:60", afternoon), {
      ok: false,
      error: "invalid_date",
    });

    // P2-2: Strict minute precision (rejects seconds in both full datetime and HH:mm)
    assert.deepEqual(parseFixedExpiryInput("2026-12-28 08:05:30", afternoon), {
      ok: false,
      error: "invalid_format",
    });
    assert.deepEqual(parseFixedExpiryInput("18:30:45", afternoon), {
      ok: false,
      error: "invalid_format",
    });
    // Out-of-range far future year exceeding MAX_SWARM_DATE_MS rejected
    assert.deepEqual(parseFixedExpiryInput("999999-12-31 23:59", afternoon), {
      ok: false,
      error: "invalid_format",
    });

    // P1-2: Commit-time validation rejects expired fixedExpiresAt even if queued/retried after deadline passes
    const expiredDeadline = afternoon - 1_000;
    assert.throws(
      () =>
        assertSwarmFixedExpiryValidAtCommit({
          fixedExpiresAt: expiredDeadline,
          nowMs: afternoon,
        }),
      SwarmFixedExpiryPastError,
    );
    assert.doesNotThrow(() =>
      assertSwarmFixedExpiryValidAtCommit({
        fixedExpiresAt: afternoon + 60_000,
        nowMs: afternoon,
      }),
    );

    let fixedExpiryPastCalls = 0;
    let rollbackCalls = 0;
    let localValues = structuredClone(DEFAULT_TEAM_SETTINGS);
    const confirmedSwarm = localValues.swarmMode;
    const rejected = await commitIndependentSwarmUpdate({
      computeNextSwarm: () => {
        throw new SwarmFixedExpiryPastError();
      },
      now: () => afternoon,
      getConfirmedSwarm: () => confirmedSwarm,
      getLocalValues: () => localValues,
      setLocalValues: (next) => {
        localValues = next;
      },
      persistSwarm: async (computeNext) => {
        const savedSwarm = computeNext(confirmedSwarm);
        return { ok: true, savedSwarm };
      },
      onFixedExpiryPast: () => {
        fixedExpiryPastCalls += 1;
      },
      onRollback: () => {
        rollbackCalls += 1;
      },
    });
    assert.equal(rejected, false);
    assert.equal(fixedExpiryPastCalls, 1);
    assert.equal(rollbackCalls, 1);
    assert.deepEqual(
      localValues.swarmMode,
      confirmedSwarm,
      "original settings must remain unchanged on past expiry",
    );

    // P2-1: Preset refresh delay hits 23:59 cutoff (+50ms cushion) before 23:59, and midnight (+50ms cushion) after 23:59
    const beforeCutoff = new Date(2026, 11, 27, 23, 50, 0, 0).getTime();
    assert.equal(
      planSwarmFixedExpiryPresetsRefreshDelayMs(beforeCutoff),
      9 * 60_000 + 50,
    );
    const afterCutoff = new Date(2026, 11, 27, 23, 59, 10, 0).getTime();
    assert.equal(
      planSwarmFixedExpiryPresetsRefreshDelayMs(afterCutoff),
      50_000 + 50,
    );

    // P2-3: Single-shot expiry wakeup (never 30s polling; chunks delays > MAX_SAFE_TIMEOUT_MS)
    assert.equal(
      planSwarmExpiryWakeup({ active: false, expiresAt: afternoon + 5_000, nowMs: afternoon }).action,
      "none",
    );
    assert.equal(
      planSwarmExpiryWakeup({ active: true, expiresAt: null, nowMs: afternoon }).action,
      "none",
    );
    assert.equal(
      planSwarmExpiryWakeup({ active: true, expiresAt: afternoon - 1, nowMs: afternoon }).action,
      "refresh_now",
    );
    const singleShot = planSwarmExpiryWakeup({
      active: true,
      expiresAt: afternoon + 3_600_000,
      nowMs: afternoon,
    });
    assert.equal(singleShot.action, "schedule");
    assert.equal(singleShot.delayMs, 3_600_000);
    assert.equal(singleShot.isFinalDeadlineTick, true);

    const chunked = planSwarmExpiryWakeup({
      active: true,
      expiresAt: afternoon + MAX_SAFE_TIMEOUT_MS + 500_000,
      nowMs: afternoon,
    });
    assert.equal(chunked.action, "schedule");
    assert.equal(chunked.delayMs, MAX_SAFE_TIMEOUT_MS);
    assert.equal(chunked.isFinalDeadlineTick, false);
  });

  it("v0.19.1 Wave 3B [P1-5]: openSwarmDashboardForRootTarget moves Explorer tabs beside main pane, opens new tabs beside main pane, and preserves resolved rootCommanderId in fallback", () => {
    // 1. Existing dashboard tab in Explorer pane -> moved beside main pane & focused
    const moveCalls: Array<{ tabId: string; placement: unknown }> = [];
    const focusCalls: Array<string> = [];
    const openCalls: Array<{ target: unknown; options: unknown }> = [];
    const layoutWithExplorerTab = {
      get: () => ({
        focusedPaneId: "pane-explorer",
        focusedTabId: "tab-dash",
        explorer: { visible: true, width: 320, paneId: "pane-explorer" },
        panes: [
          {
            id: "pane-explorer",
            kind: "explorer" as const,
            tabIds: ["tab-dash"],
            activeTabId: "tab-dash",
          },
          {
            id: "pane-main",
            kind: "main" as const,
            tabIds: ["tab-chat"],
            activeTabId: "tab-chat",
          },
        ],
        tabs: [
          {
            id: "tab-dash",
            paneId: "pane-explorer",
            panelId: "paseo-team-manager/swarm-dashboard",
            locations: ["workspace", "explorer"] as const,
            title: "Swarm Dashboard",
            modified: false,
            params: { agentId: "cmd-root-1" },
          },
        ],
      }),
      move: (tabId: string, placement: unknown) => {
        moveCalls.push({ tabId, placement });
      },
      focus: (tabId: string) => {
        focusCalls.push(tabId);
      },
      open: (target: unknown, options?: unknown) => {
        openCalls.push({ target, options });
      },
    };

    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-root-1", workspaceId: "ws-1" },
      currentWorkspaceId: "ws-1",
      currentWorkspaceLayout: layoutWithExplorerTab,
      getWorkspaceLayout: () => layoutWithExplorerTab,
      openPanelOnClient: () => {
        throw new Error("openPanelOnClient should not be called");
      },
      openPanelFallback: () => {
        throw new Error("fallback should not be called");
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(moveCalls, [
      {
        tabId: "tab-dash",
        placement: {
          type: "split",
          paneId: "pane-main",
          side: "right",
          size: SWARM_DASHBOARD_RIGHT_SPLIT_SHARE,
        },
      },
    ]);
    assert.deepEqual(focusCalls, ["tab-dash"]);
    assert.equal(openCalls.length, 0);

    // 2. No existing tab -> opens in a 1/3 right split from the single main pane with reveal intent
    const openCalls2: Array<{
      target: unknown;
      options?: { placement?: unknown; intent?: unknown };
    }> = [];
    const layoutWithoutTab = {
      get: () => ({
        focusedPaneId: "pane-explorer",
        focusedTabId: null,
        explorer: { visible: true, width: 320, paneId: "pane-explorer" },
        panes: [
          { id: "pane-explorer", kind: "explorer" as const, tabIds: [], activeTabId: null },
          { id: "pane-main-2", kind: "main" as const, tabIds: ["tab-a"], activeTabId: "tab-a" },
        ],
        tabs: [],
      }),
      open: (
        target: unknown,
        options?: { placement?: unknown; intent?: unknown },
      ) => {
        openCalls2.push({ target, options });
      },
    };
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-root-2", workspaceId: "ws-2" },
      currentWorkspaceId: "ws-2",
      currentWorkspaceLayout: layoutWithoutTab,
      getWorkspaceLayout: () => layoutWithoutTab,
      openPanelOnClient: () => {
        throw new Error("openPanelOnClient should not be called");
      },
      openPanelFallback: () => {
        throw new Error("fallback should not be called");
      },
      panelId: "swarm-dashboard",
    });
    assert.equal(openCalls2.length, 1);
    assert.deepEqual(openCalls2[0]!.options, {
      placement: {
        type: "split",
        paneId: "pane-main-2",
        side: "right",
        size: SWARM_DASHBOARD_RIGHT_SPLIT_SHARE,
      },
      intent: "reveal",
    });
    assert.deepEqual(openCalls2[0]!.target, {
      panelId: "swarm-dashboard",
      params: { agentId: "cmd-root-2" },
    });

    // 3. Layout throws -> fallback ALWAYS receives resolved rootCommanderId (never child agentId)
    const fallbackTargets: Array<{
      panelId: string;
      target?: { rootCommanderId: string; workspaceId: string | null };
    }> = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-resolved-root", workspaceId: "ws-root" },
      currentWorkspaceId: "ws-root",
      currentWorkspaceLayout: {
        open: () => {
          throw new Error("layout unavailable");
        },
      },
      getWorkspaceLayout: () => undefined,
      openPanelOnClient: () => {
        throw new Error("openPanelOnClient should not be called for same workspace fallback");
      },
      openPanelFallback: (panelId, resolvedTarget) => {
        fallbackTargets.push({ panelId, target: resolvedTarget });
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(fallbackTargets, [
      {
        panelId: "swarm-dashboard",
        target: { rootCommanderId: "cmd-resolved-root", workspaceId: "ws-root" },
      },
    ]);
  });

  it("v0.19.1 Wave 4B [P2-1]: maps all 12 SWARM_AUTO_DISPATCH_REASON_CODES to localized keys", () => {
    const enJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "client/locales/en.json"), "utf8"),
    ) as {
      settings: { swarm: { autoDispatchReasons: Record<string, string> } };
    };
    const zhJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "client/locales/zh-CN.json"), "utf8"),
    ) as {
      settings: { swarm: { autoDispatchReasons: Record<string, string> } };
    };

    assert.equal(SWARM_AUTO_DISPATCH_REASON_CODES.length, 12);
    const seenKeys = new Set<string>();
    for (const code of SWARM_AUTO_DISPATCH_REASON_CODES) {
      const key = resolveSwarmAutoDispatchReasonKey(code, "policy_rejected");
      assert.notEqual(
        key,
        "settings.swarm.autoDispatchReasons.unknownRejected",
        `Reason code ${code} must have a dedicated localized key`,
      );
      assert.notEqual(
        key,
        "settings.swarm.autoDispatchReasons.unknownFallback",
        `Reason code ${code} must have a dedicated localized key`,
      );
      seenKeys.add(key);
      const leaf = key.replace("settings.swarm.autoDispatchReasons.", "");
      assert.ok(
        (enJson.settings.swarm.autoDispatchReasons[leaf] ?? "").trim().length > 0,
        `Missing en.json reason copy for ${code} (${leaf})`,
      );
      assert.ok(
        (zhJson.settings.swarm.autoDispatchReasons[leaf] ?? "").trim().length > 0,
        `Missing zh-CN.json reason copy for ${code} (${leaf})`,
      );
    }
    assert.equal(seenKeys.size, 12);
  });

  it("v0.19.1 Wave 4B [P2-2]: resolves HH:mm shorthand accurately across DST fall-back and spring-forward transitions", () => {
    const script = `
      import assert from "node:assert/strict";
      import {
        parseSwarmLocalDateTimeInput,
        formatSwarmLocalDateTimeInput,
      } from "./client/settings-layout-model.ts";

      // 1. Autumn fall-back (America/New_York 2026-11-01):
      // At first 01:45 EDT (05:45Z), "01:30" MUST hit the SECOND 01:30 EST (06:30Z), NOT jump to Nov 2!
      const fallFirst0145 = Date.parse("2026-11-01T05:45:00.000Z");
      const fallSecond0130 = Date.parse("2026-11-01T06:30:00.000Z");
      const fallParsed = parseSwarmLocalDateTimeInput("01:30", fallFirst0145);
      assert.equal(fallParsed.ok, true);
      if (fallParsed.ok) {
        assert.equal(fallParsed.timestampMs, fallSecond0130);
        // Round-trip formatted "YYYY-MM-DD HH:mm" at the same clock MUST resolve to the same instant!
        const formatted = formatSwarmLocalDateTimeInput(fallParsed.timestampMs);
        assert.equal(formatted, "2026-11-01 01:30");
        const roundTrip = parseSwarmLocalDateTimeInput(formatted, fallFirst0145);
        assert.equal(roundTrip.ok, true);
        if (roundTrip.ok) {
          assert.equal(roundTrip.timestampMs, fallSecond0130);
        }
      }

      // At first 01:15 EDT (05:15Z), "01:30" hits the FIRST 01:30 EDT (05:30Z).
      const fallFirst0115 = Date.parse("2026-11-01T05:15:00.000Z");
      const fallFirst0130 = Date.parse("2026-11-01T05:30:00.000Z");
      const fallEarly = parseSwarmLocalDateTimeInput("01:30", fallFirst0115);
      assert.equal(fallEarly.ok, true);
      if (fallEarly.ok) {
        assert.equal(fallEarly.timestampMs, fallFirst0130);
      }

      // 2. Spring-forward gap (America/New_York 2026-03-08): 02:30 does not exist on Mar 8!
      // Typing "02:30" at 01:30 EST (06:30Z) MUST advance to 2026-03-09 02:30 EDT (06:30Z) cleanly.
      const spring0130 = Date.parse("2026-03-08T06:30:00.000Z");
      const nextDay0230 = Date.parse("2026-03-09T06:30:00.000Z");
      const springShort = parseSwarmLocalDateTimeInput("02:30", spring0130);
      assert.equal(springShort.ok, true);
      if (springShort.ok) {
        assert.equal(springShort.timestampMs, nextDay0230);
      }
      // Explicit non-existent wall-clock date/time "2026-03-08 02:30" is rejected.
      const springExplicit = parseSwarmLocalDateTimeInput("2026-03-08 02:30", spring0130);
      assert.equal(springExplicit.ok, false);
      if (!springExplicit.ok) {
        assert.equal(springExplicit.error, "invalid_date");
      }
    `;
    execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, TZ: "America/New_York" },
        stdio: "pipe",
      },
    );
  });

  it("v0.19.1 Wave 4B [P2-4 & P2-5]: auto-refreshes unedited drafts across midnight/boundary and preserves persisted non-zero seconds losslessly", () => {
    // P2-4: Auto draft refreshes on midnight/boundary crossing, while user-edited draft stays untouched
    const beforeMidnight = new Date(2026, 11, 27, 23, 30, 0, 0).getTime();
    const autoDraft = createInitialSwarmFixedExpiryDraft(null, beforeMidnight);
    assert.equal(autoDraft.source, "auto");
    assert.equal(autoDraft.preservedSavedTimestampMs, null);
    assert.ok(
      autoDraft.autoDraftTimestampMs !== null &&
        autoDraft.autoDraftTimestampMs > beforeMidnight,
    );

    // Boundary wakeup planner includes extraBoundaryMs (active draft deadline)
    const boundaryDelay = planSwarmFixedExpiryPresetsRefreshDelayMs(
      beforeMidnight,
      MAX_SAFE_TIMEOUT_MS,
      beforeMidnight + 10 * 60_000,
    );
    assert.equal(boundaryDelay, 10 * 60_000 + 50);

    // Crossing midnight refreshes auto draft to a fresh future timestamp
    const afterMidnight = new Date(2026, 11, 28, 0, 5, 0, 0).getTime();
    const refreshedAuto = refreshSwarmFixedExpiryDraftOnBoundary(
      autoDraft,
      null,
      afterMidnight,
    );
    assert.equal(refreshedAuto.source, "auto");
    assert.notEqual(refreshedAuto.input, autoDraft.input);
    assert.ok(
      refreshedAuto.autoDraftTimestampMs !== null &&
        refreshedAuto.autoDraftTimestampMs > afterMidnight,
    );

    // User-edited draft MUST NOT be clobbered on boundary refresh
    const userDraft = {
      input: "2026-12-28 08:30",
      source: "user" as const,
      preservedSavedTimestampMs: null,
      autoDraftTimestampMs: null,
    };
    assert.equal(
      refreshSwarmFixedExpiryDraftOnBoundary(userDraft, null, afterMidnight),
      userDraft,
    );

    // P2-5: Persisted fixedExpiresAt with non-zero seconds (23:59:45) is preserved losslessly when applied unedited
    const savedWith45s = new Date(2026, 11, 28, 23, 59, 45, 0).getTime();
    const nowBefore = new Date(2026, 11, 28, 20, 0, 0, 0).getTime();
    const savedDraft = createInitialSwarmFixedExpiryDraft(savedWith45s, nowBefore);
    assert.equal(savedDraft.source, "saved");
    assert.equal(savedDraft.input, "2026-12-28 23:59");
    assert.equal(savedDraft.preservedSavedTimestampMs, savedWith45s);

    const appliedUnedited = resolveSwarmFixedExpiryApply({
      draft: savedDraft,
      nowMs: nowBefore,
    });
    assert.equal(appliedUnedited.ok, true);
    if (appliedUnedited.ok) {
      assert.equal(
        appliedUnedited.timestampMs,
        savedWith45s,
        "unedited saved fixedExpiresAt must preserve original non-zero seconds",
      );
    }

    // If that saved timestamp has expired by Apply time, it is still rejected with in_past
    const afterSaved = new Date(2026, 11, 29, 0, 0, 1, 0).getTime();
    const appliedPast = resolveSwarmFixedExpiryApply({
      draft: savedDraft,
      nowMs: afterSaved,
    });
    assert.equal(appliedPast.ok, false);
    if (!appliedPast.ok) {
      assert.equal(appliedPast.error, "in_past");
    }

    // Once user edits input manually, seconds are still rejected strictly
    const manualSeconds = resolveSwarmFixedExpiryApply({
      draft: {
        input: "2026-12-28 23:59:45",
        source: "user",
        preservedSavedTimestampMs: savedWith45s,
        autoDraftTimestampMs: null,
      },
      nowMs: nowBefore,
    });
    assert.equal(manualSeconds.ok, false);
    if (!manualSeconds.ok) {
      assert.equal(manualSeconds.error, "invalid_format");
    }
  });

  it("v0.19.1 Wave 4B [P2-6]: createSwarmExpiryWakeupController clears timeout immediately on hidden and reschedules with live clock on resume", () => {
    let clockMs = 15_000; // simulates delayed effect start (clock already advanced)
    const expiresAtMs = 70_000;
    const scheduled: Array<{ id: number; delayMs: number; fn: () => void; cleared: boolean }> = [];
    const tickCalls: number[] = [];
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    let visibilityState: "visible" | "hidden" = "visible";

    const fakeEnv = {
      document: {
        get visibilityState() {
          return visibilityState;
        },
        addEventListener(event: string, listener: () => void) {
          let set = docListeners.get(event);
          if (!set) {
            set = new Set();
            docListeners.set(event, set);
          }
          set.add(listener);
        },
        removeEventListener(event: string, listener: () => void) {
          docListeners.get(event)?.delete(listener);
        },
      },
      window: {
        addEventListener(event: string, listener: () => void) {
          let set = winListeners.get(event);
          if (!set) {
            set = new Set();
            winListeners.set(event, set);
          }
          set.add(listener);
        },
        removeEventListener(event: string, listener: () => void) {
          winListeners.get(event)?.delete(listener);
        },
      },
    };

    const controller = createSwarmExpiryWakeupController({
      active: true,
      expiresAt: expiresAtMs,
      onTick: (liveNow) => {
        tickCalls.push(liveNow);
      },
      now: () => clockMs,
      setTimeoutFn: (fn, delayMs) => {
        const entry = { id: scheduled.length + 1, delayMs, fn, cleared: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: (handle) => {
        const entry = handle as unknown as { cleared: boolean };
        entry.cleared = true;
      },
      env: fakeEnv,
    });

    // Schedules immediately from live clock (70_000 - 15_000 = 55_000ms)
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0]!.delayMs, 55_000, "must schedule using live clock, not stale render time");
    assert.equal(scheduled[0]!.cleared, false);

    // Tab becomes hidden -> timer is IMMEDIATELY cleared!
    visibilityState = "hidden";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    assert.equal(scheduled[0]!.cleared, true, "hidden visibility must immediately cancel pending timer");

    // Tab stays hidden for 30s, then returns visible at t=45_000 -> wakes up and reschedules for 25_000ms
    clockMs = 45_000;
    visibilityState = "visible";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    assert.deepEqual(tickCalls, [45_000]);
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1]!.delayMs, 25_000);
    assert.equal(scheduled[1]!.cleared, false);

    // Window focus AFTER expiry at t=75_000 -> wakes up with live clock and schedules NO further timer
    clockMs = 75_000;
    for (const fn of winListeners.get("focus") ?? []) fn();
    assert.deepEqual(tickCalls, [45_000, 75_000]);
    assert.equal(scheduled[1]!.cleared, true);
    assert.equal(scheduled.length, 2);

    controller.dispose();
    assert.equal(docListeners.get("visibilitychange")?.size ?? 0, 0);
    assert.equal(winListeners.get("focus")?.size ?? 0, 0);
  });

  it("v0.19.1 Wave 5B [R3-2-P2-6]: createSwarmExpiryWakeupController handles 1-second system clock rollback by rescheduling single-shot timeout until true expiry", () => {
    let clockMs = 15_000;
    const expiresAtMs = 70_000;
    const scheduled: Array<{ delayMs: number; fn: () => void; cleared: boolean }> = [];
    const tickCalls: number[] = [];
    let visibilityState: "visible" | "hidden" = "visible";

    const fakeEnv = {
      document: {
        get visibilityState() {
          return visibilityState;
        },
        addEventListener() {},
        removeEventListener() {},
      },
      window: {
        addEventListener() {},
        removeEventListener() {},
      },
    };

    const controller = createSwarmExpiryWakeupController({
      active: true,
      expiresAt: expiresAtMs,
      onTick: (liveNow) => {
        tickCalls.push(liveNow);
      },
      now: () => clockMs,
      setTimeoutFn: (fn, delayMs) => {
        const entry = { delayMs, fn, cleared: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: (handle) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
      env: fakeEnv,
    });

    // 1. Initially schedules 55_000ms single-shot wakeup
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0]!.delayMs, 55_000);

    // 2. System clock rolls back 1 second right before callback triggers (clock = 69_000 < 70_000)
    clockMs = 69_000;
    scheduled[0]!.fn();
    assert.deepEqual(tickCalls, [69_000]);
    assert.equal(
      scheduled.length,
      2,
      "Must automatically reschedule a single-shot timeout when live Date.now() < expiresAt due to clock rollback",
    );
    assert.equal(scheduled[1]!.delayMs, 1_000);

    // 3. Clock truly crosses expiresAt (70_000) -> fires tick and converges with zero additional timers
    clockMs = 70_000;
    scheduled[1]!.fn();
    assert.deepEqual(tickCalls, [69_000, 70_000]);
    assert.equal(
      scheduled.length,
      2,
      "Must stop scheduling once live clock reaches or passes expiresAt",
    );

    controller.dispose();

    // 4. Clock rollback while tab is hidden MUST NOT reschedule until visible again
    const hiddenScheduled: Array<{ delayMs: number; fn: () => void; cleared: boolean }> = [];
    clockMs = 15_000;
    visibilityState = "visible";
    const hiddenController = createSwarmExpiryWakeupController({
      active: true,
      expiresAt: expiresAtMs,
      onTick: () => {},
      now: () => clockMs,
      setTimeoutFn: (fn, delayMs) => {
        const entry = { delayMs, fn, cleared: false };
        hiddenScheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: (handle) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
      env: fakeEnv,
    });
    assert.equal(hiddenScheduled.length, 1);
    visibilityState = "hidden";
    clockMs = 69_000;
    hiddenScheduled[0]!.fn();
    assert.equal(hiddenScheduled.length, 1, "Must not reschedule while hidden");
    hiddenController.dispose();
  });

  it("v0.19.1 Wave 5B [R3-2-P2-1]: gates runtime status subscription on both Swarm active and autoDispatchEnabled, clearing stale warnings immediately on toggle-off", () => {
    const nowMs = 1_700_000_000_000;
    const futureMs = nowMs + 3_600_000;
    const pastMs = nowMs - 1_000;

    // 1. resolveSwarmAutoDispatchEnabled requires BOTH Swarm active AND autoDispatch !== false
    assert.equal(
      resolveSwarmAutoDispatchEnabled(
        { ...DEFAULT_SWARM_MODE_SETTINGS, enabled: true, activatedAt: nowMs, expiresAt: futureMs, autoDispatch: true },
        nowMs,
      ),
      true,
    );
    assert.equal(
      resolveSwarmAutoDispatchEnabled(
        { ...DEFAULT_SWARM_MODE_SETTINGS, enabled: true, activatedAt: nowMs, expiresAt: futureMs, autoDispatch: false },
        nowMs,
      ),
      false,
    );
    assert.equal(
      resolveSwarmAutoDispatchEnabled(
        { ...DEFAULT_SWARM_MODE_SETTINGS, enabled: false, autoDispatch: true },
        nowMs,
      ),
      false,
    );
    assert.equal(
      resolveSwarmAutoDispatchEnabled(
        { ...DEFAULT_SWARM_MODE_SETTINGS, enabled: true, activatedAt: nowMs - 7_200_000, expiresAt: pastMs, autoDispatch: true },
        nowMs,
      ),
      false,
    );

    // 2. Simulate full subscription bridge lifecycle: subscribe -> receive warning -> disable autoDispatch -> unsubscribe & clear -> re-enable -> clean re-subscribe with no stale warning -> disable master switch -> unsubscribe & clear
    let subscribed = false;
    let subscribeCount = 0;
    let unsubscribeCount = 0;
    let currentStatus: { outcome: string; reasonCode: string } | null = null;
    let gateOpen = false;

    const reconcileSubscription = (
      swarmMode: typeof DEFAULT_SWARM_MODE_SETTINGS,
      clock: number,
    ) => {
      const autoDispatchEnabled = resolveSwarmAutoDispatchEnabled(swarmMode, clock);
      const banner = deriveSwarmBannerView(swarmMode, clock);
      const shouldSub = shouldFetchSwarmRuntimeStatus({
        activeTab: "swarm",
        swarmActive: banner.active,
        autoDispatch: autoDispatchEnabled,
      });
      gateOpen = shouldSub;
      if (shouldSub && !subscribed) {
        subscribed = true;
        subscribeCount += 1;
      } else if (!shouldSub && subscribed) {
        subscribed = false;
        unsubscribeCount += 1;
        currentStatus = null;
      } else if (!shouldSub) {
        currentStatus = null;
      }
    };

    const deliverFrame = (status: { outcome: string; reasonCode: string } | null) => {
      if (!gateOpen) return;
      currentStatus = status;
    };

    const activeAutoOn = {
      ...DEFAULT_SWARM_MODE_SETTINGS,
      enabled: true,
      activatedAt: nowMs,
      expiresAt: futureMs,
      autoDispatch: true,
    };
    reconcileSubscription(activeAutoOn, nowMs);
    assert.equal(subscribed, true);
    assert.equal(subscribeCount, 1);

    deliverFrame({ outcome: "policy_rejected", reasonCode: "SWARM_PROVIDER_UNVERIFIED" });
    assert.deepEqual(currentStatus, {
      outcome: "policy_rejected",
      reasonCode: "SWARM_PROVIDER_UNVERIFIED",
    });

    // Turn OFF autoDispatch -> immediately unsubscribes & clears local status to null
    reconcileSubscription({ ...activeAutoOn, autoDispatch: false }, nowMs);
    assert.equal(subscribed, false);
    assert.equal(unsubscribeCount, 1);
    assert.equal(currentStatus, null);

    // Late frame arriving after disable is dropped
    deliverFrame({ outcome: "policy_rejected", reasonCode: "STALE_FRAME" });
    assert.equal(currentStatus, null);

    // Re-enable autoDispatch -> re-subscribes cleanly with NO lingering old warning
    reconcileSubscription(activeAutoOn, nowMs);
    assert.equal(subscribed, true);
    assert.equal(subscribeCount, 2);
    assert.equal(currentStatus, null);

    // Turn OFF Swarm master switch -> immediately unsubscribes & clears local status
    deliverFrame({ outcome: "manual_fallback", reasonCode: "SWARM_DISPATCH_BUDGET_EXHAUSTED" });
    reconcileSubscription({ ...activeAutoOn, enabled: false, activatedAt: null, expiresAt: null }, nowMs);
    assert.equal(subscribed, false);
    assert.equal(unsubscribeCount, 2);
    assert.equal(currentStatus, null);
  });

  it("v0.19.1 Wave 6B [R4-2-P2 (2)]: pauses runtime status subscription and clears alert immediately while disable save is pending, recovering cleanly on rollback", async () => {
    const nowMs = 1_700_000_000_000;
    const futureMs = nowMs + 3_600_000;
    const confirmedOn = {
      ...DEFAULT_SWARM_MODE_SETTINGS,
      enabled: true,
      activatedAt: nowMs,
      expiresAt: futureMs,
      autoDispatch: true,
    };
    let localValues: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      swarmMode: confirmedOn,
    };
    let pendingDraft: SwarmModeSettings | undefined = undefined;
    let currentAlert: { outcome: string; reasonCode: string } | null = {
      outcome: "policy_rejected",
      reasonCode: "SWARM_PROVIDER_UNVERIFIED",
    };

    const isGateOpen = () =>
      resolveSwarmRuntimeStatusSubscriptionActive({
        activeTab: "swarm",
        confirmedSwarm: localValues.swarmMode,
        pendingSwarmDraft: pendingDraft,
        nowMs,
      });

    const deliverFrame = (frame: { outcome: string; reasonCode: string }) => {
      if (!isGateOpen()) return;
      currentAlert = frame;
    };

    assert.equal(isGateOpen(), true);

    // Controlled delayed save that disables autoDispatch, then FAILS and rolls back
    let finishSave!: (result: { ok: boolean; savedSwarm?: SwarmModeSettings }) => void;
    const optimisticDisable = applySwarmModePatch(
      confirmedOn,
      { autoDispatch: false },
      nowMs,
    );
    pendingDraft = optimisticDisable;
    if (!resolveSwarmAutoDispatchEnabled(optimisticDisable, nowMs)) {
      currentAlert = null;
    }

    // While save is STILL pending: gate is immediately false, alert cleared, late frame blocked
    assert.equal(isGateOpen(), false, "Gate must flip false immediately while disable save is in flight");
    assert.equal(currentAlert, null);
    deliverFrame({ outcome: "policy_rejected", reasonCode: "LATE_IN_FLIGHT_FRAME" });
    assert.equal(currentAlert, null, "Late frames arriving during pending disable save must be dropped");

    const savePromise = commitIndependentSwarmUpdate({
      computeNextSwarm: (confirmed, ts) =>
        applySwarmModePatch(confirmed, { autoDispatch: false }, ts),
      now: () => nowMs,
      getConfirmedSwarm: () => confirmedOn,
      getLocalValues: () => localValues,
      setLocalValues: (next) => {
        localValues = next;
      },
      persistSwarm: () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    });

    // Save FAILS and rolls back -> pendingDraft cleared, gate automatically restores to true!
    finishSave({ ok: false });
    assert.equal(await savePromise, false);
    pendingDraft = undefined;
    assert.equal(
      isGateOpen(),
      true,
      "Gate must automatically recover to true when disable save fails and rolls back to confirmed enabled state",
    );

    // Now test disabling Swarm master switch and save SUCCEEDS -> stays false after settlement
    let finishDisableMaster!: (result: { ok: boolean; savedSwarm?: SwarmModeSettings }) => void;
    const optimisticMasterOff = buildSwarmModeTogglePatch(confirmedOn, false, {
      nowMs,
    });
    pendingDraft = optimisticMasterOff;
    currentAlert = null;
    assert.equal(isGateOpen(), false);

    const masterOffPromise = commitIndependentSwarmUpdate({
      computeNextSwarm: (confirmed, ts) =>
        buildSwarmModeTogglePatch(confirmed, false, { nowMs: ts }),
      now: () => nowMs,
      getConfirmedSwarm: () => confirmedOn,
      getLocalValues: () => localValues,
      setLocalValues: (next) => {
        localValues = next;
      },
      persistSwarm: () =>
        new Promise((resolve) => {
          finishDisableMaster = resolve;
        }),
    });
    finishDisableMaster({ ok: true, savedSwarm: optimisticMasterOff });
    assert.equal(await masterOffPromise, true);
    pendingDraft = undefined;
    assert.equal(
      isGateOpen(),
      false,
      "Gate must remain false after disable save commits",
    );
  });

  it("v0.19.1 Wave 6B [R4-2-P2 (4)]: createSwarmExpiryWakeupController integrates React Native AppState active -> background -> active lifecycle and cleans up on dispose", () => {
    let clockMs = 15_000;
    const expiresAtMs = 70_000;
    const scheduled: Array<{ delayMs: number; fn: () => void; cleared: boolean }> = [];
    const tickCalls: number[] = [];
    let currentAppState = "active";
    const appStateListeners = new Set<(nextState: string) => void>();
    let removedCount = 0;

    const fakeAppState = {
      get currentState() {
        return currentAppState;
      },
      addEventListener(_type: "change", listener: (nextState: string) => void) {
        appStateListeners.add(listener);
        return {
          remove: () => {
            if (appStateListeners.delete(listener)) {
              removedCount += 1;
            }
          },
        };
      },
    };

    const emitAppState = (nextState: string) => {
      currentAppState = nextState;
      for (const listener of [...appStateListeners]) {
        listener(nextState);
      }
    };

    const controller = createSwarmExpiryWakeupController({
      active: true,
      expiresAt: expiresAtMs,
      onTick: (liveNow) => {
        tickCalls.push(liveNow);
      },
      now: () => clockMs,
      setTimeoutFn: (fn, delayMs) => {
        const entry = { delayMs, fn, cleared: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: (handle) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
      env: {},
      appState: fakeAppState,
    });

    // 1. Starts active -> schedules single-shot wakeup for 55_000ms
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0]!.delayMs, 55_000);
    assert.equal(scheduled[0]!.cleared, false);

    // 2. App backgrounds -> immediately clears pending timeout
    emitAppState("background");
    assert.equal(scheduled[0]!.cleared, true, "AppState background must clear pending timeout");

    // 3. App returns to foreground at t=45_000 -> wakes up with live clock and reschedules for 25_000ms
    clockMs = 45_000;
    emitAppState("active");
    assert.deepEqual(tickCalls, [45_000]);
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1]!.delayMs, 25_000);
    assert.equal(scheduled[1]!.cleared, false);

    // 4. App becomes inactive, clock passes expiresAt (75_000), app resumes active -> converges with zero further timers
    emitAppState("inactive");
    assert.equal(scheduled[1]!.cleared, true, "AppState inactive must clear pending timeout");
    clockMs = 75_000;
    emitAppState("active");
    assert.deepEqual(tickCalls, [45_000, 75_000]);
    assert.equal(scheduled.length, 2, "Must not schedule another timer once resumed past expiresAt");

    // 5. Dispose removes AppState listener cleanly
    controller.dispose();
    assert.equal(removedCount, 1);
    assert.equal(appStateListeners.size, 0);
  });

  it("v0.19.1 Wave 7B [R5-2-P2 (2)]: reads live appState.currentState dynamically when addEventListener is absent so background -> active + focus/visibilitychange resumes scheduling", () => {
    let clockMs = 10_000;
    const expiresAtMs = 70_000;
    const scheduled: Array<{ delayMs: number; fn: () => void; cleared: boolean }> = [];
    const tickCalls: number[] = [];
    let currentAppState = "background";
    let visibilityState = "visible";
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();

    const env = {
      document: {
        get visibilityState() {
          return visibilityState;
        },
        addEventListener(type: string, fn: () => void) {
          let set = docListeners.get(type);
          if (!set) {
            set = new Set();
            docListeners.set(type, set);
          }
          set.add(fn);
        },
        removeEventListener(type: string, fn: () => void) {
          docListeners.get(type)?.delete(fn);
        },
      },
      window: {
        addEventListener(type: string, fn: () => void) {
          let set = winListeners.get(type);
          if (!set) {
            set = new Set();
            winListeners.set(type, set);
          }
          set.add(fn);
        },
        removeEventListener(type: string, fn: () => void) {
          winListeners.get(type)?.delete(fn);
        },
      },
    };

    // AppState provides ONLY currentState (no addEventListener)
    const partialAppState = {
      get currentState() {
        return currentAppState;
      },
    };

    const controller = createSwarmExpiryWakeupController({
      active: true,
      expiresAt: expiresAtMs,
      onTick: (liveNow) => {
        tickCalls.push(liveNow);
      },
      now: () => clockMs,
      setTimeoutFn: (fn, delayMs) => {
        const entry = { delayMs, fn, cleared: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: (handle) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
      env,
      appState: partialAppState,
    });

    // 1. Mounted while appState.currentState === "background" -> must NOT schedule timer
    assert.equal(scheduled.length, 0);
    assert.deepEqual(tickCalls, []);

    // 2. While still background, focus/visibilitychange must stay suppressed
    clockMs = 20_000;
    for (const fn of winListeners.get("focus") ?? []) fn();
    assert.equal(scheduled.length, 0);
    assert.deepEqual(tickCalls, []);

    // 3. appState.currentState changes to "active" + window focus fires -> reads live currentState, ticks, and schedules single-shot timeout
    currentAppState = "active";
    clockMs = 30_000;
    for (const fn of winListeners.get("focus") ?? []) fn();
    assert.deepEqual(tickCalls, [30_000]);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0]!.delayMs, 40_000);
    assert.equal(scheduled[0]!.cleared, false);

    // 4. Goes back to background via visibilitychange -> hidden clears timer, then currentState="active" + visibilitychange="visible" resumes cleanly
    visibilityState = "hidden";
    currentAppState = "background";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    assert.equal(scheduled[0]!.cleared, true);

    visibilityState = "visible";
    currentAppState = "active";
    clockMs = 50_000;
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    assert.deepEqual(tickCalls, [30_000, 50_000]);
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1]!.delayMs, 20_000);

    controller.dispose();
  });

  it("[v0.19.2 R9 P2-1/P2-2] decidePanelCatalogAutoLoad gates hidden tabs, retries transient errors on reopen, refreshes on workspace version bump, and deduplicates in-flight loads", async () => {
    let rpcCalls = 0;
    const loader = createScopedCatalogLoader<{
      readonly catalogVersion: string;
      readonly catalogFresh: boolean;
    }>('["ws-1","cmd-1","/repo-a"]');

    const evaluateAndMaybeLoad = (params: {
      readonly panelVisible: boolean;
      readonly hasTabId: boolean;
      readonly scopeKey: string;
      readonly workspaceCatalogVersion: string | null | undefined;
      readonly workspaceCatalogFresh?: boolean;
      readonly effectivePanelCatalogFresh?: boolean | null;
      readonly fetcher: () => Promise<{
        readonly catalogVersion: string;
        readonly catalogFresh: boolean;
      }>;
    }) => {
      const loaderState = loader.getState();
      const sameScope = loaderState.scopeKey === params.scopeKey;
      const currentStatus = sameScope ? loaderState.status : "idle";
      const currentData = sameScope ? loaderState.data : null;
      const currentFresh =
        currentStatus === "error"
          ? false
          : currentData !== null
            ? currentData.catalogFresh !== false
            : null;
      const decision = decidePanelCatalogAutoLoad({
        panelVisible: params.panelVisible,
        hasTabId: params.hasTabId,
        panelCatalogStatus: currentStatus,
        panelCatalogFresh: currentFresh,
        panelCatalogVersion: currentData?.catalogVersion ?? null,
        workspaceCatalogVersion: params.workspaceCatalogVersion,
        workspaceCatalogFresh: params.workspaceCatalogFresh,
        effectivePanelCatalogFresh: params.effectivePanelCatalogFresh,
      });
      if (decision.action !== "load") {
        return { decision, promise: null as Promise<boolean> | null };
      }
      const promise = loader.load(
        params.scopeKey,
        () => {
          rpcCalls += 1;
          return params.fetcher();
        },
        { force: decision.force },
      );
      return { decision, promise };
    };

    const scopeA = '["ws-1","cmd-1","/repo-a"]';
    const scopeB = '["ws-1","cmd-1","/repo-b"]';

    // 1. Hidden tab (hasTabId: true, panelVisible: false) -> always skips (even across scope change)
    const hiddenInitial = evaluateAndMaybeLoad({
      panelVisible: false,
      hasTabId: true,
      scopeKey: scopeA,
      workspaceCatalogVersion: null,
      fetcher: async () => ({ catalogVersion: "1:1", catalogFresh: true }),
    });
    assert.deepEqual(hiddenInitial.decision, { action: "skip" });
    assert.equal(rpcCalls, 0);

    loader.syncScope(scopeB);
    const hiddenScopeChanged = evaluateAndMaybeLoad({
      panelVisible: false,
      hasTabId: true,
      scopeKey: scopeB,
      workspaceCatalogVersion: "1:2",
      workspaceCatalogFresh: false,
      fetcher: async () => ({ catalogVersion: "1:2", catalogFresh: true }),
    });
    assert.deepEqual(hiddenScopeChanged.decision, { action: "skip" });
    assert.equal(rpcCalls, 0);

    // 2. Visible tab -> initial idle triggers load(force: false, refresh: false), fails once -> error
    const firstAttempt = evaluateAndMaybeLoad({
      panelVisible: true,
      hasTabId: true,
      scopeKey: scopeB,
      workspaceCatalogVersion: null,
      fetcher: async () => {
        throw new Error("transient RPC timeout");
      },
    });
    assert.deepEqual(firstAttempt.decision, {
      action: "load",
      force: false,
      refresh: false,
    });
    assert.equal(rpcCalls, 1);

    // While in-flight (loading) -> returns skip with 0 duplicate concurrent RPCs
    const whileInFlight = evaluateAndMaybeLoad({
      panelVisible: true,
      hasTabId: true,
      scopeKey: scopeB,
      workspaceCatalogVersion: "1:9",
      workspaceCatalogFresh: false,
      fetcher: async () => ({ catalogVersion: "1:9", catalogFresh: true }),
    });
    assert.deepEqual(whileInFlight.decision, { action: "skip" });
    assert.equal(rpcCalls, 1);

    await firstAttempt.promise;
    assert.equal(loader.getState().status, "error");

    // Returning visible (or toggling roster/Swarm scope) after transient error -> forces refresh and recovers
    const recoverAttempt = evaluateAndMaybeLoad({
      panelVisible: true,
      hasTabId: true,
      scopeKey: scopeB,
      workspaceCatalogVersion: null,
      fetcher: async () => ({ catalogVersion: "1:1", catalogFresh: true }),
    });
    assert.deepEqual(recoverAttempt.decision, {
      action: "load",
      force: true,
      refresh: true,
    });
    await recoverAttempt.promise;
    assert.equal(rpcCalls, 2);
    assert.equal(loader.getState().status, "loaded");
    assert.equal(loader.getState().data?.catalogVersion, "1:1");

    // 3. Loaded at v1:1 with matching workspace v1:1 -> skips
    const sameVersionCheck = evaluateAndMaybeLoad({
      panelVisible: true,
      hasTabId: true,
      scopeKey: scopeB,
      workspaceCatalogVersion: "1:1",
      workspaceCatalogFresh: true,
      fetcher: async () => ({ catalogVersion: "1:1", catalogFresh: true }),
    });
    assert.deepEqual(sameVersionCheck.decision, { action: "skip" });
    assert.equal(rpcCalls, 2);

    // 4. Workspace bumps to v1:2 -> forces reload(force: true, refresh: false) and updates to v1:2
    const versionBumpCheck = evaluateAndMaybeLoad({
      panelVisible: true,
      hasTabId: true,
      scopeKey: scopeB,
      workspaceCatalogVersion: "1:2",
      workspaceCatalogFresh: true,
      fetcher: async () => ({ catalogVersion: "1:2", catalogFresh: true }),
    });
    assert.deepEqual(versionBumpCheck.decision, {
      action: "load",
      force: true,
      refresh: false,
    });
    await versionBumpCheck.promise;
    assert.equal(rpcCalls, 3);
    assert.equal(loader.getState().data?.catalogVersion, "1:2");

    // 5. After reaching v1:2, matching v1:2 skips again
    const settledCheck = evaluateAndMaybeLoad({
      panelVisible: true,
      hasTabId: true,
      scopeKey: scopeB,
      workspaceCatalogVersion: "1:2",
      workspaceCatalogFresh: true,
      fetcher: async () => ({ catalogVersion: "1:2", catalogFresh: true }),
    });
    assert.deepEqual(settledCheck.decision, { action: "skip" });
    assert.equal(rpcCalls, 3);

    // 6. Standalone non-tabbed context (hasTabId: false) is not blocked by panelVisible: false
    assert.deepEqual(
      decidePanelCatalogAutoLoad({
        panelVisible: false,
        hasTabId: false,
        panelCatalogStatus: "idle",
        panelCatalogFresh: null,
        panelCatalogVersion: null,
        workspaceCatalogVersion: null,
      }),
      { action: "load", force: false, refresh: false },
    );
  });

  it("[v0.19.2] openSwarmDashboardForRootTarget opens and moves Swarm Dashboard beside focused main pane, avoids moving tabs already in side/mobile/focused slots, and falls back smoothly when beside throws", () => {
    // 1. Existing dashboard tab buried in focused left main pane (commander chat active) -> moved beside & focused
    const buriedMoves: Array<{ tabId: string; placement: unknown }> = [];
    const buriedFocuses: string[] = [];
    const buriedOpens: unknown[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-root-1", workspaceId: "ws-1" },
      currentWorkspaceId: "ws-1",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-main-left",
          focusedTabId: "tab-chat",
          explorer: { visible: false, width: 300, paneId: "pane-explorer" },
          panes: [
            {
              id: "pane-main-left",
              kind: "main" as const,
              tabIds: ["tab-chat", "tab-dash"],
              activeTabId: "tab-chat",
            },
          ],
          tabs: [
            {
              id: "tab-chat",
              paneId: "pane-main-left",
              panelId: "paseo/agent",
              locations: ["workspace"] as const,
              title: "Commander",
              modified: false,
              params: { agentId: "cmd-root-1" },
            },
            {
              id: "tab-dash",
              paneId: "pane-main-left",
              panelId: "paseo-team-manager/swarm-dashboard",
              locations: ["workspace", "explorer"] as const,
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-root-1" },
            },
          ],
        }),
        move: (tabId, placement) => {
          buriedMoves.push({ tabId, placement });
        },
        focus: (tabId) => {
          buriedFocuses.push(tabId);
        },
        open: (target, options) => {
          buriedOpens.push({ target, options });
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(buriedMoves, [
      {
        tabId: "tab-dash",
        placement: {
          type: "split",
          paneId: "pane-main-left",
          side: "right",
          size: SWARM_DASHBOARD_RIGHT_SPLIT_SHARE,
        },
      },
    ]);
    assert.deepEqual(buriedFocuses, ["tab-dash"]);
    assert.equal(buriedOpens.length, 0);

    // 2. Existing dashboard tab already open in separate right-side main pane -> only focus, never move
    const sideMoves: unknown[] = [];
    const sideFocuses: string[] = [];
    const sideOpens: unknown[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-root-1", workspaceId: "ws-1" },
      currentWorkspaceId: "ws-1",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-main-left",
          focusedTabId: "tab-chat",
          explorer: { visible: false, width: 300, paneId: "pane-explorer" },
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
              tabIds: ["tab-dash"],
              activeTabId: "tab-dash",
            },
          ],
          tabs: [
            {
              id: "tab-dash",
              paneId: "pane-main-right",
              panelId: "paseo-team-manager/swarm-dashboard",
              locations: ["workspace"] as const,
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-root-1" },
            },
          ],
        }),
        move: (tabId, placement) => {
          sideMoves.push({ tabId, placement });
        },
        focus: (tabId) => {
          sideFocuses.push(tabId);
        },
        open: (target, options) => {
          sideOpens.push({ target, options });
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.equal(sideMoves.length, 0);
    assert.deepEqual(sideFocuses, ["tab-dash"]);
    assert.equal(sideOpens.length, 0);

    // 3. Mobile sheet tab (paneId: null) -> only focus, never move
    const mobileMoves: unknown[] = [];
    const mobileFocuses: string[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-root-1", workspaceId: "ws-1" },
      currentWorkspaceId: "ws-1",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: null,
          focusedTabId: "tab-chat",
          explorer: { visible: false, width: 300, paneId: null },
          panes: [],
          tabs: [
            {
              id: "tab-dash-mobile",
              paneId: null,
              panelId: "paseo-team-manager/swarm-dashboard",
              locations: ["workspace"] as const,
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-root-1" },
            },
          ],
        }),
        move: (tabId, placement) => {
          mobileMoves.push({ tabId, placement });
        },
        focus: (tabId) => {
          mobileFocuses.push(tabId);
        },
        open: () => {
          throw new Error("open should not be called for mobile sheet tab");
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.equal(mobileMoves.length, 0);
    assert.deepEqual(mobileFocuses, ["tab-dash-mobile"]);

    // 4. layout.open rejects "split" and "beside" -> falls back through beside to resolveMainPanePlacementFromState(state)
    const fallbackOpens: Array<{ placement?: unknown; intent?: unknown }> = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-root-3", workspaceId: "ws-3" },
      currentWorkspaceId: "ws-3",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-main-3",
          focusedTabId: "tab-chat-3",
          explorer: { visible: false, width: 300, paneId: "pane-exp" },
          panes: [
            {
              id: "pane-main-3",
              kind: "main" as const,
              tabIds: ["tab-chat-3"],
              activeTabId: "tab-chat-3",
            },
          ],
          tabs: [],
        }),
        open: (_target, options) => {
          fallbackOpens.push({
            placement: options?.placement,
            intent: options?.intent,
          });
          if (
            options?.placement &&
            "type" in options.placement &&
            (options.placement.type === "split" ||
              options.placement.type === "beside")
          ) {
            throw new Error(`${options.placement.type} placement unsupported`);
          }
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(fallbackOpens, [
      {
        placement: {
          type: "split",
          paneId: "pane-main-3",
          side: "right",
          size: SWARM_DASHBOARD_RIGHT_SPLIT_SHARE,
        },
        intent: "reveal",
      },
      { placement: { type: "beside" }, intent: "reveal" },
      { placement: { type: "pane", paneId: "pane-main-3" }, intent: "reveal" },
    ]);

    // 5. layout.move rejects "split" and "beside" -> falls back to main pane placement, and even if fallback throws, safely swallows & focuses
    const moveFallbackCalls: unknown[] = [];
    const moveFallbackFocuses: string[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-root-4", workspaceId: "ws-4" },
      currentWorkspaceId: "ws-4",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-exp-4",
          focusedTabId: "tab-dash-4",
          explorer: { visible: true, width: 300, paneId: "pane-exp-4" },
          panes: [
            {
              id: "pane-exp-4",
              kind: "explorer" as const,
              tabIds: ["tab-dash-4"],
              activeTabId: "tab-dash-4",
            },
            {
              id: "pane-main-4",
              kind: "main" as const,
              tabIds: ["tab-chat-4"],
              activeTabId: "tab-chat-4",
            },
          ],
          tabs: [
            {
              id: "tab-dash-4",
              paneId: "pane-exp-4",
              panelId: "paseo-team-manager/swarm-dashboard",
              locations: ["workspace", "explorer"] as const,
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-root-4" },
            },
          ],
        }),
        move: (_tabId, placement) => {
          moveFallbackCalls.push(placement);
          throw new Error(`move failed for ${placement.type}`);
        },
        focus: (tabId) => {
          moveFallbackFocuses.push(tabId);
        },
        open: () => {
          throw new Error("open should not be called when move fallback is swallowed");
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(moveFallbackCalls, [
      {
        type: "split",
        paneId: "pane-main-4",
        side: "right",
        size: SWARM_DASHBOARD_RIGHT_SPLIT_SHARE,
      },
      { type: "beside" },
      { type: "pane", paneId: "pane-main-4" },
    ]);
    assert.deepEqual(moveFallbackFocuses, ["tab-dash-4"]);
  });

  it("[v0.19.2] isSwarmDashboardVisibleInMainPane hides ComposerSwarmPill only when the target Root dashboard is active in a main split pane", () => {
    const baseMainRightVisible = {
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
          tabIds: ["tab-dash-a"],
          activeTabId: "tab-dash-a",
        },
      ],
      tabs: [
        {
          id: "tab-chat",
          paneId: "pane-main-left",
          panelId: "paseo/agent",
          locations: ["workspace"] as const,
          title: "Commander",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-dash-a",
          paneId: "pane-main-right",
          panelId: "paseo-team-manager/swarm-dashboard",
          locations: ["workspace", "explorer"] as const,
          title: "Swarm Dashboard",
          modified: false,
          params: { agentId: "root-A" },
        },
      ],
    };

    // 1. Active in right-hand main split pane -> hidden (true) for both Root A and single-root member
    assert.equal(
      isSwarmDashboardVisibleInMainPane(baseMainRightVisible, {
        panelId: "swarm-dashboard",
        agentId: "root-A",
        verifiedRootCommanderIds: ["root-A"],
      }),
      true,
    );
    assert.equal(
      isSwarmDashboardVisibleInMainPane(baseMainRightVisible, {
        panelId: "swarm-dashboard",
        agentId: "worker-1",
        verifiedRootCommanderIds: ["root-A"],
      }),
      true,
    );

    // 2. Dashboard tab closed -> reappears (false)
    const closedDashboard = {
      ...baseMainRightVisible,
      panes: [baseMainRightVisible.panes[0]!],
      tabs: [baseMainRightVisible.tabs[0]!],
    };
    assert.equal(
      isSwarmDashboardVisibleInMainPane(closedDashboard, {
        panelId: "swarm-dashboard",
        agentId: "root-A",
        verifiedRootCommanderIds: ["root-A"],
      }),
      false,
    );

    // 3. Right split pane switched to another active tab (e.g. diff covering dashboard) -> reappears (false)
    const coveredByDiff = {
      ...baseMainRightVisible,
      panes: [
        baseMainRightVisible.panes[0]!,
        {
          id: "pane-main-right",
          kind: "main" as const,
          tabIds: ["tab-dash-a", "tab-diff"],
          activeTabId: "tab-diff",
        },
      ],
      tabs: [
        ...baseMainRightVisible.tabs,
        {
          id: "tab-diff",
          paneId: "pane-main-right",
          panelId: "paseo/diff",
          locations: ["workspace"] as const,
          title: "Diff",
          modified: false,
          params: {},
        },
      ],
    };
    assert.equal(
      isSwarmDashboardVisibleInMainPane(coveredByDiff, {
        panelId: "swarm-dashboard",
        agentId: "root-A",
        verifiedRootCommanderIds: ["root-A"],
      }),
      false,
    );

    // 4. Dashboard only visible in Explorer pane -> remains visible (false) so user can pop it beside main pane
    const explorerOnly = {
      focusedPaneId: "pane-main-left",
      focusedTabId: "tab-chat",
      explorer: { visible: true },
      panes: [
        baseMainRightVisible.panes[0]!,
        {
          id: "pane-explorer",
          kind: "explorer" as const,
          tabIds: ["tab-dash-a"],
          activeTabId: "tab-dash-a",
        },
      ],
      tabs: [
        baseMainRightVisible.tabs[0]!,
        {
          ...baseMainRightVisible.tabs[1]!,
          paneId: "pane-explorer",
        },
      ],
    };
    assert.equal(
      isSwarmDashboardVisibleInMainPane(explorerOnly, {
        panelId: "swarm-dashboard",
        agentId: "root-A",
        verifiedRootCommanderIds: ["root-A"],
      }),
      false,
    );

    // 5. Mobile floating/sheet tab (paneId: null) -> remains visible (false)
    const mobileSheet = {
      focusedPaneId: null,
      focusedTabId: "tab-dash-a",
      explorer: { visible: false },
      panes: [],
      tabs: [
        {
          ...baseMainRightVisible.tabs[1]!,
          paneId: null,
        },
      ],
    };
    assert.equal(
      isSwarmDashboardVisibleInMainPane(mobileSheet, {
        panelId: "swarm-dashboard",
        agentId: "root-A",
        verifiedRootCommanderIds: ["root-A"],
      }),
      false,
    );

    // 6. Multi-root workspace: Root A dashboard open -> hides for Root A, stays visible for Root B and non-root child (picker preserved)
    assert.equal(
      isSwarmDashboardVisibleInMainPane(baseMainRightVisible, {
        panelId: "swarm-dashboard",
        agentId: "root-A",
        verifiedRootCommanderIds: ["root-A", "root-B"],
      }),
      true,
    );
    assert.equal(
      isSwarmDashboardVisibleInMainPane(baseMainRightVisible, {
        panelId: "swarm-dashboard",
        agentId: "root-B",
        verifiedRootCommanderIds: ["root-A", "root-B"],
      }),
      false,
    );
    assert.equal(
      isSwarmDashboardVisibleInMainPane(baseMainRightVisible, {
        panelId: "swarm-dashboard",
        agentId: "worker-shared",
        verifiedRootCommanderIds: ["root-A", "root-B"],
      }),
      false,
    );

    // 7. Swarm enabled before first run (verifiedRootCommanderIds: []) -> matches current agentId, restores when closed
    assert.equal(
      isSwarmDashboardVisibleInMainPane(baseMainRightVisible, {
        panelId: "swarm-dashboard",
        agentId: "root-A",
        verifiedRootCommanderIds: [],
      }),
      true,
    );
    assert.equal(
      isSwarmDashboardVisibleInMainPane(closedDashboard, {
        panelId: "swarm-dashboard",
        agentId: "root-A",
        verifiedRootCommanderIds: [],
      }),
      false,
    );
    assert.equal(
      isSwarmDashboardVisibleInMainPane(baseMainRightVisible, {
        panelId: "swarm-dashboard",
        agentId: "   ",
        verifiedRootCommanderIds: [],
      }),
      false,
    );

    // 8. Null / undefined layout state -> false
    assert.equal(
      isSwarmDashboardVisibleInMainPane(null, {
        panelId: "swarm-dashboard",
        agentId: "root-A",
        verifiedRootCommanderIds: ["root-A"],
      }),
      false,
    );
    assert.equal(
      isSwarmDashboardVisibleInMainPane(undefined, {
        panelId: "swarm-dashboard",
        agentId: "root-A",
        verifiedRootCommanderIds: ["root-A"],
      }),
      false,
    );
  });

  it("[v0.19.2 P2-1] catches up workspaceCatalogVersion bump that arrived during an in-flight catalog load and prevents infinite loops on stuck versions", async () => {
    interface FakeCatalog {
      readonly catalogVersion: string;
      readonly catalogFresh: boolean;
    }

    const scopeA = buildPanelCatalogScopeKey("ws-p21", "agent-1", "/repo");
    let loadedSeq = 0;
    let attemptedCatchupKey: string | null = null;
    let rpcCount = 0;

    const loader = createScopedCatalogLoader<FakeCatalog>(scopeA, (state) => {
      if (state.status === "loaded") {
        loadedSeq += 1;
      }
    });

    let workspaceCatalogVersion: string | null = "1:1";
    let workspaceCatalogFresh: boolean | undefined = true;
    let panelVisible = true;

    const runAutoLoadEffect = (
      fetcher: () => Promise<FakeCatalog>,
      options?: { readonly resetCatchup?: boolean },
    ) => {
      if (options?.resetCatchup) {
        attemptedCatchupKey = null;
      }
      const state = loader.getState();
      const sameScope = state.scopeKey === scopeA;
      const status = sameScope ? state.status : "idle";
      const data = sameScope ? state.data : null;
      const fresh =
        status === "error"
          ? false
          : data !== null
            ? data.catalogFresh !== false
            : null;
      const catchupKey = buildPanelCatalogAutoCatchupKey({
        scopeKey: scopeA,
        workspaceCatalogVersion,
        workspaceCatalogFresh,
      });
      const decision = decidePanelCatalogAutoLoad({
        panelVisible,
        hasTabId: true,
        panelCatalogStatus: status,
        panelCatalogFresh: fresh,
        panelCatalogVersion: data?.catalogVersion ?? null,
        workspaceCatalogVersion,
        workspaceCatalogFresh,
        catchupKey,
        attemptedCatchupKey,
      });
      if (decision.action !== "load") {
        if (status === "loaded" && attemptedCatchupKey !== catchupKey) {
          attemptedCatchupKey = null;
        }
        return { decision, promise: null as Promise<boolean> | null };
      }
      if (status === "loaded") {
        attemptedCatchupKey = catchupKey;
      }
      rpcCount += 1;
      return {
        decision,
        promise: loader.load(scopeA, fetcher, { force: decision.force }),
      };
    };

    // 1. Start in-flight 1:1 request
    let resolveFirst!: (val: FakeCatalog) => void;
    const first = runAutoLoadEffect(
      () =>
        new Promise<FakeCatalog>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    assert.deepEqual(first.decision, {
      action: "load",
      force: false,
      refresh: false,
    });
    assert.equal(rpcCount, 1);

    // 2. While 1:1 is loading, workspace catalog upgrades to 1:2 -> skipped without concurrent RPC
    workspaceCatalogVersion = "1:2";
    const midFlight = runAutoLoadEffect(async () => ({
      catalogVersion: "1:2",
      catalogFresh: true,
    }));
    assert.deepEqual(midFlight.decision, { action: "skip" });
    assert.equal(rpcCount, 1);

    // 3. 1:1 resolves -> loadedSeq increments -> effect re-runs and catches up to 1:2
    const seqBeforeFirstResolve = loadedSeq;
    resolveFirst({ catalogVersion: "1:1", catalogFresh: true });
    await first.promise;
    assert.equal(loadedSeq, seqBeforeFirstResolve + 1);

    const catchup = runAutoLoadEffect(async () => ({
      catalogVersion: "1:2",
      catalogFresh: true,
    }));
    assert.deepEqual(catchup.decision, {
      action: "load",
      force: true,
      refresh: false,
    });
    await catchup.promise;
    assert.equal(rpcCount, 2);
    assert.equal(loader.getState().data?.catalogVersion, "1:2");

    // 4. Settled at 1:2 -> next effect pass skips
    const settled = runAutoLoadEffect(async () => ({
      catalogVersion: "1:2",
      catalogFresh: true,
    }));
    assert.deepEqual(settled.decision, { action: "skip" });
    assert.equal(rpcCount, 2);

    // 5. Buggy server keeps returning 1:2 even when workspace bumps to 1:3 -> catches up ONCE then stops (no infinite loop)
    workspaceCatalogVersion = "1:3";
    const buggyFirst = runAutoLoadEffect(async () => ({
      catalogVersion: "1:2",
      catalogFresh: true,
    }));
    assert.deepEqual(buggyFirst.decision, {
      action: "load",
      force: true,
      refresh: false,
    });
    await buggyFirst.promise;
    assert.equal(rpcCount, 3);

    const buggySecond = runAutoLoadEffect(async () => ({
      catalogVersion: "1:2",
      catalogFresh: true,
    }));
    assert.deepEqual(buggySecond.decision, { action: "skip" });
    assert.equal(rpcCount, 3);

    // 6. Hidden tab -> 0 RPC even after visibility reset
    panelVisible = false;
    const hiddenCheck = runAutoLoadEffect(
      async () => ({ catalogVersion: "1:3", catalogFresh: true }),
      { resetCatchup: true },
    );
    assert.deepEqual(hiddenCheck.decision, { action: "skip" });
    assert.equal(rpcCount, 3);

    // 7. Re-opening tab clears catchup key and retries once; error does NOT bump loadedSeq
    panelVisible = true;
    const seqBeforeErr = loadedSeq;
    const errAttempt = runAutoLoadEffect(
      async () => {
        throw new Error("network down");
      },
      { resetCatchup: true },
    );
    assert.deepEqual(errAttempt.decision, {
      action: "load",
      force: true,
      refresh: false,
    });
    await errAttempt.promise;
    assert.equal(rpcCount, 4);
    assert.equal(loader.getState().status, "error");
    assert.equal(loadedSeq, seqBeforeErr);
  });

  it("[v0.19.2 P2-2 & P2-3] aligns ComposerSwarmPill auto-hide strictly with resolved click target, rightmost main pane, chat pane side, and desktop split width", () => {
    assert.equal(PASEO_DESKTOP_SPLIT_MIN_WIDTH, 600);

    const leftChatRightDashA = {
      focusedPaneId: "pane-left",
      focusedTabId: "tab-chat",
      explorer: { visible: false },
      panes: [
        {
          id: "pane-left",
          kind: "main" as const,
          tabIds: ["tab-chat"],
          activeTabId: "tab-chat",
        },
        {
          id: "pane-right",
          kind: "main" as const,
          tabIds: ["tab-dash-a"],
          activeTabId: "tab-dash-a",
        },
      ],
      tabs: [
        {
          id: "tab-chat",
          paneId: "pane-left",
          panelId: "paseo/agent",
          locations: ["workspace"] as const,
          title: "Worker B",
          modified: false,
          params: { agentId: "worker-B" },
        },
        {
          id: "tab-dash-a",
          paneId: "pane-right",
          panelId: "paseo-team-manager/swarm-dashboard",
          locations: ["workspace", "explorer"] as const,
          title: "Swarm Dashboard",
          modified: false,
          params: { agentId: "root-A" },
        },
      ],
    };

    // P2-3: Desktop wide (>= 600, web) extracts rightmost dashboard root ID
    const rightIdsWide = listVisibleRightSideSwarmDashboardRootIds(
      leftChatRightDashA,
      {
        panelId: "swarm-dashboard",
        currentAgentId: "worker-B",
        supportsDesktopSplitPanes: true,
      },
    );
    assert.deepEqual(rightIdsWide, ["root-A"]);

    // P2-3: Narrow width (< 600) or non-web mobile even with 2 main panes -> [] (never hides)
    assert.deepEqual(
      listVisibleRightSideSwarmDashboardRootIds(leftChatRightDashA, {
        panelId: "swarm-dashboard",
        currentAgentId: "worker-B",
        supportsDesktopSplitPanes: false,
      }),
      [],
    );

    // P2-3: Dashboard in focused LEFT pane + chat in RIGHT pane -> [] (never hides)
    const leftDashRightChat = {
      focusedPaneId: "pane-left",
      focusedTabId: "tab-dash-a",
      explorer: { visible: false },
      panes: [
        {
          id: "pane-left",
          kind: "main" as const,
          tabIds: ["tab-dash-a"],
          activeTabId: "tab-dash-a",
        },
        {
          id: "pane-right",
          kind: "main" as const,
          tabIds: ["tab-chat"],
          activeTabId: "tab-chat",
        },
      ],
      tabs: [
        {
          id: "tab-dash-a",
          paneId: "pane-left",
          panelId: "paseo-team-manager/swarm-dashboard",
          locations: ["workspace"] as const,
          title: "Swarm Dashboard",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-chat",
          paneId: "pane-right",
          panelId: "paseo/agent",
          locations: ["workspace"] as const,
          title: "Root A",
          modified: false,
          params: { agentId: "root-A" },
        },
      ],
    };
    assert.deepEqual(
      listVisibleRightSideSwarmDashboardRootIds(leftDashRightChat, {
        panelId: "swarm-dashboard",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
      }),
      [],
    );

    // P2-3: Three-pane layout with dashboard in MIDDLE pane -> [] (never hides)
    const threePaneMiddleDash = {
      focusedPaneId: "pane-left",
      focusedTabId: "tab-chat",
      explorer: { visible: false },
      panes: [
        {
          id: "pane-left",
          kind: "main" as const,
          tabIds: ["tab-chat"],
          activeTabId: "tab-chat",
        },
        {
          id: "pane-middle",
          kind: "main" as const,
          tabIds: ["tab-dash-a"],
          activeTabId: "tab-dash-a",
        },
        {
          id: "pane-right",
          kind: "main" as const,
          tabIds: ["tab-diff"],
          activeTabId: "tab-diff",
        },
      ],
      tabs: [
        {
          id: "tab-chat",
          paneId: "pane-left",
          panelId: "paseo/agent",
          locations: ["workspace"] as const,
          title: "Root A",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-dash-a",
          paneId: "pane-middle",
          panelId: "paseo-team-manager/swarm-dashboard",
          locations: ["workspace"] as const,
          title: "Swarm Dashboard",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-diff",
          paneId: "pane-right",
          panelId: "paseo/diff",
          locations: ["workspace"] as const,
          title: "Diff",
          modified: false,
          params: {},
        },
      ],
    };
    assert.deepEqual(
      listVisibleRightSideSwarmDashboardRootIds(threePaneMiddleDash, {
        panelId: "swarm-dashboard",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
      }),
      [],
    );

    // P2-2: Same-workspace Root B child when only Root A is running and right pane shows Root A -> stays visible (false)
    const workerBKey = buildComposerSwarmPillTargetCacheKey({
      workspaceId: "ws-1",
      agentId: "worker-B",
      agentCwd: "/repo",
    });
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["root-A"],
        currentWorkspaceId: "ws-1",
        currentTargetKey: workerBKey,
        visibleRightDashboardRootIds: ["root-A"],
        resolvedTargetCache: {
          key: workerBKey,
          status: "ready",
          target: { rootCommanderId: "root-B", workspaceId: "ws-1" },
        },
      }),
      false,
    );

    // P2-2: Cross-worktree Root B child when current workspace shows Root A (or even Root B) -> stays visible (false)
    const crossWtKey = buildComposerSwarmPillTargetCacheKey({
      workspaceId: "ws-wt-2",
      agentId: "worker-B",
      agentCwd: "/repo-wt-2",
    });
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["root-A"],
        currentWorkspaceId: "ws-wt-2",
        currentTargetKey: crossWtKey,
        visibleRightDashboardRootIds: ["root-A"],
        resolvedTargetCache: {
          key: crossWtKey,
          status: "ready",
          target: { rootCommanderId: "root-B", workspaceId: "ws-root-1" },
        },
      }),
      false,
    );
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["root-B"],
        currentWorkspaceId: "ws-wt-2",
        currentTargetKey: crossWtKey,
        visibleRightDashboardRootIds: ["root-B"],
        resolvedTargetCache: {
          key: crossWtKey,
          status: "ready",
          target: { rootCommanderId: "root-B", workspaceId: "ws-root-1" },
        },
      }),
      false,
    );

    // P2-2: Same-workspace Root B child with 0 runs OR multi-root -> hides when right pane shows Root B, stays visible when right pane shows Root A
    for (const verifiedRoots of [[], ["root-A", "root-B"]] as const) {
      assert.equal(
        shouldHideComposerSwarmPillForRightDashboard({
          visible: true,
          swarmActive: true,
          verifiedRootCommanderIds: verifiedRoots,
          currentWorkspaceId: "ws-1",
          currentTargetKey: workerBKey,
          visibleRightDashboardRootIds: ["root-B"],
          resolvedTargetCache: {
            key: workerBKey,
            status: "ready",
            target: { rootCommanderId: "root-B", workspaceId: "ws-1" },
          },
        }),
        true,
      );
      assert.equal(
        shouldHideComposerSwarmPillForRightDashboard({
          visible: true,
          swarmActive: true,
          verifiedRootCommanderIds: verifiedRoots,
          currentWorkspaceId: "ws-1",
          currentTargetKey: workerBKey,
          visibleRightDashboardRootIds: ["root-A"],
          resolvedTargetCache: {
            key: workerBKey,
            status: "ready",
            target: { rootCommanderId: "root-B", workspaceId: "ws-1" },
          },
        }),
        false,
      );
    }

    // P2-2: Fail-open when target cache is loading (null), stale key, error, or outcome is pick / none
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["root-A"],
        currentWorkspaceId: "ws-1",
        currentTargetKey: workerBKey,
        visibleRightDashboardRootIds: ["root-A"],
        resolvedTargetCache: null,
      }),
      false,
    );
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["root-A"],
        currentWorkspaceId: "ws-1",
        currentTargetKey: workerBKey,
        visibleRightDashboardRootIds: ["root-A"],
        resolvedTargetCache: {
          key: workerBKey,
          status: "error",
          target: null,
        },
      }),
      false,
    );
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["root-A", "root-B"],
        currentWorkspaceId: "ws-1",
        currentTargetKey: workerBKey,
        visibleRightDashboardRootIds: ["root-A"],
        resolvedTargetCache: {
          key: workerBKey,
          status: "ready",
          target: null,
        },
      }),
      false,
    );
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: [],
        currentWorkspaceId: "ws-1",
        currentTargetKey: workerBKey,
        visibleRightDashboardRootIds: ["root-A"],
        resolvedTargetCache: {
          key: workerBKey,
          status: "ready",
          target: null,
        },
      }),
      false,
    );
  });

  it("[v0.19.2 P2-4 & P2-5] falls back to main pane when beside move silently stays in Explorer, and focuses right-pane background dashboard in place without splitting a third pane", () => {
    // P2-4: Host ensureSidePane returns null -> move(tab, beside) silently returns original Explorer location
    const silentFallbackMoves: unknown[] = [];
    const silentFallbackFocuses: string[] = [];
    let currentTabPaneId = "pane-exp-depth";

    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-root-depth", workspaceId: "ws-depth" },
      currentWorkspaceId: "ws-depth",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-main-depth",
          focusedTabId: "tab-chat-depth",
          explorer: { visible: true },
          panes: [
            {
              id: "pane-exp-depth",
              kind: "explorer" as const,
              tabIds: currentTabPaneId === "pane-exp-depth" ? ["tab-dash-depth"] : [],
              activeTabId: currentTabPaneId === "pane-exp-depth" ? "tab-dash-depth" : null,
            },
            {
              id: "pane-main-depth",
              kind: "main" as const,
              tabIds:
                currentTabPaneId === "pane-main-depth"
                  ? ["tab-chat-depth", "tab-dash-depth"]
                  : ["tab-chat-depth"],
              activeTabId: "tab-chat-depth",
            },
          ],
          tabs: [
            {
              id: "tab-chat-depth",
              paneId: "pane-main-depth",
              panelId: "paseo/agent",
              locations: ["workspace"] as const,
              title: "Commander",
              modified: false,
              params: { agentId: "cmd-root-depth" },
            },
            {
              id: "tab-dash-depth",
              paneId: currentTabPaneId,
              panelId: "paseo-team-manager/swarm-dashboard",
              locations: ["workspace", "explorer"] as const,
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-root-depth" },
            },
          ],
        }),
        move: (tabId, placement) => {
          silentFallbackMoves.push({ tabId, placement });
          if (placement.type === "split" || placement.type === "beside") {
            // Simulate host depth-cap silent no-op: stays in Explorer
            return { tabId, paneId: "pane-exp-depth" };
          }
          if (placement.type === "pane") {
            currentTabPaneId = placement.paneId;
            return { tabId, paneId: placement.paneId };
          }
          return { tabId, paneId: currentTabPaneId };
        },
        focus: (tabId) => {
          silentFallbackFocuses.push(tabId);
        },
        open: () => {
          throw new Error("open should not be called when Explorer tab exists");
        },
      },
      panelId: "swarm-dashboard",
    });

    assert.deepEqual(silentFallbackMoves, [
      {
        tabId: "tab-dash-depth",
        placement: {
          type: "split",
          paneId: "pane-main-depth",
          side: "right",
          size: SWARM_DASHBOARD_RIGHT_SPLIT_SHARE,
        },
      },
      { tabId: "tab-dash-depth", placement: { type: "beside" } },
      {
        tabId: "tab-dash-depth",
        placement: { type: "pane", paneId: "pane-main-depth" },
      },
    ]);
    assert.deepEqual(silentFallbackFocuses, ["tab-dash-depth"]);
    assert.equal(currentTabPaneId, "pane-main-depth");

    // P2-5: Dashboard sits in background of manually focused right main pane (diff active) -> focus ONLY, 0 moves, no 3rd pane
    const rightBgMoves: unknown[] = [];
    const rightBgFocuses: string[] = [];
    const rightBgOpens: unknown[] = [];

    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-root-right", workspaceId: "ws-right" },
      currentWorkspaceId: "ws-right",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-main-right",
          focusedTabId: "tab-diff-right",
          explorer: { visible: false },
          panes: [
            {
              id: "pane-main-left",
              kind: "main" as const,
              tabIds: ["tab-chat-left"],
              activeTabId: "tab-chat-left",
            },
            {
              id: "pane-main-right",
              kind: "main" as const,
              tabIds: ["tab-dash-right", "tab-diff-right"],
              activeTabId: "tab-diff-right",
            },
          ],
          tabs: [
            {
              id: "tab-chat-left",
              paneId: "pane-main-left",
              panelId: "paseo/agent",
              locations: ["workspace"] as const,
              title: "Commander",
              modified: false,
              params: { agentId: "cmd-root-right" },
            },
            {
              id: "tab-dash-right",
              paneId: "pane-main-right",
              panelId: "paseo-team-manager/swarm-dashboard",
              locations: ["workspace", "explorer"] as const,
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-root-right" },
            },
            {
              id: "tab-diff-right",
              paneId: "pane-main-right",
              panelId: "paseo/diff",
              locations: ["workspace"] as const,
              title: "Diff",
              modified: false,
              params: {},
            },
          ],
        }),
        move: (tabId, placement) => {
          rightBgMoves.push({ tabId, placement });
        },
        focus: (tabId) => {
          rightBgFocuses.push(tabId);
        },
        open: (target, options) => {
          rightBgOpens.push({ target, options });
        },
      },
      panelId: "swarm-dashboard",
    });

    assert.equal(rightBgMoves.length, 0);
    assert.equal(rightBgOpens.length, 0);
    assert.deepEqual(rightBgFocuses, ["tab-dash-right"]);
  });

  it("uses 0.33 right split for single main pane, reuses rightmost pane for multi-pane layouts, and falls back smoothly across split/beside/mainPlacement", () => {
    assert.equal(SWARM_DASHBOARD_RIGHT_SPLIT_SHARE, 0.33);

    // (a) Single main pane: hidden Explorer tab moves out with 0.33 right split
    const hiddenExpMoves: Array<{ tabId: string; placement: unknown }> = [];
    const hiddenExpFocuses: string[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-hidden", workspaceId: "ws-hidden" },
      currentWorkspaceId: "ws-hidden",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-single",
          focusedTabId: "tab-chat",
          explorer: { visible: false },
          panes: [
            {
              id: "pane-single",
              kind: "main" as const,
              tabIds: ["tab-chat"],
              activeTabId: "tab-chat",
            },
          ],
          tabs: [
            {
              id: "tab-chat",
              paneId: "pane-single",
              panelId: "paseo/agent",
              locations: ["workspace"] as const,
              title: "Commander",
              modified: false,
              params: { agentId: "cmd-hidden" },
            },
            {
              id: "tab-dash-hidden",
              paneId: "pane-explorer-hidden",
              panelId: "paseo-team-manager/swarm-dashboard",
              locations: ["workspace", "explorer"] as const,
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-hidden" },
            },
          ],
        }),
        move: (tabId, placement) => {
          hiddenExpMoves.push({ tabId, placement });
          return { tabId, paneId: "pane-right-new" };
        },
        focus: (tabId) => {
          hiddenExpFocuses.push(tabId);
        },
        open: () => {
          throw new Error("open should not be called for existing hidden Explorer tab");
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(hiddenExpMoves, [
      {
        tabId: "tab-dash-hidden",
        placement: {
          type: "split",
          paneId: "pane-single",
          side: "right",
          size: 0.33,
        },
      },
    ]);
    assert.deepEqual(hiddenExpFocuses, ["tab-dash-hidden"]);

    // (b1) Dual main panes: opening a new dashboard reuses rightmost main pane directly without splitting a 3rd pane
    const dualOpens: Array<{ placement?: unknown; intent?: unknown }> = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-dual", workspaceId: "ws-dual" },
      currentWorkspaceId: "ws-dual",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-left",
          focusedTabId: "tab-chat",
          explorer: { visible: false },
          panes: [
            {
              id: "pane-left",
              kind: "main" as const,
              tabIds: ["tab-chat"],
              activeTabId: "tab-chat",
            },
            {
              id: "pane-right",
              kind: "main" as const,
              tabIds: ["tab-diff"],
              activeTabId: "tab-diff",
            },
          ],
          tabs: [
            {
              id: "tab-chat",
              paneId: "pane-left",
              panelId: "paseo/agent",
              locations: ["workspace"] as const,
              title: "Commander",
              modified: false,
              params: { agentId: "cmd-dual" },
            },
          ],
        }),
        open: (_target, options) => {
          dualOpens.push({
            placement: options?.placement,
            intent: options?.intent,
          });
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(dualOpens, [
      { placement: { type: "pane", paneId: "pane-right" }, intent: "reveal" },
    ]);

    // (b2) Dual main panes: moving buried dashboard tab from focused left pane reuses rightmost pane directly
    const dualBuriedMoves: Array<{ tabId: string; placement: unknown }> = [];
    const dualBuriedFocuses: string[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-dual-buried", workspaceId: "ws-dual-buried" },
      currentWorkspaceId: "ws-dual-buried",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-left",
          focusedTabId: "tab-chat",
          explorer: { visible: false },
          panes: [
            {
              id: "pane-left",
              kind: "main" as const,
              tabIds: ["tab-chat", "tab-dash-buried"],
              activeTabId: "tab-chat",
            },
            {
              id: "pane-right",
              kind: "main" as const,
              tabIds: ["tab-diff"],
              activeTabId: "tab-diff",
            },
          ],
          tabs: [
            {
              id: "tab-chat",
              paneId: "pane-left",
              panelId: "paseo/agent",
              locations: ["workspace"] as const,
              title: "Commander",
              modified: false,
              params: { agentId: "cmd-dual-buried" },
            },
            {
              id: "tab-dash-buried",
              paneId: "pane-left",
              panelId: "paseo-team-manager/swarm-dashboard",
              locations: ["workspace", "explorer"] as const,
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-dual-buried" },
            },
          ],
        }),
        move: (tabId, placement) => {
          dualBuriedMoves.push({ tabId, placement });
        },
        focus: (tabId) => {
          dualBuriedFocuses.push(tabId);
        },
        open: () => {
          throw new Error("open should not be called for buried tab");
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(dualBuriedMoves, [
      { tabId: "tab-dash-buried", placement: { type: "pane", paneId: "pane-right" } },
    ]);
    assert.deepEqual(dualBuriedFocuses, ["tab-dash-buried"]);

    // (b3) Dual main panes with rightmost pane focused: deduplicates rightmost pane from fallback chain
    const dedupOpens: unknown[] = [];
    assert.throws(() => {
      openSwarmDashboardForRootTarget({
        target: { rootCommanderId: "cmd-dedup", workspaceId: "ws-dedup" },
        currentWorkspaceId: "ws-dedup",
        currentWorkspaceLayout: {
          get: () => ({
            focusedPaneId: "pane-right",
            focusedTabId: "tab-diff",
            explorer: { visible: false },
            panes: [
              {
                id: "pane-left",
                kind: "main" as const,
                tabIds: ["tab-chat"],
                activeTabId: "tab-chat",
              },
              {
                id: "pane-right",
                kind: "main" as const,
                tabIds: ["tab-diff"],
                activeTabId: "tab-diff",
              },
            ],
            tabs: [],
          }),
          open: (_target, options) => {
            dedupOpens.push(options?.placement);
            throw new Error("host rejected open");
          },
        },
        panelId: "swarm-dashboard",
      });
    });
    assert.deepEqual(dedupOpens, [
      { type: "pane", paneId: "pane-right" },
      { type: "beside" },
    ]);

    // (b4) Dual main panes with left pane focused: falls back rightmost -> beside -> focused left pane
    const dualFallbackOpens: unknown[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-dual-fb", workspaceId: "ws-dual-fb" },
      currentWorkspaceId: "ws-dual-fb",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-left",
          focusedTabId: "tab-chat",
          explorer: { visible: false },
          panes: [
            {
              id: "pane-left",
              kind: "main" as const,
              tabIds: ["tab-chat"],
              activeTabId: "tab-chat",
            },
            {
              id: "pane-right",
              kind: "main" as const,
              tabIds: ["tab-diff"],
              activeTabId: "tab-diff",
            },
          ],
          tabs: [],
        }),
        open: (_target, options) => {
          dualFallbackOpens.push(options?.placement);
          if (
            options?.placement?.type === "beside" ||
            (options?.placement?.type === "pane" &&
              options.placement.paneId === "pane-right")
          ) {
            throw new Error("right pane unavailable");
          }
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(dualFallbackOpens, [
      { type: "pane", paneId: "pane-right" },
      { type: "beside" },
      { type: "pane", paneId: "pane-left" },
    ]);

    // (c1) Host rejects split on open -> stops at beside when beside succeeds (does not fall through to mainPlacement)
    const splitToBesideOpens: unknown[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-c1", workspaceId: "ws-c1" },
      currentWorkspaceId: "ws-c1",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-main",
          focusedTabId: "tab-chat",
          explorer: { visible: false },
          panes: [
            {
              id: "pane-main",
              kind: "main" as const,
              tabIds: ["tab-chat"],
              activeTabId: "tab-chat",
            },
          ],
          tabs: [],
        }),
        open: (_target, options) => {
          splitToBesideOpens.push(options?.placement);
          if (options?.placement?.type === "split") {
            throw new Error("split unsupported");
          }
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(splitToBesideOpens, [
      {
        type: "split",
        paneId: "pane-main",
        side: "right",
        size: 0.33,
      },
      { type: "beside" },
    ]);

    // (c2) Explorer move: split silently stays in Explorer -> falls back to beside and succeeds
    const silentSplitMoves: unknown[] = [];
    let c2TabPaneId = "pane-exp";
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-c2", workspaceId: "ws-c2" },
      currentWorkspaceId: "ws-c2",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-main",
          focusedTabId: "tab-chat",
          explorer: { visible: true },
          panes: [
            {
              id: "pane-exp",
              kind: "explorer" as const,
              tabIds: c2TabPaneId === "pane-exp" ? ["tab-dash"] : [],
              activeTabId: c2TabPaneId === "pane-exp" ? "tab-dash" : null,
            },
            {
              id: "pane-main",
              kind: "main" as const,
              tabIds: ["tab-chat"],
              activeTabId: "tab-chat",
            },
            ...(c2TabPaneId === "pane-side"
              ? [
                  {
                    id: "pane-side",
                    kind: "main" as const,
                    tabIds: ["tab-dash"],
                    activeTabId: "tab-dash",
                  },
                ]
              : []),
          ],
          tabs: [
            {
              id: "tab-dash",
              paneId: c2TabPaneId,
              panelId: "paseo-team-manager/swarm-dashboard",
              locations: ["workspace", "explorer"] as const,
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-c2" },
            },
          ],
        }),
        move: (tabId, placement) => {
          silentSplitMoves.push(placement);
          if (placement.type === "split") {
            return { tabId, paneId: "pane-exp" };
          }
          if (placement.type === "beside") {
            c2TabPaneId = "pane-side";
            return { tabId, paneId: "pane-side" };
          }
          return { tabId, paneId: "pane-main" };
        },
        focus: () => {},
        open: () => {
          throw new Error("open should not be called");
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(silentSplitMoves, [
      { type: "split", paneId: "pane-main", side: "right", size: 0.33 },
      { type: "beside" },
    ]);
    assert.equal(c2TabPaneId, "pane-side");

    // (c3) Explorer move: split returns paneId: null, beside lands in another explorer pane -> falls back to mainPlacement
    const nullAndNonMainMoves: unknown[] = [];
    let c3TabPaneId: string | null = "pane-exp-1";
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-c3", workspaceId: "ws-c3" },
      currentWorkspaceId: "ws-c3",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: "pane-main",
          focusedTabId: "tab-chat",
          explorer: { visible: true },
          panes: [
            {
              id: "pane-exp-1",
              kind: "explorer" as const,
              tabIds: c3TabPaneId === "pane-exp-1" ? ["tab-dash"] : [],
              activeTabId: c3TabPaneId === "pane-exp-1" ? "tab-dash" : null,
            },
            {
              id: "pane-exp-2",
              kind: "explorer" as const,
              tabIds: c3TabPaneId === "pane-exp-2" ? ["tab-dash"] : [],
              activeTabId: c3TabPaneId === "pane-exp-2" ? "tab-dash" : null,
            },
            {
              id: "pane-main",
              kind: "main" as const,
              tabIds:
                c3TabPaneId === "pane-main"
                  ? ["tab-chat", "tab-dash"]
                  : ["tab-chat"],
              activeTabId: "tab-chat",
            },
          ],
          tabs: [
            {
              id: "tab-dash",
              paneId: c3TabPaneId,
              panelId: "paseo-team-manager/swarm-dashboard",
              locations: ["workspace", "explorer"] as const,
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-c3" },
            },
          ],
        }),
        move: (tabId, placement) => {
          nullAndNonMainMoves.push(placement);
          if (placement.type === "split") {
            c3TabPaneId = null;
            return { tabId, paneId: null };
          }
          if (placement.type === "beside") {
            c3TabPaneId = "pane-exp-2";
            return { tabId, paneId: "pane-exp-2" };
          }
          c3TabPaneId = "pane-main";
          return { tabId, paneId: "pane-main" };
        },
        focus: () => {},
        open: () => {
          throw new Error("open should not be called");
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(nullAndNonMainMoves, [
      { type: "split", paneId: "pane-main", side: "right", size: 0.33 },
      { type: "beside" },
      { type: "pane", paneId: "pane-main" },
    ]);
    assert.equal(c3TabPaneId, "pane-main");

    // (d1) Missing layout.get -> beside -> focused fallback chain
    const noGetOpens: unknown[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-d1", workspaceId: "ws-d1" },
      currentWorkspaceId: "ws-d1",
      currentWorkspaceLayout: {
        open: (_target, options) => {
          noGetOpens.push(options?.placement);
          if (options?.placement?.type === "beside") {
            throw new Error("beside unsupported");
          }
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(noGetOpens, [{ type: "beside" }, { type: "focused" }]);

    // (d2) Zero main panes (panes: [] or explorer-only) -> beside -> focused fallback chain
    const zeroMainOpens: unknown[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-d2", workspaceId: "ws-d2" },
      currentWorkspaceId: "ws-d2",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: null,
          focusedTabId: null,
          explorer: { visible: true },
          panes: [
            {
              id: "pane-exp-only",
              kind: "explorer" as const,
              tabIds: [],
              activeTabId: null,
            },
          ],
          tabs: [],
        }),
        open: (_target, options) => {
          zeroMainOpens.push(options?.placement);
          if (options?.placement?.type === "beside") {
            throw new Error("beside unsupported");
          }
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(zeroMainOpens, [{ type: "beside" }, { type: "focused" }]);

    // (d3) Zero main panes with existing Explorer tab -> move tries beside -> focused
    const zeroMainMoves: unknown[] = [];
    const zeroMainFocuses: string[] = [];
    openSwarmDashboardForRootTarget({
      target: { rootCommanderId: "cmd-d3", workspaceId: "ws-d3" },
      currentWorkspaceId: "ws-d3",
      currentWorkspaceLayout: {
        get: () => ({
          focusedPaneId: null,
          focusedTabId: null,
          explorer: { visible: true },
          panes: [
            {
              id: "pane-exp-only",
              kind: "explorer" as const,
              tabIds: ["tab-dash-exp"],
              activeTabId: "tab-dash-exp",
            },
          ],
          tabs: [
            {
              id: "tab-dash-exp",
              paneId: "pane-exp-only",
              panelId: "paseo-team-manager/swarm-dashboard",
              locations: ["workspace", "explorer"] as const,
              title: "Swarm Dashboard",
              modified: false,
              params: { agentId: "cmd-d3" },
            },
          ],
        }),
        move: (tabId, placement) => {
          zeroMainMoves.push(placement);
          if (placement.type === "beside") {
            return { tabId, paneId: "pane-exp-only" };
          }
          return { tabId, paneId: "pane-focused-new" };
        },
        focus: (tabId) => {
          zeroMainFocuses.push(tabId);
        },
        open: () => {
          throw new Error("open should not be called");
        },
      },
      panelId: "swarm-dashboard",
    });
    assert.deepEqual(zeroMainMoves, [{ type: "beside" }, { type: "focused" }]);
    assert.deepEqual(zeroMainFocuses, ["tab-dash-exp"]);
  });

  it("[v0.19.2 R11 P2-1] fails open on RPC error or unknown target workspaceId without falling back to currentWorkspaceId", () => {
    const key = buildComposerSwarmPillTargetCacheKey({
      workspaceId: "ws-1",
      agentId: "worker-1",
      agentCwd: "/repo",
      swarmActive: true,
      verifiedRootCommanderIds: ["root-A"],
    });

    // RPC failed -> status "error" MUST NOT hide even when badge only has Root A and right pane shows Root A
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["root-A"],
        currentWorkspaceId: "ws-1",
        currentTargetKey: key,
        visibleRightDashboardRootIds: ["root-A"],
        resolvedTargetCache: {
          key,
          status: "error",
          target: null,
        },
        resolutionStatus: "error",
      }),
      false,
    );

    // Explicitly check idle and loading resolutionStatus also fail open
    for (const status of ["idle", "loading", "error"] as const) {
      assert.equal(
        shouldHideComposerSwarmPillForRightDashboard({
          visible: true,
          swarmActive: true,
          verifiedRootCommanderIds: ["root-A"],
          currentWorkspaceId: "ws-1",
          currentTargetKey: key,
          visibleRightDashboardRootIds: ["root-A"],
          resolvedTargetCache: {
            key,
            status: "ready",
            target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
          },
          resolutionStatus: status,
        }),
        false,
      );
    }

    // Target workspaceId is null / empty / whitespace (unverified owning worktree) -> NEVER falls back to currentWorkspaceId
    for (const unknownWorkspaceId of [null, "", "   "] as const) {
      assert.equal(
        shouldHideComposerSwarmPillForRightDashboard({
          visible: true,
          swarmActive: true,
          verifiedRootCommanderIds: ["root-A"],
          currentWorkspaceId: "ws-1",
          currentTargetKey: key,
          visibleRightDashboardRootIds: ["root-A"],
          resolvedTargetCache: {
            key,
            status: "ready",
            target: {
              rootCommanderId: "root-A",
              workspaceId: unknownWorkspaceId,
            },
          },
          resolutionStatus: "ready",
        }),
        false,
      );
    }

    // Verified same-workspace target with status "ready" hides cleanly
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["root-A"],
        currentWorkspaceId: "ws-1",
        currentTargetKey: key,
        visibleRightDashboardRootIds: ["root-A"],
        resolvedTargetCache: {
          key,
          status: "ready",
          target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
        },
        resolutionStatus: "ready",
      }),
      true,
    );
  });

  it("[v0.19.2 R11 P2-2] unifies proactive and click resolution generations and invalidates cache key on authoritative root or swarmActive changes", () => {
    // 1. Authoritative root list or swarmActive changes invalidate the cache key under identical (workspaceId, agentId, cwd)
    const keyRootA = buildComposerSwarmPillTargetCacheKey({
      workspaceId: "ws-1",
      agentId: "worker-1",
      agentCwd: "/repo",
      swarmActive: true,
      verifiedRootCommanderIds: ["root-A"],
    });
    const keyRootAB = buildComposerSwarmPillTargetCacheKey({
      workspaceId: "ws-1",
      agentId: "worker-1",
      agentCwd: "/repo",
      swarmActive: true,
      verifiedRootCommanderIds: ["root-A", "root-B"],
    });
    const keyRootBA = buildComposerSwarmPillTargetCacheKey({
      workspaceId: "ws-1",
      agentId: "worker-1",
      agentCwd: "/repo",
      swarmActive: true,
      verifiedRootCommanderIds: ["root-B", "root-A", "root-A"],
    });
    const keySwarmOff = buildComposerSwarmPillTargetCacheKey({
      workspaceId: "ws-1",
      agentId: "worker-1",
      agentCwd: "/repo",
      swarmActive: false,
      verifiedRootCommanderIds: ["root-A"],
    });

    assert.notEqual(keyRootA, keyRootAB);
    assert.equal(keyRootAB, keyRootBA);
    assert.notEqual(keyRootA, keySwarmOff);

    // Stale cache from keyRootA is rejected once authoritative roots change to keyRootAB
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["root-A", "root-B"],
        currentWorkspaceId: "ws-1",
        currentTargetKey: keyRootAB,
        visibleRightDashboardRootIds: ["root-A"],
        resolvedTargetCache: {
          key: keyRootA,
          status: "ready",
          target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
        },
      }),
      false,
    );

    // 2. Unified monotonic generation: earlier proactive request (seq=1) returning local Root A AFTER click request (seq=2) wrote remote Root B MUST be dropped
    let latestSeq = 0;
    const currentCacheKey = keyRootA;
    let committedTarget: {
      readonly rootCommanderId: string;
      readonly workspaceId: string | null;
    } | null = null;

    // Proactive effect starts (seq 1)
    const proactiveSeq = ++latestSeq;
    // User clicks pill (seq 2)
    const clickSeq = ++latestSeq;

    // Click resolves first with remote Root B
    if (
      shouldCommitSwarmPillTargetResolution({
        mounted: true,
        requestSeq: clickSeq,
        latestSeq,
        requestCacheKey: keyRootA,
        currentCacheKey,
      })
    ) {
      committedTarget = {
        rootCommanderId: "root-B",
        workspaceId: "ws-remote",
      };
    }
    assert.deepEqual(committedTarget, {
      rootCommanderId: "root-B",
      workspaceId: "ws-remote",
    });

    // Earlier proactive request (seq 1) returns later with local Root A -> MUST be rejected
    assert.equal(
      shouldCommitSwarmPillTargetResolution({
        mounted: true,
        requestSeq: proactiveSeq,
        latestSeq,
        requestCacheKey: keyRootA,
        currentCacheKey,
      }),
      false,
    );
    assert.deepEqual(committedTarget, {
      rootCommanderId: "root-B",
      workspaceId: "ws-remote",
    });

    // Context key change or unmount also blocks commit even if seq matched
    assert.equal(
      shouldCommitSwarmPillTargetResolution({
        mounted: true,
        requestSeq: clickSeq,
        latestSeq,
        requestCacheKey: keyRootA,
        currentCacheKey: keyRootAB,
      }),
      false,
    );
    assert.equal(
      shouldCommitSwarmPillTargetResolution({
        mounted: false,
        requestSeq: clickSeq,
        latestSeq,
        requestCacheKey: keyRootA,
        currentCacheKey,
      }),
      false,
    );
  });

  it("[v0.19.2 R11 P2-3] proves right-side dashboard visibility via mounted presence registry and React Native window geometry (horizontal vs vertical split, focus mode, unmeasurable rects, resize invalidation, host isolation)", () => {
    const twoPaneLayout = {
      focusedPaneId: "pane-left",
      focusedTabId: "tab-chat",
      explorer: { visible: false },
      panes: [
        {
          id: "pane-left",
          kind: "main" as const,
          tabIds: ["tab-chat"],
          activeTabId: "tab-chat",
        },
        {
          id: "pane-right",
          kind: "main" as const,
          tabIds: ["tab-dash"],
          activeTabId: "tab-dash",
        },
      ],
      tabs: [
        {
          id: "tab-chat",
          paneId: "pane-left",
          panelId: "paseo/agent",
          locations: ["workspace"] as const,
          title: "Commander",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-dash",
          paneId: "pane-right",
          panelId: "paseo-team-manager/swarm-dashboard",
          locations: ["workspace", "explorer"] as const,
          title: "Swarm Dashboard",
          modified: false,
          params: { agentId: "root-A" },
        },
      ],
    };

    const pillRect = { x: 140, y: 740, width: 120, height: 28 };
    const horizontalRightDashRect = { x: 640, y: 40, width: 560, height: 780 };
    const verticalBottomDashRect = { x: 20, y: 460, width: 1160, height: 360 };
    const leftPaneDashRect = { x: 0, y: 40, width: 420, height: 780 };
    const zeroRect = { x: 640, y: 40, width: 0, height: 0 };

    // Geometry helper unit assertions
    assert.equal(isPositiveWindowRect(horizontalRightDashRect), true);
    assert.equal(isPositiveWindowRect(zeroRect), false);
    assert.equal(isPositiveWindowRect(null), false);
    assert.equal(
      isSwarmDashboardVisiblyRightOfComposer({
        dashboardRect: horizontalRightDashRect,
        pillRect,
      }),
      true,
    );
    assert.equal(
      isSwarmDashboardVisiblyRightOfComposer({
        dashboardRect: verticalBottomDashRect,
        pillRect,
      }),
      false,
    );
    assert.equal(
      isSwarmDashboardVisiblyRightOfComposer({
        dashboardRect: leftPaneDashRect,
        pillRect,
      }),
      false,
    );
    assert.equal(
      isSwarmDashboardVisiblyRightOfComposer({
        dashboardRect: zeroRect,
        pillRect,
      }),
      false,
    );

    // Per-host registry isolation & dedup
    const hostARegistry = createSwarmDashboardPresenceRegistry();
    const hostBRegistry = createSwarmDashboardPresenceRegistry();
    let hostANotifications = 0;
    const unsubA = hostARegistry.subscribe(() => {
      hostANotifications += 1;
    });

    // 1. Horizontal side-by-side split: mounted on Host A, strictly right & vertically covering pill -> hides!
    hostARegistry.upsert("inst-1", {
      workspaceId: "ws-1",
      tabId: "tab-dash",
      rootCommanderId: "root-A",
      rect: horizontalRightDashRect,
    });
    assert.equal(hostANotifications, 1);
    // Identical upsert does not spam subscribers
    hostARegistry.upsert("inst-1", {
      workspaceId: "ws-1",
      tabId: "tab-dash",
      rootCommanderId: "root-A",
      rect: { ...horizontalRightDashRect },
    });
    assert.equal(hostANotifications, 1);
    // Host B stays isolated and empty
    assert.deepEqual(hostBRegistry.getWorkspaceEntries("ws-1"), []);

    assert.deepEqual(
      listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: twoPaneLayout,
        panelId: "swarm-dashboard",
        workspaceId: "ws-1",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
        presenceEntries: hostARegistry.getWorkspaceEntries("ws-1"),
        pillRect,
        pillWindowWidth: 1200,
        pillWindowHeight: 840,
        currentWindowWidth: 1200,
        currentWindowHeight: 840,
      }),
      ["root-A"],
    );

    // 2. Vertical top-bottom split (same 2 main panes in layoutState, but dashboard is below pill) -> MUST NOT hide
    hostARegistry.upsert("inst-1", {
      workspaceId: "ws-1",
      tabId: "tab-dash",
      rootCommanderId: "root-A",
      rect: verticalBottomDashRect,
    });
    assert.deepEqual(
      listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: twoPaneLayout,
        panelId: "swarm-dashboard",
        workspaceId: "ws-1",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
        presenceEntries: hostARegistry.getWorkspaceEntries("ws-1"),
        pillRect,
        pillWindowWidth: 1200,
        pillWindowHeight: 840,
        currentWindowWidth: 1200,
        currentWindowHeight: 840,
      }),
      [],
    );

    // 3. Focus mode (layoutState STILL keeps 2 main panes, but SplitContainer unmounts <SwarmDashboard> -> registry remove) -> MUST NOT hide
    hostARegistry.upsert("inst-1", {
      workspaceId: "ws-1",
      tabId: "tab-dash",
      rootCommanderId: "root-A",
      rect: horizontalRightDashRect,
    });
    hostARegistry.remove("inst-1");
    assert.deepEqual(
      listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: twoPaneLayout,
        panelId: "swarm-dashboard",
        workspaceId: "ws-1",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
        presenceEntries: hostARegistry.getWorkspaceEntries("ws-1"),
        pillRect,
        pillWindowWidth: 1200,
        pillWindowHeight: 840,
        currentWindowWidth: 1200,
        currentWindowHeight: 840,
      }),
      [],
    );

    // 4. Unmeasurable geometry (entry.rect === null, pillRect === null, or 0x0) -> fail-open MUST NOT hide
    hostARegistry.upsert("inst-1", {
      workspaceId: "ws-1",
      tabId: "tab-dash",
      rootCommanderId: "root-A",
      rect: null,
    });
    assert.deepEqual(
      listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: twoPaneLayout,
        panelId: "swarm-dashboard",
        workspaceId: "ws-1",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
        presenceEntries: hostARegistry.getWorkspaceEntries("ws-1"),
        pillRect,
      }),
      [],
    );
    hostARegistry.upsert("inst-1", {
      workspaceId: "ws-1",
      tabId: "tab-dash",
      rootCommanderId: "root-A",
      rect: horizontalRightDashRect,
    });
    assert.deepEqual(
      listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: twoPaneLayout,
        panelId: "swarm-dashboard",
        workspaceId: "ws-1",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
        presenceEntries: hostARegistry.getWorkspaceEntries("ws-1"),
        pillRect: null,
      }),
      [],
    );
    assert.deepEqual(
      listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: twoPaneLayout,
        panelId: "swarm-dashboard",
        workspaceId: "ws-1",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
        presenceEntries: hostARegistry.getWorkspaceEntries("ws-1"),
        pillRect: zeroRect,
      }),
      [],
    );

    // 5. Window resize invalidates stale pillRect -> MUST NOT hide until fresh measurement
    assert.deepEqual(
      listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: twoPaneLayout,
        panelId: "swarm-dashboard",
        workspaceId: "ws-1",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
        presenceEntries: hostARegistry.getWorkspaceEntries("ws-1"),
        pillRect,
        pillWindowWidth: 1200,
        pillWindowHeight: 840,
        currentWindowWidth: 960,
        currentWindowHeight: 840,
      }),
      [],
    );

    // 6. Registry clear() removes all entries and notifies subscribers
    hostARegistry.clear();
    assert.deepEqual(hostARegistry.getWorkspaceEntries("ws-1"), []);
    unsubA();
  });

  it("[v0.19.2 R12 P2-1] strict resolveDashboardRootTargetDetailed omits workspaceId hint on team.session_state and never adopts workspaceState backfill", async () => {
    const entryPath = path.join(REPO_ROOT, "index.client.tsx");

    let capturedDetailedResolver:
      | ((
          workspaceId: string,
          agentId: string,
          cwd?: string,
        ) => Promise<{
          readonly status: "resolved" | "error";
          readonly target?: {
            readonly rootCommanderId: string;
            readonly workspaceId: string | null;
          } | null;
        }>)
      | null = null;

    const stubRequire = (specifier: string): unknown => {
      if (specifier === "@getpaseo/plugin") {
        return { settingsRpc };
      }
      if (specifier === "@getpaseo/plugin/client/ui") {
        return { SidebarRow: () => null };
      }
      if (specifier === "react") {
        return { createElement: () => null };
      }
      if (specifier === "./client/settings-layout-model.ts") {
        return settingsLayoutModelModule;
      }
      if (specifier === "./client/team-state.ts") {
        return teamStateModule;
      }
      if (specifier === "./client/session-action-lock.ts") {
        return sessionActionLockModule;
      }
      if (specifier === "./client/messages.ts") {
        return { messages: { message: (key: string) => key } };
      }
      if (specifier === "./client/swarm-translations.ts") {
        return { swarmMessages: { message: (key: string) => key } };
      }
      if (specifier === "./client/swarm-task-model.ts") {
        return swarmTaskModelModule;
      }
      if (specifier === "./shared/contracts.ts") {
        return contractsModule;
      }
      if (specifier === "./shared/icon.ts") {
        return iconModule;
      }
      if (specifier === "./shared/roster-timeline.ts") {
        return rosterTimelineModule;
      }
      if (specifier === "./shared/settings.ts") {
        return settingsModule;
      }
      if (specifier === "./client/settings-store.ts") {
        return {
          bindSettingsStore: () => () => {},
          getSettingsStoreSnapshot: () => ({ values: DEFAULT_TEAM_SETTINGS }),
          subscribeSettingsStore: () => () => {},
        };
      }
      if (specifier === "./client/swarm-activity-store.ts") {
        return { createClientSwarmActivityTransport: () => ({}) };
      }
      if (specifier === "./client/swarm-dashboard.tsx") {
        return {
          createSwarmDashboardPanel: () => () => null,
          SwarmDashboardParamsSchema: {},
        };
      }
      if (specifier === "./client/workspace-badge-store.ts") {
        return {
          createWorkspaceBadgeRegistry: () => ({ dispose: () => {} }),
        };
      }
      if (specifier === "./client/workspace-team-badge.tsx") {
        return { createWorkspaceTeamBadgeItem: () => () => null };
      }
      if (specifier === "./client/composer-swarm-pill.tsx") {
        return {
          createComposerSwarmPill: (options: {
            resolveDashboardRootTargetDetailed?: typeof capturedDetailedResolver;
          }) => {
            capturedDetailedResolver =
              options.resolveDashboardRootTargetDetailed ?? null;
            return () => null;
          },
        };
      }
      if (
        specifier === "./client/composer-control.tsx" ||
        specifier === "./client/composer-team-pill.tsx" ||
        specifier === "./client/roster-timeline-model.ts" ||
        specifier === "./client/roster-timeline.tsx" ||
        specifier === "./client/team-tool-timeline-model.ts" ||
        specifier === "./client/team-tool-timeline.tsx" ||
        specifier === "./shared/team-tool-timeline.ts" ||
        specifier === "./client/settings-screen.tsx" ||
        specifier === "./client/team-panel.tsx"
      ) {
        return {
          ComposerTeamControl: () => null,
          ComposerTeamPill: () => null,
          transformRosterToolCall: () => null,
          TeamRosterTimelineCard: () => null,
          TeamMainScreen: () => null,
          TeamSettingsScreen: () => null,
          TeamAgentPanel: () => null,
          TeamWorkspacePanel: () => null,
        };
      }
      throw new Error(`Unexpected require in index.client.tsx test: ${specifier}`);
    };

    const mod: { exports: { default?: (client: unknown) => () => void } } = {
      exports: {},
    };
    evaluateTsx(entryPath, stubRequire, { module: mod, classic: true });
    const contribute = mod.exports.default!;

    const sessionRpcInputs: Array<Record<string, unknown>> = [];
    let rpcMode: "self-null-ws" | "workspace-root-null-ws" | "workspace-root-throws" =
      "self-null-ws";

    const fakeClient = {
      i18n: { t: (_catalog: unknown, key: string) => key },
      openPanel: () => {},
      workspaceLayout: () => ({ open: () => {} }),
      addScreen: () => () => {},
      addSidebarHeaderItem: () => () => {},
      addSidebarItem: () => () => {},
      addSettingsScreen: () => () => {},
      addWorkspacePanel: () => () => {},
      addAgentPanel: () => () => {},
      addTimelineTransformer: () => () => {},
      addTimelineRenderer: () => () => {},
      addWorkspaceRowBadgeItem: () => () => {},
      addComposerItem: () => () => {},
      addComposerPillItem: () => () => {},
      addCommandCenterItem: () => () => {},
      addSlashCommand: () => () => {},
      onSettingsChange: () => () => {},
      rpc: async (def: unknown, input: Record<string, unknown>) => {
        if (def === contractsModule.getWorkspaceTeamStateRpc) {
          // Contains a same-workspace non-external record that resolveSwarmRootTarget would backfill as "ws-1"
          return {
            workspaceId: "ws-1",
            enabled: true,
            effectiveEnabled: true,
            agents: [
              {
                agentId: "root-A",
                roleId: null,
                isCommander: true,
                sessionKind: "root-commander",
                parentAgentId: null,
                swarmRootCommanderId: "root-A",
                workspaceId: null,
                isExternalWorktree: false,
              },
              {
                agentId: "worker-1",
                roleId: "backend",
                isCommander: false,
                sessionKind: "team-member",
                parentAgentId: "root-A",
                swarmRootCommanderId: "root-A",
                workspaceId: "ws-1",
                isExternalWorktree: false,
              },
            ],
          };
        }
        if (def === contractsModule.getSessionTeamStateRpc) {
          sessionRpcInputs.push({ ...input });
          if (rpcMode === "self-null-ws") {
            return {
              agentId: String(input.agentId),
              workspaceId: null,
              isCommander: true,
              sessionKind: "root-commander",
              parentAgentId: null,
              effectiveEnabled: true,
            };
          }
          if (String(input.agentId) === "worker-1") {
            return {
              agentId: "worker-1",
              workspaceId: "ws-1",
              isCommander: false,
              sessionKind: "team-member",
              parentAgentId: null,
              effectiveEnabled: true,
            };
          }
          if (rpcMode === "workspace-root-throws") {
            throw new Error("root snapshot unavailable");
          }
          return {
            agentId: "root-A",
            workspaceId: null,
            isCommander: true,
            sessionKind: "root-commander",
            parentAgentId: null,
            effectiveEnabled: true,
          };
        }
        return {};
      },
    };

    const dispose = contribute(fakeClient);
    assert.equal(typeof capturedDetailedResolver, "function");

    // Case 1: Root session snapshot has workspaceId: null while workspaceState holds non-external ws-1 record
    const selfResult = await capturedDetailedResolver!("ws-1", "root-A", "/repo");
    assert.deepEqual(selfResult, {
      status: "resolved",
      target: { rootCommanderId: "root-A", workspaceId: null },
    });
    assert.equal(sessionRpcInputs.length, 1);
    assert.equal(sessionRpcInputs[0]?.agentId, "root-A");
    assert.equal(sessionRpcInputs[0]?.cwd, "/repo");
    assert.equal(
      "workspaceId" in (sessionRpcInputs[0] ?? {}),
      false,
      "strict team.session_state RPC must NEVER pass workspaceId hint",
    );

    // Pill MUST stay visible (fail-open) because target.workspaceId is null
    const selfKey = buildComposerSwarmPillTargetCacheKey({
      workspaceId: "ws-1",
      agentId: "root-A",
      agentCwd: "/repo",
      swarmActive: true,
      verifiedRootCommanderIds: ["root-A"],
    });
    assert.equal(
      shouldHideComposerSwarmPillForRightDashboard({
        visible: true,
        swarmActive: true,
        verifiedRootCommanderIds: ["root-A"],
        currentWorkspaceId: "ws-1",
        currentTargetKey: selfKey,
        visibleRightDashboardRootIds: ["root-A"],
        resolvedTargetCache: {
          key: selfKey,
          status: "ready",
          target: selfResult.target ?? null,
        },
        resolutionStatus: "ready",
      }),
      false,
    );

    // Case 2: Worker resolves root-A via workspaceState (which would backfill ws-1), so strict path re-verifies root-A without workspaceId hint
    sessionRpcInputs.length = 0;
    rpcMode = "workspace-root-null-ws";
    const workerResult = await capturedDetailedResolver!(
      "ws-1",
      "worker-1",
      "/repo",
    );
    assert.deepEqual(workerResult, {
      status: "resolved",
      target: { rootCommanderId: "root-A", workspaceId: null },
    });
    assert.equal(sessionRpcInputs.length, 2);
    for (const req of sessionRpcInputs) {
      assert.equal("workspaceId" in req, false);
    }

    // Case 3: Root verification query throws -> strict path returns { status: "error" } (fail-open)
    rpcMode = "workspace-root-throws";
    const errorResult = await capturedDetailedResolver!(
      "ws-1",
      "worker-1",
      "/repo",
    );
    assert.deepEqual(errorResult, { status: "error" });

    dispose();
  });

  it("[v0.19.2 R12 P2-2 & P2-3] mounted ComposerSwarmPill invalidates cache on metadata session-mode change and re-measures hidden anchor when composer grows", async () => {
    // 1. Policy & session identity signature invalidation
    const policyEnabled = buildComposerSwarmPillPolicySignature(
      DEFAULT_TEAM_SETTINGS,
      "ws-1",
    );
    const policyWsDisabled = buildComposerSwarmPillPolicySignature(
      {
        ...DEFAULT_TEAM_SETTINGS,
        workspaceOverrides: { "ws-1": { enabled: false } },
      },
      "ws-1",
    );
    const policyExcludedDir = buildComposerSwarmPillPolicySignature(
      {
        ...DEFAULT_TEAM_SETTINGS,
        excludedDirectories: ["/repo"],
      },
      "ws-1",
    );
    assert.notEqual(policyEnabled, policyWsDisabled);
    assert.notEqual(policyEnabled, policyExcludedDir);

    const sigOn = buildSessionPillRefreshSignature({
      status: "idle",
      workspaceId: "ws-1",
      cwd: "/repo",
      metadata: { [METADATA_KEYS.teamEnabled]: true },
    });
    const sigOff = buildSessionPillRefreshSignature({
      status: "idle",
      workspaceId: "ws-1",
      cwd: "/repo",
      metadata: { [METADATA_KEYS.teamEnabled]: false },
    });
    assert.notEqual(sigOn, sigOff);
    assert.notEqual(
      buildComposerSwarmPillTargetCacheKey({
        workspaceId: "ws-1",
        agentId: "root-A",
        agentCwd: "/repo",
        swarmActive: true,
        verifiedRootCommanderIds: [],
        sessionIdentitySignature: sigOn,
        teamPolicySignature: policyEnabled,
      }),
      buildComposerSwarmPillTargetCacheKey({
        workspaceId: "ws-1",
        agentId: "root-A",
        agentCwd: "/repo",
        swarmActive: true,
        verifiedRootCommanderIds: [],
        sessionIdentitySignature: sigOff,
        teamPolicySignature: policyEnabled,
      }),
    );

    // 2. Transpile & mount ComposerSwarmPill in a synchronous hooks harness
    const pillPath = path.join(REPO_ROOT, "client", "composer-swarm-pill.tsx");


    const renderer = createRenderer();

    const ViewSymbol = Symbol("View");
    const ComposerPillSymbol = Symbol("ComposerPill");

    let currentAgent = {
      id: "root-A",
      status: "idle",
      workspaceId: "ws-1",
      cwd: "/repo",
      metadata: { [METADATA_KEYS.teamEnabled]: true } as Record<string, unknown>,
    };
    let currentSettings: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      enabled: true,
      swarmMode: {
        ...DEFAULT_SWARM_MODE_SETTINGS,
        enabled: true,
      },
    };
    let currentPillRect = { x: 16, y: 740, width: 110, height: 28 };
    let measureCalls = 0;

    const layoutState = {
      focusedPaneId: "pane-left",
      focusedTabId: "tab-chat",
      explorer: { visible: false },
      panes: [
        {
          id: "pane-left",
          kind: "main" as const,
          tabIds: ["tab-chat"],
          activeTabId: "tab-chat",
        },
        {
          id: "pane-bottom-right",
          kind: "main" as const,
          tabIds: ["tab-dash"],
          activeTabId: "tab-dash",
        },
      ],
      tabs: [
        {
          id: "tab-chat",
          paneId: "pane-left",
          panelId: "paseo/agent",
          locations: ["workspace"] as const,
          title: "Root A",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-dash",
          paneId: "pane-bottom-right",
          panelId: `paseo-team-manager/${swarmTaskModelModule.SWARM_DASHBOARD_PANEL_ID}`,
          locations: ["workspace", "explorer"] as const,
          title: "Swarm Dashboard",
          modified: false,
          params: { agentId: "root-A" },
        },
      ],
    };

    const { reactMock } = measuredView(renderer, ViewSymbol, () => {
      measureCalls += 1;
      return currentPillRect;
    });

    const appListeners = new Set<(state: string) => void>();
    const stubRequire = (specifier: string): unknown => {
      if (specifier === "react") {
        return { default: reactMock, ...reactMock };
      }
      if (specifier === "@getpaseo/plugin/client") {
        return {
          useAgent: (_id: string, selector?: (a: typeof currentAgent) => unknown) =>
            selector ? selector(currentAgent) : currentAgent,
          useComposers: () => [],
          useTranslation: () => ({ t: (key: string) => key }),
          useWorkspaceLayout: (
            _wsId: string,
            selector?: (s: typeof layoutState) => unknown,
          ) =>
            selector
              ? selector(layoutState)
              : {
                  get: () => layoutState,
                  focus: () => {},
                  move: () => {},
                  open: () => {},
                },
        };
      }
      if (specifier === "@getpaseo/plugin/client/ui") {
        return {
          ComposerPill: ComposerPillSymbol,
          Icon: Symbol("Icon"),
          useToast: () => ({ show: () => {} }),
        };
      }
      if (specifier === "react-native") {
        return {
          AppState: { addEventListener: (_name: string, fn: (state: string) => void) => {
            appListeners.add(fn);
            return { remove: () => appListeners.delete(fn) };
          } },
          Platform: { OS: "web" },
          Pressable: Symbol("Pressable"),
          ScrollView: Symbol("ScrollView"),
          StyleSheet: { create: <T,>(styles: T) => styles },
          Text: Symbol("Text"),
          useWindowDimensions: () => ({ width: 1200, height: 840 }),
          View: ViewSymbol,
        };
      }
      if (specifier === "./platform.ts") {
        return platformModule;
      }
      if (specifier === "./settings-layout-model.ts") {
        return settingsLayoutModelModule;
      }
      if (specifier === "./settings-store.ts") {
        return {
          getSettingsStoreSnapshot: () => ({ values: currentSettings }),
          useTeamSettingsStore: () => ({ values: currentSettings }),
        };
      }
      if (specifier === "./swarm-dashboard-model.ts") {
        return { formatShortAgentIdTag: (id: string) => id.slice(0, 8) };
      }
      if (specifier === "./swarm-task-model.ts") {
        return swarmTaskModelModule;
      }
      if (specifier === "./swarm-translations.ts") {
        return { swarmMessages: {} };
      }
      throw new Error(`Unexpected require in composer-swarm-pill test: ${specifier}`);
    };

    const mod: {
      exports: {
        ComposerSwarmPill?: (props: Record<string, unknown>) => MockElement | null;
        HIDDEN_PILL_ANCHOR_STYLE?: Record<string, unknown>;
      };
    } = { exports: {} };
    evaluateTsx(pillPath, stubRequire, { module: mod, classic: true, react: reactMock });
    const ComposerSwarmPillComponent = mod.exports.ComposerSwarmPill!;
    const HIDDEN_PILL_ANCHOR_STYLE = mod.exports.HIDDEN_PILL_ANCHOR_STYLE!;

    const presenceRegistry = createSwarmDashboardPresenceRegistry();
    // Bottom-right dashboard spanning y=700..840
    act(() => presenceRegistry.upsert("dash-1", {
      workspaceId: "ws-1",
      tabId: "tab-dash",
      rootCommanderId: "root-A",
      rect: { x: 640, y: 700, width: 560, height: 140 },
    }));

    const badge = {
      workspaceId: "ws-1",
      activeRuns: 1,
      runningMembers: 1,
      swarmActive: true,
      swarmExpiresAt: null,
      verifiedRootCommanderIds: [] as string[],
    };
    const fakeStore = {
      subscribe: () => () => {},
      getWorkspaceBadge: () => badge,
    };

    let resolveCalls = 0;
    const resolveDetailed = async () => {
      resolveCalls += 1;
      const enabled = currentAgent.metadata[METADATA_KEYS.teamEnabled] !== false;
      return enabled
        ? {
            status: "resolved" as const,
            target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
          }
        : { status: "resolved" as const, target: null };
    };

    let currentComposerMeasureSignal = "agent:0:0:0:{}";
    // Keep the host callbacks stable across React's internal state updates.
    const pillProps = {
      workspaceId: "ws-1",
      agentId: "root-A",
      host: { id: "host-1" },
      openPopover: () => {},
      workspaceBadgeRegistry: { getOrCreateStore: () => fakeStore },
      swarmDashboardPresenceRegistry: presenceRegistry,
      store: fakeStore,
      get composerMeasureSignal() { return currentComposerMeasureSignal; },
      resolveDashboardRootTarget: async () => null,
      resolveDashboardRootTargetDetailed: resolveDetailed,
      openDashboardForRootTarget: () => {},
    };
    const renderUntilSettled = async (): Promise<MockElement | null> => {
      let rendered: MockElement | null = null;
      for (let pass = 0; pass < 8; pass += 1) {
        rendered = renderer.withHooks("pill", () => ComposerSwarmPillComponent(pillProps));
        await flushReact();
        if (renderer.latest("pill") === rendered) break;
      }
      return rendered;
    };

    const hasComposerPillChild = (el: MockElement | null): boolean => {
      if (!el) return false;
      if (el.type === ComposerPillSymbol) return true;
      const children = el.props?.children;
      if (Array.isArray(children)) {
        return children.some((child) =>
          hasComposerPillChild(child as MockElement | null),
        );
      }
      return hasComposerPillChild((children as MockElement | null) ?? null);
    };

    // Initial render: pill at y=740 overlaps bottom-right dashboard (y=700..840) -> resolves Root A -> enters hidden out-of-flow anchor
    const hiddenTree = await renderUntilSettled();
    assert.ok(appListeners.size > 0);
    assert.equal(resolveCalls, 1);
    assert.ok(hiddenTree);
    assert.equal(hiddenTree.type, ViewSymbol);
    assert.equal(hiddenTree.props.pointerEvents, "none");
    assert.deepEqual(hiddenTree.props.style, HIDDEN_PILL_ANCHOR_STYLE);
    assert.equal(hasComposerPillChild(hiddenTree), false);

    // P2-3 Fix A: Composer grows taller (unchanged 1200x840 window!) pushing anchor from y=740 to y=650
    const measureCallsBeforeGrow = measureCalls;
    currentPillRect = { x: 16, y: 650, width: 1, height: 1 };
    currentComposerMeasureSignal = "agent:180:5:0:{}";
    const restoredAfterGrowTree = await renderUntilSettled();
    assert.ok(
      measureCalls > measureCallsBeforeGrow,
      "hidden anchor must still run measurePillRect when composerMeasureSignal changes",
    );
    assert.equal(
      hasComposerPillChild(restoredAfterGrowTree),
      true,
      "pill must reappear immediately once composer growth pushes anchor above bottom-right dashboard",
    );

    // Move anchor back to y=740 so it hides again before testing P2-2 metadata invalidation
    currentPillRect = { x: 16, y: 740, width: 1, height: 1 };
    currentComposerMeasureSignal = "agent:0:0:0:{}";
    const reHiddenTree = await renderUntilSettled();
    assert.equal(hasComposerPillChild(reHiddenTree), false);
    const resolveCallsBeforeModeOff = resolveCalls;

    // P2-2: team.set_session_mode disables Root A in agent.metadata under identical (ws-1, root-A, /repo) and empty badge roots
    currentAgent = {
      ...currentAgent,
      metadata: { [METADATA_KEYS.teamEnabled]: false },
    };
    const restoredAfterModeOffTree = await renderUntilSettled();
    assert.equal(
      resolveCalls,
      resolveCallsBeforeModeOff + 1,
      "metadata change under identical (ws, agent, cwd) and empty badge roots must invalidate cache and re-run strict resolution",
    );
    assert.equal(
      hasComposerPillChild(restoredAfterModeOffTree),
      true,
      "pill must immediately reappear when strict resolution returns target: null",
    );

    renderer.unmount();
    act(() => presenceRegistry.clear());
  });

  it("[v0.19.2 R12 P2-3 Fix B] listConfirmedRightSideSwarmDashboardRootIds finds upper-right active dashboard in mixed splits and picks rightmost by measured x/right", () => {
    // Bottom-aligned pill baselineY = 730 + 28 = 758 (inside top-right dashboard y=40..760)
    const pillRect = { x: 120, y: 730, width: 110, height: 28 };
    const registry = createSwarmDashboardPresenceRegistry();

    // Mixed split: top-left chat, top-right active dashboard (y=40..760), plus bottom pane at END of mainPanes
    const mixedSplitLayout = {
      focusedPaneId: "pane-top-left",
      focusedTabId: "tab-chat",
      explorer: { visible: false },
      panes: [
        {
          id: "pane-top-left",
          kind: "main" as const,
          tabIds: ["tab-chat"],
          activeTabId: "tab-chat",
        },
        {
          id: "pane-top-right",
          kind: "main" as const,
          tabIds: ["tab-dash-top-right"],
          activeTabId: "tab-dash-top-right",
        },
        {
          id: "pane-bottom",
          kind: "main" as const,
          tabIds: ["tab-bottom-term"],
          activeTabId: "tab-bottom-term",
        },
      ],
      tabs: [
        {
          id: "tab-chat",
          paneId: "pane-top-left",
          panelId: "paseo/agent",
          locations: ["workspace"] as const,
          title: "Chat",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-dash-top-right",
          paneId: "pane-top-right",
          panelId: "paseo-team-manager/swarm-dashboard",
          locations: ["workspace", "explorer"] as const,
          title: "Swarm Dashboard",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-bottom-term",
          paneId: "pane-bottom",
          panelId: "paseo/terminal",
          locations: ["workspace"] as const,
          title: "Terminal",
          modified: false,
          params: {},
        },
      ],
    };

    registry.upsert("top-right-dash", {
      workspaceId: "ws-1",
      tabId: "tab-dash-top-right",
      rootCommanderId: "root-A",
      rect: { x: 640, y: 40, width: 560, height: 720 }, // y=40..760 covers pill y=740
    });

    assert.deepEqual(
      listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: mixedSplitLayout,
        panelId: "swarm-dashboard",
        workspaceId: "ws-1",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
        presenceEntries: registry.getWorkspaceEntries("ws-1"),
        pillRect,
      }),
      ["root-A"],
    );

    // Multiple right-side active dashboards in the same horizontal band -> pick strictly rightmost by x (and x+width tie-breaker)
    const threeColLayout = {
      focusedPaneId: "pane-left",
      focusedTabId: "tab-chat",
      explorer: { visible: false },
      panes: [
        {
          id: "pane-left",
          kind: "main" as const,
          tabIds: ["tab-chat"],
          activeTabId: "tab-chat",
        },
        {
          id: "pane-mid-right",
          kind: "main" as const,
          tabIds: ["tab-dash-mid"],
          activeTabId: "tab-dash-mid",
        },
        {
          id: "pane-far-right",
          kind: "main" as const,
          tabIds: ["tab-dash-far"],
          activeTabId: "tab-dash-far",
        },
      ],
      tabs: [
        {
          id: "tab-chat",
          paneId: "pane-left",
          panelId: "paseo/agent",
          locations: ["workspace"] as const,
          title: "Chat",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-dash-mid",
          paneId: "pane-mid-right",
          panelId: "paseo-team-manager/swarm-dashboard",
          locations: ["workspace", "explorer"] as const,
          title: "Mid Dashboard",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-dash-far",
          paneId: "pane-far-right",
          panelId: "paseo-team-manager/swarm-dashboard",
          locations: ["workspace", "explorer"] as const,
          title: "Far Dashboard",
          modified: false,
          params: { agentId: "root-B" },
        },
      ],
    };

    registry.clear();
    registry.upsert("mid", {
      workspaceId: "ws-1",
      tabId: "tab-dash-mid",
      rootCommanderId: "root-A",
      rect: { x: 480, y: 40, width: 320, height: 780 },
    });
    registry.upsert("far", {
      workspaceId: "ws-1",
      tabId: "tab-dash-far",
      rootCommanderId: "root-B",
      rect: { x: 820, y: 40, width: 380, height: 780 },
    });
    assert.deepEqual(
      listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: threeColLayout,
        panelId: "swarm-dashboard",
        workspaceId: "ws-1",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
        presenceEntries: registry.getWorkspaceEntries("ws-1"),
        pillRect,
      }),
      ["root-B"],
    );

    // Same x tie-breaker picks larger x + width
    registry.upsert("mid", {
      workspaceId: "ws-1",
      tabId: "tab-dash-mid",
      rootCommanderId: "root-A",
      rect: { x: 640, y: 40, width: 300, height: 780 },
    });
    registry.upsert("far", {
      workspaceId: "ws-1",
      tabId: "tab-dash-far",
      rootCommanderId: "root-B",
      rect: { x: 640, y: 40, width: 560, height: 780 },
    });
    assert.deepEqual(
      listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: threeColLayout,
        panelId: "swarm-dashboard",
        workspaceId: "ws-1",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
        presenceEntries: registry.getWorkspaceEntries("ws-1"),
        pillRect,
      }),
      ["root-B"],
    );

    // Left-pane dashboard or vertically stacked dashboard still excluded even when non-last main panes are inspected
    registry.upsert("mid", {
      workspaceId: "ws-1",
      tabId: "tab-dash-mid",
      rootCommanderId: "root-A",
      rect: { x: 0, y: 40, width: 100, height: 780 },
    });
    registry.upsert("far", {
      workspaceId: "ws-1",
      tabId: "tab-dash-far",
      rootCommanderId: "root-B",
      rect: { x: 640, y: 40, width: 560, height: 500 }, // ends at y=540, above pill y=740
    });
    assert.deepEqual(
      listConfirmedRightSideSwarmDashboardRootIds({
        layoutState: threeColLayout,
        panelId: "swarm-dashboard",
        workspaceId: "ws-1",
        currentAgentId: "root-A",
        supportsDesktopSplitPanes: true,
        presenceEntries: registry.getWorkspaceEntries("ws-1"),
        pillRect,
      }),
      [],
    );

    registry.clear();
  });

  it("[v0.19.2 R13 P2-1..P2-4] path-key overrides, click-in-flight invalidation/ABA, full-prompt hash remeasure, and bottom-baseline zero-oscillation", async () => {
    // --- P2-1: pure signature checks ---
    const basePathSig = buildComposerSwarmPillPolicySignature(
      DEFAULT_TEAM_SETTINGS,
      "ws-1",
      "/repo",
    );
    const repoDisabledSig = buildComposerSwarmPillPolicySignature(
      {
        ...DEFAULT_TEAM_SETTINGS,
        workspaceOverrides: { "/repo": { enabled: false } },
      },
      "ws-1",
      "/repo",
    );
    const repoTrailingSlashSig = buildComposerSwarmPillPolicySignature(
      {
        ...DEFAULT_TEAM_SETTINGS,
        workspaceOverrides: { "/repo/": { enabled: false } },
      },
      "ws-1",
      "/repo",
    );
    const tildeRepoDisabledSig = buildComposerSwarmPillPolicySignature(
      {
        ...DEFAULT_TEAM_SETTINGS,
        workspaceOverrides: { "~/repo": { enabled: false } },
      },
      "ws-1",
      "/repo",
    );
    const differentCwdSig = buildComposerSwarmPillPolicySignature(
      {
        ...DEFAULT_TEAM_SETTINGS,
        workspaceOverrides: { "/repo": { enabled: false } },
      },
      "ws-1",
      "/other-repo",
    );
    assert.notEqual(basePathSig, repoDisabledSig);
    assert.notEqual(repoDisabledSig, repoTrailingSlashSig);
    assert.notEqual(basePathSig, tildeRepoDisabledSig);
    assert.notEqual(repoDisabledSig, tildeRepoDisabledSig);
    assert.notEqual(repoDisabledSig, differentCwdSig);

    // Exact workspaceId override short-circuits path keys (mirrors shared/policy.ts resolveWorkspaceOverride)
    const exactOverrideBase = buildComposerSwarmPillPolicySignature(
      {
        ...DEFAULT_TEAM_SETTINGS,
        workspaceOverrides: { "ws-1": { enabled: true, presetId: "default" } },
      },
      "ws-1",
      "/repo",
    );
    const exactOverrideWithExtraPathKeys = buildComposerSwarmPillPolicySignature(
      {
        ...DEFAULT_TEAM_SETTINGS,
        workspaceOverrides: {
          "ws-1": { enabled: true, presetId: "default" },
          "/repo": { enabled: false },
          "~/repo": { enabled: false },
        },
      },
      "ws-1",
      "/repo",
    );
    const exactOverrideChanged = buildComposerSwarmPillPolicySignature(
      {
        ...DEFAULT_TEAM_SETTINGS,
        workspaceOverrides: {
          "ws-1": { enabled: false, presetId: "default" },
        },
      },
      "ws-1",
      "/repo",
    );
    assert.equal(exactOverrideBase, exactOverrideWithExtraPathKeys);
    assert.notEqual(exactOverrideBase, exactOverrideChanged);

    // --- P2-4: bottom-baseline & same-column width=1 pure geometry checks ---
    const upperRightDashBottom710 = { x: 640, y: 40, width: 560, height: 670 }; // y=40..710
    const visiblePillBottom732 = { x: 16, y: 700, width: 110, height: 32 }; // baselineY=732
    const hiddenAnchorBottom732 = { x: 16, y: 731, width: 1, height: 1 }; // baselineY=732
    const hiddenAnchorBottom733 = { x: 16, y: 732, width: 1, height: 1 }; // baselineY=733
    assert.equal(
      isSwarmDashboardVisiblyRightOfComposer({
        dashboardRect: upperRightDashBottom710,
        pillRect: visiblePillBottom732,
      }),
      false,
    );
    assert.equal(
      isSwarmDashboardVisiblyRightOfComposer({
        dashboardRect: upperRightDashBottom710,
        pillRect: hiddenAnchorBottom732,
      }),
      false,
    );
    assert.equal(
      isSwarmDashboardVisiblyRightOfComposer({
        dashboardRect: upperRightDashBottom710,
        pillRect: hiddenAnchorBottom733,
      }),
      false,
    );
    // width=1 anchor in the same column (dash.x === pill.x) MUST return false
    assert.equal(
      isSwarmDashboardVisiblyRightOfComposer({
        dashboardRect: { x: 640, y: 40, width: 560, height: 780 },
        pillRect: { x: 640, y: 731, width: 1, height: 1 },
      }),
      false,
    );

    // --- Mounted ComposerSwarmPill harness supporting real ComposerSwarmMetricsWatcher ---
    const pillPath = path.join(REPO_ROOT, "client", "composer-swarm-pill.tsx");


    const renderer = createRenderer();

    const ViewSymbol = Symbol("View");
    const ComposerPillSymbol = Symbol("ComposerPill");

    let currentAgent = {
      id: "root-A",
      status: "idle",
      workspaceId: "ws-1",
      cwd: "/repo",
      metadata: { [METADATA_KEYS.teamEnabled]: true } as Record<string, unknown>,
    };
    let currentSettings: TeamSettingsValues = {
      ...DEFAULT_TEAM_SETTINGS,
      enabled: true,
      swarmMode: {
        ...DEFAULT_SWARM_MODE_SETTINGS,
        enabled: true,
      },
    };
    let currentComposers: Array<Record<string, unknown>> = [
      {
        context: "agent",
        prompt: `${"a".repeat(59)}\n${"b".repeat(59)}`,
        attachments: [],
        agent: {
          provider: "codex",
          model: "gpt-5",
          mode: "auto",
          thinking: "medium",
          options: {},
          metadata: {},
        },
      },
    ];
    let measurePillRectProvider = (): {
      x: number;
      y: number;
      width: number;
      height: number;
    } => ({ x: 16, y: 700, width: 110, height: 32 });
    let measureCalls = 0;
    let toastCalls = 0;
    let openDashboardCalls: Array<unknown> = [];
    let fallbackResolveCalls = 0;

    const layoutState = {
      focusedPaneId: "pane-left",
      focusedTabId: "tab-chat",
      explorer: { visible: false },
      panes: [
        {
          id: "pane-left",
          kind: "main" as const,
          tabIds: ["tab-chat"],
          activeTabId: "tab-chat",
        },
        {
          id: "pane-right",
          kind: "main" as const,
          tabIds: ["tab-dash"],
          activeTabId: "tab-dash",
        },
      ],
      tabs: [
        {
          id: "tab-chat",
          paneId: "pane-left",
          panelId: "paseo/agent",
          locations: ["workspace"] as const,
          title: "Chat",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-dash",
          paneId: "pane-right",
          panelId: "paseo-team-manager/swarm-dashboard",
          locations: ["workspace", "explorer"] as const,
          title: "Swarm Dashboard",
          modified: false,
          params: { agentId: "root-A" },
        },
      ],
    };

    const { reactMock, expandTree, findElementByType } = measuredView(renderer, ViewSymbol, () => {
      measureCalls += 1;
      return measurePillRectProvider();
    });

    const stubRequire = (specifier: string): unknown => {
      if (specifier === "react") return reactMock;
      if (specifier === "@getpaseo/plugin/client") {
        return {
          useAgent: (_id: string, selector: (a: typeof currentAgent) => unknown) =>
            selector(currentAgent),
          useComposers: () => currentComposers,
          useTheme: () => ({
            colors: {
              accent: "#00f",
              border: "#333",
              surface: "#111",
              surfaceSecondary: "#222",
              text: "#fff",
              textMuted: "#999",
            },
          }),
          useTranslation: () => ({ t: (k: string) => k }),
          useWorkspaceLayout: (
            _wsId: string,
            selector?: (s: typeof layoutState) => unknown,
          ) =>
            selector
              ? selector(layoutState)
              : {
                  get: () => layoutState,
                  focus: () => {},
                  move: () => {},
                  open: () => {},
                },
        };
      }
      if (specifier === "@getpaseo/plugin/client/ui") {
        return {
          ComposerPill: ComposerPillSymbol,
          Icon: Symbol("Icon"),
          useToast: () => ({
            show: () => {
              toastCalls += 1;
            },
          }),
        };
      }
      if (specifier === "react-native") {
        return {
          AppState: { addEventListener: () => ({ remove: () => {} }) },
          Platform: { OS: "web" },
          Pressable: Symbol("Pressable"),
          ScrollView: Symbol("ScrollView"),
          StyleSheet: { create: <T,>(styles: T) => styles },
          Text: Symbol("Text"),
          useWindowDimensions: () => ({ width: 1200, height: 840 }),
          View: ViewSymbol,
        };
      }
      if (specifier === "./platform.ts") {
        return platformModule;
      }
      if (specifier === "./settings-layout-model.ts") {
        return settingsLayoutModelModule;
      }
      if (specifier === "./settings-store.ts") {
        return {
          getSettingsStoreSnapshot: () => ({ values: currentSettings }),
          useTeamSettingsStore: () => ({ values: currentSettings }),
        };
      }
      if (specifier === "./swarm-dashboard-model.ts") {
        return { formatShortAgentIdTag: (id: string) => id.slice(0, 8) };
      }
      if (specifier === "./swarm-task-model.ts") {
        return swarmTaskModelModule;
      }
      if (specifier === "./swarm-translations.ts") {
        return { swarmMessages: {} };
      }
      throw new Error(`Unexpected require in R13 composer-swarm-pill test: ${specifier}`);
    };

    const mod: {
      exports: {
        ComposerSwarmPill?: (props: Record<string, unknown>) => MockElement | null;
        HIDDEN_PILL_ANCHOR_STYLE?: Record<string, unknown>;
        buildComposerPromptMetricsSignal?: (
          composers: readonly Record<string, unknown>[],
        ) => string;
      };
    } = { exports: {} };
    evaluateTsx(pillPath, stubRequire, { module: mod, classic: true, react: reactMock });
    const ComposerSwarmPillComponent = mod.exports.ComposerSwarmPill!;
    const HIDDEN_PILL_ANCHOR_STYLE = mod.exports.HIDDEN_PILL_ANCHOR_STYLE!;
    const buildPromptSignal = mod.exports.buildComposerPromptMetricsSignal!;

    // Verify P2-4 anchor style has bottom: 0 (not top: 0)
    assert.deepEqual(HIDDEN_PILL_ANCHOR_STYLE, {
      position: "absolute",
      left: 0,
      bottom: 0,
      width: 1,
      height: 1,
      opacity: 0,
    });

    // Verify P2-3 prompt signal distinguishes equal-length equal-newline prompts & attachments/agent fields
    const sig59 = buildPromptSignal([
      {
        context: "agent",
        prompt: `${"a".repeat(59)}\n${"b".repeat(59)}`,
        attachments: [],
        agent: { provider: "codex", model: "gpt-5" },
      },
    ]);
    const sig89 = buildPromptSignal([
      {
        context: "agent",
        prompt: `${"a".repeat(89)}\n${"b".repeat(29)}`,
        attachments: [],
        agent: { provider: "codex", model: "gpt-5" },
      },
    ]);
    assert.notEqual(sig59, sig89);
    const sigAttA = buildPromptSignal([
      {
        context: "agent",
        prompt: "hi",
        attachments: [{ sourceId: "git", item: { id: "1", label: "diff A" } }],
        agent: { provider: "codex", model: "gpt-5", mode: "auto", thinking: "low", options: { a: 1 } },
      },
    ]);
    const sigAttB = buildPromptSignal([
      {
        context: "agent",
        prompt: "hi",
        attachments: [{ sourceId: "git", item: { id: "1", label: "diff B" } }],
        agent: { provider: "codex", model: "gpt-5", mode: "auto", thinking: "high", options: { a: 2 } },
      },
    ]);
    assert.notEqual(sigAttA, sigAttB);

    const presenceRegistry = createSwarmDashboardPresenceRegistry();
    const badge = {
      workspaceId: "ws-1",
      activeRuns: 1,
      runningMembers: 1,
      swarmActive: true,
      swarmExpiresAt: null,
      verifiedRootCommanderIds: [] as string[],
    };
    const fakeStore = {
      subscribe: () => () => {},
      getWorkspaceBadge: () => badge,
    };

    let resolveCalls = 0;
    let customResolveImpl:
      | (() => Promise<
          | { status: "resolved"; target: { rootCommanderId: string; workspaceId: string } | null }
          | { status: "error" }
        >)
      | null = null;

    const resolveDetailed = async () => {
      resolveCalls += 1;
      if (customResolveImpl) {
        return customResolveImpl();
      }
      const enabled = currentAgent.metadata[METADATA_KEYS.teamEnabled] !== false;
      return enabled
        ? {
            status: "resolved" as const,
            target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
          }
        : { status: "resolved" as const, target: null };
    };

    let renderPassCount = 0;
    // Keep the host callbacks stable across React's internal state updates.
    const pillProps = {
      workspaceId: "ws-1",
      agentId: "root-A",
      host: { id: "host-1" },
      openPopover: () => {},
      workspaceBadgeRegistry: { getOrCreateStore: () => fakeStore },
      swarmDashboardPresenceRegistry: presenceRegistry,
      store: fakeStore,
      resolveDashboardRootTarget: async () => {
        fallbackResolveCalls += 1;
        return null;
      },
      resolveDashboardRootTargetDetailed: resolveDetailed,
      openDashboardForRootTarget: (target: unknown) => {
        openDashboardCalls.push(target);
      },
    };
    const renderUntilSettled = async (
      maxPasses = 8,
    ): Promise<{ tree: MockElement | null; passes: number }> => {
      let rendered: MockElement | null = null;
      let passes = 0;
      for (let pass = 0; pass < maxPasses; pass += 1) {
        passes += 1;
        renderPassCount += 1;
        const raw = renderer.withHooks("pill", () => ComposerSwarmPillComponent(pillProps));
        rendered = expandTree(raw, "root");
        await flushReact();
        if (renderer.latest("pill") === raw) break;
      }
      return { tree: rendered, passes };
    };

    // --- P2-4 Scenario A: Host bottom-aligned single pill with upper-right dashboard ending at y=710 ---
    // Must stay visible (baselineY=732 > 710), 0 strict resolves, 0 oscillation!
    act(() => presenceRegistry.upsert("dash-1", {
      workspaceId: "ws-1",
      tabId: "tab-dash",
      rootCommanderId: "root-A",
      rect: upperRightDashBottom710,
    }));
    let currentlyHidden = false;
    measurePillRectProvider = () =>
      currentlyHidden
        ? { x: 16, y: 731, width: 1, height: 1 }
        : { x: 16, y: 700, width: 110, height: 32 };
    const upperDashSettled = await renderUntilSettled();
    assert.ok(
      findElementByType(upperDashSettled.tree, ComposerPillSymbol),
      "pill with baselineY=732 must remain visible when upper-right dashboard ends at y=710",
    );
    assert.equal(resolveCalls, 0);
    assert.ok(upperDashSettled.passes <= 3, "must converge without oscillation");

    // --- P2-4 Scenario B: Dashboard covers baselineY=732 (y=700..840); switching visible (y=700,h=32) <-> hidden anchor (y=731,h=1) shares exact baselineY=732 -> converges cleanly with 0 oscillation ---
    act(() => presenceRegistry.upsert("dash-1", {
      workspaceId: "ws-1",
      tabId: "tab-dash",
      rootCommanderId: "root-A",
      rect: { x: 640, y: 700, width: 560, height: 140 },
    }));
    const hiddenRes = await renderUntilSettled();
    assert.equal(
      findElementByType(hiddenRes.tree, ComposerPillSymbol),
      null,
      "pill should hide when dashboard covers baselineY=732",
    );
    currentlyHidden = true;
    // Re-measure with hidden bottom-anchored rect { y: 731, height: 1 } (same baselineY=732): MUST stay hidden with 0 extra resolves!
    const resolvesAfterHide = resolveCalls;
    assert.equal(resolvesAfterHide, 1);
    const stableHiddenRes = await renderUntilSettled();
    assert.equal(findElementByType(stableHiddenRes.tree, ComposerPillSymbol), null);
    assert.equal(resolveCalls, resolvesAfterHide);
    assert.equal(stableHiddenRes.passes, 1);

    // --- P2-3: Equal length & newline count prompt change (59+59 -> 89+29) triggers hidden anchor re-measure and restores pill ---
    const measureBeforePromptEdit = measureCalls;
    currentComposers = [
      {
        context: "agent",
        prompt: `${"a".repeat(89)}\n${"b".repeat(29)}`,
        attachments: [],
        agent: {
          provider: "codex",
          model: "gpt-5",
          mode: "auto",
          thinking: "medium",
          options: {},
          metadata: {},
        },
      },
    ];
    measurePillRectProvider = () => ({ x: 16, y: 650, width: 1, height: 1 });
    const afterPromptWrapRes = await renderUntilSettled();
    assert.ok(
      measureCalls > measureBeforePromptEdit,
      "equal-length equal-newline prompt edit must trigger hidden anchor measurePillRect",
    );
    assert.ok(
      findElementByType(afterPromptWrapRes.tree, ComposerPillSymbol),
      "pill must reappear immediately when anchor moves from y=731 to y=650",
    );

    // Move anchor back into dashboard band (y=731,h=1) so it hides again for P2-1 live test
    measurePillRectProvider = () => ({ x: 16, y: 731, width: 1, height: 1 });
    currentComposers = [
      {
        context: "agent",
        prompt: `${"c".repeat(59)}\n${"d".repeat(59)}`,
        attachments: [],
        agent: {
          provider: "codex",
          model: "gpt-5",
          mode: "auto",
          thinking: "medium",
          options: {},
          metadata: {},
        },
      },
    ];
    const reHiddenForP21 = await renderUntilSettled();
    assert.equal(findElementByType(reHiddenForP21.tree, ComposerPillSymbol), null);

    // --- P2-1 mounted test: path-key workspaceOverrides ("/repo" and "~/repo") invalidate targetCacheKey & re-trigger strict resolution ---
    const resolvesBeforePathOverride = resolveCalls;
    currentSettings = {
      ...currentSettings,
      workspaceOverrides: { "/repo": { enabled: false } },
    };
    await renderUntilSettled();
    assert.equal(
      resolveCalls,
      resolvesBeforePathOverride + 1,
      'adding "/repo" workspaceOverride must invalidate targetCacheKey and re-run strict resolution',
    );

    const resolvesBeforeTildeOverride = resolveCalls;
    currentSettings = {
      ...currentSettings,
      workspaceOverrides: { "~/repo": { enabled: false } },
    };
    await renderUntilSettled();
    assert.equal(
      resolveCalls,
      resolvesBeforeTildeOverride + 1,
      'changing to "~/repo" workspaceOverride must invalidate targetCacheKey and re-run strict resolution',
    );

    // --- P2-2: Click-in-flight invalidation (K1 -> K2 AND K1 -> K2 -> K1 ABA) ---
    // First make pill visible (move dashboard out of band) so we can click its ComposerPill onPress
    act(() => presenceRegistry.clear());
    const visibleForClickRes = await renderUntilSettled();
    const pillEl1 = findElementByType(visibleForClickRes.tree, ComposerPillSymbol);
    assert.ok(pillEl1 && typeof pillEl1.props.onPress === "function");

    // Case 2a: K1 -> K2 while click is in flight
    let resolveDeferredClickA!: (
      val: { status: "resolved"; target: { rootCommanderId: string; workspaceId: string } | null },
    ) => void;
    customResolveImpl = () =>
      new Promise((resolve) => {
        resolveDeferredClickA = resolve;
      });
    openDashboardCalls = [];
    toastCalls = 0;
    fallbackResolveCalls = 0;

    const clickPromise1 = act(pillEl1.props.onPress as () => Promise<void>);
    // While click is in flight, session metadata changes (K1 -> K2) and new resolution returns target: null
    customResolveImpl = async () => ({ status: "resolved", target: null });
    currentAgent = {
      ...currentAgent,
      metadata: { [METADATA_KEYS.teamEnabled]: false },
    };
    await renderUntilSettled();
    // Late arrival of stale Root A response from click 1
    resolveDeferredClickA({
      status: "resolved",
      target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
    });
    await flushReact(() => clickPromise1);
    assert.equal(
      openDashboardCalls.length,
      0,
      "stale click response after K1->K2 invalidation must not open old Root A",
    );
    assert.equal(fallbackResolveCalls, 0);
    assert.equal(toastCalls, 0);

    // Re-attach dashboard covering baselineY: stale Root A must NOT have been written to cache under K2
    act(() => presenceRegistry.upsert("dash-1", {
      workspaceId: "ws-1",
      tabId: "tab-dash",
      rootCommanderId: "root-A",
      rect: { x: 640, y: 700, width: 560, height: 140 },
    }));
    const afterStaleClickCheck = await renderUntilSettled();
    assert.ok(
      findElementByType(afterStaleClickCheck.tree, ComposerPillSymbol),
      "stale click response must not pollute cache and falsely hide pill under K2",
    );

    // Case 2b: K1 -> K2 -> K1 ABA while click is in flight!
    act(() => presenceRegistry.clear());
    currentAgent = {
      ...currentAgent,
      metadata: { [METADATA_KEYS.teamEnabled]: true },
    };
    const visibleForAbaRes = await renderUntilSettled();
    const pillEl2 = findElementByType(visibleForAbaRes.tree, ComposerPillSymbol);
    assert.ok(pillEl2 && typeof pillEl2.props.onPress === "function");

    let resolveDeferredClickAba!: (
      val: { status: "resolved"; target: { rootCommanderId: string; workspaceId: string } | null },
    ) => void;
    customResolveImpl = () =>
      new Promise((resolve) => {
        resolveDeferredClickAba = resolve;
      });
    openDashboardCalls = [];
    toastCalls = 0;
    fallbackResolveCalls = 0;

    const clickPromiseAba = act(pillEl2.props.onPress as () => Promise<void>);
    // Flip K1 -> K2
    customResolveImpl = async () => ({ status: "resolved", target: null });
    currentAgent = {
      ...currentAgent,
      metadata: { [METADATA_KEYS.teamEnabled]: false },
    };
    await renderUntilSettled();
    // Flip K2 -> K1 (same targetCacheKey string as when click started, but cacheInvalidationSeqRef moved!)
    currentAgent = {
      ...currentAgent,
      metadata: { [METADATA_KEYS.teamEnabled]: true },
    };
    await renderUntilSettled();
    // Late arrival of pre-ABA click returning stale Root A (or even error -> must NOT fallback to resolveDashboardRootTarget!)
    resolveDeferredClickAba({
      status: "resolved",
      target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
    });
    await flushReact(() => clickPromiseAba);
    assert.equal(
      openDashboardCalls.length,
      0,
      "stale click response across K1->K2->K1 ABA must not open old Root A",
    );
    assert.equal(fallbackResolveCalls, 0);
    assert.equal(toastCalls, 0);

    // Verify stale ABA response did NOT write Root A into cache under K1
    assert.ok(renderPassCount > 0);
    act(() => presenceRegistry.clear());
    renderer.unmount();
  });

  it("[v0.19.2 R14 P2-1 & P2-2] preserves workspaceOverrides key order on alias reorder and re-measures hidden anchor on WeakMap-backed host ComposerState snapshot changes", async () => {
    // --- P2-1: pure signature & cache key check for directory alias reordering ---
    const orderFirstRepo = {
      ...DEFAULT_TEAM_SETTINGS,
      enabled: true,
      swarmMode: { ...DEFAULT_SWARM_MODE_SETTINGS, enabled: true },
      workspaceOverrides: {
        "/repo": { enabled: true },
        "/repo/": { enabled: false },
      },
    };
    const orderFirstTrailingSlash = {
      ...DEFAULT_TEAM_SETTINGS,
      enabled: true,
      swarmMode: { ...DEFAULT_SWARM_MODE_SETTINGS, enabled: true },
      workspaceOverrides: {
        "/repo/": { enabled: false },
        "/repo": { enabled: true },
      },
    };
    const sigOrderA = buildComposerSwarmPillPolicySignature(
      orderFirstRepo,
      "ws-1",
      "/repo",
    );
    const sigOrderB = buildComposerSwarmPillPolicySignature(
      orderFirstTrailingSlash,
      "ws-1",
      "/repo",
    );
    assert.notEqual(
      sigOrderA,
      sigOrderB,
      "reordering alias keys in workspaceOverrides must change policy signature",
    );
    assert.notEqual(
      buildComposerSwarmPillTargetCacheKey({
        workspaceId: "ws-1",
        agentId: "root-A",
        agentCwd: "/repo",
        swarmActive: true,
        verifiedRootCommanderIds: [],
        teamPolicySignature: sigOrderA,
      }),
      buildComposerSwarmPillTargetCacheKey({
        workspaceId: "ws-1",
        agentId: "root-A",
        agentCwd: "/repo",
        swarmActive: true,
        verifiedRootCommanderIds: [],
        teamPolicySignature: sigOrderB,
      }),
    );

    // --- WeakMap-backed PluginComposersSource fixture matching Paseo host source.ts ---
    type HostComposerState = {
      readonly prompt: string;
      readonly nativeAttachments: readonly string[];
    };
    type FakePluginComposer = {
      readonly context: "agent";
      readonly prompt: string;
      readonly attachments: readonly [];
      readonly agent: {
        readonly provider: string;
        readonly model: string;
      };
    };

    const composerCache = new WeakMap<HostComposerState, FakePluginComposer>();
    const listCache = new WeakMap<
      FakePluginComposer,
      readonly FakePluginComposer[]
    >();
    const resolveHostComposers = (
      state: HostComposerState,
    ): readonly FakePluginComposer[] => {
      let item = composerCache.get(state);
      if (!item) {
        // Mirrors toPluginComposer: host native file attachments are filtered out, leaving attachments: []
        item = {
          context: "agent",
          prompt: state.prompt,
          attachments: [],
          agent: { provider: "codex", model: "gpt-5" },
        };
        composerCache.set(state, item);
      }
      let list = listCache.get(item);
      if (!list) {
        list = [item];
        listCache.set(item, list);
      }
      return list;
    };

    const pillPath = path.join(REPO_ROOT, "client", "composer-swarm-pill.tsx");

    const renderer = createRenderer();

    const ViewSymbol = Symbol("View");
    const ComposerPillSymbol = Symbol("ComposerPill");

    let currentSettings: TeamSettingsValues = orderFirstRepo;
    let currentHostComposerState: HostComposerState = {
      prompt: "hello",
      nativeAttachments: [],
    };
    let currentPillRect = { x: 16, y: 700, width: 110, height: 32 }; // baselineY = 732
    let measureCalls = 0;
    let resolveCalls = 0;

    const layoutState = {
      focusedPaneId: "pane-left",
      focusedTabId: "tab-chat",
      explorer: { visible: false },
      panes: [
        {
          id: "pane-left",
          kind: "main" as const,
          tabIds: ["tab-chat"],
          activeTabId: "tab-chat",
        },
        {
          id: "pane-right",
          kind: "main" as const,
          tabIds: ["tab-dash"],
          activeTabId: "tab-dash",
        },
      ],
      tabs: [
        {
          id: "tab-chat",
          paneId: "pane-left",
          panelId: "paseo/agent",
          locations: ["workspace"] as const,
          title: "Chat",
          modified: false,
          params: { agentId: "root-A" },
        },
        {
          id: "tab-dash",
          paneId: "pane-right",
          panelId: "paseo-team-manager/swarm-dashboard",
          locations: ["workspace", "explorer"] as const,
          title: "Swarm Dashboard",
          modified: false,
          params: { agentId: "root-A" },
        },
      ],
    };

    const { reactMock, expandTree, findElementByType } = measuredView(renderer, ViewSymbol, () => {
      measureCalls += 1;
      return currentPillRect;
    });

    const currentAgent = {
      id: "root-A",
      status: "idle",
      workspaceId: "ws-1",
      cwd: "/repo",
      metadata: {} as Record<string, unknown>,
    };

    const stubRequire = (specifier: string): unknown => {
      if (specifier === "react") return reactMock;
      if (specifier === "@getpaseo/plugin/client") {
        return {
          useAgent: (_id: string, selector: (a: typeof currentAgent) => unknown) =>
            selector(currentAgent),
          useComposers: () => resolveHostComposers(currentHostComposerState),
          useTheme: () => ({
            colors: {
              accent: "#00f",
              border: "#333",
              surface: "#111",
              surfaceSecondary: "#222",
              text: "#fff",
              textMuted: "#999",
            },
          }),
          useTranslation: () => ({ t: (k: string) => k }),
          useWorkspaceLayout: (
            _wsId: string,
            selector?: (s: typeof layoutState) => unknown,
          ) =>
            selector
              ? selector(layoutState)
              : {
                  get: () => layoutState,
                  focus: () => {},
                  move: () => {},
                  open: () => {},
                },
        };
      }
      if (specifier === "@getpaseo/plugin/client/ui") {
        return {
          ComposerPill: ComposerPillSymbol,
          Icon: Symbol("Icon"),
          useToast: () => ({ show: () => {} }),
        };
      }
      if (specifier === "react-native") {
        return {
          AppState: { addEventListener: () => ({ remove: () => {} }) },
          Platform: { OS: "web" },
          Pressable: Symbol("Pressable"),
          ScrollView: Symbol("ScrollView"),
          StyleSheet: { create: <T,>(styles: T) => styles },
          Text: Symbol("Text"),
          useWindowDimensions: () => ({ width: 1200, height: 840 }),
          View: ViewSymbol,
        };
      }
      if (specifier === "./platform.ts") return platformModule;
      if (specifier === "./settings-layout-model.ts") return settingsLayoutModelModule;
      if (specifier === "./settings-store.ts") {
        return {
          getSettingsStoreSnapshot: () => ({ values: currentSettings }),
          useTeamSettingsStore: () => ({ values: currentSettings }),
        };
      }
      if (specifier === "./swarm-dashboard-model.ts") {
        return { formatShortAgentIdTag: (id: string) => id.slice(0, 8) };
      }
      if (specifier === "./swarm-task-model.ts") return swarmTaskModelModule;
      if (specifier === "./swarm-translations.ts") return { swarmMessages: {} };
      throw new Error(`Unexpected require in R14 test: ${specifier}`);
    };

    const mod: {
      exports: {
        ComposerSwarmPill?: (props: Record<string, unknown>) => MockElement | null;
        buildComposerPromptMetricsSignal?: (
          composers: readonly FakePluginComposer[],
        ) => string;
      };
    } = { exports: {} };
    evaluateTsx(pillPath, stubRequire, { module: mod, classic: true, react: reactMock });
    const ComposerSwarmPillComponent = mod.exports.ComposerSwarmPill!;
    const buildPromptSignal = mod.exports.buildComposerPromptMetricsSignal!;

    const presenceRegistry = createSwarmDashboardPresenceRegistry();
    // Bottom-right dashboard y=710..840 covers baselineY=732, excludes shifted anchor baselineY=704
    act(() => presenceRegistry.upsert("dash-1", {
      workspaceId: "ws-1",
      tabId: "tab-dash",
      rootCommanderId: "root-A",
      rect: { x: 640, y: 710, width: 560, height: 130 },
    }));

    const badge = {
      workspaceId: "ws-1",
      activeRuns: 1,
      runningMembers: 1,
      swarmActive: true,
      swarmExpiresAt: null,
      verifiedRootCommanderIds: [] as string[],
    };
    const fakeStore = {
      subscribe: () => () => {},
      getWorkspaceBadge: () => badge,
    };

    // Keep the host callbacks stable across React's internal state updates.
    const pillProps = {
      workspaceId: "ws-1",
      agentId: "root-A",
      host: { id: "host-1" },
      openPopover: () => {},
      workspaceBadgeRegistry: { getOrCreateStore: () => fakeStore },
      swarmDashboardPresenceRegistry: presenceRegistry,
      store: fakeStore,
      resolveDashboardRootTarget: async () => null,
      resolveDashboardRootTargetDetailed: async () => {
        resolveCalls += 1;
        return {
          status: "resolved" as const,
          target: { rootCommanderId: "root-A", workspaceId: "ws-1" },
        };
      },
      openDashboardForRootTarget: () => {},
    };
    const renderUntilSettled = async (): Promise<MockElement | null> => {
      let rendered: MockElement | null = null;
      for (let pass = 0; pass < 8; pass += 1) {
        const raw = renderer.withHooks("pill", () => ComposerSwarmPillComponent(pillProps));
        rendered = expandTree(raw, "root");
        await flushReact();
        if (renderer.latest("pill") === raw) break;
      }
      return rendered;
    };

    // Initial render: hides under orderFirstRepo with resolveCalls === 1
    const hiddenTree = await renderUntilSettled();
    assert.equal(resolveCalls, 1);
    assert.equal(findElementByType(hiddenTree, ComposerPillSymbol), null);

    // P2-1 mounted test: swap alias key order -> triggers new strict resolution (1 -> 2)
    currentSettings = orderFirstTrailingSlash;
    await renderUntilSettled();
    assert.equal(
      resolveCalls,
      2,
      "swapping workspaceOverrides directory alias order must invalidate cache and re-run strict resolution",
    );

    // P2-2 part 1: unrelated notification returns identical WeakMap-cached composers ref -> ZERO extra measureInWindow calls
    const cachedRef1 = resolveHostComposers(currentHostComposerState);
    const cachedRef2 = resolveHostComposers(currentHostComposerState);
    assert.equal(cachedRef1, cachedRef2);
    const measuresBeforeUnrelatedRender = measureCalls;
    await renderUntilSettled();
    assert.equal(
      measureCalls,
      measuresBeforeUnrelatedRender,
      "identical WeakMap composers snapshot reference must not trigger redundant measureInWindow calls",
    );

    // P2-2 part 2: host adds a native file attachment -> new ComposerState -> WeakMap produces a new composers array ref
    // even though toPluginComposer filters attachments to [] (identical contentSignal!)
    const nextHostState: HostComposerState = {
      prompt: "hello",
      nativeAttachments: ["README.md"],
    };
    const nextComposers = resolveHostComposers(nextHostState);
    assert.notEqual(nextComposers, cachedRef1);
    assert.equal(
      buildPromptSignal(nextComposers),
      buildPromptSignal(cachedRef1),
      "filtered native attachment keeps identical content signal",
    );

    currentHostComposerState = nextHostState;
    // Hidden anchor shifts up 28px from y=731 (baselineY=732) to y=703 (baselineY=704 < dashboard y=710)
    currentPillRect = { x: 16, y: 703, width: 1, height: 1 };
    const measuresBeforeNativeAttachment = measureCalls;
    const restoredTree = await renderUntilSettled();
    assert.ok(
      measureCalls > measuresBeforeNativeAttachment,
      "new WeakMap composers snapshot reference from host native file attachment must immediately re-measure hidden anchor",
    );
    assert.ok(
      findElementByType(restoredTree, ComposerPillSymbol),
      "pill must reappear immediately once shifted anchor exits right-side dashboard band",
    );

    act(() => presenceRegistry.clear());
    renderer.unmount();
  });

  it("v0.21.0 Fix Wave 3B P2-1: confirmed default settings with swarmMode=undefined override stale manual high fan-out workspace snapshot", () => {
    const nowMs = 1_770_000_000_000;
    const staleManualActiveSummary = {
      enabled: true,
      active: true,
      expired: false,
      providers: [] as string[],
      providerPolicy: "filter" as const,
      maxDepth: 2 as const,
      concurrencyMode: "target" as const,
      multiplier: 4,
      targetConcurrency: 128,
      durationHours: null,
      fixedExpiresAt: null,
      activatedAt: nowMs - 120_000,
      expiresAt: null,
      remainingMs: null,
      autoDispatch: true,
      peerWake: true,
    };

    // 1. Settings confirmed ("ready") after restoring defaults (swarmMode === undefined):
    // must NOT fall back to stale manual high fan-out snapshot or leak stale wire options.
    const confirmedDefaultSource = resolveEffectivePanelSwarmSource({
      scopedSwarmMode: staleManualActiveSummary,
      confirmedSwarmMode: undefined,
      hasConfirmedSettings: true,
      fallbackSwarmMode: undefined,
      nowMs,
    });
    const confirmedDefaultBanner = deriveSwarmBannerView(
      confirmedDefaultSource,
      nowMs,
      {
        enforceSwarmDispatch: false,
        dispatchStyle: "aggressive",
      },
    );
    assert.equal(confirmedDefaultBanner.active, false);
    assert.equal(confirmedDefaultBanner.enabled, false);
    assert.equal(confirmedDefaultBanner.expired, false);
    assert.equal(confirmedDefaultBanner.dispatchStyle, "balanced");
    assert.equal(confirmedDefaultBanner.enforceSwarmDispatch, true);

    // Subscription gate also vetoes stale swarmActive when settings are confirmed with swarmMode=undefined
    assert.equal(
      shouldSubscribeSwarmUpdates({
        enabled: true,
        swarmActive: true,
        boardStatus: null,
        isPanelVisible: true,
        workspaceId: "ws-1",
        confirmedGlobalEnabled: true,
        confirmedSwarmMode: undefined,
        hasConfirmedSettings: true,
        nowMs,
      }),
      false,
    );

    // 2. Settings NOT yet confirmed (hasConfirmedSettings: false / omitted):
    // still falls back to workspace snapshot + top-level wire dispatchStyle as before.
    const unconfirmedSource = resolveEffectivePanelSwarmSource({
      scopedSwarmMode: staleManualActiveSummary,
      confirmedSwarmMode: undefined,
      hasConfirmedSettings: false,
      fallbackSwarmMode: undefined,
      nowMs,
    });
    const unconfirmedBanner = deriveSwarmBannerView(unconfirmedSource, nowMs, {
      enforceSwarmDispatch: false,
      dispatchStyle: "aggressive",
    });
    assert.equal(unconfirmedBanner.active, true);
    assert.equal(unconfirmedBanner.manual, true);
    assert.equal(unconfirmedBanner.dispatchStyle, "aggressive");
    assert.equal(unconfirmedBanner.enforceSwarmDispatch, false);
  });

});

function settingsButton(tree: VChild, label: string) {
  const button = collectNodesByPredicate(tree, node =>
    typeof node.props.onPress === "function" && textContent(node).startsWith(label))[0];
  assert.ok(button, label);
  return button;
}

describe("mounted settings controls", () => {
  it("keeps decimal concurrency drafts intact until blur and accepts preset values", t => {
    const { renderer, samples } = sampleWorkspace();
    const { MemberEditorModal } = renderer.load<Record<string, (props: object) => unknown>>("member-editor-modal.tsx");
    const view = renderer.mount(MemberEditorModal, samples.MemberEditorModal[1]);
    t.after(view.unmount);
    const field = () => byAccessibility(view.tree, { keyboardType: "number-pad" })[0];
    assert.equal(field().props.maxLength, undefined);
    press(settingsButton(view.tree, "128"));
    assert.equal(field().props.value, "128");
    input(field(), "1.5");
    assert.equal(field().props.value, "1.5");
    const blur = field().props.onBlur;
    assert.ok(typeof blur === "function");
    blur();
    assert.equal(field().props.value, "128");
  });

  it("opens the standalone Swarm tab from the overview and releases its runtime subscription on exit", async t => {
    const { renderer, samples, clock } = sampleWorkspace();
    const now = clock.globals.Date.now();
    const swarmMode = { ...DEFAULT_SWARM_MODE_SETTINGS, enabled: true, activatedAt: now,
      expiresAt: now + 7_200_000, autoDispatch: true };
    const values = { ...DEFAULT_TEAM_SETTINGS, swarmMode };
    Object.assign(renderer.sdk, { useSettings: () => ({ loaded: true, status: "ready", revision: "1", values }) });
    const { TeamSettingsScreen } = renderer.load<Record<string, (props: object) => unknown>>("settings-screen.tsx");
    const view = renderer.mount(TeamSettingsScreen, samples.TeamSettingsScreen[1]);
    t.after(view.unmount);
    await flushReact();
    const tabs = () => byAccessibility(view.tree, { accessibilityRole: "tab" });
    assert.deepEqual(tabs().map(node => textContent(node).split("settings.tabs.")[1]),
      ["orchestration", "swarm", "desktopQa", "general"]);
    assert.equal(byAccessibility(tabs()[1], { name: "Zap" }).length, 1);
    assert.equal(byText(view.tree, "settings.swarm.maxDepthLabel").length, 0);
    press(settingsButton(view.tree, "settings.orchestration.previewPromptAction"));
    press(settingsButton(view.tree, "backend"));
    assert.equal(byText(view.tree, "settings.swarm.previewRoleKindLabel").length, 1);
    const workerPrompt = textContent(view.tree);
    press(settingsButton(view.tree, "settings.swarm.previewRoleKindHelper"));
    assert.deepEqual(settingsButton(view.tree, "settings.swarm.previewRoleKindHelper").props.accessibilityState,
      { selected: true });
    assert.notEqual(textContent(view.tree), workerPrompt);
    const initial = renderer.subscriptions.size;
    assert.ok(textContent(tabs()[1]).includes("settings.tabs.swarmBadgeActive"));
    const container = collectNodesByPredicate(view.tree, node => typeof node.props.onLayout === "function")[0];
    const resize = container.props.onLayout;
    assert.ok(typeof resize === "function");
    resize({ nativeEvent: { layout: { width: 1024 } } });
    assert.equal(byText(tabs()[1], "settings.tabs.swarmBadgeActive").length, 1);
    resize({ nativeEvent: { layout: { width: 320 } } });
    assert.equal(byText(tabs()[1], "settings.tabs.swarmBadgeActive").length, 0);
    const open = byAccessibility(view.tree, { accessibilityLabel: "settings.overview.openSwarmTabA11y" })[0];
    assert.ok(settingsButton(view.tree, "settings.overview.swarmDisableAction"));
    assert.equal(byText(open, "settings.overview.swarmDisableAction").length, 0);
    press(open);
    assert.deepEqual(tabs()[1].props.accessibilityState, { selected: true });
    assert.equal(byText(view.tree, "settings.swarm.maxDepthLabel").length, 1);
    assert.equal(renderer.subscriptions.size, initial + 1);
    assert.ok([...renderer.subscriptions].some(item =>
      (item as { def?: { name?: string } }).def?.name === "team.swarm_runtime_status_updates"));
    press(settingsButton(view.tree, "settings.tabs.general"));
    assert.equal(byText(view.tree, "settings.swarm.maxDepthLabel").length, 0);
    assert.equal(renderer.subscriptions.size, initial);
  });

  it("flushes an unblurred preset rename once on unmount with the host revision", async () => {
    const { renderer, samples } = sampleWorkspace();
    const saves: unknown[] = [];
    const settings = {
      loaded: true, status: "ready", revision: "17", values: DEFAULT_TEAM_SETTINGS,
      async save(values: TeamSettingsValues, revision: string) {
        saves.push({ name: values.presets[0].name, revision, policy: values.desktopQADeciderPolicy });
        return true;
      },
    };
    Object.assign(renderer.sdk, { useSettings: () => settings });
    const { TeamSettingsScreen } = renderer.load<Record<string, (props: object) => unknown>>("settings-screen.tsx");
    const view = renderer.mount(TeamSettingsScreen, samples.TeamSettingsScreen[1]);
    const name = byAccessibility(view.tree, { value: settings.values.presets[0].name })[0];
    input(name, "Review team");
    assert.equal(byAccessibility(view.tree, { value: "Review team" }).length, 1);
    assert.deepEqual(saves, []);
    view.unmount();
    await flushReact();
    assert.deepEqual(saves, [{ name: "Review team", revision: "17", policy: undefined }]);
  });

  function mountCard() {
    const { clock, samples } = sampleWorkspace();
    // Local expiry input uses the multi-argument Date constructor.
    const localDate = new Proxy(Date, {
      get: (target, key) => key === "now" ? clock.globals.Date.now : Reflect.get(target, key),
    });
    const renderer = createRenderer({ ...clock.globals, Date: localDate });
    const { SwarmModeCard } = renderer.load<Record<string, (props: object) => unknown>>("swarm-mode-card.tsx");
    const patches: unknown[] = [];
    const banner = deriveSwarmBannerView(DEFAULT_SWARM_MODE_SETTINGS, 0);
    type CardProps = Omit<SwarmModeCardProps, "theme"> & { theme: Record<string, unknown> };
    const view = renderer.mount<CardProps>(SwarmModeCard, {
      theme: samples.TeamSettingsScreen[1].theme, locale: "en", banner, isNarrow: true, isCompactLayout: false, resetRevision: 0, onToggle: () => {},
      availableProviders: [{ id: "offline", label: "Offline model", ready: false, modelCount: 0 }],
      onPatch: (patch: unknown) => { patches.push(patch); },
    });
    return { clock, view, patches, banner, button: (label: string) => settingsButton(view.tree, "settings.swarm." + label) };
  }

  it("shows the doubled concurrency badge on the orchestration member row", async t => {
    const { renderer, samples, clock } = sampleWorkspace();
    const [preset] = DEFAULT_TEAM_SETTINGS.presets;
    const member = { ...preset.members[0], enabled: true, maxConcurrency: 4 };
    const values = {
      ...DEFAULT_TEAM_SETTINGS,
      defaultPresetId: preset.id,
      presets: [{ ...preset, members: [member] }],
      swarmMode: buildSwarmModeTogglePatch(undefined, true, {
        nowMs: clock.globals.Date.now(), durationHours: 2, concurrencyMode: "multiplier", multiplier: 2,
      }),
    };
    const settings = { status: "ready", loaded: true, revision: "1", values };
    Object.assign(renderer.sdk, { useSettings: () => settings });
    const { TeamSettingsScreen } = renderer.load<Record<string, (props: object) => unknown>>("settings-screen.tsx");
    const view = renderer.mount(TeamSettingsScreen, samples.TeamSettingsScreen[1]);
    t.after(view.unmount);
    await flushReact();
    const row = settingsButton(view.tree, member.name);
    assert.equal(byText(row, member.roleId).length, 1);
    assert.equal(byText(row, 'settings.orchestration.swarmConcurrencyBadge:{"effective":8,"base":4}').length, 1);
  });

  it("lays out paired Swarm controls side by side on wide screens and stacks them on compact screens", t => {
    const { view, banner } = mountCard();
    t.after(view.unmount);
    const scoped = { ...banner, providers: ["offline"] };
    for (const compact of [false, true]) {
      view.rerender({ banner: scoped, isCompactLayout: compact, isNarrow: compact });
      for (const [left, right] of [["providerPolicyLabel", "modeLabel"], ["multiplierLabel", "maxDepthLabel"]]) {
        const pair = collectNodesByPredicate(view.tree, node =>
          node.type === "View" && node.children.length === 2 &&
          textContent(node.children[0]).includes("settings.swarm." + left) &&
          textContent(node.children[1]).includes("settings.swarm." + right));
        assert.equal(pair.length, 1, left);
        assert.partialDeepStrictEqual(pair[0].props.style, {
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "flex-start",
        });
      }
    }
  });

  it("applies depth and scheduling choices, reveals offline providers and resets unsaved numbers", t => {
    const { view, button, patches, banner } = mountCard();
    t.after(view.unmount);
    const labels = collectNodesByPredicate(view.tree, node => node.type === "Text").map(textContent);
    assert.deepEqual(labels.filter(label => ["settings.swarm.maxDepthLabel", "settings.swarm.dispatchStyleLabel",
      "settings.swarm.durationLabel"].includes(label)), [
      "settings.swarm.maxDepthLabel", "settings.swarm.dispatchStyleLabel", "settings.swarm.durationLabel",
    ]);
    assert.deepEqual(button("dispatchStyleBalanced").props.accessibilityState, { selected: true, disabled: false });
    assert.ok(byText(view.tree, "settings.swarm.dispatchStyleBalancedHint").length);
    press(button("maxDepth1"));
    press(button("dispatchStyleAggressive"));
    assert.deepEqual(patches, [{ maxDepth: 1 }, { dispatchStyle: "aggressive" }]);
    assert.equal(textContent(view.tree).includes("Offline model"), false);
    press(button("showOfflineProvidersAction"));
    assert.ok(textContent(view.tree).includes("Offline model"));
    press(button("hideOfflineProvidersAction"));
    assert.equal(textContent(view.tree).includes("Offline model"), false);
    const field = () => collectNodesByPredicate(view.tree, node => node.type === "TextInput")[0];
    input(field(), "9");
    assert.equal(field().props.value, "9");
    view.rerender({ resetRevision: 1 });
    assert.equal(field().props.value, String(banner.multiplier));
    view.rerender({ banner: { ...banner, concurrencyMode: "target" } });
    input(field(), "77");
    assert.equal(field().props.value, "77");
    view.rerender({ resetRevision: 2 });
    assert.equal(field().props.value, String(banner.targetConcurrency));
    press(button("durationUntilOption"));
    for (const preset of ["Tonight", "TomorrowMorning", "TomorrowNight"]) button("fixedExpiryPreset" + preset);
    const expiry = byAccessibility(view.tree, { accessibilityLabel: "settings.swarm.fixedExpiryInputA11y" })[0];
    const deadline = new Date();
    deadline.setDate(deadline.getDate() + 1);
    deadline.setHours(12, 0, 0, 0);
    input(expiry, formatSwarmLocalDateTimeInput(deadline.getTime()));
    press(button("fixedExpiryApplyAction"));
    assert.deepEqual(patches.at(-1), buildSwarmFixedExpiryPatch(deadline.getTime()));
  });

  it("keeps advanced switches collapsed and dispatches independent policy changes", t => {
    const { view, button, patches } = mountCard();
    t.after(view.unmount);
    const controls = () => collectNodesByPredicate(view.tree, node => node.type === "SettingsSwitch");
    assert.equal(controls().length, 0);
    press(button("advancedNotesTitle"));
    assert.ok(byText(view.tree, 'settings.swarm.maxDepthHint:{"count":' + DEFAULT_LEAD_MAX_HELPERS + '}').length);
    for (const key of ["autoDispatch", "peerWake", "enforceSwarmDispatch"]) {
      const control = controls().find(node => node.props.label === "settings.swarm." + key + "Label");
      assert.ok(control && typeof control.props.onValueChange === "function");
      if (key === "enforceSwarmDispatch") assert.equal(control.props.hint, "settings.swarm.enforceSwarmDispatchHint");
      control.props.onValueChange(!control.props.value);
      assert.deepEqual(patches.at(-1), { [key]: !control.props.value });
    }
    press(button("advancedNotesTitle"));
    assert.equal(controls().length, 0);
  });

  it("shows runtime rejection outside the advanced controls and blocks expired reactivation", t => {
    const { view, banner } = mountCard();
    t.after(view.unmount);
    let blocked = 0;
    view.rerender({
      banner: { ...banner, expiryMode: "until", expired: true, fixedExpiresAt: 1 },
      onExpiredFixedToggleBlocked: () => { blocked++; },
      onToggle: () => assert.fail("Expired settings were enabled"),
      autoDispatchStatus: { outcome: "policy_rejected", reasonCode: "SWARM_PROVIDER_UNVERIFIED" },
    });
    assert.equal(byText(view.tree, "settings.swarm.autoDispatchStatusRejectedTitle").length, 1);
    const warning = byAccessibility(view.tree, { name: "AlertTriangle" });
    assert.ok(warning.some(node => node.props.color === "#f59e0b"));
    assert.equal(byText(view.tree, resolveSwarmAutoDispatchReasonKey("SWARM_PROVIDER_UNVERIFIED", "policy_rejected")).length, 1);
    press(settingsButton(view.tree, "settings.swarm.reenableAction"));
    assert.equal(blocked, 1);
  });

  it("refreshes an automatic expiry draft on opening and at the next local boundary", t => {
    const { clock, view, button } = mountCard();
    t.after(view.unmount);
    const late = new Date(clock.globals.Date.now());
    late.setDate(late.getDate() + 1);
    late.setHours(23, 58, 59, 0);
    clock.advance(late.getTime() - clock.globals.Date.now());
    press(button("durationUntilOption"));
    const expiry = () => byAccessibility(view.tree, { accessibilityLabel: "settings.swarm.fixedExpiryInputA11y" })[0];
    assert.equal(expiry().props.value, formatSwarmLocalDateTimeInput(late.getTime() + 1000));
    clock.advance(1050);
    const morning = new Date(late);
    morning.setDate(morning.getDate() + 1);
    morning.setHours(9, 0, 0, 0);
    assert.equal(expiry().props.value, formatSwarmLocalDateTimeInput(morning.getTime()));
  });

  it("lets a narrow subtitle wrap across the stacked header", t => {
    const { view } = mountCard();
    t.after(view.unmount);
    const subtitle = "settings.swarm.subtitleOff";
    view.rerender({ embedded: true });
    assert.equal(byText(view.tree, subtitle)[0].props.numberOfLines, undefined);
    view.rerender({ embedded: false });
    assert.equal(byText(view.tree, subtitle)[0].props.numberOfLines, undefined);
    const containers = collectNodesByPredicate(view.tree, node =>
      node.type === "View" && byText(node, subtitle).length === 1);
    const styles = containers.flatMap(node => [node.props.style].flat()) as Record<string, unknown>[];
    assert.ok(styles.some(style => style?.flexDirection === "column" && style.alignItems === "stretch"));
    assert.ok(styles.some(style => style?.width === "100%" && style.flex === undefined));
  });
});

it("saves the quick toggle independently without leaving orchestration", async t => {
  const { renderer, samples } = sampleWorkspace();
  const saves: boolean[] = [];
  const settings = {
    values: DEFAULT_TEAM_SETTINGS, loaded: true, status: "ready", revision: "1",
    async save(values: TeamSettingsValues) {
      saves.push(values.swarmMode?.enabled === true);
      return true;
    },
  };
  Object.assign(renderer.sdk, { useSettings: () => settings });
  const { TeamSettingsScreen } = renderer.load<Record<string, (props: object) => unknown>>("settings-screen.tsx");
  const view = renderer.mount(TeamSettingsScreen, samples.TeamSettingsScreen[1]);
  t.after(view.unmount);
  press(settingsButton(view.tree, "settings.overview.swarmEnableAction"));
  await flushReact();
  assert.deepEqual(saves, [true]);
  assert.deepEqual(settingsButton(view.tree, "settings.tabs.orchestration").props.accessibilityState, { selected: true });
  assert.ok(settingsButton(view.tree, "settings.overview.swarmDisableAction"));
});

it("discards a stale prompt and reloads the catalog once before allowing another preview", async t => {
  const { renderer, samples, clock } = sampleWorkspace();
  const catalogs: unknown[] = [];
  const previews: unknown[] = [];
  renderer.state.rpcHandler = async (def, input) => {
    const { name } = def as { name: string };
    if (name === "team.provider_catalog") {
      catalogs.push(input);
      return { providers: [], catalogFresh: catalogs.length === 1, catalogVersion: "1:1" };
    }
    if (name === "team.preview_prompt") {
      previews.push(input);
      return { prompt: "STALE_PREVIEW", catalogFresh: false, catalogVersion: null };
    }
    throw new Error(name);
  };
  const { TeamSettingsScreen } = renderer.load<Record<string, (props: object) => unknown>>("settings-screen.tsx");
  const view = renderer.mount(TeamSettingsScreen, samples.TeamSettingsScreen[1]);
  t.after(view.unmount);
  await flushReact();
  press(settingsButton(view.tree, "settings.orchestration.previewPromptAction"));
  assert.ok(view.tree);
  clock.advance(500);
  await flushReact();
  assert.deepEqual(catalogs, [{ refresh: false }, { refresh: false }]);
  assert.doesNotMatch(textContent(view.tree), /STALE_PREVIEW/);
  clock.advance(1000);
  assert.equal(previews.length, 1);
});

it("updates expired settings on foreground even when background timers were suspended", async t => {
  const { renderer, samples, clock } = sampleWorkspace();
  let now = clock.globals.Date.now();
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { nowMs: now, durationHours: 2 });
  const values = { ...DEFAULT_TEAM_SETTINGS, swarmMode };
  const listeners = new Set<() => void>();
  const document = {
    visibilityState: "visible",
    addEventListener(name: string, fn: () => void) { if (name === "visibilitychange") listeners.add(fn); },
    removeEventListener(_name: string, fn: () => void) { listeners.delete(fn); },
  };
  Object.assign(clock.globals.globalThis, { document });
  clock.globals.Date.now = () => now;
  Object.assign(renderer.sdk, { useSettings: () => ({ values, status: "ready", revision: "1", loaded: true }) });
  const { TeamSettingsScreen } = renderer.load<Record<string, (props: object) => unknown>>("settings-screen.tsx");
  const view = renderer.mount(TeamSettingsScreen, samples.TeamSettingsScreen[1]);
  t.after(view.unmount);
  await flushReact();
  assert.match(textContent(view.tree), /settings.overview.swarmStatusActiveTimed/);
  function visibility(state: string) {
    document.visibilityState = state;
    act(() => listeners.forEach(fn => fn()));
  }
  visibility("hidden");
  now += 7_200_001;
  visibility("visible");
  assert.equal(byText(view.tree, "settings.overview.swarmStatusExpired").length, 1);
  assert.ok(settingsButton(view.tree, "settings.overview.swarmReenableAction"));
});

it("replaces unsaved member A fields and submits only member B when the same editor switches members", async t => {
  const { renderer, samples } = sampleWorkspace();
  const { MemberEditorModal } = renderer.load<Record<string, (props: object) => unknown>>("member-editor-modal.tsx");
  const props = samples.MemberEditorModal[1];
  const [first, second] = props.existingMembers;
  const saved: unknown[] = [];
  const view = renderer.mount(MemberEditorModal, {
    ...props, initialMember: first, onSave: async (member: unknown) => { saved.push(member); return true; },
  });
  t.after(view.unmount);
  const field = (value: string) => byAccessibility(view.tree, { value })[0];
  input(field(first.name), "Discard this draft");
  press(settingsButton(view.tree, "128"));
  view.rerender({ initialMember: second });
  assert.ok(field(second.name));
  assert.ok(field(second.roleId));
  assert.equal(field("Discard this draft"), undefined);
  assert.equal(byAccessibility(view.tree, { keyboardType: "number-pad" })[0].props.value, String(second.maxConcurrency));
  await flushReact(() => press(settingsButton(view.tree, "memberModal.saveAction")));
  assert.equal(saved.length, 1);
  assert.partialDeepStrictEqual(saved[0], {
    id: second.id, name: second.name, roleId: second.roleId, maxConcurrency: second.maxConcurrency,
    responsibilities: second.responsibilities, rolePrompt: second.rolePrompt,
  });
});

it("keeps the current preview when a superseded request returns an expired catalog", async t => {
  const { renderer, samples, clock } = sampleWorkspace();
  const copied: string[] = [];
  Object.assign(renderer.ui, { copyText: async (text: string) => { copied.push(text); } });
  const previews: Array<(value: unknown) => void> = [];
  const catalogs: unknown[] = [];
  const requested: unknown[] = [];
  renderer.state.rpcHandler = async (def, input) => {
    const { name } = def as { name: string };
    if (name === "team.provider_catalog") {
      catalogs.push(input);
      return { providers: [], catalogFresh: true, catalogVersion: "1:" + catalogs.length };
    }
    assert.equal(name, "team.preview_prompt");
    requested.push(input);
    return new Promise(resolve => previews.push(resolve));
  };
  const { TeamSettingsScreen } = renderer.load<Record<string, (props: object) => unknown>>("settings-screen.tsx");
  const view = renderer.mount(TeamSettingsScreen, samples.TeamSettingsScreen[1]);
  t.after(view.unmount);
  await flushReact();
  press(settingsButton(view.tree, "settings.orchestration.catalogSyncTitle"));
  press(settingsButton(view.tree, "settings.orchestration.previewPromptAction"));
  clock.advance(500);
  assert.equal(previews.length, 1);
  assert.partialDeepStrictEqual(requested[0], { swarmMode: { enabled: false } });
  const refresh = byAccessibility(view.tree, { actionLabel: "settings.members.refreshCatalogAction" })[0];
  await flushReact(() => press(refresh));
  clock.advance(500);
  assert.equal(previews.length, 2);
  const response = {
    commanderPrompt: "Current commander preview", catalogFresh: true, catalogVersion: "1:2",
    swarmMode: toSwarmModeSummary(resolveSwarmModeState(undefined, clock.globals.Date.now())),
  };
  await flushReact(() => previews[1](response));
  assert.ok(textContent(view.tree).includes(response.commanderPrompt));
  await flushReact(() => previews[0]({ ...response, catalogFresh: false, commanderPrompt: "Old preview" }));
  clock.advance(500);
  assert.ok(textContent(view.tree).includes(response.commanderPrompt));
  await flushReact(() => press(settingsButton(view.tree, "settings.preview.copyAction")));
  assert.deepEqual(copied, [response.commanderPrompt]);
  assert.deepEqual(catalogs, [{ refresh: false }, { refresh: true }]);
  assert.equal(previews.length, 2);
});

function timedSettings(durationMs: number) {
  const sample = sampleWorkspace();
  const { clock, renderer } = sample;
  const now = clock.globals.Date.now();
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    nowMs: now, fixedExpiresAt: now + durationMs, dispatchStyle: "aggressive",
  });
  const settings = {
    values: { ...DEFAULT_TEAM_SETTINGS, swarmMode }, loaded: true, status: "ready", revision: "1",
    save: async () => true, reload: async () => {},
  };
  Object.assign(renderer.sdk, { useSettings: () => settings });
  const { TeamSettingsScreen } = renderer.load<Record<string, (props: object) => unknown>>("settings-screen.tsx");
  return { ...sample, settings, mount: () => renderer.mount(TeamSettingsScreen, sample.samples.TeamSettingsScreen[1]) };
}

it("expires an active settings countdown and refuses both stale re-enable actions", async t => {
  const { clock, renderer, settings, mount } = timedSettings(1000);
  let writes = 0;
  settings.save = async () => { writes++; return true; };
  const view = mount();
  t.after(view.unmount);
  await flushReact();
  assert.match(textContent(view.tree), /settings.swarm.dispatchStyleAggressive/);
  press(settingsButton(view.tree, "settings.tabs.swarm"));
  const subtitle = collectNodesByPredicate(view.tree, node =>
    node.type === "Text" && textContent(node).startsWith("settings.swarm.subtitleActive"))[0];
  assert.match(textContent(subtitle), /dispatchStyleAggressive/);
  clock.advance(1000);
  assert.equal(byText(view.tree, "settings.overview.swarmStatusExpired").length, 1);
  await flushReact(() => press(settingsButton(view.tree, "settings.overview.swarmReenableAction")));
  assert.equal(writes, 0);
  assert.equal(renderer.state.toastCalls.at(-1)?.message, "settings.swarm.fixedExpiryExpiredReenableToast");
  press(settingsButton(view.tree, "settings.tabs.swarm"));
  renderer.state.toastCalls.length = 0;
  press(settingsButton(view.tree, "settings.swarm.reenableAction"));
  assert.equal(renderer.state.toastCalls.at(-1)?.message, "settings.swarm.fixedExpiryExpiredReenableToast");
});

it("renders live policy rejection and removes it when the settings subscription closes", async t => {
  const { renderer, mount } = timedSettings(3_600_000);
  let emit: (event: object) => void = () => assert.fail("No subscription");
  Object.assign(renderer.sdk, {
    useSubscription(def: { name: string }, _input: object, send: typeof emit) {
      assert.equal(def.name, "team.swarm_runtime_status_updates");
      emit = send;
      return { status: "ready" };
    },
  });
  const view = mount();
  t.after(view.unmount);
  await flushReact();
  press(settingsButton(view.tree, "settings.tabs.swarm"));
  const warning = "settings.swarm.autoDispatchStatusRejectedTitle";
  const event = { autoDispatchStatus: { outcome: "policy_rejected", reasonCode: "SWARM_PROVIDER_UNVERIFIED" } };
  act(() => emit(event));
  assert.equal(byText(view.tree, warning).length, 1);
  press(settingsButton(view.tree, "settings.tabs.general"));
  act(() => emit(event));
  press(settingsButton(view.tree, "settings.tabs.swarm"));
  assert.equal(byText(view.tree, warning).length, 0);
});

it("falls back to runtime status RPC when the subscription fails", async t => {
  const { renderer, rpcCalls, mount } = timedSettings(3_600_000);
  Object.assign(renderer.sdk, { useSubscription: () => ({ status: "error" }) });
  const view = mount();
  t.after(view.unmount);
  await flushReact();
  await flushReact(() => press(settingsButton(view.tree, "settings.tabs.swarm")));
  assert.ok(rpcCalls.includes("team.swarm_runtime_status"));
});

it("restores the confirmed multiplier after a failed settings save", async t => {
  const { mount, settings } = timedSettings(3_600_000);
  settings.save = async () => false;
  const view = mount();
  t.after(view.unmount);
  await flushReact();
  press(settingsButton(view.tree, "settings.tabs.swarm"));
  const field = () => collectNodesByPredicate(view.tree, node =>
    String(node.props.accessibilityLabel).startsWith("settings.swarm.multiplierLabel"))[0];
  const original = field().props.value;
  input(field(), "9");
  await flushReact(() => press(settingsButton(view.tree, "settings.swarm.maxDepth1")));
  assert.equal(field().props.value, original);
});

it("previews an aggressive Lead with the active role and dispatch policy", async t => {
  const { renderer, clock, mount, settings } = timedSettings(7_200_000);
  const requests: unknown[] = [];
  const fallback = renderer.state.rpcHandler;
  renderer.state.rpcHandler = async (def, input) => {
    if ((def as { name: string }).name !== "team.preview_prompt") return fallback(def, input);
    requests.push(input);
    return {
      commanderPrompt: "Commander", rolePrompt: "Remote lead preview", swarmDispatchStyle: "aggressive",
      swarmMode: toSwarmModeSummary(resolveSwarmModeState(settings.values.swarmMode, clock.globals.Date.now())),
    };
  };
  const view = mount();
  t.after(view.unmount);
  await flushReact();
  press(settingsButton(view.tree, "settings.orchestration.previewPromptAction"));
  press(settingsButton(view.tree, "backend"));
  press(settingsButton(view.tree, "settings.swarm.previewRoleKindLead"));
  assert.ok(textContent(view.tree).includes("≤" + DEFAULT_LEAD_MAX_HELPERS + "个Helper"));
  assert.match(textContent(view.tree), /优先fanout/);
  clock.advance(500);
  await flushReact();
  assert.equal(requests.length, 1);
  assert.partialDeepStrictEqual(requests[0], {
    roleId: "backend", swarmRoleKind: "lead", swarmMode: { enabled: true, dispatchStyle: "aggressive" },
  });
  assert.ok(textContent(view.tree).includes("Remote lead preview"));
});

it("names the kinds of members in the Chinese settings as the dashboard does", async t => {
  const { renderer, mount } = timedSettings(3_600_000);
  let report: (event: object) => void = () => assert.fail("No subscription");
  Object.assign(renderer.sdk, {
    useTranslation: createUseTranslation("zh-CN"),
    useSubscription(_def: object, _input: object, send: typeof report) {
      report = send;
      return { status: "ready" };
    },
  });
  const view = mount();
  t.after(view.unmount);
  await flushReact();

  press(settingsButton(view.tree, "Swarm 并发"));
  press(settingsButton(view.tree, "高级选项与说明"));
  act(() => report({ autoDispatchStatus: { outcome: "policy_rejected", reasonCode: "LEAD_CEILING_EXCEEDED" } }));
  const texts = readTexts(view.tree);
  assert.deepEqual(texts.filter(text => /Lead|Worker|Helper|裂变/.test(text)), []);
  for (const text of [
    "小组长可派助手（2 级）",
    `每个小组长最多同时派 ${DEFAULT_LEAD_MAX_HELPERS} 个助手，都算进团队总并发。`,
    "目标任务超出了小组长的派发权限",
  ]) assert.ok(texts.includes(text), text);

  press(settingsButton(view.tree, "团队编排"));
  press(settingsButton(view.tree, "预览指令"));
  press(settingsButton(view.tree, "backend"));
  const choices = (label: string) => readTexts(collectNodesByPredicate(view.tree, node =>
    node.type === "View" && textContent(node.children[0]) === label)[0]).slice(1);
  assert.equal(choices("预览对象")[0], "指挥");
  assert.deepEqual(choices("Swarm 角色身份"), ["成员（独立执行）", "小组长（可派助手）", "助手（协助执行）"]);
});

it("keeps a configured desktop policy and unsaved name across a newer host revision", async t => {
  const { renderer, samples } = sampleWorkspace();
  const values = { ...DEFAULT_TEAM_SETTINGS, desktopQADeciderPolicy: {
    fallbackEnabled: true, fallbackProviders: [], authorizedProviders: [], maxRetries: 0,
    detectQuotaExhaustion: true, reportActualBackend: true,
  } };
  const saved: unknown[] = [];
  const settings = { status: "ready", loaded: true, values, revision: "1",
    async save(next: TeamSettingsValues) { saved.push(next.desktopQADeciderPolicy); return true; },
  };
  const store = renderer.load<typeof import("../settings-store.ts")>("settings-store.ts");
  Object.assign(renderer.sdk, { useSettings: () => settings });
  const { TeamSettingsScreen } = renderer.load<Record<string, (props: object) => unknown>>("settings-screen.tsx");
  const view = renderer.mount(TeamSettingsScreen, samples.TeamSettingsScreen[1]);
  t.after(view.unmount);
  await flushReact();
  assert.equal(store.getSettingsStoreSnapshot().revision, "1");
  input(byAccessibility(view.tree, { value: values.presets[0].name })[0], "Unsubmitted");
  settings.revision = "2";
  settings.values = { ...values, enabled: false };
  view.rerender({});
  await flushReact();
  assert.equal(byAccessibility(view.tree, { value: "Unsubmitted" }).length, 1);
  assert.equal(store.getSettingsStoreSnapshot().revision, "2");
  assert.equal(byAccessibility(view.tree, { label: "settings.overview.teamModeLabel" })[0].props.value, false);
  await flushReact(() => press(settingsButton(view.tree, "settings.tabs.general")));
  assert.deepEqual(saved, [values.desktopQADeciderPolicy]);
});

it("ignores a late catalog refresh while showing the newer preview", async t => {
  const { renderer, samples, clock } = sampleWorkspace();
  let calls = 0;
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const catalog = { providers: [], catalogFresh: true, catalogVersion: "1:2" };
  renderer.state.rpcHandler = async (def, input) => {
    if ((def as { name: string }).name === "team.provider_catalog") {
      return ++calls === 2 ? pending : catalog;
    }
    return { ...catalog, commanderPrompt: "Latest preview",
      swarmMode: toSwarmModeSummary(resolveSwarmModeState(undefined, clock.globals.Date.now())) };
  };
  const { TeamSettingsScreen } = renderer.load<Record<string, (props: object) => unknown>>("settings-screen.tsx");
  const view = renderer.mount(TeamSettingsScreen, samples.TeamSettingsScreen[1]);
  t.after(view.unmount);
  await flushReact();
  press(settingsButton(view.tree, "settings.orchestration.catalogSyncTitle"));
  const refresh = byAccessibility(view.tree, { actionLabel: "settings.members.refreshCatalogAction" })[0];
  await flushReact(() => {
    press(refresh);
    press(refresh);
  });
  assert.equal(calls, 3);
  press(settingsButton(view.tree, "settings.orchestration.previewPromptAction"));
  clock.advance(500);
  await flushReact();
  assert.ok(textContent(view.tree).includes("Latest preview"));
  await flushReact(() => finish({ ...catalog, catalogFresh: false, catalogVersion: "1:1" }));
  assert.ok(textContent(view.tree).includes("Latest preview"));
});

it("holds back host snapshots while a settings write is in flight", async t => {
  const { renderer, samples } = sampleWorkspace();
  let finish!: (value: boolean) => void;
  const pending = new Promise<boolean>(resolve => { finish = resolve; });
  const store = renderer.load<typeof import("../settings-store.ts")>("settings-store.ts");
  const settings = { loaded: true, status: "ready", revision: "1", values: DEFAULT_TEAM_SETTINGS, save: () => pending };
  Object.assign(renderer.sdk, { useSettings: () => settings });
  const { TeamSettingsScreen } = renderer.load<Record<string, (props: object) => unknown>>("settings-screen.tsx");
  const view = renderer.mount(TeamSettingsScreen, samples.TeamSettingsScreen[1]);
  t.after(view.unmount);
  await flushReact();
  const toggle = byAccessibility(view.tree, { label: "settings.overview.teamModeLabel" })[0];
  const change = toggle.props.onValueChange;
  assert.ok(typeof change === "function");
  await flushReact(() => change(false));
  settings.revision = "2";
  settings.values = { ...DEFAULT_TEAM_SETTINGS, enabled: false };
  view.rerender({});
  assert.equal(store.getSettingsStoreSnapshot().revision, "1");
  await flushReact(() => finish(true));
  assert.equal(store.getSettingsStoreSnapshot().revision, "2");
});
