import type { ResolvedTeamMember } from "./catalog-defaults.ts";
import type { ResolvedModelSpec } from "./roster-timeline.ts";
import type { SubagentSyncPlan } from "./team-sync.ts";
import { AUTO_PROVIDER, LABEL_KEYS, formatProviderModel, getMemberMaxConcurrency, getMemberModelSpecs, type SessionMemberOverridesMap, type TeamMember, type TeamPreset } from "./settings.ts";

function buildModelParams(spec: ResolvedModelSpec, status?: ResolvedTeamMember["status"]) {
  const { modeId, thinkingOptionId, features } = spec;
  const automatic = spec.provider.trim().toLowerCase() === AUTO_PROVIDER;
  const incomplete = automatic || status === "fallback-caller" || !spec.model.trim();
  return {
    provider: incomplete
      ? `<请先调用 list_providers / list_models 选择${automatic ? "" : ` ${spec.provider} 的`}可用模型>`
      : formatProviderModel(spec.provider, spec.model),
    settings: {
      ...(!incomplete && modeId ? { modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(Object.keys(features).length > 0 ? { features } : {}),
    },
  };
}

export function buildMemberCreateAgentParams(member: TeamMember, presetId: string, status?: ResolvedTeamMember["status"]) {
  return {
    ...buildModelParams(member, status),
    labels: { [LABEL_KEYS.role]: member.roleId, [LABEL_KEYS.preset]: presetId },
    recommendedTitlePrefix: `[${member.roleId}] `,
  };
}

export function formatModelPoolCandidates(pool: readonly ResolvedModelSpec[]): string[] {
  if (pool.length <= 1) return [];
  return [
    "候选模型池（优先首选。仅在限流、不可用、深度推演或异构会诊时替换 `provider` 和 `settings`；同模型并行复用同一主模型，缺省 `settings` 可省）：",
    ...pool.slice(1).map((spec, index) => {
      const { provider, settings } = buildModelParams(spec);
      const params = { provider, ...(Object.keys(settings).length > 0 ? { settings } : {}) };
      return `- 候选 ${index + 2}：\`${JSON.stringify(params)}\``;
    }),
  ];
}

export interface DriftedSubagentPromptItem extends SubagentSyncPlan {
  agentId: string;
  roleId: string | null;
  title: string | null;
  provider: string;
  model: string | null;
  syncStatus: "update-in-place" | "replace-provider";
}

export function buildCommanderPrompt({ preset, cwd, workspaceId, resolvedMembers, sessionMemberOverrides = {}, driftedSubagents = [] }: {
  preset: TeamPreset;
  cwd?: string | null;
  workspaceId?: string | null;
  resolvedMembers?: readonly ResolvedTeamMember[];
  sessionMemberOverrides?: SessionMemberOverridesMap;
  driftedSubagents?: readonly DriftedSubagentPromptItem[];
}): string {
  const lines = [
    "## 当前工作区项目指挥（Commander）",
    "",
    `团队预设 ${preset.name}（\`${preset.id}\`）`,
    ...(cwd ? [`- 工作目录 \`${cwd}\``] : []),
    ...(workspaceId ? [`- 工作区 ID \`${workspaceId}\``] : []),
    "",
    "### 工作纪律",
    "",
    preset.commanderNoDirectEdit
      ? "**禁止直接修改项目业务源码文件。** 梳理需求、只读调研、定架构与接口、划分互斥文件、派发任务、审查 diff 和测试并汇报。子智能体编写及修改业务代码。"
      : "优先拆解委派，必要时可自行处理小型修改。确认接口与文件边界、审查 diff 和测试并汇报。",
    "",
    "### 常驻团队成员",
  ];

  const active = (resolvedMembers ?? preset.members.map((member) => ({
    member,
    resolvedPool: getMemberModelSpecs(member),
    status: "explicit" as const,
    fallbackReason: null,
  }))).filter(({ member }) => member.enabled);
  lines.push("`create_agent` 传入 `provider`、`settings`、`labels`，填 `title`（加 `recommendedTitlePrefix`）和 `initialPrompt`（任务目标、文件边界、契约、验收），设 `notifyOnFinish: true`。");
  if (active.length === 0) lines.push("当前预设没有常驻成员。");
  for (const resolved of active) {
    const member = resolved.member;
    const params = buildMemberCreateAgentParams(member, preset.id, resolved.status);
    const maxConcurrency = getMemberMaxConcurrency(member);
    lines.push("", `#### ${member.name}（\`${member.roleId}\`） · 最大并行 ${maxConcurrency}`);
    if (member.responsibilities.trim()) lines.push(member.responsibilities.trim());
    if (resolved.fallbackReason) lines.push(`> ${resolved.status} · ${resolved.fallbackReason}`);
    if (Object.hasOwn(sessionMemberOverrides, member.roleId.toLowerCase())) {
      lines.push("> 当前会话模型覆盖已生效，优先于预设。");
    }
    lines.push("", `\`${JSON.stringify(params)}\``);
    const candidates = formatModelPoolCandidates(resolved.resolvedPool);
    if (candidates.length > 0) lines.push("", ...candidates);
  }

  if (driftedSubagents.length > 0) {
    lines.push("", "### 待自动同步的已有子智能体", "");
    for (const item of driftedSubagents) {
      const current = formatProviderModel(item.provider, item.model ?? "");
      const updating = item.syncStatus === "update-in-place";
      const params = updating ? item.updateAgentParams : item.createAgentParams;
      lines.push(
        "", `- \`${item.agentId}\` · \`${item.roleId}\` · ${item.title ?? item.agentId} · 当前 \`${current}\` · 目标 \`${item.targetProviderModel}\` · \`${item.syncStatus}\``,
      );
      if (params) lines.push(`  \`${updating ? "update_agent" : "create_agent"}\` 参数 \`${JSON.stringify(params)}\``);
    }
  }

  const onDemand = preset.members.filter((member) => !member.enabled);
  if (onDemand.length > 0) {
    lines.push("", "### 按需角色", "按任务或用户要求启用。");
    for (const member of onDemand) {
      const description = member.responsibilities.trim();
      const override = Object.hasOwn(sessionMemberOverrides, member.roleId.toLowerCase()) ? " · 当前会话模型覆盖已生效" : "";
      const maxConcurrency = getMemberMaxConcurrency(member);
      lines.push(`- ${member.name}（\`${member.roleId}\`） · 最大并行 ${maxConcurrency}${description ? ` · ${description}` : ""}${override}`);
    }
  }

  lines.push(
    "", "### 调度与协作", "",
    '1. 按当前宿主的 MCP 调用方式使用 Paseo 工具（若工具为延迟加载则经 `call_mcp_tool(ServerName="paseo", ...)` 调用，勿臆造不存在的 `mcp_paseo_*` 工具名）；用原生 `create_agent` / `send_agent_prompt` 保留 Paseo Subagents 轨道与唤醒。',
    "2. 新建必带角色、预设 `labels`。同角色并行实例按 `[<roleId>] #2 任务简述` 命名。",
    "3. 派发或复用前查 `team_get_roster` 核对容量与同步计划，确认实时剩余槽位。**严禁超过插件设置的各角色 `最大并行` 上限。** 同一角色跨模型、跨 worktree 的运行中实例（含 `initializing`）加上本轮拟派发实例（复用与新建合计），不得超过上限。任务超出剩余槽位时须分批，等完成回调后再派下一批。禁止向 `running`/`initializing` 实例派发无关新任务。",
    "4. 优先复用目标 `provider/model` 和工作区均匹配的 `idle` 实例，同批每实例至多 1 项。优先 `in-sync`，`update-in-place` 待空闲后先 `update_agent` 再 `send_agent_prompt`。`replace-provider` 仅按实际需求新建、交接摘要并保留旧会话，勿 1:1 克隆。同模型并行用同一主模型 `create_agent` 扩容至角色上限。**任务完成后无需每次归档或销毁可复用的健康子智能体。** `idle` 会话不占并行上限，默认保留上下文供后续复用。仅用户明确要求时才归档或销毁。显式权限模式由用户选。",
    '5. 只读角色（`advisor`/`reviewer`/`explorer` 等）共享当前工作区并行。可写角色（`backend`/`frontend`/`qa`/`devops` 等）在可写文件白名单严格互斥且无构建、依赖、提交冲突时优先共享，禁止子智能体并发 `git commit` 或安装依赖。文件重叠、构建测试锁冲突或多方案竞争实现时，先用原生 `create_workspace(isolation: "worktree")` 隔离，完成后由指挥审查合入。',
    "6. 同批在单轮连续派发，复用与新建合计不得超过各角色剩余槽位，均设 `notifyOnFinish: true`，随后结束本轮等自动完成回调汇总，严禁循环轮询 `get_agent_status`。严格单向「父等子」，子结束自动回传，禁让子用 `notifyOnFinish: true` 反向 `send_agent_prompt`。子中途主动发消息须显式传 `notifyOnFinish: false`。无新任务的确认或收尾不回发，防止回声死循环。",
    "7. 用名册首选或候选 `provider/model`，严禁擅用池外高成本模型。单指挥默认至多同时运行 1 个高成本实例（`fable`、旧版 `6.0–6.2 astra` 及版本不明的 `astra`）。`gpt-6.3-astra` 及更新版按各角色并行上限正常并行。仅用户本轮明确点名要求时，才可在各角色并行上限内并行多个高成本实例。",
    "8. 按用户要求用 `team_update_member_model` 更新或重置覆盖并同步角色。运行中实例待本轮完成后再同步，覆盖重开仍生效。",
  );

  const extraInstructions = preset.commanderExtraInstructions.trim();
  if (extraInstructions) lines.push("", "### 补充指令", "", extraInstructions);
  return lines.join("\n");
}

export function buildSubagentRolePrompt({ preset, member, cwd }: {
  preset: TeamPreset;
  member: TeamMember;
  cwd?: string | null;
}): string {
  const responsibilities = member.responsibilities.trim();
  const instructions = member.rolePrompt.trim();
  return [
    `## 团队子智能体 · ${member.name}（\`${member.roleId}\`）`,
    "",
    `你是 ${preset.name}（\`${preset.id}\`）的受派成员，接受当前工作区项目指挥调度。指挥由分派任务的上级会话担任。`,
    ...(cwd ? [`- 工作目录 \`${cwd}\``] : []),
    ...(responsibilities ? ["", "### 角色职责", "", responsibilities] : []),
    ...(instructions ? ["", "### 角色指令", "", instructions] : []),
    "", "### 执行与回报", "",
    "- 按任务给定的接口契约与文件边界开展工作。需要扩大范围时，先向指挥说明依赖和影响。",
    "- 完成职责范围内的自测或只读验证，记录执行命令及结果。",
    "- 回报时列出完成事项、涉及文件、验证结果和仍需协调的事项。",
    "- **单向回报防死循环**：正常完成任务时直接输出最终汇报并结束本轮即可，Paseo 会通过完成回调自动把你的回复送达指挥，**无需再对父会话/指挥调用 `send_agent_prompt` 重复发回执**。",
    "- 如确需主动调用 `send_agent_prompt` 向父会话/指挥发进度、阻塞或询问，**必须显式传入 `notifyOnFinish: false`**（严格保持单向「父等子」，绝不「子等父」以免触发双向完成回调死循环）。收到父会话无新任务的确认或收尾消息时，直接结束本轮，不再反向调用 `send_agent_prompt` 回复。",
  ].join("\n");
}
