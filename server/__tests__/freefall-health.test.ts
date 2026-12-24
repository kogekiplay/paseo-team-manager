import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const versions = { app: "0.3.0", build: "23", cli: "0.3.0", core: "0.3.0", birth: 0, installedAt: 0 };
  const prefs: Record<string, string> = { brainURL: "ws://localhost:9123/v1/session", privateApp: "com.fixture",
    mode: "background", captureMode: "app", model: "model", provider: "ollama" };
  const service = new FreefallHealthService({
    platform: "darwin", home: "/fixture", now: () => now, readReadiness: async () => JSON.stringify(readiness),
    checkAccessibilityTrusted: async () => false,
    probe: async url => { assert.equal(url, prefs.brainURL); return online; },
    execFile: async (file, args) => {
      calls.push([file, args]);
      switch (file) {
        case "/usr/bin/security": return { exitCode: args.at(-1) === "GEMINI_API_KEY" ? 44 : 0, stdout: "ignored metadata" };
        case "/usr/bin/plutil": return { exitCode: 0, stdout: ({
          CFBundleShortVersionString: versions.app, CFBundleVersion: versions.build, CFBundleIdentifier: "ai.freefall.app",
        } as Record<string, string>)[args[1]] };
        case "freefall": return { exitCode: 0, stdout: "freefall " + versions.cli };
        case "/usr/bin/stat": return { exitCode: 0, stdout: [versions.birth, versions.installedAt].map(ms => ms / 1000).join(" ") };
        case "/usr/bin/head": return { exitCode: 0, stdout: '__version__ = "' + versions.core + '"\n' };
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
  return { service, prefs, calls, versions, check };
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
    [1800001, "stale"], [-1, "invalid"]] as const) {
    assert.equal(classifyReadiness(new Date(now - age).toISOString(), path, now), expected);
  }
  assert.equal(classifyReadiness("bad", path, now), "invalid");
  assert.equal(classifyReadiness(null, null, now), "invalid");
  assert.equal(classifyReadiness("2026-02-30T12:00:00Z", path, now), "invalid");
  assert.equal(classifyReadiness(readiness.checked_at, path, now, now + 1), "stale");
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
  assert.equal(h.readiness.freshness, "invalid");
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

test("version evidence, app and reader grants and diagnostic clocks have independent sources", async () => {
  const { check, calls, versions } = fixture({ now: () => now + 4000 });
  versions.cli = "0.3.1";
  const h = await check();
  assert.partialDeepStrictEqual(h, {
    installationIdentity: { appPath: path, bundleId: "ai.freefall.app", appVersion: "0.3.0", build: "23",
      cliVersion: "0.3.1", coreVersion: "0.3.0" },
    checkedAt: now + 4000, diagnosticCheckedAt: readiness.checked_at, appAccessibility: true,
    appScreenRecording: false, screenFramesSeen: true, readerAxTrusted: false, microphone: null,
    terminalPermissionNote: "terminal-permissions-independent", talkShortcutProblem: true,
    geminiKey: "not-configured", geminiConfiguredState: "missing", blockers: [],
  });
  assert.match(h.installationIdentity!.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(calls.filter(([file]) => file === "freefall"), [["freefall", ["--version"]]]);
  assert.ok(calls.some(([file, args]) => file === "/usr/bin/head" && args.at(-1)?.endsWith("/freefall/__init__.py")));
  for (const [code, expected] of [[0, "configured"], [44, "missing"], [1, "unknown"]] as const) {
    const result = await fixture({ execFile: async file => ({ exitCode: file.endsWith("security") ? code : 1 }),
      checkAccessibilityTrusted: async () => { throw new Error(); } }).check();
    assert.equal(result.geminiConfiguredState, expected);
    assert.equal(result.readerAxTrusted, null);
    assert.equal(result.installationIdentity?.cliVersion, null);
  }
});

test("upgrade and same-PID relaunch invalidate recent permissions even within the installation TTL", async () => {
  let clock = now;
  let diagnostic = now;
  const control = { ...online, appPid: 1, appStartedAt: now - 1000, brainStartedAt: now - 500, sessionIdentity: "a" };
  const f = fixture({ now: () => clock, probe: async () => ({ ...control }), lastDecisionBackend: () => "local",
    readReadiness: async () => JSON.stringify({ ...readiness, checked_at: new Date(diagnostic).toISOString() }) });
  const first = await f.check();
  assert.partialDeepStrictEqual(first, { healthGeneration: 1, generationChanged: false, upgradeDetected: false,
    restartDetected: false, previousAppVersion: null, runtimeIdentity: { appPid: 1, appStartedAt: now - 1000,
      brainPid: 31, brainStartedAt: now - 500, controlPort: 9123, sessionIdentity: "a" } });
  clock += 1000;
  f.versions.app = f.versions.cli = f.versions.core = "0.3.1";
  const upgraded = await f.check(true);
  assert.partialDeepStrictEqual(upgraded, { healthGeneration: 2, generationChanged: true, upgradeDetected: true,
    previousAppVersion: "0.3.0", restartDetected: false, lastDecisionBackend: null, readiness: { freshness: "stale" } });
  assert.ok(upgraded.blockers.includes("permissions-unverified"));
  assert.notEqual(upgraded.installationIdentity?.fingerprint, first.installationIdentity?.fingerprint);
  assert.partialDeepStrictEqual(await f.check(true), { healthGeneration: 2, generationChanged: false,
    upgradeDetected: false, readiness: { freshness: "stale" } });
  diagnostic = clock;
  assert.equal((await f.check(true)).readiness.freshness, "fresh");
  control.appStartedAt = clock + 1;
  clock += 3001;
  assert.partialDeepStrictEqual(await f.check(), { healthGeneration: 3, generationChanged: true,
    upgradeDetected: false, restartDetected: true, readiness: { freshness: "stale" } });
  diagnostic = clock;
  control.brainStartedAt = clock;
  assert.partialDeepStrictEqual(await f.check(true), { healthGeneration: 4, restartDetected: true, readiness: { freshness: "fresh" } });
  control.sessionIdentity = "b";
  assert.partialDeepStrictEqual(await f.check(true), { healthGeneration: 5, restartDetected: false });
  f.service.resetState();
  assert.partialDeepStrictEqual(await f.check(), { healthGeneration: 1, previousAppVersion: null });
});

test("DMG birth predates baseline, replacement and launch both precede readiness and first plugin poll", async t => {
  const dir = await mkdtemp(join(tmpdir(), "freefall-replacement-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const ctime of [now + 1000, now - 1000]) {
    const baselinePath = join(dir, ctime + ".json");
    await fixture({ baselinePath }).check();
    const appStartedAt = now + 2000;
    const f = fixture({ baselinePath, now: () => now + 5000,
      probe: async () => ({ ...online, appStartedAt }),
      readReadiness: async () => JSON.stringify({ ...readiness, checked_at: new Date(now + 3000).toISOString() }) });
    Object.assign(f.versions, { app: "0.3.1", birth: now - 60_000, installedAt: ctime });
    assert.partialDeepStrictEqual(await f.check(), { upgradeDetected: true, readiness: { freshness: "fresh" } });
    assert.deepEqual(f.calls.find(([cmd]) => cmd === "/usr/bin/stat")?.[1], ["-f", "%B %c", path]);
    const saved = JSON.parse(await readFile(baselinePath, "utf8"));
    assert.equal(saved.upgradedAt, ctime > now ? ctime : appStartedAt);
    f.service.resetState();
    assert.equal((await f.check()).readiness.freshness, "fresh");
  }
});

test("optional atomic baseline contains only whitelisted values and survives host restarts", async t => {
  const dir = await mkdtemp(join(tmpdir(), "freefall-health-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baselinePath = join(dir, "baseline.json");
  const f = fixture({ baselinePath });
  await f.service.check({ enabled: false, forceRefresh: true });
  assert.deepEqual(await readdir(dir), []);
  await Promise.all([f.check(), f.check()]);
  assert.deepEqual(await readdir(dir), ["baseline.json"]);
  assert.equal((await stat(baselinePath)).mode & 0o777, 0o600);
  const initial = JSON.parse(await readFile(baselinePath, "utf8"));
  assert.deepEqual(Object.keys(initial).sort(), ["appVersion", "build", "fingerprint", "recordedAt", "upgradedAt"]);
  assert.match(initial.fingerprint, /^[a-f0-9]{64}$/);
  const next = fixture({ baselinePath, now: () => now + 10 });
  next.versions.app = "0.3.1";
  assert.partialDeepStrictEqual(await next.check(), { upgradeDetected: true, previousAppVersion: "0.3.0",
    generationChanged: true, readiness: { freshness: "stale" } });
  next.service.resetState();
  assert.partialDeepStrictEqual(await next.check(), { upgradeDetected: false, previousAppVersion: "0.3.1",
    readiness: { freshness: "stale" } });
  await next.service.check({ enabled: false });
  await next.service.clearBaseline();
  assert.deepEqual(await readdir(dir), ["baseline.json"]);
  await writeFile(baselinePath, "{");
  assert.equal((await next.check()).previousAppVersion, null);
  await next.service.clearBaseline();
  assert.deepEqual(await readdir(dir), []);
});

test("a superseded or disabled check cannot persist stale generation evidence", async t => {
  const dir = await mkdtemp(join(tmpdir(), "freefall-health-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baselinePath = join(dir, "baseline.json");
  let finish!: (value: typeof online) => void;
  let count = 0;
  const f = fixture({ baselinePath, probe: async () => ++count === 1 ?
    new Promise<typeof online>(resolve => { finish = resolve; }) : online });
  const old = f.check();
  await new Promise(resolve => setImmediate(resolve));
  f.versions.app = "0.3.1";
  assert.equal((await f.check(true)).installation.version, "0.3.1");
  finish(online);
  await old;
  assert.equal((await f.check()).healthGeneration, 1);
  assert.equal(JSON.parse(await readFile(baselinePath, "utf8")).appVersion, "0.3.1");
  await f.service.clearBaseline();
  count = 0;
  const disabled = f.check();
  await new Promise(resolve => setImmediate(resolve));
  await f.service.check({ enabled: false });
  finish(online);
  await disabled;
  assert.deepEqual(await readdir(dir), []);
});

test("a post-installation diagnostic predating the first refresh is valid, while rollback still invalidates the old generation", async () => {
  let clock = now;
  let diagnostic = now;
  const f = fixture({ now: () => clock,
    readReadiness: async () => JSON.stringify({ ...readiness, checked_at: new Date(diagnostic).toISOString() }) });
  await f.check();
  f.versions.app = "0.3.1";
  f.versions.installedAt = now + 1000;
  diagnostic = now + 2000;
  clock += 5000;
  assert.partialDeepStrictEqual(await f.check(true), { upgradeDetected: true, readiness: { freshness: "fresh" } });
  diagnostic = now;
  assert.equal((await f.check(true)).readiness.freshness, "stale");
  f.versions.app = "0.3.0";
  assert.partialDeepStrictEqual(await f.check(true), { upgradeDetected: false, generationChanged: true,
    readiness: { freshness: "stale" } });
});
