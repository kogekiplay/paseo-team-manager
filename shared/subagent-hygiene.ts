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
}

export type ArchiveReason = "closed" | "surplus-idle" | "superseded-provider";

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
}: {
  agents: readonly SubagentHygieneCandidate[];
  commanderWorkspaceId?: string | null;
  mode: "auto" | "manual";
  nowMs: number;
  protectedAgentIds?: ReadonlySet<string>;
  keepWarmPerRole?: number;
  closedGraceMs?: number;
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
    if (agent.protectedFromParentArchive || agent.hasLiveChildren) {
      skippedProtectedIds.push(agentId);
    } else if (status === "running" || status === "initializing") {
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
