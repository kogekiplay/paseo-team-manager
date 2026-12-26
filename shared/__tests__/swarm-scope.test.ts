import assert from "node:assert/strict";
import { test } from "node:test";
import { LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL } from "../settings.ts";
import { computeSwarmAuthoritativeCapacity } from "../swarm-capacity.ts";
import { computeSwarmCapacitySummary } from "../swarm-mode.ts";
import {
  SWARM_LABEL_KEYS, SWARM_METADATA_KEYS, buildSwarmRootTree, collectSwarmAncestorIds, collectSwarmDescendantIds,
  isWithinSwarmSubtree, parseSwarmAgentMarkers, resolveSwarmCapabilities, resolveSwarmMemberRoot,
  type SwarmScopeAgentRecord, type SwarmScopeFailure,
} from "../swarm-scope.ts";

const root = { id: "root", status: "idle", workspaceId: "main" };
const options = { localServerId: "Server-A", maxDepth: 2, authorizedLeadAgentIds: new Set(["lead"]) } as const;
const active = { maxDepth: 2, swarmActive: true, allowLeadSpawn: true, hasNativeCreate: true, isReadOnlyRole: false } as const;
const role = { [LABEL_KEYS.role]: "backend" };
const disabled = { [METADATA_KEYS.teamEnabled]: false };

function child(id: string, parentAgentId = root.id, patch: Partial<SwarmScopeAgentRecord> = {}): SwarmScopeAgentRecord {
  return { id, status: "running", parentAgentId, labels: role, ...patch };
}

function byId(agents: readonly SwarmScopeAgentRecord[]) {
  return new Map(agents.map(agent => [agent.id, agent]));
}

function treeFor(agents: readonly SwarmScopeAgentRecord[], rootCommanderId = root.id) {
  return buildSwarmRootTree({ ...options, rootCommanderId, agents });
}

function expectFailure(agents: readonly SwarmScopeAgentRecord[], agentId: string, reason: SwarmScopeFailure) {
  const result = resolveSwarmMemberRoot({ ...options, agentsById: byId(agents), agentId });
  assert.deepEqual(result, { ok: false, agentId, reason });
}

test("plugin markers normalize quoted labels and typed metadata without coercing invalid values", () => {
  assert.deepEqual(SWARM_LABEL_KEYS, {
    runId: "paseo-team-manager.swarm-run-id", taskId: "paseo-team-manager.swarm-task-id",
    dispatchId: "paseo-team-manager.swarm-dispatch-id", depth: "paseo-team-manager.swarm-depth",
    lead: "paseo-team-manager.swarm-lead",
  });
  const labels = {
    ['"' + SWARM_LABEL_KEYS.runId + '"']: " Run-A ", [SWARM_LABEL_KEYS.taskId]: " T1 ",
    [SWARM_LABEL_KEYS.depth]: " 2 ", [SWARM_LABEL_KEYS.lead]: " FALSE ",
  };
  const metadata = {
    [SWARM_METADATA_KEYS.runId]: "older", [SWARM_METADATA_KEYS.dispatchId]: " D1 ",
    [SWARM_METADATA_KEYS.depth]: 1, [SWARM_METADATA_KEYS.lead]: true,
  };
  assert.deepEqual(parseSwarmAgentMarkers(labels, metadata), {
    runId: "Run-A", taskId: "T1", dispatchId: "D1", createNonce: null, declaredDepth: 2, leadFlag: false,
  });
  assert.deepEqual(parseSwarmAgentMarkers(null, metadata), {
    runId: "older", taskId: null, dispatchId: "D1", createNonce: null, declaredDepth: 1, leadFlag: true,
  });
  assert.equal(parseSwarmAgentMarkers({ [SWARM_LABEL_KEYS.depth]: "0" }).declaredDepth, 0);
  for (const depth of [false, -1, 1.5, "2e0", "01", "3", 3, [], {}, null]) {
    assert.deepEqual(parseSwarmAgentMarkers(null, {
      [SWARM_METADATA_KEYS.depth]: depth, [SWARM_METADATA_KEYS.lead]: "yes", [SWARM_METADATA_KEYS.runId]: " ",
      [SWARM_METADATA_KEYS.taskId]: "x\ny", [SWARM_METADATA_KEYS.dispatchId]: { id: "D1" },
    }), { runId: null, taskId: null, dispatchId: null, createNonce: null, declaredDepth: null, leadFlag: false });
  }
});

