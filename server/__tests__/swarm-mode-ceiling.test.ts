import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostPaseoApi, HostProviderControlsInput } from "../paseo-types.ts";
import {
  evaluateSwarmLaunchPolicy, verifySpawnedAgentAgainstPolicy, type SwarmLaunchPolicyInput,
} from "../swarm-launch-policy.ts";
import { compareModeCeilings, modeCapabilityProfile, type SwarmModeCapabilityProfile } from "../swarm-mode-ceiling.ts";

const limits = {
  sandbox_mode: "workspace-write", approval_policy: "on-request", auto_accept: false, plan_mode: false,
  sandbox_workspace_write: { network_access: false, writable_roots: ["/b", "/a"] },
  allowedTools: ["Read", "Edit"], disallowedTools: ["Shell"],
};
const restricted = {
  sandbox_mode: "read-only", approval_policy: "on-request", auto_accept: false, plan_mode: true,
  network_access: false, allowedTools: ["Read"], disallowedTools: ["Shell", "Edit"],
};

function profile(provider: string, security: Record<string, unknown>): SwarmModeCapabilityProfile {
  const result = modeCapabilityProfile({ provider, model: "model", modeId: "limited", isUnattended: false, security });
  assert.ok(result);
  return result;
}

test("verified containment checks every permission independently, with inverse deny lists", () => {
  const ceiling = profile("source", limits);
  const target = profile("target", restricted);
  assert.deepEqual(ceiling.writableRoots, ["/a", "/b"]);
  assert.equal(compareModeCeilings(ceiling, target), "within");
  assert.equal(compareModeCeilings(ceiling, { ...ceiling, provider: "other", writableRoots: ["/b"] }), "within");
  const increases: Partial<SwarmModeCapabilityProfile>[] = [
    { sandboxMode: "danger-full-access" }, { approvalPolicy: "never" }, { isUnattended: true },
    { networkAccess: true }, { autoAccept: true }, { writableRoots: ["/new"] },
    { allowedTools: undefined }, { allowedTools: ["Write"] }, { disallowedTools: ["Edit"] },
  ];
  for (const increase of increases) {
    assert.equal(compareModeCeilings(ceiling, { ...target, ...increase }), "exceeded", JSON.stringify(increase));
  }
  assert.equal(compareModeCeilings({ ...ceiling, planOnly: true }, { ...target, planOnly: false }), "exceeded");
  assert.equal(compareModeCeilings(ceiling, { ...target, approvalPolicy: "on-failure" }), "unverified");
  for (const field of ["planOnly", "networkAccess", "isUnattended", "sandboxMode", "approvalPolicy", "autoAccept"]) {
    assert.equal(compareModeCeilings(ceiling, { ...target, [field]: undefined }), "unverified", field);
    assert.equal(compareModeCeilings({ ...ceiling, [field]: undefined }, target), "unverified", field);
  }
});

test("opaque grants, malformed scopes and contradictory controls cannot establish a profile", () => {
  for (const patch of [
    { mcp_servers: {} }, { tool_policy: {} }, { permissions: {} }, { sandbox: { enabled: true } },
    { approval_policy: "unknown" }, { sandbox_mode: "unknown" }, { allowedTools: [""] },
    { disallowedTools: [false] }, { plan_mode: "false" }, { network_access: true },
    { sandbox_workspace_write: { writable_roots: ["relative"] } },
    { sandbox_workspace_write: { network_access: null } }, { sandbox_workspace_write: { extra: true } },
  ]) {
    assert.equal(modeCapabilityProfile({
      provider: "other", model: "model", modeId: "limited", isUnattended: false, security: { ...limits, ...patch },
    }), undefined, JSON.stringify(patch));
  }
});

test("cross-provider policy matches approved provider, model, mode and resolved grants without relaxing the ceiling", () => {
  const ceiling = profile("source", limits);
  const target = profile("target", restricted);
  const same = { crossProviderPolicy: "same-provider" } as const;
  assert.equal(compareModeCeilings(ceiling, target, same), "exceeded");
  assert.equal(compareModeCeilings(ceiling, { ...target, provider: "source" }, same), "within");
  const approved = { crossProviderPolicy: "approved-profiles", approvedProfiles: [target] } as const;
  assert.equal(compareModeCeilings(ceiling, target, approved), "within");
  assert.equal(compareModeCeilings(ceiling, target, { crossProviderPolicy: "approved-profiles" }), "unverified");
  for (const patch of [{ model: "new" }, { modeId: "new" }, { provider: "new" }, { allowedTools: [] }]) {
    assert.equal(compareModeCeilings(ceiling, { ...target, ...patch }, approved), "unverified");
  }
  assert.equal(compareModeCeilings({ ...ceiling, allowedTools: [] }, target, approved), "exceeded");
});

function fixture() {
  const providers = ["source", "lead-provider", "target"];
  const mode = { id: "limited", label: "Limited", isUnattended: false };
  const entries = providers.map(provider => ({
    provider, status: "ready", defaultModeId: mode.id, modes: [mode], models: [{ id: "model" }],
  }));
  const principal = (id: string, provider: string) => ({
    id, provider, model: "model", cwd: "/" + id, workspaceId: "parent", status: "idle",
    currentModeId: mode.id, availableModes: [mode], options: { ...limits } as Record<string, unknown>,
    ...(id === "lead" && { parentAgentId: "root" }),
  });
  const agents = { root: principal("root", "source"), lead: principal("lead", "lead-provider") };
  const target: Record<string, unknown> = { ...restricted };
  const calls: HostProviderControlsInput[] = [];
  const paseo = {
    agents: { ref: (id: keyof typeof agents) => ({
      address: { serverId: "local" }, refresh: async () => ({ agent: agents[id] }),
    }) },
    providers: {
      waitForReady: async () => ({ entries }),
      async listControls(draft: HostProviderControlsInput) {
        calls.push(draft);
        return { provider: draft.provider.split("/")[0], options: draft.cwd === "/child" ? target : {} };
      },
    },
  } as unknown as HostPaseoApi;
  const member = { provider: "target", model: "model", modeId: "", thinkingOptionId: "", features: {} };
  const evaluate = (patch: Partial<SwarmLaunchPolicyInput> = {}) => evaluateSwarmLaunchPolicy(paseo, {
    serverId: "local", rootCommanderId: "root", callerAgentId: "lead", callerWorkspaceId: "parent",
    targetWorkspaceId: "child", targetCwd: "/child", member, configured: member,
    getAgentCapabilities: () => ({ tools: true, disabledTools: [] }), ...patch,
  });
  return { evaluate, agents, target, calls, paseo, mode, entries };
}

