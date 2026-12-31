import { DEFAULT_DESKTOP_QA_SETTINGS } from "../desktop-qa-settings.ts";
import { describeHostQaLanes } from "../freefall-qa.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { evaluateSubagentSync, resolvePresetMembers, resolveTeamMember } from "../catalog-defaults.ts";
import {
  buildCommanderPrompt, buildMemberCreateAgentParams, buildSubagentRolePrompt, resolveFreefallRoleTier, type DriftedSubagentPromptItem,
} from "../prompt-builder.ts";
import { applySessionMemberOverridesToPreset, createDefaultPresets } from "../settings.ts";
import { buildSwarmModeTogglePatch, MAX_SWARM_DATE_MS, resolveSwarmModeState } from "../swarm-mode.ts";

const catalog = [
  { provider: "codex", label: "Codex", enabled: true, status: "ready" as const, defaultModeId: "full-access", modes: [{ id: "full-access", label: "Full Access" }], models: [{ id: "auto/gpt-6.2-sol", label: "Sol", isDefault: true, thinkingOptions: [{ id: "xhigh", label: "XHigh", isDefault: true }] }], controls: [{ type: "select" as const, key: "service_tier", label: "Speed", choices: [{ value: "default", label: "Default" }] }] },
  { provider: "antigravity", label: "Antigravity", enabled: true, status: "ready" as const, defaultModeId: "full-access", modes: [{ id: "full-access", label: "Full Access" }], models: [
    { id: "gemini-4-neon", label: "Neon", isDefault: true, thinkingOptions: [{ id: "high", label: "High", isDefault: true }] },
    { id: "gemini-helium", label: "Helium", thinkingOptions: [
      { id: "low", label: "Low" }, { id: "medium", label: "Medium" },
      { id: "high", label: "High", isDefault: true }, { id: "xhigh", label: "XHigh" },
    ] },
  ], controls: [] },
];

