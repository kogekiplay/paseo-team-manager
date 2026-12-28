import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { z } from "zod";
import { swarmDispatchGenerations } from "../../server/swarm-dispatch.ts";
import { swarmBoardInputSchema, swarmPlanInputSchema } from "../../server/swarm-tools.ts";
import { resolveTeamMember } from "../catalog-defaults.ts";
import { previewCommanderPromptOutputSchema, workspaceTeamStateOutputSchema } from "../contracts.ts";
import {
  buildCommanderPrompt, buildSubagentRolePrompt, formatSwarmDispatchStyleGuidance, formatSwarmModeInstructions,
} from "../prompt-builder.ts";
import {
  computeMemberConfigFingerprint, computeTeamSyncFingerprint, createDefaultPresets, downgradeTeamSettingsV019ToV018,
  downgradeTeamSettingsV020ToV019, downgradeTeamSettingsV021ToV020, parseTeamSettings, SETTINGS_VERSION, teamSettingsSchema,
} from "../settings.ts";
import { selectSwarmManagedArchivePlan } from "../subagent-hygiene.ts";
import {
  claimSwarmTask, createSwarmBoard, MAX_SWARM_PLAN_OPERATION_DIGESTS, MAX_SWARM_SNAPSHOT_BYTES, MAX_SWARM_TASKS,
  parseSwarmBoardSnapshot, registerSwarmTasks, serializeSwarmBoardSnapshot, updateSwarmTask, type SwarmBoardError,
} from "../swarm-board.ts";
import {
  computeSwarmAuthoritativeCapacity, reserveSwarmSlots, SwarmReservationSchema, type SwarmCapacityAgent,
} from "../swarm-capacity.ts";
import {
  applySwarmModePatch, buildSwarmModeTogglePatch, DEFAULT_SWARM_DISPATCH_STYLE, MAX_SWARM_DATE_MS,
  normalizeSwarmModeSettings, resolveSwarmModeState, SWARM_DISPATCH_STYLES, SwarmModeSettingsSchema,
  SwarmModeSummarySchema, toSwarmModeSummary,
} from "../swarm-mode.ts";
import {
  analyzeSwarmBatchConflicts, buildSwarmNativeDispatchSpec, DEFAULT_LEAD_MAX_HELPERS, expandSwarmPlanInput,
  hasSwarmBatchConflict, MAX_SWARM_PLAN_BATCH, serializeSwarmPlanRequest, type SwarmPlanTaskSpec,
} from "../swarm-plan.ts";
import { computeSwarmWakeRoutes, SWARM_DOORBELL_LIMITS } from "../swarm-routing.ts";
import {
  initialSwarmDeliveryState, MAX_SWARM_RUNTIME_PRIVATE_BYTES, MAX_SWARM_WAKE_ATTEMPTS,
  pruneSwarmRuntimePrivateState, SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES, swarmDeliveryKey,
  SwarmDispatchJobSchema, SwarmRuntimePrivateStateSchema, V020_MAX_SWARM_PLAN_BATCH,
  V020_MAX_SWARM_RUNTIME_PRIVATE_BYTES, V020_MAX_SWARM_WAKE_ATTEMPTS,
} from "../swarm-runtime-state.ts";
import { resolveSwarmCapabilities, type SwarmRunMember } from "../swarm-scope.ts";
import { evaluateSwarmWatchdog } from "../swarm-watchdog.ts";

const presets = createDefaultPresets();
const [preset] = presets;
const backend = preset.members.find(member => member.roleId === "backend")!;
const resolved = resolveTeamMember({ ...backend, provider: "codex", model: "model" }, []);
const nowMs = 1_800_000_000_000;
const cwd = "/tmp/dev/projects/paseo-team-manager";
const opened = buildSwarmModeTogglePatch(undefined, true, {
  nowMs, dispatchStyle: "aggressive", concurrencyMode: "target", targetConcurrency: 128,
});
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const bytes = (data: unknown) => Buffer.byteLength(JSON.stringify(data));

test("v9 keeps dispatchStyle optional, validates it on the wire and preserves every window on edits", () => {
  assert.equal(SETTINGS_VERSION, 9);
  assert.deepEqual(SWARM_DISPATCH_STYLES, ["balanced", "aggressive"]);
  assert.equal(DEFAULT_SWARM_DISPATCH_STYLE, "balanced");
  const legacy = SwarmModeSettingsSchema.parse({});
  assert.ok(!Object.hasOwn(legacy, "dispatchStyle"));
  assert.ok(!Object.hasOwn(normalizeSwarmModeSettings(legacy), "dispatchStyle"));
  assert.equal(resolveSwarmModeState(legacy).dispatchStyle, "balanced");
  for (const dispatchStyle of [null, "", 1, true, "Aggressive", "other", {}]) {
    const swarmMode = { ...opened, dispatchStyle };
    assert.equal(teamSettingsSchema.safeParse({ swarmMode }).success, false);
    assert.deepEqual(normalizeSwarmModeSettings(swarmMode), { ...opened, dispatchStyle: "balanced" });
  }
  const fixed = buildSwarmModeTogglePatch(opened, true, { nowMs, fixedExpiresAt: nowMs + 1 });
  const manual = buildSwarmModeTogglePatch(opened, true, { nowMs, durationHours: null });
  const closed = buildSwarmModeTogglePatch(opened, false);
  const reopened = buildSwarmModeTogglePatch(closed, true, { nowMs });
  assert.deepEqual(reopened, opened);
  assert.equal(buildSwarmModeTogglePatch(opened, false, { dispatchStyle: "balanced" }).dispatchStyle, "balanced");
  for (const mode of [opened, fixed, manual, closed, { ...fixed, expiresAt: null }, { ...opened, expiresAt: null }]) {
    for (const at of [nowMs, nowMs + 1, opened.expiresAt!, opened.expiresAt! + 1]) {
      const changed = applySwarmModePatch(mode, { dispatchStyle: "balanced" }, at);
      assert.deepEqual(changed, { ...mode, dispatchStyle: "balanced" });
      const before = resolveSwarmModeState(mode, at);
      const after = resolveSwarmModeState(changed, at);
      assert.equal(before.dispatchStyle, "aggressive");
      assert.equal(after.dispatchStyle, "balanced");
      assert.deepEqual(toSwarmModeSummary(after), toSwarmModeSummary(before));
      assert.equal(Object.hasOwn(toSwarmModeSummary(after), "dispatchStyle"), false);
    }
  }
});

