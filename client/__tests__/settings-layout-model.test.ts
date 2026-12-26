import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildCommanderPrompt } from "../../shared/prompt-builder.ts";
import { resolvePresetMembers } from "../../shared/catalog-defaults.ts";
import {
  DEFAULT_TEAM_SETTINGS,
  getMemberMaxConcurrency,
  MAX_MEMBER_CONCURRENCY,
  type TeamPreset,
  type TeamSettingsValues,
} from "../../shared/settings.ts";
import {
  applySwarmModePatch,
  buildSwarmModeTogglePatch,
  isCommanderSwarmPoolChild,
  MAX_SWARM_PROVIDERS,
  resolveEffectiveMemberConcurrency,
  resolveSwarmModeState,
  toSwarmModeSummary,
  type SwarmModeSettings,
} from "../../shared/swarm-mode.ts";
import {
  acceptPreviewRpcResult,
  applySwarmProviderMutation,
  areSwarmProviderListsEqual,
  buildCatalogPreviewContextKey,
  buildPanelCatalogScopeKey,
  buildSwarmPreviewStateKey,
  buildSwarmProviderOptions,
  commitIndependentSwarmUpdate,
  compareCatalogVersions,
  computeSwarmCountdownDelayMs,
  createScopedCatalogLoader,
  deriveLiveSwarmCapacityView,
  derivePanelMemberConcurrencyView,
  deriveRosterTimelineCapacityView,
  deriveSwarmBannerView,
  deriveSwarmOverrideResolutionStatus,
  evaluatePanelCatalogWorkspaceSync,
  formatSwarmProviderScope,
  formatSwarmRemainingTime,
  hasStaleSwarmOverrideModels,
  isCatalogVerifiedForSwarm,
  isLiveFallbackSwarmExpired,
  isPreviewRpcResultFresh,
  isSwarmSnapshotStaleAfterExpiry,
  MEMBER_CONCURRENCY_PRESETS,
  parseCatalogVersion,
  parseMemberConcurrencyInput,
  planSwarmCountdownSchedule,
  planSwarmExpiryRefreshRetry,
  resolveDisplayedPreviewText,
  resolveEffectivePanelCatalogFresh,
  resolvePreviewTextForCopy,
  resolveScopedCatalogCwd,
  resolveSwarmTimerTickNowMs,
  shouldForceReloadPanelCatalogOnOpen,
  shouldHideStaleSwarmAgentSyncAdvice,
  shouldHideStaleSwarmMemberOverride,
  shouldInvalidateClientCatalogFromPreview,
  shouldResetMemberEditorDraft,
  shouldRunSwarmCountdownTimer,
  subscribeSwarmVisibilityRefresh,
  SWARM_COUNTDOWN_TICK_MS,
  SWARM_EXPIRY_RETRY_DELAYS_MS,
  toggleSwarmProviderSelection,
} from "../settings-layout-model.ts";
import type { ProviderCatalogEntry } from "../../shared/contracts.ts";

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

  it("verifies frontend wiring and v0.15.0 OVERVIEW compliance", () => {
    const memberModalSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "member-editor-modal.tsx"),
      "utf8",
    );
    assert.match(memberModalSrc, /keyboardType="number-pad"/);
    assert.match(memberModalSrc, /MEMBER_CONCURRENCY_PRESETS/);
    assert.doesNotMatch(memberModalSrc, /maxConcurrencyOptions/);

    const settingsScreenSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "settings-screen.tsx"),
      "utf8",
    );
    assert.match(settingsScreenSrc, /SwarmModeCard/);
    assert.match(settingsScreenSrc, /shouldRunSwarmCountdownTimer/);
    assert.match(settingsScreenSrc, /planSwarmCountdownSchedule/);
    assert.match(settingsScreenSrc, /resolveSwarmTimerTickNowMs/);
    assert.match(settingsScreenSrc, /subscribeSwarmVisibilityRefresh/);
    assert.match(settingsScreenSrc, /commitIndependentSwarmUpdate/);
    assert.match(settingsScreenSrc, /createSettingsSaveQueueDriver/);
    assert.match(settingsScreenSrc, /reconcileLocalSettingsAfterQueueSettle/);
    assert.match(settingsScreenSrc, /buildSwarmPreviewStateKey/);
    assert.match(settingsScreenSrc, /acceptPreviewRpcResult/);
    assert.match(settingsScreenSrc, /resolveDisplayedPreviewText/);
    assert.match(settingsScreenSrc, /resolvePreviewTextForCopy/);
    assert.match(
      settingsScreenSrc,
      /flushDirtyTextEdits\(\);\s*\}\s*queueDriver\.dispose\(\);/,
      "settings-screen.tsx unmount cleanup must enqueue dirty text edits before calling queueDriver.dispose()",
    );
    assert.match(
      settingsScreenSrc,
      /onSyncHostSnapshot:\s*\(values,\s*revision\)\s*=>\s*\{[\s\S]*?syncSettingsSnapshot\(values,\s*revision\)/,
      "settings-screen.tsx must route syncSettingsSnapshot through queueDriver onSyncHostSnapshot",
    );
    assert.doesNotMatch(
      settingsScreenSrc,
      /useEffect\(\(\)\s*=>\s*\{\s*syncSettingsSnapshot\(/,
      "settings-screen.tsx must not run an ungated useEffect calling syncSettingsSnapshot outside queueDriver",
    );
    assert.match(
      settingsScreenSrc,
      /swarmMode:\s*normalizeSwarmModeSettings\(localValues\.swarmMode\)/,
    );
    assert.match(settingsScreenSrc, /resetRevision=\{swarmResetRevision\}/);
    assert.equal(
      settingsScreenSrc.includes("setInterval"),
      false,
      "settings-screen.tsx must not use setInterval",
    );

    const swarmCardSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-mode-card.tsx"),
      "utf8",
    );
    assert.match(swarmCardSrc, /resetRevision/);
    assert.match(swarmCardSrc, /\[banner\.multiplier,\s*resetRevision\]/);
    assert.match(swarmCardSrc, /\[banner\.targetConcurrency,\s*resetRevision\]/);

    const teamPanelSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "team-panel.tsx"),
      "utf8",
    );
    assert.match(
      teamPanelSrc,
      /shouldRunSwarmCountdownTimer\(\s*swarmBanner,\s*panelVisible,?\s*\)/,
    );
    assert.match(teamPanelSrc, /planSwarmCountdownSchedule/);
    assert.match(teamPanelSrc, /resolveSwarmTimerTickNowMs/);
    assert.match(teamPanelSrc, /subscribeSwarmVisibilityRefresh/);
    assert.match(teamPanelSrc, /derivePanelMemberConcurrencyView/);
    assert.match(teamPanelSrc, /buildSwarmModeTogglePatch/);
    assert.equal(
      teamPanelSrc.includes("setInterval"),
      false,
      "team-panel.tsx must not use setInterval",
    );

    assert.match(memberModalSrc, /parseMemberConcurrencyInput/);
    assert.match(memberModalSrc, /shouldResetMemberEditorDraft/);
    assert.equal(
      memberModalSrc.includes("maxLength={3}"),
      false,
      "member-editor-modal.tsx must not truncate concurrency input with maxLength={3}",
    );
    assert.equal(
      memberModalSrc.includes('replace(/[^0-9]/g, "")'),
      false,
      "member-editor-modal.tsx must not strip decimal dots into valid digits",
    );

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

    // Step 5: Verify settings-screen wiring clears previewResult on modal close & catalog change
    const settingsScreenSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "settings-screen.tsx"),
      "utf8",
    );
    assert.match(settingsScreenSrc, /buildCatalogPreviewContextKey/);
    assert.match(settingsScreenSrc, /setCatalogRevision\(\(rev\) => rev \+ 1\)/);
    assert.match(
      settingsScreenSrc,
      /useEffect\(\(\) => \{\s*setPreviewResult\(null\);\s*\}, \[catalogPreviewContextKey\]\)/,
    );
    assert.match(
      settingsScreenSrc,
      /if \(!previewModalOpen \|\| !activePreset \|\| !catalogFresh\) \{\s*previewReqRef\.current \+= 1;\s*setPreviewResult\(null\);/,
    );
    assert.match(
      settingsScreenSrc,
      /currentCatalogContextKey:\s*catalogPreviewContextKey/,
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

    // Verify settings-screen wiring for catalogReqRef, isCatalogVerifiedForSwarm, and live refs
    const settingsScreenSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "settings-screen.tsx"),
      "utf8",
    );
    assert.match(settingsScreenSrc, /isCatalogVerifiedForSwarm/);
    assert.match(settingsScreenSrc, /catalogReqRef/);
    assert.match(
      settingsScreenSrc,
      /const liveCatalogFresh = catalogFreshRef\.current;/,
    );
    assert.match(
      settingsScreenSrc,
      /const liveCatalogVersion = catalogVersionRef\.current;/,
    );
    assert.match(settingsScreenSrc, /currentCatalogFresh:\s*liveCatalogFresh/);
    assert.match(
      settingsScreenSrc,
      /expectedCatalogVersion:\s*liveCatalogVersion/,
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

    // Verify settings-screen.tsx wires shouldInvalidateClientCatalogFromPreview and bounded loadCatalog(false)
    const settingsScreenSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "settings-screen.tsx"),
      "utf8",
    );
    assert.match(settingsScreenSrc, /shouldInvalidateClientCatalogFromPreview/);
    assert.match(
      settingsScreenSrc,
      /shouldInvalidateClientCatalogFromPreview\(\{[\s\S]*?void loadCatalog\(false\);[\s\S]*?return;/,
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

  it("[Wave 11] roster-timeline.tsx and team-panel.tsx render shared total pool badges and full-pool warning tones", () => {
    const rosterSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "roster-timeline.tsx"),
      "utf8",
    );
    const panelSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "team-panel.tsx"),
      "utf8",
    );
    const settingsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "settings-screen.tsx"),
      "utf8",
    );

    assert.match(rosterSrc, /rosterTimeline\.swarmTotalCapacityBadge/);
    assert.match(rosterSrc, /rosterTimeline\.swarmTotalCapacityUnknownBadge/);
    assert.match(rosterSrc, /rosterTimeline\.slotSummaryUnknownBadge/);
    assert.match(rosterSrc, /deriveRosterTimelineCapacityView/);
    assert.match(rosterSrc, /member\.availableSlots === 0/);
    assert.doesNotMatch(rosterSrc, /\bsetInterval\b/);

    assert.match(panelSrc, /deriveLiveSwarmCapacityView/);
    assert.match(panelSrc, /isCommanderSwarmPoolChild/);
    assert.match(panelSrc, /panel\.swarm\.totalCapacityBadge/);
    assert.match(panelSrc, /panel\.swarm\.totalCapacityUnknownBadge/);
    assert.match(panelSrc, /slotPillFull/);
    assert.doesNotMatch(panelSrc, /\bsetInterval\b/);

    assert.doesNotMatch(settingsSrc, /Math\.min\(rawEffectiveMaxConcurrency/);
    assert.doesNotMatch(settingsSrc, /\bsetInterval\b/);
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

    // Static check on bounded refresh & timer wiring in roster-timeline.tsx
    const rosterSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "roster-timeline.tsx"),
      "utf8",
    );
    assert.match(rosterSrc, /expiryRefreshKeyRef/);
    assert.match(rosterSrc, /subscribeSwarmVisibilityRefresh/);
    assert.match(rosterSrc, /member\.baseMaxConcurrency/);
    assert.doesNotMatch(rosterSrc, /\bsetInterval\b/);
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

    const rosterSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "roster-timeline.tsx"),
      "utf8",
    );
    assert.match(
      rosterSrc,
      /capacityView\.isCapacityUnknown[\s\S]*?rosterTimeline\.slotSummaryUnknownBadge/,
    );
    assert.match(
      rosterSrc,
      /!capacityView\.isCapacityUnknown &&[\s\S]*?!capacityView\.isLiveSwarmExpired && member\.availableSlots === 0/,
    );
  });

  it("[Round 8 P2-2] deduplicates live-fallback expiry refresh by card identity + swarmExpiresAt without recordedAt", () => {
    const rosterSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "roster-timeline.tsx"),
      "utf8",
    );
    assert.match(
      rosterSrc,
      /const refreshKey = `\$\{agentId\}:\$\{data\.callId\}:\$\{activeSnapshot\.swarmExpiresAt\}`;/,
    );
    assert.doesNotMatch(
      rosterSrc,
      /const refreshKey = `[^`]*recordedAt[^`]*`;/,
    );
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

    const panelSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "team-panel.tsx"),
      "utf8",
    );
    assert.match(
      panelSrc,
      /panelCatalogError !== null \|\|\s*panelCatalog\?\.catalogFresh === false \|\|\s*effectivePanelCatalogFresh === false/,
    );
    assert.match(
      panelSrc,
      /workspaceCatalogFresh:\s*workspaceCatalogFreshRef\.current/,
    );
    assert.match(
      panelSrc,
      /effectivePanelCatalogFresh:\s*effectivePanelCatalogFreshRef\.current/,
    );
  });

  it("[Round 9 P2-4] guards total pool pill in roster-timeline.tsx with !capacityView.isCapacityUnknown alongside capacityKnown", () => {
    const rosterSrc = fs.readFileSync(
      path.join(REPO_ROOT, "client", "roster-timeline.tsx"),
      "utf8",
    );
    assert.match(
      rosterSrc,
      /!capacityView\.isCapacityUnknown &&\s*capacityView\.effectiveSwarmCapacity\.capacityKnown/,
    );
  });
});
