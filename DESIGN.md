# Paseo Team Manager (`paseo-team-manager`) 设计文档

## 1. 背景与目标

让 Paseo 顶层会话与显式指定的下级指挥（「指挥 / Commander」）**自动知道**自己需要统筹当前工作区项目、如何组建并调度子智能体团队，同时坚持**指挥只负责规划、拆解、派发与验收，不直接修改业务代码**。

v0.24.4 使用开发 SDK `@getpaseo/plugin@0.22.3`，daemon 和 app 均要求 Paseo `>=0.22.0`。插件由宿主提供运行环境，零运行时第三方依赖，兼容桌面端、Web 与移动端（iOS/Android）及明暗主题、中英文界面。

自 v0.22.1 起，同一 Paseo 宿主的黑板协作文本保留 Web/API 路由和本机文件路径。密钥、密码、带凭据的 URL 和内部票据仍须脱敏。共享投影继续省略私有字段，黑板可见性在同一宿主上仍严格按 Root 隔离。

阻塞解除后，Doorbell 抑制迟到的 `TASK_BLOCKED` 告警。不按事件类型过滤时，`events` 读取按实际返回的连续可见事件推进已读游标。
Doorbell 为直属指挥的任务安排 `completion` 通知时，若仍有未结束的任务依赖或等待该任务，就由后续任务继续推进。其余完成通知按任务合并，协作任务在整体完成时计一次。单独发送完成通知须距指挥上次唤醒（`lastWakeAtMs`）至少 5 分钟，运行内所有任务结束时立即投递。失败、阻塞、提及沿用常规投递时机，捎带已积累的完成通知。已读、退回或改派的结果会从待发通知中移除。常驻工人换单、缩容或休眠后，仍按已结算的认领记录核验来源。小组长继续等助手全部结束后接收汇总。

冷恢复在锁外查询宿主，仅将 `null` 或资源类型与目标 ID 精确匹配的未找到错误作为缺失依据。经两轮核验，确认旧工作区缺失、旧 Root 已归档或缺失、全部关联成员和祖先 Lead 已归档、关闭或缺失，且无关联的未过期预留或未结算派发后，系统将该 Root 在缺失工作区上的认领退役并持久化，保留其他工作区的认领，再从磁盘重建索引。目标工作区缺失、宿主查询结果模糊或异常、持久化失败时，均返回 `CLAIM_INDEX_UNAVAILABLE`。

冷恢复在两轮宿主查验期间和提交完成前，通过生命周期钩子、`agents.subscribe`、`workspaces.subscribe` 和 `observeEvents` 监听会话恢复、工作区变化与连接重建，收到相关信号立即撤销退役许可。工作区订阅用完整 ID 作 `filter.query`，可命中后台工作区，首屏和后续事件均按 ID 精确核对。提交守卫在锁内仅同步读取已刷新句柄的 `current()` 缓存及本地生命周期记录。由于 `@getpaseo/plugin@0.22.3` 缺少跨资源宿主提交锁，未触发钩子或宿主事件、也未反映在同步缓存中的静默外部回写超出插件侧原子事务的覆盖范围。

---

## 2. 会话身份与持久订阅

1. **身份判定**。共享纯函数 `resolveSessionIdentity` 优先排除后台会话。非空 `parentAgentId` 与 `paseo.parent-agent-id` 冲突时返回 `parent-mismatch`。读取标签兼容带成对引号的键。无父级为顶层指挥。有父级时，角色依次取 role 标签、role 元数据、标题的 `[role]` 前缀。自 v0.22.1 起，标题角色识别排除 Paseo 内置技能前缀 `[Handoff]` 和 `[Committee]`。`paseo-handoff` 或 `paseo-committee` 创建的子会话若无显式角色或指挥标记，按无管理子会话处理。显式指挥标记可将其识别为下级指挥，避免仅因标题前缀误报 `role-and-commander-conflict`。指挥信号取 kind 标签或元数据，去掉首尾空白并忽略大小写。两种信号并存时返回 `role-and-commander-conflict`。冲突一律停用团队权限。
2. **显式创建下级指挥**。父指挥用原生 `create_agent`，传入 `{"title":"发布协调","labels":{"paseo-team-manager.kind":"commander","paseo-team-manager.preset":"default-fullstack"}}`。父 ID 由宿主写入，模板标签可省略。禁止同时指定角色或角色标题前缀。自定义成员角色 `commander` 仍有效。跨工作区、标题含“指挥”、单独的启用标志均不能晋升无角色子会话。历史无角色子会话同时带有显式启用和模板时保留，等待用户确认。
3. **单向持久订阅**。仅父订阅直属子会话，挂接默认 `subscribe=true`，复用先调用 `subscribe_agent`，`send_agent_prompt` 发信不改订阅。同批连派后结束本轮，等待 Paseo 通知已订阅的指挥。禁止轮询、反向订阅和另发回执。子会话仅在报告进度、阻塞或询问时主动联系指挥。派发以注入名册和 `team_get_roster` 为准，无需查询 `list_profiles`。`recommendedTitlePrefix` 仅用于拼装标题，不能原样传整个模板给 `create_agent`。
4. **插件热更新与防卡死约束**：
   - 在 `agent.open.before` 中**禁止** `await` 对当前正在打开的 agent 执行 `setMetadata` / `setLabels` / 修改配置（会导致死锁超时）；如需写入必须 fire-and-forget（`void ...catch(...)`）。
   - 修改 `agent.open.before` 或重载插件后，已有会话自动标记 stale，下次空闲发消息前自动重开生效；**绝对不要重启 Paseo daemon**。

---

## 3. 本机 Provider 与模型目录示例

### 3.1 Codex（2026-11-23 实测，3 个 Magpie 路由组模型）

- 可用 Modes：`auto`（Default Permissions）、`auto-review`（Auto-review）、`full-access`（Full Access）
- 可用 Features：
  - `service_tier`（Speed）：`default`（Normal / 普通，默认）、`flex`（Flex）、`priority`（Fast）、`ultrafast`（Ultrafast，仅部分模型如 `auto/gpt-6.2-sol` 支持）
  - `plan_mode`（boolean）
- 可用 Models（均支持 `low` / `medium` / `high` / `xhigh` / `max`，除 Luna 外支持 `ultra`）：
  - `auto/gpt-6.2-sol`（当时的默认模型，GPT-6.2 Sol · routing group）
  - `auto/gpt-6.1-terra`（GPT-6.1 Terra · routing group）
  - `auto/gpt-6-luna`（GPT-6 Luna · routing group）

> v0.5.7 在目录支持新版 Astra 和 `service_tier` 时，后端成员的 `create_agent` 配置示例
> - `provider`: `"codex/gpt-6.3-astra"`
> - `settings`: `{ "thinkingOptionId": "xhigh", "features": { "service_tier": "default" } }`

### 3.2 Antigravity（v0.10.1 目录示例）

- 可用 Modes：`default`、`accept-edits`、`auto`、`plan`、`full-access`（Full access，`isUnattended: true`）
- 可用 Thinking Options：`low`、`medium`、`high`（默认）、`xhigh`（Extra）
- 可用 Models：
  - `gemini-4-neon`（默认，Gemini 4 Neon）
  - `gemini-4-carbon`（Gemini 4 Carbon）
  - `gemini-helium`（Gemini Helium）
  - `gemini-4-argon`（Gemini 4 Argon）
  - `gemini-pro-orchestrator-neon`（Orchestrator (Neon)）
  - `gemini-pro-orchestrator`（Orchestrator (Carbon)）
  - `gemini-pro-orchestrator-argon`（Orchestrator (Argon)）
  - `gpt-oss-120b-medium`（GPT-OSS 120B (Medium)）

> 自动匹配到 Antigravity 时，前端成员的 `create_agent` 配置示例
> - `provider`: `"antigravity/gemini-4-neon"`
> - `settings`: `{ "thinkingOptionId": "high" }`

---

## 4. 默认团队预设与推荐角色

### 4.1 顶层与下级指挥（Commander）

- **职责**：统筹当前工作区项目；理解需求、调研范围、拆解模块、制定接口契约、派发任务给子智能体、验收测试与 diff、向用户汇报。
- **红线（可配置）**：**指挥默认不直接修改项目业务代码**（允许只读检查、查看 diff/日志、跑只读诊断或验收命令），所有代码编写与修改交由对应小弟完成。
- **协作约定**：
  - 新建子智能体时用 `labels` 标明 `paseo-team-manager.role` 和 `paseo-team-manager.preset`。同角色并行实例用 `[<roleId>] #2 任务简述` 格式命名。
  - 自 v0.19.1 起，指挥提示词「调度与协作」第 3 条要求 `update-in-place` 先同步设置。复用空闲子智能体换新任务时调用原生 `update_agent(agentId, name: "[<roleId>] 新任务简述")` 同步标题。同一任务的追问和返工保留原标题。指挥为自己的会话改名仍由 `team_rename_session` 和会话授权控制。
  - 调用 `create_agent` 或 `update_agent` 时直接省略未使用的可选字段（`settings`、`settings.features`、`settings.modeId`、`labels`），禁止传 `null`。宿主 MCP 在 `agent.create.before` 之前校验输入，`settings.features: null` 会被拒绝。指挥提示词与实时名册均提醒调用方。
  - 指挥提示词和 `team_get_roster` 均明示常驻与按需角色的并行上限，包括上限为 `1` 的角色。派发前查实时剩余槽位与同步计划。各角色跨模型、跨 worktree 汇总占用，本轮复用与新建合计严禁超过该角色的剩余槽位。满额后等完成回调再派下一批。
  - 优先复用目标提供方、模型和工作区均匹配的 `idle` 实例，同批每实例接一项任务。“待命”表示已有的 `idle` 实例数。普通待命实例不占槽位，Swarm 会为已确认的待唤醒实例留位。每角色仅保留最新的一个健康上下文。指挥调用 `archive_agent` 归档符合条件的多余副本、已交接的旧提供方会话和已关闭的子会话。外部 worktree 的空闲会话由指挥审查合入后显式归档。
  - 只读角色共享工作区。可写角色（`backend`、`frontend`、`qa`、`devops` 等）仅在可写文件白名单严格互斥且无构建、依赖、提交冲突时共享，子智能体禁止并发提交或安装依赖。文件重叠、构建测试锁冲突或多方案竞争时调用 `create_workspace(isolation: "worktree")`，完成后由指挥审查合入。默认 `mode: "branch-off"` 新建分支时用 `branchName` 指定新分支名，用 `baseBranch` 指定基线。仅在 `mode: "checkout-branch"` 检出已有分支时传 `branch`。

#### True Swarm 的层级与共享容量（v0.19.0）

每位顶层或显式下级指挥各自作为 Root（深度 0），按 `(serverId, rootCommanderId)` 隔离任务黑板、运行代次和预留账本。Root 与其 Lead 共享本机跨 worktree 的调度容量。独立下级指挥及其子树另计。

v0.21.2 沿用 `swarmMode.dispatchStyle` 的两种调度风格，即默认均衡调度 `balanced` 和高扇出调度 `aggressive`。活跃阶段根据容量可信度生成指挥、Lead 和名册引导，排空阶段保留黑板收尾引导。Swarm 已启用时，指挥还可提交计划恢复本轮。工作区状态和提示词预览通过顶层可选 `swarmDispatchStyle` 传递风格。两种风格共用容量、授权和文件互斥规则。

`swarmMode.maxDepth` 取 `1 | 2`，缺省为 `2`。设为 `1` 时仅 Root 可派发直属成员。设为 `2` 时，Root 可给深度 1 的顶层任务标记 `allowLeadSpawn: true`。Lead 保持 `team-member` 身份，认领后按需拆分任务，同一 Lead 最多并发 8 个深度 2 的 Helper。已授权的 Lead 可通过黑板只读字段 `remainingHelperSlots` 查询剩余配额。Helper 向直接父级汇报，禁止派发深度 ≥3 的任务。发现既有越界后代时仅冻结违规分支的派发，继续计入占用与归档保护。

宿主设置的可选字段 `swarmMode` 作用于所有团队，省略时按关闭处理。全栈与 Blender 预设的基础并行上限依次为 `2/2/2/1/2/3/3`、`2/2/2/1/1/2/3`。角色保存的 `maxConcurrency` 作为基础值，倍率模式（`multiplier`）按角色乘以 2–16（默认 4），每个角色最多 128 个并发实例。团队同步指纹只计入角色基础值，成员模型指纹只取模型配置。

`resolveSwarmManagedTotalCap` 在倍率模式下汇总所有模型可派发角色（含常驻与按需角色）的生效上限，总池最多 128。目标模式（`target`）按指挥设置 1–128 的共享总上限（默认 16）。范围内角色的 `maxConcurrency` 与总上限对齐，范围外角色保留常规并发，同样占用总池。

`shared/swarm-capacity.ts` 的 `computeSwarmAuthoritativeCapacity` 计算 Root 级权威容量 `authoritativeCapacity`。总池余量 `available = max(0, totalCap - R - P - W)`，按 R、P、W 顺序对同一会话去重。

| 计数 | 占用范围 |
| --- | --- |
| R · `totalRunning` | `running` 或 `initializing` 的前台后代，包括 Helper、未标注角色及旧预设成员 |
| P · `totalReserved` | 有效预留票据，包括已绑定但宿主列表尚未显示的实例 |
| W · `totalPendingWakeup` | 已确认待唤醒的会话，例如收到排队任务的空闲成员 |

可识别角色同时扣减角色预算，Helper 还占用所属 Lead 的并发额度。`byRole[roleId].available` 取角色剩余额度和总池余量的较小值，下限为零。容量未知时可派发数为零。例如总上限 16，9 个成员运行、2 张有效预留票据、1 个待唤醒成员，去重后全队还能派发 4 项。

权威容量用于新建工人、扩充工人池和手动派发，也是名册与仪表盘显示的数字。未退役的常驻工人即使空闲或休眠也计入 P。常驻工人领取任务时改用 `measureSwarmBusyCapacity`，只统计正在运行、持有认领、正在创建和等待唤醒的会话，沿用同样的去重和角色归属。合计小于总上限、本角色小于角色上限时即可领取，已经在忙的工人接下一项时不多占名额。总上限因此可以低于工人数，表示同时最多几人在做。

`swarmMode.providers` 默认 `[]`，表示全部提供商，沿用常规模型池。指定范围后，`resolveSwarmTotalConcurrencyCap` 要求最新目录至少确认一名角色的实际主模型在范围内。离线、目录失效或全员未命中时使用常规上限。传输层允许最多 32 个提供商 ID，每项去除两端空白后长度为 1–64，保留字 `auto` 无效。`normalizeSwarmProviders` 将 ID 转为小写，逐项剔除非法值，按首次出现顺序去重。`providerPolicy` 决定非空范围的处理方式。

- `filter`（默认）按角色实际解析的主模型提供商计算并发，包含按需角色。提供商未知、仍为 `auto` 或未选中时采用基础上限，角色可继续使用原模型池。
- `override` 先按原顺序保留已解析模型池中命中的候选。例如只选 Codex 时，运维可将原候选 Astra 提为首选，架构顾问仅隐藏 Antigravity 候选。没有命中时在所选目录中依次尝试角色首选池、角色普通匹配和可选的就绪默认模型。最后一步允许高成本模型，目录自动匹配始终使用 `modeId: ""`。没有可用模型时回到常规解析结果。

临时切换只作用于本次解析。成员摘要和名册快照仅在主模型切换时增加 `swarmProviderOverridden: true`，会话覆盖仍由 `overriddenInSession` 表示。角色模板和会话保存值用于关闭或到期后的恢复。创建角色时按临时模型池补全思考档位、特性和团队元数据。

`shared/swarm-mode.ts` 从 v0.19.1 起导出 `SwarmExpiryMode` 和 `resolveSwarmExpiryMode(settings)`，供设置界面与服务端共用。可选偏好 `fixedExpiresAt` 接受 `1..MAX_SWARM_DATE_MS` 的整数 Unix 毫秒时间戳或 `null`，旧设置缺省时沿用原模式。`MAX_SWARM_DATE_MS` 为 8,640,000,000,000,000。设置、摘要及派发状态均按此上限校验时间戳。`isSwarmFixedExpiryInPast` 在截止时刻及之后返回 `true`。

- `until` 表示指定截止时间。`fixedExpiresAt` 有值时优先于 `durationHours`。运行中改为固定时间或调整截止时间时更新 `expiresAt`，沿用原 `activatedAt`，原值缺失时取当前时间。仅调整未来截止时间时 `computeSwarmGeneration` 保持稳定。
- `duration` 从激活时刻起计 2、6、12 或 24 小时，默认 24 小时。运行中更改时长或从固定截止切回时长时重新计时。
- `manual` 对应 `durationHours: null` 且无固定截止时间。切回手动时刷新激活时间并清空 `expiresAt`。补丁显式传入 `durationHours` 时会清除固定截止偏好，除非同时传入非空的 `fixedExpiresAt`。

显式开启时按当前时间和所选偏好写入 `activatedAt` 与 `expiresAt`。关闭清空这两个窗口时间戳，保留偏好。每次打开指挥、预览、查询名册或工作区时优先读取已保存的 `expiresAt`。启用且缺失该值时先取固定时间，再按激活时间与时长推算。时长模式缺少两个窗口时间戳时返回 `active: false, expired: false`。

到达或已超过截止时间时立即返回 `enabled: true, active: false, expired: true, remainingMs: null`，包括开启时选中已过去的截止时间。切换提供商范围、策略或层级沿用原窗口。到期后编辑偏好保留原激活时间和已过期的截止时间（含推算值）。重新开启需调用 `buildSwarmModeTogglePatch(current, true)` 或显式传入 `applySwarmModePatch(current, { enabled: true })`。横幅按 `remainingMs` 向上取整显示分钟数，含标题最多 240 字符，协作提示最多 140 字符。

`computeSwarmGeneration` 将激活状态和时间、并行策略、倍率、目标值、规范化的提供商列表、提供商策略、补齐默认值的 `maxDepth`、预设 ID、团队同步指纹与目录版本合成配置指纹。仅改变深度也会改变配置指纹。Root 按新配置开启下一代运行时，旧代未绑定票据过期，已绑定实例继续占用容量。

实时名册、历史缺失时的实时回退和工作区查询在宿主异步读取结束后重新取缓存中的 `swarmMode`。每次响应按同一份状态计算模型池、成员容量、各指挥的子会话同步计划和横幅。打开指挥时若预计算期间发生设置变更或到期，跳过旧的漂移提示，下一次实时名册提供新计划。预览优先取表单传入的 `swarmMode`，省略时在模型目录读取完成后取最新设置。工作区返回去掉 `configured` 的状态摘要。成员摘要的 `baseMaxConcurrency` 为保存值，`maxConcurrency` 为生效值。工作区在合并指挥直属会话和外部 worktree 快照后统计容量，缺少明确指挥或读取子会话失败时省略槽位。

激活时，指挥提示词在调度规则后加入 Swarm 段，已有指挥在下一次 `team_get_roster` 调用时读到同样的横幅。仅在生效提供商范围内临时解除 Fable、Astra 6.0–6.2 或版本不明 Astra 的跨角色并行软限制，独立模块、文件、测试和审查可并行扇出。写入冲突先分配 worktree，指挥统一审查合入。Freefall 同机独占 `maxDesktopConcurrency = 1`，移动设备按 ID 串行。关闭或到期后回到常规上限，运行中的实例继续执行。

存在权威快照时，`team_get_roster`、名册快照与明确指挥的 `team.workspace_state` 将整个 Root 池投影到 `swarmCapacity`，包含二级 Helper。目标和倍率模式均可提供 `totalCap`、`totalRunning`、`totalIdle`、`totalAvailableSlots`、`capacityKnown`、`reservedCount`、`pendingWakeupCount` 和 `authoritative: true`。缺少权威快照时，生效的目标总池回退到直属成员摘要。批量派发以 `team_swarm_plan` 的 `authoritativeCapacity` 为准。名册与快照同时返回 `swarmExpiresAt`，定时模式为 ISO 8601 截止时间，手动模式为 `null`。实时回退（`live-fallback`）按当前窗口生成，历史记录（`recorded`）保留采样时的截止时间和容量。

子会话扫描失败或取消时，名册在所有模式下均返回 `agentListError: "agent-list-unavailable"`，将各角色的 `availableSlots` 置零，并提示当前占用未知、重新查询后再派发。工作区省略各角色容量统计。共享总池生效时，`swarmCapacity` 保留总上限，将 `capacityKnown` 设为 `false`，三个计数以 0 占位。

### 4.2 常驻角色（Core）

v0.8.1 的 `createDefaultPresets()` 依次返回全栈开发团队（`default-fullstack`）和 3D 建模团队（`default-3d-modeling`）。新设置的 `defaultPresetId` 仍为 `default-fullstack`。全栈团队有 7 个角色，其中 4 个常驻角色默认开启。

| 角色 ID | 名称 | Provider / Model | Thinking | Mode | Features | 职责 |
| --- | --- | --- | --- | --- | --- | --- |
| `backend` | 后端开发 | `auto`，Codex 优先 Astra 6.3 及更新版，其次 Sol | 首选 `xhigh` | 继承默认权限 | 支持时使用 `service_tier: "default"` | 服务端/daemon/API/数据层/算法逻辑/单元测试 |
| `frontend` | 前端开发 | `auto`（宿主机自适应） | 宿主机自适应 | 继承默认权限 | 宿主机自适应 | UI 组件、交互体验、样式主题、跨端响应式适配 |
| `advisor` | 架构顾问 | `auto`，首选 Codex 最新 Astra（如 `codex/gpt-6.3-astra`），候选 `antigravity/gemini-4-carbon` | Astra 依次优先 `max`、`xhigh`、`high`，Carbon 优先 `high`，其次 `medium` | 继承默认权限 | Astra 在支持时使用 `service_tier: "default"` | 只读提供架构方案、技术取舍、根因定位与独立第二意见 |
| `devops` | 运维与部署 | `auto`，首选 `antigravity/gemini-helium`，候选 2 为 `codex/gpt-6.3-astra` 或更新版，旧宿主机可用 Sol | Helium 优先 `high`，Codex 优先 `medium` | 继承默认权限 | Codex 支持时使用 `service_tier: "default"` | 验收通过并明确部署目标后执行构建、发布与上线，并验证健康状态和回滚方案 |

v0.5.7 的后端、审查和验收角色继续默认使用 Codex 的 `gpt-6.3-astra`。Plus、Pro 与包含 Work 和 Codex 用量的 Business 席位在同一订阅和标准速度下，GPT-6.3 Astra 的包含用量约为 GPT-6.2 Astra 的 3 倍。旧宿主机缺少可选的 Astra 6.3 或更新版时，这三个角色优先回退到 `gpt-6.2-sol` 家族。[OpenAI Work 和 Codex 用量说明](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex)

架构顾问独立分析并提供推荐与风险依据，全程只读。默认模型池按宿主机实际就绪模型保留上述顺位，旧宿主机仍可选旧版 Astra。顾问的 Astra 槽位优先使用 `max`（最大），偏好列表不包含 `ultra` 和 `persistent`。用户明确指定且模型支持的思考档位优先。两个目标均不可用时，按 Codex、Antigravity、Claude 及其他就绪提供方的顺序匹配常规模型，解析状态仍为 `auto-matched`。`architect`、`consultant`、`second-opinion` 共用顾问匹配偏好。

运维与部署默认并发为 `1`，在同一指挥会话内串行发布。v0.10.1 的 `devops` 和别名 `ops`、`sre`、`deploy`、`release`、`infra` 共用 `DEVOPS_PREFERENCES` 双模型池。首选 Antigravity Helium，思考档位依次为 `high`、`medium`、`low`。候选 2 在 Codex 直连与 `auto/` 路由中选取最新可用的 Astra 6.3 及以上版本，缺失时回退到最新 Sol（如 `auto/gpt-6.2-sol`），思考档位依次为 `medium`、`high`、`xhigh`。模型支持用户显式指定的思考档位时优先采用该档位。自动匹配的 `modeId` 始终留空。

只有一个槽位命中时仅保留该模型。例如 Antigravity 只有 Neon、Carbon 且 Codex 有 Astra 6.3 时，运维仅使用 Astra。两者均未命中时，按 Codex、Claude、Antigravity、其他就绪提供方的顺序选择常规默认模型，例如 `gpt-5.4`、`claude-sonnet` 或 `gemini-4-neon`。

### 4.3 按需角色（On-demand）

| 角色 ID | 名称 | Provider / Model | Thinking | Mode | Features | 定位 |
| --- | --- | --- | --- | --- | --- | --- |
| `reviewer` | 代码审查官 | `auto`，Codex 优先 Astra 6.3 及更新版，其次 Sol | 首选 `xhigh` | 继承默认权限 | 支持时使用 `service_tier: "default"` | 深度 Code Review、架构风险/边界条件/安全审计，只读审查 |
| `qa` | 测试与验收 | `auto`，Codex 优先 Astra 6.3 及更新版，其次 Sol | 首选 `xhigh` | 继承默认权限 | 支持时使用 `service_tier: "default"` | 编写单元/集成/E2E 测试、复现 Bug、跑回归验证 |
| `explorer` | 代码库侦察员 | `auto`，Antigravity 优先 Helium、Argon，再尝试 Claude Haiku，Codex 依次优先 Luna、Terra、Sol、Astra 6.3 及更新版 | `medium` → `low` → `high` | 继承默认权限 | 宿主机自适应 | 代码库检索、依赖梳理、日志定位、文档整理 |

审查官只读检查，分「真实路径阻断」和「理论边界/可选加固」两栏报告。前者要给出正常使用下可复现的前置条件、文件位置和影响。后者供选做，禁止仅为加强防御性校验而阻断或收紧正常路径。顾问只读分析，区分真实风险与理论边界，给出明确推荐、权衡依据以及对正常使用的误伤评估。

3 个按需角色默认关闭。预设用 `enabled` 区分常驻与按需角色，指挥按任务或用户要求调用按需角色。

v0.8.1 新建全栈预设的 `maxConcurrency` 按 `backend`、`frontend`、`advisor`、`devops`、`reviewer`、`qa`、`explorer` 顺序为 `2/2/2/1/2/3/3`。迁移到 v10 时保留已保存的 QA 上限。v5 隐式全栈预设迁移后各角色仍为 1。同模型并行使用同一首选模型，候选用于限流、不可用、深度推演或异构会诊。Astra 6.3 及更新版按各角色上限并行。Fable、低于 6.3 或版本不明的 Astra 继续受跨角色软限制，单指挥默认最多同时运行一个高成本实例。用户本轮明确点名时可以并行多个高成本实例，仍受各角色上限约束。

### 4.4 3D 建模团队（`default-3d-modeling`）

