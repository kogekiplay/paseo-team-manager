import { z } from "zod";
import { getMemberMaxConcurrency, MAX_MEMBER_CONCURRENCY } from "./member-concurrency.ts";
import type { TeamMember } from "./settings.ts";

export const SWARM_DURATION_PRESETS_HOURS = [2, 6, 12, 24] as const;
export type SwarmDurationHours = (typeof SWARM_DURATION_PRESETS_HOURS)[number] | null;
export const SWARM_MULTIPLIER_PRESETS = [2, 3, 4, 8] as const;
export const SWARM_TARGET_PRESETS = [8, 16, 32, 64, 128] as const;
export const MAX_SWARM_MULTIPLIER = 16;
export const SWARM_MAX_DEPTH_VALUES = [1, 2] as const;
export type SwarmMaxDepth = (typeof SWARM_MAX_DEPTH_VALUES)[number];
export const DEFAULT_SWARM_MAX_DEPTH: SwarmMaxDepth = 2;
export const DEFAULT_LEAD_MAX_HELPERS = 8;
export const MAX_SWARM_PLAN_BATCH = 32;
export const SWARM_POOL_PROTOCOL_VERSION = 1;
export const DEFAULT_SWARM_POOL_ENABLED = true;
export const DEFAULT_SWARM_WORKER_POSTING = "scoped" as const;
export const DEFAULT_SWARM_CROSS_PROVIDER_POLICY = "verified" as const;
export const DEFAULT_SWARM_MAX_WORKER_POSTS = 16;
export const DEFAULT_SWARM_MAX_POSTING_DEPTH = 2;
export const DEFAULT_SWARM_MAX_PARTICIPANTS = 8;
export const DEFAULT_SWARM_IDLE_RETIRE_MS = 300_000;
export const DEFAULT_SWARM_MAX_CONSECUTIVE_CLAIMS = 8;
export const MAX_SWARM_WORKER_POST_BATCH = 4;
export const MAX_SWARM_ORIGIN_TASK_POSTS = 8;
export const MAX_SWARM_RUN_WORKER_POSTS = 128;
export const MAX_SWARM_PENDING_PROPOSALS = 32;
export const MAX_SWARM_SLOT_AUTO_RETRIES = 2;
export const DEFAULT_SWARM_TASK_PRIORITY = 5;
export const MIN_SWARM_TASK_PRIORITY = 0;
export const MAX_SWARM_TASK_PRIORITY = 9;
export const MAX_SWARM_PARTICIPATION_SUMMARY_CHARS = 300;

export const SwarmWorkerPostingModeSchema = z.enum(["off", "propose", "scoped"]);
export type SwarmWorkerPostingMode = z.infer<typeof SwarmWorkerPostingModeSchema>;
export const SwarmCrossProviderPolicySchema = z.enum(["same-provider", "verified", "approved-profiles"]);
export type SwarmCrossProviderPolicy = z.infer<typeof SwarmCrossProviderPolicySchema>;
export const SwarmTaskClaimModeSchema = z.enum(["exclusive", "collaborative"]);
export type SwarmTaskClaimMode = z.infer<typeof SwarmTaskClaimModeSchema>;
export const SwarmTaskSettlementSchema = z.enum(["all", "quorum", "review"]);
export type SwarmTaskSettlement = z.infer<typeof SwarmTaskSettlementSchema>;

