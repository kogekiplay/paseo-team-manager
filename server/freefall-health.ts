import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { checkAccessibilityTrusted } from "./macos-ax-reader.ts";
import {
  localBrainURL, parseControlReply, probeFreefallControl, publicModelSpec,
  type FreefallControlSnapshot,
} from "./freefall-control-probe.ts";

const appPath = "/Applications/Freefall.app";
const domain = "ai.freefall.app";
const security = "/usr/bin/security";

type KeyStatus = "saved" | "not-configured" | "unknown";
type Freshness = "fresh" | "aging" | "stale" | "invalid";
type Result = { exitCode: number | null; stdout?: string };
type Runner = (file: string, args: string[]) => Promise<Result>;

export interface FreefallHealthDependencies {
  platform?: NodeJS.Platform;
  home?: string;
  now?: () => number;
  execFile?: Runner;
  readReadiness?: (path: string) => Promise<string>;
  probe?: (brainURL: string | null) => Promise<FreefallControlSnapshot>;
  checkAccessibilityTrusted?: () => Promise<boolean | null>;
  baselinePath?: string;
  lastDecisionBackend?: () => string | null;
}

export interface FreefallHealthOptions {
  enabled: boolean;
  forceRefresh?: boolean;
}

const run: Runner = (file, args) => new Promise(resolve => {
  execFile(file, args, { timeout: 1500, maxBuffer: 128 * 1024, encoding: "utf8" }, (error, stdout) => {
    const exitCode = !error ? 0 : typeof error.code === "number" ? error.code : null;
    resolve(file === security || error ? { exitCode } : { exitCode, stdout });
  });
});

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return allowed.includes(value as T) ? value as T : null;
}

function bool(value: unknown) {
  return typeof value === "boolean" ? value : null;
}

const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;

export function classifyReadiness(checkedAt: string | null, path: string | null, now: number,
  notBefore = 0): Freshness {
  if (path !== appPath || !checkedAt || !timestamp.test(checkedAt)) return "invalid";
  const day = checkedAt.slice(0, 10);
  const parsedDay = Date.parse(day);
  if (!Number.isFinite(parsedDay) || new Date(parsedDay).toISOString().slice(0, 10) !== day ||
      Number(checkedAt.slice(11, 13)) > 23) return "invalid";
  const time = Date.parse(checkedAt);
  const age = now - time;
  if (!Number.isFinite(age) || age < 0) return "invalid";
  if (time < notBefore || age > 1_800_000) return "stale";
  return age <= 300_000 ? "fresh" : "aging";
}

function parseReadiness(data: string, now: number, notBefore: number) {
  let record: Record<string, unknown> = {};
  try {
    const value = JSON.parse(data);
    if (value?.version === 1) record = value;
  } catch { /* Missing evidence must never imply a grant. */ }
  const path = typeof record.app_path === "string" ? record.app_path : null;
  const checkedAt = typeof record.checked_at === "string" && record.checked_at.length <= 40 &&
    timestamp.test(record.checked_at) ? record.checked_at : null;
  const knownProblems = ["accessibility", "screen-recording", "model-key", "talk-shortcut", "microphone"];
  const problems = knownProblems.filter(p => Array.isArray(record.problems) && record.problems.includes(p));
  return {
    formatVersion: record.version === 1 ? 1 : null, checkedAt, appPath: path,
    freshness: classifyReadiness(checkedAt, path, now, notBefore),
    accessibility: bool(record.accessibility), screenRecording: bool(record.screen_recording),
    screenFramesSeen: bool(record.screen_frames_seen), provider: publicModelSpec(record.provider),
    microphone: oneOf(record.microphone, ["allowed", "denied", "restricted", "not-asked"] as const),
    talkShortcutProblem: !!record.talk_shortcut_problem || problems.includes("talk-shortcut"), problems,
  };
}

// Project only simple top-level TOML strings before data crosses the child boundary.
// Stop before tables (especially [keys]). Never load the config file as a string.
const selectModels = String.raw`
  /^[[:space:]]*\[/ {exit}
  /^[[:space:]]*(planner|provider|decider)[[:space:]]*=/ {
    key=$0; sub(/[[:space:]]*=.*/, "", key); sub(/^[[:space:]]*/, "", key)
    sub(/^[^=]*=[[:space:]]*/, "")
    if (match($0, /^["'][[:alnum:]_.:\/-]+["']/)) print key "=" substr($0,2,RLENGTH-2)
  }`;

