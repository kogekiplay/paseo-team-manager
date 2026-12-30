import { commanderSnapshot, capabilities, createScope, notifications } from "./test-helpers.ts";
import { applyDesktopQaPatch } from "../../shared/desktop-qa-settings.ts";
import { DesktopQaCoordinator } from "../desktop-qa-lock.ts";
import { createDesktopQaLockTool } from "../desktop-qa-tool.ts";
import { describeHostQaLanes, requiredFreefallTools } from "../../shared/freefall-qa.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import type { PluginHookRequests } from "@getpaseo/plugin/server";
import type { ProviderCatalogEntry } from "../../shared/contracts.ts";
import { resolvePresetMembers } from "../../shared/catalog-defaults.ts";
import { buildSubagentRolePrompt } from "../../shared/prompt-builder.ts";
import { extractEmbeddedRosterOutput, type RosterSnapshot } from "../../shared/roster-timeline.ts";
import {
  computeMemberConfigFingerprint, createDefaultPresets, DEFAULT_TEAM_SETTINGS, LABEL_KEYS, METADATA_KEYS, PARENT_AGENT_ID_LABEL, parseTeamSettings,
} from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch, resolveSwarmModeState } from "../../shared/swarm-mode.ts";
import { applyAgentCreateBefore, applyAgentOpenBefore, resolveMemberTemplate } from "../hooks.ts";
import { SwarmRuntimeService } from "../swarm-runtime.ts";
import { createSwarmBoardTool } from "../swarm-tools.ts";
import { createProviderCatalogCache } from "../provider-catalog-cache.ts";
import { clearCommanderSessionOverrides, createRenameSessionTool, createRosterTool, createUpdateMemberModelTool, listCommanderDriftedSubagents } from "../tools.ts";
import { handleSetSessionTitleManagement } from "../rpc.ts";
import type { SessionTitleWriter } from "../session-title.ts";
import type { HostAgent, HostAgentListOptions, HostPaseoApi } from "../paseo-types.ts";

type PaseoAgent = HostAgent;
type PaseoApi = HostPaseoApi;

const homeDir = "/Users/tester";
const cwd = `${homeDir}/src/example`;
const workspaceId = "workspace-1";
const settings = DEFAULT_TEAM_SETTINGS;
const tool = createRosterTool(() => settings, homeDir);
const codexCatalog: ProviderCatalogEntry[] = [{
  provider: "codex", label: "Codex", enabled: true, status: "ready", defaultModeId: "full-access",
  modes: [{ id: "full-access", label: "Full Access" }, { id: "auto", label: "Auto" }],
  models: [{ id: "auto/gpt-6.2-sol", label: "Sol", isDefault: true, thinkingOptions: [{ id: "xhigh", label: "XHigh", isDefault: true }] }],
  controls: [{ type: "select", key: "service_tier", label: "Speed", choices: [{ value: "default", label: "Default" }] }],
}];
const luna = {
  id: "gpt-6-luna", label: "Luna",
  thinkingOptions: [{ id: "medium", label: "Medium", isDefault: true }, { id: "high", label: "High" }],
};
const astra = {
  id: "gpt-6.3-astra", label: "Astra",
  thinkingOptions: [
    { id: "xhigh", label: "XHigh", isDefault: true }, { id: "medium", label: "Medium" }, { id: "max", label: "Max" },
  ],
};
const openRequest: PluginHookRequests["agent.open.before"] = {
  capabilities,
  agentId: "commander", workspaceId, cwd, provider: "codex", reason: "create", purpose: "interactive",
  title: null, background: false, labels: {}, metadata: {}, tools: [], env: {}, mcpServers: {},
};
const parentLabel = { [PARENT_AGENT_ID_LABEL]: openRequest.agentId };

test("create fills promoted Astra defaults and role metadata while leaving auto permissions unset", () => {
  const request = {
    ...createScope,
    config: { provider: "codex", cwd, title: "[BACKEND] 新建接口" },
    metadata: { [METADATA_KEYS.roleId]: "BACKEND" },
    env: { EXISTING: "value" },
  };
  const [codex] = codexCatalog;
  const model = "gpt-6.3-astra";
  const catalog = [{ ...codex, models: [...codex.models, { ...codex.models[0], id: model, isDefault: false }] }];
  const result = applyAgentCreateBefore(request, settings, homeDir, catalog);
  assert.equal(result?.config.modeId, undefined);
  assert.deepEqual(result, {
    ...request,
    config: {
      ...request.config, model, thinkingOptionId: "xhigh",
      providerOptions: { service_tier: "default" },
    },
    metadata: { [METADATA_KEYS.roleId]: "BACKEND", [METADATA_KEYS.presetId]: "default-fullstack" },
  });
  assert.deepEqual(request.config, { provider: "codex", cwd, title: "[BACKEND] 新建接口" });
});

test("create and session overrides match aliases and sync an existing session by its canonical candidate", async () => {
  const [preset] = createDefaultPresets();
  const [codex] = codexCatalog;
  const model = { ...codex.models[0], id: "sol", aliases: ["legacy", codex.models[0].id] };
  const catalog = [{ ...codex, models: [astra, model] }];
  const backend = { ...preset.members[0], provider: "codex", model: model.id, modeId: "full-access", thinkingOptionId: "xhigh" };
  const values = parseTeamSettings({ presets: [{ ...preset, members: [backend] }] });
  const request = { ...createScope, config: { provider: "codex", model: "legacy", cwd }, metadata: { [METADATA_KEYS.roleId]: "backend" } };
  assert.partialDeepStrictEqual(applyAgentCreateBefore(request, values, homeDir, catalog)?.config, {
    model: "sol", modeId: "full-access", thinkingOptionId: "xhigh",
  });
  const fixture = setupSyncTools(values, {}, catalog);
  const result = readSyncResult(await fixture.update({ roleId: "backend", provider: "codex/legacy" }));
  assert.equal(result.sessionMemberOverrides.backend.model, "sol");
  assert.equal(result.resolvedMembers[0].modeId, "full-access");
  assert.partialDeepStrictEqual(result.affectedAgents[0], {
    syncStatus: "in-sync", targetProviderModel: "codex/sol", updateAgentParams: null,
  });
});

test("create fills an explicit permission mode for a ready model and omits it on fallback", () => {
  const [preset] = createDefaultPresets();
  const backend = { ...preset.members[0], provider: "codex", model: "auto/gpt-6.2-sol", modeId: "full-access" };
  const configured = parseTeamSettings({ presets: [{ ...preset, members: [backend] }] });
  const request = { ...createScope, config: { provider: "codex", cwd }, metadata: { [METADATA_KEYS.roleId]: "backend" } };
  const explicit = applyAgentCreateBefore(request, configured, homeDir, codexCatalog);
  assert.equal(explicit?.config.modeId, "full-access");

  const updatedCatalog = [{ ...codexCatalog[0], models: [{ ...codexCatalog[0].models[0], id: "gpt-5.4" }] }];
  const sameProvider = applyAgentCreateBefore(request, configured, homeDir, updatedCatalog);
  assert.equal(sameProvider?.config.model, "gpt-5.4");
  assert.equal(sameProvider?.config.modeId, undefined);

  const fallbackCatalog = [{ ...updatedCatalog[0], provider: "opencode" }];
  const fallback = applyAgentCreateBefore({ ...request, config: { provider: "opencode", cwd } }, configured, homeDir, fallbackCatalog);
  assert.equal(fallback?.config.model, "gpt-5.4");
  assert.equal(fallback?.config.modeId, undefined);

  const unavailableCatalog = [{ ...codexCatalog[0], enabled: false }];
  const callerFallback = applyAgentCreateBefore({ ...request, config: { provider: "opencode", cwd } }, configured, homeDir, unavailableCatalog);
  assert.equal(callerFallback, undefined);
});

test("create applies a replacement advisor slot's settings without copying its old permission mode", () => {
  const [preset] = createDefaultPresets();
  const advisor = {
    ...preset.members[2], provider: "codex", model: "auto/gpt-6.2-astra", modeId: "full-access",
    thinkingOptionId: "xhigh", features: { service_tier: "default" },
  };
  const configured = parseTeamSettings({ presets: [{ ...preset, members: [advisor] }] });
  const model = "gpt-6.3-astra";
  const catalog = [{ ...codexCatalog[0], models: [{ ...codexCatalog[0].models[0], id: model }] }];
  for (const requestedModel of [undefined, model]) {
    const result = applyAgentCreateBefore({
      ...createScope,
      config: { provider: "codex", cwd, model: requestedModel }, metadata: { [METADATA_KEYS.roleId]: "advisor" },
    }, configured, homeDir, catalog);
    assert.deepEqual(result?.config, {
      provider: "codex", cwd, model, thinkingOptionId: "xhigh", providerOptions: { service_tier: "default" },
    });
  }
});

test("member template reads canonical and quoted preset aliases from both host maps", () => {
  const [preset] = createDefaultPresets();
  const alternate = { ...preset, id: "alternate" };
  const configured = parseTeamSettings({ presets: [preset, alternate] });
  for (const key of [LABEL_KEYS.preset, METADATA_KEYS.presetId, '"paseo-team-manager.presetId"', "'paseo-team-manager.preset'"]) {
    const markers = { [key]: alternate.id };
    for (const scope of [{ labels: markers }, { labels: {}, metadata: markers }]) {
      assert.equal(resolveMemberTemplate(configured, "backend", scope, homeDir)?.preset.id, alternate.id);
    }
  }
});

test("create preserves explicit options and chooses the metadata role and preferred preset", () => {
  const [preset] = createDefaultPresets();
  const backend = { ...preset.members[0], model: "auto/gpt-6.1-terra", features: { service_tier: "default", trace: true } };
  const alternate = { ...preset, id: "alternate", members: [backend] };
  const configured = parseTeamSettings({ presets: [preset, alternate], workspaceOverrides: { "~/src/example/": { presetId: "alternate" } } });
  const request = {
    ...createScope,
    config: {
      provider: "codex", cwd, title: "[frontend] 实现接口", modeId: "auto", thinkingOptionId: "low",
      providerOptions: { service_tier: "priority", custom: false },
    },
    metadata: { [METADATA_KEYS.roleId]: "BACKEND", [METADATA_KEYS.presetId]: "alternate", retained: true },
  };
  const result = applyAgentCreateBefore(request, configured, homeDir, codexCatalog);
  assert.deepEqual(result, {
    ...createScope,
    metadata: request.metadata,
    config: { ...request.config, model: "auto/gpt-6.2-sol" },
  });
  const byDirectory = applyAgentCreateBefore({
    ...createScope,
    config: { provider: "codex", cwd, title: "[backend] scope" },
    metadata: { [METADATA_KEYS.roleId]: "backend" },
  }, configured, homeDir, codexCatalog);
  assert.equal(byDirectory?.metadata?.[METADATA_KEYS.presetId], "alternate");
  assert.equal(byDirectory?.config.model, "auto/gpt-6.2-sol");
  const withExplicitModel = applyAgentCreateBefore({ ...createScope, config: { ...request.config, model: "caller-model" }, metadata: request.metadata }, configured, homeDir, codexCatalog);
  assert.equal(withExplicitModel, undefined);
});

test("create skips ordinary and unknown titles, provider mismatches and disabled enforcement", () => {
  const config = { provider: "codex", cwd, title: "[backend] task" };
  for (const request of [
    { ...createScope, config: { ...config, title: "普通对话" } },
    { ...createScope, config: { ...config, title: "[unknown] 普通对话" } },
    { ...createScope, config: { ...config, title: "[frontend] provider mismatch" } },
  ]) assert.equal(applyAgentCreateBefore(request, settings, homeDir, codexCatalog), undefined);
  for (const off of [{ enabled: false }, { enforceMemberDefaultsOnCreate: false }]) {
    assert.equal(applyAgentCreateBefore({ ...createScope, config }, { ...settings, ...off }, homeDir, codexCatalog), undefined);
  }
});

test("create requires explicit role metadata and an enabled directory scope", () => {
  assert.equal(applyAgentCreateBefore({ ...createScope, config: { provider: "codex", cwd, title: "[backend] Fix tests" } }, settings, homeDir, codexCatalog), undefined);
  const excluded = parseTeamSettings({ excludedDirectories: ["~/src"] });
  assert.equal(applyAgentCreateBefore({
    ...createScope,
    config: { provider: "codex", cwd, title: "[backend] Fix tests" },
    metadata: { [METADATA_KEYS.roleId]: "backend" },
  }, excluded, homeDir, codexCatalog), undefined);
  const workspaceDisabled = parseTeamSettings({ workspaceOverrides: { "~/src/example": { enabled: false } } });
  assert.equal(applyAgentCreateBefore({
    ...createScope,
    config: { provider: "codex", cwd, title: "[backend] Fix tests" },
    metadata: { [METADATA_KEYS.roleId]: "backend" },
  }, workspaceDisabled, homeDir, codexCatalog), undefined);
});

