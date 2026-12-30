import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { SwarmReservation } from "../../shared/swarm-capacity.ts";
import {
  MAX_SWARM_PERMISSION_IDS, MAX_SWARM_RUNTIME_PRIVATE_BYTES, pruneSwarmRuntimePrivateState, SwarmRuntimePrivateStateSchema,
} from "../../shared/swarm-runtime-state.ts";
import { SWARM_GENERATION_LABEL, SWARM_ROOT_LABEL } from "../hooks.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { SwarmPermissionAlerts, type SwarmPermissionRequest } from "../swarm-permission.ts";
import { swarmPrivateFields } from "../swarm-snapshot-compat.ts";
import { SwarmStore } from "../swarm-store.ts";

async function until(check: () => boolean) {
  const end = performance.now() + 3_000;
  while (!check() && performance.now() < end) await setImmediate();
  assert.ok(check());
}

const request: SwarmPermissionRequest = {
  id: "req-1@2:abcd", kind: "tool", provider: "codex", name: "mcp__paseo__team_swarm_board",
  title: "Board claim", mcp: { server: "paseo", tool: "team_swarm_board" },
  input: { text: "private-arguments" }, metadata: { text: "private-metadata" },
  description: "Read board " + "x".repeat(300), actions: [
    { id: "allow-once", label: "Allow once", behavior: "allow" },
    { id: "reject", label: "Reject", behavior: "deny" },
  ],
};

async function fixture(t: TestContext, patch: Partial<SwarmReservation> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "permission-"));
  const store = new SwarmStore({ directory: join(directory, "swarm-v1") });
  t.after(async () => {
    await store.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const result = await store.getOrCreateRun("local", "root", "config");
  assert.ok(result.ok);
  const { board, updatedAtMs } = result.state;
  const ticket: SwarmReservation = {
    dispatchId: "dispatch", runId: board.runId, generation: board.generation, taskId: "api", roleId: "backend",
    rootCommanderId: "root", parentAgentId: "lead", depth: 2, isReuse: false, workspaceId: "ws",
    targetProvider: "codex", createdAtMs: updatedAtMs, updatedAtMs, expiresAtMs: updatedAtMs + 60_000,
    status: "bound", boundAgentId: "child", deliveryOwner: "doorbell", ...patch,
  };
  const saved = await store.saveState(result.state, { reservations: [ticket] });
  assert.ok(saved.ok);
  const state = () => store.getState("local", "root")!;
  const child = {
    id: "child", status: "running", parentAgentId: ticket.parentAgentId, title: "Server agent",
    metadata: { [SWARM_ROOT_LABEL]: "root", [SWARM_GENERATION_LABEL]: board.generation },
    pendingPermissions: [request],
  };
  const live = {
    lead: { id: "lead", parentAgentId: "root", status: "idle", archivedAt: null as string | null },
    root: { id: "root", status: "idle" }, child,
  };
  const options = {
    local: "local", enabled: true, reject: false, unreachable: "", wait: Promise.resolve(), queued: "",
    refuse: "", refusal: { code: "NOT_ACCEPTED", outcomeUnknown: false },
    hostFailures: 0, sendWait: Promise.resolve(), queueError: false, foreign: "", requireQueued: false,
    refusalText: "", withdrawalFailures: 0, alreadyDispatching: false, recipientReadError: "", missing: "",
  };
  const withdrawals: { id: string; messageId: string; timeout: number }[] = [];
  const sends: { id: string; text: string; options: {
    messageId: string; sourceAgentId: string; sourceAgentServerId: string; activeTurnBehavior: string;
  } }[] = [];
  const reads: string[] = [];
  const paseo = {
    hosts: { list: async () => {
      if (options.hostFailures > 0) {
        options.hostFailures--;
        throw new Error("temporary host outage");
      }
      return { self: { serverId: options.local } };
    } },
    agents: { ref: (id: keyof typeof live) => ({
      address: { serverId: id === options.foreign ? "remote" : "local" },
      async refresh() {
        reads.push(id);
        await options.wait;
        if (id === "lead" && options.recipientReadError) throw new Error(options.recipientReadError);
        if (id === options.unreachable) throw new Error("unreachable");
        if (id === options.missing) return null;
        return { agent: live[id] };
      },
      queue: {
        async list() {
          if (options.queueError) throw new Error("unavailable");
          return { items: options.queued ? [{ id: options.queued }] : [] };
        },
        async withdraw(messageId: string, { timeout }: { timeout: number }) {
          withdrawals.push({ id, messageId, timeout });
          if (options.withdrawalFailures > 0) {
            options.withdrawalFailures--;
            throw new Error("temporary queue failure");
          }
          if (options.alreadyDispatching) return { withdrawn: false, reason: "already_dispatching" };
          if (options.requireQueued && options.queued !== messageId) return { withdrawn: false, reason: "not_found" };
          if (options.queued === messageId) options.queued = "";
          return { withdrawn: true, item: { id: messageId } };
        },
      },
      async send(text: string, config: typeof sends[number]["options"]) {
        sends.push({ id, text, options: config });
        await options.sendWait;
        if (options.refuse === id && options.refusalText) throw new Error(options.refusalText);
        if (options.refuse === id) throw Object.assign(new Error("refused"), options.refusal);
        if (options.reject) throw new Error("uncertain");
      },
    }) },
  } as unknown as HostPaseoApi;
  const counts: number[] = [];
  const createAlerts = (target: SwarmStore) => new SwarmPermissionAlerts(
    target, new AbortController().signal, (_, count) => counts.push(count), () => options.enabled,
  );
  const alerts = createAlerts(store);
  const unsubscribe = store.subscribe(() => alerts.reconcile(state()));
  t.after(() => { unsubscribe(); alerts.dispose(); });
  const before = (input = request) => alerts.handle(paseo, child, input);
  const after = () => alerts.handle(paseo, child, request.id);
  async function restart() {
    alerts.dispose();
    await store.flush();
    const fresh = new SwarmStore({ directory: join(directory, "swarm-v1") });
    const recovery = createAlerts(fresh);
    t.after(async () => { recovery.dispose(); await fresh.dispose(); });
    const signal = new AbortController().signal;
    assert.deepEqual(await fresh.listPermissionRoots(signal), [{ serverId: "local", rootCommanderId: "root" }]);
    assert.deepEqual(fresh.listLoadedRoots(), []);
    await fresh.loadUnfinishedRoots("local", ["root"], signal);
    const state = () => fresh.getState("local", "root")!;
    return { recovery, state };
  }
  async function cold() {
    const fresh = await restart();
    await fresh.recovery.recover(paseo, fresh.state());
    return fresh.state();
  }
  return { alerts, counts, state, ticket, store, child, live, sends, withdrawals, reads, options, paseo, before, after, cold, restart };
}

test("the verified Lead gets one queued, actionable request without raw parameters", async t => {
  const f = await fixture(t);
  await Promise.all([f.before(), f.before()]);
  await f.before();
  assert.equal(f.sends.length, 1);
  const [{ id, text, options }] = f.sends;
  assert.equal(id, "lead");
  assert.deepEqual(options, { sourceAgentId: "child", sourceAgentServerId: "local", activeTurnBehavior: "queue", messageId: options.messageId });
  assert.match(options.messageId, /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  const payload = JSON.parse(text.slice(text.indexOf("{"), text.indexOf("\n")));
  assert.deepEqual(payload, {
    agentId: "child", taskId: "api", roleId: "backend", requestId: request.id,
    kind: "tool", name: request.name, mcp: request.mcp,
    actions: request.actions!.map(({ id, behavior }) => ({ id, behavior })),
  });
  assert.match(text, /list_pending_permissions.*respond_to_permission.*agentId, requestId, response: \{ behavior: "allow" \| "deny", selectedActionId\?: string \}.*user/);
  assert.doesNotMatch(text, /requestId, actionId/);
  assert.doesNotMatch(text + JSON.stringify(f.state()), /private-arguments|private-metadata/);
  assert.match(f.state().permissionDeliveries![0].digest, /^[a-f0-9]{64}$/);
  const second = { ...request, id: "second" };
  f.child.pendingPermissions.push(second);
  await f.before(second);
  assert.notEqual(f.sends[1].options.messageId, options.messageId);
  await f.after();
  assert.deepEqual(f.counts, [1, 2, 1]);
  assert.equal(f.state().permissionDeliveries?.length, 1);
});

test("the host envelope cannot append the sending agent's raw config title", async t => {
  const f = await fixture(t);
  f.child.title = "Synthetic-Header: hidden-child-title";
  await f.before();
  const { text, options } = f.sends[0];
  const agent = { config: { title: f.child.title } };
  const title = !options.sourceAgentServerId ? agent.config.title : undefined;
  const envelope = '<paseo-message source-agent-id="' + options.sourceAgentId + '"' +
    (title ? ' source-agent-title="' + title + '"' : "") + '>' + text + '</paseo-message>';
  assert.equal(options.sourceAgentServerId, "local");
  assert.doesNotMatch(envelope, /source-agent-title|Synthetic-Header|hidden-child-title/);
  assert.match(envelope, /permission-required/);
});

test("Codex shell approvals never forward free text, commands, headers, URLs or action labels", async t => {
  const f = await fixture(t);
  const command = "curl -H 'X-Auth: top-secret-token' https://internal.example/v1";
  f.child.title = "Agent running " + command;
  const approval: SwarmPermissionRequest = {
    id: "codex-1", kind: "tool", provider: "codex", name: "shell",
    title: "Run command: " + command, description: "Approve " + command,
    input: { command }, metadata: { secret: command },
    actions: [{ id: "allow", label: "Allow curl " + command, behavior: "allow" }],
  };
  f.child.pendingPermissions = [approval];
  await f.before(approval);
  assert.doesNotMatch(f.sends[0].text + JSON.stringify(f.state()), /Agent running|Run command|curl|X-Auth|secret-token|https|internal.example|Allow curl|Approve/);
  assert.match(f.sends[0].text, /"actions":\[\{"id":"allow","behavior":"allow"\}\]/);
});

test("identifiers and enums have strict allowlists even for malformed host data", async t => {
  const f = await fixture(t);
  const approval = {
    ...request, id: "request private", name: "sk-private", kind: "private",
    mcp: { server: "valid", tool: "tool=private" },
    actions: [
      { id: "action", label: "file:///private", behavior: "private" },
      { id: "unsafe private", label: "private", behavior: "deny" },
    ],
  } as unknown as SwarmPermissionRequest;
  f.child.pendingPermissions = [approval];
  await f.before(approval);
  const text = f.sends[0].text;
  assert.doesNotMatch(text, /private|valid|name|mcp|unsafe/);
  assert.match(text, /"requestId":"\[REDACTED\]"/);
  assert.match(text, /"kind":"unknown"/);
  assert.match(text, /"id":"action","behavior":"unknown"/);
});

for (const cause of ["closed", "archived", "unreachable", "unrelated"]) {
  test("fallback to Root when Lead is " + cause, async t => {
    const f = await fixture(t);
    if (cause === "closed") f.live.lead.status = "closed";
    if (cause === "archived") f.live.lead.archivedAt = new Date().toISOString();
    if (cause === "unreachable") f.options.unreachable = "lead";
    if (cause === "unrelated") f.live.lead.parentAgentId = "other";
    await f.before();
    assert.deepEqual(f.sends.map(send => send.id), ["root"]);
  });
}

for (const patch of [
  { deliveryOwner: "native" }, { deliveryOwner: "legacy_unknown" }, { deliveryOwner: undefined },
  { status: "released" }, { boundAgentId: "different" }, { generation: 0, runId: "old" },
] as const) {
  test("ignores a ticket outside local Doorbell ownership " + JSON.stringify(patch), async t => {
    const f = await fixture(t, patch);
    await f.before();
    assert.deepEqual([f.sends, f.reads, f.counts], [[], [], []]);
  });
}

test("foreign hosts, conflicting identities and stale generations never receive a permission", async t => {
  const f = await fixture(t);
  for (const change of [
    { background: true }, { status: "closed" }, { archived: true }, { parentServerId: "other" }, { parentAgentId: "other" },
    { metadata: { parentAgentId: "other" } }, { metadata: { parentServerId: "other" } },
    { metadata: { [SWARM_GENERATION_LABEL]: 99 } }, { metadata: { [SWARM_ROOT_LABEL]: "other" } },
  ]) await f.alerts.handle(f.paseo, { ...f.child, ...change }, request);
  assert.deepEqual(f.counts, []);
  f.options.local = "remote";
  await f.before();
  assert.deepEqual(f.sends, []);
  assert.equal(f.state().permissionDeliveries, undefined);
});

test("a transient local-host lookup failure retries without another hook", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.options.hostFailures = 1;
  await f.before();
  assert.equal(f.sends.length, 0);
  t.mock.timers.tick(2_000);
  await until(() => f.state().permissionDeliveries?.[0].status === "settled");
  assert.deepEqual(f.sends.map(send => send.id), ["lead"]);
});

test("a proven Lead refusal falls back to Root after a second live check and write-ahead", async t => {
  const f = await fixture(t);
  f.options.refuse = "lead";
  await f.before();
  assert.deepEqual(f.sends.map(send => send.id), ["lead", "root"]);
  assert.equal(f.reads.filter(id => id === "child").length, 2);
  assert.equal(f.sends[0].options.messageId, f.sends[1].options.messageId);
  assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ recipientId: "root", status: "settled" }]);
});

