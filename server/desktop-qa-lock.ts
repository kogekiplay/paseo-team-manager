import { randomUUID } from "node:crypto";
import type { z } from "zod";
import {
  canActDesktopQa, canStopDesktopQaTask, createDesktopQaRunState, DesktopQaScenarioSchema, evaluateDesktopQaReport,
  nextDesktopQaPollDelayMs, transitionDesktopQa, validateDesktopQaPreflight, validateFreefallCapabilities,
  type DesktopQaIdentity, type DesktopQaObservedTasksSchema, type DesktopQaPreflightSchema, type DesktopQaReportSchema,
  type DesktopQaRetrySchema, type DesktopQaRunState, type DesktopQaSummary, type FreefallCapabilitiesSchema,
} from "../shared/freefall-qa.ts";

interface CoordinatorOptions {
  now?: () => number;
  ttlMs?: number;
  renewAfterMs?: number;
  livenessIntervalMs?: number;
  refreshTimeoutMs?: number;
  ticketTtlMs?: number;
}

interface Applicant {
  ownerAgentId: string;
  turnId: string | null;
  scenarioId: string;
  workspaceId: string | null;
  parentAgentId: string;
  refresh?: () => Promise<{ status: string; archivedAt?: string | null } | null>;
}
interface Ticket extends Applicant {
  touchedAt: number;
}
interface Holder {
  applicant: Applicant;
  state: DesktopQaRunState;
  expiresAt: number;
  startedAt?: number;
  initialFrameSeq?: number;
  preFrameSeq?: number;
}
type Preflight = z.infer<typeof DesktopQaPreflightSchema>;
type Report = z.infer<typeof DesktopQaReportSchema>;
type PrepareInput = DesktopQaIdentity & {
  scenario: unknown;
  capabilities: z.infer<typeof FreefallCapabilitiesSchema>;
  preflight: Preflight;
  retry?: z.infer<typeof DesktopQaRetrySchema>;
};

const denied = (reason: string) => ({ status: "blocked", reason } as const);

// One per host contribution. All changes to the holder and FIFO are synchronous.
export class DesktopQaCoordinator {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly renewAfterMs: number;
  private readonly livenessIntervalMs: number;
  private readonly refreshTimeoutMs: number;
  private readonly ticketTtlMs: number;
  private holder?: Holder;
  private queue: Ticket[] = [];
  private generation = 0;
  private timer?: ReturnType<typeof setInterval>;
  private checking?: number;
  private cancelRefresh?: () => void;
  private recovery?: "waiting-external" | "recovering";
  private disposed = false;
  private readonly turns = new Map<string, string | null>();
  // Keep spent permissions until turn end even if a caller releases and reacquires.
  private readonly spent = new Map<string, { turnId: string | null; scenarios: Set<string>; frozen: boolean }>();

  constructor(options: CoordinatorOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? 120_000;
    this.renewAfterMs = options.renewAfterMs ?? 30_000;
    this.livenessIntervalMs = options.livenessIntervalMs ?? 15_000;
    this.refreshTimeoutMs = options.refreshTimeoutMs ?? 1_000;
    this.ticketTtlMs = options.ticketTtlMs ?? 600_000;
  }

