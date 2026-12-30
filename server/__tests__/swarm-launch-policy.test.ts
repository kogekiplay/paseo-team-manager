import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemberModelSpec } from "../../shared/settings.ts";
import type { HostPaseoApi, HostProviderControlsInput } from "../paseo-types.ts";
import { readSwarmHostCapabilities } from "../swarm-host-capabilities.ts";
import {
  computeSwarmLaunchConfigDigest, evaluateSwarmLaunchPolicy, verifySpawnedAgentAgainstPolicy,
  type SwarmLaunchDecision, type SwarmLaunchPolicyInput,
} from "../swarm-launch-policy.ts";

const modes = [
  { id: "full-access", label: "Full", isUnattended: true },
  { id: "auto", label: "Auto", isUnattended: false },
  { id: "plan", label: "Plan", isUnattended: false },
  { id: "danger", label: "Full", colorTier: "dangerous" },
];
const model = "codex/gpt-6.3-astra";
const selection = "codex/" + model;
const controls = [{ type: "toggle", key: "plan_mode", label: "Plan" }];

function spec(patch: Partial<MemberModelSpec> = {}): MemberModelSpec {
  return { provider: "codex", model, modeId: "", thinkingOptionId: "", features: {}, ...patch };
}

function agent(id: string, currentModeId = "plan") {
  return {
    id, provider: "codex", model, workspaceId: "source", cwd: "/repo", currentModeId,
    status: "idle", availableModes: modes, options: {} as Record<string, unknown>,
    labels: id === "lead" ? { "paseo.parent-agent-id": "root" } : {} as Record<string, string>,
  };
}

function fixture(currentModeId = "plan") {
  const agents = { root: agent("root", currentModeId), lead: agent("lead") };
  const entries = ["codex", "other"].map(provider => ({
    provider, enabled: true, status: "ready", modes, defaultModeId: "auto",
    models: [{ id: model }, { id: "alternate" }],
  }));
  const drafts: HostProviderControlsInput[] = [];
  const waits: string[] = [];
  const settings = {
    defaults: {} as Record<string, unknown>, callerDefaults: {} as Record<string, unknown>, failure: false,
  };
  const providers = {
    waitForReady: async ({ cwd }: { cwd: string }) => {
      waits.push(cwd);
      return { entries, cwd };
    },
    listControls: async (draft: HostProviderControlsInput) => {
      drafts.push(draft);
      if (settings.failure) throw new Error("offline");
      return {
        provider: draft.provider.split("/")[0], controls,
        options: { ...(draft.cwd === "/target" ? settings.defaults : settings.callerDefaults), ...draft.providerOptions },
      };
    },
  };
  const sessions = {
    root: { tools: true, disabledTools: [] as string[], workspaceManage: false },
    lead: { tools: true, disabledTools: [] as string[], workspaceManage: false },
  };
  const paseo = { providers, agents: {
    ref: (id: keyof typeof agents) => ({ address: { serverId: "local" }, refresh: async () => ({ agent: agents[id] }) }),
  } } as unknown as HostPaseoApi;
  function evaluate(member = spec(), overrides: Partial<SwarmLaunchPolicyInput> = {}) {
    return evaluateSwarmLaunchPolicy(paseo, {
      serverId: "local", callerAgentId: "root", rootCommanderId: "root", callerWorkspaceId: "source",
      targetWorkspaceId: "target", targetCwd: "/target", member, configured: member,
      getAgentCapabilities: id => sessions[id as keyof typeof sessions], ...overrides,
    });
  }
  return { evaluate, agents, entries, drafts, waits, sessions, settings, paseo };
}

function approved(result: SwarmLaunchDecision) {
  if (!result.allowed) assert.fail(result.code + " " + result.reason);
  return result;
}

function denied(result: SwarmLaunchDecision, code: string, manual = false) {
  if (result.allowed) assert.fail("Unexpected approval");
  assert.equal(result.code, code);
  assert.equal(result.fallbackToManual, manual);
  assert.ok(result.reason);
}

