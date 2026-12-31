import {
  DEFAULT_DESKTOP_QA_SETTINGS, DesktopQaDeciderPolicySchema, DesktopQaSettingsSchema,
  DesktopQaOptionsSchema, promoteDesktopQaOptions, type DesktopQaSettings,
} from "./desktop-qa-settings.ts";
import { getMemberMaxConcurrency, MAX_MEMBER_CONCURRENCY } from "./member-concurrency.ts";
import { SwarmModeSettingsSchema } from "./swarm-mode.ts";
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const PLUGIN_ID = "paseo-team-manager";
export { getMemberMaxConcurrency, MAX_MEMBER_CONCURRENCY };
export {
  downgradeTeamSettingsV022ToV021,
  downgradeTeamSettingsV021ToV020,
  downgradeTeamSettingsV020ToV019,
  downgradeTeamSettingsV019ToV018,
  downgradeTeamSettingsV017ToV016, downgradeTeamSettingsV016ToV015, downgradeTeamSettingsV015ToV014,
} from "./swarm-mode.ts";
export {
  downgradeTeamSettingsV014ToV013, downgradeTeamSettingsV010ToV090, downgradeTeamSettingsV9ToV8,
} from "./desktop-qa-settings.ts";
export const SETTINGS_VERSION = 10;
export const SETTINGS_ID = "team";
export const AUTO_PROVIDER = "auto";
export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
export const SESSION_KIND_COMMANDER = "commander";
export const METADATA_KEYS = {
  kind: "paseo-team-manager.kind",
  teamEnabled: "paseo-team-manager.enabled",
  presetId: "paseo-team-manager.presetId",
  roleId: "paseo-team-manager.role",
  memberOverrides: "paseo-team-manager.memberOverrides",
  managedTitle: "paseo-team-manager.managedTitle",
} as const;
export const LABEL_KEYS = {
  kind: "paseo-team-manager.kind",
  role: "paseo-team-manager.role",
  preset: "paseo-team-manager.preset",
} as const;

export const FeatureValueSchema = z.union([z.string(), z.boolean(), z.number()]);
export const SessionMemberOverrideSchema = z.object({
  provider: z.string().trim().min(1).max(64),
  model: z.string().trim().max(128).default(""),
  thinkingOptionId: z.string().trim().max(64).optional(),
  features: z.record(z.string(), FeatureValueSchema).optional(),
  updatedAt: z.string().trim().max(64).optional(),
  baseFingerprint: z.string().trim().max(512).optional(),
}).refine((override) => override.provider === AUTO_PROVIDER || override.model.length > 0, {
  message: "Model is required when provider is not auto",
  path: ["model"],
});
const maxRoleIdLength = 48;
const roleIdSchema = z.string().trim().min(1).max(maxRoleIdLength).regex(/^[a-z0-9][a-z0-9_-]*$/i);
export const SessionMemberOverridesMapSchema = z.record(roleIdSchema, SessionMemberOverrideSchema);

export const MemberModelSpecSchema = z.object({
  provider: z.string().trim().min(1).max(64).refine(
    (value) => value.toLowerCase() !== AUTO_PROVIDER,
    { message: "Candidate model provider cannot be auto." },
  ),
  model: z.string().trim().min(1).max(128),
  thinkingOptionId: z.string().trim().max(64).default(""),
  modeId: z.string().trim().max(64).default(""),
  features: z.record(z.string(), FeatureValueSchema).default({}),
});

