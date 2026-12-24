import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkflowStep } from "../../shared/freefall-workflow.ts";
import { FreefallPixelAdapter, type PixelCapture } from "../freefall-pixel-adapter.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import { DEFAULT_DESKTOP_QA_SETTINGS } from "../../shared/desktop-qa-settings.ts";
import type { AxControl, AxReadResult } from "../macos-ax-reader.ts";

const target = { workflowId: "browse", workflowVersion: 1, bundleId: "test.fixture", channel: "native-freefall" as const,
  appVersion: "1", pageSignature: "items" };
const scroll: WorkflowStep = { id: "scroll", semanticLocator: { role: "AXScrollArea", axIdentifier: "list" },
  operation: "scroll", expectedState: "more", direction: "down", maxScrollSteps: 2, hasSideEffect: false };
const signal = new AbortController().signal;

function fixture() {
  const expected = { sessionIdentity: "one", windowIdentity: "w", displayIdentity: "d", frameSeq: 7 };
  const bounds = { position: { x: 50, y: 25 }, size: { width: 400, height: 300 } };
  const capture: PixelCapture = { routeId: "route", signature: "items", processIdentity: "4:100", expected,
    context: { geometry: { ...expected, source: "trusted-capture" }, targetWindow: { ...bounds.position, ...bounds.size },
      captureRegion: { ...bounds.position, widthPt: 400, heightPt: 300 }, jpegSize: { width: 800, height: 600 },
      isolationVerified: true, windowValidated: true, unobstructed: true } };
  const control = { role: "AXScrollArea", title: null, identifier: "list", subrole: null, description: null,
    help: null, enabled: true, focused: false, visible: true, overlay: false, ancestorRoles: [], siblingIndex: 0,
    position: { x: 100, y: 75 }, size: { width: 100, height: 100 },
    scrollable: true, scrollPosition: 0, hasVerticalScrollBar: true };
  const app = { bundleId: target.bundleId, pid: 4, launchTime: 100 };
  const read: AxReadResult = { ...app, axTrusted: true, semanticTreeAvailable: true, targetValidated: true,
    freefallElementTableAvailable: false, failureReason: null, windows: [],
    tree: { ...app, window: { ...bounds, windowIdentity: "w", index: 0, title: null, identifier: null },
      nodes: [control], truncated: false, treeVersion: "1" } };
  const sent: string[] = [];
  const reader = { readTree: async () => structuredClone(read) };
  const adapter = new FreefallPixelAdapter({ reader, capture: async () => structuredClone(capture),
    executor: { executeBoundBatch: async ({ lines }) => { sent.push(...lines); return { result: [] }; },
      waitForState: async () => null } });
  const snapshot = () => adapter.snapshot(target, 7, signal);
  return { control, capture, read, sent, adapter, reader, snapshot };
}

test("verified pixel path resolves an isolated semantic scroll, binds the submit and re-reads AX", async () => {
  const f = fixture();
  const result = await f.snapshot();
  assert.ok(result.ok);
  const { snapshot } = result;
  assert.equal(snapshot.proof.axCapabilities?.freefallElementTableAvailable, false);
  const compiled = f.adapter.compile(snapshot, [scroll, { ...scroll, id: "later" }]);
  assert.ok(compiled.ok);
  assert.deepEqual(compiled.lines, ["scroll 200 200 0 240"]);
  assert.throws(() => compiled.lines.push("click 100 100"), TypeError);
  const dispatch = (lines: string[]) => f.adapter.execute(target, snapshot, lines, signal, () => true);
  assert.deepEqual(await dispatch([...compiled.lines]), { reason: "stale_target" });
  await f.adapter.execute(target, snapshot, compiled.lines, signal, () => true);
  assert.deepEqual(f.sent, compiled.lines);
  assert.deepEqual(await dispatch(compiled.lines), { reason: "stale_target" });
  assert.equal((await f.adapter.verifyScroll(snapshot, scroll)).outcome, "failed");
  assert.equal((await f.adapter.verifyScroll(snapshot, scroll, 1)).canRelocate, false);
  f.control.scrollPosition = 1;
  assert.equal((await f.adapter.verifyScroll(snapshot, scroll)).outcome, "scrolled");
  const end = await f.snapshot();
  assert.ok(end.ok);
  assert.equal((await f.adapter.verifyScroll(end.snapshot, scroll)).outcome, "at_end");
  f.control.scrollable = false;
  assert.equal((await f.adapter.verifyScroll(snapshot, scroll)).outcome, "not_scrollable");
  f.read.tree!.window.windowIdentity = "other";
  assert.equal((await f.adapter.verifyScroll(snapshot, scroll)).outcome, "wrong_target");
  assert.deepEqual(await f.adapter.execute(target, snapshot, compiled.lines, signal, () => true), { reason: "stale_target" });
  assert.equal(f.sent.length, 1);
});