通过输入框团队选择器或 `/team preset default-3d-modeling` 可切换到 Blender 团队。`createDefault3dModelingPreset()` 保持 `commanderNoDirectEdit: true`。成员的 `id` 与 `roleId` 相同，均保存为 `provider: "auto"`，模型、思考档位和权限模式留空，特性与手动候选池为空。自动匹配按角色偏好解析，每个槽位的 `modeId` 始终留空，由宿主机决定权限。

| 角色 | 启用方式 | 并行上限 | 职责 | 自动匹配偏好 |
| --- | --- | --- | --- | --- |
| 几何建模师 `modeler` | 常驻 | 2 | 用 `bpy` 按尺寸构建几何、拓扑和几何节点 | Codex `gpt-6.3-astra` 及更新版，其次 `gpt-6.2-sol`，首选 `xhigh` |
| 材质灯光师 `lookdev` | 常驻 | 2 | UV、PBR 材质、灯光、相机与渲染 | 首选 Codex Astra 6.3 及更新版，其次 Sol，优先 `xhigh`。候选 2 为 Antigravity Neon，其次 Carbon，优先 `high` |
| 视觉顾问 `art-director` | 常驻 | 2 | 只读评审多视角图像，检查比例、剪影、穿模、光影与构图 | 复用 `advisor` 双模型池，最新 Codex Astra 优先 `max` → `xhigh` → `high`，候选 2 为 Antigravity Carbon，首选 `high` |
| 导出与验收 `exporter` | 常驻 | 1 | 清理场景、打包贴图、核查预算、验证交付文件 | 独立轻量配置，Codex Luna → Terra → Sol → Astra 6.3 及更新版，首选 `high`，再尝试 Claude Haiku、Antigravity Helium / Argon |
| 绑定与动画师 `rigger` | 按需 | 1 | 骨骼、权重、约束、关键帧与运镜 | 同 `modeler`，Codex Astra / Sol，首选 `xhigh` |
| 概念与参考设计 `concept` | 按需 | 2 | 整理三视图、尺寸比例、色板和参考说明 | 同 `frontend`，单模型优先 Antigravity Neon，其次 Carbon，首选 `high` |
| 场景侦察员 `scene-scout` | 按需 | 3 | 只读盘点数据块、集合、缺图、链接库和面数 | 复用 `explorer` 偏好，Antigravity Helium / Argon 首选 `medium`，再尝试 Claude Haiku、Codex Luna / Terra |

`lookdev` 与别名 `shading`、`lighting`、`material`、`render`、`renderer` 共用 `LOOKDEV_PREFERENCES`。首选槽位在直连与 `auto/` 路由中优先匹配 `gpt-6.3-astra` 及更新版，旧宿主机跳过高成本的 `gpt-6.2-astra`，回退到 `gpt-6.2-sol`。思考档位依次为 `xhigh`、`high`、`medium`，目录支持时设置 `service_tier: "default"`。候选 2 依次匹配 `gemini-4-neon`、`gemini-4-carbon`，思考档位依次为 `high`、`medium`。只有一个槽位可用时保留该模型。两者均未命中时，`resolveRoleFromCatalog` 按 Codex、Antigravity、Claude 及其他就绪提供方的顺序匹配，命中后仍为 `auto-matched`，无回退警告。

`explorer` 和 `scene-scout` 共用 `EXPLORER_PREFERENCES`。若 Antigravity 只有 Neon、Carbon 等非轻量模型，先尝试 Claude Haiku 和 Codex 偏好列表。所有偏好均未命中时才按提供方顺序采用常规默认模型。

`exporter` 与别名 `tech-artist`、`export`、`asset-qa`、`packaging` 使用独立的 `EXPORTER_PREFERENCES`，首选 Codex Luna。无可用 Codex 时先尝试 Claude Haiku，再尝试 Antigravity `gemini-helium`、`gemini-4-argon`。思考档位依次为 `high`、`medium`、`xhigh`。

角色别名只参与模型匹配，例如 `geometry`、`lighting`、`visual-advisor`、`asset-qa`、`animation`、`moodboard`、`blender-scout` 分别对应表中七个角色。常规匹配排除 Fable 和低于 6.3 或版本不明的 Astra。视觉顾问与架构顾问共享指定旧版 Astra 的例外，仍遵守单指挥高成本并发限制。

**同一活跃 Blender 场景或同一 `.blend` 文件只允许一个写入者。** 实时 Blender 进程与打开的场景由成员共享。指挥通过 `commanderExtraInstructions` 串行安排建模、材质等主场景写操作。并行任务各自生成独立 `bpy` 脚本或子资产 `.blend`，随后依次执行脚本或通过 Append / Link 合并。只读角色可以并行审阅渲染图和数据块。并行上限只表示可调度实例数，插件不对场景加锁。

建模、材质与灯光的关键节点完成后，先渲染或截取多角度视口图，由 `art-director` 验收。明确验收与导出目标后，`exporter` 清理场景、应用变换并核对归零状态，检查法线、面数与贴图打包情况，再按要求导出并验证 GLB、FBX、OBJ 或 STL。

---

## 5. 插件架构设计

### 5.1 共享契约（`shared/`）

- `shared/settings.ts`：
  - 使用 `defineSettings`（`scope: "host"`, `version: 10`）和 Zod schema 定义持久化配置。
    - v1 先执行既有的高成本模型迁移，替换为 `auto/gpt-6.2-sol`。
    - v2 → v3 在已保存的 `default-fullstack` 缺少 `advisor` 角色时补齐，优先插在 `frontend` 后，无 `frontend` 时追加到末尾。插入时分配未占用的稳定 ID，设 `maxConcurrency: 1`。
    - v3 → v4 只为缺少 `additionalModels` 的成员补 `[]`。单模型成员沿用 v3 指纹的序列化与哈希格式。
    - v4 → v5 保留预设内每个成员 ID 的首次出现，为后续冲突分配未占用的后缀。迁移幂等，模型配置指纹保持兼容。预设 schema 校验成员 ID 唯一性。
    - v5 → v6 为存量缺省的 `maxConcurrency` 补 `1`，保留显式值。预设内 `roleId` 忽略大小写必须唯一。迁移保留首次出现的角色 ID，为其余重名角色分配未占用的后缀。`computeTeamSyncFingerprint` 包含并发上限，`computeMemberConfigFingerprint` 沿用 v0.4.2 的单模型及有序模型池指纹，会话模型覆盖继续有效。
    - v6 → v7 仅在已保存的 `default-fullstack` 缺少 `devops` 和 `ops`（忽略大小写）时补齐 `devops`。优先插在 `advisor` 后，其次在 `frontend` 后，均缺失时追加，并分配未占用的稳定 ID。保留既有成员的配置、并发值、模型池及会话模型覆盖指纹。未保存预设的 v6 设置沿用新的默认预设及其并行度。
    - v7 → v8 在已保存的预设数组末尾追加缺失的 `default-3d-modeling`。按 ID 忽略大小写判重，保留同 ID 的自定义模板。保持 `defaultPresetId`、原预设顺序、成员配置、并发上限、模型池与会话覆盖指纹，保留用户在 v7 删除 `devops` 的选择。
    - v8 → v9 仅迁移桌面设置。`migrateToV8` 只处理低于 v8 的输入，随后 `migrateV8ToV9` 为缺少 `desktopQA` 的设置补齐默认值并继承旧开关。不重建已删除的模板或角色，不改变自定义模型、权限、并发、工作区覆盖和排除目录。v9 及以上继续兼容内联的桌面扩展选项。
    - v9 → v10 的 `migrateV9ToV10` 逐个检查已保存预设中的 `reviewer` 和 `advisor`。角色 ID 忽略大小写，仅当 `rolePrompt` 与该角色 v9 默认原文逐字相同时替换。保留自定义文本，包括空字符串和首尾空白。更早版本先完成原有迁移。
    - 全局设置 `allowCommanderSessionRename` 默认 `false`，`swarmMode` 默认省略。可选的 `swarmMode.fixedExpiresAt` 在设置和摘要中使用同一时间戳约束。Swarm 生效期间，自动创建成员 `autoDispatch`、成员间自动唤醒 `peerWake` 和强制仅走 Swarm 派发 `enforceSwarmDispatch` 均默认开启。设置层保留字段的缺省态，运行时将缺省解析为 `true`，保留显式 `false`。单独调整开关保留原激活和到期时间。关闭或到期时三项均停用。
    - v0.20.0 服务端的 `team.workspace_state` 和 `team.preview_prompt` 响应兼容 v0.19.1、v0.19.2 客户端。两者沿用这两个版本的严格嵌套 `SwarmModeSummarySchema`，通过可选顶层布尔字段 `swarmEnforceDispatch` 返回配置偏好，取值为 `configured.enforceSwarmDispatch !== false`。这两个版本的客户端在顶层解析时忽略新增字段。v0.19.0 的严格解码器缺少 v0.19.1 新增的 `swarmMode.fixedExpiresAt` 以及 `swarmBoard` 下的 `agentTitles`、`removedAgentTitleIds`、`agentTitlesAuthoritative`，遇到这些字段会拒绝响应。
    - v0.19.1、v0.19.2 客户端省略 `dashboardVersion` 时，`team.swarm_board_detail` 和 `team.swarm_changes` 在运行中、无运行、到期后 `draining` 三种场景均沿用旧版响应。详情把标题放在严格的 `board` 内，增量把标题放在严格的响应顶层。无运行时两者均返回 `ok: false` 和 `swarm-board-unavailable`，详情的 `board` 为 `null`，增量的 `needsResync` 为 `true`。
    - 成员配置和团队同步指纹均排除这些偏好。`computeSwarmGeneration` 沿用 v0.19.0 的输入编码，仅对 `autoDispatch`、`peerWake` 两个原始开关值分别做 `Boolean` 转换，均为 `false` 时省略尾部，其余组合追加 `[autoDispatch, peerWake]`。续派先校验当前生效配置的指纹。仅在持久化的这两个开关均缺省时，允许使用同一激活窗口、预设、并发、提供方、深度、同步指纹及目录版本重算的旧版空尾指纹。显式切换后若与原运行指纹不符，需重新批准派发。`enforceSwarmDispatch` 在会话打开时独立判断，切换它可沿用当前代次。
    - 更早版本先执行对应的历史迁移。未保存 `presets` 时，v6 和 v7 直接使用 schema 的两套默认值。v6 以前仅将隐式全栈团队的成员并发设为 `1`，新建的 3D 建模团队保留自身并行上限。
    - `enabled`: 全局是否启用团队指挥模式（默认 `true`）
    - `autoApplyToNewTopLevelAgents`: 是否对新开的顶层会话自动注入（默认 `true`）
    - `autoArchiveStaleSubagents` 控制自动清理，缺省为 `true`。旧配置通过 schema 补齐，显式 `false` 保留。该字段不参与成员或团队同步指纹。
    - `shared/desktop-qa-settings.ts` 导出纯函数 `resolveDesktopQaSettings` 和 `applyDesktopQaPatch`。显式 `desktopQA` 为权威来源，`enableFreefallMcp` 仅作兼容镜像，缺少新对象才读取旧布尔值。解析与写入均同步镜像。开关不参与成员或团队同步指纹。
    - `excludedDirectories`: 排除目录列表（如 `~/Downloads` 默认可配置跳过，避免闲聊目录也被当成开发项目，默认可留空或提供快捷排除提示，按设置开关决定）
    - `defaultPresetId`: 当前默认团队模板 ID
    - `presets`: 团队模板数组，每个模板包含：
      - `id`, `name`, `description`
      - `commanderNoDirectEdit`: boolean（默认 `true`，指挥不直接改代码）
      - `commanderExtraInstructions`: string（自定义补充指挥规范）
      - `members` 每项以 `provider` 和 `model` 保存首选，以 `additionalModels` 保存最多五个有序候选。每项各自保存 `thinkingOptionId`、`modeId` 和 `features`。同一角色内提供方与模型的组合唯一，提供方大小写等价。`auto` 角色的手动候选数组为空。
      - `maxConcurrency` 是成员的基础并行上限，取 1–128 的整数，schema 缺省为 1。`getMemberMaxConcurrency` 为尚未解析的成员补齐并规范化上限。
    - `workspaceOverrides`: `Record<string, { enabled?: boolean; presetId?: string }>`（按项目/工作区路径或 ID 覆盖默认行为）
    - 内置成员使用 `provider: "auto"` 和空模型字段。服务端解析提供方、模型、思考等级和特性。自动匹配和回退沿用 Paseo 默认权限。就绪的显式配置项可以使用该提供方支持的已选模式。
  - 常量定义：
    - `METADATA_KEYS`:
      - `teamEnabled`: `"paseo-team-manager.enabled"`（`boolean`，单会话显式覆盖）
      - `presetId`: `"paseo-team-manager.presetId"`（`string`，单会话显式指定模板）
      - `roleId`: `"paseo-team-manager.role"`（`string`，子智能体角色标识）
      - `memberOverrides`: `"paseo-team-manager.memberOverrides"`（指挥会话的角色模型覆盖，按小写 `roleId` 存储）
      - `managedTitle` 对应 `"paseo-team-manager.managedTitle"`，保存 `{ version: 1, agentId, managedTitle, updatedAt, origin?, disabled? }`。空标题基准记作 `null`。
    - `LABEL_KEYS`:
      - `role`: `"paseo-team-manager.role"`
      - `preset`: `"paseo-team-manager.preset"`
- `shared/contracts.ts`：
  - 插件 RPC 契约（`defineRpc`）：
    - `getProviderCatalogRpc`：读取当前 host 可用 providers / models / modes / features，供设置页下拉选择，避免手写 model ID。
    - `getSessionTeamStateRpc`（`team.session_state`）按 `agentId` 直接刷新，可带 `workspaceId` 和 `cwd` 作为缺省值。返回扁平的 `sessionKind`、角色和指挥来源、冲突原因、归档保护、父 ID、有效策略与显式设置、模板、历史确认、待重载及能力摘要。读直接父标题限 500 ms，失败为 `null`。目标不存在或已归档时读取失败。无打开记录时 `capabilities` 为 `null`。
    - `setSessionTeamModeRpc`（`team.set_session_mode`）按会话串行，直接刷新后验证身份。合法指挥可选 `auto` 清除会话开关与模板、`off` 关闭、`preset` 启用指定有效模板，均保留身份。无管理子会话仅可 `enable_nested_commander`，同时写入 kind、启用和指定或当前有效模板。`disable_nested_commander` 清除这三项，标签管理返回 `label-managed` 并建议关闭。失败返回 `ok: false`、`reason` 与 `error`。v0.22.7 起，写后复核会话身份和归档状态，目标未归档且状态为 `idle` 或 `closed` 时可以重载。前端对这两种状态提供单会话重载，统一传 `{ agentId, action: "reload_if_idle" }`。手动重载在队列内刷新状态，不写 metadata。忙碌时返回 `agent-busy`，重载失败时返回 `reload-failed`，均保留 `reloadRequired: true`。两个 RPC 都不扫描工作区或拉取模型目录。
    - `getWorkspaceTeamStateRpc` 返回工作区有效预设。若请求指定本工作区活跃指挥，合并该指挥在外部 worktree 的存活直属子智能体，否则合并本工作区全部活跃指挥的外部直属子智能体。按 agent ID 去重，按对应父指挥的有效配置计算偏移。无本地目标父指挥的外部会话排除在结果之外。指定会话时优先使用自身目录。工作区视图仅按本地活跃指挥推断，唯一时返回 `activeCommanderId`、完整生效模板、覆盖和解析后的成员。下级指挥保留真实父 ID，归属独立。
    - `clearSessionOverridesRpc`（`team.clear_session_overrides`）接收指挥 `agentId`，以 `roleId` 清除单角色，或以 `clearAll: true` 清除全部。返回 `ok`、最新生效的 `sessionMemberOverrides` 和可空 `error`。
    - `setSessionTitleManagementRpc`（`team.set_session_title_management`）只接收 `{ agentId, enabled }`，返回授权状态、当前标题、管理基准、能力可用性、`ok`、`error`、`reloaded` 与 `reloadRequired`。`team.workspace_state` 在能确定活跃指挥时提供可选的 `sessionTitleManagement` 摘要，并用 `capabilityReason` 解释不可用的原因。
    - `archiveStaleSubagentsRpc`（`team.archive_stale_subagents`）使用 `ArchiveStaleSubagentsInput` 和 `ArchiveStaleSubagentsOutput`。传入非空 `commanderId` 仅处理该指挥的直属子会话。全宿主机只接受 `{ includeAllCommanders: true }` 或兼容旧调用的 `{}`。严格拒绝未知键、无 ID 的 false 和同时指定 ID 与全量的请求。
    - `reloadIdleSessionsRpc`（`team.reload_idle_sessions`）供全局团队管理设置页显式调用。输入为 `{}`，作用范围覆盖当前宿主机所有工作区，包括团队外会话。
    - `previewCommanderPromptRpc`（`team.preview_prompt`）同时预览指挥和指定角色的指令。可选 `desktopQA` 是无默认值的局部补丁，按字段合并并重新校验超时。开关优先级依次为 `desktopQA.enabled`、旧请求字段 `enableFreefallMcp`、宿主值，显式 `false` 生效。预览不写回设置。
    - `ResolvedModelSpec` 统一描述解析后的池成员。工作区状态、预览、实时名册和名册快照中的 `poolModels` 以当前首选为第一项。旧负载缺少该字段时解析为 `[]`。
    - `ResolvedMemberSummarySchema` 增加 `maxConcurrency`。`WorkspaceTeamAgentSchema` 与 `RosterSnapshotAgentSchema` 增加 `agentWorkspaceId`、`cwd` 和 `isExternalWorktree`。后者按子会话实际工作区 ID 与指挥所在工作区 ID 的差异标记。
- `shared/prompt-builder.ts`（v0.10.0）
  - 3D 建模团队中，`lookdev` 与 `modeler` 的首选参数相同时，提示词用“主模型参数同modeler”引用首选，并单独列出 `lookdev` 的 Antigravity 候选。
  - 指挥提示词只声明一次 `create_agent` 的标签、标题和任务参数。每个角色保留职责与并行上限。常驻角色的主模型只展示 `provider` 和非空 `settings`。正常匹配的主模型参数完全相同时，后续角色引用首个角色的主模型参数。带候选的角色若仅思考档位有差异，提示词列出首选模型、参数来源及该角色独立的 `thinkingOptionId`。`fallback-host` 始终单独展示替换原因和完整模型参数。候选池和会话覆盖提示按角色展示。
  - 需要发现模型的常驻角色按解析状态（`fallback-caller` 或 `unresolved`）和占位指引分组。同组多个角色共用一条 `list_providers / list_models` 指引，按角色分别选型，非空设置仍随角色展示。单个角色保留状态、原因和占位参数。名册中的 `buildMemberCreateAgentParams` 仍为每个成员生成独立模板。
  - 七条调度规则覆盖宿主工具调用、实时容量、复用与同步、工作区隔离、单向回调、模型成本和覆盖更新。已有子智能体的同步计划保留完整操作参数。`team_get_roster` 继续通过 `buildMemberCreateAgentParams` 返回每个角色的 `provider`、`settings`、`labels` 和 `recommendedTitlePrefix`。
  - 所有预设和调度模式都由指挥作最终裁决。审查官与顾问仅可举证建议，无否决权。指挥独立核实阻断和返工提案的真实运行路径、宿主事实与产品意图，驳回不可达假设、极低概率竞态和误伤正常使用的过度校验。严宽争议按产品目标权衡，必要时异构复核或请示用户。工人池开启时，第 8 条要求先核实 `propose_tasks` 与审查阻断，再选 `approve_task` 或 `reject_task`。
  - 子智能体保留工作目录、职责和角色指令。Swarm 开启时精简通用说明。以测试工作目录 `/tmp/dev/projects/paseo-team-manager` 和默认桌面设置测量，两套内置预设的 14 个角色在两种派发风格下均不超过 590 字符。末行预算为可派发 Lead 62、Helper 48、其他成员 50 字符。
  - Freefall MCP 默认关闭，提示词不含 Freefall 指令。新建全栈预设的 QA 并行数为 3。开启后，指挥在调度规则与补充指令之间收到按宿主机 OS 生成的多路 QA 调度指引。为避免多个会话争抢屏幕焦点，同一目标与授权范围的完整流程只派一个 QA 串行执行。子智能体在“执行与回报”之前按 `resolveFreefallRoleTier(roleId)` 分层注入，角色 ID 去除首尾空白并转小写后精确匹配。
    - `operator` 包括 `qa`、`test`、`tester`、`e2e`、`verify`、`verification`、`gui`、`desktop`、`computer-use`、`automation`。操作共享桌面或用 Freefall 驱动 iOS 模拟器时申请同机桌面锁。macOS Freefall 预检后按策略走批次或一次自主提交，仅允许 `background`，禁止切换 `drive`、逐帧指挥或逐次点击。
    - `observer` 包括 `frontend`、`ui`、`web`、`client`、`mobile`、`ux`、`devops`、`ops`、`sre`、`deploy`、`release`、`infra`。仅用宿主已提供的只读工具观察隔离目标（macOS 用 `freefall_observe` 和 `freefall_decide`），遇活动任务避让，遇无关或隐私画面立即停止且不转发。交互流程交由指挥派发 QA。
    - 其余角色返回 `null`，包括后端、顾问、评审、侦察和所有内置 3D 建模角色，子智能体提示词零额外开销。
  - 开启 Freefall 后 macOS 指挥桌面段上限 1,050，规则 1 上限 190。QA 桌面段仍为八条，上限 3,150。关闭 Swarm 时单模型 Astra xhigh 实测 2,217 字符（上限 2,220），max 实测 2,276（上限 2,280）。运维双模型固定增加 117。空目录下 Antigravity 调用方与未指定调用方分别为 1,895 和 1,876（上限 1,900），后端子提示词为 436（上限 500）。名册每个成员增加 `baseMaxConcurrency`，空目录且无子会话时，刷新后调用方为 Codex 的结构化结果为 5,616 字符，Antigravity 为 5,756，均小于 5,900。

### 5.2 服务端（`index.server.ts` + `server/`）

v0.20.0 注册 **28 个 RPC/订阅**（24 个请求和 4 个订阅）、**9 个 Hook**。按会话权限挂载的 **6 个 MCP 工具**为 `team_get_roster`、`team_update_member_model`、`team_rename_session`、`team_desktop_qa_lock`、`team_swarm_plan` 和 `team_swarm_board`。工具输入契约在 JSON Schema draft-7 与 draft-2020-12 的 input、output 两个方向均要求零 `$ref`、`$defs` 和 Unicode 属性正则 `\p{…}`、`\P{…}`。复杂约束由运行时校验。

- `server.registerSettings(teamSettings)` 订阅设置并保留最后有效快照。创建和打开钩子在尚无有效设置时暂停注入。
- `server/provider-catalog-cache.ts` 按规范化 `cwd` 缓存目录和抓取时间，最多 32 个作用域。钩子最多等 2 秒，随后取当前目录的缓存。提供方通知和清理递增缓存代数，在途旧请求不能写回快照。目录 RPC 复用缓存和强制刷新路径。
  - v0.20.0 的 `SwarmRuntimeService.prepare()` 为目录读取预留 4,500 ms，单次 `controls.list` 的 `controlTimeoutMs` 为 2,500 ms。一次读取可使用 `incomplete` 快照，下次读取仍会尝试补全。
  - 同一 `cwd`、同一 `epoch` 的普通重试通过 `shouldReplaceSnapshot` 按提供商 ID 逐项比较状态、错误、模型、模式与控件等完整字段。仅抓取时间或提供商排列顺序变化时，等价的不完整快照复用原对象及 `snapshotVersion`。任何一项降级或能力变化都会推进版本，使依赖旧目录的限定范围计划返回 `CATALOG_STALE`。迟到的不完整结果无法覆盖已完成的并发读取。显式强刷与跨代失效仍走更新路径。
- `shared/catalog-defaults.ts` 按顺位解析自动或手动模型池。`resolveRoleFromCatalog` 先按模型池顺序查找可用目标，再调用 `chooseEntry` 选择常规默认模型。单模型解析始终排除 Fable、低于 6.3 或版本不明的 Astra。旧版 Astra 例外仅适用于顾问角色的自动池。
- 自动匹配在直连和 `auto/` 路由中按数字版本择新，同版本优先精确 ID。Helium 先匹配 `gemini-helium`，再按 `gemini-4-helium` 匹配版本化家族。`explorer`、`scene-scout`、`exporter` 在 Antigravity 上均优先匹配 Helium，其次 `gemini-4-argon`。`pickCatalogDefaultModel` 与 `isAntigravityNativeModel` 均排除 `gemini-3.8-flash` 和所有 Gemini Hydrogen 版本（包括 `gemini-4-hydrogen`、`gemini-hydrogen`）。目录仍提供的显式固定模型继续生效。
- 显式模型在同一就绪提供方的可选项中先精确匹配 `id`，再匹配唯一的 `aliases` 别名，均区分大小写。命中别名时保留预设原文，以正式 ID 派发、核对权限和同步会话，沿用有效的模式、思考等级与特性。编辑器与面板显示正式名称。多个槽位指向同一正式 ID 时保留第一个精确匹配的槽位。
- 显式模型缺失、不可选或别名有歧义时，按家族匹配可用版本。自定义路由优先本前缀，其次尝试直连和 `auto/`。替换槽位清空 `modeId`，仅保留新模型支持的思考等级。目录控件只校验实际采集的默认模型，其他模型保留显式特性。重复目标优先保留精确槽位，多个替换目标相同时保留第一个。有效池包含替换时返回 `fallback-host`，通过 `fallbackReason` 说明原模型与替换模型。仅丢弃不可用槽位且仍有精确匹配时返回 `explicit`。
- `server.addHook("agent.create.before", ...)`:
  - 直接读取请求 `workspaceId` 判定策略，排除显式指挥和冲突身份。策略生效且新会话显式携带 `paseo-team-manager.role` metadata 时才查询目录。指定模型时精确匹配候选，模型缺省时选同提供方的第一项，再补齐缺省字段。
