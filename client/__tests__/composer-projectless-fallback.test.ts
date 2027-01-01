import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { SessionTeamStateOutput } from "../../shared/contracts.ts";
import { DEFAULT_TEAM_SETTINGS, LABEL_KEYS } from "../../shared/settings.ts";
import { deriveComposerTeamPillView } from "../settings-layout-model.ts";
import { createUseTranslation, type Locale } from "./helpers/app.ts";
import {
  byAccessibility, byText, collectNodesByPredicate, createRenderer, createTestTheme, press, settle, textContent,
} from "./helpers/renderer.ts";

const request = { agentId: "agent", workspaceId: "workspace", cwd: "/repo" };
const unavailable = "当前会话不可用。";
const failedRead = {
  globalEnabled: true, settingsLoaded: true, agentReady: true, sessionState: null, loading: false, error: unavailable,
};
const session: SessionTeamStateOutput = {
  ...request, sessionKind: "root-commander", isCommander: true, isNestedCommander: false, commanderSource: "top-level",
  conflictReason: null, protectedFromParentArchive: true, parentAgentId: null, roleId: null, roleSource: null,
  globalEnabled: true, effectiveEnabled: true, decisionSource: "global-default", excludedByDirectory: null,
  activePresetId: "default-fullstack", activePresetName: "Platform", explicitTeamEnabled: null, explicitPresetId: null,
  hasPendingHistoricalConfirmation: false, pendingReload: false, capabilities: null, status: "idle",
};

type Workspace = { projectId: string | null };
type Component = (props: object) => unknown;

interface PillOptions {
  workspace?: Workspace | null;
  locale?: Locale;
  role?: string;
  response?: SessionTeamStateOutput;
}

async function mountPill(t: TestContext, options: PillOptions) {
  const renderer = createRenderer();
  t.after(renderer.unmount);
  const agent = {
    id: request.agentId, cwd: request.cwd, status: "idle", parentAgentId: options.role ? "parent" : null,
    labels: options.role ? { [LABEL_KEYS.role]: options.role } : {}, metadata: {},
  };
  Object.assign(renderer.sdk, {
    useTranslation: createUseTranslation(options.locale ?? "en"),
    useAgent: (id: string, select: (row: typeof agent) => unknown) => id === agent.id ? select(agent) : null,
  });
  if (options.workspace !== undefined) {
    Object.assign(renderer.sdk, {
      useWorkspace: (id: string, select: (workspace: Workspace) => unknown) =>
        id === request.workspaceId && options.workspace ? select(options.workspace) : null,
    });
  }
  Object.assign(renderer.ui, { ComposerPill: "ComposerPill" });
  Object.assign(renderer.modules, {
    "./settings-store.ts": { useTeamSettingsStore: () => ({ values: DEFAULT_TEAM_SETTINGS, loaded: true, revision: "1" }) },
  });
  const calls: unknown[] = [];
  renderer.state.rpcHandler = async (def, input) => {
    calls.push({ name: (def as { name: string }).name, input });
    if (!options.response) throw new Error(unavailable);
    return options.response;
  };
  const { ComposerTeamPill } = renderer.load<Record<string, Component>>("composer-team-pill.tsx");
  const theme = createTestTheme();
  const colors = theme.colors as Record<string, string>;
  let popover: Component | undefined;
  const props = {
    ...request, theme, layout: { compact: false }, openPopover: (component: Component) => { popover = component; },
  };
  const pill = renderer.mount(ComposerTeamPill, props);
  await settle();
  assert.deepEqual(calls, [{ name: "team.session_state", input: request }]);
  const open = async () => {
    press(pill.tree);
    pill.unmount();
    assert.ok(popover);
    const panel = renderer.mount(popover, props);
    await settle();
    return panel;
  };
  return { pill, open, calls, colors };
}

