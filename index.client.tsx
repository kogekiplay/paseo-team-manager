import { settingsRpc, type PluginCleanup } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginSidebarItemProps,
  PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { ComposerTeamControl } from "./client/composer-control.tsx";
import { createComposerSwarmPill } from "./client/composer-swarm-pill.tsx";
import { ComposerTeamPill } from "./client/composer-team-pill.tsx";
import { messages } from "./client/messages.ts";
import { transformRosterToolCall } from "./client/roster-timeline-model.ts";
import { TeamRosterTimelineCard } from "./client/roster-timeline.tsx";
import {
  notifySessionStateRefresh,
  runWithSessionActionLock,
} from "./client/session-action-lock.ts";
import {
  createHostTeamSettingsReader,
  createSwarmDashboardPresenceRegistry,
  openSwarmDashboardForRootTarget,
  slashArgsRequireHostPresets,
  type ComposerSwarmRootResolutionResult,
} from "./client/settings-layout-model.ts";
import { TeamMainScreen, TeamSettingsScreen } from "./client/settings-screen.tsx";
import {
  bindSettingsStore,
  getSettingsStoreSnapshot,
  subscribeSettingsStore,
} from "./client/settings-store.ts";
import {
  createClientSwarmActivityTransport,
} from "./client/swarm-activity-store.ts";
import {
  createSwarmDashboardPanel,
  SwarmDashboardParamsSchema,
} from "./client/swarm-dashboard.tsx";
import {
  SWARM_DASHBOARD_PANEL_ID,
} from "./client/swarm-task-model.ts";
import { swarmMessages } from "./client/swarm-translations.ts";
import { TeamAgentPanel, TeamWorkspacePanel } from "./client/team-panel.tsx";
import { transformTeamToolCall } from "./client/team-tool-timeline-model.ts";
import { TeamToolTimelineRow } from "./client/team-tool-timeline.tsx";
import { createWorkspaceBadgeRegistry } from "./client/workspace-badge-store.ts";
import { createWorkspaceTeamBadgeItem } from "./client/workspace-team-badge.tsx";
import {
  planTeamSlashExecution,
  planToggleSessionTeamMode,
  resolveSwarmRootTarget,
  resolveTeamSlashCommand,
  type SwarmRootTarget,
} from "./client/team-state.ts";
import {
  archiveStaleSubagentsRpc,
  clearSessionOverridesRpc,
  getSessionTeamStateRpc,
  getWorkspaceTeamStateRpc,
  setSessionTeamModeRpc,
  type SessionTeamStateOutput,
  type WorkspaceTeamStateOutput,
} from "./shared/contracts.ts";
import { TEAM_MANAGER_ICON } from "./shared/icon.ts";
import {
  ROSTER_TIMELINE_KIND,
  ROSTER_TIMELINE_VERSION,
  RosterTimelineItemDataSchema,
} from "./shared/roster-timeline.ts";
import {
  SETTINGS_ID,
  teamSettings,
} from "./shared/settings.ts";
import {
  TEAM_TOOL_TIMELINE_KIND,
  TEAM_TOOL_TIMELINE_VERSION,
  TeamToolTimelineItemDataSchema,
} from "./shared/team-tool-timeline.ts";

function formatConflictReasonForClient(
  client: PluginClientContext,
  reason: SessionTeamStateOutput["conflictReason"] | undefined,
): string {
  if (reason === "parent-mismatch") {
    return client.i18n.t(messages, "composer.conflictReasons.parent-mismatch");
  }
  if (reason === "role-and-commander-conflict") {
    return client.i18n.t(
      messages,
      "composer.conflictReasons.role-and-commander-conflict",
    );
  }
  return client.i18n.t(messages, "composer.conflictReasons.unknown");
}

function TeamSidebarItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={TEAM_MANAGER_ICON}
      active={currentScreen?.screenId === SETTINGS_ID}
      onPress={() => openScreen({ screenId: SETTINGS_ID })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  let disposed = false;
  let removeComposerItem: PluginCleanup | null = null;
  let removeComposerPillItem: PluginCleanup | null = null;

  const unbindStore = bindSettingsStore(client);
  const teamSettingsRpc = settingsRpc(teamSettings.id);
  const swarmActivityTransport = createClientSwarmActivityTransport(client);
  const swarmDashboardPresenceRegistry = createSwarmDashboardPresenceRegistry();
  const BoundSwarmDashboardPanel = createSwarmDashboardPanel(
    swarmActivityTransport,
    swarmDashboardPresenceRegistry,
  );
  const workspaceBadgeRegistry = createWorkspaceBadgeRegistry(client);
  const BoundWorkspaceTeamBadgeItem = createWorkspaceTeamBadgeItem(
    workspaceBadgeRegistry,
  );

  /**
   * Per-host settings reader with isolated per-host confirmed cache so multi-host
   * command invocations never leak presets across hosts AND transient read failures
   * never silently erase colliding custom presets (Wave 6B P2-3 / R2-P2-4).
   */
  const hostSettingsReader = createHostTeamSettingsReader();
  const readHostTeamSettings = (rpc: PluginClientContext["rpc"]) =>
    hostSettingsReader.read(() => rpc(teamSettingsRpc.read, {}));

  /**
   * Strict Root resolution used by `<ComposerSwarmPill>` auto-hide: never
   * swallows RPC rejections and never fabricates `currentWorkspaceId` when the
   * root's owning workspace cannot be verified.
   */
  const resolveDashboardRootTargetDetailed = async (
    rpc: PluginClientContext["rpc"],
    workspaceId: string,
    agentId: string,
    cwd?: string,
  ): Promise<ComposerSwarmRootResolutionResult> => {
    let workspaceState: WorkspaceTeamStateOutput;
    let sessionState: SessionTeamStateOutput;
    try {
      [workspaceState, sessionState] = await Promise.all([
        rpc(getWorkspaceTeamStateRpc, { workspaceId, agentId }),
        rpc(getSessionTeamStateRpc, { agentId, cwd }),
      ]);
    } catch {
      return { status: "error" };
    }
    if (!workspaceState || !sessionState) {
      return { status: "error" };
    }

    const ancestorSessions: SessionTeamStateOutput[] = [];
    const seen = new Set<string>([agentId]);
    let parentCursor = sessionState?.parentAgentId?.trim() || null;

    if (sessionState && !sessionState.isCommander && parentCursor) {
      for (let hop = 0; hop < 2 && parentCursor; hop += 1) {
        if (seen.has(parentCursor)) break;
        seen.add(parentCursor);
        let parentSession: SessionTeamStateOutput | null;
        try {
          parentSession = await rpc(getSessionTeamStateRpc, {
            agentId: parentCursor,
          });
        } catch {
          return { status: "error" };
        }
        if (!parentSession) {
          return { status: "error" };
        }
        ancestorSessions.push(parentSession);
        if (parentSession.isCommander) {
          break;
        }
        parentCursor = parentSession.parentAgentId?.trim() || null;
      }
    }

    const resolved = resolveSwarmRootTarget({
      agentId,
      sessionState,
      ancestorSessions,
      workspaceState,
    });
    if (!resolved) {
      return { status: "resolved", target: null };
    }

    const resolvedRootId = resolved.rootCommanderId.trim();
    const normalizedAgentId = agentId.trim();
    let verifiedWorkspaceId: string | null = null;

    if (resolvedRootId === normalizedAgentId) {
      verifiedWorkspaceId = sessionState?.workspaceId?.trim() || null;
    } else {
      const matchedAncestor = ancestorSessions.find(
        (ancestor) => ancestor.agentId.trim() === resolvedRootId,
      );
      if (matchedAncestor) {
        verifiedWorkspaceId = matchedAncestor.workspaceId?.trim() || null;
      } else {
        let rootSession: SessionTeamStateOutput | null;
        try {
          rootSession = await rpc(getSessionTeamStateRpc, {
            agentId: resolvedRootId,
          });
        } catch {
          return { status: "error" };
        }
        if (!rootSession) {
          return { status: "error" };
        }
        verifiedWorkspaceId = rootSession.workspaceId?.trim() || null;
      }
    }

    return {
      status: "resolved",
      target: {
        rootCommanderId: resolvedRootId,
        workspaceId: verifiedWorkspaceId,
      },
    };
  };

  /**
   * Resolves the authoritative Swarm Root Commander AND its owning `workspaceId`
   * using server-verified session identity (respecting `nested-commander`
   * boundaries and cross-worktree parent chains).
   */
  const resolveDashboardRootTarget = async (
    rpc: PluginClientContext["rpc"],
    workspaceId: string,
    agentId: string,
    cwd?: string,
  ): Promise<SwarmRootTarget | null> => {
    const [workspaceState, sessionState] = await Promise.all([
      rpc(getWorkspaceTeamStateRpc, { workspaceId, agentId }).catch(() => null),
      rpc(getSessionTeamStateRpc, { agentId, workspaceId, cwd }).catch(
        () => null,
      ),
    ]);

    const ancestorSessions: SessionTeamStateOutput[] = [];
    const seen = new Set<string>([agentId]);
    let parentCursor = sessionState?.parentAgentId?.trim() || null;

    // Follow server-verified parent sessions across worktrees (max 2 hops,
    // stopping at the first commander/nested-commander boundary).
    if (sessionState && !sessionState.isCommander && parentCursor) {
      for (let hop = 0; hop < 2 && parentCursor; hop += 1) {
        if (seen.has(parentCursor)) break;
        seen.add(parentCursor);
        const parentSession: SessionTeamStateOutput | null = await rpc(
          getSessionTeamStateRpc,
          {
            agentId: parentCursor,
          },
        ).catch(() => null);
        if (!parentSession) break;
        ancestorSessions.push(parentSession);
        if (parentSession.isCommander) {
          break;
        }
        parentCursor = parentSession.parentAgentId?.trim() || null;
      }
    }

    const resolved = resolveSwarmRootTarget({
      agentId,
      sessionState,
      ancestorSessions,
      workspaceState,
    });
    if (!resolved) {
      return null;
    }

    if (!resolved.workspaceId) {
      const rootSession = await rpc(getSessionTeamStateRpc, {
        agentId: resolved.rootCommanderId,
      }).catch(() => null);
      if (rootSession?.workspaceId?.trim()) {
        return {
          rootCommanderId: resolved.rootCommanderId,
          workspaceId: rootSession.workspaceId.trim(),
        };
      }
    }

    return resolved;
  };

  const openDashboardForRootTarget = (
    target: SwarmRootTarget,
    currentWorkspaceId: string,
    currentWorkspaceLayout: PluginWorkspaceLayout | undefined,
    options?: {
      readonly currentAgentId?: string;
      readonly openCurrentSessionPanel?: (
        panelId: string,
        opts: { readonly location: "workspace" },
      ) => void;
      readonly openPanelFallback?: (
        id: string,
        resolvedTarget?: SwarmRootTarget,
      ) => void;
      readonly navigation?: {
        readonly openWorkspace?: (input: {
          readonly workspaceId: string;
          readonly focusHost?: boolean;
        }) => void;
      };
    },
  ): void => {
    openSwarmDashboardForRootTarget({
      target,
      currentWorkspaceId,
      currentAgentId: options?.currentAgentId,
      currentWorkspaceLayout,
      getWorkspaceLayout:
        typeof client.workspaceLayout === "function"
          ? (wsId) => client.workspaceLayout(wsId)
          : undefined,
      openPanelOnClient:
        typeof client.openPanel === "function"
          ? (panelId, panelOptions) => client.openPanel(panelId, panelOptions)
          : undefined,
      openCurrentSessionPanel: options?.openCurrentSessionPanel,
      openPanelFallback: options?.openPanelFallback,
      navigation: options?.navigation,
      panelId: SWARM_DASHBOARD_PANEL_ID,
      openFailedMessage: client.i18n.t(
        swarmMessages,
        "panel.dashboardOpenFailed",
      ),
    });
  };

  const syncDynamicContributions = () => {
    if (disposed) return;
    const { values } = getSettingsStoreSnapshot();

    if (values.showComposerControl) {
      if (!removeComposerItem) {
        removeComposerItem = client.addComposerItem({
          id: "team-mode",
          Component: ComposerTeamControl,
        });
      }
      if (!removeComposerPillItem) {
        removeComposerPillItem = client.addComposerPillItem({
          id: "team-mode-pill",
          title: messages.message("composer.title"),
          Component: ComposerTeamPill,
        });
      }
    } else {
      if (removeComposerItem) {
        const remover = removeComposerItem;
        removeComposerItem = null;
        void remover();
      }
      if (removeComposerPillItem) {
        const remover = removeComposerPillItem;
        removeComposerPillItem = null;
        void remover();
      }
    }
  };

  const BoundComposerSwarmPill = createComposerSwarmPill({
    workspaceBadgeRegistry,
    swarmDashboardPresenceRegistry,
    resolveDashboardRootTarget: (workspaceId, agentId, cwd) =>
      resolveDashboardRootTarget(client.rpc, workspaceId, agentId, cwd),
    resolveDashboardRootTargetDetailed: (workspaceId, agentId, cwd) =>
      resolveDashboardRootTargetDetailed(client.rpc, workspaceId, agentId, cwd),
    openDashboardForRootTarget: (
      target,
      currentWorkspaceId,
      currentWorkspaceLayout,
      currentAgentId,
    ) =>
      openDashboardForRootTarget(
        target,
        currentWorkspaceId,
        currentWorkspaceLayout,
        { currentAgentId },
      ),
  });

  syncDynamicContributions();
  const unsubscribeStore = subscribeSettingsStore(syncDynamicContributions);

  const removeComposerSwarmPillItem = client.addComposerPillItem({
    id: "composer-swarm-dashboard-pill",
    title: swarmMessages.message("composerPill.title"),
    Component: BoundComposerSwarmPill,
  });

  const removeScreen = client.addScreen({
    id: SETTINGS_ID,
    title: messages.message("settings.title"),
    Component: TeamMainScreen,
  });

  const removeSidebarItem = client.addSidebarHeaderItem({
    id: SETTINGS_ID,
    title: messages.message("settings.title"),
    Component: TeamSidebarItem,
  });

  const removeSettingsScreen = client.addSettingsScreen({
    id: SETTINGS_ID,
    title: messages.message("settings.title"),
    icon: TEAM_MANAGER_ICON,
    Component: TeamSettingsScreen,
  });

  const removeAgentPanel = client.addAgentPanel({
    id: "team-status",
    title: messages.message("panel.title"),
    icon: TEAM_MANAGER_ICON,
    Component: TeamAgentPanel,
  });

  const removeSwarmDashboardPanel = client.addAgentPanel({
    id: SWARM_DASHBOARD_PANEL_ID,
    title: swarmMessages.message("dashboard.panelTitle"),
    icon: TEAM_MANAGER_ICON,
    locations: ["explorer", "workspace"],
    minWidth: 360,
    params: SwarmDashboardParamsSchema,
    Component: BoundSwarmDashboardPanel,
  });

  const removeWorkspacePanel = client.addWorkspacePanel({
    id: "team-workspace",
    title: messages.message("panel.workspaceTitle"),
    icon: TEAM_MANAGER_ICON,
    Component: TeamWorkspacePanel,
  });

  const removeWorkspaceTeamBadge = client.addWorkspaceRowBadgeItem({
    id: "workspace-team-badge",
    title: swarmMessages.message("badge.title"),
    icon: TEAM_MANAGER_ICON,
    Component: BoundWorkspaceTeamBadgeItem,
  });

  const removeOpenSettingsCommand = client.addCommandCenterItem({
    id: "open-team-settings",
    title: messages.message("commands.openSettingsTitle"),
    icon: "Settings",
    keywords: ["team", "commander", "preset", "settings", "团队", "指挥", "设置"],
    context: "global",
    onSelect({ openSettings }) {
      openSettings(SETTINGS_ID);
    },
  });

  const removeOpenPanelCommand = client.addCommandCenterItem({
    id: "open-team-workspace-panel",
    title: messages.message("commands.openWorkspacePanelTitle"),
    icon: TEAM_MANAGER_ICON,
    keywords: ["team", "roster", "subagent", "status", "团队", "名册", "状态"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("team-workspace");
    },
  });

  const removeOpenSwarmDashboardCommand = client.addCommandCenterItem({
    id: "open-swarm-dashboard",
    title: swarmMessages.message("commands.openSwarmDashboardTitle"),
    icon: TEAM_MANAGER_ICON,
    keywords: ["swarm", "dashboard", "board", "tasks", "团队", "仪表盘", "任务板"],
    context: "agent",
    async onSelect(context) {
      const { agent, workspace, rpc, workspaceLayout, openPanel } = context;
      const nav = (
        context as {
          readonly navigation?: {
            readonly openWorkspace?: (input: {
              readonly workspaceId: string;
              readonly focusHost?: boolean;
            }) => void;
          };
        }
      ).navigation;
      const target = await resolveDashboardRootTarget(
        rpc,
        workspace.id,
        agent.id,
        agent.cwd,
      );
      if (!target) {
        throw new Error(
          client.i18n.t(swarmMessages, "panel.slashDashboardNoRootCommander"),
        );
      }
      openDashboardForRootTarget(target, workspace.id, workspaceLayout, {
        currentAgentId: agent.id,
        openCurrentSessionPanel: (panelId, opts) => {
          openPanel(panelId, opts);
        },
        navigation: nav,
      });
    },
  });

  const removeToggleSessionCommand = client.addCommandCenterItem({
    id: "toggle-session-team-mode",
    title: messages.message("commands.toggleSessionTitle"),
    icon: TEAM_MANAGER_ICON,
    keywords: ["team", "toggle", "commander", "session", "团队", "切换", "指挥"],
    context: "agent",
    async onSelect({ rpc, workspace, agent }) {
      const outcome = await runWithSessionActionLock(agent.id, async () => {
        const sessionState = await rpc(getSessionTeamStateRpc, {
          agentId: agent.id,
          workspaceId: workspace.id,
          cwd: agent.cwd,
        });
        const plan = planToggleSessionTeamMode(sessionState);
        if (plan.kind === "error") {
          if (plan.code === "global-disabled") {
            throw new Error(
              client.i18n.t(messages, "commands.toggleGlobalDisabled"),
            );
          }
          if (plan.code === "member-cannot-switch") {
            throw new Error(
              client.i18n.t(messages, "commands.toggleBlockedMember"),
            );
          }
          if (plan.code === "conflict-cannot-switch") {
            throw new Error(
              client.i18n.t(messages, "commands.toggleBlockedConflict", {
                reason: formatConflictReasonForClient(
                  client,
                  plan.conflictReason,
                ),
              }),
            );
          }
          if (plan.code === "unmanaged-child-confirm-required") {
            throw new Error(
              client.i18n.t(messages, "commands.toggleUnmanagedChildConfirm"),
            );
          }
          throw new Error(
            client.i18n.t(messages, "commands.toggleBlockedUnsupported"),
          );
        }

        const result = await rpc(setSessionTeamModeRpc, plan.input);
        notifySessionStateRefresh(agent.id);
        if (!result.ok) {
          throw new Error(
            result.error ??
              client.i18n.t(
                messages,
                "settings.general.reloadIdleSessionsFallbackError",
              ),
          );
        }
      });
      if (!outcome.acquired) {
        throw new Error(
          client.i18n.t(messages, "commands.sessionActionInProgress"),
        );
      }
    },
  });

  const removeSlashCommand = client.addSlashCommand({
    name: "team",
    description: messages.message("slash.description"),
    argumentHint: messages.message("slash.argumentHint"),
    context: "agent",
    async onSubmit(context) {
      const {
        args,
        workspace,
        agent,
        rpc,
        workspaceLayout,
        openPanel,
        openSettings,
      } = context;
      const nav = (
        context as {
          readonly navigation?: {
            readonly openWorkspace?: (input: {
              readonly workspaceId: string;
              readonly focusHost?: boolean;
            }) => void;
          };
        }
      ).navigation;
      const settingsResult = await readHostTeamSettings(rpc);
      if (
        (!settingsResult.ok || settingsResult.fromCache === true) &&
        slashArgsRequireHostPresets(args)
      ) {
        throw new Error(client.i18n.t(messages, "slash.settingsReadFailed"));
      }
      const settings = settingsResult.values;
      const parsed = resolveTeamSlashCommand(args, settings.presets);

      if (parsed.kind === "panel") {
        if (workspaceLayout?.open) {
          workspaceLayout.open({
            panelId: "team-status",
            params: { agentId: agent.id },
          });
        } else {
          openPanel("team-status");
        }
        return;
      }

      if (parsed.kind === "dashboard") {
        const target = await resolveDashboardRootTarget(
          rpc,
          workspace.id,
          agent.id,
          agent.cwd,
        );
        if (!target) {
          throw new Error(
            client.i18n.t(swarmMessages, "panel.slashDashboardNoRootCommander"),
          );
        }
        openDashboardForRootTarget(target, workspace.id, workspaceLayout, {
          currentAgentId: agent.id,
          openCurrentSessionPanel: (panelId, opts) => {
            openPanel(panelId, opts);
          },
          navigation: nav,
        });
        return;
      }

      if (parsed.kind === "settings") {
        openSettings(SETTINGS_ID);
        return;
      }

      if (parsed.kind === "invalid") {
        throw new Error(
          client.i18n.t(messages, "slash.invalidArgs", { arg: parsed.raw }),
        );
      }

      const outcome = await runWithSessionActionLock(agent.id, async () => {
        const sessionState = await rpc(getSessionTeamStateRpc, {
          agentId: agent.id,
          workspaceId: workspace.id,
          cwd: agent.cwd,
        });

        const plan = planTeamSlashExecution(
          parsed,
          sessionState,
          settings.presets,
        );

        if (plan.kind === "error") {
          if (plan.code === "invalid-args") {
            throw new Error(
              client.i18n.t(messages, "slash.invalidArgs", {
                arg: plan.raw ?? args.trim(),
              }),
            );
          }
          if (plan.code === "preset-not-found") {
            throw new Error(
              client.i18n.t(messages, "slash.presetNotFound", {
                presetId: plan.presetId ?? "",
              }),
            );
          }
          if (plan.code === "prune-requires-commander") {
            throw new Error(
              client.i18n.t(messages, "slash.pruneRequiresCommander"),
            );
          }
          if (plan.code === "reset-requires-commander") {
            throw new Error(
              client.i18n.t(messages, "slash.resetOverridesRequiresCommander"),
            );
          }
          if (plan.code === "member-cannot-switch") {
            throw new Error(
              client.i18n.t(messages, "slash.memberCannotSwitchMode"),
            );
          }
          if (plan.code === "conflict-cannot-switch") {
            throw new Error(
              client.i18n.t(messages, "slash.conflictCannotSwitchMode", {
                reason: formatConflictReasonForClient(
                  client,
                  plan.conflictReason,
                ),
              }),
            );
          }
          if (plan.code === "unmanaged-child-confirm-required") {
            throw new Error(
              client.i18n.t(messages, "slash.unmanagedChildConfirmRequired"),
            );
          }
          if (plan.code === "global-disabled") {
            throw new Error(client.i18n.t(messages, "slash.globalDisabled"));
          }
          throw new Error(
            client.i18n.t(messages, "slash.unsupportedSessionKind"),
          );
        }

        if (plan.kind === "reset-overrides") {
          const cleared = await rpc(clearSessionOverridesRpc, {
            agentId: plan.agentId,
            clearAll: true,
          });
          notifySessionStateRefresh(agent.id);
          if (!cleared.ok && cleared.error) {
            throw new Error(cleared.error);
          }
          return;
        }

        if (plan.kind === "prune") {
          const result = await rpc(archiveStaleSubagentsRpc, {
            commanderId: plan.commanderId,
          });
          notifySessionStateRefresh(agent.id);
          if (!result.ok || result.failedCount > 0) {
            const errorMessage =
              result.error ??
              client.i18n.t(
                messages,
                "settings.general.archiveStaleSubagentsFallbackError",
              );
            if (result.failedCount > 0) {
              throw new Error(
                client.i18n.t(
                  messages,
                  "settings.general.archiveStaleSubagentsPartialErrorToast",
                  {
                    archived: result.archivedCount,
                    failed: result.failedCount,
                    error: errorMessage,
                  },
                ),
              );
            }
            throw new Error(
              client.i18n.t(
                messages,
                "settings.general.archiveStaleSubagentsErrorToast",
                { error: errorMessage },
              ),
            );
          }
          return;
        }

        if (plan.kind === "set-mode") {
          const result = await rpc(setSessionTeamModeRpc, plan.input);
          notifySessionStateRefresh(agent.id);
          if (!result.ok) {
            throw new Error(
              result.error ??
                client.i18n.t(
                  messages,
                  "settings.general.reloadIdleSessionsFallbackError",
                ),
            );
          }
        }
      });

      if (!outcome.acquired) {
        throw new Error(
          client.i18n.t(messages, "commands.sessionActionInProgress"),
        );
      }
    },
  });

  const removeRosterTimelineTransformer = client.addTimelineTransformer({
    id: "team-roster-call",
    query: { itemType: "tool_call" },
    transform: transformRosterToolCall,
  });

  const removeRosterTimelineRenderer = client.addTimelineRenderer({
    kind: ROSTER_TIMELINE_KIND,
    version: ROSTER_TIMELINE_VERSION,
    schema: RosterTimelineItemDataSchema,
    Component: TeamRosterTimelineCard,
  });

  const removeTeamToolTimelineTransformer = client.addTimelineTransformer({
    id: "team-tool-call",
    query: { itemType: "tool_call" },
    transform: transformTeamToolCall,
  });

  const removeTeamToolTimelineRenderer = client.addTimelineRenderer({
    kind: TEAM_TOOL_TIMELINE_KIND,
    version: TEAM_TOOL_TIMELINE_VERSION,
    schema: TeamToolTimelineItemDataSchema,
    Component: TeamToolTimelineRow,
  });

  return () => {
    disposed = true;
    unsubscribeStore();
    if (removeComposerItem) {
      const remover = removeComposerItem;
      removeComposerItem = null;
      void remover();
    }
    if (removeComposerPillItem) {
      const remover = removeComposerPillItem;
      removeComposerPillItem = null;
      void remover();
    }
    void removeComposerSwarmPillItem();
    void removeTeamToolTimelineRenderer();
    void removeTeamToolTimelineTransformer();
    void removeRosterTimelineRenderer();
    void removeRosterTimelineTransformer();
    void removeSlashCommand();
    void removeToggleSessionCommand();
    void removeOpenSwarmDashboardCommand();
    void removeOpenPanelCommand();
    void removeOpenSettingsCommand();
    void removeWorkspaceTeamBadge();
    void removeWorkspacePanel();
    void removeSwarmDashboardPanel();
    void removeAgentPanel();
    void removeSettingsScreen();
    void removeSidebarItem();
    void removeScreen();
    workspaceBadgeRegistry.dispose();
    swarmDashboardPresenceRegistry.clear();
    unbindStore();
  };
}
