import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_TEAM_SETTINGS } from "../../shared/settings.ts";
import { buildSwarmModeTogglePatch } from "../../shared/swarm-mode.ts";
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
