import { z } from "zod";
import { AgentMessageQueueSummarySchema } from "./message-queue.ts";
import { FeatureValueSchema, MAX_MEMBER_CONCURRENCY } from "./settings.ts";
import { SwarmBoardSnapshotSchema, SwarmRunStatusSchema } from "./swarm-board.ts";
import { SwarmCapacitySummarySchema } from "./swarm-mode.ts";
import { SwarmBottleneckReasonSchema } from "./swarm-watchdog.ts";

export const ROSTER_TIMELINE_KIND = "team-roster-call";
export const ROSTER_TIMELINE_VERSION = 1;

export const MemberResolutionStatusSchema = z.enum(["explicit", "auto-matched", "fallback-host", "fallback-caller", "unresolved"]);
export const AgentSyncStatusSchema = z.enum(["in-sync", "update-in-place", "replace-provider", "unresolved"]);
export const EffectiveDecisionSourceSchema = z.enum([
  "agent-metadata", "workspace-override", "excluded-directory", "global-default",
]);

export const RosterCallSourceSchema = z.enum(["embedded", "recorded", "live-fallback"]);
export const ResolvedModelSpecSchema = z.object({
  provider: z.string(),
  model: z.string(),
  thinkingOptionId: z.string().default(""),
  modeId: z.string().default(""),
  features: z.record(z.string(), FeatureValueSchema).default({}),
});
export const RosterSnapshotMemberSchema = z.object({
  roleId: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  responsibilities: z.string().default(""),
  status: MemberResolutionStatusSchema,
  configuredProvider: z.string(),
  configuredModel: z.string(),
  provider: z.string(),
  model: z.string(),
  thinkingOptionId: z.string().default(""),
  modeId: z.string().default(""),
  poolModels: z.array(ResolvedModelSpecSchema).default([]),
  maxConcurrency: z.number().int().min(1).max(MAX_MEMBER_CONCURRENCY).default(1),
  baseMaxConcurrency: z.number().int().min(1).max(MAX_MEMBER_CONCURRENCY).optional(),
  runningCount: z.number().int().min(0).default(0),
  idleCount: z.number().int().min(0).default(0),
  availableSlots: z.number().int().min(0).default(0),
  fallbackReason: z.string().nullable().default(null),
  overriddenInSession: z.boolean().default(false),
  swarmProviderOverridden: z.boolean().optional(),
});
export const RosterSnapshotAgentSchema = z.object({
  agentId: z.string(),
  roleId: z.string(),
  title: z.string().nullable(),
  provider: z.string(),
  model: z.string().nullable(),
  status: z.string(),
  messageQueue: AgentMessageQueueSummarySchema.nullable().optional(),
  agentWorkspaceId: z.string().nullable().default(null),
  cwd: z.string().nullable().default(null),
  isExternalWorktree: z.boolean().default(false),
  syncStatus: AgentSyncStatusSchema.nullable().default(null),
  syncReason: z.string().nullable().default(null),
  targetProviderModel: z.string().nullable().default(null),
});
const progressCount = z.number().int().nonnegative();
export const RosterSwarmProgressSchema = z.strictObject({
  runId: SwarmBoardSnapshotSchema.shape.runId,
  revision: progressCount,
  status: SwarmRunStatusSchema,
  leadCount: progressCount,
  helperCount: progressCount,
  totalTasks: progressCount,
  pendingTasks: progressCount,
  activeTasks: progressCount,
  blockedTasks: progressCount,
  doneTasks: progressCount,
  failedTasks: progressCount,
  reservedCount: progressCount,
  warningCount: progressCount,
  errorCount: progressCount,
  bottleneckReason: SwarmBottleneckReasonSchema.nullable(),
});
export const RosterSnapshotSchema = z.object({
  enabled: z.boolean(),
  presetId: z.string(),
  presetName: z.string(),
  source: EffectiveDecisionSourceSchema.nullable().default(null),
  excludedByDirectory: z.string().nullable().default(null),
  members: z.array(RosterSnapshotMemberSchema),
  agents: z.array(RosterSnapshotAgentSchema),
  agentListError: z.string().nullable().default(null),
  swarmCapacity: SwarmCapacitySummarySchema.optional(),
  swarmExpiresAt: z.string().nullable().optional(),
  swarmProgress: RosterSwarmProgressSchema.nullable().optional(),
  markdownText: z.string().nullable().default(null),
});
export const RosterTimelineItemDataSchema = z.object({
  callId: z.string(),
  toolName: z.string(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
  phase: z.enum(["streaming", "complete"]),
  errorText: z.string().nullable().default(null),
  embeddedSnapshot: RosterSnapshotSchema.nullable().default(null),
  embeddedText: z.string().nullable().default(null),
});

export type RosterCallSource = z.infer<typeof RosterCallSourceSchema>;
export type ResolvedModelSpec = z.infer<typeof ResolvedModelSpecSchema>;
export type RosterSwarmProgress = z.infer<typeof RosterSwarmProgressSchema>;
type ParsedRosterSnapshotMember = z.infer<typeof RosterSnapshotMemberSchema>;
type ParsedRosterSnapshotAgent = z.infer<typeof RosterSnapshotAgentSchema>;
type ParsedRosterSnapshot = z.infer<typeof RosterSnapshotSchema>;
type ParsedRosterTimelineItemData = z.infer<typeof RosterTimelineItemDataSchema>;
type MemberDefaultFields = "poolModels" | "maxConcurrency" | "runningCount" | "idleCount" | "availableSlots";
type AgentLocationFields = "agentWorkspaceId" | "cwd" | "isExternalWorktree";
// Legacy snapshots can be constructed without these fields; schema parsing supplies the defaults.
export type RosterSnapshotMember = Omit<ParsedRosterSnapshotMember, MemberDefaultFields> & Partial<Pick<ParsedRosterSnapshotMember, MemberDefaultFields>>;
export type RosterSnapshotAgent = Omit<ParsedRosterSnapshotAgent, AgentLocationFields> & Partial<Pick<ParsedRosterSnapshotAgent, AgentLocationFields>>;
export type RosterSnapshot = Omit<ParsedRosterSnapshot, "members" | "agents"> & { members: RosterSnapshotMember[]; agents: RosterSnapshotAgent[] };
export type RosterTimelineItemData = Omit<ParsedRosterTimelineItemData, "embeddedSnapshot"> & { embeddedSnapshot: RosterSnapshot | null };

export function isRosterToolName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized === "team_get_roster"
    || normalized === "paseo.team_get_roster"
    || /^paseo_[a-z0-9_-]*\.team_get_roster$/.test(normalized)
    || /^paseo(?:_[a-z0-9_-]*)?\s*\/\s*team_get_roster$/.test(normalized)
    || normalized === "mcp_paseo_team_get_roster"
    || normalized === "mcp__paseo__team_get_roster"
    || /^mcp__paseo_[a-z0-9_-]*__team_get_roster$/.test(normalized);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function resolveRosterToolCall(item: {
  name: string;
  detail?: { type: string; command?: string; input?: unknown; output?: unknown } | null;
}): { toolName: string; output: unknown } | null {
  const { name, detail } = item;
  if (isRosterToolName(name)) {
    return { toolName: name, output: detail?.type === "unknown" ? detail.output : undefined };
  }
  if (name.trim().toLowerCase() !== "call_mcp_tool") return null;

  if (detail?.type === "shell" && typeof detail.command === "string") {
    const tool = detail.command.trim().match(/^MCP\s+Tool\s+(\S+)$/i)?.[1];
    return tool && isRosterToolName(tool) ? { toolName: tool, output: detail.output } : null;
  }

  if (detail?.type === "unknown") {
    const input = asRecord(detail.input);
    if (!input) return null;
    const tool = input.ToolName ?? input.toolName ?? input.tool;
    const server = input.ServerName ?? input.serverName ?? input.server;
    if (typeof tool !== "string" || !isRosterToolName(tool)) return null;
    if (server != null && (typeof server !== "string" || (server !== "" && !/^paseo(?:_[a-z0-9_-]*)?$/i.test(server)))) {
      return null;
    }
    return { toolName: server ? `${server}.${tool}` : tool, output: detail.output };
  }

  return null;
}

function nonBlankText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function readContentText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const blocks = content.flatMap((value) => {
    const block = asRecord(value);
    const text = block?.type === "text" ? nonBlankText(block.text) : null;
    return text === null ? [] : [text];
  });
  return blocks.length ? blocks.join("\n\n") : null;
}

