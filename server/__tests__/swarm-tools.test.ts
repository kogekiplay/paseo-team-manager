import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import * as contracts from "../../shared/contracts.ts";
import { BusinessProgressRecordSchema } from "../../shared/freefall-progress.ts";
import { WindowFeaturesSchema, WorkflowTargetSchema, WorkflowValueRefSchema } from "../../shared/freefall-workflow.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS, METADATA_KEYS } from "../../shared/settings.ts";
import { SwarmReservationTicketSchema } from "../../shared/swarm-capacity.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
import {
  detectSensitiveSwarmUrlUserinfo, sanitizeSwarmHint, sanitizeSwarmPublicSummary, SWARM_TICKET_LABEL_KEY,
} from "../../shared/swarm-plan.ts";
import { SWARM_LABEL_KEYS, SWARM_METADATA_KEYS } from "../../shared/swarm-scope.ts";
import { SwarmWatchdogWarningSchema } from "../../shared/swarm-watchdog.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "../desktop-qa-tool.ts";
import { consistentSwarmMarkers, resolveSwarmBinding, SWARM_GENERATION_LABEL, SWARM_ROOT_LABEL, type SwarmCreateRequest } from "../hooks.ts";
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

// create_agent accepts provider/model. The SDK hooks receive just the provider.
function hookProvider(spec: SwarmDispatch) {
  return spec.createAgentParams.provider.split("/", 1)[0];
}

function textPayload(text: string | undefined): SwarmPlanResult | SwarmBoardActionResult {
  assert.ok(text);
  const [summary, json, ...extra] = text.split("\n\n");
  assert.ok(summary && !/[\r\n]/.test(summary));
  assert.ok(json, "missing JSON after the Swarm summary");
  assert.deepEqual(extra, []);
  return JSON.parse(json);
}

async function setup(t: TestContext, targetConcurrency?: number) {
  const directory = await mkdtemp(join(tmpdir(), "swarm-tools-"));
  const [preset] = DEFAULT_TEAM_SETTINGS.presets;
  const settings = {
    ...DEFAULT_TEAM_SETTINGS,
    presets: [{ ...preset, members: preset.members.map(item => ({ ...item, provider: "codex", model: "main" })) }],
    swarmMode: buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, maxDepth: 2, ...(targetConcurrency && { concurrencyMode: "target", targetConcurrency }),
    }),
  };
  // This fixture exercises the v0.18 six-label protocol on an existing active window.
  delete settings.swarmMode.autoDispatch;
  delete settings.swarmMode.peerWake;
  const rows: Agent[] = [commander];
  const host = { ready: true, error: false, now: Date.now() };
  const branches = new Map<string, string>();
  const paseo = { workspaces: { ref: (id: string) => ({ refresh: async () => ({
    id, workspaceDirectory: directory, workspaceKind: "worktree", branch: branches.get(id), parentWorkspaceId: commander.workspaceId,
  }) }) }, agents: {
    ref: (id: string) => ({
      address: { serverId: "local" }, refresh: async () => ({ agent: rows.find(row => row.id === id) }),
    }),
    list: async () => {
      if (host.error) throw new Error("private host stack /path/to/private/key");
      return { entries: rows.map(agent => ({ agent })) };
    },
  } } as unknown as HostPaseoApi;
  const options = {
    directory, homeDir: "/home/test", isReady: () => host.ready, getSettings: () => settings, now: () => host.now,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [], appendSystemPrompt: true, limited: false, reasons: [] }),
  };
  const runtime = new SwarmRuntimeService(options);
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const boardTool = createSwarmBoardTool(runtime);
  const planTool = createSwarmPlanTool(runtime);
  const context = (agent: Agent): Context => ({ agent, paseo, notifications, signal: new AbortController().signal });
  async function execute(tool: Tool, input: unknown, caller: Agent = commander) {
    const result = await tool.execute(input, context(caller));
    // The simulated host below only gets text. Check the structured object before any host conversion.
    assert.ok(result.text);
    assert.deepEqual(result.structuredContent, textPayload(result.text));
    const [summary] = result.text.split("\n\n", 1);
    assert.equal(result.text, summary + "\n\n" + JSON.stringify(result.structuredContent));
    assert.doesNotMatch(result.text, /swarm-create-nonce|createNonce|private host stack|\/path\/to\/private\/key/);
    return result;
  }
  async function perform(tool: Tool, input: unknown, caller: Agent) {
    const result = await execute(tool, input, caller);
    assert.ok(result.text);
    assert.ok(!result.isError, result.text);
    assert.ok(result.text.includes("**"));
    const payload = textPayload(result.text);
    assert.ok(payload.ok);
    if (tool === planTool) {
      assert.ok("dispatches" in payload);
      if (payload.replayed) assert.match(result.text, /^\*\*蜂群计划\*\* · 已处理该操作，返回现有预留状态。\n\n/);
      else assert.match(result.text, /create_workspace.*create_agent.*subscribe_agent.*null/);
    }
    return payload;
  }
  async function dispatch(caller: Agent, input: unknown) {
    return await perform(planTool, input, caller) as Extract<SwarmPlanResult, { ok: true }>;
  }
  async function board(caller: Agent, input: unknown) {
    return await perform(boardTool, input, caller) as Extract<SwarmBoardActionResult, { ok: true }>;
  }
  async function failure(tool: Tool, input: unknown, caller: Agent = commander) {
    const result = await execute(tool, input, caller);
    assert.equal(result.isError, true);
    const payload = textPayload(result.text);
    assert.ok(!payload.ok);
    assert.equal(result.text?.split("\n\n")[0], "蜂群操作失败 · " + payload.code);
    return payload;
  }
  async function createAgent(parent: Agent, spec: SwarmDispatch, id: string) {
    const { createAgentParams, taskId, reservationId, subscribeAgentParams, expiresAtMs } = spec;
    assert.doesNotMatch(JSON.stringify(spec), /:null\b/);
    assert.equal(Object.hasOwn(createAgentParams, "metadata"), false);
    assert.ok(createAgentParams.title.length <= 60);
    assert.ok(createAgentParams.initialPrompt.length <= 1500);
    assert.equal(createAgentParams.labels[SWARM_LABEL_KEYS.taskId], taskId);
    assert.equal(createAgentParams.labels[SWARM_LABEL_KEYS.dispatchId], reservationId);
    assert.ok(expiresAtMs > host.now);
    assert.equal(subscribeAgentParams.agentId, "$createdAgentId");
    const params = nativeCreateParams.parse(spec.kind === "worktree"
      ? { ...createAgentParams, workspaceId: "tree-" + id } : createAgentParams);
    const workspaceId = params.workspaceId ?? parent.workspaceId!;
    if (spec.kind === "worktree") branches.set(workspaceId, spec.createWorkspaceParams.branchName);
    const row = {
      id, parentAgentId: parent.id, status: "running" as const, labels: params.labels, provider: hookProvider(spec),
      workspaceId, metadata: {}, title: params.title, background: false, cwd: directory,
    };
    rows.push(row);
    await runtime.onAgentCreated(paseo, row);
    const opened = await runtime.authorizeOpenBefore(paseo, {
      ...row, agentId: id, purpose: "interactive", reason: "create",
    }, { root: commander, parent, maxDepth: 2 });
    assert.ok(opened.authorized);
    return row;
  }
  return { runtime, options, planTool, boardTool, board, dispatch, execute, failure, createAgent, host, paseo, rows };
}

test("a text-only MCP host can dispatch, subscribe, retry and complete a worktree task using JSON receipts", async t => {
  const { planTool, boardTool, dispatch, board, failure, createAgent, rows, host } = await setup(t, 1);
  const input = { operationId: "start", tasks: [{
    ...task, isolation: "worktree", branchName: "swarm/api", baseBranch: "main", taskId: "api",
  }] };
  const first = await dispatch(commander, input);
  assert.equal(first.replayed, false);
  assert.equal(first.authoritativeCapacity.totalReserved, 1);
  const [spec] = first.dispatches;
  assert.equal(spec.kind, "worktree");
  assert.deepEqual(spec.createWorkspaceParams, {
    isolation: "worktree", branchName: "swarm/api", baseBranch: "refs/heads/main", title: spec.createAgentParams.title,
  });
  assert.partialDeepStrictEqual(await failure(planTool, plan), {
    code: "CAPACITY_EXCEEDED", authoritativeCapacity: first.authoritativeCapacity,
  });

  const created = await createAgent(commander, spec, "worker");
  const subscribeAgent = ({ agentId }: SwarmDispatch["subscribeAgentParams"]) => rows.find(row => row.id === agentId);
  const worker = subscribeAgent({ agentId: spec.subscribeAgentParams.agentId.replace("$createdAgentId", created.id) });
  assert.ok(worker);
  assert.equal(worker.id, created.id);
  const replay = await dispatch(commander, input);
  assert.partialDeepStrictEqual(replay, {
    replayed: true, tasks: [{ taskId: spec.taskId }], authoritativeCapacity: { totalReserved: 0 },
    existingReservations: [{ dispatchId: spec.dispatchId, status: "bound", boundAgentId: worker.id }],
  });
  assert.deepEqual(replay.dispatches, []);

  const view = await board(worker, { action: "read" });
  assert.ok("tasks" in view);
  const [{ taskId, version }] = view.tasks;
  assert.equal(taskId, first.tasks[0].taskId);
  const claim = { action: "claim", operationId: "claim", taskId, expectedVersion: version };
  const claimed = await board(worker, claim);
  assert.ok("taskVersion" in claimed);
  const stale = await failure(boardTool, { ...claim, operationId: "stale" }, worker);
  assert.equal(stale.code, "VERSION_CONFLICT");
  assert.ok("latestTask" in stale && stale.latestTask);
  assert.equal(stale.latestTask.version, claimed.taskVersion);
  assert.equal(stale.latestTask.ownerAgentId, worker.id);
  const progress = await board(worker, {
    action: "update", operationId: "start-work", taskId, expectedVersion: stale.latestTask.version, status: "in_progress",
  });
  assert.ok("taskVersion" in progress);
  const contractValue = "GET /api\n\n```json\n{\"ok\":true}\n```";
  const posted = await board(worker, {
    action: "post", operationId: "publish", taskId, expectedVersion: progress.taskVersion,
    messageKind: "contract", contractKey: "api-route", contractValue,
  });
  assert.ok("messageId" in posted);
  const review = await board(commander, { action: "read" });
  assert.ok("contracts" in review);
  assert.equal(review.messages[0].messageId, posted.messageId);
  assert.equal(review.contracts[0].body, contractValue);
  await board(commander, {
    action: "resolve", operationId: "accept", resolution: "accept_contract",
    contractKey: review.contracts[0].contractKey, expectedVersion: review.contracts[0].version,
  });
  const done = await board(worker, {
    action: "update", operationId: "finish", taskId, status: "done", expectedVersion: progress.taskVersion, evidence: "Tests pass",
  });
  const complete = await board(commander, { action: "complete_run", operationId: "end", expectedVersion: done.revision });
  assert.equal(complete.status, "completed");
  host.ready = false;
  const inactive = { ok: false, code: "SWARM_INACTIVE", retry: "no", hint: "请先启用蜂群并等待服务就绪。" };
  assert.deepEqual(await failure(planTool, plan), inactive);
  assert.deepEqual(await failure(boardTool, { action: "read" }), inactive);
});

