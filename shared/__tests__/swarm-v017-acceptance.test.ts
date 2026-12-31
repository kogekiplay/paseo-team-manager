import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { resolveTeamMember } from "../catalog-defaults.ts";
import {
  swarmUpdatesEventSchema, WorkspaceSwarmBoardSummarySchema, workspaceTeamStateOutputSchema,
} from "../contracts.ts";
import { buildCommanderPrompt, buildSubagentRolePrompt } from "../prompt-builder.ts";
import { extractEmbeddedRosterOutput, ROSTER_TIMELINE_VERSION, RosterSnapshotSchema } from "../roster-timeline.ts";
import {
  computeMemberConfigFingerprint, computeTeamSyncFingerprint, downgradeTeamSettingsV017ToV016,
  LABEL_KEYS, parseTeamSettings, SETTINGS_VERSION,
} from "../settings.ts";
import { selectSubagentsToArchive, selectSwarmManagedArchivePlan } from "../subagent-hygiene.ts";
import {
  claimSwarmTask, createSwarmBoard, parseSwarmBoardSnapshot, postSwarmMessage, readSwarmBoardView,
  registerSwarmTasks, sanitizeSwarmText, serializeSwarmBoardSnapshot, updateSwarmTask, type SwarmBoardResult,
} from "../swarm-board.ts";
import {
  bindSwarmReservation, computeSwarmAuthoritativeCapacity, computeSwarmProtectedAgentIds,
  reconcileSwarmReservations, reserveSwarmSlots, type SwarmReservationRequest,
} from "../swarm-capacity.ts";
import {
  applySwarmModePatch, buildSwarmModeTogglePatch, resolveEffectiveMemberConcurrency,
  resolveSwarmManagedTotalCap, resolveSwarmModeState,
} from "../swarm-mode.ts";
import {
  analyzeSwarmBatchConflicts, buildSwarmContextHandoff, buildSwarmNativeDispatchSpec,
  expandSwarmPlanInput, validateSwarmTaskDag, type ExpandedSwarmTask,
} from "../swarm-plan.ts";
import {
  buildSwarmRootTree, isWithinSwarmSubtree, parseSwarmAgentMarkers, resolveSwarmCapabilities,
  resolveSwarmMemberRoot, type SwarmScopeAgentRecord,
} from "../swarm-scope.ts";
import {
  evaluateSwarmWatchdog, SwarmWatchdogSummarySchema, type SwarmWatchdogInput,
} from "../swarm-watchdog.ts";

const nowMs = 1_800_000_000_000;
const [preset] = parseTeamSettings({}).presets;
const backend = preset.members.find(member => member.roleId === "backend")!;
const opened = buildSwarmModeTogglePatch(undefined, true, {
  nowMs, durationHours: 2, concurrencyMode: "target", targetConcurrency: 7, maxDepth: 2,
});
const swarm = resolveSwarmModeState(opened, nowMs);
const run = { serverId: "local", rootCommanderId: "root", runId: "run-17", generation: 3 };
const commander = { ...run, agentId: run.rootCommanderId, roleId: "commander", bound: true };
const lead = { ...run, agentId: "lead", roleId: backend.roleId, bound: true };
const root = { id: run.rootCommanderId, status: "idle", workspaceId: "main" };
const scope = {
  localServerId: run.serverId, maxDepth: swarm.maxDepth, authorizedLeadAgentIds: new Set([lead.agentId]),
};
const backendCap = resolveEffectiveMemberConcurrency(backend, swarm);
const pool = {
  rootCommanderId: root.id, localServerId: run.serverId, currentGeneration: run.generation,
  capacityKnown: true, totalCap: resolveSwarmManagedTotalCap(swarm, [backendCap]), roleCaps: { backend: backendCap },
};

function child(id: string, parentAgentId = root.id, status = "running"): SwarmScopeAgentRecord {
  return { id, parentAgentId, status, workspaceId: "main", labels: { [LABEL_KEYS.role]: backend.roleId } };
}

const branch = [child("lead"), child("helper", "lead", "initializing")];
const overflow = [...branch, child("deep", "helper")];

function treeFor(children: SwarmScopeAgentRecord[]) {
  return buildSwarmRootTree({ ...scope, rootCommanderId: root.id, agents: [root, ...children] });
}

function request(taskId: string): SwarmReservationRequest {
  return {
    dispatchId: "dispatch-" + taskId, runId: run.runId, taskId, generation: run.generation,
    rootCommanderId: root.id, parentAgentId: root.id, depth: 1, roleId: backend.roleId,
    targetProvider: "codex", workspaceId: root.workspaceId, isReuse: false,
  };
}

const work = { roleId: backend.roleId, title: "Check API", goal: "Verify response shape" };
const [api, storage, checks] = expandSwarmPlanInput({ tasks: [
  { ...work, taskId: "api", allowLeadSpawn: true },
  { ...work, taskId: "storage", title: "Check storage" },
  { ...work, taskId: "checks", title: "Check fixtures" },
] });

function boardAfter(result: SwarmBoardResult) {
  if (!result.ok) assert.fail(result.code);
  return result.board;
}

