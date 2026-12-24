import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import {
  parseControlReply, parseProcessStartUtc, probeFreefallControl, queryControlSocket, type FreefallControlProbeDependencies,
} from "../freefall-control-probe.ts";

const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });
const brain = { pid: 45, port: 9276, provider: null, appProvider: "local", decider: null };
function probe(overrides: FreefallControlProbeDependencies = {}) {
  return probeFreefallControl({
    home: "/fixture", envPort: null, readProcesses: async () => [], readAppProcesses: async () => [],
    readBrainURL: async () => null,
    listSockets: async () => [], query: async () => '{"value":[]}\n', ...overrides,
  });
}

test("ps lstart always uses UTC even when the daemon is eight hours ahead", () => {
  const original = process.env.TZ;
  try {
    process.env.TZ = "Asia/Singapore";
    assert.equal(parseProcessStartUtc(["Thu", "Dec", "24", "03:04:05", "2026"]), Date.UTC(2026, 11, 24, 3, 4, 5));
    assert.equal(parseProcessStartUtc(["not-a-date"]), null);
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

test("offline brain, one session, multiple sessions and the impossible task response are distinct", () => {
  const offline = parseControlReply('{"offline":true}');
  assert.equal(offline.brainOnline, true);
  assert.equal(offline.clientConnected, false);
  const tasks = parseControlReply(JSON.stringify({ value: [
    { state: "active", title: "private title", notes: ["private note"] },
    { state: "queued" }, { state: "done" }, { state: "stopped" },
  ] }));
  assert.equal(tasks.activeTaskCount, 2);
  assert.equal(tasks.clientConnected, true);
  assert.doesNotMatch(JSON.stringify(tasks), /private|title|notes/);
  const conflict = parseControlReply('{"error":"connect only one app for MCP control"}');
  assert.equal(conflict.multiClientConflict, true);
  assert.equal(conflict.clientConnected, null);
  assert.equal(parseControlReply('{"error":"unknown task: not started in this app session"}').status, "connected");
  for (const line of ["", "null", "{}", '{"value":"[]"}', '{"value":[null]}', '{"value":[{"state":"changed"}]}', '{"offline":true,"value":[]}',
    '{"error":"control request failed"}', " ".repeat(65536) + '{"value":[]}']) {
    assert.equal(parseControlReply(line).status, "unknown");
  }
});

test("port resolution uses serve, preferences, environment and default independently", async () => {
  for (const [deps, port] of [
    [{ readProcesses: async () => [brain] }, 9276],
    [{ readBrainURL: async () => "ws://localhost:9311/v1/session" }, 9311],
    [{ envPort: "9322" }, 9322],
    [{}, 8765],
  ] as const) {
    const paths: string[] = [];
    const result = await probe({ ...deps, query: async path => { paths.push(path); return '{"value":[]}'; } });
    assert.equal(result.brainPort, port);
    assert.equal(result.brainPid, port === 9276 ? 45 : null);
    assert.deepEqual(paths, [`/fixture/.freefall/control-${port}.sock`]);
  }
});

test("contradictory ports or a nonlocal URL never silently route to a different brain", async () => {
  let calls = 0;
  for (const deps of [
    { readProcesses: async () => [brain], envPort: "8765" },
    { readBrainURL: async () => "ws://localhost:9999", readProcesses: async () => [brain] },
    { readBrainURL: async () => "ws://example.invalid:9999/v1/session" },
  ]) {
    const result = await probe({ ...deps, query: async () => { ++calls; return ""; } });
    assert.equal(result.portConflict, true);
    assert.equal(result.brainPort, null);
  }
  assert.equal(calls, 0);
  const listSockets = async () => ["/tmp/control-9123.sock", "/tmp/control-9388.sock", "/tmp/other"];
  const result = await probe({ listSockets, query: async path => {
    if (path !== "/tmp/control-9123.sock") throw missing();
    return '{"offline":true}';
  } });
  assert.equal(result.brainPort, 9123);
  assert.equal(result.status, "offline");
  assert.equal((await probe({ listSockets })).portConflict, true);
});

test("missing and refused are unreachable, timeouts and malformed protocols are unknown", async () => {
  for (const code of ["ENOENT", "ECONNREFUSED", "ETIMEDOUT", "EACCES"]) {
    const result = await probe({ query: async () => { throw Object.assign(new Error("sensitive"), { code }); } });
    assert.equal(result.brainOnline, ["ENOENT", "ECONNREFUSED"].includes(code) ? false : null);
    assert.doesNotMatch(JSON.stringify(result), /sensitive/);
  }
  assert.equal((await probe({ query: async () => "bad" })).status, "unknown");
});

class FakeSocket extends EventEmitter {
  writes: string[] = [];
  destroyed = false;
  write(line: string) { this.writes.push(line); }
  destroy() { this.destroyed = true; }
}
test("transport sends only tasks, waits for newline, bounds bytes and destroys hung sockets", async () => {
  for (const mode of ["success", "timeout", "large", "close", "error"]) {
    const socket = new FakeSocket();
    const pending = queryControlSocket("/fixture", () => socket as unknown as Socket, 5);
    socket.emit("connect");
    assert.deepEqual(socket.writes, ['{"op":"tasks"}\n']);
    socket.emit("data", Buffer.from('{"value":'));
    if (mode === "success") {
      socket.emit("data", Buffer.from("[]}\n"));
      assert.equal((await pending).activeTaskCount, 0);
    } else {
      if (mode === "large") socket.emit("data", Buffer.alloc(65536));
      if (mode === "close") socket.emit("close");
      if (mode === "error") socket.emit("error", missing());
      await assert.rejects(pending);
    }
    assert.equal(socket.destroyed, true);
  }
});

test("only the effective serve port may match an explicit MCP route after a bounded retry", async () => {
  const deps = {
    readBrainURL: async () => "ws://localhost:8765/v1/session",
    readAppProcesses: async () => [{ pid: 12, startedAt: 1_000 }],
    readProcesses: async () => [{ ...brain, port: 8775, startedAt: 2_000 }],
  };
  assert.partialDeepStrictEqual(await probe({ ...deps, envPort: "8775" }), {
    status: "connected", appPid: 12, appStartedAt: 1_000, brainPid: 45, brainStartedAt: 2_000,
    requestedPort: 8765, listeningPort: 8775, brainPort: 8775, mcpPort: 8775, mcpPortMatches: true,
    appProcessRunning: true, brainProcessRunning: true, controlSocketFound: true, clientConnected: true,
    conflict: false, dryRunSuspected: false,
  });
  assert.equal((await probe(deps)).mcpPortMatches, false);
  for (const envPort of ["8765", "", "1.5", "-1", "99999", "8775x"]) {
    const result = await probe({ ...deps, envPort });
    assert.equal(result.portConflict, true);
    assert.equal(result.clientConnected, null);
    assert.equal(result.mcpPortMatches, false);
  }
  assert.equal((await probe({ ...deps, readProcesses: async () => [{ ...brain, port: 8776 }] })).conflict, true);
  assert.equal((await probe({ ...deps, readProcesses: async () => [brain, brain] })).conflict, true);
  assert.equal((await probe({ ...deps, readAppProcesses: async () => [{ pid: 1 }, { pid: 2 }] })).conflict, true);
});

test("socket inventory, process presence, dry run and a live tasks response are independent", async () => {
  const socket = "/fixture/.freefall/control-8769.sock";
  const deps = {
    listSockets: async () => [socket],
    readBrainURL: async () => "ws://localhost:8765",
    readAppProcesses: async () => [{ pid: 55 }],
  };
  const result = await probe({ ...deps, query: async path => {
    if (path !== socket) throw missing();
    return '{"offline":true}';
  } });
  assert.partialDeepStrictEqual(result, {
    status: "offline", requestedPort: 8765, listeningPort: 8769, clientConnected: false, controlSocketFound: true,
    appProcessRunning: true, brainProcessRunning: false, dryRunSuspected: true, mcpPortMatches: false,
  });
  const stale = await probe({ ...deps, readProcesses: async () => [{ ...brain, port: 8769 }], query: async () => {
    throw Object.assign(new Error(), { code: "ECONNREFUSED" });
  } });
  assert.partialDeepStrictEqual(stale, { controlSocketFound: true, clientConnected: false,
    brainProcessRunning: true, listeningPort: null, mcpPortMatches: null, status: "unreachable" });
  assert.equal((await probe({ dryRun: true })).dryRunSuspected, true);
  assert.equal((await probe({ readAppProcesses: async () => { throw new Error(); } })).appProcessRunning, null);
  assert.equal((await probe({ query: async () => { throw missing(); } })).controlSocketFound, false);
});

test("conflicting routes retain independent process and socket inventory without sending tasks", async () => {
  let queries = 0;
  const result = await probe({ envPort: "8765", readProcesses: async () => [brain], dryRun: true,
    listSockets: async () => ["/fixture/.freefall/control-9276.sock"],
    query: async () => { queries++; return '{"value":[]}'; } });
  assert.partialDeepStrictEqual(result, { conflict: true, controlSocketFound: true, clientConnected: null,
    listeningPort: null, brainProcessRunning: true, dryRunSuspected: true, mcpPortMatches: false });
  assert.equal(queries, 0);
});
