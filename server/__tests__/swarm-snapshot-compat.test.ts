import assert from "node:assert/strict";
import { test } from "node:test";
import { downgradeSwarmRootV018ToV017, validateSwarmRootV017 } from "../swarm-snapshot-compat.ts";

function legacy() {
  const identity = { serverId: "local", rootCommanderId: "root" };
  const ticket = {
    dispatchId: "dispatch", runId: "run", taskId: "t", rootCommanderId: "root", parentAgentId: "root",
    roleId: "backend", targetProvider: "codex", workspaceId: "work", taskAttempt: 1, isReuse: false,
    depth: 1, generation: 1, status: "bound", boundAgentId: "worker", createNonce: "nonce",
    createdAtMs: 1, expiresAtMs: 9001, updatedAtMs: 2,
  };
  const task = {
    taskId: "t", parentTaskId: null, roleId: "backend", title: "work", goal: "deliver",
    dependsOn: [], writePaths: [], resources: [], isolation: "inherit", workspaceId: null, baseRef: null,
    allowLeadSpawn: false, contractRefs: [], ownerAgentId: "worker", attempt: 1, status: "done",
    integrationStatus: "none", version: 3, needsContractReview: false, waitingOn: [], progressNote: null,
    createdAtMs: 1, updatedAtMs: 3, lastProgressAtMs: 3, evidence: "tests passed", blocker: null,
    previousOwnerAgentIds: [], lateProposals: [],
  };
  const receipt = {
    agentId: "worker", operationId: "op", fingerprint: "1:2:3", revision: 3, taskId: "t", taskVersion: 3, attempt: 1,
  };
  return {
    version: 1, ...identity, runGeneration: 1, configGeneration: "cfg", updatedAtMs: 3, reservations: [ticket],
    board: {
      version: 1, ...identity, runId: "run", generation: 1, status: "active", revision: 3, oldestAvailableRevision: 0,
      createdAtMs: 1, updatedAtMs: 3, tasks: [task], messages: [], contracts: [],
      operationReceipts: [receipt], postOperationDigests: [], planOperationDigests: {},
    },
  };
}

test("v0.17 snapshots preserve object identity, bytes, tickets, nonce, digests and replay fields", () => {
  const raw = legacy();
  const bytes = JSON.stringify(raw);
  const result = validateSwarmRootV017(raw);
  assert.ok(result.ok);
  assert.equal(result.snapshot, raw);
  assert.equal(JSON.stringify(result.snapshot), bytes);
  assert.deepEqual(downgradeSwarmRootV018ToV017(raw), result);
});

test("strip only recognized extensions, preserve source and allow repeated offline downgrade", () => {
  const old = legacy();
  const raw = {
    ...old, journal: { seq: 2, events: [], evictedThroughSeq: 2 },
    reservations: [{ ...old.reservations[0], returnedBy: "prior" }],
    board: {
      ...old.board, fileClaims: [], brief: { status: "confirmed" }, returnedWorktrees: [],
      tasks: [{ ...old.board.tasks[0], claimScopes: ["src"], claimedAtMs: 2, reviewHistory: [], feedback: null }],
      operationReceipts: [{ ...old.board.operationReceipts[0], releasedPaths: ["src/test"], briefVersion: 1 }],
    },
  };
  const bytes = JSON.stringify(raw);
  assert.equal(validateSwarmRootV017(raw).ok, false);
  const result = downgradeSwarmRootV018ToV017(raw);
  assert.ok(result.ok);
  assert.deepEqual(result.snapshot, old);
  assert.deepEqual(downgradeSwarmRootV018ToV017(result.snapshot), result);
  assert.equal(JSON.stringify(raw), bytes);
});

test("downgrade refuses each unsettled collaboration state without partial output", () => {
  const old = legacy();
  const pending = { ...old.board.tasks[0], status: "pending", returnedBy: "worker", awaitingRedispatch: true };
  for (const [patch, reason] of [
    [{ fileClaims: [{ path: "src/a" }] }, "ACTIVE_FILE_CLAIMS"],
    [{ brief: { status: "pending" } }, "PENDING_BRIEF"],
    [{ tasks: [pending] }, "PENDING_REWORK"],
    [{ tasks: [{ ...pending, awaitingRedispatch: false, returnedBy: null, claimScopes: ["src"] }] }, "ACTIVE_CLAIM_SCOPES"],
    [{ tasks: [{ ...pending, awaitingRedispatch: false, status: "failed", ownerAgentId: null, dropped: true }] },
      "UNOWNED_DROPPED_TASK"],
    [{ returnedWorktrees: [{ taskId: "t", workspaceId: "work" }] }, "UNRESOLVED_WORKTREES"],
  ] as const) {
    assert.deepEqual(downgradeSwarmRootV018ToV017({ ...old, board: { ...old.board, ...patch } }),
      { ok: false, issues: [reason] });
  }
});

test("strict old schema rejects unknown fields, mismatched generation and duplicate tickets", () => {
  const old = legacy();
  for (const patch of [
    { unknown: 1 }, { version: 2 }, { runGeneration: 2 }, { serverId: "another" },
    { reservations: [...old.reservations, ...old.reservations] }, { board: { ...old.board, unknown: true } },
    { board: { ...old.board, tasks: [{ ...old.board.tasks[0], unexpected: true }] } },
    { board: { ...old.board, operationReceipts: [{ ...old.board.operationReceipts[0], unknown: "x" }] } },
    { board: { ...old.board, fileClaims: {} } },
  ]) {
    assert.equal(downgradeSwarmRootV018ToV017({ ...old, ...patch }).ok, false);
  }
  assert.equal(downgradeSwarmRootV018ToV017(null).ok, false);
});
