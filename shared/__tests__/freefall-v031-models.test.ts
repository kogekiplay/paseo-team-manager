import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DesktopQaStatusInputSchema, DesktopQaStatusV2Schema, getDesktopQaStatusRpc, refreshDesktopQaRpc,
  RefreshDesktopQaInputSchema, RefreshDesktopQaOutputSchema,
} from "../contracts.ts";
import {
  applyDesktopQaPatch, DEFAULT_DESKTOP_QA_SETTINGS, DEFAULT_LAUNCH_TIMEOUT_MS, DesktopQaDeciderPolicySchema,
  resolveDesktopQaDeciderPolicy, resolveDesktopQaSettings,
} from "../desktop-qa-settings.ts";
import {
  computeTeamSyncFingerprint, downgradeTeamSettingsV014ToV013, downgradeTeamSettingsV010ToV090,
  downgradeTeamSettingsV9ToV8, parseTeamSettings, SETTINGS_VERSION, teamSettingsSchema,
} from "../settings.ts";
import {
  AxExecutionCapabilitiesSchema, classifyTaskLookupError, DesktopQaHealthSnapshotSchema, DesktopQaResultStatusSchema,
  isAxAdapterAvailable, parseOfficialTaskRecord, resolveAxExecutionCapabilities, type AxCapabilities,
} from "../freefall-contracts.ts";
import { classifyFrameHealth } from "../freefall-frame-health.ts";
import {
  classifyModelHealthSignal, mergeModelHealth, ModelHealthSchema, parseRetryAfterMs,
} from "../freefall-model-health.ts";
import {
  BusinessStateSchema, evaluateBusinessProgress, evaluateScrollResult, parseFreefallStopReason, type BusinessProgressInput,
} from "../freefall-progress.ts";
import {
  classifyConfirmationCategory, createDesktopQaRunState, DesktopQaReportSchema, evaluateDesktopQaReport,
  evaluateTargetReadiness, transitionDesktopQa, type DesktopQaReportInput, type DesktopQaScenario,
} from "../freefall-qa.ts";
import {
  buildBatchVerificationQuestions, requiredFreefallTools, resolveRunTaskDeciderParam, selectDesktopQaStrategy,
  validateScopedFreefallCapabilities,
} from "../freefall-strategy.ts";
import {
  checkWorkflowParameters, normalizeWorkflowV3, parseTypedPlaceholder, projectTypedInputLog,
  resolveWorkflowBatchFromAxTable, WorkflowStepSchema, WorkflowValueRefSchema, type AxTableSnapshot,
} from "../freefall-workflow.ts";

const luna = "openai:gpt-6-luna";
const gemini = "gemini:gemini-decision-2";
const policy = DesktopQaDeciderPolicySchema.parse({
  fallbackEnabled: true, fallbackProviders: [gemini, gemini], authorizedProviders: [gemini, gemini],
});

test("v10 settings normalize nested deciders, merge consent independently and round-trip through old projections", () => {
  const base = parseTeamSettings({});
  assert.equal(SETTINGS_VERSION, 10);
  assert.equal("desktopQADeciderPolicy" in base, false);
  assert.equal(Object.keys(resolveDesktopQaSettings(base)).length, 21);
  assert.deepEqual(resolveDesktopQaDeciderPolicy(base), {
    strategy: "inherit", fallbackEnabled: false, fallbackProviders: [], authorizedProviders: [],
    maxRetries: 1, detectQuotaExhaustion: true, reportActualBackend: true,
  });
  const decider = { ...policy, strategy: luna };
  for (const input of [{ desktopQAOptions: { decider } }, { desktopQA: { decider } }, { decider }]) {
    const parsed = parseTeamSettings(input);
    assert.equal(parsed.desktopQA.decider, "inherit");
    assert.equal(parsed.desktopQAOptions?.decider, luna);
    assert.deepEqual(parsed.desktopQADeciderPolicy, policy);
    assert.deepEqual(resolveDesktopQaDeciderPolicy(parsed), decider);
    const patched = applyDesktopQaPatch(parsed, { desktopQADeciderPolicy: { maxRetries: 0, fallbackProviders: [luna, luna] } });
    assert.deepEqual(patched.desktopQADeciderPolicy, { ...policy, maxRetries: 0, fallbackProviders: [luna] });
    assert.deepEqual(patched.desktopQADeciderPolicy?.authorizedProviders, [gemini]);
    assert.deepEqual(parseTeamSettings(patched), patched);
    assert.equal(computeTeamSyncFingerprint(base), computeTeamSyncFingerprint(patched));
    const projected = downgradeTeamSettingsV014ToV013({ version: 9, values: patched, revision: 1 });
    assert.equal(projected.revision, 1);
    assert.deepEqual(projected.values, parseTeamSettings({ desktopQAOptions: { decider: luna } }));
    assert.deepEqual(downgradeTeamSettingsV010ToV090(patched), base);
    assert.deepEqual(downgradeTeamSettingsV9ToV8(patched), downgradeTeamSettingsV9ToV8(base));
  }
  assert.throws(() => downgradeTeamSettingsV014ToV013({ version: 8, values: base }));
  assert.equal("desktopQADeciderPolicy" in applyDesktopQaPatch(base, { enabled: true }), false);
  for (const invalid of [{ maxRetries: 2 }, { maxRetries: "0" }, { apiKey: "fixture" }, { fallbackEnabled: 1 },
    { authorizedProviders: ["unknown"] }, { fallbackProviders: ["https://example.org"] }, { fallbackProviders: ["inherit"] }]) {
    assert.equal(teamSettingsSchema.safeParse({ desktopQADeciderPolicy: invalid }).success, false);
    assert.equal(teamSettingsSchema.safeParse({ desktopQAOptions: { decider: { ...decider, ...invalid } } }).success, false);
  }
  assert.equal(teamSettingsSchema.safeParse({ decider, desktopQADeciderPolicy: policy }).success, false);
});

