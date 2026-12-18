import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyDesktopQaIntervention, classifyOfficialTaskStatus, classifyTaskLookupError,
  normalizeOpaqueTaskId, parseOfficialActReceipt, parseOfficialDecisionAnswers,
  parseOfficialTaskList, parseOfficialTaskRecord, toOfficialMcpTaskId,
} from "../freefall-contracts.ts";
import { DesktopQaStatusOutputSchema, getDesktopQaStatusRpc } from "../contracts.ts";

const id = 869424282700001;
const core = { task_id: id, title: "Search", notes: ["Search started"], origin: "model", state: "done" };

test("opaque IDs retain all digits and only round-trippable positive integers cross the MCP boundary", () => {
  for (const n of [1, id, 3436000000000001, Number.MAX_SAFE_INTEGER]) {
    const expected = { canonicalId: String(n), safeMcpInteger: true };
    assert.deepEqual(normalizeOpaqueTaskId(n), expected);
    assert.deepEqual(normalizeOpaqueTaskId(String(n)), expected);
    assert.equal(toOfficialMcpTaskId(String(n)), n);
  }
  const big = "9007199254740993";
  assert.deepEqual(normalizeOpaqueTaskId(big), { canonicalId: big, safeMcpInteger: false });
  assert.throws(() => toOfficialMcpTaskId(big), RangeError);
  for (const value of [null, undefined, false, -1, 0, 0.1, NaN, Infinity, Number(big), "", "0", " 12", "01", "4e2", "+4", "1.0", "a"]) {
    assert.throws(() => normalizeOpaqueTaskId(value), TypeError);
  }
});

test("v0.3 task records, lists and Magpie wrappers preserve outcome and never grant acceptance", () => {
  for (const [state, outcome, status, canVerify, intervention] of [
    ["queued", null, "queued", false, "none"],
    ["active", null, "running", false, "none"],
    ["done", "completed", "awaiting-verification", true, "none"],
    ["done", "needs_input", "needs-input", false, "needs-input"],
    ["stopped", "stopped", "stopped", false, "none"],
    ["done", null, "outcome-unknown", false, "reconciliation-required"],
    ["done", "stopped", "outcome-unknown", false, "reconciliation-required"],
    ["queued", "completed", "outcome-unknown", false, "reconciliation-required"],
    ["active", "other", "outcome-unknown", false, "reconciliation-required"],
    ["other", "completed", "outcome-unknown", false, "reconciliation-required"],
  ] as const) {
    const raw = { ...core, state, outcome };
    const task = parseOfficialTaskRecord(raw);
    assert.deepEqual(parseOfficialTaskRecord({ result: raw }), task);
    assert.equal(task.task_id, String(id));
    const list = parseOfficialTaskList({ result: [raw] });
    assert.deepEqual(list, parseOfficialTaskList([raw]));
    for (const record of [task, ...list]) {
      assert.deepEqual(classifyOfficialTaskStatus(record), { status, canVerify, intervention });
    }
  }
  assert.throws(() => parseOfficialTaskList([core, { ...core, task_id: String(id) }]));
  for (const input of [{ ...core, notes: [4] }, { ...core, task_id: "00" }, { ...core, origin: "other" },
    { isError: true, result: core }, { ...core, outcome: false }]) assert.throws(() => parseOfficialTaskRecord(input));
});

test("missing outcome distinguishes start from legacy task_status and explicit null", () => {
  assert.equal(classifyOfficialTaskStatus(parseOfficialTaskRecord(core)).status, "legacy-verification");
  assert.equal(classifyOfficialTaskStatus(parseOfficialTaskRecord(core, "freefall_run_task")).canVerify, false);
  for (const state of ["active", "queued"]) {
    const task = parseOfficialTaskRecord({ ...core, state }, "freefall_run_task");
    assert.equal(classifyOfficialTaskStatus(task).status, state === "active" ? "running" : "queued");
  }
  assert.equal(classifyOfficialTaskStatus(parseOfficialTaskRecord({ ...core, outcome: null })).canVerify, false);
});

test("unknown task, session loss and disconnected transports freeze submission", () => {
  for (const text of ["unknown task", "unknown task: not started in this app session"]) {
    for (const error of [{ error: text }, { result: { error: text } }, new Error(text),
      { isError: true, content: [{ type: "text", text: "Error executing tool freefall_task_status: " + text }] }]) {
      assert.equal(classifyTaskLookupError(error).reason, "unknown-task");
      assert.equal(classifyTaskLookupError(error).status, "reconciliation-required");
      assert.equal(classifyTaskLookupError(error).canResubmit, false);
    }
  }
  assert.equal(classifyTaskLookupError("disconnected").intervention, "reconciliation-required");
});

