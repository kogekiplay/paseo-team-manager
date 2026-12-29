import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import ts from "typescript";
import { defineTranslations } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import {
  SwarmPoolProjectionSchema,
  type SwarmCoParticipationEdge,
  type SwarmDashboardGraphEdge,
  type SwarmDashboardMember,
  type SwarmDashboardProjectionV1,
  type SwarmPoolProjection,
  type SwarmPoolWorkerSummary,
  type WorkspaceSwarmBoardSummary,
  type WorkspaceSwarmMessageSummary,
  type WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import * as swarmBoardModel from "../swarm-board-model.ts";
import { buildSwarmDashboardAgentDisplayPartsMap } from "../swarm-dashboard-model.ts";
import * as swarmGraphModel from "../swarm-graph-model.ts";
import * as swarmMembersModel from "../swarm-members-model.ts";
import type * as SwarmGraphModule from "../swarm-graph.tsx";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..", "..");
const EM_DASH = "\u2014";

interface RenderedNode {
  readonly type: string;
  readonly props: Record<string, unknown>;
  readonly children: readonly RenderedChild[];
}

type RenderedChild = RenderedNode | string | number | boolean | null | undefined;

interface MockHookHarness {
  render<P>(component: (props: P) => unknown, props: P): RenderedNode;
  setLocale(nextLocale: string): void;
  reset(): void;
}

function createGraphTestEnvironment() {
  let activeLocale = "en";
  const enRaw = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, "client", "locales", "swarm.en.json"),
      "utf8",
    ),
  ) as Record<string, never>;
  const zhRaw = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, "client", "locales", "swarm.zh-CN.json"),
      "utf8",
    ),
  ) as Record<string, never>;
  const swarmMessages = defineTranslations({
    resources: {
      en: enRaw,
      "zh-CN": zhRaw,
    },
  });
  const listeners = new Set<() => void>();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => activeLocale,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });

  const states: unknown[] = [];
  const memos: Array<{ deps: readonly unknown[]; value: unknown }> = [];
  const refs: Array<{ current: unknown }> = [];
  let stateCursor = 0;
  let memoCursor = 0;
  let refCursor = 0;

  function depsEqual(
    prev: readonly unknown[] | undefined,
    next: readonly unknown[],
  ): boolean {
    if (!prev || prev.length !== next.length) return false;
    for (let i = 0; i < next.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return false;
    }
    return true;
  }

  function normalizeChildren(input: unknown): RenderedChild[] {
    if (input === null || input === undefined || typeof input === "boolean") {
      return [];
    }
    if (Array.isArray(input)) {
      const out: RenderedChild[] = [];
      for (const item of input) {
        out.push(...normalizeChildren(item));
      }
      return out;
    }
    return [input as RenderedChild];
  }

  function createElementNode(
    type: unknown,
    props: Record<string, unknown> | null,
  ): RenderedChild {
    const safeProps = props ?? {};
    if (type === FragmentSymbol) {
      return {
        type: "Fragment",
        props: {},
        children: normalizeChildren(safeProps.children),
      };
    }
    if (typeof type === "function") {
      return (type as (p: Record<string, unknown>) => RenderedChild)(safeProps);
    }
    const { children, ...restProps } = safeProps;
    return {
      type: String(type),
      props: restProps,
      children: normalizeChildren(children),
    };
  }

  const FragmentSymbol = Symbol("Fragment");

  const mockReact = {
    Fragment: FragmentSymbol,
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] =
          typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states[idx] as T;
        states[idx] =
          typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      };
      return [states[idx] as T, setState];
    },
    useMemo<T>(factory: () => T, deps: readonly unknown[]): T {
      const idx = memoCursor++;
      const prev = memos[idx];
      if (prev && depsEqual(prev.deps, deps)) {
        return prev.value as T;
      }
      const value = factory();
      memos[idx] = { deps, value };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(
      fn: T,
      deps: readonly unknown[],
    ): T {
      return mockReact.useMemo(() => fn, deps);
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refCursor++;
      if (!refs[idx]) {
        refs[idx] = { current: initial };
      }
      return refs[idx] as { current: T };
    },
  };

  const mockJsxRuntime = {
    Fragment: FragmentSymbol,
    jsx: createElementNode,
    jsxs: createElementNode,
  };

  const mockReactNative = {
    View: "View",
    Text: "Text",
    Pressable: "Pressable",
    StyleSheet: {
      create<T extends Record<string, unknown>>(styles: T): T {
        return styles;
      },
    },
  };

  const mockPaseoClient = {
    useTranslation(messages: typeof swarmMessages) {
      return {
        locale: activeLocale,
        t: (key: string, ...args: unknown[]) =>
          runtime.resolve(
            (
              messages.message as (
                k: string,
                ...a: unknown[]
              ) => ReturnType<typeof messages.message>
            )(key, ...args),
            activeLocale,
          ),
      };
    },
  };

  const mockPaseoUi = {
    Icon: "Icon",
    ScrollView: "ScrollView",
  };

  const src = fs.readFileSync(
    path.join(REPO_ROOT, "client", "swarm-graph.tsx"),
    "utf8",
  );
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });

  const nodeRequire = createRequire(import.meta.url);
  const customRequire = (specifier: string): unknown => {
    switch (specifier) {
      case "react":
        return mockReact;
      case "react/jsx-runtime":
        return mockJsxRuntime;
      case "react-native":
        return mockReactNative;
      case "@getpaseo/plugin/client":
        return mockPaseoClient;
      case "@getpaseo/plugin/client/ui":
        return mockPaseoUi;
      case "./swarm-board-model.ts":
        return swarmBoardModel;
      case "./swarm-graph-model.ts":
        return swarmGraphModel;
      case "./swarm-members-model.ts":
        return swarmMembersModel;
      case "./swarm-translations.ts":
        return { swarmMessages };
      default:
        return nodeRequire(specifier);
    }
  };

  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
  const runner = new Function("require", "module", "exports", transpiled.outputText);
  runner(customRequire, moduleObj, moduleObj.exports);

  const harness: MockHookHarness = {
    render(component, props) {
      stateCursor = 0;
      memoCursor = 0;
      refCursor = 0;
      const rendered = component(props);
      assert.ok(
        rendered && typeof rendered === "object",
        "Expected rendered root node",
      );
      return rendered as RenderedNode;
    },
    setLocale(nextLocale) {
      activeLocale = nextLocale;
    },
    reset() {
      states.length = 0;
      memos.length = 0;
      refs.length = 0;
      stateCursor = 0;
      memoCursor = 0;
      refCursor = 0;
    },
  };

  return {
    mod: moduleObj.exports as unknown as typeof SwarmGraphModule,
    harness,
  };
}

function isRenderedNode(value: RenderedChild): value is RenderedNode {
  return typeof value === "object" && value !== null && "type" in value;
}

function findAll(
  root: RenderedNode,
  predicate: (node: RenderedNode) => boolean,
): RenderedNode[] {
  const result: RenderedNode[] = [];
  const visit = (node: RenderedNode) => {
    if (predicate(node)) {
      result.push(node);
    }
    for (const child of node.children) {
      if (isRenderedNode(child)) {
        visit(child);
      }
    }
  };
  visit(root);
  return result;
}

function findByTestId(root: RenderedNode, testId: string): RenderedNode | null {
  return (
    findAll(root, (node) => node.props.testID === testId)[0] ?? null
  );
}

function collectText(node: RenderedChild): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (!isRenderedNode(node)) return "";
  return node.children.map((child) => collectText(child)).join(" ");
}

function textOf(root: RenderedNode, testId: string): string {
  const node = findByTestId(root, testId);
  assert.ok(node, `Missing ${testId}`);
  return collectText(node);
}

function press(root: RenderedNode, testId: string): void {
  const node = findByTestId(root, testId);
  assert.ok(node, `Missing ${testId}`);
  (node.props.onPress as () => void)();
}

