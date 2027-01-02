import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { resolveTeamMember } from "../catalog-defaults.ts";
import {
  buildCommanderPrompt, buildSubagentRolePrompt, formatSwarmCollabGuidance, formatSwarmModeInstructions,
} from "../prompt-builder.ts";
import { createDefaultPresets } from "../settings.ts";
import { buildSwarmModeTogglePatch, resolveSwarmModeState, type SwarmModeSettings } from "../swarm-mode.ts";

const [preset] = createDefaultPresets();
const commander = { preset, hostPlatform: "darwin" as const };
const backend = {
  ...commander, member: preset.members.find(member => member.roleId === "backend")!,
  cwd: "/tmp/dev/projects/paseo-team-manager",
};
const nowMs = 1_800_000_000_000;
const opened = buildSwarmModeTogglePatch(undefined, true, { nowMs, concurrencyMode: "target", targetConcurrency: 128 });
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

test("review governance gives every Commander the final decision in every mode", () => {
  for (const preset of [...createDefaultPresets(), { ...commander.preset, id: "custom", members: [] }]) {
    for (const swarmMode of [undefined, resolveSwarmModeState({ ...opened, enabled: false }, nowMs),
      resolveSwarmModeState(opened, opened.expiresAt!), resolveSwarmModeState({ ...opened, poolEnabled: false }, nowMs),
      resolveSwarmModeState(opened, nowMs)]) {
      const prompt = buildCommanderPrompt({ preset, swarmMode });
      const rules = prompt.split("### 调度与协作")[1];
      assert.match(rules, /审查官.*顾问.*举证.*建议.*无否决权/);
      assert.match(rules, /阻断.*返工提案.*指挥.*独立.*真实运行路径.*宿主事实.*产品意图.*最终裁决/);
      assert.match(rules, /驳回.*不可达.*极低概率竞态.*误伤正常使用.*过度校验/);
      assert.match(rules, /严宽.*产品目标.*异构复核.*请示用户.*勿盲从单一模型/);
      if (swarmMode?.active && swarmMode.configured.poolEnabled !== false) {
        assert.match(rules, /^8\. .*propose_tasks.*审查阻断.*核实真实路径.*approve_task.*reject_task.*禁照单全收/m);
      } else {
        assert.doesNotMatch(rules, /propose_tasks|approve_task|reject_task/);
      }
      if (!swarmMode?.active) assert.doesNotMatch(prompt, /swarm|claim_next|claimMode|post_tasks/i);
    }
  }
});

test("review governance keeps every built-in active role and its final line within budget", () => {
  for (const preset of createDefaultPresets()) {
    for (const member of preset.members) {
      for (const [roleKind, allowLeadSpawn, limit] of [
        ["lead", true, 62], ["lead", false, 50], ["worker", false, 50], ["helper", false, 48],
      ] as const) {
        for (const dispatchStyle of ["balanced", "aggressive"] as const) {
          const prompt = buildSubagentRolePrompt({ ...commander, preset, member, cwd: backend.cwd,
            swarmContext: { active: true, roleKind, maxDepth: 2, allowLeadSpawn, dispatchStyle } });
          const label = [preset.id, member.roleId, roleKind, dispatchStyle].join("/");
          assert.ok(prompt.includes(member.rolePrompt) && prompt.includes(member.responsibilities), label);
          assert.ok(prompt.length <= 590, label + " grew to " + prompt.length);
          const last = prompt.split("\n").at(-1)!;
          assert.match(last, /team_swarm_board/);
          assert.ok(last.length <= limit, label + " final line grew to " + last.length);
        }
      }
    }
  }
});

test("omitted, disabled and expired Swarm keep the review governance Commander and backend prompt bytes", () => {
  const base = buildCommanderPrompt(commander);
  assert.equal(base.length, 1956);
  assert.equal(sha256(base), "84001f725ff5edaaa767c424a7b1bb81fcc0df5f6faf8680c08d6185949b4bc7");
  for (const swarmMode of [
    resolveSwarmModeState({ ...opened, enabled: false, maxDepth: 1 }, nowMs),
    resolveSwarmModeState({ ...opened, enabled: false, enforceSwarmDispatch: false }, nowMs),
    resolveSwarmModeState(opened, opened.expiresAt!),
    resolveSwarmModeState({ ...opened, enforceSwarmDispatch: false }, opened.expiresAt!),
  ]) {
    assert.equal(formatSwarmCollabGuidance(swarmMode), "");
    assert.equal(buildCommanderPrompt({ ...commander, swarmMode }), base);
  }

  const child = buildSubagentRolePrompt(backend);
  assert.equal(child.length, 436);
  assert.equal(sha256(child), "e79f5e0f58ab66e9eada2b575296eff0a1d610b061a1c450106ae00efba10a67");
  for (const roleKind of ["lead", "worker", "helper"] as const) {
    const swarmContext = { active: false, roleKind, maxDepth: 2, allowLeadSpawn: true } as const;
    assert.equal(buildSubagentRolePrompt({ ...backend, swarmContext }), child);
  }
});