test("open skips history and background and adds the commander prompt and roster to an interactive top-level agent", () => {
  assert.equal(applyAgentOpenBefore({ ...openRequest, purpose: "history" }, settings, tool, homeDir), undefined);
  assert.equal(applyAgentOpenBefore({ ...openRequest, background: true }, settings, tool, homeDir), undefined);
  const result = applyAgentOpenBefore({ ...openRequest, appendSystemPrompt: ["Existing prompt"] }, settings, tool, homeDir, codexCatalog);
  assert.deepEqual(result?.tools, [tool]);
  assert.equal(result?.tools[0].name, "team_get_roster");
  assert.equal(result?.appendSystemPrompt?.[0], "Existing prompt");
  const prompt = result?.appendSystemPrompt?.[1] ?? "";
  assert.match(prompt, /Commander/);
  assert.match(prompt.split("### 按需角色")[0], /### 常驻团队成员[\s\S]*- 运维与部署 devops 并行 1 /);
  assert.match(prompt, /### 常驻团队成员\n.*未用可选字段省略勿传null/);
  assert.doesNotMatch(prompt, /"modeId"/);
  assert.equal(openRequest.tools.length, 0);
});

test("open injects the current Swarm capacity until the exact deadline", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, { multiplier: 3, durationHours: 2 });
  const open = () => applyAgentOpenBefore(openRequest, { ...settings, swarmMode }, tool, homeDir, codexCatalog);
  assert.match(open()?.appendSystemPrompt?.[0] ?? "", /backend 并行 6[\s\S]*### Swarm 并行模式[\s\S]*倍率 ×3/);
  t.mock.timers.tick(2 * 3_600_000);
  const baseline = applyAgentOpenBefore(openRequest, settings, tool, homeDir, codexCatalog);
  assert.deepEqual(open()?.appendSystemPrompt, baseline?.appendSystemPrompt);
});

test("open describes the shared Swarm target only when a scoped role is verified", () => {
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    concurrencyMode: "target", targetConcurrency: 1, providers: ["codex"], durationHours: null,
  });
  const open = (catalog: ProviderCatalogEntry[]) =>
    applyAgentOpenBefore(openRequest, { ...settings, swarmMode }, tool, homeDir, catalog)?.appendSystemPrompt?.[0] ?? "";
  const active = open(codexCatalog);
  assert.match(active, /backend 并行 1[\s\S]*总上限 1.*本指挥下所有运行中子智能体合计≤1，范围内角色共享总池/);
  assert.match(active, /未用可选字段省略勿传null/);
  const offline = open([]);
  assert.match(offline, /backend 并行 2[\s\S]*当前目录未确认可用 codex 模型，暂保持原模型与常规上限/);
  assert.doesNotMatch(offline, /共享总池|临时解除/);
});

test("open applies the host Freefall setting to the Commander and only the designated children", () => {
  for (const enableFreefallMcp of [false, true]) {
    const values = applyDesktopQaPatch(settings, { enabled: enableFreefallMcp });
    const commander = applyAgentOpenBefore(openRequest, values, tool, homeDir, [], [], null, undefined, "darwin");
    const prompt = commander?.appendSystemPrompt?.[0];
    assert.ok(prompt);
    assert.equal(prompt.includes("### 桌面操作（Freefall MCP）"), enableFreefallMcp);
    assert.deepEqual(commander?.tools, [tool]);
    assert.equal(commander?.mcpServers, openRequest.mcpServers);

    for (const preset of settings.presets) {
      for (const member of preset.members) {
        const labels = { ...parentLabel, [LABEL_KEYS.preset]: preset.id, [LABEL_KEYS.role]: member.roleId };
        const child = applyAgentOpenBefore({ ...openRequest, labels }, values, tool, homeDir, [], [], null, undefined, "darwin");
        assert.deepEqual(child?.appendSystemPrompt, [
          buildSubagentRolePrompt({ preset, member, cwd, enableFreefallMcp, hostPlatform: "darwin" }),
        ], member.roleId);
        assert.equal(child?.tools, openRequest.tools);
        assert.equal(child?.mcpServers, openRequest.mcpServers);
      }
    }
  }
});

test("open injects the same host QA lanes for the commander and the authorized desktop operator", (t) => {
  const values = applyDesktopQaPatch(settings, { enabled: true });
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  const desktop = createDesktopQaLockTool(() => values, homeDir, lock);
  const labels = { ...parentLabel, [LABEL_KEYS.role]: "qa" };
  for (const hostPlatform of ["darwin", "win32", "linux", "other"] as const) {
    const { commanderLine, qaOperatorLead, scoringChannels } = describeHostQaLanes(hostPlatform);
    const commander = applyAgentOpenBefore(openRequest, values, tool, homeDir, [], [], null, desktop, hostPlatform);
    const qa = applyAgentOpenBefore({ ...openRequest, labels }, values, tool, homeDir, [], [], null, desktop, hostPlatform);
    assert.ok(commander?.appendSystemPrompt?.[0].includes(commanderLine));
    assert.ok(qa?.appendSystemPrompt?.[0].includes(qaOperatorLead));
    assert.ok(qa?.appendSystemPrompt?.[0].includes(scoringChannels));
    assert.deepEqual(commander?.tools, [tool]);
    assert.deepEqual(qa?.tools, [...openRequest.tools, desktop]);
  }
});

test("selecting the Blender team scopes its scene rules to the Commander and gives children their own roles", () => {
  const presetId = "default-3d-modeling";
  const metadata = { [METADATA_KEYS.presetId]: presetId };
  const [codex] = codexCatalog;
  const catalog = [{ ...codex, models: [...codex.models, luna] }];
  const commander = applyAgentOpenBefore({ ...openRequest, metadata }, settings, tool, homeDir, catalog);
  assert.match(commander?.appendSystemPrompt?.[0] ?? "", /3D 建模团队[\s\S]*Blender.*严禁并发写/);
  const fullstack = applyAgentOpenBefore(openRequest, settings, tool, homeDir, catalog);
  assert.doesNotMatch(fullstack?.appendSystemPrompt?.[0] ?? "", /Blender|art-director/);

  const created = applyAgentCreateBefore({
    ...createScope,
    config: { provider: "codex", cwd }, metadata: { ...metadata, [METADATA_KEYS.roleId]: "exporter" },
  }, settings, homeDir, catalog);
  assert.equal(created?.config.model, "gpt-6-luna");
  assert.equal(created?.config.thinkingOptionId, "high");
  assert.equal(created?.config.modeId, undefined);
  for (const [role, expected] of [
    ["exporter", /仅在收到明确验收与导出目标后执行收尾流程/],
    ["art-director", /绝不执行修改场景、编辑或删除文件的写操作/],
    ["scene-scout", /仅以只读方式检索 \.blend 场景结构/],
  ] as const) {
    const labels = { ...parentLabel, [LABEL_KEYS.preset]: presetId, [LABEL_KEYS.role]: role };
    const child = applyAgentOpenBefore({ ...openRequest, labels }, settings, tool, homeDir);
    assert.deepEqual(child?.tools, []);
    const prompt = child?.appendSystemPrompt?.[0] ?? "";
    assert.match(prompt, expected);
    assert.doesNotMatch(prompt, /Commander|### 补充指令|team_get_roster/);
  }
});

test("open gives identified children only role instructions and preserves the existing tool array", () => {
  const [preset] = createDefaultPresets();
  const alternate = { ...preset, id: "alternate", members: [{ ...preset.members[1], rolePrompt: "Custom role prompt" }] };
  const configured = parseTeamSettings({ presets: [preset, alternate] });
  const request = {
    ...openRequest, labels: { ...parentLabel, [LABEL_KEYS.role]: "FRONTEND", [LABEL_KEYS.preset]: "alternate" },
    title: "[qa] task", metadata: { [METADATA_KEYS.roleId]: "backend", [METADATA_KEYS.presetId]: preset.id },
  };
  const result = applyAgentOpenBefore(request, configured, tool, homeDir, codexCatalog);
  assert.equal(result?.tools, request.tools);
  assert.match(result?.appendSystemPrompt?.[0] ?? "", /前端开发[\s\S]*Custom role prompt/);
  assert.doesNotMatch(result?.appendSystemPrompt?.[0] ?? "", /Commander|team_get_roster/);
  assert.equal(applyAgentOpenBefore({ ...openRequest, labels: parentLabel }, settings, tool, homeDir, codexCatalog), undefined);
  assert.equal(applyAgentOpenBefore({
    ...openRequest,
    labels: { ...parentLabel, [LABEL_KEYS.role]: "backend" },
    cwd: `${homeDir}/src/ignored`,
  }, parseTeamSettings({ excludedDirectories: ["~/src"] }), tool, homeDir, codexCatalog), undefined);
  assert.equal(applyAgentOpenBefore(request, { ...configured, enabled: false }, tool, homeDir, codexCatalog), undefined);
});

test("open respects an explicit session opt-out and exclusions", () => {
  const excluded = parseTeamSettings({ excludedDirectories: ["~/src/"] });
  assert.equal(applyAgentOpenBefore(openRequest, excluded, tool, homeDir, codexCatalog), undefined);
  const request = { ...openRequest, metadata: { [METADATA_KEYS.teamEnabled]: false } };
  assert.equal(applyAgentOpenBefore(request, settings, tool, homeDir, codexCatalog), undefined);
  const override = { ...request, metadata: { [METADATA_KEYS.teamEnabled]: true } };
  assert.deepEqual(applyAgentOpenBefore(override, excluded, tool, homeDir, codexCatalog)?.tools, [tool]);
});

test("advisor children receive read-only advice instructions without commander tools", () => {
  const request = { ...openRequest, labels: { ...parentLabel, [LABEL_KEYS.role]: "advisor" } };
  const result = applyAgentOpenBefore(request, settings, tool, homeDir, codexCatalog);
  assert.deepEqual(result?.tools, []);
  const prompt = result?.appendSystemPrompt?.[0] ?? "";
  assert.match(prompt, /架构顾问[\s\S]*独立第二意见/);
  assert.match(prompt, /绝不编辑、创建或删除任何文件/);
  assert.doesNotMatch(prompt, /Commander|team_get_roster|team_update_member_model/);
});

test("open uses quoted role and preset labels ahead of conflicting creation metadata", () => {
  const [preset] = createDefaultPresets();
  const alternate = {
    ...preset, id: "audit", members: preset.members.map((member) => member.roleId === "advisor"
      ? { ...member, rolePrompt: `${member.rolePrompt}\nUse the audit checklist.` } : member),
  };
  const configured = parseTeamSettings({ presets: [preset, alternate] });
  const auditPreset = configured.presets[1];
  const advisor = auditPreset.members.find(({ roleId }) => roleId === "advisor");
  assert.ok(advisor);
  const request = {
    ...openRequest,
    labels: { ...parentLabel, [`"${LABEL_KEYS.role}"`]: " advisor ", [`"${LABEL_KEYS.preset}"`]: " audit " },
    metadata: { [METADATA_KEYS.roleId]: "backend", [METADATA_KEYS.presetId]: preset.id },
    appendSystemPrompt: ["Existing prompt"],
  };
  const result = applyAgentOpenBefore(request, configured, tool, homeDir);
  assert.deepEqual(result?.appendSystemPrompt, ["Existing prompt", buildSubagentRolePrompt({ preset: auditPreset, member: advisor, cwd })]);
  assert.equal(result?.tools, request.tools);
});

test("open falls back to a child title when role labels and metadata are absent", () => {
  const request = { ...openRequest, labels: parentLabel, title: "[advisor] 深度审计" };
  const result = applyAgentOpenBefore(request, settings, tool, homeDir);
  assert.deepEqual(result?.tools, []);
  const prompt = result?.appendSystemPrompt?.[0] ?? "";
  assert.match(prompt, /架构顾问[\s\S]*绝不编辑、创建或删除任何文件/);
  assert.match(prompt, /不反向订阅/);
  assert.doesNotMatch(prompt, /notifyOnFinish/);
  assert.doesNotMatch(prompt, /Commander|team_get_roster|team_update_member_model/);
});

test("DevOps children prefer Astra with medium thinking, receive deployment instructions and inherit the session permission mode", () => {
  const createRequest = {
    ...createScope,
    config: { provider: "codex", cwd, title: "[devops] 发布" },
    metadata: { [METADATA_KEYS.roleId]: "devops" },
  };
  const [codex] = codexCatalog;
  const catalog = [{ ...codex, models: [...codex.models, luna, astra] }];
  const created = applyAgentCreateBefore(createRequest, settings, homeDir, catalog);
  assert.deepEqual(created?.config, {
    ...createRequest.config,
    model: "gpt-6.3-astra",
    thinkingOptionId: "medium",
    providerOptions: { service_tier: "default" },
  });
  const result = applyAgentOpenBefore({
    ...openRequest, labels: { ...parentLabel, [LABEL_KEYS.role]: "devops" }, metadata: created?.metadata ?? {},
  }, settings, tool, homeDir, catalog);
  assert.deepEqual(result?.tools, []);
  const prompt = result?.appendSystemPrompt?.[0] ?? "";
  assert.match(prompt, /运维与部署（`devops`）[\s\S]*CI\/CD/);
  assert.match(prompt, /仅在收到明确验收通过与部署目标后执行构建、发布与上线流程/);
  assert.match(prompt, /密钥边界与回滚预案.*禁止修改无关业务代码或泄漏敏感凭证.*健康检查与冒烟验证.*回滚方式/);
  assert.doesNotMatch(prompt, /Commander|team_get_roster|team_update_member_model/);
});

test("roster returns current settings, native create parameters and live team children across pages", async () => {
  const backendLabels = { ...parentLabel, [LABEL_KEYS.role]: "backend" };
  const agent = (id: string, fields: Partial<PaseoAgent> = {}) => ({
    id, cwd, workspaceId, provider: "codex", title: `[backend] ${id}`, status: "idle", labels: backendLabels,
    model: "auto/gpt-6.2-sol", currentModeId: "full-access", updatedAt: "2026-11-23T00:00:00.000Z", ...fields,
  });
  const seenCursors: (string | undefined)[] = [];
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: commanderSnapshot("commander", cwd, workspaceId) }) }),
      list: async ({ page, filter }: HostAgentListOptions) => {
      if (!filter?.labels) return { entries: [], pageInfo: { nextCursor: null } };
      assert.ok(page);
      assert.deepEqual(filter, {
        labels: parentLabel, statuses: ["initializing", "idle", "running", "error", "closed"],
      });
      seenCursors.push(page.cursor);
      assert.equal(page.limit, 200);
      const entries = page.cursor ? [agent("live")] : [
        agent("other-workspace", { workspaceId: "workspace-2" }),
        agent("outside-team", { labels: { ...backendLabels, [PARENT_AGENT_ID_LABEL]: "unrelated" } }),
        agent("root", { labels: {} }),
        agent("archived", { archivedAt: "2026-11-22" }),
        agent("closed", { status: "closed" }),
        agent("helper", { background: true }),
        agent("unassigned", { labels: parentLabel, title: "misc" }),
      ];
      return { entries: entries.map((item) => ({ agent: item })), pageInfo: { nextCursor: page.cursor ? null : "next" } };
    } },
  } as unknown as PaseoApi;
  const [preset] = createDefaultPresets();
  let currentSettings = settings;
  const liveTool = createRosterTool(() => currentSettings, homeDir, { ensureFresh: async () => codexCatalog });
  currentSettings = parseTeamSettings({ defaultPresetId: "updated", presets: [{ ...preset, id: "updated" }] });
  const context = {
    notifications,
    paseo, signal: new AbortController().signal,
    agent: { id: "commander", workspaceId, parentAgentId: null, provider: "codex", cwd, title: null, background: false, metadata: {} },
  };
  const result = await liveTool.execute({}, context);
  const roster = result.structuredContent as {
    presetId: string; members: { roleId: string; enabled: boolean; createAgentParams: unknown; idleCount: number }[];
    agents: { agentId: string }[]; agentListError: string | null;
  };
  assert.deepEqual(seenCursors, [undefined, "next"]);
  assert.equal(roster.presetId, "updated");
  assert.deepEqual(roster.members.map(({ roleId, enabled }) => [roleId, enabled]), [
    ["backend", true], ["frontend", true], ["advisor", true], ["devops", true],
    ["reviewer", false], ["qa", false], ["explorer", false],
  ]);
  assert.deepEqual(roster.members[0].createAgentParams, {
    provider: "codex/auto/gpt-6.2-sol",
    settings: { thinkingOptionId: "xhigh", features: { service_tier: "default" } },
    labels: { [LABEL_KEYS.role]: "backend", [LABEL_KEYS.preset]: "updated" }, recommendedTitlePrefix: "[backend] ",
  });
  assert.deepEqual(roster.members[2].createAgentParams, {
    provider: "codex/auto/gpt-6.2-sol",
    settings: { thinkingOptionId: "xhigh", features: { service_tier: "default" } },
    labels: { [LABEL_KEYS.role]: "advisor", [LABEL_KEYS.preset]: "updated" }, recommendedTitlePrefix: "[advisor] ",
  });
  assert.deepEqual(roster.agents.map(({ agentId }) => agentId), ["other-workspace", "live"]);
  assert.match(result.text ?? "", /\n可归档 1 个（archive_agent）：closed\(closed\)$/);
  assert.equal(roster.agentListError, null);
  assert.match(result.text ?? "", /团队成员[\s\S]*codex\/auto\/gpt-6\.2-sol[\s\S]*`live`/);
  assert.doesNotMatch(result.text ?? "", /"modeId"/);

  const unavailable = { agents: { ref: paseo.agents.ref, list: async () => { throw new Error("agent list unavailable"); } } } as unknown as PaseoApi;
  const degraded = await liveTool.execute({}, { ...context, paseo: unavailable });
  assert.match(degraded.text ?? "", /读取子智能体列表失败/);
  assert.doesNotMatch(JSON.stringify(degraded), /agent list unavailable/);
  const withoutObservedAgents = roster.members.map((member) => ({ ...member, idleCount: 0, availableSlots: 0 }));
  assert.deepEqual(degraded.structuredContent, {
    ...roster, members: withoutObservedAgents, agents: [], agentListError: "agent-list-unavailable",
  });
});