export const TeamMemberSchema = z.object({
  id: z.string().trim().min(1).max(64),
  roleId: roleIdSchema,
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  provider: z.string().trim().min(1).max(64),
  model: z.string().trim().max(128).default(""),
  thinkingOptionId: z.string().trim().max(64).default(""),
  modeId: z.string().trim().max(64).default(""),
  features: z.record(z.string(), FeatureValueSchema).default({}),
  additionalModels: z.array(MemberModelSpecSchema).max(5).default([]),
  maxConcurrency: z.number().int().min(1).max(MAX_MEMBER_CONCURRENCY).default(1),
  responsibilities: z.string().max(1000).default(""),
  rolePrompt: z.string().max(4000).default(""),
}).refine((member) => member.provider.toLowerCase() === AUTO_PROVIDER || member.model.length > 0, {
  message: "Model is required when provider is not auto",
  path: ["model"],
}).superRefine((member, ctx) => {
  if (member.provider.toLowerCase() === AUTO_PROVIDER && member.additionalModels.length > 0) {
    ctx.addIssue({ code: "custom", message: "Auto members cannot specify candidate models.", path: ["additionalModels"] });
  }
  const seen = new Set([`${member.provider.toLowerCase()}/${member.model}`]);
  for (const [index, { provider, model }] of member.additionalModels.entries()) {
    const key = `${provider.toLowerCase()}/${model}`;
    if (seen.has(key)) {
      ctx.addIssue({ code: "custom", message: "Duplicate provider and model in model pool.", path: ["additionalModels", index] });
    }
    seen.add(key);
  }
});
export const TeamPresetSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(400).default(""),
  commanderNoDirectEdit: z.boolean().default(true),
  commanderExtraInstructions: z.string().max(4000).default(""),
  members: z.array(TeamMemberSchema).default([]),
}).superRefine(({ members }, ctx) => {
  const ids = new Set<string>();
  const roles = new Set<string>();
  for (const [index, { id, roleId }] of members.entries()) {
    if (ids.has(id)) ctx.addIssue({ code: "custom", message: "Duplicate team member ID.", path: ["members", index, "id"] });
    ids.add(id);
    const role = roleId.toLowerCase();
    if (roles.has(role)) ctx.addIssue({ code: "custom", message: "Duplicate team member roleId.", path: ["members", index, "roleId"] });
    roles.add(role);
  }
});
export const WorkspaceOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  presetId: z.string().trim().min(1).max(64).optional(),
});
// Host and client share a draft type. Validation still projects to the frozen v9 wire shape.
const desktopQaDraftSchema: z.ZodType<DesktopQaSettings> = DesktopQaSettingsSchema;
export const teamSettingsSchema = z.preprocess((raw) => {
  const values = promoteDesktopQaOptions(raw);
  if (!isSettingsRecord(values)) return values;
  if (values.desktopQA === undefined) {
    return { ...values, desktopQA: { enabled: values.enableFreefallMcp } };
  }
  if (!isSettingsRecord(values.desktopQA)) return values;
  return { ...values, enableFreefallMcp: values.desktopQA.enabled };
}, z.object({
  desktopQAOptions: DesktopQaOptionsSchema.optional(),
  desktopQADeciderPolicy: DesktopQaDeciderPolicySchema.optional(),
  desktopQA: desktopQaDraftSchema.default(() => ({ ...DEFAULT_DESKTOP_QA_SETTINGS })),
  enabled: z.boolean().default(true),
  autoApplyToNewTopLevelAgents: z.boolean().default(true),
  autoArchiveStaleSubagents: z.boolean().default(true),
  allowCommanderSessionRename: z.boolean().default(false),
  swarmMode: SwarmModeSettingsSchema.optional(),
  showComposerControl: z.boolean().default(true),
  enforceMemberDefaultsOnCreate: z.boolean().default(true),
  enableFreefallMcp: z.boolean().default(false),
  excludedDirectories: z.array(z.string().trim().min(1)).default([]),
  defaultPresetId: z.string().trim().min(1).default("default-fullstack"),
  presets: z.array(TeamPresetSchema).min(1).default(createDefaultPresets),
  workspaceOverrides: z.record(z.string(), WorkspaceOverrideSchema).default({}),
}));

export type FeatureValue = z.infer<typeof FeatureValueSchema>;
export type SessionMemberOverride = z.infer<typeof SessionMemberOverrideSchema>;
export type SessionMemberOverridesMap = z.infer<typeof SessionMemberOverridesMapSchema>;
export type MemberModelSpec = z.infer<typeof MemberModelSpecSchema>;
const autoModelOverride = Symbol("autoModelOverride");
type ParsedTeamMember = z.infer<typeof TeamMemberSchema>;
// Existing callers can still construct members before schema defaults are applied.
export type TeamMember = Omit<ParsedTeamMember, "additionalModels" | "maxConcurrency"> & {
  additionalModels?: MemberModelSpec[];
  maxConcurrency?: number;
};
export type TeamPreset = z.infer<typeof TeamPresetSchema>;
export type WorkspaceOverride = z.infer<typeof WorkspaceOverrideSchema>;
export const TeamSettingsValuesSchema = teamSettingsSchema;
export type TeamSettingsValues = z.infer<typeof teamSettingsSchema>;

