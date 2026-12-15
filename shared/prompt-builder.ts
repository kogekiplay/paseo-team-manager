import type { ResolvedTeamMember } from "./catalog-defaults.ts";
import type { ResolvedModelSpec } from "./roster-timeline.ts";
import type { SubagentSyncPlan } from "./team-sync.ts";
import { AUTO_PROVIDER, LABEL_KEYS, formatProviderModel, getMemberMaxConcurrency, getMemberModelSpecs, type SessionMemberOverridesMap, type TeamMember, type TeamPreset } from "./settings.ts";

function buildModelParams(spec: ResolvedModelSpec, status?: ResolvedTeamMember["status"]) {
  const { modeId, thinkingOptionId, features } = spec;
  const automatic = spec.provider.trim().toLowerCase() === AUTO_PROVIDER;
  const unresolved = status === "unresolved";
  const incomplete = automatic || status === "fallback-caller" || unresolved || !spec.model.trim();
  const omitProvider = automatic || unresolved || !spec.provider.trim();
  return {
    provider: incomplete
      ? `<请先调用 list_providers / list_models 选择${omitProvider ? "" : ` ${spec.provider} 的`}可用模型>`
      : formatProviderModel(spec.provider, spec.model),
    settings: unresolved ? {} : {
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

function formatModelParams({ provider, settings }: ReturnType<typeof buildModelParams>) {
  return JSON.stringify(Object.keys(settings).length ? { provider, settings } : { provider });
}

const candidatePolicy = "仅限流/不可用/深度推演/异构会诊时换模型参数";

function candidateLines(pool: readonly ResolvedModelSpec[]) {
  return pool.slice(1).map((spec, index) => `- 候选 ${index + 2}：\`${formatModelParams(buildModelParams(spec))}\``);
}

export function formatModelPoolCandidates(pool: readonly ResolvedModelSpec[]): string[] {
  if (pool.length <= 1) return [];
  return [
    `默认用首选，同模型并行复用主模型。${candidatePolicy}（\`provider\` 和 \`settings\`，空 \`settings\` 可省）。`,
    ...candidateLines(pool),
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

export type FreefallRoleTier = "operator" | "observer";

const freefallOperators = new Set([
  "qa", "test", "tester", "e2e", "verify", "verification", "gui", "desktop", "computer-use", "automation",
]);
const freefallObservers = new Set([
  "frontend", "ui", "web", "client", "mobile", "ux", "devops", "ops", "sre", "deploy", "release", "infra",
]);

export function resolveFreefallRoleTier(roleId: string): FreefallRoleTier | null {
  const role = roleId.trim().toLowerCase();
  if (freefallOperators.has(role)) return "operator";
  if (freefallObservers.has(role)) return "observer";
  return null;
}

const freefallRoleInstructions: Record<FreefallRoleTier, readonly string[]> = {
  operator: [
    "### 桌面操作（Freefall MCP）",
    "- 按宿主 MCP 直连 `freefall_*` 或经 Magpie 调用 `freefall__freefall_*` / `call_mcp_tool`。首次 `freefall_observe` 若返回 `no screen frame`，待捕获端就绪后重试。",
    "- 用 `freefall_observe` 获取最新画面（JPEG）、`mode` 与 `tasks`，用 `freefall_decide` 做无副作用的断言、选择或打分。",
    "- 优先以 `dry-run` 或 `background` 调用 `freefall_run_task`，用 `freefall_task_status` / `freefall_tasks` 跟踪、`freefall_stop` 中止。仅在应用显式授权时使用 `drive`，空闲时可用 `freefall_set_mode` 切换模式。",
    "- 短步鼠标操作优先用 `freefall_point`，精确点击和输入序列用 `freefall_act`，坐标以观察返回的 JPEG 像素为准。",
    "- 每次关键操作后须用 `freefall_observe` 或 `freefall_decide` 验证画面变化，严禁盲操作。桌面操作串行执行，避免争抢屏幕焦点。",
  ],
  observer: [
    "### 桌面观察（Freefall MCP）",
    "- 按宿主 MCP 调用 `freefall_observe` / `freefall_decide`（或经 Magpie `freefall__freefall_*` / `call_mcp_tool`），只读观察桌面界面渲染或上线后应用状态。",
    "- 需要多步桌面点击输入、后台驱动或完整 GUI 端到端验收时，回报指挥派发 `qa` 串行执行，避免并发争抢屏幕焦点。",
  ],
};

export function buildCommanderPrompt({
  preset, cwd, workspaceId, resolvedMembers, sessionMemberOverrides = {}, driftedSubagents = [], enableFreefallMcp = false,
}: {
  preset: TeamPreset;
  cwd?: string | null;
  workspaceId?: string | null;
  resolvedMembers?: readonly ResolvedTeamMember[];
  sessionMemberOverrides?: SessionMemberOverridesMap;
  driftedSubagents?: readonly DriftedSubagentPromptItem[];
  enableFreefallMcp?: boolean;
}): string {
  const labels = { [LABEL_KEYS.role]: "<roleId>", [LABEL_KEYS.preset]: "<presetId>" };
  const lines = [
    "## 指挥 Commander",
    [`${preset.name}（${preset.id}）`, cwd && `目录\`${cwd}\``, workspaceId && `工作区\`${workspaceId}\``].filter(Boolean).join(" "),
    preset.commanderNoDirectEdit
      ? "严禁直接修改业务源码。仅梳理需求、只读调研、定架构/契约与互斥文件边界、派发、审diff和测试、汇报。"
      : "优先委派，必要时可自行处理小型修改。确认契约与文件边界、审diff和测试并汇报。",
    "### 常驻团队成员",
    `\`create_agent\`传provider/settings、\`labels: ${JSON.stringify(labels)}\`、\`title: "[<roleId>] 任务简述"\`（并行\`[<roleId>] #2 任务简述\`）、initialPrompt（目标/文件边界/契约/验收）。派发均设\`notifyOnFinish: true\``,
  ];

  function memberLine(member: TeamMember) {
    return [
      `- ${member.name} ${member.roleId} 并行 ${getMemberMaxConcurrency(member)}`,
      member.responsibilities.trim(),
      Object.hasOwn(sessionMemberOverrides, member.roleId.toLowerCase()) && "当前会话模型覆盖已生效，优先于预设",
    ].filter(Boolean).join(" ");
  }

  const active = (resolvedMembers ?? preset.members.map((member) => ({
    member,
    resolvedPool: getMemberModelSpecs(member),
    status: "explicit" as const,
    fallbackReason: null,
  }))).filter(({ member }) => member.enabled);
  if (active.length === 0) lines.push("当前预设没有常驻成员。");

  const discoveryGroups = new Map<string, { status: string; placeholder: string; roleIds: string[] }>();
  const prepared = active.map((item) => {
    const { member, status } = item;
    const params = buildModelParams(member, status);
    if (status !== "fallback-caller" && status !== "unresolved") return { ...item, params, discovery: undefined };
    const key = `${status}:${params.provider}`;
    const discovery = discoveryGroups.get(key) ?? { status, placeholder: params.provider, roleIds: [] };
    discovery.roleIds.push(member.roleId);
    discoveryGroups.set(key, discovery);
    return { ...item, params, discovery };
  });

  const firstRoleByParams = new Map<string, string>();
  for (const { member, status, fallbackReason, resolvedPool, params, discovery } of prepared) {
    if (discovery && discovery.roleIds.length > 1) {
      const settings = Object.keys(params.settings).length ? ` \`${JSON.stringify({ settings: params.settings })}\`` : "";
      lines.push(memberLine(member) + settings);
      continue;
    }
    const json = formatModelParams(params);
    const shareable = !discovery && status !== "fallback-host" && resolvedPool.length > 0 && member.model.trim() !== "";
    const firstRole = shareable && firstRoleByParams.get(json);
    if (shareable && !firstRole) firstRoleByParams.set(json, member.roleId);
    // The diagnostic for a failed manual choice names the unavailable provider and model.
    const reason = status === "unresolved" && member.provider.trim().toLowerCase() !== AUTO_PROVIDER
      ? "手动配置不可用，且未找到可用的回退模型。"
      : fallbackReason;
    lines.push([
      memberLine(member),
      reason && `（${status} · ${reason}）`,
      firstRole ? `主模型参数同${firstRole}` : `\`${json}\``,
    ].filter(Boolean).join(" "));
    if (resolvedPool.length > 1) {
      lines.push(`  ${candidatePolicy}`, ...candidateLines(resolvedPool).map((line) => `  ${line}`));
    }
  }
  for (const { status, placeholder, roleIds } of discoveryGroups.values()) {
    if (roleIds.length > 1) lines.push(`${roleIds.join("、")}（${status}）未匹配可用模型，请按角色分别选择。\`${placeholder}\``);
  }

  if (driftedSubagents.length > 0) {
    lines.push("### 待自动同步的已有子智能体");
    for (const item of driftedSubagents) {
      const current = formatProviderModel(item.provider, item.model ?? "");
      const updating = item.syncStatus === "update-in-place";
      const params = updating ? item.updateAgentParams : item.createAgentParams;
      lines.push(
        `- \`${item.agentId}\` · \`${item.roleId}\` · ${item.title ?? item.agentId} · 当前 \`${current}\` · 目标 \`${item.targetProviderModel}\` · \`${item.syncStatus}\``,
      );
      if (params) lines.push(`  \`${updating ? "update_agent" : "create_agent"}\` 参数 \`${JSON.stringify(params)}\``);
    }
  }

  const onDemand = preset.members.filter((member) => !member.enabled);
  if (onDemand.length > 0) {
    lines.push("### 按需角色", ...onDemand.map(memberLine));
  }

  lines.push(
    "### 调度与协作",
    '1. 按宿主MCP调用Paseo，延迟加载用`call_mcp_tool(ServerName="paseo", ...)`，勿臆造`mcp_paseo_*`。原生create_agent/send_agent_prompt保留Subagents轨道与唤醒。',
    "2. 派发/复用前查 `team_get_roster` 核对容量与同步计划。严守实时槽位。同角色跨模型/worktree运行中（含initializing）+本轮复用+新建≤并行上限。超额分批等回调，禁向忙碌实例派无关任务。",
    "3. 优先复用提供方、模型、工作区相同的idle，每实例每批≤1项。in-sync优先，update-in-place待空闲先update_agent再派，replace-provider按需新建、交接摘要、留旧会话，勿1:1克隆。同模型并行用主模型扩至上限。健康idle不占槽，保留上下文，仅用户明示才归档/销毁。显式权限模式由用户选。",
    '4. 只读角色（如advisor/reviewer/explorer）共享工作区并行。可写仅文件白名单严格互斥且无构建/依赖/提交冲突时共享，禁子并发git commit或装依赖。冲突（含测试锁、方案竞争）先用原生`create_workspace(isolation: "worktree")`隔离，指挥审查合入。',
    "5. 同批单轮连续派发，立即结束本轮等回调，禁轮询get_agent_status。仅父等子，禁反向回调。子中途发信须显式`notifyOnFinish: false`，无新任务确认/收尾不回发。",
    "6. 用名册首选/备选，禁擅用池外高成本模型。单指挥高成本（fable、6.0–6.2或版本不明的astra）默认并行≤1，除非用户本轮明确点名，仍受角色上限。gpt-6.3-astra起按角色上限并行。",
    "7. 按用户要求用team_update_member_model更新/重置覆盖并同步角色，运行中待完成再同步，覆盖重开有效。",
  );

  if (enableFreefallMcp) {
    lines.push(
      "### 桌面操作（Freefall MCP）",
      "已启用 Freefall MCP 桌面能力。涉及屏幕观察、后台 GUI 操作、点击输入与桌面端到端验收时，优先派发 `qa`（桌面操作单实例串行，避免多会话并发争抢屏幕与焦点）；`frontend`/`devops` 可按需只读观察界面或上线后桌面状态。",
    );
  }

  const extraInstructions = preset.commanderExtraInstructions.trim();
  if (extraInstructions) lines.push("### 补充指令", extraInstructions);
  return lines.join("\n");
}

export function buildSubagentRolePrompt({ preset, member, cwd, enableFreefallMcp = false }: {
  preset: TeamPreset;
  member: TeamMember;
  cwd?: string | null;
  enableFreefallMcp?: boolean;
}): string {
  const responsibilities = member.responsibilities.trim();
  const instructions = member.rolePrompt.trim();
  const tier = enableFreefallMcp ? resolveFreefallRoleTier(member.roleId) : null;
  return [
    `## 团队子智能体 · ${member.name}（\`${member.roleId}\`）`,
    `${preset.name}（\`${preset.id}\`）成员，听从派发任务的父会话（指挥）调度。`,
    ...(cwd ? [`工作目录 \`${cwd}\``] : []),
    ...(responsibilities ? ["### 角色职责", responsibilities] : []),
    ...(instructions ? ["### 角色指令", instructions] : []),
    ...(tier ? freefallRoleInstructions[tier] : []),
    "### 执行与回报",
    "- 遵守接口契约和文件边界，扩大范围前向指挥说明依赖与影响。",
    "- 自测或只读验证，记录命令与结果。汇报完成事项、涉及文件、验证结果和待协调项。",
    "- **单向回报防死循环**。完成后直接输出最终汇报并结束本轮。Paseo 自动回传指挥，无需再用 `send_agent_prompt` 发回执。",
    "- 中途确需向指挥发进度、阻塞或询问时，`send_agent_prompt` 必须显式传 `notifyOnFinish: false`。收到无新任务的确认或收尾，直接结束本轮，不回复。",
  ].join("\n");
}