test("only metadata can attest to creation, even when labels contain the nonce key", () => {
  const key = SWARM_METADATA_KEYS.createNonce;
  assert.equal(key, "paseo-team-manager.swarm-create-nonce");
  const labels = { [key]: "untrusted" };
  assert.equal(parseSwarmAgentMarkers(labels).createNonce, null);
  assert.equal(parseSwarmAgentMarkers(labels, { [key]: "issued" }).createNonce, "issued");
  for (const value of ["", " issued ", 1, false, null]) {
    assert.equal(parseSwarmAgentMarkers(labels, { [key]: value }).createNonce, null);
  }
});

test("single-record and directory resolution agree across worktrees, regardless of directory order", () => {
  const agents = [
    child("helper", "lead", { workspaceId: "worktree", labels: {}, metadata: { [METADATA_KEYS.roleId]: "QA" } }),
    child("lead", root.id, { parentServerId: " Server-A ", workspaceId: "other" }),
    { id: "worker", status: "initializing", labels: { ...role, [PARENT_AGENT_ID_LABEL]: " root " } },
    root,
  ];
  const tree = treeFor(agents);
  const agentsById = byId(agents);
  for (const [agentId, depth, roleKind, parentAgentId] of [
    ["root", 0, "commander", null], ["lead", 1, "lead", "root"], ["worker", 1, "worker", "root"],
    ["helper", 2, "helper", "lead"],
  ] as const) {
    const result = resolveSwarmMemberRoot({ ...options, agentsById, agentId });
    assert.partialDeepStrictEqual(result, { ok: true, rootCommanderId: "root", parentAgentId, roleKind, depth });
    assert.deepEqual(result, { ok: true, reason: null, ...tree.nodesById.get(agentId) });
  }
  assert.partialDeepStrictEqual(tree.nodesById.get("helper"), { roleId: "qa", workspaceId: "worktree" });
  assert.deepEqual(collectSwarmAncestorIds(tree, "helper"), ["lead", "root"]);
  assert.deepEqual(collectSwarmDescendantIds(tree, "root"), ["lead", "worker", "helper"]);
  assert.deepEqual(collectSwarmAncestorIds(tree, "root"), []);
  assert.deepEqual(collectSwarmDescendantIds(tree, "missing"), []);
});

test("a nested Commander is its own Root and never reaches the outer team or its pool", () => {
  const nested = child("nested", "root", { labels: { [LABEL_KEYS.kind]: "commander" } });
  const agents = [root, child("outer"), nested, child("lead", "nested"), child("helper", "lead")];
  const outer = treeFor(agents);
  const inner = treeFor(agents, "nested");
  assert.deepEqual(outer.poolAgents.map(agent => agent.agentId), ["outer"]);
  assert.deepEqual(collectSwarmDescendantIds(outer, "root"), ["outer"]);
  assert.deepEqual(outer.depthOverflowAgentIds, []);
  assert.deepEqual([...inner.nodesById.keys()], ["nested", "lead", "helper"]);
  assert.deepEqual(collectSwarmAncestorIds(inner, "helper"), ["lead", "nested"]);
  assert.equal(isWithinSwarmSubtree(outer, "root", "nested"), false);
  assert.equal(isWithinSwarmSubtree(inner, "nested", "outer"), false);
  const agentsById = byId(agents.slice(2));
  assert.partialDeepStrictEqual(resolveSwarmMemberRoot({ ...options, agentsById, agentId: "nested" }), {
    ok: true, rootCommanderId: "nested", roleKind: "commander", depth: 0, parentAgentId: null,
  });
  assert.partialDeepStrictEqual(resolveSwarmMemberRoot({ ...options, agentsById, agentId: "helper" }), {
    ok: true, rootCommanderId: "nested", roleKind: "helper", depth: 2,
  });
});