test("status v2 and refresh RPCs accept bounded diagnostics and reject raw messages and provider specs", () => {
  assert.equal(getDesktopQaStatusRpc.name, "team.desktop_qa_status");
  assert.equal(refreshDesktopQaRpc.name, "team.desktop_qa_refresh");
  assert.deepEqual(DesktopQaStatusInputSchema.parse({}), {});
  assert.deepEqual(DesktopQaStatusInputSchema.parse({ detailVersion: 2 }), { detailVersion: 2 });
  assert.equal(DesktopQaStatusInputSchema.safeParse({ detailVersion: 3 }).success, false);
  assert.equal(DesktopQaStatusV2Schema.safeParse({ cliVersion: "0.3.1", coreVersion: "0.3.1",
    counts: { quotaEvents: 1, confirmationCount: null }, modelHealth: { decider: { state: "quota_exhausted" } } }).success, true);
  const input = { workspaceId: "fixture", scope: "model_recheck", service: "decider", provider: gemini };
  assert.deepEqual(RefreshDesktopQaInputSchema.parse(input), input);
  for (const patch of [{ apiKey: "abc" }, { provider: "https://example.org" }, { service: "arbitrary" }, { scope: "act" }]) {
    assert.equal(RefreshDesktopQaInputSchema.safeParse({ ...input, ...patch }).success, false);
  }
  const output = { ok: true, enabled: true, scope: "model_recheck", refreshedAt: 100,
    recheckState: "pending_authorized_check", message: "pending_authorized_check", error: null };
  assert.deepEqual(RefreshDesktopQaOutputSchema.parse(output), output);
  for (const patch of [{ message: "raw text" }, { scope: "diagnostics" }, { error: "sk-example" },
    { status: { enabled: false } }, { balance: 1 }]) {
    assert.equal(RefreshDesktopQaOutputSchema.safeParse({ ...output, ...patch }).success, false);
  }
});

test("model health keeps quota through local fallback and only a newer successful remote response clears it", () => {
  const quota = classifyModelHealthSignal({ source: "provider", httpStatus: 429, errorCode: "credit_balance_exhausted",
    errorType: "insufficient_quota", observedAt: 100, message: "private text", retryAfter: "20" });
  assert.deepEqual(quota, { state: "quota_exhausted", observedAt: 100 });
  assert.equal(classifyModelHealthSignal({ errorType: "insufficient_quota" }).state, "quota_exhausted");
  assert.equal(classifyModelHealthSignal({ source: "provider", httpStatus: 429, message: "code = insufficient_quota" }).state,
    "quota_exhausted");
  const local = classifyModelHealthSignal({ backend: "local", localReason: "remote-failed" });
  assert.deepEqual(local, { state: "local_fallback", localReason: "remote-failed" });
  assert.deepEqual(mergeModelHealth(quota, local), { ...quota, localReason: "remote-failed" });
  assert.equal(ModelHealthSchema.safeParse({ state: "local_fallback" }).success, false);
  assert.deepEqual(classifyModelHealthSignal({ backend: "local" }), { state: "local_fallback", localReason: "unknown" });
  assert.equal(classifyModelHealthSignal({ backend: "local", localReason: "configured" }).localReason, "configured");
  assert.equal(classifyModelHealthSignal({ backend: "local", errorCode: "insufficient_quota" }).state, "quota_exhausted");
  const success = classifyModelHealthSignal({ source: "answer", backend: luna, success: true, observedAt: 101 });
  assert.equal(mergeModelHealth(quota, { ...success, observedAt: 99 }).state, "quota_exhausted");
  assert.equal(mergeModelHealth(quota, { ...success, observedAt: 100 }).state, "quota_exhausted");
  assert.equal(mergeModelHealth(quota, success).state, "available");
  assert.equal(classifyModelHealthSignal({ provider: luna, source: "diagnostic", success: true }).state, "unknown");
});

test("authentication, throttling and timeout require attribution and Retry-After uses actual seconds or GMT", () => {
  for (const source of ["permission", "egress", "system", "mcp", "unknown"] as const) {
    assert.equal(classifyModelHealthSignal({ source, httpStatus: 401, errorCode: "invalid_api_key" }).state, "unknown");
  }
  for (const source of ["provider", "planner", "decider"] as const) {
    assert.equal(classifyModelHealthSignal({ source, httpStatus: 401 }).state, "authentication_failed");
    assert.equal(classifyModelHealthSignal({ source, httpStatus: 403 }).state, "unknown");
    assert.equal(classifyModelHealthSignal({ source, httpStatus: 403, errorCode: "invalid_api_key" }).state, "authentication_failed");
    assert.deepEqual(classifyModelHealthSignal({ source, httpStatus: 429, retryAfter: "2.5" }),
      { state: "rate_limited", retryAfterMs: 2500 });
    assert.equal(classifyModelHealthSignal({ source, httpStatus: 503 }).state, "provider_unavailable");
    assert.deepEqual(classifyModelHealthSignal({ source, httpStatus: 408, elapsedMs: 900 }),
      { state: "timeout", elapsedMs: 900 });
  }
  assert.equal(parseRetryAfterMs("Thu, 01 Jan 1970 00:00:03 GMT", 1000), 2000);
  for (const value of ["-1", "", "0x10", "1e10", Infinity, "tomorrow"]) assert.equal(parseRetryAfterMs(value), undefined);
  assert.equal(classifyModelHealthSignal({ purpose: "settle", timedOut: true }).state, "unknown");
  assert.equal(classifyModelHealthSignal({ purpose: "verification", timedOut: true }).state, "timeout");
  assert.equal(classifyModelHealthSignal({ source: "freefall_decide", message: "control request failed" }).state, "unknown");
  assert.equal(classifyModelHealthSignal({ httpStatus: 429 }).state, "unknown");
});

