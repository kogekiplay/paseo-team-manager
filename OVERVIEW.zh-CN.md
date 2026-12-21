Paseo 团队管理（Paseo Team Manager v0.12.0）为 Paseo 顶层对话与显式声明的下级指挥自动注入团队指挥编排规范、宿主机自适应角色预设、身份感知输入框胶囊、单会话动态改模同步与多级团队状态视图，让每个项目会话开箱即可按团队分工调度子智能体协作。

## 工作方式

当智能体会话打开时，插件在 `agent.open.before` 钩子中通过 `resolveSessionIdentity` 判定会话身份，自动跳过历史回放（`purpose === "history"`）与后台辅助会话（`background === true`）：

- 顶层会话（`root-commander`，不含 `paseo.parent-agent-id`）与显式声明的下级指挥（`nested-commander`，在标签或元数据中携带 `paseo-team-manager.kind = "commander"`）按以下优先级判定是否启用指挥模式：全局 `enabled` 总开关为最高优先级总闸（关闭时即便是已有单会话或工作区覆盖也会停止注入指挥指令与团队工具），其后依次为单会话元数据覆盖 > 工作区或目录覆盖 > 排除目录规则 > 新会话自动启用开关（下级指挥默认启用，除非被覆盖或全局关闭）。启用时，插件向该会话追加紧凑低开销的结构化指挥系统指令，并挂载 `team_get_roster`（返回精简去重的实时名册工具载荷）与 `team_update_member_model` 工具；当你在该指挥会话显式开启随任务改名授权时，还会按需挂载 `team_rename_session` 工具。
- 角色子智能体（`team-member`，含 `paseo.parent-agent-id` 且带 `paseo-team-manager.role` 标签、元数据角色或 `[role]` 标题前缀）不会收到指挥指令，仅追加精简的对应角色专属职责与回报规范。
- 无标记子会话（`unmanaged-child`，有父会话但未声明角色或指挥身份）不会被跨工作区位置、标题关键字或单独启用标志隐式晋升；历史无标记子会话若同时携带显式启用与模板元数据会先保持归档保护并等待用户显式确认。存在身份冲突的会话（`parent-mismatch` 或 `role-and-commander-conflict`）判定为 `conflict` 并一律停用团队权限。

指挥始终通过 Paseo 原生 MCP 工具 `create_agent`、`update_agent`、`subscribe_agent` 与 `send_agent_prompt` 调度子智能体，遵循 Paseo 0.22.0+ 单向持久订阅契约：仅父指挥订阅直属子会话，新建子会话默认 `subscribe=true`，复用空闲子会话前先调用 `subscribe_agent`，`send_agent_prompt` 发信不改订阅。同批连派后指挥直接结束本轮等待 Paseo 自动推送结果，禁止轮询、反向订阅或另发回执循环；子会话仅在主动汇报进度、阻塞或询问时联系指挥。开启参数兜底后，`agent.create.before` 钩子仅在团队模式已启用的作用域内、且会话显式通过 `paseo-team-manager.role` 元数据指定角色时（自动跳过指挥声明与身份冲突），才补齐未传入的模型、会话模式、思考深度与模型特性选项，不会改动普通未指派会话的配置与权限模式。

### 零配置跨环境宿主机自适应与单角色多模型池

插件开箱提供 2 套内置团队预设，所有角色默认采用「自动匹配宿主机（`auto`）」：

- **全栈开发团队（`default-fullstack`，默认预设）**：包含 7 个角色，按「常驻 / 按需」分组管理（常驻角色为 `backend`、`frontend`、按角色指令保持只读的架构顾问 / 第二意见角色 `advisor`，以及负责将验收通过的项目构建、打包、发布与部署上线并执行健康检查与回滚验证的运维与部署角色 `devops`；按需角色为 `reviewer`、`qa`、`explorer`）。
- **3D 建模团队（`default-3d-modeling`）**：面向 Blender 3D 建模、材质灯光、多模态双模型视觉评审与 GLB/FBX/OBJ/STL 资产导出，内置单活跃 Blender 场景与 `.blend` 文件防并发写冲突规范；包含 4 个常驻角色（几何建模师 `modeler`、材质灯光师 `lookdev`、只读多模态视觉顾问 `art-director`、导出与验收 `exporter`）与 3 个按需角色（绑定与动画师 `rigger`、概念与参考设计 `concept`、只读场景侦察员 `scene-scout`），可在输入框选择器中切换或通过 `/team preset default-3d-modeling` 启用。

