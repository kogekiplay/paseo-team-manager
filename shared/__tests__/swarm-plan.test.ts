import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveTeamMember } from "../catalog-defaults.ts";
import { TeamMemberSchema } from "../settings.ts";
import { buildSwarmModeTogglePatch, resolveSwarmModeState } from "../swarm-mode.ts";
import {
  analyzeSwarmBatchConflicts, buildSwarmContextHandoff, buildSwarmNativeDispatchSpec, DEFAULT_LEAD_MAX_HELPERS,
  detectSensitiveSwarmSecret, detectSensitiveSwarmUrlUserinfo, isSafeSwarmPublicId, redactSwarmReadableText,
  sanitizeSwarmPublicSummary, sanitizeSwarmReadableMessage, sanitizeSwarmReadableSummary, sensitiveSwarmTextReason,
  expandSwarmPlanInput, formatSwarmAgentTitle, isSwarmMemberDispatchable, MAX_AGENT_TITLE_CHARS, MAX_SWARM_PLAN_BATCH, normalizeSwarmWritePath,
  serializeSwarmPlanRequest, SWARM_HANDOFF_MAX_CHARS, swarmWritePathsConflict, validateSwarmTaskDag,
  type ExpandedSwarmTask, type SwarmNativeDispatchInput, type SwarmPlanInput, type SwarmPlanTaskSpec,
} from "../swarm-plan.ts";

test("URL authorities include spaces up to the scheme-specific path or query delimiter", () => {
  for (const url of [
    "https://Fixture User@example.test/a", "https:Fixture User@example.test/a",
    "https://Fixture.Name First Last@example.test", "https://:@example.test/a",
    "http://Fixture User:@example.test", "ws:Fixture\t User@example.test", "wss://@example.test",
    "ftp://Fixture\r\n User@example.test/a", "postgresql://Fixture User@example.test/db",
    "postgresql://Fixture\\User@example.test/db", "https://Fixture User:some value@example.test/a",
  ]) {
    for (const text of [url, "Review " + url + " before sending"]) {
      assert.equal(detectSensitiveSwarmUrlUserinfo(text), true, text);
      assert.equal(redactSwarmReadableText(text), "[REDACTED]");
      assert.equal(sanitizeSwarmReadableMessage(text, 300), "[REDACTED]");
      assert.equal(sanitizeSwarmPublicSummary(text), "[REDACTED]");
    }
  }
  assert.equal(detectSensitiveSwarmSecret("https://Fixture User@example.test/a"), false);
  for (const text of [
    "alice@example.com", "mailto:alice@example.com", "note:alice@example.com", "git@github.com:org/repo",
    "https://example.com/a?to=alice@example.com", "https://example.com#alice@example.com",
    "https://example.com/docs and alice@example.com", "https://example.com/docs\nContact alice@example.com",
    "See https://example.com and alice@example.com", "https://example.com. Contact alice@example.com",
    "https://example.com\nContact alice@example.com", "https://example.com 联系 alice@example.com。",
  ]) {
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), false, text);
    assert.equal(redactSwarmReadableText(text), text);
    assert.equal(sanitizeSwarmReadableMessage(text, 300), text);
  }
  assert.equal(detectSensitiveSwarmUrlUserinfo("https://example.com\\path@host"), false);
});

test("the contact exception validates every mailbox and the character after the authority", () => {
  for (const text of [
    "See <https://example.test> (alice@example.test)", "(https://example.test) (alice@example.test)",
    '"https://example.test" alice@example.test', "'https://example.test' alice@example.test",
    "[https://example.test] alice@example.test", "（https://example.test） alice@example.test",
    "“https://example.test” alice@example.test", "‘https://example.test’ alice@example.test",
    "See https://example.test:8443, contact alice@example.com",
    "See https://example.test, 联系：alice@example.com",
    "See https://example.test, contact alice@example.com or bob@example.com",
    "See https://example.test, contact (alice@example.com)?",
  ]) {
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), false, text);
    assert.equal(sanitizeSwarmReadableMessage(text, 300), text);
  }
  for (const tail of [
    ",@final.test/a", ",bob@final.test/a", " or bob@final.test?next", " or bob@final.test#frag",
    " or bob@final.test\\path", " or @final.test", " or bob:pass@final.test", " or bob@final",
    " or alice@example.test and broken@", ",@final.test", "/path", "?next", "#frag",
  ]) {
    const text = "https://example.test contact user@example.test" + tail;
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), true, text);
    assert.equal(redactSwarmReadableText(text), "[REDACTED]");
    assert.equal(sanitizeSwarmPublicSummary(text), "[REDACTED]");
  }
});

