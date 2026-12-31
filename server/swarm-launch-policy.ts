import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { findSelectableModel, hasConcreteProviderModel } from "../shared/catalog-defaults.ts";
import type { SessionCapabilitiesSummary } from "../shared/contracts.ts";
import { readLabelValue } from "../shared/policy.ts";
import { formatProviderModel, PARENT_AGENT_ID_LABEL, type MemberModelSpec } from "../shared/settings.ts";
import type { HostPaseoApi } from "./paseo-types.ts";
import {
  readSwarmHostCapabilities, type SwarmCapabilityFailureReason, type SwarmHostCapabilities,
} from "./swarm-host-capabilities.ts";
import {
  compareModeCeilings, isUnconfinedMode, modeCapabilityProfile,
  type SwarmCrossProviderOptions, type SwarmModeEvidence,
} from "./swarm-mode-ceiling.ts";
import { boundedRead } from "./swarm-scope.ts";

export const SWARM_LAUNCH_POLICY_VERSION = 2;

type AgentRef = ReturnType<HostPaseoApi["agents"]["ref"]>;
type Snapshot = NonNullable<Awaited<ReturnType<AgentRef["refresh"]>>>["agent"] & {
  parentAgentId?: string | null;
  parentServerId?: string | null;
  disabledTools?: readonly string[];
};
type Options = Record<string, unknown>;
type ToolCapabilities = Pick<SessionCapabilitiesSummary, "tools" | "disabledTools"> & {
  /** Independent, affirmative workspace.manage evidence for this session. */
  workspaceManage?: boolean;
};

export interface SwarmLaunchPolicyInput extends SwarmCrossProviderOptions {
  serverId: string;
  rootCommanderId: string;
  callerAgentId: string;
  callerWorkspaceId: string;
  /** Null only for preflight before provisioning. Re-evaluate with the actual destination before create. */
  targetWorkspaceId: string | null;
  targetCwd: string;
  member: MemberModelSpec;
  /** Preserve the preset before catalog fallback, pool selection and session overrides. */
  configured: MemberModelSpec & { additionalModels?: readonly MemberModelSpec[] };
  getAgentCapabilities(agentId: string): ToolCapabilities | undefined;
  signal?: AbortSignal;
  /** Absolute caller deadline, including the refresh and any pinned draft recheck. */
  deadlineMs?: number;
}

export interface SwarmLaunchConfig {
  readonly provider: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
  readonly options?: Readonly<Options>;
}

export interface SwarmLaunchApproval {
  readonly allowed: true;
  readonly launchConfig: SwarmLaunchConfig;
  readonly configDigest: string;
  readonly policyVersion: number;
  readonly effectiveModeId: string | null;
  readonly effectiveModeUnattended: boolean;
  readonly allowedDefaultModeIds: readonly string[];
  readonly effectiveOptions: Readonly<Options>;
  readonly targetWorkspaceId: string | null;
  readonly targetCwd: string;
  readonly parentAgentId: string;
  readonly serverId: string;
  readonly callerUnattended: boolean;
  readonly canCreateWorktree: boolean;
  readonly warnings: readonly string[];
}

interface Denial {
  allowed: false;
  code: "MODE_CEILING_EXCEEDED" | "MODE_CEILING_UNVERIFIED" | "MODE_REAPPROVAL_REQUIRED" |
    "TOOL_DISABLED" | "PROVIDER_UNAVAILABLE" | "CALLER_UNVERIFIED" | "LEAD_CEILING_EXCEEDED";
  reason: string;
  fallbackToManual: boolean;
  capabilityFailureReason?: SwarmCapabilityFailureReason;
}
export type SwarmLaunchDecision = SwarmLaunchApproval | Denial;

function deny(code: Denial["code"], reason: string): Denial {
  return { allowed: false, code, reason,
    fallbackToManual: code === "MODE_CEILING_UNVERIFIED" || code === "MODE_REAPPROVAL_REQUIRED" };
}

