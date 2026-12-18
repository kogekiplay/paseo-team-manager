import { createHash, randomUUID } from "node:crypto";
import type { z } from "zod";
import {
  parseFreefallActResults, remainingDesktopQaSteps, canActDesktopQa, canStopDesktopQaTask, createDesktopQaRunState, DesktopQaScenarioSchema, evaluateDesktopQaReport,
  nextDesktopQaPollDelayMs, transitionDesktopQa, validateDesktopQaPreflight, validateFreefallCapabilities,
  type DesktopQaIdentity, type DesktopQaObservedTasksSchema, type DesktopQaPreflightSchema, type DesktopQaReportSchema,
  type DesktopQaRetrySchema, type DesktopQaRunState, type DesktopQaSummary, type FreefallCapabilitiesSchema,
} from "../shared/freefall-qa.ts";

import { DEFAULT_DESKTOP_QA_SETTINGS, type DesktopQaSettings } from "../shared/desktop-qa-settings.ts";
import {
  buildBatchVerificationQuestions, evaluateFrameProgress, nextSettleDelay, selectDesktopQaStrategy,
  validateScopedFreefallCapabilities, type FrameProgress, type FreefallCapabilitySnapshot,
} from "../shared/freefall-strategy.ts";
import {
  extractCandidateWorkflowFromExplore, invalidateWorkflowSteps, sanitizeWorkflowForStorage, SemanticPlanSchema,
  type AxParameters, type AxTableBinding, type ReusableQaWorkflow, type SemanticPlan, type WorkflowTarget,
  type WorkflowEvidenceSchema,
} from "../shared/freefall-workflow.ts";
import { unavailableFreefallAxAdapter, type FreefallAxAdapter, type AxBatchResult } from "./freefall-ax-adapter.ts";
import type { WorkflowStore } from "./workflow-store.ts";

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
interface CoordinatorOptions {
  axAdapter?: FreefallAxAdapter;
  workflowStore?: WorkflowStore;
  desktopQA?: DesktopQaSettings;
  monotonicNow?: () => number;
  isEnabled?: () => boolean;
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
  desktopQA?: DesktopQaSettings;
  refresh?: () => Promise<{ status: string; archivedAt?: string | null } | null>;
}
interface Ticket extends Applicant {
  queuedAt: number;
  touchedAt: number;
}
interface PendingBatch {
  batchId: string;
  binding: AxTableBinding;
  groups: string[][];
  signature: string;
  expectedState: string;
  result?: AxBatchResult | null;
}
interface Holder {
  policy: DesktopQaSettings;
  controller: AbortController;
  queueWaitMs: number;
  settleWaitMs?: number;
  workflow?: ReusableQaWorkflow;
  workflowTarget?: WorkflowTarget;
  exploreRoute?: FreefallCapabilitySnapshot["routes"][number];
  axSession?: string;
  axProcess?: string;
  settledFrameSeq?: number;
  pending?: PendingBatch;
  busy?: boolean;
  verification?: ReturnType<typeof evaluateDesktopQaReport>;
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
function matchesTarget(a: WorkflowTarget, b: WorkflowTarget) {
  return a.workflowId === b.workflowId && a.workflowVersion === b.workflowVersion && a.channel === b.channel &&
    a.bundleId === b.bundleId && a.appVersion === b.appVersion && a.pageSignature === b.pageSignature;
}

function matchesSteps(workflow: SemanticPlan, scenario: z.infer<typeof DesktopQaScenarioSchema>) {
  return workflow.steps.length === scenario.steps.length && workflow.steps.every((step, i) =>
    step.id === scenario.steps[i].id && step.hasSideEffect === scenario.steps[i].hasSideEffect);
}

function scopeFor(holder: Holder, authorizationScope: string) {
  return "scope-" + digest([holder.applicant.workspaceId ?? holder.applicant.parentAgentId, authorizationScope]);
}

function newWorkflow(plan: SemanticPlan, scopeKey: string, policy: DesktopQaSettings) {
  const { settleMs, adaptiveWait, framePollMs, frameTimeoutMs } = policy;
  return sanitizeWorkflowForStorage({
    ...plan, scopeKey, schemaVersion: 1, settlePolicy: { settleMs, adaptiveWait, framePollMs, frameTimeoutMs },
    lastDurationMs: null, successCount: 0, failureCount: 0, lastVerifiedAt: null, invalidSteps: [],
  });
}

// One per host contribution. All changes to the holder and FIFO are synchronous.
export class DesktopQaCoordinator {
  private readonly adapter: FreefallAxAdapter;
  private readonly store?: WorkflowStore;
  private readonly policy: DesktopQaSettings;
  private readonly clock: () => number;
  private readonly isEnabled: () => boolean;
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
    this.adapter = options.axAdapter ?? unavailableFreefallAxAdapter;
    this.store = options.workflowStore;
    this.policy = options.desktopQA ?? { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true };
    this.clock = options.monotonicNow ?? options.now ?? (() => performance.now());
    this.isEnabled = options.isEnabled ?? (() => true);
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
        applicant, controller: new AbortController(), policy: applicant.desktopQA ?? this.policy,
        queueWaitMs: now - applicant.queuedAt, expiresAt: now + this.ttlMs,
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
    this.holder?.controller.abort();
    if (this.holder?.state.batchCount) this.remember(this.holder.state);
    if (this.holder?.pending || (this.holder?.state.batchCount &&
        Object.values(this.holder.state.stepProgress).includes("unknown"))) this.recovery ??= "recovering";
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
      phase, taskId, submissions, batchCount: state.batchCount, stepProgress: { ...state.stepProgress },
      requestedStrategy: state.requestedStrategy, effectiveStrategy: state.effectiveStrategy, fallbackReason: state.fallbackReason,
      workflowId: state.workflowId, workflowVersion: state.workflowVersion, planDigest: state.planDigest,
      recovery: this.recovery ?? null,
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
    holder.controller.abort();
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
      const now = this.now();
      this.queue.push({ ...applicant, queuedAt: now, touchedAt: now });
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

