import {
  LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, SCHEDULE_ID_LABEL, SCHEDULE_RUN_LABEL,
  applySessionMemberOverridesToPreset, filterActiveSessionMemberOverrides, normalizeDirectoryPath, parseSessionMemberOverrides,
  type SessionMemberOverridesMap, type TeamMember, type TeamPreset, type TeamSettingsValues, type WorkspaceOverride,
} from "./settings.ts";

export { normalizeDirectoryPath } from "./settings.ts";

export type EffectiveDecisionSource =
  | "agent-metadata"
  | "scheduled-agent"
  | "workspace-override"
  | "excluded-directory"
  | "global-default";

export interface EffectiveTeamConfig {
  enabled: boolean;
  source: EffectiveDecisionSource;
  preset: TeamPreset;
  basePreset: TeamPreset;
  presetId: string;
  excludedByDirectory: string | null;
  sessionMemberOverrides: SessionMemberOverridesMap;
}

interface WorkspaceContext {
  workspaceId?: string | null;
  cwd?: string | null;
  homeDir?: string;
}

interface AgentContext {
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}

export function findMatchingExcludedDirectory(
  cwd: string | null | undefined,
  excludedDirectories: readonly string[],
  homeDir?: string,
): string | null {
  const normalizedCwd = cwd ? normalizeDirectoryPath(cwd, homeDir) : "";
  if (!normalizedCwd) return null;
  return excludedDirectories.find((rule) => {
    const path = normalizeDirectoryPath(rule, homeDir);
    return path && (normalizedCwd === path || normalizedCwd.startsWith(path === "/" ? path : `${path}/`));
  }) ?? null;
}

export function readLabelValue(labels: AgentContext["labels"], key: string): string | null {
  if (!labels) return null;
  const exact = labels[key];
  const exactValue = typeof exact === "string" ? exact.trim() : "";
  if (exactValue) return exactValue;

  // Some lazy MCP hosts persist the quoting around dotted label keys.
  for (const [label, value] of Object.entries(labels)) {
    if (typeof value !== "string") continue;
    let normalized = label.trim();
    while (normalized.length >= 2) {
      const quote = normalized[0];
      if ((quote !== '"' && quote !== "'") || normalized[normalized.length - 1] !== quote) break;
      normalized = normalized.slice(1, -1);
    }
    if (normalized !== key) continue;
    const trimmedValue = value.trim();
    if (trimmedValue) return trimmedValue;
  }
  return null;
}

export function isSubagentLabels(labels: AgentContext["labels"]): boolean {
  return Boolean(readLabelValue(labels, PARENT_AGENT_ID_LABEL));
}

export function isScheduledAgentLabels(labels: AgentContext["labels"]): boolean {
  return Boolean(readLabelValue(labels, SCHEDULE_ID_LABEL) || readLabelValue(labels, SCHEDULE_RUN_LABEL));
}

export function extractRoleIdFromTitle(title: string | null | undefined): string | null {
  return title?.match(/^\s*\[([a-z0-9][a-z0-9_-]*)(?:[\s#/|:][^\]]*)?\]/i)?.[1].toLowerCase() ?? null;
}

export function resolveSubagentRoleId({
  labels, metadata, title,
}: AgentContext & { title?: string | null }): string | null {
  const role = readLabelValue(labels, LABEL_KEYS.role);
  const metadataRole = metadata?.[METADATA_KEYS.roleId];
  if (role) return role.toLowerCase();
  if (typeof metadataRole === "string" && metadataRole.trim()) return metadataRole.trim().toLowerCase();
  return extractRoleIdFromTitle(title);
}

export function resolveWorkspaceOverride(
  settings: TeamSettingsValues,
  { workspaceId, cwd, homeDir }: WorkspaceContext,
): WorkspaceOverride | null {
  const overrides = settings.workspaceOverrides;
  if (workspaceId && Object.prototype.hasOwnProperty.call(overrides, workspaceId)) return overrides[workspaceId];
  const path = cwd && normalizeDirectoryPath(cwd, homeDir);
  if (!path) return null;
  return Object.entries(overrides).find(([key]) => normalizeDirectoryPath(key, homeDir) === path)?.[1] ?? null;
}

export function resolveEffectiveTeamConfig({
  settings, workspaceId, cwd, metadata, labels, homeDir,
}: WorkspaceContext & AgentContext & { settings: TeamSettingsValues }): EffectiveTeamConfig {
  const override = resolveWorkspaceOverride(settings, { workspaceId, cwd, homeDir });
  const excludedByDirectory = findMatchingExcludedDirectory(cwd, settings.excludedDirectories, homeDir);
  const presetIds = [metadata?.[METADATA_KEYS.presetId], readLabelValue(labels, LABEL_KEYS.preset), override?.presetId, settings.defaultPresetId];
  const basePreset = presetIds
    .map((id) => typeof id === "string" ? settings.presets.find((item) => item.id === id.trim()) : undefined)
    .find((item) => item !== undefined) ?? settings.presets[0];
  const { active: sessionMemberOverrides } = filterActiveSessionMemberOverrides(basePreset, parseSessionMemberOverrides(metadata));
  const preset = applySessionMemberOverridesToPreset(basePreset, sessionMemberOverrides);
  const selection = { preset, basePreset, presetId: preset.id, excludedByDirectory, sessionMemberOverrides };

  if (!settings.enabled) return { ...selection, enabled: false, source: "global-default" };

  const metadataEnabled = metadata?.[METADATA_KEYS.teamEnabled];
  if (typeof metadataEnabled === "boolean") return { ...selection, enabled: metadataEnabled, source: "agent-metadata" };
  if (isScheduledAgentLabels(labels)) return { ...selection, enabled: false, source: "scheduled-agent" };
  if (typeof override?.enabled === "boolean") return { ...selection, enabled: override.enabled, source: "workspace-override" };
  if (excludedByDirectory !== null) return { ...selection, enabled: false, source: "excluded-directory" };
  return { ...selection, enabled: settings.enabled && settings.autoApplyToNewTopLevelAgents, source: "global-default" };
}

export function findMemberByRole(
  settings: TeamSettingsValues,
  roleId: string,
  preferredPreset?: string | TeamPreset | null,
): { preset: TeamPreset; member: TeamMember } | null {
  const role = roleId.trim().toLowerCase();
  const ordered = new Set([
    typeof preferredPreset === "string"
      ? settings.presets.find((preset) => preset.id === preferredPreset)
      : preferredPreset,
    settings.presets.find((preset) => preset.id === settings.defaultPresetId),
    ...settings.presets,
  ]);
  for (const preset of ordered) {
    const member = preset?.members.find((item) => item.roleId.toLowerCase() === role);
    if (preset && member) return { preset, member };
  }
  return null;
}
