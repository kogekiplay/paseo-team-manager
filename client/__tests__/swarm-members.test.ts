import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { defineTranslations, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import type {
  SwarmDashboardGraph,
  SwarmDashboardMember,
  SwarmDashboardOtherAgent,
  SwarmDashboardProjectionV1,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import { buildSwarmDashboardAgentDisplayPartsMap } from "../swarm-dashboard-model.ts";
import * as swarmMembersModelModule from "../swarm-members-model.ts";
import type * as SwarmMembersModule from "../swarm-members.tsx";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const COMPONENT_PATH = path.join(REPO_ROOT, "client", "swarm-members.tsx");
const TEST_FILE_PATH = path.join(
  REPO_ROOT,
  "client",
  "__tests__",
  "swarm-members.test.ts",
);
const LOCALES_DIR = path.join(REPO_ROOT, "client", "locales");
const swarmEn = JSON.parse(
  fs.readFileSync(path.join(LOCALES_DIR, "swarm.en.json"), "utf8"),
) as Record<string, unknown>;
const swarmZhCN = JSON.parse(
  fs.readFileSync(path.join(LOCALES_DIR, "swarm.zh-CN.json"), "utf8"),
) as Record<string, unknown>;
const swarmMessages = defineTranslations({
  resources: {
    en: swarmEn as Record<string, never>,
    "zh-CN": swarmZhCN as Record<string, never>,
  },
});

type PluginTheme = PluginSurfaceProps["theme"];

interface VirtualNode {
  readonly type: string;
  readonly props: Record<string, unknown>;
  readonly children: readonly VirtualChild[];
}

type VirtualChild = VirtualNode | string | number;

function flattenChildren(raw: unknown): VirtualChild[] {
  const out: VirtualChild[] = [];
  const visit = (value: unknown) => {
    if (
      value === null ||
      value === undefined ||
      typeof value === "boolean"
    ) {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    if (typeof value === "string" || typeof value === "number") {
      out.push(value);
      return;
    }
    if (typeof value === "object") {
      out.push(value as VirtualNode);
    }
  };
  visit(raw);
  return out;
}

function createVirtualElement(
  type: unknown,
  rawProps: Record<string, unknown> | null | undefined,
  ...restChildren: unknown[]
): VirtualNode | null {
  const props = rawProps ? { ...rawProps } : {};
  const combinedChildren =
    restChildren.length > 0
      ? restChildren
      : props.children !== undefined
        ? [props.children]
        : [];
  if (typeof type === "function") {
    const rendered = (type as (p: Record<string, unknown>) => unknown)({
      ...props,
      children:
        combinedChildren.length === 1
          ? combinedChildren[0]
          : combinedChildren.length > 1
            ? combinedChildren
            : undefined,
    });
    if (rendered === null || rendered === undefined || typeof rendered === "boolean") {
      return null;
    }
    return rendered as VirtualNode;
  }
  const { children: _ignored, ...cleanProps } = props;
  return {
    type: String(type),
    props: cleanProps,
    children: flattenChildren(combinedChildren),
  };
}

let activeLocale: "en" | "zh-CN" = "en";

interface HookHarnessState {
  slots: unknown[];
  cursor: number;
  pendingEffects: Array<() => void>;
}

interface LoadedSwarmMembersModule {
  mod: typeof SwarmMembersModule;
  flushEffects: () => void;
  resetStatelessHooks: () => void;
  setActiveHookState: (state: HookHarnessState) => void;
}

function loadSwarmMembersModule(): LoadedSwarmMembersModule {
  const src = fs.readFileSync(COMPONENT_PATH, "utf8");
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });

  const jsxFactory = (
    type: unknown,
    props: Record<string, unknown> | null,
  ) => createVirtualElement(type, props);

  const mockReactJsxRuntime = {
    jsx: jsxFactory,
    jsxs: jsxFactory,
    Fragment: "Fragment",
  };

  let activeHookState: HookHarnessState = {
    slots: [],
    cursor: 0,
    pendingEffects: [],
  };

  function depsChanged(
    prev: readonly unknown[] | undefined,
    next: readonly unknown[] | undefined,
  ): boolean {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  const mockReact = {
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const idx = activeHookState.cursor++;
      const entry = activeHookState.slots[idx] as
        | { value: T; deps?: readonly unknown[] }
        | undefined;
      if (!entry || depsChanged(entry.deps, deps)) {
        const value = factory();
        activeHookState.slots[idx] = { value, deps };
        return value;
      }
      return entry.value;
    },
    useCallback: <T extends (...args: never[]) => unknown>(
      fn: T,
      deps?: readonly unknown[],
    ) => {
      const idx = activeHookState.cursor++;
      const entry = activeHookState.slots[idx] as
        | { value: T; deps?: readonly unknown[] }
        | undefined;
      if (!entry || depsChanged(entry.deps, deps)) {
        activeHookState.slots[idx] = { value: fn, deps };
        return fn;
      }
      return entry.value;
    },
    useRef: <T,>(initialValue: T) => {
      const idx = activeHookState.cursor++;
      if (!(idx in activeHookState.slots)) {
        activeHookState.slots[idx] = { current: initialValue };
      }
      return activeHookState.slots[idx] as { current: T };
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = activeHookState.cursor++;
      const entry = activeHookState.slots[idx] as
        | { deps?: readonly unknown[]; cleanup?: void | (() => void) }
        | undefined;
      if (!entry || depsChanged(entry.deps, deps)) {
        activeHookState.slots[idx] = { deps, cleanup: entry?.cleanup };
        activeHookState.pendingEffects.push(() => {
          if (typeof entry?.cleanup === "function") {
            entry.cleanup();
          }
          const nextCleanup = effect();
          activeHookState.slots[idx] = { deps, cleanup: nextCleanup };
        });
      }
    },
    createElement: createVirtualElement,
    Fragment: "Fragment",
  };

  function flushEffects() {
    while (activeHookState.pendingEffects.length > 0) {
      const batch = activeHookState.pendingEffects.splice(0);
      for (const run of batch) {
        run();
      }
    }
  }

  function resetStatelessHooks() {
    activeHookState = { slots: [], cursor: 0, pendingEffects: [] };
  }

  function setActiveHookState(state: HookHarnessState) {
    activeHookState = state;
  }

  const mockReactNative = {
    View: "View",
    Text: "Text",
    Pressable: "Pressable",
    StyleSheet: {
      create: <T extends Record<string, unknown>>(styles: T): T => styles,
    },
  };

  const mockPluginClient = {
    useTranslation: (resource: typeof swarmMessages) => {
      const runtime = new PluginTranslationRuntime({
        getLocale: () => activeLocale,
        subscribe: () => () => {},
      });
      const t = (key: string, params?: Record<string, string | number>) =>
        (
          runtime.t as (
            m: typeof swarmMessages,
            k: string,
            opts?: Record<string, string | number>,
          ) => string
        )(resource, key, params);
      return { t, locale: activeLocale };
    },
  };

  const mockPluginUi = {
    Icon: "Icon",
  };

  const customRequire = (specifier: string): unknown => {
    if (specifier === "react/jsx-runtime") return mockReactJsxRuntime;
    if (specifier === "react") return mockReact;
    if (specifier === "react-native") return mockReactNative;
    if (specifier === "@getpaseo/plugin/client") return mockPluginClient;
    if (specifier === "@getpaseo/plugin/client/ui") return mockPluginUi;
    if (specifier === "./swarm-members-model.ts") return swarmMembersModelModule;
    if (specifier === "./swarm-translations.ts") return { swarmMessages };
    throw new Error(`Unexpected module require in test shim: ${specifier}`);
  };

  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
  const runner = new Function("require", "module", "exports", transpiled.outputText);
  runner(customRequire, moduleObj, moduleObj.exports);
  return {
    mod: moduleObj.exports as unknown as typeof SwarmMembersModule,
    flushEffects,
    resetStatelessHooks,
    setActiveHookState,
  };
}

const {
  mod: { SwarmMembersView, SwarmOtherAgentsSummaryCard },
  flushEffects,
  resetStatelessHooks,
  setActiveHookState,
} = loadSwarmMembersModule();

function renderView(
  props: SwarmMembersModule.SwarmMembersViewProps,
  locale: "en" | "zh-CN" = "en",
): VirtualNode | null {
  activeLocale = locale;
  resetStatelessHooks();
  const tree = SwarmMembersView(props) as unknown as VirtualNode | null;
  flushEffects();
  return tree;
}

function mountMembersView(
  initialProps: SwarmMembersModule.SwarmMembersViewProps,
  locale: "en" | "zh-CN" = "en",
) {
  const hookState = {
    slots: [] as unknown[],
    cursor: 0,
    pendingEffects: [] as Array<() => void>,
  };
  let currentProps = { ...initialProps };
  let tree: VirtualNode | null = null;

  const render = () => {
    activeLocale = locale;
    setActiveHookState(hookState);
    hookState.cursor = 0;
    tree = SwarmMembersView(currentProps) as unknown as VirtualNode | null;
    flushEffects();
    return tree;
  };

  render();
  return {
    get tree() {
      return tree;
    },
    rerender(next: Partial<SwarmMembersModule.SwarmMembersViewProps>) {
      currentProps = { ...currentProps, ...next };
      return render();
    },
  };
}

function renderSummaryCard(
  props: SwarmMembersModule.SwarmOtherAgentsSummaryCardProps,
  locale: "en" | "zh-CN" = "en",
): VirtualNode | null {
  activeLocale = locale;
  resetStatelessHooks();
  const tree = SwarmOtherAgentsSummaryCard(props) as unknown as VirtualNode | null;
  flushEffects();
  return tree;
}

function findNodes(
  root: VirtualNode | null,
  predicate: (node: VirtualNode) => boolean,
): VirtualNode[] {
  const results: VirtualNode[] = [];
  if (!root) return results;
  const walk = (child: VirtualChild) => {
    if (typeof child !== "object" || child === null) return;
    if (predicate(child)) {
      results.push(child);
    }
    for (const nested of child.children) {
      walk(nested);
    }
  };
  walk(root);
  return results;
}

function findByTestId(
  root: VirtualNode | null,
  testID: string,
): VirtualNode | null {
  return (
    findNodes(root, (node) => node.props.testID === testID)[0] ?? null
  );
}

function collectText(node: VirtualNode | null): string {
  if (!node) return "";
  const parts: string[] = [];
  const walk = (child: VirtualChild) => {
    if (typeof child === "string" || typeof child === "number") {
      parts.push(String(child));
      return;
    }
    for (const nested of child.children) {
      walk(nested);
    }
  };
  walk(node);
  return parts.join(" ");
}

function flattenStyle(styleProp: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const visit = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry);
      return;
    }
    Object.assign(out, item);
  };
  visit(styleProp);
  return out;
}