const syncCatalog: ProviderCatalogEntry[] = [
  {
    ...codexCatalog[0],
    models: [
      ...codexCatalog[0].models,
      { id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [{ id: "high", label: "High" }] },
      { id: "hidden-model", label: "Hidden", isSelectable: false, thinkingOptions: [] },
    ],
  },
  {
    provider: "claude", label: "Claude", enabled: true, status: "ready", defaultModeId: "bypassPermissions",
    modes: [{ id: "bypassPermissions", label: "Bypass" }], controls: [],
    models: [{ id: "claude-sonnet", label: "Sonnet", thinkingOptions: [{ id: "high", label: "High" }] }],
  },
];

test("create, open and model updates keep base models and limits after a provider cache invalidation", async (t) => {
  const cache = createProviderCatalogCache(homeDir);
  t.after(() => cache.dispose());
  const [preset] = createDefaultPresets();
  preset.members[0] = { ...preset.members[0], provider: "codex", model: "gpt-5.4" };
  preset.members[1] = { ...preset.members[1], provider: "claude", model: "claude-sonnet" };
  const fixture = setupSyncTools();
  const { paseo } = fixture.context;
  let invalidate!: () => void;
  let offline = false;
  Object.assign(paseo, { providers: {
    subscribe(callback: () => void) { invalidate = callback; return () => {}; },
    snapshot: async () => {
      if (offline) throw new Error("snapshot failed");
      return { entries: syncCatalog, generatedAt: "2026-12-01" };
    },
    listControls: async () => ({ controls: [] }),
  } });
  const warm = await cache.ensureFreshDetailed(paseo, { cwd });
  assert.equal(warm.fresh, true);
  offline = true;
  invalidate();
  for (const providerPolicy of ["filter", "override"] as const) {
    const swarmMode = buildSwarmModeTogglePatch(undefined, true, { providers: ["codex"], providerPolicy, durationHours: null });
    const values = { ...settings, presets: [preset], swarmMode };
    const catalog = await cache.ensureFreshDetailed(paseo, { cwd });
    assert.equal(catalog.providers, warm.providers);
    assert.equal(catalog.fresh, false);
    const prompt = applyAgentOpenBefore(openRequest, values, tool, homeDir, catalog)?.appendSystemPrompt?.[0] ?? "";
    assert.match(prompt, /backend 并行 2.*codex\/gpt-5\.4/);
    assert.match(prompt, /frontend 并行 2.*claude\/claude-sonnet/);
    assert.doesNotMatch(prompt, /已将非|Swarm临时切至/);
    if (providerPolicy === "override") assert.match(prompt, /当前目录未确认可用 codex 模型，暂保持原模型与常规上限/);
    const create = (roleId: string) => applyAgentCreateBefore({
      ...createScope, config: { provider: "codex", cwd }, metadata: { [METADATA_KEYS.roleId]: roleId },
    }, values, homeDir, catalog);
    assert.equal(create("backend")?.config.model, "gpt-5.4");
    assert.equal(create("frontend"), undefined);

    const update = createUpdateMemberModelTool(() => values, homeDir, cache);
    const saved = readSyncResult(await update.execute({ roleId: "backend", provider: "claude/claude-sonnet" }, fixture.context));
    assert.partialDeepStrictEqual(saved.resolvedMembers[0], { provider: "claude", maxConcurrency: 2 });
    assert.equal(saved.affectedAgents[0].targetProviderModel, "claude/claude-sonnet");
    const cleared = readSyncResult(await update.execute({ roleId: "backend", clear: true }, fixture.context));
    assert.partialDeepStrictEqual(cleared.resolvedMembers[0], { provider: "codex", model: "gpt-5.4", maxConcurrency: 2 });
  }
});

test("create and open follow the live Swarm provider policy and discard drift plans after expiry or a scope change", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const filter = buildSwarmModeTogglePatch(undefined, true, { providers: ["codex"], durationHours: 2 });
  const override = { ...filter, providerPolicy: "override" as const };
  const request = { ...createScope, config: { provider: "codex", cwd }, metadata: { [METADATA_KEYS.roleId]: "frontend" } };
  const create = (swarmMode: typeof filter) => applyAgentCreateBefore(request, { ...settings, swarmMode }, homeDir, syncCatalog);
  assert.equal(create(filter), undefined);
  assert.deepEqual(create(override), {
    ...request,
    config: { ...request.config, model: "auto/gpt-6.2-sol", thinkingOptionId: "xhigh", providerOptions: { service_tier: "default" } },
    metadata: { ...request.metadata, [METADATA_KEYS.presetId]: "default-fullstack" },
  });
  const fixture = setupSyncTools();
  const swarmMode = resolveSwarmModeState(override);
  const [preset] = createDefaultPresets();
  preset.members[0] = { ...preset.members[0], provider: "codex", model: "gpt-5.4" };
  const { resolved } = resolvePresetMembers(preset, syncCatalog, openRequest.provider, swarmMode);
  const driftedSubagents = await listCommanderDriftedSubagents(
    fixture.context.paseo, openRequest.agentId, resolved, preset.id, { catalogProviders: syncCatalog },
  );
  assert.deepEqual(driftedSubagents.map(item => item.agentId), ["child"]);
  const open = (current: typeof filter) => applyAgentOpenBefore(openRequest, { ...settings, presets: [preset], swarmMode: current },
    tool, homeDir, syncCatalog, { swarmMode, driftedSubagents })?.appendSystemPrompt?.[0] ?? "";
  t.mock.timers.tick(1);
  assert.match(open(override), /frontend 并行 8.*Swarm临时切至codex[\s\S]*待自动同步[\s\S]*临时改用提供商：codex/);
  const filtered = open(filter);
  assert.match(filtered, /frontend 并行 2[\s\S]*仅限提供商：codex/);
  assert.doesNotMatch(filtered, /待自动同步|Swarm临时切至/);
  assert.doesNotMatch(open({ ...override, providers: ["claude"] }), /待自动同步/);
  t.mock.timers.tick(7_200_000 - 1);
  assert.equal(create(override), undefined);
  assert.doesNotMatch(open(override), /待自动同步|Swarm/);
  assert.match(open(override), /frontend 并行 2.*claude\/claude-sonnet/);
});

test("create matches exact models before provider order and applies only the chosen candidate defaults", () => {
  const [preset] = createDefaultPresets();
  const configured = parseTeamSettings({ presets: [{ ...preset, members: [{
    ...preset.members[0], provider: "codex", model: "auto/gpt-6.2-sol", modeId: "full-access", thinkingOptionId: "xhigh",
    additionalModels: [
      { provider: "codex", model: "gpt-5.4", modeId: "auto", thinkingOptionId: "high", features: { trace: true, service_tier: "default" } },
      { provider: "claude", model: "claude-sonnet", modeId: "bypassPermissions", thinkingOptionId: "high", features: { compact: false } },
    ],
  }] }] });
  const metadata = { [METADATA_KEYS.roleId]: "backend" };
  const create = (config: PluginHookRequests["agent.create.before"]["config"]) =>
    applyAgentCreateBefore({ ...createScope, config, metadata }, configured, homeDir, syncCatalog)?.config;
  const exact = { provider: "CODEX", cwd, model: "gpt-5.4", providerOptions: { trace: false } };
  assert.deepEqual(create(exact), { ...exact, modeId: "auto", thinkingOptionId: "high", providerOptions: { trace: false, service_tier: "default" } });
  assert.deepEqual(create({ provider: "codex", cwd }), {
    provider: "codex", cwd, model: "auto/gpt-6.2-sol", modeId: "full-access", thinkingOptionId: "xhigh",
  });
  assert.deepEqual(create({ provider: "Claude", cwd }), {
    provider: "Claude", cwd, model: "claude-sonnet", modeId: "bypassPermissions", thinkingOptionId: "high", providerOptions: { compact: false },
  });
  assert.equal(create({ provider: "another", cwd }), undefined);
  assert.equal(create({ provider: "codex", cwd, model: "pool-external" }), undefined);
  const overridden = applyAgentCreateBefore({
    ...createScope,
    config: { provider: "codex", cwd },
    metadata: { ...metadata, [METADATA_KEYS.memberOverrides]: { backend: { provider: "claude", model: "claude-sonnet" } } },
  }, configured, homeDir, syncCatalog);
  assert.equal(overridden, undefined);
});

