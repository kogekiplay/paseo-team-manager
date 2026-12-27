import {
  useTranslation,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import type { ComponentType } from "react";
import { useCallback, useSyncExternalStore } from "react";
import type { WorkspaceTeamBadge } from "../shared/contracts.ts";
import { swarmMessages } from "./swarm-translations.ts";
import {
  deriveWorkspaceRowBadgePresentation,
  type WorkspaceBadgeHostStore,
  type WorkspaceBadgeRegistry,
  type WorkspaceRowBadgePresentation,
} from "./workspace-badge-store.ts";

type SwarmTranslator = ReturnType<
  typeof useTranslation<(typeof swarmMessages)["resources"]["en"]>
>["t"];

function formatWorkspaceBadgeLabel(
  t: SwarmTranslator,
  presentation: WorkspaceRowBadgePresentation,
): string {
  switch (presentation.labelKey) {
    case "badge.runningAndAttentionShort":
      return t("badge.runningAndAttentionShort", presentation.labelParams);
    case "badge.attentionShort":
      return t("badge.attentionShort", presentation.labelParams);
    case "badge.runningShort":
      return t("badge.runningShort", presentation.labelParams);
    case "badge.activeRunsShort":
      return t("badge.activeRunsShort", presentation.labelParams);
    case "badge.drainingShort":
      return t("badge.drainingShort");
  }
}

function formatWorkspaceBadgeA11y(
  t: SwarmTranslator,
  presentation: WorkspaceRowBadgePresentation,
): string {
  switch (presentation.a11yKey) {
    case "badge.a11yAttention":
      return t("badge.a11yAttention", presentation.a11yParams);
    case "badge.a11yRunning":
      return t("badge.a11yRunning", presentation.a11yParams);
    case "badge.a11yRunningMembersOnly":
      return t("badge.a11yRunningMembersOnly", presentation.a11yParams);
    case "badge.a11yActiveRuns":
      return t("badge.a11yActiveRuns", presentation.a11yParams);
    case "badge.a11yDraining":
      return t("badge.a11yDraining", presentation.a11yParams);
  }
}

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_BADGE = (): WorkspaceTeamBadge | null => null;

export interface WorkspaceTeamBadgeItemProps
  extends PluginWorkspaceRowBadgeItemProps {
  readonly registry?: WorkspaceBadgeRegistry;
  readonly store?: WorkspaceBadgeHostStore | null;
}

export function WorkspaceTeamBadgeItem({
  workspaceId,
  host,
  registry,
  store: storeOverride,
}: WorkspaceTeamBadgeItemProps) {
  const { t } = useTranslation(swarmMessages);
  const store =
    storeOverride !== undefined
      ? storeOverride
      : (registry?.getOrCreateStore(host.id) ?? null);

  const subscribe = store ? store.subscribe : NOOP_SUBSCRIBE;
  const getSnapshot = useCallback(
    () => (store ? store.getWorkspaceBadge(workspaceId) : null),
    [store, workspaceId],
  );

  const badge = useSyncExternalStore(
    subscribe,
    store ? getSnapshot : EMPTY_BADGE,
  );

  const presentation = deriveWorkspaceRowBadgePresentation(badge);
  if (!presentation || !presentation.visible) {
    return null;
  }

  return (
    <WorkspaceRowBadge
      icon={presentation.icon}
      label={formatWorkspaceBadgeLabel(t, presentation)}
      tone={presentation.tone}
      accessibilityLabel={formatWorkspaceBadgeA11y(t, presentation)}
    />
  );
}

/**
 * Binds `<WorkspaceTeamBadgeItem>` to a specific `contribute(client)` host
 * registry so multiple hosts never share or overwrite each other's badge store.
 */
export function createWorkspaceTeamBadgeItem(
  registry: WorkspaceBadgeRegistry,
): ComponentType<PluginWorkspaceRowBadgeItemProps> {
  return function BoundWorkspaceTeamBadgeItem(
    props: PluginWorkspaceRowBadgeItemProps,
  ) {
    return <WorkspaceTeamBadgeItem {...props} registry={registry} />;
  };
}