test("directory reads coalesce only in flight, preserving raw modes and per-draft effective controls", async () => {
  const { paseo, drafts, waits, entries } = fixture();
  const input = { cwd: "/repo", provider: selection };
  const options = { plan_mode: true };
  const [one, two, other] = await Promise.all([
    readSwarmHostCapabilities(paseo, input),
    readSwarmHostCapabilities(paseo, { ...input, modeId: "plan", thinkingOptionId: "high", providerOptions: options }),
    readSwarmHostCapabilities(paseo, { ...input, cwd: "/elsewhere" }),
  ]);
  assert.deepEqual(waits, ["/repo", "/elsewhere"]);
  assert.deepEqual(one.entries, entries);
  assert.equal(one.entries[0].modes?.[0].isUnattended, true);
  assert.deepEqual(one.controls, controls);
  assert.deepEqual(one.options, {});
  assert.deepEqual(two.options, options);
  assert.equal(other.cwd, "/elsewhere");
  assert.ok(drafts.some(draft => draft.provider === selection && draft.thinkingOptionId === "high" && draft.modeId === "plan"));
  entries[0].status = "unavailable";
  assert.equal((await readSwarmHostCapabilities(paseo, input)).entries[0].status, "unavailable");
  assert.equal(one.entries[0].status, "ready");
  assert.equal(waits.length, 3);
});

test("host timeouts, absent controls and aborted reads cannot fabricate ready evidence", async () => {
  const { entries } = fixture();
  const providers = {
    waitForReady: () => new Promise(() => {}),
    snapshot: async () => ({ entries }),
  };
  const paseo = { providers } as unknown as HostPaseoApi;
  const input = { cwd: "/repo", provider: selection, timeoutMs: 20 };
  const result = await readSwarmHostCapabilities(paseo, input);
  assert.deepEqual(result.entries, entries);
  assert.equal(result.controlsStatus, "unsupported");
  const ac = new AbortController();
  ac.abort();
  assert.deepEqual((await readSwarmHostCapabilities(paseo, { ...input, signal: ac.signal })).entries, []);
  Object.assign(providers, { listControls: () => new Promise(() => {}) });
  assert.equal((await readSwarmHostCapabilities(paseo, input)).controlsStatus, "error");
});

test("same-provider plan inherits exactly, irrespective of default, display color and order", async () => {
  const { evaluate, entries, agents } = fixture();
  entries[0].defaultModeId = "full-access";
  agents.root.options = { private: "never forward", token: "secret" };
  const inherited = approved(await evaluate());
  assert.deepEqual(inherited.launchConfig, { provider: selection, modeId: "plan" });
  assert.equal(inherited.effectiveModeId, "plan");
  assert.equal(inherited.callerUnattended, false);
  assert.deepEqual(approved(await evaluate(spec({ modeId: "plan" }))).launchConfig, inherited.launchConfig);
  denied(await evaluate(spec({ modeId: "auto" })), "MODE_CEILING_UNVERIFIED", true);
  denied(await evaluate(spec({ modeId: "full-access" })), "MODE_CEILING_EXCEEDED");
  denied(await evaluate(spec({ modeId: "invalid" })), "MODE_REAPPROVAL_REQUIRED", true);
  agents.root.currentModeId = "danger";
  denied(await evaluate(spec({ modeId: "full-access" })), "MODE_CEILING_EXCEEDED");
  agents.root.currentModeId = "auto";
  denied(await evaluate(spec({ modeId: "plan" })), "MODE_CEILING_UNVERIFIED", true);
});

test("cross-provider constrained callers cannot rely on matching names or unknown tiers", async () => {
  const { evaluate, entries } = fixture();
  const other = spec({ provider: "other" });
  denied(await evaluate(other), "MODE_CEILING_UNVERIFIED", true);
  denied(await evaluate({ ...other, modeId: "plan" }), "MODE_CEILING_UNVERIFIED", true);
  denied(await evaluate({ ...other, modeId: "danger" }), "MODE_CEILING_UNVERIFIED", true);
  entries[1].defaultModeId = "full-access";
  denied(await evaluate(other), "MODE_CEILING_EXCEEDED");
  denied(await evaluate({ ...other, modeId: "full-access" }), "MODE_CEILING_EXCEEDED");
});

