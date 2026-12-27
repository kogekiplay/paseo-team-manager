import { z } from "zod";
import { hasConcreteProviderModel, isHighCostModelId, pickCatalogDefaultModel } from "../shared/catalog-defaults.ts";
import { TeamMemberSchema } from "../shared/settings.ts";
import { detectSensitiveSwarmSecret } from "../shared/swarm-board.ts";

export interface PlanningCatalog {
  catalogFresh?: boolean;
  catalogVersion?: string | null;
  providers: readonly {
    provider: string;
    enabled: boolean;
    status: string;
    models: readonly { id: string; isSelectable?: boolean; isDefault?: boolean }[];
  }[];
}

export interface PlanningModelChoice {
  key: string;
  provider: string;
  model: string;
}

const safeLine = (max: number) => z.string().min(1).max(max).refine(value =>
  value.trim() === value && !/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(value)
  && !detectSensitiveSwarmSecret(value));
const id = safeLine(256).refine(value => !/nonce|file:\/\/|^(?:\/|\\|[a-z]:[\\/])/i.test(value));
const requestSchema = z.strictObject({
  requestId: id, workspaceId: id, agentId: id, catalogVersion: id,
  goal: z.string().trim().min(1).max(2000).refine(value => !/[\p{Cs}\p{Bidi_Control}\0]/u.test(value)
    && !detectSensitiveSwarmSecret(value)),
  maxMembers: z.int().min(1).max(12), allowHighCost: z.boolean(),
});
const memberSchema = z.strictObject({
  roleId: safeLine(48).pipe(TeamMemberSchema.shape.roleId),
  name: safeLine(80), purpose: safeLine(300),
  modelKey: z.string().max(16).regex(/^m[0-9]{2,}$/), suggestedConcurrency: z.int().min(1).max(8),
});
const proposalSchema = z.strictObject({
  format: z.literal("paseo-team-proposal"), version: z.literal(1),
  requestId: id, name: safeLine(80),
  members: z.array(memberSchema).min(1).max(12)
    .refine(items => new Set(items.map(member => member.roleId.toLowerCase())).size === items.length),
});
export type TeamPlanningRequest = z.infer<typeof requestSchema>;
export type SuggestedTeamMember = z.infer<typeof memberSchema>;
export type SuggestedTeam = z.infer<typeof proposalSchema>;

function availableModels(catalog: PlanningCatalog, allowHighCost: boolean) {
  const models = new Map<string, { provider: string; model: string }>();
  for (const entry of catalog.providers) {
    const { provider } = entry;
    if (entry.enabled !== true || entry.status !== "ready" || !safeLine(64).safeParse(provider).success) continue;
    for (const model of entry.models) {
      const spec = { provider, model: model.id };
      if (!safeLine(128).safeParse(model.id).success || !hasConcreteProviderModel(spec)) continue;
      if (!allowHighCost && isHighCostModelId(model.id)) continue;
      // Test this exact ID in isolation. A same-family replacement would change the user's selection.
      if (!pickCatalogDefaultModel({ provider, models: [model] })) continue;
      models.set(JSON.stringify([provider, model.id]), spec);
    }
  }
  return models;
}

export function buildPlanningModelChoices(catalog: PlanningCatalog, allowHighCost = false): PlanningModelChoice[] {
  if (catalog.catalogFresh !== true || !id.safeParse(catalog.catalogVersion).success) return [];
  return [...availableModels(catalog, allowHighCost).values()].map((model, index) => ({
    key: "m" + String(index + 1).padStart(2, "0"), ...model,
  }));
}

export type TeamProposalResult =
  | { ok: true; team: SuggestedTeam; choices: PlanningModelChoice[]; catalogVersion: string }
  | { ok: false; error: "PROPOSAL_TOO_LARGE" | "INVALID_PROPOSAL" | "REQUEST_MISMATCH" | "CATALOG_STALE"
      | "UNKNOWN_MODEL_KEY" | "MODEL_UNAVAILABLE" };

export interface TeamPlanningSession {
  readonly request: Readonly<TeamPlanningRequest>;
  readonly choices: readonly PlanningModelChoice[];
  revalidate(json: string, current: PlanningCatalog): TeamProposalResult;
}

// Keep this object on the trusted side. Only request and choices are sent to the composer.
export function createTeamPlanningSession(input: TeamPlanningRequest, catalog: PlanningCatalog):
  | { ok: true; session: TeamPlanningSession }
  | { ok: false; error: "INVALID_REQUEST" | "CATALOG_STALE" | "NO_AVAILABLE_MODELS" } {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "INVALID_REQUEST" };
  const request = Object.freeze(parsed.data);
  if (catalog.catalogFresh !== true || request.catalogVersion !== catalog.catalogVersion) {
    return { ok: false, error: "CATALOG_STALE" };
  }
  const choices = buildPlanningModelChoices(catalog, request.allowHighCost);
  if (!choices.length) return { ok: false, error: "NO_AVAILABLE_MODELS" };
  const byKey = new Map(choices.map(choice => [choice.key, Object.freeze(choice)]));

  function revalidate(json: string, current: PlanningCatalog): TeamProposalResult {
    if (typeof json !== "string") return { ok: false, error: "INVALID_PROPOSAL" };
    if (Buffer.byteLength(json) > 32 * 1024) return { ok: false, error: "PROPOSAL_TOO_LARGE" };
    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch {
      return { ok: false, error: "INVALID_PROPOSAL" };
    }
    const proposal = proposalSchema.safeParse(raw);
    if (!proposal.success || proposal.data.members.length > request.maxMembers) {
      return { ok: false, error: "INVALID_PROPOSAL" };
    }
    if (proposal.data.requestId !== request.requestId) return { ok: false, error: "REQUEST_MISMATCH" };
    const version = id.safeParse(current.catalogVersion);
    if (current.catalogFresh !== true || !version.success) return { ok: false, error: "CATALOG_STALE" };
    const available = availableModels(current, request.allowHighCost);
    const selected: PlanningModelChoice[] = [];
    for (const member of proposal.data.members) {
      const choice = byKey.get(member.modelKey);
      if (!choice) return { ok: false, error: "UNKNOWN_MODEL_KEY" };
      if (!available.has(JSON.stringify([choice.provider, choice.model]))) {
        return { ok: false, error: "MODEL_UNAVAILABLE" };
      }
      selected.push(choice);
    }
    return { ok: true, team: proposal.data, choices: selected, catalogVersion: version.data };
  }
  return { ok: true, session: { request, choices: Object.freeze(choices), revalidate } };
}
