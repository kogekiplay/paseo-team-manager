import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileSwarmReservations, type SwarmReservation } from "../swarm-capacity.ts";
import {
  SWARM_WATCHDOG_THRESHOLDS_MS, SwarmBottleneckReasonSchema, SwarmWarningKindSchema,
  SwarmWarningSeveritySchema, SwarmWatchdogSummarySchema, SwarmWatchdogWarningSchema,
  evaluateSwarmWatchdog, nextSwarmWatchdogDeadlineMs, type SwarmWatchdogInput, type SwarmWatchdogTask,
} from "../swarm-watchdog.ts";

const capacity = { totalAvailableSlots: 1, overSubscribedBy: 0 };
const reservation = { dispatchId: "dispatch", taskId: "reserved", createdAtMs: 0 };
const active = { taskId: "active", status: "in_progress", ownerAgentId: "lead", updatedAtMs: 0 } as const;
const claimed = { taskId: "claimed", status: "claimed", updatedAtMs: 0 } as const;
const pending = { taskId: "ready", status: "pending", updatedAtMs: 0 } as const;
const reserved = { ...pending, taskId: reservation.taskId };
const lead = { agentId: "lead", status: "running", updatedAtMs: 1_200_000 };

function evaluate(overrides: Partial<SwarmWatchdogInput> = {}) {
  const input = { nowMs: 1_200_000, tasks: [], agents: [], reservations: [], capacity, ...overrides };
  const before = structuredClone(input);
  const result = evaluateSwarmWatchdog(input);
  assert.equal(nextSwarmWatchdogDeadlineMs(input), result.nextDeadlineMs);
  assert.deepEqual(input, before);
  assert.deepEqual(SwarmWatchdogSummarySchema.parse(result), result);
  return result;
}

test("inclusive thresholds advance the single earliest deadline and replace a warning on escalation", () => {
  assert.deepEqual(SWARM_WATCHDOG_THRESHOLDS_MS, {
    unboundReservationMs: 90_000, claimedNoStartMs: 180_000, staleProgressWarnMs: 480_000, stalledErrorMs: 1_200_000,
  });
  const timeline = (nowMs: number) => evaluate({
    nowMs, agents: [lead], reservations: [reservation],
    tasks: [
      reserved,
      { ...active, updatedAtMs: 30_000, lastProgressAtMs: 0 },
      { ...claimed, updatedAtMs: 60_000, claimedAtMs: 0 },
    ],
  });
  const timeout = "reservation_timeout";
  const noStart = "claimed_not_started";
  const cases: [number, number | null, string[]][] = [
    [89_999, 90_000, []],
    [90_000, 180_000, [timeout]],
    [179_999, 180_000, [timeout]],
    [180_000, 480_000, [timeout, noStart]],
    [479_999, 480_000, [timeout, noStart]],
    [480_000, 1_200_000, [timeout, "progress_stale", noStart]],
    [1_199_999, 1_200_000, [timeout, "progress_stale", noStart]],
    [1_200_000, null, [timeout, "suspected_stall", noStart]],
  ];
  for (const [now, next, expected] of cases) {
    const summary = timeline(now);
    assert.equal(summary.nextDeadlineMs, next);
    assert.deepEqual(summary.warnings.map(item => item.kind), expected);
  }
  const atTimeout = timeline(90_000);
  assert.equal(atTimeout.recommendedAction, "reconcile_reservations");
  assert.partialDeepStrictEqual(atTimeout.warnings[0], {
    severity: "warn", taskId: "reserved", dispatchId: "dispatch", sinceMs: 0, elapsedMs: 90_000,
  });
  const stalled = timeline(1_200_000);
  assert.equal(stalled.warnings[0].id, atTimeout.warnings[0].id);
  assert.partialDeepStrictEqual(stalled, { warningCount: 2, errorCount: 1, recommendedAction: "inspect_stall" });
  assert.partialDeepStrictEqual(stalled.warnings[1], {
    severity: "error", taskId: "active", agentId: "lead", sinceMs: 0, elapsedMs: 1_200_000,
  });
});