const poolPreferences = z.object({
  poolEnabled: z.boolean(),
  workerPosting: SwarmWorkerPostingModeSchema,
  crossProviderPolicy: SwarmCrossProviderPolicySchema,
  maxWorkerPosts: z.int().min(0).max(MAX_SWARM_RUN_WORKER_POSTS),
  maxPostingDepth: z.int().min(0).max(4),
  maxParticipants: z.int().min(2).max(DEFAULT_SWARM_MAX_PARTICIPANTS),
  idleRetireMs: z.int().min(30_000).max(3_600_000),
  maxConsecutiveClaims: z.int().min(1).max(32),
});
const poolKeys = poolPreferences.keyof().options;
const resolvedPoolPolicy = z.object({
  poolEnabled: poolPreferences.shape.poolEnabled.catch(DEFAULT_SWARM_POOL_ENABLED),
  workerPosting: poolPreferences.shape.workerPosting.catch(DEFAULT_SWARM_WORKER_POSTING),
  crossProviderPolicy: poolPreferences.shape.crossProviderPolicy.catch(DEFAULT_SWARM_CROSS_PROVIDER_POLICY),
  maxWorkerPosts: poolPreferences.shape.maxWorkerPosts.catch(DEFAULT_SWARM_MAX_WORKER_POSTS),
  maxPostingDepth: poolPreferences.shape.maxPostingDepth.catch(DEFAULT_SWARM_MAX_POSTING_DEPTH),
  maxParticipants: poolPreferences.shape.maxParticipants.catch(DEFAULT_SWARM_MAX_PARTICIPANTS),
  idleRetireMs: poolPreferences.shape.idleRetireMs.catch(DEFAULT_SWARM_IDLE_RETIRE_MS),
  maxConsecutiveClaims: poolPreferences.shape.maxConsecutiveClaims.catch(DEFAULT_SWARM_MAX_CONSECUTIVE_CLAIMS),
});
const tolerantPoolPreferences = resolvedPoolPolicy.partial();
export type ResolvedSwarmPoolPolicy = z.infer<typeof resolvedPoolPolicy>;

export function resolveSwarmPoolPolicy(swarmMode?: SwarmModeSettings | null): ResolvedSwarmPoolPolicy {
  return resolvedPoolPolicy.parse(swarmMode ?? {});
}

export function computeSwarmPoolPolicyGeneration(swarmMode?: SwarmModeSettings | null): string {
  const policy = resolveSwarmPoolPolicy(swarmMode);
  return generationHash(JSON.stringify([SWARM_POOL_PROTOCOL_VERSION, ...poolKeys.map(key => policy[key])]));
}

export const SWARM_DISPATCH_STYLES = ["balanced", "aggressive"] as const;
export const SwarmDispatchStyleSchema = z.enum(SWARM_DISPATCH_STYLES);
export type SwarmDispatchStyle = z.infer<typeof SwarmDispatchStyleSchema>;
export const DEFAULT_SWARM_DISPATCH_STYLE: SwarmDispatchStyle = "balanced";
export const SwarmMaxDepthSchema = z.union([z.literal(1), z.literal(2)]);
export const SWARM_PROVIDER_POLICIES = ["filter", "override"] as const;
export const SwarmProviderPolicySchema = z.enum(SWARM_PROVIDER_POLICIES);
export type SwarmProviderPolicy = z.infer<typeof SwarmProviderPolicySchema>;
export const MAX_SWARM_PROVIDERS = 32;

export function normalizeSwarmProviders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const providers = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const provider = value.trim().toLowerCase();
    if (!provider || provider.length > 64 || provider === "auto") continue;
    providers.add(provider);
    if (providers.size === MAX_SWARM_PROVIDERS) break;
  }
  return [...providers];
}

export const SwarmConcurrencyModeSchema = z.enum(["multiplier", "target"]);
export type SwarmConcurrencyMode = z.infer<typeof SwarmConcurrencyModeSchema>;
export const SwarmDurationHoursSchema = z.union([
  z.literal(2), z.literal(6), z.literal(12), z.literal(24), z.null(),
]);

const multiplierSchema = z.number().int().min(2).max(MAX_SWARM_MULTIPLIER);
const targetSchema = z.number().int().min(1).max(MAX_MEMBER_CONCURRENCY);
export const MAX_SWARM_DATE_MS = 8_640_000_000_000_000;
const timestampSchema = z.int().min(1).max(MAX_SWARM_DATE_MS).nullable();

export function isSwarmFixedExpiryInPast(fixedExpiresAt: number | null | undefined, nowMs = Date.now()): boolean {
  return fixedExpiresAt != null && fixedExpiresAt <= nowMs;
}

const swarmProvidersWireSchema = z.array(z.string().trim().min(1).max(64)
  .refine((v) => v.toLowerCase() !== "auto", "Invalid Swarm provider")).max(MAX_SWARM_PROVIDERS).default([]);
const dispatchPreferences = {
  autoDispatch: z.boolean().optional(),
  peerWake: z.boolean().optional(),
};
function dispatchDefaults(settings: SwarmModeSettings) {
  return {
    autoDispatch: settings.autoDispatch ?? true,
    peerWake: settings.peerWake ?? true,
    enforceSwarmDispatch: settings.enforceSwarmDispatch ?? true,
  };
}

