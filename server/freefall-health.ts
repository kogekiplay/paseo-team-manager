import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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

export function classifyReadiness(checkedAt: string | null, path: string | null, now: number): Freshness {
  if (path !== null && path !== appPath) return "invalid";
  if (!checkedAt || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(checkedAt)) return "stale";
  const day = checkedAt.slice(0, 10);
  const parsedDay = Date.parse(day);
  if (!Number.isFinite(parsedDay) || new Date(parsedDay).toISOString().slice(0, 10) !== day ||
      Number(checkedAt.slice(11, 13)) > 23) return "stale";
  const age = now - Date.parse(checkedAt);
  if (!Number.isFinite(age) || age < 0 || age > 1_800_000) return "stale";
  return path === null ? "invalid" : age <= 300_000 ? "fresh" : "aging";
}

function parseReadiness(data: string, now: number) {
  let record: Record<string, unknown> = {};
  try {
    const value = JSON.parse(data);
    if (value?.version === 1) record = value;
  } catch { /* Missing evidence must never imply a grant. */ }
  const path = typeof record.app_path === "string" ? record.app_path : null;
  const checkedAt = typeof record.checked_at === "string" && record.checked_at.length <= 40 ? record.checked_at : null;
  const knownProblems = ["accessibility", "screen-recording", "model-key", "talk-shortcut", "microphone"];
  const problems = knownProblems.filter(p => Array.isArray(record.problems) && record.problems.includes(p));
  return {
    formatVersion: record.version === 1 ? 1 : null, checkedAt, appPath: path,
    freshness: classifyReadiness(checkedAt, path, now),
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

async function readInstallation(read: (file: string, args: string[]) => Promise<string | null>) {
  const [version, build, bundleId] = await Promise.all(
    ["CFBundleShortVersionString", "CFBundleVersion", "CFBundleIdentifier"].map(key =>
      read("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", appPath + "/Contents/Info.plist"])));
  return { installed: bundleId === domain, version, build, bundleId, appPath };
}

/** Read-only evidence. A configured private app still needs runtime window/frame validation. */
export interface FreefallHealthReport {
  enabled: true;
  status: "checked";
  platformUnsupported: false;
  installation: Awaited<ReturnType<typeof readInstallation>>;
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
  private installation?: { until: number; value: Awaited<ReturnType<typeof readInstallation>> };
  private cached?: { until: number; value: FreefallHealthSnapshot };
  private pending?: Promise<FreefallHealthSnapshot>;

  constructor(deps: FreefallHealthDependencies = {}) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  clearCache() {
    ++this.epoch;
    this.installation = this.cached = this.pending = undefined;
  }

  async check({ enabled, forceRefresh = false }: FreefallHealthOptions): Promise<FreefallHealthSnapshot> {
    if (!enabled) {
      this.clearCache();
      return { enabled: false, status: "disabled", platformUnsupported: false };
    }
    if ((this.deps.platform ?? process.platform) !== "darwin") {
      return { enabled: true, status: "platformUnsupported", platformUnsupported: true };
    }
    if (this.pending) return structuredClone(await this.pending);
    if (!forceRefresh && this.cached && this.now() < this.cached.until) return structuredClone(this.cached.value);
    const epoch = this.epoch;
    this.pending = this.collect(forceRefresh, epoch);
    try {
      const value = await this.pending;
      if (epoch === this.epoch) this.cached = { until: this.now() + 3000, value };
      return structuredClone(value);
    } finally {
      if (epoch === this.epoch) this.pending = undefined;
    }
  }

  private async collect(force: boolean, epoch: number): Promise<FreefallHealthReport> {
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
    const connection = preferences.then(([, , , , , url]) => this.deps.probe
      ? this.deps.probe(url) : probeFreefallControl({ readBrainURL: async () => url })).catch(() => parseControlReply(""));
    const readStatus = this.deps.readReadiness ?? (path => readFile(path, "utf8"));
    const [installation, status, control, prefs, config, log, gemini, openai] = await Promise.all([
      !force && this.installation && this.now() < this.installation.until ? this.installation.value :
        readInstallation(read).then(value => {
          if (epoch === this.epoch) this.installation = { until: this.now() + 15_000, value };
          return value;
        }),
      readStatus(join(home, "Library/Application Support/Freefall/readiness.json")).catch(() => ""),
      connection, preferences,
      read("/usr/bin/awk", [selectModels, join(home, ".config/freefall/config.toml")]),
      read("/usr/bin/tail", ["-c", "65536", join(home, "Library/Logs/Freefall/brain.log")]),
      keyStatus("GEMINI_API_KEY"), keyStatus("OPENAI_API_KEY"),
    ]);
    const [mode, capture, target, model, provider, url] = prefs;
    const readiness = parseReadiness(status, this.now());
    const captureMode = oneOf(capture, ["app", "screen"] as const);
    const privateApp = target && target.length <= 256 && !/[\r\n\0]/.test(target) ? target : null;
    const privateBinding = captureMode === "app" && privateApp ? "configured" : "unverified";
    const warnings: string[] = [];
    const blockers: string[] = [];
    if (!installation.installed) blockers.push("installation-unverified");
    if (control.status !== "connected") blockers.push(control.status);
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
      mode: oneOf(mode, ["dry-run", "background", "guide", "drive"] as const), isDryRun: mode === "dry-run",
      privateBinding, captureMode, privateApp, model: publicModelSpec(model), provider: publicModelSpec(provider),
      brainURL: localBrainURL(url), configured: configuredModels(config ?? ""), runtime: runtimeModels(control, log ?? ""),
      lastDecisionBackend: publicModelSpec(this.deps.lastDecisionBackend?.()), keys: { gemini, openai },
    };
  }
}
