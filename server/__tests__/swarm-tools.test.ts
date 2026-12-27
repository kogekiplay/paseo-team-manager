import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import * as contracts from "../../shared/contracts.ts";
import { BusinessProgressRecordSchema } from "../../shared/freefall-progress.ts";
import { WindowFeaturesSchema, WorkflowTargetSchema, WorkflowValueRefSchema } from "../../shared/freefall-workflow.ts";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import { SwarmReservationTicketSchema } from "../../shared/swarm-capacity.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import { SWARM_LABEL_KEYS } from "../../shared/swarm-scope.ts";
import { SwarmWatchdogWarningSchema } from "../../shared/swarm-watchdog.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "../desktop-qa-tool.ts";
import type { HostAgent, HostPaseoApi } from "../paseo-types.ts";
import { createPaseoCliSessionTitleWriter } from "../session-title.ts";
import { SwarmRuntimeService, type SwarmBoardActionResult, type SwarmDispatch, type SwarmPlanResult } from "../swarm-runtime.ts";
import { createSwarmBoardTool, createSwarmPlanTool, swarmPlanInputSchema } from "../swarm-tools.ts";
import { createRenameSessionTool, createRosterTool, createUpdateMemberModelTool } from "../tools.ts";
import { notifications } from "./test-helpers.ts";

type Tool = ReturnType<typeof createSwarmBoardTool> | ReturnType<typeof createSwarmPlanTool>;
type Context = Parameters<Tool["execute"]>[1];
type Agent = Context["agent"] & Pick<HostAgent, "status" | "labels">;
const commander: Agent = {
  id: "commander", workspaceId: "main", cwd: "/home/test/project", status: "idle", provider: "codex",
  title: null, background: false, parentAgentId: null, metadata: {}, labels: {},
};
const task = { roleId: "backend", title: "API", goal: "Implement API" };
const plan = { operationId: "plan", tasks: [task] };

// The subset of Paseo 0.22.4 create_agent arguments emitted by the planner.
const nativeCreateParams = z.strictObject({
  provider: z.string().min(1),
  title: z.string().min(1).max(60),
  initialPrompt: z.string().min(1),
  labels: z.record(z.string(), z.string()),
  workspaceId: z.string().min(1).optional(),
  settings: z.strictObject({
    modeId: z.string().optional(),
    thinkingOptionId: z.string().optional(),
    features: z.record(z.string(), z.json()).optional(),
  }).optional(),
});

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "swarm-tools-"));
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(item => ({ ...item, provider: "codex", model: "main" })) }],
    swarmMode: buildSwarmModeTogglePatch(undefined, true, { durationHours: null, maxDepth: 2 }),
  };
  const rows: Agent[] = [commander];
  const host = { ready: true, error: false };
  const branches = new Map<string, string>();
  const paseo = { workspaces: { ref: (id: string) => ({ refresh: async () => ({
    id, workspaceKind: "worktree", branch: branches.get(id), parentWorkspaceId: commander.workspaceId,
  }) }) }, agents: {
    ref: (id: string) => ({
      address: { serverId: "local" }, refresh: async () => ({ agent: rows.find(row => row.id === id) }),
    }),
    list: async () => {
      if (host.error) throw new Error("private host stack /path/to/private/key");
      return { entries: rows.map(agent => ({ agent })) };
    },
  } } as unknown as HostPaseoApi;
  const runtime = new SwarmRuntimeService({
    directory, homeDir: "/home/test", isReady: () => host.ready, getSettings: () => settings,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], appendSystemPrompt: true, limited: false, reasons: [] }),
  });
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const boardTool = createSwarmBoardTool(runtime);
  const planTool = createSwarmPlanTool(runtime);
  const context = (agent: Agent): Context => ({ agent, paseo, notifications, signal: new AbortController().signal });
  const execute = (tool: Tool, input: unknown, caller: Agent = commander) => tool.execute(input, context(caller));
  async function perform(tool: Tool, input: unknown, caller: Agent) {
    const result = await execute(tool, input, caller);
    assert.ok(result.text);
    assert.ok(!result.isError, result.text);
    assert.ok(result.text.includes("**"));
    if (tool === planTool) assert.match(result.text, /create_workspace.*create_agent.*subscribe_agent.*null/);
    return result.structuredContent;
  }
  async function dispatch(caller: Agent, input: unknown) {
    return await perform(planTool, input, caller) as Extract<SwarmPlanResult, { ok: true }>;
  }
  async function board(caller: Agent, input: unknown) {
    return await perform(boardTool, input, caller) as Extract<SwarmBoardActionResult, { ok: true }>;
  }
  async function createAgent(parent: Agent, spec: SwarmDispatch, id: string) {
    const { createAgentParams, taskId, reservationId, subscribeAgentParams, expiresAtMs } = spec;
    assert.doesNotMatch(JSON.stringify(spec), /:null\b/);
    assert.equal(Object.hasOwn(createAgentParams, "metadata"), false);
    nativeCreateParams.parse(createAgentParams);
    assert.ok(createAgentParams.title.length <= 60);
    assert.ok(createAgentParams.initialPrompt.length <= 1500);
    assert.equal(createAgentParams.labels[SWARM_LABEL_KEYS.taskId], taskId);
    assert.equal(createAgentParams.labels[SWARM_LABEL_KEYS.dispatchId], reservationId);
    assert.ok(expiresAtMs > Date.now());
    assert.equal(subscribeAgentParams.agentId, "$createdAgentId");
    const workspaceId = spec.kind === "worktree" ? "tree-" + id : parent.workspaceId!;
    if (spec.kind === "worktree") branches.set(workspaceId, spec.createWorkspaceParams.branchName);
    const row = {
      id, parentAgentId: parent.id, status: "running" as const, labels: createAgentParams.labels, provider: "codex",
      workspaceId, metadata: {}, title: createAgentParams.title, background: false, cwd: commander.cwd,
    };
    rows.push(row);
    await runtime.onAgentCreated(paseo, row);
    const opened = await runtime.authorizeOpenBefore(paseo, {
      ...row, agentId: id, purpose: "interactive", reason: "create",
    }, { root: commander, parent, maxDepth: 2 });
    assert.ok(opened.authorized);
    return row;
  }
  return { runtime, planTool, boardTool, board, dispatch, execute, createAgent, host };
}