function configuredModels(lines: string) {
  const fields = new Map<string, string | null>();
  for (const line of lines.split("\n")) {
    const field = /^(planner|provider|decider)=(\S+)$/.exec(line);
    if (field) fields.set(field[1], publicModelSpec(field[2]));
  }
  return { planner: fields.get("planner") ?? fields.get("provider") ?? null, decider: fields.get("decider") ?? null };
}

function runtimeModels(control: FreefallControlSnapshot, tail: string) {
  const brain = control.process;
  if (!brain || !control.brainOnline || control.portConflict) return { planner: null, decider: null, source: "unknown" as const };
  for (const line of tail.split(/\r?\n/).reverse()) {
    const startup = /^brain listening on ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\/v1\/session \(provider=(\S+) decider=(\S+)\)$/.exec(line);
    if (!startup) continue;
    if (+startup[1] === brain.port && (!brain.provider || brain.provider === startup[2]) && (!brain.decider || brain.decider === startup[3])) {
      return { planner: publicModelSpec(startup[2]), decider: publicModelSpec(startup[3]), source: "startup-log" as const };
    }
    break;
  }
  // --app-provider can be overridden by the config or environment. Keep it as a hint only.
  return { planner: brain.provider, decider: brain.decider, source: "process" as const };
}

const versionPattern = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const buildPattern = /^\d{1,10}$/;

export interface FreefallInstallationIdentity {
  appPath: string;
  bundleId: string | null;
  appVersion: string | null;
  build: string | null;
  cliVersion: string | null;
  coreVersion: string | null;
  fingerprint: string;
}

export interface FreefallRuntimeIdentity {
  appPid: number | null;
  appStartedAt: number | null;
  brainPid: number | null;
  brainStartedAt: number | null;
  controlPort: number | null;
  sessionIdentity: string | null;
}

async function readInstallation(read: (file: string, args: string[]) => Promise<string | null>) {
  const core = join(appPath, "Contents/Resources/brain/python/lib/python3.13/site-packages/freefall/__init__.py");
  const [version, build, bundleId, cli, init] = await Promise.all([
    ...["CFBundleShortVersionString", "CFBundleVersion", "CFBundleIdentifier"].map(key =>
      read("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", appPath + "/Contents/Info.plist"])),
    read("freefall", ["--version"]),
    read("/usr/bin/head", ["-c", "4096", core]),
  ]);
  const fields = {
    appPath, bundleId: bundleId === domain ? domain : null,
    appVersion: version && versionPattern.test(version) ? version : null,
    build: build && buildPattern.test(build) ? build : null,
    cliVersion: /^freefall\s+(\d{1,5}\.\d{1,5}\.\d{1,5})$/i.exec(cli ?? "")?.[1] ?? null,
    coreVersion: /^__version__\s*=\s*["'](\d{1,5}\.\d{1,5}\.\d{1,5})["']\s*$/m.exec(init ?? "")?.[1] ?? null,
  };
  return { ...fields, fingerprint: createHash("sha256").update(JSON.stringify(fields)).digest("hex") };
}

function runtimeIdentity(control: FreefallControlSnapshot): FreefallRuntimeIdentity {
  return {
    appPid: control.appPid ?? null, appStartedAt: control.appStartedAt ?? null, brainPid: control.brainPid,
    brainStartedAt: control.brainStartedAt ?? control.process?.startedAt ?? null,
    controlPort: control.listeningPort ?? (control.brainOnline ? control.brainPort : null),
    sessionIdentity: control.clientConnected ? control.sessionIdentity ?? null : null,
  };
}

interface Baseline {
  appVersion: string;
  build: string | null;
  fingerprint: string;
  recordedAt: number;
  upgradedAt: number | null;
}

async function readBaseline(path: string, now: number): Promise<Baseline | null> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 1024 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return null;
    const { appVersion, build, fingerprint, recordedAt, upgradedAt } = JSON.parse(await readFile(path, "utf8"));
    if (typeof appVersion !== "string" || !versionPattern.test(appVersion) ||
        (build !== null && (typeof build !== "string" || !buildPattern.test(build))) ||
        typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint) ||
        !Number.isSafeInteger(recordedAt) || recordedAt < 0 || recordedAt > now ||
        (upgradedAt !== null && (!Number.isSafeInteger(upgradedAt) || upgradedAt < 0 || upgradedAt > recordedAt))) return null;
    return { appVersion, build, fingerprint, recordedAt, upgradedAt };
  } catch { return null; }
}

