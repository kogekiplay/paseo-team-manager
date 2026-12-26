import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveTeamMember } from "../catalog-defaults.ts";
import { TeamMemberSchema } from "../settings.ts";
import {
  analyzeSwarmBatchConflicts, buildSwarmContextHandoff, buildSwarmNativeDispatchSpec, DEFAULT_LEAD_MAX_HELPERS,
  expandSwarmPlanInput, formatSwarmAgentTitle, MAX_AGENT_TITLE_CHARS, MAX_SWARM_PLAN_BATCH, normalizeSwarmWritePath,
  serializeSwarmPlanRequest, SWARM_HANDOFF_MAX_CHARS, swarmWritePathsConflict, validateSwarmTaskDag,
  type ExpandedSwarmTask, type SwarmNativeDispatchInput, type SwarmPlanInput, type SwarmPlanTaskSpec,
} from "../swarm-plan.ts";

const work = { roleId: "backend", title: "校验依赖", goal: "拒绝环和缺失依赖" };
const fanout = {
  count: 4, roleId: "reviewer", titlePrefix: "并行审查", goalTemplate: "审查 {index} · {label} / {{scope}}",
  slices: ["并发", "权限", "性能", "恢复"].map((label, index) => ({
    id: "review-" + index, label, scope: label + "策略", acceptance: ["报告" + label + "风险"],
  })),
};

function task(overrides: Partial<SwarmPlanTaskSpec> = {}): ExpandedSwarmTask {
  return expandSwarmPlanInput({ tasks: [{ ...work, taskId: "T1", ...overrides }] })[0];
}

function member(roleId: string) {
  return resolveTeamMember(TeamMemberSchema.parse({
    id: "member", roleId, name: roleId, enabled: true, provider: "codex", model: "model",
  }), []);
}

function dispatch(item: ExpandedSwarmTask, overrides: Partial<SwarmNativeDispatchInput> = {}) {
  return buildSwarmNativeDispatchSpec({
    task: item, resolvedMember: member(item.roleId), presetId: "fullstack",
    runId: "run-1", dispatchId: "dispatch-" + item.taskId, depth: 1, ...overrides,
  });
}

function assertDefined(value: unknown) {
  assert.notEqual(value, null);
  assert.notEqual(value, undefined);
  if (value && typeof value === "object") Object.values(value).forEach(assertDefined);
}

test("C01: 12 independent tasks preserve stable identities and produce 12 distinct create_agent calls", () => {
  assert.equal(MAX_SWARM_PLAN_BATCH, 12);
  assert.equal(DEFAULT_LEAD_MAX_HELPERS, 3);
  const tasks = Array.from({ length: 12 }, (_, index) => ({
    ...work, title: work.title + index, writePaths: ["./src/" + index, "src/" + index + "/."],
    resources: ["test-" + index, " test-" + index], dependsOn: [],
  }));
  const expanded = expandSwarmPlanInput({ tasks });
  assert.deepEqual(expanded, expandSwarmPlanInput({ tasks: tasks.toReversed() }).reverse());
  assert.deepEqual(expanded[0].writePaths, ["src/0"]);
  assert.deepEqual(expanded[0].resources, ["test-0"]);
  assert.equal(expanded[0].isolation, "inherit");
  assert.equal(expanded[0].allowLeadSpawn, false);
  assert.equal(new Set(expanded.map(item => item.taskId)).size, 12);
  assert.deepEqual(analyzeSwarmBatchConflicts([], expanded).conflicts, []);
  const ready = expanded.map(item => dispatch(item));
  assert.equal(ready.length, 12);
  assert.equal(new Set(ready.map(spec => spec.dispatchId)).size, 12);
  for (const spec of ready) {
    assert.ok(spec.ok && spec.kind === "create");
    assertDefined(spec);
    assert.equal(spec.createAgentParams.labels["paseo-team-manager.swarm-task-id"], spec.taskId);
  }
});