test("the plan tool returns only ticket status when retrying an executed operation", async t => {
  const { planTool, execute, dispatch, createAgent } = await setup(t);
  const first = await dispatch(commander, plan);
  await createAgent(commander, first.dispatches[0], "member");
  const result = await execute(planTool, plan);
  assert.partialDeepStrictEqual(result.structuredContent, {
    ok: true, replayed: true, dispatches: [], existingReservations: [{ status: "bound", boundAgentId: "member" }],
  });
  assert.doesNotMatch(JSON.stringify(result), /create_agent|createAgentParams|sendAgentPromptParams|swarm-create-nonce|createNonce/);
});

function* schemaPatterns(node: unknown, path: string): Generator<[string, string]> {
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "pattern" && typeof value === "string") yield [path, value];
    else yield* schemaPatterns(value, path + "." + key);
  }
}

const getSettings = () => DEFAULT_TEAM_SETTINGS;
const homeDir = "/home/test";
function desktopTool() {
  return createDesktopQaLockTool(getSettings, homeDir, new DesktopQaCoordinator());
}

test("MCP inputs and shared contracts keep Unicode and control checks out of JSON Schema patterns", async t => {
  const { boardTool, planTool } = await setup(t);
  const tools = [
    createRosterTool(getSettings, homeDir), createUpdateMemberModelTool(getSettings, homeDir),
    createRenameSessionTool(getSettings, homeDir, createPaseoCliSessionTitleWriter(), () => "ready"),
    desktopTool(), boardTool, planTool,
  ];
  assert.deepEqual(tools.map(tool => tool.name), [
    "team_get_roster", "team_update_member_model", "team_rename_session", "team_desktop_qa_lock",
    "team_swarm_board", "team_swarm_plan",
  ]);
  function check(name: string, schema: z.ZodType) {
    for (const io of ["input", "output"] as const) {
      const json = z.toJSONSchema(schema, { io });
      for (const [path, pattern] of schemaPatterns(json, name + "." + io)) {
        assert.doesNotMatch(pattern, /\\[pP]\{|\\x00-\\x1f/, path + " " + pattern);
      }
    }
  }
  for (const tool of tools) check(tool.name, tool.input);
  for (const [name, schema] of Object.entries({ ...contracts, BusinessProgressRecordSchema, SwarmReservationTicketSchema })) {
    if (schema instanceof z.ZodType) check(name, schema);
  }
});

test("Swarm IDs pass published schemas while runtime checks reject every whitespace and control character", async t => {
  const { boardTool, planTool } = await setup(t);
  const valid = [
    "diag-agv-tasks-coverage", "diag-dual-missing-plan", "live-qa-diag-20261227a",
    "1337bc4b-e13b-4362-92ee-12fa4aec5be0", "Cp-c-任务",
  ];
  const invalid = [
    ...Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)),
    ...Array.from({ length: 33 }, (_, i) => String.fromCharCode(0x7f + i)),
    ...Array.from({ length: 11 }, (_, i) => String.fromCharCode(0x2000 + i)),
    ..." \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff",
  ];
  const board = z.fromJSONSchema(z.toJSONSchema(boardTool.input, { io: "input" }));
  const planner = z.fromJSONSchema(z.toJSONSchema(planTool.input, { io: "input" }));
  const ticket = {
    dispatchId: "d", runId: "run", taskId: "t", rootCommanderId: "root", parentAgentId: "root",
    roleId: "backend", targetProvider: "codex", workspaceId: "ws", isReuse: false, depth: 1, generation: 1,
    status: "reserved", createdAtMs: 1, updatedAtMs: 1, expiresAtMs: 2,
  };
  for (const id of [...valid, ...invalid.map(char => "a" + char + "b")]) {
    const fields = { parentTaskId: id, branchName: id, baseBranch: id, dependsOn: [id], contractRefs: [id] };
    const read = { action: "read", operationId: id, taskId: id, waitingOn: [id], toAgentId: id, contractKey: id };
    const batch = { operationId: id, tasks: [{ ...task, ...fields, taskId: id }] };
    const fanout = { operationId: id, fanout: {
      ...fields, roleId: task.roleId, count: 1, titlePrefix: task.title, goalTemplate: task.goal, targets: ["api"],
    } };
    const reservation = { ...ticket, createNonce: id };
    if (valid.includes(id)) {
      assert.deepEqual(board.parse(read), read);
      assert.deepEqual(planner.parse(batch), batch);
      assert.deepEqual(planner.parse(fanout), fanout);
      assert.deepEqual(boardTool.input.parse(read), read);
      assert.deepEqual(planTool.input.parse(batch), batch);
      assert.deepEqual(planTool.input.parse(fanout), fanout);
      assert.deepEqual(SwarmReservationTicketSchema.parse(reservation), reservation);
    } else {
      assert.equal(boardTool.input.safeParse(read).error?.issues.length, 5, JSON.stringify(id));
      assert.equal(planTool.input.safeParse(batch).error?.issues.length, 7, JSON.stringify(id));
      assert.equal(planTool.input.safeParse(fanout).error?.issues.length, 6, JSON.stringify(id));
      assert.equal(SwarmReservationTicketSchema.safeParse(reservation).success, false, JSON.stringify(id));
    }
  }
});

