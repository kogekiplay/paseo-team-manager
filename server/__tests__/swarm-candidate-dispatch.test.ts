import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { resolveTeamMember } from "../../shared/catalog-defaults.ts";
import type { ProviderCatalogEntry } from "../../shared/contracts.ts";
import { DEFAULT_TEAM_SETTINGS, type TeamSettingsValues } from "../../shared/settings.ts";
import type { SwarmClaim } from "../../shared/swarm-board.ts";
import {
  effectiveSwarmSeatCandidate, expandSwarmPlanInput, findResolvedPoolCandidateIndex, resolveSwarmCandidate,
} from "../../shared/swarm-plan.ts";
import { createdModel, success, swarmHost } from "./helpers/swarm-host.ts";
import { swarmBoardInputSchema, swarmPlanInputSchema } from "../swarm-tools.ts";

const roleId = "advisor";
const task = { roleId, title: "Review", goal: "Check the design" };
const joint = { ...task, taskId: "joint", claimMode: "collaborative", slots: [{}, { candidate: 2 }] };
const pool = (count: number) => [{ roleId, count }];
const secondary = { provider: "codex", model: "second", modeId: "", thinkingOptionId: "", features: {} };
const rootKey = JSON.stringify(["local", "root"]);

async function fixture(t: TestContext, includeThird = false) {
  const models = ["main", "second"];
  const host = await swarmHost(t, { cached: models, concurrency: 4 });
  const settings: TeamSettingsValues = host.settings;
  const advisor = settings.presets[0].members.find(member => member.roleId === roleId)!;
  advisor.additionalModels = [{ ...secondary }];
  if (includeThird) {
    models.push("third");
    advisor.additionalModels.push({ ...secondary, model: "third" });
  }
  const workers = () => host.state().workerPool!.workers.filter(worker => worker.state !== "retired");
  const schedule = () => host.runtime["scheduler"](host.paseo, "local").schedule(rootKey);
  const pull = async (model: string) => {
    const worker = workers().find(item => item.model === model)!;
    const result = success(await host.board({
      action: "claim_next", operationId: "claim-" + worker.workerId, expectedVersion: worker.workerVersion,
    }, host.rows.get(worker.agentId!)!));
    assert.ok("claim" in result && result.claim, JSON.stringify(result));
    return result.claim;
  };
  const finish = async (claim: SwarmClaim) => {
    const actor = host.rows.get(claim.agentId)!;
    success(await host.board({
      action: "update", operationId: "done-" + claim.claimId, taskId: claim.taskId, claimId: claim.claimId,
      expectedVersion: claim.version, status: "done", evidence: "reviewed",
    }, actor));
    actor.status = "idle";
  };
  return { host, advisor, models, workers, schedule, pull, finish };
}

test("primary IDs remain stable while explicit alternatives distinguish otherwise identical tasks", () => {
  const [primary, other] = expandSwarmPlanInput({ tasks: [task, { ...task, candidate: 2 }] });
  assert.equal(expandSwarmPlanInput({ tasks: [{ ...task, candidate: 1 }] })[0].taskId, primary.taskId);
  assert.notEqual(primary.taskId, other.taskId);
  assert.equal(other.candidate, 2);
  assert.equal(effectiveSwarmSeatCandidate(other, {}), 1);
  assert.equal(effectiveSwarmSeatCandidate(other), 2);
});