test("expansion rejects ambiguous, empty, oversized, duplicate or malformed batches atomically", () => {
  for (const input of [
    {}, { tasks: [work], fanout }, { tasks: [] }, { tasks: Array(13).fill(work) },
    { fanout: { ...fanout, count: 13 } }, { fanout: { ...fanout, count: 1.5 } },
    { tasks: [work, work] }, { tasks: [{ ...work, taskId: "X" }, { ...work, taskId: " X " }] },
    { tasks: [{ ...work, roleId: "" }] }, { tasks: [{ ...work, goal: " " }] },
    { tasks: [{ ...work, isolation: "shared" }] }, { tasks: [{ ...work, allowLeadSpawn: "false" }] },
    { tasks: [{ ...work, dependsOn: "T2" }] }, { tasks: [{ ...work, resources: [null] }] },
    { tasks: [work, { ...work, writePaths: ["foo/../other"] }] },
  ]) {
    assert.throws(() => expandSwarmPlanInput(input as SwarmPlanInput));
  }
});

test("C02: four angles carry their own goal, label, acceptance and optional scope metadata", () => {
  const expanded = expandSwarmPlanInput({ fanout: {
    ...fanout, acceptance: ["验证接口"], contractRefs: ["api@3"], isolation: "worktree",
    branchName: "audit-{index}", resources: ["deps"],
    slices: fanout.slices.map(slice => ({ ...slice, writePaths: ["./" + slice.id], resources: [slice.id] })),
  } });
  assert.equal(expanded.length, 4);
  assert.equal(new Set(expanded.map(item => item.goal)).size, 4);
  for (const [index, slice] of fanout.slices.entries()) {
    const item = expanded[index];
    assert.equal(item.taskId, slice.id);
    assert.equal(item.title, "并行审查 · " + slice.label);
    assert.equal(item.goal, "审查 " + (index + 1) + " · " + slice.label + " / " + slice.scope);
    assert.deepEqual(item.acceptance, ["验证接口", ...slice.acceptance]);
    assert.deepEqual(item.contractRefs, ["api@3"]);
    assert.deepEqual(item.writePaths, [slice.id]);
    assert.deepEqual(item.resources, ["deps", slice.id]);
    assert.equal(item.branchName, "audit-" + (index + 1));
  }
  const plain = expandSwarmPlanInput({ fanout: { ...fanout, goalTemplate: "检查实现" } });
  assert.ok(plain.every((item, i) => item.goal.includes(fanout.slices[i].scope)));
});

test("fanout refuses missing, repeated and blank labels or scopes, even with distinct IDs", () => {
  assert.throws(() => expandSwarmPlanInput({ fanout: { ...fanout, count: 3 } }), /slices.length/);
  for (const override of [{ label: " 并发 " }, { scope: "并发策略 " }, { label: "" }, { scope: "   " }, { id: "review-0" }]) {
    const slices = fanout.slices.with(1, { ...fanout.slices[1], ...override });
    assert.throws(() => expandSwarmPlanInput({ fanout: { ...fanout, slices } }), /label|scope|taskId/);
  }
});

test("DAG admits forward references, rejects missing, duplicate and self dependencies without mutating state", () => {
  const ids = new Set(["base"]);
  const edges = new Map([["base", [] as string[]]]);
  const validate = (...items: ExpandedSwarmTask[]) => validateSwarmTaskDag(ids, edges, items);
  assert.deepEqual(validate(task({ dependsOn: ["base", "T2"] }), task({ taskId: "T2", dependsOn: ["base"] })), { ok: true });
  assert.deepEqual(validate(task({ dependsOn: ["gone"] })), {
    ok: false, reason: "missing-dependency", taskId: "T1", dependencyId: "gone",
  });
  assert.deepEqual(validate(task({ taskId: "base" })), { ok: false, reason: "duplicate-task-id", taskId: "base" });
  assert.deepEqual(validate(task(), task()), { ok: false, reason: "duplicate-task-id", taskId: "T1" });
  assert.deepEqual(validate(task({ dependsOn: ["T1"] })), {
    ok: false, reason: "self-dependency", taskId: "T1", cyclePath: ["T1", "T1"],
  });
  assert.deepEqual([...ids], ["base"]);
  assert.deepEqual([...edges], [["base", []]]);
});

test("DAG reports exactly the closed cycle across old and incoming nodes without the acyclic prefix", () => {
  const edges = new Map([["entry", ["a"]], ["a", ["b"]]]);
  const result = validateSwarmTaskDag(new Set(edges.keys()), edges, [
    task({ taskId: "b", dependsOn: ["c"] }), task({ taskId: "c", dependsOn: ["a"] }),
  ]);
  assert.deepEqual(result, { ok: false, reason: "cycle", taskId: "c", cyclePath: ["a", "b", "c", "a"] });
});

