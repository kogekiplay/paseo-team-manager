import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { defineTranslations, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SwarmPoolProjectionSchema,
  SwarmPoolWorkerSummarySchema,
  swarmPoolMutateInputSchema,
  WorkspaceSwarmTaskSummarySchema,
  type SwarmDashboardGraph,
  type SwarmDashboardMember,
  type SwarmDashboardOtherAgent,
  type SwarmDashboardProjectionV1,
  type SwarmPoolMutateInput,
  type SwarmPoolProjection,
  type SwarmPoolWorkerSummary,
  type SwarmTaskParticipantSummary,
  type WorkspaceSwarmBoardSummary,
  type WorkspaceSwarmMessageSummary,
  type WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import * as memberConcurrencyModule from "../../shared/member-concurrency.ts";
import * as sharedSettingsModule from "../../shared/settings.ts";
import * as swarmModeModule from "../../shared/swarm-mode.ts";
import * as settingsLayoutModelModule from "../settings-layout-model.ts";
import * as swarmBoardModelModule from "../swarm-board-model.ts";
import * as swarmDashboardModelModule from "../swarm-dashboard-model.ts";
import * as swarmMembersModelModule from "../swarm-members-model.ts";
import type * as SwarmMembersModule from "../swarm-members.tsx";
import type * as SwarmModeCardModule from "../swarm-mode-card.tsx";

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
const { buildSwarmDashboardAgentDisplayPartsMap } = swarmDashboardModelModule;

/** Loads one translation bundle from its two locale files. */
function loadMessages(enFile: string, zhFile: string) {
  const read = (file: string) =>
    JSON.parse(
      fs.readFileSync(path.join(LOCALES_DIR, file), "utf8"),
    ) as Record<string, never>;
  return defineTranslations({
    resources: { en: read(enFile), "zh-CN": read(zhFile) },
  });
}

const swarmMessages = loadMessages("swarm.en.json", "swarm.zh-CN.json");

type PluginTheme = PluginSurfaceProps["theme"];

interface VirtualNode {
  readonly type: string;
  readonly props: Record<string, unknown>;
  readonly children: readonly VirtualChild[];
}

type VirtualChild = VirtualNode | string | number;

/** What JSX compiles to. `renderElement` turns it into virtual nodes. */
interface VirtualElement {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
  readonly key: string | undefined;
}

type Component = (props: Record<string, unknown>) => unknown;

const FRAGMENT = Symbol("Fragment");

let activeLocale: "en" | "zh-CN" = "en";

interface MountedRoot {
  /** Hook slots of each mounted component, by its path of keys and positions. */
  readonly slotsByPath: Map<string, unknown[]>;
  readonly pendingEffects: Array<() => void>;
  dirty: boolean;
}

/** The component that is rendering now, for the hooks below. */
let active: { readonly root: MountedRoot; readonly slots: unknown[]; cursor: number };

/**
 * Renders the whole tree. As in React, a component keeps its hooks for as long
 * as its type and its key, or without a key its position, stay the same.
 */
function renderElement(root: MountedRoot, element: VirtualElement): VirtualNode | null {
  const livePaths = new Set<string>();

  const visit = (value: unknown, parentPath: string): VirtualChild[] => {
    if (value === null || value === undefined || typeof value === "boolean") return [];
    if (typeof value === "string" || typeof value === "number") return [value];
    if (Array.isArray(value)) {
      return value.flatMap((item: VirtualElement | null | undefined, index) =>
        visit(item, item?.key === undefined ? `${parentPath}/${index}` : parentPath),
      );
    }
    const { type, props, key } = value as VirtualElement;
    const name = typeof type === "function" ? type.name : String(type);
    const path = `${parentPath}/${name}${key === undefined ? "" : `:${key}`}`;
    if (type === FRAGMENT) return visit(props.children, path);
    if (typeof type === "function") {
      livePaths.add(path);
      const slots = root.slotsByPath.get(path) ?? [];
      root.slotsByPath.set(path, slots);
      active = { root, slots, cursor: 0 };
      return visit((type as Component)(props), path);
    }
    const { children, ...ownProps } = props;
    return [{ type: name, props: ownProps, children: visit(children, path) }];
  };

  const [node = null] = visit(element, "");
  for (const path of root.slotsByPath.keys()) {
    if (!livePaths.has(path)) root.slotsByPath.delete(path);
  }
  return node as VirtualNode | null;
}

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((value, index) => !Object.is(value, next[index]));
}

/** Returns this hook's slot, created on the first render of the component. */
function useSlot<T>(create: () => T): T {
  const { slots } = active;
  const index = active.cursor++;
  if (!(index in slots)) slots[index] = create();
  return slots[index] as T;
}

const mockReact = {
  useState<T>(initial: T | (() => T)) {
    const { root } = active;
    const slot = useSlot(() => ({
      value: typeof initial === "function" ? (initial as () => T)() : initial,
    }));
    const setValue = (next: T | ((prev: T) => T)) => {
      const value =
        typeof next === "function" ? (next as (prev: T) => T)(slot.value) : next;
      if (Object.is(value, slot.value)) return;
      slot.value = value;
      root.dirty = true;
    };
    return [slot.value, setValue] as const;
  },
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
    const slot = useSlot(() => ({
      value: undefined as T,
      deps: undefined as readonly unknown[] | undefined,
    }));
    if (depsChanged(slot.deps, deps)) {
      slot.value = factory();
      slot.deps = deps;
    }
    return slot.value;
  },
  useCallback<T>(fn: T, deps?: readonly unknown[]): T {
    return mockReact.useMemo(() => fn, deps);
  },
  useRef<T>(initial: T): { current: T } {
    return useSlot(() => ({ current: initial }));
  },
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
    const { root } = active;
    const slot = useSlot(() => ({
      deps: undefined as readonly unknown[] | undefined,
      cleanup: undefined as void | (() => void),
    }));
    if (!depsChanged(slot.deps, deps)) return;
    slot.deps = deps;
    root.pendingEffects.push(() => {
      slot.cleanup?.();
      slot.cleanup = effect();
    });
  },
};

function mountComponent<Props extends object>(
  component: (props: Props) => unknown,
  initialProps: Props,
  locale: "en" | "zh-CN" = "en",
) {
  const root: MountedRoot = {
    slotsByPath: new Map(),
    pendingEffects: [],
    dirty: false,
  };
  let currentProps = { ...initialProps };
  let tree: VirtualNode | null = null;

  const render = () => {
    activeLocale = locale;
    let passes = 0;
    do {
      assert.ok(++passes < 20, "The component keeps updating its own state");
      root.dirty = false;
      tree = renderElement(root, {
        type: component,
        props: currentProps as Record<string, unknown>,
        key: undefined,
      });
      for (const run of root.pendingEffects.splice(0)) run();
    } while (root.dirty);
    return tree;
  };

  render();
  return {
    /** The current tree, including what event handlers have changed. */
    get tree() {
      return root.dirty ? render() : tree;
    },
    rerender(next: Partial<Props>) {
      currentProps = { ...currentProps, ...next };
      return render();
    },
  };
}