test("team_swarm_board explains when static writes and dynamic claims are permitted", async t => {
  const { boardTool } = await setup(t);
  assert.ok(boardTool.description.includes(
    "仅任务含 claimScopes 时需用 claim_files、release_files（带 paths 与 attempt）动态认领；静态 writePaths 在 claim 任务后可直接写入，无需 claim_files。",
  ));
});

for (const { taskId, boundaries, hint } of [
  {
    taskId: "static", boundaries: { writePaths: ["export.ts"] },
    hint: "本任务使用静态 writePaths 授权（无 claimScopes），无需调用 claim_files；claim 任务后可直接写入 writePaths 范围内文件，勿因无 claimScopes 标记 blocked。",
  },
  {
    taskId: "read-only", boundaries: {},
    hint: "本任务为只读任务（无 writePaths 与 claimScopes），禁止写入或认领文件。",
  },
  {
    taskId: "mixed", boundaries: { writePaths: ["export.ts"], claimScopes: ["generated"] },
    hint: "请先 read 核对任务的 claimScopes，仅认领 claimScopes 范围内的动态文件；静态 writePaths 内文件无需 claim_files，claim 任务后可直接写入。",
  },
  {
    taskId: "dynamic", boundaries: { claimScopes: ["generated"] },
    hint: "请先 read 核对任务的 claimScopes，再认领范围内的文件。",
  },
]) {
  test("CLAIM_SCOPE_VIOLATION preserves the " + taskId + " task hint in both MCP channels", async t => {
    const { boardTool, board, dispatch, execute, createAgent } = await setup(t);
    const { dispatches } = await dispatch(commander, { operationId: "plan", tasks: [{ ...task, taskId, ...boundaries }] });
    const worker = await createAgent(commander, dispatches[0], "exporter");
    const claimed = await board(worker, { action: "claim", operationId: "claim", taskId, expectedVersion: 1 });
    assert.ok("taskVersion" in claimed);
    const result = await execute(boardTool, {
      action: "claim_files", operationId: "files", taskId, paths: ["export.ts"], attempt: 1, expectedVersion: claimed.taskVersion,
    }, worker);
    assert.equal(result.isError, true);
    assert.equal(sanitizeSwarmHint(hint), hint);
    const expected = { ok: false, code: "CLAIM_SCOPE_VIOLATION", retry: "read", hint };
    assert.deepEqual(result.structuredContent, expected);
    // The Paseo host forwards AgentToolResult.text as the first MCP text block.
    const content = [{ type: "text", text: result.text }];
    assert.deepEqual(textPayload(content[0].text), expected);
  });
}

test("both host validation and tool errors explain the field, limit and actual size", async t => {
  const { planTool, boardTool, failure } = await setup(t);
  const done = { action: "update", operationId: "end", status: "done", taskId: "one", claimId: "c", expectedVersion: 2 };
  for (const [tool, input, field, detail] of [
    [boardTool, { ...done, evidence: "x".repeat(1501) }, "evidence", /evidence.*1500.*1501/],
    [boardTool, done, "evidence", /done.*evidence/],
    [boardTool, { ...done, claimId: undefined }, "evidence", /done.*evidence/],
    [boardTool, { ...done, evidence: "ok", expectedVersion: undefined }, "expectedVersion", /claimVersion/],
    [boardTool, { action: "events", limit: 200 }, "limit", /100.*200/],
    [planTool, { ...plan, tasks: [{ ...task, title: "x".repeat(1501) }] }, "tasks.0.title", /1500.*1501/],
  ] as const) {
    const parsed = tool.inputSchema.safeParse(input);
    assert.ok(!parsed.success);
    assert.equal(parsed.error.issues[0].path.join("."), field);
    assert.match(parsed.error.issues[0].message, detail);
    const result = await failure(tool, input);
    assert.partialDeepStrictEqual(result, { code: "INVALID_INPUT", retry: "no", issues: [{ field }] });
    assert.ok("issues" in result && result.issues);
    assert.match(result.issues[0].reason, detail);
  }
  assert.ok(boardTool.inputSchema.safeParse({ ...done, claimId: undefined, summary: "verified" }).success);
  assert.ok(!boardTool.inputSchema.safeParse({ ...done, summary: "verified" }).success);
  const many = await failure(boardTool, { action: "post", messageKind: "contract", toTaskId: "one" });
  assert.ok("issues" in many && many.issues?.length === 3);
  const bad = await failure(planTool, { ...plan, tasks: [{ ...task, ["/path/to/private/key"]: "unsafe" }] });
  assert.doesNotMatch(JSON.stringify(bad), /unsafe|private/);
  const role = await failure(planTool, { ...plan, tasks: [{ ...task, roleId: "unknown" }] });
  assert.partialDeepStrictEqual(role, { code: "ROLE_MISMATCH", retry: "no" });
  assert.ok("hint" in role && role.hint?.includes("roleId"));
});

test("append-only posts can omit CAS, replay once and still enforce supplied versions and contract CAS", async t => {
  const { boardTool, failure, dispatch, board, createAgent } = await setup(t);
  const first = await dispatch(commander, { ...plan, tasks: [{ ...task, taskId: "api" }] });
  const worker = await createAgent(commander, first.dispatches[0], "worker");
  const claim = await board(worker, { action: "claim", operationId: "claim", taskId: "api", expectedVersion: 1 });
  assert.ok("taskVersion" in claim);
  const post = { action: "post", body: "Ready" };
  for (const messageKind of ["finding", "mention", "evidence", "blocker"]) {
    const input = { ...post, operationId: messageKind, messageKind, ...(messageKind === "mention" && { toAgentId: worker.id }) };
    const sent = await board(commander, input);
    assert.partialDeepStrictEqual(await board(commander, input), { replayed: true, revision: sent.revision });
  }
  const contract = { ...post, messageKind: "contract", contractKey: "api", operationId: "contract" };
  assert.partialDeepStrictEqual(await failure(boardTool, contract), { code: "INVALID_INPUT", issues: [{ field: "expectedVersion" }] });
  await board(worker, { ...contract, expectedVersion: claim.taskVersion });
  assert.partialDeepStrictEqual(await failure(boardTool, {
    action: "resolve", resolution: "accept_contract", operationId: "accept", contractKey: "api", expectedVersion: 99,
  }), { code: "VERSION_CONFLICT", expected: { name: "contractVersion", current: 1 }, currentStatus: "proposed" });
  const invalid = await failure(boardTool, { action: "update", operationId: "finish", taskId: "api",
    expectedVersion: claim.taskVersion, status: "done", evidence: "ok" }, worker);
  assert.partialDeepStrictEqual(invalid, { code: "INVALID_TRANSITION", retry: "read" });
  assert.ok("hint" in invalid && invalid.hint?.includes("in_progress"));
  const missing = await failure(boardTool, { ...post, messageKind: "finding", taskId: "missing", operationId: "bad" });
  assert.partialDeepStrictEqual(missing, { code: "TASK_NOT_FOUND", retry: "read" });
  assert.ok("hint" in missing && missing.hint?.includes("taskId"));
});

