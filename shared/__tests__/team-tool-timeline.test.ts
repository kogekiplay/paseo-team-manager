import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractTeamToolTimelineData, matchTeamToolName, resolveTeamToolCall,
  TEAM_TOOL_NAMES, TEAM_TOOL_TIMELINE_KIND, TEAM_TOOL_TIMELINE_VERSION,
  TeamToolCanonicalNameSchema, TeamToolTimelineItemDataSchema, type TeamToolCanonicalName,
} from "../team-tool-timeline.ts";

const completed = { callId: "call-1", status: "completed", phase: "complete" } as const;
const board = "team_swarm_board";

function data(tool: TeamToolCanonicalName, input?: unknown, output?: unknown) {
  const resolved = resolveTeamToolCall({ name: tool, detail: { type: "unknown", input, output } });
  assert.ok(resolved);
  const result = extractTeamToolTimelineData({ ...completed, resolved });
  assert.deepEqual(TeamToolTimelineItemDataSchema.parse(result), result);
  return result;
}

test("v1 timeline data is strict, nullable by default and bounded", () => {
  assert.equal(TEAM_TOOL_TIMELINE_KIND, "team-tool-call");
  assert.equal(TEAM_TOOL_TIMELINE_VERSION, 1);
  assert.deepEqual(TEAM_TOOL_NAMES, [
    board, "team_swarm_plan", "team_rename_session", "team_update_member_model", "team_desktop_qa_lock",
  ]);
  assert.deepEqual(TeamToolCanonicalNameSchema.options, TEAM_TOOL_NAMES);
  const required = { ...completed, tool: board, rawToolName: board };
  assert.deepEqual(TeamToolTimelineItemDataSchema.parse(required), {
    ...required, action: null, subAction: null, target: null, count: null, summaryText: null, detailText: null, errorText: null,
  });
  for (const invalid of [
    { output: {} }, { tool: "team_get_roster" }, { status: "pending" }, { phase: "done" },
    { target: "a\nb" }, { summaryText: "a\rb" }, { count: -1 }, { count: 0.5 },
    { target: "x".repeat(81) }, { summaryText: "x".repeat(241) },
    { detailText: "x".repeat(4001) }, { errorText: "x".repeat(501) },
  ]) assert.equal(TeamToolTimelineItemDataSchema.safeParse({ ...required, ...invalid }).success, false);
});

test("matches exactly five tools across direct, Paseo and MCP spellings", () => {
  for (const tool of TEAM_TOOL_NAMES) {
    for (const name of [
      tool, "paseo." + tool, "paseo_team-local_1." + tool, "paseo / " + tool, "paseo_team-local_1/" + tool,
      "mcp_paseo_" + tool, "mcp__paseo__" + tool, "mcp__paseo_dev-2__" + tool,
      "  PASEO_WORK\t/\t" + tool.toUpperCase() + "\n",
    ]) assert.equal(matchTeamToolName(name), tool, name);
  }
  for (const name of [
    "", "team_get_roster", "paseo.team_get_roster", "mcp__paseo__team_get_roster",
    "magpie.team_swarm_board", "paseox.team_swarm_board", "paseo_b.c.team_swarm_board", "paseox / team_swarm_plan",
    "mcp__other__team_swarm_plan", "mcp_paseo_team_swarm_board_extra", "team_swarm_plan extra", "call_mcp_tool",
  ]) assert.equal(matchTeamToolName(name), null, name);
});

test("direct tools preserve their raw name and tolerate incomplete provider detail", () => {
  const name = "  PASEO / TEAM_SWARM_BOARD ";
  const input = { action: "read" };
  const output = { text: "Ready" };
  const detail = { type: "unknown", input, output };
  assert.deepEqual(resolveTeamToolCall({ name, detail, mcp: { server: "paseo", tool: board } }),
    { canonicalName: board, rawToolName: name, input, output });
  assert.equal(resolveTeamToolCall({ name: board, detail, mcp: { server: "magpie", tool: board } }), null);
  assert.equal(resolveTeamToolCall({ name, detail, mcp: { server: "paseo", tool: "team_get_roster" } }), null);
  for (const missing of [undefined, null, { type: "plain_text" }]) {
    const resolved = resolveTeamToolCall({ name, detail: missing });
    assert.ok(resolved);
    const result = extractTeamToolTimelineData({ callId: "running", status: "running", phase: "streaming", resolved });
    assert.equal(result.action, null);
    assert.equal(result.summaryText, null);
    assert.equal(result.phase, "streaming");
  }
});