/** Lists what follows `prefix` in each testID that starts with it, in render order. */
function listIds(root: RenderedNode, prefix: string): string[] {
  return findAll(root, (node) => String(node.props.testID).startsWith(prefix)).map(
    (node) => String(node.props.testID).slice(prefix.length),
  );
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map((item) => flattenStyle(item)));
  }
  if (typeof style === "object") {
    return style as Record<string, unknown>;
  }
  return {};
}

const TEST_THEME = {
  colors: {
    surface0: "#0b0f14",
    surface1: "#141a22",
    surface2: "#1d2530",
    border: "#2a3442",
    foreground: "#eef2f6",
    foregroundMuted: "#95a3b3",
    accent: "#4da3ff",
    accentForeground: "#ffffff",
    statusSuccess: "#34d399",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
  },
} as const;

function makeMember(
  overrides: Partial<SwarmDashboardMember> & { agentId: string },
): SwarmDashboardMember {
  return {
    roleId: "backend",
    roleKind: "worker",
    parentAgentId: "cmd-1",
    taskId: null,
    status: "running",
    pendingWakeup: false,
    agentWorkspaceId: "ws-main",
    navigable: true,
    ...overrides,
  };
}

function makeTask(
  overrides: Partial<WorkspaceSwarmTaskSummary> & { taskId: string },
): WorkspaceSwarmTaskSummary {
  return {
    parentTaskId: null,
    roleId: "backend",
    title: overrides.taskId,
    status: "in_progress",
    ownerAgentId: null,
    ownerRoleId: null,
    dependsOn: [],
    isolation: "inherit",
    workspaceId: null,
    branchName: null,
    allowLeadSpawn: false,
    waitingOn: null,
    integrationStatus: "none",
    updatedAtMs: 1_700_000_000_000,
    version: 1,
    ...overrides,
  };
}

function makeBoard(
  tasks: readonly WorkspaceSwarmTaskSummary[] = [],
  recentMessages: readonly WorkspaceSwarmMessageSummary[] = [],
): WorkspaceSwarmBoardSummary {
  return {
    runId: "run-1",
    generation: 1,
    status: "active",
    revision: 25,
    eventSeq: 25,
    maxDepth: 2,
    authoritativeCapacity: {
      totalCap: 8,
      totalRunning: 2,
      totalStandby: 1,
      totalReserved: 0,
      totalPendingWakeup: 0,
      totalAvailableSlots: 5,
      capacityKnown: true,
      overSubscribedBy: 0,
      byRole: {},
    },
    counts: {
      total: tasks.length,
      pending: 0,
      claimed: 0,
      inProgress: tasks.length,
      blocked: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
    },
    tasks: [...tasks],
    recentMessages: [...recentMessages],
    watchdog: {
      evaluatedAtMs: 1_700_000_000_000,
      warnings: [],
      warningCount: 0,
      errorCount: 0,
      nextDeadlineMs: null,
      bottleneckReason: "none",
      recommendedAction: "none",
    },
  };
}

function makeProjection(
  overrides: Partial<SwarmDashboardProjectionV1> = {},
): SwarmDashboardProjectionV1 {
  const members: SwarmDashboardMember[] = overrides.members
    ? [...overrides.members]
    : [
        makeMember({
          agentId: "cmd-1",
          roleId: null,
          roleKind: "commander",
          parentAgentId: null,
          taskId: null,
          status: "running",
        }),
        makeMember({
          agentId: "lead-1",
          roleId: "backend",
          roleKind: "lead",
          parentAgentId: "cmd-1",
          taskId: "t-api",
          status: "running",
        }),
        makeMember({
          agentId: "helper-1",
          roleId: "qa",
          roleKind: "helper",
          parentAgentId: "lead-1",
          taskId: "t-qa",
          status: "idle",
          agentWorkspaceId: "ws-other",
          navigable: true,
        }),
        makeMember({
          agentId: "worker-1",
          roleId: "frontend",
          roleKind: "worker",
          parentAgentId: "cmd-1",
          taskId: "t-ui",
          status: "running",
          navigable: false,
        }),
      ];

  const defaultEdges: SwarmDashboardGraphEdge[] = [
    { fromAgentId: "cmd-1", toAgentId: "lead-1", count: 5, lastRevision: 20 },
    { fromAgentId: "lead-1", toAgentId: "helper-1", count: 3, lastRevision: 22 },
    { fromAgentId: "helper-1", toAgentId: "lead-1", count: 1, lastRevision: 23 },
    { fromAgentId: "lead-1", toAgentId: "worker-1", count: 4, lastRevision: 25 },
    { fromAgentId: "cmd-1", toAgentId: "worker-1", count: 1, lastRevision: 18 },
  ];

  return {
    version: 1,
    rootCommanderId: "cmd-1",
    runId: "run-1",
    generation: 1,
    revision: 25,
    members,
    otherAgents: [],
    messageRoutes: [],
    graph: {
      edges: defaultEdges,
      rootAnnouncementCount: 4,
      retainedMessageCount: 25,
      evictedThroughRevision: 0,
      edgesTruncated: false,
    },
    membersTotal: members.length,
    otherAgentsTotal: 0,
    truncated: false,
    directoryComplete: true,
    ...overrides,
  };
}

/** Goes through the wire schema, so each test uses a pool that a server can send. */
function makePool(
  overrides: Partial<SwarmPoolProjection> = {},
): SwarmPoolProjection {
  return SwarmPoolProjectionSchema.parse({
    poolProjectionVersion: 1,
    poolVersion: 7,
    desiredByRole: { backend: 2 },
    workerSummaries: [],
    queueSummary: {
      ready: 0,
      waitingDependency: 0,
      waitingResource: 0,
      waitingRoleCapacity: 0,
      waitingApproval: 0,
      pendingProposals: 0,
    },
    ...overrides,
  });
}

function makePoolWorker(
  agentId: string,
  taskId: string | null,
): SwarmPoolWorkerSummary {
  return {
    workerId: `pool-${agentId}`,
    agentId,
    roleId: "backend",
    provider: "codex",
    workspaceId: "ws-main",
    state: taskId ? "working" : "idle",
    currentClaimId: taskId ? `claim-${taskId}` : null,
    currentTaskId: taskId,
    completedCount: 0,
    lastActiveAtMs: 1_700_000_000_000,
    idleSinceMs: null,
    retireRequested: false,
  };
}

/** Like the server, returns one edge for each pair of members on the task. */
function shareTask(
  taskId: string,
  ...agentIds: readonly string[]
): SwarmCoParticipationEdge[] {
  return agentIds.flatMap((fromAgentId, index) =>
    agentIds.slice(index + 1).map((toAgentId) => ({
      taskId,
      fromAgentId,
      toAgentId,
      claimIds: [`${taskId}-${fromAgentId}`, `${taskId}-${toAgentId}`],
    })),
  );
}

