import { commanderSnapshot, notifications } from "./test-helpers.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import { applyDesktopQaPatch, type DesktopQaSettingsPatch } from "../../shared/desktop-qa-settings.ts";
import { requiredFreefallTools, resolveQaExecutionLane, type evaluateDesktopQaReport } from "../../shared/freefall-qa.ts";
import { DesktopQaStatusOutputSchema } from "../../shared/freefall-contracts.ts";
import { resolveWorkflowBatchFromAxTable, type SemanticPlan } from "../../shared/freefall-workflow.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "../desktop-qa-tool.ts";
import { parseControlReply } from "../freefall-control-probe.ts";
import { FreefallPixelAdapter } from "../freefall-pixel-adapter.ts";
import type { MacAccessibilityReader } from "../macos-ax-reader.ts";
import type { FreefallAxAdapter } from "../freefall-ax-adapter.ts";
import type { FreefallHealthReport } from "../freefall-health.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { WorkflowStore } from "../workflow-store.ts";

// Replay the actual MCP shapes through the tool and daemon timeline. No app, socket or credentials.
const id = 869424282700001;
const task = { task_id: id, title: "fixture", origin: "user", notes: [], state: "queued" };
const target = { channel: "native-freefall" as const, bundleId: "test.fixture", appVersion: "1.0",
  pageSignature: "search", workflowId: "lookup", workflowVersion: 1 };
const scenario = {
  scenarioId: "search", authorizationScope: "private", preconditions: ["empty"], syntheticData: ["fixture"],
  target: { channel: target.channel, bundleId: target.bundleId, appVersion: target.appVersion, privateModeBound: true,
    syntheticMarker: "fixture", appName: "FixtureApp" },
  steps: [{ id: "open", description: "Open once", hasSideEffect: true },
    { id: "read", description: "Show result", hasSideEffect: false }],
  checkpoints: [{ id: "end", description: "result", requiredEvidence: ["found"] }],
  forbiddenActions: ["delete"], stopConditions: ["unexpected dialog"], cleanupSteps: [],
};
const semanticPlan: SemanticPlan = { ...target, assertions: ["found"], preconditions: ["empty"],
  steps: scenario.steps.map(({ id, hasSideEffect }) => ({ id, hasSideEffect, operation: "press",
    semanticLocator: { role: "AXButton", label: id }, expectedState: id, endsBatch: true })) };
const preflight = { ...scenario.target, activeTaskIds: [], unknownPendingCommands: false, mode: "background",
  freefallRunning: true, clientConnected: true, targetBound: true, dryRun: false, frameSeq: 1,
  pageIdentifier: "search", blankFrame: false, fullScreenPrivacy: false, errorLabel: false,
  missingPermissions: ["microphone", "talk-shortcut"] };
const { channel: _channel, appVersion: _version, ...frame } = preflight;
const tools = [...requiredFreefallTools, "freefall_act"];
const discovery = { routes: [{ routeId: "magpie", sessionIdentity: "one", tools }] };
const report = { taskStatus: "done", toolOk: true, postFrameSeq: 4, controlsMatch: true, targetMatches: true,
  assertions: [{ checkpointId: "end", requirement: "found", status: "passed", evidence: "Found fixture", frameSeq: 4 }] };
