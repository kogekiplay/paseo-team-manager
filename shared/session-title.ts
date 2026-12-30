import { z } from "zod";
import { extractSessionTitlePrefix, resolveEffectiveTeamConfig, resolveWorkspaceOverride } from "./policy.ts";
import { METADATA_KEYS, type TeamSettingsValues } from "./settings.ts";

export const MAX_SESSION_TITLE_CHARS = 200;
export const ManagedSessionTitleSchema = z.object({
  version: z.literal(1),
  agentId: z.string().trim().min(1).max(128),
  managedTitle: z.string().max(MAX_SESSION_TITLE_CHARS).nullable(),
  updatedAt: z.string().trim().min(1).max(64),
  disabled: z.boolean().optional(),
  origin: z.enum(["session", "global"]).optional(),
});
export const SessionTitleManagementStatusSchema = z.enum(["disabled", "active", "paused_external"]);
export type ManagedSessionTitle = z.infer<typeof ManagedSessionTitleSchema>;
export type SessionTitleManagementStatus = z.infer<typeof SessionTitleManagementStatusSchema>;

type Metadata = Readonly<Record<string, unknown>> | null | undefined;

// An explicit workspace opt-out also applies to sessions with teamEnabled: true.
export function isSessionTitleTeamEnabled(
  scope: Omit<Parameters<typeof resolveEffectiveTeamConfig>[0], "settings" | "homeDir">,
  settings: TeamSettingsValues,
  homeDir: string,
) {
  const context = { ...scope, settings, homeDir };
  return resolveWorkspaceOverride(settings, context)?.enabled !== false && resolveEffectiveTeamConfig(context).enabled;
}

export function normalizeStoredSessionTitle(title: unknown): string | null {
  return typeof title === "string" ? title.trim() || null : null;
}

export function parseManagedSessionTitle(metadata: Metadata, expectedAgentId: string): ManagedSessionTitle | null {
  const parsed = ManagedSessionTitleSchema.safeParse(metadata?.[METADATA_KEYS.managedTitle]);
  return parsed.success && parsed.data.agentId === expectedAgentId ? parsed.data : null;
}

export function resolveSessionTitleManagementState(
  title: unknown, metadata: Metadata, agentId: string, options?: { allowByDefault?: boolean },
): { status: SessionTitleManagementStatus; managedTitle: string | null; currentTitle: string | null } {
  const managed = parseManagedSessionTitle(metadata, agentId);
  const allowByDefault = options?.allowByDefault === true;
  const currentTitle = normalizeStoredSessionTitle(title);
  if (managed?.disabled) return { status: "disabled", managedTitle: null, currentTitle };
  if (!managed) return { status: allowByDefault ? "active" : "disabled", managedTitle: null, currentTitle };
  const managedTitle = normalizeStoredSessionTitle(managed.managedTitle);
  if (managed.origin === "global" && !allowByDefault) return { status: "disabled", managedTitle, currentTitle };
  const status = currentTitle === managedTitle ? "active" : "paused_external";
  return { status, managedTitle, currentTitle };
}

export function sanitizeCommanderSessionTitle(rawTitle: unknown) {
  const fail = (reason: string, message: string) => ({ ok: false as const, reason, message });
  if (typeof rawTitle !== "string") return fail("invalid-title", "会话标题必须是字符串。");
  const singleLine = rawTitle.replace(/[\r\n\t]/g, " ");
  // Check before trim/whitespace folding, which would discard BOM, VT and FF.
  if (/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/.test(singleLine)) {
    return fail("invalid-characters", "会话标题不能包含控制字符或不可见格式字符。");
  }
  const title = singleLine.trim().replace(/\s+/g, " ");
  if (!title) return fail("empty-title", "会话标题不能为空。");
  if (title.length > MAX_SESSION_TITLE_CHARS) return fail("title-too-long", "会话标题不能超过 200 个字符。");
  if (extractSessionTitlePrefix(title)) return fail("role-prefix", "指挥会话标题不能带角色前缀。");
  return { ok: true as const, title };
}
