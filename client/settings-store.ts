import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import {
  applyDesktopQaPatch,
  type DesktopQaDeciderPolicy,
  type DesktopQaOptions,
  type DesktopQaSettingsPatch,
} from "../shared/desktop-qa-settings.ts";
import {
  DEFAULT_TEAM_SETTINGS,
  SETTINGS_ID,
  teamSettings,
  teamSettingsSchema,
  type TeamSettingsValues,
} from "../shared/settings.ts";

type BoolResult = boolean;
type AsyncBool = Promise<BoolResult>;
type VoidResult = void;
type AsyncVoid = Promise<VoidResult>;

export type SettingsStoreStatus = "loading" | "ready" | "invalid" | "error";

export interface SettingsStoreSnapshot {
  readonly values: TeamSettingsValues;
  readonly revision: string | null;
  readonly status: SettingsStoreStatus;
  readonly loaded: boolean;
  readonly saving: boolean;
}

export type TeamSettingsPatchInput = Omit<
  Partial<TeamSettingsValues>,
  "desktopQA" | "desktopQAOptions" | "desktopQADeciderPolicy"
> & {
  desktopQA?: DesktopQaSettingsPatch;
  desktopQAOptions?: Partial<DesktopQaOptions>;
  desktopQADeciderPolicy?: Partial<DesktopQaDeciderPolicy>;
};

export type TeamSettingsPatch =
  | TeamSettingsPatchInput
  | ((current: TeamSettingsValues) => TeamSettingsPatchInput);

const rpcContracts = settingsRpc(teamSettings.id);

let boundClient: PluginClientContext | null = null;
let bindGeneration = 0;
let readSeq = 0;
let pendingWriteCount = 0;
let writeQueue: AsyncVoid = Promise.resolve();
let snapshot: SettingsStoreSnapshot = {
  values: DEFAULT_TEAM_SETTINGS,
  revision: null,
  status: "loading",
  loaded: false,
  saving: false,
};

const listeners = new Set<() => VoidResult>();

function safeParseTeamSettings(raw: unknown): TeamSettingsValues {
  const parsed = teamSettingsSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : DEFAULT_TEAM_SETTINGS;
}

function emit(): VoidResult {
  for (const listener of listeners) {
    listener();
  }
}

function setSnapshot(next: SettingsStoreSnapshot): VoidResult {
  snapshot = next;
  emit();
}

export function getSettingsStoreSnapshot(): SettingsStoreSnapshot {
  return snapshot;
}