const submit = { scenario, preflight: frame, capabilities: tools };
type Reply = {
  status: string; reason: string; allowed: boolean; generation: number; leaseToken: string;
  diagnostic?: { traceReason: string; actualProjection?: string };
  intervention: string; canonicalTaskId: string; executionResult: string; lookup: string; batchId: string;
  workflowSaved: boolean; workflowCandidateUsed: boolean; effectiveStrategy: string;
  runTaskDecider: { params: object; fallbackReason: string | null };
  questions: { name: string }[]; freefallRunTaskParams: { text: string; mode: string; decider?: string };
  report: ReturnType<typeof evaluateDesktopQaReport>;
};
type HistoryRequest = { direction: string; limit: number; projection: string; cursor?: { epoch: string; seq: number } };
type Options = {
  policy?: DesktopQaSettingsPatch; health?: Partial<FreefallHealthReport>; receipts?: string[];
  offset?: number; store?: WorkflowStore; staticFrames?: boolean; enabled?: boolean;
  pixel?: "verified" | "moved";
  lifecycle?: "projected" | "canonical";
  refetch?: (request: HistoryRequest) => object;
};
function fixture(t: TestContext, options: Options = {}) {
  const settings = applyDesktopQaPatch(DEFAULT_TEAM_SETTINGS, { enabled: true, ...options.policy });
  let time = 1000;
  let checks = 0;
  let seq = 1;
  const sent: string[] = [];
  const health: FreefallHealthReport = {
    enabled: true, status: "checked", platformUnsupported: false, mode: "background", isDryRun: false,
    installation: { installed: true, appPath: "/fixture", version: "0.3.0", build: "23", bundleId: "ai.freefall.app" },
    control: parseControlReply('{"value":[]}'), privateBinding: "configured", captureMode: "app", privateApp: target.bundleId,
    readiness: { accessibility: true, screenRecording: true, screenFramesSeen: true, formatVersion: 1,
      microphone: "denied", talkShortcutProblem: true, appPath: null, provider: null,
      freshness: "fresh", problems: ["talk-shortcut"], checkedAt: null },
    model: null, provider: null, brainURL: null, configured: { planner: null, decider: null },
    runtime: { planner: null, decider: "openai:gpt-6-luna", source: "process" }, lastDecisionBackend: null,
    keys: { gemini: "not-configured", openai: "saved" }, warnings: ["microphone", "talk-shortcut"], blockers: [],
    ...options.health,
  };
  const adapter: FreefallAxAdapter = {
    async probe() { return { available: true, sameSessionConsistent: true, axAdapterReady: true,
      sameSessionBound: true, tableConsistentOnSubmit: true, targetBound: true,
      routeId: "magpie", sessionIdentity: "one" }; },
    async snapshot() {
      return { sessionId: "one", targetBundleId: target.bundleId, processIdentity: "1:100", windowId: "w",
        tableId: "table" + seq, captureMode: "private", frameSeq: seq, signature: "page" + seq,
        frameSize: { width: 800, height: 600 }, elements: semanticPlan.steps.map((step, i) =>
          ({ ...step.semanticLocator, enabled: true, index: (options.offset ?? 0) + seq * 10 + i + sent.length })) };
    },
    resolve: resolveWorkflowBatchFromAxTable,
    async executeBoundBatch({ lines, isCurrent }) {
      assert.ok(isCurrent());
      sent.push(...lines);
      return { result: lines.map(line => line + " (" + (options.receipts?.shift() ?? "ok") + ")") };
    },
    async waitForState({ delayMs, binding }) {
      time += delayMs;
      seq = binding.frameSeq + 1;
      return { frameSeq: seq, signature: "page" + (options.staticFrames ? binding.frameSeq : seq),
        expectedStateReached: true, targetValid: true, appValid: true, windowValid: true };
    },
  };
  const reader: Pick<MacAccessibilityReader, "readTree"> = { readTree: async ({ bundleId }) => ({
      bundleId, axTrusted: true, semanticTreeAvailable: true, targetValidated: true, freefallElementTableAvailable: false,
      failureReason: null, pid: 1, launchTime: 100, windows: [],
      tree: { bundleId, pid: 1, launchTime: 100, truncated: false, treeVersion: "version",
        window: { windowIdentity: "w", index: 0, title: "fixture", identifier: "window", position: { x: 20, y: 20 }, size: { width: 400, height: 300 } },
        nodes: semanticPlan.steps.map(({ id }, i) => ({ role: "AXButton", title: id, identifier: id, subrole: null,
          description: null, help: null, enabled: true, focused: false, visible: true, overlay: false, ancestorRoles: [],
          siblingIndex: i, position: { x: 60 + i * 40, y: 60 }, size: { width: 20, height: 20 } })),
      },
    }) };
  const lock = new DesktopQaCoordinator({ now: () => time, workflowStore: options.store, isEnabled: () => options.enabled !== false,
    reader: options.pixel ? reader : undefined,
    pixelAdapter: options.pixel ? new FreefallPixelAdapter({ reader, executor: adapter, capture: async () => {
      const expected = { sessionIdentity: "one", windowIdentity: "w", displayIdentity: "display", frameSeq: seq };
      return { expected, processIdentity: "1:100", routeId: "magpie", signature: "page" + seq, context: {
        geometry: { source: "trusted-capture", ...expected },
        isolationVerified: true, windowValidated: true, unobstructed: true,
        targetWindow: { x: options.pixel === "moved" ? 30 : 20, y: 20, width: 400, height: 300 },
        captureRegion: { x: 20, y: 20, widthPt: 400, heightPt: 300 }, jpegSize: { width: 800, height: 600 },
      } };
    } }) : undefined,
    axAdapter: options.pixel ? undefined : options.receipts ? adapter : undefined, health: {
      check: async () => { checks++; return health; }, clearCache() {},
    } });
  t.after(() => lock.dispose());
  const tool = createDesktopQaLockTool(() => settings, "/fixture", lock);
  const agent = { id: "qa", workspaceId: "private-workspace", parentAgentId: "root", provider: "codex",
    title: "QA", background: false, cwd: "/fixture", metadata: {}, labels: {
      [LABEL_KEYS.role]: "qa", [PARENT_AGENT_ID_LABEL]: "root",
    } };
  const entries: object[] = [];
  const timeline = { refetch: async (request: HistoryRequest) => ({
    agentId: agent.id, epoch: "epoch", projection: options.lifecycle ?? "canonical", entries, ...options.refetch?.(request),
  }) };
  const paseo = { agents: { ref: (id: string) => ({ timeline, refresh: async () => ({ agent: id === agent.parentAgentId ? commanderSnapshot(id) : { ...agent, status: "running" } }) }) } } as unknown as HostPaseoApi;
  lock.onAgentTurnBefore("qa", "turn");
  function emitTool(name: string, input: object, output: unknown, failed = false) {
    time += 50;
    const [server, tool] = name.split(".");
    const seq = entries.length * (options.lifecycle === "projected" ? 2 : 1) + 1;
    const item = { name, ...(tool ? { mcp: { server, tool } } : {}), type: "tool_call",
      ...(options.lifecycle ? { callId: "call-" + seq } : {}) };
    if (options.lifecycle === "canonical") {
      entries.push({ seqStart: seq, seqEnd: seq, turnId: "turn", timestamp: new Date(time - 1).toISOString(),
        item: { ...item, status: "running", error: null, detail: { type: "unknown", input, output: null } } });
    }
    entries.push({ seqStart: options.lifecycle === "canonical" ? seq + 1 : seq, seqEnd: options.lifecycle ? seq + 1 : seq,
      turnId: "turn", timestamp: new Date(time).toISOString(),
      item: { ...item, status: failed ? "failed" : "completed", error: null, detail: { type: "unknown", input, output } } });
  }
  function emit(name: string, input: object, output: unknown, failed = false) {
    emitTool("mcp__magpie__freefall__freefall_" + name, input, name === "observe" || failed ? output : { result: output }, failed);
  }
  function observe(seq: number, image: string, label = "") {
    emit("observe", {}, { content: [
      { type: "text", text: JSON.stringify({ result: { seq, label, mode: "background" } }) },
      { type: "image", mimeType: "image/jpeg", data: Buffer.from(image).toString("base64") },
    ] });
  }
  let token = "";
  let questions: Reply["questions"] = [];
  async function call(action: string, args: object = {}) {
    const res = await tool.execute({ action, ...(!["acquire", "device_acquire", "status"].includes(action) ? { leaseToken: token } : {}), ...args },
      { notifications, agent, paseo, signal: new AbortController().signal });
    const reply = res.structuredContent as Reply;
    token = reply.leaseToken ?? token;
    questions = reply.questions ?? questions;
    return reply;
  }
  const acquire = () => call("acquire", { scenarioId: "search" });
  async function plan(replay = false) {
    assert.equal((await acquire()).status, "held");
    emit("tasks", {}, []);
    observe(1, "initial");
    return call("prepare_plan", { scenario, preflight: frame, discovery, workflowTarget: target,
      ...(replay ? {} : { semanticPlan }) });
  }
  async function start() {
    const planned = await plan();
    assert.equal(planned.effectiveStrategy, "explore", JSON.stringify(planned));
    const issued = await call("prepare_submit", submit);
    assert.equal(issued.status, "prepared");
    assert.equal(issued.freefallRunTaskParams.mode, "background");
    emit("run_task", issued.freefallRunTaskParams, task);
    const bound = await call("bind_task", { taskId: String(id) });
    assert.equal(bound.canonicalTaskId, String(id));
    return { issued, planned, bound };
  }
  function status(outcome: string | null | undefined, state = "done") {
    emit("task_status", { id }, { ...task, state, ...(outcome === undefined ? {} : { outcome }) });
    return call("sync_task");
  }
  async function visual(backend = "openai:gpt-6-luna", image = "changed", questionFields: object = {}, decisionFields: object = {}) {
    await call("prepare_verification");
    observe(3, image);
    emit("decide", { questions: questions.map(q => ({ ...q, ...questionFields })), ...decisionFields },
      questions.map(({ name }) => ({ name, kind: "predicate",
      probability: name === "unexpected_error" ? .01 : .99, latency_ms: 45, backend,
      score: null, choice: null, probabilities: null, confidence: null })));
    observe(4, image);
  }
  async function batch() {
    emit("tasks", {}, []);
    observe(seq, "page" + seq);
    const issued = await call("prepare_batch", { preflight: { ...frame, frameSeq: seq } });
    if (!issued.batchId) return issued;
    return call("record_batch", { batchId: issued.batchId });
  }
  return { lock, call, emit, emitTool, observe, acquire, plan, start, status, visual, batch, sent, health,
    checks: () => checks, now: () => time, advance: (ms: number) => { time += ms; } };
}

