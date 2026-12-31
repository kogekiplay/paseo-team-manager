import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLOSED_ARCHIVE_GRACE_MS, selectSubagentsToArchive, selectSwarmManagedArchivePlan, type SubagentHygieneCandidate,
} from "../subagent-hygiene.ts";
import { computeSwarmProtectedAgentIds } from "../swarm-capacity.ts";

const nowMs = Date.parse("2026-12-18T00:00:00Z");
const ago = (ms: number) => new Date(nowMs - ms).toISOString();
const options = { mode: "auto" as const, nowMs, commanderWorkspaceId: "main", keepWarmPerRole: 0 };
const idle = (agentId: string, fields: Partial<SubagentHygieneCandidate> = {}): SubagentHygieneCandidate =>
  ({ agentId, status: "idle", roleId: "backend", workspaceId: "main", ...fields });
const lead = (agentId: string, fields: Partial<SubagentHygieneCandidate> = {}) =>
  idle(agentId, { parentAgentId: "root", swarmDepth: 1, swarmRoleKind: "lead", ...fields });
const helper = (agentId: string, parentAgentId: string, fields: Partial<SubagentHygieneCandidate> = {}) =>
  idle(agentId, { parentAgentId, swarmDepth: 2, swarmRoleKind: "helper", ...fields });
const poolIdle = { isSwarmPoolWorker: true, swarmWorkerState: "idle", swarmPoolKeepIdle: true } as const;

for (const mode of ["auto", "manual"] as const) {
  test(mode + " protects desired idle pool workers independently of ordinary warm slots", () => {
    const directChildren = [
      idle("resident-a", { ...poolIdle, updatedAt: ago(0) }), idle("resident-b", poolIdle),
      idle("warm", { updatedAt: ago(10) }), idle("old", { syncStatus: "replace-provider" }),
    ];
    const plan = selectSwarmManagedArchivePlan({
      ...options, mode, keepWarmPerRole: 1, directChildren, helpers: [],
    });
    assert.deepEqual(plan.skippedProtectedIds, ["resident-a", "resident-b"]);
    assert.deepEqual(plan.keptWarmIds, ["warm"]);
    assert.deepEqual(plan.directChildCandidates, [{ agentId: "old", reason: "superseded-provider" }]);
  });

  test(mode + " allows scale-down and ordinary idle cleanup while protecting active claims", () => {
    const agents = [
      idle("requested", { ...poolIdle, swarmPoolRetireRequested: true }),
      idle("retiring", { ...poolIdle, swarmWorkerState: "retiring" }),
      idle("retired", { ...poolIdle, swarmWorkerState: "retired" }),
      idle("excess", { ...poolIdle, swarmPoolKeepIdle: false }),
      idle("non-pool", { ...poolIdle, isSwarmPoolWorker: false }),
      idle("legacy", { swarmRoleKind: "worker", swarmDepth: 1 }),
      idle("claimed", { isSwarmPoolWorker: true, swarmWorkerState: "assigned", hasActiveSwarmClaim: true }),
      idle("wanted", poolIdle),
    ];
    const plan = selectSubagentsToArchive({ ...options, mode, agents });
    assert.deepEqual(plan.skippedProtectedIds, ["claimed", "wanted"]);
    assert.deepEqual(plan.archiveCandidates, ["excess", "legacy", "non-pool", "requested", "retired", "retiring"]
      .map(agentId => ({ agentId, reason: "surplus-idle" })));
  });
}

test("automatic cleanup keeps sleeping residents after the grace period until retirement", () => {
  const closed = { ...poolIdle, status: "closed" };
  const agents = [
    idle("recent", { ...closed, updatedAt: ago(CLOSED_ARCHIVE_GRACE_MS - 1) }),
    idle("old", { ...closed, updatedAt: ago(CLOSED_ARCHIVE_GRACE_MS) }),
    idle("retired", { ...closed, updatedAt: ago(CLOSED_ARCHIVE_GRACE_MS), swarmPoolRetireRequested: true }),
    idle("surplus", { ...closed, updatedAt: ago(CLOSED_ARCHIVE_GRACE_MS), swarmPoolKeepIdle: false }),
  ];
  const retired = ["retired", "surplus"].map(agentId => ({ agentId, reason: "closed" }));
  assert.deepEqual(selectSubagentsToArchive({ ...options, agents }).archiveCandidates, retired);
  assert.deepEqual(selectSubagentsToArchive({ ...options, agents, mode: "manual" }).archiveCandidates, [
    { agentId: "recent", reason: "closed" }, { agentId: "old", reason: "closed" }, ...retired,
  ]);
});

