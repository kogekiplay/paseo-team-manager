// The accent color of a theme is made for buttons and icons. On most dark themes it is too dim for
// small text, so there the accent is given up. These views are drawn in the real colors of Paseo.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProviderCatalogEntry } from "../../shared/contracts.ts";
import {
  resolveDesktopQaDeciderPolicy,
  resolveDesktopQaSettings,
} from "../../shared/desktop-qa-settings.ts";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import { getAccentTextColor } from "../accent-text.ts";
import { analyzeProjectTeamPreview } from "../project-team-model.ts";
import type { SwarmActivityTransport } from "../swarm-activity-store.ts";
import { createLargeRun } from "./helpers/large-run.ts";
import {
  collectNodesByPredicate,
  input,
  press,
  settle,
  textContent,
  type VNode,
} from "./helpers/renderer.ts";
import { sampleWorkspace } from "./helpers/samples.ts";
import {
  createPaseoTheme,
  readShownTexts,
  type PaseoTheme,
  type PaseoThemeName,
  type ShownText,
} from "./helpers/themes.ts";

describe("getAccentTextColor", () => {
  const { colors: light } = createPaseoTheme("light");
  const { colors: dark } = createPaseoTheme("dark");
  const { colors: claude } = createPaseoTheme("claude");

  it("takes the accent where its contrast is at least 4.5:1, and the normal text color elsewhere", () => {
    for (const surface of ["surface0", "surface1", "surface2"] as const) {
      assert.equal(getAccentTextColor(light, [light[surface]]), light.accent);
      assert.equal(getAccentTextColor(dark, [dark[surface]]), dark.foreground);
    }
    // These grays have 4.54:1 and 4.48:1 on white.
    assert.equal(getAccentTextColor({ ...light, accent: "#767676" }, ["#ffffff"]), "#767676");
    assert.equal(getAccentTextColor({ ...light, accent: "#777777" }, ["#ffffff"]), light.foreground);
  });

  it("counts every color that shows through under the text", () => {
    const tint = `${claude.accent}18`;
    assert.equal(getAccentTextColor(claude, [claude.surface1]), claude.accent);
    assert.equal(getAccentTextColor(claude, [claude.surface1, tint]), claude.foreground);
    assert.equal(getAccentTextColor(claude, [claude.surface0, tint]), claude.accent);
    assert.equal(getAccentTextColor(claude, [claude.surface0, tint, tint]), claude.foreground);
    // One style for two places has to do for both.
    const places = [[claude.surface0, tint], [claude.surface1, tint]] as const;
    assert.equal(getAccentTextColor(claude, ...places), claude.foreground);
    // The accent itself can be a color that lets the surface through.
    assert.equal(getAccentTextColor({ ...light, accent: "#0000ff" }, ["#fff"]), "#0000ff");
    assert.equal(getAccentTextColor({ ...light, accent: "#0000ff80" }, ["#fff"]), light.foreground);
  });

  it("reads the usual ways to write a color, and takes the normal text color for any other", () => {
    for (const accent of [
      "#20744AFF", "#064", "rgb(32, 116, 74)", "rgb(32 116 74 / 100%)", "hsl(150, 57%, 29%)",
    ]) {
      const colors = { ...light, accent };
      assert.equal(getAccentTextColor(colors, ["#fff"]), accent);
      assert.equal(getAccentTextColor(colors, ["rgb(24, 27, 26)"]), light.foreground, accent);
    }
    for (const accent of ["", "green", "#20744", "color-mix(in srgb, red, blue)", "var(--accent)"]) {
      assert.equal(getAccentTextColor({ ...light, accent }, ["#fff"]), light.foreground, accent);
    }
    // Digits for a tint only fit a color like #rrggbb, and what is under glass is not known.
    for (const background of [["#fff", "rgb(32, 116, 74)18"], ["white"], ["#ffffff80"]]) {
      assert.equal(getAccentTextColor(light, background), light.foreground, background.join());
    }
  });
});

type Workspace = ReturnType<typeof sampleWorkspace>;
type Component = (props: object) => unknown;
type Style = Readonly<Record<string, unknown>>;

