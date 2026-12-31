import type { PoolWorkerState } from "./swarm-worker-pool.ts";

export const DEFAULT_WARM_IDLE_PER_ROLE = 1;
export const CLOSED_ARCHIVE_GRACE_MS = 5 * 60 * 1000;

export interface SubagentHygieneCandidate {
  agentId: string;
  roleId: string | null;
  status: string;
  archivedAt?: string | null;
  background?: boolean;
  protectedFromParentArchive?: boolean;
  hasLiveChildren?: boolean;
  workspaceId?: string | null;
  updatedAt?: string | null;
  syncStatus?: string | null;
  parentAgentId?: string | null;
  swarmDepth?: 0 | 1 | 2;
  swarmRoleKind?: "commander" | "lead" | "worker" | "helper";
  hasActiveSwarmTask?: boolean;
  hasPendingSwarmReservation?: boolean;
  isSwarmPoolWorker?: boolean;
  swarmWorkerState?: PoolWorkerState;
  hasActiveSwarmClaim?: boolean;
  swarmPoolRetireRequested?: boolean;
  swarmPoolKeepIdle?: boolean;
  hasUnmergedWorktree?: boolean;
}

interface ArchiveOptions {
  commanderWorkspaceId?: string | null;
  mode: "auto" | "manual";
  nowMs: number;
  protectedAgentIds?: ReadonlySet<string>;
  keepWarmPerRole?: number;
  closedGraceMs?: number;
}

export type ArchiveReason = "closed" | "surplus-idle" | "superseded-provider";

export function keepIdlePoolWorker(status: string, mode: ArchiveOptions["mode"], flags: Partial<SubagentHygieneCandidate>) {
  return (status === "idle" || (mode === "auto" && status === "closed")) &&
    flags.isSwarmPoolWorker && flags.swarmWorkerState === "idle" && flags.swarmPoolKeepIdle && !flags.swarmPoolRetireRequested;
}

function syncRank({ syncStatus }: SubagentHygieneCandidate) {
  if (syncStatus == null || syncStatus === "in-sync") return 0;
  return syncStatus === "update-in-place" ? 1 : 2;
}

function lastUpdate({ updatedAt }: SubagentHygieneCandidate) {
  const time = Date.parse(updatedAt ?? "");
  return Number.isFinite(time) ? time : -Infinity;
}

export function selectSubagentsToArchive({
  agents, commanderWorkspaceId, mode, nowMs, protectedAgentIds,
  keepWarmPerRole = DEFAULT_WARM_IDLE_PER_ROLE,
  closedGraceMs = mode === "auto" ? CLOSED_ARCHIVE_GRACE_MS : 0,
}: ArchiveOptions & {
  agents: readonly SubagentHygieneCandidate[];
}) {
  const archiveCandidates: { agentId: string; reason: ArchiveReason }[] = [];
  const keptWarmIds: string[] = [];
  const skippedBusyIds: string[] = [];
  const skippedProtectedIds: string[] = [];
  const skippedWorktreeIds: string[] = [];
  const skippedErrorIds: string[] = [];
  const idleByRole = new Map<string, SubagentHygieneCandidate[]>();
  for (const agent of agents) {
    const { agentId, status, workspaceId } = agent;
    if (agent.archivedAt || agent.background) continue;
    // Desired pool workers have their own slots outside the ordinary per-role warm limit.
    const keepPoolIdle = keepIdlePoolWorker(status, mode, agent);
    const protectedFromArchive = agent.protectedFromParentArchive || agent.hasLiveChildren
      || agent.hasActiveSwarmTask || agent.hasPendingSwarmReservation || agent.hasActiveSwarmClaim || keepPoolIdle;
    if (protectedFromArchive) skippedProtectedIds.push(agentId);
    if (agent.hasUnmergedWorktree) skippedWorktreeIds.push(agentId);
    if (protectedFromArchive || agent.hasUnmergedWorktree) continue;
    if (status === "running" || status === "initializing") {
      skippedBusyIds.push(agentId);
    } else if (protectedAgentIds?.has(agentId)) {
      skippedProtectedIds.push(agentId);
    } else if (status === "error") {
      skippedErrorIds.push(agentId);
    } else if (status === "closed") {
      if (closedGraceMs > 0 && nowMs - lastUpdate(agent) < closedGraceMs) continue;
      archiveCandidates.push({ agentId, reason: "closed" });
    } else if (status === "idle") {
      if (commanderWorkspaceId && workspaceId && workspaceId !== commanderWorkspaceId) {
        skippedWorktreeIds.push(agentId);
        continue;
      }
      const role = agent.roleId?.trim().toLowerCase();
      if (!role) continue;
      const group = idleByRole.get(role) ?? [];
      group.push(agent);
      idleByRole.set(role, group);
    }
  }

  for (const group of idleByRole.values()) {
    group.sort((a, b) => syncRank(a) - syncRank(b) || lastUpdate(b) - lastUpdate(a)
      || (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0));
    for (const [index, agent] of group.entries()) {
      if (index < keepWarmPerRole) {
        keptWarmIds.push(agent.agentId);
        continue;
      }
      const replaced = keepWarmPerRole > 0 && agent.syncStatus === "replace-provider" && syncRank(group[0]) < syncRank(agent);
      archiveCandidates.push({ agentId: agent.agentId, reason: replaced ? "superseded-provider" : "surplus-idle" });
    }
  }
  return { archiveCandidates, keptWarmIds, skippedBusyIds, skippedProtectedIds, skippedWorktreeIds, skippedErrorIds };
}

