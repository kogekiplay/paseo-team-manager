import type { ResolvedTeamMember } from "./catalog-defaults.ts";
import type { AgentSyncStatus } from "./contracts.ts";
import { buildMemberCreateAgentParams } from "./prompt-builder.ts";
import { AUTO_PROVIDER, formatProviderModel, type FeatureValue } from "./settings.ts";

interface SubagentSnapshot {
  agentId: string;
  roleId: string | null;
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  effectiveThinkingOptionId?: string | null;
  options?: Readonly<Record<string, unknown>> | null;
}

interface SyncSettings {
  model?: string;
  thinkingOptionId?: string | null;
  features?: Record<string, FeatureValue>;
}

export interface SubagentSyncPlan {
  syncStatus: AgentSyncStatus;
  syncReason: string | null;
  targetProviderModel: string | null;
  updateAgentParams: { agentId: string; settings: SyncSettings } | null;
  createAgentParams: ReturnType<typeof buildMemberCreateAgentParams> | null;
}

export function resolveMemberModelId(target: ResolvedTeamMember, provider: string, model: string): string {
  return target.modelAliases?.get(`${provider.trim().toLowerCase()}/${model}`) ?? model;
}

export function selectSubagentTargetSpec(
  { provider, model }: Pick<SubagentSnapshot, "provider" | "model">,
  target: ResolvedTeamMember | undefined,
) {
  if (!target || target.status === "unresolved" || target.status === "fallback-caller") return;
  const pool = target.resolvedPool?.length ? target.resolvedPool
    : target.member.provider.trim().toLowerCase() !== AUTO_PROVIDER ? [target.member] : [];
  const sameProvider = pool.filter((spec) => spec.provider.trim().toLowerCase() === provider.trim().toLowerCase());
  const modelId = model && resolveMemberModelId(target, provider, model);
  return sameProvider.find((spec) => spec.model === modelId) ?? sameProvider[0] ?? pool[0];
}

export function evaluateSubagentSync(
  agent: SubagentSnapshot,
  target: ResolvedTeamMember | undefined,
  presetId: string,
  controlDefaults?: Readonly<Record<string, FeatureValue>>,
): SubagentSyncPlan {
  const emptyPlan = { updateAgentParams: null, createAgentParams: null };
  const spec = selectSubagentTargetSpec(agent, target);
  if (!target || !spec?.model.trim()) {
    return { ...emptyPlan, syncStatus: "unresolved", syncReason: target?.fallbackReason ?? "当前预设没有可用的角色目标配置。", targetProviderModel: null };
  }

  const targetProviderModel = formatProviderModel(spec.provider, spec.model);
  if (spec.provider.trim().toLowerCase() !== agent.provider.trim().toLowerCase()) {
    return {
      ...emptyPlan,
      syncStatus: "replace-provider",
      syncReason: "提供方已变更，Paseo 无法原地切换。若无匹配会话可复用，仅按实际任务需求新建替代会话，交接上下文摘要，接管后归档旧会话。若 Paseo 要求显式权限模式，请由用户为目标提供方选择。",
      targetProviderModel,
      createAgentParams: buildMemberCreateAgentParams({ ...target.member, ...spec, modeId: "" }, presetId),
    };
  }

  const settings: SyncSettings = {};
  const matched = agent.model !== null && spec.model === resolveMemberModelId(target, agent.provider, agent.model);
  if (!matched) settings.model = spec.model;
  const thinking = matched && spec.thinkingOptionId
    ? agent.thinkingOptionId ?? agent.effectiveThinkingOptionId
    : agent.thinkingOptionId;
  if ((spec.thinkingOptionId || null) !== (thinking || null)) {
    settings.thinkingOptionId = spec.thinkingOptionId || null;
  }
  if (agent.options) {
    const options = agent.options;
    const changed = Object.entries(spec.features).filter(([key, value]) => options[key] !== value);
    for (const [key, value] of Object.entries(controlDefaults ?? {})) {
      if (!Object.hasOwn(spec.features, key) && Object.hasOwn(options, key) && options[key] !== value) {
        changed.push([key, value]);
      }
    }
    if (changed.length > 0) settings.features = Object.fromEntries(changed);
  }
  const changes = Object.keys(settings);
  if (changes.length === 0) return { ...emptyPlan, syncStatus: "in-sync", syncReason: null, targetProviderModel };
  return {
    ...emptyPlan,
    syncStatus: "update-in-place",
    syncReason: `可原地同步 ${changes.join("、")}，保留现有会话上下文。`,
    targetProviderModel,
    updateAgentParams: { agentId: agent.agentId, settings },
  };
}