test("resolution applies the selected model settings, validates scope and rejects missing or unselectable models", () => {
  const provider = "alt";
  const extra = { ...secondary, provider, thinkingOptionId: "high", modeId: "plan", features: { fast: true } };
  const providers: ProviderCatalogEntry[] = ["codex", provider].map((name, index) => ({
    provider: name, label: name, status: "ready", enabled: true, controls: [],
    modes: [{ id: "plan", label: "Plan" }], defaultModeId: "plan",
    models: [{ id: index ? "second" : "main", label: name, thinkingOptions: [{ id: "high", label: "High" }] }],
  }));
  const resolved = resolveTeamMember({
    ...DEFAULT_TEAM_SETTINGS.presets[0].members[0], provider: "codex", model: "main", additionalModels: [extra],
  }, providers);
  const mode = { active: true, providers: [] };
  const selected = success(resolveSwarmCandidate(resolved, 2, providers, mode));
  assert.partialDeepStrictEqual(selected.resolved.member, selected.spec);
  assert.equal(selected.spec.modeId, "plan");
  assert.equal(selected.spec.thinkingOptionId, "high");
  assert.equal(resolved.member.model, "main");
  assert.equal(findResolvedPoolCandidateIndex(resolved, provider, "second", providers, mode), 2);
  assert.equal(findResolvedPoolCandidateIndex(resolved, provider, "main", providers, mode), null);
  const scoped = { ...mode, providers: ["codex"] };
  assert.deepEqual(resolveSwarmCandidate(resolved, 2, providers, scoped), { ok: false, code: "PROVIDER_SCOPE" });
  assert.equal(findResolvedPoolCandidateIndex(resolved, provider, "second", providers, scoped), null);
  providers[1].models[0].isSelectable = false;
  assert.deepEqual(resolveSwarmCandidate(resolved, 2, providers, mode), { ok: false, code: "UNRESOLVED_MODEL" });
  assert.equal(findResolvedPoolCandidateIndex(resolved, provider, "second", providers, mode), null);
});

test("two advisors pull their own seats in reverse order and retain candidate selection on disk", async t => {
  const { host, workers, pull } = await fixture(t);
  success(await host.submit({ operationId: "consult", tasks: [joint], pool: pool(2) }));
  assert.deepEqual(host.creates.map(createdModel).sort(), ["main", "second"]);
  assert.deepEqual(workers().map(worker => worker.model), ["main", "second"]);
  assert.equal((await pull("second")).slotId, "slot-2");
  assert.equal((await pull("main")).slotId, "slot-1");
  const { saved } = await host.snapshot();
  const [stored] = saved.board.tasks;
  assert.deepEqual(stored.slots?.map(slot => slot.candidate), [undefined, 2]);
  assert.deepEqual(stored.slots?.map(slot => slot.candidateModel), [undefined, { provider: "codex", model: "second" }]);
  const details = success(await host.board({ action: "read", taskId: joint.taskId }));
  assert.doesNotMatch(JSON.stringify(details), /candidateModel/);
  assert.equal(Object.hasOwn(stored, "candidate"), false);
  assert.deepEqual(saved.workerPool?.desiredByRole, { advisor: 2 });
});

test("only the host can supply a candidate model identity", () => {
  const candidateModel = { provider: "codex", model: "second" };
  const forged = { ...task, candidate: 2, candidateModel };
  for (const input of [
    { tasks: [forged] },
    { tasks: [{ ...joint, slots: [{}, { candidate: 2, candidateModel }] }] },
    { fanout: { roleId, titlePrefix: "Review", goalTemplate: "{scope}", targets: ["a"], count: 1, candidateModel } },
  ]) {
    assert.equal(swarmPlanInputSchema.safeParse({ operationId: "forged", ...input }).success, false);
  }
  const split = { action: "resolve", resolution: "split_task", taskId: "parent", operationId: "split", expectedVersion: 1 };
  assert.ok(swarmBoardInputSchema.safeParse({ ...split, tasks: [task, { ...task, title: "other" }] }).success);
  assert.equal(swarmBoardInputSchema.safeParse({ ...split, tasks: [task, { ...task, title: "other", candidateModel }] }).success, false);
});

test("a staggered resize skips the seat covered by a provisioning advisor", async t => {
  const { host, workers } = await fixture(t);
  const dispatcher = host.runtime["dispatcher"](host.paseo, "local");
  t.mock.method(dispatcher, "dispatchWorkers", async () => []);
  success(await host.submit({ operationId: "one", tasks: [joint], pool: pool(1) }));
  assert.equal(workers()[0].state, "provisioning");
  success(await host.submit({ operationId: "two", pool: pool(2) }));
  assert.deepEqual(workers().map(worker => worker.model), ["main", "second"]);
});

test("a resize during the first welcome turn launches the uncovered candidate", async t => {
  const { host, workers, pull } = await fixture(t);
  success(await host.submit({ operationId: "one", tasks: [joint], pool: pool(1) }));
  assert.equal(host.agent().status, "running");
  success(await host.submit({ operationId: "two", pool: pool(2) }));
  assert.deepEqual(workers().map(worker => worker.model), ["main", "second"]);
  assert.equal((await pull("second")).slotId, "slot-2");
  assert.equal((await pull("main")).slotId, "slot-1");
});