test("a projectless member sees read-only role details and can retry the session RPC", async t => {
  const view = deriveComposerTeamPillView({ ...failedRead, isProjectlessWorkspace: true, localRoleId: "devops" });
  assert.partialDeepStrictEqual(view, {
    state: "projectless-unavailable", tone: "muted", roleId: "devops", pillDisabled: false, canMutate: false,
  });
  const options: PillOptions = { workspace: { projectId: null }, locale: "zh-CN", role: "devops" };
  const { pill, open, colors, calls } = await mountPill(t, options);
  assert.equal(pill.tree.props.label, "团队成员 · devops（只读）");
  assert.equal(pill.tree.props.disabled, false);
  const panel = await open();
  assert.equal(byText(panel.tree, "无项目托管工作区（仅只读）").length, 1);
  assert.equal(byText(panel.tree, "当前角色：devops").length, 1);
  assert.match(textContent(panel.tree), /未关联项目.*服务端插件.*正常使用.*自动恢复/);
  assert.doesNotMatch(textContent(panel.tree), /团队状态异常|当前会话不可用/);
  const boxes = collectNodesByPredicate(panel.tree, node => node.type === "View" &&
    byText(node, "无项目托管工作区（仅只读）").length > 0);
  assert.equal(boxes.length, 1);
  assert.partialDeepStrictEqual(boxes[0].props.style, { borderColor: colors.border });
  assert.equal(collectNodesByPredicate(panel.tree, node =>
    (node.props.style as { borderColor?: string })?.borderColor === colors.statusDanger).length, 0);
  assert.equal(byAccessibility(panel.tree, { accessibilityRole: "radio" }).length, 0);
  const retry = byAccessibility(panel.tree, { accessibilityRole: "button" }).find(node => byText(node, "重试").length);
  assert.ok(retry);
  options.response = session;
  press(retry);
  await settle();
  assert.deepEqual(calls, Array(3).fill({ name: "team.session_state", input: request }));
  assert.equal(byText(panel.tree, "切换团队模式").length, 1);
  assert.equal(byText(panel.tree, "重试").length, 0);
});

test("a projectless session without a local role shows a neutral workspace label", async t => {
  assert.partialDeepStrictEqual(deriveComposerTeamPillView({ ...failedRead, isProjectlessWorkspace: true }), {
    state: "projectless-unavailable", tone: "muted", roleId: null, canMutate: false,
  });
  const { pill, open } = await mountPill(t, { workspace: { projectId: null } });
  assert.equal(pill.tree.props.label, "Managed workspace · Read-only");
  const panel = await open();
  assert.equal(byText(panel.tree, "Managed workspace (read-only)").length, 1);
  assert.match(textContent(panel.tree), /no linked project.*server plugin.*automatically/i);
  assert.doesNotMatch(textContent(panel.tree), /Role:|Team error/);
  assert.equal(byText(panel.tree, "Retry").length, 1);
});

test("a successful session RPC takes precedence over projectless workspace and local role signals", async t => {
  const input = { ...failedRead, isProjectlessWorkspace: true, localRoleId: "devops", sessionState: session };
  for (const error of [null, unavailable]) {
    assert.partialDeepStrictEqual(deriveComposerTeamPillView({ ...input, error }), {
      state: "root-commander", tone: "active", canSwitchCommanderMode: true, roleId: null,
    });
  }
  const { pill, open } = await mountPill(t, { workspace: { projectId: null }, role: "devops", response: session });
  assert.equal(pill.tree.props.label, "Default · Platform");
  const panel = await open();
  assert.equal(byText(panel.tree, "Switch team mode").length, 1);
  assert.ok(byAccessibility(panel.tree, { accessibilityRole: "radio" }).length > 0);
});

test("a linked or unknown workspace keeps the original RPC error and retry action", async t => {
  for (const input of [failedRead, { ...failedRead, isProjectlessWorkspace: false, localRoleId: "devops" }]) {
    assert.partialDeepStrictEqual(deriveComposerTeamPillView(input), {
      state: "error", tone: "danger", pillDisabled: false, roleId: null,
    });
  }
  for (const workspace of [{ projectId: "project" }, null, undefined]) {
    const { pill, open, colors } = await mountPill(t, { workspace, role: "devops" });
    assert.equal(pill.tree.props.label, "Team error");
    const panel = await open();
    assert.equal(byText(panel.tree, unavailable).length, 1);
    assert.equal(byText(panel.tree, "Retry").length, 1);
    assert.equal(collectNodesByPredicate(panel.tree, node =>
      (node.props.style as { borderColor?: string })?.borderColor === colors.statusDanger).length, 1);
    panel.unmount();
  }
});