test("the commander receives both kinds of ready sync plans without permission changes", () => {
  const [preset] = createDefaultPresets();
  const target = resolveTeamMember({ ...preset.members[0], provider: "codex", model: "auto/gpt-6.2-sol", modeId: "full-access" }, catalog);
  const driftedSubagents: DriftedSubagentPromptItem[] = ["codex", "antigravity"].map((provider) => {
    const agent = { agentId: `child-${provider}`, provider, roleId: "backend", title: "Existing backend", model: "old-model", thinkingOptionId: null };
    const plan = evaluateSubagentSync(agent, target, preset.id);
    if (plan.syncStatus !== "update-in-place" && plan.syncStatus !== "replace-provider") assert.fail("Expected drift");
    return { ...agent, ...plan, syncStatus: plan.syncStatus };
  });
  const prompt = buildCommanderPrompt({ preset, driftedSubagents });
  const drift = prompt.split("### 待自动同步的已有子智能体")[1].split("### 按需角色")[0];
  assert.doesNotMatch(drift, /team_get_roster|归档或销毁/);
  assert.match(drift, /`child-codex` · `backend` · Existing backend/);
  assert.match(drift, /`child-antigravity` · `backend` · Existing backend/);
  assert.doesNotMatch(drift, /\n\n/);
  assert.match(drift, /当前 `codex\/old-model` · 目标 `codex\/auto\/gpt-6\.2-sol` · `update-in-place`/);
  assert.match(drift, /`update_agent` 参数 `{"agentId":"child-codex","settings":{"model":"auto\/gpt-6\.2-sol"}}`/);
  assert.match(drift, /当前 `antigravity\/old-model` · 目标 `codex\/auto\/gpt-6\.2-sol` · `replace-provider`/);
  assert.match(drift, /`create_agent` 参数 `{"provider":"codex\/auto\/gpt-6\.2-sol","settings":{}/);
  assert.doesNotMatch(drift, /"modeId"/);
  assert.doesNotMatch(buildCommanderPrompt({ preset }), /### 待自动同步的已有子智能体/);
});

test("fixed deadlines use the ordinary countdown and keep long countdowns inside the Swarm prompt budget", () => {
  const [preset] = createDefaultPresets();
  const nowMs = 1_800_000_000_000;
  for (const concurrencyMode of ["multiplier", "target"] as const) {
    const options = { nowMs, concurrencyMode, targetConcurrency: 128, multiplier: 16 };
    const section = (fixedExpiresAt?: number) => {
      const settings = buildSwarmModeTogglePatch(undefined, true, { ...options, fixedExpiresAt });
      const prompt = buildCommanderPrompt({ preset, swarmMode: resolveSwarmModeState(settings, nowMs) });
      return prompt.slice(prompt.indexOf("### Swarm"));
    };
    assert.equal(section(nowMs + 24 * 3_600_000), section());
    for (const deadline of [nowMs + 10_000 * 60_000, MAX_SWARM_DATE_MS]) {
      const [heading, banner, guidance] = section(deadline).split("\n");
      assert.ok(banner.includes(`剩余约${Math.ceil((deadline - nowMs) / 60_000)}分钟`));
      assert.ok((heading + "\n" + banner).length <= 240);
      assert.equal(guidance, section().split("\n")[2]);
      assert.ok(guidance.length <= 140);
    }
  }
});

test("commander marks active and on-demand session overrides without adding permission modes", () => {
  const [base] = createDefaultPresets();
  const override = { provider: "codex", model: "auto/gpt-6.2-sol" };
  const sessionMemberOverrides = { frontend: override, reviewer: override };
  const preset = applySessionMemberOverridesToPreset(base, sessionMemberOverrides);
  const { resolved } = resolvePresetMembers(preset, catalog);
  const prompt = buildCommanderPrompt({ preset, resolvedMembers: resolved, sessionMemberOverrides });
  assert.match(prompt, /前端开发.*当前会话模型覆盖已生效.*`{"provider":"codex\/auto\/gpt-6\.2-sol"}`/);
  assert.match(prompt, /代码审查官.*当前会话模型覆盖已生效/);
  assert.doesNotMatch(prompt, /"modeId"|"settings":{}/);
});

const cwd = "/tmp/dev/projects/paseo-team-manager";
const workspaceId = "ws-local";

function defaultCommander({ astraSupportsMax = false, preset = createDefaultPresets()[0], withHelium = true } = {}) {
  const [codex, antigravity] = catalog;
  const resolvedMembers = resolvePresetMembers(preset, [
    { ...codex, models: [
      ...codex.models,
      { id: "gpt-6.3-astra", label: "Astra", thinkingOptions: [
        ...codex.models[0].thinkingOptions, { id: "medium", label: "Medium" },
        ...(astraSupportsMax ? [{ id: "max", label: "Max" }] : []),
      ] },
      { id: "gpt-6-luna", label: "Luna", thinkingOptions: [{ id: "high", label: "High" }] },
    ] },
    { ...antigravity, models: [
      ...antigravity.models.filter(({ id }) => withHelium || id !== "gemini-helium"),
      { ...antigravity.models[0], id: "gemini-4-carbon", isDefault: false },
    ] },
  ]).resolved;
  const prompt = buildCommanderPrompt({ preset, resolvedMembers, cwd, workspaceId });
  return { preset, prompt };
}

test("the DevOps pool adds exactly 117 characters to the single-model Commander prompt", () => {
  for (const astraSupportsMax of [false, true]) {
    const single = defaultCommander({ astraSupportsMax, withHelium: false }).prompt;
    const dual = defaultCommander({ astraSupportsMax }).prompt;
    assert.match(single, /未用可选字段省略勿传null/);
    assert.equal(single.length, astraSupportsMax ? 2276 : 2217);
    assert.ok(single.length <= (astraSupportsMax ? 2280 : 2220), `Commander prompt grew to ${single.length} characters`);
    assert.match(single, /运维与部署.*codex\/gpt-6\.3-astra.*"thinkingOptionId":"medium"/);
    assert.equal(dual.length - single.length, 117, `DevOps pool added ${dual.length - single.length} characters`);
    assert.match(dual, /运维与部署.*antigravity\/gemini-helium.*"thinkingOptionId":"high".*\n  .*\n  - 候选 2：.*codex\/gpt-6\.3-astra.*"thinkingOptionId":"medium".*"service_tier":"default"/);
  }
});

test("Commander dispatch omits unused optional fields and shares a target across all running children", () => {
  const [preset] = createDefaultPresets();
  const swarmMode = resolveSwarmModeState(buildSwarmModeTogglePatch(undefined, true, {
    concurrencyMode: "target", targetConcurrency: 128, durationHours: null,
  }));
  const prompt = buildCommanderPrompt({ preset, swarmMode });
  assert.match(prompt, /### 常驻团队成员\n仅供手动dispatches参数核对：`create_agent`.*未用可选字段省略勿传null/);
  assert.match(prompt, /### Swarm 并行模式\n.*总上限 128.*本指挥下所有运行中子智能体合计≤128，范围内角色共享总池/);
});

test("default full-stack prompt lists four core roles, three on demand and both Advisor and DevOps pools", () => {
  const { preset, prompt } = defaultCommander();
  assert.ok(prompt.includes(`${preset.name}（${preset.id}） 目录\`${cwd}\` 工作区\`${workspaceId}\``));
  assert.match(prompt, /指挥 Commander/);
  assert.match(prompt, /严禁直接修改业务源码.*需求.*只读调研.*契约.*互斥文件边界.*派发.*diff.*测试.*汇报/);
  assert.doesNotMatch(prompt, /\n\n|recommendedTitlePrefix|"modeId"|"settings":{}/);
  const [core, remaining] = prompt.split("### 按需角色");
  const [onDemand, rules] = remaining.split("### 调度与协作");
  assert.deepEqual(Array.from(rules.matchAll(/^(\d+)\. /gm), ([, n]) => Number(n)), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(core.match(/^- /gm)?.length, 4);
  assert.equal(onDemand.match(/^- /gm)?.length, 3);
  const limits = [2, 2, 2, 1, 2, 3, 3];
  for (const [i, member] of preset.members.entries()) {
    const section = member.enabled ? core : onDemand;
    assert.ok(section.includes(`- ${member.name} ${member.roleId} 并行 ${limits[i]} ${member.responsibilities}`), member.roleId);
  }
  assert.match(core, /`create_agent`传provider\/settings.*labels: .*title: .*initialPrompt（目标\/文件边界\/契约\/验收）/);
  assert.doesNotMatch(prompt, /notifyOnFinish/);
  assert.deepEqual(Array.from(core.matchAll(/`labels: (\{.+?\})`/g), ([, json]) => JSON.parse(json)), [
    { "paseo-team-manager.role": "<roleId>", "paseo-team-manager.preset": "<presetId>" },
  ]);
  assert.ok(core.includes('title: "[<roleId>] 任务简述"'));
  assert.ok(core.includes("（并行在]后加 #2）"));
  assert.equal(core.match(/paseo-team-manager\.role/g)?.length, 1);
  assert.deepEqual(Array.from(core.matchAll(/`(\{"provider":.+?\})`/g), ([, json]) => JSON.parse(json)), [
    { provider: "codex/gpt-6.3-astra", settings: { thinkingOptionId: "xhigh", features: { service_tier: "default" } } },
    { provider: "antigravity/gemini-4-neon", settings: { thinkingOptionId: "high" } },
    { provider: "antigravity/gemini-4-carbon", settings: { thinkingOptionId: "high" } },
    { provider: "antigravity/gemini-helium", settings: { thinkingOptionId: "high" } },
    { provider: "codex/gpt-6.3-astra", settings: { thinkingOptionId: "medium", features: { service_tier: "default" } } },
  ]);
  assert.match(core, /后端开发.*codex\/gpt-6\.3-astra/);
  assert.match(core, /前端开发.*antigravity\/gemini-4-neon/);
  assert.match(core, /架构顾问.*主模型参数同backend\n  .*\n  - 候选 2：.*antigravity\/gemini-4-carbon/);
});