test("custom thresholds handle ties, offsets, actual progress and future-only scheduling", () => {
  const run = (nowMs: number) => evaluate({
    nowMs, thresholds: { claimedNoStartMs: 20, staleProgressWarnMs: 10, stalledErrorMs: 40 },
    agents: [lead], tasks: [reserved, { ...claimed, updatedAtMs: 50 }, { ...active, lastProgressAtMs: 60 }],
    reservations: [{ ...reservation, createdAtMs: 10 }],
  });
  assert.equal(run(69).nextDeadlineMs, 70);
  assert.deepEqual(run(70).warnings.map(item => item.kind), ["claimed_not_started", "progress_stale"]);
  assert.equal(run(70).nextDeadlineMs, 100);
  assert.equal(run(100).nextDeadlineMs, 90_010);
  assert.equal(run(90_010).nextDeadlineMs, null);
  assert.equal(evaluate({ tasks: [{ ...claimed, lastProgressAtMs: 1 }] }).warnings.length, 0);
  assert.equal(evaluate({ agents: [lead], tasks: [{ ...active, lastProgressAtMs: 1_199_999 }] }).nextDeadlineMs, 1_679_999);
  assert.throws(() => evaluate({ thresholds: { claimedNoStartMs: -1 } }));
});

test("reservation expiry and watchdog evaluation commute at the actual lease deadline", () => {
  const ticket: SwarmReservation = {
    ...reservation, rootCommanderId: "root", runId: "run", generation: 1, parentAgentId: "root", depth: 1,
    workspaceId: "ws", roleId: "qa", targetProvider: "codex", isReuse: false, taskAttempt: 1,
    status: "reserved", expiresAtMs: 50, updatedAtMs: 0,
  };
  const input = { nowMs: 50, tasks: [reserved], reservations: [ticket] };
  const before = evaluate({ ...input, nowMs: 49 });
  assert.deepEqual(before.warnings, []);
  assert.equal(before.nextDeadlineMs, 50);

  const result = evaluate(input);
  const [expired] = reconcileSwarmReservations([ticket], { nowMs: 50, currentGeneration: 1, liveAgentsById: new Map() });
  assert.equal(expired.releaseReason, "timeout");
  assert.deepEqual(evaluate({ ...input, reservations: [expired] }), result);
  assert.deepEqual(result.warnings.map(warning => warning.kind), ["reservation_timeout"]);
  assert.equal(result.nextDeadlineMs, null);
  assert.equal(result.recommendedAction, "reconcile_reservations");

  const retry = { ...ticket, dispatchId: "retry", createdAtMs: 50, updatedAtMs: 50, expiresAtMs: 100 };
  for (const previous of [ticket, expired]) {
    for (const reservations of [[previous, retry], [retry, previous]]) {
      const live = evaluate({ ...input, reservations });
      assert.deepEqual(live.warnings, []);
      assert.equal(live.nextDeadlineMs, 100);
      assert.deepEqual(evaluate({ ...input, reservations, nowMs: 100 }).warnings.map(w => w.dispatchId), ["retry"]);
    }
    const bound = { ...retry, status: "bound", boundAgentId: "worker" } as const;
    const worker = { ...lead, agentId: "worker", updatedAtMs: 50 };
    assert.deepEqual(evaluate({ ...input, agents: [worker], reservations: [bound, previous] }).warnings, []);
    for (const tasks of [
      [], [{ ...reserved, ownerAgentId: "worker" }], [{ ...reserved, status: "done" as const }],
      [{ ...reserved, attempt: 2 }], [{ ...reserved, status: "claimed" as const }],
    ]) {
      assert.deepEqual(evaluate({ ...input, tasks, reservations: [previous] }).warnings, []);
    }
  }
  for (const releaseReason of ["reassigned", "cancelled", "ended", "manual", null] as const) {
    assert.deepEqual(evaluate({ ...input, reservations: [{ ...expired, releaseReason }] }).warnings, []);
  }
});