export function selectSwarmManagedArchivePlan({
  helpers, directChildren, keepWarmHelpersPerLeadRole = 0, ...options
}: ArchiveOptions & {
  helpers: readonly SubagentHygieneCandidate[];
  directChildren: readonly SubagentHygieneCandidate[];
  keepWarmHelpersPerLeadRole?: number;
}) {
  // Only the host snapshot can remove a parent edge. Even a background or selected Helper still blocks its Lead.
  const helpersByLead = new Map<string, SubagentHygieneCandidate[]>();
  for (const helper of helpers) {
    if (helper.archivedAt) continue;
    const leadId = helper.parentAgentId?.trim() ?? "";
    const siblings = helpersByLead.get(leadId) ?? [];
    const managed = leadId.length > 0 && (helper.swarmDepth == null || helper.swarmDepth === 2)
      && (helper.swarmRoleKind == null || helper.swarmRoleKind === "helper");
    siblings.push(managed ? helper : { ...helper, protectedFromParentArchive: true });
    helpersByLead.set(leadId, siblings);
  }

  const leadsWithSelectedHelpers = new Set<string>();
  const helperPlans = Array.from(helpersByLead, ([leadId, agents]) => {
    const plan = selectSubagentsToArchive({ ...options, agents, keepWarmPerRole: keepWarmHelpersPerLeadRole });
    if (plan.archiveCandidates.length) leadsWithSelectedHelpers.add(leadId);
    return plan;
  });

  const directPlan = selectSubagentsToArchive({
    ...options,
    agents: directChildren.map(child => ({
      ...child,
      hasLiveChildren: child.hasLiveChildren || helpersByLead.has(child.agentId),
      protectedFromParentArchive: child.protectedFromParentArchive
        || (child.swarmDepth != null && child.swarmDepth !== 1)
        || child.swarmRoleKind === "commander" || child.swarmRoleKind === "helper",
    })),
  });
  const needsFollowupPass = directChildren.some(child => leadsWithSelectedHelpers.has(child.agentId)
    && !child.archivedAt && !child.background && (child.status === "idle" || child.status === "closed"));
  const plans = [...helperPlans, directPlan];
  return {
    helperLeafCandidates: helperPlans.flatMap(plan => plan.archiveCandidates),
    directChildCandidates: directPlan.archiveCandidates,
    needsFollowupPass,
    keptWarmIds: plans.flatMap(plan => plan.keptWarmIds),
    skippedBusyIds: plans.flatMap(plan => plan.skippedBusyIds),
    skippedProtectedIds: plans.flatMap(plan => plan.skippedProtectedIds),
    skippedWorktreeIds: plans.flatMap(plan => plan.skippedWorktreeIds),
    skippedErrorIds: plans.flatMap(plan => plan.skippedErrorIds),
  };
}