test("a max-capable Astra gives the advisor independent settings and keeps its Carbon candidate", () => {
  const { prompt } = defaultCommander({ astraSupportsMax: true });
  assert.match(prompt, /后端开发.*codex\/gpt-6\.3-astra.*"thinkingOptionId":"xhigh"/);
  assert.match(prompt, /架构顾问.*codex\/gpt-6\.3-astra.*"thinkingOptionId":"max".*\n  .*\n  - 候选 2：.*gemini-4-carbon.*"thinkingOptionId":"high"/);
  assert.doesNotMatch(prompt, /主模型参数同backend/);
  assert.match(prompt, /架构顾问.*沿用backend主模型参数，settings仅改`\{"thinkingOptionId":"max"\}`/);
});

test("the Blender Commander separates core and on-demand roles, lookdev and art-director pools and scene write rules", () => {
  const [, modeling] = createDefaultPresets();
  const { prompt } = defaultCommander({ astraSupportsMax: true, preset: modeling });
  const [core, remaining] = prompt.split("### 按需角色");
  const [onDemand, rules] = remaining.split("### 调度与协作");
  const roles = (section: string) => Array.from(section.matchAll(/^- \S+ (\S+) 并行 (\d+)/gm), ([, role, limit]) => [role, Number(limit)]);
  assert.match(core, /3D 建模团队（default-3d-modeling）/);
  assert.deepEqual(roles(core), [["modeler", 2], ["lookdev", 2], ["art-director", 2], ["exporter", 1]]);
  assert.deepEqual(roles(onDemand), [["rigger", 1], ["concept", 2], ["scene-scout", 3]]);
  assert.match(core, /modeler.*codex\/gpt-6\.3-astra.*"thinkingOptionId":"xhigh".*"service_tier":"default"/);
  assert.match(core, /lookdev.*主模型参数同modeler\n  .*\n  - 候选 2：.*antigravity\/gemini-4-neon.*"thinkingOptionId":"high"/);
  assert.match(core, /art-director.*codex\/gpt-6\.3-astra.*"thinkingOptionId":"max".*\n  .*\n  - 候选 2：.*antigravity\/gemini-4-carbon.*"thinkingOptionId":"high"/);
  assert.match(core, /exporter.*codex\/gpt-6-luna.*"thinkingOptionId":"high".*"service_tier":"default"/);
  assert.doesNotMatch(prompt, /"modeId"|全栈开发团队/);
  assert.ok(rules.endsWith(`### 补充指令\n${modeling.commanderExtraInstructions}`));
  const extra = modeling.commanderExtraInstructions;
  assert.ok(extra.length <= 220);
  assert.match(extra, /Blender.*单实例共享.*严禁并发写同一活跃场景或 \.blend 文件/);
  assert.match(extra, /串行写主场景.*独立.*bpy.*子资产.*按序合并.*append\/link/);
  assert.match(extra, /art-director.*scene-scout.*并行只读.*数据块/);
  assert.match(extra, /建模、材质、灯光.*多角度渲染\/截图.*art-director 视觉验收/);
  assert.match(extra, /exporter.*清理.*变换归零.*法线.*面数.*验收 GLB\/FBX\/OBJ\/STL 导出/);
});

test("only identical primary parameters are shared across roles", () => {
  const [preset] = createDefaultPresets();
  const base = { provider: "codex", model: "one", thinkingOptionId: "", modeId: "", features: {} };
  const members = preset.members.slice(0, 4).map((member) => ({ ...member, ...base }));
  const [first, second, third, fourth] = members;
  const prompt = buildCommanderPrompt({ preset: { ...preset, members: [
    first,
    { ...second, modeId: "plan" },
    { ...third, thinkingOptionId: "high" },
    { ...fourth, features: { service_tier: "default" } },
  ] } });
  assert.doesNotMatch(prompt, /主模型参数同/);
  assert.match(prompt, /backend.*`{"provider":"codex\/one"}`/);
  assert.match(prompt, /frontend.*"modeId":"plan"/);
  assert.match(prompt, /advisor.*"thinkingOptionId":"high"/);
  assert.match(prompt, /devops.*"service_tier":"default"/);
});

test("candidate lines include only the provider and settings present on that candidate", () => {
  const [preset] = createDefaultPresets();
  const member = {
    ...preset.members[0], provider: "codex", model: "one", modeId: "full-access",
    additionalModels: [
      { provider: "claude", model: "two", modeId: "", thinkingOptionId: "", features: {} },
      { provider: "codex", model: "three", modeId: "plan", thinkingOptionId: "", features: {} },
    ],
  };
  const prompt = buildCommanderPrompt({ preset: { ...preset, members: [member] } });
  assert.match(prompt, /仅限流.*不可用.*深度推演.*异构会诊.*换模型参数/);
  assert.match(prompt, /^  - 候选 2：`\{"provider":"claude\/two"\}`$/m);
  assert.match(prompt, /^  - 候选 3：`\{"provider":"codex\/three","settings":\{"modeId":"plan"\}\}`$/m);
});

