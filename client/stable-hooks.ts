import {
  useCallback,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  type DependencyList,
} from "react";
import { createKeeper } from "./stable-data.ts";

/**
 * Returns the object from an earlier render for as long as `value` says the same, and
 * keeps every part that still does. See `createKeeper`.
 */
export function useStableValue<Value>(value: Value): Value {
  const [keep] = useState(() => createKeeper<Value>());
  return keep(value);
}

/** Like `useMemo`, but a new result that says the same as the last one is that last one. */
export function useStableMemo<Value>(
  create: () => Value,
  dependencies: DependencyList,
): Value {
  return useStableValue(useMemo(create, dependencies));
}

/**
 * Returns the same function every time. A call runs the `callback` of the last render
 * that React has committed, so use it for events and not while rendering.
 */
export function useStableCallback<Args extends readonly unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(callback);
  useInsertionEffect(() => {
    latest.current = callback;
  });
  return useCallback((...args: Args) => latest.current(...args), []);
}
