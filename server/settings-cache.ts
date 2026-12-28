import type { PluginServerContext } from "@getpaseo/plugin/server";
import { isDeepStrictEqual } from "node:util";
import { parseTeamSettings, teamSettings, type TeamSettingsValues } from "../shared/settings.ts";

type SettingsListener = (next: TeamSettingsValues, prev: TeamSettingsValues) => void;

export function createSettingsCache(server: Pick<PluginServerContext, "registerSettings">, onInvalid?: () => void) {
  const registration = server.registerSettings(teamSettings);
  let settings = parseTeamSettings({});
  let observedUpdate = false;
  let hasValidSettings = false;
  let status: "loading" | "ready" | "invalid" = "loading";
  let disposed = false;
  let initialized = false;
  const listeners = new Set<SettingsListener>();
  const readyListeners = new Set<() => void>();

  function acceptSettings(values: TeamSettingsValues) {
    const becameReady = status !== "ready";
    status = "ready";
    hasValidSettings = true;
    const prev = settings;
    settings = values;
    if (becameReady) {
      for (const listener of readyListeners) listener();
    }
    if (initialized && !isDeepStrictEqual(prev, settings)) {
      for (const listener of listeners) listener(settings, prev);
    }
  }

  const unsubscribe = registration.subscribe((state) => {
    if (disposed) return;
    if (state.status !== "ready") {
      status = state.status;
      onInvalid?.();
      return;
    }
    observedUpdate = true;
    acceptSettings(state.values);
  });
  const ready = Promise.resolve().then(() => registration.read()).then((state) => {
    if (disposed || observedUpdate) return;
    // A later invalid event freezes desktop commands even when an older valid read completes.
    if (state.status !== "ready") status = state.status;
    else if (status === "invalid") {
      settings = state.values;
      hasValidSettings = true;
    } else acceptSettings(state.values);
  }).catch(() => {
    if (!disposed && !observedUpdate) status = "invalid";
  }).finally(() => { initialized = true; });

  return {
    getSettings: () => settings,
    isReady: () => hasValidSettings,
    getStatus: () => status,
    waitReady: () => ready,
    subscribeReady(listener: () => void) {
      if (!disposed) readyListeners.add(listener);
      return () => { readyListeners.delete(listener); };
    },
    subscribe(listener: SettingsListener) {
      if (!disposed) listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      readyListeners.clear();
      await unsubscribe();
    },
  };
}
