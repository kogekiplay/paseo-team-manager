import {
  findSelectableModel,
  pickCatalogDefaultModel,
  resolveMemberModelId,
  resolvePresetMembers,
  type ResolvedTeamMember,
} from "../shared/catalog-defaults.ts";
import type {
  ArchiveStaleSubagentsOutput,
  MemberQueuesOutput,
  ProviderCatalogControl,
  ProviderCatalogEntry,
  ProviderCatalogModel,
  SessionTeamStateOutput,
  SetSessionTeamModeInput,
  WorkspaceTeamAgent,
  WorkspaceTeamStateOutput,
} from "../shared/contracts.ts";
import { normalizeDirectoryPath } from "../shared/policy.ts";
import {
  AUTO_PROVIDER,
  formatProviderModel,
  getMemberMaxConcurrency,
  METADATA_KEYS,
  TeamMemberSchema,
  TeamPresetSchema,
  type FeatureValue,
  type MemberModelSpec,
  type SessionMemberOverride,
  type SessionMemberOverridesMap,
  type TeamMember,
  type TeamPreset,
  type TeamSettingsValues,
  type WorkspaceOverride,
} from "../shared/settings.ts";
import type { SwarmAuthoritativeCapacity } from "../shared/swarm-capacity.ts";
import {
  computeSwarmCapacitySummary,
  isCommanderSwarmPoolChild,
  type SwarmCapacitySummary,
} from "../shared/swarm-mode.ts";
import {
  detectSensitiveSwarmSecret,
  sanitizeSwarmReadableMessage,
  sanitizeSwarmText,
} from "../shared/swarm-plan.ts";

type Str = string;
type Bool = boolean;
type UnknownVal = unknown;
type MetadataValue = Str | Bool | null;
type MetadataMap = Readonly<Record<Str, UnknownVal>>;
type MetadataPatch = Record<Str, MetadataValue>;

export const COMPOSER_AUTO_VALUE = "auto" as const;
export const COMPOSER_OFF_VALUE = "off" as const;
export const COMPOSER_PRESET_PREFIX = "preset:" as const;

export type ComposerTeamValue =
  | typeof COMPOSER_AUTO_VALUE
  | typeof COMPOSER_OFF_VALUE
  | `${typeof COMPOSER_PRESET_PREFIX}${Str}`;

export type ParsedTeamSlashCommand =
  | { readonly kind: "panel" }
  | { readonly kind: "dashboard" }
  | { readonly kind: "settings" }
  | { readonly kind: "on" }
  | { readonly kind: "off" }
  | { readonly kind: "auto" }
  | { readonly kind: "reset-overrides" }
  | { readonly kind: "prune" }
  | { readonly kind: "preset"; readonly presetId: Str }
  | { readonly kind: "invalid"; readonly raw: Str };

const ROLE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

export function isValidRoleId(roleId: Str): Bool {
  const trimmed = roleId.trim();
  return trimmed.length >= 1 && trimmed.length <= 48 && ROLE_ID_PATTERN.test(trimmed);
}

export function encodeComposerTeamValue(
  metadata: MetadataMap | null | undefined,
  presets: readonly TeamPreset[],
  fallbackPresetId?: Str | null,
): ComposerTeamValue {
  const enabled = metadata?.[METADATA_KEYS.teamEnabled];
  const rawPresetId = metadata?.[METADATA_KEYS.presetId];
  const presetId = typeof rawPresetId === "string" ? rawPresetId.trim() : "";

  if (enabled === false) {
    return COMPOSER_OFF_VALUE;
  }

  if (enabled === true) {
    if (presetId && presets.some((item) => item.id === presetId)) {
      return `${COMPOSER_PRESET_PREFIX}${presetId}`;
    }
    const normalizedFallback =
      typeof fallbackPresetId === "string" ? fallbackPresetId.trim() : "";
    if (
      normalizedFallback &&
      presets.some((item) => item.id === normalizedFallback)
    ) {
      return `${COMPOSER_PRESET_PREFIX}${normalizedFallback}`;
    }
    if (presets.length > 0) {
      return `${COMPOSER_PRESET_PREFIX}${presets[0].id}`;
    }
    return COMPOSER_AUTO_VALUE;
  }

  if (presetId && presets.some((item) => item.id === presetId)) {
    return `${COMPOSER_PRESET_PREFIX}${presetId}`;
  }

  return COMPOSER_AUTO_VALUE;
}

export function decodeComposerPresetId(value: ComposerTeamValue): Str | null {
  if (!value.startsWith(COMPOSER_PRESET_PREFIX)) return null;
  const presetId = value.slice(COMPOSER_PRESET_PREFIX.length).trim();
  return presetId.length > 0 ? presetId : null;
}

export function buildComposerMetadataPatch(value: ComposerTeamValue): MetadataPatch {
  if (value === COMPOSER_OFF_VALUE) {
    return {
      [METADATA_KEYS.teamEnabled]: false,
      [METADATA_KEYS.presetId]: null,
    };
  }
  if (value === COMPOSER_AUTO_VALUE) {
    return {
      [METADATA_KEYS.teamEnabled]: null,
      [METADATA_KEYS.presetId]: null,
    };
  }
  const presetId = decodeComposerPresetId(value);
  if (!presetId) {
    return {
      [METADATA_KEYS.teamEnabled]: null,
      [METADATA_KEYS.presetId]: null,
    };
  }
  return {
    [METADATA_KEYS.teamEnabled]: true,
    [METADATA_KEYS.presetId]: presetId,
  };
}

export function parseTeamSlashArgs(rawArgs: Str): ParsedTeamSlashCommand {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: "panel" };

  const tokens = trimmed.split(/\s+/);
  const head = tokens[0].toLowerCase();

  if (tokens.length === 1) {
    if (head === "status" || head === "panel") return { kind: "panel" };
    if (head === "swarm-dashboard" || head === "dashboard" || head === "board") {
      return { kind: "dashboard" };
    }
    if (head === "settings" || head === "config") return { kind: "settings" };
    if (head === "on") return { kind: "on" };
    if (head === "off") return { kind: "off" };
    if (head === "auto" || head === "default") return { kind: "auto" };
    if (head === "reset-overrides" || head === "reset") {
      return { kind: "reset-overrides" };
    }
    if (head === "prune" || head === "clean") return { kind: "prune" };
    return { kind: "invalid", raw: trimmed };
  }

  if (tokens.length === 2) {
    const second = tokens[1].toLowerCase();
    // Multi-word collision-free dashboard entry points (preset IDs cannot contain spaces).
    if (
      (head === "swarm" || head === "open") &&
      (second === "dashboard" || second === "board")
    ) {
      return { kind: "dashboard" };
    }
    if (head === "preset") {
      const presetId = tokens[1].trim();
      if (presetId) return { kind: "preset", presetId };
    }
  }

  return { kind: "invalid", raw: trimmed };
}

export function normalizeExcludedDirectories(
  dirs: readonly Str[],
  homeDir?: Str,
): Str[] {
  const seen = new Set<Str>();
  const result: Str[] = [];
  for (const raw of dirs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = normalizeDirectoryPath(trimmed, homeDir);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(trimmed);
  }
  return result;
}

export function hasExcludedDirectory(
  dirs: readonly Str[],
  candidate: Str,
  homeDir?: Str,
): Bool {
  const target = normalizeDirectoryPath(candidate, homeDir);
  if (!target) return false;
  return dirs.some((item) => normalizeDirectoryPath(item, homeDir) === target);
}

export function addExcludedDirectory(
  dirs: readonly Str[],
  candidate: Str,
  homeDir?: Str,
): Str[] {
  const trimmed = candidate.trim();
  if (!trimmed) return normalizeExcludedDirectories(dirs, homeDir);
  return normalizeExcludedDirectories([...dirs, trimmed], homeDir);
}

export function removeExcludedDirectory(
  dirs: readonly Str[],
  target: Str,
  homeDir?: Str,
): Str[] {
  const normalizedTarget = normalizeDirectoryPath(target, homeDir);
  return dirs.filter((item) => {
    if (item === target) return false;
    return normalizeDirectoryPath(item, homeDir) !== normalizedTarget;
  });
}

export function slugifyIdentifier(input: Str, fallback = "custom"): Str {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/-+$/, "");
  return cleaned.slice(0, 48) || fallback;
}

export function generateUniqueId(base: Str, existingIds: readonly Str[]): Str {
  const taken = new Set(existingIds.map((id) => id.toLowerCase()));
  const root = slugifyIdentifier(base, "item");
  if (!taken.has(root.toLowerCase())) return root;
  let counter = 2;
  while (taken.has(`${root}-${counter}`.toLowerCase())) {
    counter += 1;
  }
  return `${root}-${counter}`.slice(0, 64);
}

export function createNewPreset(
  presets: readonly TeamPreset[],
  name: Str,
  description = "",
): { readonly presets: TeamPreset[]; readonly created: TeamPreset } {
  const id = generateUniqueId(
    slugifyIdentifier(name, "team"),
    presets.map((item) => item.id),
  );
  const created = TeamPresetSchema.parse({
    id,
    name: name.trim() || id,
    description: description.trim(),
    commanderNoDirectEdit: true,
    commanderExtraInstructions: "",
    members: [],
  });
  return {
    presets: [...presets, created],
    created,
  };
}

function cloneModelSpec(spec: MemberModelSpec): MemberModelSpec {
  return {
    provider: spec.provider,
    model: spec.model,
    thinkingOptionId: spec.thinkingOptionId,
    modeId: spec.modeId,
    features: { ...spec.features },
  };
}

export function duplicatePreset(
  presets: readonly TeamPreset[],
  sourceId: Str,
  copySuffix = "Copy",
): { readonly presets: TeamPreset[]; readonly created: TeamPreset } | null {
  const source = presets.find((item) => item.id === sourceId);
  if (!source) return null;
  const id = generateUniqueId(
    `${source.id}-copy`,
    presets.map((item) => item.id),
  );
  const created = TeamPresetSchema.parse({
    ...source,
    id,
    name: `${source.name} (${copySuffix})`.slice(0, 80),
    members: source.members.map((member) => ({
      ...member,
      maxConcurrency: getMemberMaxConcurrency(member),
      features: { ...member.features },
      additionalModels: (member.additionalModels ?? []).map(cloneModelSpec),
    })),
  });
  return {
    presets: [...presets, created],
    created,
  };
}