test("a paired URL ends before contact labels, while each following mailbox still needs clear boundaries", () => {
  for (const text of [
    "See <https://example.test> Contact: alice@example.test",
    "See <https://example.test:8443> Contact: alice@example.test",
    "See (https://example.test) Email: alice@example.test",
    "See <https://example.test> contact demo:word pair@final.test",
    "See [https://[::1]:8443] Email: alice@example.test or bob@example.test",
    "See <https://example.test> Contact: alice@example.test? Please reply.",
    "See <https://example.test> Contact: alice@example.test ?mode=review",
    "See <https://example.test> Contact: (alice@example.test)\u3000?mode=review",
  ]) {
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), false, text);
    assert.equal(sanitizeSwarmReadableMessage(text, 300), text);
  }
  for (const text of [
    "<https://example.test> user:pass@evil.test",
    "<https://example.test> @evil.test",
    "<https://example.test> Contact: alice@example.test or user:pass@evil.test",
    "<https://example.test> https://user:pass@evil.test",
    "<https://user@example.test> Contact: alice@example.test",
    "<https://example.test:99999> Contact: alice@example.test",
    "https://example.test> Contact: alice@example.test",
    "https://example.test Contact: alice@example.test",
    "See <https://example.test> Contact: alice@example.test \t?mode=review",
    "See <https://example.test> Contact: (alice@example.test)\r\n?mode=review",
  ]) {
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), true, text);
    assert.equal(redactSwarmReadableText(text), "[REDACTED]", text);
  }
});

test("contact mailboxes require dot-separated atoms and complete DNS labels", () => {
  const prefix = "See <https://example.test> Contact: ";
  const maxLabel = "a".repeat(63);
  for (const address of ["first.last+qa_2@sub-1.example.co", "a@" + maxLabel + "." + maxLabel]) {
    const text = prefix + address + "?";
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), false, text);
    assert.equal(redactSwarmReadableText(text), text);
  }
  for (const address of [
    ".fixture@final.test", "fixture.@final.test", "first..last@final.test", "user@final", "user@final.t",
    "user@-final.test", "user@final-.test", "user@sub..final.test", "user@sub_name.test",
    "user@final.-test", "user@final.test-", "user@final.te_st", "user@" + maxLabel + "a.test", "user@final." + maxLabel + "a",
  ]) {
    for (const intro of [prefix, "https://example.test, contact alice@example.test or "]) {
      const text = intro + address;
      assert.equal(detectSensitiveSwarmUrlUserinfo(text), true, text);
      assert.equal(redactSwarmReadableText(text), "[REDACTED]", text);
    }
  }
});

test("only balanced contact text can end with a sentence question mark", () => {
  const paired = "See <https://example.test> Contact: ";
  const bare = "https://example.test:8443, contact ";
  for (const address of [
    "alice@example.test", "(alice@example.test)", "[{（<alice@example.test>）}]", '“‘"alice@example.test"’”',
  ]) {
    const text = paired + address + "?";
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), false, text);
    assert.equal(sanitizeSwarmReadableMessage(text, 300), text);
  }
  for (const prefix of [paired, bare, "https://example.test, contact "]) {
    for (const contact of [
      "([user@final.test)]", "(user@final.test", '"user@final.test', "user@final.test (reply",
      ...[")", "]", "}", "）", ">", "”", "’", '"', "'"].map(close => "user@final.test" + close),
    ]) {
      for (const suffix of ["", "?", "?mode=review", " ?mode=review"]) {
        const text = prefix + contact + suffix;
        assert.equal(detectSensitiveSwarmUrlUserinfo(text), true, text);
        assert.equal(redactSwarmReadableText(text), "[REDACTED]", text);
      }
    }
    for (const contact of ["alice@example.test", "(user@final.test)", '"user@final.test"', "（user@final.test）"]) {
      for (const suffix of ["?mode=review", "/a", "#anchor", "\\path"]) {
        const text = prefix + contact + suffix;
        assert.equal(detectSensitiveSwarmUrlUserinfo(text), true, text);
        assert.equal(sanitizeSwarmReadableMessage(text, 300), "[REDACTED]", text);
        assert.equal(detectSensitiveSwarmUrlUserinfo(prefix + contact + " " + suffix), false, text);
      }
    }
  }
});