function register(tasks: ExpandedSwarmTask[]) {
  const empty = boardAfter(createSwarmBoard({ ...run, nowMs }));
  return registerSwarmTasks(empty, { actor: commander, operationId: "register", tasks, nowMs });
}

function runningBoard(tasks = [api]) {
  const board = boardAfter(register(tasks));
  const claim = { actor: lead, taskId: api.taskId, operationId: "claim", expectedVersion: 1, nowMs };
  const claimed = boardAfter(claimSwarmTask(board, claim));
  return boardAfter(updateSwarmTask(claimed, {
    ...claim, operationId: "start", expectedVersion: 2, status: "in_progress", nowMs: nowMs + 5_000,
  }));
}

test("v0.17 rollback removes only swarmMode.maxDepth and preserves v9 sync and disabled prompt bytes", () => {
  assert.equal(SETTINGS_VERSION, 9);
  const legacyMode = buildSwarmModeTogglePatch(undefined, true, {
    nowMs, providers: ["codex"], providerPolicy: "override", concurrencyMode: "target", targetConcurrency: 128,
  });
  const legacy = { swarmMode: { ...legacyMode, extension: "keep" }, maxDepth: 8 };
  const current = { ...legacy, swarmMode: { ...legacy.swarmMode, maxDepth: 1 } };
  const envelope = { version: 9, values: current, extra: true };
  const original = structuredClone(envelope);
  const downgraded = downgradeTeamSettingsV017ToV016(current);
  assert.deepEqual(downgraded, legacy);
  assert.deepEqual(downgradeTeamSettingsV017ToV016(envelope), { ...envelope, values: legacy });
  assert.deepEqual(downgradeTeamSettingsV017ToV016(downgraded), legacy);
  assert.deepEqual(envelope, original);

  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  for (const raw of [current, downgraded]) {
    const settings = parseTeamSettings(raw);
    const [preset] = settings.presets;
    assert.equal(sha256(computeTeamSyncFingerprint(settings)),
      "bc4cb5cfc5f5f87872e884115d3b82d65d3cfc549a79ea6b7aa442ca735f9391");
    assert.equal(sha256(computeMemberConfigFingerprint(preset.members[0])),
      "4cd4b66b2a112c85b65c18c58a0f34680d79c391289c8d08904991ee39c92202");
    const swarmMode = resolveSwarmModeState(buildSwarmModeTogglePatch(settings.swarmMode, false), nowMs);
    const prompt = buildCommanderPrompt({ preset, hostPlatform: "darwin", swarmMode });
    assert.equal(prompt.length, 1839);
    assert.equal(sha256(prompt), "0b9fd6354278a11ae0f5bc33b29d76ec9e26ab40bfb91adcba719357714f9820");
  }
});

test("depth three freezes only its Lead and still occupies the outer Root pool across Commander boundaries", () => {
  const nested = { ...child("nested"), labels: { [LABEL_KEYS.kind]: "commander" } };
  const children = [...overflow, child("worker"), nested, child("inner", nested.id)];
  const tree = treeFor(children);
  for (const [agentId, roleKind, depth] of [
    ["root", "commander", 0], ["lead", "lead", 1], ["helper", "helper", 2], ["worker", "worker", 1],
  ] as const) {
    assert.partialDeepStrictEqual(tree.nodesById.get(agentId), { roleKind, depth, rootCommanderId: root.id });
  }
  assert.ok(isWithinSwarmSubtree(tree, "lead", "helper"));
  assert.equal(isWithinSwarmSubtree(tree, "lead", "worker"), false);
  assert.deepEqual(tree.depthOverflowAgentIds, ["deep"]);
  assert.deepEqual(tree.frozenBranchAgentIds, new Set(["lead"]));
  assert.equal(tree.nodesById.has("deep"), false);
  const agents = [root, ...children];
  const agentsById = new Map(agents.map(agent => [agent.id, agent]));
  assert.equal(resolveSwarmMemberRoot({ ...scope, agentsById, agentId: "deep" }).reason, "depth-overflow");
  for (const id of ["nested", "inner"]) assert.equal(isWithinSwarmSubtree(tree, root.id, id), false);
  const inner = buildSwarmRootTree({ ...scope, agents, rootCommanderId: nested.id });
  assert.equal(inner.nodesById.get(nested.id)?.sessionKind, "nested-commander");
  assert.deepEqual(inner.poolAgents.map(agent => agent.agentId), ["inner"]);
  assert.deepEqual(new Set(tree.poolAgents.map(agent => agent.agentId)), new Set(["lead", "helper", "worker", "deep"]));
  const input = { ...pool, agents: [...tree.poolAgents, ...inner.poolAgents] };
  const capacity = computeSwarmAuthoritativeCapacity({ ...input, nowMs });
  assert.partialDeepStrictEqual(capacity, { totalRunning: 4, totalAvailableSlots: 3 });
  const tooDeep = { ...request("overflow"), parentAgentId: "helper", depth: 3 };
  const rejected = reserveSwarmSlots([], [tooDeep], input, nowMs);
  assert.deepEqual(rejected.rejected, [{ request: tooDeep, reason: "depth-exceeded" }]);
  assert.deepEqual(rejected.ledger, []);
});