test("an unattended Antigravity caller pins the unique Codex mode and signs its refreshed controls", async () => {
  const { evaluate, agents, entries, drafts, paseo } = fixture("full-access");
  agents.root.provider = entries[1].provider = "antigravity";
  const target = spec({ thinkingOptionId: "high", features: { service_tier: "fast" } });
  Object.assign(paseo.providers, {
    async listControls(draft: HostProviderControlsInput) {
      drafts.push(draft);
      return { provider: draft.provider.split("/")[0], controls, options: {
        ...draft.providerOptions, ...(draft.cwd === "/target" && draft.modeId && { plan_mode: false }),
      } };
    },
  });
  const approval = approved(await evaluate(target));
  const config = { provider: selection, modeId: "full-access", thinkingOptionId: "high", options: target.features };
  assert.deepEqual(drafts.filter(draft => draft.cwd === "/target").map(draft => draft.modeId), [undefined, "full-access"]);
  assert.deepEqual(approval.launchConfig, config);
  assert.equal(approval.effectiveModeId, "full-access");
  assert.equal(approval.effectiveModeUnattended, true);
  assert.deepEqual(approval.allowedDefaultModeIds, []);
  assert.deepEqual(approval.effectiveOptions, { plan_mode: false });
  assert.equal(approval.configDigest, computeSwarmLaunchConfigDigest(config, "target", approval.policyVersion, "/target"));
  type Snapshot = NonNullable<Parameters<typeof verifySpawnedAgentAgainstPolicy>[0]>;
  const child: Partial<Snapshot> = { ...agent("child", "auto"), status: "idle", parentAgentId: "root",
    workspaceId: "target", cwd: "/target", options: { ...target.features, plan_mode: false }, thinkingOptionId: "high" };
  const verify = (currentModeId: string) => verifySpawnedAgentAgainstPolicy({ ...child, currentModeId } as Snapshot, approval);
  assert.deepEqual(verify("auto"), { ok: false, driftReason: "currentModeId" });
  assert.deepEqual(verify("full-access"), { ok: true });
});

test("bridging depends on both principals, affirmative unique flags and an omitted member mode", async () => {
  const { evaluate, entries, agents } = fixture("full-access");
  const other = spec({ provider: "other" });
  const helper = { callerAgentId: "lead" };
  denied(await evaluate(other, helper), "MODE_CEILING_UNVERIFIED", true);
  agents.lead.currentModeId = "full-access";
  entries[1].modes = modes.map(mode => mode.isUnattended ? { ...mode, id: "provider-admin" } : mode);
  assert.equal(approved(await evaluate(other, helper)).launchConfig.modeId, "provider-admin");
  assert.equal(approved(await evaluate({ ...other, modeId: "plan" }, helper)).launchConfig.modeId, "plan");
  agents.root.currentModeId = "auto";
  denied(await evaluate(other, helper), "MODE_CEILING_UNVERIFIED", true);
  agents.root.currentModeId = "full-access";
  for (const list of [modes.slice(1), [...entries[1].modes, modes[0]]]) {
    entries[1].modes = list;
    const approval = approved(await evaluate(other, helper));
    assert.equal(approval.launchConfig.modeId, undefined);
    assert.equal(approval.effectiveModeId, "auto");
  }
});

test("a changed catalog or unsafe controls on the pinned draft fail closed", async () => {
  for (const fault of ["ambiguous", "revoked", "offline", "invalid", "override"]) {
    const { evaluate, entries, paseo } = fixture("full-access");
    Object.assign(paseo.providers, {
      async listControls(draft: HostProviderControlsInput) {
        const provider = draft.provider.split("/")[0];
        if (provider === "other" && !draft.modeId) {
          if (fault === "revoked") entries[1].modes = modes.slice(1);
          if (fault === "ambiguous") entries[1].modes = [...modes, { ...modes[0], id: "another" }];
        }
        if (provider === "other" && draft.modeId) {
          if (fault === "offline") throw new Error("unavailable");
          if (fault === "invalid") return { provider, options: { plan_mode: 1 } };
          if (fault === "override") return { provider, options: { sandbox_mode: "danger-full-access" } };
        }
        return { provider, options: {} };
      },
    });
    denied(await evaluate(spec({ provider: "other" })), "MODE_CEILING_UNVERIFIED", true);
  }
});

