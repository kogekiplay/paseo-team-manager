import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildCommanderPrompt } from "../../shared/prompt-builder.ts";
import {
  DEFAULT_TEAM_SETTINGS,
  getMemberMaxConcurrency,
  MAX_MEMBER_CONCURRENCY,
  type TeamSettingsValues,
} from "../../shared/settings.ts";
import {
  applySwarmModePatch,
  buildSwarmModeTogglePatch,
  resolveEffectiveMemberConcurrency,
  resolveSwarmModeState,
  toSwarmModeSummary,
  type SwarmModeSettings,
} from "../../shared/swarm-mode.ts";
import {
  acceptPreviewRpcResult,
  buildSwarmPreviewStateKey,
  commitIndependentSwarmUpdate,
  computeSwarmCountdownDelayMs,
  derivePanelMemberConcurrencyView,
  deriveSwarmBannerView,
  formatSwarmRemainingTime,
  MEMBER_CONCURRENCY_PRESETS,
  parseMemberConcurrencyInput,
  planSwarmCountdownSchedule,
  resolveDisplayedPreviewText,
  resolvePreviewTextForCopy,
  resolveSwarmTimerTickNowMs,
  shouldResetMemberEditorDraft,
  shouldRunSwarmCountdownTimer,
  subscribeSwarmVisibilityRefresh,
  SWARM_COUNTDOWN_TICK_MS,
} from "../settings-layout-model.ts";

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
    assert.ok(active120Key.endsWith(":120"));
    assert.ok(active60Key.endsWith(":60"));
    assert.ok(manualKey.endsWith(":manual"));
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