const workflowTarget = {
  workflowId: "wf-search-01", workflowVersion: 1, channel: "native-freefall",
  bundleId: "ai.freefall.fixture", appVersion: "0.3.1", pageSignature: "Fixture.search",
};

test("desktop QA workflow targets pass the published schema and retain Unicode and secret checks at runtime", () => {
  const { input } = desktopTool();
  const published = z.fromJSONSchema(z.toJSONSchema(input, { io: "input" }));
  const request = { action: "prepare_plan", workflowTarget };
  assert.deepEqual(published.parse(request), request);
  assert.deepEqual(input.parse(request), request);
  assert.ok(input.safeParse({ ...request, workflowTarget: { ...workflowTarget, workflowId: "搜索-步骤２" } }).success);
  for (const workflowId of ["wf-\x00id", "wf-\u0085id", "wf-!invalid", "sk-private", "api_key", "密钥"]) {
    assert.equal(input.safeParse({ ...request, workflowTarget: { ...workflowTarget, workflowId } }).success, false);
  }
});

async function checkRegexDiagnostics() {
  const key = z.string().min(1).max(96).regex(/^[\p{L}\p{N}_.-]+$/u);
  const native = z.object({
    workflowId: key,
    ref: key.regex(/^[\p{L}_][\p{L}\p{N}_-]*(?:\.[\p{L}_][\p{L}\p{N}_-]*)*$/u),
    title: z.string().trim().min(1).max(72).regex(/^[\p{L}\p{N} _.…-]+$/u),
    stepId: key,
    warningId: z.string().regex(/^[\p{L}\p{N}_.:@/-]+$/u).max(320),
    operationId: z.string().trim().min(1).max(256).regex(/^[^\s\p{Cc}]+$/u),
    createNonce: z.string().min(1).max(256).regex(/^[^\s\p{Cc}]+$/u).nullish(),
  });
  const actual = z.object({
    workflowId: WorkflowTargetSchema.shape.workflowId, ref: WorkflowValueRefSchema,
    title: WindowFeaturesSchema.shape.title, stepId: BusinessProgressRecordSchema.shape.stepId,
    warningId: SwarmWatchdogWarningSchema.shape.id,
    operationId: swarmPlanInputSchema.shape.operationId,
    createNonce: SwarmReservationTicketSchema.shape.createNonce,
  });
  const invalid = {
    workflowId: "wf!", ref: "foo!", title: " Test! ", stepId: "action!", warningId: "warning!",
    operationId: " invalid op ", createNonce: "bad\u0085nonce",
  };
  const expected = native.safeParse(invalid).error!;
  const error = actual.safeParse(invalid).error!;
  assert.equal(expected.issues.length, 8);
  assert.equal(error.message, expected.message);
  assert.deepEqual(error.issues, expected.issues);
  assert.deepEqual([...schemaPatterns(z.toJSONSchema(actual), "shared")], []);
  const tool = desktopTool();
  const context = { agent: commander, paseo: {} as HostPaseoApi, notifications, signal: new AbortController().signal };
  const preflight = {
    activeTaskIds: [], unknownPendingCommands: false, mode: "background", appName: "Fixture",
    privateModeBound: true, frameSeq: 1, blankFrame: false, errorLabel: false,
    missingPermissions: false, fullScreenPrivacy: false,
  };
  const publicIssues = (field: string, path: string) => expected.issues.filter(issue => issue.path[0] === field)
    .map(issue => ({ path, message: issue.message.slice(0, 120) }));
  const batch = await tool.execute({
    action: "prepare_batch", leaseToken: "lease", preflight, parameters: [{ ref: "foo!", value: "sample" }],
  }, context);
  assert.deepEqual(batch.structuredContent, {
    status: "blocked", reason: "invalid-input",
    issues: publicIssues("ref", "parameters[0].ref"),
  });
  const plan = await tool.execute({
    action: "prepare_plan", leaseToken: "lease", preflight, discovery: { routes: [] },
    workflowTarget: { ...workflowTarget, workflowId: "wf!" },
    scenario: {
      scenarioId: "fixture", authorizationScope: "test window", preconditions: ["Empty"], syntheticData: ["sample"],
      target: { channel: "native-freefall", appName: "Fixture", syntheticMarker: "sample", privateModeBound: true },
      steps: [{ id: "read", description: "Read result", hasSideEffect: false }],
      checkpoints: [{ id: "result", description: "Visible", requiredEvidence: ["status"] }],
      forbiddenActions: ["Send"], stopConditions: ["Wrong app"], cleanupSteps: [],
    },
  }, context);
  assert.deepEqual(plan.structuredContent, {
    status: "blocked", reason: "invalid-input", issues: publicIssues("workflowId", "workflowTarget.workflowId"),
  });
}

