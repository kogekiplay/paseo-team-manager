import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canActDesktopQa, canStopDesktopQaTask, createDesktopQaRunState, DesktopQaReportSchema, DesktopQaScenarioSchema, evaluateDesktopQaReport,
  nextDesktopQaPollDelayMs, parseFreefallActResults, planDesktopQaDispatch, planRemainingDesktopQaRetry, requiredFreefallTools, transitionDesktopQa,
  describeHostQaLanes, detectHostPlatform, normalizeHostPlatform, resolveQaExecutionLane,
  validateDesktopQaPreflight, validateFreefallCapabilities, type DesktopQaScenario,
} from "../freefall-qa.ts";
import { createDefaultPresets, getMemberMaxConcurrency } from "../settings.ts";

const scenario: DesktopQaScenario = {
  scenarioId: "search", authorizationScope: "FixtureApp only",
  target: {
    appName: "FixtureApp", appVersion: "1.2", channel: "native-freefall", pageIdentifier: "Search",
    syntheticMarker: "QA-9827", privateModeBound: true,
  },
  preconditions: ["Empty search box"], syntheticData: ["QA-9827"],
  steps: [
    { id: "type", description: "Type QA-9827 once", hasSideEffect: true },
    { id: "search", description: "Click Search", hasSideEffect: true },
    { id: "count", description: "Wait for results", hasSideEffect: false },
    { id: "open", description: "Open second result", hasSideEffect: true },
  ],
  checkpoints: [
    { id: "results", description: "Three results", requiredEvidence: ["count"] },
    { id: "opened", description: "Second result", requiredEvidence: ["status", "marker"] },
  ],
  forbiddenActions: ["Send"], stopConditions: ["Unexpected confirmation"], cleanupSteps: ["Close fixture"],
};
const preflight = {
  freefallRunning: true, clientConnected: true, targetBound: true, dryRun: false,
  activeTaskIds: [], unknownPendingCommands: false, frameSeq: 2, mode: "background",
  blankFrame: false, fullScreenPrivacy: false, errorLabel: false, missingPermissions: false,
  privateModeBound: true, syntheticMarker: "QA-9827", appName: "FixtureApp", pageIdentifier: "Search",
};
const identity = { ownerAgentId: "alice", turnId: "turn", leaseToken: "lease", generation: 1, scenarioId: "search" };
const ready = createDesktopQaRunState(identity);
const prepare = { type: "prepare-submit", scenario } as const;
const submitted = transitionDesktopQa(ready, prepare);
const running = transitionDesktopQa(submitted.state, { type: "bind-task", taskId: 42, nowMs: 10 }).state;
const observed = {
  turnId: "turn", scenarioId: "search", generation: 1, activeTaskIds: [42], unknownPendingCommands: false, observedAtMs: 15,
};

test("the strict contract requires a complete, ordered scenario with unambiguous step and checkpoint IDs", () => {
  assert.deepEqual(DesktopQaScenarioSchema.parse(scenario), scenario);
  for (const patch of [
    { authorizationScope: " " }, { steps: [] }, { checkpoints: [] }, { forbiddenActions: [] }, { syntheticData: [] },
    { steps: [...scenario.steps, scenario.steps[0]] }, { checkpoints: [...scenario.checkpoints, scenario.checkpoints[0]] },
    { steps: [{ ...scenario.steps[0], hasSideEffect: undefined }] }, { target: { ...scenario.target, syntheticMarker: "" } },
    { checkpoints: [{ ...scenario.checkpoints[0], requiredEvidence: [] }] }, { provider: "unexpected" },
  ]) assert.equal(DesktopQaScenarioSchema.safeParse({ ...scenario, ...patch }).success, false);
});

test("only exact Node host platform IDs are recognized", () => {
  for (const platform of ["darwin", "win32", "linux"]) assert.equal(normalizeHostPlatform(platform), platform);
  for (const value of [null, undefined, "", "Darwin", " macos", "windows", "freebsd", "android"]) {
    assert.equal(normalizeHostPlatform(value), "other");
  }
  assert.equal(detectHostPlatform(), normalizeHostPlatform(process.platform));
});

