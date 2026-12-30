import {
  useRpc,
  useTabState,
  useTranslation,
  useWorkspaceLayout,
  type PluginAgentPanelProps,
  type PluginSurfaceProps,
  type PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";

type PluginTheme = PluginSurfaceProps["theme"];
import {
  Icon,
  Loading,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import type { ComponentType } from "react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AppState,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import { z } from "zod";
import {
  decideSwarmBriefRpc,
  getWorkspaceTeamStateRpc,
  type SwarmDashboardProjectionVersion,
  type SwarmPoolMutateInput,
  type SwarmPoolProjection,
  type SwarmPoolProjectionVersion,
  type SwarmRoleKind,
  type WorkspaceSwarmBoardSummary,
  type WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import { TEAM_MANAGER_ICON } from "../shared/icon.ts";
import { MAX_SWARM_MESSAGE_CHARS } from "../shared/swarm-board.ts";
import type { SwarmAuthoritativeCapacity } from "../shared/swarm-capacity.ts";
import type { SwarmEvent } from "../shared/swarm-events.ts";
import {
  DEFAULT_SWARM_MAX_PARTICIPANTS,
  DEFAULT_SWARM_TASK_PRIORITY,
  MAX_SWARM_PLAN_BATCH,
  MAX_SWARM_TASK_PRIORITY,
  MIN_SWARM_TASK_PRIORITY,
  type SwarmTaskClaimMode,
  type SwarmTaskSettlement,
} from "../shared/swarm-mode.ts";
import { MAX_SWARM_CONTRACT_CHARS } from "../shared/swarm-plan.ts";
import {
  isPanelTabVisible,
  subscribeSwarmVisibilityRefresh,
  type SwarmDashboardPresenceRegistry,
  type SwarmDashboardWindowRect,
} from "./settings-layout-model.ts";
import {
  EMPTY_SWARM_ACTIVITY_SNAPSHOT,
  EMPTY_SWARM_AGENT_TITLES,
  SwarmActivityController,
  type SwarmActivitySnapshot,
  type SwarmActivityTransport,
  type SwarmPoolWriteResult,
} from "./swarm-activity-store.ts";
import {
  DEFAULT_BOARD_MESSAGE_FILTER,
  resolveBoardParticipantDisplay,
  type BoardAgentDisplayMap,
  type BoardMessageFilter,
  type BoardOutOfWindowActivityClue,
} from "./swarm-board-model.ts";
import { SwarmCollaborationView } from "./swarm-collaboration.tsx";
import {
  applyContractJumpToTabState,
  buildSwarmBriefDecisionInput,
  buildSwarmContractOffsetKey,
  buildSwarmDashboardAgentDisplayPartsMap,
  buildSwarmPoolMetrics,
  buildSwarmTaskMessageLinkMap,
  canConsumeSwarmDashboardRetarget,
  classifySwarmDashboardLayout,
  computeDashboardContractScrollY,
  computeDashboardTaskScrollY,
  createSwarmPoolOperationId,
  DEFAULT_SWARM_DASHBOARD_TAB_STATE,
  groupDashboardTasks,
  isSwarmBriefPendingConfirmation,
  normalizeSwarmDashboardTabState,
  pruneDashboardScrollOffsetsForFilter,
  resolveSwarmAgentNavigation,
  resolveSwarmDashboardDegradationNotices,
  resolveSwarmDashboardLiveBadge,
  resolveSwarmDashboardRenderBranch,
  resolveSwarmDashboardRetarget,
  SWARM_DASHBOARD_ACCEPTED_PARAM_TABS,
  SWARM_DASHBOARD_BOARD_SECTIONS,
  SWARM_DASHBOARD_STATE_VERSION,
  SWARM_DASHBOARD_TABS,
  type FocusedContractTarget,
  type PendingContractScrollRequest,
  type SwarmDashboardPersistedTabState,
  type SwarmDashboardTab,
  type SwarmDashboardTaskFilter,
} from "./swarm-dashboard-model.ts";
import { SwarmEventDrawer, SwarmEventFeed } from "./swarm-event-drawer.tsx";
import { SwarmGraph } from "./swarm-graph.tsx";
import {
  buildOfficialMembersModel,
  buildOtherAgentsModel,
  buildSwarmHeaderMetricsSummary,
} from "./swarm-members-model.ts";
import {
  SwarmMembersView,
  SwarmOtherAgentsSummaryCard,
  type SwarmMembersViewProps,
} from "./swarm-members.tsx";
import {
  SwarmMessageBoard,
  type SwarmMessageBoardJumpRequest,
} from "./swarm-message-board.tsx";
import {
  describeSwarmPoolError,
  SwarmTaskDependencyBadges,
  SwarmTaskMetaBadges,
  SwarmTaskOwnerLink,
  SwarmTaskParticipants,
  SwarmTaskPoolBadges,
  type SwarmTranslator,
} from "./swarm-task-links.tsx";
import {
  buildSwarmTaskCardModel,
  canOpenSwarmAgentSession,
  clearTaskHighlightIfMatching,
  INITIAL_TASK_HIGHLIGHT_STATE,
  navigateToSwarmAgent,
  resolveTaskJumpTarget,
  SWARM_TASK_HIGHLIGHT_DURATION_MS,
  triggerTaskHighlight,
  type SwarmNavigationCapabilities,
  type SwarmTaskGroupKey,
  type TaskHighlightState,
} from "./swarm-task-model.ts";
import { swarmMessages } from "./swarm-translations.ts";
import { resolveSwarmRootCommanderId } from "./team-state.ts";

export const SwarmDashboardParamsSchema = z.object({
  taskId: z.string().optional(),
  tab: z.enum(SWARM_DASHBOARD_ACCEPTED_PARAM_TABS).optional(),
  viewVersion: z.number().int().positive().optional(),
  section: z.enum(SWARM_DASHBOARD_BOARD_SECTIONS).optional(),
  messageId: z.string().optional(),
  memberId: z.string().optional(),
  contractKey: z.string().optional(),
  contractVersion: z.number().int().positive().optional(),
});

export type SwarmDashboardParams = z.infer<typeof SwarmDashboardParamsSchema>;

const DashboardTabStateV2Schema = z.object({
  version: z.literal(SWARM_DASHBOARD_STATE_VERSION),
  activeTab: z.enum(SWARM_DASHBOARD_TABS),
  sideRailTab: z.enum(["collaboration", "activity"]),
  taskFilter: z.enum(["all", "active", "pending", "blocked", "done"]),
  doneExpanded: z.boolean(),
});

const DashboardTabStateLegacyV1Schema = z.object({
  activeTab: z.enum(["board", "collaboration", "activity"]),
  taskFilter: z.enum(["all", "active", "pending", "blocked", "done"]),
  sideRailTab: z.enum(["collaboration", "activity"]).optional(),
  doneExpanded: z.boolean().optional(),
});

export const DashboardTabStateSchema = z
  .union([DashboardTabStateV2Schema, DashboardTabStateLegacyV1Schema])
  .transform((raw) => normalizeSwarmDashboardTabState(raw));

type DashboardTabState = SwarmDashboardPersistedTabState;

const DEFAULT_DASHBOARD_TAB_STATE: DashboardTabState =
  DEFAULT_SWARM_DASHBOARD_TAB_STATE;

function getRunStatusLabelKey(
  status: WorkspaceSwarmBoardSummary["status"],
):
  | "dashboard.statusActive"
  | "dashboard.statusDraining"
  | "dashboard.statusCompleted" {
  switch (status) {
    case "active":
      return "dashboard.statusActive";
    case "draining":
      return "dashboard.statusDraining";
    case "completed":
      return "dashboard.statusCompleted";
  }
}

function getTaskStatusLabelKey(
  status: WorkspaceSwarmTaskSummary["status"],
):
  | "dashboard.taskStatusPending"
  | "dashboard.taskStatusClaimed"
  | "dashboard.taskStatusInProgress"
  | "dashboard.taskStatusBlocked"
  | "dashboard.taskStatusDone"
  | "dashboard.taskStatusFailed" {
  switch (status) {
    case "pending":
      return "dashboard.taskStatusPending";
    case "claimed":
      return "dashboard.taskStatusClaimed";
    case "in_progress":
      return "dashboard.taskStatusInProgress";
    case "blocked":
      return "dashboard.taskStatusBlocked";
    case "done":
      return "dashboard.taskStatusDone";
    case "failed":
      return "dashboard.taskStatusFailed";
  }
}

function getTaskStatusColor(
  status: WorkspaceSwarmTaskSummary["status"],
  colors: PluginTheme["colors"],
): string {
  switch (status) {
    case "in_progress":
      return colors.accent;
    case "claimed":
    case "pending":
      return colors.statusWarning;
    case "blocked":
    case "failed":
      return colors.statusDanger;
    case "done":
      return colors.statusSuccess;
  }
}

const EMPTY_SNAPSHOT: SwarmActivitySnapshot = {
  ...EMPTY_SWARM_ACTIVITY_SNAPSHOT,
  agentTitlesById: EMPTY_SWARM_AGENT_TITLES,
};

const NOOP_SUBSCRIBE = () => () => {};

/** A board shows no more of a task title than this. */
const MAX_POOL_TASK_TITLE_CHARS = 160;

const POOL_QUEUE_REASONS = [
  "ready",
  "waitingDependency",
  "waitingResource",
  "waitingRoleCapacity",
  "waitingApproval",
] as const;

type PoolActionNotice = NonNullable<SwarmMembersViewProps["poolActionNotice"]>;
type PoolTaskSpecs = NonNullable<SwarmPoolMutateInput["tasks"]>;
type PoolTaskDecision = "approve_task" | "reject_task";
type PoolAuthorization = NonNullable<
  SwarmMembersViewProps["pendingAuthorization"]
>;

interface PoolWrite {
  readonly kind: "scale" | "enqueue" | "decide" | "authorize";
  /** The proposal, when `kind` is `decide`. */
  readonly taskId?: string;
  /** The worker and the decision on it, when `kind` is `authorize`. */
  readonly authorization?: PoolAuthorization;
  readonly appliedText: string;
}

/** Whether a write comes from Members, so that its notice shows there and not on Overview. */
function isMembersPoolWrite(kind: PoolWrite["kind"]): boolean {
  return kind === "scale" || kind === "authorize";
}

interface UnconfirmedPoolWrite {
  readonly content: string;
  readonly operationId: string;
  readonly expectedVersion: number;
}

/**
 * Sends a pool write under an operation ID and the version the user saw.
 *
 * A write without a receipt may have been applied all the same. `unconfirmed`
 * keeps it per `target`, so that sending the same content again repeats its ID
 * and version and the server recognizes the retry.
 */
async function sendRetryablePoolWrite<Content extends object>({
  unconfirmed,
  target,
  content,
  expectedVersion,
  send,
}: {
  readonly unconfirmed: Map<string, UnconfirmedPoolWrite>;
  readonly target: string;
  readonly content: Content;
  readonly expectedVersion: number;
  readonly send: (
    request: Content & Omit<UnconfirmedPoolWrite, "content">,
  ) => Promise<SwarmPoolWriteResult>;
}): Promise<SwarmPoolWriteResult> {
  const serialized = JSON.stringify(content);
  const previous = unconfirmed.get(target);
  const write =
    previous?.content === serialized
      ? previous
      : {
          content: serialized,
          operationId: createSwarmPoolOperationId(),
          expectedVersion,
        };
  const result = await send({
    ...content,
    operationId: write.operationId,
    expectedVersion: write.expectedVersion,
  });
  if ("receipt" in result) unconfirmed.delete(target);
  else unconfirmed.set(target, write);
  return result;
}

function describePoolWriteResult(
  result: SwarmPoolWriteResult,
  appliedText: string,
  t: SwarmTranslator,
): PoolActionNotice {
  switch (result.status) {
    case "applied":
      if (result.receipt.code === "MODE_CEILING_UNVERIFIED") {
        return { kind: "pending", text: t("pool.approval.permissionStillUnverified") };
      }
      if (result.receipt.code === "SETTINGS_CHANGED") {
        return { kind: "pending", text: t("pool.approval.settingsChangedAgain") };
      }
      return { kind: "applied", text: appliedText };
    case "proposed":
      return { kind: "proposed", text: t("pool.result.proposed") };
    case "rejected": {
      const { code, message } = result.receipt;
      if (code === "COMMANDER_WAKE_FAILED") return { kind: "failed", text: t("pool.error.COMMANDER_WAKE_FAILED") };
      if (code === "ROLE_REMOVED") return { kind: "rejected", text: t("pool.approval.roleRemoved") };
      if (code === "UNRESOLVED_MODEL") return { kind: "rejected", text: t("pool.approval.missingModel") };
      const reason = code ? describeSwarmPoolError(code, t) : message;
      return {
        kind: "rejected",
        text: reason
          ? t("pool.rejectedReason", { reason })
          : t("pool.result.rejected"),
      };
    }
    case "failed":
      return {
        kind: "failed",
        text: t("pool.requestFailed", { error: result.error }),
      };
    case "unavailable":
      return { kind: "failed", text: t("pool.notice.unavailable") };
  }
}

/**
 * The proposals waiting for a decision, or null when they can't be told apart:
 * until the Brief is confirmed, the server reports `waiting_approval` for every
 * pending task, proposed or not.
 */
function findPoolProposals(
  board: WorkspaceSwarmBoardSummary,
  pool: SwarmPoolProjection,
): readonly WorkspaceSwarmTaskSummary[] | null {
  const waiting = board.tasks.filter(
    (task) =>
      buildSwarmTaskCardModel(task).pendingReason === "waiting_approval",
  );
  const { pendingProposals } = pool.queueSummary;
  if (
    !isSwarmBriefPendingConfirmation(board.brief) ||
    waiting.length === pendingProposals
  ) {
    return waiting;
  }
  return pendingProposals === 0 ? [] : null;
}

/** Who proposed each task, as far back as the loaded events go. */
function findPoolProposers(
  events: readonly SwarmEvent[],
  agentDisplayMap: BoardAgentDisplayMap,
): ReadonlyMap<string, string> {
  const labelByTaskId = new Map<string, string>();
  for (const { kind, taskId, actorAgentId, actorRoleId } of events) {
    if (kind !== "task_created" || !taskId || !actorAgentId) continue;
    labelByTaskId.set(
      taskId,
      resolveBoardParticipantDisplay(actorAgentId, actorRoleId, agentDisplayMap)
        .fullLabel,
    );
  }
  return labelByTaskId;
}

/** Every role that can get a task. The roles already in the run come first. */
function listPoolRoleIds(
  board: WorkspaceSwarmBoardSummary,
  pool: SwarmPoolProjection,
  capacity: SwarmAuthoritativeCapacity | null,
): readonly string[] {
  const byLowerCase = new Map<string, string>();
  for (const roleId of [
    ...Object.keys(pool.desiredByRole),
    ...pool.workerSummaries.map((worker) => worker.roleId),
    ...board.tasks.map((task) => task.roleId),
    // Lists the whole team, but spells every role in lower case.
    ...Object.keys(capacity?.byRole ?? {}),
  ]) {
    const key = roleId.toLowerCase();
    if (!byLowerCase.has(key)) byLowerCase.set(key, roleId);
  }
  return [...byLowerCase.values()];
}

interface PoolTaskDraft {
  readonly key: number;
  readonly title: string;
  readonly goal: string;
  readonly roleId: string | null;
  readonly priority: number;
  readonly claimMode: SwarmTaskClaimMode;
  readonly maxParticipants: number;
  readonly settlement: SwarmTaskSettlement;
  readonly quorum: number;
  readonly dependsOn: readonly string[];
  /** As typed: paths on separate lines or with commas between them. */
  readonly writePaths: string;
}

function createPoolTaskDraft(
  key: number,
  roleIds: readonly string[],
): PoolTaskDraft {
  return {
    key,
    title: "",
    goal: "",
    roleId: roleIds.length === 1 ? roleIds[0] : null,
    priority: DEFAULT_SWARM_TASK_PRIORITY,
    claimMode: "exclusive",
    maxParticipants: 2,
    settlement: "all",
    quorum: 2,
    dependsOn: [],
    writePaths: "",
  };
}

function getDraftQuorum(draft: PoolTaskDraft): number {
  return Math.min(draft.quorum, draft.maxParticipants);
}

/** Returns null while any task lacks a title, a goal, or a role. */
function buildPoolTaskSpecs(
  drafts: readonly PoolTaskDraft[],
): PoolTaskSpecs | null {
  const specs: PoolTaskSpecs = [];
  for (const draft of drafts) {
    const title = draft.title.trim();
    const goal = draft.goal.trim();
    if (!title || !goal || !draft.roleId) return null;
    const writePaths = draft.writePaths
      .split(/[\n,，;；]/)
      .map((path) => path.trim())
      .filter(Boolean);
    specs.push({
      roleId: draft.roleId,
      title,
      goal,
      priority: draft.priority,
      claimMode: draft.claimMode,
      ...(draft.claimMode === "collaborative" && {
        maxParticipants: draft.maxParticipants,
        settlement: draft.settlement,
        ...(draft.settlement === "quorum" && { quorum: getDraftQuorum(draft) }),
        // Participants may only write when each has a worktree of their own.
        ...(writePaths.length > 0 && { isolation: "worktree" as const }),
      }),
      ...(draft.dependsOn.length > 0 && { dependsOn: [...draft.dependsOn] }),
      ...(writePaths.length > 0 && { writePaths }),
    });
  }
  return specs;
}

type PoolFormStyles = ReturnType<typeof createPoolFormStyles>;

function createPoolFormStyles({ colors }: PluginTheme) {
  return StyleSheet.create({
    panel: {
      gap: 10,
      paddingTop: 10,
      borderTopWidth: 1,
      borderTopColor: colors.border,
    },
    item: {
      gap: 8,
      padding: 10,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface0,
    },
    itemHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: 6,
    },
    heading: {
      color: colors.foreground,
      fontSize: 12.5,
      fontWeight: "700",
      lineHeight: 17,
    },
    mutedText: {
      color: colors.foregroundMuted,
      fontSize: 11.5,
      lineHeight: 16,
    },
    errorText: {
      color: colors.statusDanger,
      fontSize: 11.5,
      lineHeight: 16,
    },
    columns: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 12,
    },
    column: {
      flexGrow: 1,
      flexShrink: 1,
      flexBasis: 280,
      minWidth: 0,
      gap: 10,
    },
    field: {
      gap: 4,
    },
    fieldLabelRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
    },
    fieldLabel: {
      color: colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "700",
    },
    textField: {
      width: "100%",
      paddingHorizontal: 10,
      paddingVertical: 7,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      color: colors.foreground,
      fontSize: 12.5,
    },
    textFieldMultiline: {
      minHeight: 72,
      textAlignVertical: "top",
    },
    choices: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 6,
    },
    choice: {
      maxWidth: 260,
      flexShrink: 1,
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
    },
    choiceSelected: {
      borderColor: colors.accent,
      backgroundColor: `${colors.accent}20`,
    },
    choiceText: {
      color: colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "600",
    },
    choiceTextSelected: {
      color: colors.accent,
    },
    actions: {
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 6,
    },
    btn: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 5,
      paddingHorizontal: 9,
      paddingVertical: 5,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface0,
    },
    btnPrimary: {
      borderColor: colors.accent,
      backgroundColor: colors.accent,
    },
    btnDisabled: {
      opacity: 0.5,
    },
    btnText: {
      fontSize: 11.5,
      fontWeight: "600",
    },
  });
}

