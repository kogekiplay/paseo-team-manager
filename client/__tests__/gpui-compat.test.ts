import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  resolveDesktopQaDeciderPolicy,
  resolveDesktopQaSettings,
} from "../../shared/desktop-qa-settings.ts";
import type { DesktopQaStatusOutput } from "../../shared/freefall-contracts.ts";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import {
  buildSwarmModeTogglePatch,
  DEFAULT_SWARM_MODE_SETTINGS,
} from "../../shared/swarm-mode.ts";
import {
  TEAM_TOOL_TIMELINE_KIND,
  TEAM_TOOL_TIMELINE_VERSION,
  TeamToolTimelineItemDataSchema,
} from "../../shared/team-tool-timeline.ts";
import {
  clampSafeFontScale,
  isDesktopSplitPlatform,
  resolveMonospaceFontFamily,
} from "../platform.ts";
import {
  createSwarmDashboardPresenceRegistry,
  deriveSwarmBannerView,
  PASEO_DESKTOP_SPLIT_MIN_WIDTH,
} from "../settings-layout-model.ts";
import type { SwarmMessageCardModel } from "../swarm-message-card.tsx";
import {
  isPageHidden,
  subscribeSwarmVisibilityRefresh,
  type AppStateLike,
} from "../web.ts";
import {
  act,
  collectNodesByPredicate,
  createRenderer,
  createTestTheme,
  findNodeByTestId,
  input,
  press,
  settle,
  textContent,
  type VNode,
} from "./helpers/renderer.ts";
import { sampleWorkspace } from "./helpers/samples.ts";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

type AnyComponent = (props: Record<string, unknown>) => unknown;

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (typeof style === "function") {
    return flattenStyle(
      (style as (state: { pressed: boolean }) => unknown)({ pressed: false }),
    );
  }
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  return typeof style === "object" ? (style as Record<string, unknown>) : {};
}

describe("client/platform.ts", () => {
  it("detects desktop split platforms including Electron web and GPUI desktop OSes while excluding mobile and empty values", () => {
    for (const os of ["web", "macos", "linux", "windows"]) {
      assert.equal(isDesktopSplitPlatform(os), true, `Expected desktop split for ${os}`);
    }
    for (const os of ["ios", "android", "", "tvos", "unknown", null, undefined]) {
      assert.equal(
        isDesktopSplitPlatform(os),
        false,
        `Expected desktop split disabled for ${String(os)}`,
      );
    }
  });

  it("resolves Menlo for macOS GPUI and iOS while keeping monospace for Electron, Windows/Linux GPUI, and Android", () => {
    // macOS GPUI where Paseo #15438 may still report layout.platform === "web"
    assert.equal(resolveMonospaceFontFamily("web", "macos"), "Menlo");
    assert.equal(resolveMonospaceFontFamily("macos", "macos"), "Menlo");
    assert.equal(resolveMonospaceFontFamily("macos", undefined), "Menlo");
    assert.equal(resolveMonospaceFontFamily(undefined, "macos"), "Menlo");

    // iOS native
    assert.equal(resolveMonospaceFontFamily("ios", "ios"), "Menlo");
    assert.equal(resolveMonospaceFontFamily("ios", undefined), "Menlo");
    assert.equal(resolveMonospaceFontFamily("web", "ios"), "Menlo");

    // Electron web (macOS/Windows/Linux)
    assert.equal(resolveMonospaceFontFamily("web", "web"), "monospace");

    // Windows / Linux GPUI
    assert.equal(resolveMonospaceFontFamily("web", "windows"), "monospace");
    assert.equal(resolveMonospaceFontFamily("windows", "windows"), "monospace");
    assert.equal(resolveMonospaceFontFamily("web", "linux"), "monospace");
    assert.equal(resolveMonospaceFontFamily("linux", "linux"), "monospace");

    // Android & unknown fallbacks
    assert.equal(resolveMonospaceFontFamily("android", "android"), "monospace");
    assert.equal(resolveMonospaceFontFamily(undefined, undefined), "monospace");
  });

  it("clamps valid positive finite font scales to <= 1 and safely falls back to 1 for invalid values", () => {
    assert.equal(clampSafeFontScale(0.75), 0.75);
    assert.equal(clampSafeFontScale(1), 1);
    assert.equal(clampSafeFontScale(1.5), 1);
    assert.equal(clampSafeFontScale(0), 1);
    assert.equal(clampSafeFontScale(-0.5), 1);
    assert.equal(clampSafeFontScale(Number.NaN), 1);
    assert.equal(clampSafeFontScale(Number.POSITIVE_INFINITY), 1);
    assert.equal(clampSafeFontScale(Number.NEGATIVE_INFINITY), 1);
    assert.equal(clampSafeFontScale(null), 1);
    assert.equal(clampSafeFontScale(undefined), 1);
  });
});