test("a refused Lead send without queue evidence cannot change recipient", async t => {
  const f = await fixture(t);
  f.options.refuse = "lead";
  f.options.queueError = true;
  await f.before();
  assert.deepEqual(f.sends.map(send => send.id), ["lead"]);
  assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ recipientId: "lead", status: "pending" }]);
});

for (const error of [
  "sendAgentMessage rejected", "Agent not found: lead-1", "Agent is closed", "Cannot send to archived agent",
  "Agent message queue is full", "Queue is full", "Too many queued messages", "Rate limit exceeded",
  "Agent message delivery is closed", "Queued agent message was withdrawn", "Agent message was not enqueued",
]) {
  test("plain SDK refusal permits verified fallback with an empty Lead queue: " + error, async t => {
    const f = await fixture(t);
    f.options.refuse = "lead";
    f.options.refusalText = error;
    await f.before();
    assert.deepEqual(f.sends.map(send => send.id), ["lead", "root"]);
    assert.equal(f.sends[0].options.messageId, f.sends[1].options.messageId);
    assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ recipientId: "root", status: "settled" }]);
  });
}

for (const error of [
  "sendAgentMessage rejected: timeout", "Cannot send: disconnected", "Host read stopped", "send aborted",
  "Agent message queue is full: timeout", "Queue is full: not connected", "Cannot send: daemon client closed",
  "Agent message delivery is closed: socket error", "Rate limit exceeded: network error",
]) {
  test("transport failure and a subsequent plain refusal stay pinned to Lead: " + error, async t => {
    const f = await fixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    f.options.refuse = "lead";
    f.options.refusalText = error;
    await f.before();
    f.options.refusalText = "Agent message queue is full";
    t.mock.timers.tick(2_000);
    await until(() => f.sends.length >= 2);
    await setImmediate();
    assert.deepEqual(f.sends.map(send => send.id), ["lead", "lead"]);
    assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ recipientId: "lead", status: "pending" }]);
  });
}

for (const queue of ["unrelated", "same", "unreadable", "previously uncertain"]) {
  test("Paseo queue saturation checks the specific UUID before switching recipients: " + queue, async t => {
    const f = await fixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    f.options.refuse = "lead";
    f.options.queued = "9284f1a4-de02-8c80-a2fa-2de942402604";
    f.options.queueError = queue === "unreadable";
    if (queue === "previously uncertain") {
      f.options.refusalText = "Host read timeout";
      await f.before();
    }
    f.options.refusalText = "Agent lead already has 500 queued messages";
    if (queue === "previously uncertain") {
      t.mock.timers.tick(2_000);
      await until(() => f.sends.length === 2);
      await setImmediate();
      assert.deepEqual(f.sends.map(send => send.id), ["lead", "lead"]);
      assert.equal(f.state().permissionDeliveries?.[0].status, "pending");
      return;
    }
    let release!: () => void;
    f.options.sendWait = new Promise<void>(resolve => { release = resolve; });
    const before = f.before();
    await until(() => f.sends.length === 1);
    if (queue === "same") f.options.queued = f.sends[0].options.messageId;
    release();
    await before;
    assert.deepEqual(f.sends.map(send => send.id), queue === "unrelated" ? ["lead", "root"] : ["lead"]);
    assert.equal(f.state().permissionDeliveries?.[0].status, queue === "unreadable" ? "pending" : "settled");
    assert.equal(new Set(f.sends.map(send => send.options.messageId)).size, 1);
  });
}

