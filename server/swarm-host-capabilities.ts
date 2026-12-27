import type { HostPaseoApi, HostProviderControlsInput, HostProviderSnapshotResult } from "./paseo-types.ts";
import { boundedRead } from "./swarm-scope.ts";

type Providers = HostPaseoApi["providers"];
type RawControls = Awaited<ReturnType<Providers["listControls"]>>;
type RawProvider = HostProviderSnapshotResult["entries"][number];

export interface SwarmHostCapabilities {
  cwd: string;
  entries: readonly RawProvider[];
  controls: NonNullable<RawControls["controls"]>;
  options: NonNullable<RawControls["options"]>;
  controlsStatus: "ready" | "unsupported" | "error";
}

export interface SwarmCapabilityRequest extends HostProviderControlsInput {
  timeoutMs?: number;
  signal?: AbortSignal;
}

// Share only an in-flight directory read. In particular a create hook must never
// inherit a completed plan-time snapshot, or the options of another draft.
const pending = new WeakMap<Providers, Map<string, Promise<RawProvider[]>>>();

async function readEntries(providers: Providers, cwd: string, timeoutMs: number): Promise<RawProvider[]> {
  const read = async (request: () => Promise<HostProviderSnapshotResult>) => {
    const snapshot = await boundedRead(request, undefined, timeoutMs);
    if ((snapshot.cwd != null && snapshot.cwd !== cwd) || !Array.isArray(snapshot.entries)) {
      throw new Error("Invalid provider snapshot");
    }
    return snapshot.entries;
  };
  try {
    return await read(() => providers.waitForReady({ cwd, timeoutMs }));
  } catch {
    // Older hosts and transient provider failures can still yield ready entries.
    return read(() => providers.snapshot({ cwd })).catch(() => []);
  }
}

function directoryRead(providers: Providers, cwd: string, timeoutMs: number) {
  let requests = pending.get(providers);
  if (!requests) {
    requests = new Map();
    pending.set(providers, requests);
  }
  const key = JSON.stringify([cwd, timeoutMs]);
  const active = requests.get(key);
  if (active) return active;
  const result = readEntries(providers, cwd, timeoutMs).finally(() => requests.delete(key));
  requests.set(key, result);
  return result;
}

/** The SDK expects a full provider/model selection, including any slashes inside the model ID. */
export async function readSwarmHostCapabilities(
  { providers }: Pick<HostPaseoApi, "providers">,
  { signal, timeoutMs = 3500, ...draft }: SwarmCapabilityRequest,
): Promise<SwarmHostCapabilities> {
  const { cwd, provider } = draft;
  const unavailable: SwarmHostCapabilities = { cwd, entries: [], controls: [], options: {}, controlsStatus: "error" };
  const slash = provider.indexOf("/");
  if (slash <= 0 || slash === provider.length - 1 || !cwd.trim() ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || signal?.aborted) return unavailable;
  try {
    // Cancellation belongs to this subscriber, never to the shared request.
    const entries = await boundedRead(() => directoryRead(providers, cwd, timeoutMs), signal, timeoutMs * 2);
    const result = { ...unavailable, entries: structuredClone(entries) };
    const providerId = provider.slice(0, slash);
    if (!entries.some(entry => entry.provider === providerId && entry.enabled !== false && entry.status === "ready")) {
      return result;
    }
    if (typeof providers.listControls !== "function") return { ...result, controlsStatus: "unsupported" };
    const details = await boundedRead(() => providers.listControls(draft), signal, timeoutMs).catch(() => null);
    if (!details || details.error != null || details.provider !== providerId ||
        (details.controls !== undefined && !Array.isArray(details.controls)) ||
        (details.options !== undefined && (!details.options || typeof details.options !== "object" ||
          Array.isArray(details.options)))) return result;
    return {
      ...result, controlsStatus: "ready",
      controls: structuredClone(details.controls ?? []), options: structuredClone(details.options ?? {}),
    };
  } catch {
    return unavailable;
  }
}