test("desktop QA and Swarm preserve native Zod regex messages and issues in English", checkRegexDiagnostics);

test("desktop QA and Swarm preserve native Zod regex messages and issues in zhCN", async () => {
  const previous = { ...z.config() };
  try {
    z.config(z.locales.zhCN());
    await checkRegexDiagnostics();
  } finally {
    z.config(previous);
  }
});

test("flat strict JSON schemas expose all fields directly without references or unbounded task batches", async t => {
  const { boardTool, planTool } = await setup(t);
  assert.equal(planTool.name, "team_swarm_plan");
  assert.equal(boardTool.name, "team_swarm_board");
  for (const tool of [boardTool, planTool]) {
    assert.equal(tool.input, tool.inputSchema);
    const json = z.toJSONSchema(tool.inputSchema);
    assert.equal(json.type, "object");
    assert.equal(json.additionalProperties, false);
    assert.ok(json.properties?.operationId);
    assert.ok(!json.anyOf && !json.oneOf);
    const text = JSON.stringify(json);
    assert.doesNotMatch(text, /\$ref|\$defs/);
    assert.ok(Buffer.byteLength(text) < 4096);
    t.diagnostic(tool.name + " " + Buffer.byteLength(text) + " bytes");
  }
  const fields = z.toJSONSchema(planTool.inputSchema).properties;
  assert.partialDeepStrictEqual(fields, {
    tasks: { type: "array", maxItems: 12, items: { type: "object", additionalProperties: false } },
    fanout: { type: "object", additionalProperties: false },
  });
});