test("only unconfined modes may cross providers and both Root and Lead must qualify", async () => {
  const { evaluate, agents, settings } = fixture("full-access");
  const other = spec({ provider: "other" });
  for (const modeId of ["auto", "plan", "full-access"]) {
    assert.equal(approved(await evaluate(spec({ modeId }))).effectiveModeId, modeId);
    assert.equal(approved(await evaluate({ ...other, modeId })).effectiveModeId, modeId);
  }
  agents.root.currentModeId = "auto";
  agents.root.options = { auto_accept: true };
  denied(await evaluate(other), "MODE_CEILING_UNVERIFIED", true);
  agents.root.currentModeId = agents.lead.currentModeId = "full-access";
  for (const options of [{ sandbox_mode: "workspace-write" }, { plan_mode: true }, { approval_policy: "on-request" },
    { sandbox_mode: "read-only" }, { tool_policy: {} }]) {
    for (const caller of [agents.root, agents.lead]) {
      caller.options = { auto_accept: true, ...options };
      denied(await evaluate(other, { callerAgentId: "lead" }), "MODE_CEILING_UNVERIFIED", true);
      caller.options = {};
    }
  }
  for (const key of ["sandbox_mode", "approval_policy", "mcp_servers", "permissions", "tool_policy"]) {
    settings.defaults = { [key]: "extra" };
    denied(await evaluate(other), "MODE_CEILING_UNVERIFIED", true);
  }
});

test("launch revalidates an alias against the target catalog before honoring its explicit mode", async () => {
  const { evaluate, entries } = fixture();
  const configured = spec({ model: "legacy", modeId: "plan" });
  Object.assign(entries[0].models[0], { aliases: ["legacy"] });
  const member = spec({ modeId: "plan" });
  assert.equal(approved(await evaluate(member, { configured })).launchConfig.provider, selection);
  denied(await evaluate(spec(), { configured }), "MODE_REAPPROVAL_REQUIRED", true);
  Object.assign(entries[0].models[1], { aliases: ["legacy"] });
  denied(await evaluate(member, { configured }), "MODE_REAPPROVAL_REQUIRED", true);
});

test("provider override, model downgrade, pool promotion and session overrides are revalidated", async () => {
  const { evaluate } = fixture("full-access");
  const configured = spec({ modeId: "plan" });
  for (const changed of [spec({ provider: "other" }), spec({ model: "alternate" }), spec(), spec({ modeId: "auto" })]) {
    denied(await evaluate(changed, { configured }), "MODE_REAPPROVAL_REQUIRED", true);
  }
  const alternate = spec({ provider: "other", modeId: "auto" });
  const pool = { configured: { ...configured, additionalModels: [alternate] } };
  assert.equal(approved(await evaluate(alternate, pool)).effectiveModeId, "auto");
  denied(await evaluate({ ...alternate, modeId: "" }, pool), "MODE_REAPPROVAL_REQUIRED", true);
  denied(await evaluate({ ...alternate, features: { auto_accept: true } }, pool), "MODE_CEILING_EXCEEDED");
  denied(await evaluate(spec({ provider: "missing" })), "PROVIDER_UNAVAILABLE");
  denied(await evaluate(spec({ model: "missing" })), "PROVIDER_UNAVAILABLE");
});

test("Codex sandbox, plan, approval, auto_accept and preauthorization cannot silently change", async () => {
  const { evaluate, agents, settings } = fixture();
  const security = {
    sandbox_mode: "workspace-write", approval_policy: "on-request", plan_mode: true,
    sandbox_workspace_write: { network_access: false, writable_roots: ["/repo"] },
  };
  agents.root.options = security;
  settings.defaults = security;
  const member = spec({ thinkingOptionId: "high", features: { service_tier: "fast" } });
  const result = approved(await evaluate(member));
  assert.deepEqual(result.launchConfig, {
    provider: selection, modeId: "plan", thinkingOptionId: "high", options: { plan_mode: true, service_tier: "fast" },
  });
  assert.deepEqual(result.effectiveOptions, security);
  for (const patch of [
    { sandbox_mode: "danger-full-access" }, { approval_policy: "never" }, { sandbox_workspace_write: { network_access: true } },
    { mcp_servers: { server: { auto_approve: true } } },
  ]) {
    settings.defaults = { ...security, ...patch };
    denied(await evaluate(), "MODE_CEILING_UNVERIFIED", true);
  }
  settings.defaults = security;
  denied(await evaluate(spec({ features: { plan_mode: false } })), "MODE_CEILING_UNVERIFIED", true);
  denied(await evaluate(spec({ features: { unknown: true } })), "MODE_CEILING_UNVERIFIED", true);
  denied(await evaluate(spec({ features: { auto_accept: true } })), "MODE_CEILING_EXCEEDED");
  settings.defaults = { ...security, auto_accept: true };
  denied(await evaluate(), "MODE_CEILING_EXCEEDED");
  settings.failure = true;
  denied(await evaluate(), "MODE_CEILING_UNVERIFIED", true);
});