test("commander examples carry permission modes only for the explicitly selected provider", () => {
  const [preset] = createDefaultPresets();
  const member = { ...preset.members[0], provider: "codex", model: "auto/gpt-6.2-sol", modeId: "full-access" };
  const configured = { ...preset, members: [member] };
  const explicit = resolvePresetMembers(configured, catalog).resolved;
  assert.equal(buildMemberCreateAgentParams(explicit[0].member, preset.id).settings.modeId, "full-access");
  assert.match(buildCommanderPrompt({ preset: configured, resolvedMembers: explicit }), /"modeId":"full-access"/);

  const fallback = resolvePresetMembers(configured, [catalog[1]]).resolved;
  assert.equal(fallback[0].status, "fallback-host");
  assert.deepEqual(buildMemberCreateAgentParams(fallback[0].member, preset.id).settings, { thinkingOptionId: "high" });
  const prompt = buildCommanderPrompt({ preset: configured, resolvedMembers: fallback });
  assert.ok(prompt.includes(`fallback-host · ${fallback[0].fallbackReason}`));
  assert.doesNotMatch(prompt, /"modeId"/);

  const auto = { ...configured, members: [{ ...preset.members[0], modeId: "full-access" }] };
  assert.doesNotMatch(buildCommanderPrompt({ preset: auto }), /"modeId"/);
});

test("seven dispatch rules preserve native tools, capacity, reuse, isolation, callbacks, cost and sync", () => {
  const { prompt } = defaultCommander();
  const [tools, capacity, reuse, isolation, callbacks, cost, sync] = prompt.split("### 调度与协作\n")[1].split("\n");
  assert.match(tools, /宿主MCP.*Paseo.*懒加载.*`call_mcp_tool\(ServerName="paseo",…\)`.*勿臆造`mcp_paseo_\*`/);
  assert.match(tools, /原生create_agent\/send_agent_prompt.*Subagents轨道与唤醒/);

  assert.match(capacity, /按注入名册，勿查list_profiles。/);
  assert.match(capacity, /派发\/复用前查`team_get_roster`.*容量与同步计划/);
  assert.match(capacity, /同角色跨模型\/worktree运行中（含initializing）\+本轮复用\+新建≤上限/);
  assert.match(capacity, /超额等回调.*忙时禁派无关任务/);

  assert.match(reuse, /优先复用同提供方\/模型\/工作区idle.*每批各≤1项/);
  assert.match(reuse, /in-sync优先.*update-in-place先同步设置。换任务改名/);
  assert.match(reuse, /复用.*idle.*换任务改名.*update_agent\(agentId, name: "\[<roleId>\] 新任务简述"\).*同任务追问\/返工保留原标题/);
  assert.match(reuse, /replace-provider按需新建.*交接摘要.*接管后归档旧会话.*勿克隆.*用户选权限模式/);
  assert.match(reuse, /同模型并行用主模型.*idle不占槽.*每角色仅留最新1个健康idle。/);
  assert.match(reuse, /多余\/已合入worktree\/closed用archive_agent。/);
  assert.match(reuse, /禁归档运行中.*下级指挥.*持桌面锁.*排队.*未合入worktree/);
  assert.doesNotMatch(prompt, /仅用户明示才归档|留旧会话/);

  assert.match(isolation, /只读共享并行/);
  assert.match(isolation, /共享写须文件白名单互斥且构建\/依赖\/提交无冲突.*禁子并发git commit或装依赖/);
  assert.match(isolation, /冲突.*测试锁.*方案竞争.*先用`create_workspace\(isolation:"worktree"\)`隔离，新分支传branchName勿传branch，基线baseBranch。指挥审查合入/);

  assert.match(callbacks, /仅父订阅子，挂接默认subscribe=true，复用先subscribe_agent，发信不改订阅。/);
  assert.match(callbacks, /同批连派即结束本轮等回调，禁轮询、反向订阅和回执。/);
  assert.match(callbacks, /忙时勿连发steer，目标作废或止损用interrupt。$/);
  assert.doesNotMatch(prompt, /notifyOnFinish/);

  assert.match(cost, /名册主备.*禁擅用池外高成本模型/);
  assert.match(cost, /单指挥fable、astra（6\.0–6\.2\/未知版）合计并行≤1/);
  assert.match(cost, /用户本轮点名或gpt-6\.3-astra起按角色上限/);

  assert.match(sync, /按用户要求.*team_update_member_model.*更新\/重置覆盖并同步.*忙则完成后.*重开有效/);
});

test("commander can make small changes when configured and receives trimmed extra instructions", () => {
  const [preset] = createDefaultPresets();
  const prompt = buildCommanderPrompt({ preset: {
    ...preset, members: [], commanderNoDirectEdit: false, commanderExtraInstructions: "  使用中文汇报。\n",
  } });
  assert.match(prompt, /可自行处理小型修改/);
  assert.doesNotMatch(prompt, /严禁直接修改/);
  assert.match(prompt, /当前预设没有常驻成员/);
  assert.ok(prompt.endsWith("### 补充指令\n使用中文汇报。"));
  assert.doesNotMatch(buildCommanderPrompt({ preset: { ...preset, commanderExtraInstructions: " \n " } }), /补充指令/);
});

test("Freefall matches only explicit role IDs, ignoring case and surrounding whitespace", () => {
  for (const role of ["qa", "test", "tester", "e2e", "verify", "verification", "gui", "desktop", "computer-use", "automation"]) {
    assert.equal(resolveFreefallRoleTier(` ${role.toUpperCase()} `), "operator", role);
  }
  for (const role of ["frontend", "ui", "web", "client", "mobile", "ux", "devops", "ops", "sre", "deploy", "release", "infra"]) {
    assert.equal(resolveFreefallRoleTier(` ${role.toUpperCase()} `), "observer", role);
  }
  const blenderRoles = createDefaultPresets()[1].members.map(({ roleId }) => roleId);
  for (const role of ["backend", "advisor", "reviewer", "explorer", ...blenderRoles, "qa-lead", "custom", "", "constructor"]) {
    assert.equal(resolveFreefallRoleTier(role), null, role);
  }
});