for (const [hostPlatform, label, runner, tools, channels] of [
  ["darwin", "macOS", "freefall-mcp", /xcrun simctl \+ XCUITest\/Maestro\/Appium.*adb.*Freefall MCP.*切换目标.*FIFO/,
    "原生 Freefall / 独立浏览器 / iOS/Android 模拟器 / 模拟测试"],
  ["win32", "Windows", "windows-uia-or-desktop-mcp", /WinAppDriver\/FlaUI\/pywinauto/,
    "Windows 桌面自动化 / 独立浏览器 / Android 模拟器 / 模拟测试"],
  ["linux", "Linux", "linux-atspi-xvfb-or-desktop-mcp", /AT-SPI\/X11\/Wayland.*独立 Xvfb.*隔离目标并行/,
    "Linux 桌面自动化 / 独立浏览器 / Android 模拟器 / 模拟测试"],
  ["other", "通用", "host-desktop-automation", /宿主机 OS.*macOS.*xcrun simctl.*Android.*adb.*macOS Freefall.*Windows UIA.*Linux AT-SPI/,
    "宿主机桌面自动化 / 独立浏览器 / 移动模拟器 / 模拟测试"],
] as const) {
  test(`${hostPlatform} routes all eight QA lanes and keeps shared desktop work exclusive`, () => {
    const parallel = { hostPlatform, requiresDeviceLock: false, deviceKind: null, requiresDesktopLock: false, canRunInParallelWithDesktop: true, queueOnDesktopLock: false };
    const exclusive = { hostPlatform, requiresDeviceLock: false, deviceKind: null, requiresDesktopLock: true, canRunInParallelWithDesktop: false, queueOnDesktopLock: true };
    const ios = { requiresDeviceLock: true, deviceKind: "ios-simulator" };
    const android = { requiresDeviceLock: true, deviceKind: "android-emulator" };
    for (const [kind, name] of [
      ["web-browser", "bsk-or-playwright"], ["android-emulator-native", "adb-uiautomator-maestro-appium"],
      ["unit-api", "local-test-runner"],
    ] as const) {
      assert.deepEqual(resolveQaExecutionLane(kind, hostPlatform), { ...parallel, ...(kind === "android-emulator-native" ? android : {}), supported: true, runner: name });
    }
    assert.deepEqual(resolveQaExecutionLane("desktop-gui", hostPlatform), { ...exclusive, supported: true, runner });
    const mac = hostPlatform === "darwin";
    const unsupported = { supported: false, runner: null };
    assert.deepEqual(resolveQaExecutionLane("macos-desktop-freefall", hostPlatform), mac
      ? { ...exclusive, supported: true, runner: "freefall-mcp" }
      : { ...exclusive, ...unsupported, fallbackAdvice: `use-${runner}` });
    assert.deepEqual(resolveQaExecutionLane("ios-simulator-native", hostPlatform), mac
      ? { ...parallel, ...ios, supported: true, runner: "xcrun-simctl-xcuitest-maestro-appium" }
      : { ...parallel, ...ios, ...unsupported, fallbackAdvice: "requires-macos-host-use-android-emulator-or-remote-mac" });
    for (const [kind, device] of [["ios-simulator-freefall", ios], ["android-emulator-freefall", android]] as const) {
      assert.deepEqual(resolveQaExecutionLane(kind, hostPlatform), mac
        ? { ...exclusive, ...device, supported: true, runner: "freefall-mcp", fallbackAdvice: "sequence-after-desktop-or-queue" }
        : { ...exclusive, ...device, ...unsupported, fallbackAdvice: "requires-macos-host" });
    }
  });

  test(`${hostPlatform} uses the same tool and lock rules in all three QA descriptions`, () => {
    const lanes = describeHostQaLanes(hostPlatform);
    assert.equal(lanes.hostPlatform, hostPlatform);
    assert.equal(lanes.platformLabel, label);
    assert.equal(lanes.scoringChannels, channels);
    for (const line of [lanes.commanderLine, lanes.qaOperatorLead, lanes.rosterNote]) {
      assert.match(line, /bsk\/Playwright.*adb.*不占.*桌面锁.*独占同机锁.*maxDesktopConcurrency=1/);
      assert.match(line, tools);
      if (hostPlatform === "win32" || hostPlatform === "linux") {
        assert.match(line, /adb \+ uiautomator\/Maestro\/Appium.*已安装的桌面 MCP.*本机不支持 iOS 模拟器（xcrun simctl）与 macOS 专属 Freefall.*严禁虚构工具/);
      }
    }
  });
}

