import {
  LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, SESSION_KIND_COMMANDER,
  applySessionMemberOverridesToPreset, filterActiveSessionMemberOverrides, normalizeDirectoryPath, parseSessionMemberOverrides,
  type SessionMemberOverridesMap, type TeamMember, type TeamPreset, type TeamSettingsValues, type WorkspaceOverride,
} from "./settings.ts";

export { normalizeDirectoryPath } from "./settings.ts";

export type EffectiveDecisionSource =
  | "agent-metadata"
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
  background?: boolean;
  parentAgentId?: string | null;
  title?: string | null;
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

// Some lazy MCP hosts persist the quoting around dotted keys in either map.
export function normalizeLabelKey(raw: string): string {
  let key = raw.trim();
  while (key.length >= 2 && (key[0] === '"' || key[0] === "'") && key.at(-1) === key[0]) {
    key = key.slice(1, -1);
  }
  return key;
}

function readMetadataValue<T>(
  source: AgentContext["metadata"], key: string, accepts: (value: unknown) => value is T,
): T | null {
  if (!source) return null;
  const exact = source[key];
  if (accepts(exact)) return exact;
  for (const [raw, value] of Object.entries(source)) {
    if (normalizeLabelKey(raw) === key && accepts(value)) return value;
  }
  return null;
}

export function readLabelValue(labels: AgentContext["metadata"], key: string): string | null {
  const value = readMetadataValue(labels, key, (item): item is string => typeof item === "string" && !!item.trim());
  return value?.trim() ?? null;
}

export function readTeamEnabled(metadata: AgentContext["metadata"]) {
  return readMetadataValue(metadata, METADATA_KEYS.teamEnabled, value => typeof value === "boolean");
}

export function isSubagentLabels(labels: AgentContext["labels"]): boolean {
  return Boolean(readLabelValue(labels, PARENT_AGENT_ID_LABEL));
}

const PASEO_SKILL_PREFIXES = new Set(["handoff", "committee"]);