interface PoolFormPartProps {
  readonly theme: PluginTheme;
  readonly styles: PoolFormStyles;
}

interface PoolButtonProps extends PoolFormPartProps {
  readonly busy?: boolean;
  readonly testID: string;
  readonly label: string;
  readonly icon?: string;
  readonly tone?: "primary" | "warning" | "danger";
  /** Set on a button that opens a part of the page. */
  readonly expanded?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}

function PoolButton({
  busy,
  testID,
  label,
  icon,
  tone,
  expanded,
  disabled = false,
  theme: { colors },
  styles,
  onPress,
}: PoolButtonProps) {
  const tint =
    tone === "warning"
      ? colors.statusWarning
      : tone === "danger"
        ? colors.statusDanger
        : null;
  const color =
    tint ?? (tone === "primary" ? colors.accentForeground : colors.foreground);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ disabled, expanded, busy }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.btn,
        tone === "primary" ? styles.btnPrimary : null,
        tint
          ? { borderColor: `${tint}48`, backgroundColor: `${tint}18` }
          : null,
        disabled ? styles.btnDisabled : null,
      ]}
    >
      {icon ? <Icon name={icon} size={12} color={color} /> : null}
      <Text style={[styles.btnText, { color }]}>{label}</Text>
    </Pressable>
  );
}

interface PoolTextFieldProps extends PoolFormPartProps {
  readonly testID: string;
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly maxLength?: number;
  readonly multiline?: boolean;
  readonly locked: boolean;
  readonly onChangeText: (text: string) => void;
}

function PoolTextField({
  testID,
  label,
  value,
  placeholder,
  maxLength,
  multiline = false,
  locked,
  theme,
  styles,
  onChangeText,
}: PoolTextFieldProps) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        testID={testID}
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        maxLength={maxLength}
        multiline={multiline}
        editable={!locked}
        style={[styles.textField, multiline ? styles.textFieldMultiline : null]}
      />
    </View>
  );
}

interface PoolChoice<Value> {
  readonly value: Value;
  readonly label: string;
}

function toNumberChoices(
  from: number,
  to: number,
  prefix = "",
): readonly PoolChoice<number>[] {
  return Array.from({ length: to - from + 1 }, (_, index) => ({
    value: from + index,
    label: `${prefix}${from + index}`,
  }));
}

const PRIORITY_CHOICES = toNumberChoices(
  MIN_SWARM_TASK_PRIORITY,
  MAX_SWARM_TASK_PRIORITY,
  "P",
);
const PARTICIPANT_CHOICES = toNumberChoices(2, DEFAULT_SWARM_MAX_PARTICIPANTS);

interface PoolChoicesProps<Value> {
  readonly testID: string;
  /** Names the field for screen readers. */
  readonly label: string;
  readonly choices: readonly PoolChoice<Value>[];
  readonly selected: readonly Value[];
  readonly locked: boolean;
  readonly styles: PoolFormStyles;
  readonly onSelect: (value: Value) => void;
}