test("VERSION_CONFLICT gives plan, board read/events and write distinct public recovery instructions", async t => {
  const { runtime, planTool, boardTool, failure, dispatch } = await setup(t);
  const first = await dispatch(commander, plan);
  const planning = await failure(planTool, { ...plan, operationId: "retry", generation: first.generation + 1 });
  assert.equal(planning.code, "VERSION_CONFLICT");
  assert.ok("hint" in planning && typeof planning.hint === "string");
  const runConflict = {
    ok: false, code: "VERSION_CONFLICT", retry: "read", currentStatus: "active",
    runId: first.runId, generation: first.generation, hint: "请省略 runId 和 generation 执行 read，确认当前运行后再提交。",
  };
  assert.deepEqual(planning, runConflict);
  assert.doesNotMatch(JSON.stringify(planning), /scanSeq|STALE_SCAN|lastCommitted|watermark|水位/i);
  for (const action of ["read", "events"]) {
    const reading = await failure(boardTool, { action, runId: "unknown", generation: first.generation + 1 });
    assert.deepEqual(reading, runConflict);
  }
  const writing = await failure(boardTool, {
    operationId: "write", action: "post", messageKind: "finding", body: "Ready", expectedVersion: first.revision + 1,
  });
  assert.deepEqual(writing, {
    ok: false, code: "VERSION_CONFLICT", retry: "read", currentStatus: "active",
    expected: { name: "boardRevision", current: first.revision },
    hint: `当前 boardRevision 为 ${first.revision}，状态为 active。请先 read 核对，仍需操作时将 expectedVersion 设为该版本并使用新 operationId。`,
  });
  t.mock.method(runtime, "planSwarm", async () => ({ ok: false, code: "VERSION_CONFLICT" }));
  const race = await failure(planTool, plan);
  assert.partialDeepStrictEqual(race, { retry: "same" });
  assert.ok(!("expected" in race));
  assert.ok("hint" in race && race.hint?.includes("原样重试，operationId 不变"));
});

test("a text-only host receives the replacement run after reset_corrupted", async t => {
  const { runtime, options, dispatch, execute } = await setup(t);
  const original = await dispatch(commander, plan);
  await runtime.dispose();
  const [snapshot] = await readdir(options.directory);
  await writeFile(join(options.directory, snapshot), "{broken");
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  const result = await execute(createSwarmBoardTool(cold), {
    action: "reset_corrupted", operationId: "restore", expectedVersion: 0,
  });
  const restored = textPayload(result.text);
  assert.ok(restored.ok);
  assert.equal(restored.status, "active");
  assert.notEqual(restored.runId, original.runId);
});

const unavailableHost = { ok: false, code: "HOST_UNAVAILABLE", retry: "same", hint: "宿主暂时不可用，请稍后原样重试，operationId 不变。" };

test("serialization errors return a safe text-only HOST_UNAVAILABLE response", async t => {
  const { runtime, planTool, boardTool, failure } = await setup(t);
  const toJSON = () => { throw new Error("private host stack /path/to/private/key"); };
  t.mock.method(runtime, "planDispatch", async () => ({ ok: false, code: "VERSION_CONFLICT", toJSON }));
  t.mock.method(runtime, "executeBoardAction", async () => ({ ok: true, revision: 1, status: "active", toJSON }));
  assert.deepEqual(await failure(planTool, plan), unavailableHost);
  assert.deepEqual(await failure(boardTool, { action: "read" }), unavailableHost);
});

test("Swarm receipts reject missing or non-object JSON payloads", async t => {
  const { runtime, boardTool, failure } = await setup(t);
  for (const value of [undefined, null, false, 1, "active", [], {}]) {
    const stub = t.mock.method(runtime, "executeBoardAction", async () => ({
      ok: true, revision: 1, status: "active", toJSON() { return value; },
    }));
    assert.deepEqual(await failure(boardTool, { action: "read" }), unavailableHost);
    stub.mock.restore();
  }
});

test("Swarm receipts share normalized JSON values and keep multiline status out of the separator", async t => {
  const { runtime, boardTool, execute } = await setup(t);
  const status = "active\n\nwith\r\ndetails";
  t.mock.method(runtime, "executeBoardAction", async () => ({
    ok: true, revision: 1, status, score: NaN, values: [undefined, 1], omitted: undefined,
  }));
  const result = await execute(boardTool, { action: "read" });
  assert.match(result.text!, /^\*\*蜂群黑板\*\* · active with details · 修订 1\n\n/);
  assert.deepEqual(result.structuredContent, { ok: true, revision: 1, status, score: null, values: [null, 1] });
});

test("the Swarm wire boundary excludes private fields and preserves routes in legacy text", async t => {
  const { runtime, boardTool, execute } = await setup(t);
  t.mock.method(runtime, "executeBoardAction", async () => ({
    ok: true, revision: 1, status: "active", operationReceipts: [{ operationId: "private" }],
    reservations: [{ createNonce: "private" }], stack: "private host stack", nonce: "private", ticket: "private",
    workerPool: {}, workerDispatchJobs: [], poolOperationDigests: {}, executionLeases: [], assignmentOutbox: [],
    recipientBindings: [], dispatchJobs: [], manualBindings: [], pendingNotifications: [], deliveryState: {},
    ticketDigest: "private", configDigest: "private", planOperationDigests: {}, postOperationDigests: {},
    ledger: [], consumedWorkspaceId: "private", rawError: "private", stackTrace: "private", providerOptions: {},
    messages: [{ body: "See /path/to/private" }, { body: "Review src/nonce.ts" }],
    metadata: { [SWARM_METADATA_KEYS.createNonce]: "private", [SWARM_TICKET_LABEL_KEY]: "private" },
  }));
  const result = await execute(boardTool, { action: "read" });
  assert.deepEqual(result.structuredContent, {
    ok: true, revision: 1, status: "active", metadata: {},
    messages: [{ body: "See /path/to/private" }, { body: "Review src/nonce.ts" }],
  });
});

test("only a fresh manual plan exposes its required create_agent ticket label", async t => {
  const { planTool, boardTool, execute } = await setup(t);
  const input = { ...plan, autoDispatch: false };
  const first = textPayload((await execute(planTool, input)).text);
  assert.ok(first.ok && "dispatches" in first);
  const ticket = first.dispatches[0].createAgentParams.labels[SWARM_TICKET_LABEL_KEY];
  assert.ok(ticket && ticket !== "[REDACTED]");
  const read = await execute(boardTool, { action: "read" });
  const replay = await execute(planTool, input);
  assert.equal(JSON.stringify([read, replay]).includes(ticket), false);
});

test("board prose retains instructions around host paths, including array elements", async t => {
  const { runtime, boardTool, execute } = await setup(t);
  const paths = [
    "C:\\Users\\dev\\model.blend", "D:/work/spec.md", "\\\\host\\share\\a.txt",
    "/Users/alice/ref.png", "file:///Users/alice/a.md", "/tmp/a", "/var/log/a",
  ];
  const fields = (path: string) => ({
    goal: "读取 “" + path + "”，保留 GET /api/v1/users 和 src/app.ts。",
    forbidden: ["禁止删除", "Do not change " + path + ", or references/incoming/v1", "Do not change " + path],
    decisions: ["参考：‘" + path + "’；仅导出模型", "参考：" + path + "；仅导出模型", "读取 " + path + "，保留布局"],
    acceptance: ['Check ("' + path + '") before signing off.'],
    blueprintRefs: [path], messages: [{ body: 'review "' + path + '", then publish' }],
    evidence: "Verified " + path + "\nTests passed.",
  });
  const payload = {
    ok: true, revision: 1, status: "active", tasks: paths.map(fields), messages: [],
    summary: "Copy \"C:\\Users\\Test User\\a.blend\" to /tmp/example.blend.",
  };
  t.mock.method(runtime, "executeBoardAction", async () => payload);
  const result = await execute(boardTool, { action: "read" });
  assert.deepEqual(result.structuredContent, payload);
});

test("HTTP requests are readable in instructions while identifiers stay strict", async t => {
  const { runtime, boardTool, execute } = await setup(t);
  const requests = ["GET /updates", "POST /api/v1", "GET /Users/alice/key.txt", "PUT /tmp/report", "GET /api\\private"];
  t.mock.method(runtime, "executeBoardAction", async () => ({
    ok: true, revision: 1, status: "active", messages: [], decisions: requests, writePaths: requests,
    acceptance: [{ toJSON: () => "Bearer example" }, { taskId: "/updates", body: "/updates" }],
    tasks: requests.map(request => ({ body: request, taskId: request })),
  }));
  const result = await execute(boardTool, { action: "read" });
  assert.deepEqual(result.structuredContent, {
    ok: true, revision: 1, status: "active", messages: [], decisions: requests, writePaths: requests.map(() => "[REDACTED]"),
    acceptance: ["[REDACTED]", { taskId: "[REDACTED]", body: "/updates" }],
    tasks: requests.map(body => ({ body, taskId: "[REDACTED]" })),
  });
});

const productionInstructions = [
  "3. /updates：在 1440×900 和 390×844 下...",
  "不会向 /api/v1 发出写请求",
  "打开数字孪生（/digital-twin 和 /reports/m4/factory-twin）",
  "用 /downloads/SHA256SUMS.txt 核对",
  "注意：用户的 /Applications/杨铜使能平台.app 是 1.9.0（63）",
  "1. 只读查看已安装的客户端 C:\\Users\\q9816\\AppData\\Local\\com.tlytelec.momreports，记录版本和 Build",
  "2. 用 /opt/homebrew/share/android-commandlinetools/emulator/emulator 启动 AVD",
  "相关接口 /api/v1/admin/meal-tv-poster、/api/v1/tv-displays/poster",
];

