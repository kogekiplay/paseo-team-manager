import { DEFAULT_DESKTOP_QA_SETTINGS, type DesktopQaSettings } from "./desktop-qa-settings.ts";
import { describeHostQaLanes, desktopQaPollDelaysMs, detectHostPlatform, resolveFreefallRoleTier, type HostPlatform } from "./freefall-qa.ts";
export { resolveFreefallRoleTier, type FreefallRoleTier } from "./freefall-qa.ts";
import type { ResolvedTeamMember } from "./catalog-defaults.ts";
import type { ResolvedModelSpec } from "./roster-timeline.ts";
import type { SubagentSyncPlan } from "./team-sync.ts";
import { AUTO_PROVIDER, LABEL_KEYS, formatProviderModel, getMemberModelSpecs, type SessionMemberOverridesMap, type TeamMember, type TeamPreset } from "./settings.ts";
import {
  DEFAULT_LEAD_MAX_HELPERS, DEFAULT_SWARM_DISPATCH_STYLE, hasVerifiedSwarmScope, isProviderIncludedInSwarm,
  MAX_SWARM_PLAN_BATCH, resolveEffectiveMemberConcurrency, resolveSwarmPoolPolicy, resolveSwarmTotalConcurrencyCap,
  type ResolvedSwarmModeState, type SwarmDispatchStyle, type SwarmMaxDepth,
} from "./swarm-mode.ts";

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

const outcomeRules = "核对不透明 task_id 和 outcome，禁凭 done 判通过。completed 或旧版缺字段仍须画面和业务断言，needs_input 暂停禁编造，stopped 禁算通过，unknown task 先核屏禁重提。";
const safetyRules = "关闭、Return、重放或 Private Drive 触发确认即暂停上报，禁自动批准、重发、切 Drive 绕过或记录密码。";
const performanceRules = "分列调度、内部任务、操作至可见、独立核验、总耗时，并行段禁相加，缺失标 unavailable。";
const freefall031 = "后台启动仅一次，已运行禁重复 open，新窗分批。重复动作或无进展即停，确认暂停禁重放。滚动核验目标位置，额度耗尽立即停发禁重试。用 valueRef 替换 [typed N chars: kind]，隐私遮蔽不关密码管理器。报十态结果及等待、决策、风险三类独立超时。";
const deviceRules = "同一模拟器或仿真器禁止多 QA 并发操作。";