describe("ComposerSwarmPill GPUI desktop split detection", () => {
  function mountPillFixture(platformOs: string, windowWidth: number) {
    const { renderer, samples, clock } = sampleWorkspace();
    renderer.state.windowDimensions = { width: windowWidth, height: 800 };
    const presence = createSwarmDashboardPresenceRegistry();
    Object.assign(renderer.modules["react-native"], {
      Platform: { OS: platformOs },
    });
    Object.assign(renderer.ui, {
      ComposerPill: "ComposerPill",
      WorkspaceRowBadge: "WorkspaceRowBadge",
    });

    const agent = {
      cwd: "/repo",
      title: "Root",
      status: "running",
      workspaceId: "workspace",
    };
    const layout = {
      focusedPaneId: "left",
      focusedTabId: "chat",
      panes: [
        { id: "left", kind: "main", activeTabId: "chat", tabIds: ["chat"] },
        { id: "right", kind: "main", activeTabId: "dash", tabIds: ["dash"] },
      ],
      tabs: [
        {
          id: "chat",
          paneId: "left",
          panelId: "paseo/agent",
          params: { agentId: "root" },
        },
        {
          id: "dash",
          paneId: "right",
          panelId: "paseo-team-manager/swarm-dashboard",
          params: { agentId: "root" },
        },
      ],
    };

    const composers = [{ context: "agent", prompt: "hello" }];

    Object.assign(renderer.sdk, {
      useAgent: (_id: string, selector?: (a: typeof agent) => unknown) =>
        selector ? selector(agent) : agent,
      useComposers: () => composers,
      useWorkspaceLayout: (
        _id: string,
        selector?: (l: typeof layout) => unknown,
      ) => (selector ? selector(layout) : layout),
    });

    const values = {
      ...DEFAULT_TEAM_SETTINGS,
      enabled: true,
      swarmMode: buildSwarmModeTogglePatch(undefined, true, {
        nowMs: clock.globals.Date.now(),
        durationHours: 2,
      }),
    };
    const snapshot = () => ({ values });
    Object.assign(renderer.load<object>("settings-store.ts"), {
      useTeamSettingsStore: snapshot,
      getSettingsStoreSnapshot: snapshot,
    });

    const target = { rootCommanderId: "root", workspaceId: "workspace" };
    presence.upsert("dash-1", {
      ...target,
      tabId: "dash",
      rect: { x: 640, y: 500, width: 560, height: 300 },
    });

    const { ComposerSwarmPill } = renderer.load<{
      ComposerSwarmPill: AnyComponent;
    }>("composer-swarm-pill.tsx");

    let measureCalls = 0;
    const view = renderer.mount(
      ComposerSwarmPill,
      {
        ...samples.TeamWorkspacePanel[1],
        agentId: "root",
        store: null,
        swarmDashboardPresenceRegistry: presence,
        resolveDashboardRootTarget: async () => target,
        resolveDashboardRootTargetDetailed: async () => ({
          status: "resolved",
          target,
        }),
        openDashboardForRootTarget: () => {},
      },
      (node) => {
        const ref = node.props.ref as { current: unknown } | undefined;
        if (ref && typeof ref === "object") {
          ref.current = {
            measureInWindow(
              report: (x: number, y: number, w: number, h: number) => void,
            ) {
              measureCalls += 1;
              report(16, 700, 110, 32);
            },
          };
        }
      },
    );

    const hasVisiblePill = () =>
      collectNodesByPredicate(view.tree, (n) => n.type === "ComposerPill")
        .length === 1;

    return { view, hasVisiblePill, getMeasureCalls: () => measureCalls };
  }

  for (const os of ["macos", "linux", "windows", "web"]) {
    it(`enables desktop split detection and hides the pill on wide ${os}`, async () => {
      const { hasVisiblePill, getMeasureCalls } = mountPillFixture(
        os,
        PASEO_DESKTOP_SPLIT_MIN_WIDTH + 200,
      );
      await settle();
      assert.ok(getMeasureCalls() > 0, `Expected pill measurement on ${os}`);
      assert.equal(hasVisiblePill(), false, `Expected pill hidden on wide ${os}`);
    });
  }

  for (const os of ["ios", "android"]) {
    it(`keeps desktop split detection disabled on mobile ${os}`, async () => {
      const { hasVisiblePill, getMeasureCalls } = mountPillFixture(
        os,
        PASEO_DESKTOP_SPLIT_MIN_WIDTH + 200,
      );
      await settle();
      assert.equal(getMeasureCalls(), 0, `Expected no measurement on ${os}`);
      assert.equal(hasVisiblePill(), true, `Expected pill visible on ${os}`);
    });
  }

  it("keeps the pill visible on narrow macOS GPUI windows below split width", async () => {
    const { hasVisiblePill, getMeasureCalls } = mountPillFixture(
      "macos",
      PASEO_DESKTOP_SPLIT_MIN_WIDTH - 100,
    );
    await settle();
    assert.equal(getMeasureCalls(), 0);
    assert.equal(hasVisiblePill(), true);
  });
});