test("a bare port needs a terminator and WHATWG-stripped controls cannot separate a mailbox from a URL suffix", () => {
  const port = "https://example.test:8443";
  for (const separator of [", ", ". ", "; ", "! ", "，", "。", "；", "！", "？", "、"]) {
    const text = port + separator + "contact alice@example.test";
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), false, text);
    assert.equal(redactSwarmReadableText(text), text);
  }
  for (const controls of ["\r", "\n", "\r\n", "\t", "\r\n\t"]) {
    for (const contact of [".fixture@final.test", "fixture@final.test", "contact alice@final.test"]) {
      const text = port + controls + contact;
      assert.ok(new URL(text).password);
      assert.equal(detectSensitiveSwarmUrlUserinfo(text), true, text);
      assert.equal(redactSwarmReadableText(text), "[REDACTED]", text);
    }
    const text = "https://example.test" + controls + "fixture@final.test";
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), true, text);
    assert.equal(sanitizeSwarmReadableMessage(text, 300), "[REDACTED]", text);
  }
  for (const intro of ["\nContact ", "\r\n ", "\n\u3000", "\r\n\tEmail "]) {
    const text = "https://example.com" + intro + "alice@example.com";
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), false, text);
    assert.equal(redactSwarmReadableText(text), text);
  }
  const ambiguous = port + " contact user@final.test";
  assert.ok(new URL(ambiguous + "\t?mode=review").password);
  for (const text of [
    ambiguous, port + "\tcontact user@final.test", "https://example.test\t:8443, contact user@final.test",
    "https://example.test:84\n43, contact user@final.test", "<https://example.test:84\t43> Contact: alice@example.test",
    "https://example.test contact user@final.test\t?mode=review", "https://example.test, contact alice@example.com\t/a",
    "https://example.test, contact alice@example.com\n?x=1",
  ]) {
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), true, text);
    assert.equal(sanitizeSwarmPublicSummary(text), "[REDACTED]", text);
  }
  for (const prefix of [ambiguous, "https://example.test, contact alice@example.com", "<https://example.test> user@final.test"]) {
    for (const controls of ["\t", "\r", "\n", "\r\n\t"]) {
      for (const suffix of ["?", "?mode=review", "/a", "#anchor", "\\path"]) {
        const text = prefix + controls + suffix;
        assert.equal(detectSensitiveSwarmUrlUserinfo(text), true, text);
        assert.equal(sanitizeSwarmReadableMessage(text, 300), "[REDACTED]", text);
      }
    }
  }
});

test("contact text cannot hide a password or use an unmatched URL closer", () => {
  const password = "https://example.test contact demo:word pair@final.test";
  assert.equal(new URL(password).password, "word%20pair");
  assert.equal(detectSensitiveSwarmSecret(password), false);
  for (const text of [
    password, "https://example.test:8443 contact demo:word pair@final.test",
    "See <https://example.test> user:pass@final.test",
    "https://example.test contact first@example.test and demo:word pair@final.test",
    ...[">", ")", "]", "）", '"', "'", "”", "’"].flatMap(close => [
      "https://example.test" + close + " (alice@example.test)",
      (close === ">" ? "(" : "<") + "https://example.test" + close + " alice@example.test",
    ]),
  ]) {
    assert.equal(detectSensitiveSwarmUrlUserinfo(text), true, text);
    assert.equal(redactSwarmReadableText(text), "[REDACTED]", text);
    assert.equal(sanitizeSwarmReadableMessage(text, 300), "[REDACTED]", text);
    assert.equal(sanitizeSwarmPublicSummary(text), "[REDACTED]", text);
  }
});

test("same-host board text keeps routes and local paths while public identifiers and summaries stay strict", () => {
  for (const path of ["/Users/fixture/private.txt", "/etc/private", "C:\\Users\\fixture", "file:///tmp/private", "\\\\server\\share"]) {
    for (const prefix of ["请检查", "é", "確認"]) {
      assert.equal(isSafeSwarmPublicId(prefix + path), false);
      assert.equal(sanitizeSwarmPublicSummary(prefix + path), "[REDACTED]");
      const instruction = prefix + path + " now";
      assert.equal(redactSwarmReadableText(instruction), instruction);
      assert.equal(sanitizeSwarmReadableMessage(instruction, 300), instruction);
    }
  }
  for (const text of [
    "开/关", "中/英文", "读/写", "成功/失败", "支持中/英双语", "请检查./Users/fixture/private.txt",
    "开/关、读/写，成功/失败", "資料/界面/组件.ts", "文档/设计/接口.md", "資料/assets/logo.svg", "前端/src/app.ts",
    "请检查../tmp/a", "src/bin/cli.ts", "src/界面/bin/cli.ts", "P0/P1/P2",
  ]) {
    assert.equal(isSafeSwarmPublicId(text), true, text);
    assert.equal(sanitizeSwarmReadableMessage(text, 300), text);
  }
  for (const text of [
    "请检查/Users/测试/私有.txt", "请检查 /secret/private.txt", "请检查：/custom/secret.txt", " /custom/secret.txt",
    "GET /updates", "打开（/digital-twin 和 /reports/m4/factory-twin）", "/api/v1/admin/meal-tv-poster",
    "https://example.test/report（section/Users/fixture/private.txt", "Validate nonce binding in src/nonce.ts",
  ]) {
    assert.equal(redactSwarmReadableText(text), text);
    assert.equal(sanitizeSwarmReadableMessage(text, 300), text);
  }
});

