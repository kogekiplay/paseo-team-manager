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

  const unsubscribe = registration.subscribe((state) => {
    if (disposed) return;
    status = state.status;
    if (state.status !== "ready") {
      onInvalid?.();
      return;
    }
    observedUpdate = true;
    hasValidSettings = true;
    const prev = settings;
    settings = state.values;
    if (initialized && !isDeepStrictEqual(prev, settings)) {
      for (const listener of listeners) listener(settings, prev);
    }
  });
  const ready = Promise.resolve().then(() => registration.read()).then((state) => {
    if (disposed || observedUpdate) return;
    // A later invalid event freezes desktop commands even when an older valid read completes.
    if (status !== "invalid") status = state.status;
    if (state.status === "ready") {
      settings = state.values;
      hasValidSettings = true;
    }
  }).catch(() => {
    if (!disposed && !observedUpdate) status = "invalid";
  }).finally(() => { initialized = true; });

  return {
    getSettings: () => settings,
    isReady: () => hasValidSettings,
    getStatus: () => status,
    waitReady: () => ready,
    subscribe(listener: SettingsListener) {
      if (!disposed) listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      await unsubscribe();
    },
  };
}