// Keep absent policy fields distinguishable from explicit choices across a restart.
export const SwarmModeSettingsSchema = z.object({
  ...dispatchPreferences,
  ...poolPreferences.partial().shape,
  dispatchStyle: SwarmDispatchStyleSchema.optional(),
  enforceSwarmDispatch: z.boolean().optional(),
  enabled: z.boolean().default(false),
  providers: swarmProvidersWireSchema,
  providerPolicy: SwarmProviderPolicySchema.default("filter"),
  maxDepth: SwarmMaxDepthSchema.optional(),
  concurrencyMode: SwarmConcurrencyModeSchema.default("multiplier"),
  multiplier: multiplierSchema.default(4),
  targetConcurrency: targetSchema.default(16),
  durationHours: SwarmDurationHoursSchema.default(24),
  fixedExpiresAt: timestampSchema.optional(),
  activatedAt: timestampSchema.default(null),
  expiresAt: timestampSchema.default(null),
});
export type SwarmModeSettings = z.infer<typeof SwarmModeSettingsSchema>;
export type SwarmModeSettingsPatch = Partial<Omit<SwarmModeSettings, "providers">> & { providers?: readonly string[] };
export const DEFAULT_SWARM_MODE_SETTINGS: SwarmModeSettings = Object.freeze(SwarmModeSettingsSchema.parse({}));
Object.freeze(DEFAULT_SWARM_MODE_SETTINGS.providers);

export const SwarmModeSummarySchema = z.strictObject({
  ...dispatchPreferences,
  enabled: z.boolean(),
  active: z.boolean(),
  expired: z.boolean(),
  providers: swarmProvidersWireSchema,
  providerPolicy: SwarmProviderPolicySchema.default("filter"),
  maxDepth: SwarmMaxDepthSchema.default(DEFAULT_SWARM_MAX_DEPTH),
  concurrencyMode: SwarmConcurrencyModeSchema,
  multiplier: multiplierSchema,
  targetConcurrency: targetSchema,
  durationHours: SwarmDurationHoursSchema,
  fixedExpiresAt: timestampSchema.optional(),
  activatedAt: timestampSchema,
  expiresAt: timestampSchema,
  remainingMs: z.number().int().nonnegative().nullable(),
});
export type SwarmModeSummary = z.infer<typeof SwarmModeSummarySchema>;
export interface ResolvedSwarmModeState extends SwarmModeSummary, Partial<ResolvedSwarmPoolPolicy> {
  readonly configured: SwarmModeSettings;
  readonly dispatchStyle: SwarmDispatchStyle;
  readonly enforceSwarmDispatch: boolean;
  readonly autoDispatchEnabled: boolean;
  readonly peerWakeEnabled: boolean;
  readonly enforceSwarmDispatchEnabled: boolean;
}

export const SwarmCapacitySummarySchema = z.object({
  totalCap: targetSchema,
  totalRunning: z.number().int().min(0),
  totalIdle: z.number().int().min(0),
  totalAvailableSlots: z.number().int().min(0),
  capacityKnown: z.boolean().default(true),
  reservedCount: z.number().int().nonnegative().optional(),
  pendingWakeupCount: z.number().int().nonnegative().optional(),
  authoritative: z.boolean().optional(),
});
export type SwarmCapacitySummary = z.infer<typeof SwarmCapacitySummarySchema>;

// Keep valid preferences when a hand-edited field is invalid. The wire schema stays strict.
const defaults = DEFAULT_SWARM_MODE_SETTINGS;
const tolerantSettings = z.object({
  ...tolerantPoolPreferences.shape,
  dispatchStyle: SwarmDispatchStyleSchema.catch(DEFAULT_SWARM_DISPATCH_STYLE).optional(),
  autoDispatch: z.boolean().catch(true).optional(),
  peerWake: z.boolean().catch(true).optional(),
  enforceSwarmDispatch: z.boolean().catch(true).optional(),
  enabled: z.boolean().catch(defaults.enabled),
  providers: z.preprocess(normalizeSwarmProviders, z.array(z.string())),
  providerPolicy: SwarmProviderPolicySchema.catch(defaults.providerPolicy),
  maxDepth: SwarmMaxDepthSchema.catch(DEFAULT_SWARM_MAX_DEPTH).optional(),
  concurrencyMode: SwarmConcurrencyModeSchema.catch(defaults.concurrencyMode),
  multiplier: multiplierSchema.catch(defaults.multiplier),
  targetConcurrency: targetSchema.catch(defaults.targetConcurrency),
  durationHours: SwarmDurationHoursSchema.catch(defaults.durationHours),
  fixedExpiresAt: timestampSchema.catch(null).optional(),
  activatedAt: timestampSchema.catch(defaults.activatedAt),
  expiresAt: timestampSchema.catch(defaults.expiresAt),
});