/** Mounts a view, and then presses the buttons with these IDs or texts, one after the other. */
async function openView(
  { renderer }: Workspace,
  [file, name]: readonly [file: string, name: string],
  props: object,
  ...buttons: readonly string[]
): Promise<VNode> {
  const { [name]: component } = renderer.load<Record<string, Component>>(`${file}.tsx`);
  const view = renderer.mount(component, props);
  for (let round = 0; round < 4; round += 1) await settle();
  for (const target of buttons) {
    const [button = null] = collectNodesByPredicate(view.tree, (node) =>
      typeof node.props.onPress === "function" &&
      (node.props.testID === target || textContent(node).startsWith(target)));
    await settle(() => press(button));
  }
  return view.tree;
}

async function openDashboard(
  workspace: Workspace,
  theme: PaseoTheme,
  tab: { readonly activeTab: string; readonly sideRailTab?: string },
  ...buttons: readonly string[]
): Promise<VNode> {
  const { clock, renderer, samples } = workspace;
  const { transport } = createLargeRun(() => clock.globals.Date.now());
  const answerRpc = renderer.state.rpcHandler;
  renderer.state.rpcHandler = async (def, value) => ({
    ...((await answerRpc(def, value)) as object),
    poolProjectionVersion: 1,
  });
  renderer.state.tabStateStore.set("tab-1", {
    version: 2, sideRailTab: "activity", taskFilter: "all", doneExpanded: false, ...tab,
  });
  const props = {
    ...samples.SwarmDashboardPanel[1], theme, navigation: { openAgent() {} },
    transport: {
      ...transport,
      async getBoardDetail(input) {
        const { dashboard, ...detail } = await transport.getBoardDetail(input);
        const otherAgents = dashboard!.otherAgents.map((agent) => ({ ...agent, status: "initializing" as const }));
        return { ...detail, dashboard: { ...dashboard!, otherAgents } };
      },
      // Until its details arrive, an opened task lists the participants that are on the board.
      getPoolDetail: () => new Promise(() => {}),
    } satisfies SwarmActivityTransport,
  };
  return openView(workspace, ["swarm-dashboard", "SwarmDashboardPanel"], props, ...buttons);
}

const PROVIDER: ProviderCatalogEntry = {
  provider: "codex", label: "Codex", enabled: true, status: "ready", defaultModeId: null, modes: [], controls: [],
  models: ["main", "side"].map((id) => ({ id, label: id, isSelectable: true, thinkingOptions: [] })),
};
const BOLD: Style = { fontWeight: "700" };
const UNDERLINED: Style = { textDecorationLine: "underline" };

interface Page {
  open(workspace: Workspace, theme: PaseoTheme): Promise<VNode>;
  /** Some of what the page writes in the accent color. */
  readonly texts: readonly string[];
  /** What takes the place of the accent where nothing else tells a text, or a test ID, from others. */
  readonly marks?: Readonly<Record<string, Style>>;
}

