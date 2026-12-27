import { z } from "zod";
import { TeamMemberSchema, type TeamPreset } from "./settings.ts";
import { detectSensitiveSwarmSecret, isSafeSwarmPublicText } from "./swarm-plan.ts";

export const PROJECT_TEAM_DIRECTORY = ".agents/teams";
export const MAX_PROJECT_TEAM_BYTES = 64 * 1024;
export const MAX_PROJECT_TEAM_FILES = 64;
const encoder = new TextEncoder();

export function teamDisplayText(max: number, min = 1) {
  return z.string().min(min).max(max).refine(value => value === value.trim()
    && !/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(value) && !detectSensitiveSwarmSecret(value));
}

// Imported names are display metadata only. Do not copy them into local prompt fields.
const displayName = teamDisplayText(80).normalize("NFC");

export const ProjectTeamModelHintSchema = z.strictObject({
  provider: teamDisplayText(64), model: teamDisplayText(128),
});
export const ProjectTeamMemberV1Schema = z.strictObject({
  roleId: teamDisplayText(48).pipe(TeamMemberSchema.shape.roleId),
  name: displayName, purpose: teamDisplayText(500, 0).optional(),
  maxConcurrency: z.int().min(1).max(128).optional(), modelHint: ProjectTeamModelHintSchema.optional(),
});
export const ProjectTeamFileV1Schema = z.strictObject({
  format: z.literal("paseo-team-manager"), version: z.literal(1), name: displayName,
  description: teamDisplayText(400, 0).optional(),
  members: z.array(ProjectTeamMemberV1Schema).min(1).max(32)
    .refine(members => new Set(members.map(item => item.roleId.toLowerCase())).size === members.length),
}).refine(team => encoder.encode(JSON.stringify(team)).length <= MAX_PROJECT_TEAM_BYTES);
export type ProjectTeamMemberV1 = z.infer<typeof ProjectTeamMemberV1Schema>;
export type ProjectTeamFileV1 = z.infer<typeof ProjectTeamFileV1Schema>;

export function parseProjectTeamFile(json: string) {
  if (encoder.encode(json).length > MAX_PROJECT_TEAM_BYTES) return { ok: false as const, error: "FILE_TOO_LARGE" as const };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false as const, error: "INVALID_JSON" as const };
  }
  const parsed = ProjectTeamFileV1Schema.safeParse(raw);
  if (!parsed.success) return { ok: false as const, error: "INVALID_TEAM" as const };
  return { ok: true as const, team: parsed.data };
}

// Only explicit, portable fields cross the trust boundary. Local instructions,
// authority, feature settings and private model pools never enter the export.
export type ProjectTeamExportPreset = Pick<TeamPreset, "id" | "name"> & {
  members: readonly Pick<TeamPreset["members"][number], "roleId" | "name" | "maxConcurrency" | "provider" | "model">[];
};
type ModelAvailable = (provider: string, model: string) => boolean;
export function buildProjectTeamFile(
  preset: ProjectTeamExportPreset, includeModelHints = false, isModelAvailable?: ModelAvailable,
): ProjectTeamFileV1 {
  return ProjectTeamFileV1Schema.parse({
    format: "paseo-team-manager", version: 1, name: preset.name,
    members: preset.members.map(({ roleId, name, maxConcurrency, provider, model }) => ({
      roleId, name, maxConcurrency,
      ...(includeModelHints && provider.toLowerCase() !== "auto" && model && isModelAvailable?.(provider, model)
        && { modelHint: { provider, model } }),
    })),
  });
}

export function serializeProjectTeamFile(
  preset: ProjectTeamExportPreset, includeModelHints = false, isModelAvailable?: ModelAvailable,
): string {
  const team = buildProjectTeamFile(preset, includeModelHints, isModelAvailable);
  const json = JSON.stringify(team, null, 2) + "\n";
  return encoder.encode(json).length <= MAX_PROJECT_TEAM_BYTES ? json : JSON.stringify(team);
}

const refId = teamDisplayText(256).refine(isSafeSwarmPublicText);
export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const digest = sha256Hex;
const fileId = digest;
const relativePath = z.string().max(280).regex(/^\.agents\/teams\/[^/\\:]+\.team\.json$/).refine(isSafeSwarmPublicText);
const issues = z.array(teamDisplayText(300).refine(isSafeSwarmPublicText)).max(64);
const error = teamDisplayText(240).refine(isSafeSwarmPublicText).optional();
export const ProjectTeamSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
  .refine(value => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value))
  .refine(isSafeSwarmPublicText);
export function isValidProjectTeamSlug(slug: string): boolean {
  return ProjectTeamSlugSchema.safeParse(slug).success;
}
export function projectTeamRelativePath(slug: string) {
  return PROJECT_TEAM_DIRECTORY + "/" + ProjectTeamSlugSchema.parse(slug) + ".team.json";
}

export const ProjectTeamFileRefSchema = z.strictObject({
  fileId, relativePath, digest: z.union([digest, z.literal("")]), bytes: z.int().nonnegative(), name: displayName.nullable(),
  memberCount: z.int().min(0).max(32), status: z.enum(["valid", "invalid", "unsupported"]), issues,
}).refine(file => file.status !== "valid" || !!file.digest && !!file.name && file.memberCount > 0 && file.bytes <= MAX_PROJECT_TEAM_BYTES);
export const projectTeamsListInputSchema = z.strictObject({
  workspaceId: refId, probeModels: z.array(ProjectTeamModelHintSchema).max(128).optional(),
});
export const projectTeamsListOutputSchema = z.strictObject({
  ok: z.boolean(), projectId: refId.nullable(), files: z.array(ProjectTeamFileRefSchema).max(MAX_PROJECT_TEAM_FILES),
  availableModels: z.array(ProjectTeamModelHintSchema).max(512).optional(),
  availableModelsLoaded: z.boolean().optional(),
  truncated: z.boolean(), error,
});
export const projectTeamPreviewInputSchema = z.strictObject({ workspaceId: refId, fileId, expectedDigest: digest });
export const projectTeamPreviewOutputSchema = z.strictObject({
  rawTeam: ProjectTeamFileV1Schema.nullable().optional(),
  ok: z.boolean(), digest: digest.nullable(), team: ProjectTeamFileV1Schema.nullable(), warnings: issues, error,
});
export const projectTeamExportInputSchema = z.strictObject({
  workspaceId: refId, presetId: teamDisplayText(64), slug: ProjectTeamSlugSchema,
  expectedDigest: digest.optional(), expectedContentDigest: sha256Hex.optional(),
  confirmOverwrite: z.boolean().optional(), includeModelHints: z.boolean().optional(),
}).refine(input => !!input.expectedDigest === (input.confirmOverwrite === true));
export const projectTeamExportOutputSchema = z.strictObject({
  ok: z.boolean(), relativePath: relativePath.nullable(), digest: digest.nullable(), error,
});

export type ProjectTeamFileRef = z.infer<typeof ProjectTeamFileRefSchema>;
export type ProjectTeamsListInput = z.infer<typeof projectTeamsListInputSchema>;
export type ProjectTeamsListOutput = z.infer<typeof projectTeamsListOutputSchema>;
export type ProjectTeamPreviewInput = z.infer<typeof projectTeamPreviewInputSchema>;
export type ProjectTeamPreviewOutput = z.infer<typeof projectTeamPreviewOutputSchema>;
export type ProjectTeamExportInput = z.infer<typeof projectTeamExportInputSchema>;
export type ProjectTeamExportOutput = z.infer<typeof projectTeamExportOutputSchema>;
