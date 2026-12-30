import assert from "node:assert/strict";
import { test } from "node:test";
import { createDefaultPresets, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, parseTeamSettings, SESSION_KIND_COMMANDER } from "../settings.ts";
import { extractRoleIdFromTitle, isSubagentLabels, matchesParentAddress, resolveEffectiveTeamConfig, resolveSessionIdentity } from "../policy.ts";

test("extracts the canonical role from parallel and qualified titles", () => {
  for (const title of ["[backend] #2 task", "[backend #2] task", "[backend/rpc] task", "  [BACKEND#2] task", "[BACKEND|rpc] task", "[BACKEND:rpc] task"]) {
    assert.equal(extractRoleIdFromTitle(title), "backend", title);
  }
  assert.equal(extractRoleIdFromTitle("[backend.rpc] task"), null);
});

test("Paseo skill prefixes leave child roles unset and allow either commander signal", () => {
  for (const title of ["[Handoff] 项目", "[Committee] 评审", "  [HANDOFF #2] 继续", "[Committee/review] 复核",
    "[handoff#3]", "[coMMittee|qa]", "[Handoff:backend]"]) {
    assert.equal(extractRoleIdFromTitle(title), null, title);
    const child = { parentAgentId: "A", title };
    assert.partialDeepStrictEqual(resolveSessionIdentity(child), {
      kind: "unmanaged-child", roleId: null, roleSource: null, conflictReason: null,
    });
    for (const source of ["label", "metadata"] as const) {
      const signal = source === "label" ? { labels: { [LABEL_KEYS.kind]: SESSION_KIND_COMMANDER } }
        : { metadata: { [METADATA_KEYS.kind]: SESSION_KIND_COMMANDER } };
      assert.partialDeepStrictEqual(resolveSessionIdentity({ ...child, ...signal }), {
        kind: "nested-commander", isNestedCommander: true, commanderSource: source, conflictReason: null,
        roleId: null, roleSource: null, protectedFromParentArchive: true,
      });
    }
  }
  assert.equal(extractRoleIdFromTitle("[handoff-qa] task"), "handoff-qa");
  assert.equal(extractRoleIdFromTitle("[committee_helper] task"), "committee_helper");
});

test("explicit roles on skill titles retain their priority and conflict with commander signals", () => {
  for (const [title, labels, metadata, roleId, roleSource] of [
    ["[Handoff]", { [LABEL_KEYS.role]: "Handoff" }, { [METADATA_KEYS.roleId]: "qa" }, "handoff", "label"],
    ["[Committee]", null, { [METADATA_KEYS.roleId]: "Committee", "paseo-team-manager.roleId": "qa" }, "committee", "metadata"],
    ["[Handoff #2]", null, { "paseo-team-manager.roleId": "QA" }, "qa", "metadata"],
  ] as const) {
    const child = { parentAgentId: "A", title, labels, metadata };
    assert.partialDeepStrictEqual(resolveSessionIdentity(child), { kind: "team-member", roleId, roleSource });
    const commander = { ...child, metadata: { ...metadata, [METADATA_KEYS.kind]: SESSION_KIND_COMMANDER } };
    assert.partialDeepStrictEqual(resolveSessionIdentity(commander), {
      kind: "conflict", conflictReason: "role-and-commander-conflict", roleId, roleSource, isCommander: false,
    });
  }
});