export function normalizeSwarmModeSettings(raw?: unknown): SwarmModeSettings {
  if (raw == null) return { ...defaults, providers: [] };
  try {
    return tolerantSettings.parse(raw);
  } catch {
    return { ...defaults, providers: [] };
  }
}

export type SwarmExpiryMode = "duration" | "until" | "manual";

export function resolveSwarmExpiryMode(
  settings: Pick<SwarmModeSettings, "durationHours" | "fixedExpiresAt">,
): SwarmExpiryMode {
  if (settings.fixedExpiresAt != null) return "until";
  return settings.durationHours === null ? "manual" : "duration";
}

function expiration(activatedAt: number | null, durationHours: SwarmDurationHours): number | null {
  return activatedAt === null || durationHours === null ? null : Math.min(MAX_SWARM_DATE_MS, activatedAt + durationHours * 3_600_000);
}

export function resolveSwarmModeState(raw?: SwarmModeSettings | null, nowMs = Date.now()): ResolvedSwarmModeState {
  const configured = normalizeSwarmModeSettings(raw);
  const { enabled, activatedAt, durationHours, fixedExpiresAt } = configured;
  const expiresAt = configured.expiresAt ?? (enabled ? fixedExpiresAt ?? expiration(activatedAt, durationHours) : null);
  const active = enabled && (expiresAt === null ? resolveSwarmExpiryMode(configured) === "manual" : nowMs < expiresAt);
  return {
    ...configured, ...dispatchDefaults(configured), configured, expiresAt, active,
    dispatchStyle: configured.dispatchStyle ?? DEFAULT_SWARM_DISPATCH_STYLE,
    autoDispatchEnabled: active && configured.autoDispatch !== false,
    peerWakeEnabled: active && configured.peerWake !== false,
    enforceSwarmDispatchEnabled: active && configured.enforceSwarmDispatch !== false,
    maxDepth: configured.maxDepth ?? DEFAULT_SWARM_MAX_DEPTH,
    expired: enabled && expiresAt !== null && nowMs >= expiresAt,
    remainingMs: active && expiresAt !== null ? Math.max(0, expiresAt - nowMs) : null,
  };
}

function mergeSwarmSettings(current: SwarmModeSettings, patch: SwarmModeSettingsPatch): SwarmModeSettings {
  const changes = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  const { multiplier, targetConcurrency } = patch;
  if (patch.durationHours !== undefined && patch.fixedExpiresAt == null) changes.fixedExpiresAt = null;
  if (patch.providers !== undefined) changes.providers = normalizeSwarmProviders(patch.providers);
  if (multiplier !== undefined && Number.isFinite(multiplier)) {
    changes.multiplier = Math.max(2, Math.min(MAX_SWARM_MULTIPLIER, Math.trunc(multiplier)));
  }
  if (targetConcurrency !== undefined && Number.isFinite(targetConcurrency)) {
    changes.targetConcurrency = getMemberMaxConcurrency({ maxConcurrency: targetConcurrency });
  }
  return normalizeSwarmModeSettings({ ...current, ...changes });
}

export function buildSwarmModeTogglePatch(
  current: SwarmModeSettings | undefined,
  enabled: boolean,
  options: Partial<ResolvedSwarmPoolPolicy> & {
    dispatchStyle?: SwarmDispatchStyle;
    autoDispatch?: boolean;
    peerWake?: boolean;
    enforceSwarmDispatch?: boolean;
    durationHours?: SwarmDurationHours;
    fixedExpiresAt?: number | null;
    concurrencyMode?: SwarmConcurrencyMode;
    providers?: readonly string[];
    providerPolicy?: SwarmProviderPolicy;
    maxDepth?: SwarmMaxDepth;
    multiplier?: number;
    targetConcurrency?: number;
    nowMs?: number;
  } = {},
): SwarmModeSettings {
  const settings = normalizeSwarmModeSettings(current);
  if (!enabled) {
    const next = mergeSwarmSettings(settings, {
      dispatchStyle: options.dispatchStyle, ...tolerantPoolPreferences.parse(options),
    });
    return { ...next, enabled: false, activatedAt: null, expiresAt: null };
  }
  const { nowMs = Date.now(), ...preferences } = options;
  const next = mergeSwarmSettings(settings, preferences);
  return {
    ...next, enabled: true, ...dispatchDefaults(next),
    activatedAt: nowMs, expiresAt: next.fixedExpiresAt ?? expiration(nowMs, next.durationHours),
  };
}