export function updatePreset(
  presets: readonly TeamPreset[],
  presetId: Str,
  patch: Partial<TeamPreset>,
): TeamPreset[] {
  return presets.map((item) => {
    if (item.id !== presetId) return item;
    return {
      ...item,
      ...patch,
      id: item.id,
    };
  });
}

export function deletePreset(
  settings: TeamSettingsValues,
  presetId: Str,
): TeamSettingsValues {
  if (settings.presets.length <= 1) return settings;
  const remaining = settings.presets.filter((item) => item.id !== presetId);
  if (remaining.length === settings.presets.length || remaining.length === 0) {
    return settings;
  }
  const nextDefault =
    settings.defaultPresetId === presetId || !remaining.some((item) => item.id === settings.defaultPresetId)
      ? remaining[0].id
      : settings.defaultPresetId;
  const nextWorkspaceOverrides: Record<Str, WorkspaceOverride> = {};
  for (const [workspaceId, override] of Object.entries(settings.workspaceOverrides)) {
    if (override.presetId === presetId) {
      if (override.enabled !== undefined) {
        nextWorkspaceOverrides[workspaceId] = { enabled: override.enabled };
      }
    } else {
      nextWorkspaceOverrides[workspaceId] = override;
    }
  }
  return {
    ...settings,
    presets: remaining,
    defaultPresetId: nextDefault,
    workspaceOverrides: nextWorkspaceOverrides,
  };
}

export function upsertMember(preset: TeamPreset, member: TeamMember): TeamPreset {
  const parsed = TeamMemberSchema.parse(member);
  const exists = preset.members.some((item) => item.id === parsed.id);
  const nextMembers = exists
    ? preset.members.map((item) => (item.id === parsed.id ? parsed : item))
    : [...preset.members, parsed];
  return {
    ...preset,
    members: nextMembers,
  };
}

export function toggleMemberEnabled(
  preset: TeamPreset,
  memberId: Str,
  enabled: Bool,
): TeamPreset {
  return {
    ...preset,
    members: preset.members.map((item) =>
      item.id === memberId ? { ...item, enabled } : item,
    ),
  };
}

export function deleteMember(preset: TeamPreset, memberId: Str): TeamPreset {
  return {
    ...preset,
    members: preset.members.filter((item) => item.id !== memberId),
  };
}

export function isChineseLocale(locale?: Str): Bool {
  return Boolean(locale && locale.trim().toLowerCase().startsWith("zh"));
}

const THINKING_ZH_MAP: Readonly<Record<Str, Str>> = {
  low: "轻度",
  medium: "中",
  high: "高",
  xhigh: "极高",
  extra: "极高",
  "extra high": "极高",
  max: "最大",
  maximum: "最大",
  ultra: "Ultra",
  persistent: "持久",
  minimal: "最低",
  none: "无",
};

const MODE_ZH_MAP: Readonly<Record<Str, Str>> = {
  default: "默认",
  "default permissions": "默认权限",
  "accept-edits": "自动接受编辑",
  "accept edits": "自动接受编辑",
  auto: "自动",
  "auto-review": "自动审查",
  "auto review": "自动审查",
  plan: "计划",
  "full-access": "完全访问",
  "full access": "完全访问",
  bypass: "跳过权限确认",
  "bypass permissions": "跳过权限确认",
  "read-only": "只读",
  "read only": "只读",
};

const SERVICE_TIER_ZH_MAP: Readonly<Record<Str, Str>> = {
  default: "普通",
  normal: "普通",
  flex: "弹性",
  priority: "快速",
  fast: "快速",
  ultrafast: "超级快速",
  standard: "标准",
};

export function localizeThinkingLabel(
  id: Str,
  label: Str,
  locale?: Str,
): Str {
  const fallback = label || id;
  if (!isChineseLocale(locale)) return fallback;
  const byLabel = THINKING_ZH_MAP[label.trim().toLowerCase()];
  if (byLabel) return byLabel;
  const byId = THINKING_ZH_MAP[id.trim().toLowerCase()];
  if (byId) return byId;
  return fallback;
}

export function localizeModeLabel(
  id: Str,
  label: Str,
  locale?: Str,
): Str {
  const fallback = label || id;
  if (!isChineseLocale(locale)) return fallback;
  const byLabel = MODE_ZH_MAP[label.trim().toLowerCase()];
  if (byLabel) return byLabel;
  const byId = MODE_ZH_MAP[id.trim().toLowerCase()];
  if (byId) return byId;
  return fallback;
}

export function localizeProviderControl(
  control: ProviderCatalogControl,
  locale?: Str,
): ProviderCatalogControl {
  if (!isChineseLocale(locale)) return control;
  const key = control.key.trim().toLowerCase();
  const label = control.label.trim().toLowerCase();

  if (key === "service_tier" || label === "speed") {
    const description =
      control.description &&
      control.description.toLowerCase().includes("choose processing speed")
        ? "选择处理速度。更快的层级会增加用量。"
        : control.description;
    if (control.type === "select") {
      return {
        ...control,
        label: "速度",
        description,
        choices: control.choices.map((choice) => {
          const mapped =
            SERVICE_TIER_ZH_MAP[choice.label.trim().toLowerCase()] ??
            SERVICE_TIER_ZH_MAP[choice.value.trim().toLowerCase()];
          return mapped ? { ...choice, label: mapped } : choice;
        }),
      };
    }
    return {
      ...control,
      label: "速度",
      description,
    };
  }

  if (key === "plan_mode" || label === "plan" || label === "plan mode") {
    const description =
      control.description &&
      control.description.toLowerCase().includes("planning-only")
        ? "将 Codex 切换为仅规划协作模式"
        : control.description;
    return {
      ...control,
      label: "计划模式",
      description,
    };
  }

  if (key === "fast_mode" || label === "fast mode") {
    return {
      ...control,
      label: "快速模式",
    };
  }

  if (key === "auto_accept" || label === "auto accept") {
    return {
      ...control,
      label: "自动接受",
    };
  }

  return control;
}

function formatLocalizedFeatureEntry(
  key: Str,
  value: Str | Bool | number,
  locale?: Str,
): Str {
  if (!isChineseLocale(locale)) {
    return `${key}=${String(value)}`;
  }
  const normalizedKey = key.trim().toLowerCase();
  if (normalizedKey === "service_tier") {
    const mapped = SERVICE_TIER_ZH_MAP[String(value).trim().toLowerCase()];
    return `速度=${mapped ?? String(value)}`;
  }
  if (normalizedKey === "plan_mode") {
    return `计划模式=${typeof value === "boolean" ? (value ? "开" : "关") : String(value)}`;
  }
  if (normalizedKey === "fast_mode") {
    return `快速模式=${typeof value === "boolean" ? (value ? "开" : "关") : String(value)}`;
  }
  if (normalizedKey === "auto_accept") {
    return `自动接受=${typeof value === "boolean" ? (value ? "开" : "关") : String(value)}`;
  }
  return `${key}=${String(value)}`;
}

export interface MemberConfigSummaryInput {
  readonly provider: Str;
  readonly model: Str;
  readonly thinkingOptionId: Str;
  readonly modeId: Str;
  readonly features?: Readonly<Record<Str, FeatureValue>>;
}

export type ModelSpecPillKind =
  | "provider"
  | "model"
  | "thinking"
  | "mode"
  | "feature";
export type ThinkingPillTier = "max" | "high" | "standard";
export type ModePillTone = "elevated" | "auto" | "safe" | "neutral";

export interface ModelSpecPill {
  readonly key: Str;
  readonly kind: ModelSpecPillKind;
  readonly label: Str;
  readonly providerKey?: Str;
  readonly thinkingTier?: ThinkingPillTier;
  readonly modeTone?: ModePillTone;
  readonly elevated?: Bool;
}

export const MAX_MODEL_POOL_SIZE = 6;

const ELEVATED_MODE_IDS = new Set([
  "fullaccess",
  "bypasspermissions",
  "bypass",
  "yolo",
]);

const AUTO_MODE_IDS = new Set([
  "auto",
  "acceptedits",
  "default",
  "defaultpermissions",
  "autoreview",
]);

const SAFE_MODE_IDS = new Set(["plan", "readonly"]);

const MAX_THINKING_IDS = new Set([
  "xhigh",
  "extrahigh",
  "extra",
  "max",
  "maximum",
  "ultra",
  "persistent",
]);

export function resolveProviderBrandKey(provider: Str): Str {
  const normalized = provider.trim().toLowerCase();
  if (!normalized) return "";
  if (
    normalized === "codex" ||
    normalized === "openai" ||
    normalized.includes("codex") ||
    normalized.includes("openai")
  ) {
    return "codex";
  }
  if (
    normalized === "antigravity" ||
    normalized === "gemini" ||
    normalized === "google" ||
    normalized.includes("antigravity") ||
    normalized.includes("gemini")
  ) {
    return "antigravity";
  }
  if (
    normalized === "claude" ||
    normalized === "anthropic" ||
    normalized === "cc" ||
    normalized.includes("claude") ||
    normalized.includes("anthropic")
  ) {
    return "claude";
  }
  return normalized;
}

function parseRgbChannel(token: Str): number | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("%")) {
    const pct = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
    return Math.round((pct / 100) * 255);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > 255) return null;
  return num;
}

/** Returns a share of 1. */
function parseAlphaToken(token: Str): number | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const share = trimmed.endsWith("%")
    ? Number(trimmed.slice(0, -1)) / 100
    : Number(trimmed);
  return Number.isFinite(share) && share >= 0 && share <= 1 ? share : null;
}

function parseHueDegrees(token: Str): number | null {
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(deg|rad|grad|turn)?$/i.exec(
    token.trim(),
  );
  if (!match) return null;
  const raw = Number(match[1]);
  if (!Number.isFinite(raw)) return null;
  const unit = (match[2] ?? "deg").toLowerCase();
  if (unit === "turn") return raw * 360;
  if (unit === "rad") return (raw * 180) / Math.PI;
  if (unit === "grad") return raw * 0.9;
  return raw;
}

function parsePercentToken(token: Str): number | null {
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))%$/.exec(token.trim());
  if (!match) return null;
  const pct = Number(match[1]);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  return pct;
}

