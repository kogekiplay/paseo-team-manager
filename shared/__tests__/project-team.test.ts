import {
  buildProjectTeamFile, parseProjectTeamFile, ProjectTeamFileV1Schema, projectTeamRelativePath, serializeProjectTeamFile,
} from "../project-team.ts";
import { exportProjectTeamRpc, listProjectTeamsRpc, previewProjectTeamRpc } from "../contracts.ts";
import { TeamPresetSchema } from "../settings.ts";
import type { SwarmTestKit } from "./swarm-board.test.ts";

export function testProjectTeam(kit: SwarmTestKit) {
  const { test } = kit;
  const assert: SwarmTestKit["assert"] = kit.assert;
  const member = { roleId: "backend", name: "后端", maxConcurrency: 2 };
  const file = { format: "paseo-team-manager", version: 1, name: "Team", members: [member] };
  const digest = "a".repeat(64);
  const workspaceId = "ws";

  test("untrusted project team DTO rejects privilege, prototype, model and prompt overrides at every depth", () => {
    assert.deepEqual(ProjectTeamFileV1Schema.parse(file), file);
    for (const field of ["commanderRules", "commanderNoDirectEdit", "systemPrompt", "rolePrompt", "instructions",
      "mcpServers", "modeId", "model", "provider", "additionalModels", "features", "toolPolicy", "permissions",
      "options", "desktopQA", "swarmMode", "__proto__", "constructor", "prototype"]) {
      const extra = { [field]: "untrusted" };
      const modelHint = { provider: "codex", model: "example", ...extra };
      const nested = field === "model" || field === "provider" ? [] : [{ ...file, members: [{ ...member, modelHint }] }];
      for (const data of [{ ...file, ...extra }, { ...file, members: [{ ...member, ...extra }] }, ...nested]) {
        assert.equal(parseProjectTeamFile(JSON.stringify(data)).ok, false, field);
      }
    }
    for (const patch of [{ name: "bad\nname" }, { name: "\u202eevil" }, { members: [] },
      { members: [member, { ...member, roleId: "Backend" }] }, { members: [{ ...member, maxConcurrency: 129 }] }]) {
      assert.equal(ProjectTeamFileV1Schema.safeParse({ ...file, ...patch }).success, false);
    }
    assert.deepEqual(parseProjectTeamFile("测".repeat(23000)), { ok: false, error: "FILE_TOO_LARGE" });
  });

  test("copying export uses the portable allowlist and model hints require a verified local choice", () => {
    const preset = TeamPresetSchema.parse({
      id: "local", name: file.name, commanderExtraInstructions: "private",
      members: [{ ...member, id: "one", provider: "codex", model: "verified", rolePrompt: "private", features: { private: true } }],
    });
    assert.deepEqual(JSON.parse(serializeProjectTeamFile(preset)), file);
    assert.deepEqual(buildProjectTeamFile(preset, true), file);
    const json = serializeProjectTeamFile(preset, true, (provider, model) => provider === "codex" && model === "verified");
    assert.equal(json.includes("private"), false);
    assert.deepEqual(JSON.parse(json).members[0].modelHint, { provider: "codex", model: "verified" });
    assert.equal(parseProjectTeamFile(json).ok, true);
  });

  test("project RPCs bind an opaque file ID and digest, require explicit overwrite, and accept no caller paths", () => {
    assert.equal(listProjectTeamsRpc.name, "team.project_teams_list");
    assert.equal(previewProjectTeamRpc.name, "team.project_team_preview");
    assert.equal(exportProjectTeamRpc.name, "team.project_team_export");
    assert.equal(listProjectTeamsRpc.input.safeParse({ workspaceId, cwd: "/Users" }).success, false);
    const preview = { workspaceId, fileId: digest, expectedDigest: digest };
    assert.deepEqual(previewProjectTeamRpc.input.parse(preview), preview);
    assert.equal(previewProjectTeamRpc.input.safeParse({ ...preview, fileId: "../team" }).success, false);
    const create = { workspaceId, presetId: "local", slug: "api-team" };
    assert.deepEqual(exportProjectTeamRpc.input.parse(create), create);
    const reviewed = { ...create, expectedContentDigest: digest };
    assert.deepEqual(exportProjectTeamRpc.input.parse(reviewed), reviewed);
    for (const value of [digest.slice(1), digest + "0", "g".repeat(64)]) {
      assert.equal(exportProjectTeamRpc.input.safeParse({ ...create, expectedContentDigest: value }).success, false);
    }
    assert.equal(projectTeamRelativePath(create.slug), ".agents/teams/api-team.team.json");
    for (const patch of [{ slug: "../private" }, { slug: "con" }, { expectedDigest: digest },
      { confirmOverwrite: true }, { expectedDigest: "bad", confirmOverwrite: true }]) {
      assert.equal(exportProjectTeamRpc.input.safeParse({ ...create, ...patch }).success, false);
    }
    assert.equal(exportProjectTeamRpc.input.safeParse({ ...create, expectedDigest: digest, confirmOverwrite: true }).success, true);
  });
}