function desktopRoleInstructions(roleId: string, hostPlatform: HostPlatform, settings: DesktopQaSettings) {
  const tier = resolveFreefallRoleTier(roleId);
  if (!tier) return [];
  const { platformLabel, qaOperatorLead, scoringChannels } = describeHostQaLanes(hostPlatform);
  const mac = hostPlatform === "darwin";
  const label = mac ? "Freefall MCP" : platformLabel;
  if (tier === "observer") return [
    `### 桌面观察（${label}）`,
    (mac ? "- 仅用 freefall_observe / freefall_decide " : "- 仅用宿主已提供的工具") +
      "只读观察已隔离的测试目标。有活动任务时避让，遇无关或隐私画面立即停止，禁止保存或转发。多步桌面操作交指挥派发 `qa` 串行执行。",
  ];
  const policy = `策略 ${settings.strategy}，settleMs=${settings.settleMs}。`;
  const steps = mac ? [
    "2. 动态发现直连 freefall_* 或 Magpie freefall__freefall_*（含 run_code 同名路由）。按路由与会话分组，缺必需工具即阻塞，禁止虚构 AX 工具。只认同轮官方调用证据，run_code 自报无效。",
    "3. 先 freefall_tasks 确认无活动任务或待执行命令，再 freefall_observe 核对 background、Private mode 绑定专用测试应用、页面及合成标记。网页须用独立浏览器应用，仅一个目标标签且已选中，不假设后台标签可见。无关应用、整屏隐私、空帧、错误标签或缺桌面权限立即停止并报告，禁保存或转发无关画面。麦克风或语音快捷键异常不阻塞。启动须 prepare_plan(launchIfNeeded=true)，仅执行返回的单独 open；新窗就绪重检，进程变化即停。",
    "4. Hybrid 用 Fast/Explore/Recover 局部恢复。prepare_plan 交场景、预检、discovery、workflowTarget 或脱敏 semanticPlan。recheckPending 按第7条核验，以 sync_task 代 verify，重查任务与帧。fast 用 prepare_batch 经可信适配器执行同页 freefall_act，禁重发。record_batch 按 batchId 等稳定，换页重解析，仅重定位未执行步骤。仅用官方同会话表或可信像素，禁将外部 AX 编号当 #N。滚动无变化不算到底，最多重定位一次。缺参暂停。" + policy,
    '5. 按返回策略降级 explore。team_desktop_qa_lock(action="prepare_submit") 先消耗许可，严格按返回参数只调用一次 freefall_run_task({"mode":"background","text":"<完整场景>"})。默认 inherit 省略 provider/decider，沿用 Terra 规划与 Luna 决策，仅 freefall_run_task 按许可传 decider。立即 bind_task 绑定 task_id，失败无 ID 用 sync_task，响应未知禁重发。定位、等待、重规划与逐步风险判断交 Freefall。外层禁止逐帧指挥、逐次点击、自动重提、切 drive、绕过确认、操作生产数据、发消息、付款或改权限。' + safetyRules,
    `6. 设总截止时间，以 freefall_task_status(id=task_id) 按 ${desktopQaPollDelaysMs.map((ms) => ms / 1000 + "s").join("→")} 退避，随后每 10s 轮询，每次查后 sync_task，按 renewAfterMs 定期 renew。Magpie run_code 限 50s 且无定时器，勿在单次调用中等待。超时或目标异常先重新查 freefall_tasks，立即用 team_desktop_qa_lock(action="check_stop") 核验仍持有本轮租约、唯一活动任务是自己绑定的 ID 且无未知命令，仅 allowed=true 可 freefall_stop。用户接管立即冻结，禁输入、抢焦点、重提或停止任务，直接 release(reason="user-takeover")，未确认空闲标记 externalTaskStillRunning。` + outcomeRules,
    "7. 结束后先取 prepare_verification 许可，获准才重新 freefall_observe 取新帧并确认目标，按 questions 调 freefall_decide 一次批量核验（不传 decider，local 不算视觉核验），再 freefall_observe，verify 交脱敏 report 含 controlsMatch、postFrameSeq 与断言，陌生页面仅凭完整 stepEvidence 与匹配的 semanticPlan 申请复用，冲突或低置信度须复核。done/ok 不能单独判通过，中间检查点须有对应证据，禁止由终态倒推。阻塞先保存已验证进度并诊断，仅按 Recover 返回的安全定位许可 retry 最多重试一次，只执行确认未执行且安全的剩余步骤，剔除已执行或副作用未知步骤。手动 freefall_act 仅限完全空闲时单步定位或用户指定操作，先用 status.singleStep 核准，禁止与整项任务并发。",
  ] : [
    "2. 核实本机已安装的桌面工具及权限。未安装 Freefall MCP 时用本机可用桌面工具，共享桌面须持锁串行执行。缺少所需工具、权限或锁就报 blocked，禁止虚构工具。",
    "3. 确认桌面空闲、目标应用与页面匹配且仅使用隔离的合成数据。发现其他活动、隐私画面或目标不符立即停止，禁保存或转发无关画面。麦克风或语音快捷键异常不阻塞。",
    "4. 仅 macOS 宿主已安装 Freefall MCP 时才走 Freefall 预检、单次提交、新帧核验路径，" + policy + "本机工具按实际能力执行。",
    "5. 在授权范围内按顺序执行并记录检查点。禁止绕过确认、操作生产数据、发消息、付款或改权限，禁止重放已执行或副作用未知的步骤。",
    '6. 设总截止时间，持锁期间按 renewAfterMs 定期 renew。超时、失锁或用户接管立即冻结，禁输入、抢焦点、重提或停止他人任务。接管时 release(reason="user-takeover")。',
    "7. 重新确认目标与终态，逐项核对断言与中间证据。禁止由终态倒推或仅凭 done/ok 判通过，证据不足标记 unverified。",
  ];
  return [
    `### 桌面操作（${label}）`,
    `1. ${qaOperatorLead}` +
      (mac ? "仅用 Freefall 操作 macOS 桌面或驱动 iOS 模拟器时才" : "使用共享桌面时须") +
      '申请 team_desktop_qa_lock(action="acquire") 取得同机跨工作区锁，保存租约与轮次。占用则按 retryAfterMs 用 status 等 FIFO 排队，禁止抢占或无锁执行。' + deviceRules +
      "直连用 device_acquire 申请及续租，device_release 释放。Freefall 驱动 iOS 或 Android 均须 acquire 同传 channel 和具体 deviceId。" +
      "一次规划完整场景，写清场景 ID、授权范围、目标应用与页面标识、前置条件、合成数据、有序步骤与副作用、检查点与成功证据、禁止动作、停止条件和清理。",
    ...steps,
    `8. 脱敏报告 passed/failed/blocked/unverified，列应用版本、目标、实际策略与降级原因、分段实测耗时、task_id（如有）、证据及未覆盖项。${scoringChannels}分别计分。` + performanceRules + (mac ? freefall031 : "") +
      "只清理本次创建的测试资源，安全时恢复原模式与焦点，接管后不操作。持锁者完成、失败、取消或异常均须 release，" +
      (mac ? "附 report，" : "") + "未确认空闲标记 externalTaskStillRunning。",
  ];
}