const PAGES: Readonly<Record<string, Page>> = {
  "dashboard, overview": {
    open: (workspace, theme) => openDashboard(workspace, theme, { activeTab: "overview" },
      "swarm-overview-pool-enqueue", "swarm-pool-draft-1-priority-0",
      "swarm-task-participants-toggle-task-101", "dashboard.taskFilterEventsAction"),
    texts: [
      "dashboard.statusActive", "dashboard.tabOverview", "dashboard.taskStatusInProgress", "P3", "task-1",
      "frontend · agent-1", "members.openSessionAction", "members.otherAgentsViewAllAction",
      "events.taskFilterBanner", "events.kind.status_changed", "events.taskRefLabel",
    ],
    marks: {
      "P0": BOLD, "pool.claimMode.exclusive": BOLD, "dashboard.filterAll": BOLD, "events.allKindsFilter": BOLD,
      "swarm-task-participation-claim-101": UNDERLINED, "swarm-task-participation-claim-101-5": UNDERLINED,
    },
  },
  "dashboard, collaboration": {
    open: (workspace, theme) =>
      openDashboard(workspace, theme, { activeTab: "overview", sideRailTab: "collaboration" }),
    texts: [
      "collaboration.contractTaskLink", "collaboration.claimOwnerLabel", "pool.participantStatus.in_progress",
    ],
    marks: { "dashboard.filterAll": BOLD, "events.allKindsFilter": BOLD },
  },
  "dashboard, messages": {
    open: (workspace, theme) => openDashboard(workspace, theme, { activeTab: "overview" },
      "overview.viewTaskMessages", "board-filter-kind-finding"),
    texts: [
      "board.filterKindFinding", "board.filterTaskLabel: task-1", "board.filterResetAction", "events.loadOlderAction",
    ],
    marks: { "events.allKindsFilter": BOLD },
  },
  "dashboard, members": {
    open: (workspace, theme) =>
      openDashboard(workspace, theme, { activeTab: "members" }, "swarm-pool-increase-backend"),
    texts: [
      "members.scale.confirmAction", "members.roleKind.commander", "members.openSessionAction",
      "members.workerPool.currentTask", "members.status.initializing",
    ],
    marks: { "33": UNDERLINED, "events.allKindsFilter": BOLD },
  },
  "dashboard, graph": {
    open: (workspace, theme) =>
      openDashboard(workspace, theme, { activeTab: "graph" }, "swarm-graph-node-agent-5"),
    texts: ["graph.detailOpenSessionAction", "2"],
    marks: {
      "graph.relation.all": BOLD, "board.filterScopeAll": BOLD, "Direct": BOLD, "events.allKindsFilter": BOLD,
    },
  },
  "team panel": {
    open: (workspace, theme) => openView(workspace, ["team-panel", "TeamWorkspacePanel"],
      { ...workspace.samples.TeamWorkspacePanel[1], theme }),
    texts: ["panel.noDirectEditBadge", "panel.openDashboardAction", "panel.commanderBadge"],
  },
  "team panel, tasks of a run": {
    async open(workspace, theme) {
      const [, props] = workspace.samples.SwarmPanelSection;
      const { transport } = createLargeRun(() => 1_000);
      const { board, dashboard } = { ...props, ...(await transport.getBoardDetail({ ...props })) };
      return openView(workspace, ["swarm-panel-section", "SwarmPanelSection"],
        { ...props, theme, board, dashboard }, "panel.swarm.subtabs.tasks");
    },
    texts: ["panel.swarm.taskStatuses.in_progress 120", "task-1"],
  },
  "team list in a chat": {
    open: (workspace, theme) => openView(workspace, ["roster-timeline", "TeamRosterTimelineCard"], {
      ...workspace.samples.TeamWorkspacePanel[1], theme, timestamp: 1_000, agentId: "root",
      item: { data: { callId: "roster", status: "running" } },
    }),
    texts: ["rosterTimeline.runningSummary"],
  },
  "settings": {
    open: (workspace, theme) => openView(workspace, ["settings-screen", "TeamSettingsScreen"],
      { ...workspace.samples.TeamSettingsScreen[1], theme }),
    texts: ["settings.orchestration.noDirectEditOnTag", "settings.members.autoBadge"],
  },
  "settings, member": {
    open(workspace, theme) {
      const [, props] = workspace.samples.MemberEditorModal;
      workspace.renderer.state.rpcHandler = async () => ({ controls: [], defaults: {}, error: null });
      const initialMember = {
        ...props.initialMember, provider: "codex", model: "main",
        additionalModels: [{ provider: "codex", model: "side", thinkingOptionId: "", modeId: "", features: {} }],
      };
      return openView(workspace, ["member-editor-modal", "MemberEditorModal"],
        { ...props, theme, providers: [PROVIDER], initialMember }, "memberModal.candidateSlotLabel");
    },
    texts: ["memberModal.addSlotShortAction", "memberModal.setPrimaryAction"],
  },
  "settings, team of a project": {
    open(workspace, theme) {
      const team = {
        format: "paseo-team-manager" as const, version: 1 as const, name: "Team",
        members: [{
          roleId: "frontend", name: "Frontend", purpose: "UI", maxConcurrency: 2,
          modelHint: { provider: PROVIDER.provider, model: "main" },
        }],
      };
      const analysis = analyzeProjectTeamPreview({
        preview: { ok: true, digest: "digest", team, rawTeam: team, warnings: [] },
        settings: DEFAULT_TEAM_SETTINGS, providers: [PROVIDER], comparePreset: null, suffixLabel: "Import",
      });
      return openView(workspace, ["project-team-preview", "ProjectTeamPreview"], {
        theme, analysis, fileId: "file", relativePath: "team.json", providers: [PROVIDER],
        workspaceId: "workspace", workspaceLabel: "Review",
      }, "settings.projectTeams.preview.adoptHintChip");
    },
    texts: ["settings.projectTeams.preview.usingHintChip"],
  },
  "settings, team planner": {
    async open(workspace, theme) {
      const { renderer } = workspace;
      const catalog = { providers: [PROVIDER], catalogFresh: true, catalogVersion: "1:1" };
      const agent = { id: "root", workspaceId: "workspace", title: "Root", status: "idle", provider: "codex", cwd: "/repo" };
      const [workspaces, agents] = [[{ id: "workspace" }], [{ id: "root" }]];
      Object.assign(renderer.sdk, {
        useWorkspaces: () => workspaces, useAgents: () => agents, useAgent: () => agent,
      });
      renderer.state.rpcHandler = async (def, request) =>
        (def as { name: string }).name === "team.planning_prepare"
          ? { ok: true, request, choices: [{ key: "m1", provider: "codex", model: "main" }] }
          : catalog;
      const { TeamPlanner } = renderer.load<Record<string, Component>>("team-planner.tsx");
      const view = renderer.mount(TeamPlanner, { theme, settings: DEFAULT_TEAM_SETTINGS, catalog });
      await settle();
      input(collectNodesByPredicate(view.tree, ({ type }) => type === "TextInput")[0], "Ship it");
      await settle(() => press(collectNodesByPredicate(view.tree, (node) => node.type === "Pressable" &&
        textContent(node) === "settings.teamPlanner.preparePromptAction")[0]));
      return view.tree;
    },
    texts: ["m1: codex/main"],
  },
  "settings, desktop tests": {
    open(workspace, theme) {
      const providers = ["openai:gpt-6-luna"];
      return openView(workspace, ["desktop-qa-settings", "DesktopQaSettingsSection"], {
        ...workspace.samples.TeamSettingsScreen[1], theme, onPatch() {},
        value: { ...resolveDesktopQaSettings(DEFAULT_TEAM_SETTINGS), enabled: true },
        deciderPolicy: {
          ...resolveDesktopQaDeciderPolicy(DEFAULT_TEAM_SETTINGS),
          fallbackEnabled: true, fallbackProviders: providers, authorizedProviders: providers,
        },
      }, "settings.desktopQA.deciderPolicy.title");
    },
    texts: ["settings.desktopQA.deciderOptions.openaiLuna"],
  },
};