test("decider routing checks consent, configuration, egress and submission independently", () => {
  const settings = { decider: "inherit", desktopQADeciderPolicy: policy } as const;
  const health = { runningDecider: luna, primaryState: "quota_exhausted",
    configuredProviders: [gemini], allowedProviders: [gemini] } as const;
  const resolved = resolveDesktopQaDeciderPolicy({ desktopQADeciderPolicy: policy });
  assert.deepEqual(resolveRunTaskDeciderParam(settings, health, resolved),
    { params: { decider: gemini }, fallbackReason: "authorized-fallback" });
  for (const patch of [{ configuredProviders: [] }, { allowedProviders: [] }, { submitted: true },
    { geminiConfigured: false }, { geminiAuthorized: false }, { runningDecider: undefined }, { unavailableProviders: [gemini] as const }]) {
    assert.deepEqual(resolveRunTaskDeciderParam(settings, { ...health, ...patch }).params, {});
  }
  for (const change of [{ fallbackEnabled: false }, { authorizedProviders: [] }, { fallbackProviders: [] }]) {
    assert.deepEqual(resolveRunTaskDeciderParam(settings, health, { ...policy, ...change }).params, {});
  }
  assert.deepEqual(resolveRunTaskDeciderParam(settings, { ...health, primaryState: "available" }).params, {});
  assert.equal(buildBatchVerificationQuestions(["found"]).some((q) => "decider" in q), false);
});

const ax: AxCapabilities = {
  semanticTreeAvailable: true, axTrusted: true, targetValidated: true, coordinateMappingAvailable: true,
  freefallElementTableAvailable: false, fastExecutionAvailable: true, pixelExecutionAvailable: true,
  failureReason: "ax-table-unavailable",
};
test("Fast separates semantic discovery, official table and verified pixel transport", () => {
  const route = { routeId: "route", sessionIdentity: "session", tools: [...requiredFreefallTools, "freefall_act"] };
  const proof = { routeId: route.routeId, sessionIdentity: route.sessionIdentity, axAdapterReady: false,
    sameSessionBound: true, targetBound: true, tableConsistentOnSubmit: false, axCapabilities: ax,
    pixelBindingVerified: true, geometryVerified: true, pixelConsistentOnSubmit: true };
  const scoped = (patch: Partial<typeof proof>) => validateScopedFreefallCapabilities({ routes: [route] }, { ...proof, ...patch });
  const choose = (capabilities: ReturnType<typeof scoped>) => selectDesktopQaStrategy({ capabilities,
    desktopQA: { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true, strategy: "fast" },
    preflight: { ready: true }, validSemanticPlan: true });
  assert.equal(isAxAdapterAvailable(ax), false);
  assert.equal(scoped({}).axAdapterAvailable, false);
  assert.equal(choose(scoped({})).executionPath, "verified-pixel");
  assert.equal(choose(validateScopedFreefallCapabilities({ routes: [route] })).fallbackReason, "ax-table-unavailable");
  const layers = resolveAxExecutionCapabilities(ax);
  assert.equal(AxExecutionCapabilitiesSchema.safeParse({ ...layers, fastExecutionAvailable: false }).success, false);
  for (const patch of [{ sameSessionBound: false }, { targetBound: false }, { geometryVerified: false },
    { pixelConsistentOnSubmit: false }, { pixelBindingVerified: false }, { sessionIdentity: "another" },
    { axCapabilities: { ...ax, coordinateMappingAvailable: false } }]) {
    assert.equal(choose(scoped(patch)).executionPath, "explore");
  }
  const official = scoped({ axAdapterReady: true, tableConsistentOnSubmit: true,
    axCapabilities: { ...ax, freefallElementTableAvailable: true, failureReason: null } });
  assert.equal(official.axAdapterAvailable, true);
  assert.equal(choose(official).executionPath, "official-table");
});

const progress: BusinessProgressInput = {
  stepId: "search", operation: "type", semanticTarget: "searchField",
  parameterFeature: { kind: "text", length: 4, valueRef: "fixture.term" },
  beforeState: { pageStage: "empty" }, afterState: { pageStage: "filled" },
  expectedTransition: "filled", effectStatus: "executed",
};