function assertNoNulls(value: unknown) {
  assert.notEqual(value, null);
  assert.notEqual(value, undefined);
  if (value && typeof value === "object") Object.values(value).forEach(assertNoNulls);
}

test("12-task plans and fanout enforce DAG admission and isolate conflicting writes before native dispatch", () => {
  const slices = Array.from({ length: 13 }, (_, i) => ({ id: "part-" + i, label: "Part " + i, scope: "module-" + i }));
  const tasks = slices.map(slice => ({ ...work, taskId: slice.id, title: slice.label, goal: slice.scope }));
  const fanout = { roleId: work.roleId, titlePrefix: "Verify", goalTemplate: "{scope}", count: 12, slices: slices.slice(0, 12) };
  const batch = expandSwarmPlanInput({ fanout });
  const explicit = expandSwarmPlanInput({ tasks: tasks.slice(0, 12) });
  assert.equal(batch.length, 12);
  assert.deepEqual(batch.map(item => [item.taskId, item.goal]), explicit.map(item => [item.taskId, item.goal]));
  assert.equal(expandSwarmPlanInput({ tasks }).length, 13);
  assert.equal(expandSwarmPlanInput({ fanout: { ...fanout, count: 13, slices } }).length, 13);
  assert.deepEqual(validateSwarmTaskDag(new Set(), new Map(), batch), { ok: true });
  assert.equal(boardAfter(register(batch)).tasks.length, 12);
  const [first, second] = batch;
  const cycle = [{ ...first, dependsOn: [second.taskId] }, { ...second, dependsOn: [first.taskId] }];
  assert.partialDeepStrictEqual(validateSwarmTaskDag(new Set(), new Map(), cycle), { ok: false, reason: "cycle" });
  assert.deepEqual(register(cycle), { ok: false, code: "UNMET_DEPENDENCY" });

  const writer = { ...first, writePaths: ["src/api.ts"] };
  const competitor = { ...second, writePaths: ["./src/api.ts"], goal: "核对".repeat(1_000), acceptance: ["通过测试"] };
  const { conflicts } = analyzeSwarmBatchConflicts([writer], [competitor]);
  assert.equal(conflicts.length, 1);
  const [conflict] = conflicts;
  assert.ok(conflict.kind === "write-path" && conflict.resolution === "worktree");
  const task = { ...competitor, isolation: conflict.resolution, baseRef: "main", branchName: "swarm/api" };
  assert.deepEqual(analyzeSwarmBatchConflicts([writer], [task]).conflicts, []);
  for (const candidate of [competitor, task]) {
    const board = boardAfter(register([writer, candidate]));
    const claimed = boardAfter(claimSwarmTask(board, {
      actor: lead, operationId: "write", taskId: writer.taskId, expectedVersion: 1, nowMs,
    }));
    const view = readSwarmBoardView(claimed, { actor: commander });
    assert.ok(view.ok);
    assert.deepEqual(view.readyTaskIds, candidate.isolation === "worktree" ? [candidate.taskId] : []);
  }

  const input = {
    task, resolvedMember: resolveTeamMember({
      ...backend, provider: "codex", model: "model", features: { fast_mode: false },
    }, []),
    presetId: preset.id, runId: run.runId, dispatchId: request(task.taskId).dispatchId, depth: 1 as const,
  };
  const pending = buildSwarmNativeDispatchSpec(input);
  assert.ok(pending.ok && pending.kind === "worktree");
  assert.deepEqual(pending.createWorkspaceParams, {
    isolation: "worktree", branchName: "swarm/api", baseBranch: "refs/heads/main", title: pending.createAgentParams.title,
  });
  assert.equal(Object.hasOwn(pending.createWorkspaceParams, "branch"), false);
  const created = buildSwarmNativeDispatchSpec({ ...input, workspaceId: "isolated" });
  assert.ok(created.ok && created.kind === "create");
  const params = created.createAgentParams;
  assertNoNulls(params);
  assert.equal(params.settings?.features?.fast_mode, false);
  assert.equal(params.workspaceId, "isolated");
  assert.equal(params.initialPrompt, buildSwarmContextHandoff(task));
  assert.ok(params.initialPrompt.length <= 1500);
  assert.match(params.initialPrompt, /src\/api\.ts[\s\S]*通过测试[\s\S]*截断/);
  assert.deepEqual(parseSwarmAgentMarkers(params.labels), {
    taskId: task.taskId, dispatchId: input.dispatchId, runId: run.runId, createNonce: null, declaredDepth: 1, leadFlag: false,
  });
});