test("Helpers drain by default and a Lead only becomes eligible after the host confirms archival", () => {
  const helpers = [helper("idle", "a"), helper("closed", "b", { status: "closed", roleId: null })];
  const directChildren = [lead("a"), lead("b", { status: "closed" }), idle("ordinary")];
  const input = { ...options, helpers, directChildren };
  const snapshot = structuredClone(input);
  const first = selectSwarmManagedArchivePlan(input);
  assert.deepEqual(first.helperLeafCandidates, [
    { agentId: "idle", reason: "surplus-idle" }, { agentId: "closed", reason: "closed" },
  ]);
  assert.deepEqual(first.directChildCandidates, [{ agentId: "ordinary", reason: "surplus-idle" }]);
  assert.deepEqual(first.keptWarmIds, []);
  assert.deepEqual(first.skippedProtectedIds, ["a", "b"]);
  assert.equal(first.needsFollowupPass, true);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(selectSwarmManagedArchivePlan(input), first);

  const second = selectSwarmManagedArchivePlan({
    ...input, helpers: [{ ...helpers[0], archivedAt: ago(0) }], directChildren: directChildren.slice(0, 2),
  });
  assert.deepEqual(second.helperLeafCandidates, []);
  assert.deepEqual(second.directChildCandidates, [
    { agentId: "b", reason: "closed" }, { agentId: "a", reason: "surplus-idle" },
  ]);
  assert.equal(second.needsFollowupPass, false);
});

test("every unarchived Helper blocks its own Lead, even if the Helper is ineligible for cleanup", () => {
  const helpers = [
    helper("running", "a", { status: "running" }), helper("starting", "b", { status: "initializing" }),
    helper("failed", "c", { status: "error" }), helper("background", "d", { background: true }),
    helper("nested", "e", { protectedFromParentArchive: true }), helper("parent", "f", { hasLiveChildren: true }),
    helper("active", "g", { hasActiveSwarmTask: true }), helper("reserved", "h", { hasPendingSwarmReservation: true }),
    helper("recent", "i", { status: "closed", updatedAt: ago(CLOSED_ARCHIVE_GRACE_MS - 1) }),
    helper("locked", "j"),
  ];
  const directChildren = helpers.map(({ parentAgentId }) => lead(parentAgentId!, { status: "closed" }));
  const plan = selectSwarmManagedArchivePlan({
    ...options, helpers, directChildren, protectedAgentIds: new Set(["locked"]),
  });
  assert.deepEqual(plan, {
    helperLeafCandidates: [], directChildCandidates: [], needsFollowupPass: false, keptWarmIds: [],
    skippedBusyIds: ["running", "starting"], skippedErrorIds: ["failed"], skippedWorktreeIds: [],
    skippedProtectedIds: ["nested", "parent", "active", "reserved", "locked", ...directChildren.map(c => c.agentId)],
  });
});

test("follow-up requires an idle or closed parent of a selected Helper on the same branch", () => {
  const input = {
    ...options, mode: "manual" as const,
    helpers: [helper("recent", "a", { status: "closed", updatedAt: ago(10) }), helper("busy", "b", { status: "running" })],
    directChildren: [lead("a", { status: "running" }), lead("b")],
  };
  const plan = selectSwarmManagedArchivePlan(input);
  assert.deepEqual(plan.helperLeafCandidates, [{ agentId: "recent", reason: "closed" }]);
  assert.deepEqual(plan.directChildCandidates, []);
  assert.equal(plan.needsFollowupPass, false);
  assert.deepEqual(selectSwarmManagedArchivePlan({ ...input, closedGraceMs: 11 }).helperLeafCandidates, []);
});