test("two direct QA runs leave the third slot for Freefall, but spare slots never bypass a held desktop", () => {
  const qa = createDefaultPresets()[0].members.find(({ roleId }) => roleId === "qa")!;
  assert.equal(qa.maxConcurrency, 3);
  const agents = ["bsk", "xcrun simctl"].map((agentId) => ({ agentId, roleId: qa.roleId, status: "running" }));
  const availableSlots = getMemberMaxConcurrency(qa) - agents.length;
  assert.equal(availableSlots, 1);
  const members = [{ roleId: qa.roleId, availableSlots }];
  const desktopQa = { state: "idle", queueLength: 0, ownedByCurrentTeam: false, occupiedByOtherWorkspace: false } as const;
  assert.deepEqual(planDesktopQaDispatch({ members, agents, desktopQa }), {
    action: "create", count: 1, roleId: "qa", agentId: null,
  });
  const queued = planDesktopQaDispatch({ members, agents, desktopQa: {
    ...desktopQa, state: "held", occupiedByOtherWorkspace: true,
  } });
  assert.partialDeepStrictEqual(queued, { action: "queue", reason: "desktop-busy", count: 0 });
});

test("dispatch selects exactly one matching idle operator, creates only one or waits for capacity and the desktop", () => {
  const desktopQa = { state: "idle", queueLength: 0, ownedByCurrentTeam: false, occupiedByOtherWorkspace: false } as const;
  const members = [{ roleId: "qa", availableSlots: 6 }, { roleId: "frontend", availableSlots: 3 }];
  const idle = { roleId: "qa", status: "idle", agentId: "ready", syncStatus: "in-sync" };
  const agents = [{ ...idle, agentId: "old", syncStatus: "replace-provider" },
    { ...idle, agentId: "other", isExternalWorktree: true }, { ...idle, agentId: "busy", status: "running" },
    idle, { ...idle, agentId: "another" }];
  const input = { members, agents, desktopQa };
  assert.deepEqual(planDesktopQaDispatch(input), { action: "reuse", count: 1, roleId: "qa", agentId: "ready" });
  assert.deepEqual(planDesktopQaDispatch({ ...input, agents: [] }), { action: "create", count: 1, roleId: "qa", agentId: null });
  for (const state of ["held", "recovering", "waiting-external"] as const) {
    const plan = planDesktopQaDispatch({ ...input, desktopQa: { ...desktopQa, state } });
    assert.equal(plan.action, "queue");
    assert.equal(plan.count, 0);
  }
  assert.equal(planDesktopQaDispatch({ ...input, members: [{ roleId: "qa", availableSlots: 0 }] }).action, "wait");
  assert.equal(planDesktopQaDispatch({ ...input, capacityKnown: false }).action, "wait");
});

test("direct, Magpie and discovered run_code routes must each cover all six required tools", () => {
  const magpie = requiredFreefallTools.map((name) => "freefall__" + name);
  for (const names of [[...requiredFreefallTools], magpie, magpie.map((name) => ({ via: "run_code" as const, name }))]) {
    assert.deepEqual(validateFreefallCapabilities(names), { ready: true, missing: [] });
    for (const [idx, missing] of requiredFreefallTools.entries()) {
      const partial = names.filter((_, index) => idx !== index);
      assert.deepEqual(validateFreefallCapabilities([...partial, "run_code"]), { ready: false, missing: [missing] });
    }
  }
});

test("preflight rejects external activity, invalid frames and every target mismatch", () => {
  assert.equal(validateDesktopQaPreflight(scenario, preflight).ready, true);
  for (const [blocked, cases] of [
    ["external-task-active", [{ activeTaskIds: [999] }, { unknownPendingCommands: true }]],
    ["background-required", [{ mode: "drive" }, { mode: "dry-run" }]],
    ["invalid-frame", [{ blankFrame: true }, { fullScreenPrivacy: true }, { missingPermissions: true }, { errorLabel: true }]],
    ["target-mismatch", [{ appName: "Mail" }, { pageIdentifier: "Other" }, { privateModeBound: false },
      { syntheticMarker: undefined }, { syntheticMarker: "wrong" }]],
    ["user-takeover", [{ userTakeover: true }]],
  ] as [string, object[]][]) {
    for (const patch of cases) assert.deepEqual(validateDesktopQaPreflight(scenario, { ...preflight, ...patch }), { ready: false, blocked });
  }
});