test("business state ignores changing frames, blocks repeated effects and limits recovery to a safe remaining action", () => {
  for (const [operation, reason] of [["type", "repeated-input"], ["send", "repeated-send"],
    ["draw", "repeated-drawing"], ["open", "repeated-open"]] as const) {
    const action = { ...progress, operation };
    const first = evaluateBusinessProgress(action);
    assert.equal(first.progressed, true);
    const next = evaluateBusinessProgress({ ...action, stepId: "clone" }, [first.record]);
    assert.equal(next.stopReason, reason);
    assert.equal(next.progressed, false);
    assert.equal(next.canRecover, false);
    assert.equal(next.canResubmitTask, false);
  }
  const verified = evaluateBusinessProgress({ ...progress, effectStatus: "verified" });
  assert.equal(evaluateBusinessProgress(progress, [verified.record]).stopReason, "repeated-step");
  assert.equal(evaluateBusinessProgress({ ...progress, effectStatus: "unknown" }).stopReason, "unknown-side-effect");
  const dynamic = { ...progress, operation: "wait" as const, beforeState: { pageStage: "loading", frameSeq: 1 },
    afterState: { pageStage: "loading", frameSeq: 2, screenshotHash: "video" } };
  const first = evaluateBusinessProgress(dynamic);
  assert.equal(first.progressed, false);
  assert.deepEqual(first.record.afterState, { pageStage: "loading" });
  assert.equal(evaluateBusinessProgress(dynamic, [first.record]).stopReason, "no-progress");
  const safe = evaluateBusinessProgress({ ...dynamic, effectStatus: "not-executed" });
  assert.equal(safe.canRecover, true);
  assert.equal(evaluateBusinessProgress({ ...dynamic, effectStatus: "not-executed" }, [safe.record]).canRecover, false);
  const refused = { ...dynamic, effectStatus: "not-executed" as const, allRefused: true };
  const one = evaluateBusinessProgress(refused);
  const two = evaluateBusinessProgress(refused, [one.record]);
  assert.equal(two.shouldStop, false);
  const three = evaluateBusinessProgress(refused, [one.record, two.record]);
  assert.equal(three.stopReason, "all-refused");
  assert.equal(three.record.refusedStreak, 3);
});

test("official stop notes map to bounded codes without retaining text or inventing turns", () => {
  for (const [note, expected] of [
    ["nothing on screen moved", "nothing-moved"], ["no new screen frame", "no-new-frame"],
    ["every planned line was refused", "all-refused"], ["Not verified: account page", "not-verified"],
    ["already typed the same text twice", "repeated-input"], ["repeating the same action without progress", "no-progress"],
    ["no_target_app", "no_target_app"], ["open_not_found", "open_not_found"], ["off_target_app", "off_target_app"],
    ["duplicate send denied", "duplicate-send-denied"], ["denied: (not confirmed)", "confirmation-denied"],
    ["You didn't confirm sending the same message again.", "duplicate-send-denied"],
    ["unknown task", "reconciliation-required"], ["user cancelled", "cancelled"],
  ]) assert.equal(parseFreefallStopReason([note]), expected);
  const stop = evaluateBusinessProgress({ ...progress, officialNotes: ["every planned line was refused"] });
  assert.equal(stop.shouldStop, true);
  assert.equal(stop.record.refusedStreak, 0);
  assert.doesNotMatch(JSON.stringify(stop), /every planned/);
  assert.equal(parseFreefallStopReason("stopped"), null);
});

test("scroll needs matching business evidence, and allows at most one relocation", () => {
  const matched = { targetMatches: true };
  for (const commandResult of ["(ok)", "no_change", "unchecked", "moved"] as const) {
    assert.deepEqual(evaluateScrollResult({ ...matched, commandResult, unrelatedChange: true }),
      { outcome: "failed", certainty: "unknown", canRelocate: true });
  }
  assert.equal(evaluateScrollResult({ ...matched, unrelatedChange: true, visibleItemsMoved: true }).certainty, "unknown");
  assert.equal(evaluateScrollResult({ ...matched, positionBefore: 1, positionAfter: 5 }).outcome, "scrolled");
  assert.equal(evaluateScrollResult({ ...matched, targetAppeared: true }).outcome, "scrolled");
  assert.equal(evaluateScrollResult({ ...matched, atBoundary: true }).outcome, "at_end");
  assert.equal(evaluateScrollResult({ ...matched, lastItemVisible: true }).outcome, "at_end");
  assert.equal(evaluateScrollResult({ ...matched, scrollable: false }).outcome, "not_scrollable");
  assert.equal(evaluateScrollResult({ ...matched, commandResult: "failed" }).certainty, "verified");
  assert.deepEqual(evaluateScrollResult({ targetMatches: false, atBoundary: true, relocationCount: 1 }),
    { outcome: "wrong_target", certainty: "verified", canRelocate: false });
});

test("black pixels and host placeholders cannot distinguish capture errors, dark UI or privacy", () => {
  const frame = { image: "valid", blackRegion: true, targetBound: true } as const;
  assert.equal(classifyFrameHealth(frame).certainty, "unknown");
  const protectedWindow = { ...frame, protectedWindowVisible: true, maskMatchesWindow: true };
  assert.equal(classifyFrameHealth({ ...protectedWindow, image: "[image]" }).state, "unknown");
  const masked = classifyFrameHealth(protectedWindow);
  assert.equal(masked.state, "privacy_masked");
  assert.equal(masked.canDisablePrivacyMask, false);
  assert.equal(masked.affectsAssertion, true);
  assert.equal(classifyFrameHealth({ trustedMask: true, coversAssertion: false }).affectsAssertion, false);
  assert.equal(classifyFrameHealth({ ...frame, controlsVisible: true }).state, "dark_ui");
  assert.equal(classifyFrameHealth({ ...frame, image: "empty" }).state, "empty_capture");
  assert.equal(classifyFrameHealth({ ...frame, targetBound: false }).state, "target_unbound");
  assert.equal(classifyFrameHealth({ ...frame, held: true }).state, "stream_interrupted");
  assert.equal(classifyFrameHealth({ ...frame, connected: false }).state, "stream_interrupted");
  const permission = { screenRecording: "denied", permissionFresh: true } as const;
  assert.equal(classifyFrameHealth(permission).state, "screen_permission_missing");
  assert.equal(classifyFrameHealth({ ...permission, recentRealFrame: true }).state, "unknown");
  assert.equal(classifyFrameHealth({ ...frame, connected: true, previousSeq: 8, frameSeq: 9,
    contentStable: true }).state, "static_frame");
});