for (const outcomeUnknown of [false, true]) {
  test("Lead closes during send with empty queue, outcomeUnknown=" + outcomeUnknown, async t => {
    const f = await fixture(t);
    f.options.refuse = "lead";
    f.options.refusal = { code: "AGENT_CLOSED", outcomeUnknown };
    await f.before();
    assert.deepEqual(f.sends.map(send => send.id), outcomeUnknown ? ["lead"] : ["lead", "root"]);
    assert.partialDeepStrictEqual(f.state().permissionDeliveries, [
      outcomeUnknown ? { recipientId: "lead", status: "pending" } : { recipientId: "root", status: "settled" },
    ]);
  });
}

test("an ambiguous Lead outcome stays pinned even when the Lead closes", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.options.reject = true;
  await f.before();
  f.options.reject = false;
  f.live.lead.status = "closed";
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.deepEqual(f.sends.map(send => send.id), ["lead"]);
  assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ recipientId: "lead", status: "pending" }]);
});

test("retries are bounded, recheck live requests and keep a deterministic message ID", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.live.lead.status = "closed";
  f.options.refuse = "root";
  await f.before();
  for (const [index, delay] of [2_000, 10_000, 30_000].entries()) {
    t.mock.timers.tick(delay - 1);
    await setImmediate();
    assert.equal(f.sends.length, 1 + index);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(f.sends.length, 2 + index);
  }
  t.mock.timers.tick(90_000);
  await setImmediate();
  assert.equal(f.sends.length, 4);
  assert.equal(f.reads.filter(id => id === "child").length, 4);
  assert.equal(f.state().permissionDeliveries?.[0].status, "pending");
  f.options.refuse = "";
  await f.before();
  assert.equal(f.sends.length, 5);
  assert.equal(f.state().permissionDeliveries?.[0].status, "settled");
  assert.equal(new Set(f.sends.map(send => send.options.messageId)).size, 1);
});

test("positive queue evidence after an uncertain send saves the receipt without a second send", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.options.reject = true;
  await f.before();
  f.options.queued = f.sends[0].options.messageId;
  t.mock.timers.tick(2_000);
  await until(() => f.state().permissionDeliveries?.[0].status === "settled");
  assert.equal(f.sends.length, 1);
  assert.equal(f.state().permissionDeliveries?.length, 1);
});

test("a retry withdraws an already queued alert if the approval has since vanished", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.options.reject = true;
  await f.before();
  f.options.queued = f.sends[0].options.messageId;
  f.child.pendingPermissions = [];
  t.mock.timers.tick(2_000);
  await until(() => f.state().permissionDeliveries?.length === 0);
  assert.deepEqual(f.withdrawals, [{ id: "lead", messageId: f.sends[0].options.messageId, timeout: 2_000 }]);
  assert.equal(f.options.queued, "");
  assert.equal(f.sends.length, 1);
  assert.equal(f.counts.at(-1), 0);
});

for (const stop of ["resolved", "closed", "released", "completed", "new-run", "gone", "dispose"]) {
  test("pending retry stops on " + stop, async t => {
    const f = await fixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    f.options.reject = true;
    await f.before();
    switch (stop) {
      case "resolved": await f.after(); break;
      case "closed": await f.alerts.cancel("local", "child"); break;
      case "released":
        assert.ok((await f.store.saveState(f.state(), { reservations: [{ ...f.ticket, status: "released" }] })).ok);
        break;
      case "completed":
        assert.ok((await f.store.markDraining("local", "root")).ok);
        assert.equal(f.alerts.count("local", "child"), 1);
        assert.ok((await f.store.completeRun("local", "root")).ok);
        break;
      case "new-run": assert.ok((await f.store.getOrCreateRun("local", "root", "config", { newRun: true })).ok); break;
      case "gone": f.child.pendingPermissions = [{ ...request, id: "other" }]; break;
      case "dispose": f.alerts.dispose(); break;
    }
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.equal(f.sends.length, 1);
    assert.equal(f.reads.filter(id => id === "child").length, stop === "gone" ? 2 : 1);
    assert.equal(f.alerts.count("local", "child"), 0);
  });
}

test("resolution fences a send waiting for recipient validation", async t => {
  const f = await fixture(t);
  let release!: () => void;
  f.options.wait = new Promise<void>(resolve => { release = resolve; });
  const pending = f.before();
  await setImmediate();
  assert.deepEqual(f.reads, ["lead"]);
  await f.after();
  release();
  await pending;
  assert.deepEqual(f.sends, []);
});

for (const pauseAt of ["hook", "recipient", "child", "retry"]) {
  test("the team switch blocks submission and allows resolution when disabled at " + pauseAt, async t => {
    const f = await fixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pause = () => {
      f.options.enabled = false;
      f.alerts.pauseDeliveries();
    };
    const original = f.paseo.agents.ref.bind(f.paseo.agents);
    t.mock.method(f.paseo.agents, "ref", (id: string) => {
      const handle = original(id);
      const refresh = handle.refresh.bind(handle);
      return Object.assign(handle, { async refresh() {
        const snapshot = await refresh();
        if ((id === "root" && pauseAt === "recipient") || (id === "child" && pauseAt === "child")) pause();
        return snapshot;
      } });
    });
    if (pauseAt === "hook") pause();
    if (pauseAt === "retry") f.options.hostFailures = 1;
    await f.before();
    if (pauseAt === "retry") pause();
    assert.equal(f.state().permissionDeliveries?.length ?? 0, pauseAt === "child" ? 1 : 0);
    const reads = [...f.reads];
    t.mock.timers.tick(60_000);
    await f.alerts.recover(f.paseo, f.state());
    await f.before();
    assert.deepEqual(f.reads, reads);
    assert.deepEqual(f.sends, []);
    await f.after();
    assert.equal(f.state().permissionDeliveries?.length ?? 0, 0);
    assert.equal(f.alerts.count("local", "child"), 0);
    assert.equal(f.withdrawals.length, pauseAt === "child" ? 1 : 0);
  });
}

test("a request approved before the first live check is never sent", async t => {
  const f = await fixture(t);
  f.child.pendingPermissions = [];
  await f.before();
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.state().permissionDeliveries, []);
  assert.equal(f.counts.at(-1), 0);
});

test("a missing child during live validation cancels the intent and every pending sibling request", async t => {
  const f = await fixture(t);
  await f.before();
  f.options.missing = "child";
  const second = { ...request, id: "missing-on-send" };
  await f.before(second);
  assert.equal(f.sends.length, 1);
  assert.equal(f.withdrawals.length, 2);
  assert.deepEqual(f.state().permissionDeliveries, []);
  assert.equal(f.counts.at(-1), 0);
});

for (const failure of ["foreign", "unreachable"] as const) {
  test("an unavailable child cannot retire an accepted permission: " + failure, async t => {
    const f = await fixture(t);
    await f.before();
    f.options[failure] = "child";
    assert.equal(await f.alerts.recover(f.paseo, f.state()), false);
    assert.equal(f.alerts.count("local", "child"), 1);
    assert.equal(f.state().permissionDeliveries![0].status, "settled");
    assert.deepEqual(f.withdrawals, []);
  });
}

test("write failure prevents blind send and retries the intent first", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fault = t.mock.method(f.store, "mutateRoot", async () => ({ ok: false, code: "WRITE_FAILED" }));
  await f.before();
  assert.deepEqual(f.sends, []);
  fault.mock.restore();
  t.mock.timers.tick(2_000);
  await until(() => f.state().permissionDeliveries?.[0].status === "settled");
  assert.equal(f.sends.length, 1);
});

