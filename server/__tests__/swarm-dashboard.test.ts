import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_SWARM_DASHBOARD_PROJECTION_BYTES, SwarmDashboardProjectionV1Schema,
} from "../../shared/contracts.ts";
import { LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL } from "../../shared/settings.ts";
import { createSwarmBoard, registerSwarmTasks, type SwarmMessage } from "../../shared/swarm-board.ts";
import { SwarmReservationSchema, type SwarmReservation } from "../../shared/swarm-capacity.ts";
import { SWARM_LABEL_KEYS, type SwarmRunMember, type SwarmScopeAgentRecord } from "../../shared/swarm-scope.ts";
import { SWARM_GENERATION_LABEL, SWARM_ROOT_LABEL } from "../hooks.ts";
import { buildSwarmDashboardProjection, collectSwarmDashboardAgentIds } from "../swarm-dashboard.ts";

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 2 };
const actor = { ...scope, agentId: "root", roleId: "commander", bound: true };
const root = { id: "root", status: "idle", workspaceId: "ws" };

function message(revision: number, change: Partial<SwarmMessage> = {}): SwarmMessage {
  return {
    messageId: "m-" + revision, revision, createdAtMs: revision, authorAgentId: "root", authorRoleId: "commander",
    kind: "finding", summary: "Public update", body: "Internal note", toAgentIds: [], toRoleIds: [], toTaskIds: [],
    ...change,
  };
}

function child(id: string, patch: Partial<SwarmScopeAgentRecord> = {}): SwarmScopeAgentRecord {
  return { id, status: "idle", parentAgentId: root.id, workspaceId: root.workspaceId, ...patch };
}

function fixture(messages: SwarmMessage[] = [], memberCount = 0, name = (index: number) => "worker-" + index) {
  const initial = createSwarmBoard({ ...scope, nowMs: 1 });
  assert.ok(initial.ok);
  const registered = memberCount ? registerSwarmTasks(initial.board, {
    actor, operationId: "register", nowMs: 2, tasks: Array.from({ length: memberCount }, (_, index) => ({
      taskId: "task-" + index, roleId: "backend", title: "Title", goal: "Private goal",
    })),
  }) : initial;
  assert.ok(registered.ok);
  const board = { ...registered.board, messages, revision: messages.at(-1)?.revision ?? registered.board.revision };
  const agentsById = new Map<string, SwarmScopeAgentRecord>([[root.id, root]]);
  const members: SwarmRunMember[] = [{ ...actor, parentAgentId: null, roleKind: "commander", status: root.status }];
  const reservations: SwarmReservation[] = [];
  for (const [index, task] of board.tasks.entries()) {
    const agentId = name(index);
    const binding = {
      ...scope, dispatchId: "d-" + index, roleId: task.roleId, taskId: task.taskId, workspaceId: "ws", parentAgentId: root.id,
    };
    members.push({ ...binding, bound: true, agentId, attempt: 1, provider: "codex", roleKind: "worker", status: "idle" });
    reservations.push(SwarmReservationSchema.parse({
      ...binding, taskAttempt: 1, depth: 1, targetProvider: "codex", isReuse: false, status: "bound",
      boundAgentId: agentId, createdAtMs: 1, updatedAtMs: 2, expiresAtMs: 500,
    }));
    agentsById.set(agentId, child(agentId, { labels: {
      [LABEL_KEYS.role]: task.roleId, [SWARM_ROOT_LABEL]: root.id, [SWARM_GENERATION_LABEL]: String(scope.generation),
      [SWARM_LABEL_KEYS.dispatchId]: binding.dispatchId, [SWARM_LABEL_KEYS.runId]: scope.runId,
      [SWARM_LABEL_KEYS.taskId]: task.taskId, [SWARM_LABEL_KEYS.depth]: "1",
    } }));
  }
  return {
    rootCommanderId: root.id, localServerId: scope.serverId, agentsById, routing: { board, members, reservations },
  };
}