export function applySwarmModePatch(
  current: SwarmModeSettings | undefined, patch: SwarmModeSettingsPatch, nowMs = Date.now(),
): SwarmModeSettings {
  const previous = resolveSwarmModeState(current, nowMs);
  const next = mergeSwarmSettings(previous.configured, patch);
  // Policy-only edits must preserve even an inferred (unpersisted) deadline.
  const edits = Object.entries(patch).filter(([, value]) => value !== undefined);
  if (edits.length && edits.every(([key]) => key === "dispatchStyle" || Object.hasOwn(poolPreferences.shape, key))) {
    return next;
  }
  if (!next.enabled) return { ...next, activatedAt: null, expiresAt: null };
  if (patch.enabled === true) {
    return { ...next, ...dispatchDefaults(next), activatedAt: nowMs, expiresAt: next.fixedExpiresAt ?? expiration(nowMs, next.durationHours) };
  }
  if (previous.expired) {
    // Keep an inferred deadline too, so a longer or manual preference cannot revive this window.
    return { ...next, activatedAt: previous.activatedAt, expiresAt: previous.expiresAt };
  }
  if (previous.active) {
    if (next.fixedExpiresAt != null && next.fixedExpiresAt !== previous.fixedExpiresAt) {
      return { ...next, activatedAt: previous.activatedAt ?? nowMs, expiresAt: next.fixedExpiresAt };
    }
    if (next.fixedExpiresAt == null && (previous.fixedExpiresAt != null || previous.durationHours !== next.durationHours)) {
      return { ...next, activatedAt: nowMs, expiresAt: expiration(nowMs, next.durationHours) };
    }
  }
  return next;
}

export type SwarmGenerationInput = Pick<SwarmModeSummary,
  "active" | "multiplier" | "targetConcurrency" | "providerPolicy" | "autoDispatch" | "peerWake"> & {
  readonly providers: readonly string[];
  readonly maxDepth?: SwarmMaxDepth;
  readonly activatedAt?: number | null;
  readonly presetId: string;
  readonly teamSyncFingerprint: string;
  readonly catalogVersion: string | null;
} & ({ readonly strategy: SwarmConcurrencyMode } | { readonly concurrencyMode: SwarmConcurrencyMode });

export function computeSwarmGeneration(input: SwarmGenerationInput): string {
  // v0.19.0 encoded raw flags and omitted the pair when both were falsy.
  const autoDispatch = Boolean(input.autoDispatch);
  const peerWake = Boolean(input.peerWake);
  const canonical = JSON.stringify([
    input.active, input.activatedAt ?? null, "strategy" in input ? input.strategy : input.concurrencyMode,
    input.multiplier, input.targetConcurrency, normalizeSwarmProviders(input.providers), input.providerPolicy,
    input.maxDepth ?? DEFAULT_SWARM_MAX_DEPTH, input.presetId, input.teamSyncFingerprint, input.catalogVersion,
    ...(autoDispatch || peerWake ? [autoDispatch, peerWake] : []),
  ]);
  return generationHash(canonical);
}

function generationHash(canonical: string): string {
  // Use the same portable two-direction hash as long member fingerprints.
  let forward = 0x811c9dc5;
  let reverse = 0x811c9dc5;
  for (let index = 0; index < canonical.length; index++) {
    forward = Math.imul(forward ^ canonical.charCodeAt(index), 0x01000193);
    reverse = Math.imul(reverse ^ canonical.charCodeAt(canonical.length - index - 1), 0x01000193);
  }
  return (forward >>> 0).toString(16).padStart(8, "0") + (reverse >>> 0).toString(16).padStart(8, "0");
}