test("Lazy MCP shell wrappers accept only entire matching commands and decode stringified receipts", () => {
  const name = " CALL_MCP_TOOL ";
  const output = JSON.stringify({ text: "**Submitted**", structuredContent: { enqueued: 4 } });
  const rawToolName = "paseo / team_swarm_plan";
  const resolved = resolveTeamToolCall({ name, detail: { type: "shell", command: " mcp\tTool " + rawToolName, output } });
  assert.deepEqual(resolved, { canonicalName: "team_swarm_plan", rawToolName, input: undefined, output });
  const result = extractTeamToolTimelineData({ ...completed, resolved });
  assert.equal(result.count, 4);
  assert.equal(result.summaryText, "Submitted");
  for (const command of [
    undefined, "MCP Tool team_get_roster", "MCP Tool magpie.team_swarm_plan",
    "echo MCP Tool team_swarm_board", "MCP Tool team_swarm_board extra",
  ]) assert.equal(resolveTeamToolCall({ name, detail: { type: "shell", command, output } }), null);
});

test("Lazy MCP structured wrappers validate the server and unwrap argument aliases", () => {
  const name = "call_mcp_tool";
  const args = { action: "update", status: "done" };
  const output = "Updated";
  for (const input of [
    { ServerName: "paseo", ToolName: board, Arguments: args },
    { serverName: "paseo", toolName: board, arguments: args },
    { server: "paseo", tool: board, args },
    { tool: "paseo." + board, args },
  ]) {
    assert.deepEqual(resolveTeamToolCall({ name, detail: { type: "unknown", input, output } }),
      { canonicalName: board, rawToolName: "paseo." + board, input: args, output });
  }
  const wrapper = { ServerName: "PASEO_local-2", ToolName: board, Arguments: JSON.stringify(args) };
  const resolved = resolveTeamToolCall({ name, detail: { type: "unknown", input: JSON.stringify(wrapper), output } });
  assert.ok(resolved);
  assert.equal(extractTeamToolTimelineData({ ...completed, resolved }).subAction, "done");
  for (const input of [
    undefined, null, [], "{", {}, { ToolName: 42 }, { ServerName: "paseo", ToolName: "team_get_roster" },
    { ServerName: "magpie", ToolName: "paseo." + board }, { server: "paseox", tool: board },
    { server: 1, tool: board }, { server: "paseo", tool: "other." + board },
  ]) assert.equal(resolveTeamToolCall({ name, detail: { type: "unknown", input } }), null);
});

test("board calls project only the action-specific fields and first available target", () => {
  for (const action of ["events", "claim", "claim_next", "complete_run", "reset_corrupted", "send_back", "set_brief"]) {
    const result = data(board, { action, status: "done", paths: ["x"] }, { structuredContent: { tasks: [] } });
    assert.equal(result.action, action);
    assert.equal(result.subAction, null);
    assert.equal(result.count, null);
  }
  const resolve = data(board, { action: "resolve", resolution: "approve_task", taskId: "t", contractKey: "key" });
  assert.equal(resolve.subAction, "approve_task");
  assert.equal(resolve.target, "t");
  const post = data(board, { action: "post", messageKind: "contract", contractKey: "key", toTaskId: "to" });
  assert.equal(post.subAction, "contract");
  assert.equal(post.target, "key");
  assert.equal(data(board, { action: "post", toTaskId: "to", toRoleId: "qa" }).target, "to");
  assert.equal(data(board, { action: "post", toRoleId: "qa" }).target, "qa");
  assert.equal(data(board, { action: "update", status: "in_progress" }).subAction, "in_progress");
  for (const action of ["claim_files", "release_files"]) assert.equal(data(board, { action, paths: ["a", "b"] }).count, 2);
  for (const action of ["post_tasks", "propose_tasks"]) assert.equal(data(board, { action, tasks: [{}] }).count, 1);
});

test("board summaries discard raw Swarm JSON and recover counts on text-only hosts", () => {
  const structuredContent = { tasks: [{ title: "Private task" }, {}] };
  const text = "**蜂群黑板** · 修订 3\r\n可见任务 2\r\n\r\n" + JSON.stringify(structuredContent);
  for (const output of [
    text, { text, structuredContent }, JSON.stringify({ text, structuredContent }),
    { content: [null, { type: "image", text: "ignored" }, { type: "text", text }], structuredContent },
  ]) {
    const result = data(board, JSON.stringify({ action: "read" }), output);
    assert.equal(result.count, 2);
    assert.equal(result.summaryText, "蜂群黑板 · 修订 3");
    assert.match(result.detailText!, /可见任务 2/);
    assert.doesNotMatch(JSON.stringify(result), /Private task/);
  }
  assert.equal(data(board, { action: "read" }, { text, structuredContent: { tasks: [] } }).count, 0);
});