test("a background launch consumes its own batch and readiness requires the same process, window, page and marker", () => {
  const base = { mode: "background", privateModeBound: true, connected: true, authorized: true, elapsedMs: 0,
    leaseValid: true, otherTaskActive: false, unknownPendingCommands: false, launchAllowed: true, running: false };
  const launch = evaluateTargetReadiness(base);
  assert.equal(launch.phase, "launching");
  assert.equal(launch.allowInput, false);
  assert.equal(launch.endsBatch, true);
  assert.equal(launch.allowForeground, false);
  for (const patch of [{ leaseValid: false }, { otherTaskActive: true }, { unknownPendingCommands: true }]) {
    assert.equal(evaluateTargetReadiness({ ...base, ...patch }).allowOpen, false);
  }
  assert.equal(evaluateTargetReadiness({ ...base, phase: launch.phase }).allowOpen, false);
  assert.equal(evaluateTargetReadiness({ ...base, running: true, pid: 7 }).phase, "waiting-window");
  assert.equal(evaluateTargetReadiness({ ...base, running: true, pid: 7, windowBound: true }).phase, "waiting-page");
  assert.equal(DEFAULT_LAUNCH_TIMEOUT_MS, 5000);
  assert.equal(evaluateTargetReadiness({ ...base, elapsedMs: 5000 }).phase, "blocked");
  const ready = { ...base, running: true, pid: 7, windowBound: true, pageMatches: true, markerMatches: true };
  assert.equal(evaluateTargetReadiness(ready).allowInput, true);
  assert.equal(evaluateTargetReadiness(ready).allowOpen, false);
  for (const patch of [{ pid: 8 }, { windowChanged: true }, { targetExited: true }, { privateModeBound: false },
    { connected: false }, { mode: "drive" }, { processChanged: true }]) {
    const lost = evaluateTargetReadiness({ ...ready, phase: "ready", previousPid: 7, ...patch });
    assert.equal(lost.phase, "lost");
    assert.equal(lost.discardExecutionProof, true);
    assert.equal(lost.allowInput || lost.allowOpen || lost.allowForeground, false);
  }
});

const locator = { role: "AXTextField", axIdentifier: "query" };
const step = { id: "query", operation: "type", expectedState: "filled", hasSideEffect: false,
  semanticLocator: locator, endsBatch: true, sensitive: false, valueRef: "testData.query" } as const;
const table: AxTableSnapshot = { sessionId: "fixture", targetBundleId: "test.app", processIdentity: "process",
  windowId: "window", captureMode: "private", tableId: "table", frameSeq: 1,
  frameSize: { width: 200, height: 200 }, signature: "empty", elements: [{ ...locator, index: 4, enabled: true }] };

test("workflow v3 migrates v1/v2 parameterRef and requires an explicit controlled type reference", () => {
  const { valueRef, sensitive, ...rest } = step;
  const fixture = { workflowId: "test", workflowVersion: 3, scopeKey: "workspace", channel: "native-freefall",
    bundleId: table.targetBundleId, appVersion: "1", pageSignature: "empty", preconditions: ["ready"], assertions: ["visible"],
    settlePolicy: {}, lastDurationMs: null, successCount: 0, failureCount: 0, lastVerifiedAt: null, invalidSteps: [] };
  for (const schemaVersion of [1, 2]) {
    const workflow = normalizeWorkflowV3({ ...fixture, schemaVersion, steps: [{ ...rest, parameterRef: valueRef }] });
    assert.equal(workflow?.schemaVersion, 3);
    assert.deepEqual(workflow?.steps, [step]);
  }
  assert.equal(normalizeWorkflowV3({ ...fixture, schemaVersion: 3, steps: [{ ...rest, valueRef }] }), null);
  assert.equal(WorkflowStepSchema.safeParse({ ...step, parameterRef: "other" }).success, false);
  assert.equal(WorkflowStepSchema.safeParse({ ...step, value: "historical text" }).success, false);
  for (const ref of ["../../test", "bash", "process.env.KEY", "sk-example", "https://example.org", "a; ls", "data.password",
    "token", "__proto__", "x..y", "12345678"]) assert.equal(WorkflowValueRefSchema.safeParse(ref).success, false);
  const scroll = { ...rest, operation: "scroll", direction: "down", maxScrollSteps: 2 };
  assert.equal(WorkflowStepSchema.safeParse(scroll).success, true);
  assert.equal(WorkflowStepSchema.safeParse({ ...scroll, maxScrollSteps: 0 }).success, false);
  assert.deepEqual(checkWorkflowParameters([rest, step]), {
    ok: false, resultStatus: "needs_user_input", missingStepIds: [step.id], missingRefs: [valueRef],
  });
  const sensitiveStep = { ...step, sensitive: true };
  assert.equal(checkWorkflowParameters([sensitiveStep], [{ ref: valueRef, value: "ordinary" }]).ok, false);
  assert.equal(checkWorkflowParameters([sensitiveStep], [], () => "fixture").ok, true);
  assert.deepEqual(checkWorkflowParameters([{ ...rest, valueRef }], [{ ref: valueRef, value: "hello" }]).missingStepIds,
    [step.id]);
  assert.equal(checkWorkflowParameters([step], [{ ref: valueRef, value: "123456" }]).ok, false);
  assert.deepEqual(resolveWorkflowBatchFromAxTable([step], table, table, [{ ref: valueRef, value: "hello" }]),
    { ok: true, lines: ['type #4 "hello"'], groups: [["query"]] });
});