describe("SwarmGraph UI component & pure view-model (v0.20.0 Wave 3A)", () => {
  it("renders empty state cleanly for an empty run without crashing", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const emptyProjection = makeProjection({
      runId: null,
      members: [],
      membersTotal: 0,
      graph: {
        edges: [],
        rootAnnouncementCount: 0,
        retainedMessageCount: 0,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
    });

    const tree = harness.render(mod.SwarmGraph, {
      dashboard: emptyProjection,
      currentWorkspaceId: "ws-main",
      theme: TEST_THEME,
    });

    const emptyCard = findByTestId(tree, "swarm-graph-empty");
    assert.ok(emptyCard, "Empty run should render swarm-graph-empty");
    assert.match(collectText(emptyCard), /No graph relationships yet/);
    assert.equal(findByTestId(tree, "swarm-graph-canvas"), null);
  });

  it("renders inline empty-edges prompt when members exist but no directed edges exist yet", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const projection = makeProjection({
      graph: {
        edges: [],
        rootAnnouncementCount: 0,
        retainedMessageCount: 0,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
    });

    const tree = harness.render(mod.SwarmGraph, {
      dashboard: projection,
      currentWorkspaceId: "ws-main",
      theme: TEST_THEME,
    });

    assert.ok(findByTestId(tree, "swarm-graph-empty-edges"));
    assert.ok(findByTestId(tree, "swarm-graph-canvas"));
    assert.ok(findByTestId(tree, "swarm-graph-node-cmd-1"));
  });

  it("enforces RN layer ordering, pointerEvents='none' overlays, nestedScrollEnabled, and removeClippedSubviews=false", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const projection = makeProjection();
    const displayMap = buildSwarmDashboardAgentDisplayPartsMap(
      makeBoard(),
      [],
      new Map([
        ["cmd-1", "Commander"],
        ["lead-1", "Backend"],
        ["helper-1", "Backend"],
        ["worker-1", "Frontend"],
      ]),
    );

    const tree = harness.render(mod.SwarmGraph, {
      dashboard: projection,
      agentDisplayMap: displayMap,
      currentWorkspaceId: "ws-main",
      theme: TEST_THEME,
    });

    const vScroll = findByTestId(tree, "swarm-graph-vertical-scroll");
    const hScroll = findByTestId(tree, "swarm-graph-horizontal-scroll");
    const canvas = findByTestId(tree, "swarm-graph-canvas");
    assert.ok(vScroll && hScroll && canvas);

    assert.equal(vScroll.props.nestedScrollEnabled, true);
    assert.equal(vScroll.props.removeClippedSubviews, false);
    assert.equal(hScroll.props.horizontal, true);
    assert.equal(hScroll.props.nestedScrollEnabled, true);
    assert.equal(hScroll.props.removeClippedSubviews, false);
    assert.equal(canvas.props.removeClippedSubviews, false);

    const canvasStyle = flattenStyle(canvas.props.style);
    assert.equal(typeof canvasStyle.width, "number");
    assert.equal(typeof canvasStyle.height, "number");
    assert.ok((canvasStyle.width as number) > 0);
    assert.ok((canvasStyle.height as number) > 0);

    const layerIds = canvas.children
      .filter(isRenderedNode)
      .map((child) => child.props.testID);
    assert.deepEqual(layerIds, [
      "swarm-graph-lines-layer",
      "swarm-graph-arrows-layer",
      "swarm-graph-badges-layer",
      "swarm-graph-nodes-layer",
    ]);

    const linesLayer = findByTestId(tree, "swarm-graph-lines-layer")!;
    const arrowsLayer = findByTestId(tree, "swarm-graph-arrows-layer")!;
    const badgesLayer = findByTestId(tree, "swarm-graph-badges-layer")!;
    assert.equal(linesLayer.props.pointerEvents, "none");
    assert.equal(arrowsLayer.props.pointerEvents, "none");
    assert.equal(badgesLayer.props.pointerEvents, "none");

    // Verify disambiguated labels + accessibilityLabel on colliding names ("Backend")
    const leadNode = findByTestId(tree, "swarm-graph-node-lead-1")!;
    const helperNode = findByTestId(tree, "swarm-graph-node-helper-1")!;
    const leadDisambiguator = displayMap.get("lead-1")?.disambiguator;
    const helperDisambiguator = displayMap.get("helper-1")?.disambiguator;
    assert.ok(leadDisambiguator, "Colliding lead name should have disambiguator");
    assert.ok(helperDisambiguator, "Colliding helper name should have disambiguator");
    assert.notEqual(leadDisambiguator, helperDisambiguator);
    assert.match(collectText(leadNode), /Backend/);
    assert.ok(collectText(leadNode).includes(leadDisambiguator));
    assert.ok(collectText(helperNode).includes(helperDisambiguator));
    assert.equal(typeof leadNode.props.accessibilityLabel, "string");
    assert.match(String(leadNode.props.accessibilityLabel), /Backend/);
  });

  it("toggles node focus/unfocus, updates transitive mode, and keeps node coordinates strictly stable on focus, rename, and status change", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const tasks = [
      makeTask({ taskId: "t-api", ownerAgentId: "lead-1" }),
      makeTask({ taskId: "t-qa", ownerAgentId: "helper-1" }),
      makeTask({ taskId: "t-ui", ownerAgentId: "worker-1" }),
    ];
    const baseProjection = makeProjection();
    const displayMapA = buildSwarmDashboardAgentDisplayPartsMap(
      makeBoard(tasks),
      [],
      new Map([
        ["cmd-1", "Alpha Commander"],
        ["lead-1", "API Lead"],
        ["helper-1", "QA Helper"],
        ["worker-1", "UI Worker"],
      ]),
    );

    const focusChanges: Array<string | null> = [];
    const baseProps = {
      dashboard: baseProjection,
      tasks,
      agentDisplayMap: displayMapA,
      currentWorkspaceId: "ws-main",
      theme: TEST_THEME,
      onFocusAgentChange: (id: string | null) => focusChanges.push(id),
    };

    const getCoords = (tree: RenderedNode) => {
      const map: Record<string, { left: unknown; top: unknown; width: unknown; height: unknown }> = {};
      for (const id of ["cmd-1", "lead-1", "helper-1", "worker-1"]) {
        const node = findByTestId(tree, `swarm-graph-node-${id}`)!;
        const st = flattenStyle(node.props.style);
        map[id] = { left: st.left, top: st.top, width: st.width, height: st.height };
      }
      return map;
    };

    const tree1 = harness.render(mod.SwarmGraph, baseProps);
    const coordsInitial = getCoords(tree1);
    assert.equal(findByTestId(tree1, "swarm-graph-detail"), null);

    // Click lead-1 to focus
    const leadPressable = findByTestId(tree1, "swarm-graph-node-lead-1")!;
    (leadPressable.props.onPress as () => void)();

    const treeFocused = harness.render(mod.SwarmGraph, baseProps);
    assert.deepEqual(focusChanges, ["lead-1"]);
    assert.ok(findByTestId(treeFocused, "swarm-graph-detail"));
    assert.ok(findByTestId(treeFocused, "swarm-graph-focus-banner"));
    assert.deepEqual(
      getCoords(treeFocused),
      coordsInitial,
      "Focusing a node must never shift coordinates",
    );

    // Switch to transitive mode
    const transitiveBtn = findByTestId(
      treeFocused,
      "swarm-graph-focus-mode-transitive",
    )!;
    (transitiveBtn.props.onPress as () => void)();
    const treeTransitive = harness.render(mod.SwarmGraph, baseProps);
    assert.deepEqual(
      getCoords(treeTransitive),
      coordsInitial,
      "Switching focus mode must never shift coordinates",
    );

    // Rename members + mutate runtime status -> coordinates stay identical
    const displayMapRenamed = buildSwarmDashboardAgentDisplayPartsMap(
      makeBoard(tasks),
      [],
      new Map([
        ["cmd-1", "Renamed Root Commander Super Long Title"],
        ["lead-1", "Renamed API Lead"],
        ["helper-1", "Renamed QA Helper"],
        ["worker-1", "Renamed UI Worker"],
      ]),
    );
    const statusUpdatedProjection = makeProjection({
      members: baseProjection.members.map((m) =>
        m.agentId === "helper-1"
          ? { ...m, status: "running" as const, pendingWakeup: true }
          : m.agentId === "lead-1"
            ? { ...m, status: "error" as const }
            : m,
      ),
    });

    const treeRenamed = harness.render(mod.SwarmGraph, {
      ...baseProps,
      dashboard: statusUpdatedProjection,
      agentDisplayMap: displayMapRenamed,
    });
    assert.deepEqual(
      getCoords(treeRenamed),
      coordsInitial,
      "Renaming titles or updating runtime statuses must never shift coordinates",
    );
    assert.match(
      collectText(findByTestId(treeRenamed, "swarm-graph-node-lead-1")!),
      /Renamed API Lead/,
    );

    // Tap lead-1 again to unfocus
    (findByTestId(treeRenamed, "swarm-graph-node-lead-1")!.props.onPress as () => void)();
    const treeUnfocused = harness.render(mod.SwarmGraph, {
      ...baseProps,
      dashboard: statusUpdatedProjection,
      agentDisplayMap: displayMapRenamed,
    });
    assert.deepEqual(focusChanges, ["lead-1", null]);
    assert.equal(findByTestId(treeUnfocused, "swarm-graph-detail"), null);
  });

  it("switches relation filters (all / high_frequency / direct) and active-only filter", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const projection = makeProjection();
    const props = {
      dashboard: projection,
      currentWorkspaceId: "ws-main",
      theme: TEST_THEME,
    };

    // All: 5 edges
    const treeAll = harness.render(mod.SwarmGraph, props);
    const linesAll = findAll(
      findByTestId(treeAll, "swarm-graph-lines-layer")!,
      (n) => typeof n.props.testID === "string" && n.props.testID.startsWith("swarm-graph-line-"),
    );
    assert.equal(linesAll.length, 5);

    // High frequency (>=2): cmd-1->lead-1 (5), lead-1->helper-1 (3), lead-1->worker-1 (4) = 3 edges
    (findByTestId(treeAll, "swarm-graph-filter-relation-high-frequency")!.props.onPress as () => void)();
    const treeHigh = harness.render(mod.SwarmGraph, props);
    const linesHigh = findAll(
      findByTestId(treeHigh, "swarm-graph-lines-layer")!,
      (n) => typeof n.props.testID === "string" && n.props.testID.startsWith("swarm-graph-line-"),
    );
    assert.equal(linesHigh.length, 3);

    // Direct links only: drops cross-branch lead-1->worker-1, keeps 4 direct parent/root links
    (findByTestId(treeHigh, "swarm-graph-filter-relation-direct")!.props.onPress as () => void)();
    const treeDirect = harness.render(mod.SwarmGraph, props);
    const directLineIds = findAll(
      findByTestId(treeDirect, "swarm-graph-lines-layer")!,
      (n) => typeof n.props.testID === "string" && n.props.testID.startsWith("swarm-graph-line-"),
    ).map((n) => n.props.testID);
    assert.equal(directLineIds.includes("swarm-graph-line-lead-1->worker-1"), false);
    assert.equal(directLineIds.length, 4);

    // Active only hides idle helper-1
    (findByTestId(treeDirect, "swarm-graph-filter-active-only")!.props.onPress as () => void)();
    const treeActive = harness.render(mod.SwarmGraph, props);
    assert.equal(findByTestId(treeActive, "swarm-graph-node-helper-1"), null);
    assert.ok(findByTestId(treeActive, "swarm-graph-node-lead-1"));
  });

  it("displays budget-collapsed edges notice and server truncation notice on dense graphs", () => {
    const { mod, harness } = createGraphTestEnvironment();
    // 10 nodes -> density tier 1-10 has maxVisibleEdges = 36. Create 45 directed edges -> 9 collapsed!
    const members: SwarmDashboardMember[] = [
      makeMember({
        agentId: "cmd-1",
        roleId: null,
        roleKind: "commander",
        parentAgentId: null,
      }),
    ];
    for (let i = 1; i <= 9; i += 1) {
      members.push(
        makeMember({
          agentId: `w-${i}`,
          roleId: "backend",
          roleKind: "worker",
          parentAgentId: "cmd-1",
        }),
      );
    }

    const edges: SwarmDashboardGraphEdge[] = [];
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        edges.push({
          fromAgentId: members[i]!.agentId,
          toAgentId: members[j]!.agentId,
          count: (i + j) % 5 + 1,
          lastRevision: i * 10 + j,
        });
      }
    }
    assert.equal(edges.length, 45);

    const denseProjection = makeProjection({
      members,
      membersTotal: members.length,
      graph: {
        edges,
        rootAnnouncementCount: 2,
        retainedMessageCount: 256,
        evictedThroughRevision: 40,
        edgesTruncated: true,
      },
    });

    const tree = harness.render(mod.SwarmGraph, {
      dashboard: denseProjection,
      currentWorkspaceId: "ws-main",
      theme: TEST_THEME,
    });

    const budgetNotice = findByTestId(tree, "swarm-graph-budget-collapsed-notice");
    assert.ok(budgetNotice, "Dense graph must show collapsed edge budget notice");
    assert.match(collectText(budgetNotice), /9 additional edges collapsed/);

    const truncatedNotice = findByTestId(
      tree,
      "swarm-graph-server-truncated-notice",
    );
    assert.ok(truncatedNotice, "Server edge limit notice must render");

    const renderedLines = findAll(
      findByTestId(tree, "swarm-graph-lines-layer")!,
      (n) => typeof n.props.testID === "string" && n.props.testID.startsWith("swarm-graph-line-"),
    );
    assert.equal(renderedLines.length, 36);
  });

  it("renders @all commander announcement pill, toggles explanation card, and fires Board announcement filter callback", () => {
    const { mod, harness } = createGraphTestEnvironment();
    let announcementFilterClicked = 0;
    const props = {
      dashboard: makeProjection(),
      currentWorkspaceId: "ws-main",
      theme: TEST_THEME,
      onFilterBoardAnnouncements: () => {
        announcementFilterClicked += 1;
      },
    };

    const tree1 = harness.render(mod.SwarmGraph, props);
    const pill = findByTestId(tree1, "swarm-graph-announcement-pill");
    assert.ok(pill);
    assert.match(collectText(pill), /@all 4/);
    assert.equal(findByTestId(tree1, "swarm-graph-announcement-explain"), null);

    // Click pill to open explanation card
    (pill.props.onPress as () => void)();
    const tree2 = harness.render(mod.SwarmGraph, props);
    const explain = findByTestId(tree2, "swarm-graph-announcement-explain");
    assert.ok(explain);
    assert.match(collectText(explain), /Commander Global Announcements/);

    const filterAction = findByTestId(
      tree2,
      "swarm-graph-announcement-filter-action",
    );
    assert.ok(filterAction);
    (filterAction.props.onPress as () => void)();
    assert.equal(announcementFilterClicked, 1);
  });

  it("degrades cleanly on legacy servers using recentMessages and shows legacy notice", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const recentMessages: WorkspaceSwarmMessageSummary[] = [
      {
        messageId: "message-10",
        kind: "finding",
        fromAgentId: "cmd-1",
        fromRoleId: "commander",
        toAgentId: null,
        toRoleId: null,
        toTaskId: null,
        taskId: null,
        body: "Global kickoff",
        createdAtMs: 1_700_000_001_000,
      },
      {
        messageId: "message-11",
        kind: "mention",
        fromAgentId: "cmd-1",
        fromRoleId: "commander",
        toAgentId: "worker-legacy",
        toRoleId: "frontend",
        toTaskId: "t-1",
        taskId: null,
        body: "Build graph",
        createdAtMs: 1_700_000_002_000,
      },
      {
        messageId: "message-12",
        kind: "evidence",
        fromAgentId: "worker-legacy",
        fromRoleId: "frontend",
        toAgentId: "cmd-1",
        toRoleId: null,
        toTaskId: null,
        taskId: "t-1",
        body: "Done",
        createdAtMs: 1_700_000_003_000,
      },
    ];

    const tree = harness.render(mod.SwarmGraph, {
      dashboard: null,
      recentMessages,
      rootCommanderId: "cmd-1",
      currentWorkspaceId: "ws-main",
      isLegacyServer: true,
      theme: TEST_THEME,
    });

    const legacyNotice = findByTestId(tree, "swarm-graph-legacy-degraded-notice");
    assert.ok(legacyNotice, "Legacy server must display degraded scope notice");
    assert.match(collectText(legacyNotice), /recent 50 messages/);

    const announcementPill = findByTestId(tree, "swarm-graph-announcement-pill");
    assert.ok(announcementPill);
    assert.match(collectText(announcementPill), /@all 1/);

    // Verify bidirectional legacy edges rendered
    assert.ok(findByTestId(tree, "swarm-graph-line-cmd-1->worker-legacy"));
    assert.ok(findByTestId(tree, "swarm-graph-line-worker-legacy->cmd-1"));
  });

  it("gates Open Session strictly on navigable=true and wires View Messages & Locate Task callbacks", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const openedAgents: string[] = [];
    const filteredMembers: string[] = [];
    const jumpedTasks: string[] = [];
    const toasts: string[] = [];

    const props = {
      dashboard: makeProjection(),
      tasks: [
        makeTask({ taskId: "t-ui", ownerAgentId: "worker-1" }),
        makeTask({ taskId: "t-qa", ownerAgentId: "helper-1" }),
      ],
      currentWorkspaceId: "ws-main",
      theme: TEST_THEME,
      onOpenAgent: (member: swarmMembersModel.SwarmMemberItem) =>
        openedAgents.push(member.agentId),
      onFilterBoardByMember: (agentId: string) => filteredMembers.push(agentId),
      onJumpToTask: (taskId: string) => jumpedTasks.push(taskId),
      onToast: (msg: string) => toasts.push(msg),
    };

    // 1. Focus worker-1 (navigable: false, taskId: "t-ui")
    const tree1 = harness.render(mod.SwarmGraph, props);
    (findByTestId(tree1, "swarm-graph-node-worker-1")!.props.onPress as () => void)();
    const treeWorker = harness.render(mod.SwarmGraph, props);

    const openDisabledBtn = findByTestId(
      treeWorker,
      "swarm-graph-detail-open-session",
    )!;
    assert.equal(openDisabledBtn.props.disabled, true);
    assert.deepEqual(openDisabledBtn.props.accessibilityState, {
      disabled: true,
    });
    assert.ok(
      findByTestId(treeWorker, "swarm-graph-detail-not-navigable-hint"),
    );

    // Even forced invocation of onPress must NOT fire onOpenAgent when navigable is false
    (openDisabledBtn.props.onPress as () => void)();
    assert.deepEqual(openedAgents, []);
    assert.equal(toasts.length, 1);

    // View Messages & Locate Task still work
    (findByTestId(treeWorker, "swarm-graph-detail-view-messages")!.props.onPress as () => void)();
    (findByTestId(treeWorker, "swarm-graph-detail-locate-task")!.props.onPress as () => void)();
    assert.deepEqual(filteredMembers, ["worker-1"]);
    assert.deepEqual(jumpedTasks, ["t-ui"]);

    // 2. Focus helper-1 (navigable: true, cross-workspace ws-other, taskId: "t-qa")
    (findByTestId(treeWorker, "swarm-graph-node-helper-1")!.props.onPress as () => void)();
    const treeHelper = harness.render(mod.SwarmGraph, props);

    const openEnabledBtn = findByTestId(
      treeHelper,
      "swarm-graph-detail-open-session",
    )!;
    assert.equal(openEnabledBtn.props.disabled, false);
    const crossWsHint = findByTestId(
      treeHelper,
      "swarm-graph-detail-cross-workspace-hint",
    );
    assert.ok(crossWsHint);
    assert.match(collectText(crossWsHint), /ws-other/);

    (openEnabledBtn.props.onPress as () => void)();
    assert.deepEqual(openedAgents, ["helper-1"]);

    // 3. Focus cmd-1 (no bound task -> Locate Task button omitted)
    (findByTestId(treeHelper, "swarm-graph-node-cmd-1")!.props.onPress as () => void)();
    const treeCmd = harness.render(mod.SwarmGraph, props);
    assert.equal(findByTestId(treeCmd, "swarm-graph-detail-locate-task"), null);
    // Without onViewMemberInMembers prop, View in Members button is omitted
    assert.equal(findByTestId(treeCmd, "swarm-graph-detail-view-in-members"), null);
  });

  it("Wave 5B: renders View in Members button in focused detail card when onViewMemberInMembers is provided", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const viewedMembers: string[] = [];

    const props = {
      dashboard: makeProjection(),
      currentWorkspaceId: "ws-main",
      theme: TEST_THEME,
      focusedAgentId: "worker-1",
      onViewMemberInMembers: (agentId: string) => viewedMembers.push(agentId),
    };

    const treeEn = harness.render(mod.SwarmGraph, props);
    const btnEn = findByTestId(treeEn, "swarm-graph-detail-view-in-members");
    assert.ok(btnEn, "Expected View in Members button when focused + callback provided");
    assert.equal(collectText(btnEn).trim(), "View in Members");
    (btnEn.props.onPress as () => void)();
    assert.deepEqual(viewedMembers, ["worker-1"]);

    harness.setLocale("zh-CN");
    const treeZh = harness.render(mod.SwarmGraph, { ...props, locale: "zh-CN" });
    const btnZh = findByTestId(treeZh, "swarm-graph-detail-view-in-members");
    assert.ok(btnZh);
    assert.equal(collectText(btnZh).trim(), "在成员页查看");
  });

  it("R3-3-P2-1: matches Board announcement filter on legacy servers using shared isLegacySwarmAnnouncementMessage", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const recentMessages: WorkspaceSwarmMessageSummary[] = [
      {
        messageId: "message-10",
        kind: "finding",
        fromAgentId: "cmd-1",
        fromRoleId: "commander",
        toAgentId: null,
        toRoleId: null,
        toTaskId: null,
        taskId: null,
        body: "Global kickoff",
        createdAtMs: 1_700_000_001_000,
      },
      {
        messageId: "message-11",
        kind: "contract",
        fromAgentId: "cmd-1",
        fromRoleId: "commander",
        toAgentId: null,
        toRoleId: null,
        toTaskId: null,
        taskId: null,
        body: "Contract should not be counted as announcement",
        createdAtMs: 1_700_000_002_000,
      },
      {
        messageId: "message-12",
        kind: "finding",
        fromAgentId: "cmd-1",
        fromRoleId: "commander",
        toAgentId: null,
        toRoleId: null,
        toTaskId: null,
        taskId: "t-1",
        body: "Task-scoped commander message",
        createdAtMs: 1_700_000_003_000,
      },
    ];

    const tree = harness.render(mod.SwarmGraph, {
      dashboard: null,
      recentMessages,
      rootCommanderId: "cmd-1",
      currentWorkspaceId: "ws-main",
      isLegacyServer: true,
      theme: TEST_THEME,
    });

    const announcementPill = findByTestId(tree, "swarm-graph-announcement-pill");
    assert.ok(announcementPill);
    assert.match(collectText(announcementPill), /@all 1/);

    const boardIndex = swarmBoardModel.buildBoardMessageIndex(
      recentMessages,
      null,
      [],
      null,
      "cmd-1",
    );
    const filteredAnnouncements = swarmBoardModel.filterBoardMessages(
      boardIndex,
      { scope: "announcement" },
    );
    assert.equal(filteredAnnouncements.matchedCount, 1);
    assert.equal(filteredAnnouncements.items[0]?.messageId, "message-10");
  });

  it("R3-3-P2-2: hides View in Members on legacy servers (dashboard == null) while still showing task owner nodes, and shows it when v1 dashboard contains the member", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const legacyTasks = [
      makeTask({
        taskId: "t-legacy",
        ownerAgentId: "worker-legacy",
        ownerRoleId: "frontend",
      }),
    ];
    const legacyBoard = makeBoard(legacyTasks, []);

    const legacyTree = harness.render(mod.SwarmGraph, {
      dashboard: null,
      board: legacyBoard,
      tasks: legacyTasks,
      rootCommanderId: "cmd-1",
      currentWorkspaceId: "ws-main",
      isLegacyServer: true,
      focusedAgentId: "worker-legacy",
      onViewMemberInMembers: () => {},
      theme: TEST_THEME,
    });

    // Legacy Graph still renders the task owner node and its detail card
    assert.ok(findByTestId(legacyTree, "swarm-graph-node-worker-legacy"));
    assert.ok(findByTestId(legacyTree, "swarm-graph-detail"));
    // Members renders no rows when dashboard == null, so View in Members MUST be omitted
    assert.equal(
      findByTestId(legacyTree, "swarm-graph-detail-view-in-members"),
      null,
    );
    assert.equal(
      mod.canLocateGraphMemberInMembers(null, "worker-legacy"),
      false,
    );

    // With v1 dashboard containing the node, View in Members renders normally
    const projection = makeProjection();
    assert.equal(
      mod.canLocateGraphMemberInMembers(projection, "worker-1"),
      true,
    );
    assert.equal(
      mod.canLocateGraphMemberInMembers(projection, "non-existent-agent"),
      false,
    );
    harness.reset();
    const v1Tree = harness.render(mod.SwarmGraph, {
      dashboard: projection,
      currentWorkspaceId: "ws-main",
      focusedAgentId: "worker-1",
      onViewMemberInMembers: () => {},
      theme: TEST_THEME,
    });
    assert.ok(findByTestId(v1Tree, "swarm-graph-detail-view-in-members"));
  });

  it("renders zh-CN localized strings cleanly without em-dashes", () => {
    const { mod, harness } = createGraphTestEnvironment();
    harness.setLocale("zh-CN");

    const tree = harness.render(mod.SwarmGraph, {
      dashboard: makeProjection(),
      currentWorkspaceId: "ws-main",
      theme: TEST_THEME,
      locale: "zh-CN",
    });

    const toolbarText = collectText(findByTestId(tree, "swarm-graph-toolbar")!);
    assert.match(toolbarText, /基于最近 25 条消息统计/);
    assert.match(toolbarText, /仅看活跃/);
    assert.match(toolbarText, /仅高频/);
    assert.match(toolbarText, /仅直连/);
  });

  it("enforces static compliance: zero HTML/SVG/CSS, zero setInterval, and zero em-dash across graph files", () => {
    const filesToCheck = [
      path.join(REPO_ROOT, "client", "swarm-graph.tsx"),
      path.join(REPO_ROOT, "client", "swarm-graph-model.ts"),
      path.join(REPO_ROOT, "client", "__tests__", "swarm-graph.test.ts"),
    ];

    for (const filePath of filesToCheck) {
      const content = fs.readFileSync(filePath, "utf8");
      assert.equal(
        content.includes(EM_DASH),
        false,
        `${path.relative(REPO_ROOT, filePath)} must not contain any em-dash`,
      );
    }

    const graphTsx = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-graph.tsx"),
      "utf8",
    );
    const forbiddenPatterns: ReadonlyArray<{ label: string; regex: RegExp }> = [
      { label: "HTML/SVG tags", regex: /<(div|span|svg|path|line|circle|rect|canvas|button|section|header|footer|ul|li|p)\b/i },
      { label: "className prop", regex: /\bclassName\s*=/ },
      { label: "DOM globals", regex: /\b(document|window)\./ },
      { label: "setInterval", regex: /\bsetInterval\s*\(/ },
      { label: "CSS import", regex: /from\s+["'][^"']+\.css["']/ },
    ];
    for (const { label, regex } of forbiddenPatterns) {
      assert.equal(
        regex.test(graphTsx),
        false,
        `client/swarm-graph.tsx must not use ${label}`,
      );
    }
  });
});

