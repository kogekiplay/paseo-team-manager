import { capabilities, notifications } from "./test-helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseManagedSessionTitle } from "../../shared/session-title.ts";
import { METADATA_KEYS, parseTeamSettings, type TeamSettingsValues } from "../../shared/settings.ts";
import { canOfferSessionRename } from "../hooks.ts";
import type { HostAgent, HostPaseoApi } from "../paseo-types.ts";
import { handleSetSessionTitleManagement, handleWorkspaceTeamState } from "../rpc.ts";
import { createPaseoCliSessionTitleWriter, managedSessionTitlePatch, type SessionTitleWriter } from "../session-title.ts";
import { createRenameSessionTool, SessionTitleTurns } from "../tools.ts";

const homeDir = "/Users/fixture";
const serverId = "srv_local";
const status = JSON.stringify({ serverId, localDaemon: "running" });
const rename = { agentId: "session_1-X", title: "任务", expectedServerId: serverId };
const defaults = { homeDir, env: {}, existsSync: () => false };

function titleAuthorizationFixture(getSettings: () => TeamSettingsValues, teamEnabled = true) {
  const agentId = "commander";
  type Metadata = NonNullable<HostAgent["metadata"]>;
  const metadata: Metadata = { ...managedSessionTitlePatch(agentId, "旧标题"), [METADATA_KEYS.teamEnabled]: teamEnabled };
  const agent = {
    id: agentId, title: "手动标题", status: "running", workspaceId: "workspace", cwd: homeDir + "/project",
    metadata, labels: {}, provider: "codex", background: false, parentAgentId: null,
  };
  const patches: Metadata[] = [];
  const handle = {
    address: { serverId },
    refresh: async () => ({ agent: { ...agent } }),
    setMetadata: async (patch: Metadata) => {
      patches.push(patch);
      agent.metadata = { ...agent.metadata, ...patch };
      if (patch[METADATA_KEYS.managedTitle] === null) delete agent.metadata[METADATA_KEYS.managedTitle];
    },
  };
  const paseo = {
    agents: { ref: () => handle, list: async () => ({ entries: [{ agent }], pageInfo: { nextCursor: null } }) },
    workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: agent.cwd }) }) },
  } as unknown as HostPaseoApi;
  const probes: unknown[] = [];
  const writer: SessionTitleWriter = {
    async probe(id) { probes.push(id); return { available: false, reason: "cli-unavailable" }; },
    async rename() { return assert.fail("authorization must not rename the session"); },
    clearCache() {},
  };
  const toggle = (enabled: boolean) => handleSetSessionTitleManagement(
    { agentId, enabled }, paseo, () => "ready", writer, getSettings, homeDir,
  );
  return { toggle, probes, patches, writer, agent, paseo };
}

function inheritedTitleFixture() {
  const settings = parseTeamSettings({ allowCommanderSessionRename: true });
  const f = titleAuthorizationFixture(() => settings);
  const { agent, paseo, writer } = f;
  delete agent.metadata[METADATA_KEYS.managedTitle];
  const titles: string[] = [];
  writer.probe = async (id) => { f.probes.push(id); return { available: true }; };
  writer.rename = async ({ title }) => {
    titles.push(title);
    agent.title = title;
    return { ok: true };
  };
  const turns = new SessionTitleTurns();
  const tool = createRenameSessionTool(() => settings, homeDir, writer, () => "ready", turns);
  const execute = (title: string) => {
    turns.end(agent.id);
    return tool.execute({ title }, { notifications, agent, paseo, signal: new AbortController().signal });
  };
  const offered = () => canOfferSessionRename({
    capabilities,
    ...agent, agentId: agent.id, purpose: "interactive", reason: "create", tools: [], env: {}, mcpServers: {},
  }, settings, homeDir);
  const summary = async () => (await handleWorkspaceTeamState(
    { workspaceId: agent.workspaceId, agentId: agent.id }, paseo, settings, homeDir, [], writer,
  )).sessionTitleManagement;
  const baseline = () => parseManagedSessionTitle(agent.metadata, agent.id);
  return { ...f, settings, titles, execute, offered, summary, baseline };
}

