import {
  claimSwarmTask, registerSwarmTasks, sendBackSwarmTask, settleSwarmItem, settleSwarmReturnedWorktree,
  updateSwarmTask, type SwarmBoard,
} from "../swarm-board.ts";
import { bindSwarmReservation, SwarmReservationSchema } from "../swarm-capacity.ts";
import { deriveSwarmEvents } from "../swarm-events.ts";
import type { SwarmTestKit } from "./swarm-board.test.ts";

export function testSwarmReview(kit: SwarmTestKit) {
  const { test, register, running, claim, worker, other, success, expectCode, spec, restore, commander, resolve, done } = kit;
  const assert: SwarmTestKit["assert"] = kit.assert;
  const input = {
    taskId: "T1", expectedVersion: 4, attempt: 1, feedback: "Verify API compatibility", actor: commander, operationId: "review", nowMs: 10,
  };
  const ticket = SwarmReservationSchema.parse({
    rootCommanderId: commander.agentId, runId: "run", generation: 1, dispatchId: "ticket", taskId: "T1",
    parentAgentId: commander.agentId, roleId: worker.roleId, targetProvider: "codex", workspaceId: "ws",
    status: "bound", boundAgentId: worker.agentId, depth: 1, createdAtMs: 1, updatedAtMs: 3, expiresAtMs: 100, isReuse: false,
  });
  const finished = (board = register()) => success(updateSwarmTask(running(board), done)).board;

  test("send_back reuses the task, advances once, retires only the matching attempt and preserves feedback across replan", () => {
    const current = finished();
    const reservations = [ticket, { ...ticket, dispatchId: "older", generation: 0, runId: "previous" }];
    const returned = success(sendBackSwarmTask(current, input, reservations));
    assert.equal(reservations[0].status, "bound");
    assert.equal(returned.reservations[0].releaseReason, "reassigned");
    assert.equal(returned.reservations[1], reservations[1]);
    assert.deepEqual(deriveSwarmEvents({ board: current, reservations }, returned, { atMs: 10 }).map(event => event.kind),
      ["review_rejected", "reservation_released"]);
    const pending = restore(returned.board);
    assert.partialDeepStrictEqual(pending.tasks[0], {
      taskId: "T1", status: "pending", attempt: 2, returnedBy: worker.agentId, reviewedBy: commander.agentId,
      evidence: null, ownerAgentId: null, integrationStatus: "none", feedback: input.feedback, lastProgressAtMs: null,
    });
    assert.equal(pending.tasks[0].reviewHistory?.[0].previousEvidence, done.evidence);
    assert.equal(success(sendBackSwarmTask(pending, input, returned.reservations)).replayed, true);
    expectCode(sendBackSwarmTask(pending, { ...input, feedback: "change" }), "OPERATION_ID_CONFLICT");
    const replan = {
      actor: commander, tasks: [spec()], operationId: "replace", nowMs: 11, replanTaskIds: new Set(["T1"]),
    };
    expectCode(registerSwarmTasks(pending, { ...replan, tasks: [spec("T1", { roleId: "frontend" })] }), "ROLE_MISMATCH");
    const planned = restore(success(registerSwarmTasks(pending, replan)).board);
    assert.equal(planned.tasks[0].attempt, 2);
    assert.equal(planned.tasks[0].feedback, input.feedback);
    assert.deepEqual(planned.tasks[0].reviewHistory, pending.tasks[0].reviewHistory);
    const takeover = { ...claim, operationId: "takeover", expectedVersion: 6, nowMs: 12 };
    expectCode(claimSwarmTask(planned, takeover), "RETURNED_OWNER_EXCLUDED");
    const taken = success(claimSwarmTask(planned, { ...takeover, actor: other })).board;
    const late = success(updateSwarmTask(taken, { ...done, operationId: "late", attempt: 1, evidence: "late evidence" })).board;
    assert.equal(restore(late).tasks[0].ownerAgentId, other.agentId);
    assert.equal(late.tasks[0].evidence, null);
    assert.equal(late.tasks[0].lateProposals[0].authorAgentId, worker.agentId);
  });

  test("review refuses integrated work, active helpers, stale attempts, untrusted identities and started downstream work", () => {
    const current = finished(register([spec("T1", { isolation: "worktree" }), spec("T2", { dependsOn: ["T1"] })]));
    expectCode(sendBackSwarmTask(current, { ...input, actor: other }), "UNAUTHORIZED");
    expectCode(sendBackSwarmTask(current, { ...input, attempt: 2 }), "VERSION_CONFLICT");
    expectCode(sendBackSwarmTask(current, { ...input, feedback: "token=private" }), "SENSITIVE_CONTENT_REJECTED");
    expectCode(sendBackSwarmTask(current, { ...input, feedback: "x".repeat(1501) }), "PAYLOAD_TOO_LARGE");
    const forged = { ...input, returnedBy: "forged" };
    expectCode(sendBackSwarmTask(current, forged), "INVALID_TRANSITION");
    const child = success(claimSwarmTask(current, { ...claim, actor: other, taskId: "T2" })).board;
    assert.deepEqual(expectCode(sendBackSwarmTask(child, input), "DEPENDENT_ALREADY_STARTED").dependentTaskIds, ["T2"]);
    // A previously completed task can still have an unsettled child in a restored snapshot.
    const completed = finished(register([spec("T1", { allowLeadSpawn: true })]));
    const parent = restore(success(registerSwarmTasks(completed, {
      actor: commander, operationId: "helper", nowMs: 6, tasks: [spec("helper", { parentTaskId: "T1" })],
    })).board);
    expectCode(sendBackSwarmTask(parent, input), "ACTIVE_HELPERS");
    let board: SwarmBoard = current;
    for (const integrationStatus of ["accepted", "merged"] as const) {
      board = success(resolve(board, { kind: "set_integration_status", taskId: "T1",
        expectedVersion: board.tasks[0].version, integrationStatus })).board;
      expectCode(sendBackSwarmTask(board, { ...input, expectedVersion: board.tasks[0].version }), "REVIEW_ALREADY_INTEGRATED");
    }
  });

  test("returned worktrees retain provenance until explicit Root disposal and old agent bindings fail", () => {
    const current = finished(register([spec("T1", { isolation: "worktree", branchName: "feature/old" })]));
    const returned = success(sendBackSwarmTask(current, input, [{ ...ticket, consumedWorkspaceId: "tree" }]));
    const pending = restore(returned.board);
    assert.deepEqual(pending.returnedWorktrees, [{
      taskId: "T1", attempt: 1, ownerAgentId: worker.agentId, workspaceId: "tree", branchName: "feature/old",
    }]);
    const decision = { taskId: "T1", attempt: 1, expectedVersion: pending.revision, nowMs: 12, operationId: "settle" };
    expectCode(settleSwarmReturnedWorktree(pending, { ...decision, actor: other }), "UNAUTHORIZED");
    assert.deepEqual(success(settleSwarmReturnedWorktree(pending, { ...decision, actor: commander })).board.returnedWorktrees, []);
    const next = { ...ticket, returnedBy: worker.agentId, taskAttempt: 2, status: "reserved" as const, boundAgentId: undefined };
    assert.equal(SwarmReservationSchema.safeParse({ ...next, isReuse: true, reuseAgentId: worker.agentId }).success, false);
    const binding = {
      dispatchId: next.dispatchId, parentAgentId: commander.agentId, roleId: ticket.roleId, agentId: worker.agentId,
      generation: 1, nowMs: 11, taskAttempt: 2,
    };
    assert.equal(bindSwarmReservation([next], binding).ok, false);
    assert.equal(bindSwarmReservation([next], { ...binding, agentId: other.agentId }).ok, true);
  });

  test("drop_task requires verified exit of a bound or consumed attempt before claim", () => {
    const board = register();
    const drop = { actor: commander, operationId: "drop", nowMs: 7,
      resolution: { kind: "drop_task" as const, taskId: "T1", expectedVersion: 1 } };
    for (const active of [ticket, { ...ticket, status: "reserved" as const, consumedAtMs: 2, boundAgentId: undefined }]) {
      expectCode(settleSwarmItem(board, drop, [active]), "INVALID_TRANSITION");
      const released = success(settleSwarmItem(board, drop, [active], candidate => candidate === active));
      assert.equal(released.reservations[0].status, "released");
      assert.ok(success(settleSwarmItem(released.board, drop, [active])).replayed);
      assert.ok(settleSwarmItem(board, drop, [{ ...active, taskAttempt: 2 }]).ok);
    }
  });

  test("drop_task retires a pending reservation and emits a structured terminal status", () => {
    const board = register();
    const reserved = { ...ticket, status: "reserved" as const, boundAgentId: undefined };
    const result = success(settleSwarmItem(board, {
      actor: commander, operationId: "drop", nowMs: 7, resolution: { kind: "drop_task", taskId: "T1", expectedVersion: 1 },
    }, [reserved]));
    assert.equal(result.reservations[0].status, "released");
    const events = deriveSwarmEvents({ board, reservations: [reserved] }, result, { atMs: 7 });
    assert.partialDeepStrictEqual(events[0], { kind: "status_changed", fromStatus: "pending", toStatus: "failed", summary: "drop_task" });
    assert.equal(events[1].kind, "reservation_released");
  });
}