test("caller refresh validates identity and tool policy, workspace.manage requires its own evidence", async () => {
  const { sessions, evaluate, agents, entries } = fixture("full-access");
  assert.equal(approved(await evaluate()).canCreateWorktree, false);
  sessions.root.workspaceManage = true;
  assert.equal(approved(await evaluate()).canCreateWorktree, true);
  sessions.root.disabledTools = ["create_workspace"];
  denied(await evaluate(), "MODE_CEILING_UNVERIFIED", true);
  for (const tool of ["create_agent", "send_agent_prompt"]) {
    sessions.root.disabledTools = [tool];
    denied(await evaluate(), "TOOL_DISABLED");
  }
  sessions.root.disabledTools = [];
  sessions.root.tools = false;
  denied(await evaluate(), "TOOL_DISABLED");
  sessions.root.tools = true;
  denied(await evaluate(spec(), { getAgentCapabilities: () => undefined }), "TOOL_DISABLED");
  denied(await evaluate(spec(), { serverId: "wrong" }), "CALLER_UNVERIFIED");
  for (const patch of [
    { id: "elsewhere" }, { workspaceId: "wrong" }, { cwd: "relative" }, { status: "closed" },
    { currentModeId: "unknown" }, { availableModes: [] }, { archivedAt: "now" }, { background: true },
  ]) {
    agents.root = { ...agent("root"), ...patch };
    denied(await evaluate(), "CALLER_UNVERIFIED");
  }
  agents.root = agent("root");
  Object.assign(agents.root, { disabledTools: ["create_agent"] });
  denied(await evaluate(), "TOOL_DISABLED");
  agents.root = agent("root");
  entries[0].enabled = false;
  denied(await evaluate(), "PROVIDER_UNAVAILABLE");
});

test("caller directory defaults constrain the sandbox but cannot prove unattended authorization", async () => {
  const { evaluate, agents, settings } = fixture();
  settings.callerDefaults = { auto_accept: true, sandbox_mode: "read-only" };
  denied(await evaluate(spec({ provider: "other" })), "MODE_CEILING_UNVERIFIED", true);
  denied(await evaluate(spec({ modeId: "full-access" })), "MODE_CEILING_EXCEEDED");
  denied(await evaluate(), "MODE_CEILING_UNVERIFIED", true);
  agents.root.options = { auto_accept: true };
  denied(await evaluate(), "MODE_CEILING_UNVERIFIED", true);
  settings.defaults = { sandbox_mode: "read-only" };
  const launch = approved(await evaluate());
  assert.equal(launch.callerUnattended, false);
  assert.deepEqual(launch.launchConfig, { provider: selection, modeId: "plan" });
  assert.deepEqual(launch.effectiveOptions, { sandbox_mode: "read-only" });
});

test("Helper dispatch intersects live Lead and Root modes, tools and workspace permissions", async () => {
  const { evaluate, agents, sessions } = fixture("full-access");
  const helper = { callerAgentId: "lead" };
  const full = spec({ modeId: "full-access" });
  sessions.root.workspaceManage = true;
  const limited = approved(await evaluate(spec(), helper));
  assert.equal(limited.callerUnattended, false);
  assert.equal(limited.effectiveModeId, "plan");
  assert.equal(limited.canCreateWorktree, false);
  denied(await evaluate(full, helper), "LEAD_CEILING_EXCEEDED");
  agents.lead.currentModeId = "full-access";
  sessions.lead.workspaceManage = true;
  assert.equal(approved(await evaluate(full, helper)).canCreateWorktree, true);
  agents.root.currentModeId = "plan";
  denied(await evaluate(full, helper), "MODE_CEILING_EXCEEDED");
  sessions.root.disabledTools.push("send_agent_prompt");
  denied(await evaluate(full, helper), "TOOL_DISABLED");
  agents.lead.labels["paseo.parent-agent-id"] = "impostor";
  denied(await evaluate(full, helper), "CALLER_UNVERIFIED");
});

