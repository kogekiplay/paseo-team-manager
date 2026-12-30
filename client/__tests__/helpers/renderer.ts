import * as runtime from "react/jsx-runtime";
import * as React from "react";
import { createRequire } from "node:module";
import { afterEach } from "node:test";
import assert from "node:assert/strict";
import { createLoader } from "./loader.ts";

type Props = Record<string, unknown>;

export interface VNode {
  readonly type: string | ((props: Record<string, unknown>) => unknown);
  readonly props: Record<string, unknown>;
  readonly children: readonly VChild[];
}

export type VChild = VNode | string | number | boolean | null | undefined;

interface HarnessState {
  windowDimensions: { width: number; height: number };
  /** The text size of the system. */
  fontScale: number;
  rpcHandler: (rpcDef: unknown, input: unknown) => Promise<unknown>;
  tabStateStore: Map<string, unknown>;
  toastCalls: Array<{ message: string; variant: string | undefined }>;
  /** What the panel opened through the layout of its workspace. */
  layoutOpenCalls: unknown[];
}

function createHarnessState(): HarnessState {
  return {
    windowDimensions: { width: 1200, height: 800 },
    fontScale: 1,
    rpcHandler: async () => ({}),
    tabStateStore: new Map(),
    toastCalls: [],
    layoutOpenCalls: [],
  };
}

export function createTestTheme(): Record<string, unknown> {
  return {
    colors: {
      background: "#111",
      surface0: "#161616",
      surface1: "#1c1c1c",
      surface2: "#222",
      border: "#333",
      foreground: "#eee",
      foregroundMuted: "#999",
      accent: "#3b82f6",
      accentForeground: "#fff",
      statusSuccess: "#22c55e",
      statusWarning: "#f59e0b",
      statusDanger: "#ef4444",
    },
  };
}

export function findNodeByTestId(node: VChild, testID: string): VNode | null {
  if (!node || typeof node !== "object") return null;
  if (node.props.testID === testID) return node;
  for (const child of node.children) {
    const found = findNodeByTestId(child, testID);
    if (found) return found;
  }
  return null;
}

export function collectNodesByPredicate(
  node: VChild,
  pred: (n: VNode) => boolean,
  out: VNode[] = [],
): VNode[] {
  if (!node || typeof node !== "object") return out;
  if (pred(node)) out.push(node);
  for (const child of node.children) {
    collectNodesByPredicate(child, pred, out);
  }
  return out;
}

/** A component. One in `memo` that has a comparison is an object around the component itself. */
type NamedType = { readonly displayName?: string; readonly type?: NamedType };
interface Instance {
  readonly type: string | NamedType | null;
  readonly props: Props;
}
interface Root {
  readonly root: { findAll(match: (instance: Instance) => boolean): readonly Instance[] };
  update(element: React.ReactElement): void;
  unmount(): void;
  toJSON(): VNode | VNode[] | null;
}
type Host = { type: string; props: Props };
type Component = (props: Props) => React.ReactNode;
type Bindings = {
  onRootViewRef?: (ref: { current: unknown }) => void;
  onScrollViewRef?: (ref: { current: unknown }) => void;
  onComponent?: (name: string, props: Props) => void;
};

const testRenderer: {
  create(element: React.ReactElement, options?: { createNodeMock?: (host: Host) => unknown }): Root;
} = createRequire(import.meta.url)("react-test-renderer");

const mounted = new Set<() => void>();
const warnings: Error[] = [];
let scopes = 0;
let restoreEnvironment: () => void;

function enableAct() {
  if (scopes++ === 0) {
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const prior = Object.getOwnPropertyDescriptor(env, "IS_REACT_ACT_ENVIRONMENT");
    const original = console.error;
    env.IS_REACT_ACT_ENVIRONMENT = true;
    console.error = (message, ...args) => {
      if (String(message).includes("not wrapped in act")) {
        warnings.push(new Error(String(message).replace("%s", String(args[0]))));
      }
      original(message, ...args);
    };
    restoreEnvironment = () => {
      console.error = original;
      if (prior) Object.defineProperty(env, "IS_REACT_ACT_ENVIRONMENT", prior);
      else delete env.IS_REACT_ACT_ENVIRONMENT;
    };
  }
  return () => {
    if (--scopes === 0) restoreEnvironment();
  };
}