function loadClientModule<Module>(
  fileName: string,
  modules: Readonly<Record<string, unknown>>,
): Module {
  const source = fs.readFileSync(path.join(REPO_ROOT, "client", fileName), "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const jsx = (
    type: unknown,
    props: Record<string, unknown>,
    key?: string,
  ): VirtualElement => ({ type, props, key });
  const available: Readonly<Record<string, unknown>> = {
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: FRAGMENT },
    react: mockReact,
    "react-native": {
      View: "View",
      Text: "Text",
      Pressable: "Pressable",
      StyleSheet: {
        hairlineWidth: 1,
        create: <T extends Record<string, unknown>>(styles: T): T => styles,
      },
    },
    "@getpaseo/plugin/client": {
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
    },
    "./swarm-dashboard-model.ts": swarmDashboardModelModule,
    "./swarm-translations.ts": { swarmMessages },
    ...modules,
  };
  const customRequire = (specifier: string): unknown => {
    if (specifier in available) return available[specifier];
    throw new Error(`Unexpected module require in test shim: ${specifier}`);
  };

  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
  const runner = new Function("require", "module", "exports", transpiled.outputText);
  runner(customRequire, moduleObj, moduleObj.exports);
  return moduleObj.exports as Module;
}

const { SwarmModeCard } = loadClientModule<typeof SwarmModeCardModule>(
  "swarm-mode-card.tsx",
  {
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      SettingsCard: "SettingsCard",
      SettingsSwitch: "SettingsSwitch",
      TextInput: "TextInput",
    },
    "../shared/settings.ts": sharedSettingsModule,
    "../shared/swarm-mode.ts": swarmModeModule,
    "./messages.ts": { messages: loadMessages("en.json", "zh-CN.json") },
    "./model-spec-pills.tsx": {
      getSwarmBadgePalette: () => ({ bg: "#f0f", border: "#f0f", text: "#f0f" }),
    },
    "./settings-layout-model.ts": settingsLayoutModelModule,
  },
);
const { SwarmMembersView, SwarmOtherAgentsSummaryCard } = loadClientModule<
  typeof SwarmMembersModule
>("swarm-members.tsx", {
  "@getpaseo/plugin/client/ui": { Icon: "Icon" },
  "../shared/member-concurrency.ts": memberConcurrencyModule,
  "./swarm-board-model.ts": swarmBoardModelModule,
  "./swarm-members-model.ts": swarmMembersModelModule,
});

function mountMembersView(
  initialProps: SwarmMembersModule.SwarmMembersViewProps,
  locale: "en" | "zh-CN" = "en",
) {
  return mountComponent(SwarmMembersView, initialProps, locale);
}

function renderView(
  props: SwarmMembersModule.SwarmMembersViewProps,
  locale: "en" | "zh-CN" = "en",
): VirtualNode | null {
  return mountMembersView(props, locale).tree;
}