describe("GPUI monospace font resolution in mounted components", () => {
  it("uses Menlo on macOS GPUI (layout.platform='web', Platform.OS='macos') and monospace on Electron/Windows/Linux GPUI in TeamToolTimelineRow", () => {
    for (const [platformOs, expectedFont] of [
      ["macos", "Menlo"],
      ["web", "monospace"],
      ["windows", "monospace"],
      ["linux", "monospace"],
    ] as const) {
      const { renderer, samples } = sampleWorkspace();
      Object.assign(renderer.modules["react-native"], {
        Platform: { OS: platformOs },
      });
      const { TeamToolTimelineRow } = renderer.load<{
        TeamToolTimelineRow: AnyComponent;
      }>("team-tool-timeline.tsx");
      const view = renderer.mount(TeamToolTimelineRow, {
        ...samples.TeamWorkspacePanel[1],
        agentId: "agent-1",
        layout: { compact: false, platform: "web" },
        timestamp: new Date(0),
        item: {
          type: "plugin",
          kind: TEAM_TOOL_TIMELINE_KIND,
          version: TEAM_TOOL_TIMELINE_VERSION,
          data: TeamToolTimelineItemDataSchema.parse({
            callId: "c1",
            tool: "team_swarm_board",
            rawToolName: "mcp__paseo__team_swarm_board",
            status: "completed",
            phase: "complete",
            action: "read",
            summaryText: "Board summary",
            detailText: "Monospace detail line",
          }),
        },
      });
      press(collectNodesByPredicate(view.tree, (n) => n.type === "Pressable")[0]!);
      const detailNode = collectNodesByPredicate(
        view.tree,
        (n) => n.type === "Text" && textContent(n) === "Monospace detail line",
      )[0];
      assert.ok(detailNode, `Expected detail node on ${platformOs}`);
      assert.equal(
        flattenStyle(detailNode.props.style).fontFamily,
        expectedFont,
        `TeamToolTimelineRow fontFamily mismatch on ${platformOs}`,
      );
      view.unmount();
    }
  });

  it("uses Menlo on macOS GPUI and monospace on Electron/Windows/Linux GPUI in TeamRosterTimelineCard raw text", async () => {
    for (const [platformOs, expectedFont] of [
      ["macos", "Menlo"],
      ["web", "monospace"],
      ["windows", "monospace"],
      ["linux", "monospace"],
    ] as const) {
      const { renderer, samples } = sampleWorkspace();
      Object.assign(renderer.modules["react-native"], {
        Platform: { OS: platformOs },
      });
      renderer.state.rpcHandler = async () => ({
        source: null,
        recordedAt: null,
        snapshot: null,
        error: null,
      });
      const { TeamRosterTimelineCard } = renderer.load<{
        TeamRosterTimelineCard: AnyComponent;
      }>("roster-timeline.tsx");
      const view = renderer.mount(TeamRosterTimelineCard, {
        ...samples.TeamWorkspacePanel[1],
        agentId: "root",
        layout: { compact: false, platform: "web" },
        timestamp: 1000,
        item: {
          data: {
            callId: "roster-raw",
            status: "completed",
            embeddedSnapshot: null,
            embeddedText: "## Raw Roster Output",
            errorText: null,
          },
        },
      });
      await settle(() =>
        press(
          collectNodesByPredicate(view.tree, (n) => n.type === "Pressable")[0]!,
        ),
      );
      const rawNode = collectNodesByPredicate(
        view.tree,
        (n) => n.type === "Text" && textContent(n) === "## Raw Roster Output",
      )[0];
      assert.ok(rawNode, `Expected raw roster text on ${platformOs}`);
      assert.equal(
        flattenStyle(rawNode.props.style).fontFamily,
        expectedFont,
        `TeamRosterTimelineCard fontFamily mismatch on ${platformOs}`,
      );
      view.unmount();
    }
  });

  it("uses Menlo on macOS GPUI and monospace on Electron in ProjectTeamsSection and TeamPlanner", async () => {
    for (const [platformOs, expectedFont] of [
      ["macos", "Menlo"],
      ["web", "monospace"],
      ["windows", "monospace"],
    ] as const) {
      const { renderer } = sampleWorkspace();
      const theme = createTestTheme();
      Object.assign(renderer.modules["react-native"], {
        Platform: { OS: platformOs },
      });
      Object.assign(renderer.ui, { copyText: async () => {} });
      const workspaces = [{ id: "workspace" }];
      const agents = [{ id: "root" }];
      const agent = {
        id: "root",
        workspaceId: "workspace",
        title: "Root",
        status: "idle",
        provider: "codex",
        cwd: "/repo",
      };
      const catalog = {
        providers: [
          {
            provider: "codex",
            label: "Codex",
            available: true,
            models: [{ id: "main", label: "Main" }],
          },
        ],
        catalogFresh: true,
        catalogVersion: "1:1",
      };
      Object.assign(renderer.sdk, {
        useWorkspaces: () => workspaces,
        useAgents: () => agents,
        useAgent: () => agent,
      });
      renderer.state.rpcHandler = async (def, request) =>
        (def as { name: string }).name === "team.planning_prepare"
          ? {
              ok: true,
              request,
              choices: [{ key: "m1", provider: "codex", model: "main" }],
            }
          : catalog;

      const { TeamPlanner } = renderer.load<{ TeamPlanner: AnyComponent }>(
        "team-planner.tsx",
      );
      const plannerView = renderer.mount(TeamPlanner, {
        theme,
        settings: DEFAULT_TEAM_SETTINGS,
        catalog,
        catalogLoading: false,
        onRefreshCatalog: async () => {},
        onSavePreset: async () => ({ ok: true }),
        onApplyScope: async () => true,
        onEditSavedPreset: () => {},
        onClose: () => {},
      });
      await settle();
      input(
        collectNodesByPredicate(
          plannerView.tree,
          (n) => n.type === "TextInput",
        )[0]!,
        "Ship GPUI support",
      );
      await settle(() =>
        press(
          collectNodesByPredicate(
            plannerView.tree,
            (n) =>
              n.type === "Pressable" &&
              textContent(n) === "settings.teamPlanner.preparePromptAction",
          )[0]!,
        ),
      );
      const monoNodes = collectNodesByPredicate(
        plannerView.tree,
        (n) =>
          n.type === "Text" &&
          flattenStyle(n.props.style).fontFamily !== undefined,
      );
      assert.ok(
        monoNodes.length >= 2,
        `Expected monospace nodes in TeamPlanner on ${platformOs}`,
      );
      for (const node of monoNodes) {
        assert.equal(
          flattenStyle(node.props.style).fontFamily,
          expectedFont,
          `TeamPlanner fontFamily mismatch on ${platformOs}`,
        );
      }
      plannerView.unmount();

      // ProjectTeamsSection export tab JSON preview
      const { ProjectTeamsSection } = renderer.load<{
        ProjectTeamsSection: AnyComponent;
      }>("project-teams-section.tsx");
      const sectionView = renderer.mount(ProjectTeamsSection, {
        theme,
        settings: DEFAULT_TEAM_SETTINGS,
        activePreset: DEFAULT_TEAM_SETTINGS.presets[0],
        providers: catalog.providers,
        onSavePreset: async () => ({ ok: true }),
        onApplyScope: async () => true,
        onEditSavedPreset: () => {},
      });
      const exportTab = collectNodesByPredicate(
        sectionView.tree,
        (n) =>
          n.type === "Pressable" &&
          textContent(n) === "settings.projectTeams.tabs.exportPreset",
      )[0];
      assert.ok(exportTab, "Expected export mode tab in ProjectTeamsSection");
      press(exportTab);
      const sectionMonoNodes = collectNodesByPredicate(
        sectionView.tree,
        (n) =>
          n.type === "Text" &&
          flattenStyle(n.props.style).fontFamily !== undefined,
      );
      assert.ok(
        sectionMonoNodes.length >= 1,
        `Expected monospace preview node in ProjectTeamsSection on ${platformOs}`,
      );
      for (const node of sectionMonoNodes) {
        assert.equal(
          flattenStyle(node.props.style).fontFamily,
          expectedFont,
          `ProjectTeamsSection fontFamily mismatch on ${platformOs}`,
        );
      }
      sectionView.unmount();
    }
  });
});

describe("client/web.ts in pure GPUI AppState-only environment", () => {
  it("runs isPageHidden and subscribeSwarmVisibilityRefresh with zero errors when document and window are absent", () => {
    const gpuiEnv = {};
    assert.equal(isPageHidden(gpuiEnv), false);

    let state = "active";
    let removed = false;
    const listeners = new Set<(next: string) => void>();
    const appState: AppStateLike = {
      get currentState() {
        return state;
      },
      addEventListener(type, listener) {
        assert.equal(type, "change");
        listeners.add(listener);
        return {
          remove() {
            removed = true;
            listeners.delete(listener);
          },
        };
      },
    };

    const events: string[] = [];
    const unsubscribe = subscribeSwarmVisibilityRefresh(
      () => events.push("refresh"),
      gpuiEnv,
      {
        appState,
        onHide: () => events.push("hide"),
        onAppStateChange: (next) => events.push(`state:${next}`),
      },
    );

    state = "inactive";
    for (const fn of listeners) fn("inactive");
    state = "background";
    for (const fn of listeners) fn("background");
    state = "active";
    for (const fn of listeners) fn("active");

    assert.deepEqual(events, [
      "state:inactive",
      "hide",
      "state:background",
      "hide",
      "state:active",
      "refresh",
    ]);

    unsubscribe();
    assert.equal(removed, true);
    assert.equal(listeners.size, 0);

    // Also safe when AppState itself is absent.
    const noopUnsub = subscribeSwarmVisibilityRefresh(() => {}, gpuiEnv);
    assert.doesNotThrow(() => noopUnsub());
  });
});