test("warm slots are independent per Lead and normalized role, separate from the direct default", () => {
  const input = {
    mode: "manual" as const, nowMs,
    helpers: [
      helper("stale", "a", { syncStatus: "replace-provider" }), helper("healthy", "a", { roleId: " Backend " }),
      helper("qa", "a", { roleId: "qa" }), helper("other", "b"),
    ],
    directChildren: [lead("a"), lead("b"), idle("worker", { swarmDepth: 1, swarmRoleKind: "worker" })],
  };
  const defaults = selectSwarmManagedArchivePlan(input);
  assert.deepEqual(defaults.keptWarmIds, ["worker"]);
  assert.deepEqual(defaults.helperLeafCandidates.map(c => c.agentId), ["healthy", "stale", "qa", "other"]);
  const plan = selectSwarmManagedArchivePlan({ ...input, keepWarmHelpersPerLeadRole: 1 });
  assert.deepEqual(plan.keptWarmIds, ["healthy", "qa", "other", "worker"]);
  assert.deepEqual(plan.helperLeafCandidates, [{ agentId: "stale", reason: "superseded-provider" }]);
  assert.deepEqual(plan.directChildCandidates, []);
  assert.deepEqual(plan.skippedProtectedIds, ["a", "b"]);
});

test("unmerged worktrees block both tiers even when closed or in the commander workspace", () => {
  for (const status of ["idle", "closed"]) {
    const fields = { status, hasUnmergedWorktree: true };
    const plan = selectSwarmManagedArchivePlan({
      ...options, helpers: [helper("leaf", "a", fields)], directChildren: [lead("a"), lead("b", fields)],
    });
    assert.deepEqual(plan.skippedWorktreeIds, ["leaf", "b"]);
    assert.deepEqual(plan.skippedProtectedIds, ["a"]);
    assert.deepEqual(plan.helperLeafCandidates, []);
    assert.deepEqual(plan.directChildCandidates, []);
  }
});

test("desktop locks, Swarm wakeups, nested commanders, live descendants, tasks and reservations compose", () => {
  const directChildren = [
    lead("a"), idle("waiting"), idle("nested", { protectedFromParentArchive: true }), idle("wake"),
    idle("parent", { hasLiveChildren: true }), idle("task", { hasActiveSwarmTask: true, status: "running" }),
    idle("reserved", { status: "closed", hasPendingSwarmReservation: true }), idle("free"),
  ];
  const helpers = [helper("owner", "a"), helper("callback", "a")];
  const swarmIds = computeSwarmProtectedAgentIds({
    nowMs, rootCommanderId: "root", currentGeneration: 1, pendingWakeupAgentIds: ["wake", "callback"],
    agents: [...directChildren, ...helpers].map(agent => ({
      ...agent, rootCommanderId: "root", parentAgentId: agent.parentAgentId ?? "root",
    })),
  });
  const protectedAgentIds = new Set(["owner", "waiting", ...swarmIds]);
  const plan = selectSwarmManagedArchivePlan({ ...options, helpers, directChildren, protectedAgentIds });
  assert.deepEqual(plan.helperLeafCandidates, []);
  assert.deepEqual(plan.directChildCandidates, [{ agentId: "free", reason: "surplus-idle" }]);
  assert.deepEqual(plan.skippedProtectedIds, [
    "owner", "callback", "a", "waiting", "nested", "wake", "parent", "task", "reserved",
  ]);
});

test("direct selection reports overlapping Swarm and worktree protection before ranking or grace", () => {
  const agents = [
    idle("task", { hasActiveSwarmTask: true }), idle("reservation", { hasPendingSwarmReservation: true }),
    idle("both", { status: "closed", updatedAt: ago(0), hasActiveSwarmTask: true, hasUnmergedWorktree: true }),
  ];
  const plan = selectSubagentsToArchive({ ...options, agents });
  assert.deepEqual(plan.skippedProtectedIds, ["task", "reservation", "both"]);
  assert.deepEqual(plan.skippedWorktreeIds, ["both"]);
  assert.deepEqual(plan.archiveCandidates, []);
});

test("missing parent and contradictory tier markers cannot authorize cleanup", () => {
  const plan = selectSwarmManagedArchivePlan({
    ...options, helpers: [helper("orphan", ""), helper("wrong-depth", "a", { swarmDepth: 1 })],
    directChildren: [lead("a"), idle("commander", { swarmRoleKind: "commander" }), helper("misplaced", "a")],
  });
  assert.deepEqual(plan.skippedProtectedIds, ["orphan", "wrong-depth", "a", "commander", "misplaced"]);
  assert.deepEqual(plan.helperLeafCandidates, []);
  assert.deepEqual(plan.directChildCandidates, []);
});