for (const count of [0, 1, 50, 51, 256, 257]) {
  test("dashboard joins recent messages and counts the retained window for " + count + " posts", () => {
    const posts = Array.from({ length: count }, (_, index) => message(index + 1, { toAgentIds: ["worker"] }));
    const input = fixture(posts, 1, () => "worker");
    const { dashboard, recentMessages } = buildSwarmDashboardProjection(input);
    const { graph, messageRoutes } = dashboard;
    assert.equal(graph.retainedMessageCount, Math.min(256, count));
    assert.equal(graph.evictedThroughRevision, Math.max(0, count - 256));
    assert.equal(graph.edges[0]?.count ?? 0, Math.min(256, count));
    assert.equal(graph.edges[0]?.lastRevision ?? 0, count);
    assert.deepEqual(messageRoutes.map(route => route.revision), posts.slice(-50).map(post => post.revision));
    assert.deepEqual(messageRoutes.map(route => route.messageId), recentMessages.map(post => post.messageId));
    assert.equal(dashboard.truncated, count > 50);
    assert.deepEqual(SwarmDashboardProjectionV1Schema.parse(dashboard), dashboard);
    if (count === 257) {
      input.routing.board.oldestAvailableRevision = posts.shift()!.revision;
      assert.deepEqual(buildSwarmDashboardProjection(input).dashboard, dashboard);
    }
  });
}

test("graph uses frozen recipients, distinct directed pairs and strict global announcements", () => {
  const post = message(1, { authorAgentId: "A", toAgentIds: ["B", "B", "A", "", "/private", "C"] });
  const input = fixture([
    post, post, message(2, { authorAgentId: "A", toAgentIds: ["B"] }),
    message(3, { authorAgentId: "B", toAgentIds: ["A"] }), message(4),
    message(5, { taskId: "T1" }), message(6, { toRoleIds: ["developer"] }),
    message(7, { toTaskIds: ["T1"] }), message(8, { authorAgentId: "worker" }),
    message(9, { contractKey: "api", contractVersion: 2, kind: "contract" }),
    message(10, { toAgentIds: ["root", "/invalid"] }),
    message(11, { toTaskId: "T1", toAgentIds: ["A"] }),
    message(12, { toRoleIds: ["backend"], toAgentIds: ["C", "B"] }),
  ], 3, index => ["A", "B", "C"][index]);
  const { dashboard } = buildSwarmDashboardProjection(input);
  assert.deepEqual(dashboard.graph, {
    retainedMessageCount: 12, evictedThroughRevision: 0, rootAnnouncementCount: 1, edgesTruncated: false,
    edges: [
      { fromAgentId: "A", toAgentId: "B", count: 2, lastRevision: 2 },
      { fromAgentId: "root", toAgentId: "B", count: 1, lastRevision: 12 },
      { fromAgentId: "root", toAgentId: "C", count: 1, lastRevision: 12 },
      { fromAgentId: "root", toAgentId: "A", count: 1, lastRevision: 11 },
      { fromAgentId: "B", toAgentId: "A", count: 1, lastRevision: 3 },
      { fromAgentId: "A", toAgentId: "C", count: 1, lastRevision: 1 },
    ],
  });
  assert.deepEqual(dashboard.messageRoutes.map(route => route.audience), [
    "direct", "direct", "direct", "announcement", "scoped", "role", "task", "unknown", "scoped", "direct", "task", "role",
  ]);
  assert.deepEqual(dashboard.messageRoutes[0].toAgentIds, ["B", "C"]);
  assert.partialDeepStrictEqual(dashboard.messageRoutes[8], { contractKey: "api", contractVersion: 2 });
});

test("graph ranks only drawable edges, retaining historical recipients in routes and counting beyond 12 recipients", () => {
  const ids = Array.from({ length: 104 }, (_, i) => "worker-" + String(i).padStart(3, "0"));
  const historical = Array.from({ length: 600 }, (_, i) => "former-" + i);
  const input = fixture([
    message(1, { toAgentIds: ids }),
    ...ids.slice(0, 4).map((authorAgentId, i) => message(i + 2, { authorAgentId, toAgentIds: ids })),
    message(6, { toAgentIds: [ids.at(-1)!] }),
    message(7, { toAgentIds: historical }), message(8, { toAgentIds: historical }),
    message(9, { authorAgentId: historical[0], toAgentIds: ids }),
  ], ids.length, index => ids[index]);
  const { dashboard } = buildSwarmDashboardProjection(input);
  assert.equal(dashboard.graph.edges.length, 512);
  assert.equal(dashboard.graph.edgesTruncated, true);
  assert.equal(dashboard.truncated, true);
  assert.deepEqual(dashboard.graph.edges[0], { fromAgentId: "root", toAgentId: ids.at(-1), count: 2, lastRevision: 6 });
  assert.deepEqual(dashboard.graph.edges.at(-1), { fromAgentId: "root", toAgentId: ids[98], count: 1, lastRevision: 1 });
  assert.doesNotMatch(JSON.stringify(dashboard.graph.edges), /former-/);
  assert.deepEqual(dashboard.messageRoutes[6].toAgentIds, historical.slice(0, 12));
  assert.partialDeepStrictEqual(dashboard.messageRoutes[0], {
    toAgentIds: ids.slice(0, 12), recipientCount: ids.length, recipientsTruncated: true,
  });
});