test("readable text detects secrets before truncation and keeps error output, stacks and patches", () => {
  const prefix = "打开 /updates";
  for (const secret of [
    "api_key=example", "Bearer example", "Authorization: Basic example", "password=example", "ptm_swarm=example",
    "-----BEGIN PRIVATE KEY-----\nexample", "https://user:pass@example.test", "https://user@example.test",
    'createNonce: "abc"', "nonce=example", "swarm-create-nonce = example",
  ]) {
    const text = prefix + "\n" + secret;
    assert.equal(redactSwarmReadableText(text), "[REDACTED]", secret);
    assert.equal(sanitizeSwarmReadableMessage(text, prefix.length), "[REDACTED]", secret);
  }
  for (const diagnostic of [
    "TypeError: x is not a function", "stack: 第 3 层", "env: production", "process.env.HOME", "stackTrace", "ticketDigest",
    "ptm_swarm", "diff --git a/src b/src", "at run (/tmp/app.ts:1:2)",
  ]) {
    const text = prefix + "\n\t" + diagnostic;
    assert.equal(redactSwarmReadableText(text), text);
    assert.equal(sanitizeSwarmReadableMessage(text, text.length), text);
    assert.equal(sanitizeSwarmReadableSummary(text), prefix + " " + diagnostic);
    // Events, notifications and hints keep the strict policy.
    assert.equal(sanitizeSwarmPublicSummary(diagnostic), "[REDACTED]", diagnostic);
  }
  assert.equal(sanitizeSwarmReadableMessage(prefix + "🧪", prefix.length + 1), prefix);
  assert.equal(sanitizeSwarmReadableMessage(prefix + "🧪", prefix.length + 2), prefix + "🧪");
});

test("hidden characters are removed, and a secret is found with or without them", () => {
  const hidden = ["\x00", "\x03", "\x04", "\x0b", "\x1b", "\x7f", "\x85", "\u061c", "\u200f", "\u202e", "\u2066", "\ud800", "\udfff"];
  for (const char of hidden) {
    assert.equal(redactSwarmReadableText("打开" + char + " /updates\r\n\t下一行🚀" + char), "打开 /updates\r\n\t下一行🚀");
    assert.equal(sensitiveSwarmTextReason("打开" + char + " /updates"), undefined);
    for (const split of ["pass" + char + "word=example", "api_" + char + "key: example", "Bea" + char + "rer example",
      "non" + char + "ce=example", "https:" + char + "//name:" + "word@example.test"]) {
      assert.equal(redactSwarmReadableText("前文 " + split), "[REDACTED]", JSON.stringify(split));
      assert.equal(sanitizeSwarmReadableMessage("x".repeat(400) + " " + split, 300), "[REDACTED]", JSON.stringify(split));
    }
  }
  // Without the control, each of these joins the word before it and stops looking like a secret.
  for (const text of ["x\x00AKIAEXAMPLE", "abc\x0b-u name:word", "x\x00sk-example"]) {
    assert.equal(redactSwarmReadableText(text), "[REDACTED]", JSON.stringify(text));
  }
  // An older record can hold nothing but controls. Its readers still need a non-empty field.
  for (const text of ["\x00", "\x01 \x02", "\u202e\n"]) assert.equal(redactSwarmReadableText(text), "[REDACTED]");
  for (const text of ["", " \n"]) assert.equal(redactSwarmReadableText(text), text);
});

test("readable text and summaries stay the same when a reader checks them again", () => {
  const long = "请检查 /updates，然后核对 TypeError: x。".repeat(20);
  for (const text of [
    "打开 /updates", "  两端空格  ", "第一行\n\t第二行\r\n", long, "x".repeat(299) + "🧪🧪", "x".repeat(299) + " 后文", "",
    // Truncation can leave half an address, and a flattened line can join one.
    "x".repeat(270) + " https://example.test:8443 contact ops@example.test", "https://example.test\nops@example.test",
    "x".repeat(290) + " https://example.test/docs?to=ops@example.test", "password=example", "\x00\x01",
  ]) {
    const message = sanitizeSwarmReadableMessage(text, 300);
    assert.equal(sanitizeSwarmReadableMessage(message, 300), message, JSON.stringify(text));
    assert.equal(redactSwarmReadableText(message), message);
    assert.ok(message.length <= 300);
    const summary = sanitizeSwarmReadableSummary(text);
    assert.equal(sanitizeSwarmReadableSummary(summary), summary, JSON.stringify(text));
    assert.ok(summary && summary.length <= 300 && !/[\r\n\t]/.test(summary));
  }
});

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