function makeTheme(mode: "dark" | "light" = "dark"): PluginTheme {
  return {
    mode,
    colors: {
      surface0: mode === "dark" ? "#111318" : "#ffffff",
      surface1: mode === "dark" ? "#181c24" : "#f6f8fa",
      surface2: mode === "dark" ? "#202632" : "#eaeef2",
      border: mode === "dark" ? "#2c3444" : "#d0d7de",
      foreground: mode === "dark" ? "#f0f4f8" : "#1f2328",
      foregroundMuted: mode === "dark" ? "#94a3b8" : "#59636e",
      accent: "#3b82f6",
      accentForeground: "#ffffff",
      statusSuccess: "#22c55e",
      statusWarning: "#f59e0b",
      statusDanger: "#ef4444",
      statusInfo: "#38bdf8",
    },
  } as unknown as PluginTheme;
}

function makeTask(
  overrides: Partial<WorkspaceSwarmTaskSummary> & { readonly taskId: string },
): WorkspaceSwarmTaskSummary {
  return {
    parentTaskId: null,
    roleId: "backend",
    title: `Task ${overrides.taskId}`,
    status: "in_progress",
    ownerAgentId: null,
    ownerRoleId: null,
    dependsOn: [],
    isolation: "inherit",
    workspaceId: "ws-main",
    branchName: null,
    allowLeadSpawn: false,
    waitingOn: null,
    integrationStatus: "none",
    updatedAtMs: 1_700_000_000_000,
    version: 1,
    ...overrides,
  };
}

function makeMember(
  overrides: Partial<SwarmDashboardMember> & { readonly agentId: string },
): SwarmDashboardMember {
  return {
    roleId: "backend",
    roleKind: "worker",
    parentAgentId: "cmd-root",
    taskId: null,
    status: "running",
    pendingWakeup: false,
    agentWorkspaceId: "ws-main",
    navigable: true,
    ...overrides,
  };
}