function renderSummaryCard(
  props: SwarmMembersModule.SwarmOtherAgentsSummaryCardProps,
  locale: "en" | "zh-CN" = "en",
): VirtualNode | null {
  return mountComponent(SwarmOtherAgentsSummaryCard, props, locale).tree;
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

/** Presses a button the way a user would, so a disabled one fails the test. */
function press(
  mounted: { readonly tree: VirtualNode | null },
  testID: string,
): void {
  const node = findByTestId(mounted.tree, testID);
  assert.ok(node, `Missing ${testID}`);
  assert.ok(!node.props.disabled, `${testID} is disabled`);
  (node.props.onPress as () => void)();
}

function textOf(root: VirtualNode | null, testID: string): string {
  const node = findByTestId(root, testID);
  assert.ok(node, `Missing ${testID}`);
  return collectText(node);
}

function isDisabled(root: VirtualNode | null, testID: string): boolean {
  const node = findByTestId(root, testID);
  assert.ok(node, `Missing ${testID}`);
  return node.props.disabled === true;
}

function makeWorker(
  workerId: string,
  overrides: Partial<SwarmPoolWorkerSummary> = {},
): SwarmPoolWorkerSummary {
  return {
    workerId,
    agentId: `agent-${workerId}`,
    roleId: "backend",
    provider: "codex",
    workspaceId: "ws-main",
    state: "idle",
    currentClaimId: null,
    currentTaskId: null,
    completedCount: 0,
    lastActiveAtMs: 1_700_000_000_000,
    idleSinceMs: null,
    retireRequested: false,
    ...overrides,
  };
}

/** A worker that can't start until the user approves its permissions. */
function makeWaitingWorker(
  workerId: string,
  overrides: Partial<SwarmPoolWorkerSummary> = {},
): SwarmPoolWorkerSummary {
  return makeWorker(workerId, {
    state: "provisioning",
    pauseReason: "MODE_CEILING_UNVERIFIED",
    ...overrides,
  });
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

function makeSeat(
  taskId: string,
  workerId: string,
  status: SwarmTaskParticipantSummary["status"],
  updatedAtMs = 1_700_000_000_000,
): SwarmTaskParticipantSummary {
  return {
    claimId: `claim-${taskId}`,
    workerId,
    agentId: `agent-${workerId}`,
    roleId: "backend",
    status,
    updatedAtMs,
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

describe("SwarmMembersView worker pool (v0.22.0)", () => {
  const poolView: SwarmMembersModule.SwarmMembersViewProps = {
    board: makeBoard(),
    dashboard: makeDashboard({
      members: [
        makeMember({
          agentId: "cmd-root",
          roleId: "commander",
          roleKind: "commander",
          parentAgentId: null,
        }),
      ],
    }),
    currentWorkspaceId: "ws-main",
    theme: makeTheme("dark"),
  };

  it("sums up each role above the members and leaves out rare counts at zero", () => {
    const workerSummaries = [
      makeWorker("be-1", {
        state: "working",
        currentClaimId: "claim-t-1",
        currentTaskId: "t-1",
      }),
      makeWorker("be-2", { state: "assigned" }),
      makeWorker("be-3", { state: "idle" }),
      // A retired worker has given its slot back.
      makeWorker("be-4", { state: "retired", retireRequested: true }),
      ...(
        ["provisioning", "opening", "blocked", "paused", "retiring", "unknown"] as const
      ).map((state) => makeWorker(`fe-${state}`, { roleId: "frontend", state })),
    ];
    const props = {
      ...poolView,
      pool: makePool({
        desiredByRole: { backend: 3, frontend: 4 },
        workerSummaries,
      }),
    };

    const zh = renderView(props, "zh-CN");
    assert.equal(textOf(zh, "swarm-pool-headcount"), "工人 9/7");
    assert.equal(
      textOf(zh, "swarm-pool-role-backend"),
      "backend 目标 3 工作中 2 空闲 1 启动中 0",
    );
    assert.equal(
      textOf(zh, "swarm-pool-role-frontend"),
      "frontend 目标 4 工作中 0 空闲 0 启动中 2 阻塞 1 暂停 1 退役中 1 状态未知 1",
    );
    assert.deepEqual(
      zh?.children.map((child) => (child as VirtualNode).props.testID),
      [
        "swarm-pool-card",
        "swarm-members-official-section",
        "swarm-members-other-section",
      ],
    );

    const en = renderView(props, "en");
    assert.equal(textOf(en, "swarm-pool-headcount"), "Workers 9/7");
    assert.equal(
      textOf(en, "swarm-pool-role-backend"),
      "backend Target 3 Working 2 Idle 1 Starting 0",
    );
  });

  it("sends only the changed roles, guarded by the pool version, to the run on screen", () => {
    const sent: SwarmPoolMutateInput[] = [];
    const mounted = mountMembersView(
      {
        ...poolView,
        board: makeBoard({ runId: "run-old", generation: 1, revision: 40 }),
        pool: makePool({ desiredByRole: { backend: 2, frontend: 1, qa: 1 } }),
        runId: "run-22",
        generation: 5,
        onScalePool: (input) => {
          sent.push(input);
        },
      },
      "zh-CN",
    );

    press(mounted, "swarm-pool-increase-backend");
    press(mounted, "swarm-pool-increase-backend");
    press(mounted, "swarm-pool-decrease-frontend");
    assert.equal(textOf(mounted.tree, "swarm-pool-next-target-backend"), "4");
    assert.equal(
      textOf(mounted.tree, "swarm-pool-scale-summary"),
      "backend：2 → 4 · frontend：1 → 0 " +
        "目标增加 2，有空位时启动新工人。 " +
        "目标减少 1，进行中的任务不受影响，多出的工人空闲一段时间后退役。",
    );
    // The counts still show the target in effect.
    assert.match(textOf(mounted.tree, "swarm-pool-role-backend"), /目标 2/);

    press(mounted, "swarm-pool-scale-confirm");
    assert.equal(sent.length, 1);
    assert.match(sent[0].operationId, /^pool-/);
    assert.deepEqual(sent[0], {
      workspaceId: "ws-main",
      rootCommanderId: "cmd-root",
      runId: "run-22",
      generation: 5,
      operationId: sent[0].operationId,
      expectedVersion: 7,
      action: "scale_pool",
      pool: [
        { roleId: "backend", count: 4 },
        { roleId: "frontend", count: 0 },
      ],
    });
    assert.deepEqual(swarmPoolMutateInputSchema.parse(sent[0]), sent[0]);

    // Half a run is no run: both parts then come from the board. The unsent edits belonged to run-22.
    mounted.rerender({ generation: null });
    assert.equal(isDisabled(mounted.tree, "swarm-pool-scale-confirm"), true);
    press(mounted, "swarm-pool-increase-qa");
    press(mounted, "swarm-pool-scale-confirm");
    assert.equal(sent[1].runId, "run-old");
    assert.equal(sent[1].generation, 1);
    assert.deepEqual(sent[1].pool, [{ roleId: "qa", count: 2 }]);
  });

  it("can only confirm a change, and locks the controls while it is on its way", () => {
    const mounted = mountMembersView(
      {
        ...poolView,
        pool: makePool({ desiredByRole: { backend: 1, frontend: 0, qa: 128 } }),
        onScalePool: () => {},
      },
      "zh-CN",
    );
    const confirm = "swarm-pool-scale-confirm";

    assert.equal(isDisabled(mounted.tree, confirm), true);
    assert.equal(
      findByTestId(mounted.tree, confirm)?.props.accessibilityHint,
      "人数未变化",
    );
    assert.equal(isDisabled(mounted.tree, "swarm-pool-decrease-frontend"), true);
    assert.equal(isDisabled(mounted.tree, "swarm-pool-increase-qa"), true);

    // Going back to the current target leaves nothing to send.
    press(mounted, "swarm-pool-increase-backend");
    assert.equal(isDisabled(mounted.tree, confirm), false);
    press(mounted, "swarm-pool-decrease-backend");
    assert.equal(isDisabled(mounted.tree, confirm), true);

    press(mounted, "swarm-pool-increase-backend");
    mounted.rerender({ poolActionPending: true });
    assert.equal(textOf(mounted.tree, confirm), "调整中...");
    for (const testID of [
      confirm,
      "swarm-pool-increase-backend",
      "swarm-pool-decrease-backend",
    ]) {
      assert.equal(isDisabled(mounted.tree, testID), true, testID);
    }
    assert.equal(textOf(mounted.tree, "swarm-pool-next-target-backend"), "2");
  });

  it("retries the same change with the same operation ID, and any other change with a new one", () => {
    const sent: SwarmPoolMutateInput[] = [];
    const mounted = mountMembersView({
      ...poolView,
      pool: makePool({ poolVersion: 7 }),
      onScalePool: (input) => {
        sent.push(input);
      },
    });

    press(mounted, "swarm-pool-increase-backend");
    press(mounted, "swarm-pool-scale-confirm");
    mounted.rerender({ poolActionNotice: { kind: "failed", text: "Timed out" } });
    press(mounted, "swarm-pool-scale-confirm");
    assert.deepEqual(sent[1], sent[0]);

    // The server rejects an ID that comes back with other content, such as a newer pool version.
    mounted.rerender({ pool: makePool({ poolVersion: 8 }) });
    press(mounted, "swarm-pool-scale-confirm");
    assert.equal(sent[2].expectedVersion, 8);
    assert.notEqual(sent[2].operationId, sent[0].operationId);
  });

  it("forgets an edit once the target it started from is gone", () => {
    const mounted = mountMembersView({
      ...poolView,
      pool: makePool({ desiredByRole: { backend: 2, frontend: 1 } }),
      onScalePool: () => {},
    });
    const next = (roleId: string) =>
      textOf(mounted.tree, `swarm-pool-next-target-${roleId}`);

    press(mounted, "swarm-pool-increase-backend");
    press(mounted, "swarm-pool-increase-frontend");
    assert.deepEqual([next("backend"), next("frontend")], ["3", "2"]);

    // Someone else resizes backend. The edit of frontend still holds.
    mounted.rerender({
      pool: makePool({ poolVersion: 8, desiredByRole: { backend: 6, frontend: 1 } }),
    });
    assert.deepEqual([next("backend"), next("frontend")], ["6", "2"]);

    // Back at the old target, the old edit must not come back.
    mounted.rerender({
      pool: makePool({ poolVersion: 9, desiredByRole: { backend: 2, frontend: 1 } }),
    });
    assert.deepEqual([next("backend"), next("frontend")], ["2", "2"]);
  });

  it("clears the edits when they became a proposal, and only then", () => {
    const mounted = mountMembersView({
      ...poolView,
      pool: makePool(),
      onScalePool: () => {},
    });
    const next = () => textOf(mounted.tree, "swarm-pool-next-target-backend");
    const settle = (kind: "proposed" | "rejected") => {
      mounted.rerender({ poolActionPending: true });
      mounted.rerender({
        poolActionPending: false,
        poolActionNotice: { kind, text: kind },
      });
    };

    press(mounted, "swarm-pool-increase-backend");
    press(mounted, "swarm-pool-scale-confirm");
    settle("rejected");
    assert.equal(next(), "3");

    press(mounted, "swarm-pool-scale-confirm");
    settle("proposed");
    assert.equal(next(), "2");

    // The notice stays on screen, but it says nothing about the next edit.
    press(mounted, "swarm-pool-increase-backend");
    mounted.rerender({ poolActionNotice: { kind: "proposed", text: "proposed" } });
    assert.equal(next(), "3");
  });

  it("is read-only without a callback and while the run is wrapping up", () => {
    const controls = [
      "swarm-pool-increase-backend",
      "swarm-pool-decrease-backend",
      "swarm-pool-scale-confirm",
    ];
    const readOnly = renderView({ ...poolView, pool: makePool() });
    assert.ok(findByTestId(readOnly, "swarm-pool-role-backend"));
    assert.equal(findByTestId(readOnly, "swarm-pool-draining"), null);

    const draining = renderView(
      {
        ...poolView,
        board: makeBoard({ status: "draining" }),
        pool: makePool(),
        onScalePool: () => {},
      },
      "zh-CN",
    );
    assert.equal(
      textOf(draining, "swarm-pool-draining"),
      "本轮正在收尾，不能再调整任务和工人。",
    );
    for (const testID of controls) {
      assert.equal(findByTestId(readOnly, testID), null, testID);
      assert.equal(findByTestId(draining, testID), null, testID);
    }
  });

  it("shows how the last change went in the color of its outcome", () => {
    const { colors } = makeTheme("dark");
    for (const [kind, color] of [
      ["applied", colors.statusSuccess],
      ["proposed", colors.statusWarning],
      ["rejected", colors.statusDanger],
      ["failed", colors.statusDanger],
    ] as const) {
      const tree = renderView({
        ...poolView,
        pool: makePool(),
        poolActionNotice: { kind, text: `Outcome: ${kind}` },
      });
      const notice = findByTestId(tree, "swarm-pool-notice");
      assert.equal(collectText(notice), `Outcome: ${kind}`);
      assert.equal(notice?.props.accessibilityRole, "alert");
      assert.equal(flattenStyle(notice?.props.style).borderColor, `${color}48`);
    }
  });

  it("keeps the current task, the completed total and the history of a worker apart", () => {
    // t-now is held, t-done was submitted, and t-fail failed. All three list the worker as owner.
    const task = (
      taskId: string,
      status: WorkspaceSwarmTaskSummary["status"],
      seat: SwarmTaskParticipantSummary,
    ) =>
      WorkspaceSwarmTaskSummarySchema.parse(
        makeTask({
          taskId,
          title: `Title of ${taskId}`,
          status,
          ownerAgentId: "agent-w1",
          ownerRoleId: "backend",
          participants: [seat],
        }),
      );
    const tasks = [
      task("t-now", "in_progress", makeSeat("t-now", "w1", "in_progress")),
      task("t-done", "done", makeSeat("t-done", "w1", "submitted", 1_700_000_200_000)),
      task("t-fail", "failed", makeSeat("t-fail", "w1", "failed", 1_700_000_100_000)),
    ];
    const worker = makeWorker("w1", {
      state: "working",
      currentClaimId: "claim-t-now",
      currentTaskId: "t-now",
      completedCount: 5,
    });
    const jumped: string[] = [];
    const mounted = mountMembersView(
      {
        ...poolView,
        board: makeBoard({ tasks }),
        dashboard: makeDashboard({
          members: [
            makeMember({ agentId: "agent-w1", taskId: "t-now" }),
            makeMember({ agentId: "agent-w2" }),
          ],
        }),
        pool: makePool({ workerSummaries: [worker, makeWorker("w2")] }),
        onJumpToTask: (taskId) => jumped.push(taskId),
      },
      "zh-CN",
    );
    const taskPills = () =>
      findNodes(mounted.tree, ({ props }) =>
        /^swarm-member-(?:history-)?task-/.test(String(props.testID)),
      ).map(({ props }) => props.testID);

    // Collapsed: only the held task shows, and the total comes from the server.
    assert.equal(textOf(mounted.tree, "swarm-member-status-agent-w1"), "工作中");
    assert.deepEqual(taskPills(), ["swarm-member-task-agent-w1-t-now"]);
    assert.equal(
      textOf(mounted.tree, "swarm-member-task-agent-w1-t-now"),
      "当前任务 t-now · Title of t-now",
    );
    assert.equal(
      textOf(mounted.tree, "swarm-member-completed-agent-w1"),
      "已完成 5 单",
    );
    assert.equal(
      textOf(mounted.tree, "swarm-member-history-toggle-agent-w1"),
      "历史记录 · 2",
    );
    press(mounted, "swarm-member-task-agent-w1-t-now");

    // Expanded: newest first, in the history block, without the held task.
    press(mounted, "swarm-member-history-toggle-agent-w1");
    const history = findByTestId(mounted.tree, "swarm-member-history-agent-w1");
    const time = swarmBoardModelModule.formatLocalTimeHHMM;
    assert.equal(
      collectText(history),
      "历史记录 · 2 " +
        `已提交 任务 t-done · Title of t-done ${time(1_700_000_200_000)} ` +
        `失败 任务 t-fail · Title of t-fail ${time(1_700_000_100_000)}`,
    );
    assert.deepEqual(taskPills(), [
      "swarm-member-task-agent-w1-t-now",
      "swarm-member-history-task-agent-w1-t-done",
      "swarm-member-history-task-agent-w1-t-fail",
    ]);
    press(mounted, "swarm-member-history-task-agent-w1-t-done");
    assert.deepEqual(jumped, ["t-now", "t-done"]);

    // t-done is sent back and leaves the history, but the total stays.
    mounted.rerender({
      board: makeBoard({
        tasks: [tasks[0], makeTask({ taskId: "t-done", status: "pending" }), tasks[2]],
      }),
    });
    assert.equal(
      textOf(mounted.tree, "swarm-member-completed-agent-w1"),
      "已完成 5 单",
    );
    assert.equal(
      textOf(mounted.tree, "swarm-member-history-toggle-agent-w1"),
      "历史记录 · 1",
    );

    // Each worker opens its own history.
    assert.equal(
      textOf(mounted.tree, "swarm-member-row-agent-w2").includes("暂无历史记录。"),
      false,
    );
    press(mounted, "swarm-member-history-toggle-agent-w2");
    assert.equal(
      textOf(mounted.tree, "swarm-member-history-agent-w2"),
      "历史记录 · 0 暂无历史记录。",
    );
    assert.match(textOf(mounted.tree, "swarm-member-row-agent-w2"), /暂无任务/);
  });

  it("shows the state of the worker in place of the session", () => {
    const states = [
      ["provisioning", "Preparing", "准备中"],
      ["opening", "Starting", "启动中"],
      ["idle", "Idle", "空闲"],
      ["assigned", "Assigned", "已接单"],
      ["working", "Working", "工作中"],
      ["blocked", "Blocked", "已阻塞"],
      ["paused", "Paused", "已暂停"],
      ["retiring", "Retiring", "退役中"],
      ["unknown", "Unknown", "状态未知"],
    ] as const;
    const props = {
      ...poolView,
      dashboard: makeDashboard({
        members: states.map(([state]) =>
          makeMember({ agentId: `agent-${state}`, status: "idle" }),
        ),
      }),
      pool: makePool({
        workerSummaries: states.map(([state]) => makeWorker(state, { state })),
      }),
    };
    const en = renderView(props, "en");
    const zh = renderView(props, "zh-CN");
    for (const [state, enLabel, zhLabel] of states) {
      const testID = `swarm-member-status-agent-${state}`;
      assert.equal(textOf(en, testID), enLabel);
      assert.equal(textOf(zh, testID), zhLabel);
    }
    // Nobody is missing from the member list, so the card has no worker rows of its own.
    assert.equal(findByTestId(zh, "swarm-pool-unlisted-workers"), null);
  });

  it("shows a worker as stopped after a failed turn, although the server still calls it working", () => {
    const props: SwarmMembersModule.SwarmMembersViewProps = {
      ...poolView,
      dashboard: makeDashboard({
        members: [makeMember({ agentId: "agent-w1", status: "error" })],
      }),
      pool: makePool({
        workerSummaries: [
          makeWorker("w1", { state: "working", pauseReason: "turn_failed" }),
        ],
      }),
      onOpenAgent: () => {},
    };
    for (const [locale, expected] of [
      [
        "en",
        [
          "Stopped",
          "Error",
          "Its last turn failed. " +
            "Open the session to see why, then send a message so it can continue.",
          "backend Target 2 Working 0 Idle 0 Starting 0 Stopped 1",
        ],
      ],
      [
        "zh-CN",
        [
          "已停止",
          "异常",
          "上一轮运行失败。 打开会话查看原因，再发条消息让它继续。",
          "backend 目标 2 工作中 0 空闲 0 启动中 0 已停止 1",
        ],
      ],
    ] as const) {
      const tree = renderView(props, locale);
      assert.deepEqual(
        [
          "swarm-member-status-agent-w1",
          "swarm-member-session-error-agent-w1",
          "swarm-member-stopped-agent-w1",
          "swarm-pool-role-backend",
        ].map((testID) => textOf(tree, testID)),
        expected,
      );
      // The notice has the reason, so the line for other pauses stays away.
      assert.equal(
        findByTestId(tree, "swarm-member-pause-reason-agent-w1"),
        null,
      );
    }
  });

  it("names the next step for each stop, and shows no button for a session that can't be opened", () => {
    const cases = [
      [
        "user_canceled",
        true,
        "Its last turn was interrupted by the user. " +
          "It won't continue until you open the session and send a message.",
        "上一轮被用户中断。 需要你打开会话发条消息，它才会继续。",
      ],
      [
        "user_canceled",
        false,
        "Its last turn was interrupted by the user. " +
          "Its session can't be opened here. Ask the commander to have another worker take over.",
        "上一轮被用户中断。 这里打不开它的会话，请让指挥安排其他工人接手。",
      ],
      [
        "turn_failed",
        false,
        "Its last turn failed. " +
          "Its session can't be opened here. Ask the commander to have another worker take over.",
        "上一轮运行失败。 这里打不开它的会话，请让指挥安排其他工人接手。",
      ],
      // A message can't bring this one back, even while its session still opens.
      ...([true, false] as const).map(
        (navigable) =>
          [
            "closed",
            navigable,
            "Its session is closed and can't be reached. " +
              "Ask the commander to have another worker take over.",
            "会话已关闭，联系不上。 请让指挥安排其他工人接手。",
          ] as const,
      ),
    ] as const;
    for (const [pauseReason, navigable, en, zh] of cases) {
      const opened: string[] = [];
      const props: SwarmMembersModule.SwarmMembersViewProps = {
        ...poolView,
        dashboard: makeDashboard({
          members: [makeMember({ agentId: "agent-w1", navigable })],
        }),
        pool: makePool({ workerSummaries: [makeWorker("w1", { pauseReason })] }),
        onOpenAgent: (agentId) => {
          opened.push(agentId);
        },
      };
      const mounted = mountMembersView(props, "en");
      const notice = "swarm-member-stopped-agent-w1";
      assert.equal(textOf(mounted.tree, notice), en);
      assert.equal(textOf(renderView(props, "zh-CN"), notice), zh);

      const openButton = "swarm-member-open-agent-w1";
      assert.equal(Boolean(findByTestId(mounted.tree, openButton)), navigable);
      if (navigable) {
        press(mounted, openButton);
        assert.deepEqual(opened, ["agent-w1"]);
      }
    }
  });

  it("lists stopped workers first and only once, with or without a member row", () => {
    const tree = renderView(
      {
        ...poolView,
        dashboard: makeDashboard({
          members: [
            makeMember({
              agentId: "cmd-root",
              roleKind: "commander",
              parentAgentId: null,
            }),
            makeMember({ agentId: "agent-w-busy" }),
            makeMember({ agentId: "agent-w-failed" }),
          ],
        }),
        pool: makePool({
          workerSummaries: [
            makeWorker("w-busy", { state: "working" }),
            makeWorker("w-closed", { state: "working", pauseReason: "closed" }),
            makeWorker("w-failed", {
              state: "working",
              pauseReason: "turn_failed",
            }),
            makeWorker("w-new", { agentId: null, state: "provisioning" }),
          ],
        }),
      },
      "zh-CN",
    );
    const childIds = (node: VirtualNode | null) =>
      node?.children.map((child) => (child as VirtualNode).props.testID);

    assert.deepEqual(childIds(tree), [
      "swarm-members-stopped-section",
      "swarm-pool-card",
      "swarm-members-official-section",
      "swarm-members-other-section",
    ]);
    assert.equal(textOf(tree, "swarm-members-stopped-title"), "2 个工人已停止");
    assert.deepEqual(childIds(findByTestId(tree, "swarm-members-stopped-list")), [
      "swarm-member-row-agent-w-failed",
      "swarm-pool-worker-row-w-closed",
    ]);
    assert.equal(textOf(tree, "swarm-pool-worker-status-w-closed"), "已停止");
    assert.equal(
      textOf(tree, "swarm-pool-worker-stopped-w-closed"),
      "会话已关闭，联系不上。 请让指挥安排其他工人接手。",
    );
    assert.deepEqual(
      findNodes(tree, ({ props }) =>
        /^swarm-(?:member|pool-worker)-row-/.test(String(props.testID)),
      ).map(({ props }) => props.testID),
      [
        "swarm-member-row-agent-w-failed",
        "swarm-pool-worker-row-w-closed",
        "swarm-pool-worker-row-w-new",
        "swarm-member-row-cmd-root",
        "swarm-member-row-agent-w-busy",
      ],
    );
  });

  it("mentions any other pause in passing, and never shows its code", () => {
    for (const [state, pauseReason, en, zh] of [
      [
        "working",
        "circuit_breaker",
        "Notifications are on hold and will retry automatically.",
        "通知暂缓，稍后自动重试。",
      ],
      [
        "opening",
        "MODE_CEILING_UNVERIFIED",
        "We couldn't verify this worker's permissions. Approve to check again and continue if the check passes.",
        "暂时无法核对这名成员的权限。批准后会再核对一次，通过就继续。",
      ],
      [
        "provisioning",
        "SETTINGS_CHANGED",
        "Settings changed after this run started. Approve to check permissions and create this worker with the current settings if the check passes.",
        "本次运行开始后，设置有过变更。批准后会按当前设置核对权限，通过后创建成员。",
      ],
      [
        "paused",
        "BRAND_NEW_CODE",
        "It can't continue right now, for an unknown reason.",
        "暂时不能继续，原因未知。",
      ],
      // This one is leaving the pool, so there is nothing left to do about it.
      ["retiring", "turn_failed", "Its last turn failed.", "上一轮运行失败。"],
    ] as const) {
      const props: SwarmMembersModule.SwarmMembersViewProps = {
        ...poolView,
        dashboard: makeDashboard({
          members: [makeMember({ agentId: "agent-w1" })],
        }),
        pool: makePool({
          workerSummaries: [
            makeWorker("w1", { state, pauseReason }),
            makeWorker("w2", { state, pauseReason }),
          ],
        }),
      };
      for (const [locale, reason] of [
        ["en", en],
        ["zh-CN", zh],
      ] as const) {
        const tree = renderView(props, locale);
        assert.equal(textOf(tree, "swarm-member-pause-reason-agent-w1"), reason);
        assert.equal(textOf(tree, "swarm-pool-worker-pause-reason-w2"), reason);
        assert.equal(findByTestId(tree, "swarm-members-stopped-section"), null);
        assert.doesNotMatch(collectText(tree), /Stopped|已停止/);
        assert.ok(!collectText(tree).includes(pauseReason));
      }
    }
  });

  it("shows the reason and next step in full, in the text color, on every layout and theme", () => {
    for (const mode of ["dark", "light"] as const) {
      const theme = makeTheme(mode);
      for (const layoutMode of ["narrow", "medium", "wide"] as const) {
        const tree = renderView({
          ...poolView,
          dashboard: makeDashboard({
            members: [makeMember({ agentId: "agent-w1" })],
          }),
          pool: makePool({
            workerSummaries: [
              makeWorker("w1", { pauseReason: "turn_failed" }),
              makeWorker("w2", { pauseReason: "closed" }),
            ],
          }),
          theme,
          layoutMode,
        });
        for (const testID of [
          "swarm-member-stopped-agent-w1",
          "swarm-pool-worker-stopped-w2",
        ]) {
          const notice = findByTestId(tree, testID);
          const lines = findNodes(notice, ({ type }) => type === "Text");
          assert.equal(lines.length, 2);
          for (const { props } of lines) {
            assert.equal(props.numberOfLines, undefined);
            assert.equal(
              flattenStyle(props.style).color,
              theme.colors.foreground,
            );
          }
          // The copy takes the rest of the row and wraps in it.
          const [, copy] = notice?.children as readonly VirtualNode[];
          const { flex, minWidth } = flattenStyle(copy.props.style);
          assert.deepEqual([flex, minWidth], [1, 0]);
        }
      }
    }
  });

  it("scrolls to a stopped member", () => {
    const offsets: number[] = [];
    const mounted = mountMembersView({
      ...poolView,
      dashboard: makeDashboard({
        members: [makeMember({ agentId: "agent-w1" })],
      }),
      pool: makePool({
        workerSummaries: [makeWorker("w1", { pauseReason: "turn_failed" })],
      }),
      scrollTargetMemberId: "agent-w1",
      scrollRequestSeq: 1,
      onRequestExternalScroll: (offsetY) => {
        offsets.push(offsetY);
        return true;
      },
    });
    for (const [testID, y] of [
      ["swarm-member-row-agent-w1", 200],
      ["swarm-members-stopped-list", 30],
      ["swarm-members-stopped-section", 10],
    ] as const) {
      assert.deepEqual(offsets, []);
      const node = findByTestId(mounted.tree, testID);
      (node?.props.onLayout as (event: unknown) => void)({
        nativeEvent: { layout: { y } },
      });
    }
    assert.deepEqual(offsets, [240]);
  });

  it("lists workers without a member row in the pool card, outside the member count", () => {
    const tree = renderView(
      {
        ...poolView,
        pool: makePool({
          workerSummaries: [
            makeWorker("w-new", { agentId: null, state: "provisioning" }),
            makeWorker("w-far", { state: "blocked", completedCount: 3 }),
            makeWorker("w-gone", { state: "retired", retireRequested: true }),
          ],
        }),
      },
      "zh-CN",
    );
    const list = findByTestId(tree, "swarm-pool-unlisted-workers");
    assert.deepEqual(
      list?.children.map((child) => (child as VirtualNode).props.testID),
      ["swarm-pool-worker-row-w-far", "swarm-pool-worker-row-w-new"],
    );
    assert.equal(textOf(tree, "swarm-pool-worker-status-w-new"), "准备中");
    assert.equal(textOf(tree, "swarm-pool-worker-completed-w-far"), "已完成 3 单");
    assert.equal(textOf(tree, "swarm-members-official-title"), "本轮成员（1）");
  });

  it("lets the user approve or reject a worker that waits for authorization, with or without a member row", () => {
    const decisions: unknown[] = [];
    const props: SwarmMembersModule.SwarmMembersViewProps = {
      ...poolView,
      dashboard: makeDashboard({
        members: [makeMember({ agentId: "agent-w-listed" })],
      }),
      layoutMode: "narrow",
      pool: makePool({
        workerSummaries: [
          makeWaitingWorker("w-listed"),
          makeWaitingWorker("w-new", { agentId: null }),
          makeWorker("w-idle"),
        ],
      }),
      onDecideAuthorization: (...decision) => {
        decisions.push(decision);
      },
    };
    const rows = [
      ["w-listed", "swarm-member-row-agent-w-listed"],
      ["w-new", "swarm-pool-worker-row-w-new"],
    ] as const;

    for (const [locale, approve, reject] of [
      ["en", "Allow", "Deny"],
      ["zh-CN", "批准授权", "拒绝授权"],
    ] as const) {
      decisions.length = 0;
      const mounted = mountMembersView(props, locale);
      for (const [workerId, rowId] of rows) {
        const row = findByTestId(mounted.tree, rowId);
        const group = findByTestId(
          row,
          `swarm-pool-worker-authorization-${workerId}`,
        );
        assert.equal(collectText(group), `${approve} ${reject}`);
        assert.equal(flattenStyle(group?.props.style).flexWrap, "wrap");
        press(mounted, `swarm-pool-worker-approve-${workerId}`);
        press(mounted, `swarm-pool-worker-reject-${workerId}`);
      }
      assert.deepEqual(decisions, [
        ["w-listed", "approve_authorization"],
        ["w-listed", "reject_authorization"],
        ["w-new", "approve_authorization"],
        ["w-new", "reject_authorization"],
      ]);
      // The buttons look alike in every row, so the label has to name the worker.
      assert.equal(
        findByTestId(mounted.tree, "swarm-pool-worker-approve-w-new")?.props
          .accessibilityLabel,
        `${approve}: backend · w-new`,
      );
      assert.equal(
        findByTestId(mounted.tree, "swarm-pool-worker-authorization-w-idle"),
        null,
      );
    }
  });

  it("offers both decisions after a settings change, including on a restored opening worker", () => {
    for (const state of ["provisioning", "opening"] as const) {
      const decisions: unknown[] = [];
      const mounted = mountMembersView({
        ...poolView,
        pool: makePool({
          workerSummaries: [
            makeWaitingWorker("w-settings", { state, agentId: null, pauseReason: "SETTINGS_CHANGED" }),
          ],
        }),
        onDecideAuthorization: (...decision) => {
          decisions.push(decision);
        },
      }, "zh-CN");
      press(mounted, "swarm-pool-worker-approve-w-settings");
      press(mounted, "swarm-pool-worker-reject-w-settings");
      assert.deepEqual(decisions, [
        ["w-settings", "approve_authorization"],
        ["w-settings", "reject_authorization"],
      ]);
    }
  });

  it("offers the decision on an opening worker only while it waits for authorization", () => {
    const decisions: unknown[] = [];
    const mounted = mountMembersView(
      {
        ...poolView,
        pool: makePool({
          workerSummaries: [
            makeWaitingWorker("w-refused", { state: "opening" }),
            makeWorker("w-starting", { state: "opening" }),
          ],
        }),
        onDecideAuthorization: (...decision) => {
          decisions.push(decision);
        },
      },
      "zh-CN",
    );
    for (const workerId of ["w-refused", "w-starting"]) {
      assert.equal(
        textOf(mounted.tree, `swarm-pool-worker-status-${workerId}`),
        "启动中",
      );
    }

    assert.equal(
      textOf(mounted.tree, "swarm-pool-worker-authorization-w-refused"),
      "批准授权 拒绝授权",
    );
    press(mounted, "swarm-pool-worker-approve-w-refused");
    press(mounted, "swarm-pool-worker-reject-w-refused");
    assert.deepEqual(decisions, [
      ["w-refused", "approve_authorization"],
      ["w-refused", "reject_authorization"],
    ]);

    assert.deepEqual(
      findNodes(mounted.tree, ({ props }) =>
        /^swarm-pool-worker-(?:authorization|approve|reject)-w-starting$/.test(
          String(props.testID),
        ),
      ),
      [],
    );
  });

  it("offers no decision when read-only, once the run winds down, or on any other worker", () => {
    const withWorker = (overrides: Partial<SwarmPoolWorkerSummary>) => ({
      pool: makePool({ workerSummaries: [makeWaitingWorker("w1", overrides)] }),
    });
    const waiting: SwarmMembersModule.SwarmMembersViewProps = {
      ...poolView,
      ...withWorker({}),
      onScalePool: () => {},
      onDecideAuthorization: () => {},
    };
    const buttons = (tree: VirtualNode | null) =>
      findNodes(tree, ({ props }) =>
        /^swarm-pool-worker-(?:authorization|approve|reject)-/.test(
          String(props.testID),
        ),
      );
    assert.equal(buttons(renderView(waiting)).length, 3);

    const otherStates = SwarmPoolWorkerSummarySchema.shape.state.exclude([
      "provisioning",
      "opening",
    ]).options;
    const cases: Partial<SwarmMembersModule.SwarmMembersViewProps>[] = [
      { onDecideAuthorization: undefined },
      { board: makeBoard({ status: "draining" }) },
      { board: makeBoard({ status: "completed" }) },
      { directoryRevoked: true },
      ...otherStates.map((state) => withWorker({ state })),
      withWorker({ pauseReason: undefined }),
      withWorker({ pauseReason: "MODE_CEILING_EXCEEDED" }),
    ];
    for (const overrides of cases) {
      const props = { ...waiting, ...overrides };
      const tree = renderView(props);
      assert.deepEqual(buttons(tree), [], JSON.stringify(overrides));
      assert.equal(
        JSON.stringify(tree),
        JSON.stringify(renderView({ ...props, onDecideAuthorization: undefined })),
        "the callback alone changes nothing",
      );
    }
  });

  it("locks every decision while a change is on its way, and marks the one being sent", () => {
    const mounted = mountMembersView(
      {
        ...poolView,
        pool: makePool({
          workerSummaries: [makeWaitingWorker("w1"), makeWaitingWorker("w2")],
        }),
        onScalePool: () => {},
        onDecideAuthorization: () => {},
        poolActionPending: true,
        pendingAuthorization: {
          workerId: "w1",
          decision: "reject_authorization",
        },
      },
      "zh-CN",
    );
    const buttons = () =>
      ["approve-w1", "reject-w1", "approve-w2", "reject-w2"].map((id) => {
        const testID = `swarm-pool-worker-${id}`;
        const { disabled, accessibilityState } =
          findByTestId(mounted.tree, testID)?.props ?? {};
        return [textOf(mounted.tree, testID), disabled, accessibilityState];
      });
    const locked = { disabled: true, busy: false };

    assert.deepEqual(buttons(), [
      ["批准授权", true, locked],
      ["提交中...", true, { disabled: true, busy: true }],
      ["批准授权", true, locked],
      ["拒绝授权", true, locked],
    ]);
    // A decision locks the targets as well, but nothing is being resized.
    assert.equal(textOf(mounted.tree, "swarm-pool-scale-confirm"), "确认调整");
    assert.equal(isDisabled(mounted.tree, "swarm-pool-increase-backend"), true);

    mounted.rerender({ pendingAuthorization: null });
    assert.equal(textOf(mounted.tree, "swarm-pool-scale-confirm"), "调整中...");
    assert.deepEqual(
      buttons(),
      ["批准授权", "拒绝授权", "批准授权", "拒绝授权"].map((label) => [
        label,
        true,
        locked,
      ]),
    );

    mounted.rerender({ poolActionPending: false });
    assert.deepEqual(
      buttons().map(([, disabled]) => disabled),
      [false, false, false, false],
    );
  });

  it("gives members outside the pool a history only once they have one", () => {
    const tasks = [
      makeTask({ taskId: "t-old", status: "done", ownerAgentId: "lead-1" }),
      makeTask({ taskId: "t-new", ownerAgentId: "lead-1" }),
    ];
    const tree = renderView({
      ...poolView,
      board: makeBoard({ tasks }),
      dashboard: makeDashboard({
        members: [
          makeMember({ agentId: "lead-1", roleKind: "lead", taskId: "t-old" }),
          makeMember({ agentId: "lead-2", roleKind: "lead" }),
        ],
      }),
      pool: makePool(),
    });
    assert.ok(findByTestId(tree, "swarm-member-task-lead-1-t-new"));
    assert.equal(findByTestId(tree, "swarm-member-task-lead-1-t-old"), null);
    assert.equal(textOf(tree, "swarm-member-history-lead-1"), "History · 1");
    assert.equal(findByTestId(tree, "swarm-member-history-lead-2"), null);
    // The total only exists for pool workers.
    assert.equal(findByTestId(tree, "swarm-member-completed-lead-1"), null);
  });

  it("says so when the pool is empty, and how to fill it only if the user can", () => {
    const body = "Set a target for each role to bring workers in.";
    const idle = { ...poolView, pool: makePool({ desiredByRole: { backend: 0 } }) };
    assert.equal(textOf(renderView(idle), "swarm-pool-empty"), "No workers yet");
    assert.equal(
      textOf(renderView({ ...idle, onScalePool: () => {} }), "swarm-pool-empty"),
      `No workers yet ${body}`,
    );

    // Without any role, there is nothing to set a target for.
    const bare = renderView({
      ...poolView,
      pool: makePool({ desiredByRole: {} }),
      onScalePool: () => {},
    });
    assert.equal(textOf(bare, "swarm-pool-empty"), "No workers yet");
    assert.equal(findByTestId(bare, "swarm-pool-scale-confirm"), null);
  });

  it("lays the roles out in two columns only on a wide panel, with larger buttons on a narrow one", () => {
    const layoutOf = (layoutMode: "narrow" | "medium" | "wide") => {
      const tree = renderView({
        ...poolView,
        layoutMode,
        pool: makePool(),
        onScalePool: () => {},
      });
      const styleOf = (testID: string) =>
        flattenStyle(findByTestId(tree, testID)?.props.style);
      return [
        styleOf("swarm-pool-role-backend").flexBasis,
        styleOf("swarm-pool-increase-backend").width,
      ];
    };
    assert.deepEqual(layoutOf("narrow"), [undefined, 32]);
    assert.deepEqual(layoutOf("medium"), [undefined, 26]);
    assert.deepEqual(layoutOf("wide"), ["48%", 26]);
  });

  it("reads the pool from its own prop, never from the copy on the dashboard", () => {
    const stale = makePool({ poolVersion: 3, desiredByRole: { backend: 9 } });
    const dashboard = makeDashboard({
      ...stale,
      members: [makeMember({ agentId: "agent-w1", taskId: "t-1" })],
    });
    const without = renderView({ ...poolView, dashboard });
    assert.equal(findByTestId(without, "swarm-pool-card"), null);

    const fresh = renderView({ ...poolView, dashboard, pool: makePool() });
    assert.match(textOf(fresh, "swarm-pool-role-backend"), /Target 2/);
  });

  it("stays as in v0.21 without a pool, whatever the other pool props are", () => {
    const tasks = [
      makeTask({ taskId: "t-1", status: "done", ownerAgentId: "agent-w1" }),
      makeTask({ taskId: "t-2", ownerAgentId: "agent-w1" }),
    ];
    const v021: SwarmMembersModule.SwarmMembersViewProps = {
      ...poolView,
      board: makeBoard({ tasks }),
      dashboard: makeDashboard({
        members: [makeMember({ agentId: "agent-w1", taskId: "t-1" })],
      }),
      onJumpToTask: () => {},
    };
    const before = renderView(v021);
    const after = renderView({
      ...v021,
      pool: null,
      runId: "run-20",
      generation: 2,
      onScalePool: () => {},
      onDecideAuthorization: () => {},
      poolActionPending: true,
      pendingAuthorization: {
        workerId: "w1",
        decision: "approve_authorization",
      },
      poolActionNotice: { kind: "applied", text: "Worker targets updated." },
    });
    assert.equal(JSON.stringify(after), JSON.stringify(before));

    // Finished tasks still show with the others, next to the session state.
    assert.equal(textOf(before, "swarm-member-status-agent-w1"), "Running");
    assert.ok(findByTestId(before, "swarm-member-task-agent-w1-t-1"));
    assert.ok(findByTestId(before, "swarm-member-task-agent-w1-t-2"));
    assert.deepEqual(
      findNodes(before, ({ props }) =>
        /^swarm-(?:pool|member-(?:history|completed|session))/.test(
          String(props.testID),
        ),
      ),
      [],
    );
  });
});

describe("SwarmModeCard worker pool summary (v0.22.0)", () => {
  const summaryOf = (
    preferences: Partial<swarmModeModule.SwarmModeSettings> | null,
    pool: SwarmPoolProjection | null = null,
    locale: "en" | "zh-CN" = "zh-CN",
  ): string | null => {
    const swarm = {
      ...swarmModeModule.DEFAULT_SWARM_MODE_SETTINGS,
      ...preferences,
    };
    const { tree } = mountComponent(
      SwarmModeCard,
      {
        banner: settingsLayoutModelModule.deriveSwarmBannerView(swarm, 0),
        availableProviders: [],
        locale,
        theme: makeTheme("dark"),
        isNarrow: false,
        isCompactLayout: false,
        pool,
        swarmMode: preferences && swarm,
        onToggle: () => {},
        onPatch: () => {},
      },
      locale,
    );
    const summary = findByTestId(tree, "swarm-mode-pool-summary");
    return summary && collectText(summary);
  };

  it("shows nothing without a pool or a saved pool preference", () => {
    assert.equal(summaryOf(null), null);
    assert.equal(summaryOf({}), null);
  });

  it("shows pool mode and the posting policy that the settings lead to", () => {
    assert.equal(summaryOf({ poolEnabled: true }), "工人池 · 开启 工人投递 · 开启");
    assert.equal(
      summaryOf({ workerPosting: "propose" }),
      "工人池 · 开启 工人提议 · 开启",
    );
    assert.equal(
      summaryOf({ workerPosting: "off" }),
      "工人池 · 开启 工人投递 · 关闭",
    );
    // The posting policy has no effect without pool mode.
    assert.equal(
      summaryOf({ poolEnabled: false, workerPosting: "scoped" }),
      "工人池 · 关闭",
    );
  });

  it("adds the worker counts of a live pool", () => {
    const pool = makePool({
      desiredByRole: { backend: 2, frontend: 2 },
      workerSummaries: [
        makeWorker("w1", { state: "working" }),
        makeWorker("w2", { state: "assigned" }),
        makeWorker("w3", { state: "idle" }),
        makeWorker("w4", { state: "blocked" }),
      ],
    });
    const counts = "目标 4 · 工作中 2 · 空闲 1";
    assert.equal(summaryOf(null, pool), `工人池 · 开启 ${counts}`);
    assert.equal(
      summaryOf({ workerPosting: "scoped" }, pool),
      `工人池 · 开启 工人投递 · 开启 ${counts}`,
    );
    assert.equal(
      summaryOf(null, pool, "en"),
      "Worker Pool · On Target 4 · Working 2 · Idle 1",
    );
  });

  it("adds the workers that have stopped, if there are any", () => {
    const pool = makePool({
      workerSummaries: [
        makeWorker("w1", { state: "working", pauseReason: "turn_failed" }),
        makeWorker("w2", { state: "idle", pauseReason: "circuit_breaker" }),
      ],
    });
    assert.equal(
      summaryOf(null, pool),
      "工人池 · 开启 目标 2 · 工作中 0 · 空闲 1 · 已停止 1",
    );
    assert.equal(
      summaryOf(null, pool, "en"),
      "Worker Pool · On Target 2 · Working 0 · Idle 1 · Stopped 1",
    );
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