const worktreeIsolation = '先用`create_workspace(isolation:"worktree")`隔离，新分支传branchName勿传branch';
const swarmHeading = "### Swarm 并行模式";

export function formatSwarmDispatchStyleGuidance(
  swarm: ResolvedSwarmModeState,
  resolvedMembers: readonly Pick<ResolvedTeamMember, "catalogVerifiedProvider">[] = [],
  capacityKnown = true,
): string {
  if (!swarm.active) return "";
  if (!capacityKnown || !hasVerifiedSwarmScope(swarm, resolvedMembers)) {
    return "范围或容量未确认，先查team_get_roster，确认后再拆分派发。";
  }
  const aggressive = swarm.dispatchStyle === "aggressive";
  const split = aggressive
    ? "高扇出按独立模块、测试和审查角度拆细，同类优先fanout。优先用满可用槽位，勿把多模块塞给单人。"
    : "均衡按独立范围拆分，同类批量用fanout，可复用匹配的空闲成员。";
  const lead = swarm.maxDepth === 2
    ? `复杂模块${aggressive ? "主动" : "按需"}设allowLeadSpawn=true，给二层留槽。`
    : "";
  const pool = swarm.poolEnabled === false ? "" : "按角色和总池余量用pool设工人数，空数组仅追加任务。";
  return split + `异构用tasks，每批≤${MAX_SWARM_PLAN_BATCH}项。` + pool + lead +
    "复用限同提供方/模型/工作区的健康idle。冲突排队，需并行写用worktree。";
}