运行时会根据当前宿主机实际已启用且就绪的模型提供方目录，自动为每个角色匹配最适合的真实可用模型、思考深度与宿主机支持的特性选项：

- 兼容 Magpie 路由组、原生 Codex、Claude Code、Antigravity 以及宿主机上配置的其他第三方模型提供方，开箱即用。
- 支持为单个角色配置多模型池（1 个首选模型 + 最多 5 个候选模型，可跨模型提供方并各自独立配置思考深度、会话模式与动态特性选项），并在设置页、团队状态面板与时间线展开名册卡片中统一以语义胶囊标签清晰呈现。
- 当宿主机同时就绪 Codex Astra 与 Antigravity Carbon 时，`advisor` 与 `art-director` 自动匹配均默认解析为双模型池：首选 Codex 最新 Astra（如 `codex/gpt-6.3-astra` 或 `codex/auto/gpt-6.3-astra`，优先使用最高推理深度：支持时选 `max`，否则回退 `xhigh`），候选 `antigravity/gemini-4-carbon`；在其他宿主机上则静默回退至常规高性价比模型。当 Codex 与 Antigravity Neon 同时就绪时，`lookdev`（材质灯光师）同样默认解析为双模型池：首选最新 Codex Astra 6.3 及更新版（如 `codex/gpt-6.3-astra` 或 `codex/auto/gpt-6.3-astra`，推理深度 `xhigh`；在无 6.3 的旧宿主机上回退至 Codex Sol），候选 `antigravity/gemini-4-neon`；仅 Antigravity 就绪时直接匹配 `antigravity/gemini-4-neon`。
- 主力编码与建模角色（`backend`、`reviewer`、`qa`、`modeler`、`rigger`）在自动匹配时优先匹配最新 Codex Astra 6.3 及更新版（如 `codex/gpt-6.3-astra` 或 `codex/auto/gpt-6.3-astra`），在无 6.3 的旧宿主机上自然退回 Codex 最新 Sol（如 `codex/gpt-6.2-sol` 或 `codex/auto/gpt-6.2-sol`），或自动适配其他就绪提供方；界面与纯视觉角色（`frontend`、`concept`）优先匹配 Antigravity Neon（`gemini-4-neon`），回退 Carbon 或其他就绪提供方。
- `devops`（运维与部署）默认开启且并发上限为 `1`（与 `exporter`、`rigger` 一致，防止并发上线、导出或绑定冲突）。当宿主机同时就绪 Antigravity Helium 与 Codex Astra 时，自动匹配解析为双模型池：首位 `antigravity/gemini-helium`（`high`），候选 2 为最新 Codex Astra 6.3 及更新版（如 `codex/gpt-6.3-astra` 或 `codex/auto/gpt-6.3-astra`，`medium`）；无 Helium 时回退至 Codex Astra 6.3 及更新版或 Codex Sol，无可用 Codex 时自动适配其他就绪提供方的常规模型。
- `exporter`（导出与验收）默认开启且并发上限为 `1`，自动匹配优先选择低成本轻量模型：Codex 优先匹配 `codex/gpt-6-luna` 或 `codex/auto/gpt-6-luna`，依次回退至 Terra、Sol 与 Astra 6.3 及更新版；在无可用 Codex 模型的宿主机上自动适配 Claude Haiku 或 Antigravity Helium / Argon 等轻量模型。只读侦察角色（`explorer` 与 `scene-scout`）优先匹配 Antigravity Helium / Argon（已移除并过滤已淘汰的 Hydrogen 模型）。
- 自动匹配兼容直连模型 ID 与 `auto/` 路由前缀并按同家族版本号自动择新，常规自动匹配仅拦截 `fable`、旧版 `6.0-6.2 astra` 及版本不明的 `astra` 等超高成本模型（即使其为提供方默认模型），并仅在宿主机提供方真实支持 `service_tier` 时附带 `service_tier: "default"`。
- 会话权限模式（`modeId`）在自动匹配、同家族顺延替换与跨提供方回退时始终保持未设置（继承宿主机默认权限），仅在用户为选定提供方显式配置且模型未发生替换时才会生效，绝不自动提升权限；若希望由权限模式强制约束 `advisor` 或 `art-director` 只读，可为其锁定具体模型提供方并显式选择只读或计划模式。
- 若显式配置的已下架模型或锁定模型在当前宿主机不可用，运行时会优先在同一就绪提供方内自动顺延至同家族最新版本（清空被替换槽位的权限模式并给出回退提示），或顺延使用池内下一个就绪候选模型、回退至当前宿主机可用模型（或调用方模型提供方），不会破坏原有保存配置，并在设置页提供一键「采用回退配置」操作。
- 从旧版本升级时，既有预设会自动平滑迁移，并自动追加 `default-3d-modeling` 预设而不改变原有默认预设（`defaultPresetId`）及既有用户配置。

