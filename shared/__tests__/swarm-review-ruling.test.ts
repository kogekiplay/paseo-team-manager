import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { swarmBoardV022InputSchema, swarmPoolDecideInputSchema } from "../contracts.ts";
import { buildCommanderPrompt } from "../prompt-builder.ts";
import { createDefaultPresets } from "../settings.ts";
import {
  claimSwarmTask, createSwarmBoard, postSwarmMessage, readSwarmBoardView, registerSwarmTasks, ruleSwarmFinding,
  SwarmBoardSnapshotSchema, SwarmFailureSchema, SwarmMessageSchema, type SwarmActor, type SwarmBoard,
} from "../swarm-board.ts";
import { deriveSwarmEvents, SwarmEventSchema } from "../swarm-events.ts";
import { buildSwarmModeTogglePatch, resolveSwarmModeState } from "../swarm-mode.ts";
import { projectVisibleSwarmMessages } from "../swarm-routing.ts";
import { extractTeamToolTimelineData } from "../team-tool-timeline.ts";

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 1 };
const root: SwarmActor = { ...scope, agentId: "root", roleId: "commander", bound: true };
const reviewer = { ...root, agentId: "reviewer", roleId: "review" };
const finding = {
  actor: reviewer, operationId: "post", kind: "finding" as const, nowMs: 4, summary: "Review", body: "Missing rollback",
};
const rule = {
  actor: root, operationId: "rule", messageId: "message-1", decision: "accepted" as const,
  reason: "Reproduced in integration", expectedVersion: 1, nowMs: 6,
};
const command = {
  action: "resolve", resolution: "rule_finding", messageId: rule.messageId, decision: rule.decision,
  reason: rule.reason, operationId: rule.operationId, expectedVersion: 1,
};