- `server.addHook("agent.open.before", ...)`:
  - 跳过 `purpose === "history"` 与 `background === true`。
  - 指挥和子智能体分支均将宿主的 `hostPlatform`、`desktopQA` 和兼容镜像传给提示词构建函数。开关开启时，仅给带可信角色标签或角色元数据的操作员子会话追加 `team_desktop_qa_lock`。标题回退只用于恢复提示词。插件沿用宿主已有的桌面工具与权限。
  - 按实例缓存会话身份和 `request.capabilities`。独立检查 `tools`、`disabledTools` 和 `appendSystemPrompt`，跳过受限部分并记录原因。按会话记录配置代次与已打开代次，只有匹配当前配置的打开事件可确认该代次。重载期间由 `reload()` 的完成结果确认，失败保持待重载。关闭清理打开缓存，归档或卸载清理代次。所有前台轮次登记改名令牌，子会话的 QA 轮次同步记录，不等待身份查询。租约必须绑定服务端活跃轮次，申请时独立读取成员、直属指挥、成员三次快照，角色或归属变化即拒绝。
  - 使用统一身份分支。名册和写操作实时刷新核验，避免依赖缺少标签的工具上下文。名册拉取目录后再核验身份与团队使能。A → B → C 中，B 为下级指挥时 C 的容量、漂移和归档仅归 B。
    - **若是团队成员**：按角色标签、元数据、标题前缀的优先级追加专属指令。未显式关闭且本地未启用或缺少有效模板标签时，最多等待 500 毫秒读取直接父指挥。带 Swarm 运行标记的 Helper 还需沿父级 Lead 核验 Root。成员提示词与单会话状态共用模板解析，依次取有效子标签、成员元数据、直属父指挥配置、工作区和默认模板。子角色提示无需目录。
    - **若是顶层或下级指挥**：全局 `enabled: false` 是硬总闸。全局开启时再按优先级计算生效状态（会话 `metadata["paseo-team-manager.enabled"]` > 工作区/目录覆盖 > 排除目录规则 > 下级默认开启，顶层遵从 `autoApplyToNewTopLevelAgents`）。模板依次取有效的会话元数据、标签、工作区覆盖和默认模板。下级指挥只使用自身配置。
      - 若生效，追加指挥团队编排 `appendSystemPrompt` 并挂载以下两个基础工具。满足会话授权条件时额外挂载 `team_rename_session`。
        - `team_get_roster` 返回生效预设、成员创建参数、会话覆盖标记与当前指挥的存活子智能体，同样覆盖派往其他工作区或 worktree 的子智能体。容量按 canonical `roleId` 汇总，`runningCount` 包含 `running` 和 `initializing`，“待命”计数 `idleCount` 仅包含 `idle`。常规与倍率模式按 `availableSlots = Math.max(0, maxConcurrency - runningCount)` 计算剩余槽位，目标模式同时受共享总池余量约束。文本在满槽时要求等待回调，有余量时标明复用与新建的合计额度，发现 `idle` 子智能体时提醒每个角色仅保留最新的一个健康实例。
        - `team_update_member_model` 根据用户要求更新一个角色，或清除一个或全部角色的会话覆盖。覆盖保存到当前指挥的 metadata，重开会话后继续生效。全局预设和其他会话保留各自设置。
- 面板清除 RPC 与 `team_update_member_model` 共用按指挥 ID 串行的元数据写入队列。每次写入读取最新元数据，工具在写入前检查取消状态。

#### v0.20.0 强制仅走 Swarm 派发

`agent.open.before` 在 Brief 检查后、登记打开状态前调用 `SwarmRuntimeService.checkOpenDispatchGate`。仅处理交互式前台新建。全局团队模式、指挥作用域的有效团队配置和 `enforceSwarmDispatchEnabled` 必须同时生效。服务端按本机父链核验顶层或独立下级指挥，`maxDepth === 2` 时沿 Lead 标记或已绑定的手动票据追溯 Root。本机父级读取失败或超过 500 ms 时补查完整宿主目录。已核实父级缺失、关闭、归档或团队禁用时放行。目录无法完整核验或紧凑票据的绑定快照无法确认时，抛出可重试的 `SWARM_DISPATCH_VERIFICATION_UNAVAILABLE`。

Paseo 0.22.x 兼容参数 `relationship: { kind: "detached" }` 会剥离 `paseo.parent-agent-id`。无父级请求中，Composer 通过未加引号的规范键 `metadata["paseo-team-manager.presetId"]` 选择或清除模板时，服务端正常放行顶级指挥。强制派发生效时，服务端仍校验 `labels` 中的角色、模板和 Swarm 标记，`metadata` 中的团队键 `paseo-team-manager.role`、`preset`、加引号的 `presetId`、`swarm-*`、`swarmUnverified`，以及手动票据。门控与工具注入使用相同的会话元数据、工作区和目录计算有效配置。在已禁用的工作区中，会话显式启用团队模式且携带上述成员标记时，同样拦截未经授权的创建。带成员标记的请求也不能靠自行关闭会话团队模式绕过工作区已有的强制策略。

每次 `agent.create.before` 清除无效派发字段时都写入布尔元数据 `paseo-team-manager.swarmUnverified: true`，包括设置尚未就绪或无效的情况。显式独立指挥可以选择模板。角色冲突、未验证的 Swarm 标记和清理记录均阻止指挥豁免。`agent.open.before` 在异步读取后核对设置就绪状态和快照。设置恢复或更新时，服务端在注入工具和提示词前重跑派发门控。强制策略下无票据的成员创建返回 `SWARM_PLAN_REQUIRED`，失败时仅回滚本次临时登记。

完全缺少父级与团队标记的遗留 detached 创建，在 `agent.open.before` 中与人工顶层新建无法区分。Paseo 0.22.x 的两个创建钩子均缺少不可伪造的 `callerAgentId` 或 `source`，待宿主提供后可进一步收紧。

| 创建或打开路径 | 服务端处理 |
| --- | --- |
| 顶层人工会话、显式且无身份冲突的独立下级指挥、后台任务、历史、恢复和已有会话复用 | 通过派发门控。独立下级指挥后续创建普通成员时按自身作用域检查。 |
| 指挥或 Lead 直接 `create_agent`，仅有角色、模板标签或完全无标签 | 抛出 `SwarmPlanRequiredError`（`SWARM_PLAN_REQUIRED`），提示调用 `team_swarm_plan`。用户可在设置页或团队面板的 Swarm 高级选项关闭强制派发。 |
| `autoDispatch` 服务端直派 | 启动摘要由 `authorizeOpenBefore` 核验。还需 `recordTools` 回执确认黑板工具和任务指令已注入。 |
| 非空 `dispatches` 中的手动项 | `ptm_swarm` 票据或旧版运行与派发标记进入 `require-authorization` 路径。校验父链、工作区、角色、运行代次、任务尝试和租约后绑定。手动项无需 SDK 直派回执。关闭自动派发时仍执行票据校验。 |

有父级的派发请求携带伪造、过期、已消费重放的票据或授权中途失败时，以 `SwarmLaunchRejected` 拒绝打开。若已登记临时状态，失败时只撤销本次 `openSeq` 的登记，保留并发打开的新状态。

#### v0.22.0 共享任务池与常驻工人池

**1A 执行模型**。同一 Root 的各角色共享任务池，`pool: [{ roleId, count }]` 设置各角色期望工人数。`shared/swarm-worker-pool.ts` 维护常驻工人、`WorkerLease`、`workerVersion` 和 `poolVersion`，并按 `workerId` 去重计算容量。工人会话可以连续承担多个短期执行认领 `Claim`。在任务入池时验证依赖、路径边界与工作区约束，静态 `writePaths` 延迟到认领时加锁。同一物理工作区的重叠路径可以同时排队，冲突项等待持有者释放，调度器继续尝试其他候选。

**事件驱动调度与锁顺序**。`server/swarm-scheduler.ts` 合并事件触发的重算，并为优先级老化和退役等截止时间安排定时。单次认领或交接按以下八步执行。

1. 在锁外刷新宿主会话、授权、容量与工作区，核验物理 checkout 和工人身份。
2. 按优先级与老化顺序选择候选，预检角色、依赖、Brief、契约和工人适配性。
3. 通过 `WorkspaceClaimCoordinator` 在加锁前恢复并核验认领索引，确定所需工作区及物理身份。
4. 按物理身份稳定顺序获取工作区锁，同一身份按工作区 ID 排序。
5. 在工作区锁内获取 Root 锁，复核运行作用域、授权版本、工人代次、工人与任务版本及 checkout 证据。
6. 准备认领变更，按正在忙的人数检查上限，并检查协作席位及跨 Root 路径互斥。对于 `done + next: true`，在同一草稿中结算原认领并尝试下一项。
7. 持锁原子持久化黑板、工人池、认领和操作回执，并发布认领索引。下一项不可授予时，可提交仅完成原认领的事务。
8. 释放 Root 与工作区锁后发送交接提醒。投递失败由恢复路径处理，已提交的认领仍然有效。

主动 `claim_next` 与自动调度共用认领逻辑。带 `next: true` 的 `done` 在一次事务内释放原静态与动态锁、保存证据并授予下一项。未匹配时按等待原因返回，同一操作的重试使用已持久化回执。工人达到连续认领上限或 checkout 与待执行任务不兼容时，调度器退役空闲工人并按容量和角色目标补位。

**上限低于工人数**。调低上限时已有认领继续执行，持有人照常收到派发通知、留言和契约更新，忙的人数降到上限以下才派新任务。自动派发每提交一项就重新统计，主动领取和完成后续领在 Root 锁内复核，没拿到最后一个名额的一方等下次调度。池外成员结束回合或关闭时，也会重新检查等待中的任务。这时没有新建名额，达到连续认领上限的工人和无法重开的休眠工人仍会退役，工人数低于上限后再补位。其他工人保留，必须新建工人才能做的任务（例如独立工作树）继续等待。

**指挥休眠**。宿主把指挥会话置为 `closed` 且仍保留未归档记录时，暂停向指挥实时投递，保留通知、告警、容量等待、投递游标、预留与派发作业。重开并核实目录后继续处理，用户停止或回合失败形成的暂停仍按原有回合规则解除。归档、删除会清理对应队列。

仪表盘、团队面板、任务详情和订阅通过只读目录查看休眠指挥。用户在仪表盘提交审批或工人池变更时，RPC 先核实管理权限、宿主、工作区、指挥身份与运行范围，再在锁外载入会话。同一宿主的同一指挥共用在途载入，每次请求最多等 12 秒，为 30 秒的插件 RPC 留出复核和提交时间。载入后重新扫描并校验，沿用原操作 ID 和预期版本。无法唤醒时返回 `COMMANDER_WAKE_FAILED`。

工人或助手先于上级恢复时，打开会话只核验当前运行的绑定。调用黑板或规划工具时，插件复核调用者、直属上级与指挥的宿主记录和绑定，在锁外依次载入休眠的指挥、小组长，再按在线权限执行原操作。旧协议的小组长在仍有已绑定助手在线时保留席位。工具和仪表盘共用每个会话的在途载入，整条上级链共用 12 秒等待上限。载入失败时，调用者可用原 `operationId` 重试。

Paseo 0.23.2 没有只载入会话且保留归档状态的接口，因此接受插件发出 `reload()` 后几毫秒内用户归档指挥或刚开启新回合时，宿主可能解除归档或中断新回合的竞态。

**常驻工人休眠**。Paseo 0.23.2 默认在会话及其下级空闲满 60 分钟后卸载运行时，保留状态为 `closed` 的会话。关闭钩子没有原因字段。插件用宿主目录、工人创建凭据、代次和当前认领核实休眠的持有人，保留其任务、锁与投递记录。定向留言、契约更新及最后一项显式等待的任务完成时，Doorbell 复核身份与容量后发消息，由宿主恢复会话。会话重开后才能调用黑板。归档、删除和已观察到的回合中断仍走退出处理。

调度器先尝试醒着的空闲工人，再用同一套角色、容量、工作树和任务适配检查选择休眠工人。每次在锁外对一个匹配的会话调用 `reload()`，按工人代次和本次空闲起点记住这次尝试。调用成功后重扫宿主，确认会话空闲才提交认领并通知。调用失败或超时时先刷新一次会话，刷新超时交给下次扫描确认。如果确认已归档或仍为 `closed`，按原有轮换流程退役并补位。替补被拒时，指挥收到失败原因，冷启动按当前黑板修订和已保存的告警恢复重试限制。工人完成一次认领后，下一段空闲期可以再次载入。

插件只为持有有效认领、会话为 `closed` 且缺少中断证据的工人读取时间线，从末尾 20 条中取最近的 `turnId`，跳过没有回合标识的插件记录。Paseo 在回合结束时保存 `lastSettledTurnId`。同一份回复中两者不同表示回合可能中断，首次回合的结算标识为 `null`。并发扫描共用在途读取，确定结果按运行和认领缓存。超时、读取异常或时间线页不完整时在后续扫描重试，每次关闭最多读取 5 次。仍然缺少中断证据时保留认领，沿用进度提醒。

**退出提醒**。运行期间确认回合中断时立即按认领登记退出告警。Paseo 0.23.2 关机时先记录续跑名单，再并发关闭会话并排空钩子。指挥先关闭时，插件仍将中断写入父级告警队列，并保留工人原有的停止或失败暂停。启动时给 `agents.resumeOnStartup` 留出 5 分钟，期满重扫仍处于中断状态的有效认领，补齐缺失的告警。每次中断只提醒一次。等待续跑或已有退出告警的工人跳过同一原因的停滞提醒。

插件用 `parentAlertDedupKeys` 保存退出确认和重开标记。宽限期满已确认的退出在插件重载后继续等待投递，已送达的告警保留原记录。即使指挥已停止或关闭，插件也能从宿主目录核实工人、代次和当前认领，清除该认领的关闭游标并作废尚未发送的旧告警。工人随后正常休眠时，旧告警继续失效。同一认领再次中断时使用新的消息 ID，后续认领独立计数。

**宿主权限和调度边界**。池协议通过宿主验证、工人绑定和认领交接完成调度，旧运行仍使用原票据路径。池模式下宿主创建或权限验证失败时保留阻塞或失败状态，禁止自动回退到明文 `ptm_swarm`。`server/swarm-mode-ceiling.ts` 对沙箱、可写根、网络、工具许可和审批行为等维度比较权限包含关系。跨提供方默认采用 `verified` 策略，目标权限须同时受 Root 和适用的 Lead 上限约束，证明不足即拒绝。`server/swarm-host-capabilities.ts` 将探测限制在 8 秒及调用截止时间内，在同一授权范围合并进行中的请求，对瞬态失败最多重试一次，诊断只返回脱敏原因。

**2A 多 AI 协作**。`claimMode: "collaborative"` 支持 2–8 席，按 `all` 收齐所需提交、按 `quorum` 达到指定门槛，或在 `review` 下由获授权的评审方结算。共享工作区协作要求 `writePaths` 和 `claimScopes` 为空，可写协作的各席使用独立 worktree。静态和动态文件锁均按 `claimId` 归属，提交、撤销或退回只释放对应的认领。带 `claimId` 的 `send_back` 重开单席，整体退回则推进任务尝试并按规则保护未结算工作树。参与记录保留各席的提交与尝试历史。

**3A 工人自组织投递**。`post_tasks` 和 `propose_tasks` 均验证来源 `claimId`、认领版本及投递权限。默认 `workerPosting: "scoped"` 允许工人在来源任务与 Brief 的授权边界内直接补充工作，提议路径等待审批。系统持久化配额用量，默认每工人 16 项、最多 2 层，每次最多 4 项，每个来源任务最多 8 项，每次运行最多 128 项，待审批提议最多 32 项。任务依赖、任务显式等待与认领显式等待纳入同一个有向图，提交子任务及可选 `waitForTasks` 时原子拒绝成环的变更。

**恢复和持久化**。Swarm 保存宿主排队提醒的消息 ID 与撤回记录，通过 `queue.withdraw` 主动清理过期提醒。归档、`drop_task`、黑板读取和冷启动恢复均可触发校验及撤回，未确认的记录保留供重试。撤销后使用原标题重开并省略 `taskId` 时，为新任务分配避撞 ID，按同一操作回放返回原分配结果。Root 存储以单次原子重命名取得写者锁，竞争失败时拒绝写入。私有运行状态上限为 512 KiB（384 KiB 软阈值），完整快照上限为 2 MiB，按 UTF-8 字节计数并在提交前校验。

**升级和离线降级**。当前 `SETTINGS_VERSION = 10`。离线回滚时先用 `downgradeTeamSettingsV10ToV9` 将两个角色逐字匹配的默认指令还原至 v9，保留自定义指令。函数接受裸设置和带版本的封装，后者同时将版本改为 9，供旧版降级函数继续处理。工人池设置按需解析，池策略代次与原 Swarm 代次分别计算。关闭态指挥和两份预设提示词按新审查规则更新基准，后端角色和两项同步指纹沿用原基准。`team_swarm_plan` 与 `team_swarm_board` 在 draft-7 及 draft 2020-12 均小于 4096 B，分别实测 3994/3999 B 和 3861/3866 B。服务端根据独立的 `poolProjectionVersion: 1` 投影工人池字段和事件。未协商的旧客户端继续接收严格的旧形状，实时增量保留游标推进与重同步语义。

降至 v0.21.2 或 v0.21.0 前，结算运行并停止宿主，成套备份设置及所有 Root 快照。使用 `preflightSwarmRootV022ToV021` 按确切目标逐个检查快照。活跃租约、未结算工人、交接、队列撤回、提议或工作树等会阻止转换，v0.21.0 还会拒绝 v0.21.1 的私有扩展。所有快照通过后，用 `downgradeSwarmRootV022ToV021` 将已结算协作成果投影至旧版单负责人结构，用 `downgradeTeamSettingsV022ToV021` 转换设置。按目标版本校验整套文件后离线替换。无法保留交付证据时转换会失败，可在 v0.22 完成结算后重试或恢复配套旧备份。

#### 长时间运行的快照预算

- `poolOperationDigests` 按修订号保留最近 128 条普通回执。按实测每条约 320 B 计算，约 40 KiB 可覆盖 128 个工人各一次操作。另保留带 `taskIds` 的建任务回执和每个当前认领的原始领取或交接回执。前者受 512 个任务的总量约束，后者为只有收件人 ID 的旧消息提供认领起点。释放席位后，该起点回到普通回执的淘汰规则。
- 回执过期后，原请求仍须通过任务、认领、工人或池版本检查。空领也推进 `workerVersion`。单独调容会消费一次 `poolVersion`，普通回执窗口填满后须用 `read` 返回的池版本作为 `expectedVersion`。建任务回放仍按原操作指纹返回结果。
- 任务被 `cancel_task` 标记取消后，工人提交 `done` 会将参与记录记为 `revoked`。经过至少 128 次后续池写入，原回执若已淘汰，原样重发这次提交只会多一条晚交付记录，任务状态保持原值。
- 旧版本的空领没有推进 `workerVersion`。升级后若旧回执已淘汰，原样重发该次 `claim_next` 等同于一次新的领取，可能领到新任务，已有数据完整保留。
- 完整快照超过 1.5 MiB 时，在同一次提交内优先精简已验收、已合并、已丢弃或下游已启动且无法退回的任务，再处理其余普通完成项。各组按完成时间从早到晚处理，目标、证据及进度各留约 600 字，截断处标注「Swarm 已精简」。参与摘要缩短至约 64 字，移除从证据派生的结算摘要，保留认领身份、尝试号、版本、席位及结算关系。仍可改派的失败任务保留完整目标。
- 仍可退回的 `pending_review` 任务在深度精简线以内保留原文。越过深度线时，先按上述顺序把普通完成项的长前缀缩至约 96 字。若仍超线，再从最早完成的待审任务开始精简至约 96 字。每档回落到该档阈值即停。对已精简的任务执行 `send_back` 时，系统拒绝退回并提示新建任务、写全目标。
- 按每个活跃认领 2 KiB 预留交付空间，合计最多 512 KiB。深度精简线取 1.8 MiB 与 2 MiB 扣除交付预留后两者中的较小值，128 个认领时为 1.75 MiB。临近硬上限时先从日志头部腾出空间，必要时缩短本次交付的长文本，清理已有独立索引的重复回执，保留原请求的重试指纹。用量超过 80% 时，指挥的 `read` 返回 `snapshotWarning`，建议先收齐交付、结束运行再新开一次。
- 日志仍保留最近 512 条且最多 192 KiB。普通独占认领的 `claimed` 携带负责人、任务尝试号、`claimId`、`workerId` 和 `slotId`。协作席位以及同次交接中的提交和新认领保留 `participant_changed`。工人池目标变化产生 `pool_changed`。正常启动和认领带来的重复工人状态由实时容量通知与工人投影反映，同一事件游标下也能刷新人数。待授权、异常、退役和门铃投递仍写入日志。

#### v0.22.6 指挥与常驻工人网状协作

Swarm 激活时，指挥提示词优先引导用 `dependsOn` 把开发与独立复核排成流水线。指挥和常驻工人可在共享黑板记录 `contract`，并通过 `mention` 以 `toTaskId` 或 `toRoleId` 为目标直接协调交接、约定和阻塞。

常驻工人可按来源认领和 Brief 的授权边界使用 `post_tasks` 补充下游复核或后续任务，需要审批时使用 `propose_tasks`。同一任务需要多个视角时，使用 `claimMode: "collaborative"` 组织独立审查或联合排查。这些指引让日常协调在任务参与者之间完成，减少经由指挥中转。

#### 常驻工人的会话权限与工具恢复

- **插件重载与会话重开**。Paseo 0.23.2 会在刷新工具和恢复会话时重跑 `agent.open.before`。`purpose: "history"` 直接跳过。新建工人仍须通过派发标记和一次性工具回执核验。`resume` 和 `refresh` 只读核对运行、代次、工人绑定与宿主会话。当前运行处于 `active` 或 `draining` 且核对通过的工人保留黑板。目录超时或快照无法核实时提示稍后重发，模型或工具权限变更时提示恢复对应配置。
- **恢复工人黑板**。显式 `reload()` 会清理会话的后台命令。载入前按宿主最新的 `backgroundWork.runningCount` 判断，缺省时取 `count`，仍有命令运行时等后续扫描再恢复。
- **上一轮工人**。确认快照不存在、运行已结束或被替换、工人已退役、指挥已归档或团队已关闭时，按普通成员的规则打开。Swarm 关闭时，正在排空的运行仍可使用黑板收尾。普通成员仅按有效团队配置接收角色提示词，旧标记无法领取席位。在线会话残留的旧黑板工具提示本轮已结束，可直接回复。
- **重新挂载黑板**。团队重新开启后，调度器和通知投递器根据本次打开记录检查当前工人的工具。缺少黑板时先在 Root 锁外串行核对绑定、会话空闲状态和队列，再调用 `reload()`。重新核实挂载和调度或投递条件后才交付任务或消息。恢复失败时保留待办和已有认领，稍后重试。

#### v0.22.2 常驻工人派发与恢复

- **配置代际与目录刷新**。工人池使用 `stableGeneration`，计算时固定传入 `catalogVersion: null`，避免目录刷新导致工人池配置代际变化。提供商控件读取的 `controlTimeoutMs = 5000`（毫秒）。目录刷新超时与实际待授权分开处理，避免误判为 `awaiting_authorization` 并卡住。
- **工作树权限**。打开会话时从 Paseo 宿主传入的 `tools` 和 `disabledTools` 推导 `workspaceManage`。宿主授予工作区管理权限时，自动派发可据此创建隔离 worktree。
- **确定性失败**。按 `(root, role, revision, poolVersion)` 熔断重复派发并上报具体错误码。公开投影对尚未创建会话的工人省略 `agentId`。
- **重启恢复**。直接读取并核验活跃快照。重启时瞬态的 `status: "closed"` 不作为拒绝恢复的依据，避免误报 `SWARM_LAUNCH_MISMATCH`。
- **缩容与待授权**。显式缩容、结束运行和开启新轮次可释放待授权且没有任务和在途消息的工人，包括会话已打开但首条指令尚未发送的工人。工作树回执确认后，如果权限待核对，工人从 `unknown` 转到 `opening`。旧快照中处于 `unknown` 的待授权工人也可批准、拒绝或释放。Members 看板通过 `team.swarm_pool_decide` 提供一键批准和拒绝。待执行任务已有 worktree 时，调度器轮换空闲工人以承接任务。
- **授权原因**。派发常驻工人时，团队配置或工人池策略的代际与运行记录不匹配记为 `SETTINGS_CHANGED`，无法核实权限记为 `MODE_CEILING_UNVERIFIED`。两者均以 `awaiting_authorization` 阶段和已有的 `errorCode` 保存。指挥的黑板 `read` 在有待授权成员时返回 `pendingAuthorizations`，每项包含 `workerId`、`roleId` 和 `reason`。此时 `team_swarm_plan` 返回 `approvalRequired: true`。两项工具的 `hint` 和文字首行都说明等待的角色、原因和操作。用户在 `/team dashboard` 的「成员」中点「批准授权」后，服务端再次核对权限，通过后继续派发，指挥无需重试。
- **批准时的设置**。调度、批量派发和重启恢复都跳过待授权的成员，只有批准事务能把选中的派发记录从 `awaiting_authorization` 转回 `staged`。批准须核对租约、工人身份与首条消息状态，在同一事务内将工人和派发记录更新到当前方案、厂商及模型，并更新本轮的 `configGeneration` 和 `poolPolicyGeneration`。每次批准将 `workerEpoch` 加一，重新派生幂等键、会话 ID 和首条消息 ID，同步更新工人和租约绑定。已经置备的工作树、分支和校验摘要继续沿用。旧会话交由原有清理规则处理，释放名额并失去认领资格。工作树身份仍须验证，创建与打开会话前重新执行权限检查。按需角色照常批准。当前方案已移除该角色时返回 `ROLE_REMOVED` 并提示用户拒绝授权，找不到模型时返回 `UNRESOLVED_MODEL` 并提示刷新目录或更换模型。批准记录写入日志，重复提交同一请求复用回执。复核后仍待授权时，决定回执的 `code` 告知当前原因，成员页显示提示，指挥可通过黑板查看。
- **死认领**。认领持有者已退出时，允许 `cancel_task` 取消任务，池任务也可通过 `reassign_task` 改派。两条路径同步清理对应的 `workerPool` 绑定。

#### v0.22.3 常驻工人会话标题

- 创建工人时优先使用同角色的待领任务名，并附上角色与席位信息。没有可用任务名时使用带角色和席位信息的「蜂群工人」标题。可读标题取代原始工人 UUID。
- 新认领提交后，调度器按会话串行异步更新标题，使用当前任务名。写入前复核认领仍有效，标题相同时跳过写入。宿主确认改名成功后刷新会话目录。

#### Swarm 工作树标题与分支名