test("isolated browsers require one selected tab in a dedicated app, regardless of declared target", () => {
  const browser = { ...scenario, target: { ...scenario.target, channel: "isolated-browser" as const } };
  const valid = { ...preflight, openTabCount: 1, targetTabSelected: true, isolatedBrowserApp: true };
  assert.equal(validateDesktopQaPreflight(browser, valid).ready, true);
  for (const patch of [{ isolatedBrowserApp: false }, { openTabCount: 0 }, { openTabCount: 2 }, { targetTabSelected: false }]) {
    assert.equal(validateDesktopQaPreflight(browser, { ...valid, ...patch }).blocked, "background-tab-invisible");
    assert.equal(validateDesktopQaPreflight({ ...browser, target: { ...browser.target, ...patch } }, valid).ready, false);
  }
  assert.equal(validateDesktopQaPreflight(browser, preflight).ready, false);
});

test("polling slows down and terminates at the absolute deadline, including the last partial interval", () => {
  let clock = 0;
  const delays: number[] = [];
  for (let poll = 0; poll < 100; poll++) {
    const result = nextDesktopQaPollDelayMs(poll, clock, 39_500);
    if (result.timedOut) break;
    delays.push(result.delayMs);
    clock += result.delayMs;
  }
  assert.deepEqual(delays, [2000, 3000, 5000, 8000, 10000, 10000, 1500]);
  assert.equal(clock, 39_500);
  assert.equal(nextDesktopQaPollDelayMs(7, clock, clock).timedOut, true);
  assert.equal(nextDesktopQaPollDelayMs(0, clock, Infinity).timedOut, true);
});

test("submission consumes the permit before the response, only binding a numeric task resolves uncertainty", () => {
  const params = submitted.freefallRunTaskParams!;
  assert.deepEqual(Object.keys(params), ["mode", "text"]);
  assert.equal(params.mode, "background");
  assert.deepEqual(JSON.parse(params.text.slice(params.text.indexOf("{"))), scenario);
  const unknown = transitionDesktopQa(submitted.state, { type: "submit-unknown" }).state;
  assert.equal(unknown.phase, "submit-unknown");
  for (const state of [unknown, running]) assert.equal(transitionDesktopQa(state, prepare).blocked, "permit-consumed");
  for (const taskId of [0, -1, 1.5, NaN]) {
    assert.equal(transitionDesktopQa(unknown, { type: "bind-task", taskId, nowMs: 10 }).blocked, "invalid-task-binding");
  }
  assert.equal(running.phase, "running");
  assert.equal(transitionDesktopQa(running, { type: "bind-task", taskId: 42, nowMs: 20 }).state, running);
  assert.ok(transitionDesktopQa(running, { type: "bind-task", taskId: 43, nowMs: 20 }).blocked);
});

test("safe cancellation requires the complete current lease and fresh proof of a sole bound task", () => {
  assert.equal(canStopDesktopQaTask(running, identity, observed, 16).allowed, true);
  for (const patch of [{ ownerAgentId: "other" }, { scenarioId: "other" }, { generation: 2 }, { turnId: "next" }, { leaseToken: "x" }]) {
    assert.equal(canStopDesktopQaTask(running, { ...identity, ...patch }, observed, 16).allowed, false);
  }
  for (const patch of [{ activeTaskIds: [] }, { activeTaskIds: [43] }, { activeTaskIds: [42, 43] }, { turnId: "old" },
    { unknownPendingCommands: true }, { generation: 2 }, { scenarioId: "other" }, { observedAtMs: 1 }, { observedAtMs: 20 }]) {
    assert.equal(canStopDesktopQaTask(running, identity, { ...observed, ...patch }, 16).allowed, false);
  }
  assert.equal(canStopDesktopQaTask(running, identity, observed, 10_016).reason, "stale-task-list");
  assert.equal(canStopDesktopQaTask(submitted.state, identity, observed, 16).allowed, false);
  assert.equal(canStopDesktopQaTask(running, identity, observed, 16, true).allowed, false);
});

