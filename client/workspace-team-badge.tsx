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
} from "./workspace-badge-store.ts";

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
      label={t(presentation.labelKey, presentation.labelParams)}
      tone={presentation.tone}
      accessibilityLabel={t(presentation.a11yKey, presentation.a11yParams)}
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