test("both styles preserve current and legacy generations for all nine switch pairs and both sync fingerprints", () => {
  const generation = [
    ["a70231b0ca3debbc", "35d233b12cfc0d3d"],
    ["d3deaf2377a0cd33", "ab42c6a49995717c"],
  ];
  const context = { presetId: "default-fullstack", teamSyncFingerprint: "fixture", catalogVersion: null };
  const base = parseTeamSettings({});
  for (const autoDispatch of [undefined, false, true]) {
    for (const peerWake of [undefined, false, true]) {
      const configured = SwarmModeSettingsSchema.parse({
        enabled: true, activatedAt: 123, durationHours: null, autoDispatch, peerWake,
      });
      const current = generation[Number(autoDispatch ?? true)][Number(peerWake ?? true)];
      const legacy = generation[Number(!!autoDispatch)][Number(!!peerWake)];
      for (const dispatchStyle of SWARM_DISPATCH_STYLES) {
        const swarmMode = applySwarmModePatch(configured, { dispatchStyle }, 124);
        const state = resolveSwarmModeState(swarmMode, 125);
        assert.deepEqual(swarmDispatchGenerations({ ...state, ...context }, state.configured), {
          configGeneration: current,
          ...((autoDispatch === undefined || peerWake === undefined) && { legacyDefaultGeneration: legacy }),
        });
        const settings = parseTeamSettings({ swarmMode });
        assert.equal(computeTeamSyncFingerprint(settings), computeTeamSyncFingerprint(base));
        assert.equal(computeMemberConfigFingerprint(settings.presets[0].members[0]),
          computeMemberConfigFingerprint(base.presets[0].members[0]));
      }
    }
  }
});

test("021 → 020 → 019 → 018 strips only each version's own fields from values and v9 envelopes", () => {
  const old = { enabled: true, extra: 1, maxDepth: 2 };
  const v019 = { ...old, autoDispatch: false, peerWake: true, fixedExpiresAt: 123 };
  const v020 = { ...v019, enforceSwarmDispatch: false };
  const v021 = { ...v020, dispatchStyle: "aggressive" };
  for (const envelope of [true, false]) {
    const wrap = (swarmMode: object) => {
      const values = { swarmMode, dispatchStyle: "outside", presets };
      return envelope ? { version: 9, values, revision: 7, extra: true } : values;
    };
    const original = wrap(v021);
    const copy = structuredClone(original);
    const result = downgradeTeamSettingsV021ToV020(original);
    assert.deepEqual(result, wrap(v020));
    assert.equal(downgradeTeamSettingsV021ToV020(result), result);
    const prior = downgradeTeamSettingsV020ToV019(result);
    assert.deepEqual(prior, wrap(v019));
    assert.deepEqual(downgradeTeamSettingsV019ToV018(prior), wrap(old));
    assert.deepEqual(original, copy);
  }
  for (const raw of [undefined, null, 1, [], {}, { swarmMode: null }, { version: 9, values: {} }]) {
    assert.equal(downgradeTeamSettingsV021ToV020(raw), raw);
  }
});