test("production instructions survive plan, post and read on both MCP channels and workspace projections", async t => {
  const { planTool, board, execute, runtime, paseo } = await setup(t);
  const goal = productionInstructions.join("\n");
  const title = productionInstructions[0];
  const notes = { acceptance: productionInstructions, nonGoals: productionInstructions };
  const planned = await execute(planTool, {
    ...plan, autoDispatch: true, brief: goal, briefAcceptance: notes.acceptance, briefNonGoals: notes.nonGoals,
    tasks: [{ ...task, title, goal, acceptance: productionInstructions, forbidden: productionInstructions,
      decisions: productionInstructions, blueprintRefs: productionInstructions }],
  });
  const receipt = textPayload(planned.text);
  assert.ok(receipt.ok);
  let revision = receipt.revision;
  // Distinct summaries make a projection that substitutes them for the body visible.
  const summaries = [...productionInstructions.slice(1), productionInstructions[0]];
  for (const [index, body] of productionInstructions.entries()) {
    const post = await board(commander, {
      action: "post", operationId: "field-" + index, expectedVersion: revision,
      messageKind: "finding", body, summary: summaries[index],
    });
    revision = post.revision;
  }
  const read = await board(commander, { action: "read" });
  assert.ok("messages" in read);
  const detail = await board(commander, { action: "read", taskId: read.tasks[0].taskId });
  assert.partialDeepStrictEqual(detail, {
    brief: { goal, ...notes },
    tasks: [{ title, goal, acceptance: productionInstructions, forbidden: productionInstructions,
      decisions: productionInstructions, blueprintRefs: productionInstructions }],
  });
  assert.deepEqual(read.messages.map(message => message.body), productionInstructions);
  assert.deepEqual(read.messages.map(message => message.summary), summaries);
  const panel = await runtime.getWorkspaceBoardSummary(paseo, commander.id);
  const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, commander.id, { dashboardVersion: 1 });
  const expected = { brief: { goal, ...notes }, tasks: [{ title }] };
  assert.partialDeepStrictEqual(panel, expected);
  assert.partialDeepStrictEqual(snapshot?.summary, expected);
  assert.deepEqual(panel?.recentMessages.map(message => message.body), productionInstructions);
  assert.deepEqual(snapshot?.summary?.recentMessages.map(message => message.body), productionInstructions);
});

const ambiguousHostInstructions = [
  ...[",", ";", "!", "?"].flatMap(mark => [
    "Open file:///Users/alice/Acme" + mark + "%20Inc then export",
    "Open file:///Users/alice/Acme" + mark + " Inc then export",
    "Open file:///Users/alice/Acme" + mark + "Inc then export",
    "review /tmp/ref" + mark + " then publish",
  ]),
  "Open /tmp/Acme North%20Inc then export",
  "Open /tmp/Acme>Inc then export",
  'GET "/Users/alice/key.txt"', "POST '/tmp/secret'", "DELETE `/tmp/secret`", 'GET "C:\\Users\\dev\\a.txt"',
  "HEAD “/tmp/secret”", "OPTIONS ‘file:///tmp/secret’",
];

const readablePathCases = [
  "Do not change C:\\Users\\dev\\model.blend", "Verified /Users/alice/ref.png\nTests passed.",
  'Copy "C:\\Users\\Test User\\a.blend" to /tmp/example.blend.', "Verified /tmp/Acme。  \nNext",
  "Open /tmp/Acme. North Division", "Open /tmp/Acme，North Division", "Open /tmp/Acme。North Division",
  "Open /tmp/Acme North Division", "Open /tmp/Acme！", "Ready!/Users/Example/session-notes",
  "就绪！/Users/Example/session-notes", "Done./Users/Example/session-notes", "Ready!/path/to/private",
  "就绪！/path/to/private", "Ready!C:\\Users\\a", "“/Users/Example/Acme North Division”",
  "‘/tmp/Acme North Division’", "“/Users/Example/Acme North Division", "‘/tmp/Acme North Division”",
  "“/tmp/ref", "/tmp/Acme North Division", "/Users/alice/我的 目录", "Read /tmp/ref then publish",
  'Read "/tmp/ref" then publish', "Read /tmp/ref then /tmp/next", "Read “/tmp/ref” then /tmp/next.",
  "读取 /tmp/Acme，保留布局", "参考：/tmp/a；仅导出", "读取 “/tmp/a”，保留说明", "参考：‘/tmp/a’；仅导出",
  "./tmp/a\\private", "Ready!./tmp/a\\\\host\\share",
  ...["https://example.com:abc", "https://example.com:99999", "https://example.com!", "https://"]
    .map(prefix => prefix + "/Users/Example/a"),
  "https://example.com/abc\\private", "https://example.com/file:///Users/alice/key.txt",
  "./tmp/a", "../tmp/a", "src/Users/app.ts", "foo.bar/tmp/a", "https://example.com/Users/foo",
  "Ready!./tmp/a", "就绪！../tmp/a", "Ready!../src/(group)/[id]/view.ts", "https://example.com/!/Users/a",
  "https://example.com?next=/Users/a", "https://example.com/docs_(v2)/Users/a",
  "(https://example.com/wiki/Foo_(bar)/Users/a)", "https://example.com#section", "https://[::1]:8443/v1",
  "See (https://example.com/wiki/Foo_(bar)).", "[https://[::1]:8443/v1?q=[ok]]!",
  "See {https://example.com/docs_(v2)/Users/a}, then https://example.com?next=/Users/a.",
  "http://localhost:3000/!/tmp/a", "GET /api/v1/users", "POST /v2/users",
];

test("literal prose reaches the manual first prompt, worker read and review handoff", async t => {
  const { dispatch, createAgent, board } = await setup(t);
  const taskId = "literal";
  const notes = {
    title: "TypeError: 调查 /updates", goal: "KeyError: 'key'\n\tat run (/tmp/app.ts:1:2)",
    acceptance: ["stack: 捕获上游错误"], decisions: ["读取 process.env.MODE"],
    forbidden: ["diff --git a/app.ts b/app.ts"], blueprintRefs: ["env: /tmp/plan.md"],
  };
  const brief = "DbError: 检查数据源";
  const briefAcceptance = ["stackTrace: /tmp/stack"];
  const briefNonGoals = ["忽略 providerOptions: legacy"];
  const spec = { ...task, ...notes, taskId };
  const first = await dispatch(commander, {
    operationId: "start", tasks: [spec], brief, briefAcceptance, briefNonGoals,
  });
  const prompt = first.dispatches[0].createAgentParams.initialPrompt;
  for (const line of [brief, ...Object.values(notes).flat()]) assert.ok(prompt.includes(line), prompt);
  const worker = await createAgent(commander, first.dispatches[0], "worker");
  const read = { action: "read", taskId };
  assert.partialDeepStrictEqual(await board(worker, read), {
    tasks: [notes], brief: { goal: brief, acceptance: briefAcceptance, nonGoals: briefNonGoals },
  });
  await board(worker, { action: "claim", operationId: "take", taskId, expectedVersion: 1 });
  const update = { action: "update", taskId };
  const progressNote = "stack: /tmp/trace\n\tTypeError: missing";
  await board(worker, { ...update, operationId: "working", expectedVersion: 2, status: "in_progress", summary: progressNote });
  const blocker = "env: missing /tmp/setup";
  await board(worker, { ...update, operationId: "block", expectedVersion: 3, status: "blocked", blocker });
  const summary = "providerOptions: 调试说明";
  const body = "diff --git a/app b/app\n+console.log(process.env.MODE)";
  const post = { action: "post", taskId, expectedVersion: 4 };
  await board(worker, { ...post, operationId: "info", messageKind: "finding", body, summary });
  const contract = { title: "KeyError: /tmp/contract", body: "DbError: ".padEnd(1600, "字") };
  await board(worker, { ...post, operationId: "spec", messageKind: "contract", contractKey: "schema",
    contractValue: contract.body, summary: contract.title });
  assert.partialDeepStrictEqual(await board(commander, read), {
    tasks: [{ ...notes, blocker, progressNote }], contracts: [contract], messages: [{ body, summary }, { kind: "contract" }],
  });
  await board(worker, { ...update, operationId: "resume", expectedVersion: 4, status: "in_progress" });
  const evidence = "TypeError: 已解决，见 /tmp/output".padEnd(1500, "。");
  await board(worker, { ...update, operationId: "done", expectedVersion: 5, status: "done", evidence });
  assert.partialDeepStrictEqual(await board(commander, { ...read, includeCompleted: true }), { tasks: [{ evidence }] });
  const feedback = "KeyError: 重查 /tmp/trace\n\tstack: 第三行";
  await board(commander, { action: "send_back", taskId, attempt: 1, expectedVersion: 6, operationId: "return", feedback });
  assert.partialDeepStrictEqual(await board(commander, read), { tasks: [{ feedback }] });
  const retry = await dispatch(commander, { operationId: "retry", tasks: [spec] });
  assert.ok(retry.dispatches[0].createAgentParams.initialPrompt.includes(feedback));
});