- 常驻工人每次认领成功后，工作树标题与会话共用同一套角色、席位和任务名格式。即使会话标题相同，也会单独检查工作树标题。插件按工作树记住最近一次认领时算出的标题，跳过队列中已被新认领取代的改名。即使写入前任务已经完成，空闲工作树仍显示最后一次认领的任务名。
- 一任务一票据自动派发时，在工作树就绪后按会话标题设置一次工作树标题。自动创建请求省略标题，以便宿主按原请求校验幂等键。手动派发时，`createWorkspaceParams.title` 与 `createAgentParams.title` 相同。
- 自动改名只适用于 Root 所在工作区之外、`workspaceKind` 为 `worktree` 且元数据带有 `SWARM_WORKSPACE_RECEIPT_KEY` 回执的工作区。现有标题为空或匹配插件记录时才可改名，目标相同则跳过。
- 改名前，插件将目标标题追加到工作区元数据 `paseo-team-manager.swarm-workspace-title`，去重后最多保留四项，涵盖当前标题和近期可能迟到的写入。改名成功后，插件尝试将记录缩减为新标题一项。用户手动改回更早的标题时，后续认领和重启都能保留这个名字。
- 元数据写入成功后，插件再次读取工作区，确认仍是同一棵带回执的工作树、标题与首次读取时完全一致且改名目标仍有效，才调用 `setTitle`。复核读取失败或超时则跳过本次改名，等下次认领再试。宿主缺少按条件写入标题的接口，最后一次读取与 `setTitle` 之间仍有极短的并发窗口。
- 常驻工人和单票据派发共用每个工作树的异步写入队列。宿主写入超时后，队列等原操作结束再处理下一项，并在读取工作区前复核改名目标。单票据派发按派发任务的有效性判断。
- 常驻工人自动生成的分支名为 `swarm-<任务号>-<workerId 前 8 位>`。任务号转为小写，连续的非 ASCII 字母数字替换为单个连字符，去掉首尾连字符。没有可用字符时改用角色名。中间段最多 35 个字符，整名最多 50 个字符，保留工人后缀。任务指定的 `branchName` 优先，重启恢复时沿用已记录的分支名。
- 新工人首次领取时，自动派发和 `claim_next` 都优先尝试与派发记录中自动生成的工作树分支名匹配的任务，匹配任务无法领取或工人已领过任务时按原优先级调度，其他空闲工人可随时接手。

#### v0.22.3 macOS APFS 重启容错

macOS 重启导致 APFS 卷的 `st_dev` 重编号时，Swarm 仅在目录 `inode` 与同卷边界均保持不变的情况下，自动迁移存储台账目录并持久化经核验的重启设备号别名。黑板读写、Swarm 仪表盘以及重启前已有常驻工人和退回工作树的身份校验均可恢复。目录被替换或跨卷时继续严格失败关闭，拒绝迁移台账和接受别名。

#### v0.19.0 True Swarm 运行时

以下票据、预留及绑定流程适用于沿用原调度协议的运行。v0.22 工人池使用上节的认领流程。

`server/swarm-tools.ts` 定义两个严格输入契约。`server/swarm-runtime.ts` 按宿主会话重建本机父链，核对角色、任务、运行标记和票据绑定。活跃 Root 可用两个工具，已绑定成员可用黑板。Lead 发起计划时必须仍持有标记为可拆分的 `claimed` 或 `in_progress` 任务，分支未冻结，且宿主能力快照确认 `tools === true`、`disabledTools` 未禁用 `create_agent`。能力缺失时交由父级派发。

两个工具的输入契约采用扁平字段与运行时组合校验。输入和输出方向的 JSON Schema 各自小于 4,096 字节。`swarmResponse` 将同一份公开 JSON 写入 `structuredContent` 和 `text` 首行摘要后的空行下方。错误可附 `sanitizeSwarmHint` 过滤的 `hint`，例如指挥越权调用 `update` 时提示可用的 `resolve`、`send_back` 或 `complete_run`。公开回执排除创建 nonce、内部账本、堆栈和宿主绝对路径。

**批量计划 `team_swarm_plan`**

v0.20.1 中，空 Root 的工作区摘要读盘后直接返回。V1 详情在 Root 锁内再次确认空运行，按宿主和 Root 缓存最新占用观测。没有成员和待唤醒会话时仅保留扫描序号，供在途首批计划按零占用核算容量，并阻止迟到的旧详情覆盖新观测。缓存以 4096 个 Root 为限，在途扫描结束后才可淘汰对应条目。若首批计划缺少可用观测且扫描早于已淘汰的占用记录，服务端在锁外重扫。首个运行发布时清除对应条目。若详情复核时已有运行，服务端重新扫描一次。工作区摘要与成员行使用事务恢复后的同一份待唤醒集合。

目录视图按扫描序号单调发布，纯读取只更新视图。规划在 Root 锁内按最新视图核算占用和待唤醒成员，沿用请求核验过的角色上限和总上限。账本提交、绑定和关闭推进写入栅栏。规划或黑板操作遇到过期扫描时，在锁外最多重新扫描三次，每次重新核验身份、作用域、配置和派发权限。首次发现重放收据即固定运行 ID。`drop_task` 比对首次扫描与当前运行、任务和尝试次数对应的绑定序号，目标随后退出仍保留此次绑定证据。显式运行版本、任务版本、操作指纹和存储 CAS 冲突直接返回调用者。

服务端按宿主和会话分别保留关闭、重开历史及树内关闭证据，每张表保留最多 4096 条历史，清理期限为 24 小时。在途关闭独立跟踪至释放完成。关闭证据按 Swarm 池归属记录。独立嵌套指挥关闭只影响自身 Root，普通成员和身份冲突子会话归档时仍计入原所属树。若从读取首个目录页到采集打开序号期间发生历史淘汰，或列出的会话发生关闭或重开，内部请求丢弃该批目录并最多重扫两次，持续冲突时返回 `VERSION_CONFLICT`。显式扫描须通过写入和关闭水位校验。扫描早于已淘汰的历史记录时，Root 与树内每个成员都须携带与目录一致的有限数值打开序号，且宿主确认全员仍存活、代次匹配、树内无更新的关闭证据。序号缺失或复核失败时，服务端拒绝旧显式扫描。内部计划在提交前遇到这类失效且尚未落盘时，按上述三次上限在锁外重扫。

目录等待响应请求取消，首次建板、已有运行写入及生命周期切换在原子替换前复查取消状态。替换期间发生取消时，存储层在同一把 Root 锁内恢复先前快照或移除首次生成的快照。

1. Root 或有派发权限的一级 Lead 传 `operationId`，以及 `tasks` 或 `fanout` 二选一，每次 1–32 项。顶层 `goal` 作为共享前缀合并到每个任务，展开超限返回 `PAYLOAD_TOO_LARGE`。显式任务必填 `roleId`、`title`、`goal`，可指定 `taskId`、`dependsOn`、`contractRefs`、`acceptance` 等。`fanout` 要求 `roleId`、`titlePrefix`、`goalTemplate`、`count` 和字符串数组 `targets`，数量必须匹配，模板支持 `{scope}`、`{index}`。服务端按调用者推导 `parentTaskId`。
2. 合并现有任务和本批任务，校验依赖图（DAG）。引用不存在的任务或出现环时返回 `UNMET_DEPENDENCY`。对照活动任务和批内其他任务检查相对路径 `writePaths`（含 glob）和互斥 `resources`。冲突返回 `BATCH_CONFLICT`。同一工作区内写路径、`build`、`test`、`deps`、`git-commit` 冲突可通过独立 worktree 隔离，跨工作区共享的资源需串行。桌面操作由 Root 直属 QA 操作员持锁执行。
3. `server/swarm-store.ts` 在同一 Root 的写队列内提交黑板和预留账本，快照以临时文件原子替换，存放在 `<paseoHome>/plugin-data/paseo-team-manager/swarm-v1/`。首次快照同时写入任务、预留、操作回执和已确定的手动票据摘要，容量不足返回 `CAPACITY_EXCEEDED`。`reserveSwarmSlots` 按请求逐张设置 `expiresAtMs`。手动项默认 `inherit` 租约为 90 秒，`worktree` 租约为 300 秒，包含创建工作区的时间。混合批次在自动项阶段变更的同一次写入中续期尚待交付的手动票据。自动项临时回退为手动时，服务端复核权限后写入摘要。遇到取消或权限撤销时，原子释放待交付的预留并记录作业结果供重放。`readTargetWorkspace` 在 Root 锁外等待宿主最多 3 秒，核验工作区 ID、类型、父工作区和分支。旧标签票据消费后的恢复截止时间取原截止时间和消费后 15 秒两者中的较晚值。SDK 直派按作业阶段核实，宿主目录扫描只能观察尚待验证的创建。若到期扫描或持久化失败，单定时器依次等待 2、5、15、30 秒，之后每 60 秒重试，成功对账即重置退避。来源异常的 worktree 只影响该票据的绑定。
4. 可执行参数只签发一次（at-most-once）。同一调用者以原 `operationId` 和相同内容重放时只返回只读回执 `replayed: true`、`existingReservations` 和 `dispatches: []`，变更内容会触发 `OPERATION_ID_CONFLICT`。请求指纹覆盖规范化后的全部调用参数，包括 `newRun`、`resetCorrupted`、`goal`、`tasks` 或 `fanout` 及显式分支参数。自动生成的分支名写入任务和回执，指纹仅取自原始请求。每个 run 的 `planOperationDigests` 按调用者和 `operationId` 持久保存，普通回执环的 1,024 条记录轮转后仍能只读重放。计划摘要达到 1,024 条后，新计划返回 `PLAN_IDEMPOTENCY_LIMIT_REACHED`，已有摘要保留至本次运行结束。
5. 首次响应丢失或派发失败时，可对无人认领的 `pending` 任务执行 `reassign_task`，原子退役旧票据并递增 `attempt`，也可等待票据过期。随后以新 `operationId` 对原 `taskId` 重新调用 `team_swarm_plan` 取得可执行参数。直接重派已过期或已释放票据的任务时，规划事务递增 `attempt`。
6. 仅对非空 `dispatches` 中的手动项依次执行原生 Paseo MCP。默认 `isolation: "inherit"`。使用 `"worktree"` 时可传 `branchName` 和 `baseBranch`，省略分支名则自动生成，裸基线名 `main` 展开为 `refs/heads/main`。先用 `createWorkspaceParams` 调用 `create_workspace`，将实际 `workspaceId` 填入 `createAgentParams`。用生成的零 `null` 参数调用 `create_agent`，保留任务和票据标签。将 `subscribeAgentParams` 中的 `$createdAgentId` 替换为返回的会话 ID，再调用 `subscribe_agent`。此路径保留 Paseo 0.22.4 的持久父唤醒订阅与权限继承。

不同 Root 按物理工作区取锁，同一工作区串行。认领索引用 `rootDigests` 分别保存各 Root 的任务、尝试、归属、工作区、路径和文件认领投影摘要，忽略进度文本、证据、时间和任务版本。提交前核对磁盘完整性及全部摘要，成功后原地替换本 Root 的条目。扫描期间若本地发布代次变化，先重扫再判断完整性。校验与重建都比对已加载 Root 的内存和磁盘认领摘要。文件缺失、损坏、隔离或摘要不一致会清空索引并返回 `CLAIM_INDEX_UNAVAILABLE`，重试时仍须核对一致。锁集合重试上限独立为 12 次，派发工作区集合最多重试 3 次。

**SDK 直派与权限天花板**

- 工作区 `status` 汇总会话活动，`failed` 表示有未读报错。派发和复用通过 `archivingAt`、`archivedAt` 及实际目录核验工作区。宿主异步执行初始化，`setupStatus` 为空、`running`、`completed` 或 `failed` 时都可启动会话。`blocked` 表示来源尚未受信任，用户在 Paseo 中批准初始化后才能继续。
- 单次派发和常驻工人按幂等键核对工作区创建回执。Paseo 0.23.2 在创建前解析来源时可能将 `unknown_branch` 等错误标为结果未知。`branch-off` 缺少基准分支时，只有失败快照中 `unknown` 的完整错误文本与 `Base branch not found: ` 加本次发出的 `refName` 精确相等，才返回 `BASE_BRANCH_NOT_FOUND`。确认创建前拒绝后释放预留或工人租约，指挥可更正参数后重新派发。其他结果未知的请求保留容量等待核对。
- 手动派发、SDK 直派和常驻工人的交接备注保存在私有 `handoffs` 中，计入 512 KiB 私有状态预算。池任务退回后保留备注，预算紧张时按写入顺序释放已结束任务的备注。`blueprintRefs`、`decisions`、`acceptance`、`forbidden` 各限 64 条，每条最多 1,500 个字符。逐条去除两端空白，拒绝空值、不可见控制字符和敏感凭证。公开摘要和事件省略备注，获授权的工人通过黑板读取完整交接。
- `swarmMode.autoDispatch` 控制宿主授权，计划顶层 `autoDispatch: false` 可单批转为手动。锁外调用 `evaluateSwarmLaunchPolicy`，核验调用者与 Root 实时身份、工具开关、授权模式、模型和选项，并按目标目录读取提供商能力。Lead 同时受 Root 上限约束。跨提供商或模式要求两者各自具备经核实的无限制 unattended 模式，逐项比较沙盒、审批、计划模式及工具约束。两级主体的会话与宿主 `disabledTools` 均参与核验，Claude 的 `allowedTools`、`disallowedTools`、`sandbox` 和 `settings` 也纳入安全选项。无法证明目标遵守限制时交回原生流程。`auto_accept` 只描述审批选项。创建新工作树还需要独立的 `workspace.manage` 授权证据。权限不足时由宿主的原生流程接手，响应给出 `fallbackReason` 和 `hint`，手动参数仅使用提供商、标题、必要的工作区、短引导和标签。
- v0.19.2 在成员省略模式且跨提供商启动时，先校验调用者与 Root 的权限上限。所有主体都具备已核验的无人值守权限且目标目录中恰有一个 `isUnattended === true` 的模式时，按该 ID 重新读取目标能力、控件与有效安全选项，复核模式唯一性和每一层权限上限。审批摘要覆盖实际启动模式。显式指定的成员模式优先。
- `launchConfig.modeId` 已指定时，实开模式须精确匹配。省略时，`allowedDefaultModeIds` 默认只接纳目录的 `defaultModeId`。目录缺省模式为 `null` 时实开模式也须为 `null`。仅 Codex 的目录默认 `auto-review` 可单向兼容 `auto`，需在目录和实开会话可用列表中同时确认该模式、核验非无人值守标记，并通过 Root 和 Lead 双重权限上限及沙盒、审批选项检查。该集合仅用于核验，启动参数与摘要仍按原请求计算。首次交接前发现 `LAUNCH_POLICY_DRIFT` 时停止投递，释放预留并返回脱敏提示。
- `inherit` 按 SDK 实际使用的 `workspaceDirectory` 锁定启动目录和配置摘要，校验调用者实际目录与工作区相同或位于其内。目录证据缺失时回退手动。每个显式任务可以通过 `isolation: "worktree"` 和 `existingWorkspaceId` 接管独立工作树。同批 ID 唯一。核验项目、父工作区、Git 分支、关联工作树、真实路径以及设备与 inode，支持空工作树。通过 `readClaimRoots` 和 `projectWorkspaceClaimRoot` 汇总票据、在途目标、任务和退回的工作树。即使写路径为空也保留独占目标。`swarm-v1.claims-v1/` 在数据目录外记录目录设备、inode 和已知 Root 文件名。清理超过 24 小时的快照前，按宿主与 Root 的文件名在该目录的身份子目录原子持久化代次下界。Plan、Brief 和存储层提交共用 `max(下界, 旧快照代次) + 1`。锁外重读完整快照集合，提交时比较声明投影的版本及本地目录物理身份。目录丢失、记录缺失或损坏时以 `CLAIM_INDEX_UNAVAILABLE` 拒绝授权。嵌套工作区按共同物理祖先折算路径，动态声明和 `settle_returned_worktree` 通过同一 `lease.commit` 发布。
- 按物理工作区、Root 的顺序取锁。`stageSwarmDispatch` 将任务、预留、交接和派发阶段一次写入 v1 快照。锁外 `dispatchAll` 使用进程内共享并发池，按 Root 轮转，每个 Root 8 个槽位、每宿主 16 个。其中新建工作树子池为每个 Root 4 个、每宿主 8 个。启动预检和复核各限 8 路并发。超时或销毁后，仍在执行的宿主请求保留槽位至其 Promise 结算。工作树例外为收到同幂等键的 `completed` 终态事件并已按作业 CAS 持久化工作区 ID。每项持久化预分配 ID、工作区和会话幂等键以及首条消息 ID。
- 新进程首次接单前扫描该宿主的全部持久化 Root，按会话幂等键为 `provisioning`、`creating`、`bound` 和 `outcome_unknown` 预占 8/16 并发池和对应的工作树配额。只读结算使用独立的每宿主 4 路并发池，核实宿主结果并提交阶段变更后释放原写入配额。工作树优先核对已落盘的终态 ID，冷启动缺少 ID 时分页检查项目、父工作区、分支和创建请求幂等键摘要，旧目录仅接受唯一的精确分支匹配。刷新通过后保存实际 ID 并以 `WORKSPACE_RECOVERED` 结算中断的派发，接管目录仍需走显式复用核验。快照集合缺失或损坏时暂停接单。跨进程恢复依赖交接时已落盘的作业，两个进程若同时写入同一宿主，扫描之后的新请求仍有并发窗口。Paseo 当前未提供 daemon 级原子配额。业务容量另按预分配 ID 和派发 ID 对运行成员、在途作业、预留和待唤醒成员去重。票据到期后停止接受新的消费请求，未核实作业持续占用容量。
- 创建前持久化 nonce 并消费预留。仅本进程发起的 SDK 调用可登记一次性授权。`agent.create.before` 原子消费授权，核对工作区、规范化 cwd、提供商、模型、模式、思考选项、提供商参数、工具策略及空环境。兼容镜像 `featureValues` 必须与 `providerOptions` 深度等值。宿主在注册会话前调用 `agent.open.before`，插件以预分配身份、父链、nonce 和配置摘要授权，再比对物理 checkout，成功注入提示与黑板工具后写入 `openedWithSwarmTools`。携带创建 nonce 或直派摘要的首次打开在任一检查失败时抛出 `SWARM_LAUNCH_MISMATCH`，宿主在启动提供商前中止创建。注册完成后用 `handle.refresh()` 核实实态、权限和工具回执，全部通过才正式绑定。
- 依赖未就绪时进入 `waiting_dependency`。就绪后先提交发送意图，锁外重验 Root 和 Lead 权限、Worker 实态和物理 checkout，检查停止屏障后调用 `handle.send()`。宿主仅支持无条件发送，末次核验至宿主受理之间仍可能发生权限或目录变化。首条消息的成功回执或匹配 `initialMessageId` 的队列记录推进到 `queued`，已绑定成员认领后推进到 `started`。普通回合开始仅登记忙碌状态。
- 首条消息被消费后，插件可从收件人的 `projected` 或 `canonical` 时间线补认回执。先查尾页，存在更早记录且尾页未命中时，在同一时限内按相同投影和 epoch 查首个保留页。已完成的 `agent_message` 工具调用须匹配父会话、宿主（如有）和 `paseo-agent-message:<initialMessageId>`，兼容旧版 `messageId`、原始调用编号和用户消息编号。确认后进入 `queued`，避免重复发送。
- v0.19.2 通过 `agent.permission.before` 跟踪本机 `active` 和 `draining` 运行中当前代次已绑定的 `doorbell` 成员，覆盖首次认领前的审批。关闭 `peerWake` 时仍以成员身份排队通知已核验的直接父级。原生创建由 Paseo 订阅处理。消息仅含固定引导、通过白名单校验的成员、任务、角色、请求、工具和动作标识符及枚举值。发送时传入已核验的 `sourceAgentServerId`，避免宿主在信封中附加原始标题。父级调用 `list_pending_permissions` 核实详情，再交给用户处理或调用 `respond_to_permission`，传入 `agentId`、`requestId` 和 `response`。其中 `response.behavior` 取 `allow` 或 `deny`，可选的 `response.selectedActionId` 指定具体动作。
- 权限消息按宿主、Root、运行、代次、成员及请求 ID 派生 UUIDv8。发送前先在 `permissionDeliveries` 持久化摘要、收件人和 `pending`，再复核绑定与实时请求。宿主受理或队列确认后记为 `settled`。首次选址时 Lead 不可用可回退 Root。已选定 Lead 后，只有本进程确认拒收（含队列已满、限流、投递关闭）、队列可读且缺少该 UUID、此前无结果未知的投递且路由未锁定时，才允许回退。队列中的其他消息不影响判定。发送退避间隔为 2、10、30 秒，耗尽后后续事件或对账可重新尝试。
- Paseo v0.22.3 未提供发送回执查询或取消在途发送的 RPC。进程内按 UUID 串行发送，30 秒本地等待超时后仍由实际 SDK Promise 持有该 UUID。审批解除、会话关闭或归档、绑定失效及运行结束或重置时，取消发送重试并持久化撤回状态。在途发送须等 SDK 结算后再完成撤回，即使收件人已归档也先尝试 `queue.withdraw`，以捕获迟到入队的消息。
- 已受理、确认拒收或确定尚未调用发送接口的记录进入 `retract`，撤回成功、队列确认缺少该 UUID 或收件人已关闭、归档或不存在即可结束。SDK 超时、结果未知及冷启动遗留的 `pending` 在撤回时进入 `unacked`。此时撤回成功或宿主确认收件人已关闭、归档或不存在即可收敛。其余情况需要同一宿主连续 5 次返回 `withdrawn: false` 且每轮队列列表均缺少该 UUID。首次确认后依次等待 250 毫秒、1 秒、3 秒和 10 秒，读取失败、宿主漂移或队列出现该 UUID 均清零计数。探测失败按 2、10、30 秒退避，之后每 30 秒重试。观察计数仅保存在内存中，重启后重新累计。约 14.25 秒的观察窗为已消费和崩溃前尚未发出的提醒释放槽位，窗口结束后才入队的消息仍可能残留。
- Root 关闭时同步暂停该代次投递。对于仍绑定且审批尚未终结的成员，撤回确认后保留 `standby`，重开时用原 Lead 或 Root 和原 UUID 再次写入 `pending`。从持久化记录恢复的投递始终锁定原收件人。审批终结、成员退出、运行结束或换代后释放 `standby`。五种状态均占 7 字节，原收件人的状态切换在 512 KiB 满额快照上也无需新增空间。单表最多 256 条，容量耗尽时推迟新提醒。
- 取得宿主上下文且设置就绪后，后台扫描本机活跃和收尾中的绑定及遗留撤回记录。恢复绑定前先核验 Root 实态。读取失败时保留记录并延后对账。若 Root 在插件离线期间消失、关闭、归档或失去指挥身份，立即暂停该代次投递并撤回 Lead 与 Root 的队列提醒。按宿主、Root 和运行合并并发恢复。若有全量扫描请求，保留至该轮实际开始，其他情况沿用最新目录。连续四轮仍有新请求时，延迟 50 毫秒继续，等待期间沿用同一合并规则。Watchdog 按票据关联待认领任务，复用单一定时器每 15 秒核实仍有审批或投递记录的活跃及收尾中运行。同宿主确认成员已删除时清理审批，读取失败时保留重试，清空后停止权限对账。插件卸载时终止后台恢复并清理计时器。
- `results` 只返回每项的阶段、身份、工作区和受控错误信息。自动项由 Doorbell 向父级汇报。手动项通过原生订阅汇报，`ptm_swarm` 为单次随机票据，磁盘仅保存摘要。服务端在规划预检、取得 Root 锁后和原子替换前复核调用方及 Root 的工具权限、审批模式和提供商可用性。写入前出现新的硬拒绝时，紧凑批次根据逐项拒绝码最多重排一次。SDK 回退签票也在原子替换前复核权限。提交前已过期的手动票据会中止该次写入。提交后至交付期间到期的票据在账本中转为 `expired`，对应作业记为失败，响应同步刷新容量和事件位置。Watchdog 异步处理后续检查。首次打开时原子消费并写入 `manualBindings`，后续按规范化身份检查。v0.18 老标签路径按宿主提供的能力复核实时授权。
- 冷启动先做权威目录扫描，再按阶段、尝试和幂等标识核验工作区、成员和队列。父级关闭时只取消确认未发请求的阶段。对创建、投递中或结果未知的作业保留幂等键、目标占用和在途意图，标记 `outcome_unknown`，只按宿主证据与原作业 CAS 结算。单项失败按本项释放资源。计划按 384 KiB 软限额预估后续游标、手动绑定及工作区 ID，私有扩展硬上限 512 KiB，优先裁掉已确认历史，超限时将待送通知折叠为 `needsResync`。写入临时文件并同步后原子替换。

**v0.22.5 常驻工人调度**

活跃蜂群中与当前工人无关的团队设置变更（例如为其他角色添加候选模型）不会让健康的常驻工人失去认领资格。就绪任务仍可被认领，避免误报 `WAITING_RESOURCE`。重载或恢复活跃蜂群时，调度会检查就绪任务并唤醒空闲工人。成员页的批准授权和手动扩缩容操作也会刷新 `configGeneration`。

任务被退回返工后，若防自领限制使该角色唯一的工人无法认领，调度器会自动轮换该工人，由新会话认领下一轮任务。

**Doorbell 与 Stall**

黑板写入在同一 Root 事务内按 `computeSwarmWakeRoutes` 提交 `pendingNotifications`。定向 `mention` 在 `toAgentId`、`toTaskId`、`toRoleId` 中恰选一项，角色目标在提交时冻结，普通成员最多 8 个，Root 最多 32 个。契约触达消费者，任务完成按就绪边沿解锁下游。退回任务会取消旧尝试意图。

Root 使用 `read` 时，省略 `taskId` 返回任务索引和已有的暂停信息。查看待合并、已合并或失败的任务时，在索引查询中加 `includeCompleted:true`。每行提供任务号、角色、标题、状态、版本、尝试次数和更新时间，按需附上负责人、依赖、等待项、阻塞原因、进度备注前 80 字和合入状态。空项和默认合入状态 `none` 省略。传入 `taskId` 可取得该任务全文，包括已完成和失败的任务。时间线卡片继续按 `tasks` 数量显示，仪表盘走独立的工作区投影。

工人读取自己的任务时，`dependencies` 逐项列出直接依赖的标题、状态、合入状态、分支和交付证据。独占和协作任务使用相同规则。每项的 `messages` 包含发现、证据、阻塞和契约。约 12 KiB 预算优先容纳依赖信息及证据，剩余空间按修订从新到旧保留完整消息，每项的 `omittedOlderMessages` 记录省略数。直接依赖的证据合计在 24 KiB 内时全部保留，超出时对较长的证据标记 `evidenceTruncated`。使用依赖的 `taskId` 单独读取可获得该项完整证据及分页消息。工人的认领集中在顶层 `claim`，与任务相同的进度和证据在认领中置空。

两种依赖读取方式都只展示公开消息及收件人与当前认领绑定匹配的定向消息。定向提及和间接依赖留在原可见范围。契约按键和版本核对原提案的收件人。消息表淘汰原提案后仍可读取契约全文。当前工具只允许公开发布契约。

黑板 `read` 先校验任务可见性，再按可选 `taskId` 过滤关联消息、契约及认领。默认取最近至多 40 个修订，按 `messages` 和 `contracts` 序列化后的 UTF-8 字节计入 16 KiB 预算。首个修订单独超限时仍完整返回，确保游标前进。显式 `limit` 只按修订条数分页，最大 256。消息摘要或契约标题与正文相同或是正文前缀时只保留正文。同一版本的契约全文只返回一次，优先放在 `contracts`，提案消息保留回执 ID、契约键和版本。

