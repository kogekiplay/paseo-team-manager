import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claimSwarmPoolTask, updateSwarmClaim } from "../../shared/swarm-assignment.ts";
import { createSwarmBoard, type SwarmBoard, type SwarmBoardError } from "../../shared/swarm-board.ts";
import { measureSwarmBusyCapacity } from "../../shared/swarm-capacity.ts";
import { SwarmEventSchema } from "../../shared/swarm-events.ts";
import type { SwarmPlanTaskSpec } from "../../shared/swarm-plan.ts";
import { SWARM_DOORBELL_LIMITS as limits } from "../../shared/swarm-routing.ts";
import { enqueueSwarmTasks, reprioritizeSwarmTask } from "../../shared/swarm-task-pool.ts";
import {
  evaluateSwarmWatchdog, SwarmWatchdogSummarySchema, type SwarmWatchdogInput,
} from "../../shared/swarm-watchdog.ts";
import type { PoolWorker, SwarmWorkerPool } from "../../shared/swarm-worker-pool.ts";
import { prepareWatchdogJournalCommit, watchdogSignature } from "../swarm-journal.ts";
import { evaluateSwarmStall, type SwarmStallInput } from "../swarm-stall.ts";
import { SwarmStore } from "../swarm-store.ts";
import { SwarmWatchdogScheduler } from "../swarm-watchdog.ts";

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 1 };
const commander = { ...scope, agentId: "root", roleId: "commander", bound: true };
const task = { taskId: "task", title: "Review", goal: "Review API", roleId: "backend" };
const joint = { ...task, claimMode: "collaborative", maxParticipants: 2 } as const;
const capacity = { totalAvailableSlots: 1, overSubscribedBy: 0 };

function success<T extends { ok: true }>(result: T | SwarmBoardError) {
  if (!result.ok) assert.fail(result.code);
  return result;
}

function worker(workerId: string, runId = scope.runId, roleId = task.roleId) {
  const actor = { ...scope, runId, agentId: "agent-" + workerId, roleId, bound: true };
  const worker: PoolWorker = {
    ...scope, runId, workerId, agentId: actor.agentId, parentAgentId: "root", roleId,
    provider: "codex", model: "model", workspaceId: "main", state: "idle", workerVersion: 1,
    assignment: null, createdAtMs: 1, updatedAtMs: 1, idleSinceMs: 1,
  };
  return { actor, worker, workerEpoch: 1 };
}
type Worker = ReturnType<typeof worker>;
const a = worker("a");
const b = worker("b");

function pool(workers: PoolWorker[]): SwarmWorkerPool {
  return { ...scope, poolVersion: 1, desiredByRole: { backend: workers.length }, workers, leases: [] };
}

function enqueue(spec: SwarmPlanTaskSpec = joint, board = success(createSwarmBoard({ ...scope, nowMs: 1 })).board) {
  return success(enqueueSwarmTasks(board, {
    actor: { ...commander, runId: board.runId }, operationId: "queue", nowMs: 2, tasks: [spec],
  })).board;
}

function claim(board: SwarmBoard, who: Worker, nowMs = 3) {
  return success(claimSwarmPoolTask(board, {
    actor: who.actor, operationId: "take-" + board.revision, nowMs,
  }, who)).board;
}

function update(board: SwarmBoard, who: Worker, nowMs: number, status: "in_progress" | "blocked" | "done" | "failed") {
  const current = board.claims!.find(c => c.workerId === who.worker.workerId)!;
  return success(updateSwarmClaim(board, {
    actor: who.actor, operationId: "update-" + board.revision, nowMs, status,
    claimId: current.claimId, claimVersion: current.version,
    ...(status === "blocked" && { waitingOn: ["external"] }),
    ...((status === "done" || status === "failed") && { evidence: "private result" }),
  }, who)).board;
}