test("sensitive prose is rejected by field before storage and benign controls are removed once", async t => {
  const { planTool, boardTool, failure, dispatch, board, options, runtime } = await setup(t);
  const secret = "non\u202ece=fixture";
  function check(result: Awaited<ReturnType<typeof failure>>, field: string) {
    assert.equal(result.code, "SENSITIVE_CONTENT_REJECTED");
    assert.ok("issues" in result && result.issues);
    assert.equal(result.issues[0].field, field);
    assert.match(result.issues[0].reason, /一次性随机数/);
    assert.doesNotMatch(JSON.stringify(result), /fixture/);
  }
  for (const [path, fields] of [
    ["title", { title: secret }], ["goal", { goal: secret }], ["acceptance.0", { acceptance: [secret] }],
    ["forbidden.0", { forbidden: [secret] }], ["decisions.0", { decisions: [secret] }],
    ["blueprintRefs.0", { blueprintRefs: [secret] }], ["slots.0.goal", { claimMode: "collaborative", slots: [{ goal: secret }, {}] }],
  ] as const) {
    check(await failure(planTool, { ...plan, tasks: [{ ...task, ...fields }] }), "tasks.0." + path);
  }
  const base = { operationId: "write", taskId: "one", expectedVersion: 1 };
  for (const [field, input] of [
    ["brief", { action: "set_brief", brief: secret }],
    ["briefAcceptance.0", { action: "set_brief", brief: "Review", briefAcceptance: [secret] }],
    ["feedback", { action: "send_back", attempt: 1, feedback: secret }],
    ["evidence", { action: "update", status: "done", evidence: secret }],
    ["blocker", { action: "update", status: "blocked", blocker: secret }],
    ["summary", { action: "update", status: "in_progress", summary: secret }],
    ["body", { action: "post", messageKind: "finding", body: secret }],
    ["contractValue", { action: "post", messageKind: "contract", contractKey: "schema", contractValue: secret }],
  ] as const) {
    check(await failure(boardTool, { ...base, ...input }), field);
  }
  const invalid = await failure(planTool, { ...plan, tasks: [{ ...task, acceptance: ["a\x00b"] }] });
  assert.ok("issues" in invalid && invalid.issues);
  assert.equal(invalid.issues[0].field, "tasks.0.acceptance.0");
  assert.match(invalid.issues[0].reason, /控制字符/);
  assert.deepEqual(await readdir(options.directory), []);
  const raw = "Type\u202eError:\x00 /tmp/a\ud800\n\tok";
  const clean = "TypeError: /tmp/a\n\tok";
  await dispatch(commander, { ...plan, tasks: [{ ...task, taskId: "one", goal: raw }], brief: raw });
  await board(commander, { ...base, action: "post", messageKind: "finding", body: raw });
  const stored = runtime.getRootRunSnapshot("local", commander.id)!.board;
  assert.equal(stored.messages[0].body, clean);
  assert.equal(stored.tasks[0].goal, clean);
  assert.partialDeepStrictEqual(await board(commander, { action: "read", taskId: "one" }),
    { brief: { goal: clean }, tasks: [{ goal: clean }], messages: [{ body: clean }] });
});

test("automatic handoffs preserve paths regardless of punctuation, quoting or trailing text", async t => {
  const { execute, planTool, board } = await setup(t);
  const notes = {
    goal: ambiguousHostInstructions[0], forbidden: ambiguousHostInstructions, acceptance: readablePathCases,
    decisions: ["GET /api/v1", "POST /v2/users", 'Read "/Users/Jane, Mary Doe/file.blend", then edit src/app.ts'],
  };
  const planned = await execute(planTool, {
    operationId: "automatic", autoDispatch: true, tasks: [{ ...task, ...notes }],
  });
  assert.partialDeepStrictEqual(planned.structuredContent, { ok: true });
  const index = await board(commander, { action: "read" });
  assert.ok("tasks" in index);
  assert.partialDeepStrictEqual(await board(commander, { action: "read", taskId: index.tasks[0].taskId }), { tasks: [notes] });
});

test("dashboard uses a message body even when its summary names a prompt field", async t => {
  const { dispatch, board, runtime, paseo } = await setup(t);
  let { revision } = await dispatch(commander, plan);
  const summaries = ["initialPrompt: see /api", "systemPrompt: /tmp/data", "handoff: /tmp/data", "contractValue: /tmp/data"];
  for (const summary of summaries) {
    const posted = await board(commander, {
      action: "post", operationId: "private-" + revision, expectedVersion: revision,
      messageKind: "finding", body: "Details", summary,
    });
    revision = posted.revision;
  }
  const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, commander.id, { dashboardVersion: 1 });
  assert.deepEqual(snapshot?.summary?.recentMessages.map(message => message.body), summaries.map(() => "Details"));
});

test("board post and read preserve paths and user-authored diagnostics", async t => {
  const { dispatch, board } = await setup(t);
  let { revision } = await dispatch(commander, plan);
  const instructions = [
    ...readablePathCases, ...ambiguousHostInstructions,
    "GET /data/alice/key.txt", "GET /Users/alice/key.txt", "GET /api/v1, POST D:/work/spec.md",
    "PUT C:\\Users\\dev\\model.blend", "PATCH \\\\host\\share\\a.txt", "DELETE file:///Users/alice/a.md",
    "GET /api/../private", "GET /api/ok\\private", "GET /api-private/secret",
    "See /Users/Jane Mary Doe/a then export", "Open file:///Users/Jane Mary Doe/a.md now",
    ...[",", ";", "!", "?"].map(mark => "Open file:///Users/Jane" + mark + " Mary Doe/file.blend then export"),
    'Read "/Users/Jane, Mary Doe/file.blend", then edit src/app.ts', "Open C:\\Users\\Jane (2)\\file (1).blend now",
    "Open /tmp/a then export the asset [2]", "Read /tmp/a and check the final file.md",
    'Read "/Users/Jane Mary Doe/a" then edit src/app.ts', 'Open "C:\\Users\\Jane Mary Doe\\file (2).blend"',
    "请参考 C:\\dev\\spec.md，禁止修改 /Users/alice/worktree", "src/app.ts", "src/界面/app.ts",
    "src/(group)/app.ts", "nonce binding /tmp/private",
  ];
  const expected = [...instructions, "diff --git a/file b/file", "at run (/tmp/app.ts:1:2)", "stackTrace: /tmp/log"];
  for (const body of expected) {
    const posted = await board(commander, {
      action: "post", operationId: "post-" + revision, expectedVersion: revision,
      messageKind: "finding", body, summary: body,
    });
    revision = posted.revision;
  }
  const payload = await board(commander, { action: "read", limit: expected.length });
  assert.ok("messages" in payload);
  assert.deepEqual(payload.messages.map(message => message.body), expected);
  assert.ok(payload.messages.every(message => !("summary" in message)));
});

test("automatic acceptance and posted messages preserve URLs next to paths and localized text", async t => {
  const { board, boardTool, planTool, execute } = await setup(t);
  const maxLabel = "a".repeat(63);
  const maxHost = [maxLabel, maxLabel, maxLabel, "b".repeat(61)].join(".");
  const cases = [
    "alice@example.com", "mailto:alice@example.com", "note:alice@example.com", "git@github.com:org/repo",
    "https://example.com/docs and alice@example.com", "https://example.com/docs\nContact alice@example.com",
    "https://example.com and alice@example.com", "https://example.com. Contact alice@example.com",
    "See <https://example.test> (alice@example.test)", "(https://example.test) (alice@example.test)",
    '"https://example.test" alice@example.test', "See https://example.test, contact alice@example.com or bob@example.com",
    "“https://example.test” alice@example.test", "See https://example.test, contact alice@example.com",
    "See <https://example.test> Contact: alice@example.test",
    "See <https://example.test:8443> Contact: alice@example.test",
    "See (https://example.test) Email: alice@example.test",
    "See <https://example.test> contact demo:word pair@final.test",
    "See https://example.test:8443, contact alice@example.com",
    "See <https://example.test> Contact: alice@example.test?",
    "See <https://example.test> Contact: (alice@example.test)?",
    "See <https://example.test> Contact: alice@example.test? Please reply.",
    "See https://example.test, contact (alice@example.com)?",
    "See <https://example.test> Contact: alice@example.test ?mode=review",
    "See <https://example.test> Contact: [“first.last+qa_2@sub-1.example.co”]?",
    "https://example.com\nContact alice@example.com",
    "資料/assets/logo.svg", "前端/src/app.ts",
    "資料/界面/组件.ts", "文档/设计/接口.md", "https://example.test/report（./Users/fixture/private.txt",
    "https://example.test/report（section/sub/file.ts",
    "开/关", "中/英文", "读/写", "成功/失败", "支持中/英双语", "请检查./Users/fixture/private.txt",
    "src/bin/cli.ts", "P0/P1/P2",
    "https://[::1]:8443/v1", "http://localhost:3000/v1",
    "https://sub-1.example.com/v1", "http://127.0.0.1/v1", "https://xn--bcher-kva.example./v1",
    "https://" + maxHost + "./v1", "https://example.com/O'Connor/Users/a",
    "https://example.com/文档（v2）/Users/a", "（https://example.com/文档（v2）/Users/a）",
    "https://example.com/报告（甲，乙。）/Users/a", "（https://example.com/报告（甲，乙）/Users/a）",
    "https://example.com/报告（甲[乙；丙]！？、：.!）/Users/a",
    "https://example.com/a，https://example.com/文档（甲，乙）/Users/a",
    "'https://example.com/Users/a'", "https://example.com/a?to=alice@example.com",
    ...["example..test", "-example.test", "example-.test", "a_b.test", ".example.test", "example.com!",
      maxLabel + "a.test", maxHost + "b"].map(host => "https://" + host + "/Users/Example/a"),
    "'https://example.com/a'/Users/Example/a",
    "(https://example.com/a)/Users/Example/a",
    "（https://example.com/a）/Users/Example/a",
    "https://example.com/a，/Users/Example/a",
    "https://example.com/a（未闭合，/Users/Example/a",
    "请检查/Users/fixture/private.txt",
    "请检查/Users/测试/私有.txt",
    "请检查 /secret/private.txt",
    "Read /custom/secret.txt",
    "请检查/etc/hosts",
    "请检查C:\\Users\\fixture\\private.txt",
    "请检查/etc/fixture",
    "请检查C:\\Users\\fixture",
    "请检查file:///tmp/private.txt",
    "请检查\\\\server\\share",
    "请检查/Users/fixture/private.txt 然后发布",
    "https://example.test/报告（未闭合/Users/fixture/private.txt",
    "https://example.test/report（section/Users/fixture/private.txt",
    "https://example.test/report(section/etc/passwd",
    "https://example.test/报告（未闭合，/secret/private.txt",
  ];
  const planned = await execute(planTool, {
    ...plan, autoDispatch: true,
    tasks: [cases.slice(0, 32), cases.slice(32)].map((batch, index) => ({
      ...task, taskId: "urls-" + index, acceptance: batch,
    })),
  });
  const payload = textPayload(planned.text);
  assert.ok(payload.ok);
  let revision = payload.revision;
  for (const body of cases) {
    const posted = await board(commander, {
      action: "post", operationId: "url-" + revision, expectedVersion: revision,
      messageKind: "finding", body, summary: body,
    });
    revision = posted.revision;
  }
  const read = await execute(boardTool, { action: "read", limit: cases.length });
  const result = textPayload(read.text);
  assert.ok(result.ok && "messages" in result);
  for (const [index, row] of result.tasks.entries()) {
    const detail = await execute(boardTool, { action: "read", taskId: row.taskId });
    assert.partialDeepStrictEqual(textPayload(detail.text), {
      tasks: [{ acceptance: index === 0 ? cases.slice(0, 32) : cases.slice(32) }],
    });
  }
  assert.deepEqual(result.messages.map(message => message.body), cases);
  assert.ok(result.messages.every(message => !("summary" in message)));
  assert.deepEqual(read.structuredContent, result);
});

