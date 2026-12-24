import { z } from "zod";

export const DesktopQaStrategySchema = z.enum(["fast", "explore", "hybrid"]);
const fields = {
  enabled: z.boolean().default(false),
  strategy: DesktopQaStrategySchema.default("hybrid"),
  mode: z.literal("background").default("background"),
  preferPrivateMode: z.boolean().default(true),
  preferAccessibility: z.boolean().default(true),
  batchActions: z.boolean().default(true),
  planOnce: z.boolean().default(true),
  reuseWorkflows: z.boolean().default(true),
  settleMs: z.int().min(0).max(2000).default(350),
  adaptiveWait: z.boolean().default(true),
  framePollMs: z.int().min(50).max(100).default(80),
  frameTimeoutMs: z.int().min(500).max(30000).default(3000),
  maxStepRetries: z.int().min(0).max(1).default(1),
  maxDesktopConcurrency: z.literal(1).default(1),
  batchVerification: z.boolean().default(true),
  planner: z.literal("inherit").default("inherit"),
  decider: z.literal("inherit").default("inherit"),
  performanceReport: z.boolean().default(true),
};
const validTimeout = ({ frameTimeoutMs, settleMs }: { frameTimeoutMs?: number; settleMs?: number }) =>
  frameTimeoutMs === undefined || settleMs === undefined || frameTimeoutMs > settleMs;
const timeoutIssue = { path: ["frameTimeoutMs"], message: "frameTimeoutMs must exceed settleMs." };
export const DesktopQaSettingsSchema = z.strictObject(fields).refine(validTimeout, timeoutIssue);
export const DEFAULT_DESKTOP_QA_SETTINGS = Object.freeze(DesktopQaSettingsSchema.parse({}));

// Keep the v0.9 wire format above frozen. Model selections are identifiers, never credentials.
export const DesktopQaPlannerSchema = z.enum([
  "inherit", "ollama:codex/gpt-6.1-terra", "openai-compatible:codex/gpt-6.1-terra",
]);
export const DEFAULT_LAUNCH_TIMEOUT_MS = 5000;
export const DesktopQaDeciderProviderSchema = z.enum(["openai:gpt-6-luna", "gemini:gemini-decision-2"]);
export type DesktopQaDeciderProvider = z.infer<typeof DesktopQaDeciderProviderSchema>;
export const DesktopQaDeciderSchema = z.enum(["inherit", ...DesktopQaDeciderProviderSchema.options]);
const providers = z.array(DesktopQaDeciderProviderSchema).overwrite((items) => [...new Set(items)]);
const retries = z.union([z.literal(0), z.literal(1)]);
export const DesktopQaDeciderPolicySchema = z.strictObject({
  fallbackEnabled: z.boolean().default(false),
  fallbackProviders: providers.default(() => []),
  authorizedProviders: providers.default(() => []),
  maxRetries: retries.default(1),
  detectQuotaExhaustion: z.boolean().default(true),
  reportActualBackend: z.boolean().default(true),
});
export type DesktopQaDeciderPolicy = z.infer<typeof DesktopQaDeciderPolicySchema>;
export const DesktopQaDeciderPolicyPatchSchema = z.strictObject({
  fallbackEnabled: z.boolean(), fallbackProviders: providers, authorizedProviders: providers,
  maxRetries: retries, detectQuotaExhaustion: z.boolean(), reportActualBackend: z.boolean(),
}).partial();
const options = {
  planner: DesktopQaPlannerSchema.default("inherit"),
  decider: DesktopQaDeciderSchema.default("inherit"),
  requireOutcomeCheck: z.boolean().default(true),
  requireVisualVerification: z.boolean().default(true),
  allowLocalRecovery: z.boolean().default(true),
};
export const DesktopQaOptionsSchema = z.strictObject(options);
const resolvedFields = { ...fields, ...options };
export const ResolvedDesktopQaSettingsSchema = z.strictObject(resolvedFields).refine(validTimeout, timeoutIssue);
// Zod 4 defaults inside optional fields would overwrite unrelated host settings.
const patchFields = Object.fromEntries(Object.entries(resolvedFields).map(([key, field]) => [key, field.removeDefault()])) as {
  [K in keyof typeof resolvedFields]: ReturnType<typeof resolvedFields[K]["removeDefault"]>;
};
export const DesktopQaSettingsPatchSchema = z.strictObject({
  ...patchFields, desktopQADeciderPolicy: DesktopQaDeciderPolicyPatchSchema,
}).partial().refine(validTimeout, timeoutIssue);
export type DesktopQaSettingsPatch = z.infer<typeof DesktopQaSettingsPatchSchema>;
export type DesktopQaOptions = z.infer<typeof DesktopQaOptionsSchema>;
export type ResolvedDesktopQaSettings = z.infer<typeof ResolvedDesktopQaSettingsSchema>;
export type PersistedDesktopQaSettings = z.infer<typeof DesktopQaSettingsSchema>;
// Older callers also pass v9 defaults or an unsaved draft directly.
export type DesktopQaSettings = Omit<PersistedDesktopQaSettings, keyof DesktopQaOptions> &
  Pick<DesktopQaOptions, "planner" | "decider"> & Partial<DesktopQaOptions>;