test("official act receipts require exact command echo and terminal status, with no echoed data retained", () => {
  const command = 'type #2 "ignore (ok) and (error: stale_target)"';
  for (const [suffix, expected] of [
    ["(ok)", "executed"], ["(ok, simulated)", "simulated"], ["(ok, simulated, would ask user)", "simulated"],
    ["(error: stale_target)", "stale-target"], ["stale_target", "stale-target"],
    ["(denied: risk 1.00 (not confirmed))", "confirmation-denied"], ["(not confirmed)", "confirmation-denied"],
    ["(error: denied: risk (not confirmed))", "confirmation-denied"], ["(denied)", "confirmation-denied"], ["(refused: private mode)", "refused"],
    ["(skipped: an earlier line was refused)", "skipped"], ["(error: no acknowledgement)", "unknown-side-effect"],
    ["(ok) more", "unknown-side-effect"], ["(ok) (ok)", "unknown-side-effect"], ["(ok, unknown)", "unknown-side-effect"],
    ...["off_target_window", "target_not_front", "target_changed", "no_target_app"].map((c) => ["(error: " + c + ")", "isolation-violation"]),
  ]) {
    const result = parseOfficialActReceipt([command], { result: [command + " " + suffix] });
    assert.equal(result.status, expected);
    assert.deepEqual(result.results, [expected]);
    assert.doesNotMatch(JSON.stringify(result), /ignore/);
  }
  const commands = [command, "press #4"];
  const good = commands.map((line) => line + " (ok)");
  assert.equal(parseOfficialActReceipt(commands, good.join("\n")).status, "executed");
  for (const raw of [null, "disconnected", [], good.slice(1), [...good, ...good], [...good].reverse(),
    ["stale_target", good[1]], [command, good[1]], ["(ok)", good[1]], ["type #2 (ok)", good[1]], { isError: true, result: good }]) {
    assert.equal(parseOfficialActReceipt(commands, raw).status, "unknown-side-effect");
  }
  assert.equal(parseOfficialActReceipt(["press #1"], ["stale_target"]).status, "stale-target");
  assert.equal(parseOfficialActReceipt(commands, [good[0], "press #4 (denied: risk)"]).intervention, "confirmation-denied");
});

test("confirmation, question, takeover and loss of command result are distinct", () => {
  assert.equal(classifyDesktopQaIntervention({ label: "Waiting for you" }), "awaiting-confirmation");
  assert.equal(classifyDesktopQaIntervention({ taskOutcome: "needs_input" }), "needs-input");
  assert.equal(classifyDesktopQaIntervention({ actStatus: "unknown-side-effect" }), "command-result-unknown");
  assert.equal(classifyDesktopQaIntervention({ actStatus: "isolation-violation" }), "reconciliation-required");
  assert.equal(classifyDesktopQaIntervention({ userTakeover: true }), "user-takeover");
});

test("nullable official Answer shapes keep shared latency and backend, including offline fallback", () => {
  const base = { name: "ready", kind: "predicate", probability: 0.99, score: null, choice: null,
    probabilities: null, latency_ms: 502.1, confidence: null, backend: "openai:gpt-6-luna" };
  const answers = [base, { ...base, name: "count", kind: "score", probability: null, score: 2.4 },
    { ...base, name: "option", kind: "choice", probability: null, choice: "A", probabilities: { A: 1 }, confidence: 1 }];
  assert.deepEqual(parseOfficialDecisionAnswers({ result: answers }), {
    answers, latencyMs: 502.1, backend: base.backend, independentVisualVerified: true,
  });
  for (const backend of [undefined, "", null, "local", "fake", "unknown"]) {
    const result = parseOfficialDecisionAnswers([{ ...base, backend }]);
    assert.equal(result.independentVisualVerified, false);
    assert.equal(result.backend, backend ?? null);
  }
  assert.equal(parseOfficialDecisionAnswers([{ ...base, backend: "gemini-decision:gemini-decision-2" }]).independentVisualVerified, true);
  assert.equal(parseOfficialDecisionAnswers([base, { ...base, backend: "local" }]).independentVisualVerified, false);
  assert.equal(parseOfficialDecisionAnswers([base, { ...base, latency_ms: 2 }]).latencyMs, null);
  assert.throws(() => parseOfficialDecisionAnswers([{ ...base, probability: 2 }]));
});

test("status RPC is a closed health/summary projection, including the disabled path", () => {
  assert.equal(getDesktopQaStatusRpc.name, "team.desktop_qa_status");
  assert.deepEqual(DesktopQaStatusOutputSchema.parse({ enabled: false }), { enabled: false });
  const axCapabilities = { axTrusted: true, semanticTreeAvailable: true, targetValidated: true, coordinateMappingAvailable: false,
    freefallElementTableAvailable: false, fastExecutionAvailable: false, failureReason: "ax-table-unavailable" };
  const health = {
    checkedAt: 1, ageMs: 0, platform: "darwin", source: "live", installed: true, appVersion: "0.3.0", build: "1",
    freefallRunning: true, brainOnline: true, clientConnected: true, mcpAvailable: true, routeVerified: true,
    mode: "background", screenRecording: "granted", accessibility: "granted", microphone: "denied", talkShortcut: "conflict",
    diagnosticFreshness: "recent", privateBinding: "verified", targetVerified: true, frameAvailable: true,
    configuredPlanner: "inherit", runningPlanner: "ollama:codex/gpt-6.1-terra", configuredDecider: "inherit",
    runningDecider: "openai:gpt-6-luna", decisionBackend: null, geminiConfigured: false, geminiAuthorized: false,
    axCapabilities, axAdapterAvailable: false, blockedReason: null,
  };
  const lock = { state: "idle", queueLength: 0, ownedByCurrentTeam: false, occupiedByOtherWorkspace: false, waitMs: null };
  const metrics = { sampleCount: 0, successRate: null, firstAttemptPassRate: null, p50Ms: null, p95Ms: null,
    lastDurationMs: null, lastFailureReason: null };
  const response = { enabled: true, health, lock, metrics };
  assert.deepEqual(DesktopQaStatusOutputSchema.parse(response), response);
  for (const patch of [{ apiKey: "secret" }, { health: { ...health, screenshot: "jpeg" } },
    { health: { ...health, axAdapterAvailable: true } }, { health: { ...health, decisionBackend: "sk-demo" } },
    { lock: { ...lock, leaseToken: "secret" } }, { metrics: { ...metrics, rawLog: "log" } },
    { metrics: { ...metrics, lastFailureReason: "raw information" } }]) {
    assert.equal(DesktopQaStatusOutputSchema.safeParse({ ...response, ...patch }).success, false);
  }
});
