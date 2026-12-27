import { prepareTeamPlanningRpc, validateTeamProposalRpc } from "../contracts.ts";
import { parseSuggestedTeam, TeamPlanningRequestSchema } from "../team-planning.ts";
import type { SwarmTestKit } from "./swarm-board.test.ts";

export function testTeamPlanning(kit: SwarmTestKit) {
  const { test } = kit;
  const assert: SwarmTestKit["assert"] = kit.assert;
  const request = {
    workspaceId: "workspace", agentId: "root", catalogVersion: "v2", requestId: "plan",
    maxMembers: 3, allowHighCost: false, goal: "design an API",
  };
  const choices = [{ key: "m01", provider: "codex", model: "fixture" }];
  const member = { roleId: "backend", name: "API", purpose: "review", modelKey: "m01", suggestedConcurrency: 2 };
  const team = { format: "paseo-team-proposal", version: 1, requestId: "plan", name: "Team", members: [member] };

  test("team proposal is bounded by raw UTF-8 size, the originating request and a unique local token mapping", () => {
    const parse = (value: unknown) => parseSuggestedTeam(JSON.stringify(value), request, choices);
    assert.deepEqual(parse(team), { ok: true, team });
    assert.deepEqual(parse({ ...team, requestId: "previous" }), { ok: false, error: "REQUEST_MISMATCH" });
    assert.deepEqual(parse({ ...team, members: [{ ...member, modelKey: "m02" }] }), { ok: false, error: "UNKNOWN_MODEL_KEY" });
    assert.deepEqual(parseSuggestedTeam(JSON.stringify(team), request, [...choices, ...choices]), { ok: false, error: "UNKNOWN_MODEL_KEY" });
    assert.deepEqual(parseSuggestedTeam("界".repeat(11000), request, choices), { ok: false, error: "PROPOSAL_TOO_LARGE" });
    for (const patch of [{ commanderRules: "bad" }, { members: [member, { ...member, roleId: "Backend" }] },
      { members: Array.from({ length: 4 }, (_, index) => ({ ...member, roleId: "role" + index })) },
      ...[{ systemPrompt: "bad" }, { provider: "override" }, { options: {} }, { model: "raw" }, { modelKey: "free" },
        { suggestedConcurrency: 9 }, { purpose: "x".repeat(301) }].map(extra => ({ members: [{ ...member, ...extra }] }))]) {
      assert.deepEqual(parse({ ...team, ...patch }), { ok: false, error: "INVALID_PROPOSAL" });
    }
  });

  test("planning RPCs never let the caller replace the trusted catalog choices", () => {
    assert.equal(prepareTeamPlanningRpc.name, "team.planning_prepare");
    assert.equal(validateTeamProposalRpc.name, "team.planning_validate");
    assert.deepEqual(TeamPlanningRequestSchema.parse(request), request);
    for (const patch of [{ goal: "" }, { goal: "x".repeat(2001) }, { maxMembers: 13 }, { options: {} }]) {
      assert.equal(prepareTeamPlanningRpc.input.safeParse({ ...request, ...patch }).success, false);
    }
    const { workspaceId, agentId, requestId, catalogVersion } = request;
    const input = { workspaceId, agentId, requestId, json: JSON.stringify(team) };
    assert.equal(validateTeamProposalRpc.input.safeParse(input).success, true);
    assert.equal(validateTeamProposalRpc.input.safeParse({ ...input, choices }).success, false);
    const output = { ok: true, choices, team, catalogVersion };
    assert.deepEqual(validateTeamProposalRpc.output.parse(output), output);
    assert.equal(validateTeamProposalRpc.output.safeParse({ ...output, choices: [{ ...choices[0], key: "m02" }] }).success, false);
  });
}
