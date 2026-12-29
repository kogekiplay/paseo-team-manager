import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type {
  SwarmDashboardMessageRoute,
  SwarmEvent,
  SwarmPoolProjection,
  SwarmTaskParticipantSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import type { BoardMessageFilter } from "../swarm-board-model.ts";
import type {
  BoardMessageHighlightState,
  SwarmMessageBoardProps,
} from "../swarm-message-board.tsx";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const BOARD_TSX_PATH = path.join(REPO_ROOT, "client", "swarm-message-board.tsx");
const TEST_TS_PATH = path.join(
  REPO_ROOT,
  "client",
  "__tests__",
  "swarm-message-board.test.ts",
);
const EN_LOCALE_PATH = path.join(
  REPO_ROOT,
  "client",
  "locales",
  "swarm.en.json",
);
const ZH_LOCALE_PATH = path.join(
  REPO_ROOT,
  "client",
  "locales",
  "swarm.zh-CN.json",
);

const EN_LOCALE = JSON.parse(fs.readFileSync(EN_LOCALE_PATH, "utf8")) as Record<
  string,
  unknown
>;
const ZH_LOCALE = JSON.parse(fs.readFileSync(ZH_LOCALE_PATH, "utf8")) as Record<
  string,
  unknown
>;

function resolveLocaleValue(
  resource: Record<string, unknown>,
  key: string,
): string | null {
  let cursor: unknown = resource;
  for (const part of key.split(".")) {
    if (!cursor || typeof cursor !== "object") return null;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return typeof cursor === "string" ? cursor : null;
}

function makeTranslator(
  resource: Record<string, unknown> = EN_LOCALE,
): (key: string, params?: Record<string, string | number>) => string {
  return (key, params) => {
    const raw = resolveLocaleValue(resource, key);
    if (raw === null) return key;
    if (!params) return raw;
    return raw.replace(/\{\{(\w+)\}\}/g, (_, token: string) =>
      token in params ? String(params[token]) : `{{${token}}}`,
    );
  };
}

// ---------------------------------------------------------------------------
// Minimal deterministic React + RN virtual-tree harness for Node tests
// ---------------------------------------------------------------------------

interface VNode {
  readonly type: string | ((props: Record<string, unknown>) => unknown);
  readonly props: Record<string, unknown>;
  readonly children: readonly VChild[];
}

type VChild = VNode | string | number | boolean | null | undefined;

interface HookRuntimeState {
  hookIndex: number;
  hooks: unknown[];
  pendingEffects: Array<{
    index: number;
    deps: readonly unknown[] | undefined;
    create: () => void | (() => void);
  }>;
  effectCleanups: Map<number, (() => void) | undefined>;
  effectDeps: Map<number, readonly unknown[] | undefined>;
  onStateUpdate: (() => void) | null;
}

const activeRuntime: HookRuntimeState = {
  hookIndex: 0,
  hooks: [],
  pendingEffects: [],
  effectCleanups: new Map(),
  effectDeps: new Map(),
  onStateUpdate: null,
};

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function normalizeChildren(raw: unknown): VChild[] {
  if (raw === undefined || raw === null || typeof raw === "boolean") return [];
  if (Array.isArray(raw)) {
    const out: VChild[] = [];
    for (const item of raw) {
      out.push(...normalizeChildren(item));
    }
    return out;
  }
  return [raw as VChild];
}

function createVNode(
  type: VNode["type"],
  props: Record<string, unknown> | null,
  ...extraChildren: unknown[]
): VNode {
  const safeProps = props ? { ...props } : {};
  const children =
    extraChildren.length > 0
      ? normalizeChildren(extraChildren)
      : normalizeChildren(safeProps.children);
  return {
    type,
    props: safeProps,
    children,
  };
}

const TEST_HOOK_SHIMS = {
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
    const idx = activeRuntime.hookIndex++;
    if (!(idx in activeRuntime.hooks)) {
      activeRuntime.hooks[idx] =
        typeof initial === "function" ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      const prev = activeRuntime.hooks[idx] as T;
      const value =
        typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      if (!Object.is(prev, value)) {
        activeRuntime.hooks[idx] = value;
        activeRuntime.onStateUpdate?.();
      }
    };
    return [activeRuntime.hooks[idx] as T, setState];
  },
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
    const idx = activeRuntime.hookIndex++;
    const existing = activeRuntime.hooks[idx] as
      | { value: T; deps: readonly unknown[] | undefined }
      | undefined;
    if (!existing || depsChanged(existing.deps, deps)) {
      const value = factory();
      activeRuntime.hooks[idx] = { value, deps };
      return value;
    }
    return existing.value;
  },
  useCallback<T extends (...args: never[]) => unknown>(
    fn: T,
    deps?: readonly unknown[],
  ): T {
    return TEST_HOOK_SHIMS.useMemo(() => fn, deps);
  },
  useRef<T>(initial: T): { current: T } {
    const idx = activeRuntime.hookIndex++;
    if (!(idx in activeRuntime.hooks)) {
      activeRuntime.hooks[idx] = { current: initial };
    }
    return activeRuntime.hooks[idx] as { current: T };
  },
  useEffect(
    create: () => void | (() => void),
    deps?: readonly unknown[],
  ): void {
    const idx = activeRuntime.hookIndex++;
    activeRuntime.pendingEffects.push({ index: idx, deps, create });
  },
};