test("roster outputs candidate text and preserves the same pool in tool results and snapshots", async () => {
  const providers: ProviderCatalogEntry[] = [
    { ...codexCatalog[0], models: [
      ...codexCatalog[0].models,
      { ...codexCatalog[0].models[0], id: "auto/gpt-6.2-astra", isDefault: false },
      astra,
      luna,
    ] },
    {
      ...codexCatalog[0], provider: "antigravity", label: "Antigravity", controls: [],
      models: [{ id: "gemini-4-carbon", label: "Carbon", thinkingOptions: [{ id: "high", label: "High" }] }],
    },
  ];
  const snapshots: RosterSnapshot[] = [];
  const rosterTool = createRosterTool(() => settings, homeDir, { ensureFresh: async () => providers }, {
    record: (_agentId, { snapshot }) => { snapshots.push(snapshot); },
  });
  const paseo = { agents: { ref: () => ({ refresh: async () => ({ agent: commanderSnapshot("commander", cwd, workspaceId) }) }), list: async () => ({ entries: [], pageInfo: { nextCursor: null } }) } } as unknown as PaseoApi;
  const result = await rosterTool.execute({}, {
    notifications,
    paseo, signal: new AbortController().signal,
    agent: { id: "commander", workspaceId, parentAgentId: null, provider: "codex", cwd, title: null, background: false, metadata: {} },
  });
  const { members, presetName } = readRosterResult(result);
  assert.equal(presetName, settings.presets[0].name);
  const pool = [
    { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "max", modeId: "", features: { service_tier: "default" } },
    { provider: "antigravity", model: "gemini-4-carbon", thinkingOptionId: "high", modeId: "", features: {} },
  ];
  assert.deepEqual(members.find(({ roleId }) => roleId === "advisor")?.poolModels, pool);
  for (const roleId of ["backend", "reviewer", "qa"]) {
    assert.deepEqual(members.find((member) => member.roleId === roleId)?.poolModels, [{ ...pool[0], thinkingOptionId: "xhigh" }], roleId);
  }
  assert.deepEqual(members.find(({ roleId }) => roleId === "devops")?.poolModels, [
    { ...pool[0], thinkingOptionId: "medium" },
  ]);
  assert.deepEqual(snapshots[0]?.members.find(({ roleId }) => roleId === "advisor")?.poolModels, pool);
  assert.deepEqual(extractEmbeddedRosterOutput(result).snapshot, snapshots[0]);
  assert.match(result.text ?? "", /架构顾问（`advisor`，常驻，auto-matched）/);
  assert.match(result.text ?? "", /代码审查官（`reviewer`，按需，auto-matched）/);
  assert.match(result.text ?? "", /同模型并行复用主模型.*限流.*不可用.*深度推演.*异构会诊.*`provider` 和 `settings`/);
  assert.match(result.text ?? "", /- 候选 2：`\{"provider":"antigravity\/gemini-4-carbon","settings":\{"thinkingOptionId":"high"\}\}`/);
  assert.doesNotMatch(result.text ?? "", /"modeId"/);
});

type AgentMetadata = NonNullable<PaseoAgent["metadata"]>;
type ToolResult = Awaited<ReturnType<ReturnType<typeof createUpdateMemberModelTool>["execute"]>>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function setupSyncTools(values = settings, initialMetadata: AgentMetadata = {}, providers = syncCatalog) {
  let currentSettings = values;
  let metadata: AgentMetadata | undefined = { retained: true, ...initialMetadata };
  let listError = false;
  let beforeWrite: (() => Promise<void>) | undefined;
  let beforeCatalog: (() => Promise<void>) | undefined;
  const patches: AgentMetadata[] = [];
  const [preset] = values.presets;
  const agent = (id: string, overrides: Partial<PaseoAgent> = {}) => ({
    id, cwd, workspaceId, status: "idle" as const, title: id, background: false, provider: "codex",
    model: "auto/gpt-6.2-sol", thinkingOptionId: "xhigh", currentModeId: "full-access",
    labels: { ...parentLabel, [LABEL_KEYS.role]: "backend", [LABEL_KEYS.preset]: preset.id },
    options: { service_tier: "default", trace: true },
    updatedAt: "2026-11-23T00:00:00.000Z", ...overrides,
  });
  const children = [
    agent("child", { workspaceId: "other-worktree" }),
    agent("front-child", { labels: { ...parentLabel, [LABEL_KEYS.role]: "frontend" } }),
    agent("other-commander-child", { labels: { [PARENT_AGENT_ID_LABEL]: "other-commander", [LABEL_KEYS.role]: "backend" } }),
    agent("closed", { status: "closed" }),
    agent("archived", { archivedAt: "2026-11-23T00:00:00.000Z" }),
    agent("background", { background: true }),
  ];
  const paseo = {
    agents: {
      ref(id: string) {
        assert.equal(id, "commander");
        return {
          refresh: async () => ({ agent: agent(id, { labels: {}, metadata }) }),
          async setMetadata(patch: AgentMetadata) {
            assert.deepEqual(Object.keys(patch), [METADATA_KEYS.memberOverrides]);
            await beforeWrite?.();
            patches.push(patch);
            metadata = { ...metadata, ...patch };
            if (patch[METADATA_KEYS.memberOverrides] === null) delete metadata[METADATA_KEYS.memberOverrides];
          },
        };
      },
      list: async () => {
        if (listError) throw new Error("agent directory unavailable");
        return { entries: children.map((child) => ({ agent: child })), pageInfo: { nextCursor: null } };
      },
    },
  } as unknown as PaseoApi;
  const context = {
    notifications,
    paseo, signal: new AbortController().signal,
    agent: { id: "commander", workspaceId, parentAgentId: null, provider: "codex", cwd, title: null, background: false, metadata: initialMetadata },
  };
  const cache = { ensureFreshDetailed: async () => { await beforeCatalog?.(); return { providers, fresh: true }; } };
  const updateTool = createUpdateMemberModelTool(() => currentSettings, homeDir, cache);
  const rosterTool = createRosterTool(() => currentSettings, homeDir, cache);
  return {
    context, patches, updateTool, getMetadata: () => metadata, failListing: () => { listError = true; },
    beforeWrite: (callback: () => Promise<void>) => { beforeWrite = callback; },
    beforeCatalog: (callback: () => Promise<void>) => { beforeCatalog = callback; },
    omitMetadata: () => { metadata = undefined; },
    saveSettings: (next: typeof currentSettings) => { currentSettings = next; },
    update: (input: unknown) => updateTool.execute(input, context),
    roster: () => rosterTool.execute({}, context),
  };
}

function readRosterResult(result: Awaited<ReturnType<ReturnType<typeof createRosterTool>["execute"]>>) {
  assert.equal(result.isError, undefined, result.text ?? "");
  const output = result.structuredContent as Pick<RosterSnapshot, "presetName" | "members"> & {
    sessionMemberOverrides: Record<string, unknown>;
  };
  assert.equal(Object.hasOwn(output, "resolvedMembers"), false);
  assert.equal(Object.hasOwn(output, "preset"), false);
  return output;
}

function readSyncResult(result: ToolResult) {
  assert.equal(result.isError, undefined, result.text ?? "");
  return result.structuredContent as {
    sessionMemberOverrides: Record<string, { provider: string; model: string; thinkingOptionId?: string; features?: Record<string, unknown>; baseFingerprint?: string }>;
    resolvedMembers: { roleId: string; overriddenInSession: boolean; modeId: string }[];
    affectedAgents: { agentId: string; syncStatus: string; targetProviderModel: string; updateAgentParams: unknown; createAgentParams: unknown }[];
    agentListError: string | null;
  };
}

test("team_update_member_model saves the requested model while reporting the temporary Swarm target", async () => {
  const swarmMode = buildSwarmModeTogglePatch(undefined, true, {
    durationHours: null, providers: ["codex"], providerPolicy: "override",
  });
  const fixture = setupSyncTools({ ...settings, swarmMode });
  const response = await fixture.update({ roleId: "backend", provider: "claude/claude-sonnet" });
  const result = readSyncResult(response);
  assert.match(response.text!.split("\n")[0], /claude\/claude-sonnet/);
  assert.equal(result.sessionMemberOverrides.backend.provider, "claude");
  assert.partialDeepStrictEqual(result.resolvedMembers[0], {
    overriddenInSession: true, configuredProvider: "claude", provider: "codex", model: "auto/gpt-6.2-sol",
    swarmProviderOverridden: true, maxConcurrency: 8,
  });
  assert.partialDeepStrictEqual(result.affectedAgents[0], { syncStatus: "in-sync", targetProviderModel: "codex/auto/gpt-6.2-sol" });
  fixture.saveSettings(settings);
  const restored = readRosterResult(await fixture.roster()).members[0];
  assert.partialDeepStrictEqual(restored, { provider: "claude", model: "claude-sonnet", maxConcurrency: 2, overriddenInSession: true });
  assert.equal(Object.hasOwn(restored, "swarmProviderOverridden"), false);
});

test("saved session overrides use the base preset fingerprint and the live roster picks up settings edits", async () => {
  const fixture = setupSyncTools();
  const saved = readSyncResult(await fixture.update({ roleId: "backend", provider: "claude/claude-sonnet" }));
  const baseFingerprint = computeMemberConfigFingerprint(settings.presets[0].members[0]);
  assert.equal(saved.sessionMemberOverrides.backend.baseFingerprint, baseFingerprint);
  const editedOverride = readSyncResult(await fixture.update({ roleId: "backend", provider: "codex/auto/gpt-6.2-sol" }));
  assert.equal(editedOverride.sessionMemberOverrides.backend.baseFingerprint, baseFingerprint);

  const [preset] = createDefaultPresets();
  preset.members[0] = { ...preset.members[0], provider: "codex", model: "gpt-5.4" };
  fixture.saveSettings(parseTeamSettings({ presets: [preset] }));
  const live = await fixture.roster();
  const data = readRosterResult(live);
  assert.equal(data.sessionMemberOverrides.backend, undefined);
  assert.equal(data.members[0].overriddenInSession, false);
  assert.match(live.text ?? "", /目标 `codex\/gpt-5\.4`[\s\S]*空闲漂移实例可在下次派发前/);
  assert.equal(fixture.patches.length, 2);
  const unrelated = readSyncResult(await fixture.update({ roleId: "frontend", provider: "auto" }));
  assert.deepEqual(Object.keys(unrelated.sessionMemberOverrides), ["frontend"]);
  assert.equal(fixture.patches.length, 3);
});

test("the opening drift lookup is read-only, commander-scoped and bounded even if the host stalls", async () => {
  const [preset] = createDefaultPresets();
  preset.members[0] = { ...preset.members[0], provider: "codex", model: "gpt-5.4" };
  const fixture = setupSyncTools();
  const commanderId = fixture.context.agent.id;
  const { resolved } = resolvePresetMembers(preset, syncCatalog);
  const drift = await listCommanderDriftedSubagents(fixture.context.paseo, commanderId, resolved, preset.id);
  assert.deepEqual(drift.map(({ agentId, syncStatus }) => [agentId, syncStatus]), [["child", "update-in-place"], ["front-child", "replace-provider"]]);
  assert.equal(fixture.patches.length, 0);
  let finish!: () => void;
  let pages = 0;
  const stalled = { agents: { list: async () => {
    pages++;
    await new Promise<void>((resolve) => { finish = resolve; });
    return { entries: [], pageInfo: { nextCursor: "next" } };
  } } } as unknown as PaseoApi;
  assert.deepEqual(await listCommanderDriftedSubagents(stalled, commanderId, resolved, preset.id, { timeoutMs: 1 }), []);
  finish();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(pages, 1);
  fixture.failListing();
  assert.deepEqual(await listCommanderDriftedSubagents(fixture.context.paseo, commanderId, resolved, preset.id), []);
});

