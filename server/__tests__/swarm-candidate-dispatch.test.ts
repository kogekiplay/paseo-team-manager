import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { resolveTeamMember } from "../../shared/catalog-defaults.ts";
import type { ProviderCatalogEntry } from "../../shared/contracts.ts";
import { DEFAULT_TEAM_SETTINGS, type TeamSettingsValues } from "../../shared/settings.ts";
import {
  effectiveSwarmSeatCandidate, expandSwarmPlanInput, findResolvedPoolCandidateIndex, resolveSwarmCandidate,
} from "../../shared/swarm-plan.ts";
import { createdModel, success, swarmHost } from "./helpers/swarm-host.ts";

const roleId = "advisor";
const task = { roleId, title: "Review", goal: "Check the design" };
const joint = { ...task, taskId: "joint", claimMode: "collaborative", slots: [{}, { candidate: 2 }] };
const pool = (count: number) => [{ roleId, count }];
const secondary = { provider: "codex", model: "second", modeId: "", thinkingOptionId: "", features: {} };
const rootKey = JSON.stringify(["local", "root"]);

async function fixture(t: TestContext) {
  const models = ["main", "second"];
  const host = await swarmHost(t, { cached: models, concurrency: 4 });
  const settings: TeamSettingsValues = host.settings;
  const advisor = settings.presets[0].members.find(member => member.roleId === roleId)!;
  advisor.additionalModels = [{ ...secondary }];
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
  return { host, advisor, models, workers, schedule, pull };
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
  assert.equal(Object.hasOwn(stored, "candidate"), false);
  assert.deepEqual(saved.workerPool?.desiredByRole, { advisor: 2 });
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
  const { host, workers, schedule, pull } = await fixture(t);
  success(await host.submit({ operationId: "warm", pool: pool(2) }));
  for (const worker of workers()) host.rows.get(worker.agentId!)!.status = "idle";
  success(await host.submit({ operationId: "mix", tasks: [joint] }));
  await schedule();
  assert.deepEqual(workers().map(worker => worker.model).sort(), ["main", "second"]);
  const primary = host.state().board.claims![0];
  assert.equal(primary.slotId, "slot-1");
  const other = await pull("second");
  assert.equal(other.slotId, "slot-2");
  for (const claim of [primary, other]) {
    const actor = host.rows.get(claim.agentId)!;
    success(await host.board({
      action: "update", operationId: "done-" + claim.claimId, taskId: claim.taskId, claimId: claim.claimId,
      expectedVersion: claim.version, status: "done", evidence: "reviewed",
    }, actor));
    actor.status = "idle";
  }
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