function installBoardTestModuleHooks(): void {
  const globalBag = globalThis as Record<string, unknown>;
  globalBag.__SWARM_MSG_BOARD_TEST_REACT__ = {
    ...TEST_HOOK_SHIMS,
    Fragment: "Fragment",
    createElement: createVNode,
  };
  globalBag.__SWARM_MSG_BOARD_TEST_TRANSLATE__ = makeTranslator(EN_LOCALE);

  const virtualPrefix = "swarm-board-test-stub:";
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === "react" ||
        specifier === "react/jsx-runtime" ||
        specifier === "react-native" ||
        specifier === "@getpaseo/plugin/client" ||
        specifier === "@getpaseo/plugin/client/ui"
      ) {
        return {
          url: `${virtualPrefix}${specifier}`,
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === `${virtualPrefix}react`) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            const R = globalThis.__SWARM_MSG_BOARD_TEST_REACT__;
            export const useState = (...a) => R.useState(...a);
            export const useMemo = (...a) => R.useMemo(...a);
            export const useCallback = (...a) => R.useCallback(...a);
            export const useRef = (...a) => R.useRef(...a);
            export const useEffect = (...a) => R.useEffect(...a);
            export const Fragment = R.Fragment;
            export const createElement = (...a) => R.createElement(...a);
            export default R;
          `,
        };
      }
      if (url === `${virtualPrefix}react/jsx-runtime`) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            const R = globalThis.__SWARM_MSG_BOARD_TEST_REACT__;
            export const Fragment = R.Fragment;
            export function jsx(type, props) { return R.createElement(type, props); }
            export function jsxs(type, props) { return R.createElement(type, props); }
          `,
        };
      }
      if (url === `${virtualPrefix}react-native`) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            export const View = "View";
            export const Text = "Text";
            export const Pressable = "Pressable";
            export const StyleSheet = { create: (s) => s };
          `,
        };
      }
      if (url === `${virtualPrefix}@getpaseo/plugin/client`) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            export function defineTranslations(x) { return x; }
            export function useTranslation() {
              return { locale: "en", t: globalThis.__SWARM_MSG_BOARD_TEST_TRANSLATE__ };
            }
          `,
        };
      }
      if (url === `${virtualPrefix}@getpaseo/plugin/client/ui`) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            export const Icon = "Icon";
            export const ScrollView = "ScrollView";
            export const TextInput = "TextInput";
          `,
        };
      }
      if (url.endsWith(".json")) {
        const filePath = fileURLToPath(url);
        return {
          format: "json",
          shortCircuit: true,
          source: fs.readFileSync(filePath, "utf8"),
        };
      }
      if (url.endsWith(".tsx")) {
        const filePath = fileURLToPath(url);
        const rawSource = fs.readFileSync(filePath, "utf8");
        const transpiled = ts.transpileModule(rawSource, {
          fileName: filePath,
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            jsx: ts.JsxEmit.ReactJSX,
          },
        });
        return {
          format: "module",
          shortCircuit: true,
          source: transpiled.outputText,
        };
      }
      return nextLoad(url, context);
    },
  });
}

installBoardTestModuleHooks();

interface LoadedBoardModule {
  SwarmMessageBoard: (props: SwarmMessageBoardProps) => VNode;
  SWARM_MESSAGE_HIGHLIGHT_DURATION_MS: number;
  INITIAL_BOARD_MESSAGE_HIGHLIGHT_STATE: BoardMessageHighlightState;
  triggerBoardMessageHighlight: (
    prev: BoardMessageHighlightState,
    messageId: string,
  ) => BoardMessageHighlightState;
  clearBoardMessageHighlightIfMatching: (
    prev: BoardMessageHighlightState,
    nonce: number,
  ) => BoardMessageHighlightState;
  countActiveBoardMessageFilters: (
    filter: BoardMessageFilter | null | undefined,
  ) => number;
}

const boardModule = (await import(
  pathToFileURL(BOARD_TSX_PATH).href
)) as unknown as LoadedBoardModule;

interface MountBoardOptions {
  readonly measureListLayout?: (
    relativeToNode: unknown,
    onSuccess: (x: number, y: number, width: number, height: number) => void,
    onFail?: () => void,
  ) => void;
  readonly measureCardLayout?: (
    messageId: string,
    relativeToNode: unknown,
    onSuccess: (x: number, y: number, width: number, height: number) => void,
    onFail?: () => void,
  ) => void;
}

interface MountedBoard {
  getTree(): VNode;
  rerender(nextProps: Partial<SwarmMessageBoardProps>): VNode;
  unmount(): void;
  scrollCalls: Array<{ y: number; animated?: boolean }>;
  boardRootHostNode: Record<string, unknown>;
  listContainerHostNode: Record<string, unknown>;
  findByTestId(testID: string): VNode | null;
  findAllByTestIdPrefix(prefix: string): VNode[];
  collectText(node?: VChild): string;
}

function mountBoard(
  initialProps: SwarmMessageBoardProps,
  options?: MountBoardOptions,
): MountedBoard {
  let currentProps = { ...initialProps };
  let latestTree: VNode | null = null;
  const scrollCalls: Array<{ y: number; animated?: boolean }> = [];
  const fakeScrollRef = {
    scrollTo(opts: { y: number; animated?: boolean }) {
      scrollCalls.push(opts);
    },
  };
  const boardRootHostNode: Record<string, unknown> = {
    kind: "board-root",
  };
  const listContainerHostNode: Record<string, unknown> = {
    kind: "list-container",
    ...(options?.measureListLayout
      ? { measureLayout: options.measureListLayout }
      : {}),
  };
  const cardHostNodes = new Map<string, Record<string, unknown>>();

  activeRuntime.hooks = [];
  activeRuntime.effectCleanups = new Map();
  activeRuntime.effectDeps = new Map();
  activeRuntime.pendingEffects = [];

  let isRendering = false;
  let dirty = false;

  const attachHostRefs = (node: VChild) => {
    if (!node || typeof node !== "object") return;
    if (
      node.type === "ScrollView" &&
      node.props.ref &&
      typeof node.props.ref === "object"
    ) {
      (node.props.ref as { current: unknown }).current = fakeScrollRef;
    } else if (options) {
      const testID =
        typeof node.props.testID === "string" ? node.props.testID : null;
      if (
        (testID === "swarm-message-board" ||
          testID === "swarm-message-board-scroll-content") &&
        node.type === "View" &&
        node.props.ref &&
        typeof node.props.ref === "object"
      ) {
        (node.props.ref as { current: unknown }).current = boardRootHostNode;
      } else if (
        testID === "swarm-message-board-list" &&
        node.props.ref &&
        typeof node.props.ref === "object"
      ) {
        (node.props.ref as { current: unknown }).current =
          listContainerHostNode;
      } else if (
        testID &&
        testID.startsWith("board-message-card-") &&
        typeof node.props.ref === "function"
      ) {
        const messageId = testID.slice("board-message-card-".length);
        let cardHost = cardHostNodes.get(messageId);
        if (!cardHost) {
          cardHost = {
            kind: "message-card",
            messageId,
            ...(options.measureCardLayout
              ? {
                  measureLayout: (
                    relativeToNode: unknown,
                    onSuccess: (
                      x: number,
                      y: number,
                      width: number,
                      height: number,
                    ) => void,
                    onFail?: () => void,
                  ) =>
                    options.measureCardLayout!(
                      messageId,
                      relativeToNode,
                      onSuccess,
                      onFail,
                    ),
                }
              : {}),
          };
          cardHostNodes.set(messageId, cardHost);
        }
        (node.props.ref as (instance: unknown) => void)(cardHost);
      }
    }
    for (const child of node.children) {
      attachHostRefs(child);
    }
  };

  const renderCycle = (): VNode => {
    isRendering = true;
    try {
      do {
        dirty = false;
        activeRuntime.hookIndex = 0;
        activeRuntime.pendingEffects = [];
        latestTree = boardModule.SwarmMessageBoard(currentProps);
        attachHostRefs(latestTree);

        const effects = activeRuntime.pendingEffects;
        activeRuntime.pendingEffects = [];
        for (const eff of effects) {
          const prevDeps = activeRuntime.effectDeps.get(eff.index);
          if (depsChanged(prevDeps, eff.deps)) {
            const prevCleanup = activeRuntime.effectCleanups.get(eff.index);
            if (prevCleanup) prevCleanup();
            activeRuntime.effectDeps.set(eff.index, eff.deps);
            const cleanup = eff.create();
            activeRuntime.effectCleanups.set(
              eff.index,
              typeof cleanup === "function" ? cleanup : undefined,
            );
          }
        }
      } while (dirty);
    } finally {
      isRendering = false;
    }
    return latestTree!;
  };

  activeRuntime.onStateUpdate = () => {
    if (isRendering) {
      dirty = true;
    } else {
      renderCycle();
    }
  };

  renderCycle();

  const walk = (node: VChild, visit: (v: VNode) => void) => {
    if (!node || typeof node !== "object") return;
    visit(node);
    for (const child of node.children) {
      walk(child, visit);
    }
  };

  const collectText = (node: VChild = latestTree): string => {
    if (node === null || node === undefined || typeof node === "boolean") {
      return "";
    }
    if (typeof node === "string" || typeof node === "number") {
      return String(node);
    }
    return node.children
      .map((c) => collectText(c))
      .filter((chunk) => chunk.length > 0)
      .join(" ");
  };

  return {
    getTree: () => latestTree!,
    rerender(nextProps) {
      currentProps = { ...currentProps, ...nextProps };
      return renderCycle();
    },
    unmount() {
      for (const cleanup of activeRuntime.effectCleanups.values()) {
        if (cleanup) cleanup();
      }
      activeRuntime.effectCleanups.clear();
      activeRuntime.effectDeps.clear();
      activeRuntime.onStateUpdate = null;
    },
    scrollCalls,
    boardRootHostNode,
    listContainerHostNode,
    findByTestId(testID) {
      let found: VNode | null = null;
      walk(latestTree, (v) => {
        if (!found && v.props.testID === testID) {
          found = v;
        }
      });
      return found;
    },
    findAllByTestIdPrefix(prefix) {
      const results: VNode[] = [];
      walk(latestTree, (v) => {
        if (
          typeof v.props.testID === "string" &&
          v.props.testID.startsWith(prefix)
        ) {
          results.push(v);
        }
      });
      return results;
    },
    collectText,
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TEST_THEME = {
  mode: "dark",
  colors: {
    accent: "#3b82f6",
    accentForeground: "#ffffff",
    border: "#2e3440",
    foreground: "#e5e9f0",
    foregroundMuted: "#9aa5b1",
    statusDanger: "#ef4444",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    surface0: "#0f172a",
    surface1: "#1e293b",
    surface2: "#334155",
  },
} as unknown as SwarmMessageBoardProps["theme"];

const FIXED_TIME_MS = new Date(2026, 5, 1, 14, 5, 0).getTime();

function makeTask(
  taskId: string,
  overrides: Partial<WorkspaceSwarmTaskSummary> = {},
): WorkspaceSwarmTaskSummary {
  return {
    taskId,
    parentTaskId: null,
    roleId: "frontend",
    title: `Task ${taskId}`,
    status: "in_progress",
    ownerAgentId: "agent-a",
    ownerRoleId: "frontend",
    dependsOn: [],
    isolation: "inherit",
    workspaceId: null,
    branchName: null,
    allowLeadSpawn: false,
    waitingOn: null,
    integrationStatus: "none",
    updatedAtMs: FIXED_TIME_MS,
    version: 1,
    ...overrides,
  };
}

const TEST_POOL: SwarmPoolProjection = {
  poolProjectionVersion: 1,
  poolVersion: 1,
  desiredByRole: { backend: 2, qa: 1 },
  workerSummaries: [],
  queueSummary: {
    ready: 0,
    waitingDependency: 0,
    waitingResource: 0,
    waitingRoleCapacity: 0,
    waitingApproval: 0,
    pendingProposals: 0,
  },
};

type Seat = readonly [
  agentId: string,
  roleId: string,
  status: SwarmTaskParticipantSummary["status"],
];

function makeSharedTask(
  taskId: string,
  seats: readonly Seat[],
  overrides: Partial<WorkspaceSwarmTaskSummary> = {},
): WorkspaceSwarmTaskSummary {
  return makeTask(taskId, {
    ownerAgentId: null,
    ownerRoleId: null,
    claimMode: "collaborative",
    settlement: "all",
    maxParticipants: 3,
    participants: seats.map(([agentId, roleId, status], index) => ({
      claimId: `claim-${index + 1}`,
      slotId: `slot-${index + 1}`,
      workerId: `worker-${agentId}`,
      agentId,
      roleId,
      status,
      updatedAtMs: FIXED_TIME_MS,
    })),
    participantCount: seats.length,
    submittedCount: seats.filter(([, , status]) => status === "submitted").length,
    ...overrides,
  });
}

function makeMessage(
  overrides: Partial<WorkspaceSwarmMessageSummary> & { messageId: string },
): WorkspaceSwarmMessageSummary {
  return {
    kind: "finding",
    fromAgentId: "agent-cmd",
    fromRoleId: "commander",
    toAgentId: null,
    toRoleId: null,
    toTaskId: null,
    taskId: null,
    body: "Default message body",
    createdAtMs: FIXED_TIME_MS,
    ...overrides,
  };
}

function makeRoute(
  overrides: Partial<SwarmDashboardMessageRoute> & {
    messageId: string;
    revision: number;
  },
): SwarmDashboardMessageRoute {
  return {
    toAgentIds: [],
    audience: "direct",
    recipientCount: 0,
    recipientsTruncated: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SwarmMessageBoard static and boundary audits", () => {
  it("contains zero HTML JSX tags, zero SVG/CSS/DOM globals, zero setInterval, and zero em-dashes", () => {
    const source = fs.readFileSync(BOARD_TSX_PATH, "utf8");
    const testSource = fs.readFileSync(TEST_TS_PATH, "utf8");

    // Zero em-dash (\u2014) in component and test files
    assert.equal(
      source.includes("\u2014"),
      false,
      "client/swarm-message-board.tsx must not contain em-dash",
    );
    assert.equal(
      testSource.includes("\u2014"),
      false,
      "client/__tests__/swarm-message-board.test.ts must not contain em-dash",
    );

    // Zero setInterval
    assert.doesNotMatch(source, /\bsetInterval\b/);

    // Zero CSS / SVG / DOM globals (property access on document/window)
    assert.doesNotMatch(source, /\bclassName\b/);
    assert.doesNotMatch(source, /\bdocument\.[a-zA-Z_$]/);
    assert.doesNotMatch(source, /\bwindow\.[a-zA-Z_$]/);
    assert.doesNotMatch(source, /<svg\b/i);

    // AST check for zero lowercase HTML JSX tags
    const sf = ts.createSourceFile(
      BOARD_TSX_PATH,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const lowercaseTags: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        ts.isIdentifier(node.tagName)
      ) {
        const name = node.tagName.text;
        if (name[0] && name[0] === name[0].toLowerCase()) {
          lowercaseTags.push(name);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    assert.deepEqual(lowercaseTags, []);
  });

  it("references only existing translation keys present in both swarm.en.json and swarm.zh-CN.json", () => {
    const source = fs.readFileSync(BOARD_TSX_PATH, "utf8");
    const keyMatches = [
      ...source.matchAll(
        /(?:translate\(\s*|:\s*)"((?:board|dashboard|collaboration|events|members|overview|panel|pool)\.[a-zA-Z0-9_.]+)"/g,
      ),
    ];
    assert.ok(keyMatches.length >= 20, "expected translation keys in source");
    for (const match of keyMatches) {
      const key = match[1]!;
      assert.notEqual(
        resolveLocaleValue(EN_LOCALE, key),
        null,
        `Missing EN locale key: ${key}`,
      );
      assert.notEqual(
        resolveLocaleValue(ZH_LOCALE, key),
        null,
        `Missing ZH locale key: ${key}`,
      );
    }
  });
});

describe("SwarmMessageBoard pure highlight and filter helpers", () => {
  it("increments nonce on repeated triggers and clears only matching nonce", () => {
    const h1 = boardModule.triggerBoardMessageHighlight(
      boardModule.INITIAL_BOARD_MESSAGE_HIGHLIGHT_STATE,
      "message-10",
    );
    assert.deepEqual(h1, { messageId: "message-10", nonce: 1 });

    const h2 = boardModule.triggerBoardMessageHighlight(h1, "message-10");
    assert.deepEqual(h2, { messageId: "message-10", nonce: 2 });

    // Stale timer with nonce=1 must NOT clear nonce=2
    const stillH2 = boardModule.clearBoardMessageHighlightIfMatching(h2, 1);
    assert.deepEqual(stillH2, h2);

    const cleared = boardModule.clearBoardMessageHighlightIfMatching(h2, 2);
    assert.deepEqual(cleared, { messageId: null, nonce: 2 });
  });

  it("counts active board message filters accurately", () => {
    assert.equal(boardModule.countActiveBoardMessageFilters(null), 0);
    assert.equal(
      boardModule.countActiveBoardMessageFilters({
        query: "   ",
        kind: "all",
        scope: "all",
      }),
      0,
    );
    assert.equal(
      boardModule.countActiveBoardMessageFilters({
        query: "sync",
        kind: "blocker",
        scope: "direct",
        taskId: "t-1",
        focusMemberId: "agent-a",
      }),
      5,
    );
    // However many participants are selected, they form one filter.
    assert.equal(
      boardModule.countActiveBoardMessageFilters({
        kind: "blocker",
        participantAgentIds: ["agent-a", "agent-b"],
      }),
      2,
    );
    assert.equal(
      boardModule.countActiveBoardMessageFilters({ participantAgentIds: [] }),
      0,
    );
  });
});

describe("SwarmMessageBoard rendering and interactions", () => {
  it("renders sender with disambiguator, +N expandable recipients, server truncation note, #N/fallback ID, HH:mm, and distinct source vs target task pills", () => {
    const jumpedTasks: string[] = [];
    const jumpedContracts: Array<{ key: string; version: number | null | undefined }> = [];

    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-12",
        kind: "contract",
        fromAgentId: "agent-cmd",
        fromRoleId: "commander",
        taskId: "t-src",
        toTaskId: "t-dst",
        body: "Published shared API contract for all reviewers.",
      }),
      makeMessage({
        messageId: "custom-opaque-message-id-9999",
        kind: "finding",
        fromAgentId: "agent-a",
        fromRoleId: "frontend",
        body: "Fallback ID card without numeric revision.",
      }),
    ];

    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({
        messageId: "message-12",
        revision: 12,
        toAgentIds: ["agent-a", "agent-b", "agent-c", "agent-d"],
        audience: "direct",
        recipientCount: 7,
        recipientsTruncated: true,
        contractKey: "api.v2",
        contractVersion: 3,
      }),
    ];

    const displayMap = new Map([
      [
        "agent-cmd",
        { label: "Commander", disambiguator: "#cmd1", fullLabel: "Commander · #cmd1" },
      ],
      [
        "agent-a",
        { label: "Worker", disambiguator: "#aaaa", fullLabel: "Worker · #aaaa" },
      ],
      [
        "agent-b",
        { label: "Worker", disambiguator: "#bbbb", fullLabel: "Worker · #bbbb" },
      ],
      [
        "agent-c",
        { label: "Backend", disambiguator: null, fullLabel: "Backend" },
      ],
      [
        "agent-d",
        { label: "QA", disambiguator: null, fullLabel: "QA" },
      ],
    ]);

    const mounted = mountBoard({
      messages,
      messageRoutes: routes,
      tasks: [makeTask("t-src"), makeTask("t-dst")],
      agentDisplayMap: displayMap,
      onJumpToTask: (id) => jumpedTasks.push(id),
      onJumpToContract: (key, version) => jumpedContracts.push({ key, version }),
      theme: TEST_THEME,
    });

    try {
      // #12 number, HH:mm time, and safe short ID fallback on non-numeric message
      assert.equal(
        mounted.collectText(mounted.findByTestId("board-message-number-message-12")),
        "#12",
      );
      assert.equal(
        mounted.collectText(mounted.findByTestId("board-message-time-message-12")),
        "14:05",
      );
      const fallbackNum = mounted.collectText(
        mounted.findByTestId(
          "board-message-number-custom-opaque-message-id-9999",
        ),
      );
      assert.ok(fallbackNum.includes("…"), `expected short ID, got ${fallbackNum}`);

      // Sender disambiguator is rendered
      const fromText = mounted.collectText(
        mounted.findByTestId("board-participant-from-agent-cmd"),
      );
      assert.ok(fromText.includes("Commander"));
      assert.ok(fromText.includes("#cmd1"));

      // Collapsed to 2 visible recipients + +5 overflow badge (7 total - 2 visible)
      assert.ok(mounted.findByTestId("board-participant-to-message-12-agent-a"));
      assert.ok(mounted.findByTestId("board-participant-to-message-12-agent-b"));
      assert.equal(
        mounted.findByTestId("board-participant-to-message-12-agent-c"),
        null,
      );
      const expandBtn = mounted.findByTestId("board-recipients-expand-message-12");
      assert.ok(expandBtn);
      assert.equal(mounted.collectText(expandBtn), "+5");

      // Server truncation note (+3 more recipients not shown: 7 total - 4 present)
      const truncNote = mounted.findByTestId(
        "board-recipients-truncated-message-12",
      );
      assert.ok(truncNote);
      assert.ok(mounted.collectText(truncNote).includes("+3"));

      // Click +5 to expand all local recipients
      (expandBtn.props.onPress as () => void)();
      assert.ok(mounted.findByTestId("board-participant-to-message-12-agent-c"));
      assert.ok(mounted.findByTestId("board-participant-to-message-12-agent-d"));
      const collapseBtn = mounted.findByTestId(
        "board-recipients-collapse-message-12",
      );
      assert.ok(collapseBtn);
      (collapseBtn.props.onPress as () => void)();
      assert.equal(
        mounted.findByTestId("board-participant-to-message-12-agent-c"),
        null,
      );

      // Distinct source vs target task pills and contract pill
      const srcPill = mounted.findByTestId("board-source-task-message-12-t-src");
      const dstPill = mounted.findByTestId("board-target-task-message-12-t-dst");
      assert.ok(srcPill);
      assert.ok(dstPill);
      assert.equal(mounted.collectText(srcPill), "Task t-src");
      assert.equal(mounted.collectText(dstPill), "To task t-dst");

      (srcPill.props.onPress as () => void)();
      (dstPill.props.onPress as () => void)();
      assert.deepEqual(jumpedTasks, ["t-src", "t-dst"]);

      const contractPill = mounted.findByTestId(
        "board-contract-message-12-api.v2",
      );
      assert.ok(contractPill);
      assert.equal(mounted.collectText(contractPill), "api.v2 v3");
      (contractPill.props.onPress as () => void)();
      assert.deepEqual(jumpedContracts, [{ key: "api.v2", version: 3 }]);
    } finally {
      mounted.unmount();
    }
  });

  it("supports literal search, kind and scope filters, over-128 char hint, focus banner, and reset", () => {
    let focusCleared = false;
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-1",
        kind: "finding",
        fromAgentId: "agent-cmd",
        body: "Global kickoff notice for all hands [v1.*]",
      }),
      makeMessage({
        messageId: "message-2",
        kind: "blocker",
        fromAgentId: "agent-a",
        toAgentId: "agent-b",
        body: "Blocked on schema migration",
      }),
      makeMessage({
        messageId: "message-3",
        kind: "evidence",
        fromAgentId: "agent-b",
        taskId: "t-1",
        body: "Tests green 21/21",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({
        messageId: "message-1",
        revision: 1,
        toAgentIds: [],
        audience: "announcement",
        recipientCount: 0,
      }),
      makeRoute({
        messageId: "message-2",
        revision: 2,
        toAgentIds: ["agent-b"],
        audience: "direct",
        recipientCount: 1,
      }),
      makeRoute({
        messageId: "message-3",
        revision: 3,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
      }),
    ];

    const mounted = mountBoard({
      messages,
      messageRoutes: routes,
      focusMemberId: "agent-b",
      onClearFocusMember: () => {
        focusCleared = true;
      },
      theme: TEST_THEME,
    });

    try {
      // Focus banner active -> only message-2 and message-3 involve agent-b
      assert.ok(mounted.findByTestId("swarm-message-board-focus-banner"));
      assert.equal(
        mounted.findAllByTestIdPrefix("board-message-card-").length,
        2,
      );

      // Clear focus
      const clearFocusBtn = mounted.findByTestId(
        "swarm-message-board-clear-focus",
      );
      assert.ok(clearFocusBtn);
      (clearFocusBtn.props.onPress as () => void)();
      assert.equal(focusCleared, true);
      mounted.rerender({ focusMemberId: null });
      assert.equal(
        mounted.findAllByTestIdPrefix("board-message-card-").length,
        3,
      );

      // Literal regex metacharacters search matches message-1 without compiling RegExp
      const searchInput = mounted.findByTestId("swarm-message-board-search-input");
      assert.ok(searchInput);
      (searchInput.props.onChangeText as (t: string) => void)("[v1.*]");
      assert.equal(
        mounted.findAllByTestIdPrefix("board-message-card-").length,
        1,
      );
      assert.ok(mounted.findByTestId("board-message-card-message-1"));

      // Over 128 chars shows truncation hint and empty filtered state
      (searchInput.props.onChangeText as (t: string) => void)("x".repeat(140));
      assert.ok(mounted.findByTestId("swarm-message-board-search-truncated"));
      assert.ok(mounted.findByTestId("swarm-message-board-empty-filtered"));

      // Reset filters restores all 3
      const resetBtn = mounted.findByTestId("swarm-message-board-reset-filters");
      assert.ok(resetBtn);
      (resetBtn.props.onPress as () => void)();
      assert.equal(
        mounted.findAllByTestIdPrefix("board-message-card-").length,
        3,
      );

      // Kind filter: blocker
      const blockerPill = mounted.findByTestId("board-filter-kind-blocker");
      assert.ok(blockerPill);
      (blockerPill.props.onPress as () => void)();
      assert.equal(
        mounted.findAllByTestIdPrefix("board-message-card-").length,
        1,
      );
      assert.ok(mounted.findByTestId("board-message-card-message-2"));

      // Reset then Scope filter: announcement
      (
        mounted.findByTestId("swarm-message-board-reset-filters")!.props
          .onPress as () => void
      )();
      const announcementPill = mounted.findByTestId(
        "board-filter-scope-announcement",
      );
      assert.ok(announcementPill);
      (announcementPill.props.onPress as () => void)();
      assert.equal(
        mounted.findAllByTestIdPrefix("board-message-card-").length,
        1,
      );
      assert.ok(mounted.findByTestId("board-announcement-badge-message-1"));
    } finally {
      mounted.unmount();
    }
  });

  it("hides private placeholder markers completely and never matches them via search", () => {
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-5",
        body: "[REDACTED]",
      }),
      makeMessage({
        messageId: "message-6",
        body: "[PRIVATE]",
      }),
    ];

    const mounted = mountBoard({
      messages,
      messageRoutes: [
        makeRoute({ messageId: "message-5", revision: 5, audience: "direct" }),
        makeRoute({ messageId: "message-6", revision: 6, audience: "direct" }),
      ],
      theme: TEST_THEME,
    });

    try {
      const fullText = mounted.collectText();
      assert.equal(fullText.includes("[REDACTED]"), false);
      assert.equal(fullText.includes("[PRIVATE]"), false);
      assert.ok(mounted.findByTestId("board-message-private-message-5"));
      assert.ok(mounted.findByTestId("board-message-private-message-6"));
      assert.ok(
        fullText.includes(
          "Private or redacted message content is hidden in the dashboard.",
        ),
      );

      // Searching for REDACTED returns 0 matches
      const searchInput = mounted.findByTestId("swarm-message-board-search-input");
      (searchInput!.props.onChangeText as (t: string) => void)("REDACTED");
      assert.ok(mounted.findByTestId("swarm-message-board-empty-filtered"));
    } finally {
      mounted.unmount();
    }
  });

  it("handles #N reference jumps (visible with highlight & scroll, unfiltered + restore, out-of-window with activity clue, invalid) and inline task refs", () => {
    const jumpedTasks: string[] = [];
    const activityClues: unknown[] = [];

    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const activeTimers = new Map<number, { fn: () => void; ms: number }>();
    let nextTimerId = 1;

    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = nextTimerId++;
      activeTimers.set(id, { fn, ms: ms ?? 0 });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      activeTimers.delete(id as unknown as number);
    }) as typeof clearTimeout;

    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-10",
        kind: "finding",
        fromAgentId: "agent-a",
        body: "See #20 and #99 and check task:t-2 for details.",
      }),
      makeMessage({
        messageId: "message-20",
        kind: "blocker",
        fromAgentId: "agent-b",
        body: "Target blocker card referenced by #10.",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({ messageId: "message-10", revision: 10, audience: "scoped" }),
      makeRoute({ messageId: "message-20", revision: 20, audience: "scoped" }),
    ];
    const events: SwarmEvent[] = [
      {
        seq: 42,
        revision: 99,
        kind: "message_posted",
        atMs: FIXED_TIME_MS,
        messageId: "message-99",
        actorAgentId: "agent-a",
        summary: "Earlier out-of-window post",
      },
    ];

    const mounted = mountBoard({
      messages,
      messageRoutes: routes,
      tasks: [makeTask("t-2")],
      events,
      onJumpToTask: (id) => jumpedTasks.push(id),
      onJumpToActivityEvent: (clue) => activityClues.push(clue),
      theme: TEST_THEME,
    });

    try {
      // Simulate layout measurements for list and cards
      const list = mounted.findByTestId("swarm-message-board-list")!;
      (list.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y: 120 } },
      });
      const card20 = mounted.findByTestId("board-message-card-message-20")!;
      (card20.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y: 240 } },
      });

      // 1. Inline task:t-2 reference click
      const taskRef = mounted.findByTestId("board-ref-task-message-10-t-2");
      assert.ok(taskRef);
      (taskRef.props.onPress as () => void)();
      assert.deepEqual(jumpedTasks, ["t-2"]);

      // 2. Visible #20 jump -> scrolls to 120 + 240 - 16 = 344 and highlights card-20
      const ref20 = mounted.findByTestId("board-ref-message-message-10-20");
      assert.ok(ref20);
      (ref20.props.onPress as () => void)();
      assert.equal(mounted.scrollCalls.length, 1);
      assert.equal(mounted.scrollCalls[0]!.y, 344);
      const highlightedStyles = mounted.findByTestId(
        "board-message-card-message-20",
      )!.props.style as unknown[];
      assert.ok(
        highlightedStyles.some(
          (s) =>
            s &&
            typeof s === "object" &&
            (s as Record<string, unknown>).borderColor === TEST_THEME.colors.accent,
        ),
        "target card should receive highlight borderColor",
      );

      // Fire 2400ms auto-clear timer -> highlight clears
      const highlightEntry = [...activeTimers.entries()].find(
        ([, t]) => t.ms === boardModule.SWARM_MESSAGE_HIGHLIGHT_DURATION_MS,
      );
      assert.ok(highlightEntry, "expected 2400ms highlight auto-clear timer");
      activeTimers.delete(highlightEntry[0]);
      highlightEntry[1].fn();
      const postClearStyles = mounted.findByTestId(
        "board-message-card-message-20",
      )!.props.style as unknown[];
      assert.equal(
        postClearStyles.some(
          (s) =>
            s &&
            typeof s === "object" &&
            (s as Record<string, unknown>).borderColor === TEST_THEME.colors.accent,
        ),
        false,
      );

      // 3. Unfiltered jump: filter to finding (hides blocker #20), then click #20 inside #10
      (
        mounted.findByTestId("board-filter-kind-finding")!.props
          .onPress as () => void
      )();
      assert.equal(mounted.findByTestId("board-message-card-message-20"), null);

      (
        mounted.findByTestId("board-ref-message-message-10-20")!.props
          .onPress as () => void
      )();
      assert.ok(mounted.findByTestId("board-message-card-message-20"));
      assert.ok(
        mounted.findByTestId("swarm-message-board-jump-unfiltered-banner"),
      );

      // Restore previous filter -> #20 is filtered out again
      const restoreBtn = mounted.findByTestId(
        "swarm-message-board-restore-filters",
      );
      assert.ok(restoreBtn);
      (restoreBtn.props.onPress as () => void)();
      assert.equal(mounted.findByTestId("board-message-card-message-20"), null);
      assert.equal(
        mounted.findByTestId("swarm-message-board-jump-unfiltered-banner"),
        null,
      );

      // 4. Out-of-window jump (#99) -> shows out-of-window banner with activity clue #42
      const ref99 = mounted.findByTestId("board-ref-message-message-10-99");
      assert.ok(ref99);
      (ref99.props.onPress as () => void)();
      assert.ok(
        mounted.findByTestId("swarm-message-board-jump-out-of-window-banner"),
      );
      const openActivityBtn = mounted.findByTestId(
        "swarm-message-board-open-activity-clue",
      );
      assert.ok(openActivityBtn);
      assert.ok(mounted.collectText(openActivityBtn).includes("#42"));
      (openActivityBtn.props.onPress as () => void)();
      assert.equal(activityClues.length, 1);
      assert.equal(
        (activityClues[0] as { seq: number }).seq,
        42,
      );

      // 5. Invalid jumpRequest renders graceful banner without crashing
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 0, nonce: 1 },
      });
      assert.ok(mounted.findByTestId("swarm-message-board-jump-invalid-banner"));
    } finally {
      mounted.unmount();
      // Unmount must clean up all pending timers (zero leaked timers)
      assert.equal(activeTimers.size, 0, "unmount must clear all timers");
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it("enforces navigable gate on participant clicks, shows degraded/legacy banners, handles emptyRun/revoked/hasMoreOlder, and resets on scopeKey change", () => {
    const openedAgents: string[] = [];
    const activityClicks: unknown[] = [];

    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-1",
        fromAgentId: "agent-nav",
        toAgentId: "agent-closed",
        body: "Sensitive coordination update",
      }),
    ];

    const mounted = mountBoard({
      messages,
      messageRoutes: null,
      isLegacyServer: true,
      hasMoreOlder: true,
      scopeKey: "scope-1",
      navigableByAgentId: new Map([
        ["agent-nav", true],
        ["agent-closed", false],
      ]),
      onOpenAgent: (id) => openedAgents.push(id),
      onJumpToActivityEvent: (clue) => activityClicks.push(clue),
      theme: TEST_THEME,
    });

    try {
      // Legacy banner shown
      assert.ok(mounted.findByTestId("swarm-message-board-legacy-banner"));

      // Navigable participant opens agent
      const navChip = mounted.findByTestId("board-participant-from-agent-nav");
      assert.ok(navChip);
      (navChip.props.onPress as () => void)();
      assert.deepEqual(openedAgents, ["agent-nav"]);

      // Non-navigable participant does NOT call onOpenAgent; filters by participant instead
      const closedChip = mounted.findByTestId(
        "board-participant-to-message-1-agent-closed",
      );
      assert.ok(closedChip);
      (closedChip.props.onPress as () => void)();
      assert.deepEqual(openedAgents, ["agent-nav"]);
      assert.ok(mounted.findByTestId("board-active-chip-participant"));

      // Bottom older-events CTA calls onJumpToActivityEvent(null)
      const olderBtn = mounted.findByTestId("swarm-message-board-load-older");
      assert.ok(olderBtn);
      (olderBtn.props.onPress as () => void)();
      assert.deepEqual(activityClicks, [null]);

      // Non-legacy server with missing routes shows routes-degraded banner
      mounted.rerender({ isLegacyServer: false, messageRoutes: null });
      assert.ok(
        mounted.findByTestId("swarm-message-board-routes-degraded-banner"),
      );

      // Authoritative emptyRun state (P2-5: board-specific empty-run copy)
      mounted.rerender({ messages: [], emptyRun: true, otherAgentsCount: 0 });
      assert.ok(mounted.findByTestId("swarm-message-board-empty-run"));
      const emptyNoOthersText = mounted.collectText();
      assert.ok(emptyNoOthersText.includes("No active Swarm run"));
      assert.ok(emptyNoOthersText.includes("No Swarm board messages yet."));

      // Authoritative emptyRun with off-board subagents points to Members tab
      mounted.rerender({ messages: [], emptyRun: true, otherAgentsCount: 3 });
      const emptyWithOthersText = mounted.collectText();
      assert.ok(emptyWithOthersText.includes("No active Swarm run"));
      assert.ok(emptyWithOthersText.includes("3 off-board subagents"));
      assert.ok(emptyWithOthersText.includes("Switch to Members"));

      // Active run with 0 messages shows board empty state (distinct from emptyRun)
      mounted.rerender({ messages: [], emptyRun: false });
      assert.ok(mounted.findByTestId("swarm-message-board-empty"));
      assert.ok(mounted.collectText().includes("No messages yet"));

      // Revoked directory hides all messages & member info immediately
      mounted.rerender({
        messages,
        emptyRun: false,
        directoryRevoked: true,
      });
      assert.ok(mounted.findByTestId("swarm-message-board-revoked"));
      const revokedText = mounted.collectText();
      assert.equal(revokedText.includes("Sensitive coordination update"), false);
      assert.equal(revokedText.includes("agent-nav"), false);
      assert.equal(revokedText.includes("agent-closed"), false);

      // Scope switch resets transient banners cleanly
      mounted.rerender({
        messages,
        directoryRevoked: false,
        scopeKey: "scope-2",
        jumpRequest: { kind: "message", revision: 999, nonce: 10 },
      });
      assert.ok(
        mounted.findByTestId("swarm-message-board-jump-out-of-window-banner"),
      );
      mounted.rerender({ scopeKey: "scope-3" });
      assert.equal(
        mounted.findByTestId("swarm-message-board-jump-out-of-window-banner"),
        null,
      );
    } finally {
      mounted.unmount();
    }
  });

  it("P1-2: scrollable={false} delegates to onRequestExternalScroll and never falsely consumes pending jump when missing or returning false", () => {
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-10",
        kind: "finding",
        fromAgentId: "agent-a",
        body: "See #20 for public update.",
      }),
      makeMessage({
        messageId: "message-20",
        kind: "evidence",
        fromAgentId: "agent-b",
        body: "Public target message.",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({ messageId: "message-10", revision: 10, audience: "scoped" }),
      makeRoute({ messageId: "message-20", revision: 20, audience: "scoped" }),
    ];

    const externalScrollOffsets: number[] = [];
    let externalAccept = false;

    const mounted = mountBoard({
      messages,
      messageRoutes: routes,
      scrollable: false,
      onRequestExternalScroll: (offsetY) => {
        externalScrollOffsets.push(offsetY);
        return externalAccept;
      },
      theme: TEST_THEME,
    });

    try {
      const list = mounted.findByTestId("swarm-message-board-list")!;
      (list.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y: 80 } },
      });
      const card20 = mounted.findByTestId("board-message-card-message-20")!;
      (card20.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y: 196 } },
      });

      const ref20 = mounted.findByTestId("board-ref-message-message-10-20")!;
      (ref20.props.onPress as () => void)();

      // Internal ScrollView is not mounted; external callback was invoked with 80 + 196 - 16 = 260
      assert.equal(mounted.scrollCalls.length, 0);
      assert.deepEqual(externalScrollOffsets, [260]);

      // Because callback returned false, pending scroll MUST remain unconsumed and retry on next layout/callback update
      externalAccept = true;
      mounted.rerender({
        onRequestExternalScroll: (offsetY) => {
          externalScrollOffsets.push(offsetY);
          return externalAccept;
        },
      });
      assert.deepEqual(externalScrollOffsets, [260, 260]);

      // Now that it returned true and was consumed, a subsequent layout event must NOT scroll again
      (card20.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y: 196 } },
      });
      assert.deepEqual(externalScrollOffsets, [260, 260]);
    } finally {
      mounted.unmount();
    }
  });

  it("P1-3 & fail-closed navigability: renders #N to private message as plain text, blocks external jump without clearing filters, and refuses unknown agents", () => {
    const openedAgents: string[] = [];
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-10",
        kind: "evidence",
        fromAgentId: "agent-unknown",
        body: "Public note mentioning private #20 and public #10.",
      }),
      makeMessage({
        messageId: "message-20",
        kind: "blocker",
        fromAgentId: "agent-known",
        toAgentId: "agent-unknown",
        body: "LEAKED_SECRET_DIRECT_BODY",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({ messageId: "message-10", revision: 10, audience: "announcement" }),
      makeRoute({
        messageId: "message-20",
        revision: 20,
        audience: "direct",
        toAgentIds: ["agent-unknown"],
      }),
    ];

    const mounted = mountBoard({
      messages,
      messageRoutes: routes,
      navigableByAgentId: new Map([["agent-known", true]]),
      onOpenAgent: (id) => openedAgents.push(id),
      theme: TEST_THEME,
    });

    try {
      // Defensive redaction: secret direct body never rendered
      assert.equal(mounted.collectText().includes("LEAKED_SECRET_DIRECT_BODY"), false);

      // #20 points to private message -> rendered as plain text (no Pressable button)
      assert.equal(mounted.findByTestId("board-ref-message-message-10-20"), null);
      // #10 points to public message -> remains clickable Pressable
      assert.ok(mounted.findByTestId("board-ref-message-message-10-10"));

      // Unknown agent not present in navigableByAgentId is fail-closed (never calls onOpenAgent)
      const unknownChip = mounted.findByTestId("board-participant-from-agent-unknown");
      assert.ok(unknownChip);
      (unknownChip.props.onPress as () => void)();
      assert.deepEqual(openedAgents, []);

      // Active filters (participant + kind) are preserved when an external jump targets private message #20
      const evidenceTab = mounted.findByTestId("board-filter-kind-evidence")!;
      (evidenceTab.props.onPress as () => void)();
      assert.equal(
        (mounted.findByTestId("board-filter-kind-evidence")!.props.accessibilityState as { selected?: boolean })?.selected,
        true,
      );
      assert.ok(mounted.findByTestId("board-active-chip-participant"));

      mounted.rerender({
        jumpRequest: { kind: "message", revision: 20, nonce: 1 },
      });
      // Both kind and participant filters MUST remain active and no jump-cleared-filters banner shown
      assert.equal(
        (mounted.findByTestId("board-filter-kind-evidence")!.props.accessibilityState as { selected?: boolean })?.selected,
        true,
      );
      assert.ok(mounted.findByTestId("board-active-chip-participant"));
      assert.equal(mounted.findByTestId("swarm-message-board-jump-cleared-banner"), null);
    } finally {
      mounted.unmount();
    }
  });

  it("R2-3-P1-1 & #3: redacts scoped+toRoleId, unknown+route.toAgentIds, and legacy toTaskIds/toAgentIds/toRoleId/toTaskId, hides from search, blocks #N/messageId jumps preserving kind filter, and renders inline #N as plain text", () => {
    const legacyTaskIdsMsg = {
      ...makeMessage({
        messageId: "message-33",
        kind: "finding",
        fromAgentId: "agent-b",
        body: "SECRET_LEGACY_TASKIDS_BODY",
      }),
      toTaskIds: ["task-hidden"],
    } as WorkspaceSwarmMessageSummary;

    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-30",
        kind: "evidence",
        fromAgentId: "agent-a",
        body: "Public note referencing #31, #32, #33 and public #30.",
      }),
      makeMessage({
        messageId: "message-31",
        kind: "finding",
        fromAgentId: "agent-b",
        toRoleId: "reviewer",
        taskId: "t-1",
        body: "SECRET_SCOPED_ROLE_BODY",
      }),
      makeMessage({
        messageId: "message-32",
        kind: "finding",
        fromAgentId: "agent-b",
        body: "SECRET_UNKNOWN_ROUTE_AGENTS_BODY",
      }),
      legacyTaskIdsMsg,
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({ messageId: "message-30", revision: 30, audience: "announcement" }),
      makeRoute({ messageId: "message-31", revision: 31, audience: "scoped", toAgentIds: [] }),
      makeRoute({
        messageId: "message-32",
        revision: 32,
        audience: "unknown",
        toAgentIds: ["agent-c"],
        recipientCount: 1,
      }),
    ];

    const mounted = mountBoard({
      messages,
      messageRoutes: routes,
      theme: TEST_THEME,
    });

    try {
      const fullText = mounted.collectText();
      for (const secret of [
        "SECRET_SCOPED_ROLE_BODY",
        "SECRET_UNKNOWN_ROUTE_AGENTS_BODY",
        "SECRET_LEGACY_TASKIDS_BODY",
      ]) {
        assert.equal(fullText.includes(secret), false, `Secret leaked: ${secret}`);
      }
      assert.ok(mounted.findByTestId("board-message-private-message-31"));
      assert.ok(mounted.findByTestId("board-message-private-message-32"));
      assert.ok(mounted.findByTestId("board-message-private-message-33"));

      // Inline #31, #32, #33 MUST be non-clickable plain text; #30 remains clickable
      assert.equal(mounted.findByTestId("board-ref-message-message-30-31"), null);
      assert.equal(mounted.findByTestId("board-ref-message-message-30-32"), null);
      assert.equal(mounted.findByTestId("board-ref-message-message-30-33"), null);
      assert.ok(mounted.findByTestId("board-ref-message-message-30-30"));

      // Searching each secret returns 0 matches
      const searchInput = mounted.findByTestId("swarm-message-board-search-input")!;
      for (const secret of [
        "SECRET_SCOPED_ROLE_BODY",
        "SECRET_UNKNOWN_ROUTE_AGENTS_BODY",
        "SECRET_LEGACY_TASKIDS_BODY",
      ]) {
        (searchInput.props.onChangeText as (t: string) => void)(secret);
        assert.ok(mounted.findByTestId("swarm-message-board-empty-filtered"));
      }
      (searchInput.props.onChangeText as (t: string) => void)("");

      // Active kind filter MUST be preserved on blocked #N and messageId jumps
      (
        mounted.findByTestId("board-filter-kind-evidence")!.props
          .onPress as () => void
      )();
      let nonce = 1;
      for (const req of [
        { kind: "message" as const, revision: 31 },
        { kind: "messageId" as const, messageId: "message-31" },
        { kind: "message" as const, revision: 32 },
        { kind: "messageId" as const, messageId: "message-32" },
        { kind: "message" as const, revision: 33 },
        { kind: "messageId" as const, messageId: "message-33" },
      ]) {
        mounted.rerender({ jumpRequest: { ...req, nonce: nonce++ } });
        assert.equal(
          (
            mounted.findByTestId("board-filter-kind-evidence")!.props
              .accessibilityState as { selected?: boolean }
          )?.selected,
          true,
        );
        assert.equal(
          mounted.findByTestId("swarm-message-board-jump-unfiltered-banner"),
          null,
        );
      }
    } finally {
      mounted.unmount();
    }
  });

  it("R2-3-P1-2 & R2-2-P1-5: waits for list container onLayout, invalidates stale 260px coordinates on unfilter+banner relayout (312px), and retries on externalScrollLayoutVersion", () => {
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-10",
        kind: "finding",
        fromAgentId: "agent-a",
        body: "See #20 for public update.",
      }),
      makeMessage({
        messageId: "message-20",
        kind: "evidence",
        fromAgentId: "agent-b",
        body: "Public target message.",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({ messageId: "message-10", revision: 10, audience: "scoped" }),
      makeRoute({ messageId: "message-20", revision: 20, audience: "scoped" }),
    ];

    const externalScrollOffsets: number[] = [];
    let outerContainerReady = true;
    const stableExternalScroll = (offsetY: number): boolean => {
      externalScrollOffsets.push(offsetY);
      return outerContainerReady;
    };

    const fireLayout = (
      mounted: ReturnType<typeof mountBoard>,
      testId: string,
      y: number,
    ) => {
      const node = mounted.findByTestId(testId);
      assert.ok(node, `Missing node ${testId}`);
      (node.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y } },
      });
    };

    const mounted = mountBoard({
      messages,
      messageRoutes: routes,
      scrollable: false,
      externalScrollLayoutVersion: 0,
      onRequestExternalScroll: stableExternalScroll,
      theme: TEST_THEME,
    });

    try {
      // Scenario 1: card onLayout arrives BEFORE list container onLayout.
      // Must NOT scroll with default list offset 0 (180px)!
      fireLayout(mounted, "board-message-card-message-20", 196);
      (
        mounted.findByTestId("board-ref-message-message-10-20")!.props
          .onPress as () => void
      )();
      assert.deepEqual(externalScrollOffsets, []);

      // Once list container reports layout (80px), scrolls to 80 + 196 - 16 = 260px and consumes.
      fireLayout(mounted, "swarm-message-board-list", 80);
      assert.deepEqual(externalScrollOffsets, [260]);

      // Scenario 2: #20 was cached at 260px; hide it via search, then click #20 inside #10
      // to clear filter and show the unfiltered banner (shifting list down so #20 is at 312px).
      const searchInput = mounted.findByTestId("swarm-message-board-search-input")!;
      (searchInput.props.onChangeText as (t: string) => void)("See #20");
      assert.equal(mounted.findByTestId("board-message-card-message-20"), null);

      (
        mounted.findByTestId("board-ref-message-message-10-20")!.props
          .onPress as () => void
      )();
      assert.ok(mounted.findByTestId("board-message-card-message-20"));
      assert.ok(
        mounted.findByTestId("swarm-message-board-jump-unfiltered-banner"),
      );
      // MUST NOT consume stale 260px coordinate before post-relayout measurements arrive!
      assert.deepEqual(externalScrollOffsets, [260]);

      // Even if card20 reports first, still waits for new list container Y in this layout epoch.
      fireLayout(mounted, "board-message-card-message-20", 196);
      assert.deepEqual(externalScrollOffsets, [260]);

      // Scenario 3: outer Dashboard container measures LAST.
      // List reports new post-banner Y (132px -> 132 + 196 - 16 = 312px),
      // but outer container is not ready yet so callback returns false.
      outerContainerReady = false;
      fireLayout(mounted, "swarm-message-board-list", 132);
      assert.deepEqual(externalScrollOffsets, [260, 312]);

      // Outer container finishes measuring and bumps externalScrollLayoutVersion (same callback ref).
      outerContainerReady = true;
      mounted.rerender({ externalScrollLayoutVersion: 1 });
      assert.deepEqual(externalScrollOffsets, [260, 312, 312]);

      // Consumed: subsequent externalScrollLayoutVersion bumps must NOT scroll again.
      mounted.rerender({ externalScrollLayoutVersion: 2 });
      assert.deepEqual(externalScrollOffsets, [260, 312, 312]);
    } finally {
      mounted.unmount();
    }
  });

  it("R3-3-P1-2: preserves valid prefix card coordinates when appending #20 below #10 so re-jumping to #10 never hangs, while invalidating shifted cards on prepend", () => {
    const msg10 = makeMessage({
      messageId: "message-10",
      kind: "finding",
      fromAgentId: "agent-a",
      body: "Initial anchor message #10.",
    });
    const msg20 = makeMessage({
      messageId: "message-20",
      kind: "evidence",
      fromAgentId: "agent-b",
      body: "Appended message below #10.",
    });
    const msg5 = makeMessage({
      messageId: "message-5",
      kind: "finding",
      fromAgentId: "agent-c",
      body: "Prepended earlier message before #10.",
    });

    const route10 = makeRoute({ messageId: "message-10", revision: 10, audience: "scoped" });
    const route20 = makeRoute({ messageId: "message-20", revision: 20, audience: "scoped" });
    const route5 = makeRoute({ messageId: "message-5", revision: 5, audience: "scoped" });

    const externalScrollOffsets: number[] = [];
    const fireLayout = (
      mounted: ReturnType<typeof mountBoard>,
      testId: string,
      y: number,
    ) => {
      const node = mounted.findByTestId(testId);
      assert.ok(node, `Missing node ${testId}`);
      (node.props.onLayout as (e: { nativeEvent: { layout: { y: number } } }) => void)({
        nativeEvent: { layout: { y } },
      });
    };

    const mounted = mountBoard({
      messages: [msg10],
      messageRoutes: [route10],
      scrollable: false,
      onRequestExternalScroll: (offsetY) => {
        externalScrollOffsets.push(offsetY);
        return true;
      },
      theme: TEST_THEME,
    });

    try {
      // 1. Complete initial layout for list (80px) and #10 (16px), then jump to #10 -> 80 + 16 - 16 = 80px.
      fireLayout(mounted, "swarm-message-board-list", 80);
      fireLayout(mounted, "board-message-card-message-10", 16);

      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 1 },
      });
      assert.deepEqual(externalScrollOffsets, [80]);

      // 2. Append #20 below #10. RN skips onLayout for list and #10 because neither rect changed!
      mounted.rerender({
        messages: [msg10, msg20],
        messageRoutes: [route10, route20],
      });

      // 3. Re-jump to #10 WITHOUT re-emitting onLayout for #10 or list -> MUST scroll immediately (never hang)!
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 2 },
      });
      assert.deepEqual(externalScrollOffsets, [80, 80]);

      // 4. Prepend #5 BEFORE #10 -> #10 moved from index 0 to index 1, so #10's old 16px cache MUST be invalidated.
      mounted.rerender({
        messages: [msg5, msg10, msg20],
        messageRoutes: [route5, route10, route20],
      });
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 3 },
      });
      // Must wait for fresh #10 coordinate instead of scrolling to stale 80px
      assert.deepEqual(externalScrollOffsets, [80, 80]);

      // Once #10 reports its shifted coordinate (140px), scrolls to 80 + 140 - 16 = 204px
      fireLayout(mounted, "board-message-card-message-10", 140);
      assert.deepEqual(externalScrollOffsets, [80, 80, 204]);
    } finally {
      mounted.unmount();
    }
  });

  it("R3-3-P1-1 & R3-3-P2-1: redacts scoped route.contractKey in UI and classifies legacy commander announcements from SwarmDashboardPanel scopeKey", () => {
    const scopeKey = JSON.stringify([
      "host-1",
      "ws-main",
      "cmd-1",
      "run-1",
      1,
    ]);

    // Part A: route.contractKey on scoped finding is defensively redacted in UI
    const mountedV1 = mountBoard({
      messages: [
        makeMessage({
          messageId: "message-50",
          kind: "finding",
          fromAgentId: "agent-a",
          taskId: "t-1",
          body: "SECRET_CONTRACT_SCOPED_UI_BODY",
        }),
        makeMessage({
          messageId: "message-51",
          kind: "evidence",
          fromAgentId: "agent-a",
          taskId: "t-1",
          body: "Public check referring to #50.",
        }),
      ],
      messageRoutes: [
        makeRoute({
          messageId: "message-50",
          revision: 50,
          audience: "scoped",
          contractKey: "api.contract",
        }),
        makeRoute({
          messageId: "message-51",
          revision: 51,
          audience: "scoped",
        }),
      ],
      theme: TEST_THEME,
    });

    try {
      assert.equal(
        mountedV1.collectText().includes("SECRET_CONTRACT_SCOPED_UI_BODY"),
        false,
      );
      assert.ok(mountedV1.findByTestId("board-message-private-message-50"));
      assert.equal(mountedV1.findByTestId("board-ref-message-message-51-50"), null);
    } finally {
      mountedV1.unmount();
    }

    // Part B: Legacy server (no messageRoutes) with SwarmDashboardPanel 5-tuple scopeKey
    // matches Graph @all announcement classification (1 announcement shown under scope="announcement").
    const mountedLegacy = mountBoard({
      messages: [
        makeMessage({
          messageId: "message-10",
          kind: "finding",
          fromAgentId: "cmd-1",
          fromRoleId: "commander",
          toAgentId: null,
          toRoleId: null,
          toTaskId: null,
          taskId: null,
          body: "Global kickoff from commander",
        }),
        makeMessage({
          messageId: "message-11",
          kind: "finding",
          fromAgentId: "cmd-1",
          fromRoleId: "commander",
          taskId: "t-1",
          body: "Scoped commander note",
        }),
        makeMessage({
          messageId: "message-12",
          kind: "finding",
          fromAgentId: "worker-1",
          fromRoleId: "frontend",
          taskId: null,
          body: "Worker note without task",
        }),
      ],
      messageRoutes: null,
      isLegacyServer: true,
      scopeKey,
      filter: { scope: "announcement" },
      theme: TEST_THEME,
    });

    try {
      const cards = mountedLegacy.findAllByTestIdPrefix("board-message-card-");
      assert.deepEqual(
        cards.map((node) => node.props.testID),
        ["board-message-card-message-10"],
      );
      assert.ok(
        mountedLegacy.findByTestId("board-announcement-badge-message-10"),
      );
    } finally {
      mountedLegacy.unmount();
    }
  });

  it("R4-3-P1-1: private/redacted messages return 0 hits for contractKey, contractKey@v1, contractVersion, and #N search queries while public search still hits", () => {
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-301",
        kind: "finding",
        fromAgentId: "agent-secret-sender",
        taskId: "api",
        body: "LEAKED_SECRET_OPENAPI_CONTRACT",
      }),
      makeMessage({
        messageId: "message-303",
        kind: "finding",
        fromAgentId: "agent-public",
        taskId: "web",
        body: "Public deployment smoke check passed.",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({
        messageId: "message-301",
        revision: 301,
        audience: "scoped",
        contractKey: "openapi.v3",
        contractVersion: 1,
      }),
      makeRoute({
        messageId: "message-303",
        revision: 303,
        audience: "scoped",
      }),
    ];

    const mounted = mountBoard({
      messages,
      messageRoutes: routes,
      theme: TEST_THEME,
    });

    try {
      // With empty query, private placeholder #301 and public #303 both render
      assert.ok(mounted.findByTestId("board-message-private-message-301"));
      assert.ok(mounted.findByTestId("board-message-card-message-303"));

      const searchInput = mounted.findByTestId(
        "swarm-message-board-search-input",
      )!;
      for (const query of [
        "openapi.v3",
        "openapi.v3@v1",
        "@v1",
        "v1",
        "#301",
      ]) {
        (searchInput.props.onChangeText as (t: string) => void)(query);
        assert.equal(
          mounted.findByTestId("board-message-card-message-301"),
          null,
          `Query "${query}" must not match private message #301`,
        );
        assert.ok(
          mounted.findByTestId("swarm-message-board-empty-filtered"),
          `Query "${query}" must show empty-filtered state`,
        );
      }

      // Public message search still hits normally
      (searchInput.props.onChangeText as (t: string) => void)("smoke check");
      assert.deepEqual(
        mounted
          .findAllByTestIdPrefix("board-message-card-")
          .map((n) => n.props.testID),
        ["board-message-card-message-303"],
      );
      (searchInput.props.onChangeText as (t: string) => void)("#303");
      assert.deepEqual(
        mounted
          .findAllByTestIdPrefix("board-message-card-")
          .map((n) => n.props.testID),
        ["board-message-card-message-303"],
      );

      // Clearing query restores private placeholder card under empty query
      (searchInput.props.onChangeText as (t: string) => void)("");
      assert.ok(mounted.findByTestId("board-message-private-message-301"));
      assert.ok(mounted.findByTestId("board-message-card-message-303"));
    } finally {
      mounted.unmount();
    }
  });

  it("R4-3-P1-2 (Case 1): switching audience from all to ordinary while finding filter is active preserves list offset and re-jumps to #10 immediately without onLayout", () => {
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-10",
        kind: "finding",
        fromAgentId: "agent-a",
        body: "Public scoped finding #10.",
      }),
      makeMessage({
        messageId: "message-20",
        kind: "finding",
        fromAgentId: "agent-b",
        body: "Public announcement finding #20.",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({ messageId: "message-10", revision: 10, audience: "scoped" }),
      makeRoute({
        messageId: "message-20",
        revision: 20,
        audience: "announcement",
      }),
    ];

    const externalScrollOffsets: number[] = [];
    const fireLayout = (
      mounted: ReturnType<typeof mountBoard>,
      testId: string,
      y: number,
    ) => {
      const node = mounted.findByTestId(testId);
      assert.ok(node, `Missing node ${testId}`);
      (
        node.props.onLayout as (e: {
          nativeEvent: { layout: { y: number } };
        }) => void
      )({
        nativeEvent: { layout: { y } },
      });
    };

    // No measureLayout stub provided -> verifies refined above-list signature alone keeps #10 unblocked.
    const mounted = mountBoard({
      messages,
      messageRoutes: routes,
      scrollable: false,
      onRequestExternalScroll: (offsetY) => {
        externalScrollOffsets.push(offsetY);
        return true;
      },
      theme: TEST_THEME,
    });

    try {
      // Activate finding filter first, then complete initial layout for list (96px) & #10 (24px)
      (
        mounted.findByTestId("board-filter-kind-finding")!.props
          .onPress as () => void
      )();
      fireLayout(mounted, "swarm-message-board-list", 96);
      fireLayout(mounted, "board-message-card-message-10", 24);

      // First jump to #10 -> 96 + 24 - 16 = 104
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 1 },
      });
      assert.deepEqual(externalScrollOffsets, [104]);

      // Switch audience from "all" to "ordinary" (General / 普通).
      // Neither list nor #10 rect changes, so RN emits NO onLayout events.
      (
        mounted.findByTestId("board-filter-scope-ordinary")!.props
          .onPress as () => void
      )();
      assert.deepEqual(
        mounted
          .findAllByTestIdPrefix("board-message-card-")
          .map((n) => n.props.testID),
        ["board-message-card-message-10"],
      );

      // Second jump to #10 WITHOUT re-emitting onLayout -> MUST scroll immediately (never hang)!
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 2 },
      });
      assert.deepEqual(externalScrollOffsets, [104, 104]);
    } finally {
      mounted.unmount();
    }
  });

  it("R4-3-P1-2 (Case 2): falls back to listContainer.measureLayout(boardRoot) when list offset is invalidated without onLayout, rejecting stale-epoch and stale-scope callbacks", () => {
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-10",
        kind: "finding",
        fromAgentId: "agent-a",
        taskId: "api",
        body: "Anchor finding #10.",
      }),
      makeMessage({
        messageId: "message-20",
        kind: "evidence",
        fromAgentId: "agent-b",
        taskId: "web",
        body: "Secondary evidence #20.",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({ messageId: "message-10", revision: 10, audience: "scoped" }),
      makeRoute({ messageId: "message-20", revision: 20, audience: "scoped" }),
    ];

    const externalScrollOffsets: number[] = [];
    const pendingListMeasures: Array<{
      relativeToNode: unknown;
      onSuccess: (x: number, y: number, width: number, height: number) => void;
      onFail?: () => void;
    }> = [];

    const fireLayout = (
      mounted: ReturnType<typeof mountBoard>,
      testId: string,
      y: number,
    ) => {
      const node = mounted.findByTestId(testId);
      assert.ok(node, `Missing node ${testId}`);
      (
        node.props.onLayout as (e: {
          nativeEvent: { layout: { y: number } };
        }) => void
      )({
        nativeEvent: { layout: { y } },
      });
    };

    const mounted = mountBoard(
      {
        messages,
        messageRoutes: routes,
        scopeKey: "scope-A",
        scrollable: false,
        onRequestExternalScroll: (offsetY) => {
          externalScrollOffsets.push(offsetY);
          return true;
        },
        theme: TEST_THEME,
      },
      {
        measureListLayout: (relativeToNode, onSuccess, onFail) => {
          pendingListMeasures.push({ relativeToNode, onSuccess, onFail });
        },
      },
    );

    try {
      // 1. Complete initial layout: list=80, card#10=16 -> jump to #10 scrolls to 80
      fireLayout(mounted, "swarm-message-board-list", 80);
      fireLayout(mounted, "board-message-card-message-10", 16);
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 1 },
      });
      assert.deepEqual(externalScrollOffsets, [80]);

      // 2. Toggle finding filter (hasActiveFilters: 0 -> 1) invalidates listContainerOffsetYRef.
      // RN does NOT re-emit onLayout. Triggering jump to #10 MUST invoke measureLayout(boardRootRef)!
      (
        mounted.findByTestId("board-filter-kind-finding")!.props
          .onPress as () => void
      )();
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 2 },
      });
      assert.equal(pendingListMeasures.length, 1);
      assert.equal(
        pendingListMeasures[0]!.relativeToNode,
        mounted.boardRootHostNode,
      );
      assert.deepEqual(externalScrollOffsets, [80]);

      // 3. Before callback #1 finishes, a new above-list banner appears (isLegacyServer: true),
      // bumping listLayoutEpoch so callback #1 is now STALE!
      mounted.rerender({ isLegacyServer: true });
      // Trigger jump in the new epoch -> issues fresh measureLayout callback #2
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 3 },
      });
      assert.equal(pendingListMeasures.length, 2);

      // Stale callback #1 resolves with old 80px -> MUST BE REJECTED!
      pendingListMeasures[0]!.onSuccess(0, 80, 400, 300);
      assert.deepEqual(externalScrollOffsets, [80]);

      // Fresh callback #2 resolves with post-banner 132px -> ACCEPTED (132 + 16 - 16 = 132)!
      pendingListMeasures[1]!.onSuccess(0, 132, 400, 300);
      assert.deepEqual(externalScrollOffsets, [80, 132]);

      // 4. Scope-switch guard: start a measureLayout in scope-A, switch to scope-B,
      // then resolve the old scope-A callback -> MUST BE REJECTED!
      mounted.rerender({ isLegacyServer: false });
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 4 },
      });
      assert.equal(pendingListMeasures.length, 3);
      mounted.rerender({ scopeKey: "scope-B" });
      pendingListMeasures[2]!.onSuccess(0, 80, 400, 300);
      assert.deepEqual(externalScrollOffsets, [80, 132]);
    } finally {
      mounted.unmount();
    }
  });

  it("R5-3-P1: same-epoch list onLayout(312) supersedes in-flight list measureLayout(260) via request identity so scroll sequence stays [260, 312, 312]", () => {
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-10",
        kind: "finding",
        fromAgentId: "agent-a",
        body: "Anchor finding #10.",
      }),
      makeMessage({
        messageId: "message-20",
        kind: "evidence",
        fromAgentId: "agent-b",
        body: "Secondary evidence #20.",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({ messageId: "message-10", revision: 10, audience: "scoped" }),
      makeRoute({ messageId: "message-20", revision: 20, audience: "scoped" }),
    ];

    const externalScrollOffsets: number[] = [];
    const pendingListMeasures: Array<{
      onSuccess: (x: number, y: number, width: number, height: number) => void;
      onFail?: () => void;
    }> = [];

    const fireLayout = (
      mounted: ReturnType<typeof mountBoard>,
      testId: string,
      y: number,
    ) => {
      const node = mounted.findByTestId(testId);
      assert.ok(node, `Missing node ${testId}`);
      (
        node.props.onLayout as (e: {
          nativeEvent: { layout: { y: number } };
        }) => void
      )({
        nativeEvent: { layout: { y } },
      });
    };

    const mounted = mountBoard(
      {
        messages,
        messageRoutes: routes,
        scopeKey: "scope-r5-list",
        scrollable: false,
        onRequestExternalScroll: (offsetY) => {
          externalScrollOffsets.push(offsetY);
          return true;
        },
        theme: TEST_THEME,
      },
      {
        measureListLayout: (_relativeToNode, onSuccess, onFail) => {
          pendingListMeasures.push({ onSuccess, onFail });
        },
      },
    );

    try {
      // 1. Initial layout: list=260, card#10=16 -> Jump #1 scrolls to 260 + 16 - 16 = 260
      fireLayout(mounted, "swarm-message-board-list", 260);
      fireLayout(mounted, "board-message-card-message-10", 16);
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 1 },
      });
      assert.deepEqual(externalScrollOffsets, [260]);

      // 2. Toggle finding filter (invalidates list offset in new epoch) and issue Jump #2 ->
      //    starts pending list measureLayout (prepared to return stale 260)
      (
        mounted.findByTestId("board-filter-kind-finding")!.props
          .onPress as () => void
      )();
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 2 },
      });
      assert.equal(pendingListMeasures.length, 1);
      assert.deepEqual(externalScrollOffsets, [260]);

      // 3. Same-epoch list onLayout(312) arrives FIRST -> scrolls Jump #2 to 312
      //    and invalidates the in-flight measureLayout request identity!
      fireLayout(mounted, "swarm-message-board-list", 312);
      assert.deepEqual(externalScrollOffsets, [260, 312]);

      // 4. Late in-flight list measureLayout resolves with stale 260 -> MUST BE IGNORED!
      pendingListMeasures[0]!.onSuccess(0, 260, 400, 300);

      // 5. Jump #3 MUST still use 312 (never overwritten back to 260)!
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 3 },
      });
      assert.deepEqual(externalScrollOffsets, [260, 312, 312]);
    } finally {
      mounted.unmount();
    }
  });

  it("R5-3-P1: same-epoch card onLayout supersedes in-flight card measureLayout via request identity so late card coordinates never overwrite fresher layout", () => {
    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-10",
        kind: "finding",
        fromAgentId: "agent-a",
        body: "Anchor finding #10.",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      makeRoute({ messageId: "message-10", revision: 10, audience: "scoped" }),
    ];

    const externalScrollOffsets: number[] = [];
    const pendingCardMeasures: Array<{
      messageId: string;
      onSuccess: (x: number, y: number, width: number, height: number) => void;
      onFail?: () => void;
    }> = [];

    const fireLayout = (
      mounted: ReturnType<typeof mountBoard>,
      testId: string,
      y: number,
    ) => {
      const node = mounted.findByTestId(testId);
      assert.ok(node, `Missing node ${testId}`);
      (
        node.props.onLayout as (e: {
          nativeEvent: { layout: { y: number } };
        }) => void
      )({
        nativeEvent: { layout: { y } },
      });
    };

    const mounted = mountBoard(
      {
        messages,
        messageRoutes: routes,
        scopeKey: "scope-r5-card",
        scrollable: false,
        onRequestExternalScroll: (offsetY) => {
          externalScrollOffsets.push(offsetY);
          return true;
        },
        theme: TEST_THEME,
      },
      {
        measureCardLayout: (messageId, _relativeToNode, onSuccess, onFail) => {
          pendingCardMeasures.push({ messageId, onSuccess, onFail });
        },
      },
    );

    try {
      // 1. List layout arrives (100px), card #10 layout has NOT arrived yet.
      //    Jump #1 starts in-flight card measureLayout (prepared to return stale 116px).
      fireLayout(mounted, "swarm-message-board-list", 100);
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 1 },
      });
      assert.equal(pendingCardMeasures.length, 1);
      assert.equal(pendingCardMeasures[0]!.messageId, "message-10");
      assert.deepEqual(externalScrollOffsets, []);

      // 2. Same-epoch card onLayout(166) arrives FIRST -> scrolls Jump #1 to 100 + 166 - 16 = 250
      //    and clears the in-flight card measureLayout request identity!
      fireLayout(mounted, "board-message-card-message-10", 166);
      assert.deepEqual(externalScrollOffsets, [250]);

      // 3. Late card measureLayout resolves with stale 116 -> MUST BE IGNORED!
      pendingCardMeasures[0]!.onSuccess(0, 116, 400, 80);

      // 4. Jump #2 MUST still scroll to 250 (never overwritten back to 100 + 116 - 16 = 200)!
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 10, nonce: 2 },
      });
      assert.deepEqual(externalScrollOffsets, [250, 250]);
    } finally {
      mounted.unmount();
    }
  });
});

