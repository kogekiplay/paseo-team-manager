import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  WorkspaceBadgesEvent,
  WorkspaceBadgesSnapshot,
  WorkspaceTeamBadge,
} from "../../shared/contracts.ts";
import {
  createClientWorkspaceBadgeTransport,
  createWorkspaceBadgeRegistry,
  deriveWorkspaceRowBadgePresentation,
  WorkspaceBadgeHostStore,
  type WorkspaceBadgeTransport,
} from "../workspace-badge-store.ts";

function makeSnapshot(
  epoch: string,
  seq: number,
  rows: WorkspaceTeamBadge[],
  complete = true,
): WorkspaceBadgesSnapshot {
  return {
    type: "snapshot",
    epoch,
    seq,
    complete,
    rows,
  };
}

function makeDelta(
  epoch: string,
  seq: number,
  rows: WorkspaceTeamBadge[],
  removedWorkspaceIds: string[] = [],
): WorkspaceBadgesEvent {
  return {
    type: "delta",
    epoch,
    seq,
    rows,
    removedWorkspaceIds,
  };
}

function createFakeTransport() {
  let snapshotCalls = 0;
  let subscribeCalls = 0;
  let unsubscribes = 0;
  const activeSubs: Array<{
    onEvent: (event: WorkspaceBadgesEvent) => void;
    onClosed?: (closed: { error?: Error }) => void;
    active: boolean;
  }> = [];

  const pendingSnapshots: Array<{
    resolve: (value: WorkspaceBadgesSnapshot) => void;
    reject: (err: unknown) => void;
  }> = [];

  let nextSnapshot: WorkspaceBadgesSnapshot = makeSnapshot("epoch-1", 1, []);
  let deferSnapshots = false;

  const transport: WorkspaceBadgeTransport = {
    async getSnapshot() {
      snapshotCalls += 1;
      if (deferSnapshots) {
        return new Promise<WorkspaceBadgesSnapshot>((resolve, reject) => {
          pendingSnapshots.push({ resolve, reject });
        });
      }
      return nextSnapshot;
    },
    subscribe(onEvent, options) {
      subscribeCalls += 1;
      const record = { onEvent, onClosed: options?.onClosed, active: true };
      activeSubs.push(record);
      return () => {
        if (record.active) {
          record.active = false;
          unsubscribes += 1;
        }
      };
    },
  };

  return {
    transport,
    setNextSnapshot(snapshot: WorkspaceBadgesSnapshot) {
      nextSnapshot = snapshot;
    },
    setDeferSnapshots(flag: boolean) {
      deferSnapshots = flag;
    },
    getPendingSnapshotCount() {
      return pendingSnapshots.length;
    },
    resolveNextPendingSnapshot(snapshot: WorkspaceBadgesSnapshot) {
      const item = pendingSnapshots.shift();
      assert.ok(item, "expected a pending snapshot RPC");
      item.resolve(snapshot);
    },
    emit(event: WorkspaceBadgesEvent) {
      for (const sub of [...activeSubs]) {
        if (sub.active) {
          sub.onEvent(event);
        }
      }
    },
    close(error?: Error) {
      for (const sub of [...activeSubs]) {
        if (sub.active) {
          sub.active = false;
          sub.onClosed?.({ error });
        }
      }
    },
    stats: () => ({
      snapshotCalls,
      subscribeCalls,
      unsubscribes,
      activeSubCount: activeSubs.filter((s) => s.active).length,
    }),
  };
}