  async axAdapterAvailable() {
    const probe = await this.adapter.probe().catch(() => null);
    return Boolean(probe?.available && probe.sameSessionConsistent && probe.axAdapterReady &&
      probe.sameSessionBound && probe.tableConsistentOnSubmit);
  }

  private active(holder: Holder, input: DesktopQaIdentity) {
    return this.match(input) === holder && !holder.controller.signal.aborted && this.isEnabled();
  }

  async preparePlan(input: DesktopQaIdentity & {
    scenario: z.infer<typeof DesktopQaScenarioSchema>; preflight: Preflight;
    discovery: FreefallCapabilitySnapshot; workflowTarget?: WorkflowTarget; semanticPlan?: SemanticPlan;
  }) {
    const holder = this.match(input);
    if (!holder || !this.active(holder, input)) return denied("invalid-lease");
    const { scenario, preflight, discovery, semanticPlan } = input;
    if (scenario.scenarioId !== holder.state.scenarioId) return denied("scenario-mismatch");
    if (preflight.userTakeover) this.freeze(holder);
    if (holder.busy || holder.state.scenario) return denied("plan-locked");
    const policy = holder.policy;
    const target = input.workflowTarget ?? semanticPlan;
    let check = validateDesktopQaPreflight(scenario, preflight);
    const targetsDisagree = input.workflowTarget && semanticPlan && !matchesTarget(input.workflowTarget, semanticPlan);
    if (target && (targetsDisagree || target.channel !== scenario.target.channel || target.bundleId !== preflight.bundleId ||
        target.appVersion !== scenario.target.appVersion || target.pageSignature !== preflight.pageIdentifier)) {
      check = { ready: false, blocked: "target-mismatch" };
    }
    if (!check.ready && check.blocked === "external-task-active") this.recovery = "waiting-external";
    const scopeKey = scopeFor(holder, scenario.authorizationScope);
    holder.busy = true;
    holder.startedAt = this.now();
    holder.initialFrameSeq = holder.preFrameSeq = preflight.frameSeq;
    try {
      const canLookup = check.ready && policy.enabled && policy.reuseWorkflows && policy.strategy !== "explore";
      const cached = target && canLookup ? await this.store?.lookup({ ...target, scopeKey }, policy) : null;
      if (!preflight.userTakeover && !this.active(holder, input)) return denied("invalid-lease");
      const probe = check.ready && target && policy.enabled && policy.strategy !== "explore" &&
          policy.batchActions && policy.preferAccessibility
        ? await this.adapter.probe(target).catch(() => null) : null;
      if (!preflight.userTakeover && !this.active(holder, input)) return denied("invalid-lease");
      const proof = probe?.available && probe.sameSessionConsistent ? probe : undefined;
      const capabilities = validateScopedFreefallCapabilities(discovery, proof);
      const supplied = semanticPlan && newWorkflow(semanticPlan, scopeKey, policy);
      const workflow = supplied ?? cached;
      const matches = !!workflow && matchesSteps(workflow, scenario);
      const equivalent = cached && (!supplied ||
        digest(SemanticPlanSchema.parse(semanticPlan)) === digest(this.semanticPart(cached)));
      const workflowVerified = !!(matches && cached && equivalent && cached.successCount && cached.lastVerifiedAt !== null &&
        !cached.invalidSteps.length);
      const selection = selectDesktopQaStrategy({
        desktopQA: policy, capabilities, preflight: check, validSemanticPlan: matches, workflowVerified,
        workflowInvalid: !!cached && (!equivalent || !matches || cached.invalidSteps.length > 0),
      });
      const { requestedStrategy, effectiveStrategy, fallbackReason } = selection;
      holder.workflowTarget = target;
      holder.workflow = matches ? (workflowVerified ? cached! : workflow!) : undefined;
      const route = effectiveStrategy === "fast" ? capabilities.fastRoute : capabilities.exploreRoute;
      if (route?.exploreReady) {
        const { routeId, sessionIdentity } = route;
        const tools = discovery.routes.filter((entry) => entry.routeId === routeId &&
          entry.sessionIdentity === sessionIdentity).flatMap((entry) => entry.tools);
        holder.exploreRoute = { routeId, sessionIdentity, tools };
      }
      holder.axSession = capabilities.fastRoute?.sessionIdentity;
      holder.state = {
        ...holder.state, scenario, requestedStrategy, effectiveStrategy, fallbackReason,
        phase: preflight.userTakeover ? "user-takeover" : effectiveStrategy === "blocked" ? "blocked" : "ready",
        workflowId: holder.workflow?.workflowId ?? null, workflowVersion: holder.workflow?.workflowVersion ?? null,
        stepProgress: Object.fromEntries(scenario.steps.map((step) => [step.id, "pending"])),
        planDigest: digest([scenario, holder.workflow?.steps]),
      };
      if (effectiveStrategy === "blocked") return { ...denied(fallbackReason ?? "blocked"), ...selection };
      this.recovery = undefined;
      return {
        status: "planned", ...selection, planDigest: holder.state.planDigest, routeId: route?.routeId,
        sessionIdentity: route?.sessionIdentity,
        questions: buildBatchVerificationQuestions(scenario.checkpoints.at(-1)!.requiredEvidence),
      } as const;
    } finally {
      holder.busy = false;
    }
  }