async function writeBaseline(path: string, baseline: Baseline, current: () => boolean) {
  if (!current()) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (!current()) return;
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(baseline), { mode: 0o600, flag: "wx" });
    if (current()) await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export interface FreefallHealthDetails {
  installationIdentity: FreefallInstallationIdentity;
  runtimeIdentity: FreefallRuntimeIdentity;
  healthGeneration: number;
  generationChanged: boolean;
  upgradeDetected: boolean;
  previousAppVersion: string | null;
  restartDetected: boolean;
  checkedAt: number;
  diagnosticCheckedAt: string | null;
  appAccessibility: boolean | null;
  appScreenRecording: boolean | null;
  screenFramesSeen: boolean | null;
  readerAxTrusted: boolean | null;
  terminalPermissionNote: "terminal-permissions-independent";
  microphone: ReturnType<typeof parseReadiness>["microphone"];
  talkShortcutProblem: boolean;
  geminiKey: KeyStatus;
  geminiConfiguredState: "configured" | "missing" | "unknown";
}

/** Read-only evidence. A configured private app still needs runtime window/frame validation. */
export interface FreefallHealthReport extends Partial<FreefallHealthDetails> {
  enabled: true;
  status: "checked";
  platformUnsupported: false;
  installation: { installed: boolean; appPath: string; version: string | null; build: string | null; bundleId: string | null };
  readiness: ReturnType<typeof parseReadiness>;
  control: FreefallControlSnapshot;
  warnings: string[];
  blockers: string[];
  mode: "dry-run" | "background" | "guide" | "drive" | null;
  isDryRun: boolean;
  privateBinding: "configured" | "unverified";
  captureMode: "app" | "screen" | null;
  privateApp: string | null;
  model: string | null;
  provider: string | null;
  brainURL: string | null;
  configured: ReturnType<typeof configuredModels>;
  runtime: ReturnType<typeof runtimeModels>;
  lastDecisionBackend: string | null;
  keys: { gemini: KeyStatus; openai: KeyStatus };
}

export type FreefallHealthSnapshot =
  | { enabled: false; status: "disabled"; platformUnsupported: false }
  | { enabled: true; status: "platformUnsupported"; platformUnsupported: true }
  | FreefallHealthReport;

export class FreefallHealthService {
  private deps: FreefallHealthDependencies;
  private now: () => number;
  private epoch = 0;
  private installation?: { until: number; value: FreefallInstallationIdentity };
  private cached?: { until: number; value: FreefallHealthSnapshot };
  private pending?: Promise<FreefallHealthSnapshot>;
  private pendingForced = false;
  private previous?: { runtime: FreefallRuntimeIdentity; fingerprint: string; generation: number };
  private baseline?: Baseline | null;
  private baselineDirty = false;
  private writes = Promise.resolve();
  private enabled = false;

  constructor(deps: FreefallHealthDependencies = {}) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  clearCache() {
    ++this.epoch;
    this.installation = this.cached = this.pending = undefined;
    this.pendingForced = false;
  }

  resetState() {
    this.clearCache();
    this.previous = undefined;
    this.baseline = undefined;
    this.baselineDirty = false;
  }

  async clearBaseline() {
    this.resetState();
    const path = this.deps.baselinePath;
    if (!path || !this.enabled) return;
    const removal = this.writes.then(async () => {
      if (!this.enabled) return;
      await unlink(path).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
    });
    this.writes = removal.catch(() => {});
    await removal;
  }

  private async loadBaseline(epoch: number) {
    const path = this.deps.baselinePath;
    if (this.baseline !== undefined || !path) return this.baseline;
    await this.writes;
    return epoch === this.epoch ? readBaseline(path, this.now()) : null;
  }

  async check({ enabled, forceRefresh = false }: FreefallHealthOptions): Promise<FreefallHealthSnapshot> {
    this.enabled = enabled === true;
    if (!this.enabled) {
      this.clearCache();
      return { enabled: false, status: "disabled", platformUnsupported: false };
    }
    if ((this.deps.platform ?? process.platform) !== "darwin") {
      this.enabled = false;
      return { enabled: true, status: "platformUnsupported", platformUnsupported: true };
    }
    if (forceRefresh && !this.pendingForced) this.clearCache();
    if (this.pending) return structuredClone(await this.pending);
    if (!forceRefresh && this.cached && this.now() < this.cached.until) return structuredClone(this.cached.value);
    const epoch = this.epoch;
    this.pendingForced = forceRefresh;
    this.pending = this.collect(forceRefresh, epoch);
    try {
      const value = await this.pending;
      if (epoch === this.epoch) this.cached = { until: this.now() + 3000, value };
      return structuredClone(value);
    } finally {
      if (epoch === this.epoch) {
        this.pending = undefined;
        this.pendingForced = false;
      }
    }
  }