function makeBadge(
  workspaceId: string,
  overrides: Partial<WorkspaceTeamBadge> = {},
): WorkspaceTeamBadge {
  return {
    workspaceId,
    running: 1,
    attention: 0,
    activeRuns: 1,
    drainingRuns: 0,
    blockedTasks: 0,
    warnings: 0,
    errors: 0,
    ...overrides,
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe("WorkspaceBadgeHostStore & Registry (v0.18.0 Wave 2B + Fix Wave 4B)", () => {
  it("shares a single host subscription across multiple listeners and disposes when last unsubscribes", () => {
    const fake = createFakeTransport();
    const registry = createWorkspaceBadgeRegistry(() => fake.transport);
    const store = registry.getOrCreateStore("host-a")!;
    assert.ok(store);

    let l1Calls = 0;
    let l2Calls = 0;
    const unsub1 = store.subscribe(() => {
      l1Calls += 1;
    });
    const unsub2 = store.subscribe(() => {
      l2Calls += 1;
    });

    assert.equal(fake.stats().subscribeCalls, 1);

    fake.emit(
      makeSnapshot("epoch-1", 1, [
        makeBadge("ws-1", { running: 2 }),
        makeBadge("ws-2", { running: 0, activeRuns: 0, warnings: 1, attention: 1 }),
      ]),
    );

    assert.equal(store.getWorkspaceBadge("ws-1")?.running, 2);
    assert.equal(store.getWorkspaceBadge("ws-2")?.warnings, 1);
    assert.ok(l1Calls >= 1);
    assert.ok(l2Calls >= 1);

    fake.emit(makeDelta("epoch-1", 2, [makeBadge("ws-1", { running: 4 })]));
    assert.equal(store.getWorkspaceBadge("ws-1")?.running, 4);

    // Unsubscribing first listener keeps host subscription alive
    unsub1();
    assert.equal(fake.stats().unsubscribes, 0);

    // Unsubscribing last listener tears down upstream subscription
    unsub2();
    assert.equal(fake.stats().unsubscribes, 1);
  });

  it("P1-1: isolates multiple host registries so Host B never clobbers Host A and disposing Host A leaves Host B intact", () => {
    const fakeA = createFakeTransport();
    const fakeB = createFakeTransport();

    const registryA = createWorkspaceBadgeRegistry(() => fakeA.transport);
    const registryB = createWorkspaceBadgeRegistry(() => fakeB.transport);

    const storeA = registryA.getOrCreateStore("host-a")!;
    const storeB = registryB.getOrCreateStore("host-b")!;

    const unsubA = storeA.subscribe(() => {});
    const unsubB = storeB.subscribe(() => {});

    fakeA.emit(
      makeSnapshot("epoch-a", 1, [makeBadge("ws-shared", { running: 2 })]),
    );
    fakeB.emit(
      makeSnapshot("epoch-b", 1, [makeBadge("ws-shared", { running: 5 })]),
    );

    assert.equal(storeA.getWorkspaceBadge("ws-shared")?.running, 2);
    assert.equal(storeB.getWorkspaceBadge("ws-shared")?.running, 5);
    assert.equal(fakeA.stats().subscribeCalls, 1);
    assert.equal(fakeB.stats().subscribeCalls, 1);

    // Disposing Host A's contribution registry tears down ONLY Host A.
    registryA.dispose();
    assert.equal(fakeA.stats().unsubscribes, 1);
    assert.equal(fakeB.stats().unsubscribes, 0);
    assert.equal(fakeB.stats().activeSubCount, 1);

    // Host B continues receiving live updates unaffected.
    fakeB.emit(
      makeDelta("epoch-b", 2, [makeBadge("ws-shared", { running: 6 })]),
    );
    assert.equal(storeB.getWorkspaceBadge("ws-shared")?.running, 6);

    unsubA();
    unsubB();
    registryB.dispose();
    assert.equal(fakeB.stats().unsubscribes, 1);
  });

  it("triggers snapshot catch-up on seq gap or epoch change", async () => {
    const fake = createFakeTransport();
    const registry = createWorkspaceBadgeRegistry(() => fake.transport);
    const store = registry.getOrCreateStore("host-gap")!;
    const unsub = store.subscribe(() => {});

    fake.emit(makeSnapshot("epoch-1", 1, [makeBadge("ws-1", { running: 1 })]));
    assert.equal(fake.stats().snapshotCalls, 0);

    // Gap jump from seq 1 -> seq 5 triggers snapshot catch-up
    fake.setNextSnapshot(
      makeSnapshot("epoch-1", 5, [makeBadge("ws-1", { running: 3 })]),
    );
    fake.emit(makeDelta("epoch-1", 5, [makeBadge("ws-1", { running: 3 })]));
    await flushMicrotasks();

    assert.equal(fake.stats().snapshotCalls, 1);
    assert.equal(store.getWorkspaceBadge("ws-1")?.running, 3);

    // Epoch change from epoch-1 -> epoch-2 (delta without snapshot) also triggers snapshot catch-up
    fake.setNextSnapshot(
      makeSnapshot("epoch-2", 1, [
        makeBadge("ws-1", { running: 0, activeRuns: 0 }),
      ]),
    );
    fake.emit(makeDelta("epoch-2", 1, []));
    await flushMicrotasks();

    assert.equal(fake.stats().snapshotCalls, 2);
    assert.equal(store.getWorkspaceBadge("ws-1")?.running, 0);

    unsub();
  });

  it("P1-6: tracks highestSeenSeq during gap catch-up so updates arriving mid-RPC are not silently dropped", async () => {
    const fake = createFakeTransport();
    const registry = createWorkspaceBadgeRegistry(() => fake.transport);
    const store = registry.getOrCreateStore("host-gap-inflight")!;
    const unsub = store.subscribe(() => {});

    fake.emit(makeSnapshot("epoch-1", 1, [makeBadge("ws-1", { running: 1 })]));

    // Defer snapshots so we can inject stream events while RPC is in flight.
    fake.setDeferSnapshots(true);

    // Stream jumps to seq 5 -> starts snapshot RPC #1
    fake.emit(makeDelta("epoch-1", 5, [makeBadge("ws-1", { running: 2 })]));
    assert.equal(fake.getPendingSnapshotCount(), 1);

    // While RPC #1 is in flight, stream emits seq 6 and seq 7!
    fake.emit(makeDelta("epoch-1", 6, [makeBadge("ws-1", { running: 3 })]));
    fake.emit(makeDelta("epoch-1", 7, [makeBadge("ws-1", { running: 4 })]));

    // RPC #1 returns a snapshot only covering through seq=5 (< highestSeenSeq=7)
    fake.resolveNextPendingSnapshot(
      makeSnapshot("epoch-1", 5, [makeBadge("ws-1", { running: 2 })]),
    );
    await flushMicrotasks();

    // Store MUST detect seq 5 < highestSeenSeq 7 and immediately launch catch-up RPC #2!
    assert.equal(fake.stats().snapshotCalls, 2);
    assert.equal(fake.getPendingSnapshotCount(), 1);

    // RPC #2 covers through seq=7 -> caught up cleanly!
    fake.resolveNextPendingSnapshot(
      makeSnapshot("epoch-1", 7, [makeBadge("ws-1", { running: 4 })]),
    );
    await flushMicrotasks();

    assert.equal(store.getWorkspaceBadge("ws-1")?.running, 4);
    assert.equal(fake.getPendingSnapshotCount(), 0);

    // Subsequent sequential event seq 8 applies immediately with zero extra snapshot RPC
    fake.emit(makeDelta("epoch-1", 8, [makeBadge("ws-1", { running: 5 })]));
    assert.equal(store.getWorkspaceBadge("ws-1")?.running, 5);
    assert.equal(fake.stats().snapshotCalls, 2);

    unsub();
  });

  it("P1-6: invalidates in-flight older-epoch snapshot RPC when stream advances to a new epoch", async () => {
    const fake = createFakeTransport();
    fake.setDeferSnapshots(true);

    const registry = createWorkspaceBadgeRegistry(() => fake.transport);
    const store = registry.getOrCreateStore("host-epoch-fence")!;
    const unsub = store.subscribe(() => {});

    // Establish epoch-1 at seq 10
    fake.emit(makeSnapshot("epoch-1", 10, [makeBadge("ws-1", { running: 1 })]));

    // Gap on epoch-1 -> starts snapshot RPC #1 (old epoch!)
    fake.emit(makeDelta("epoch-1", 15, [makeBadge("ws-1", { running: 2 })]));
    assert.equal(fake.getPendingSnapshotCount(), 1);

    // Before RPC #1 resolves, server restarts with epoch-2, seq 1 (delta)!
    // MUST invalidate in-flight RPC #1 and immediately launch epoch-2 snapshot RPC #2.
    fake.emit(makeDelta("epoch-2", 1, [makeBadge("ws-1", { running: 9 })]));
    assert.equal(fake.getPendingSnapshotCount(), 2);

    // Stale RPC #1 (epoch-1, seq 15) resolves late -> MUST be discarded!
    fake.resolveNextPendingSnapshot(
      makeSnapshot("epoch-1", 15, [makeBadge("ws-1", { running: 99 })]),
    );
    await flushMicrotasks();
    assert.notEqual(store.getWorkspaceBadge("ws-1")?.running, 99);

    // Fresh RPC #2 (epoch-2, seq 1) resolves -> applied cleanly!
    fake.resolveNextPendingSnapshot(
      makeSnapshot("epoch-2", 1, [makeBadge("ws-1", { running: 9 })]),
    );
    await flushMicrotasks();
    assert.equal(store.getWorkspaceBadge("ws-1")?.running, 9);

    // Subsequent epoch-2 event seq 2 applies normally (NOT dropped as stale!)
    fake.emit(makeDelta("epoch-2", 2, [makeBadge("ws-1", { running: 10 })]));
    assert.equal(store.getWorkspaceBadge("ws-1")?.running, 10);

    unsub();
  });

  it("removes workspaces when removedWorkspaceIds arrive", () => {
    const fake = createFakeTransport();
    const registry = createWorkspaceBadgeRegistry(() => fake.transport);
    const store = registry.getOrCreateStore("host-rm")!;
    const unsub = store.subscribe(() => {});

    fake.emit(makeSnapshot("epoch-1", 1, [makeBadge("ws-1"), makeBadge("ws-2")]));
    assert.ok(store.getWorkspaceBadge("ws-1"));

    fake.emit(makeDelta("epoch-1", 2, [], ["ws-1"]));
    assert.equal(store.getWorkspaceBadge("ws-1"), null);

    unsub();
  });

  it("reconnects with bounded single-shot setTimeout backoff on onClosed (no setInterval)", () => {
    const fake = createFakeTransport();
    const timers: Array<{ delay: number; fn: () => void }> = [];

    const store = new WorkspaceBadgeHostStore({
      transport: fake.transport,
      timers: {
        setTimeout: (fn, delay) => {
          timers.push({ fn, delay });
          return timers.length as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {},
      },
    });
    const unsub = store.subscribe(() => {});
    assert.equal(fake.stats().subscribeCalls, 1);

    // Stream drops -> schedules one-shot reconnect timer
    fake.close();
    assert.equal(timers.length, 1);
    assert.equal(timers[0]!.delay, 1_000);

    // Fire timer -> re-subscribes
    timers[0]!.fn();
    assert.equal(fake.stats().subscribeCalls, 2);

    unsub();
  });

  it("P2-9: deriveWorkspaceRowBadgePresentation separates running members from activeRuns without inflating counts", () => {
    assert.equal(deriveWorkspaceRowBadgePresentation(null), null);
    assert.equal(
      deriveWorkspaceRowBadgePresentation(
        makeBadge("ws-idle", {
          running: 0,
          attention: 0,
          activeRuns: 0,
          drainingRuns: 0,
        }),
      ),
      null,
    );

    const danger = deriveWorkspaceRowBadgePresentation(
      makeBadge("ws-err", { errors: 2, warnings: 1, running: 3, attention: 3 }),
    );
    assert.equal(danger?.tone, "danger");
    assert.equal(danger?.labelKey, "badge.runningAndAttentionShort");
    assert.deepEqual(danger?.labelParams, { running: 3, attention: 3 });

    const warn = deriveWorkspaceRowBadgePresentation(
      makeBadge("ws-warn", { errors: 0, warnings: 3, running: 0, attention: 3 }),
    );
    assert.equal(warn?.tone, "warning");
    assert.equal(warn?.labelKey, "badge.attentionShort");
    assert.deepEqual(warn?.labelParams, { count: 3 });

    const activeMembersAndRuns = deriveWorkspaceRowBadgePresentation(
      makeBadge("ws-run-both", {
        errors: 0,
        warnings: 0,
        attention: 0,
        running: 2,
        activeRuns: 1,
      }),
    );
    assert.equal(activeMembersAndRuns?.tone, "info");
    assert.equal(activeMembersAndRuns?.labelKey, "badge.runningShort");
    assert.deepEqual(activeMembersAndRuns?.labelParams, { count: 2 });
    assert.equal(activeMembersAndRuns?.a11yKey, "badge.a11yRunning");
    assert.deepEqual(activeMembersAndRuns?.a11yParams, {
      running: 2,
      activeRuns: 1,
    });

    const membersOnly = deriveWorkspaceRowBadgePresentation(
      makeBadge("ws-run-members", {
        errors: 0,
        warnings: 0,
        attention: 0,
        running: 2,
        activeRuns: 0,
      }),
    );
    assert.equal(membersOnly?.labelKey, "badge.runningShort");
    assert.equal(membersOnly?.a11yKey, "badge.a11yRunningMembersOnly");
    assert.deepEqual(membersOnly?.a11yParams, { running: 2 });

    // P2-9 critical regression: running === 0 AND activeRuns === 1 MUST NOT use runningShort or inflate running=1!
    const runsOnly = deriveWorkspaceRowBadgePresentation(
      makeBadge("ws-run-only", {
        errors: 0,
        warnings: 0,
        attention: 0,
        running: 0,
        activeRuns: 1,
      }),
    );
    assert.equal(runsOnly?.tone, "info");
    assert.equal(runsOnly?.labelKey, "badge.activeRunsShort");
    assert.deepEqual(runsOnly?.labelParams, { count: 1 });
    assert.equal(runsOnly?.a11yKey, "badge.a11yActiveRuns");
    assert.deepEqual(runsOnly?.a11yParams, { activeRuns: 1 });

    const draining = deriveWorkspaceRowBadgePresentation(
      makeBadge("ws-drain", {
        errors: 0,
        warnings: 0,
        attention: 0,
        running: 0,
        activeRuns: 0,
        drainingRuns: 1,
      }),
    );
    assert.equal(draining?.tone, "muted");
    assert.equal(draining?.labelKey, "badge.drainingShort");
    assert.deepEqual(draining?.labelParams, {});
    assert.equal(draining?.a11yKey, "badge.a11yDraining");
    assert.deepEqual(draining?.a11yParams, { drainingRuns: 1 });
  });

  it("handles subscription failure gracefully without crashing and allows retry", () => {
    let failSubscribe = true;
    const timers: Array<() => void> = [];
    const transport: WorkspaceBadgeTransport = {
      async getSnapshot() {
        return makeSnapshot("epoch-1", 1, []);
      },
      subscribe() {
        if (failSubscribe) {
          throw new Error("rpc unavailable");
        }
        return () => {};
      },
    };

    const store = new WorkspaceBadgeHostStore({
      transport,
      timers: {
        setTimeout: (fn) => {
          timers.push(fn);
          return timers.length as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {},
      },
    });
    const unsub = store.subscribe(() => {});

    assert.equal(timers.length, 1);
    failSubscribe = false;
    timers[0]!();
    assert.equal(store.hasActiveSubscription(), true);

    unsub();
  });

  it("R2-P1-3: schedules bounded exponential backoff retry when gap snapshot RPC fails and recovers once snapshot succeeds", async () => {
    let snapshotAttempts = 0;
    let shouldFail = true;
    const timers: Array<{ delay: number; fn: () => void; cleared: boolean }> = [];
    let activeOnEvent: ((ev: WorkspaceBadgesEvent) => void) | null = null;

    const transport: WorkspaceBadgeTransport = {
      async getSnapshot() {
        snapshotAttempts += 1;
        if (shouldFail) {
          throw new Error("temporary snapshot failure");
        }
        return makeSnapshot("epoch-1", 3, [makeBadge("ws-1", { running: 4 })]);
      },
      subscribe(onEvent) {
        activeOnEvent = onEvent;
        return () => {
          activeOnEvent = null;
        };
      },
    };

    const store = new WorkspaceBadgeHostStore({
      transport,
      reconnectDelaysMs: [100, 250, 500],
      timers: {
        setTimeout: (fn, delay) => {
          const entry = { fn, delay, cleared: false };
          timers.push(entry);
          return entry as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: (handle) => {
          const entry = handle as unknown as { cleared: boolean };
          if (entry) entry.cleared = true;
        },
      },
    });
    const unsub = store.subscribe(() => {});

    // Establish seq=1, then gap jump to seq=3 triggers snapshot RPC which rejects!
    activeOnEvent!(makeSnapshot("epoch-1", 1, [makeBadge("ws-1", { running: 1 })]));
    activeOnEvent!(makeDelta("epoch-1", 3, [makeBadge("ws-1", { running: 4 })]));
    await flushMicrotasks();

    assert.equal(snapshotAttempts, 1);
    assert.equal(store.getSnapshot().seq, 1);
    // MUST NOT stall forever: scheduled bounded single-shot backoff timer at 100ms!
    assert.equal(timers.length, 1);
    assert.equal(timers[0]!.delay, 100);

    // First retry fails too -> backs off to 250ms
    timers[0]!.fn();
    await flushMicrotasks();
    assert.equal(snapshotAttempts, 2);
    assert.equal(timers.length, 2);
    assert.equal(timers[1]!.delay, 250);

    // Second retry succeeds -> catches up to seq=3 and clears recovery budget!
    shouldFail = false;
    timers[1]!.fn();
    await flushMicrotasks();
    assert.equal(snapshotAttempts, 3);
    assert.equal(store.getSnapshot().seq, 3);
    assert.equal(store.getWorkspaceBadge("ws-1")?.running, 4);
    assert.equal(timers.length, 2);

    unsub();
  });

  it("R2-P1-3: throttles persistent complete=false snapshots with cross-subscription bounded backoff without zero-delay resubscribe storms", async () => {
    let snapshotCalls = 0;
    let subscribeCalls = 0;
    const timers: Array<{ delay: number; fn: () => void; cleared: boolean }> = [];

    const transport: WorkspaceBadgeTransport = {
      async getSnapshot() {
        snapshotCalls += 1;
        return makeSnapshot("epoch-1", 1, [makeBadge("ws-1", { running: 1 })], false);
      },
      subscribe(onEvent) {
        subscribeCalls += 1;
        // Upstream immediately sends incomplete snapshot on every subscribe
        onEvent(makeSnapshot("epoch-1", 1, [makeBadge("ws-1", { running: 1 })], false));
        return () => {};
      },
    };

    const store = new WorkspaceBadgeHostStore({
      transport,
      reconnectDelaysMs: [100, 200, 400, 800],
      timers: {
        setTimeout: (fn, delay) => {
          const entry = { fn, delay, cleared: false };
          timers.push(entry);
          return entry as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: (handle) => {
          const entry = handle as unknown as { cleared: boolean };
          if (entry) entry.cleared = true;
        },
      },
    });
    const unsub = store.subscribe(() => {});
    await flushMicrotasks(16);

    // Immediate subscribe + 1 snapshot RPC, then MUST pause on backoff timer (NO zero-delay storm!).
    assert.equal(subscribeCalls, 1);
    assert.equal(snapshotCalls, 1);
    assert.equal(timers.length, 1);
    assert.equal(timers[0]!.delay, 100);

    // Drain all bounded backoff timers and confirm loop terminates cleanly at cap!
    let fired = 0;
    while (fired < timers.length && fired < 20) {
      const next = timers[fired]!;
      fired += 1;
      if (!next.cleared) {
        next.fn();
        await flushMicrotasks(12);
      }
    }

    assert.equal(timers.length, 4, "bounded by maxRecoveryAttempts=4");
    assert.deepEqual(
      timers.map((t) => t.delay),
      [100, 200, 400, 800],
    );
    assert.ok(subscribeCalls <= 2, `resubscribes must be bounded, got ${subscribeCalls}`);
    assert.ok(snapshotCalls <= 5, `snapshot RPCs must be bounded, got ${snapshotCalls}`);

    unsub();
  });

  it("R2-P2-6: createClientWorkspaceBadgeTransport attaches rejection handler to SDK ready promise so handshake failures & early releases produce zero unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      let rejectHandshake1!: (err: Error) => void;
      let rejectHandshake2!: (err: Error) => void;
      let subCount = 0;
      let handleCleanedUp = 0;

      const fakeClient = {
        rpc: (async () => makeSnapshot("epoch-1", 1, [])) as never,
        subscribe: ((_contract: unknown, _input: unknown, _onEvent: unknown, options?: { onClosed?: (c: { error?: Error }) => void }) => {
          subCount += 1;
          const idx = subCount;
          const ready = new Promise<void>((_resolve, reject) => {
            if (idx === 1) rejectHandshake1 = reject;
            else rejectHandshake2 = reject;
          });
          const release = () => {
            handleCleanedUp += 1;
          };
          // Simulate SDK rejecting ready (and optionally firing onClosed too).
          void options;
          return Object.assign(release, {
            ready,
            release: async () => release(),
          });
        }) as never,
      };

      const transport = createClientWorkspaceBadgeTransport(fakeClient);
      const timers: Array<() => void> = [];
      const store = new WorkspaceBadgeHostStore({
        transport,
        timers: {
          setTimeout: (fn) => {
            timers.push(fn);
            return timers.length as unknown as ReturnType<typeof setTimeout>;
          },
          clearTimeout: () => {},
        },
      });

      const unsub = store.subscribe(() => {});
      assert.equal(store.getSnapshot().connected, false);

      // 1. Handshake #1 rejects -> transitions safely to disconnected + reconnect backoff, zero unhandledRejection!
      rejectHandshake1(new Error("handshake failed"));
      await flushMicrotasks(12);
      await new Promise((r) => setTimeout(r, 15));

      assert.equal(unhandled.length, 0);
      assert.equal(store.getSnapshot().connected, false);
      assert.equal(timers.length, 1);
      assert.ok(handleCleanedUp >= 1);

      // 2. Reconnect starts handshake #2, then listener unsubscribes BEFORE handshake #2 rejects -> zero unhandledRejection!
      timers[0]!();
      assert.equal(subCount, 2);
      unsub();
      rejectHandshake2(new Error("aborted before ready"));
      await flushMicrotasks(12);
      await new Promise((r) => setTimeout(r, 15));

      assert.equal(unhandled.length, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