用 `sinceRevision` 从指定位置连续读取后续修订，或用 `beforeRevision` 回看更早的消息和契约，二者互斥。`totalMessages` 为可见消息总数。`omittedOlderMessages` 和 `omittedOlderContracts` 分别统计本页首个修订之前的可见消息数和契约份数，契约数为零时省略该字段。任一计数大于零时，`hasOlderMessages` 为真，工具首行提示用本页的 `firstReturnedRevision` 作为 `beforeRevision` 继续回看。越过消息保留边界时返回 `needsResync`，保留中的契约仍按自身修订参与分页。正向读取还有后续消息或契约时，`nextRevision` 指向本页最后一个修订。反向页的 `nextRevision` 为实际返回的末条修订，空页为 0。非 Root 定向读取隐藏或不存在的任务时，计数、修订和事件游标均归零。

Doorbell 用中文说明任务、发生的变化和可行的下一步。回合失败或未传回结果时，先发消息请负责人继续。用户取消后，须由用户亲自在原会话发消息并成功完成新回合。换人时先归档负责人会话，协作任务还需等其他认领人退出，组长需处理完子任务，再用 `resolve` 的 `reassign_task` 让任务重新排队。

定向消息先校验收件人可见性并对完整正文脱敏，再按 1,200 字节上限缩短预览。事件类型、错误码和回执序号保留在原有日志与投递记录中。重试复用已冻结的正文。转交时识别新旧两种溢出计数文案，汇总后重新冻结。

读消息和事件分别走 `projectVisibleSwarmMessages`、`projectVisibleSwarmEvents`，仪表盘最近消息复用同一脱敏投影。读取从原 `lastReadSeq` 计算实际返回内容覆盖的连续可见前缀，跳页或截断留下的缺口保留未读通知。日志淘汰后从保留区首个可见事件连续读取即可跨过淘汰前缀。定向私密阻塞、任务更新为 `blocked` 或 `failed` 时另发脱敏父级告警，来源、收件人、任务、attempt、失败去重键和通知在同一 Root 事务提交。普通完成汇总只统计同父级当前有效绑定的子任务。压缩范围按日志中的定向消息与独立父级告警恢复，逐收件人核对已读、已投递和显式结算水位，所有存活收件人均已覆盖时移除该范围。

锁外触发 Doorbell，同一收件人合并 500 ms，间隔至少 8 秒，每分钟每人最多 6 次、每个运行最多 64 次。定向发送每分钟 Root 单独限 32 次，其他发送者各限 8 次。冻结前与依赖就绪后在 Root 锁内复核总池、角色与 Lead 配额。容量不足时保留意图等待重试。每条合并至多 6 个事件，先脱敏，超过 1,200 字节改用摘要与黑板指针。回合以绑定代次、`openSeq` 和可核实的 `turnId` 关联，空 ID 重叠回合按绑定计数，末次回调再查宿主，存疑时安排 8 秒重检。Watchdog 通过空闲探查回收缺失结束回调的匿名回合后，同一会话中无法归属的空 ID 回调只可按空闲证据回收忙碌状态。核验期间暂缓投递。确认停止或失败后，先持久化暂停再处理恢复队列。停止屏障和写入失败回补随代次取消。回合完成或桌面 QA 释放时重检，Watchdog 每 8 秒复查暂时忙碌的会话。指挥和成员的空闲会话即使有后台命令或心跳，也可接收告警、提及和认领后的首条消息。

v0.22.4 对同一暂停或限流条件下的重复 `suppressed` 唤醒事件去重。开启 Swarm 仪表盘期间的重检会跳过重复的 `peer_wake` 事件及对应日志写入。成员进入终态时，Doorbell 裁剪该成员已失效的待发送通知。

发送前将冻结正文、来源、消息 ID 和批内逐项授权纳入 512 KiB 预算裁剪并持久化。释放 Root 锁后再次查询宿主空闲状态、队列及桌面 QA 保护，检查通过才调用 `send`。本地拦截时回滚预占速率额度并延后，实际失败和结果未知的发送仍按发送者、接收者和进展代次计入窗口。恢复时先查宿主队列，已受理项按冻结元数据恢复未读定向请求序号。重试前逐项核实发送者绑定、原因和 `peerWake` 权限，重新检查容量准入后按同一 ID 和载荷重试。原授权失效或载荷缺失且队列持续不可读时，最多重查三次后显式记录 `DELIVERY_UNKNOWN`，释放该项并保留其他收件人的进度。派发进入 `queued` 或 `started` 后才可接收自动通知。归档保护覆盖合并窗口和直派途中预分配的会话。`peer_wake` 只推进 `eventSeq`，同一修订号也经 `team.swarm_updates` 通知面板与仪表盘。

`SwarmWatchdogScheduler` 在全部 Root 间复用一个最早截止定时器，整合预留、直派阶段租约、Watchdog 与 Stall。直派各阶段期限分别为新自动工作树预备 300 秒（`stagedDeadlineMs` 受初始票据约束，旧快照与继承任务预备 90 秒）、创建工作区 300 秒、工作区就绪 30 秒、创建成员 90 秒、绑定后投递 30 秒，创建总计至多 480 秒。Stall 在业务进展静默 180 秒后实时复查当前 Root 的已验证成员及队列，优先采用宿主实态更新缓存中的 `running` 和 `nextTurnPending`。忙碌、权限等待、挂起队列、在途创建或发送、桌面 QA 持锁或排队均阻止提醒。Stall 按宿主的 `backgroundWork.runningCount` 判断成员是否仍在执行后台命令，缺省时取 `count`。成员执行后台命令期间暂缓提醒，指挥自己的后台命令不影响提醒。暂时豁免到期后每 30 秒重检，桌面 QA 释放时立即重算。每条已投递的定向请求分别记录序号，连续读到该序号后解除优先级。依次选择最早收到未读定向请求的成员、就绪且已绑定但未认领的 Worker、已认领或进行中且无阻塞的空闲 Worker、应汇总已完成 Helper 的 Lead、需要审批或处理失败、补派及集成的 Root。无安全人选或缺少合法消息来源时仅写入脱敏 UI 事件。任务未全部结束时每个进展周期最多提醒 3 次，全部进入终态后最多复核提醒 1 次。有效业务进展重置计数。进入 `draining` 时保留普通通知、父级告警、限流记录和在途回执。已冻结的宿主发送按原 ID 在锁外核对队列，匹配则确认，缺少证据则记录 `DELIVERY_UNKNOWN`。未发送的父级报告继续使用合并、暂停、容量、重试和去重规则。完成、重置或销毁时清理相应代次的内存队列与定时器。

**v0.21.1 父级告警与故障恢复**

- **宿主机目录扫描**。Swarm 默认排除已归档会话，保留后台会话。调用者、归属链祖先或桌面 QA 持锁及排队会话缺失时，通过 `ref.refresh()` 按 ID 回查并核实宿主身份。
- **工作树复用守卫**。宿主可能先设置 `archivedAt` 再关闭会话。接管工作树前，扫描仍未关闭的归档会话，按物理目录核对跨工作区的写入者、活跃回合与待办。另按目标工作区核查归档会话的队列，覆盖已关闭会话。其他工作区已关闭的归档会话不占用扫描额度，避免超过 2,000 条历史记录时截断核查。
- **回合来源**。用户手动停止时，从停止钩子进入前已取得的会话快照中读取 `lastUserMessageAt`，用实时读取核对缓存值。两者相同或实时值晚于停止时刻，才在同一会话和绑定的内存中保留原基准。Paseo 0.23.2 只在记录新 `user_message` 时推进该时间。后续回合正常完成且时间变晚，即使用户插话落在长回合中间，也能恢复通知。仅有插件或其他会话的消息时继续暂停。插件重载、读取失败或超时、字段缺失或基准不可靠时，按回合 ID 在 `projected` 和 `canonical` 时间线查找 `user_message`。投影记录按 `seqStart` 定位回合起点，按宿主页游标翻页，用 `seqEnd` 判断合并后的最后一次有效输出。回查起点时跳过锚定在游标之前的更新。
- **打断和停止**。Paseo 0.23.2 在打断时先预留下个回合。收到 `canceled` 后读取会话，若 `nextTurnPending` 为真、`activeTurn.turnId` 指向另一回合，或回合已结束且 `lastSettledTurnId` 已变化，旧回合仅释放忙碌状态。后继回合独立结算。无法读取会话时按用户停止处理。
- **启动失败**。宿主可能只发 `turn.after(failed)`，且 `turnId` 为空。当前绑定有待办、会话为 `error`、没有活跃或待启动回合时，按 `lastSettledTurnId` 持久化去重，暂停唤醒并向父级发送带 `TURN_START_FAILED` 的告警。工人首条消息进入 `queued` 后启动租约已释放，未认领时须核对队列中的 `initialMessageId`，按工人代次和首条消息向指挥告警一次。宿主会把投递失败的消息放回队列并挂起。请用户打开会话发一条消息，或归档会话后换人。工人已认领任务时，归档后任务仍由原工人认领。协作任务须等其他认领人退出，有子任务时须先处理完，再由指挥用 `resolve` 的 `reassign_task` 让任务重新排队。
- **回合异常**。对仍有待办的绑定，`turn.after` 的 `failed`、用户停止引发的 `canceled` 以及带错误输出的 `completed` 都会暂停该成员的自动唤醒并通知父级。取消和静默失败分别按 `turn_canceled`、`turn_error_output` 记录。`detectSwarmTurnErrorOutput` 有界读取当前回合的时间线尾部，核验宿主、成员与回合后检查最后一条助手消息。独立错误段落 `request failed (code 503)` 归为 `upstream_5xx`，普通讨论或代码示例中的 503 不触发告警。探测只返回检测结果与错误枚举，原文留在宿主。
- **退出与兄弟任务收敛**。`computeSwarmEndedAlerts` 在释放票据前根据当前运行、代次、任务尝试和派发绑定识别未提交退出（`agent_exited_unsubmitted`），覆盖已绑定但尚未认领的成员。计算 `settledSiblings` 时排除退出者，检查同一父任务下是否还有已绑定且可继续执行的兄弟任务。Lead 退出且仍有未完成子任务时，合并上报 `lead_exited_with_children`，由 Root 接手。
- **收件人与唤醒权限**。活跃运行中，Helper 优先通知直属 Lead，Lead 不可达或已暂停时回退至可接收的 Root。关闭 `peerWake` 后，`doorbell` 自动派发成员的关键父级告警仍可投递，普通提及、依赖就绪和完成汇总受开关控制。Stall 选中 Root 时允许发送给自身，避免收发双方相同导致停滞提醒被抑制。
- **目录失效与容量推迟**。提供商目录失效时触发刷新，再按最新目录复核容量。`capacityDeferrals` 按投递键保存首次推迟时间、原因和下次重试时间。持续受限时升级为 `capacity_starved` 告警，记录升级状态以避免反复提醒。
- **持久化与冷启动恢复**。Root 私有快照通过 `parentAlerts` 保存告警摘要、收件人、消息 ID 与投递状态，最多保留 256 条记录。冷重启后恢复待处理记录，对结果未知的发送先用原消息 ID 核对宿主队列，再决定是否重试。裁剪时将已结算或已抑制且无待处理冻结计数的告警压缩为 `parentAlertDedupKeys` 中的去重摘要。
- **溢出分桶**。仅合并唤醒权限相同的告警。队列满载且无法合并时，`parentAlertOverflows` 按 `(recipientId, peerWakeRequired)` 累计条数，合计最多 256 桶。每个收件人可同时拥有豁免桶（显式 `false`）和受控桶（`true` 或旧行缺省）。关闭 `peerWake` 时，受控桶回填后仍须等待开关开启。512 KiB 私有预算裁剪保留非空溢出表和未结算告警，仍超限时返回 `SNAPSHOT_TOO_LARGE`。
- **冻结计数**。首次冻结单行脱敏正文 `frozenText`（最多 1200 字节）与收发身份时，用 `frozenOverflowCount` 持久化已写入正文的条数，后续溢出另计入 `overflowCount`。仅在确认消息入队时消费冻结计数。若 `markAgentRead` 在入队前结算原告警，或确认未送达，须将冻结计数还原到待补发条数。仍带冻结计数的记录即使已标记为 `settled` 或 `suppressed`，也按未结算处理。
- **通知压缩与权限**。`pendingNotifications` 的定向项与 `criticalAlerts` 均可记录 `peerWakeRequired`。关闭 `peerWake` 后，仅通过父级身份校验且显式标记为 `false` 的关键阻塞告警可获得豁免。旧记录缺省时仍检查开关。定向项压缩为 `needsResync` 范围后无法直接识别收件人，裁剪时保留尚无游标的容量延后记录，延续原 `firstDeferredAtMs`。

**Brief 确认门禁**

Root 可随首批计划提交 `brief`，Root 黑板持久保存 `briefMode`，旧快照缺省按 `"auto"` 处理。需要用户确认时，先通过 `set_brief` 写入 `briefApproval: "required"`，可指定验收项 `briefAcceptance`、非目标 `briefNonGoals`、写入范围 `briefWritePaths`。首建使用 `expectedVersion: 0`，更新使用黑板修订号。显式范围同时约束 `writePaths` 和 `claimScopes`。

`set_brief` 或首批计划指定 `briefApproval: "required"` 会持久化 `briefMode: "required"`。首批计划触发必审时先建立修订号为 0 的空黑板，随后由 Root 调用 `set_brief`。`pending` 或必审模式下当前运行尚未确认时，`checkSwarmBriefPlan` 阻止计划和新运行，预留数为零。SDK 0.22.3 的 `agent.create.before` 在元数据提供归属时可提前检查。原生交互式子会话在 `agent.open.before`（`reason: "create"`）读取宿主提供的 `paseo.parent-agent-id`，核验显式提供的 `paseo.parent-server-id` 属于本机，先比对热态及磁盘快照中的待审 Root 和已绑定成员，再沿可信父链定位 Root。中间节点无需角色标记，独立嵌套指挥构成边界。冷启动时，Brief 索引保留损坏、文件名与内容不符或已隔离（`.json.corrupt`）的快照键。父链中任一祖先命中损坏键时，门禁立即返回 `BRIEF_VERIFICATION_UNAVAILABLE`。若本机存在待审 Root 或索引含损坏键，宿主无法核验父链时也返回该错误。已核验无关的父链可正常创建子会话。索引为空时跳过父链查询。在 Root 锁内只读加载黑板，必审未确认时抛出 `BRIEF_CONFIRMATION_REQUIRED`，早于 provider 启动与会话登记。该检查覆盖无 Swarm 标记的子会话，跳过后台会话、独立嵌套指挥和恢复已有会话。用户在仪表盘确认后，指挥在同一运行中使用新 `operationId` 派发。取消会结束空运行。确认仅对当前运行生效，MCP 工具没有代用户确认的参数。

**共享任务黑板 `team_swarm_board`**

任务详情、协作席位目标、交接、反馈、进度、阻塞原因、证据、运行说明、消息和契约按写入时接受的文字返回。路径、路由、报错示例、堆栈和补丁均可直接引用。手动派发的首条交接提示遵循相同规则，短引导和截断提示指向黑板详情。已存说明在读取时应用新规则。编号、状态、系统提示、宿主错误、事件和通知继续使用各自的严格检查。

计划和黑板工具在清理控制字符前后都检查密钥、密码、令牌、带凭据的链接、`nonce` 赋值和内部票据。敏感输入返回 `SENSITIVE_CONTENT_REJECTED` 和出错字段、原因。普通正文保留换行和制表符，写入前去除其余控制字符、孤立代理项和双向控制字符。旧记录中的敏感内容按整字段替换为 `[REDACTED]`。

写操作用 `operationId` 做幂等重试。`post` 追加 `finding`、`mention`、`blocker`、`evidence` 可省略 `expectedVersion`，提供时仍校验来源任务的版本，指挥未指定来源任务时校验黑板 `revision`。发布 `contract` 必须提供该版本。相同操作的已提交回执优先重放。

其余写操作用 `expectedVersion` 做比较交换（CAS）。`claim_next` 用 `workerVersion`，携带 `claimId` 的 `update` 及 `post_tasks`、`propose_tasks` 用 `claimVersion`，接受契约用提案版本，结算退回的工作树和无任务的指挥操作用黑板 `revision`，其他任务操作用任务版本。`team_swarm_plan` 调容时可指定 `poolVersion` 作为 `expectedVersion`。

宿主先校验参数，拦下不合法的调用时直接返回 schema 中的原因，没有 `code`、`retry` 等工具回执字段。两项工具在文本与结构化回执中保留 `ok`、`code`、`hint`，失败时用 `retry` 指明处理方式。`same` 表示原样重试并沿用 `operationId`，`read` 表示先核对最新状态，`no` 表示停止重试当前请求。`INVALID_TARGET` 返回 `retry: "read"`，请先核对收件人当前能否接收消息。输入错误的 `issues` 至多列出三项 `{field, reason}`，超长字段附上限和实际长度。可见对象的版本冲突附 `expected: {name, current}`、`currentStatus`，运行归属不匹配时向已绑定的调用者返回当前 `runId` 和 `generation`。配置和扫描竞争仅给出重试指引。诊断只随本次调用返回。

| `action` | 状态与授权 |
| --- | --- |
| `events` | 只读，按调用者可见范围及可选 `kind`、`taskId` 过滤后分页。用 `afterSeq` 向前追踪或 `beforeSeq` 回看历史，每页默认 40 条，最多 100 条。 |
| `set_brief` | 仅 Root 可在首项任务登记前设置或修订未确认的 Brief。 |
| `read` | 按权限返回任务、`readyTaskIds`、契约和消息。`includeCompleted` 控制是否展示终态任务。用 `nextRevision` 作为下次 `sinceRevision` 增量读取契约和消息，可设 `limit`。游标越界时按 `needsResync` 重建视图。 |
| `claim` / `update` | 成员凭 `taskId` 认领已满足依赖、契约与资源条件的本职任务。正常路径为 `pending → claimed → in_progress → done / failed`。`blocked` 需提供 `blocker` 或 `waitingOn`，解除后恢复 `in_progress`。`done` 需交付 `evidence`。 |
| `post` | `messageKind` 支持 `finding`、`mention`、`blocker`、`evidence` 和 `contract`。使用 `contractKey`、`contractValue` 提交版本化契约。拒绝敏感输入，环形缓冲区保留最近 256 条消息，输出摘要脱敏。每轮独立保存最多 4,096 条 `post` 幂等摘要，达到上限后新操作返回 `POST_DIGEST_LIMIT_EXCEEDED`。 |
| `claim_files` / `release_files` | 活跃任务的当前负责人携带 `taskId`、`attempt`、任务版本和相对路径数组 `paths`，整批认领或释放。 |
| `send_back` | Root 或直属 Lead 提交 `taskId`、当前 `attempt`、任务版本和 `feedback`，将符合条件的 `done` 任务退回 `pending`。 |
| `resolve` | Root 或权限范围内的 Lead 通过 `resolution` 接受契约（`accept_contract`）、解阻（`unblock_task`）、对无人认领或原负责人已退出的任务重派（`reassign_task`）或登记合入（`set_integration_status`）。破坏性契约变更会标记旧版消费者 `needsContractReview`。worktree 任务完成后依次为 `pending_review → accepted → merged`。 |
| `resolve(drop_task)` | MCP 传 `action: "resolve"`、`resolution: "drop_task"`。Root 或直属 Lead 可将无主 `pending` 任务或服务端确认负责人已退出的活跃任务结算为 `failed`，写入脱敏 `blocker` 并释放认领和票据。存在未结算 Helper 时拒绝。手动创建时 `agent.open.before` 先持久化 `bound`，宿主随后启动 provider 并登记会话。SDK 直派在注册并核验实态后绑定。`agent.create.after` 或目录观察确认登记，只有登记之后开始的扫描才能凭缺席判定退出。登记前保留 30 秒启动宽限，`drop_task` 与同批票据到期对账共用该保护。关闭或归档事件可直接结算。 |
| `complete_run` / `reset_corrupted` | 仅 Root 可调用。所有已认领任务都进入终态后，Root 可用当前修订号结束运行并释放未绑定预留。对损坏的快照，Root 可用 `expectedVersion: 0` 显式重置，开启新一代运行。 |

**跨 Root 文件互斥与评审重派**

- `claimScopes` 声明允许认领的相对路径前缀。负责人写入动态选定的文件前先认领，单次上限 16 条，每任务 64 条，每轮 512 条。`WorkspaceClaimCoordinator` 用同一宿主上的实际目录身份合并别名，按稳定顺序取得工作区锁，再取得 Root 锁。`lease.commit()` 在持久化成功后发布索引。冷启动无法验证占用时拒绝新增认领。
- 动态路径同时检查既有 `fileClaims` 与静态 `writePaths`。提交时在工作区锁内重新检查外部持有路径的类型，缺失或权限不足时按 `unknown` 比较。冲突返回 `FILE_CLAIM_CONFLICT`，跨 Root 持有人摘要仅含 `{ rootRef, taskId, roleId }`。独立验证的 worktree 可认领同名相对路径。冲突回放缓存按 Root 隔离。
- `send_back` 拒绝已接受、已合入、仍有未结算 Helper 或下游已启动的交付。退回事务保留 `taskId`，将 `attempt` 加一，退役旧票据，记录原负责人 `returnedBy`、评审人 `reviewedBy`、反馈与 `reviewHistory`。重派沿用递增后的 `attempt`，允许相同角色和模型，要求新会话接管。交接文本携带反馈、Brief 与写入边界。
- 旧工作树进入 `returnedWorktrees`。SDK 消费、打开和冷恢复复核实际 `cwd` 的 `realpath` 与各级目录的 `dev:ino`，要求其位于目标工作区内，并排除被保护的工作树及子目录。Root 锁内再复核保护清单。Root 处理完旧成果后用 `resolve` 的 `settle_returned_worktree`，指定原 `taskId`、旧 `attempt` 和当前黑板修订号解除保护。自动归档保护未结算的旧工作树负责人和活跃文件认领者。

**独立结构化事件流**

`server/swarm-journal.ts` 在 Root 提交时根据前后快照派生事件，将 `journal`、黑板和票据原子持久化。事件序号 `eventSeq` 独立于 `revision` 和消息环。日志最多 512 条、192 KiB，并受 2 MiB 总快照上限约束。裁剪最早事件时推进 `evictedThroughSeq`。读取 v0.17.x 快照时按空日志处理缺失字段，首次读取无需改写。已发布的绑定发生补偿时追加 `binding_reverted`，保持事件序号单调递增。

`team.swarm_updates` 挂接监听后向该订阅异步推送 `reason: "sync"`，透明重连时重新同步运行状态、日志游标、告警和容量。省略 Root 时，服务端从宿主会话列表确定活跃 Root。读取失败后依次等待 250、500、1000、2000、4000 毫秒重试，退订、中止或收到真实 Root 的实时事件即取消重试。仅在列表读取成功且工作区没有选定的活跃 Root 时发送空握手。此时 `rootCommanderId`、`runId`、`status` 均为 `null`，`generation`、`revision`、告警数、错误数、可用槽位和预留数均为零。`eventSeq` 与 `evictedThroughSeq` 为零或省略，`changedTaskIds` 与 `changedSections` 为空数组或省略，`requiresFullRefresh` 为 `false` 或省略。带 Root 的事件可携带 `eventSeq`、`evictedThroughSeq`、`changedTaskIds`、`changedSections` 与 `requiresFullRefresh`。客户端按游标读取变化，收到 `needsResync` 或完整刷新标记时重新取黑板详情。

**事件驱动 Watchdog**

宿主会话、黑板、容量和设置事件触发重算。`server/swarm-watchdog.ts` 跨 Root 只维护一个指向最近截止时间的定时器，无截止时间即释放，零常驻轮询。`shared/swarm-watchdog.ts` 按每张票据的 `expiresAtMs` 和已消费票据的恢复期限判断预留超时，缺失截止时间时回退到 90 秒。其余阈值为 180 秒已认领未启动、480 秒进度过期和 1,200 秒疑似停滞。`prepareWatchdogJournalCommit` 以 `journalOnly` 提交记录告警状态变化，同一告警持续期间只记录一次，消退后可再次触发。对执行中的任务，`waitingOn`、未完成依赖、阻塞、等待审批和桌面锁均按等待原因展示，避免误报停滞。

**v0.23.0 收尾与恢复**

Swarm 关闭、到期或团队停用时，已有运行进入 `draining`。成员保留已有认领，可读取黑板、报告阻塞和附证据提交终态。团队可用时，完成、失败、阻塞、回合停止和退出沿用活跃阶段的直接父级通知规则。成员间的提及、依赖唤醒和新派发暂停。

设置恢复且仍有未完成任务时，服务端从事件日志中最近一次 `run_status_changed` 进入 `draining` 的时间计算 30 分钟窗口，包含截止时刻。窗口内自动恢复为 `active`，沿用运行 ID、代次、认领与事件游标。日志已裁剪、超时或带有本次 `complete_run` 收尾回执时，等待指挥决策。插件重载时复用快照中的事件日志。每个 Root 在锁内重新核对设置变更序号，单个 Root 写入失败由 Watchdog 独立重试。

Swarm 启用后，指挥可随时通过 `team_swarm_plan` 提交任务或 `pool` 并省略 `newRun`，继续收尾中的原运行。服务端在同一份草稿中恢复状态并校验计划，连同派发票据或工人池目标一次写入。校验失败时保留原快照。原样重试按 `operationId` 返回已提交的回执。恢复后按当前设置重新核验宿主和容量，继续派发待办，并通知工作区订阅完整刷新。

已完成运行若仍有中断的权限撤回记录（`retract` 或 `unacked`），设置就绪且首次获得宿主上下文后会调度有界后台清理，插件销毁时立即停止。清理完成且无待收尾运行时，关闭态 Swarm 增量为零工具、零定时器、零提示词。`shared/__tests__/prompt-builder-swarm.test.ts` 校验默认指挥提示词（1,956 字符）和后端成员提示词（436 字符）的黄金 SHA-256。省略、关闭与到期三种状态输出逐字一致。

**v0.23.1 复核提醒、工作区回收与会话只读状态**