test("dispatch style travels on the two RPC envelopes while the strict v0.20 summary remains readable", () => {
  const swarmMode = toSwarmModeSummary(resolveSwarmModeState(opened, nowMs));
  assert.deepEqual(SwarmModeSummarySchema.parse(swarmMode), swarmMode);
  assert.equal(SwarmModeSummarySchema.safeParse({ ...swarmMode, dispatchStyle: "aggressive" }).success, false);
  const workspace = {
    workspaceId: "ws", cwd, homeDir: "/tmp", effectiveEnabled: true, decisionSource: "global-default",
    excludedByDirectory: null, activePresetId: preset.id, activePreset: preset, resolvedMembers: [], agents: [], swarmMode,
  };
  const preview = { presetId: preset.id, commanderPrompt: "", rolePrompt: null, resolvedMembers: [], swarmMode };
  for (const [schema, data] of [
    [workspaceTeamStateOutputSchema, workspace], [previewCommanderPromptOutputSchema, preview],
  ] as const) {
    assert.ok(!Object.hasOwn(schema.parse(data), "swarmDispatchStyle"));
    for (const swarmDispatchStyle of SWARM_DISPATCH_STYLES) {
      assert.equal(schema.parse({ ...data, swarmDispatchStyle }).swarmDispatchStyle, swarmDispatchStyle);
    }
    assert.equal(schema.safeParse({ ...data, swarmDispatchStyle: "invalid" }).success, false);
    for (const io of ["input", "output"] as const) {
      for (const target of ["draft-7", "draft-2020-12"] as const) {
        assert.doesNotMatch(JSON.stringify(z.toJSONSchema(schema, { io, target })), /\$ref|\$defs|\\[pP]\{/);
      }
    }
  }
});

test("omitted, disabled, exactly expired and past windows preserve both bundles and every role on four hosts", () => {
  const hashes = [
    "eff69b50c0ce3e05962fc7788236c26d095957afff23ef4cfe3064c929b672ff",
    "22e21f3fe14f12c56947d678a92578c480e51f962adf6211c1a2345a764ede38",
  ];
  const inactive = [
    resolveSwarmModeState(buildSwarmModeTogglePatch(opened, false), nowMs),
    resolveSwarmModeState(opened, opened.expiresAt!),
    resolveSwarmModeState(opened, opened.expiresAt! + 1),
  ];
  for (const hostPlatform of ["darwin", "linux", "win32", "other"] as const) {
    for (const [index, preset] of presets.entries()) {
      const options = { preset, hostPlatform };
      const commander = buildCommanderPrompt(options);
      const roles = preset.members.map(member => buildSubagentRolePrompt({ ...options, member }));
      if (hostPlatform === "darwin") {
        assert.equal(sha256(JSON.stringify([commander, ...roles])), hashes[index]);
        if (index === 0) {
          assert.equal(sha256(commander), "0b9fd6354278a11ae0f5bc33b29d76ec9e26ab40bfb91adcba719357714f9820");
          assert.equal(sha256(buildSubagentRolePrompt({ ...options, member: backend, cwd })),
            "e79f5e0f58ab66e9eada2b575296eff0a1d610b061a1c450106ae00efba10a67");
        }
      }
      for (const swarmMode of inactive) {
        assert.equal(buildCommanderPrompt({ ...options, swarmMode }), commander);
        assert.equal(formatSwarmDispatchStyleGuidance(swarmMode), "");
        assert.equal(formatSwarmModeInstructions(swarmMode), "");
        for (const roleKind of ["worker", "helper", "lead"] as const) {
          const swarmContext = { ...swarmMode, roleKind, allowLeadSpawn: true };
          for (const [i, member] of preset.members.entries()) {
            assert.equal(buildSubagentRolePrompt({ ...options, member, swarmContext }), roles[i]);
          }
        }
      }
    }
  }
});

test("Commander and roster share verified scope, style and depth rules and defer an unknown pool", () => {
  const verified = [{ ...resolved, catalogVerifiedProvider: "codex" }];
  for (const dispatchStyle of SWARM_DISPATCH_STYLES) {
    for (const maxDepth of [1, 2] as const) {
      const swarmMode = resolveSwarmModeState({ ...opened, providers: ["codex"], maxDepth, dispatchStyle }, nowMs);
      const guidance = formatSwarmDispatchStyleGuidance(swarmMode, verified);
      assert.match(guidance, dispatchStyle === "aggressive" ? /高扇出.*优先fanout.*用满.*勿把多模块/ : /均衡.*批量用fanout.*可复用/);
      assert.match(guidance, /异构用tasks.*每批≤32项.*健康idle.*每实例每批≤1项/);
      assert.equal(guidance.includes("allowLeadSpawn"), maxDepth === 2);
      assert.ok(guidance.split("复用限")[0].length <= 140);
      const prompt = buildCommanderPrompt({ preset, swarmMode, resolvedMembers: verified });
      assert.ok(prompt.includes("3. " + guidance + "in-sync优先"));
      assert.match(prompt, /仅无预留且无待唤醒的idle不占槽/);
      assert.match(prompt, /4\. .*冲突先在计划选worktree，仅手动项按返回参数创建/);
      assert.equal(prompt.match(/仅供手动dispatches参数核对/g)?.length, 2);
      assert.match(prompt, /仅限提供商：codex.*合计≤128.*共享总池.*并行扇出/);
      assert.match(formatSwarmModeInstructions(swarmMode, verified), /合计≤128.*共享总池/);
      const unknown = formatSwarmDispatchStyleGuidance(swarmMode, verified, false);
      assert.match(unknown, /^范围或容量未确认，先查team_get_roster/);
      assert.equal(formatSwarmDispatchStyleGuidance(swarmMode, []), unknown);
      assert.ok(buildCommanderPrompt({ preset, swarmMode, resolvedMembers: verified, swarmCapacityKnown: false })
        .includes("3. " + unknown));
    }
  }
});

test("32 × 64 UTF-16 providers verify the final name with a twelve-digit countdown and bounded three-line banner", () => {
  for (const fill of ["x", "𠮷"]) {
    const providers = Array.from({ length: 32 }, (_, i) => String(i).padStart(2, "0") + fill.repeat(62 / fill.length));
    for (const providerPolicy of ["filter", "override"] as const) {
      for (const concurrencyMode of ["target", "multiplier"] as const) {
        const settings = buildSwarmModeTogglePatch(opened, true, {
          nowMs, fixedExpiresAt: MAX_SWARM_DATE_MS, providers, providerPolicy, concurrencyMode, multiplier: 16,
        });
        const swarmMode = resolveSwarmModeState(settings, nowMs);
        for (const verified of [false, true]) {
          const resolvedMembers = verified ? [{ ...resolved, catalogVerifiedProvider: providers.at(-1)! }] : [];
          const prompt = buildCommanderPrompt({ preset, swarmMode, resolvedMembers });
          const section = prompt.slice(prompt.indexOf("### Swarm"));
          const [heading, banner, line] = section.split("\n");
          assert.equal(section.split("\n").length, 3);
          assert.ok((heading + "\n" + banner).length <= 240 && line.length <= 140 && section.length <= 382, section);
          assert.match(banner, /剩余约\d{12}分钟.*等32个/);
          assert.doesNotMatch(banner, /[\ud800-\udfff]/u);
          assert.deepEqual(swarmMode.providers, providers);
          if (verified) {
            assert.match(banner, /并行扇出.*worktree.*Freefall=1.*同设备串行/);
            if (concurrencyMode === "target") assert.match(banner, /合计≤128.*共享总池/);
          } else {
            assert.match(banner, /暂未生效.*当前目录未确认可用.*暂保持原模型与常规上限/);
            assert.doesNotMatch(banner, /临时解除|并行扇出/);
          }
        }
      }
    }
  }
});

test("only a bound, capable depth-two Lead receives style-specific delegation guidance", () => {
  for (const roleKind of ["lead", "helper", "worker"] as const) {
    for (const maxDepth of [1, 2] as const) {
      for (const hasNativeCreate of [true, false]) {
        const { canSpawnHelpers } = resolveSwarmCapabilities({
          roleKind, maxDepth, swarmActive: true, hasNativeCreate, allowLeadSpawn: true, isReadOnlyRole: false,
        });
        const context = { active: true, roleKind, maxDepth, allowLeadSpawn: canSpawnHelpers };
        const prompt = (dispatchStyle?: "balanced" | "aggressive") => buildSubagentRolePrompt({
          preset, member: backend, cwd, swarmContext: { ...context, dispatchStyle },
        });
        assert.equal(prompt(), prompt("balanced"));
        if (!canSpawnHelpers) {
          assert.equal(prompt("balanced"), prompt("aggressive"));
          assert.doesNotMatch(prompt(), /team_swarm_plan|直派≤/);
          continue;
        }
        assert.match(prompt("balanced"), /按余量拆分独立项/);
        assert.match(prompt("aggressive"), /主动拆细，优先fanout/);
        for (const style of SWARM_DISPATCH_STYLES) {
          const text = prompt(style);
          assert.match(text, /直派≤8个Helper.*非空dispatches.*先结束本轮等回调.*收齐后再汇总并提交父任务/);
          assert.ok(text.length <= 500 && text.split("\n").at(-1)!.length <= 62);
        }
      }
    }
  }
});

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 1 };
const root = { ...scope, agentId: "root", roleId: "commander", bound: true };
const write = { actor: root, operationId: "plan", nowMs };
const work = { roleId: "backend", title: "Review", goal: "Verify" };