test("pre-truncation activity includes idle wakeups and counts running wakeups only once", () => {
  const input = fixture();
  for (let i = 0; i < 96; i++) {
    input.agentsById.set("running-" + i, child("running-" + i, { status: "running" }));
  }
  input.agentsById.set("waking", child("waking"));
  const { dashboard } = buildSwarmDashboardProjection({
    ...input, pendingWakeupAgentIds: new Set(["waking", "running-0"]),
  });
  assert.equal(dashboard.otherAgentsTotal, 97);
  assert.equal(dashboard.otherAgentsActiveCount, 97);
  assert.equal(dashboard.otherAgents.length, 96);
  assert.ok(dashboard.otherAgents.every(agent => agent.status === "running"));
  assert.equal(dashboard.truncated, true);
});

test("pending bindings precede subtraction and the 129-member and 96-other limits", () => {
  const input = fixture([], 135);
  for (let i = 0; i < 105; i++) {
    const status = i < 60 ? "running" : i < 100 ? "initializing" : "idle";
    input.agentsById.set("x-" + i, child("x-" + i, { status }));
  }
  const { dashboard } = buildSwarmDashboardProjection(input);
  assert.equal(dashboard.membersTotal, 136);
  assert.equal(dashboard.members.length, 129);
  assert.equal(dashboard.members[0].agentId, root.id);
  assert.equal(dashboard.members[1].taskId, "task-0");
  assert.equal(dashboard.otherAgentsTotal, 105);
  assert.equal(dashboard.otherAgentsActiveCount, 100);
  assert.equal(dashboard.otherAgents.length, 96);
  assert.ok(dashboard.otherAgents.every(agent => agent.agentId.startsWith("x-")));
  assert.equal(dashboard.truncated, true);
});

for (const byteLimit of [false, true]) {
  test("member clipping keeps the Root and late Leads before their helpers under the " + (byteLimit ? "byte" : "row") + " limit", () => {
    const count = byteLimit ? 128 : 129;
    const name = (i: number) => (byteLimit ? "成".repeat(250) : "member-") + i;
    const helper = name(0);
    const lead = name(count - 1);
    const input = fixture([message(1, { authorAgentId: lead, toAgentIds: [helper] })], count, name);
    const { board, members, reservations } = input.routing;
    board.tasks = structuredClone(board.tasks);
    const leadTask = board.tasks[count - 1];
    Object.assign(leadTask, { allowLeadSpawn: true, ownerAgentId: lead });
    Object.assign(members[count], { roleKind: "lead" });
    Object.assign(board.tasks[0], { parentTaskId: leadTask.taskId });
    Object.assign(members[1], { roleKind: "helper", parentAgentId: lead });
    Object.assign(reservations[0], { depth: 2, parentAgentId: lead });
    input.agentsById.set(helper, { ...input.agentsById.get(helper)!, parentAgentId: lead });
    if (byteLimit) {
      const workspaceId = "工".repeat(256);
      for (const [i, ticket] of reservations.entries()) {
        const taskId = "任".repeat(250) + i;
        const id = name(i);
        Object.assign(board.tasks[i], { taskId });
        Object.assign(ticket, { workspaceId, taskId });
        Object.assign(members[i + 1], { workspaceId, taskId });
        input.agentsById.set(id, { ...input.agentsById.get(id)!, workspaceId });
      }
      Object.assign(board.tasks[0], { parentTaskId: leadTask.taskId });
    }
    const { dashboard } = buildSwarmDashboardProjection(input);
    assert.equal(dashboard.membersTotal, count + 1);
    assert.equal(dashboard.members[0].agentId, root.id);
    assert.ok(dashboard.members.length < dashboard.membersTotal);
    assert.ok(Buffer.byteLength(JSON.stringify(dashboard)) <= MAX_SWARM_DASHBOARD_PROJECTION_BYTES);
    const ids = new Set(dashboard.members.map(row => row.agentId));
    assert.ok(!ids.has(helper));
    if (!byteLimit) assert.ok(ids.has(lead));
    assert.ok(dashboard.members.every(row => !row.parentAgentId || ids.has(row.parentAgentId)));
    assert.deepEqual(dashboard.graph.edges, []);
  });
}