const ambiguousContacts = [
  "See <https://example.test> Contact: alice@example.test?mode=review",
  "See <https://example.test> Contact: alice@example.test \t?mode=review",
  "See <https://example.test> Contact: (alice@example.test)\r\n?mode=review",
  "https://example.test:8443, contact user@final.test)?mode=review",
  "https://example.test:8443, contact (user@final.test)?mode=review",
  "https://example.test:8443, contact (user@final.test)/a",
  "https://example.test, contact user@final.test)?",
  "https://example.test, contact ([user@final.test)]?",
  "https://example.test, contact user@final.test”",
  "https://example.test, contact .fixture@final.test",
  "https://example.test, contact fixture.@final.test",
  "https://example.test, contact first..last@final.test",
  "https://example.test, contact user@-final.test",
  "https://example.test, contact user@final.t",
  "https://example.test:8443\n.fixture@final.test",
  "https://example.test:8443\r\n.fixture@final.test",
  "https://example.test:8443\nfixture@final.test",
  "https://example.test:8443\ncontact alice@final.test",
  "https://example.test\nfixture@final.test",
  "https://example.test\r\n\tfixture@final.test",
];

const legacyUrls = [
  "https://example.test:8443 contact user@final.test\t?mode=review",
  "https://example.test:8443 contact user@final.test",
  "https://example.test contact user@final.test\t?mode=review",
  "https://example.test, contact alice@example.com\t/a",
  "https://example.test, contact alice@example.com\n?x=1",
  "<https://example.test> user@final.test\t?x=1",
  "<https://example.test> user:pass@evil.test",
  "<https://example.test> @evil.test",
  "https://example.test contact demo:word pair@final.test",
  "https://example.test> (alice@example.test)",
  "(https://example.test> alice@example.test",
  "https://example.test contact user@example.test,@final.test/a",
  "https://example.test contact user@example.test,bob@final.test/a",
  "https://Fixture User@example.test/a", "See https://Fixture User@example.test/a today",
  "https://alice@example.com/a", "https://alice:@example.com/a", "https://@example.com/a",
  "https:alice@example.com/a", "https:alice:pass@example.com/a", "https:@example.com/a",
  "https://al\tice:pass@example.com/a", "https://al\tice@example.com/a",
  "Read\thttps:alice@example.com/a", "See\nhttps:@example.com/a", "ht\ttps:alice@example.com/a",
];

test("credential URLs are rejected on input and fully redacted on both board output channels", async t => {
  const { runtime, boardTool, planTool, execute } = await setup(t);
  const texts = [
    ...legacyUrls, "https://user:example@example.com/a", "https://:example@example.com/a",
    "https:alice:@example.com/a", "https://al\r\nice@example.com/a", "postgresql://user@host/db",
    "ws:alice@example.com", "wss:@example.com", "ftp:alice@example.com",
  ].map(url => "See " + url + " for details");
  texts.push(...ambiguousContacts);
  for (const text of texts) {
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), true);
    assert.equal(sanitizeSwarmPublicSummary(text), "[REDACTED]");
    const post = { action: "post", messageKind: "finding", operationId: "credentials", expectedVersion: 1 };
    const auto = { ...plan, autoDispatch: true, tasks: [{ ...task, acceptance: [text] }] };
    for (const [tool, input] of [
      [boardTool, { ...post, body: text }], [boardTool, { ...post, summary: text }], [planTool, auto],
    ] as const) {
      assert.equal(tool.inputSchema.safeParse(input).success, false, text);
      const rejected = await execute(tool, input);
      assert.partialDeepStrictEqual(rejected, { isError: true, structuredContent: { code: "SENSITIVE_CONTENT_REJECTED" } });
      assert.doesNotMatch(JSON.stringify(rejected), /Fixture|alice|user:|example\.(?:com|test)|final\.test/);
    }
  }
  t.mock.method(runtime, "executeBoardAction", async () => ({
    ok: true, status: "active", revision: 1, messages: texts.map(text => ({ body: text, summary: text })),
    tasks: [{ acceptance: texts }],
  }));
  const read = await execute(boardTool, { action: "read" });
  assert.partialDeepStrictEqual(read.structuredContent, {
    messages: texts.map(() => ({ body: "[REDACTED]", summary: "[REDACTED]" })),
    tasks: [{ acceptance: texts.map(() => "[REDACTED]") }],
  });
  assert.doesNotMatch(read.text!, /Fixture|alice|user:|example\.(?:com|test)|final\.test/);
  assert.deepEqual(textPayload(read.text), read.structuredContent);
});

test("all board write fields reject URL userinfo before touching the run", async t => {
  const { runtime, paseo, options } = await setup(t);
  const text = "https:alice@example.com/a";
  const base = { operationId: "userinfo", expectedVersion: 1 };
  for (const [field, data] of [
    ["brief", { action: "set_brief", brief: text }],
    ["briefNonGoals.0", { action: "set_brief", brief: "Review", briefNonGoals: [text] }],
    ["feedback", { action: "send_back", taskId: "one", attempt: 1, feedback: text }],
    ["evidence", { action: "update", taskId: "one", status: "done", evidence: text }],
    ["summary", { action: "resolve", taskId: "one", resolution: "unblock_task", summary: text }],
    ["contractValue", { action: "post", messageKind: "contract", contractKey: "key", contractValue: text }],
    ["toRoleId", { action: "post", messageKind: "mention", toRoleId: text, body: "Hi" }],
  ] as const) {
    assert.deepEqual(await runtime.executeBoardAction(paseo, commander, { ...base, ...data }),
      { ok: false, code: "SENSITIVE_CONTENT_REJECTED", issues: [{ field, reason: "链接中疑似带有账号或密码，请移除后重新提交。" }] });
  }
  assert.deepEqual(await readdir(options.directory), []);
});

test("a fanout template cannot assemble userinfo from separately valid inputs", async t => {
  const { runtime, paseo } = await setup(t);
  const result = await runtime.planDispatch(paseo, commander, {
    operationId: "fanout", fanout: {
      roleId: "backend", count: 1, titlePrefix: "Test", goalTemplate: "Open https:{scope}", targets: ["alice@example.com/a"],
    },
  });
  assert.deepEqual(result, { ok: false, code: "SENSITIVE_CONTENT_REJECTED", issues: [
    { field: "fanout.goalTemplate", reason: "链接中疑似带有账号或密码，请移除后重新提交。" },
  ] });
});

test("panel, Dashboard and both board channels preserve task and Brief paths", async t => {
  const { runtime, planTool, boardTool, execute, paseo } = await setup(t);
  const planResult = await execute(planTool, {
    ...plan, autoDispatch: true,
    brief: "请检查/Users/fixture/private.txt", briefAcceptance: ["读取/etc/fixture", "读/写"],
    briefNonGoals: ["Skip /tmp/fixture with suffix"],
    tasks: [{ ...task, title: "Review /Users/fixture/private.txt", acceptance: ["请检查/Users/fixture/private.txt"] }],
  });
  assert.partialDeepStrictEqual(planResult.structuredContent, { ok: true });
  const expected = {
    brief: { goal: "请检查/Users/fixture/private.txt", acceptance: ["读取/etc/fixture", "读/写"], nonGoals: ["Skip /tmp/fixture with suffix"] },
    tasks: [{ title: "Review /Users/fixture/private.txt" }],
  };
  const read = await execute(boardTool, { action: "read" });
  assert.partialDeepStrictEqual(textPayload(read.text), expected);
  assert.partialDeepStrictEqual(read.structuredContent, expected);
  const panel = await runtime.getWorkspaceBoardSummary(paseo, commander.id);
  const snapshot = await runtime.getWorkspaceBoardSnapshot(paseo, commander.id, { dashboardVersion: 1 });
  assert.partialDeepStrictEqual(panel, expected);
  assert.partialDeepStrictEqual(snapshot?.summary, expected);
  const index = textPayload(read.text);
  assert.ok(index.ok && "messages" in index);
  const detail = await execute(boardTool, { action: "read", taskId: index.tasks[0].taskId });
  assert.partialDeepStrictEqual(detail.structuredContent, { tasks: [{ acceptance: ["请检查/Users/fixture/private.txt"] }] });
});

