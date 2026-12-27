import { decideSwarmBrief, registerSwarmTasks, setSwarmBrief } from "../swarm-board.ts";
import { checkSwarmBriefPlan, summarizeSwarmBrief, withinSwarmBriefScope } from "../swarm-brief.ts";
import type { SwarmTestKit } from "./swarm-board.test.ts";

export function testSwarmBrief(kit: SwarmTestKit) {
  const { test, empty, commander, worker, expectCode, success, resolve, restore, spec } = kit;
  const assert: SwarmTestKit["assert"] = kit.assert;
  const fields = { brief: "交付服务", briefAcceptance: ["通过测试"], briefWritePaths: ["src"], briefNonGoals: ["部署"] };
  const initial = { actor: commander, expectedVersion: 0, operationId: "brief", nowMs: 2, ...fields, briefApproval: "required" as const };
  const plan = { actor: commander, operationId: "plan", nowMs: 5, tasks: [spec("T1", { claimScopes: ["src/lib"] })] };
  const decision = { actor: commander, nowMs: 4, operationId: "decide", expectedVersion: 1, briefVersion: 1, decision: "confirm" as const };

  test("pending Brief prevents reservations and auto or newRun bypass until the user confirms the same revision", () => {
    expectCode(setSwarmBrief(empty(), { ...initial, actor: worker }), "UNAUTHORIZED");
    expectCode(registerSwarmTasks(empty(), { ...plan, brief: { ...fields, briefApproval: "required" } }), "BRIEF_CONFIRMATION_REQUIRED");
    const pending = restore(success(setSwarmBrief(empty(), initial)).board);
    assert.equal(pending.brief?.status, "pending");
    assert.equal(pending.briefMode, "required");
    const policy = restore({ ...empty(), briefMode: "required" });
    expectCode(registerSwarmTasks(policy, plan), "BRIEF_CONFIRMATION_REQUIRED");
    expectCode(setSwarmBrief(policy, { ...initial, briefApproval: "auto" }), "BRIEF_CONFIRMATION_REQUIRED");
    assert.equal(success(setSwarmBrief(policy, { ...initial, briefApproval: undefined })).board.brief?.status, "pending");
    const { briefMode, ...legacy } = empty();
    assert.ok(registerSwarmTasks(restore(legacy), plan).ok);
    assert.deepEqual(pending.tasks, []);
    assert.equal(checkSwarmBriefPlan(pending.brief, { newRun: true }).ok, false);
    expectCode(registerSwarmTasks(pending, plan), "BRIEF_CONFIRMATION_REQUIRED");
    expectCode(resolve(pending, { kind: "transition_run", status: "draining" }), "BRIEF_CONFIRMATION_REQUIRED");
    expectCode(setSwarmBrief(pending, { ...initial, expectedVersion: 1, operationId: "skip", briefApproval: "auto" }),
      "BRIEF_CONFIRMATION_REQUIRED");
    expectCode(decideSwarmBrief(pending, { ...decision, actor: worker }), "UNAUTHORIZED");
    expectCode(decideSwarmBrief(pending, { ...decision, briefVersion: 2 }), "VERSION_CONFLICT");
    const changed = success(setSwarmBrief(pending, { ...initial, expectedVersion: 1, operationId: "change",
      brief: "changed", briefApproval: undefined })).board;
    assert.equal(changed.brief?.status, "pending");
    expectCode(decideSwarmBrief(changed, decision), "VERSION_CONFLICT");
    const confirmed = restore(success(decideSwarmBrief(pending, decision)).board);
    assert.equal(confirmed.brief?.status, "confirmed");
    assert.equal(confirmed.brief?.confirmedAtMs, decision.nowMs);
    assert.equal(success(decideSwarmBrief(confirmed, decision)).replayed, true);
    assert.equal("createdByAgentId" in summarizeSwarmBrief(confirmed.brief!), false);
    const running = restore(success(registerSwarmTasks(confirmed, plan)).board);
    expectCode(setSwarmBrief(running, { ...initial, expectedVersion: running.revision, operationId: "modify" }), "BRIEF_FROZEN");
    const cancelled = restore(success(decideSwarmBrief(pending, { ...decision, decision: "cancel" })).board);
    assert.equal(cancelled.status, "completed");
    assert.equal(cancelled.brief, undefined);
  });

  test("auto Brief commits with tasks or rejects the whole batch when a glob or a dynamic prefix escapes", () => {
    const before = empty();
    const request = { ...plan, brief: fields };
    const after = restore(success(registerSwarmTasks(before, request)).board);
    assert.equal(after.brief?.status, "auto");
    assert.equal(after.revision, 1);
    assert.equal(success(registerSwarmTasks(after, request)).replayed, true);
    for (const scope of [{ writePaths: ["src2/a"] }, { writePaths: ["**/src"] }, { claimScopes: ["docs"] }]) {
      expectCode(registerSwarmTasks(before, { ...request, tasks: [...plan.tasks, spec("bad", scope)] }), "BRIEF_SCOPE_VIOLATION");
    }
    assert.equal(before.brief, undefined);
    assert.equal(withinSwarmBriefScope(after.brief, { writePaths: ["src/**"] }), true);
    assert.equal(withinSwarmBriefScope(after.brief, { writePaths: ["src/../docs"] }), false);
    assert.equal(withinSwarmBriefScope({ writePaths: [] }, { claimScopes: ["client"] }), true);
  });
}
