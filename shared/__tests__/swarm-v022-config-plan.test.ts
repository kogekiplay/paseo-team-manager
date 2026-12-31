import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import * as mini from "zod/v4-mini";
import {
  computeMemberConfigFingerprint, computeTeamSyncFingerprint, downgradeTeamSettingsV021ToV020,
  downgradeTeamSettingsV022ToV021, parseTeamSettings, SETTINGS_VERSION, teamSettingsSchema,
} from "../settings.ts";
import {
  applySwarmModePatch, buildSwarmModeTogglePatch, computeSwarmGeneration, computeSwarmPoolPolicyGeneration,
  DEFAULT_SWARM_MODE_SETTINGS, DEFAULT_SWARM_TASK_PRIORITY, MAX_SWARM_ORIGIN_TASK_POSTS,
  MAX_SWARM_PARTICIPATION_SUMMARY_CHARS, MAX_SWARM_PENDING_PROPOSALS, MAX_SWARM_RUN_WORKER_POSTS,
  MAX_SWARM_SLOT_AUTO_RETRIES, MAX_SWARM_TASK_PRIORITY, MAX_SWARM_WORKER_POST_BATCH, MIN_SWARM_TASK_PRIORITY,
  normalizeSwarmModeSettings, resolveSwarmModeState, resolveSwarmPoolPolicy, SWARM_POOL_PROTOCOL_VERSION,
  SwarmCrossProviderPolicySchema, SwarmModeSettingsSchema, SwarmModeSummarySchema, SwarmTaskClaimModeSchema,
  SwarmTaskSettlementSchema, SwarmWorkerPostingModeSchema, toSwarmModeSummary, type ResolvedSwarmPoolPolicy,
} from "../swarm-mode.ts";
import {
  expandSwarmPlanInput, serializeSwarmPlanRequest, SwarmCollaborativeSlotInputSchema, SwarmPlanRequestSchema,
  SwarmPoolTargetSchema, type SwarmPlanInput, type SwarmPlanTaskSpec,
} from "../swarm-plan.ts";

const nowMs = 1_800_000_000_000;
const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs, dispatchStyle: "aggressive" });
const defaults: ResolvedSwarmPoolPolicy = {
  poolEnabled: true, workerPosting: "scoped", crossProviderPolicy: "verified", maxWorkerPosts: 16,
  maxPostingDepth: 2, maxParticipants: 8, idleRetireMs: 300_000, maxConsecutiveClaims: 8,
};
const overrides: ResolvedSwarmPoolPolicy = {
  poolEnabled: false, workerPosting: "off", crossProviderPolicy: "same-provider", maxWorkerPosts: 0,
  maxPostingDepth: 0, maxParticipants: 2, idleRetireMs: 30_000, maxConsecutiveClaims: 1,
};

test("v10 leaves legacy preferences absent and resolves the pool protocol and quotas independently", () => {
  assert.equal(SETTINGS_VERSION, 10);
  assert.equal(SWARM_POOL_PROTOCOL_VERSION, 1);
  assert.deepEqual(SwarmWorkerPostingModeSchema.options, ["off", "propose", "scoped"]);
  assert.deepEqual(SwarmCrossProviderPolicySchema.options, ["same-provider", "verified", "approved-profiles"]);
  assert.deepEqual(SwarmTaskClaimModeSchema.options, ["exclusive", "collaborative"]);
  assert.deepEqual(SwarmTaskSettlementSchema.options, ["all", "quorum", "review"]);
  assert.deepEqual([MIN_SWARM_TASK_PRIORITY, DEFAULT_SWARM_TASK_PRIORITY, MAX_SWARM_TASK_PRIORITY], [0, 5, 9]);
  assert.deepEqual([
    MAX_SWARM_WORKER_POST_BATCH, MAX_SWARM_ORIGIN_TASK_POSTS, MAX_SWARM_RUN_WORKER_POSTS,
    MAX_SWARM_PENDING_PROPOSALS, MAX_SWARM_SLOT_AUTO_RETRIES, MAX_SWARM_PARTICIPATION_SUMMARY_CHARS,
  ], [4, 8, 128, 32, 2, 300]);
  assert.equal(parseTeamSettings({}).swarmMode, undefined);
  for (const mode of [DEFAULT_SWARM_MODE_SETTINGS, SwarmModeSettingsSchema.parse({}), normalizeSwarmModeSettings({}),
    parseTeamSettings({ swarmMode: opened }).swarmMode!, resolveSwarmModeState(opened, nowMs).configured]) {
    for (const key of Object.keys(defaults)) assert.equal(Object.hasOwn(mode, key), false, key);
    assert.deepEqual(resolveSwarmPoolPolicy(mode), defaults);
  }
  assert.deepEqual(resolveSwarmPoolPolicy(), defaults);
  assert.deepEqual(resolveSwarmPoolPolicy(null), defaults);
});