test("reassignment replaces edges once and checks the entire resulting DAG", () => {
  const edges = new Map([["a", ["base"]], ["b", ["a"]], ["base", []]]);
  const ids = new Set(edges.keys());
  const allowed = new Set(["a"]);
  const replace = (dependsOn: string[]) => task({ taskId: "a", dependsOn });
  const revised = replace(["next"]);
  const next = task({ taskId: "next", dependsOn: ["base"] });
  assert.deepEqual(validateSwarmTaskDag(ids, edges, [revised, next], allowed), { ok: true });
  assert.deepEqual(validateSwarmTaskDag(ids, edges, [revised], allowed), {
    ok: false, reason: "missing-dependency", taskId: "a", dependencyId: "next",
  });
  assert.deepEqual(validateSwarmTaskDag(ids, edges, [replace(["b"])], allowed), {
    ok: false, reason: "cycle", taskId: "b", cyclePath: ["a", "b", "a"],
  });
  assert.deepEqual(validateSwarmTaskDag(ids, edges, [replace(["a"])], allowed), {
    ok: false, reason: "self-dependency", taskId: "a", cyclePath: ["a", "a"],
  });
  for (const batch of [[revised, revised], [task({ taskId: "b" })]]) {
    assert.deepEqual(validateSwarmTaskDag(ids, edges, batch, allowed), {
      ok: false, reason: "duplicate-task-id", taskId: batch[0].taskId,
    });
  }
  assert.deepEqual(edges.get("a"), ["base"]);
  assert.deepEqual([...allowed], ["a"]);
});

test("write paths are workspace-relative POSIX paths, with traversal rejected before normalization", () => {
  assert.equal(normalizeSwarmWritePath(" .\\src//./a.ts/./ "), "src/a.ts");
  for (const path of ["/etc/a", "C:\\a", "./D:/a", "\\\\host\\a", "a/../b", "../a", "a\\..\\b", "a/..", "", ".", "a\0b"]) {
    assert.throws(() => normalizeSwarmWritePath(path));
  }
});

test("case folding is platform-aware and keeps original spellings in conflicts and handoffs", () => {
  const insensitive = process.platform === "darwin" || process.platform === "win32";
  assert.equal(normalizeSwarmWritePath("./Src\\README.md", true), "src/readme.md");
  assert.equal(normalizeSwarmWritePath("./Src\\README.md", false), "Src/README.md");
  assert.equal(normalizeSwarmWritePath("./README.md"), insensitive ? "readme.md" : "README.md");
  for (const [a, b] of [["README.md", "readme.md"], ["Src/**/*.TS", "src/lib/App.ts"], ["Lib/Ab?.js", "lib/a*.JS"]]) {
    assert.equal(swarmWritePathsConflict(a, b, true), true);
    assert.equal(swarmWritePathsConflict(b, a, true), true);
    assert.equal(swarmWritePathsConflict(a, b, false), false);
    assert.equal(swarmWritePathsConflict(a, b), insensitive);
  }
  const first = task({ taskId: "A", writePaths: ["./Src/**/*.TS"] });
  const second = task({ taskId: "B", writePaths: ["src\\lib\\App.ts"] });
  const conflicts = [{
    taskId: "B", otherTaskId: "A", kind: "write-path", path: "src/lib/App.ts",
    otherPath: "Src/**/*.TS", resolution: "worktree",
  }];
  assert.deepEqual(analyzeSwarmBatchConflicts([first], [second], true).conflicts, conflicts);
  assert.deepEqual(analyzeSwarmBatchConflicts([], [first, second], true).conflicts, conflicts);
  assert.deepEqual(analyzeSwarmBatchConflicts([first], [second], false).conflicts, []);
  assert.deepEqual(analyzeSwarmBatchConflicts([first], [second]).conflicts, insensitive ? conflicts : []);
  assert.match(buildSwarmContextHandoff(second), /写入边界：src\/lib\/App\.ts/);
});