export function extractSessionTitlePrefix(title: string | null | undefined): string | null {
  return title?.match(/^\s*\[([a-z0-9][a-z0-9_-]*)(?:[\s#/|:][^\]]*)?\]/i)?.[1].toLowerCase() ?? null;
}

export function extractRoleIdFromTitle(title: string | null | undefined): string | null {
  const prefix = extractSessionTitlePrefix(title);
  return prefix && PASEO_SKILL_PREFIXES.has(prefix) ? null : prefix;
}

export interface SessionIdentity {
  kind: "root-commander" | "nested-commander" | "team-member" | "unmanaged-child" | "conflict" | "background";
  isCommander: boolean;
  isNestedCommander: boolean;
  parentAgentId: string | null;
  parentServerId: string | null;
  roleId: string | null;
  roleSource: "label" | "metadata" | "title" | null;
  commanderSource: "top-level" | "label" | "metadata" | null;
  conflictReason: "parent-mismatch" | "role-and-commander-conflict" | null;
  protectedFromParentArchive: boolean;
}

function normalizedString(value: unknown) {
  return typeof value === "string" ? value.trim().toLowerCase() || null : null;
}

function roleSignal({ labels, metadata, title }: AgentContext): Pick<SessionIdentity, "roleId" | "roleSource"> {
  const label = normalizedString(readLabelValue(labels, LABEL_KEYS.role));
  if (label) return { roleId: label, roleSource: "label" };
  // The persisted metadata key is ".role". Prefer it when both spellings are present.
  const role = normalizedString(
    readLabelValue(metadata, METADATA_KEYS.roleId) ?? readLabelValue(metadata, "paseo-team-manager.roleId"),
  );
  if (role) return { roleId: role, roleSource: "metadata" };
  const roleId = extractRoleIdFromTitle(title);
  return { roleId, roleSource: roleId ? "title" : null };
}

export function resolveSubagentRoleId(context: AgentContext): string | null {
  return roleSignal(context).roleId;
}

export function explicitCommanderSource({ labels, metadata }: AgentContext) {
  if (normalizedString(readLabelValue(labels, LABEL_KEYS.kind)) === SESSION_KIND_COMMANDER) return "label";
  if (normalizedString(readLabelValue(metadata, METADATA_KEYS.kind)) === SESSION_KIND_COMMANDER) return "metadata";
  return null;
}

export function resolveSessionIdentity(context: AgentContext): SessionIdentity {
  const { labels, metadata } = context;
  const parent = context.parentAgentId?.trim();
  const labelParent = readLabelValue(labels, PARENT_AGENT_ID_LABEL);
  const parentAgentId = parent || labelParent;
  const parentServerId = readLabelValue(labels, "paseo.parent-server-id");
  const base = {
    parentAgentId, parentServerId, isCommander: false, isNestedCommander: false, roleId: null, roleSource: null,
    commanderSource: null, conflictReason: null, protectedFromParentArchive: true,
  };
  if (context.background) return { ...base, kind: "background" };
  if (parent && labelParent && parent !== labelParent) {
    return { ...base, kind: "conflict", conflictReason: "parent-mismatch" };
  }
  if (!parentAgentId) return { ...base, kind: "root-commander", isCommander: true, commanderSource: "top-level" };
  const role = roleSignal(context);
  const commanderSource = explicitCommanderSource(context);
  if (commanderSource && role.roleId) {
    return { ...base, ...role, commanderSource, kind: "conflict", conflictReason: "role-and-commander-conflict" };
  }
  if (commanderSource) {
    return { ...base, commanderSource, kind: "nested-commander", isCommander: true, isNestedCommander: true };
  }
  if (role.roleId) return { ...base, ...role, kind: "team-member", protectedFromParentArchive: false };
  const historical = readTeamEnabled(metadata) === true && !!readLabelValue(metadata, METADATA_KEYS.presetId);
  return { ...base, kind: "unmanaged-child", protectedFromParentArchive: historical };
}

// Paseo omits the parent server for same-host delegation. An explicit server
// requires a verified local match, even when the agent IDs are identical.
export function matchesParentAddress(
  identity: SessionIdentity, commanderId: string, localServerId: string | undefined,
): boolean {
  return identity.parentAgentId === commanderId &&
    (identity.parentServerId === null || identity.parentServerId === localServerId);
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

export function resolveEffectiveTeamConfig(context: WorkspaceContext & AgentContext & { settings: TeamSettingsValues }): EffectiveTeamConfig {
  const { settings, workspaceId, cwd, metadata, labels, homeDir } = context;
  const identity = resolveSessionIdentity(context);
  const override = resolveWorkspaceOverride(settings, { workspaceId, cwd, homeDir });
  const excludedByDirectory = findMatchingExcludedDirectory(cwd, settings.excludedDirectories, homeDir);
  const presetIds = [readLabelValue(metadata, METADATA_KEYS.presetId), readLabelValue(labels, LABEL_KEYS.preset),
    override?.presetId, settings.defaultPresetId];
  const basePreset = presetIds
    .map((id) => typeof id === "string" ? settings.presets.find((item) => item.id === id.trim()) : undefined)
    .find((item) => item !== undefined) ?? settings.presets[0];
  const { active: sessionMemberOverrides } = filterActiveSessionMemberOverrides(basePreset, parseSessionMemberOverrides(metadata));
  const preset = applySessionMemberOverridesToPreset(basePreset, sessionMemberOverrides);
  const selection = { preset, basePreset, presetId: preset.id, excludedByDirectory, sessionMemberOverrides };

  if (!settings.enabled || !identity.isCommander) return { ...selection, enabled: false, source: "global-default" };

  const metadataEnabled = readTeamEnabled(metadata);
  if (typeof metadataEnabled === "boolean") return { ...selection, enabled: metadataEnabled, source: "agent-metadata" };
  if (typeof override?.enabled === "boolean") return { ...selection, enabled: override.enabled, source: "workspace-override" };
  if (excludedByDirectory !== null) return { ...selection, enabled: false, source: "excluded-directory" };
  return { ...selection, enabled: identity.isNestedCommander || settings.autoApplyToNewTopLevelAgents, source: "global-default" };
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