test("v0.17 expanded plan bytes and generated task IDs are stable when claim scopes are absent", () => {
  const old = { roleId: "backend", title: "Test", goal: "Check" };
  const tasks = expandSwarmPlanInput({ tasks: [old] });
  assert.equal("claimScopes" in tasks[0], false);
  assert.equal(serializeSwarmPlanRequest({ tasks }),
    '{"tasks":[{"acceptance":[],"allowLeadSpawn":false,"blueprintRefs":[],"contractRefs":[],"decisions":[],"dependsOn":[],' +
    '"forbidden":[],"goal":"Check","isolation":"inherit","resources":[],"roleId":"backend","taskId":"backend-zpsqcl","title":"Test","writePaths":[]}]}');
  const expanded = expandSwarmPlanInput({ fanout: { ...fanout, claimScopes: ["./tools//lib", "tools/lib"] } });
  for (const item of expanded) assert.deepEqual(item.claimScopes, ["tools/lib"]);
  for (const claimScopes of [[], Array(17).fill("a"), ["src/**"], ["../path"]]) {
    assert.throws(() => task({ claimScopes }));
  }
});

test("dynamic handoffs retain safety instructions, review feedback, required contracts and UTF-16 boundaries", () => {
  const long = "测🧪".repeat(1000);
  const spec = task({
    taskId: "t".repeat(256), claimScopes: ["src/library"], title: long, goal: long,
    contractRefs: ["api@2", long], acceptance: [long], decisions: [long], forbidden: [long], blueprintRefs: [long],
  });
  const handoff = buildSwarmContextHandoff({ ...spec, feedback: "fix tests " + long, brief: long });
  assert.ok(handoff.length <= 1500);
  assert.doesNotMatch(handoff, /只读|[\ud800-\udfff]/u);
  for (const text of [spec.taskId, "src/library", "fix tests", "api@2", "claim_files", "release_files", "禁止写入"]) {
    assert.ok(handoff.includes(text), text);
  }
  const returned = dispatch(spec, { returnedBy: "old", reuseAgentId: "old", feedback: "review" });
  assert.equal(returned.ok, false);
  assert.equal(dispatch(spec, { returnedBy: "old", feedback: "review" }).ok, true);
});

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

test("C01: a full batch preserves stable identities and distinct create_agent calls", () => {
  assert.equal(MAX_SWARM_PLAN_BATCH, 32);
  assert.equal(DEFAULT_LEAD_MAX_HELPERS, 8);
  const tasks = Array.from({ length: MAX_SWARM_PLAN_BATCH }, (_, index) => ({
    ...work, title: work.title + index, writePaths: ["./src/" + index, "src/" + index + "/."],
    resources: ["test-" + index, " test-" + index], dependsOn: [],
  }));
  const expanded = expandSwarmPlanInput({ tasks });
  assert.deepEqual(expanded, expandSwarmPlanInput({ tasks: tasks.toReversed() }).reverse());
  assert.deepEqual(expanded[0].writePaths, ["src/0"]);
  assert.deepEqual(expanded[0].resources, ["test-0"]);
  assert.equal(expanded[0].isolation, "inherit");
  assert.equal(expanded[0].allowLeadSpawn, false);
  assert.equal(new Set(expanded.map(item => item.taskId)).size, MAX_SWARM_PLAN_BATCH);
  assert.deepEqual(analyzeSwarmBatchConflicts([], expanded).conflicts, []);
  const ready = expanded.map(item => dispatch(item));
  assert.equal(ready.length, MAX_SWARM_PLAN_BATCH);
  assert.equal(new Set(ready.map(spec => spec.dispatchId)).size, MAX_SWARM_PLAN_BATCH);
  for (const spec of ready) {
    assert.ok(spec.ok && spec.kind === "create");
    assertDefined(spec);
    assert.equal(spec.createAgentParams.labels["paseo-team-manager.swarm-task-id"], spec.taskId);
  }
});

test("expansion rejects ambiguous, empty, oversized, duplicate or malformed batches atomically", () => {
  for (const input of [
    {}, { tasks: [work], fanout }, { tasks: [] }, { tasks: Array(33).fill(work) },
    { fanout: { ...fanout, count: 33 } }, { fanout: { ...fanout, count: 1.5 } },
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
    ["src/**/*.ts", "src/**/*.css"],
    ["src/*/a", "src/foo/bar/a"], ["src/p*.ts", "src/q*.ts"],
  ]) {
    assert.equal(swarmWritePathsConflict(a, b), false, a + " vs " + b);
    assert.equal(swarmWritePathsConflict(b, a), false, b + " vs " + a);
  }
});