test("a cold reader accepts legacy URL userinfo, redacts both channels and can still append", async t => {
  const { runtime, options, planTool, board, execute, paseo } = await setup(t);
  const legacyUserinfo = [...legacyUrls, ...ambiguousContacts];
  const planned = textPayload((await execute(planTool, {
    ...plan, autoDispatch: true, brief: "Original", tasks: [{ ...task, acceptance: ["original"] }],
  })).text);
  assert.ok(planned.ok);
  let revision = planned.revision;
  for (let i = 0; i < legacyUserinfo.length; i++) {
    const result = await board(commander, {
      action: "post", operationId: "original-" + revision, expectedVersion: revision,
      messageKind: "finding", summary: "Summary", body: "Original",
    });
    revision = result.revision;
  }
  await runtime.dispose();
  const [name] = await readdir(options.directory);
  const path = join(options.directory, name);
  const legacy = JSON.parse(await readFile(path, "utf8"));
  legacy.handoffs[0].acceptance = legacyUserinfo;
  legacy.board.brief.goal = legacyUserinfo[0];
  legacy.board.brief.acceptance = legacyUserinfo.slice(0, 3);
  legacy.board.brief.nonGoals = legacyUserinfo.slice(3, 6);
  legacy.board.tasks[0].title = legacyUserinfo[0];
  legacy.board.tasks[0].waitingOn = ["请检查/Users/fixture/private.txt", "读/写", legacyUserinfo[1]];
  legacy.board.tasks[0].blocker = "Review /Users/fixture/private.txt";
  for (const [index, url] of legacyUserinfo.entries()) {
    Object.assign(legacy.board.messages[index], { body: url, summary: url });
  }
  await writeFile(path, JSON.stringify(legacy));
  const cold = new SwarmRuntimeService(options);
  t.after(() => cold.dispose());
  const tool = createSwarmBoardTool(cold);
  const result = await execute(tool, { action: "read", limit: legacyUserinfo.length });
  const read = textPayload(result.text);
  assert.ok(read.ok && "messages" in read);
  assert.equal(read.revision, revision);
  const detail = await execute(tool, { action: "read", taskId: read.tasks[0].taskId });
  assert.partialDeepStrictEqual(textPayload(detail.text), { tasks: [{ acceptance: legacyUserinfo.map(() => "[REDACTED]") }] });
  assert.deepEqual(read.messages.map(message => message.body), legacyUserinfo.map(() => "[REDACTED]"));
  assert.ok(read.messages.every(message => !("summary" in message)));
  assert.deepEqual(result.structuredContent, read);
  assert.doesNotMatch(result.text!, /example\.(?:com|test)/);
  const summary = await cold.getWorkspaceBoardSummary(paseo, commander.id);
  assert.equal(summary?.tasks[0].title, "[REDACTED]");
  assert.equal(summary?.tasks[0].waitingOn, "请检查/Users/fixture/private.txt, 读/写, [REDACTED]");
  assert.equal(summary?.tasks[0].blockerSummary, "Review /Users/fixture/private.txt");
  assert.deepEqual(summary?.tasks[0].waitingRefs, ["请检查/Users/fixture/private.txt", "读/写", "[REDACTED]"]
    .map(label => ({ kind: "external", label })));
  assert.partialDeepStrictEqual(summary?.brief, {
    goal: "[REDACTED]", acceptance: Array(3).fill("[REDACTED]"), nonGoals: Array(3).fill("[REDACTED]"),
  });
  assert.deepEqual(summary?.recentMessages.map(message => message.body), legacyUserinfo.map(() => "[REDACTED]"));
  const dashboard = await cold.getWorkspaceBoardSnapshot(paseo, commander.id, { dashboardVersion: 1 });
  assert.ok(dashboard?.summary);
  assert.doesNotMatch(JSON.stringify([dashboard.dashboard, dashboard.summary]), /example\.(?:com|test)/);
  const followup = await execute(tool, {
    action: "post", operationId: "followup", expectedVersion: revision, messageKind: "finding", body: "Ready",
  });
  assert.partialDeepStrictEqual(followup.structuredContent, { ok: true, revision: revision + 1 });
  assert.deepEqual(await readdir(options.directory), [name]);
  const persisted = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(persisted.handoffs[0].acceptance, legacyUserinfo);
  assert.equal(persisted.board.messages.at(-1).body, "Ready");
});

test("secrets, diagnostics and paths in non-prose fields redact the complete value", async t => {
  const { runtime, boardTool, execute } = await setup(t);
  const sentinels = ["\x00", "\x01", "\x02", "\x03", "\x020\x03"];
  const secrets = [
    "sk-example", "Bearer example", "api_key=example", "ptm_swarm=example", "nonce=example",
    'createNonce: "abc"', "swarm-create-nonce = example",
    "Authorization: Basic example", "password=example", "-----BEGIN PRIVATE KEY-----\nexample",
  ];
  const strict = ["taskId", "roleId", "agentId", "workspaceId", "branchName", "unknown"];
  t.mock.method(runtime, "executeBoardAction", async () => ({
    ok: true, revision: 1, status: "active", messages: [],
    acceptance: sentinels.map(marker => "GET /api/v1 " + marker),
    forbidden: secrets.map(secret => "Read /Users/alice/a " + secret + " only"),
    tasks: strict.map(key => ({ [key]: "unsafe C:\\Users\\alice\\secret", hint: "TypeError: internal" })),
    writePaths: ["/tmp/secret"], body: "Bearer abc /Users/alice/a",
    handoff: { summary: "Ref /tmp/output", taskId: "/tmp/secret", ticket: "hidden" },
  }));
  const result = await execute(boardTool, { action: "read" });
  assert.deepEqual(result.structuredContent, {
    ok: true, revision: 1, status: "active", messages: [],
    acceptance: [...Array(4).fill("GET /api/v1 "), "GET /api/v1 0"],
    forbidden: secrets.map(() => "[REDACTED]"), tasks: strict.map(key => ({ [key]: "[REDACTED]", hint: "[REDACTED]" })),
    writePaths: ["[REDACTED]"], body: "[REDACTED]",
    handoff: { summary: "Ref /tmp/output", taskId: "[REDACTED]" },
  });
});

test("Swarm aliases use the same label and Lead semantics as their readers", () => {
  const { taskId, lead } = SWARM_LABEL_KEYS;
  const { role, preset } = LABEL_KEYS;
  assert.ok(consistentSwarmMarkers({ labels: { [role]: " BACKEND ", [JSON.stringify(role)]: "backend" } }));
  // Only the runtime ticket checks the metadata role against the task.
  assert.ok(consistentSwarmMarkers({ labels: { [role]: "backend" }, metadata: { [METADATA_KEYS.roleId]: "frontend" } }));
  assert.ok(consistentSwarmMarkers({ labels: { [taskId]: "  ", [JSON.stringify(taskId)]: "t1" }, metadata: { [taskId]: "t1" } }));
  assert.ok(consistentSwarmMarkers({ labels: { [preset]: "default-fullstack" }, metadata: { [preset]: "unrelated" } }));
  for (const [label, alias, flag] of [["TRUE", "1", true], ["false", "0", false]] as const) {
    const labels = { [lead]: label, [JSON.stringify(lead)]: alias };
    assert.ok(consistentSwarmMarkers({ labels, metadata: { [lead]: flag } }));
    assert.equal(consistentSwarmMarkers({ labels, metadata: { [lead]: !flag } }), false);
  }
});

test("SDK creation accepts empty aliases and unrelated preset metadata, then opens with a case-only role change", async t => {
  const { runtime, dispatch, paseo, rows } = await setup(t);
  const { dispatches: [spec] } = await dispatch(commander, {
    ...plan, tasks: [{ ...task, taskId: "t1", allowLeadSpawn: true }],
  });
  const { labels, title } = spec.createAgentParams;
  const provider = hookProvider(spec);
  const created = await runtime.authorizeCreateBefore(paseo, {
    config: { provider, cwd: commander.cwd }, parentAgentId: commander.id, workspaceId: commander.workspaceId,
    labels: {
      ...labels, [JSON.stringify(LABEL_KEYS.role)]: "backend",
      [SWARM_LABEL_KEYS.taskId]: "  ", [JSON.stringify(SWARM_LABEL_KEYS.taskId)]: spec.taskId,
      [JSON.stringify(SWARM_LABEL_KEYS.lead)]: "TRUE",
    },
    metadata: { [METADATA_KEYS.roleId]: "backend", [LABEL_KEYS.preset]: "unrelated", [SWARM_LABEL_KEYS.lead]: true },
  });
  assert.ok(created.metadata?.[SWARM_METADATA_KEYS.createNonce]);
  const agent: Agent = {
    ...commander, id: "lead", parentAgentId: commander.id, status: "running", provider, title,
    labels: { ...created.labels, [LABEL_KEYS.role]: "BACKEND" }, metadata: created.metadata,
  };
  rows.push(agent);
  const open = (metadata: Agent["metadata"]) => runtime.authorizeOpenBefore(paseo, {
    ...agent, metadata, agentId: agent.id, purpose: "interactive", reason: "create",
  }, { root: commander, parent: commander, maxDepth: 2 });
  assert.equal((await open({ ...created.metadata, [METADATA_KEYS.roleId]: "frontend" })).authorized, false);
  assert.equal((await open({ ...created.metadata, [JSON.stringify(SWARM_METADATA_KEYS.createNonce)]: "fake" })).authorized, false);
  assert.ok((await open(created.metadata)).authorized);
});

