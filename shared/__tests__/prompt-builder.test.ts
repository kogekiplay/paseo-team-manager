import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateSubagentSync, resolvePresetMembers, resolveTeamMember } from "../catalog-defaults.ts";
import { buildCommanderPrompt, buildMemberCreateAgentParams, buildSubagentRolePrompt, type DriftedSubagentPromptItem } from "../prompt-builder.ts";
import { applySessionMemberOverridesToPreset, createDefaultPresets } from "../settings.ts";

const catalog = [
  { provider: "codex", label: "Codex", enabled: true, status: "ready" as const, defaultModeId: "full-access", modes: [{ id: "full-access", label: "Full Access" }], models: [{ id: "auto/gpt-6.2-sol", label: "Sol", isDefault: true, thinkingOptions: [{ id: "xhigh", label: "XHigh", isDefault: true }] }], controls: [{ type: "select" as const, key: "service_tier", label: "Speed", choices: [{ value: "default", label: "Default" }] }] },
  { provider: "antigravity", label: "Antigravity", enabled: true, status: "ready" as const, defaultModeId: "full-access", modes: [{ id: "full-access", label: "Full Access" }], models: [{ id: "gemini-4-neon", label: "Neon", isDefault: true, thinkingOptions: [{ id: "high", label: "High", isDefault: true }] }, { id: "gemini-4-hydrogen", label: "Hydrogen", thinkingOptions: [{ id: "medium", label: "Medium", isDefault: true }] }], controls: [] },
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
  assert.match(prompt, /`team_get_roster` 核对容量与同步计划/);
  assert.match(drift, /当前 `codex\/old-model` · 目标 `codex\/auto\/gpt-6\.2-sol` · `update-in-place`/);
  assert.match(drift, /`update_agent` 参数 `{"agentId":"child-codex","settings":{"model":"auto\/gpt-6\.2-sol"}}`/);
  assert.match(drift, /当前 `antigravity\/old-model` · 目标 `codex\/auto\/gpt-6\.2-sol` · `replace-provider`/);
  assert.match(drift, /`create_agent` 参数 `{"provider":"codex\/auto\/gpt-6\.2-sol","settings":{}/);
  assert.doesNotMatch(drift, /"modeId"/);
  assert.doesNotMatch(buildCommanderPrompt({ preset }), /### 待自动同步的已有子智能体/);
});

test("the commander sees the session override and uses live model sync instructions", () => {
  const [base] = createDefaultPresets();
  const sessionMemberOverrides = { frontend: { provider: "codex", model: "auto/gpt-6.2-sol" } };
  const preset = applySessionMemberOverridesToPreset(base, sessionMemberOverrides);
  const { resolved } = resolvePresetMembers(preset, catalog);
  const prompt = buildCommanderPrompt({ preset, resolvedMembers: resolved, sessionMemberOverrides });
  assert.match(prompt, /前端开发[\s\S]*当前会话模型覆盖已生效[\s\S]*"provider":"codex\/auto\/gpt-6\.2-sol"/);
  assert.match(prompt, /`team_get_roster` 核对容量与同步计划/);
  assert.match(prompt, /`update-in-place`.*`update_agent`.*`send_agent_prompt`/);
  assert.match(prompt, /`replace-provider`.*交接摘要并保留旧会话/);
  assert.match(prompt, /优先 `in-sync`.*`replace-provider` 仅按实际需求新建.*勿 1:1 克隆/);
  assert.match(prompt, /显式权限模式由用户选/);
  assert.match(prompt, /`team_update_member_model`.*重开仍生效/);
  assert.doesNotMatch(prompt, /"modeId"/);
});

test("the commander gets copyable native tool parameters for enabled members", () => {
  const [preset] = createDefaultPresets();
  const [codex, antigravity] = catalog;
  const resolvedMembers = resolvePresetMembers(preset, [
    { ...codex, models: [...codex.models, { ...codex.models[0], id: "gpt-6.3-astra", isDefault: false }] },
    { ...antigravity, models: [...antigravity.models, { ...antigravity.models[0], id: "gemini-4-carbon", isDefault: false }] },
  ]).resolved;
  const prompt = buildCommanderPrompt({ preset, resolvedMembers, cwd: "/tmp/project", workspaceId: "ws-123" });
  assert.match(prompt, /当前工作区项目指挥（Commander）/);
  assert.match(prompt, /禁止直接修改项目业务源码文件/);
  assert.match(prompt, /\/tmp\/project/);
  assert.match(prompt, /ws-123/);
  assert.match(prompt, /后端开发/);
  assert.match(prompt, /前端开发/);
  assert.match(prompt, /架构顾问[\s\S]*只读提供架构方案/);
  const [core, remaining] = prompt.split("### 按需角色");
  const [onDemand] = remaining.split("### 调度与协作");
  assert.match(core, /### 常驻团队成员[\s\S]*#### 运维与部署（`devops`） · 最大并行 1\n负责将验收通过的项目构建/);
  const [backend, frontend, advisor, devops, ...otherExamples] = [...core.matchAll(/^`({.+})`$/gm)]
    .map(([, json]) => JSON.parse(json));
  assert.deepEqual(backend, {
    provider: "codex/gpt-6.3-astra",
    settings: { thinkingOptionId: "xhigh", features: { service_tier: "default" } },
    labels: { "paseo-team-manager.role": "backend", "paseo-team-manager.preset": "default-fullstack" },
    recommendedTitlePrefix: "[backend] ",
  });
  assert.deepEqual(frontend, {
    provider: "antigravity/gemini-4-neon",
    settings: { thinkingOptionId: "high" },
    labels: { "paseo-team-manager.role": "frontend", "paseo-team-manager.preset": "default-fullstack" },
    recommendedTitlePrefix: "[frontend] ",
  });
  assert.deepEqual(advisor, {
    provider: "codex/gpt-6.3-astra",
    settings: { thinkingOptionId: "xhigh", features: { service_tier: "default" } },
    labels: { "paseo-team-manager.role": "advisor", "paseo-team-manager.preset": "default-fullstack" },
    recommendedTitlePrefix: "[advisor] ",
  });
  assert.deepEqual(devops, {
    provider: "codex/gpt-6.3-astra",
    settings: { thinkingOptionId: "xhigh", features: { service_tier: "default" } },
    labels: { "paseo-team-manager.role": "devops", "paseo-team-manager.preset": "default-fullstack" },
    recommendedTitlePrefix: "[devops] ",
  });
  assert.deepEqual(otherExamples, []);
  assert.doesNotMatch(prompt, /"modeId"/);
  assert.match(prompt, /### 常驻团队成员\n`create_agent`.*`title`.*`recommendedTitlePrefix`.*`initialPrompt`.*`notifyOnFinish: true`/);
  assert.equal([...prompt.matchAll(/`initialPrompt`/g)].length, 1);
  for (const text of ["按任务或用户要求启用。", "reviewer", "qa", "explorer"]) assert.ok(onDemand.includes(text));
  assert.doesNotMatch(onDemand, /`devops`/);
  const advisorText = core.split("#### 架构顾问")[1].split("#### 运维与部署")[0];
  assert.match(advisorText, /`\n\n候选模型池.*\n- 候选 2：`\{"provider":"antigravity\/gemini-4-carbon","settings":\{"thinkingOptionId":"high"\}\}`/);
  assert.equal([...prompt.matchAll(/^- 候选 /gm)].length, 1);
  for (const text of ["create_agent", "send_agent_prompt", "team_get_roster", "Subagents", "worktree", "严禁循环轮询 `get_agent_status`"]) {
    assert.ok(prompt.includes(text));
  }
  assert.match(prompt, /provider\/model/);
  assert.match(prompt, /首选或候选.*严禁擅用池外高成本模型/);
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
  const heading = prompt.split("\n").find((line) => line.startsWith("候选模型池"));
  assert.match(heading ?? "", /仅在限流、不可用、深度推演或异构会诊.*同模型并行复用同一主模型，缺省 `settings` 可省/);
  assert.doesNotMatch(heading ?? "", /并发/);
  assert.match(prompt, /^- 候选 2：`\{"provider":"claude\/two"\}`$/m);
  assert.match(prompt, /^- 候选 3：`\{"provider":"codex\/three","settings":\{"modeId":"plan"\}\}`$/m);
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
  assert.doesNotMatch(buildCommanderPrompt({ preset: configured, resolvedMembers: fallback }), /"modeId"/);

  const auto = { ...configured, members: [{ ...preset.members[0], modeId: "full-access" }] };
  assert.doesNotMatch(buildCommanderPrompt({ preset: auto }), /"modeId"/);
});