test("no timers survive empty runs, terminal tasks or inactive and bound reservations", () => {
  assert.equal(evaluate().nextDeadlineMs, null);
  for (const nowMs of [1, 2_000_000]) {
    const result = evaluate({
      nowMs, agents: [{ ...lead, status: "closed" }],
      tasks: [{ ...active, status: "done" }, { ...claimed, status: "failed" }, pending],
      reservations: [
        { ...reservation, status: "bound", boundAgentId: "lead" },
        { ...reservation, dispatchId: "old", status: "expired" },
        { ...reservation, dispatchId: "released", status: "released" },
      ],
    });
    assert.deepEqual(result.warnings, []);
    assert.equal(result.nextDeadlineMs, null);
  }
});

test("idle Lead waiting for a live Helper gets an explanation and only the Helper sets a deadline", () => {
  const helper = { ...active, taskId: "child", ownerAgentId: "helper", lastProgressAtMs: 1_100_000 };
  const summary = evaluate({
    tasks: [active, helper],
    agents: [{ ...lead, status: "idle", waitingOn: true }, { ...lead, agentId: "helper" }],
  });
  assert.equal(summary.warnings.length, 1);
  assert.partialDeepStrictEqual(summary.warnings[0], {
    kind: "awaiting_dependency", severity: "info", agentId: "lead", detailCode: "waiting_on_agent",
  });
  assert.partialDeepStrictEqual(summary, {
    warningCount: 0, errorCount: 0, nextDeadlineMs: 1_580_000, bottleneckReason: "dependency_wait",
  });
});

test("permission waits suppress first-start reminders until the owner can act again", () => {
  const run = (nowMs: number, pendingPermissionsCount = 1) => evaluate({
    nowMs, tasks: [{ ...claimed, ownerAgentId: "lead" }],
    agents: [{ ...lead, status: "idle", pendingPermissionsCount }],
  });
  assert.equal(run(179_999).nextDeadlineMs, null);
  const result = run(180_000);
  assert.deepEqual(result.warnings.map(item => item.kind), ["awaiting_permission"]);
  assert.partialDeepStrictEqual(result, { recommendedAction: "resolve_permission", nextDeadlineMs: null });
  assert.deepEqual(run(180_000, 0).warnings.map(item => item.kind), ["claimed_not_started"]);
});

test("busy or newly progressing siblings never reset another task's claim, reservation or progress deadline", () => {
  const run = (nowMs: number) => evaluate({
    nowMs, reservations: [reservation],
    tasks: [
      { ...active, taskId: "busy", ownerAgentId: "busy", lastProgressAtMs: nowMs, updatedAtMs: nowMs },
      { ...active, lastProgressAtMs: 10_000, updatedAtMs: nowMs },
      { ...claimed, claimedAtMs: 30_000, updatedAtMs: nowMs, ownerAgentId: "new" },
      reserved,
    ],
    agents: ["busy", "lead", "new"].map(agentId => ({ ...lead, agentId, updatedAtMs: nowMs })),
  });
  assert.equal(run(89_999).nextDeadlineMs, 90_000);
  assert.equal(run(90_000).nextDeadlineMs, 210_000);
  assert.equal(run(210_000).nextDeadlineMs, 490_000);
  const stale = run(490_000);
  assert.deepEqual(stale.warnings.map(item => [item.taskId, item.kind, item.sinceMs]), [
    ["reserved", "reservation_timeout", 0], ["active", "progress_stale", 10_000], ["claimed", "claimed_not_started", 30_000],
  ]);
  assert.equal(stale.nextDeadlineMs, 970_000);
  assert.equal(run(970_000).nextDeadlineMs, 1_210_000);
  const stalled = run(1_210_000);
  assert.equal(stalled.nextDeadlineMs, 1_690_000);
  assert.deepEqual(stalled.warnings.filter(item => item.severity === "error").map(item => [item.taskId, item.kind]),
    [["active", "suspected_stall"]]);
});