function noPass(reply: Reply) {
  assert.notEqual(reply.report.status, "passed");
  assert.equal(reply.report.scores["native-freefall"].passed, 0);
}

function codexTimeline(t: TestContext, server: "magpie" | "freefall", privateApp = "FixtureApp", lifecycle?: Options["lifecycle"]) {
  const f = fixture(t, { health: { privateApp }, lifecycle });
  const prefix = server === "magpie" ? "magpie.freefall__freefall_" : "freefall.freefall_";
  const bundleId = "ai.freefall.fixture";
  const request = { scenario: { ...scenario, target: { ...scenario.target, bundleId } },
    preflight: { ...frame, bundleId, frameSeq: 9 } };
  const text = (value: unknown) => ({ type: "text", text: JSON.stringify(value) });
  function observe(seq: number, marker = true, tool = prefix + "observe") {
    const content = [text({ seq, label: "Listening", mode: "background", tasks: [] })];
    if (marker) content.push({ type: "text", text: "[image]" });
    f.emitTool(tool, {}, { content, structuredContent: null, _meta: null });
  }
  async function plan(marker = true, tool?: string) {
    assert.equal((await f.acquire()).status, "held");
    const completed = { ...task, state: "done", outcome: "completed" };
    f.emitTool(prefix + "tasks", {}, server === "magpie" ? { structuredContent: { result: [] } } :
      { content: [text({ ...completed, task_id: 1 }), text({ ...completed, task_id: 2 })] });
    observe(9, marker, tool);
    return f.call("prepare_plan", { ...request, discovery: { routes: [{ routeId: server, sessionIdentity: "one", tools }] } });
  }
  async function verify(backend = "openai:gpt-6-luna", before = 10, after = 11, marker = true) {
    assert.equal((await plan()).effectiveStrategy, "explore");
    const issued = await f.call("prepare_submit", { ...request, capabilities: tools });
    assert.equal(issued.status, "prepared");
    const params = lifecycle ? { ...issued.freefallRunTaskParams, decider: null, provider: null } : issued.freefallRunTaskParams;
    f.emitTool(prefix + "run_task", params, { structuredContent: { result: task } });
    assert.equal((await f.call("bind_task", { taskId: String(id) })).canonicalTaskId, String(id));
    f.emitTool(prefix + "task_status", { id }, { structuredContent: { result: { ...task, state: "done", outcome: "completed" } } });
    assert.equal((await f.call("sync_task")).executionResult, "completed");
    assert.equal((await f.call("prepare_verification")).allowed, true);
    observe(before);
    const questions = lifecycle ? issued.questions.map(q => ({ ...q, options: null, levels: null })) : issued.questions;
    const answers = questions.map(({ name }) => ({ name, kind: "predicate", backend, latency_ms: 45,
      probability: name === "unexpected_error" ? .01 : .99, choice: null, probabilities: null, score: null, confidence: null }));
    f.emitTool(prefix + "decide", { questions }, server === "magpie" ?
      { content: [text("summary")], structuredContent: { result: answers }, _meta: null } :
      { content: answers.map(text), structuredContent: null });
    observe(after, marker);
    const result = await f.call("verify", { report: { ...report, postFrameSeq: after,
      assertions: [{ ...report.assertions[0], frameSeq: after }] } });
    const released = await f.call("release");
    assert.equal(released.status, "released");
    assert.deepEqual(released.report, result.report);
    return result;
  }
  return { plan, verify };
}

test("Paseo Codex dotted Magpie and direct calls verify redacted frames with fresh seq and Luna answers", async t => {
  for (const server of ["magpie", "freefall"] as const) {
    const result = await codexTimeline(t, server).verify();
    assert.partialDeepStrictEqual(result.report, { status: "passed", independentVisualVerified: true,
      metrics: { decisionBackend: { value: "openai:gpt-6-luna" }, operationToVisibleMs: { source: "plugin" } } });
  }
});