test("single-step actions require complete idleness and takeover freezes all automation", () => {
  assert.equal(canActDesktopQa(ready, preflight, "diagnose"), true);
  assert.equal(canActDesktopQa(ready, preflight, "user-request"), true);
  assert.equal(canActDesktopQa(ready, preflight, "normal"), false);
  assert.equal(canActDesktopQa(ready, { ...preflight, activeTaskIds: [42] }, "diagnose"), false);
  for (const state of [ready, submitted.state, running]) {
    if (state !== ready) assert.equal(canActDesktopQa(state, preflight, "diagnose"), false);
    const takeover = transitionDesktopQa(state, { type: "user-takeover" }).state;
    assert.equal(canActDesktopQa(takeover, preflight, "user-request"), false);
    assert.equal(transitionDesktopQa(takeover, prepare).blocked, "user-takeover");
    assert.equal(canStopDesktopQaTask(takeover, identity, observed, 16).reason, "user-takeover");
  }
});

test("one diagnosed retry excludes completed, unknown and unsafe actions and preserves the original scope", () => {
  const retry = {
    diagnosis: "No results yet", blockedTaskId: 42, authorizationScope: scenario.authorizationScope,
    steps: [
      { id: "type", status: "executed" as const, safeToRetry: true },
      { id: "search", status: "unknown" as const, safeToRetry: true },
      { id: "count", status: "not-executed" as const, safeToRetry: true },
      { id: "open", status: "not-executed" as const, safeToRetry: false },
    ],
  };
  const blocked = transitionDesktopQa(running, { type: "blocked" }).state;
  assert.equal(planRemainingDesktopQaRetry(running, retry).allowed, false);
  for (const patch of [{ diagnosis: "" }, { authorizationScope: "other" }, { blockedTaskId: 43 },
    { steps: retry.steps.slice(1) }, { steps: retry.steps.map((item) => ({ ...item, safeToRetry: false })) }]) {
    assert.equal(planRemainingDesktopQaRetry(blocked, { ...retry, ...patch }).allowed, false);
  }
  assert.deepEqual(planRemainingDesktopQaRetry(blocked, retry), { allowed: true, steps: [scenario.steps[2]] });
  const modified = { ...scenario, forbiddenActions: ["Something else"] };
  assert.equal(transitionDesktopQa(blocked, { ...prepare, scenario: modified, retry }).blocked, "scenario-changed");
  const second = transitionDesktopQa(blocked, { ...prepare, retry });
  assert.equal(second.state.submissions, 2);
  assert.doesNotMatch(second.freefallRunTaskParams!.text, /Type QA-9827 once|Click Search|Open second result/);
  assert.match(second.freefallRunTaskParams!.text, /Wait for results/);
  assert.ok(transitionDesktopQa(second.state, { type: "bind-task", taskId: 42, nowMs: 20 }).blocked);
  const last = transitionDesktopQa(second.state, { type: "bind-task", taskId: 43, nowMs: 20 }).state;
  const stopped = transitionDesktopQa(last, { type: "blocked" }).state;
  assert.ok(transitionDesktopQa(stopped, { ...prepare, retry: { ...retry, blockedTaskId: 43 } }).blocked);
});

const view = { frameSeq: 4, signature: "view", controlsMatch: true, screenMatches: true };
const report = {
  taskOutcome: "completed" as const,
  lunaVerification: { before: view, after: view, answers: ["assertion_0", "assertion_1", "unexpected_error"]
    .map((name) => ({ name, probability: name === "unexpected_error" ? 0.01 : 0.98,
      latency_ms: 120, backend: "openai:gpt-6-luna" })) },
  taskStatus: "done" as const, toolOk: true, preFrameSeq: 2, postFrameSeq: 4, targetMatches: true, taskId: 42, elapsedMs: 100,
  assertions: [
    { checkpointId: "results", requirement: "count", status: "passed" as const, frameSeq: 3, evidence: "3 results" },
    { checkpointId: "opened", requirement: "status", status: "passed" as const, frameSeq: 4, evidence: "Opened result 2" },
    { checkpointId: "opened", requirement: "marker", status: "passed" as const, frameSeq: 4, evidence: "QA-9827" },
  ],
};