test("write conflicts are symmetric and component-aware, including intersecting wildcards", () => {
  for (const [a, b] of [
    ["./src/a", "src/a"], ["src", "src/lib/a"], ["src/**", "src/a/b/c"],
    ["src/**/*.ts", "src/util.ts"], ["src/**/*.ts", "src/a/b/plan.ts"], ["src/**/*.ts", "src/sub"],
    ["src/*/a?.ts", "src/lib/a2.ts"], ["src/a*.ts", "src/*test.ts"], ["src/**/a?.ts", "src/lib/*.ts"],
  ]) {
    assert.equal(swarmWritePathsConflict(a, b), true, a + " vs " + b);
    assert.equal(swarmWritePathsConflict(b, a), true, b + " vs " + a);
  }
  for (const [a, b] of [
    ["src/lib", "src/library"], ["src/**", "server/a"], ["src/*.ts", "src/*.js"],
    ["src/**/*.ts", "src/a/b.js"], ["src/**/*.ts", "src/**/*.css"],
    ["src/*/a", "src/foo/bar/a"], ["src/p*.ts", "src/q*.ts"],
  ]) {
    assert.equal(swarmWritePathsConflict(a, b), false, a + " vs " + b);
    assert.equal(swarmWritePathsConflict(b, a), false, b + " vs " + a);
  }
});

test("batch analysis covers both active and earlier incoming tasks, worktree separation and shared locks", () => {
  const active = task({ taskId: "active", writePaths: ["shared"], resources: ["build", "device:1"] });
  const one = task({ writePaths: ["shared/a.ts"], resources: ["deps"] });
  const two = task({ taskId: "T2", writePaths: ["server"], resources: ["deps", "build"] });
  const read = task({ taskId: "read" });
  const separate = task({ taskId: "T3", writePaths: ["shared"], isolation: "worktree", resources: ["build", "device:1"] });
  assert.deepEqual(analyzeSwarmBatchConflicts([active], [read, one, two, separate]).conflicts, [
    { taskId: "T1", otherTaskId: "active", kind: "write-path", path: "shared/a.ts", otherPath: "shared", resolution: "worktree" },
    { taskId: "T2", otherTaskId: "active", kind: "resource", resource: "build", resolution: "worktree" },
    { taskId: "T2", otherTaskId: "T1", kind: "resource", resource: "deps", resolution: "worktree" },
    { taskId: "T3", otherTaskId: "active", kind: "resource", resource: "device:1", resolution: "serialize" },
  ]);
  const shared = [one, separate].map(item => ({ ...item, workspaceId: "same" }));
  assert.equal(analyzeSwarmBatchConflicts([], shared).conflicts.length, 1);
});

test("Freefall and GUI share one root QA lock across worktrees, even for previously idle agents", () => {
  const qa = task({ roleId: "qa", resources: ["Freefall"], allowLeadSpawn: true });
  const gui = task({ taskId: "gui", roleId: "qa", isolation: "worktree", resources: ["desktop-gui"] });
  assert.deepEqual(analyzeSwarmBatchConflicts([], [qa, gui]), {
    rootQaTaskIds: ["T1", "gui"],
    conflicts: [{ taskId: "gui", otherTaskId: "T1", kind: "resource", resource: "desktop-gui", resolution: "root-qa-lock" }],
  });
  for (const result of [dispatch(qa, { depth: 2, reuseAgentId: "idle" }), dispatch(task({ resources: ["freefall_run_task"] }))]) {
    assert.ok(!result.ok);
    assert.equal(result.reason, "root-qa-required");
  }
  const operator = dispatch(qa, { leadAuthorized: true });
  assert.ok(operator.ok && operator.kind === "create");
  assert.match(operator.createAgentParams.initialPrompt, /team_desktop_qa_lock/);
  assert.ok(!Object.hasOwn(operator.createAgentParams.labels, "paseo-team-manager.swarm-lead"));
});

test("handoff preserves boundaries, ancestry and references when truncated and keeps UTF-16 intact", () => {
  assert.equal(SWARM_HANDOFF_MAX_CHARS, 1500);
  const spec = {
    ...task({
      writePaths: ["src/file.ts"], resources: ["git-commit"], dependsOn: ["T0"], goal: "核查" + "🌐".repeat(1600),
      contractRefs: ["schema@2"], blueprintRefs: ["plan.md#1.4"], decisions: ["维持版本"], forbidden: ["禁止提交"],
      acceptance: ["测试通过"],
    }),
    parentTaskId: "lead-1",
  };
  const text = buildSwarmContextHandoff(spec);
  assert.equal(text, buildSwarmContextHandoff(spec));
  assert.ok(text.length <= 1500);
  assert.doesNotMatch(text, /[\ud800-\udfff]/u);
  for (const expected of ["T1", "lead-1", "T0", "src/file.ts", "git-commit", "schema@2", "plan.md#1.4",
    "维持版本", "禁止提交", "测试通过", "核查", "截断", "引用读取"]) assert.ok(text.includes(expected), expected);
  const brief = buildSwarmContextHandoff(task());
  assert.match(brief, /只读/);
  assert.doesNotMatch(brief, /截断|undefined|null/);
});