export function normalizeDirectoryPath(input: string, homeDir?: string): string {
  let path = input.trim();
  if (homeDir && (path === "~" || path.startsWith("~/"))) {
    path = homeDir + path.slice(1);
  }
  const normalized = path.replace(/\/{2,}/g, "/");
  return normalized === "/" ? normalized : normalized.replace(/\/+$/, "");
}

export function getMemberModelSpecs(member: TeamMember): MemberModelSpec[] {
  const { provider, model, thinkingOptionId, modeId, features } = member;
  if (provider.trim().toLowerCase() === AUTO_PROVIDER) return [];
  return [{ provider, model, thinkingOptionId, modeId, features }, ...(member.additionalModels ?? [])];
}

export function hasAutoModelOverride(member: TeamMember): boolean {
  return Object.hasOwn(member, autoModelOverride);
}

function normalizeModelSpec(member: MemberModelSpec): MemberModelSpec {
  const provider = member.provider.trim().toLowerCase();
  return {
    provider,
    model: provider === AUTO_PROVIDER ? "" : member.model.trim(),
    thinkingOptionId: member.thinkingOptionId.trim(),
    modeId: member.modeId.trim(),
    features: Object.fromEntries(Object.keys(member.features).sort().map((key) => [key, member.features[key]])),
  };
}

export function computeMemberConfigFingerprint(
  member: MemberModelSpec & Pick<TeamMember, "additionalModels">,
): string {
  const additionalModels = member.additionalModels ?? [];
  const canonical = JSON.stringify({
    ...normalizeModelSpec(member),
    ...(additionalModels.length > 0 ? { additionalModels: additionalModels.map(normalizeModelSpec) } : {}),
  });
  if (canonical.length <= 512) return canonical;

  // Long feature values must fit the metadata schema. Hash in both directions with portable 32-bit arithmetic.
  let forward = 0x811c9dc5;
  let reverse = 0x811c9dc5;
  for (let index = 0; index < canonical.length; index++) {
    forward = Math.imul(forward ^ canonical.charCodeAt(index), 0x01000193);
    reverse = Math.imul(reverse ^ canonical.charCodeAt(canonical.length - index - 1), 0x01000193);
  }
  return JSON.stringify([canonical.length, forward >>> 0, reverse >>> 0]);
}

export function computeTeamSyncFingerprint(settings: TeamSettingsValues): string {
  return JSON.stringify({
    enabled: settings.enabled,
    autoApplyToNewTopLevelAgents: settings.autoApplyToNewTopLevelAgents,
    defaultPresetId: settings.defaultPresetId,
    excludedDirectories: [...new Set(settings.excludedDirectories.map((path) => normalizeDirectoryPath(path)))].sort(),
    workspaceOverrides: Object.keys(settings.workspaceOverrides).sort().map((key) => {
      const override = settings.workspaceOverrides[key];
      return [key, { enabled: override.enabled, presetId: override.presetId }];
    }),
    presets: settings.presets.map(({ id, commanderNoDirectEdit, members }) => ({
      id,
      commanderNoDirectEdit,
      members: members.map((member) => ({
        id: member.id, roleId: member.roleId, enabled: member.enabled, config: computeMemberConfigFingerprint(member),
        maxConcurrency: getMemberMaxConcurrency(member),
      })),
    })),
  });
}

export function parseSessionMemberOverrides(
  metadata?: Readonly<Record<string, unknown>> | null,
): SessionMemberOverridesMap {
  const raw = metadata?.[METADATA_KEYS.memberOverrides];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).flatMap(([key, value]) => {
    const roleId = roleIdSchema.safeParse(key);
    const override = SessionMemberOverrideSchema.safeParse(value);
    return roleId.success && override.success ? [[roleId.data.toLowerCase(), override.data]] : [];
  }));
}