test("assertion schema requires a nonnegative frame number by default and for explicit frame evidence", () => {
  const { assertions, taskStatus, postFrameSeq, targetMatches } = report;
  const valid = (patch: object) => DesktopQaReportSchema.safeParse({
    taskStatus, postFrameSeq, targetMatches, assertions: [{ ...assertions[0], ...patch }],
  }).success;
  for (const source of [undefined, "frame", "task-record", "app-event"]) {
    assert.equal(valid({ source, frameSeq: 0 }), true);
    assert.equal(valid({ source, frameSeq: undefined }), source === "task-record" || source === "app-event");
    for (const frameSeq of [-1, 1.2, "3", null]) assert.equal(valid({ source, frameSeq }), false);
  }
  assert.equal(valid({ source: "done" }), false);
});

test("intermediate records or events may omit frameSeq, but cannot replace the fresh final frame", () => {
  const [mid, ...last] = report.assertions;
  for (const source of ["task-record", "app-event"] as const) {
    const record = { ...mid, source, evidence: "FixtureApp displayed 3 results for QA-9827" };
    for (const frameSeq of [undefined, 3, report.postFrameSeq]) {
      const result = evaluateDesktopQaReport(scenario, {
        ...report, assertions: [{ ...record, frameSeq }, ...last],
      });
      assert.equal(result.status, "passed");
      assert.deepEqual(result.checkpoints[0].evidence, [record.evidence]);
    }
    for (const frameSeq of [undefined, report.postFrameSeq]) {
      const result = evaluateDesktopQaReport(scenario, {
        ...report, assertions: [mid, ...last.map((item) => ({ ...item, source, frameSeq }))],
      });
      assert.equal(result.status, "unverified");
      assert.deepEqual(result.uncovered, ["opened"]);
    }
    const assertions = [{ ...record, frameSeq: undefined }, ...last];
    assert.equal(evaluateDesktopQaReport(scenario, { ...report, assertions, targetMatches: false }).status, "blocked");
    assert.equal(evaluateDesktopQaReport(scenario, { ...report, assertions, postFrameSeq: 2 }).status, "unverified");
  }
});

test("intermediate proof excludes stale or future records, empty evidence, bare status flags and final-frame copies", () => {
  const [mid, ...last] = report.assertions;
  for (const source of ["task-record", "app-event"] as const) {
    const record = { ...mid, source, frameSeq: undefined };
    for (const invalid of [
      { ...record, frameSeq: 2 }, { ...record, frameSeq: 5 },
      ...[undefined, "", "  ", "done", "OK", "done/ok"].map((evidence) => ({ ...record, evidence })),
    ]) {
      const result = evaluateDesktopQaReport(scenario, { ...report, assertions: [invalid, ...last] });
      assert.equal(result.status, "unverified");
      assert.deepEqual(result.uncovered, ["results"]);
    }
    const beforeRetry = evaluateDesktopQaReport(scenario, {
      ...report, initialFrameSeq: 1, preFrameSeq: 3, assertions: [{ ...record, frameSeq: 2 }, ...last],
    });
    assert.equal(beforeRetry.status, "passed");
  }
  for (const source of ["frame", undefined] as const) {
    const assertions = [{ ...mid, source, frameSeq: report.postFrameSeq }, ...last];
    assert.equal(evaluateDesktopQaReport(scenario, { ...report, assertions }).status, "unverified");
    const missingPost = { ...report, postFrameSeq: undefined, assertions: [{ ...mid, source }, ...last] };
    assert.equal(evaluateDesktopQaReport(scenario, missingPost).checkpoints[0].status, "unverified");
  }
});