test("Codex nullable defaults verify end to end on merged projected calls and canonical running/completed pairs", async t => {
  for (const lifecycle of ["projected", "canonical"] as const) {
    const result = await codexTimeline(t, "magpie", "FixtureApp", lifecycle).verify();
    assert.partialDeepStrictEqual(result.report, { status: "passed", taskId: id, independentVisualVerified: true,
      metrics: { mcpCalls: { value: 7 }, decisionBackend: { value: "openai:gpt-6-luna" } } });
  }
});

test("Run binding accepts only the issued task with nullable optional defaults", async t => {
  for (const [extra, accepted] of [
    [{ provider: "other" }, false], [{ decider: "openai:gpt-6-luna" }, false], [{ unknown: null }, false],
    [{ text: "other" }, false], [{ mode: "drive" }, false], [{ provider: undefined, decider: undefined }, true],
  ] as const) {
    const f = fixture(t);
    await f.plan();
    const issued = await f.call("prepare_submit", submit);
    f.emit("run_task", { ...issued.freefallRunTaskParams, ...extra }, task);
    const bound = await f.call("bind_task", { taskId: id });
    if (accepted) assert.equal(bound.canonicalTaskId, String(id));
    else assert.partialDeepStrictEqual(bound, { status: "blocked", reason: "reconciliation-required" });
  }
  const f = fixture(t, { policy: { decider: "openai:gpt-6-luna" } });
  await f.plan();
  const issued = await f.call("prepare_submit", submit);
  assert.equal(issued.freefallRunTaskParams.decider, "openai:gpt-6-luna");
  f.emit("run_task", { ...issued.freefallRunTaskParams, decider: null }, task);
  assert.equal((await f.call("bind_task", { taskId: id })).status, "blocked");
});

test("Decision input only permits nullable options and levels on unchanged predicate questions", async t => {
  for (const [question, outer, accepted] of [
    [{ options: ["yes"] }, {}, false], [{ levels: 2 }, {}, false], [{ unknown: null }, {}, false],
    [{ instructions: "different" }, {}, false], [{}, { extra: null }, false], [{}, { questions: [null, null] }, false],
    [{ options: undefined, levels: undefined }, {}, true],
  ] as const) {
    const f = fixture(t);
    await f.start();
    await f.status("completed");
    await f.visual(undefined, undefined, question, outer);
    const result = await f.call("verify", { report });
    if (accepted) assert.equal(result.report.status, "passed");
    else noPass(result);
  }
});

test("Codex rejects missing images, script outputs, mismatched private apps, stale frames and local decisions", async t => {
  assert.equal((await codexTimeline(t, "magpie").plan(false)).reason, "route-unverified");
  assert.equal((await codexTimeline(t, "magpie").plan(true, "magpie.run_code")).reason, "route-unverified");
  assert.equal((await codexTimeline(t, "magpie", "OtherApp").plan()).reason, "target-mismatch");
  noPass(await codexTimeline(t, "magpie").verify(undefined, 10, 11, false));
  noPass(await codexTimeline(t, "magpie").verify(undefined, 9, 11));
  noPass(await codexTimeline(t, "magpie").verify(undefined, 12, 11));
  noPass(await codexTimeline(t, "magpie").verify("local"));
});

// Model a daemon without wholeTurnTimeline. A one-entry tail only sees the lock tool itself.
function canonicalHost(t: TestContext, pageFields?: Options["refetch"]) {
  const entries: object[] = [];
  const requests: HistoryRequest[] = [];
  const f = fixture(t, { refetch(request) {
    requests.push(request);
    const end = request.cursor ? request.cursor.seq - 1 : entries.length;
    const start = Math.max(0, end - request.limit);
    return { entries: entries.slice(start, end), hasOlder: start > 0, startCursor: { seq: start + 1, epoch: "epoch" },
      ...pageFields?.(request) };
  } });
  function add(item: object, turnId?: string, timestamp: string | number = f.now()) {
    entries.push({ seqEnd: entries.length + 1, ...(turnId ? { turnId } : {}), timestamp, item });
  }
  const tool = (name: string, input: unknown, output: unknown) =>
    ({ type: "tool_call", status: "completed", name, detail: { type: "unknown", input, output } });
  const acquire = (leaseToken: string) => tool("paseo.team_desktop_qa_lock", { action: "acquire" }, {
    content: [{ type: "text", text: JSON.stringify({ status: "held", leaseToken }) }], structuredContent: null,
  });
  const tasks = tool("magpie.freefall__freefall_tasks", {}, { content: [], structuredContent: { result: [] } });
  const observe = (image: object | null = { type: "text", text: "[image]" }, label = "Listening") =>
    tool("magpie.freefall__freefall_observe", {}, { content: [
      { type: "text", text: JSON.stringify({ seq: 33, label, mode: "background", tasks: [] }) }, ...(image ? [image] : []),
    ], structuredContent: null });
  const plan = (frameSeq = 33) => f.call("prepare_plan", { scenario, preflight: { ...frame, frameSeq }, discovery });
  return { f, add, acquire, requests, tasks, observe, plan };
}

test("Codex canonical tail sees tasks and frame 33 behind the running lock and pages back in a large turn", async t => {
  for (const filler of [0, 201]) {
    const h = canonicalHost(t);
    const { leaseToken } = await h.f.acquire();
    h.add(h.acquire(leaseToken), "turn");
    h.add(h.tasks);
    for (let i = 0; i < filler; i++) h.add({ type: "assistant_message", text: "ignored" }, undefined, "no timestamp");
    h.add(h.observe());
    h.add({ type: "tool_call", name: "paseo.team_desktop_qa_lock", status: "running" });
    assert.equal((await h.plan()).status, "planned");
    assert.deepEqual(h.requests[0], { direction: "tail", limit: 200, projection: "canonical" });
    assert.equal(h.requests.length, filler ? 2 : 1);
    if (filler) assert.equal(h.requests[1].direction, "before");
  }
});

