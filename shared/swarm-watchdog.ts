import { z } from "zod";
import { isActiveSwarmClaim, type SwarmClaim, type SwarmTask } from "./swarm-board.ts";
import {
  indexSwarmBindingEvidence, resolveSwarmReservationDeadline, type SwarmLiveAgent, type SwarmReservation,
} from "./swarm-capacity.ts";
import type { SwarmFileClaim } from "./swarm-claims.ts";
import { MAX_SWARM_SLOT_AUTO_RETRIES, SwarmTaskSettlementSchema } from "./swarm-mode.ts";
import type { SwarmWorkerPool } from "./swarm-worker-pool.ts";

export const SWARM_WATCHDOG_THRESHOLDS_MS = {
  unboundReservationMs: 90_000,
  claimedNoStartMs: 180_000,
  staleProgressWarnMs: 480_000,
  stalledErrorMs: 1_200_000,
} as const;

export const SwarmWarningKindSchema = z.enum([
  "reservation_timeout", "claimed_not_started", "progress_stale", "suspected_stall",
  "agent_exited_unsubmitted", "awaiting_permission", "awaiting_desktop_lock", "awaiting_dependency",
  "capacity_oversubscribed", "depth_overflow", "snapshot_corrupt",
]);
export type SwarmWarningKind = z.infer<typeof SwarmWarningKindSchema>;
export const SwarmWarningSeveritySchema = z.enum(["info", "warn", "error"]);
export type SwarmWarningSeverity = z.infer<typeof SwarmWarningSeveritySchema>;
export const SwarmBottleneckReasonSchema = z.enum([
  "none", "insufficient_tasks", "dependency_wait", "capacity_limit", "provider_scope",
  "permission_wait", "desktop_lock", "snapshot_corrupt", "draining",
]);
export type SwarmBottleneckReason = z.infer<typeof SwarmBottleneckReasonSchema>;

const severityByKind: Record<SwarmWarningKind, SwarmWarningSeverity> = {
  reservation_timeout: "warn",
  claimed_not_started: "warn",
  progress_stale: "warn",
  suspected_stall: "error",
  agent_exited_unsubmitted: "error",
  awaiting_permission: "info",
  awaiting_desktop_lock: "info",
  awaiting_dependency: "info",
  capacity_oversubscribed: "warn",
  depth_overflow: "error",
  snapshot_corrupt: "error",
};
const nonnegativeInt = z.int().nonnegative();
const identifierPattern = /^[\p{L}\p{N}_.:@/-]+$/u;
const identifier = z.string()
  .superRefine((value, ctx) => {
    if (!identifierPattern.test(value)) {
      ctx.addIssue({ origin: "string", code: "invalid_format", format: "regex", pattern: identifierPattern.toString(), input: value });
    }
  })
  .refine(value => !/\b(?:sk-|AIza|gh[pousr]_|xoxb-|AKIA)[\w-]+|(?:authorization|api[_-]?key|password|secret|token):/i.test(value));
const referenceId = identifier.max(256);
export const SwarmWatchdogWarningSchema = z.strictObject({
  id: identifier.max(320),
  kind: SwarmWarningKindSchema,
  severity: SwarmWarningSeveritySchema,
  taskId: referenceId.optional(),
  agentId: referenceId.optional(),
  dispatchId: referenceId.optional(),
  claimId: referenceId.optional(),
  workerId: referenceId.optional(),
  workerEpoch: z.int().positive().optional(),
  slotId: referenceId.optional(),
  sinceMs: nonnegativeInt,
  elapsedMs: nonnegativeInt,
  detailCode: z.enum([...SwarmWarningKindSchema.options, "waiting_on_agent", "task_blocked"]),
}).refine(item => item.severity === severityByKind[item.kind]);
export type SwarmWatchdogWarning = z.infer<typeof SwarmWatchdogWarningSchema>;

function warningCounts(warnings: readonly SwarmWatchdogWarning[]) {
  let warningCount = 0;
  let errorCount = 0;
  for (const { severity } of warnings) {
    if (severity === "warn") warningCount++;
    if (severity === "error") errorCount++;
  }
  return { warningCount, errorCount };
}

