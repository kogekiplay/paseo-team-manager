import { isDeepStrictEqual } from "node:util";
import type { HostPaseoApi, HostProviderControlsInput, HostProviderSnapshotResult } from "./paseo-types.ts";
import { boundedRead } from "./swarm-scope.ts";

type Providers = HostPaseoApi["providers"];
type RawControls = Awaited<ReturnType<Providers["listControls"]>>;
type RawProvider = HostProviderSnapshotResult["entries"][number];

const DIRECTORY_TIMEOUT_MS = 3500;
const CONTROLS_TIMEOUT_MS = 8000;

export type SwarmCapabilityFailureReason =
  | "INVALID_REQUEST" | "ABORTED" | "DEADLINE_EXCEEDED"
  | "SNAPSHOT_TIMEOUT" | "SNAPSHOT_ERROR" | "INVALID_SNAPSHOT" | "PROVIDER_UNAVAILABLE"
  | "CONTROLS_UNSUPPORTED" | "CONTROLS_TIMEOUT" | "CONTROLS_ERROR" | "INVALID_CONTROLS" | "PROVIDER_MISMATCH";

export interface SwarmHostCapabilities {
  cwd: string;
  entries: readonly RawProvider[];
  controls: NonNullable<RawControls["controls"]>;
  options: NonNullable<RawControls["options"]>;
  controlsStatus: "ready" | "unsupported" | "error";
  failureReason?: SwarmCapabilityFailureReason;
}

export interface SwarmCapabilityRequest extends HostProviderControlsInput {
  timeoutMs?: number;
  /** Absolute time in milliseconds, shared by discovery, controls and any retry. */
  deadlineMs?: number;
  signal?: AbortSignal;
  /** Only concurrent probes within one authorization may share an SDK call. */
  authorizationScope?: object;
}

interface Probe {
  providers: Providers;
  signal?: AbortSignal;
  deadlineMs: number;
  authorizationScope?: object;
}

interface Pending<T> {
  scope?: object;
  key: unknown;
  request: Promise<T>;
  subscribers: number;
}

const directories = new WeakMap<Providers, Set<Pending<HostProviderSnapshotResult>>>();
const controls = new WeakMap<Providers, Set<Pending<RawControls>>>();

function stopped({ signal, deadlineMs }: Probe): SwarmCapabilityFailureReason | undefined {
  if (signal?.aborted) return "ABORTED";
  if (Date.now() >= deadlineMs) return "DEADLINE_EXCEEDED";
}

// Only the SDK promise is shared. Each subscriber owns its deadline and abort
// listener. Drop a detached promise even if the underlying SDK call hangs.
async function sharedRead<T>(
  pool: WeakMap<Providers, Set<Pending<T>>>, probe: Probe, key: unknown, timeoutMs: number, read: () => Promise<T>,
) {
  const { providers, authorizationScope, signal, deadlineMs } = probe;
  const remaining = Math.min(timeoutMs, deadlineMs - Date.now());
  if (signal?.aborted || remaining <= 0) return { timedOut: true } as const;
  let active = pool.get(providers);
  if (!active) {
    active = new Set();
    pool.set(providers, active);
  }
  let pending = [...active].find(item => item.scope === authorizationScope && isDeepStrictEqual(item.key, key));
  if (!pending) {
    const item = { key, scope: authorizationScope, subscribers: 0, request: Promise.resolve().then(read) };
    active.add(item);
    const clear = () => active.delete(item);
    item.request.then(clear, clear);
    pending = item;
  }
  pending.subscribers++;
  try {
    return await boundedRead(() => pending.request.then(value => ({ value }), error => ({ error })), signal, remaining);
  } catch {
    return { timedOut: true } as const;
  } finally {
    if (--pending.subscribers === 0) active.delete(pending);
  }
}

async function readEntries(probe: Probe, cwd: string, timeoutMs: number) {
  const { providers, deadlineMs } = probe;
  const wait = { cwd, timeoutMs: Math.min(timeoutMs, deadlineMs - Date.now()) };
  let result = await sharedRead(directories, probe, wait, timeoutMs, () => providers.waitForReady(wait));
  const valid = (snapshot: HostProviderSnapshotResult) =>
    (snapshot?.cwd == null || snapshot.cwd === cwd) && Array.isArray(snapshot?.entries) &&
    snapshot.entries.every(entry => typeof entry?.provider === "string");
  // Older hosts and transient discovery failures can still yield a ready snapshot.
  if (!stopped(probe) && typeof providers.snapshot === "function" && !("value" in result && valid(result.value))) {
    result = await sharedRead(directories, probe, { cwd }, timeoutMs, () => providers.snapshot({ cwd }));
  }
  if ("timedOut" in result) return "SNAPSHOT_TIMEOUT";
  if ("error" in result) return "SNAPSHOT_ERROR";
  if (!valid(result.value)) return "INVALID_SNAPSHOT";
  return structuredClone(result.value.entries);
}

