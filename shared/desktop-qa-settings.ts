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
// Zod 4 disallows partial() after refine, and defaults inside optional fields would overwrite host settings.
const patchFields = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.removeDefault()])) as {
  [K in keyof typeof fields]: ReturnType<typeof fields[K]["removeDefault"]>;
};
export const DesktopQaSettingsPatchSchema = z.strictObject(patchFields).partial().refine(validTimeout, timeoutIssue);
export type DesktopQaSettings = z.infer<typeof DesktopQaSettingsSchema>;
export type DesktopQaSettingsPatch = z.infer<typeof DesktopQaSettingsPatchSchema>;
export const DEFAULT_DESKTOP_QA_SETTINGS = Object.freeze(DesktopQaSettingsSchema.parse({}));

type Settings = { desktopQA?: DesktopQaSettingsPatch; enableFreefallMcp?: boolean };
export function resolveDesktopQaSettings(settings: Settings): DesktopQaSettings {
  return DesktopQaSettingsSchema.parse(settings.desktopQA === undefined
    ? { enabled: settings.enableFreefallMcp === true } : settings.desktopQA);
}

export function applyDesktopQaPatch<T extends Settings>(settings: T, patch: DesktopQaSettingsPatch) {
  const changes = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  const desktopQA = DesktopQaSettingsSchema.parse({ ...resolveDesktopQaSettings(settings), ...changes });
  return { ...settings, desktopQA, enableFreefallMcp: desktopQA.enabled };
}

type Legacy<T> = Omit<T, "desktopQA" | "enableFreefallMcp"> & { enableFreefallMcp: boolean };
export function downgradeTeamSettingsV9ToV8<T extends { version: number; values: Settings }>(
  envelope: T,
): Omit<T, "version" | "values"> & { version: 8; values: Legacy<T["values"]> };
export function downgradeTeamSettingsV9ToV8<T extends Settings>(values: T): Legacy<T>;
export function downgradeTeamSettingsV9ToV8(input: Settings | { version: number; values: Settings }) {
  if ("version" in input) {
    if (input.version !== 9) throw new Error("Expected a v9 settings envelope.");
    return { ...input, version: 8, values: downgradeTeamSettingsV9ToV8(input.values) };
  }
  const { desktopQA, ...rest } = input;
  return { ...rest, enableFreefallMcp: resolveDesktopQaSettings(input).enabled };
}