test("updating the session model persists only override metadata and reports same-provider drift to the live roster", async () => {
  const fixture = setupSyncTools();
  const result = await fixture.update({ roleId: " BACKEND ", provider: "codex/gpt-5.4", thinkingOptionId: "high", features: { trace: false } });
  const data = readSyncResult(result);
  assert.equal(fixture.getMetadata()?.retained, true);
  assert.equal(data.sessionMemberOverrides.backend.model, "gpt-5.4");
  assert.equal(data.sessionMemberOverrides.backend.provider, "codex");
  assert.equal(Object.hasOwn(data.sessionMemberOverrides.backend, "modeId"), false);
  assert.equal(data.resolvedMembers.find(({ roleId }) => roleId === "backend")?.overriddenInSession, true);
  assert.equal(settings.presets[0].members[0].provider, "auto");
  assert.deepEqual(data.affectedAgents.map(({ agentId }) => agentId), ["child"]);
  const { syncStatus, targetProviderModel, updateAgentParams, createAgentParams } = data.affectedAgents[0];
  assert.equal(syncStatus, "update-in-place");
  assert.equal(targetProviderModel, "codex/gpt-5.4");
  assert.deepEqual(updateAgentParams, { agentId: "child", settings: { model: "gpt-5.4", thinkingOptionId: "high", features: { trace: false } } });
  assert.equal(createAgentParams, null);
  assert.match(result.text ?? "", /`update_agent` 参数/);

  const rosterResult = await fixture.roster();
  const roster = rosterResult.structuredContent as {
    sessionMemberOverrides: unknown; agents: { agentId: string; syncStatus?: string; updateAgentParams?: unknown }[];
  };
  assert.deepEqual(roster.sessionMemberOverrides, data.sessionMemberOverrides);
  assert.deepEqual(roster.agents.find(({ agentId }) => agentId === "child")?.updateAgentParams, updateAgentParams);
  const otherChild = roster.agents.find(({ agentId }) => agentId === "other-commander-child");
  assert.equal(otherChild, undefined);
  assert.match(rosterResult.text ?? "", /当前 `codex\/auto\/gpt-6\.2-sol`[\s\S]*`update-in-place` · 目标 `codex\/gpt-5\.4`/);

  const sameModel = readSyncResult(await fixture.update({ roleId: "backend", model: "gpt-5.4" }));
  assert.equal(sameModel.sessionMemberOverrides.backend.thinkingOptionId, "high");
  assert.deepEqual(sameModel.sessionMemberOverrides.backend.features, { trace: false });
  const modelOnly = readSyncResult(await fixture.update({ roleId: "backend", model: "auto/gpt-6.2-sol" }));
  assert.equal(modelOnly.sessionMemberOverrides.backend.model, "auto/gpt-6.2-sol");
  assert.equal(modelOnly.sessionMemberOverrides.backend.thinkingOptionId, undefined);
  assert.equal(modelOnly.sessionMemberOverrides.backend.features, undefined);
  const resetOptions = readSyncResult(await fixture.update({ roleId: "backend", model: "gpt-5.4", thinkingOptionId: null, features: null }));
  assert.equal(Object.hasOwn(resetOptions.sessionMemberOverrides.backend, "thinkingOptionId"), false);
  assert.equal(Object.hasOwn(resetOptions.sessionMemberOverrides.backend, "features"), false);
});

test("only an exact preset slot contributes a mode and all sync plans leave permission unset", async () => {
  const [preset] = createDefaultPresets();
  preset.members[0] = { ...preset.members[0], provider: "codex", model: "auto/gpt-6.2-sol", modeId: "full-access" };
  const fixture = setupSyncTools(parseTeamSettings({ presets: [preset] }));
  const response = await fixture.update({ roleId: "backend", provider: "codex", model: "auto/gpt-6.2-sol" });
  const exact = readSyncResult(response);
  assert.equal(exact.resolvedMembers[0].modeId, "full-access");
  assert.match(response.text!.split("\n")[0], /codex\/auto\/gpt-6\.2-sol.*modeId.*full-access/);
  const same = readSyncResult(await fixture.update({ roleId: "backend", provider: "codex", model: "gpt-5.4" }));
  assert.equal(same.resolvedMembers[0].modeId, "");
  assert.deepEqual(same.affectedAgents[0].updateAgentParams, { agentId: "child", settings: { model: "gpt-5.4", thinkingOptionId: null } });

  const replacement = await fixture.update({ roleId: "backend", provider: "claude/claude-sonnet", thinkingOptionId: "high" });
  const cross = readSyncResult(replacement);
  assert.equal(cross.resolvedMembers[0].modeId, "");
  assert.equal(cross.affectedAgents[0].syncStatus, "replace-provider");
  assert.equal(cross.affectedAgents[0].updateAgentParams, null);
  assert.deepEqual(cross.affectedAgents[0].createAgentParams, {
    provider: "claude/claude-sonnet", settings: { thinkingOptionId: "high" },
    labels: { [LABEL_KEYS.role]: "backend", [LABEL_KEYS.preset]: preset.id }, recommendedTitlePrefix: "[backend] ",
  });
  assert.match(replacement.text ?? "", /交接上下文摘要，接管后归档旧会话/);
  assert.doesNotMatch(JSON.stringify(replacement), /保留旧会话/);

  const automatic = readSyncResult(await fixture.update({ roleId: "backend", provider: "auto", model: "" }));
  assert.equal(automatic.sessionMemberOverrides.backend.provider, "auto");
  assert.equal(automatic.sessionMemberOverrides.backend.model, "");
  assert.equal(automatic.resolvedMembers[0].modeId, "");
});

test("updates to different roles serialize and clearing one or all overrides restores the preset", async () => {
  const fixture = setupSyncTools();
  const results = await Promise.all([
    fixture.update({ roleId: "backend", provider: "codex/gpt-5.4" }),
    fixture.update({ roleId: "frontend", provider: "claude/claude-sonnet" }),
  ]);
  results.forEach(readSyncResult);
  assert.deepEqual(Object.keys(fixture.getMetadata()?.[METADATA_KEYS.memberOverrides] ?? {}), ["backend", "frontend"]);
  const resetOne = readSyncResult(await fixture.update({ roleId: "BACKEND", clear: true }));
  assert.deepEqual(Object.keys(resetOne.sessionMemberOverrides), ["frontend"]);
  assert.deepEqual(resetOne.affectedAgents.map(({ agentId, syncStatus }) => [agentId, syncStatus]), [["child", "in-sync"]]);
  const resetAll = readSyncResult(await fixture.update({ clearAll: true }));
  assert.deepEqual(resetAll.sessionMemberOverrides, {});
  assert.deepEqual(resetAll.affectedAgents.map(({ agentId }) => agentId), ["front-child"]);
  assert.deepEqual(fixture.patches.at(-1), { [METADATA_KEYS.memberOverrides]: null });
  assert.deepEqual(fixture.getMetadata(), { retained: true });
  await fixture.update({ roleId: "backend", provider: "auto" });
  assert.deepEqual(readSyncResult(await fixture.update({ roleId: "backend", clear: true })).sessionMemberOverrides, {});
  assert.deepEqual(fixture.patches.at(-1), { [METADATA_KEYS.memberOverrides]: null });
});

test("panel reset serializes with tool writes and skips a canceled write waiting in the same queue", async () => {
  const fixture = setupSyncTools(settings, {
    [METADATA_KEYS.memberOverrides]: { backend: { provider: "codex", model: "gpt-5.4" } },
  });
  const started = deferred();
  const finish = deferred();
  fixture.beforeWrite(() => {
    started.resolve();
    return finish.promise;
  });
  const update = fixture.update({ roleId: "frontend", provider: "claude/claude-sonnet" });
  await started.promise;
  const { paseo, agent } = fixture.context;
  const reset = clearCommanderSessionOverrides(paseo, { agentId: agent.id, roleId: " BACKEND " }, settings, homeDir);
  const controller = new AbortController();
  const canceled = fixture.updateTool.execute({ roleId: "qa", provider: "auto" }, { ...fixture.context, signal: controller.signal });
  controller.abort();
  finish.resolve();
  const [toolResult, resetResult, canceledResult] = await Promise.all([update, reset, canceled]);
  const saved = readSyncResult(toolResult).sessionMemberOverrides.frontend;
  assert.deepEqual(resetResult, { ok: true, sessionMemberOverrides: { frontend: saved }, error: null });
  assert.deepEqual(fixture.getMetadata()?.[METADATA_KEYS.memberOverrides], { frontend: saved });
  assert.equal(canceledResult.isError, true);
  assert.match(canceledResult.text ?? "", /取消/);
  assert.equal(fixture.patches.length, 2);
});

test("a cancellation during catalog lookup prevents the queued metadata write and releases the queue", async () => {
  const fixture = setupSyncTools();
  const started = deferred();
  const finish = deferred();
  fixture.beforeCatalog(() => {
    started.resolve();
    return finish.promise;
  });
  const controller = new AbortController();
  const pending = fixture.updateTool.execute({ roleId: "backend", provider: "auto" }, { ...fixture.context, signal: controller.signal });
  await started.promise;
  controller.abort();
  finish.resolve();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.text ?? "", /取消/);
  assert.deepEqual(fixture.patches, []);
  assert.equal(readSyncResult(await fixture.update({ roleId: "backend", provider: "auto" })).sessionMemberOverrides.backend.provider, "auto");
});

test("live child sync resets cleared controls only for the catalog model those controls describe", async () => {
  const [preset] = createDefaultPresets();
  const member = { ...preset.members[0], provider: "codex", model: "auto/gpt-6.2-sol", thinkingOptionId: "xhigh" };
  const providers: ProviderCatalogEntry[] = [
    { ...syncCatalog[0], controls: [{ type: "toggle", key: "trace", label: "Trace", defaultValue: false }] },
    syncCatalog[1],
  ];
  const fixture = setupSyncTools(parseTeamSettings({ presets: [{ ...preset, members: [member] }] }), {}, providers);
  const same = readSyncResult(await fixture.update({ roleId: "backend", provider: "codex/auto/gpt-6.2-sol" }));
  assert.deepEqual(same.affectedAgents[0].updateAgentParams, { agentId: "child", settings: { features: { trace: false } } });
  const otherModel = readSyncResult(await fixture.update({ roleId: "backend", provider: "codex/gpt-5.4" }));
  assert.deepEqual(otherModel.affectedAgents[0].updateAgentParams, { agentId: "child", settings: { model: "gpt-5.4", thinkingOptionId: null } });
});

test("invalid selections, mode input, disabled scope and child callers cannot write override metadata", async () => {
  const fixture = setupSyncTools();
  for (const [input, message] of [
    [{ roleId: "other", provider: "auto" }, /backend.*frontend/],
    [{ roleId: "backend", provider: "unknown/model" }, /当前可用提供方：codex、claude/],
    [{ roleId: "backend", model: "invalid" }, /可用模型：.*gpt-5\.4/],
    [{ roleId: "backend", model: "hidden-model" }, /可用模型：.*gpt-5\.4/],
    [{ roleId: "backend", provider: "codex/gpt-5.4", thinkingOptionId: "xhigh" }, /选项：high/],
    [{ roleId: "backend", provider: "auto", modeId: "full-access" }, /modeId/],
  ] as const) {
    const result = await fixture.update(input);
    assert.equal(result.isError, true);
    assert.match(result.text ?? "", message);
  }
  for (const caller of [{ parentAgentId: "parent" }, { background: true }]) {
    assert.equal((await fixture.updateTool.execute({ clearAll: true }, {
      ...fixture.context, agent: { ...fixture.context.agent, ...caller },
    })).isError, true);
  }
  assert.deepEqual(fixture.patches, []);

  for (const disabled of [
    setupSyncTools({ ...settings, enabled: false }, { [METADATA_KEYS.teamEnabled]: true }),
    setupSyncTools(settings, { [METADATA_KEYS.teamEnabled]: false }),
    setupSyncTools(parseTeamSettings({ workspaceOverrides: { [workspaceId]: { enabled: false } } })),
  ]) {
    const result = await disabled.update({ roleId: "backend", provider: "auto" });
    assert.equal(result.isError, true);
    assert.match(result.text ?? "", /团队模式已关闭/);
    assert.deepEqual(disabled.patches, []);
  }
});

test("saved updates still succeed when the agent listing is unavailable", async () => {
  const fixture = setupSyncTools();
  fixture.failListing();
  const response = await fixture.update({
    roleId: "backend", provider: "CODEX/gpt-5.4", thinkingOptionId: "high", features: { trace: false },
  });
  const result = readSyncResult(response);
  assert.equal(result.sessionMemberOverrides.backend.model, "gpt-5.4");
  assert.deepEqual(result.affectedAgents, []);
  assert.equal(result.agentListError, "agent-list-unavailable");
  const confirmation = response.text!.split("\n")[0];
  assert.match(confirmation, /已保存.*backend.*codex\/gpt-5\.4.*thinkingOptionId.*high.*features.*trace.*false/);
  assert.doesNotMatch(confirmation, /baseFingerprint|updatedAt/);
  assert.match(response.text!, /读取子智能体列表失败/);
});

test("a live roster does not reuse an outdated tool-context override after host metadata is cleared", async () => {
  const fixture = setupSyncTools(settings, { [METADATA_KEYS.memberOverrides]: { backend: { provider: "codex", model: "gpt-5.4" } } });
  fixture.omitMetadata();
  const result = readRosterResult(await fixture.roster());
  assert.deepEqual(result.sessionMemberOverrides, {});
  assert.equal(result.members[0].overriddenInSession, false);
});