describe("SwarmMessageCard defensive PixelRatio.getFontScale fallback", () => {
  function mountCardWithPixelRatio(pixelRatioOverride: unknown) {
    const renderer = createRenderer();
    Object.assign(renderer.modules["react-native"], {
      PixelRatio: pixelRatioOverride,
    });
    const theme = createTestTheme();
    const { SwarmMessageCard, createMessageCardStyles } = renderer.load<{
      SwarmMessageCard: AnyComponent;
      createMessageCardStyles: (t: unknown, compact: boolean) => unknown;
    }>("swarm-message-card.tsx");
    const styles = createMessageCardStyles(theme, false);
    const card: SwarmMessageCardModel = {
      messageId: "msg-gpui-1",
      presentation: {
        messageId: "msg-gpui-1",
        revision: 1,
        hasReviewRevision: true,
        numberLabel: "#1",
        fallbackIdLabel: "#1",
        canReferenceByNumber: true,
        createdAtMs: 1_700_000_000_000,
        kind: "finding",
        audience: "scoped",
        isBlocker: false,
        isContract: false,
        isAnnouncement: false,
        isRedacted: false,
        displayBody: "Long message body that fits on wide screens",
        isLongBody: true,
        routeDegraded: false,
        from: {
          agentId: "worker-1",
          label: "Worker",
          fullLabel: "Worker (frontend)",
          disambiguator: null,
          roleId: "frontend",
          iconName: "Bot",
        },
        recipients: [],
        visibleRecipients: [],
        totalRecipientCount: 0,
        hiddenRecipientCount: 0,
        recipientsTruncated: false,
        truncatedRecipientCount: 0,
        toRoleId: null,
        sourceTaskId: null,
        targetTaskId: null,
        contractKey: null,
        contractVersion: null,
        timeLabel: "10:00",
        ruling: null,
        showRulingStatus: false,
        canRule: false,
      },
      bodyTokens: [{ kind: "text", raw: "Long message body that fits on wide screens" }],
      openableAgentIds: [],
      sourceTaskCounts: null,
      targetTaskCounts: null,
    };

    const view = renderer.mount(SwarmMessageCard, {
      card,
      isHighlighted: false,
      isExpanded: false,
      bodyView: "collapsed",
      theme,
      styles,
      t: (key: string) => key,
      onAttach: () => {},
      onCardLayout: () => {},
      onPressParticipant: () => {},
      onToggleRecipients: () => {},
      onToggleBody: () => {},
      onJumpToMessage: () => {},
      onJumpToTask: undefined,
      onJumpToContract: undefined,
    });

    const fireBodyLayout = (height: number) => {
      const bodyNode = findNodeByTestId(view.tree, "board-message-body-msg-gpui-1");
      assert.ok(bodyNode, "Expected message body Text node");
      const onLayout = bodyNode.props.onLayout as
        | ((event: { nativeEvent: { layout: { height: number } } }) => void)
        | undefined;
      assert.equal(typeof onLayout, "function");
      act(() => onLayout!({ nativeEvent: { layout: { height } } }));
    };

    const hasToggle = () =>
      findNodeByTestId(view.tree, "board-message-toggle-msg-gpui-1") !== null;

    return { view, fireBodyLayout, hasToggle };
  }

  for (const [label, pixelRatio] of [
    ["returns 0", { getFontScale: () => 0 }],
    ["returns NaN", { getFontScale: () => Number.NaN }],
    ["returns negative", { getFontScale: () => -1 }],
    ["missing getFontScale method", {}],
    ["PixelRatio undefined", undefined],
  ] as const) {
    it(`falls back safely to fontScale=1 when PixelRatio ${label}`, () => {
      const { view, fireBodyLayout, hasToggle } =
        mountCardWithPixelRatio(pixelRatio);
      assert.equal(hasToggle(), true);

      // Short measured height (< (4 - 0.5) * 18 * 1 = 63) must mark body as fitting and hide toggle.
      fireBodyLayout(24);
      assert.equal(
        hasToggle(),
        false,
        `Expected toggle hidden for fitting body when PixelRatio ${label}`,
      );

      // Tall measured height (>= 63) must keep toggle visible.
      fireBodyLayout(140);
      assert.equal(
        hasToggle(),
        true,
        `Expected toggle visible for overflowing body when PixelRatio ${label}`,
      );
      view.unmount();
    });
  }
});

describe("paseo-plugin.json backward compatibility", () => {
  it("keeps requirements.paseo and requirements.app at >=0.22.0 for Electron 0.23.2 compatibility", () => {
    const manifestPath = path.join(REPO_ROOT, "paseo-plugin.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      readonly requirements?: {
        readonly paseo?: string;
        readonly app?: string;
      };
    };
    assert.equal(manifest.requirements?.paseo, ">=0.22.0");
    assert.equal(manifest.requirements?.app, ">=0.22.0");
  });
});

function hasPositiveFlex(style: Record<string, unknown>): boolean {
  return typeof style.flex === "number" && style.flex > 0;
}

function assertNoFlexInExplicitColumnContainers(
  root: VNode,
  label: string,
): void {
  const columnContainers = collectNodesByPredicate(
    root,
    (node) => flattenStyle(node.props.style).flexDirection === "column",
  );
  for (const container of columnContainers) {
    for (const child of container.children) {
      if (!child || typeof child !== "object") continue;
      const childStyle = flattenStyle(child.props.style);
      assert.equal(
        hasPositiveFlex(childStyle),
        false,
        `${label}: found flex=${String(childStyle.flex)} inside flexDirection="column" container`,
      );
    }
  }
}

function findDirectChildOfColumn(
  root: VNode,
  predicate: (child: VNode, parent: VNode) => boolean,
): { parent: VNode; child: VNode } | null {
  const containers = collectNodesByPredicate(root, (node) =>
    node.children.some((c) => typeof c === "object" && c !== null),
  );
  for (const parent of containers) {
    for (const child of parent.children) {
      if (child && typeof child === "object" && predicate(child, parent)) {
        return { parent, child };
      }
    }
  }
  return null;
}