function success<T extends { ok: boolean }>(result: T) {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

function empty() {
  return success(createSwarmBoard({ ...scope, nowMs: 1 })).board;
}

function events(before: SwarmBoard, board: SwarmBoard) {
  return deriveSwarmEvents({ board: before, reservations: [] }, { board, reservations: [] }, { atMs: board.updatedAtMs });
}

test("first ruling, retry and reversal use message CAS independently of later posts", () => {
  const first = success(postSwarmMessage(empty(), finding)).board;
  const before = success(postSwarmMessage(first, { ...finding, operationId: "other" })).board;
  assert.ok(!Object.hasOwn(success(readSwarmBoardView(before, { actor: root })).messages[0], "ruling"));
  const pending = ruleSwarmFinding(before, { ...rule, expectedVersion: before.revision });
  assert.deepEqual(SwarmFailureSchema.parse(pending), {
    ok: false, code: "VERSION_CONFLICT", expected: { name: "messageRevision", current: 1 }, currentStatus: "pending", retry: "read",
  });
  const result = success(ruleSwarmFinding(before, rule));
  assert.equal(result.replayed, false);
  assert.partialDeepStrictEqual(result.receipt, { revision: 3, messageId: rule.messageId, rulingDecision: "accepted" });
  assert.equal(before.messages[0].ruling, undefined);
  const board = SwarmBoardSnapshotSchema.parse(JSON.parse(JSON.stringify(result.board)));
  const ruling = { decision: "accepted", reason: rule.reason, decidedByAgentId: "root", decidedByRoleId: "commander",
    decidedAtMs: 6, revision: 3 };
  assert.deepEqual(board.messages[0], { ...before.messages[0], ruling });
  const delta = success(readSwarmBoardView(board, { actor: root, sinceRevision: 2, limit: 1 }));
  assert.equal(delta.nextRevision, 3);
  assert.equal(delta.firstReturnedRevision, 3);
  assert.equal(delta.omittedOlderMessages, 1);
  assert.partialDeepStrictEqual(delta.messages, [{ messageId: rule.messageId, revision: 1, ruling }]);
  assert.deepEqual(success(readSwarmBoardView(board, { actor: root, beforeRevision: 3 })).messages.map(m => m.revision), [2]);
  assert.deepEqual(events(before, board), [{ kind: "finding_ruled", messageId: rule.messageId, summary: "ACCEPTED" }]);
  const retry = success(ruleSwarmFinding(board, { ...rule, nowMs: 12 }));
  assert.equal(retry.replayed, true);
  assert.equal(retry.board, board);
  assert.deepEqual(retry.receipt, result.receipt);
  assert.deepEqual(events(board, retry.board), []);
  assert.partialDeepStrictEqual(ruleSwarmFinding(board, { ...rule, reason: "Changed" }), { code: "OPERATION_ID_CONFLICT" });
  const reversal = { ...rule, decision: "rejected" as const, reason: "Fixed upstream", nowMs: 14, operationId: "appeal" };
  assert.partialDeepStrictEqual(ruleSwarmFinding(board, reversal), {
    code: "VERSION_CONFLICT", expected: { name: "messageRevision", current: 3 }, currentStatus: "accepted",
  });
  const changed = success(ruleSwarmFinding(board, { ...reversal, expectedVersion: 3 })).board;
  assert.partialDeepStrictEqual(changed.messages[0], { revision: 1, ruling: { revision: 4, decision: "rejected" } });
  assert.deepEqual(events(board, changed), [{ kind: "finding_ruled", messageId: rule.messageId, summary: "REJECTED" }]);
  assert.equal(SwarmEventSchema.safeParse({ kind: "finding_ruled", taskId: "review", seq: 1, revision: 4,
    atMs: 14, summary: "ACCEPTED" }).success, false);
  assert.equal(SwarmMessageSchema.safeParse({ ...changed.messages[0], kind: "evidence" }).success, false);
});

test("only the root and the active Lead for this message's task can rule, and neither can self-review", () => {
  const lead = { ...root, agentId: "lead", roleId: "backend", leadTaskId: "parent" };
  const task = { roleId: lead.roleId, title: "Inspect", goal: "Review changes" };
  const plan = success(registerSwarmTasks(empty(), {
    actor: root, nowMs: 2, operationId: "plan", tasks: [
      { ...task, taskId: "parent", allowLeadSpawn: true }, { ...task, taskId: "child", parentTaskId: "parent" },
      { ...task, taskId: "sibling" },
    ],
  })).board;
  const claimed = success(claimSwarmTask(plan, {
    actor: lead, nowMs: 3, operationId: "claim", taskId: "parent", expectedVersion: 1,
  })).board;
  const board = success(postSwarmMessage(claimed, { ...finding, kind: "blocker", taskId: "child" })).board;
  const input = { ...rule, actor: lead, messageId: "message-3", expectedVersion: 3 };
  assert.equal(success(ruleSwarmFinding(board, input)).receipt.taskId, "child");
  assert.ok(ruleSwarmFinding(board, { ...input, actor: root, taskId: "child" }).ok);
  assert.partialDeepStrictEqual(ruleSwarmFinding(board, { ...input, taskId: "sibling" }), { code: "INVALID_TRANSITION" });
  for (const actor of [reviewer, { ...lead, bound: false }, { ...lead, agentId: "other" }, { ...lead, generation: 2 }]) {
    assert.partialDeepStrictEqual(ruleSwarmFinding(board, { ...input, actor }), { code: "UNAUTHORIZED" });
  }
  for (const taskId of [undefined, "parent", "sibling"]) {
    const outside = success(postSwarmMessage(claimed, { ...finding, taskId })).board;
    assert.partialDeepStrictEqual(ruleSwarmFinding(outside, input), { code: "UNAUTHORIZED" });
  }
  for (const actor of [root, lead]) {
    const own = success(postSwarmMessage(claimed, { ...finding, taskId: "child", actor })).board;
    assert.partialDeepStrictEqual(ruleSwarmFinding(own, { ...input, actor }), { code: "REVIEW_NOT_ALLOWED" });
  }
});

test("invalid targets, closed runs, empty reasons and secrets never mutate the board", () => {
  assert.partialDeepStrictEqual(ruleSwarmFinding(empty(), rule), { code: "INVALID_TRANSITION" });
  const evidence = success(postSwarmMessage(empty(), { ...finding, kind: "evidence" })).board;
  assert.partialDeepStrictEqual(ruleSwarmFinding(evidence, rule), { code: "INVALID_TRANSITION" });
  const board = success(postSwarmMessage(empty(), finding)).board;
  for (const status of ["draining", "completed"] as const) {
    assert.partialDeepStrictEqual(ruleSwarmFinding({ ...board, status }, rule), { code: "RUN_DRAINING" });
  }
  assert.partialDeepStrictEqual(ruleSwarmFinding(board, { ...rule, reason: "  " }), { code: "INVALID_TRANSITION" });
  for (const reason of ["token=private", "https://user:pass@example.test", "nonce=private"]) {
    const failure = ruleSwarmFinding(board, { ...rule, reason });
    assert.partialDeepStrictEqual(failure, { code: "SENSITIVE_CONTENT_REJECTED" });
    assert.ok(!JSON.stringify(failure).includes(reason));
  }
  assert.equal(board.revision, 1);
  const ruled = success(ruleSwarmFinding(board, { ...rule, reason: "Review /tmp/private" })).board;
  const routing = { board: ruled, reservations: [], members: [
    { ...root, roleKind: "commander" as const, parentAgentId: null, status: "idle" },
  ] };
  assert.equal(projectVisibleSwarmMessages(routing, root.agentId)[0].ruling?.reason, "[REDACTED]");
  assert.equal(projectVisibleSwarmMessages(routing, root.agentId, "board")[0].ruling?.reason, "Review /tmp/private");
  assert.deepEqual(projectVisibleSwarmMessages(routing, reviewer.agentId), []);
});

test("MCP and pool decisions enforce the matching target, a positive version and an explicit reason", () => {
  assert.deepEqual(swarmBoardV022InputSchema.parse(command), command);
  assert.ok(swarmBoardV022InputSchema.safeParse({ ...command, taskId: "review" }).success);
  for (const patch of [{ messageId: undefined }, { expectedVersion: 0 }, { expectedVersion: undefined },
    { decision: "accept_finding" }, { decision: undefined }, { reason: undefined }, { reason: " " }, { reason: "token=private" }]) {
    assert.equal(swarmBoardV022InputSchema.safeParse({ ...command, ...patch }).success, false);
  }
  for (const field of [{ messageId: "one" }, { decision: "accepted" }, { reason: "review" }]) {
    assert.equal(swarmBoardV022InputSchema.safeParse({ action: "read", ...field }).success, false);
  }
  const target = { action: "resolve", operationId: "op", taskId: "review", reason: "checked", expectedVersion: 1 };
  for (const resolution of ["approve_task", "reject_task", "cancel_task"]) {
    assert.ok(swarmBoardV022InputSchema.safeParse({ ...target, resolution }).success);
  }
  const base = { workspaceId: "main", rootCommanderId: "root", operationId: "op", expectedVersion: 1 };
  for (const decision of ["accept_finding", "reject_finding"]) {
    const valid = { ...base, decision, messageId: "message-1", reason: "checked" };
    assert.deepEqual(swarmPoolDecideInputSchema.parse(valid), valid);
    for (const patch of [{ reason: undefined }, { reason: " " }, { reason: "token=private" }, { expectedVersion: 0 },
      { taskId: "review" }, { authorizationId: "auth" }, { messageId: undefined }, { decision: "approve_task", taskId: "review" }]) {
      assert.equal(swarmPoolDecideInputSchema.safeParse({ ...valid, ...patch }).success, false);
    }
  }
});

test("timeline identifies the message and the Commander only sees ruling instructions in active Swarm", () => {
  const timeline = extractTeamToolTimelineData({
    callId: "call", status: "completed", phase: "complete", resolved: {
      canonicalName: "team_swarm_board", rawToolName: "team_swarm_board",
      input: { ...command, taskId: "child" }, output: { rulingDecision: "accepted" },
    },
  });
  assert.partialDeepStrictEqual(timeline, {
    subAction: "rule_finding", target: rule.messageId, summaryText: "accepted · " + rule.reason,
  });
  const options = { preset: createDefaultPresets()[0], hostPlatform: "darwin" as const };
  const nowMs = 1_800_000_000_000;
  const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs });
  assert.match(buildCommanderPrompt({ ...options, swarmMode: resolveSwarmModeState(opened, nowMs) }), /^8\. .*rule_finding/m);
  const off = buildCommanderPrompt({ ...options, swarmMode: resolveSwarmModeState({ ...opened, enabled: false }, nowMs) });
  assert.equal(createHash("sha256").update(off).digest("hex"), "84001f725ff5edaaa767c424a7b1bb81fcc0df5f6faf8680c08d6185949b4bc7");
});
