import { z } from "zod";
import { formatToolCallErrorText, RosterTimelineItemDataSchema } from "./roster-timeline.ts";
import { sanitizeSwarmPublicSummary } from "./swarm-plan.ts";

export const TEAM_TOOL_TIMELINE_KIND = "team-tool-call";
export const TEAM_TOOL_TIMELINE_VERSION = 1;
export const TEAM_TOOL_NAMES = [
  "team_swarm_board", "team_swarm_plan", "team_rename_session", "team_update_member_model", "team_desktop_qa_lock",
] as const;
export const TeamToolCanonicalNameSchema = z.enum(TEAM_TOOL_NAMES);
export type TeamToolCanonicalName = z.infer<typeof TeamToolCanonicalNameSchema>;

const TARGET_LIMIT = 80;
const SUMMARY_LIMIT = 240;
const DETAIL_LIMIT = 4000;
const ERROR_LIMIT = 500;
const lineBreak = /[\r\n\u2028\u2029]/;
const singleLine = z.string().regex(/^[^\r\n\u2028\u2029]*$/);

export const TeamToolTimelineItemDataSchema = z.strictObject({
  callId: z.string(),
  tool: TeamToolCanonicalNameSchema,
  rawToolName: z.string(),
  status: RosterTimelineItemDataSchema.shape.status,
  phase: RosterTimelineItemDataSchema.shape.phase,
  action: z.string().nullable().default(null),
  subAction: z.string().nullable().default(null),
  target: singleLine.max(TARGET_LIMIT).nullable().default(null),
  count: z.number().int().nonnegative().nullable().default(null),
  summaryText: singleLine.max(SUMMARY_LIMIT).nullable().default(null),
  detailText: z.string().max(DETAIL_LIMIT).nullable().default(null),
  errorText: z.string().max(ERROR_LIMIT).nullable().default(null),
});
export type TeamToolTimelineItemData = z.infer<typeof TeamToolTimelineItemDataSchema>;

const paseoServer = /^paseo(?:_[a-z0-9_-]+)?$/i;
const toolName = /^(?:paseo(?:_[a-z0-9_-]+)?(?:\.|\s*\/\s*)|mcp_paseo_|mcp__paseo(?:_[a-z0-9_-]+)?__)?(team_[a-z_]+)$/;

export function matchTeamToolName(name: string): TeamToolCanonicalName | null {
  const candidate = toolName.exec(name.trim().toLowerCase())?.[1];
  return TEAM_TOOL_NAMES.find(tool => tool === candidate) ?? null;
}

type Fields = Record<string, unknown>;

function record(value: unknown): Fields | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : null;
}

function decodeRecord(value: unknown): Fields | null {
  if (typeof value !== "string") return record(value);
  if (!value.trimStart().startsWith("{")) return null;
  try {
    return record(JSON.parse(value));
  } catch {
    return null;
  }
}

type ResolvedTeamToolCall = {
  canonicalName: TeamToolCanonicalName;
  rawToolName: string;
  input: unknown;
  output: unknown;
};

export function resolveTeamToolCall(item: {
  name: string;
  mcp?: { server: string; tool: string } | null;
  detail?: { type: string; command?: string; input?: unknown; output?: unknown } | null;
}): ResolvedTeamToolCall | null {
  const { name, detail, mcp } = item;
  const direct = matchTeamToolName(name);
  if (direct) {
    if (mcp && (!paseoServer.test(mcp.server) || matchTeamToolName(mcp.tool) !== direct)) return null;
    const data = detail?.type === "unknown" ? detail : null;
    return { canonicalName: direct, rawToolName: name, input: data?.input, output: data?.output };
  }
  if (name.trim().toLowerCase() !== "call_mcp_tool") return null;

  if (detail?.type === "shell" && typeof detail.command === "string") {
    const rawToolName = detail.command.trim().match(/^MCP\s+Tool\s+(.+)$/i)?.[1];
    if (!rawToolName) return null;
    const canonicalName = matchTeamToolName(rawToolName);
    return canonicalName ? { canonicalName, rawToolName, input: undefined, output: detail.output } : null;
  }
  if (detail?.type !== "unknown") return null;
  const wrapper = decodeRecord(detail.input);
  if (!wrapper) return null;
  const server = wrapper.ServerName ?? wrapper.serverName ?? wrapper.server;
  if (server != null && server !== "" && (typeof server !== "string" || !paseoServer.test(server))) return null;
  const tool = wrapper.ToolName ?? wrapper.toolName ?? wrapper.tool;
  if (typeof tool !== "string") return null;
  const canonicalName = matchTeamToolName(tool);
  if (!canonicalName) return null;
  const rawToolName = server && tool.trim().toLowerCase() === canonicalName ? server + "." + tool : tool;
  const input = wrapper.Arguments ?? wrapper.arguments ?? wrapper.args;
  return { canonicalName, rawToolName, input, output: detail.output };
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return value.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "").trimEnd() + "…";
}

function label(value: unknown): string | null {
  const line = text(value)?.replace(/\s+/g, " ");
  return line ? truncate(line, TARGET_LIMIT) : null;
}

