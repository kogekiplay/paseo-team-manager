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

export interface BrainProcess {
  pid: number;
  port: number;
  provider: string | null;
  appProvider: string | null;
  decider: string | null;
}

export interface FreefallControlProbeDependencies {
  readProcesses?: () => Promise<BrainProcess[]>;
  readBrainURL?: () => Promise<string | null>;
  envPort?: string | null;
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

// Filter argv in a child pipe. Never buffer ps output or read the process environment.
async function readProcesses(): Promise<BrainProcess[]> {
  const pids = (await exec("/usr/bin/pgrep", ["-u", String(process.getuid!()), "-f",
    "(^|[[:space:]])freefall[.]cli[[:space:]]+serve([[:space:]]|$)"], { timeout })).stdout.trim().split(/\s+/);
  if (!pids.length || pids.some(pid => !/^\d+$/.test(pid))) return [];
  const ps = spawn("/bin/ps", ["-ww", "-p", pids.join(","), "-o", "pid=,command="],
    { timeout, stdio: ["ignore", "pipe", "ignore"] });
  const filter = spawn("/usr/bin/awk", [`
    {
      start=0
      for(i=2;i<NF;i++) if ($i=="freefall.cli" && $(i+1)=="serve") {start=i+2; break}
      if (!start) next
      printf "%s", $1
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
  for await (const chunk of filter.stdout) output += chunk;
  return output.trim().split("\n").flatMap(line => {
    const [pid, ...fields] = line.split(" ");
    const flags = Object.fromEntries(fields.map(field => field.split("=")));
    const port = portNumber(flags["--port"] ?? fallbackPort);
    return port && +pid > 0 ? [{
      port, pid: +pid, provider: publicModelSpec(flags["--provider"]),
      appProvider: publicModelSpec(flags["--app-provider"]), decider: publicModelSpec(flags["--decider"]),
    }] : [];
  });
}

async function readBrainURL() {
  return (await exec("/usr/bin/defaults", ["read", "ai.freefall.app", "brainURL"],
    { timeout, maxBuffer: 1024 })).stdout.trim();
}

const socketName = /(?:^|\/)control-(\d{1,5})\.sock$/;
async function listSockets(home: string) {
  const paths: string[] = [];
  for (const dir of new Set([join(home, ".freefall"), tmpdir(), join(tmpdir(), ".freefall")])) {
    const names = await readdir(dir).catch(() => []);
    for (const name of names.filter(n => socketName.test(n))) paths.push(join(dir, name));
  }
  return paths;
}

async function queryOwnedSocket(path: string) {
  const info = await lstat(path);
  if (!info.isSocket() || info.uid !== process.getuid?.()) throw new Error("invalid socket");
  return queryControlSocket(path);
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

export async function probeFreefallControl(deps: FreefallControlProbeDependencies = {}): Promise<FreefallControlSnapshot> {
  const home = deps.home ?? homedir();
  const [processes, url, sockets] = await Promise.all([
    (deps.readProcesses ?? readProcesses)().catch(() => []),
    (deps.readBrainURL ?? readBrainURL)().catch(() => null),
    (deps.listSockets ?? listSockets)(home).catch(() => []),
  ]);
  const local = localBrainURL(url);
  const ports = new Set([
    ...processes.map(p => portNumber(p.port)),
    local ? portNumber(new URL(local).port || (local.startsWith("wss:") ? 443 : 80)) : null,
    portNumber(deps.envPort === undefined ? process.env.FREEFALL_PORT : deps.envPort),
  ].filter((p): p is number => p !== null));
  if (ports.size > 1 || processes.length > 1 || (url?.trim() && !local)) return snapshot("port-conflict");
  const preferred = [...ports][0];
  const port = preferred ?? fallbackPort;
  const candidates = new Set([join(home, ".freefall", `control-${port}.sock`), ...sockets]);
  if (candidates.size > 32) return snapshot("unknown");
  const replies = await Promise.all([...candidates].map(async path => {
    const candidatePort = portNumber(socketName.exec(path)?.[1]);
    if (!candidatePort) return null;
    try {
      const reply = deps.query ? parseControlReply(await deps.query(path)) : await queryOwnedSocket(path);
      return { ...reply, brainPort: candidatePort };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return code === "ENOENT" || code === "ECONNREFUSED" ? null : { ...snapshot("unknown"), brainPort: candidatePort };
    }
  }));
  const live = replies.filter(r => r !== null);
  if (live.length > 1 || (live.length && preferred && preferred !== live[0].brainPort)) {
    return { ...snapshot("port-conflict"), multiClientConflict: live.some(r => r.multiClientConflict) };
  }
  const p = processes[0];
  const brain = p ? { pid: p.pid, port: p.port, provider: publicModelSpec(p.provider),
    appProvider: publicModelSpec(p.appProvider), decider: publicModelSpec(p.decider) } : null;
  return { ...(live[0] ?? snapshot("unreachable")), brainPort: live[0]?.brainPort ?? port,
    brainPid: brain?.pid ?? null, process: brain };
}