test("hook digests bind exact options, workspace and version, fresh checks invalidate a downgrade", async () => {
  const { evaluate, agents } = fixture("full-access");
  const member = spec({ modeId: "auto", features: { service_tier: "fast", plan_mode: false } });
  const result = approved(await evaluate(member));
  const { launchConfig, configDigest, policyVersion } = result;
  const digest = (config = launchConfig, workspace = "target", version = policyVersion) =>
    computeSwarmLaunchConfigDigest(config, workspace, version, "/target/./");
  assert.notEqual(computeSwarmLaunchConfigDigest(launchConfig, "target", policyVersion, "/different"), configDigest);
  assert.match(configDigest, /^[0-9a-f]{64}$/);
  assert.equal(digest({ modeId: "auto", options: { plan_mode: false, service_tier: "fast" }, provider: selection }), configDigest);
  assert.ok(Object.isFrozen(launchConfig.options));
  assert.notEqual(digest({ ...launchConfig, modeId: "full-access" }), configDigest);
  assert.notEqual(digest({ ...launchConfig, thinkingOptionId: "high" }), configDigest);
  assert.notEqual(digest({ ...launchConfig, options: { auto_accept: true } }), configDigest);
  assert.notEqual(digest(launchConfig, "wrong"), configDigest);
  assert.notEqual(digest(launchConfig, "target", policyVersion + 1), configDigest);
  const preflight = approved(await evaluate(member, { targetWorkspaceId: null }));
  assert.notEqual(preflight.configDigest, configDigest);
  assert.equal(Number.isSafeInteger(policyVersion), true);
  agents.root.currentModeId = "plan";
  denied(await evaluate(member), "MODE_CEILING_UNVERIFIED", true);
});

test("post-refresh drift blocks first delivery, including inherited parent labels and slash-containing model IDs", async () => {
  const { evaluate } = fixture();
  const result = approved(await evaluate());
  type Snapshot = NonNullable<Parameters<typeof verifySpawnedAgentAgainstPolicy>[0]>;
  const actual = { ...agent("child"), cwd: "/target", workspaceId: "target", labels: { "paseo.parent-agent-id": "root" } };
  const verify = (patch: Partial<Snapshot>) => verifySpawnedAgentAgainstPolicy({ ...actual, ...patch } as Snapshot, result);
  assert.deepEqual(verify({}), { ok: true });
  assert.deepEqual(verify({ parentAgentId: "root", labels: {} }), { ok: true });
  for (const patch of [
    { provider: "other" }, { model: "gpt-6.3-astra" }, { currentModeId: "auto" }, { options: { auto_accept: true } },
    { options: { sandbox_mode: "danger-full-access" } }, { workspaceId: "source" }, { parentAgentId: "lead" },
    { availableModes: [{ id: "plan", label: "Plan", isUnattended: true }] },
    { parentServerId: "remote" }, { labels: {} },
    { disabledTools: ["archive_agent"] }, { options: { sandbox: { enabled: false } } },
    { options: { allowedTools: ["Bash"] } }, { options: { disallowedTools: ["Bash"] } },
  ]) {
    const drift = verify(patch);
    assert.ok(!drift.ok && drift.driftReason);
  }
  assert.equal(verifySpawnedAgentAgainstPolicy(null, result).ok, false);
});

test("both live principals constrain host tools, Claude permissions and sandbox across providers", async () => {
  for (const id of ["root", "lead"] as const) {
    const { agents, entries, sessions, evaluate } = fixture("full-access");
    agents.lead.currentModeId = "full-access";
    agents[id].provider = "claude";
    entries.push({ ...entries[0], provider: "claude" });
    const target = spec({ modeId: "full-access" });
    const launch = () => evaluate(target, { callerAgentId: "lead" });
    approved(await launch());
    sessions[id].disabledTools = ["archive_agent"];
    denied(await launch(), "MODE_CEILING_UNVERIFIED", true);
    sessions[id].disabledTools = [];
    for (const options of [{ allowedTools: ["Read"] }, { disallowedTools: ["Bash"] },
      { sandbox: { enabled: true } }, { settings: { permissions: { deny: ["Bash"] } } }]) {
      agents[id].options = options;
      denied(await launch(), "MODE_CEILING_UNVERIFIED", true);
    }
    agents[id].options = {};
    Object.assign(agents[id], { disabledTools: ["Bash"] });
    denied(await launch(), "MODE_CEILING_UNVERIFIED", true);
  }
});