test("Freefall adds only the desktop dispatch section between collaboration and extra instructions", () => {
  const [base] = createDefaultPresets();
  const preset = { ...base, commanderExtraInstructions: "使用中文汇报。" };
  const hostPlatform = "darwin";
  const prompt = buildCommanderPrompt({ preset, hostPlatform });
  assert.equal(buildCommanderPrompt({ preset, hostPlatform, enableFreefallMcp: false }), prompt);
  assert.doesNotMatch(prompt, /freefall/i);
  const enabled = buildCommanderPrompt({ preset, hostPlatform, enableFreefallMcp: true });
  const section = enabled.slice(enabled.indexOf("### 桌面操作"), enabled.indexOf("\n### 补充指令"));
  assert.match(section, /team_get_roster.*角色容量.*同目标同授权.*1 个 `qa`.*前置条件.*成功证据.*清理/);
  assert.match(section, /禁拆检查点.*跨工作区.*排队.*只读.*避让/);
  assert.match(section, /多名 QA 三路并行.*Web.*bsk\/Playwright.*iOS 模拟器.*xcrun simctl \+ XCUITest\/Maestro\/Appium.*不占 Freefall 与桌面锁/);
  assert.match(section, /macOS 桌面.*Freefall MCP 独占同机锁.*maxDesktopConcurrency=1.*Freefall 看 iOS 模拟器.*桌面 QA.*切换目标或 FIFO 排队/);
  assert.match(section, /原生 Freefall.*独立浏览器.*iOS\/Android 模拟器.*模拟测试分别计分附证.*分段实测耗时或不可用/);
  assert.ok(section.length <= 1050);
  assert.ok(section.split("\n")[1].length <= 190);
  assert.equal(enabled, prompt.replace("### 补充指令", `${section}\n### 补充指令`));
  const noExtra = { ...preset, commanderExtraInstructions: "" };
  assert.equal(buildCommanderPrompt({ preset: noExtra, hostPlatform, enableFreefallMcp: true }), `${buildCommanderPrompt({ preset: noExtra, hostPlatform })}\n${section}`);
});

test("Freefall leaves all opt-out prompts and unrelated opt-in child prompts unchanged", () => {
  for (const preset of createDefaultPresets()) {
    for (const member of [...preset.members, { ...preset.members[0], roleId: "custom" }]) {
      const args = { preset, member, cwd, hostPlatform: "darwin" as const };
      const prompt = buildSubagentRolePrompt(args);
      assert.equal(buildSubagentRolePrompt({ ...args, enableFreefallMcp: false }), prompt);
      assert.doesNotMatch(prompt, /freefall/i);
      if (!["qa", "frontend", "devops"].includes(member.roleId)) {
        assert.equal(buildSubagentRolePrompt({ ...args, enableFreefallMcp: true }), prompt, member.roleId);
      }
    }
  }
});

for (const [hostPlatform, tools] of [
  ["darwin", /xcrun simctl.*adb.*macOS 桌面.*Freefall MCP/],
  ["win32", /adb.*Windows 桌面 GUI.*WinAppDriver\/FlaUI\/pywinauto/],
  ["linux", /adb.*Linux 共享桌面 GUI.*AT-SPI.*Xvfb/],
  ["other", /按宿主机 OS 动态适配.*macOS Freefall.*Windows UIA.*Linux AT-SPI/],
] as const) {
  test(`desktop QA on ${hostPlatform} uses host-specific tools and scoring in both prompts`, () => {
    const [preset] = createDefaultPresets();
    const args = { preset, hostPlatform, desktopQA: { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true } };
    const role = (roleId: string) => buildSubagentRolePrompt({ ...args, member: preset.members.find((m) => m.roleId === roleId)! });
    const { commanderLine, qaOperatorLead, scoringChannels } = describeHostQaLanes(hostPlatform);
    const commander = buildCommanderPrompt(args);
    const qa = role("qa");
    assert.ok(commander.includes(commanderLine));
    assert.ok(qa.includes(`1. ${qaOperatorLead}`));
    assert.deepEqual([...qa.matchAll(/^(\d)\. /gm)].map((m) => Number(m[1])), [1,2,3,4,5,6,7,8]);
    assert.ok(qa.split("\n").find((line) => line.startsWith("8. "))?.includes(scoringChannels));
    assert.match(qa, /team_desktop_qa_lock.*acquire.*FIFO[\s\S]*renewAfterMs[\s\S]*release/);
    for (const prompt of [commander, qa]) {
      assert.match(prompt, tools);
      assert.ok(prompt.includes(`${scoringChannels}分别计分`));
      if (hostPlatform === "win32" || hostPlatform === "linux") {
        assert.match(prompt, /本机不支持 iOS 模拟器（xcrun simctl）与 macOS 专属 Freefall.*严禁虚构工具/);
        assert.doesNotMatch(prompt, /xcrun simctl \+|原生 Freefall|freefall_(tasks|observe|run_task|act)/);
      }
    }
    if (hostPlatform !== "darwin") {
      assert.match(qa, /未安装 Freefall MCP.*本机可用桌面工具.*持锁串行.*blocked/);
      assert.match(qa, /仅 macOS 宿主已安装 Freefall MCP.*预检.*单次提交.*核验/);
      assert.match(role("frontend"), /只读观察.*避让/);
      assert.doesNotMatch(role("frontend"), /freefall_|team_desktop_qa_lock/);
    }
  });
}