describe("SwarmGraph with a worker pool (v0.22.0 W4E)", () => {
  const MESSAGE_LINES = [
    "cmd-1->lead-1",
    "cmd-1->worker-1",
    "helper-1->lead-1",
    "lead-1->helper-1",
    "lead-1->worker-1",
  ];
  const REPORTING_LINES = [
    "cmd-1->lead-1:hierarchy",
    "cmd-1->worker-1:hierarchy",
    "lead-1->helper-1:hierarchy",
  ];
  const SHARED_TASK_LINES = [
    "helper-1->lead-1:co_participation",
    "helper-1->worker-1:co_participation",
    "lead-1->worker-1:co_participation",
  ];
  const sharedTaskPool = makePool({
    coParticipationEdges: [
      ...shareTask("t-ui", "worker-1", "lead-1", "helper-1"),
      ...shareTask("t-qa", "helper-1", "worker-1"),
    ],
  });
  const baseProps = {
    dashboard: makeProjection(),
    currentWorkspaceId: "ws-main",
    theme: TEST_THEME,
  };

  /** A commander with workers of the same role. */
  const makeCrew = (
    workers: ReadonlyArray<{ agentId: string; taskId?: string | null }>,
    edges: SwarmDashboardGraphEdge[] = [],
  ) =>
    makeProjection({
      members: [
        makeMember({
          agentId: "cmd-1",
          roleId: null,
          roleKind: "commander",
          parentAgentId: null,
        }),
        ...workers.map((worker) => makeMember(worker)),
      ],
      graph: { ...makeProjection().graph, edges },
    });
  const linesOf = (tree: RenderedNode) => listIds(tree, "swarm-graph-line-").sort();
  const styleOf = (tree: RenderedNode, testId: string) =>
    flattenStyle(findByTestId(tree, testId)?.props.style);

  it("stays as in v0.21 without `pool`, even if the dashboard carries pool fields", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const render = (
      props: Pick<SwarmGraphModule.SwarmGraphProps, "dashboard" | "pool">,
    ) => {
      harness.reset();
      return harness.render(mod.SwarmGraph, {
        ...baseProps,
        tasks: [makeTask({ taskId: "t-ui", title: "Build the graph" })],
        focusedAgentId: "worker-1",
        ...props,
      });
    };
    // Press handlers are new on each render, so compare everything but functions.
    const withoutFunctions = (tree: RenderedNode) =>
      JSON.parse(JSON.stringify(tree)) as unknown;

    const tree = render({ dashboard: makeProjection() });
    assert.deepEqual(linesOf(tree), MESSAGE_LINES);
    assert.equal(findByTestId(tree, "swarm-graph-relation-kinds"), null);
    assert.equal(findByTestId(tree, "swarm-graph-detail-shared"), null);
    assert.deepEqual(listIds(tree, "swarm-graph-node-task-"), []);
    assert.doesNotMatch(collectText(tree), /Build the graph/);

    const oldPool = makePool({
      ...sharedTaskPool,
      workerSummaries: [makePoolWorker("worker-1", null)],
    });
    for (const props of [
      { dashboard: makeProjection(), pool: null },
      { dashboard: { ...makeProjection(), ...oldPool } },
    ]) {
      assert.deepEqual(withoutFunctions(render(props)), withoutFunctions(tree));
    }
  });

  it("draws only the chosen relation, and the scene snapshot agrees", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const props = { ...baseProps, pool: sharedTaskPool };
    const expected = {
      parent: REPORTING_LINES,
      coParticipation: SHARED_TASK_LINES,
      message: MESSAGE_LINES,
      // Each reporting line here has a message right on top, so none is drawn.
      all: [...MESSAGE_LINES, ...SHARED_TASK_LINES].sort(),
    };

    let tree = harness.render(mod.SwarmGraph, props);
    assert.equal(
      textOf(tree, "swarm-graph-relation-kinds"),
      "Relationships All Reporting lines Messages Shared tasks",
    );
    assert.deepEqual(linesOf(tree), expected.all);

    for (const kind of ["parent", "coParticipation", "message", "all"] as const) {
      press(tree, `swarm-graph-relation-kind-${kind}`);
      tree = harness.render(mod.SwarmGraph, props);
      assert.deepEqual(linesOf(tree), expected[kind], kind);

      for (const other of Object.keys(expected)) {
        assert.deepEqual(
          findByTestId(tree, `swarm-graph-relation-kind-${other}`)!.props
            .accessibilityState,
          { selected: other === kind },
        );
      }

      const { edgeSelection } = mod.buildSwarmGraphSceneSnapshot({
        ...props,
        filter: { relationKind: kind },
      });
      assert.deepEqual(
        edgeSelection.visibleEdges.map((edge) => edge.id).sort(),
        expected[kind],
        kind,
      );
    }
  });

  it("applies the message filters to messages only, and hides them when none are drawn", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const props = { ...baseProps, pool: sharedTaskPool };
    const frequent = ["cmd-1->lead-1", "lead-1->helper-1", "lead-1->worker-1"];
    const highFrequency = "swarm-graph-filter-relation-high-frequency";

    press(harness.render(mod.SwarmGraph, props), highFrequency);
    let tree = harness.render(mod.SwarmGraph, props);
    // With its only message filtered out, this pair shows its reporting line again.
    assert.deepEqual(
      linesOf(tree),
      [...frequent, "cmd-1->worker-1:hierarchy", ...SHARED_TASK_LINES].sort(),
    );

    for (const [kind, lines, hasMessageFilters] of [
      ["parent", REPORTING_LINES, false],
      ["coParticipation", SHARED_TASK_LINES, false],
      ["message", frequent, true],
    ] as const) {
      press(tree, `swarm-graph-relation-kind-${kind}`);
      tree = harness.render(mod.SwarmGraph, props);
      assert.deepEqual(linesOf(tree), lines, kind);
      assert.equal(findByTestId(tree, highFrequency) !== null, hasMessageFilters, kind);
    }
  });

  it("draws one double line per pair that shares tasks, without arrows or a badge", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const props = { ...baseProps, pool: sharedTaskPool };
    let tree = harness.render(mod.SwarmGraph, props);

    for (const id of SHARED_TASK_LINES) {
      const line = styleOf(tree, `swarm-graph-line-${id}`);
      assert.equal(line.backgroundColor, "transparent");
      assert.equal(line.borderTopWidth, 1);
      assert.equal(line.borderBottomWidth, 1);
      assert.ok((line.height as number) > 2, "The two borders need a gap between them");
      assert.deepEqual(listIds(tree, `swarm-graph-arrow-${id}-`), []);
      assert.equal(findByTestId(tree, `swarm-graph-badge-${id}`), null);
    }
    for (const id of MESSAGE_LINES) {
      const line = styleOf(tree, `swarm-graph-line-${id}`);
      assert.notEqual(line.backgroundColor, "transparent");
      assert.equal(line.borderTopWidth, undefined);
      assert.deepEqual(listIds(tree, `swarm-graph-arrow-${id}-`), ["0", "1"]);
    }

    press(tree, "swarm-graph-relation-kind-parent");
    tree = harness.render(mod.SwarmGraph, props);
    for (const id of REPORTING_LINES) {
      assert.deepEqual(listIds(tree, `swarm-graph-arrow-${id}-`), ["0", "1"]);
    }
  });

  it("keeps shared tasks out of all message counts", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const readCounts = (pool: SwarmPoolProjection | null, focusedAgentId: string) => {
      const tree = harness.render(mod.SwarmGraph, {
        ...baseProps,
        pool,
        focusedAgentId,
      });
      const texts = (prefix: string) =>
        listIds(tree, prefix).map((id) => `${id}: ${textOf(tree, prefix + id)}`);
      const { selectedDetail } = mod.buildSwarmGraphSceneSnapshot({
        ...baseProps,
        pool,
        focusNodeId: focusedAgentId,
      });
      return {
        badges: texts("swarm-graph-badge-"),
        outgoing: texts("swarm-graph-detail-outgoing-"),
        incoming: texts("swarm-graph-detail-incoming-"),
        totals: textOf(tree, "swarm-graph-detail").match(
          /(Outgoing|Incoming) \(\d+\)/g,
        ),
        banner: textOf(tree, "swarm-graph-focus-banner"),
        window: textOf(tree, "swarm-graph-window-scope"),
        snapshotTotals: [
          selectedDetail?.outgoingMessageTotal,
          selectedDetail?.incomingMessageTotal,
        ],
      };
    };

    const lead = readCounts(sharedTaskPool, "lead-1");
    assert.deepEqual(lead.totals, ["Outgoing (7)", "Incoming (6)"]);
    assert.deepEqual(lead.snapshotTotals, [7, 6]);
    assert.match(lead.banner, /2 upstream · 2 downstream/);
    assert.ok(lead.badges.includes("cmd-1->lead-1: 5"));
    assert.equal(lead.window, "Based on recent 25 messages");

    for (const agentId of ["cmd-1", "lead-1", "helper-1", "worker-1"]) {
      const counts = readCounts(sharedTaskPool, agentId);
      assert.deepEqual(counts, readCounts(makePool(), agentId), agentId);
      assert.deepEqual(counts, readCounts(null, agentId), agentId);
    }
  });

  it("still shows a message count where reporting lines pass close by", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const props = {
      ...baseProps,
      dashboard: makeCrew(
        ["w-1", "w-2", "w-3", "w-4"].map((agentId) => ({ agentId })),
        [{ fromAgentId: "cmd-1", toAgentId: "w-2", count: 2, lastRevision: 1 }],
      ),
      pool: makePool(),
    };

    const tree = harness.render(mod.SwarmGraph, props);
    assert.deepEqual(linesOf(tree), [
      "cmd-1->w-1:hierarchy",
      "cmd-1->w-2",
      "cmd-1->w-3:hierarchy",
      "cmd-1->w-4:hierarchy",
    ]);
    assert.equal(textOf(tree, "swarm-graph-badge-cmd-1->w-2"), "2");
    assert.deepEqual(
      mod.buildSwarmGraphSceneSnapshot(props).badgePlacement.detailOnlyEdgeIds,
      [],
    );
  });

  it("lists the focused member's shared tasks in their own section", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const props = {
      ...baseProps,
      pool: sharedTaskPool,
      initialFocusAgentId: "worker-1",
    };
    const shared = "swarm-graph-detail-shared";
    let tree = harness.render(mod.SwarmGraph, props);

    // Both peers are on t-ui, which counts once.
    assert.match(textOf(tree, shared), /^Shared tasks \(2\)/);
    assert.deepEqual(listIds(tree, `${shared}-`), ["helper-1", "lead-1"]);
    assert.match(textOf(tree, `${shared}-helper-1`), /t-qa · t-ui Shared tasks: 2$/);
    assert.match(textOf(tree, `${shared}-lead-1`), / t-ui Shared tasks: 1$/);

    press(tree, "swarm-graph-relation-kind-message");
    tree = harness.render(mod.SwarmGraph, props);
    assert.equal(findByTestId(tree, shared), null);
    assert.deepEqual(listIds(tree, "swarm-graph-detail-incoming-"), ["lead-1", "cmd-1"]);

    press(tree, "swarm-graph-relation-kind-coParticipation");
    tree = harness.render(mod.SwarmGraph, props);
    assert.ok(findByTestId(tree, shared));
    assert.deepEqual(listIds(tree, "swarm-graph-detail-incoming-"), []);
    // Messages are only hidden, so the panel must not claim that there are none.
    assert.equal(findByTestId(tree, "swarm-graph-detail-empty"), null);

    press(tree, `${shared}-helper-1`);
    tree = harness.render(mod.SwarmGraph, props);
    assert.deepEqual(listIds(tree, `${shared}-`), ["worker-1", "lead-1"]);
  });

  it("keeps nodes and lines in place when workers switch tasks, while the cards follow", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const agentIds = ["cmd-1", "be-1", "be-2", "be-3"];
    const propsFor = (heldTaskIds: readonly (string | null)[], hasPool: boolean) => {
      const workers = agentIds
        .slice(1)
        .map((agentId, i) => ({ agentId, taskId: heldTaskIds[i] ?? null }));
      return {
        ...baseProps,
        dashboard: makeCrew(workers),
        pool: hasPool
          ? makePool({
              workerSummaries: workers.map(({ agentId, taskId }) =>
                makePoolWorker(agentId, taskId),
              ),
              coParticipationEdges: shareTask("t-all", ...agentIds.slice(1)),
            })
          : null,
        tasks: [
          makeTask({ taskId: "t-1", title: "Build the API" }),
          makeTask({ taskId: "t-2", title: "Write the docs" }),
          makeTask({ taskId: "t-3", title: "Fix the login" }),
          makeTask({ taskId: "t-9" }),
        ],
      };
    };
    const render = (...args: Parameters<typeof propsFor>) =>
      harness.render(mod.SwarmGraph, propsFor(...args));
    const topologyKey = (heldTaskIds: readonly (string | null)[]) =>
      mod.buildSwarmGraphSceneSnapshot(propsFor(heldTaskIds, true)).topologyKey;
    const positions = (tree: RenderedNode) =>
      [
        ...agentIds.map((id) => `swarm-graph-node-${id}`),
        ...listIds(tree, "swarm-graph-line-").map((id) => `swarm-graph-line-${id}`),
      ].map((testId) => {
        const { left, top, width, height } = styleOf(tree, testId);
        return { testId, left, top, width, height };
      });
    const cards = (tree: RenderedNode) =>
      agentIds
        .slice(1)
        .map((id) => textOf(tree, `swarm-graph-node-task-${id}`));
    const a11yLabel = (tree: RenderedNode, id: string) =>
      String(findByTestId(tree, `swarm-graph-node-${id}`)!.props.accessibilityLabel);

    const before = ["t-1", "t-2", "t-3"];
    const first = render(before, true);
    assert.deepEqual(cards(first), ["Build the API", "Write the docs", "Fix the login"]);
    assert.match(a11yLabel(first, "be-1"), /Task t-1, Build the API$/);
    assert.equal(findByTestId(first, "swarm-graph-node-task-cmd-1"), null);

    for (const [after, expectedCards] of [
      // The title of t-9 only repeats its ID.
      [["t-9", "t-2", "t-3"], ["t-9", "Write the docs", "Fix the login"]],
      [["t-3", "t-2", "t-1"], ["Fix the login", "Write the docs", "Build the API"]],
      [[null, "t-2", "t-1"], ["No current task", "Write the docs", "Build the API"]],
    ] as const) {
      const tree = render(after, true);
      assert.deepEqual(cards(tree), expectedCards);
      assert.deepEqual(positions(tree), positions(first));
      assert.equal(topologyKey(after), topologyKey(before));
    }
    assert.match(
      a11yLabel(render([null, "t-2", "t-1"], true), "be-1"),
      /, No current task$/,
    );

    // The same switch does move nodes without a pool, so the checks above mean something.
    assert.notDeepEqual(
      positions(render(["t-9", "t-2", "t-3"], false)),
      positions(render(before, false)),
    );
  });

  it("reads tasks from `pool`, not from an older copy on the dashboard", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const poolWith = (taskId: string, peerId: string) =>
      makePool({
        workerSummaries: [makePoolWorker("worker-1", taskId)],
        coParticipationEdges: shareTask(taskId, "worker-1", peerId),
      });

    const tree = harness.render(mod.SwarmGraph, {
      ...baseProps,
      dashboard: { ...makeProjection(), ...poolWith("t-old", "helper-1") },
      pool: poolWith("t-new", "lead-1"),
      tasks: [
        makeTask({ taskId: "t-old", title: "Old task" }),
        makeTask({ taskId: "t-new", title: "New task" }),
      ],
      focusedAgentId: "worker-1",
    });

    assert.equal(textOf(tree, "swarm-graph-node-task-worker-1"), "New task");
    assert.match(textOf(tree, "swarm-graph-detail"), /Task t-new · New task/);
    assert.deepEqual(listIds(tree, "swarm-graph-detail-shared-"), ["lead-1"]);
    assert.doesNotMatch(collectText(tree), /Old task|t-old/);
  });

  it("saves edge budget for shared tasks by leaving out covered reporting lines", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const workerIds = Array.from({ length: 24 }, (_, i) => `w-${i + 10}`);
    // 25 nodes may draw 60 lines: 24 messages out, 24 back, and 12 shared tasks. The
    // 24 reporting lines would take the place of the shared tasks.
    const props = {
      ...baseProps,
      dashboard: makeCrew(
        workerIds.map((agentId) => ({ agentId })),
        workerIds.flatMap((agentId, i) => [
          { fromAgentId: "cmd-1", toAgentId: agentId, count: 1, lastRevision: i },
          { fromAgentId: agentId, toAgentId: "cmd-1", count: 1, lastRevision: i },
        ]),
      ),
      pool: makePool({
        coParticipationEdges: workerIds.flatMap((agentId, i) =>
          i % 2 === 0 ? shareTask(`t-${i}`, agentId, workerIds[i + 1]!) : [],
        ),
      }),
    };

    const tree = harness.render(mod.SwarmGraph, props);
    const lines = linesOf(tree);
    assert.equal(lines.length, 60);
    assert.equal(lines.filter((id) => id.endsWith(":co_participation")).length, 12);
    assert.equal(findByTestId(tree, "swarm-graph-budget-collapsed-notice"), null);

    press(tree, "swarm-graph-relation-kind-parent");
    assert.deepEqual(
      linesOf(harness.render(mod.SwarmGraph, props)),
      workerIds.map((agentId) => `cmd-1->${agentId}:hierarchy`),
    );
  });

  it("says when a relation is empty, and shows messages again if the pool goes away", () => {
    const { mod, harness } = createGraphTestEnvironment();
    const props = { ...baseProps, pool: makePool() };

    press(
      harness.render(mod.SwarmGraph, props),
      "swarm-graph-relation-kind-coParticipation",
    );
    const empty = harness.render(mod.SwarmGraph, props);
    assert.deepEqual(linesOf(empty), []);
    assert.equal(
      textOf(empty, "swarm-graph-empty-edges").trim(),
      "No relationships of this type yet.",
    );

    // The buttons are gone as well, so the last choice must not stick.
    const withoutPool = harness.render(mod.SwarmGraph, { ...props, pool: null });
    assert.deepEqual(linesOf(withoutPool), MESSAGE_LINES);
    assert.ok(findByTestId(withoutPool, "swarm-graph-filter-relation-all"));
    assert.equal(findByTestId(withoutPool, "swarm-graph-relation-kinds"), null);
  });

  it("shows the pool texts in Chinese", () => {
    const { mod, harness } = createGraphTestEnvironment();
    harness.setLocale("zh-CN");
    const props = {
      ...baseProps,
      locale: "zh-CN",
      pool: makePool({
        ...sharedTaskPool,
        workerSummaries: [makePoolWorker("worker-1", null)],
      }),
      focusedAgentId: "worker-1",
    };

    const tree = harness.render(mod.SwarmGraph, props);
    assert.equal(
      textOf(tree, "swarm-graph-relation-kinds"),
      "关系 全部 父子关系 消息互动 共同参与",
    );
    assert.equal(textOf(tree, "swarm-graph-node-task-worker-1"), "暂无任务");
    assert.match(textOf(tree, "swarm-graph-detail-shared"), /^共同任务（2）/);
    assert.match(
      textOf(tree, "swarm-graph-detail-shared-helper-1"),
      /共同参与 2 项任务$/,
    );

    const emptyProps = { ...props, pool: makePool() };
    press(tree, "swarm-graph-relation-kind-coParticipation");
    assert.equal(
      textOf(
        harness.render(mod.SwarmGraph, emptyProps),
        "swarm-graph-empty-edges",
      ).trim(),
      "暂无此类关系。",
    );
  });
});