function makeOtherAgent(
  overrides: Partial<SwarmDashboardOtherAgent> & { readonly agentId: string },
): SwarmDashboardOtherAgent {
  return {
    roleId: "backend",
    status: "running",
    pendingWakeup: false,
    agentWorkspaceId: "ws-main",
    navigable: true,
    ...overrides,
  };
}

function makeGraph(
  overrides?: Partial<SwarmDashboardGraph>,
): SwarmDashboardGraph {
  return {
    edges: [
      { fromAgentId: "cmd-root", toAgentId: "lead-1", count: 4, lastRevision: 9 },
      { fromAgentId: "lead-1", toAgentId: "cmd-root", count: 2, lastRevision: 10 },
      { fromAgentId: "lead-1", toAgentId: "helper-1", count: 3, lastRevision: 11 },
    ],
    rootAnnouncementCount: 1,
    retainedMessageCount: 10,
    evictedThroughRevision: 0,
    edgesTruncated: false,
    ...overrides,
  };
}

function makeDashboard(
  overrides?: Partial<SwarmDashboardProjectionV1>,
): SwarmDashboardProjectionV1 {
  const members = overrides?.members ?? [];
  const otherAgents = overrides?.otherAgents ?? [];
  return {
    version: 1,
    rootCommanderId: "cmd-root",
    runId: "run-20",
    generation: 2,
    revision: 12,
    members,
    otherAgents,
    messageRoutes: [],
    graph: makeGraph(),
    membersTotal: overrides?.membersTotal ?? members.length,
    otherAgentsTotal: overrides?.otherAgentsTotal ?? otherAgents.length,
    truncated: false,
    directoryComplete: true,
    ...overrides,
  };
}

function makeBoard(
  overrides?: Partial<WorkspaceSwarmBoardSummary>,
): WorkspaceSwarmBoardSummary {
  return {
    runId: "run-20",
    generation: 2,
    status: "active",
    revision: 12,
    eventSeq: 24,
    evictedThroughSeq: 0,
    maxDepth: 2,
    authoritativeCapacity: {
      totalCap: 8,
      totalRunning: 3,
      totalStandby: 1,
      totalReserved: 0,
      totalPendingWakeup: 1,
      totalAvailableSlots: 4,
      capacityKnown: true,
      overSubscribedBy: 0,
      byRole: {},
    },
    counts: {
      total: 3,
      pending: 0,
      claimed: 0,
      inProgress: 2,
      blocked: 0,
      done: 1,
      failed: 0,
      cancelled: 0,
    },
    tasks: [],
    recentMessages: [],
    watchdog: {
      evaluatedAtMs: 1_700_000_000_000,
      warnings: [],
      warningCount: 0,
      errorCount: 0,
      nextDeadlineMs: null,
      bottleneckReason: "none",
      recommendedAction: "none",
    },
    ...overrides,
  };
}

