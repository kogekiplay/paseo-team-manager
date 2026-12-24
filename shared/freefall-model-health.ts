import { z } from "zod";

export const ModelHealthStateSchema = z.enum([
  "available", "rate_limited", "quota_exhausted", "authentication_failed", "timeout",
  "provider_unavailable", "local_fallback", "unknown",
]);
export type ModelHealthState = z.infer<typeof ModelHealthStateSchema>;
const localReason = z.enum(["configured", "remote-failed", "unknown"]);
export const ModelHealthSchema = z.strictObject({
  state: ModelHealthStateSchema,
  localReason: localReason.optional(),
  retryAfterMs: z.number().nonnegative().optional(),
  elapsedMs: z.number().nonnegative().optional(),
  observedAt: z.int().nonnegative().optional(),
}).refine((item) => item.state !== "local_fallback" || item.localReason !== undefined);
export type ModelHealth = z.infer<typeof ModelHealthSchema>;

// Only a trusted adapter supplies these fields. Never copy raw messages or endpoint identifiers to the result.
export interface ModelHealthSignal {
  purpose?: "planner" | "decider" | "verification" | "risk" | "task" | "settle";
  source?: "provider" | "planner" | "decider" | "diagnostic" | "freefall_decide" | "answer" |
    "mcp" | "egress" | "system" | "permission" | "unknown";
  provider?: string;
  model?: string;
  httpStatus?: number;
  errorCode?: string;
  errorType?: string;
  retryAfter?: string | number;
  retryAfterMs?: number;
  elapsedMs?: number;
  backend?: string | null;
  observedAt?: number;
  success?: boolean;
  timedOut?: boolean;
  localReason?: ModelHealth["localReason"];
  message?: string;
}

function duration(value?: number) {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    ? value : undefined;
}

export function parseRetryAfterMs(value?: string | number, observedAt?: number): number | undefined {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return duration(Math.ceil(Number(text) * 1000));
  if (observedAt === undefined || duration(observedAt) === undefined ||
      !/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d\d:\d\d:\d\d GMT$/.test(text)) return;
  const date = Date.parse(text);
  if (!Number.isFinite(date) || new Date(date).toUTCString() !== text) return;
  return duration(Math.max(0, date - observedAt));
}

function remoteState(signal: ModelHealthSignal): ModelHealthState {
  const { httpStatus: status, source, purpose } = signal;
  if ((source && ["mcp", "egress", "system", "permission", "unknown"].includes(source)) ||
      purpose === "settle" || purpose === "task") return "unknown";
  const codes = [signal.errorCode, signal.errorType].map((item) => item?.trim().toLowerCase());
  const has = (...values: string[]) => values.some((value) => codes.includes(value));
  if (has("egress_denied", "permission_denied", "mcp_authentication_failed", "permission_missing")) return "unknown";
  const backend = signal.backend?.trim();
  const remoteBackend = backend && !["local", "unknown", "other"].includes(backend);
  const attributable = !!(signal.provider?.trim() || signal.model?.trim() || remoteBackend || source === "provider" ||
    source === "planner" || source === "decider");
  const quota = has("credit_balance_exhausted", "insufficient_quota") ||
    (attributable && /\b(?:credit_balance_exhausted|insufficient_quota)\b/i.test(signal.message ?? ""));
  if (signal.success === true && signal.backend !== "local") {
    return source !== "diagnostic" && attributable && !quota && !signal.timedOut && !codes.some(Boolean) &&
      (status === undefined || (status >= 200 && status < 300))
      ? "available" : "unknown";
  }
  if (quota) return "quota_exhausted";
  if (signal.timedOut && (purpose || source === "freefall_decide")) return "timeout";
  if (has("invalid_api_key", "invalid_key", "authentication_error")) return "authentication_failed";
  if (has("rate_limit_exceeded", "rate_limited", "too_many_requests")) return "rate_limited";
  if (!attributable) return "unknown";
  if (status === 401 || has("authentication_failed")) return "authentication_failed";
  if (status === 429) return "rate_limited";
  if (status === 408 || signal.timedOut || has("timeout", "request_timeout", "etimedout")) return "timeout";
  if ((status !== undefined && status >= 500 && status < 600) ||
      has("connection_error", "econnrefused", "provider_unavailable", "service_unavailable")) return "provider_unavailable";
  return "unknown";
}

export function classifyModelHealthSignal(signal: ModelHealthSignal): ModelHealth {
  const remote = remoteState(signal);
  const local = signal.backend === "local" || signal.localReason !== undefined;
  const state = local && remote !== "quota_exhausted" ? "local_fallback" : remote;
  const result: ModelHealth = { state };
  if (local) result.localReason = signal.localReason ?? (remote === "unknown" ? "unknown" : "remote-failed");
  const retry = duration(signal.retryAfterMs) ?? parseRetryAfterMs(signal.retryAfter, signal.observedAt);
  if (retry !== undefined && (state === "rate_limited" || state === "provider_unavailable")) result.retryAfterMs = retry;
  if (duration(signal.elapsedMs) !== undefined) result.elapsedMs = signal.elapsedMs;
  if (Number.isSafeInteger(signal.observedAt) && signal.observedAt! >= 0) result.observedAt = signal.observedAt;
  return result;
}

// Callers must key by service and authorization generation. Only real remote success clears quota.
export function mergeModelHealth(previous: ModelHealth | null | undefined, next: ModelHealth): ModelHealth {
  if (!previous) return next;
  if (previous.observedAt !== undefined && next.observedAt !== undefined) {
    if (previous.observedAt > next.observedAt) return previous;
    if (previous.observedAt === next.observedAt && previous.state === "quota_exhausted" && next.state === "available") {
      return previous;
    }
  }
  if (previous.state === "quota_exhausted" && next.state !== "available" && next.state !== "quota_exhausted") {
    return next.localReason ? { ...previous, localReason: next.localReason } : previous;
  }
  return next;
}