test("native title preserves role and copy index within the 60-unit limit", () => {
  assert.equal(MAX_AGENT_TITLE_CHARS, 60);
  assert.equal(formatSwarmAgentTitle("backend", "实现\n接口"), "[backend] 实现 接口");
  const title = formatSwarmAgentTitle("[backend] ", "验证" + "🚀".repeat(100), 2);
  assert.match(title, /^\[backend\] #2 验证.*…$/u);
  assert.ok(title.length <= 60);
  assert.doesNotMatch(title, /[\ud800-\udfff]/u);
});

test("native create has only whitelisted labels, resolved settings and no null fields", () => {
  const item = task({ allowLeadSpawn: true });
  const target = member(item.roleId);
  const settings = { modeId: "mode", thinkingOptionId: "high", features: { fast_mode: false, level: 0 } };
  const created = dispatch(item, {
    resolvedMember: { ...target, member: { ...target.member, ...settings } },
    workspaceId: "ws", leadAuthorized: true, copyIndex: 2,
  });
  assert.ok(created.ok && created.kind === "create");
  assertDefined(created);
  assert.deepEqual(created.createAgentParams, {
    provider: "codex/model", title: "[backend] #2 校验依赖", workspaceId: "ws",
    settings, initialPrompt: buildSwarmContextHandoff(item),
    labels: {
      "paseo-team-manager.role": "backend", "paseo-team-manager.preset": "fullstack",
      "paseo-team-manager.swarm-run-id": "run-1", "paseo-team-manager.swarm-task-id": "T1",
      "paseo-team-manager.swarm-dispatch-id": "dispatch-T1", "paseo-team-manager.swarm-depth": "1",
      "paseo-team-manager.swarm-lead": "true",
    },
  });
  for (const plain of [dispatch(item), dispatch(item, { depth: 2, leadAuthorized: true })]) {
    assert.ok(plain.ok && plain.kind === "create");
    const params = plain.createAgentParams;
    assert.ok(!Object.hasOwn(params, "settings") && !Object.hasOwn(params, "workspaceId"));
    assert.ok(!Object.hasOwn(params.labels, "paseo-team-manager.swarm-lead"));
    assert.ok(!Object.keys(params.labels).some(name => name.startsWith("paseo.")));
  }
});

test("reuse subscribes then queues only the handoff for the same agent", () => {
  const item = task();
  const reuse = dispatch(item, { reuseAgentId: "idle-1", parentTaskId: "lead-1", depth: 2 });
  assert.ok(reuse.ok && reuse.kind === "reuse");
  assertDefined(reuse);
  assert.deepEqual(reuse.subscribeAgentParams, { agentId: "idle-1" });
  assert.deepEqual(reuse.sendAgentPromptParams, {
    agentId: "idle-1", activeTurnBehavior: "queue", prompt: buildSwarmContextHandoff({ ...item, parentTaskId: "lead-1" }),
  });
  assert.ok(!Object.hasOwn(reuse, "createAgentParams"));
});

test("dispatch rejects mismatched roles, invalid nested options and unbound worktree reuse", () => {
  const item = task();
  const target = member(item.roleId);
  const invalid = { ...target.member, features: { fast_mode: null } } as unknown as typeof target.member;
  const failed = [
    dispatch(item, { resolvedMember: member("qa") }),
    dispatch(item, { resolvedMember: { ...target, member: invalid } }),
    dispatch(task({ isolation: "worktree" }), { reuseAgentId: "idle" }),
  ];
  assert.deepEqual(failed.map(spec => !spec.ok && spec.reason), ["role-mismatch", "invalid-settings", "worktree-required"]);
  failed.forEach(assertDefined);
});

test("worktree creation uses branchName and local refs, then binds the destination exactly once", () => {
  for (const [baseRef, baseBranch] of [
    ["feature/local", "refs/heads/feature/local"], ["refs/heads/main", "refs/heads/main"],
    ["refs/remotes/origin/main", "refs/remotes/origin/main"], ["origin/main", "origin/main"], ["HEAD", "HEAD"],
  ]) {
    const item = task({ isolation: "worktree", baseRef, branchName: "swarm/feature" });
    const pending = dispatch(item);
    assert.ok(pending.ok && pending.kind === "worktree");
    assertDefined(pending);
    assert.deepEqual(pending.createWorkspaceParams, { isolation: "worktree", branchName: "swarm/feature", baseBranch });
    assert.ok(!Object.hasOwn(pending.createWorkspaceParams, "branch"));
    const bound = dispatch(item, { workspaceId: "worktree-id" });
    assert.ok(bound.ok && bound.kind === "create");
    assert.equal(bound.createAgentParams.workspaceId, "worktree-id");
    assert.ok(!Object.hasOwn(bound, "createWorkspaceParams"));
  }
  const pending = dispatch(task({ isolation: "worktree" }));
  assert.ok(pending.ok && pending.kind === "worktree");
  assert.ok(pending.createWorkspaceParams.branchName);
  assert.ok(!Object.hasOwn(pending.createWorkspaceParams, "baseBranch"));
});

test("unresolved, fallback-caller, auto and placeholder models are rejected before creation and reuse", () => {
  const item = task();
  const resolved = member(item.roleId);
  const auto = { ...resolved.member, provider: "auto", model: "" };
  const rejected = [
    dispatch(item, { resolvedMember: undefined }),
    dispatch(item, { resolvedMember: resolveTeamMember(auto, []) }),
    dispatch(item, { resolvedMember: resolveTeamMember(auto, [], "codex") }),
    dispatch(item, { resolvedMember: { ...resolved, status: "fallback-caller" }, reuseAgentId: "idle" }),
    dispatch(item, { resolvedMember: { ...resolved, member: { ...resolved.member, provider: "auto" } } }),
    dispatch(item, { resolvedMember: { ...resolved, member: { ...resolved.member, model: "<choose>" } } }),
    dispatch(item, { resolvedMember: { ...resolved, member: { ...resolved.member, model: "" } } }),
  ];
  assert.deepEqual(rejected.filter(spec => spec.ok), []);
  for (const spec of rejected) {
    assert.ok(!spec.ok);
    assert.ok(["fallback-caller", "unresolved-model"].includes(spec.reason));
    assert.ok(!Object.hasOwn(spec, "createAgentParams") && !Object.hasOwn(spec, "sendAgentPromptParams"));
  }
});

test("canonical plan input preserves every caller field and excludes generated dispatch branches", () => {
  const item = { ...work, isolation: "worktree" as const, baseBranch: "main" };
  const request = { operationId: "request", tasks: [item], goal: "goal" };
  const canonical = serializeSwarmPlanRequest(request);
  assert.equal(serializeSwarmPlanRequest({
    goal: "goal", tasks: [{ baseBranch: "main", isolation: "worktree", ...work }], operationId: "request",
  }), canonical);
  const first = dispatch(task(item), { dispatchId: "one" });
  const second = dispatch(task(item), { dispatchId: "two" });
  assert.ok(first.ok && second.ok && first.kind === "worktree" && second.kind === "worktree");
  assert.notEqual(first.createWorkspaceParams.branchName, second.createWorkspaceParams.branchName);
  assert.equal(serializeSwarmPlanRequest(request), canonical);
  for (const patch of [
    { newRun: true }, { resetCorrupted: false }, { goal: "other" }, { summary: "change" }, { mode: "fanout" },
    { roleId: "qa" }, { count: 2 }, { reuseExistingIdle: false }, { tasks: [{ ...item, baseBranch: "next" }] },
    { tasks: [{ ...item, branchName: first.createWorkspaceParams.branchName }] },
  ]) assert.notEqual(serializeSwarmPlanRequest({ ...request, ...patch }), canonical);
  const targets = ["a", "b"];
  const fanout = { roleId: work.roleId, count: 2, targets };
  assert.notEqual(serializeSwarmPlanRequest({ fanout }),
    serializeSwarmPlanRequest({ fanout: { ...fanout, targets: targets.toReversed() } }));
});