export function subscribeSettingsStore(listener: () => VoidResult): () => VoidResult {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTeamSettingsStore(): SettingsStoreSnapshot {
  return useSyncExternalStore(
    subscribeSettingsStore,
    getSettingsStoreSnapshot,
    getSettingsStoreSnapshot,
  );
}

export function getBoundClient(): PluginClientContext | null {
  return boundClient;
}

export function openPluginSettings(screenId = SETTINGS_ID): VoidResult {
  boundClient?.openSettings(screenId);
}

export function syncSettingsSnapshot(
  values: TeamSettingsValues,
  revision: string,
): VoidResult {
  readSeq += 1;
  setSnapshot({
    values: safeParseTeamSettings(values),
    revision,
    status: "ready",
    loaded: true,
    saving: pendingWriteCount > 0,
  });
}

export async function refreshTeamSettings(): Promise<SettingsStoreSnapshot> {
  const client = boundClient;
  const generation = bindGeneration;
  if (!client) return snapshot;

  const seq = readSeq + 1;
  readSeq = seq;

  try {
    const result = await client.rpc(rpcContracts.read, {});
    if (generation !== bindGeneration || seq !== readSeq) return snapshot;

    if (result.status === "ready") {
      const parsed = teamSettingsSchema.safeParse(result.values ?? {});
      if (parsed.success) {
        setSnapshot({
          values: parsed.data,
          revision: result.revision,
          status: "ready",
          loaded: true,
          saving: snapshot.saving,
        });
      } else {
        setSnapshot({
          values: DEFAULT_TEAM_SETTINGS,
          revision: null,
          status: "invalid",
          loaded: true,
          saving: snapshot.saving,
        });
      }
    } else {
      setSnapshot({
        values: DEFAULT_TEAM_SETTINGS,
        revision: null,
        status: "invalid",
        loaded: true,
        saving: snapshot.saving,
      });
    }
  } catch (error) {
    if (generation === bindGeneration && seq === readSeq) {
      console.warn("[paseo-team-manager] Failed to read settings", error);
      if (snapshot.status !== "ready") {
        setSnapshot({
          ...snapshot,
          revision: null,
          status: "error",
          loaded: true,
        });
      }
    }
  }
  return snapshot;
}

export function patchTeamSettings(patchOrUpdater: TeamSettingsPatch): AsyncBool {
  const client = boundClient;
  const generation = bindGeneration;
  if (!client) return Promise.resolve(false);

  pendingWriteCount += 1;
  if (!snapshot.saving) {
    setSnapshot({ ...snapshot, saving: true });
  }

  const run = async (): AsyncBool => {
    try {
      if (generation !== bindGeneration || boundClient !== client) {
        return false;
      }

      const resolvePatch = (
        current: TeamSettingsValues,
      ): TeamSettingsPatchInput =>
        typeof patchOrUpdater === "function"
          ? patchOrUpdater(current)
          : patchOrUpdater;

      const tryWrite = async (): Promise<"saved" | "conflict" | "failed"> => {
        if (snapshot.status === "invalid") {
          return "failed";
        }
        if (snapshot.status !== "ready" || snapshot.revision === null) {
          await refreshTeamSettings();
        }
        if (
          generation !== bindGeneration ||
          snapshot.status !== "ready" ||
          snapshot.revision === null
        ) {
          return "failed";
        }

        const revision = snapshot.revision;
        const patch = resolvePatch(snapshot.values);
        let mergedValues: unknown;
        try {
          const {
            desktopQA,
            desktopQAOptions,
            desktopQADeciderPolicy,
            enableFreefallMcp,
            ...restPatch
          } = patch;
          const baseValues = {
            ...snapshot.values,
            ...restPatch,
          };
          if (
            desktopQA !== undefined ||
            desktopQAOptions !== undefined ||
            desktopQADeciderPolicy !== undefined ||
            enableFreefallMcp !== undefined
          ) {
            const definedOptionsPatch =
              desktopQAOptions !== undefined
                ? (Object.fromEntries(
                    Object.entries(desktopQAOptions).filter(
                      ([, value]) => value !== undefined,
                    ),
                  ) as DesktopQaSettingsPatch)
                : undefined;
            const definedPolicyPatch =
              desktopQADeciderPolicy !== undefined
                ? (Object.fromEntries(
                    Object.entries(desktopQADeciderPolicy).filter(
                      ([, value]) => value !== undefined,
                    ),
                  ) as NonNullable<
                    DesktopQaSettingsPatch["desktopQADeciderPolicy"]
                  >)
                : undefined;
            const nestedPolicyPatch = desktopQA?.desktopQADeciderPolicy;
            const mergedPolicyPatch =
              nestedPolicyPatch !== undefined ||
              definedPolicyPatch !== undefined
                ? {
                    ...(nestedPolicyPatch ?? {}),
                    ...(definedPolicyPatch ?? {}),
                  }
                : undefined;
            const effectiveDesktopQaPatch: DesktopQaSettingsPatch = {
              ...(desktopQA ?? {}),
              ...(definedOptionsPatch ?? {}),
              ...(mergedPolicyPatch !== undefined
                ? { desktopQADeciderPolicy: mergedPolicyPatch }
                : {}),
              ...(desktopQA?.enabled === undefined &&
              enableFreefallMcp !== undefined
                ? { enabled: enableFreefallMcp }
                : {}),
            };
            mergedValues = applyDesktopQaPatch(
              baseValues,
              effectiveDesktopQaPatch,
            );
          } else {
            mergedValues = baseValues;
          }
        } catch {
          return "failed";
        }
        const parsed = teamSettingsSchema.safeParse(mergedValues);
        if (!parsed.success) {
          return "failed";
        }

        const result = await client.rpc(rpcContracts.write, {
          revision,
          values: parsed.data,
        });
        if (generation !== bindGeneration) return "failed";

        if (result.status === "saved") {
          readSeq += 1;
          const savedParsed = teamSettingsSchema.safeParse(result.values ?? {});
          if (savedParsed.success) {
            setSnapshot({
              values: savedParsed.data,
              revision: result.revision,
              status: "ready",
              loaded: true,
              saving: pendingWriteCount > 1,
            });
            return "saved";
          }
          setSnapshot({
            values: DEFAULT_TEAM_SETTINGS,
            revision: null,
            status: "invalid",
            loaded: true,
            saving: pendingWriteCount > 1,
          });
          return "failed";
        }
        if (result.status === "conflict") {
          return "conflict";
        }
        return "failed";
      };

      const first = await tryWrite();
      if (first === "saved") return true;
      if (first === "conflict") {
        await refreshTeamSettings();
        if (
          generation !== bindGeneration ||
          snapshot.status !== "ready" ||
          snapshot.revision === null
        ) {
          return false;
        }
        const second = await tryWrite();
        if (second === "saved") return true;
      }
      return false;
    } catch (error) {
      if (generation === bindGeneration) {
        console.warn("[paseo-team-manager] Failed to update settings", error);
      }
      return false;
    } finally {
      if (generation === bindGeneration) {
        pendingWriteCount = Math.max(0, pendingWriteCount - 1);
        if (pendingWriteCount === 0 && snapshot.saving) {
          setSnapshot({ ...snapshot, saving: false });
        }
      }
    }
  };

  const task = writeQueue.then(run, run);
  writeQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

export function bindSettingsStore(client: PluginClientContext): () => VoidResult {
  bindGeneration += 1;
  readSeq += 1;
  pendingWriteCount = 0;
  writeQueue = Promise.resolve();
  const generation = bindGeneration;
  boundClient = client;
  setSnapshot({
    values: DEFAULT_TEAM_SETTINGS,
    revision: null,
    status: "loading",
    loaded: false,
    saving: false,
  });

  const abortController = new AbortController();
  let releaseObservation: (() => VoidResult | AsyncVoid) | null = null;

  void refreshTeamSettings();

  try {
    const observeEvents = client.paseo?.observeEvents;
    if (typeof observeEvents === "function") {
      const observation = observeEvents.call(
        client.paseo,
        ["status.plugin_settings_changed"],
        { signal: abortController.signal },
      );
      observation.subscribe({
        snapshot: () => {
          if (generation === bindGeneration) {
            void refreshTeamSettings();
          }
        },
        update: (message) => {
          if (generation !== bindGeneration) return;
          if (message.type !== "status") return;
          if (message.payload.status !== "plugin_settings_changed") return;
          const settingsId = message.payload.settingsId;
          if (typeof settingsId === "string" && settingsId !== teamSettings.id) {
            return;
          }
          void refreshTeamSettings();
        },
      });
      releaseObservation = () => observation.release();
    }
  } catch (error) {
    console.warn(
      "[paseo-team-manager] Could not observe plugin settings events; falling back to local sync",
      error,
    );
  }

  return () => {
    abortController.abort();
    if (releaseObservation) {
      void Promise.resolve(releaseObservation()).catch(() => {});
      releaseObservation = null;
    }
    if (generation === bindGeneration) {
      boundClient = null;
      bindGeneration += 1;
      readSeq += 1;
      pendingWriteCount = 0;
      writeQueue = Promise.resolve();
    }
  };
}