test("Before pages follow the daemon projection and reject projection or epoch changes and incomplete history", async t => {
  for (const [changes, reason] of [
    [{}, null], [{ projection: "canonical" }, "projection-mismatch"], [{ epoch: "changed" }, "epoch-mismatch"],
    [{ gap: true }, "incomplete-page"], [{ staleCursor: true }, "incomplete-page"],
  ] as const) {
    const h = canonicalHost(t, request => ({ projection: "projected", ...(request.direction === "before" ? changes : {}) }));
    const { leaseToken } = await h.f.acquire();
    h.add(h.acquire(leaseToken), "turn");
    h.add(h.tasks);
    for (let i = 0; i < 200; i++) h.add({ type: "reasoning", text: "ignored" });
    h.add(h.observe());
    const result = await h.plan();
    assert.deepEqual(h.requests, [
      { direction: "tail", limit: 200, projection: "canonical" },
      { direction: "before", limit: 200, projection: "projected", cursor: { epoch: "epoch", seq: 4 } },
    ]);
    if (!reason) assert.equal(result.status, "planned");
    else assert.partialDeepStrictEqual(result, { status: "blocked", reason: "route-unverified",
      diagnostic: { traceReason: reason, actualProjection: reason === "projection-mismatch" ? "canonical" : "projected" } });
  }
});

test("Only the latest official call state within this turn counts and anonymous calls stay separate", async t => {
  for (const states of [["running"], ["completed", "running"], ["running", "completed"]] as const) {
    const h = canonicalHost(t);
    await h.f.acquire();
    h.add(h.tasks, "turn");
    for (const status of states) h.add({ ...h.observe(), status, callId: "obs" });
    h.add({ ...h.observe(), callId: "obs" }, "different");
    const result = await h.plan();
    if (states.at(-1) === "completed") assert.equal(result.status, "planned");
    else assert.partialDeepStrictEqual(result, { status: "blocked", reason: "route-unverified",
      diagnostic: { traceReason: "running-freefall-call", actualProjection: "canonical", freefallCallCount: 2 } });
  }
  for (const callId of [undefined, "", "obs"]) {
    const h = canonicalHost(t);
    await h.f.acquire();
    h.add(h.tasks, "turn");
    h.add({ ...h.observe(), status: "running", callId });
    h.add({ ...h.observe(), callId, name: callId ? "magpie.run_code" : h.observe().name });
    h.add(h.observe());
    assert.equal((await h.plan()).diagnostic?.traceReason, "running-freefall-call");
  }
});

test("Untagged turns use a matching acquire or latest user message, nullable zero-arg inputs and redacted MCP images", async t => {
  for (const server of ["magpie", "freefall"]) {
    const h = canonicalHost(t);
    const { leaseToken } = await h.f.acquire();
    h.add({ ...h.tasks, status: "running" });
    h.add(server === "magpie" ? h.acquire(leaseToken) : { type: "user_message", text: "start" });
    const mcp = (tool: string) => ({ server, tool: (server === "magpie" ? "freefall__" : "") + "freefall_" + tool });
    h.add({ ...h.tasks, name: "MCP", mcp: mcp("tasks"), detail: { ...h.tasks.detail, input: undefined } });
    const observed = h.observe({ type: "image" });
    h.add({ ...observed, name: "MCP", mcp: mcp("observe"), detail: { ...observed.detail, input: null } });
    assert.equal((await h.plan()).status, "planned");
  }
});

test("No previous-turn frames, misleading lease text or script calls can anchor the current turn", async t => {
  for (const source of ["foreign", "mixed", "user", "lease", "wrong-token", "assistant", "script"]) {
    const h = canonicalHost(t);
    const { leaseToken } = await h.f.acquire();
    if (source === "mixed") h.add(h.acquire(leaseToken), "turn");
    if (source === "wrong-token") h.add(h.acquire("not-current"));
    if (source === "assistant") h.add({ type: "assistant_message", text: JSON.stringify(h.acquire(leaseToken)) });
    if (source === "script") h.add({ ...h.acquire(leaseToken), name: "magpie.run_code" });
    const foreign = source === "foreign" || source === "mixed" ? "old-turn" : undefined;
    h.add(h.tasks, foreign);
    h.add(h.observe(), foreign);
    if (source === "user") h.add({ type: "user_message", text: "new" });
    if (source === "lease") h.add(h.acquire(leaseToken));
    const result = await h.plan();
    assert.equal(result.reason, "route-unverified", source);
    assert.equal(result.diagnostic?.traceReason, ["user", "lease", "mixed"].includes(source) ? "no-freefall-calls" : "no-matching-turn");
  }
});

test("Missing turn tags only inherit the current turn within its contiguous segment", async t => {
  const h = canonicalHost(t);
  const { leaseToken } = await h.f.acquire();
  h.add({ ...h.tasks, status: "running" }, "previous");
  h.add(h.acquire(leaseToken), "turn");
  h.add(h.tasks);
  h.add(h.observe());
  h.add({ type: "user_message", text: "another turn" }, "other");
  h.add({ ...h.observe(), status: "running" });
  assert.equal((await h.plan()).status, "planned");
});