type Settings = {
  desktopQA?: DesktopQaSettingsPatch;
  desktopQAOptions?: Partial<DesktopQaOptions>;
  desktopQADeciderPolicy?: Partial<DesktopQaDeciderPolicy>;
  enableFreefallMcp?: boolean;
};
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Also accept hand-edited v0.10 values. Explicit top-level options win over legacy placeholders.
function liftLegacyOptions(values: unknown): unknown {
  if (!record(values) || !record(values.desktopQA) ||
      (values.desktopQAOptions !== undefined && !record(values.desktopQAOptions))) return values;
  const desktopQA = { ...values.desktopQA };
  const lifted: Record<string, unknown> = {};
  for (const key of Object.keys(options)) {
    if (!Object.hasOwn(desktopQA, key)) continue;
    if (key === "planner" || key === "decider") {
      if (desktopQA[key] === "inherit") continue;
      lifted[key] = desktopQA[key];
      desktopQA[key] = "inherit";
    } else {
      lifted[key] = desktopQA[key];
      delete desktopQA[key];
    }
  }
  return Object.keys(lifted).length
    ? { ...values, desktopQA, desktopQAOptions: { ...lifted, ...values.desktopQAOptions } } : values;
}

export function promoteDesktopQaOptions(raw: unknown): unknown {
  if (record(raw) && record(raw.desktopQA) && record(raw.desktopQA.decider) &&
      record(raw.desktopQAOptions) && raw.desktopQAOptions.decider !== undefined) {
    return { ...raw, desktopQADeciderPolicy: null };
  }
  const values = liftLegacyOptions(raw);
  if (!record(values)) return values;
  const current = values.desktopQAOptions;
  const nested = record(current) ? current.decider : undefined;
  const decider = record(nested) ? nested : values.decider;
  if (!record(decider)) return values;
  // Do not combine independently supplied consent and routing rules.
  if (!DesktopQaDeciderSchema.safeParse(decider.strategy).success ||
      values.desktopQADeciderPolicy !== undefined || (nested !== undefined && values.decider !== undefined) ||
      (current !== undefined && !record(current))) return { ...values, desktopQADeciderPolicy: null };
  const { strategy, ...policy } = decider;
  const { decider: _import, ...rest } = values;
  return { ...rest, desktopQAOptions: { ...(record(current) ? current : {}), decider: strategy },
    desktopQADeciderPolicy: policy };
}

export function resolveDesktopQaDeciderPolicy(settings: Settings) {
  const strategy = DesktopQaDeciderSchema.parse(settings.desktopQAOptions?.decider ?? settings.desktopQA?.decider ?? "inherit");
  return { strategy, ...DesktopQaDeciderPolicySchema.parse(settings.desktopQADeciderPolicy ?? {}) };
}
export type ResolvedDesktopQaDeciderPolicy = ReturnType<typeof resolveDesktopQaDeciderPolicy>;

export function resolveDesktopQaSettings(settings: Settings): ResolvedDesktopQaSettings {
  const base = settings.desktopQA === undefined ? { enabled: settings.enableFreefallMcp === true } : settings.desktopQA;
  const resolved = ResolvedDesktopQaSettingsSchema.parse(base);
  if (settings.desktopQAOptions === undefined) return resolved;
  const overrides = DesktopQaOptionsSchema.parse({ ...pickOptions(resolved), ...settings.desktopQAOptions });
  return { ...resolved, ...overrides };
}

function pickOptions({ planner, decider, requireOutcomeCheck, requireVisualVerification, allowLocalRecovery }: ResolvedDesktopQaSettings) {
  return { planner, decider, requireOutcomeCheck, requireVisualVerification, allowLocalRecovery };
}

type V090<T> = Omit<T, "desktopQA" | "desktopQAOptions" | "desktopQADeciderPolicy" | "enableFreefallMcp"> &
  { desktopQA: PersistedDesktopQaSettings; enableFreefallMcp: boolean };