- 全部任务进入终态后，Stall 只从本进展周期选择复核对象，跳过往期失败任务，每周期最多提醒 1 次。顶层指挥通过 `read` 读取完整黑板、通过 `events` 读到最新进展或本周期 Stall 事件，或成功提交仅缩容的 `plan` 时，服务端立即持久化暂停状态。事件页实际覆盖目标序号即可确认，游标空洞仍保留。新任务入池时，服务端在同一事务内推进 `lastProgressEventSeq`、重置提醒计数与暂停状态。提交后重启 Watchdog，Doorbell 按进展序号淘汰上个周期未投递的 Stall。
- 对已归档的 `poolProtocol=1` 运行，冷恢复核验工作树缺失及相关持有者状态后，在一次快照提交中撤销对应的 `board.claims`，向 `participations` 写入标记为 `WORKSPACE_RETIRED` 的撤销记录，清空对应席位，退役工人并释放租约。协作任务保留其他工作区的活跃席位。其他工作区的在线空闲工人或在途通知只延后运行结束，缺失工作区的认领仍可释放。单次恢复最多退役 256 个不同的 Root 与工作区组合，独立于 12 次重建重试预算。查询缺失工作区期间遇到本地并发写入会重新扫描，避免旧认领导致全服持续返回 `CLAIM_INDEX_UNAVAILABLE`。
- 输入框团队胶囊始终请求 `team.session_state`。当 `projectId === null`、请求失败且没有可用快照时，客户端进入 `projectless-unavailable`，以中性只读样式展示本地识别的成员角色和重试入口。升级至服务端插件可读取无项目工作区的 Paseo 版本后，首次成功响应即恢复服务端授权的团队控制。

**v0.24.0 结构化审查阻断裁决与双向版本协商**

- `blocker` 和 `finding` 在原消息上保存可选的 `ruling`，包含 `decision`（`accepted` 或 `rejected`）、必填的 `reason`、裁决人及角色、时间和裁决修订号。运行处于 `active` 时，根指挥或管理该任务的 Lead 可通过 `rule_finding` 裁决，禁止自裁。Dashboard 的 `accept_finding` 与 `reject_finding` 复用同一写入路径。
- CAS 按消息校验 `expectedVersion = ruling?.revision ?? revision`。首次裁决使用原消息版本，改判使用上次裁决版本。原消息 ID 和修订号保持稳定，增量读取按最新变更分页。每次成功写入追加 `finding_ruled`，记录消息 ID 和 `ACCEPTED` 或 `REJECTED`。活动流仅在事件版本与当前裁决版本一致时展示理由。
- Doorbell 按原消息版本清理对应的阻塞提醒。内存中有批次投递记录时，逐项确认已读或失效后才撤回整批。冷恢复后，只有回执满足 `count === 1 && fromSeq === throughSeq` 且该事件确认为过期阻塞提醒时，才因裁决撤回。多条批次保留，避免误撤同批定向消息。
- 服务端在 `team.workspace_state` 声明 `reviewRulingsSupported: true`，内嵌消息沿用旧结构。客户端仅在能力值为 `true` 时向详情、增量和事件接口传 `includeReviewRulings: true`。未声明能力时省略参数，兼容 v0.23.1 的严格输入。服务端仅按此参数返回裁决字段和事件，工人池投影独立协商，事件过滤先于分页。
- 概览与消息板在打开裁决草稿时冻结 `expectedVersion`。并发改判触发 `VERSION_CONFLICT`，用户重新打开表单后按最新版本提交。未确认写入以 `rule:${messageId}:${expectedVersion}` 区分目标，同版本相同内容的断线重试沿用 `operationId`，跨版本改判生成新操作 ID。

**v0.24.1 仪表盘右侧分屏比例与 GPUI 原生桌面兼容**

- `client/settings-layout-model.ts` 按主窗格数量选择仪表盘位置。单主窗格时向右分屏（`side: "right", size: 0.33`，约占 1/3），多主窗格时复用最右侧主窗格，保留用户调整的宽度。旧宿主拒绝首选位置时，依次尝试 `beside` 和主窗格。无法读取布局或没有主窗格时，从 `beside` 回退到 `focused`。
- `client/platform.ts` 将 `web`（含 Electron）和 GPUI 原生端的 `macos`、`linux`、`windows` 识别为桌面平台。输入框的 Swarm 胶囊在桌面窗口宽度达到 600 时检测分屏。`Platform.OS` 或 `layout.platform` 为 `macos`、`ios` 时选用 Menlo，兼容 Paseo #15438 中 macOS 原生端仍报告 `layout.platform === "web"` 的情况，其他平台使用 `monospace`。
- 消息板卡片测量折叠正文时，若 `PixelRatio.getFontScale()` 缺失或返回非正数、非有限值，则按 `1` 计算，有效值上限为 `1`。`requirements.paseo` 与 `requirements.app` 均为 `>=0.22.0`，兼容 Electron 0.23.2 与 iOS、Android。

**v0.24.2 GPUI 列布局、工人退出与工作树认领恢复**

- GPUI 的 Taffy 布局在自动高度的列中可能把 `flex: 1` 子项压到零高。`SwarmMessageBoard` 仅在自身负责滚动时填满容器，嵌入时按内容撑开。窄屏面板和项目工作区选择器按列布局测量，桌面 QA 提示仅在横排行内使用 `flex: 1`。
- 对创建会话后派发失败、未分配任务且状态为 `unknown` 或租约仍为 `active` 的工人，启动恢复、计划预检、会话结束和 `complete_run` 均可触发 Root 锁外限时探测。宿主确认对应会话已关闭、已归档或精确缺失后，锁内复核派发记录、工人版本和租约，原子退休工人并释放席位，保留 `failed` 和原错误码。计划将回收与调容一并提交。会话存活或探测超时时保留席位，后台按探测窗口节流。
- `WorkspaceClaimCoordinator` 在加锁前复核相关外部工作树的实际路径和目录标识。工作树被删除时，即使快照摘要未变，也会使缓存索引失效并重新核验。宿主确认工作区缺失及持有方已归档后，系统清理旧认领，避免其他团队持续收到 `CLAIM_INDEX_UNAVAILABLE`。提交时发现目录标识变化也会使索引失效，已执行的操作不会自动重放。

**v0.24.3 常驻工人调度与休眠恢复**

- 调度器合并宿主的 `waitingOn` 和 `localWaitingOn`，按 `backgroundWork.runningCount`（缺失时取 `count`）识别运行中的后台命令，派单时跳过这些工人。未领单工人仅因等待受阻且没有活跃子任务或子成员时，从首次观测起在内存中计时。连续等待满 60 秒、就绪席位无人可接且配额允许时，调度器退役池席位并补位，保留宿主会话。Root 锁内和落盘时同步复核手动回合、Doorbell 活跃回合与桌面保护状态。
- Stall 跳过仅有等待标记的未领单空闲工人，继续为其他成员判断提醒。到期后实时核验后台命令和队列，持有任务的工人及指挥的等待仍会抑制提醒。
- Paseo 重启或插件重载后，若顶层指挥仍在休眠，Doorbell 通过只读目录核验当前运行、工人绑定和容量，恢复发给活跃工人的未暂停待发唤醒。指挥保持休眠，原有暂停和指挥告警继续保留。

**v0.24.4 候选模型派发、异构会诊与协作取消**

- 指挥在 `tasks[]`、`slots[]` 或 `fanout` 中用 `candidate` 指定角色花名册里的模型。编号从 1 开始，默认使用主模型。席位可覆盖任务的候选编号，供同一角色用不同模型并行会诊。服务端按各席位的角色校验编号、提供商范围和模型可用性。非池模式的自动派发与手动票据也使用所选模型。
- 对编号大于 1 的候选，服务端在入池时将解析出的提供商与模型写入 `candidateModel`。调度、工人主动认领、交付后续领和启动授权审批都按原模型身份匹配。目录重排后仍可匹配原模型，模型暂时下线时该席位等待恢复，其他就绪任务可继续派发。
- 扩容时，调度器核对已有工人与正在启动的工人，按尚缺的候选和可用配额错峰补位。池满时可轮换未领单的空闲工人，包括模型已下线的工人。仅因等待受阻的工人需连续等待满 60 秒才可让位，手动回合、后台命令和桌面保护仍会阻止轮换。
- 首次 `cancel_task` 时，服务端清退该任务的旧通知，保留在线工人的活跃认领。Doorbell 通过 `task_updated` 事件的 `TASK_CANCELLED` 标记向当前尝试的每位认领人发送取消提醒。关闭对等唤醒时仍可投递，用户暂停和权限等待继续生效。工人提交 `done` 或 `failed` 交回认领后，系统撤回该认领的排队提醒并释放席位。
- 取消事件已被有界日志淘汰时，Doorbell 核对淘汰游标、单事件待发记录、任务尝试和活跃认领的投递键，恢复尚未送达的取消提醒。日志仍保留该事件时须核验原始取消标记。宿主队列中的 `swarm-cancel-` 消息通过认领回执跟踪撤回。

#### v0.20.0 看板只读投影与目录失效

`team.workspace_state` 声明 `dashboardVersion: 1` 后，客户端才在 `team.swarm_board_detail` 和 `team.swarm_changes` 中请求该版本并订阅目录变化。旧服务端沿用原输入和黑板订阅。V1 由 `server/swarm-dashboard.ts` 的 `buildSwarmDashboardProjection` 基于同次 Root 扫描、绑定和可见消息创建，只读 DTO `SwarmDashboardProjectionV1` 随响应返回，运行快照仍为 v1。客户端按 Root、`runId`、`generation` 和 `revision` 核对投影与黑板。

v0.22.7 起，已关闭但未归档的工作区顶层指挥仍可作为仪表盘的读取目标。通过宿主和工作区归属校验后，V1 详情返回空看板或该 Root 的已有运行快照。

| 数据 | 来源、边界与排序 |
| --- | --- |
| `members` | Root 加当前运行、代次和任务尝试均匹配的有效 `bound` 成员，含已绑定但尚未认领者。先建立完整集合，再按 Root、直属成员、Helper 的顺序保留最多 129 人。每个展示的子节点均有对应父节点。 |
| `otherAgents` | 从同宿主容量池扣除完整成员集合，再按真实 `agentId` 去重。仅保留可信父链的前台存活子会话，排除独立指挥及其子树、绑定中和归属冲突的会话。按运行中、初始化中、待唤醒、空闲排序，同组按 ID 升序，最多 96 人。只展示身份、角色、状态和导航信息。跳转须有宿主核验的工作区。板外会话按 R/P/W 计入总池，任务进度只取黑板任务。 |
| `messageRoutes` | 最近最多 50 条，按 `messageId` 关联 `recentMessages`。路由带修订号、受众、收件人总数、最多 12 个去重收件人 ID（含历史成员）、截断标记和可选契约键及版本。工作区状态、详情与增量的 `body` 取黑板消息正文，最多 1,500 个字符。定向消息、契约、限定任务的消息和只写正文的消息适用同一规则。 |
| `graph` | 一次遍历 `projectVisibleSwarmMessages` 中 Root 可见的最近 256 条保留消息，按消息 ID 去重。发件人和冻结收件人均在展示成员内时，每个不同且非自身的收件人累计一条有向关系，反向单计。仅 Root 发出、所有定向字段为空且无任务或契约限定的公告计入 `rootAnnouncementCount`。边按次数、最近修订号降序，再按起终点 ID 升序，最多 512 条。 |

`membersTotal`、`otherAgentsTotal` 记录裁剪前数量。可选 `otherAgentsActiveCount` 在裁剪前统计状态为 `running`、`initializing` 或带 `pendingWakeup: true` 的已验证板外会话，每个会话最多计一次，上限为 `otherAgentsTotal`。`directoryComplete` 表明目录读取完整性。`MAX_SWARM_DASHBOARD_PROJECTION_BYTES` 将投影 JSON 的 UTF-8 大小限制为 **256 KiB（262,144 字节）**。超限依次删除排名靠后的边、最旧路由及其关联摘要、低优先级板外会话、最深层叶子成员，保留 Root，置 `truncated: true`。图边裁剪同时置 `edgesTruncated: true`。最终由 `SwarmDashboardProjectionV1Schema` 严格校验。标题和容量复用响应顶层的 `agentTitles` 与 `authoritativeCapacity`。

未协商 V1 时，服务端沿用相同的正文规则。契约标题和参与者说明投影为最多 300 个字符的 `summary`。正文和说明保留路径、路由、报错、补丁、换行和制表符。清理其余控制字符、孤立代理项和双向控制字符前后都检查全文，命中密钥规则时将整个字段替换为 `[REDACTED]`，随后才应用长度上限。

读取旧快照时，契约列表将不符合公开 ID 规则的历史 `contractKey` 显示为 `[REDACTED]`，保留该条契约的说明和消息。新写入的键须通过 `swarmContractKeyInput` 校验。

`team.swarm_changes` 仅在当前事件页含 `message_posted` 或 `contract_updated` 时返回最新的 `recentMessages` 列表。其他页面省略该字段，客户端保留已有列表。正文放在黑板响应内，256 KiB 仪表盘投影预算只计入路由等投影字段。事件及唤醒通知继续使用严格脱敏的摘要。

Swarm 生效且已核验 Root 尚无运行时，详情返回 `ok: true, found: false, board: null`，投影为 `runId: null, generation: 0, revision: 0`，包含 Root 和可信板外会话，路由和图边为空。读取失败或无权访问返回 `ok: false`。增量查询仍需有效运行和代次。

`team.swarm_directory_updates` 按 `(serverId, workspaceId, rootCommanderId)` 共享失效通知。服务端复用 `WorkspaceBadgeHub` 的宿主目录订阅，在徽标计数过滤前处理原始更新，覆盖同计数改名、创建、关闭和归档。事件只含工作区、Root、目录修订号、`changedAt` 和 `reason`。订阅或重连发送 `sync`，普通变更在 350 ms 内合并为一次 `dirty`。

- Swarm 窗口有效且 Root 仍有权限时，运行进入 `completed` 后目录订阅继续存活，支持查看 `otherAgents` 和下一轮运行。窗口关闭或到期时，服务端重新核验同一 Root 的运行。只有已证实仍处于 `active` 或 `draining` 的运行可以续订。确认运行已完成、缺失或作用域失权时立即发送 `revoked`。
- 临时读取失败或宿主独立触发 `AbortError` 时，依次等待 250、500、1,000、2,000、4,000 ms 快速重试。窗口内仍有待发 `dirty` 时，五次重试耗尽后每 4 秒继续复核，宿主恢复即送达。窗口关闭或到期后独立计算五次重试，仍无法证实访问权限时立即发送 `revoked`。撤销或最后一个消费者退订、取消时清除合并、重试、到期计时器及取消监听，释放该作用域和最后一个消费者持有的上游订阅。

目录修订号独立于黑板修订号与日志 `eventSeq`。客户端丢弃旧的 `dirty`，在游标未推进时也能重新读取目录和标题。V1 增量同时下发已有负责人且 `ownerNavigable: false` 的任务，及时撤销归档负责人的跳转入口。收到 `revoked` 后立即清除投影、黑板、标题、容量、事件及导航状态，并使在途响应失效。

`team_rename_session` 写入并回读确认后立即更新标题缓存并触发目录失效，随后写入管理基准。即使基准保存失败，已确认的新标题仍会送达。每次确认改名后，缓存保护最新标题 30 秒，并保留最多 16 个被替换的旧值。连续改名 A → B → C 后，目录返回 A 或 B 时继续展示 C。读到 C、集合外的新编辑或保护期届满时解除保护。

#### 客户端 RPC、订阅与信任边界（v0.19.1 起）

`team.workspace_state.swarmBoard`、旧版 `team.swarm_board_detail.board` 及 V1 详情与增量响应顶层提供可选的 `agentTitles`。每条包含 `agentId` 和 `title`。V1 的 `collectSwarmDashboardAgentIds` 优先覆盖 Root、正式成员、板外会话，再合并父节点、路由、图边和黑板引用。旧版按会话 ID 排序。标题覆盖任务和文件负责人、消息收发人及本页事件发起人与目标，去重后最多 256 条。全量查询仅在所有引用均解析完成时返回 `agentTitlesAuthoritative: true`，客户端通过版本校验后整体替换映射。增量固定返回 `agentTitlesAuthoritative: false`。增量与部分全量结果按 ID 合并，`removedAgentTitleIds` 指定应清除的旧值。

`SwarmRuntimeService` 以宿主与会话 ID 组合为键，保存最多 1,024 条已核验的非空标题，来源包括打开钩子、同主机扫描与目录查询。折叠空白前后均检测敏感内容，标题截为 160 个字符以内的单行。目录命中空白、敏感或非法标题时删除缓存并返回对应 ID。仅在目录缺行时读取缓存，未命中时查询 SDK 句柄，兼容宿主的 `getSnapshot()` 缺少快照时继续 `refresh()`。每次最多 8 路并发，共享 30 毫秒期限。超时、抛错或未查完的 ID 保留客户端原值。`team.swarm_changes` 在提交标题缓存和返回结果前复核取消信号、运行时状态、Root 所属宿主和工作区、指挥身份与团队启用状态。

`WorkspaceBadgeHub` 首次获取完整目录时只读加载本宿主目录中指挥的未结运行，合并等待期间出现的指挥并补查，最多三轮。运行读取失败或达到补查上限后仍有遗漏时标记 `complete: false`，保留目录的运行和关注计数。每个工作区的 `swarmRootCommanderIds` 仅含启用团队模式且运行活跃或排空的指挥，去重后按字典序取前 32 个。`swarmRunning` 将其中当前运行和代次已绑定的 `running`、`initializing` 后代计入所属 Root 工作区，普通 `running` 仍按实例所在工作区统计。

| 接口 | 作用域与校验 |
| --- | --- |
| `team.swarm_runtime_status`、`team.swarm_runtime_status_updates`（订阅） | 返回当前宿主及激活窗口最近一次实际自动派发的 `manual_fallback` 或 `policy_rejected`、白名单原因码与记录时间。订阅先发送当前值，再推送变更。自动投递成功、关闭、到期或更换窗口时清除，忽略旧窗口的迟到回执。显式手动和操作重放跳过记录。 |
| `team.swarm_events` | 核验本机 `workspaceId`、`rootCommanderId`、`runId` 与 `generation`，按独立事件游标分页。 |
| `team.swarm_changes` | 同一运行内按 `afterSeq` 返回事件、变更任务及容量、Watchdog、契约、文件认领和 Brief 摘要。 |
| `team.member_queues` | 只读，供团队面板轻量刷新。返回 `commanderId` 直属成员的 `updatedAt`，忙碌成员另附 `messageQueue` 摘要。可选的 `pendingWakeupAgentIds` 是整个运行的待唤醒名单，包含二级 Helper，与 `team.workspace_state` 取自运行时的同一份视图，没有视图时省略。不扫描工作区、模型目录和黑板。指挥不属于该工作区、已归档、已关闭或不再是指挥时返回 `ok: false`，读不到指挥会话时报错。 |
| `team.swarm_brief_decide` | 接收用户的 `confirm` 或 `cancel`。同时校验运行归属、黑板 `expectedVersion` 与 `briefVersion`，通过 `operationId` 处理重试。成功与重放回执均含权威 `boardStatus`。 |
| `team.workspace_badges`（订阅） | 每个宿主由 `WorkspaceBadgeHub` 共享一个上游，按工作区推送计数。`epoch`、`seq` 标识快照、增量和重置。最后一个订阅者退出时释放上游。 |
| `team.workspace_badges_snapshot` | 返回该宿主各工作区的计数快照和完整性标记，供客户端在游标不连续时恢复。 |
| `team.project_teams_list` | 服务端按 `workspaceId` 刷新宿主项目根目录，在 `.agents/teams/*.team.json` 下发现最多 64 个文件，返回文件标识、相对路径、摘要和校验状态。`probeModels` 可提交至多 128 项，`availableModels` 优先返回其中经核验的模型，再按排序去重补足至多 512 项。目录可用时 `availableModelsLoaded` 为 `true`，不可用时为 `false` 且列表为空。 |
| `team.project_team_preview` | 按 `fileId` 和 `expectedDigest` 复核文件身份与内容，`team` 过滤不可用模型提示并附警告，`rawTeam` 保留通过校验的原始提示供覆盖差异比对。预览和导出均按项目根目录限时刷新模型目录。导入预览与导出写入均按完整项目目录核验 `modelHint`，目录不可用时省略提示。 |
| `team.project_team_export` | 按 `presetId` 读取本机模板，使用共享的 `ProjectTeamSlugSchema` 校验 `slug` 并生成文件名。可选 `expectedContentDigest` 绑定本次安全 JSON 的 SHA-256，序列化后不匹配返回 `CONTENT_CHANGED`。默认通过 `O_EXCL \| O_NOFOLLOW` 独占新建目标，直接写入文件描述符并同步文件与父目录，重名返回 `FILE_EXISTS`。写入失败时只关闭文件描述符，目标可能保留部分内容。覆盖要求 `confirmOverwrite: true`、匹配的目标文件 `expectedDigest` 及可信宿主的原子条件替换能力，默认返回 `WRITE_UNSUPPORTED`，可复制安全 JSON。 |
| `team.planning_prepare` | 核验宿主、工作区、会话及模型目录版本，生成绑定 `requestId` 的候选模型键，高成本选项默认关闭。 |
| `team.planning_validate` | 用同一作用域内的规划会话校验提案结构、请求 ID、成员数和模型键，再向当前目录复核模型可用性。 |

**项目团队文件**使用严格的 `paseo-team-manager` v1 DTO，单文件最多 64 KiB、32 名成员。服务端拒绝路径越界、符号链接和未知字段。`commanderRules`、`systemPrompt`、权限与私有模型池均在外部格式之外。外部名称和职责描述只用于预览，导入时使用本地角色名称和指令。导入默认每角色一个槽位和自动模型，用户可显式选用目录已确认的 `modelHint`。确认导入后追加新模板。导出支持复制 JSON 和显式写文件，缺少安全写入能力的宿主返回 `WRITE_UNSUPPORTED`。

**AI 规划团队助手**复用用户选定的现有会话，插件零额外 API 计费。客户端生成受限提示词，用户可复制或插入输入框并自行发送。回复从时间线中按请求 ID 匹配或手动粘贴。服务端把模型回复当作不可信 JSON，限制为 32 KiB。用户复核成员和并发后才保存新模板。会话使用量按原提供商规则计算。

#### v0.13.0 忙碌成员的消息排队

- **调度规则**。指挥合并忙时指令，已有积压时不连发 `steer`。仅在目标作废或紧急止损时考虑中断，先核实桌面锁、外部任务与人类排队，确认能安全切向后再由指挥通过原生 `send_agent_prompt` 发送一次 `activeTurnBehavior: "interrupt"`。成员阶段汇报后同轮不再接长任务，需决策或可能改向时先结束本轮。插件只读取队列，不调用撤回、提升或中断操作，不新增 MCP 工具。
- **查询范围**。`server/agent-message-queue.ts` 要求团队模式生效、目标指挥有效。仅采样 `resolveSessionIdentity` 判定为 `team-member` 且父级为目标指挥、角色来自标签或元数据的未归档前台成员，状态限于 `running` 和 `initializing`。跳过仅标题匹配、身份冲突、未管理会话、下级指挥及其后代。A → B → C 中只有 B 能查询 C，直属成员可位于其他 worktree。
- **入口**。`team_get_roster` 在列出成员后补充摘要，`team.roster_call_detail` 命中历史时保留采样值，只有实时回退会重新核验指挥并按相同规则查询。`team.workspace_state` 只对显式有效的本地指挥查询，未提供 ID 时仅允许从本地工作区唯一推断。多指挥未指定目标时不查。`team.member_queues` 必须指明指挥，按相同规则核验。`listTeamAgents`、打开钩子、漂移扫描和模型更新均不读取队列。
- **时限与隔离**。从宿主插件 API 推导类型，运行时检测 `agents.ref(id)?.queue?.list`。按宿主 API 实例隔离、每实例最多 4 个受管理逻辑槽，单个底层请求悬挂超过 10 秒自动回收逻辑槽（因 SDK 底层 `queue.list` 不可物理取消）。派发前刷新成员并复核身份与状态，返回摘要前再次核验指挥和团队模式。成员刷新及队列读取的单次时限为 250 ms，整批 500 ms，不重试。并发请求按成员、指挥和本地 server ID 合并在途读取。取消或截止时停止派发。只共享投影结果，不缓存原始消息，队列异常不进入日志、名册、RPC 或历史，且不改变 `agentListError`、容量、同步计划或桌面锁保护。
- **脱敏契约**。`shared/message-queue.ts` 只输出六项。所有待投递消息计入 `queuedCount`，其中 `agent_message` 的发送者 ID 与直属指挥一致且双方 server ID 都存在时相同才计入 `commanderQueuedCount`，`user` 计入 `humanQueuedCount`。通知和变更更新仅计入总数。投递中的消息单列为 `dispatchingCount`。`held` 表示暂停，`oldestWaitMs` 为采样时刻与最早有效待投递时间之差，未来时间按零处理，无有效时间为 `null`。正文、附件、消息 ID、序号、发送者详情、URL 和提供方切换参数均丢弃。
- **兼容与显示**。`WorkspaceTeamAgent` 和 `RosterSnapshotAgent` 的可选字段 `messageQueue` 缺失表示未查询、不适用或旧数据，`null` 表示应查但宿主不支持、查询失败或超时。对象中 `queuedCount: 0` 表示确认没有待投递消息。无积压且未暂停时省略文本行。名册仅在有忙碌实例时追加一次引导，归档建议仍在末行。面板可用 `buildMessageQueueSignature` 区分三态并按分钟更新，`formatQueueWaitMinutes` 返回不带单位的分钟数、`<1` 或 `null`。`isQueueAttentionNeeded` 在暂停、指挥积压至少 2 条或最早等待至少 2 分钟时返回真。

#### v0.11.1 指挥自主重命名会话

`shared/session-title.ts` 优先尊重单会话的 `disabled: true`。没有有效记录时继承全局开关 `allowCommanderSessionRename`，首次改名确认后写入 `origin: "global"` 和标题基准。关闭全局开关立即停用全局授权，保留基准。单会话授权（`origin: "session"`）及 v0.11.0 无 `origin` 的记录继续有效。比较标题时去掉首尾空白，空白与无标题等价。

| 状态 | 判定与行为 |
| --- | --- |
| `disabled` | 单会话明确关闭，或全局开关关闭且无单会话授权。 |
| `active` | 继承全局授权且尚无基准，或授权有效且当前标题与基准一致。 |
| `paused_external` | 手动或其他外部改名导致标题与基准不符。工具拒绝覆盖，用户可重新授权接受当前标题，或直接撤权。 |