  private semanticPart(workflow: ReusableQaWorkflow) {
    return SemanticPlanSchema.parse(Object.fromEntries(Object.keys(SemanticPlanSchema.shape)
      .map((key) => [key, workflow[key as keyof SemanticPlan]])));
  }

  private recover(holder: Holder, reason: string, stepId: string) {
    const fallback = reason !== "stale_target" || holder.state.retryCount >= holder.policy.maxStepRetries;
    const next = transitionDesktopQa(holder.state, {
      type: "recover-batch", reason, fallback, maxStepRetries: holder.policy.maxStepRetries,
    });
    if (fallback && holder.workflow) holder.workflow = invalidateWorkflowSteps(holder.workflow, { stepId });
    if (next.blocked || (fallback && !holder.exploreRoute)) {
      holder.state = { ...holder.state, phase: "blocked", fallbackReason: reason };
      return { ...denied(reason), stepId };
    }
    holder.state = next.state;
    return { status: fallback ? "fallback" : "relocate", reason, stepId,
      remaining: remainingDesktopQaSteps(holder.state).map((step) => step.id), effectiveStrategy: holder.state.effectiveStrategy };
  }

  async prepareBatch(input: DesktopQaIdentity & { preflight: Preflight; parameters?: AxParameters }) {
    const holder = this.match(input);
    if (!holder || !this.active(holder, input)) return denied("invalid-lease");
    const { workflow, state, controller } = holder;
    if (input.preflight.userTakeover) this.freeze(holder);
    if (controller.signal.aborted) return denied("user-takeover");
    if (holder.busy || holder.verification || !workflow || !state.scenario || state.effectiveStrategy !== "fast" ||
        !["ready", "next-batch"].includes(state.phase)) return denied("invalid-batch");
    const check = validateDesktopQaPreflight(state.scenario, input.preflight);
    if (!check.ready) return denied(check.blocked);
    const steps = workflow.steps.filter(({ id }) => ["pending", "not-executed"].includes(state.stepProgress[id]));
    if (!steps.length) return denied("no-safe-steps");
    const { frameSeq, bundleId } = input.preflight;
    if (bundleId !== workflow.bundleId || frameSeq < Math.max(holder.preFrameSeq ?? 0, holder.settledFrameSeq ?? 0)) {
      return denied("target-mismatch");
    }
    holder.busy = true;
    try {
      const table = await this.adapter.snapshot(workflow, controller.signal).catch(() => null);
      if (!this.active(holder, input)) return denied("invalid-lease");
      if (!table || table.sessionId !== holder.axSession || table.targetBundleId !== workflow.bundleId ||
          table.frameSeq !== frameSeq || table.captureMode !== "private" ||
          (holder.axProcess && holder.axProcess !== table.processIdentity)) return this.recover(holder, "stale_target", steps[0].id);
      holder.axProcess = table.processIdentity;
      const { sessionId, targetBundleId, processIdentity, windowId, captureMode, tableId } = table;
      const binding = { sessionId, targetBundleId, processIdentity, windowId, captureMode, tableId, frameSeq };
      const batch = this.adapter.resolve(steps, table, binding, input.parameters ?? []);
      if (!batch.ok) return batch.reason === "invalid_parameter" ? denied(batch.reason)
        : this.recover(holder, batch.reason, batch.stepId);
      const ids = batch.groups.flat();
      const reserved = transitionDesktopQa(state, { type: "prepare-batch", ids });
      if (reserved.blocked) return denied(reserved.blocked);
      holder.state = reserved.state;
      this.remember(holder.state);
      holder.preFrameSeq = frameSeq;
      const pending: PendingBatch = {
        batchId: randomUUID(), groups: batch.groups, binding, signature: table.signature,
        expectedState: steps[ids.length - 1].expectedState,
      };
      holder.pending = pending;
      holder.state = transitionDesktopQa(holder.state, { type: "batch-unknown" }).state;
      const isCurrent = () => this.active(holder, input) && holder.pending === pending;
      pending.result = await this.adapter.executeBoundBatch({
        binding, lines: batch.lines, signal: controller.signal, isCurrent,
      }).catch(() => null);
      if (!isCurrent()) return denied("invalid-lease");
      if (pending.result && "reason" in pending.result && pending.result.reason === "user-takeover") {
        this.freeze(holder);
        return denied("user-takeover");
      }
      return { status: "batch-unknown", batchId: pending.batchId, stepIds: ids } as const;
    } finally {
      holder.busy = false;
    }
  }