test("global renaming offers the tool immediately and protects manual edits after the first rename", async () => {
  const f = inheritedTitleFixture();
  assert.equal(f.offered(), true);
  assert.equal((await f.summary())?.status, "active");
  assert.equal(f.baseline(), null);
  assert.deepEqual((await f.execute("新任务")).structuredContent, { ok: true, changed: true, title: "新任务" });
  assert.equal(f.baseline()?.origin, "global");
  assert.equal(f.baseline()?.managedTitle, "新任务");
  f.agent.title = "用户改名";
  assert.equal(f.offered(), false);
  assert.equal((await f.summary())?.status, "paused_external");
  assert.partialDeepStrictEqual((await f.execute("另一个任务")).structuredContent, { ok: false, reason: "protected-external-title" });
  assert.deepEqual(f.titles, ["新任务"]);

  const resumed = await f.toggle(true);
  assert.equal(resumed.status, "active");
  assert.equal(resumed.managedTitle, "用户改名");
  assert.equal(f.baseline()?.origin, "global");
  assert.equal(f.offered(), true);
  assert.deepEqual(f.titles, ["新任务"]);
});

test("turning off global renaming blocks inherited tools immediately but retains session grants", async () => {
  const f = inheritedTitleFixture();
  await f.execute("继承授权");
  await f.execute("新标题");
  assert.equal(f.baseline()?.origin, "global");
  f.settings.allowCommanderSessionRename = false;
  assert.equal(f.offered(), false);
  assert.equal((await f.summary())?.status, "disabled");
  assert.partialDeepStrictEqual((await f.execute("无权限")).structuredContent, { ok: false, reason: "not-authorized" });
  assert.deepEqual(f.titles, ["继承授权", "新标题"]);

  assert.equal((await f.toggle(true)).status, "active");
  assert.equal(f.baseline()?.origin, "session");
  f.settings.allowCommanderSessionRename = true;
  await f.execute("会话授权");
  assert.equal(f.baseline()?.origin, "session");
  f.settings.allowCommanderSessionRename = false;
  assert.equal(f.offered(), true);
  assert.equal((await f.summary())?.status, "active");
  await f.execute("保留授权");
  assert.deepEqual(f.titles, ["继承授权", "新标题", "会话授权", "保留授权"]);
});

test("a per-session opt-out persists across global toggles without requiring team mode or a CLI", async () => {
  const f = inheritedTitleFixture();
  f.settings.enabled = false;
  const revoked = await f.toggle(false);
  assert.equal(revoked.ok, true);
  assert.equal(revoked.status, "disabled");
  assert.deepEqual(f.probes, []);
  const saved = f.baseline();
  assert.ok(saved);
  assert.deepEqual(f.patches, [{ [METADATA_KEYS.managedTitle]: {
    agentId: f.agent.id, version: 1, disabled: true, managedTitle: null, updatedAt: saved.updatedAt,
  } }]);
  f.settings.enabled = true;
  for (const global of [true, false, true]) {
    f.settings.allowCommanderSessionRename = global;
    assert.equal(f.offered(), false);
    assert.equal((await f.summary())?.status, "disabled");
    assert.partialDeepStrictEqual((await f.execute("无权限")).structuredContent, { ok: false, reason: "not-authorized" });
  }
  assert.deepEqual(f.titles, []);
  assert.equal((await f.toggle(true)).status, "active");
  assert.equal(f.baseline()?.disabled, undefined);
  assert.equal(f.baseline()?.origin, "global");
  assert.equal(f.offered(), true);
});

test("global revocation during a cold probe blocks the first rename", async () => {
  const f = inheritedTitleFixture();
  f.writer.probe = async () => {
    f.settings.allowCommanderSessionRename = false;
    return { available: true };
  };
  assert.partialDeepStrictEqual((await f.execute("无权限")).structuredContent, { ok: false, reason: "not-authorized" });
  assert.deepEqual(f.titles, []);
  assert.deepEqual(f.patches, []);
});

test("the first inherited rename skips an external edit during the probe even without a saved baseline", async () => {
  const f = inheritedTitleFixture();
  f.writer.probe = async () => {
    f.agent.title = "用户的并发编辑";
    return { available: true };
  };
  assert.partialDeepStrictEqual((await f.execute("新任务")).structuredContent, { ok: false, reason: "protected-external-title" });
  assert.equal(f.agent.title, "用户的并发编辑");
  assert.deepEqual(f.titles, []);
  assert.deepEqual(f.patches, []);
});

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
