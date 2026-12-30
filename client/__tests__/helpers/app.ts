// What the app itself adds to a mounted view: its real wording, and moves to the background
// and back.
import assert from "node:assert/strict";
import { act, type createRenderer, type VChild } from "./renderer.ts";

export type Locale = "en" | "zh-CN";
type Params = Readonly<Record<string, unknown>>;

export function readWording(resource: unknown, key: string, params: Params = {}): string {
  const text = key
    .split(".")
    .reduce<unknown>((node, part) => (node as Params | undefined)?.[part], resource);
  assert.ok(typeof text === "string", `Missing wording for ${key}`);
  return text.replace(/\{\{(\w+)\}\}/g, (_placeholder, name: string) => {
    assert.notEqual(params[name], undefined, `Missing value ${name} for ${key}`);
    return String(params[name]);
  });
}

/** `useTranslation` with the texts that a reader sees. The one of the renderer gives keys. */
export function createUseTranslation(locale: Locale) {
  return ({ resources }: { readonly resources: Readonly<Record<Locale, unknown>> }) => ({
    locale,
    t: (key: string, params?: Params) => readWording(resources[locale], key, params),
  });
}

/** Tells every `AppState` listener of the view, as React Native does. */
export function setAppState(
  { modules, subscriptions }: ReturnType<typeof createRenderer>,
  next: "active" | "background",
): void {
  modules["react-native"].AppState.currentState = next;
  act(() => {
    for (const subscription of [...subscriptions]) {
      const { name, fn } = subscription as { name?: string; fn?: (state: string) => void };
      if (name === "change") fn?.(next);
    }
  });
}

/** The texts below a node, each on its own. */
export function readTexts(node: VChild): readonly string[] {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  return node && typeof node === "object" ? node.children.flatMap(readTexts) : [];
}