test("Route diagnostics expose only counts, known names and safe frame numbers in replies and daemon warnings", async t => {
  const warnings: string[][] = [];
  t.mock.method(console, "warn", (...args: string[]) => warnings.push(args));
  const h = canonicalHost(t);
  const { leaseToken } = await h.f.acquire();
  h.add(h.acquire(leaseToken), "turn");
  h.add({ type: "user_message", text: "private prompt" }, "turn");
  h.add(h.tasks);
  const data = Buffer.from("private screenshot").toString("base64");
  h.add(h.observe({ type: "image", data }, "private label"));
  const result = await h.plan(49);
  assert.deepEqual(result, { status: "blocked", reason: "route-unverified", diagnostic: {
    traceReason: "frame-seq-mismatch", actualProjection: "canonical", entryCount: 4, matchedEntryCount: 4, turnIdPresentCount: 2,
    freefallCallCount: 2, lastCallName: "freefall_observe", lastFrameSeq: 33, expectedFrameSeq: 49,
  } });
  assert.deepEqual(warnings, [["[paseo-team-manager] desktop_qa route-unverified", JSON.stringify(result.diagnostic)]]);
  for (const value of ["private", leaseToken, data]) assert.ok(!JSON.stringify([result, warnings]).includes(value));
  h.add(h.observe(null));
  assert.equal((await h.plan()).diagnostic?.traceReason, "observe-missing-image");
  h.add(h.observe({ type: "image", data: "not base64!" }));
  assert.equal((await h.plan()).diagnostic?.traceReason, "observe-missing-image");
  h.add({ ...h.observe(), name: "magpie.run_code", mcp: { server: "magpie", tool: "freefall__freefall_observe" } });
  assert.equal((await h.plan()).diagnostic?.traceReason, "observe-missing-image");
  h.add({ ...h.observe(), status: "running" });
  assert.equal((await h.plan()).diagnostic?.traceReason, "running-freefall-call");
});

test("Daemon identity and projection diagnostics never echo unknown projection strings or errors", async t => {
  const warnings: string[][] = [];
  t.mock.method(console, "warn", (...args: string[]) => warnings.push(args));
  for (const [reason, page, actualProjection] of [
    ["empty-entries", {}, "canonical"], ["empty-entries", { projection: "projected" }, "projected"],
    ["missing-epoch", { epoch: "" }, "canonical"], ["agent-id-mismatch", { agentId: "other", projection: "projected" }, "projected"],
    ["unsupported-projection", { projection: "sensitive unknown projection" }, "other"],
    ["unsupported-projection", { projection: undefined }, "missing"], ["refetch-failed", null, undefined],
  ] as const) {
    const f = fixture(t, { refetch() {
      if (!page) throw new Error("sensitive daemon message");
      return page;
    } });
    await f.acquire();
    const result = await f.call("prepare_plan", { scenario, preflight: frame, discovery });
    assert.equal(result.reason, "route-unverified");
    assert.equal(result.diagnostic?.traceReason, reason);
    assert.equal(result.diagnostic?.actualProjection, actualProjection);
    assert.equal(warnings.at(-1)?.[1], JSON.stringify(result.diagnostic));
    assert.doesNotMatch(JSON.stringify([result, warnings]), /sensitive/);
  }
});

test("01 v0.3.0 background task, opaque wide ID, completed and independent Luna evidence", async t => {
  const f = fixture(t);
  const { bound } = await f.start();
  assert.equal(bound.executionResult, "unknown");
  assert.equal((await f.call("bind_task", { taskId: id })).status, "held");
  assert.equal((await f.call("bind_task", { taskId: id + 1 })).status, "blocked");
  assert.equal((await f.status(null, "active")).status, "observed");
  assert.equal((await f.status("completed")).executionResult, "completed");
  await f.visual();
  const result = await f.call("verify", { report });
  assert.partialDeepStrictEqual(result.report, { status: "passed", taskId: id, independentVisualVerified: true,
    metrics: { decisionLatencyMs: { value: 45 }, decisionBackend: { value: "openai:gpt-6-luna" },
      executionStrategy: { value: "explore" }, plannerTurns: { source: "unavailable" } } });
  assert.deepEqual((await f.call("release")).report, result.report);
  const status = DesktopQaStatusOutputSchema.parse(await f.lock.getManagementStatus());
  assert.partialDeepStrictEqual(status, { enabled: true, metrics: { sampleCount: 1, successRate: 1 } });
  assert.doesNotMatch(JSON.stringify(status), /private-workspace|test.fixture|leaseToken|base64|869424282700001/);
});

test("02 v0.2.0 missing outcome requires task list and independent verification", async t => {
  for (const proof of [false, true]) {
    const f = fixture(t);
    await f.start();
    f.emit("tasks", {}, [{ ...task, state: "done" }]);
    if (proof) await f.visual();
    const result = await f.call("verify", { report });
    assert.equal(result.report.taskOutcome, "missing");
    if (proof) assert.equal(result.report.status, "passed");
    else noPass(result);
    assert.partialDeepStrictEqual(await f.lock.getManagementStatus(), { metrics: {
      successRate: Number(proof), firstAttemptPassRate: Number(proof), lastTaskOutcome: "missing",
    } });
  }
});

test("03 completed or forged done cannot bypass frame and business checks through verify or release", async t => {
  for (const action of ["verify", "release"]) for (const withVisual of [true, false]) {
    const f = fixture(t);
    await f.start();
    await f.status("completed");
    if (withVisual) await f.visual();
    for (const field of ["runState", "taskOutcome", "actStatus", "lunaVerification"]) {
      assert.equal((await f.call(action, { report: { ...report, [field]: "completed" } })).reason, "invalid-input");
    }
    noPass(await f.call(action, { report: withVisual ? { ...report, assertions: [] } : report }));
  }
  const f = fixture(t);
  await f.acquire();
  for (const missing of ["freefallRunning","targetBound","dryRun","clientConnected"]) {
    f.emit("tasks", {}, []);
    f.observe(1, "initial");
    assert.equal((await f.call("prepare_submit", { ...submit, preflight: { ...frame, [missing]: undefined } })).status, "blocked");
  }
  assert.equal((await f.call("prepare_submit", { ...submit, preflight: { ...frame, dryRun: true } })).status, "blocked");
  assert.equal((await f.call("prepare_submit", submit)).status, "prepared");
  noPass(await f.call("release", { report }));
  for (const change of [{ isDryRun: true }, { privateApp: "different.app" }, { control: parseControlReply("") }]) {
    const drift = fixture(t);
    await drift.start();
    await drift.status("completed");
    await drift.visual();
    Object.assign(drift.health, change);
    const result = await drift.call("release", { report });
    noPass(result);
    assert.equal(result.report.intervention, "reconciliation-required");
  }
  const stale = fixture(t);
  await stale.start();
  await stale.status("completed");
  await stale.visual();
  stale.advance(30_001);
  noPass(await stale.call("verify", { report }));
});