function contentText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const blocks: string[] = [];
  for (const value of content) {
    const block = record(value);
    const body = block?.type === "text" ? text(block.text) : null;
    if (body) blocks.push(body);
  }
  return blocks.length ? blocks.join("\n\n") : null;
}

function readOutput(output: unknown) {
  const envelope = decodeRecord(output);
  const structured = decodeRecord(envelope?.structuredContent) ?? record(envelope?.details);
  let body = envelope ? contentText(envelope.content) ?? text(envelope.text) : text(output);
  // Swarm appends a JSON receipt for text-only hosts. QA and rename can return just JSON.
  const receiptStart = body?.search(/\r?\n\r?\n[ \t]*\{/) ?? -1;
  let fields = structured;
  if (body && receiptStart >= 0) {
    fields ??= decodeRecord(body.slice(receiptStart));
    body = text(body.slice(0, receiptStart));
  } else if (body?.startsWith("{")) {
    fields ??= decodeRecord(body);
    body = null;
  }
  fields ??= envelope ?? {};
  const detail = body ?? text(fields.message) ?? text(fields.reason);
  const firstLine = text(detail?.split(lineBreak, 1)[0].replace(/\*\*/g, ""));
  return {
    fields,
    summaryText: firstLine ? truncate(firstLine, SUMMARY_LIMIT) : null,
    detailText: detail ? truncate(detail, DETAIL_LIMIT) : null,
  };
}

function lengthOf(value: unknown): number | null {
  return Array.isArray(value) ? value.length : null;
}

function countOf(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function planFields(input: Fields, output: Fields) {
  const fanout = record(input.fanout);
  if (fanout) return { subAction: "fanout", count: countOf(fanout.count) ?? lengthOf(fanout.targets) };
  if (!Array.isArray(input.tasks) && Array.isArray(input.pool)) {
    let total = 0;
    for (const entry of input.pool) {
      const count = countOf(record(entry)?.count);
      if (count === null || !Number.isSafeInteger(total + count)) return { subAction: "pool_scale", count: input.pool.length };
      total += count;
    }
    return { subAction: "pool_scale", count: total };
  }
  return {
    subAction: input.autoDispatch === false ? "manual" : "tasks",
    count: lengthOf(input.tasks) ?? countOf(output.enqueued) ?? lengthOf(output.dispatches),
  };
}

function toolFields(tool: TeamToolCanonicalName, input: Fields, output: Fields) {
  switch (tool) {
    case "team_swarm_board": {
      const action = label(input.action);
      let subAction = null;
      let count = null;
      switch (action) {
        case "resolve": subAction = label(input.resolution); break;
        case "post": subAction = label(input.messageKind); break;
        case "update": subAction = label(input.status); break;
        case "claim_files":
        case "release_files": count = lengthOf(input.paths); break;
        case "post_tasks":
        case "propose_tasks": count = lengthOf(input.tasks); break;
        case "read": count = lengthOf(output.tasks); break;
      }
      const target = subAction === "rule_finding" ? label(input.messageId) ?? label(output.messageId)
        : label(input.taskId) ?? label(input.contractKey) ?? label(input.toTaskId) ?? label(input.toRoleId);
      return { action, subAction, target, count };
    }
    case "team_swarm_plan":
      return planFields(input, output);
    case "team_rename_session":
      return { subAction: "rename", target: label(input.title) };
    case "team_update_member_model":
      if (input.clearAll === true) return { subAction: "clear_all" };
      return { subAction: input.clear === true ? "clear_role" : "set_model", target: label(input.roleId) };
    case "team_desktop_qa_lock":
      return {
        action: label(input.action),
        target: label(input.scenarioId) ?? label(input.deviceId) ?? label(input.batchId) ?? label(input.taskId),
      };
  }
}

export function extractTeamToolTimelineData({ callId, status, phase, error, resolved }: {
  callId: string;
  status: TeamToolTimelineItemData["status"];
  phase: TeamToolTimelineItemData["phase"];
  error?: unknown;
  resolved: ResolvedTeamToolCall;
}): TeamToolTimelineItemData {
  const { canonicalName: tool, rawToolName, input, output } = resolved;
  const { fields, summaryText, detailText } = readOutput(output);
  const args = decodeRecord(input) ?? {};
  const data = toolFields(tool, args, fields);
  let summary = summaryText;
  if (data.subAction === "rule_finding" && status === "completed" && fields.ok !== false) {
    const decision = fields.rulingDecision ?? args.decision;
    if (decision === "accepted" || decision === "rejected") {
      const reason = text(args.reason);
      summary = reason ? truncate(decision + " · " + sanitizeSwarmPublicSummary(reason), SUMMARY_LIMIT) : decision;
    }
  }
  const failure = status === "failed" ? formatToolCallErrorText(error) ?? detailText : null;
  return {
    callId: truncate(callId, 512),
    tool,
    rawToolName: truncate(rawToolName, 512),
    status,
    phase,
    action: null,
    subAction: null,
    target: null,
    count: null,
    ...data,
    summaryText: summary,
    detailText,
    errorText: failure ? truncate(failure, ERROR_LIMIT) : null,
  };
}