### 同角色同模型并行与分级 Worktree 隔离

每个角色均可独立配置 `1` 至 `6` 个并行实例上限（内置默认：`backend`、`frontend`、`advisor`、`reviewer`、`modeler`、`lookdev`、`art-director`、`concept` 为 `2`，`qa`、`explorer` 与 `scene-scout` 为 `3`，其中 `qa` 默认 `3` 槽位按已连接宿主机 OS（macOS / Windows / Linux）运行时动态适配多路并行 QA：Web（`bsk`/Playwright）与直连移动模拟器（macOS 支持 iOS `xcrun simctl` + Android `adb`，Windows/Linux 支持 Android `adb`，不同模拟器/设备免锁并行、同一设备须互斥串行）不占桌面锁，宿主机共享桌面 GUI 独占单槽锁；`devops`、`exporter` 与 `rigger` 保持默认 `1` 以防止并发上线、绑定或导出冲突；从旧版本升级的既有预设保留用户原有并发配置不被覆盖）：

- 空闲优先复用、严格并发上限与同模型扩容：指挥在派发前通过 `team_get_roster` 读取各角色实时槽位（`runningCount`、`idleCount` 与 `availableSlots`），优先复用该角色已有空闲子智能体，仅在现有实例均忙碌且未达上限时按同角色同模型扩容。指挥严格遵守各角色配置的 `maxConcurrency` 上限，同一角色跨模型与 worktree 的运行中实例加上本轮复用与新建派发总数均不得超过设定上限，超出部分自动分批等待完成回调后再派发。
- 分级工作区隔离与单场景 Blender 防冲突规范：只读角色（`advisor`、`reviewer`、`explorer`、`art-director`、`scene-scout`）直接共享当前工作区并行执行；软件开发可写角色（`backend`、`frontend`、`qa`、`devops`）在文件范围严格互斥时优先共享当前工作区，若并行任务存在文件写入冲突则自动通过 Paseo `worktree` 隔离到独立工作树执行（`devops` 默认单实例串行，而 `qa` 默认 `3` 槽位并按宿主机 OS 动态并行执行 Web、移动模拟器与本机桌面 QA 通道）。在 `default-3d-modeling` 中内置单活跃 Blender 场景防并发写冲突规范：建模与材质串行写入主场景，或各自产出独立 `bpy` 脚本/子资产 `.blend` 文件再按序合并（`append`/`link`），避免并发修改同一活跃场景或 `.blend` 文件。
- 高成本模型默认单并发保护：单指挥高成本单并发保护仅针对 `fable`、旧版 `6.0-6.2 astra` 及版本不明的 `astra`（默认最多同时运行 1 个实例，避免意外并发消耗过多额度），而 `gpt-6.3-astra` 及更新版可按各角色并行上限正常并行。
- 热实例复用与旧子智能体四道归档防线：每角色保留最新 1 个健康 `idle` 热实例以便后续轮次复用上下文；开启自动归档后，系统自动归档并行产生的多余空闲副本、跨提供方交接后的旧提供方实例以及已关闭的旧子智能体，并通过四道防线严格保护（1）下级指挥（`nested-commander`）、（2）身份冲突会话（`conflict`）、（3）待确认的历史无标记团队会话（`unmanaged-child`）与（4）受保护后代之上的中间/祖先会话，同时继续永不归档运行中、启动中、报错排查、后台、持有或等待桌面锁、未合入外部 `worktree` 以及仅凭标题识别的 `idle` 会话；下级指挥轮次结束也绝不会触发其上级指挥的自动归档扫描。提供设置页总开关与全局一键清理、团队状态面板单指挥清理以及活跃指挥内的 `/team prune` 斜杠命令。
- 跨 Worktree 实时可见性与多级指挥分组隔离：团队状态面板仅将本工作区合法指挥纳入追踪目标，并订阅其外部 worktree 直属子智能体；各角色并行槽位按明确指挥独立计算（多指挥未选定时不混合统计容量），会话列表先按指挥归属（`parentAgentId`）分块、再按 `roleId` 分桶以确保不同指挥的同名角色互不串联，任何下级指挥均不进入角色成员分桶而独立展示「下级指挥」徽标与「上级：…」关联；时间线中的可展开名册卡片同步展示运行中数量、成员并发槽位与外部 `Worktree` 提示，并完整兼容历史 v1 快照。