test("released and replaced owners return to the pool while stale and in-flight bindings stay out", () => {
  const input = fixture([], 5);
  const { reservations, board, members } = input.routing;
  reservations[0] = { ...reservations[0], status: "released", releaseReason: "reassigned" };
  reservations[1] = { ...reservations[1], status: "released", releaseReason: "reassigned" };
  reservations[2] = { ...reservations[2], status: "reserved", boundAgentId: undefined };
  reservations[3] = { ...reservations[3], taskAttempt: 2 };
  board.tasks = board.tasks.map((task, index) => index < 2 ? {
    ...task, attempt: 2, previousOwnerAgentIds: ["worker-" + index],
    ...(index === 0 && { returnedBy: "worker-0", awaitingRedispatch: true as const }),
  } : task);
  members.push({ ...members[2], agentId: "new", attempt: 2, dispatchId: "new-ticket" });
  reservations.push({ ...reservations[1], status: "bound", boundAgentId: "new", dispatchId: "new-ticket", taskAttempt: 2 });
  input.agentsById.set("new", child("new"));
  input.agentsById.set("copy", { ...input.agentsById.get("worker-4")!, id: "copy" });
  const { dashboard } = buildSwarmDashboardProjection(input);
  assert.deepEqual(dashboard.members.map(member => member.agentId), ["root", "worker-4", "new"]);
  assert.deepEqual(dashboard.otherAgents.map(agent => agent.agentId), ["worker-0", "worker-1"]);
});

test("a verified prior-generation child can appear outside the board without its old role or task privileges", () => {
  const input = fixture([], 1);
  const ticket = input.routing.reservations[0];
  const agent = input.agentsById.get("worker-0")!;
  const labels = { ...agent.labels, [SWARM_LABEL_KEYS.runId]: "previous", [SWARM_GENERATION_LABEL]: "1" };
  input.routing.reservations[0] = { ...ticket, generation: 1, runId: "previous" };
  input.agentsById.set(agent.id, { ...agent, labels });
  input.agentsById.set("copy", child("copy", { labels }));
  const { dashboard } = buildSwarmDashboardProjection(input);
  assert.equal(dashboard.membersTotal, 1);
  assert.deepEqual(dashboard.otherAgents, [{
    agentId: agent.id, roleId: "backend", status: "idle", agentWorkspaceId: "ws", navigable: true, pendingWakeup: false,
  }]);
});

test("verified empty run shows trusted children in status order with no Swarm privileges", () => {
  const input = fixture();
  const children = [
    child("idle", { title: "[backend] Title hint", workspaceId: null }),
    child("waiting"), child("init", { status: "initializing" }),
    child("running-b", { status: "running", workspaceId: "tree", labels: { [LABEL_KEYS.role]: "backend" } }),
    child("running-a", { status: "running", parentAgentId: "idle" }),
    child("deep", { parentAgentId: "running-a" }), child("orphan", { parentAgentId: "missing" }),
    child("foreign", { parentServerId: "remote" }), child("archived", { archivedAt: "yesterday" }),
    child("closed", { status: "closed" }), child("closed-parent", { parentAgentId: "closed" }),
    child("background", { background: true }), child("nested", { labels: { [LABEL_KEYS.kind]: "commander" } }),
    child("nested-child", { parentAgentId: "nested" }), child("error", { status: "error" }),
    child("conflict", { labels: { [PARENT_AGENT_ID_LABEL]: "other" } }),
    child("conflicting-role", { labels: { [LABEL_KEYS.role]: "backend" }, metadata: { [METADATA_KEYS.roleId]: "qa" } }),
    child("binding"), child("forged", { labels: { [SWARM_LABEL_KEYS.runId]: scope.runId } }),
  ];
  for (const agent of children) input.agentsById.set(agent.id, agent);
  const { dashboard, recentMessages } = buildSwarmDashboardProjection({
    ...input, routing: null, pendingWakeupAgentIds: new Set(["waiting"]), bindingAgentIds: new Set(["binding"]),
  });
  assert.partialDeepStrictEqual(dashboard, {
    runId: null, generation: 0, revision: 0, membersTotal: 1, otherAgentsTotal: 5, messageRoutes: [],
    graph: { edges: [], rootAnnouncementCount: 0, retainedMessageCount: 0, evictedThroughRevision: 0 },
  });
  assert.deepEqual(recentMessages, []);
  assert.deepEqual(dashboard.otherAgents.map(agent => agent.agentId), ["running-a", "running-b", "init", "waiting", "idle"]);
  assert.deepEqual(dashboard.otherAgents[1], {
    agentId: "running-b", roleId: "backend", status: "running", agentWorkspaceId: "tree", navigable: true, pendingWakeup: false,
  });
  assert.partialDeepStrictEqual(dashboard.otherAgents.at(-1), { roleId: null, agentWorkspaceId: null, navigable: false });
  assert.equal(dashboard.otherAgents[3].pendingWakeup, true);
});