test("submit normalizes fractional process seconds and equivalent integer milliseconds", async () => {
  const f = fixture();
  f.read.launchTime = f.read.tree!.launchTime = 1_766_558_313.482917;
  f.capture.processIdentity = "4:1766558313.482918";
  const result = await f.snapshot();
  assert.ok(result.ok);
  assert.equal(result.snapshot.binding.processIdentity, "4:1766558313482");
  const batch = f.adapter.compile(result.snapshot, [scroll]);
  assert.ok(batch.ok);
  f.capture.processIdentity = "4:1766558313482";
  await f.adapter.execute(target, result.snapshot, batch.lines, signal, () => true);
  assert.deepEqual(f.sent, batch.lines);
  f.capture.processIdentity = "4:1766558313483";
  assert.partialDeepStrictEqual(await f.snapshot(), { ok: false, reason: "session-mismatch" });
});

function row(identifier: string, y: number): AxControl {
  return { identifier, role: "AXRow", title: null, subrole: null, description: null, help: null,
    enabled: true, focused: false, visible: true, overlay: false, ancestorRoles: ["AXScrollArea"], siblingIndex: 0,
    position: { x: 105, y }, size: { width: 80, height: 20 } };
}

test("without AXValue only visible content in this viewport can prove movement", async () => {
  const f = fixture();
  const [list] = f.read.tree!.nodes;
  list.scrollPosition = null;
  const first = row("first", 100), second = row("second", 125);
  const other = row("chat", 110);
  f.read.tree!.nodes.push(first, second, { ...list, identifier: "other" }, other);
  const before = await f.snapshot();
  assert.ok(before.ok);
  const verify = (step = scroll) => f.adapter.verifyScroll(before.snapshot, step);
  other.position!.y -= 10;
  assert.equal((await verify()).certainty, "unknown");
  first.position!.y -= 15;
  second.position!.y -= 15;
  assert.equal((await verify()).outcome, "scrolled");
  assert.equal((await verify({ ...scroll, direction: "up" })).certainty, "unknown");
  assert.equal((await verify({ ...scroll, direction: "right" })).certainty, "unknown");
  first.visible = false;
  second.position!.y = 5;
  assert.equal((await verify()).certainty, "unknown");
  f.read.tree!.nodes.splice(1, 2, row("third", 100), row("fourth", 125));
  assert.equal((await verify()).outcome, "scrolled");
});