  async recordBatch(input: DesktopQaIdentity & { batchId: string }) {
    const holder = this.match(input);
    if (!holder || !this.active(holder, input)) return denied("invalid-lease");
    const { pending, policy } = holder;
    if (!pending || holder.busy || pending.batchId !== input.batchId) return denied("invalid-batch");
    const { result, groups, binding, signature, expectedState } = pending;
    const refusal = result && "reason" in result;
    const { progress, staleStep } = parseFreefallActResults(groups,
      refusal ? groups.map(() => "stale_target") : result?.result ?? []);
    const next = transitionDesktopQa(holder.state, { type: "record-batch", progress });
    if (next.blocked) return denied(next.blocked);
    holder.state = next.state;
    holder.pending = undefined;
    if (holder.state.phase === "blocked") {
      if (staleStep && !Object.values(progress).includes("unknown")) {
        return this.recover(holder, "stale_target", refusal ? result.stepId ?? staleStep : staleStep);
      }
      return { ...denied("incomplete-batch"), stepProgress: { ...holder.state.stepProgress } };
    }
    const startedAt = this.clock();
    let frameProgress: FrameProgress = { startedAt, initialFrameSeq: binding.frameSeq, initialSignature: signature };
    // Bound a stalled adapter too. The monotonic clock below remains authoritative for frame observations.
    const deadline = new AbortController();
    const interruptWait = () => deadline.abort();
    holder.controller.signal.addEventListener("abort", interruptWait, { once: true });
    const waitSignal = deadline.signal;
    const interrupted = new Promise<null>((resolve) => waitSignal.addEventListener("abort", () => resolve(null), { once: true }));
    const timeout = setTimeout(() => deadline.abort(), policy.frameTimeoutMs);
    holder.busy = true;
    try {
      for (;;) {
        const delayMs = nextSettleDelay(frameProgress, policy, this.clock);
        if (!delayMs) {
          frameProgress.timedOut ||= this.clock() - startedAt >= policy.frameTimeoutMs;
          break;
        }
        const frame = await Promise.race([interrupted, this.adapter.waitForState({
          binding, expectedState, delayMs, signal: waitSignal,
        }).catch(() => null)]);
        if (!this.active(holder, input)) return denied("invalid-lease");
        if (!frame) {
          frameProgress.timedOut = deadline.signal.aborted;
          break;
        }
        frameProgress = evaluateFrameProgress(frameProgress, frame, policy, this.clock);
        if (frameProgress.blocked === "user-takeover") {
          this.freeze(holder);
          return denied("user-takeover");
        }
        if (frameProgress.stable) {
          holder.settledFrameSeq = frame.frameSeq;
          holder.state = transitionDesktopQa(holder.state, { type: "settled" }).state;
          return { status: "next-batch", frameSeq: frame.frameSeq,
            remaining: remainingDesktopQaSteps(holder.state).map((step) => step.id) } as const;
        }
      }
      holder.state = { ...holder.state, phase: "blocked" };
      const remaining = remainingDesktopQaSteps(holder.state);
      if (!frameProgress.blocked && frameProgress.timedOut && remaining.length) {
        return this.recover(holder, "settle-timeout", remaining[0].id);
      }
      return denied(frameProgress.blocked ?? "settle-timeout");
    } finally {
      clearTimeout(timeout);
      holder.controller.signal.removeEventListener("abort", interruptWait);
      deadline.abort();
      holder.settleWaitMs = (holder.settleWaitMs ?? 0) + this.clock() - startedAt;
      holder.busy = false;
    }
  }