// Keep individual alerts even when enough other seats can still settle the task.
const taskRisk = z.strictObject({
  taskId: referenceId, settlement: SwarmTaskSettlementSchema, required: z.int().positive(),
  submitted: nonnegativeInt, healthy: nonnegativeInt, vacant: nonnegativeInt, replaceable: nonnegativeInt, atRisk: z.boolean(),
}).refine(risk => risk.atRisk === (risk.submitted + risk.healthy + risk.vacant + risk.replaceable < risk.required));

export const SwarmWatchdogSummarySchema = z.strictObject({
  evaluatedAtMs: nonnegativeInt,
  warnings: z.array(SwarmWatchdogWarningSchema),
  taskRisks: z.array(taskRisk).optional(),
  warningCount: nonnegativeInt,
  errorCount: nonnegativeInt,
  nextDeadlineMs: nonnegativeInt.nullable(),
  bottleneckReason: SwarmBottleneckReasonSchema,
  recommendedAction: z.enum([
    "none", "dispatch_ready", "resolve_permission", "inspect_stall", "reconcile_reservations", "recover_snapshot",
  ]),
}).refine(summary => {
  const counts = warningCounts(summary.warnings);
  return summary.warningCount === counts.warningCount && summary.errorCount === counts.errorCount
    && (summary.nextDeadlineMs === null || summary.nextDeadlineMs > summary.evaluatedAtMs)
    && summary.warnings.every(item => item.elapsedMs === summary.evaluatedAtMs - item.sinceMs);
});
export type SwarmWatchdogSummary = z.infer<typeof SwarmWatchdogSummarySchema>;

export interface SwarmWatchdogTask extends Readonly<Pick<SwarmTask,
  "claimMode" | "slots" | "participations" | "settlement" | "quorum" | "approvalState" | "cancelRequested">> {
  readonly taskId: string;
  readonly attempt?: number;
  readonly status: "pending" | "claimed" | "in_progress" | "blocked" | "done" | "failed";
  readonly ownerAgentId?: string | null;
  readonly updatedAtMs: number;
  readonly claimedAtMs?: number | null;
  readonly lastProgressAtMs?: number | null;
  readonly dependsOn?: readonly string[];
  readonly waitingOn?: readonly string[];
  readonly needsContractReview?: boolean;
  readonly blocker?: string | null;
  readonly awaitingRedispatch?: boolean;
  readonly dropped?: boolean;
}

export interface SwarmWatchdogReservation extends Readonly<Partial<Omit<SwarmReservation, "boundAgentId">>> {
  readonly dispatchId: string;
  readonly taskId: string;
  readonly createdAtMs: number;
  readonly boundAgentId?: string | null;
}

export interface SwarmWatchdogAgent extends SwarmLiveAgent {
  readonly agentId: string;
  readonly status: string;
  readonly updatedAtMs: number;
  readonly waitingOn?: boolean;
  readonly pendingWakeup?: boolean;
  readonly pendingPermissionsCount?: number;
}

const exitedStatuses = new Set(["closed", "archived", "error", "errored", "missing"]);

const thresholdSchema = z.strictObject({
  unboundReservationMs: nonnegativeInt.default(SWARM_WATCHDOG_THRESHOLDS_MS.unboundReservationMs),
  claimedNoStartMs: nonnegativeInt.default(SWARM_WATCHDOG_THRESHOLDS_MS.claimedNoStartMs),
  staleProgressWarnMs: nonnegativeInt.default(SWARM_WATCHDOG_THRESHOLDS_MS.staleProgressWarnMs),
  stalledErrorMs: nonnegativeInt.default(SWARM_WATCHDOG_THRESHOLDS_MS.stalledErrorMs),
});

