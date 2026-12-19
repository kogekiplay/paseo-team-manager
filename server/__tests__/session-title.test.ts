import assert from "node:assert/strict";
import { test } from "node:test";
import { METADATA_KEYS, parseTeamSettings, type TeamSettingsValues } from "../../shared/settings.ts";
import type { HostPaseoApi } from "../paseo-types.ts";
import { handleSetSessionTitleManagement } from "../rpc.ts";
import { createPaseoCliSessionTitleWriter, managedSessionTitlePatch, type SessionTitleWriter } from "../session-title.ts";

const homeDir = "/Users/fixture";
const serverId = "srv_local";
const status = JSON.stringify({ serverId, localDaemon: "running" });
const rename = { agentId: "session_1-X", title: "任务", expectedServerId: serverId };
const defaults = { homeDir, env: {}, existsSync: () => false };

function titleAuthorizationFixture(getSettings: () => TeamSettingsValues, teamEnabled = true) {
  const agentId = "commander";
  const agent = {
    id: agentId, title: "手动标题", status: "running", workspaceId: "workspace", cwd: homeDir + "/project",
    metadata: { ...managedSessionTitlePatch(agentId, "旧标题"), [METADATA_KEYS.teamEnabled]: teamEnabled },
  };
  const patches: unknown[] = [];
  const handle = {
    address: { serverId },
    refresh: async () => ({ agent }),
    setMetadata: async (patch: object) => { patches.push(patch); },
  };
  const paseo = { agents: { ref: () => handle } } as unknown as HostPaseoApi;
  const probes: unknown[] = [];
  const writer: SessionTitleWriter = {
    async probe(id) { probes.push(id); return { available: false, reason: "cli-unavailable" }; },
    async rename() { return assert.fail("authorization must not rename the session"); },
    clearCache() {},
  };
  const toggle = (enabled: boolean) => handleSetSessionTitleManagement(
    { agentId, enabled }, paseo, () => "ready", writer, getSettings, homeDir,
  );
  return { toggle, probes, patches, writer };
}

for (const [scope, settings] of [
  ["global", { enabled: false }],
  ["workspace", { workspaceOverrides: { workspace: { enabled: false } } }],
  ["directory", { workspaceOverrides: { "~/project": { enabled: false } } }],
  ["session", {}],
] as const) {
  test(`disabled ${scope} team policy blocks title authorization before probing but permits revocation`, async () => {
    const { toggle, probes, patches } = titleAuthorizationFixture(() => parseTeamSettings(settings), scope !== "session");
    const denied = await toggle(true);
    assert.equal(denied.ok, false);
    assert.equal(denied.error, "当前工作区或会话未启用团队模式。");
    assert.equal(denied.status, "paused_external");
    assert.deepEqual(patches, []);
    assert.deepEqual(probes, []);

    const revoked = await toggle(false);
    assert.equal(revoked.ok, true);
    assert.equal(revoked.status, "disabled");
    assert.deepEqual(patches, [{ [METADATA_KEYS.managedTitle]: null }]);
    assert.deepEqual(probes, []);
  });
}

test("a team policy change during the CLI probe prevents title authorization", async () => {
  let settings = parseTeamSettings({});
  const { toggle, writer, patches } = titleAuthorizationFixture(() => settings);
  writer.probe = async () => {
    settings = parseTeamSettings({ enabled: false });
    return { available: true };
  };
  const denied = await toggle(true);
  assert.equal(denied.ok, false);
  assert.equal(denied.error, "当前工作区或会话未启用团队模式。");
  assert.deepEqual(patches, []);
});

test("CLI discovery uses only existing absolute paths in priority order before PATH", async () => {
  const paths = [
    "/custom/paseo", homeDir + "/.local/bin/paseo", "/opt/homebrew/bin/paseo",
    "/usr/local/bin/paseo", "/Applications/Paseo.app/Contents/Resources/bin/paseo",
  ];
  for (const [i, expected] of [...paths, "paseo"].entries()) {
    const checks: string[] = [];
    const commands: string[] = [];
    const writer = createPaseoCliSessionTitleWriter({
      homeDir, env: { PASEO_CLI_PATH: paths[0] },
      existsSync: (path) => { checks.push(path); return paths.slice(i).includes(path); },
      exec: async (command) => { commands.push(command); return { stdout: status }; },
    });
    assert.deepEqual(await writer.probe(serverId), { available: true });
    assert.deepEqual(commands, [expected]);
    assert.deepEqual(checks, paths.slice(0, i + 1));
  }
  const commands: string[] = [];
  const writer = createPaseoCliSessionTitleWriter({
    homeDir, env: { PASEO_CLI_PATH: "./paseo" }, existsSync: () => true,
    exec: async (command) => { commands.push(command); return { stdout: status }; },
  });
  assert.deepEqual(await writer.probe(serverId), { available: true });
  assert.deepEqual(commands, [paths[1]]);
});

test("same-host probe and update use separate arguments, the same home and signal, and distinct timeouts", async () => {
  const signal = new AbortController().signal;
  const title = "新标题 ' \" & $PATH --other-flag";
  const calls: unknown[] = [];
  const writer = createPaseoCliSessionTitleWriter({
    ...defaults, env: { PASEO_HOME: " /path with spaces/paseo " },
    exec: async (...args) => { calls.push(args); return { stdout: status }; },
  });
  assert.deepEqual(await writer.probe(serverId, signal), { available: true });
  assert.deepEqual(await writer.rename({ ...rename, title, signal }), { ok: true });
  assert.deepEqual(calls, [
    ["paseo", ["daemon", "status", "--home", "/path with spaces/paseo", "--json"], { timeoutMs: 5000, signal }],
    ["paseo", ["agent", "update", "--home", "/path with spaces/paseo", "--name", title, "--json", rename.agentId], { timeoutMs: 8000, signal }],
  ]);
});