test("verified constrained dispatch requires both live ceilings and checks the resolved options again before send", async () => {
  const { evaluate, target, agents, calls, mode } = fixture();
  const approval = await evaluate();
  assert.ok(approval.allowed);
  assert.equal(approval.callerUnattended, false);
  assert.equal(approval.effectiveModeId, "limited");
  assert.deepEqual(approval.allowedDefaultModeIds, ["limited"]);
  assert.deepEqual(approval.launchConfig, { provider: "target/model" });
  assert.equal(calls.length, 3);
  type Child = NonNullable<Parameters<typeof verifySpawnedAgentAgainstPolicy>[0]>;
  const child = { provider: "target", model: "model", cwd: "/child", workspaceId: "child",
    parentAgentId: "lead", currentModeId: "limited", availableModes: [mode], options: target } as Child;
  assert.deepEqual(verifySpawnedAgentAgainstPolicy(child, approval), { ok: true });
  target.network_access = true;
  assert.deepEqual(verifySpawnedAgentAgainstPolicy(child, approval), { ok: false, driftReason: "options" });
  assert.partialDeepStrictEqual(await evaluate(), { allowed: false, code: "LEAD_CEILING_EXCEEDED" });
  target.network_access = false;
  agents.root.options.allowedTools = [];
  assert.partialDeepStrictEqual(await evaluate(), { allowed: false, code: "MODE_CEILING_EXCEEDED" });
  agents.root.options = { ...limits };
  agents.lead.options = {};
  assert.partialDeepStrictEqual(await evaluate(), { allowed: false, code: "MODE_CEILING_UNVERIFIED" });
  agents.root.options.allowedTools = [];
  assert.partialDeepStrictEqual(await evaluate(), {
    allowed: false, code: "MODE_CEILING_EXCEEDED", fallbackToManual: false,
  });
});

test("same-provider policy checks Root even for Lead-local launches and approved profiles are rechecked", async () => {
  const { evaluate, agents, target } = fixture();
  agents.lead.provider = "target";
  agents.lead.options = { ...target };
  assert.ok((await evaluate()).allowed);
  assert.partialDeepStrictEqual(await evaluate({ crossProviderPolicy: "same-provider" }), {
    allowed: false, code: "MODE_CEILING_EXCEEDED", fallbackToManual: false,
  });
  agents.lead.provider = "lead-provider";
  const options = { crossProviderPolicy: "approved-profiles", approvedProfiles: [profile("target", target)] } as const;
  assert.ok((await evaluate(options)).allowed);
  target.allowedTools = [];
  assert.partialDeepStrictEqual(await evaluate(options), { allowed: false, code: "MODE_CEILING_UNVERIFIED" });
});

test("directory defaults cannot replace a missing live grant on either principal", async () => {
  for (const id of ["root", "lead"] as const) {
    const { evaluate, agents, paseo, target } = fixture();
    delete agents[id].options.sandbox_mode;
    Object.assign(paseo.providers, {
      async listControls({ provider, cwd }: HostProviderControlsInput) {
        return { provider: provider.split("/")[0], options: cwd === "/child" ? target : limits };
      },
    });
    assert.partialDeepStrictEqual(await evaluate(), {
      allowed: false, code: "MODE_CEILING_UNVERIFIED", fallbackToManual: true,
    });
  }
});

test("an approved default never grants an unapproved alias or a new provider default", async () => {
  const { evaluate, entries, target } = fixture();
  const entry = entries[2];
  entry.provider = "codex";
  entry.defaultModeId = "auto-review";
  entry.modes = ["auto-review", "auto"].map(id => ({ id, label: id, isUnattended: false }));
  const member = { provider: "codex", model: "model", modeId: "", thinkingOptionId: "", features: {} };
  const approved = { ...profile("codex", target), modeId: "auto-review" };
  const options = { member, configured: member, crossProviderPolicy: "approved-profiles", approvedProfiles: [approved] } as const;
  const decision = await evaluate(options);
  assert.ok(decision.allowed);
  assert.deepEqual(decision.allowedDefaultModeIds, ["auto-review"]);
  entry.defaultModeId = "auto";
  assert.partialDeepStrictEqual(await evaluate(options), { allowed: false, code: "MODE_CEILING_UNVERIFIED" });
});

test("probe failures retain typed evidence, and expired launches do not start host probes", async () => {
  const { evaluate, paseo, calls } = fixture();
  assert.equal((await evaluate({ deadlineMs: Date.now() - 1 })).allowed, false);
  assert.deepEqual(calls, []);
  Object.assign(paseo.providers, { listControls: async () => ({ provider: "wrong" }) });
  assert.partialDeepStrictEqual(await evaluate(), {
    allowed: false, code: "MODE_CEILING_UNVERIFIED", capabilityFailureReason: "PROVIDER_MISMATCH",
  });
});