test("Root reserves R + P + W exactly once across binding, expiry and dynamic archive protection", () => {
  const children = [
    ...overflow, { id: "external", parentAgentId: root.id, status: "running" },
    ...["wake", "reuse", "locked", "free"].map(id => child(id, root.id, "idle")),
  ];
  const tree = treeFor(children);
  assert.equal(tree.poolAgents.find(row => row.agentId === "external")?.sessionKind, "unmanaged-child");
  const input = { ...pool, agents: tree.poolAgents, pendingWakeupAgentIds: ["wake", "lead", "wake"] };
  const create = request(api.taskId);
  const reuse = { ...request(storage.taskId), isReuse: true, reuseAgentId: "reuse" };
  const excess = request(checks.taskId);
  const batch = reserveSwarmSlots([], [create, reuse, excess], input, nowMs);
  assert.deepEqual(batch.granted.map(ticket => ticket.taskId), [api.taskId, storage.taskId]);
  assert.deepEqual(batch.rejected, [{ request: excess, reason: "total-cap-exhausted" }]);
  const retry = reserveSwarmSlots(batch.ledger, [create, excess], input, nowMs + 1);
  assert.deepEqual(retry.granted, []);
  assert.deepEqual(retry.existing, [batch.granted[0]]);
  assert.deepEqual(retry.rejected, batch.rejected);
  const reserved = { ...input, reservations: retry.ledger, nowMs };
  const capacity = computeSwarmAuthoritativeCapacity(reserved);
  assert.partialDeepStrictEqual(capacity, {
    totalCap: 7, totalRunning: 4, totalReserved: 2, totalPendingWakeup: 1, totalStandby: 2, totalAvailableSlots: 0,
  });
  assert.partialDeepStrictEqual(capacity.byRole.backend, { running: 3, reserved: 3, available: 0 });
  const protectedIds = computeSwarmProtectedAgentIds(reserved);
  assert.deepEqual(protectedIds, new Set(["root", "lead", "helper", "reuse", "wake"]));
  const cleanup = selectSubagentsToArchive({
    agents: tree.poolAgents, protectedAgentIds: new Set(["locked", ...protectedIds]),
    nowMs, mode: "manual", keepWarmPerRole: 0,
  });
  assert.deepEqual(cleanup.archiveCandidates, [{ agentId: "free", reason: "surplus-idle" }]);

  const binding = { ...create, agentId: "new", nowMs: nowMs + 2 };
  const bound = bindSwarmReservation(batch.ledger, binding);
  assert.ok(bound.ok);
  assert.equal(bound.reservation.status, "bound");
  assert.deepEqual(bindSwarmReservation(bound.ledger, { ...binding, agentId: "other" }),
    { ok: false, reason: "already-bound", ledger: bound.ledger });
  const gap = { ...reserved, reservations: bound.ledger, nowMs: binding.nowMs };
  assert.deepEqual(computeSwarmAuthoritativeCapacity(gap), capacity);
  assert.ok(computeSwarmProtectedAgentIds(gap).has("new"));
  const agents = treeFor([...children, child("new", root.id, "initializing")]).poolAgents;
  const expiresAt = nowMs + 90_000;
  assert.partialDeepStrictEqual(computeSwarmAuthoritativeCapacity({ ...gap, agents, nowMs: expiresAt - 1 }), {
    totalRunning: 5, totalReserved: 1, totalPendingWakeup: 1, totalAvailableSlots: 0,
  });
  const ledger = reconcileSwarmReservations(bound.ledger, {
    liveAgentsById: new Map(agents.map(agent => [agent.agentId, agent])),
    currentGeneration: run.generation, nowMs: expiresAt,
  });
  assert.deepEqual(ledger.map(ticket => ticket.status), ["bound", "expired"]);
  const reclaimed = { ...input, agents, reservations: ledger, nowMs: expiresAt };
  assert.equal(computeSwarmProtectedAgentIds(reclaimed).has("reuse"), false);
  assert.equal(computeSwarmAuthoritativeCapacity(reclaimed).totalAvailableSlots, 1);
  const refill = reserveSwarmSlots(ledger, [excess, request("extra")], { ...input, agents }, expiresAt);
  assert.deepEqual(refill.granted.map(ticket => ticket.taskId), [checks.taskId]);
  assert.equal(refill.rejected[0].reason, "total-cap-exhausted");
  assert.equal(computeSwarmAuthoritativeCapacity({ ...reclaimed, reservations: refill.ledger }).totalAvailableSlots, 0);
});

const sensitive = ["sk-example", "ghp_example", "Bearer example", "password=example"];

