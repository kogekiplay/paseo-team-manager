import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { HostPaseoApi, HostProviderControlsInput } from "../paseo-types.ts";
import { readSwarmHostCapabilities, type SwarmCapabilityRequest } from "../swarm-host-capabilities.ts";

const draft = { cwd: "/repo", provider: "alpha/org/model" };
const ready = { provider: "alpha", options: { plan_mode: true } };
const entry = { provider: "alpha", status: "ready" };

function fixture(controls: (request: HostProviderControlsInput) => Promise<unknown>) {
  const calls: HostProviderControlsInput[] = [];
  const directories: string[] = [];
  const providers = {
    async waitForReady({ cwd }: { cwd: string }) {
      directories.push(cwd);
      return { cwd, entries: [entry] };
    },
    listControls(request: HostProviderControlsInput) {
      calls.push(request);
      return controls(request);
    },
  };
  const paseo = { providers } as unknown as HostPaseoApi;
  const read = (patch: Partial<SwarmCapabilityRequest> = {}) => readSwarmHostCapabilities(paseo, { ...draft, ...patch });
  return { calls, directories, providers, read };
}

test("listControls gets 8000 ms even when discovery is fast, and never reuses a timed out request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let release!: () => void;
  const { read, calls } = fixture(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return ready;
  });
  const slow = read();
  await flush();
  t.mock.timers.tick(7999);
  release();
  assert.equal((await slow).controlsStatus, "ready");
  const hung = read();
  await flush();
  t.mock.timers.tick(8000);
  assert.equal((await hung).failureReason, "CONTROLS_TIMEOUT");
  const fresh = read();
  await flush();
  assert.equal(calls.length, 3);
  release();
  assert.equal((await fresh).controlsStatus, "ready");
});

test("subscriber deadlines and aborts are independent and never reach the SDK draft", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  let release!: () => void;
  const { read, calls } = fixture(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return ready;
  });
  const controller = new AbortController();
  const scope = {};
  const aborted = read({ signal: controller.signal, authorizationScope: scope });
  const early = read({ deadlineMs: 1050, authorizationScope: scope });
  const late = read({ deadlineMs: 1100, authorizationScope: scope });
  await flush();
  assert.deepEqual(calls, [draft]);
  controller.abort();
  assert.equal((await aborted).failureReason, "ABORTED");
  t.mock.timers.tick(50);
  assert.equal((await early).failureReason, "DEADLINE_EXCEEDED");
  release();
  assert.equal((await late).controlsStatus, "ready");
});

test("coalescing keys cover the complete immutable draft, host and authorization, only while in flight", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const controls = async () => { await pending; return ready; };
  const { calls, directories, read } = fixture(controls);
  const other = fixture(controls);
  const providerOptions = { nested: { a: 1, b: 2 } };
  const scope = {};
  const request = { modeId: "limited", providerOptions, authorizationScope: scope };
  const reads = [
    read(request), read({ ...request, providerOptions: { nested: { b: 2, a: 1 } } }),
    read({ ...request, modeId: "different" }), read({ ...request, cwd: "/else" }),
    read({ ...request, provider: "alpha/org/model2" }), read({ ...request, thinkingOptionId: "high" }),
    read({ ...request, providerOptions: { nested: { a: 2, b: 1 } } }),
    read({ ...request, featureValues: { x: true } }), read({ ...request, authorizationScope: {} }),
    other.read(request),
  ];
  providerOptions.nested.a = 9;
  await flush();
  assert.equal(calls.length, 8);
  assert.equal(other.calls.length, 1);
  assert.equal(directories.length, 3);
  assert.deepEqual(calls[0].providerOptions, { nested: { a: 1, b: 2 } });
  release();
  const results = await Promise.all(reads);
  assert.ok(results.every(result => result.controlsStatus === "ready"));
  results[0].options.plan_mode = false;
  assert.deepEqual(results[1].options, ready.options);
  await read(request);
  assert.equal(calls.length, 9);
});

test("identical calls share one transient retry, bounded by the original controls budget", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const recovered = fixture(async () => {
    if (recovered.calls.length === 1) throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
    return ready;
  });
  const results = await Promise.all([recovered.read(), recovered.read()]);
  assert.ok(results.every(result => result.controlsStatus === "ready"));
  assert.equal(recovered.calls.length, 2);

  const unavailable = fixture(async () => ({ provider: "alpha", error: "temporarily unavailable" }));
  assert.equal((await unavailable.read()).failureReason, "CONTROLS_ERROR");
  assert.equal(unavailable.calls.length, 2);

  const delayed = fixture(async () => {
    await new Promise(resolve => setTimeout(resolve, 7000));
    throw new Error("timed out");
  });
  const probe = delayed.read();
  await flush();
  t.mock.timers.tick(7000);
  await flush();
  assert.equal(delayed.calls.length, 2);
  t.mock.timers.tick(1000);
  assert.equal((await probe).failureReason, "CONTROLS_TIMEOUT");
});

test("permanent, malformed and mismatched controls are terminal and never expose provider errors", async () => {
  const cases = [
    [async () => { throw new Error("private denial"); }, "CONTROLS_ERROR"],
    [async () => ({ provider: "alpha", error: "private denial" }), "CONTROLS_ERROR"],
    [async () => ({ provider: "wrong", error: "timeout" }), "PROVIDER_MISMATCH"],
    [async () => ({ ...ready, options: [] }), "INVALID_CONTROLS"],
    [async () => ({ ...ready, controls: [{ key: "plan_mode" }, { key: "plan_mode" }] }), "INVALID_CONTROLS"],
    [async () => null, "INVALID_CONTROLS"],
  ] as const;
  for (const [controls, reason] of cases) {
    const { read, calls } = fixture(controls);
    const result = await read();
    assert.equal(result.failureReason, reason);
    assert.equal(result.controlsStatus, "error");
    assert.deepEqual(result.options, {});
    assert.doesNotMatch(JSON.stringify(result), /private denial/);
    assert.equal(calls.length, 1);
  }
});

test("invalid requests, expired discovery, ambiguous providers and unsupported controls fail closed", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { read, providers, directories, calls } = fixture(async () => ready);
  assert.equal((await read({ timeoutMs: 0 })).failureReason, "INVALID_REQUEST");
  assert.equal((await read({ provider: "alpha/" })).failureReason, "INVALID_REQUEST");
  const controller = new AbortController();
  controller.abort();
  assert.equal((await read({ signal: controller.signal })).failureReason, "ABORTED");
  assert.equal((await read({ deadlineMs: 999 })).failureReason, "DEADLINE_EXCEEDED");
  assert.equal(directories.length, 0);
  Object.assign(providers, { waitForReady: () => new Promise(() => {}) });
  const expired = read({ deadlineMs: 1010 });
  await flush();
  t.mock.timers.tick(10);
  assert.equal((await expired).failureReason, "DEADLINE_EXCEEDED");
  Object.assign(providers, { waitForReady: async () => ({ cwd: "/else", entries: [entry] }) });
  assert.equal((await read()).failureReason, "INVALID_SNAPSHOT");
  Object.assign(providers, { snapshot: async () => ({ entries: [entry, entry] }) });
  assert.equal((await read()).failureReason, "PROVIDER_UNAVAILABLE");
  Object.assign(providers, { snapshot: async () => ({ entries: [entry] }), listControls: undefined });
  const result = await read();
  assert.equal(result.controlsStatus, "unsupported");
  assert.equal(result.failureReason, "CONTROLS_UNSUPPORTED");
  assert.equal(calls.length, 0);
});