function evaluate(board: SwarmBoard, nowMs: number, options: Partial<SwarmWatchdogInput> = {}) {
  const agents = board.claims?.map(({ agentId }) => ({ agentId, status: "idle", updatedAtMs: nowMs })) ?? [];
  const summary = evaluateSwarmWatchdog({
    nowMs, tasks: board.tasks, claims: board.claims, capacity, agents, reservations: [], ...options,
  });
  assert.deepEqual(SwarmWatchdogSummarySchema.parse(summary), summary);
  return summary;
}

function stall(board: SwarmBoard, workers: Worker[], nowMs = limits.stallAfterMs + 100): SwarmStallInput {
  const queue = { held: false, items: [] };
  const claims = new Map(board.claims?.map(claim => [claim.workerId, claim]));
  return {
    board, nowMs, reservations: [], swarmActive: true, activeTurnAgentIds: new Set(), pendingWakeupAgentIds: new Set(),
    members: [
      { ...commander, roleKind: "commander", parentAgentId: null, status: "idle", queue },
      ...workers.map(({ actor, worker, workerEpoch }) => {
        const active = claims.get(worker.workerId);
        return {
          ...actor, workerId: worker.workerId, workerEpoch, parentAgentId: "root", roleKind: "worker" as const,
          taskId: active?.taskId, attempt: active?.taskAttempt, claimId: active?.claimId, slotAttempt: active?.slotAttempt,
          workspaceId: worker.workspaceId, provider: worker.provider, status: "idle", queue,
        };
      }),
    ],
    workerPool: pool(workers.map(({ worker }) => {
      const active = claims.get(worker.workerId);
      return active ? {
        ...worker, state: "assigned", idleSinceMs: null, assignment: { taskId: active.taskId, attempt: active.taskAttempt },
      } : worker;
    })),
  };
}