test("official redactions are metadata only, and logs count Unicode scalars", () => {
  for (const placeholder of ["[typed 1 char: text]", "[typed 8 chars: password]", "type #2 [typed 12 chars: text]",
    "type #1 [typed 12 chars]", "Typed 12 chars", "[typed 16 chars: card number]", "[redacted]"]) {
    assert.ok(parseTypedPlaceholder(placeholder));
    assert.equal(checkWorkflowParameters([step], [{ ref: step.valueRef, value: placeholder }]).ok, false);
    assert.equal(resolveWorkflowBatchFromAxTable([{ ...step, sensitive: true }], table, table, [], () => placeholder).ok, false);
  }
  assert.equal(parseTypedPlaceholder("old plaintext"), null);
  assert.deepEqual(projectTypedInputLog("A🧑中", "text", "executed"), { kind: "text", length: 3, result: "executed" });
  assert.deepEqual(projectTypedInputLog("[typed 1 char: text]", "text", "refused"),
    { kind: "text", length: 1, result: "refused" });
});

const scenario: DesktopQaScenario = {
  scenarioId: "settings", authorizationScope: "test", preconditions: ["installed"], syntheticData: ["fixture"],
  target: { channel: "native-freefall", appName: "Fixture", privateModeBound: true, syntheticMarker: "test" },
  steps: [{ id: "open", description: "Open settings", hasSideEffect: false }],
  checkpoints: [{ id: "settings", requiredEvidence: ["visible"], description: "Settings open" }],
  forbiddenActions: ["send"], stopConditions: ["takeover"], cleanupSteps: [],
};
const initial = createDesktopQaRunState({
  ownerAgentId: "qa", generation: 1, leaseToken: "fixture", scenarioId: "settings", turnId: "turn",
});
const submitted = transitionDesktopQa(initial, { type: "prepare-submit", scenario }).state;
const bound = transitionDesktopQa(submitted, { type: "bind-task", taskId: 123, nowMs: 1 }).state;
const observe = (state: string, outcome: string | null, notes: string[] = [], run = bound) =>
  transitionDesktopQa(run, { type: "record-task-status", task: parseOfficialTaskRecord({
    task_id: 123, title: "raw title", origin: "model", state, outcome, notes,
  }) }).state;
const completed = observe("done", "completed", ["raw notes"]);
const before = { frameSeq: 2, signature: "test", sessionIdentity: "session", screenMatches: true, controlsMatch: true };
const verification = (backend: string) => ({
  before, after: { ...before, frameSeq: 4 }, answers: ["assertion_0", "unexpected_error"].map((name) => ({
    name, kind: "predicate" as const, probability: name === "unexpected_error" ? 0 : 1, latency_ms: 21, backend,
  })),
});
test("valid changing frames have no adverse effect on assertions", () => {
  const frame = { image: "valid" as const, targetBound: true, contentStable: false };
  assert.equal(classifyFrameHealth(frame).affectsAssertion, false);
  assert.equal(classifyFrameHealth({ ...frame, blackRegion: true }).affectsAssertion, true);
  assert.equal(classifyFrameHealth({ ...frame, image: "[image]" }).affectsAssertion, true);
  assert.equal(classifyFrameHealth({ ...frame, held: true }).affectsAssertion, true);
});

const assertion = { checkpointId: "settings", requirement: "visible", status: "passed" as const, frameSeq: 3,
  evidence: "settings available" };
test("Gemini-shaped secrets are masked in reports and excluded from public parameters, refs and progress", () => {
  const value = "AIza" + "Ab_c-".repeat(4);
  const result = report({ assertions: [{ ...assertion, evidence: "found " + value }] });
  assert.doesNotMatch(JSON.stringify(result), /AIza/);
  assert.match(JSON.stringify(result), /found \[redacted\]/);
  assert.equal(WorkflowValueRefSchema.safeParse(value).success, false);
  assert.equal(BusinessStateSchema.safeParse({ checkpoint: value }).success, false);
  const step = { id: "test", operation: "type" as const, valueRef: "query", sensitive: false };
  assert.equal(checkWorkflowParameters([step], [{ ref: "query", value }]).ok, false);
});

const report = (patch: Partial<DesktopQaReportInput> = {}) => evaluateDesktopQaReport(scenario, {
  runState: completed, taskStatus: "done", taskId: 123, preFrameSeq: 1, postFrameSeq: 3, elapsedMs: 300,
  targetMatches: true, toolOk: true, assertions: [assertion], lunaVerification: verification(luna), ...patch,
});