export function filterActiveSessionMemberOverrides(
  basePreset: TeamPreset,
  overrides: SessionMemberOverridesMap,
): { active: SessionMemberOverridesMap; supersededRoleIds: string[] } {
  const activeOverrides: [string, SessionMemberOverride][] = [];
  const supersededRoleIds: string[] = [];
  for (const [key, override] of Object.entries(overrides)) {
    const roleId = key.toLowerCase();
    const baseMember = basePreset.members.find((member) => member.roleId.toLowerCase() === roleId);
    if (!baseMember || (override.baseFingerprint !== undefined && override.baseFingerprint !== computeMemberConfigFingerprint(baseMember))) {
      supersededRoleIds.push(roleId);
    } else {
      activeOverrides.push([roleId, override]);
    }
  }
  return { active: Object.fromEntries(activeOverrides), supersededRoleIds };
}

export function applySessionMemberOverridesToPreset(
  preset: TeamPreset,
  overrides: SessionMemberOverridesMap,
): TeamPreset {
  if (Object.keys(overrides).length === 0) return preset;
  return {
    ...preset,
    members: preset.members.map((member) => {
      const roleId = member.roleId.toLowerCase();
      if (!Object.hasOwn(overrides, roleId)) return member;
      const override = overrides[roleId];
      const provider = override.provider.trim().toLowerCase();
      const automatic = provider === AUTO_PROVIDER;
      const matchedSpec = automatic ? undefined : getMemberModelSpecs(member).find((spec) =>
        spec.provider.trim().toLowerCase() === provider && spec.model === override.model);
      const overridden: ParsedTeamMember = {
        ...member,
        provider: automatic ? AUTO_PROVIDER : override.provider,
        model: automatic ? "" : override.model,
        thinkingOptionId: override.thinkingOptionId ?? matchedSpec?.thinkingOptionId ?? "",
        modeId: matchedSpec?.modeId ?? "",
        features: { ...(override.features ?? matchedSpec?.features ?? {}) },
        additionalModels: [],
      };
      // Keep the auto lock local to the effective preset; saved settings and RPC payloads use the regular schema.
      if (automatic) Object.defineProperty(overridden, autoModelOverride, { value: true });
      return overridden;
    }),
  };
}

const v9ReviewPrompts = {
  reviewer: "按影响程度列出发现，附文件位置、触发条件与建议。保持只读。",
  advisor: "仅做只读分析与决策建议，绝不编辑、创建或删除任何文件，不编写业务代码。先独立审视问题、约束、备选方案与已排除路径，再给出明确推荐结论、权衡依据与关键风险。",
};

const v10ReviewPrompts = {
  reviewer: "保持只读，分两栏报告。「真实路径阻断」须列出正常使用可复现的前置条件、文件位置和影响。「理论边界/可选加固」不得标为阻断。禁止仅因防御性校验更严就提阻断或收紧正常路径。",
  advisor: "仅做只读分析与决策建议，绝不编辑、创建或删除任何文件，不编写业务代码。独立区分真实风险与理论边界，给出明确推荐、权衡依据与误伤评估，避免为极低概率场景引入过度校验。",
};

function createDefaultAdvisorMember(maxConcurrency: number): ParsedTeamMember {
  return TeamMemberSchema.parse({
    id: "advisor",
    roleId: "advisor",
    name: "架构顾问",
    enabled: true,
    provider: AUTO_PROVIDER,
    model: "",
    thinkingOptionId: "",
    modeId: "",
    features: {},
    maxConcurrency,
    responsibilities: "只读提供架构方案、技术取舍、根因定位与独立第二意见，不修改代码。",
    rolePrompt: v10ReviewPrompts.advisor,
  });
}

function createDefaultDevopsMember(): ParsedTeamMember {
  return TeamMemberSchema.parse({
    id: "devops",
    roleId: "devops",
    name: "运维与部署",
    enabled: true,
    provider: AUTO_PROVIDER,
    model: "",
    thinkingOptionId: "",
    modeId: "",
    features: {},
    maxConcurrency: 1,
    responsibilities: "负责将验收通过的项目构建、打包、发布与部署上线，配置运行环境、CI/CD 及回滚验证。",
    rolePrompt: "仅在收到明确验收通过与部署目标后执行构建、发布与上线流程。部署前核对环境、分支/版本、配置、密钥边界与回滚预案；禁止修改无关业务代码或泄漏敏感凭证；上线后执行健康检查与冒烟验证，汇报发布版本、访问地址/状态、验证命令与回滚方式。",
  });
}

