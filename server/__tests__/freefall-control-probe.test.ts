import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import {
  parseControlReply, probeFreefallControl, queryControlSocket, type FreefallControlProbeDependencies,
} from "../freefall-control-probe.ts";

const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });
const brain = { pid: 45, port: 9276, provider: null, appProvider: "local", decider: null };
function probe(overrides: FreefallControlProbeDependencies = {}) {
  return probeFreefallControl({
    home: "/fixture", envPort: null, readProcesses: async () => [], readBrainURL: async () => null,
    listSockets: async () => [], query: async () => '{"value":[]}\n', ...overrides,
  });
}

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