export function isProviderIncludedInSwarm(
  provider: string | null | undefined, swarm?: Pick<ResolvedSwarmModeState, "active" | "providers"> | null,
): boolean {
  if (!swarm?.active) return false;
  if (swarm.providers.length === 0) return true;
  const normalized = provider?.trim().toLowerCase() ?? "";
  if (!normalized || normalized === "auto") return false;
  return swarm.providers.includes(normalized);
}

export function shouldOverrideMemberProviderForSwarm(
  swarm?: Pick<ResolvedSwarmModeState, "active" | "providers" | "providerPolicy"> | null,
): boolean {
  return Boolean(swarm?.active && swarm.providers.length > 0 && swarm.providerPolicy === "override");
}

export function resolveEffectiveMemberConcurrency(
  member: Pick<TeamMember, "maxConcurrency"> & { readonly provider?: string | null },
  swarm?: ResolvedSwarmModeState | null,
  resolvedProvider?: string | null,
): number {
  const base = getMemberMaxConcurrency(member);
  if (!swarm?.active) return base;
  if (swarm.providers.length > 0) {
    const effectiveProvider = resolvedProvider !== undefined ? resolvedProvider : member.provider;
    if (!isProviderIncludedInSwarm(effectiveProvider, swarm)) return base;
  }
  if (swarm.concurrencyMode === "target") return getMemberMaxConcurrency({ maxConcurrency: swarm.targetConcurrency });
  return Math.max(base, Math.min(MAX_MEMBER_CONCURRENCY, base * swarm.multiplier));
}

type SwarmCapState = Pick<ResolvedSwarmModeState, "active" | "concurrencyMode" | "targetConcurrency" | "providers">;
interface SwarmCapMember {
  readonly catalogVerifiedProvider?: string | null;
  readonly provider?: string | null;
  readonly swarmProviderVerified?: boolean;
}

export function hasVerifiedSwarmScope(swarm: SwarmCapState, resolvedMembers: readonly SwarmCapMember[] = []): boolean {
  if (swarm.providers.length === 0) return true;
  // An explicit null from the resolver takes precedence over summary fields.
  return resolvedMembers.some(member => member.catalogVerifiedProvider !== undefined
    ? isProviderIncludedInSwarm(member.catalogVerifiedProvider, swarm)
    : member.swarmProviderVerified === true && isProviderIncludedInSwarm(member.provider, swarm));
}

export function resolveSwarmTotalConcurrencyCap(
  swarm?: SwarmCapState | null, resolvedMembers: readonly SwarmCapMember[] = [],
): number | null {
  if (!swarm?.active || swarm.concurrencyMode !== "target" || !hasVerifiedSwarmScope(swarm, resolvedMembers)) return null;
  return getMemberMaxConcurrency({ maxConcurrency: swarm.targetConcurrency });
}

export function resolveSwarmManagedTotalCap(
  swarm: SwarmCapState | null | undefined,
  effectiveRoleCaps: readonly number[],
  opts: { scopeVerified?: boolean; resolvedMembers?: readonly SwarmCapMember[] } = {},
): number | null {
  if (!swarm?.active) return null;
  if (swarm.concurrencyMode === "target") return resolveSwarmTotalConcurrencyCap(swarm, opts.resolvedMembers);
  const scopeVerified = opts.scopeVerified ?? hasVerifiedSwarmScope(swarm, opts.resolvedMembers);
  if (!scopeVerified) return null;
  let total = 0;
  for (const cap of effectiveRoleCaps) {
    if (Number.isInteger(cap) && cap > 0) total += cap;
  }
  return total > 0 ? Math.min(MAX_MEMBER_CONCURRENCY, total) : null;
}

// Callers select this Commander's direct children before applying the pool rules.
export function isCommanderSwarmPoolChild(agent: {
  sessionKind?: string | null;
  isCommander?: boolean;
  background?: boolean;
  status?: string | null;
  archivedAt?: string | null;
}): boolean {
  if (agent.background === true || agent.archivedAt || agent.status === "closed") return false;
  if (agent.isCommander === true || agent.sessionKind === "commander") return false;
  return true;
}