const MODELING_PRESET_ID = "default-3d-modeling";

export function createDefault3dModelingPreset(): TeamPreset {
  return TeamPresetSchema.parse({
    id: MODELING_PRESET_ID,
    name: "3D 建模团队",
    description: "面向 Blender 3D 建模、材质灯光、视觉评审与 GLB/资产导出，单场景防并发写冲突",
    commanderNoDirectEdit: true,
    commanderExtraInstructions:
      "Blender 进程单实例共享，严禁并发写同一活跃场景或 .blend 文件。" +
      "建模、材质串行写主场景，或独立产出 bpy 脚本/子资产再按序合并（append/link）。" +
      "art-director、scene-scout 可并行只读审阅渲染图与数据块。" +
      "建模、材质、灯光关键节点后先多角度渲染/截图，交 art-director 视觉验收。" +
      "交付前 exporter 清理、变换归零、核查法线与面数并验收 GLB/FBX/OBJ/STL 导出。",
    members: [
      {
        roleId: "modeler", name: "几何建模师", enabled: true, maxConcurrency: 2,
        responsibilities: "负责 Blender bpy 几何建模、硬表面/有机体结构、精确尺寸、拓扑与几何节点构建。",
        rolePrompt: "按约定的参考比例、坐标系与单位（米制）构建干净几何结构，命名规范并按集合（Collection）清晰分层。严禁与其他可写成员并发写入同一活跃 Blender 场景；需要并行分块时输出独立 bpy 脚本或子资产 .blend。完成后执行多角度视口截图自检并确认无明显穿模、翻转法线或未应用缩放。",
      },
      {
        roleId: "lookdev", name: "材质灯光师", enabled: true, maxConcurrency: 2,
        responsibilities: "负责 PBR 材质着色器节点、UV 展开、HDRI/三点布光、Cycles/EEVEE 渲染与构图打磨。",
        rolePrompt: "基于已定型模型完成 UV、PBR 节点材质、灯光与相机布景，避免破坏几何拓扑与命名层级。操作实时 Blender 场景时严格遵守单写串行；每轮关键调整后渲染或截取多角度预览图，记录所用渲染引擎、采样数、灯光参数与贴图路径。",
      },
      {
        roleId: "art-director", name: "视觉顾问", enabled: true, maxConcurrency: 2,
        responsibilities: "只读审视渲染图、视口截图与三视图，评估造型比例、剪影、材质光影与构图并提供独立第二意见，不修改场景。",
        rolePrompt: "仅做只读视觉与结构评审，绝不执行修改场景、编辑或删除文件的写操作。结合多角度渲染图或视口截图，从大形比例、轮廓剪影、穿模/悬空、材质质感、灯光层次与构图给出按优先级排序的具体修正建议。",
      },
      {
        roleId: "exporter", name: "导出与验收", enabled: true, maxConcurrency: 1,
        responsibilities: "负责场景清理、应用变换与法线/面数预算核查、纹理打包及 GLB/FBX/OBJ/STL 导出与冒烟验收。",
        rolePrompt: "仅在收到明确验收与导出目标后执行收尾流程。导出前核对单位缩放、旋转归零、法线朝向、孤立数据块、缺图与面数/材质预算，确认导出格式（GLB/FBX/OBJ/STL）与目标路径；严禁改动无关场景资产，完成后汇报文件体积、面数、材质数、贴图打包状态与核验结果。",
      },
      {
        roleId: "rigger", name: "绑定与动画师", enabled: false, maxConcurrency: 1,
        responsibilities: "负责骨骼绑定、权重绘制、控制器约束、关键帧动画与相机运镜。",
        rolePrompt: "按模型结构搭建规范骨骼层级与命名，校验权重过渡、约束与关键帧插值，避免破坏原网格拓扑；汇报骨骼数量、动作范围与验证截图/帧段。",
      },
      {
        roleId: "concept", name: "概念与参考设计", enabled: false, maxConcurrency: 2,
        responsibilities: "负责拆解造型参考、整理三视图/风格参考图、色板与比例规范文档。",
        rolePrompt: "围绕目标风格产出清晰的正面/侧面/俯视结构要点、关键尺寸比例、材质色板与参考说明，为建模与材质阶段提供可直接落地的视觉依据，不直接修改生产 .blend 场景。",
      },
      {
        roleId: "scene-scout", name: "场景侦察员", enabled: false, maxConcurrency: 3,
        responsibilities: "只读盘点 .blend 数据块、物体层级、材质槽、缺失贴图、链接库与场景面数统计。",
        rolePrompt: "仅以只读方式检索 .blend 场景结构、数据块、缺失文件、集合层级与脚本依赖，汇报时附可核对的对象名、文件路径与统计数据。",
      },
    ].map((member) => ({ ...member, id: member.roleId, provider: AUTO_PROVIDER })),
  });
}