test("a bound pre-claim exit survives reconciliation and is superseded only by a retry or new attempt", () => {
  const ticket = { ...reservation, status: "bound", boundAgentId: "worker", taskAttempt: 2, updatedAtMs: 4 } as const;
  const task = { ...reserved, attempt: 2 };
  const input = { nowMs: 100, tasks: [task], reservations: [ticket] };
  const worker = { ...lead, agentId: "worker", updatedAtMs: 80 };
  for (const agents of [[], [{ ...worker, status: "closed" }], [{ ...worker, status: "archived" }]]) {
    const result = evaluate({ ...input, agents });
    assert.equal(result.nextDeadlineMs, null);
    assert.equal(result.warnings.length, 1);
    assert.partialDeepStrictEqual(result.warnings[0], {
      taskId: task.taskId, agentId: worker.agentId, dispatchId: ticket.dispatchId, kind: "agent_exited_unsubmitted",
    });
  }
  assert.deepEqual(evaluate({ ...input, agents: [worker] }).warnings, []);
  assert.deepEqual(evaluate({ ...input, tasks: [{ ...task, attempt: 3 }] }).warnings, []);
  assert.deepEqual(evaluate({ ...input, agents: [{ ...worker, pendingPermissionsCount: 1 }] })
    .warnings.map(item => item.kind), ["awaiting_permission"]);
  const retry = { ...reservation, createdAtMs: 90, dispatchId: "retry", taskAttempt: 2 };
  for (const previous of [
    { ...ticket, status: "released", releaseReason: "ended" },
    { ...ticket, status: "expired", releaseReason: "timeout" },
  ] as const) {
    assert.deepEqual(evaluate({ ...input, reservations: [previous] }).warnings.map(item => item.kind),
      ["agent_exited_unsubmitted"]);
    for (const reservations of [[previous, retry], [retry, previous]]) {
      assert.partialDeepStrictEqual(evaluate({ ...input, reservations }), { warnings: [], nextDeadlineMs: 90_090 });
    }
    const canceled = { ...retry, status: "released", releaseReason: "cancelled" } as const;
    assert.partialDeepStrictEqual(evaluate({ ...input, reservations: [canceled, previous] }), {
      warnings: [], nextDeadlineMs: null, recommendedAction: "dispatch_ready",
    });
  }
  assert.deepEqual(evaluate({ ...input, reservations: [{ ...ticket, status: "released", releaseReason: "reassigned" }] })
    .warnings, []);
});

test("waiting, paused and held owners and inactive runs leave no actionable timers", () => {
  const tasks = [active, { ...claimed, ownerAgentId: "lead" }];
  for (const nowMs of [1, 1_200_000]) {
    for (const flags of [{ pausedAgentIds: ["lead"] }, { heldAgentIds: new Set(["lead"]) }]) {
      const result = evaluate({ nowMs, tasks, agents: [lead], ...flags });
      assert.deepEqual(result.warnings, []);
      assert.equal(result.nextDeadlineMs, null);
    }
    for (const flags of [{ completed: true }, { draining: true }]) {
      const result = evaluate({ nowMs, tasks: [...tasks, reserved], reservations: [reservation], ...flags });
      assert.partialDeepStrictEqual(result, { warnings: [], recommendedAction: "none", nextDeadlineMs: null });
    }
    for (const flags of [
      { desktopLockAgentIds: ["lead"] }, { agents: [{ ...lead, waitingOn: true }] },
      { tasks: tasks.map(task => ({ ...task, waitingOn: ["contract"] })) },
      { tasks: [{ ...reserved, dependsOn: ["other"] }], reservations: [reservation] },
    ]) {
      const result = evaluate({ nowMs, tasks, agents: [lead], ...flags });
      assert.ok(result.warnings.length && result.warnings.every(item => item.severity === "info"));
      assert.equal(result.nextDeadlineMs, null);
    }
  }
  const quiet = evaluate({ tasks: [{ ...reserved, awaitingRedispatch: true }], reservations: [reservation] });
  assert.partialDeepStrictEqual(quiet, { warnings: [], nextDeadlineMs: null, recommendedAction: "none" });
  const mixed = evaluate({ nowMs: 1, tasks: [...tasks, reserved], agents: [lead], reservations: [reservation], heldAgentIds: ["lead"] });
  assert.equal(mixed.nextDeadlineMs, 90_000);
});