function success<T extends { ok: true }>(result: T | SwarmBoardError): T {
  if (!result.ok) assert.fail(result.code);
  return result;
}

function fresh() {
  return success(createSwarmBoard({ ...scope, nowMs })).board;
}

function fanout(count: number) {
  const slices = Array.from({ length: count }, (_, i) => ({ id: "task-" + i, label: "Part " + i, scope: "module-" + i }));
  return { roleId: "backend", titlePrefix: "Review", goalTemplate: "Verify {{scope}}", count, slices };
}

test("the plan and board MCP schemas fit both host drafts and round-trip without references", () => {
  for (const [schema, draft7Bytes, modernBytes] of [
    [swarmPlanInputSchema, 4069, 4074], [swarmBoardInputSchema, 3234, 3239],
  ] as const) {
    for (const io of ["input", "output"] as const) {
      const draft = z.toJSONSchema(schema, { io, target: "draft-7" });
      const modern = z.toJSONSchema(schema, { io, target: "draft-2020-12" });
      const roundTrip = z.toJSONSchema(z.fromJSONSchema(draft), { io });
      for (const projection of [draft, modern, roundTrip]) {
        assert.doesNotMatch(JSON.stringify(projection), /\$ref|\$defs|\\[pP]\{/);
        assert.equal(bytes(projection), projection === draft ? draft7Bytes : modernBytes);
        assert.ok(bytes(projection) < 4096);
      }
    }
  }
});

test("explicit tasks and fanout admit exactly 1–32 items, preserving slice order and rejecting ambiguous requests", () => {
  assert.equal(MAX_SWARM_PLAN_BATCH, 32);
  assert.equal(V020_MAX_SWARM_PLAN_BATCH, 12);
  for (const count of [...Array.from({ length: 34 }, (_, i) => i), 64]) {
    const { slices, ...common } = fanout(count);
    const tasks = slices.map(({ id, scope }) => ({ ...work, taskId: id, goal: "Verify " + scope }));
    const valid = count >= 1 && count <= 32;
    const targets = slices.map(slice => slice.scope);
    for (const input of [{ tasks }, { fanout: { ...common, targets } }]) {
      assert.equal(swarmPlanInputSchema.safeParse({ operationId: "batch", ...input }).success, valid);
    }
    for (const input of [{ tasks }, { fanout: { ...common, slices } }]) {
      if (valid) {
        assert.deepEqual(expandSwarmPlanInput(input).map(({ taskId, goal }) => [taskId, goal]),
          tasks.map(({ taskId, goal }) => [taskId, goal]));
      } else {
        assert.throws(() => expandSwarmPlanInput(input), RangeError);
      }
    }
  }
  const { slices } = fanout(2);
  assert.throws(() => expandSwarmPlanInput({ fanout: {
    ...fanout(2), slices: [slices[0], { ...slices[1], scope: " MODULE-0 " }],
  } }), /Duplicate slice scope/);
  const tasks = [{ ...work, taskId: "a" }, { ...work, taskId: "b" }];
  assert.throws(() => expandSwarmPlanInput({ tasks: [tasks[0], tasks[0]] }), /Duplicate taskId/);
  assert.throws(() => expandSwarmPlanInput({
    tasks: tasks.map(task => ({ ...task, isolation: "worktree", existingWorkspaceId: "same" })),
  }), /existingWorkspaceId/);
  const board = fresh();
  const cycle = tasks.map((task, i) => ({ ...task, dependsOn: [tasks[1 - i].taskId] }));
  assert.deepEqual(registerSwarmTasks(board, { ...write, tasks: cycle }), { ok: false, code: "UNMET_DEPENDENCY" });
  assert.equal(board.tasks.length, 0);
});

test("preflight bounds template substitutions, fallback scopes, combined goals, UTF-8 bytes and write-path volume", () => {
  const slice = { scope: "文".repeat(1024), label: "Large" };
  const base = { ...fanout(1), slices: [slice], goalTemplate: "{{scope}}".repeat(4) };
  assert.equal(expandSwarmPlanInput({ fanout: base })[0].goal.length, 4096);
  const paths = Array.from({ length: 64 }, (_, i) => String(i).padEnd(1024, "x"));
  const unicode = paths.map(path => path.replaceAll("x", "写"));
  const single = expandSwarmPlanInput({ tasks: [work] })[0];
  const prefixed = expandSwarmPlanInput({ tasks: [work], goal: "batch" })[0];
  assert.equal(prefixed.goal, "batch\nVerify");
  assert.equal(prefixed.taskId, single.taskId);
  for (const input of [
    { fanout: { ...base, goalTemplate: "{scope}".repeat(500) } },
    { fanout: { ...base, goalTemplate: "x".repeat(3069) } },
    { fanout: base, goal: "prefix" },
    { fanout: { ...fanout(32), writePaths: paths } },
    { fanout: { ...fanout(12), writePaths: unicode } },
    { fanout: { ...fanout(32), acceptance: Array.from({ length: 64 }, (_, i) => i + "验".repeat(1490)) } },
    { fanout: { ...base, writePaths: paths, slices: [{ ...slice, writePaths: ["extra"] }] } },
    { tasks: [{ ...work, goal: "x".repeat(4097) }] },
    { tasks: [{ ...work, writePaths: ["x".repeat(1025)] }] },
    { tasks: fanout(32).slices.map(slice => ({ ...work, taskId: slice.id, writePaths: paths })) },
  ]) {
    assert.throws(() => expandSwarmPlanInput(input), { name: "RangeError", message: "PAYLOAD_TOO_LARGE" });
  }
  assert.equal(expandSwarmPlanInput({ fanout: { ...fanout(32), writePaths: ["src"] } }).length, 32);
});

test("the boolean conflict path stops at the first hit and full analysis retains all paths, resources and QA tasks", () => {
  const active = [{ taskId: "current", writePaths: ["src"], resources: ["deps", "desktop"] }];
  const incoming = { taskId: "next", writePaths: ["src/a", "src/b"], resources: ["deps", "freefall"] };
  const invalid = { taskId: "later", writePaths: ["../invalid"] };
  assert.equal(hasSwarmBatchConflict(active, [incoming, invalid]), true);
  assert.equal(hasSwarmBatchConflict(active, [{ ...incoming, writePaths: [] }, invalid]), true);
  assert.equal(hasSwarmBatchConflict([], [incoming]), false);
  const full = analyzeSwarmBatchConflicts(active, [incoming]);
  assert.deepEqual(full.conflicts.map(item => item.kind), ["write-path", "write-path", "resource", "resource"]);
  assert.deepEqual(full.rootQaTaskIds, ["next"]);
  assert.throws(() => analyzeSwarmBatchConflicts(active, [incoming, invalid]), TypeError);
});

function branchFor(spec: SwarmPlanTaskSpec, dispatchId: string) {
  const [task] = expandSwarmPlanInput({ tasks: [{ ...spec, isolation: "worktree" }] });
  const result = buildSwarmNativeDispatchSpec({
    task, resolvedMember: resolved, presetId: preset.id, runId: scope.runId, depth: 1, dispatchId,
  });
  assert.ok(result.ok && result.kind === "worktree");
  return result.createWorkspaceParams.branchName;
}

test("automatic branches stay deterministic and distinct beyond 256, explicit names reject overflow", () => {
  const dispatch = "12345678-1234-1234-1234-123456789abc";
  const exact = { ...work, taskId: "t".repeat(213) };
  assert.equal(branchFor(exact, dispatch), "swarm/" + exact.taskId + "-" + dispatch);
  const long = { ...work, taskId: "t".repeat(256) };
  const branch = branchFor(long, dispatch);
  assert.equal(branch.length, 256);
  assert.equal(branch, branchFor(long, dispatch));
  assert.notEqual(branch, branchFor({ ...long, taskId: "t".repeat(255) + "z" }, dispatch));
  assert.notEqual(branch, branchFor(long, dispatch.replace("1234", "1235")));
  assert.equal(branchFor({ ...work, branchName: "f".repeat(256) }, dispatch), "f".repeat(256));
  assert.throws(() => branchFor({ ...work, branchName: "f".repeat(257) }, dispatch), /branchName/);
  for (const branchName of ["f".repeat(256), "f".repeat(249) + "{scope}"]) {
    assert.throws(() => expandSwarmPlanInput({ fanout: { ...fanout(2), branchName } }), /branchName/);
  }
});

test("a 32-task plan receipt retains unique ticket and task IDs, null branch positions and durable replay after eviction", () => {
  const expanded = expandSwarmPlanInput({ fanout: fanout(32) });
  const ticketIds = expanded.map((_, i) => "ticket-" + i);
  const tasks = expanded.map((task, i) => i % 2 ? {
    ...task, isolation: "worktree" as const, branchName: branchFor(task, ticketIds[i]),
  } : task);
  const fingerprint = "plan:" + sha256(serializeSwarmPlanRequest({ tasks }));
  const input = { ...write, tasks, plan: { fingerprint, ticketIds } };
  const first = success(registerSwarmTasks(fresh(), input));
  const plan = first.receipt.plan!;
  assert.deepEqual(plan.taskIds, expanded.map(task => task.taskId));
  assert.deepEqual(plan.ticketIds, ticketIds);
  assert.deepEqual(plan.branchNames, expanded.map((task, i) => i % 2 ? "swarm/" + task.taskId + "-" + ticketIds[i] : null));
  assert.equal(Object.keys(first.board.planOperationDigests!).length, 1);
  const cold = success(parseSwarmBoardSnapshot(JSON.stringify({ ...first.board, operationReceipts: [] }))).board;
  const replay = success(registerSwarmTasks(cold, input));
  assert.equal(replay.board, cold);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, first.receipt);
  const changed = "plan:" + sha256(serializeSwarmPlanRequest({ tasks: tasks.toReversed() }));
  assert.deepEqual(registerSwarmTasks(cold, { ...input, plan: { ticketIds, fingerprint: changed } }),
    { ok: false, code: "OPERATION_ID_CONFLICT" });
  const [key] = Object.keys(cold.planOperationDigests!);
  const digest = cold.planOperationDigests![key];
  for (const patch of [
    { ticketIds: ticketIds.slice(1) }, { taskIds: Array(32).fill(plan.taskIds[0]) },
    { ticketIds: Array(32).fill(ticketIds[0]) }, { branchNames: plan.branchNames.slice(1) },
    { taskIds: [...plan.taskIds, "extra"], ticketIds: [...ticketIds, "extra"], branchNames: [...plan.branchNames, null] },
  ]) {
    const data = { ...cold, planOperationDigests: { [key]: { ...digest, ...patch } } };
    assert.deepEqual(parseSwarmBoardSnapshot(JSON.stringify(data)), { ok: false, code: "INVALID_SNAPSHOT" });
  }
});