test("done/ok, old frames, unrelated screens, negative or missing assertions cannot pass", () => {
  for (const patch of [
    { postFrameSeq: 2 }, { postFrameSeq: undefined }, { assertions: [] }, { assertions: report.assertions.slice(0, 2) },
    { assertions: report.assertions.map((item) => ({ ...item, frameSeq: 3 })) },
    { assertions: report.assertions.map((item) => ({ ...item, evidence: "" })) },
    { assertions: report.assertions.map((item) => ({ ...item, frameSeq: 4 })) },
  ]) assert.equal(evaluateDesktopQaReport(scenario, { ...report, ...patch }).status, "unverified");
  const incomplete = evaluateDesktopQaReport(scenario, { ...report, assertions: report.assertions.slice(1) });
  assert.equal(incomplete.status, "unverified");
  assert.deepEqual(incomplete.uncovered, ["results"]);
  assert.deepEqual(incomplete.scores["native-freefall"], { passed: 1, total: 2 });
  const failure = evaluateDesktopQaReport(scenario, {
    ...report, assertions: report.assertions.map((item) => ({ ...item, status: "failed" })),
  });
  assert.equal(failure.status, "failed");
  const unrelated = evaluateDesktopQaReport(scenario, { ...report, targetMatches: false });
  assert.equal(unrelated.status, "blocked");
  assert.doesNotMatch(JSON.stringify(unrelated), /Opened result/);
  assert.equal(evaluateDesktopQaReport(scenario, { ...report, taskStatus: "timeout" }).status, "blocked");
});

test("reports redact sensitive values and only score the tested channel", () => {
  for (const channel of ["native-freefall", "isolated-browser", "simulated"] as const) {
    const result = evaluateDesktopQaReport({ ...scenario, target: { ...scenario.target, channel } }, {
      ...report, assertions: report.assertions.map((item) => ({
        ...item, evidence: item.evidence + " token=abc123 api_key=testkey Bearer private user@example.org +1 (202) 555-0101",
      })),
    });
    assert.equal(result.status, channel === "simulated" ? "blocked" : "passed");
    assert.equal(result.elapsedMs, 100);
    assert.equal(result.appVersion, "1.2");
    assert.equal(result.target, "FixtureApp / Search");
    assert.equal(result.taskId, 42);
    assert.deepEqual(result.uncovered, channel === "simulated" ? ["results", "opened"] : []);
    assert.match(result.checkpoints[0].evidence[0], /3 results.*redacted/);
    assert.doesNotMatch(JSON.stringify(result), /abc123|testkey|private|example.org|555-0101/);
    for (const [key, score] of Object.entries(result.scores)) {
      assert.deepEqual(score, key === channel ? { passed: channel === "simulated" ? 0 : 2, total: 2 } : { passed: 0, total: 0 });
    }
  }
});

test("act parsing keeps per-command evidence and fails closed on ambiguous side effects", () => {
  const groups = [["type"], ["search"], ["count"], ["open"]];
  const partial = parseFreefallActResults(groups, ["ok", "stale_target", { status: "skipped" }]);
  assert.deepEqual(partial, { staleStep: "search", progress: {
    type: "executed", search: "not-executed", count: "not-executed", open: "unknown",
  } });
  assert.deepEqual(parseFreefallActResults(groups, [
    { status: "ok", error: "failed" }, { status: "success", ok: false }, "rejected", "error",
  ]).progress, { type: "unknown", search: "unknown", count: "not-executed", open: "unknown" });
  assert.deepEqual(parseFreefallActResults([["type"]], ["ok","ok"]).progress, { type: "unknown" });
  assert.deepEqual(parseFreefallActResults([["focus","type"]], ["executed"]).progress, { focus: "executed", type: "executed" });
});

test("a taskless report requires Luna plus the terminal frame and gives no credit to conflicting controls", () => {
  const { lunaVerification } = report;
  const fast = { ...report, taskId: null, taskOutcome: "not-applicable" as const, actStatus: "executed" as const,
    lunaVerification: undefined, performanceReport: true };
  assert.equal(evaluateDesktopQaReport(scenario, fast).status, "unverified");
  const accepted = evaluateDesktopQaReport(scenario, { ...fast, lunaVerification });
  assert.equal(accepted.status, "passed");
  assert.equal(accepted.taskId, null);
  assert.deepEqual(accepted.metrics?.lunaDecisionMs, { value: 120, source: "freefall" });
  const conflict = evaluateDesktopQaReport(scenario, { ...fast, lunaVerification, controlsMatch: false });
  assert.equal(conflict.status, "failed");
  assert.deepEqual(conflict.uncovered, ["results", "opened"]);
  assert.equal(conflict.scores["native-freefall"].passed, 0);
  const bare = report.assertions.map((item) => ({ ...item, evidence: "ok / done" }));
  assert.equal(evaluateDesktopQaReport(scenario, { ...fast, lunaVerification, assertions: bare }).status, "unverified");
});