test("depth and Lead labels cannot promote a Worker, demote the Root or authorize a Helper", () => {
  const fake = { ...role, [SWARM_LABEL_KEYS.lead]: "true", [SWARM_LABEL_KEYS.depth]: "1" };
  const agents = [
    { ...root, labels: fake }, child("worker", "root", { labels: fake }),
    child("lead", "root", { labels: { ...role, [SWARM_LABEL_KEYS.depth]: "0" } }),
    child("helper", "lead", { labels: fake }),
  ];
  const input = { ...options, agentsById: byId(agents), authorizedLeadAgentIds: new Set(["lead", "helper", "root"]) };
  for (const [agentId, roleKind, depth] of [
    ["root", "commander", 0], ["worker", "worker", 1], ["lead", "lead", 1], ["helper", "helper", 2],
  ] as const) {
    const result = resolveSwarmMemberRoot({ ...input, agentId });
    assert.partialDeepStrictEqual(result, { ok: true, roleKind, depth });
  }
  const singleLevel = buildSwarmRootTree({ ...options, maxDepth: 1, rootCommanderId: "root", agents });
  assert.equal(singleLevel.nodesById.get("lead")?.roleKind, "worker");
  assert.equal(singleLevel.nodesById.get("helper")?.roleKind, "helper");
  assert.equal(isWithinSwarmSubtree(singleLevel, "lead", "helper"), false);
  assert.equal(singleLevel.poolAgents.length, 3);
});

test("a known run must match the Worker chain and older runs remain in shared capacity", () => {
  const labels = { ...role, [SWARM_LABEL_KEYS.runId]: "R2" };
  const agents = [root, child("lead", "root", { labels }), child("helper", "lead", { labels })];
  const input = { ...options, agentsById: byId(agents), agentId: "helper", knownRunId: "R2" };
  assert.equal(resolveSwarmMemberRoot(input).ok, true);
  assert.equal(resolveSwarmMemberRoot({ ...input, knownRunId: "R1" }).reason, "run-mismatch");
  input.agentsById.set("lead", child("lead", "root", { labels: { ...role, [SWARM_LABEL_KEYS.runId]: "R1" } }));
  assert.equal(resolveSwarmMemberRoot(input).reason, "run-mismatch");
  assert.equal(treeFor([...input.agentsById.values()]).poolAgents.length, 2);
});

test("cycles, dangling parent addresses and mismatched snapshot IDs fail closed", () => {
  expectFailure([child("a", "a")], "a", "cycle");
  expectFailure([child("a", "b"), child("b", "a")], "a", "cycle");
  expectFailure([child("a", "b"), child("b", "c"), child("c", "a")], "a", "cycle");
  expectFailure([child("a", "missing")], "a", "orphan-parent");
  expectFailure([], "missing", "orphan-parent");
  const agentsById = byId([root, child("lead")]);
  agentsById.set("root", { ...root, id: "wrong" });
  assert.equal(resolveSwarmMemberRoot({ ...options, agentsById, agentId: "lead" }).reason, "orphan-parent");
  assert.equal(treeFor([root, child("lead")], "lead").nodesById.size, 0);
});

test("an explicit nested Commander cannot mask a cycle through children or outer ancestors", () => {
  const nested = child("nested", "parent", { labels: { [LABEL_KEYS.kind]: "commander" } });
  for (const chain of [
    [child("parent", "nested")],
    [child("parent", "outer"), child("outer", "nested")],
    [child("parent", "outer"), child("outer", "parent")],
  ]) {
    const agents = [nested, ...chain, child("worker", "nested")];
    expectFailure(agents, "nested", "cycle");
    expectFailure(agents, "worker", "cycle");
    const tree = treeFor(agents, "nested");
    assert.equal(tree.nodesById.size, 0);
    assert.deepEqual(tree.poolAgents, []);
  }
  expectFailure([nested, child("parent", "nested")], "parent", "cycle");
});

test("both address fields must prove a local parent even for identical IDs and quoted host labels", () => {
  const serverKey = '"paseo.parent-server-id"';
  for (const patch of [
    { parentServerId: "server-a" },
    { parentServerId: "Server-A", labels: { ...role, [serverKey]: "Server-B" } },
    { parentServerId: "Server-B", labels: { ...role, [serverKey]: "Server-A" } },
  ]) {
    const agents = [root, child("lead", "root", patch), child("helper", "lead")];
    expectFailure(agents, "lead", "cross-host");
    expectFailure(agents, "helper", "cross-host");
    assert.deepEqual(treeFor(agents).poolAgents, []);
  }
  const local = [root, child("lead"), child("helper", "lead", { labels: { ...role, [serverKey]: " Server-A " } })];
  assert.equal(treeFor(local).poolAgents.length, 2);
  assert.equal(resolveSwarmMemberRoot({
    ...options, agentsById: byId(local), agentId: "helper", localServerId: undefined,
  }).reason, "cross-host");
});