1. **授权与撤权**。RPC 严格校验输入，按指挥 ID 串行写入。设置就绪后核实活跃的顶层或下级指挥。开启或恢复时，先用 `isSessionTitleTeamEnabled` 校验团队模式，工作区显式禁用时拒绝授权。探测同宿主 CLI 后复查设置，保存当前标题作为基准，标题本身不变。全局改名开启时记录来源为 `global`，关闭时为 `session`。撤权跳过团队模式和 CLI 检查，全局改名开启时写入 `disabled: true` 防止重新继承，关闭时将授权键置为 `null`。写入后仅对再次确认为空闲的活跃指挥调用 `reload()`。未重载时返回 `reloadRequired: true`，保留已写入的授权变更。
2. **工具范围**。只为已授权、团队模式生效且 CLI 可用的前台交互式顶层或下级指挥提供 `team_rename_session`。调用时机写在工具描述中，Commander 的 `appendSystemPrompt` 增量为 0 字节。工具只接受 `{ title }`，从调用上下文取得目标会话。标题规范化为单行，拒绝空值、角色前缀、非法控制字符及超过 200 个 UTF-16 码元的标题。每轮最多成功改名一次。
3. **宿主校验与回读**。`server/session-title.ts` 用 SDK 的 `execCommand` 分参数调用 CLI，关闭 shell。先用 `daemon status` 核对 `serverId` 和守护进程可用性，探测限时 5 秒，按 Paseo home 与宿主缓存成功结果 60 秒、失败结果 15 秒。工具在探测前后核实运行中的指挥、授权和标题，使用相同的 `--home` 执行一次 `agent update --name`，限时 8 秒，不自动重试。回读确认新标题后才更新基准。CLI 无原子条件写入，最后一次检查与实际改名之间仍可能发生并发编辑。

#### v0.8.1 按宿主机平台分配 QA 通道

`shared/freefall-qa.ts` 的 `detectHostPlatform()` 在运行时读取宿主机的 `process.platform`，由 `normalizeHostPlatform` 仅保留 `darwin`、`win32`、`linux`。其他值和缺少该属性的 Web、React Native 客户端均回退到 `other`。会话打开、名册和已连接的设置预览通过 `describeHostQaLanes(hostPlatform)` 获取同一套工具说明和计分通道。平台由宿主确定，预览请求不携带平台选项。

`resolveQaExecutionLane(kind, hostPlatform)` 区分平台支持和桌面互斥。派发前先检查 `supported`，再核实工具与权限。平台不支持时返回 `runner: null` 和 `fallbackAdvice`，保留原通道的锁标志。指挥按 `team_get_roster` 的实时槽位并行安排任务，例如同时测 Web、直连模拟器和共享桌面。

| 通道 | macOS | Windows | Linux | 同机桌面锁 |
| --- | --- | --- | --- | --- |
| `web-browser` | `bsk` 或 Playwright | 同左 | 同左 | 不占用 |
| `desktop-gui` | Freefall MCP | UIA（WinAppDriver、FlaUI、pywinauto）或已安装的桌面 MCP | AT-SPI、X11、Wayland 或已安装的桌面 MCP | 共享桌面独占 |
| `macos-desktop-freefall` | Freefall MCP | 不支持，改用 Windows 桌面工具 | 不支持，改用 Linux 桌面工具 | 独占 |
| `ios-simulator-native` | `xcrun simctl` 配合 XCUITest、Maestro 或 Appium | 不支持 | 不支持 | 不占用 |
| `ios-simulator-freefall` | Freefall MCP 视觉操作 | 不支持 | 不支持 | 桌面 QA 顺延切换目标或 FIFO 排队 |
| `android-emulator-freefall` | Freefall MCP 视觉操作 | 不支持 | 不支持 | 同时独占桌面和设备 |
| `android-emulator-native` | `adb`、UI Automator、Maestro 或 Appium | 同左 | 同左 | 不占用 |
| `unit-api` | 本地测试工具 | 同左 | 同左 | 不占用 |

未知平台先确认宿主机可用的桌面工具。Windows、Linux 和未知平台均不得在本机调度 macOS 专属 Freefall 或 iOS 模拟器。需要 iOS 时可转到获授权的远程 Mac，测试范围允许时也可另测 Android。汇总时按平台分别列出桌面自动化、独立浏览器、实际模拟器和模拟测试的证据与得分。

`desktopQA.maxDesktopConcurrency` 固定为 `1`。同一共享桌面的操作必须持锁串行，剩余角色槽位不能绕过互斥。Linux 的独立 Xvfb 会话仅在测试目标确实隔离时可并行，通用 `desktop-gui` 通道仍按共享桌面处理。Windows 和 Linux 用现有的本机工具执行，遵守申请、续约、接管冻结和释放协议。缺工具或权限就报告阻塞。以下 AX、Explore 与 Luna 步骤仅适用于 macOS Freefall。

**配置及开销**。宿主默认关闭。每次 `contribute()` 最多创建一个协调器。只有设置缓存 `getStatus() === "ready"` 且团队及桌面开关同时生效，才惰性创建协调器、存储对象和工具。初始关闭时无桌面定时器、文件访问、名册增量或提示词变化。缓存进入 `invalid`、关闭或桌面配置变化时重置队列、撤销租约、取消在途批次。普通团队功能可继续使用最近的有效快照。

| `desktopQA` 字段 | 默认值与约束 |
| --- | --- |
| `enabled`、`strategy` | `false`、`hybrid`，另可选 `fast`、`explore` |
| `mode`、`maxDesktopConcurrency` | 固定 `background`、`1` |
| `preferPrivateMode`、`preferAccessibility` | 均为 `true`。关闭偏好也不能跳过隔离预检 |
| `batchActions`、`planOnce`、`reuseWorkflows` | 默认均开启，控制批量操作、一次规划偏好和持久化复用 |
| `settleMs`、`adaptiveWait` | `350`（0–2000）和 `true` |
| `framePollMs`、`frameTimeoutMs` | `80`（50–100）和 `3000`（500–30000），超时必须大于稳定期 |
| `maxStepRetries`、`batchVerification` | `1`（可为 0）和 `true`，Fast 始终要求 Luna 核验 |
| `planner`、`decider`、`performanceReport` | 模型默认 `inherit`，默认开启分段指标 |
| `requireOutcomeCheck`、`requireVisualVerification`、`allowLocalRecovery` | 默认均开启。关闭恢复后不自动重定位，计分始终要求独立证据 |

v0.16.0 保持 settings v9。持久化 `desktopQA` 沿用 v0.9.0 严格结构和两个 `inherit` 占位值。可选顶层 `desktopQAOptions` 单独保存两个模型标识和三个扩展开关。读取时提升内联扩展，顶层显式值优先。预览、名册及会话提示词读取合并策略。禁止保存密钥。

管理 RPC `team.desktop_qa_status` 关闭时直接返回 `{ enabled: false }`。开启后惰性创建协调器，按短 TTL 合并健康检查。响应经 `DesktopQaStatusOutputSchema` 白名单投影，仅含健康摘要、匿名占用与聚合指标，排除凭据、截图、日志、原始任务与租约令牌。

可选顶层 `desktopQADeciderPolicy` 保存备用开关、顺序、授权名单、最多一次重试和诊断偏好。默认关闭备用，名单为空。嵌套 decider 读取时拆为策略和扩展项。上述字段均排除在团队与成员同步指纹之外。备用只在首次 `freefall_run_task` 之前判断，必须满足用户启用、供应商在明确授权名单内、存在本地配置、Freefall 允许、服务健康可用。当前公开接口只能确认当前配置的接收方，其余授权依赖可信适配器。

**兼容矩阵**

| Freefall 版本 | 服务端处理 |
| --- | --- |
| v0.3.1 | 沿用九项公开工具，支持后台启动、停止备注、脱敏输入和安全确认 |
| v0.3.0 | 同样按任务状态及 outcome 判定，新版诊断信号允许缺失 |
| v0.2.0 | 仅五字段终态查询进入兼容核验，初次提交回包不能推断版本 |

**健康与熔断**。状态查询指定 `detailVersion: 2` 时附加版本、诊断时间、授权状态、模型健康、执行能力分层、目标阶段、画面和计数。新版安装身份写入 v3 目录的健康基线。升级、进程重启、端口变化触发代次变化，失效旧路由、帧、窗口、批次和任务绑定。在途任务转人工核对，禁止自动重提。`team.desktop_qa_refresh` 的 `diagnostics` 仅读本地证据，`model_recheck` 由用户显式触发。关闭时两者均直接短路。

同一 daemon 按 planner / decider、供应商、模型和授权代次共享健康状态，释放租约保留熔断记录。明确上游 `credit_balance_exhausted` 或 `insufficient_quota` 优先于 429，立即熔断。普通限流遵守 Retry-After，否则从 1 秒开始指数退避并加抖动，上限 30 秒。认证失败停止重试，控制链路报错保留 unknown。手动重检仅允许随后一个持锁、目标已验证的 QA 执行一次只读判断，等待时返回 `pending_authorized_check`。仅匹配身份的真实远程 Answer 可解除该服务熔断。公开 MCP 无独立规划模型探针。普通刷新、重启和本地回退均保留已确认的远程额度状态。

**派发与互斥**。指挥调用 `team_get_roster` 获取 `desktopQaDispatch` 和 `desktopQa`。摘要包含 `hostPlatform`、`state`、`queueLength`、`ownedByCurrentTeam`、`occupiedByOtherWorkspace`、`strategy`、`settleMs`、`reuseWorkflows`、`axAdapterAvailable`、分层执行能力、`executionPath` 和 `modelHealth`，不暴露其他团队身份、租约或路径。实时回退快照缺少协调器，仅展示平台与策略，标注占用未知，不生成派发计划。时间线通过 `markdownText` 保留平台说明。按实时 `availableSlots` 复用匹配的空闲 QA 或只新建一名，桌面忙时原 QA 排队。满槽或容量未知则等待。同一目标和授权的整条业务流不可按检查点拆分。

`team_desktop_qa_lock` 对外提供单个严格对象，内部按 15 个 action 判别并检查额外字段。敏感操作始终刷新操作者及直接父级，要求可信角色、父级活跃且为团队模式已启用的合法指挥。标题回退仅恢复提示词，撤权不阻断释放或清理。无效输入最多回显五个脱敏路径和简短错误。协调器只约束本插件实例内配合协议的会话。用户、其他进程与其他实例仍能影响桌面，持有租约也要独立确认空闲。

1. **租约**。`acquire` 按跨工作区 FIFO 非阻塞申请。`status` 返回等待位置与 `retryAfterMs` 或持有者的随机令牌和递增代数。票据 10 分钟无活动失效，租约 120 秒，每 30 秒 `renew`。持有时每 15 秒检查活跃性，刷新上限 1 秒，异步完成后重新比较代数。空闲停止定时器。`QaResourceLock` 在同一宿主协调桌面和设备。直连用 `device_acquire` / `device_release`，桌面驱动模拟器用 `acquire` 同传 `channel` 与明确的 `deviceId` 原子申请两把锁。异常回收后须确认空闲，设备处于 recovering 时以 `idleConfirmed` 显式恢复。
2. **发现与预检**。先查 `freefall_tasks` 排除活动任务与未知命令，再用 `freefall_observe` 核对 Private mode、后台模式、目标应用、页面、合成标记和权限。通过 Freefall 观察网页时须使用独立浏览器且只打开一个已选中目标标签。空帧、整屏隐私、错误或无关目标、Freefall 未运行、用户接管均阻塞。`prepare_plan` 接收场景、预检、`discovery.routes[]` 和可选 `workflowTarget` 或 `semanticPlan`。直连、Magpie 及 `run_code` 的明确同名工具按 `routeId + sessionIdentity` 分组。旧的无会话列表按传输方式隔离。无法拼凑不同组的工具。服务端按 QA 身份和当前轮次读取 Paseo canonical 时间线，固定 epoch、路由和序号。仅接受可核对的官方调用和结果，拒绝以 `run_code` 输出或 Agent 自报记录作证。Freefall 运行、客户端连接、后台模式、非 dry-run、权限和 Private 目标均须核实，麦克风及语音快捷键仅告警。
3. **选择策略**。`shared/freefall-strategy.ts` 要求 Explore 具备 tasks、observe、run_task、task_status、decide、stop。Fast 需要 tasks、observe、act、decide、有效语义计划与可信 AX 证明。Hybrid 还需已验证的同范围流程命中。官方 Freefall v0.3.1、v0.3.0 和 v0.2.0 均未提供可信同会话 AX 表，默认 `unavailableFreefallAxAdapter` 返回 `ax-table-unavailable`。无可靠表、禁用批量或流程失效时，安全可用则降级 Explore，否则阻塞。服务端扩展 `FreefallAxAdapter` 的 `probe`、`snapshot`、`resolve`、`executeBoundBatch`、`waitForState` 仅供可信实现注入，Agent 无法通过参数声明证明或注册新 MCP 工具。`MacAccessibilityReader` 只读目标 AX 语义，不将外部编号当成官方 `#N`。像素批次要求可信执行器提供同帧实际捕获区域与 JPEG 尺寸，且目标进程、窗口、可见性和遮挡检查全部通过，才由 `resolveSafeJpegTarget` 和 `compileSafeActBatch` 生成动作。
4. **Explore**。`prepare_submit` 先消耗许可，按原样传递 `freefallRunTaskParams` 一次，`bind_task` 核对官方输入输出并绑定不透明十进制 ID。仅可无损转换的 ID 能传给整数 MCP 接口。`inherit` 默认省略 decider。Gemini 配置缺失时可沿用健康的运行后端，未授权的切换会阻塞。Freefall 外发授权按完整配置名匹配，其他授权需可信宿主适配器提供。若提交失败且无任务 ID，调用 `sync_task` 解析同轮原始回执并核实现场。按 2、3、5、8、10 秒退避，之后每 10 秒查询状态并 `sync_task`。初始无 outcome 不代表旧版。v0.3.0 的 queued、active 等待，done + completed 待核验，needs_input 保留人工介入且严禁编造，stopped 不计成功。仅五字段终态查询可走 v0.2.0 兼容核验。未知组合、断连或 unknown task 进入 reconciliation-required，先核实现场，禁止自动重提。
5. **Fast**。`prepare_batch` 按当前应用、进程、窗口、会话、表 ID 和帧解析唯一且启用的语义控件。官方表路径生成 type、press、focus，可信像素路径还可执行 scroll。输入参数只在本批使用，直接输入可省略无副作用的同控件聚焦。按 `endsBatch` 切分，下一批重新解析表。先进入 `batch-reserved`、`batch-unknown`，再由适配器复核表和租约后执行。调用方只拿到批次 ID 与步骤 ID。`record_batch` 使用适配器实际返回的数组逐条标识已执行、未执行或未知，按实际命令逐行校验前后缀。拒绝、未确认、中断、模拟执行及 Private Drive 保护错误均暂停，禁止自动批准、重发或切 Drive 绕过。过期控件仅允许安全且未执行的步骤重定位一次，耗尽预算后仅允许剩余步骤降级，未知副作用直接阻塞。成功批次进入 `settling`，单调时钟检查预期语义变化和目标有效性，结构再次变化重置稳定窗口，相同内容心跳不重置稳定期，也无法独立证明预期变化。稳定后进入 `next-batch`，超时保留进度并限制恢复。
6. **核验**。结束后先用 `prepare_verification` 取得短期单次许可，再观察新帧，将计划返回的正向断言和 `unexpected_error` 一次提交 `freefall_decide`，不传单次 decider，再观察一帧。`verify` 和 `release.report` 统一向 `evaluateDesktopQaReport` 注入服务端 runState 和同轮官方 Answer。画面仅在内存计算摘要，同内容帧号增长可接受。local 降级无法通过独立视觉核验。Luna 正向概率至少 0.9，负向至多 0.1。缺答、置信度不足、内容漂移或画面与控件冲突均不能通过。中间检查点接受单独帧、任务记录或应用事件，终态仅接受最终新帧。禁止仅凭 done 或 ok 通过。Fast、预检阻塞和响应未知可带 `taskId: null`。报告按 passed、failed、blocked、unverified 分类，汇总时分别列出原生 Freefall、独立浏览器、iOS/Android 模拟器及模拟测试的得分与证据。执行通道与桌面计分键独立，`DesktopQaScenarioSchema` 和 `evaluateDesktopQaReport` 继续使用 `native-freefall`、`isolated-browser`、`simulated` 三个键。
7. **取消与收尾**。`check_stop` 校验会话、轮次、令牌、场景和代数，任务列表须在绑定后取得且不超过 10 秒。仅唯一匹配的已绑定活动任务、无未知命令且未接管时允许 `freefall_stop`。接管立即冻结输入、重试、停止和抢焦点。所有退出路径均须 `release`，仅清理本次资源，安全时恢复模式与焦点。轮次结束、关闭、归档、过期及卸载回收租约和队列，在途批次撤销。本轮已发出的许可不能靠释放再申请重放。异常失联进入 recovering 或 waiting-external，下一位须预检。卸载执行 `dispose()` 并等待写队列排空。

**目标与执行**。`prepare_plan` 可显式申请 `launchIfNeeded`。验证 Private、后台模式、目标身份、空闲和授权后，仅目标确实未运行时允许一条独立 open。已运行跳过启动。按 `checking → launching → waiting-window → waiting-page → ready` 在 5,000 ms 内重检，输入依赖当前 PID、启动时间、窗口、页面和合成标记。禁止抢前台。切窗、焦点改变和滚动均结束批次，实例漂移或绑定失效立即停止。语义可发现、官方表可执行、像素可执行和 Fast 可执行分别记录。`axAdapterAvailable` 仅表示官方表可用。`executionPath` 取 `official-table`、`verified-pixel`、`explore` 或 `blocked`。官方 MCP 缺少可信同会话捕获几何和原子提交适配器时，不能仅凭 AX 语义进入像素路径。

**止损与确认**。进度记录使用目标语义、参数引用、前后业务状态和预期变化，忽略动画和帧号。重复输入、绘制、启动、已完成步骤或连续三轮全拒绝触发止损。官方停止备注进入受限原因码。滚动按目标 AX 位置和边界证据区分 scrolled、at_end、wrong_target、not_scrollable、failed，证据不足时 certainty 为 unknown，最多一次重定位。遇重复发送、重复消息、登录凭据、签署、支付、敏感字段或其他高风险确认，进入 `paused-confirmation`，保留等待原因和已验证的非敏感检查点。仅跟踪原任务，拒绝即停。黑色区域和图像占位符不足以推断权限失败或崩溃，保留密码管理器隐私遮蔽。

**验收结果**。兼容原有 status、taskOutcome、executionResult、verificationResult、intervention，另给出受限 rawTaskEvidence、executionConfirmed、reasonCode 和十态 resultStatus。活动任务结果为 null。通过和失败分别为 `passed`、`failed`。待输入或 unknown task 为 `needs_user_input`，后者标记 `reconciliation-required` 并清除执行确认。权限、额度、确认为 `blocked_by_permission`、`blocked_by_quota`、`blocked_by_confirmation`。已确认执行完成但缺远程视觉证据、核验额度耗尽、本地降级或关键断言被遮蔽时为 `execution_completed_unverified`。无进展、目标丢失、取消为 `stopped_no_progress`、`target_unavailable`、`cancelled`。模拟及 dry-run 排除在真实通过数外。

**语义流程**。`shared/freefall-workflow.ts` 对流程、步骤和定位器逐层白名单校验，只允许语义键、UI 标签、参数引用、预期状态和统计，排除原始任务字段、坐标、临时编号、截图和凭证。以工作区和授权域派生作用域摘要，再匹配通道、应用标识、版本、页面签名、流程 ID 和版本。页面局部变化只使受影响步骤及显式依赖失效，保留已核验前缀及无关步骤，应用版本变化需重新验证。Explore 必须有完整有序步骤证据并通过终态核验才可入库。`WorkflowStore` 使用服务端确定的 `<paseoHome>/plugin-data/paseo-team-manager/v3/workflows.v1.json`，默认取 `PASEO_HOME` 或 `~/.paseo`。串行队列、同目录临时文件、0600 权限和原子重命名，最多 100 条。v1/v2 只读回退，按 `normalizeWorkflowV3` 将 `parameterRef` 转为 `valueRef`，冲突拒绝。输入值仅在当次按引用解析，敏感参数限可信提供者。`[typed N chars: kind]` 等占位符触发缺参处理。损坏时视为未命中。禁用桌面或复用时零流程文件读写。

**性能指标**。每项记录值与来源 plugin、executor、freefall 或 unavailable。总耗时、排队、外层规划次数、Freefall 内部规划轮次、MCP 调用、批次数、首响应、首动作、Luna 决策、稳定等待、风险检查超时、降级和重试次数、请求与实际策略及降级原因独立记录。稳定等待、决策请求及风险检查超时独立累加，记录外层规划、连续无进展、可观测确认、限流和额度次数。核心指标区分调度、内部任务、操作至可见、操作至核验与总耗时。各段独立测量，重叠阶段不相加。同批共享的 `latency_ms` 只计一次。无法观测时值为 null，不按题数、帧数或耗时推算内部规划轮次。

**验收与离线回滚**。运行 `npm run typecheck`、`npm test`、`git diff --check`。`server/__tests__/freefall-v031-acceptance.test.ts` 模拟回放 16 项新版场景，另保留 `server/__tests__/freefall-v030-acceptance.test.ts` 的历史回归。真机验证另需隔离目标。回滚前安全结束任务、确认空闲、停止宿主并备份原始设置。

从 v0.21.2 离线回滚到 v0.20 时，先停宿主并成套备份。使用 `server/swarm-snapshot-compat.ts` 的 `preflightSwarmRootV021ToV020` 逐个检查已解析快照。私有状态超过 128 KiB、`wakeAttempts` 超过 32 条、含 `stagedDeadlineMs` 或任一计划回执、摘要超过 12 个任务均会阻断降级。冻结中的投递、未结算派发作业和未过期预留分别返回 `UNSETTLED_DELIVERY`、`UNSETTLED_DISPATCH`、`UNSETTLED_RESERVATION`。

v0.21.1 新增两项预检。

- `UNSETTLED_PARENT_ALERTS` 表示仍有未结算父级告警、未消费的 `frozenOverflowCount` 或非空的 `parentAlertOverflows`。
- `V0211_PRIVATE_FIELDS` 覆盖 4 个私有扩展数组 `parentAlerts`、`parentAlertOverflows`、`parentAlertDedupKeys`、`capacityDeferrals`，以及待送通知或关键告警中显式保存的 `peerWakeRequired`。写入时在计算私有预算前逐项省略这 4 个数组中的空数组。已存的空数组（包括 `parentAlertOverflows: []`）和结算后保留的去重摘要仍会阻断回滚。

检查失败时在 v0.21.2 结算并等待快照退役后复检，或恢复配套旧备份。全部通过后用 `shared/settings.ts` 的 `downgradeTeamSettingsV021ToV020` 离线移除 `swarmMode.dispatchStyle`，校验并替换设置，版本仍为 9。

从 v0.20.0 离线回滚到 v0.19.x 时，停止宿主并成套备份设置与 Swarm 数据。在 v0.20.0 中对裸设置或 `{ version: 9, values }` 副本调用 `shared/settings.ts` 导出的 `downgradeTeamSettingsV020ToV019`。函数幂等地移除 `swarmMode.enforceSwarmDispatch`，保留版本 9、激活窗口、`autoDispatch`、`peerWake` 与 `fixedExpiresAt`。校验后离线替换设置，沿用已有 v1 运行快照启动目标版本。恢复时还原原版本和配套备份。

从 v0.19.x 离线回滚到 v0.18.x 前，先在新版中结清所有派发、待送通知、手动绑定、退回工作树和运行。停止宿主，成套备份设置、`swarm-v1/` 与同级完整性目录 `swarm-v1.claims-v1/`。使用新版 `downgradeTeamSettingsV019ToV018` 投影裸设置或 v9 envelope，移除 `autoDispatch`、`peerWake`、`fixedExpiresAt` 并保留当前窗口的时间戳。按文件执行 `downgradeSwarmRootV019ToV018`，仅允许 `completed`。新版快照仍有待处理的父级告警、未消费的冻结计数或非空的 `parentAlertOverflows` 时返回 `PENDING_PARENT_ALERTS`。遇到此项、`draining`、活跃运行、结果未知或其他未结算记录时保留原始文件，按 `issues` 回写入该快照的版本处理。验证通过的投影保留 v1、原事件序号和已冻结接收者，移除私有扩展以及消息和事件中的 `toTaskId`，将 `blocker` 转为 `finding`，淘汰至最后一条 `peer_wake`。所有快照通过旧版严格 Schema 后离线整体替换并启动目标版本。需恢复时停机还原原版本和整套备份。

从 v0.17.0 离线回滚到 v0.16.x 时，如有 Swarm 运行，先由 Root 用 `complete_run` 结束。停止宿主并备份后，按 README 在 v0.17.0 代码目录对设置值或 `{ version: 9, values }` 运行 `shared/swarm-mode.ts` 中的 `downgradeTeamSettingsV017ToV016`。核对结果只移除了 `swarmMode.maxDepth`，保留版本 9、激活窗口和提供商设置，再离线恢复投影并启动目标版本。

继续降级到 v0.15.0 时，对 v0.16.x 投影运行 `downgradeTeamSettingsV016ToV015`。函数移除 `swarmMode.providers` 和 `swarmMode.providerPolicy`，原有激活窗口在 v0.15.0 下覆盖全部提供商。

继续降级到 v0.14.0 时，按 README 运行 `downgradeTeamSettingsV015ToV014`。函数移除 `swarmMode`，把所有预设中超过 6 的角色并行上限截为 6，保留设置版本 9。降至 v0.13.0 时在此基础上运行 `downgradeTeamSettingsV014ToV013` 移除 `desktopQADeciderPolicy`。更早版本可运行 `downgradeTeamSettingsV010ToV090` 保留 v9、剥离扩展并校验严格对象，或运行 `downgradeTeamSettingsV9ToV8` 移除两套桌面字段并降至 v8。两者都保留开关镜像。离线恢复投影后再启动对应版本。保留独立 v3 目录，v0.13.0 使用原 v2 缓存。

**批量维护**。`team.reload_idle_sessions` 与批量归档共用默认 6 个并发任务，每次 refresh、reload、archive 最多等 6000 ms。刷新后再次确认身份、状态和归档条件。超时计入失败、释放定时器且不自动重试，宿主已接收的操作仍可能稍后完成。

#### v0.3.0 子智能体同步

- `in-sync` 表示现有会话与池内对应模型的思考等级及可比较的目标特性一致。
- `update-in-place` 为可同步的实例返回原生 `update_agent` 参数。指挥仅同步有差异的模型、思考等级和特性，保留会话上下文和当前权限模式。
- `replace-provider` 为可同步的实例返回原生 `create_agent` 参数。没有匹配会话可复用时，指挥只按实际任务需求新建替代会话、交接摘要，接管后归档旧会话，避免逐个克隆。服务端 `planWorkspaceAgentSync` 统一提供给名册、更新工具和面板的交接说明。
- 两个团队工具均保留忙碌实例的偏移状态与目标，标明待本轮完成后再同步。`running` 和 `initializing` 的可执行更新及替代参数均为空。
- `unresolved` 表示当前角色缺少可用目标，包括目录未就绪时的裸提供方。创建模板提示先通过 `list_providers` / `list_models` 选定模型。
- 模型不在池内时，优先向同提供方的首个候选原地同步。跨提供方替代使用池首选，替代参数省略 `modeId`。