describe("SwarmMembersView official members grouping, statuses, and callbacks", () => {
  it("renders Root Commander, Lead + indented Helper, Direct Worker, and Orphan Helper in deterministic hierarchy", () => {
    const members: SwarmDashboardMember[] = [
      makeMember({
        agentId: "worker-1",
        roleId: "frontend",
        roleKind: "worker",
        taskId: "t-ui",
        status: "running",
      }),
      makeMember({
        agentId: "helper-orphan",
        roleId: "qa",
        roleKind: "helper",
        parentAgentId: "missing-lead",
        status: "idle",
        pendingWakeup: true,
      }),
      makeMember({
        agentId: "helper-1",
        roleId: "backend",
        roleKind: "helper",
        parentAgentId: "lead-1",
        taskId: "t-helper",
        status: "initializing",
      }),
      makeMember({
        agentId: "lead-1",
        roleId: "backend",
        roleKind: "lead",
        taskId: "t-api",
        status: "error",
      }),
      makeMember({
        agentId: "cmd-root",
        roleId: "commander",
        roleKind: "commander",
        parentAgentId: null,
        taskId: null,
        status: "idle",
      }),
    ];

    const tasks = [
      makeTask({ taskId: "t-api", title: "API contracts", ownerAgentId: "lead-1" }),
      makeTask({ taskId: "t-helper", title: "DB migration", ownerAgentId: "helper-1" }),
      makeTask({ taskId: "t-ui", title: "Members view", ownerAgentId: "worker-1" }),
    ];

    const board = makeBoard({ tasks });
    const agentDisplayPartsById = buildSwarmDashboardAgentDisplayPartsMap(
      board,
      [],
      new Map<string, string>([
        ["cmd-root", "Team Commander"],
        ["lead-1", "Backend Agent"],
        ["helper-1", "Backend Agent"],
        ["worker-1", "Frontend Worker"],
        ["helper-orphan", "Orphan QA"],
      ]),
    );

    const tree = renderView({
      board,
      dashboard: makeDashboard({ members }),
      currentWorkspaceId: "ws-main",
      agentDisplayPartsById,
      theme: makeTheme("dark"),
    });

    const officialSection = findByTestId(tree, "swarm-members-official-section");
    assert.ok(officialSection);
    assert.match(
      collectText(findByTestId(tree, "swarm-members-official-title")),
      /Swarm Members \(5\)/,
    );

    // Verify deterministic row order: Root -> Lead -> Helper -> Worker -> Orphan Helper
    const rowNodes = findNodes(
      officialSection,
      (node) =>
        typeof node.props.testID === "string" &&
        node.props.testID.startsWith("swarm-member-row-"),
    );
    assert.deepEqual(
      rowNodes.map((n) => n.props.testID),
      [
        "swarm-member-row-cmd-root",
        "swarm-member-row-lead-1",
        "swarm-member-row-helper-1",
        "swarm-member-row-worker-1",
        "swarm-member-row-helper-orphan",
      ],
    );

    // Direct helper under Lead must be wrapped in an indented container
    const helperIndent = findByTestId(tree, "swarm-member-indent-helper-1");
    assert.ok(helperIndent);
    const indentStyle = flattenStyle(helperIndent.props.style);
    assert.ok(
      typeof indentStyle.marginLeft === "number" && indentStyle.marginLeft > 0,
      "Expected helper row to be visually indented",
    );

    // Orphan helper is preserved in its fallback group (not indented under missing lead)
    assert.equal(findByTestId(tree, "swarm-member-indent-helper-orphan"), null);
    assert.ok(findByTestId(tree, "swarm-members-group-orphan-helpers"));

    // Verify all 5 status badges rendered cleanly
    assert.match(collectText(findByTestId(tree, "swarm-member-status-worker-1")), /Running/);
    assert.match(collectText(findByTestId(tree, "swarm-member-status-helper-1")), /Initializing/);
    assert.match(collectText(findByTestId(tree, "swarm-member-status-cmd-root")), /Standby/);
    assert.match(collectText(findByTestId(tree, "swarm-member-status-lead-1")), /Error/);
    assert.match(
      collectText(findByTestId(tree, "swarm-member-status-helper-orphan")),
      /Pending wake-up/,
    );

    // Disambiguation suffixes rendered for colliding "Backend Agent" titles
    const leadParts = agentDisplayPartsById.get("lead-1");
    const helperParts = agentDisplayPartsById.get("helper-1");
    assert.ok(leadParts?.disambiguator);
    assert.ok(helperParts?.disambiguator);
    const leadText = collectText(findByTestId(tree, "swarm-member-row-lead-1"));
    const helperText = collectText(findByTestId(tree, "swarm-member-row-helper-1"));
    assert.match(leadText, /Backend Agent/);
    assert.ok(leadText.includes(leadParts.disambiguator));
    assert.ok(helperText.includes(helperParts.disambiguator));

    // Interaction stats with incoming/outgoing and peer counts
    const leadStats = collectText(findByTestId(tree, "swarm-member-stats-lead-1"));
    assert.match(leadStats, /4 in · 5 out/);
    assert.match(leadStats, /1\/2/);
  });

  it("wires open session, jump to task, view messages, focus in graph, cross-workspace badge, and disables non-navigable sessions", () => {
    const opened: Array<{ agentId: string; workspaceId: string | null }> = [];
    const jumpedTasks: string[] = [];
    const filteredMembers: string[] = [];
    const focusedGraphMembers: string[] = [];

    const members: SwarmDashboardMember[] = [
      makeMember({
        agentId: "worker-ext",
        roleId: "backend",
        roleKind: "worker",
        taskId: "t-ext",
        status: "running",
        agentWorkspaceId: "ws-worktree-2",
        navigable: true,
      }),
      makeMember({
        agentId: "worker-locked",
        roleId: "qa",
        roleKind: "worker",
        taskId: null,
        status: "idle",
        agentWorkspaceId: null,
        navigable: false,
      }),
    ];

    const tasks = [
      makeTask({ taskId: "t-ext", title: "Worktree API", ownerAgentId: "worker-ext" }),
    ];

    const tree = renderView(
      {
        board: makeBoard({ tasks }),
        dashboard: makeDashboard({ members }),
        currentWorkspaceId: "ws-main",
        focusedMemberId: "worker-ext",
        theme: makeTheme("light"),
        onOpenAgent: (agentId, workspaceId) =>
          opened.push({ agentId, workspaceId }),
        onJumpToTask: (taskId) => jumpedTasks.push(taskId),
        onFilterBoardByMember: (agentId) => filteredMembers.push(agentId),
        onFocusMemberInGraph: (agentId) => focusedGraphMembers.push(agentId),
      },
      "zh-CN",
    );

    // Cross-workspace badge and hint rendered for external worktree member
    const crossBadge = findByTestId(tree, "swarm-member-cross-ws-worker-ext");
    assert.ok(crossBadge);
    assert.match(collectText(crossBadge), /跨工作区/);
    assert.match(
      collectText(findByTestId(tree, "swarm-member-row-worker-ext")),
      /ws-worktree-2/,
    );

    // Clickable task pill invokes onJumpToTask
    const taskBtn = findByTestId(tree, "swarm-member-task-worker-ext-t-ext");
    assert.ok(taskBtn);
    assert.equal(taskBtn.type, "Pressable");
    (taskBtn.props.onPress as () => void)();
    assert.deepEqual(jumpedTasks, ["t-ext"]);

    // Enabled open session button invokes onOpenAgent(agentId, workspaceId)
    const openExtBtn = findByTestId(tree, "swarm-member-open-worker-ext");
    assert.ok(openExtBtn);
    assert.equal(openExtBtn.props.disabled, false);
    (openExtBtn.props.onPress as () => void)();
    assert.deepEqual(opened, [
      { agentId: "worker-ext", workspaceId: "ws-worktree-2" },
    ]);

    // View messages & focus in graph callbacks
    const msgBtn = findByTestId(tree, "swarm-member-messages-worker-ext");
    assert.ok(msgBtn);
    (msgBtn.props.onPress as () => void)();
    assert.deepEqual(filteredMembers, ["worker-ext"]);

    const graphBtn = findByTestId(tree, "swarm-member-graph-worker-ext");
    assert.ok(graphBtn);
    (graphBtn.props.onPress as () => void)();
    assert.deepEqual(focusedGraphMembers, ["worker-ext"]);

    // Non-navigable member has explicitly disabled Open Session button
    const openLockedBtn = findByTestId(tree, "swarm-member-open-worker-locked");
    assert.ok(openLockedBtn);
    assert.equal(openLockedBtn.props.disabled, true);
    assert.deepEqual(openLockedBtn.props.accessibilityState, { disabled: true });
    assert.equal(openLockedBtn.props.onPress, undefined);
    assert.match(
      collectText(findByTestId(tree, "swarm-member-row-worker-locked")),
      /未绑定任务/,
    );
  });
});