test("512 historical tasks, 1024 plan digests and 2 MiB remain independent hard boundaries", () => {
  assert.equal(MAX_SWARM_TASKS, 512);
  assert.equal(MAX_SWARM_PLAN_OPERATION_DIGESTS, 1024);
  assert.equal(MAX_SWARM_SNAPSHOT_BYTES, 2 * 1024 * 1024);
  const tasks = Array.from({ length: MAX_SWARM_TASKS }, (_, i) => ({ ...work, taskId: "history-" + i }));
  const board = success(registerSwarmTasks(fresh(), { ...write, tasks })).board;
  assert.deepEqual(registerSwarmTasks(board, { ...write, operationId: "extra", tasks: [{ ...work, taskId: "extra" }] }),
    { ok: false, code: "TASK_LIMIT_EXCEEDED" });
  const plan = { fingerprint: "plan:" + "a".repeat(64), ticketIds: ["first"] };
  const input = { ...write, tasks: [tasks[0]], plan };
  const first = success(registerSwarmTasks(fresh(), input)).board;
  const [digest] = Object.values(first.planOperationDigests!);
  const plans = { ...first.planOperationDigests };
  for (let i = 1; i < MAX_SWARM_PLAN_OPERATION_DIGESTS - 1; i++) {
    const operationId = "prior-" + i;
    plans[JSON.stringify([root.agentId, operationId])] = { ...digest, operationId, ticketIds: ["past-" + i] };
  }
  const last = { ...write, operationId: "last", tasks: [tasks[1]], plan: { ...plan, ticketIds: ["last"] } };
  const full = success(registerSwarmTasks({ ...first, planOperationDigests: plans }, last)).board;
  assert.equal(Object.keys(full.planOperationDigests!).length, 1024);
  assert.deepEqual(registerSwarmTasks(full, { ...last, operationId: "extra" }),
    { ok: false, code: "PLAN_IDEMPOTENCY_LIMIT_REACHED" });
  assert.equal(success(registerSwarmTasks(full, input)).replayed, true);
  const json = success(serializeSwarmBoardSnapshot(full)).json;
  for (const delta of [-1, 0, 1]) {
    const padded = json + " ".repeat(MAX_SWARM_SNAPSHOT_BYTES + delta - Buffer.byteLength(json));
    assert.equal(parseSwarmBoardSnapshot(padded).ok, delta <= 0);
  }
});

