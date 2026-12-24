import { execFile, spawn } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const maxBytes = 64 * 1024;
const fallbackPort = 8765;
const timeout = 1500;

export interface AppProcess {
  pid: number;
  /** Unix epoch milliseconds, at the resolution of ps lstart. */
  startedAt?: number | null;
}

export interface BrainProcess extends AppProcess {
  port: number;
  requestedPort?: number;
  provider: string | null;
  appProvider: string | null;
  decider: string | null;
}

export interface FreefallControlProbeDependencies {
  readProcesses?: () => Promise<BrainProcess[]>;
  readAppProcesses?: () => Promise<AppProcess[]>;
  readBrainURL?: () => Promise<string | null>;
  envPort?: string | null;
  dryRun?: boolean;
  listSockets?: () => Promise<string[]>;
  query?: (path: string) => Promise<string>;
  home?: string;
}

export interface FreefallControlSnapshot {
  status: "connected" | "offline" | "multi-client-conflict" | "port-conflict" | "unreachable" | "unknown";
  brainOnline: boolean | null;
  clientConnected: boolean | null;
  activeTaskCount: number | null;
  multiClientConflict: boolean;
  portConflict: boolean;
  brainPort: number | null;
  brainPid: number | null;
  process: BrainProcess | null;
  appPid?: number | null;
  appStartedAt?: number | null;
  brainStartedAt?: number | null;
  requestedPort?: number | null;
  listeningPort?: number | null;
  mcpPort?: number | null;
  mcpPortMatches?: boolean | null;
  appProcessRunning?: boolean | null;
  brainProcessRunning?: boolean | null;
  controlSocketFound?: boolean;
  conflict?: boolean;
  dryRunSuspected?: boolean;
  sessionIdentity?: string | null;
}

function portNumber(value: string | number | null | undefined): number | null {
  return value && /^\d{1,5}$/.test(String(value)) && +value > 0 && +value <= 65535 ? +value : null;
}

export function localBrainURL(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const match = /^(wss?):\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d+)(\/v1\/session|\/)?$/.exec(input.trim());
  return match && portNumber(match[3]) ? match[0] : null;
}

// Accept only public provider/model tokens. URLs, arguments and key-like strings are not model specs.
export function publicModelSpec(value: unknown): string | null {
  return typeof value === "string" && value.length <= 128 &&
    /^[a-zA-Z0-9][\w.-]*(?::[\w.-]+(?:[/:][\w.-]+)*)?$/.test(value) &&
    !/(?:^|[:/])(?:sk-|AIza|[a-zA-Z\d_-]{40})|api[_-]?key|token|secret/i.test(value) ? value : null;
}

export function parseProcessStartUtc(fields: readonly string[]): number | null {
  const startedAt = Date.parse([...fields, "UTC"].join(" "));
  return Number.isFinite(startedAt) ? startedAt : null;
}

// Filter argv in a child pipe. Never buffer ps output or read the process environment.
async function readProcessRows(kind: "app" | "brain") {
  const pattern = kind === "app" ? "^/Applications/Freefall[.]app/Contents/MacOS/Freefall([[:space:]]|$)"
    : "(^|[[:space:]])freefall[.]cli[[:space:]]+serve([[:space:]]|$)";
  const { stdout } = await exec("/usr/bin/pgrep", ["-u", String(process.getuid!()), "-f", pattern], { timeout })
    .catch(error => {
      if (error.code === 1) return { stdout: "" };
      throw error;
    });
  const pids = stdout.trim().split(/\s+/);
  if (pids.some(pid => !/^\d+$/.test(pid))) return [];
  const ps = spawn("/bin/ps", ["-ww", "-p", pids.join(","), "-o", "pid=,lstart=,command="],
    { timeout, env: { LC_ALL: "C", TZ: "UTC0" }, stdio: ["ignore", "pipe", "ignore"] });
  const filter = spawn("/usr/bin/awk", ["-v", "kind=" + kind, `
    {
      if (kind=="app") {
        if ($7=="/Applications/Freefall.app/Contents/MacOS/Freefall") print $1,$2,$3,$4,$5,$6
        next
      }
      start=0
      for(i=7;i<NF;i++) if ($i=="freefall.cli" && $(i+1)=="serve") {start=i+2; break}
      if (!start) next
      printf "%s %s %s %s %s %s", $1,$2,$3,$4,$5,$6
      for (i=start;i<=NF;i++) {
        split($i,a,"=")
        if (a[1] ~ /^--(port|app-provider|provider|decider)$/) {
          v=index($i,"=") ? a[2] : $(i+1)
          if (v ~ /^[[:alnum:]][[:alnum:]_.:\\/-]*$/) printf " %s=%s", a[1],v
        }
      }
      print ""
    }`], { timeout, stdio: ["pipe", "pipe", "ignore"] });
  ps.on("error", () => filter.kill());
  filter.on("error", () => ps.kill());
  filter.stdin.on("error", () => ps.kill());
  ps.stdout.pipe(filter.stdin);
  let output = "";
  for await (const chunk of filter.stdout) {
    output += chunk;
    if (output.length > maxBytes) throw new Error("process output too large");
  }
  return output.trim().split("\n").flatMap(line => {
    const [pid, weekday, month, day, time, year, ...fields] = line.split(" ");
    const startedAt = parseProcessStartUtc([weekday, month, day, time, year]);
    const flags = Object.fromEntries(fields.map(field => field.split("=")));
    return +pid > 0 ? [{ pid: +pid, startedAt, flags }] : [];
  });
}