test("known waits are immediate and suppress both progress thresholds until an event clears the wait", () => {
  const dependency = { ...pending, taskId: "dep" };
  const waiting = { ...active, dependsOn: ["dep"] };
  const cases: [Partial<SwarmWatchdogInput>, string][] = [
    [{ agents: [{ ...lead, status: "idle", pendingPermissionsCount: 1 }] }, "awaiting_permission"],
    [{ desktopLockAgentIds: new Set(["lead"]) }, "awaiting_desktop_lock"],
    [{ agents: [{ ...lead, status: "idle" }], desktopLockAgentIds: ["lead"] }, "awaiting_desktop_lock"],
    [{ tasks: [waiting, dependency] }, "awaiting_dependency"],
    [{ tasks: [waiting] }, "awaiting_dependency"],
    [{ tasks: [{ ...active, waitingOn: ["contract@2"] }] }, "awaiting_dependency"],
    [{ tasks: [{ ...active, needsContractReview: true }] }, "awaiting_dependency"],
    [{ tasks: [{ ...active, blocker: "private reason" }] }, "awaiting_dependency"],
    [{ tasks: [{ ...active, status: "blocked" }] }, "awaiting_dependency"],
  ];
  for (const [overrides, kind] of cases) {
    for (const nowMs of [1, 480_000, 1_200_000]) {
      const result = evaluate({ tasks: [active], agents: [lead], nowMs, ...overrides });
      assert.deepEqual(result.warnings.map(item => [item.kind, item.severity]), [[kind, "info"]]);
      assert.equal(result.nextDeadlineMs, null);
    }
  }
  const resumed = evaluate({ tasks: [waiting, { ...dependency, status: "done" }], agents: [lead] });
  assert.deepEqual(resumed.warnings.map(item => item.kind), ["suspected_stall"]);
});

test("only ended or missing owners immediately flag outstanding claims and work", () => {
  for (const status of ["closed", "archived", "error", "errored"]) {
    for (const task of [active, { ...claimed, ownerAgentId: "lead" }]) {
      const result = evaluate({ nowMs: 20, tasks: [task], agents: [{ ...lead, status, updatedAtMs: 15 }] });
      assert.deepEqual(result.warnings.map(item => item.kind), ["agent_exited_unsubmitted"]);
      assert.partialDeepStrictEqual(result.warnings[0], { severity: "error", sinceMs: 15, elapsedMs: 5 });
      assert.equal(result.nextDeadlineMs, null);
      assert.equal(result.recommendedAction, "inspect_stall");
    }
  }
  const missing = evaluate({ nowMs: 20, tasks: [active], agents: [] });
  assert.deepEqual(missing.warnings.map(item => item.kind), ["agent_exited_unsubmitted"]);
  assert.equal(missing.warnings[0].agentId, lead.agentId);
  assert.equal(missing.nextDeadlineMs, null);
  const closed = evaluate({ tasks: [{ ...active, waitingOn: ["contract"] }], agents: [{ ...lead, status: "closed" }] });
  assert.deepEqual(closed.warnings.map(item => item.kind), ["agent_exited_unsubmitted"]);
});

test("idle and queued owners remain live across both first-start and progress thresholds", () => {
  for (const pendingWakeup of [true, false, undefined]) {
    const agents = [{ ...lead, status: "idle", pendingWakeup }];
    const tasks = [{ ...claimed, ownerAgentId: lead.agentId }, active];
    const waiting = evaluate({ nowMs: 1, tasks, agents });
    assert.deepEqual(waiting.warnings, []);
    assert.equal(waiting.nextDeadlineMs, 180_000);
    assert.deepEqual(evaluate({ tasks, agents }).warnings.map(item => item.kind),
      ["claimed_not_started", "suspected_stall"]);
    const dependency = evaluate({ tasks: [{ ...active, waitingOn: ["helper"] }], agents });
    assert.deepEqual(dependency.warnings.map(item => item.kind), ["awaiting_dependency"]);
  }
});