function hslToRgb(
  hueDeg: number,
  satPct: number,
  lightPct: number,
): readonly [number, number, number] {
  const h = ((hueDeg % 360) + 360) % 360;
  const s = satPct / 100;
  const l = lightPct / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) {
    r1 = c;
    g1 = x;
  } else if (h < 120) {
    r1 = x;
    g1 = c;
  } else if (h < 180) {
    g1 = c;
    b1 = x;
  } else if (h < 240) {
    g1 = x;
    b1 = c;
  } else if (h < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }
  return [
    Math.round((r1 + m) * 255),
    Math.round((g1 + m) * 255),
    Math.round((b1 + m) * 255),
  ];
}

/** The channels go from 0 to 255, and alpha from 0 to 1. */
export type RgbaColor = readonly [
  red: number,
  green: number,
  blue: number,
  alpha: number,
];

export function parseCssColor(color: Str): RgbaColor | null {
  const trimmed = color.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      return [
        Number.parseInt(hex[0] + hex[0], 16),
        Number.parseInt(hex[1] + hex[1], 16),
        Number.parseInt(hex[2] + hex[2], 16),
        hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) / 255 : 1,
      ];
    }
    if (hex.length === 6 || hex.length === 8) {
      return [
        Number.parseInt(hex.slice(0, 2), 16),
        Number.parseInt(hex.slice(2, 4), 16),
        Number.parseInt(hex.slice(4, 6), 16),
        hex.length === 8 ? Number.parseInt(hex.slice(6), 16) / 255 : 1,
      ];
    }
    return null;
  }

  const fnMatch = /^(rgba?|hsla?)\(\s*([^()]+?)\s*\)$/i.exec(trimmed);
  if (!fnMatch) return null;
  const fnName = fnMatch[1].toLowerCase();
  const body = fnMatch[2].trim();
  if (!body) return null;

  let parts: Str[];
  let alphaToken: Str | null = null;

  if (body.includes(",")) {
    if (body.includes("/")) return null;
    const commaParts = body.split(",").map((part) => part.trim());
    if (commaParts.length !== 3 && commaParts.length !== 4) return null;
    parts = commaParts.slice(0, 3);
    if (commaParts.length === 4) alphaToken = commaParts[3];
  } else {
    const slashParts = body.split("/").map((part) => part.trim());
    if (slashParts.length > 2) return null;
    const spaceParts = slashParts[0].split(/\s+/).filter(Boolean);
    if (spaceParts.length !== 3) return null;
    parts = spaceParts;
    if (slashParts.length === 2) alphaToken = slashParts[1];
  }

  const alpha = alphaToken === null ? 1 : parseAlphaToken(alphaToken);
  if (alpha === null) return null;

  if (fnName === "rgb" || fnName === "rgba") {
    const r = parseRgbChannel(parts[0]);
    const g = parseRgbChannel(parts[1]);
    const b = parseRgbChannel(parts[2]);
    if (r === null || g === null || b === null) return null;
    return [r, g, b, alpha];
  }

  const h = parseHueDegrees(parts[0]);
  const s = parsePercentToken(parts[1]);
  const l = parsePercentToken(parts[2]);
  if (h === null || s === null || l === null) return null;
  return [...hslToRgb(h, s, l), alpha];
}

function computeColorLuminance(rgb: RgbaColor): number {
  return (rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114) / 1000;
}

export function isDarkSurfaceColor(
  color: Str,
  foregroundColor?: Str | null,
): Bool {
  const surfaceRgb = parseCssColor(color);
  if (!surfaceRgb) return false;
  const surfaceLum = computeColorLuminance(surfaceRgb);
  if (typeof foregroundColor === "string" && foregroundColor.trim()) {
    const fgRgb = parseCssColor(foregroundColor);
    if (fgRgb) {
      return surfaceLum < computeColorLuminance(fgRgb);
    }
  }
  return surfaceLum < 128;
}

function classifyThinkingTier(thinkingId: Str): ThinkingPillTier {
  const normalized = thinkingId.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (MAX_THINKING_IDS.has(normalized)) return "max";
  if (normalized === "high") return "high";
  return "standard";
}

function classifyModeTone(modeId: Str): ModePillTone {
  const normalized = modeId.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (ELEVATED_MODE_IDS.has(normalized)) return "elevated";
  if (AUTO_MODE_IDS.has(normalized)) return "auto";
  if (SAFE_MODE_IDS.has(normalized)) return "safe";
  return "neutral";
}

export function resolveCatalogModelLabel(
  provider: Str,
  modelId: Str,
  providers?: readonly ProviderCatalogEntry[],
): Str {
  const modelTrimmed = modelId.trim();
  const providerLower = provider.trim().toLowerCase();
  if (!modelTrimmed || !providerLower || !providers || providers.length === 0) {
    return modelTrimmed;
  }
  for (const entry of providers) {
    if (entry.provider.trim().toLowerCase() !== providerLower) continue;
    const canonicalId = findSelectableModel(entry.models, modelTrimmed)?.id ?? modelTrimmed;
    for (const model of entry.models) {
      if (model.id !== canonicalId) continue;
      const labelTrimmed = (model.label ?? "").trim();
      if (labelTrimmed) return labelTrimmed;
    }
  }
  return modelTrimmed;
}