test("04 needs_input freezes retries and stays sticky across later completion", async t => {
  const f = fixture(t);
  await f.start();
  assert.equal((await f.status("needs_input")).reason, "needs-input");
  assert.equal((await f.call("prepare_submit", submit)).status, "blocked");
  await f.status("completed");
  await f.visual();
  const result = await f.call("verify", { report });
  noPass(result);
  assert.equal(result.report.intervention, "needs-input");
});

test("05 stopped and contradictory outcome cannot score", async t => {
  for (const state of ["stopped", "done"]) {
    const f = fixture(t);
    await f.start();
    assert.equal((await f.status("stopped", state)).status, "blocked");
    await f.visual();
    noPass(await f.call("release", { report }));
  }
});

test("06 unknown task after restart forces reconciliation and prevents resubmission", async t => {
  const f = fixture(t);
  await f.start();
  f.emit("task_status", { id }, { isError: true, content: [{ type: "text", text: "unknown task: not started in this app session" }] }, true);
  assert.partialDeepStrictEqual(await f.call("sync_task"), { reason: "reconciliation-required", lookup: "unknown-task", canResubmit: false });
  assert.equal((await f.call("prepare_submit", submit)).status, "blocked");
  noPass(await f.call("release", { report }));
});

test("07 ok and a static heartbeat cannot prove an expected change", async t => {
  const f = fixture(t, { receipts: [], policy: { strategy: "fast" }, staticFrames: true });
  assert.equal((await f.plan()).effectiveStrategy, "fast");
  assert.equal((await f.batch()).reason, "settle-timeout");
  assert.equal((await f.batch()).status, "blocked");
  const g = fixture(t);
  await g.start();
  await g.status("completed");
  await g.visual(undefined, "initial");
  noPass(await g.call("verify", { report }));
});

test("08 stale_target relocates only the safe suffix once, never an executed or uncertain side effect", async t => {
  const f = fixture(t, { receipts: ["ok", "error: stale_target", "error: stale_target"], policy: { strategy: "fast" } });
  await f.plan();
  assert.equal((await f.batch()).status, "next-batch");
  assert.partialDeepStrictEqual(await f.batch(), { status: "relocate", remaining: ["read"] });
  assert.partialDeepStrictEqual(await f.batch(), { status: "fallback", remaining: ["read"] });
  assert.deepEqual(f.sent, ["press #10","press #22","press #23"]);
  assert.doesNotMatch((await f.call("prepare_submit", { ...submit, preflight: { ...frame, frameSeq: 2 } })).freefallRunTaskParams.text, /Open once/);
  for (const error of ["error: stale_target", "error: no acknowledgement"]) {
    const g = fixture(t, { receipts: [error], policy: { strategy: "fast" } });
    await g.plan();
    assert.equal((await g.batch()).status, "blocked");
    assert.equal((await g.batch()).status, "blocked");
    assert.equal(g.sent.length, 1);
  }
});