async function readProcesses(): Promise<BrainProcess[]> {
  return (await readProcessRows("brain")).flatMap(({ pid, startedAt, flags }) => {
    const port = portNumber(flags["--port"] ?? fallbackPort);
    return port ? [{
      port, pid, startedAt, provider: publicModelSpec(flags["--provider"]),
      appProvider: publicModelSpec(flags["--app-provider"]), decider: publicModelSpec(flags["--decider"]),
    }] : [];
  });
}

async function readBrainURL() {
  return (await exec("/usr/bin/defaults", ["read", "ai.freefall.app", "brainURL"],
    { timeout, maxBuffer: 1024 })).stdout.trim();
}

const socketName = /(?:^|\/)control-(\d{1,5})\.sock$/;
async function ownedSocket(path: string) {
  const info = await lstat(path);
  return info.isSocket() && info.uid === process.getuid?.();
}

async function listSockets(home: string) {
  const paths: string[] = [];
  for (const dir of new Set([join(home, ".freefall"), tmpdir(), join(tmpdir(), ".freefall")])) {
    const names = await readdir(dir).catch(() => []);
    for (const name of names.filter(n => socketName.test(n))) paths.push(join(dir, name));
  }
  return paths;
}

// No caller-supplied operation or payload. One absolute deadline includes connection and all chunks.
export function queryControlSocket(path: string, connect: (path: string) => Socket = path => createConnection(path),
  timeoutMs = timeout): Promise<FreefallControlSnapshot> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    function finish(line?: string, error?: Error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (line !== undefined) resolve(parseControlReply(line));
      else reject(error ?? new Error("invalid reply"));
    }
    const timer = setTimeout(() => finish(), timeoutMs);
    socket.once("error", error => finish(undefined, error));
    socket.once("close", () => finish());
    socket.once("connect", () => socket.write('{"op":"tasks"}\n'));
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) return finish();
      chunks.push(chunk);
      if (chunk.includes(10)) finish(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

type Status = FreefallControlSnapshot["status"];
function snapshot(status: Status, activeTaskCount: number | null = null): FreefallControlSnapshot {
  const online = status === "connected" || status === "offline" || status === "multi-client-conflict";
  return {
    status, brainOnline: online ? true : status === "unreachable" ? false : null,
    clientConnected: status === "connected" ? true : status === "offline" || status === "unreachable" ? false : null,
    activeTaskCount, multiClientConflict: status === "multi-client-conflict", portConflict: status === "port-conflict",
    brainPort: null, brainPid: null, process: null,
    appPid: null, appStartedAt: null, brainStartedAt: null, requestedPort: null, listeningPort: null,
    mcpPort: null, mcpPortMatches: null, appProcessRunning: null, brainProcessRunning: null,
    controlSocketFound: false, conflict: status === "multi-client-conflict" || status === "port-conflict",
    dryRunSuspected: status === "offline" || status === "unreachable", sessionIdentity: null,
  };
}

export function parseControlReply(line: string): FreefallControlSnapshot {
  if (Buffer.byteLength(line) > maxBytes) return snapshot("unknown");
  try {
    const reply = JSON.parse(line);
    if (!reply || typeof reply !== "object" || Object.keys(reply).length !== 1) return snapshot("unknown");
    if (reply.offline === true) return snapshot("offline");
    if (reply.error === "connect only one app for MCP control") return snapshot("multi-client-conflict");
    if (reply.error === "unknown task: not started in this app session") return snapshot("connected");
    if (Array.isArray(reply.value)) {
      let active = 0;
      for (const task of reply.value) {
        if (task?.state === "active" || task?.state === "queued") ++active;
        else if (task?.state !== "done" && task?.state !== "stopped") return snapshot("unknown");
      }
      return snapshot("connected", active);
    }
  } catch { /* Never include a remote reply in diagnostics. */ }
  return snapshot("unknown");
}

function validProcess(p: AppProcess) {
  return Number.isSafeInteger(p.pid) && p.pid > 0;
}

function startedAt(p?: AppProcess) {
  return p?.startedAt && Number.isFinite(p.startedAt) && p.startedAt > 0 ? p.startedAt : null;
}

function inPortRange(requested: number, actual: number) {
  return actual >= requested && actual <= requested + 10;
}

export async function probeFreefallControl(deps: FreefallControlProbeDependencies = {}): Promise<FreefallControlSnapshot> {
  const home = deps.home ?? homedir();
  const [processes, apps, url, sockets] = await Promise.all([
    (deps.readProcesses ?? readProcesses)().catch(() => null),
    (deps.readAppProcesses ?? (() => readProcessRows("app")))().catch(() => null),
    (deps.readBrainURL ?? readBrainURL)().catch(() => null),
    (deps.listSockets ?? listSockets)(home).catch(() => []),
  ]);
  const app = apps?.length === 1 && validProcess(apps[0]) ? apps[0] : undefined;
  const p = processes?.length === 1 && validProcess(processes[0]) ? processes[0] : undefined;
  const brain = p && portNumber(p.port) ? {
    pid: p.pid, port: p.port, startedAt: startedAt(p), provider: publicModelSpec(p.provider),
    appProvider: publicModelSpec(p.appProvider), decider: publicModelSpec(p.decider),
  } : null;
  const local = localBrainURL(url);
  const preferred = local ? portNumber(new URL(local).port || (local.startsWith("wss:") ? 443 : 80)) : null;
  const env = deps.envPort === undefined ? process.env.FREEFALL_PORT : deps.envPort;
  const configured = portNumber(env);
  const mcpPort = env == null ? fallbackPort : configured;
  const requestedPort = portNumber(p?.requestedPort) ?? preferred ?? brain?.port ?? configured ?? fallbackPort;
  const port = brain?.port ?? configured ?? requestedPort;
  const evidence = {
    appPid: app?.pid ?? null, appStartedAt: startedAt(app), appProcessRunning: apps && apps.length > 0,
    brainPid: brain?.pid ?? null, brainStartedAt: startedAt(brain ?? undefined), process: brain,
    brainProcessRunning: processes && processes.length > 0,
    requestedPort, mcpPort, mcpPortMatches: mcpPort === null || (brain && brain.port !== mcpPort) ? false : null,
  };
  const conflict = { ...snapshot("port-conflict"), ...evidence, dryRunSuspected: deps.dryRun === true };
  // BrainProcess may advance the requested port. An explicit MCP route must still match exactly.
  if ((apps?.length && !app) || (processes?.length && !brain) || (url?.trim() && !local) ||
      !mcpPort || (configured && configured !== port) || !inPortRange(requestedPort, port) ||
      (preferred && preferred !== requestedPort && preferred !== port)) {
    // Preserve file evidence without sending a request to a conflicting route.
    const files = sockets.slice(0, 32).filter(path => portNumber(socketName.exec(path)?.[1]));
    const found = deps.query ? files.length > 0 :
      (await Promise.all(files.map(path => ownedSocket(path).catch(() => false)))).some(Boolean);
    return { ...conflict, controlSocketFound: found };
  }

  const candidates = new Set([join(home, ".freefall", `control-${port}.sock`), ...sockets]);
  if (candidates.size > 32) return { ...snapshot("unknown"), ...evidence };
  let controlSocketFound = !!deps.query && sockets.some(path => portNumber(socketName.exec(path)?.[1]));
  const replies = await Promise.all([...candidates].map(async path => {
    const candidatePort = portNumber(socketName.exec(path)?.[1]);
    if (!candidatePort) return null;
    try {
      if (!deps.query) {
        if (!await ownedSocket(path)) throw new Error("invalid socket");
        controlSocketFound = true;
      }
      const reply = deps.query ? parseControlReply(await deps.query(path)) : await queryControlSocket(path);
      controlSocketFound = true;
      return { ...reply, brainPort: candidatePort };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ECONNREFUSED") controlSocketFound = true;
      return code === "ENOENT" || code === "ECONNREFUSED" ? null : { ...snapshot("unknown"), brainPort: candidatePort };
    }
  }));
  const live = replies.filter(r => r !== null);
  const reply = live[0] ?? snapshot("unreachable");
  const listeningPort = reply.brainOnline ? reply.brainPort : null;
  const mcpPortMatches = listeningPort === null ? null : listeningPort === mcpPort;
  if (live.length > 1 || (reply.brainPort !== null && ((brain && brain.port !== reply.brainPort) ||
      (configured && configured !== reply.brainPort) || (preferred && !inPortRange(requestedPort, reply.brainPort))))) {
    return { ...conflict, controlSocketFound, multiClientConflict: live.some(r => r.multiClientConflict),
      mcpPortMatches: live.length === 1 ? mcpPortMatches : null };
  }
  return { ...reply, ...evidence, controlSocketFound, listeningPort, mcpPortMatches,
    dryRunSuspected: deps.dryRun === true || reply.dryRunSuspected === true, brainPort: reply.brainPort ?? port };
}