describe("SwarmMembersView off-board subagents isolation & Section 5.3 semantics", () => {
  it("renders otherAgents strictly isolated from official members with independent counts and Section 5.3 capacity wording", () => {
    const opened: Array<{ agentId: string; workspaceId: string | null }> = [];
    const members: SwarmDashboardMember[] = [
      makeMember({
        agentId: "cmd-root",
        roleId: "commander",
        roleKind: "commander",
        parentAgentId: null,
      }),
      makeMember({
        agentId: "worker-1",
        roleId: "frontend",
        roleKind: "worker",
      }),
    ];
    // Include a leaked official member id in otherAgents to confirm defense-in-depth exclusion
    const otherAgents: SwarmDashboardOtherAgent[] = [
      makeOtherAgent({
        agentId: "worker-1",
        roleId: "frontend",
        status: "running",
      }),
      makeOtherAgent({
        agentId: "other-run",
        roleId: "backend",
        status: "running",
        agentWorkspaceId: "ws-ext",
        navigable: true,
      }),
      makeOtherAgent({
        agentId: "other-idle",
        roleId: "architect",
        status: "idle",
        pendingWakeup: false,
        agentWorkspaceId: "ws-main",
        navigable: true,
      }),
      makeOtherAgent({
        agentId: "other-wake",
        roleId: "qa",
        status: "idle",
        pendingWakeup: true,
        agentWorkspaceId: null,
        navigable: false,
      }),
    ];

    const tree = renderView(
      {
        board: makeBoard(),
        dashboard: makeDashboard({
          members,
          membersTotal: 2,
          otherAgents,
          otherAgentsTotal: 3,
        }),
        currentWorkspaceId: "ws-main",
        theme: makeTheme("dark"),
        onOpenAgent: (agentId, workspaceId) =>
          opened.push({ agentId, workspaceId }),
      },
      "zh-CN",
    );

    // Official count is 2 (never inflated by otherAgents)
    assert.match(
      collectText(findByTestId(tree, "swarm-members-official-title")),
      /本轮成员（2）/,
    );

    // Independent otherAgents section with Section 5.3 wording & count 3
    const otherSection = findByTestId(tree, "swarm-members-other-section");
    assert.ok(otherSection);
    assert.match(
      collectText(findByTestId(tree, "swarm-other-agents-title")),
      /其他子智能体 · 3/,
    );
    assert.match(
      collectText(findByTestId(tree, "swarm-other-agents-description")),
      /尚未加入本轮任务板/,
    );
    assert.match(
      collectText(findByTestId(tree, "swarm-other-agents-description")),
      /运行中、初始化中和等待唤醒的会话会占用团队并发额度/,
    );

    // Official member "worker-1" must NOT appear in Section B
    assert.equal(findByTestId(tree, "swarm-other-agent-row-worker-1"), null);

    // Deterministic order: running -> pendingWakeup -> idle
    const otherRows = findNodes(
      otherSection,
      (node) =>
        typeof node.props.testID === "string" &&
        node.props.testID.startsWith("swarm-other-agent-row-"),
    );
    assert.deepEqual(
      otherRows.map((n) => n.props.testID),
      [
        "swarm-other-agent-row-other-run",
        "swarm-other-agent-row-other-wake",
        "swarm-other-agent-row-other-idle",
      ],
    );

    // Capacity badge only on running and pendingWakeup, NOT on idle
    assert.ok(findByTestId(tree, "swarm-other-agent-capacity-other-run"));
    assert.ok(findByTestId(tree, "swarm-other-agent-capacity-other-wake"));
    assert.equal(findByTestId(tree, "swarm-other-agent-capacity-other-idle"), null);

    // Cross-workspace badge on other-run
    assert.ok(findByTestId(tree, "swarm-other-agent-cross-ws-other-run"));

    // Off-board rows NEVER have messages/graph/task action buttons
    assert.equal(findByTestId(tree, "swarm-member-messages-other-run"), null);
    assert.equal(findByTestId(tree, "swarm-member-graph-other-run"), null);

    // Navigable open works; non-navigable disabled
    const openRun = findByTestId(tree, "swarm-other-agent-open-other-run");
    assert.ok(openRun);
    assert.equal(openRun.props.disabled, false);
    (openRun.props.onPress as () => void)();
    assert.deepEqual(opened, [{ agentId: "other-run", workspaceId: "ws-ext" }]);

    const openWake = findByTestId(tree, "swarm-other-agent-open-other-wake");
    assert.ok(openWake);
    assert.equal(openWake.props.disabled, true);
    assert.equal(openWake.props.onPress, undefined);
  });

  it("handles empty-run state where official members are empty but off-board otherAgents are active", () => {
    const tree = renderView({
      board: null,
      dashboard: makeDashboard({
        runId: null,
        members: [],
        membersTotal: 0,
        otherAgents: [
          makeOtherAgent({
            agentId: "standby-backend",
            roleId: "backend",
            status: "running",
          }),
        ],
        otherAgentsTotal: 1,
      }),
      currentWorkspaceId: "ws-main",
      theme: makeTheme("dark"),
    });

    assert.ok(findByTestId(tree, "swarm-members-official-empty"));
    assert.match(
      collectText(findByTestId(tree, "swarm-members-official-empty")),
      /No active Swarm members/,
    );
    assert.ok(findByTestId(tree, "swarm-other-agent-row-standby-backend"));
    assert.equal(findByTestId(tree, "swarm-other-agents-empty"), null);
  });

  it("renders safe empty state on directoryRevoked and hides all member rows and navigation", () => {
    const opened: string[] = [];
    const tree = renderView({
      board: makeBoard(),
      dashboard: makeDashboard({
        members: [makeMember({ agentId: "worker-1", navigable: true })],
        otherAgents: [makeOtherAgent({ agentId: "other-1", navigable: true })],
      }),
      directoryRevoked: true,
      theme: makeTheme("dark"),
      onOpenAgent: (agentId) => opened.push(agentId),
    });

    assert.ok(findByTestId(tree, "swarm-members-revoked-empty"));
    assert.equal(findByTestId(tree, "swarm-members-official-section"), null);
    assert.equal(findByTestId(tree, "swarm-members-other-section"), null);
    assert.equal(findByTestId(tree, "swarm-member-row-worker-1"), null);
    assert.equal(findByTestId(tree, "swarm-other-agent-row-other-1"), null);
    assert.equal(findNodes(tree, (n) => n.type === "Pressable").length, 0);
    assert.equal(opened.length, 0);
  });

  it("renders legacy server degraded notice, directory incomplete notice, and bounded snapshot notices", () => {
    const recentMessages: WorkspaceSwarmMessageSummary[] = [
      {
        messageId: "message-1",
        kind: "finding",
        fromAgentId: "cmd-root",
        fromRoleId: "commander",
        toAgentId: "worker-1",
        toRoleId: "backend",
        taskId: null,
        body: "Check API",
        createdAtMs: 1_700_000_000_000,
      },
    ];

    const tree = renderView({
      board: makeBoard({ recentMessages }),
      dashboard: makeDashboard({
        members: [makeMember({ agentId: "worker-1" })],
        membersTotal: 5,
        otherAgents: [makeOtherAgent({ agentId: "other-1" })],
        otherAgentsTotal: 4,
        truncated: true,
        directoryComplete: false,
      }),
      isLegacyServer: true,
      layoutMode: "narrow",
      theme: makeTheme("dark"),
    });

    assert.ok(findByTestId(tree, "swarm-members-legacy-notice"));
    assert.ok(findByTestId(tree, "swarm-members-directory-incomplete"));
    assert.ok(findByTestId(tree, "swarm-members-interactions-degraded-note"));
    assert.ok(findByTestId(tree, "swarm-members-official-truncated"));
    assert.ok(findByTestId(tree, "swarm-other-agents-truncated"));
    assert.match(
      collectText(findByTestId(tree, "swarm-member-stats-worker-1")),
      /1 in · 0 out/,
    );
  });
});

