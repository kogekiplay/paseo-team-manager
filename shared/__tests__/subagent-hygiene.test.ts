import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLOSED_ARCHIVE_GRACE_MS, DEFAULT_WARM_IDLE_PER_ROLE, selectSubagentsToArchive, type SubagentHygieneCandidate,
} from "../subagent-hygiene.ts";

const nowMs = Date.parse("2026-12-18T00:00:00Z");
const ago = (ms: number) => new Date(nowMs - ms).toISOString();
const idle = (agentId: string, fields: Partial<SubagentHygieneCandidate> = {}): SubagentHygieneCandidate =>
  ({ agentId, status: "idle", roleId: "backend", workspaceId: "main", ...fields });
const closed = (agentId: string, updatedAt?: string) => idle(agentId, { roleId: null, status: "closed", updatedAt });

test("closed helpers get exactly five minutes in auto, no grace in manual, with invalid timestamps treated as old", () => {
  assert.equal(CLOSED_ARCHIVE_GRACE_MS, 300_000);
  const agents = [
    closed("process", ago(299_999)), closed("panel", ago(300_000)), closed("review", ago(300_001)),
    closed("missing"), closed("invalid", "not a date"), closed("future", ago(-1)),
    { ...closed("worktree"), workspaceId: "other" },
  ];
  const select = (mode: "auto" | "manual", closedGraceMs?: number) =>
    selectSubagentsToArchive({ agents, mode, commanderWorkspaceId: "main", nowMs, closedGraceMs }).archiveCandidates;
  const expected = (ids: string[]) => ids.map((agentId) => ({ agentId, reason: "closed" }));
  assert.deepEqual(select("auto"), expected(["panel", "review", "missing", "invalid", "worktree"]));
  assert.deepEqual(select("manual"), expected(agents.map(({ agentId }) => agentId)));
  assert.deepEqual(select("manual", 300_000), select("auto"));
  assert.deepEqual(select("auto", 0), select("manual"));
});

test("each normalized role keeps the freshest healthy idle, including parallel copies, with a deterministic ID tie break", () => {
  assert.equal(DEFAULT_WARM_IDLE_PER_ROLE, 1);
  const agents = [
    idle("#2", { roleId: " Backend ", updatedAt: ago(10), syncStatus: "in-sync" }),
    idle("#3", { updatedAt: ago(0), syncStatus: "update-in-place" }),
    idle("#1", { updatedAt: ago(40), syncStatus: null }),
    idle("qa-b", { roleId: "qa", updatedAt: "bad" }), idle("qa-a", { roleId: "QA" }),
  ];
  const before = structuredClone(agents);
  const input = { agents, mode: "manual" as const, nowMs };
  const result = selectSubagentsToArchive(input);
  assert.deepEqual(result.keptWarmIds, ["#2", "qa-a"]);
  assert.deepEqual(result.archiveCandidates, ["#1", "#3", "qa-b"].map((agentId) => ({ agentId, reason: "surplus-idle" })));
  assert.deepEqual(selectSubagentsToArchive({ ...input, keepWarmPerRole: 2 }).keptWarmIds, ["#2", "#1", "qa-a", "qa-b"]);
  assert.deepEqual(agents, before);
});

test("the last provider session is kept until a higher-ranked idle takes over", () => {
  const previous = idle("old", { syncStatus: "replace-provider", updatedAt: ago(0) });
  const input = { mode: "auto" as const, nowMs };
  const waiting = selectSubagentsToArchive({ ...input, agents: [previous, idle("new", { status: "running" })] });
  assert.deepEqual(waiting.keptWarmIds, ["old"]);
  assert.deepEqual(waiting.archiveCandidates, []);
  for (const syncStatus of ["in-sync", "update-in-place", null, undefined]) {
    const agents = [previous, idle("new", { syncStatus, updatedAt: ago(100) }), idle("unknown", { syncStatus: "unresolved" })];
    const result = selectSubagentsToArchive({ ...input, agents });
    assert.deepEqual(result.keptWarmIds, ["new"]);
    assert.deepEqual(result.archiveCandidates, [
      { agentId: "old", reason: "superseded-provider" }, { agentId: "unknown", reason: "surplus-idle" },
    ]);
  }
  const tie = selectSubagentsToArchive({ ...input, agents: [previous, idle("older", { syncStatus: "replace-provider" })] });
  assert.deepEqual(tie.archiveCandidates, [{ agentId: "older", reason: "surplus-idle" }]);
});

for (const mode of ["manual", "auto"] as const) {
  test(mode + " never archives busy, protected, external idle, error, untagged idle, archived or background agents", () => {
    const agents = [
      idle("busy", { status: "running" }), idle("starting", { status: "initializing" }), idle("broken", { status: "error" }),
      idle("owner"), closed("waiting"), idle("branch", { workspaceId: "other" }), idle("other-tool", { roleId: null }),
      idle("empty", { roleId: "  " }), { ...closed("archived"), archivedAt: ago(0) }, { ...closed("background"), background: true },
      idle("bg-busy", { background: true, status: "running" }), idle("local"),
    ];
    assert.deepEqual(selectSubagentsToArchive({
      agents, mode, nowMs, commanderWorkspaceId: "main", keepWarmPerRole: 0, protectedAgentIds: new Set(["owner", "waiting"]),
    }), {
      archiveCandidates: [{ agentId: "local", reason: "surplus-idle" }], keptWarmIds: [],
      skippedBusyIds: ["busy", "starting"], skippedProtectedIds: ["owner", "waiting"],
      skippedWorktreeIds: ["branch"], skippedErrorIds: ["broken"],
    });
  });
}

test("protected identities never enter closed or idle selection, even with zero warm slots", () => {
  const agents = [closed("nested"), idle("conflict")].map(agent => ({ ...agent, protectedFromParentArchive: true }));
  for (const mode of ["manual", "auto"] as const) {
    const plan = selectSubagentsToArchive({ agents, mode, nowMs, keepWarmPerRole: 0 });
    assert.deepEqual(plan.archiveCandidates, []);
    assert.deepEqual(plan.skippedProtectedIds, ["nested", "conflict"]);
    assert.deepEqual(plan.keptWarmIds, []);
  }
});

test("parents with live children are protected before closed eligibility and warm-slot ranking", () => {
  const agents = [
    { ...closed("closed-parent"), hasLiveChildren: true },
    idle("idle-parent", { hasLiveChildren: true, updatedAt: ago(0) }),
    idle("leaf", { updatedAt: ago(100) }),
  ];
  for (const mode of ["auto", "manual"] as const) {
    const plan = selectSubagentsToArchive({ mode, agents, nowMs });
    assert.deepEqual(plan.skippedProtectedIds, ["closed-parent", "idle-parent"]);
    assert.deepEqual(plan.keptWarmIds, ["leaf"]);
    assert.deepEqual(plan.archiveCandidates, []);
  }
});
