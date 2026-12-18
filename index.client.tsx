import type { PluginCleanup } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { ComposerTeamControl } from "./client/composer-control.tsx";
import { messages } from "./client/messages.ts";
import { transformRosterToolCall } from "./client/roster-timeline-model.ts";
import { TeamRosterTimelineCard } from "./client/roster-timeline.tsx";
import { TeamMainScreen, TeamSettingsScreen } from "./client/settings-screen.tsx";
import {
  bindSettingsStore,
  getSettingsStoreSnapshot,
  patchTeamSettings,
  subscribeSettingsStore,
} from "./client/settings-store.ts";
import { TeamAgentPanel, TeamWorkspacePanel } from "./client/team-panel.tsx";
import {
  buildComposerMetadataPatch,
  COMPOSER_AUTO_VALUE,
  COMPOSER_OFF_VALUE,
  COMPOSER_PRESET_PREFIX,
  parseTeamSlashArgs,
  updateWorkspaceOverride,
  type ComposerTeamValue,
} from "./client/team-state.ts";
import {
  archiveStaleSubagentsRpc,
  clearSessionOverridesRpc,
  getWorkspaceTeamStateRpc,
} from "./shared/contracts.ts";
import { TEAM_MANAGER_ICON } from "./shared/icon.ts";
import { resolveEffectiveTeamConfig } from "./shared/policy.ts";
import {
  ROSTER_TIMELINE_KIND,
  ROSTER_TIMELINE_VERSION,
  RosterTimelineItemDataSchema,
} from "./shared/roster-timeline.ts";
import { METADATA_KEYS, SETTINGS_ID } from "./shared/settings.ts";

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

  const unbindStore = bindSettingsStore(client);

  const syncDynamicContributions = () => {
    if (disposed) return;
    const { values } = getSettingsStoreSnapshot();

    if (values.showComposerControl && !removeComposerItem) {
      removeComposerItem = client.addComposerItem({
        id: "team-mode",
        Component: ComposerTeamControl,
      });
    } else if (!values.showComposerControl && removeComposerItem) {
      const remover = removeComposerItem;
      removeComposerItem = null;
      void remover();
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
    async onSelect({ paseo, workspace, agent }) {
      const { values: settings } = getSettingsStoreSnapshot();
      const effective = resolveEffectiveTeamConfig({
        settings,
        workspaceId: workspace.id,
        cwd: agent.cwd,
        metadata: agent.metadata,
        labels: agent.labels,
      });
      await paseo.agents.ref(agent.id).setMetadata({
        [METADATA_KEYS.teamEnabled]: !effective.enabled,
      });
    },
  });

  const removeSlashCommand = client.addSlashCommand({
    name: "team",
    description: messages.message("slash.description"),
    argumentHint: messages.message("slash.argumentHint"),
    context: "workspace",
    async onSubmit({ args, workspace, composers, rpc, openPanel, openSettings }) {
      const parsed = parseTeamSlashArgs(args);

      if (parsed.kind === "panel") {
        openPanel("team-workspace");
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

      const { values: settings } = getSettingsStoreSnapshot();
      const focusedComposer = composers({ focused: true })[0] ?? null;

      if (parsed.kind === "reset-overrides") {
        if (focusedComposer) {
          const directAgentId = (
            focusedComposer as { readonly agentId?: unknown }
          ).agentId;
          let targetAgentId =
            typeof directAgentId === "string" && directAgentId.trim()
              ? directAgentId.trim()
              : null;

          if (!targetAgentId && focusedComposer.context === "agent") {
            const teamState = await rpc(getWorkspaceTeamStateRpc, {
              workspaceId: workspace.id,
            }).catch(() => null);
            if (teamState) {
              const matched = teamState.agents.find(
                (item) => composers({ agentId: item.agentId })[0] === focusedComposer,
              );
              targetAgentId =
                matched?.agentId ?? teamState.activeCommanderId ?? null;
            }
          }

          if (targetAgentId) {
            const cleared = await rpc(clearSessionOverridesRpc, {
              agentId: targetAgentId,
              clearAll: true,
            });
            if (!cleared.ok && cleared.error) {
              throw new Error(cleared.error);
            }
          } else {
            await focusedComposer.setMetadata({
              [METADATA_KEYS.memberOverrides]: null,
            });
          }
        } else {
          openPanel("team-workspace");
        }
        return;
      }

      if (parsed.kind === "prune") {
        let targetCommanderId: string | null = null;
        if (focusedComposer) {
          const directAgentId = (
            focusedComposer as { readonly agentId?: unknown }
          ).agentId;
          let candidateAgentId =
            typeof directAgentId === "string" && directAgentId.trim()
              ? directAgentId.trim()
              : null;

          const teamState = await rpc(getWorkspaceTeamStateRpc, {
            workspaceId: workspace.id,
            ...(candidateAgentId ? { agentId: candidateAgentId } : {}),
          }).catch(() => null);

          if (!candidateAgentId && focusedComposer.context === "agent" && teamState) {
            const matched = teamState.agents.find(
              (item) => composers({ agentId: item.agentId })[0] === focusedComposer,
            );
            candidateAgentId =
              matched?.agentId ?? teamState.activeCommanderId ?? null;
          }

          if (candidateAgentId) {
            const agentEntry = teamState?.agents.find(
              (item) => item.agentId === candidateAgentId,
            );
            if (agentEntry) {
              targetCommanderId = agentEntry.isCommander
                ? agentEntry.agentId
                : null;
            } else if (focusedComposer.context === "agent") {
              targetCommanderId = candidateAgentId;
            }
          }
        }

        if (!targetCommanderId) {
          throw new Error(client.i18n.t(messages, "slash.pruneRequiresCommander"));
        }

        const result = await rpc(archiveStaleSubagentsRpc, {
          commanderId: targetCommanderId,
        });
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

      if (parsed.kind === "preset") {
        const matched = settings.presets.find(
          (item) => item.id.toLowerCase() === parsed.presetId.toLowerCase(),
        );
        if (!matched) {
          throw new Error(
            client.i18n.t(messages, "slash.presetNotFound", {
              presetId: parsed.presetId,
            }),
          );
        }
        if (focusedComposer) {
          const val = `${COMPOSER_PRESET_PREFIX}${matched.id}` as ComposerTeamValue;
          await focusedComposer.setMetadata(buildComposerMetadataPatch(val));
        } else {
          await patchTeamSettings((current) => ({
            workspaceOverrides: updateWorkspaceOverride(current, workspace.id, {
              enabled: true,
              presetId: matched.id,
            }).workspaceOverrides,
          }));
        }
        return;
      }

      if (parsed.kind === "on") {
        if (focusedComposer) {
          await focusedComposer.setMetadata({
            [METADATA_KEYS.teamEnabled]: true,
          });
        } else {
          await patchTeamSettings((current) => ({
            workspaceOverrides: updateWorkspaceOverride(current, workspace.id, {
              ...current.workspaceOverrides[workspace.id],
              enabled: true,
            }).workspaceOverrides,
          }));
        }
        return;
      }

      if (parsed.kind === "off") {
        if (focusedComposer) {
          await focusedComposer.setMetadata(
            buildComposerMetadataPatch(COMPOSER_OFF_VALUE),
          );
        } else {
          await patchTeamSettings((current) => ({
            workspaceOverrides: updateWorkspaceOverride(current, workspace.id, {
              ...current.workspaceOverrides[workspace.id],
              enabled: false,
            }).workspaceOverrides,
          }));
        }
        return;
      }

      // parsed.kind === "auto"
      if (focusedComposer) {
        await focusedComposer.setMetadata(
          buildComposerMetadataPatch(COMPOSER_AUTO_VALUE),
        );
      } else {
        await patchTeamSettings((current) => ({
          workspaceOverrides: updateWorkspaceOverride(
            current,
            workspace.id,
            null,
          ).workspaceOverrides,
        }));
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
