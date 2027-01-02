import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { revokeSwarmClaim, sendBackSwarmPoolTask } from "../../shared/swarm-assignment.ts";
import {
  createSwarmBoard, SwarmBoardSnapshotSchema, type SwarmActor, type SwarmBoard, type SwarmClaim,
} from "../../shared/swarm-board.ts";
import { computeSwarmAuthoritativeCapacity, type SwarmCapacityAgent } from "../../shared/swarm-capacity.ts";
import { appendSwarmEvents, readSwarmJournal, type SwarmJournal } from "../../shared/swarm-events.ts";
import { resolveSwarmPoolPolicy } from "../../shared/swarm-mode.ts";
import type { SwarmPlanTaskSpec } from "../../shared/swarm-plan.ts";
import { enqueueSwarmTasks, SWARM_AGING_INTERVAL_MS } from "../../shared/swarm-task-pool.ts";
import {
  SwarmWorkerPoolSchema, transitionPoolWorker, type PoolWorker, type SwarmWorkerPool,
} from "../../shared/swarm-worker-pool.ts";
import { WorkspaceClaimCoordinator, type SwarmClaimContext } from "../workspace-claim-coordinator.ts";
import {
  rankSwarmWorkerSeats, SwarmPoolScheduler, type SwarmPoolSchedulerOptions, type SwarmRotationSeat,
  type SwarmSchedulerHost, type SwarmSchedulerRoot,
} from "../swarm-scheduler.ts";

const scope = { serverId: "local", rootCommanderId: "root", runId: "run", generation: 1 };
const commander: SwarmActor = { ...scope, agentId: "root", roleId: "commander", bound: true };

function success<T extends { ok: true } | { ok: false; code: string }>(result: T) {
  if (!result.ok) assert.fail(result.code);
  return result as Extract<T, { ok: true }>;
}

function task(taskId: string, fields: Partial<SwarmPlanTaskSpec> = {}): SwarmPlanTaskSpec {
  return { taskId, roleId: "backend", title: "Implement", goal: "Test scheduler", ...fields };
}

function worker(index: number): PoolWorker {
  return {
    ...scope, workerId: "worker-" + index, agentId: "agent-" + index, roleId: "backend",
    parentAgentId: "root", workspaceId: "main", provider: "codex", model: "model", state: "idle",
    workerVersion: 1, assignment: null, createdAtMs: 1, updatedAtMs: 1, idleSinceMs: 1,
  };
}

function running(agentId: string, roleId = "backend"): SwarmCapacityAgent {
  return { agentId, rootCommanderId: "root", parentAgentId: "root", roleId, status: "running" };
}

class Harness {
  now = 100;
  board: SwarmBoard = success(createSwarmBoard({ ...scope, nowMs: 1 })).board;
  pool: SwarmWorkerPool;
  epochs = new Map<string, number>();
  workerCandidates = new Map<string, number>();
  identities = new Map([["main", "physical"]]);
  policy = resolveSwarmPoolPolicy();
  authorizationVersion = "v1";
  cap = 8;
  agents: SwarmCapacityAgent[] = [];
  pendingWakeupAgentIds: string[] = [];
  blockedWaiting = new Set<string>();
  journal: SwarmJournal = readSwarmJournal(null);
  log: string[] = [];
  sent: SwarmClaim[] = [];
  errors: unknown[] = [];
  timers = new Map<number, { at: number; run: () => void }>();
  timerId = 0;
  reads = 0;
  verifiedWorktree = false;
  verify = (_worker: PoolWorker, _taskId: string) => true;
  external: SwarmClaimContext["externalHolders"] = [];
  indexFailure?: "acquire" | "lease";
  failCommit = false;
  failPersistence = false;
  beforeRoot?: () => void;
  onRead?: () => Promise<void>;
  onSend?: () => void;
  private gates = new AsyncLocalStorage<"workspace" | "root">();
  private tail = Promise.resolve();

  constructor(count = 1) {
    this.pool = {
      ...scope, poolVersion: 1, desiredByRole: { backend: count },
      workers: Array.from({ length: count }, (_, i) => worker(i)), leases: [],
    };
    for (const w of this.pool.workers) this.epochs.set(w.workerId, 1);
  }

  enqueue(...tasks: SwarmPlanTaskSpec[]) {
    this.board = success(enqueueSwarmTasks(this.board, {
      actor: commander, operationId: "queue-" + this.board.revision, nowMs: this.now, tasks,
    })).board;
  }

  request(index: number, operationId: string) {
    const w = this.pool.workers[index];
    return {
      actor: { ...scope, agentId: w.agentId!, roleId: w.roleId, bound: true },
      workerId: w.workerId, workerEpoch: this.epochs.get(w.workerId)!, operationId,
    };
  }

  done(claim: SwarmClaim) {
    const index = this.pool.workers.findIndex(w => w.workerId === claim.workerId);
    return {
      ...this.request(index, "finish-" + claim.claimId), claimId: claim.claimId, claimVersion: claim.version,
      evidence: "Verified " + claim.taskId,
    };
  }

  // Counted here rather than by the scheduler, so that every commit can be checked against the limit.
  busy() {
    const { workers } = this.pool;
    return new Set([
      ...this.agents.filter(a => a.status === "running").map(a => a.agentId), ...this.pendingWakeupAgentIds,
      ...workers.filter(w => w.assignment || w.state === "opening").map(w => w.agentId),
    ]).size;
  }

  root(): SwarmSchedulerRoot {
    const capacityInput = {
      localServerId: scope.serverId, rootCommanderId: scope.rootCommanderId, currentGeneration: scope.generation,
      currentRunId: scope.runId, agents: this.agents, capacityKnown: true, totalCap: this.cap, nowMs: this.now,
      pendingWakeupAgentIds: this.pendingWakeupAgentIds,
      roleCaps: { backend: this.cap, qa: 2 }, poolWorkers: this.pool.workers, workerLeases: this.pool.leases,
    };
    return {
      board: this.board, workerPool: this.pool, workerEpochs: new Map(this.epochs), capacityInput,
      policy: this.policy, authorizationVersion: this.authorizationVersion,
    };
  }

  host(): SwarmSchedulerHost {
    return {
      ...this.root(), workspaceIdentities: new Map(this.identities), workerCandidates: this.workerCandidates,
      evidence: new Map(this.pool.workers.map((w, i) => [w.workerId, {
        actor: this.request(i, "read").actor, idle: w.state === "idle" && !this.blockedWaiting.has(w.workerId),
        blockedWaiting: this.blockedWaiting.has(w.workerId), verifiedWorktree: this.verifiedWorktree,
        verifiedTaskIds: new Set(this.board.tasks.filter(t => this.verify(w, t.taskId)).map(t => t.taskId)),
      }])),
    };
  }

  unlocked() {
    assert.equal(this.gates.getStore(), undefined);
  }