test("board CAS, durable operation replay and a 256-message cursor reject conflicts and sensitive writes", () => {
  const board = boardAfter(register([api]));
  const claim = { actor: lead, taskId: api.taskId, expectedVersion: board.tasks[0].version, operationId: "take", nowMs };
  const won = claimSwarmTask(board, claim);
  assert.ok(won.ok && !won.replayed);
  const rival = { ...lead, agentId: "worker" };
  const lost = claimSwarmTask(won.board, { ...claim, actor: rival, operationId: "rival" });
  assert.partialDeepStrictEqual(lost, {
    ok: false, code: "VERSION_CONFLICT", latestTask: { version: 2, ownerAgentId: lead.agentId, status: "claimed" },
  });
  const message = { actor: lead, taskId: api.taskId, kind: "finding" as const, summary: "Progress", nowMs };
  for (const body of sensitive) {
    assert.partialDeepStrictEqual(postSwarmMessage(won.board, { ...message, operationId: "private", body }),
      { ok: false, code: "SENSITIVE_CONTENT_REJECTED", issues: [{ field: "body" }] });
    assert.equal(sanitizeSwarmText(body, 300), "[REDACTED]");
  }
  let latest = won.board;
  for (let i = 0; i < 257; i++) {
    latest = boardAfter(postSwarmMessage(latest, { ...message, operationId: "post-" + i, body: "row " + i }));
  }
  const saved = serializeSwarmBoardSnapshot(latest);
  assert.ok(saved.ok);
  const restored = boardAfter(parseSwarmBoardSnapshot(saved.json));
  const replay = claimSwarmTask(restored, { ...claim, nowMs: nowMs + 1 });
  assert.ok(replay.ok && replay.replayed);
  assert.deepEqual(replay.receipt, won.receipt);
  assert.equal(replay.board, restored);
  assert.deepEqual(claimSwarmTask(restored, { ...claim, expectedVersion: 2 }),
    { ok: false, code: "OPERATION_ID_CONFLICT" });
  assert.equal(restored.oldestAvailableRevision, won.board.revision + 1);
  const stale = readSwarmBoardView(restored, { actor: commander, sinceRevision: won.board.revision });
  assert.ok(stale.ok && stale.needsResync);
  const page = readSwarmBoardView(restored, {
    actor: commander, sinceRevision: restored.oldestAvailableRevision, limit: 256,
  });
  assert.ok(page.ok && !page.needsResync);
  assert.equal(page.messages.length, 256);
  assert.equal(page.messages[0].body, "row 1");
  assert.equal(page.messages.at(-1)?.body, "row 256");
  assert.equal(page.nextRevision, restored.revision);
});

test("Watchdog attributes all 11 warnings and 9 bottlenecks from board, ticket, tree and capacity state", () => {
  const tree = treeFor(branch);
  const input = { ...pool, agents: tree.poolAgents, totalCap: 3 };
  const capacity = computeSwarmAuthoritativeCapacity({ ...input, nowMs });
  const pending = boardAfter(register([api]));
  const base = { nowMs, tasks: pending.tasks, reservations: [], agents: [], capacity };
  function evaluate(changes: Partial<SwarmWatchdogInput> = {}) {
    const result = evaluateSwarmWatchdog({ ...base, ...changes });
    return SwarmWatchdogSummarySchema.parse(result);
  }
  assert.partialDeepStrictEqual(evaluate(), { bottleneckReason: "none", recommendedAction: "dispatch_ready" });
  assert.equal(evaluate({ tasks: [] }).bottleneckReason, "insufficient_tasks");
  assert.equal(evaluate({ providerScopeLimited: true }).bottleneckReason, "provider_scope");
  assert.partialDeepStrictEqual(evaluate({ draining: true }), { bottleneckReason: "draining", recommendedAction: "none" });

  const running = runningBoard([api, storage, checks]);
  const claimed = boardAfter(claimSwarmTask(running, {
    actor: { ...lead, agentId: "helper" }, operationId: "claim-storage", taskId: storage.taskId,
    expectedVersion: 1, nowMs: nowMs + 8_000,
  }));
  const { ledger } = reserveSwarmSlots([], [request(checks.taskId)], input, nowMs + 13_000);
  // The unbound ticket, claim and progress clocks start at different times.
  const agents = tree.poolAgents.map(agent => ({ ...agent, updatedAtMs: nowMs }));
  for (const [elapsed, next, kinds] of [
    [102_999, 103_000, []],
    [103_000, 188_000, ["reservation_timeout"]],
    [188_000, 485_000, ["reservation_timeout", "claimed_not_started"]],
    [485_000, 1_205_000, ["reservation_timeout", "progress_stale", "claimed_not_started"]],
    [1_205_000, null, ["reservation_timeout", "suspected_stall", "claimed_not_started"]],
  ] as const) {
    const at = nowMs + elapsed;
    const capacity = computeSwarmAuthoritativeCapacity({ ...input, reservations: ledger, nowMs: at });
    const summary = evaluate({ nowMs: at, tasks: claimed.tasks, agents, reservations: ledger, capacity });
    assert.equal(summary.nextDeadlineMs, next === null ? null : nowMs + next);
    assert.deepEqual(summary.warnings.map(item => item.kind), kinds);
  }

  const [task] = running.tasks;
  const idle = { agentId: lead.agentId, status: "idle", updatedAtMs: task.updatedAtMs };
  const overdue = { nowMs: nowMs + 2_000_000, tasks: [task], agents: [idle] };
  assert.deepEqual(evaluate(overdue).warnings.map(item => item.kind), ["suspected_stall"]);
  const exited = evaluate({ ...overdue, agents: [{ ...idle, status: "closed" }] });
  assert.deepEqual(exited.warnings.map(item => item.kind), ["agent_exited_unsubmitted"]);
  for (const [wait, kind, reason] of [
    [{ tasks: [{ ...task, waitingOn: ["helper"] }] }, "awaiting_dependency", "dependency_wait"],
    [{ agents: [{ ...idle, waitingOn: true }] }, "awaiting_dependency", "dependency_wait"],
    [{ agents: [{ ...idle, pendingPermissionsCount: 1 }] }, "awaiting_permission", "permission_wait"],
    [{ desktopLockAgentIds: [idle.agentId] }, "awaiting_desktop_lock", "desktop_lock"],
  ] as const) {
    const summary = evaluate({ ...overdue, ...wait });
    assert.deepEqual(summary.warnings.map(item => [item.kind, item.severity]), [[kind, "info"]]);
    assert.partialDeepStrictEqual(summary, { bottleneckReason: reason, warningCount: 0, errorCount: 0, nextDeadlineMs: null });
  }

  const deep = treeFor(overflow);
  const full = computeSwarmAuthoritativeCapacity({ ...input, agents: deep.poolAgents, totalCap: 2, nowMs });
  const blocked = evaluate({ capacity: full, depthOverflowAgentIds: deep.depthOverflowAgentIds });
  assert.equal(blocked.bottleneckReason, "capacity_limit");
  assert.deepEqual(blocked.warnings.map(item => [item.kind, item.severity]), [
    ["capacity_oversubscribed", "warn"], ["depth_overflow", "error"],
  ]);
  const corrupt = parseSwarmBoardSnapshot(JSON.stringify({ ...pending, revision: -1 }));
  assert.deepEqual(corrupt, { ok: false, code: "INVALID_SNAPSHOT" });
  // Even with dispatchable work, a failed restore must take priority over dispatch.
  const frozen = evaluate({ snapshotCorrupt: !corrupt.ok });
  assert.partialDeepStrictEqual(frozen, {
    bottleneckReason: "snapshot_corrupt", recommendedAction: "recover_snapshot", nextDeadlineMs: null, errorCount: 1,
  });
  assert.deepEqual(frozen.warnings.map(item => item.kind), ["snapshot_corrupt"]);
  const unavailable = { ...input, capacityKnown: corrupt.ok };
  assert.equal(computeSwarmAuthoritativeCapacity({ ...unavailable, nowMs }).totalAvailableSlots, 0);
  const attempt = reserveSwarmSlots([], [request(api.taskId)], unavailable, nowMs);
  assert.deepEqual(attempt.rejected, [{ request: request(api.taskId), reason: "capacity-unknown" }]);
  assert.deepEqual(attempt.ledger, []);
  assert.equal(evaluate().recommendedAction, "dispatch_ready");
});