  private reconcile() {
    const now = this.now();
    if (this.holder && this.holder.expiresAt <= now) {
      this.recovery ??= "recovering";
      this.drop();
    }
    this.queue = this.queue.filter((ticket) => now - ticket.touchedAt < this.ticketTtlMs);
    if (!this.holder && this.queue.length) {
      const applicant = this.queue.shift()!;
      const { ownerAgentId, scenarioId, turnId } = applicant;
      this.holder = {
        applicant, expiresAt: now + this.ttlMs,
        state: createDesktopQaRunState({ ownerAgentId, scenarioId, turnId, generation: ++this.generation, leaseToken: randomUUID() }),
      };
    }
    if (this.holder && !this.timer) {
      this.timer = setInterval(() => { void this.checkLiveness(); }, this.livenessIntervalMs);
      this.timer.unref();
    } else if (!this.holder && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private drop(externalTaskStillRunning?: boolean) {
    this.cancelRefresh?.();
    this.cancelRefresh = undefined;
    if (externalTaskStillRunning) this.recovery = "waiting-external";
    else if (this.holder?.state.submissions &&
      (externalTaskStillRunning !== false || this.holder.state.phase === "submit-unknown")) {
      this.recovery ??= "recovering";
    }
    this.holder = undefined;
  }

  private held({ state, expiresAt }: Holder) {
    const { leaseToken, generation, scenarioId, turnId, phase, taskId, submissions } = state;
    return {
      status: "held", leaseToken, generation, scenarioId, turnId, expiresAt, renewAfterMs: this.renewAfterMs,
      phase, taskId, submissions, recovery: this.recovery ?? null,
    } as const;
  }

  private remember(state: DesktopQaRunState) {
    const { ownerAgentId, turnId, scenarioId } = state;
    const previous = this.spent.get(ownerAgentId);
    const guard = previous?.turnId === turnId ? previous : { turnId, scenarios: new Set<string>(), frozen: false };
    guard.scenarios.add(scenarioId);
    if (state.phase === "user-takeover") guard.frozen = true;
    this.spent.set(ownerAgentId, guard);
  }

  private freeze(holder: Holder) {
    holder.state = transitionDesktopQa(holder.state, { type: "user-takeover" }).state;
    this.remember(holder.state);
  }

  private match(input: DesktopQaIdentity) {
    this.reconcile();
    const state = this.holder?.state;
    if (state && state.ownerAgentId === input.ownerAgentId && state.leaseToken === input.leaseToken &&
        state.generation === input.generation && state.turnId === input.turnId && state.scenarioId === input.scenarioId &&
        (!this.turns.has(input.ownerAgentId) || this.turns.get(input.ownerAgentId) === input.turnId)) return this.holder;
  }

  acquire(applicant: Applicant) {
    if (this.disposed) return denied("disposed");
    this.reconcile();
    const { ownerAgentId, scenarioId, turnId } = applicant;
    if (this.turns.has(ownerAgentId) && this.turns.get(ownerAgentId) !== turnId) return denied("turn-mismatch");
    const existing = this.holder?.applicant.ownerAgentId === ownerAgentId
      ? this.holder.applicant : this.queue.find((ticket) => ticket.ownerAgentId === ownerAgentId);
    if (existing) {
      if (existing.turnId !== turnId || existing.scenarioId !== scenarioId) return denied("different-scenario-or-turn");
    } else {
      const previous = this.spent.get(ownerAgentId);
      if (previous?.turnId === turnId && previous.frozen) return denied("user-takeover");
      if (previous?.turnId === turnId && previous.scenarios.has(scenarioId)) return denied("permit-consumed");
      this.queue.push({ ...applicant, touchedAt: this.now() });
    }
    return this.status(ownerAgentId);
  }

  status(ownerAgentId: string) {
    if (this.disposed) return denied("disposed");
    this.reconcile();
    if (this.holder?.applicant.ownerAgentId === ownerAgentId) return this.held(this.holder);
    const index = this.queue.findIndex((ticket) => ticket.ownerAgentId === ownerAgentId);
    if (index < 0) return { status: "idle" } as const;
    const ticket = this.queue[index];
    ticket.touchedAt = this.now();
    return {
      status: "queued", position: index + 1, scenarioId: ticket.scenarioId, turnId: ticket.turnId,
      retryAfterMs: Math.min(this.livenessIntervalMs, 5000),
    } as const;
  }

  renew(input: DesktopQaIdentity) {
    const holder = this.match(input);
    if (!holder) return denied("invalid-lease");
    if (holder.state.phase === "user-takeover") return denied("user-takeover");
    holder.expiresAt = this.now() + this.ttlMs;
    return this.held(holder);
  }

  prepareSubmit(input: PrepareInput) {
    const holder = this.match(input);
    if (!holder) return denied("invalid-lease");
    const { preflight, retry } = input;
    if (preflight.userTakeover) this.freeze(holder);
    if (holder.state.phase === "user-takeover") return denied("user-takeover");
    const parsed = DesktopQaScenarioSchema.safeParse(input.scenario);
    if (!parsed.success || parsed.data.scenarioId !== holder.state.scenarioId) return denied("invalid-scenario");
    const capabilities = validateFreefallCapabilities(input.capabilities);
    if (!capabilities.ready) return { ...denied("missing-tools"), missing: capabilities.missing };
    const check = validateDesktopQaPreflight(parsed.data, preflight);
    if (!check.ready) {
      if (check.blocked === "external-task-active") this.recovery = "waiting-external";
      return denied(check.blocked);
    }
    // Only commit the block transition if the entire diagnosed retry is valid.
    const prior = retry ? transitionDesktopQa(holder.state, { type: "blocked" }).state : holder.state;
    const next = transitionDesktopQa(prior, { type: "prepare-submit", scenario: parsed.data, retry });
    if (!next.freefallRunTaskParams) return denied(next.blocked ?? "permit-consumed");
    holder.state = next.state;
    this.recovery = undefined;
    this.remember(next.state);
    holder.startedAt ??= this.now();
    holder.initialFrameSeq ??= preflight.frameSeq;
    holder.preFrameSeq = preflight.frameSeq;
    return {
      status: "prepared", attempt: next.state.submissions, freefallRunTaskParams: next.freefallRunTaskParams,
      firstPoll: nextDesktopQaPollDelayMs(0, this.now(), holder.expiresAt),
    } as const;
  }

  bindTask(input: DesktopQaIdentity & { taskId: number }) {
    const holder = this.match(input);
    if (!holder) return denied("invalid-lease");
    const next = transitionDesktopQa(holder.state, { type: "bind-task", taskId: input.taskId, nowMs: this.now() });
    if (next.blocked) return denied(next.blocked);
    holder.state = next.state;
    return this.held(holder);
  }

  checkStop(input: DesktopQaIdentity & { observedTasks: z.infer<typeof DesktopQaObservedTasksSchema>; userTakeover?: boolean }) {
    this.reconcile();
    const holder = this.holder;
    if (!holder) return { allowed: false, reason: "invalid-lease" };
    if (input.userTakeover && this.match(input)) this.freeze(holder);
    if (this.turns.has(input.ownerAgentId) && this.currentTurn(input.ownerAgentId) !== input.turnId) {
      return { allowed: false, reason: "turn-mismatch" };
    }
    return canStopDesktopQaTask(holder.state, input, input.observedTasks, this.now(), input.userTakeover);
  }

  checkAct(input: DesktopQaIdentity, preflight: Preflight, purpose: "diagnose" | "user-request") {
    const holder = this.match(input);
    if (holder && preflight.userTakeover) this.freeze(holder);
    return Boolean(holder && !this.recovery && canActDesktopQa(holder.state, preflight, purpose));
  }

  evaluateReport(input: DesktopQaIdentity, report: Report) {
    const holder = this.match(input);
    if (holder) return this.reportFor(holder, report);
  }

  private reportFor(holder: Holder, report: Report) {
    if (!holder.state.taskId || !holder.state.scenario || holder.startedAt === undefined ||
        holder.preFrameSeq === undefined) return;
    return evaluateDesktopQaReport(holder.state.scenario, {
      ...report, taskStatus: holder.state.phase === "user-takeover" ? "blocked" : report.taskStatus,
      initialFrameSeq: holder.initialFrameSeq, preFrameSeq: holder.preFrameSeq,
      taskId: holder.state.taskId, elapsedMs: this.now() - holder.startedAt,
    });
  }

  release(input: Pick<DesktopQaIdentity, "ownerAgentId"> & Partial<DesktopQaIdentity> & {
    reason?: string; externalTaskStillRunning?: boolean; report?: Report;
  }) {
    this.reconcile();
    const holder = this.holder;
    if (holder?.state.ownerAgentId === input.ownerAgentId) {
      const { state } = holder;
      if (state.leaseToken !== input.leaseToken || (input.generation !== undefined && state.generation !== input.generation) ||
          (input.scenarioId !== undefined && state.scenarioId !== input.scenarioId) ||
          (input.turnId !== undefined && state.turnId !== input.turnId)) return denied("invalid-lease");
      if (input.reason === "user-takeover") this.freeze(holder);
      // Do not reconcile again between checking this lease and dropping it. A TTL boundary could promote the next owner.
      const report = input.report && this.reportFor(holder, input.report);
      this.drop(input.externalTaskStillRunning);
      this.reconcile();
      return { status: "released", ...(report ? { report } : {}) } as const;
    }
    const index = this.queue.findIndex((ticket) => ticket.ownerAgentId === input.ownerAgentId &&
      (input.turnId === undefined || input.turnId === ticket.turnId));
    if (index < 0 || input.leaseToken) return denied("invalid-lease");
    this.queue.splice(index, 1);
    return { status: "withdrawn" } as const;
  }

  getRosterSummary(currentCommanderId: string, workspaceId?: string | null): DesktopQaSummary {
    this.reconcile();
    const owner = this.holder?.applicant;
    const ownedByCurrentTeam = owner?.parentAgentId === currentCommanderId;
    return {
      state: this.recovery ?? (owner ? "held" : "idle"), queueLength: this.queue.length, ownedByCurrentTeam,
      occupiedByOtherWorkspace: Boolean(owner && (workspaceId && owner.workspaceId
        ? workspaceId !== owner.workspaceId : !ownedByCurrentTeam)),
    };
  }

  currentTurn(agentId: string) {
    return this.turns.get(agentId);
  }

  onAgentTurnBefore(agentId: string, turnId: string | null) {
    if (!this.disposed) this.turns.set(agentId, turnId);
  }

  onAgentTurnAfter(agentId: string, turnId: string | null) {
    if (this.turns.get(agentId) === turnId) this.turns.delete(agentId);
    this.clearAgent(agentId, turnId);
  }

  onAgentEnded(agentId: string) {
    this.turns.delete(agentId);
    this.clearAgent(agentId);
  }

  private clearAgent(agentId: string, turnId?: string | null) {
    const matches = (item: Applicant) => item.ownerAgentId === agentId && (turnId === undefined || turnId === item.turnId);
    if (this.holder && matches(this.holder.applicant)) this.drop();
    this.queue = this.queue.filter((ticket) => !matches(ticket));
    if (turnId === undefined || this.spent.get(agentId)?.turnId === turnId) this.spent.delete(agentId);
    this.reconcile();
  }

  async checkLiveness() {
    this.reconcile();
    const current = this.holder;
    if (!current?.applicant.refresh || this.checking === current.state.generation) return;
    const { generation } = current.state;
    this.checking = generation;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), this.refreshTimeoutMs);
        this.cancelRefresh = () => { clearTimeout(timer); resolve(undefined); };
      });
      const agent = await Promise.race([current.applicant.refresh(), timeout]);
      this.reconcile();
      if (this.holder?.state.generation !== generation) return;
      if (agent === null || agent?.status === "closed" || agent?.archivedAt) this.onAgentEnded(current.state.ownerAgentId);
    } catch {
      // A transient refresh failure is not a lease revocation. TTL is still enforced on every entry.
      this.reconcile();
    } finally {
      clearTimeout(timer);
      if (this.checking === generation) {
        this.checking = undefined;
        this.cancelRefresh = undefined;
      }
    }
  }

  reset() {
    this.queue = [];
    this.drop();
    this.turns.clear();
    this.spent.clear();
    this.reconcile();
  }

  dispose() {
    this.disposed = true;
    this.reset();
    this.recovery = undefined;
  }
}