test("inactive, archived, background and disabled snapshots invalidate the entire authorization path", () => {
  for (const [patch, reason] of [
    [{ archived: true }, "archived"], [{ archivedAt: "2026-01-01" }, "archived"], [{ status: "closed" }, "inactive"],
    [{ background: true }, "background"], [{ metadata: disabled }, "team-disabled"],
  ] as const) {
    const agents = [root, child("lead", "root", patch), child("helper", "lead")];
    expectFailure(agents, "lead", reason);
    expectFailure(agents, "helper", reason);
    const tree = treeFor(agents);
    assert.deepEqual([...tree.nodesById.keys()], ["root"]);
    if (reason === "archived" || reason === "background") assert.deepEqual(tree.poolAgents, []);
    const inactiveRoot = [{ ...root, ...patch }, child("lead")];
    expectFailure(inactiveRoot, "lead", reason);
    assert.equal(treeFor(inactiveRoot).nodesById.size, 0);
  }
});

test("a closed Lead retains capacity and archive paths to Helpers without authorizing the branch", () => {
  const agents = [
    root, child("lead", root.id, { status: "closed" }), child("busy", "lead"),
    child("queued", "lead", { status: "idle" }), child("standby", "lead", { status: "idle" }),
    child("nested", "lead", { labels: { [LABEL_KEYS.kind]: "commander" } }), child("other", "nested"),
  ];
  const tree = treeFor(agents);
  assert.deepEqual([...tree.nodesById.keys()], ["root"]);
  assert.deepEqual(tree.poolAgents.map(agent => agent.agentId), ["busy", "queued", "standby"]);
  assert.deepEqual(collectSwarmAncestorIds(tree, "busy"), ["lead", "root"]);
  assert.equal(isWithinSwarmSubtree(tree, "lead", "busy"), false);
  expectFailure(agents, "queued", "inactive");
  const capacity = computeSwarmAuthoritativeCapacity({
    currentGeneration: 1, localServerId: options.localServerId, rootCommanderId: root.id,
    agents: tree.poolAgents, pendingWakeupAgentIds: ["queued"], nowMs: 1,
    capacityKnown: true, totalCap: 3, roleCaps: { backend: 3 },
  });
  assert.partialDeepStrictEqual(capacity, {
    totalRunning: 1, totalPendingWakeup: 1, totalStandby: 1, totalAvailableSlots: 1,
    byRole: { backend: { running: 1, reserved: 1, available: 1 } },
  });
});

test("unmanaged, historical and conflict children consume pool slots without subtree permissions", () => {
  const agents = [
    root, child("untagged", "root", { labels: {} }),
    child("historical", "root", { labels: {}, metadata: { [METADATA_KEYS.teamEnabled]: true, [METADATA_KEYS.presetId]: "old" } }),
    child("conflict", "root", { labels: { ...role, [LABEL_KEYS.kind]: "commander" } }),
    child("mismatch", "root", { labels: { ...role, [PARENT_AGENT_ID_LABEL]: "other" } }),
    child("title", "root", { title: "[backend] untrusted", labels: {} }),
    child("old-role", "root", { labels: { ...role, [LABEL_KEYS.preset]: "retired" } }),
  ];
  const tree = treeFor(agents);
  assert.deepEqual([...tree.nodesById.keys()], ["root", "old-role"]);
  assert.equal(computeSwarmCapacitySummary(tree.poolAgents, 8)?.totalRunning, 6);
  for (const id of ["conflict", "mismatch"]) expectFailure(agents, id, "role-conflict");
  for (const id of ["untagged", "historical", "title"]) expectFailure(agents, id, "unmanaged-child");
  assert.equal(isWithinSwarmSubtree(tree, "conflict", "conflict"), false);
  assert.equal(isWithinSwarmSubtree(tree, "root", "title"), false);
  assert.deepEqual(collectSwarmAncestorIds(tree, "historical"), ["root"]);
});