test("model-only updates look up a unique catalog owner when Auto has no role match", async () => {
  const antigravity = { ...syncCatalog[1], provider: "antigravity" };
  const fixture = setupSyncTools(settings, {}, [antigravity]);
  const missing = await fixture.update({ roleId: "frontend", model: "not-found" });
  assert.equal(missing.isError, true);
  assert.match(missing.text ?? "", /确定唯一的提供方.*`provider\/model`/);
  assert.deepEqual(fixture.patches, []);
  const match = readSyncResult(await fixture.update({ roleId: "frontend", model: "claude-sonnet" }));
  assert.equal(match.sessionMemberOverrides.frontend.provider, "antigravity");
  assert.equal(match.sessionMemberOverrides.frontend.model, "claude-sonnet");
});

test("the desktop tool is appended only for trusted operators, independent from title-based prompt recovery", () => {
  const values = applyDesktopQaPatch(settings, { enabled: true });
  const desktop = createDesktopQaLockTool(() => values, homeDir, new DesktopQaCoordinator());
  const open = (patch: Partial<typeof openRequest>, current = values) => applyAgentOpenBefore({
    ...openRequest, labels: parentLabel, title: "[qa] screen", tools: [tool], ...patch,
  }, current, tool, homeDir, [], [], null, desktop, "darwin");
  const labels = { ...parentLabel, [LABEL_KEYS.role]: "QA" };
  assert.deepEqual(open({ labels })?.tools, [tool, desktop]);
  assert.deepEqual(open({ metadata: { [METADATA_KEYS.roleId]: "qa" } })?.tools, [tool, desktop]);
  assert.deepEqual(open({ labels }, settings)?.tools, [tool]);
  assert.deepEqual(open({})?.tools, [tool]);
  assert.match(open({})!.appendSystemPrompt![0], /Freefall MCP/);
  for (const role of ["frontend", "devops", "backend"]) {
    assert.deepEqual(open({ labels: { ...parentLabel, [LABEL_KEYS.role]: role } })?.tools, [tool]);
  }
  assert.equal(open({ labels, purpose: "history" }), undefined);
  assert.equal(open({ labels, background: true }), undefined);
  assert.equal(open({ labels, metadata: { [METADATA_KEYS.teamEnabled]: false } }), undefined);
});

test("desktop tool refreshes host roles, rejects forged fields and rechecks live settings before granting access", async (t) => {
  let values = applyDesktopQaPatch(settings, { enabled: true });
  const lock = new DesktopQaCoordinator({ now: () => 100 });
  t.after(() => lock.dispose());
  const desktop = createDesktopQaLockTool(() => values, homeDir, lock);
  const agent = {
    id: "qa-1", parentAgentId: "commander", provider: "codex", title: "[qa] screen", cwd, workspaceId,
    background: false, metadata: {},
  };
  let labels: Record<string, string> = parentLabel;
  let metadata: Record<string, string> = {};
  let onRefresh = () => {};
  const timeline = { refetch: async () => ({
    agentId: agent.id, projection: "canonical", epoch: "one",
    entries: [[], { content: [{ type: "text", text: '{"mode":"background","seq":1}' },
      { type: "image", data: "YWJj" }] }].map((output, index) => ({
        turnId: "actual-turn", seqEnd: index + 1, timestamp: new Date(100).toISOString(),
        item: { type: "tool_call", status: "completed", name: index ? "freefall_observe" : "freefall_tasks",
          detail: { type: "unknown", input: {}, output } },
      })),
  }) };
  const paseo = { agents: { ref: (id: string) => ({ timeline, refresh: async () => {
    if (id === agent.parentAgentId) return { agent: commanderSnapshot(id) };
    assert.equal(id, agent.id);
    onRefresh();
    return { agent: { ...agent, labels, metadata, status: "running" } };
  } }) } } as unknown as PaseoApi;
  const call = async (input: object) => {
    const result = await desktop.execute(input, { notifications, agent, signal: new AbortController().signal, paseo });
    assert.equal(result.text, JSON.stringify(result.structuredContent));
    return result.structuredContent as {
      status: string; reason?: string; leaseToken: string; generation: number; turnId: string;
      allowed?: boolean; actAllowed?: boolean; freefallRunTaskParams?: { mode: string; text: string };
      report?: { status: string };
    };
  };
  const acquire = { action: "acquire", scenarioId: "case" };
  assert.equal(desktop.name, "team_desktop_qa_lock");
  assert.equal((await call({ ...acquire, agentId: "other" })).reason, "invalid-input");
  assert.equal((await call(acquire)).reason, "operator-required");
  labels = { ...parentLabel, [LABEL_KEYS.role]: "frontend" };
  assert.equal((await call(acquire)).reason, "operator-required");
  labels = parentLabel;
  metadata = { [METADATA_KEYS.roleId]: "qa" };
  onRefresh = () => { values = applyDesktopQaPatch(values, { enabled: false }); };
  assert.equal((await call(acquire)).reason, "desktop-qa-disabled");
  onRefresh = () => { throw new Error("disabled must not read host"); };
  assert.equal((await call(acquire)).reason, "desktop-qa-disabled");
  values = { ...applyDesktopQaPatch(values, { enabled: true }), enabled: false };
  assert.equal((await call(acquire)).reason, "desktop-qa-disabled");
  values = { ...values, enabled: true };
  onRefresh = () => {};
  lock.onAgentTurnBefore(agent.id, "actual-turn");
  assert.equal((await call({ ...acquire, turnId: "invented" })).reason, "turn-mismatch");
  const held = await call(acquire);
  assert.equal(held.status, "held");
  assert.equal(held.turnId, "actual-turn");
  const { leaseToken, generation, turnId } = held;
  assert.equal((await call({ action: "renew", leaseToken: "invalid" })).status, "blocked");
  assert.equal((await call({ action: "renew", leaseToken })).status, "held");
  const scenario = {
    scenarioId: "case", authorizationScope: "fixture", preconditions: ["Empty"], syntheticData: ["QA-9827"],
    target: { channel: "native-freefall", privateModeBound: true, syntheticMarker: "QA-9827", appName: "FixtureApp" },
    steps: [{ id: "1", description: "Check", hasSideEffect: false }],
    checkpoints: [{ id: "1", description: "Visible", requiredEvidence: ["status"] }],
    forbiddenActions: ["Send"], stopConditions: ["Wrong target"], cleanupSteps: [],
  };
  const preflight = {
    freefallRunning: true, clientConnected: true, dryRun: false, targetBound: true,
    activeTaskIds: [], unknownPendingCommands: false, mode: "background", appName: "FixtureApp",
    syntheticMarker: "QA-9827", privateModeBound: true, frameSeq: 1,
    blankFrame: false, errorLabel: false, missingPermissions: false, fullScreenPrivacy: false,
  };
  const status = { action: "status", singleStep: { purpose: "diagnose", scenario, preflight } };
  assert.equal((await call(status)).actAllowed, true);
  const capabilities = requiredFreefallTools.map((name) => ({ via: "run_code", name: "freefall__" + name }));
  const prepare = { action: "prepare_submit", leaseToken, scenario, preflight, capabilities };
  assert.equal((await call({ ...prepare, capabilities: capabilities.slice(1) })).reason, "missing-tools");
  assert.equal((await call({ ...prepare, preflight: { ...preflight, screenshot: "no" } })).reason, "invalid-input");
  assert.equal((await call(prepare)).freefallRunTaskParams?.mode, "background");
  assert.equal((await call(status)).actAllowed, false);
  assert.equal((await call(prepare)).reason, "plan-locked");
  assert.equal((await call({ action: "bind_task", leaseToken, taskId: "7" })).reason, "reconciliation-required");
  assert.equal((await call({ action: "bind_task", leaseToken, taskId: 7 })).status, "blocked");
  const observedTasks = {
    generation, turnId, scenarioId: "case", activeTaskIds: [7], unknownPendingCommands: false, observedAtMs: 100,
  };
  assert.equal((await call({ action: "check_stop", leaseToken, observedTasks })).allowed, false);
  const released = await call({
    action: "release", leaseToken, externalTaskStillRunning: false,
    report: { taskStatus: "done", toolOk: true, targetMatches: true, postFrameSeq: 2, assertions: [] },
  });
  assert.equal(released.report?.status, "blocked");
  assert.equal((await call({ action: "status" })).status, "idle");
});

test("roster offers one trusted idle QA, respects live slots and suppresses all desktop fields when disabled", async (t) => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  let values = { ...settings };
  const cache = { ensureFresh: async () => codexCatalog };
  const roster = createRosterTool(() => values, homeDir, cache, undefined, lock, "darwin");
  const legacy = createRosterTool(() => values, homeDir, cache);
  const agent = {
    id: "commander", parentAgentId: null, provider: "codex", title: null, cwd, workspaceId, background: false, metadata: {},
  };
  const { resolved } = resolvePresetMembers(settings.presets[0], codexCatalog, agent.provider);
  const qa = resolved.find((item) => item.member.roleId === "qa")!.member;
  const child = {
    ...agent, id: "selected", title: "[qa] tests", labels: { ...parentLabel, [LABEL_KEYS.role]: "qa" },
    model: qa.model, thinkingOptionId: qa.thinkingOptionId, currentModeId: "auto",
    status: "idle", updatedAt: "2026-11-23T00:00:00.000Z",
  };
  const children = [{ ...child, id: "title-only", labels: parentLabel }, child];
  const paseo = { agents: { ref: () => ({ refresh: async () => ({ agent: commanderSnapshot("commander", cwd, workspaceId) }) }), list: async () => ({
    entries: children.map((agent) => ({ agent })), pageInfo: { nextCursor: null },
  }) } } as unknown as PaseoApi;
  const context = { notifications, agent, signal: new AbortController().signal, paseo };
  const call = async () => {
    const result = await roster.execute({}, context);
    assert.match(result.text!, /同机桌面验收[\s\S]*完整场景只派发一个 QA/);
    assert.ok(result.text!.includes(describeHostQaLanes("darwin").rosterNote));
    return result.structuredContent as {
      desktopQa: { hostPlatform: string; occupiedByOtherWorkspace: boolean }; desktopQaDispatch: { count: number; action: string; agentId: string };
      members: { roleId: string; availableSlots: number }[];
    };
  };
  const original = await legacy.execute({}, context);
  assert.doesNotMatch(original.text!, /可归档/);
  assert.doesNotMatch(original.text!, /同机桌面验收|bsk|xcrun simctl|Freefall/);
  assert.deepEqual(await roster.execute({}, context), original);
  values = applyDesktopQaPatch(values, { enabled: true });
  const plan = await call();
  assert.partialDeepStrictEqual(plan.desktopQa, {
    hostPlatform: "darwin", strategy: "hybrid", settleMs: 350, reuseWorkflows: true, axAdapterAvailable: false,
    semanticDiscoveryAvailable: false, officialTableExecutionAvailable: false, pixelExecutionAvailable: false,
    fastExecutionAvailable: false, executionPath: "blocked", modelHealth: { planner: "unknown", decider: "unknown" },
  });
  assert.deepEqual(plan.desktopQaDispatch, { action: "reuse", roleId: "qa", agentId: "selected", count: 1 });
  assert.deepEqual(plan.members, (original.structuredContent as typeof plan).members);
  lock.onAgentTurnBefore("private-agent", "private-turn");
  const external = lock.acquire({
    ownerAgentId: "private-agent", parentAgentId: "external", workspaceId: "private-path", scenarioId: "secret", turnId: "private-turn",
  });
  assert.equal(external.status, "held");
  const queued = await call();
  assert.equal(queued.desktopQa.occupiedByOtherWorkspace, true);
  assert.equal(queued.desktopQaDispatch.action, "queue");
  const output = JSON.stringify(await roster.execute({}, context));
  assert.ok(!output.includes(external.leaseToken));
  assert.doesNotMatch(output, /private-agent|private-path|private-turn|secret/);
  lock.onAgentEnded("private-agent");
  children.pop();
  assert.equal((await call()).desktopQaDispatch.action, "create");
  const slots = plan.members.find(({ roleId }) => roleId === "qa")!.availableSlots;
  assert.equal(slots, 3);
  for (const id of ["web", "ios"]) children.push({ ...child, id, status: "running" });
  const remaining = await call();
  assert.equal(remaining.members.find(({ roleId }) => roleId === "qa")!.availableSlots, 1);
  assert.partialDeepStrictEqual(remaining.desktopQaDispatch, { action: "create", count: 1 });
  children.push({ ...child, id: "desktop", status: "running" });
  assert.equal((await call()).desktopQaDispatch.action, "wait");
  values = applyDesktopQaPatch(values, { enabled: false });
  assert.deepEqual(await roster.execute({}, context), await legacy.execute({}, context));
});