test("capacity, unique overflow agents and snapshot errors are immediate even without active tasks", () => {
  const input = { capacity: { ...capacity, overSubscribedBy: 1 }, depthOverflowAgentIds: ["a", "b", "a"] };
  const result = evaluate({ ...input, snapshotCorrupt: true });
  assert.deepEqual(result.warnings.map(item => [item.kind, item.severity, item.agentId]), [
    ["capacity_oversubscribed", "warn", undefined], ["depth_overflow", "error", "a"],
    ["depth_overflow", "error", "b"], ["snapshot_corrupt", "error", undefined],
  ]);
  assert.equal(new Set(result.warnings.map(item => item.id)).size, 4);
  assert.partialDeepStrictEqual(result, {
    warningCount: 1, errorCount: 3, nextDeadlineMs: null, recommendedAction: "recover_snapshot",
  });
  assert.equal(evaluate({ capacity: input.capacity }).recommendedAction, "reconcile_reservations");
});

test("bottleneck priority is independent of task order and pending work already dispatched", () => {
  const blocked: SwarmWatchdogTask = { ...pending, dependsOn: ["active"] };
  const tasks = [blocked, active];
  const limited = { tasks, agents: [lead], providerScopeLimited: true };
  const full = { ...limited, capacity: { ...capacity, totalAvailableSlots: 0 } };
  const locked = { ...full, desktopLockAgentIds: ["lead"] };
  const permission = { ...locked, agents: [{ ...lead, pendingPermissionsCount: 2 }] };
  const draining = { ...permission, draining: true };
  assert.equal(evaluate({ ...draining, snapshotCorrupt: true }).bottleneckReason, "snapshot_corrupt");
  assert.equal(evaluate(draining).bottleneckReason, "draining");
  assert.equal(evaluate(permission).bottleneckReason, "permission_wait");
  assert.equal(evaluate(permission).recommendedAction, "resolve_permission");
  assert.equal(evaluate(locked).bottleneckReason, "desktop_lock");
  assert.equal(evaluate(full).bottleneckReason, "provider_scope");
  assert.equal(evaluate({ ...full, providerScopeLimited: false }).bottleneckReason, "capacity_limit");
  assert.equal(evaluate({ ...limited, capacity: { ...capacity, capacityKnown: false } }).bottleneckReason, "provider_scope");
  assert.equal(evaluate(limited).bottleneckReason, "provider_scope");
  assert.equal(evaluate({ tasks }).bottleneckReason, "dependency_wait");
  assert.equal(evaluate({ tasks: [active] }).bottleneckReason, "insufficient_tasks");
  const ready = { nowMs: 1, tasks: [pending] };
  assert.partialDeepStrictEqual(evaluate(ready), { bottleneckReason: "none", recommendedAction: "dispatch_ready" });
  const released = { ...reservation, taskId: pending.taskId, status: "released" } as const;
  assert.equal(evaluate({ ...ready, reservations: [released] }).recommendedAction, "dispatch_ready");
  const short = evaluate({ ...ready, capacity: { ...capacity, totalAvailableSlots: 2 } });
  assert.partialDeepStrictEqual(short, { bottleneckReason: "insufficient_tasks", recommendedAction: "dispatch_ready" });
  const perRole = { ...full.capacity, totalCap: null, byRole: { backend: { available: 1 } } };
  assert.equal(evaluate({ ...ready, capacity: perRole }).recommendedAction, "dispatch_ready");
  assert.equal(evaluate({ ...permission, tasks: [active, blocked] }).bottleneckReason, "permission_wait");
  for (const overrides of [
    { draining: true }, { providerScopeLimited: true }, { capacity: full.capacity },
    { capacity: { ...capacity, capacityKnown: false } }, { reservations: [{ ...reservation, taskId: pending.taskId }] },
  ]) {
    assert.equal(evaluate({ ...ready, ...overrides }).recommendedAction, "none");
  }
});