for (const cause of ["after", "close", "released", "complete_run", "new-run", "missed-after"]) {
  test("withdraw the same queued UUID and forget the receipt on " + cause, async t => {
    const f = await fixture(t);
    await f.before();
    const { messageId } = f.sends[0].options;
    switch (cause) {
      case "after": await f.after(); break;
      case "close": await f.alerts.cancel("local", "child"); break;
      case "released":
        assert.ok((await f.store.saveState(f.state(), { reservations: [{ ...f.ticket, status: "released" }] })).ok);
        break;
      case "complete_run":
        assert.ok((await f.store.markDraining("local", "root")).ok);
        assert.ok((await f.store.completeRun("local", "root")).ok);
        break;
      case "new-run": assert.ok((await f.store.getOrCreateRun("local", "root", "config", { newRun: true })).ok); break;
      case "missed-after":
        f.child.pendingPermissions = [];
        await f.alerts.recover(f.paseo, f.state(), new Map());
        break;
    }
    await f.alerts.flush();
    await f.store.flush();
    assert.deepEqual(f.withdrawals, [{ id: "lead", messageId, timeout: 2_000 }]);
    assert.equal(f.alerts.count("local", "child"), 0);
    assert.equal(f.counts.at(-1), 0);
    assert.equal(f.state().permissionDeliveries?.length ?? 0, 0);
  });
}

test("a recipient address on another host cannot receive a queue withdrawal", async t => {
  const f = await fixture(t);
  await f.before();
  f.options.foreign = "lead";
  await f.after();
  assert.deepEqual(f.withdrawals, []);
  assert.equal(f.state().permissionDeliveries![0].status, "retract");
});

for (const boundary of ["resolution", "complete", "new-run"]) {
  test("failed withdrawal survives restart and retires only after queue confirmation: " + boundary, async t => {
    const f = await fixture(t);
    await f.before();
    const messageId = f.sends[0].options.messageId;
    f.options.queued = messageId;
    f.options.withdrawalFailures = 1;
    if (boundary === "complete") {
      assert.ok((await f.store.markDraining("local", "root")).ok);
      assert.ok((await f.store.completeRun("local", "root")).ok);
    } else if (boundary === "new-run") {
      assert.ok((await f.store.getOrCreateRun("local", "root", "next", { newRun: true })).ok);
    } else {
      f.child.pendingPermissions = [];
      await f.after();
    }
    await f.alerts.flush();
    assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ recipientId: "lead", status: "retract" }]);
    assert.equal(f.withdrawals.length, 1);
    const state = await f.cold();
    assert.deepEqual(f.withdrawals.map(item => item.messageId), [messageId, messageId]);
    assert.deepEqual(state.permissionDeliveries, []);
    assert.equal(f.sends.length, 1);
  });
}

test("an unconfirmed withdrawal backs off until an empty queue confirms retirement", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await f.before();
  f.options.alreadyDispatching = true;
  f.options.queued = f.sends[0].options.messageId;
  await f.after();
  assert.equal(f.state().permissionDeliveries![0].status, "retract");
  t.mock.timers.tick(1_999);
  assert.equal(f.withdrawals.length, 1);
  f.options.queued = "";
  t.mock.timers.tick(1);
  await f.alerts.flush();
  assert.equal(f.withdrawals.length, 2);
  assert.deepEqual(f.state().permissionDeliveries, []);
});

for (const gone of [true, false]) {
  test("a missing recipient retires a withdrawal only after a conclusive host response, gone=" + gone, async t => {
    const f = await fixture(t);
    await f.before();
    f.options.withdrawalFailures = 1;
    f.options.queueError = true;
    f.options.recipientReadError = gone ? "Agent not found: lead" : "Agent not found: lead (host read timeout)";
    await f.after();
    assert.equal(f.withdrawals.length, 1);
    assert.deepEqual(f.state().permissionDeliveries?.map(item => item.status), gone ? [] : ["retract"]);
  });
}

test("resolution during send withdraws the late enqueue and blocks receipt publication", async t => {
  const f = await fixture(t);
  let release!: () => void;
  f.options.sendWait = new Promise<void>(resolve => { release = resolve; });
  const pending = f.before();
  await until(() => f.sends.length > 0);
  assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ recipientId: "lead", status: "pending" }]);
  await f.after();
  assert.equal(f.state().permissionDeliveries![0].status, "unacked");
  assert.deepEqual(f.withdrawals, []);
  release();
  await pending;
  assert.deepEqual(f.withdrawals, [{ id: "lead", messageId: f.sends[0].options.messageId, timeout: 2_000 }]);
  assert.deepEqual(f.state().permissionDeliveries, []);
});

test("a send settling between the deferred withdrawal check and job cleanup joins exactly one withdrawal", async t => {
  const f = await fixture(t);
  let release!: () => void;
  f.options.sendWait = new Promise<void>(resolve => { release = resolve; });
  const pending = f.before();
  await until(() => f.sends.length === 1);
  const messageId = f.sends[0].options.messageId;
  const sending = f.alerts["inFlightSends"];
  const jobs = f.alerts["withdrawals"];
  const order: string[] = [];
  t.mock.method(sending, "has", (digest: string) => {
    const active = Map.prototype.has.call(sending, digest);
    if (active) {
      assert.equal(f.state().permissionDeliveries![0].status, "unacked");
      order.push("deferred");
      f.options.queued = messageId;
      release();
    }
    return active;
  });
  t.mock.method(sending, "delete", (digest: string) => {
    if (jobs.has(digest)) order.push("settled before cleanup");
    return Map.prototype.delete.call(sending, digest);
  });
  await f.after();
  assert.deepEqual(order, ["deferred", "settled before cleanup"]);
  assert.deepEqual(f.withdrawals, [{ id: "lead", messageId, timeout: 2_000 }]);
  assert.equal(f.options.queued, "");
  assert.deepEqual(f.state().permissionDeliveries, []);
  await pending;
  assert.equal(f.withdrawals.length, 1);
});

for (const reopen of ["open", "restart"]) {
  test("Root closure fences a recovered Lead and keeps the original route on " + reopen, async t => {
    const f = await fixture(t);
    f.live.lead.status = "closed";
    await f.before();
    const messageId = f.sends[0].options.messageId;
    f.options.queued = messageId;
    f.live.lead.status = "idle";
    f.live.root.status = "closed";
    const closing = f.alerts.cancel("local", "root", f.paseo);
    await f.before();
    await closing;
    await f.before();
    await f.alerts.recover(f.paseo, f.state());
    assert.deepEqual(f.sends.map(item => item.id), ["root"]);
    assert.deepEqual(f.withdrawals, [{ id: "root", messageId, timeout: 2_000 }]);
    assert.equal(f.options.queued, "");
    assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ status: "standby", recipientId: "root" }]);
    f.live.root.status = "idle";
    if (reopen === "open") {
      f.alerts.rootOpened("local", "root");
      await f.before();
      assert.equal(f.state().permissionDeliveries?.[0].status, "settled");
    } else {
      const state = await f.cold();
      assert.equal(state.permissionDeliveries?.[0].status, "settled");
    }
    assert.deepEqual(f.sends.map(item => [item.id, item.options.messageId]), [["root", messageId], ["root", messageId]]);
  });
}

test("a cold plugin cannot deliver to an open Lead while the Root is still closed", async t => {
  const f = await fixture(t);
  f.live.root.status = "closed";
  const recovered = await f.cold();
  assert.deepEqual(f.sends, []);
  assert.equal(recovered.permissionDeliveries, undefined);
});

test("an open during Root refresh discards a stale close and probes again without withdrawing", async t => {
  const f = await fixture(t);
  await f.before();
  const old = f.state().permissionDeliveries![0];
  f.child.pendingPermissions.push({ ...request, id: "after-reopen" });
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let probes = 0;
  const original = f.paseo.agents.ref.bind(f.paseo.agents);
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = original(id);
    if (id !== "root") return handle;
    const refresh = handle.refresh.bind(handle);
    return Object.assign(handle, { async refresh() {
      if (++probes !== 1) return refresh();
      const stale = { agent: { ...f.live.root, status: "closed" } };
      await waiting;
      return stale;
    } });
  });
  const recovering = f.alerts.recover(f.paseo, f.state());
  await until(() => probes === 1);
  f.alerts.rootOpened("local", "root");
  release();
  assert.equal(await recovering, true);
  assert.equal(probes, 3); // Two recovery reads and the live parent check before sending.
  assert.equal(f.alerts["activeRootChecks"].size, 0);
  assert.equal(f.alerts["closedRoots"].size, 0);
  assert.deepEqual(f.withdrawals, []);
  assert.deepEqual(f.state().permissionDeliveries![0], old);
  assert.deepEqual(f.state().permissionDeliveries?.map(record => record.status), ["settled", "settled"]);
  assert.deepEqual(f.sends.map(send => send.id), ["lead", "lead"]);
  assert.match(f.sends[1].text, /after-reopen/);
});