export function buildModelSpecPills(
  spec: MemberConfigSummaryInput,
  locale?: Str,
  providers?: readonly ProviderCatalogEntry[],
): ModelSpecPill[] {
  const pills: ModelSpecPill[] = [];
  const providerTrimmed = spec.provider.trim();
  const providerLower = providerTrimmed.toLowerCase();
  const providerKey = resolveProviderBrandKey(providerTrimmed);

  if (providerTrimmed) {
    pills.push({
      key: `provider:${providerLower}`,
      kind: "provider",
      label: providerLower,
      providerKey,
    });
  }

  const modelTrimmed = spec.model.trim();
  if (modelTrimmed && providerLower !== AUTO_PROVIDER) {
    pills.push({
      key: `model:${modelTrimmed}`,
      kind: "model",
      label: resolveCatalogModelLabel(providerTrimmed, modelTrimmed, providers),
      providerKey,
    });
  }

  const thinking = spec.thinkingOptionId.trim();
  if (thinking) {
    pills.push({
      key: `thinking:${thinking}`,
      kind: "thinking",
      label: localizeThinkingLabel(thinking, thinking, locale),
      thinkingTier: classifyThinkingTier(thinking),
    });
  }

  const mode = spec.modeId.trim();
  if (mode) {
    const modeTone = classifyModeTone(mode);
    pills.push({
      key: `mode:${mode}`,
      kind: "mode",
      label: localizeModeLabel(mode, mode, locale),
      modeTone,
      elevated: modeTone === "elevated",
    });
  }

  const featureEntries = Object.entries(spec.features ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  for (const [key, value] of featureEntries) {
    pills.push({
      key: `feature:${key}`,
      kind: "feature",
      label: formatLocalizedFeatureEntry(key, value, locale),
    });
  }
  return pills;
}

export function promotePoolSlotToPrimary(
  slots: readonly MemberModelSpec[],
  index: number,
): MemberModelSpec[] {
  const cloned = slots.map(cloneModelSpec);
  if (index <= 0 || index >= cloned.length) return cloned;
  const target = cloned[index];
  return [target, ...cloned.slice(0, index), ...cloned.slice(index + 1)];
}

export function removePoolSlot(
  slots: readonly MemberModelSpec[],
  index: number,
): MemberModelSpec[] {
  const cloned = slots.map(cloneModelSpec);
  if (cloned.length <= 1 || index < 0 || index >= cloned.length) return cloned;
  return [...cloned.slice(0, index), ...cloned.slice(index + 1)];
}

function catalogPoolKey(
  providers: readonly ProviderCatalogEntry[],
  provider: Str,
  model: Str,
): Str {
  const entry = providers.find(item => item.provider.trim().toLowerCase() === provider);
  const canonicalId = entry && findSelectableModel(entry.models, model)?.id;
  return `${provider}/${canonicalId ?? model}`;
}

export function hasDuplicatePoolModel(
  slots: readonly Pick<MemberModelSpec, "provider" | "model">[],
  providers: readonly ProviderCatalogEntry[] = [],
): Bool {
  const seen = new Set<Str>();
  for (const slot of slots) {
    const provider = slot.provider.trim().toLowerCase();
    const model = slot.model.trim();
    if (!provider || !model) continue;
    const key = catalogPoolKey(providers, provider, model);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export interface ModelPickerItem {
  readonly value: Str;
  readonly label: Str;
  readonly secondaryId: Str | null;
  readonly isUnavailable: Bool;
  readonly isSelected: Bool;
  readonly occupiedBySlotIndex: number | null;
}

export interface BuildModelPickerItemsInput {
  readonly selectableModels: readonly Pick<ProviderCatalogModel, "id" | "label" | "aliases">[];
  readonly activeSlotModel: Str;
  readonly activeSlotProvider: Str;
  readonly allSlots: readonly Pick<MemberModelSpec, "provider" | "model">[];
  readonly activeSlotIndex: number;
  readonly formatUnavailableLabel: (modelId: Str) => Str;
}

export function shouldUseModelPicker(
  isAutoProvider: Bool,
  selectableModelCount: number,
): Bool {
  return !isAutoProvider && selectableModelCount > 0;
}

export function buildModelPickerItems({
  selectableModels,
  activeSlotModel,
  activeSlotProvider,
  allSlots,
  activeSlotIndex,
  formatUnavailableLabel,
}: BuildModelPickerItemsInput): ModelPickerItem[] {
  const normalizedProvider = activeSlotProvider.trim().toLowerCase();
  const selectedId = findSelectableModel(selectableModels, activeSlotModel.trim())?.id ?? activeSlotModel;
  const occupiedByModel = new Map<Str, number>();

  if (normalizedProvider) {
    for (let i = 0; i < allSlots.length; i += 1) {
      if (i === activeSlotIndex) continue;
      const slotProvider = allSlots[i].provider.trim().toLowerCase();
      const slotModel = allSlots[i].model.trim();
      if (!slotProvider || !slotModel) continue;
      if (slotProvider !== normalizedProvider) continue;
      const id = findSelectableModel(selectableModels, slotModel)?.id ?? slotModel;
      if (!occupiedByModel.has(id)) {
        occupiedByModel.set(id, i);
      }
    }
  }

  const resolveOccupiedSlotIndex = (modelId: Str): number | null => {
    const normalizedModel = modelId.trim();
    if (!normalizedProvider || !normalizedModel) return null;
    return occupiedByModel.get(normalizedModel) ?? null;
  };

  const items: ModelPickerItem[] = [];
  const seenIds = new Set<Str>();

  for (const model of selectableModels) {
    if (seenIds.has(model.id)) continue;
    seenIds.add(model.id);
    const label = model.label || model.id;
    const secondaryId =
      model.label && model.label !== model.id ? model.id : null;
    items.push({
      value: model.id,
      label,
      secondaryId,
      isUnavailable: false,
      isSelected: model.id === selectedId,
      occupiedBySlotIndex: resolveOccupiedSlotIndex(model.id),
    });
  }

  if (activeSlotModel.trim() && !seenIds.has(selectedId)) {
    items.unshift({
      value: activeSlotModel,
      label: formatUnavailableLabel(activeSlotModel),
      secondaryId: activeSlotModel,
      isUnavailable: true,
      isSelected: true,
      occupiedBySlotIndex: resolveOccupiedSlotIndex(activeSlotModel),
    });
  }

  return items;
}

export function filterModelPickerItems(
  items: readonly ModelPickerItem[],
  query: Str,
): ModelPickerItem[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [...items];
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(normalizedQuery) ||
      item.value.toLowerCase().includes(normalizedQuery),
  );
}

export function shouldApplyModelPickerSelection(
  currentModel: Str,
  nextModel: Str,
  occupiedBySlotIndex: number | null,
): Bool {
  if (occupiedBySlotIndex !== null) return false;
  if (nextModel === currentModel) return false;
  return true;
}

export function applyModelSelectionToSlot(
  slot: MemberModelSpec,
  nextModelId: Str,
  selectableModels: readonly ProviderCatalogModel[],
): MemberModelSpec {
  const nextModel = findSelectableModel(selectableModels, nextModelId);
  const validThinking =
    Boolean(slot.thinkingOptionId) &&
    Boolean(
      nextModel?.thinkingOptions.some(
        (opt) => opt.id === slot.thinkingOptionId,
      ),
    );
  return {
    ...slot,
    model: nextModel?.id ?? nextModelId,
    thinkingOptionId: validThinking
      ? slot.thinkingOptionId
      : (nextModel?.defaultThinkingOptionId ?? ""),
    features: { ...slot.features },
  };
}

export function updateMemberSlotModel(
  member: TeamMember,
  slotIndex: number,
  nextModelId: Str,
  selectableModels: readonly ProviderCatalogModel[],
): TeamMember {
  if (member.provider === AUTO_PROVIDER) {
    return member;
  }
  const slots: MemberModelSpec[] = [
    {
      provider: member.provider,
      model: member.model,
      thinkingOptionId: member.thinkingOptionId,
      modeId: member.modeId,
      features: { ...member.features },
    },
    ...(member.additionalModels ?? []).map(cloneModelSpec),
  ];
  if (slotIndex < 0 || slotIndex >= slots.length) {
    return member;
  }
  const nextSlots = slots.map((slot, index) =>
    index === slotIndex
      ? applyModelSelectionToSlot(slot, nextModelId, selectableModels)
      : slot,
  );
  const [primary, ...additionalModels] = nextSlots;
  return TeamMemberSchema.parse({
    ...member,
    maxConcurrency: getMemberMaxConcurrency(member),
    provider: primary.provider,
    model: primary.model,
    thinkingOptionId: primary.thinkingOptionId,
    modeId: primary.modeId,
    features: { ...primary.features },
    additionalModels,
  });
}

function pickCandidateModelFromEntry(
  entry: ProviderCatalogEntry,
  usedPairs: ReadonlySet<Str>,
): ProviderCatalogModel | null {
  const providerKey = entry.provider.trim().toLowerCase();
  const unusedModels = entry.models.filter(
    (model) => !usedPairs.has(`${providerKey}/${model.id.trim()}`),
  );
  return (
    pickCatalogDefaultModel(
      { provider: entry.provider, models: unusedModels },
      { excludeHighCost: true },
    ) ?? null
  );
}

function buildCandidateSpecFromCatalog(
  entry: ProviderCatalogEntry,
  model: ProviderCatalogModel,
): MemberModelSpec {
  const providerKey = entry.provider.trim().toLowerCase();
  const thinkingOptionId =
    providerKey === "codex" &&
    model.thinkingOptions.some((opt) => opt.id === "xhigh")
      ? "xhigh"
      : (model.defaultThinkingOptionId ??
          model.thinkingOptions.find((opt) => opt.isDefault)?.id ??
          "");
  const supportsDefaultServiceTier = entry.controls.some(
    (control) =>
      control.type === "select" &&
      control.key === "service_tier" &&
      control.choices.some((choice) => choice.value === "default"),
  );
  return {
    provider: entry.provider,
    model: model.id,
    thinkingOptionId,
    modeId: "",
    features: supportsDefaultServiceTier ? { service_tier: "default" } : {},
  };
}

export function findNextCandidateSpec(
  providers: readonly ProviderCatalogEntry[],
  existingSpecs: readonly Pick<MemberModelSpec, "provider" | "model">[],
): MemberModelSpec | null {
  const usedProviders = new Set<Str>();
  const usedPairs = new Set<Str>();
  for (const spec of existingSpecs) {
    const provider = spec.provider.trim().toLowerCase();
    const model = spec.model.trim();
    if (provider && provider !== AUTO_PROVIDER) {
      usedProviders.add(provider);
      if (model) {
        usedPairs.add(catalogPoolKey(providers, provider, model));
      }
    }
  }

  const readyProviders = providers.filter(
    (entry) => entry.enabled && entry.status === "ready",
  );

  for (const entry of readyProviders) {
    if (usedProviders.has(entry.provider.trim().toLowerCase())) continue;
    const model = pickCandidateModelFromEntry(entry, usedPairs);
    if (model) return buildCandidateSpecFromCatalog(entry, model);
  }

  for (const entry of readyProviders) {
    const model = pickCandidateModelFromEntry(entry, usedPairs);
    if (model) return buildCandidateSpecFromCatalog(entry, model);
  }

  return null;
}

export function formatMemberConfigSummary(
  member: MemberConfigSummaryInput,
  locale?: Str,
): Str {
  const parts: Str[] = [formatProviderModel(member.provider, member.model)];
  for (const pill of buildModelSpecPills(member, locale)) {
    if (pill.kind === "provider" || pill.kind === "model") continue;
    parts.push(pill.label);
  }
  return parts.join(" · ");
}

export function formatMemberSummary(member: TeamMember, locale?: Str): Str {
  return formatMemberConfigSummary(member, locale);
}

export function lockPresetMembersToHost(
  preset: TeamPreset,
  providers: readonly ProviderCatalogEntry[],
): { readonly preset: TeamPreset; readonly lockedCount: number } {
  const { resolved } = resolvePresetMembers(preset, providers);
  let lockedCount = 0;
  const members = resolved.map((item) => {
    if (item.status === "auto-matched" || item.status === "fallback-host") {
      lockedCount += 1;
      return {
        ...item.member,
        maxConcurrency: getMemberMaxConcurrency(item.configured),
        features: { ...item.member.features },
        additionalModels: item.member.additionalModels.map(cloneModelSpec),
      };
    }
    return {
      ...item.configured,
      maxConcurrency: getMemberMaxConcurrency(item.configured),
    };
  });
  return {
    preset: { ...preset, members },
    lockedCount,
  };
}

export function setAllPresetMembersAuto(preset: TeamPreset): TeamPreset {
  return {
    ...preset,
    members: preset.members.map((member) => ({
      ...member,
      maxConcurrency: getMemberMaxConcurrency(member),
      provider: AUTO_PROVIDER,
      model: "",
      thinkingOptionId: "",
      modeId: "",
      features: {},
      additionalModels: [],
    })),
  };
}

export function applyResolvedFallbackToMember(
  preset: TeamPreset,
  resolved: ResolvedTeamMember,
): TeamPreset {
  return {
    ...preset,
    members: preset.members.map((member) =>
      member.id === resolved.configured.id
        ? {
            ...resolved.member,
            maxConcurrency: getMemberMaxConcurrency(member),
            features: { ...resolved.member.features },
            additionalModels: resolved.member.additionalModels.map(cloneModelSpec),
          }
        : member,
    ),
  };
}

export function removeSessionMemberOverride(
  overrides: SessionMemberOverridesMap,
  roleId: Str,
): SessionMemberOverridesMap | null {
  const target = roleId.trim().toLowerCase();
  const next: SessionMemberOverridesMap = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (key.trim().toLowerCase() === target) continue;
    next[key] = value;
  }
  return Object.keys(next).length > 0 ? next : null;
}

export function formatSessionOverrideTarget(
  override: SessionMemberOverride,
  locale?: Str,
): Str {
  if (override.provider === AUTO_PROVIDER) {
    return isChineseLocale(locale) ? "自动匹配" : AUTO_PROVIDER;
  }
  return formatMemberConfigSummary(
    {
      provider: override.provider,
      model: override.model,
      thinkingOptionId: override.thinkingOptionId ?? "",
      modeId: "",
      features: override.features ?? {},
    },
    locale,
  );
}

export type PresetTextFieldKey =
  | "name"
  | "description"
  | "commanderExtraInstructions";

export interface PresetTextFieldPatch {
  readonly presetId: Str;
  readonly field: PresetTextFieldKey;
  readonly value: Str;
}

export function applyPresetTextFieldPatches(
  base: TeamSettingsValues,
  patches: readonly PresetTextFieldPatch[],
): TeamSettingsValues {
  if (patches.length === 0) return base;
  let nextPresets = base.presets;
  for (const patch of patches) {
    nextPresets = updatePreset(nextPresets, patch.presetId, {
      [patch.field]: patch.value,
    });
  }
  return {
    ...base,
    presets: nextPresets,
  };
}

export interface ManualPoolAvailabilitySummary {
  readonly unavailableIndices: readonly number[];
  readonly unavailableLabels: readonly Str[];
  readonly primaryPromoted: Bool;
  readonly activeSpec: MemberConfigSummaryInput | null;
}

export function inspectManualPoolAvailability(
  configuredSpecs: readonly MemberModelSpec[],
  resolved: ResolvedTeamMember | undefined,
  hasCatalog: Bool,
): ManualPoolAvailabilitySummary | null {
  if (
    !hasCatalog ||
    configuredSpecs.length <= 1 ||
    !resolved ||
    resolved.status !== "explicit"
  ) {
    return null;
  }

  const readyKeys = new Set(
    resolved.resolvedPool.map(
      (spec) => `${spec.provider.trim().toLowerCase()}/${spec.model.trim()}`,
    ),
  );
  const unavailableIndices: number[] = [];
  const unavailableLabels: Str[] = [];

  for (let i = 0; i < configuredSpecs.length; i += 1) {
    const spec = configuredSpecs[i];
    const id = resolveMemberModelId(resolved, spec.provider, spec.model.trim());
    const key = `${spec.provider.trim().toLowerCase()}/${id}`;
    if (!readyKeys.has(key)) {
      unavailableIndices.push(i);
      unavailableLabels.push(formatProviderModel(spec.provider, spec.model));
    }
  }

  if (unavailableIndices.length === 0) {
    return null;
  }

  const activeSpec = resolved.resolvedPool[0] ?? null;
  return {
    unavailableIndices,
    unavailableLabels,
    primaryPromoted: unavailableIndices.includes(0) && activeSpec !== null,
    activeSpec,
  };
}

export function updateWorkspaceOverride(
  settings: TeamSettingsValues,
  workspaceId: Str,
  override: WorkspaceOverride | null,
): TeamSettingsValues {
  const nextOverrides: Record<Str, WorkspaceOverride> = {
    ...settings.workspaceOverrides,
  };
  if (override === null || (override.enabled === undefined && override.presetId === undefined)) {
    delete nextOverrides[workspaceId];
  } else {
    nextOverrides[workspaceId] = override;
  }
  return {
    ...settings,
    workspaceOverrides: nextOverrides,
  };
}

export interface RoleSlotCounts {
  readonly runningCount: number;
  readonly idleCount: number;
  readonly totalActiveCount: number;
}

export type PanelAgentListEntry =
  | { readonly kind: "agent"; readonly agent: WorkspaceTeamAgent }
  | {
      readonly kind: "role-group";
      readonly parentAgentId: Str | null;
      readonly roleId: Str;
      readonly agents: readonly WorkspaceTeamAgent[];
      readonly runningCount: number;
      readonly idleCount: number;
    };

export function isBusyAgentStatus(status: Str): Bool {
  return status === "running" || status === "initializing";
}

function isCommanderWorkspaceAgent(agent: WorkspaceTeamAgent): Bool {
  if (
    agent.sessionKind === "root-commander" ||
    agent.sessionKind === "nested-commander"
  ) {
    return true;
  }
  if (
    agent.sessionKind === "team-member" ||
    agent.sessionKind === "unmanaged-child" ||
    agent.sessionKind === "conflict" ||
    agent.sessionKind === "background"
  ) {
    return false;
  }
  return agent.isCommander === true;
}

export function collectLocalCommanderIds(input: {
  readonly workspaceId: Str;
  readonly agentId?: Str | null;
  readonly isAgentCommander?: Bool | null;
  readonly currentAgentRecord?: WorkspaceTeamAgent | null;
  readonly activeCommanderId?: Str | null;
  readonly workspaceCommanderIds: readonly Str[];
  readonly agents?: readonly WorkspaceTeamAgent[];
}): Str[] {
  const ids = new Set<Str>();
  const localWorkspaceId = input.workspaceId.trim();

  for (const id of input.workspaceCommanderIds) {
    const trimmed = id.trim();
    if (trimmed) ids.add(trimmed);
  }

  const activeCommander = input.activeCommanderId?.trim();
  if (activeCommander) ids.add(activeCommander);

  const explicitAgentId = input.agentId?.trim();
  if (explicitAgentId) {
    const record = input.currentAgentRecord ?? null;
    if (record) {
      const recordWorkspace = record.agentWorkspaceId?.trim() || localWorkspaceId;
      if (
        isCommanderWorkspaceAgent(record) &&
        record.isExternalWorktree !== true &&
        recordWorkspace === localWorkspaceId
      ) {
        ids.add(explicitAgentId);
      }
    } else if (input.isAgentCommander === true) {
      ids.add(explicitAgentId);
    }
  }

  if (input.agents) {
    for (const item of input.agents) {
      if (!isCommanderWorkspaceAgent(item)) continue;
      if (item.isExternalWorktree === true) continue;
      const itemWorkspace = item.agentWorkspaceId?.trim();
      if (itemWorkspace && itemWorkspace !== localWorkspaceId) continue;
      ids.add(item.agentId);
    }
  }

  return [...ids].sort();
}

export function computeRoleSlotCounts(
  agents: readonly WorkspaceTeamAgent[],
  commanderId?: Str | null,
): Record<Str, RoleSlotCounts> {
  let targetCommander = commanderId?.trim() || null;

  if (targetCommander === null) {
    const commanderIds = new Set<Str>();
    const activeParentIds = new Set<Str>();
    for (const agent of agents) {
      if (isCommanderWorkspaceAgent(agent)) {
        if (!agent.background && agent.status !== "closed") {
          commanderIds.add(agent.agentId);
        }
        continue;
      }
      if (
        agent.background ||
        agent.status === "closed" ||
        agent.sessionKind === "conflict"
      ) {
        continue;
      }
      const roleKey = agent.roleId?.trim().toLowerCase();
      const parentId = agent.parentAgentId?.trim();
      if (roleKey && parentId) {
        activeParentIds.add(parentId);
      }
    }

    // Never mix capacities across multiple commanders when no commander is selected.
    if (commanderIds.size > 1 || activeParentIds.size > 1) {
      return {};
    }
    if (commanderIds.size === 1) {
      targetCommander = [...commanderIds][0];
    } else if (activeParentIds.size === 1) {
      targetCommander = [...activeParentIds][0];
    }
  }

  const counts: Record<
    Str,
    { runningCount: number; idleCount: number; totalActiveCount: number }
  > = {};

  for (const agent of agents) {
    if (
      isCommanderWorkspaceAgent(agent) ||
      agent.background ||
      agent.status === "closed" ||
      agent.sessionKind === "conflict"
    ) {
      continue;
    }
    const roleKey = agent.roleId?.trim().toLowerCase();
    if (!roleKey) continue;
    if (
      targetCommander !== null &&
      agent.parentAgentId?.trim() !== targetCommander
    ) {
      continue;
    }
    const current = counts[roleKey] ?? {
      runningCount: 0,
      idleCount: 0,
      totalActiveCount: 0,
    };
    current.totalActiveCount += 1;
    if (isBusyAgentStatus(agent.status)) {
      current.runningCount += 1;
    } else if (agent.status === "idle") {
      current.idleCount += 1;
    }
    counts[roleKey] = current;
  }

  return counts;
}

function getSubagentStatusRank(status: Str): number {
  if (isBusyAgentStatus(status)) return 0;
  if (status === "idle") return 1;
  if (status === "error") return 2;
  if (status === "closed") return 3;
  return 2;
}

function compareSubagents(a: WorkspaceTeamAgent, b: WorkspaceTeamAgent): number {
  const rankDiff =
    getSubagentStatusRank(a.status) - getSubagentStatusRank(b.status);
  if (rankDiff !== 0) return rankDiff;
  const timeDiff = b.updatedAt.localeCompare(a.updatedAt);
  if (timeDiff !== 0) return timeDiff;
  return a.agentId.localeCompare(b.agentId);
}

function compareCommanders(a: WorkspaceTeamAgent, b: WorkspaceTeamAgent): number {
  if (a.background !== b.background) return a.background ? 1 : -1;
  const aClosed = a.status === "closed";
  const bClosed = b.status === "closed";
  if (aClosed !== bClosed) return aClosed ? 1 : -1;
  const timeDiff = b.updatedAt.localeCompare(a.updatedAt);
  if (timeDiff !== 0) return timeDiff;
  return a.agentId.localeCompare(b.agentId);
}

function buildOwnerSubagentEntries(
  ownerAgents: readonly WorkspaceTeamAgent[],
  parentAgentId: Str | null,
): PanelAgentListEntry[] {
  const roleBuckets = new Map<Str, WorkspaceTeamAgent[]>();
  const flatSubagents: WorkspaceTeamAgent[] = [];

  for (const agent of ownerAgents) {
    const roleKey = agent.roleId?.trim().toLowerCase();
    const isConflictOrUnmanaged =
      agent.sessionKind === "conflict" ||
      agent.sessionKind === "unmanaged-child" ||
      agent.sessionKind === "background";
    if (!agent.background && !isConflictOrUnmanaged && roleKey) {
      const bucket = roleBuckets.get(roleKey);
      if (bucket) {
        bucket.push(agent);
      } else {
        roleBuckets.set(roleKey, [agent]);
      }
    } else {
      flatSubagents.push(agent);
    }
  }

  const subagentEntries: Array<{
    readonly entry: PanelAgentListEntry;
    readonly lead: WorkspaceTeamAgent;
  }> = [];

  for (const [roleId, bucket] of roleBuckets.entries()) {
    const sortedBucket = [...bucket].sort(compareSubagents);
    if (sortedBucket.length >= 2) {
      let runningCount = 0;
      let idleCount = 0;
      for (const item of sortedBucket) {
        if (isBusyAgentStatus(item.status)) runningCount += 1;
        else if (item.status === "idle") idleCount += 1;
      }
      subagentEntries.push({
        entry: {
          kind: "role-group",
          parentAgentId,
          roleId,
          agents: sortedBucket,
          runningCount,
          idleCount,
        },
        lead: sortedBucket[0],
      });
    } else {
      subagentEntries.push({
        entry: { kind: "agent", agent: sortedBucket[0] },
        lead: sortedBucket[0],
      });
    }
  }

  for (const agent of flatSubagents) {
    subagentEntries.push({
      entry: { kind: "agent", agent },
      lead: agent,
    });
  }

  subagentEntries.sort((a, b) => {
    if (a.lead.background !== b.lead.background) {
      return a.lead.background ? 1 : -1;
    }
    return compareSubagents(a.lead, b.lead);
  });

  return subagentEntries.map((item) => item.entry);
}

export function groupPanelSubagents(
  agents: readonly WorkspaceTeamAgent[],
): PanelAgentListEntry[] {
  const commanders: WorkspaceTeamAgent[] = [];
  const commanderById = new Map<Str, WorkspaceTeamAgent>();
  const nonCommanders: WorkspaceTeamAgent[] = [];

  for (const agent of agents) {
    if (isCommanderWorkspaceAgent(agent)) {
      commanders.push(agent);
      commanderById.set(agent.agentId, agent);
    } else {
      nonCommanders.push(agent);
    }
  }

  commanders.sort(compareCommanders);

  const childCommandersByParent = new Map<Str, WorkspaceTeamAgent[]>();
  const rootCommanders: WorkspaceTeamAgent[] = [];
  for (const commander of commanders) {
    const parentId = commander.parentAgentId?.trim() || "";
    if (parentId && parentId !== commander.agentId && commanderById.has(parentId)) {
      const list = childCommandersByParent.get(parentId);
      if (list) list.push(commander);
      else childCommandersByParent.set(parentId, [commander]);
    } else {
      rootCommanders.push(commander);
    }
  }

  const childrenByOwner = new Map<Str, WorkspaceTeamAgent[]>();
  const orphanOwners = new Map<Str, WorkspaceTeamAgent[]>();
  for (const agent of nonCommanders) {
    const ownerId = agent.parentAgentId?.trim() || "";
    if (ownerId && commanderById.has(ownerId)) {
      const list = childrenByOwner.get(ownerId);
      if (list) list.push(agent);
      else childrenByOwner.set(ownerId, [agent]);
    } else {
      const list = orphanOwners.get(ownerId);
      if (list) list.push(agent);
      else orphanOwners.set(ownerId, [agent]);
    }
  }

  const result: PanelAgentListEntry[] = [];
  const visitedCommanders = new Set<Str>();

  const emitCommanderBlock = (commander: WorkspaceTeamAgent) => {
    if (visitedCommanders.has(commander.agentId)) return;
    visitedCommanders.add(commander.agentId);

    result.push({ kind: "agent", agent: commander });

    const directSubagents = childrenByOwner.get(commander.agentId);
    if (directSubagents && directSubagents.length > 0) {
      result.push(
        ...buildOwnerSubagentEntries(directSubagents, commander.agentId),
      );
    }

    const nestedCommanders = childCommandersByParent.get(commander.agentId);
    if (nestedCommanders) {
      for (const nested of nestedCommanders) {
        emitCommanderBlock(nested);
      }
    }
  };

  for (const commander of rootCommanders) {
    emitCommanderBlock(commander);
  }
  // Defensive fallback for any cyclic parent links in malformed snapshots.
  for (const commander of commanders) {
    emitCommanderBlock(commander);
  }

  if (orphanOwners.size > 0) {
    const orphanBlocks: Array<{
      readonly entries: PanelAgentListEntry[];
      readonly lead: WorkspaceTeamAgent;
    }> = [];
    for (const [ownerKey, groupAgents] of orphanOwners.entries()) {
      const entries = buildOwnerSubagentEntries(groupAgents, ownerKey || null);
      if (entries.length === 0) continue;
      const firstEntry = entries[0];
      const lead =
        firstEntry.kind === "agent" ? firstEntry.agent : firstEntry.agents[0];
      orphanBlocks.push({ entries, lead });
    }
    orphanBlocks.sort((a, b) => {
      if (a.lead.background !== b.lead.background) {
        return a.lead.background ? 1 : -1;
      }
      return compareSubagents(a.lead, b.lead);
    });
    for (const block of orphanBlocks) {
      result.push(...block.entries);
    }
  }

  return result;
}

export function resolveTeamSlashCommand(
  rawArgs: Str,
  presets: readonly Pick<TeamPreset, "id">[],
): ParsedTeamSlashCommand {
  const trimmed = rawArgs.trim();
  if (trimmed && !/\s/.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    // Preserve backward compatibility for ALL bare dashboard aliases
    // (`dashboard`, `board`, `swarm-dashboard`): if a user preset has the same
    // ID, the preset ALWAYS wins. Multi-word commands (`/team swarm dashboard`,
    // `/team open dashboard`) provide a collision-free dashboard entry point.
    if (
      lower === "dashboard" ||
      lower === "board" ||
      lower === "swarm-dashboard"
    ) {
      const collidingPreset = presets.find(
        (item) => item.id.toLowerCase() === lower,
      );
      if (collidingPreset) {
        return { kind: "preset", presetId: collidingPreset.id };
      }
      return { kind: "dashboard" };
    }
  }

  const parsed = parseTeamSlashArgs(rawArgs);
  if (parsed.kind !== "invalid") return parsed;
  if (!trimmed || /\s/.test(trimmed)) return parsed;
  const matched = presets.find(
    (item) => item.id.toLowerCase() === trimmed.toLowerCase(),
  );
  if (matched) {
    return { kind: "preset", presetId: matched.id };
  }
  return parsed;
}

export interface SwarmRootTarget {
  readonly rootCommanderId: Str;
  readonly workspaceId: Str | null;
}

export type SwarmRootSessionSnapshot = Pick<
  SessionTeamStateOutput,
  | "agentId"
  | "sessionKind"
  | "isCommander"
  | "isNestedCommander"
  | "parentAgentId"
> &
  Partial<
    Pick<
      SessionTeamStateOutput,
      "workspaceId" | "roleSource" | "explicitTeamEnabled"
    >
  >;

function isInvalidSwarmScopeKind(
  kind: SessionTeamStateOutput["sessionKind"] | undefined,
): boolean {
  return (
    kind === "conflict" || kind === "background" || kind === "unmanaged-child"
  );
}

function isQualifiedSwarmCommanderRecord(record: WorkspaceTeamAgent): boolean {
  if (isInvalidSwarmScopeKind(record.sessionKind)) return false;
  if (record.sessionKind === "team-member") return false;
  if (
    record.sessionKind === "root-commander" ||
    record.sessionKind === "nested-commander"
  ) {
    return true;
  }
  return record.isCommander === true;
}

function isQualifiedSwarmCommanderSession(
  session: SwarmRootSessionSnapshot,
): boolean {
  if (isInvalidSwarmScopeKind(session.sessionKind)) return false;
  if (session.sessionKind === "team-member") return false;
  if (session.explicitTeamEnabled === false) return false;
  if (
    session.sessionKind === "root-commander" ||
    session.sessionKind === "nested-commander"
  ) {
    return true;
  }
  return session.isCommander === true;
}

/**
 * Resolves the authoritative Swarm root commander ID and its owning `workspaceId`
 * matching `shared/swarm-scope.ts` semantics:
 * - Stops at the first qualified commander boundary (`root-commander` OR
 *   `nested-commander`); NEVER pierces through a `nested-commander` to an outer
 *   commander.
 * - Rejects `conflict`, `background`, `unmanaged-child`, title-only roles,
 *   cycles, and depth overflow (> 2 hops).
 * - Returns the resolved Root Commander's own `workspaceId` (not a cross-worktree
 *   Worker's workspaceId) when known.
 */
export function resolveSwarmRootTarget(input: {
  readonly agentId?: Str | null;
  readonly sessionState?: SwarmRootSessionSnapshot | null;
  readonly ancestorSessions?: readonly SwarmRootSessionSnapshot[];
  readonly workspaceState?: Pick<
    WorkspaceTeamStateOutput,
    "activeCommanderId" | "agents"
  > &
    Partial<Pick<WorkspaceTeamStateOutput, "workspaceId">> | null;
}): SwarmRootTarget | null {
  const agents = input.workspaceState?.agents ?? [];
  const byId = new Map<Str, WorkspaceTeamAgent>();
  for (const agent of agents) {
    byId.set(agent.agentId, agent);
  }

  const sessionById = new Map<Str, SwarmRootSessionSnapshot>();
  if (input.sessionState?.agentId?.trim()) {
    sessionById.set(input.sessionState.agentId.trim(), input.sessionState);
  }
  for (const extra of input.ancestorSessions ?? []) {
    if (extra.agentId?.trim()) {
      sessionById.set(extra.agentId.trim(), extra);
    }
  }

  const resolveWorkspaceForRoot = (rootId: Str): Str | null => {
    const sess = sessionById.get(rootId);
    const sessWs = sess?.workspaceId?.trim();
    if (sessWs) return sessWs;

    const rec = byId.get(rootId);
    const recWs = rec?.agentWorkspaceId?.trim();
    if (recWs) return recWs;

    if (rec && !rec.isExternalWorktree) {
      const wsId = input.workspaceState?.workspaceId?.trim();
      if (wsId) return wsId;
    }
    return null;
  };

  const resolveFromChain = (
    startId: Str,
  ): { readonly status: "resolved"; readonly target: SwarmRootTarget } | { readonly status: "rejected" } | { readonly status: "unknown" } => {
    const visited = new Set<Str>();
    let cursor: Str | null = startId.trim() || null;
    for (let depth = 0; depth <= 2 && cursor; depth += 1) {
      if (visited.has(cursor)) {
        return { status: "rejected" };
      }
      visited.add(cursor);

      const sess = sessionById.get(cursor);
      const rec = byId.get(cursor);
      if (!sess && !rec) {
        return { status: "unknown" };
      }

      // Match server `shared/swarm-scope.ts` membership checks.
      if (
        (sess &&
          (isInvalidSwarmScopeKind(sess.sessionKind) ||
            sess.roleSource === "title" ||
            sess.explicitTeamEnabled === false)) ||
        (rec && (isInvalidSwarmScopeKind(rec.sessionKind) || rec.background))
      ) {
        return { status: "rejected" };
      }

      // Stop immediately at ANY qualified commander boundary, including
      // independent `nested-commander` roots (never pierce through to outer).
      if (
        (sess && isQualifiedSwarmCommanderSession(sess)) ||
        (rec && isQualifiedSwarmCommanderRecord(rec))
      ) {
        return {
          status: "resolved",
          target: {
            rootCommanderId: cursor,
            workspaceId: resolveWorkspaceForRoot(cursor),
          },
        };
      }

      // Bound Swarm member with server-supplied authoritative root.
      const explicitRoot = rec?.swarmRootCommanderId?.trim();
      if (explicitRoot) {
        return {
          status: "resolved",
          target: {
            rootCommanderId: explicitRoot,
            workspaceId: resolveWorkspaceForRoot(explicitRoot),
          },
        };
      }

      const parentId =
        sess?.parentAgentId?.trim() || rec?.parentAgentId?.trim() || null;
      if (!parentId) {
        return { status: "rejected" };
      }
      cursor = parentId;
    }

    // Exceeded max Swarm depth (0..2) without reaching a commander.
    return { status: "rejected" };
  };

  const targetAgentId =
    input.agentId?.trim() || input.sessionState?.agentId?.trim() || "";

  if (targetAgentId) {
    const outcome = resolveFromChain(targetAgentId);
    if (outcome.status === "resolved") {
      return outcome.target;
    }
    if (outcome.status === "rejected") {
      return null;
    }
  }

  const activeCommanderId = input.workspaceState?.activeCommanderId?.trim();
  if (activeCommanderId) {
    const activeOutcome = resolveFromChain(activeCommanderId);
    if (activeOutcome.status === "resolved") {
      return activeOutcome.target;
    }
    if (activeOutcome.status === "unknown" && !byId.has(activeCommanderId)) {
      return {
        rootCommanderId: activeCommanderId,
        workspaceId: input.workspaceState?.workspaceId?.trim() || null,
      };
    }
  }

  if (agents.length > 0) {
    const distinctRoots = new Set<Str>();
    for (const agent of agents) {
      const root = agent.swarmRootCommanderId?.trim();
      if (root) {
        distinctRoots.add(root);
      }
    }
    if (distinctRoots.size === 1) {
      const onlyRoot = [...distinctRoots][0]!;
      return {
        rootCommanderId: onlyRoot,
        workspaceId: resolveWorkspaceForRoot(onlyRoot),
      };
    }

    const commanders = agents.filter((agent) =>
      isQualifiedSwarmCommanderRecord(agent),
    );
    if (commanders.length === 1 && commanders[0]) {
      const onlyCommander = commanders[0].agentId;
      return {
        rootCommanderId: onlyCommander,
        workspaceId: resolveWorkspaceForRoot(onlyCommander),
      };
    }
  }

  return null;
}

/**
 * Resolves the authoritative Swarm root commander ID for a given agent session
 * or workspace team state. Never returns a Lead/Worker's own `agentId` as the
 * root commander when it belongs to a parent/root commander or cannot be
 * verified as a root, and never pierces past a `nested-commander` boundary.
 */
export function resolveSwarmRootCommanderId(input: {
  readonly agentId?: Str | null;
  readonly sessionState?: SwarmRootSessionSnapshot | null;
  readonly ancestorSessions?: readonly SwarmRootSessionSnapshot[];
  readonly workspaceState?: Pick<
    WorkspaceTeamStateOutput,
    "activeCommanderId" | "agents"
  > &
    Partial<Pick<WorkspaceTeamStateOutput, "workspaceId">> | null;
}): Str | null {
  return resolveSwarmRootTarget(input)?.rootCommanderId ?? null;
}

export type TeamCommandErrorCode =
  | "invalid-args"
  | "preset-not-found"
  | "prune-requires-commander"
  | "reset-requires-commander"
  | "member-cannot-switch"
  | "conflict-cannot-switch"
  | "unmanaged-child-confirm-required"
  | "unsupported-session"
  | "global-disabled";

export type TeamSlashExecutionPlan =
  | { readonly kind: "open-panel" }
  | { readonly kind: "open-dashboard" }
  | { readonly kind: "open-settings" }
  | { readonly kind: "prune"; readonly commanderId: Str }
  | { readonly kind: "reset-overrides"; readonly agentId: Str }
  | { readonly kind: "set-mode"; readonly input: SetSessionTeamModeInput }
  | {
      readonly kind: "error";
      readonly code: TeamCommandErrorCode;
      readonly raw?: Str;
      readonly presetId?: Str;
      readonly conflictReason?: SessionTeamStateOutput["conflictReason"];
    };

export function planTeamSlashExecution(
  parsed: ParsedTeamSlashCommand,
  sessionState: Pick<
    SessionTeamStateOutput,
    | "agentId"
    | "sessionKind"
    | "isCommander"
    | "globalEnabled"
    | "activePresetId"
    | "conflictReason"
  >,
  presets: readonly Pick<TeamPreset, "id">[],
): TeamSlashExecutionPlan {
  if (parsed.kind === "panel") return { kind: "open-panel" };
  if (parsed.kind === "dashboard") return { kind: "open-dashboard" };
  if (parsed.kind === "settings") return { kind: "open-settings" };
  if (parsed.kind === "invalid") {
    return { kind: "error", code: "invalid-args", raw: parsed.raw };
  }

  if (parsed.kind === "prune") {
    if (!sessionState.isCommander) {
      return { kind: "error", code: "prune-requires-commander" };
    }
    return { kind: "prune", commanderId: sessionState.agentId };
  }

  if (parsed.kind === "reset-overrides") {
    if (!sessionState.isCommander) {
      return { kind: "error", code: "reset-requires-commander" };
    }
    return { kind: "reset-overrides", agentId: sessionState.agentId };
  }

  if (!sessionState.globalEnabled) {
    return { kind: "error", code: "global-disabled" };
  }

  if (sessionState.sessionKind === "team-member") {
    return { kind: "error", code: "member-cannot-switch" };
  }
  if (sessionState.sessionKind === "conflict") {
    return {
      kind: "error",
      code: "conflict-cannot-switch",
      conflictReason: sessionState.conflictReason,
    };
  }
  if (sessionState.sessionKind === "background") {
    return { kind: "error", code: "unsupported-session" };
  }

  if (parsed.kind === "preset") {
    const matched = presets.find(
      (item) => item.id.toLowerCase() === parsed.presetId.toLowerCase(),
    );
    if (!matched) {
      return {
        kind: "error",
        code: "preset-not-found",
        presetId: parsed.presetId,
      };
    }
    if (sessionState.sessionKind === "unmanaged-child") {
      return {
        kind: "set-mode",
        input: {
          agentId: sessionState.agentId,
          action: "enable_nested_commander",
          presetId: matched.id,
        },
      };
    }
    return {
      kind: "set-mode",
      input: {
        agentId: sessionState.agentId,
        action: "preset",
        presetId: matched.id,
      },
    };
  }

  if (sessionState.sessionKind === "unmanaged-child") {
    if (parsed.kind === "on") {
      return {
        kind: "set-mode",
        input: {
          agentId: sessionState.agentId,
          action: "enable_nested_commander",
        },
      };
    }
    return { kind: "error", code: "unmanaged-child-confirm-required" };
  }

  if (parsed.kind === "on") {
    return {
      kind: "set-mode",
      input: {
        agentId: sessionState.agentId,
        action: "preset",
        presetId: sessionState.activePresetId,
      },
    };
  }
  if (parsed.kind === "off") {
    return {
      kind: "set-mode",
      input: { agentId: sessionState.agentId, action: "off" },
    };
  }
  return {
    kind: "set-mode",
    input: { agentId: sessionState.agentId, action: "auto" },
  };
}

export type ToggleSessionTeamModePlan =
  | { readonly kind: "set-mode"; readonly input: SetSessionTeamModeInput }
  | {
      readonly kind: "error";
      readonly code:
        | "global-disabled"
        | "member-cannot-switch"
        | "conflict-cannot-switch"
        | "unmanaged-child-confirm-required"
        | "unsupported-session";
      readonly conflictReason?: SessionTeamStateOutput["conflictReason"];
    };

export function planToggleSessionTeamMode(
  sessionState: Pick<
    SessionTeamStateOutput,
    | "agentId"
    | "sessionKind"
    | "isCommander"
    | "globalEnabled"
    | "effectiveEnabled"
    | "activePresetId"
    | "conflictReason"
  >,
): ToggleSessionTeamModePlan {
  if (!sessionState.globalEnabled) {
    return { kind: "error", code: "global-disabled" };
  }
  if (sessionState.sessionKind === "team-member") {
    return { kind: "error", code: "member-cannot-switch" };
  }
  if (sessionState.sessionKind === "conflict") {
    return {
      kind: "error",
      code: "conflict-cannot-switch",
      conflictReason: sessionState.conflictReason,
    };
  }
  if (sessionState.sessionKind === "unmanaged-child") {
    return { kind: "error", code: "unmanaged-child-confirm-required" };
  }
  if (!sessionState.isCommander) {
    return { kind: "error", code: "unsupported-session" };
  }
  if (sessionState.effectiveEnabled) {
    return {
      kind: "set-mode",
      input: { agentId: sessionState.agentId, action: "off" },
    };
  }
  return {
    kind: "set-mode",
    input: {
      agentId: sessionState.agentId,
      action: "preset",
      presetId: sessionState.activePresetId,
    },
  };
}

export function formatWorktreeShortPath(
  cwd: Str | null | undefined,
  fallbackId?: Str | null,
): Str | null {
  const trimmedCwd = cwd?.trim() ?? "";
  if (trimmedCwd) {
    const normalized = trimmedCwd.replace(/\\/g, "/");
    const stripped = normalized.replace(/\/+$/, "");
    if (!stripped) return "/";
    const segments = stripped.split("/").filter(Boolean);
    const tail = segments[segments.length - 1];
    if (tail) return tail;
  }
  const trimmedFallback = fallbackId?.trim() ?? "";
  return trimmedFallback || null;
}

export type ArchiveStaleToastOutcome =
  | {
      readonly variant: "error";
      readonly kind: "partial" | "failed";
      readonly archivedCount: number;
      readonly failedCount: number;
      readonly error: Str | null;
    }
  | {
      readonly variant: "success";
      readonly kind: "archived";
      readonly archivedCount: number;
      readonly keptWarmCount: number;
      readonly skippedBusyCount: number;
      readonly skippedWorktreeCount: number;
    }
  | {
      readonly variant: "info";
      readonly kind: "none";
      readonly keptWarmCount: number;
      readonly skippedBusyCount: number;
      readonly skippedWorktreeCount: number;
    };

export function classifyArchiveStaleOutcome(
  result: ArchiveStaleSubagentsOutput,
): ArchiveStaleToastOutcome {
  if (!result.ok || result.failedCount > 0) {
    return {
      variant: "error",
      kind: result.failedCount > 0 ? "partial" : "failed",
      archivedCount: result.archivedCount,
      failedCount: result.failedCount,
      error: result.error,
    };
  }
  if (result.archivedCount > 0) {
    return {
      variant: "success",
      kind: "archived",
      archivedCount: result.archivedCount,
      keptWarmCount: result.keptWarmCount,
      skippedBusyCount: result.skippedBusyCount,
      skippedWorktreeCount: result.skippedWorktreeCount,
    };
  }
  return {
    variant: "info",
    kind: "none",
    keptWarmCount: result.keptWarmCount,
    skippedBusyCount: result.skippedBusyCount,
    skippedWorktreeCount: result.skippedWorktreeCount,
  };
}

function isDirectTeamMemberOfCommander(
  agent: WorkspaceTeamAgent,
  commanderId: Str,
): Bool {
  if (agent.background || !isBusyAgentStatus(agent.status)) return false;
  if (agent.parentAgentId?.trim() !== commanderId) return false;
  if (agent.messageQueue === undefined) return false;
  if (agent.sessionKind !== undefined) {
    return agent.sessionKind === "team-member";
  }
  return !agent.isCommander && Boolean(agent.roleId?.trim());
}

export function hasEligibleBusyQueueMembers(
  state:
    | {
        readonly activeCommanderId?: Str | null;
        readonly agents: readonly WorkspaceTeamAgent[];
      }
    | null
    | undefined,
  explicitAgentId?: Str | null,
): Bool {
  if (!state || !Array.isArray(state.agents) || state.agents.length === 0) {
    return false;
  }

  const trimmedExplicit = explicitAgentId?.trim() || "";
  let targetCommanderId: Str | null = null;

  if (trimmedExplicit) {
    const explicitRecord = state.agents.find(
      (agent) => agent.agentId === trimmedExplicit,
    );
    if (
      !explicitRecord ||
      explicitRecord.background ||
      explicitRecord.status === "closed" ||
      !isCommanderWorkspaceAgent(explicitRecord)
    ) {
      return false;
    }
    targetCommanderId = explicitRecord.agentId;
  } else {
    const activeCommander = state.activeCommanderId?.trim() || "";
    if (!activeCommander) {
      return false;
    }
    const activeRecord = state.agents.find(
      (agent) => agent.agentId === activeCommander,
    );
    if (
      activeRecord &&
      (activeRecord.background ||
        activeRecord.status === "closed" ||
        !isCommanderWorkspaceAgent(activeRecord))
    ) {
      return false;
    }
    targetCommanderId = activeCommander;
  }

  const resolvedCommanderId = targetCommanderId;
  if (!resolvedCommanderId) return false;
  return state.agents.some((agent) =>
    isDirectTeamMemberOfCommander(agent, resolvedCommanderId),
  );
}

/** What the app itself knows about a session at any moment. */
export interface LivePanelAgent {
  readonly status: Str;
  readonly title: Str | null;
  readonly modeId: Str | null;
  readonly updatedAt: Str;
}

/** `useAgents` hands out live values only through its group keys. */
export function buildLivePanelAgentKey(agent: {
  readonly id: Str;
  readonly status: Str;
  readonly title?: Str | null;
  readonly currentModeId?: Str | null;
  readonly updatedAt: Str;
}): Str {
  return JSON.stringify([
    agent.id,
    agent.status,
    agent.title ?? null,
    agent.currentModeId ?? null,
    // The time of a busy session moves with every message. The end of its minute also
    // sorts it among the latest ones, and changes far less often.
    isBusyAgentStatus(agent.status)
      ? `${agent.updatedAt.slice(0, 16)}:59.999Z`
      : agent.updatedAt,
  ]);
}

export function readLivePanelAgents(
  keys: readonly Str[],
): ReadonlyMap<Str, LivePanelAgent> {
  return new Map(
    keys.map((key) => {
      const [id, status, title, modeId, updatedAt] = JSON.parse(key) as [
        Str,
        Str,
        Str | null,
        Str | null,
        Str,
      ];
      return [id, { status, title, modeId, updatedAt }] as const;
    }),
  );
}

/** Whether the app knows every open session of a state from a host that supports this. */
export function canRefreshPanelLive(
  state: WorkspaceTeamStateOutput | null,
  liveAgents: ReadonlyMap<Str, LivePanelAgent>,
): Bool {
  return Boolean(
    state?.liveRefresh &&
      state.agents.every(
        ({ agentId, background, status }) =>
          background || status === "closed" || liveAgents.has(agentId),
      ),
  );
}

/** The same check as `safeSessionTitle` on the server. */
function isSafeSwarmTitle(title: Str | null): Bool {
  if (title === null) return false;
  const line = sanitizeSwarmReadableMessage(title, title.length)
    .replace(/\s+/gu, " ")
    .trim();
  return (
    line !== "" &&
    line !== "[REDACTED]" &&
    !detectSensitiveSwarmSecret(line) &&
    sanitizeSwarmText(line, 160).trimEnd() !== ""
  );
}

/**
 * The workspace state as the host would report it now, from what the app knows about its
 * sessions and from the board in `state`. Follows `handleWorkspaceTeamState` on the server.
 */
export function composeLivePanelState(
  state: WorkspaceTeamStateOutput,
  liveAgents: ReadonlyMap<Str, LivePanelAgent>,
  agentId?: Str | null,
): WorkspaceTeamStateOutput {
  const { liveRefresh, swarmBoard } = state;
  if (!liveRefresh) return state;
  const tasksById = new Map(
    swarmBoard?.tasks.map((task) => [task.taskId, task]),
  );
  let hasStatusChanged = false;
  const agents = state.agents.map((row) => {
    const next = { ...row };
    const live = liveAgents.get(row.agentId);
    if (live) {
      hasStatusChanged ||= live.status !== row.status;
      next.status = live.status;
      next.title =
        swarmBoard && !isSafeSwarmTitle(live.title) ? null : live.title;
      next.modeId = live.modeId;
      // A read of the waiting messages also brings the exact time of a busy member.
      if (!isBusyAgentStatus(live.status) || row.messageQueue === undefined) {
        next.updatedAt = live.updatedAt;
      }
    }
    const task =
      row.swarmRunId && row.swarmRunId === swarmBoard?.runId
        ? tasksById.get(row.swarmTaskId ?? "")
        : undefined;
    if (task) {
      next.swarmWaitingOn = task.waitingOn;
      next.swarmWorktreeBranch = task.branchName;
    }
    if (!isBusyAgentStatus(next.status)) delete next.messageQueue;
    return next;
  });
  const next = { ...state, agents };
  // The board has the latest count, also of who is about to wake up. Without a board, the
  // slots that the host counted stay right until a session starts or stops.
  return swarmBoard || hasStatusChanged
    ? { ...next, ...countPanelSlots(next, agentId) }
    : next;
}

/** Counts the slots again. Nothing to add for a session that does not lead a team. */
function countPanelSlots(
  { agents, liveRefresh, resolvedMembers, ...state }: WorkspaceTeamStateOutput,
  agentId?: Str | null,
): Partial<
  Pick<WorkspaceTeamStateOutput, "swarmCapacity" | "resolvedMembers">
> {
  const commanderId = agentId?.trim() || state.activeCommanderId;
  const authoritative = state.swarmBoard?.authoritativeCapacity;
  const isCounted =
    authoritative ||
    state.swarmCapacity?.capacityKnown ||
    resolvedMembers.some((member) => member.runningCount !== undefined);
  if (!liveRefresh || !commanderId || !isCounted) return {};

  const { totalCap, undispatchableMemberIds } = liveRefresh;
  const children = agents.filter(
    (agent) =>
      agent.parentAgentId === commanderId && isCommanderSwarmPoolChild(agent),
  );
  const busyCount = children.filter(({ status }) =>
    isBusyAgentStatus(status),
  ).length;
  const cap = totalCap ?? Infinity;
  const freeSlots = Math.max(0, cap - busyCount);
  const countsByRole = computeRoleSlotCounts(agents, commanderId);
  return {
    swarmCapacity: authoritative
      ? summarizeAuthoritativeCapacity(authoritative)
      : computeSwarmCapacitySummary(children, totalCap),
    resolvedMembers: resolvedMembers.map((member) => {
      const roleKey = member.roleId.toLowerCase();
      const role = authoritative?.byRole[roleKey];
      const counts = countsByRole[roleKey];
      const runningCount = role?.running ?? counts?.runningCount ?? 0;
      const roleSlots = Math.max(
        0,
        Math.min(member.maxConcurrency, cap) - runningCount,
      );
      return {
        ...member,
        runningCount,
        idleCount: counts?.idleCount ?? 0,
        availableSlots: undispatchableMemberIds.includes(member.memberId)
          ? 0
          : (role?.available ?? Math.min(roleSlots, freeSlots)),
      };
    }),
  };
}

function summarizeAuthoritativeCapacity(
  capacity: SwarmAuthoritativeCapacity,
): SwarmCapacitySummary | undefined {
  if (!capacity.totalCap) return undefined;
  return {
    totalCap: capacity.totalCap,
    totalRunning: capacity.totalRunning,
    totalIdle: capacity.totalStandby,
    totalAvailableSlots: capacity.totalAvailableSlots,
    capacityKnown: capacity.capacityKnown,
    reservedCount: capacity.totalReserved,
    pendingWakeupCount: capacity.totalPendingWakeup,
    authoritative: true,
  };
}

/**
 * Takes over from `team.member_queues` the waiting messages of a commander's members, and
 * who in the run is about to wake up.
 */
export function applyMemberQueues(
  state: WorkspaceTeamStateOutput,
  commanderId: Str,
  { members, pendingWakeupAgentIds }: MemberQueuesOutput,
): WorkspaceTeamStateOutput {
  const membersById = new Map(members.map((member) => [member.agentId, member]));
  return {
    ...state,
    agents: state.agents.map((previous) => {
      const row = { ...previous };
      // The host only says this of a session with a ticket of the run.
      if (pendingWakeupAgentIds && row.swarmPendingWakeup !== undefined) {
        row.swarmPendingWakeup = pendingWakeupAgentIds.includes(row.agentId);
      }
      if (row.parentAgentId !== commanderId) return row;
      delete row.messageQueue;
      const member = membersById.get(row.agentId);
      if (!member) return row;
      const { updatedAt, messageQueue } = member;
      return {
        ...row,
        updatedAt,
        ...(messageQueue !== undefined && { messageQueue }),
      };
    }),
  };
}