const lead = { ...root, agentId: "lead", roleId: "backend", leadTaskId: "parent" };
const claim = { actor: lead, taskId: "parent", expectedVersion: 1, operationId: "claim", nowMs };
const start = { ...claim, status: "in_progress" as const, expectedVersion: 2, operationId: "start" };
const done = { ...claim, status: "done" as const, expectedVersion: 3, operationId: "finish", evidence: "verified" };

function runningLead(children: number, asHelpers: boolean) {
  const tasks = [
    { ...work, taskId: "parent", allowLeadSpawn: true },
    ...Array.from({ length: children }, (_, i) => ({
      ...work, roleId: "frontend", taskId: "child-" + i, parentTaskId: asHelpers ? "parent" : null,
    })),
  ];
  const initial = success(registerSwarmTasks(fresh(), { ...write, tasks })).board;
  return success(updateSwarmTask(success(claimSwarmTask(initial, claim)).board, start)).board;
}

test("active Leads wait for pending and running Helpers, preserving the original CAS for retry and exceptional exits", () => {
  const pending = runningLead(1, true);
  const actor = { ...root, agentId: "child", roleId: "frontend" };
  const child = { actor, taskId: "child-0" };
  const claimed = success(claimSwarmTask(pending, { ...claim, ...child })).board;
  const running = success(updateSwarmTask(claimed, { ...start, ...child })).board;
  const { leadTaskId, ...revoked } = lead;
  for (const board of [pending, claimed, running]) {
    assert.deepEqual(updateSwarmTask(board, done), { ok: false, code: "ACTIVE_HELPERS" });
    assert.deepEqual(updateSwarmTask(board, { ...done, actor: revoked }), { ok: false, code: "ACTIVE_HELPERS" });
    assert.equal(board.tasks[0].version, 3);
    assert.ok(updateSwarmTask(board, { ...done, status: "failed" }).ok);
    assert.ok(updateSwarmTask({ ...board, status: "draining" }, done).ok);
  }
  const finished = success(updateSwarmTask(running, { ...done, ...child })).board;
  assert.ok(updateSwarmTask(finished, { ...done, actor: revoked }).ok);
  const settled = success(updateSwarmTask(finished, done));
  assert.equal(settled.board.tasks[0].status, "done");
  assert.ok(success(updateSwarmTask(settled.board, done)).replayed);
});