function controlFailure(error: unknown) {
  const reason = error as { code?: unknown; message?: unknown; name?: unknown; status?: unknown } | null;
  const message = typeof error === "string" ? error : reason?.message;
  if (reason?.name === "AbortError") return "ABORTED";
  if (reason?.name === "TimeoutError" || reason?.code === "ETIMEDOUT" || reason?.status === 408 ||
      (typeof message === "string" && /\b(timeout|timed out|ETIMEDOUT)\b/i.test(message))) return "CONTROLS_TIMEOUT";
  if ([502, 503, 504].includes(Number(reason?.status)) ||
      ["ECONNRESET", "EAI_AGAIN", "EPIPE"].includes(String(reason?.code)) ||
      (typeof message === "string" && /\b(temporarily unavailable|connection reset|ECONNRESET)\b/i.test(message))) {
    return "TRANSIENT";
  }
  return "CONTROLS_ERROR";
}

async function readControls(probe: Probe, draft: HostProviderControlsInput, providerId: string, timeoutMs: number) {
  const { providers, deadlineMs } = probe;
  const end = Math.min(deadlineMs, Date.now() + Math.min(timeoutMs, CONTROLS_TIMEOUT_MS));
  for (let attempt = 0; ; attempt++) {
    const result = await sharedRead(controls, probe, draft, end - Date.now(), () => providers.listControls(draft));
    const interrupted = stopped(probe);
    if (interrupted) return interrupted;
    if ("timedOut" in result || Date.now() >= end) return "CONTROLS_TIMEOUT";
    if ("value" in result) {
      if (!result.value || typeof result.value !== "object") return "INVALID_CONTROLS";
      if (result.value.provider !== providerId) return "PROVIDER_MISMATCH";
      if (result.value.error == null) return result.value;
    }
    const reason = controlFailure("error" in result ? result.error : result.value.error);
    if (attempt === 0 && (reason === "TRANSIENT" || reason === "CONTROLS_TIMEOUT")) continue;
    return reason === "TRANSIENT" ? "CONTROLS_ERROR" : reason;
  }
}

/** The SDK expects a full provider/model selection, including any slashes inside the model ID. */
export async function readSwarmHostCapabilities(
  { providers }: Pick<HostPaseoApi, "providers">,
  { signal, timeoutMs, deadlineMs, authorizationScope, ...draft }: SwarmCapabilityRequest,
): Promise<SwarmHostCapabilities> {
  const { cwd, provider } = draft;
  const probe = { providers, signal, deadlineMs: deadlineMs ?? Infinity, authorizationScope };
  let entries: RawProvider[] = [];
  const failed = (failureReason: SwarmCapabilityFailureReason): SwarmHostCapabilities => ({
    cwd, entries, controls: [], options: {}, failureReason,
    controlsStatus: failureReason === "CONTROLS_UNSUPPORTED" ? "unsupported" : "error",
  });
  const slash = typeof provider === "string" ? provider.indexOf("/") : -1;
  if (slash <= 0 || !provider.slice(0, slash).trim() || !provider.slice(slash + 1).trim() ||
      typeof cwd !== "string" || !cwd.trim() ||
      (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) ||
      (deadlineMs !== undefined && !Number.isSafeInteger(deadlineMs))) return failed("INVALID_REQUEST");
  const interrupted = stopped(probe);
  if (interrupted) return failed(interrupted);
  try {
    const selection = structuredClone(draft);
    const directory = await readEntries(probe, cwd, timeoutMs ?? DIRECTORY_TIMEOUT_MS);
    const stop = stopped(probe);
    if (stop) return failed(stop);
    if (typeof directory === "string") return failed(directory);
    entries = directory;
    const providerId = provider.slice(0, slash);
    const matches = entries.filter(entry => entry.provider === providerId);
    if (matches.length !== 1 || matches[0].enabled === false || matches[0].status !== "ready") {
      return failed("PROVIDER_UNAVAILABLE");
    }
    if (typeof providers.listControls !== "function") return failed("CONTROLS_UNSUPPORTED");
    const details = await readControls(probe, selection, providerId, timeoutMs ?? CONTROLS_TIMEOUT_MS);
    if (typeof details === "string") return failed(details);
    if ((details.controls !== undefined && (!Array.isArray(details.controls) ||
          details.controls.some(control => typeof control?.key !== "string" || !control.key.trim()) ||
          new Set(details.controls.map(control => control.key)).size !== details.controls.length)) ||
        (details.options !== undefined && (!details.options || typeof details.options !== "object" ||
          Array.isArray(details.options)))) return failed("INVALID_CONTROLS");
    return {
      cwd, entries, controlsStatus: "ready",
      controls: structuredClone(details.controls ?? []), options: structuredClone(details.options ?? {}),
    };
  } catch {
    return failed(entries.length ? "INVALID_CONTROLS" : "INVALID_SNAPSHOT");
  }
}
