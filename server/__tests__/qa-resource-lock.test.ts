import test from "node:test";
import assert from "node:assert/strict";
import {
  QaResourceLock, normalizeQaDevice, type QaDeviceResource, type QaLockStatus, type QaResourceLease,
} from "../qa-resource-lock.ts";

const ios = { kind: "ios-simulator", deviceId: "A1B2C3D4-0123-4567-890A-1234567890AB" } as const;
const android = { kind: "android-emulator", deviceId: "emulator-5554" } as const;
const request = (ownerAgentId: string, desktopLock: boolean, deviceResource?: QaDeviceResource) =>
  ({ ownerAgentId, desktopLock, deviceResource });
function lease(s: QaLockStatus, expected: "held" | "recovering" = "held"): QaResourceLease {
  if (s.status !== expected) assert.fail(`expected ${expected} got ${s.status}`);
  return s;
}
function fixture() {
  let clock = 1000, id = 0;
  const lock = new QaResourceLock({ now: () => clock, ttlMs: 100, ticketTtlMs: 300, leaseToken: () => String(++id) });
  return { lock, advance: (ms: number) => { clock += ms; } };
}

test("stable identifiers reject aliases and normalize UDID case", () => {
  for (const kind of ["ios-simulator", "android-emulator"] as const)
    for (const deviceId of ["", " ", "booted", "any", "default", "iPhone 22", "Pixel", "123", " emulator-5554", "emulator-0", "999.2.3.4:9"]) {
      assert.throws(() => normalizeQaDevice({ kind, deviceId }), /invalid-device/);
    }
  assert.deepEqual(normalizeQaDevice({ ...ios, deviceId: ios.deviceId.toLowerCase() }), ios);
  assert.deepEqual(normalizeQaDevice(android), android);
  assert.equal(normalizeQaDevice({ ...android, deviceId: "127.0.0.1:5555" }).deviceId, "127.0.0.1:5555");
});

test("atomic grant, desktop FIFO and independent Web, iOS and Android channels", () => {
  const { lock, advance } = fixture();
  const direct = lease(lock.acquire(request("direct", false, ios)));
  assert.equal(lock.acquire(request("combined", true, { ...ios, deviceId: ios.deviceId.toLowerCase() })).status, "queued");
  assert.equal(lock.acquire(request("desktop", true)).status, "queued");
  lease(lock.acquire(request("android", false, android)));
  lease(lock.acquire(request("web", false)));
  lease(lock.acquire(request("other-ios", false, { ...ios, deviceId: ios.deviceId.replace("A1", "B2") })));
  assert.deepEqual(lock.getProtectedAgentIds(), new Set(["direct", "combined", "desktop", "web", "android", "other-ios"]));
  advance(10);
  assert.equal(lock.release(direct), true);
  const combined = lease(lock.status("combined"));
  assert.equal(combined.queueWaitMs, 10);
  assert.equal(lock.status("desktop").status, "queued");
  assert.equal(lock.acquire(request("later", false, ios)).status, "queued");
  assert.ok(lock.release(combined));
  lease(lock.status("desktop"));
  lease(lock.status("later"));
  lock.dispose();
  assert.equal(lock.getProtectedAgentIds().size, 0);
});

test("a pending desktop applicant does not hold a device while waiting for the desktop", () => {
  const { lock } = fixture();
  const first = lease(lock.acquire(request("desktop", true)));
  lock.acquire(request("combined", true, android));
  const direct = lease(lock.acquire(request("direct", false, android)));
  lock.acquire(request("last", true));
  lock.release(first);
  assert.equal(lock.status("combined").status, "queued");
  assert.equal(lock.status("last").status, "queued");
  lock.release(direct);
  const combined = lease(lock.status("combined"));
  lock.release(combined);
  lease(lock.status("last"));
  lock.dispose();
});

test("renewal, expiry, guarded recovery and stale generation rejection", () => {
  const { lock, advance } = fixture();
  const a = lease(lock.acquire(request("a", true, android)));
  lock.acquire(request("b", true));
  lock.acquire(request("c", false, android));
  advance(70);
  assert.equal(lock.renew(a)?.expiresAt, 1170);
  advance(31);
  assert.ok(lock.isHeld(a));
  advance(69);
  assert.equal(lock.renew(a), null);
  assert.ok(a.signal.aborted);
  const b = lease(lock.status("b"), "recovering");
  const c = lease(lock.status("c"), "recovering");
  assert.equal(lock.isHeld(b), false);
  assert.equal(lock.release(a), false);
  assert.equal(lock.finishRecovery({ ...b, leaseToken: "stale" }), null);
  const next = lock.finishRecovery(b)!;
  assert.ok(next.generation > b.generation);
  assert.equal(b.signal.aborted, true);
  assert.equal(next.signal.aborted, false);
  assert.equal(lock.release(b), false);
  assert.equal(lock.isHeld(next), true);
  assert.equal(lock.isHeld(c), false);
  assert.equal(lock.release(next, { recovering: true }), true);
  lease(lock.acquire(request("d", true)), "recovering");
  lock.dispose();
});

test("abort and cancellation remove queued agents, invalidate active work and preserve recovery", () => {
  const { lock } = fixture();
  const active = new AbortController(), waiting = new AbortController();
  const h = lease(lock.acquire({ ...request("active", true), signal: active.signal }));
  lock.acquire({ ...request("wait", true), signal: waiting.signal });
  lock.acquire(request("next", true));
  waiting.abort();
  assert.equal(lock.status("wait").status, "idle");
  assert.throws(() => lock.acquire({ ...request("early", true), signal: waiting.signal }), /aborted/);
  assert.throws(() => lock.acquire(request("active", true)), /already-requested/);
  active.abort();
  assert.ok(h.signal.aborted);
  assert.deepEqual(lock.getProtectedAgentIds(), new Set(["next"]));
  const next = lease(lock.status("next"), "recovering");
  lock.release(next);
  lease(lock.acquire(request("final", true)), "recovering");
  lock.dispose();
  assert.throws(() => lock.acquire(request("late", true)), /disposed/);
});

test("old signals cannot cancel a new lease and idle tickets have bounded lifetime", () => {
  const { lock, advance } = fixture();
  const signal = new AbortController();
  const old = lease(lock.acquire({ ...request("same", true), signal: signal.signal }));
  lock.release(old);
  const current = lease(lock.acquire(request("same", true)));
  signal.abort();
  assert.equal(lock.release(old), false);
  assert.equal(lock.isHeld(current), true);
  lock.acquire(request("ticket", true));
  for (let i = 0; i < 4; i++) { advance(80); lock.renew(current); }
  assert.equal(lock.status("ticket").status, "idle");
  assert.deepEqual(lock.getProtectedAgentIds(), new Set(["same"]));
  lock.dispose();
});

test("release, cancellation and expiry signal unprotected agents after the resource transition", async () => {
  let clock = 1;
  const ids: string[] = [];
  const lock = new QaResourceLock({ now: () => clock, ttlMs: 100, onResourceReleased: id => ids.push(id) });
  const first = lease(lock.acquire(request("first", true)));
  lock.acquire(request("waiting", true));
  lock.cancel("waiting");
  lock.release(first);
  lease(lock.acquire(request("expired", true)));
  clock += 110;
  lock.getProtectedAgentIds();
  await Promise.resolve();
  assert.deepEqual(ids, ["waiting", "first", "expired"]);
  lock.dispose();
});