test("wire parsing rejects malformed preferences while tolerant reads recover individual fields", () => {
  const maximums: ResolvedSwarmPoolPolicy = {
    poolEnabled: true, workerPosting: "propose", crossProviderPolicy: "approved-profiles", maxWorkerPosts: 128,
    maxPostingDepth: 4, maxParticipants: 8, idleRetireMs: 3_600_000, maxConsecutiveClaims: 32,
  };
  for (const policy of [overrides, defaults, maximums]) {
    const swarmMode = { ...opened, ...policy };
    assert.deepEqual(parseTeamSettings({ swarmMode }).swarmMode, swarmMode);
    assert.deepEqual(normalizeSwarmModeSettings(swarmMode), swarmMode);
    assert.deepEqual(resolveSwarmPoolPolicy(swarmMode), policy);
  }
  const invalid = {
    poolEnabled: [0, "true"], workerPosting: ["SCOPED", true], crossProviderPolicy: ["auto", "Verified"],
    maxWorkerPosts: [-1, 129], maxPostingDepth: [-1, 5], maxParticipants: [1, 9],
    idleRetireMs: [29_999, 3_600_001], maxConsecutiveClaims: [0, 33],
  };
  for (const key of Object.keys(invalid) as (keyof typeof invalid)[]) {
    for (const value of [...invalid[key], null, 2.5, "2", NaN, Infinity, {}]) {
      const swarmMode = { ...opened, ...overrides, [key]: value };
      assert.equal(teamSettingsSchema.safeParse({ swarmMode }).success, false, key);
      assert.deepEqual(normalizeSwarmModeSettings(swarmMode), { ...opened, ...overrides, [key]: defaults[key] });
    }
  }
});

test("pool-only edits preserve activation, inferred expiry, explicit opt-outs and the strict v0.20 summary", () => {
  const closed = buildSwarmModeTogglePatch(opened, false, overrides);
  assert.deepEqual(resolveSwarmPoolPolicy(closed), overrides);
  assert.deepEqual(buildSwarmModeTogglePatch(closed, true, { nowMs }), { ...opened, ...overrides });
  for (const mode of [
    opened, { ...opened, expiresAt: null }, buildSwarmModeTogglePatch(opened, false),
    buildSwarmModeTogglePatch(opened, true, { nowMs, durationHours: null, autoDispatch: false, peerWake: false }),
    buildSwarmModeTogglePatch(opened, true, { nowMs, fixedExpiresAt: nowMs + 1 }),
  ]) {
    for (const at of [nowMs, opened.expiresAt! + 1]) {
      const edited = applySwarmModePatch(mode, overrides, at);
      assert.deepEqual(edited, { ...mode, ...overrides });
      const state = { ...resolveSwarmModeState(edited, at), futurePrivateField: true };
      const summary = toSwarmModeSummary(state);
      assert.deepEqual(summary, toSwarmModeSummary(resolveSwarmModeState(mode, at)));
      assert.deepEqual(SwarmModeSummarySchema.parse(summary), summary);
      assert.equal(SwarmModeSummarySchema.safeParse({ ...summary, ...overrides }).success, false);
    }
  }
});

