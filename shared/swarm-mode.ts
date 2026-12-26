import { z } from "zod";
import { getMemberMaxConcurrency, MAX_MEMBER_CONCURRENCY } from "./member-concurrency.ts";
import type { TeamMember } from "./settings.ts";

export const SWARM_DURATION_PRESETS_HOURS = [2, 6, 12, 24] as const;
export type SwarmDurationHours = (typeof SWARM_DURATION_PRESETS_HOURS)[number] | null;
export const SWARM_MULTIPLIER_PRESETS = [2, 3, 4, 8] as const;
export const SWARM_TARGET_PRESETS = [8, 16, 32, 64, 128] as const;
export const MAX_SWARM_MULTIPLIER = 16;

export const SwarmConcurrencyModeSchema = z.enum(["multiplier", "target"]);
export type SwarmConcurrencyMode = z.infer<typeof SwarmConcurrencyModeSchema>;
export const SwarmDurationHoursSchema = z.union([
  z.literal(2), z.literal(6), z.literal(12), z.literal(24), z.null(),
]);

const multiplierSchema = z.number().int().min(2).max(MAX_SWARM_MULTIPLIER);
const targetSchema = z.number().int().min(1).max(MAX_MEMBER_CONCURRENCY);
const timestampSchema = z.number().int().positive().nullable();
export const SwarmModeSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  concurrencyMode: SwarmConcurrencyModeSchema.default("multiplier"),
  multiplier: multiplierSchema.default(4),
  targetConcurrency: targetSchema.default(16),
  durationHours: SwarmDurationHoursSchema.default(24),
  activatedAt: timestampSchema.default(null),
  expiresAt: timestampSchema.default(null),
});
export type SwarmModeSettings = z.infer<typeof SwarmModeSettingsSchema>;
export type SwarmModeSettingsPatch = Partial<SwarmModeSettings>;
export const DEFAULT_SWARM_MODE_SETTINGS: SwarmModeSettings = Object.freeze(SwarmModeSettingsSchema.parse({}));

export const SwarmModeSummarySchema = z.object({
  enabled: z.boolean(),
  active: z.boolean(),
  expired: z.boolean(),
  concurrencyMode: SwarmConcurrencyModeSchema,
  multiplier: multiplierSchema,
  targetConcurrency: targetSchema,
  durationHours: SwarmDurationHoursSchema,
  activatedAt: timestampSchema,
  expiresAt: timestampSchema,
  remainingMs: z.number().int().nonnegative().nullable(),
});
export type SwarmModeSummary = z.infer<typeof SwarmModeSummarySchema>;
export interface ResolvedSwarmModeState extends SwarmModeSummary {
  readonly configured: SwarmModeSettings;
}

// Keep valid preferences when a hand-edited field is invalid. The wire schema stays strict.
const defaults = DEFAULT_SWARM_MODE_SETTINGS;
const tolerantSettings = z.object({
  enabled: z.boolean().catch(defaults.enabled),
  concurrencyMode: SwarmConcurrencyModeSchema.catch(defaults.concurrencyMode),
  multiplier: multiplierSchema.catch(defaults.multiplier),
  targetConcurrency: targetSchema.catch(defaults.targetConcurrency),
  durationHours: SwarmDurationHoursSchema.catch(defaults.durationHours),
  activatedAt: timestampSchema.catch(defaults.activatedAt),
  expiresAt: timestampSchema.catch(defaults.expiresAt),
});

export function normalizeSwarmModeSettings(raw?: unknown): SwarmModeSettings {
  if (raw == null) return { ...defaults };
  try {
    return tolerantSettings.parse(raw);
  } catch {
    return { ...defaults };
  }
}

function expiration(activatedAt: number | null, durationHours: SwarmDurationHours): number | null {
  return activatedAt === null || durationHours === null ? null : activatedAt + durationHours * 3_600_000;
}

export function resolveSwarmModeState(raw?: SwarmModeSettings | null, nowMs = Date.now()): ResolvedSwarmModeState {
  const configured = normalizeSwarmModeSettings(raw);
  const { enabled, activatedAt, durationHours } = configured;
  const expiresAt = configured.expiresAt ?? (enabled ? expiration(activatedAt, durationHours) : null);
  const active = enabled && (expiresAt === null ? durationHours === null : nowMs < expiresAt);
  return {
    ...configured, configured, expiresAt, active,
    expired: enabled && expiresAt !== null && nowMs >= expiresAt,
    remainingMs: active && expiresAt !== null ? Math.max(0, expiresAt - nowMs) : null,
  };
}

function mergeSwarmSettings(current: SwarmModeSettings, patch: SwarmModeSettingsPatch): SwarmModeSettings {
  const changes = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  const { multiplier, targetConcurrency } = patch;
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
  options: {
    durationHours?: SwarmDurationHours;
    concurrencyMode?: SwarmConcurrencyMode;
    multiplier?: number;
    targetConcurrency?: number;
    nowMs?: number;
  } = {},
): SwarmModeSettings {
  const settings = normalizeSwarmModeSettings(current);
  if (!enabled) return { ...settings, enabled: false, activatedAt: null, expiresAt: null };
  const { nowMs = Date.now(), ...preferences } = options;
  const next = mergeSwarmSettings(settings, preferences);
  return { ...next, enabled: true, activatedAt: nowMs, expiresAt: expiration(nowMs, next.durationHours) };
}

export function applySwarmModePatch(
  current: SwarmModeSettings | undefined, patch: SwarmModeSettingsPatch, nowMs = Date.now(),
): SwarmModeSettings {
  const previous = resolveSwarmModeState(current, nowMs);
  const next = mergeSwarmSettings(previous.configured, patch);
  if (!next.enabled) return { ...next, activatedAt: null, expiresAt: null };
  if (patch.enabled === true || (previous.active && previous.durationHours !== next.durationHours)) {
    return { ...next, activatedAt: nowMs, expiresAt: expiration(nowMs, next.durationHours) };
  }
  if (previous.expired) {
    // Keep an inferred deadline too, so a longer or manual preference cannot revive this window.
    return { ...next, activatedAt: previous.activatedAt, expiresAt: previous.expiresAt };
  }
  return next;
}

export function resolveEffectiveMemberConcurrency(
  member: Pick<TeamMember, "maxConcurrency">, swarm?: ResolvedSwarmModeState | null,
): number {
  const base = getMemberMaxConcurrency(member);
  if (!swarm?.active) return base;
  const requested = swarm.concurrencyMode === "multiplier" ? base * swarm.multiplier : swarm.targetConcurrency;
  return Math.max(base, Math.min(MAX_MEMBER_CONCURRENCY, requested));
}

export function toSwarmModeSummary({ configured, ...summary }: ResolvedSwarmModeState): SwarmModeSummary {
  return summary;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