function PoolChoices<Value extends string | number>({
  testID,
  label,
  choices,
  selected,
  locked,
  styles,
  onSelect,
}: PoolChoicesProps<Value>) {
  return (
    <View style={styles.choices}>
      {choices.map((choice) => {
        const isSelected = selected.includes(choice.value);
        return (
          <Pressable
            key={choice.value}
            testID={`${testID}-${choice.value}`}
            accessibilityRole="button"
            accessibilityLabel={`${label}: ${choice.label}`}
            accessibilityState={{ selected: isSelected, disabled: locked }}
            disabled={locked}
            onPress={() => onSelect(choice.value)}
            style={[styles.choice, isSelected ? styles.choiceSelected : null]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.choiceText,
                isSelected ? styles.choiceTextSelected : null,
              ]}
            >
              {choice.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

interface PoolChoiceFieldProps<Value> extends PoolChoicesProps<Value> {
  readonly hint?: string;
}

function PoolChoiceField<Value extends string | number>({
  hint,
  ...choicesProps
}: PoolChoiceFieldProps<Value>) {
  const { label, styles } = choicesProps;
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <PoolChoices {...choicesProps} />
      {hint ? <Text style={styles.mutedText}>{hint}</Text> : null}
    </View>
  );
}

interface PoolDependencyFieldProps extends PoolFormPartProps {
  readonly testID: string;
  readonly tasks: readonly WorkspaceSwarmTaskSummary[];
  readonly selected: readonly string[];
  readonly locked: boolean;
  readonly onChange: (taskIds: readonly string[]) => void;
}

/** Lists only the selected tasks until it is opened, since a run can have hundreds. */
function PoolDependencyField({
  testID,
  tasks,
  selected,
  locked,
  theme,
  styles,
  onChange,
}: PoolDependencyFieldProps) {
  const { t } = useTranslation(swarmMessages);
  const [isOpen, setIsOpen] = useState(false);
  const label = t("pool.enqueueForm.dependsOnLabel");
  const listed = tasks.filter(
    ({ taskId, status }) =>
      selected.includes(taskId) ||
      (isOpen && status !== "done" && status !== "failed"),
  );

  return (
    <View style={styles.field}>
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityState={{ expanded: isOpen }}
        onPress={() => setIsOpen((prev) => !prev)}
        style={styles.fieldLabelRow}
      >
        <Text style={styles.fieldLabel}>{label}</Text>
        <Icon
          name={isOpen ? "ChevronDown" : "ChevronRight"}
          size={12}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>
      {listed.length > 0 ? (
        <PoolChoices
          testID={testID}
          label={label}
          choices={listed.map(({ taskId, title }) => ({
            value: taskId,
            label: `${taskId} · ${title}`,
          }))}
          selected={selected}
          locked={locked}
          styles={styles}
          onSelect={(taskId) =>
            onChange(
              selected.includes(taskId)
                ? selected.filter((id) => id !== taskId)
                : [...selected, taskId],
            )
          }
        />
      ) : null}
    </View>
  );
}

interface PoolTaskFieldsProps extends PoolFormPartProps {
  readonly draft: PoolTaskDraft;
  readonly position: number;
  readonly tasks: readonly WorkspaceSwarmTaskSummary[];
  readonly roleIds: readonly string[];
  readonly locked: boolean;
  readonly onChange: (changes: Partial<PoolTaskDraft>) => void;
  /** Left out for the only task in the form. */
  readonly onRemove?: () => void;
}

function PoolTaskFields({
  draft,
  position,
  tasks,
  roleIds,
  locked,
  theme,
  styles,
  onChange,
  onRemove,
}: PoolTaskFieldsProps) {
  const { t } = useTranslation(swarmMessages);
  const part = { locked, theme, styles };
  const testID = `swarm-pool-draft-${position}`;

  return (
    <View testID={testID} style={styles.item}>
      {onRemove ? (
        <View style={styles.itemHeader}>
          <Text style={styles.heading}>#{position}</Text>
          <PoolButton
            testID={`${testID}-remove`}
            icon="X"
            label={t("pool.enqueueForm.removeRowAction")}
            disabled={locked}
            theme={theme}
            styles={styles}
            onPress={onRemove}
          />
        </View>
      ) : null}

      <View style={styles.columns}>
        <View style={styles.column}>
          <PoolTextField
            testID={`${testID}-title`}
            label={t("pool.enqueueForm.titleLabel")}
            placeholder={t("pool.enqueueForm.titlePlaceholder")}
            value={draft.title}
            maxLength={MAX_POOL_TASK_TITLE_CHARS}
            onChangeText={(title) => onChange({ title })}
            {...part}
          />
          <PoolTextField
            testID={`${testID}-goal`}
            label={t("pool.enqueueForm.goalLabel")}
            placeholder={t("pool.enqueueForm.goalPlaceholder")}
            value={draft.goal}
            maxLength={MAX_SWARM_CONTRACT_CHARS}
            multiline
            onChangeText={(goal) => onChange({ goal })}
            {...part}
          />
          <PoolTextField
            testID={`${testID}-write-paths`}
            label={t("pool.enqueueForm.writePathsLabel")}
            value={draft.writePaths}
            multiline
            onChangeText={(writePaths) => onChange({ writePaths })}
            {...part}
          />
        </View>

        <View style={styles.column}>
          <PoolChoiceField
            testID={`${testID}-role`}
            label={t("pool.enqueueForm.roleLabel")}
            choices={roleIds.map((roleId) => ({
              value: roleId,
              label: roleId,
            }))}
            selected={draft.roleId === null ? [] : [draft.roleId]}
            locked={locked}
            styles={styles}
            onSelect={(roleId) => onChange({ roleId })}
          />
          <PoolChoiceField
            testID={`${testID}-priority`}
            label={t("pool.enqueueForm.priorityLabel")}
            hint={t("pool.enqueueForm.priorityHint")}
            choices={PRIORITY_CHOICES}
            selected={[draft.priority]}
            locked={locked}
            styles={styles}
            onSelect={(priority) => onChange({ priority })}
          />
          <PoolChoiceField
            testID={`${testID}-claim-mode`}
            label={t("pool.enqueueForm.claimModeLabel")}
            hint={
              draft.claimMode === "collaborative"
                ? t("pool.enqueueForm.collaborativeHint")
                : undefined
            }
            choices={(["exclusive", "collaborative"] as const).map(
              (claimMode) => ({
                value: claimMode,
                label: t(`pool.claimMode.${claimMode}`),
              }),
            )}
            selected={[draft.claimMode]}
            locked={locked}
            styles={styles}
            onSelect={(claimMode) => onChange({ claimMode })}
          />
          {draft.claimMode === "collaborative" ? (
            <>
              <PoolChoiceField
                testID={`${testID}-participants`}
                label={t("pool.enqueueForm.participantsLabel")}
                choices={PARTICIPANT_CHOICES}
                selected={[draft.maxParticipants]}
                locked={locked}
                styles={styles}
                onSelect={(maxParticipants) => onChange({ maxParticipants })}
              />
              <PoolChoiceField
                testID={`${testID}-settlement`}
                label={t("pool.enqueueForm.settlementLabel")}
                choices={(["all", "quorum", "review"] as const).map(
                  (settlement) => ({
                    value: settlement,
                    label: t(`pool.settlement.${settlement}`),
                  }),
                )}
                selected={[draft.settlement]}
                locked={locked}
                styles={styles}
                onSelect={(settlement) => onChange({ settlement })}
              />
              {draft.settlement === "quorum" ? (
                <PoolChoiceField
                  testID={`${testID}-quorum`}
                  label={t("pool.enqueueForm.quorumLabel")}
                  choices={toNumberChoices(1, draft.maxParticipants)}
                  selected={[getDraftQuorum(draft)]}
                  locked={locked}
                  styles={styles}
                  onSelect={(quorum) => onChange({ quorum })}
                />
              ) : null}
            </>
          ) : null}
          {tasks.length > 0 ? (
            <PoolDependencyField
              testID={`${testID}-depends-on`}
              tasks={tasks}
              selected={draft.dependsOn}
              onChange={(dependsOn) => onChange({ dependsOn })}
              {...part}
            />
          ) : null}
        </View>
      </View>
    </View>
  );
}

interface PoolEnqueueFormProps {
  readonly tasks: readonly WorkspaceSwarmTaskSummary[];
  readonly roleIds: readonly string[];
  /** Outlives the form, which unmounts on every tab switch and layout change. */
  readonly draftsRef: { current: readonly PoolTaskDraft[] | null };
  readonly locked: boolean;
  readonly submitting: boolean;
  readonly theme: PluginTheme;
  readonly onSubmit: (tasks: PoolTaskSpecs) => void;
  readonly onClose: () => void;
}

/** Holds the drafts itself, so that typing does not render the whole dashboard. */
function PoolEnqueueForm({
  tasks,
  roleIds,
  draftsRef,
  locked,
  submitting,
  theme,
  onSubmit,
  onClose,
}: PoolEnqueueFormProps) {
  const { t } = useTranslation(swarmMessages);
  const styles = useMemo(() => createPoolFormStyles(theme), [theme]);
  const [drafts, setDrafts] = useState<readonly PoolTaskDraft[]>(
    () => draftsRef.current ?? [createPoolTaskDraft(1, roleIds)],
  );
  const [wasSubmitted, setWasSubmitted] = useState(false);
  useEffect(() => {
    draftsRef.current = drafts;
  }, [drafts, draftsRef]);

  const specs = buildPoolTaskSpecs(drafts);
  const isFull = drafts.length >= MAX_SWARM_PLAN_BATCH;

  return (
    <View testID="swarm-pool-enqueue-form" style={styles.panel}>
      <View>
        <Text style={styles.heading}>{t("pool.enqueueForm.title")}</Text>
        <Text style={styles.mutedText}>{t("pool.enqueueForm.hint")}</Text>
      </View>

      {drafts.map((draft, index) => (
        <PoolTaskFields
          key={draft.key}
          draft={draft}
          position={index + 1}
          tasks={tasks}
          roleIds={roleIds}
          locked={locked}
          theme={theme}
          styles={styles}
          onChange={(changes) =>
            setDrafts((prev) =>
              prev.map((item) =>
                item.key === draft.key ? { ...item, ...changes } : item,
              ),
            )
          }
          onRemove={
            drafts.length > 1
              ? () =>
                  setDrafts((prev) =>
                    prev.filter((item) => item.key !== draft.key),
                  )
              : undefined
          }
        />
      ))}

      <View style={styles.actions}>
        <PoolButton
          testID="swarm-pool-enqueue-add-row"
          icon="Plus"
          label={t("pool.enqueueForm.addRowAction")}
          disabled={locked || isFull}
          theme={theme}
          styles={styles}
          onPress={() =>
            setDrafts((prev) => [
              ...prev,
              createPoolTaskDraft(
                Math.max(...prev.map((item) => item.key)) + 1,
                roleIds,
              ),
            ])
          }
        />
        {isFull ? (
          <Text style={styles.mutedText}>
            {t("pool.enqueueForm.batchLimitHint", {
              max: MAX_SWARM_PLAN_BATCH,
            })}
          </Text>
        ) : null}
      </View>

      {wasSubmitted && !specs ? (
        <Text
          testID="swarm-pool-enqueue-incomplete"
          accessibilityRole="alert"
          style={styles.errorText}
        >
          {t("pool.enqueueForm.incompleteError")}
        </Text>
      ) : null}

      <View style={styles.actions}>
        <PoolButton
          testID="swarm-pool-enqueue-submit"
          tone="primary"
          label={
            submitting
              ? t("pool.enqueueForm.submittingAction")
              : t("pool.enqueueForm.submitAction")
          }
          disabled={locked}
          theme={theme}
          styles={styles}
          onPress={() => {
            setWasSubmitted(true);
            if (specs) onSubmit(specs);
          }}
        />
        <PoolButton
          testID="swarm-pool-enqueue-close"
          label={t("pool.dismissAction")}
          theme={theme}
          styles={styles}
          onPress={onClose}
        />
      </View>
    </View>
  );
}

interface PoolApprovalsProps {
  /** Null while they can't be told apart from tasks that wait for the Brief. */
  readonly proposals: readonly WorkspaceSwarmTaskSummary[] | null;
  readonly proposerByTaskId: ReadonlyMap<string, string>;
  readonly locked: boolean;
  /** The proposal whose decision is being sent. */
  readonly decidingTaskId: string | null;
  readonly theme: PluginTheme;
  /** Resolves to whether the decision was accepted. */
  readonly onDecide: (
    task: WorkspaceSwarmTaskSummary,
    decision: PoolTaskDecision,
    reason?: string,
  ) => Promise<boolean>;
  readonly onJumpToTask: (taskId: string) => void;
}

function PoolApprovals({
  proposals,
  proposerByTaskId,
  locked,
  decidingTaskId,
  theme,
  onDecide,
  onJumpToTask,
}: PoolApprovalsProps) {
  const { t } = useTranslation(swarmMessages);
  const styles = useMemo(() => createPoolFormStyles(theme), [theme]);
  const [rejection, setRejection] = useState<{
    readonly taskId: string;
    readonly reason: string;
  } | null>(null);

  const renderDecision = (task: WorkspaceSwarmTaskSummary) => {
    const { taskId } = task;
    const isDeciding = decidingTaskId === taskId;
    if (rejection?.taskId !== taskId) {
      return (
        <View style={styles.actions}>
          <PoolButton
            testID={`swarm-pool-approve-${taskId}`}
            busy={isDeciding}
            tone="primary"
            icon="Check"
            label={
              isDeciding
                ? t("pool.submittingAction")
                : t("pool.action.approve_task")
            }
            disabled={locked}
            theme={theme}
            styles={styles}
            onPress={() => void onDecide(task, "approve_task")}
          />
          <PoolButton
            testID={`swarm-pool-reject-${taskId}`}
            icon="X"
            label={t("pool.action.reject_task")}
            disabled={locked}
            theme={theme}
            styles={styles}
            onPress={() => setRejection({ taskId, reason: "" })}
          />
        </View>
      );
    }
    return (
      <>
        <Text style={styles.mutedText}>{t("pool.confirm.rejectTask")}</Text>
        <TextInput
          testID={`swarm-pool-reject-reason-${taskId}`}
          accessibilityLabel={t("pool.approval.reasonPlaceholder")}
          value={rejection.reason}
          onChangeText={(reason) => setRejection({ taskId, reason })}
          placeholder={t("pool.approval.reasonPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          maxLength={MAX_SWARM_MESSAGE_CHARS}
          multiline
          editable={!locked}
          style={styles.textField}
        />
        <View style={styles.actions}>
          <PoolButton
            testID={`swarm-pool-reject-confirm-${taskId}`}
            busy={isDeciding}
            tone="danger"
            label={
              isDeciding
                ? t("pool.submittingAction")
                : t("pool.action.reject_task")
            }
            disabled={locked}
            theme={theme}
            styles={styles}
            onPress={() => {
              void onDecide(task, "reject_task", rejection.reason.trim()).then(
                (accepted) => {
                  if (accepted) setRejection(null);
                },
              );
            }}
          />
          <PoolButton
            testID={`swarm-pool-reject-cancel-${taskId}`}
            label={t("pool.dismissAction")}
            disabled={isDeciding}
            theme={theme}
            styles={styles}
            onPress={() => setRejection(null)}
          />
        </View>
      </>
    );
  };

  return (
    <View testID="swarm-pool-approvals" style={styles.panel}>
      {proposals === null ? (
        <Text style={styles.mutedText}>
          {t("pool.error.BRIEF_CONFIRMATION_REQUIRED")}
        </Text>
      ) : proposals.length === 0 ? (
        <Text style={styles.mutedText}>{t("pool.approval.empty")}</Text>
      ) : (
        proposals.map((task) => {
          const { priorityBadge, collaboration } =
            buildSwarmTaskCardModel(task);
          const proposer = proposerByTaskId.get(task.taskId);
          return (
            <View
              key={task.taskId}
              testID={`swarm-pool-proposal-${task.taskId}`}
              style={styles.item}
            >
              <Text style={styles.heading}>{task.title}</Text>
              <Text style={styles.mutedText}>
                {[
                  task.roleId,
                  priorityBadge &&
                    t("overview.priorityBadge", {
                      priority: priorityBadge.value,
                    }),
                  collaboration && t("pool.claimMode.collaborative"),
                  proposer &&
                    t("pool.approval.proposedBy", { worker: proposer }),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("panel.jumpToTaskHint", {
                  taskId: task.taskId,
                })}
                onPress={() => onJumpToTask(task.taskId)}
                style={styles.fieldLabelRow}
              >
                <Icon
                  name="CornerDownRight"
                  size={11}
                  color={theme.colors.accent}
                />
                <Text style={[styles.choiceText, styles.choiceTextSelected]}>
                  {task.taskId}
                </Text>
              </Pressable>
              {renderDecision(task)}
            </View>
          );
        })
      )}
    </View>
  );
}

export interface SwarmDashboardPanelProps
  extends PluginAgentPanelProps<SwarmDashboardParams> {
  readonly transport?: SwarmActivityTransport;
  readonly presenceRegistry?: SwarmDashboardPresenceRegistry;
}

export function SwarmDashboardPanel({
  workspaceId,
  params,
  revision,
  tab,
  theme,
  host,
  layout,
  navigation,
  transport,
  presenceRegistry,
}: SwarmDashboardPanelProps) {
  const { t } = useTranslation(swarmMessages);
  const toast = useToast();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const decideBriefRpc = useRpc(decideSwarmBriefRpc);
  const fetchWorkspaceTeamState = useRpc(getWorkspaceTeamStateRpc);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const isTabVisible = useWorkspaceLayout(
    workspaceId,
    useCallback(
      (state: PluginWorkspaceLayoutState) => isPanelTabVisible(state, tab?.id),
      [tab?.id],
    ),
  );

  const [tabState, setTabState] = useTabState(
    tab,
    DashboardTabStateSchema,
    DEFAULT_DASHBOARD_TAB_STATE,
  );
  const [panelWidth, setPanelWidth] = useState<number>(
    layout.compact ? 420 : 1024,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [diagnosticsExpanded, setDiagnosticsExpanded] = useState(false);
  const [focusedContract, setFocusedContract] =
    useState<FocusedContractTarget | null>(null);
  const [boardFilter, setBoardFilter] = useState<BoardMessageFilter>(
    DEFAULT_BOARD_MESSAGE_FILTER,
  );
  const [boardJumpRequest, setBoardJumpRequest] =
    useState<SwarmMessageBoardJumpRequest | null>(null);
  const [membersScrollRequest, setMembersScrollRequest] = useState<{
    readonly memberId: string;
    readonly seq: number;
  } | null>(null);
  const [boardExternalLayoutVersion, setBoardExternalLayoutVersion] =
    useState(0);
  const [membersExternalLayoutVersion, setMembersExternalLayoutVersion] =
    useState(0);
  const [highlightState, setHighlightState] = useState<TaskHighlightState>(
    INITIAL_TASK_HIGHLIGHT_STATE,
  );
  const [briefBusyAction, setBriefBusyAction] = useState<
    "confirm" | "cancel" | null
  >(null);
  const [openPoolPanel, setOpenPoolPanel] = useState<
    "enqueue" | "approvals" | null
  >(null);
  const [poolWrite, setPoolWrite] = useState<PoolWrite | null>(null);
  const [poolNotice, setPoolNotice] = useState<{
    readonly source: PoolWrite["kind"];
    readonly notice: PoolActionNotice;
  } | null>(null);
  const [rootResolveNonce, setRootResolveNonce] = useState(0);
  const [rootResolution, setRootResolution] = useState<{
    readonly scopeKey: string;
    readonly status: "loading" | "resolved" | "unresolved" | "error";
    readonly rootCommanderId: string | null;
    readonly dashboardVersion: SwarmDashboardProjectionVersion | null;
    readonly poolProjectionVersion: SwarmPoolProjectionVersion | null;
    readonly error: string | null;
  }>({
    scopeKey: "",
    status: "loading",
    rootCommanderId: null,
    dashboardVersion: null,
    poolProjectionVersion: null,
    error: null,
  });

  const resolutionScopeKey = `${host.id}:${workspaceId}:${params.agentId}`;

  useEffect(() => {
    let cancelled = false;
    setRootResolution({
      scopeKey: resolutionScopeKey,
      status: "loading",
      rootCommanderId: null,
      dashboardVersion: null,
      poolProjectionVersion: null,
      error: null,
    });

    void fetchWorkspaceTeamState({
      workspaceId,
      agentId: params.agentId,
    })
      .then((workspaceState) => {
        if (cancelled) return;
        const resolved = resolveSwarmRootCommanderId({
          agentId: params.agentId,
          workspaceState,
        });
        const negotiatedDashboardVersion: SwarmDashboardProjectionVersion | null =
          workspaceState.dashboardVersion === 1 ? 1 : null;
        setRootResolution({
          scopeKey: resolutionScopeKey,
          status: resolved ? "resolved" : "unresolved",
          rootCommanderId: resolved,
          dashboardVersion: negotiatedDashboardVersion,
          poolProjectionVersion:
            workspaceState.poolProjectionVersion === 1 ? 1 : null,
          error: null,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setRootResolution({
          scopeKey: resolutionScopeKey,
          status: "error",
          rootCommanderId: null,
          dashboardVersion: null,
          poolProjectionVersion: null,
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [
    fetchWorkspaceTeamState,
    params.agentId,
    resolutionScopeKey,
    rootResolveNonce,
    workspaceId,
  ]);

  const activeRootResolution =
    rootResolution.scopeKey === resolutionScopeKey
      ? rootResolution
      : {
          scopeKey: resolutionScopeKey,
          status: "loading" as const,
          rootCommanderId: null,
          dashboardVersion: null as SwarmDashboardProjectionVersion | null,
          poolProjectionVersion: null as SwarmPoolProjectionVersion | null,
          error: null,
        };
  const effectiveRootCommanderId = activeRootResolution.rootCommanderId;
  const effectiveDashboardVersion = activeRootResolution.dashboardVersion;
  const effectivePoolProjectionVersion =
    activeRootResolution.poolProjectionVersion;
  const isLegacyServer = effectiveDashboardVersion !== 1;
  const presenceRootCommanderId =
    effectiveRootCommanderId?.trim() || params.agentId.trim();
  const reactInstanceId = useId();
  const instanceIdRef = useRef<string>(`swarm-dashboard-${reactInstanceId}`);
  const mountedRef = useRef(true);
  const rootViewRef = useRef<View | null>(null);
  const lastMeasuredRectRef = useRef<SwarmDashboardWindowRect | null>(null);
  const measureSeqRef = useRef(0);
  const presenceScopeKeyRef = useRef<string | null>(null);
  const committedPresenceScopeKeyRef = useRef<string | null>(null);

  const briefBusyRef = useRef(false);
  const scopeTokenRef = useRef(0);
  const activeBriefTokenRef = useRef<number | null>(null);
  // Same as `poolWrite`, but up to date at once, so a double press sends only one.
  const activePoolWriteRef = useRef<PoolWrite | null>(null);
  const unconfirmedPoolWritesRef = useRef(
    new Map<string, UnconfirmedPoolWrite>(),
  );
  const poolDraftsRef = useRef<readonly PoolTaskDraft[] | null>(null);
  const authoritativeScopeKeyRef = useRef<string | null>(null);
  const activeControllerRef = useRef<SwarmActivityController | null>(null);
  const lastCommittedControllerRef = useRef<SwarmActivityController | null>(
    null,
  );
  const scrollViewRef = useRef<NativeScrollView | null>(null);
  const boardContainerYRef = useRef<number | null>(null);
  const membersContainerYRef = useRef<number | null>(null);
  const membersScrollSeqRef = useRef(0);
  const wideSplitOffsetYRef = useRef<number>(0);
  const wideMainOffsetYRef = useRef<number>(0);
  const taskBoardOffsetYRef = useRef<number>(0);
  const columnsGridOffsetYRef = useRef<number>(0);
  const narrowOverviewContainerOffsetYRef = useRef<number | null>(null);
  const overviewSideSectionOffsetYRef = useRef<number | null>(null);
  const collaborationViewOffsetYRef = useRef<number | null>(null);
  const contractCardOffsetsRef = useRef<Map<string, number>>(new Map());
  const pendingContractScrollRef = useRef<PendingContractScrollRequest | null>(
    null,
  );
  const contractScrollSeqRef = useRef<number>(0);
  const lastRenderedTabLocationRef = useRef<{
    readonly activeTab: SwarmDashboardTab;
    readonly sideRailTab: "collaboration" | "activity";
  }>({
    activeTab: tabState.activeTab,
    sideRailTab: tabState.sideRailTab,
  });
  const columnOffsetYRef = useRef<Map<SwarmTaskGroupKey, number>>(new Map());
  const columnTaskListOffsetYRef = useRef<Map<SwarmTaskGroupKey, number>>(
    new Map(),
  );
  const taskOffsetsRef = useRef<
    Map<string, { readonly group: SwarmTaskGroupKey; readonly y: number }>
  >(new Map());
  const pendingScrollTaskIdRef = useRef<string | null>(null);
  const scrollRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const handledRevisionRef = useRef<number>(-1);
  const boardJumpNonceRef = useRef<number>(0);
  const lastScopeKeyRef = useRef<string | null>(null);

  // Create controller per (host.id, workspaceId, effectiveRootCommanderId, negotiated versions, transport)
  const controller = useMemo(() => {
    if (!transport || !effectiveRootCommanderId) return null;
    return new SwarmActivityController({
      workspaceId,
      rootCommanderId: effectiveRootCommanderId,
      hostId: host.id,
      dashboardVersion: effectiveDashboardVersion,
      // A server that did not offer the pool must never be asked for it.
      poolProjectionVersion: effectivePoolProjectionVersion ?? undefined,
      transport,
    });
  }, [
    workspaceId,
    effectiveRootCommanderId,
    host.id,
    effectiveDashboardVersion,
    effectivePoolProjectionVersion,
    transport,
  ]);

  // Symmetric setup/cleanup: React Strict Mode cleanup calls restartable
  // `setVisible(false)` rather than permanently disposing the memoized controller.
  useEffect(() => {
    if (!controller) return;
    controller.setVisible(isTabVisible);
    return () => {
      controller.setVisible(false);
    };
  }, [controller, isTabVisible]);

  // Leaving the app does not hide this tab, so a connection lost meanwhile would
  // stay down once its automatic reconnects are used up.
  const rootResolveFailed = activeRootResolution.status === "error";
  useEffect(() => {
    if (!isTabVisible) return;
    return subscribeSwarmVisibilityRefresh(
      () => {
        if (rootResolveFailed) {
          setRootResolveNonce((n) => n + 1);
        } else {
          controller?.reconnectIfNeeded();
        }
      },
      undefined,
      { appState: AppState },
    );
  }, [controller, isTabVisible, rootResolveFailed]);

  // Auto-clear task highlight outside React state updaters; cleans up on unmount or re-trigger.
  useEffect(() => {
    if (!highlightState.taskId || highlightState.nonce === 0) return;
    const targetNonce = highlightState.nonce;
    const timer = setTimeout(() => {
      setHighlightState((prev) =>
        clearTaskHighlightIfMatching(prev, targetNonce),
      );
    }, SWARM_TASK_HIGHLIGHT_DURATION_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [highlightState.taskId, highlightState.nonce]);

  // Clean up any pending scroll retry timer and invalidate in-flight scope ops on unmount.
  useEffect(() => {
    return () => {
      scopeTokenRef.current += 1;
      activeBriefTokenRef.current = null;
      briefBusyRef.current = false;
      if (scrollRetryTimerRef.current !== null) {
        clearTimeout(scrollRetryTimerRef.current);
        scrollRetryTimerRef.current = null;
      }
      pendingScrollTaskIdRef.current = null;
      pendingContractScrollRef.current = null;
    };
  }, []);

  const snapshot = useSyncExternalStore(
    controller ? controller.subscribe : NOOP_SUBSCRIBE,
    controller ? controller.getSnapshot : () => EMPTY_SNAPSHOT,
  );

  // Synchronously update authoritative scope/controller refs during render so
  // in-flight Brief receipts or scroll retry timers firing before passive
  // `useEffect` immediately observe scope invalidation (R2-2-P2-4).
  const currentScopeKey = snapshot.scopeKey ?? null;
  const scopeOrControllerChangedInRender =
    (authoritativeScopeKeyRef.current !== null &&
      currentScopeKey !== authoritativeScopeKeyRef.current) ||
    (activeControllerRef.current !== null &&
      controller !== activeControllerRef.current);
  authoritativeScopeKeyRef.current = currentScopeKey;
  activeControllerRef.current = controller;
  if (scopeOrControllerChangedInRender) {
    scopeTokenRef.current += 1;
    activeBriefTokenRef.current = null;
    briefBusyRef.current = false;
    activePoolWriteRef.current = null;
    poolDraftsRef.current = null;
    boardContainerYRef.current = null;
    membersContainerYRef.current = null;
    narrowOverviewContainerOffsetYRef.current = null;
    overviewSideSectionOffsetYRef.current = null;
    collaborationViewOffsetYRef.current = null;
    contractCardOffsetsRef.current.clear();
    pendingContractScrollRef.current = null;
    if (scrollRetryTimerRef.current !== null) {
      clearTimeout(scrollRetryTimerRef.current);
      scrollRetryTimerRef.current = null;
    }
    pendingScrollTaskIdRef.current = null;
  }
  if (snapshot.directoryRevoked) {
    pendingContractScrollRef.current = null;
    narrowOverviewContainerOffsetYRef.current = null;
    overviewSideSectionOffsetYRef.current = null;
    collaborationViewOffsetYRef.current = null;
    contractCardOffsetsRef.current.clear();
  }
  const wasInOverviewCollab =
    lastRenderedTabLocationRef.current.activeTab === "overview" &&
    lastRenderedTabLocationRef.current.sideRailTab === "collaboration";
  const isInOverviewCollab =
    tabState.activeTab === "overview" &&
    tabState.sideRailTab === "collaboration";
  lastRenderedTabLocationRef.current = {
    activeTab: tabState.activeTab,
    sideRailTab: tabState.sideRailTab,
  };
  if (wasInOverviewCollab && !isInOverviewCollab) {
    pendingContractScrollRef.current = null;
  }
  if (tabState.activeTab !== "board") {
    boardContainerYRef.current = null;
  }
  if (tabState.activeTab !== "members") {
    membersContainerYRef.current = null;
  }
  if (tabState.activeTab !== "overview") {
    narrowOverviewContainerOffsetYRef.current = null;
    overviewSideSectionOffsetYRef.current = null;
    collaborationViewOffsetYRef.current = null;
    contractCardOffsetsRef.current.clear();
  } else if (tabState.sideRailTab !== "collaboration") {
    collaborationViewOffsetYRef.current = null;
    contractCardOffsetsRef.current.clear();
  }

  // Synchronously clear cached presence rect and advance measure generation on
  // any workspace/commander/scopeKey transition so scope A's rect is NEVER
  // registered under scope B before B completes a fresh measurement (R2-2-P2-5).
  const presenceScopeKey = `${host.id}:${workspaceId}:${tab?.id ?? ""}:${presenceRootCommanderId}:${currentScopeKey ?? ""}`;
  if (
    presenceScopeKeyRef.current !== null &&
    presenceScopeKeyRef.current !== presenceScopeKey
  ) {
    measureSeqRef.current += 1;
    lastMeasuredRectRef.current = null;
  }
  presenceScopeKeyRef.current = presenceScopeKey;

  const publishPresence = useCallback(
    (rect: SwarmDashboardWindowRect | null) => {
      lastMeasuredRectRef.current = rect;
      if (
        !presenceRegistry ||
        !presenceRootCommanderId ||
        !instanceIdRef.current
      ) {
        return;
      }
      presenceRegistry.upsert(instanceIdRef.current, {
        workspaceId,
        tabId: tab?.id ?? null,
        rootCommanderId: presenceRootCommanderId,
        rect,
      });
    },
    [presenceRegistry, presenceRootCommanderId, tab?.id, workspaceId],
  );

  const measureRootWindowRect = useCallback(() => {
    if (!presenceRegistry) {
      return;
    }
    const seq = ++measureSeqRef.current;
    const capturedInstanceId = instanceIdRef.current;
    const capturedScopeKey = presenceScopeKeyRef.current;
    const node = rootViewRef.current as
      | (View & {
          measureInWindow?: (
            cb: (x: number, y: number, width: number, height: number) => void,
          ) => void;
        })
      | null;
    if (!node || typeof node.measureInWindow !== "function") {
      publishPresence(null);
      return;
    }
    try {
      node.measureInWindow((x, y, width, height) => {
        if (
          !mountedRef.current ||
          seq !== measureSeqRef.current ||
          capturedInstanceId !== instanceIdRef.current ||
          capturedScopeKey !== presenceScopeKeyRef.current
        ) {
          return;
        }
        const nextRect: SwarmDashboardWindowRect | null =
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          Number.isFinite(width) &&
          Number.isFinite(height) &&
          width > 0 &&
          height > 0
            ? { x, y, width, height }
            : null;
        publishPresence(nextRect);
      });
    } catch {
      if (
        mountedRef.current &&
        seq === measureSeqRef.current &&
        capturedInstanceId === instanceIdRef.current &&
        capturedScopeKey === presenceScopeKeyRef.current
      ) {
        publishPresence(null);
      }
    }
  }, [presenceRegistry, publishPresence]);

  // Commit-phase (`useLayoutEffect`) mount/unmount lifecycle so unmounting or
  // changing presence registry synchronously unregisters the old rect before
  // paint and before any passive effect runs (R3-2-P2-1).
  useLayoutEffect(() => {
    mountedRef.current = true;
    const instanceId = instanceIdRef.current;
    return () => {
      mountedRef.current = false;
      measureSeqRef.current += 1;
      lastMeasuredRectRef.current = null;
      if (instanceId) {
        presenceRegistry?.remove(instanceId);
      }
    };
  }, [presenceRegistry]);

  // Commit-phase (`useLayoutEffect`) scope presence registration: switching
  // scope synchronously unregisters the previous scope's entry during commit
  // cleanup (and setup) before passive effects or paint can observe a stale
  // rect from the old scope (R3-2-P2-1).
  useLayoutEffect(() => {
    const prevCommittedScope = committedPresenceScopeKeyRef.current;
    const scopeChanged =
      prevCommittedScope !== null && prevCommittedScope !== presenceScopeKey;
    committedPresenceScopeKeyRef.current = presenceScopeKey;
    presenceScopeKeyRef.current = presenceScopeKey;
    measureSeqRef.current += 1;
    const capturedScopeKey = presenceScopeKey;
    const instanceId = instanceIdRef.current;
    if (!presenceRegistry) {
      return;
    }
    if (scopeChanged || !presenceRootCommanderId) {
      lastMeasuredRectRef.current = null;
      if (instanceId) {
        presenceRegistry.remove(instanceId);
      }
    }
    if (!presenceRootCommanderId) {
      return;
    }
    measureRootWindowRect();
    return () => {
      if (
        !mountedRef.current ||
        presenceScopeKeyRef.current !== capturedScopeKey
      ) {
        measureSeqRef.current += 1;
        lastMeasuredRectRef.current = null;
        if (instanceId) {
          presenceRegistry.remove(instanceId);
        }
      }
    };
  }, [
    isTabVisible,
    measureRootWindowRect,
    presenceRegistry,
    presenceRootCommanderId,
    presenceScopeKey,
    tab?.id,
    windowHeight,
    windowWidth,
    workspaceId,
  ]);

  // Reset transient cross-tab UI state, in-flight Brief state, and pending
  // scroll timers whenever the authoritative scope or controller switches.
  useEffect(() => {
    const nextScopeKey = snapshot.scopeKey ?? null;
    const scopeChanged =
      lastScopeKeyRef.current !== null &&
      nextScopeKey !== null &&
      lastScopeKeyRef.current !== nextScopeKey;
    const controllerChanged =
      lastCommittedControllerRef.current !== null &&
      controller !== lastCommittedControllerRef.current;
    if (scopeChanged || controllerChanged) {
      activeBriefTokenRef.current = null;
      briefBusyRef.current = false;
      setBriefBusyAction(null);
      setOpenPoolPanel(null);
      setPoolWrite(null);
      setPoolNotice(null);
      boardContainerYRef.current = null;
      membersContainerYRef.current = null;
      narrowOverviewContainerOffsetYRef.current = null;
      overviewSideSectionOffsetYRef.current = null;
      collaborationViewOffsetYRef.current = null;
      contractCardOffsetsRef.current.clear();
      pendingContractScrollRef.current = null;
      if (scrollRetryTimerRef.current !== null) {
        clearTimeout(scrollRetryTimerRef.current);
        scrollRetryTimerRef.current = null;
      }
      pendingScrollTaskIdRef.current = null;
      setBoardFilter(DEFAULT_BOARD_MESSAGE_FILTER);
      setBoardJumpRequest(null);
      setMembersScrollRequest(null);
      setFocusedContract(null);
      setHighlightState(INITIAL_TASK_HIGHLIGHT_STATE);
      setDrawerOpen(false);
      setDiagnosticsExpanded(false);
    }
    if (nextScopeKey !== null) {
      lastScopeKeyRef.current = nextScopeKey;
    }
    lastCommittedControllerRef.current = controller;
  }, [controller, snapshot.scopeKey]);

  const board = snapshot.board;
  // The only source of pool data. The copy on `dashboard` can be older.
  const pool = snapshot.pool;
  const directoryRevoked = Boolean(snapshot.directoryRevoked);
  const emptyRun = Boolean(snapshot.emptyRun);
  const effectiveDashboard = directoryRevoked ? null : (snapshot.dashboard ?? null);
  const effectiveCapacity =
    snapshot.authoritativeCapacity ?? board?.authoritativeCapacity ?? null;

  const agentDisplayPartsById = useMemo(
    () =>
      buildSwarmDashboardAgentDisplayPartsMap(
        board,
        snapshot.events,
        snapshot.agentTitlesById,
        effectiveDashboard,
      ),
    [board, snapshot.events, snapshot.agentTitlesById, effectiveDashboard],
  );
  const agentLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, parts] of agentDisplayPartsById) {
      map.set(id, parts.fullLabel);
    }
    return map;
  }, [agentDisplayPartsById]);

  const officialMembers = useMemo(
    () =>
      buildOfficialMembersModel({
        members: effectiveDashboard?.members ?? [],
        rootCommanderId: effectiveRootCommanderId,
        membersTotal: effectiveDashboard?.membersTotal,
        truncated: effectiveDashboard?.truncated,
        tasks: board?.tasks ?? [],
        graph: effectiveDashboard?.graph ?? null,
        recentMessages: board?.recentMessages ?? [],
        currentWorkspaceId: workspaceId,
        agentDisplayMap: agentDisplayPartsById,
        pool: snapshot.pool,
      }),
    [
      board,
      effectiveDashboard,
      effectiveRootCommanderId,
      snapshot.pool,
      workspaceId,
      agentDisplayPartsById,
    ],
  );

  const officialMemberIds = useMemo(
    () => new Set<string>(officialMembers.byAgentId.keys()),
    [officialMembers],
  );

  const otherAgents = useMemo(
    () =>
      buildOtherAgentsModel({
        otherAgents: effectiveDashboard?.otherAgents ?? [],
        otherAgentsTotal: effectiveDashboard?.otherAgentsTotal,
        truncated: effectiveDashboard?.truncated,
        rootCommanderId: effectiveRootCommanderId,
        officialMemberIds,
        currentWorkspaceId: workspaceId,
        agentDisplayMap: agentDisplayPartsById,
      }),
    [
      effectiveDashboard,
      effectiveRootCommanderId,
      officialMemberIds,
      workspaceId,
      agentDisplayPartsById,
    ],
  );

  const headerMetrics = useMemo(
    () =>
      buildSwarmHeaderMetricsSummary({
        board,
        dashboard: effectiveDashboard,
        authoritativeCapacity: effectiveCapacity,
      }),
    [board, effectiveDashboard, effectiveCapacity],
  );

  const roleKindByAgentId = useMemo(() => {
    const map = new Map<string, SwarmRoleKind>();
    for (const [id, item] of officialMembers.byAgentId) {
      map.set(id, item.roleKind);
    }
    return map;
  }, [officialMembers]);

  const taskOwnerFallbackByAgentId = useMemo(() => {
    const map = new Map<
      string,
      { readonly ownerNavigable: boolean; readonly ownerWorkspaceId: string | null }
    >();
    if (directoryRevoked) {
      return map;
    }
    for (const task of board?.tasks ?? []) {
      const ownerId = task.ownerAgentId?.trim();
      if (!ownerId) continue;
      const existing = map.get(ownerId);
      const taskWs = task.ownerWorkspaceId?.trim() || null;
      const taskNav = task.ownerNavigable === true && taskWs !== null;
      if (!existing) {
        map.set(ownerId, {
          ownerNavigable: taskNav,
          ownerWorkspaceId: taskWs,
        });
      } else if (task.ownerNavigable === false) {
        map.set(ownerId, {
          ownerNavigable: false,
          ownerWorkspaceId: existing.ownerWorkspaceId ?? taskWs,
        });
      } else if (!existing.ownerNavigable && taskNav) {
        map.set(ownerId, {
          ownerNavigable: true,
          ownerWorkspaceId: taskWs,
        });
      }
    }
    return map;
  }, [board?.tasks, directoryRevoked]);

  const navigableByAgentId = useMemo(() => {
    const map = new Map<string, boolean>();
    if (directoryRevoked) {
      return map;
    }
    for (const [id, item] of officialMembers.byAgentId) {
      map.set(id, item.navigable && item.agentWorkspaceId !== null);
    }
    for (const item of otherAgents.items) {
      if (!map.has(item.agentId)) {
        map.set(item.agentId, item.navigable && item.agentWorkspaceId !== null);
      }
    }
    return map;
  }, [directoryRevoked, officialMembers, otherAgents]);

  const canNavigateAgent = useCallback(
    (agentId: string): boolean => {
      const trimmedId = agentId.trim();
      if (!trimmedId) return false;
      const fallback = taskOwnerFallbackByAgentId.get(trimmedId);
      return resolveSwarmAgentNavigation({
        agentId: trimmedId,
        directoryRevoked,
        dashboard: effectiveDashboard,
        fallbackOwnerNavigable: fallback?.ownerNavigable ?? null,
        fallbackWorkspaceId: fallback?.ownerWorkspaceId ?? null,
      }).navigable;
    },
    [directoryRevoked, effectiveDashboard, taskOwnerFallbackByAgentId],
  );

  const taskMessageLinkMap = useMemo(
    () =>
      buildSwarmTaskMessageLinkMap(
        board?.recentMessages,
        effectiveDashboard?.messageRoutes ?? null,
      ),
    [board?.recentMessages, effectiveDashboard?.messageRoutes],
  );

  const layoutMode = classifySwarmDashboardLayout(panelWidth, layout.compact);
  const messageBoardLayoutMode: "compact" | "medium" | "wide" =
    layoutMode === "narrow" ? "compact" : layoutMode;

  // Full-clear cached scroll offsets only when the layout tree structure itself changes.
  useEffect(() => {
    columnOffsetYRef.current.clear();
    columnTaskListOffsetYRef.current.clear();
    taskOffsetsRef.current.clear();
  }, [layoutMode]);

  // When filtering or collapsing, prune ONLY hidden/unmounted groups so still-visible
  // columns and task cards keep their valid coordinates without requiring a new `onLayout`.
  useEffect(() => {
    pruneDashboardScrollOffsetsForFilter(
      {
        columnYByGroup: columnOffsetYRef.current,
        taskListYByGroup: columnTaskListOffsetYRef.current,
        taskOffsetById: taskOffsetsRef.current,
      },
      tabState.taskFilter,
      tabState.doneExpanded,
    );
  }, [tabState.taskFilter, tabState.doneExpanded]);

  useEffect(() => {
    if (tabState.activeTab !== "overview") {
      columnOffsetYRef.current.clear();
      columnTaskListOffsetYRef.current.clear();
      taskOffsetsRef.current.clear();
    }
    if (tabState.activeTab !== "board") {
      boardContainerYRef.current = null;
    }
    if (tabState.activeTab !== "members") {
      membersContainerYRef.current = null;
      setPoolNotice((prev) =>
        prev && isMembersPoolWrite(prev.source) ? null : prev,
      );
    }
  }, [tabState.activeTab]);

  const groupedTasks = useMemo(
    () => groupDashboardTasks(board?.tasks ?? []),
    [board?.tasks],
  );

  const boardTaskIds = useMemo(() => {
    const set = new Set<string>();
    for (const task of board?.tasks ?? []) {
      set.add(task.taskId);
    }
    return set;
  }, [board?.tasks]);

  const navCapabilities = useMemo<SwarmNavigationCapabilities>(
    () => ({
      openAgent: navigation?.openAgent,
      openWorkspace: navigation?.openWorkspace,
      workspaceLayout,
      serverId: host.id,
    }),
    [host.id, navigation?.openAgent, navigation?.openWorkspace, workspaceLayout],
  );

  const showInfoToast = useCallback(
    (message: string) => {
      toast.show(message, { variant: "info" });
    },
    [toast],
  );

  const handleOpenAgentById = useCallback(
    (agentId: string, targetWorkspaceId?: string | null) => {
      const trimmedId = agentId.trim();
      if (!trimmedId || directoryRevoked) {
        return;
      }
      const label = agentLabelById.get(trimmedId) ?? trimmedId;
      const fallback = taskOwnerFallbackByAgentId.get(trimmedId);
      const navResolution = resolveSwarmAgentNavigation({
        agentId: trimmedId,
        directoryRevoked,
        dashboard: effectiveDashboard,
        fallbackOwnerNavigable: fallback?.ownerNavigable ?? null,
        fallbackWorkspaceId:
          targetWorkspaceId ?? fallback?.ownerWorkspaceId ?? null,
      });
      if (!navResolution.navigable) {
        toast.show(t("panel.ownerNotNavigableToast", { owner: label }), {
          variant: "warning",
        });
        return;
      }
      const result = navigateToSwarmAgent(
        {
          agentId: trimmedId,
          ownerWorkspaceId: navResolution.workspaceId,
          ownerNavigable: true,
          currentWorkspaceId: workspaceId,
        },
        navCapabilities,
      );
      if (result.ok) {
        if (result.degradedToWorkspace) {
          toast.show(
            t("panel.ownerNavigationWorkspaceFallbackToast", { owner: label }),
            { variant: "info" },
          );
        }
        return;
      }
      if (result.reason === "navigation_unavailable") {
        toast.show(t("panel.ownerNavigationUnavailableToast"), {
          variant: "warning",
        });
      } else if (result.reason === "error") {
        toast.show(
          t("panel.ownerNavigationFailedToast", {
            owner: label,
            error: result.detail ?? "unknown error",
          }),
          { variant: "error" },
        );
      }
    },
    [
      agentLabelById,
      directoryRevoked,
      effectiveDashboard,
      navCapabilities,
      t,
      taskOwnerFallbackByAgentId,
      toast,
      workspaceId,
    ],
  );

  /** Whether `handleOpenAgentById` would open the session of a navigable member. */
  const canOpenAgentById = useCallback(
    (agentId: string, targetWorkspaceId: string | null) =>
      canOpenSwarmAgentSession(
        {
          agentId,
          ownerWorkspaceId: targetWorkspaceId,
          currentWorkspaceId: workspaceId,
        },
        navCapabilities,
      ),
    [navCapabilities, workspaceId],
  );

  const clearScrollRetryTimer = useCallback(() => {
    if (scrollRetryTimerRef.current !== null) {
      clearTimeout(scrollRetryTimerRef.current);
      scrollRetryTimerRef.current = null;
    }
  }, []);

  const attemptScrollToTask = useCallback(
    (taskId: string): boolean => {
      const y = computeDashboardTaskScrollY(taskId, {
        layoutMode,
        wideSplitY: wideSplitOffsetYRef.current,
        wideMainY: wideMainOffsetYRef.current,
        taskBoardY: taskBoardOffsetYRef.current,
        columnsGridY: columnsGridOffsetYRef.current,
        columnYByGroup: columnOffsetYRef.current,
        taskListYByGroup: columnTaskListOffsetYRef.current,
        taskOffsetById: taskOffsetsRef.current,
      });
      if (y === null) {
        return false;
      }
      scrollViewRef.current?.scrollTo({
        y: Math.max(0, y - 24),
        animated: true,
      });
      return true;
    },
    [layoutMode],
  );

  const flushPendingTaskScroll = useCallback(() => {
    const pendingId = pendingScrollTaskIdRef.current;
    if (!pendingId) return;
    if (attemptScrollToTask(pendingId)) {
      pendingScrollTaskIdRef.current = null;
      clearScrollRetryTimer();
    }
  }, [attemptScrollToTask, clearScrollRetryTimer]);

  const handleJumpToTask = useCallback(
    (targetTaskId: string) => {
      const resolution = resolveTaskJumpTarget(board?.tasks ?? [], targetTaskId);
      if (!resolution.found) {
        toast.show(
          t("panel.dependencyTargetMissing", { taskId: targetTaskId }),
          { variant: "warning" },
        );
        return;
      }

      setDrawerOpen(false);
      setFocusedContract(null);
      clearScrollRetryTimer();

      const needsTabSwitch = tabState.activeTab !== "overview";
      const needsFilterReset =
        tabState.taskFilter !== "all" &&
        resolution.targetGroup !== null &&
        tabState.taskFilter !== resolution.targetGroup;
      const needsExpandDone =
        resolution.shouldExpandFinished &&
        !tabState.doneExpanded &&
        tabState.taskFilter !== "done";
      const requiresRelayout =
        needsTabSwitch || needsFilterReset || needsExpandDone;

      if (requiresRelayout) {
        setTabState({
          ...tabState,
          activeTab: "overview",
          taskFilter: needsFilterReset ? "all" : tabState.taskFilter,
          doneExpanded: needsExpandDone ? true : tabState.doneExpanded,
        });
      }

      setHighlightState((prev) => triggerTaskHighlight(prev, resolution.taskId));
      pendingScrollTaskIdRef.current = resolution.taskId;
      const capturedController = controller;
      const capturedScopeKey = authoritativeScopeKeyRef.current;
      const jumpScopeToken = scopeTokenRef.current;
      const isJumpScopeCurrent = (): boolean =>
        mountedRef.current &&
        capturedController === activeControllerRef.current &&
        capturedScopeKey === authoritativeScopeKeyRef.current &&
        jumpScopeToken === scopeTokenRef.current;

      if (requiresRelayout) {
        taskOffsetsRef.current.delete(resolution.taskId);
        // Fallback retry in case layout events already fired before state flushed.
        scrollRetryTimerRef.current = setTimeout(() => {
          scrollRetryTimerRef.current = null;
          if (!isJumpScopeCurrent()) {
            return;
          }
          flushPendingTaskScroll();
        }, 90);
      } else if (attemptScrollToTask(resolution.taskId)) {
        pendingScrollTaskIdRef.current = null;
      } else {
        scrollRetryTimerRef.current = setTimeout(() => {
          scrollRetryTimerRef.current = null;
          if (!isJumpScopeCurrent()) {
            return;
          }
          flushPendingTaskScroll();
        }, 90);
      }
    },
    [
      attemptScrollToTask,
      board?.tasks,
      clearScrollRetryTimer,
      controller,
      flushPendingTaskScroll,
      setTabState,
      t,
      tabState,
      toast,
    ],
  );

  const flushPendingContractScroll = useCallback((): boolean => {
    const pending = pendingContractScrollRef.current;
    if (!pending) {
      return false;
    }
    if (
      directoryRevoked ||
      pending.scopeKey !== authoritativeScopeKeyRef.current ||
      pending.scopeToken !== scopeTokenRef.current
    ) {
      pendingContractScrollRef.current = null;
      return false;
    }
    if (
      layoutMode === "wide" ||
      tabState.activeTab !== "overview" ||
      tabState.sideRailTab !== "collaboration"
    ) {
      return false;
    }
    const targetY = computeDashboardContractScrollY({
      target: {
        contractKey: pending.contractKey,
        version: pending.version,
      },
      contracts: board?.contracts ?? [],
      narrowOverviewOffsetY: narrowOverviewContainerOffsetYRef.current,
      sideSectionOffsetY: overviewSideSectionOffsetYRef.current,
      collaborationOffsetY: collaborationViewOffsetYRef.current,
      cardOffsetsInCollaboration: contractCardOffsetsRef.current,
    });
    if (targetY === null || !scrollViewRef.current) {
      return false;
    }
    pendingContractScrollRef.current = null;
    scrollViewRef.current.scrollTo({
      y: targetY,
      animated: true,
    });
    return true;
  }, [
    board?.contracts,
    directoryRevoked,
    layoutMode,
    tabState.activeTab,
    tabState.sideRailTab,
  ]);

  useEffect(() => {
    if (
      !directoryRevoked &&
      layoutMode !== "wide" &&
      tabState.activeTab === "overview" &&
      tabState.sideRailTab === "collaboration" &&
      pendingContractScrollRef.current !== null
    ) {
      flushPendingContractScroll();
    }
  }, [
    directoryRevoked,
    flushPendingContractScroll,
    focusedContract,
    layoutMode,
    tabState.activeTab,
    tabState.sideRailTab,
  ]);

  const handleJumpToContract = useCallback(
    (contractKey: string, version: number | null = null) => {
      if (directoryRevoked) {
        return;
      }
      setFocusedContract({ contractKey, version });
      setTabState(applyContractJumpToTabState(tabState));
      if (layoutMode !== "wide") {
        contractScrollSeqRef.current += 1;
        pendingContractScrollRef.current = {
          contractKey,
          version,
          seq: contractScrollSeqRef.current,
          scopeKey: authoritativeScopeKeyRef.current,
          scopeToken: scopeTokenRef.current,
        };
        flushPendingContractScroll();
      } else {
        pendingContractScrollRef.current = null;
      }
    },
    [
      directoryRevoked,
      flushPendingContractScroll,
      layoutMode,
      setTabState,
      tabState,
    ],
  );

  const handleJumpToActivityEvent = useCallback(
    (clue?: BoardOutOfWindowActivityClue | null) => {
      pendingContractScrollRef.current = null;
      setTabState({
        ...tabState,
        activeTab: "overview",
        sideRailTab: "activity",
      });
      if (clue?.taskId) {
        controller?.setFilter({ taskId: clue.taskId, kind: null });
      }
      setDrawerOpen(true);
    },
    [controller, setTabState, tabState],
  );

  const handleFilterBoardByMember = useCallback(
    (agentId: string) => {
      const trimmed = agentId.trim();
      if (!trimmed) return;
      pendingContractScrollRef.current = null;
      controller?.setFocusedMemberId(trimmed);
      setBoardFilter(DEFAULT_BOARD_MESSAGE_FILTER);
      setTabState({
        ...tabState,
        activeTab: "board",
      });
    },
    [controller, setTabState, tabState],
  );

  const handleFilterBoardAnnouncements = useCallback(() => {
    pendingContractScrollRef.current = null;
    controller?.setFocusedMemberId(null);
    setBoardFilter({
      ...DEFAULT_BOARD_MESSAGE_FILTER,
      scope: "announcement",
    });
    setTabState({
      ...tabState,
      activeTab: "board",
    });
  }, [controller, setTabState, tabState]);

  const handleFocusMemberInGraph = useCallback(
    (agentId: string) => {
      const trimmed = agentId.trim();
      if (!trimmed) return;
      pendingContractScrollRef.current = null;
      controller?.setFocusedMemberId(trimmed);
      setTabState({
        ...tabState,
        activeTab: "graph",
      });
    },
    [controller, setTabState, tabState],
  );

  const handleSelectTab = useCallback(
    (nextTab: SwarmDashboardTab) => {
      if (nextTab !== "overview") {
        pendingContractScrollRef.current = null;
      }
      if (nextTab === "members") {
        const focusedId = snapshot.focusedMemberId?.trim() || null;
        if (focusedId) {
          membersScrollSeqRef.current += 1;
          setMembersScrollRequest({
            memberId: focusedId,
            seq: membersScrollSeqRef.current,
          });
        }
      }
      setTabState({
        ...tabState,
        activeTab: nextTab,
      });
    },
    [setTabState, snapshot.focusedMemberId, tabState],
  );

  const handleOpenMembersTab = useCallback(() => {
    handleSelectTab("members");
  }, [handleSelectTab]);

  const handleOpenWorkerPool = useCallback(() => {
    pendingContractScrollRef.current = null;
    setMembersScrollRequest(null);
    setTabState({
      ...tabState,
      activeTab: "members",
    });
    // Stopped workers and the pool come first on Members, above any focused member.
    scrollViewRef.current?.scrollTo({ y: 0, animated: true });
  }, [setTabState, tabState]);

  const handleViewMemberInMembers = useCallback(
    (agentId: string) => {
      const trimmed = agentId.trim();
      if (!trimmed) return;
      pendingContractScrollRef.current = null;
      controller?.setFocusedMemberId(trimmed);
      membersScrollSeqRef.current += 1;
      setMembersScrollRequest({
        memberId: trimmed,
        seq: membersScrollSeqRef.current,
      });
      setTabState({
        ...tabState,
        activeTab: "members",
      });
    },
    [controller, setTabState, tabState],
  );

  const handleMembersScrollHandled = useCallback((seq: number) => {
    setMembersScrollRequest((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handleRequestBoardExternalScroll = useCallback(
    (offsetYInBoard: number): boolean => {
      if (
        !scrollViewRef.current ||
        boardContainerYRef.current === null ||
        !Number.isFinite(boardContainerYRef.current) ||
        !Number.isFinite(offsetYInBoard)
      ) {
        return false;
      }
      scrollViewRef.current.scrollTo({
        y: Math.max(0, boardContainerYRef.current + offsetYInBoard - 12),
        animated: true,
      });
      return true;
    },
    [],
  );

  const handleRequestMembersExternalScroll = useCallback(
    (offsetYInMembers: number): boolean => {
      if (
        !scrollViewRef.current ||
        membersContainerYRef.current === null ||
        !Number.isFinite(membersContainerYRef.current) ||
        !Number.isFinite(offsetYInMembers)
      ) {
        return false;
      }
      scrollViewRef.current.scrollTo({
        y: Math.max(0, membersContainerYRef.current + offsetYInMembers - 12),
        animated: true,
      });
      return true;
    },
    [],
  );

  const handleViewTaskMessages = useCallback(
    (taskId: string) => {
      const trimmed = taskId.trim();
      if (!trimmed || directoryRevoked) return;
      controller?.setFocusedMemberId(null);
      setBoardFilter({
        ...DEFAULT_BOARD_MESSAGE_FILTER,
        taskId: trimmed,
      });
      const linkInfo = taskMessageLinkMap.get(trimmed);
      if (linkInfo?.latestMessageId) {
        boardJumpNonceRef.current += 1;
        setBoardJumpRequest({
          kind: "messageId",
          messageId: linkInfo.latestMessageId,
          nonce: boardJumpNonceRef.current,
        });
      } else {
        setBoardJumpRequest(null);
      }
      setTabState({
        ...tabState,
        activeTab: "board",
      });
    },
    [controller, directoryRevoked, setTabState, tabState, taskMessageLinkMap],
  );

  const handleOpenTaskEvents = useCallback(
    (taskId: string) => {
      controller?.setFilter({ taskId });
      setDrawerOpen(true);
    },
    [controller],
  );

  // React to incoming retarget params (`taskId`, `tab`, `viewVersion`, `section`,
  // `messageId`, `memberId`, `contractKey`, `contractVersion`) when `revision` bumps.
  // Keep deep links pending until root resolution and the controller's initial
  // scope have stabilized so scopeKey resets cannot wipe the target (Wave 5B P1-6).
  useEffect(() => {
    if (handledRevisionRef.current === revision) return;

    const resolved = resolveSwarmDashboardRetarget(tabState, params);

    const readyToConsume = canConsumeSwarmDashboardRetarget({
      resolved,
      rootStatus: activeRootResolution.status,
      hasController: controller !== null,
      snapshotLoading: snapshot.loading,
      hasBoard: board !== null,
      emptyRun,
      directoryRevoked,
      scopeKey: snapshot.scopeKey ?? null,
    });
    if (!readyToConsume) {
      return;
    }

    handledRevisionRef.current = revision;

    if (!resolved.hasAction) {
      return;
    }

    if (resolved.jumpTaskId) {
      if (resolved.focusMemberId) {
        controller?.setFocusedMemberId(resolved.focusMemberId);
      }
      handleJumpToTask(resolved.jumpTaskId);
      return;
    }

    if (resolved.focusContract) {
      handleJumpToContract(
        resolved.focusContract.contractKey,
        resolved.focusContract.version,
      );
      return;
    }

    if (
      resolved.nextTabState.activeTab !== tabState.activeTab ||
      resolved.nextTabState.sideRailTab !== tabState.sideRailTab
    ) {
      setTabState(resolved.nextTabState);
    }

    if (resolved.focusMemberId) {
      controller?.setFocusedMemberId(resolved.focusMemberId);
      if (resolved.nextTabState.activeTab === "members") {
        membersScrollSeqRef.current += 1;
        setMembersScrollRequest({
          memberId: resolved.focusMemberId,
          seq: membersScrollSeqRef.current,
        });
      }
    }

    if (resolved.jumpMessageId) {
      boardJumpNonceRef.current += 1;
      setBoardJumpRequest({
        kind: "messageId",
        messageId: resolved.jumpMessageId,
        nonce: boardJumpNonceRef.current,
      });
    }

    if (resolved.shouldOpenActivityFeed) {
      if (
        layoutMode !== "wide" &&
        overviewSideSectionOffsetYRef.current !== null
      ) {
        scrollViewRef.current?.scrollTo({
          y: Math.max(0, overviewSideSectionOffsetYRef.current - 16),
          animated: true,
        });
      }
    }
  }, [
    activeRootResolution.status,
    board,
    controller,
    directoryRevoked,
    emptyRun,
    handleJumpToContract,
    handleJumpToTask,
    layoutMode,
    params,
    revision,
    setTabState,
    snapshot.loading,
    snapshot.scopeKey,
    tabState,
  ]);

  const handleBriefDecision = useCallback(
    async (decision: "confirm" | "cancel") => {
      if (
        !board ||
        !effectiveRootCommanderId ||
        !isSwarmBriefPendingConfirmation(board.brief)
      ) {
        return;
      }
      if (briefBusyRef.current) {
        return;
      }
      const input = buildSwarmBriefDecisionInput({
        workspaceId,
        rootCommanderId: effectiveRootCommanderId,
        board,
        decision,
      });
      if (!input) {
        return;
      }

      const opToken = scopeTokenRef.current;
      const opController = controller;
      const opScopeKey = authoritativeScopeKeyRef.current;
      const isOpScopeCurrent = (): boolean =>
        mountedRef.current &&
        opController !== null &&
        opController === activeControllerRef.current &&
        opScopeKey === authoritativeScopeKeyRef.current &&
        opToken === scopeTokenRef.current;
      activeBriefTokenRef.current = opToken;
      briefBusyRef.current = true;
      setBriefBusyAction(decision);
      try {
        const result = await decideBriefRpc(input);
        if (!isOpScopeCurrent()) {
          return;
        }
        if (result.ok) {
          opController?.applyExternalBoardPatch({
            runId: input.runId,
            generation: input.generation,
            revision: result.revision,
            eventSeq: result.eventSeq,
            brief: result.brief,
            boardStatus: result.boardStatus,
          });
          toast.show(
            decision === "confirm"
              ? t("dashboard.brief.confirmSuccess")
              : t("dashboard.brief.cancelSuccess"),
            { variant: decision === "confirm" ? "success" : "info" },
          );
          // Sync incrementally from the pre-decision consumed cursor for BOTH
          // confirm and cancel so `brief` and `run_status_changed` events arrive
          // and empty-run cancellations immediately transition board status.
          void opController?.syncIncremental();
        } else if (result.error === "COMMANDER_WAKE_FAILED") {
          toast.error(t("pool.error.COMMANDER_WAKE_FAILED"));
        } else {
          const errText = result.error ?? "unknown error";
          const isConflict = /version|conflict|stale|mismatch/i.test(errText);
          toast.show(
            isConflict
              ? t("dashboard.brief.versionConflict")
              : t("dashboard.brief.actionFailed", { error: errText }),
            { variant: isConflict ? "warning" : "error" },
          );
          void opController?.refreshFull();
        }
      } catch (err) {
        if (!isOpScopeCurrent()) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(t("dashboard.brief.actionFailed", { error: msg }));
        void opController?.refreshFull();
      } finally {
        if (isOpScopeCurrent() && activeBriefTokenRef.current === opToken) {
          activeBriefTokenRef.current = null;
          briefBusyRef.current = false;
          setBriefBusyAction(null);
        }
      }
    },
    [
      board,
      controller,
      decideBriefRpc,
      effectiveRootCommanderId,
      t,
      toast,
      workspaceId,
    ],
  );

  /**
   * Sends one pool write at a time, because each one changes the version that the
   * next has to name. Resolves to whether the server accepted it.
   */
  const runPoolWrite = useCallback(
    async (
      write: PoolWrite,
      send: () => Promise<SwarmPoolWriteResult>,
    ): Promise<boolean> => {
      if (activePoolWriteRef.current) {
        return false;
      }
      activePoolWriteRef.current = write;
      setPoolWrite(write);
      setPoolNotice(null);
      const result = await send();
      // A new run has already reset the pool UI, so this result has no place there.
      if (!mountedRef.current || activePoolWriteRef.current !== write) {
        return false;
      }
      activePoolWriteRef.current = null;
      setPoolWrite(null);
      const notice = describePoolWriteResult(result, write.appliedText, t);
      const accepted = notice.kind === "applied" || notice.kind === "proposed";
      if (accepted && write.kind !== "scale") {
        toast.show(notice.text, {
          variant: notice.kind === "applied" ? "success" : "info",
        });
      } else {
        setPoolNotice({ source: write.kind, notice });
      }
      return accepted;
    },
    [t, toast],
  );

  const handleScalePool = useCallback(
    async (input: SwarmPoolMutateInput) => {
      if (!controller) return;
      await runPoolWrite(
        { kind: "scale", appliedText: t("members.scale.appliedToast") },
        () => controller.mutatePool(input),
      );
    },
    [controller, runPoolWrite, t],
  );

  const handleEnqueueTasks = useCallback(
    async (tasks: PoolTaskSpecs) => {
      if (!controller || !board || !pool) return;
      const accepted = await runPoolWrite(
        {
          kind: "enqueue",
          appliedText: t("pool.enqueueForm.addedToast", {
            count: tasks.length,
          }),
        },
        () =>
          sendRetryablePoolWrite({
            unconfirmed: unconfirmedPoolWritesRef.current,
            target: "enqueue",
            content: {
              action: "enqueue" as const,
              runId: board.runId,
              generation: board.generation,
              tasks,
            },
            expectedVersion: pool.poolVersion,
            send: (request) => controller.mutatePool(request),
          }),
      );
      if (accepted) {
        poolDraftsRef.current = null;
        setOpenPoolPanel((prev) => (prev === "enqueue" ? null : prev));
      }
    },
    [board, controller, pool, runPoolWrite, t],
  );

  const handleDecideProposal = useCallback(
    async (
      task: WorkspaceSwarmTaskSummary,
      decision: PoolTaskDecision,
      reason?: string,
    ): Promise<boolean> => {
      if (!controller || !board) return false;
      const { taskId, version } = task;
      return runPoolWrite(
        {
          kind: "decide",
          taskId,
          appliedText:
            decision === "approve_task"
              ? t("pool.approval.approvedToast")
              : t("pool.approval.rejectedToast"),
        },
        () =>
          sendRetryablePoolWrite({
            unconfirmed: unconfirmedPoolWritesRef.current,
            target: `decide:${taskId}`,
            content: {
              decision,
              taskId,
              runId: board.runId,
              generation: board.generation,
              ...(reason && { reason }),
            },
            expectedVersion: version,
            send: (request) => controller.decidePool(request),
          }),
      );
    },
    [board, controller, runPoolWrite, t],
  );

  const handleDecideAuthorization = useCallback(
    async (workerId: string, decision: PoolAuthorization["decision"]) => {
      if (!controller || !board || !pool) return;
      await runPoolWrite(
        {
          kind: "authorize",
          authorization: { workerId, decision },
          appliedText:
            decision === "approve_authorization"
              ? t("pool.approval.authorizationApprovedToast")
              : t("pool.approval.authorizationRejectedToast"),
        },
        () =>
          sendRetryablePoolWrite({
            unconfirmed: unconfirmedPoolWritesRef.current,
            target: `authorize:${workerId}`,
            content: {
              decision,
              authorizationId: workerId,
              runId: board.runId,
              generation: board.generation,
            },
            expectedVersion: pool.poolVersion,
            send: (request) => controller.decidePool(request),
          }),
      );
    },
    [board, controller, pool, runPoolWrite, t],
  );

  const handleTogglePoolPanel = useCallback(
    (panel: "enqueue" | "approvals") => {
      setPoolNotice(null);
      setOpenPoolPanel((prev) => (prev === panel ? null : panel));
    },
    [],
  );

  const handleLoadPoolDetail = useCallback(
    (taskId: string) => {
      void controller?.loadPoolDetail(taskId, { includeLateProposals: true });
    },
    [controller],
  );

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const nextWidth = Math.round(event.nativeEvent.layout.width);
      if (nextWidth > 0) {
        setPanelWidth((prev) =>
          Math.abs(prev - nextWidth) >= 8 ? nextWidth : prev,
        );
      }
      measureRootWindowRect();
    },
    [measureRootWindowRect],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        screen: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
        },
        content: {
          padding: layoutMode === "narrow" ? 12 : 16,
          gap: 12,
        },
        headerCard: {
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 10,
        },
        headerTop: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        },
        titleGroup: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flexShrink: 1,
        },
        titleText: {
          color: theme.colors.foreground,
          fontSize: 15,
          fontWeight: "700",
        },
        subtitleText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
        },
        actionsRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
        },
        metaRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
        },
        btn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          paddingHorizontal: 9,
          paddingVertical: 5,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        btnPrimary: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        btnDisabled: {
          opacity: 0.5,
        },
        btnText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          fontWeight: "600",
        },
        btnTextPrimary: {
          color: theme.colors.accentForeground,
          fontSize: 11.5,
          fontWeight: "700",
        },
        pill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
        },
        pillMuted: {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        pillAccent: {
          borderColor: `${theme.colors.accent}48`,
          backgroundColor: `${theme.colors.accent}18`,
        },
        pillSuccess: {
          borderColor: `${theme.colors.statusSuccess}48`,
          backgroundColor: `${theme.colors.statusSuccess}18`,
        },
        pillWarning: {
          borderColor: `${theme.colors.statusWarning}48`,
          backgroundColor: `${theme.colors.statusWarning}18`,
        },
        pillDanger: {
          borderColor: `${theme.colors.statusDanger}48`,
          backgroundColor: `${theme.colors.statusDanger}18`,
        },
        pillTextMuted: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextAccent: {
          color: theme.colors.accent,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextSuccess: {
          color: theme.colors.statusSuccess,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextWarning: {
          color: theme.colors.statusWarning,
          fontSize: 11,
          fontWeight: "600",
        },
        pillTextDanger: {
          color: theme.colors.statusDanger,
          fontSize: 11,
          fontWeight: "700",
        },
        briefBanner: {
          padding: 13,
          borderRadius: 10,
          borderWidth: 1.5,
          borderColor: theme.colors.statusWarning,
          backgroundColor: `${theme.colors.statusWarning}12`,
          gap: 8,
        },
        briefHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        },
        briefTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexWrap: "wrap",
        },
        briefTitle: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "700",
        },
        briefLabel: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "700",
          marginTop: 2,
        },
        briefBody: {
          color: theme.colors.foreground,
          fontSize: 12,
          lineHeight: 17,
        },
        briefBullet: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          lineHeight: 16,
          paddingLeft: 6,
        },
        briefNotice: {
          color: theme.colors.statusWarning,
          fontSize: 11.5,
          fontWeight: "600",
        },
        underlineTabBar: {
          flexDirection: "row",
          alignItems: "center",
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: layoutMode === "narrow" ? 4 : 8,
        },
        underlineTabBtn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          paddingVertical: 8,
          paddingHorizontal: layoutMode === "narrow" ? 8 : 12,
          borderBottomWidth: 2,
          borderBottomColor: "transparent",
          flexShrink: 1,
        },
        underlineTabBtnActive: {
          borderBottomColor: theme.colors.accent,
        },
        underlineTabText: {
          color: theme.colors.foregroundMuted,
          fontSize: layoutMode === "narrow" ? 12 : 12.5,
          fontWeight: "600",
        },
        underlineTabTextActive: {
          color: theme.colors.accent,
          fontWeight: "700",
        },
        noticeBanner: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        noticeBannerText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 16,
          flex: 1,
        },
        revokedBanner: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 10,
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: `${theme.colors.statusDanger}66`,
          backgroundColor: `${theme.colors.statusDanger}14`,
        },
        revokedBannerCopy: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          flex: 1,
          minWidth: 200,
        },
        revokedBannerTextWrap: {
          flex: 1,
          gap: 2,
        },
        revokedBannerTitle: {
          color: theme.colors.statusDanger,
          fontSize: 12.5,
          fontWeight: "700",
        },
        revokedBannerBody: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 16,
        },
        taskActionsRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
        },
        diagnosticsText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
        },
        segmentBar: {
          flexDirection: "row",
          alignItems: "center",
          padding: 3,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 4,
        },
        segmentBtn: {
          flex: 1,
          paddingVertical: 6,
          paddingHorizontal: 8,
          borderRadius: 6,
          alignItems: "center",
          justifyContent: "center",
        },
        segmentBtnActive: {
          backgroundColor: theme.colors.accent,
        },
        segmentText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: "600",
        },
        segmentTextActive: {
          color: theme.colors.accentForeground,
          fontWeight: "700",
        },
        wideSplit: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 14,
        },
        wideMain: {
          flex: 1.45,
          gap: 12,
          minWidth: 0,
        },
        wideRail: {
          flex: 1,
          minWidth: 300,
          gap: 10,
        },
        filterRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
        },
        filterPill: {
          paddingHorizontal: 9,
          paddingVertical: 4,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        filterPillActive: {
          borderColor: theme.colors.accent,
          backgroundColor: `${theme.colors.accent}20`,
        },
        columnsGrid: {
          flexDirection: layoutMode === "narrow" ? "column" : "row",
          flexWrap: layoutMode === "narrow" ? "nowrap" : "wrap",
          gap: 12,
        },
        columnCard: {
          flexBasis: layoutMode === "narrow" ? undefined : "48%",
          flexGrow: 1,
          minWidth: layoutMode === "narrow" ? undefined : 240,
          padding: 11,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        },
        columnHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        columnTitle: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "700",
        },
        taskList: {
          gap: 8,
        },
        taskCard: {
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          gap: 6,
        },
        taskCardHighlighted: {
          borderWidth: 2,
          borderColor: theme.colors.accent,
          backgroundColor: `${theme.colors.accent}18`,
        },
        taskTopRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexWrap: "wrap",
        },
        taskBadgesRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 5,
          flexShrink: 1,
        },
        taskIdText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "700",
        },
        taskTitle: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "600",
          lineHeight: 17,
        },
        taskFooter: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 6,
          minWidth: 0,
        },
        taskOwnerWrap: {
          flexShrink: 1,
          maxWidth: "100%",
          minWidth: 0,
        },
        emptyCard: {
          padding: 20,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          alignItems: "center",
          gap: 8,
        },
        emptyTitle: {
          color: theme.colors.foreground,
          fontSize: 14,
          fontWeight: "700",
          textAlign: "center",
        },
        emptyBody: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 17,
          textAlign: "center",
          maxWidth: 440,
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 12,
          lineHeight: 17,
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
        },
        railCard: {
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 10,
        },
        poolMetrics: {
          flexDirection: "row",
          flexWrap: "wrap",
          columnGap: 20,
          rowGap: 10,
        },
        // Lets a group wrap its own pills once it no longer fits on one line.
        poolMetricGroup: {
          flexShrink: 1,
        },
        stoppedNotice: {
          borderColor: `${theme.colors.statusWarning}80`,
          backgroundColor: `${theme.colors.statusWarning}18`,
        },
        stoppedNoticeCopy: {
          flex: 1,
          minWidth: 0,
          gap: 2,
        },
        stoppedNoticeTitle: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          lineHeight: 17,
          fontWeight: "700",
        },
        stoppedNoticeReason: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          lineHeight: 16,
        },
      }),
    [theme, layoutMode],
  );
  const poolStyles = useMemo(() => createPoolFormStyles(theme), [theme]);

  /** A warning about stopped workers that leads to their rows on Members. */
  const renderStoppedNotice = ({
    testID,
    title,
    reason,
    onPress,
  }: {
    readonly testID: string;
    readonly title: string;
    readonly reason?: string;
    readonly onPress: () => void;
  }) => (
    <Pressable
      key={testID}
      testID={testID}
      accessibilityRole="button"
      onPress={onPress}
      style={[styles.noticeBanner, styles.stoppedNotice]}
    >
      <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
      <View style={styles.stoppedNoticeCopy}>
        <Text style={styles.stoppedNoticeTitle}>{title}</Text>
        {reason ? (
          <Text style={styles.stoppedNoticeReason}>{reason}</Text>
        ) : null}
      </View>
      <Icon name="ChevronRight" size={14} color={theme.colors.statusWarning} />
    </Pressable>
  );

  const renderTaskCard = (
    task: WorkspaceSwarmTaskSummary,
    groupKey: SwarmTaskGroupKey,
  ) => {
    const isHighlighted = highlightState.taskId === task.taskId;
    const statusColor = getTaskStatusColor(task.status, theme.colors);
    const ownerParts = task.ownerAgentId
      ? agentDisplayPartsById.get(task.ownerAgentId)
      : undefined;
    const ownerLabel = task.ownerAgentId
      ? (ownerParts?.label ??
        agentLabelById.get(task.ownerAgentId) ??
        task.ownerAgentId)
      : t("dashboard.taskUnassigned");
    const ownerDisambiguator = ownerParts?.disambiguator ?? null;
    const ownerNavResolution = task.ownerAgentId
      ? resolveSwarmAgentNavigation({
          agentId: task.ownerAgentId,
          directoryRevoked,
          dashboard: effectiveDashboard,
          fallbackOwnerNavigable: task.ownerNavigable,
          fallbackWorkspaceId: task.ownerWorkspaceId,
        })
      : { navigable: false, workspaceId: null };
    const resolvedOwnerTask: WorkspaceSwarmTaskSummary = task.ownerAgentId
      ? {
          ...task,
          ownerNavigable: ownerNavResolution.navigable,
          ownerWorkspaceId: ownerNavResolution.workspaceId,
        }
      : task;
    const poolCard = pool ? buildSwarmTaskCardModel(task) : null;
    const taskWorkers = (officialMembers.pool?.workers ?? []).filter(
      (worker) => worker.currentTaskId === task.taskId,
    );

    return (
      <View
        key={task.taskId}
        onLayout={(event) => {
          taskOffsetsRef.current.set(task.taskId, {
            group: groupKey,
            y: event.nativeEvent.layout.y,
          });
          if (pendingScrollTaskIdRef.current === task.taskId) {
            flushPendingTaskScroll();
          }
        }}
        style={[
          styles.taskCard,
          isHighlighted ? styles.taskCardHighlighted : null,
        ]}
      >
        <View style={styles.taskTopRow}>
          <View style={styles.taskBadgesRow}>
            <Text style={styles.taskIdText}>{task.taskId}</Text>
            <View
              style={[
                styles.pill,
                {
                  borderColor: `${statusColor}55`,
                  backgroundColor: `${statusColor}18`,
                },
              ]}
            >
              <Text style={[styles.pillTextMuted, { color: statusColor }]}>
                {t(getTaskStatusLabelKey(task.status))}
              </Text>
            </View>
            {poolCard ? (
              <SwarmTaskPoolBadges
                taskId={task.taskId}
                card={poolCard}
                theme={theme}
              />
            ) : null}
            <View style={[styles.pill, styles.pillMuted]}>
              <Text style={styles.pillTextMuted}>{task.roleId}</Text>
            </View>
            {typeof task.attempt === "number" && task.attempt > 1 ? (
              <View style={[styles.pill, styles.pillWarning]}>
                <Text style={styles.pillTextWarning}>
                  {t("dashboard.taskAttemptBadge", { attempt: task.attempt })}
                </Text>
              </View>
            ) : null}
            {task.isolation === "worktree" ? (
              <View style={[styles.pill, styles.pillAccent]}>
                <Text style={styles.pillTextAccent}>
                  {t("dashboard.taskWorktreeBadge")}
                </Text>
              </View>
            ) : null}
            {task.allowLeadSpawn ? (
              <View style={[styles.pill, styles.pillAccent]}>
                <Text style={styles.pillTextAccent}>
                  {t("dashboard.taskLeadBadge")}
                </Text>
              </View>
            ) : null}
          </View>

          <View style={styles.taskActionsRow}>
            {!directoryRevoked ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => handleViewTaskMessages(task.taskId)}
                style={styles.btn}
              >
                <Icon
                  name="MessageSquare"
                  size={11}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={styles.btnText}>
                  {t("overview.viewTaskMessages")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              onPress={() => handleOpenTaskEvents(task.taskId)}
              style={styles.btn}
            >
              <Icon
                name="Activity"
                size={11}
                color={theme.colors.foregroundMuted}
              />
              <Text style={styles.btnText}>
                {t("dashboard.taskFilterEventsAction")}
              </Text>
            </Pressable>
          </View>
        </View>

        <Text style={styles.taskTitle}>{task.title}</Text>

        <SwarmTaskDependencyBadges
          task={task}
          boardTaskIds={boardTaskIds}
          theme={theme}
          onJumpToTask={handleJumpToTask}
          onJumpToContract={(contractKey, version) =>
            handleJumpToContract(contractKey, version)
          }
          onToast={showInfoToast}
        />

        <SwarmTaskMetaBadges task={task} theme={theme} />

        {poolCard?.collaboration ? (
          <SwarmTaskParticipants
            task={task}
            collaboration={poolCard.collaboration}
            poolDetail={snapshot.poolDetail}
            agentDisplayMap={agentDisplayPartsById}
            theme={theme}
            canNavigateAgent={canNavigateAgent}
            onOpenAgent={handleOpenAgentById}
            onLoadDetail={handleLoadPoolDetail}
            onCloseDetail={() => controller?.closePoolDetail()}
          />
        ) : (
          <View style={styles.taskFooter}>
            {task.ownerAgentId ? (
              <View style={styles.taskOwnerWrap}>
                <SwarmTaskOwnerLink
                  task={resolvedOwnerTask}
                  ownerLabel={ownerLabel}
                  ownerDisambiguator={ownerDisambiguator}
                  currentWorkspaceId={workspaceId}
                  navigation={navCapabilities}
                  theme={theme}
                  onToast={showInfoToast}
                />
              </View>
            ) : (
              <Text style={styles.mutedText}>
                {t("dashboard.taskUnassigned")}
              </Text>
            )}
          </View>
        )}

        {taskWorkers.map(({ workerId, agentId, display, stopReason }) =>
          stopReason
            ? renderStoppedNotice({
                testID: `swarm-task-stopped-${task.taskId}-${workerId}`,
                title: t("overview.taskWorkerStopped", {
                  worker: display.fullLabel,
                }),
                reason: t(`members.workerPool.pauseReason.${stopReason}`),
                onPress: () =>
                  agentId && officialMemberIds.has(agentId)
                    ? handleViewMemberInMembers(agentId)
                    : handleOpenWorkerPool(),
              })
            : null,
        )}
      </View>
    );
  };

  const renderBriefBanner = (activeBoard: WorkspaceSwarmBoardSummary) => {
    const brief = activeBoard.brief;
    if (!brief || !isSwarmBriefPendingConfirmation(brief)) {
      return null;
    }

    const busy = briefBusyAction !== null;
    return (
      <View style={styles.briefBanner}>
        <View style={styles.briefHeader}>
          <View style={styles.briefTitleRow}>
            <Icon
              name="ShieldAlert"
              size={15}
              color={theme.colors.statusWarning}
            />
            <Text style={styles.briefTitle}>{t("dashboard.brief.title")}</Text>
            <View style={[styles.pill, styles.pillWarning]}>
              <Text style={styles.pillTextWarning}>
                {t("dashboard.brief.statusPending")}
              </Text>
            </View>
            <View style={[styles.pill, styles.pillMuted]}>
              <Text style={styles.pillTextMuted}>
                {t("dashboard.brief.versionBadge", { version: brief.version })}
              </Text>
            </View>
          </View>
        </View>

        <Text style={styles.briefNotice}>
          {t("dashboard.brief.pendingNotice")}
        </Text>

        <View>
          <Text style={styles.briefLabel}>{t("dashboard.brief.goalLabel")}</Text>
          <Text style={styles.briefBody}>{brief.goal}</Text>
        </View>

        {brief.acceptance.length > 0 ? (
          <View>
            <Text style={styles.briefLabel}>
              {t("dashboard.brief.acceptanceLabel")}
            </Text>
            {brief.acceptance.map((item, idx) => (
              <Text key={`b-acc-${idx}`} style={styles.briefBullet}>
                • {item}
              </Text>
            ))}
          </View>
        ) : null}

        {brief.writePaths.length > 0 ? (
          <View>
            <Text style={styles.briefLabel}>
              {t("dashboard.brief.writePathsLabel")}
            </Text>
            {brief.writePaths.map((item, idx) => (
              <Text key={`b-wp-${idx}`} style={styles.briefBullet}>
                • {item}
              </Text>
            ))}
          </View>
        ) : null}

        {brief.nonGoals.length > 0 ? (
          <View>
            <Text style={styles.briefLabel}>
              {t("dashboard.brief.nonGoalsLabel")}
            </Text>
            {brief.nonGoals.map((item, idx) => (
              <Text key={`b-ng-${idx}`} style={styles.briefBullet}>
                • {item}
              </Text>
            ))}
          </View>
        ) : null}

        <View style={styles.actionsRow}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            accessibilityState={{ disabled: busy, busy: briefBusyAction === "confirm" }}
            onPress={() => void handleBriefDecision("confirm")}
            style={[
              styles.btn,
              styles.btnPrimary,
              busy ? styles.btnDisabled : null,
            ]}
          >
            <Icon
              name="Check"
              size={13}
              color={theme.colors.accentForeground}
            />
            <Text style={styles.btnTextPrimary}>
              {briefBusyAction === "confirm"
                ? t("dashboard.brief.confirmingAction")
                : t("dashboard.brief.confirmAction")}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            accessibilityState={{ disabled: busy, busy: briefBusyAction === "cancel" }}
            onPress={() => void handleBriefDecision("cancel")}
            style={[styles.btn, busy ? styles.btnDisabled : null]}
          >
            <Icon name="X" size={13} color={theme.colors.foreground} />
            <Text style={styles.btnText}>
              {briefBusyAction === "cancel"
                ? t("dashboard.brief.cancellingAction")
                : t("dashboard.brief.cancelAction")}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  };

  const renderTaskBoard = (activeBoard: WorkspaceSwarmBoardSummary) => {
    const filters: readonly {
      readonly id: SwarmDashboardTaskFilter;
      readonly label: string;
    }[] = [
      { id: "all", label: t("dashboard.filterAll", { count: groupedTasks.counts.all }) },
      { id: "active", label: t("dashboard.filterActive", { count: groupedTasks.counts.active }) },
      { id: "blocked", label: t("dashboard.filterBlocked", { count: groupedTasks.counts.blocked }) },
      { id: "pending", label: t("dashboard.filterPending", { count: groupedTasks.counts.pending }) },
      { id: "done", label: t("dashboard.filterDone", { count: groupedTasks.counts.done }) },
    ];

    const allGroups: readonly {
      readonly key: SwarmTaskGroupKey;
      readonly title: string;
      readonly items: readonly WorkspaceSwarmTaskSummary[];
      readonly collapsible?: boolean;
    }[] = [
      {
        key: "active",
        title: t("dashboard.columnActive"),
        items: groupedTasks.active,
      },
      {
        key: "blocked",
        title: t("dashboard.columnBlocked"),
        items: groupedTasks.blocked,
      },
      {
        key: "pending",
        title: t("dashboard.columnPending"),
        items: groupedTasks.pending,
      },
      {
        key: "done",
        title: t("dashboard.columnDone"),
        items: groupedTasks.done,
        collapsible: true,
      },
    ];
    const visibleGroups = allGroups.filter(
      (group) =>
        tabState.taskFilter === "all" || tabState.taskFilter === group.key,
    );

    return (
      <View
        style={styles.taskList}
        onLayout={(event) => {
          taskBoardOffsetYRef.current = event.nativeEvent.layout.y;
          flushPendingTaskScroll();
        }}
      >
        {renderBriefBanner(activeBoard)}

        <View style={styles.filterRow}>
          {filters.map((item) => {
            const active = tabState.taskFilter === item.id;
            return (
              <Pressable
                key={`filter-${item.id}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() =>
                  setTabState({
                    ...tabState,
                    taskFilter: item.id,
                    doneExpanded:
                      item.id === "done" ? true : tabState.doneExpanded,
                  })
                }
                style={[
                  styles.filterPill,
                  active ? styles.filterPillActive : null,
                ]}
              >
                <Text
                  style={
                    active ? styles.pillTextAccent : styles.pillTextMuted
                  }
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View
          style={styles.columnsGrid}
          onLayout={(event) => {
            columnsGridOffsetYRef.current = event.nativeEvent.layout.y;
            flushPendingTaskScroll();
          }}
        >
          {visibleGroups.map((group) => {
            const isExpanded =
              !group.collapsible ||
              tabState.taskFilter === "done" ||
              tabState.doneExpanded;

            return (
              <View
                key={`col-${group.key}`}
                style={styles.columnCard}
                onLayout={(event) => {
                  columnOffsetYRef.current.set(
                    group.key,
                    event.nativeEvent.layout.y,
                  );
                  flushPendingTaskScroll();
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  disabled={!group.collapsible}
                  onPress={() => {
                    if (group.collapsible) {
                      setTabState({
                        ...tabState,
                        doneExpanded: !tabState.doneExpanded,
                      });
                    }
                  }}
                  style={styles.columnHeader}
                >
                  <Text style={styles.columnTitle}>
                    {group.title} ({group.items.length})
                  </Text>
                  {group.collapsible ? (
                    <Icon
                      name={isExpanded ? "ChevronDown" : "ChevronRight"}
                      size={14}
                      color={theme.colors.foregroundMuted}
                    />
                  ) : null}
                </Pressable>

                {isExpanded ? (
                  group.items.length === 0 ? (
                    <Text style={styles.mutedText}>
                      {t("dashboard.columnEmpty")}
                    </Text>
                  ) : (
                    <View
                      style={styles.taskList}
                      onLayout={(event) => {
                        columnTaskListOffsetYRef.current.set(
                          group.key,
                          event.nativeEvent.layout.y,
                        );
                        flushPendingTaskScroll();
                      }}
                    >
                      {group.items.map((item) =>
                        renderTaskCard(item, group.key),
                      )}
                    </View>
                  )
                ) : null}
              </View>
            );
          })}
        </View>
      </View>
    );
  };

  if (activeRootResolution.status === "loading") {
    return (
      <View
        ref={rootViewRef}
        collapsable={false}
        style={styles.screen}
        onLayout={handleLayout}
      >
        <Loading />
      </View>
    );
  }

  if (activeRootResolution.status === "error") {
    return (
      <View
        ref={rootViewRef}
        collapsable={false}
        style={styles.screen}
        onLayout={handleLayout}
      >
        <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>
              {t("dashboard.loadErrorTitle")}
            </Text>
            <Text style={styles.errorText}>
              {activeRootResolution.error ?? "unknown error"}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setRootResolveNonce((n) => n + 1)}
              style={[styles.btn, styles.btnPrimary]}
            >
              <Icon
                name="RefreshCw"
                size={13}
                color={theme.colors.accentForeground}
              />
              <Text style={styles.btnTextPrimary}>
                {t("dashboard.retryAction")}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    );
  }

  if (activeRootResolution.status === "unresolved") {
    return (
      <View
        ref={rootViewRef}
        collapsable={false}
        style={styles.screen}
        onLayout={handleLayout}
      >
        <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
          <View style={styles.emptyCard}>
            <Icon
              name="ShieldAlert"
              size={22}
              color={theme.colors.statusWarning}
            />
            <Text style={styles.emptyTitle}>
              {t("dashboard.unresolvedRootTitle")}
            </Text>
            <Text style={styles.emptyBody}>
              {t("dashboard.unresolvedRootBody")}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setRootResolveNonce((n) => n + 1)}
              style={[styles.btn, styles.btnPrimary]}
            >
              <Icon
                name="RefreshCw"
                size={13}
                color={theme.colors.accentForeground}
              />
              <Text style={styles.btnTextPrimary}>
                {t("dashboard.retryAction")}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    );
  }

  const renderBranch = resolveSwarmDashboardRenderBranch({
    directoryRevoked,
    loading: snapshot.loading,
    hasError: Boolean(snapshot.error),
    hasBoard: board !== null,
    emptyRun,
  });

  if (renderBranch === "loading") {
    return (
      <View
        ref={rootViewRef}
        collapsable={false}
        style={styles.screen}
        onLayout={handleLayout}
      >
        <Loading />
      </View>
    );
  }

  if (renderBranch === "error") {
    return (
      <View
        ref={rootViewRef}
        collapsable={false}
        style={styles.screen}
        onLayout={handleLayout}
      >
        <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>
              {t("dashboard.loadErrorTitle")}
            </Text>
            <Text style={styles.errorText}>{snapshot.error}</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => void controller?.refreshFull()}
              style={[styles.btn, styles.btnPrimary]}
            >
              <Icon
                name="RefreshCw"
                size={13}
                color={theme.colors.accentForeground}
              />
              <Text style={styles.btnTextPrimary}>
                {t("dashboard.retryAction")}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    );
  }

  const runStatusBadgeStyle =
    board?.status === "active"
      ? styles.pillAccent
      : board?.status === "completed"
        ? styles.pillSuccess
        : board?.status === "draining"
          ? styles.pillWarning
          : styles.pillMuted;

  const runStatusTextStyle =
    board?.status === "active"
      ? styles.pillTextAccent
      : board?.status === "completed"
        ? styles.pillTextSuccess
        : board?.status === "draining"
          ? styles.pillTextWarning
          : styles.pillTextMuted;

  const liveBadgeState = resolveSwarmDashboardLiveBadge({
    directoryRevoked,
    needsResync: snapshot.needsResync,
    subscriptionState: snapshot.subscriptionState,
    syncing: snapshot.syncing,
    latestEventSeq: snapshot.latestEventSeq,
    consumedSeq: snapshot.consumedSeq,
    error: snapshot.error,
    subscribed: snapshot.subscribed,
    isLegacyServer,
    directorySubscriptionSupported: snapshot.directorySubscriptionSupported,
    directorySubscriptionDegraded: snapshot.directorySubscriptionDegraded,
    directorySubscriptionState: snapshot.directorySubscriptionState,
  });
  const liveBadge = {
    pillStyle:
      liveBadgeState.tone === "success"
        ? styles.pillSuccess
        : liveBadgeState.tone === "warning"
          ? styles.pillWarning
          : styles.pillDanger,
    textStyle:
      liveBadgeState.tone === "success"
        ? styles.pillTextSuccess
        : liveBadgeState.tone === "warning"
          ? styles.pillTextWarning
          : styles.pillTextDanger,
    label: t(liveBadgeState.labelKey),
  };

  const degradationNotices = resolveSwarmDashboardDegradationNotices({
    directoryRevoked,
    isLegacyServer,
    projectionDegraded: Boolean(snapshot.projectionDegraded),
    directorySubscriptionDegraded: Boolean(
      snapshot.directorySubscriptionDegraded,
    ),
    hasDashboard: effectiveDashboard !== null,
    directoryComplete: effectiveDashboard?.directoryComplete ?? true,
    truncated: Boolean(effectiveDashboard?.truncated),
  });

  const capacity = effectiveCapacity;
  const watchdog = board?.watchdog;

  const tabItems: readonly {
    readonly id: SwarmDashboardTab;
    readonly label: string;
  }[] = [
    {
      id: "overview",
      label: t("dashboard.tabOverview"),
    },
    {
      id: "board",
      label:
        headerMetrics.visibleMessageCount > 0
          ? t("dashboard.tabBoardWithCount", {
              count: headerMetrics.visibleMessageCount,
            })
          : t("dashboard.tabMessagesBoard"),
    },
    {
      id: "members",
      label:
        headerMetrics.officialMemberCount > 0
          ? t("dashboard.tabMembersWithCount", {
              count: headerMetrics.officialMemberCount,
            })
          : t("dashboard.tabMembers"),
    },
    {
      id: "graph",
      label: t("dashboard.tabGraph"),
    },
  ];

  const overviewLayoutScopeKey = currentScopeKey ?? "no-scope";

  const renderOverviewSidePanels = (activeBoard: WorkspaceSwarmBoardSummary) => {
    const callbackScopeKey = currentScopeKey;
    return (
      <View
        key={`overview-side-${overviewLayoutScopeKey}`}
        style={styles.taskList}
        testID="swarm-overview-side-panels"
        onLayout={(event) => {
          if (callbackScopeKey !== authoritativeScopeKeyRef.current) return;
          overviewSideSectionOffsetYRef.current = event.nativeEvent.layout.y;
          flushPendingContractScroll();
        }}
      >
        <View accessibilityRole="tablist" style={styles.segmentBar}>
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{
              selected: tabState.sideRailTab === "collaboration",
            }}
            onPress={() =>
              setTabState({ ...tabState, sideRailTab: "collaboration" })
            }
            style={[
              styles.segmentBtn,
              tabState.sideRailTab === "collaboration"
                ? styles.segmentBtnActive
                : null,
            ]}
          >
            <Text
              style={[
                styles.segmentText,
                tabState.sideRailTab === "collaboration"
                  ? styles.segmentTextActive
                  : null,
              ]}
            >
              {t("dashboard.tabCollaboration")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{
              selected: tabState.sideRailTab === "activity",
            }}
            onPress={() => {
              pendingContractScrollRef.current = null;
              setTabState({ ...tabState, sideRailTab: "activity" });
            }}
            style={[
              styles.segmentBtn,
              tabState.sideRailTab === "activity"
                ? styles.segmentBtnActive
                : null,
            ]}
          >
            <Text
              style={[
                styles.segmentText,
                tabState.sideRailTab === "activity"
                  ? styles.segmentTextActive
                  : null,
              ]}
            >
              {t("dashboard.tabActivity")} ({snapshot.events.length})
            </Text>
          </Pressable>
        </View>

        {tabState.sideRailTab === "collaboration" ? (
          <View
            key={`overview-collab-${overviewLayoutScopeKey}`}
            testID="swarm-overview-collaboration-wrap"
            onLayout={(event) => {
              if (callbackScopeKey !== authoritativeScopeKeyRef.current) return;
              collaborationViewOffsetYRef.current = event.nativeEvent.layout.y;
              flushPendingContractScroll();
            }}
          >
            <SwarmCollaborationView
              key={`swarm-collab-${overviewLayoutScopeKey}`}
              board={activeBoard}
              currentWorkspaceId={workspaceId}
              agentLabelById={agentLabelById}
              agentDisplayPartsById={agentDisplayPartsById}
              dashboard={effectiveDashboard}
              pool={snapshot.pool}
              directoryRevoked={directoryRevoked}
              isLegacyServer={isLegacyServer}
              focusedContract={focusedContract}
              navigation={navCapabilities}
              theme={theme}
              onJumpToTask={handleJumpToTask}
              onContractCardLayout={(contractKey, version, offsetY) => {
                if (callbackScopeKey !== authoritativeScopeKeyRef.current) {
                  return;
                }
                contractCardOffsetsRef.current.set(
                  buildSwarmContractOffsetKey(contractKey, version),
                  offsetY,
                );
                flushPendingContractScroll();
              }}
              onToast={showInfoToast}
            />
          </View>
        ) : (
          <View style={styles.railCard}>
            <SwarmEventFeed
              events={snapshot.filteredEvents}
              allEvents={snapshot.events}
              tasks={board?.tasks}
              pool={snapshot.pool}
              totalEventCount={snapshot.events.length}
              filter={snapshot.filter}
              evictedThroughSeq={snapshot.evictedThroughSeq}
              needsResync={snapshot.needsResync}
              syncProblem={snapshot.syncProblem}
              hasMoreOlder={snapshot.hasMoreOlder}
              loadingOlder={snapshot.loadingOlder}
              olderFailed={snapshot.olderFailed}
              agentLabelById={agentLabelById}
              agentDisplayPartsById={agentDisplayPartsById}
              theme={theme}
              embedded={true}
              onChangeFilter={(next) => controller?.setFilter(next)}
              onLoadOlder={() => void controller?.loadOlder()}
              onResync={() => void controller?.refreshFull()}
              onJumpToTask={handleJumpToTask}
            />
          </View>
        )}
      </View>
    );
  };

  const renderOtherAgentsSummaryCard = () => (
    <SwarmOtherAgentsSummaryCard
      dashboard={effectiveDashboard}
      rootCommanderId={effectiveRootCommanderId}
      officialMemberIds={officialMemberIds}
      currentWorkspaceId={workspaceId}
      agentDisplayPartsById={agentDisplayPartsById}
      agentLabelById={agentLabelById}
      layoutMode={layoutMode}
      directoryRevoked={directoryRevoked}
      isLegacyServer={isLegacyServer}
      theme={theme}
      onOpenAgent={(agentId, targetWorkspaceId) =>
        handleOpenAgentById(agentId, targetWorkspaceId)
      }
      onOpenMembersTab={handleOpenMembersTab}
    />
  );

  const renderStoppedWorkersNotice = () => {
    const count = buildSwarmPoolMetrics(board, pool)?.stoppedWorkers ?? 0;
    return count > 0
      ? renderStoppedNotice({
          testID: "swarm-overview-stopped-workers",
          title: t("members.workerPool.stoppedTitle", { count }),
          onPress: handleOpenWorkerPool,
        })
      : null;
  };

  /** The run's task pool and workers. Renders nothing for a run without a pool. */
  const renderPoolSection = () => {
    const metrics = buildSwarmPoolMetrics(board, pool);
    if (!board || !pool || !metrics) {
      return null;
    }
    const runActive = board.status === "active";
    const locked = !runActive || poolWrite !== null;
    const { pendingProposals } = metrics;
    const queueText = POOL_QUEUE_REASONS.filter(
      (reason) => pool.queueSummary[reason] > 0,
    )
      .map((reason) =>
        t(`overview.queue.${reason}`, { count: pool.queueSummary[reason] }),
      )
      .join(" · ");
    const metricGroups: readonly {
      readonly id: string;
      readonly icon: string;
      readonly title: string;
      readonly values: readonly {
        readonly label: string;
        readonly isWarning?: boolean;
      }[];
    }[] = [
      {
        id: "tasks",
        icon: "Layers",
        title: t("overview.taskPoolTitle"),
        values: [
          {
            label: t("dashboard.overviewMetricsProgress", {
              done: metrics.doneTasks,
              total: metrics.totalTasks,
            }),
          },
          {
            label: t("dashboard.filterBlocked", {
              count: metrics.blockedTasks,
            }),
            isWarning: metrics.blockedTasks > 0,
          },
          {
            label: t("dashboard.filterPending", {
              count: metrics.pendingTasks,
            }),
          },
        ],
      },
      {
        id: "workers",
        icon: "Users",
        title: t("members.workerPool.title"),
        values: [
          {
            label: t("members.workerPool.target", {
              count: metrics.desiredWorkers,
            }),
          },
          {
            label: t("members.workerPool.working", {
              count: metrics.workingWorkers,
            }),
          },
          {
            label: t("members.workerPool.idle", {
              count: metrics.idleWorkers,
            }),
          },
          ...(metrics.stoppedWorkers > 0
            ? [
                {
                  label: t("members.workerPool.stopped", {
                    count: metrics.stoppedWorkers,
                  }),
                  isWarning: true,
                },
              ]
            : []),
        ],
      },
    ];

    return (
      <View testID="swarm-overview-pool" style={styles.railCard}>
        <View style={styles.poolMetrics}>
          {metricGroups.map((group) => (
            <View
              key={group.id}
              testID={`swarm-overview-pool-${group.id}`}
              style={[styles.metaRow, styles.poolMetricGroup]}
            >
              <Icon name={group.icon} size={14} color={theme.colors.accent} />
              <Text style={styles.columnTitle}>{group.title}</Text>
              {group.values.map(({ label, isWarning }) => (
                <View
                  key={label}
                  style={[
                    styles.pill,
                    isWarning ? styles.pillWarning : styles.pillMuted,
                  ]}
                >
                  <Text
                    style={
                      isWarning ? styles.pillTextWarning : styles.pillTextMuted
                    }
                  >
                    {label}
                  </Text>
                </View>
              ))}
            </View>
          ))}
        </View>
        <Text testID="swarm-overview-pool-queue" style={styles.mutedText}>
          {queueText || t("overview.taskPoolEmpty")}
        </Text>

        <View style={styles.actionsRow}>
          <PoolButton
            testID="swarm-overview-pool-enqueue"
            icon="Plus"
            label={t("pool.action.enqueue")}
            expanded={openPoolPanel === "enqueue"}
            disabled={!runActive && openPoolPanel !== "enqueue"}
            theme={theme}
            styles={poolStyles}
            onPress={() => handleTogglePoolPanel("enqueue")}
          />
          <PoolButton
            testID="swarm-overview-pool-scale"
            icon="SlidersHorizontal"
            label={t("pool.action.scale_pool")}
            theme={theme}
            styles={poolStyles}
            onPress={handleOpenWorkerPool}
          />
          <PoolButton
            testID="swarm-overview-pool-approvals"
            icon="ShieldCheck"
            tone={pendingProposals > 0 ? "warning" : undefined}
            label={t("pool.approval.title", { count: pendingProposals })}
            expanded={openPoolPanel === "approvals"}
            theme={theme}
            styles={poolStyles}
            onPress={() => handleTogglePoolPanel("approvals")}
          />
        </View>

        {!runActive ? (
          <View
            testID="swarm-overview-pool-draining"
            style={styles.noticeBanner}
          >
            <Icon name="Info" size={13} color={theme.colors.foregroundMuted} />
            <Text style={styles.noticeBannerText}>
              {t("pool.notice.draining")}
            </Text>
          </View>
        ) : null}

        {openPoolPanel === "enqueue" ? (
          <PoolEnqueueForm
            tasks={board.tasks}
            roleIds={listPoolRoleIds(board, pool, effectiveCapacity)}
            draftsRef={poolDraftsRef}
            locked={locked}
            submitting={poolWrite?.kind === "enqueue"}
            theme={theme}
            onSubmit={(tasks) => void handleEnqueueTasks(tasks)}
            onClose={() => handleTogglePoolPanel("enqueue")}
          />
        ) : openPoolPanel === "approvals" ? (
          <PoolApprovals
            proposals={findPoolProposals(board, pool)}
            proposerByTaskId={findPoolProposers(
              snapshot.events,
              agentDisplayPartsById,
            )}
            locked={locked}
            decidingTaskId={poolWrite?.taskId ?? null}
            theme={theme}
            onDecide={handleDecideProposal}
            onJumpToTask={handleJumpToTask}
          />
        ) : null}

        {poolNotice && !isMembersPoolWrite(poolNotice.source) ? (
          <View
            testID="swarm-overview-pool-notice"
            accessibilityRole="alert"
            style={[styles.noticeBanner, styles.pillDanger]}
          >
            <Icon
              name="AlertCircle"
              size={13}
              color={theme.colors.statusDanger}
            />
            <Text
              style={[
                styles.noticeBannerText,
                { color: theme.colors.foreground },
              ]}
            >
              {poolNotice.notice.text}
            </Text>
          </View>
        ) : null}
      </View>
    );
  };

  const renderOverviewTab = () => {
    if (!board) {
      if (directoryRevoked) {
        return null;
      }

      if (emptyRun) {
        return (
          <View style={styles.taskList}>
            <View style={styles.emptyCard}>
              <Icon
                name="Zap"
                size={22}
                color={theme.colors.foregroundMuted}
              />
              <Text style={styles.emptyTitle}>
                {t("dashboard.emptyRunTitle")}
              </Text>
              <Text style={styles.emptyBody}>
                {t("dashboard.emptyRunBody")}
              </Text>
              {headerMetrics.otherAgentCount > 0 ? (
                <Text style={styles.mutedText}>
                  {t("dashboard.emptyRunWithOtherAgentsHint", {
                    count: headerMetrics.otherAgentCount,
                  })}
                </Text>
              ) : null}
            </View>
            {renderOtherAgentsSummaryCard()}
          </View>
        );
      }

      return (
        <View style={styles.emptyCard}>
          <Icon name="Zap" size={22} color={theme.colors.foregroundMuted} />
          <Text style={styles.emptyTitle}>{t("dashboard.emptyTitle")}</Text>
          <Text style={styles.emptyBody}>{t("dashboard.emptyBody")}</Text>
        </View>
      );
    }

    if (layoutMode === "wide") {
      return (
        <>
          {renderStoppedWorkersNotice()}
          {renderPoolSection()}
          <View
            style={styles.wideSplit}
            onLayout={(event) => {
              wideSplitOffsetYRef.current = event.nativeEvent.layout.y;
              flushPendingTaskScroll();
            }}
          >
            <View
              style={styles.wideMain}
              onLayout={(event) => {
                wideMainOffsetYRef.current = event.nativeEvent.layout.y;
                flushPendingTaskScroll();
              }}
            >
              {renderTaskBoard(board)}
            </View>
            <View style={styles.wideRail}>
              {renderOtherAgentsSummaryCard()}
              {renderOverviewSidePanels(board)}
            </View>
          </View>
        </>
      );
    }

    const callbackScopeKey = currentScopeKey;
    return (
      <View
        key={`overview-narrow-${overviewLayoutScopeKey}`}
        style={styles.taskList}
        testID="swarm-overview-narrow-container"
        onLayout={(event) => {
          if (callbackScopeKey !== authoritativeScopeKeyRef.current) return;
          narrowOverviewContainerOffsetYRef.current =
            event.nativeEvent.layout.y;
          flushPendingContractScroll();
        }}
      >
        {renderStoppedWorkersNotice()}
        {renderPoolSection()}
        {renderOtherAgentsSummaryCard()}
        {renderTaskBoard(board)}
        {renderOverviewSidePanels(board)}
      </View>
    );
  };

  return (
    <View
      ref={rootViewRef}
      collapsable={false}
      style={styles.screen}
      onLayout={handleLayout}
    >
      <ScrollView
        ref={scrollViewRef}
        style={styles.screen}
        contentContainerStyle={styles.content}
        // With the keyboard open, a press must reach the pool form's buttons.
        keyboardShouldPersistTaps={pool ? "handled" : undefined}
      >
        {/* Header Card */}
        <View style={styles.headerCard}>
          <View style={styles.headerTop}>
            <View style={styles.titleGroup}>
              <Icon
                icon={TEAM_MANAGER_ICON}
                size={18}
                color={theme.colors.foreground}
              />
              <View>
                <Text style={styles.titleText}>{t("dashboard.title")}</Text>
                <Text style={styles.subtitleText}>
                  {board
                    ? t(getRunStatusLabelKey(board.status))
                    : t("dashboard.subtitleNoRun")}
                </Text>
              </View>
            </View>

            <View style={styles.actionsRow}>
              {board ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setDrawerOpen(true)}
                  style={styles.btn}
                >
                  <Icon
                    name="Activity"
                    size={12}
                    color={theme.colors.foreground}
                  />
                  <Text style={styles.btnText}>
                    {t("dashboard.openEventsAction", {
                      count: snapshot.events.length,
                    })}
                  </Text>
                </Pressable>
              ) : null}

              {board ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setDiagnosticsExpanded((prev) => !prev)}
                  style={styles.btn}
                >
                  <Text style={styles.btnText}>
                    {diagnosticsExpanded
                      ? t("dashboard.diagnosticsToggleHide")
                      : t("dashboard.diagnosticsToggleShow")}
                  </Text>
                </Pressable>
              ) : null}

              {snapshot.needsResync && !snapshot.syncProblem ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void controller?.refreshFull()}
                  style={[styles.btn, styles.btnPrimary]}
                >
                  <Icon
                    name="RefreshCw"
                    size={12}
                    color={theme.colors.accentForeground}
                  />
                  <Text style={styles.btnTextPrimary}>
                    {t("dashboard.resyncAction")}
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button"
                disabled={snapshot.syncing}
                onPress={() => void controller?.refreshFull()}
                style={[
                  styles.btn,
                  snapshot.syncing ? styles.btnDisabled : null,
                ]}
              >
                <Icon
                  name="RefreshCw"
                  size={12}
                  color={theme.colors.foreground}
                />
                <Text style={styles.btnText}>
                  {t("dashboard.refreshAction")}
                </Text>
              </Pressable>
            </View>
          </View>

          {board && diagnosticsExpanded ? (
            <Text style={styles.diagnosticsText}>
              {t("dashboard.subtitle", {
                runId: board.runId,
                revision: board.revision,
                eventSeq: snapshot.consumedSeq,
              })}
            </Text>
          ) : null}

          <View style={styles.metaRow}>
            {board ? (
              <View style={[styles.pill, runStatusBadgeStyle]}>
                <Text style={runStatusTextStyle}>
                  {t(getRunStatusLabelKey(board.status))}
                </Text>
              </View>
            ) : null}

            <View style={[styles.pill, liveBadge.pillStyle]}>
              <Text style={liveBadge.textStyle}>{liveBadge.label}</Text>
            </View>

            {board && headerMetrics.tasks.total > 0 ? (
              <View style={[styles.pill, styles.pillMuted]}>
                <Text style={styles.pillTextMuted}>
                  {t("dashboard.overviewMetricsProgress", {
                    done: headerMetrics.tasks.done,
                    total: headerMetrics.tasks.total,
                  })}
                </Text>
              </View>
            ) : null}

            {!directoryRevoked && (board || headerMetrics.officialMemberCount > 0) ? (
              <Pressable
                accessibilityRole="button"
                onPress={handleOpenMembersTab}
                style={[styles.pill, styles.pillMuted]}
              >
                <Text style={styles.pillTextMuted}>
                  {t("dashboard.overviewMetricsMembers", {
                    count: headerMetrics.officialMemberCount,
                  })}
                </Text>
              </Pressable>
            ) : null}

            {!directoryRevoked && headerMetrics.otherAgentCount > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={handleOpenMembersTab}
                style={[styles.pill, styles.pillAccent]}
              >
                <Text style={styles.pillTextAccent}>
                  {t("dashboard.overviewMetricsOtherAgents", {
                    count: headerMetrics.otherAgentCount,
                  })}
                </Text>
              </Pressable>
            ) : null}

            {capacity ? (
              <View style={[styles.pill, styles.pillMuted]}>
                <Text style={styles.pillTextMuted}>
                  {capacity.capacityKnown && capacity.totalCap !== null
                    ? t("dashboard.capacitySummary", {
                        running: capacity.totalRunning,
                        cap: capacity.totalCap,
                        reserved: capacity.totalReserved,
                        available: capacity.totalAvailableSlots,
                      })
                    : t("dashboard.capacityUnknown", {
                        running: capacity.totalRunning,
                        available: capacity.totalAvailableSlots,
                      })}
                </Text>
              </View>
            ) : null}

            {watchdog &&
            (watchdog.errorCount > 0 || watchdog.warningCount > 0) ? (
              <View
                style={[
                  styles.pill,
                  watchdog.errorCount > 0
                    ? styles.pillDanger
                    : styles.pillWarning,
                ]}
              >
                <Icon
                  name="AlertTriangle"
                  size={11}
                  color={
                    watchdog.errorCount > 0
                      ? theme.colors.statusDanger
                      : theme.colors.statusWarning
                  }
                />
                <Text
                  style={
                    watchdog.errorCount > 0
                      ? styles.pillTextDanger
                      : styles.pillTextWarning
                  }
                >
                  {t("dashboard.watchdogSummary", {
                    errors: watchdog.errorCount,
                    warnings: watchdog.warningCount,
                  })}
                </Text>
              </View>
            ) : null}
          </View>

          {/* Four-Tab Underline Navigation */}
          <View accessibilityRole="tablist" style={styles.underlineTabBar}>
            {tabItems.map((item) => {
              const selected = tabState.activeTab === item.id;
              return (
                <Pressable
                  key={`tab-${item.id}`}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  onPress={() => handleSelectTab(item.id)}
                  style={[
                    styles.underlineTabBtn,
                    selected ? styles.underlineTabBtnActive : null,
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.underlineTabText,
                      selected ? styles.underlineTabTextActive : null,
                    ]}
                  >
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {directoryRevoked ? (
          <View
            style={styles.revokedBanner}
            testID="swarm-dashboard-revoked-banner"
          >
            <View style={styles.revokedBannerCopy}>
              <Icon
                name="ShieldAlert"
                size={16}
                color={theme.colors.statusDanger}
              />
              <View style={styles.revokedBannerTextWrap}>
                <Text style={styles.revokedBannerTitle}>
                  {t("dashboard.revokedTitle")}
                </Text>
                <Text style={styles.revokedBannerBody}>
                  {t("dashboard.revokedBody")}
                </Text>
                {snapshot.error ? (
                  <Text style={styles.errorText}>{snapshot.error}</Text>
                ) : null}
              </View>
            </View>
            <Pressable
              accessibilityRole="button"
              disabled={snapshot.syncing}
              onPress={() => void controller?.refreshFull()}
              style={[
                styles.btn,
                snapshot.syncing ? styles.btnDisabled : null,
              ]}
            >
              <Icon
                name="RefreshCw"
                size={12}
                color={theme.colors.foreground}
              />
              <Text style={styles.btnText}>{t("dashboard.refreshAction")}</Text>
            </Pressable>
          </View>
        ) : null}

        {snapshot.syncProblem && !directoryRevoked ? (
          <View
            testID="swarm-dashboard-sync-problem"
            accessibilityRole="alert"
            style={[styles.noticeBanner, styles.pillDanger]}
          >
            <Icon
              name="AlertCircle"
              size={13}
              color={theme.colors.statusDanger}
            />
            <Text
              style={[
                styles.noticeBannerText,
                { color: theme.colors.foreground },
              ]}
            >
              {t(`dashboard.syncProblem.${snapshot.syncProblem}`)}
            </Text>
            <Pressable
              accessibilityRole="button"
              disabled={snapshot.syncing}
              onPress={() => void controller?.refreshFull()}
              style={[
                styles.btn,
                snapshot.syncing ? styles.btnDisabled : null,
              ]}
            >
              <Icon
                name="RefreshCw"
                size={12}
                color={theme.colors.foreground}
              />
              <Text style={styles.btnText}>{t("dashboard.retryAction")}</Text>
            </Pressable>
          </View>
        ) : null}

        {degradationNotices.showProjectionDegradedNotice ? (
          <View
            style={styles.noticeBanner}
            testID="swarm-dashboard-projection-degraded-notice"
          >
            <Icon
              name="Info"
              size={13}
              color={theme.colors.foregroundMuted}
            />
            <Text style={styles.noticeBannerText}>
              {t("dashboard.legacyServerLimitedNotice")}
            </Text>
          </View>
        ) : null}

        {degradationNotices.showDirectorySubscriptionDegradedNotice ? (
          <View
            style={styles.noticeBanner}
            testID="swarm-dashboard-directory-degraded-notice"
          >
            <Icon
              name="Info"
              size={13}
              color={theme.colors.foregroundMuted}
            />
            <Text style={styles.noticeBannerText}>
              {t("dashboard.directoryDegradedNotice")}
            </Text>
          </View>
        ) : null}

        {degradationNotices.showDirectoryIncompleteNotice ? (
          <View style={styles.noticeBanner}>
            <Icon
              name="Info"
              size={13}
              color={theme.colors.foregroundMuted}
            />
            <Text style={styles.noticeBannerText}>
              {t("dashboard.directoryIncompleteNotice")}
            </Text>
          </View>
        ) : null}

        {degradationNotices.showProjectionTruncatedNotice ? (
          <View style={styles.noticeBanner}>
            <Icon
              name="Info"
              size={13}
              color={theme.colors.foregroundMuted}
            />
            <Text style={styles.noticeBannerText}>
              {t("dashboard.projectionTruncatedNotice")}
            </Text>
          </View>
        ) : null}

        {/* Active Tab Body */}
        {tabState.activeTab === "overview" ? (
          renderOverviewTab()
        ) : tabState.activeTab === "board" ? (
          <View
            key={`board-wrap-${snapshot.scopeKey ?? "none"}`}
            onLayout={(event) => {
              const nextY = event.nativeEvent.layout.y;
              if (boardContainerYRef.current !== nextY) {
                boardContainerYRef.current = nextY;
                setBoardExternalLayoutVersion((prev) => prev + 1);
              }
            }}
          >
            <SwarmMessageBoard
              messages={board?.recentMessages ?? []}
              messageRoutes={effectiveDashboard?.messageRoutes ?? null}
              tasks={board?.tasks ?? []}
              events={snapshot.events}
              pool={snapshot.pool}
              agentDisplayMap={agentDisplayPartsById}
              roleKindByAgentId={roleKindByAgentId}
              navigableByAgentId={navigableByAgentId}
              canNavigateAgent={canNavigateAgent}
              filter={boardFilter}
              onFilterChange={setBoardFilter}
              focusMemberId={snapshot.focusedMemberId ?? null}
              onClearFocusMember={() => controller?.setFocusedMemberId(null)}
              jumpRequest={boardJumpRequest}
              isLegacyServer={isLegacyServer}
              emptyRun={emptyRun}
              otherAgentsCount={headerMetrics.otherAgentCount}
              directoryRevoked={directoryRevoked}
              hasMoreOlder={snapshot.hasMoreOlder}
              scopeKey={snapshot.scopeKey ?? null}
              layoutMode={messageBoardLayoutMode}
              scrollable={false}
              externalScrollLayoutVersion={boardExternalLayoutVersion}
              onRequestExternalScroll={handleRequestBoardExternalScroll}
              onJumpToTask={handleJumpToTask}
              onJumpToContract={(contractKey, contractVersion) =>
                handleJumpToContract(contractKey, contractVersion ?? null)
              }
              onOpenAgent={(agentId) => handleOpenAgentById(agentId)}
              onJumpToActivityEvent={handleJumpToActivityEvent}
              onToast={showInfoToast}
              theme={theme}
            />
          </View>
        ) : tabState.activeTab === "members" ? (
          <View
            key={`members-wrap-${snapshot.scopeKey ?? "none"}`}
            onLayout={(event) => {
              const nextY = event.nativeEvent.layout.y;
              if (membersContainerYRef.current !== nextY) {
                membersContainerYRef.current = nextY;
                setMembersExternalLayoutVersion((prev) => prev + 1);
              }
            }}
          >
            <SwarmMembersView
              board={board}
              dashboard={effectiveDashboard}
              rootCommanderId={effectiveRootCommanderId}
              currentWorkspaceId={workspaceId}
              agentDisplayPartsById={agentDisplayPartsById}
              agentLabelById={agentLabelById}
              focusedMemberId={snapshot.focusedMemberId ?? null}
              scrollTargetMemberId={membersScrollRequest?.memberId ?? null}
              scrollRequestSeq={membersScrollRequest?.seq ?? 0}
              externalScrollLayoutVersion={membersExternalLayoutVersion}
              onScrollMemberHandled={handleMembersScrollHandled}
              onRequestExternalScroll={handleRequestMembersExternalScroll}
              layoutMode={layoutMode}
              directoryRevoked={directoryRevoked}
              isLegacyServer={isLegacyServer}
              pool={snapshot.pool}
              runId={board?.runId ?? null}
              generation={board?.generation ?? null}
              onScalePool={handleScalePool}
              onDecideAuthorization={
                pool && board?.status === "active"
                  ? handleDecideAuthorization
                  : undefined
              }
              poolActionPending={poolWrite !== null}
              pendingAuthorization={poolWrite?.authorization ?? null}
              poolActionNotice={
                poolNotice && isMembersPoolWrite(poolNotice.source)
                  ? poolNotice.notice
                  : null
              }
              theme={theme}
              onOpenAgent={(agentId, targetWorkspaceId) =>
                handleOpenAgentById(agentId, targetWorkspaceId)
              }
              canOpenAgent={canOpenAgentById}
              onJumpToTask={handleJumpToTask}
              onFilterBoardByMember={handleFilterBoardByMember}
              onFocusMemberInGraph={handleFocusMemberInGraph}
            />
          </View>
        ) : directoryRevoked ? null : (
          <SwarmGraph
            dashboard={effectiveDashboard}
            board={board}
            pool={snapshot.pool}
            recentMessages={board?.recentMessages ?? []}
            tasks={board?.tasks ?? []}
            agentDisplayMap={agentDisplayPartsById}
            currentWorkspaceId={workspaceId}
            rootCommanderId={effectiveRootCommanderId}
            theme={theme}
            isLegacyServer={isLegacyServer}
            focusedAgentId={snapshot.focusedMemberId ?? null}
            onFocusAgentChange={(agentId) =>
              controller?.setFocusedMemberId(agentId)
            }
            onOpenAgent={(member) =>
              handleOpenAgentById(member.agentId, member.agentWorkspaceId)
            }
            onFilterBoardByMember={handleFilterBoardByMember}
            onFilterBoardAnnouncements={handleFilterBoardAnnouncements}
            onViewMemberInMembers={handleViewMemberInMembers}
            onJumpToTask={handleJumpToTask}
            onToast={showInfoToast}
          />
        )}
      </ScrollView>

      <SwarmEventDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        events={snapshot.filteredEvents}
        allEvents={snapshot.events}
        tasks={board?.tasks}
        pool={snapshot.pool}
        totalEventCount={snapshot.events.length}
        filter={snapshot.filter}
        evictedThroughSeq={snapshot.evictedThroughSeq}
        needsResync={snapshot.needsResync}
        syncProblem={snapshot.syncProblem}
        hasMoreOlder={snapshot.hasMoreOlder}
        loadingOlder={snapshot.loadingOlder}
        olderFailed={snapshot.olderFailed}
        agentLabelById={agentLabelById}
        agentDisplayPartsById={agentDisplayPartsById}
        theme={theme}
        onChangeFilter={(next) => controller?.setFilter(next)}
        onLoadOlder={() => void controller?.loadOlder()}
        onResync={() => void controller?.refreshFull()}
        onJumpToTask={handleJumpToTask}
      />
    </View>
  );
}

/**
 * Binds `<SwarmDashboardPanel>` to the specific host's `SwarmActivityTransport`
 * created inside `contribute(client)`, ensuring multi-host isolation.
 */
export function createSwarmDashboardPanel(
  transport: SwarmActivityTransport,
  presenceRegistry?: SwarmDashboardPresenceRegistry,
): ComponentType<PluginAgentPanelProps<SwarmDashboardParams>> {
  return function BoundSwarmDashboardPanel(
    props: PluginAgentPanelProps<SwarmDashboardParams>,
  ) {
    return (
      <SwarmDashboardPanel
        {...props}
        transport={transport}
        presenceRegistry={presenceRegistry}
      />
    );
  };
}