test("confirmation is one paused interval with non-sensitive checkpoints, resolved only by the same task or receipt", () => {
  assert.equal(classifyConfirmationCategory({ duplicateSend: true }), "duplicate_send");
  assert.equal(classifyConfirmationCategory({ repeatedMessage: true }), "repeated_message");
  assert.equal(classifyConfirmationCategory({ action: "Sign in" }), "login_credentials");
  assert.equal(classifyConfirmationCategory({ action: "Sign contract" }), "document_sign");
  assert.equal(classifyConfirmationCategory({ action: "Checkout" }), "payment_checkout");
  assert.equal(classifyConfirmationCategory({ sensitive: true }), "sensitive_field");
  assert.equal(classifyConfirmationCategory({ action: "Delete" }), "destructive_or_other");
  const prompt = { type: "record-intervention", intervention: "awaiting-confirmation", category: "duplicate_send",
    verifiedCheckpoints: [{ id: "settings", sensitive: false }, { id: "unknown", sensitive: false }] } as const;
  const waiting = transitionDesktopQa(bound, prompt).state;
  assert.equal(waiting.phase, "paused-confirmation");
  assert.deepEqual(waiting.confirmation, { category: "duplicate_send", waitingReason: "awaiting-confirmation",
    pending: "task", verifiedCheckpointIds: ["settings"], canAutoApprove: false, canBypass: false });
  assert.deepEqual(transitionDesktopQa(bound, { ...prompt, verifiedCheckpoints: [{ id: "settings", sensitive: true }] })
    .state.confirmation?.verifiedCheckpointIds, []);
  assert.equal(transitionDesktopQa(waiting, prompt).state, waiting);
  assert.equal(observe("active", null, [], waiting), waiting);
  const reserved = transitionDesktopQa({ ...initial, scenario, effectiveStrategy: "fast", stepProgress: { open: "pending" } },
    { type: "prepare-batch", ids: ["open"] }).state;
  const unsubmitted = transitionDesktopQa(reserved, prompt).state;
  assert.equal(transitionDesktopQa(unsubmitted, { type: "record-batch", actStatus: "executed",
    progress: { open: "executed" } }).blocked, "awaiting-confirmation");
  assert.equal(transitionDesktopQa(waiting, { type: "prepare-submit", scenario }).blocked, "awaiting-confirmation");
  const pending = report({ runState: waiting });
  assert.equal(pending.resultStatus, "blocked_by_confirmation");
  assert.deepEqual(pending.metrics?.observedConfirmationCount, { value: 1, source: "plugin" });
  assert.deepEqual(pending.metrics?.confirmationCount, { value: null, source: "unavailable" });
  assert.equal(report({ runState: observe("done", "completed", [], waiting) }).resultStatus, "passed");
  const denied = observe("stopped", "stopped", ["duplicate send was denied"], waiting);
  assert.equal(transitionDesktopQa(denied, { type: "prepare-submit", scenario }).blocked, "confirmation-denied");
  const stopped = report({ runState: denied, taskStatus: "stopped" });
  assert.equal(stopped.resultStatus, "blocked_by_confirmation");
  assert.equal(stopped.reasonCode, "duplicate-send-denied");
  assert.doesNotMatch(JSON.stringify(stopped), /duplicate send was denied/);
});

test("reports retain raw task facts, actual backend, version, permissions, measured counters and missing sources", () => {
  const health = DesktopQaHealthSnapshotSchema.parse({
    checkedAt: 3, ageMs: 0, platform: "darwin", source: "live", installed: true, appVersion: "0.3.1", build: "4",
    cliVersion: "0.3.1", coreVersion: "0.3.1", diagnosticCheckedAt: 2, readerAxTrusted: true,
    freefallRunning: true, brainOnline: true, clientConnected: true, mcpAvailable: true, routeVerified: true,
    mode: "background", screenRecording: "granted", accessibility: "granted", microphone: "denied", talkShortcut: "conflict",
    diagnosticFreshness: "recent", privateBinding: "verified", targetVerified: true, frameAvailable: true,
    configuredPlanner: "inherit", runningPlanner: "ollama:codex/gpt-6.1-terra", configuredDecider: "inherit",
    runningDecider: gemini, decisionBackend: gemini, geminiConfigured: true, geminiAuthorized: true,
    axCapabilities: ax, axAdapterAvailable: false, blockedReason: null,
  });
  const counted = { value: 2, source: "plugin" } as const;
  const result = report({ health, actualPlanner: "ollama:codex/gpt-6.1-terra", requestedDecider: gemini,
    metrics: { noProgressStreak: counted, rateLimitEvents: counted, outerPlanCount: counted } });
  assert.equal(result.resultStatus, "passed");
  assert.equal(result.executionConfirmed, true);
  assert.deepEqual(result.rawTaskEvidence, { source: "freefall_task_status", taskId: "123", rawState: "done",
    rawOutcome: "completed", outcomePresent: true, stopReason: null });
  assert.doesNotMatch(JSON.stringify(result), /raw title|raw notes/);
  assert.equal(result.platform, "darwin");
  assert.equal(result.clientVersion, "0.3.1");
  assert.equal(result.coreVersion, "0.3.1");
  assert.equal(result.cliVersion, "0.3.1");
  assert.equal(result.readerAxTrusted, true);
  assert.equal(result.actualPlanner, "ollama:codex/gpt-6.1-terra");
  assert.equal(result.requestedDecider, gemini);
  assert.equal(result.actualDecisionBackend, luna);
  const blocked = report({
    health: { ...health, modelHealth: { decider: { state: "quota_exhausted", observedAt: 700 } } },
    modelHealth: { decider: { state: "available", observedAt: 699 }, planner: { state: "available" } },
    lunaVerification: verification("local"),
  });
  assert.equal(blocked.actualDecisionBackend, "local");
  assert.equal(blocked.modelHealth?.decider?.state, "quota_exhausted");
  assert.equal(blocked.modelHealth?.planner?.state, "available");
  assert.equal(blocked.resultStatus, "execution_completed_unverified");
  assert.equal(report({ health: { ...health, mode: "drive" } }).resultStatus, "target_unavailable");
  assert.deepEqual(result.evidence, [assertion.evidence]);
  assert.deepEqual(result.finalAssertions, [assertion.requirement]);
  assert.deepEqual(result.metrics?.outerPlanCount, counted);
  assert.deepEqual(result.metrics?.rateLimitEvents, counted);
  assert.deepEqual(result.metrics?.noProgressStreak, counted);
  assert.deepEqual(result.metrics?.totalMs, { value: 300, source: "plugin" });
  for (const key of ["settleTimeouts", "confirmationCount", "quotaEvents", "freefallInternalPlanTurns",
    "operationToVerifiedMs", "recoveryMs", "riskTimeouts", "decisionTimeouts"] as const) {
    assert.deepEqual(result.metrics?.[key], { value: null, source: "unavailable" });
  }
  assert.equal("metrics" in report({ performanceReport: false }), false);
  for (const key of ["executionConfirmed", "rawTaskEvidence", "modelHealth", "dryRun", "health", "actualPlanner"]) {
    assert.equal(DesktopQaReportSchema.safeParse({ taskStatus: "done", targetMatches: true, assertions: [],
      [key]: result }).success, false);
  }
});