describe("SwarmOtherAgentsSummaryCard Overview preview behavior", () => {
  it("returns null when there are 0 otherAgents or when directoryRevoked is true", () => {
    const emptyTree = renderSummaryCard({
      dashboard: makeDashboard({ otherAgents: [] }),
      theme: makeTheme("dark"),
    });
    assert.equal(emptyTree, null);

    const revokedTree = renderSummaryCard({
      dashboard: makeDashboard({
        otherAgents: [makeOtherAgent({ agentId: "other-1" })],
      }),
      directoryRevoked: true,
      theme: makeTheme("dark"),
    });
    assert.equal(revokedTree, null);
  });

  it("renders all items without View All button when count <= 3", () => {
    const opened: Array<{ agentId: string; workspaceId: string | null }> = [];
    const otherAgents = [
      makeOtherAgent({ agentId: "other-1", status: "running", navigable: true }),
      makeOtherAgent({ agentId: "other-2", status: "initializing", navigable: true }),
      makeOtherAgent({
        agentId: "other-3",
        status: "idle",
        agentWorkspaceId: null,
        navigable: false,
      }),
    ];

    const tree = renderSummaryCard({
      dashboard: makeDashboard({ otherAgents }),
      currentWorkspaceId: "ws-main",
      theme: makeTheme("dark"),
      onOpenAgent: (agentId, workspaceId) =>
        opened.push({ agentId, workspaceId }),
      onOpenMembersTab: () => {},
    });

    assert.ok(tree);
    assert.ok(findByTestId(tree, "swarm-other-agents-summary-card"));
    assert.ok(findByTestId(tree, "swarm-other-summary-row-other-1"));
    assert.ok(findByTestId(tree, "swarm-other-summary-row-other-2"));
    assert.ok(findByTestId(tree, "swarm-other-summary-row-other-3"));
    assert.equal(findByTestId(tree, "swarm-other-summary-view-all"), null);

    // Navigable open works; non-navigable disabled
    const open1 = findByTestId(tree, "swarm-other-summary-open-other-1");
    assert.ok(open1);
    assert.equal(open1.props.disabled, false);
    (open1.props.onPress as () => void)();
    assert.deepEqual(opened, [{ agentId: "other-1", workspaceId: "ws-main" }]);

    const open3 = findByTestId(tree, "swarm-other-summary-open-other-3");
    assert.ok(open3);
    assert.equal(open3.props.disabled, true);
    assert.equal(open3.props.onPress, undefined);
  });

  it("caps preview at 3 items and triggers onOpenMembersTab when count > 3", () => {
    let membersTabOpens = 0;
    const otherAgents = [
      makeOtherAgent({ agentId: "o-idle-2", status: "idle" }),
      makeOtherAgent({ agentId: "o-run-1", status: "running" }),
      makeOtherAgent({ agentId: "o-init-1", status: "initializing" }),
      makeOtherAgent({ agentId: "o-wake-1", status: "idle", pendingWakeup: true }),
      makeOtherAgent({ agentId: "o-idle-1", status: "idle" }),
    ];

    const tree = renderSummaryCard({
      dashboard: makeDashboard({ otherAgents, otherAgentsTotal: 5 }),
      theme: makeTheme("light"),
      onOpenMembersTab: () => {
        membersTabOpens += 1;
      },
    });

    assert.ok(tree);
    const previewRows = findNodes(
      tree,
      (node) =>
        typeof node.props.testID === "string" &&
        node.props.testID.startsWith("swarm-other-summary-row-"),
    );
    assert.equal(previewRows.length, 3);
    assert.deepEqual(
      previewRows.map((n) => n.props.testID),
      [
        "swarm-other-summary-row-o-run-1",
        "swarm-other-summary-row-o-init-1",
        "swarm-other-summary-row-o-wake-1",
      ],
    );

    const viewAllBtn = findByTestId(tree, "swarm-other-summary-view-all");
    assert.ok(viewAllBtn);
    assert.match(collectText(viewAllBtn), /View all 5/);
    (viewAllBtn.props.onPress as () => void)();
    assert.equal(membersTabOpens, 1);
  });

  it("P2-1: displays authoritative otherAgentsActiveCount when truncated (>96) in both full view and summary card", () => {
    const truncated96 = Array.from({ length: 96 }, (_, idx) =>
      makeOtherAgent({
        agentId: `off-${String(idx).padStart(3, "0")}`,
        status: idx < 80 ? "running" : "initializing",
        pendingWakeup: false,
      }),
    );
    const dashboard = makeDashboard({
      otherAgents: truncated96,
      otherAgentsTotal: 120,
      otherAgentsActiveCount: 120,
      truncated: true,
    });

    const fullTree = renderView({ dashboard, theme: makeTheme("dark") });
    const fullPill = findByTestId(fullTree, "swarm-other-agents-capacity-pill");
    assert.ok(fullPill);
    assert.match(collectText(fullPill), /120/);

    const summaryTree = renderSummaryCard({ dashboard, theme: makeTheme("dark") });
    const summaryPill = findByTestId(summaryTree, "swarm-other-summary-capacity-pill");
    assert.ok(summaryPill);
    assert.match(collectText(summaryPill), /120/);
  });

  it("Wave 5B: tracks member and off-board onLayout offsets and only marks scroll handled when onRequestExternalScroll returns true", () => {
    const dashboard = makeDashboard({
      members: [
        makeMember({ agentId: "cmd-root", roleKind: "commander", parentAgentId: null }),
        makeMember({ agentId: "lead-be", roleKind: "lead", roleId: "backend", parentAgentId: "cmd-root" }),
        makeMember({ agentId: "helper-be", roleKind: "helper", roleId: "helper", parentAgentId: "lead-be" }),
      ],
      otherAgents: [
        makeOtherAgent({ agentId: "off-sub-1", status: "running" }),
      ],
      otherAgentsTotal: 1,
      otherAgentsActiveCount: 1,
    });

    const externalScrollOffsets: number[] = [];
    const handledSeqs: number[] = [];
    let allowExternalScroll = false;

    const mounted = mountMembersView({
      dashboard,
      theme: makeTheme("dark"),
      scrollTargetMemberId: "helper-be",
      scrollRequestSeq: 1,
      onScrollMemberHandled: (seq) => handledSeqs.push(seq),
      onRequestExternalScroll: (offsetY) => {
        externalScrollOffsets.push(offsetY);
        return allowExternalScroll;
      },
    });

    // Fire nested container + indented helper onLayout events
    const fireLayout = (testId: string, y: number) => {
      const node = findByTestId(mounted.tree, testId);
      assert.ok(node, `Missing node ${testId}`);
      const onLayout = node.props.onLayout as
        | ((e: { nativeEvent: { layout: { y: number } } }) => void)
        | undefined;
      assert.ok(onLayout, `Missing onLayout on ${testId}`);
      onLayout({ nativeEvent: { layout: { y } } });
    };

    fireLayout("swarm-members-official-section", 40);
    fireLayout("swarm-members-official-groups", 0);
    fireLayout("swarm-members-group-leads", 120);
    fireLayout("swarm-members-group-list-leads", 0);
    fireLayout("swarm-members-lead-group-lead-be", 20);
    fireLayout("swarm-member-indent-helper-be", 88);
    fireLayout("swarm-member-row-helper-be", 0);

    // Callback returned false -> MUST NOT falsely mark seq 1 as handled!
    assert.equal(externalScrollOffsets.at(-1), 268);
    assert.deepEqual(handledSeqs, []);

    // Once external container accepts scroll (returns true), seq 1 is consumed and handled
    allowExternalScroll = true;
    mounted.rerender({
      onRequestExternalScroll: (offsetY) => {
        externalScrollOffsets.push(offsetY);
        return allowExternalScroll;
      },
    });
    assert.equal(externalScrollOffsets.at(-1), 268);
    assert.deepEqual(handledSeqs, [1]);

    // Scroll to an off-board otherAgent card (seq 2)
    fireLayout("swarm-members-other-section", 500);
    fireLayout("swarm-members-other-list", 30);
    fireLayout("swarm-other-agent-row-off-sub-1", 64);
    mounted.rerender({
      scrollTargetMemberId: "off-sub-1",
      scrollRequestSeq: 2,
    });
    assert.equal(externalScrollOffsets.at(-1), 594);
    assert.deepEqual(handledSeqs, [1, 2]);
  });

  it("R2-3-P2-1: displays 97 when 96 running + 1 truncated pendingWakeup are reported via otherAgentsActiveCount", () => {
    const truncated96Running = Array.from({ length: 96 }, (_, idx) =>
      makeOtherAgent({
        agentId: `off-run-${String(idx).padStart(3, "0")}`,
        status: "running",
        pendingWakeup: false,
      }),
    );
    const dashboard = makeDashboard({
      otherAgents: truncated96Running,
      otherAgentsTotal: 97,
      otherAgentsActiveCount: 97,
      truncated: true,
    });

    const fullTree = renderView({ dashboard, theme: makeTheme("dark") });
    const fullPill = findByTestId(fullTree, "swarm-other-agents-capacity-pill");
    assert.ok(fullPill);
    assert.match(collectText(fullPill), /97/);

    const summaryTree = renderSummaryCard({ dashboard, theme: makeTheme("dark") });
    const summaryPill = findByTestId(summaryTree, "swarm-other-summary-capacity-pill");
    assert.ok(summaryPill);
    assert.match(collectText(summaryPill), /97/);
  });

  it("R2-3-P1-9 & R2-2-P2-2: waits for all required ancestor containers before scrolling helper (268px) or off-board row (594px), and retries on externalScrollLayoutVersion", () => {
    const dashboard = makeDashboard({
      members: [
        makeMember({ agentId: "cmd-root", roleKind: "commander", parentAgentId: null }),
        makeMember({ agentId: "lead-be", roleKind: "lead", roleId: "backend", parentAgentId: "cmd-root" }),
        makeMember({ agentId: "helper-be", roleKind: "helper", roleId: "helper", parentAgentId: "lead-be" }),
      ],
      otherAgents: [
        makeOtherAgent({ agentId: "off-sub-1", status: "running" }),
      ],
      otherAgentsTotal: 1,
      otherAgentsActiveCount: 1,
    });

    const externalScrollOffsets: number[] = [];
    const handledSeqs: number[] = [];
    let outerContainerReady = false;
    const stableExternalScroll = (offsetY: number): boolean => {
      externalScrollOffsets.push(offsetY);
      return outerContainerReady;
    };

    const mounted = mountMembersView({
      dashboard,
      theme: makeTheme("dark"),
      scrollTargetMemberId: "helper-be",
      scrollRequestSeq: 1,
      externalScrollLayoutVersion: 0,
      onScrollMemberHandled: (seq) => handledSeqs.push(seq),
      onRequestExternalScroll: stableExternalScroll,
    });

    const fireLayout = (testId: string, y: number) => {
      const node = findByTestId(mounted.tree, testId);
      assert.ok(node, `Missing node ${testId}`);
      const onLayout = node.props.onLayout as
        | ((e: { nativeEvent: { layout: { y: number } } }) => void)
        | undefined;
      assert.ok(onLayout, `Missing onLayout on ${testId}`);
      onLayout({ nativeEvent: { layout: { y } } });
    };

    // Scenario 1: Indented helper row reports onLayout BEFORE its ancestor containers.
    // Must NEVER scroll to 0px early!
    fireLayout("swarm-member-row-helper-be", 0);
    fireLayout("swarm-member-indent-helper-be", 76);
    fireLayout("swarm-members-lead-group-lead-be", 20);
    fireLayout("swarm-members-group-list-leads", 12);
    fireLayout("swarm-members-group-leads", 104);
    fireLayout("swarm-members-official-groups", 16);
    assert.deepEqual(externalScrollOffsets, []);
    assert.deepEqual(handledSeqs, []);

    // Final required ancestor (official-section: 40) arrives -> computes 40+16+104+12+20+76+0 = 268px.
    // Outer container not measured yet -> returns false, request stays pending.
    fireLayout("swarm-members-official-section", 40);
    assert.deepEqual(externalScrollOffsets, [268]);
    assert.deepEqual(handledSeqs, []);

    // Scenario 3: Outer Dashboard container measures last and bumps externalScrollLayoutVersion (same callback ref).
    outerContainerReady = true;
    mounted.rerender({ externalScrollLayoutVersion: 1 });
    assert.deepEqual(externalScrollOffsets, [268, 268]);
    assert.deepEqual(handledSeqs, [1]);

    // Further version bumps must NOT re-scroll consumed request.
    mounted.rerender({ externalScrollLayoutVersion: 2 });
    assert.deepEqual(externalScrollOffsets, [268, 268]);
    assert.deepEqual(handledSeqs, [1]);

    // Scenario 2: Off-board otherAgent row (64px) reports onLayout BEFORE other-section (500px) and other-list (30px).
    mounted.rerender({
      scrollTargetMemberId: "off-sub-1",
      scrollRequestSeq: 2,
    });
    fireLayout("swarm-other-agent-row-off-sub-1", 64);
    assert.deepEqual(externalScrollOffsets, [268, 268]);
    assert.deepEqual(handledSeqs, [1]);

    fireLayout("swarm-members-other-section", 500);
    assert.deepEqual(externalScrollOffsets, [268, 268]);
    assert.deepEqual(handledSeqs, [1]);

    // Final required ancestor (other-list: 30) arrives -> computes 500 + 30 + 64 = 594px!
    fireLayout("swarm-members-other-list", 30);
    assert.deepEqual(externalScrollOffsets, [268, 268, 594]);
    assert.deepEqual(handledSeqs, [1, 2]);
  });

  it("R3-3-P1-3: prunes unmounted off-board row and container coordinates when directory removes the member and refuses stale scroll/handled callbacks", () => {
    const dashboardWithOffBoard = makeDashboard({
      members: [
        makeMember({
          agentId: "cmd-root",
          roleKind: "commander",
          parentAgentId: null,
        }),
      ],
      otherAgents: [
        makeOtherAgent({ agentId: "off-sub-1", status: "running" }),
      ],
      otherAgentsTotal: 1,
      otherAgentsActiveCount: 1,
    });

    const externalScrollOffsets: number[] = [];
    const handledSeqs: number[] = [];
    const stableExternalScroll = (offsetY: number): boolean => {
      externalScrollOffsets.push(offsetY);
      return true;
    };

    const mounted = mountMembersView({
      dashboard: dashboardWithOffBoard,
      theme: makeTheme("dark"),
      scrollTargetMemberId: "off-sub-1",
      scrollRequestSeq: 1,
      externalScrollLayoutVersion: 0,
      onScrollMemberHandled: (seq) => handledSeqs.push(seq),
      onRequestExternalScroll: stableExternalScroll,
    });

    const fireLayout = (testId: string, y: number) => {
      const node = findByTestId(mounted.tree, testId);
      assert.ok(node, `Missing node ${testId}`);
      const onLayout = node.props.onLayout as
        | ((e: { nativeEvent: { layout: { y: number } } }) => void)
        | undefined;
      assert.ok(onLayout, `Missing onLayout on ${testId}`);
      onLayout({ nativeEvent: { layout: { y } } });
    };

    // Initial layout completes for off-board member -> scrolls to 500 + 30 + 64 = 594px
    fireLayout("swarm-members-other-section", 500);
    fireLayout("swarm-members-other-list", 30);
    fireLayout("swarm-other-agent-row-off-sub-1", 64);
    assert.deepEqual(externalScrollOffsets, [594]);
    assert.deepEqual(handledSeqs, [1]);

    // Directory push removes off-sub-1 so row and other-list unmount
    const dashboardWithoutOffBoard = makeDashboard({
      members: [
        makeMember({
          agentId: "cmd-root",
          roleKind: "commander",
          parentAgentId: null,
        }),
      ],
      otherAgents: [],
      otherAgentsTotal: 0,
      otherAgentsActiveCount: 0,
    });

    externalScrollOffsets.length = 0;
    handledSeqs.length = 0;

    mounted.rerender({
      dashboard: dashboardWithoutOffBoard,
    });
    assert.equal(findByTestId(mounted.tree, "swarm-other-agent-row-off-sub-1"), null);
    assert.equal(findByTestId(mounted.tree, "swarm-members-other-list"), null);

    // Passing the removed scrollTargetMemberId with a new scrollRequestSeq MUST NOT use stale cache
    mounted.rerender({
      scrollTargetMemberId: "off-sub-1",
      scrollRequestSeq: 2,
      externalScrollLayoutVersion: 1,
    });
    assert.deepEqual(externalScrollOffsets, []);
    assert.deepEqual(handledSeqs, []);
  });
});