test("coordinator relocates a stalled scroll once and admits its stable frame for an intermediate assertion", async t => {
  const f = fixture();
  const tree = f.read.tree!;
  tree.launchTime = f.read.launchTime = 1_790_000_000.123456;
  f.capture.processIdentity = "4:1790000000123";
  const item = row("row", 125);
  tree.nodes.push(item);
  f.control.scrollPosition = 0.4;
  let now = 1000;
  const pixelAdapter = new FreefallPixelAdapter({ reader: f.reader, capture: async () => structuredClone(f.capture),
    executor: {
      async executeBoundBatch({ lines }) {
        f.sent.push(...lines);
        if (f.sent.length === 2) item.position!.y -= 20;
        return { result: lines.map(line => line + " (ok)") };
      },
      async waitForState({ delayMs, binding }) {
        now += delayMs;
        return { frameSeq: binding.frameSeq + 1, signature: "list", expectedStateReached: true,
          appValid: true, windowValid: true, targetValid: true };
      },
    } });
  const lock = new DesktopQaCoordinator({ pixelAdapter, reader: f.reader, now: () => now,
    desktopQA: { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true, strategy: "fast", frameTimeoutMs: 500 } });
  t.after(() => lock.dispose());
  lock.onAgentTurnBefore("qa", "turn");
  const lease = lock.acquire({ ownerAgentId: "qa", turnId: "turn", scenarioId: "browse",
    parentAgentId: "root", workspaceId: "workspace" });
  assert.equal(lease.status, "held");
  const identity = { ...lease, ownerAgentId: "qa" };
  const app = { bundleId: target.bundleId, appName: "FixtureApp", syntheticMarker: "fixture", privateModeBound: true };
  const scenario = { scenarioId: "browse", target: { ...app, channel: target.channel, appVersion: "1" },
    authorizationScope: "private", preconditions: ["items"], syntheticData: ["fixture"],
    steps: [{ id: scroll.id, description: "more rows", hasSideEffect: false }],
    checkpoints: [{ id: "movement", description: "scroll", requiredEvidence: ["moved"] },
      { id: "end", description: "result", requiredEvidence: ["found"] }],
    forbiddenActions: ["delete"], stopConditions: ["dialog"], cleanupSteps: [] };
  const preflight = { ...app, activeTaskIds: [], unknownPendingCommands: false, mode: "background",
    freefallRunning: true, clientConnected: true, targetBound: true, dryRun: false, frameSeq: 7,
    pageIdentifier: "items", blankFrame: false, fullScreenPrivacy: false, errorLabel: false, missingPermissions: [] };
  const transport = "route";
  const call = { transport, at: now, failed: false, input: {} };
  assert.equal(await lock.precheck(identity, preflight, { epoch: "one", cursor: 2, calls: [
    { ...call, seq: 1, name: "freefall_tasks", output: [] },
    { ...call, seq: 2, name: "freefall_observe", output: { seq: 7, mode: "background" }, imageDigest: "initial" },
  ] }, scenario), undefined);
  const plan = await lock.preparePlan({ ...identity, scenario, preflight,
    semanticPlan: { ...target, steps: [scroll], assertions: ["found"], preconditions: ["items"] },
    discovery: { routes: [{ routeId: transport, sessionIdentity: "one",
      tools: ["freefall_tasks", "freefall_observe", "freefall_act", "freefall_decide"] }] } });
  assert.partialDeepStrictEqual(plan, { status: "planned", executionPath: "verified-pixel" });
  async function batch() {
    const prepared = await lock.prepareBatch({ ...identity, preflight });
    assert.ok("batchId" in prepared && prepared.batchId, JSON.stringify(prepared));
    return lock.recordBatch({ ...identity, batchId: prepared.batchId });
  }
  assert.partialDeepStrictEqual(await batch(), { status: "relocate", scrollResult: { outcome: "failed", canRelocate: true } });
  preflight.frameSeq = 8;
  f.capture.expected.frameSeq = 8;
  f.capture.context.geometry = { ...f.capture.expected, source: "trusted-capture" };
  tree.nodes[0].scrollPosition = null;
  f.control.position.x += 10;
  assert.partialDeepStrictEqual(await batch(), { status: "next-batch", frameSeq: 9,
    scrollResult: { outcome: "scrolled", certainty: "verified", canRelocate: false } });
  assert.deepEqual(f.sent, ["scroll 200 200 0 240", "scroll 220 200 0 240"]);
  const permit = await lock.prepareVerificationPermit(identity, { epoch: "one", cursor: 2, calls: [] });
  assert.ok("questions" in permit && permit.questions);
  const { questions } = permit;
  const observed = { ...call, at: now, name: "freefall_observe", imageDigest: "final" };
  await lock.syncEvidence(identity, { epoch: "one", cursor: 5, calls: [
    { ...observed, seq: 3, output: { seq: 10, mode: "background" } },
    { ...call, at: now, seq: 4, name: "freefall_decide", input: { questions },
      output: questions.map(({ name }) => ({ name, kind: "predicate", latency_ms: 40, backend: "openai:gpt-6-luna",
        probability: name === "unexpected_error" ? 0.01 : 0.99 })) },
    { ...observed, seq: 5, output: { seq: 11, mode: "background" } },
  ] });
  const check = (frameSeq: number) => lock.evaluateReport(identity, { taskStatus: "done", targetMatches: true,
    postFrameSeq: 11, controlsMatch: true, assertions: [
      { checkpointId: "movement", requirement: "moved", status: "passed", source: "frame", frameSeq, evidence: "row moved" },
      { checkpointId: "end", requirement: "found", status: "passed", frameSeq: 11, evidence: "visible result" },
    ] })?.resultStatus;
  assert.equal(check(9), "passed");
  assert.equal(check(8), "execution_completed_unverified");
});