  private async collect(force: boolean, epoch: number): Promise<FreefallHealthReport & FreefallHealthDetails> {
    const home = this.deps.home ?? homedir();
    const exec = this.deps.execFile ?? run;
    const read = async (file: string, args: string[]) => {
      const result = await exec(file, args).catch(() => null);
      return result?.exitCode === 0 ? result.stdout?.trim() || null : null;
    };
    const keyStatus = async (account: "GEMINI_API_KEY" | "OPENAI_API_KEY"): Promise<KeyStatus> => {
      const code = (await exec(security, ["find-generic-password", "-s", domain, "-a", account]).catch(() => null))?.exitCode;
      return code === 0 ? "saved" : code === 44 ? "not-configured" : "unknown";
    };
    const preferences = Promise.all(["mode", "captureMode", "privateApp", "model", "provider", "brainURL"].map(key =>
      read("/usr/bin/defaults", ["read", domain, key])));
    const connection = preferences.then(([mode, , , , , url]) => this.deps.probe
      ? this.deps.probe(url) : probeFreefallControl({ readBrainURL: async () => url, dryRun: mode === "dry-run" }))
      .catch(() => parseControlReply(""));
    const readStatus = this.deps.readReadiness ?? (path => readFile(path, "utf8"));
    const cachedInstall = !force && this.installation && this.now() < this.installation.until ? this.installation.value : null;
    const [initial, status, control, prefs, config, log, gemini, openai, readerAxTrusted] = await Promise.all([
      cachedInstall ?? readInstallation(read),
      readStatus(join(home, "Library/Application Support/Freefall/readiness.json")).catch(() => ""),
      connection, preferences,
      read("/usr/bin/awk", [selectModels, join(home, ".config/freefall/config.toml")]),
      read("/usr/bin/tail", ["-c", "65536", join(home, "Library/Logs/Freefall/brain.log")]),
      keyStatus("GEMINI_API_KEY"), keyStatus("OPENAI_API_KEY"),
      checkAccessibilityTrusted({ platform: this.deps.platform, checkTrust: this.deps.checkAccessibilityTrusted }),
    ]);
    const [mode, capture, target, model, provider, url] = prefs;
    const runtime = runtimeIdentity(control);
    const previous = this.previous;
    const runtimeChanged = !!previous && JSON.stringify(previous.runtime) !== JSON.stringify(runtime);
    const restartDetected = !!previous && (["appPid", "appStartedAt", "brainPid", "brainStartedAt"] as const)
      .some(key => runtime[key] !== null && previous.runtime[key] !== runtime[key]);
    const identity = cachedInstall && runtimeChanged ? await readInstallation(read) : initial;
    const { appVersion, build, fingerprint, bundleId } = identity;
    const installation = { installed: bundleId === domain, appPath, version: appVersion, build, bundleId };
    const path = this.deps.baselinePath;
    const baseline = await this.loadBaseline(epoch);
    const previousAppVersion = baseline?.appVersion ?? null;
    const productChanged = !!baseline && installation.installed && !!appVersion &&
      (appVersion !== previousAppVersion || (build !== null && baseline.build !== null && build !== baseline.build));
    const upgradeDetected = productChanged && (appVersion === previousAppVersion ?
      Number(build) > Number(baseline.build) : appVersion.localeCompare(baseline.appVersion, "en", { numeric: true }) > 0);
    // Finder can preserve the build host's birth time across a DMG/ZIP installation.
    const timestamps = productChanged && epoch === this.epoch ?
      await read("/usr/bin/stat", ["-f", "%B %c", appPath]) : null;
    const checkedAt = this.now();
    let upgradedAt = baseline?.upgradedAt ?? null;
    if (productChanged) {
      const [birth, changed] = timestamps?.trim().split(/\s+/).map(Number) ?? [];
      const installedAt = Math.max(birth, changed) * 1000;
      const startedAt = runtime.appStartedAt;
      if (Number.isSafeInteger(installedAt) && installedAt > baseline.recordedAt && installedAt <= checkedAt) {
        upgradedAt = installedAt;
      } else if (startedAt !== null && startedAt > baseline.recordedAt && startedAt <= checkedAt) {
        upgradedAt = startedAt;
      } else {
        upgradedAt = checkedAt;
      }
    }
    const generationChanged = runtimeChanged || (previous ? previous.fingerprint !== fingerprint :
      !!baseline && baseline.fingerprint !== fingerprint);
    const healthGeneration = previous ? previous.generation + Number(generationChanged) : 1;
    const readiness = parseReadiness(status, checkedAt, Math.max(upgradedAt ?? 0, runtime.appStartedAt ?? 0));
    const captureMode = oneOf(capture, ["app", "screen"] as const);
    const privateApp = target && target.length <= 256 && !/[\r\n\0]/.test(target) ? target : null;
    const privateBinding = captureMode === "app" && privateApp ? "configured" : "unverified";
    const warnings: string[] = [];
    const blockers: string[] = [];
    if (epoch === this.epoch) {
      this.previous = { runtime, fingerprint, generation: healthGeneration };
      if (!cachedInstall || runtimeChanged) this.installation = { until: checkedAt + 15_000, value: identity };
      this.baseline = baseline ?? null;
      if (installation.installed && appVersion && baseline?.fingerprint !== fingerprint &&
          (build !== null || !baseline?.build || previousAppVersion !== appVersion)) {
        this.baseline = { appVersion, build, fingerprint, recordedAt: checkedAt, upgradedAt };
        this.baselineDirty = true;
      }
      if (path && this.baseline && this.baselineDirty) {
        const next = this.baseline;
        const current = () => epoch === this.epoch && this.enabled;
        this.writes = this.writes.then(() => writeBaseline(path, next, current)).then(() => {
          if (current()) this.baselineDirty = false;
        }).catch(() => { warnings.push("baseline-unavailable"); });
        await this.writes;
      }
    }
    if (!installation.installed) blockers.push("installation-unverified");
    if (control.status !== "connected") blockers.push(control.status);
    if (control.mcpPortMatches === false) blockers.push("route-unverified");
    if (control.dryRunSuspected && mode !== "dry-run") blockers.push("dry-run-suspected");
    if (readiness.freshness !== "fresh") warnings.push("readiness-" + readiness.freshness);
    if (readiness.freshness === "invalid" || readiness.freshness === "stale") blockers.push("permissions-unverified");
    else {
      if (!readiness.accessibility) blockers.push("accessibility");
      if (!readiness.screenRecording && !readiness.screenFramesSeen) blockers.push("screen-recording");
    }
    if (readiness.microphone !== "allowed" || readiness.problems.includes("microphone")) warnings.push("microphone");
    if (readiness.talkShortcutProblem) warnings.push("talk-shortcut");
    if (readiness.problems.includes("model-key")) warnings.push("model-key");
    if (mode === "dry-run") blockers.push("dry-run");
    if (privateBinding === "unverified") blockers.push("private-binding-unverified");
    return {
      enabled: true, status: "checked", platformUnsupported: false,
      installation, readiness, control, warnings, blockers,
      installationIdentity: identity, runtimeIdentity: runtime, healthGeneration, generationChanged,
      upgradeDetected, previousAppVersion, restartDetected, checkedAt, diagnosticCheckedAt: readiness.checkedAt,
      appAccessibility: readiness.accessibility, appScreenRecording: readiness.screenRecording,
      screenFramesSeen: readiness.screenFramesSeen, readerAxTrusted, terminalPermissionNote: "terminal-permissions-independent",
      microphone: readiness.microphone, talkShortcutProblem: readiness.talkShortcutProblem,
      geminiKey: gemini, geminiConfiguredState: gemini === "saved" ? "configured" :
        gemini === "not-configured" ? "missing" : "unknown",
      mode: oneOf(mode, ["dry-run", "background", "guide", "drive"] as const), isDryRun: mode === "dry-run",
      privateBinding, captureMode, privateApp, model: publicModelSpec(model), provider: publicModelSpec(provider),
      brainURL: localBrainURL(url), configured: configuredModels(config ?? ""), runtime: runtimeModels(control, log ?? ""),
      lastDecisionBackend: generationChanged ? null : publicModelSpec(this.deps.lastDecisionBackend?.()), keys: { gemini, openai },
    };
  }
}
