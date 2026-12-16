import { DEFAULT_DESKTOP_QA_SETTINGS, type DesktopQaSettings } from "./desktop-qa-settings.ts";
import { desktopQaPollDelaysMs, resolveFreefallRoleTier, type FreefallRoleTier } from "./freefall-qa.ts";
export { resolveFreefallRoleTier, type FreefallRoleTier } from "./freefall-qa.ts";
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

const freefallRoleInstructions: Record<FreefallRoleTier, readonly string[]> = {
  operator: [
    "### 桌面操作（Freefall MCP）",
    '1. 一次规划完整场景，写清场景 ID、授权范围、目标应用与页面标识、前置条件、合成数据、有序步骤与副作用、检查点与成功证据、禁止动作、停止条件和清理。先用 team_desktop_qa_lock(action="acquire") 取得同机跨工作区锁，保存租约与轮次。占用则按 retryAfterMs 用 status 等 FIFO，禁止抢占。缺锁不执行。',
    "2. 动态发现直连 freefall_* 或 Magpie freefall__freefall_*（含 run_code 同名路由）。按路由与会话分组，缺必需工具即阻塞，禁止虚构 AX 工具。",
    "3. 先 freefall_tasks 确认无活动任务或待执行命令，再 freefall_observe 核对 background、Private mode 绑定专用测试应用、页面及合成标记。网页须用独立浏览器应用，仅一个目标标签且已选中，不假设后台标签可见。无关应用、整屏隐私、空帧、错误标签或缺权限立即停止并报告，禁保存或转发无关画面。",
    "4. prepare_plan 提交场景、预检与 discovery，按 workflowTarget 查已验证流程，或提供脱敏 semanticPlan。fast 用 prepare_batch 由可信适配器一次执行同界面 freefall_act，禁止自行重发。record_batch 按 batchId 检测变化并等稳定，新界面重新解析，异常仅重定位未执行步骤，禁止重放副作用。",
    '5. 无可靠 AX 表或陌生页面按返回策略降级 explore。team_desktop_qa_lock(action="prepare_submit") 先消耗许可，严格按返回参数只调用一次 freefall_run_task({"mode":"background","text":"<完整场景>"})。省略 provider/decider，沿用本机 Terra 规划与官方 Luna 决策。立即 bind_task 绑定数字 task_id，响应未知禁重发。定位、等待、重规划与逐步风险判断交 Freefall。外层禁止逐帧指挥、逐次点击、自动重提、切 drive、绕过确认、操作生产数据、发消息、付款或改权限。',
    `6. 设总截止时间，以 freefall_task_status(id=task_id) 按 ${desktopQaPollDelaysMs.map((ms) => ms / 1000 + "s").join("→")} 退避，随后每 10s 轮询，按 renewAfterMs 定期 renew。Magpie run_code 限 50s 且无定时器，勿在单次调用中等待。超时或目标异常先重新查 freefall_tasks，立即用 team_desktop_qa_lock(action="check_stop") 核验仍持有本轮租约、唯一活动任务是自己绑定的 ID 且无未知命令，仅 allowed=true 可 freefall_stop。用户接管立即冻结，禁输入、抢焦点、重提或停止任务，直接 release(reason="user-takeover")，未确认空闲标记 externalTaskStillRunning。`,
    "7. 结束后重新 freefall_observe 取新帧并确认目标，按 questions 调 freefall_decide 一次批量核验，verify 携带 lunaVerification 综合画面、控件与断言，陌生页面仅凭完整 stepEvidence 与匹配的 semanticPlan 申请复用，冲突或低置信度须复核。done/ok 不能单独判通过，中间检查点须有对应证据，禁止由终态倒推。阻塞先保存已验证进度并诊断，仅原授权内可用 prepare_submit 带 retry 和逐步进度重试一次，只执行确认未执行且安全的剩余步骤，剔除已执行或副作用未知步骤。手动 freefall_act 仅限完全空闲时单步定位或用户指定操作，先用 status.singleStep 核准，禁止与整项任务并发。",
    "8. 脱敏报告 passed/failed/blocked/unverified，列应用版本、目标、实际策略与降级原因、分段实测耗时（缺失标不可用）、task_id、证据及未覆盖项。原生 Freefall / 独立浏览器 / 模拟测试分别计分。只清理本次创建的测试资源，安全时恢复原模式与焦点，接管后不操作。完成、失败、取消或异常均须 release，附 report，未确认空闲标记 externalTaskStillRunning。",
  ],
  observer: [
    "### 桌面观察（Freefall MCP）",
    "- 仅用 freefall_observe / freefall_decide 只读观察已隔离的测试目标。有活动任务时避让，遇无关或隐私画面立即停止，禁止保存或转发。多步桌面操作交指挥派发 `qa` 串行执行。",
  ],
};