test("incomplete geometry, stale sequence, changed display, session, PID, launch or window cannot dispatch", async () => {
  const { reader } = fixture();
  const missing = await new FreefallPixelAdapter({ reader }).snapshot(target, 7, signal);
  assert.partialDeepStrictEqual(missing, { ok: false, reason: "geometry-unverified" });
  const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ["session-mismatch", f => { f.capture.expected.sessionIdentity = "different"; }],
    ["session-mismatch", f => { f.capture.expected.displayIdentity = "different"; }],
    ["session-mismatch", f => { f.capture.expected.windowIdentity = "different"; }],
    ["session-mismatch", f => { f.capture.processIdentity = "4:99"; }],
    ["session-mismatch", f => { f.read.pid = 5; }],
    ["mapping-unverified", f => { f.read.tree!.truncated = true; }],
    ["target-occluded", f => { f.capture.context.unobstructed = false; }],
    ["target-ambiguous", f => { f.capture.context.windowValidated = false; }],
    ["stale-frame", f => { f.capture.expected.frameSeq++; }],
  ];
  for (const [reason, mutate] of cases) {
    const f = fixture();
    mutate(f);
    assert.partialDeepStrictEqual(await f.snapshot(), { ok: false, reason });
    assert.deepEqual(f.sent, []);
  }
});

test("ambiguous, hidden, moved and unfocused controls do not produce type or click commands", async () => {
  const f = fixture();
  const result = await f.snapshot();
  assert.ok(result.ok);
  const { snapshot } = result;
  const [control] = snapshot.tree.nodes;
  control.visible = false;
  assert.partialDeepStrictEqual(f.adapter.compile(snapshot, [scroll]), { ok: false, reason: "target-not-visible" });
  control.visible = true;
  snapshot.tree.nodes.push(control);
  assert.partialDeepStrictEqual(f.adapter.compile(snapshot, [scroll]), { ok: false, reason: "target-ambiguous" });
  snapshot.tree.nodes.pop();
  control.role = "AXTextField";
  const type: WorkflowStep = { id: "enter", operation: "type", valueRef: "input", sensitive: false,
    semanticLocator: { role: "AXTextField", axIdentifier: "list" }, expectedState: "entered", hasSideEffect: false };
  const parameters = [{ ref: "input", value: "sample" }];
  assert.equal(f.adapter.compile(snapshot, [type], parameters).ok, false);
  control.focused = true;
  assert.equal(f.adapter.compile(snapshot, [type], parameters).ok, true);
  assert.equal(f.adapter.compile(snapshot, [{ ...type, sensitive: true }], parameters).ok, false);
  assert.equal(f.adapter.compile(snapshot, [type], [{ ref: "input", value: "[typed 6 chars]" }]).ok, false);
  f.control.position.x++;
  await f.adapter.execute(target, snapshot, ["click 200 200"], signal, () => true);
  assert.deepEqual(f.sent, []);
});
