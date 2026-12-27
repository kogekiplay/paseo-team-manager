import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import {
  classifyConfirmationCategory, evaluateTargetReadiness, detectHostPlatform, remainingDesktopQaSteps, canActDesktopQa, canStopDesktopQaTask, createDesktopQaRunState, DesktopQaScenarioSchema, evaluateDesktopQaReport,
  nextDesktopQaPollDelayMs, requiredFreefallTools, transitionDesktopQa, validateDesktopQaPreflight, validateFreefallCapabilities,
  type DesktopQaIdentity, type StepProgress, type DesktopQaObservedTasksSchema, type DesktopQaPreflightSchema, type DesktopQaReportSchema,
  type DesktopQaRetrySchema, type DesktopQaRunState, type DesktopQaSummary, type FreefallCapabilitiesSchema,
} from "../shared/freefall-qa.ts";

import type { DesktopQaStatusInput, RefreshDesktopQaInput, RefreshDesktopQaOutput } from "../shared/contracts.ts";
import { classifyModelHealthSignal } from "../shared/freefall-model-health.ts";
import { classifyFrameHealth, type FrameHealth, type FrameHealthSignal } from "../shared/freefall-frame-health.ts";
import { evaluateBusinessProgress, evaluateScrollResult, parseFreefallStopReason, type BusinessProgressRecord,
  type DesktopQaStopReason, type ScrollResult } from "../shared/freefall-progress.ts";
import { FreefallModelHealthService, modelFailureSignal, type ModelIdentity, type VerificationPermit } from "./freefall-model-health.ts";
import { FreefallPixelAdapter, type PixelFailure, type PixelSnapshot } from "./freefall-pixel-adapter.ts";
import { DesktopQaPlannerSchema, DEFAULT_DESKTOP_QA_SETTINGS, DEFAULT_LAUNCH_TIMEOUT_MS, DesktopQaDeciderProviderSchema, type DesktopQaSettings,
  type ResolvedDesktopQaDeciderPolicy, type DesktopQaDeciderProvider } from "../shared/desktop-qa-settings.ts";
import {
  buildBatchVerificationQuestions, evaluateFrameProgress, nextSettleDelay, resolveRunTaskDeciderParam, selectDesktopQaStrategy,
  validateScopedFreefallCapabilities, type FrameProgress, type FreefallCapabilitySnapshot,
} from "../shared/freefall-strategy.ts";
import {
  extractCandidateWorkflowFromExplore, invalidateWorkflowSteps, recordWorkflowExecution, resolveWorkflowBatchFromAxTable, normalizeWorkflowV3, checkWorkflowParameters, SemanticPlanSchema, type TrustedValueResolver,
  type AxParameters, type AxTableBinding, type ReusableQaWorkflow, type SemanticPlan, type WorkflowTarget,
  type WorkflowEvidenceSchema,
} from "../shared/freefall-workflow.ts";
import { executionCapabilities, unavailableFreefallAxAdapter, type FreefallAxAdapter, type AxBatchResult } from "./freefall-ax-adapter.ts";
import type { WorkflowStore } from "./workflow-store.ts";

import {
  resolveAxExecutionCapabilities, type TargetReadinessPhase, type ExecutionPath, type DesktopQaStatusV2, classifyOfficialTaskStatus, classifyTaskLookupError, DecisionBackendSchema, DesktopQaHealthSnapshotSchema, DesktopQaStatusOutputSchema,
  normalizeOpaqueTaskId, parseOfficialActReceipt, parseOfficialDecisionAnswers, parseOfficialTaskList,
  parseOfficialTaskRecord, toOfficialMcpTaskId, type AxCapabilities, type DesktopQaHealthSnapshot, type DesktopQaStatusOutput,
} from "../shared/freefall-contracts.ts";
import type { FreefallHealthService, FreefallHealthReport } from "./freefall-health.ts";
import { DesktopQaMetrics } from "./desktop-qa-metrics.ts";
import { QaResourceLock, normalizeQaDevice, type QaResourceLease, type QaDeviceResource } from "./qa-resource-lock.ts";
import { formatProcessIdentity, matchesProcessIdentity, type MacAccessibilityReader, type AxReadResult } from "./macos-ax-reader.ts";

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
// The only producer is the server-side Paseo timeline reader. This type is
// deliberately absent from the MCP schema. No raw record, command or image enters metrics.
export interface OfficialCall {
  seq: number;
  at: number;
  name: string;
  transport: string;
  input: Record<string, unknown>;
  output: unknown;
  failed: boolean;
  imagePresent?: boolean;
  imageDigest?: string;
}
interface TraceCounts {
  entryCount: number;
  turnIdPresentCount: number;
  matchedEntryCount: number;
  freefallCallCount: number;
}
type Projection = "canonical" | "projected";
export interface OfficialTrace {
  epoch: string; cursor: number; calls: OfficialCall[]; counts?: TraceCounts; actualProjection?: Projection;
}
export type TraceFailure = "missing-turn-id" | "refetch-failed" | "empty-entries" | "no-matching-turn" |
  "agent-id-mismatch" | "missing-epoch" | "unsupported-projection" | "projection-mismatch" |
  "running-freefall-call" | "invalid-freefall-call" | "epoch-mismatch" | "incomplete-page";
export type TraceRead = OfficialTrace | {
  traceReason: TraceFailure; counts: TraceCounts; actualProjection?: Projection | "missing" | "other";
};
type RouteFailure = TraceFailure | "no-freefall-calls" | "last-call-not-observe" | "observe-missing-image" |
  "observe-parse-failed" | "frame-seq-mismatch" | "transport-mismatch";

function observedFrame(call?: OfficialCall) {
  if (!call || call.failed || call.name !== "freefall_observe" || (!call.imageDigest && call.imagePresent !== true)) return;
  const data = call.output as { seq?: number; mode?: string; label?: string } | null;
  if (data?.mode !== "background" || data.seq == null || !Number.isSafeInteger(data.seq) || data.seq < 0 ||
      data.label === "Waiting for you") return;
  const frame = { frameSeq: data.seq, sessionIdentity: call.transport, controlsMatch: true, screenMatches: true };
  if (call.imageDigest) return { ...frame, signature: call.imageDigest, signatureKind: "content-hash" as const };
  // Paseo retains a marker for Codex observations. Mode and label can detect drift but cannot prove pixel changes.
  return { ...frame, signature: "redacted:" + data.mode + ":" + (data.label ?? ""), signatureKind: "redacted-image" as const };
}

const emptyAx: AxCapabilities = { axTrusted: false, semanticTreeAvailable: false, targetValidated: false,
  coordinateMappingAvailable: false, freefallElementTableAvailable: false, fastExecutionAvailable: false,
  failureReason: "ax-table-unavailable" };

function healthBlock(health?: FreefallHealthReport): DesktopQaHealthSnapshot["blockedReason"] {
  if (!health) return "freefall-unavailable";
  if (!health.installation.installed) return "not-installed";
  if (!health.control.brainOnline || !health.control.clientConnected || health.control.status !== "connected") return "disconnected";
  if (health.isDryRun !== false) return "dry-run";
  if (health.mode !== "background") return "background-required";
  if (health.privateBinding !== "configured" || health.captureMode !== "app" || !health.privateApp) return "private-binding-unverified";
  if (health.blockers.some(reason => reason !== "microphone" && reason !== "talk-shortcut") ||
      health.readiness.accessibility !== true ||
      !(health.readiness.screenRecording === true || health.readiness.screenFramesSeen === true)) return "permission-missing";
  return null;
}

interface CoordinatorOptions {
  onResourceReleased?: (agentId: string) => void;
  resources?: QaResourceLock;
  metrics?: DesktopQaMetrics;
  health?: Pick<FreefallHealthService, "check" | "clearCache">;
  reader?: Pick<MacAccessibilityReader, "readTree">;
  modelHealth?: FreefallModelHealthService;
  getDeciderPolicy?: () => ResolvedDesktopQaDeciderPolicy;
  allowedProviders?: () => readonly DesktopQaDeciderProvider[];
  resolveSensitive?: TrustedValueResolver;
  pixelAdapter?: FreefallPixelAdapter;
  getPolicy?: () => DesktopQaSettings;
  geminiAuthorized?: () => boolean;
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
  deviceResource?: QaDeviceResource;
  ownerAgentId: string;
  turnId: string | null;
  scenarioId: string;
  workspaceId: string | null;
  parentAgentId: string;
  desktopQA?: DesktopQaSettings;
  deciderPolicy?: ResolvedDesktopQaDeciderPolicy;
  refresh?: () => Promise<{ status: string; archivedAt?: string | null } | null>;
}
type Ticket = Applicant;
interface PendingBatch {
  batchId: string;
  binding: AxTableBinding;
  groups: string[][];
  lines: string[];
  expectChange: boolean;
  signature: string;
  expectedState: string;
  result?: AxBatchResult | null;
  pixel?: PixelSnapshot;
}
interface Holder {
  resource: QaResourceLease;
  canonicalId?: string;
  deciderPolicy?: ResolvedDesktopQaDeciderPolicy;
  healthGeneration?: number;
  targetPhase?: TargetReadinessPhase;
  targetCheckAt?: number;
  targetWindow?: string;
  targetBundle?: string;
  launch?: { command: string; seq: number; confirmed: boolean };
  targetRead?: AxReadResult;
  executionPath?: ExecutionPath;
  pixelFailure?: PixelFailure;
  displayIdentity?: string;
  frameHealth?: FrameHealth;
  maskedFrameSeq?: number;
  scrollResult?: ScrollResult;
  stopReason?: DesktopQaStopReason;
  progress?: BusinessProgressRecord[];
  preflightFailure?: string;
  preflightScenario?: z.infer<typeof DesktopQaScenarioSchema>;
  verifiedCheckpoints?: Set<string>;
  plannerPermit?: { identity: ModelIdentity; permit: VerificationPermit };
  verificationPermit?: {
    identity: ModelIdentity;
    permit: VerificationPermit;
    cursor: number;
    issuedAt: number;
    healthOnly: boolean;
    questions: ReturnType<typeof buildBatchVerificationQuestions>;
  };
  verificationAttempts?: number;
  decisionSeq?: number;
  settleTimeouts?: number;
  quotaEvents?: number;
  rateLimitEvents?: number;
  outerPlanCount?: number;
  cancelled?: boolean;
  runParams?: { mode: "background"; text: string; decider?: string };
  epoch?: string;
  controlIdentity?: string;
  firstCallSeq?: number;
  initialSignature?: string;
  boundSeq?: number;
  terminalSeq?: number;
  startupMs?: number;
  executionMs?: number;
  riskTimeouts?: number;
  frames?: Set<number>;
  preflightSeq?: number;
  transport?: string;
  observedSeq?: number;
  stopEvidence?: number;
  visual?: Report["lunaVerification"];
  acquiredAt: number;
  operationAt?: number;
  visibleAt?: number;
  planningMs?: number;
  recoveryAt?: number;
  recoveryMs?: number;
  verificationMs?: number;
  taskMs?: number;
  decisionTimeouts?: number;
  mcpCalls?: number;
  fallbackCount?: number;
  ax?: AxCapabilities;
  checkedTarget?: boolean;
  sampled?: boolean;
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
  staleCommands?: Map<string, string>;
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
function freshVerificationFrames(holder: Holder, { before, after }: NonNullable<Report["lunaVerification"]>) {
  if (before.signatureKind !== after.signatureKind || holder.preFrameSeq === undefined ||
      before.frameSeq <= holder.preFrameSeq || after.frameSeq < before.frameSeq) return false;
  return before.signatureKind === "redacted-image" ||
    (before.signatureKind === "content-hash" && before.signature !== holder.initialSignature);
}

type PrepareInput = DesktopQaIdentity & {
  scenario: unknown;
  capabilities: z.infer<typeof FreefallCapabilitiesSchema>;
  preflight: Preflight;
  retry?: z.infer<typeof DesktopQaRetrySchema>;
};

const denied = (reason: string) => ({ status: "blocked", reason } as const);

function unverified(traceReason: RouteFailure, expectedFrameSeq: number, read?: TraceRead) {
  const calls = read && "calls" in read ? read.calls : undefined;
  const last = calls?.at(-1);
  const seq = last?.name === "freefall_observe" ? (last.output as { seq?: unknown } | null)?.seq : undefined;
  // Never copy arbitrary MCP names, labels, error text, input or output into logs.
  const diagnostic = {
    traceReason,
    actualProjection: read?.actualProjection,
    entryCount: read?.counts?.entryCount ?? 0,
    turnIdPresentCount: read?.counts?.turnIdPresentCount ?? 0,
    matchedEntryCount: read?.counts?.matchedEntryCount ?? 0,
    freefallCallCount: read?.counts?.freefallCallCount ?? calls?.length ?? 0,
    lastCallName: last && [...requiredFreefallTools, "freefall_act"].includes(last.name) ? last.name : undefined,
    lastFrameSeq: typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined,
    expectedFrameSeq,
  };
  console.warn("[paseo-team-manager] desktop_qa route-unverified", JSON.stringify(diagnostic));
  return { ...denied("route-unverified"), diagnostic };
}

// Codex can materialize nullable MCP defaults. Never strip unknown keys or non-null values.
function normalizedParams(value: unknown, allowed: readonly string[], nullable: readonly string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) return;
  const params: Record<string, unknown> = { ...value };
  for (const key of nullable) if (params[key] == null) delete params[key];
  return params;
}

