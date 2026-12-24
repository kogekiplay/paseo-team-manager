import { createHash } from "node:crypto";
import {
  classifyModelHealthSignal, mergeModelHealth, parseRetryAfterMs, type ModelHealth, type ModelHealthSignal,
} from "../shared/freefall-model-health.ts";

export interface ModelIdentity {
  service: "planner" | "decider";
  provider: string;
  model: string;
  healthGeneration: number;
  authorizationGeneration?: number;
}

interface Circuit {
  health: ModelHealth;
  pending: boolean;
  failures: number;
  retryAt: number;
  permit?: VerificationPermit;
}

export interface VerificationPermit {
  readonly expiresAt: number;
  readonly recheck: boolean;
}

function key(identity: ModelIdentity) {
  return createHash("sha256").update(JSON.stringify([identity.service, identity.provider, identity.model,
    identity.authorizationGeneration ?? 0])).digest("hex");
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const knownCodes = new Set([
  "egress_denied", "permission_denied", "mcp_authentication_failed", "permission_missing",
  "credit_balance_exhausted", "insufficient_quota", "invalid_api_key", "invalid_key", "authentication_error",
  "rate_limit_exceeded", "rate_limited", "too_many_requests", "authentication_failed", "timeout",
  "request_timeout", "etimedout", "connection_error", "econnrefused", "provider_unavailable", "service_unavailable",
]);

function knownCode(input: unknown) {
  const code = typeof input === "string" ? input.trim().toLowerCase() : "";
  return knownCodes.has(code) ? code : undefined;
}

// Only use the error envelope of a failed official call. Never mine prompts, notes or screenshots.
export function modelFailureSignal(output: unknown, purpose: "verification" | "planner" | "risk",
  observedAt = Date.now()): ModelHealthSignal {
  const root = fields(output);
  const error = { ...root, ...fields(root.error) };
  const message = [output, root.error, error.message].find(v => typeof v === "string") as string | undefined;
  const transport = /egress|mcp|permission|control request failed/i.test(message ?? "") ||
    [root.source, error.source].some(source => ["system", "mcp", "egress", "permission"].includes(String(source)));
  const code = knownCode(error.code);
  const type = knownCode(error.type);
  const retry = fields(error.headers)["retry-after"] ?? fields(error.headers)["Retry-After"] ?? error.retryAfter;
  const explicitQuota = /\b(?:code|type)\s*[=:]\s*["']?(credit_balance_exhausted|insufficient_quota)\b/i.exec(message ?? "");
  const provider = ["provider", "planner", "decider"].includes(String(error.source)) ||
    typeof error.provider === "string" || /\b(?:openai|gemini|luna|provider)\b/i.test(message ?? "") || !!explicitQuota;
  const status = error.httpStatus ?? error.status ?? error.status_code ??
    Number(/\bHTTP(?:\/[\d.]+)?\s+(\d{3})\b/i.exec(message ?? "")?.[1]);
  const retryAfterMs = typeof error.retryAfterMs === "number" ? error.retryAfterMs :
    parseRetryAfterMs(typeof retry === "number" || typeof retry === "string" ? retry : undefined, observedAt);
  return {
    purpose, source: transport ? "mcp" : provider ? "provider" : "freefall_decide",
    errorCode: code ?? knownCode(explicitQuota?.[1]), errorType: type,
    httpStatus: typeof status === "number" && Number.isInteger(status) && status >= 100 && status < 600 ? status : undefined,
    retryAfterMs,
    elapsedMs: typeof error.elapsedMs === "number" ? error.elapsedMs : undefined,
    timedOut: !transport && /timed? ?out|timeout/i.test(message ?? ""),
    // Only pass explicit provider codes through the classifier.
    message: provider ? message?.match(/\b(?:credit_balance_exhausted|insufficient_quota)\b/i)?.[0] : undefined,
  };
}

// One instance per daemon. A Brain restart revokes outstanding permits, not an established
// remote quota/authentication failure. A changed authorization generation starts a new circuit.
export class FreefallModelHealthService {
  private readonly circuits = new Map<string, Circuit>();
  private generation = 0;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(options: { now?: () => number; random?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  setGeneration(generation: number) {
    if (generation <= this.generation) return;
    this.generation = generation;
    for (const circuit of this.circuits.values()) {
      circuit.permit = undefined;
      circuit.pending = false;
      if (!["quota_exhausted", "authentication_failed", "rate_limited"].includes(circuit.health.state)) {
        circuit.health = { state: "unknown" };
        circuit.failures = circuit.retryAt = 0;
      }
    }
  }

  private circuit(identity: ModelIdentity) {
    this.setGeneration(identity.healthGeneration);
    const id = key(identity);
    let circuit = this.circuits.get(id);
    if (!circuit) {
      circuit = { health: { state: "unknown" }, pending: false, failures: 0, retryAt: 0 };
      this.circuits.set(id, circuit);
    }
    if (circuit.permit && circuit.permit.expiresAt <= this.now()) circuit.permit = undefined;
    return circuit;
  }

  snapshot(identity: ModelIdentity): ModelHealth {
    return { ...this.circuit(identity).health };
  }

  recheck(identity: ModelIdentity) {
    const circuit = this.circuit(identity);
    if (identity.healthGeneration !== this.generation) return "unavailable";
    // A planner check uses a real business submission, never a synthetic or unsolicited task.
    if (identity.service === "planner" && !this.blocked(identity)) return "unavailable";
    if (circuit.retryAt > this.now()) return "still_blocked";
    if (circuit.permit && !circuit.permit.recheck) return "still_blocked";
    if (!circuit.permit) circuit.pending = true;
    return "pending_authorized_check";
  }

  pendingRecheck(identity: ModelIdentity) {
    const circuit = this.circuit(identity);
    return identity.healthGeneration === this.generation && circuit.pending;
  }

  blocked(identity: ModelIdentity) {
    const c = this.circuit(identity);
    return identity.healthGeneration !== this.generation || !!c.permit || c.retryAt > this.now() ||
      ["quota_exhausted", "authentication_failed", "local_fallback"].includes(c.health.state);
  }

  preparePlannerSubmission(identity: ModelIdentity, deadline: number) {
    const circuit = this.circuit(identity);
    const now = this.now();
    if (identity.service !== "planner" || identity.healthGeneration !== this.generation ||
        deadline <= now || circuit.permit || circuit.retryAt > now) return { allowed: false } as const;
    if (!circuit.pending) return { allowed: !this.blocked(identity), permit: undefined };
    const permit = Object.freeze({ expiresAt: Math.min(deadline, now + 30_000), recheck: true });
    circuit.pending = false;
    circuit.permit = permit;
    return { allowed: true, permit } as const;
  }

  prepareVerificationPermit(identity: ModelIdentity, options: { deadline?: number; attempts?: number; maxRetries?: 0 | 1 } = {}) {
    const circuit = this.circuit(identity);
    const now = this.now();
    const expiresAt = Math.min(options.deadline ?? Infinity, now + 30_000);
    const fail = (reason: string) => ({ allowed: false, reason, retryAt: circuit.retryAt > now ? circuit.retryAt : null } as const);
    if (identity.healthGeneration !== this.generation || identity.service !== "decider" || expiresAt <= now)
      return fail("unavailable");
    if (circuit.permit) return fail("verification-pending");
    if (circuit.retryAt > now || (!circuit.pending && this.blocked(identity))) return fail(circuit.health.state);
    if (!circuit.pending && (options.attempts ?? 0) > 0 &&
        ((options.attempts ?? 0) > (options.maxRetries ?? 1) ||
         !["timeout", "rate_limited", "provider_unavailable"].includes(circuit.health.state))) return fail("retry-exhausted");
    const permit = Object.freeze({ expiresAt, recheck: circuit.pending });
    circuit.pending = false;
    circuit.permit = permit;
    return { allowed: true, permit } as const;
  }

  cancel(identity: ModelIdentity, permit: VerificationPermit) {
    const circuit = this.circuit(identity);
    if (circuit.permit === permit) circuit.permit = undefined;
  }

  record(identity: ModelIdentity, signal: ModelHealthSignal, permit?: VerificationPermit): ModelHealth {
    const circuit = this.circuit(identity);
    const previous = circuit.health;
    if (identity.healthGeneration !== this.generation || (permit && circuit.permit !== permit)) return { ...previous };
    const now = this.now();
    const next = classifyModelHealthSignal({ ...signal, observedAt: signal.observedAt ?? now });
    if (permit) circuit.permit = undefined;
    if ((next.observedAt ?? now) < (previous.observedAt ?? 0)) return { ...previous };
    const latched = previous.state === "quota_exhausted" || previous.state === "authentication_failed";
    const recovered = permit?.recheck && next.state === "available" &&
      (identity.service === "planner" ? signal.source === "planner" && signal.purpose === "planner" :
        signal.source === "answer" && signal.backend === identity.provider + ":" + identity.model);
    if (latched && !recovered && next.state !== "quota_exhausted") {
      if (next.localReason) circuit.health = { ...previous, localReason: next.localReason };
    } else {
      circuit.health = recovered ? next : mergeModelHealth(previous, next);
    }
    if (["rate_limited", "timeout", "provider_unavailable"].includes(next.state)) {
      const delay = Math.min(30_000, Math.ceil(1000 * 2 ** Math.min(circuit.failures++, 5) * (1 + this.random() / 4)));
      circuit.retryAt = Math.max(circuit.retryAt, now + (next.retryAfterMs ?? delay));
    } else if (circuit.health.state === "available") {
      circuit.retryAt = circuit.failures = 0;
    }
    if (!permit && ["quota_exhausted", "authentication_failed"].includes(next.state)) {
      circuit.pending = false;
      circuit.permit = undefined;
    }
    return { ...circuit.health };
  }

  clear() {
    this.circuits.clear();
    this.generation = 0;
  }
}