test("idle primary workers rotate for a mixed consultation and later return to default work", async t => {
  const { host, workers, schedule, pull, finish } = await fixture(t);
  success(await host.submit({ operationId: "warm", pool: pool(2) }));
  for (const worker of workers()) host.rows.get(worker.agentId!)!.status = "idle";
  success(await host.submit({ operationId: "mix", tasks: [joint] }));
  await schedule();
  assert.deepEqual(workers().map(worker => worker.model).sort(), ["main", "second"]);
  const primary = host.state().board.claims![0];
  assert.equal(primary.slotId, "slot-1");
  const other = await pull("second");
  assert.equal(other.slotId, "slot-2");
  await finish(primary);
  await finish(other);
  success(await host.submit({ operationId: "default", tasks: [{ ...task, taskId: "a" }, { ...task, taskId: "b" }] }));
  await schedule();
  assert.deepEqual(workers().map(worker => worker.model), ["main", "main"]);
  assert.deepEqual(host.creates.map(createdModel), ["main", "main", "second", "main"]);
});

test("explicit primary slots override task defaults and same-role splits inherit candidate", async t => {
  const { host } = await fixture(t);
  success(await host.submit({ operationId: "queue", pool: [], tasks: [
    { ...joint, candidate: 2, slots: [{ candidate: 1 }, {}] }, { ...task, taskId: "split", candidate: 2 },
  ] }));
  const [consult, split] = host.state().board.tasks;
  assert.deepEqual(consult.slots?.map(slot => slot.candidate), [undefined, 2]);
  const invalid = await host.runtime.mutateSwarmPool(host.paseo, host.root, {
    action: "split_task", operationId: "invalid", taskId: split.taskId, expectedVersion: split.version,
    workspaceId: host.root.workspaceId, rootCommanderId: host.root.id,
    tasks: [{ ...task, candidate: 3 }, { ...task, title: "other" }],
  });
  assert.partialDeepStrictEqual(invalid, { ok: false, code: "INVALID_INPUT" });
  assert.equal(host.state().board.tasks.length, 2);
  success(await host.board({
    action: "resolve", resolution: "split_task", taskId: "split", operationId: "split", expectedVersion: split.version,
    tasks: [{ ...task, title: "same" }, { ...task, roleId: "backend", title: "different" }],
  }));
  assert.deepEqual(host.state().board.tasks.slice(-2).map(item => item.candidate), [2, undefined]);
  assert.deepEqual(host.state().board.tasks.slice(-2).map(item => item.candidateModel),
    [{ provider: "codex", model: "second" }, undefined]);
});

test("invalid and missing candidates reject the entire batch before any workers launch", async t => {
  const { host, advisor, models } = await fixture(t);
  for (const candidate of [0, 1.5, 3, 7]) {
    assert.partialDeepStrictEqual(await host.submit({
      operationId: "bad-" + candidate, tasks: [{ ...joint, slots: [{}, { candidate }] }],
    }), { ok: false, code: "INVALID_INPUT" });
  }
  models.pop();
  assert.partialDeepStrictEqual(await host.submit({ operationId: "missing", tasks: [joint] }),
    { ok: false, code: "UNRESOLVED_MODEL" });
  advisor.additionalModels = [{ ...secondary, provider: "other" }];
  host.settings.swarmMode.providers = ["codex"];
  assert.partialDeepStrictEqual(await host.submit({ operationId: "scope", tasks: [joint] }),
    { ok: false, code: "PROVIDER_SCOPE" });
  assert.equal(host.creates.length, 0);
  assert.ok(!host.state());
});

test("a queued fanout waits for a disappearing candidate and resumes only with that model", async t => {
  const { host, models, schedule } = await fixture(t);
  success(await host.submit({ operationId: "queue", pool: [], fanout: {
    roleId, candidate: 2, titlePrefix: "Review", goalTemplate: "{scope}", count: 1, targets: ["UI"],
  } }));
  assert.equal(host.state().board.tasks[0].candidate, 2);
  models.pop();
  success(await host.submit({ operationId: "grow", pool: pool(1) }));
  await schedule();
  assert.equal(host.creates.length, 0);
  assert.equal(host.state().board.tasks[0].status, "pending");
  models.push("second");
  await schedule();
  assert.deepEqual(host.creates.map(createdModel), ["second"]);
});

