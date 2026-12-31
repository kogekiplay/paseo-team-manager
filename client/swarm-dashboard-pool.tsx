import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type {
  SwarmPoolMutateInput,
  SwarmPoolProjection,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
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
import { getAccentTextColor, getMarkedTextStyle } from "./accent-text.ts";
import type { SwarmPoolWriteResult } from "./swarm-activity-store.ts";
import {
  resolveBoardParticipantDisplay,
  type BoardAgentDisplayMap,
} from "./swarm-board-model.ts";
import {
  createSwarmPoolOperationId,
  isSwarmBriefPendingConfirmation,
  type SwarmPoolMetrics,
} from "./swarm-dashboard-model.ts";
import type { DashboardPartProps } from "./swarm-dashboard-parts.tsx";
import type { SwarmMembersViewProps } from "./swarm-members.tsx";
import { describeSwarmPoolError, type SwarmTranslator } from "./swarm-task-links.tsx";
import { buildSwarmTaskCardModel } from "./swarm-task-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

type PluginTheme = PluginSurfaceProps["theme"];

/** A board shows no more of a task title than this. */
const MAX_POOL_TASK_TITLE_CHARS = 160;

const POOL_QUEUE_REASONS = [
  "ready",
  "waitingDependency",
  "waitingResource",
  "waitingRoleCapacity",
  "waitingApproval",
] as const;

export type PoolActionNotice = NonNullable<SwarmMembersViewProps["poolActionNotice"]>;
export type PoolTaskSpecs = NonNullable<SwarmPoolMutateInput["tasks"]>;
export type PoolTaskDecision = "approve_task" | "reject_task";
export type PoolAuthorization = NonNullable<
  SwarmMembersViewProps["pendingAuthorization"]
>;

export interface PoolWrite {
  readonly kind: "scale" | "enqueue" | "decide" | "authorize";
  /** The proposal, when `kind` is `decide`. */
  readonly taskId?: string;
  /** The worker and the decision on it, when `kind` is `authorize`. */
  readonly authorization?: PoolAuthorization;
  readonly appliedText: string;
}

/** Whether a write comes from Members, so that its notice shows there and not on Overview. */
export function isMembersPoolWrite(kind: PoolWrite["kind"]): boolean {
  return kind === "scale" || kind === "authorize";
}

export interface UnconfirmedPoolWrite {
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
export async function sendRetryablePoolWrite<Content extends object>({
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

export function describePoolWriteResult(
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
export function findPoolProposals(
  board: Pick<WorkspaceSwarmBoardSummary, "tasks" | "brief">,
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
export function findPoolProposers(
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
export function listPoolRoleIds(
  board: Pick<WorkspaceSwarmBoardSummary, "tasks">,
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

/** A task of the run, as far as a new one that waits for it has to know. */
export interface PoolDependency {
  readonly taskId: string;
  readonly title: string;
  readonly isFinished: boolean;
}

export function listPoolDependencies(
  tasks: readonly WorkspaceSwarmTaskSummary[],
): readonly PoolDependency[] {
  return tasks.map(({ taskId, title, status }) => ({
    taskId,
    title,
    isFinished: status === "done" || status === "failed",
  }));
}

export interface PoolTaskDraft {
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
  const selectedTint = `${colors.accent}20`;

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
      backgroundColor: selectedTint,
    },
    choiceText: {
      color: colors.foregroundMuted,
      fontSize: 11,
      fontWeight: "600",
    },
    choiceTextSelected: getMarkedTextStyle(
      colors,
      "bold",
      [colors.surface0, selectedTint],
      [colors.surface1, selectedTint],
    ),
    taskLinkText: {
      color: getAccentTextColor(colors, [colors.surface0]),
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
  readonly tasks: readonly PoolDependency[];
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
    ({ taskId, isFinished }) =>
      selected.includes(taskId) || (isOpen && !isFinished),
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
  readonly tasks: readonly PoolDependency[];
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
  readonly tasks: readonly PoolDependency[];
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
const PoolEnqueueForm = memo(function PoolEnqueueForm({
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
});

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

const PoolApprovals = memo(function PoolApprovals({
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
                <Text style={[styles.choiceText, styles.taskLinkText]}>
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
});

export type PoolPanel = "enqueue" | "approvals";

export interface SwarmPoolSectionProps extends DashboardPartProps {
  readonly metrics: SwarmPoolMetrics;
  readonly queue: SwarmPoolProjection["queueSummary"];
  /** Whether the run still takes tasks. */
  readonly isRunActive: boolean;
  readonly openPanel: PoolPanel | null;
  /** What a new task can refer to. Null while the form is closed. */
  readonly enqueueOptions: Pick<PoolEnqueueFormProps, "tasks" | "roleIds"> | null;
  /** The proposals and who made them. Null while the list is closed. */
  readonly approvals: Pick<PoolApprovalsProps, "proposals" | "proposerByTaskId"> | null;
  readonly draftsRef: PoolEnqueueFormProps["draftsRef"];
  readonly activeWrite: PoolWrite | null;
  /** Why the last write from here did not go through. */
  readonly problem: string | null;
  readonly onTogglePanel: (panel: PoolPanel) => void;
  readonly onOpenWorkerPool: () => void;
  readonly onEnqueueTasks: PoolEnqueueFormProps["onSubmit"];
  readonly onDecideProposal: PoolApprovalsProps["onDecide"];
  readonly onJumpToTask: PoolApprovalsProps["onJumpToTask"];
}

/** The run's task pool and workers. */
export const SwarmPoolSection = memo(function SwarmPoolSection({
  metrics,
  queue,
  isRunActive,
  openPanel,
  enqueueOptions,
  approvals,
  draftsRef,
  activeWrite,
  problem,
  theme,
  styles,
  onTogglePanel,
  onOpenWorkerPool,
  onEnqueueTasks,
  onDecideProposal,
  onJumpToTask,
}: SwarmPoolSectionProps) {
  const { t } = useTranslation(swarmMessages);
  const poolStyles = useMemo(() => createPoolFormStyles(theme), [theme]);
  const toggleEnqueue = useCallback(
    () => onTogglePanel("enqueue"),
    [onTogglePanel],
  );
  const locked = !isRunActive || activeWrite !== null;
  const { pendingProposals } = metrics;
  const queueText = POOL_QUEUE_REASONS.filter((reason) => queue[reason] > 0)
    .map((reason) => t(`overview.queue.${reason}`, { count: queue[reason] }))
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
          expanded={openPanel === "enqueue"}
          disabled={!isRunActive && openPanel !== "enqueue"}
          theme={theme}
          styles={poolStyles}
          onPress={toggleEnqueue}
        />
        <PoolButton
          testID="swarm-overview-pool-scale"
          icon="SlidersHorizontal"
          label={t("pool.action.scale_pool")}
          theme={theme}
          styles={poolStyles}
          onPress={onOpenWorkerPool}
        />
        <PoolButton
          testID="swarm-overview-pool-approvals"
          icon="ShieldCheck"
          tone={pendingProposals > 0 ? "warning" : undefined}
          label={t("pool.approval.title", { count: pendingProposals })}
          expanded={openPanel === "approvals"}
          theme={theme}
          styles={poolStyles}
          onPress={() => onTogglePanel("approvals")}
        />
      </View>

      {!isRunActive ? (
        <View testID="swarm-overview-pool-draining" style={styles.noticeBanner}>
          <Icon name="Info" size={13} color={theme.colors.foregroundMuted} />
          <Text style={styles.noticeBannerText}>
            {t("pool.notice.draining")}
          </Text>
        </View>
      ) : null}

      {enqueueOptions ? (
        <PoolEnqueueForm
          tasks={enqueueOptions.tasks}
          roleIds={enqueueOptions.roleIds}
          draftsRef={draftsRef}
          locked={locked}
          submitting={activeWrite?.kind === "enqueue"}
          theme={theme}
          onSubmit={onEnqueueTasks}
          onClose={toggleEnqueue}
        />
      ) : approvals ? (
        <PoolApprovals
          proposals={approvals.proposals}
          proposerByTaskId={approvals.proposerByTaskId}
          locked={locked}
          decidingTaskId={activeWrite?.taskId ?? null}
          theme={theme}
          onDecide={onDecideProposal}
          onJumpToTask={onJumpToTask}
        />
      ) : null}

      {problem !== null ? (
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
            {problem}
          </Text>
        </View>
      ) : null}
    </View>
  );
});
