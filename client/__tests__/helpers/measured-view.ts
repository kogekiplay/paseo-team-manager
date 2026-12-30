import type { createRenderer } from "./renderer.ts";

export type MockElement = {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
};

export function measuredView(
  renderer: ReturnType<typeof createRenderer>,
  view: symbol,
  measure: () => { x: number; y: number; width: number; height: number },
) {
  const reactMock = {
    ...renderer.react,
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): MockElement {
      const merged = { ...props };
      if (children.length) merged.children = children.length === 1 ? children[0] : children;
      if (type === view && merged.ref && typeof merged.ref === "object") {
        (merged.ref as { current: unknown }).current = {
          measureInWindow(callback: (x: number, y: number, width: number, height: number) => void) {
            const { x, y, width, height } = measure();
            callback(x, y, width, height);
          },
        };
      }
      return { type, props: merged };
    },
  };
  const expandTree = (
    node: unknown,
    pathKey: string,
  ): MockElement | null => {
    if (!node || typeof node !== "object") {
      return null;
    }
    const el = node as MockElement;
    if (typeof el.type === "function") {
      const out = renderer.withHooks(pathKey, () =>
        (el.type as (p: Record<string, unknown>) => unknown)(el.props));
      return expandTree(out, `${pathKey}/out`);
    }
    const children = el.props?.children;
    if (Array.isArray(children)) {
      const expanded = children.map((child, i) =>
        expandTree(child, `${pathKey}/${i}`),
      );
      return {
        type: el.type,
        props: { ...el.props, children: expanded },
      };
    }
    if (children && typeof children === "object") {
      return {
        type: el.type,
        props: { ...el.props, children: expandTree(children, `${pathKey}/0`) },
      };
    }
    return el;
  };

  const findElementByType = (
    el: MockElement | null,
    targetType: unknown,
  ): MockElement | null => {
    if (!el) return null;
    if (el.type === targetType) return el;
    const children = el.props?.children;
    if (Array.isArray(children)) {
      for (const child of children) {
        const hit = findElementByType(child as MockElement | null, targetType);
        if (hit) return hit;
      }
    } else if (children && typeof children === "object") {
      return findElementByType(children as MockElement, targetType);
    }
    return null;
  };

  return { reactMock, expandTree, findElementByType };
}