test("strict wire schemas reject free text, extra fields, invalid timings and mismatched severities", () => {
  const prompt = "private user prompt";
  const hostError = "raw host error";
  const task = { ...active, blocker: prompt, goal: prompt, title: prompt, detailCode: hostError };
  const agent = { ...lead, message: prompt, error: hostError };
  const ticket = { ...reservation, initialPrompt: prompt, dispatchId: hostError, taskId: "sk-private" };
  const result = evaluate({ tasks: [task, { ...reserved, taskId: ticket.taskId }], agents: [agent], reservations: [ticket] });
  assert.doesNotMatch(JSON.stringify(result), /private user prompt|raw host error|initialPrompt|goal|message|blocker|sk-private/);
  const warning = result.warnings[0];
  for (const patch of [
    { detailCode: "unexpected_text" }, { message: hostError }, { sinceMs: -1 }, { elapsedMs: 0.5 },
    { severity: "info" }, { agentId: hostError }, { id: "" }, { id: hostError }, { taskId: "sk-private" },
  ]) {
    assert.equal(SwarmWatchdogWarningSchema.safeParse({ ...warning, ...patch }).success, false);
  }
  for (const patch of [
    { rawError: hostError }, { warningCount: -1 }, { errorCount: 1 }, { evaluatedAtMs: 5 },
    { recommendedAction: "restart" }, { nextDeadlineMs: result.evaluatedAtMs },
  ]) {
    assert.equal(SwarmWatchdogSummarySchema.safeParse({ ...result, ...patch }).success, false);
  }
  for (const schema of [SwarmWarningKindSchema, SwarmWarningSeveritySchema, SwarmBottleneckReasonSchema]) {
    assert.equal(schema.safeParse("unknown").success, false);
  }
});

test("SDK recovery uses one deadline and the same live nonce evidence before and after reconciliation", () => {
  const ticket: SwarmReservation = {
    ...reservation, rootCommanderId: "root", parentAgentId: "root", targetProvider: "codex", roleId: "backend",
    depth: 1, runId: "run", isReuse: false, workspaceId: "ws", generation: 1,
    status: "reserved", expiresAtMs: 90_000, consumedAtMs: 89_000, updatedAtMs: 89_000,
    consumedWorkspaceId: "ws", createNonce: "issued",
  };
  const observed = { ...lead, dispatchId: ticket.dispatchId, createNonce: "issued", workspaceId: "ws", provider: "codex" };
  for (const agents of [[], [observed], [{ ...observed, createNonce: "wrong" }], [{ ...observed, provider: "other" }],
    [observed, { ...observed, agentId: "duplicate" }]]) {
    const matched = agents.length === 1 && agents[0] === observed;
    for (const nowMs of [89_000, 90_000, 103_999, 104_000, 104_001]) {
      const liveAgentsById = new Map(agents.map(agent => [agent.agentId, agent]));
      const before = evaluate({ nowMs, tasks: [reserved], reservations: [ticket], agents, liveAgentsById });
      const reservations = reconcileSwarmReservations([ticket], { currentGeneration: 1, nowMs, liveAgentsById });
      const after = evaluate({ nowMs, tasks: [reserved], reservations, agents, liveAgentsById });
      assert.deepEqual(before, after);
      assert.equal(before.nextDeadlineMs, matched || nowMs >= 104_000 ? null : 104_000);
      assert.deepEqual(before.warnings.map(item => item.kind), !matched && nowMs >= 104_000 ? ["reservation_timeout"] : []);
    }
  }
});

test("a raw nonce row cannot suppress timeout when the Root verifier excluded it", () => {
  const ticket = {
    ...reservation, status: "reserved" as const, expiresAtMs: 90_000, consumedAtMs: 89_999,
    createNonce: "issued", taskAttempt: 2,
  };
  const agent = { ...lead, dispatchId: ticket.dispatchId, createNonce: ticket.createNonce };
  const input = { nowMs: 104_999, tasks: [{ ...reserved, attempt: 2 }], agents: [agent], reservations: [ticket] };
  const rejected = evaluate({ ...input, liveAgentsById: new Map() });
  assert.deepEqual(rejected.warnings.map(item => item.kind), ["reservation_timeout"]);
  assert.deepEqual(evaluate(input), rejected);
  const verified = new Map([[agent.agentId, { ...agent, taskAttempt: 2 }]]);
  assert.deepEqual(evaluate({ ...input, liveAgentsById: verified }).warnings, []);
});
