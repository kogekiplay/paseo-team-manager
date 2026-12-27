import { z } from "zod";
import { teamDisplayText } from "./project-team.ts";
import { TeamMemberSchema } from "./settings.ts";
import { detectSensitiveSwarmSecret, isSafeSwarmPublicText } from "./swarm-plan.ts";

export const MAX_TEAM_PROPOSAL_BYTES = 32 * 1024;
const encoder = new TextEncoder();
const id = teamDisplayText(256).refine(isSafeSwarmPublicText);
const modelKey = z.string().regex(/^m[0-9]{2,}$/).max(16);
const goal = z.string().trim().min(1).max(2000).refine(value =>
  !/[\p{Cs}\p{Bidi_Control}\0]/u.test(value) && !detectSensitiveSwarmSecret(value));
export const TeamPlanningRequestSchema = z.strictObject({
  workspaceId: id, agentId: id, requestId: id, catalogVersion: id, goal,
  maxMembers: z.int().min(1).max(12), allowHighCost: z.boolean(),
});
export const PlanningModelChoiceSchema = z.strictObject({
  key: modelKey, provider: teamDisplayText(64), model: teamDisplayText(128),
});
export const SuggestedTeamMemberSchema = z.strictObject({
  roleId: teamDisplayText(48).pipe(TeamMemberSchema.shape.roleId), name: teamDisplayText(80),
  purpose: teamDisplayText(300), modelKey, suggestedConcurrency: z.int().min(1).max(8),
});
export const SuggestedTeamSchema = z.strictObject({
  format: z.literal("paseo-team-proposal"), version: z.literal(1), requestId: id, name: teamDisplayText(80),
  members: z.array(SuggestedTeamMemberSchema).min(1).max(12)
    .refine(items => new Set(items.map(member => member.roleId.toLowerCase())).size === items.length),
}).refine(value => encoder.encode(JSON.stringify(value)).length <= MAX_TEAM_PROPOSAL_BYTES);
export type TeamPlanningRequest = z.infer<typeof TeamPlanningRequestSchema>;
export type PlanningModelChoice = z.infer<typeof PlanningModelChoiceSchema>;
export type SuggestedTeamMember = z.infer<typeof SuggestedTeamMemberSchema>;
export type SuggestedTeam = z.infer<typeof SuggestedTeamSchema>;

// choices are a trusted session snapshot. The server checks the original exact
// provider/model pairs again against the current catalog before saving.
export function parseSuggestedTeam(
  json: string, request: TeamPlanningRequest, choices: readonly PlanningModelChoice[],
) {
  if (encoder.encode(json).length > MAX_TEAM_PROPOSAL_BYTES) return { ok: false as const, error: "PROPOSAL_TOO_LARGE" as const };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false as const, error: "INVALID_PROPOSAL" as const };
  }
  const proposal = SuggestedTeamSchema.safeParse(raw);
  if (!proposal.success || proposal.data.members.length > request.maxMembers) {
    return { ok: false as const, error: "INVALID_PROPOSAL" as const };
  }
  if (proposal.data.requestId !== request.requestId) return { ok: false as const, error: "REQUEST_MISMATCH" as const };
  const keys = new Set(choices.map(choice => choice.key));
  if (keys.size !== choices.length || proposal.data.members.some(member => !keys.has(member.modelKey))) {
    return { ok: false as const, error: "UNKNOWN_MODEL_KEY" as const };
  }
  return { ok: true as const, team: proposal.data };
}

export const prepareTeamPlanningOutputSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true), request: TeamPlanningRequestSchema,
    choices: z.array(PlanningModelChoiceSchema).min(1).refine(items => new Set(items.map(item => item.key)).size === items.length),
  }),
  z.strictObject({
    ok: z.literal(false), error: z.enum(["INVALID_REQUEST", "CATALOG_STALE", "NO_AVAILABLE_MODELS", "UNAUTHORIZED"]),
  }),
]);
export const validateTeamProposalInputSchema = z.strictObject({
  workspaceId: id, agentId: id, requestId: id,
  json: z.string().min(1).max(MAX_TEAM_PROPOSAL_BYTES).refine(text => encoder.encode(text).length <= MAX_TEAM_PROPOSAL_BYTES),
});
export const validateTeamProposalOutputSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true), catalogVersion: id, team: SuggestedTeamSchema, choices: z.array(PlanningModelChoiceSchema).min(1).max(12),
  }).refine(({ team, choices }) => choices.length === team.members.length
    && team.members.every((member, index) => member.modelKey === choices[index].key)),
  z.strictObject({
    ok: z.literal(false), error: z.enum(["INVALID_PROPOSAL", "PROPOSAL_TOO_LARGE", "CATALOG_STALE",
      "MODEL_UNAVAILABLE", "UNKNOWN_MODEL_KEY", "REQUEST_MISMATCH", "UNAUTHORIZED"]),
  }),
]);
export type PrepareTeamPlanningOutput = z.infer<typeof prepareTeamPlanningOutputSchema>;
export type ValidateTeamProposalInput = z.infer<typeof validateTeamProposalInputSchema>;
export type ValidateTeamProposalOutput = z.infer<typeof validateTeamProposalOutputSchema>;