export function formatSwarmModeInstructions(
  swarm: ResolvedSwarmModeState,
  resolvedMembers: readonly Pick<ResolvedTeamMember, "catalogVerifiedProvider" | "swarmProviderOverridden">[] = [],
  audience: "roster" | "commander" = "roster",
): string {
  if (!swarm.active) return "";
  const totalCap = resolveSwarmTotalConcurrencyCap(swarm, resolvedMembers);
  const verified = resolvedMembers.filter(item => isProviderIncludedInSwarm(item.catalogVerifiedProvider, swarm));
  const unverified = swarm.providers.length > 0 && !verified.length;
  const strategy = swarm.concurrencyMode === "multiplier"
    ? `倍率 ×${swarm.multiplier}${unverified ? " 暂未生效" : ""}`
    : `总上限 ${swarm.targetConcurrency}${totalCap === null ? " 暂未生效" : ""}`;
  const minutes = swarm.remainingMs === null ? null : Math.ceil(swarm.remainingMs / 60_000);
  const duration = minutes === null ? "手动关闭" : `剩余约${minutes}分钟`;
  const start = `Swarm 已开启（${strategy}，${duration}`;
  const lift = "临时解除fable、6.0–6.2或未知版astra≤1限制";
  // Fixed deadlines can require up to twelve digits for the remaining minutes.
  const longCountdown = minutes !== null && minutes > 9999;
  const locks = longCountdown ? "单机Freefall=1，同设备串行。" : "单机锁Freefall=1，同设备锁严格串行。";
  const pool = totalCap === null ? "按角色生效上限调度。" : `本指挥下所有运行中子智能体合计≤${totalCap}，范围内角色共享总池。`;
  const dispatch = (totalCap === null
    ? "按独立模块/文件/测试/多角度审查并行扇出。文件/构建/测试/git冲突"
    : pool + "模块/文件/测试/审查并行。冲突") +
    '仅手动用`create_workspace(isolation:"worktree")`，新分支传branchName勿传branch。统一审diff合入。' + locks;
  const restore = longCountdown ? "到期/关闭恢复上限，任务继续" : "到期/关闭恢复常规上限，不中断任务。";
  if (!swarm.providers.length) {
    const schedule = totalCap === null ? "，按角色生效上限调度" : "";
    return `${start}）。${lift}${schedule}。${dispatch}${restore}`;
  }
  // Reserve at most 54 UTF-16 units for three names, separators and the total count.
  const names = swarm.providers.slice(0, 3).map(provider => {
    const name = provider.replace(/\s+/g, " ");
    return name.length <= 16 ? name : name.slice(0, 15).replace(/[\ud800-\udbff]$/, "") + "…";
  });
  const hasMore = swarm.providers.length > names.length;
  const providerList = names.join("、") + (hasMore ? `等${swarm.providers.length}个` : "");
  const override = swarm.providerPolicy === "override";
  const scope = `${start}，${override ? "临时改用" : "仅限"}提供商：${providerList}`;
  if (unverified) {
    return `${scope}；当前目录未确认可用 ${providerList} 模型，暂保持原模型与常规上限）。${locks}`;
  }
  const applied = override && (verified.length === resolvedMembers.length || verified.some(item => item.swarmProviderOverridden));
  // The Commander already spells out worktree isolation in its dispatch rules.
  if (audience === "commander" || hasMore || names.some((name, i) => name !== swarm.providers[i])) {
    const selection = applied && names.length === 1
      ? `已将非 ${providerList} 角色临时切至 ${providerList}，`
      : "仅范围内角色";
    const head = `${scope}）。${selection}${lift}。`;
    const tail = "独立模块/文件/测试/多角度审查并行扇出。冲突用worktree。Freefall=1，同设备串行。到期/关闭恢复原模型和上限，任务继续。";
    const banner = head + pool + tail;
    if (totalCap !== null && swarmHeading.length + 1 + banner.length > 240) {
      return head + `本指挥运行中合计≤${totalCap}，共享总池。` + tail;
    }
    return banner;
  }
  if (override) {
    const selection = applied
      ? `已将非 ${providerList} 角色临时切至 ${providerList} 并按生效上限调度`
      : `仅已确认使用 ${providerList} 模型的角色按生效上限调度`;
    return `${scope}）。${selection}，${lift}。` +
      dispatch + "到期或关闭自动恢复原模型与常规上限，不中断运行中子智能体。";
  }
  const selection = totalCap === null
    ? `仅对 ${providerList} 角色放大并发并${lift}，其余提供商保持原模型与常规上限。`
    : `${providerList} 角色可用至总上限并${lift}，其余角色保留常规上限，也占用总池。`;
  return `${scope}）。${selection}${dispatch}${restore}`;
}