test("a close invalidates all in-flight open snapshots and keeps the new fence until the host reopens", async t => {
  const f = await fixture(t);
  await f.before();
  const [receipt] = f.state().permissionDeliveries!;
  const { messageId } = f.sends[0].options;
  f.options.queued = messageId;
  const original = f.paseo.agents.ref.bind(f.paseo.agents);
  const cancel = t.mock.method(f.alerts, "cancel");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let probes = 0;
  t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = original(id);
    if (id !== "root") return handle;
    const refresh = handle.refresh.bind(handle);
    return Object.assign(handle, { async refresh() {
      if (++probes > 2) return refresh();
      const stale = { agent: { ...f.live.root } };
      await gate;
      return stale;
    } });
  });
  const checks = f.alerts["activeRootChecks"];
  const recovering = Promise.all([f.alerts.recover(f.paseo, f.state()), f.alerts.recover(f.paseo, f.state())]);
  try {
    await until(() => probes === 2);
    assert.equal(checks.size, 1);
    const tokens = [...checks.values()][0];
    assert.equal(tokens.size, 2);
    f.live.root.status = "closed";
    const closing = f.alerts.cancel("local", "root", f.paseo);
    assert.ok([...tokens].every(token => token.invalidated));
    await closing;
  } finally {
    release();
  }
  assert.deepEqual(await recovering, [true, true]);
  assert.equal(probes, 4);
  assert.equal(checks.size, 0);
  assert.equal(f.alerts["closedRoots"].size, 1);
  assert.equal(cancel.mock.callCount(), 1);
  assert.deepEqual(f.state().permissionDeliveries, [{ ...receipt, status: "standby" }]);
  assert.deepEqual(f.withdrawals, [{ id: "lead", messageId, timeout: 2_000 }]);
  assert.equal(f.sends.length, 1);
  f.live.root.status = "idle";
  assert.equal(await f.alerts.recover(f.paseo, f.state()), true);
  assert.equal(f.alerts["closedRoots"].size, 0);
  assert.deepEqual(f.state().permissionDeliveries, [receipt]);
  assert.deepEqual(f.sends.map(send => [send.id, send.options.messageId]), [["lead", messageId], ["lead", messageId]]);
});

test("disposal releases a pending Root check and ignores the late closed snapshot", async t => {
  const f = await fixture(t);
  await f.before();
  f.live.root.status = "closed";
  let release!: () => void;
  f.options.wait = new Promise<void>(resolve => { release = resolve; });
  const recovering = f.alerts.recover(f.paseo, f.state());
  try {
    await until(() => f.alerts["activeRootChecks"].size === 1);
    f.alerts.dispose();
    assert.equal(f.alerts["activeRootChecks"].size, 0);
  } finally {
    release();
  }
  assert.equal(await recovering, false);
  assert.equal(f.alerts["closedRoots"].size, 0);
  assert.equal(f.state().permissionDeliveries?.[0].status, "settled");
  assert.deepEqual(f.withdrawals, []);
});

test("continuous Root opens bound stale probes and leave a full recovery retryable", async t => {
  const f = await fixture(t);
  const original = f.paseo.agents.ref.bind(f.paseo.agents);
  let probes = 0;
  const refs = t.mock.method(f.paseo.agents, "ref", (id: string) => {
    const handle = original(id);
    if (id !== "root") return handle;
    return Object.assign(handle, { async refresh() {
      probes++;
      f.alerts.rootOpened("local", "root");
      return null;
    } });
  });
  assert.equal(await f.alerts.recover(f.paseo, f.state()), false);
  assert.equal(probes, 3);
  assert.equal(f.alerts["activeRootChecks"].size, 0);
  assert.equal(f.alerts["closedRoots"].size, 0);
  assert.equal(f.sends.length, 0);
  refs.mock.restore();
  assert.equal(await f.alerts.recover(f.paseo, f.state()), true);
  assert.deepEqual(f.sends.map(send => send.id), ["lead"]);
});

for (const status of ["pending", "settled"] as const) {
  test("a cold Lead close retracts a Helper's " + status + " entry until the approval ends", async t => {
    const f = await fixture(t);
    f.options.reject = status === "pending";
    await f.before();
    const record = f.state().permissionDeliveries![0];
    assert.equal(record.status, status);
    f.options.queued = f.sends[0].options.messageId;
    f.options.requireQueued = true;
    f.live.lead.status = "closed";
    const { recovery, state } = await f.restart();
    await recovery.cancel("local", "lead", f.paseo, "root");
    assert.equal(f.options.queued, "");
    assert.deepEqual(state().permissionDeliveries, [{ ...record, status: "standby" }]);
    assert.deepEqual(f.withdrawals, [{ id: "lead", messageId: f.sends[0].options.messageId, timeout: 2_000 }]);
    f.child.pendingPermissions = [];
    await recovery.recover(f.paseo, state());
    assert.deepEqual(state().permissionDeliveries, []);
    assert.equal(f.sends.length, 1);
  });
}

test("an archived Lead's standby is released by a missed Helper resolution even without a pending alert", async t => {
  const f = await fixture(t);
  await f.before();
  f.live.lead.archivedAt = new Date().toISOString();
  await f.alerts.cancel("local", "lead", f.paseo);
  assert.equal(f.state().permissionDeliveries![0].status, "standby");
  assert.equal(f.alerts.count("local", "child"), 0);
  f.child.pendingPermissions = [];
  await f.alerts.recover(f.paseo, f.state());
  assert.deepEqual(f.state().permissionDeliveries, []);
  assert.equal(f.withdrawals.length, 1);
});

for (const reason of ["closed", "archived", "missing", "lost commander identity"]) {
  test("cold recovery fences a Root and withdraws its settled Lead alert: " + reason, async t => {
    const f = await fixture(t);
    await f.before();
    const [record] = f.state().permissionDeliveries!;
    assert.equal(record.status, "settled");
    const { messageId } = f.sends[0].options;
    f.options.queued = messageId;
    f.options.requireQueued = true;
    const { recovery, state } = await f.restart();
    if (reason === "missing") f.options.missing = "root";
    else if (reason === "lost commander identity") Object.assign(f.live.root, { parentAgentId: "another" });
    else f.live.root.status = reason;
    f.reads.length = 0;
    assert.equal(await recovery.recover(f.paseo, state()), true);
    assert.equal(f.reads[0], "root");
    assert.deepEqual(f.withdrawals, [{ id: "lead", messageId, timeout: 2_000 }]);
    assert.equal(f.options.queued, "");
    assert.deepEqual(state().permissionDeliveries, [{ ...record, recipientId: "lead", status: "standby" }]);
    assert.equal(recovery.count("local", "child"), 0);
    f.live.root.status = "idle";
    f.options.missing = "";
    await recovery.handle(f.paseo, f.child, request);
    assert.equal(f.sends.length, 1);
    f.child.pendingPermissions = [];
    await recovery.recover(f.paseo, state());
    assert.deepEqual(state().permissionDeliveries, []);
    assert.equal(f.withdrawals.length, 1);
  });
}

test("an unreadable Root defers cold settlement checks without binding or withdrawing", async t => {
  const f = await fixture(t);
  await f.before();
  f.options.queued = f.sends[0].options.messageId;
  const receipts = f.state().permissionDeliveries;
  const { recovery, state } = await f.restart();
  f.reads.length = 0;
  f.options.unreachable = "root";
  assert.equal(await recovery.recover(f.paseo, state()), false);
  assert.equal(recovery["activeRootChecks"].size, 0);
  assert.deepEqual(f.reads, ["root"]);
  assert.equal(recovery.count("local", "child"), 0);
  assert.deepEqual(state().permissionDeliveries, receipts);
  assert.deepEqual(f.withdrawals, []);
  assert.ok(recovery.hasPending(state()));
  f.options.unreachable = "";
  assert.equal(await recovery.recover(f.paseo, state()), true);
  assert.equal(recovery.count("local", "child"), 1);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(state().permissionDeliveries, receipts);
});

