import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type {
  DesktopQaRecheckState,
  RefreshDesktopQaOutput,
} from "../../shared/contracts.ts";
import {
  applyDesktopQaPatch,
  resolveDesktopQaDeciderPolicy,
  type DesktopQaDeciderProvider,
} from "../../shared/desktop-qa-settings.ts";
import type {
  DesktopQaResultStatus,
  DesktopQaStatusOutput,
  ExecutionPath,
  TargetReadinessPhase,
} from "../../shared/freefall-contracts.ts";
import type { FrameHealthState } from "../../shared/freefall-frame-health.ts";
import type { ModelHealthState } from "../../shared/freefall-model-health.ts";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import { classifyDesktopQaTabIndicator } from "../settings-layout-model.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..", "..");

type LoadedStatusViewSummary =
  | {
      available: true;
      installed: boolean;
      connection: {
        freefallRunning: boolean;
        brainOnline: boolean;
        clientConnected: boolean;
        mcpAvailable: boolean;
        routeVerified: boolean;
        activeRouteBroken: boolean;
        idleRoutePending: boolean;
        mode: string;
        blockedReason: string | null;
      };
      versions: {
        appVersion: string | null;
        build: string | null;
        cliVersion: string | null;
        coreVersion: string | null;
        diagnosticCheckedAt: number | null;
        clientUpgraded: boolean;
        clientRestarted: boolean;
        versionMismatch: boolean;
        needsPermissionRecheck: boolean;
      };
      permissions: {
        screenRecording: string;
        accessibility: string;
        readerAxTrusted: boolean | null;
        microphone: string;
        talkShortcut: string;
        diagnosticFreshness: string;
      };
      models: {
        actualDecisionBackend: string | null;
        plannerHealth: { state: ModelHealthState; localReason?: string } | null;
        deciderHealth: { state: ModelHealthState; localReason?: string } | null;
        hasModelHealthData: boolean;
        quotaOrAuthBlocked: boolean;
        hasModelDegradedWarning: boolean;
      };
      ax: {
        adapterAvailable: boolean;
        failureReason: string | null;
        v2FailureReason: string | null;
        executionCapabilities: {
          semanticDiscoveryAvailable: boolean;
          officialTableExecutionAvailable: boolean;
          pixelExecutionAvailable: boolean;
          fastExecutionAvailable: boolean;
          executionPath: ExecutionPath;
        };
      };
      frameHealth: {
        state: FrameHealthState;
        certainty: string;
        source: string;
        affectsAssertion: boolean;
        canDisablePrivacyMask: false;
      } | null;
      targetPhase: TargetReadinessPhase | null;
      metrics: {
        lastResultStatus: DesktopQaResultStatus | null;
        counts: {
          settleTimeouts: number | null;
          decisionTimeouts: number | null;
          riskTimeouts: number | null;
          outerPlanCount: number | null;
          noProgressStreak: number | null;
          confirmationCount: number | null;
          quotaEvents: number | null;
          rateLimitEvents: number | null;
        };
      };
    }
  | { available: false };

function loadDesktopQaModule() {
  const sourcePath = resolve(repoRoot, "client", "desktop-qa-settings.tsx");
  const source = readFileSync(sourcePath, "utf8");
  const transpiled = ts.transpileModule(source, {
    fileName: sourcePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
  });

  const sharedDesktopQa = {
    applyDesktopQaPatch,
    resolveDesktopQaDeciderPolicy,
  };
  const nativeRequire = createRequire(import.meta.url);
  const stubRequire = (specifier: string): unknown => {
    if (specifier === "../shared/desktop-qa-settings.ts") {
      return sharedDesktopQa;
    }
    if (specifier === "react") {
      return {
        default: {},
        useEffect: () => {},
        useMemo: <T,>(fn: () => T) => fn(),
        useState: <T,>(initial: T) => [initial, () => {}],
      };
    }
    if (specifier === "react-native") {
      return {
        Pressable: "Pressable",
        StyleSheet: { create: <T,>(styles: T) => styles },
        Text: "Text",
        View: "View",
      };
    }
    if (
      specifier === "@getpaseo/plugin/client" ||
      specifier === "@getpaseo/plugin/client/ui"
    ) {
      return {};
    }
    if (specifier === "./messages.ts") {
      return { messages: {} };
    }
    return nativeRequire(specifier);
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function(
    "exports",
    "require",
    "module",
    "__filename",
    "__dirname",
    transpiled.outputText,
  );
  fn(mod.exports, stubRequire, mod, sourcePath, dirname(sourcePath));
  return mod.exports as {
    DESKTOP_QA_DECIDER_PROVIDERS: readonly DesktopQaDeciderProvider[];
    summarizeDesktopQaStatusView: (
      status: DesktopQaStatusOutput | null | undefined,
    ) => LoadedStatusViewSummary;
    classifyDesktopQaHealthAlert: (
      statusView: LoadedStatusViewSummary,
      statusError: string | null | undefined,
      configuredDecider?: string,
    ) => {
      severity: "danger" | "warning";
      kind: string;
      reason?: string;
      error?: string;
    } | null;
    classifyDesktopQaConnectionSummary: (
      statusView: Extract<LoadedStatusViewSummary, { available: true }>,
    ) => "not-installed" | "ready-pending-route" | "connected" | "disconnected";
    toggleDeciderPolicyProvider: (
      current: readonly DesktopQaDeciderProvider[],
      provider: DesktopQaDeciderProvider,
    ) => DesktopQaDeciderProvider[];
    classifyDesktopQaRefreshFeedback: (
      output: RefreshDesktopQaOutput | null | undefined,
    ) => {
      variant: "success" | "info" | "error";
      messageKey: string;
      recheckState: DesktopQaRecheckState;
      errorCode: string | null;
    };
  };
}

function flattenLocaleKeys(
  obj: Record<string, unknown>,
  prefix = "",
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out.set(full, value);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [k, v] of flattenLocaleKeys(
        value as Record<string, unknown>,
        full,
      )) {
        out.set(k, v);
      }
    }
  }
  return out;
}

