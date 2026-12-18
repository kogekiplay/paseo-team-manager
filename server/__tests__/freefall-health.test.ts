import test from "node:test";
import assert from "node:assert/strict";
import { parseControlReply } from "../freefall-control-probe.ts";
import { classifyReadiness, FreefallHealthService, type FreefallHealthDependencies } from "../freefall-health.ts";

const now = Date.parse("2026-12-18T08:00:00Z");
const path = "/Applications/Freefall.app";
const readiness = { version: 1, accessibility: true, screen_recording: false, screen_frames_seen: true,
  app_path: path, checked_at: new Date(now).toISOString(), provider: "ollama", problems: ["talk-shortcut"],
  talk_shortcut_problem: "conflict detail" };
const online = { ...parseControlReply('{"value":[]}'), brainPort: 9123, brainPid: 31,
  process: { port: 9123, pid: 31, appProvider: "ollama:hint", provider: null, decider: null } };

function fixture(overrides: FreefallHealthDependencies = {}) {
  const calls: [string, string[]][] = [];
  const prefs: Record<string, string> = { brainURL: "ws://localhost:9123/v1/session", privateApp: "com.fixture",
    mode: "background", captureMode: "app", model: "model", provider: "ollama" };
  const service = new FreefallHealthService({
    platform: "darwin", home: "/fixture", now: () => now, readReadiness: async () => JSON.stringify(readiness),
    probe: async url => { assert.equal(url, prefs.brainURL); return online; },
    execFile: async (file, args) => {
      calls.push([file, args]);
      switch (file) {
        case "/usr/bin/security": return { exitCode: args.at(-1) === "GEMINI_API_KEY" ? 44 : 0, stdout: "ignored metadata" };
        case "/usr/bin/plutil": return { exitCode: 0, stdout: ({
          CFBundleShortVersionString: "0.3.0", CFBundleVersion: "23", CFBundleIdentifier: "ai.freefall.app",
        } as Record<string, string>)[args[1]] };
        case "/usr/bin/defaults": return { exitCode: 0, stdout: prefs[args[2]] };
        case "/usr/bin/awk": return { exitCode: 0, stdout: "provider=ollama:configured\ndecider=local\n" };
        case "/usr/bin/tail": return { exitCode: 0, stdout: "ignored line\nbrain listening on ws://127.0.0.1:9123/v1/session (provider=ollama:runtime decider=openai:gpt-6-luna)\n" };
        default: throw new Error("unexpected");
      }
    }, ...overrides,
  });
  async function check(forceRefresh = false) {
    const value = await service.check({ enabled: true, forceRefresh });
    assert.equal(value.status, "checked");
    return value;
  }
  return { service, prefs, calls, check };
}

test("disabled or unsupported means no system access, even with forced refresh", async () => {
  let count = 0;
  const unexpected = () => { ++count; throw new Error(); };
  for (const platform of ["linux", "darwin"] as const) {
    const { service } = fixture({ platform, now: unexpected, execFile: unexpected, readReadiness: unexpected, probe: unexpected });
    assert.equal((await service.check({ enabled: false, forceRefresh: true })).status, "disabled");
    if (platform === "linux") assert.equal((await service.check({ enabled: true })).status, "platformUnsupported");
  }
  assert.equal(count, 0);
});

test("freshness treats future, invalid and mismatched evidence conservatively", () => {
  for (const [age, expected] of [[0, "fresh"], [300000, "fresh"], [300001, "aging"], [1800000, "aging"],
    [1800001, "stale"], [-1, "stale"]] as const) {
    assert.equal(classifyReadiness(new Date(now - age).toISOString(), path, now), expected);
  }
  assert.equal(classifyReadiness("bad", path, now), "stale");
  assert.equal(classifyReadiness(null, null, now), "stale");
  assert.equal(classifyReadiness(readiness.checked_at, "/other", now), "invalid");
});