export interface SwarmWatchdogInput {
  readonly nowMs: number;
  readonly tasks: readonly SwarmWatchdogTask[];
  readonly claims?: readonly SwarmClaim[];
  readonly fileClaims?: readonly SwarmFileClaim[];
  readonly workerPool?: SwarmWorkerPool;
  readonly reservations: readonly SwarmWatchdogReservation[];
  readonly agents: readonly SwarmWatchdogAgent[];
  readonly liveAgentsById?: ReadonlyMap<string, SwarmLiveAgent>;
  readonly capacity: {
    readonly totalCap?: number | null;
    readonly totalAvailableSlots: number;
    readonly overSubscribedBy: number;
    readonly capacityKnown?: boolean;
    readonly byRole?: Readonly<Record<string, { readonly available: number }>>;
  };
  readonly desktopLockAgentIds?: ReadonlySet<string> | readonly string[];
  readonly pausedAgentIds?: ReadonlySet<string> | readonly string[];
  readonly heldAgentIds?: ReadonlySet<string> | readonly string[];
  readonly depthOverflowAgentIds?: ReadonlySet<string> | readonly string[];
  readonly snapshotCorrupt?: boolean;
  readonly draining?: boolean;
  readonly completed?: boolean;
  readonly providerScopeLimited?: boolean;
  readonly thresholds?: Readonly<z.input<typeof thresholdSchema>>;
}

function availableSlots(capacity: SwarmWatchdogInput["capacity"]): number {
  if (capacity.capacityKnown === false || capacity.overSubscribedBy > 0) return 0;
  // Without a shared cap the capacity ledger reports zero global slots and per-role availability.
  if (capacity.totalCap === null && capacity.byRole) {
    return Object.values(capacity.byRole).reduce((total, role) => total + role.available, 0);
  }
  return capacity.totalAvailableSlots;
}

function bottleneck(
  input: SwarmWatchdogInput, kinds: ReadonlySet<SwarmWarningKind>, readyCount: number, slots: number,
): SwarmBottleneckReason {
  if (input.snapshotCorrupt) return "snapshot_corrupt";
  if (input.completed) return "none";
  if (input.draining) return "draining";
  if (kinds.has("awaiting_permission")) return "permission_wait";
  if (kinds.has("awaiting_desktop_lock")) return "desktop_lock";
  if (input.providerScopeLimited) return "provider_scope";
  if (slots <= 0) return "capacity_limit";
  if (kinds.has("awaiting_dependency")) return "dependency_wait";
  return readyCount < slots ? "insufficient_tasks" : "none";
}

function recommend(
  input: SwarmWatchdogInput, kinds: ReadonlySet<SwarmWarningKind>, canDispatch: boolean,
): SwarmWatchdogSummary["recommendedAction"] {
  if (input.snapshotCorrupt) return "recover_snapshot";
  if (kinds.has("awaiting_permission")) return "resolve_permission";
  if (kinds.has("agent_exited_unsubmitted") || kinds.has("suspected_stall") || kinds.has("depth_overflow")) {
    return "inspect_stall";
  }
  if (kinds.has("reservation_timeout") || kinds.has("capacity_oversubscribed")) return "reconcile_reservations";
  if (kinds.has("claimed_not_started") || kinds.has("progress_stale")) return "inspect_stall";
  return canDispatch && !input.draining && !input.providerScopeLimited ? "dispatch_ready" : "none";
}

// Keep identifiers and closed codes only. Blocker text and host diagnostics never cross this boundary.
function safeId(value?: string | null): string | undefined {
  return value && referenceId.safeParse(value).success ? value : undefined;
}

// A pending task has no board owner until claim. Keep the last binding through
// exit reconciliation, but never carry it into a newer dispatch or attempt.
function pendingReservations(tasks: readonly SwarmWatchdogTask[], reservations: readonly SwarmWatchdogReservation[]) {
  const pending = new Map(tasks.filter(task => task.status === "pending").map(task => [task.taskId, task]));
  const latest = new Map<string, SwarmWatchdogReservation>();
  for (const ticket of reservations) {
    const task = pending.get(ticket.taskId);
    if (!task || (task.attempt != null && task.attempt !== (ticket.taskAttempt ?? 1))) continue;
    const prior = latest.get(ticket.taskId);
    if (!prior || prior.createdAtMs < ticket.createdAtMs ||
        (prior.createdAtMs === ticket.createdAtMs && (prior.status === "expired" || prior.status === "released"))) {
      latest.set(ticket.taskId, ticket);
    }
  }
  // A retired retry still supersedes an older exit or timeout.
  for (const [taskId, ticket] of latest) {
    const released = ticket.status === "released" && !(ticket.releaseReason === "ended" && ticket.boundAgentId);
    if (released || (ticket.status === "expired" && ticket.releaseReason !== "timeout")) latest.delete(taskId);
  }
  return latest;
}