test("explicitly disabled Swarm preserves the fullstack and modeling prompt bundles byte for byte", () => {
  const golden = [
    { bytes: 10931, hash: "c2559bce0591fe068d870c166843f5d8a5fd7d6dc4198e60a5099c3badf76d1d" },
    { bytes: 12319, hash: "b3e4d08f4e6def82cbfe246e596e96f21e151546566d7e58bca657619bbfa774" },
  ];
  const swarmMode = resolveSwarmModeState({ ...opened, enabled: false, providers: ["codex"] }, nowMs);
  const swarmContext = { active: false, roleKind: "lead", maxDepth: 2, allowLeadSpawn: true } as const;
  for (const [index, preset] of createDefaultPresets().entries()) {
    const options = { preset, hostPlatform: "darwin" as const };
    const prompts = [
      buildCommanderPrompt({ ...options, swarmMode }),
      ...preset.members.map(member => buildSubagentRolePrompt({ ...options, member, swarmContext })),
    ];
    const serialized = JSON.stringify(prompts);
    assert.equal(Buffer.byteLength(serialized), golden[index].bytes);
    assert.equal(sha256(serialized), golden[index].hash);
  }
});

test("Commander appends one bounded collaboration line for each dispatch policy and depth", () => {
  for (const [enforceSwarmDispatch, prefix] of [
    [true, "新建一律用team_swarm_plan原子预留(禁直接create_agent)，"],
    [false, "并行优先用team_swarm_plan原子预留。服务端"],
  ] as const) {
    for (const [maxDepth, suffix] of [
      [1, "仅指挥直属派发，禁Lead再派发。"],
      [2, "开启allowLeadSpawn后Lead直派≤8个Helper，两级共享Root总池。"],
    ] as const) {
      const swarmMode = resolveSwarmModeState({ ...opened, maxDepth, enforceSwarmDispatch }, nowMs);
      const banner = formatSwarmModeInstructions(swarmMode);
      const guidance = formatSwarmCollabGuidance(swarmMode);
      const prompt = buildCommanderPrompt({ ...commander, swarmMode, enableFreefallMcp: true });
      const section = prompt.slice(prompt.indexOf("### Swarm"), prompt.indexOf("### 桌面操作")).trimEnd();
      assert.deepEqual(section.split("\n"), ["### Swarm 并行模式", banner, guidance]);
      assert.ok(("### Swarm 并行模式\n" + banner).length <= 240);
      assert.equal(guidance, prefix + "直派后勿重复创建或订阅，仅按非空dispatches手动执行。team_swarm_board查阻塞和证据。" + suffix);
      assert.ok(guidance.length <= 140, "collaboration line grew to " + guidance.length);
      assert.ok(section.length <= 382);
      assert.doesNotMatch(prompt, /复用先subscribe_agent|每实例每批≤1项|每角色仅留最新1个健康idle|超额等回调/);
    }
  }
});

test("Commander describes the active pool, isolation and configured participation limit", () => {
  const prompt = (options: Partial<SwarmModeSettings>) =>
    buildCommanderPrompt({ ...commander, swarmMode: resolveSwarmModeState({ ...opened, ...options }, nowMs) });
  const pooled = prompt({});
  assert.match(pooled, /team_swarm_plan.*pool按角色设工人数.*工人自动续领.*claimMode=collaborative.*2–8人.*只读.*独立worktree/);
  assert.match(pooled, /dependsOn串起实现→复核\/测试流水线.*跨模块约定发黑板contract/);
  assert.match(pooled, /异构会诊.*tasks\/slots\/fanout传candidate.*1主模型.*2起为花名册候选.*勿借autoDispatch:false切模型/);
  assert.doesNotMatch(prompt({ poolEnabled: false }), /传candidate/);
  assert.match(pooled, /工人直接对端协作.*勿要求「做完回我」替代黑板流转.*多视角审查\/会诊设claimMode=collaborative/);
  assert.match(prompt({ dispatchStyle: "aggressive" }), /冲突排队.*并行写用worktree/);
  assert.match(prompt({ maxParticipants: 2 }), /限2人/);
  assert.match(prompt({ maxParticipants: 4 }), /2–4人.*settlement.*all.*quorum.*review/);
  const poolGuidance = /dependsOn|黑板contract|做完回我|claimMode|settlement/;
  assert.doesNotMatch(prompt({ poolEnabled: false }), poolGuidance);
  assert.doesNotMatch(prompt({ enabled: false, poolEnabled: true }), poolGuidance);
});