function request(taskId: string, parentAgentId: string) {
  return {
    ...scope, parentAgentId, taskId, dispatchId: "dispatch-" + taskId, depth: 2, roleId: "backend",
    targetProvider: "codex", workspaceId: "ws", isReuse: false,
  };
}

test("eight Helpers per Lead share the Root pool with running, reserved and pending-wake deduplication", () => {
  assert.equal(DEFAULT_LEAD_MAX_HELPERS, 8);
  const agents: SwarmCapacityAgent[] = ["lead", "second"].map(agentId => ({
    agentId, rootCommanderId: "root", parentAgentId: "root", status: "running", roleId: "backend",
  }));
  const input = { agents, rootCommanderId: "root", currentGeneration: 1, totalCap: 128, roleCaps: { backend: 128 },
    capacityKnown: true, nowMs };
  const requests = Array.from({ length: 9 }, (_, i) => request("h" + i, "lead"));
  const batch = reserveSwarmSlots([], requests, input, nowMs);
  assert.equal(batch.granted.length, 8);
  assert.deepEqual(batch.rejected, [{ request: requests[8], reason: "lead-helper-cap-exhausted" }]);
  const retry = reserveSwarmSlots(batch.ledger, requests, input, nowMs);
  assert.deepEqual(retry.existing, batch.granted);
  assert.deepEqual(retry.ledger, batch.ledger);
  const helpers = Array.from({ length: 6 }, (_, i) => ({
    ...agents[0], parentAgentId: "lead", agentId: "active-" + i, workspaceId: "tree-" + i,
  }));
  const wake = { ...helpers[0], agentId: "wake", status: "idle" };
  const pool = { ...input, agents: [...agents, ...helpers, wake], totalCap: 11,
    pendingWakeupAgentIds: ["wake", "wake", "active-1"] };
  const reserved = batch.ledger.slice(0, 1);
  const cap = computeSwarmAuthoritativeCapacity({ ...pool, reservations: reserved });
  assert.partialDeepStrictEqual(cap, { totalRunning: 8, totalReserved: 1, totalPendingWakeup: 1, totalAvailableSlots: 1 });
  const competing = [requests[8], request("second-1", "second"), request("second-2", "second")];
  const last = reserveSwarmSlots(reserved, competing, pool, nowMs);
  assert.deepEqual(last.granted.map(item => item.taskId), ["second-1"]);
  assert.deepEqual(last.rejected.map(item => item.reason), ["lead-helper-cap-exhausted", "total-cap-exhausted"]);
  assert.equal(computeSwarmAuthoritativeCapacity({ ...pool, reservations: last.ledger }).totalAvailableSlots, 0);
});

test("the watchdog attributes every delayed Helper and unmerged worktrees protect both levels during cleanup", () => {
  const helpers = Array.from({ length: DEFAULT_LEAD_MAX_HELPERS }, (_, i) => ({
    agentId: "h" + i, parentAgentId: "lead", roleId: "backend", workspaceId: "tree-" + i,
    status: "running", updatedAtMs: 0, swarmDepth: 2 as const, swarmRoleKind: "helper" as const,
  }));
  const result = evaluateSwarmWatchdog({
    nowMs: 1_200_000, reservations: [], capacity: { totalAvailableSlots: 0, overSubscribedBy: 0 },
    tasks: helpers.map(({ agentId }) => ({
      taskId: "task-" + agentId, status: "in_progress", updatedAtMs: 0, ownerAgentId: agentId,
    })),
    agents: helpers,
  });
  assert.equal(result.errorCount, helpers.length);
  assert.deepEqual(new Set(result.warnings.map(warning => warning.agentId)), new Set(helpers.map(item => item.agentId)));
  const plan = selectSwarmManagedArchivePlan({
    nowMs, mode: "auto", keepWarmPerRole: 0, commanderWorkspaceId: "main",
    directChildren: [{ agentId: "lead", roleId: "backend", status: "idle" }],
    helpers: helpers.map(item => ({ ...item, status: "idle", hasUnmergedWorktree: true })),
  });
  assert.deepEqual(plan.skippedWorktreeIds, helpers.map(item => item.agentId));
  assert.deepEqual(plan.skippedProtectedIds, ["lead"]);
  assert.deepEqual(plan.helperLeafCandidates, []);
  assert.deepEqual(plan.directChildCandidates, []);
});

test("Doorbell freezes complete member and Root role mentions at 8/32 and rejects 9/33 atomically", () => {
  assert.partialDeepStrictEqual(SWARM_DOORBELL_LIMITS, {
    memberFanout: 8, rootFanout: 32, senderMentionsPerMinute: 8, rootSenderMentionsPerMinute: 32, runPerMinute: 64,
    pairPerMinute: 3, recipientPerMinute: 6, minRecipientIntervalMs: 8000, maxNoProgressRounds: 3, circuitBreakerMs: 300000,
  });
  for (const [actorAgentId, limit] of [["lead", 8], ["root", 32]] as const) {
    for (const count of [limit, limit + 1]) {
      const board = runningLead(count, false);
      const members: SwarmRunMember[] = [{ ...root, roleKind: "commander", parentAgentId: null, status: "idle" }];
      const reservations = board.tasks.map(({ taskId, roleId }, i) => {
        const agentId = i === 0 ? "lead" : "worker-" + i;
        const binding = { ...request(taskId, "root"), roleId, depth: 1 };
        members.push({ ...binding, agentId, status: "idle", provider: "codex", bound: true, attempt: 1,
          roleKind: i === 0 ? "lead" : "worker" });
        return SwarmReservationSchema.parse({ ...binding, status: "bound", boundAgentId: agentId, deliveryOwner: "doorbell",
          createdAtMs: nowMs, updatedAtMs: nowMs, expiresAtMs: nowMs + 90_000 });
      });
      const result = computeSwarmWakeRoutes({
        board, actorAgentId, members, reservations, swarmActive: true, peerWakeEnabled: true,
        action: "post", messageKind: "mention", toRoleId: "frontend", body: "verify results",
      });
      if (count === limit) {
        assert.ok(result.ok);
        assert.deepEqual(result.toAgentIds, members.slice(2).map(item => item.agentId));
        assert.deepEqual(result.routes.map(item => item.targetAgentId), result.toAgentIds);
      } else {
        assert.deepEqual(result, { ok: false, code: "FANOUT_LIMIT" });
      }
    }
  }
});