test("plans distinguish fanout, worker pool scaling, manual dispatch and queued tasks", () => {
  const plan = "team_swarm_plan";
  const cases: [unknown, string, number][] = [
    [{ fanout: { count: 2 }, pool: [{ count: 3 }], autoDispatch: false }, "fanout", 2],
    [{ fanout: { targets: ["a", "b", "c"] } }, "fanout", 3],
    [{ pool: [{ count: 1 }, { count: 3 }] }, "pool_scale", 4],
    [{ pool: [{ count: 0 }] }, "pool_scale", 0],
    [{ pool: [{ roleId: "qa" }, {}] }, "pool_scale", 2],
    [{ tasks: [{}], autoDispatch: false }, "manual", 1],
    [{ tasks: [{}, {}], pool: [{ count: 3 }] }, "tasks", 2],
  ];
  for (const [input, subAction, count] of cases) {
    const result = data(plan, input, { structuredContent: { enqueued: 9 } });
    assert.equal(result.subAction, subAction);
    assert.equal(result.count, count);
  }
  assert.equal(data(plan, null, { structuredContent: { enqueued: 0, dispatches: [{}] } }).count, 0);
  assert.equal(data(plan, {}, { structuredContent: { enqueued: -1, dispatches: [{}] } }).count, 1);
  assert.equal(data(plan, {}, "Submitted\n\n" + JSON.stringify({ enqueued: 3 })).count, 3);
});

test("rename, model and QA calls pick concise targets without embedding structured results", () => {
  const rename = data("team_rename_session", { title: " New \n title " }, '{"ok":true,"changed":true}');
  assert.equal(rename.subAction, "rename");
  assert.equal(rename.target, "New title");
  assert.equal(rename.summaryText, null);
  const model = "team_update_member_model";
  const all = data(model, { clearAll: true, clear: true, roleId: "qa" });
  assert.equal(all.subAction, "clear_all");
  assert.equal(all.target, null);
  assert.equal(data(model, { clear: true, roleId: "qa" }).subAction, "clear_role");
  const set = data(model, { roleId: "backend" }, {
    content: [{ type: "text", text: " **Saved** " }, { type: "text", text: "Sync plan" }],
  });
  assert.equal(set.subAction, "set_model");
  assert.equal(set.target, "backend");
  assert.equal(set.summaryText, "Saved");
  assert.match(set.detailText!, /Sync plan/);
  for (const [ids, target] of [
    [{ scenarioId: "s", deviceId: "d" }, "s"], [{ deviceId: "d", batchId: "b" }, "d"],
    [{ batchId: "b", taskId: "t" }, "b"], [{ taskId: "t" }, "t"],
  ] as const) {
    const result = data("team_desktop_qa_lock", { action: "acquire", ...ids }, {
      text: '{"status":"held","leaseToken":"private"}',
    });
    assert.equal(result.action, "acquire");
    assert.equal(result.target, target);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test("failed calls prefer formatted errors and fall back to readable tool messages", () => {
  const resolved = resolveTeamToolCall({
    name: "team_rename_session", detail: { type: "unknown", output: { text: '{"ok":false,"message":"Rename failed"}' } },
  });
  assert.ok(resolved);
  const failed = { ...completed, status: "failed", resolved } as const;
  assert.equal(extractTeamToolTimelineData({ ...failed, error: new Error("Rejected") }).errorText, "Rejected");
  assert.equal(extractTeamToolTimelineData({ ...failed, error: { content: "Invalid" } }).errorText, "Invalid");
  assert.equal(extractTeamToolTimelineData(failed).errorText, "Rename failed");
  assert.equal(extractTeamToolTimelineData({ ...failed, status: "canceled", error: "ignored" }).errorText, null);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.equal(extractTeamToolTimelineData({ ...failed, error: cyclic }).errorText, "Rename failed");
  for (const input of [null, false, [], "{invalid", cyclic, { action: 1, taskId: {} }]) {
    assert.equal(data(board, input, { content: [null, 1, {}], structuredContent: cyclic }).action, null);
  }
});

test("oversized metadata and escaped display text stay well below the host's 64 KiB limit", () => {
  const large = "\u0000".repeat(100_000);
  const result = extractTeamToolTimelineData({
    callId: large, phase: "complete", status: "failed", error: { message: large },
    resolved: {
      canonicalName: board, rawToolName: large,
      input: { action: "post", messageKind: large, taskId: "x".repeat(78) + "🚀" + large },
      output: { text: large, structuredContent: { tasks: [large] } },
    },
  });
  assert.ok(TeamToolTimelineItemDataSchema.safeParse(result).success);
  assert.doesNotMatch(result.target!, /[\ud800-\udfff]/u);
  assert.equal(result.summaryText?.length, 240);
  assert.equal(result.detailText?.length, 4000);
  assert.equal(result.errorText?.length, 500);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 40 * 1024);
});