test("roster cleanup hint excludes the lock holder and FIFO, caps IDs at eight and leaves the live roster unchanged", async (t) => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  const values = applyDesktopQaPatch(settings, { enabled: true });
  const roster = createRosterTool(() => values, homeDir, undefined, undefined, lock);
  const agent = { id: "commander", parentAgentId: null, provider: "codex", title: null, cwd, workspaceId, background: false, metadata: {} };
  const ids = ["holder", "queued"];
  const paseo = { agents: {
    ref: () => ({ refresh: async () => ({ agent: commanderSnapshot("commander", cwd, workspaceId) }) }),
    list: async () => ({
      entries: ids.map((id) => ({ agent: { id, labels: parentLabel, status: "closed", updatedAt: new Date().toISOString() } })),
      pageInfo: { nextCursor: null },
    }),
  } } as unknown as PaseoApi;
  const call = () => roster.execute({}, { notifications, agent, paseo, signal: new AbortController().signal });
  assert.equal(lock.getProtectedAgentIds().size, 0);
  for (const ownerAgentId of ids) {
    lock.onAgentTurnBefore(ownerAgentId, ownerAgentId);
    const result = lock.acquire({ ownerAgentId, turnId: ownerAgentId, scenarioId: "scenario", parentAgentId: agent.id, workspaceId });
    assert.equal(result.status, ownerAgentId === "holder" ? "held" : "queued");
  }
  const protectedIds = lock.getProtectedAgentIds();
  assert.deepEqual(protectedIds, new Set(ids));
  const clean = await call();
  assert.doesNotMatch(clean.text!, /可归档/);
  ids.push(...Array.from({ length: 12 }, (_, index) => "helper-" + index));
  const stale = await call();
  const line = stale.text!.split("\n").at(-1)!;
  assert.equal(stale.text, clean.text + "\n" + line);
  assert.match(line, /^可归档 12 个（archive_agent）：helper-0\(closed\).*helper-7\(closed\)$/);
  assert.equal(line.match(/\(closed\)/g)?.length, 8);
  assert.doesNotMatch(line, /holder|queued|helper-8/);
  assert.deepEqual(stale.structuredContent, clean.structuredContent);
  lock.onAgentEnded("holder");
  assert.deepEqual(lock.getProtectedAgentIds(), new Set(["queued"]));
  assert.deepEqual(protectedIds, new Set(["holder", "queued"]));
  lock.onAgentEnded("queued");
  assert.equal(lock.getProtectedAgentIds().size, 0);
});

function setupRenameTool() {
  const key = METADATA_KEYS.managedTitle;
  const id = "commander";
  const metadata: AgentMetadata = { [key]: { version: 1, agentId: id, managedTitle: "原名", updatedAt: "initial" }, retained: true };
  const current = {
    id, cwd, workspaceId, status: "running", background: false, parentAgentId: null as string | null,
    provider: "codex", labels: {}, metadata, title: "原名",
  };
  const patches: AgentMetadata[] = [];
  const calls: Parameters<SessionTitleWriter["rename"]>[0][] = [];
  const handle = {
    address: { serverId: "srv_test" },
    refresh: async () => ({ agent: { ...current } }),
    setMetadata: async (patch: AgentMetadata) => {
      patches.push(patch);
      current.metadata = { ...current.metadata, ...patch };
    },
  };
  const workspace: Record<string, unknown> = {};
  const paseo = {
    agents: { ref: () => handle },
    workspaces: { ref: () => ({ refresh: async () => workspace }) },
  } as unknown as PaseoApi;
  const writer: SessionTitleWriter = {
    probe: async () => ({ available: true }),
    clearCache() {},
    async rename(input) {
      calls.push(input);
      current.title = input.title;
      return { ok: true };
    },
  };
  const status = { value: "ready" as "loading" | "ready" | "invalid", settings };
  const getStatus = () => status.value;
  const renamed: { agentId: string; title: string }[] = [];
  const renameTool = createRenameSessionTool(() => status.settings, homeDir, writer, getStatus, undefined,
    (_paseo, agentId, title) => renamed.push({ agentId, title }));
  const controller = new AbortController();
  const context = { notifications, agent: { ...current }, paseo, signal: controller.signal };
  const execute = (title = "新任务") => renameTool.execute({ title }, context);
  const toggle = (enabled: boolean) => handleSetSessionTitleManagement({ agentId: id, enabled }, paseo, getStatus, writer);
  return { current, context, workspace, controller, handle, writer, calls, patches, status, renameTool, execute, toggle, renamed };
}

function expectRenameFailure(result: ToolResult, reason: string) {
  assert.equal(result.isError, true, result.text ?? "");
  assert.equal((result.structuredContent as { reason: string }).reason, reason, result.text ?? "");
}

test("team_rename_session exports a flat, strict title-only schema and validates raw calls before host access", async () => {
  const { renameTool, context, handle, calls } = setupRenameTool();
  assert.equal(renameTool.name, "team_rename_session");
  assert.equal(renameTool.title, "更新当前指挥会话名称");
  const schema = z.toJSONSchema(renameTool.input);
  assert.doesNotMatch(JSON.stringify(schema), /\$(ref|defs)/);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["title"]);
  assert.deepEqual(schema.properties, { title: { type: "string", minLength: 1, maxLength: 200 } });
  let reads = 0;
  handle.refresh = async () => { reads++; throw new Error(); };
  for (const key of ["agentId", "workspaceId", "serverId", "labels", "settings", "force", "unknown"]) {
    const input = { title: "任务", [key]: true };
    assert.equal(renameTool.input.safeParse(input).success, false);
    expectRenameFailure(await renameTool.execute(input, context), "invalid-input");
  }
  for (const title of ["", "x".repeat(201), " \n ", "[Handoff] task", "a\u200bb"]) {
    assert.ok((await renameTool.execute({ title }, context)).isError);
  }
  assert.equal(reads, 0);
  assert.equal(calls.length, 0);
});

test("a confirmed rename patches only the managed baseline, same titles are idempotent before and after a write", async () => {
  const { execute, context, current, calls, patches, renamed } = setupRenameTool();
  current.title = " 原名 ";
  assert.deepEqual((await execute("原名")).structuredContent, { ok: true, changed: false, title: "原名" });
  assert.equal(calls.length, 0);
  assert.equal(patches.length, 0);
  const title = "处理 待办事项";
  assert.deepEqual((await execute(" 处理\n\t待办事项 ")).structuredContent, { ok: true, changed: true, title });
  assert.deepEqual(calls, [{ agentId: current.id, title, expectedServerId: "srv_test", signal: context.signal }]);
  const patch = patches[0];
  assert.deepEqual(Object.keys(patch), [METADATA_KEYS.managedTitle]);
  const { updatedAt } = patch[METADATA_KEYS.managedTitle] as { updatedAt: string };
  assert.equal(new Date(updatedAt).toISOString(), updatedAt);
  assert.deepEqual(patch[METADATA_KEYS.managedTitle], { version: 1, agentId: current.id, managedTitle: title, updatedAt, origin: "session" });
  assert.deepEqual((await execute(title)).structuredContent, { ok: true, changed: false, title });
  expectRenameFailure(await execute(), "turn-limit-reached");
  assert.deepEqual(renamed, [{ agentId: current.id, title }]);
  assert.equal(calls.length, 1);
  assert.equal(patches.length, 1);
});

test("execution validates the caller and the refreshed commander independently", async () => {
  const fixture = setupRenameTool();
  for (const change of [{ background: true }, { parentAgentId: "parent" }]) {
    const { context, renameTool } = fixture;
    expectRenameFailure(await renameTool.execute({ title: "任务" }, { ...context, agent: { ...context.agent, ...change } }), "commander-required");
  }
  for (const change of [
    { id: "other" }, { background: true }, { parentAgentId: "parent" }, { labels: parentLabel }, { archivedAt: "now" },
    ...["idle", "closed", "archived", "error", "initializing"].map((status) => ({ status })),
  ]) {
    const { current, execute, calls } = setupRenameTool();
    Object.assign(current, change);
    expectRenameFailure(await execute(), "commander-unavailable");
    assert.equal(calls.length, 0);
  }
  fixture.handle.address.serverId = "";
  expectRenameFailure(await fixture.execute(), "server-id-unavailable");
  assert.equal(fixture.calls.length, 0);
});

test("settings, workspace and live session vetoes supersede the original authorization", async () => {
  const { execute, status, calls, current, patches } = setupRenameTool();
  status.value = "invalid";
  expectRenameFailure(await execute(), "settings-not-ready");
  status.value = "ready";
  current.metadata[METADATA_KEYS.teamEnabled] = true;
  for (const values of [
    { ...settings, enabled: false },
    parseTeamSettings({ workspaceOverrides: { [workspaceId]: { enabled: false } } }),
    parseTeamSettings({ workspaceOverrides: { [cwd]: { enabled: false } } }),
  ]) {
    status.settings = values;
    expectRenameFailure(await execute(), "team-disabled");
  }
  status.settings = settings;
  current.metadata[METADATA_KEYS.teamEnabled] = false;
  expectRenameFailure(await execute(), "team-disabled");
  current.metadata = {};
  expectRenameFailure(await execute(), "not-authorized");
  current.metadata = { [METADATA_KEYS.managedTitle]: { version: 1, agentId: "other", managedTitle: "原名", updatedAt: "now" } };
  expectRenameFailure(await execute(), "not-authorized");
  assert.equal(calls.length, 0);
  assert.equal(patches.length, 0);
  for (const state of [{ archivingAt: "now" }, { archiving: true }, { background: true }, { archivedAt: "now" }]) {
    const f = setupRenameTool();
    Object.assign(f.workspace, state);
    expectRenameFailure(await f.execute(), "workspace-unavailable");
    assert.equal(f.calls.length, 0);
  }
  const f = setupRenameTool();
  Reflect.deleteProperty(f.context.paseo, "workspaces");
  assert.equal((await f.execute()).isError, undefined);
});

test("external renames are protected even if the requested title is identical", async () => {
  const f = setupRenameTool();
  f.current.title = "手动改名";
  expectRenameFailure(await f.execute(), "protected-external-title");
  expectRenameFailure(await f.execute(f.current.title), "protected-external-title");
  assert.equal(f.calls.length, 0);
  assert.equal(f.patches.length, 0);
});

test("failed CLI writes, unconfirmed readback and metadata failures do not advance the baseline", async () => {
  const f = setupRenameTool();
  let writes = 0;
  f.writer.rename = async () => { writes++; return { ok: false, reason: "cli-timeout", message: "超时" }; };
  expectRenameFailure(await f.execute(), "cli-timeout");
  assert.equal(writes, 1);
  f.writer.rename = async () => ({ ok: true });
  expectRenameFailure(await f.execute(), "write-unconfirmed");
  f.writer.rename = async () => {
    f.handle.refresh = async () => { throw new Error("unavailable"); };
    return { ok: true };
  };
  expectRenameFailure(await f.execute(), "write-unconfirmed");
  assert.equal(f.patches.length, 0);
  assert.deepEqual(f.renamed, []);
  const g = setupRenameTool();
  g.handle.setMetadata = async () => {
    assert.deepEqual(g.renamed, [{ agentId: g.current.id, title: "新任务" }]);
    throw new Error("private");
  };
  expectRenameFailure(await g.execute(), "metadata-update-failed");
  assert.deepEqual(g.renamed, [{ agentId: g.current.id, title: "新任务" }]);
  expectRenameFailure(await g.execute("另一个任务"), "protected-external-title");
  assert.equal(g.calls.length, 1);
});

test("a queued write checks cancellation and settings again immediately before writing", async () => {
  for (const trigger of ["cancel", "invalid"]) {
    const f = setupRenameTool();
    const refresh = f.handle.refresh;
    f.handle.refresh = async () => {
      if (trigger === "cancel") f.controller.abort();
      else f.status.value = "invalid";
      return refresh();
    };
    expectRenameFailure(await f.execute(), trigger === "cancel" ? "aborted" : "settings-not-ready");
    assert.equal(f.calls.length, 0);
    assert.equal(f.patches.length, 0);
  }
});

test("concurrent requests share a single successful rename per turn", async () => {
  const f = setupRenameTool();
  const [first, same, second] = await Promise.all([f.execute(), f.execute(), f.execute("另一标题")]);
  assert.deepEqual(first.structuredContent, { ok: true, changed: true, title: "新任务" });
  assert.deepEqual(same.structuredContent, { ok: true, changed: false, title: "新任务" });
  expectRenameFailure(second, "turn-limit-reached");
  assert.equal(f.calls.length, 1);
  assert.equal(f.patches.length, 1);
});

test("authorization changes, queued cancellations and renames serialize on the commander write queue", async () => {
  const f = setupRenameTool();
  const started = deferred();
  const release = deferred();
  const apply = f.handle.setMetadata;
  f.handle.setMetadata = async (patch) => {
    started.resolve();
    await release.promise;
    await apply(patch);
  };
  const revoke = f.toggle(false);
  await started.promise;
  const rename = f.execute();
  const controller = new AbortController();
  const cancelled = f.renameTool.execute({ title: "已取消" }, { ...f.context, signal: controller.signal });
  controller.abort();
  release.resolve();
  assert.equal((await revoke).ok, true);
  expectRenameFailure(await rename, "not-authorized");
  expectRenameFailure(await cancelled, "aborted");
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.patches, [{ [METADATA_KEYS.managedTitle]: null }]);
});