test("a restart during a failed Root withdrawal preserves the original recipient", async t => {
  const f = await fixture(t);
  f.live.lead.status = "closed";
  await f.before();
  f.options.queued = f.sends[0].options.messageId;
  f.options.withdrawalFailures = 1;
  f.live.lead.status = "idle";
  await f.alerts.cancel("local", "root", f.paseo);
  const [record] = f.state().permissionDeliveries!;
  assert.equal(record.status, "retract");
  const recovered = await f.cold();
  assert.deepEqual(f.sends.map(item => item.id), ["root"]);
  assert.equal(f.options.queued, "");
  assert.deepEqual(recovered.permissionDeliveries, [{ ...record, status: "standby" }]);
});

test("a restored Lead route stays pinned through an explicit refusal and a generation change releases it", async t => {
  const f = await fixture(t);
  await f.before();
  await f.alerts.cancel("local", "root", f.paseo);
  assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ recipientId: "lead", status: "standby" }]);
  f.alerts.rootOpened("local", "root");
  f.options.refuse = "lead";
  f.options.refusalText = "Agent lead already has 500 queued messages";
  await f.before();
  assert.deepEqual(f.sends.map(item => item.id), ["lead", "lead"]);
  assert.partialDeepStrictEqual(f.state().permissionDeliveries, [{ recipientId: "lead", status: "pending" }]);
  await f.alerts.cancel("local", "root", f.paseo);
  assert.equal(f.state().permissionDeliveries?.[0].status, "standby");
  assert.ok((await f.store.getOrCreateRun("local", "root", "next", { newRun: true })).ok);
  assert.deepEqual(f.state().permissionDeliveries, []);
});

test("an interrupted unacked Root close restores the Lead route until a live approval check retires it", async t => {
  const f = await fixture(t);
  f.options.reject = true;
  f.options.requireQueued = true;
  await f.before();
  await f.alerts.cancel("local", "root", f.paseo);
  assert.equal(f.state().permissionDeliveries![0].status, "unacked");
  const { state, recovery } = await f.restart();
  f.options.reject = false;
  f.options.queued = f.sends[0].options.messageId;
  await recovery.recover(f.paseo, state());
  assert.equal(f.options.queued, "");
  assert.partialDeepStrictEqual(state().permissionDeliveries, [{ recipientId: "lead", status: "standby" }]);
  f.live.lead.status = "closed";
  recovery.rootOpened("local", "root");
  await recovery.handle(f.paseo, f.child, request);
  assert.deepEqual(f.sends.map(item => item.id), ["lead"]);
  f.child.pendingPermissions = [];
  await recovery.recover(f.paseo, state());
  assert.deepEqual(state().permissionDeliveries, []);
});

test("a missed resolution releases standby even while the Root stays closed", async t => {
  const f = await fixture(t);
  await f.before();
  f.live.root.status = "closed";
  await f.alerts.cancel("local", "root", f.paseo);
  assert.equal(f.state().permissionDeliveries![0].status, "standby");
  f.child.pendingPermissions = [];
  await f.alerts.recover(f.paseo, f.state());
  assert.deepEqual(f.state().permissionDeliveries, []);
  assert.equal(f.withdrawals.length, 1);
});

for (const stillPending of [false, true]) {
  test("an unreadable closed Root releases resolved standby and retries, another approval pending=" + stillPending, async t => {
    const f = await fixture(t);
    await f.before();
    const second = { ...request, id: "still-pending" };
    if (stillPending) {
      f.child.pendingPermissions.push(second);
      await f.before(second);
    }
    const settled = f.state().permissionDeliveries!;
    const standby = settled.map(record => ({ ...record, status: "standby" }));
    const sent = f.sends.map(send => send.options.messageId);
    f.live.root.status = "closed";
    await f.alerts.cancel("local", "root", f.paseo);
    assert.deepEqual(f.state().permissionDeliveries, standby);

    f.child.pendingPermissions = stillPending ? [second] : [];
    f.options.unreachable = "root";
    for (let round = 0; round < 2; round++) {
      f.reads.length = 0;
      assert.equal(await f.alerts.recover(f.paseo, f.state()), false);
      assert.deepEqual(f.reads, round === 0 || stillPending ? ["root", "child"] : ["root"]);
      assert.deepEqual(f.state().permissionDeliveries, standby.slice(1));
      assert.equal(f.alerts["closedRoots"].size, 1);
      assert.equal(f.alerts.count("local", "child"), 0);
      assert.equal(f.sends.length, sent.length);
      assert.equal(f.withdrawals.length, sent.length);
    }

    f.options.unreachable = "";
    f.live.root.status = "idle";
    assert.equal(await f.alerts.recover(f.paseo, f.state()), true);
    assert.equal(f.alerts["closedRoots"].size, 0);
    assert.deepEqual(f.state().permissionDeliveries, settled.slice(1));
    assert.deepEqual(f.sends.map(send => send.options.messageId), [...sent, ...sent.slice(1)]);
  });
}

test("a reopen while loading the latest state cannot bypass a failed Root check", async t => {
  const f = await fixture(t);
  await f.before();
  await f.alerts.cancel("local", "root", f.paseo);
  const state = f.state();
  f.options.unreachable = "root";
  f.reads.length = 0;
  const getState = f.store.getState.bind(f.store);
  t.mock.method(f.store, "getState", (serverId: string, rootId: string) => {
    f.alerts.rootOpened(serverId, rootId);
    return getState(serverId, rootId);
  }, { times: 1 });
  assert.equal(await f.alerts.recover(f.paseo, state), false);
  assert.equal(f.alerts["closedRoots"].size, 0);
  assert.deepEqual(f.reads, ["root"]);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.state().permissionDeliveries, state.permissionDeliveries);
});

test("resolution while the Root is closed releases its route, and the next generation admits new requests", async t => {
  const f = await fixture(t);
  f.live.lead.status = "closed";
  await f.before();
  await f.alerts.cancel("local", "root", f.paseo);
  assert.equal(f.state().permissionDeliveries?.[0].status, "standby");
  await f.after();
  assert.deepEqual(f.state().permissionDeliveries, []);
  const next = await f.store.getOrCreateRun("local", "root", "next", { newRun: true });
  assert.ok(next.ok);
  const { runId, generation } = next.state.board;
  const ticket = { ...f.ticket, runId, generation, dispatchId: "next-dispatch" };
  assert.ok((await f.store.saveState(next.state, { reservations: [ticket] })).ok);
  f.child.metadata[SWARM_GENERATION_LABEL] = generation;
  f.live.lead.status = "idle";
  await f.before();
  assert.deepEqual(f.sends.map(item => item.id), ["root", "lead"]);
  assert.notEqual(f.sends[0].options.messageId, f.sends[1].options.messageId);
});

for (const recovery of ["unreachable", "available", "queued", "refused", "resolved"]) {
  test("cold recovery after Lead acceptance but before receipt persistence: " + recovery, async t => {
    const f = await fixture(t);
    const mutate = f.store.mutateRoot.bind(f.store);
    let writes = 0;
    t.mock.method(f.store, "mutateRoot", (...args: Parameters<typeof mutate>) =>
      ++writes === 2 ? Promise.resolve({ ok: false, code: "WRITE_FAILED" }) : mutate(...args));
    await f.before();
    const { messageId } = f.sends[0].options;
    assert.equal(f.state().permissionDeliveries?.[0].status, "pending");
    if (recovery === "unreachable") f.options.unreachable = "lead";
    if (recovery === "queued") f.options.queued = messageId;
    if (recovery === "refused") f.options.refuse = "lead";
    if (recovery === "resolved") f.child.pendingPermissions = [];
    const state = await f.cold();
    const replay = recovery === "available" || recovery === "refused";
    assert.deepEqual(f.sends.map(send => send.id), replay ? ["lead", "lead"] : ["lead"]);
    assert.ok(f.sends.every(send => send.options.messageId === messageId));
    if (recovery === "resolved") {
      assert.deepEqual(state.permissionDeliveries, []);
      assert.deepEqual(f.withdrawals, [{ id: "lead", messageId, timeout: 2_000 }]);
    } else {
      const unknown = recovery === "unreachable" || recovery === "refused";
      assert.equal(state.permissionDeliveries?.[0].status, unknown ? "pending" : "settled");
    }
  });
}