test("archive plans release the Lead only after a fresh scan confirms Helper removal and protect unmerged worktrees", () => {
  const helper = child("helper", lead.agentId, "idle");
  const direct = [child(lead.agentId, root.id, "idle"), child("unmerged", root.id, "idle")];
  for (const mode of ["auto", "manual"] as const) {
    function scan(row: SwarmScopeAgentRecord, helperUnmerged = false) {
      const tree = treeFor([...direct, row]);
      const members = Array.from(tree.nodesById.values(), node => ({
        ...node, swarmDepth: node.depth, swarmRoleKind: node.roleKind,
        hasUnmergedWorktree: node.agentId === "unmerged" || (node.agentId === helper.id && helperUnmerged),
      }));
      return selectSwarmManagedArchivePlan({
        mode, nowMs, keepWarmPerRole: 0, helpers: members.filter(node => node.depth === 2),
        directChildren: members.filter(node => node.depth === 1),
      });
    }
    const blocked = scan(helper, true);
    assert.deepEqual(blocked.helperLeafCandidates, []);
    assert.deepEqual(blocked.directChildCandidates, []);
    assert.deepEqual(blocked.skippedProtectedIds, [lead.agentId]);
    assert.deepEqual(new Set(blocked.skippedWorktreeIds), new Set([helper.id, "unmerged"]));
    const first = scan(helper);
    assert.deepEqual(first.helperLeafCandidates, [{ agentId: helper.id, reason: "surplus-idle" }]);
    assert.deepEqual(first.directChildCandidates, []);
    assert.deepEqual(first.skippedProtectedIds, [lead.agentId]);
    assert.equal(first.needsFollowupPass, true);
    assert.deepEqual(scan(helper), first);
    const second = scan({ ...helper, archivedAt: new Date(nowMs).toISOString() });
    assert.deepEqual(second.helperLeafCandidates, []);
    assert.deepEqual(second.directChildCandidates, [{ agentId: lead.agentId, reason: "surplus-idle" }]);
    assert.equal(second.needsFollowupPass, false);
    for (const plan of [first, second]) assert.deepEqual(plan.skippedWorktreeIds, ["unmerged"]);
  }
});