### 现有会话动态更新成员模型与同步

无需修改全局预设，你可以直接在对话中告知指挥为当前会话切换某个角色所使用的模型：

- 指挥可调用 `team_update_member_model` 工具校验目标提供方与模型，并将角色覆盖连同当时全局预设角色的基线指纹（`baseFingerprint`）持久化到当前指挥会话的本地元数据（`agent.metadata` 中的 `paseo-team-manager.memberOverrides`）。重开该会话仍会继续生效，不会改动全局预设，也不会修改权限模式（跨提供方覆盖会自动将 `modeId` 置空以继承宿主机默认权限）。当角色全局配置基线与保存时一致时，该会话覆盖持续生效；一旦后续修改了该角色基线或恢复默认，系统会自动优先使用最新全局预设，无需手动清除或口头要求恢复默认。
- 现有指挥在下次派发任务前会通过 `team_get_roster` 自动获取最新解析模型与子智能体同步计划并完成切模，无需用户再次交代换模型：同提供方变更模型时返回 `update_agent` 原地升级参数以保留子智能体上下文；跨提供方变更时返回 `create_agent` 替代交接方案并保留旧子智能体会话不强行销毁。指挥会话打开或重开时，`agent.open.before` 也会只读检测其名下的漂移子智能体，直接在系统指令中附带待自动同步的子智能体清单。
- 团队状态面板实时展示当前会话的模型覆盖清单（支持单角色恢复默认与一键清除全部覆盖）以及子智能体同步偏移状态（「模型待更新」或「提供方已变更」）；也可在输入框直接运行 `/team reset-overrides` 清除当前会话覆盖。

### 指挥会话随任务改名授权与手动改名保护

活跃的指挥会话支持通过全局默认开关或单会话粒度授权，由指挥在任务主题切换时自动更新当前会话标题，同时严格保护用户手动设置的标题：