test("32, 33 and 64 persisted wakes survive a cold parse and the 65th exceeds the shared rate window", () => {
  assert.equal(V020_MAX_SWARM_WAKE_ATTEMPTS, 32);
  assert.equal(MAX_SWARM_WAKE_ATTEMPTS, 64);
  assert.equal(SWARM_DOORBELL_LIMITS.runPerMinute, MAX_SWARM_WAKE_ATTEMPTS);
  for (const count of [32, 33, 64, 65]) {
    const state = { wakeAttempts: Array.from({ length: count }, (_, i) => ({
      at: nowMs + i, target: "member-" + i, senders: ["root"], mentions: ["root"], progress: -1,
    })) };
    const cold = SwarmRuntimePrivateStateSchema.safeParse(JSON.parse(JSON.stringify(state)));
    assert.equal(cold.success, count <= 64);
    if (cold.success) assert.deepEqual(cold.data, state);
  }
});

test("stagedDeadlineMs is optional and private, and 128 jobs plus delivery cursors fit below the soft limit", () => {
  const jobs = Array.from({ length: 128 }, (_, index) => {
    const id = index.toString().padStart(36, "0");
    return {
      ...scope, taskId: "task-" + id, dispatchId: id, parentAgentId: "root", roleId: "backend", provider: "codex",
      attempt: 1, phase: "staged", operationId: "operation-" + id, model: "model", targetWorkspaceId: null,
      branchName: "swarm/task-" + id, preallocatedAgentId: "worker-" + id, workspaceIdempotencyKey: "workspace-" + id,
      agentIdempotencyKey: "agent-" + id, initialMessageId: "first-" + id, configDigest: "a".repeat(64), policyVersion: 1,
      deliveryOwner: "doorbell", errorCode: null, phaseUpdatedAtMs: nowMs, recoveryCount: 0,
    };
  });
  const legacy = jobs[0];
  assert.deepEqual(SwarmDispatchJobSchema.parse(legacy), legacy);
  for (const stagedDeadlineMs of [null, 0, -1, 1.5, Number.POSITIVE_INFINITY, "1000"]) {
    assert.equal(SwarmDispatchJobSchema.safeParse({ ...legacy, stagedDeadlineMs }).success, false);
  }
  const stagedDeadlineMs = nowMs + 300_000;
  assert.equal(swarmPlanInputSchema.safeParse({
    operationId: "op", tasks: [{ ...work, stagedDeadlineMs }],
  }).success, false);
  const state = {
    dispatchJobs: jobs.map(job => ({ ...job, stagedDeadlineMs })),
    deliveryState: Object.fromEntries(jobs.map(job => [
      swarmDeliveryKey({ ...scope, dispatchId: job.dispatchId, agentId: job.preallocatedAgentId, attempt: 1 }),
      initialSwarmDeliveryState(0),
    ])),
    handoffs: jobs.map(job => ({ taskId: job.taskId, attempt: 1, acceptance: ["验".repeat(200)] })),
  };
  assert.ok(bytes(state) > V020_MAX_SWARM_RUNTIME_PRIVATE_BYTES);
  assert.ok(bytes(state) < SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES);
  assert.deepEqual(SwarmRuntimePrivateStateSchema.parse(JSON.parse(JSON.stringify(state))), state);
});

test("128 KiB legacy and 512 KiB current private state retain exact UTF-8 boundaries and in-flight evidence", () => {
  assert.equal(V020_MAX_SWARM_RUNTIME_PRIVATE_BYTES, 128 * 1024);
  assert.equal(SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES, 384 * 1024);
  assert.equal(MAX_SWARM_RUNTIME_PRIVATE_BYTES, 512 * 1024);
  for (const limit of [V020_MAX_SWARM_RUNTIME_PRIVATE_BYTES, MAX_SWARM_RUNTIME_PRIVATE_BYTES]) {
    const cursor = { ...initialSwarmDeliveryState(0), inFlightMessageId: "msg", inFlightThroughSeq: 1,
      inFlightPayloadHash: "b".repeat(64) };
    const acceptance = ["验"];
    const state = { failureKeys: [] as string[], deliveryState: { [swarmDeliveryKey(scope)]: cursor },
      handoffs: [{ taskId: "parent", attempt: 1, acceptance }] };
    const digest = "a".repeat(64);
    state.failureKeys = Array(Math.floor((limit - bytes(state)) / (bytes(digest) + 1))).fill(digest);
    acceptance[0] += "x".repeat(limit - bytes(state));
    assert.equal(bytes(state), limit);
    assert.deepEqual(pruneSwarmRuntimePrivateState(state), state);
    assert.ok(SwarmRuntimePrivateStateSchema.safeParse(state).success);
    acceptance[0] += "x";
    assert.equal(SwarmRuntimePrivateStateSchema.safeParse(state).success, limit < MAX_SWARM_RUNTIME_PRIVATE_BYTES);
    assert.throws(() => pruneSwarmRuntimePrivateState(state, limit), /SNAPSHOT_TOO_LARGE/);
    assert.equal(state.deliveryState[swarmDeliveryKey(scope)].inFlightMessageId, "msg");
  }
});