test("board, invalidation event and v1 roster carry the same public progress and reject private payloads", () => {
  const board = boardAfter(postSwarmMessage(runningBoard(), {
    actor: lead, operationId: "report", kind: "finding", summary: "API", body: "Schema checked",
    taskId: api.taskId, nowMs: nowMs + 6_000,
  }));
  const view = readSwarmBoardView(board, { actor: commander });
  assert.ok(view.ok);
  assert.equal(board.messages[0].operationId, "report");
  assert.equal(Object.hasOwn(view.messages[0], "operationId"), false);
  const { runId, generation, revision, status, updatedAtMs, rootCommanderId } = board;
  const tree = treeFor(branch);
  const capacity = computeSwarmAuthoritativeCapacity({ ...pool, agents: tree.poolAgents, nowMs: updatedAtMs });
  const watchdog = evaluateSwarmWatchdog({
    nowMs: updatedAtMs, tasks: view.tasks, agents: [], reservations: [], capacity,
    depthOverflowAgentIds: tree.depthOverflowAgentIds,
  });
  const { warningCount, errorCount, bottleneckReason } = watchdog;
  const { totalAvailableSlots, totalReserved } = capacity;
  const { in_progress, ...counts } = view.counts;
  const summary = {
    runId, generation, revision, status, maxDepth: swarm.maxDepth, authoritativeCapacity: capacity, watchdog,
    counts: { ...counts, inProgress: in_progress, cancelled: 0 },
    tasks: view.tasks.map(task => ({
      taskId: task.taskId, parentTaskId: task.parentTaskId, roleId: task.roleId, title: task.title, status: task.status,
      ownerAgentId: task.ownerAgentId, ownerRoleId: tree.nodesById.get(task.ownerAgentId!)?.roleId ?? null,
      dependsOn: task.dependsOn, isolation: task.isolation, workspaceId: task.workspaceId, branchName: task.branchName ?? null,
      allowLeadSpawn: task.allowLeadSpawn, waitingOn: null, integrationStatus: task.integrationStatus,
      updatedAtMs: task.updatedAtMs, version: task.version,
    })),
    recentMessages: view.messages.map(message => ({
      messageId: message.messageId, kind: message.kind, fromAgentId: message.authorAgentId,
      fromRoleId: message.authorRoleId, toAgentId: null, toRoleId: null, taskId: message.taskId ?? null,
      body: sanitizeSwarmText(message.body, 300), createdAtMs: message.createdAtMs,
    })),
  };
  assert.deepEqual(WorkspaceSwarmBoardSummarySchema.parse(summary), summary);
  const internalMessage = { ...summary.recentMessages[0], operationId: board.messages[0].operationId };
  assert.equal(WorkspaceSwarmBoardSummarySchema.safeParse({ ...summary, recentMessages: [internalMessage] }).success, false);
  const workspace = {
    workspaceId: root.workspaceId, cwd: null, homeDir: "/home", effectiveEnabled: true, decisionSource: "global-default",
    excludedByDirectory: null, activePresetId: preset.id, activePreset: preset, resolvedMembers: [], agents: [],
  };
  assert.equal(Object.hasOwn(workspaceTeamStateOutputSchema.parse(workspace), "swarmBoard"), false);
  assert.deepEqual(workspaceTeamStateOutputSchema.parse({ ...workspace, swarmBoard: summary }).swarmBoard, summary);
  const event = {
    rootCommanderId, runId, generation, revision, status, reason: "board", warningCount, errorCount,
    totalAvailableSlots, totalReserved, updatedAtMs,
  };
  assert.deepEqual(swarmUpdatesEventSchema.parse(event), event);
  const reset = { ...event, runId: null, status: null, reason: "reset" };
  assert.deepEqual(swarmUpdatesEventSchema.parse(reset), reset);
  assert.equal(swarmUpdatesEventSchema.safeParse({ ...event, board }).success, false);
  assert.equal(swarmUpdatesEventSchema.safeParse({ ...event, prompt: "private" }).success, false);

  assert.equal(ROSTER_TIMELINE_VERSION, 1);
  const roster = { enabled: true, presetId: preset.id, presetName: preset.name, members: [], agents: [] };
  assert.equal(Object.hasOwn(RosterSnapshotSchema.parse(roster), "swarmProgress"), false);
  assert.equal(RosterSnapshotSchema.parse({ ...roster, swarmProgress: null }).swarmProgress, null);
  const members = [...tree.nodesById.values()];
  const progress = {
    runId, revision, status, leadCount: members.filter(node => node.roleKind === "lead").length,
    helperCount: members.filter(node => node.roleKind === "helper").length,
    totalTasks: counts.total, pendingTasks: counts.pending, activeTasks: counts.claimed + in_progress,
    blockedTasks: counts.blocked, doneTasks: counts.done, failedTasks: counts.failed, reservedCount: totalReserved,
    warningCount, errorCount, bottleneckReason,
  };
  const snapshot = RosterSnapshotSchema.parse({ ...roster, swarmProgress: progress });
  assert.deepEqual(extractEmbeddedRosterOutput({ structuredContent: snapshot }).snapshot?.swarmProgress, progress);
  assert.partialDeepStrictEqual(snapshot.swarmProgress, { leadCount: 1, helperCount: 1, activeTasks: 1, revision: 4 });
  assert.equal(RosterSnapshotSchema.safeParse({ ...roster, swarmProgress: { ...progress, tasks: view.tasks } }).success, false);
  assert.equal(WorkspaceSwarmBoardSummarySchema.safeParse({ ...summary, tasks: view.tasks }).success, false);
  for (const secret of sensitive) {
    const tasks = [{ ...summary.tasks[0], title: secret }];
    const recentMessages = [{ ...summary.recentMessages[0], body: secret }];
    assert.equal(WorkspaceSwarmBoardSummarySchema.safeParse({ ...summary, tasks }).success, false);
    assert.equal(WorkspaceSwarmBoardSummarySchema.safeParse({ ...summary, recentMessages }).success, false);
    assert.equal(RosterSnapshotSchema.safeParse({ ...roster, swarmProgress: { ...progress, runId: secret } }).success, false);
  }
});