test("Commander fits 32 × 64 provider names into the banner and still verifies providers outside the preview", () => {
  const many = Array.from({ length: 32 }, (_, index) => ("provider-" + index + "-").padEnd(64, "x"));
  const member = resolveTeamMember(backend.member, []);
  for (const providers of [["codex"], ["codex", "antigravity"], ["codex", "antigravity", "claude"], many]) {
    for (const providerPolicy of ["filter", "override"] as const) {
      for (const concurrencyMode of ["multiplier", "target"] as const) {
        const swarmMode = resolveSwarmModeState({ ...opened, providers, providerPolicy, concurrencyMode, multiplier: 16 }, nowMs);
        const verified = { ...member, catalogVerifiedProvider: providers.at(-1)!, swarmProviderOverridden: true };
        for (const resolvedMembers of [[], [verified]]) {
          const prompt = buildCommanderPrompt({ ...commander, swarmMode, resolvedMembers });
          const section = prompt.slice(prompt.indexOf("### Swarm")).split("\n");
          assert.equal(section.length, 3);
          const [heading, banner, guidance] = section;
          assert.ok((heading + "\n" + banner).length <= 240, banner);
          assert.ok(guidance.length <= 140);
          if (providers.length === 32) {
            assert.match(banner, /提供商：provider-0-.*…、provider-1-.*…、provider-2-.*…等32个/);
            assert.doesNotMatch(banner, /provider-3-/);
            assert.equal(formatSwarmModeInstructions(swarmMode, resolvedMembers), banner);
          } else {
            assert.ok(banner.includes("提供商：" + providers.join("、")));
            assert.doesNotMatch(banner, /…|等\d+个/);
          }
          if (concurrencyMode === "target") {
            assert.match(banner, resolvedMembers.length ? /合计≤128.*共享总池/ : /暂未生效.*当前目录未确认可用/);
          }
        }
        assert.deepEqual(swarmMode.providers, providers);
      }
    }
  }
});

type SwarmContext = NonNullable<Parameters<typeof buildSubagentRolePrompt>[0]["swarmContext"]>;

function activeBackend(context: Omit<SwarmContext, "active">, lineBudget: number) {
  const prompt = buildSubagentRolePrompt({ ...backend, swarmContext: { active: true, ...context } });
  const lines = prompt.split("\n");
  assert.equal(lines.length, 9);
  assert.ok(prompt.length <= 590, "backend prompt grew to " + prompt.length);
  assert.match(prompt, /动态写先claim_files.*共同任务各交证据/);
  assert.match(prompt, /接口发contract.*联调mention\(@toTaskId\/@toRoleId\)直连.*仅决策找指挥/);
  assert.match(prompt, /复核\/补缺按授权post_tasks.*越界propose_tasks.*闲时claim_next/);
  assert.match(prompt, /done附evidence及next=true.*续单即做.*无单或待决策结束本轮.*勿反向订阅/);
  const last = lines.at(-1)!;
  assert.match(last, /^- .*team_swarm_board/);
  assert.ok(last.length <= lineBudget, "collaboration line grew to " + last.length);
  return prompt;
}

test("an authorized Lead ends its dispatch turn before waiting for all Helper callbacks and submitting the parent", () => {
  const lead = activeBackend({ roleKind: "lead", maxDepth: 2, allowLeadSpawn: true }, 62);
  const aggressive = activeBackend({ roleKind: "lead", maxDepth: 2, allowLeadSpawn: true, dispatchStyle: "aggressive" }, 62);
  assert.match(aggressive, /主动拆细，优先fanout/);
  assert.match(lead, /直派≤8个Helper.*结束本轮等回调.*收齐汇总提交父任务.*免回执/);
  assert.doesNotMatch(lead, /等其收尾后汇报并结束本轮/);
  assert.match(lead, /team_swarm_board同步任务\/契约.*team_swarm_plan.*直派勿重复创建或订阅。$/);
});

test("workers and Leads without delegation permission can post tasks but cannot dispatch agents", () => {
  for (const context of [
    { roleKind: "worker", maxDepth: 1 },
    { roleKind: "worker", maxDepth: 2, allowLeadSpawn: true },
    { roleKind: "lead", maxDepth: 1, allowLeadSpawn: true },
    { roleKind: "lead", maxDepth: 2, allowLeadSpawn: false },
    { roleKind: "lead", maxDepth: 2 },
  ] as const) {
    const worker = activeBackend(context, 50);
    assert.match(worker, /验证后在黑板evidence记录.*无需另向指挥中转汇报.*定向推送免回执/);
    assert.match(worker, /team_swarm_board.*同步进度、契约和阻塞.*不自行派发子智能体。$/);
    assert.doesNotMatch(worker, /team_swarm_plan|create_agent|Helper/);
  }
});

test("Helpers report their own task to their parent Lead and never delegate", () => {
  const helper = activeBackend({ roleKind: "helper", maxDepth: 2, allowLeadSpawn: true }, 48);
  assert.match(helper, /team_swarm_board.*更新所领任务.*向父 Lead 汇报.*严禁再派发子智能体。$/);
  assert.doesNotMatch(helper, /team_swarm_plan|create_agent/);
});