test("execution without independent visual proof stays unverified, explicit business failure takes priority over quota", () => {
  const quota = { decider: { state: "quota_exhausted" } } as const;
  for (const patch of [
    { lunaVerification: undefined }, { lunaVerification: verification("local") }, { modelHealth: quota },
    { modelHealth: { decider: { state: "timeout" } } }, { frameHealth: classifyFrameHealth({ trustedMask: true }) },
    { scrollResult: evaluateScrollResult({ commandResult: "no_change" }) },
  ] satisfies Partial<DesktopQaReportInput>[]) {
    const result = report(patch);
    assert.equal(result.executionConfirmed, true);
    assert.equal(result.status, "unverified");
    assert.equal(result.resultStatus, "execution_completed_unverified");
    assert.equal(result.scores["native-freefall"].passed, 0);
    assert.deepEqual(result.evidence, []);
  }
  assert.equal(report({ modelHealth: quota }).reasonCode, "blocked_by_quota");
  assert.equal(report({ lunaVerification: verification("local") }).modelHealth?.decider?.state, "local_fallback");
  assert.equal(report({ modelHealth: quota, assertions: [{ ...assertion, status: "failed" }] }).resultStatus, "failed");
  assert.equal(report({ frameHealth: classifyFrameHealth({ trustedMask: true, coversAssertion: false }) }).resultStatus, "passed");
  for (const patch of [{ dryRun: true }, { runState: undefined, taskId: null, actStatus: "simulated" as const }]) {
    assert.equal(report(patch).executionConfirmed, false);
    assert.notEqual(report(patch).resultStatus, "passed");
    assert.equal(report(patch).scores["native-freefall"].passed, 0);
  }
});

test("all ten result states separate in-flight, explicit stops, permission, quotas and unresolved task identity", () => {
  assert.equal(DesktopQaResultStatusSchema.options.length, 10);
  for (const state of ["active", "queued"]) {
    const result = report({ runState: observe(state, null), taskStatus: "unknown" });
    assert.equal(result.resultStatus, null);
    assert.equal(result.executionConfirmed, false);
    assert.equal(result.rawTaskEvidence?.outcomePresent, true);
    assert.equal(result.rawTaskEvidence?.rawOutcome, null);
    assert.deepEqual(result.metrics?.firstAttemptPassed, { value: null, source: "unavailable" });
  }
  const lookup = classifyTaskLookupError("unknown task");
  for (const result of [lookup, report({ taskStatus: "unknown" }), report({ stopReason: "reconciliation-required" }),
    report({ runState: submitted, taskStatus: "blocked", taskId: null })]) {
    assert.equal(result.resultStatus, "needs_user_input");
    assert.equal(result.reasonCode, "reconciliation-required");
    assert.equal(result.executionConfirmed, false);
  }
  assert.equal(report({ runState: observe("done", "needs_input") }).resultStatus, "needs_user_input");
  assert.equal(report({ permissionMissing: true }).resultStatus, "blocked_by_permission");
  assert.equal(report({ taskStatus: "blocked", taskId: null, runState: initial,
    modelHealth: { planner: { state: "quota_exhausted" } } }).resultStatus, "blocked_by_quota");
  assert.equal(report({ runState: observe("stopped", "stopped", ["nothing on screen moved"]),
    taskStatus: "stopped" }).resultStatus, "stopped_no_progress");
  assert.equal(report({ runState: observe("stopped", "stopped"), taskStatus: "stopped" }).resultStatus, "failed");
  assert.equal(report({ targetPhase: "lost" }).resultStatus, "target_unavailable");
  assert.equal(report({ cancelled: true }).resultStatus, "cancelled");
});