test("probe requires both the exact server id and a running or reachable daemon", async () => {
  for (const [data, ok] of [
    [{ serverId, localDaemon: "stopped", connectedDaemon: "reachable" }, true],
    [{ serverId, localDaemon: "running", connectedDaemon: "unreachable" }, true],
    [{ serverId, localDaemon: "stopped" }, false],
    [{ serverId: "srv_other", connectedDaemon: "reachable" }, false],
    [{ serverId: " srv_local", localDaemon: "running" }, false],
    [{ localDaemon: "running" }, false],
    [null, false],
  ] as const) {
    const commands: string[] = [];
    const writer = createPaseoCliSessionTitleWriter({ ...defaults,
      exec: async (_, args) => { commands.push(args[0]); return { stdout: JSON.stringify(data) }; },
    });
    const result = await writer.rename(rename);
    assert.equal(result.ok, ok);
    if (!result.ok) assert.equal(result.reason, "host-mismatch");
    assert.deepEqual(commands, ok ? ["daemon", "agent"] : ["daemon"]);
  }
});

test("probe cache is bounded and scoped to home and host, expires at 60s/15s, and can be cleared", async () => {
  const env = { PASEO_HOME: " " };
  const homes: string[] = [];
  let time = 0;
  const writer = createPaseoCliSessionTitleWriter({
    ...defaults, env, now: () => time,
    exec: async (_, args) => { homes.push(args[3]); return { stdout: status }; },
  });
  assert.deepEqual(await writer.probe(serverId), { available: true });
  assert.deepEqual(await writer.probe("srv_other"), { available: false, reason: "host-mismatch" });
  time = 14_999;
  await writer.probe("srv_other");
  time++;
  await writer.probe("srv_other");
  time = 59_999;
  await writer.probe(serverId);
  assert.deepEqual(homes, Array(3).fill(homeDir + "/.paseo"));
  time++;
  await writer.probe(serverId);
  env.PASEO_HOME = "/other";
  await writer.probe(serverId);
  writer.clearCache();
  await writer.probe(serverId);
  assert.deepEqual(homes.slice(3), [homeDir + "/.paseo", "/other", "/other"]);
  for (let i = 0; i < 64; ++i) await writer.probe("srv_" + i);
  const previous = homes.length;
  await writer.probe(serverId);
  assert.equal(homes.length, previous + 1);
});

test("invalid ids and already cancelled calls fail before any CLI invocation", async () => {
  let calls = 0;
  const writer = createPaseoCliSessionTitleWriter({ ...defaults, exec: async () => { ++calls; return { stdout: status }; } });
  for (const expected of [undefined, null, "", " \t "]) {
    assert.deepEqual(await writer.probe(expected), { available: false, reason: "server-id-unavailable" });
  }
  for (const agentId of ["", "abc", "-abc", "--name", "_abc", "a b c", "root\n", "root/foo", "中文标题", "a".repeat(129)]) {
    const result = await writer.rename({ ...rename, agentId });
    assert.ok(!result.ok && result.reason === "invalid-agent-id");
  }
  const missing = await writer.rename({ ...rename, expectedServerId: "" });
  assert.ok(!missing.ok && missing.reason === "server-id-unavailable");
  const controller = new AbortController();
  controller.abort();
  const aborted = await writer.rename({ ...rename, signal: controller.signal });
  assert.ok(!aborted.ok && aborted.reason === "aborted");
  assert.equal(calls, 0);
});

test("a cancelled probe cannot trigger an update or poison the next probe", async () => {
  const controller = new AbortController();
  const commands: string[] = [];
  const writer = createPaseoCliSessionTitleWriter({
    ...defaults, exec: async (_, args) => { commands.push(args[0]); controller.abort(); return { stdout: status }; },
  });
  const result = await writer.rename({ ...rename, signal: controller.signal });
  assert.ok(!result.ok && result.reason === "aborted");
  assert.deepEqual(await writer.probe(serverId), { available: true });
  assert.deepEqual(commands, ["daemon", "daemon"]);
});

test("CLI probe and write failures are redacted and never retried", async () => {
  for (const [fields, reason] of [
    [{ code: "ENOENT" }, "cli-unavailable"], [{ code: "EACCES" }, "cli-unavailable"],
    [{ killed: true }, "cli-timeout"], [{ code: "ETIMEDOUT" }, "cli-timeout"],
    [{ name: "AbortError" }, "aborted"], [{ code: 1 }, "cli-failed"],
  ] as const) {
    for (const failedCommand of ["daemon", "agent"]) {
      const commands: string[] = [];
      const writer = createPaseoCliSessionTitleWriter({ ...defaults, exec: async (_, args) => {
        commands.push(args[0]);
        if (args[0] === failedCommand) throw Object.assign(new Error("private"), fields, { stderr: "private" });
        return { stdout: status };
      } });
      const result = await writer.rename(rename);
      assert.ok(!result.ok && result.reason === reason && result.message);
      assert.doesNotMatch(JSON.stringify(result), /private/);
      assert.deepEqual(commands, failedCommand === "daemon" ? ["daemon"] : ["daemon", "agent"]);
    }
  }
  const invalid = createPaseoCliSessionTitleWriter({ ...defaults, exec: async () => ({ stdout: "private" }) });
  assert.deepEqual(await invalid.probe(serverId), { available: false, reason: "invalid-response" });
});