test("Freefall operators receive observation, background tasks, input and verification before reporting", () => {
  const [preset] = createDefaultPresets();
  const qa = preset.members.find(({ roleId }) => roleId === "qa")!;
  for (const roleId of ["qa", "E2E"]) {
    const member = { ...qa, roleId };
    const prompt = buildSubagentRolePrompt({ preset, member, hostPlatform: "darwin", enableFreefallMcp: true });
    assert.ok(prompt.includes(`${member.rolePrompt}\n### 桌面操作（Freefall MCP）`));
    assert.match(prompt, /^1\. .*bsk\/Playwright.*iOS 模拟器直连.*xcrun simctl \+ XCUITest\/Maestro\/Appium.*单测\/API 不占 Freefall 与桌面锁.*三路并行/m);
    assert.match(prompt, /^1\. .*桌面 QA.*切换目标.*仅用 Freefall 操作 macOS 桌面或驱动 iOS 模拟器时才申请 team_desktop_qa_lock.*FIFO 排队/m);
    assert.match(prompt, /team_desktop_qa_lock.*acquire.*跨工作区.*retryAfterMs.*FIFO/);
    assert.match(prompt, /freefall_\*.*Magpie.*freefall__freefall_\*.*run_code.*缺必需工具/);
    assert.match(prompt, /freefall_tasks.*freefall_observe.*background.*Private mode.*合成标记.*独立浏览器.*已选中.*禁保存/);
    assert.match(prompt, /prepare_submit.*消耗许可.*只调用一次 freefall_run_task.*"mode":"background".*Terra.*Luna.*bind_task.*响应未知禁重发/);
    assert.match(prompt, /禁止逐帧指挥.*切 drive.*绕过确认.*付款.*权限/);
    assert.match(prompt, /截止时间.*freefall_task_status.*2s→3s→5s→8s→10s.*renew.*50s.*freefall_tasks.*check_stop.*allowed=true.*freefall_stop.*接管.*冻结/);
    assert.match(prompt, /重新 freefall_observe.*freefall_decide.*done.*中间检查点.*禁止.*倒推.*retry.*重试一次.*未知步骤.*freefall_act.*完全空闲/);
    assert.match(prompt, /脱敏报告 passed\/failed\/blocked\/unverified.*task_id.*分别计分.*清理.*焦点.*release/);
    assert.match(prompt, /^8\. .*分段实测耗时.*原生 Freefall \/ 独立浏览器 \/ iOS\/Android 模拟器 \/ 模拟测试分别计分.*持锁者.*release/m);
    assert.doesNotMatch(prompt, /freefall_set_mode|freefall_point|dry-run/);
    assert.doesNotMatch(prompt, /Commander|team_get_roster|team_update_member_model|严禁直接修改业务源码|create_agent|notifyOnFinish|### 桌面观察/);
  }
});

test("Freefall observers use read-only tools and refer desktop actions to QA", () => {
  const [preset] = createDefaultPresets();
  for (const roleId of ["frontend", "devops", "ui", "sre"]) {
    const member = preset.members.find((item) => item.roleId === roleId) ?? { ...preset.members[0], roleId };
    const prompt = buildSubagentRolePrompt({ preset, member, hostPlatform: "darwin", enableFreefallMcp: true });
    assert.ok(prompt.includes(`${member.rolePrompt}\n### 桌面观察（Freefall MCP）`));
    assert.match(prompt, /freefall_observe.*freefall_decide.*只读.*隔离.*避让.*隐私.*禁止保存或转发.*指挥派发 `qa` 串行/);
    assert.doesNotMatch(prompt, /team_desktop_qa_lock|team_get_roster|create_agent/);
    assert.doesNotMatch(prompt, /### 桌面操作|freefall_(run_task|task_status|tasks|stop|point|act|set_mode)|drive/);
  }
});

test("the member template omits blank options and supplies a title prefix", () => {
  const [preset] = createDefaultPresets();
  const member = { ...preset.members[0], provider: "codex", model: "gpt-5.4", modeId: "", thinkingOptionId: "", features: {} };
  assert.deepEqual(buildMemberCreateAgentParams(member, preset.id), {
    provider: "codex/gpt-5.4",
    settings: {},
    labels: { "paseo-team-manager.role": "backend", "paseo-team-manager.preset": "default-fullstack" },
    recommendedTitlePrefix: "[backend] ",
  });
});

test("fallback callers and incomplete specifications require model discovery and omit permission mode", () => {
  const [preset] = createDefaultPresets();
  const fallback = resolveTeamMember(preset.members[0], [], "codex");
  const blank = { ...fallback.member, model: "  ", modeId: "full-access" };
  const placeholder = "<请先调用 list_providers / list_models 选择 codex 的可用模型>";
  assert.equal(buildMemberCreateAgentParams(blank, preset.id).provider, placeholder);
  assert.deepEqual(buildMemberCreateAgentParams(blank, preset.id).settings, {});
  assert.equal(buildMemberCreateAgentParams({ ...blank, provider: "  " }, preset.id).provider,
    "<请先调用 list_providers / list_models 选择可用模型>");
  assert.equal(buildMemberCreateAgentParams({ ...blank, model: "model" }, preset.id, "fallback-caller").provider, placeholder);
  const prompt = buildCommanderPrompt({ preset, resolvedMembers: [fallback] });
  assert.ok(prompt.includes(`fallback-caller · ${fallback.fallbackReason}`));
  assert.ok(prompt.includes(`"provider":"${placeholder}"`));
  assert.doesNotMatch(prompt, /"provider":"codex"|"modeId"/);
});

test("the commander shares discovery guidance across core roles when the catalog is empty", () => {
  const [preset] = createDefaultPresets();
  for (const caller of ["antigravity", undefined]) {
    const { resolved } = resolvePresetMembers(preset, [], caller);
    const prompt = buildCommanderPrompt({ preset, resolvedMembers: resolved, cwd, workspaceId });
    assert.equal(prompt.length, caller ? 1895 : 1876);
    assert.ok(prompt.length <= 1900, `Discovery prompt grew to ${prompt.length} characters`);
    const [core] = prompt.split("### 按需角色");
    assert.equal(core.match(/list_providers \/ list_models/g)?.length, 1);
    assert.match(core, /backend、frontend、advisor、devops.*list_providers \/ list_models/);
    assert.match(core, caller ? /fallback-caller.*选择 antigravity 的可用模型/ : /unresolved.*选择可用模型/);
    assert.doesNotMatch(core, /主模型参数同|No ready|"provider"|"modeId"|reviewer|explorer/);
    for (const { member } of resolved) {
      if (member.enabled) assert.ok(core.includes(`- ${member.name} ${member.roleId} 并行 ${member.maxConcurrency} ${member.responsibilities}`));
    }
  }
});

test("model discovery groups stay separate by caller and status, preserving overrides and singleton reasons", () => {
  const [preset] = createDefaultPresets();
  const [backend, frontend, advisor, devops, reviewer] = preset.members;
  const single = resolveTeamMember({ ...reviewer, enabled: true }, []);
  const resolvedMembers = [
    resolveTeamMember(backend, [], "codex"), resolveTeamMember(frontend, [], "claude"),
    resolveTeamMember(advisor, [], "codex"), resolveTeamMember(devops, [], "claude"), single,
  ];
  const prompt = buildCommanderPrompt({
    preset: { ...preset, members: resolvedMembers.map(({ member }) => member) },
    resolvedMembers, sessionMemberOverrides: { backend: { provider: "auto", model: "" } },
  });
  assert.equal(prompt.match(/list_providers \/ list_models/g)?.length, 3);
  assert.match(prompt, /backend、advisor.*选择 codex 的可用模型/);
  assert.match(prompt, /frontend、devops.*选择 claude 的可用模型/);
  assert.match(prompt, /后端开发 backend.*当前会话模型覆盖已生效/);
  assert.ok(prompt.includes(`unresolved · ${single.fallbackReason}`));
  assert.match(prompt, /reviewer.*unresolved.*list_providers \/ list_models 选择可用模型/);
});

test("unresolved manual choices use generic creation parameters and omit stale settings", () => {
  const [preset] = createDefaultPresets();
  const manual = {
    ...preset.members[0], provider: "offline-provider", model: "removed-model", modeId: "full-access",
    thinkingOptionId: "xhigh", features: { service_tier: "default" },
  };
  const unavailable = [{ ...catalog[0], provider: manual.provider, enabled: false }];
  const unresolved = resolveTeamMember(manual, unavailable);
  assert.equal(unresolved.status, "unresolved");
  const placeholder = "<请先调用 list_providers / list_models 选择可用模型>";
  const params = buildMemberCreateAgentParams(unresolved.member, preset.id, unresolved.status);
  assert.equal(params.provider, placeholder);
  assert.deepEqual(params.settings, {});
  assert.deepEqual(buildMemberCreateAgentParams(manual, preset.id, unresolved.status), params);

  const prompt = buildCommanderPrompt({ preset, resolvedMembers: [unresolved] });
  assert.match(prompt, /后端开发 backend.*unresolved/);
  assert.ok(prompt.includes(`\`{"provider":"${placeholder}"}\``));
  assert.doesNotMatch(prompt, /offline-provider|removed-model|"settings"|modeId|thinkingOptionId|features|service_tier|full-access|xhigh/);
});

test("unresolved manual providers share generic discovery separately from caller fallback", () => {
  const [preset] = createDefaultPresets();
  const unavailable = catalog.map((entry) => ({ ...entry, enabled: false }));
  const resolvedMembers = preset.members.slice(0, 2).map((member, index) => resolveTeamMember({
    ...member, provider: catalog[index].provider, model: "removed-model", modeId: "full-access",
    thinkingOptionId: "xhigh", features: { service_tier: "default" },
  }, unavailable));
  const fallback = resolveTeamMember(preset.members[2], [], "claude");
  const prompt = buildCommanderPrompt({ preset, resolvedMembers: [...resolvedMembers, fallback] });
  assert.equal(prompt.match(/list_providers \/ list_models/g)?.length, 2);
  assert.match(prompt, /backend、frontend.*unresolved.*<请先调用 list_providers \/ list_models 选择可用模型>/);
  assert.match(prompt, /架构顾问 advisor.*fallback-caller.*选择 claude 的可用模型/);
  assert.doesNotMatch(prompt, /codex|antigravity|removed-model|"settings"|modeId|thinkingOptionId|features|service_tier|full-access|xhigh/);
});

test("host replacements keep their own reason and full parameters even when another role uses the same model", () => {
  const [preset] = createDefaultPresets();
  const [backend, frontend, advisor, devops] = preset.members;
  const host = { ...catalog[0], models: [{ ...catalog[0].models[0], id: "gpt-6.3-astra" }] };
  const replacement = resolveTeamMember({
    ...advisor, provider: "codex", model: "gpt-6.2-astra", modeId: "full-access", thinkingOptionId: "xhigh",
    features: { service_tier: "default" },
  }, [host]);
  const prompt = buildCommanderPrompt({ preset, resolvedMembers: [
    resolveTeamMember(backend, [host]), resolveTeamMember(frontend, [], "codex"), replacement, resolveTeamMember(devops, [], "codex"),
  ] });
  assert.ok(prompt.includes(`fallback-host · ${replacement.fallbackReason}`));
  assert.match(prompt, /架构顾问 advisor.*fallback-host.*gpt-6\.2-astra.*"provider":"codex\/gpt-6\.3-astra"/);
  assert.match(prompt, /frontend、devops.*list_providers \/ list_models/);
  assert.doesNotMatch(prompt, /"modeId"|主模型参数同/);
});

test("child prompts preserve role-specific instructions, boundaries and reporting within the new budget", () => {
  const [preset] = createDefaultPresets();
  for (const member of preset.members) {
    const prompt = buildSubagentRolePrompt({ preset, member, cwd });
    assert.ok(prompt.startsWith(`## 团队子智能体 · ${member.name}（\`${member.roleId}\`）`));
    assert.ok(prompt.includes(`工作目录 \`${cwd}\``));
    assert.ok(prompt.includes(`### 角色职责\n${member.responsibilities}\n### 角色指令\n${member.rolePrompt}`));
    assert.match(prompt, /接口契约和文件边界.*扩大范围前向指挥说明依赖与影响/);
    assert.match(prompt, /自测或只读验证.*记录命令与结果.*完成事项.*涉及文件.*验证结果.*待协调项/);
    assert.doesNotMatch(prompt, /Commander|team_get_roster|team_update_member_model|严禁直接修改业务源码|create_agent/);
  }
  const backend = buildSubagentRolePrompt({ preset, member: preset.members[0], cwd });
  assert.equal(backend.length, 436);
  assert.ok(backend.length <= 500);
});

test("the child reports completion through Paseo and never subscribes to the parent", () => {
  const [preset] = createDefaultPresets();
  const member = { ...preset.members[0], rolePrompt: " ", responsibilities: " " };
  const prompt = buildSubagentRolePrompt({ preset, member });
  assert.doesNotMatch(prompt, /工作目录|角色职责|角色指令|notifyOnFinish/);
  assert.match(prompt, /完成后输出最终汇报并结束本轮，由 Paseo 通知已订阅的指挥，无需另发回执。/);
  assert.match(prompt, /仅进度、阻塞、询问可用 send_agent_prompt 联系指挥，不反向订阅。/);
  assert.match(prompt, /成员，听从父会话（指挥）调度。/);
  assert.match(prompt, /不反向订阅。阶段汇报后同轮禁接长任务，需决策或可能改向先结束本轮。无新任务的确认或收尾不回复。/);
});

test("disabled Swarm and Freefall produce consistent review governance prompt bytes across all host platforms", () => {
  const hashes = ["c2559bce0591fe068d870c166843f5d8a5fd7d6dc4198e60a5099c3badf76d1d",
    "b3e4d08f4e6def82cbfe246e596e96f21e151546566d7e58bca657619bbfa774"];
  for (const [index, preset] of createDefaultPresets().entries()) {
    for (const hostPlatform of ["darwin", "win32", "linux", "other"] as const) {
      const args = { preset, hostPlatform, desktopQA: DEFAULT_DESKTOP_QA_SETTINGS, enableFreefallMcp: true };
      const commander = buildCommanderPrompt(args);
      const prompts = [commander, ...preset.members.map((member) => buildSubagentRolePrompt({ ...args, member }))];
      const serialized = JSON.stringify(prompts);
      assert.equal(Buffer.byteLength(serialized), [10931, 12319][index]);
      assert.equal(createHash("sha256").update(serialized).digest("hex"), hashes[index], hostPlatform);
    }
  }
});

test("explicit v9 disable overrides a legacy opt-in and QA sees eight ordered, policy-aware instructions", () => {
  const [preset] = createDefaultPresets();
  const member = preset.members.find((item) => item.roleId === "qa")!;
  const hostPlatform = "darwin" as const;
  const off = { preset, member, hostPlatform, desktopQA: DEFAULT_DESKTOP_QA_SETTINGS, enableFreefallMcp: true };
  assert.equal(buildCommanderPrompt(off), buildCommanderPrompt({ preset, hostPlatform }));
  assert.equal(buildSubagentRolePrompt(off), buildSubagentRolePrompt({ preset, member, hostPlatform }));
  const on = { ...off, desktopQA: { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true, strategy: "fast" as const, settleMs: 420 } };
  const qa = buildSubagentRolePrompt(on);
  assert.deepEqual([...qa.matchAll(/^(\d)\. /gm)].map((m) => Number(m[1])), [1,2,3,4,5,6,7,8]);
  assert.match(qa, /prepare_plan[\s\S]*settleMs=420/);
  assert.match(buildCommanderPrompt(on), /fast自动降级/);
});

test("v0.3 desktop prompts bind outcomes, safety, device ownership and measured verification", () => {
  const [preset] = createDefaultPresets();
  const args = { preset, hostPlatform: "darwin" as const, enableFreefallMcp: true };
  const qa = buildSubagentRolePrompt({ ...args, member: preset.members.find(m => m.roleId === "qa")! });
  const section = qa.slice(qa.indexOf("### 桌面操作")).split("\n### ")[0];
  assert.ok(section.length <= 3150);
  const longest = { ...args, desktopQA: { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true, strategy: "explore" as const, settleMs: 2000 } };
  const desktop = (prompt: string) => prompt.slice(prompt.indexOf("### 桌面操作")).split("\n### ")[0];
  const commander = desktop(buildCommanderPrompt(longest));
  assert.ok(commander.length <= 1050);
  assert.ok(commander.split("\n")[1].length <= 190);
  assert.ok(desktop(buildSubagentRolePrompt({ ...longest, member: preset.members.find(m => m.roleId === "qa")! })).length <= 3150);
  assert.equal(section.match(/^\d\. /gm)?.length, 8);
  assert.match(section, /prepare_verification.*freefall_decide/);
  assert.match(section, /滚动无变化不算到底.*最多重定位一次/);
  for (const prompt of [qa, buildCommanderPrompt(args)]) {
    assert.match(prompt, /后台启动仅一次.*禁重复 open.*新窗分批.*无进展即停.*确认暂停禁重放/);
    assert.match(prompt, /滚动核验.*额度耗尽立即停发禁重试.*valueRef.*\[typed N chars: kind\].*隐私遮蔽.*十态.*三类独立超时/);
    assert.match(prompt, /Hybrid.*Fast.*Explore.*Recover.*局部恢复/);
    assert.match(prompt, /task_id.*outcome.*done.*completed.*needs_input.*禁编造.*stopped.*unknown task.*核屏/);
    assert.match(prompt, /Private Drive.*暂停.*禁自动批准.*重发.*切 Drive.*密码/);
    assert.match(prompt, /inherit.*freefall_run_task.*decider[\s\S]*freefall_decide.*local 不算视觉核验/);
    assert.match(prompt, /同一模拟器或仿真器禁止多 QA/);
    assert.match(prompt, /调度.*内部任务.*操作至可见.*独立核验.*总耗时.*并行段禁相加.*unavailable/);
  }
  assert.match(qa, /device_acquire.*device_release.*deviceId/);
  assert.match(qa, /sync_task[\s\S]*freefall_observe.*freefall_decide.*再 freefall_observe.*verify/);
  assert.doesNotMatch(qa, /verify 携带 lunaVerification/);
});