describe("GPUI Taffy auto-height column flex:1 collapse prevention", () => {
  it("omits flex:1 on SwarmMessageBoard root when scrollable={false} across feed, emptyRun, and directoryRevoked, and keeps flex:1 when scrollable={true}", () => {
    const { renderer, samples } = sampleWorkspace();
    const { SwarmMessageBoard } = renderer.load<{
      SwarmMessageBoard: AnyComponent;
    }>("swarm-message-board.tsx");
    const baseProps: Record<string, unknown> = { ...samples.SwarmMessageBoard[1] };

    // scrollable={false}: regular message feed
    const embeddedFeed = renderer.mount<Record<string, unknown>>(
      SwarmMessageBoard,
      {
        ...baseProps,
        scrollable: false,
        emptyRun: false,
        directoryRevoked: false,
      },
    );
    const feedRoot = findNodeByTestId(embeddedFeed.tree, "swarm-message-board");
    assert.ok(feedRoot, "Expected swarm-message-board root node");
    assert.equal(feedRoot.type, "View");
    assert.equal(flattenStyle(feedRoot.props.style).flex, undefined);
    assert.equal(flattenStyle(feedRoot.props.style).gap, 10);

    // scrollable={false}: emptyRun state
    embeddedFeed.rerender({
      messages: [],
      messageRoutes: [],
      emptyRun: true,
      directoryRevoked: false,
    });
    const emptyRoot = findNodeByTestId(
      embeddedFeed.tree,
      "swarm-message-board-empty-run",
    );
    assert.ok(emptyRoot, "Expected swarm-message-board-empty-run root node");
    assert.equal(flattenStyle(emptyRoot.props.style).flex, undefined);

    // scrollable={false}: directoryRevoked state
    embeddedFeed.rerender({
      emptyRun: false,
      directoryRevoked: true,
    });
    const revokedRoot = findNodeByTestId(
      embeddedFeed.tree,
      "swarm-message-board-revoked",
    );
    assert.ok(revokedRoot, "Expected swarm-message-board-revoked root node");
    assert.equal(flattenStyle(revokedRoot.props.style).flex, undefined);

    // scrollable={true}: retains flex:1 across all 3 paths
    embeddedFeed.rerender({
      ...baseProps,
      scrollable: true,
      emptyRun: false,
      directoryRevoked: false,
    });
    const scrollFeedRoot = findNodeByTestId(
      embeddedFeed.tree,
      "swarm-message-board",
    );
    assert.ok(scrollFeedRoot, "Expected scrollable swarm-message-board root");
    assert.equal(scrollFeedRoot.type, "ScrollView");
    assert.equal(flattenStyle(scrollFeedRoot.props.style).flex, 1);

    embeddedFeed.rerender({
      messages: [],
      messageRoutes: [],
      scrollable: true,
      emptyRun: true,
      directoryRevoked: false,
    });
    const scrollEmptyRoot = findNodeByTestId(
      embeddedFeed.tree,
      "swarm-message-board-empty-run",
    );
    assert.ok(scrollEmptyRoot);
    assert.equal(flattenStyle(scrollEmptyRoot.props.style).flex, 1);

    embeddedFeed.rerender({
      scrollable: true,
      emptyRun: false,
      directoryRevoked: true,
    });
    const scrollRevokedRoot = findNodeByTestId(
      embeddedFeed.tree,
      "swarm-message-board-revoked",
    );
    assert.ok(scrollRevokedRoot);
    assert.equal(flattenStyle(scrollRevokedRoot.props.style).flex, 1);

    embeddedFeed.unmount();
  });

  it("drops flex:1 on TeamRosterTimelineCard sourceLabelRow in compact column mode and preserves flex:1 in wide row mode", async () => {
    for (const compact of [true, false]) {
      const { renderer, samples } = sampleWorkspace();
      renderer.state.rpcHandler = async () => ({
        source: null,
        recordedAt: null,
        snapshot: null,
        error: null,
      });
      const { TeamRosterTimelineCard } = renderer.load<{
        TeamRosterTimelineCard: AnyComponent;
      }>("roster-timeline.tsx");
      const view = renderer.mount(TeamRosterTimelineCard, {
        ...samples.TeamWorkspacePanel[1],
        agentId: "root",
        layout: { compact, platform: "web" },
        timestamp: 1000,
        item: {
          data: {
            callId: "roster-flex-check",
            status: "completed",
            embeddedSnapshot: null,
            embeddedText: "## Roster",
            errorText: null,
          },
        },
      });
      await settle(() =>
        press(
          collectNodesByPredicate(view.tree, (n) => n.type === "Pressable")[0]!,
        ),
      );
      assertNoFlexInExplicitColumnContainers(
        view.tree,
        `TeamRosterTimelineCard(compact=${compact})`,
      );
      const match = findDirectChildOfColumn(
        view.tree,
        (child, parent) => {
          const parentDir = flattenStyle(parent.props.style).flexDirection;
          return (
            (parentDir === "column" || parentDir === "row") &&
            child.type === "View" &&
            textContent(child) === "rosterTimeline.sourceEmbedded"
          );
        },
      );
      assert.ok(match, `Expected sourceLabelRow in compact=${compact}`);
      const parentStyle = flattenStyle(match.parent.props.style);
      const childStyle = flattenStyle(match.child.props.style);
      if (compact) {
        assert.equal(parentStyle.flexDirection, "column");
        assert.equal(childStyle.flex, undefined);
        assert.equal(childStyle.width, "100%");
      } else {
        assert.equal(parentStyle.flexDirection, "row");
        assert.equal(childStyle.flex, 1);
      }
      view.unmount();
    }
  });

  it("drops flex:1 on SwarmModeCard expiredText and SwarmPanelSection headerLeft in narrow column mode and preserves flex:1 in wide row mode", () => {
    for (const isNarrow of [true, false]) {
      const { renderer, samples } = sampleWorkspace();
      const { SwarmModeCard } = renderer.load<{ SwarmModeCard: AnyComponent }>(
        "swarm-mode-card.tsx",
      );
      const expiredBanner = deriveSwarmBannerView(
        {
          ...DEFAULT_SWARM_MODE_SETTINGS,
          enabled: true,
          expiresAt: 1_000,
        },
        2_000,
      );
      assert.equal(expiredBanner.expired, true);
      const cardView = renderer.mount(SwarmModeCard, {
        theme: samples.TeamSettingsScreen[1].theme,
        locale: "en",
        banner: expiredBanner,
        availableProviders: [],
        isNarrow,
        isCompactLayout: isNarrow,
        resetRevision: 0,
        onToggle: () => {},
        onPatch: () => {},
      });
      assertNoFlexInExplicitColumnContainers(
        cardView.tree,
        `SwarmModeCard(isNarrow=${isNarrow})`,
      );
      const expiredTextNode = collectNodesByPredicate(
        cardView.tree,
        (n) =>
          n.type === "Text" &&
          textContent(n) === "settings.swarm.expiredNotice",
      )[0];
      assert.ok(expiredTextNode, "Expected expiredNotice Text node");
      const expiredStyle = flattenStyle(expiredTextNode.props.style);
      if (isNarrow) {
        assert.equal(expiredStyle.flex, undefined);
        assert.equal(expiredStyle.width, "100%");
      } else {
        assert.equal(expiredStyle.flex, 1);
      }
      cardView.unmount();

      const { SwarmPanelSection } = renderer.load<{
        SwarmPanelSection: AnyComponent;
      }>("swarm-panel-section.tsx");
      const panelView = renderer.mount(SwarmPanelSection, {
        ...samples.SwarmPanelSection[1],
        isNarrow,
      });
      assertNoFlexInExplicitColumnContainers(
        panelView.tree,
        `SwarmPanelSection(isNarrow=${isNarrow})`,
      );
      const headerMatch = findDirectChildOfColumn(
        panelView.tree,
        (child, parent) => {
          const parentDir = flattenStyle(parent.props.style).flexDirection;
          return (
            (parentDir === "column" || parentDir === "row") &&
            child.type === "View" &&
            textContent(child).includes("panel.swarm.label")
          );
        },
      );
      assert.ok(headerMatch, `Expected SwarmPanelSection headerLeft (isNarrow=${isNarrow})`);
      const headerLeftStyle = flattenStyle(headerMatch.child.props.style);
      if (isNarrow) {
        assert.equal(flattenStyle(headerMatch.parent.props.style).flexDirection, "column");
        assert.equal(headerLeftStyle.flex, undefined);
        assert.equal(headerLeftStyle.width, "100%");
      } else {
        assert.equal(flattenStyle(headerMatch.parent.props.style).flexDirection, "row");
        assert.equal(headerLeftStyle.flex, 1);
      }
      panelView.unmount();
    }
  });

  it("omits flex:1 in narrow column containers across TeamSettingsScreen, DesktopQaSettingsSection, and TeamWorkspacePanel while preserving wide row flex:1", async () => {
    for (const narrow of [true, false]) {
      const width = narrow ? 380 : 1200;
      const layout = { compact: narrow, platform: "web" };

      // 1. DesktopQaSettingsSection (alertBannerLeft, baselineInfo, numericField)
      {
        const { renderer, samples } = sampleWorkspace();
        renderer.state.windowDimensions = { width, height: 800 };
        const { DesktopQaSettingsSection } = renderer.load<{
          DesktopQaSettingsSection: AnyComponent;
        }>("desktop-qa-settings.tsx");
        const view = renderer.mount(DesktopQaSettingsSection, {
          ...samples.TeamSettingsScreen[1],
          layout,
          value: { ...resolveDesktopQaSettings(DEFAULT_TEAM_SETTINGS), enabled: true },
          deciderPolicy: resolveDesktopQaDeciderPolicy(DEFAULT_TEAM_SETTINGS),
          statusError: "probe failed",
          onPatch: () => {},
          onRefreshStatus: () => {},
        });
        const policyToggle = collectNodesByPredicate(
          view.tree,
          (n) =>
            n.type === "Pressable" &&
            textContent(n).includes("settings.desktopQA.deciderPolicy.title"),
        )[0];
        assert.ok(policyToggle, "Expected deciderPolicy accordion toggle");
        press(policyToggle);
        const advancedToggle = collectNodesByPredicate(
          view.tree,
          (n) =>
            n.type === "Pressable" &&
            textContent(n).includes("settings.desktopQA.advancedToggleShow"),
        )[0];
        assert.ok(advancedToggle, "Expected advanced accordion toggle");
        press(advancedToggle);

        assertNoFlexInExplicitColumnContainers(
          view.tree,
          `DesktopQaSettingsSection(narrow=${narrow})`,
        );

        const alertMatch = findDirectChildOfColumn(
          view.tree,
          (child, parent) =>
            parent.props.accessibilityRole === "alert" &&
            child.type === "View" &&
            textContent(child).includes("probe failed"),
        );
        assert.ok(alertMatch, `Expected alertBannerLeft (narrow=${narrow})`);
        assert.equal(
          flattenStyle(alertMatch.child.props.style).flex,
          narrow ? undefined : 1,
        );
        if (narrow) {
          assert.equal(flattenStyle(alertMatch.child.props.style).width, "100%");
        }
        view.unmount();
      }

      // 2. TeamSettingsScreen (overviewSwitchCell, memberTitleRow, memberRespLine, flexInput)
      {
        const { renderer, samples } = sampleWorkspace();
        renderer.state.windowDimensions = { width, height: 800 };
        const { TeamSettingsScreen } = renderer.load<{
          TeamSettingsScreen: AnyComponent;
        }>("settings-screen.tsx");
        const view = renderer.mount(TeamSettingsScreen, {
          ...samples.TeamSettingsScreen[1],
          layout,
        });
        await settle();
        assertNoFlexInExplicitColumnContainers(
          view.tree,
          `TeamSettingsScreen/orchestration(narrow=${narrow})`,
        );
        const switchCellMatch = findDirectChildOfColumn(
          view.tree,
          (child, parent) => {
            const parentDir = flattenStyle(parent.props.style).flexDirection;
            return (
              (parentDir === "column" || parentDir === "row") &&
              child.type === "View" &&
              child.children.some(
                (grandchild) =>
                  typeof grandchild === "object" &&
                  grandchild !== null &&
                  grandchild.type === "SettingsSwitch" &&
                  grandchild.props.label === "settings.overview.teamModeLabel",
              )
            );
          },
        );
        assert.ok(switchCellMatch, `Expected overviewSwitchCell (narrow=${narrow})`);
        assert.equal(
          flattenStyle(switchCellMatch.child.props.style).flex,
          narrow ? undefined : 1,
        );

        // Switch to General tab and open Excluded Directories to verify flexInput
        const generalTab = collectNodesByPredicate(
          view.tree,
          (n) =>
            n.type === "Pressable" &&
            textContent(n).includes("settings.tabs.general"),
        )[0];
        assert.ok(generalTab, "Expected general settings tab");
        press(generalTab);
        const excludedToggle = collectNodesByPredicate(
          view.tree,
          (n) =>
            n.type === "Pressable" &&
            textContent(n).includes("settings.generalTab.excludedDirsAccordionTitle"),
        )[0];
        assert.ok(excludedToggle, "Expected excludedDirs accordion toggle");
        press(excludedToggle);
        assertNoFlexInExplicitColumnContainers(
          view.tree,
          `TeamSettingsScreen/general(narrow=${narrow})`,
        );
        const dirInput = collectNodesByPredicate(
          view.tree,
          (n) =>
            n.type === "TextInput" &&
            n.props.placeholder === "settings.excludedDirs.inputPlaceholder",
        )[0];
        assert.ok(dirInput, "Expected excluded directory TextInput");
        assert.equal(
          flattenStyle(dirInput.props.style).flex,
          narrow ? undefined : 1,
        );
        view.unmount();
      }

      // 3. TeamWorkspacePanel (headerTitleRow, swarmBarLeft, itemTitleRow, and standalone memberItemTitleRow)
      {
        const { renderer, samples } = sampleWorkspace();
        renderer.state.windowDimensions = { width, height: 800 };
        const { TeamWorkspacePanel } = renderer.load<{
          TeamWorkspacePanel: AnyComponent;
        }>("team-panel.tsx");
        const view = renderer.mount(TeamWorkspacePanel, {
          ...samples.TeamWorkspacePanel[1],
          layout,
        });
        await settle();
        assertNoFlexInExplicitColumnContainers(
          view.tree,
          `TeamWorkspacePanel(narrow=${narrow})`,
        );

        // Check headerTitleRow inside headerRow (workspace title in sampleWorkspace is "Review")
        const headerMatch = findDirectChildOfColumn(
          view.tree,
          (child, parent) => {
            const parentDir = flattenStyle(parent.props.style).flexDirection;
            return (
              (parentDir === "column" || parentDir === "row") &&
              child.type === "View" &&
              textContent(child) === "Review"
            );
          },
        );
        assert.ok(headerMatch, `Expected TeamWorkspacePanel headerTitleRow (narrow=${narrow})`);
        assert.equal(
          flattenStyle(headerMatch.child.props.style).flex,
          narrow ? undefined : 1,
        );

        // Check swarmBarLeft inside swarmBarTopRow
        const swarmBarMatch = findDirectChildOfColumn(
          view.tree,
          (child, parent) => {
            const parentDir = flattenStyle(parent.props.style).flexDirection;
            return (
              (parentDir === "column" || parentDir === "row") &&
              child.type === "View" &&
              textContent(child).startsWith("panel.swarm.label")
            );
          },
        );
        assert.ok(swarmBarMatch, `Expected TeamWorkspacePanel swarmBarLeft (narrow=${narrow})`);
        assert.equal(
          flattenStyle(swarmBarMatch.child.props.style).flex,
          narrow ? undefined : 1,
        );

        // Check itemTitleRow inside itemHeader (agent card for "worker")
        const agentTitleMatch = findDirectChildOfColumn(
          view.tree,
          (child, parent) => {
            const parentDir = flattenStyle(parent.props.style).flexDirection;
            return (
              (parentDir === "column" || parentDir === "row") &&
              child.type === "View" &&
              textContent(child).startsWith("workerbackend")
            );
          },
        );
        assert.ok(agentTitleMatch, `Expected TeamWorkspacePanel itemTitleRow (narrow=${narrow})`);
        assert.equal(
          flattenStyle(agentTitleMatch.child.props.style).flex,
          narrow ? undefined : 1,
        );

        // Expand Team Roster accordion to check standalone memberItemTitleRow inside always-column itemCard
        const membersToggle = collectNodesByPredicate(
          view.tree,
          (n) =>
            n.type === "Pressable" &&
            textContent(n).includes("panel.rosterAccordionTitle"),
        )[0];
        assert.ok(membersToggle, `Expected TeamWorkspacePanel roster toggle (narrow=${narrow})`);
        press(membersToggle);
        const firstMember = DEFAULT_TEAM_SETTINGS.presets[0].members[0];
        const memberTitleMatch = findDirectChildOfColumn(
          view.tree,
          (child, parent) =>
            child.type === "View" &&
            flattenStyle(parent.props.style).flexDirection === undefined &&
            textContent(child).startsWith(firstMember.name + firstMember.roleId),
        );
        assert.ok(
          memberTitleMatch,
          `Expected memberItemTitleRow inside always-column itemCard (narrow=${narrow})`,
        );
        assert.equal(
          flattenStyle(memberTitleMatch.child.props.style).flex,
          undefined,
          `Expected memberItemTitleRow to omit flex:1 even when narrow=${narrow}`,
        );
        view.unmount();
      }
    }
  });

  it("omits flex:1 on ProjectTeamsSection workspaceSelectWrap inside default column workspaceBar while keeping flex:1 on row modeTabButton", () => {
    for (const narrow of [true, false]) {
      const { renderer } = sampleWorkspace();
      const theme = createTestTheme();
      renderer.state.windowDimensions = {
        width: narrow ? 380 : 1200,
        height: 800,
      };
      const workspaces = [{ id: "workspace", key: "workspace" }];
      const workspaceSnapshot = {
        id: "workspace",
        title: "Review",
        projectDisplayName: "Paseo",
        projectRootPath: "/repo/paseo-team-manager",
        directory: "/repo/paseo-team-manager",
      };
      Object.assign(renderer.sdk, {
        useWorkspaces: () => workspaces,
        useWorkspace: () => workspaceSnapshot,
      });

      const { ProjectTeamsSection } = renderer.load<{
        ProjectTeamsSection: AnyComponent;
      }>("project-teams-section.tsx");
      const view = renderer.mount(ProjectTeamsSection, {
        theme,
        layout: { compact: narrow, platform: "web" },
        settings: DEFAULT_TEAM_SETTINGS,
        activePreset: DEFAULT_TEAM_SETTINGS.presets[0],
        providers: [],
        onSavePreset: async () => ({ ok: true }),
        onApplyScope: async () => true,
        onEditSavedPreset: () => {},
      });

      assertNoFlexInExplicitColumnContainers(
        view.tree,
        `ProjectTeamsSection(narrow=${narrow})`,
      );

      // workspaceSelectWrap is a direct child of default column workspaceBar (flexDirection === undefined)
      const workspaceWrapMatch = findDirectChildOfColumn(
        view.tree,
        (child, parent) =>
          child.type === "View" &&
          parent.type === "View" &&
          flattenStyle(parent.props.style).flexDirection === undefined &&
          flattenStyle(parent.props.style).gap === 8 &&
          textContent(child).includes("settings.projectTeams.workspaceLabel"),
      );
      assert.ok(
        workspaceWrapMatch,
        `Expected workspaceSelectWrap inside default column workspaceBar (narrow=${narrow})`,
      );
      assert.equal(
        hasPositiveFlex(flattenStyle(workspaceWrapMatch.child.props.style)),
        false,
        `Expected workspaceSelectWrap to omit flex:1 inside column workspaceBar (narrow=${narrow})`,
      );
      assert.equal(
        flattenStyle(workspaceWrapMatch.child.props.style).flex,
        undefined,
      );

      // Verify all direct children of workspaceBar omit positive flex
      for (const child of workspaceWrapMatch.parent.children) {
        if (!child || typeof child !== "object") continue;
        assert.equal(
          hasPositiveFlex(flattenStyle(child.props.style)),
          false,
          `Expected no positive flex child in workspaceBar (narrow=${narrow})`,
        );
      }

      // Row sibling modeTabButton inside modeSwitchRow (flexDirection: "row") retains flex: 1
      const modeTabMatch = findDirectChildOfColumn(
        view.tree,
        (child, parent) =>
          child.type === "Pressable" &&
          flattenStyle(parent.props.style).flexDirection === "row" &&
          textContent(child) === "settings.projectTeams.tabs.discoverImport",
      );
      assert.ok(
        modeTabMatch,
        `Expected modeTabButton inside row modeSwitchRow (narrow=${narrow})`,
      );
      assert.equal(flattenStyle(modeTabMatch.child.props.style).flex, 1);

      view.unmount();
    }
  });

  it("omits flex:1 on DesktopQaSettingsSection calloutText inside default column providerGroup while preserving flex:1 inside row calloutBox", () => {
    const statusWithCallouts: DesktopQaStatusOutput = {
      enabled: true,
      health: {
        checkedAt: 1735000000000,
        ageMs: 120,
        platform: "darwin",
        source: "live",
        installed: true,
        appVersion: "0.3.1",
        build: "310",
        clientUpgraded: true,
        freefallRunning: true,
        brainOnline: true,
        clientConnected: true,
        mcpAvailable: true,
        routeVerified: true,
        mode: "background",
        screenRecording: "granted",
        accessibility: "granted",
        microphone: "unknown",
        talkShortcut: "unknown",
        diagnosticFreshness: "recent",
        privateBinding: "verified",
        targetVerified: true,
        frameAvailable: true,
        configuredPlanner: "inherit",
        runningPlanner: "ollama:codex/gpt-6.1-terra",
        configuredDecider: "inherit",
        runningDecider: "openai:gpt-6-luna",
        decisionBackend: "openai:gpt-6-luna",
        geminiConfigured: true,
        geminiAuthorized: true,
        modelHealth: {
          planner: { state: "quota_exhausted" },
          decider: { state: "available" },
        },
        axCapabilities: {
          axTrusted: true,
          semanticTreeAvailable: true,
          targetValidated: true,
          coordinateMappingAvailable: true,
          freefallElementTableAvailable: true,
          fastExecutionAvailable: true,
          failureReason: null,
        },
        axAdapterAvailable: true,
        blockedReason: null,
      },
      metrics: {
        sampleCount: 1,
        successRate: 1,
        firstAttemptPassRate: 1,
        p50Ms: 1200,
        p95Ms: 1200,
        lastDurationMs: 1200,
        lastFailureReason: null,
      },
      lock: {
        state: "idle",
        queueLength: 0,
        ownedByCurrentTeam: false,
        occupiedByOtherWorkspace: false,
        waitMs: null,
      },
    };

    const verify = (narrow: boolean) => {
      const { renderer, samples } = sampleWorkspace();
      renderer.state.windowDimensions = {
        width: narrow ? 380 : 1200,
        height: 800,
      };
      const { DesktopQaSettingsSection } = renderer.load<{
        DesktopQaSettingsSection: AnyComponent;
      }>("desktop-qa-settings.tsx");
      const view = renderer.mount<Record<string, unknown>>(
        DesktopQaSettingsSection,
        {
          ...samples.TeamSettingsScreen[1],
          layout: { compact: narrow, platform: "web" },
          value: {
            ...resolveDesktopQaSettings(DEFAULT_TEAM_SETTINGS),
            enabled: true,
          },
          deciderPolicy: {
            ...resolveDesktopQaDeciderPolicy(DEFAULT_TEAM_SETTINGS),
            fallbackEnabled: true,
            fallbackProviders: ["openai:gpt-6-luna"],
            authorizedProviders: [],
          },
          status: statusWithCallouts,
          onPatch: () => {},
          onRefreshStatus: () => {},
        },
      );

      const policyToggle: VNode | undefined = collectNodesByPredicate(
        view.tree,
        (n) =>
          n.type === "Pressable" &&
          textContent(n).includes("settings.desktopQA.deciderPolicy.title"),
      )[0];
      assert.ok(policyToggle, "Expected deciderPolicy accordion toggle");
      press(policyToggle);

      const healthToggle: VNode | undefined = collectNodesByPredicate(
        view.tree,
        (n) =>
          n.type === "Pressable" &&
          textContent(n).includes("settings.desktopQA.healthAccordionTitle"),
      )[0];
      assert.ok(healthToggle, "Expected health accordion toggle");
      press(healthToggle);

      assertNoFlexInExplicitColumnContainers(
        view.tree,
        `DesktopQaSettingsSection/callouts(narrow=${narrow})`,
      );

      // 1. Default column providerGroup -> noAuthorizedOverlapHint must omit flex:1
      const overlapMatch = findDirectChildOfColumn(
        view.tree,
        (child, parent) =>
          child.type === "Text" &&
          parent.type === "View" &&
          textContent(child) ===
            "settings.desktopQA.deciderPolicy.noAuthorizedOverlapHint",
      );
      assert.ok(
        overlapMatch,
        `Expected noAuthorizedOverlapHint inside providerGroup (narrow=${narrow})`,
      );
      assert.equal(
        flattenStyle(overlapMatch.parent.props.style).flexDirection,
        undefined,
        `Expected providerGroup to be a default column container (narrow=${narrow})`,
      );
      assert.equal(
        flattenStyle(overlapMatch.child.props.style).flex,
        undefined,
        `Expected noAuthorizedOverlapHint to omit flex:1 in column providerGroup (narrow=${narrow})`,
      );

      // 2. Row calloutBox -> upgradeReminder retains flex:1
      const upgradeMatch = findDirectChildOfColumn(
        view.tree,
        (child, parent) =>
          child.type === "Text" &&
          parent.type === "View" &&
          textContent(child) ===
            "settings.desktopQA.statusPanel.upgradeReminder",
      );
      assert.ok(
        upgradeMatch,
        `Expected upgradeReminder inside calloutBox (narrow=${narrow})`,
      );
      assert.equal(
        flattenStyle(upgradeMatch.parent.props.style).flexDirection,
        "row",
      );
      assert.equal(flattenStyle(upgradeMatch.child.props.style).flex, 1);

      // 3. Row calloutBox -> retryPausedNotice retains flex:1
      const retryPausedMatch = findDirectChildOfColumn(
        view.tree,
        (child, parent) =>
          child.type === "Text" &&
          parent.type === "View" &&
          textContent(child) ===
            "settings.desktopQA.statusPanel.retryPausedNotice",
      );
      assert.ok(
        retryPausedMatch,
        `Expected retryPausedNotice inside calloutBox (narrow=${narrow})`,
      );
      assert.equal(
        flattenStyle(retryPausedMatch.parent.props.style).flexDirection,
        "row",
      );
      assert.equal(flattenStyle(retryPausedMatch.child.props.style).flex, 1);

      view.unmount();
    };

    verify(true);
    verify(false);
  });
});