test("tools reject malformed input, secrets, invalid CAS and unavailable hosts without raw diagnostics", async t => {
  const { planTool, boardTool, execute, runtime, host } = await setup(t);
  const fanout = { roleId: "backend", count: 1, targets: ["x"], goalTemplate: "check", titlePrefix: "Review" };
  for (const input of [
    {}, { operationId: "empty", tasks: [] }, { ...plan, tasks: Array(13).fill(task) }, { ...plan, fanout },
    { ...plan, tasks: [{ ...task, branch: "main" }] }, { ...plan, tasks: [{ ...task, allowLeadSpawn: null }] },
    { ...plan, goal: "x".repeat(4097) }, { ...plan, tasks: [{ ...task, title: "Authorization: Bearer abc" }] },
    { operationId: "count", fanout: { ...fanout, count: 13 } }, { operationId: "targets", fanout: { ...fanout, count: 2 } },
    { operationId: "secret", fanout: { ...fanout, targets: ["api_key=private"] } },
  ]) {
    assert.equal(planTool.inputSchema.safeParse(input).success, false);
    const result = await execute(planTool, input);
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /Bearer|private/);
  }
  for (const input of [
    { action: "claim", taskId: "t", operationId: "claim" }, { action: "update", expectedVersion: 1, taskId: "t" },
    { action: "resolve", operationId: "resolve", expectedVersion: 1, resolution: "accept_contract" },
    { action: "read", limit: 257 }, { action: "read", extra: true }, { action: "read", limit: -1 },
    { action: "reset_corrupted" }, { action: "post", messageKind: "mention", operationId: "a", expectedVersion: 1, body: "test" },
    { action: "post", messageKind: "finding", operationId: "b", expectedVersion: 1, body: "token=private" },
    { action: "post", messageKind: "contract", operationId: "c", expectedVersion: 1, contractKey: "x", contractValue: "sk-private" },
  ]) {
    assert.equal(boardTool.inputSchema.safeParse(input).success, false);
    const result = await execute(boardTool, input);
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  assert.equal(runtime.getRootRunSnapshot("local", commander.id), null);
  for (const tool of [boardTool, planTool]) {
    const input = tool === boardTool ? { action: "read" } : plan;
    host.ready = false;
    assert.partialDeepStrictEqual(await execute(tool, input), { isError: true, structuredContent: { code: "SWARM_INACTIVE" } });
    host.ready = true;
    host.error = true;
    const result = await execute(tool, input);
    assert.partialDeepStrictEqual(result, { isError: true, structuredContent: { code: "HOST_UNAVAILABLE" } });
    assert.doesNotMatch(JSON.stringify(result), /private|stack|\/path/);
  }
});

test("fanout maps target scopes to stable, independent worktree instructions", async t => {
  const { dispatch } = await setup(t);
  const result = await dispatch(commander, {
    operationId: "batch", fanout: {
      roleId: "backend", count: 2, targets: ["api", "store"], titlePrefix: "Review", goalTemplate: "Check {scope}",
      isolation: "worktree", branchName: "review/{index}", baseBranch: "main",
    },
  });
  assert.equal(result.dispatches.length, 2);
  const [first, second] = result.dispatches;
  assert.notEqual(first.taskId, second.taskId);
  assert.notEqual(first.reservationId, second.reservationId);
  assert.match(first.createAgentParams.initialPrompt, /Check api/);
  assert.match(second.createAgentParams.initialPrompt, /Check store/);
  assert.partialDeepStrictEqual(first, { createWorkspaceParams: { branchName: "review/1", baseBranch: "refs/heads/main" } });
  assert.partialDeepStrictEqual(second, { createWorkspaceParams: { branchName: "review/2", baseBranch: "refs/heads/main" } });
});