test("version, voice warnings, actual frame evidence and models retain distinct meanings", async () => {
  const { check, calls } = fixture({ lastDecisionBackend: () => "gemini:gemini-decision-2" });
  const h = await check();
  assert.equal(h.installation.version, "0.3.0");
  assert.equal(h.installation.build, "23");
  assert.equal(h.readiness.formatVersion, 1);
  assert.deepEqual(h.warnings, ["microphone", "talk-shortcut"]);
  assert.deepEqual(h.blockers, []);
  assert.equal(h.privateBinding, "configured");
  assert.equal(h.readiness.screenFramesSeen, true);
  assert.equal(h.control.brainPid, 31);
  assert.equal(h.configured.planner, "ollama:configured");
  assert.equal(h.control.process?.appProvider, "ollama:hint");
  assert.equal(h.runtime.planner, "ollama:runtime");
  assert.equal(h.runtime.decider, "openai:gpt-6-luna");
  assert.equal(h.lastDecisionBackend, "gemini:gemini-decision-2");
  assert.deepEqual(h.keys, { gemini: "not-configured", openai: "saved" });
  assert.doesNotMatch(JSON.stringify(h), /ignored|conflict detail/);
  assert.deepEqual(calls.filter(([file]) => file.endsWith("/security")).map(([, args]) => args), [
    ["find-generic-password", "-s", "ai.freefall.app", "-a", "GEMINI_API_KEY"],
    ["find-generic-password", "-s", "ai.freefall.app", "-a", "OPENAI_API_KEY"],
  ]);
  assert.ok(calls.filter(([file]) => file.endsWith("/defaults")).every(([, args]) => args.length === 3));
});

test("screen capture, missing binding, dry-run and multiple clients fail closed", async () => {
  const { prefs, check } = fixture({ probe: async () => parseControlReply('{"error":"connect only one app for MCP control"}') });
  prefs.mode = "dry-run";
  prefs.captureMode = "screen";
  const h = await check();
  assert.equal(h.privateBinding, "unverified");
  assert.equal(h.isDryRun, true);
  assert.ok(h.blockers.includes("multi-client-conflict"));
  assert.equal(h.runtime.planner, null);
  prefs.captureMode = "app";
  delete prefs.privateApp;
  assert.equal((await check(true)).privateBinding, "unverified");
});

test("failing evidence sources and unexpected keychain codes give no synthetic success", async () => {
  const { check } = fixture({ readReadiness: async () => "{", execFile: async () => ({ exitCode: 1 }),
    probe: async () => { throw new Error("ignored"); } });
  const h = await check();
  assert.equal(h.installation.installed, false);
  assert.equal(h.keys.gemini, "unknown");
  assert.equal(h.keys.openai, "unknown");
  assert.equal(h.control.status, "unknown");
  assert.equal(h.readiness.accessibility, null);
  assert.equal(h.readiness.freshness, "stale");
  assert.ok(h.blockers.includes("permissions-unverified"));
});

test("deduplication, TTL tiers, mutation isolation, forced refresh and disabling", async () => {
  let clock = now;
  const { service, check, calls } = fixture({ now: () => clock });
  const count = (name: string) => calls.filter(([file]) => file.endsWith(name)).length;
  const [a, b] = await Promise.all([check(), check(), check()]);
  assert.equal(count("security"), 2);
  a.warnings.push("mutated");
  assert.ok(!b.warnings.includes("mutated"));
  assert.ok(!(await check()).warnings.includes("mutated"));
  clock += 3000;
  await check();
  assert.equal(count("security"), 4);
  assert.equal(count("plutil"), 3);
  clock += 12000;
  await check();
  assert.equal(count("plutil"), 6);
  await Promise.all([check(true), check(true)]);
  assert.equal(count("plutil"), 9);
  await service.check({ enabled: false });
  await check();
  assert.equal(count("plutil"), 12);
  service.clearCache();
  await check();
  assert.equal(count("plutil"), 15);
});

test("clearCache prevents an older in-flight result repopulating the cache", async () => {
  let finish!: (value: typeof online) => void;
  let count = 0;
  const { service, check } = fixture({ probe: async () => ++count === 1
    ? new Promise<typeof online>(resolve => { finish = resolve; }) : parseControlReply('{"offline":true}') });
  const old = check();
  await new Promise(resolve => setImmediate(resolve));
  service.clearCache();
  assert.equal((await check()).control.status, "offline");
  finish(online);
  assert.equal((await old).control.status, "connected");
  assert.equal((await check()).control.status, "offline");
  assert.equal(count, 2);
});