  prepareSubmit(input: PrepareInput) {
    const holder = this.match(input);
    if (!holder) return denied("invalid-lease");
    const { preflight, retry } = input;
    if (preflight.userTakeover) this.freeze(holder);
    if (holder.state.phase === "user-takeover") return denied("user-takeover");
    if (holder.busy || holder.verification) return denied("plan-locked");
    if (retry && holder.state.retryCount >= holder.policy.maxStepRetries) return denied("retry-exhausted");
    if (preflight.frameSeq < Math.max(holder.preFrameSeq ?? 0, holder.settledFrameSeq ?? 0)) return denied("stale-frame");
    const parsed = DesktopQaScenarioSchema.safeParse(input.scenario);
    if (!parsed.success || parsed.data.scenarioId !== holder.state.scenarioId) return denied("invalid-scenario");
    if (holder.exploreRoute) {
      // Only tools confirmed together at planning and still present at submission can be combined.
      const present = new Set(input.capabilities.map((tool) => JSON.stringify(tool)));
      const tools = holder.exploreRoute.tools.filter((tool) => present.has(JSON.stringify(tool)));
      const capabilities = validateScopedFreefallCapabilities({ routes: [{ ...holder.exploreRoute, tools }] });
      if (!capabilities.exploreReady) return { ...denied("missing-tools"), missing: capabilities.missing };
    } else {
      const capabilities = validateFreefallCapabilities(input.capabilities);
      if (!capabilities.ready) return { ...denied("missing-tools"), missing: capabilities.missing };
    }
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
    return Boolean(holder && !holder.busy && !this.recovery && canActDesktopQa(holder.state, preflight, purpose));
  }

  evaluateReport(input: DesktopQaIdentity, report: Report) {
    const holder = this.match(input);
    if (holder) return this.reportFor(holder, report);
  }