export function extractEmbeddedRosterOutput(output: unknown): { snapshot: ParsedRosterSnapshot | null; text: string | null } {
  const fallbackText = nonBlankText(output);
  const json = fallbackText?.trim();
  let envelope = asRecord(output);
  if (json?.startsWith("{")) {
    try {
      envelope = asRecord(JSON.parse(json));
    } catch {
      return { snapshot: null, text: fallbackText };
    }
  }
  if (!envelope) return { snapshot: null, text: fallbackText };
  const text = readContentText(envelope.content) ?? nonBlankText(envelope.text);
  for (const candidate of [asRecord(envelope.structuredContent), asRecord(envelope.details), envelope]) {
    if (!candidate) continue;
    const markdownText = nonBlankText(candidate.markdownText);
    const parsed = RosterSnapshotSchema.safeParse({
      ...candidate,
      presetName: nonBlankText(asRecord(candidate.preset)?.name) ?? nonBlankText(candidate.presetName) ?? candidate.presetId,
      members: candidate.members ?? candidate.resolvedMembers,
      markdownText: text !== null && markdownText !== null && text !== markdownText
        ? `${markdownText}\n\n${text}`
        : text ?? markdownText,
    });
    if (parsed.success) return { snapshot: parsed.data, text: text ?? markdownText };
  }
  return { snapshot: null, text: text ?? fallbackText };
}

export function formatToolCallErrorText(error: unknown): string | null {
  if (error == null || typeof error === "string") return nonBlankText(error);
  try {
    const record = asRecord(error);
    const message = nonBlankText(record?.message) ?? nonBlankText(record?.content);
    if (message !== null) return message;
    if (typeof record?.message === "string" || typeof record?.content === "string") return null;
    return JSON.stringify(error) ?? null;
  } catch {
    return null;
  }
}