test("Commander plans a worktree Lead, Lead delegates, Helper reports, Commander resolves integration and completes once", async t => {
  const { board, dispatch, execute, createAgent, boardTool, planTool, runtime } = await setup(t);
  const first = await dispatch(commander, {
    operationId: "start", goal: "Build",
    tasks: [{ ...task, title: "开发".repeat(100), goal: "实现".repeat(900), taskId: "lead", isolation: "worktree",
      branchName: "swarm/backend", baseBranch: "main", allowLeadSpawn: true, writePaths: ["server/api.ts"] }],
  });
  const [spec] = first.dispatches;
  assert.equal(spec.kind, "worktree");
  assert.deepEqual(spec.createWorkspaceParams, { isolation: "worktree", branchName: "swarm/backend", baseBranch: "refs/heads/main" });
  assert.equal(spec.createAgentParams.labels[SWARM_LABEL_KEYS.lead], "true");
  const lead = await createAgent(commander, spec, "developer");
  const claim = { action: "claim", operationId: "claim", taskId: "lead", expectedVersion: 1 };
  assert.partialDeepStrictEqual(await board(lead, claim), { taskVersion: 2, replayed: false });
  assert.partialDeepStrictEqual(await board(lead, claim), { taskVersion: 2, replayed: true });
  assert.partialDeepStrictEqual(await execute(boardTool, { ...claim, operationId: "stale" }, lead), {
    isError: true, structuredContent: { code: "VERSION_CONFLICT" },
  });
  assert.partialDeepStrictEqual(await execute(planTool, {
    operationId: "overlap", tasks: [{ ...task, taskId: "helper", writePaths: ["server/api.ts"] }],
  }, lead), { isError: true, structuredContent: { code: "BATCH_CONFLICT" } });
  const second = await dispatch(lead, {
    operationId: "delegate", tasks: [{ ...task, taskId: "helper", parentTaskId: "lead", writePaths: ["server/storage.ts"] }],
  });
  const helper = await createAgent(lead, second.dispatches[0], "implementer");
  assert.equal(helper.labels?.[SWARM_LABEL_KEYS.depth], "2");
  assert.equal(helper.labels?.[SWARM_LABEL_KEYS.lead], undefined);
  await board(helper, { ...claim, taskId: "helper" });
  const update = { action: "update", operationId: "progress", status: "in_progress", expectedVersion: 2, taskId: "helper" };
  assert.partialDeepStrictEqual(await board(helper, update), { taskVersion: 3 });
  const report = { action: "post", operationId: "report", taskId: "helper", expectedVersion: 3,
    messageKind: "finding", body: "All checks passed", toAgentId: lead.id };
  assert.partialDeepStrictEqual(await board(helper, report), { replayed: false });
  assert.partialDeepStrictEqual(await board(helper, report), { replayed: true });
  assert.partialDeepStrictEqual(await execute(boardTool, { ...report, body: "different" }, helper), {
    isError: true, structuredContent: { code: "OPERATION_ID_CONFLICT" },
  });
  const view = await board(lead, { action: "read" });
  assert.ok("messages" in view);
  assert.equal(view.messages[0].body, report.body);
  const done = { ...update, operationId: "finish", status: "done", expectedVersion: 3, evidence: "Tests passed" };
  await board(helper, done);
  await board(lead, { ...update, taskId: "lead" });
  await board(lead, { ...done, taskId: "lead" });
  const resolved = await board(commander, { action: "resolve", operationId: "accept", taskId: "lead",
    expectedVersion: 4, integrationStatus: "accepted" });
  assert.partialDeepStrictEqual(resolved, { taskVersion: 5 });
  const complete = { action: "complete_run", operationId: "end", expectedVersion: resolved.revision };
  const result = await board(commander, complete);
  assert.equal(result.status, "completed");
  assert.partialDeepStrictEqual(await board(commander, complete), { replayed: true, revision: result.revision });
  assert.equal(runtime.getRootRunSnapshot("local", commander.id)?.board.tasks[0].integrationStatus, "accepted");
});