test("the commander's first dispatch rule uses the host's MCP conventions and preserves native collaboration", () => {
  const [preset] = createDefaultPresets();
  const prompt = buildCommanderPrompt({ preset });
  assert.match(prompt, /### 调度与协作\n\n1\. 按当前宿主的 MCP 调用方式使用 Paseo 工具.*`call_mcp_tool\(ServerName="paseo", \.\.\.\)`.*勿臆造不存在的 `mcp_paseo_\*`.*用原生 `create_agent` \/ `send_agent_prompt` 保留 Paseo Subagents 轨道与唤醒。/);
});

test("the commander gets role capacity, dispatch and worktree guidance with a high-cost soft limit", () => {
  const [preset] = createDefaultPresets();
  const prompt = buildCommanderPrompt({ preset, resolvedMembers: resolvePresetMembers(preset, catalog).resolved });
  assert.match(prompt, /^#### 后端开发（`backend`） · 最大并行 2$/m);
  assert.match(prompt, /^#### 前端开发（`frontend`） · 最大并行 2$/m);
  assert.match(prompt, /^#### 架构顾问（`advisor`） · 最大并行 2$/m);
  assert.match(prompt, /^#### 运维与部署（`devops`） · 最大并行 1$/m);
  assert.match(prompt, /^- 代码审查官（`reviewer`） · 最大并行 2 · /m);
  assert.match(prompt, /^- 测试与验收（`qa`） · 最大并行 1 · /m);
  assert.match(prompt, /^- 代码库侦察员（`explorer`） · 最大并行 3 · /m);
  assert.deepEqual(Array.from(prompt.matchAll(/^(\d+)\. /gm), ([, number]) => Number(number)), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.match(prompt, /新建必带角色、预设 `labels`.*`\[<roleId>\] #2 任务简述`/);
  assert.match(prompt, /`team_get_roster`.*实时剩余槽位.*严禁超过插件设置的各角色 `最大并行` 上限/);
  assert.match(prompt, /同一角色跨模型、跨 worktree 的运行中实例.*本轮拟派发实例（复用与新建合计），不得超过上限/);
  assert.match(prompt, /任务超出剩余槽位时须分批，等完成回调后再派下一批/);
  assert.match(prompt, /禁止向 `running`\/`initializing` 实例派发无关新任务/);
  assert.match(prompt, /工作区均匹配的 `idle` 实例，同批每实例至多 1 项/);
  assert.match(prompt, /同一主模型 `create_agent` 扩容至角色上限/);
  assert.match(prompt, /任务完成后无需每次归档或销毁可复用的健康子智能体/);
  assert.match(prompt, /`idle` 会话不占并行上限，默认保留上下文供后续复用。仅用户明确要求时才归档或销毁/);
  assert.match(prompt, /只读角色.*共享当前工作区并行/);
  assert.match(prompt, /可写角色（`backend`\/`frontend`\/`qa`\/`devops` 等）/);
  assert.match(prompt, /可写文件白名单严格互斥且无构建、依赖、提交冲突时优先共享/);
  assert.match(prompt, /禁止子智能体并发 `git commit` 或安装依赖/);
  assert.match(prompt, /文件重叠、构建测试锁冲突或多方案竞争实现时.*`create_workspace\(isolation: "worktree"\)`.*审查合入/);
  assert.match(prompt, /单指挥默认至多同时运行 1 个高成本实例（`fable`、旧版 `6\.0–6\.2 astra` 及版本不明的 `astra`）/);
  assert.match(prompt, /`gpt-6\.3-astra` 及更新版按各角色并行上限正常并行/);
  assert.match(prompt, /仅用户本轮明确点名要求时，才可在各角色并行上限内并行多个高成本实例/);
});

test("the commander keeps completion callbacks one-way and stops acknowledgement loops", () => {
  const [preset] = createDefaultPresets();
  const prompt = buildCommanderPrompt({ preset });
  const callbackRule = prompt.match(/^6\. .+$/m)?.[0] ?? "";
  assert.match(callbackRule, /同批在单轮连续派发，复用与新建合计不得超过各角色剩余槽位，均设 `notifyOnFinish: true`.*结束本轮等自动完成回调.*单向「父等子」/);
  assert.match(callbackRule, /子结束自动回传/);
  assert.match(callbackRule, /禁让子用 `notifyOnFinish: true` 反向 `send_agent_prompt`/);
  assert.match(callbackRule, /主动发消息须显式传 `notifyOnFinish: false`/);
  assert.match(callbackRule, /无新任务的确认或收尾不回发，防止回声死循环/);
});

test("commander can make small changes when configured and receives trimmed extra instructions", () => {
  const [preset] = createDefaultPresets();
  const prompt = buildCommanderPrompt({ preset: {
    ...preset, members: [], commanderNoDirectEdit: false, commanderExtraInstructions: "  使用中文汇报。\n",
  } });
  assert.match(prompt, /可自行处理小型修改/);
  assert.doesNotMatch(prompt, /禁止直接修改/);
  assert.match(prompt, /当前预设没有常驻成员/);
  assert.ok(prompt.endsWith("### 补充指令\n\n使用中文汇报。"));
  assert.doesNotMatch(buildCommanderPrompt({ preset: { ...preset, commanderExtraInstructions: " \n " } }), /补充指令/);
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
  assert.equal(buildMemberCreateAgentParams({ ...blank, model: "model" }, preset.id, "fallback-caller").provider, placeholder);
  const prompt = buildCommanderPrompt({ preset, resolvedMembers: [fallback] });
  assert.ok(prompt.includes(`"provider":"${placeholder}"`));
  assert.doesNotMatch(prompt, /"provider":"codex"|"modeId"/);
});

test("the child prompt contains role duties, file boundaries and reporting", () => {
  const [preset] = createDefaultPresets();
  const [backend, , , devops] = preset.members;
  for (const member of [backend, devops]) {
    const prompt = buildSubagentRolePrompt({ preset, member, cwd: "/tmp/repo" });
    for (const text of [member.name, member.roleId, member.responsibilities, member.rolePrompt, "/tmp/repo", "文件边界", "自测", "涉及文件", "验证结果"]) {
      assert.ok(prompt.includes(text));
    }
    assert.doesNotMatch(prompt, /Commander|team_get_roster|team_update_member_model|禁止直接修改项目业务源码文件|create_agent/);
  }
});

test("the child reports completion through Paseo and disables callbacks on necessary parent messages", () => {
  const [preset] = createDefaultPresets();
  const prompt = buildSubagentRolePrompt({ preset, member: preset.members[0] });
  const [completion, proactive] = prompt.split("\n").slice(-2);
  assert.match(completion, /单向回报防死循环.*输出最终汇报并结束本轮.*通过完成回调自动把你的回复送达指挥/);
  assert.match(completion, /无需再对父会话\/指挥调用 `send_agent_prompt` 重复发回执/);
  assert.match(proactive, /主动调用 `send_agent_prompt` 向父会话\/指挥.*必须显式传入 `notifyOnFinish: false`/);
  assert.match(proactive, /无新任务的确认或收尾消息时，直接结束本轮，不再反向调用 `send_agent_prompt`/);
});
