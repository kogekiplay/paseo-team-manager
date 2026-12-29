import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { z } from "zod";
import { SwarmPersistedRootStateSchema } from "../../server/swarm-store.ts";
import { swarmBoardInputSchema, swarmPlanInputSchema } from "../../server/swarm-tools.ts";
import { buildCommanderPrompt, buildSubagentRolePrompt } from "../prompt-builder.ts";
import {
  computeMemberConfigFingerprint, computeTeamSyncFingerprint, createDefaultPresets, parseTeamSettings, SETTINGS_VERSION,
} from "../settings.ts";
import { buildSwarmModeTogglePatch, resolveSwarmModeState } from "../swarm-mode.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const nowMs = 1_800_000_000_000;
const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs, dispatchStyle: "aggressive" });
const disabled = buildSwarmModeTogglePatch(opened, false);

test("inactive Swarm preserves v0.21.2 commander, backend and both preset prompt bundles", () => {
  const presets = createDefaultPresets();
  const bundleHashes = [
    "eff69b50c0ce3e05962fc7788236c26d095957afff23ef4cfe3064c929b672ff",
    "22e21f3fe14f12c56947d678a92578c480e51f962adf6211c1a2345a764ede38",
  ];
  assert.equal(presets.length, bundleHashes.length);
  const swarmContext = { active: false, roleKind: "worker", maxDepth: 2, allowLeadSpawn: true } as const;
  const options = { preset: presets[0], hostPlatform: "darwin" as const };
  const member = options.preset.members.find(item => item.roleId === "backend");
  assert.ok(member);
  const cwd = "/tmp/dev/projects/paseo-team-manager";
  assert.equal(sha256(buildSubagentRolePrompt({ ...options, member, cwd, swarmContext })),
    "e79f5e0f58ab66e9eada2b575296eff0a1d610b061a1c450106ae00efba10a67");

  for (const swarmMode of [undefined, resolveSwarmModeState(disabled, nowMs), resolveSwarmModeState(opened, opened.expiresAt!)]) {
    assert.equal(sha256(buildCommanderPrompt({ ...options, swarmMode })),
      "0b9fd6354278a11ae0f5bc33b29d76ec9e26ab40bfb91adcba719357714f9820");
    for (const [index, preset] of presets.entries()) {
      const prompts = [
        buildCommanderPrompt({ ...options, preset, swarmMode }),
        ...preset.members.map(member => buildSubagentRolePrompt({ ...options, preset, member, swarmContext })),
      ];
      assert.equal(sha256(JSON.stringify(prompts)), bundleHashes[index], preset.id);
    }
  }
});

test("settings v9 keeps v0.21.2 team and backend sync fingerprints across Swarm toggles", () => {
  assert.equal(SETTINGS_VERSION, 9);
  for (const swarmMode of [undefined, disabled, opened]) {
    const settings = parseTeamSettings({ swarmMode });
    const backend = settings.presets[0].members.find(member => member.roleId === "backend");
    assert.ok(backend);
    assert.equal(sha256(computeTeamSyncFingerprint(settings)),
      "bc4cb5cfc5f5f87872e884115d3b82d65d3cfc549a79ea6b7aa442ca735f9391");
    assert.equal(sha256(computeMemberConfigFingerprint(backend)),
      "4cd4b66b2a112c85b65c18c58a0f34680d79c391289c8d08904991ee39c92202");
  }
});

// Captured after createSwarmBoard + registerSwarmTasks on v0.21.2.
const legacyRootJson = `{
  "version": 1,
  "serverId": "local",
  "rootCommanderId": "root",
  "configGeneration": "ab42c6a49995717c",
  "runGeneration": 1,
  "board": {
    "version": 1,
    "serverId": "local",
    "rootCommanderId": "root",
    "runId": "run",
    "generation": 1,
    "status": "active",
    "revision": 1,
    "oldestAvailableRevision": 0,
    "createdAtMs": 1800000000000,
    "updatedAtMs": 1800000000000,
    "tasks": [
      {
        "taskId": "review",
        "parentTaskId": null,
        "roleId": "backend",
        "title": "Review",
        "goal": "Verify",
        "dependsOn": [],
        "writePaths": [
          "src/index.ts"
        ],
        "resources": [],
        "isolation": "inherit",
        "workspaceId": null,
        "baseRef": null,
        "allowLeadSpawn": false,
        "contractRefs": [],
        "ownerAgentId": null,
        "attempt": 1,
        "status": "pending",
        "integrationStatus": "none",
        "version": 1,
        "needsContractReview": false,
        "waitingOn": [],
        "progressNote": null,
        "createdAtMs": 1800000000000,
        "updatedAtMs": 1800000000000,
        "lastProgressAtMs": null,
        "evidence": null,
        "blocker": null,
        "previousOwnerAgentIds": [],
        "lateProposals": []
      }
    ],
    "contracts": [],
    "briefMode": "auto",
    "messages": [],
    "operationReceipts": [
      {
        "agentId": "root",
        "operationId": "plan",
        "fingerprint": "273:2028332220:2956636372",
        "revision": 1
      }
    ]
  },
  "reservations": [],
  "updatedAtMs": 1800000000000
}`;

test("v0.21.2 persisted Root round-trips without adding, changing or dropping fields", () => {
  const parsed = SwarmPersistedRootStateSchema.parse(JSON.parse(legacyRootJson));
  assert.deepEqual(parsed, JSON.parse(legacyRootJson));
  assert.equal(JSON.stringify(parsed, null, 2), legacyRootJson);
});

for (const [name, schema] of Object.entries({ swarmPlanInputSchema, swarmBoardInputSchema })) {
  for (const target of ["draft-7", "draft-2020-12"] as const) {
    test(`${name} stays inline and under 4096 UTF-8 bytes in ${target}`, () => {
      for (const io of ["input", "output"] as const) {
        const json = JSON.stringify(z.toJSONSchema(schema, { io, target }));
        const bytes = Buffer.byteLength(json);
        assert.ok(bytes < 4096, `${io} schema uses ${bytes} bytes`);
        assert.doesNotMatch(json, /\$ref|\$defs|\\[pP]\{/, io);
      }
    });
  }
}
