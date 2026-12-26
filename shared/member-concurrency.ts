import type { TeamMember } from "./settings.ts";

export const MAX_MEMBER_CONCURRENCY = 128;

export function getMemberMaxConcurrency({ maxConcurrency = 1 }: Pick<TeamMember, "maxConcurrency">): number {
  return Number.isFinite(maxConcurrency) ? Math.max(1, Math.min(MAX_MEMBER_CONCURRENCY, Math.trunc(maxConcurrency))) : 1;
}