test("depth-only edits preserve active, closed and expired windows while multiplied role caps share a 128 ceiling", () => {
  const deadline = nowMs + 7_200_000;
  const multiplier = buildSwarmModeTogglePatch(undefined, true, { nowMs, durationHours: 2, multiplier: 4, maxDepth: 2 });
  const closed = buildSwarmModeTogglePatch(multiplier, false);
  const base = buildCommanderPrompt({ preset, hostPlatform: "darwin" });
  for (const [settings, at, active, expired, end] of [
    [closed, nowMs, false, false, null],
    [multiplier, deadline - 1, true, false, deadline],
    [multiplier, deadline, false, true, deadline],
    [{ ...multiplier, expiresAt: null }, deadline + 1, false, true, deadline],
  ] as const) {
    const edited = applySwarmModePatch(settings, { maxDepth: 1 }, at);
    assert.deepEqual(edited, { ...settings, maxDepth: 1, expiresAt: end });
    const swarmMode = resolveSwarmModeState(edited, at);
    assert.partialDeepStrictEqual(swarmMode, { active, expired, expiresAt: end, remainingMs: active ? 1 : null });
    const caps = [2, 3, 32].map(maxConcurrency => resolveEffectiveMemberConcurrency({ maxConcurrency }, swarmMode));
    assert.deepEqual(caps, active ? [8, 12, 128] : [2, 3, 32]);
    assert.equal(resolveSwarmManagedTotalCap(swarmMode, caps.slice(0, 2)), active ? 20 : null);
    const totalCap = resolveSwarmManagedTotalCap(swarmMode, caps);
    assert.equal(totalCap, active ? 128 : null);
    const capacity = computeSwarmAuthoritativeCapacity({ ...pool, totalCap, nowMs: at, agents: treeFor(branch).poolAgents });
    assert.equal(capacity.totalAvailableSlots, active ? 126 : 0);
    if (!active) assert.equal(buildCommanderPrompt({ preset, hostPlatform: "darwin", swarmMode }), base);
  }
});

test("Commander and backend collaboration text fits the budgets and matches effective delegation permissions", () => {
  const options = { preset, hostPlatform: "darwin" as const };
  for (const maxDepth of [1, 2] as const) {
    const swarmMode = resolveSwarmModeState({ ...opened, maxDepth }, nowMs);
    const prompt = buildCommanderPrompt({ ...options, swarmMode });
    const section = prompt.slice(prompt.indexOf("### Swarm"));
    const lines = section.split("\n");
    assert.equal(lines.length, 3);
    const [heading, banner, guidance] = lines;
    assert.equal(heading, "### Swarm 并行模式");
    assert.ok((heading + "\n" + banner).length <= 240);
    assert.ok(guidance.length <= 140 && section.length <= 382);
    assert.match(banner, /合计≤7.*共享总池/);
    assert.match(guidance, /team_swarm_plan.*原子预留.*直派后勿重复创建或订阅.*非空dispatches.*team_swarm_board/);
    if (maxDepth === 2) {
      assert.match(guidance, /allowLeadSpawn.*Lead直派≤8个Helper.*两级共享Root总池/);
    } else {
      assert.match(guidance, /仅指挥直属派发.*禁Lead再派发/);
      assert.doesNotMatch(guidance, /allowLeadSpawn|Helper/);
    }
  }

  const role = { ...options, member: backend, cwd: "/tmp/dev/projects/paseo-team-manager" };
  const base = buildSubagentRolePrompt(role);
  for (const [roleKind, maxDepth, allowLeadSpawn, expectedSpawn, budget] of [
    ["lead", 2, true, true, 62],
    ["lead", 2, false, false, 50],
    ["lead", 1, true, false, 50],
    ["worker", 2, true, false, 50],
    ["helper", 2, true, false, 48],
  ] as const) {
    const context = { roleKind, maxDepth, allowLeadSpawn };
    const capabilities = resolveSwarmCapabilities({
      ...context, swarmActive: swarm.active, hasNativeCreate: true, isReadOnlyRole: false,
    });
    assert.equal(capabilities.canSpawnHelpers, expectedSpawn);
    assert.equal(capabilities.canPlanSwarm, expectedSpawn);
    const prompt = buildSubagentRolePrompt({ ...role, swarmContext: { ...context, active: swarm.active } });
    const lines = prompt.split("\n");
    const guidance = lines.at(-1)!;
    assert.equal(lines.length, base.split("\n").length + 1);
    assert.ok(prompt.length <= 590 && guidance.length <= budget, JSON.stringify(context));
    assert.match(guidance, /team_swarm_board/);
    if (capabilities.canSpawnHelpers) {
      assert.match(prompt, /直派≤8个Helper.*先结束本轮.*回调.*收齐.*汇总.*提交父任务.*免回执/);
      assert.match(guidance, /同步任务\/契约.*team_swarm_plan.*直派勿重复创建或订阅/);
    } else {
      assert.doesNotMatch(prompt, /team_swarm_plan|create_agent|直派≤/);
      assert.match(guidance, roleKind === "helper" ? /更新所领任务.*向父 Lead 汇报.*严禁再派发/ : /同步进度、契约和阻塞.*不自行派发/);
    }
  }
});
