import { z } from "zod";
import { SwarmClaimPathsInputSchema, SwarmClaimPathsSchema, withinSwarmClaimScope } from "./swarm-claims.ts";
import {
  detectSensitiveSwarmSecret, normalizeSwarmClaimPath, normalizeSwarmWritePath, type SwarmPlanTaskSpec,
} from "./swarm-plan.ts";

const safe = (max: number) => z.string().min(1).max(max).refine(text => !!text.trim())
  .refine(text => !detectSensitiveSwarmSecret(text), "SENSITIVE_CONTENT_REJECTED");
const items = z.array(safe(300)).max(8);
const time = z.int().nonnegative();
export const SwarmBriefModeSchema = z.enum(["auto", "required"]);
export type SwarmBriefMode = z.infer<typeof SwarmBriefModeSchema>;
export const SwarmBriefStatusSchema = z.enum(["auto", "pending", "confirmed"]);
export const SwarmBriefSummarySchema = z.strictObject({
  version: z.int().positive(), goal: safe(1000), acceptance: items,
  writePaths: z.array(SwarmClaimPathsSchema.element).max(16), nonGoals: items,
  status: SwarmBriefStatusSchema, updatedAtMs: time,
});
export const SwarmBriefSchema = SwarmBriefSummarySchema.extend({
  createdByAgentId: safe(256).refine(id => id === id.trim() && !/[\p{Cc}]/u.test(id)),
  createdAtMs: time, confirmedAtMs: time.optional(),
}).refine(brief => brief.createdAtMs <= brief.updatedAtMs && (brief.status === "confirmed"
  ? brief.confirmedAtMs !== undefined && brief.confirmedAtMs >= brief.createdAtMs && brief.confirmedAtMs <= brief.updatedAtMs
  : brief.confirmedAtMs === undefined));

export const SwarmBriefFieldsSchema = z.strictObject({
  brief: safe(1000), briefApproval: SwarmBriefModeSchema.optional(),
  briefAcceptance: items.min(1).optional(), briefNonGoals: items.min(1).optional(),
  briefWritePaths: SwarmClaimPathsInputSchema.optional(),
});
export type SwarmBriefStatus = z.infer<typeof SwarmBriefStatusSchema>;
export type SwarmBrief = z.infer<typeof SwarmBriefSchema>;
export type SwarmBriefSummary = z.infer<typeof SwarmBriefSummarySchema>;
export type SwarmBriefFields = z.input<typeof SwarmBriefFieldsSchema>;

export function summarizeSwarmBrief(brief: SwarmBrief): SwarmBriefSummary {
  const { createdByAgentId, createdAtMs, confirmedAtMs, ...summary } = brief;
  return summary;
}

export function buildSwarmBrief(
  input: SwarmBriefFields, createdByAgentId: string, nowMs: number, previous?: SwarmBrief,
): SwarmBrief {
  const fields = SwarmBriefFieldsSchema.parse(input);
  return SwarmBriefSchema.parse({
    version: (previous?.version ?? 0) + 1, goal: fields.brief, acceptance: fields.briefAcceptance ?? [],
    writePaths: fields.briefWritePaths ?? [], nonGoals: fields.briefNonGoals ?? [],
    status: fields.briefApproval === "required" || previous?.status === "pending" ? "pending" : "auto",
    createdByAgentId, createdAtMs: previous?.createdAtMs ?? nowMs, updatedAtMs: nowMs,
  });
}

// A glob is safe only if the entire literal prefix required by the Brief precedes
// the first wildcard. Never infer that a wildcard is confined to one of its matches.
export function withinSwarmBriefScope(
  brief: Pick<SwarmBrief, "writePaths"> | undefined,
  task: Pick<SwarmPlanTaskSpec, "writePaths" | "claimScopes">, caseInsensitive?: boolean,
): boolean {
  if (!brief?.writePaths.length) return true;
  const allowed = (path: string) => withinSwarmClaimScope(path, brief.writePaths, caseInsensitive);
  try {
    return (task.claimScopes ?? []).every(allowed) && (task.writePaths ?? []).every(path => {
      const parts = normalizeSwarmWritePath(path, false).split("/");
      const glob = parts.findIndex(part => /[*?[\]{}]/.test(part));
      const prefix = (glob < 0 ? parts : parts.slice(0, glob)).join("/");
      normalizeSwarmClaimPath(parts.map(part => part.replace(/[*?[\]{}]/g, "_")).join("/"), false);
      return !!prefix && allowed(prefix);
    });
  } catch {
    return false;
  }
}

export function checkSwarmBriefPlan(
  brief: SwarmBrief | undefined, options: { newRun?: boolean; briefMode?: SwarmBriefMode; briefApproval?: SwarmBriefMode } = {},
) {
  const required = options.briefMode === "required" || options.briefApproval === "required";
  if (brief?.status === "pending" || (required && (options.newRun || brief?.status !== "confirmed"))) {
    return {
      ok: false as const, code: "BRIEF_CONFIRMATION_REQUIRED" as const,
      hint: "请先使用 set_brief 并等待用户确认，再用新的 operationId 派发。",
    };
  }
  return { ok: true as const };
}