test("a missing candidate leaves its seat pending while another ready task can start", async t => {
  const { host, models, pull } = await fixture(t);
  success(await host.submit({ operationId: "both", pool: [], tasks: [
    { ...task, taskId: "alternative", candidate: 2 }, { ...task, taskId: "primary" },
  ] }));
  models.pop();
  success(await host.submit({ operationId: "grow", pool: pool(1) }));
  assert.equal((await pull("main")).taskId, "primary");
  assert.equal(host.state().board.tasks[0].status, "pending");
});

test("a pinned task survives restart without launching the third model in place of a missing second", async t => {
  const { host, models, schedule, pull } = await fixture(t, true);
  success(await host.submit({ operationId: "queue", pool: [], tasks: [{ ...task, taskId: "pinned", candidate: 2 }] }));
  models.splice(1, 1);
  await host.reload();
  success(await host.submit({ operationId: "grow", pool: pool(1) }));
  await schedule();
  assert.deepEqual(host.creates.map(createdModel), []);
  assert.equal(host.state().board.tasks[0].status, "pending");
  models.push("second");
  await schedule();
  assert.deepEqual(host.creates.map(createdModel), ["second"]);
  assert.equal((await pull("second")).taskId, "pinned");
});

test("the third resident cannot claim a pinned second slot after catalog compaction", async t => {
  const { host, models, workers, schedule, pull, finish } = await fixture(t, true);
  success(await host.submit({ operationId: "warm", tasks: [{ ...task, taskId: "warm", candidate: 3 }], pool: pool(1) }));
  await finish(await pull("third"));
  host.agent().status = "running";
  success(await host.submit({ operationId: "queue", pool: [], tasks: [{ ...joint, candidate: 2 }] }));
  models.splice(1, 1);
  const result = success(await host.board({
    action: "claim_next", operationId: "retry", expectedVersion: workers()[0].workerVersion,
  }, host.agent()));
  assert.partialDeepStrictEqual(result, { claim: null });
  host.agent().status = "idle";
  await schedule();
  assert.equal(host.state().board.claims?.length, 0);
  assert.deepEqual(host.creates.map(createdModel), ["third"]);
  models.push("second");
  await schedule();
  assert.deepEqual(workers().map(worker => worker.model), ["second"]);
  assert.equal((await pull("second")).slotId, "slot-1");
});

test("a pinned third model still serves its seat after moving up to second", async t => {
  const { host, models, pull } = await fixture(t, true);
  success(await host.submit({ operationId: "queue", pool: [], tasks: [{ ...task, taskId: "parent", candidate: 3 }] }));
  models.splice(1, 1);
  success(await host.board({
    action: "resolve", resolution: "split_task", taskId: "parent", operationId: "split", expectedVersion: 1,
    tasks: [{ ...task, title: "one" }, { ...task, title: "two" }],
  }));
  for (const item of host.state().board.tasks) {
    assert.equal(item.candidate, 3);
    assert.deepEqual(item.candidateModel, { provider: "codex", model: "third" });
  }
  success(await host.submit({ operationId: "grow", pool: pool(1) }));
  assert.deepEqual(host.creates.map(createdModel), ["third"]);
  assert.equal((await pull("third")).taskId, host.state().board.tasks[1].taskId);
});

test("a waiting primary makes room for a different candidate only after 60 seconds", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { host, workers, schedule, pull } = await fixture(t);
  success(await host.submit({ operationId: "warm", pool: pool(1) }));
  Object.assign(host.agent(), { status: "idle", localWaitingOn: 1 });
  success(await host.submit({ operationId: "queue", tasks: [{ ...task, taskId: "alternate", candidate: 2 }] }));
  await schedule();
  t.mock.timers.tick(59_999);
  await schedule();
  assert.deepEqual(host.creates.map(createdModel), ["main"]);
  t.mock.timers.tick(1);
  await schedule();
  assert.deepEqual(workers().map(worker => worker.model), ["second"]);
  assert.equal((await pull("second")).taskId, "alternate");
});