function matchesDecisionInput(input: OfficialCall["input"], questions: ReturnType<typeof buildBatchVerificationQuestions>) {
  if (Object.keys(input).length !== 1 || !Object.hasOwn(input, "questions") ||
      !Array.isArray(input.questions) || input.questions.length !== questions.length) return false;
  const normalized = input.questions.map(question =>
    normalizedParams(question, ["name", "kind", "instructions", "options", "levels"], ["options", "levels"]));
  return isDeepStrictEqual({ questions: normalized }, { questions });
}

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
  return normalizeWorkflowV3({
    ...plan, scopeKey, schemaVersion: 2, settlePolicy: { settleMs, adaptiveWait, framePollMs, frameTimeoutMs },
    lastDurationMs: null, successCount: 0, failureCount: 0, lastVerifiedAt: null, invalidSteps: [],
  });
}

// One per host contribution. All changes to the holder and FIFO are synchronous.
export class DesktopQaCoordinator {
  private readonly resources: QaResourceLock;
  private readonly devices = new Map<string, { turnId: string | null; device: QaDeviceResource }>();
  private readonly metrics: DesktopQaMetrics;
  // DesktopQaMetrics deliberately rejects Explore without a completed outcome.
  // Keep only the legacy verification delta for its bounded (at most 100 runs) window.
  private readonly legacyChecks: ("first-pass" | "retry-pass" | "failed" | null)[] = [];
  private readonly options: CoordinatorOptions;
  private lastHealth?: FreefallHealthReport;
  private lastDecisionBackend?: DesktopQaDeciderProvider;
  private lastCheckedAt = 0;
  private lastFailure: DesktopQaHealthSnapshot["blockedReason"] = null;
  private readonly adapter: FreefallAxAdapter;
  private readonly models: FreefallModelHealthService;
  private healthGeneration = 0;
  private readonly stoppedTasks = new Set<string>();
  private readonly store?: WorkflowStore;
  private readonly policy: DesktopQaSettings;
  private readonly clock: () => number;
  private readonly isEnabled: () => boolean;
  private readonly now: () => number;
  private readonly renewAfterMs: number;
  private readonly livenessIntervalMs: number;
  private readonly refreshTimeoutMs: number;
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
    this.options = options;
    this.resources = options.resources ?? new QaResourceLock(options);
    this.metrics = options.metrics ?? new DesktopQaMetrics();
    this.models = options.modelHealth ?? new FreefallModelHealthService({ now: options.now });
    this.adapter = options.axAdapter ?? unavailableFreefallAxAdapter;
    this.store = options.workflowStore;
    this.policy = options.desktopQA ?? { ...DEFAULT_DESKTOP_QA_SETTINGS, enabled: true };
    this.clock = options.monotonicNow ?? options.now ?? (() => performance.now());
    this.isEnabled = options.isEnabled ?? (() => this.policy.enabled);
    this.now = options.now ?? Date.now;
    this.renewAfterMs = options.renewAfterMs ?? 30_000;
    this.livenessIntervalMs = options.livenessIntervalMs ?? 15_000;
    this.refreshTimeoutMs = options.refreshTimeoutMs ?? 1_000;
  }

  private reconcile() {
    const now = this.now();
    const protectedIds = this.resources.getProtectedAgentIds();
    for (const id of this.devices.keys()) if (!protectedIds.has(id)) this.devices.delete(id);
    if (this.holder && (!protectedIds.has(this.holder.state.ownerAgentId) || this.holder.expiresAt <= now)) {
      this.recovery ??= "recovering";
      this.drop();
    }
    this.queue = this.queue.filter(ticket => protectedIds.has(ticket.ownerAgentId));
    if (!this.holder && this.queue.length) {
      const applicant = this.queue[0];
      const { ownerAgentId, scenarioId, turnId } = applicant;
      const resource = this.resources.status(ownerAgentId);
      if (resource.status === "held" || resource.status === "recovering") {
        this.queue.shift();
        if (resource.status === "recovering") this.recovery ??= "recovering";
        this.holder = {
          applicant, resource, deciderPolicy: applicant.deciderPolicy ?? this.options.getDeciderPolicy?.(),
          controller: new AbortController(), policy: applicant.desktopQA ?? this.policy,
          queueWaitMs: resource.queueWaitMs, expiresAt: resource.expiresAt, acquiredAt: this.clock(),
          state: createDesktopQaRunState({ ownerAgentId, scenarioId, turnId, generation: ++this.generation, leaseToken: randomUUID() }),
        };
      }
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
    else if (this.holder?.state.submissions && !this.holder.terminalSeq &&
      (externalTaskStillRunning !== false || this.holder.state.phase === "submit-unknown")) {
      this.recovery ??= "recovering";
    }
    if (this.holder) {
      const { state, pending } = this.holder;
      if (pending || state.intervention === "awaiting-confirmation" || state.intervention === "confirmation-denied" ||
          Object.values(state.stepProgress).includes("unknown")) this.guardRepeatedTask(this.holder);
      this.cancelPermit(this.holder);
      this.sample(this.holder, this.holder.verification);
      if (this.holder.state.intervention !== "none" || this.holder.state.submissions && !this.holder.terminalSeq)
        this.recovery ??= "recovering";
      this.resources.release(this.holder.resource, { recovering: !!this.recovery });
    }
    this.healthEpoch++;
    this.options.health?.clearCache();
    this.lastCheckedAt = -Infinity;
    this.holder = undefined;
  }

  private held(holder: Holder) {
    const { state, expiresAt, canonicalId } = holder;
    const { leaseToken, generation, scenarioId, turnId, phase, taskId, submissions } = state;
    return {
      status: "held", leaseToken, generation, scenarioId, turnId, expiresAt, renewAfterMs: this.renewAfterMs,
      phase, taskId, canonicalTaskId: canonicalId ?? null, taskOutcome: state.taskOutcome, intervention: state.intervention,
      executionResult: state.executionResult, submissions, batchCount: state.batchCount, stepProgress: { ...state.stepProgress },
      requestedStrategy: state.requestedStrategy, effectiveStrategy: state.effectiveStrategy, fallbackReason: state.fallbackReason,
      workflowId: state.workflowId, workflowVersion: state.workflowVersion, planDigest: state.planDigest,
      recovery: this.recovery ?? null, targetPhase: holder.targetPhase ?? "unverified",
      executionPath: holder.executionPath, confirmation: state.confirmation, stopReason: holder.stopReason,
      rawTaskEvidence: state.rawTaskEvidence, scrollResult: holder.scrollResult,
      resultStatus: holder.verification?.resultStatus ?? null,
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
    this.cancelPermit(holder);
    holder.controller.abort();
    holder.state = transitionDesktopQa(holder.state, { type: "user-takeover" }).state;
    this.remember(holder.state);
  }

  private match(input: DesktopQaIdentity) {
    this.reconcile();
    const state = this.holder?.state;
    if (state && state.ownerAgentId === input.ownerAgentId && state.leaseToken === input.leaseToken &&
        state.generation === input.generation && state.turnId === input.turnId && state.scenarioId === input.scenarioId &&
        this.turns.get(input.ownerAgentId) === input.turnId) return this.holder;
  }

  acquire(applicant: Applicant) {
    if (this.disposed) return denied("disposed");
    if (!this.isEnabled()) return denied("desktop-qa-disabled");
    this.reconcile();
    const { ownerAgentId, scenarioId, turnId } = applicant;
    if (this.devices.has(ownerAgentId)) return denied("already-requested");
    if (applicant.deviceResource) {
      try { applicant = { ...applicant, deviceResource: normalizeQaDevice(applicant.deviceResource) }; }
      catch { return denied("invalid-device"); }
    }
    if (!this.currentTurn(ownerAgentId)?.trim()) return denied("missing-turn-id");
    if (this.currentTurn(ownerAgentId) !== turnId) return denied("turn-mismatch");
    const existing = this.holder?.applicant.ownerAgentId === ownerAgentId
      ? this.holder.applicant : this.queue.find((ticket) => ticket.ownerAgentId === ownerAgentId);
    if (existing) {
      if (existing.turnId !== turnId || existing.scenarioId !== scenarioId || !isDeepStrictEqual(existing.deviceResource, applicant.deviceResource)) return denied("different-scenario-or-turn");
    } else {
      const previous = this.spent.get(ownerAgentId);
      if (previous?.turnId === turnId && previous.frozen) return denied("user-takeover");
      if (previous?.turnId === turnId && previous.scenarios.has(scenarioId)) return denied("permit-consumed");
      this.resources.acquire({ ownerAgentId, desktopLock: true, deviceResource: applicant.deviceResource });
      this.queue.push(applicant);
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
    return {
      status: "queued", position: index + 1, scenarioId: ticket.scenarioId, turnId: ticket.turnId,
      retryAfterMs: Math.min(this.livenessIntervalMs, 5000),
    } as const;
  }

  renew(input: DesktopQaIdentity) {
    const holder = this.match(input);
    if (!holder) return denied("invalid-lease");
    if (holder.state.phase === "user-takeover") return denied("user-takeover");
    const renewed = this.resources.renew(holder.resource);
    if (!renewed) return denied("invalid-lease");
    holder.expiresAt = renewed.expiresAt;
    return this.held(holder);
  }

  private healthEpoch = 0;
  private async health(forceRefresh = false) {
    const epoch = this.healthEpoch;
    if (!this.options.health || this.disposed || !this.isEnabled()) return;
    const result = await this.options.health.check({ enabled: true, forceRefresh }).catch(() => null);
    if (epoch !== this.healthEpoch || !this.isEnabled() || this.disposed) return;
    const health = result?.status === "checked" ? result : undefined;
    const generation = health?.healthGeneration ?? this.healthGeneration;
    if (generation < this.healthGeneration) return;
    if (generation !== this.healthGeneration) {
      this.healthGeneration = generation;
      this.lastDecisionBackend = undefined;
      this.models.setGeneration(generation);
      const holder = this.holder;
      if (holder?.healthGeneration !== undefined && holder.healthGeneration !== generation) this.invalidateTarget(holder);
    }
    this.lastHealth = health;
    this.lastCheckedAt = this.now();
    return this.lastHealth;
  }

  private sameControl(holder: Holder, health: FreefallHealthReport) {
    const { brainPort, brainPid } = health.control;
    const identity = digest([brainPid, brainPort, health.runtimeIdentity, health.healthGeneration, health.privateApp]);
    holder.healthGeneration ??= this.healthGeneration;
    holder.controlIdentity ??= identity;
    return holder.controlIdentity === identity;
  }

  private modelIdentity(service: ModelIdentity["service"], override?: string): ModelIdentity {
    const h = this.lastHealth;
    const policy = this.holder?.policy ?? this.options.getPolicy?.() ?? this.policy;
    const selected = policy[service] === "inherit" ? undefined : policy[service];
    const lastBackend = h?.lastDecisionBackend?.replace(/^gemini-decision:/, "gemini:");
    const fallback = service === "decider" ? DesktopQaDeciderProviderSchema.safeParse(lastBackend).data ??
      this.lastDecisionBackend ?? (h?.control.clientConnected ? "openai:gpt-6-luna" : undefined) : undefined;
    const spec = (override ?? h?.runtime[service] ?? h?.configured[service] ?? selected ?? fallback ?? "unknown")
      .replace(/^gemini-decision:/, "gemini:");
    const [provider, ...rest] = spec.split(":");
    return { service, provider, model: rest.join(":") || "unknown", healthGeneration: this.healthGeneration };
  }

  private modelSnapshot() {
    return { decider: this.models.snapshot(this.modelIdentity("decider")),
      planner: this.models.snapshot(this.modelIdentity("planner")) };
  }

  private cancelPermit(holder: Holder) {
    const planner = holder.plannerPermit;
    if (planner) this.models.cancel(planner.identity, planner.permit);
    holder.plannerPermit = undefined;
    const verification = holder.verificationPermit;
    if (verification) this.models.cancel(verification.identity, verification.permit);
    holder.verificationPermit = undefined;
  }

  private invalidateTarget(holder: Holder) {
    this.cancelPermit(holder);
    holder.targetPhase = "lost";
    holder.checkedTarget = false;
    holder.ax = undefined;
    holder.axSession = holder.axProcess = holder.targetWindow = holder.transport = holder.initialSignature = undefined;
    holder.targetRead = holder.visual = holder.exploreRoute = holder.frames = holder.stopEvidence = undefined;
    holder.preflightSeq = holder.preFrameSeq = holder.settledFrameSeq = holder.boundSeq = holder.terminalSeq = undefined;
    holder.canonicalId = holder.runParams = undefined;
    holder.executionPath = "blocked";
    if (holder.state.submissions || holder.pending) {
      this.reconcileTask(holder);
      holder.state = { ...holder.state, taskId: null, boundAtMs: null };
    } else holder.state = { ...holder.state, phase: "blocked" };
    holder.pending = undefined;
  }

  private allowedProviders() {
    // The Brain checks exact egress specs. Backend aliases are only equivalent for
    // health attribution, never evidence that a different spelling is allowed.
    const current = DesktopQaDeciderProviderSchema.safeParse(this.lastHealth?.runtime.decider).data;
    return this.options.allowedProviders?.() ?? (current ? [current] : []);
  }

  private geminiAuthorized(policy: ResolvedDesktopQaDeciderPolicy | undefined, allowed = this.allowedProviders()) {
    return this.options.geminiAuthorized?.() === true || (allowed.includes("gemini:gemini-decision-2") &&
      policy?.authorizedProviders.includes("gemini:gemini-decision-2") === true);
  }

  private decider(holder: Holder) {
    const h = this.lastHealth;
    const policy = holder.deciderPolicy;
    const runningDecider = DesktopQaDeciderProviderSchema.safeParse(h?.runtime.decider).data;
    const primary = holder.policy.decider === "inherit" ? runningDecider : holder.policy.decider;
    const identity = this.modelIdentity("decider", primary);
    const configuredProviders = DesktopQaDeciderProviderSchema.options.filter(provider =>
      provider.startsWith("gemini:") ? h?.keys.gemini === "saved" : h?.keys.openai === "saved");
    const allowedProviders = this.allowedProviders();
    const unavailableProviders = DesktopQaDeciderProviderSchema.options.filter(provider =>
      this.models.blocked(this.modelIdentity("decider", provider)));
    const health = {
      geminiConfigured: h?.keys.gemini === "saved",
      geminiAuthorized: this.geminiAuthorized(policy, allowedProviders),
      runningDecider, configuredProviders, allowedProviders, unavailableProviders, submitted: !!holder.state.submissions,
      primaryState: this.models.blocked(identity) ? this.models.snapshot(identity).state : undefined,
    };
    if (holder.policy.decider === "gemini:gemini-decision-2" && !health.geminiConfigured &&
        !this.models.blocked(this.modelIdentity("decider"))) {
      return { params: {}, fallbackReason: "gemini-not-configured" };
    }
    return resolveRunTaskDeciderParam(holder.policy, health, policy);
  }

  rosterDiagnostics() {
    const holder = this.holder;
    const layers = executionCapabilities(holder?.checkedTarget && holder.ax ? holder.ax : emptyAx, !!holder?.exploreRoute);
    const models = this.modelSnapshot();
    return { ...layers, executionPath: holder?.executionPath ?? layers.executionPath,
      modelHealth: { planner: models.planner.state, decider: models.decider.state } };
  }

  async getStatus({ workspaceId, detailVersion }: DesktopQaStatusInput = {}) {
    return this.getManagementStatus(workspaceId, detailVersion);
  }

  async refreshDiagnostics(input: RefreshDesktopQaInput = { scope: "diagnostics" }): Promise<RefreshDesktopQaOutput> {
    const { scope, workspaceId } = input;
    const disabled = (): RefreshDesktopQaOutput => ({ ok: false, enabled: false, scope, refreshedAt: this.now(),
      recheckState: "not_requested", message: "disabled", error: "disabled" });
    if (this.disposed || !this.isEnabled() || !(this.options.getPolicy?.() ?? this.policy).enabled) return disabled();
    const health = await this.health(true);
    if (this.disposed || !this.isEnabled()) return disabled();
    if (!health) return { ok: false, enabled: true, scope, refreshedAt: this.now(),
      recheckState: scope === "diagnostics" ? "not_requested" : "unavailable", message: "refresh_failed", error: "unavailable" };
    const status = await this.getManagementStatus(workspaceId, 2);
    if (!status.enabled) return disabled();
    return { ok: true, enabled: true, scope, refreshedAt: this.now(), recheckState: "not_requested",
      message: "diagnostics_refreshed", error: null, status };
  }

  async recheckModelHealth(input: RefreshDesktopQaInput = { scope: "model_recheck" }): Promise<RefreshDesktopQaOutput> {
    const result = await this.refreshDiagnostics(input);
    if (!result.ok || input.scope !== "model_recheck") return result;
    const current = this.modelIdentity("decider");
    const planner = this.modelIdentity("planner");
    const spec = current.provider + ":" + current.model;
    const unavailable = (error: RefreshDesktopQaOutput["error"]): RefreshDesktopQaOutput =>
      ({ ...result, ok: false, message: "unavailable", recheckState: "unavailable", error });
    const check = (identity: ModelIdentity): RefreshDesktopQaOutput => {
      const recheckState = this.models.recheck(identity);
      if (recheckState === "unavailable") return unavailable("unavailable");
      const { state } = this.models.snapshot(identity);
      const error = state === "available" || state === "local_fallback" ? "unavailable" : state;
      return { ...result, ok: recheckState === "pending_authorized_check", message: recheckState, recheckState,
        error: recheckState === "still_blocked" ? error : null };
    };
    if (input.service === "planner") {
      if (input.provider && input.provider !== planner.provider + ":" + planner.model) return unavailable("not_authorized");
      return check(planner);
    }
    // "all" checks both blocked services independently. A specific provider only authorizes that model.
    const plannerCheck = input.service === "all" && !input.provider && this.models.blocked(planner) ? check(planner) : undefined;
    if (plannerCheck && !this.models.blocked(current)) return plannerCheck;
    if (input.provider === "gemini:gemini-decision-2" && this.lastHealth?.keys.gemini !== "saved")
      return unavailable("not_configured");
    if (input.provider && input.provider !== spec) return unavailable("not_authorized");
    if (!DesktopQaDeciderProviderSchema.safeParse(spec).success) return unavailable("unavailable");
    if (this.lastHealth?.keys[current.provider === "openai" ? "openai" : "gemini"] === "not-configured")
      return unavailable("not_configured");
    const deciderCheck = check(current);
    return plannerCheck && !plannerCheck.ok ? plannerCheck : deciderCheck;
  }

  private snapshot(policy: DesktopQaSettings, cached: boolean, lastBackend?: string | null): DesktopQaHealthSnapshot {
    const h = this.lastHealth;
    const holder = this.holder;
    const ready = h?.readiness;
    const platform = detectHostPlatform();
    const permission = (value?: boolean | null) => value == null ? "unknown" : value ? "granted" : "denied";
    const planner = DesktopQaPlannerSchema.safeParse(h?.runtime.planner).data;
    const backend = (value?: string | null) => value ? DecisionBackendSchema.safeParse(value).data ?? "other" : null;
    const blockedReason = !h && platform !== "darwin" ? "unsupported" : healthBlock(h);
    const targetVerified = !blockedReason && !!holder?.checkedTarget && !!h && this.sameControl(holder, h);
    const health: DesktopQaHealthSnapshot = {
      checkedAt: this.lastCheckedAt, ageMs: Math.max(0, this.now() - this.lastCheckedAt), platform,
      source: h ? cached ? "cached" : "live" : "unavailable", installed: !!h?.installation.installed,
      appVersion: h?.installation.version && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(h.installation.version) ? h.installation.version : null,
      build: h?.installation.build && /^\d{1,10}$/.test(h.installation.build) ? h.installation.build : null,
      freefallRunning: Boolean(h?.control.appProcessRunning ?? h?.control.clientConnected), brainOnline: !!h?.control.brainOnline,
      clientConnected: !!h?.control.clientConnected, routeVerified: !!holder?.transport,
      mcpAvailable: holder ? !!holder.transport :
        blockedReason === null && !!h?.control.clientConnected && h.control.mcpPortMatches !== false,
      mode: h?.mode ?? "unknown", screenRecording: permission(ready?.screenRecording), accessibility: permission(ready?.accessibility),
      microphone: permission(ready?.microphone === "allowed" ? true : ready?.microphone === "denied" ? false : null),
      talkShortcut: !ready ? "unknown" : ready.talkShortcutProblem ? "conflict" : "available",
      diagnosticFreshness: ready?.freshness === "fresh" ? "recent" : ready?.freshness === "aging" ? "aging" :
        ready?.freshness === "stale" ? "expired" : "unknown",
      privateBinding: targetVerified ? "verified" : "unverified", targetVerified, frameAvailable: !!holder?.initialSignature,
      configuredPlanner: policy.planner, runningPlanner: planner ?? (h?.runtime.planner ? "other" : null),
      configuredDecider: policy.decider, runningDecider: backend(h?.runtime.decider),
      decisionBackend: backend(lastBackend ?? h?.lastDecisionBackend),
      geminiConfigured: h?.keys.gemini === "saved",
      geminiAuthorized: this.geminiAuthorized(holder?.deciderPolicy ?? this.options.getDeciderPolicy?.()),
      axCapabilities: targetVerified && holder?.ax ? holder.ax : emptyAx,
      axAdapterAvailable: targetVerified && !!holder?.ax?.officialTableExecutionAvailable, blockedReason,
    };
    return health;
  }

  private diagnostics(health: DesktopQaHealthSnapshot): DesktopQaStatusV2 {
    const h = this.lastHealth;
    const installation = h?.installationIdentity;
    const diagnosticAt = Date.parse(h?.diagnosticCheckedAt ?? "");
    const exploreReady = health.blockedReason === null && health.installed && health.clientConnected && health.mode !== "dry-run";
    const layers = resolveAxExecutionCapabilities(health.axCapabilities, exploreReady);
    const latest = this.metrics.latest();
    return {
      cliVersion: installation?.cliVersion ?? null, coreVersion: installation?.coreVersion ?? null,
      diagnosticCheckedAt: Number.isFinite(diagnosticAt) && diagnosticAt >= 0 ? diagnosticAt : null,
      clientRestarted: h?.restartDetected, clientUpgraded: h?.upgradeDetected, readerAxTrusted: h?.readerAxTrusted ?? null,
      versionMismatch: [installation?.cliVersion, installation?.coreVersion].some(v => v && health.appVersion && v !== health.appVersion),
      actualDecisionBackend: health.decisionBackend, modelHealth: this.modelSnapshot(), frameHealth: this.holder?.frameHealth,
      targetPhase: this.holder?.targetPhase ?? "unverified", axFailureReason: this.holder?.pixelFailure ?? null,
      executionCapabilities: health.targetVerified && this.holder?.executionPath ?
        { ...layers, executionPath: this.holder.executionPath } : layers,
      resultStatus: latest?.resultStatus.value ?? null,
      counts: latest ? { outerPlanCount: latest.outerPlanCount.value, freefallInternalPlanTurns: latest.plannerTurns.value,
        batchCount: latest.batchCount.value, settleTimeouts: latest.settleTimeouts.value, decisionTimeouts: latest.decisionTimeouts.value,
        riskTimeouts: latest.riskTimeouts.value, noProgressStreak: latest.noProgressStreak.value,
        confirmationCount: latest.confirmationCount.value, observedConfirmationCount: latest.observedConfirmationCount.value,
        quotaEvents: latest.quotaEvents.value, rateLimitEvents: latest.rateLimitEvents.value } : undefined,
    };
  }

  async getManagementStatus(workspaceId?: string | null, detailVersion: 1 | 2 = 1): Promise<DesktopQaStatusOutput> {
    if (this.disposed || !this.isEnabled()) return { enabled: false };
    const policy = this.options.getPolicy?.() ?? this.policy;
    if (!policy.enabled) return { enabled: false };
    const cached = !!this.lastHealth && this.now() - this.lastCheckedAt < 3000;
    if (!cached) await this.health();
    if (this.disposed || !this.isEnabled()) return { enabled: false };
    const lock = this.getRosterSummary("", workspaceId);
    const holder = this.holder;
    const summary = this.metrics.summary();
    const last = summary.recentRuns[0];
    const legacy = this.legacyChecks.slice(-summary.sampleCount);
    const rate = (value: number | null, extra: number) => !summary.sampleCount || value === null ? null :
      (Math.round(value * summary.sampleCount) + extra) / summary.sampleCount;
    const outcome = legacy.at(-1) ? "missing" : last?.taskOutcome;
    const health = this.snapshot(policy, cached, last?.decisionBackend);
    const v2 = detailVersion === 2 ? this.diagnostics(health) : undefined;
    if (!v2) {
      const { executionPath, semanticDiscoveryAvailable, officialTableExecutionAvailable, pixelExecutionAvailable, ...legacyAx } = health.axCapabilities;
      health.axCapabilities = legacyAx;
    }
    return DesktopQaStatusOutputSchema.parse({ enabled: true, health, ...(v2 ? { v2 } : {}),
      lock: { ...lock, waitMs: holder?.queueWaitMs ?? null },
      metrics: policy.performanceReport ? {
        ...(v2 ? { ...v2.counts, lastResultStatus: v2.resultStatus } : {}), sampleCount: summary.sampleCount,
        successRate: rate(summary.passRate, legacy.filter(v => v === "first-pass" || v === "retry-pass").length),
        firstAttemptPassRate: rate(summary.firstAttemptPassRate, legacy.filter(v => v === "first-pass").length),
        p50Ms: summary.p50TotalMs, p95Ms: summary.p95TotalMs, operationToVisibleP50Ms: summary.p50OperationToVisibleMs,
        lastDurationMs: last?.totalMs ?? null, lastFailureReason: this.lastFailure,
        ...(outcome ? { lastTaskOutcome: outcome === "failed" ? "unknown" : outcome } : {}),
        ...(last?.verificationResult ? { lastVerificationResult: last.verificationResult } : {}),
      } : null });
  }

  private inspectFrame(holder: Holder, call: OfficialCall) {
    const data = call.output as { seq?: number; label?: string; held?: boolean; privacy_masked?: boolean;
      mask_covers_assertion?: boolean; empty_capture?: boolean } | null;
    const h = this.lastHealth;
    const signal: FrameHealthSignal = {
      held: data?.held === true, connected: h?.control.clientConnected ?? undefined, targetBound: holder.checkedTarget,
      image: call.imageDigest ? "valid" : data?.empty_capture === true ? "empty" : call.imagePresent ? "[image]" : undefined,
      screenRecording: h?.readiness.screenRecording === false ? "denied" : "unknown",
      permissionFresh: h?.readiness.freshness === "fresh", recentRealFrame: !!call.imageDigest,
      frameSeq: data?.seq, previousSeq: holder.preFrameSeq,
      contentStable: !!call.imageDigest && call.imageDigest === holder.initialSignature,
      trustedMask: data?.privacy_masked === true, coversAssertion: data?.mask_covers_assertion,
    };
    const diagnostic = classifyFrameHealth(signal);
    if (diagnostic.state === "privacy_masked") {
      holder.maskedFrameSeq = Math.max(holder.maskedFrameSeq ?? -1, data?.seq ?? -1);
    } else if (holder.maskedFrameSeq !== undefined) {
      const fresh = observedFrame(call);
      if (signal.image !== "valid" || !fresh || fresh.frameSeq <= holder.maskedFrameSeq || diagnostic.affectsAssertion) return;
      holder.maskedFrameSeq = undefined;
    }
    if (diagnostic.state !== "unknown" || !diagnostic.affectsAssertion || !holder.frameHealth?.affectsAssertion)
      holder.frameHealth = diagnostic;
  }

  private pause(holder: Holder, data?: unknown) {
    const prompt = data as { action?: string; field?: string; duplicate_send?: boolean;
      repeated_message?: boolean; sensitive?: boolean } | undefined;
    const category = classifyConfirmationCategory({ action: prompt?.action, field: prompt?.field,
      duplicateSend: prompt?.duplicate_send === true, repeatedMessage: prompt?.repeated_message === true,
      sensitive: prompt?.sensitive === true });
    this.cancelPermit(holder);
    holder.state = transitionDesktopQa(holder.state, { type: "record-intervention", intervention: "awaiting-confirmation",
      category, verifiedCheckpoints: [...(holder.verifiedCheckpoints ?? [])].map(id => ({ id, sensitive: false })) }).state;
    return { ...denied("awaiting-confirmation"), phase: holder.state.phase, confirmation: holder.state.confirmation,
      resultStatus: "blocked_by_confirmation", canResubmit: false };
  }

  private async readTarget(holder: Holder, bundleId: string) {
    const reader = this.options.reader;
    if (!reader) return;
    const read = await reader.readTree({ bundleId }).catch(() => null);
    if (holder !== this.holder || holder.controller.signal.aborted || holder.targetPhase === "lost") return;
    holder.targetRead = read ?? undefined;
    const tree = read?.tree;
    const process = read?.pid && read.launchTime ? formatProcessIdentity(read.pid, read.launchTime) : undefined;
    const window = read?.windowIdentity ?? tree?.window.windowIdentity;
    if (read?.failureReason === "target-process-changed" || read && read.bundleId !== bundleId ||
        holder.targetPhase === "ready" && !read?.targetValidated ||
        holder.targetBundle && holder.targetBundle !== bundleId ||
        holder.axProcess && holder.axProcess !== process || holder.targetWindow && holder.targetWindow !== window) {
      this.invalidateTarget(holder);
      return;
    }
    if (process) holder.axProcess = process;
    if (window) holder.targetWindow = window;
    holder.targetBundle = bundleId;
    return read;
  }

  private async targetReadiness(holder: Holder, input: DesktopQaIdentity, preflight: Preflight,
      scenario?: z.infer<typeof DesktopQaScenarioSchema>, launchIfNeeded = false) {
    const target = scenario?.target ?? holder.state.scenario?.target;
    const bundleId = preflight.bundleId ?? target?.bundleId ?? holder.targetBundle;
    if (this.options.reader && !bundleId) {
      this.invalidateTarget(holder);
      return denied("target-unavailable");
    }
    const authorized = !!target && target.privateModeBound && target.appName === preflight.appName &&
      (!target.bundleId || bundleId === target.bundleId);
    const read = bundleId && this.options.reader ? await this.readTarget(holder, bundleId) : undefined;
    if (!this.active(holder, input)) return denied("invalid-lease");
    if (holder.targetPhase === "lost") return denied("target-unavailable");
    // Older hosts can supply a verified Private observation without a native reader. It can
    // support Explore, never a launch, invented PID or pixel binding.
    if (!this.options.reader) {
      holder.targetPhase = holder.checkedTarget ? "ready" : "unverified";
      return;
    }
    const missing = read?.failureReason === "target-not-running";
    const running = missing ? false : read?.pid && read.launchTime ? true : undefined;
    holder.targetCheckAt ??= this.clock();
    const result = evaluateTargetReadiness({ phase: holder.targetPhase, mode: preflight.mode, authorized,
      privateModeBound: preflight.privateModeBound, connected: !!preflight.clientConnected, leaseValid: true,
      otherTaskActive: !!preflight.activeTaskIds.length, unknownPendingCommands: preflight.unknownPendingCommands,
      running, pid: read?.pid ?? undefined, windowBound: read?.targetValidated && holder.checkedTarget,
      pageMatches: !target?.pageIdentifier || target.pageIdentifier === preflight.pageIdentifier,
      markerMatches: target?.syntheticMarker === preflight.syntheticMarker,
      launchAllowed: launchIfNeeded && !!this.lastHealth && preflight.dryRun === false && preflight.freefallRunning === true &&
        missing && !holder.state.scenario && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.test(preflight.appName),
      launchAttempted: !!holder.launch, elapsedMs: this.clock() - holder.targetCheckAt,
    });
    holder.targetPhase = result.phase;
    if (result.allowInput && (!holder.launch || holder.launch.confirmed)) {
      holder.targetCheckAt = undefined;
      return;
    }
    holder.checkedTarget = false;
    if (result.allowOpen) {
      const command = "open " + preflight.appName;
      holder.launch = { command, seq: holder.preflightSeq!, confirmed: false };
      this.remember(holder.state);
      return { status: "launching", targetPhase: result.phase, endsBatch: true, allowInput: false, allowForeground: false,
        freefallActParams: { lines: [command] } } as const;
    }
    if (result.phase === "lost") this.invalidateTarget(holder);
    return { ...denied(result.reason ?? "target-not-ready"), targetPhase: result.phase,
      resultStatus: result.phase === "blocked" || result.phase === "lost" ? "target_unavailable" : null,
      allowInput: false, allowOpen: false, endsBatch: true };
  }

  // Only the daemon supplies the trace. Agents cannot submit task records, receipt strings,
  // backend names or fabricated probabilities as execution evidence.
  async precheck(input: DesktopQaIdentity, preflight: Preflight, trace?: TraceRead,
    scenario?: z.infer<typeof DesktopQaScenarioSchema>, launchIfNeeded = false) {
    const holder = this.match(input);
    if (!holder) return denied("invalid-lease");
    if (scenario && scenario.scenarioId !== holder.state.scenarioId) return denied("scenario-mismatch");
    holder.preflightScenario ??= scenario;
    if (holder.launch && scenario && !isDeepStrictEqual(holder.preflightScenario, scenario)) return denied("scenario-changed");
    if (preflight.userTakeover) { this.freeze(holder); return denied("user-takeover"); }
    if (holder.busy) return denied("plan-locked");
    holder.busy = true;
    try {
      const issue = await this.checkRoute(input, preflight, trace, scenario, launchIfNeeded);
      holder.preflightFailure = issue?.status === "blocked" ? issue.reason : undefined;
      return issue;
    } finally {
      holder.busy = false;
    }
  }

  private async checkRoute(input: DesktopQaIdentity, preflight: Preflight, trace?: TraceRead,
    scenario?: z.infer<typeof DesktopQaScenarioSchema>, launchIfNeeded = false) {
    const holder = this.match(input);
    if (!holder) return denied("invalid-lease");
    if (holder.state.phase === "user-takeover") return denied("user-takeover");
    if (!this.active(holder, input)) return denied("invalid-lease");
    if (preflight.userTakeover) { this.freeze(holder); return denied("user-takeover"); }
    if (preflight.label === "Waiting for you") return this.pause(holder);
    if (scenario && this.stoppedTasks.has(this.taskKey(holder, scenario))) {
      return { ...denied("reconciliation-required"), canResubmit: false };
    }
    if (holder.targetPhase === "lost" || holder.targetPhase === "blocked") return denied("target-unavailable");
    if (holder.targetBundle && preflight.bundleId !== holder.targetBundle) {
      this.invalidateTarget(holder);
      return denied("target-unavailable");
    }
    if (holder.state.intervention !== "none") return denied(holder.state.intervention);
    if (holder.state.submissions || holder.verification) return denied("plan-locked");
    if (this.options.health) {
      const health = await this.health(true);
      if (!this.active(holder, input)) return denied("invalid-lease");
      const failure = healthBlock(health);
      if (failure || !health) {
        if (holder.checkedTarget) this.invalidateTarget(holder);
        return denied(failure ?? "freefall-unavailable");
      }
      if (this.holder?.targetPhase === "lost") return denied("target-unavailable");
      if (health.control.activeTaskCount !== 0) return denied("external-task-active");
      if (![preflight.bundleId ?? scenario?.target.bundleId, preflight.appName].some(name => name?.trim() && name === health.privateApp)) {
        if (holder.checkedTarget) this.invalidateTarget(holder);
        return denied("target-mismatch");
      }
      if (!this.sameControl(holder, health)) return this.reconcileTask(holder);
    }
    const block = (reason: RouteFailure) => unverified(reason, preflight.frameSeq, trace);
    if (!trace) return block("refetch-failed");
    if ("traceReason" in trace) return block(trace.traceReason);
    if (holder.epoch && trace.epoch !== holder.epoch) return block("epoch-mismatch");
    const invalidPrecheck = (call: OfficialCall) => call.transport !== holder.transport ||
      !["freefall_tasks", "freefall_observe"].includes(call.name);
    const launch = holder.launch;
    if (launch && !launch.confirmed) {
      const calls = trace.calls.filter(call => call.seq > launch.seq);
      const actions = calls.filter(call => call.name === "freefall_act");
      const action = actions[0];
      if (actions.length > 1 || calls.some(call => (!action || call.seq < action.seq) && invalidPrecheck(call))) {
        return this.reconcileTask(holder);
      }
      if (actions.length === 0) {
        if (this.clock() - holder.targetCheckAt! < DEFAULT_LAUNCH_TIMEOUT_MS) return denied("launch-pending");
        this.invalidateTarget(holder);
        return { ...denied("launch-timeout"), resultStatus: "target_unavailable", canResubmit: false };
      }
      const expected = [launch.command];
      if (action.failed || action.transport !== holder.transport ||
          !isDeepStrictEqual(action.input, { lines: expected }) ||
          parseOfficialActReceipt(expected, action.output).status !== "executed") {
        holder.stopReason = "open_not_found";
        this.invalidateTarget(holder);
        return denied("target-unavailable");
      }
      launch.confirmed = true;
      holder.preflightSeq = action.seq;
    }
    if (holder.preflightSeq !== undefined && (trace.cursor < holder.preflightSeq || trace.calls.some(call =>
        call.seq > holder.preflightSeq! && invalidPrecheck(call)))) {
      return this.reconcileTask(holder);
    }
    const last = trace.calls.at(-1);
    if ((last?.output as { label?: string } | null)?.label === "Waiting for you") {
      return this.pause(holder, last?.output);
    }
    if (!last) return block("no-freefall-calls");
    if (last.name !== "freefall_observe") return block("last-call-not-observe");
    if (!last.imageDigest && !last.imagePresent) return block("observe-missing-image");
    const frame = observedFrame(last);
    if (!frame) return block("observe-parse-failed");
    if (frame.frameSeq !== preflight.frameSeq) return block("frame-seq-mismatch");
    if (holder.transport && last.transport !== holder.transport) return block("transport-mismatch");
    const tasks = trace.calls.at(-2);
    if (!tasks || tasks.name !== "freefall_tasks" || tasks.transport !== last.transport ||
        tasks.failed || tasks.at < this.now() - 30_000 || tasks.at > last.at || last.at > this.now()) {
      return denied("no-fresh-task-list");
    }
    try {
      if (parseOfficialTaskList(tasks.output).some(t => !["done", "stopped"].includes(t.state))) {
        this.recovery = "waiting-external";
        return denied("external-task-active");
      }
    } catch { return denied("no-fresh-task-list"); }
    holder.epoch = trace.epoch;
    holder.firstCallSeq ??= tasks.seq;
    holder.transport = last.transport;
    holder.preflightSeq = trace.cursor;
    holder.initialSignature = frame.signature;
    holder.checkedTarget = preflight.targetBound === true && preflight.privateModeBound === true &&
      preflight.freefallRunning === true && preflight.clientConnected === true && preflight.dryRun === false;
    holder.startupMs ??= this.clock() - holder.acquiredAt;
    const issue = await this.targetReadiness(holder, input, preflight, scenario, launchIfNeeded);
    if (issue) return issue;
    this.inspectFrame(holder, last);
    if (holder.frameHealth?.state === "stream_interrupted") return denied("invalid-frame");
  }

  async axAdapterAvailable() {
    if (!this.isEnabled()) return false;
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
    if (this.options.health && !holder.checkedTarget) return denied("route-unverified");
    if (holder.state.intervention !== "none") return denied(holder.state.intervention);
    holder.outerPlanCount = (holder.outerPlanCount ?? 0) + 1;
    const planningAt = this.clock();
    const policy = holder.policy;
    const target = input.workflowTarget ?? semanticPlan;
    const bundleId = preflight.bundleId ?? holder.targetBundle;
    let check = validateDesktopQaPreflight(scenario, { ...preflight, bundleId });
    const targetsDisagree = input.workflowTarget && semanticPlan && !matchesTarget(input.workflowTarget, semanticPlan);
    if (target && (targetsDisagree || target.channel !== scenario.target.channel || target.bundleId !== bundleId ||
        target.appVersion !== scenario.target.appVersion || target.pageSignature !== preflight.pageIdentifier)) {
      check = { ready: false, blocked: "target-mismatch" };
    }
    if (!check.ready) {
      holder.preflightFailure = check.blocked;
      if (check.blocked === "external-task-active") this.recovery = "waiting-external";
    }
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
      const supplied = semanticPlan && newWorkflow(semanticPlan, scopeKey, policy);
      const workflow = supplied ?? cached;
      const needsPixel = workflow?.steps.some(step => step.operation === "scroll");
      const official = !needsPixel && probe?.available && probe.sameSessionConsistent ? probe : undefined;
      const pixel = !official && check.ready && target && policy.strategy !== "explore" && policy.batchActions &&
          policy.preferAccessibility && this.options.pixelAdapter
        ? await this.options.pixelAdapter.snapshot(target, preflight.frameSeq, holder.controller.signal) : undefined;
      if (!this.active(holder, input) || this.holder?.targetPhase === "lost") return denied("invalid-lease");
      const proof = official ?? (pixel?.ok ? pixel.snapshot.proof : undefined);
      const capabilities = validateScopedFreefallCapabilities(discovery, proof);
      holder.pixelFailure = pixel && !pixel.ok ? pixel.reason : undefined;
      if (pixel?.ok) holder.displayIdentity = pixel.snapshot.capture.expected.displayIdentity;
      const read = holder.targetRead;
      const semantic = !!read?.semanticTreeAvailable && read.readerAxTrusted !== false && !read.tree?.truncated;
      holder.ax = proof?.axCapabilities ?? (capabilities.officialTableExecutionAvailable
        ? { ...emptyAx, axTrusted: true, semanticTreeAvailable: true, targetValidated: true,
            freefallElementTableAvailable: true, fastExecutionAvailable: true, failureReason: null }
        : { ...emptyAx, axTrusted: !!read?.axTrusted, semanticTreeAvailable: semantic,
            targetValidated: !!read?.targetValidated, failureReason: read?.failureReason ?? "ax-table-unavailable" });
      // The legacy flag lives on the enclosing health object, not in the strict capability schema.
      const { axAdapterAvailable: _legacy, ...ax } = executionCapabilities(holder.ax, capabilities.exploreReady);
      holder.ax = { ...holder.ax, ...ax };
      const matches = !!workflow && matchesSteps(workflow, scenario);
      const equivalent = cached && (!supplied ||
        isDeepStrictEqual(this.semanticPart(supplied), this.semanticPart(cached)));
      const workflowVerified = !!(matches && cached && equivalent && cached.successCount && cached.lastVerifiedAt !== null &&
        !cached.invalidSteps.length);
      const selection = selectDesktopQaStrategy({
        desktopQA: policy, capabilities, preflight: check, validSemanticPlan: matches, workflowVerified,
        workflowInvalid: !!cached && (!equivalent || !matches || cached.invalidSteps.length > 0),
      });
      if (holder.pixelFailure && selection.fallbackReason === "ax-table-unavailable") selection.fallbackReason = holder.pixelFailure;
      const { requestedStrategy, effectiveStrategy, fallbackReason } = selection;
      holder.executionPath = selection.executionPath;
      holder.ax.executionPath = selection.executionPath;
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
      if (!this.confirmIdle(holder)) return denied("invalid-lease");
      holder.planningMs = this.clock() - planningAt;
      return {
        recheckPending: this.models.pendingRecheck(this.modelIdentity("decider")),
        runTaskDecider: this.decider(holder), axCapabilities: holder.ax, axAdapterAvailable: capabilities.axAdapterAvailable,
        targetPhase: holder.targetPhase ?? "unverified", axFailureReason: holder.pixelFailure,
        ...checkWorkflowParameters(holder.workflow?.steps ?? []),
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
    const step = holder.workflow?.steps.find(s => s.id === stepId);
    if (holder.policy.allowLocalRecovery === false || !step || step.hasSideEffect || step.sideEffect === "side-effect") {
      holder.state = { ...holder.state, phase: "blocked", fallbackReason: reason };
      if (holder.workflow) holder.workflow = invalidateWorkflowSteps(holder.workflow, { stepId });
      return { ...denied(reason), stepId, canResubmit: false };
    }
    holder.recoveryAt ??= this.clock();
    const fallback = reason !== "stale_target" || holder.state.retryCount >= Math.min(1, holder.policy.maxStepRetries);
    const next = transitionDesktopQa(holder.state, {
      type: "recover-batch", reason, fallback, maxStepRetries: holder.policy.maxStepRetries,
    });
    if (fallback && holder.workflow) holder.workflow = invalidateWorkflowSteps(holder.workflow, { stepId });
    if (next.blocked || (fallback && !holder.exploreRoute)) {
      holder.state = { ...holder.state, phase: "blocked", fallbackReason: reason };
      return { ...denied(reason), stepId };
    }
    holder.state = next.state;
    if (fallback) holder.executionPath = "explore";
    return { status: fallback ? "fallback" : "relocate", reason, stepId,
      remaining: remainingDesktopQaSteps(holder.state).map((step) => step.id), effectiveStrategy: holder.state.effectiveStrategy };
  }

  private progress(holder: Holder, stepId: string, effectStatus: BusinessProgressRecord["effectStatus"],
      transitionObserved: boolean, refused = false) {
    const step = holder.workflow?.steps.find(item => item.id === stepId);
    if (!step) return;
    const history = holder.progress ??= [];
    const locator = step.semanticLocator;
    const result = evaluateBusinessProgress({
      stepId, operation: step.operation, semanticTarget: locator.axIdentifier ?? locator.role,
      parameterFeature: step.operation === "type" ? { valueRef: step.valueRef, kind: step.sensitive ? "credential" : "text" } : null,
      beforeState: history.at(-1)?.afterState ?? {},
      afterState: transitionObserved ? { controlState: step.expectedState } : history.at(-1)?.afterState ?? {},
      expectedTransition: step.expectedState, effectStatus, transitionObserved, allRefused: refused,
    }, history);
    history.push(result.record);
    if (result.stopReason) {
      holder.stopReason = result.stopReason;
      this.guardRepeatedTask(holder);
    }
    if (result.progressed && !step.sensitive) (holder.verifiedCheckpoints ??= new Set()).add(stepId);
    return result;
  }

  async prepareBatch(input: DesktopQaIdentity & { preflight: Preflight; parameters?: AxParameters }) {
    const holder = this.match(input);
    if (!holder || !this.active(holder, input)) return denied("invalid-lease");
    const { workflow, state, controller } = holder;
    if (input.preflight.userTakeover) this.freeze(holder);
    if (holder.stopReason || holder.targetPhase && holder.targetPhase !== "ready") return denied(holder.stopReason ?? "target-not-ready");
    if (controller.signal.aborted) return denied("user-takeover");
    if (holder.verificationPermit) return denied("verification-pending");
    if (holder.busy || holder.verification || !workflow || !state.scenario || state.effectiveStrategy !== "fast" ||
        !["ready", "next-batch"].includes(state.phase)) return denied("invalid-batch");
    const check = validateDesktopQaPreflight(state.scenario, input.preflight);
    if (!check.ready) return denied(check.blocked);
    const remaining = workflow.steps.filter(({ id }) => ["pending", "not-executed"].includes(state.stepProgress[id]));
    const boundary = remaining.findIndex(step => step.endsBatch || step.operation === "scroll" ||
      step.operation === "focus" || step.operation === "press" || step.sensitive);
    const steps = boundary < 0 ? remaining : remaining.slice(0, boundary + 1);
    if (!steps.length) return denied("no-safe-steps");
    const { frameSeq, bundleId } = input.preflight;
    if (bundleId !== workflow.bundleId || frameSeq < Math.max(holder.preFrameSeq ?? 0, holder.settledFrameSeq ?? 0)) {
      return denied("target-mismatch");
    }
    holder.busy = true;
    try {
      const parameters = input.parameters ?? [];
      const request = checkWorkflowParameters(steps, parameters, this.options.resolveSensitive);
      if (!request.ok) {
        holder.preflightFailure = "missing-parameters";
        return { ...denied("invalid_parameter"), ...request };
      }
      // Batch-level progress records cover the final transition only. Check every
      // reserved input, including earlier lines and completed steps of prior batches.
      const typed = new Set<string>();
      for (const step of workflow.steps) {
        if (step.operation !== "type") continue;
        const prior = state.stepProgress[step.id];
        const submitting = steps.includes(step);
        if (!submitting && (prior === "pending" || prior === "not-executed")) continue;
        const locator = step.semanticLocator;
        const key = JSON.stringify([locator.axIdentifier ?? locator, step.valueRef]);
        if (submitting && typed.has(key)) {
          holder.stopReason = "repeated-input";
          holder.state = { ...state, phase: "blocked" };
          this.guardRepeatedTask(holder);
          return { ...denied(holder.stopReason), resultStatus: "stopped_no_progress", canResubmit: false };
        }
        typed.add(key);
      }
      const usePixel = holder.executionPath === "verified-pixel";
      const live = usePixel ? await this.options.pixelAdapter?.snapshot(workflow, frameSeq, controller.signal) : undefined;
      const pixel = live?.ok ? live.snapshot : undefined;
      const table = usePixel ? undefined : await this.adapter.snapshot(workflow, controller.signal).catch(() => null);
      if (!this.active(holder, input) || this.holder?.targetPhase === "lost") return denied("invalid-lease");
      if (live && !live.ok) {
        holder.pixelFailure = live.reason;
        return this.recover(holder, live.reason, steps[0].id);
      }
      const snapshot = pixel?.binding ?? table;
      if (!snapshot || snapshot.sessionId !== holder.axSession || snapshot.targetBundleId !== workflow.bundleId ||
          snapshot.frameSeq !== frameSeq || snapshot.captureMode !== "private" ||
          (pixel && (holder.displayIdentity !== pixel.capture.expected.displayIdentity ||
            holder.targetWindow && holder.targetWindow !== snapshot.windowId)) ||
          (holder.axProcess && !matchesProcessIdentity(holder.axProcess, snapshot.processIdentity))) return this.recover(holder, "stale_target", steps[0].id);
      holder.axProcess ??= snapshot.processIdentity;
      const { sessionId, targetBundleId, processIdentity, windowId, captureMode, tableId } = snapshot;
      const binding = { sessionId, targetBundleId, processIdentity, windowId, captureMode, tableId, frameSeq };
      const batch = pixel
        ? this.options.pixelAdapter!.compile(pixel, steps, parameters, this.options.resolveSensitive)
        : resolveWorkflowBatchFromAxTable(steps, table!, binding, parameters, this.options.resolveSensitive);
      if (!batch.ok) return batch.reason === "invalid_parameter" ? { ...denied(batch.reason), ...batch }
        : this.recover(holder, batch.reason, batch.stepId || steps[0].id);
      // Relocation is not permission to resend the rejected command. Keep only
      // a transient digest, never the text or temporary handle in a workflow.
      for (const [index, group] of batch.groups.entries()) {
        const rejected = group.find(id => holder.staleCommands?.get(id) === digest(batch.lines[index]));
        if (rejected) return this.recover(holder, "stale_target", rejected);
      }
      const ids = batch.groups.flat();
      const reserved = transitionDesktopQa(state, { type: "prepare-batch", ids });
      if (reserved.blocked) return denied(reserved.blocked);
      holder.state = reserved.state;
      this.remember(holder.state);
      holder.preFrameSeq = frameSeq;
      const pending: PendingBatch = {
        batchId: randomUUID(), groups: batch.groups, binding, pixel, signature: pixel?.signature ?? table!.signature,
        lines: [...batch.lines], expectChange: steps.slice(0, ids.length).some(step => step.expectChange !== false),
        expectedState: steps[ids.length - 1].expectedState,
      };
      holder.pending = pending;
      holder.state = transitionDesktopQa(holder.state, { type: "batch-unknown" }).state;
      const isCurrent = () => this.active(holder, input) && holder.pending === pending;
      const operation = this.clock();
      holder.operationAt ??= operation;
      this.finishRecovery(holder);
      pending.result = await (pixel ? this.options.pixelAdapter!.execute(workflow, pixel, batch.lines, controller.signal, isCurrent)
        : this.adapter.executeBoundBatch({
        binding, lines: batch.lines, signal: controller.signal, isCurrent,
      })).catch(() => null);
      holder.executionMs = (holder.executionMs ?? 0) + this.clock() - operation;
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
    // A trusted adapter can reject the binding before dispatch. There is no MCP receipt in that case.
    const refusal = result && "reason" in result ? result : null;
    const receipt: Pick<ReturnType<typeof parseOfficialActReceipt>, "status" | "results"> = refusal?.reason === "stale_target"
      ? { status: "stale-target", results: groups.map(() => "stale-target") }
      : parseOfficialActReceipt(pending.lines, result && "result" in result ? result.result : null);
    const progress: Record<string, StepProgress> = {};
    for (const [i, group] of groups.entries()) {
      const value = receipt.results[i];
      if (value === "stale-target" && !refusal) {
        const stale = holder.staleCommands ??= new Map();
        for (const id of group) stale.set(id, digest(pending.lines[i]));
      }
      for (const id of group) progress[id] = value === "executed" ? "executed" :
        value === "unknown-side-effect" || !value ? "unknown" : "not-executed";
    }
    const next = transitionDesktopQa(holder.state, { type: "record-batch", progress, actStatus: receipt.status });
    if (next.blocked) return denied(next.blocked);
    holder.state = next.state;
    holder.pending = undefined;
    if (holder.state.phase === "blocked") {
      // A stale binding rejected before execution is not a business attempt.
      const affected = Object.entries(progress).filter(([, effect]) => effect === "executed" || effect === "unknown");
      if (affected.length) {
        const [id, effect] = affected.at(-1)!;
        this.progress(holder, id, effect === "unknown" ? "unknown" : "executed", false);
      } else if (receipt.results.every(value => value === "refused")) {
        this.progress(holder, groups[0][0], "not-executed", false, true);
      }
      if (receipt.status === "confirmation-denied") {
        holder.stopReason = "confirmation-denied";
        this.guardRepeatedTask(holder);
      }
      if (receipt.status === "stale-target" && !receipt.results.includes("skipped")) {
        const step = groups[receipt.results.indexOf("stale-target")][0];
        return this.recover(holder, "stale_target", refusal?.stepId ?? step);
      }
      return { ...denied(receipt.status), intervention: holder.state.intervention, canResubmit: false,
        stepProgress: { ...holder.state.stepProgress } };
    }
    const startedAt = this.clock();
    const lastId = groups.at(-1)!.at(-1)!;
    const lastStep = holder.workflow?.steps.find(step => step.id === lastId);
    const scroll = lastStep?.operation === "scroll" ? lastStep : undefined;
    if (scroll) holder.scrollResult = undefined;
    const executor = pending.pixel ? this.options.pixelAdapter! : this.adapter;
    let frameProgress: FrameProgress = { startedAt, initialFrameSeq: binding.frameSeq, initialSignature: signature,
      expectChange: pending.expectChange };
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
        const frame = await Promise.race([interrupted, executor.waitForState({
          binding, expectedState, delayMs, signal: waitSignal,
        }).catch(() => null)]);
        if (!this.active(holder, input) || holder.targetPhase === "lost") return denied("invalid-lease");
        if (!frame) {
          frameProgress.timedOut = deadline.signal.aborted;
          break;
        }
        if (scroll && pending.pixel && frame.frameSeq > binding.frameSeq && !frame.userTakeover) {
          const scrollResult = await Promise.race([interrupted, this.options.pixelAdapter!.verifyScroll(
            pending.pixel, scroll, holder.state.retryCount)]);
          if (!this.active(holder, input) || this.holder?.targetPhase === "lost") return denied("invalid-lease");
          holder.scrollResult = scrollResult ?? evaluateScrollResult({ relocationCount: holder.state.retryCount });
          const verified = holder.scrollResult.certainty === "verified" &&
            ["scrolled", "at_end"].includes(holder.scrollResult.outcome);
          frame.expectedChangeObserved = verified;
          frame.expectedStateReached &&= verified;
        }
        frameProgress = evaluateFrameProgress(frameProgress, frame, policy, this.clock);
        if (frameProgress.blocked === "user-takeover") {
          this.freeze(holder);
          return denied("user-takeover");
        }
        if (frameProgress.expectedChangeObserved) holder.visibleAt ??= this.clock();
        if (frameProgress.stable) {
          this.progress(holder, lastId, "executed", !!frameProgress.expectedChangeObserved);
          if (holder.stopReason) {
            holder.state = { ...holder.state, phase: "blocked" };
            return { ...denied(holder.stopReason), resultStatus: "stopped_no_progress", canResubmit: false };
          }
          holder.settledFrameSeq = frame.frameSeq;
          (holder.frames ??= new Set()).add(frame.frameSeq);
          holder.state = transitionDesktopQa(holder.state, { type: "settled" }).state;
          return { status: "next-batch", frameSeq: frame.frameSeq, scrollResult: holder.scrollResult,
            remaining: remainingDesktopQaSteps(holder.state).map((step) => step.id) } as const;
        }
      }
      holder.state = { ...holder.state, phase: "blocked" };
      if (frameProgress.timedOut) holder.settleTimeouts = (holder.settleTimeouts ?? 0) + 1;
      this.progress(holder, lastId, "executed", false);
      if (scroll) {
        holder.scrollResult ??= evaluateScrollResult({ relocationCount: holder.state.retryCount });
        // Only a verified lack of movement on a reversible scroll may reopen this step.
        if (!frameProgress.blocked && !scroll.hasSideEffect && !holder.stopReason && holder.scrollResult.canRelocate &&
            holder.scrollResult.certainty === "verified" && policy.allowLocalRecovery !== false && policy.maxStepRetries > 0) {
          holder.state.stepProgress[lastId] = "not-executed";
          return { ...this.recover(holder, "stale_target", lastId), scrollResult: holder.scrollResult };
        }
        holder.stopReason ??= "nothing-moved";
        this.guardRepeatedTask(holder);
        return { ...denied(holder.stopReason), scrollResult: holder.scrollResult, canResubmit: false };
      }
      if (holder.stopReason) return denied(holder.stopReason);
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

  private finishRecovery(holder: Holder) {
    if (holder.recoveryAt === undefined) return;
    holder.recoveryMs = (holder.recoveryMs ?? 0) + this.clock() - holder.recoveryAt;
    holder.recoveryAt = undefined;
  }

  private taskKey(holder: Holder, scenario: z.infer<typeof DesktopQaScenarioSchema>) {
    return digest([scopeFor(holder, scenario.authorizationScope), scenario.target, scenario.steps, scenario.syntheticData]);
  }

  private guardRepeatedTask(holder: Holder) {
    const scenario = holder.state.scenario ?? holder.preflightScenario;
    if (!scenario) return;
    const key = this.taskKey(holder, scenario);
    if (this.stoppedTasks.size >= 128) this.stoppedTasks.delete(this.stoppedTasks.values().next().value!);
    this.stoppedTasks.add(key);
  }

  prepareSubmit(input: PrepareInput) {
    const holder = this.match(input);
    if (!holder) return denied("invalid-lease");
    const { preflight, retry } = input;
    if (preflight.userTakeover) this.freeze(holder);
    if (holder.state.phase === "user-takeover") return denied("user-takeover");
    if (holder.busy || holder.verification) return denied("plan-locked");
    if (holder.verificationPermit) return denied("verification-pending");
    if (holder.stopReason || holder.targetPhase && holder.targetPhase !== "ready") return denied(holder.stopReason ?? "target-not-ready");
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
    // Never manufacture a blocked task from an agent's retry claim.
    if (retry) return denied("reconciliation-required");
    if (this.stoppedTasks.has(this.taskKey(holder, parsed.data))) return { ...denied("reconciliation-required"), canResubmit: false };
    const next = transitionDesktopQa(holder.state, { type: "prepare-submit", scenario: parsed.data });
    if (this.options.health && !holder.checkedTarget) return denied("route-unverified");
    if (!next.freefallRunTaskParams) return denied(next.blocked ?? "permit-consumed");
    const runTaskDecider = this.decider(holder);
    const planner = this.modelIdentity("planner");
    if (!this.confirmIdle(holder)) return denied("invalid-lease");
    // Consume a pending planner check only after every other submission gate succeeds.
    const submission = "blocked" in runTaskDecider && runTaskDecider.blocked ? undefined :
      this.models.preparePlannerSubmission(planner, holder.expiresAt);
    if (!submission?.allowed) {
      const health = this.modelSnapshot();
      const quota = health.planner.state === "quota_exhausted" || health.decider.state === "quota_exhausted";
      return { ...denied(quota ? "quota-exhausted" : "model-unavailable"), modelHealth: health,
        resultStatus: quota ? "blocked_by_quota" : "needs_user_input", canResubmit: false };
    }
    if (submission.permit) holder.plannerPermit = { identity: planner, permit: submission.permit };
    holder.state = next.state;
    holder.executionPath = "explore";
    holder.outerPlanCount ??= 1;
    next.freefallRunTaskParams.text = "后台目标已绑定，禁止再次 open、切换前台或重复输入。遇新窗口或确认即停。"
      + next.freefallRunTaskParams.text;
    holder.runParams = { ...next.freefallRunTaskParams, ...runTaskDecider.params };
    this.finishRecovery(holder);
    this.remember(next.state);
    holder.startedAt ??= this.now();
    holder.initialFrameSeq ??= preflight.frameSeq;
    holder.preFrameSeq = preflight.frameSeq;
    return {
      status: "prepared", attempt: next.state.submissions, runTaskDecider, freefallRunTaskParams: holder.runParams,
      questions: buildBatchVerificationQuestions(parsed.data.checkpoints.at(-1)!.requiredEvidence),
      firstPoll: nextDesktopQaPollDelayMs(0, this.now(), holder.expiresAt),
    } as const;
  }

  private reconcileTask(holder: Holder, error?: unknown) {
    const issue = classifyTaskLookupError(error);
    this.cancelPermit(holder);
    this.guardRepeatedTask(holder);
    holder.state = transitionDesktopQa(holder.state, { type: "record-intervention", intervention: issue.intervention }).state;
    holder.visual = undefined;
    this.recovery = "recovering";
    return { ...denied(holder.state.intervention), lookup: issue.reason, canResubmit: false,
      resultStatus: issue.resultStatus, reasonCode: issue.reasonCode, executionConfirmed: false };
  }

  private matchesSubmission(holder: Holder, call: OfficialCall) {
    return !!holder.runParams && call.transport === holder.transport &&
      isDeepStrictEqual(normalizedParams(call.input, ["mode", "text", "decider", "provider"], ["decider", "provider"]),
        holder.runParams);
  }

  private failedSubmission(holder: Holder, call: OfficialCall) {
    const source = (call.output as { source?: string } | null)?.source;
    if (source === "planner" || source === "decider") {
      this.recordModelError(holder, call.output, source === "planner" ? "planner" : "risk");
    }
    return this.reconcileTask(holder, call.output);
  }

  bindTask(input: DesktopQaIdentity & { taskId: number | string }, trace?: OfficialTrace) {
    const holder = this.match(input);
    if (!holder || !this.active(holder, input)) return denied("invalid-lease");
    if (holder.state.intervention !== "none") return denied(holder.state.intervention);
    if (!holder.runParams || holder.preflightSeq === undefined || !trace || trace.epoch !== holder.epoch) {
      return denied("missing-task-evidence");
    }
    let taskId: number;
    try {
      const { canonicalId } = normalizeOpaqueTaskId(input.taskId);
      if (holder.canonicalId) return canonicalId === holder.canonicalId && holder.state.taskId !== null ? this.held(holder) : denied("invalid-task-binding");
      const runs = trace.calls.filter(c => c.seq > holder.preflightSeq! && c.name === "freefall_run_task");
      const run = runs[0];
      if (runs.length !== 1 || !this.matchesSubmission(holder, run)) return this.reconcileTask(holder, run?.output);
      if (run.failed) return this.failedSubmission(holder, run);
      const task = parseOfficialTaskRecord(run.output, "freefall_run_task");
      if (task.task_id !== canonicalId) return denied("invalid-task-binding");
      holder.canonicalId = canonicalId;
      taskId = toOfficialMcpTaskId(canonicalId);
      holder.boundSeq = run.seq;
      holder.operationAt = this.clock() - Math.max(0, this.now() - run.at);
      holder.observedSeq = run.seq;
      const next = transitionDesktopQa(holder.state, { type: "bind-task", taskId, nowMs: this.now() });
      if (next.blocked) return denied(next.blocked);
      holder.state = next.state;
      holder.state = transitionDesktopQa(holder.state, { type: "record-task-status", task }).state;
      const planner = holder.plannerPermit;
      if (planner) {
        if (task.state !== "stopped" && (task.state !== "done" || task.outcome === "completed")) {
          this.models.record(planner.identity, { source: "planner", purpose: "planner", success: true }, planner.permit);
        } else {
          this.models.cancel(planner.identity, planner.permit);
        }
        holder.plannerPermit = undefined;
      }
      if (classifyOfficialTaskStatus(task).canVerify) holder.terminalSeq = run.seq;
    } catch { return this.reconcileTask(holder); }
    return this.held(holder);
  }

  async prepareVerificationPermit(input: DesktopQaIdentity, trace?: OfficialTrace) {
    const holder = this.match(input);
    if (!holder || !trace || !this.active(holder, input) || holder.busy || holder.verification) return denied("invalid-lease");
    const { state } = holder;
    const done = state.effectiveStrategy === "fast" ? state.phase === "next-batch" &&
      !remainingDesktopQaSteps(state).length : !!holder.terminalSeq && state.phase === "running";
    const identity = this.modelIdentity("decider");
    // When quota blocks Explore, a manually armed check on the initial page can reopen
    // the circuit without submitting a business task or granting any execution credit.
    const healthOnly = !done && state.phase === "ready" && !state.submissions && !state.batchCount &&
      this.models.pendingRecheck(identity);
    if (!state.scenario || !holder.checkedTarget || (!done && !healthOnly) || state.intervention !== "none" ||
        holder.stopReason || holder.targetPhase !== "ready" || trace.epoch !== holder.epoch ||
        holder.frameHealth?.affectsAssertion && holder.frameHealth.state !== "unknown") return denied("verification-unavailable");
    if (holder.verificationPermit && holder.verificationPermit.permit.expiresAt > this.now()) return denied("verification-pending");
    this.cancelPermit(holder);
    if (this.options.health) {
      const health = await this.health(true);
      if (!this.active(holder, input) || !health || healthBlock(health) || !this.sameControl(holder, health) ||
          !holder.checkedTarget || health.control.activeTaskCount !== 0) return denied("verification-unavailable");
    }
    if (holder.targetBundle && !await this.readTarget(holder, holder.targetBundle)) return denied("target-unavailable");
    if (!this.active(holder, input) || holder.state !== state || holder.visual || holder.verification ||
        (holder.observedSeq ?? 0) > trace.cursor) return denied("verification-unavailable");
    const result = this.models.prepareVerificationPermit(identity, { attempts: holder.verificationAttempts,
      maxRetries: holder.deciderPolicy?.maxRetries, deadline: holder.expiresAt });
    if (!result.allowed) return { ...denied(result.reason), retryAt: result.retryAt,
      modelHealth: this.modelSnapshot(), canResubmit: false };
    const questions = buildBatchVerificationQuestions(healthOnly ? [] : state.scenario.checkpoints.at(-1)!.requiredEvidence);
    holder.verificationPermit = { identity, permit: result.permit, cursor: trace.cursor, issuedAt: this.now(), questions, healthOnly };
    if (!healthOnly) holder.verificationAttempts = (holder.verificationAttempts ?? 0) + 1;
    return { status: "prepared", allowed: true, expiresAt: result.permit.expiresAt, healthOnly, questions } as const;
  }

  private recordModelError(holder: Holder, output: unknown, purpose: "verification" | "planner" | "risk") {
    const check = purpose === "verification" ? holder.verificationPermit : purpose === "planner" ? holder.plannerPermit : undefined;
    const identity = check?.identity ?? this.modelIdentity(purpose === "planner" ? "planner" : "decider",
      purpose === "risk" ? holder.runParams?.decider : undefined);
    const signal = modelFailureSignal(output, purpose, this.now());
    // Count the new event once, even if a higher-priority circuit state remains latched.
    const health = classifyModelHealthSignal(signal);
    this.models.record(identity, signal, check?.permit);
    if (purpose === "verification") holder.verificationPermit = undefined;
    if (purpose === "planner") holder.plannerPermit = undefined;
    if (health.state === "quota_exhausted") holder.quotaEvents = (holder.quotaEvents ?? 0) + 1;
    if (health.state === "rate_limited") holder.rateLimitEvents = (holder.rateLimitEvents ?? 0) + 1;
    if (health.state === "timeout" && purpose === "verification") holder.decisionTimeouts = (holder.decisionTimeouts ?? 0) + 1;
    if (health.state === "timeout" && purpose === "risk") holder.riskTimeouts = (holder.riskTimeouts ?? 0) + 1;
  }

  async syncEvidence(input: DesktopQaIdentity, trace?: OfficialTrace) {
    const holder = this.match(input);
    if (!holder || !this.active(holder, input) || holder.verification) return denied("invalid-lease");
    holder.visual = undefined;
    holder.stopEvidence = undefined;
    const { state, canonicalId, preflightSeq } = holder;
    if (state.intervention === "reconciliation-required") {
      return { ...denied(state.intervention), intervention: state.intervention, resultStatus: "needs_user_input",
        reasonCode: state.intervention, canResubmit: false, executionConfirmed: false };
    }
    if (!state.scenario || !trace || preflightSeq === undefined || trace.epoch !== holder.epoch) {
      return canonicalId ? this.reconcileTask(holder) : denied("missing-evidence");
    }
    if (this.options.health) {
      const current = await this.health(true);
      if (!this.active(holder, input) || holder.verification) return denied("invalid-lease");
      if (!current || !this.sameControl(holder, current) || !holder.checkedTarget || healthBlock(current))
        return this.reconcileTask(holder);
    }
    const calls = trace.calls.filter(c => c.seq > preflightSeq);
    holder.mcpCalls = trace.calls.filter(c => c.seq >= (holder.firstCallSeq ?? preflightSeq)).length;
    // A failed run_task may have no task_id, so sync_task must handle its receipt
    // directly. Never require a synthetic ID or attribute another route's failure.
    if (!canonicalId && holder.runParams && trace.cursor >= (holder.observedSeq ?? preflightSeq)) {
      const runs = calls.filter(call => call.name === "freefall_run_task");
      if (runs.length === 1 && runs[0].failed && this.matchesSubmission(holder, runs[0])) {
        return this.failedSubmission(holder, runs[0]);
      }
    }
    if (trace.cursor < (holder.observedSeq ?? preflightSeq) ||
        calls.some(c => c.transport !== holder.transport ||
          (c.name === "freefall_run_task" ? c.seq !== holder.boundSeq :
            !["freefall_tasks", "freefall_observe", "freefall_task_status", "freefall_decide"].includes(c.name))) ||
        (canonicalId && !calls.some(c => c.seq === holder.boundSeq))) return this.reconcileTask(holder);
    const frames = holder.frames ??= new Set();
    let previous = holder.observedSeq ?? preflightSeq;
    for (const call of calls) {
      if (call.seq <= previous) continue;
      previous = holder.observedSeq = call.seq;
      if (call.name === "freefall_observe") {
        this.inspectFrame(holder, call);
        if ((call.output as { label?: string } | null)?.label === "Waiting for you") {
          this.pause(holder, call.output);
        }
        const frame = observedFrame(call);
        if (frame) frames.add(frame.frameSeq);
      }
      if (call.name === "freefall_decide") {
        const prepared = holder.verificationPermit;
        if (!prepared || call.seq <= prepared.cursor || call.at < prepared.issuedAt || call.at > this.now() ||
            prepared.permit.expiresAt <= this.now() || !matchesDecisionInput(call.input, prepared.questions) || holder.state.intervention !== "none") {
          this.cancelPermit(holder);
          holder.decisionSeq = undefined;
          continue;
        }
        const { questions, healthOnly } = prepared;
        if (healthOnly) holder.preflightSeq = call.seq;
        if (call.failed) {
          this.recordModelError(holder, call.output, "verification");
          continue;
        }
        let answers;
        try { answers = parseOfficialDecisionAnswers(call.output); }
        catch { this.cancelPermit(holder); return denied("invalid-decision"); }
        const backend = answers.backend?.replace(/^gemini-decision:/, "gemini:");
        const expected = prepared.identity.provider + ":" + prepared.identity.model;
        const matching = answers.independentVisualVerified && (expected === "unknown:unknown" || backend === expected) &&
          answers.answers.length === questions.length && questions.every(q => answers.answers.filter(a =>
            a.name === q.name && a.kind === "predicate" && a.probability != null).length === 1);
        if (matching) this.lastDecisionBackend = DesktopQaDeciderProviderSchema.safeParse(backend).data;
        this.models.record(prepared.identity, { source: "answer", success: matching, backend: backend ?? null,
          elapsedMs: answers.latencyMs ?? undefined }, prepared.permit);
        holder.verificationPermit = undefined;
        holder.decisionSeq = !healthOnly && (matching || !answers.independentVisualVerified) ? call.seq : undefined;
      }
      if (!canonicalId || (call.name !== "freefall_task_status" && call.name !== "freefall_tasks")) continue;
      if (call.failed) return this.reconcileTask(holder, call.output);
      try {
        const list = call.name === "freefall_tasks" ? parseOfficialTaskList(call.output) : null;
        if (!list && call.input.id !== state.taskId) return this.reconcileTask(holder);
        const task = list ? list.find(t => t.task_id === canonicalId) : parseOfficialTaskRecord(call.output);
        if (!task || task.task_id !== canonicalId) return this.reconcileTask(holder, call.output);
        const status = classifyOfficialTaskStatus(task);
        if (list) {
          const running = list.filter(t => t.state === "queued" || t.state === "active");
          if (running.length === 1 && running[0].task_id === canonicalId) holder.stopEvidence = call.at;
          else if (running.length) return this.reconcileTask(holder);
        }
        if (holder.terminalSeq && (task.outcome ?? "missing") !== holder.state.taskOutcome) return this.reconcileTask(holder);
        holder.state = transitionDesktopQa(holder.state, { type: "record-task-status", task }).state;
        if (task.state === "stopped" || task.state === "done" && task.outcome !== "completed") {
          holder.stopReason ??= parseFreefallStopReason(task.notes) ?? undefined;
          if (holder.stopReason === "nothing-moved") holder.scrollResult = evaluateScrollResult({ commandResult: "no_change" });
          if (holder.stopReason || task.state === "stopped") this.guardRepeatedTask(holder);
        }
        if (status.canVerify && !holder.terminalSeq) {
          holder.terminalSeq = call.seq;
          holder.taskMs = Math.max(0, call.at - (calls.find(c => c.seq === holder.boundSeq)?.at ?? call.at));
        }
        if (!status.canVerify && status.status !== "queued" && status.status !== "running") {
          const intervention = holder.state.intervention;
          return { ...denied(intervention === "none" ? status.status : intervention), intervention, canResubmit: false,
            stopReason: holder.stopReason, rawTaskEvidence: holder.state.rawTaskEvidence,
            resultStatus: this.fallbackReport(holder)?.resultStatus };
        }
      } catch { return this.reconcileTask(holder, call.output); }
    }
    const after = observedFrame(calls.at(-1));
    const decision = calls.at(-2);
    const before = observedFrame(calls.at(-3));
    const questions = buildBatchVerificationQuestions(state.scenario.checkpoints.at(-1)!.requiredEvidence);
    if (before && after && decision?.name === "freefall_decide" && holder.decisionSeq === decision.seq && !decision.failed &&
        calls.at(-3)!.at <= decision.at && decision.at <= calls.at(-1)!.at &&
        calls.at(-1)!.at <= this.now() && this.now() - calls.at(-1)!.at <= 30_000 &&
        calls.at(-3)!.seq > (canonicalId ? holder.terminalSeq ?? Infinity : preflightSeq) &&
        matchesDecisionInput(decision.input, questions)) {
      try {
        const parsed = parseOfficialDecisionAnswers(decision.output);
        if (this.lastHealth && this.lastHealth.control.activeTaskCount !== 0) return this.reconcileTask(holder);
        if (holder.targetBundle && !await this.readTarget(holder, holder.targetBundle)) return denied("target-unavailable");
        if (!parsed.independentVisualVerified) holder.fallbackCount = 1;
        // A valid later observation can retire an earlier transient mask, but cannot
        // certify what the model saw between these two specific observations.
        if ([calls.at(-3), calls.at(-1)].some(frame =>
          (frame?.output as { privacy_masked?: boolean } | null)?.privacy_masked === true)) {
          holder.frameHealth = classifyFrameHealth({ trustedMask: true, coversAssertion: true });
        }
        holder.visual = { before, after, answers: parsed.answers };
        holder.verificationMs = Math.max(0, calls.at(-1)!.at - calls.at(-3)!.at);
        const now = this.clock();
        const delta = this.now() - calls.at(-3)!.at;
        if (holder.operationAt !== undefined && delta >= 0 && now - delta >= holder.operationAt &&
            freshVerificationFrames(holder, holder.visual)) holder.visibleAt ??= now - delta;
      } catch { return denied("invalid-decision"); }
    }
    return { status: holder.state.intervention === "none" ? "observed" : "blocked",
      taskOutcome: holder.state.taskOutcome, executionResult: holder.state.executionResult,
      intervention: holder.state.intervention, phase: holder.state.phase, confirmation: holder.state.confirmation,
      rawTaskEvidence: holder.state.rawTaskEvidence, stopReason: holder.stopReason,
      resultStatus: this.fallbackReport(holder)?.resultStatus, modelHealth: this.modelSnapshot(), canResubmit: false };
  }

  checkStop(input: DesktopQaIdentity & { observedTasks: z.infer<typeof DesktopQaObservedTasksSchema>; userTakeover?: boolean }) {
    this.reconcile();
    const holder = this.holder;
    if (!holder) return { allowed: false, reason: "invalid-lease" };
    if (input.userTakeover && this.match(input)) this.freeze(holder);
    if (this.turns.has(input.ownerAgentId) && this.currentTurn(input.ownerAgentId) !== input.turnId) {
      return { allowed: false, reason: "turn-mismatch" };
    }
    const allowed = canStopDesktopQaTask(holder.state, input, input.observedTasks, this.now(), input.userTakeover);
    if (!allowed.allowed) return allowed;
    if (holder.terminalSeq || holder.state.intervention !== "none" || holder.stopEvidence == null ||
        holder.stopEvidence < holder.state.boundAtMs! || holder.stopEvidence > this.now() ||
        this.now() - holder.stopEvidence > 10000) return { allowed: false, reason: "no-fresh-task-list" };
    holder.stopEvidence = undefined;
    return allowed;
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

  private fallbackReport(holder: Holder) {
    const state = holder.state;
    const taskStatus = state.executionResult === "stopped" ? "stopped" :
      state.executionResult === "completed" || state.taskOutcome === "missing" || state.phase === "next-batch" ? "done" : "blocked";
    return this.reportFor(holder, { taskStatus, targetMatches: holder.checkedTarget !== false,
      assertions: [], intervention: holder.preflightFailure === "missing-parameters" ? "needs-input" : undefined });
  }

  private reportFor(holder: Holder, report: Report) {
    const { state, policy } = holder;
    const scenario = state.scenario ?? holder.preflightScenario;
    if (!scenario) return;
    const fast = state.effectiveStrategy === "fast";
    const incomplete = fast && (state.phase !== "next-batch" || (report.postFrameSeq ?? -1) < (holder.settledFrameSeq ?? 0) ||
      Object.values(state.stepProgress).some((value) => value !== "executed" && value !== "verified"));
    const blocked = state.phase === "user-takeover" || state.phase === "blocked" || state.effectiveStrategy === "blocked";
    const unbound = !fast && !state.taskId;
    // Only accept actual host observations around the official decision. The
    // caller can veto via controls/evidence but cannot supply the decision itself.
    const visual = holder.visual;
    const elapsed = this.clock() - holder.acquiredAt + holder.queueWaitMs;
    const duration = (value?: number) => value === undefined ? { value: null, source: "unavailable" } as const :
      { value: Math.max(0, value), source: "plugin" } as const;
    const trusted = visual && report.controlsMatch === true && freshVerificationFrames(holder, visual) &&
      (!fast || visual.before.frameSeq >= (holder.settledFrameSeq ?? Infinity));
    const operationAt = holder.operationAt;
    const retries = state.retryCount;
    const fallback = Number(!!state.fallbackReason && state.effectiveStrategy === "explore") +
      (holder.fallbackCount ?? 0) + Number(!!this.decider(holder).fallbackReason);
    const taskMismatch = report.taskId !== undefined && report.taskId !== state.taskId;
    const base = this.lastHealth && this.snapshot(policy, false);
    const details = base && this.diagnostics(base);
    const health = base && details && { ...base, cliVersion: details.cliVersion, coreVersion: details.coreVersion,
      readerAxTrusted: details.readerAxTrusted, diagnosticCheckedAt: details.diagnosticCheckedAt };
    const result = evaluateDesktopQaReport(scenario, {
      ...report, runState: state, lunaVerification: trusted ? visual : undefined, health,
      targetPhase: holder.targetPhase, frameHealth: holder.frameHealth?.state === "unknown" ? undefined : holder.frameHealth,
      scrollResult: holder.scrollResult, stopReason: holder.stopReason, executionPath: holder.executionPath,
      modelHealth: this.modelSnapshot(), requestedDecider: DesktopQaDeciderProviderSchema.safeParse(holder.runParams?.decider).data ?? policy.decider,
      dryRun: this.lastHealth?.isDryRun || holder.preflightFailure === "dry-run",
      cancelled: holder.cancelled, permissionMissing: holder.preflightFailure === "permission-missing",
      assertions: report.assertions.filter(a => (a.source ?? "frame") !== "frame" || holder.frames?.has(a.frameSeq!)),
      taskStatus: state.executionResult === "stopped" ? "stopped" : blocked ? "blocked" :
        incomplete || unbound || taskMismatch ? "unknown" : report.taskStatus,
      initialFrameSeq: holder.initialFrameSeq, preFrameSeq: holder.preFrameSeq ?? 0,
      taskId: state.taskId, elapsedMs: elapsed,
      performanceReport: policy.performanceReport, requireLuna: true,
      metrics: {
        startupMs: duration(holder.startupMs), outerPlanCount: duration(holder.outerPlanCount),
        noProgressStreak: duration(holder.progress?.at(-1)?.noProgressStreak), settleTimeouts: duration(holder.settleTimeouts),
        quotaEvents: duration(holder.quotaEvents), rateLimitEvents: duration(holder.rateLimitEvents),
        planningMs: duration(holder.planningMs), verificationMs: duration(holder.verificationMs),
        recoveryMs: duration(holder.recoveryMs), freefallTaskMs: duration(holder.taskMs),
        mcpCalls: duration(holder.mcpCalls), mcpCallCount: duration(holder.mcpCalls),
        decisionTimeouts: duration(holder.decisionTimeouts), riskCheckTimeouts: duration(holder.riskTimeouts),
        riskTimeouts: duration(holder.riskTimeouts), firstAttemptPassed: { value: !retries && holder.recoveryMs === undefined, source: "plugin" },
        operationToVisibleMs: duration(operationAt != null && holder.visibleAt != null ? holder.visibleAt - operationAt : undefined),
        operationToVerifiedMs: duration(operationAt != null && trusted ? this.clock() - operationAt : undefined),
        executionMs: duration(holder.executionMs ?? holder.taskMs),
        queueWaitMs: { value: holder.queueWaitMs, source: "plugin" },
        batchCount: { value: state.batchCount, source: "plugin" },
        retryCount: { value: state.retryCount, source: "plugin" },
        fallbackCount: { value: fallback, source: "plugin" },
        requestedStrategy: { value: state.requestedStrategy, source: "plugin" },
        effectiveStrategy: { value: state.effectiveStrategy, source: "plugin" },
        fallbackReason: state.fallbackReason ? { value: state.fallbackReason, source: "plugin" } : { value: null, source: "unavailable" },
        ...(holder.settleWaitMs !== undefined ? { settleWaitMs: { value: holder.settleWaitMs, source: "plugin" } } : {}),
      },
    });
    return {
      ...result, targetPhase: holder.targetPhase, confirmation: state.confirmation,
      frameHealth: holder.frameHealth ?? result.frameHealth,
      requestedStrategy: state.requestedStrategy, effectiveStrategy: state.effectiveStrategy,
      fallbackReason: state.fallbackReason,
    };
  }

  private failureReason(holder: Holder, report?: ReturnType<typeof evaluateDesktopQaReport>): DesktopQaHealthSnapshot["blockedReason"] {
    const { state, preflightFailure } = holder;
    if (state.intervention !== "none") return state.intervention;
    if (report?.resultStatus === "cancelled") return "cancelled";
    if (preflightFailure === "launch-timeout" || holder.decisionTimeouts || holder.riskTimeouts ||
        holder.settleTimeouts || report?.reasonCode === "timeout") return "timeout";
    const preflight = DesktopQaHealthSnapshotSchema.shape.blockedReason.safeParse(preflightFailure);
    if (preflight.success) return preflight.data;
    if (report?.reasonCode === "blocked_by_quota") return "quota-exhausted";
    if (report?.actualDecisionBackend === "local") return "local";
    switch (report?.resultStatus) {
      case "blocked_by_permission": return "permission-missing";
      case "blocked_by_quota": return "quota-exhausted";
      case "target_unavailable": return "target-mismatch";
      case "blocked_by_confirmation": return "confirmation-denied";
      case "needs_user_input": return "needs-input";
      case "stopped_no_progress": return "stopped";
      default: return state.executionResult === "stopped" ? "stopped" : "verification-failed";
    }
  }

  private sample(holder: Holder, report?: ReturnType<typeof evaluateDesktopQaReport>) {
    const { state } = holder;
    if (!holder.policy.performanceReport || holder.sampled || !(state.scenario ?? holder.preflightScenario)) return;
    holder.sampled = true;
    const passed = report?.status === "passed";
    const reason = passed ? null : this.failureReason(holder, report);
    this.lastFailure = reason;
    const m = report?.metrics;
    if (this.legacyChecks.length === 100) this.legacyChecks.shift();
    this.legacyChecks.push(state.taskOutcome !== "missing" ? null : !passed ? "failed" :
      m?.firstAttemptPassed.value ? "first-pass" : "retry-pass");
    this.metrics.record({ passed, firstAttemptPassed: m?.firstAttemptPassed.value,
      queueWaitMs: holder.queueWaitMs, planningMs: holder.planningMs, startupMs: m?.startupMs.value,
      observationMs: m?.observationMs.value, executionMs: m?.executionMs.value, settleMs: holder.settleWaitMs,
      verificationMs: holder.verificationMs, recoveryMs: holder.recoveryMs,
      totalMs: report?.elapsedMs ?? this.clock() - holder.acquiredAt + holder.queueWaitMs,
      operationToVisibleMs: m?.operationToVisibleMs.value, operationToVerifiedMs: m?.operationToVerifiedMs.value,
      freefallTaskMs: holder.taskMs, plannerTurns: m?.plannerTurns.value, mcpCalls: holder.mcpCalls,
      batchCount: state.batchCount, retries: state.retryCount, riskTimeouts: holder.riskTimeouts,
      settleTimeouts: holder.settleTimeouts, outerPlanCount: holder.outerPlanCount,
      quotaEvents: holder.quotaEvents, rateLimitEvents: holder.rateLimitEvents,
      noProgressStreak: holder.progress?.at(-1)?.noProgressStreak, observedConfirmationCount: state.observedConfirmationCount,
      confirmationCount: m?.confirmationCount.value, resultStatus: report?.resultStatus, executionPath: report?.executionPath,
      actualDecisionBackend: m?.decisionBackend, actualPlanner: report?.actualPlanner, modelHealth: report?.modelHealth?.decider?.state,
      fallbackCount: m?.fallbackCount.value, decisionTimeouts: holder.decisionTimeouts,
      executionStrategy: state.effectiveStrategy, taskOutcome: state.taskOutcome === "missing" ? null : state.taskOutcome,
      verificationResult: report?.verificationResult ?? "blocked", decisionBackend: m?.decisionBackend.value == null ? null :
        { value: m.decisionBackend.value, source: "freefall" },
      decisionLatencyMs: m?.decisionLatencyMs.value == null ? null :
        { value: m.decisionLatencyMs.value, source: "freefall" }, failureReason: reason });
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
    this.sample(holder, report);
    if (report.status === "passed") {
      holder.state = { ...state, phase: "verified",
        stepProgress: Object.fromEntries(Object.keys(state.stepProgress).map((id) => [id, "verified"])) };
    }
    let workflowSaved = false;
    if (this.store && workflow && policy.reuseWorkflows && policy.enabled && this.active(holder, input)) {
      const passed = report.status === "passed";
      const evidence = input.stepEvidence ?? [];
      const validExplore = !state.batchCount && passed && report.lunaVerification === "passed" && evidence.every(({ frameSeq }) =>
        holder.frames?.has(frameSeq) && frameSeq > holder.initialFrameSeq! && frameSeq <= input.report.postFrameSeq!) &&
        extractCandidateWorkflowFromExplore(workflow, evidence);
      const fastPassed = state.effectiveStrategy === "fast" && passed;
      if (fastPassed || validExplore || (workflow.successCount && (!passed || workflow.invalidSteps.length))) {
        const succeeded = !!(fastPassed || validExplore);
        const updated = recordWorkflowExecution(workflow, succeeded, report.elapsedMs);
        if (succeeded) {
          updated.lastVerifiedAt = this.now();
          updated.steps = updated.steps.map(step => ({ ...step, verificationStatus: "verified" }));
        }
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
      holder.cancelled = input.reason === "cancelled";
      const report = holder.verification ?? (input.report ? this.reportFor(holder, input.report) : this.fallbackReport(holder));
      this.sample(holder, report);
      this.drop(input.externalTaskStillRunning);
      this.reconcile();
      return { status: "released", ...(report ? { report } : {}) } as const;
    }
    const index = this.queue.findIndex((ticket) => ticket.ownerAgentId === input.ownerAgentId &&
      (input.turnId === undefined || input.turnId === ticket.turnId));
    if (index < 0 || input.leaseToken) return denied("invalid-lease");
    this.resources.cancel(input.ownerAgentId);
    this.queue.splice(index, 1);
    return { status: "withdrawn" } as const;
  }

  getProtectedAgentIds(): ReadonlySet<string> {
    return this.resources.getProtectedAgentIds();
  }

  deviceAcquire(ownerAgentId: string, turnId: string | null, device: QaDeviceResource, idleConfirmed = false) {
    if (this.disposed || !this.isEnabled()) return denied("desktop-qa-disabled");
    this.reconcile();
    if (!this.currentTurn(ownerAgentId)?.trim()) return denied("missing-turn-id");
    if (this.currentTurn(ownerAgentId) !== turnId) return denied("turn-mismatch");
    try { device = normalizeQaDevice(device); } catch { return denied("invalid-device"); }
    const prior = this.devices.get(ownerAgentId);
    if (prior && (prior.turnId !== turnId || !isDeepStrictEqual(device, prior.device))) return denied("already-requested");
    if (!prior) {
      if (this.resources.status(ownerAgentId).status !== "idle") return denied("already-requested");
      this.resources.acquire({ ownerAgentId, desktopLock: false, deviceResource: device });
      this.devices.set(ownerAgentId, { turnId, device });
    }
    const current = this.resources.status(ownerAgentId);
    if (current.status === "queued" || current.status === "idle") return current;
    const lease = prior && current.status === "recovering" && idleConfirmed
      ? this.resources.finishRecovery(current) : this.resources.renew(current);
    return lease ? { status: lease.status, leaseToken: lease.leaseToken, expiresAt: lease.expiresAt,
      renewAfterMs: this.renewAfterMs } : denied("invalid-lease");
  }

  deviceRelease(ownerAgentId: string, turnId: string | null, leaseToken?: string, uncertain = false) {
    const prior = this.devices.get(ownerAgentId);
    const lease = this.resources.status(ownerAgentId);
    if (!prior || turnId !== prior.turnId || lease.status === "idle") return denied("invalid-lease");
    if (lease.status === "queued" && !leaseToken) this.resources.cancel(ownerAgentId);
    else if (lease.status === "queued" || lease.leaseToken !== leaseToken ||
        !this.resources.release(lease, { recovering: uncertain })) return denied("invalid-lease");
    this.devices.delete(ownerAgentId);
    return { status: "released" } as const;
  }

  private confirmIdle(holder: Holder) {
    if (holder.resource.status === "recovering") {
      const next = this.resources.finishRecovery(holder.resource);
      if (!next) return false;
      holder.resource = next;
      holder.expiresAt = next.expiresAt;
    }
    this.recovery = undefined;
    return this.resources.isHeld(holder.resource);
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
    if (this.disposed) return;
    const previous = this.turns.get(agentId);
    if (previous !== undefined && previous !== turnId) this.clearAgent(agentId, previous);
    this.turns.set(agentId, turnId);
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
    if (this.queue.some(matches) || (this.devices.has(agentId) && (turnId === undefined || this.devices.get(agentId)?.turnId === turnId))) {
      this.resources.cancel(agentId);
      this.devices.delete(agentId);
    }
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

  reset(modelChanged = false) {
    for (const id of this.resources.getProtectedAgentIds()) this.resources.cancel(id);
    this.devices.clear();
    this.queue = [];
    this.drop();
    if (modelChanged) {
      this.models.clear();
      this.lastDecisionBackend = undefined;
    }
    this.metrics.clear();
    this.lastHealth = undefined;
    this.legacyChecks.length = 0;
    this.lastFailure = null;
    this.reconcile();
  }

  dispose() {
    this.disposed = true;
    this.reset(true);
    this.stoppedTasks.clear();
    this.resources.dispose();
    this.turns.clear();
    this.spent.clear();
    this.recovery = undefined;
  }
}