export function createDefaultPresets(): TeamPreset[] {
  const defaultFullstackPreset = TeamPresetSchema.parse({
    id: "default-fullstack",
    name: "全栈开发团队",
    description: "自动适配当前宿主机可用模型，指挥统筹派发不直接改代码",
    commanderNoDirectEdit: true,
    members: [
      {
        id: "backend",
        roleId: "backend",
        name: "后端开发",
        maxConcurrency: 2,
        provider: AUTO_PROVIDER,
        model: "",
        thinkingOptionId: "",
        modeId: "",
        features: {},
        responsibilities: "负责服务端、daemon、API、数据层、算法逻辑及对应单元测试。",
        rolePrompt: "按约定的接口契约实现后端逻辑，处理输入校验、错误和状态一致性。与前端对接时明确数据结构和失败行为，并验证正常及异常路径。",
      },
      {
        id: "frontend",
        roleId: "frontend",
        name: "前端开发",
        maxConcurrency: 2,
        provider: AUTO_PROVIDER,
        model: "",
        thinkingOptionId: "",
        modeId: "",
        responsibilities: "负责 UI 组件、交互体验、样式主题及跨端响应式适配。",
        rolePrompt: "以共享接口契约为准实现界面，覆盖加载、空数据和错误状态，并验证不同屏幕尺寸与主题下的交互和可读性。",
      },
      createDefaultAdvisorMember(2),
      createDefaultDevopsMember(),
      {
        id: "reviewer",
        roleId: "reviewer",
        name: "代码审查官",
        maxConcurrency: 2,
        enabled: false,
        provider: AUTO_PROVIDER,
        model: "",
        thinkingOptionId: "",
        modeId: "",
        features: {},
        responsibilities: "只读审查代码与架构，检查边界条件、回归风险和安全问题。",
        rolePrompt: v10ReviewPrompts.reviewer,
      },
      {
        id: "qa",
        roleId: "qa",
        name: "测试与验收",
        maxConcurrency: 3,
        enabled: false,
        provider: AUTO_PROVIDER,
        model: "",
        thinkingOptionId: "",
        modeId: "",
        features: {},
        responsibilities: "编写单元、集成及端到端测试，定位缺陷并执行回归与验收。",
        rolePrompt: "从验收标准建立测试场景，记录验证命令、结果与失败条件。",
      },
      {
        id: "explorer",
        roleId: "explorer",
        name: "代码库侦察员",
        maxConcurrency: 3,
        enabled: false,
        provider: AUTO_PROVIDER,
        model: "",
        thinkingOptionId: "",
        modeId: "",
        responsibilities: "检索代码库、梳理依赖、定位日志并汇总相关文档。",
        rolePrompt: "以只读方式定位入口、调用链和相关资料，汇报时附可核对的文件或日志位置。",
      },
    ],
  });
  return [defaultFullstackPreset, createDefault3dModelingPreset()];
}

export function parseTeamSettings(raw: unknown): TeamSettingsValues {
  return teamSettingsSchema.parse(raw);
}

export const DEFAULT_TEAM_SETTINGS = parseTeamSettings({});

function isSettingsRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasRole(member: unknown, roleId: string): boolean {
  return isSettingsRecord(member) && typeof member.roleId === "string" && member.roleId.trim().toLowerCase() === roleId;
}

function getMemberId(member: unknown): string | undefined {
  return isSettingsRecord(member) && typeof member.id === "string" ? member.id.trim() : undefined;
}