export function evaluateSwarmWatchdog(input: SwarmWatchdogInput): SwarmWatchdogSummary {
  const { nowMs, tasks, reservations, agents, capacity } = input;
  nonnegativeInt.parse(nowMs);
  const thresholds = input.thresholds ? thresholdSchema.parse(input.thresholds) : SWARM_WATCHDOG_THRESHOLDS_MS;
  const warnings: SwarmWatchdogWarning[] = [];
  const taskRisks: z.infer<typeof taskRisk>[] = [];
  const kinds = new Set<SwarmWarningKind>();
  let nextDeadlineMs: number | null = null;
  let readyCount = 0;

  function due(sinceMs: number, delayMs: number): boolean {
    const deadline = nonnegativeInt.parse(sinceMs + delayMs);
    if (deadline <= nowMs) return true;
    if (nextDeadlineMs === null || deadline < nextDeadlineMs) nextDeadlineMs = deadline;
    return false;
  }

  function add(
    kind: SwarmWarningKind, sinceMs: number,
    refs: { taskId?: string; agentId?: string | null; dispatchId?: string; workerId?: string; claim?: SwarmClaim } = {},
    detailCode: SwarmWatchdogWarning["detailCode"] = kind,
  ) {
    const taskId = safeId(refs.taskId);
    const agentId = safeId(refs.agentId);
    const dispatchId = safeId(refs.dispatchId);
    const claimId = safeId(refs.claim?.claimId);
    const workerId = safeId(refs.claim?.workerId ?? refs.workerId);
    const workerEpoch = refs.claim?.workerEpoch;
    const slotId = safeId(refs.claim?.slotId);
    const subject = claimId ? claimId + ":" + workerEpoch : workerId ?? dispatchId ?? taskId ?? agentId;
    const since = Math.min(nowMs, nonnegativeInt.parse(sinceMs));
    kinds.add(kind);
    warnings.push({
      id: subject ? `${kind}:${subject}` : kind,
      kind, severity: severityByKind[kind], detailCode,
      ...(taskId && { taskId }), ...(agentId && { agentId }), ...(dispatchId && { dispatchId }),
      ...(claimId && { claimId }), ...(workerId && { workerId }), ...(workerEpoch && { workerEpoch }), ...(slotId && { slotId }),
      sinceMs: since, elapsedMs: nowMs - since,
    });
  }

  const inactive = input.draining || input.completed;
  if (!inactive && input.workerPool) {
    // Provisioning and opening share one startup clock, even if a lease predates the agent.
    const starts = new Map<string, number>();
    for (const lease of input.workerPool.leases) {
      if (lease.status === "active") starts.set(lease.workerId, lease.createdAtMs);
    }
    for (const worker of input.workerPool.workers) {
      if (worker.state === "provisioning" || worker.state === "opening") {
        starts.set(worker.workerId, Math.min(starts.get(worker.workerId) ?? Infinity, worker.createdAtMs));
      } else starts.delete(worker.workerId);
    }
    for (const [workerId, since] of starts) {
      if (due(since, thresholds.unboundReservationMs)) add("reservation_timeout", since, { workerId });
    }
  }
  const active = inactive ? [] : tasks.filter(task =>
    task.status !== "done" && task.status !== "failed" && !task.dropped && !task.awaitingRedispatch &&
    (!task.approvalState || task.approvalState === "approved"));
  const completed = new Set(tasks.filter(task => task.status === "done").map(task => task.taskId));
  const waiting = new Set(active.filter(task =>
    task.waitingOn?.length || task.dependsOn?.some(id => !completed.has(id))).map(task => task.taskId));
  const pending = pendingReservations(active.filter(task => !task.claimMode), reservations);
  const evidence = indexSwarmBindingEvidence(input.liveAgentsById);
  for (const task of active) {
    const reservation = pending.get(task.taskId);
    if (!reservation || task.ownerAgentId || reservation.boundAgentId || reservation.status === "bound" ||
        waiting.has(task.taskId) || task.needsContractReview || task.blocker) continue;
    const { taskId, createdAtMs, expiresAtMs, dispatchId, status } = reservation;
    const { expiry, observedAgentId, expired } = resolveSwarmReservationDeadline({
      ...reservation, status: status ?? "reserved", boundAgentId: undefined,
      expiresAtMs: expiresAtMs ?? createdAtMs + thresholds.unboundReservationMs,
    }, nowMs, evidence);
    if (status === "expired" || expired) {
      add("reservation_timeout", createdAtMs, { taskId, dispatchId });
      pending.delete(taskId);
    } else if (!observedAgentId) due(createdAtMs, expiry - createdAtMs);
  }

  const agentsById = new Map(agents.map(agent => [agent.agentId, agent]));
  const desktopLocks = new Set(input.desktopLockAgentIds);
  const quiet = new Set([...(input.pausedAgentIds ?? []), ...(input.heldAgentIds ?? [])]);
  for (const worker of input.workerPool?.workers ?? []) {
    if (worker.state === "paused" && worker.agentId) quiet.add(worker.agentId);
  }
  function assess(task: SwarmWatchdogTask, claim?: SwarmClaim) {
    const { taskId } = task;
    const status = claim?.status ?? task.status;
    const updatedAtMs = claim ? claim.lastProgressAtMs ?? claim.claimedAtMs : task.updatedAtMs;
    const binding = claim ? undefined : pending.get(taskId);
    const agentId = claim?.agentId ?? task.ownerAgentId ?? binding?.boundAgentId;
    if (agentId && quiet.has(agentId)) return "paused";
    const agent = agentId ? agentsById.get(agentId) : undefined;
    const refs = { taskId, agentId, claim };

    const permission = (agent?.pendingPermissionsCount ?? 0) > 0;
    const locked = !!agentId && desktopLocks.has(agentId);
    const blocked = status === "blocked" || !!(claim ?? task).blocker || task.needsContractReview;
    // The parent's waitingOn is the union of all seats. Only explicit task dependencies are shared.
    const waitingHere = claim ? claim.waitingOn?.length || task.dependsOn?.some(id => !completed.has(id)) : waiting.has(taskId);

    // Idle owners, including queued wakeups, remain live and keep their task progress clock.
    const bound = binding?.boundAgentId && binding.boundAgentId === agentId;
    const retired = bound && (binding.status === "released" || binding.status === "expired");
    if (agentId && (status !== "pending" || bound) && (retired || !agent || exitedStatuses.has(agent.status))) {
      const since = retired ? binding.updatedAtMs : agent?.updatedAtMs;
      add("agent_exited_unsubmitted", since ?? binding?.updatedAtMs ?? updatedAtMs, {
        ...refs, dispatchId: bound ? binding.dispatchId : undefined,
      });
      return "exited";
    }

    const count = warnings.length;
    if (agent && permission) {
      add("awaiting_permission", agent.updatedAtMs, refs);
    } else if (locked) {
      add("awaiting_desktop_lock", agent?.updatedAtMs ?? updatedAtMs, refs);
    } else if (agent?.waitingOn) {
      add("awaiting_dependency", agent.updatedAtMs, refs, "waiting_on_agent");
    } else if (blocked) {
      add("awaiting_dependency", updatedAtMs, refs, "task_blocked");
    } else if (waitingHere) {
      add("awaiting_dependency", updatedAtMs, refs);
    } else if (status === "pending") {
      if (!binding && !agentId && !task.cancelRequested) readyCount++;
    } else if (status === "claimed" && (claim ?? task).lastProgressAtMs == null) {
      const since = (claim ?? task).claimedAtMs ?? updatedAtMs;
      if (due(since, thresholds.claimedNoStartMs)) add("claimed_not_started", since, refs);
    } else if (status === "in_progress") {
      // Agent activity alone is not task progress. Escalation replaces the stale warning.
      const since = (claim ?? task).lastProgressAtMs ?? updatedAtMs;
      if (due(since, thresholds.stalledErrorMs)) add("suspected_stall", since, refs);
      else if (due(since, thresholds.staleProgressWarnMs)) add("progress_stale", since, refs);
    }
    return warnings.length === count ? "healthy" : "waiting";
  }

  const byTask = new Map<string, SwarmClaim[]>();
  for (const claim of input.claims ?? []) {
    if (!isActiveSwarmClaim(claim)) continue;
    const group = byTask.get(claim.taskId) ?? [];
    group.push(claim);
    byTask.set(claim.taskId, group);
  }
  for (const task of active) {
    const claims = byTask.get(task.taskId)?.filter(claim => claim.taskAttempt === (task.attempt ?? 1)) ?? [];
    if (!task.slots || !task.settlement) {
      const exclusive = claims.find(claim => claim.slotId === "exclusive" && claim.agentId === task.ownerAgentId
        && claim.slotAttempt === claim.taskAttempt);
      if (!task.claimMode || task.status === "pending" || exclusive || !input.claims) assess(task, exclusive);
      continue;
    }
    const { taskId, slots, settlement } = task;
    const required = settlement === "all" ? slots.length : task.quorum ?? 1;
    let submitted = 0;
    let healthy = 0;
    let vacant = 0;
    let replaceable = 0;
    for (const slot of slots) {
      if (!slot.claimId) {
        if (!task.cancelRequested) vacant++;
        continue;
      }
      const claim = claims.find(item => item.claimId === slot.claimId && item.slotId === slot.slotId
        && item.slotAttempt === slot.slotAttempt);
      if (claim) {
        const state = assess(task, claim);
        if (state === "healthy") healthy++;
        // An exited read-only seat can be reclaimed on retry. Held writes require reconciliation.
        if (state === "exited" && slot.retries < MAX_SWARM_SLOT_AUTO_RETRIES && !claim.writePaths.length &&
            !input.fileClaims?.some(file => file.taskId === taskId && file.ownerAgentId === claim.agentId &&
              (!file.claimId || file.claimId === claim.claimId))) replaceable++;
      } else if (task.participations?.some(item => item.claimId === slot.claimId && item.status === "submitted"
        && item.taskAttempt === (task.attempt ?? 1) && item.slotId === slot.slotId && item.slotAttempt === slot.slotAttempt)) {
        submitted++;
      }
    }
    if (!claims.length && (task.status === "blocked" || task.needsContractReview || waiting.has(taskId))) {
      add("awaiting_dependency", task.lastProgressAtMs ?? task.updatedAtMs, { taskId }, "task_blocked");
    }
    if (!task.needsContractReview && !task.dependsOn?.some(id => !completed.has(id)) && submitted < required) {
      readyCount += vacant;
    }
    if (safeId(taskId) && !task.cancelRequested) {
      taskRisks.push({
        taskId, settlement, required, submitted, healthy, vacant, replaceable,
        atRisk: submitted + healthy + vacant + replaceable < required,
      });
    }
  }

  if (!inactive) {
    if (capacity.overSubscribedBy > 0) add("capacity_oversubscribed", nowMs);
    for (const agentId of new Set(input.depthOverflowAgentIds)) {
      add("depth_overflow", nowMs, { agentId });
    }
  }
  if (input.snapshotCorrupt) add("snapshot_corrupt", nowMs);

  const slots = availableSlots(capacity);
  return {
    evaluatedAtMs: nowMs, warnings, ...warningCounts(warnings), ...(taskRisks.length && { taskRisks }),
    nextDeadlineMs, bottleneckReason: bottleneck(input, kinds, readyCount, slots),
    recommendedAction: recommend(input, kinds, readyCount > 0 && slots > 0),
  };
}

/** Earliest future transition for this run, using the same waits and leases as the summary. */
export function nextSwarmWatchdogDeadlineMs(input: SwarmWatchdogInput): number | null {
  return evaluateSwarmWatchdog(input).nextDeadlineMs;
}