test("09 verified workflow is saved semantically, rebound to new controls, and still subject to confirmation", async t => {
  const directory = await mkdtemp(join(tmpdir(), "v030-fixture-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const store = new WorkflowStore({ directory });
  const f = fixture(t, { store });
  await f.start();
  f.observe(2, "opened");
  await f.status("completed");
  await f.visual();
  const evidence = semanticPlan.steps.map(({ id, expectedState }, i) => ({ id, expectedState, observed: true, frameSeq: i + 2 }));
  const unsafe = { ...semanticPlan, steps: [{ ...semanticPlan.steps[0], semanticLocator: { role: "AXSecureTextField", label: "password" } }] };
  assert.equal((await f.call("verify", { report, semanticPlan: unsafe })).reason, "invalid-input");
  assert.equal((await f.call("verify", { report, stepEvidence: evidence })).workflowSaved, true);
  for (const offset of [20, 40]) {
    const g = fixture(t, { store, offset, receipts: ["denied: Return (not confirmed)"] });
    assert.equal((await g.plan(true)).workflowCandidateUsed, true);
    assert.equal((await g.batch()).reason, "confirmation-denied");
    assert.deepEqual(g.sent, ["press #" + (10 + offset)]);
  }
  const saved = await readFile(join(directory, "v3", "workflows.v1.json"), "utf8");
  assert.doesNotMatch(saved, /#\d|password|securetext|private-workspace|task_id/i);
  assert.equal(JSON.parse(saved)[0].schemaVersion, 3);
  for (const pixel of ["verified", "moved"] as const) {
    const replay = fixture(t, { store, pixel, receipts: [] });
    const selected = await replay.plan(true);
    assert.equal(selected.workflowCandidateUsed, pixel === "verified", JSON.stringify(selected));
    if (pixel === "moved") {
      assert.partialDeepStrictEqual(selected, { effectiveStrategy: "explore", axFailureReason: "mapping-unverified" });
      assert.equal((await replay.batch()).status, "blocked");
      assert.deepEqual(replay.sent, []);
    } else {
      assert.equal((await replay.batch()).status, "next-batch");
      assert.deepEqual(replay.sent, ["click 100 100"]);
      assert.partialDeepStrictEqual(await replay.lock.getManagementStatus(), { health: {
        axAdapterAvailable: false, axCapabilities: { freefallElementTableAvailable: false, coordinateMappingAvailable: true },
      } });
    }
  }
});

test("10 verification timeout and local fallback stay independent of risk and settle timeouts", async t => {
  const f = fixture(t);
  await f.start();
  await f.status("completed");
  const permit = await f.call("prepare_verification");
  f.emit("decide", { questions: permit.questions }, "timeout", true);
  await f.call("sync_task");
  f.advance(1500);
  await f.visual("local");
  const result = await f.call("verify", { report });
  noPass(result);
  assert.partialDeepStrictEqual(result.report.metrics, { decisionTimeouts: { value: 1 }, riskTimeouts: { value: null, source: "unavailable" },
    decisionBackend: { value: "local" } });
  assert.ok(result.report.metrics!.fallbackCount.value! >= 1);
});

test("11 unconfigured Gemini falls back to inheritance and Luna remains usable", async t => {
  const f = fixture(t, { policy: { decider: "gemini:gemini-decision-2" } });
  const { issued, planned } = await f.start();
  for (const reply of [planned, issued]) assert.deepEqual(reply.runTaskDecider, { params: {}, fallbackReason: "gemini-not-configured" });
  assert.ok(!("decider" in issued.freefallRunTaskParams));
  await f.status("completed");
  await f.visual();
  assert.equal((await f.call("verify", { report })).report.status, "passed");
});

test("12 microphone and talk-shortcut warnings allow desktop verification, disabled status performs no probes", async t => {
  const disabled = fixture(t, { enabled: false });
  assert.deepEqual(await disabled.lock.getManagementStatus(), { enabled: false });
  assert.equal(disabled.checks(), 0);
  const f = fixture(t);
  await f.start();
  assert.partialDeepStrictEqual(await f.lock.getManagementStatus(), { health: {
    microphone: "denied", talkShortcut: "conflict", axAdapterAvailable: false, targetVerified: true,
  } });
  await f.status("completed");
  await f.visual();
  assert.equal((await f.call("release", { report })).report.status, "passed");
});

const applicant = (ownerAgentId: string) => ({ ownerAgentId, turnId: "turn", workspaceId: ownerAgentId,
  parentAgentId: ownerAgentId, scenarioId: "search" });

test("13 cross-workspace FIFO, anonymous occupancy and abnormal reclamation", async t => {
  const { lock } = fixture(t);
  for (const owner of ["private-holder", "second", "third"]) {
    lock.onAgentTurnBefore(owner, "turn");
    lock.acquire(applicant(owner));
  }
  const status = await lock.getManagementStatus("second");
  assert.partialDeepStrictEqual(status, { lock: { occupiedByOtherWorkspace: true, queueLength: 2 } });
  assert.doesNotMatch(JSON.stringify(status), /private-holder|leaseToken|second|third/);
  lock.onAgentEnded("private-holder");
  assert.equal(lock.status("second").status, "held");
  assert.equal(lock.status("third").status, "queued");
  lock.onAgentTurnAfter("second", "turn");
  assert.equal(lock.status("third").status, "held");
});

test("14 independent Web, iOS, Android and desktop lanes run concurrently with single-device exclusion", async t => {
  const { lock, call } = fixture(t);
  const ios = { kind: "ios-simulator" as const, deviceId: "12345678-abcd-abcd-abcd-123456789012" };
  const android = { kind: "android-emulator" as const, deviceId: "emulator-5554" };
  assert.equal(resolveQaExecutionLane("web-browser", "darwin").requiresDesktopLock, false);
  for (const id of ["desktop", "ios", "android", "both"]) lock.onAgentTurnBefore(id, "turn");
  assert.equal(lock.acquire(applicant("desktop")).status, "held");
  assert.equal(lock.deviceAcquire("ios", "turn", ios).status, "held");
  assert.equal(lock.deviceAcquire("android", "turn", android).status, "held");
  const acquire = { channel: "ios-simulator-device", deviceId: ios.deviceId.toUpperCase() };
  assert.equal((await call("device_acquire", acquire)).status, "queued");
  lock.onAgentEnded("ios");
  assert.equal((await call("device_acquire", acquire)).status, "recovering");
  assert.equal((await call("device_acquire", { ...acquire, idleConfirmed: true })).status, "held");
  lock.onAgentEnded("desktop");
  assert.equal(lock.acquire({ ...applicant("both"), deviceResource: ios }).status, "queued");
  assert.equal((await call("device_release")).status, "released");
  assert.equal(lock.status("both").status, "held");
  lock.dispose();
  assert.equal(lock.getProtectedAgentIds().size, 0);
});

test("15 check_stop needs a fresh sole task, takeover freezes cancellation and recovery requires idle proof", async t => {
  const f = fixture(t);
  const { bound } = await f.start();
  f.emit("tasks", {}, [{ ...task, state: "active", outcome: null }]);
  const observedTasks = { generation: bound.generation, turnId: "turn", scenarioId: "search", activeTaskIds: [id],
    unknownPendingCommands: false, observedAtMs: f.now() };
  assert.equal((await f.call("check_stop", { observedTasks })).allowed, true);
  assert.equal((await f.call("check_stop", { observedTasks })).allowed, false);
  assert.equal((await f.call("check_stop", { observedTasks, userTakeover: true })).allowed, false);
  assert.equal((await f.call("status")).intervention, "user-takeover");
  f.lock.onAgentEnded("qa");
  f.lock.onAgentTurnBefore("next", "turn");
  assert.partialDeepStrictEqual(f.lock.acquire(applicant("next")), { status: "held", recovery: "recovering" });
});

test("16 denied, refused, skipped, simulated, Private Drive and waiting signals never trigger automatic approval", async t => {
  for (const [receipt, reason] of [
    ["denied: Return (not confirmed)", "confirmation-denied"], ["refused: background mode", "refused"],
    ["skipped: interrupted", "skipped"], ["ok, simulated", "simulated"], ["error: target_changed","isolation-violation"],
  ]) {
    const f = fixture(t, { receipts: [receipt], policy: { strategy: "fast" } });
    await f.plan();
    assert.equal((await f.batch()).reason, reason);
    assert.equal((await f.batch()).status, "blocked");
    assert.equal((await f.call("prepare_submit", submit)).status, "blocked");
    noPass(await f.call("release", { report }));
    assert.equal(f.sent.length, 1);
  }
  const f = fixture(t);
  await f.acquire();
  f.emit("tasks", {}, []);
  f.observe(1, "initial", "Waiting for you");
  assert.equal((await f.call("prepare_submit", submit)).reason, "awaiting-confirmation");
});