function allocateUniqueId(id: string, reserved: Set<string>, maxLength = 64): string {
  let candidate = id;
  for (let index = 2; reserved.has(candidate); index++) {
    const suffix = `-${index}`;
    candidate = `${id.slice(0, maxLength - suffix.length)}${suffix}`;
  }
  reserved.add(candidate);
  return candidate;
}

function addBuiltInAdvisorToV2(members: unknown[]): unknown[] {
  if (members.some((member) => hasRole(member, "advisor"))) return members;
  const advisor = createDefaultAdvisorMember(1);
  const reserved = new Set(members.map(getMemberId).filter((id) => id !== undefined));
  const frontendIndex = members.findIndex((member) => hasRole(member, "frontend"));
  const insertAt = frontendIndex < 0 ? members.length : frontendIndex + 1;
  return [
    ...members.slice(0, insertAt),
    { ...advisor, id: allocateUniqueId(advisor.id, reserved) },
    ...members.slice(insertAt),
  ];
}

function addBuiltInDevopsToV6(members: unknown[]): unknown[] {
  if (members.some((member) => hasRole(member, "devops") || hasRole(member, "ops"))) return members;
  const devops = createDefaultDevopsMember();
  const reserved = new Set(members.map(getMemberId).filter((id) => id !== undefined));
  const advisorIndex = members.findIndex((member) => hasRole(member, "advisor"));
  const anchorIndex = advisorIndex >= 0 ? advisorIndex : members.findIndex((member) => hasRole(member, "frontend"));
  const insertAt = anchorIndex < 0 ? members.length : anchorIndex + 1;
  return [
    ...members.slice(0, insertAt),
    { ...devops, id: allocateUniqueId(devops.id, reserved) },
    ...members.slice(insertAt),
  ];
}

function deduplicateMemberIds(members: unknown[]): unknown[] {
  const reserved = new Set(members.map(getMemberId).filter((id) => id !== undefined));
  const seen = new Set<string>();
  const deduplicated = members.map((member) => {
    if (!isSettingsRecord(member)) return member;
    const id = getMemberId(member);
    if (!id) return member;
    if (seen.has(id)) return { ...member, id: allocateUniqueId(id, reserved) };
    seen.add(id);
    return member;
  });
  return deduplicated.every((member, index) => member === members[index]) ? members : deduplicated;
}

function deduplicateMemberRoleIds(members: unknown[]): unknown[] {
  const getRole = (member: unknown) => isSettingsRecord(member) && typeof member.roleId === "string"
    ? member.roleId.trim().toLowerCase()
    : undefined;
  const reserved = new Set(members.map(getRole).filter((role) => role !== undefined));
  const seen = new Set<string>();
  const deduplicated = members.map((member) => {
    if (!isSettingsRecord(member)) return member;
    const role = getRole(member);
    if (!role) return member;
    if (seen.has(role)) return { ...member, roleId: allocateUniqueId(role, reserved, maxRoleIdLength) };
    seen.add(role);
    return member;
  });
  return deduplicated.every((member, index) => member === members[index]) ? members : deduplicated;
}

export function migrateToV8(values: unknown, fromVersion: number): unknown {
  if (fromVersion >= 8 || !isSettingsRecord(values)) return values;
  if (values.presets === undefined) {
    if (fromVersion >= 6) return values;
    // Only the implicit full-stack team existed before v6.
    const presets = createDefaultPresets();
    for (const member of presets[0].members) member.maxConcurrency = 1;
    return { ...values, presets };
  }
  if (!Array.isArray(values.presets)) return values;
  const originalPresets = values.presets;
  let hasModelingPreset = false;
  const presets = originalPresets.map((preset) => {
    if (!isSettingsRecord(preset)) return preset;
    if (typeof preset.id === "string" && preset.id.trim().toLowerCase() === MODELING_PRESET_ID) {
      hasModelingPreset = true;
      return preset;
    }
    const isBuiltInFullstack = preset.id === "default-fullstack";
    const migrateDevops = fromVersion < 7 && isBuiltInFullstack;
    const savedMembers = migrateDevops && preset.members === undefined ? [] : preset.members;
    if (!Array.isArray(savedMembers)) return preset;

    let members: unknown[] = savedMembers;
    if (fromVersion < 2) {
      members = members.map((member) => {
        if (!isSettingsRecord(member) || typeof member.model !== "string" || !/(astra|fable)/i.test(member.model)) return member;
        return { ...member, model: "auto/gpt-6.2-sol" };
      });
    }
    if (fromVersion < 3 && isBuiltInFullstack) {
      members = addBuiltInAdvisorToV2(members);
    }
    if (fromVersion < 4 && members.some((member) => isSettingsRecord(member) && !Object.hasOwn(member, "additionalModels"))) {
      members = members.map((member) => isSettingsRecord(member) && !Object.hasOwn(member, "additionalModels")
        ? { ...member, additionalModels: [] }
        : member);
    }
    if (fromVersion < 5) members = deduplicateMemberIds(members);
    if (fromVersion < 7) members = deduplicateMemberRoleIds(members);
    if (fromVersion < 6 && members.some((member) => isSettingsRecord(member) && member.maxConcurrency === undefined)) {
      members = members.map((member) => isSettingsRecord(member) && member.maxConcurrency === undefined
        ? { ...member, maxConcurrency: 1 }
        : member);
    }
    if (migrateDevops) members = addBuiltInDevopsToV6(members);
    return members === preset.members ? preset : { ...preset, members };
  });
  if (!hasModelingPreset) presets.push(createDefault3dModelingPreset());
  return presets.every((preset, index) => preset === originalPresets[index]) ? values : { ...values, presets };
}

