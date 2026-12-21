import { useSyncExternalStore } from "react";

const inFlightSessionIds = new Set<string>();
const lockListeners = new Set<() => void>();
const refreshListeners = new Map<string, Set<() => void>>();

function normalizeAgentId(agentId: string | null | undefined): string {
  return typeof agentId === "string" ? agentId.trim() : "";
}

function emitLockChange(): void {
  for (const listener of lockListeners) {
    listener();
  }
}

export function isSessionActionLocked(
  agentId: string | null | undefined,
): boolean {
  const key = normalizeAgentId(agentId);
  return key.length > 0 && inFlightSessionIds.has(key);
}

export function subscribeSessionActionLocks(listener: () => void): () => void {
  lockListeners.add(listener);
  return () => {
    lockListeners.delete(listener);
  };
}

export function tryAcquireSessionActionLock(
  agentId: string | null | undefined,
): (() => void) | null {
  const key = normalizeAgentId(agentId);
  if (!key || inFlightSessionIds.has(key)) {
    return null;
  }
  inFlightSessionIds.add(key);
  emitLockChange();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (inFlightSessionIds.delete(key)) {
      emitLockChange();
    }
  };
}

export async function runWithSessionActionLock<T>(
  agentId: string | null | undefined,
  task: () => Promise<T> | T,
): Promise<
  { readonly acquired: true; readonly value: T } | { readonly acquired: false }
> {
  const release = tryAcquireSessionActionLock(agentId);
  if (!release) {
    return { acquired: false };
  }
  try {
    const value = await task();
    return { acquired: true, value };
  } finally {
    release();
  }
}

export function useIsSessionActionLocked(
  agentId: string | null | undefined,
): boolean {
  const key = normalizeAgentId(agentId);
  return useSyncExternalStore(
    subscribeSessionActionLocks,
    () => (key ? inFlightSessionIds.has(key) : false),
    () => false,
  );
}

export function subscribeSessionStateRefresh(
  agentId: string,
  listener: () => void,
): () => void {
  const key = normalizeAgentId(agentId);
  if (!key) return () => {};
  let listeners = refreshListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    refreshListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = refreshListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      refreshListeners.delete(key);
    }
  };
}

export function notifySessionStateRefresh(
  agentId: string | null | undefined,
): void {
  const key = normalizeAgentId(agentId);
  if (!key) return;
  const listeners = refreshListeners.get(key);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}