- 全局开关与单会话独立覆盖：默认关闭。你可以在插件设置「通用与维护」中全局开启「允许指挥随任务改名」，让所有启用团队模式的指挥会话在同宿主机官方 `paseo` CLI 可用时默认获得 `team_rename_session` 改名授权（已有空闲会话可通过上方「重载全部空闲会话」立即生效）；同时仍可在单个活跃指挥会话的「团队状态」面板单独开启、恢复或关闭（子智能体、已关闭会话与「工作区团队」面板均不展示）。开启授权后会为该指挥会话挂载 `team_rename_session` 工具并尽量立即热重载生效（若当前正在运行则提示待空闲后重载生效）；当宿主机本机改名能力不可用时会清晰提示原因并禁用开启按钮，但随时允许关闭已有授权。
- 手动改名自动暂停保护：一旦你手动修改了会话标题，系统会自动将自动改名状态切换为「已手动改名，自动改名已暂停」，防止指挥覆盖你自定义的名称；后续可在团队状态面板按需选择「重新授权」或直接「关闭」。

## 配置与环境要求

需要 Paseo 0.22.0 及以上版本（daemon 与 app 均需 `>=0.22.0`，基于 `@getpaseo/plugin` 0.22.1），并确保目标模型提供方已开启 Paseo MCP 注入（否则指挥会话将看不到 `team_get_roster`、`team_update_member_model` 及 Paseo 原生子智能体工具）。所有界面组件基于跨平台 React Native 原语构建，支持桌面端、网页端、iOS 与 Android，并适配明暗主题与中英文界面。

可从左侧边栏顶部的「团队管理」入口、打开「设置 > 插件 > 团队管理」，或在会话输入框运行 `/team settings` 进入管理界面。设置页采用紧凑顶部概览栏搭配三个聚焦分页（团队编排、桌面 QA、通用与维护），并将低频配置与长文本预览收入折叠区或轻弹层，显著降低首屏高度。所有配置改动均立即自动保存。你可以保持所有角色为「自动匹配宿主机」以跨设备通用，也可一键按当前宿主机锁定推荐模型或逐项自定义。

## 功能与设置项