test("a full 256-record recipient lock set defers admission and survives a Lead outage on restart", async t => {
  const f = await fixture(t);
  await f.before();
  const first = f.state().permissionDeliveries![0];
  const scope = first.digest.slice(32);
  const pending = Array.from({ length: MAX_SWARM_PERMISSION_IDS - 1 }, (_, i) => ({ ...request, id: "live-" + i }));
  const additional = pending.map(item => ({
    ...first, digest: createHash("sha256").update(JSON.stringify(["permission-required", scope, item.id]))
      .digest("hex").slice(0, 32) + scope,
  }));
  const locks = [first, ...additional];
  assert.ok((await f.store.saveState(f.state(), { permissionDeliveries: locks })).ok);
  const extra = { ...request, id: "request-257" };
  f.child.pendingPermissions.push(...pending, extra);
  await f.before(extra);
  assert.deepEqual(f.state().permissionDeliveries, locks);
  assert.equal(f.sends.length, 1);
  f.live.lead.status = "closed";
  f.child.pendingPermissions.splice(1, 1);
  const restored = await f.cold();
  assert.equal(restored.permissionDeliveries?.length, 256);
  assert.deepEqual(restored.permissionDeliveries[0], first);
  assert.deepEqual(f.sends.map(item => item.id), ["lead", "root"]);
  assert.match(f.sends[1].text, /request-257/);
  assert.notEqual(f.sends[1].options.messageId, f.sends[0].options.messageId);
});

test("five confirmed absences retire 256 cold pending intents and admit the next approval", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
  const scope = hash(["local", "root", f.ticket.runId, f.ticket.generation, f.child.id]);
  const intents = Array.from({ length: MAX_SWARM_PERMISSION_IDS }, (_, i) => ({
    digest: hash(["permission-required", scope, "old-" + i]) + scope, recipientId: "lead", status: "pending" as const,
  }));
  assert.ok((await f.store.saveState(f.state(), { permissionDeliveries: intents })).ok);
  f.child.pendingPermissions = [];
  f.options.requireQueued = true;
  const { recovery, state } = await f.restart();
  assert.equal(await recovery.recover(f.paseo, state()), true);
  for (const [round, delay] of [250, 1_000, 3_000, 10_000].entries()) {
    const records = state().permissionDeliveries!;
    assert.equal(records.length, 256);
    assert.ok(records.every(record => record.status === "unacked"));
    assert.equal(recovery["withdrawals"].size, 256);
    assert.ok([...recovery["withdrawals"].values()].every(job => job.timer && job.emptyConfirmations === round + 1));
    t.mock.timers.tick(delay - 1);
    assert.equal(f.withdrawals.length, 256 * (round + 1));
    t.mock.timers.tick(1);
    await recovery.flush();
  }
  assert.equal(f.withdrawals.length, 256 * 5);
  assert.deepEqual(state().permissionDeliveries, []);
  assert.equal(recovery["withdrawals"].size, 0);
  t.mock.timers.tick(60_000);
  await recovery.flush();
  assert.equal(f.withdrawals.length, 256 * 5);
  const next = { ...request, id: "request-257" };
  f.child.pendingPermissions = [next];
  await recovery.handle(f.paseo, f.child, next);
  assert.deepEqual(f.sends.map(item => item.id), ["lead"]);
  assert.match(f.sends[0].text, /request-257/);
  assert.partialDeepStrictEqual(state().permissionDeliveries, [{ status: "settled", recipientId: "lead" }]);
});

for (const failure of ["withdraw", "list", "host", "moved", "refresh"]) {
  test("incomplete host evidence resets the unacked observation window: " + failure, async t => {
    const f = await fixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    f.options.requireQueued = true;
    f.options.reject = true;
    await f.before();
    await f.after();
    const job = () => [...f.alerts["withdrawals"].values()][0];
    const tick = async (delay: number) => {
      t.mock.timers.tick(delay);
      await f.alerts.flush();
    };
    for (const delay of [250, 1_000, 3_000]) await tick(delay);
    assert.equal(job().emptyConfirmations, 4);
    if (failure === "withdraw") f.options.withdrawalFailures = 1;
    if (failure === "list") f.options.queueError = true;
    if (failure === "host") f.options.hostFailures = 1;
    if (failure === "moved") f.options.foreign = "lead";
    if (failure === "refresh") f.options.unreachable = "lead";
    await tick(10_000);
    assert.equal(job().emptyConfirmations, 0);
    assert.equal(f.state().permissionDeliveries![0].status, "unacked");
    f.options.queueError = false;
    f.options.foreign = "";
    f.options.unreachable = "";
    for (const delay of [2_000, 250, 1_000, 3_000]) await tick(delay);
    assert.equal(job().emptyConfirmations, 4);
    assert.equal(f.state().permissionDeliveries![0].status, "unacked");
    await tick(10_000);
    assert.deepEqual(f.state().permissionDeliveries, []);
    assert.equal(f.alerts["withdrawals"].size, 0);
  });
}

async function fillPrivateSnapshot(f: Awaited<ReturnType<typeof fixture>>) {
  const filler = { at: 1, target: "x", senders: [], mentions: [], progress: 0 };
  const patch = {
    permissionDeliveries: f.state().permissionDeliveries!,
    failureKeys: ["a".repeat(64)], wakeAttempts: [filler],
  };
  const remaining = MAX_SWARM_RUNTIME_PRIVATE_BYTES - Buffer.byteLength(JSON.stringify(patch));
  const stride = Buffer.byteLength(JSON.stringify(patch.failureKeys[0])) + 1;
  patch.failureKeys.push(...Array(Math.floor(remaining / stride)).fill(patch.failureKeys[0]));
  filler.target += "x".repeat(remaining % stride);
  const saved = await f.store.saveState(f.state(), patch);
  assert.ok(saved.ok);
  const size = () => Buffer.byteLength(JSON.stringify(swarmPrivateFields(f.state())));
  assert.equal(size(), 524_288);
  const transitions: [string, number][] = [];
  const stop = f.store.subscribe(() => {
    const record = f.state().permissionDeliveries?.[0];
    if (record) transitions.push([record.status, size()]);
  });
  return (statuses: string[]) => {
    stop();
    assert.deepEqual(transitions, statuses.map(status => [status, 524_288]));
    assert.deepEqual(f.state().failureKeys, patch.failureKeys);
    assert.deepEqual(f.state().wakeAttempts, patch.wakeAttempts);
    assert.deepEqual(f.state().permissionDeliveries, []);
  };
}

test("a full 524288-byte snapshot preserves the Lead route through closure, reopen and resolution", async t => {
  const f = await fixture(t);
  await f.before();
  const messageId = f.sends[0].options.messageId;
  f.options.queued = messageId;
  assert.equal(f.state().permissionDeliveries![0].status, "settled");
  const verify = await fillPrivateSnapshot(f);
  await f.alerts.cancel("local", "root", f.paseo);
  assert.equal(f.state().permissionDeliveries![0].status, "standby");
  assert.equal(f.options.queued, "");
  f.alerts.rootOpened("local", "root");
  await f.before();
  assert.deepEqual(f.sends.map(item => [item.id, item.options.messageId]), [["lead", messageId], ["lead", messageId]]);
  f.options.queued = messageId;
  await f.after();
  verify(["retract", "standby", "pending", "settled", "retract"]);
  assert.deepEqual(f.withdrawals.map(item => item.messageId), [messageId, messageId]);
  assert.equal(f.options.queued, "");
});