describe("swarm-members.tsx static safety & React Native purity invariants", () => {
  it("contains zero HTML/SVG/CSS/DOM globals, zero setInterval, and zero em-dash characters", () => {
    const componentSrc = fs.readFileSync(COMPONENT_PATH, "utf8");
    const testSrc = fs.readFileSync(TEST_FILE_PATH, "utf8");

    // Zero em-dash anywhere in component or test code/comments
    assert.equal(
      componentSrc.includes("\u2014"),
      false,
      "client/swarm-members.tsx must not contain em-dash characters",
    );
    assert.equal(
      testSrc.includes("\u2014"),
      false,
      "client/__tests__/swarm-members.test.ts must not contain em-dash characters",
    );

    // Zero setInterval
    assert.doesNotMatch(componentSrc, /\bsetInterval\b/);

    // Zero HTML, SVG, CSS, or browser DOM globals
    assert.doesNotMatch(
      componentSrc,
      /<(?:div|span|button|p|a|ul|li|section|header|footer|svg|path|circle|rect|g)\b/i,
    );
    assert.doesNotMatch(componentSrc, /\bclassName\s*=/);
    assert.doesNotMatch(componentSrc, /\bdangerouslySetInnerHTML\b/);
    assert.doesNotMatch(componentSrc, /\b(?:document|window)\./);
    assert.doesNotMatch(componentSrc, /react-native-svg/);
    assert.doesNotMatch(componentSrc, /\.css['"]/);
  });
});