- 通用开关与可选 `desktopQA` 桌面自动化策略（适配 Freefall v0.3.0）：控制团队管理总开关、新顶层会话自动启用指挥模式、输入框团队模式切换控件显示、创建角色子智能体时自动补齐默认参数、自动归档旧子智能体总开关（默认开启，每角色保留最新 1 个健康 `idle` 热实例并安全清理多余副本与已关闭旧子智能体）、全局默认「允许指挥随任务改名」开关（`allowCommanderSessionRename`，默认关闭，位于「通用与维护」分页，保留单会话「团队状态」面板覆盖与手动改名自动暂停保护），以及可选的结构化 `desktopQA`（Freefall MCP）桌面自动化策略（默认关闭，关闭时零提示词开销、不注入额外工具、不扩展名册字段、不启锁定时器且不发起状态 RPC，并与旧字段 `enableFreefallMcp` 及 v0.9 持久化线格式保持兼容）。开启后，设置页展示实时状态与诊断面板（仅在开启时拉取：包含 Freefall 版本号、进程/Brain/客户端/MCP 连接态、屏幕录制/辅助功能/麦克风/语音快捷键权限健康、当前与已配置规划/决策模型、Gemini 状态并在未配置时明确提示不影响 Luna 使用、AX 适配层状态及不可用原因、脱敏桌面锁持有者与队列等待时长，以及真实运行耗时 P50/P95、操作至可见 P50、成功率与首次通过率统计，无数据时明确提示暂无真实桌面运行数据）；支持在 `hybrid`（混合 · 推荐默认）、`fast`（高速批量 AX）与 `explore`（自主探索）三套策略间切换，可选配置决策模型（`inherit` 默认继承、`openai:gpt-6-luna`、可选兼容 `gemini:gemini-decision-2`）与规划模型标识（`inherit`、`ollama:codex/gpt-6.1-terra`、`openai-compatible:codex/gpt-6.1-terra`；插件绝不保存任何 API Key，未配置 Gemini 时不会自动切换且不影响 Luna），支持 Freefall v0.3.0 官方 `outcome` 严格判别（`completed` / `needs_input` / `stopped`，兼容 v0.2.0 降级核验）、强制独立视觉断言核验与安全边界内 Recover 局部恢复（遇安全确认或用户接管仍立即暂停），并提供可折叠的高级等待与执行参数（默认 `350ms` 稳定等待、`80ms` 帧轮询、`3000ms` 帧超时且须大于稳定等待、`0–1` 单步重试上限、自适应等待、Private Mode 隔离偏好、macOS 只读 AX 语义树优先与同目标脱敏语义流程复用、任务结束后取新帧一次批量视觉断言核验以及规划/执行/核验/操作至可见分段性能指标）。执行层固定采用 `background` 模式且同机共享桌面最多 1 个任务（`maxDesktopConcurrency = 1`），当 macOS 只读 AX 适配层或同会话控件表不可用时，`fast` 与 `hybrid` 会自动降级为 `explore`（`freefall_run_task(mode="background")`），绝不虚构不存在的 MCP 工具。内置多路并行 QA 通道按已连接宿主机 OS（macOS / Windows / Linux）运行时动态适配：macOS 支持 Web（`bsk`/Playwright）+ iOS 模拟器（`xcrun simctl` + XCUITest / Maestro / Appium）+ Android 模拟器（`adb` / Maestro / Appium）在不同设备间免锁并行，并对同一模拟器/设备强制互斥串行，macOS 桌面由 Freefall MCP 独占宿主机级跨工作区 FIFO 单槽互斥锁 `team_desktop_qa_lock`（确需 Freefall 视觉查看 iOS 模拟器时由桌面 QA 完成后顺延切换目标或 FIFO 排队）；Windows 与 Linux 自动切换为 Web（`bsk`/Playwright）+ Android 模拟器（`adb` + uiautomator / Maestro / Appium，不同设备免锁并行、同一设备互斥串行），以及本机桌面自动化（Windows UIA：WinAppDriver / FlaUI / pywinauto，Linux AT-SPI / X11 / Wayland 且独立 `Xvfb` 会话可按隔离目标并行，或宿主已安装的桌面 MCP）独占单槽锁，绝不虚构 `xcrun simctl` 或 Freefall 等 macOS 专属工具。同时自动在轮次结束、关闭、归档或插件卸载时清理 `team_desktop_qa_lock`，在 `team_get_roster` 暴露脱敏 `desktopQa` 占用摘要，支持租约核验安全取消、用户接管即冻结释放、不重复副作用的剩余步骤重试与分通道脱敏计分，而 `frontend`/`devops` 仅按需只读观察已隔离的测试目标并在忙时避让。
- 排除目录：支持 `~/...` 与绝对路径，位于排除目录中的顶层会话默认关闭指挥模式；提供 `~/Downloads` 一键快捷排除。
- 团队模板管理：开箱内置 2 套团队预设（默认全栈开发团队 `default-fullstack` 与面向 Blender 3D 流程的 `default-3d-modeling`），支持多套团队预设的创建、复制、删除与默认切换，支持配置「指挥禁止直接修改业务代码」开关和自定义指挥补充指令。
- 团队成员、多模型池、并发上限与宿主机自适应：支持角色在「常驻 / 按需」之间切换、为每个角色独立配置 `1–6` 最大并行实例数以及新增与删除自定义角色，可选择「自动匹配宿主机（推荐）」并实时以胶囊视图预览本机解析结果，也可手动配置多模型池（1 首选 + 最多 5 候选、跨提供方独立思考深度、会话模式及动态特性选项）；成员编辑器针对大型模型目录提供独立弹窗 `FlatList` 滚动选择器与实时搜索过滤，支持按展示名或完整模型 ID 筛选、多模型池已占用槽位标注提示以及离线或无可选模型时自动回退手动输入；支持一键「按当前宿主机锁定推荐模型」（含完整锁定双模型池）、「全部设为自动匹配」以及不可用模型的「采用回退配置」。
- 注入指令实时预览：在「团队编排」分页随时打开「预览指令」弹层，查看并一键复制基于宿主机实时解析模型与当前 `desktopQA` 策略配置生成的完整指挥系统指令。
- 重排多级团队状态面板与随任务改名授权：顶部合并为单张「状态与快捷控制」紧凑卡，按会话身份自适应呈现控制项（顶层与下级指挥提供 3 段式模式切换，无标记子会话展示明确说明与一键「启用为下级指挥」，标准成员展示只读归属信息，身份冲突展示具体冲突原因），支持为顶层与明确 `agentId` 的合法下级指挥开启随任务改名授权（未开启 / 已开启 / 手动改名暂停三态；工作区概览与非指挥会话均不展示），并将手动重载收紧为仅实时空闲态可执行；下方前置「会话与子智能体列表」，先按指挥归属分块、再按角色分桶并独立展示「下级指挥」徽标与「上级：…」关联，搭配跨 `Worktree` 标识、子智能体同步偏移状态（「模型待更新」/「提供方已变更」）以及默认折叠的「团队名册」与「更多信息」。通过 `team_update_member_model` 持久化当前会话的角色模型更新，支持单角色恢复默认、一键清除全部会话覆盖或执行 `/team reset-overrides`。
- 时间线可展开名册卡片：`team_get_roster` 工具调用（含 `call_mcp_tool` 等 Lazy MCP 包装调用）会在对话时间线中渲染为可点击展开的名册卡片，支持展示运行中子智能体摘要、角色并发槽位与外部 `Worktree` 目录提示；当提供方未回传工具输出或仅返回纯文本而省略结构化数据时，展开卡片会按需自动从插件服务端内存缓存拉取结构化快照并渲染为富卡片（缓存未命中时回退至当前工作区实时名册，无法获取快照时优雅回退展示原文），不额外落盘存储。
- 身份感知输入框胶囊、草稿选择器与 `agent` 上下文快捷控制：保持 Paseo 原生子智能体胶囊结构不变，将新建工作区/草稿选择器（`ComposerTeamControl`）与已有会话的身份感知输入框胶囊（`ComposerTeamPill`）彻底拆分。已有会话胶囊通过 `team.session_state` 与 `team.set_session_mode` 准确呈现读取中、全局已关闭、顶层指挥、下级指挥（含上级名称与解除操作，标签声明时说明改用关闭）、无标记子会话（突出提示历史待确认模板并提供显式启用为下级指挥）、只读团队成员、身份冲突原因、「已保存 · 待重载」（仅空闲时允许安全重载）以及「团队工具受限」原因，绝不展示虚假生效状态。`/team` 斜杠命令（`status`、`on`、`off`、`auto`、`preset 模板ID`、`reset-overrides`、`prune`、`settings`）与命令面板切换均直接绑定当前 `agent` 上下文，不再猜测聚焦输入框或回退到其他指挥，严防在成员或冲突会话上误晋升或写入脏元数据。设置页同时保留「重载全部空闲会话」与「清理全部旧子智能体」宿主机级一键维护操作。