describe("SwarmMessageBoard with a worker pool", () => {
  const displayMap = new Map(
    [
      ["agent-b1", "Backend", "#b1"],
      ["agent-b2", "Backend", "#b2"],
      ["agent-qa", "QA", "#qa"],
    ].map(([agentId, label, disambiguator]) => [
      agentId!,
      {
        label: label!,
        disambiguator: disambiguator!,
        fullLabel: `${label} · ${disambiguator}`,
      },
    ]),
  );
  const sharedTask = makeSharedTask("api", [
    ["agent-b1", "backend", "submitted"],
    ["agent-qa", "qa", "in_progress"],
    ["agent-b2", "backend", "in_progress"],
  ]);
  const messages = [
    makeMessage({ messageId: "message-1", fromAgentId: "agent-b1" }),
    makeMessage({ messageId: "message-2", fromAgentId: "agent-b2" }),
    makeMessage({ messageId: "message-3", toAgentId: "agent-b1" }),
    makeMessage({ messageId: "message-4", fromAgentId: "agent-qa" }),
  ];
  const messageRoutes = [
    makeRoute({ messageId: "message-1", revision: 1, audience: "scoped" }),
    makeRoute({ messageId: "message-2", revision: 2, audience: "scoped" }),
    makeRoute({
      messageId: "message-3",
      revision: 3,
      toAgentIds: ["agent-b1"],
      recipientCount: 1,
    }),
    makeRoute({ messageId: "message-4", revision: 4, audience: "scoped" }),
  ];
  const props: SwarmMessageBoardProps = {
    messages,
    messageRoutes,
    tasks: [sharedTask],
    pool: TEST_POOL,
    agentDisplayMap: displayMap,
    theme: TEST_THEME,
  };

  const press = (mounted: MountedBoard, testID: string) => {
    const node = mounted.findByTestId(testID);
    assert.ok(node, `Missing node ${testID}`);
    (node.props.onPress as () => void)();
  };
  const isChecked = (mounted: MountedBoard, agentId: string) =>
    (
      mounted.findByTestId(`board-filter-participant-${agentId}`)?.props
        .accessibilityState as { checked: boolean }
    ).checked;
  const visibleRevisions = (mounted: MountedBoard) =>
    mounted
      .findAllByTestIdPrefix("board-message-card-message-")
      .map((node) =>
        Number(String(node.props.testID).slice("board-message-card-message-".length)),
      );
  const fireLayout = (mounted: MountedBoard, testID: string, y: number) => {
    const node = mounted.findByTestId(testID);
    assert.ok(node, `Missing node ${testID}`);
    (node.props.onLayout as (event: unknown) => void)({
      nativeEvent: { layout: { y } },
    });
  };

  it("filters by any of the selected participants, and clears through the pill, All, and Reset", () => {
    const changes: BoardMessageFilter[] = [];
    const mounted = mountBoard({
      ...props,
      onFilterChange: (next) => changes.push(next),
    });

    try {
      // One option per person with a seat, submitted ones included, by role then ID.
      const row = mounted.findByTestId("board-filter-participants");
      assert.equal(
        mounted.collectText(row),
        "Participant All participants Backend #b1 Backend #b2 QA #qa",
      );
      assert.equal(
        mounted.findByTestId("board-filter-participant-agent-b2")!.props
          .accessibilityLabel,
        "Backend · #b2",
      );
      assert.deepEqual(visibleRevisions(mounted), [1, 2, 3, 4]);

      // Messages from and to the member both count.
      press(mounted, "board-filter-participant-agent-b1");
      assert.deepEqual(visibleRevisions(mounted), [1, 3]);
      assert.equal(isChecked(mounted, "agent-b1"), true);
      assert.equal(isChecked(mounted, "agent-b2"), false);

      press(mounted, "board-filter-participant-agent-b2");
      assert.deepEqual(visibleRevisions(mounted), [1, 2, 3]);
      assert.deepEqual(changes.at(-1)?.participantAgentIds, [
        "agent-b1",
        "agent-b2",
      ]);

      press(mounted, "board-filter-participant-agent-b1");
      assert.deepEqual(visibleRevisions(mounted), [2]);

      // Taking out the last one ends the filter.
      press(mounted, "board-filter-participant-agent-b2");
      assert.equal(changes.at(-1)?.participantAgentIds, null);
      assert.deepEqual(visibleRevisions(mounted), [1, 2, 3, 4]);

      for (const clearButton of [
        "board-filter-participant-all",
        "swarm-message-board-reset-filters",
      ]) {
        press(mounted, "board-filter-participant-agent-qa");
        assert.deepEqual(visibleRevisions(mounted), [4]);
        press(mounted, clearButton);
        assert.deepEqual(visibleRevisions(mounted), [1, 2, 3, 4], clearButton);
        assert.equal(isChecked(mounted, "agent-qa"), false);
        assert.equal(
          mounted.findByTestId("swarm-message-board-reset-filters"),
          null,
        );
      }
    } finally {
      mounted.unmount();
    }
  });

  it("keeps a selected participant listed after they lose their seat", () => {
    const mounted = mountBoard(props);

    try {
      press(mounted, "board-filter-participant-agent-qa");
      mounted.rerender({ tasks: [makeSharedTask("api", [])] });
      assert.deepEqual(visibleRevisions(mounted), [4]);
      assert.equal(isChecked(mounted, "agent-qa"), true);
      assert.equal(
        mounted.findByTestId("board-filter-participant-agent-b1"),
        null,
      );

      press(mounted, "board-filter-participant-agent-qa");
      assert.deepEqual(visibleRevisions(mounted), [1, 2, 3, 4]);
      assert.equal(mounted.findByTestId("board-filter-participants"), null);
    } finally {
      mounted.unmount();
    }
  });

  it("clears only the participant filter when a jump targets a message it hides, and can restore it", () => {
    const changes: BoardMessageFilter[] = [];
    const mounted = mountBoard({
      ...props,
      onFilterChange: (next) => changes.push(next),
    });

    try {
      press(mounted, "board-filter-kind-finding");
      press(mounted, "board-filter-participant-agent-b1");
      mounted.rerender({
        jumpRequest: { kind: "message", revision: 2, nonce: 1 },
      });
      assert.deepEqual(visibleRevisions(mounted), [1, 2, 3, 4]);
      assert.equal(changes.at(-1)?.participantAgentIds, null);
      assert.equal(changes.at(-1)?.kind, "finding");
      assert.ok(
        mounted.findByTestId("swarm-message-board-jump-unfiltered-banner"),
      );

      press(mounted, "swarm-message-board-restore-filters");
      assert.deepEqual(visibleRevisions(mounted), [1, 3]);
      assert.deepEqual(changes.at(-1)?.participantAgentIds, ["agent-b1"]);
      assert.equal(changes.at(-1)?.kind, "finding");
      assert.equal(isChecked(mounted, "agent-b1"), true);
    } finally {
      mounted.unmount();
    }
  });

  it("measures the list again after the selection or the participant row changes", () => {
    const scrollOffsets: number[] = [];
    const listMeasures: Array<
      (x: number, y: number, width: number, height: number) => void
    > = [];
    const mounted = mountBoard(
      {
        ...props,
        scrollable: false,
        onRequestExternalScroll: (offsetY) => {
          scrollOffsets.push(offsetY);
          return true;
        },
      },
      {
        measureListLayout: (_relativeToNode, onSuccess) => {
          listMeasures.push(onSuccess);
        },
      },
    );
    let nonce = 0;
    const jumpToFirst = () => {
      nonce += 1;
      mounted.rerender({ jumpRequest: { kind: "message", revision: 1, nonce } });
    };

    try {
      press(mounted, "board-filter-participant-agent-b1");
      fireLayout(mounted, "swarm-message-board-list", 80);
      fireLayout(mounted, "board-message-card-message-1", 16);
      jumpToFirst();
      assert.deepEqual(scrollOffsets, [80]);

      // A second participant changes nothing but the selection.
      press(mounted, "board-filter-participant-agent-b2");
      jumpToFirst();
      assert.deepEqual(scrollOffsets, [80]);
      listMeasures.at(-1)!(0, 90, 400, 300);
      assert.deepEqual(scrollOffsets, [80, 90]);

      // The row stays for as long as someone is selected, so clear the selection first.
      press(mounted, "board-filter-participant-all");
      fireLayout(mounted, "swarm-message-board-list", 80);
      mounted.rerender({ pool: null });
      assert.equal(mounted.findByTestId("board-filter-participants"), null);
      const measuresBefore = listMeasures.length;
      jumpToFirst();
      assert.equal(listMeasures.length, measuresBefore + 1);
      listMeasures.at(-1)!(0, 50, 400, 300);
      assert.deepEqual(scrollOffsets, [80, 90, 50]);
    } finally {
      mounted.unmount();
    }
  });

  it("counts seats and held files apart, in both languages", () => {
    const taskProps: SwarmMessageBoardProps = {
      ...props,
      messages: [
        makeMessage({
          messageId: "message-1",
          taskId: "solo",
          toTaskId: "api",
        }),
        makeMessage({ messageId: "message-2", taskId: "idle" }),
      ],
      messageRoutes: [],
      tasks: [
        { ...sharedTask, participantCount: 2, claimCount: 4 },
        makeTask("solo", { claimMode: "exclusive", claimCount: 1 }),
        makeTask("idle", { claimCount: 0 }),
      ],
    };

    for (const [resource, seats, files, soloFiles] of [
      [
        EN_LOCALE,
        "Participants 2/3 · Submitted 1/3",
        "4 files",
        "1 files",
      ],
      [ZH_LOCALE, "参与者 2/3 · 已提交 1/3", "4 个文件", "1 个文件"],
    ] as const) {
      const mounted = mountBoard({ ...taskProps, t: makeTranslator(resource) });
      try {
        const textOf = (testID: string) =>
          mounted.collectText(mounted.findByTestId(testID));
        assert.equal(textOf("board-task-participants-message-1-api"), seats);
        assert.equal(textOf("board-task-files-message-1-api"), files);
        assert.equal(textOf("board-task-files-message-1-solo"), soloFiles);
        // A single-worker task has no seats, and no files means no count.
        assert.deepEqual(
          mounted
            .findAllByTestIdPrefix("board-task-")
            .map((node) => node.props.testID),
          [
            "board-task-files-message-1-solo",
            "board-task-participants-message-1-api",
            "board-task-files-message-1-api",
          ],
        );
      } finally {
        mounted.unmount();
      }
    }
  });

  it("stays as in v0.21 without a pool", () => {
    const withTasks = messages.map((message) => ({ ...message, taskId: "api" }));
    const mounted = mountBoard({
      ...props,
      messages: withTasks,
      tasks: [{ ...sharedTask, claimCount: 4 }],
      pool: undefined,
    });

    try {
      assert.equal(mounted.findByTestId("board-filter-participants"), null);
      assert.deepEqual(mounted.findAllByTestIdPrefix("board-task-"), []);
      const withoutPool = mounted.collectText();
      mounted.rerender({ tasks: [makeTask("api")] });
      assert.equal(mounted.collectText(), withoutPool);

      mounted.rerender({ pool: TEST_POOL });
      assert.equal(
        mounted.findByTestId("board-filter-participants"),
        null,
        "a pool without collaborative tasks has no one to choose from",
      );
    } finally {
      mounted.unmount();
    }
  });
});