test("a full 524288-byte snapshot retains an unacked timeout until late enqueue is withdrawn", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.options.requireQueued = true;
  f.options.refuse = "lead";
  f.options.refusalText = "sendAgentMessage timeout";
  let release!: () => void;
  f.options.sendWait = new Promise<void>(resolve => { release = resolve; });
  const before = f.before();
  await until(() => f.sends.length === 1);
  const { messageId } = f.sends[0].options;
  assert.equal(f.state().permissionDeliveries![0].status, "pending");
  const verify = await fillPrivateSnapshot(f);
  await f.after();
  release();
  await before;
  assert.equal(f.options.queued, "");
  assert.equal(f.withdrawals.length, 1);
  assert.equal(f.state().permissionDeliveries![0].status, "unacked");
  t.mock.timers.tick(2_000);
  await f.alerts.flush();
  assert.equal(f.state().permissionDeliveries![0].status, "unacked");
  f.options.queued = messageId;
  t.mock.timers.tick(10_000);
  await f.alerts.flush();
  verify(["unacked"]);
  assert.deepEqual(f.withdrawals.map(item => item.messageId), [messageId, messageId, messageId]);
  assert.equal(f.options.queued, "");
  assert.equal(f.alerts["withdrawals"].size, 0);
});

for (const archived of [false, true]) {
  test("the SDK owns the UUID beyond the local deadline until late enqueue, archived=" + archived, async t => {
    const f = await fixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    f.options.requireQueued = true;
    let release!: () => void;
    f.options.sendWait = new Promise<void>(resolve => { release = resolve; });
    const before = f.before();
    await until(() => f.sends.length === 1);
    const { messageId } = f.sends[0].options;
    const [sending] = f.alerts["inFlightSends"].values();
    if (archived) await f.after();
    t.mock.timers.tick(30_000);
    await before;
    if (archived) {
      f.live.lead.archivedAt = new Date().toISOString();
      await f.alerts.cancel("local", "lead", f.paseo);
    } else {
      t.mock.timers.tick(2_000);
      await setImmediate();
      assert.equal(f.sends.length, 1);
      await f.after();
    }
    t.mock.timers.tick(60_000);
    await f.alerts.flush();
    assert.equal(f.alerts["inFlightSends"].size, 1);
    assert.equal(f.state().permissionDeliveries![0].status, "unacked");
    f.options.queued = messageId;
    release();
    await sending;
    assert.deepEqual(f.withdrawals, [{ id: "lead", messageId, timeout: 2_000 }]);
    assert.equal(f.options.queued, "");
    assert.deepEqual(f.state().permissionDeliveries, []);
    assert.equal(f.alerts["withdrawals"].size, 0);
    assert.equal(f.alerts["inFlightSends"].size, 0);
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.equal(f.sends.length, 1);
  });
}

test("late SDK acceptance persists the receipt and stops scheduled send retries", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release!: () => void;
  f.options.sendWait = new Promise<void>(resolve => { release = resolve; });
  const before = f.before();
  await until(() => f.sends.length === 1);
  t.mock.timers.tick(30_000);
  await before;
  const [sending] = f.alerts["inFlightSends"].values();
  release();
  await sending;
  assert.equal(f.state().permissionDeliveries?.[0].status, "settled");
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(f.sends.length, 1);
});

for (const cancelled of [true, false]) {
  test("a definitive SDK refusal after the local deadline retires on the first empty queue, cancelled=" + cancelled, async t => {
    const f = await fixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    f.options.requireQueued = true;
    f.options.refuse = "lead";
    f.options.refusalText = "sendAgentMessage rejected";
    let release!: () => void;
    f.options.sendWait = new Promise<void>(resolve => { release = resolve; });
    const before = f.before();
    await until(() => f.sends.length === 1);
    const [sending] = f.alerts["inFlightSends"].values();
    t.mock.timers.tick(30_000);
    await before;
    if (cancelled) {
      await f.after();
      assert.equal(f.state().permissionDeliveries?.[0].status, "unacked");
    }
    release();
    await assert.rejects(sending, /sendAgentMessage rejected/);
    if (!cancelled) await f.after();
    assert.equal(f.withdrawals.length, 1);
    assert.deepEqual(f.state().permissionDeliveries, []);
    assert.equal(f.alerts["withdrawals"].size, 0);
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.equal(f.sends.length, 1);
  });
}

test("a recipient close interrupts backoff and retires unacked only on terminal host evidence", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.options.reject = true;
  f.options.requireQueued = true;
  await f.before();
  f.options.recipientReadError = "Agent not found: lead";
  await f.after();
  assert.equal(f.state().permissionDeliveries![0].status, "unacked");
  f.options.recipientReadError = "";
  f.live.lead.status = "closed";
  await f.alerts.cancel("local", "lead", f.paseo);
  assert.deepEqual(f.state().permissionDeliveries, []);
  assert.equal(f.alerts["withdrawals"].size, 0);
  t.mock.timers.tick(30_000);
  assert.equal(f.withdrawals.length, 2);
});

for (const terminal of ["closed", "archived", "missing"]) {
  test("an uncertain send can retire after conclusive recipient loss: " + terminal, async t => {
    const f = await fixture(t);
    f.options.reject = true;
    f.options.requireQueued = true;
    await f.before();
    if (terminal === "missing") f.options.missing = "lead";
    else f.live.lead.status = terminal;
    await f.after();
    assert.deepEqual(f.state().permissionDeliveries, []);
    assert.equal(f.withdrawals.length, 1);
    assert.equal(f.alerts["withdrawals"].size, 0);
  });
}

for (const boundary of ["cold", "new-run", "completed"]) {
  test("unconfirmed delivery keeps retrying the original UUID across " + boundary, async t => {
    const f = await fixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    f.options.reject = true;
    f.options.requireQueued = true;
    await f.before();
    const messageId = f.sends[0].options.messageId;
    f.child.pendingPermissions = [];
    if (boundary === "new-run") {
      assert.ok((await f.store.getOrCreateRun("local", "root", "next", { newRun: true })).ok);
    } else if (boundary === "completed") {
      assert.ok((await f.store.markDraining("local", "root")).ok);
      assert.ok((await f.store.completeRun("local", "root")).ok);
    }
    await f.alerts.flush();
    const { state, recovery } = await f.restart();
    await recovery.recover(f.paseo, state());
    assert.equal(state().permissionDeliveries![0].status, "unacked");
    f.options.queued = messageId;
    t.mock.timers.tick(2_000);
    await recovery.flush();
    assert.equal(f.options.queued, "");
    assert.deepEqual(state().permissionDeliveries, []);
    assert.equal(f.sends.length, 1);
  });
}

test("legacy private snapshots and all five equal-width recipient locks survive real 512 KiB compaction", () => {
  const statuses = ["pending", "settled", "retract", "unacked", "standby"] as const;
  assert.ok(statuses.every(status => Buffer.byteLength(status) === 7));
  const locks = Array.from({ length: MAX_SWARM_PERMISSION_IDS }, (_, i) => ({
    digest: i.toString(16).padStart(64, "0"), recipientId: "lead", status: statuses[i % statuses.length],
  }));
  assert.equal(MAX_SWARM_RUNTIME_PRIVATE_BYTES, 524_288);
  assert.equal(MAX_SWARM_PERMISSION_IDS, 256);
  assert.deepEqual(SwarmRuntimePrivateStateSchema.parse({}), {});
  const first = locks[0];
  for (const invalid of [[{ ...first, digest: "raw-id" }], [first, first], [{ ...first, status: "bad" }],
    [{ ...first, status: "acked" }], [{ ...first, status: "clear" }],
    [...locks, { ...first, digest: "a".repeat(64) }]]) {
    assert.equal(SwarmRuntimePrivateStateSchema.safeParse({ permissionDeliveries: invalid }).success, false);
  }
  const pendingNotifications = Array.from({ length: 11000 }, (_, index) => ({
    fromSeq: index + 1, throughSeq: index + 1, needsResync: true as const,
  }));
  const state = { permissionDeliveries: locks, pendingNotifications };
  assert.ok(Buffer.byteLength(JSON.stringify(state)) > MAX_SWARM_RUNTIME_PRIVATE_BYTES);
  const pruned = pruneSwarmRuntimePrivateState(state);
  assert.deepEqual(pruned.permissionDeliveries, locks);
  assert.deepEqual(pruned.pendingNotifications, [{ fromSeq: 1, throughSeq: 11000, needsResync: true }]);
  assert.throws(() => pruneSwarmRuntimePrivateState(state, 100), /SNAPSHOT_TOO_LARGE/);
});