  private reportFor(holder: Holder, report: Report) {
    const { state, policy } = holder;
    if (!state.scenario || holder.startedAt === undefined || holder.preFrameSeq === undefined) return;
    const fast = state.effectiveStrategy === "fast";
    const incomplete = fast && (state.phase !== "next-batch" || (report.postFrameSeq ?? -1) < (holder.settledFrameSeq ?? 0) ||
      Object.values(state.stepProgress).some((value) => value !== "executed" && value !== "verified"));
    const blocked = state.phase === "user-takeover" || state.phase === "blocked" || state.effectiveStrategy === "blocked";
    const unbound = !fast && !state.taskId;
    const measured = report.metrics ?? {};
    const taskMismatch = report.taskId !== undefined && report.taskId !== state.taskId;
    const result = evaluateDesktopQaReport(state.scenario, {
      ...report, taskStatus: blocked ? "blocked" : incomplete || unbound || taskMismatch ? "unknown" : report.taskStatus,
      initialFrameSeq: holder.initialFrameSeq, preFrameSeq: holder.preFrameSeq,
      taskId: state.taskId, elapsedMs: this.now() - holder.startedAt,
      performanceReport: policy.performanceReport, requireLuna: !!state.planDigest && (policy.batchVerification || fast),
      metrics: {
        ...measured, queueWaitMs: { value: holder.queueWaitMs, source: "plugin" },
        batchCount: { value: state.batchCount, source: "plugin" },
        retryCount: { value: state.retryCount, source: "plugin" },
        fallbackCount: { value: Number(!!state.fallbackReason && state.effectiveStrategy === "explore"), source: "plugin" },
        requestedStrategy: { value: state.requestedStrategy, source: "plugin" },
        effectiveStrategy: { value: state.effectiveStrategy, source: "plugin" },
        fallbackReason: state.fallbackReason ? { value: state.fallbackReason, source: "plugin" } : { value: null, source: "unavailable" },
        ...(holder.settleWaitMs !== undefined ? { settleWaitMs: { value: holder.settleWaitMs, source: "plugin" } } : {}),
      },
    });
    return {
      ...result, requestedStrategy: state.requestedStrategy, effectiveStrategy: state.effectiveStrategy,
      fallbackReason: state.fallbackReason,
    };
  }

  async verify(input: DesktopQaIdentity & {
    report: Report; stepEvidence?: z.infer<typeof WorkflowEvidenceSchema>; semanticPlan?: SemanticPlan;
  }) {
    const holder = this.match(input);
    if (!holder) return denied("invalid-lease");
    if (holder.busy || holder.pending && holder.pending.result !== null) return denied("batch-in-progress");
    if (holder.verification) return { status: "verified", report: holder.verification } as const;
    const { state, policy, workflowTarget } = holder;
    let workflow = holder.workflow;
    // A new page may only reveal its semantic steps during Explore. Pin them to the preflight target.
    if (input.semanticPlan) {
      if (!state.scenario || state.effectiveStrategy !== "explore" || state.batchCount || !workflowTarget ||
          !matchesTarget(workflowTarget, input.semanticPlan) || !matchesSteps(input.semanticPlan, state.scenario)) {
        return denied("workflow-mismatch");
      }
      workflow = newWorkflow(input.semanticPlan, scopeFor(holder, state.scenario.authorizationScope), policy) ?? undefined;
    }
    const report = this.reportFor(holder, input.report);
    if (!report) return denied("missing-plan");
    holder.verification = report;
    if (report.status === "passed") {
      holder.state = { ...state, phase: "verified",
        stepProgress: Object.fromEntries(Object.keys(state.stepProgress).map((id) => [id, "verified"])) };
    }
    let workflowSaved = false;
    if (this.store && workflow && policy.reuseWorkflows && policy.enabled && this.active(holder, input)) {
      const passed = report.status === "passed";
      const evidence = input.stepEvidence ?? [];
      const validExplore = !state.batchCount && passed && report.lunaVerification === "passed" && evidence.every(({ frameSeq }) =>
        frameSeq > holder.initialFrameSeq! && frameSeq <= input.report.postFrameSeq!) &&
        extractCandidateWorkflowFromExplore(workflow, evidence);
      const fastPassed = state.effectiveStrategy === "fast" && passed;
      if (fastPassed || validExplore || (workflow.successCount && (!passed || workflow.invalidSteps.length))) {
        const updated = fastPassed || validExplore ? {
          ...workflow, lastDurationMs: report.elapsedMs, lastVerifiedAt: this.now(), successCount: workflow.successCount + 1,
        } : { ...invalidateWorkflowSteps(workflow, { stepId: workflow.invalidSteps[0] ?? workflow.steps[0].id }),
          failureCount: workflow.failureCount + 1 };
        workflowSaved = await this.store.save(updated, policy);
      }
    }
    return { status: "verified", report, workflowSaved } as const;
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
      const report = holder.verification ?? (input.report && this.reportFor(holder, input.report));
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

  getProtectedAgentIds(): ReadonlySet<string> {
    const ids = new Set(this.queue.map((ticket) => ticket.ownerAgentId));
    if (this.holder) ids.add(this.holder.applicant.ownerAgentId);
    return ids;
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
    this.reconcile();
  }

  dispose() {
    this.disposed = true;
    this.reset();
    this.turns.clear();
    this.spent.clear();
    this.recovery = undefined;
  }
}