  scheduler(overrides: Partial<SwarmPoolSchedulerOptions> = {}) {
    const h = this;
    return new SwarmPoolScheduler({
      now: () => h.now,
      setTimeoutFn(run, delay) {
        h.timers.set(++h.timerId, { at: h.now + delay, run });
        return h.timerId;
      },
      clearTimeoutFn(handle) { h.timers.delete(handle as number); },
      async readHost() {
        h.unlocked();
        h.log.push("read");
        h.reads++;
        await h.onRead?.();
        return h.host();
      },
      coordinator: {
        async withWorkspaceLocks({ workspaceIds }, operation) {
          h.unlocked();
          if (h.indexFailure === "acquire") return { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" };
          const previous = h.tail;
          let release!: () => void;
          h.tail = new Promise(resolve => { release = resolve; });
          await previous;
          h.log.push("workspace " + workspaceIds.join(","));
          try {
            return await h.gates.run("workspace", () => operation({
              claimContext(workspaceId) {
                assert.equal(h.gates.getStore(), "root");
                h.log.push("check");
                return {
                  workspaceId, indexAvailable: h.indexFailure !== "lease", externalHolders: h.external,
                  workspaceIdentity: id => h.identities.get(id)!,
                };
              },
              async pathTypes() { throw new Error("Unexpected path lookup"); },
              async commit(candidate, persist) {
                assert.equal(h.gates.getStore(), "root");
                h.log.push("commit");
                if (h.failCommit) {
                  h.failCommit = false;
                  return { ok: false, code: "FILE_CLAIM_CONFLICT", conflicts: [] };
                }
                const result = await persist();
                if (result.ok) {
                  assert.equal(h.board, candidate.board);
                  h.log.push("publish");
                }
                return result;
              },
            }));
          } finally {
            h.log.push("release workspace");
            release();
          }
        },
      },
      async withRootLock(_key, operation) {
        const workspaceLocked = h.gates.getStore() === "workspace";
        h.beforeRoot?.();
        h.beforeRoot = undefined;
        h.log.push("root");
        try {
          return await h.gates.run("root", () => operation(h.root(), async ({ board, workerPool, context }) => {
            assert.equal(h.gates.getStore(), "root");
            h.log.push("persist");
            if (h.failPersistence) return { ok: false, code: "WRITE_FAILED" };
            SwarmBoardSnapshotSchema.parse(board);
            SwarmWorkerPoolSchema.parse(workerPool);
            if (!workspaceLocked) {
              assert.ok((board.claims ?? []).every(c => h.board.claims?.includes(c)));
              assert.ok(!board.fileClaims?.length || board.fileClaims.every(c => h.board.fileClaims?.includes(c)));
            }
            if (context.action === "retire_worker") {
              assert.equal(board, h.board);
            } else {
              assert.ok(board.poolOperationDigests?.[JSON.stringify([context.actorAgentId, context.operationId])]);
            }
            h.journal = appendSwarmEvents(h.journal, context.explicitEvents ?? [], {
              revision: board.revision, atMs: h.now,
            });
            const busy = h.busy();
            h.board = board;
            h.pool = workerPool;
            assert.ok(h.busy() <= Math.max(busy, h.cap), "A commit exceeded the limit");
            return { ok: true };
          }));
        } finally {
          h.log.push("release root");
        }
      },
      onHandoff(_key, claim) {
        h.unlocked();
        assert.ok(h.board.claims?.some(c => c.claimId === claim.claimId));
        h.log.push("send");
        h.sent.push(claim);
        h.onSend?.();
      },
      onError(_key, error) { h.errors.push(error); },
      ...overrides,
    });
  }

  tick(ms: number) {
    this.now += ms;
    for (const [id, timer] of [...this.timers]) {
      if (timer.at > this.now) continue;
      this.timers.delete(id);
      timer.run();
    }
  }
}

for (const cap of [8, 15, 20]) {
  test("15 residents finish 20 tasks with a limit of " + cap, async () => {
    const h = new Harness(15);
    h.cap = cap;
    h.enqueue(...Array.from({ length: 20 }, (_, i) => task("task-" + i)));
    const scheduler = h.scheduler();
    const limit = Math.min(15, cap);
    await scheduler.schedule("root");
    assert.equal(h.reads, 1);
    for (let left = 20; left; left--) {
      const [claim, ...others] = h.board.claims!;
      assert.equal(others.length + 1, Math.min(left, limit));
      h.agents = [running(claim.agentId)];
      const result = success(await scheduler.doneAndClaimNext("root", h.done(claim)));
      assert.equal(!!result.claim, left > limit);
      h.agents = [];
      await scheduler.flush();
    }
    assert.ok(h.board.tasks.every(t => t.status === "done"));
    assert.equal(new Set(h.sent.map(c => c.taskId)).size, 20);
    assert.deepEqual(h.errors, []);
    scheduler.dispose();
  });
}

test("candidate matching covers scheduling, explicit pulls and atomic done-next", async () => {
  const h = new Harness(2);
  h.workerCandidates.set("worker-0", 2);
  const scheduler = h.scheduler();
  h.enqueue(task("first"), task("second", { candidate: 2 }), task("third"));
  await scheduler.schedule("root");
  assert.deepEqual(h.sent.map(c => [c.taskId, c.workerId]), [["first", "worker-1"], ["second", "worker-0"]]);
  assert.equal(success(await scheduler.doneAndClaimNext("root", h.done(h.sent[1]))).claim, null);
  assert.equal(success(await scheduler.claimNextForWorker("root", h.request(0, "pull"))).status, "NO_MATCH");
  assert.equal(success(await scheduler.doneAndClaimNext("root", h.done(h.sent[0]))).claim?.taskId, "third");
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

for (const state of ["opening", "provisioning"] as const) {
  test("a candidate already " + state + " prevents rotation only for its own seat", async () => {
    const h = new Harness(2);
    h.pool.workers[1] = { ...worker(1), state, idleSinceMs: null };
    h.workerCandidates.set("worker-1", 2);
    h.enqueue(task("joint", { claimMode: "collaborative", slots: [{ candidate: 2 }, { candidate: 3 }] }));
    const replacements: (SwarmRotationSeat | undefined)[] = [];
    const scheduler = h.scheduler({ onScaleUp(_key, _targets, replacement) { replacements.push(replacement); } });
    await scheduler.schedule("root");
    assert.deepEqual(h.pool.workers.map(w => w.state), ["retired", state]);
    assert.deepEqual(replacements.map(seat => seat?.slotId), ["slot-2"]);
    assert.deepEqual(h.errors, []);
    scheduler.dispose();
  });
}

test("a full pool retires an obsolete worker first and only for a provisionable seat", async () => {
  const h = new Harness(2);
  h.enqueue(task("other", { candidate: 2 }));
  h.verify = worker => worker.workerId !== "worker-1";
  let available = false;
  const replacements: (SwarmRotationSeat | undefined)[] = [];
  const scheduler = h.scheduler({
    async readHost() {
      const host = h.host();
      host.evidence.get("worker-1")!.obsoleteModel = true;
      return { ...host, canProvisionSeat: () => available };
    },
    onScaleUp(_key, _targets, replacement) { replacements.push(replacement); },
  });
  await scheduler.schedule("root");
  assert.deepEqual(h.pool.workers.map(worker => worker.state), ["idle", "idle"]);
  available = true;
  await scheduler.schedule("root");
  assert.deepEqual(h.pool.workers.map(worker => worker.state), ["idle", "retired"]);
  assert.deepEqual(replacements.map(seat => seat?.taskId), ["other"]);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("a role below its limit keeps working while another role is full", async () => {
  const h = new Harness(5);
  h.pool.desiredByRole = { qa: 4, backend: 1 };
  for (const w of h.pool.workers.slice(0, 4)) w.roleId = "qa";
  h.enqueue(...Array.from({ length: 4 }, (_, i) => task("test-" + i, { roleId: "qa" })), task("implement"));
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  assert.deepEqual(h.sent.map(c => c.roleId), ["qa", "qa", "backend"]);
  assert.equal(success(await scheduler.claimNextForWorker("root", h.request(2, "extra"))).status, "WAITING_RESOURCE");
  assert.equal(success(await scheduler.doneAndClaimNext("root", h.done(h.sent[0]))).claim?.roleId, "qa");
  await scheduler.flush();
  assert.equal(h.board.claims?.length, 3);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("12 active tasks finish after the limit drops to 8 before a new one starts", async () => {
  const h = new Harness(15);
  h.cap = 128;
  h.enqueue(...Array.from({ length: 12 }, (_, i) => task("active-" + i)));
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  const active = h.board.claims!;
  assert.equal(active.length, 12);
  h.cap = 8;
  h.enqueue(task("handoff"), task("assigned"));
  await scheduler.schedule("root");
  assert.deepEqual(h.board.claims, active);
  for (const claim of active.slice(0, 4)) {
    assert.equal(success(await scheduler.doneAndClaimNext("root", h.done(claim))).claim, null);
    await scheduler.flush();
    assert.equal(h.sent.length, 12);
  }
  assert.equal(success(await scheduler.doneAndClaimNext("root", h.done(active[4]))).claim?.taskId, "handoff");
  h.policy.maxConsecutiveClaims = 1;
  assert.equal(success(await scheduler.doneAndClaimNext("root", h.done(active[5]))).claim, null);
  await scheduler.flush();
  assert.equal(h.sent.at(-1)?.taskId, "assigned");
  assert.equal(h.board.claims?.length, 8);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("two concurrent pulls for the last slot are granted once", async () => {
  const h = new Harness(3);
  h.cap = 2;
  h.enqueue(task("one"), task("two"), task("three"));
  const scheduler = h.scheduler();
  assert.ok(success(await scheduler.claimNextForWorker("root", h.request(0, "first"))).claim);
  const results = await Promise.all([1, 2].map(i => scheduler.claimNextForWorker("root", h.request(i, "pull-" + i))));
  assert.deepEqual(results.map(result => success(result).status).sort(), ["CLAIMED", "WAITING_RESOURCE"]);
  await scheduler.flush();
  assert.equal(h.board.claims?.length, 2);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("direct runs, workers being opened and pending wakeups each hold one slot", async () => {
  const h = new Harness(5);
  h.cap = 4;
  h.pool.workers[4] = { ...worker(4), state: "opening", idleSinceMs: null };
  h.agents = [running("direct"), running("agent-0")];
  h.pendingWakeupAgentIds = ["agent-0", "agent-3"];
  h.enqueue(task("pull"), task("push"), task("waiting"));
  const scheduler = h.scheduler();
  // The caller is one of the four already counted, so its own pull fits.
  assert.ok(success(await scheduler.claimNextForWorker("root", h.request(0, "first"))).claim);
  h.verify = w => w.agentId !== "agent-3";
  await scheduler.schedule("root");
  assert.equal(h.sent.length, 1);
  h.agents = [running("agent-0"), { ...running("agent-4"), status: "initializing" }];
  await scheduler.schedule("root");
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("an assignment that loses the last slot before its commit waits without an error", async () => {
  const h = new Harness();
  h.cap = 1;
  h.enqueue(task("one"));
  h.beforeRoot = () => { h.agents = [running("direct")]; };
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.errors, []);
  h.agents = [];
  await scheduler.schedule("root");
  assert.deepEqual(h.sent.map(c => c.taskId), ["one"]);
  scheduler.dispose();
});

test("seven resident workers continuously consume 32 tasks plus 12 added during execution", async () => {
  const h = new Harness(7);
  h.cap = 7;
  h.enqueue(...Array.from({ length: 32 }, (_, i) => task("task-" + i)));
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  assert.equal(h.reads, 1);
  let completed = 0;
  while (h.board.claims?.length) {
    const claims = h.board.claims;
    assert.equal(claims.length, Math.min(7, h.board.tasks.length - completed));
    assert.equal(h.pool.workers.filter(w => w.state === "assigned").length, claims.length);
    assert.equal(new Set(claims.map(c => c.workerId)).size, claims.length);
    if (completed === 14) {
      h.enqueue(...Array.from({ length: 12 }, (_, i) => task("added-" + i)));
      scheduler.markDirty("root");
    }
    const results = await Promise.all(claims.map(c => scheduler.doneAndClaimNext("root", h.done(c))));
    for (const result of results) assert.equal(success(result).status, "DONE");
    completed += claims.length;
    await scheduler.flush();
  }
  assert.equal(completed, 44);
  assert.ok(h.board.tasks.every(t => t.status === "done" && t.evidence === "Verified " + t.taskId));
  assert.ok(h.pool.workers.every(w => w.state === "idle" && w.assignment === null));
  assert.equal(new Set(h.sent.map(c => c.taskId)).size, 44);
  assert.equal(h.journal.seq, 44);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("physical workspace locks precede Root, persist precedes publication, delivery follows both releases", async () => {
  const h = new Harness();
  h.identities = new Map([["alpha", "z"], ["main", "b"], ["omega", "a"]]);
  h.enqueue(task("one", { writePaths: ["src/**"] }));
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  assert.deepEqual(h.log, ["read", "workspace omega,main,alpha", "root", "check", "commit",
    "persist", "publish", "release root", "release workspace", "send"]);
  assert.equal(h.pool.workers[0].workerVersion, 2);
  assert.deepEqual(h.pool.workers[0].assignment, { taskId: "one", attempt: 1 });
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("overlapping alias paths queue, disjoint work proceeds and a release wakes another idle worker", async () => {
  const h = new Harness(3);
  h.identities.set("alias", "physical");
  h.pool.workers[1].workspaceId = "alias";
  h.enqueue(task("owner", { writePaths: ["src/**"] }), task("queued", { writePaths: ["src/a.ts"] }),
    task("other", { writePaths: ["docs"] }));
  h.verify = (w, id) => id !== "queued" || w.workerId === "worker-1";
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  assert.deepEqual(h.sent.map(c => c.taskId), ["owner", "other"]);
  const other = h.board.claims!.find(c => c.taskId === "other")!;
  success(await scheduler.doneAndClaimNext("root", h.done(other)));
  const owner = h.board.claims![0];
  assert.equal(success(await scheduler.doneAndClaimNext("root", h.done(owner))).claim, null);
  h.tick(10);
  await scheduler.flush();
  assert.deepEqual(h.sent.map(c => c.taskId), ["owner", "other", "queued"]);
  assert.equal(h.sent[2].workspaceId, "alias");
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("high priority wins immediately, aging wakes the Root and breaks a capped tie by enqueue order", async () => {
  const h = new Harness();
  h.enqueue(task("old", { priority: 0 }), task("urgent", { priority: 9 }));
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  assert.equal(h.sent[0].taskId, "urgent");
  assert.equal(h.timers.size, 1);
  h.tick(SWARM_AGING_INTERVAL_MS);
  await scheduler.flush();
  assert.equal(h.reads, 2);
  h.tick(SWARM_AGING_INTERVAL_MS * 8);
  await scheduler.flush();
  assert.equal(h.timers.size, 0);
  h.enqueue(task("new", { priority: 9 }));
  const result = success(await scheduler.doneAndClaimNext("root", h.done(h.sent[0])));
  assert.equal(result.claim?.taskId, "old");
  scheduler.dispose();
});

test("concurrent schedulers and active pulls never double assign or push a replay", async () => {
  const h = new Harness(4);
  h.enqueue(...Array.from({ length: 8 }, (_, i) => task("todo-" + i)));
  const first = h.scheduler();
  const second = h.scheduler();
  const input = h.request(0, "take");
  const [pull, replay] = await Promise.all([
    first.claimNextForWorker("root", input), second.claimNextForWorker("root", input),
    ...Array.from({ length: 30 }, (_, i) => (i % 2 ? first : second).schedule("root")),
  ]);
  assert.equal(success(pull).claim?.claimId, success(replay).claim?.claimId);
  assert.equal(success(replay).replayed, true);
  assert.equal(h.sent.length, 4);
  assert.equal(new Set(h.sent.map(c => c.taskId)).size, 4);
  assert.equal(new Set(h.sent.map(c => c.workerId)).size, 4);
  assert.equal(h.board.claims?.length, 4);
  assert.deepEqual(h.errors, []);
  first.dispose();
  second.dispose();
});

test("negative claim_next outcomes are durable and never consume later work on replay", async () => {
  for (const status of ["EMPTY", "WAITING_DEPENDENCY", "WAITING_RESOURCE", "WAITING_APPROVAL", "NO_MATCH", "DRAINING"]) {
    const h = new Harness();
    if (status === "WAITING_DEPENDENCY") h.enqueue(task("before", { roleId: "qa" }), task("after", { dependsOn: ["before"] }));
    if (status === "WAITING_RESOURCE") {
      h.enqueue(task("locked", { writePaths: ["src/a.ts"] }));
      h.external = [{
        serverId: "local", rootRef: "other", workspaceId: "main", roleId: "qa", taskId: "held", path: "src", source: "static",
      }];
    }
    if (status === "WAITING_APPROVAL") {
      h.enqueue(task("proposal"));
      h.board = { ...h.board, tasks: h.board.tasks.map(t => ({ ...t, approvalState: "proposed" })) };
    }
    if (status === "NO_MATCH") h.enqueue(task("qa", { roleId: "qa" }));
    if (status === "DRAINING") h.board = { ...h.board, status: "draining" };
    const first = h.scheduler();
    const input = h.request(0, "pull");
    const response = success(await first.claimNextForWorker("root", input));
    assert.equal(response.status, status);
    assert.equal(response.claim, null);
    first.dispose();
    h.board = SwarmBoardSnapshotSchema.parse(JSON.parse(JSON.stringify(h.board)));
    if (status !== "DRAINING") h.enqueue(task("added"));
    const revision = h.board.revision;
    const second = h.scheduler();
    const replay = success(await second.claimNextForWorker("root", input));
    assert.deepEqual(replay, { ...response, replayed: true });
    assert.equal(h.board.revision, revision);
    assert.equal(h.sent.length, 0);
    second.dispose();
  }
});

async function returnFirstTask(h: Harness, scheduler: SwarmPoolScheduler, fields?: Partial<SwarmPlanTaskSpec>) {
  h.enqueue(task("returned", fields));
  const claim = success(await scheduler.claimNextForWorker("root", h.request(0, "first"))).claim!;
  success(await scheduler.doneAndClaimNext("root", h.done(claim)));
  const { taskId, version, attempt } = h.board.tasks[0];
  h.board = success(sendBackSwarmPoolTask(h.board, {
    actor: commander, operationId: "return", nowMs: h.now, taskId, taskVersion: version, attempt, feedback: "Revise",
  })).board;
}

test("claim_next can retry unverified ready seats with the same operation after authorization changes", async () => {
  const h = new Harness();
  const scheduler = h.scheduler();
  await returnFirstTask(h, scheduler);
  h.enqueue(task("review", {
    roleId: "qa", claimMode: "collaborative", slots: [{ roleId: "backend" }, { roleId: "qa" }],
  }), task("other", { roleId: "qa" }));
  h.verify = (_worker, id) => id !== "review";
  const request = h.request(0, "pull");
  const before = h.board;
  assert.deepEqual(await scheduler.claimNextForWorker("root", request), { ok: false, code: "VERIFICATION_REQUIRED" });
  assert.equal(h.board, before);
  h.verify = () => true;
  const retry = success(await scheduler.claimNextForWorker("root", request));
  assert.equal(retry.replayed, false);
  assert.equal(retry.claim?.taskId, "review");
  assert.equal(retry.claim?.slotId, "slot-1");
  scheduler.dispose();
});

test("claim_next keeps resource waits for a verified blocked task or exhausted capacity", async () => {
  const h = new Harness();
  h.enqueue(task("unverified"), task("locked", { writePaths: ["src/a.ts"] }));
  h.verify = (_worker, id) => id === "locked";
  h.external = [{
    serverId: "local", rootRef: "other", workspaceId: "main", roleId: "qa", taskId: "held", path: "src", source: "static",
  }];
  const scheduler = h.scheduler();
  assert.equal(success(await scheduler.claimNextForWorker("root", h.request(0, "mixed"))).status, "WAITING_RESOURCE");
  h.cap = 0;
  h.verify = () => false;
  assert.equal(success(await scheduler.claimNextForWorker("root", h.request(0, "full"))).status, "WAITING_RESOURCE");
  scheduler.dispose();
});

test("worker requests reject mismatched bindings, invalid commands and operation reuse across epochs", async () => {
  const h = new Harness();
  h.enqueue(task("contract", { contractRefs: ["api"] }));
  const scheduler = h.scheduler();
  const input = h.request(0, "pull");
  const revision = h.board.revision;
  for (const actor of [
    { ...input.actor, bound: false }, { ...input.actor, agentId: "stranger" }, { ...input.actor, generation: 2 },
  ]) {
    assert.deepEqual(await scheduler.claimNextForWorker("root", { ...input, actor }), { ok: false, code: "UNAUTHORIZED" });
  }
  const malformed = { ...input, claimId: "bad" };
  assert.deepEqual(await scheduler.claimNextForWorker("root", malformed), { ok: false, code: "INVALID_TRANSITION" });
  assert.deepEqual(await scheduler.doneAndClaimNext("root", { ...malformed, claimVersion: 0, evidence: "" }),
    { ok: false, code: "INVALID_TRANSITION" });
  assert.equal(h.board.revision, revision);
  assert.equal(success(await scheduler.claimNextForWorker("root", input)).status, "WAITING_DEPENDENCY");
  h.epochs.set(input.workerId, 2);
  assert.deepEqual(await scheduler.claimNextForWorker("root", input), { ok: false, code: "UNAUTHORIZED" });
  assert.deepEqual(await scheduler.claimNextForWorker("root", { ...input, workerEpoch: 2 }),
    { ok: false, code: "OPERATION_ID_CONFLICT" });
  assert.equal(h.sent.length, 0);
  scheduler.dispose();
});

test("done and handoff use one receipt and revision, preserve evidence on verification or final lease rejection", async () => {
  for (const mode of ["ok", "unverified", "conflict", "capped"]) {
    const h = new Harness();
    h.enqueue(task("one", { writePaths: ["src"] }), task("next", { dependsOn: ["one"], writePaths: ["src/x"] }));
    const scheduler = h.scheduler();
    const first = success(await scheduler.claimNextForWorker("root", h.request(0, "pull")));
    const input = h.done(first.claim!);
    const revision = h.board.revision;
    if (mode === "unverified") h.verify = (_w, id) => id !== "next";
    if (mode === "conflict") h.failCommit = true;
    if (mode === "capped") h.policy.maxConsecutiveClaims = 1;
    const response = success(await scheduler.doneAndClaimNext("root", input));
    assert.equal(h.board.revision, revision + 1);
    assert.equal(h.board.tasks[0].status, "done");
    assert.equal(h.board.tasks[0].evidence, input.evidence);
    assert.equal(response.claim?.taskId, mode === "ok" ? "next" : undefined);
    assert.equal(h.pool.workers[0].state, mode === "ok" ? "assigned" : "idle");
    assert.equal(h.board.tasks[1].status, mode === "ok" ? "claimed" : "pending");
    const replay = success(await scheduler.doneAndClaimNext("root", input));
    assert.deepEqual(replay, { ...response, replayed: true });
    assert.deepEqual(await scheduler.doneAndClaimNext("root", { ...input, evidence: "changed" }),
      { ok: false, code: "OPERATION_ID_CONFLICT" });
    assert.equal(h.sent.length, mode === "ok" ? 2 : 1);
    scheduler.dispose();
  }
});

test("index failure before the Root lock publishes only the completed claim and replays its receipt", async () => {
  const h = new Harness(3);
  h.enqueue(task("one", { writePaths: ["src"] }), task("peer", { writePaths: ["docs"] }),
    task("next", { dependsOn: ["one"], writePaths: ["src/a"] }));
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  const [first, peer] = h.sent;
  const input = h.done(first);
  const revision = h.board.revision;
  h.indexFailure = "acquire";
  const result = success(await scheduler.doneAndClaimNext("root", input));
  assert.equal(result.status, "DONE");
  assert.equal(result.claim, null);
  assert.equal(result.receipt?.operationId, input.operationId);
  assert.equal(result.receipt?.nextClaimId, null);
  assert.equal(h.board.revision, revision + 1);
  assert.equal(h.board.tasks[0].evidence, input.evidence);
  assert.deepEqual(h.board.tasks.map(t => t.status), ["done", "claimed", "pending"]);
  assert.deepEqual(h.board.claims, [peer]);
  assert.deepEqual(h.pool.workers.map(w => w.state), ["idle", "assigned", "idle"]);
  assert.deepEqual(await scheduler.claimNextForWorker("root", h.request(0, "pull-again")),
    { ok: false, code: "CLAIM_INDEX_UNAVAILABLE" });
  h.board = SwarmBoardSnapshotSchema.parse(JSON.parse(JSON.stringify(h.board)));
  assert.deepEqual(await scheduler.doneAndClaimNext("root", input), { ...result, replayed: true });
  h.indexFailure = undefined;
  assert.deepEqual(await scheduler.doneAndClaimNext("root", input), { ...result, replayed: true });
  assert.deepEqual(await scheduler.doneAndClaimNext("root", { ...input, evidence: "other" }),
    { ok: false, code: "OPERATION_ID_CONFLICT" });
  assert.equal(h.board.revision, revision + 1);
  assert.equal(h.sent.length, 2);
  scheduler.dispose();
});

test("an invalidated lease also disables a read-only handoff", async () => {
  const h = new Harness();
  h.enqueue(task("one"), task("two", { dependsOn: ["one"] }));
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  h.indexFailure = "lease";
  const result = success(await scheduler.doneAndClaimNext("root", h.done(h.sent[0])));
  assert.equal(result.claim, null);
  assert.deepEqual(h.board.tasks.map(t => t.status), ["done", "pending"]);
  assert.equal(h.board.tasks[0].evidence, "Verified one");
  scheduler.dispose();
});

test("completion without an index rechecks claim CAS and propagates persistence failures", async () => {
  const h = new Harness();
  h.enqueue(task("only"));
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  const input = h.done(h.sent[0]);
  h.indexFailure = "acquire";
  h.beforeRoot = () => {
    h.board = { ...h.board, claims: [{ ...h.sent[0], version: 2, status: "in_progress" }] };
  };
  assert.deepEqual(await scheduler.doneAndClaimNext("root", input), {
    ok: false, code: "VERSION_CONFLICT", retry: "read", expected: { name: "claimVersion", current: 2 }, currentStatus: "in_progress",
  });
  h.failPersistence = true;
  const current = { ...input, claimVersion: 2 };
  assert.deepEqual(await scheduler.doneAndClaimNext("root", current), { ok: false, code: "WRITE_FAILED" });
  assert.equal(h.board.claims?.length, 1);
  assert.equal(h.pool.workers[0].state, "assigned");
  h.failPersistence = false;
  assert.equal(success(await scheduler.doneAndClaimNext("root", current)).claim, null);
  assert.equal(h.board.tasks[0].evidence, input.evidence);
  scheduler.dispose();
});

test("Root rechecks worker version, epoch, authorization, capacity, checkout, task and seat CAS", async () => {
  const changes: ((h: Harness) => void)[] = [
    h => { h.pool = { ...h.pool, workers: [{ ...worker(0), workerVersion: 2 }] }; },
    h => { h.epochs.set("worker-0", 2); },
    h => { h.authorizationVersion = "revoked"; },
    h => { h.cap = 0; },
    h => { h.identities.set("main", "moved"); },
    h => { h.board = { ...h.board, tasks: h.board.tasks.map(t => ({ ...t, version: t.version + 1 })) }; },
    h => { h.board = { ...h.board, tasks: h.board.tasks.map(t => ({
      ...t, slots: t.slots?.map(slot => ({ ...slot, slotAttempt: slot.slotAttempt + 1 })),
    })) }; },
  ];
  for (const change of changes) {
    const h = new Harness();
    h.enqueue(task("review", { claimMode: "collaborative", maxParticipants: 2 }));
    h.beforeRoot = () => change(h);
    const scheduler = h.scheduler();
    const result = await scheduler.claimNextForWorker("root", h.request(0, "pull"));
    assert.ok(!result.ok || !result.claim);
    assert.equal(h.board.claims?.length ?? 0, 0);
    assert.equal(h.sent.length, 0);
    assert.equal(h.pool.workers[0].assignment, null);
    scheduler.dispose();
  }
});

test("a concurrent change to another worker cannot inherit an earlier host authorization", async () => {
  const h = new Harness(2);
  h.enqueue(task("first"), task("second"));
  const observedReads: number[] = [];
  h.onSend = () => { observedReads.push(h.reads); };
  h.beforeRoot = () => {
    h.pool = { ...h.pool, workers: [worker(0), { ...worker(1), workerVersion: 2 }] };
  };
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  assert.deepEqual(observedReads, [1, 2]);
  assert.deepEqual(h.sent.map(c => c.taskId), ["first", "second"]);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("worktree participants require distinct verified checkouts, quorum releases the remaining worker", async () => {
  const h = new Harness(3);
  h.pool.workers[1].workspaceId = "alias";
  h.pool.workers[2].workspaceId = "tree";
  h.identities.set("alias", "physical");
  h.identities.set("tree", "other");
  h.enqueue(task("joint", {
    claimMode: "collaborative", isolation: "worktree", slots: [{ writePaths: ["src"] }, { writePaths: ["src"] }],
    settlement: "quorum", quorum: 1,
  }));
  const scheduler = h.scheduler();
  await scheduler.schedule("root");
  assert.equal(h.sent.length, 0);
  h.verifiedWorktree = true;
  await scheduler.schedule("root");
  assert.deepEqual(h.sent.map(c => c.workspaceId), ["main", "tree"]);
  assert.equal(new Set(h.sent.map(c => c.slotId)).size, 2);
  const result = success(await scheduler.doneAndClaimNext("root", h.done(h.sent[0])));
  assert.deepEqual(result.receipt?.revokedClaimIds, [h.sent[1].claimId]);
  assert.equal(h.board.claims?.length, 0);
  assert.ok(h.pool.workers.every(w => w.state === "idle"));
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("persistence failure leaves both projections unchanged and delivery failures cannot roll back a commit", async () => {
  const h = new Harness();
  h.enqueue(task("one"));
  h.failPersistence = true;
  const input = h.request(0, "pull");
  const scheduler = h.scheduler();
  const prior = h.board;
  assert.deepEqual(await scheduler.claimNextForWorker("root", input), { ok: false, code: "WRITE_FAILED" });
  assert.equal(h.board, prior);
  assert.equal(h.pool.workers[0].state, "idle");
  assert.equal(h.journal.seq, 0);
  assert.ok(!h.log.includes("publish") && !h.log.includes("send"));
  h.failPersistence = false;
  h.onSend = () => { throw new Error("delivery unavailable"); };
  assert.equal(success(await scheduler.claimNextForWorker("root", input)).status, "CLAIMED");
  assert.equal(h.errors.length, 1);
  assert.equal(h.board.claims?.length, 1);
  assert.equal(success(await scheduler.claimNextForWorker("root", input)).replayed, true);
  assert.equal(h.sent.length, 1);
  scheduler.dispose();
});

test("one timer merges roots, coalesces in-flight activity and fences late reads after dispose", async () => {
  const h = new Harness();
  const scheduler = h.scheduler();
  for (let i = 0; i < 25; i++) {
    scheduler.markDirty("a");
    scheduler.markDirty("b");
  }
  assert.equal(h.timers.size, 1);
  h.tick(9);
  assert.equal(h.reads, 0);
  h.tick(1);
  await scheduler.flush();
  assert.equal(h.reads, 2);
  h.onRead = async () => {
    if (h.reads === 3) for (let i = 0; i < 10; i++) scheduler.markDirty("a");
  };
  await scheduler.schedule("a");
  assert.equal(h.reads, 4);
  h.enqueue(task("one"));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.onRead = () => gate;
  const pending = scheduler.schedule("a");
  await Promise.resolve();
  scheduler.markDirty("b");
  scheduler.dispose();
  release();
  await pending;
  scheduler.markDirty("a");
  await scheduler.flush();
  assert.equal(h.reads, 5);
  assert.equal(h.timers.size, 0);
  assert.equal(h.sent.length, 0);
});

test("a wait that clears during grace lets the same resident take the seat immediately", async () => {
  const h = new Harness();
  const resident = h.pool.workers[0];
  h.blockedWaiting.add(resident.workerId);
  h.enqueue(task("ready", { priority: 9 }));
  const scheduler = h.scheduler({ onScaleUp() { assert.fail("Unexpected replacement"); } });
  await scheduler.schedule("root");
  assert.equal(h.sent.length, 0);
  assert.deepEqual([...h.timers.values()].map(timer => timer.at), [h.now + 60_000]);
  h.tick(30_000);
  h.blockedWaiting.clear();
  await scheduler.schedule("root");
  assert.deepEqual(h.sent.map(c => c.workerId), [resident.workerId]);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("a long-idle resident gets a full minute from the first observed wait before replacement", async () => {
  const h = new Harness();
  h.cap = 1;
  h.tick(90_000);
  h.blockedWaiting.add("worker-0");
  h.enqueue(task("ready", { priority: 9, claimMode: "collaborative", slots: [{ roleId: "qa" }, { roleId: "backend" }] }));
  const replacements: SwarmRotationSeat[] = [];
  const scheduler = h.scheduler({
    onScaleUp(_key, targets, replacement) {
      h.unlocked();
      assert.deepEqual(targets, [{ roleId: "backend", count: 1 }]);
      assert.equal(h.pool.workers[0].state, "retired");
      assert.ok(replacement);
      replacements.push(replacement);
      const fresh = worker(1);
      h.epochs.set(fresh.workerId, 1);
      h.pool = { ...h.pool, workers: [...h.pool.workers, fresh], poolVersion: h.pool.poolVersion + 1 };
    },
  });
  await scheduler.schedule("root");
  assert.equal(h.pool.workers[0].state, "idle");
  assert.deepEqual([...h.timers.values()].map(timer => timer.at), [h.now + 60_000]);
  h.tick(59_999);
  await scheduler.flush();
  assert.equal(h.reads, 1);
  assert.equal(h.pool.workers[0].state, "idle");
  assert.equal(h.sent.length, 0);
  h.tick(1);
  await scheduler.flush();
  assert.deepEqual(h.errors, []);
  assert.deepEqual(replacements.map(r => [r.taskId, r.slotId]), [["ready", "slot-2"]]);
  assert.deepEqual(h.sent.map(c => [c.workerId, c.taskId, c.slotId]), [["worker-1", "ready", "slot-2"]]);
  scheduler.dispose();
});

test("a cleared wait and a new worker epoch each restart the grace period", async () => {
  const h = new Harness();
  const scheduler = h.scheduler({ onScaleUp() { assert.fail("Unexpected replacement"); } });
  h.blockedWaiting.add("worker-0");
  await scheduler.schedule("root");
  h.tick(60_000);
  h.blockedWaiting.clear();
  await scheduler.schedule("root");
  h.blockedWaiting.add("worker-0");
  h.enqueue(task("ready", { priority: 9 }));
  await scheduler.schedule("root");
  assert.deepEqual([...h.timers.values()].map(timer => timer.at), [h.now + 60_000]);
  h.tick(45_000);
  h.epochs.set("worker-0", 2);
  await scheduler.schedule("root");
  assert.deepEqual([...h.timers.values()].map(timer => timer.at), [h.now + 60_000]);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("a waiting resident stays while another worker can serve the seat after a file lock clears", async () => {
  const h = new Harness(2);
  h.blockedWaiting.add("worker-0");
  h.enqueue(task("ready", { writePaths: ["src/index.ts"] }));
  h.external = [{
    serverId: "local", rootRef: "other", workspaceId: "main", roleId: "qa", taskId: "held", path: "src", source: "static",
  }];
  const scheduler = h.scheduler({ onScaleUp() { assert.fail("Unexpected replacement"); } });
  await scheduler.schedule("root");
  h.tick(60_000);
  await scheduler.schedule("root");
  assert.deepEqual(h.pool.workers.map(w => w.state), ["idle", "idle"]);
  h.external = [];
  await scheduler.schedule("root");
  assert.deepEqual(h.sent.map(c => c.workerId), ["worker-1"]);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("waiting rotation requires a verified seat, matching parent, capacity and permission to scale", async () => {
  const h = new Harness();
  h.blockedWaiting.add("worker-0");
  const scheduler = h.scheduler({ onScaleUp() { assert.fail("Unexpected replacement"); } });
  const staysIdle = async () => {
    await scheduler.schedule("root");
    assert.equal(h.pool.workers[0].state, "idle");
    assert.deepEqual(h.errors, []);
  };
  await staysIdle();
  h.tick(60_000);
  h.enqueue(task("ready", { priority: 9 }));
  h.verify = () => false;
  await staysIdle();
  h.verify = () => true;
  h.pool.workers[0].parentAgentId = "other";
  await staysIdle();
  h.pool.workers[0].parentAgentId = "root";
  scheduler.recordScaleFailure("root", h.root(), "backend", "WORKSPACE_CREATE_UNAUTHORIZED");
  await staysIdle();
  scheduler.clearScaleFailures("root");
  h.cap = 1;
  h.agents = [running("direct")];
  await staysIdle();
  h.agents = [];
  h.beforeRoot = () => { h.agents = [running("direct")]; };
  await staysIdle();
  assert.equal(h.beforeRoot, undefined);
  assert.deepEqual(h.sent, []);
  scheduler.dispose();
});

for (const reason of ["claim cap", "shared checkout"] as const) {
  test("a full single-worker pool replaces an idle worker blocked by " + reason, async () => {
    const h = new Harness();
    h.cap = 1;
    const worktree = reason === "shared checkout";
    if (!worktree) h.policy.maxConsecutiveClaims = 1;
    h.enqueue(task("first"), task("next", { dependsOn: ["first"], isolation: worktree ? "worktree" : "inherit" }));
    const retired: string[] = [];
    const scheduler = h.scheduler({
      onRetireIdle(_key, workers) {
        h.unlocked();
        retired.push(...workers.map(w => w.workerId));
      },
      onScaleUp(_key, targets) {
        h.unlocked();
        assert.deepEqual(targets, [{ roleId: "backend", count: 1 }]);
        assert.equal(h.pool.workers[0].state, "retired");
        assert.equal(computeSwarmAuthoritativeCapacity(h.root().capacityInput).totalAvailableSlots, 1);
        const fresh = worker(1);
        if (worktree) {
          fresh.workspaceId = "tree";
          h.identities.set("tree", "separate");
          h.verifiedWorktree = true;
        }
        h.epochs.set(fresh.workerId, 1);
        h.pool = { ...h.pool, workers: [...h.pool.workers, fresh], poolVersion: h.pool.poolVersion + 1 };
      },
    });
    await scheduler.schedule("root");
    assert.deepEqual(retired, []);
    const done = success(await scheduler.doneAndClaimNext("root", h.done(h.sent[0])));
    assert.equal(done.claim, null);
    await scheduler.flush();
    assert.deepEqual(h.errors, []);
    assert.deepEqual(retired, ["worker-0"]);
    assert.deepEqual(h.sent.map(c => [c.workerId, c.taskId]), [["worker-0", "first"], ["worker-1", "next"]]);
    assert.equal(h.sent[1].workspaceId, worktree ? "tree" : "main");
    success(await scheduler.doneAndClaimNext("root", h.done(h.sent[1])));
    assert.ok(h.board.tasks.every(t => t.status === "done"));
    scheduler.dispose();
  });
}

test("a pool over the limit retires exhausted workers until a replacement fits", async () => {
  const h = new Harness(4);
  h.cap = 2;
  h.policy.maxConsecutiveClaims = 1;
  h.enqueue(...Array.from({ length: 6 }, (_, i) => task("task-" + i)));
  const residents: number[] = [];
  const scheduler = h.scheduler({
    onScaleUp(_key, targets) {
      assert.deepEqual(targets, [{ roleId: "backend", count: 1 }]);
      residents.push(h.pool.workers.filter(w => w.state !== "retired").length);
      const fresh = worker(h.pool.workers.length);
      h.epochs.set(fresh.workerId, 1);
      h.pool = { ...h.pool, workers: [...h.pool.workers, fresh], poolVersion: h.pool.poolVersion + 1 };
    },
  });
  await scheduler.schedule("root");
  while (h.board.claims?.length) {
    assert.equal(success(await scheduler.doneAndClaimNext("root", h.done(h.board.claims[0]))).claim, null);
    await scheduler.flush();
  }
  assert.ok(h.board.tasks.every(t => t.status === "done"));
  // Creation keeps its own rule: idle residents hold a slot until they retire.
  assert.deepEqual(residents, [1, 1]);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("an exhausted worker still leaves after its idle period when the pool exceeds the limit", async () => {
  const h = new Harness(2);
  h.cap = 1;
  h.policy.maxConsecutiveClaims = 1;
  h.enqueue(task("one"));
  const retired: string[] = [];
  const scheduler = h.scheduler({ onRetireIdle(_key, workers) { retired.push(...workers.map(w => w.workerId)); } });
  await scheduler.schedule("root");
  const [claim] = h.board.claims!;
  success(await scheduler.doneAndClaimNext("root", h.done(claim)));
  await scheduler.flush();
  assert.deepEqual(retired, []);
  h.tick(h.policy.idleRetireMs);
  await scheduler.flush();
  assert.deepEqual(retired, [claim.workerId]);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("a healthy worker is replaced only when the pool fits the limit", async () => {
  const h = new Harness(3);
  h.cap = 2;
  h.enqueue(task("tree", { isolation: "worktree" }));
  const targets: number[] = [];
  const scheduler = h.scheduler({ onScaleUp(_key, [target]) { targets.push(target.count); } });
  await scheduler.schedule("root");
  const { reads } = h;
  h.tick(1_000);
  await scheduler.flush();
  assert.equal(h.reads, reads);
  h.cap = 3;
  h.beforeRoot = () => { h.agents = [running("direct")]; };
  await scheduler.schedule("root");
  assert.ok(h.pool.workers.every(w => w.state === "idle"));
  h.agents = [];
  await scheduler.schedule("root");
  assert.deepEqual(h.pool.workers.map(w => w.state).sort(), ["idle", "idle", "retired"]);
  assert.deepEqual(targets, [1]);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("send_back rotates the only worker and requests a replacement for the returned task", async () => {
  const h = new Harness();
  h.cap = 1;
  const replacements: (string | undefined)[] = [];
  const scheduler = h.scheduler({
    onScaleUp(_key, targets, replacement) {
      assert.deepEqual(targets, [{ roleId: "backend", count: 1 }]);
      replacements.push(replacement?.taskId);
    },
  });
  await returnFirstTask(h, scheduler);
  assert.equal(success(await scheduler.claimNextForWorker("root", h.request(0, "retry"))).status, "NO_MATCH");
  await scheduler.flush("root");
  assert.deepEqual(h.errors, []);
  assert.equal(h.pool.workers[0].state, "retired");
  assert.deepEqual(replacements, ["returned"]);
  scheduler.dispose();
});

for (const state of ["provisioning", "opening"] as const) {
  test("a waiting resident stays while its role has a worker " + state, async () => {
    const h = new Harness(2);
    h.blockedWaiting.add("worker-0");
    h.pool.workers[1] = { ...worker(1), state, idleSinceMs: null };
    h.enqueue(task("ready", { priority: 9 }));
    const scheduler = h.scheduler({ onScaleUp() { assert.fail("Unexpected replacement"); } });
    await scheduler.schedule("root");
    h.tick(60_000);
    await scheduler.schedule("root");
    assert.deepEqual(h.pool.workers.map(w => w.state), ["idle", state]);
    assert.deepEqual(h.errors, []);
    scheduler.dispose();
  });

  test("send_back waits for a matching " + state + " worker before rotating again", async () => {
    const h = new Harness(2);
    h.pool.workers[1] = { ...worker(1), state, idleSinceMs: null };
    const scheduler = h.scheduler({ onScaleUp() { assert.fail("Unexpected replacement"); } });
    await returnFirstTask(h, scheduler);
    await scheduler.schedule("root");
    assert.deepEqual(h.errors, []);
    assert.deepEqual(h.pool.workers.map(w => w.state), ["idle", state]);
    scheduler.dispose();
  });
}

test("send_back waits for a file lock when another idle worker can take the task", async () => {
  const h = new Harness(2);
  const scheduler = h.scheduler({ onScaleUp() { assert.fail("Unexpected replacement"); } });
  await returnFirstTask(h, scheduler, { writePaths: ["src/a.ts"] });
  h.external = [{
    serverId: "local", rootRef: "other", workspaceId: "main", roleId: "qa", taskId: "held", path: "src", source: "static",
  }];
  await scheduler.schedule("root");
  assert.deepEqual(h.pool.workers.map(w => w.state), ["idle", "idle"]);
  assert.equal(h.board.tasks[0].status, "pending");
  h.external = [];
  await scheduler.schedule("root");
  assert.equal(h.board.claims?.[0]?.workerId, "worker-1");
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("send_back prefers the excluded worker once the other checkout is known to be incompatible", async () => {
  const h = new Harness(2);
  h.pool.workers[0].workspaceId = "alias";
  h.identities.set("alias", "target-checkout");
  h.identities.set("target", "target-checkout");
  const scheduler = h.scheduler({
    async readHost() { return { ...h.host(), taskWorkspaces: new Map([["returned", "target"]]) }; },
    onScaleUp(_key, _targets, replacement) { assert.equal(replacement?.taskId, "returned"); },
  });
  await returnFirstTask(h, scheduler);
  h.identities.delete("alias");
  h.identities.delete("main");
  await scheduler.schedule("root");
  assert.deepEqual(h.pool.workers.map(w => w.state), ["idle", "idle"]);
  h.identities.set("main", "physical");
  await scheduler.schedule("root");
  assert.deepEqual(h.pool.workers.map(w => w.state), ["retired", "idle"]);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("a sole submitter rotates for the remaining collaborative seat", async () => {
  const h = new Harness();
  h.enqueue(task("shared", { claimMode: "collaborative", maxParticipants: 2 }));
  const slots: (string | undefined)[] = [];
  const scheduler = h.scheduler({ onScaleUp(_key, _targets, replacement) { slots.push(replacement?.slotId); } });
  await scheduler.schedule("root");
  const done = success(await scheduler.doneAndClaimNext("root", h.done(h.sent[0])));
  assert.equal(done.claim, null);
  await scheduler.flush("root");
  assert.deepEqual(h.errors, []);
  assert.equal(h.pool.workers[0].state, "retired");
  assert.deepEqual(slots, ["slot-2"]);
  scheduler.dispose();
});

test("a revoked worker rotates for the same collaborative seat on retry", async () => {
  const h = new Harness();
  h.enqueue(task("shared", { claimMode: "collaborative", slots: [{ roleId: "backend" }, { roleId: "qa" }] }));
  const slots: (string | undefined)[] = [];
  const scheduler = h.scheduler({ onScaleUp(_key, _targets, replacement) { slots.push(replacement?.slotId); } });
  await scheduler.schedule("root");
  const claim = h.sent[0];
  h.board = success(revokeSwarmClaim(h.board, {
    actor: commander, operationId: "revoke", nowMs: h.now, claimId: claim.claimId, claimVersion: claim.version,
    reason: "Retry with a different worker",
  })).board;
  h.pool.workers[0] = success(transitionPoolWorker(h.pool.workers[0], {
    expectedWorkerVersion: h.pool.workers[0].workerVersion, state: "idle", nowMs: h.now,
  })).worker;
  await scheduler.schedule("root");
  assert.deepEqual(h.errors, []);
  assert.equal(h.pool.workers[0].state, "retired");
  assert.deepEqual(slots, [claim.slotId]);
  scheduler.dispose();
});

test("rotation follows priority and rechecks open slots, approvals and dependencies before provisioning", async () => {
  const h = new Harness();
  h.cap = 1;
  h.policy.maxConsecutiveClaims = 1;
  h.enqueue(
    task("first", { priority: 9 }),
    task("downstream", { dependsOn: ["main"], isolation: "worktree", priority: 9 }),
    task("tree", { isolation: "worktree", priority: 2 }),
    task("main", { priority: 7, claimMode: "collaborative", slots: [{ roleId: "qa" }, { roleId: "backend" }] }),
  );
  const seats = (replacement?: SwarmRotationSeat) => rankSwarmWorkerSeats(h.board, h.now, replacement)
    .filter(seat => seat.roleId === "backend" && seat.parentAgentId === "root")
    .map(({ task, slot }) => [task.taskId, slot?.slotId]);
  const scheduler = h.scheduler({
    onRetireIdle() {
      assert.deepEqual(seats(), [["main", "slot-2"], ["tree", undefined]]);
      h.board = { ...h.board, revision: h.board.revision + 1, tasks: h.board.tasks.map(item =>
        item.taskId === "main" ? { ...item, approvalState: "proposed" } : item) };
    },
    onScaleUp(_key, _targets, replacement) {
      assert.equal(replacement?.taskId, "main");
      assert.equal(replacement.slotId, "slot-2");
      assert.deepEqual(seats(replacement), [["tree", undefined]]);
      const fresh = { ...worker(1), workspaceId: "tree" };
      h.identities.set("tree", "separate");
      h.verifiedWorktree = true;
      h.epochs.set(fresh.workerId, 1);
      h.pool = { ...h.pool, workers: [...h.pool.workers, fresh], poolVersion: h.pool.poolVersion + 1 };
    },
  });
  await scheduler.schedule("root");
  success(await scheduler.doneAndClaimNext("root", h.done(h.sent[0])));
  await scheduler.flush();
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.sent.map(c => c.taskId), ["first", "tree"]);
  scheduler.dispose();
});

test("a file conflict on main cannot divert the replacement for an open worktree seat", async () => {
  const h = new Harness();
  h.enqueue(task("locked", { priority: 9, writePaths: ["src/a.ts"] }), task("tree", { isolation: "worktree" }));
  h.external = [{
    serverId: "local", rootRef: "other", workspaceId: "main", roleId: "qa", taskId: "held", path: "src", source: "static",
  }];
  const placements: string[] = [];
  const scheduler = h.scheduler({
    onScaleUp(_key, _targets, replacement) {
      const ready = rankSwarmWorkerSeats(h.board, h.now, replacement);
      placements.push(ready[0].task.taskId);
      h.enqueue(task("new", { priority: 9 }));
      assert.equal(rankSwarmWorkerSeats(h.board, h.now, replacement)[0].task.taskId, "locked");
    },
  });
  await scheduler.schedule("root");
  assert.deepEqual(h.errors, []);
  assert.deepEqual(placements, ["tree"]);
  scheduler.dispose();
});

test("a capped worker with an empty queue retires at the idle deadline, even at target", async () => {
  const h = new Harness();
  h.policy.maxConsecutiveClaims = 1;
  h.enqueue(task("only"));
  const retired: string[] = [];
  const scheduler = h.scheduler({ onRetireIdle(_key, workers) { retired.push(...workers.map(w => w.workerId)); } });
  await scheduler.schedule("root");
  success(await scheduler.doneAndClaimNext("root", h.done(h.sent[0])));
  await scheduler.flush();
  h.tick(h.policy.idleRetireMs - 1);
  await scheduler.flush();
  assert.deepEqual(retired, []);
  h.tick(1);
  await scheduler.flush();
  assert.deepEqual(retired, ["worker-0"]);
  assert.equal(h.pool.workers[0].state, "retired");
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("a missed pull asks the scheduler to rotate an idle worker onto the ready checkout", async () => {
  const h = new Harness();
  h.identities.set("tree", "other-checkout");
  h.enqueue(task("review", { isolation: "worktree", existingWorkspaceId: "tree", branchName: "topic" }));
  const retired: string[] = [];
  const scheduler = h.scheduler({ onRetireIdle(_key, workers) { retired.push(...workers.map(w => w.workerId)); } });
  const request = h.request(0, "pull");
  const waiting = success(await scheduler.claimNextForWorker("root", request));
  assert.equal(waiting.status, "WAITING_RESOURCE");
  assert.deepEqual(retired, []);
  await scheduler.flush("root");
  assert.deepEqual(retired, ["worker-0"]);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("a file conflict on pull schedules a fresh pass after the resource is released", async () => {
  const h = new Harness();
  h.enqueue(task("write", { writePaths: ["src"] }));
  h.failCommit = true;
  const scheduler = h.scheduler();
  assert.deepEqual(await scheduler.claimNextForWorker("root", h.request(0, "pull")),
    { ok: false, code: "FILE_CLAIM_CONFLICT", conflicts: [] });
  await scheduler.flush("root");
  assert.equal(h.sent[0]?.taskId, "write");
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("scale refusal is per role and survives worker retirement until the request or authorization changes", async () => {
  const h = new Harness(0);
  h.pool.desiredByRole = { backend: 1, qa: 1 };
  const requested: string[][] = [];
  const scheduler = h.scheduler({ onScaleUp(_key, targets) { requested.push(targets.map(row => row.roleId)); } });
  const block = () => scheduler.recordScaleFailure("root", h.root(), "backend", "WORKSPACE_CREATE_UNAUTHORIZED");
  block();
  h.pool.poolVersion++;
  await scheduler.schedule("root");
  await scheduler.schedule("other");
  h.authorizationVersion = "v2";
  await scheduler.schedule("root");
  block();
  h.pool.desiredByRole.backend++;
  await scheduler.schedule("root");
  block();
  h.enqueue(task("changed"));
  await scheduler.schedule("root");
  assert.deepEqual(requested, [["qa"], ...Array(4).fill(["backend", "qa"])]);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("worker rotation skips a busy seat, a transient file conflict and an unverified task", async () => {
  const h = new Harness(2);
  h.enqueue(task("busy", { writePaths: ["src"] }), task("wait", { writePaths: ["src/file"] }),
    task("tree", { isolation: "worktree" }));
  h.verify = (_worker, id) => id !== "tree";
  const retired: string[] = [];
  const scheduler = h.scheduler({ onRetireIdle(_key, workers) { retired.push(...workers.map(w => w.workerId)); } });
  await scheduler.schedule("root");
  h.tick(h.policy.idleRetireMs);
  await scheduler.flush();
  assert.deepEqual(h.pool.workers.map(w => w.state), ["assigned", "idle"]);
  assert.deepEqual(retired, []);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("a missing directory scan cannot reset an idle worker's reload attempt", async () => {
  const h = new Harness();
  h.enqueue(task("first"));
  let scans = 0;
  let reloads = 0;
  const scheduler = h.scheduler({
    async readHost() {
      if (++scans === 2) return null;
      const host = h.host();
      const evidence = new Map(host.evidence);
      const id = h.pool.workers[0].workerId;
      evidence.set(id, { ...evidence.get(id)!, idle: false, async reload() {
        return ++reloads === 1 ? "rescan" : "failed";
      } });
      return { ...host, evidence };
    },
  });
  await scheduler.schedule("root");
  await scheduler.schedule("root");
  assert.deepEqual(h.errors, []);
  assert.equal(reloads, 1);
  assert.equal(h.pool.workers[0].state, "retired");
});

test("a competing board write during a failed reload cannot cause another reload", async () => {
  const h = new Harness();
  h.enqueue(task("first"));
  let reloads = 0;
  const scheduler = h.scheduler({
    async readHost() {
      const host = h.host();
      const evidence = new Map(host.evidence);
      const id = h.pool.workers[0].workerId;
      evidence.set(id, {
        ...evidence.get(id)!, idle: false,
        async reload() {
          h.unlocked();
          if (++reloads === 1) h.enqueue(task("another"));
          return "failed";
        },
      });
      return { ...host, evidence };
    },
  });
  await scheduler.schedule("root");
  await scheduler.schedule("root");
  assert.deepEqual(h.errors, []);
  assert.equal(reloads, 1);
  assert.equal(h.pool.workers[0].state, "retired");
  assert.deepEqual(h.sent, []);
});

test("rotation rechecks an idle seat under the Root lock before releasing capacity", async () => {
  const h = new Harness();
  h.enqueue(task("tree", { isolation: "worktree" }));
  const retired: string[] = [];
  const scheduler = h.scheduler({ onRetireIdle(_key, workers) { retired.push(...workers.map(w => w.workerId)); } });
  h.beforeRoot = () => {
    h.pool = { ...h.pool, workers: [{ ...worker(0), workerVersion: 2, state: "working", idleSinceMs: null,
      assignment: { taskId: "other", attempt: 1 } }] };
  };
  await scheduler.schedule("root");
  assert.equal(h.pool.workers[0].state, "working");
  assert.deepEqual(retired, []);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("scale-up honors available capacity and idle retirement fires outside locks at the policy deadline", async () => {
  const h = new Harness(2);
  h.cap = 3;
  h.pool.desiredByRole = { backend: 1, qa: 3 };
  const scaled: number[] = [];
  const retired: string[] = [];
  const scheduler = h.scheduler({
    onScaleUp(_root, targets) {
      h.unlocked();
      assert.equal(targets[0].roleId, "qa");
      scaled.push(targets[0].count);
    },
    onRetireIdle(_root, workers) {
      h.unlocked();
      retired.push(...workers.map(w => w.workerId));
    },
  });
  await scheduler.schedule("root");
  assert.deepEqual(scaled, [1]);
  assert.deepEqual(retired, []);
  h.tick(1 + h.policy.idleRetireMs - h.now);
  await scheduler.flush();
  assert.deepEqual(retired, ["worker-0"]);
  assert.deepEqual(h.errors, []);
  scheduler.dispose();
});

test("real coordinator publishes the active footprint and blocks a second Root until completion", async () => {
  const h = new Harness();
  const coordinator: WorkspaceClaimCoordinator = new WorkspaceClaimCoordinator({
    async loadRoots() { return { complete: true, roots: [] }; },
    async resolveWorkspace(_serverId, id) {
      assert.equal(coordinator.isWorkspaceLockHeld(), false);
      return { id, workspaceDirectory: process.cwd() };
    },
  });
  const location = await coordinator.location(scope.serverId, "main");
  h.identities.set("main", location.key);
  h.enqueue(task("owner", { writePaths: ["server/swarm-scheduler.ts"] }));
  const scheduler = h.scheduler({
    coordinator: {
      withWorkspaceLocks(scope, operation) {
        return coordinator.withWorkspaceLocks(scope, lease => {
          assert.ok(coordinator.isWorkspaceLockHeld());
          return operation(lease);
        });
      },
    },
    async withRootLock(_key, operation) {
      assert.ok(coordinator.isWorkspaceLockHeld());
      return operation(h.root(), async patch => {
        h.board = patch.board;
        h.pool = patch.workerPool;
        return { ok: true };
      });
    },
    onHandoff(_root, claim) {
      assert.equal(coordinator.isWorkspaceLockHeld(), false);
      h.sent.push(claim);
    },
  });
  const observe = () => coordinator.withWorkspaceLocks({
    serverId: scope.serverId, rootCommanderId: "other", workspaceIds: ["main"],
  }, async lease => lease.claimContext("main").externalHolders.map(holder => holder.path));
  await scheduler.schedule("root");
  assert.deepEqual(h.errors, []);
  assert.deepEqual(await observe(), ["server/swarm-scheduler.ts"]);
  success(await scheduler.doneAndClaimNext("root", h.done(h.sent[0])));
  assert.deepEqual(await observe(), []);
  scheduler.dispose();
});