/** Writes all of it in the accent color, no matter how well that can be read. */
const ALWAYS_ACCENT = {
  "./accent-text.ts": {
    getAccentTextColor: ({ accent }) => accent,
    getMarkedTextStyle: ({ accent }) => ({ color: accent }),
    getToneTextColor: (_colors, tone) => tone,
  } satisfies typeof import("../accent-text.ts"),
};

/** The text without the values that were put in. */
const getName = ({ text }: ShownText) => text.split(":{")[0];
const getNames = (shown: ShownText) => [getName(shown), shown.testID];

/** Goes by the order of the texts, since some of them tell the time. */
function assertStyles(shown: readonly ShownText[], styles: readonly Style[]): void {
  assert.deepEqual(
    shown.map(({ text, style }) => ({ text, style })),
    styles.map((style, index) => ({ text: shown[index]?.text, style })),
  );
}

describe("text in the accent color", () => {
  for (const [name, { open, texts, marks = {} }] of Object.entries(PAGES)) {
    it(`is only where it can be read: ${name}`, async () => {
      async function read(themeName: PaseoThemeName, modules: object = {}) {
        const workspace = sampleWorkspace();
        Object.assign(workspace.renderer.modules, modules);
        const theme = createPaseoTheme(themeName);
        return readShownTexts(await open(workspace, theme), theme);
      }
      const { colors: dark } = createPaseoTheme("dark");
      const { colors: claude } = createPaseoTheme("claude");

      // It can be read everywhere on the light theme, which must not change at all.
      const getStyle = ({ style }: ShownText) => style;
      assertStyles(await read("light"), (await read("light", ALWAYS_ACCENT)).map(getStyle));

      // On the dark one it can't be read anywhere. There only the texts in it change.
      const before = await read("dark", ALWAYS_ACCENT);
      const isAccented = ({ style }: ShownText) => style.color === dark.accent;
      const accented = new Set(before.filter(isAccented).flatMap(getNames));
      const missing = [...texts, ...Object.keys(marks)].filter((text) => !accented.has(text));
      assert.deepEqual(missing, [], "Not on the page");
      assertStyles(await read("dark"), before.map((shown) => isAccented(shown)
        ? Object.assign({}, shown.style, { color: dark.foreground }, ...getNames(shown).map((name) => marks[name]))
        : shown.style));

      // On this one it depends on the surface, and on its tint.
      const unreadable = (await read("claude"))
        .filter(({ style, contrast }) => style.color === claude.accent && contrast < 4.5)
        .map((shown) => `${getName(shown)}, ${shown.contrast.toFixed(2)}:1`);
      assert.deepEqual([...new Set(unreadable)], []);
    });
  }
});