export function computeSwarmCapacitySummary(
  agents: readonly { readonly status: string }[], totalCap: number | null, capacityKnown = true,
): SwarmCapacitySummary | undefined {
  if (totalCap === null) return undefined;
  if (!capacityKnown) return { totalCap, totalRunning: 0, totalIdle: 0, totalAvailableSlots: 0, capacityKnown: false };
  let totalRunning = 0;
  let totalIdle = 0;
  for (const { status } of agents) {
    if (status === "running" || status === "initializing") totalRunning++;
    if (status === "idle") totalIdle++;
  }
  return { totalCap, totalRunning, totalIdle, totalAvailableSlots: Math.max(0, totalCap - totalRunning), capacityKnown };
}

export function toSwarmModeSummary(state: ResolvedSwarmModeState): SwarmModeSummary {
  // Keep the strict v0.20 wire shape independent of additional runtime policies.
  return {
    ...(state.autoDispatch !== undefined && { autoDispatch: state.autoDispatch }),
    ...(state.peerWake !== undefined && { peerWake: state.peerWake }),
    enabled: state.enabled,
    active: state.active,
    expired: state.expired,
    providers: state.providers,
    providerPolicy: state.providerPolicy,
    maxDepth: state.maxDepth,
    concurrencyMode: state.concurrencyMode,
    multiplier: state.multiplier,
    targetConcurrency: state.targetConcurrency,
    durationHours: state.durationHours,
    ...(state.fixedExpiresAt !== undefined && { fixedExpiresAt: state.fixedExpiresAt }),
    activatedAt: state.activatedAt,
    expiresAt: state.expiresAt,
    remainingMs: state.remainingMs,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function omitSwarmModeFields(raw: unknown, keys: readonly (keyof SwarmModeSettings)[]): unknown {
  if (!isRecord(raw)) return raw;
  if (raw.version === 9 && isRecord(raw.values)) {
    const values = omitSwarmModeFields(raw.values, keys);
    return values === raw.values ? raw : { ...raw, values };
  }
  const mode = raw.swarmMode;
  if (!isRecord(mode) || !keys.some(key => Object.hasOwn(mode, key))) return raw;
  const swarmMode = { ...mode };
  for (const key of keys) delete swarmMode[key];
  return { ...raw, swarmMode };
}

export function downgradeTeamSettingsV022ToV021(raw: unknown): unknown {
  return omitSwarmModeFields(raw, poolKeys);
}

export function downgradeTeamSettingsV021ToV020(raw: unknown): unknown {
  return omitSwarmModeFields(raw, ["dispatchStyle"]);
}

export function downgradeTeamSettingsV020ToV019(raw: unknown): unknown {
  return omitSwarmModeFields(raw, ["enforceSwarmDispatch"]);
}

export function downgradeTeamSettingsV019ToV018(raw: unknown): unknown {
  return omitSwarmModeFields(raw, ["autoDispatch", "peerWake", "fixedExpiresAt", "enforceSwarmDispatch"]);
}

export function downgradeTeamSettingsV017ToV016(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  if (raw.version === 9 && isRecord(raw.values)) {
    return { ...raw, values: downgradeTeamSettingsV017ToV016(raw.values) };
  }
  if (!isRecord(raw.swarmMode) || !Object.hasOwn(raw.swarmMode, "maxDepth")) return raw;
  const { maxDepth, ...swarmMode } = raw.swarmMode;
  return { ...raw, swarmMode };
}

export function downgradeTeamSettingsV016ToV015(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  if (raw.version === 9 && isRecord(raw.values)) {
    return { ...raw, values: downgradeTeamSettingsV016ToV015(raw.values) };
  }
  if (!isRecord(raw.swarmMode)) return raw;
  const { providers, providerPolicy, ...swarmMode } = raw.swarmMode;
  return { ...raw, swarmMode };
}

export function downgradeTeamSettingsV015ToV014(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const { swarmMode, ...values } = raw;
  if (values.version === 9 && isRecord(values.values)) {
    return { ...values, values: downgradeTeamSettingsV015ToV014(values.values) };
  }
  if (!Array.isArray(values.presets)) return values;
  const presets = values.presets.map((preset) => {
    if (!isRecord(preset) || !Array.isArray(preset.members)) return preset;
    const members = preset.members.map((member) =>
      isRecord(member) && typeof member.maxConcurrency === "number" && member.maxConcurrency > 6
        ? { ...member, maxConcurrency: 6 } : member);
    return { ...preset, members };
  });
  return { ...values, presets };
}
