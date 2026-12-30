import type {
  PluginTimelineTransformerContribution,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  SwarmBoardActionV022Schema,
  SwarmResolutionV022Schema,
} from "../shared/contracts.ts";
import {
  SwarmMessageKindSchema,
  SwarmTaskStatusSchema,
} from "../shared/swarm-board.ts";
import {
  extractTeamToolTimelineData,
  resolveTeamToolCall,
  TEAM_TOOL_TIMELINE_KIND,
  TEAM_TOOL_TIMELINE_VERSION,
  type TeamToolTimelineItemData,
} from "../shared/team-tool-timeline.ts";
import type { messages } from "./messages.ts";

export type TeamToolTimelineTranslate = ReturnType<
  typeof useTranslation<(typeof messages)["resources"]["en"]>
>["t"];

export type TeamToolStatusTone = "accent" | "muted" | "destructive" | "warning";

export interface TeamToolTimelineRowView {
  /** Lucide icon name. */
  readonly icon: string;
  readonly title: string;
  /** First line of the result. The row shows it only when expanded. */
  readonly subtitle: string | null;
  /** Short context after the title, such as a task ID or a file count. */
  readonly target: string | null;
  readonly statusTone: TeamToolStatusTone;
  readonly errorText: string | null;
  /** Remaining output, without text already in `subtitle` or `errorText`. */
  readonly detailText: string | null;
  readonly hasDetail: boolean;
}

const SEPARATOR = " · ";

const TOOL_ICONS: Readonly<Record<TeamToolTimelineItemData["tool"], string>> = {
  team_swarm_board: "LayoutGrid",
  team_swarm_plan: "Layers",
  team_rename_session: "Pencil",
  team_update_member_model: "SlidersHorizontal",
  team_desktop_qa_lock: "MonitorCheck",
};

const STATUS_TONES: Readonly<
  Record<TeamToolTimelineItemData["status"], TeamToolStatusTone>
> = {
  running: "accent",
  completed: "muted",
  failed: "destructive",
  canceled: "warning",
};

const MODEL_ACTIONS = ["set_model", "clear_role", "clear_all"] as const;

// The tool's input schema is server-only, so the client lists the actions it can label.
const DESKTOP_QA_ACTIONS = [
  "acquire",
  "status",
  "renew",
  "prepare_submit",
  "bind_task",
  "check_stop",
  "release",
  "prepare_plan",
  "prepare_batch",
  "record_batch",
  "verify",
  "device_acquire",
  "device_release",
  "sync_task",
  "prepare_verification",
] as const;

export const transformTeamToolCall: PluginTimelineTransformerContribution<"tool_call">["transform"] =
  ({ item, phase }) => {
    const resolved = resolveTeamToolCall(item);
    if (!resolved) {
      return undefined;
    }

    return {
      items: [
        {
          type: "plugin",
          id: item.callId,
          kind: TEAM_TOOL_TIMELINE_KIND,
          version: TEAM_TOOL_TIMELINE_VERSION,
          data: extractTeamToolTimelineData({
            callId: item.callId,
            status: item.status,
            phase,
            error: item.error,
            resolved,
          }),
        },
      ],
    };
  };

/** Drops values without a label, so a newer server never shows raw identifiers. */
function known<Value extends string>(
  options: readonly Value[],
  value: string | null,
): Value | undefined {
  return options.find((option) => option === value);
}

function describeBoardAction(
  { action, subAction }: TeamToolTimelineItemData,
  t: TeamToolTimelineTranslate,
): string | null {
  const boardAction = known(SwarmBoardActionV022Schema.options, action);
  if (!boardAction) return null;

  const label = t(`toolTimeline.boardActions.${boardAction}`);
  if (boardAction === "resolve") {
    const resolution = known(SwarmResolutionV022Schema.options, subAction);
    return resolution ? t(`toolTimeline.boardResolutions.${resolution}`) : label;
  }
  if (boardAction === "post") {
    const kind = known(SwarmMessageKindSchema.options, subAction);
    return kind ? t(`toolTimeline.boardPostKinds.${kind}`) : label;
  }
  if (boardAction === "update") {
    const status = known(SwarmTaskStatusSchema.options, subAction);
    return status
      ? label + SEPARATOR + t(`toolTimeline.boardUpdateStatuses.${status}`)
      : label;
  }
  return label;
}