test("dashboard returns only independent safe public summaries, never private text or synthesized prefixes", () => {
  const body = "Private instructions " + "x".repeat(330);
  const input = fixture([
    message(1, { body, summary: body.slice(0, 300) }), message(2, { body, summary: "to B", toAgentIds: ["B"] }),
    message(3, { body, summary: "to role", toRoleIds: ["backend"] }),
    message(4, { body, summary: "to task", toTaskIds: ["T"] }),
    message(5, { body, summary: "/Users/private/file" }), message(6, { body, summary: "password=hidden" }),
    message(7, { body, summary: "initialPrompt: private" }),
    message(8, { body, kind: "contract", contractKey: "api", contractVersion: 1 }),
    message(9, { body, summary: "public\n" + "字".repeat(400) }),
  ]);
  const projected = buildSwarmDashboardProjection(input);
  assert.deepEqual(projected.recentMessages.slice(0, 8).map(item => item.body), Array(8).fill("[REDACTED]"));
  assert.equal(projected.recentMessages[8].body, "public " + "字".repeat(293));
  assert.doesNotMatch(JSON.stringify(projected), /private|internal note|password|initialPrompt|to role|to task|to B/i);
});

test("UTF-8 budget removes edges then oldest routes, preserving current identities and deterministic joins", () => {
  const posts = Array.from({ length: 50 }, (_, i) => message(i + 1, {
    toAgentIds: ["worker-0", ...Array.from({ length: 11 }, (_, n) => "会".repeat(245) + i + "-" + n)],
  }));
  const input = fixture(posts, 1);
  input.agentsById.set("other", child("other"));
  const result = buildSwarmDashboardProjection(input);
  const { dashboard, recentMessages } = result;
  assert.ok(Buffer.byteLength(JSON.stringify(dashboard)) <= MAX_SWARM_DASHBOARD_PROJECTION_BYTES);
  assert.equal(dashboard.truncated, true);
  assert.equal(dashboard.graph.edgesTruncated, true);
  assert.equal(dashboard.graph.edges.length, 0);
  assert.ok(dashboard.messageRoutes.length > 0 && dashboard.messageRoutes.length < 50);
  assert.equal(dashboard.messageRoutes.at(-1)?.revision, 50);
  assert.deepEqual(recentMessages.map(item => item.messageId), dashboard.messageRoutes.map(item => item.messageId));
  assert.deepEqual(collectSwarmDashboardAgentIds(dashboard).slice(0, 3), ["root", "worker-0", "other"]);
  assert.deepEqual(buildSwarmDashboardProjection(input), result);
  assert.equal(input.routing.board.messages.length, 50);
});

test("when identities alone exceed the byte budget, trim lower priority children before any member", () => {
  const input = fixture([], 128);
  const workspaceId = "工".repeat(256);
  for (const [id, agent] of input.agentsById) {
    input.agentsById.set(id, { ...agent, workspaceId });
  }
  for (const ticket of input.routing.reservations) ticket.workspaceId = workspaceId;
  for (const member of input.routing.members) member.workspaceId = workspaceId;
  for (let index = 0; index < 96; index++) {
    const id = "会".repeat(250) + index;
    input.agentsById.set(id, child(id, { workspaceId, status: index === 95 ? "running" : "initializing" }));
  }
  const { dashboard } = buildSwarmDashboardProjection(input);
  assert.ok(Buffer.byteLength(JSON.stringify(dashboard)) <= MAX_SWARM_DASHBOARD_PROJECTION_BYTES);
  assert.equal(dashboard.truncated, true);
  assert.equal(dashboard.members.length, 129);
  assert.equal(dashboard.otherAgentsTotal, 96);
  assert.equal(dashboard.otherAgentsActiveCount, 96);
  assert.ok(dashboard.otherAgents.length < 96);
  assert.equal(dashboard.otherAgents[0].status, "running");
});
