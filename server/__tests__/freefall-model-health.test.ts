import assert from "node:assert/strict";
import { test } from "node:test";
import { FreefallModelHealthService, modelFailureSignal, type ModelIdentity } from "../freefall-model-health.ts";

const id: ModelIdentity = { service: "decider", provider: "openai", model: "gpt-6-luna", healthGeneration: 1 };
const remote = { source: "answer", backend: "openai:gpt-6-luna", success: true } as const;
const exhausted = { source: "provider", httpStatus: 429, errorCode: "insufficient_quota" } as const;

test("provider envelopes are attributed before classification and diagnostics exclude raw failures", () => {
  const models = new FreefallModelHealthService();
  for (const error of ["control request failed", { source: "egress", status: 401 },
    { source: "mcp", code: "insufficient_quota" }, { notes: ["openai insufficient_quota"] }]) {
    assert.equal(models.record(id, modelFailureSignal(error, "verification")).state, "unknown");
  }
  const quoted = modelFailureSignal("HTTP 429 / code = credit_balance_exhausted / type = insufficient_quota", "verification");
  assert.equal(models.record(id, quoted).state, "quota_exhausted");
  models.clear();
  const error = { source: "provider", httpStatus: 429,
    error: { code: "credit_balance_exhausted", message: "Bearer fake-test-value" } };
  const signal = modelFailureSignal(error, "verification");
  const status = models.record(id, signal);
  assert.equal(status.state, "quota_exhausted");
  assert.doesNotMatch(JSON.stringify({ signal, status }), /Bearer|fake-test-value/);
  assert.equal(models.snapshot({ ...id, service: "planner" }).state, "unknown");
  assert.equal(models.snapshot({ ...id, model: "another" }).state, "unknown");
});

test("retry-after, exponential delay, retry budget and lease deadline all gate a read-only permit", () => {
  let now = 500;
  const models = new FreefallModelHealthService({ now: () => now, random: () => 0 });
  models.record(id, modelFailureSignal({ source: "provider", status: 429, headers: { "Retry-After": "4" } }, "verification"));
  assert.equal(models.recheck(id), "still_blocked");
  assert.partialDeepStrictEqual(models.prepareVerificationPermit(id), { allowed: false, retryAt: 4500 });
  now += 4000;
  assert.equal(models.prepareVerificationPermit(id, { attempts: 1, maxRetries: 0 }).allowed, false);
  assert.equal(models.prepareVerificationPermit(id, { deadline: now }).allowed, false);
  const retry = models.prepareVerificationPermit(id, { attempts: 1 });
  assert.ok(retry.allowed);
  assert.equal(models.prepareVerificationPermit(id).allowed, false);
  models.record(id, { source: "provider", httpStatus: 503 }, retry.permit);
  assert.partialDeepStrictEqual(models.prepareVerificationPermit(id), { allowed: false, retryAt: 6500 });
  now += 2000;
  assert.equal(models.prepareVerificationPermit(id, { attempts: 2 }).allowed, false);
  const expired = models.prepareVerificationPermit(id, { deadline: now + 1 });
  assert.ok(expired.allowed);
  now++;
  const current = models.prepareVerificationPermit(id);
  assert.ok(current.allowed);
  assert.equal(models.record(id, remote, expired.permit).state, "provider_unavailable");
  assert.equal(models.record(id, remote, current.permit).state, "available");
});

test("manual half-open accepts only a real answer for this service, never an ordinary success or a local result", () => {
  const models = new FreefallModelHealthService();
  models.record(id, exhausted);
  assert.equal(models.record(id, remote).state, "quota_exhausted");
  for (const backend of ["local", "gemini:gemini-decision-2", "unknown"]) {
    assert.equal(models.recheck(id), "pending_authorized_check");
    const check = models.prepareVerificationPermit(id);
    assert.ok(check.allowed && check.permit.recheck);
    assert.equal(models.record(id, { ...remote, backend }, check.permit).state, "quota_exhausted");
    assert.equal(models.prepareVerificationPermit(id).allowed, false);
  }
  assert.equal(models.snapshot(id).localReason, "unknown");
  models.recheck(id);
  const check = models.prepareVerificationPermit(id);
  assert.ok(check.allowed);
  assert.equal(models.record(id, remote, check.permit).state, "available");
});

test("restart revokes stale permits, authorization change resets authentication and quota", () => {
  const models = new FreefallModelHealthService();
  const pending = models.prepareVerificationPermit(id);
  assert.ok(pending.allowed);
  const restarted = { ...id, healthGeneration: 2 };
  models.record(restarted, { source: "provider", httpStatus: 401 });
  models.record(id, remote, pending.permit);
  assert.equal(models.snapshot(restarted).state, "authentication_failed");
  assert.equal(models.prepareVerificationPermit(restarted).allowed, false);
  assert.equal(models.prepareVerificationPermit(id).allowed, false);
  models.record(restarted, exhausted);
  assert.equal(models.blocked({ ...restarted, healthGeneration: 3 }), true);
  assert.equal(models.blocked({ ...restarted, healthGeneration: 3, authorizationGeneration: 2 }), false);
  assert.equal(models.recheck({ ...restarted, healthGeneration: 3, service: "planner" }), "unavailable");
});
