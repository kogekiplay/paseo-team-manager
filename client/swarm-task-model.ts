import type { PluginHostNavigationActions } from "@getpaseo/plugin/client";
import type {
  SwarmPendingReason,
  SwarmTaskParticipantSummary,
  SwarmWaitingRef,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import type { SwarmTaskSettlement } from "../shared/swarm-mode.ts";

export const SWARM_DASHBOARD_PANEL_ID = "swarm-dashboard";
export const SWARM_TASK_HIGHLIGHT_DURATION_MS = 2_400;

export type NormalizedSwarmDependency =
  | {
      readonly id: string;
      readonly kind: "task";
      readonly taskId: string;
      readonly label: string;
      readonly existsOnBoard: boolean;
      readonly source: "waitingRefs" | "dependsOn" | "legacyWaitingOn";
    }
  | {
      readonly id: string;
      readonly kind: "contract";
      readonly contractKey: string;
      readonly version: number | null;
      readonly label: string;
      readonly source: "waitingRefs" | "legacyWaitingOn";
    }
  | {
      readonly id: string;
      readonly kind: "external";
      readonly label: string;
      readonly source: "waitingRefs" | "legacyWaitingOn";
    };

function normalizeIdToken(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseLegacyWaitingOnTokens(
  waitingOn: string,
  boardTaskIds?: ReadonlySet<string>,
): readonly NormalizedSwarmDependency[] {
  const trimmed = waitingOn.trim();
  if (!trimmed) return [];

  // Exact match to a known taskId on board
  if (boardTaskIds?.has(trimmed)) {
    return [
      {
        id: `task:${trimmed}`,
        kind: "task",
        taskId: trimmed,
        label: trimmed,
        existsOnBoard: true,
        source: "legacyWaitingOn",
      },
    ];
  }

  // Split comma/semicolon-separated legacy tokens when any token is recognizable
  const rawParts = trimmed
    .split(/[,;\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (rawParts.length === 0) return [];

  const parsed: NormalizedSwarmDependency[] = [];
  for (const part of rawParts) {
    const taskPrefixMatch = /^task\s*:\s*(\S+)$/i.exec(part);
    if (taskPrefixMatch?.[1]) {
      const taskId = taskPrefixMatch[1].trim();
      parsed.push({
        id: `task:${taskId}`,
        kind: "task",
        taskId,
        label: taskId,
        existsOnBoard: boardTaskIds ? boardTaskIds.has(taskId) : true,
        source: "legacyWaitingOn",
      });
      continue;
    }

    const contractPrefixMatch = /^contract\s*:\s*([^@\s]+)(?:@v?(\d+))?$/i.exec(
      part,
    );
    if (contractPrefixMatch?.[1]) {
      const contractKey = contractPrefixMatch[1].trim();
      const version =
        contractPrefixMatch[2] !== undefined
          ? Number.parseInt(contractPrefixMatch[2], 10)
          : null;
      const safeVersion =
        version !== null && Number.isFinite(version) ? version : null;
      parsed.push({
        id: `contract:${contractKey}:${safeVersion ?? "any"}`,
        kind: "contract",
        contractKey,
        version: safeVersion,
        label:
          safeVersion !== null
            ? `${contractKey}@v${safeVersion}`
            : contractKey,
        source: "legacyWaitingOn",
      });
      continue;
    }

    if (boardTaskIds?.has(part)) {
      parsed.push({
        id: `task:${part}`,
        kind: "task",
        taskId: part,
        label: part,
        existsOnBoard: true,
        source: "legacyWaitingOn",
      });
      continue;
    }

    parsed.push({
      id: `external:${part}`,
      kind: "external",
      label: part,
      source: "legacyWaitingOn",
    });
  }

  return parsed;
}

function mapWaitingRef(
  ref: SwarmWaitingRef,
  boardTaskIds?: ReadonlySet<string>,
): NormalizedSwarmDependency | null {
  if (ref.kind === "task") {
    const taskId = normalizeIdToken(ref.taskId);
    if (!taskId) return null;
    return {
      id: `task:${taskId}`,
      kind: "task",
      taskId,
      label: taskId,
      existsOnBoard: boardTaskIds ? boardTaskIds.has(taskId) : true,
      source: "waitingRefs",
    };
  }
  if (ref.kind === "contract") {
    const contractKey = normalizeIdToken(ref.contractKey);
    if (!contractKey) return null;
    const version =
      typeof ref.version === "number" && Number.isFinite(ref.version)
        ? Math.trunc(ref.version)
        : null;
    return {
      id: `contract:${contractKey}:${version ?? "any"}`,
      kind: "contract",
      contractKey,
      version,
      label: version !== null ? `${contractKey}@v${version}` : contractKey,
      source: "waitingRefs",
    };
  }
  const label = normalizeIdToken(ref.label);
  if (!label) return null;
  return {
    id: `external:${label}`,
    kind: "external",
    label,
    source: "waitingRefs",
  };
}

/**
 * Normalizes a task's dependencies for clickable UI badges.
 * Priority:
 * 1. Structured `waitingRefs` (v0.18.0+)
 * 2. Remaining `dependsOn` task IDs not already in `waitingRefs`
 * 3. Legacy plain-text `waitingOn` degradation when `waitingRefs` is absent/empty
 */
export function normalizeTaskDependencies(
  task: Pick<WorkspaceSwarmTaskSummary, "dependsOn" | "waitingOn" | "waitingRefs">,
  boardTaskIds?: ReadonlySet<string>,
): readonly NormalizedSwarmDependency[] {
  const result: NormalizedSwarmDependency[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: NormalizedSwarmDependency | null) => {
    if (!item || seen.has(item.id)) return;
    seen.add(item.id);
    result.push(item);
  };

  const hasWaitingRefs =
    Array.isArray(task.waitingRefs) && task.waitingRefs.length > 0;

  if (hasWaitingRefs && task.waitingRefs) {
    for (const ref of task.waitingRefs) {
      pushUnique(mapWaitingRef(ref, boardTaskIds));
    }
  }

  for (const depTaskIdRaw of task.dependsOn ?? []) {
    const depTaskId = normalizeIdToken(depTaskIdRaw);
    if (!depTaskId) continue;
    pushUnique({
      id: `task:${depTaskId}`,
      kind: "task",
      taskId: depTaskId,
      label: depTaskId,
      existsOnBoard: boardTaskIds ? boardTaskIds.has(depTaskId) : true,
      source: "dependsOn",
    });
  }

  if (!hasWaitingRefs && typeof task.waitingOn === "string" && task.waitingOn.trim()) {
    for (const legacy of parseLegacyWaitingOnTokens(task.waitingOn, boardTaskIds)) {
      pushUnique(legacy);
    }
  }

  return result;
}

export type SwarmTaskGroupKey = "active" | "pending" | "blocked" | "done";

export function classifySwarmTaskGroup(
  status: WorkspaceSwarmTaskSummary["status"],
): SwarmTaskGroupKey {
  if (status === "in_progress" || status === "claimed") return "active";
  if (status === "pending") return "pending";
  if (status === "blocked") return "blocked";
  return "done";
}

const VISIBLE_PARTICIPANT_LIMIT = 3;

export interface SwarmTaskPriorityBadge {
  /** 0 to 9. The pool assigns higher values first, so P9 is the most urgent. */
  readonly value: number;
  readonly label: string;
}

export interface SwarmTaskCollaborationModel {
  /** Every listed participant, with failed and revoked ones last. */
  readonly participants: readonly SwarmTaskParticipantSummary[];
  /** The first three of `participants`, for the avatar row. */
  readonly visibleParticipants: readonly SwarmTaskParticipantSummary[];
  /** The N in "+N", including participants the server counted but did not list. */
  readonly overflowCount: number;
  readonly participantCount: number;
  readonly submittedCount: number;
  readonly maxParticipants: number | null;
  readonly settlement: SwarmTaskSettlement;
  /** Submissions needed to settle the task or, under `review`, to start the review. */
  readonly quorumTarget: number | null;
}

export interface SwarmTaskCardModel {
  readonly group: SwarmTaskGroupKey;
  /** Set only in the pending group. */
  readonly pendingReason: SwarmPendingReason | null;
  /** Set only in the pending group. */
  readonly priorityBadge: SwarmTaskPriorityBadge | null;
  /** Null for exclusive tasks, which keep the single-owner card. */
  readonly collaboration: SwarmTaskCollaborationModel | null;
}

function hasLeftTask(participant: SwarmTaskParticipantSummary): boolean {
  return participant.status === "failed" || participant.status === "revoked";
}

/** The seats and settlement of a collaborative task. Null for a single-worker task. */
export function buildSwarmTaskCollaboration(
  task: Pick<
    WorkspaceSwarmTaskSummary,
    | "claimMode"
    | "participants"
    | "participantCount"
    | "submittedCount"
    | "maxParticipants"
    | "settlement"
    | "quorum"
  >,
): SwarmTaskCollaborationModel | null {
  if (task.claimMode !== "collaborative") return null;
  const listed = task.participants ?? [];
  const current = listed.filter((participant) => !hasLeftTask(participant));
  // A failed or revoked seat must not push a working participant into "+N".
  const participants = [...current, ...listed.filter(hasLeftTask)];
  const visibleParticipants = participants.slice(0, VISIBLE_PARTICIPANT_LIMIT);
  const participantCount = task.participantCount ?? current.length;
  const maxParticipants = task.maxParticipants ?? null;
  const settlement = task.settlement ?? "all";

  return {
    participants,
    visibleParticipants,
    overflowCount:
      Math.max(participants.length, participantCount) - visibleParticipants.length,
    participantCount,
    submittedCount:
      task.submittedCount ??
      current.filter((participant) => participant.status === "submitted").length,
    maxParticipants,
    settlement,
    // Same rule the server settles by: everyone for `all`, otherwise the quorum or 1.
    quorumTarget: settlement === "all" ? maxParticipants : (task.quorum ?? 1),
  };
}

/**
 * Pool and collaboration data for one task card. Tasks without pool fields
 * (older servers, legacy exclusive tasks) get nulls and render as before.
 */
export function buildSwarmTaskCardModel(
  task: WorkspaceSwarmTaskSummary,
): SwarmTaskCardModel {
  const group = classifySwarmTaskGroup(task.status);
  const isPending = group === "pending";
  return {
    group,
    pendingReason: isPending ? (task.pendingReason ?? null) : null,
    priorityBadge:
      isPending && task.priority !== undefined
        ? { value: task.priority, label: `P${task.priority}` }
        : null,
    collaboration: buildSwarmTaskCollaboration(task),
  };
}

export interface TaskJumpResolution {
  readonly found: boolean;
  readonly taskId: string;
  readonly targetGroup: SwarmTaskGroupKey | null;
  readonly shouldExpandFinished: boolean;
  readonly shouldSwitchToTasksView: boolean;
}

export function resolveTaskJumpTarget(
  tasks: readonly Pick<WorkspaceSwarmTaskSummary, "taskId" | "status">[],
  targetTaskId: string,
): TaskJumpResolution {
  const normalized = normalizeIdToken(targetTaskId);
  if (!normalized) {
    return {
      found: false,
      taskId: "",
      targetGroup: null,
      shouldExpandFinished: false,
      shouldSwitchToTasksView: false,
    };
  }
  const matched = tasks.find((task) => task.taskId === normalized);
  if (!matched) {
    return {
      found: false,
      taskId: normalized,
      targetGroup: null,
      shouldExpandFinished: false,
      shouldSwitchToTasksView: false,
    };
  }
  const group = classifySwarmTaskGroup(matched.status);
  return {
    found: true,
    taskId: matched.taskId,
    targetGroup: group,
    shouldExpandFinished: group === "done",
    shouldSwitchToTasksView: true,
  };
}

export interface TaskHighlightState {
  readonly taskId: string | null;
  readonly nonce: number;
}

export const INITIAL_TASK_HIGHLIGHT_STATE: TaskHighlightState = {
  taskId: null,
  nonce: 0,
};

/**
 * Triggers a highlight on `taskId`. Always increments `nonce`, so repeated
 * clicks on the same `taskId` still produce a distinct state and re-trigger
 * highlight animations / reset auto-clear timers cleanly.
 */
export function triggerTaskHighlight(
  prev: TaskHighlightState,
  taskId: string,
): TaskHighlightState {
  const normalized = normalizeIdToken(taskId);
  if (!normalized) return prev;
  return {
    taskId: normalized,
    nonce: prev.nonce + 1,
  };
}

/**
 * Clears the highlight only if no newer highlight has been triggered since `nonce`.
 */
export function clearTaskHighlightIfMatching(
  prev: TaskHighlightState,
  nonce: number,
): TaskHighlightState {
  if (prev.nonce !== nonce) return prev;
  if (prev.taskId === null) return prev;
  return {
    taskId: null,
    nonce: prev.nonce,
  };
}

export interface SwarmAgentNavigationTarget {
  readonly agentId: string | null | undefined;
  readonly ownerWorkspaceId?: string | null;
  readonly ownerNavigable?: boolean;
  readonly currentWorkspaceId: string;
  readonly fallbackWorkspaceId?: string | null;
  readonly serverId?: string | null;
}

export interface SwarmWorkspaceLayoutLike {
  open(
    target: {
      panelId: string;
      params?: Readonly<Record<string, string | number | undefined>>;
    },
    options?: {
      placement?:
        | { type: "focused" }
        | { type: "pane"; paneId: string }
        | { type: "beside" }
        | {
            type: "split";
            paneId: string;
            side: "left" | "right" | "top" | "bottom";
            size?: number;
          }
        | { type: "explorer" };
      intent?: "reveal" | "background" | "new";
    },
  ): { readonly tabId: string; readonly paneId: string | null };
  focus?(tabId: string): void;
  move?(
    tabId: string,
    placement:
      | { type: "focused" }
      | { type: "pane"; paneId: string }
      | { type: "beside" }
      | {
          type: "split";
          paneId: string;
          side: "left" | "right" | "top" | "bottom";
          size?: number;
        }
      | { type: "explorer" },
  ): { readonly tabId: string; readonly paneId: string | null };
  get?(): {
    readonly panes: readonly {
      readonly id: string;
      readonly kind: "main" | "explorer";
      readonly tabIds: readonly string[];
      readonly activeTabId: string | null;
    }[];
    readonly tabs: readonly {
      readonly id: string;
      readonly paneId: string | null;
      readonly panelId: string;
      readonly params: Readonly<Record<string, string | number | undefined>>;
    }[];
    readonly focusedPaneId: string | null;
    readonly focusedTabId: string | null;
  };
}

/**
 * Strictly aligns with `@getpaseo/plugin` 0.22.3 `PluginHostNavigationActions`:
 * - `openAgent({ agentId, serverId?, focusHost? })`
 * - `openWorkspace({ workspaceId, serverId?, focusHost? })`
 */
export interface SwarmNavigationCapabilities {
  readonly openAgent?: PluginHostNavigationActions["openAgent"];
  readonly openWorkspace?: PluginHostNavigationActions["openWorkspace"];
  readonly workspaceLayout?: Pick<SwarmWorkspaceLayoutLike, "open">;
  readonly serverId?: string;
  readonly focusHost?: boolean;
}

export type SwarmAgentNavigationResult =
  | {
      readonly ok: true;
      readonly method:
        | "navigation.openAgent"
        | "workspaceLayout.open"
        | "navigation.openWorkspace";
      readonly degradedToWorkspace: boolean;
      readonly agentId: string;
      readonly workspaceId: string;
      readonly isCrossWorkspace: boolean;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "missing_agent"
        | "not_navigable"
        | "navigation_unavailable"
        | "error";
      readonly agentId: string;
      readonly workspaceId: string;
      readonly isCrossWorkspace: boolean;
      readonly detail?: string;
    };

export function isCrossWorkspaceOwner(
  target: Pick<
    SwarmAgentNavigationTarget,
    "ownerWorkspaceId" | "currentWorkspaceId" | "fallbackWorkspaceId"
  >,
): boolean {
  const effectiveWorkspaceId =
    normalizeIdToken(target.ownerWorkspaceId) ||
    normalizeIdToken(target.fallbackWorkspaceId) ||
    normalizeIdToken(target.currentWorkspaceId);
  const currentWorkspaceId = normalizeIdToken(target.currentWorkspaceId);
  return Boolean(
    effectiveWorkspaceId &&
      currentWorkspaceId &&
      effectiveWorkspaceId !== currentWorkspaceId,
  );
}

/**
 * Works out where `navigateToSwarmAgent` ends up, without opening anything. Only
 * a call that throws can still change the outcome.
 */
function planSwarmAgentNavigation(
  target: SwarmAgentNavigationTarget,
  capabilities: SwarmNavigationCapabilities,
): SwarmAgentNavigationResult {
  const agentId = normalizeIdToken(target.agentId);
  const currentWorkspaceId = normalizeIdToken(target.currentWorkspaceId);
  const effectiveWorkspaceId =
    normalizeIdToken(target.ownerWorkspaceId) ||
    normalizeIdToken(target.fallbackWorkspaceId) ||
    currentWorkspaceId;
  const crossWorkspace = Boolean(
    effectiveWorkspaceId &&
      currentWorkspaceId &&
      effectiveWorkspaceId !== currentWorkspaceId,
  );
  const destination = {
    agentId,
    workspaceId: effectiveWorkspaceId,
    isCrossWorkspace: crossWorkspace,
  };

  if (!agentId) {
    return { ok: false, reason: "missing_agent", ...destination };
  }
  if (target.ownerNavigable === false) {
    return { ok: false, reason: "not_navigable", ...destination };
  }
  if (typeof capabilities.openAgent === "function") {
    return {
      ok: true,
      method: "navigation.openAgent",
      degradedToWorkspace: false,
      ...destination,
    };
  }
  if (crossWorkspace && typeof capabilities.openWorkspace === "function") {
    return {
      ok: true,
      method: "navigation.openWorkspace",
      degradedToWorkspace: true,
      ...destination,
    };
  }
  if (
    !crossWorkspace &&
    typeof capabilities.workspaceLayout?.open === "function"
  ) {
    return {
      ok: true,
      method: "workspaceLayout.open",
      degradedToWorkspace: false,
      ...destination,
    };
  }
  return { ok: false, reason: "navigation_unavailable", ...destination };
}

/**
 * Whether `navigateToSwarmAgent` can open the session itself with the same
 * arguments. Getting only as far as its workspace doesn't count.
 */
export function canOpenSwarmAgentSession(
  target: SwarmAgentNavigationTarget,
  capabilities: SwarmNavigationCapabilities,
): boolean {
  const plan = planSwarmAgentNavigation(target, capabilities);
  return plan.ok && !plan.degradedToWorkspace;
}

/**
 * Navigates to a Swarm task owner's agent session using exact SDK 0.22.3
 * `PluginHostNavigationActions` signatures (`{ agentId, serverId?, focusHost? }`
 * for `openAgent` and `{ workspaceId, serverId?, focusHost? }` for `openWorkspace`).
 * Never throws; returns a discriminated result so callers can surface accurate
 * toasts (including when falling back to workspace-only navigation).
 */
export function navigateToSwarmAgent(
  target: SwarmAgentNavigationTarget,
  capabilities: SwarmNavigationCapabilities,
): SwarmAgentNavigationResult {
  const plan = planSwarmAgentNavigation(target, capabilities);
  if (!plan.ok) return plan;

  const { method, agentId, workspaceId, isCrossWorkspace } = plan;
  const serverId =
    normalizeIdToken(target.serverId) ||
    normalizeIdToken(capabilities.serverId) ||
    undefined;
  const hostOptions = {
    ...(serverId ? { serverId } : {}),
    ...(capabilities.focusHost !== undefined
      ? { focusHost: capabilities.focusHost }
      : {}),
  };

  try {
    if (method === "navigation.openAgent") {
      capabilities.openAgent?.({ agentId, ...hostOptions });
    } else if (method === "navigation.openWorkspace") {
      capabilities.openWorkspace?.({ workspaceId, ...hostOptions });
    } else {
      capabilities.workspaceLayout?.open(
        {
          panelId: "paseo/agent",
          params: { agentId },
        },
        {
          placement: { type: "focused" },
          intent: "reveal",
        },
      );
    }
    return plan;
  } catch (err) {
    return {
      ok: false,
      reason: "error",
      agentId,
      workspaceId,
      isCrossWorkspace,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface OpenSwarmDashboardResult {
  readonly ok: boolean;
  readonly tabId?: string;
  readonly movedFromExplorer?: boolean;
  readonly error?: string;
}

/**
 * Opens the full-width `swarm-dashboard` agent panel in the focused main area.
 * If the reused tab currently lives in an Explorer pane (visible or hidden),
 * moves it into `{ type: "focused" }` and focuses it so the user gets full width.
 */
export function openSwarmDashboardPanel(
  layout: SwarmWorkspaceLayoutLike | null | undefined,
  params: {
    readonly agentId: string;
    readonly taskId?: string;
    readonly tab?: string;
    readonly contractKey?: string;
    readonly contractVersion?: number | null;
  },
): OpenSwarmDashboardResult {
  const agentId = normalizeIdToken(params.agentId);
  if (!layout || !agentId) {
    return { ok: false, error: "Missing workspace layout or agentId" };
  }

  const targetParams: Record<string, string | number | undefined> = {
    agentId,
  };
  if (params.taskId && params.taskId.trim()) {
    targetParams.taskId = params.taskId.trim();
  }
  if (params.tab && params.tab.trim()) {
    targetParams.tab = params.tab.trim();
  }
  if (params.contractKey && params.contractKey.trim()) {
    targetParams.contractKey = params.contractKey.trim();
  }
  if (
    typeof params.contractVersion === "number" &&
    Number.isFinite(params.contractVersion) &&
    params.contractVersion > 0
  ) {
    targetParams.contractVersion = Math.trunc(params.contractVersion);
  }

  try {
    const opened = layout.open(
      {
        panelId: SWARM_DASHBOARD_PANEL_ID,
        params: targetParams,
      },
      {
        placement: { type: "focused" },
        intent: "reveal",
      },
    );

    let movedFromExplorer = false;
    if (
      opened.tabId &&
      typeof layout.get === "function" &&
      typeof layout.move === "function"
    ) {
      const state = layout.get();
      const paneById = new Map(state.panes.map((pane) => [pane.id, pane]));
      const openedTab = state.tabs.find((tab) => tab.id === opened.tabId);
      const effectivePaneId = openedTab?.paneId ?? opened.paneId;

      if (effectivePaneId !== null) {
        const pane = paneById.get(effectivePaneId);
        // Either visibly inside an explorer pane, or in a hidden explorer pane
        // (hidden explorer is omitted from `state.panes` while its tabs remain in `state.tabs`).
        const isInExplorer = !pane || pane.kind === "explorer";
        if (isInExplorer) {
          try {
            layout.move(opened.tabId, { type: "focused" });
            movedFromExplorer = true;
          } catch {
            // Host/phone layout may reject move; focus fallback still runs below.
          }
        }
      }
    }

    if (opened.tabId && typeof layout.focus === "function") {
      try {
        layout.focus(opened.tabId);
      } catch {
        // Ignore focus errors if host already revealed the tab.
      }
    }

    return {
      ok: true,
      tabId: opened.tabId,
      movedFromExplorer,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