afterEach(() => {
  const failures: unknown[] = [];
  for (const unmount of mounted) {
    try {
      unmount();
    } catch (error) {
      failures.push(error);
    }
  }
  // An async RPC may catch an exception from its update. Fail at the test boundary instead.
  failures.push(...warnings.splice(0));
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, "React update or cleanup failed");
});

export function act<T>(work: () => T): T {
  const restore = enableAct();
  let result!: T;
  try {
    React.act(() => { result = work(); });
    return result;
  } finally {
    restore();
  }
}

export async function settle(work?: () => unknown) {
  const restore = enableAct();
  try {
    await React.act(async () => {
      await work?.();
      await new Promise<void>(resolve => setImmediate(resolve));
    });
  } finally {
    restore();
  }
}

function createRoot(element: React.ReactElement, createNodeMock?: (host: Host) => unknown) {
  const original = console.error;
  console.error = (message, ...args) => {
    if (!String(message).startsWith("react-test-renderer is deprecated")) original(message, ...args);
  };
  try {
    return testRenderer.create(element, { createNodeMock });
  } finally {
    console.error = original;
  }
}

function hostTree(node: VChild): VChild {
  if (!node || typeof node !== "object") return node;
  const { __testKey, ...props } = node.props;
  if (__testKey != null) props.key = __testKey;
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on") && typeof value === "function") {
      props[key] = (...args: unknown[]) => act(() => value(...args));
    }
  }
  return { type: node.type, props, children: (node.children ?? []).map(hostTree) };
}

export function createVNode(type: VNode["type"], props: Props): VNode {
  return { type, props, children: [] };
}

const NO_HOSTS: readonly never[] = [];