function makeBaseStatus(): Extract<DesktopQaStatusOutput, { enabled: true }> {
  return {
    enabled: true,
    health: {
      checkedAt: 1735000000000,
      ageMs: 120,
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
      geminiConfigured: true,
      geminiAuthorized: true,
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
    metrics: {
      sampleCount: 4,
      successRate: 1,
      firstAttemptPassRate: 0.75,
      p50Ms: 2450,
      p95Ms: 3100,
      lastDurationMs: 2450,
      lastFailureReason: null,
    },
    lock: {
      state: "idle",
      queueLength: 0,
      ownedByCurrentTeam: false,
      occupiedByOtherWorkspace: false,
      waitMs: null,
    },
  };
}

describe("v0.14.0 Freefall v0.3.1 frontend view-models, policy helpers, and wiring", () => {
  const desktopQaMod = loadDesktopQaModule();
  const enKeys = flattenLocaleKeys(
    JSON.parse(
      readFileSync(resolve(repoRoot, "client", "locales", "en.json"), "utf8"),
    ) as Record<string, unknown>,
  );
  const zhKeys = flattenLocaleKeys(
    JSON.parse(
      readFileSync(resolve(repoRoot, "client", "locales", "zh-CN.json"), "utf8"),
    ) as Record<string, unknown>,
  );

  it("toggles fallback/authorized providers in canonical order and preserves distinct configured vs authorized lists", () => {
    const addedGemini = desktopQaMod.toggleDeciderPolicyProvider(
      [],
      "gemini:gemini-decision-2",
    );
    assert.deepEqual(addedGemini, ["gemini:gemini-decision-2"]);

    // Adding Luna normalizes canonical order: Luna then Gemini
    const both = desktopQaMod.toggleDeciderPolicyProvider(
      addedGemini,
      "openai:gpt-6-luna",
    );
    assert.deepEqual(both, ["openai:gpt-6-luna", "gemini:gemini-decision-2"]);

    // Removing Luna leaves Gemini
    const removedLuna = desktopQaMod.toggleDeciderPolicyProvider(
      both,
      "openai:gpt-6-luna",
    );
    assert.deepEqual(removedLuna, ["gemini:gemini-decision-2"]);

    // Patched settings keep fallbackProviders and authorizedProviders independent
    const patched = applyDesktopQaPatch(DEFAULT_TEAM_SETTINGS, {
      desktopQADeciderPolicy: {
        fallbackEnabled: true,
        fallbackProviders: both,
        authorizedProviders: ["openai:gpt-6-luna"],
        maxRetries: 0,
      },
    });
    const resolved = resolveDesktopQaDeciderPolicy(patched);
    assert.equal(resolved.fallbackEnabled, true);
    assert.deepEqual(resolved.fallbackProviders, both);
    assert.deepEqual(resolved.authorizedProviders, ["openai:gpt-6-luna"]);
    assert.equal(resolved.maxRetries, 0);
  });

  it("derives v2 diagnostics faithfully across versions, separated permissions, 8-state model health, AX layering, frame health, target phase, and 10-state result counts", () => {
    const status: DesktopQaStatusOutput = {
      ...makeBaseStatus(),
      v2: {
        cliVersion: "0.3.1-cli",
        coreVersion: "0.3.1-core",
        diagnosticCheckedAt: 1735000012345,
        readerAxTrusted: false,
        clientUpgraded: true,
        clientRestarted: false,
        versionMismatch: true,
        actualDecisionBackend: "local",
        modelHealth: {
          planner: { state: "available" },
          decider: { state: "quota_exhausted" },
        },
        frameHealth: {
          state: "privacy_masked",
          certainty: "verified",
          source: "mask",
          affectsAssertion: true,
          canDisablePrivacyMask: false,
        },
        executionCapabilities: {
          semanticDiscoveryAvailable: true,
          officialTableExecutionAvailable: false,
          pixelExecutionAvailable: true,
          fastExecutionAvailable: true,
          executionPath: "verified-pixel",
        },
        axFailureReason: "mapping-unverified",
        targetPhase: "waiting-window",
        resultStatus: "blocked_by_quota",
        counts: {
          settleTimeouts: 2,
          decisionTimeouts: 1,
          riskTimeouts: 0,
          outerPlanCount: 3,
          noProgressStreak: 2,
          confirmationCount: 1,
          quotaEvents: 4,
          rateLimitEvents: null,
        },
      },
    };

    const summary = desktopQaMod.summarizeDesktopQaStatusView(status);
    assert.equal(summary.available, true);
    if (!summary.available) return;

    // Quota exhaustion & upgrade review flags derived accurately
    assert.equal(summary.models.quotaOrAuthBlocked, true);
    assert.equal(summary.versions.needsPermissionRecheck, true);

    // Version & upgrade review
    assert.equal(summary.versions.appVersion, "0.3.1");
    assert.equal(summary.versions.cliVersion, "0.3.1-cli");
    assert.equal(summary.versions.coreVersion, "0.3.1-core");
    assert.equal(summary.versions.diagnosticCheckedAt, 1735000012345);
    assert.equal(summary.versions.clientUpgraded, true);
    assert.equal(summary.versions.versionMismatch, true);
    assert.equal(summary.versions.needsPermissionRecheck, true);

    // Separated client app permissions vs host readerAxTrusted
    assert.equal(summary.permissions.screenRecording, "granted");
    assert.equal(summary.permissions.accessibility, "granted");
    assert.equal(summary.permissions.readerAxTrusted, false);

    // Model health & actual backend
    assert.equal(summary.models.actualDecisionBackend, "local");
    assert.equal(summary.models.plannerHealth?.state, "available");
    assert.equal(summary.models.deciderHealth?.state, "quota_exhausted");
    assert.equal(summary.models.quotaOrAuthBlocked, true);

    // Honest AX capability layering (semantic discovery true != official table execution true)
    assert.equal(
      summary.ax.executionCapabilities.semanticDiscoveryAvailable,
      true,
    );
    assert.equal(
      summary.ax.executionCapabilities.officialTableExecutionAvailable,
      false,
    );
    assert.equal(summary.ax.executionCapabilities.pixelExecutionAvailable, true);
    assert.equal(summary.ax.executionCapabilities.executionPath, "verified-pixel");
    assert.equal(summary.ax.v2FailureReason, "mapping-unverified");

    // Frame health & target phase
    assert.equal(summary.frameHealth?.state, "privacy_masked");
    assert.equal(summary.frameHealth?.affectsAssertion, true);
    assert.equal(summary.frameHealth?.canDisablePrivacyMask, false);
    assert.equal(summary.targetPhase, "waiting-window");

    // 10-state result status & split counts with null unavailable fallback
    assert.equal(summary.metrics.lastResultStatus, "blocked_by_quota");
    assert.equal(summary.metrics.counts.settleTimeouts, 2);
    assert.equal(summary.metrics.counts.decisionTimeouts, 1);
    assert.equal(summary.metrics.counts.riskTimeouts, 0);
    assert.equal(summary.metrics.counts.outerPlanCount, 3);
    assert.equal(summary.metrics.counts.noProgressStreak, 2);
    assert.equal(summary.metrics.counts.confirmationCount, 1);
    assert.equal(summary.metrics.counts.quotaEvents, 4);
    assert.equal(summary.metrics.counts.rateLimitEvents, null);
  });

  it("derives truthful AX executionCapabilities fallback when v2.executionCapabilities is absent", () => {
    const blockedStatus = makeBaseStatus();
    blockedStatus.health.screenRecording = "denied";
    const blockedSummary = desktopQaMod.summarizeDesktopQaStatusView(
      blockedStatus,
    );
    assert.equal(blockedSummary.available, true);
    if (blockedSummary.available) {
      assert.equal(
        blockedSummary.ax.executionCapabilities.executionPath,
        "blocked",
      );
    }

    const exploreStatus = makeBaseStatus();
    exploreStatus.health.axCapabilities = {
      axTrusted: false,
      semanticTreeAvailable: false,
      targetValidated: false,
      coordinateMappingAvailable: false,
      freefallElementTableAvailable: false,
      fastExecutionAvailable: false,
      failureReason: "ax-untrusted",
    };
    exploreStatus.health.axAdapterAvailable = false;
    const exploreSummary = desktopQaMod.summarizeDesktopQaStatusView(
      exploreStatus,
    );
    assert.equal(exploreSummary.available, true);
    if (exploreSummary.available) {
      assert.equal(
        exploreSummary.ax.executionCapabilities.semanticDiscoveryAvailable,
        false,
      );
      assert.equal(
        exploreSummary.ax.executionCapabilities.officialTableExecutionAvailable,
        false,
      );
      assert.equal(
        exploreSummary.ax.executionCapabilities.executionPath,
        "explore",
      );
    }
  });

  it("covers all 8 ModelHealthState, 8 FrameHealthState, 8 TargetReadinessPhase, and 10 DesktopQaResultStatus values cleanly", () => {
    const modelStates: ModelHealthState[] = [
      "available",
      "rate_limited",
      "quota_exhausted",
      "authentication_failed",
      "timeout",
      "provider_unavailable",
      "local_fallback",
      "unknown",
    ];
    for (const state of modelStates) {
      const status = makeBaseStatus();
      status.v2 = {
        modelHealth: {
          decider:
            state === "local_fallback"
              ? { state, localReason: "remote-failed" }
              : { state },
        },
      };
      const summary = desktopQaMod.summarizeDesktopQaStatusView(status);
      assert.equal(summary.available, true);
      if (summary.available) {
        assert.equal(summary.models.deciderHealth?.state, state);
      }
      assert.ok(
        enKeys.has(`settings.desktopQA.statusPanel.modelHealthStates.${state}`),
      );
      assert.ok(
        zhKeys.has(`settings.desktopQA.statusPanel.modelHealthStates.${state}`),
      );
    }

    const frameStates: FrameHealthState[] = [
      "privacy_masked",
      "screen_permission_missing",
      "empty_capture",
      "target_unbound",
      "dark_ui",
      "static_frame",
      "stream_interrupted",
      "unknown",
    ];
    for (const state of frameStates) {
      const status = makeBaseStatus();
      status.v2 = {
        frameHealth: {
          state,
          certainty: "verified",
          source: "capture",
          affectsAssertion: state !== "dark_ui",
          canDisablePrivacyMask: false,
        },
      };
      const summary = desktopQaMod.summarizeDesktopQaStatusView(status);
      assert.equal(summary.available, true);
      if (summary.available) {
        assert.equal(summary.frameHealth?.state, state);
      }
      const indicator = classifyDesktopQaTabIndicator(true, status, null);
      if (state === "screen_permission_missing") {
        assert.equal(indicator, "error");
      } else if (
        state === "privacy_masked" ||
        state === "empty_capture" ||
        state === "stream_interrupted"
      ) {
        assert.equal(indicator, "warning");
      }
    }

    const phases: TargetReadinessPhase[] = [
      "unverified",
      "checking",
      "launching",
      "waiting-window",
      "waiting-page",
      "ready",
      "lost",
      "blocked",
    ];
    for (const phase of phases) {
      const status = makeBaseStatus();
      status.v2 = { targetPhase: phase };
      const summary = desktopQaMod.summarizeDesktopQaStatusView(status);
      assert.equal(summary.available, true);
      if (summary.available) {
        assert.equal(summary.targetPhase, phase);
      }
      const indicator = classifyDesktopQaTabIndicator(true, status, null);
      if (phase === "blocked") assert.equal(indicator, "error");
      if (phase === "lost") assert.equal(indicator, "warning");
    }

    const resultStatuses: DesktopQaResultStatus[] = [
      "passed",
      "failed",
      "needs_user_input",
      "blocked_by_permission",
      "blocked_by_quota",
      "blocked_by_confirmation",
      "execution_completed_unverified",
      "stopped_no_progress",
      "target_unavailable",
      "cancelled",
    ];
    for (const resultStatus of resultStatuses) {
      const status = makeBaseStatus();
      status.v2 = { resultStatus };
      const summary = desktopQaMod.summarizeDesktopQaStatusView(status);
      assert.equal(summary.available, true);
      if (summary.available) {
        assert.equal(summary.metrics.lastResultStatus, resultStatus);
      }
      assert.ok(
        enKeys.has(
          `settings.desktopQA.statusPanel.resultStatuses.${resultStatus}`,
        ),
      );
      assert.ok(
        zhKeys.has(
          `settings.desktopQA.statusPanel.resultStatuses.${resultStatus}`,
        ),
      );
    }
  });

  it("maps every refreshDesktopQaRpc restricted enum output to valid bilingual keys without raw error passthrough", () => {
    const cases: Array<{
      input: RefreshDesktopQaOutput | null;
      expectedVariant: "success" | "info" | "error";
      expectedKey: string;
    }> = [
      {
        input: null,
        expectedVariant: "error",
        expectedKey: "settings.desktopQA.refresh.error.refresh_failed",
      },
      {
        input: {
          ok: true,
          enabled: false,
          scope: "diagnostics",
          refreshedAt: 1,
          recheckState: "not_requested",
          message: "disabled",
          error: null,
        },
        expectedVariant: "info",
        expectedKey: "settings.desktopQA.refresh.message.disabled",
      },
      {
        input: {
          ok: true,
          enabled: true,
          scope: "diagnostics",
          refreshedAt: 1,
          recheckState: "not_requested",
          message: "diagnostics_refreshed",
          error: null,
        },
        expectedVariant: "success",
        expectedKey: "settings.desktopQA.refresh.message.diagnostics_refreshed",
      },
      {
        input: {
          ok: true,
          enabled: true,
          scope: "model_recheck",
          refreshedAt: 1,
          recheckState: "verified_available",
          message: "verified_available",
          error: null,
        },
        expectedVariant: "success",
        expectedKey: "settings.desktopQA.refresh.message.verified_available",
      },
      {
        input: {
          ok: true,
          enabled: true,
          scope: "model_recheck",
          refreshedAt: 1,
          recheckState: "pending_authorized_check",
          message: "pending_authorized_check",
          error: null,
        },
        expectedVariant: "info",
        expectedKey:
          "settings.desktopQA.refresh.message.pending_authorized_check",
      },
      {
        input: {
          ok: false,
          enabled: true,
          scope: "model_recheck",
          refreshedAt: 1,
          recheckState: "still_blocked",
          message: "still_blocked",
          error: "quota_exhausted",
        },
        expectedVariant: "error",
        expectedKey: "settings.desktopQA.refresh.error.quota_exhausted",
      },
      {
        input: {
          ok: false,
          enabled: true,
          scope: "model_recheck",
          refreshedAt: 1,
          recheckState: "unavailable",
          message: "unavailable",
          error: "not_authorized",
        },
        expectedVariant: "error",
        expectedKey: "settings.desktopQA.refresh.error.not_authorized",
      },
    ];

    for (const tc of cases) {
      const fb = desktopQaMod.classifyDesktopQaRefreshFeedback(tc.input);
      assert.equal(fb.variant, tc.expectedVariant);
      assert.equal(fb.messageKey, tc.expectedKey);
      assert.ok(enKeys.has(fb.messageKey), `Missing en key ${fb.messageKey}`);
      assert.ok(zhKeys.has(fb.messageKey), `Missing zh key ${fb.messageKey}`);
    }
  });

  it("verifies settings-screen wiring for detailVersion: 2, manual-only model_recheck, and conditional desktopQADeciderPolicy cloning", () => {
    const settingsScreenSrc = readFileSync(
      resolve(repoRoot, "client", "settings-screen.tsx"),
      "utf8",
    );
    assert.match(settingsScreenSrc, /detailVersion:\s*2/);
    assert.match(settingsScreenSrc, /useRpc\(refreshDesktopQaRpc\)/);
    assert.match(settingsScreenSrc, /scope:\s*"diagnostics"/);
    assert.match(
      settingsScreenSrc,
      /scope:\s*"model_recheck"[\s\S]*?service:\s*"all"/,
    );
    assert.match(
      settingsScreenSrc,
      /desktopQADeciderPolicy\s*!==\s*undefined/,
    );
    assert.match(settingsScreenSrc, /desktopQaRefreshInFlightRef/);
    // Ensure passive useEffect only calls loadDesktopQaStatus, never model_recheck
    const idx = settingsScreenSrc.indexOf("const shouldLoadDesktopQaStatus");
    assert.ok(idx >= 0, "Expected shouldLoadDesktopQaStatus declaration");
    const sliceAfter = settingsScreenSrc.slice(idx);
    const passiveEffectMatch = sliceAfter.match(
      /useEffect\(\(\)\s*=>\s*\{[\s\S]*?\},\s*\[[\s\S]*?\]\);/,
    );
    assert.ok(
      passiveEffectMatch,
      "Expected passive desktop QA status useEffect",
    );
    assert.match(passiveEffectMatch[0], /loadDesktopQaStatus/);
    assert.doesNotMatch(passiveEffectMatch[0], /model_recheck/);
    assert.doesNotMatch(passiveEffectMatch[0], /refreshDesktopQa/);
  });

  it("enforces OVERVIEW compliance: v0.14.0 Freefall v0.3.1 coverage, zero em-dashes in OVERVIEW.md, zero install commands in both", () => {
    const enOverview = readFileSync(resolve(repoRoot, "OVERVIEW.md"), "utf8");
    const zhOverview = readFileSync(
      resolve(repoRoot, "OVERVIEW.zh-CN.md"),
      "utf8",
    );
    assert.equal(
      enOverview.includes("—"),
      false,
      "OVERVIEW.md must not contain em-dash",
    );
    assert.match(enOverview, /v0\.14\.0/);
    assert.match(enOverview, /v0\.3\.1/);
    assert.match(zhOverview, /v0\.14\.0/);
    assert.match(zhOverview, /v0\.3\.1/);
    const installRe =
      /\b(npm\s+install|npm\s+i\b|pnpm\s+add|yarn\s+add|paseo\s+plugin\s+install|npx\s)/i;
    assert.equal(installRe.test(enOverview), false);
    assert.equal(installRe.test(zhOverview), false);
  });

  it("[P0-1] treats realistic healthy idle snapshot (routeVerified=false, targetVerified=false, blockedReason=null, executionPath=explore) as ready without red dot or disconnect banner", () => {
    const realisticIdleStatus: DesktopQaStatusOutput = {
      ...makeBaseStatus(),
      health: {
        ...makeBaseStatus().health,
        installed: true,
        freefallRunning: true,
        brainOnline: true,
        clientConnected: true,
        mcpAvailable: false,
        routeVerified: false,
        targetVerified: false,
        frameAvailable: false,
        privateBinding: "unverified",
        blockedReason: null,
        axAdapterAvailable: false,
        axCapabilities: {
          axTrusted: true,
          semanticTreeAvailable: true,
          targetValidated: false,
          coordinateMappingAvailable: false,
          freefallElementTableAvailable: false,
          fastExecutionAvailable: false,
          failureReason: "target-unverified",
        },
      },
      v2: {
        cliVersion: "0.3.1",
        coreVersion: "0.3.1",
        diagnosticCheckedAt: 1735000010000,
        readerAxTrusted: true,
        clientUpgraded: false,
        clientRestarted: false,
        versionMismatch: false,
        executionCapabilities: {
          semanticDiscoveryAvailable: true,
          officialTableExecutionAvailable: false,
          pixelExecutionAvailable: false,
          fastExecutionAvailable: false,
          executionPath: "explore",
        },
        targetPhase: "unverified",
      },
      lock: {
        state: "idle",
        queueLength: 0,
        ownedByCurrentTeam: false,
        occupiedByOtherWorkspace: false,
        waitMs: null,
      },
    };

    const indicator = classifyDesktopQaTabIndicator(
      true,
      realisticIdleStatus,
      null,
      "inherit",
    );
    assert.notEqual(indicator, "error");
    assert.equal(indicator, "ok");

    const summary =
      desktopQaMod.summarizeDesktopQaStatusView(realisticIdleStatus);
    assert.equal(summary.available, true);
    if (!summary.available) return;
    assert.equal(summary.connection.idleRoutePending, true);
    assert.equal(summary.connection.activeRouteBroken, false);
    assert.equal(
      desktopQaMod.classifyDesktopQaHealthAlert(summary, null, "inherit"),
      null,
    );
    assert.equal(
      desktopQaMod.classifyDesktopQaConnectionSummary(summary),
      "ready-pending-route",
    );

    // Fallback without v2.executionCapabilities must also avoid falsely reporting blocked in healthy idle
    const idleWithoutV2: DesktopQaStatusOutput = {
      ...realisticIdleStatus,
      v2: undefined,
    };
    const fallbackSummary =
      desktopQaMod.summarizeDesktopQaStatusView(idleWithoutV2);
    assert.equal(fallbackSummary.available, true);
    if (fallbackSummary.available) {
      assert.equal(
        fallbackSummary.ax.executionCapabilities.executionPath,
        "explore",
      );
      assert.equal(
        desktopQaMod.classifyDesktopQaHealthAlert(
          fallbackSummary,
          null,
          "inherit",
        ),
        null,
      );
    }

    // Active lock with missing MCP or unverified route MUST report error + danger disconnected alert
    const activeBrokenRoute: DesktopQaStatusOutput = {
      ...realisticIdleStatus,
      lock: {
        state: "held",
        queueLength: 0,
        ownedByCurrentTeam: true,
        occupiedByOtherWorkspace: false,
        waitMs: 0,
      },
    };
    assert.equal(
      classifyDesktopQaTabIndicator(true, activeBrokenRoute, null, "inherit"),
      "error",
    );
    const activeBrokenSummary =
      desktopQaMod.summarizeDesktopQaStatusView(activeBrokenRoute);
    assert.equal(activeBrokenSummary.available, true);
    if (activeBrokenSummary.available) {
      assert.equal(activeBrokenSummary.connection.activeRouteBroken, true);
      assert.equal(activeBrokenSummary.connection.idleRoutePending, false);
      assert.deepEqual(
        desktopQaMod.classifyDesktopQaHealthAlert(
          activeBrokenSummary,
          null,
          "inherit",
        ),
        { severity: "danger", kind: "disconnected" },
      );
      assert.equal(
        desktopQaMod.classifyDesktopQaConnectionSummary(activeBrokenSummary),
        "disconnected",
      );
    }

    // Idle with explicit executionPath=blocked or blockedReason!=null or clientConnected=false MUST stay error
    const idleBlockedPath: DesktopQaStatusOutput = {
      ...realisticIdleStatus,
      v2: {
        ...realisticIdleStatus.v2,
        executionCapabilities: {
          ...realisticIdleStatus.v2!.executionCapabilities!,
          executionPath: "blocked",
        },
      },
    };
    assert.equal(
      classifyDesktopQaTabIndicator(true, idleBlockedPath, null, "inherit"),
      "error",
    );
    const idleBlockedSummary =
      desktopQaMod.summarizeDesktopQaStatusView(idleBlockedPath);
    assert.equal(idleBlockedSummary.available, true);
    if (idleBlockedSummary.available) {
      assert.deepEqual(
        desktopQaMod.classifyDesktopQaHealthAlert(
          idleBlockedSummary,
          null,
          "inherit",
        ),
        { severity: "danger", kind: "execution-blocked" },
      );
    }

    const idleDisconnected: DesktopQaStatusOutput = {
      ...realisticIdleStatus,
      health: { ...realisticIdleStatus.health, clientConnected: false },
    };
    assert.equal(
      classifyDesktopQaTabIndicator(true, idleDisconnected, null, "inherit"),
      "error",
    );
  });

  it("[P1-1] renders detectQuotaExhaustion and reportActualBackend as read-only security baselines while keeping configurable decider policy fields interactive", () => {
    const src = readFileSync(
      resolve(repoRoot, "client", "desktop-qa-settings.tsx"),
      "utf8",
    );
    assert.doesNotMatch(src, /patchDeciderPolicy\(\{\s*detectQuotaExhaustion/);
    assert.doesNotMatch(src, /patchDeciderPolicy\(\{\s*reportActualBackend/);
    assert.match(
      src,
      /settings\.desktopQA\.deciderPolicy\.enforcedBaselineBadge/,
    );
    assert.match(src, /patchDeciderPolicy\(\{\s*fallbackEnabled/);
    assert.match(src, /patchDeciderPolicy\(\{\s*fallbackProviders:/);
    assert.match(src, /patchDeciderPolicy\(\{\s*authorizedProviders:/);
    assert.match(src, /patchDeciderPolicy\(\{\s*maxRetries:/);
    assert.ok(
      enKeys.has("settings.desktopQA.deciderPolicy.enforcedBaselineBadge"),
    );
    assert.ok(
      zhKeys.has("settings.desktopQA.deciderPolicy.enforcedBaselineBadge"),
    );
  });

  it("[P2-1] reads observedConfirmationCount when server keeps confirmationCount null and labels it as observed", () => {
    const withV2Observed: DesktopQaStatusOutput = {
      ...makeBaseStatus(),
      metrics: {
        ...makeBaseStatus().metrics!,
        confirmationCount: null,
        observedConfirmationCount: 1,
      },
      v2: {
        counts: {
          settleTimeouts: 0,
          decisionTimeouts: 0,
          riskTimeouts: 0,
          outerPlanCount: 1,
          noProgressStreak: 0,
          confirmationCount: null,
          observedConfirmationCount: 3,
          quotaEvents: 0,
          rateLimitEvents: 0,
        },
      },
    };
    const v2Summary =
      desktopQaMod.summarizeDesktopQaStatusView(withV2Observed);
    assert.equal(v2Summary.available, true);
    if (v2Summary.available) {
      assert.equal(v2Summary.metrics.counts.confirmationCount, 3);
    }

    const withMetricsObserved: DesktopQaStatusOutput = {
      ...makeBaseStatus(),
      metrics: {
        ...makeBaseStatus().metrics!,
        confirmationCount: null,
        observedConfirmationCount: 2,
      },
      v2: {
        counts: {
          settleTimeouts: 0,
          decisionTimeouts: 0,
          riskTimeouts: 0,
          outerPlanCount: 1,
          noProgressStreak: 0,
          confirmationCount: null,
          quotaEvents: 0,
          rateLimitEvents: 0,
        },
      },
    };
    const metricsSummary =
      desktopQaMod.summarizeDesktopQaStatusView(withMetricsObserved);
    assert.equal(metricsSummary.available, true);
    if (metricsSummary.available) {
      assert.equal(metricsSummary.metrics.counts.confirmationCount, 2);
    }

    assert.match(
      enKeys.get("settings.desktopQA.statusPanel.splitCounts.confirmationCount") ??
        "",
      /observed/i,
    );
    assert.match(
      zhKeys.get("settings.desktopQA.statusPanel.splitCounts.confirmationCount") ??
        "",
      /观测/,
    );
  });

  it("[P2-4] guards desktop QA refresh finally release with generation check to prevent ABA unlock race", async () => {
    const settingsScreenSrc = readFileSync(
      resolve(repoRoot, "client", "settings-screen.tsx"),
      "utf8",
    );
    const finallyMatch = settingsScreenSrc.match(
      /\}\s*finally\s*\{\s*if\s*\(\s*desktopQaRefreshGenRef\.current\s*===\s*gen\s*\)\s*\{\s*desktopQaRefreshInFlightRef\.current\s*=\s*false;[\s\S]*?setDesktopQaDiagnosticsRefreshing\(false\);[\s\S]*?setDesktopQaModelRechecking\(false\);/,
    );
    assert.ok(
      finallyMatch,
      "Expected finally block in settings-screen.tsx to guard desktopQaRefreshInFlightRef.current = false and loading resets with desktopQaRefreshGenRef.current === gen",
    );

    // Deterministic ABA interleaving check mirroring runDesktopQaRefresh
    const state = {
      inFlight: false,
      gen: 0,
      mounted: true,
      loadingDiagnostics: false,
      loadingModels: false,
    };
    const resolvers: Array<() => void> = [];
    const startRefresh = (scope: "diagnostics" | "model_recheck") => {
      if (state.inFlight) return null;
      state.inFlight = true;
      const gen = (state.gen += 1);
      if (scope === "diagnostics") state.loadingDiagnostics = true;
      else state.loadingModels = true;
      const promise = new Promise<void>((resolvePromise) => {
        resolvers.push(resolvePromise);
      }).finally(() => {
        if (state.gen === gen) {
          state.inFlight = false;
          if (state.mounted) {
            if (scope === "diagnostics") state.loadingDiagnostics = false;
            else state.loadingModels = false;
          }
        }
      });
      return promise;
    };

    // 1. Request A starts (gen=1)
    const reqA = startRefresh("diagnostics");
    assert.ok(reqA);
    assert.equal(state.inFlight, true);
    assert.equal(state.loadingDiagnostics, true);

    // 2. User disables & re-enables Desktop QA -> effect bumps gen=2 & resets inFlight
    state.gen += 1;
    state.inFlight = false;
    state.loadingDiagnostics = false;

    // 3. Request B starts (gen=3)
    const reqB = startRefresh("model_recheck");
    assert.ok(reqB);
    assert.equal(state.inFlight, true);
    assert.equal(state.loadingModels, true);

    // 4. Stale Request A settles -> MUST NOT unlock Request B or clear Request B's loading state
    resolvers[0]!();
    await reqA;
    assert.equal(state.inFlight, true);
    assert.equal(state.loadingModels, true);
    assert.equal(startRefresh("diagnostics"), null);

    // 5. Request B settles -> cleanly releases lock and loading state
    resolvers[1]!();
    await reqB;
    assert.equal(state.inFlight, false);
    assert.equal(state.loadingModels, false);
  });

  it("[P2-3] resolves quota-exhausted and cancelled failure reasons in both locales and desktop-qa-settings mapping", () => {
    const src = readFileSync(
      resolve(repoRoot, "client", "desktop-qa-settings.tsx"),
      "utf8",
    );
    assert.match(
      src,
      /settings\.desktopQA\.statusPanel\.reasons\.\$\{statusView\.metrics\.lastFailureReason\}/,
    );
    for (const reason of ["quota-exhausted", "cancelled"] as const) {
      const key = `settings.desktopQA.statusPanel.reasons.${reason}`;
      const enVal = enKeys.get(key);
      const zhVal = zhKeys.get(key);
      assert.ok(enVal && enVal.trim().length > 0, `Missing en key: ${key}`);
      assert.ok(zhVal && zhVal.trim().length > 0, `Missing zh key: ${key}`);
      assert.notEqual(enVal, key);
      assert.notEqual(enVal, reason);
      assert.notEqual(zhVal, key);
      assert.notEqual(zhVal, reason);
    }
  });
});