function projectV090<T extends Settings>(settings: T, resolved: ResolvedDesktopQaSettings): V090<T> {
  const { desktopQAOptions, desktopQA: old, desktopQADeciderPolicy, enableFreefallMcp, ...rest } = settings;
  const { requireOutcomeCheck, requireVisualVerification, allowLocalRecovery, ...base } = resolved;
  const desktopQA = DesktopQaSettingsSchema.parse({ ...base, planner: "inherit", decider: "inherit" });
  return { ...rest, desktopQA, enableFreefallMcp: desktopQA.enabled };
}

export function applyDesktopQaPatch<T extends Settings>(settings: T, patch: DesktopQaSettingsPatch):
  Omit<T, "desktopQA" | "desktopQAOptions" | "desktopQADeciderPolicy" | "enableFreefallMcp"> &
  { desktopQA: DesktopQaSettings; desktopQAOptions?: DesktopQaOptions; enableFreefallMcp: boolean;
    desktopQADeciderPolicy?: DesktopQaDeciderPolicy } {
  const { desktopQADeciderPolicy: policyPatch, ...fields } = DesktopQaSettingsPatchSchema.parse(patch);
  const changes = Object.fromEntries(Object.entries(fields)
    .filter(([, value]) => value !== undefined));
  const resolved = ResolvedDesktopQaSettingsSchema.parse({ ...resolveDesktopQaSettings(settings), ...changes });
  const hasOptions = settings.desktopQAOptions !== undefined ||
    Object.keys(options).some((key) => Object.hasOwn(changes, key) ||
      (settings.desktopQA && Object.hasOwn(settings.desktopQA, key) &&
        settings.desktopQA[key as keyof DesktopQaOptions] !== "inherit"));
  const policy = settings.desktopQADeciderPolicy || policyPatch
    ? DesktopQaDeciderPolicySchema.parse({ ...settings.desktopQADeciderPolicy,
        ...Object.fromEntries(Object.entries(policyPatch ?? {}).filter(([, value]) => value !== undefined)) })
    : undefined;
  return { ...projectV090(settings, resolved), ...(hasOptions ? { desktopQAOptions: pickOptions(resolved) } : {}),
    ...(policy ? { desktopQADeciderPolicy: policy } : {}) };
}

type Envelope = { version: number; values: Settings };
export function downgradeTeamSettingsV014ToV013<T extends Envelope>(
  envelope: T,
): Omit<T, "version" | "values"> & { version: 9; values: Omit<T["values"], "desktopQADeciderPolicy"> };
export function downgradeTeamSettingsV014ToV013<T extends Settings>(values: T): Omit<T, "desktopQADeciderPolicy">;
export function downgradeTeamSettingsV014ToV013(input: Settings | Envelope) {
  if ("version" in input) {
    if (input.version !== 9) throw new Error("Expected a v9 settings envelope.");
    return { ...input, version: 9, values: downgradeTeamSettingsV014ToV013(input.values) };
  }
  const { desktopQADeciderPolicy, ...rest } = input;
  return rest;
}

export function downgradeTeamSettingsV010ToV090<T extends Envelope>(
  envelope: T,
): Omit<T, "version" | "values"> & { version: 9; values: V090<T["values"]> };
export function downgradeTeamSettingsV010ToV090<T extends Settings>(values: T): V090<T>;
export function downgradeTeamSettingsV010ToV090(input: Settings | Envelope) {
  if ("version" in input) {
    if (input.version !== 9) throw new Error("Expected a v9 settings envelope.");
    return { ...input, version: 9, values: downgradeTeamSettingsV010ToV090(input.values) };
  }
  return projectV090(input, resolveDesktopQaSettings(input));
}

type Legacy<T> = Omit<T, "desktopQA" | "desktopQAOptions" | "desktopQADeciderPolicy" | "enableFreefallMcp"> & { enableFreefallMcp: boolean };
export function downgradeTeamSettingsV9ToV8<T extends Envelope>(
  envelope: T,
): Omit<T, "version" | "values"> & { version: 8; values: Legacy<T["values"]> };
export function downgradeTeamSettingsV9ToV8<T extends Settings>(values: T): Legacy<T>;
export function downgradeTeamSettingsV9ToV8(input: Settings | Envelope) {
  if ("version" in input) {
    if (input.version !== 9) throw new Error("Expected a v9 settings envelope.");
    return { ...input, version: 8, values: downgradeTeamSettingsV9ToV8(input.values) };
  }
  const { desktopQA, ...rest } = downgradeTeamSettingsV010ToV090(input);
  return rest;
}
