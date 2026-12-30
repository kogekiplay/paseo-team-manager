import { buildSwarmModeTogglePatch } from "../../../shared/swarm-mode.ts";
import { DEFAULT_TEAM_SETTINGS } from "../../../shared/settings.ts";
import { createSwarmDashboardPresenceRegistry } from "../../settings-layout-model.ts";
import { createRenderer, createTestTheme } from "./renderer.ts";
import { createClock } from "./clock.ts";

export function sampleWorkspace() {
  const clock = createClock();
  const renderer = createRenderer(clock.globals);
  const workspaceId = "workspace";
  const rootCommanderId = "root";
  const theme = createTestTheme();
  const surface = {
    workspaceId, theme, layout: { compact: false, platform: "web" }, tab: { id: "tab-1" },
    params: { agentId: rootCommanderId, rootCommanderId }, host: { id: "host" }, navigation: {}, revision: 1,
  };
  const members = [
    { agentId: rootCommanderId, roleId: "commander", roleKind: "commander", parentAgentId: null, taskId: null },
    { agentId: "worker", roleId: "backend", roleKind: "worker", parentAgentId: rootCommanderId, taskId: "task" },
  ].map(member => ({ ...member, status: "running", pendingWakeup: false, agentWorkspaceId: workspaceId, navigable: true }));
  const dashboard = {
    version: 1, rootCommanderId, runId: "run", generation: 1, revision: 1,
    directoryComplete: true, truncated: false, membersTotal: 2, otherAgentsTotal: 0,
    members, otherAgents: [], messageRoutes: [], graph: {
      edges: [], rootAnnouncementCount: 0, retainedMessageCount: 0, evictedThroughRevision: 0, edgesTruncated: false,
    },
  };
  const board = {
    runId: "run", generation: 1, status: "active", revision: 1, eventSeq: 0, maxDepth: 2,
    counts: { total: 1, pending: 0, claimed: 0, inProgress: 1, blocked: 0, done: 0, failed: 0, cancelled: 0 },
    tasks: [{
      taskId: "task", parentTaskId: null, roleId: "backend", title: "Review changes", status: "in_progress",
      ownerAgentId: "worker", ownerRoleId: "backend", dependsOn: [], isolation: "inherit", workspaceId,
      branchName: null, allowLeadSpawn: false, waitingOn: null, integrationStatus: "none", updatedAtMs: 1000, version: 1,
    }],
    recentMessages: [],
    watchdog: { evaluatedAtMs: 1000, warnings: [], warningCount: 0, errorCount: 0, nextDeadlineMs: null,
      bottleneckReason: "none", recommendedAction: "none" },
  };
  const [activePreset] = DEFAULT_TEAM_SETTINGS.presets;
  const agents = members.map(member => ({
    ...member, title: member.agentId, isCommander: member.agentId === rootCommanderId,
    swarmRootCommanderId: rootCommanderId, presetId: activePreset.id, provider: "codex", model: "main",
    modeId: null, thinkingOptionId: null, background: false, updatedAt: new Date(0).toISOString(),
    cwd: "/repo", isExternalWorktree: false,
  }));
  const team = {
    swarmMode: buildSwarmModeTogglePatch(undefined, true, {
      nowMs: clock.globals.Date.now(), durationHours: 2,
    }),
    workspaceId, agents, activeCommanderId: rootCommanderId, dashboardVersion: 1, cwd: "/repo", homeDir: "/home/test",
    effectiveEnabled: true, decisionSource: "global-default", excludedByDirectory: null, activePreset,
    activePresetId: activePreset.id, sessionMemberOverrides: {}, resolvedMembers: [], swarmBoard: board,
  };
  const settings = { status: "ready", loaded: true, revision: "1", values: DEFAULT_TEAM_SETTINGS };
  const workspace = { id: workspaceId, title: "Review", directory: "/repo" };
  const rpcCalls: string[] = [];
  renderer.state.rpcHandler = async def => {
    const { name } = def as { name: string };
    rpcCalls.push(name);
    if (/provider.catalog/i.test(name)) return { providers: [], fetchedAt: new Date(0).toISOString() };
    if (/board.detail/i.test(name)) return { ok: true, found: true, board, dashboard };
    return team;
  };
  const sessions: unknown[] = [];
  Object.assign(renderer.sdk, {
    usePaseo: () => ({ agents: {} }),
    useSettings: () => settings,
    useWorkspace: (_id: string, select?: (value: unknown) => unknown) => select ? select(workspace) : workspace,
    useAgent: () => null,
    useComposer: () => null,
    useComposers: () => sessions,
    useAgents: () => sessions,
    useWorkspaces: () => sessions,
  });
  const subscriptions = new Set<() => void>();
  const directorySubscriptions = new Set<() => void>();
  const transport = {
    getBoardDetail: async () => ({ ok: true, found: true, board, dashboard }),
    getEvents: async () => ({ ok: true, runId: "run", generation: 1, revision: 1, eventSeq: 0,
      events: [], hasMore: false, nextBeforeSeq: null, needsResync: false }),
    getChanges: async () => ({ ok: true, runId: "run", generation: 1, revision: 1, eventSeq: 0,
      events: [], nextAfterSeq: 0, hasMore: false, needsResync: false, tasks: [], changedSections: [] }),
    subscribeDirectoryUpdates(_input: unknown, callback: () => void) {
      directorySubscriptions.add(callback);
      return Object.assign(() => directorySubscriptions.delete(callback), { ready: Promise.resolve() });
    },
    subscribeUpdates(_input: unknown, callback: () => void) {
      subscriptions.add(callback);
      return Object.assign(() => subscriptions.delete(callback), { ready: Promise.resolve() });
    },
  };
  const common = { ...surface, board, dashboard, currentWorkspaceId: workspaceId, rootCommanderId };
  const opened: string[] = [];
  const samples = {
    SwarmDashboardPanel: ["swarm-dashboard", { ...surface, transport, presenceRegistry: createSwarmDashboardPresenceRegistry() }],
    TeamWorkspacePanel: ["team-panel", surface],
    SwarmPanelSection: ["swarm-panel-section", { ...common, agents, maxDepth: 2, authoritativeCapacityView: null,
      isNarrow: false, onOpenDashboard: () => opened.push("dashboard") }],
    TeamSettingsScreen: ["settings-screen", surface],
    SwarmMembersView: ["swarm-members", { ...common, onOpenAgent: (id: string) => opened.push(id) }],
    SwarmGraph: ["swarm-graph", common],
    SwarmMessageBoard: ["swarm-message-board", {
      ...common, scrollable: false, onRequestExternalScroll: () => true,
      messages: [{ messageId: "note", kind: "finding", fromAgentId: "worker", fromRoleId: "backend",
        toAgentId: null, toRoleId: null, toTaskId: null, taskId: null, body: "Please review", createdAtMs: 1000 }],
      messageRoutes: [{ messageId: "note", revision: 1, toAgentIds: [], audience: "scoped",
        recipientCount: 0, recipientsTruncated: false }],
    }],
    MemberEditorModal: ["member-editor-modal", { ...surface, open: true, initialMember: activePreset.members[0],
      existingMembers: activePreset.members, providers: [], onClose: () => opened.push("close"), onSave: async () => true }],
  } as const;
  return { clock, renderer, samples, opened, subscriptions, directorySubscriptions, rpcCalls };
}