export function createRenderer(globals?: Props) {
  const subscriptions = new Set<unknown>();
  const renders = new Map<string, number>();
  const state = createHarnessState();
  const instrumented = new WeakMap<object, React.ElementType>();
  let bindings: Bindings = {};

  function instrument(type: React.ElementType): React.ElementType {
    if (typeof type === "string") return type;
    if (typeof type !== "function" || type.prototype?.isReactComponent) return type;
    const cached = instrumented.get(type);
    if (cached) return cached;
    const component = type as Component;
    function Counted(props: Props) {
      renders.set(component.name, (renders.get(component.name) ?? 0) + 1);
      bindings.onComponent?.(component.name, props);
      return component(props);
    }
    Counted.displayName = component.name;
    instrumented.set(type, Counted);
    return Counted;
  }

  const react = {
    ...React,
    memo<P extends object>(component: React.FunctionComponent<P>,
      compare?: (prev: Readonly<P>, next: Readonly<P>) => boolean) {
      return React.memo(instrument(component) as React.FunctionComponent<P>, compare);
    },
    createElement(type: React.ElementType | string, props: Props | null, ...children: React.ReactNode[]) {
      return React.createElement(instrument(type as React.ElementType), props, ...children);
    },
    useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, snapshot: () => T) {
      const tracked = React.useCallback((cb: () => void) => {
        const unsubscribe = subscribe(cb);
        subscriptions.add(cb);
        return () => {
          subscriptions.delete(cb);
          unsubscribe();
        };
      }, [subscribe]);
      return React.useSyncExternalStore(tracked, snapshot);
    },
  };
  // React strips key before passing props to a host. Keep it in the inspection tree.
  function hostProps(type: React.ElementType, props: Props, key?: string) {
    return typeof type === "string" && key !== undefined ? { ...props, __testKey: key } : props;
  }
  const jsxRuntime = {
    Fragment: React.Fragment,
    jsx: (type: React.ElementType, props: Props, key?: string) => runtime.jsx(instrument(type), hostProps(type, props, key), key),
    jsxs: (type: React.ElementType, props: Props, key?: string) => runtime.jsxs(instrument(type), hostProps(type, props, key), key),
  };
  const native = {
    View: "View", Text: "Text", Pressable: "Pressable", ScrollView: "ScrollView", TextInput: "TextInput",
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => state.windowDimensions,
    PixelRatio: { getFontScale: () => state.fontScale },
    AppState: {
      currentState: "active",
      addEventListener(name: string, fn: Function) {
        const listener = { name, fn };
        subscriptions.add(listener);
        return { remove: () => subscriptions.delete(listener) };
      },
    },
  };
  const ui = {
    ...Object.fromEntries([
      "Icon", "Loading", "ScrollView", "TextInput", "Modal", "FlatList", "Markdown", "SettingsAction",
      "SettingsCard", "SettingsRow", "SettingsSection", "SettingsSelect", "SettingsSwitch",
    ].map(name => [name, name])),
    Modal: Object.assign(function Modal(props: Props) {
      return React.createElement("Modal", props);
    }, { Content: "Modal.Content" }),
    useToast: () => ({
      show: (message: string, options?: { variant?: string }) =>
        state.toastCalls.push({ message, variant: options?.variant }),
      error: (message: string) => state.toastCalls.push({ message, variant: "error" }),
    }),
  };
  const sdk = {
    defineTranslations: (x: unknown) => x,
    useTranslation({ resources: { en } }: { resources: { en: Props } }) {
      const t = (key: string, params?: Props) => {
        const find = (path: string) => path.split(".").reduce((node, name) => node?.[name] as Props, en);
        const message: unknown = find(key) ?? find(key + "_other");
        if (typeof message !== "string") throw new Error("Unknown translation key: " + key);
        for (const [, name] of message.matchAll(/{{-?\s*([^},\s]+)/g)) {
          if (params?.[name] === undefined) throw new Error("Missing translation value: " + name + " (" + key + ")");
        }
        return params ? key + ":" + JSON.stringify(params) : key;
      };
      return { locale: "en", t };
    },
    // The app knows no host, which tells a view nothing about its own.
    useHosts: () => NO_HOSTS,
    useRpc: (def: unknown) => react.useCallback((input: unknown) => state.rpcHandler(def, input), [def]),
    useWorkspaceLayout(_workspaceId: string, selector?: (layout: Props) => unknown) {
      const layout = { panes: [{ tabs: [{ id: "tab-1", active: true }, { id: "tab-narrow", active: true }], activeTabId: "tab-1" }] };
      if (selector) return selector(layout);
      return { open: (target: unknown) => state.layoutOpenCalls.push(target) };
    },
    useTabState(tab: { id?: string }, _schema: unknown, initial: unknown) {
      const key = tab?.id || "default-tab";
      const store = state.tabStateStore;
      const [val, setVal] = react.useState(() => store.has(key) ? store.get(key) : initial);
      const update = react.useCallback((next: unknown) => {
        store.set(key, next);
        setVal(next);
      }, [key]);
      return [val, update];
    },
    useSubscription(def: unknown) {
      react.useEffect(() => {
        const token = { def };
        subscriptions.add(token);
        return () => { subscriptions.delete(token); };
      }, [def]);
      return { status: "ready" };
    },
  };
  const modules = {
    react, "react/jsx-runtime": jsxRuntime, "react-native": native,
    "@getpaseo/plugin/client": sdk, "@getpaseo/plugin/client/ui": ui,
  };
  const load = createLoader(modules, globals);

  let release: (() => void) | undefined;
  function retain() {
    release ??= enableAct();
    mounted.add(unmount);
  }
  let root: Root | undefined;
  let layoutCheck: (() => void) | undefined;
  function onNextLayout(check: () => void) {
    layoutCheck = () => {
      layoutCheck = undefined;
      check();
    };
  }
  let attach: ((tree: VNode) => void) | undefined;
  function createNodeMock({ type, props }: Host) {
    const ref = { current: null as unknown };
    if (type === "ScrollView") bindings.onScrollViewRef?.(ref);
    if (type === "View" && props.collapsable === false) bindings.onRootViewRef?.(ref);
    if (attach) {
      const receive = (value: unknown) => { ref.current = value; };
      attach({ type, props: { ...props, ref: typeof props.ref === "function" ? receive : ref }, children: [] });
    }
    return ref.current;
  }
  function readTree() {
    const tree = root?.toJSON();
    return hostTree(Array.isArray(tree) ? { type: "Fragment", props: {}, children: tree } : tree) as VNode;
  }
  /**
   * The props of the mounted components by name, as their parents gave them last. Of several with
   * the same name, the first on the page counts. `onComponent` only tells of those that rendered.
   */
  function readComponents(): ReadonlyMap<string, Props> {
    const found = new Map<string, Props>();
    for (const { type, props } of root?.root.findAll(() => true) ?? []) {
      if (!type || typeof type === "string") continue;
      const name = (type.type ?? type).displayName;
      if (name && !found.has(name)) found.set(name, props);
    }
    return found;
  }
  function LayoutProbe({ check }: { check: () => void }) {
    React.useLayoutEffect(() => { check(); });
    return null;
  }

  // A following sibling observes layout commits after the panel, before passive effects.
  function render(component: Component, props: Props) {
    retain();
    const element = React.createElement(React.Fragment, null,
      react.createElement(component, props),
      React.createElement(LayoutProbe, { check: () => layoutCheck?.() }));

    act(() => {
      if (root) root.update(element);
      else root = createRoot(element, createNodeMock);
    });
    return readTree();
  }
  // Legacy layout probes supply their own host tree. React still owns every hook and effect.
  const shallow = new Map<string, { root?: Root; run: () => unknown; result?: unknown; Body: () => null }>();
  function latest<T>(key: string): T {
    return shallow.get(key)?.result as T;
  }
  function withHooks<T>(key: string, run: () => T): T {
    retain();
    let slot = shallow.get(key);
    if (!slot) {
      const probe = {
        run: run as () => unknown,
        result: undefined as unknown,
        Body() {
          probe.result = probe.run();
          return null;
        },
      };
      slot = probe;
      shallow.set(key, slot);
    }
    slot.run = run;
    const element = React.createElement(slot.Body);
    act(() => {
      if (slot.root) slot.root.update(element);
      else slot.root = createRoot(element);
    });
    return slot.result as T;
  }
  function unmount() {
    try {
      if (root && layoutCheck) {
        const current = root;
        const check = layoutCheck;
        act(() => current.update(React.createElement(LayoutProbe, { check })));
      }
      act(() => {
        root?.unmount();
        root = undefined;
        for (const slot of shallow.values()) slot.root?.unmount();
        shallow.clear();
      });
    } finally {
      mounted.delete(unmount);
      release?.();
      release = undefined;
    }
  }
  function mount<P>(component: (props: P) => unknown, props: P, refs?: (tree: VNode) => void) {
    attach = refs;
    const update = () => render(component as Component, props as Props);
    update();
    return {
      get tree() { return readTree(); },
      rerender(next: Partial<P>) {
        props = { ...props, ...next };
        return update();
      },
      unmount,
    };
  }
  function expandTree(node: VNode, _path: string, refs: Bindings) {
    bindings = refs;
    return render(node.type as Component, node.props);
  }
  return { state, react, modules, sdk, ui, load, mount, unmount, subscriptions, renders, readComponents, withHooks, latest, expandTree, onNextLayout };
}

export function byAccessibility(tree: VChild, attributes: Props) {
  return collectNodesByPredicate(tree, node =>
    Object.entries(attributes).every(([name, value]) => node.props[name] === value));
}

export function textContent(node: VChild): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return node && typeof node === "object" ? node.children.map(textContent).join("") : "";
}

export function byText(tree: VChild, text: string) {
  return collectNodesByPredicate(tree, node => node.type === "Text" && textContent(node) === text);
}

export function press(node: VNode | null) {
  assert.ok(node && !node.props.disabled && typeof node.props.onPress === "function", "Expected enabled button");
  node.props.onPress();
}

export function input(node: VNode | null, value: string) {
  assert.ok(node && node.props.editable !== false && typeof node.props.onChangeText === "function", "Expected editable input");
  node.props.onChangeText(value);
}