更新工具的输入仅允许模型、提供方、思考等级、特性和重置选项。会话覆盖按精确的提供方与模型槽位继承缺省值，池外模型与 Auto 由 Paseo 处理权限。若宿主要求显式权限模式，由用户为目标提供方选择。目标配置省略的受控特性在现值偏离默认时恢复，默认值来自目标模型的目录控件。

#### v0.3.1 设置变更与派发前同步

- 新会话覆盖记录基础成员的模型配置指纹。设置页修改或恢复默认后，当前基础配置指纹与记录不符的覆盖从生效预设中剔除。v0.3.0 中没有指纹的旧覆盖继续有效，直到重置或重新写入。
- 生效的会话覆盖把该角色锁定为单模型。清除覆盖后恢复完整模型池，候选配置与顺位参与有序模型池的指纹。
- 指挥每次派发前通过 `team_get_roster` 获取修改后的设置和同步计划。指挥打开或恢复时，钩子以最多 1 秒的预算读取其存活子智能体，只将非忙碌实例的偏移计划写入当次打开的指令。查询期间若运行时配置再次变化，指挥使用实时名册重新取得计划。
- Paseo 的 `reload()` 能取消运行轮次。空闲检查和重载之间也可能开始新轮次。静默重载需要宿主提供原子的空闲检查与重载能力，现有会话通过每次派发前的实时查询获取更新。

#### 子智能体归档（v0.9.0 起）

- **v0.17.0 两阶段归档**。四层保护覆盖下级指挥、身份冲突、待确认的历史无标记团队会话及受保护后代的祖先。候选筛选同时取桌面锁持有者与等待者、Swarm 活跃任务负责人、预留关联会话、待唤醒会话和 Watchdog 引用会话的并集作为保护集。未合入的 worktree 继续保留。`selectSwarmManagedArchivePlan` 优先选择符合条件的 Helper 叶节点（默认每角色保留 0 个热实例）。重新扫描宿主确认子会话已归档后，才可将对应 Lead 纳入直属成员筛选。

- **触发与回收**。设置有效且全局团队模式和自动归档均开启时，`agent.open.before` 在任一合法指挥启用团队模式后异步调度，使用打开请求避免恢复期间列表仍显示 `closed`。非后台子智能体的 `agent.turn.after` 先结束改名令牌与 QA 轮次，再按缓存身份判断。缓存缺失最多等 500 毫秒刷新。仅确认是直属成员或无管理子会话时才按父 ID 调度。每位指挥最多一个在途任务，完成后冷却 30 秒。钩子不等待清理结果。设置失效、关闭自动清理、同步配置变化或卸载会取消待执行的归档并清理计时器。修改单个指挥的团队模式会取消该指挥的在途自动清理。
- **范围**。手动 RPC 与自动任务共用 `server/tools.ts` 的分页扫描器。每页 200 条，按 ID 去重，跳过已归档会话。后台会话仅用于保护父链。全宿主机扫描按 `paseo.parent-agent-id` 分组，父会话已关闭或缺失仍可手动处理 `closed` 子会话。仅对启用团队模式的活跃指挥按其预设、会话覆盖和提供方目录计算空闲实例的同步状态。
- **归档防线**。Paseo 0.22.1 会递归归档同工作区无打开标签页的后代，跨工作区或有打开标签页的后代会解除归属。自动、手动清理和名册建议均只选择叶节点。索引逐条标记所有未归档会话的父节点，覆盖每层祖先。选择器优先跳过 `protectedFromParentArchive` 或 `hasLiveChildren`。定向清理和全量清理都保留下级指挥、身份冲突与待确认历史会话。归档与模式切换共用目标 ID 写队列，在队列内复核身份、归属、状态、快照、取消和 QA 锁，并再次分页确认没有存活直属子会话。查询失败时跳过该候选。
- **判定**。`shared/subagent-hygiene.ts` 的 `selectSubagentsToArchive` 保护 `running`、`initializing`、`error`、桌面锁持有者和 FIFO 等待者。自动模式在筛选和执行归档前均保留活跃工人池仍需要的空闲休眠工人。其他 `closed` 会话享有 5 分钟宽限，按 `updatedAt` 计时，缺失或无效按旧记录处理。手动模式立即纳入，包括无角色的临时会话。仅归档会话，不删除 Git worktree 文件。
- **复用顺序**。外部工作区的 `idle` 以及缺少角色标签和元数据的 `idle` 均保留。其余按小写角色分组，依次优先 `in-sync` 或无同步信息、`update-in-place`、`replace-provider` 或 `unresolved`。同级按更新时间降序、ID 升序排列。每组保留首个，旧提供方被更高优先级实例取代时标记 `superseded-provider`，其余多余副本标记 `surplus-idle`。
- **执行与计数**。读完所有页才执行，最多 6 个并发归档。每条调用 `ref.archive()` 前重查锁与可用的 `ref.refresh()` 快照，刷新失败或无快照时跳过。没有刷新接口时跳过。刷新与归档之间仍存在竞态。返回 `archivedCount`、`keptWarmCount`、`skippedBusyCount`、`skippedWorktreeCount` 和 `failedCount`。分页失败时各计数为零。单条失败继续处理其余候选，`ok` 为 `false` 并由 `error` 返回首条格式化错误，成功时为 `null`。
- **名册与客户端**。`team_get_roster` 复用一次含 `closed` 的扫描，结构化名册和容量仍只含存活的团队子会话。按手动策略得到候选时，文本末行提示总数及前 8 个 ID 和原因。第二阶段由设置页接入自动开关和全宿主机操作，团队面板仅在明确指挥 ID 时发起单指挥请求，避免空对象扩大范围。

#### v0.8.2 一键重载全部空闲会话

- `registerTeamRpcs` 将请求交给 `handleReloadIdleSessions`。沿用 `listAgents` 分页并按会话 ID 去重，限前台、未归档的 `idle`、`running` 和 `initializing` 会话。全部页面读取成功后才开始重载。任何一页查询失败均返回 `ok: false`、三个零计数和格式化错误。
- 服务端逐个处理空闲候选，在每次 `reload()` 前调用可用的 `refresh()`。新快照显示已归档、转入后台或不再空闲时跳过。列表和复核中发现的 `running`、`initializing` 均计入 `skippedRunningCount`。缺少刷新接口、刷新请求被拒绝或未返回快照时沿用列表状态。复核与重载之间仍有竞态，设置页应由用户主动触发，等待期间禁用重复点击。
- `reloadedCount` 统计成功次数。单个会话失败时递增 `failedCount` 并继续，仅保留首条经 `formatToolCallErrorText` 格式化的 `error`。扫描成功且无重载失败时返回 `ok: true` 和 `error: null`，包括没有空闲候选的情况。

#### 团队与 Swarm 工具时间线（v0.22.3）

- 客户端通过 `addTimelineTransformer` 识别 `team_swarm_board`、`team_swarm_plan`、`team_rename_session`、`team_update_member_model` 和 `team_desktop_qa_lock`，并通过 `addTimelineRenderer` 渲染可展开的紧凑单行。折叠行显示本地化工具名，摘要覆盖各工具支持的动作、裁决、状态和报错，展开后可查看调用详情。摘要和详情支持英文与简体中文。
- v0.22.4 与 Paseo 原生思考和命令执行行对齐。紧凑行的左缘放置一个 12 px 图标，图标与文字相隔 10 px，文字从左缘后 22 px 起排。折叠行正文使用宿主主题的基础字号。

#### 名册调用时间线详情（v0.3.4 起）

- v0.17.0 在 `roster-timeline` v1 的快照中增加可选 `swarmProgress`，包含运行 ID、修订号、状态、Lead 与 Helper 数、任务状态计数、预留数、告警与错误数及瓶颈原因。旧快照可继续按原结构渲染。
- 客户端通过 `addTimelineTransformer` 识别 `team_get_roster` 并生成版本为 `1` 的 `team-roster-call` 条目，再由 `addTimelineRenderer` 渲染可展开卡片。`shared/roster-timeline.ts` 统一解析提供方返回的结构化快照与 Markdown 文本。
- v0.5.7 的 `team_get_roster` 在 `structuredContent` 中用 `presetId` 和 `presetName` 标识预设，成员只返回一份 `members`，省去整份预设和重复的 `resolvedMembers`。时间线仍能读取历史结果的 `preset.name` 和 `resolvedMembers`。默认七角色、空目录、Antigravity 调用方、无子会话的样例中，结构化结果经 `JSON.stringify` 后从 13,242 字符降至 5,595 字符（减少 57.75%）。`team_update_member_model`、`team.workspace_state` 和 `team.preview_prompt` 保留各自的 `resolvedMembers`。
- v0.5.0 保持时间线版本 `1`。旧快照的 `maxConcurrency` 缺省为 `1`，`runningCount`、`idleCount`、`availableSlots` 缺省为 `0`，`agentWorkspaceId`、`cwd` 和 `isExternalWorktree` 缺省为 `null`、`null` 和 `false`。实时快照写入实际统计值与位置。
- 工具记录调用起止时间与快照。`team.roster_call_detail` 按会话及时间匹配历史记录。每条快照只能绑定一个调用 ID。无可靠匹配时刷新当前会话，返回标记为 `live-fallback` 的实时快照。
- 历史为有界内存缓存，最多保留 100 个会话，每个会话最多 20 条快照与 50 个调用绑定，按最近使用淘汰。插件清理时释放缓存，无额外磁盘持久化。

#### v0.5.3 Lazy MCP 名册兼容

- 名册卡片的共享入口 `resolveRosterToolCall` 保留直接调用处理，并识别 Oh My Pi 的 `paseo / team_get_roster`。Antigravity CLI 等宿主的 `call_mcp_tool` 支持两种形态：`shell` 从 `MCP Tool <name>` 取名，`unknown` 从结构化输入读取工具名和可选 server，仅接受 Paseo server。客户端接入时使用解析出的 `toolName` 与 `output`，时间线版本仍为 `1`。
- `extractEmbeddedRosterOutput` 对 JSON 字符串沿用对象输出的 `structuredContent`、`details`、直接快照及 `content` / `text` 提取规则。无法提取快照或文本时保留原始字符串。
- 指挥提示词要求按当前宿主的 MCP 方式调用，延迟加载时用 `call_mcp_tool(ServerName="paseo", ...)`，不臆造 `mcp_paseo_*` 工具名。与 Better Paseo 共存时可在其 `passThroughTools` 中放行 `team_get_roster`，交由 Team Manager 渲染。

### 5.3 客户端（`index.client.tsx` + `client/`）

严格遵守 Paseo 插件跨端规范（仅用 React Native 原语、`theme.colors`、`layout.compact`，无 DOM/HTML/CSS/`onClick`，桌面与移动端均可用，内置中英文 i18n）：

`accent` 用作文字颜色时先经过 `client/accent-text.ts`：它与所在底色的对比度达到 4.5:1 才使用，不够或颜色解析不了时改用 `foreground`，多数深色主题属于后一种。只靠颜色区分的文字（选中项、可点击的人名）这时再加粗或加下划线。图标、边框和底色仍用 `accent`。跳转后短暂高亮的卡片底色不计入。

1. **Composer 控件 (`client.addComposerItem`)**：
   - 在 `new-workspace`、`draft` 和 `agent` 的输入框工具栏显示紧凑的 **团队模式选择/开关**（例如 `Select`：`关闭` / 各个团队模板，或一键 `Toggle`），直接读写 `composer.agent.metadata["paseo-team-manager.enabled"]` 与 `["paseo-team-manager.presetId"]`。
   - 新开对话时默认按设置自动生效，用户也可在发消息前一键切换模板或临时关闭（比如在 Downloads 随手聊个问题时顺手关掉）。
2. **设置页面 (`client.addSettingsScreen`)**：
   - v0.19.0 将设置分为「团队编排」「Swarm 并发」「桌面 QA」「通用与维护」四页。Swarm 独立页集中展示激活窗口、容量、提供商范围、委派深度、自动直派和成员互唤。角色列表使用紧凑两行卡片，详细配置按需展开。
   - 全局总开关 & 新顶层会话默认启用开关。
   - 排除目录管理（例如一键添加 `~/Downloads` 排除，避免非项目目录触发指挥模式）。
   - 团队模板管理：切换默认模板、编辑「指挥不直接改代码」开关与自定义指挥补充指令。
   - 成员列表管理：启用/停用角色、新增/删除自定义角色、从 host 实时目录选择 Provider / Model / Thinking / Mode / Codex Speed (`service_tier`)、编辑职责描述。
   - **注入指令实时预览**：可折叠查看最终注入给指挥的 `appendSystemPrompt` 原文。
3. **团队状态工作区/Agent 面板 (`client.addAgentPanel` / `client.addWorkspacePanel`)**：
   - v0.18.0 的「成员树 / 任务 / 动态」分别展示 Root → Lead → Helper 关系、任务与合入状态、近期脱敏通信。面板读取 `team.workspace_state` 的可选 `swarmBoard` 汇总容量与 Watchdog 状态。
   - 团队启用、面板可见且已选择工作区时，若 Swarm 生效或黑板处于 `active` / `draining`，订阅 `team.swarm_updates`。输入为 `{ workspaceId, rootCommanderId? }`，事件携带运行标识、代次、修订号、变更原因、状态、告警和容量计数。门控条件失效时解除订阅。
   - 展开时缺少详情或手动刷新时，按需调用 `team.swarm_board_detail({ workspaceId, rootCommanderId })`。响应为 `{ found, board }`，`board` 可为 `null`，有值时含任务摘要、权威容量、Watchdog 及最近至多 50 条消息，每条正文最多 1,500 个字符。面板优先使用 `waitingRefs` 显示可点击依赖，兼容 `dependsOn` 和旧版 `waitingOn`。负责人跳转参考 `ownerNavigable` 和 `ownerWorkspaceId`，支持跨工作树打开会话。
   - 面板刷新分为全量和轻量两种。全量刷新读取 `team.workspace_state`，服务端每次都要扫描会话、模型目录、黑板和排队消息。响应带有可选的 `liveRefresh` 时，面板平时只做轻量刷新：会话状态、标题、权限模式和更新时间取自 App 的会话列表，黑板和工人池取自 `team.swarm_changes`，排队消息和待唤醒名单取自 `team.member_queues`。轻量刷新失败时立即改为全量刷新。
   - 支持轻量刷新时，以下情况仍做全量刷新：
     - 打开面板、切换会话、手动刷新，或在面板中完成操作。
     - 会话新增、关闭或移动，会话的父级、角色、提供方、模型、思考强度或团队元数据变化，指挥改名，团队设置或工作目录变化。
     - 票据预留、绑定或释放，任务换人或退回，Brief 或运行状态变化，没有工人池时唤醒成员，增量游标失效。
     - App 的会话列表缺少面板里的某个会话。
     - 做过轻量刷新后，最迟 2 分钟补做一次，取得没有通知的变化，例如新的会话选项或模型目录。
   - 成员启动或停止后，面板先在本地重算空位，下一次全量刷新的结果会覆盖它。黑板带有权威容量时直接采用，否则用 `liveRefresh` 的总上限 `totalCap` 和不可派发成员 `undispatchableMemberIds` 计算。App 给出的忙碌会话更新时间只取到分钟，避免每条消息都触发重绘，直属成员的准确时间随排队消息返回。同时在跑的两个指挥也按整分钟排序，列表不会每来一条消息就换位置。
   - 有忙碌成员时每 10 秒刷新一次排队消息，`team.swarm_updates` 未连上时一并刷新黑板。面板或页面不可见时停止，重新可见后先刷新一次。旧服务端没有 `liveRefresh`，以上刷新均为全量。
   - 没有工人池时，成员行会显示“待唤醒”。Doorbell 更新待唤醒名单时只推送 `capacity`，面板收到 `capacity` 或 `sync` 后，会随黑板读一次 `team.member_queues`。响应里没有名单时保留原值，等下一次全量刷新。
   - v0.20.0 全宽 Swarm 仪表盘由一个 `SwarmActivityController` 统一同步四个页签。总览整合任务板、协作视图及事件流，展示尝试次数、阻塞原因、评审摘要、契约版本和文件认领。待确认 Brief 在总览提供确认与取消操作。
   - 仪表盘断线后依次等待 1、2、5、10、15 秒重连，次数用完即停止。App、网页或窗口回到前台时，若订阅已断、上次读取失败或仍需全量同步，`reconnectIfNeeded` 会清零次数并重新同步。连接正常或正在同步时不发请求。解析指挥失败的页面会重新解析。
   - App 与宿主断开时，已有的订阅不会收到通知。仪表盘的连接标记因此先看 `useHosts()` 给出的宿主状态：`offline` 和 `error` 显示已断开，`connecting` 显示重连中，其余情况按订阅和同步状态显示。
   - 已有黑板而同步失败时，页面用一句话说明原因并提供「重试」，不显示原始错误。原因来自快照的 `syncProblem`，仅在没有待执行的自动重试时设置：`noResponse` 表示主机没有回应，`unavailable` 表示主机读不到任务板，`disconnected` 表示实时更新已断开，`behind` 表示更新太快没跟上。事件抽屉会盖住页面，因此也显示同一原因。加载更早的事件失败时只在按钮旁提示并可重试，不影响同步状态。
   - 左侧 Workspace 行通过 `addWorkspaceRowBadgeItem` 显示实时运行数、待关注项或排空状态。同宿主的行共享计数订阅。
   - v0.11.0 合并团队摘要，优先展示会话状态。指挥会话的授权开关调用 `team.set_session_title_management`，面板根据同一份 `sessionTitleManagement` 摘要同步刷新当前标题与手动改名保护状态。
   - 在当前会话显示团队成员名册、已派发子智能体的实时状态、一键跳转到对应子智能体或打开团队设置。
   - 输入框上方沿用 Paseo 原生 Subagents 胶囊结构，团队状态通过原生子智能体轨道和团队面板展示。
4. **快捷入口**：
   - Slash 命令 `/team`（支持 `/team` 打开面板、`/team dashboard` 打开全宽仪表盘、`/team on`、`/team off`、`/team settings`）。
   - Command Center (`⌘K`) 入口：打开团队管理设置、切换当前会话团队模式、打开团队面板。

#### v0.20.0 四页签与纯 React Native 拓扑图

`Overview`（总览）、`Board`（消息板）、`Members`（成员）和 `Graph`（关系图）共用当前作用域的投影与标题。旧版任务板入口映射到总览。消息卡片显示发件人和多收件人，用 `+N` 展开更多对象。正文默认显示，服务端换成 `[REDACTED]` 的整条只显示一句说明，搜索和跳转也跳过它们。超过 300 字或 6 行的消息先显示 6 行，可逐条展开，搜索时全部展开。总览和会话面板里每条最多显示 3 行。活动流的消息事件只带 `messageId`，正文从最近 50 条消息里取，显示前两行，取不到就只显示类型。看门狗告警写明种类，用会话面板的同一套文字。搜索按字面量匹配，结合消息类型、受众与成员筛选。`#N` 取路由修订号，旧消息仅从精确匹配的 `message-N` 提取正整数。消息与任务可双向定位，成员可聚焦到图中并查看相关消息。成员页独立列出板外会话。

`client/swarm-graph-model.ts` 负责纯函数布局与几何计算，`client/swarm-graph.tsx` 整理数据，`client/swarm-graph-canvas.tsx` 用 React Native 的 `View`、`Text` 和双轴滚动容器绘制。

1. **坐标稳定性**。固定布局参数后，坐标只依赖层级、身份和视口宽度。Root 顶部居中，一级成员按结构键稳定排序，二级 Helper 按父级分组换行。视口决定 2–6 列，环、孤儿、缺失父级和越界节点放在底部独立行。改名、状态变化、计数更新、输入乱序和切换焦点均保持节点坐标。节点标题单行截断，重名后缀独立展示，完整名称保留在无障碍标签中。
2. **裁线与双车道**。对向边按端点 ID 字典序确定统一法向量，分别平移 ±5 像素，再与起终点矩形求交。箭头尖端距目标边界 4 像素，两翼各长 7 像素、与反向主线夹角 28°。自环、零长度或裁剪后空间不足的线段按退化边处理。
3. **中心旋转**。主线与两翼共用 `computeCenterRotatedSegment`。给定中点 M、长度 L、线宽 T，未旋转的矩形取 `left = M.x - L / 2`、`top = M.y - T / 2`、`width = L`、`height = T`，绕中心旋转 `atan2(dy, dx) × 180 / π` 度。
4. **防重叠与绘制预算**。优先选焦点关联边、各节点最强交互边、Root 与 Lead 之间的边，再按频次和新近程度选取。穿过中间节点的边在同档降权。对向边的次数徽标优先取各自线段的 42% 和 58% 位置，检测节点与已放置徽标的碰撞。无可用位置或超过预算时可在详情查看。节点数 1–10、11–30、31–64、65–129 四档对应可见边上限 36、60、72、96，徽标上限 24、32、24、24。

#### v0.22.0 四页签工人池视图

| 页签 | 工人池视图 |
| --- | --- |
| Overview | 展示共享任务池中就绪、等待依赖、等待资源及待审批的任务。可追加任务、调整工人数量、通过或驳回待审批提议，并按需查看多人协作详情。 |
| Members | 按角色实时调整期望工人数，展示当前认领与工人状态，将退役工人及历史参与同现役工人和板外会话分开。 |
| Board | 按参与者筛选消息，按 `claimId` 展示文件占用，在消息和任务之间跳转。 |
| Graph | 在层级和有向消息关系之外显示无箭头的共同参与边。节点布局保持稳定，状态与参与次数更新时复用坐标。 |

`team.swarm_pool_mutate` 处理入池、扩缩容、优先级、取消、拆分、结算和退回。`team.swarm_pool_decide` 处理任务提议及授权审批。`team.swarm_pool_detail` 按任务读取参与者、提交和获准查看的迟到提议。服务端在同一宿主内核验工作区、Root 和调用者身份，写入校验运行作用域与版本并使用插件服务句柄。管理账号或合法 Root 调用受相应权限约束，计划任务来源不能代行。成功写入触发匹配目录视图刷新。

#### 仪表盘按区块重绘

一次运行最多有 128 个工人和 512 个任务，而主机每次返回的都是全新的对象。仪表盘拆成区块和行，收到更新时只重绘内容有变化的部分。

| 文件（`client/`） | 内容 |
| --- | --- |
| `swarm-dashboard.tsx` | 容器：读取快照，整理各页共用的数据和操作 |
| `swarm-dashboard-header.tsx` | 页头、连接状态和各类提示 |
| `swarm-dashboard-overview.tsx`、`swarm-dashboard-tasks.tsx`、`swarm-dashboard-pool.tsx` | 概览、任务板、任务池 |
| `swarm-collaboration.tsx`、`swarm-event-drawer.tsx` | 协作、活动流和活动抽屉 |
| `swarm-message-board.tsx`、`swarm-message-card.tsx` | 消息板、单条消息 |
| `swarm-members.tsx` | 成员、工人池 |
| `swarm-graph.tsx`、`swarm-graph-canvas.tsx`、`swarm-graph-detail.tsx` | 关系图的数据和工具栏、画布、选中成员的详情 |
| `swarm-dashboard-parts.tsx`、`swarm-graph-parts.tsx` | 几个文件共用的样式和小部件 |

- **数据沿用旧引用**。`stable-data.ts` 的 `createKeeper` 逐层比较新旧数据，内容一样就返回旧对象，变了也只换变化的部分，列表项按 ID 对应。组件通过 `stable-hooks.ts` 的 `useStableMemo` 和 `useStableValue` 使用它。
- **区块和行都用 `memo`**。行只接收自己的数据、样式和操作，译文自己取。区块收到完整的 `board` 或 `pool` 时，由 `compareProps` 只比较实际用到的内容。`compareFields` 和属性的 `Pick` 类型共用一份字段名单，用了名单外的字段，类型检查会报错。
- **操作用 `useStableCallback`**。函数引用不变，调用时执行最近一次渲染的逻辑，因此渲染过程中不能调用。
- **同步状态单独读取**。连接状态标记和刷新按钮通过 `useSwarmActivity` 自己订阅，同步开始和结束时只重绘它们。
- **活动流的消息正文由列表画**。每来一条新消息，最旧的一条就退出最近 50 条，它的事件会失去正文。正文不传给行组件，这一行就不必重绘。
- **次数由测试把关**。`swarm-dashboard-renders.test.ts` 用上述最大规模的样例，逐页断言每种更新会重绘哪些组件、最多几次。新增区块或行时，在这里补上预期次数。

浏览器独有的接口只在 `client/web.ts` 里读取，目前用于页面重新可见时的刷新。

---

## 6. 验收标准

- [ ] `npm run typecheck` 零错误。
- [ ] `npm test` 单元测试全绿（覆盖 prompt 生成、顶层/子智能体判定、排除目录/metadata 优先级、配置校验与默认值、工具返回结构）。
- [ ] `rg -n "document\.|window\.|localStorage|navigator\.|<[a-z]+[ >]|className=|onClick=" client/` 无任何违规命中。
- [ ] 本地路径安装到 Paseo daemon：`paseo plugin install /path/to/paseo-team-manager`，`paseo plugin ls` 显示 `paseo-team-manager` 状态为 `running` 且无报错。
- [ ] 新开顶层会话，确认指挥能识别自己的职责并调用 `team_get_roster`。在新版 Astra 与 Antigravity 就绪的环境中，确认后端使用 `gpt-6.3-astra` 或更新版、前端使用 `gemini-4-neon`，在目录支持时分别使用 `xhigh`、`high`，两者均继承 Paseo 默认权限。确认 Codex 支持时附带 `service_tier: default`，并确认旧宿主机的后端可回退到 `gpt-6.2-sol`。确认创建的子智能体获得角色专属指令。
- [ ] Helium、Astra 6.3、Sol 和 Luna 同时可用时，确认 `devops` 依次列出 Helium（`high`）和 Astra（`medium`），`explorer`、`scene-scout` 使用 Helium（`medium`），`exporter` 使用 Luna（`high`）。去掉 Helium 后，确认 `devops` 仅保留 Astra，轻量角色在 Antigravity 上跳过 Hydrogen 并回退到 Argon。旧宿主机只有 Astra 6.2、Sol 和 Luna 时，确认 `devops` 使用 Sol。
- [ ] 完整撰写 `OVERVIEW.md` 与 `OVERVIEW.zh-CN.md`（遵循 Paseo 官方 listing 规范）。
- [ ] 不重启 Paseo daemon。

### 6.1 自动检查与版本更新

推送到 `main` 或更新拉取请求时，GitHub Actions 在 macOS 和 Linux 上使用 Node 26.14.0，依次执行 `npm ci`、`npm run typecheck`、`npm test` 和 `npm run version:check`。`main` 的推送另跑 `npm run test:scale`，验证 128 个常驻工人的基线。

准备发版时运行 `npm run version:set -- 0.24.4`（把示例替换成目标版本）。脚本同步 npm 清单与锁文件、插件清单及文档开头的当前版本。运行 `npm run version:check` 可检查一致性，失败时会列出文件和行号。