test("a persisted pending task accepts its first collaborative claim and reopens with a valid journal", async t => {
  const temp = await mkdtemp(join(tmpdir(), "swarm-first-seat-"));
  const directory = join(temp, "snapshots");
  const store = new SwarmStore({ directory, now: () => 1 });
  const cold = new SwarmStore({ directory });
  t.after(async () => {
    await cold.dispose();
    await store.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  const initial = await store.getOrCreateRun("local", "root", "config");
  assert.ok(initial.ok);
  const board = enqueue(joint, initial.state.board);
  const who = worker("a", board.runId);
  const pending = await store.saveState(initial.state, { board, workerPool: { ...pool([who.worker]), runId: board.runId } });
  assert.ok(pending.ok);
  const next = claim(pending.state.board, who);
  const saved = await store.saveState(pending.state, { board: next });
  assert.ok(saved.ok);
  assert.equal(saved.state.board.tasks[0].status, "claimed");
  assert.equal(saved.state.board.tasks[0].ownerAgentId, null);
  const events = saved.state.journal!.events;
  for (const event of events) SwarmEventSchema.parse(event);
  assert.partialDeepStrictEqual(events.find(event => event.kind === "participant_changed"), {
    claimId: next.claims![0].claimId, ownerAgentId: who.actor.agentId, workerId: "a", slotId: "slot-1",
  });
  const loaded = await cold.ensureLoaded("local", "root");
  assert.deepEqual(loaded?.journal, saved.state.journal);
  assert.deepEqual(loaded?.board.claims, next.claims);
});

test("a worker and its startup lease share the 90s clock across provisioning and opening", () => {
  const board = enqueue();
  const opening: PoolWorker = { ...a.worker, state: "opening", idleSinceMs: null, updatedAtMs: 90_000 };
  const workerPool = pool([opening]);
  workerPool.leases.push({
    ...scope, parentAgentId: "root", workerId: "a", agentId: a.actor.agentId, roleId: "backend",
    leaseId: "lease", createdAtMs: 1, expiresAtMs: 90_001, status: "active",
  });
  assert.equal(evaluate(board, 90_000, { workerPool }).nextDeadlineMs, 90_001);
  for (const workers of [[opening], [{ ...opening, state: "provisioning" as const }], []]) {
    const result = evaluate(board, 90_001, { workerPool: { ...workerPool, workers } });
    assert.equal(result.warnings.length, 1);
    assert.partialDeepStrictEqual(result.warnings[0], { kind: "reservation_timeout", workerId: "a", sinceMs: 1 });
    assert.equal(result.nextDeadlineMs, null);
  }
  assert.deepEqual(evaluate(board, 100_000, { workerPool: pool([a.worker]) }).warnings, []);
  assert.deepEqual(evaluate(board, 100_000, { workerPool, draining: true }).warnings, []);
});

test("each participant owns its 180s, 480s and 1200s deadline across sibling updates and waits", () => {
  const both = claim(claim(enqueue(), a), b, 4);
  const first = both.claims![0];
  const busy = update(both, b, 180_002, "in_progress");
  assert.equal(evaluate(busy, 180_002).nextDeadlineMs, 180_003);
  const unstarted = evaluate(busy, 180_003);
  assert.equal(unstarted.warnings.length, 1);
  assert.partialDeepStrictEqual(unstarted.warnings[0], {
    kind: "claimed_not_started", claimId: first.claimId, agentId: a.actor.agentId, workerId: "a",
    workerEpoch: 1, slotId: first.slotId, sinceMs: 3,
  });
  const started = update(busy, a, 180_004, "in_progress");
  const waiting = update(started, b, 660_003, "blocked");
  assert.equal(evaluate(waiting, 660_003).nextDeadlineMs, 660_004);
  const stale = evaluate(waiting, 660_004);
  assert.deepEqual(stale.warnings.map(w => [w.workerId, w.kind]), [["a", "progress_stale"], ["b", "awaiting_dependency"]]);
  assert.equal(stale.nextDeadlineMs, 1_380_004);
  const resumed = update(waiting, b, 1_380_003, "in_progress");
  const stuck = evaluate(resumed, 1_380_004);
  assert.equal(stuck.warnings.length, 1);
  assert.partialDeepStrictEqual(stuck.warnings[0], { kind: "suspected_stall", claimId: first.claimId, sinceMs: 180_004 });
  assert.equal(stuck.nextDeadlineMs, 1_860_003);
  assert.equal(evaluate(resumed, 1_380_004, { heldAgentIds: [a.actor.agentId] }).warnings.length, 0);
  assert.equal(evaluate(resumed, 1_380_004, { agents: [] }).errorCount, 2);
  assert.equal(evaluate(resumed, 1_380_004, { completed: true }).nextDeadlineMs, null);
  const exclusive = claim(enqueue(task), a);
  assert.equal(evaluate(exclusive, 180_003).warnings[0].claimId, exclusive.claims![0].claimId);
});

test("parent risk uses current submissions, live seats, open retries and the settlement threshold", () => {
  for (const settlement of ["all", "quorum", "review"] as const) {
    const board = enqueue({ ...joint, settlement, ...(settlement !== "all" && { quorum: 1 }) });
    const one = claim(board, a);
    const missed = evaluate(one, 180_003);
    assert.deepEqual(missed.taskRisks, [{
      taskId: "task", settlement, required: settlement === "all" ? 2 : 1,
      submitted: 0, healthy: 0, vacant: 1, replaceable: 0, atRisk: settlement === "all",
    }]);
    assert.equal(missed.warnings.length, 1);
    const submitted = update(one, a, 4, "done");
    const after = evaluate(submitted, 2_000_000);
    assert.equal(after.nextDeadlineMs, null);
    if (settlement === "quorum") assert.equal(after.taskRisks, undefined);
    else assert.partialDeepStrictEqual(after.taskRisks?.[0], { submitted: 1, atRisk: false });
    if (settlement === "review") {
      assert.equal(after.recommendedAction, "none");
      assert.equal(evaluateSwarmStall(stall(submitted, [a, b])).actor?.reason, "review");
    }
  }
  let board = enqueue({ ...joint, settlement: "quorum", quorum: 1 });
  for (let retry = 0; retry < 3; retry++) {
    board = update(claim(board, a, 3 + retry), a, 3 + retry, "failed");
    assert.equal(evaluate(board, 6).taskRisks?.[0].vacant, retry === 2 ? 1 : 2);
  }
  const last = claim(board, b, 7);
  assert.equal(evaluate(last, 180_007).taskRisks?.[0].atRisk, true);
  assert.equal(evaluate(last, 180_007, { claims: [{ ...last.claims![0], taskAttempt: 2 }] }).warnings.length, 0);
});

test("an exited seat is replaceable only while retry budget remains and no write is held", () => {
  let board = claim(enqueue(), a);
  const exit = (board: SwarmBoard) => evaluate(board, 100, { agents: [] }).taskRisks![0];
  assert.partialDeepStrictEqual(exit(board), { replaceable: 1, vacant: 1, atRisk: false });
  const held = evaluate(board, 100, {
    agents: [], fileClaims: [{
      taskId: task.taskId, claimId: board.claims![0].claimId, ownerAgentId: a.actor.agentId, workspaceId: "main",
      roleId: task.roleId, path: "test.ts", attempt: 1, claimedAtMs: 3, revision: 2,
    }],
  });
  assert.equal(held.taskRisks![0].atRisk, true);
  for (const now of [4, 5]) board = claim(update(board, a, now, "failed"), a, now);
  assert.partialDeepStrictEqual(exit(board), { replaceable: 0, vacant: 1, atRisk: true });
});

test("watchdog edge identity includes the seat, claim and worker incarnation across cooldown and restart", async t => {
  const both = claim(claim(enqueue(), a), b);
  const result = evaluate(both, 180_003);
  const [first, second] = result.warnings;
  assert.notEqual(first.id, second.id);
  const root = { ...scope, runGeneration: 1, board: both };
  const journal = prepareWatchdogJournalCommit(root, result.warnings, 180_003);
  assert.ok(journal?.ok);
  assert.deepEqual(journal.state.journal.events.map(e => e.claimId), [first.claimId, second.claimId]);
  assert.equal(prepareWatchdogJournalCommit(journal.state, result.warnings, 180_004), null);
  const changed = { ...first, workerEpoch: 2 };
  for (const item of [changed, { ...first, slotId: "slot-2" }, { ...first, claimId: "new" }]) {
    assert.notEqual(watchdogSignature([first]), watchdogSignature([item]));
  }
  const next = prepareWatchdogJournalCommit(journal.state, [second, changed], 180_005, result.warnings);
  assert.ok(next?.ok);
  assert.equal(next.state.journal.seq, 3);
  let summary = result;
  const scheduler = new SwarmWatchdogScheduler({ now: () => 180_003, evaluateRoot: async () => summary });
  t.after(() => scheduler.dispose());
  let updates = 0;
  scheduler.subscribe(() => { updates++; });
  await scheduler.notifyRootActivity("root");
  summary = { ...result, warnings: [changed, second] };
  await scheduler.notifyRootActivity("root");
  await scheduler.notifyRootActivity("root");
  assert.equal(updates, 2);
});

test("a verified idle worker triggers scheduling before a reminder for pending work or a vacant seat", () => {
  for (const board of [enqueue(task), enqueue(), claim(enqueue(), a), update(claim(enqueue(), a), a, 5, "blocked")]) {
    const input = stall(board, [a, b]);
    const before = structuredClone(input);
    const result = evaluateSwarmStall(input);
    assert.equal(result.triggerScheduler, true);
    assert.equal(result.actor, null);
    assert.equal(result.stallState.reminderCount, 0);
    assert.ok(result.nextDeadlineMs! > input.nowMs);
    assert.deepEqual(input, before);
    assert.equal(evaluateSwarmStall({ ...input, refreshFailed: true }).triggerScheduler, undefined);
    assert.equal(evaluateSwarmStall({ ...input, pendingWakeupAgentIds: new Set([b.actor.agentId]) }).triggerScheduler, undefined);
  }
  const open = claim(enqueue(), a);
  const input = stall(open, [a, b]);
  assert.equal(evaluateSwarmStall({ ...input, pausedAgentIds: new Set([b.actor.agentId]) }).actor?.agentId, a.actor.agentId);
  assert.equal(evaluateSwarmStall(stall(open, [a, worker("qa", "run", "qa")])).triggerScheduler, undefined);
  assert.equal(evaluateSwarmStall(stall(open, [a, worker("foreign", "other")])).triggerScheduler, undefined);
  const submitted = update(open, a, 5, "done");
  assert.equal(evaluateSwarmStall(stall(submitted, [a])).triggerScheduler, undefined);
});

test("a used-up limit sends the reminder to whoever stopped with a claim, not to the scheduler", () => {
  const input = stall(claim(enqueue(), a), [a, b]);
  const check = (totalCap: number, roleCap: number, capacityKnown = true) => evaluateSwarmStall({ ...input,
    busyCapacity: measureSwarmBusyCapacity({
      rootCommanderId: "root", localServerId: "local", currentGeneration: 1, roleCaps: { backend: roleCap }, totalCap, capacityKnown, agents: [], reservations: [],
      nowMs: input.nowMs, poolWorkers: input.workerPool!.workers,
    }).capacity });
  for (const result of [check(1, 2), check(2, 1)]) {
    assert.equal(result.triggerScheduler, undefined);
    assert.partialDeepStrictEqual(result.actor, { agentId: a.actor.agentId, reason: "continue_work" });
  }
  // An unknown limit says nothing about room.
  for (const result of [check(2, 2), check(1, 1, false)]) assert.equal(result.triggerScheduler, true);
});

test("the oldest eligible participant acts independently of sibling waits and directory ordering", () => {
  const claimed = claim(claim(enqueue(), a), b, 4);
  const first = evaluateSwarmStall(stall(claimed, [b, a]));
  assert.deepEqual(first.actor, {
    agentId: a.actor.agentId, claimId: claimed.claims![0].claimId, reason: "continue_work", taskId: task.taskId,
  });
  const waiting = update(claimed, a, 5, "blocked");
  assert.equal(evaluateSwarmStall(stall(waiting, [b, a])).actor?.agentId, b.actor.agentId);
  const stale = stall(claimed, [{ ...a, workerEpoch: 2 }, b]);
  assert.equal(evaluateSwarmStall(stale).actor?.agentId, b.actor.agentId);
});

test("reprioritization, receipt replay and journal churn preserve the stall clock and reminder budget", () => {
  const claimed = claim(enqueue(), a);
  const input = stall(claimed, [a]);
  const prior = evaluateSwarmStall(input).stallState;
  const edit = {
    actor: commander, operationId: "edit", nowMs: input.nowMs, priority: 8, taskId: "task", taskVersion: claimed.tasks[0].version,
  };
  const edited = success(reprioritizeSwarmTask(claimed, edit));
  const replay = success(reprioritizeSwarmTask(edited.board, { ...edit, nowMs: input.nowMs + 50 }));
  assert.equal(replay.replayed, true);
  for (const board of [claimed, edited.board, replay.board]) {
    const next = evaluateSwarmStall({ ...input, board, stallState: prior, lastProgressEventSeq: 25 });
    assert.equal(next.stallState.lastProgressAtMs, 3);
    assert.equal(next.stallState.reminderCount, 1);
  }
});

test("only safe settlement yields one drain reminder, with no extra wake after restart", () => {
  const done = update(claim(enqueue(task), a), a, 5, "done");
  const input = stall(done, [a]);
  const pending = evaluateSwarmStall({ ...input, assignmentOutbox: [{
    claimId: "old", workerId: "a", workerEpoch: 1, messageId: "receipt", retryCount: 0, nextRetryAtMs: null, status: "sent",
  }] });
  assert.equal(pending.actor, null);
  const result = evaluateSwarmStall(input);
  assert.deepEqual(result.actor, { agentId: "root", reason: "review" });
  assert.equal(result.stallState.reminderCount, 1);
  assert.equal(result.nextDeadlineMs, null);
  const restart = evaluateSwarmStall({ ...input, nowMs: 10_000_000, stallState: structuredClone(result.stallState) });
  assert.equal(restart.actor, null);
  assert.equal(restart.nextDeadlineMs, null);
});