test("overflow descendants count once, protect all ancestors and freeze only their own branch", () => {
  const agents = [
    root, child("lead"), child("helper", "lead"), child("third", "helper"), child("fourth", "third"),
    child("other"), child("sibling", "other"), child("third", "helper"), child("closed", "helper", { status: "closed" }),
  ];
  const tree = buildSwarmRootTree({
    ...options, rootCommanderId: "root", agents, authorizedLeadAgentIds: new Set(["lead", "other"]),
  });
  expectFailure(agents, "third", "depth-overflow");
  expectFailure(agents, "fourth", "depth-overflow");
  assert.deepEqual(tree.depthOverflowAgentIds, ["third", "fourth"]);
  assert.deepEqual(tree.frozenBranchAgentIds, new Set(["lead"]));
  assert.equal(computeSwarmCapacitySummary(tree.poolAgents, 8)?.totalRunning, 6);
  assert.deepEqual(collectSwarmAncestorIds(tree, "fourth"), ["third", "helper", "lead", "root"]);
  assert.deepEqual(collectSwarmDescendantIds(tree, "lead"), ["helper", "third", "fourth"]);
  assert.equal(isWithinSwarmSubtree(tree, "root", "third"), false);
  for (const agentId of ["lead", "other"]) {
    const node = tree.nodesById.get(agentId)!;
    const capabilities = resolveSwarmCapabilities({
      ...active, roleKind: node.roleKind, allowLeadSpawn: !tree.frozenBranchAgentIds.has(agentId),
    });
    assert.equal(capabilities.canSpawnHelpers, agentId === "other");
  }
});

test("a later archive or reparent snapshot supersedes the previous directory edge", () => {
  const tree = treeFor([
    root, child("lead"), child("moving"), child("archived"),
    child("moving", "lead"), child("archived", "root", { archived: true }),
  ]);
  assert.deepEqual(tree.poolAgents.map(agent => agent.agentId), ["lead", "moving"]);
  assert.deepEqual(collectSwarmAncestorIds(tree, "moving"), ["lead", "root"]);
});

test("only the Commander spans branches and only a Lead has authority over direct Helpers", () => {
  const agents = [root, child("lead"), child("other"), child("worker"), child("a", "lead"), child("b", "other")];
  const tree = buildSwarmRootTree({
    ...options, rootCommanderId: "root", agents, authorizedLeadAgentIds: new Set(["lead", "other"]),
  });
  for (const actor of tree.nodesById.keys()) {
    for (const target of tree.nodesById.keys()) {
      const allowed = actor === "root" || actor === target ||
        (actor === "lead" && target === "a") || (actor === "other" && target === "b");
      assert.equal(isWithinSwarmSubtree(tree, actor, target), allowed, actor + " -> " + target);
    }
  }
  assert.equal(isWithinSwarmSubtree(tree, "missing", "missing"), false);
});

test("capabilities require an active Swarm, task permission, depth and native creation", () => {
  const board = {
    canReadBoard: true, canWriteBoard: true, canPlanSwarm: false, canSpawnHelpers: false,
    maxSubtreeDepth: 0, needsParentRelay: false,
  };
  for (const roleKind of ["commander", "lead", "worker", "helper"] as const) {
    assert.deepEqual(resolveSwarmCapabilities({ ...active, roleKind, swarmActive: false }), {
      ...board, canReadBoard: false, canWriteBoard: false,
    });
  }
  assert.deepEqual(resolveSwarmCapabilities({ ...active, roleKind: "commander", allowLeadSpawn: false }), {
    ...board, canPlanSwarm: true, maxSubtreeDepth: 2,
  });
  assert.deepEqual(resolveSwarmCapabilities({ ...active, roleKind: "lead" }), {
    ...board, canPlanSwarm: true, canSpawnHelpers: true, maxSubtreeDepth: 1,
  });
  for (const roleKind of ["worker", "helper"] as const) {
    assert.deepEqual(resolveSwarmCapabilities({ ...active, roleKind }), board);
  }
  assert.deepEqual(resolveSwarmCapabilities({ ...active, roleKind: "lead", maxDepth: 1 }), board);
  assert.deepEqual(resolveSwarmCapabilities({ ...active, roleKind: "lead", allowLeadSpawn: false }), board);
  assert.deepEqual(resolveSwarmCapabilities({ ...active, roleKind: "lead", hasNativeCreate: false }), {
    ...board, needsParentRelay: true,
  });
  assert.deepEqual(resolveSwarmCapabilities({ ...active, roleKind: "lead", isReadOnlyRole: true }), {
    ...board, canWriteBoard: false, needsParentRelay: true,
  });
});