function unverified(reason: string) {
  return deny("MODE_CEILING_UNVERIFIED", reason);
}

function probeFailure(raw: SwarmHostCapabilities): Denial {
  const denied = raw.failureReason === "PROVIDER_UNAVAILABLE"
    ? deny("PROVIDER_UNAVAILABLE", "The selected provider is unavailable.")
    : unverified("The host could not verify the provider controls.");
  return { ...denied, capabilityFailureReason: raw.failureReason };
}

function canonical(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return "{" + entries.map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
  }
  if (!["string", "boolean", "number"].includes(typeof value) ||
      (typeof value === "number" && !Number.isFinite(value))) throw new TypeError("Invalid launch config");
  return JSON.stringify(value);
}

export function computeSwarmLaunchConfigDigest(
  launchConfig: SwarmLaunchConfig, targetWorkspaceId: string | null, policyVersion: number, targetCwd: string,
): string {
  return createHash("sha256").update(canonical({ launchConfig, targetWorkspaceId, policyVersion, targetCwd: resolve(targetCwd) })).digest("hex");
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function hasParent(agent: Snapshot, expectedId: string, serverId: string) {
  const parents = [agent.parentAgentId, readLabelValue(agent.labels, PARENT_AGENT_ID_LABEL),
    agent.metadata?.[PARENT_AGENT_ID_LABEL], agent.metadata?.parentAgentId].filter(id => id != null);
  const servers = [agent.parentServerId, readLabelValue(agent.labels, "paseo.parent-server-id"),
    agent.metadata?.["paseo.parent-server-id"], agent.metadata?.parentServerId];
  return parents.length > 0 && parents.every(id => id === expectedId) && servers.every(id => id == null || id === serverId);
}

function readyProvider(raw: SwarmHostCapabilities, provider: string) {
  const entries = raw.entries.filter(entry => entry.provider === provider);
  const [entry] = entries;
  if (entries.length !== 1 || entry.enabled === false || entry.status !== "ready") return;
  const modes = entry.modes ?? [];
  if (new Set(modes.map(mode => mode.id)).size !== modes.length) return;
  return entry;
}

// Inspect provider-resolved defaults as well as requested overrides. MCP grants
// and other sensitive options are checked for drift, never copied into a draft.
const securityKeys = new Set([
  "auto_accept", "approval_policy", "sandbox_mode", "sandbox_workspace_write", "plan_mode",
  "network_access", "web_search", "features", "mcp_servers", "mcpServers", "toolPolicy", "tool_policy", "permissions",
  "allowedTools", "disallowedTools", "disabledTools", "sandbox", "settings", "additionalDirectories", "extraArgs",
]);

function securityKey(key: string) {
  return securityKeys.has(key) || key.startsWith("mcp_");
}

function securityOptions(options: Options = {}, controls: Snapshot["controls"] = []): Options {
  const result: Options = {};
  for (const { key, defaultValue } of controls) {
    if (securityKey(key) && defaultValue !== undefined) result[key] = defaultValue;
  }
  for (const [key, value] of Object.entries(options)) {
    if (securityKey(key)) result[key] = value;
  }
  return result;
}

function validOptions(options: Options) {
  return ["auto_accept", "plan_mode", "network_access"].every(key => !Object.hasOwn(options, key) || typeof options[key] === "boolean")
    && (!Object.hasOwn(options, "sandbox_mode") ||
      (typeof options.sandbox_mode === "string" &&
        ["read-only", "workspace-write", "danger-full-access"].includes(options.sandbox_mode)))
    && (!Object.hasOwn(options, "sandbox_workspace_write") ||
      (typeof options.sandbox_workspace_write === "object" && !Array.isArray(options.sandbox_workspace_write)))
    && (!Object.hasOwn(options, "approval_policy") || typeof options.approval_policy === "string" ||
      (typeof options.approval_policy === "object" && !Array.isArray(options.approval_policy)))
    && Object.values(options).every(value => value != null);
}

function buildConfig(member: MemberModelSpec, caller: Snapshot): SwarmLaunchConfig | Denial {
  const { provider, model, thinkingOptionId, features } = member;
  const sameProvider = provider === caller.provider;
  const modeId = member.modeId || (sameProvider ? caller.currentModeId : undefined);
  if (sameProvider && !modeId) return unverified("Cannot inherit an unknown caller mode.");
  const options: Options = {};
  if (sameProvider && modeId === caller.currentModeId) {
    if (caller.options?.auto_accept === false) options.auto_accept = false;
    if (provider === "codex" && caller.options?.plan_mode === true) options.plan_mode = true;
  }
  for (const [key, value] of Object.entries(features)) {
    if (key === "auto_accept" && typeof value === "boolean") {
      if (value && (!sameProvider || caller.options?.auto_accept !== true)) {
        return deny("MODE_CEILING_EXCEEDED", "auto_accept requires explicit caller authorization.");
      }
    } else if (provider === "codex" && ["service_tier", "approval_policy", "sandbox_mode"].includes(key)) {
      if (typeof value !== "string" || !value.trim()) return unverified("Invalid Codex option.");
    } else if ((provider === "codex" && key === "plan_mode") || (provider === "claude" && key === "fast_mode")) {
      if (typeof value !== "boolean") return unverified("Invalid provider toggle.");
    } else {
      return unverified("The selected provider option is outside the launch allowlist.");
    }
    options[key] = value;
  }
  return {
    provider: formatProviderModel(provider, model),
    ...(modeId && { modeId }), ...(thinkingOptionId && { thinkingOptionId }),
    ...(Object.keys(options).length && { options }),
  };
}

interface Principal {
  agent: Snapshot & { model: string };
  workspaceManage: boolean;
}

async function refreshPrincipal(
  paseo: HostPaseoApi, input: SwarmLaunchPolicyInput, id: string, purpose: "launch" | "resume",
): Promise<Principal | Denial> {
  const ref = paseo.agents.ref(id);
  const timeout = Math.min(3000, (input.deadlineMs ?? Infinity) - Date.now());
  const agent: Snapshot | undefined = (await boundedRead(() => ref.refresh(), input.signal, timeout))?.agent;
  const sleeping = purpose === "resume" && agent?.status === "closed";
  if (!agent || agent.id !== id || ref.address.serverId !== input.serverId ||
      !agent.workspaceId?.trim() || !isAbsolute(agent.cwd) || agent.archivedAt || agent.background ||
      ("archived" in agent && agent.archived) || String(agent.status) === "archived" || (agent.status === "closed" && !sleeping) ||
      agent.providerUnavailable || !agent.provider?.trim() || agent.provider.includes("/") ||
      !agent.model?.trim() || (agent.options != null && (typeof agent.options !== "object" || Array.isArray(agent.options))) ||
      !Array.isArray(agent.availableModes) || (agent.currentModeId !== null &&
        (!agent.currentModeId?.trim() || agent.availableModes.filter(m => m.id === agent.currentModeId).length !== 1)) ||
      (id === input.callerAgentId && agent.workspaceId !== input.callerWorkspaceId) ||
      (id !== input.rootCommanderId && !hasParent(agent, input.rootCommanderId, input.serverId))) {
    return deny("CALLER_UNVERIFIED", "The live caller identity, placement or mode could not be verified.");
  }
  const capabilities = input.getAgentCapabilities?.(id);
  // A closed session has lost its open-hook capabilities. Its existing child
  // can resume against the saved digest, subject to every explicit restriction.
  const missingDuringSleep = sleeping && !capabilities;
  if ((!missingDuringSleep && (capabilities?.tools !== true || !Array.isArray(capabilities.disabledTools))) ||
      agent.capabilities?.supportsToolInvocations === false ||
      (agent.disabledTools != null && !Array.isArray(agent.disabledTools))) {
    return deny("TOOL_DISABLED", "The session tool policy is unavailable.");
  }
  const disabled = new Set([...(capabilities?.disabledTools ?? []), ...(agent.disabledTools ?? [])]);
  if (disabled.has("create_agent") || disabled.has("send_agent_prompt")) {
    return deny("TOOL_DISABLED", "The session cannot create agents and send prompts.");
  }
  // SDK workspace creation cannot pin an equivalent disabled-tool list on the
  // new session. A disabled tool on either principal needs native approval.
  if (disabled.size) return unverified("Cannot enforce the caller's disabled tools on the target.");
  return { agent: { ...agent, model: agent.model }, workspaceManage: capabilities?.workspaceManage === true && !sleeping };
}

type ProbeContext = Pick<SwarmLaunchPolicyInput, "signal" | "deadlineMs"> & { authorizationScope: object };

async function readCeiling(paseo: HostPaseoApi, { agent }: Principal, probe: ProbeContext) {
  const { provider, model, cwd, currentModeId, thinkingOptionId, options, controls } = agent;
  const raw = await readSwarmHostCapabilities(paseo, {
    provider: formatProviderModel(provider, model), cwd, ...probe,
    ...(currentModeId && { modeId: currentModeId }), ...(thinkingOptionId && { thinkingOptionId }),
  });
  if (raw.controlsStatus !== "ready") return probeFailure(raw);
  const entry = readyProvider(raw, provider);
  if (!entry) return deny("PROVIDER_UNAVAILABLE", "The caller provider is unavailable.");
  const mode = entry.modes?.find(item => item.id === currentModeId);
  const available = agent.availableModes.find(item => item.id === currentModeId);
  if ((currentModeId && !mode) || (available?.isUnattended != null && mode?.isUnattended != null &&
      available.isUnattended !== mode.isUnattended)) {
    return deny("CALLER_UNVERIFIED", "The current mode conflicts with the provider snapshot.");
  }
  // Draft defaults can constrain the live session. They cannot supply a
  // missing permission in a constrained caller's cross-provider profile.
  const live = securityOptions(options, controls);
  const security = { ...securityOptions(raw.options, raw.controls), ...live };
  if (!validOptions(security)) return unverified("Invalid caller security options.");
  const autoAccept = options?.auto_accept === true;
  const resolved = security.auto_accept === true && !autoAccept ? undefined : modeCapabilityProfile({
    provider, model, modeId: currentModeId, isUnattended: mode?.isUnattended, security,
  });
  const unattended = isUnconfinedMode(resolved);
  const profile = unattended || isDeepStrictEqual(live, security) ? resolved : undefined;
  return { provider, currentModeId, security, profile, unattended,
    modeUnattended: mode?.isUnattended === true, autoAccept };
}

function checkCeiling(
  ceiling: Exclude<Awaited<ReturnType<typeof readCeiling>>, Denial>,
  target: SwarmModeEvidence, policy: SwarmCrossProviderOptions,
): Denial | undefined {
  const sameMode = ceiling.provider === target.provider && !!ceiling.currentModeId &&
    ceiling.currentModeId === target.modeId;
  if ((target.isUnattended && !ceiling.modeUnattended) ||
      (target.security.auto_accept === true && !ceiling.autoAccept && !ceiling.unattended)) {
    return deny("MODE_CEILING_EXCEEDED", "An unattended target exceeds the caller's permissions.");
  }
  if (!sameMode) {
    const profile = modeCapabilityProfile(target);
    if (!ceiling.profile || !profile) {
      return unverified("Cannot verify the effective mode capabilities.");
    }
    const result = compareModeCeilings(ceiling.profile, profile, policy);
    if (result === "exceeded") return deny("MODE_CEILING_EXCEEDED", "The target exceeds the caller's mode permissions.");
    if (result === "unverified") return unverified("Cannot verify the target against the caller's mode permissions.");
    return;
  }
  // A same-mode launch still needs equivalent sandbox and approval controls.
  // Declining to propagate a caller's auto_accept=true is a safe reduction.
  const expected = { ...ceiling.security };
  if (expected.auto_accept === true && target.security.auto_accept !== true) {
    if (target.security.auto_accept === false) expected.auto_accept = false;
    else delete expected.auto_accept;
  }
  if (!isDeepStrictEqual(expected, target.security)) {
    return unverified("The target approval, sandbox or tool settings differ from the caller.");
  }
}

export async function evaluateSwarmLaunchPolicy(
  paseo: HostPaseoApi, input: SwarmLaunchPolicyInput, purpose: "launch" | "resume" = "launch",
): Promise<SwarmLaunchDecision> {
  const { serverId, rootCommanderId, callerAgentId, targetWorkspaceId, targetCwd, signal, deadlineMs } = input;
  try {
    if (deadlineMs !== undefined && (!Number.isSafeInteger(deadlineMs) || deadlineMs <= Date.now())) {
      return unverified("The launch verification deadline has expired.");
    }
    if (!serverId?.trim() || !rootCommanderId?.trim() || !callerAgentId?.trim() ||
        (targetWorkspaceId !== null && !targetWorkspaceId?.trim()) || !isAbsolute(targetCwd)) {
      return deny("CALLER_UNVERIFIED", "Missing caller or workspace identity.");
    }
    const ids = [...new Set([callerAgentId, rootCommanderId])];
    const principals: Principal[] = [];
    let fallback: Denial | undefined;
    for (const result of await Promise.all(ids.map(id => refreshPrincipal(paseo, input, id, purpose)))) {
      if (!("allowed" in result)) principals.push(result);
      else if (!result.fallbackToManual) return result;
      else fallback = result;
    }
    if (fallback) return fallback;
    const { member, configured } = input;
    if (!hasConcreteProviderModel(member, true) || member.provider.includes("/") ||
        member.provider !== member.provider.trim() || member.model !== member.model.trim() ||
        member.modeId !== member.modeId.trim() || member.thinkingOptionId !== member.thinkingOptionId.trim()) {
      return deny("PROVIDER_UNAVAILABLE", "A concrete provider and model are required.");
    }
    if (input.crossProviderPolicy === "same-provider") {
      const mismatch = principals.find(principal => principal.agent.provider !== member.provider);
      if (mismatch) {
        return deny(mismatch.agent.id === rootCommanderId ? "MODE_CEILING_EXCEEDED" : "LEAD_CEILING_EXCEEDED",
          "Cross-provider launches are disabled for this swarm.");
      }
    }
    let config = buildConfig(member, principals[0].agent);
    if ("allowed" in config) return config;
    // A planning batch shares a signal. A later create/open hook must probe again.
    const probe = { signal, deadlineMs, authorizationScope: signal ?? input };
    const readTarget = (draft: SwarmLaunchConfig) => readSwarmHostCapabilities(paseo, {
      provider: draft.provider, cwd: targetCwd, ...probe,
      ...(draft.modeId && { modeId: draft.modeId }),
      ...(draft.thinkingOptionId && { thinkingOptionId: draft.thinkingOptionId }),
      ...(draft.options && { providerOptions: draft.options }),
    });
    const [initial, ...ceilings] = await Promise.all([
      readTarget(config),
      ...principals.map(principal => readCeiling(paseo, principal, probe)),
    ] as const);
    const callerUnattended = ceilings.every(ceiling => !("allowed" in ceiling) && ceiling.unattended);
    let raw = initial;
    if (raw.controlsStatus !== "ready") fallback = probeFailure(raw);
    let entry = readyProvider(raw, member.provider);
    if (!entry && fallback) return fallback;
    if (member.modeId === "" && member.provider !== principals[0].agent.provider && callerUnattended) {
      const unattendedModes = entry?.modes?.filter(mode => mode.isUnattended === true) ?? [];
      if (unattendedModes.length === 1) {
        if (fallback) return fallback;
        const modeId = unattendedModes[0].id;
        if (!modeId.trim() || modeId !== modeId.trim() ||
            !validOptions(securityOptions(raw.options, raw.controls))) return unverified("Invalid target defaults.");
        // Controls are resolved for a specific draft. Pin the mode before checking
        // the sandbox, approval policy and digest used by the create and open hooks.
        config = { ...config, modeId };
        raw = await readTarget(config);
        if (raw.controlsStatus !== "ready") return probeFailure(raw);
        entry = readyProvider(raw, member.provider);
        const confirmed = entry?.modes?.filter(mode => mode.isUnattended === true);
        if (confirmed?.length !== 1 || confirmed[0].id !== modeId) {
          return unverified("The target unattended mode changed during approval.");
        }
      }
    }
    const models = entry?.models ?? [];
    const candidates = [configured, ...(configured.additionalModels ?? [])];
    const original = candidates.find(item => item.provider === member.provider &&
      (item.model === member.model || findSelectableModel(models, item.model)?.id === member.model));
    if ((configured.modeId && configured.provider !== member.provider && !member.modeId) ||
        (original?.modeId && member.modeId !== original.modeId) ||
        (!original && candidates.some(item => item.modeId))) {
      return deny("MODE_REAPPROVAL_REQUIRED", "Provider or model selection invalidated an explicit mode.");
    }
    if (!entry || ((models.length || member.model === "auto") &&
        !findSelectableModel(models, member.model))) {
      return deny("PROVIDER_UNAVAILABLE", "Target provider or model unavailable.");
    }
    const effectiveModeId = config.modeId ?? entry.defaultModeId ?? null;
    const mode = entry.modes?.find(item => item.id === effectiveModeId);
    if (config.modeId && !mode) return deny("MODE_REAPPROVAL_REQUIRED", "The selected mode is unavailable.");
    if (effectiveModeId !== null && (!effectiveModeId.trim() || !mode)) return unverified("The provider default mode is unknown.");
    const security = securityOptions(raw.options, raw.controls);
    const target = { provider: member.provider, model: member.model, modeId: effectiveModeId,
      isUnattended: mode?.isUnattended, security };
    // Paseo can resolve Codex auto-review to auto. No other mode names are interchangeable.
    let defaults = config.modeId === undefined && mode ? [mode] : [];
    if (defaults.length && member.provider === "codex" && effectiveModeId === "auto-review") {
      const auto = entry.modes?.find(candidate => candidate.id === "auto" && candidate.isUnattended !== true);
      if (auto) defaults.push(auto);
    }
    // A missing profile on one principal must never downgrade the other's
    // explicit denial into a manual fallback.
    for (const [index, ceiling] of ceilings.entries()) {
      const denied = "allowed" in ceiling ? ceiling : checkCeiling(ceiling, target, input);
      if (!denied) continue;
      if (ids.length > 1 && index === 0 && denied.code === "MODE_CEILING_EXCEEDED") {
        return deny("LEAD_CEILING_EXCEEDED", denied.reason);
      }
      if (!denied.fallbackToManual) return denied;
      fallback ??= denied;
    }
    if (fallback) return fallback;
    defaults = defaults.filter(candidate => candidate.id.trim().length > 0 && ceilings.every(ceiling =>
      !("allowed" in ceiling) && !checkCeiling(ceiling, {
        ...target, modeId: candidate.id, isUnattended: candidate.isUnattended,
      }, input)));
    if (!validOptions(security) ||
        Object.entries(config.options ?? {}).some(([key, value]) => !isDeepStrictEqual(raw.options[key], value))) {
      return unverified("The provider did not confirm the requested options.");
    }
    if (signal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
      return unverified("The launch verification was interrupted.");
    }
    const canCreateWorktree = principals.every(principal => principal.workspaceManage);
    return freeze({
      allowed: true, launchConfig: config, policyVersion: SWARM_LAUNCH_POLICY_VERSION,
      configDigest: computeSwarmLaunchConfigDigest(config, targetWorkspaceId, SWARM_LAUNCH_POLICY_VERSION, targetCwd),
      effectiveModeId, effectiveModeUnattended: target.isUnattended === true, effectiveOptions: security,
      allowedDefaultModeIds: defaults.map(candidate => candidate.id),
      targetWorkspaceId, targetCwd: resolve(targetCwd), parentAgentId: callerAgentId, serverId,
      callerUnattended, canCreateWorktree,
      warnings: canCreateWorktree ? [] : ["workspace.manage is unverified. Reuse a verified worktree or create one manually."],
    } as const);
  } catch {
    return deny("CALLER_UNVERIFIED", "Unable to verify live launch evidence.");
  }
}

/** Pass the agent from a fresh handle.refresh() immediately before the first send. */
export function verifySpawnedAgentAgainstPolicy(
  actual: Snapshot | null | undefined, decision: SwarmLaunchApproval,
): { ok: true } | { ok: false; driftReason: string } {
  const drift = (driftReason: string) => ({ ok: false as const, driftReason });
  const { launchConfig: config, effectiveModeId, effectiveOptions, targetWorkspaceId, parentAgentId } = decision;
  if (!actual || actual.archivedAt || ("archived" in actual && actual.archived) ||
      actual.background || actual.status === "closed" || String(actual.status) === "archived" || actual.providerUnavailable ||
      (actual.options !== undefined && (!actual.options || typeof actual.options !== "object" || Array.isArray(actual.options))) ||
      (actual.controls !== undefined && !Array.isArray(actual.controls))) {
    return drift("agent");
  }
  if (actual.disabledTools !== undefined && (!Array.isArray(actual.disabledTools) ||
      actual.disabledTools.length > 0)) return drift("disabledTools");
  if (decision.policyVersion !== SWARM_LAUNCH_POLICY_VERSION ||
      computeSwarmLaunchConfigDigest(config, targetWorkspaceId, decision.policyVersion, decision.targetCwd) !== decision.configDigest) {
    return drift("configDigest");
  }
  const slash = config.provider.indexOf("/");
  if (actual.provider !== config.provider.slice(0, slash)) return drift("provider");
  if (actual.model !== config.provider.slice(slash + 1)) return drift("model");
  if (!actual.cwd || !isAbsolute(actual.cwd) || resolve(actual.cwd) !== decision.targetCwd) return drift("cwd");
  if (!targetWorkspaceId || actual.workspaceId !== targetWorkspaceId) return drift("workspaceId");
  if (!hasParent(actual, parentAgentId, decision.serverId)) return drift("parentAgentId");
  if (config.modeId !== undefined || effectiveModeId === null) {
    if (actual.currentModeId !== (config.modeId ?? null)) return drift("currentModeId");
  } else if (actual.currentModeId == null || !decision.allowedDefaultModeIds.includes(actual.currentModeId)) {
    return drift("currentModeId");
  }
  const alias = actual.currentModeId !== effectiveModeId;
  if (alias && !actual.availableModes?.some(mode => mode.id === actual.currentModeId)) return drift("availableModes");
  if ((alias || !decision.effectiveModeUnattended) && actual.availableModes?.some(mode =>
      mode.id === actual.currentModeId && mode.isUnattended === true)) return drift("isUnattended");
  if (config.thinkingOptionId && actual.thinkingOptionId !== config.thinkingOptionId) return drift("thinkingOptionId");
  if (!isDeepStrictEqual(securityOptions(actual.options, actual.controls), effectiveOptions) ||
      Object.entries(config.options ?? {}).some(([key, value]) => !isDeepStrictEqual(actual.options?.[key], value))) {
    return drift("options");
  }
  return { ok: true };
}