function describePlanAction(
  { subAction, count }: TeamToolTimelineItemData,
  t: TeamToolTimelineTranslate,
): string | null {
  switch (subAction) {
    // Without the call input, a count of 0 only means the output listed no manual dispatches.
    case "tasks":
      return count
        ? t("toolTimeline.planActions.tasksWithCount", { count })
        : t("toolTimeline.planActions.tasks");
    case "fanout":
      return count
        ? t("toolTimeline.planActions.fanoutWithCount", { count })
        : t("toolTimeline.planActions.fanout");
    case "pool_scale":
    case "manual":
      return t(`toolTimeline.planActions.${subAction}`);
    default:
      return null;
  }
}

function describeTitle(
  data: TeamToolTimelineItemData,
  t: TeamToolTimelineTranslate,
): string {
  const { tool, subAction, target } = data;
  const name = t(`toolTimeline.tools.${tool}`);
  let action: string | null = null;
  switch (tool) {
    case "team_swarm_board":
      action = describeBoardAction(data, t);
      break;
    case "team_swarm_plan":
      action = describePlanAction(data, t);
      break;
    case "team_desktop_qa_lock": {
      const qaAction = known(DESKTOP_QA_ACTIONS, data.action);
      action = qaAction ? t(`toolTimeline.desktopQaActions.${qaAction}`) : null;
      break;
    }
    // These labels already say what the tool does, so they replace its name.
    case "team_rename_session":
      if (subAction !== "rename") return name;
      return target
        ? t("toolTimeline.renameActions.renameTo", { target })
        : t("toolTimeline.renameActions.rename");
    case "team_update_member_model": {
      const modelAction = known(MODEL_ACTIONS, subAction);
      return modelAction ? t(`toolTimeline.modelActions.${modelAction}`) : name;
    }
  }
  return action ? name + SEPARATOR + action : name;
}

function describeCount(
  { tool, action, subAction, target, count }: TeamToolTimelineItemData,
  t: TeamToolTimelineTranslate,
): string | null {
  if (count === null) return null;
  if (tool === "team_swarm_board") {
    if (action === "claim_files" || action === "release_files") {
      return t("toolTimeline.ui.filesWithCount", { count });
    }
    // Reading a single task shows its ID, which says more than "1 task".
    if (action === "read" && target) return null;
    return t("toolTimeline.ui.tasksWithCount", { count });
  }
  // Other plan titles include the count, and a pool count is the number of workers.
  return tool === "team_swarm_plan" && subAction === "manual" && count > 0
    ? t("toolTimeline.ui.tasksWithCount", { count })
    : null;
}

function describeTarget(
  data: TeamToolTimelineItemData,
  t: TeamToolTimelineTranslate,
): string | null {
  // The rename title already quotes the new session name.
  if (data.tool === "team_rename_session") return null;
  const count = describeCount(data, t);
  return [count, data.target].filter(Boolean).join(SEPARATOR) || null;
}

function plainText(value: string): string {
  return value.replace(/\*\*/g, "").trim();
}

/** The parser repeats text across the summary, output, and error. Keep each part once. */
function describeOutput({
  errorText,
  summaryText,
  detailText,
}: TeamToolTimelineItemData) {
  let subtitle = summaryText;
  let remaining = detailText;
  if (subtitle && remaining) {
    const [firstLine, ...rest] = remaining.split(/\r\n|[\r\n\u2028\u2029]/);
    if (plainText(firstLine) === subtitle) {
      remaining = rest.join("\n").trim() || null;
    }
  }
  if (errorText) {
    const error = plainText(errorText);
    if (subtitle && error.includes(subtitle)) subtitle = null;
    if (remaining && error.includes(plainText(remaining))) remaining = null;
  }
  return { subtitle, errorText, detailText: remaining };
}

export function describeTeamToolTimelineRow(
  data: TeamToolTimelineItemData,
  t: TeamToolTimelineTranslate,
): TeamToolTimelineRowView {
  const output = describeOutput(data);
  return {
    icon: TOOL_ICONS[data.tool],
    title: describeTitle(data, t),
    target: describeTarget(data, t),
    statusTone: STATUS_TONES[data.status],
    ...output,
    hasDetail: Boolean(output.subtitle || output.errorText || output.detailText),
  };
}
