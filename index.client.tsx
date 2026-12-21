import type { PluginCleanup } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { ComposerTeamControl } from "./client/composer-control.tsx";
import { ComposerTeamPill } from "./client/composer-team-pill.tsx";
import { messages } from "./client/messages.ts";
import { transformRosterToolCall } from "./client/roster-timeline-model.ts";
import { TeamRosterTimelineCard } from "./client/roster-timeline.tsx";
import {
  notifySessionStateRefresh,
  runWithSessionActionLock,
} from "./client/session-action-lock.ts";
import { TeamMainScreen, TeamSettingsScreen } from "./client/settings-screen.tsx";
import {
  bindSettingsStore,
  getSettingsStoreSnapshot,
  subscribeSettingsStore,
} from "./client/settings-store.ts";
import { TeamAgentPanel, TeamWorkspacePanel } from "./client/team-panel.tsx";
import {
  planTeamSlashExecution,
  planToggleSessionTeamMode,
  resolveTeamSlashCommand,
} from "./client/team-state.ts";
import {
  archiveStaleSubagentsRpc,
  clearSessionOverridesRpc,
  getSessionTeamStateRpc,
  setSessionTeamModeRpc,
  type SessionTeamStateOutput,
} from "./shared/contracts.ts";
import { TEAM_MANAGER_ICON } from "./shared/icon.ts";
import {
  ROSTER_TIMELINE_KIND,
  ROSTER_TIMELINE_VERSION,
  RosterTimelineItemDataSchema,
} from "./shared/roster-timeline.ts";
import { SETTINGS_ID } from "./shared/settings.ts";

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

  syncDynamicContributions();
  const unsubscribeStore = subscribeSettingsStore(syncDynamicContributions);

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

  const removeWorkspacePanel = client.addWorkspacePanel({
    id: "team-workspace",
    title: messages.message("panel.workspaceTitle"),
    icon: TEAM_MANAGER_ICON,
    Component: TeamWorkspacePanel,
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
    async onSubmit({
      args,
      workspace,
      agent,
      rpc,
      workspaceLayout,
      openPanel,
      openSettings,
    }) {
      const { values: settings } = getSettingsStoreSnapshot();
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
    void removeRosterTimelineRenderer();
    void removeRosterTimelineTransformer();
    void removeSlashCommand();
    void removeToggleSessionCommand();
    void removeOpenPanelCommand();
    void removeOpenSettingsCommand();
    void removeWorkspacePanel();
    void removeAgentPanel();
    void removeSettingsScreen();
    void removeSidebarItem();
    void removeScreen();
    unbindStore();
  };
}