test("session identity resolves parent precedence, quoted labels, sources and explicit conflicts", () => {
  const nested = { [PARENT_AGENT_ID_LABEL]: " A ", [LABEL_KEYS.kind]: " CoMMander " };
  const role = { [METADATA_KEYS.roleId]: " QA " };
  const historical = { [METADATA_KEYS.teamEnabled]: true, [METADATA_KEYS.presetId]: "old" };
  const root = resolveSessionIdentity({ parentAgentId: " ", labels: { [LABEL_KEYS.role]: "backend" }, title: "[QA]" });
  assert.deepEqual(root, {
    kind: "root-commander", parentAgentId: null, parentServerId: null, isCommander: true, isNestedCommander: false,
    roleId: null, roleSource: null, commanderSource: "top-level", conflictReason: null, protectedFromParentArchive: true,
  });
  assert.equal(isSubagentLabels(nested), true);
  assert.deepEqual(resolveSessionIdentity({ parentAgentId: "A", labels: nested }), {
    ...root, kind: "nested-commander", parentAgentId: "A", commanderSource: "label", isNestedCommander: true,
  });
  const mismatch = { labels: nested, parentAgentId: "B", metadata: role };
  assert.equal(resolveSessionIdentity(mismatch).conflictReason, "parent-mismatch");
  assert.equal(resolveSessionIdentity({ ...mismatch, background: true }).kind, "background");
  const metadata = { [METADATA_KEYS.kind]: " COMMANDER " };
  assert.equal(resolveSessionIdentity({ parentAgentId: "A", metadata }).commanderSource, "metadata");
  assert.equal(resolveSessionIdentity({ labels: nested, metadata }).commanderSource, "label");
  const quotedParent = { ['"' + PARENT_AGENT_ID_LABEL + '"']: " A " };
  for (const child of [
    { labels: nested, metadata: role }, { labels: nested, title: "[commander] task" },
    { labels: nested, title: "[qa] test" }, { labels: nested, title: "[backend/rpc] task" },
    { labels: { ...quotedParent, [LABEL_KEYS.role]: "advisor" }, metadata },
  ]) {
    assert.partialDeepStrictEqual(resolveSessionIdentity(child), {
      kind: "conflict", conflictReason: "role-and-commander-conflict", isCommander: false, protectedFromParentArchive: true,
    });
  }
  for (const [fields, roleId, roleSource] of [
    [{ labels: { ...quotedParent, [LABEL_KEYS.role]: " Commander " }, metadata: role }, "commander", "label"],
    [{ labels: quotedParent, metadata: role }, "qa", "metadata"],
    [{ labels: quotedParent }, "backend", "title"],
  ] as const) {
    assert.partialDeepStrictEqual(resolveSessionIdentity({ ...fields, title: "[BACKEND] 独立指挥" }), {
      kind: "team-member", roleId, roleSource, isCommander: false, parentAgentId: "A", protectedFromParentArchive: false,
    });
  }
  for (const fields of [{}, { [METADATA_KEYS.teamEnabled]: true }, historical]) {
    assert.partialDeepStrictEqual(resolveSessionIdentity({ parentAgentId: "A", title: "下级指挥", metadata: fields }), {
      kind: "unmanaged-child", isCommander: false, protectedFromParentArchive: fields === historical,
    });
  }
});

test("nested commanders resolve their own switches and skip invalid presets in priority order", () => {
  const [base] = createDefaultPresets();
  const presets = [base, ...["workspace", "label", "session"].map(id => ({ ...base, id }))];
  const settings = parseTeamSettings({
    presets, autoApplyToNewTopLevelAgents: false, excludedDirectories: ["/skip"],
    workspaceOverrides: { local: { enabled: true, presetId: "workspace" }, "/skip": { enabled: false } },
  });
  const parentAgentId = "A";
  const labels = { [LABEL_KEYS.kind]: SESSION_KIND_COMMANDER };
  const child = { settings, labels, parentAgentId };
  const local = { ...child, workspaceId: "local", cwd: "/skip" };
  assert.equal(resolveEffectiveTeamConfig({ settings }).enabled, false);
  assert.equal(resolveEffectiveTeamConfig(child).enabled, true);
  assert.equal(resolveEffectiveTeamConfig({ ...child, cwd: "/skip/path" }).source, "excluded-directory");
  assert.equal(resolveEffectiveTeamConfig({ ...child, cwd: "/skip" }).enabled, false);
  assert.partialDeepStrictEqual(resolveEffectiveTeamConfig(local), { enabled: true, source: "workspace-override", presetId: "workspace" });
  const on = { [METADATA_KEYS.teamEnabled]: true };
  assert.equal(resolveEffectiveTeamConfig({ ...local, metadata: { [METADATA_KEYS.teamEnabled]: false } }).enabled, false);
  assert.equal(resolveEffectiveTeamConfig({ ...child, cwd: "/skip", metadata: on }).enabled, true);
  assert.equal(resolveEffectiveTeamConfig({ ...child, settings: { ...settings, enabled: false }, metadata: on }).enabled, false);
  for (const fields of [{ labels: {} }, { labels: {}, title: "[qa]" }, { title: "[qa]" }, { background: true }]) {
    assert.equal(resolveEffectiveTeamConfig({ ...local, ...fields, metadata: on }).enabled, false);
  }
  for (const [saved, label, expected] of [["session", "label", "session"], ["gone", "label", "label"], ["gone", "gone", "workspace"]]) {
    const plan = resolveEffectiveTeamConfig({ ...local, metadata: { [METADATA_KEYS.presetId]: saved },
      labels: { ...labels, [LABEL_KEYS.preset]: label } });
    assert.equal(plan.presetId, expected);
  }
});

test("parent addresses trim quoted labels, preserve server case and require proof for explicit hosts", () => {
  const identity = (server: string) => resolveSessionIdentity({ labels: {
    [PARENT_AGENT_ID_LABEL]: " A ", ['"paseo.parent-server-id"']: server, [LABEL_KEYS.role]: "qa",
  } });
  const remote = identity(" Server-A ");
  assert.equal(remote.parentServerId, "Server-A");
  assert.equal(matchesParentAddress(remote, "A", "Server-A"), true);
  assert.equal(matchesParentAddress(remote, "B", "Server-A"), false);
  assert.equal(matchesParentAddress(remote, "A", "server-a"), false);
  assert.equal(matchesParentAddress(remote, "A", undefined), false);
  assert.equal(identity(" ").parentServerId, null);
  assert.equal(matchesParentAddress(identity(" "), "A", undefined), true);
});
