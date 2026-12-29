import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DEFAULT_SWARM_CROSS_PROVIDER_POLICY, type SwarmCrossProviderPolicy } from "../shared/swarm-mode.ts";

export interface SwarmCrossProviderOptions {
  crossProviderPolicy?: SwarmCrossProviderPolicy;
  /** Exact resolved targets. Approval narrows the live ceilings of both principals. */
  approvedProfiles?: readonly SwarmModeCapabilityProfile[];
}

const sandboxes = ["read-only", "workspace-write", "danger-full-access"] as const;
const approvals = ["untrusted", "on-request", "on-failure", "never"] as const;

export interface SwarmModeCapabilityProfile {
  readonly provider: string;
  readonly model: string;
  readonly modeId: string | null;
  readonly isUnattended?: boolean;
  readonly autoAccept?: boolean;
  readonly planOnly?: boolean;
  readonly sandboxMode?: typeof sandboxes[number];
  readonly approvalPolicy?: typeof approvals[number];
  readonly networkAccess?: boolean;
  readonly writableRoots: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly disallowedTools: readonly string[];
}

export interface SwarmModeEvidence {
  provider: string;
  model: string;
  modeId: string | null;
  isUnattended?: boolean;
  security: Readonly<Record<string, unknown>>;
}

const comparableKeys = new Set([
  "auto_accept", "plan_mode", "sandbox_mode", "approval_policy", "sandbox_workspace_write",
  "network_access", "allowedTools", "disallowedTools",
]);

function stringSet(value: unknown) {
  if (!Array.isArray(value) || !value.every(item => typeof item === "string" && item && item === item.trim())) return;
  return [...new Set<string>(value)].sort();
}

// Only named security controls with known semantics participate in cross-mode
// comparisons. Opaque tool policies and MCP grants require same-mode equality.
export function modeCapabilityProfile(evidence: SwarmModeEvidence): SwarmModeCapabilityProfile | undefined {
  const { provider, model, modeId, isUnattended, security } = evidence;
  if (!provider.trim() || !model.trim() || (modeId !== null && !modeId.trim()) ||
      Object.keys(security).some(key => !comparableKeys.has(key))) return;
  const { auto_accept: autoAccept, plan_mode: planOnly, sandbox_workspace_write: workspace } = security;
  const sandboxMode = sandboxes.find(mode => mode === security.sandbox_mode);
  const approvalPolicy = approvals.find(policy => policy === security.approval_policy);
  if (workspace !== undefined && (sandboxMode !== "workspace-write" || !workspace || typeof workspace !== "object" ||
      Array.isArray(workspace) || Object.keys(workspace).some(key => !["network_access", "writable_roots"].includes(key)))) return;
  const write = workspace as Record<string, unknown> | undefined;
  if (write?.network_access !== undefined && security.network_access !== undefined &&
      write.network_access !== security.network_access) return;
  const networkAccess = write?.network_access === undefined ? security.network_access : write.network_access;
  const writableRoots = write?.writable_roots === undefined ? [] : stringSet(write.writable_roots);
  const allowedTools = stringSet(security.allowedTools);
  const disallowedTools = security.disallowedTools === undefined ? [] : stringSet(security.disallowedTools);
  if (!writableRoots?.every(isAbsolute) || !disallowedTools || (security.allowedTools !== undefined && !allowedTools) ||
      (security.sandbox_mode !== undefined && !sandboxMode) ||
      (security.approval_policy !== undefined && !approvalPolicy) ||
      [isUnattended, autoAccept, planOnly, networkAccess].some(flag => flag !== undefined && typeof flag !== "boolean")) return;
  return {
    provider, model, modeId, isUnattended, writableRoots, disallowedTools,
    ...(allowedTools && { allowedTools }),
    ...(typeof autoAccept === "boolean" && { autoAccept }),
    ...(typeof planOnly === "boolean" && { planOnly }),
    ...(typeof networkAccess === "boolean" && { networkAccess }),
    ...(sandboxMode && { sandboxMode }),
    ...(approvalPolicy && { approvalPolicy }),
  };
}

export function isUnconfinedMode(profile: SwarmModeCapabilityProfile | undefined) {
  return profile?.isUnattended === true && profile.modeId !== null && profile.autoAccept !== false && !profile.planOnly &&
    (!profile.sandboxMode || profile.sandboxMode === "danger-full-access") &&
    (!profile.approvalPolicy || profile.approvalPolicy === "never") && profile.networkAccess === undefined &&
    !profile.allowedTools && !profile.disallowedTools.length && !profile.writableRoots.length;
}

function contains(all: readonly string[], required: readonly string[]) {
  return required.every(value => all.includes(value));
}

/** Check one principal. The caller intersects this decision for Root and Lead, including every default alias. */
export function compareModeCeilings(
  ceiling: SwarmModeCapabilityProfile, target: SwarmModeCapabilityProfile,
  { crossProviderPolicy = DEFAULT_SWARM_CROSS_PROVIDER_POLICY, approvedProfiles }: SwarmCrossProviderOptions = {},
): "within" | "exceeded" | "unverified" {
  if (ceiling.provider !== target.provider) {
    if (crossProviderPolicy === "same-provider") return "exceeded";
    if (crossProviderPolicy === "approved-profiles") {
      if (!target.modeId || target.isUnattended === undefined ||
          !approvedProfiles?.some(profile => isDeepStrictEqual(profile, target))) return "unverified";
    } else if (crossProviderPolicy !== "verified") return "unverified";
  }
  if (target.isUnattended && !ceiling.isUnattended) return "exceeded";
  // Older SDKs expose an affirmative unattended flag without a sandbox
  // profile. Preserve the narrow bridge only for drafts without new grants.
  if (isUnconfinedMode(ceiling) && !target.autoAccept && target.networkAccess === undefined &&
      !target.allowedTools && !target.disallowedTools.length && !target.writableRoots.length &&
      (!target.sandboxMode || target.sandboxMode === ceiling.sandboxMode) &&
      (!target.approvalPolicy || target.approvalPolicy === ceiling.approvalPolicy)) return "within";

  if (!ceiling.modeId || !target.modeId || !ceiling.sandboxMode || !target.sandboxMode ||
      !ceiling.approvalPolicy || !target.approvalPolicy || ceiling.isUnattended === undefined ||
      target.isUnattended === undefined || ceiling.networkAccess === undefined || target.networkAccess === undefined ||
      ceiling.planOnly === undefined || target.planOnly === undefined ||
      ceiling.autoAccept === undefined || target.autoAccept === undefined) return "unverified";

  if (sandboxes.indexOf(target.sandboxMode) > sandboxes.indexOf(ceiling.sandboxMode) ||
      (target.networkAccess && !ceiling.networkAccess) || (target.autoAccept && !ceiling.autoAccept) ||
      (ceiling.planOnly && !target.planOnly) || !contains(ceiling.writableRoots, target.writableRoots) ||
      !contains(target.disallowedTools, ceiling.disallowedTools) ||
      (ceiling.allowedTools && (!target.allowedTools || !contains(ceiling.allowedTools, target.allowedTools)))) {
    return "exceeded";
  }
  // on-request and on-failure grant different actions. Do not rank them.
  if (target.approvalPolicy === ceiling.approvalPolicy || ceiling.approvalPolicy === "never" ||
      target.approvalPolicy === "untrusted") return "within";
  if (target.approvalPolicy === "never" || ceiling.approvalPolicy === "untrusted") return "exceeded";
  return "unverified";
}