export function migrateV8ToV9(raw: unknown): unknown {
  const values = promoteDesktopQaOptions(raw);
  if (!isSettingsRecord(values)) return values;
  const desktopQA = values.desktopQA === undefined
    ? { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: values.enableFreefallMcp === true }
    : values.desktopQA;
  const enabled = isSettingsRecord(desktopQA) && desktopQA.enabled === true;
  if (values.desktopQA === desktopQA && values.enableFreefallMcp === enabled) return values;
  return { ...values, desktopQA, enableFreefallMcp: enabled };
}

function replaceReviewDefaults(values: unknown, from: typeof v9ReviewPrompts, to: typeof v9ReviewPrompts) {
  if (!isSettingsRecord(values) || !Array.isArray(values.presets)) return values;
  const original = values.presets;
  const presets = original.map((preset: unknown) => {
    if (!isSettingsRecord(preset) || !Array.isArray(preset.members)) return preset;
    const saved = preset.members;
    const members = saved.map((member: unknown) => {
      if (!isSettingsRecord(member)) return member;
      // The role ID is case-insensitive. Even whitespace in the prompt is a user edit.
      for (const role of ["reviewer", "advisor"] as const) {
        if (hasRole(member, role) && member.rolePrompt === from[role]) return { ...member, rolePrompt: to[role] };
      }
      return member;
    });
    return members.every((member, index) => member === saved[index]) ? preset : { ...preset, members };
  });
  return presets.every((preset, index) => preset === original[index]) ? values : { ...values, presets };
}

export function migrateV9ToV10(values: unknown): unknown {
  return replaceReviewDefaults(values, v9ReviewPrompts, v10ReviewPrompts);
}

export function downgradeTeamSettingsV10ToV9(raw: unknown): unknown {
  if (isSettingsRecord(raw) && "version" in raw) {
    if (raw.version !== 10 || !isSettingsRecord(raw.values)) return raw;
    return { ...raw, version: 9, values: replaceReviewDefaults(raw.values, v10ReviewPrompts, v9ReviewPrompts) };
  }
  return replaceReviewDefaults(raw, v10ReviewPrompts, v9ReviewPrompts);
}

export function migrateTeamSettings(values: unknown, fromVersion: number): unknown {
  const saved = fromVersion < 8 ? migrateToV8(values, fromVersion) : values;
  const desktop = fromVersion < 9 ? migrateV8ToV9(saved) : promoteDesktopQaOptions(saved);
  return fromVersion < 10 ? migrateV9ToV10(desktop) : desktop;
}

export const teamSettings = defineSettings({
  id: SETTINGS_ID,
  scope: "host",
  version: SETTINGS_VERSION,
  schema: teamSettingsSchema,
  migrate: migrateTeamSettings,
});

export function formatProviderModel(provider: string, model: string): string {
  if (provider.trim().toLowerCase() === AUTO_PROVIDER) return AUTO_PROVIDER;
  return model ? `${provider}/${model}` : provider;
}