export function formatSwarmCollabGuidance(swarm: ResolvedSwarmModeState): string {
  if (!swarm.active) return "";
  const dispatch = swarm.enforceSwarmDispatchEnabled
    ? "新建一律用team_swarm_plan原子预留(禁直接create_agent)，"
    : "并行优先用team_swarm_plan原子预留。服务端";
  const depth = swarm.maxDepth === 2
    ? `开启allowLeadSpawn后Lead直派≤${DEFAULT_LEAD_MAX_HELPERS}个Helper，两级共享Root总池。`
    : "仅指挥直属派发，禁Lead再派发。";
  return dispatch + "直派后勿重复创建或订阅，仅按非空dispatches手动执行。team_swarm_board查阻塞和证据。" + depth;
}

export function buildCommanderPrompt({
  preset, cwd, workspaceId, resolvedMembers, sessionMemberOverrides = {}, driftedSubagents = [], desktopQA, enableFreefallMcp = false,
  hostPlatform = detectHostPlatform(), swarmMode, swarmCapacityKnown,
}: {
  preset: TeamPreset;
  cwd?: string | null;
  workspaceId?: string | null;
  resolvedMembers?: readonly ResolvedTeamMember[];
  sessionMemberOverrides?: SessionMemberOverridesMap;
  driftedSubagents?: readonly DriftedSubagentPromptItem[];
  hostPlatform?: HostPlatform;
  enableFreefallMcp?: boolean;
  desktopQA?: DesktopQaSettings;
  swarmMode?: ResolvedSwarmModeState;
  swarmCapacityKnown?: boolean;
}): string {
  const labels = { [LABEL_KEYS.role]: "<roleId>", [LABEL_KEYS.preset]: "<presetId>" };
  const manualOnly = swarmMode?.active && swarmMode.enforceSwarmDispatchEnabled;
  const pool = swarmMode?.active ? resolveSwarmPoolPolicy(swarmMode.configured) : undefined;
  const lines = [
    "## 指挥 Commander",
    [`${preset.name}（${preset.id}）`, cwd && `目录\`${cwd}\``, workspaceId && `工作区\`${workspaceId}\``].filter(Boolean).join(" "),
    preset.commanderNoDirectEdit
      ? "严禁直接修改业务源码。限需求、只读调研、架构/契约、互斥文件边界、派发、审diff和测试、汇报"
      : "优先委派，必要时可自行处理小型修改。确认契约与文件边界、审diff和测试并汇报。",
    "### 常驻团队成员",
    (manualOnly ? "仅供手动dispatches参数核对：" : "") +
      `\`create_agent\`传provider/settings、\`labels: ${JSON.stringify(labels)}\`、\`title: "[<roleId>] 任务简述"\`（并行在]后加 #2）initialPrompt（目标/文件边界/契约/验收）。未用可选字段省略勿传null`,
  ];

  function memberLine(member: TeamMember, item?: Pick<ResolvedTeamMember, "catalogVerifiedProvider" | "swarmProviderOverridden">) {
    const limit = resolveEffectiveMemberConcurrency(member, swarmMode, item?.catalogVerifiedProvider ?? null);
    return [
      `- ${member.name} ${member.roleId} 并行 ${limit}`,
      member.responsibilities.trim(),
      Object.hasOwn(sessionMemberOverrides, member.roleId.toLowerCase()) && "当前会话模型覆盖已生效，优先于预设",
      item?.swarmProviderOverridden && `Swarm临时切至${member.provider}`,
    ].filter(Boolean).join(" ");
  }

  const active = (resolvedMembers ?? preset.members.map((member) => ({
    member,
    resolvedPool: getMemberModelSpecs(member),
    status: "explicit" as const,
    fallbackReason: null,
    catalogVerifiedProvider: null,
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
  const firstRoleByBase = new Map<string, string>();
  for (const item of prepared) {
    const { member, status, fallbackReason, resolvedPool, params, discovery } = item;
    if (discovery && discovery.roleIds.length > 1) {
      const settings = Object.keys(params.settings).length ? ` \`${JSON.stringify({ settings: params.settings })}\`` : "";
      lines.push(memberLine(member, item) + settings);
      continue;
    }
    const json = formatModelParams(params);
    const shareable = !discovery && status !== "fallback-host" && resolvedPool.length > 0 && member.model.trim() !== "";
    const firstRole = shareable && firstRoleByParams.get(json);
    let primary = firstRole ? `主模型参数同${firstRole}` : `\`${json}\``;
    if (shareable && !firstRole) {
      firstRoleByParams.set(json, member.roleId);
      // For model pools, spell out just the thinking override when all other parameters match.
      const { thinkingOptionId, ...settings } = params.settings;
      const base = formatModelParams({ provider: params.provider, settings });
      const source = firstRoleByBase.get(base);
      if (!source) firstRoleByBase.set(base, member.roleId);
      else if (thinkingOptionId && resolvedPool.length > 1) {
        primary = `${params.provider}沿用${source}主模型参数，settings仅改\`${JSON.stringify({ thinkingOptionId })}\``;
      }
    }
    // The diagnostic for a failed manual choice names the unavailable provider and model.
    const reason = status === "unresolved" && member.provider.trim().toLowerCase() !== AUTO_PROVIDER
      ? "手动配置不可用，且未找到可用的回退模型。"
      : fallbackReason;
    lines.push([
      memberLine(member, item),
      reason && `（${status} · ${reason}）`,
      primary,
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
    lines.push("### 按需角色", ...onDemand.map((member) => {
      const item = resolvedMembers?.find((candidate) => candidate.member.id === member.id);
      return memberLine(item?.member ?? member, item);
    }));
  }

  lines.push(
    "### 调度与协作",
    '1. 宿主MCP Paseo懒加载`call_mcp_tool(ServerName="paseo",…)`，勿臆造`mcp_paseo_*`。' +
      (manualOnly ? "原生create_agent示例仅供手动dispatches参数核对" : "原生create_agent/send_agent_prompt保留Subagents轨道与唤醒"),
    "2. 按注入名册，勿查list_profiles。派发/复用前查`team_get_roster` 核对容量与同步计划。" +
      (swarmMode?.active
        ? "按权威余量控制并发。容量不足时任务排队，忙时禁派无关任务。"
        : "同角色跨模型/worktree运行中（含initializing）+本轮复用+新建≤上限。超额等回调，忙时禁派无关任务"),
    "3. " + (swarmMode?.active
      ? formatSwarmDispatchStyleGuidance(swarmMode, resolvedMembers, swarmCapacityKnown)
      : "优先复用同提供方/模型/工作区idle，每批各≤1项。") +
      'in-sync优先，update-in-place先同步设置。换任务改名update_agent(agentId, name: "[<roleId>] 新任务简述")，同任务追问/返工保留原标题。replace-provider按需新建交接摘要，接管后归档旧会话，勿克隆。用户选权限模式。同模型并行用主模型。' +
      (swarmMode?.active
        ? (pool?.poolEnabled ? "常驻工人由池调度和回收。" : "") + "池外仅无预留且无待唤醒的idle不占槽。"
        : "idle不占槽，每角色仅留最新1个健康idle。多余/已合入worktree/closed用archive_agent。") +
      "禁归档运行中、下级指挥、持桌面锁/排队或未合入worktree",
    "4. 只读共享并行。共享写须文件白名单互斥且构建/依赖/提交无冲突，禁子并发git commit或装依赖。" +
      (swarmMode?.active
        ? "并行写有冲突先在计划选worktree，仅手动项按返回参数创建，基线baseBranch，新分支传branchName勿传branch。指挥审查合入。"
        : `冲突含测试锁/方案竞争，${worktreeIsolation}，基线baseBranch。指挥审查合入。`),
    swarmMode?.active
      ? "5. 同批派发后结束本轮等回调。原生挂接默认订阅，禁重复订阅、反向订阅和轮询。忙时勿连发steer，目标作废或止损用interrupt。"
      : "5. 仅父订阅子，挂接默认subscribe=true，复用先subscribe_agent，发信不改订阅。同批连派即结束本轮等回调，禁轮询、反向订阅和回执。忙时勿连发steer，目标作废或止损用interrupt。",
    "6. 按名册主备，禁擅用池外高成本模型。" +
      (swarmMode?.active ? "以最新 team_get_roster 为准。无 Swarm 横幅时，" : "") +
      "单指挥fable、astra（6.0–6.2/未知版）合计并行≤1，用户本轮点名或gpt-6.3-astra起按角色上限",
    "7. 按用户要求team_update_member_model更新/重置覆盖并同步（忙则完成后）重开有效",
    "审查官与顾问仅可举证建议，无否决权。对阻断与返工提案，指挥须独立对照真实运行路径、宿主事实和产品意图作最终裁决。驳回不可达假设、极低概率竞态或误伤正常使用的过度校验。严宽争议按产品目标权衡，必要时异构复核或请示用户，勿盲从单一模型。",
  );

  if (swarmMode?.active) {
    if (pool?.poolEnabled) {
      const participants = pool.maxParticipants === 2 ? "2" : `2–${pool.maxParticipants}`;
      lines.push(
        "8. team_swarm_plan用tasks或fanout入池，pool按角色设工人数。任务入队后工人自动续领。" +
        "优先用dependsOn串起实现→复核/测试流水线、跨模块约定发黑板contract，让工人直接对端协作，勿要求「做完回我」替代黑板流转。" +
        `多视角审查/会诊设claimMode=collaborative，限${participants}人，只读共享或各用独立worktree。` +
        "按settlement选all全员提交、quorum达标或review人工验收。" +
        "异构会诊或换候选在tasks/slots/fanout传candidate（1主模型，2起为花名册候选），勿借autoDispatch:false切模型。" +
        "对propose_tasks和审查阻断先核实真实路径，提案用approve_task或reject_task，阻断用rule_finding写明理由，禁照单全收。",
      );
    }
    lines.push(
      swarmHeading, formatSwarmModeInstructions(swarmMode, resolvedMembers, "commander"),
      formatSwarmCollabGuidance(swarmMode),
    );
  }

  if (desktopQA?.enabled ?? enableFreefallMcp) {
    const { commanderLine, platformLabel, scoringChannels } = describeHostQaLanes(hostPlatform);
    const strategy = hostPlatform === "darwin" ? `持同机锁按${desktopQA?.strategy ?? "hybrid"}自动降级。` : "";
    lines.push(
      `### 桌面操作（${hostPlatform === "darwin" ? "Freefall MCP" : platformLabel}）`,
      `查team_get_roster 桌面占用与角色容量。同目标同授权只派 1 个 \`qa\`，含应用页、前置条件、数据、有序步骤、检查点、断言及成功证据、禁令、恢复与超时清理。${strategy}禁拆检查点、抢占、虚构工具，跨工作区占用时原QA排队。` +
        "`frontend`/`devops`按需只读隔离目标，忙时避让。",
      commanderLine + deviceRules,
      ...(hostPlatform === "darwin" ? [
        "Hybrid 用 Fast / Explore / Recover 局部恢复，副作用禁盲目重发。" + outcomeRules + safetyRules +
        "默认 inherit，仅 freefall_run_task 按需传 decider，freefall_decide 批量核验，local 不算视觉核验。" + freefall031,
      ] : []),
      `${scoringChannels}分别计分附证。报策略、分段实测耗时或不可用。` + performanceRules,
    );
  }

  const extraInstructions = preset.commanderExtraInstructions.trim();
  if (extraInstructions) lines.push("### 补充指令", extraInstructions);
  return lines.join("\n");
}

export interface SwarmPromptContext {
  active: boolean;
  roleKind: "lead" | "worker" | "helper";
  maxDepth: SwarmMaxDepth;
  /** Effective permission from the host's binding and tool capability checks. */
  allowLeadSpawn?: boolean;
  dispatchStyle?: SwarmDispatchStyle;
}

export function buildSubagentRolePrompt({
  preset, member, cwd, desktopQA, enableFreefallMcp = false, hostPlatform = detectHostPlatform(), swarmContext,
}: {
  preset: TeamPreset;
  member: TeamMember;
  cwd?: string | null;
  hostPlatform?: HostPlatform;
  enableFreefallMcp?: boolean;
  desktopQA?: DesktopQaSettings;
  swarmContext?: SwarmPromptContext;
}): string {
  const responsibilities = member.responsibilities.trim();
  const instructions = member.rolePrompt.trim();
  const canSpawnHelpers = swarmContext?.active && swarmContext.roleKind === "lead" &&
    swarmContext.maxDepth === 2 && swarmContext.allowLeadSpawn === true;
  const dispatchStyle = swarmContext?.dispatchStyle ?? DEFAULT_SWARM_DISPATCH_STYLE;
  // Keep the entire role text. Active members need room for board and handoff instructions.
  const lines = swarmContext?.active ? [
    `${member.name} ${member.roleId} ${preset.id}，听从指挥。`,
    ...(cwd ? [`工作目录 \`${cwd}\``] : []),
    ...[responsibilities, instructions].filter(Boolean),
  ] : [
    `## 团队子智能体 · ${member.name}（\`${member.roleId}\`）`,
    `${preset.name}（\`${preset.id}\`）成员，听从父会话（指挥）调度。`,
    ...(cwd ? [`工作目录 \`${cwd}\``] : []),
    ...(responsibilities ? ["### 角色职责", responsibilities] : []),
    ...(instructions ? ["### 角色指令", instructions] : []),
  ];
  if (desktopQA?.enabled ?? enableFreefallMcp) {
    lines.push(...desktopRoleInstructions(member.roleId, hostPlatform, desktopQA ?? DEFAULT_DESKTOP_QA_SETTINGS));
  }
  if (!swarmContext?.active) {
    lines.push(
      "### 执行与回报",
      "- 遵守接口契约和文件边界，扩大范围前向指挥说明依赖与影响。",
      "- 自测或只读验证，记录命令与结果。汇报完成事项、涉及文件、验证结果和待协调项。",
      "- 完成后输出最终汇报并结束本轮，由 Paseo 通知已订阅的指挥，无需另发回执。",
      "- 仅进度、阻塞、询问可用 send_agent_prompt 联系指挥，不反向订阅。阶段汇报后同轮禁接长任务，需决策或可能改向先结束本轮。无新任务的确认或收尾不回复。",
    );
    return lines.join("\n");
  }
  lines.push(
    "- 守契约与认领范围，动态写先claim_files，共同任务各交证据。" +
      "接口发contract，联调mention(@toTaskId/@toRoleId)直连，仅决策找指挥。",
    "- 复核/补缺按授权post_tasks，越界propose_tasks。闲时claim_next。",
    canSpawnHelpers
      ? (dispatchStyle === "aggressive" ? "- 按余量主动拆细，优先fanout。" : "- 按余量拆分独立项。") +
        `直派≤${DEFAULT_LEAD_MAX_HELPERS}个Helper，仅手动执行非空dispatches。结束本轮等回调，收齐汇总提交父任务，免回执。`
      : "- 验证后在黑板evidence记录完成事项、文件、命令与结果及待协调项，无需另向指挥中转汇报。定向推送免回执。",
    "- done附evidence及next=true，续单即做，无单或待决策结束本轮，勿反向订阅。",
  );
  if (canSpawnHelpers) {
    lines.push("- team_swarm_board同步任务/契约，team_swarm_plan直派勿重复创建或订阅。");
  } else if (swarmContext.roleKind === "helper") {
    lines.push("- team_swarm_board 更新所领任务，向父 Lead 汇报，严禁再派发子智能体。");
  } else {
    lines.push("- 用 team_swarm_board 同步进度、契约和阻塞，不自行派发子智能体。");
  }
  return lines.join("\n");
}
