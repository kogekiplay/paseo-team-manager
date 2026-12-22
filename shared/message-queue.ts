import { z } from "zod";

const queueTimestamp = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();
export const AgentMessageQueueSummarySchema = z.object({
  queuedCount: count,
  commanderQueuedCount: count,
  humanQueuedCount: count,
  dispatchingCount: count,
  held: z.boolean(),
  oldestWaitMs: z.number().nonnegative().nullable(),
});
export type AgentMessageQueueSummary = z.infer<typeof AgentMessageQueueSummarySchema>;

type QueueSample = {
  held: boolean;
  items: readonly {
    state: string;
    enqueuedAt?: string | null;
    sender: { kind: string; agentId?: string; serverId?: string };
  }[];
};

// Only inspect the fields used below. No message, sender or attachment object crosses this boundary.
export function summarizeAgentMessageQueue<T extends QueueSample>(
  raw: T,
  { commanderId, localServerId, nowMs = Date.now() }: { commanderId: string; localServerId?: string | null; nowMs?: number },
): AgentMessageQueueSummary {
  const { held, items } = raw;
  if (typeof held !== "boolean" || !Array.isArray(items)) throw new TypeError("Invalid queue sample");
  let queuedCount = 0, commanderQueuedCount = 0, humanQueuedCount = 0, dispatchingCount = 0;
  let oldestWaitMs: number | null = null;
  for (const { state, sender, enqueuedAt } of items) {
    if (state === "dispatching") dispatchingCount++;
    if (state !== "queued") continue;
    queuedCount++;
    if (sender.kind === "user") humanQueuedCount++;
    if (sender.kind === "agent_message" && sender.agentId === commanderId &&
        (sender.serverId == null || localServerId == null || sender.serverId === localServerId)) {
      commanderQueuedCount++;
    }
    const parsed = queueTimestamp.safeParse(enqueuedAt);
    if (!parsed.success) continue;
    const timestamp = Date.parse(parsed.data);
    if (Number.isFinite(timestamp)) oldestWaitMs = Math.max(oldestWaitMs ?? 0, nowMs - timestamp);
  }
  return { queuedCount, commanderQueuedCount, humanQueuedCount, dispatchingCount, held, oldestWaitMs };
}

// Unit-free so the panel can localize the label independently of the roster.
export function formatQueueWaitMinutes(oldestWaitMs: number | null): string | null {
  if (oldestWaitMs === null) return null;
  return oldestWaitMs < 60_000 ? "<1" : String(Math.floor(oldestWaitMs / 60_000));
}

export function isQueueAttentionNeeded(summary: AgentMessageQueueSummary | null | undefined): boolean {
  return !!summary && (summary.held || summary.commanderQueuedCount >= 2 || (summary.oldestWaitMs ?? 0) >= 120_000);
}

export function buildMessageQueueSignature(summary: AgentMessageQueueSummary | null | undefined): string {
  if (summary === undefined) return "unqueried";
  if (summary === null) return "unknown";
  const { queuedCount, commanderQueuedCount, humanQueuedCount, dispatchingCount, held, oldestWaitMs } = summary;
  return JSON.stringify([queuedCount, commanderQueuedCount, humanQueuedCount, dispatchingCount, held, formatQueueWaitMinutes(oldestWaitMs)]);
}
