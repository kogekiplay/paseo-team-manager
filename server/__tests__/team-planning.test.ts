import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPlanningModelChoices, createTeamPlanningSession } from "../team-planning.ts";

const request = {
  requestId: "req", goal: "Build a new plugin", workspaceId: "ws", agentId: "agent",
  catalogVersion: "v1", maxMembers: 3, allowHighCost: false,
};
const provider = { provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt" }] };
const catalog = { catalogVersion: "v1", catalogFresh: true, providers: [provider] };
const member = { roleId: "backend", name: "开发", purpose: "API", modelKey: "m01", suggestedConcurrency: 2 };
const proposal = { format: "paseo-team-proposal", version: 1, name: "Dev", requestId: "req", members: [member] };
function session() {
  const result = createTeamPlanningSession(request, catalog);
  assert.ok(result.ok);
  return result.session;
}

test("planning choices obey provider, retirement, native, cost and placeholder restrictions", () => {
  const source = { ...catalog, providers: [
    { ...provider, enabled: false }, { ...provider, status: "loading" },
    { ...provider, models: [{ id: "<unknown>" }, { id: "auto" }, { id: "hidden", isSelectable: false }, { id: "fable" }] },
    { ...provider, provider: "antigravity", models: [
      { id: "gemini-3.8-flash" }, { id: "gemini-hydrogen" }, { id: "claude" }, { id: "gemini-pro" },
    ] },
  ] };
  assert.deepEqual(buildPlanningModelChoices(source), [{ key: "m01", provider: "antigravity", model: "gemini-pro" }]);
  assert.deepEqual(buildPlanningModelChoices(source, true).map(item => item.model), ["fable", "gemini-pro"]);
  assert.equal(createTeamPlanningSession(request, { ...catalog, catalogFresh: false }).ok, false);
  assert.equal(createTeamPlanningSession(request, { ...catalog, catalogVersion: "older" }).ok, false);
  assert.equal(createTeamPlanningSession(request, { ...catalog, providers: [] }).ok, false);
  for (const patch of [{ maxMembers: 13 }, { goal: " " }, { goal: "x".repeat(2001) }, { options: {} }]) {
    assert.equal(createTeamPlanningSession({ ...request, ...patch }, catalog).ok, false);
  }
});

test("catalog drift rechecks the exact original model even when keys are reassigned or versions reused", () => {
  const plan = session();
  const json = JSON.stringify(proposal);
  const refreshed = { ...catalog, catalogVersion: "v2", providers: [{ ...provider, models: [{ id: "other" }, { id: "gpt" }] }] };
  const saved = plan.revalidate(json, refreshed);
  assert.ok(saved.ok);
  assert.deepEqual(saved.choices, [{ key: "m01", provider: "codex", model: "gpt" }]);
  assert.equal(saved.catalogVersion, "v2");
  for (const change of [{ enabled: false }, { status: "error" }, { models: [{ id: "gpt", isSelectable: false }] },
    { models: [{ id: "other" }] }, { provider: "antigravity" }]) {
    assert.deepEqual(plan.revalidate(json, { ...catalog, providers: [{ ...provider, ...change }] }),
      { ok: false, error: "MODEL_UNAVAILABLE" });
  }
  assert.equal(plan.revalidate(json, { ...catalog, catalogFresh: false }).ok, false);
});

test("strict proposal validation rejects injection, duplicate roles, malformed replies and bytes above 32 KiB", () => {
  const plan = session();
  for (const patch of [
    { requestId: "other" }, { systemPrompt: "inject" }, { commanderRules: "inject" }, { name: "a\nb" },
    { members: [member, { ...member, roleId: "BACKEND" }] },
    { members: ["a", "b", "c", "d"].map(roleId => ({ ...member, roleId })) },
    ...[{ roleId: "../" }, { modelKey: "m99" }, { model: "gpt" }, { toolPolicy: {} }, { options: {} },
      { purpose: "a".repeat(301) }, { suggestedConcurrency: 9 }].map(extra => ({ members: [{ ...member, ...extra }] })),
  ]) {
    assert.equal(plan.revalidate(JSON.stringify({ ...proposal, ...patch }), catalog).ok, false);
  }
  assert.equal(plan.revalidate("{}", catalog).ok, false);
  assert.equal(plan.revalidate("not-json", catalog).ok, false);
  assert.deepEqual(plan.revalidate("界".repeat(12000), catalog), { ok: false, error: "PROPOSAL_TOO_LARGE" });
});