## 数据流向与限制

本插件本身不会向第三方外部服务发起网络请求，也绝不保存任何模型 API Key 或凭证。插件设置、会话覆盖元数据、宿主机模型目录查询、可选桌面 QA 实时状态诊断（仅在开启 `desktopQA` 时查询）与工作区会话状态均仅在 Paseo 客户端与已连接的宿主机守护进程之间本地通信。

当会话启用团队模式时，插件追加的指挥或角色系统指令，以及指挥调用 `team_update_member_model` 与 `team_get_roster` 工具返回的工作区成员摘要与子智能体同步计划（若开启可选 `desktopQA` Freefall MCP 策略，还包含脱敏的 `desktopQa` 桌面占用摘要与 `team_desktop_qa_lock` 租约状态），会随正常会话上下文发送给当前会话所选的 Agent Provider。

`team_get_roster` 与 `team_update_member_model` 会实时读取最新的插件设置与会话覆盖；指挥与角色系统提示词则在会话下次实际打开、在团队状态面板手动重载单个空闲会话，或在团队管理设置页点击「重载全部空闲会话」一键批量重载宿主机各工作区空闲会话时更新。当插件启用、停用或重载时，Paseo 会将空闲会话标记为过期并在下次发送消息时自动重开；正在运行的轮次不会被自动中断。