for (const state of ["idle", "closed", "waiting", "protected", "background"] as const) {
  test("an obsolete " + state + " resident yields to default work only when safe", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { host, models, workers, schedule, pull, finish } = await fixture(t);
    success(await host.submit({ operationId: "warm", tasks: [{ ...task, taskId: "warm", candidate: 2 }], pool: pool(1) }));
    await finish(await pull("second"));
    const agent = host.agent();
    const protectedIds = new Set<string>();
    host.runtime["options"].getDesktopProtectedAgentIds = () => protectedIds;
    if (state === "protected") protectedIds.add(agent.id);
    if (state === "waiting") Object.assign(agent, { localWaitingOn: 1 });
    if (state === "background") Object.assign(agent, { backgroundWork: { count: 1, runningCount: 1 } });
    if (state === "closed") await host.close(agent);
    models.pop();
    success(await host.submit({ operationId: "queue", tasks: [{ ...task, taskId: "default" }] }));
    await schedule();
    if (state === "protected" || state === "background" || state === "waiting") {
      t.mock.timers.tick(state === "waiting" ? 59_999 : 65_000);
      await schedule();
      assert.deepEqual(workers().map(worker => worker.model), ["second"]);
      assert.equal(host.state().board.claims?.length, 0);
      protectedIds.clear();
      if (state === "background") Object.assign(agent, { backgroundWork: { count: 0, runningCount: 0 } });
      t.mock.timers.tick(1);
      await schedule();
    }
    assert.deepEqual(workers().map(worker => worker.model), ["main"]);
    assert.equal(host.opens.length, 0);
    assert.equal((await pull("main")).taskId, "default");
  });
}

test("non-pool auto dispatch preflights each candidate and revalidates both models during open", async t => {
  const { host } = await fixture(t);
  host.settings.swarmMode.poolEnabled = false;
  const result = success(await host.submit({
    operationId: "auto", autoDispatch: true, tasks: [{ ...task, taskId: "a" }, { ...task, taskId: "b", candidate: 2 }],
  }));
  assert.deepEqual(result.dispatches, []);
  assert.deepEqual(host.creates.map(createdModel).sort(), ["main", "second"]);
  assert.deepEqual(host.state().dispatchJobs?.map(job => job.model), ["main", "second"]);
  assert.ok(host.state().reservations.every(ticket => ticket.openedWithSwarmTools));
});

test("non-pool manual tickets encode the selected provider and model", async t => {
  const { host, advisor } = await fixture(t);
  advisor.additionalModels = [{ ...secondary, provider: "other" }];
  const modes = [{ id: "plan", label: "Plan", isUnattended: false }];
  const providers: ProviderCatalogEntry[] = ["codex", "other"].map((provider, i) => ({
    provider, label: provider, enabled: true, status: "ready", modes, defaultModeId: "plan", controls: [],
    models: [{ id: i ? "second" : "main", label: provider, thinkingOptions: [] }],
  }));
  host.runtime["options"].catalogCache = { ensureFreshDetailed: async () => ({ fresh: true, version: "0:1", providers }) };
  t.mock.method(host.paseo.providers, "waitForReady", async () => ({ entries: providers }));
  t.mock.method(host.paseo.providers, "listControls", async ({ provider }: { provider: string }) => ({
    provider: provider.split("/")[0], controls: [], options: host.root.options,
  }));
  host.settings.swarmMode.poolEnabled = false;
  const result = success(await host.submit({
    operationId: "manual", autoDispatch: false, tasks: [{ ...task, candidate: 2 }],
  }));
  assert.deepEqual(result.dispatches.map(spec => spec.createAgentParams.provider), ["other/second"]);
  assert.equal(host.state().reservations[0].targetProvider, "other");
  assert.equal(host.creates.length, 0);
  const open = (provider: string) => host.runtime.authorizeOpenBefore(host.paseo, {
    agentId: "manual-advisor", parentAgentId: host.root.id, workspaceId: host.root.workspaceId, cwd: host.root.cwd,
    purpose: "interactive", reason: "create", provider, labels: result.dispatches[0].createAgentParams.labels,
  }, { root: host.root, parent: host.root, maxDepth: 2 });
  assert.deepEqual(await open("codex"), { authorized: false, rejectReason: "TARGET_MISMATCH" });
  assert.ok((await open("other")).authorized);
});
