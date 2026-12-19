import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { ManagedSessionTitleSchema } from "../shared/session-title.ts";
import { METADATA_KEYS } from "../shared/settings.ts";

export type SessionTitleCapability = { available: true } | { available: false; reason: string };
export interface SessionTitleWriter {
  probe(expectedServerId: string | null | undefined, signal?: AbortSignal): Promise<SessionTitleCapability>;
  rename(input: { agentId: string; title: string; expectedServerId: string; signal?: AbortSignal }):
    Promise<{ ok: true } | { ok: false; reason: string; message: string }>;
  clearCache(): void;
}

export function managedSessionTitlePatch(
  agentId: string, managedTitle: string | null, options?: { disabled?: boolean; origin?: "session" | "global" },
) {
  const parsed = ManagedSessionTitleSchema.safeParse({
    version: 1, agentId, managedTitle, updatedAt: new Date().toISOString(),
    ...(options?.disabled === true ? { disabled: true } : {}),
    ...(options?.origin !== undefined ? { origin: options.origin } : {}),
  });
  return parsed.success ? { [METADATA_KEYS.managedTitle]: parsed.data } : null;
}

export async function probeSessionTitleCapability(
  writer: SessionTitleWriter, readServerId: () => string | undefined, signal?: AbortSignal,
): Promise<SessionTitleCapability> {
  let serverId: string | undefined;
  try {
    serverId = readServerId();
  } catch {
    return { available: false, reason: "server-id-unavailable" };
  }
  if (typeof serverId !== "string" || !serverId.trim()) return { available: false, reason: "server-id-unavailable" };
  try {
    return await writer.probe(serverId, signal);
  } catch {
    return { available: false, reason: "cli-failed" };
  }
}

type Exec = (command: string, args: string[], options: { timeoutMs: number; signal?: AbortSignal }) =>
  Promise<{ stdout: string; stderr?: string }>;
interface WriterOptions {
  exec?: Exec;
  existsSync?: (path: string) => boolean;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
  now?: () => number;
}

// The 0.17.1 plugin SDK forwards "timeout" to execFile.
const runCli: Exec = (command, args, options) =>
  execCommand(command, args, { ...options, timeout: options.timeoutMs, shell: false });

function cliFailure(error: unknown, signal?: AbortSignal): string {
  const { code, name, killed } = (error ?? {}) as NodeJS.ErrnoException & { killed?: boolean };
  if (signal?.aborted || name === "AbortError" || code === "ABORT_ERR") return "aborted";
  if (code === "ENOENT" || code === "EACCES" || code === "EPERM") return "cli-unavailable";
  if (killed || name === "TimeoutError" || code === "ETIMEDOUT") return "cli-timeout";
  if (error instanceof SyntaxError) return "invalid-response";
  return "cli-failed";
}

export function sessionTitleFailureMessage(reason: string): string {
  switch (reason) {
    case "server-id-unavailable": return "无法确认当前会话的宿主。";
    case "host-mismatch": return "本机 Paseo CLI 未连接到当前会话的宿主。";
    case "cli-unavailable": return "找不到可用的 Paseo CLI。";
    case "cli-timeout": return "Paseo CLI 执行超时，未自动重试。";
    case "invalid-response": return "无法解析 Paseo CLI 返回的宿主状态。";
    case "aborted": return "已取消会话标题操作。";
    default: return "Paseo CLI 执行失败，未自动重试。";
  }
}

export function createPaseoCliSessionTitleWriter({
  exec = runCli, existsSync: exists = existsSync, env = process.env, homeDir = homedir(), now = Date.now,
}: WriterOptions = {}): SessionTitleWriter {
  const cliPath = [
    env.PASEO_CLI_PATH?.trim(), join(homeDir, ".local", "bin", "paseo"), "/opt/homebrew/bin/paseo",
    "/usr/local/bin/paseo", "/Applications/Paseo.app/Contents/Resources/bin/paseo",
  ].find((path) => path && isAbsolute(path) && exists(path)) ?? "paseo";
  const getHome = () => env.PASEO_HOME?.trim() || join(homeDir, ".paseo");
  const cache = new Map<string, { result: SessionTitleCapability; expiresAt: number }>();
  const maxEntries = 32;

  async function checkHost(paseoHome: string, expectedServerId: string | null | undefined, signal?: AbortSignal): Promise<SessionTitleCapability> {
    if (typeof expectedServerId !== "string" || !expectedServerId.trim()) return { available: false, reason: "server-id-unavailable" };
    if (signal?.aborted) return { available: false, reason: "aborted" };
    const key = JSON.stringify([paseoHome, expectedServerId]);
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now()) return cached.result;
    let result: SessionTitleCapability;
    try {
      const { stdout } = await exec(cliPath, ["daemon", "status", "--home", paseoHome, "--json"], { timeoutMs: 5000, signal });
      const data = JSON.parse(stdout);
      result = data?.serverId === expectedServerId && (data.localDaemon === "running" || data.connectedDaemon === "reachable")
        ? { available: true } : { available: false, reason: "host-mismatch" };
    } catch (error) {
      result = { available: false, reason: cliFailure(error, signal) };
    }
    if (signal?.aborted || (!result.available && result.reason === "aborted")) return { available: false, reason: "aborted" };
    cache.delete(key);
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value!);
    cache.set(key, { result, expiresAt: now() + (result.available ? 60_000 : 15_000) });
    return result;
  }

  return {
    probe: (expectedServerId, signal) => checkHost(getHome(), expectedServerId, signal),
    clearCache: () => cache.clear(),
    async rename({ agentId, title, expectedServerId, signal }) {
      if (typeof agentId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/.test(agentId)) {
        return { ok: false, reason: "invalid-agent-id", message: "会话标识无效。" };
      }
      const fail = (reason: string) => ({ ok: false as const, reason, message: sessionTitleFailureMessage(reason) });
      const paseoHome = getHome();
      const capability = await checkHost(paseoHome, expectedServerId, signal);
      if (!capability.available) return fail(capability.reason);
      if (signal?.aborted) return fail("aborted");
      try {
        await exec(cliPath, ["agent", "update", "--home", paseoHome, "--name", title, "--json", agentId], { timeoutMs: 8000, signal });
        return { ok: true };
      } catch (error) {
        return fail(cliFailure(error, signal));
      }
    },
  };
}