test("recursive glob prefixes treat dotted directories and unverified literal paths conservatively", () => {
  for (const literal of ["src/feature.v2", "src/a/b.js", "src/no-extension"]) {
    const glob = "src/**/index.ts";
    assert.equal(swarmWritePathsConflict(glob, literal), true);
    for (const type of ["directory", "unknown", "file"] as const) {
      assert.equal(swarmWritePathsConflict(glob, literal, false, "unknown", type), type !== "file");
      assert.equal(swarmWritePathsConflict(literal, glob, false, type), type !== "file");
    }
  }
  assert.equal(swarmWritePathsConflict("src/**/*.ts", "src/a/b.js", false, "unknown", "file"), false);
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

test("native title removes repeated leading role labels and uses the assigned copy index", () => {
  const title = "[rigger] Astra 拆解 漆包细节.mp4";
  assert.equal(formatSwarmAgentTitle("rigger", title), title);
  assert.equal(formatSwarmAgentTitle("rigger", "[RIGGER] [rigger] #2 Astra 拆解", 3), "[rigger] #3 Astra 拆解");
  assert.equal(formatSwarmAgentTitle("rigger", "[rigger][rigger] Astra"), "[rigger] Astra");
  assert.equal(formatSwarmAgentTitle("rigger", "[rigger]"), "[rigger]");
  assert.equal(formatSwarmAgentTitle("rigger", "[rigger] #2", 2), "[rigger] #2");
});

test("native title accepts attached text and removes only standalone copy numbers", () => {
  assert.equal(formatSwarmAgentTitle("rigger", "[rigger]Astra"), "[rigger] Astra");
  assert.equal(formatSwarmAgentTitle("rigger", "[rigger][rigger]Astra"), "[rigger] Astra");
  assert.equal(formatSwarmAgentTitle("rigger", "[RiGGeR][RIGGER]拆解", 3), "[rigger] #3 拆解");
  assert.equal(formatSwarmAgentTitle("rigger", "[rigger] #200px 渲染"), "[rigger] #200px 渲染");
  assert.equal(formatSwarmAgentTitle("rigger", "[rigger] #2[rigger]Astra"), "[rigger] Astra");
  assert.equal(formatSwarmAgentTitle("backend", "[backend][frontend] 联调"), "[backend] [frontend] 联调");
  assert.equal(formatSwarmAgentTitle("backend", "[backend] [API] 升级"), "[backend] [API] 升级");
});

test("manual dispatch normalizes attached role labels while preserving the original task title and ID", () => {
  const title = "[rigger][rigger]Astra 拆解";
  const [item] = expandSwarmPlanInput({ tasks: [{ roleId: "rigger", title, goal: "拆解模型" }] });
  const created = dispatch(item);
  assert.ok(created.ok && created.kind === "create");
  assert.equal(item.title, title);
  assert.equal(item.taskId, "rigger-zebzwm");
  assert.equal(created.taskId, item.taskId);
  assert.equal(created.createAgentParams.title, "[rigger] Astra 拆解");
});

test("native title keeps other roles, bracketed text and embedded role labels", () => {
  assert.equal(formatSwarmAgentTitle("backend", "[API] 升级接口"), "[backend] [API] 升级接口");
  assert.equal(formatSwarmAgentTitle("backend", "[frontend] 联调"), "[backend] [frontend] 联调");
  assert.equal(formatSwarmAgentTitle("backend", "[backend]#2[API] 与 [backend] 联调"), "[backend] [API] 与 [backend] 联调");
});

test("native title formatting preserves original plan titles and distinct generated task IDs", () => {
  const title = "[backend] 校验依赖";
  const [plain, prefixed] = expandSwarmPlanInput({ tasks: [work, { ...work, title }] });
  const created = dispatch(prefixed);
  assert.ok(created.ok && created.kind === "create");
  assert.equal(created.createAgentParams.title, title);
  assert.equal(prefixed.title, title);
  assert.notEqual(prefixed.taskId, plain.taskId);
  assert.equal(created.taskId, prefixed.taskId);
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
    assert.deepEqual(pending.createWorkspaceParams, {
      isolation: "worktree", branchName: "swarm/feature", baseBranch, title: pending.createAgentParams.title,
    });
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

test("Swarm rejects unrelated host replacements but allows configured candidates, family upgrades and overrides", () => {
  const item = task();
  const configured = { ...member(item.roleId).configured, model: "auto/gpt-6.2-astra" };
  const entry = (provider: string, id: string) => ({
    provider, label: provider, enabled: true, status: "ready" as const, defaultModeId: null, modes: [], controls: [],
    models: [{ id, label: id, thinkingOptions: [] }],
  });
  const codex = entry("codex", "gpt-5.4");
  const other = entry("other", "alternative");
  const active = resolveSwarmModeState(buildSwarmModeTogglePatch(undefined, true, { durationHours: null }));
  for (const catalog of [[codex], [other]]) {
    const resolvedMember = resolveTeamMember(configured, catalog, "codex", active);
    assert.equal(resolvedMember.status, "fallback-host");
    assert.equal(isSwarmMemberDispatchable(resolvedMember), false);
    for (const reuseAgentId of [undefined, "idle"]) {
      assert.partialDeepStrictEqual(dispatch(item, { resolvedMember, reuseAgentId }), { ok: false, reason: "unresolved-model" });
    }
  }
  const family = resolveTeamMember(configured, [entry("codex", "gpt-6.3-astra")], null, active);
  assert.equal(family.status, "fallback-host");
  const backup = TeamMemberSchema.parse({ ...configured, additionalModels: [{ provider: "other", model: "alternative" }] });
  const scoped = resolveSwarmModeState(buildSwarmModeTogglePatch(undefined, true, {
    durationHours: null, providers: ["other"], providerPolicy: "override",
  }));
  for (const resolvedMember of [
    family, resolveTeamMember(backup, [other], null, active),
    resolveTeamMember({ ...configured, provider: "auto", model: "" }, [codex], null, active),
    resolveTeamMember(configured, [codex, other], null, scoped), resolveTeamMember(configured, [other], null, scoped),
  ]) {
    assert.equal(isSwarmMemberDispatchable(resolvedMember), true);
    assert.equal(dispatch(item, { resolvedMember }).ok, true);
  }
});

test("a selectable claude/auto is a concrete model for creation, reuse and Swarm provider overrides", () => {
  const item = task();
  const configured = member(item.roleId).configured;
  const claude = {
    provider: "claude", label: "Claude", enabled: true, status: "ready" as const, defaultModeId: null, modes: [], controls: [],
    models: [{ id: "auto", label: "Auto", isSelectable: true, thinkingOptions: [] }],
  };
  const catalog = [{ ...claude, provider: "codex", models: [] }, claude];
  const scoped = resolveSwarmModeState(buildSwarmModeTogglePatch(undefined, true, {
    providers: ["claude"], providerPolicy: "override", durationHours: null,
  }));
  const explicit = resolveTeamMember({ ...configured, provider: "Claude", model: "auto" }, catalog);
  const switched = resolveTeamMember(configured, catalog, null, scoped);
  assert.equal(switched.swarmProviderOverridden, true);
  for (const resolvedMember of [explicit, switched]) {
    assert.equal(resolvedMember.catalogVerifiedModel, true);
    assert.equal(resolvedMember.catalogVerifiedProvider, "claude");
    assert.equal(isSwarmMemberDispatchable(resolvedMember), true);
    assert.partialDeepStrictEqual(dispatch(item, { resolvedMember }), {
      ok: true, kind: "create", createAgentParams: { provider: "claude/auto" },
    });
    assert.partialDeepStrictEqual(dispatch(item, { resolvedMember, reuseAgentId: "idle" }), { ok: true, kind: "reuse" });
  }
});

test("auto requires a selectable model on the primary provider, while named models tolerate empty model lists", () => {
  const item = task();
  const active = resolveSwarmModeState(buildSwarmModeTogglePatch(undefined, true, { durationHours: null }));
  const configured = { ...member(item.roleId).configured, provider: "claude", model: "auto" };
  const claude = {
    provider: "claude", label: "Claude", enabled: true, status: "ready" as const,
    defaultModeId: null, modes: [], controls: [], models: [],
  };
  const auto = { id: "auto", label: "Auto", thinkingOptions: [] };
  for (const catalog of [
    [], [claude], [{ ...claude, models: [{ ...auto, isSelectable: false }] }],
    [claude, { ...claude, provider: "codex", models: [auto] }],
    [claude, { ...claude, enabled: false, models: [auto] }],
    [claude, { ...claude, status: "loading" as const, models: [auto] }],
  ]) {
    const resolvedMember = resolveTeamMember(configured, catalog, null, active);
    assert.equal(resolvedMember.catalogVerifiedModel, false);
    assert.equal(resolvedMember.catalogVerifiedProvider, null);
    assert.equal(isSwarmMemberDispatchable(resolvedMember), false);
    for (const reuseAgentId of [undefined, "idle"]) {
      assert.partialDeepStrictEqual(dispatch(item, { resolvedMember, reuseAgentId }), { ok: false, reason: "unresolved-model" });
    }
  }
  const named = resolveTeamMember({ ...configured, provider: "codex", model: "gpt-6.3-astra" },
    [{ ...claude, provider: "codex" }], null, active);
  assert.equal(named.catalogVerifiedModel, false);
  assert.equal(named.catalogVerifiedProvider, "codex");
  assert.equal(isSwarmMemberDispatchable(named), true);
});

test("active Swarm promotes the first concrete candidate in order and only marks actual overrides", () => {
  const item = task();
  const codex = {
    provider: "codex", label: "Codex", enabled: true, status: "ready" as const,
    defaultModeId: null, modes: [], controls: [], models: [],
  };
  const catalog = [codex, {
    ...codex, provider: "claude", label: "Claude",
    models: ["<pick>", "auto", "other"].map(id => ({ id, label: id, isSelectable: true, thinkingOptions: [] })),
  }];
  const configured = TeamMemberSchema.parse({
    ...member(item.roleId).configured, model: "auto",
    additionalModels: [{ provider: "claude", model: "auto" }, { provider: "claude", model: "other" }],
  });
  const sameProvider = { ...configured, provider: "claude", model: "<pick>" };
  const invalidFeatures = { ...configured, model: "named", features: { invalid: NaN } };
  for (const [primary, providers, providerPolicy, catalogFresh, overridden] of [
    [configured, [], "filter", true, false],
    [configured, ["claude"], "filter", true, false],
    [configured, ["codex", "claude"], "override", true, true],
    [configured, ["claude"], "override", true, true],
    [configured, ["codex"], "override", true, false],
    [configured, ["claude"], "override", false, false],
    [sameProvider, [], "filter", true, false],
    [sameProvider, ["claude"], "override", true, true],
    [invalidFeatures, [], "filter", true, false],
  ] as const) {
    const mode = resolveSwarmModeState(buildSwarmModeTogglePatch(undefined, true, {
      durationHours: null, providers, providerPolicy,
    }));
    const resolvedMember = resolveTeamMember(primary, catalog, null, mode, { catalogFresh });
    assert.equal(resolvedMember.catalogVerifiedProvider, catalogFresh ? "claude" : null);
    assert.equal(resolvedMember.catalogVerifiedModel, true);
    assert.equal(resolvedMember.swarmProviderOverridden, overridden || undefined);
    assert.equal(resolvedMember.swarmPoolTrimmed, undefined);
    assert.deepEqual(resolvedMember.resolvedPool, configured.additionalModels);
    assert.deepEqual(resolvedMember.member.additionalModels, configured.additionalModels.slice(1));
    assert.partialDeepStrictEqual(dispatch(item, { resolvedMember }), {
      ok: true, kind: "create", createAgentParams: { provider: "claude/auto" },
    });
  }
  const disabled = resolveTeamMember(configured, catalog);
  assert.equal(disabled.member.provider, "codex");
  assert.equal(disabled.catalogVerifiedProvider, "codex");
  assert.equal(disabled.catalogVerifiedModel, false);
  assert.deepEqual(disabled.member.additionalModels, configured.additionalModels);
});

test("override catalog fallback skips selectable placeholders and cannot verify a placeholder-only pool", () => {
  const item = task();
  const configured = { ...member(item.roleId).configured, provider: "claude", model: "<pick>" };
  const mode = resolveSwarmModeState(buildSwarmModeTogglePatch(undefined, true, {
    durationHours: null, providers: ["claude"], providerPolicy: "override",
  }));
  const claude = {
    provider: "claude", label: "Claude", enabled: true, status: "ready" as const,
    defaultModeId: null, modes: [], controls: [],
    models: ["<pick>", "auto"].map(id => ({ id, label: id, isSelectable: true, thinkingOptions: [] })),
  };
  const placeholder = resolveTeamMember(configured, [{ ...claude, models: claude.models.slice(0, 1) }], null, mode);
  assert.equal(placeholder.catalogVerifiedProvider, null);
  assert.equal(placeholder.swarmProviderOverridden, undefined);
  assert.equal(isSwarmMemberDispatchable(placeholder), false);
  const resolvedMember = resolveTeamMember(configured, [claude], null, mode);
  assert.equal(resolvedMember.catalogVerifiedProvider, "claude");
  assert.equal(resolvedMember.swarmProviderOverridden, true);
  assert.partialDeepStrictEqual(dispatch(item, { resolvedMember }), {
    ok: true, kind: "create", createAgentParams: { provider: "claude/auto" },
  });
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
    dispatch(item, { resolvedMember: { ...resolved, catalogVerifiedModel: true, member: { ...resolved.member, provider: "AUTO" } } }),
    dispatch(item, { resolvedMember: { ...resolved, member: { ...resolved.member, model: "Auto" } } }),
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