test("each pool setting changes only the independent pool generation", () => {
  const baseline = computeSwarmPoolPolicyGeneration();
  assert.match(baseline, /^[a-f0-9]{16}$/);
  assert.equal(computeSwarmPoolPolicyGeneration(null), baseline);
  assert.equal(computeSwarmPoolPolicyGeneration({ ...opened, ...defaults }), baseline);
  assert.equal(computeSwarmPoolPolicyGeneration({ ...opened, peerWake: false, targetConcurrency: 128 }), baseline);
  const reversed = Object.fromEntries(Object.entries(overrides).reverse());
  assert.equal(computeSwarmPoolPolicyGeneration({ ...opened, ...reversed }),
    computeSwarmPoolPolicyGeneration({ ...opened, ...overrides }));
  const before = parseTeamSettings({ swarmMode: opened });
  const context = { presetId: "default-fullstack", teamSyncFingerprint: "fixture", catalogVersion: null };
  const generation = computeSwarmGeneration({ ...resolveSwarmModeState(opened, nowMs), ...context });
  const seen = new Set([baseline]);
  for (const [key, value] of Object.entries(overrides)) {
    const swarmMode = { ...opened, [key]: value };
    const after = parseTeamSettings({ swarmMode });
    seen.add(computeSwarmPoolPolicyGeneration(after.swarmMode));
    assert.equal(computeSwarmGeneration({ ...resolveSwarmModeState(swarmMode, nowMs), ...context }), generation);
    assert.equal(computeTeamSyncFingerprint(after), computeTeamSyncFingerprint(before));
    assert.equal(computeMemberConfigFingerprint(after.presets[0].members[0]),
      computeMemberConfigFingerprint(before.presets[0].members[0]));
  }
  assert.equal(seen.size, 9);
});

test("v0.22 downgrade strips only pool fields, preserves v0.21 and accepts both raw and wrapped v9", () => {
  const legacy = { ...opened, enforceSwarmDispatch: false, futureOption: 123 };
  const values = { swarmMode: legacy, workerPosting: "other", presets: [{ id: "keep" }] };
  const updated = { ...values, swarmMode: Object.freeze({ ...legacy, ...overrides }) };
  assert.deepEqual(downgradeTeamSettingsV022ToV021(updated), values);
  const raw = { version: 9, values: updated, extra: 1 };
  const downgraded = downgradeTeamSettingsV022ToV021(raw);
  assert.deepEqual(downgraded, { ...raw, values });
  assert.equal(downgradeTeamSettingsV022ToV021(downgraded), downgraded);
  assert.deepEqual(downgradeTeamSettingsV021ToV020(downgraded), downgradeTeamSettingsV021ToV020({ ...raw, values }));
  for (const input of [null, [], 0, { swarmMode: null }, { version: 9, values }, { version: 8, values: updated }]) {
    assert.equal(downgradeTeamSettingsV022ToV021(input), input);
  }
});

const task = { roleId: "backend", title: "Review", goal: "Collect evidence" };
const collaboration = { ...task, claimMode: "collaborative" } as const;
const pool = [{ roleId: "backend", count: 128 }, { roleId: "qa", count: 0 }];
const fanout = { roleId: "qa", count: 2, titlePrefix: "Review", goalTemplate: "Check {scope}", targets: ["A", "B"] };
const request = { operationId: "plan" };