export function buildCommanderPrompt({
  preset, cwd, workspaceId, resolvedMembers, sessionMemberOverrides = {}, driftedSubagents = [], desktopQA, enableFreefallMcp = false,
}: {
  preset: TeamPreset;
  cwd?: string | null;
  workspaceId?: string | null;
  resolvedMembers?: readonly ResolvedTeamMember[];
  sessionMemberOverrides?: SessionMemberOverridesMap;
  driftedSubagents?: readonly DriftedSubagentPromptItem[];
  enableFreefallMcp?: boolean;
  desktopQA?: DesktopQaSettings;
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

  if (desktopQA?.enabled ?? enableFreefallMcp) {
    lines.push(
      "### 桌面操作（Freefall MCP）",
      `查team_get_roster 桌面占用与角色容量。同目标同授权只派 1 个 \`qa\`，含应用页、前置条件、数据、有序步骤、检查点、断言及成功证据、禁令、恢复与超时清理。持同机锁按${desktopQA?.strategy ?? "hybrid"}自动降级。禁拆检查点、抢占、虚构工具，跨工作区占用时原QA排队。原生 Freefall/独立浏览器/模拟分别计分附证。` +
        "`frontend`/`devops`按需只读隔离目标，忙时避让。",
      "报策略、分段实测耗时或不可用。",
    );
  }

  const extraInstructions = preset.commanderExtraInstructions.trim();
  if (extraInstructions) lines.push("### 补充指令", extraInstructions);
  return lines.join("\n");
}

export function buildSubagentRolePrompt({ preset, member, cwd, desktopQA, enableFreefallMcp = false }: {
  preset: TeamPreset;
  member: TeamMember;
  cwd?: string | null;
  enableFreefallMcp?: boolean;
  desktopQA?: DesktopQaSettings;
}): string {
  const responsibilities = member.responsibilities.trim();
  const instructions = member.rolePrompt.trim();
  const tier = (desktopQA?.enabled ?? enableFreefallMcp) ? resolveFreefallRoleTier(member.roleId) : null;
  return [
    `## 团队子智能体 · ${member.name}（\`${member.roleId}\`）`,
    `${preset.name}（\`${preset.id}\`）成员，听从派发任务的父会话（指挥）调度。`,
    ...(cwd ? [`工作目录 \`${cwd}\``] : []),
    ...(responsibilities ? ["### 角色职责", responsibilities] : []),
    ...(instructions ? ["### 角色指令", instructions] : []),
    ...(tier ? freefallRoleInstructions[tier].map((line) => tier === "operator" && line.startsWith("4.")
      ? line + ` 策略 ${desktopQA?.strategy ?? DEFAULT_DESKTOP_QA_SETTINGS.strategy}，settleMs=${desktopQA?.settleMs ?? DEFAULT_DESKTOP_QA_SETTINGS.settleMs}。`
      : line) : []),
    "### 执行与回报",
    "- 遵守接口契约和文件边界，扩大范围前向指挥说明依赖与影响。",
    "- 自测或只读验证，记录命令与结果。汇报完成事项、涉及文件、验证结果和待协调项。",
    "- **单向回报防死循环**。完成后直接输出最终汇报并结束本轮。Paseo 自动回传指挥，无需再用 `send_agent_prompt` 发回执。",
    "- 中途确需向指挥发进度、阻塞或询问时，`send_agent_prompt` 必须显式传 `notifyOnFinish: false`。收到无新任务的确认或收尾，直接结束本轮，不回复。",
  ].join("\n");
}