test("quoted dotted labels bind an SDK Lead through create, open and board access past the reservation deadline", async t => {
  const { runtime, dispatch, board, rows, paseo, host } = await setup(t);
  const input = { ...plan, tasks: [{ ...task, allowLeadSpawn: true }] };
  const { dispatches: [spec] } = await dispatch(commander, input);
  const { labels, title } = spec.createAgentParams;
  const provider = hookProvider(spec);
  const quoted = Object.fromEntries(Object.entries(labels).map(([key, value]) => [JSON.stringify(key), value]));
  for (const key of [LABEL_KEYS.role, LABEL_KEYS.preset, ...Object.values(SWARM_LABEL_KEYS), SWARM_ROOT_LABEL, SWARM_GENERATION_LABEL]) {
    assert.ok(quoted[JSON.stringify(key)], key);
  }
  const created = await runtime.authorizeCreateBefore(paseo, {
    config: { provider, cwd: commander.cwd }, parentAgentId: commander.id, workspaceId: commander.workspaceId,
    labels: quoted, metadata: {},
  });
  assert.ok(created.metadata);
  const nonce = created.metadata[SWARM_METADATA_KEYS.createNonce];
  assert.ok(typeof nonce === "string" && nonce);
  assert.deepEqual(created.labels, quoted);
  const agent: Agent = {
    ...commander, id: "lead", parentAgentId: commander.id, status: "running", provider, title,
    labels: created.labels, metadata: created.metadata,
  };
  rows.push(agent);
  const opened = await runtime.authorizeOpenBefore(paseo, {
    ...agent, agentId: agent.id, purpose: "interactive", reason: "create",
  }, { root: commander, parent: commander, maxDepth: 2 });
  assert.ok(opened.authorized);
  const state = runtime.getRootRunSnapshot("local", commander.id);
  assert.ok(state);
  const directory = new Map(rows.map(row => [row.id, row]));
  assert.partialDeepStrictEqual(resolveSwarmBinding(state, agent.id, directory, 2), {
    roleKind: "lead", task: { taskId: spec.taskId },
  });
  const conflicting = {
    ...agent,
    labels: { ...quoted, [SWARM_LABEL_KEYS.taskId]: spec.taskId, [JSON.stringify(SWARM_LABEL_KEYS.taskId)]: "other" },
  };
  assert.equal(resolveSwarmBinding(state, agent.id, new Map(directory).set(agent.id, conflicting), 2), undefined);
  const view = await board(agent, { action: "read" });
  assert.ok("tasks" in view);
  await board(agent, { action: "claim", operationId: "claim", taskId: spec.taskId, expectedVersion: view.tasks[0].version });
  host.now = spec.expiresAtMs + 1;
  const summary = await runtime.getWorkspaceBoardSummary(paseo, commander.id);
  assert.ok(summary);
  assert.equal(summary.watchdog.warnings.some(warning => warning.kind === "reservation_timeout"), false);
  const replay = await dispatch(commander, input);
  assert.partialDeepStrictEqual(replay.existingReservations, [{ status: "bound", boundAgentId: agent.id }]);
  assert.ok(!JSON.stringify([view, replay]).includes(nonce));
});

test("conflicting quoted aliases and forged nonces are stripped before create and rejected at open", async t => {
  const { runtime, dispatch, paseo } = await setup(t);
  const { dispatches: [spec] } = await dispatch(commander, plan);
  const { labels } = spec.createAgentParams;
  const nonce = JSON.stringify(SWARM_METADATA_KEYS.createNonce);
  const run = JSON.stringify(SWARM_LABEL_KEYS.runId);
  const request = {
    config: { provider: hookProvider(spec), cwd: commander.cwd }, parentAgentId: commander.id, workspaceId: commander.workspaceId,
    labels: { ...labels, keep: "yes" }, metadata: { keep: "yes" },
  };
  const isolated = await runtime.authorizeCreateBefore(paseo, { ...request, labels: { [nonce]: "fake" } });
  assert.deepEqual(isolated.labels, {});
  const conflicts: Pick<SwarmCreateRequest, "labels" | "metadata">[] = [
    { labels: { [nonce]: "fake" } }, { metadata: { [nonce]: "fake" } },
    { labels: { [nonce]: "" } }, { labels: { [SWARM_METADATA_KEYS.createNonce]: " " } }, { metadata: { [nonce]: "" } },
    { labels: { [run]: "wrong" } }, { metadata: { [run]: "wrong" } },
    { labels: { [JSON.stringify(LABEL_KEYS.role)]: "frontend" } }, { metadata: { [METADATA_KEYS.roleId]: "frontend" } },
    { labels: { [JSON.stringify(SWARM_LABEL_KEYS.taskId)]: "other" } },
    { labels: { [SWARM_LABEL_KEYS.lead]: "false", [JSON.stringify(SWARM_LABEL_KEYS.lead)]: "true" } },
    { labels: { [JSON.stringify(LABEL_KEYS.preset)]: "another-preset" } },
    { labels: { [JSON.stringify(SWARM_LABEL_KEYS.dispatchId)]: "wrong" } },
  ];
  for (const patch of conflicts) {
    const mixed = { labels: { ...request.labels, ...patch.labels }, metadata: { ...request.metadata, ...patch.metadata } };
    const stripped = await runtime.authorizeCreateBefore(paseo, { ...request, ...mixed });
    assert.equal(stripped.labels?.keep, "yes");
    assert.equal(stripped.labels?.[LABEL_KEYS.role], task.roleId);
    assert.equal(stripped.metadata?.keep, "yes");
    assert.doesNotMatch(JSON.stringify(stripped), /paseo-team-manager\.swarm-/);
    const opened = await runtime.authorizeOpenBefore(paseo, {
      ...commander, ...mixed, agentId: "worker", parentAgentId: commander.id, purpose: "interactive", reason: "create",
    }, { root: commander, parent: commander, maxDepth: 2 });
    assert.equal(opened.authorized, false);
  }
  const state = runtime.getRootRunSnapshot("local", commander.id);
  assert.ok(state);
  assert.equal(state.reservations[0].consumedAtMs, undefined);
  const valid = await runtime.authorizeCreateBefore(paseo, {
    ...request, labels: { ...request.labels, [run]: labels[SWARM_LABEL_KEYS.runId] },
  });
  assert.ok(valid.metadata?.[SWARM_METADATA_KEYS.createNonce]);
});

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
  function check(name: string, schema: z.ZodType, target: "draft-7" | "draft-2020-12" = "draft-2020-12") {
    const sizes: number[] = [];
    for (const io of ["input", "output"] as const) {
      const json = z.toJSONSchema(schema, { io, target });
      if (name.startsWith("team_")) {
        const wire = JSON.stringify(json);
        assert.doesNotMatch(wire, /\$ref|\$defs|\\[pP]\{/);
        if (name.startsWith("team_swarm_")) assert.ok(Buffer.byteLength(wire) < 4096);
        sizes.push(Buffer.byteLength(wire));
      }
      for (const [path, pattern] of schemaPatterns(json, name + "." + io)) {
        assert.doesNotMatch(pattern, /\\[pP]\{|\\x00-\\x1f/, path + " " + pattern);
      }
    }
    return sizes;
  }
  // Wire sizes in bytes, input and output for each draft.
  assert.deepEqual(tools.map(tool => [
    tool.name, check(tool.name, tool.input, "draft-7"), check(tool.name, tool.input, "draft-2020-12"),
  ]), [
    ["team_get_roster", [85, 114], [90, 119]],
    ["team_update_member_model", [560, 560], [565, 565]],
    ["team_rename_session", [190, 190], [195, 195]],
    ["team_desktop_qa_lock", [15944, 15944], [15949, 15949]],
    ["team_swarm_board", [3826, 3826], [3831, 3831]],
    ["team_swarm_plan", [4084, 4084], [4089, 4089]],
  ]);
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
  assert.match(planTool.description, /tasks\/slots\/fanout 可传 candidate.*1主模型.*2起为花名册候选/);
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
  const candidate = { type: "number" };
  assert.partialDeepStrictEqual(fields, {
    tasks: { type: "array", maxItems: 32, items: { type: "object", additionalProperties: false,
      properties: { candidate, slots: { items: { properties: { candidate } } } } } },
    fanout: { type: "object", additionalProperties: false, properties: { candidate } },
  });
});

test("tools reject malformed input, secrets, invalid CAS and unavailable hosts without raw diagnostics", async t => {
  const { planTool, boardTool, execute, runtime, host } = await setup(t);
  const fanout = { roleId: "backend", count: 1, targets: ["x"], goalTemplate: "check", titlePrefix: "Review" };
  for (const input of [
    {}, { operationId: "empty", tasks: [] }, { ...plan, tasks: Array(33).fill(task) }, { ...plan, fanout },
    { ...plan, tasks: [{ ...task, branch: "main" }] }, { ...plan, tasks: [{ ...task, allowLeadSpawn: null }] },
    { ...plan, goal: "x".repeat(4097) }, { ...plan, tasks: [{ ...task, title: "Authorization: Bearer abc" }] },
    { operationId: "count", fanout: { ...fanout, count: 33 } }, { operationId: "targets", fanout: { ...fanout, count: 2 } },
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
    { action: "read", beforeRevision: 0 }, { action: "read", beforeRevision: 2, sinceRevision: 0 },
    { action: "events", beforeRevision: 1 }, { action: "read", limit: 257 }, { action: "read", extra: true }, { action: "read", limit: -1 },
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
  assert.deepEqual(spec.createWorkspaceParams, {
    isolation: "worktree", branchName: "swarm/backend", baseBranch: "refs/heads/main", title: spec.createAgentParams.title,
  });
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