test("an external edit or loss of authorization during the host probe blocks the pending write", async () => {
  for (const reason of ["protected-external-title", "not-authorized", "settings-not-ready", "commander-unavailable"]) {
    const f = setupRenameTool();
    f.writer.probe = async () => {
      if (reason === "protected-external-title") f.current.title = "手动改名";
      if (reason === "not-authorized") f.current.metadata = {};
      if (reason === "settings-not-ready") f.status.value = "invalid";
      if (reason === "commander-unavailable") f.current.status = "closed";
      return { available: true };
    };
    expectRenameFailure(await f.execute(), reason);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.patches, []);
  }
});

test("a custom commander role stays a member and explicit kind conflicts never receive creation defaults", () => {
  const [base] = createDefaultPresets();
  const member = { ...base.members[0], roleId: "commander", name: "Custom role", provider: "codex", model: "auto/gpt-6.2-sol" };
  const values = parseTeamSettings({ presets: [{ ...base, members: [member] }] });
  const request = { workspaceId, config: { provider: "codex", cwd }, metadata: { [METADATA_KEYS.roleId]: "commander" } };
  assert.equal(applyAgentCreateBefore(request, values, homeDir, codexCatalog)?.config.model, member.model);
  assert.equal(applyAgentCreateBefore({
    ...request, metadata: { ...request.metadata, [METADATA_KEYS.kind]: " Commander " },
  }, values, homeDir, codexCatalog), undefined);
  const labels = { ...parentLabel, [LABEL_KEYS.role]: "commander" };
  const result = applyAgentOpenBefore({ ...openRequest, labels }, values, tool, homeDir);
  assert.match(result?.appendSystemPrompt?.[0] ?? "", /Custom role/);
  assert.deepEqual(result?.tools, []);
  assert.equal(applyAgentOpenBefore({ ...openRequest, labels: { ...labels, [LABEL_KEYS.kind]: "commander" } },
    values, tool, homeDir), undefined);
});

test("opening and model updates use the drift scan without reading a busy member's queue or adding tools", async () => {
  const fixture = setupSyncTools();
  const { paseo } = fixture.context;
  const original = paseo.agents;
  const reads: string[] = [];
  const withQueue = { agents: {
    ref: (id: string) => ({
      ...(id === "commander" ? original.ref(id) : {}),
      queue: { list: async () => { reads.push(id); return { held: false, items: [] }; } },
    }),
    list: async () => {
      const result = await original.list();
      result.entries[0].agent.status = "running";
      return result;
    },
  } } as unknown as PaseoApi;
  const [preset] = settings.presets;
  const { resolved } = resolvePresetMembers(preset, syncCatalog);
  const drift = await listCommanderDriftedSubagents(withQueue, "commander", resolved, preset.id);
  const opened = applyAgentOpenBefore(openRequest, settings, [tool, fixture.updateTool], homeDir, syncCatalog, drift);
  assert.deepEqual(opened?.tools.map(t => t.name), ["team_get_roster", "team_update_member_model"]);
  const update = await fixture.updateTool.execute({ roleId: "backend", provider: "codex/gpt-5.4" }, {
    ...fixture.context, paseo: withQueue,
  });
  assert.equal(update.isError, undefined);
  assert.match(JSON.stringify(update.structuredContent), /"agentId":"child"/);
  assert.doesNotMatch(JSON.stringify(update), /messageQueue/);
  assert.deepEqual(reads, []);
});

test("Antigravity [qa] #3 with three Commander prompts and human input stays protected through queue drain", async t => {
  const lock = new DesktopQaCoordinator();
  t.after(() => lock.dispose());
  const values = applyDesktopQaPatch(settings, { enabled: true });
  const roster = createRosterTool(() => values, homeDir, undefined, undefined, lock, "darwin");
  const agent = { ...commanderSnapshot("commander", cwd, workspaceId), provider: "antigravity" };
  const qa = {
    ...agent, id: "qa-3", title: "[qa] #3", model: null, status: "running" as string,
    labels: { ...parentLabel, [`"${LABEL_KEYS.role}"`]: "qa" }, updatedAt: new Date().toISOString(),
  };
  lock.onAgentTurnBefore(qa.id, "turn");
  const lease = lock.acquire({ ownerAgentId: qa.id, parentAgentId: agent.id, turnId: "turn", scenarioId: "flow", workspaceId });
  assert.equal(lease.status, "held");
  const messages = ["agent_message", "agent_message", "agent_message", "user"].map((kind, i) => ({
    id: "PRIVATE-ID", seq: 987654, text: "PRIVATE-TEXT", state: "queued", attachments: [{ url: "PRIVATE-URL" }],
    providerSwitch: { model: "PRIVATE-MODEL" }, enqueuedAt: new Date(Date.now() - 135_000 + i).toISOString(),
    sender: { kind, agentId: agent.id, serverId: "local", title: "PRIVATE-TITLE" },
  }));
  const reads: string[] = [], writes: string[] = [];
  const paseo = { agents: {
    ref: (id: string) => ({
      address: { serverId: "local" }, refresh: async () => ({ agent: id === qa.id ? qa : agent }),
      queue: {
        list: async () => { reads.push(id); return { held: false, items: messages }; },
        withdraw: () => writes.push("withdraw"), promote: () => writes.push("promote"),
      },
      interrupt: () => writes.push("interrupt"),
    }),
    list: async () => ({ entries: [{ agent: qa }, { agent: { ...qa, id: "stale", status: "closed" } }], pageInfo: { nextCursor: null } }),
  } } as unknown as PaseoApi;
  const call = () => roster.execute({}, { notifications, agent, paseo, signal: new AbortController().signal });
  const first = await call();
  const before = extractEmbeddedRosterOutput(first).snapshot!;
  assert.partialDeepStrictEqual(before.agents[0], {
    agentId: qa.id, provider: "antigravity", title: "[qa] #3",
    messageQueue: { queuedCount: 4, commanderQueuedCount: 3, humanQueuedCount: 1, dispatchingCount: 0, held: false },
  });
  assert.partialDeepStrictEqual(before.members.find(member => member.roleId === "qa"), { runningCount: 1, availableSlots: 2 });
  assert.match(first.text!, /  消息排队 4（指挥 3、人类 1），最早等待 2 分钟/);
  assert.equal(first.text!.match(/忙时合并指令/g)?.length, 1);
  assert.ok(first.text!.includes('忙时合并指令，已有积压勿再发 steer。目标作废或紧急止损，确认可安全切向后仅发一次 send_agent_prompt(..., activeTurnBehavior: "interrupt")。持锁、外部任务或人类排队先核实。'));
  assert.match(first.text!, /\n可归档 1 个（archive_agent）：stale\(closed\)$/);
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE|987654|providerSwitch|attachments/);
  assert.ok(!JSON.stringify(first).includes(lease.leaseToken));
  messages.length = 0;
  const drained = await call();
  const after = extractEmbeddedRosterOutput(drained).snapshot!;
  assert.deepEqual(after.agents[0].messageQueue, {
    queuedCount: 0, commanderQueuedCount: 0, humanQueuedCount: 0, dispatchingCount: 0, held: false, oldestWaitMs: null,
  });
  assert.equal(before.agents[0].messageQueue?.queuedCount, 4);
  assert.deepEqual(before.members, after.members);
  assert.doesNotMatch(drained.text!, /消息排队|消息队列/);
  assert.ok(lock.getProtectedAgentIds().has(qa.id));
  qa.status = "closed";
  assert.match((await call()).text!, /\n可归档 1 个（archive_agent）：stale\(closed\)$/);
  assert.deepEqual(reads, [qa.id, qa.id]);
  assert.deepEqual(writes, []);
});

test("member open combines desktop and board tools and respects host tool exclusions", t => {
  const values = applyDesktopQaPatch(settings, { enabled: true });
  const lock = new DesktopQaCoordinator();
  const runtime = new SwarmRuntimeService({ homeDir, isReady: () => true, getSettings: () => values });
  t.after(async () => { lock.dispose(); await runtime.dispose(); });
  const desktop = createDesktopQaLockTool(() => values, homeDir, lock);
  const board = createSwarmBoardTool(runtime);
  const request = { ...openRequest, agentId: "operator", labels: { ...parentLabel, [LABEL_KEYS.role]: "qa" } };
  const ordinary = applyAgentOpenBefore(request, values, tool, homeDir, [], [], null, desktop, "darwin");
  assert.deepEqual(ordinary?.tools, [desktop]);
  assert.doesNotMatch(ordinary!.appendSystemPrompt![0], /team_swarm_/);
  const open = (disabledTools: string[]) => applyAgentOpenBefore({
    ...request, capabilities: { ...capabilities, disabledTools },
  }, values, tool, homeDir, [], [], null, desktop, "darwin", [board], {
    active: true, roleKind: "worker", maxDepth: 2, taskId: "verify",
  });
  assert.deepEqual(open([])?.tools, [desktop, board]);
  assert.deepEqual(open([desktop.name])?.tools, [board]);
  assert.deepEqual(open([board.name])?.tools, [desktop]);
  assert.equal(open([desktop.name, board.name])?.tools, request.tools);
});

test("team_get_roster records compact board progress and authoritative slots and preserves the disabled response", async t => {
  const directory = await mkdtemp(join(tmpdir(), "team-roster-"));
  const [preset] = settings.presets;
  const configured = { ...settings, presets: [{
    ...preset, members: preset.members.map(member => ({ ...member, provider: "codex", model: "auto/gpt-6.2-sol" })),
  }] };
  let values: typeof settings = configured;
  const agent = commanderSnapshot("commander", cwd, workspaceId);
  const paseo = { agents: {
    list: async () => ({ entries: [{ agent }], pageInfo: { nextCursor: null } }),
    ref: () => ({ address: { serverId: "host" }, refresh: async () => ({ agent }) }),
  } } as unknown as PaseoApi;
  const catalog = { ensureFreshDetailed: async () => ({ providers: codexCatalog, fresh: true, unchanged: true }) };
  const runtime = new SwarmRuntimeService({ directory, homeDir, getSettings: () => values, isReady: () => true, catalogCache: catalog });
  t.after(async () => {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const snapshots: RosterSnapshot[] = [];
  const history = { record: (_id: string, { snapshot }: { snapshot: RosterSnapshot }) => { snapshots.push(snapshot); } };
  const roster = createRosterTool(() => values, homeDir, catalog, history, undefined, undefined, undefined, runtime);
  const context = { agent, paseo, notifications, signal: new AbortController().signal };
  const baseline = await createRosterTool(() => values, homeDir, catalog).execute({}, context);
  assert.deepEqual(await roster.execute({}, context), baseline);
  assert.doesNotMatch(baseline.text!, /swarmProgress|runId|revision/);
  assert.equal(Object.hasOwn(snapshots[0], "swarmProgress"), false);
  values = { ...configured, swarmMode: buildSwarmModeTogglePatch(undefined, true, {
    durationHours: null, concurrencyMode: "target", targetConcurrency: 4, dispatchStyle: "aggressive",
  }) };
  const plan = await runtime.planDispatch(paseo, agent, {
    operationId: "reserve", tasks: [{ taskId: "first", title: "Implement", roleId: "backend", goal: "private work" }],
  });
  if (!plan.ok) assert.fail(plan.code);
  const reads = t.mock.method(runtime, "getWorkspaceBoardSnapshot");
  const result = await roster.execute({}, context);
  assert.equal(reads.mock.callCount(), 1);
  assert.partialDeepStrictEqual(snapshots[1].swarmCapacity, {
    totalCap: 4, totalAvailableSlots: 3, reservedCount: 1, pendingWakeupCount: 0, authoritative: true,
  });
  assert.partialDeepStrictEqual(snapshots[1].swarmProgress, {
    runId: plan.runId, status: "active", totalTasks: 1, reservedCount: 1, doneTasks: 0,
  });
  assert.deepEqual(extractEmbeddedRosterOutput(result).snapshot?.swarmProgress, snapshots[1].swarmProgress);
  assert.match(result.text!, /黑板.*完成 0\/1.*预留 1.*权威可用槽位 3/);
  assert.match(result.text!, /高扇出.*每批≤32项/);
  const progress = snapshots[1].swarmProgress!;
  for (const key of ["runId", "revision", "pendingTasks", "failedTasks", "leadCount", "helperCount", "bottleneckReason"] as const) {
    assert.ok(result.text!.includes(JSON.stringify(key) + ":" + JSON.stringify(progress[key])), key);
  }
  assert.doesNotMatch(result.text!, /private work/);
  const timed = buildSwarmModeTogglePatch(undefined, true, {
    durationHours: 24, concurrencyMode: "multiplier", multiplier: 2,
  });
  values = { ...configured, swarmMode: timed };
  await roster.execute({}, context);
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(snapshots[2].swarmProgress?.runId, plan.runId);
  assert.equal(snapshots[2].swarmExpiresAt, new Date(timed.expiresAt!).toISOString());
  const previous = values;
  values = configured;
  await runtime.onSettingsChanged(values, previous);
  assert.match((await roster.execute({}, context)).text!, /黑板（排空中）.*权威可用槽位 0/);
  assert.equal(snapshots[3].swarmProgress?.status, "draining");
});