test("absolute pool targets support pool-only updates, explicit tasks, enqueue-only batches and legacy fanout", () => {
  const max = Array.from({ length: 32 }, (_, index) => ({ roleId: "r" + index, count: 1 }));
  for (const plan of [
    { pool, expectedVersion: 0 }, { pool: max, expectedVersion: Number.MAX_SAFE_INTEGER },
    { tasks: [task], pool: [] }, { tasks: [task], pool }, { fanout, pool }, { tasks: [task] }, { fanout },
  ]) {
    const input = { ...request, ...plan };
    assert.deepEqual(SwarmPlanRequestSchema.parse(input), input);
  }
  assert.deepEqual(expandSwarmPlanInput({ pool, expectedVersion: 1 }), []);
  assert.deepEqual(expandSwarmPlanInput({ pool: [], tasks: [task] }), expandSwarmPlanInput({ tasks: [task] }));
  assert.deepEqual(SwarmPoolTargetSchema.parse({ roleId: " qa ", count: 0 }), pool[1]);
  for (const input of [
    {}, { pool: [] }, { pool, tasks: [] }, { pool, tasks: [task], fanout }, { pool, unknown: true },
    { fanout: { ...fanout, priority: 2 } }, { fanout: { ...fanout, count: 1 } },
    { pool: [{ ...pool[0], agentId: "untrusted" }] }, { pool: [{ roleId: "bad role", count: 1 }] },
    { pool: [{ roleId: "sk-example", count: 1 }] }, { pool: [...max, pool[0]] },
    { pool: [...pool, { roleId: " QA ", count: 1 }] },
  ]) {
    assert.equal(SwarmPlanRequestSchema.safeParse({ ...request, ...input }).success, false);
  }
  for (const value of [-1, 1.5, "1", null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    for (const input of [{ pool, expectedVersion: value }, { pool: [{ roleId: "qa", count: value }] }]) {
      assert.equal(SwarmPlanRequestSchema.safeParse({ ...request, ...input }).success, false);
      assert.throws(() => expandSwarmPlanInput(input as SwarmPlanInput));
    }
  }
  assert.throws(() => expandSwarmPlanInput({ pool: [...pool, pool[0]] }));
  assert.equal(SwarmPoolTargetSchema.safeParse({ roleId: "qa", count: 129 }).success, false);
});

test("collaboration preserves task options, slot order, read-only boundaries and per-slot worktree paths", () => {
  const review = {
    ...collaboration, writePaths: [], claimScopes: [], priority: 0, maxParticipants: 2, settlement: "review",
    slots: [{ roleId: " qa ", goal: "  Review QA  " }, { goal: "Review API", writePaths: [] }],
  } as const;
  const worktree = {
    ...collaboration, isolation: "worktree", priority: 9, settlement: "quorum", quorum: 1,
    writePaths: ["src"], claimScopes: ["tools"], slots: [{ writePaths: ["./src//a.ts"] }, { writePaths: ["src/a.ts"] }],
  } as const;
  for (const spec of [
    { ...task, priority: 5, claimMode: "exclusive" }, collaboration, review, worktree,
    { ...collaboration, maxParticipants: 8, slots: Array(8).fill({}), settlement: "all" },
    { ...collaboration, maxParticipants: 8, settlement: "quorum", quorum: 8 },
  ] as const) {
    const parsed = SwarmPlanRequestSchema.parse({ ...request, pool, tasks: [spec] }).tasks![0];
    const [result] = expandSwarmPlanInput({ tasks: [spec] });
    assert.deepEqual(result, expandSwarmPlanInput({ tasks: [parsed] })[0]);
    const { claimScopes, ...fields } = parsed;
    assert.partialDeepStrictEqual(result, fields);
    assert.deepEqual(result.claimScopes, claimScopes?.length ? claimScopes : undefined);
  }
  const [result] = expandSwarmPlanInput({ tasks: [review] });
  assert.equal(Object.hasOwn(result, "claimScopes"), false);
  assert.deepEqual(result.slots, [{ roleId: "qa", goal: "Review QA" }, { goal: "Review API", writePaths: [] }]);
  const [isolated] = expandSwarmPlanInput({ tasks: [worktree] });
  assert.deepEqual(isolated.slots, [{ writePaths: ["src/a.ts"] }, { writePaths: ["src/a.ts"] }]);
  assert.deepEqual(isolated.claimScopes, ["tools"]);
  assert.notEqual(serializeSwarmPlanRequest({ tasks: [result] }), serializeSwarmPlanRequest({ tasks: [isolated] }));
});

function rejectTask(spec: object, message?: RegExp) {
  const result = SwarmPlanRequestSchema.safeParse({ ...request, tasks: [spec] });
  assert.ok(!result.success, JSON.stringify(spec));
  const expand = () => expandSwarmPlanInput({ tasks: [spec as SwarmPlanTaskSpec] });
  if (message) {
    assert.match(result.error.message, message);
    assert.throws(expand, message);
  } else {
    assert.throws(expand);
  }
}

test("2A rejects every same-workspace write channel even for disjoint slots and explicit empty claim scopes", () => {
  for (const isolation of [undefined, "inherit"]) {
    for (const changes of [
      { writePaths: ["src"] }, { claimScopes: ["src"] }, { slots: [{}, { writePaths: ["src"] }] },
      { claimScopes: [], slots: [{ writePaths: ["a.ts"] }, { writePaths: ["b.ts"] }] },
    ]) {
      rejectTask({ ...collaboration, isolation, ...changes }, /Collaborative writes require isolated worktrees/);
    }
  }
  for (const pinned of [{ existingWorkspaceId: "tree" }, { branchName: "shared-branch" }]) {
    rejectTask({ ...collaboration, isolation: "worktree", writePaths: ["src"], ...pinned }, /distinct checkout/);
  }
});

test("exclusive and collaborative tasks validate participant counts, quorum, settlement and priority", () => {
  for (const claimMode of [undefined, "exclusive"]) {
    for (const changes of [{ maxParticipants: 2 }, { slots: [{}, {}] }, { quorum: 1 }, { settlement: "all" }]) {
      rejectTask({ ...task, claimMode, ...changes }, /require claimMode collaborative/);
    }
    rejectTask({ ...task, claimMode, claimScopes: [] });
  }
  for (const changes of [
    { priority: 10 }, { priority: -1 }, { priority: 1.1 }, { claimMode: "shared" }, { settlement: "auto" },
    { maxParticipants: 1 }, { maxParticipants: 9 }, { maxParticipants: 2.5 },
    { slots: [{}] }, { slots: Array(9).fill({}) }, { slots: [{}, {}], maxParticipants: 3 },
    { settlement: "quorum" }, { quorum: 0 }, { quorum: 1.1 }, { quorum: 9 },
    { settlement: "quorum", maxParticipants: 2, quorum: 3 }, { settlement: "quorum", slots: [{}, {}], quorum: 3 },
  ]) rejectTask({ ...collaboration, ...changes });
});

test("compact nested strings retain path, URL userinfo, secret, role, ID and handoff checks", () => {
  const url = "https://Fixture User@example.test/a";
  for (const slot of [
    { roleId: "bad role" }, { roleId: "x".repeat(49) }, { agentId: "other" }, { goal: " " },
    { goal: url }, { goal: "sk-example" }, { goal: "x".repeat(4097) }, { writePaths: Array(65).fill("src") },
    ...["../a", "/tmp/file", "C:\\file", "a\u0000b", url, "sk-example", "a".repeat(1025)].map(path => ({ writePaths: [path] })),
  ]) {
    assert.equal(SwarmCollaborativeSlotInputSchema.safeParse(slot).success, false);
    rejectTask({ ...collaboration, isolation: "worktree", slots: [slot, {}] });
  }
  const valid = { ...request, tasks: [{ ...task, acceptance: ["  check\tAPI  "], claimScopes: ["./src", "src"] }] };
  const parsed = SwarmPlanRequestSchema.parse(valid).tasks![0];
  assert.deepEqual(parsed.acceptance, ["check\tAPI"]);
  assert.deepEqual(parsed.claimScopes, ["src"]);
  for (const changes of [
    { goal: url }, { title: "x".repeat(1501) }, { taskId: "a b" }, { resources: [url] }, { decisions: ["\u000btrim"] },
    { acceptance: ["bad\u202etext"] }, { acceptance: [url] }, { claimScopes: ["src/**"] }, { writePaths: ["x".repeat(1025)] },
  ]) assert.equal(SwarmPlanRequestSchema.safeParse({ ...request, tasks: [{ ...task, ...changes }] }).success, false);
});

test("the flat strict plan fits full and mini Zod in both drafts, I/O directions and round trips", () => {
  for (const target of ["draft-7", "draft-2020-12"] as const) {
    for (const io of ["input", "output"] as const) {
      const draft = z.toJSONSchema(SwarmPlanRequestSchema, { target, io });
      for (const schema of [
        draft, mini.toJSONSchema(SwarmPlanRequestSchema, { target, io }), z.toJSONSchema(z.fromJSONSchema(draft), { io }),
      ]) {
        const json = JSON.stringify(schema);
        assert.equal(schema.type, "object");
        assert.equal(schema.additionalProperties, false);
        assert.equal(schema.anyOf, undefined);
        assert.equal(schema.oneOf, undefined);
        assert.doesNotMatch(json, /\$ref|\$defs|\\[pP]\{/);
        assert.ok(Buffer.byteLength(json) < 4096, target + " " + io + " " + Buffer.byteLength(json));
      }
    }
  }
});
