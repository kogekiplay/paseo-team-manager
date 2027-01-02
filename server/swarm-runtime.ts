import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { findSelectableModel, resolvePresetMembers, type ResolvedTeamMember } from "../shared/catalog-defaults.ts";
import {
  swarmPoolMutateInputSchema, swarmPoolDecideInputSchema, swarmPoolDetailInputSchema, swarmPoolDetailOutputSchema,
  type SwarmPoolMutateInput, type SwarmPoolMutateOutput, type SwarmPoolDecideInput, type SwarmPoolDecideOutput,
  type SwarmPoolDetailInput, type SwarmPoolDetailOutput,
  RosterSwarmProgressSchema, swarmUpdatesEventSchema, WorkspaceSwarmBoardSummarySchema, SwarmAutoDispatchReasonCodeSchema,
  type SessionCapabilitiesSummary, type SwarmUpdatesEvent, type WorkspaceSwarmBoardCounts,
  type WorkspaceSwarmTaskSummary, createSwarmWaitingRefResolver, type SwarmWaitingRef, type SwarmBriefDecisionInput,
  SWARM_POOL_PROJECTION_VERSION, type SwarmChangedSection, type SwarmEventsInput, type SwarmChangesInput,
  type SwarmAutoDispatchRuntimeStatusOutput, type WorkspaceSwarmBoardSummary, type SwarmDashboardProjectionV1,
} from "../shared/contracts.ts";
import { readLabelValue, readTeamEnabled, resolveEffectiveTeamConfig, resolveSessionIdentity, type SessionIdentity } from "../shared/policy.ts";
import { computeTeamSyncFingerprint, LABEL_KEYS, METADATA_KEYS, normalizeDirectoryPath, PARENT_AGENT_ID_LABEL, PLUGIN_ID, type TeamSettingsValues } from "../shared/settings.ts";
import {
  currentSwarmSubmissions, isActiveSwarmClaim, swarmPoolWriteFields, writeSwarmPool, type SwarmClaim, type SwarmParticipation,
  swarmInputIssues, swarmTaskConflict, swarmVersionConflict, type SwarmFailure,
  MAX_SWARM_RECENT_POOL_RECEIPTS, MAX_SWARM_SNAPSHOT_BYTES, SWARM_SNAPSHOT_WARNING,
  claimSwarmFilesWithReplay, releaseSwarmFiles, type SwarmClaimReplayCache, sendBackSwarmTask, settleSwarmItem,
  settleSwarmReturnedWorktree, setSwarmBrief, decideSwarmBrief, ruleSwarmFinding,
  claimSwarmTask, createSwarmBoard, detectSensitiveSwarmSecret, findSwarmOperation, MAX_SWARM_PLAN_OPERATION_DIGESTS, SWARM_SNAPSHOT_RETENTION_MS,
  compactSwarmReadPage, postSwarmMessage, readSwarmBoardView, registerSwarmTasks, resolveSwarmItem, sanitizeSwarmText, updateSwarmTask,
  type SwarmActor, type SwarmBoard, type SwarmBoardError, type SwarmBoardWriteResult, type SwarmOperationReceipt, type SwarmTask,
} from "../shared/swarm-board.ts";
import {
  bindSwarmReservation, consumeSwarmReservation, computeSwarmAuthoritativeCapacity, computeSwarmProtectedAgentIds,
  fitsSwarmCapacity, holdsSwarmDispatchSlot, indexSwarmBindingEvidence, measureCapacity, measureSwarmBusyCapacity,
  reconcileSwarmReservations, releaseSwarmReservation, reserveSwarmSlots,
  resolveSwarmReservationDeadline, DEFAULT_SWARM_MANUAL_RESERVATION_TTL_MS,
  type SwarmAuthoritativeCapacity, type SwarmCapacityInput, type SwarmLiveAgent,
  type SwarmReservation, type SwarmReservationLedger, type SwarmReservationRequest,
} from "../shared/swarm-capacity.ts";
import {
  computeSwarmPoolPolicyGeneration, resolveSwarmPoolPolicy, SWARM_POOL_PROTOCOL_VERSION,
  DEFAULT_LEAD_MAX_HELPERS, isCommanderSwarmPoolChild, isProviderIncludedInSwarm, resolveEffectiveMemberConcurrency,
  resolveSwarmManagedTotalCap, resolveSwarmModeState, type SwarmMaxDepth,
} from "../shared/swarm-mode.ts";
import {
  hasSwarmBatchConflict, buildSwarmNativeDispatchSpec, containsPrivateDiagnostic, detectSensitiveSwarmUrlUserinfo,
  effectiveSwarmSeatCandidate, expandSwarmPlanInput, findResolvedPoolCandidateIndex, isSwarmMemberDispatchable,
  matchesSwarmSeatCandidate, redactSwarmReadableText, resolveSwarmCandidate, resolveSwarmSeatCandidate,
  SWARM_TICKET_LABEL_KEY, type SwarmDispatchResultItem, type SwarmPlanTaskSpec, type SwarmPoolTarget,
  isSafeSwarmPublicId, isSensitiveSwarmIssue, sanitizeSwarmHint, sanitizeSwarmPublicSummary, sanitizeSwarmReadableMessage,
  sanitizeSwarmReadableSummary, sensitiveSwarmTextReason,
  serializeSwarmPlanRequest, validateSwarmTaskDag, type ExpandedSwarmTask, type SwarmNativeDispatchSpec,
} from "../shared/swarm-plan.ts";
import {
  buildSwarmRootTree, collectSwarmAncestorIds, parseSwarmAgentMarkers, parseSwarmWorkerMarkers, SWARM_WORKER_LABEL_KEYS,
  resolveSwarmCapabilities, SWARM_LABEL_KEYS, SWARM_METADATA_KEYS, type SwarmWorkerMarkers,
  type SwarmScopeAgentRecord, type SwarmRunMember, type SwarmManualBindingRecord,
} from "../shared/swarm-scope.ts";
import { evaluateSwarmWatchdog, type SwarmWatchdogAgent } from "../shared/swarm-watchdog.ts";
import {
  resolveSwarmWorkerBinding, consistentSwarmMarkers, hasDetachedMemberMarkers, hasSwarmMarkers, readAgentBounded, readSwarmTicket, canonicalSwarmLabels, resolveSwarmBinding, stripSwarmMarkers, swarmServerId,
  SWARM_GENERATION_LABEL, SWARM_ROOT_LABEL, type SwarmCreateRequest,
} from "./hooks.ts";
import type { HostAgent, HostPaseoApi } from "./paseo-types.ts";
import type { ProviderCatalogReadResult } from "./provider-catalog-cache.ts";
import {
  boundedRead, buildSwarmActorFromContext, nextSwarmScanSeq, noteSwarmCloseBoundary, noteSwarmEvictionBoundary,
  normalizeAgent, resolveLiveSwarmContext, toSwarmCapacityAgents,
  resolveCreationParentRoot, scanConsistentSwarmHostAgents, verifySwarmRootAncestors, type LiveSwarmContext,
  type SwarmHostAgentRecord, type SwarmHostScanResult,
} from "./swarm-scope.ts";
import { findSwarmFileConflicts, isSwarmLockActive, usesSwarmClaimLocks } from "../shared/swarm-claims.ts";
import { buildSwarmBrief, checkSwarmBriefPlan, summarizeSwarmBrief, type SwarmBrief, type SwarmBriefFields } from "../shared/swarm-brief.ts";
import { readSwarmEvents, readSwarmJournal, type SwarmEvent, type SwarmEventQuery, type JournalWarning } from "./swarm-journal.ts";
import {
  computeSwarmEndedAlerts, computeSwarmWakeRoutes, isSwarmTurnPaused, projectSwarmDependencies, projectVisibleSwarmEvents,
  projectVisibleSwarmMessages, SWARM_DOORBELL_LIMITS, swarmClaimTicket, type SwarmRoutingMember, type SwarmRoutingContext,
  type SwarmWakeResult,
} from "../shared/swarm-routing.ts";
import { deriveSwarmEvents, isSwarmCancellation, MAX_SWARM_EVENT_SUMMARY_CHARS, TASK_CANCELLED, type SwarmEventDraft } from "../shared/swarm-events.ts";
import {
  initialSwarmDeliveryState, isUnsettledAssignment, swarmDeliveryKey, SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES,
  type SwarmRuntimePrivateState, type SwarmDispatchJob, type SwarmCapacityDeferral, type SwarmDeliveryState,
} from "../shared/swarm-runtime-state.ts";
import { hasUnsettledParentAlerts, hasUnsettledSwarmDispatch, swarmPrivateFields } from "./swarm-snapshot-compat.ts";
import {
  buildSwarmDispatchJob, consumeSwarmCreate, matchesSwarmDispatchGeneration, swarmDispatchGenerations, swarmOpenReceipt,
  SwarmDispatchCoordinator, stageSwarmDispatch, stageSwarmDispatchAlert, swarmDispatchRecoveryDeadline,
  setSwarmWorktreeTitle, swarmDispatchResult, workspaceDispatchHint, SWARM_LAUNCH_DIGEST_KEY, type SwarmDispatchGenerations,
} from "./swarm-dispatch.ts";
import {
  withSwarmReceiptProbe, swarmDispatchDeadline, currentSwarmDispatch, currentSwarmWorkerDispatch, workspaceCreationRefusals,
} from "./swarm-dispatch-recovery.ts";
import { evaluateSwarmLaunchPolicy, verifySpawnedAgentAgainstPolicy,
  type SwarmLaunchDecision, type SwarmLaunchPolicyInput } from "./swarm-launch-policy.ts";
import { reachedSwarmClaimLimit, settleSwarmTask, sendBackSwarmPoolTask, updateSwarmClaim } from "../shared/swarm-assignment.ts";
import {
  approveSwarmTask, cancelSwarmTask, enqueueSwarmTasks, postSwarmTasks, proposeSwarmTasks, rejectSwarmTask,
  rankSwarmPoolTasks, reprioritizeSwarmTask, splitSwarmTask,
} from "../shared/swarm-task-pool.ts";
import {
  reconcileSwarmWorkerPool, transitionPoolWorker, type PoolWorker, type SwarmWorkerPool,
} from "../shared/swarm-worker-pool.ts";
import {
  formatSwarmWorkerTitle, isSwarmResourceNotFound, needsSwarmWorkerRecovery, pendingAuthorizationWorkerIds,
  retireFailedSwarmWorkers, stageSwarmWorkerDispatch, swarmWorkerDispatchIdentity,
  type SwarmWorkerDispatchState, type SwarmWorkerDispatchJob, type SwarmWorkerOpenRequest,
} from "./swarm-worker-dispatch.ts";
import {
  pendingSwarmWorkers, rankSwarmWorkerSeats, SwarmPoolScheduler, type SwarmRotationSeat, type SwarmSchedulerHost, type SwarmSchedulerPatch,
  type SwarmSchedulerRoot, type SwarmWorkerEvidence,
} from "./swarm-scheduler.ts";
import {
  isActiveSwarmWorkspace, substituteRebootDevice, verifyExistingSwarmWorkspace, verifySwarmCheckoutIdentity,
  type SwarmWorkspaceResult,
} from "./swarm-workspace.ts";
import {
  confirmSwarmExit, currentSwarmExit, isSwarmAgentBusy, needsDrainingProbe, pendingParentAlert, residentExit,
  retireSwarmExitAlerts, retireSwarmTaskWakes,
  stageSwarmParentAlert, SwarmDoorbell, swarmExitReported, swarmMemberDeliveryKey, type SwarmDoorbellAgentState,
} from "./swarm-doorbell.ts";
import { captureSwarmTurnOrigin, inspectSwarmTurnOutput, type SwarmTurnErrorCode } from "./swarm-turn-error.ts";
import {
  PERMISSION_RETRY_MS, SwarmPermissionAlerts, type SwarmPermissionRequest, type SwarmPermissionResolution,
} from "./swarm-permission.ts";
import { evaluateSwarmStall, isAllSwarmTasksTerminal, pauseSwarmReview } from "./swarm-stall.ts";
import {
  committedWriteFailure, WorkspaceClaimCoordinator, type WorkspaceClaimLease, type WorkspaceClaimRoot,
  projectWorkspaceClaimRoot, workspaceClaimIds,
} from "./workspace-claim-coordinator.ts";
import {
  fileName as swarmSnapshotFileName, InvalidSwarmSnapshotError, SwarmStore, hasPendingSwarmRuntimeWork,
  type SwarmRootRuntimeState, type SwarmRootPatch, type SwarmStoreOptions, type SwarmStoreResult,
} from "./swarm-store.ts";
import {
  swarmBoardInputSchema, swarmPlanInputSchema, type SwarmBoardInput, type SwarmPlanToolInput,
} from "./swarm-tools.ts";
import { claimDetails, evidenceNotice, taskDependencies, taskIndexEntry } from "./swarm-board-read.ts";
import { SwarmWatchdogRetry, SwarmWatchdogScheduler } from "./swarm-watchdog.ts";
import { queueCommanderWrite, readToolCatalog, type CatalogCache } from "./tools.ts";
import { buildSwarmDashboardProjection, projectSwarmBoardSnapshot, swarmMessageReviewFields } from "./swarm-dashboard.ts";

const turnOutcomePriority = { completed: 0, canceled: 1, failed: 2 };
const deterministicDispatchErrors = new Set([
  ...workspaceCreationRefusals.values(), "BASE_BRANCH_NOT_FOUND", "WORKSPACE_SETUP_BLOCKED",
  "WORKSPACE_CREATE_UNAUTHORIZED", "MODE_CEILING_EXCEEDED", "TOOL_DISABLED", "PROVIDER_UNAVAILABLE",
  "AGENT_CREATE_FAILED", "AGENT_CREATE_REJECTED", "PERMISSION_DENIED", "INVALID_ARGUMENT",
  "BRANCH_CONFLICT", "BRANCH_MISMATCH", "INVALID_WORKTREE_REQUEST", "CHECKOUT_UNVERIFIED", "NOT_WORKTREE", "PARENT_MISMATCH",
]);
type TurnOutcome = keyof typeof turnOutcomePriority;
interface TurnGeneration {
  sessionSeq?: number;
  deliveryKey?: string;
  hostTurnId?: string;
  finishing?: Promise<void>;
  userMessageAtStopMs?: number;
}

function userMessageTime(value: string | null | undefined) {
  // null is a known empty history. Older hosts can omit the field entirely.
  if (value === null) return 0;
  const time = Date.parse(value ?? "");
  return Number.isFinite(time) ? time : undefined;
}

function nextTurnGeneration(prior: TurnGeneration | undefined, sessionSeq?: number, deliveryKey?: string) {
  const generation: TurnGeneration = { sessionSeq, deliveryKey };
  if (prior && deliveryKey && prior.deliveryKey === deliveryKey && prior.sessionSeq === sessionSeq) {
    generation.userMessageAtStopMs = prior.userMessageAtStopMs;
  }
  return generation;
}

const launchRejectionMessages = {
  RESERVATION_EXPIRED: "工单已超时，请用新的 operationId 重新调用 team_swarm_plan，勿重试旧工单。",
  TICKET_ALREADY_USED: "工单已使用，无法重复创建智能体。",
  TICKET_NOT_FOUND: "当前运行中未找到此工单。",
  TARGET_MISMATCH: "创建请求的 provider 或 workspace 与工单不一致。",
  WORKER_VERIFICATION_UNAVAILABLE: "暂时无法核实当前工人的运行和会话信息，请稍后重发消息。",
  WORKER_MODEL_CHANGED: "工人的模型或提供方已变更，请恢复派发时的模型和提供方后重发消息。",
  WORKER_TOOLS_CHANGED: "工人的工具权限已变更，请恢复派发时的工具权限后重发消息。",
} as const;
export type SwarmLaunchRejectReason = keyof typeof launchRejectionMessages;

export class SwarmLaunchRejected extends Error {
  constructor(reason?: SwarmLaunchRejectReason) {
    super(typeof reason === "string" && Object.hasOwn(launchRejectionMessages, reason)
      ? `SWARM_LAUNCH_MISMATCH: ${reason} ${launchRejectionMessages[reason]}`
      : "SWARM_LAUNCH_MISMATCH");
  }
}

export class SwarmPlanRequiredError extends Error {
  readonly code = "SWARM_PLAN_REQUIRED";

  constructor() {
    super("SWARM_PLAN_REQUIRED: Swarm 强制派发模式已开启，禁止直接调用 create_agent 创建子智能体。" +
      "请先调用 team_swarm_plan 规划任务，由服务端自动派发，或仅按返回的非空 dispatches 手动创建。" +
      "如需临时关闭，请在设置或团队面板关闭「强制仅走 Swarm 派发」。");
    this.name = "SwarmPlanRequiredError";
  }
}

export class SwarmDispatchVerificationError extends Error {
  readonly code = "SWARM_DISPATCH_VERIFICATION_UNAVAILABLE";

  constructor(reason = "暂时无法核实本机父会话或 Lead 派发绑定") {
    super(`SWARM_DISPATCH_VERIFICATION_UNAVAILABLE: ${reason}，请稍后重试。`);
    this.name = "SwarmDispatchVerificationError";
  }
}

export class BriefConfirmationRequired extends Error {
  constructor(code: "BRIEF_CONFIRMATION_REQUIRED" | "BRIEF_VERIFICATION_UNAVAILABLE" = "BRIEF_CONFIRMATION_REQUIRED") {
    super(code);
  }
}

// The ancestry resolver looks up each trusted ancestor before refreshing it. A damaged
// snapshot can only be identified by hashing that ancestor, never by its payload.
class BriefParentIndex extends Map<string, string> {
  private readonly serverId: string;
  private readonly corruptKeys: ReadonlySet<string>;

  constructor(serverId: string, corruptKeys: ReadonlySet<string>) {
    super();
    this.serverId = serverId;
    this.corruptKeys = corruptKeys;
  }

  override get(agentId: string) {
    if (this.corruptKeys.size && this.corruptKeys.has(swarmSnapshotFileName(this.serverId, agentId))) {
      throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE");
    }
    return super.get(agentId);
  }
}

export interface SwarmRuntimeServiceOptions extends SwarmStoreOptions {
  store?: SwarmStore;
  watchdog?: SwarmWatchdogScheduler;
  permissionReconcileMs?: number;
  getSettings: () => TeamSettingsValues;
  isReady: () => boolean;
  homeDir: string;
  catalogCache?: CatalogCache & {
    refreshDetailed?(paseo: HostPaseoApi, options: {
      cwd: string; forceRefresh: true; modelRecovery: AbortSignal;
    }): Promise<ProviderCatalogReadResult>;
  };
  getDesktopProtectedAgentIds?: () => ReadonlySet<string>;
  getPendingWakeupAgentIds?: (serverId: string, rootCommanderId: string) => ReadonlySet<string>;
  getOpenSeq?: (agentId: string) => number | undefined;
  needsWorkerBoard?: (agentId: string) => boolean;
  getAgentCapabilities?: (agentId: string) => SessionCapabilitiesSummary | undefined;
  renameWorkerTitle?: (
    paseo: HostPaseoApi, serverId: string, agentId: string, title: string, previousTitle?: string | null,
  ) => Promise<void>;
}

export interface SwarmRootReadOptions {
  signal?: AbortSignal;
  workspaceId?: string;
  /** Dashboard reads may observe a sleeping Root without recovery. */
  allowClosedRootRead?: boolean;
  scanResult?: SwarmHostScanResult;
  pendingWakeupAgentIds?: ReadonlySet<string>;
  dashboardVersion?: 1;
  /** The workspace panel shares V1 message redaction and truncation, including for older clients. */
  publicMessagesOnly?: boolean;
}

interface WorkspaceBoardDirectory {
  agentsById: Map<string, LiveSwarmContext["root"]>;
  titleDirectory: Map<string, { id: string; title?: string | null; status: string }>;
  pendingWakeupAgentIds: ReadonlySet<string>;
}

interface WorkspaceBoardSnapshot extends WorkspaceBoardDirectory {
  state: SwarmRootRuntimeState;
  summary: WorkspaceSwarmBoardSummary;
  dashboard?: SwarmDashboardProjectionV1;
}

interface EmptyWorkspaceBoardSnapshot extends WorkspaceBoardDirectory {
  serverId: string;
  state: null;
  summary: null;
  dashboard: SwarmDashboardProjectionV1;
  authoritativeCapacity: SwarmAuthoritativeCapacity;
}

export interface SwarmCaller {
  id: string;
  identity?: SessionIdentity;
  title?: string | null;
  openSeq?: number;
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  parentAgentId?: string | null;
  background?: boolean;
  archivedAt?: string | null;
  parentServerId?: string | null;
}

export interface SwarmOpenRequest extends Omit<SwarmScopeAgentRecord, "id" | "status"> {
  capabilities?: SwarmWorkerOpenRequest["capabilities"];
  agentId: string;
  cwd?: string | null;
  purpose: "interactive" | "history";
  reason: "create" | "resume" | "refresh" | "import";
  provider: string;
  workspaceId: string | null;
}

interface SwarmOpenContext {
  root: SwarmScopeAgentRecord;
  parent: SwarmScopeAgentRecord;
  maxDepth: SwarmMaxDepth;
  signal?: AbortSignal;
  openSeq?: number;
}

type SwarmOpenAuthorization =
  | { authorized: false; rejectReason?: SwarmLaunchRejectReason; ordinaryMember?: boolean }
  | { authorized: true; recordTools?: () => Promise<boolean>; binding:
      NonNullable<ReturnType<typeof resolveSwarmBinding>> | {
        roleKind: "worker" | "helper"; depth: 1 | 2; workerId: string; workerEpoch: number;
        task: { taskId?: string; roleId: string };
      }; status: "active" | "draining" };

type RuntimeCode = Extract<SwarmStoreResult, { ok: false }>["code"]
  | "COMMANDER_WAKE_FAILED"
  | "SWARM_INACTIVE" | "TEAM_DISABLED" | "FORBIDDEN_ROLE" | "DEPTH_EXCEEDED" | "CAPACITY_EXCEEDED"
  | "CATALOG_STALE" | "PROVIDER_SCOPE" | "UNRESOLVED_MODEL" | "BATCH_CONFLICT" | "FANOUT_LIMIT" | "INVALID_TARGET" | "INVALID_WORKSPACE"
  | "INVALID_CLAIM_PATH" | "INVALID_INPUT" | "HOST_UNAVAILABLE" | "ABORTED" | "RESERVATION_UNAVAILABLE" | "WORKSPACE_SETUP_BLOCKED"
  | Extract<SwarmLaunchDecision, { allowed: false }>["code"];
type MissingModel = { roleId: string; provider: string; model: string };
export interface SwarmRuntimeFailure extends SwarmFailure {
  code: RuntimeCode;
  missingModels?: MissingModel[];
  latestTask?: SwarmBoardError["latestTask"];
  authoritativeCapacity?: SwarmAuthoritativeCapacity;
}

function fail(code: RuntimeCode, hint?: string): SwarmRuntimeFailure {
  return hint ? { ok: false, code, hint } : { ok: false, code };
}

// Only this object identity means the scan lost the race before any transaction work.
// All semantic conflicts, including store CAS failures, have independent identities.
const STALE_SCAN = Object.freeze(fail("VERSION_CONFLICT"));
const MAX_SCAN_REFRESHES = 3;
// Paseo's plugin RPC expires at 30s. Leave time for fresh discovery, the
// catalog and the original operation.
const ANCESTOR_RELOAD_TIMEOUT_MS = 12_000;
const MAX_CLOSED_AGENTS = 4096;
const MAX_INTERRUPTED_TURN_READS = 5;
const STARTUP_RESUME_GRACE_MS = 5 * 60_000;

function inputFailure(issues: readonly z.core.$ZodIssue[]): SwarmRuntimeFailure {
  const sensitive = issues.filter(isSensitiveSwarmIssue);
  if (sensitive.length) return { ...fail("SENSITIVE_CONTENT_REJECTED"), issues: swarmInputIssues(sensitive) };
  const code = issues.some(issue => issue.code === "too_big") ? "PAYLOAD_TOO_LARGE" : "INVALID_INPUT";
  return { ...fail(code), issues: swarmInputIssues(issues) };
}

function invalidField(field: string, reason: string): SwarmRuntimeFailure {
  return { ...fail("INVALID_INPUT", reason), issues: [{ field, reason }] };
}

function invalidPlan(input: SwarmPlanToolInput, actor: SwarmActor) {
  const index = input.tasks?.findIndex(task => task.parentTaskId && task.parentTaskId !== actor.leadTaskId) ?? -1;
  if (index >= 0 || (input.fanout?.parentTaskId && input.fanout.parentTaskId !== actor.leadTaskId)) {
    return invalidField(index >= 0 ? `tasks.${index}.parentTaskId` : "fanout.parentTaskId", "请省略 parentTaskId，由服务端按当前指挥关系填写。");
  }
  return input.fanout ? invalidField("fanout", "请检查 targets 是否重复，缩短展开后的标题和目标并核对分支名。")
    : invalidField("tasks", "请使用唯一的 taskId、有效的分支名和工作区相对写入范围。");
}

// Every field was checked on its own. A shared goal or a fanout template joins two of them, which can complete a secret.
function sensitivePlanText({ fanout }: SwarmPlanToolInput, task: PlanTask, index: number): SwarmRuntimeFailure | undefined {
  for (const field of ["title", "goal"] as const) {
    const reason = sensitiveSwarmTextReason(task[field]);
    if (!reason) continue;
    const source = field === "title" ? "fanout.titlePrefix" : "fanout.goalTemplate";
    return { ...fail("SENSITIVE_CONTENT_REJECTED"), issues: [{ field: fanout ? source : `tasks.${index}.${field}`, reason }] };
  }
}

type CapacityScope = Omit<SwarmCapacityInput, "reservations" | "currentGeneration" | "nowMs">;
type TrackedScan = { context?: LiveSwarmContext };
type DiscoveryOptions = SwarmRootReadOptions & {
  tracking?: TrackedScan;
  /** Collects the caller's sleeping parents. The returned context shows them as idle, so it only proves membership. */
  sleeping?: Set<string>;
  /** The open hook verifies an existing assignment from the perspective of its possibly sleeping parent. */
  resumingParent?: boolean;
};
type CloseEvidence = { scanSeq: number; atMs: number };
type DrainRoot = SwarmCaller & { cwd?: string | null; workspaceId?: string | null; identityKnown?: boolean };
interface RootView extends CapacityScope {
  context: LiveSwarmContext;
  scanSeq: number;
  registeredAt: ReadonlyMap<string, number>;
  paseo: HostPaseoApi;
  localServerId: string;
  workspaceId: string | null;
  root: LiveSwarmContext["root"];
  catalog: ProviderCatalogReadResult;
  watchdogAgents: SwarmWatchdogAgent[];
  liveAgentsById: Map<string, SwarmLiveAgent>;
  depthOverflowAgentIds: readonly string[];
  providerScopeLimited: boolean;
  pendingWakeupAgentIds: ReadonlySet<string>;
  stallDeadlineMs?: number | null;
  heldAgentIds?: ReadonlySet<string>;
  heldDeadlineMs?: number;
}
type DiscoveredRoot = LiveSwarmContext & {
  teamSyncFingerprint?: string;
  openSeqs?: { root: number | undefined; caller: number | undefined };
  checkedWorktrees?: ReadonlyMap<string, {
    checked: ReadonlySet<string>;
    workspace: Awaited<ReturnType<typeof readTargetWorkspace>>;
  }>;
};
type PreparedRoot = SwarmDispatchGenerations & {
  context: DiscoveredRoot;
  catalog: ProviderCatalogReadResult;
  members: Map<string, ResolvedTeamMember>;
  missingModels?: MissingModel[];
  view: RootView;
  current: boolean | null; // null when the host could not refresh the commander.
  startPool?: boolean;
  workspaceId?: string;
};
type PlanSource = "direct" | "swarm" | "manager_scale";
type PlanTask = ExpandedSwarmTask & { parentTaskId: string | null; workspaceId: string | null };
type NativeCreate = Extract<SwarmNativeDispatchSpec, { kind: "worktree" | "create" }>;
export type SwarmDispatch = NativeCreate & {
  reservationId: string;
  expiresAtMs: number;
  subscribeAgentParams: { agentId: string };
};

const MAX_CACHED_AGENT_TITLES = 1024;
const CONFIRMED_RENAME_GRACE_MS = 30_000;
const MAX_SUPERSEDED_TITLES = 16;
type DispatchWindow = { activatedAt: number | null; expiresAt: number | null };
type DispatchStatusListener = (status: SwarmAutoDispatchRuntimeStatusOutput | null) => void;

export function safeSessionTitle(raw?: string | null) {
  // A host title can be an error. Treat an unsafe value as a title clear, including on a cached row.
  if (typeof raw !== "string" || redactSwarmReadableText(raw) !== raw) return null;
  const line = raw.replace(/\s+/gu, " ").trim();
  if (!line || containsPrivateDiagnostic(line)) return null;
  const title = sanitizeSwarmReadableMessage(line, 160).trimEnd();
  return title === "[REDACTED]" ? null : title;
}

function rootKey(serverId: string, rootCommanderId: string) {
  return JSON.stringify([serverId, rootCommanderId]);
}

function workerBranchName(taskId: string, roleId: string, workerId: string) {
  // The host truncates directory names at 50 characters. Reserve "swarm-" and the worker suffix.
  const slug = (id: string) => id.toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "").slice(0, 35).replace(/-$/, "");
  return "swarm-" + (slug(taskId) || slug(roleId)) + "-" + workerId.slice(0, 8);
}

function briefFields(input: SwarmBoardInput | SwarmPlanToolInput): SwarmBriefFields | undefined {
  const { brief, briefAcceptance, briefWritePaths, briefNonGoals, briefApproval } = input;
  return brief ? { brief, briefAcceptance, briefWritePaths, briefNonGoals, briefApproval } : undefined;
}

function matchesRun(state: SwarmRootRuntimeState | null, target: { runId?: string; generation?: number }) {
  return (!target.runId || target.runId === state?.board.runId) &&
    (target.generation === undefined || target.generation === state?.runGeneration);
}

// A draining run only settles existing work.
function settlesWhileDraining({ action, resolution, contractKey, integrationStatus }: SwarmBoardInput) {
  if (action !== "resolve") return action === "read" || action === "events" || action === "update" || action === "release_files";
  return resolution === "set_integration_status" || resolution === "drop_task" || resolution === "settle_returned_worktree" ||
    (!resolution && !contractKey && !!integrationStatus);
}

function runConflict(context: DiscoveredRoot, state: SwarmRootRuntimeState | null): SwarmRuntimeFailure {
  const conflict: SwarmRuntimeFailure = {
    ok: false, code: "VERSION_CONFLICT", retry: "read", hint: "请省略 runId 和 generation 执行 read，确认当前运行后再提交。",
  };
  if (!state || state.corrupted || !resolveActor(context, state).bound) return conflict;
  return { ...conflict, runId: state.board.runId, generation: state.runGeneration, currentStatus: state.board.status };
}

function journalPosition(state: SwarmRootRuntimeState) {
  const { seq, evictedThroughSeq } = readSwarmJournal(state);
  return { eventSeq: seq, evictedThroughSeq };
}

function publicBriefSummary(brief: SwarmBrief) {
  const summary = summarizeSwarmBrief(brief);
  // A stored brief can predate control stripping. Its fields must still be non-empty.
  function field(text: string) {
    const readable = redactSwarmReadableText(text);
    return readable.trim() ? readable : "[REDACTED]";
  }
  return {
    ...summary, goal: field(summary.goal),
    acceptance: summary.acceptance.map(field), nonGoals: summary.nonGoals.map(field),
  };
}

function projectedEventPage(
  state: SwarmRootRuntimeState, query: SwarmEventQuery, poolRequested: boolean, includeReviewRulings?: boolean,
) {
  // Keep journal positions in the original sequence space. Hidden rows never consume a page slot.
  const page = readSwarmEvents(state, query, ({ kind }) => {
    if (kind === "finding_ruled") return includeReviewRulings === true;
    return poolRequested || (kind !== "worker_changed" && kind !== "participant_changed" && kind !== "pool_changed");
  });
  return {
    ...page,
    events: poolRequested ? page.events : page.events.map(({ claimId, workerId, slotId, ...event }) => event),
    nextAfterSeq: page.hasMore ? page.nextAfterSeq : page.eventSeq,
  };
}

function changedFields(events: readonly SwarmEvent[]) {
  const sections = new Set<SwarmChangedSection>();
  const ids = new Set<string>();
  if (events.length) sections.add("events");
  for (const event of events) {
    if (event.taskId) {
      ids.add(event.taskId);
      sections.add("tasks");
    }
    switch (event.kind) {
      case "file_claimed": case "file_released": sections.add("claims"); break;
      case "contract_updated": sections.add("contracts"); break;
      case "peer_wake": case "message_posted": case "finding_ruled": sections.add("messages"); break;
      case "brief": sections.add("brief"); break;
      case "watchdog_flagged": sections.add("watchdog"); break;
      case "reserved": case "bound": case "reservation_released": case "binding_reverted": sections.add("capacity"); break;
    }
  }
  return { sections, ids };
}

function activeTask(task: SwarmTask) {
  return task.status !== "done" && task.status !== "failed";
}

const AUTO_RESUME_MS = 30 * 60_000;

// Settings that drained an unfinished run can also give it back. The journal
// tells when the drain began, including after a reload.
function canAutoResume(state: SwarmRootRuntimeState, nowMs: number) {
  const { board, journal } = state;
  if (state.corrupted || board.status !== "draining" || !board.tasks.some(activeTask)) return false;
  const edge = journal?.events.findLast(event => event.kind === "run_status_changed");
  if (edge?.runStatus !== "draining" || Math.abs(nowMs - edge.atMs) > AUTO_RESUME_MS) return false;
  // A commander that is closing the run leaves its complete_run receipt on the same edge.
  return !board.operationReceipts.some(item => item.revision >= edge.revision && item.fingerprint.startsWith("0:2:"));
}

function taskSummary(task: SwarmTask, refs: readonly SwarmWaitingRef[], workspaceId = task.workspaceId): WorkspaceSwarmTaskSummary {
  const { taskId, roleId, parentTaskId, ownerAgentId, status, isolation, integrationStatus,
    allowLeadSpawn, updatedAtMs, version, dependsOn } = task;
  const waiting = refs.map(ref => {
    if (ref.kind === "task") return ref.taskId;
    if (ref.kind === "external") return ref.label;
    return ref.version === null ? ref.contractKey : ref.contractKey + "@" + ref.version;
  });
  return {
    taskId, roleId, parentTaskId, title: sanitizeSwarmReadableMessage(task.title, 160), ownerAgentId,
    ownerRoleId: ownerAgentId ? roleId : null, status, isolation, workspaceId, branchName: task.branchName ?? null,
    dependsOn, allowLeadSpawn, integrationStatus, updatedAtMs, version,
    waitingOn: waiting.length ? sanitizeSwarmText(waiting.join(", "), 300) : null,
  };
}

function generation(
  context: LiveSwarmContext, catalog: ProviderCatalogReadResult, teamSyncFingerprint: string, swarm = context.swarm,
) {
  return swarmDispatchGenerations({
    ...swarm, presetId: context.team.presetId, teamSyncFingerprint, catalogVersion: catalog.version ?? null,
  }, swarm.configured);
}

// Turning Swarm on again approves its current settings, as a new run would. The
// previous window no longer matches them, so every new worker would need another approval.
function resumeRun(
  state: SwarmRootRuntimeState, settings: TeamSettingsValues, presetId: string, nowMs: number,
): { ok: true; patch: Pick<SwarmRootPatch, "poolPolicyGeneration" | "stallState" | "context"> &
  { board: SwarmBoard; configGeneration: string } } | SwarmBoardError {
  const { serverId, rootCommanderId, board } = state;
  const swarm = resolveSwarmModeState(settings.swarmMode, nowMs);
  const atMs = Math.max(nowMs, state.updatedAtMs);
  const result = resolveSwarmItem(board, {
    actor: { serverId, rootCommanderId, runId: board.runId, generation: board.generation,
      agentId: rootCommanderId, roleId: "commander", bound: true },
    operationId: randomUUID(), nowMs: atMs, resolution: { kind: "transition_run", status: "active" },
  });
  if (!result.ok) return result;
  const { configGeneration } = swarmDispatchGenerations({
    ...swarm, presetId, teamSyncFingerprint: computeTeamSyncFingerprint(settings), catalogVersion: null,
  }, swarm.configured);
  return { ok: true, patch: {
    board: result.board, configGeneration,
    ...(board.poolProtocol && { poolPolicyGeneration: computeSwarmPoolPolicyGeneration(settings.swarmMode) }),
    // The pause itself is not a stall. Give the workers a full interval to take up their work.
    stallState: { lastProgressAtMs: atMs, lastProgressEventSeq: readSwarmJournal(state).seq + 1,
      reminderCount: 0, lastReminderAtMs: null, paused: false },
    context: { action: "resume_run" },
  } };
}

function runConfigGeneration(root: PreparedRoot, pool = root.startPool) {
  return pool ? root.stableGeneration ?? root.configGeneration : root.configGeneration;
}

function sameScanMember(member: LiveSwarmContext["member"], next: LiveSwarmContext["member"]) {
  return next.agentId === member.agentId && next.workspaceId === member.workspaceId &&
    next.parentAgentId === member.parentAgentId && next.depth === member.depth && next.roleId === member.roleId &&
    next.roleKind === member.roleKind && isDeepStrictEqual(next.markers, member.markers);
}

function sameScanScope(previous: DiscoveredRoot, next: DiscoveredRoot) {
  const { root } = previous;
  return next.localServerId === previous.localServerId && next.rootCommanderId === previous.rootCommanderId &&
    next.openSeqs?.root === previous.openSeqs?.root && next.openSeqs?.caller === previous.openSeqs?.caller &&
    next.root.workspaceId === root.workspaceId && next.root.parentAgentId === root.parentAgentId &&
    next.root.parentServerId === root.parentServerId && sameScanMember(previous.member, next.member);
}

// A resident keeps the same host binding and slot across task assignments.
function workerBinding(worker: PoolWorker) {
  const { workerId, agentId, parentAgentId, roleId, workspaceId, provider, model, state } = worker;
  const phase = ["idle", "assigned", "working", "blocked"].includes(state) ? "active" : state;
  return { workerId, agentId, parentAgentId, roleId, workspaceId, provider, model, phase };
}

// Compare the inputs to binding verification and slot accounting. Dispatch
// retries may update timestamps and delivery receipts without changing either.
function scanOccupancy(state: SwarmRootRuntimeState) {
  const { board, workerPool, reservations, manualBindings } = state;
  return {
    runId: board.runId, generation: state.runGeneration, status: board.status,
    reservations, manualBindings, returnedWorktrees: board.returnedWorktrees,
    workers: workerPool?.workers.map(workerBinding), leases: workerPool?.leases,
    dispatches: state.dispatchJobs?.map(job => ({
      dispatchId: job.dispatchId, attempt: job.attempt, agentId: job.preallocatedAgentId, phase: job.phase,
      roleId: job.roleId, parentAgentId: job.parentAgentId, model: job.model, configDigest: job.configDigest,
    })),
    workerDispatches: state.workerDispatchJobs?.map(job => ({
      workerId: job.workerId, workerEpoch: job.workerEpoch, agentId: job.preallocatedAgentId, phase: job.phase,
      presetId: job.presetId, createNonce: job.createNonce, configDigest: job.configDigest, openedWithSwarmTools: job.openedWithSwarmTools,
    })),
  };
}

const REGISTRATION_GRACE_MS = 30_000;

// Native open commits before the host starts the provider and publishes its session.
// After a restart a bound ticket with no registration evidence keeps the same startup deadline.
function registrationPending(view: RootView, ticket: SwarmReservation, nowMs: number) {
  if (ticket.status !== "bound") return false;
  const registeredAt = view.registeredAt.get(ticket.dispatchId);
  return registeredAt == null ? nowMs < ticket.updatedAtMs + REGISTRATION_GRACE_MS : view.scanSeq <= registeredAt;
}

function planRoles(input: SwarmPlanToolInput) {
  const roles = new Set<string>();
  if (input.fanout) roles.add(input.fanout.roleId.toLowerCase());
  for (const task of input.tasks ?? []) {
    roles.add(task.roleId.toLowerCase());
    for (const slot of task.slots ?? []) if (slot.roleId) roles.add(slot.roleId.toLowerCase());
  }
  for (const target of input.pool ?? []) if (target.count > 0) roles.add(target.roleId.toLowerCase());
  return roles;
}

function missingConfiguredModels(members: PreparedRoot["members"], roles: Iterable<string>) {
  const missing: MissingModel[] = [];
  for (const roleId of roles) {
    const resolved = members.get(roleId);
    if (!resolved?.configuredModelsMissing) continue;
    const { provider, model } = resolved.configured;
    missing.push({ roleId, provider, model });
  }
  return missing;
}

function missingModelHint(missing: MissingModel[]) {
  const action = "请用户刷新模型列表或更换角色使用的模型。";
  let hint = "";
  for (const { roleId, model } of missing) {
    // Validate the original before replacing route separators for the public hint.
    const label = sanitizeSwarmPublicSummary(model, 128).replace(/[\\/]/g, "／").replace(/[\u2028\u2029]/gu, " ");
    const detail = `角色 ${sanitizeSwarmPublicSummary(roleId, 48)} 缺少模型 ${label}，`;
    if (hint.length + detail.length + action.length > 240) break;
    hint += detail;
  }
  return hint + action;
}

function missingModelId({ roleId, provider, model }: MissingModel) {
  return "missing-model-" + ticketHash(JSON.stringify([roleId, provider, model]));
}

function memberLimits(resolved: ResolvedTeamMember[], swarm: LiveSwarmContext["swarm"], catalog: ProviderCatalogReadResult) {
  // Keep every preset role, including on-demand members and roles that lost their model.
  const members = new Map(resolved.map(item => {
    const roleId = item.member.roleId.toLowerCase();
    return [roleId, { ...item, member: { ...item.member, roleId } }];
  }));
  // A zero cap retains running and reserved occupancy without granting new slots.
  const dispatchable = resolved.filter(isSwarmMemberDispatchable);
  const roleCaps = Object.fromEntries(Array.from(members.keys(), roleId => [roleId, 0]));
  for (const item of dispatchable) {
    roleCaps[item.member.roleId.toLowerCase()] = resolveEffectiveMemberConcurrency(item.configured, swarm, item.catalogVerifiedProvider);
  }
  const totalCap = resolveSwarmManagedTotalCap(swarm, Object.values(roleCaps), { resolvedMembers: dispatchable });
  const providerScopeLimited = swarm.providers.length > 0 &&
    (!catalog.fresh || !dispatchable.some(item => isProviderIncludedInSwarm(item.catalogVerifiedProvider, swarm)));
  const capacityKnown = swarm.active && !providerScopeLimited && totalCap !== null;
  return { members, limits: { roleCaps, totalCap, capacityKnown, providerScopeLimited } };
}

function capacityAgents(view: RootView, state: SwarmRootRuntimeState) {
  // A host can still list a discarded session which never received its welcome.
  // Require the exact derived identity before excluding any row from occupancy.
  const replaced = new Map<string, SwarmWorkerDispatchJob>();
  const cancelled = new Set<string>();
  for (const job of state.workerDispatchJobs ?? []) {
    if (job.workerEpoch > 1) replaced.set(job.workerId, job);
    if (job.phase === "failed" && job.createNonce &&
        (job.errorCode === "CANCELLED" || job.errorCode === "AUTHORIZATION_REJECTED")) {
      cancelled.add(job.preallocatedAgentId);
    }
  }
  if (!replaced.size && !cancelled.size) return view.agents;
  return view.agents.filter(({ agentId }) => {
    if (cancelled.has(agentId)) return false;
    const agent = view.context.agentsById.get(agentId);
    const workerEpoch = Number(agent?.metadata?.[PLUGIN_ID + ".swarm-worker-epoch"]);
    if (!agent || !Number.isSafeInteger(workerEpoch) || workerEpoch < 1) return true;
    const markers = parseSwarmWorkerMarkers(agent.labels, agent.metadata);
    const job = markers && replaced.get(markers.workerId);
    if (!job || workerEpoch >= job.workerEpoch) return true;
    return swarmWorkerDispatchIdentity({ ...job, workerEpoch }).preallocatedAgentId !== agentId;
  });
}

function capacityInput(view: RootView, state: SwarmRootRuntimeState, nowMs: number): SwarmCapacityInput {
  // Project only the occupied slot. The original dispatch deadline stays in the persisted ledger.
  const reservations = state.reservations.map(ticket =>
    ticket.expiresAtMs <= nowMs && registrationPending(view, ticket, nowMs)
      ? { ...ticket, expiresAtMs: nowMs + 1 } : ticket);
  return {
    rootCommanderId: state.rootCommanderId, localServerId: state.serverId, currentGeneration: state.runGeneration,
    agents: capacityAgents(view, state), roleCaps: view.roleCaps, totalCap: view.totalCap, reservations, nowMs,
    dispatchJobs: state.dispatchJobs, poolWorkers: state.workerPool?.workers, workerLeases: state.workerPool?.leases,
    capacityKnown: view.capacityKnown && state.reconciled && state.board.status === "active",
    pendingWakeupAgentIds: view.pendingWakeupAgentIds, liveAgentsById: view.liveAgentsById,
  };
}

// Measure the prospective wake under the Root lock. R/P/W identity precedence
// makes a running, already reserved or queued recipient cost zero extra slots.
function wakeCapacityReason(
  view: RootView, state: SwarmRootRuntimeState, nowMs: number, agentId: string,
): SwarmCapacityDeferral["reason"] | undefined {
  if (agentId === state.rootCommanderId) return;
  // A sleeping owner still occupies its resident slot in measureCapacity.
  const live = view.agents.find(item => item.agentId === agentId);
  const agent = live ?? sleepingWorker(view.context, state, agentId)?.worker;
  if (!agent?.roleId || (live && !isCommanderSwarmPoolChild(live))) return "unknown";
  const input = capacityInput(view, state, nowMs);
  input.pendingWakeupAgentIds = new Set([...view.pendingWakeupAgentIds, agentId]);
  const { capacity, helpersByLead } = measureCapacity(input);
  const role = capacity.byRole[agent.roleId.toLowerCase()];
  if (!capacity.capacityKnown || capacity.totalCap === null || !role || !role.effectiveCap) return "provider_unavailable";
  // A lower limit never interrupts a task that is already claimed.
  if (state.workerPool?.workers.some(worker => worker.agentId === agentId && worker.assignment)) return;
  if (capacity.totalRunning + capacity.totalReserved + capacity.totalPendingWakeup > capacity.totalCap) return "total_cap";
  if (role.running + role.reserved > role.effectiveCap) return "role_cap";
  if (agent.parentAgentId !== state.rootCommanderId && (!agent.parentAgentId ||
      (helpersByLead.get(agent.parentAgentId) ?? 0) > DEFAULT_LEAD_MAX_HELPERS)) return "helper_cap";
}

function taskWorkspaces(context: LiveSwarmContext, state: SwarmRootRuntimeState) {
  const workspaces = new Map<string, string>();
  for (const ticket of state.reservations) {
    if (ticket.runId !== state.board.runId || ticket.status !== "bound" || !ticket.boundAgentId) continue;
    const workspaceId = context.liveAgentsById.get(ticket.boundAgentId)?.workspaceId;
    if (workspaceId) workspaces.set(ticket.taskId, workspaceId);
  }
  return workspaces;
}

function worktreesStillClear(board: SwarmBoard, checked?: ReadonlySet<string>) {
  return !board.returnedWorktrees?.some(tree => !tree.workspaceId || !checked?.has(tree.workspaceId));
}

// An unused ticket is never proof of creation, even if the labels were copied verbatim.
function verifiedLiveAgents(state: SwarmRootRuntimeState, context: DiscoveredRoot) {
  const liveAgentsById = new Map<string, SwarmLiveAgent>();
  for (const [agentId, live] of context.liveAgentsById) {
    if (state.workerPool) {
      const resident = resolveSwarmWorkerBinding(state, agentId, context.agentsById, context.swarm.maxDepth);
      if (resident) liveAgentsById.set(agentId, { ...live, taskAttempt: resident.claim?.taskAttempt });
      continue;
    }
    const binding = resolveSwarmBinding(state, agentId, context.agentsById, context.swarm.maxDepth);
    if (!binding) continue;
    if (live.workspaceProvenanceVerified === false ||
        !worktreesStillClear(state.board, context.checkedWorktrees?.get(agentId)?.checked)) continue;
    if (binding.task.isolation === "worktree" && binding.task.status === "pending") {
      const ticket = state.reservations.find(item => item.dispatchId === live.dispatchId);
      if (ticket?.status === "reserved" &&
          (!live.workspaceProvenanceVerified || live.branchName !== ticket.targetBranchName)) continue;
    }
    liveAgentsById.set(agentId, { ...live, taskAttempt: binding.task.attempt });
  }
  return liveAgentsById;
}

function reconcileLedger(state: SwarmRootRuntimeState, view: RootView, nowMs: number) {
  const ledger = reconcileSwarmReservations(state.reservations, {
    liveAgentsById: view.liveAgentsById, currentGeneration: state.runGeneration, nowMs,
  });
  // A live member can lose its checkout or role verification. That revokes its
  // authority, but only an absence from the host pool can retire a bound ticket.
  const present = new Set(view.agents.map(agent => agent.agentId));
  return ledger.map((next, index) => {
    const ticket = state.reservations[index];
    // An expired creation lease requires an authoritative probe before releasing capacity.
    if (next.status === "expired" && ticket.autoDispatch && state.dispatchJobs?.some(job =>
      job.dispatchId === ticket.dispatchId && (job.phase === "outcome_unknown" || swarmDispatchDeadline(job, ticket) != null))) return ticket;
    if (next.status !== "expired" || ticket.status !== "bound") return next;
    if (ticket.boundAgentId && (present.has(ticket.boundAgentId) ||
        helperTasks(view.context, state, ticket.boundAgentId).length)) return ticket;
    return registrationPending(view, ticket, nowMs) ? ticket : next;
  });
}

// Receipt reads and subscription handshakes need current occupancy without publishing a
// ledger or opening the cold-start fence for the next writer.
function projectReconciledState(state: SwarmRootRuntimeState, view: RootView, nowMs: number) {
  return { ...state, reservations: [...reconcileLedger(state, view, nowMs)], reconciled: true };
}

// A registration may arrive while a conditional snapshot write is in flight.
function exitsStillValid(
  state: SwarmRootRuntimeState, view: RootView, ledger: SwarmReservationLedger, nowMs: number,
) {
  return !state.reservations.some((ticket, index) =>
    ledger[index].status !== "bound" && registrationPending(view, ticket, nowMs));
}


function hookSignal(lifetime: AbortSignal, request?: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (lifetime.aborted || request?.aborted) abort();
  else {
    lifetime.addEventListener("abort", abort, { once: true });
    request?.addEventListener("abort", abort, { once: true });
  }
  return {
    signal: controller.signal,
    release() {
      lifetime.removeEventListener("abort", abort);
      request?.removeEventListener("abort", abort);
    },
  };
}

class SwarmTargetMismatch extends Error {}

async function readClaimRecord<T>(
  kind: "workspace" | "agent", id: string, read: () => Promise<T>, signal: AbortSignal,
) {
  try {
    const result = await boundedRead(read, signal, 3000);
    if (result === undefined) throw new Error("UNVERIFIED_RESOURCE");
    return result;
  } catch (error) {
    if (!signal.aborted && isSwarmResourceNotFound(kind, id, error)) return null;
    throw error;
  }
}

// The coordinator passes the full cold snapshot to the retirement port.
type RetirementRoot = WorkspaceClaimRoot & {
  manualBindings?: readonly SwarmManualBindingRecord[];
  workerPool?: SwarmWorkerPool;
  workerDispatchJobs?: readonly SwarmWorkerDispatchJob[];
};
type RetirementProof = { serverId: string; workspaceId: string; ids: ReadonlySet<string>; invalidated: boolean };
type AgentHandle = ReturnType<HostPaseoApi["agents"]["ref"]>;
type DirectoryPage = Awaited<ReturnType<HostPaseoApi["agents"]["list"] | HostPaseoApi["workspaces"]["list"]>>;

function retiredAgentEvidence(agent: ReturnType<AgentHandle["current"]>, rootId: string, id: string) {
  if (agent?.id !== id || (!agent.archivedAt && (id === rootId || agent.status !== "closed"))) return;
  return JSON.stringify([agent.archivedAt, agent.status, agent.workspaceId, agent.updatedAt]);
}

// subscribe() only installs local listeners. Own the two directory streams
// during verification even when no workspace panel is watching the host.
async function observeRetirement(
  paseo: HostPaseoApi, proof: RetirementProof, rootId: string, evidence: Map<string, string>,
  signal: AbortSignal, cleanup: Array<() => void | Promise<void>>,
) {
  const invalidate = () => { proof.invalidated = true; };
  const connections: Array<() => boolean> = [];
  const connected = () => connections.every(check => check());
  function observeAgent(agent: NonNullable<ReturnType<AgentHandle["current"]>>) {
    if (!proof.ids.has(agent.id)) return;
    const current = retiredAgentEvidence(agent, rootId, agent.id);
    if (!current || (evidence.has(agent.id) && evidence.get(agent.id) !== current)) invalidate();
    else evidence.set(agent.id, current);
  }
  async function watchDirectory(request: Promise<DirectoryPage>) {
    let page: DirectoryPage;
    try {
      page = await boundedRead(() => request, signal, 3000);
    } catch (error) {
      // The host can finish opening a stream after the local deadline.
      void request.then(result => result.subscription?.release()).catch(() => {});
      throw error;
    }
    const { subscription, subscriptionId } = page;
    if (!subscription) return;
    cleanup.push(() => subscription.release());
    connections.push(() => !!subscriptionId && subscription.subscriptionId === subscriptionId);
    // The initial page is delivered separately from subsequent updates.
    for (const entry of page.entries) {
      if ("agent" in entry) observeAgent(entry.agent);
      else if (entry.id === proof.workspaceId) invalidate();
    }
  }
  const agentUpdate: Parameters<HostPaseoApi["agents"]["subscribe"]>[0] = update => {
    if (update.kind === "remove") {
      if (proof.ids.has(update.agentId)) invalidate();
      return;
    }
    observeAgent(update.agent);
  };
  const workspaceUpdate: Parameters<HostPaseoApi["workspaces"]["subscribe"]>[0] = update => {
    const id = update.kind === "upsert" ? update.workspace.id : update.id;
    if (id === proof.workspaceId) invalidate();
  };
  if (typeof paseo.agents.subscribe === "function") cleanup.push(paseo.agents.subscribe(agentUpdate));
  if (typeof paseo.workspaces.subscribe === "function") cleanup.push(paseo.workspaces.subscribe(workspaceUpdate));
  if (typeof paseo.agents.subscribe === "function" && typeof paseo.agents.list === "function") {
    await watchDirectory(paseo.agents.list({
      subscribe: {}, page: { limit: 1 }, filter: { includeArchived: true, includeInternal: true }, signal,
    }));
  }
  if (typeof paseo.workspaces.subscribe === "function" && typeof paseo.workspaces.list === "function") {
    await watchDirectory(paseo.workspaces.list({
      subscribe: {}, page: { limit: 1 }, filter: { query: proof.workspaceId },
    }));
  }
  if (typeof paseo.observeEvents !== "function") return connected;
  const events = paseo.observeEvents([
    "workspace_setup_progress", "script_status_update", "checkout_status_update", "status.server_info",
    "agent_attention_required", "agent_permission_request", "agent_permission_resolved",
    "agent.background_work.update", "agent.provider_subagents.update", "hub.execution.agent.update", "hub.execution.agent.stream",
  ], { signal });
  cleanup.push(() => events.release());
  let initialized = false;
  cleanup.push(events.subscribe({
    snapshot() {
      if (initialized) invalidate();
      initialized = true;
    },
    error: invalidate,
    update(message) {
      if (message.type === "status" || /reconnect|disconnect|reset|server_info/.test(message.type)) return invalidate();
      if (!("payload" in message)) return;
      const { payload } = message;
      if ("workspaceId" in payload && payload.workspaceId === proof.workspaceId) return invalidate();
      if ("agentId" in payload && typeof payload.agentId === "string" && proof.ids.has(payload.agentId)) return invalidate();
      if (message.type === "agent_update") return agentUpdate(message.payload);
      if (message.type === "workspace_update") return workspaceUpdate(message.payload);
      if (message.type === "agent.provider_subagents.update") {
        const update = message.payload;
        const parent = update.kind === "upsert" ? update.subagent.parentAgentId : update.parentAgentId;
        if (proof.ids.has(parent)) invalidate();
      }
    },
  }));
  const ready = await boundedRead(() => events.ready, signal, 3000);
  initialized = true;
  connections.push(() => events.subscriptionId === ready.subscriptionId);
  return connected;
}

function archiveProofDigest(root: RetirementRoot) {
  // The physical index intentionally omits ticket identities, dispatch state and pending assignments.
  return createHash("sha256").update(JSON.stringify([
    root.serverId, root.rootCommanderId, root.workspaceId, root.board, root.reservations, root.dispatchJobs, root.manualBindings,
    root.workerPool, root.workerDispatchJobs,
  ])).digest("hex");
}

function workspaceHolderIds(root: RetirementRoot, workspaceId: string, nowMs: number) {
  const ids = new Set([root.rootCommanderId]);
  const { board } = projectWorkspaceClaimRoot(root);
  const tasks = new Map(board.tasks.map(task => [task.taskId, task]));
  // The claim projection can clear the workspace of a task awaiting redispatch.
  // Its original assignment still links tickets or unsettled jobs to this checkout.
  const assigned = new Set(root.board.tasks.filter(task => task.workspaceId === workspaceId).map(task => task.taskId));
  for (const task of board.tasks) if (task.workspaceId === workspaceId) assigned.add(task.taskId);
  for (const claim of board.fileClaims ?? []) if (claim.workspaceId === workspaceId) assigned.add(claim.taskId);
  const workerIds = new Set<string>();
  const survivingTaskIds = new Set<string>();
  for (const claim of root.board.claims ?? []) {
    if (!isSwarmLockActive(claim.status)) continue;
    if (claim.workspaceId !== workspaceId) {
      survivingTaskIds.add(claim.taskId);
      continue;
    }
    assigned.add(claim.taskId);
    ids.add(claim.agentId);
    // The full snapshot also carries the worker identity omitted by the lock projection.
    if ("workerId" in claim && typeof claim.workerId === "string") workerIds.add(claim.workerId);
  }
  // Only a whole-task drop can implicate workers by assignment alone.
  const droppedTaskIds = new Set(root.board.tasks.filter(task =>
    assigned.has(task.taskId) && task.status !== "done" && task.status !== "failed" &&
    (task.claimMode !== "collaborative" || !survivingTaskIds.has(task.taskId))).map(task => task.taskId));
  for (const worker of root.workerPool?.workers ?? []) {
    if (worker.workspaceId !== workspaceId && !workerIds.has(worker.workerId) &&
        !(worker.assignment && droppedTaskIds.has(worker.assignment.taskId))) continue;
    workerIds.add(worker.workerId);
    if (worker.agentId) ids.add(worker.agentId);
  }
  for (const job of root.workerDispatchJobs ?? []) {
    if (job.targetWorkspaceId !== workspaceId && !workerIds.has(job.workerId)) continue;
    if (job.phase !== "queued" && job.phase !== "failed") return null;
    ids.add(job.parentAgentId);
    ids.add(job.preallocatedAgentId);
  }
  const taskIds = new Set(assigned);
  for (const task of board.tasks) {
    // The lock projection has one row per seat, including those on surviving worktrees.
    if (task.claimId && task.workspaceId !== workspaceId) continue;
    if (!assigned.has(task.taskId) || (!task.exclusiveWorkspace && (task.status === "done" || task.status === "failed"))) {
      continue;
    }
    if (task.ownerAgentId) ids.add(task.ownerAgentId);
    // A pending helper can have an active Lead even without a ticket or an owner.
    let parentId = task.parentTaskId;
    while (parentId) {
      const parent = tasks.get(parentId);
      if (!parent?.ownerAgentId) return null;
      ids.add(parent.ownerAgentId);
      taskIds.add(parentId);
      parentId = parent.parentTaskId;
    }
  }
  for (const claim of [...(board.fileClaims ?? []), ...(board.returnedWorktrees ?? [])]) {
    if (claim.workspaceId !== workspaceId) continue;
    taskIds.add(claim.taskId);
    ids.add(claim.ownerAgentId);
  }
  for (const binding of root.manualBindings ?? []) {
    if (binding.workspaceId !== workspaceId && !taskIds.has(binding.taskId)) continue;
    ids.add(binding.parentAgentId);
    ids.add(binding.agentId);
  }
  for (const job of root.dispatchJobs ?? []) {
    if (job.completedWorkspaceId !== workspaceId && job.targetWorkspaceId !== workspaceId && !taskIds.has(job.taskId)) continue;
    if (hasUnsettledSwarmDispatch({ dispatchJobs: [job] })) return null;
    ids.add(job.parentAgentId);
    ids.add(job.preallocatedAgentId);
  }
  const expired = new Set<string>();
  for (const ticket of root.reservations ?? []) {
    if (ticket.workspaceId !== workspaceId && ticket.consumedWorkspaceId !== workspaceId &&
        ticket.targetWorkspaceId !== workspaceId && !taskIds.has(ticket.taskId)) continue;
    // Consumption can outlive the reservation's active status.
    ids.add(ticket.parentAgentId);
    if (ticket.boundAgentId) ids.add(ticket.boundAgentId);
    if (ticket.reuseAgentId) ids.add(ticket.reuseAgentId);
    if (ticket.status !== "reserved" && ticket.status !== "bound") continue;
    if (!resolveSwarmReservationDeadline(ticket, nowMs).expired) return null;
    const job = root.dispatchJobs?.find(item => item.dispatchId === ticket.dispatchId);
    if (ticket.status === "reserved") {
      if (!ticket.reuseAgentId && (!ticket.autoDispatch || !job || job.taskId !== ticket.taskId ||
          job.attempt !== (ticket.taskAttempt ?? 1) || job.parentAgentId !== ticket.parentAgentId ||
          job.targetWorkspaceId !== ticket.targetWorkspaceId)) return null;
    }
    if (job) {
      if (hasUnsettledSwarmDispatch({ dispatchJobs: [job] })) return null;
      ids.add(job.parentAgentId);
      ids.add(job.preallocatedAgentId);
    }
    // A parent can authorize a child in a different checkout. Verify it without expiring its own ticket.
    const target = ticket.consumedWorkspaceId ?? ticket.targetWorkspaceId;
    if (target === workspaceId || (!target && (assigned.has(ticket.taskId) || ticket.workspaceId === workspaceId))) {
      expired.add(ticket.dispatchId);
    }
  }
  return { ids, droppedTaskIds, expired };
}

function retireWorkspacePool(
  current: SwarmRootRuntimeState, workspaceId: string, nowMs: number,
  revokedClaimIds: ReadonlySet<string>, revokedWorkerIds: ReadonlySet<string>, droppedTaskIds: ReadonlySet<string>,
) {
  const patch: Pick<SwarmRootPatch, "workerPool" | "workerDispatchJobs" | "executionLeases" | "assignmentOutbox"> = {};
  const pool = current.workerPool;
  if (pool) {
    const retired = new Map<string, PoolWorker>();
    for (let worker of pool.workers) {
      if (worker.state === "retired") continue;
      if (worker.workspaceId !== workspaceId && !revokedWorkerIds.has(worker.workerId) &&
          !(worker.assignment && droppedTaskIds.has(worker.assignment.taskId))) continue;
      // Paused and unknown workers can also retain an assignment until they pass through idle.
      const steps: PoolWorker["state"][] = [];
      if (worker.assignment) steps.push("idle");
      if (worker.state !== "retiring") steps.push("retiring");
      steps.push("retired");
      for (const state of steps) {
        const moved = transitionPoolWorker(worker, { state, expectedWorkerVersion: worker.workerVersion, nowMs });
        if (!moved.ok) return null;
        worker = moved.worker;
      }
      retired.set(worker.workerId, worker);
    }
    if (retired.size) {
      patch.workerPool = {
        ...pool, poolVersion: pool.poolVersion + 1,
        workers: pool.workers.map(worker => retired.get(worker.workerId) ?? worker),
        leases: pool.leases.map(lease => lease.status === "active" && retired.has(lease.workerId)
          ? { ...lease, status: "released" } : lease),
      };
    }
    if (current.workerDispatchJobs) {
      const versions = new Map((patch.workerPool ?? pool).workers.map(worker => [worker.workerId, worker.workerVersion]));
      patch.workerDispatchJobs = current.workerDispatchJobs.map(job => job.phase === "queued" &&
        (retired.has(job.workerId) || job.targetWorkspaceId === workspaceId)
        ? { ...job, phase: "failed", errorCode: "CANCELLED", phaseUpdatedAtMs: nowMs, workerVersion: versions.get(job.workerId)! }
        : job);
    }
  }
  if (current.executionLeases) {
    patch.executionLeases = current.executionLeases.map(lease => lease.status === "active" && revokedClaimIds.has(lease.claimId)
      ? { ...lease, status: "revoked" } : lease);
  }
  if (current.assignmentOutbox) {
    patch.assignmentOutbox = current.assignmentOutbox.map(item => isUnsettledAssignment(item) && revokedClaimIds.has(item.claimId)
      ? { ...item, status: "suppressed", nextRetryAtMs: null } : item);
  }
  return patch;
}

function prepareWorkspaceRetirement(current: SwarmRootRuntimeState, workspaceId: string, nowMs: number) {
  if (nowMs < current.updatedAtMs) return null;
  const holders = workspaceHolderIds(current, workspaceId, nowMs);
  if (!holders) return null;
  const { board } = current;
  const pool = usesSwarmClaimLocks(board);
  const revokedClaims = pool ? board.claims?.filter(claim => claim.workspaceId === workspaceId) ?? [] : [];
  const revokedClaimIds = new Set(revokedClaims.map(claim => claim.claimId));
  const revokedWorkerIds = new Set(revokedClaims.map(claim => claim.workerId));
  const nextClaims = board.claims?.filter(claim => !revokedClaimIds.has(claim.claimId));
  const revokedByTask = new Map<string, SwarmParticipation[]>();
  for (const claim of revokedClaims) {
    const { taskId, claimId, taskAttempt, slotId, slotAttempt, workerId, workerEpoch, agentId, roleId, version } = claim;
    const entries = revokedByTask.get(taskId) ?? [];
    entries.push({
      claimId, taskAttempt, slotId, slotAttempt, workerId, workerEpoch, agentId, roleId, workspaceId,
      status: "revoked", summary: "WORKSPACE_RETIRED", version: version + 1, updatedAtMs: nowMs,
    });
    revokedByTask.set(taskId, entries);
  }
  const tasks = board.tasks.map((task): SwarmTask => {
    const drop = holders.droppedTaskIds.has(task.taskId);
    const revoked = revokedByTask.get(task.taskId);
    if (!drop && !revoked) return task;
    const updated = { ...task, updatedAtMs: nowMs, version: task.version + 1 };
    if (revoked) updated.participations = [...task.participations ?? [], ...revoked];
    if (task.claimMode === "collaborative") {
      updated.slots = task.slots?.map(slot => slot.claimId && revokedClaimIds.has(slot.claimId)
        ? { ...slot, claimId: null } : slot);
    }
    if (!drop) return updated;
    // Use the persisted drop_task representation, including for pending tasks with no owner.
    const { awaitingRedispatch, ...previous } = updated;
    return {
      ...previous, status: "failed", dropped: true, blocker: "WORKSPACE_RETIRED",
      waitingOn: [], needsContractReview: false,
    };
  });
  const fileClaims = board.fileClaims?.filter(claim => claim.workspaceId !== workspaceId);
  const returnedWorktrees = board.returnedWorktrees?.filter(tree => tree.workspaceId !== workspaceId);
  const reservations = current.reservations.map((ticket): SwarmReservation => holders.expired.has(ticket.dispatchId)
    ? { ...ticket, status: "expired", releaseReason: "timeout", updatedAtMs: nowMs }
    : ticket);
  const privateState = pool
    ? retireWorkspacePool(current, workspaceId, nowMs, revokedClaimIds, revokedWorkerIds, holders.droppedTaskIds) : {};
  if (!privateState) return null;
  const next: SwarmBoard = {
    ...board, tasks, fileClaims, returnedWorktrees, ...(nextClaims && { claims: nextClaims }),
    revision: board.revision + 1, updatedAtMs: nowMs,
  };
  const state = { ...current, ...privateState, board: next, reservations };
  // Releasing this checkout must not retire unverified idle workers or discard pending deliveries.
  const complete = tasks.every(task => task.status === "done" || task.status === "failed") &&
    !fileClaims?.length && !returnedWorktrees?.length && !hasPendingSwarmRuntimeWork(state) &&
    !state.workerPool?.workers.some(worker => worker.state !== "retired") &&
    !reservations.some(ticket => ticket.status === "reserved" || ticket.status === "bound");
  const settled = complete ? settleCompletingPool(state, nowMs) : null;
  if (settled) next.status = "completed";
  if (workspaceClaimIds(state).includes(workspaceId)) return null;
  return { board: next, reservations, ...privateState, ...settled };
}

// The workspace lookup is a host call. Finish it before taking the Root lock,
// then check the result against the current ticket when binding or consuming.
async function readTargetWorkspace(
  paseo: HostPaseoApi, workspaceId: string, ticket: SwarmReservation, signal: AbortSignal,
) {
  if (workspaceId === ticket.workspaceId && !ticket.targetBranchName) return null;
  if (!ticket.targetBranchName || workspaceId === ticket.workspaceId) throw new SwarmTargetMismatch("Invalid Swarm workspace");
  const workspace = await boundedRead(() => paseo.workspaces.ref(workspaceId).refresh(), signal, 3000);
  if (!workspace || workspace.id !== workspaceId || workspace.workspaceKind !== "worktree" ||
      workspace.parentWorkspaceId !== ticket.workspaceId ||
      workspace.branch !== ticket.targetBranchName) throw new SwarmTargetMismatch("Invalid Swarm worktree");
  return workspace;
}

function manualOpenRejection(
  ticket: SwarmReservation, request: SwarmOpenRequest, nowMs: number,
): SwarmLaunchRejectReason | undefined {
  if (ticket.status === "expired" || (ticket.status === "reserved" && nowMs >= ticket.expiresAtMs)) {
    return "RESERVATION_EXPIRED";
  }
  // A resume by the bound member remains valid after the original creation lease.
  if (ticket.status === "bound" || ticket.boundAgentId || ticket.consumedAtMs != null || ticket.createNonce) {
    if (ticket.status !== "bound" || ticket.boundAgentId !== request.agentId || request.reason === "create") {
      return "TICKET_ALREADY_USED";
    }
  }
  if (ticket.status === "released") return "TICKET_NOT_FOUND";
  if (ticket.targetProvider !== request.provider ||
      (ticket.targetWorkspaceId && ticket.targetWorkspaceId !== request.workspaceId) ||
      (ticket.consumedWorkspaceId && ticket.consumedWorkspaceId !== request.workspaceId)) return "TARGET_MISMATCH";
}

function stageOpenBinding(
  state: SwarmRootRuntimeState, ticket: SwarmReservation, request: SwarmOpenRequest,
  parent: SwarmScopeAgentRecord, branchName: string | null, nowMs: number,
  liveAgentsById: ReadonlyMap<string, SwarmLiveAgent>,
) {
  const { workspaceId, provider, agentId } = request;
  const identity = resolveSessionIdentity(request);
  const markers = parseSwarmAgentMarkers(request.labels, request.metadata);
  const task = state.board.tasks.find(item => item.taskId === ticket.taskId);
  if (state.board.status !== "active" || ticket.status !== "reserved" || !task || task.status !== "pending" ||
      task.ownerAgentId || !workspaceId || !provider?.trim() || identity.kind !== "team-member" || !identity.roleId ||
      ticket.parentAgentId !== parent.id || ticket.workspaceId !== parent.workspaceId ||
      (ticket.targetBranchName && ticket.targetBranchName !== branchName) ||
      (ticket.createNonce ?? null) !== markers.createNonce) return;
  const consumedAtMs = ticket.consumedAtMs ?? nowMs;
  const bound = bindSwarmReservation(state.reservations, {
    dispatchId: ticket.dispatchId, agentId, parentAgentId: parent.id, roleId: identity.roleId,
    generation: state.runGeneration, rootCommanderId: state.rootCommanderId, taskAttempt: task.attempt,
    provider, workspaceId, branchName, workspaceProvenanceVerified: branchName != null,
    createNonce: markers.createNonce, nowMs, liveAgentsById,
  });
  if (!bound.ok) return;
  return {
    ...bound.reservation, consumedAtMs, consumedWorkspaceId: ticket.consumedWorkspaceId ?? workspaceId, updatedAtMs: nowMs,
  };
}

function resolveActor(context: DiscoveredRoot, state: SwarmRootRuntimeState, capabilities?: SessionCapabilitiesSummary) {
  const { member, swarm, tree } = context;
  const { board } = state;
  const { taskId, dispatchId } = member.markers;
  const task = board.tasks.find(item => item.taskId === taskId);
  const lead = member.depth === 1 && swarm.maxDepth === 2 && task?.ownerAgentId === member.agentId &&
    task.roleId === member.roleId && task.allowLeadSpawn && !task.parentTaskId &&
    (task.status === "claimed" || task.status === "in_progress") && !tree.frozenBranchAgentIds.has(member.agentId);
  const hasNativeCreate = capabilities?.tools === true && !capabilities.disabledTools.includes("create_agent");
  // The tree is discovered before loading the board. Grant Lead authority only
  // from the current CAS snapshot, never from a caller-supplied Lead flag.
  const resolved = resolveSwarmCapabilities({
    roleKind: lead ? "lead" : member.roleKind, maxDepth: swarm.maxDepth, swarmActive: swarm.active,
    hasNativeCreate, isReadOnlyRole: false, allowLeadSpawn: lead,
  });
  const actor = buildSwarmActorFromContext({ ...context, capabilities: resolved }, {
    runId: board.runId, generation: board.generation, leadTaskId: lead ? taskId! : undefined,
  });
  if (member.depth === 0) return actor;
  if (board.poolProtocol) {
    const resident = resolveSwarmWorkerBinding(state, actor.agentId, context.agentsById, swarm.maxDepth);
    actor.bound &&= !!resident && actor.roleId === resident.worker.roleId;
    return actor;
  }
  const ticket = state.reservations.find(item => item.dispatchId === dispatchId && item.runId === board.runId);
  const binding = resolveSwarmBinding(state, actor.agentId, context.agentsById, swarm.maxDepth);
  if (!binding || ticket?.boundAgentId !== actor.agentId || ticket.status !== "bound" ||
      context.liveAgentsById.get(actor.agentId)?.workspaceProvenanceVerified === false ||
      !worktreesStillClear(board, context.checkedWorktrees?.get(actor.agentId)?.checked)) actor.bound = false;
  return actor;
}

// Both directories must identify the same caller against one locked snapshot.
// Native dispatch IDs are part of the member markers. Pool workers instead
// resolve to a specific worker record, independently of their current claim.
function sameCallerBinding(previous: DiscoveredRoot, next: LiveSwarmContext, state: SwarmRootRuntimeState | null) {
  const { member } = previous;
  const current = next.tree.nodesById.get(member.agentId);
  if (!current || !sameScanMember(member, current)) return false;
  if (!member.depth) return true;
  if (!state) return false;
  if (state.board.poolProtocol) {
    const before = resolveSwarmWorkerBinding(state, member.agentId, previous.agentsById, previous.swarm.maxDepth);
    const after = resolveSwarmWorkerBinding(state, member.agentId, next.agentsById, next.swarm.maxDepth);
    return !!before && before.worker === after?.worker;
  }
  return resolveActor(previous, state).bound && resolveActor({ ...next, member: current }, state).bound;
}

function observedBoardRoot(root: PreparedRoot): PreparedRoot {
  const { context, view } = root;
  if (view.context === context) return root;
  return { ...root, context: { ...view.context, member: context.member, capabilities: context.capabilities } };
}

async function mapLaunchChecks<T, R>(items: readonly T[], check: (item: T) => Promise<R>) {
  const results: R[] = [];
  const queue = items.entries();
  await Promise.all(Array.from({ length: Math.min(items.length, 8) }, async () => {
    for (const [index, item] of queue) results[index] = await check(item);
  }));
  return results;
}

function expandTasks(input: SwarmPlanToolInput, actor: Pick<SwarmActor, "leadTaskId">, context: LiveSwarmContext): PlanTask[] {
  const { fanout, tasks, goal } = input;
  const parentTaskId = actor.leadTaskId ?? null;
  const workspace = context.member.workspaceId ?? context.root.workspaceId ?? null;
  let expanded: ExpandedSwarmTask[];
  if (fanout) {
    const { targets, baseBranch, parentTaskId: parent, ...common } = fanout;
    if (parent && parent !== parentTaskId) throw new Error("Invalid task parent");
    expanded = expandSwarmPlanInput({ goal, fanout: {
      ...common, baseRef: baseBranch, slices: targets.map(scope => ({ label: scope, scope })),
    } });
  } else {
    expanded = expandSwarmPlanInput({ goal, tasks: tasks!.map(({ baseBranch, parentTaskId: parent, ...task }) => {
      if (parent && parent !== parentTaskId) throw new Error("Invalid task parent");
      return { ...task, baseRef: baseBranch };
    }) });
  }
  return expanded.map(task => ({
    ...task, roleId: task.roleId.toLowerCase(),
    ...(task.slots && { slots: task.slots.map(slot => slot.roleId ? { ...slot, roleId: slot.roleId.toLowerCase() } : slot) }),
    parentTaskId, workspaceId: task.isolation === "inherit" ? workspace : task.existingWorkspaceId ?? null,
  }));
}

// Allocate only after replay and replan checks, against the locked Root. Keep the
// original request untouched so its fingerprint survives both retries and restarts.
function resolvePlanTaskIds(board: SwarmBoard, input: SwarmPlanToolInput, tasks: PlanTask[],
  replacements?: ReadonlySet<string>, launch?: LaunchPlan): SwarmRuntimeFailure | undefined {
  const graph = new Map(board.tasks.map(task => [task.taskId, task.dependsOn]));
  const occupied = new Set([...graph.keys(), ...tasks.map(task => task.taskId)]);
  for (const [index, task] of tasks.entries()) {
    const original = task.taskId;
    if (!input.tasks || input.tasks[index].taskId !== undefined || !graph.has(original) || replacements?.has(original)) continue;
    const suffix = ticketHash(JSON.stringify([input.operationId, original])).slice(0, 12);
    const base = original + "-" + suffix;
    let candidate = base;
    for (let n = 2; occupied.has(candidate); n++) candidate = base + "-" + n;
    occupied.add(candidate);
    task.taskId = candidate;
    // Launch authorization was probed before acquiring the Root lock.
    launch?.preflightIds.set(candidate, original);
  }
  const dag = validateSwarmTaskDag(new Set(graph.keys()), graph, tasks, replacements);
  if (dag.ok) return;
  if (dag.reason !== "duplicate-task-id") return fail("UNMET_DEPENDENCY");
  const id = sanitizeSwarmHint(JSON.stringify(dag.taskId));
  const label = id && id.length <= 128 ? " " + id : "";
  return {
    ...fail("UNMET_DEPENDENCY"),
    hint: "Duplicate taskId" + label + " already exists on board. Pass a distinct taskId or omit taskId.",
  };
}

function planFingerprint(input: SwarmPlanToolInput) {
  return "plan:" + createHash("sha256").update(serializeSwarmPlanRequest(input)).digest("hex");
}

function usesPoolFields(input: SwarmPlanToolInput) {
  return input.pool !== undefined || input.expectedVersion !== undefined ||
    input.tasks?.some(task => task.claimMode !== undefined || task.priority !== undefined);
}

function initialPool(board: SwarmBoard, context: LiveSwarmContext) {
  const { serverId, rootCommanderId, runId, generation } = board;
  const workerPool: SwarmWorkerPool = {
    serverId, rootCommanderId, runId, generation, poolVersion: 0, workers: [], leases: [], desiredByRole: {},
  };
  return {
    board: { ...board, poolProtocol: SWARM_POOL_PROTOCOL_VERSION, claims: [] } satisfies SwarmBoard, workerPool,
    poolPolicyGeneration: computeSwarmPoolPolicyGeneration(context.swarm.configured),
  };
}

function finishRetirement(pool: SwarmWorkerPool, nowMs: number) {
  if (!pool.workers.some(worker => worker.state === "retiring")) return pool;
  const workers = pool.workers.map(worker => {
    if (worker.state !== "retiring") return worker;
    const result = transitionPoolWorker(worker, { state: "retired", expectedWorkerVersion: worker.workerVersion, nowMs });
    return result.ok ? result.worker : worker;
  });
  return { ...pool, workers };
}

function resizePool(state: SwarmRootRuntimeState, targets: readonly SwarmPoolTarget[], nowMs: number, idleRetireMs?: number) {
  const pool = state.workerPool!;
  const releasePendingWorkerIds = [...pendingAuthorizationWorkerIds(state)];
  const resized = reconcileSwarmWorkerPool(pool, {
    targets, expectedPoolVersion: pool.poolVersion, idleRetireMs, nowMs, releasePendingWorkerIds,
  });
  if (!resized.ok) return null;
  const workerPool = finishRetirement(resized.pool, nowMs);
  if (!resized.releasedPendingWorkerIds.length) return { workerPool };
  const released = new Set(resized.releasedPendingWorkerIds);
  const versions = new Map(workerPool.workers.map(worker => [worker.workerId, worker.workerVersion]));
  const workerDispatchJobs = state.workerDispatchJobs!.map(job => released.has(job.workerId)
    ? { ...job, phase: "failed" as const, phaseUpdatedAtMs: nowMs, workerVersion: versions.get(job.workerId)!, errorCode: "CANCELLED" }
    : job);
  return { workerPool, workerDispatchJobs };
}

// Workspace retirement and Brief cancellation bypass the store's ordinary lifecycle transition.
function settleCompletingPool(state: SwarmRootRuntimeState, nowMs: number) {
  if (!state.workerPool) return {};
  const targets = Object.keys(state.workerPool.desiredByRole).map(roleId => ({ roleId, count: 0 }));
  const settled = resizePool(state, targets, nowMs);
  if (!settled || hasPendingSwarmRuntimeWork({ ...state, ...settled })) return null;
  return settled;
}

function pendingAuthorizations(state: SwarmRootRuntimeState) {
  return (state.workerDispatchJobs ?? []).filter(job => job.phase === "awaiting_authorization")
    .map(({ workerId, roleId, errorCode }) => ({
      workerId, roleId, reason: errorCode === "SETTINGS_CHANGED" ? "SETTINGS_CHANGED" : "MODE_CEILING_UNVERIFIED",
    }));
}

function workerApprovalHint(pending: ReturnType<typeof pendingAuthorizations>, view: RootView, state: SwarmRootRuntimeState) {
  const names = new Map(view.context.team.preset.members.map(member => [member.roleId.toLowerCase(), member.name]));
  const approved = new Set(state.journal?.events.filter(event => event.kind === "worker_changed" &&
    event.summary === "authorization_approved").map(event => event.workerId));
  const changed = new Set<string>();
  const unverified = new Set<string>();
  const removed = new Set<string>();
  const rechecking = new Set<string>();
  const changedAgain = new Set<string>();
  for (const { workerId, roleId, reason } of pending) {
    if (!names.has(roleId.toLowerCase())) {
      removed.add(roleId);
      continue;
    }
    const name = sanitizeSwarmHint(names.get(roleId.toLowerCase()) ?? "");
    const label = name && name !== roleId && name.length + roleId.length < 48 ? `${name}（${roleId}）` : roleId;
    if (reason === "SETTINGS_CHANGED") {
      if (approved.has(workerId)) changedAgain.add(label);
      else changed.add(label);
    }
    else if (approved.has(workerId)) rechecking.add(label);
    else unverified.add(label);
  }
  function roles(group: Set<string>) {
    const labels = [...group];
    const list = labels.join("、");
    return list.length > 56 ? `${labels[0]}等 ${labels.length} 个角色` : list;
  }
  const details = [];
  if (removed.size) details.push(`当前方案里已没有 ${roles(removed)}，请用户在「/team dashboard」的「成员」点「拒绝授权」。`);
  if (changed.size) details.push(`${roles(changed)}在等用户批准。运行开始后，团队或蜂群设置变过。`);
  if (changedAgain.size) details.push(`${roles(changedAgain)}已批准，但设置又有变更，需要重新确认。`);
  if (unverified.size) details.push(`${roles(unverified)}在等用户批准。暂时无法核对成员的权限。`);
  if (rechecking.size) details.push(`${roles(rechecking)}已批准，但仍无法核对权限，请先检查权限设置。`);
  if (changed.size || changedAgain.size || unverified.size || rechecking.size) {
    details.push("请用户打开「/team dashboard」的「成员」，点「批准授权」。批准后会再核对一次，通过就继续，指挥无需重试。");
  }
  return details.join("");
}

function poolReceipt(state: SwarmRootRuntimeState, view: RootView, receipt: SwarmOperationReceipt, replayed: boolean) {
  const pool = state.workerPool!;
  const pending = pendingAuthorizations(state);
  const desired = Object.values(pool.desiredByRole).reduce((sum, count) => sum + count, 0);
  const ready = pool.workers.filter(worker => ["idle", "assigned", "working", "blocked"].includes(worker.state)).length;
  const starting = pool.workers.filter(worker => ["provisioning", "opening"].includes(worker.state)).length;
  return {
    ...boardResult(state.board, replayed), revision: receipt.revision, ...journalPosition(state),
    poolVersion: pool.poolVersion, enqueued: receipt.taskIds?.length ?? 0,
    workers: { desired, ready, starting, deferred: Math.max(0, desired - ready - starting) },
    approvalRequired: pending.length > 0,
    ...(pending.length && { hint: workerApprovalHint(pending, view, state) }),
    dispatches: [] as SwarmDispatch[], existingReservations: [], tasks: [] as WorkspaceSwarmTaskSummary[],
    results: undefined, fallbackReason: undefined,
    authoritativeCapacity: computeSwarmAuthoritativeCapacity(capacityInput(view, state, state.updatedAtMs)),
  };
}

const resizeInput = z.strictObject(swarmPoolWriteFields);
const authorizationInput = resizeInput.extend({
  authorizationId: z.string(), expectedVersion: z.int().nonnegative(), reason: z.string().optional(),
});

function applyPlanWorkspace(task: PlanTask, index: number, checks: ReadonlyMap<string, SwarmWorkspaceResult>) {
  const id = task.existingWorkspaceId;
  if (!id) return;
  const check = checks.get(id);
  if (check?.ok) {
    task.branchName = check.branch;
    return;
  }
  // Keep room for the action in a 240-character hint. The field index also
  // identifies the task when an ID is too long or unsafe for public text.
  const label = (value: string) => {
    const safe = sanitizeSwarmHint(value) ?? "[REDACTED]";
    return safe.length <= 76 ? safe : sanitizeSwarmText(safe, 75) + "…";
  };
  const target = `任务 ${label(task.taskId)}，工作区 ${label(id)}。`;
  const reason = check && sanitizeSwarmHint(check.code + " · " + check.reason);
  function reject(retry: NonNullable<SwarmRuntimeFailure["retry"]>, guidance: string): SwarmRuntimeFailure {
    return {
      ...fail("INVALID_WORKSPACE", target + guidance), retry,
      issues: [{ field: `tasks.${index}.existingWorkspaceId`, reason: reason ?? guidance }],
    };
  }
  switch (check?.code) {
    case "WORKSPACE_SETUP_BLOCKED":
      return fail(check.code, workspaceDispatchHint(check.code));
    case "WORKSPACE_BUSY":
      return reject("read", "工作树里还有成员在工作，请等它空闲后再提交，或去掉 existingWorkspaceId，让空闲的成员接手。");
    case "WORKSPACE_UNAVAILABLE":
      if (check.unavailableReason === "missing") return reject("no", "工作区不存在，请核对并更正 existingWorkspaceId。");
      if (check.unavailableReason === "archived") return reject("no", "工作区已归档或正在归档，请换用仍可用的工作树。");
      break;
    case "NOT_WORKTREE":
      return reject("no", "需要 Git 工作树，请将 existingWorkspaceId 改为关联工作树的 ID。");
    case "SERVER_MISMATCH":
    case "PROJECT_MISMATCH":
    case "PARENT_MISMATCH":
      return reject("no", "工作树不属于当前指挥，请选择从当前指挥工作区创建的工作树。");
    case "BRANCH_MISMATCH":
      return reject("no", "分支与请求不符，请按工作树的实际分支和基线更正 branchName 和 baseBranch。");
    case "RETURNED_WORKTREE":
      return reject("read", "工作树已退回，请先由指挥用 resolve 的 settle_returned_worktree 结算。");
  }
  return reject("same", "暂时无法核对工作树，请稍后原样重试，沿用同一个 operationId。");
}

type HandoffTask = { taskId: string } & Partial<Pick<PlanTask, "blueprintRefs" | "decisions" | "acceptance" | "forbidden">>;

function handoffNotes({ taskId, blueprintRefs = [], decisions = [], acceptance = [], forbidden = [] }: HandoffTask, attempt = 1) {
  if (!blueprintRefs.length && !decisions.length && !acceptance.length && !forbidden.length) return [];
  return [{ taskId, attempt, blueprintRefs: [...blueprintRefs], decisions: [...decisions],
    acceptance: [...acceptance], forbidden: [...forbidden] }];
}

// A pool run keeps accepting work, so the notes of finished tasks make room for new ones, oldest first.
function stagePoolHandoffs(state: SwarmRootRuntimeState, patch: SwarmRootPatch, tasks: readonly HandoffTask[]) {
  const notes = tasks.flatMap(task => handoffNotes(task));
  if (!notes.length) return { ok: true as const };
  const finished = new Set(state.board.tasks.filter(task => !activeTask(task)).map(task => task.taskId));
  const handoffs = [...state.handoffs ?? [], ...notes];
  let excess = Buffer.byteLength(JSON.stringify(swarmPrivateFields({ ...state, ...patch, handoffs }))) -
    SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES;
  const kept = handoffs.filter(item => {
    if (excess <= 0 || !finished.has(item.taskId)) return true;
    excess -= Buffer.byteLength(JSON.stringify(item)) + 1;
    return false;
  });
  return excess > 0 ? fail("SNAPSHOT_TOO_LARGE") : { ok: true as const, patch: { handoffs: kept } };
}

function planCandidate(root: PreparedRoot, roleId: string, candidate?: number) {
  const member = root.members.get(roleId);
  if (!member) return { ok: false, code: "ROLE_MISMATCH" } as const;
  return resolveSwarmCandidate(member, candidate, root.catalog.providers, root.context.swarm);
}

function candidateModelResolver(root: PreparedRoot) {
  return (roleId: string, candidate: number) => root.members.get(roleId)?.resolvedPool[candidate - 1];
}

function validateTaskCandidates(root: PreparedRoot, task: SwarmPlanTaskSpec, parent?: SwarmTask) {
  const candidate = task.candidate ?? (parent?.roleId === task.roleId ? parent.candidate : undefined);
  // A same-role split inherits the original identity, even if its ordinal has disappeared.
  const inheritsModel = task.candidate === undefined && parent?.roleId === task.roleId && !!parent.candidateModel;
  if (!root.members.has(task.roleId)) return fail("ROLE_MISMATCH");
  if (!inheritsModel) {
    const selected = planCandidate(root, task.roleId, candidate);
    if (!selected.ok) return fail(selected.code);
  }
  for (const slot of task.slots ?? []) {
    const roleId = slot.roleId ?? task.roleId;
    if (inheritsModel && roleId === task.roleId && slot.candidate === undefined) continue;
    const seat = planCandidate(root, roleId, slot.candidate ?? candidate);
    if (!seat.ok) return fail(seat.code);
  }
}

function stagePoolPlan(root: PreparedRoot, state: SwarmRootRuntimeState, actor: SwarmActor,
  input: SwarmPlanToolInput, nowMs: number, launch: LaunchPlan) {
  const { context } = root;
  const policy = resolveSwarmPoolPolicy(context.swarm.configured);
  const pool = state.workerPool;
  if (!pool || !policy.poolEnabled || state.board.status !== "active") return fail("RUN_DRAINING");
  if (input.expectedVersion !== undefined && input.expectedVersion !== pool.poolVersion) {
    return swarmVersionConflict("poolVersion", pool.poolVersion, state.board.status);
  }
  let tasks: PlanTask[];
  let board = state.board;
  try {
    tasks = input.tasks || input.fanout ? expandTasks(input, actor, context) : [];
    const brief = briefFields(input);
    if (brief) {
      if (board.tasks.length || board.brief?.status === "confirmed") return fail("BRIEF_FROZEN");
      board = { ...board, brief: buildSwarmBrief(brief, actor.agentId, nowMs, board.brief) };
    }
  } catch {
    return invalidPlan(input, actor);
  }
  const invalid = resolvePlanTaskIds(board, input, tasks);
  if (invalid) return invalid;
  const roles = planRoles(input);
  if (input.pool?.some(target => !root.members.has(target.roleId.toLowerCase()))) {
    return fail("ROLE_MISMATCH", "请用 team_get_roster 查询可用角色，再更正 pool 中的 roleId。");
  }
  for (const [index, task] of tasks.entries()) {
    const invalid = sensitivePlanText(input, task, index) ?? validateTaskCandidates(root, task);
    if (invalid) return invalid;
    if (task.allowLeadSpawn && (context.swarm.maxDepth < 2 || actor.leadTaskId)) {
      return fail("FORBIDDEN_ROLE", "仅允许两层派发时，根指挥可设置 allowLeadSpawn，请省略此字段。");
    }
    const failure = applyPlanWorkspace(task, index, launch.workspaces);
    if (failure) return failure;
  }
  for (const roleId of roles) {
    const member = root.members.get(roleId);
    if (!member) return fail("ROLE_MISMATCH");
    if (!isSwarmMemberDispatchable(member)) return fail("UNRESOLVED_MODEL");
  }
  // Omitted targets on first enqueue request one resident per available role slot.
  // An explicit empty array never scales, even on a new run.
  const targets = input.pool ?? [...roles].filter(roleId => !Object.hasOwn(pool.desiredByRole, roleId)).map(roleId => {
    const demand = tasks.reduce((count, task) => count + (task.slots
      ? task.slots.filter(slot => (slot.roleId ?? task.roleId) === roleId).length
      : task.roleId === roleId ? task.maxParticipants ?? 1 : 0), 0);
    return { roleId, count: Math.min(demand, root.view.roleCaps[roleId] ?? 0) };
  });
  const retired = retireFailedSwarmWorkers(state, launch.endedWorkers ?? [], nowMs);
  const resized = resizePool(retired ? { ...state, ...retired } : state, targets, nowMs, policy.idleRetireMs);
  if (!resized) return invalidField("pool", "请核对角色及 count，减少目标工人数后再调容。");
  if (!tasks.length) {
    // Once an earlier scale-only plan may have expired, only an explicit CAS
    // can distinguish a fresh target from a delayed replay.
    if (input.expectedVersion === undefined && Object.values(board.poolOperationDigests ?? {})
      .filter(receipt => !receipt.taskIds).length >= MAX_SWARM_RECENT_POOL_RECEIPTS) {
      return swarmVersionConflict("poolVersion", pool.poolVersion, board.status);
    }
    if (resized.workerPool.poolVersion === pool.poolVersion) {
      resized.workerPool = { ...resized.workerPool, poolVersion: pool.poolVersion + 1 };
    }
  }
  const write = { actor, operationId: input.operationId, nowMs };
  const result = tasks.length ? enqueueSwarmTasks(board, { ...write, tasks }, policy, candidateModelResolver(root))
    : writeSwarmPool(board, "scale_pool", resizeInput, write, () => ({ ok: true, patch: {} }));
  if (!result.ok) return result;
  // The plan identity covers resize targets, CAS and Brief as well as the expanded tasks.
  const receipt = { ...result.receipt, fingerprint: planFingerprint(input) };
  const key = JSON.stringify([actor.agentId, input.operationId]);
  let stallState: SwarmRootPatch["stallState"];
  if (tasks.length) {
    // The first event of this plan supersedes every Stall already queued for delivery.
    stallState = {
      lastProgressAtMs: Math.max(nowMs, state.stallState?.lastProgressAtMs ?? 0),
      lastProgressEventSeq: readSwarmJournal(state).seq + 1,
      reminderCount: 0, lastReminderAtMs: null, paused: false,
    };
  } else if (actor.agentId === board.rootCommanderId &&
      targets.every(target => target.count <= (pool.desiredByRole[target.roleId.toLowerCase()] ?? 0)) &&
      isAllSwarmTasksTerminal(result.board)) {
    stallState = pauseSwarmReview(result.board, state.stallState, nowMs);
  }
  const patch = {
    board: { ...result.board, poolOperationDigests: { ...result.board.poolOperationDigests, [key]: receipt } },
    reservations: state.reservations, ...retired, ...resized,
    ...(stallState && { stallState }),
    poolPolicyGeneration: computeSwarmPoolPolicyGeneration(context.swarm.configured),
  };
  const noted = stagePoolHandoffs(state, patch, tasks);
  return noted.ok ? { ok: true as const, patch: { ...patch, ...noted.patch }, receipt } : noted;
}

function replayPlan(
  view: RootView, state: SwarmRootRuntimeState, prior: SwarmOperationReceipt, input: SwarmPlanToolInput, nowMs: number,
) {
  if (state.board.poolProtocol && state.workerPool && prior.fingerprint === planFingerprint(input)) {
    return poolReceipt(state, view, prior, true);
  }
  if (!prior.plan || prior.fingerprint !== planFingerprint(input)) return fail("OPERATION_ID_CONFLICT");
  const projected = projectReconciledState(state, view, nowMs);
  const { board, reservations } = projected;
  const { taskIds, ticketIds, branchNames } = prior.plan;
  const tickets = new Set(ticketIds);
  const matching = reservations.filter(item =>
    item.runId === board.runId && item.parentAgentId === prior.agentId && tickets.has(item.dispatchId)
  );
  const jobs = state.dispatchJobs?.filter(item => tickets.has(item.dispatchId)) ?? [];
  // Use the original receipt's delivery path even if settings changed between attempts.
  const compact = jobs.length > 0 || matching.some(ticket => ticket.ticketDigest);
  const existingReservations = matching.map(({ dispatchId, taskId, status, expiresAtMs, boundAgentId, taskAttempt, consumedAtMs }) => ({
    dispatchId, taskId, status, expiresAtMs, boundAgentId, taskAttempt, consumed: consumedAtMs != null,
  }));
  const waitingRefs = createSwarmWaitingRefResolver(board.tasks, board.contracts);
  const tasks = taskIds.map((taskId, index) => {
    const task = board.tasks.find(task => task.taskId === taskId)!;
    return { ...taskSummary(task, waitingRefs(task.waitingOn, taskId)), branchName: branchNames[index] };
  });
  return {
    ok: true as const, runId: board.runId, generation: board.generation, revision: prior.revision,
    ...journalPosition(state), status: board.status, replayed: true,
    results: compact ? jobs.map(swarmDispatchResult) : undefined,
    fallbackReason: undefined, hint: undefined, dispatches: [] as SwarmDispatch[], existingReservations, tasks,
    authoritativeCapacity: computeSwarmAuthoritativeCapacity(capacityInput(view, projected, nowMs)),
  };
}

interface LaunchPlan {
  endedWorkers?: SwarmWorkerDispatchJob[];
  preflightIds: Map<string, string>;
  decisions: Map<string, SwarmLaunchDecision>;
  policies: Map<string, SwarmLaunchPolicyInput | undefined>;
  disabledTools: Map<string, ReadonlySet<string>>;
  workspaces: Map<string, SwarmWorkspaceResult>;
  compact: boolean;
  evaluated: boolean;
  observedReplayRunId?: string;
}

interface TicketCommitOutcome {
  failure?: RuntimeCode;
  narrowed?: boolean;
  staleScan?: boolean;
}

function launchDecision(launch: LaunchPlan, taskId: string) {
  return launch.decisions.get(launch.preflightIds.get(taskId) ?? taskId);
}

function launchDenial(launch: LaunchPlan, taskId: string) {
  const decision = launchDecision(launch, taskId);
  return decision && !decision.allowed && !decision.fallbackToManual ? decision.code : undefined;
}

type ScanOperation<T> =
  | { input?: undefined; run: (root: PreparedRoot) => Promise<T> }
  | {
    input: SwarmPlanToolInput;
    launch: LaunchPlan;
    run: (root: PreparedRoot, launch: LaunchPlan, replayRunId?: string) => Promise<T>;
  };

function ticketHash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function issueManualTicket(ticket: SwarmReservation, ticketDigest: string, nowMs: number): SwarmReservation {
  return {
    ...ticket, ticketDigest, createdAtMs: nowMs, updatedAtMs: nowMs,
    expiresAtMs: nowMs + DEFAULT_SWARM_MANUAL_RESERVATION_TTL_MS,
  };
}

function manualDispatch(spec: SwarmDispatch, ticket: string, roleId: string, presetId: string, fallbackReason?: string) {
  const { provider, title, workspaceId } = spec.createAgentParams;
  // Let the native tool enforce its own approval ceiling. Never copy denied mode/options into a fallback.
  return {
    ...spec, ...(fallbackReason && { fallbackReason }),
    createAgentParams: {
      provider, title, ...(workspaceId && { workspaceId }),
      labels: { [SWARM_TICKET_LABEL_KEY]: ticket, [LABEL_KEYS.role]: roleId, [LABEL_KEYS.preset]: presetId },
      initialPrompt: '先用 team_swarm_board(action:"read") 核实绑定、边界与依赖，就绪再 claim。未授权则停止。',
    },
  };
}

function stagePlan(
  root: PreparedRoot, state: SwarmRootRuntimeState, actor: SwarmActor, input: SwarmPlanToolInput, nowMs: number, launch: LaunchPlan,
  continuing = false,
) {
  const { context, view } = root;
  const { board } = state;
  const depth = actor.leadTaskId ? 2 : 1;
  const capacity = capacityInput(view, state, nowMs);
  if (board.status !== "active") return fail("RUN_DRAINING");
  if (Object.keys(board.planOperationDigests ?? {}).length >= MAX_SWARM_PLAN_OPERATION_DIGESTS) {
    return fail("PLAN_IDEMPOTENCY_LIMIT_REACHED");
  }
  let tasks: PlanTask[];
  try {
    tasks = expandTasks(input, actor, context);
    for (const [index, task] of tasks.entries()) {
      const failure = sensitivePlanText(input, task, index) ?? applyPlanWorkspace(task, index, launch.workspaces);
      if (failure) return failure;
    }
  } catch (error) {
    if (error instanceof RangeError && error.message === "PAYLOAD_TOO_LARGE") return fail("PAYLOAD_TOO_LARGE");
    return invalidPlan(input, actor);
  }
  if (launch.compact && !launch.evaluated) return fail("VERSION_CONFLICT");
  if (launch.compact && input.autoDispatch !== false &&
      (!matchesSwarmDispatchGeneration(root, state.configGeneration) ||
        (!context.swarm.autoDispatchEnabled && (continuing || input.autoDispatch === true)))) {
    for (const task of tasks) {
      const decision = launch.decisions.get(task.taskId);
      if (decision && !decision.allowed && !decision.fallbackToManual) continue;
      launch.decisions.set(task.taskId, {
        allowed: false, code: "MODE_REAPPROVAL_REQUIRED", reason: "Dispatch policy changed", fallbackToManual: true,
      });
    }
  }
  const replacements = new Set<string>();
  const replans = new Set<string>();
  if (tasks.some(task => task.allowLeadSpawn) && (depth === 2 || context.swarm.maxDepth === 1)) return fail("DEPTH_EXCEEDED");
  const incoming = new Set(tasks.map(task => task.taskId));
  for (const task of board.tasks) {
    if (!incoming.has(task.taskId) || task.status !== "pending" || task.ownerAgentId) continue;
    const tickets = state.reservations.filter(ticket => ticket.runId === board.runId && ticket.taskId === task.taskId);
    if (tickets.some(ticket => ticket.status === "reserved" || ticket.status === "bound")) continue;
    replacements.add(task.taskId);
    if (!task.awaitingRedispatch && (task.attempt === 1 || tickets.some(ticket => (ticket.taskAttempt ?? 1) === task.attempt))) {
      replans.add(task.taskId);
    }
  }
  const invalid = resolvePlanTaskIds(board, input, tasks, replacements, launch);
  if (invalid) return invalid;
  // A Helper inheriting its Lead's worktree writes into the same directory.
  const workspaces = taskWorkspaces(context, state);
  const active = board.tasks.filter(task => activeTask(task) && !replacements.has(task.taskId)).map(task => ({
    ...task, workspaceId: workspaces.get(task.taskId) ?? task.workspaceId,
  }));
  if (hasSwarmBatchConflict(active, tasks)) return fail("BATCH_CONFLICT");

  const requests: SwarmReservationRequest[] = [];
  const native: { spec: NativeCreate; model: string }[] = [];
  const copies = new Map<string, number>();
  for (const [index, task] of tasks.entries()) {
    const previous = board.tasks.find(item => item.taskId === task.taskId);
    const selected = planCandidate(root, task.roleId, task.candidate);
    if (!selected.ok) return fail(selected.code);
    const dispatchId = randomUUID();
    const copyIndex = (copies.get(task.roleId) ?? 0) + 1;
    copies.set(task.roleId, copyIndex);
    const spec = buildSwarmNativeDispatchSpec({
      task, workspaceId: task.existingWorkspaceId, resolvedMember: selected.resolved,
      presetId: context.team.presetId, runId: board.runId, dispatchId, depth,
      returnedBy: previous?.returnedBy, feedback: previous?.feedback, brief: input.brief ?? board.brief?.goal,
      parentTaskId: actor.leadTaskId, leadAuthorized: depth === 1 && context.swarm.maxDepth === 2, copyIndex,
    });
    if (!spec.ok) return spec.reason === "root-qa-required"
      ? fail("FORBIDDEN_ROLE", "桌面 QA 任务请由根指挥直接派给具备操作权限的角色。") : fail("UNRESOLVED_MODEL");
    if (spec.kind === "reuse") return invalidField("tasks", "请为派发任务选择可新建会话的角色。");
    // Handoff lists join independently validated items with 、. An adjacent
    // item's URL must not extend the preceding item's contact address. Only a
    // six-label host sends the joined text, which its commander reads as a whole.
    const { initialPrompt } = spec.createAgentParams;
    if (detectSensitiveSwarmSecret(JSON.stringify(spec)) ||
        [previous?.feedback, input.brief ?? board.brief?.goal, actor.leadTaskId].some(value => value && detectSensitiveSwarmUrlUserinfo(value)) ||
        initialPrompt.split("、").some(detectSensitiveSwarmUrlUserinfo) || (!launch.compact && sensitiveSwarmTextReason(initialPrompt))) {
      return { ...fail("SENSITIVE_CONTENT_REJECTED"), issues: [{ field: input.fanout ? "fanout" : `tasks.${index}`,
        reason: "各项内容连在一起后疑似包含密钥或带账号的链接，请检查目标、备注和运行说明。" }] };
    }
    if (spec.kind === "worktree") task.branchName = spec.createWorkspaceParams.branchName;
    if (task.allowLeadSpawn && !spec.createAgentParams.labels[SWARM_LABEL_KEYS.lead]) return fail("FORBIDDEN_ROLE");
    spec.createAgentParams.labels[SWARM_ROOT_LABEL] = board.rootCommanderId;
    spec.createAgentParams.labels[SWARM_GENERATION_LABEL] = String(board.generation);
    native.push({ spec, model: selected.spec.model });
    requests.push({
      dispatchId, runId: board.runId, taskId: task.taskId, rootCommanderId: board.rootCommanderId,
      parentAgentId: actor.agentId, roleId: task.roleId, targetProvider: selected.spec.provider,
      workspaceId: context.member.workspaceId ?? context.root.workspaceId ?? context.rootCommanderId,
      isReuse: false, depth, generation: board.generation, taskAttempt: previous ? previous.attempt + Number(replans.has(task.taskId)) : 1,
      ...(previous?.returnedBy && { returnedBy: previous.returnedBy }),
      ...(spec.kind === "worktree" ? { targetBranchName: spec.createWorkspaceParams.branchName } :
        { targetWorkspaceId: task.workspaceId, ...(task.existingWorkspaceId && { targetBranchName: task.branchName }) }),
    });
  }

  const registered = registerSwarmTasks(board, {
    actor, operationId: input.operationId, tasks, nowMs, reassignTaskIds: replacements, replanTaskIds: replans,
    brief: briefFields(input),
    plan: { fingerprint: planFingerprint(input), ticketIds: requests.map(request => request.dispatchId) },
  });
  if (!registered.ok) return registered;
  const eligible = requests.filter(request => {
    const decision = launchDecision(launch, request.taskId);
    return !decision || decision.allowed || decision.fallbackToManual;
  });
  const batch = reserveSwarmSlots(capacity.reservations!, eligible, capacity, nowMs);
  if (batch.granted.length !== eligible.length) {
    return { ...fail("CAPACITY_EXCEEDED"), authoritativeCapacity: computeSwarmAuthoritativeCapacity(capacity) };
  }
  const reservations = [...state.reservations];
  const dispatches: SwarmDispatch[] = [];
  const extensions: SwarmRuntimePrivateState = {};
  const jobs: SwarmDispatchJob[] = [];
  const tickets = new Map<string, string>();
  const candidates = new Map<string, SwarmDispatch>();
  const results: SwarmDispatchResultItem[] = [];
  const handoffs = [...state.handoffs ?? []];
  for (const [index, { spec, model }] of native.entries()) {
    const task = tasks[index];
    const decision = launchDecision(launch, task.taskId);
    if (decision && !decision.allowed && !decision.fallbackToManual) {
      const denied = buildSwarmDispatchJob({
        board: registered.board, reservation: requests[index], operationId: input.operationId, nowMs,
        model, decision,
      });
      jobs.push(denied);
      stageSwarmDispatchAlert({ ...state, board: registered.board }, extensions, denied);
      results.push(swarmDispatchResult(denied));
      continue;
    }
    let ticket = batch.granted.find(item => item.dispatchId === spec.dispatchId)!;
    const attempt = ticket.taskAttempt ?? 1;
    handoffs.push(...handoffNotes(task, attempt));
    if (launch.compact && decision) {
      const staged = stageSwarmDispatch({
        board: registered.board, reservation: ticket, operationId: input.operationId, nowMs,
        model, decision,
      });
      ticket = staged.reservation;
      jobs.push(staged.job);
      results.push(swarmDispatchResult(staged.job));
    } else if (launch.compact) {
      ticket = { ...ticket, autoDispatch: false, deliveryOwner: "native" };
      results.push({ taskId: task.taskId, attempt, state: "manual", mode: "manual", roleId: task.roleId,
        ...(task.workspaceId && { workspaceId: task.workspaceId }), ...(task.branchName && { branchName: task.branchName }) });
    }
    if (launch.compact && ticket.status === "reserved") {
      // Keep the cleartext only for this response, even if preflight passes and the second check downgrades.
      const value = randomBytes(16).toString("base64url");
      tickets.set(spec.dispatchId, value);
      if (!ticket.autoDispatch) ticket = issueManualTicket(ticket, ticketHash(value), nowMs);
    }
    const dispatch: SwarmDispatch = {
      ...spec, reservationId: ticket.dispatchId, expiresAtMs: ticket.expiresAtMs,
      subscribeAgentParams: { agentId: "$createdAgentId" },
    };
    if (!launch.compact) dispatches.push(dispatch);
    else if (ticket.status === "reserved") candidates.set(spec.taskId, dispatch);
    reservations.push(ticket);
  }
  if (jobs.length) extensions.dispatchJobs = [...state.dispatchJobs ?? [], ...jobs];
  if (handoffs.length) extensions.handoffs = handoffs;
  // Budget the durable state after first delivery, including manual fallback and
  // worktree IDs that only become known after host creation. Never trim receipts here.
  const projected = { ...swarmPrivateFields(state), ...extensions };
  const deliveryState = { ...projected.deliveryState };
  const manualBindings = [...projected.manualBindings ?? []];
  const placeholder = "0".repeat(36);
  for (const ticket of batch.granted) {
    const job = jobs.find(item => item.dispatchId === ticket.dispatchId);
    const agentId = job?.preallocatedAgentId ?? placeholder;
    const attempt = ticket.taskAttempt ?? 1;
    const { dispatchId, taskId, roleId, parentAgentId, targetProvider: provider } = ticket;
    const { serverId, rootCommanderId, runId, generation } = board;
    deliveryState[swarmDeliveryKey({ runId, generation, agentId, dispatchId, attempt })] =
      initialSwarmDeliveryState(state.journal?.seq ?? 0);
    if (job?.phase === "staged") continue;
    manualBindings.push({
      serverId, rootCommanderId, runId, generation, dispatchId, taskId, roleId, parentAgentId, provider, agentId,
      depth, attempt, presetId: context.team.presetId, workspaceId: ticket.targetWorkspaceId ?? placeholder,
      leadFlag: !!tasks.find(task => task.taskId === taskId)?.allowLeadSpawn,
    });
  }
  const dispatchJobs = projected.dispatchJobs?.map(job =>
    job.phase === "staged" && !job.targetWorkspaceId ? { ...job, targetWorkspaceId: placeholder } : job);
  const future = { ...projected, deliveryState, manualBindings, dispatchJobs };
  if (Buffer.byteLength(JSON.stringify(future)) > SWARM_RUNTIME_PRIVATE_SOFT_LIMIT_BYTES) {
    return fail("SNAPSHOT_TOO_LARGE");
  }
  const selected = new Set(tasks.map(task => task.taskId));
  const waitingRefs = createSwarmWaitingRefResolver(registered.board.tasks, registered.board.contracts);
  return {
    ok: true as const, board: registered.board, reservations, extensions, jobs: jobs.filter(job => job.phase === "staged"), tickets, candidates,
    result: {
      ok: true as const, runId: board.runId, generation: board.generation, revision: registered.board.revision,
      status: board.status, replayed: false, dispatches, existingReservations: [],
      results: launch.compact ? results : undefined, fallbackReason: undefined as string | undefined, hint: undefined as string | undefined,
      tasks: registered.board.tasks.filter(task => selected.has(task.taskId))
        .map(task => taskSummary(task, waitingRefs(task.waitingOn, task.taskId))),
      authoritativeCapacity: computeSwarmAuthoritativeCapacity({ ...capacity, reservations }),
    },
  };
}

function visibleTask(actor: SwarmActor, taskId: string | null, task: SwarmTask) {
  return actor.agentId === actor.rootCommanderId || task.taskId === taskId ||
    (!!actor.leadTaskId && task.parentTaskId === actor.leadTaskId);
}

function workerRunEnded(state: SwarmRootRuntimeState | null, agentId: string, markers: SwarmWorkerMarkers) {
  if (!state) return true;
  if (state.corrupted) return false;
  if (state.board.status === "completed" || state.board.runId !== markers.runId ||
      state.board.generation !== markers.generation) return true;
  const worker = state.workerPool?.workers.find(row => row.workerId === markers.workerId && row.agentId === agentId);
  return !worker || worker.state === "retired" || worker.state === "retiring";
}

// A turn pause prevents delivery but does not rule out a later interrupted turn.
function closedWorkerBinding(context: LiveSwarmContext, state: SwarmRootRuntimeState, id: string,
  row = context.directory.get(id)) {
  if (!row || row.status !== "closed" || row.snapshot.status !== "closed" || row.interrupted ||
      row.archivedAt || row.archived || row.background || row.pendingPermissionsCount || row.nextTurnPending) return;
  const parent = context.agentsById.get(row.parentAgentId ?? "");
  if (!parent) return;
  const chain = new Map<string, SwarmScopeAgentRecord>([
    [context.root.id, context.root], [parent.id, parent], [id, { ...row, status: "idle" }],
  ]);
  return resolveSwarmWorkerBinding(state, id, chain, context.swarm.maxDepth);
}

// Keep closed sessions out of the caller directory. Only a verified resident
// can receive a message through Paseo's resume-on-send path.
function sleepingWorker(context: LiveSwarmContext, state: SwarmRootRuntimeState, id: string,
  row = context.directory.get(id)) {
  const binding = closedWorkerBinding(context, state, id, row);
  if (binding?.worker.state === "idle" && !binding.claim) return binding;
  if (!binding?.claim || !isActiveSwarmClaim(binding.claim)) return;
  const key = claimDeliveryKey(state, binding.claim);
  const pause = state.deliveryState?.[key]?.pausedReason;
  if (!pause || pause === "closed") return binding;
}

// Releasing a sleeping Lead would also revoke its awake Helpers, so the tasks
// returned here keep its seat. Nothing is delivered to the Lead until it loads.
function helperTasks(context: LiveSwarmContext, state: SwarmRootRuntimeState, leadId: string,
  row = context.directory.get(leadId)) {
  if (state.workerPool || row?.status !== "closed" || row.archivedAt || row.archived || row.background) return [];
  const chain = new Map<string, SwarmScopeAgentRecord>(context.agentsById)
    .set(context.root.id, asAwake(context.root)).set(leadId, asAwake(row));
  return state.reservations.flatMap(({ status, parentAgentId, boundAgentId }) => {
    if (status !== "bound" || parentAgentId !== leadId || !boundAgentId || !context.agentsById.has(boundAgentId)) return [];
    const binding = resolveSwarmBinding(state, boundAgentId, chain, context.swarm.maxDepth);
    return binding ? [binding.task] : [];
  });
}

function claimDeliveryKey(state: SwarmRootRuntimeState, claim: SwarmClaim) {
  return swarmDeliveryKey({ ...state.board, agentId: claim.agentId, dispatchId: claim.claimId, attempt: claim.workerEpoch });
}

function clearWorkerExit(
  state: SwarmRootRuntimeState, patch: SwarmRuntimePrivateState, key: string, claim: SwarmClaim | undefined, nowMs: number,
) {
  if (claim) retireSwarmExitAlerts(state, patch, claim, nowMs);
  const cursor = state.deliveryState?.[key];
  if (cursor?.pausedReason === "closed") {
    (patch.deliveryState ??= { ...state.deliveryState })[key] = { ...cursor, pausedReason: null };
  }
}

// The Commander can close before its workers, and a crash loses every close hook.
// Stage the exits that no hook reported. A verified reopen ends them again.
function recoverWorkerExits(
  context: LiveSwarmContext, state: SwarmRootRuntimeState, patch: SwarmRuntimePrivateState,
  peerWakeEnabled: boolean, nowMs: number, isConfirmed: (agentId: string) => boolean,
) {
  if (!state.workerPool) return;
  for (const claim of state.board.claims ?? []) {
    if (!isActiveSwarmClaim(claim) || !context.directory.get(claim.agentId)?.interrupted) continue;
    if (!currentSwarmExit(state, claim.claimId)) {
      stageEndedAlerts(state, context, claim.agentId, patch, peerWakeEnabled, nowMs);
    }
    if (isConfirmed(claim.agentId)) confirmSwarmExit(state, patch, claim.claimId);
    const key = claimDeliveryKey(state, claim);
    const cursor = state.deliveryState?.[key] ?? initialSwarmDeliveryState(state.journal?.seq ?? 0);
    if (!cursor.pausedReason) {
      (patch.deliveryState ??= { ...state.deliveryState })[key] = { ...cursor, pausedReason: "closed" };
    }
  }
  if (!Object.values(state.deliveryState ?? {}).some(cursor => cursor.pausedReason === "closed") &&
      !state.parentAlerts?.some(residentExit)) return;
  for (const worker of state.workerPool.workers) {
    const id = worker.agentId;
    if (!id) continue;
    // A closed row can clear a legacy idle cursor, but cannot prove a claim resumed.
    const binding = worker.assignment
      ? resolveSwarmWorkerBinding(state, id, context.agentsById, context.swarm.maxDepth)
      : sleepingWorker(context, state, id);
    if (!binding) continue;
    const key = swarmDeliveryKey({ runId: state.board.runId, generation: state.runGeneration,
      agentId: id, dispatchId: binding.claim?.claimId ?? worker.workerId, attempt: binding.workerEpoch });
    clearWorkerExit(state, patch, key, binding.claim, nowMs);
  }
}

function routingContext(context: LiveSwarmContext, state: SwarmRootRuntimeState): SwarmRoutingContext {
  const { board, reservations } = state;
  const { serverId, rootCommanderId, runId, generation } = board;
  const scope = { serverId, rootCommanderId, runId, generation };
  const members: SwarmRoutingMember[] = [{
    ...scope, agentId: rootCommanderId, roleId: "commander", roleKind: "commander", parentAgentId: null,
    bound: true, status: context.root.status, archivedAt: context.root.archivedAt, background: context.root.background,
  }];
  const verified = verifiedLiveAgents(state, context);
  for (const ticket of reservations) {
    const agentId = ticket.boundAgentId;
    if (ticket.status !== "bound" || !agentId || !verified.has(agentId)) continue;
    const agent = context.agentsById.get(agentId);
    const task = board.tasks.find(task => task.taskId === ticket.taskId);
    if (!agent || !task || verified.get(agentId)?.dispatchId !== ticket.dispatchId) continue;
    members.push({
      ...scope, agentId, roleId: ticket.roleId, roleKind: ticket.depth === 2 ? "helper" : task.allowLeadSpawn ? "lead" : "worker",
      parentAgentId: ticket.parentAgentId, parentServerId: agent.parentServerId, bound: true, status: agent.status,
      background: agent.background, archivedAt: agent.archivedAt, provider: agent.provider, workspaceId: agent.workspaceId,
      dispatchId: ticket.dispatchId, taskId: ticket.taskId, attempt: task.attempt, createNonce: ticket.createNonce,
    });
  }
  for (const worker of state.workerPool?.workers ?? []) {
    const agentId = worker.agentId;
    if (!agentId) continue;
    const live = context.agentsById.get(agentId);
    const agent = live ?? context.directory.get(agentId);
    const binding = live ? resolveSwarmWorkerBinding(state, agentId, context.agentsById, context.swarm.maxDepth)
      : sleepingWorker(context, state, agentId);
    if (!binding || !agent) continue;
    const { claim, workerEpoch } = binding;
    const task = board.tasks.find(item => item.taskId === claim?.taskId);
    members.push({
      ...scope, agentId, roleId: worker.roleId, workerEpoch, workerId: worker.workerId,
      roleKind: worker.parentAgentId !== rootCommanderId ? "helper" : task?.allowLeadSpawn ? "lead" : "worker",
      parentAgentId: worker.parentAgentId, parentServerId: agent.parentServerId, bound: true, status: live?.status ?? "idle",
      background: agent.background, archivedAt: agent.archivedAt, provider: agent.provider, workspaceId: worker.workspaceId,
      ...(claim && { taskId: claim.taskId, attempt: claim.taskAttempt, claimId: claim.claimId, slotAttempt: claim.slotAttempt }),
    });
  }
  return { board, reservations, members, workerPool: state.workerPool };
}

function stageEndedAlerts(
  state: SwarmRootRuntimeState, context: LiveSwarmContext | undefined, actorAgentId: string,
  patch: SwarmRuntimePrivateState, peerWakeEnabled: boolean, nowMs: number,
) {
  const { board, reservations } = state;
  const { serverId, rootCommanderId, runId, generation } = board;
  const members: readonly SwarmRunMember[] = context ? routingContext(context, state).members : [{
    serverId, rootCommanderId, generation, runId, agentId: rootCommanderId, roleId: "commander",
    roleKind: "commander", parentAgentId: null, bound: true, status: "idle",
  }];
  const pausedAgentIds = new Set(members.filter(member =>
    state.deliveryState?.[swarmMemberDeliveryKey(member)]?.pausedReason).map(member => member.agentId));
  const routes = computeSwarmEndedAlerts({
    board, reservations, workerPool: state.workerPool, members, actorAgentId, swarmActive: true, peerWakeEnabled, pausedAgentIds,
    rootPauseReason: state.deliveryState?.[swarmDeliveryKey(board)]?.pausedReason,
  });
  for (const route of routes) {
    const ticket = reservations.find(item => item.dispatchId === route.dispatchId) ??
      swarmClaimTicket(state, board.claims?.find(item => item.claimId === route.claimId));
    if (!ticket) continue;
    stageSwarmParentAlert(state, patch, {
      ticket, kind: route.kind, recipientId: route.targetAgentId, peerWakeRequired: route.peerWakeRequired,
      coalescedKinds: route.coalescedKinds,
      childCount: route.activeChildTaskIds.length, settledSiblings: !!context && route.settledSiblings,
    }, nowMs);
  }
}

function hasNotifications(state: SwarmRootRuntimeState) {
  return hasUnsettledParentAlerts(state) || !!state.pendingNotifications?.length || !!state.criticalAlerts?.length;
}

function notificationPolicy(board: SwarmBoard, swarm: LiveSwarmContext["swarm"]) {
  // Keep the user's peer-wake choice for parent reports. The draining routing
  // rules independently exclude peer messages and dependency wakes.
  return board.status === "draining" ? swarm.configured.peerWake !== false : swarm.peerWakeEnabled;
}

async function ringParentAlerts(bell: SwarmDoorbell, state: SwarmRootRuntimeState) {
  const recipients = new Set(state.parentAlerts?.filter(alert => pendingParentAlert(alert) &&
    (state.board.status !== "draining" || !needsDrainingProbe(alert))).map(alert => alert.recipientId));
  if (state.parentAlertOverflows?.length || state.parentAlerts?.some(alert => !pendingParentAlert(alert) && alert.frozenOverflowCount)) {
    const refilled = await bell.recoverParentOverflows(state.rootCommanderId);
    for (const recipient of refilled ?? []) recipients.add(recipient);
  }
  await Promise.allSettled([...recipients].map(id => bell.ring(state.rootCommanderId, id)));
  return recipients;
}

// Idle cleanup does not end a membership. A session can be reopened, or its
// child can act, before the host reports it live. Use this only for binding checks.
function asAwake<T extends { status: string }>(agent: T): T {
  return agent.status === "closed" ? { ...agent, status: "idle" } : agent;
}

// Both list and refresh return the host's ticket-only labels for manual dispatches.
function applyManualBindings(state: SwarmRootRuntimeState, directory: Map<string, SwarmHostAgentRecord>) {
  for (const binding of state.manualBindings ?? []) {
    const agent = directory.get(binding.agentId);
    if (!agent) continue;
    const ticket = state.reservations.find(item => item.dispatchId === binding.dispatchId);
    if (!ticket?.ticketDigest || readSwarmTicket(agent) !== ticket.ticketDigest ||
        ticket.boundAgentId !== agent.id || ticket.status !== "bound" || agent.workspaceId !== binding.workspaceId ||
        binding.parentAgentId !== agent.parentAgentId || binding.provider !== agent.provider) continue;
    const labels = canonicalSwarmLabels(binding, agent);
    if (labels) directory.set(agent.id, { ...agent, labels, roleId: binding.roleId, dispatchId: binding.dispatchId });
  }
}

function sleepingCommander(agent?: HostAgent | null) {
  return agent?.status === "closed" && !agent.archivedAt && !("archived" in agent && agent.archived) &&
    resolveSessionIdentity(agent).isCommander;
}

// V1 has no closed member status. Adapt only the display directory and its
// owner checks, keeping authorization and host snapshots on the real status.
function sleepingDashboardContext(context: LiveSwarmContext) {
  const root = { ...context.root, status: "idle" as const };
  const agentsById = new Map(context.agentsById).set(root.id, root);
  return { ...context, root, agentsById };
}

function sleepingDashboardView(view: RootView): RootView {
  const context = sleepingDashboardContext(view.context);
  return { ...view, root: context.root, context };
}

function workspaceDashboard(view: RootView, state: SwarmRootRuntimeState | null) {
  const { context, paseo, localServerId, rootCommanderId, pendingWakeupAgentIds } = view;
  const agentsById = new Map<string, SwarmScopeAgentRecord>();
  let directoryComplete = true;
  for (const [id, agent] of context.agentsById) {
    const serverId = swarmServerId(paseo, id);
    if (!serverId) directoryComplete = false;
    if (serverId !== localServerId) continue;
    // Discovery may fill an absent workspace from labels. Never use that fallback for navigation.
    const workspaceId = agent.snapshot.workspaceId?.trim() || null;
    agentsById.set(id, { ...agent, workspaceId });
  }
  const bindingAgentIds = new Set<string>();
  for (const job of state?.dispatchJobs ?? []) {
    if (holdsSwarmDispatchSlot(job)) bindingAgentIds.add(job.preallocatedAgentId);
  }
  return buildSwarmDashboardProjection({
    rootCommanderId, localServerId, agentsById, pendingWakeupAgentIds, bindingAgentIds, directoryComplete,
    routing: state ? routingContext(context, state) : null,
  });
}

function deliveryReady(state: SwarmRootRuntimeState, member: SwarmRunMember) {
  const job = state.dispatchJobs?.find(item => item.dispatchId === member.dispatchId);
  return !job || job.phase === "manual" || job.phase === "queued" || job.phase === "started";
}

function readEvents(context: LiveSwarmContext, state: SwarmRootRuntimeState, actor: SwarmActor, input: SwarmBoardInput) {
  const { afterSeq, beforeSeq, kind, taskId, limit } = input;
  const visible = projectVisibleSwarmEvents(routingContext(context, state), actor.agentId, readSwarmJournal(state).events);
  const ids = new Set(visible.map(event => event.seq));
  const page = readSwarmEvents(state, { afterSeq, beforeSeq, kind, taskId, limit }, event => ids.has(event.seq));
  return { ...page, ok: true as const, status: state.board.status };
}

function readBoard(root: PreparedRoot, state: SwarmRootRuntimeState, actor: SwarmActor, input: SwarmBoardInput, nowMs: number) {
  const { context } = root;
  const { board } = state;
  const { taskId, sinceRevision, beforeRevision, limit, includeCompleted } = input;
  const commander = actor.agentId === actor.rootCommanderId;
  const indexOnly = commander && !taskId;
  const worker = state.workerPool?.workers.find(item => item.agentId === actor.agentId);
  const assignment = board.claims?.find(item => item.agentId === actor.agentId);
  const approvals = commander ? pendingAuthorizations(state) : [];
  const ownTaskId = worker ? assignment?.taskId : context.member.markers.taskId;
  const boundTask = commander ? undefined : board.tasks.find(task => task.taskId === ownTaskId);
  const dependencyId = taskId && boundTask?.dependsOn.includes(taskId) ? taskId : undefined;
  const visible = board.tasks.filter(task => (!taskId || task.taskId === taskId) &&
    (task.taskId === dependencyId || visibleTask(actor, ownTaskId ?? null, task)));
  const taskIds = new Set(visible.map(task => task.taskId));
  const keys = new Set(visible.flatMap(task => task.contractRefs.map(ref => ref.contractKey)));
  // Filter both streams before pagination. A hidden task must behave like an absent task,
  // even if the caller received a direct message about it or shares its role.
  const unavailable = !!taskId && !taskIds.has(taskId);
  const routing = unavailable ? undefined : routingContext(context, state);
  const upstream = routing && boundTask?.dependsOn.length ? projectSwarmDependencies(routing, actor.agentId) : undefined;
  // A resident can be both the previous author and the new downstream owner.
  // Neither authorship nor a contract reference overrides the original audience.
  const fromDependency = (id?: string) => !!id && boundTask?.dependsOn.includes(id);
  const allowedMessages = new Set(upstream?.messages.map(item => item.messageId));
  const projected = dependencyId ? upstream?.messages.filter(item => item.taskId === dependencyId) ?? []
    : routing ? projectVisibleSwarmMessages(routing, actor.agentId, "board").filter(item =>
      !fromDependency(item.taskId) || allowedMessages.has(item.messageId)) : [];
  const contracts = board.contracts.filter(item => {
    if (fromDependency(item.taskId) && !upstream?.contracts.includes(item)) return false;
    if (dependencyId) return item.taskId === dependencyId;
    return (commander && !taskId) || keys.has(item.contractKey) || (item.taskId && taskIds.has(item.taskId));
  });
  const tasks = unavailable && !commander ? [] : board.tasks;
  function projectPage(page: Pick<SwarmBoard, "tasks" | "messages" | "contracts">) {
    const dependencies = upstream && boundTask && page.tasks.includes(boundTask)
      ? taskDependencies({ tasks, ...upstream }, boundTask, page.contracts) : undefined;
    const inlineContracts = dependencies?.flatMap(row => row.messages.flatMap(message =>
      message.body && message.contractKey && message.contractVersion
        ? [{ contractKey: message.contractKey, version: message.contractVersion }] : []));
    return { ...compactSwarmReadPage(page, inlineContracts), ...(dependencies && { dependencies }) };
  }
  const view = readSwarmBoardView({ ...board, tasks, contracts },
    { actor, taskId, sinceRevision, beforeRevision, limit, includeCompleted }, boundTask, { messages: projected, projectPage });
  if (!view.ok) return view;
  const hidden = !commander && !!taskId && !view.tasks.length;
  const ownTask = boundTask && view.tasks.includes(boundTask) ? boundTask : undefined;
  const position = hidden ? { eventSeq: 0, evictedThroughSeq: 0 } : journalPosition(state);
  const lead = !hidden && actor.leadTaskId && context.member.depth === 1 && board.status === "active";
  const helpers = lead ? measureCapacity(capacityInput(root.view, state, nowMs)).helpersByLead.get(actor.agentId) ?? 0 : 0;
  const waitingRefs = createSwarmWaitingRefResolver(visible, contracts);
  const pausedMembers = commander && routing ? routing.members.flatMap(member => {
    if (member.agentId === board.rootCommanderId || (taskId && member.taskId !== taskId)) return [];
    const reason = state.deliveryState?.[swarmMemberDeliveryKey(member)]?.pausedReason;
    if (!reason || reason === "circuit_breaker") return [];
    return [{ agentId: member.agentId, roleId: member.roleId, taskId: member.taskId ?? null,
      attempt: member.attempt ?? null, reason }];
  }) : [];
  const { reconciled, corrupted, ...snapshot } = state;
  const nearLimit = commander && Buffer.byteLength(JSON.stringify(snapshot)) > MAX_SWARM_SNAPSHOT_BYTES * 0.8;
  return {
    ...(nearLimit && { snapshotWarning: SWARM_SNAPSHOT_WARNING }),
    ...(pausedMembers.length && { pausedMembers }),
    ...(lead && { remainingHelperSlots: Math.max(0, DEFAULT_LEAD_MAX_HELPERS - helpers) }),
    ...view, ...projectPage(view), runId: board.runId, generation: board.generation, ...position,
    ...(state.workerPool && { poolVersion: state.workerPool.poolVersion, poolProtocol: board.poolProtocol,
      ...(commander && { desiredByRole: state.workerPool.desiredByRole }),
      ...(approvals.length && { pendingAuthorizations: approvals, hint: workerApprovalHint(approvals, root.view, state) }),
      ...(worker && { workerId: worker.workerId, workerVersion: worker.workerVersion, workerState: worker.state,
        workerEpoch: state.workerDispatchJobs?.find(job => job.workerId === worker.workerId)?.workerEpoch,
        claim: assignment ? claimDetails(assignment, ownTask) : null,
        claimId: assignment?.claimId, claimVersion: assignment?.version }),
    }),
    ...(indexOnly && { taskDetailHint: "带 taskId 读取任务详情。查看待合并任务请加 includeCompleted:true。" }),
    brief: view.brief ? publicBriefSummary(view.brief) : null,
    fileClaims: hidden || dependencyId ? [] : (board.fileClaims ?? []).filter(claim => taskIds.has(claim.taskId)),
    ...(commander && { returnedWorktrees: (board.returnedWorktrees ?? []).filter(tree => !taskId || taskIds.has(tree.taskId)) }),
    tasks: view.tasks.filter(task => taskIds.has(task.taskId)).map(task => {
      const summary = taskSummary(task, waitingRefs(task.waitingOn, task.taskId));
      if (indexOnly) return taskIndexEntry(task, summary, board.claims ?? []);
      if (dependencyId) {
        const { taskId, roleId, status, version, integrationStatus, branchName } = summary;
        return { taskId, roleId, title: task.title, status, version, attempt: task.attempt, integrationStatus, branchName,
          evidence: task.evidence, ...evidenceNotice(task) };
      }
      return {
        // A pool task keeps its notes when it is sent back. Other runs replan it with new ones.
        ...state.handoffs?.find(entry => entry.taskId === task.taskId && (task.claimMode || entry.attempt === task.attempt)),
        ...(task.candidate && { candidate: task.candidate }),
        ...(task.claimMode && { claimMode: task.claimMode, priority: task.priority,
          slots: task.slots?.map(({ candidateModel, ...slot }) => slot),
          quorum: task.quorum, maxParticipants: task.maxParticipants, settlement: task.settlement,
          approvalState: task.approvalState, cancelRequested: task.cancelRequested,
          ...(commander && {
            claims: board.claims?.filter(item => item.taskId === task.taskId).map(item => claimDetails(item, task)),
            participations: task.participations, settlementSummary: task.settlementSummary,
          }),
        }),
        claimScopes: task.claimScopes, feedback: task.feedback, returnedBy: task.returnedBy, reviewedBy: task.reviewedBy,
        ...summary, title: task.title, goal: task.goal, writePaths: task.writePaths, resources: task.resources,
        attempt: task.attempt, progressNote: task.progressNote, evidence: task.evidence, blocker: task.blocker,
        ...evidenceNotice(task),
        contractRefs: task.contractRefs, needsContractReview: task.needsContractReview,
      };
    }),
    readyTaskIds: view.readyTaskIds.filter(id => taskIds.has(id)),
  };
}

function ownerExited(context: LiveSwarmContext, task?: SwarmTask) {
  return !!task?.ownerAgentId && agentExited(context, task.ownerAgentId);
}

function agentExited(context: LiveSwarmContext, id: string) {
  const owner = context.directory.get(id);
  return !owner || !!owner.archived || !!owner.archivedAt || ["closed", "archived", "error", "errored"].includes(owner.status);
}

function ticketExited(context: LiveSwarmContext, ticket: SwarmReservation, nowMs: number) {
  if (ticket.status === "bound") return !!ticket.boundAgentId && agentExited(context, ticket.boundAgentId);
  // SDK creation can precede directory publication. An empty scan during recovery proves nothing.
  let observed = false;
  for (const agent of context.directory.values()) {
    const markers = parseSwarmAgentMarkers(agent.labels, agent.metadata);
    if (markers.dispatchId !== ticket.dispatchId || !ticket.createNonce || markers.createNonce !== ticket.createNonce) continue;
    if (!agentExited(context, agent.id)) return false;
    observed = true;
  }
  return observed || resolveSwarmReservationDeadline(ticket, nowMs).expired;
}

function boardWrite(
  root: PreparedRoot, state: SwarmRootRuntimeState, actor: SwarmActor, input: SwarmBoardInput, nowMs: number,
): (SwarmBoardWriteResult & { reservations?: SwarmReservationLedger }) | SwarmRuntimeFailure {
  const { context, view } = root;
  const { board, reservations } = state;
  const { action, summary, contractKey, integrationStatus } = input;
  const commander = actor.agentId === actor.rootCommanderId;
  const resident = resolveSwarmWorkerBinding(state, actor.agentId, context.agentsById, context.swarm.maxDepth);
  const ownTask = resident?.claim?.taskId ?? context.member.markers.taskId;
  const taskId = input.taskId ?? (!commander && action === "post" ? ownTask : undefined) ?? undefined;
  const task = board.tasks.find(item => item.taskId === taskId);
  const write = { actor, operationId: input.operationId!, nowMs };
  const target = { taskId: taskId!, expectedVersion: input.expectedVersion! };
  const policy = resolveSwarmPoolPolicy(context.swarm.configured);
  const poolTarget = { ...write, taskId: taskId!, taskVersion: input.expectedVersion! };
  if (input.resolution === "rule_finding") {
    return ruleSwarmFinding(board, {
      ...write, taskId, messageId: input.messageId!, decision: input.decision!,
      reason: input.reason!, expectedVersion: input.expectedVersion!,
    });
  }
  if (action === "post_tasks" || action === "propose_tasks") {
    if (!resident || !input.claimId || !input.tasks || (taskId && taskId !== ownTask)) return fail("FORBIDDEN_ROLE");
    if (input.tasks.some(item => !root.members.has(item.roleId.toLowerCase()))) {
      return fail("ROLE_MISMATCH", "请用 team_get_roster 核对 tasks 中的 roleId，再提交后续任务。");
    }
    const submit = action === "post_tasks" ? postSwarmTasks : proposeSwarmTasks;
    return submit(board, { ...write, claimId: input.claimId, claimVersion: input.expectedVersion!,
      tasks: input.tasks.map(item => ({ ...item, roleId: item.roleId.toLowerCase() })) }, policy);
  }
  if (action === "update" && input.claimId) {
    if (!resident || !task || !input.status || input.status === "pending" || input.status === "claimed") {
      return fail("FORBIDDEN_ROLE");
    }
    const previous = task.participations?.some(row => row.claimId === input.claimId && row.agentId === actor.agentId);
    if (taskId !== ownTask && !previous) return fail("FORBIDDEN_ROLE");
    if (resident.claim?.claimId !== input.claimId && !previous) return fail("CLAIM_NOT_FOUND");
    return updateSwarmClaim(board, { ...write, claimId: input.claimId, claimVersion: input.expectedVersion!,
      status: input.status, progressNote: summary, evidence: input.evidence, blocker: input.blocker,
      waitingOn: input.waitingOn, next: input.next }, { worker: resident.worker, workerEpoch: resident.workerEpoch, policy });
  }
  if (!commander && taskId && (!task || !visibleTask(actor, ownTask, task))) return fail("FORBIDDEN_ROLE");
  if (taskId && !task) return fail("TASK_NOT_FOUND");
  switch (action) {
    case "set_brief":
      if (!commander) return fail("FORBIDDEN_ROLE");
      return setSwarmBrief(board, { ...write, ...briefFields(input)!, expectedVersion: input.expectedVersion! });
    case "send_back":
      if (!commander && (!actor.leadTaskId || task?.parentTaskId !== actor.leadTaskId)) return fail("FORBIDDEN_ROLE");
      if (task?.claimMode) {
        const selected = task.participations?.find(item => item.claimId === input.claimId);
        if (input.claimId && (!selected || !task.slots ||
            (!findSwarmOperation(board, actor.agentId, write.operationId) && !currentSwarmSubmissions(task).includes(selected)))) {
          return fail("CLAIM_NOT_FOUND");
        }
        return sendBackSwarmPoolTask(board, { ...poolTarget, attempt: input.attempt!, feedback: input.feedback!,
          slotId: selected?.slotId });
      }
      if (input.claimId) return invalidField("claimId", "退回旧版任务时请省略 claimId。");
      return sendBackSwarmTask(board, { ...write, ...target, attempt: input.attempt!, feedback: input.feedback! }, reservations);
    case "claim":
      if (commander || taskId !== ownTask) return fail("FORBIDDEN_ROLE");
      return claimSwarmTask(board, { ...write, ...target });
    case "update":
      if (commander ? board.status !== "draining" || input.status !== "failed" || !ownerExited(context, task)
        : taskId !== ownTask) return fail("FORBIDDEN_ROLE");
      return updateSwarmTask(board, {
        ...(commander && { confirmedOwnerExited: true }),
        ...write, ...target, attempt: input.attempt, status: input.status!, progressNote: summary,
        waitingOn: input.waitingOn, evidence: input.evidence ?? (input.status === "done" ? summary : undefined),
        blocker: input.blocker,
      });
    case "post": {
      const { toAgentId, toRoleId, toTaskId } = input;
      if (!commander && (!task || (taskId === ownTask && !resident?.claim && task.ownerAgentId !== actor.agentId))) return fail("FORBIDDEN_ROLE");
      const replay = findSwarmOperation(board, actor.agentId, input.operationId!);
      const legacyReport = !board.poolProtocol && context.swarm.configured.peerWake === undefined && !toTaskId && input.messageKind !== "mention" &&
        !state.reservations.some(ticket => ticket.autoDispatch || ticket.ticketDigest);
      const targets = !replay && !legacyReport && (toAgentId || toRoleId || toTaskId) ? computeSwarmWakeRoutes({
        ...routingContext(context, state), action: "post", actorAgentId: actor.agentId,
        rootPauseReason: state.deliveryState?.[swarmDeliveryKey(board)]?.pausedReason,
        swarmActive: context.swarm.active, peerWakeEnabled: context.swarm.peerWakeEnabled,
        messageKind: input.messageKind!, toAgentId, toTaskId, toRoleId, taskId,
      }) : undefined;
      if (targets && !targets.ok) {
        if (targets.code === "INVALID_TARGET" && toTaskId) {
          return fail("INVALID_TARGET", "目标任务当前无人可接收，可能已结束或尚未认领。请去掉 toTaskId，用 post finding 留在黑板上，或用 mention 和 toRoleId=commander 联系指挥。");
        }
        return fail(targets.code === "UNAUTHORIZED" ? "FORBIDDEN_ROLE" : targets.code);
      }
      const body = input.contractValue ?? input.body ?? summary!;
      const result = postSwarmMessage(board, {
        ...write, kind: input.messageKind!, taskId, body, summary: summary ?? sanitizeSwarmReadableMessage(body, 300),
        contractKey, breaking: input.breaking, toTaskId, toAgentIds: toAgentId ? [toAgentId] : [], toRoleIds: toRoleId ? [toRoleId] : [],
      }, targets?.toAgentIds, board.poolProtocol ? targets?.recipientBindings : undefined);
      if (result.ok && !result.replayed && input.expectedVersion !== undefined && input.expectedVersion !== (task?.version ?? board.revision)) {
        return task ? swarmTaskConflict(task) : swarmVersionConflict("boardRevision", board.revision, board.status);
      }
      return result;
    }
    case "resolve": {
      if (!commander && !actor.leadTaskId) return fail("FORBIDDEN_ROLE");
      const kind = input.resolution ?? (contractKey ? "accept_contract" : integrationStatus ? "set_integration_status" : "unblock_task");
      if (kind === "accept_contract") {
        return resolveSwarmItem(board, { ...write, resolution: { kind, contractKey: contractKey!, version: input.expectedVersion! } });
      }
      if (!commander && task?.parentTaskId !== actor.leadTaskId) return fail("FORBIDDEN_ROLE");
      const claims = board.claims?.filter(claim => claim.taskId === taskId && isActiveSwarmClaim(claim)) ?? [];
      const exited = claims.every(claim => agentExited(context, claim.agentId) &&
        !sleepingWorker(context, state, claim.agentId));
      switch (kind) {
        case "reprioritize": return reprioritizeSwarmTask(board, { ...poolTarget, priority: input.priority! });
        case "cancel_task": return cancelSwarmTask(board, {
          ...poolTarget, reason: input.reason ?? input.blocker ?? summary, ownerExited: claims.length > 0 && exited,
        });
        case "approve_task": return approveSwarmTask(board, { ...poolTarget, reason: input.reason ?? summary });
        case "reject_task": return rejectSwarmTask(board, { ...poolTarget, reason: input.reason ?? input.blocker ?? summary });
        case "split_task":
          if (!input.tasks) return fail("INVALID_INPUT");
          if (!findSwarmOperation(board, actor.agentId, write.operationId)) {
            for (const child of input.tasks) {
              const invalid = validateTaskCandidates(root, child, task);
              if (invalid) return invalid;
            }
          }
          return splitSwarmTask(board, { ...poolTarget, tasks: input.tasks }, policy, candidateModelResolver(root));
        case "settle_task": {
          const settledClaimIds = input.claimId ? [input.claimId] :
            currentSwarmSubmissions(task!).map(item => item.claimId);
          return settleSwarmTask(board, { ...poolTarget, settledClaimIds, settlementSummary: input.evidence! });
        }
      }
      if (kind === "settle_returned_worktree") {
        if (!commander) return fail("FORBIDDEN_ROLE");
        return settleSwarmReturnedWorktree(board, { ...write, ...target, attempt: input.attempt! });
      }
      if (kind === "reassign_task" || kind === "drop_task") {
        const pendingOwner = reservations.some(ticket => ticket.boundAgentId === task?.ownerAgentId &&
          ticket.taskId === taskId && registrationPending(view, ticket, nowMs));
        // The resolution fingerprint includes the exit proof. A replay refers to the
        // revoked attempt even if its replacement has already claimed the task.
        const prior = task?.claimMode && kind === "reassign_task" && findSwarmOperation(board, actor.agentId, write.operationId);
        const replayingRevocation = !!prior && prior.taskId === taskId && prior.revokedClaimIds !== undefined;
        const common = { ...target, ownerExited: replayingRevocation ||
          (!pendingOwner && (task?.claimMode ? exited : ownerExited(context, task))) };
        const resolution = kind === "drop_task"
          ? { kind, ...common, attempt: input.attempt, blocker: input.blocker } : { kind, ...common };
        return settleSwarmItem(board, { ...write, resolution }, reservations, ticket =>
          !registrationPending(view, ticket, nowMs) && ticketExited(context, ticket, nowMs));
      }
      if (kind === "set_integration_status") {
        return resolveSwarmItem(board, { ...write, resolution: { kind, ...target, integrationStatus: integrationStatus! } });
      }
      return resolveSwarmItem(board, { ...write, resolution: { kind, ...target } });
    }
    default:
      return invalidField("action", "请用 read 查询黑板并选择支持的写入操作。");
  }
}

function syncPoolClaims(state: SwarmRootRuntimeState, board: SwarmBoard, nowMs: number,
  context: LiveSwarmContext, revokedClaimIds?: readonly string[]): Pick<SwarmRootPatch, "workerPool" | "executionLeases" | "assignmentOutbox"> {
  const pool = state.workerPool;
  if (!pool || state.board.claims === board.claims) return {};
  const revoked = new Set(revokedClaimIds);
  const retire = new Set<string>();
  for (const claim of state.board.claims ?? []) {
    if (!revoked.has(claim.claimId)) continue;
    const agent = context.directory.get(claim.agentId);
    if (!agent || agent.archived || agent.archivedAt || agent.status === "archived") retire.add(claim.workerId);
  }
  const workers = pool.workers.map(worker => {
    if (!worker.assignment) return worker;
    const claim = board.claims?.find(item => item.workerId === worker.workerId);
    const target = !claim ? "idle" : claim.status === "blocked" ? "blocked" :
      claim.status === "in_progress" ? "working" : "assigned";
    if (worker.state === target) return worker;
    const moved = transitionPoolWorker(worker, { expectedWorkerVersion: worker.workerVersion, state: target, nowMs });
    if (!moved.ok) throw new Error(moved.code);
    if (claim || !retire.has(worker.workerId)) return moved.worker;
    // Returning to idle clears the assignment before the worker can retire.
    let next = moved.worker;
    for (const state of ["retiring", "retired"] as const) {
      const result = transitionPoolWorker(next, { expectedWorkerVersion: next.workerVersion, state, nowMs });
      if (!result.ok) throw new Error(result.code);
      next = result.worker;
    }
    return next;
  });
  const patch: SwarmRootPatch = { workerPool: { ...pool, workers } };
  if (retire.size) {
    const leases = pool.leases.map(lease => lease.status === "active" && retire.has(lease.workerId)
      ? { ...lease, status: "released" as const } : lease);
    patch.workerPool = { ...pool, workers, leases, poolVersion: pool.poolVersion + 1 };
  }
  if (revoked.size && state.executionLeases) {
    patch.executionLeases = state.executionLeases.map(lease => lease.status === "active" && revoked.has(lease.claimId)
      ? { ...lease, status: "revoked" } : lease);
  }
  if (revoked.size && state.assignmentOutbox) {
    patch.assignmentOutbox = state.assignmentOutbox.map(item => isUnsettledAssignment(item) && revoked.has(item.claimId)
      ? { ...item, status: "suppressed", nextRetryAtMs: null } : item);
  }
  return patch;
}

function notificationPatch(
  context: LiveSwarmContext, state: SwarmRootRuntimeState, actor: Pick<SwarmActor, "agentId" | "roleId">, input: SwarmBoardInput,
  result: { board: SwarmBoard; receipt: SwarmOperationReceipt; revokedClaimIds?: string[] }, reservations: SwarmReservationLedger, nowMs: number,
  scheduled?: SwarmSchedulerPatch,
): SwarmRootPatch {
  const { board, receipt } = result;
  const explicitEvents = [...scheduled?.context.explicitEvents ?? []];
  const { action, taskId, contractKey } = input;
  const pool = scheduled ? { workerPool: scheduled.workerPool }
    : syncPoolClaims(state, board, nowMs, context, result.revokedClaimIds ?? receipt.revokedClaimIds);
  const directory = routingContext(context, state);
  // Verify the sender against the committed assignment, which can be idle
  // or a different seat. Retire the previous delivery keys below.
  const routing = action === "update" && (input.status === "done" || input.status === "failed") && pool.workerPool
    ? routingContext(context, { ...state, board, ...pool }) : directory;
  const pausedAgentIds = new Set(routing.members.filter(member =>
    state.deliveryState?.[swarmMemberDeliveryKey(member)]?.pausedReason).map(member => member.agentId));
  const common = {
    ...routing, board, previousBoard: state.board, actorAgentId: actor.agentId, pausedAgentIds,
    rootPauseReason: state.deliveryState?.[swarmDeliveryKey(board)]?.pausedReason,
    swarmActive: context.swarm.active, peerWakeEnabled: notificationPolicy(board, context.swarm),
  };
  let routes: SwarmWakeResult | undefined;
  if (action === "post" && receipt.messageId && !receipt.deduplicated) {
    routes = computeSwarmWakeRoutes({
      ...common, action, taskId: taskId ?? receipt.taskId ?? context.member.markers.taskId ?? undefined, messageKind: input.messageKind!, messageId: receipt.messageId,
      toTaskId: input.toTaskId, toAgentId: input.toAgentId, toRoleId: input.toRoleId,
      contractKey, contractVersion: receipt.contractVersion, breaking: input.breaking,
    });
  } else if ((action === "update" || action === "send_back") && taskId) {
    routes = computeSwarmWakeRoutes({ ...common, action, taskId });
  } else if (action === "resolve") {
    if (contractKey && (!input.resolution || input.resolution === "accept_contract")) {
      routes = computeSwarmWakeRoutes({ ...common, action, resolution: "accept_contract", contractKey });
    } else if (taskId && input.resolution === "cancel_task") {
      routes = computeSwarmWakeRoutes({ ...common, action, resolution: input.resolution, taskId });
    } else if (taskId && (input.resolution === "unblock_task" || (!input.resolution && !input.integrationStatus))) {
      routes = computeSwarmWakeRoutes({ ...common, action, resolution: "unblock_task", taskId });
    }
  }
  const suppressed: SwarmEventDraft[] = [];
  const patch = retireSwarmTaskWakes(state, board, suppressed);
  const pending = patch.pendingNotifications ?? state.pendingNotifications ?? [];
  const retired = new Set(directory.members.filter(member => member.claimId
    ? !board.claims?.some(claim => claim.claimId === member.claimId)
    : member.taskId && !board.tasks.some(task =>
    task.taskId === member.taskId && task.attempt === member.attempt && activeTask(task) && !task.dropped))
    .map(swarmMemberDeliveryKey));
  const remaining = pending.filter(item => item.needsResync || (!retired.has(item.deliveryKey) &&
    (!item.taskId || !item.attempt || board.tasks.some(t => t.taskId === item.taskId && t.attempt === item.attempt))));
  if (state.criticalAlerts) {
    patch.criticalAlerts = (patch.criticalAlerts ?? state.criticalAlerts).filter(alert => !retired.has(alert.deliveryKey) &&
      board.tasks.some(task => task.taskId === alert.taskId && task.attempt === alert.attempt && !task.dropped));
  }
  if (state.capacityDeferrals) {
    patch.capacityDeferrals = state.capacityDeferrals.filter(item => !retired.has(item.deliveryKey) &&
      (remaining.some(intent => intent.needsResync || intent.deliveryKey === item.deliveryKey) ||
        patch.criticalAlerts?.some(alert => alert.deliveryKey === item.deliveryKey) ||
        (patch.parentAlerts ?? state.parentAlerts)?.some(alert => pendingParentAlert(alert) &&
          directory.members.some(member => member.agentId === alert.recipientId && swarmMemberDeliveryKey(member) === item.deliveryKey))));
  }
  if (retired.size && state.deliveryState) {
    patch.deliveryState = Object.fromEntries(Object.entries(patch.deliveryState ?? state.deliveryState)
      .filter(([key, cursor]) => !retired.has(key) || cursor.queuedWithdrawals?.length));
  }
  if (state.dispatchJobs && (action === "send_back" || action === "resolve" || action === "update" || action === "claim")) {
    patch.dispatchJobs = state.dispatchJobs.map(job => {
      const current = board.tasks.find(task => task.taskId === job.taskId);
      if (!current || ["cancelled", "failed", "manual", "started"].includes(job.phase)) return job;
      if (current.dropped || current.attempt !== job.attempt || current.awaitingRedispatch) {
        return { ...job, phase: "cancelled", phaseUpdatedAtMs: nowMs };
      }
      if (current.ownerAgentId === job.preallocatedAgentId && job.phase === "queued") {
        return { ...job, phase: "started", phaseUpdatedAtMs: nowMs };
      }
      return job;
    });
  }
  const next = deriveSwarmEvents(state, { board, reservations, ...pool }, scheduled?.context ?? { action, atMs: nowMs });
  const fromSeq = readSwarmJournal(state).seq + 1;
  const throughSeq = fromSeq + next.length - 1;
  if (routes?.ok && next.length) {
    for (const route of routes.routes) {
      const target = routing.members.find(member => member.agentId === route.targetAgentId);
      if (!target || !deliveryReady(state, target)) continue;
      const { deliveryKey, wakeReason, taskId, attempt, peerWakeRequired } = route;
      const cancellation = route.channel === "assignment" && route.summary === TASK_CANCELLED;
      if (wakeReason === "completion" || cancellation) {
        // A commit can affect multiple tasks and seats. A read of this task alone
        // must acknowledge its notification.
        const index = next.findIndex(event => event.taskId === taskId && event.attempt === attempt &&
          (cancellation ? isSwarmCancellation(event) : event.kind === "status_changed" && event.toStatus === "done"));
        if (index >= 0) {
          const seq = fromSeq + index;
          remaining.push({ deliveryKey, wakeReason, taskId, attempt, peerWakeRequired, actorAgentId: actor.agentId,
            fromSeq: seq, throughSeq: seq });
        }
        continue;
      }
      if (wakeReason === "blocker" && route.deduplicationKey) {
        const key = ticketHash(route.deduplicationKey);
        const consumed = patch.failureKeys ?? state.failureKeys ?? [];
        if (consumed.includes(key)) continue;
        patch.failureKeys = [...consumed, key];
      }
      const ticket = reservations.find(item => item.boundAgentId === actor.agentId && item.status === "bound" &&
        item.taskId === taskId && (item.taskAttempt ?? 1) === attempt) ??
        swarmClaimTicket(directory, state.board.claims?.find(item => item.agentId === actor.agentId && item.taskId === taskId));
      const parentBlocker = action === "post" && input.messageKind === "blocker" && ticket &&
        (target.agentId === ticket.parentAgentId || target.agentId === board.rootCommanderId);
      if (wakeReason === "blocker" && (action === "update" || parentBlocker)) {
        // Commit the private address alongside the public event. Both the
        // journal and the compacted resync range can expire before delivery.
        const summary = action === "update" && input.status === "failed" ? "TASK_FAILED" : "TASK_BLOCKED";
        const seq = throughSeq + explicitEvents.length + 1;
        explicitEvents.push({ kind: "peer_wake", actorAgentId: actor.agentId, targetAgentId: target.agentId, targetRoleId: target.roleId,
          taskId, attempt, wakeReason, deliveryStatus: "deferred", summary, count: 1,
          fromSeq: seq, throughSeq: seq });
        if (ticket) {
          // Tie the outbox fallback to the same journal entry as the normal batched delivery.
          // A failed pool claim was released by this commit. Its ticket belongs to the prior board.
          const source = board.poolProtocol && summary === "TASK_FAILED" ? state : { ...state, board };
          stageSwarmParentAlert(source, patch, {
            ticket, recipientId: target.agentId, progressEpoch: seq, peerWakeRequired,
            kind: summary === "TASK_FAILED" ? "task_failed" : "task_stalled", lastErrorCode: summary,
          }, nowMs);
        }
        if (taskId && attempt) {
          (patch.criticalAlerts ??= []).push({ kind: summary, senderAgentId: actor.agentId, peerWakeRequired,
            recipientAgentId: target.agentId, deliveryKey, taskId, attempt, eventSeq: seq, revision: board.revision });
        }
        remaining.push({ deliveryKey, wakeReason, taskId, attempt, peerWakeRequired, actorAgentId: actor.agentId,
          fromSeq: seq, throughSeq: seq, escalation: summary });
      } else {
        remaining.push({ deliveryKey, wakeReason, taskId, attempt, peerWakeRequired, actorAgentId: actor.agentId, fromSeq, throughSeq });
      }
    }
  }
  if (remaining.length || pending.length) patch.pendingNotifications = remaining;
  if (input.resolution !== "reprioritize" && context.swarm.peerWakeEnabled && next.some(event => event.kind !== "message_posted")) {
    patch.stallState = { lastProgressAtMs: nowMs, lastProgressEventSeq: throughSeq,
      reminderCount: 0, lastReminderAtMs: null, paused: false };
  }
  explicitEvents.push(...suppressed);
  return { ...pool, ...patch, context: { action, actorAgentId: actor.agentId, actorRoleId: actor.roleId,
    ...scheduled?.context, explicitEvents } };
}

function boardResult(board: SwarmBoard, replayed: boolean) {
  const { runId, generation, revision, status } = board;
  return { ok: true as const, runId, generation, revision, status, replayed };
}

type SubscriptionSyncResult =
  | { kind: "event"; event: SwarmUpdatesEvent }
  | { kind: "retryable" }
  | { kind: "none" };
type UpdateListener = (event: SwarmUpdatesEvent) => void;
type UpdateFilter = { serverId?: string; workspaceId?: string; rootCommanderId?: string };
type PermissionSource = { paseo: HostPaseoApi; context?: Pick<LiveSwarmContext, "directory"> };
type PermissionCheck = { serverId: string; rootCommanderId: string; paseo: HostPaseoApi; atMs: number };
type PermissionRecovery = { work: Promise<boolean>; pendingRerun?: PermissionSource };
type PermissionRecheck = { timer: ReturnType<typeof setTimeout>; source: PermissionSource };

function permissionRecoveryKey({ serverId, rootCommanderId, board }: SwarmRootRuntimeState) {
  return JSON.stringify([serverId, rootCommanderId, board.runId]);
}

function mergePermissionSource(prior: PermissionSource | undefined, incoming: PermissionSource): PermissionSource {
  // A directory is only a hint. A requested full scan must run before hints can narrow the next pass.
  if (prior && (!prior.context?.directory || !incoming.context?.directory)) return { paseo: incoming.paseo };
  return incoming;
}

export class SwarmRuntimeService {
  private readonly options: SwarmRuntimeServiceOptions;
  private readonly store: SwarmStore;
  private readonly watchdog: SwarmWatchdogScheduler;
  private readonly permissions: SwarmPermissionAlerts;
  private readonly permissionWork = new Set<Promise<unknown>>();
  private readonly permissionRecoveries = new Map<string, PermissionRecovery>();
  private readonly permissionRechecks = new Map<string, PermissionRecheck>();
  private readonly permissionChecks = new Map<string, PermissionCheck>();
  private readonly pendingPermissionRecovery = new Set<string>();
  private readonly permissionReconcileMs: number;
  private observedPaseo?: HostPaseoApi;
  private startupRecovery: "idle" | "running" | "rerun" | "complete" = "idle";
  private startupRetry?: ReturnType<typeof setTimeout>;
  private startupRecoveryNextAllowedAtMs = 0;
  private startupHostAvailable = false;
  private readonly now: () => number;
  private readonly schedulers = new Map<string, SwarmPoolScheduler>();
  private readonly lastPoolRecovery = new Map<string, string>();
  private readonly missingModelsByDirectory = new Map<string, Set<string>>();
  private readonly modelRefreshes = new Map<string, {
    retryAtMs: number;
    pending?: Promise<ProviderCatalogReadResult | undefined>;
  }>();
  private readonly pullScope = new AsyncLocalStorage<{
    workerId: string; workerVersion: number; operationId: string; signal?: AbortSignal;
  }>();
  private readonly dispatchers = new Map<string, SwarmDispatchCoordinator>();
  private readonly ancestorReloads = new Map<string, Promise<unknown>>();
  private readonly bells = new Map<string, SwarmDoorbell>();
  private readonly turns = new Map<string, {
    openSeq: number; turnId: string | null; deliveryKey?: string; ambiguous: boolean; sessionSeq?: number;
    rootId?: string;
    workerId?: string;
    workerEpoch?: number;
    claimId?: string;
    overlapping: number;
    afterReceived?: boolean;
    remainingAfters?: number;
    settling?: Promise<void>;
    pendingOutcome?: { outcome: TurnOutcome; errorOutputCode?: SwarmTurnErrorCode };
    settledOutcome?: TurnOutcome;
    priorCancellation?: boolean;
    startedAtMs: number;
    turnGeneration: TurnGeneration;
    verifyAnonymous: boolean;
    origin?: ReturnType<typeof captureSwarmTurnOrigin>;
  }>();
  // The generation survives turn.after so a complete intervening turn also invalidates an older read.
  private readonly turnGenerations = new Map<string, TurnGeneration>();
  // Extra anonymous callbacks still owed beyond the current turn.
  private readonly evictedAnonymousTurns = new Map<string, number>();
  private readonly retainedClaims = new AsyncLocalStorage<ReadonlySet<string>>();
  private readonly verifyingRetirements = new Set<RetirementProof>();
  private readonly coordinators = new Map<string, WorkspaceClaimCoordinator>();
  private readonly conflictCache = new Map<string, SwarmClaimReplayCache>();
  // The bounded replay cache retains the original conflicts array for each operation.
  private readonly conflictAudits = new WeakMap<SwarmClaimReplayCache[number]["conflicts"], { eventSeq?: number; hint?: string }>();
  private readonly warningEdges = new Map<string, readonly JournalWarning[]>();
  private readonly publishedSeq = new Map<string, number>();
  private readonly views = new Map<string, RootView>();
  private readonly emptyRootViews = new Map<string, { scanSeq: number; view: RootView | null }>();
  private evictedEmptyOccupancySeq = 0;
  private readonly agentTitles = new Map<string, {
    seq: number; title: string | null; rename?: { supersededTitles: Set<string | null>; until: number };
  }>();
  private readonly pendingWorktreeClaims = new Map<string, SwarmClaim>();
  private titleReadSeq = 0;
  private evictedTitleSeq = 0;
  private readonly dispatchStatus = new Map<string, SwarmAutoDispatchRuntimeStatusOutput>();
  private readonly statusListeners = new Set<{ serverId: string; listener: DispatchStatusListener }>();
  private dispatchWindow?: DispatchWindow;
  private readonly planWindows = new Map<string, DispatchWindow | null>();
  private statusExpiry?: { timer: ReturnType<typeof setTimeout>; deadline: number };
  private readonly pendingOpenViews = new Map<string,
    { view: RootView } | { rollbackWorkspaceId: string | null }>();
  private readonly pendingPlanViews = new Map<string, RootView>();
  private readonly listeners = new Set<{ filter: UpdateFilter; listener: UpdateListener }>();
  private readonly unsubscribeStore: () => void;
  private readonly unsubscribeWatchdog: () => void;
  private disposed = false;
  private readonly disposeController = new AbortController();
  // Plans must recheck launch authority after a commit. Board operations check
  // versions under the lock and only need a fresh directory when occupancy changes.
  private readonly lastCommittedScanSeq = new Map<string, number>();
  private readonly lastOccupancyScanSeq = new Map<string, number>();
  private readonly planScans = new Map<string, number>();
  private readonly taskBindings = new Map<string, Map<string, { runId: string; attempt: number; scanSeq: number }>>();
  private readonly closedAgents = new Map<string, CloseEvidence & { openSeq?: number; interrupted?: boolean }>();
  private readonly startupResumeDeadline: number;
  private readonly closedWorkerTurns = new Map<string, {
    runId: string; claimId: string; attempts: number; check?: Promise<boolean | null>;
  }>();
  private readonly activeCloseSeqs = new Map<string, number>();
  private readonly retiredCloseSeqByAgent = new Map<string, CloseEvidence>();
  private readonly treeCloseSeqByOwner = new Map<string, CloseEvidence>();
  private evictedCloseSeq = 0;
  private readonly registrations = new Map<string, Map<string, number>>();
  private readonly inFlightScansByRoot = new Map<string, Set<TrackedScan>>();
  // Resumed runs, with their resume time, whose work has not been picked up again yet.
  private readonly resumedRoots = new Map<string, number>();
  private settingsSeq = 0;
  private pruning?: Promise<number>;
  private readonly coldPrunes = new Map<string, Promise<{ ok: boolean }>>();

  constructor(options: SwarmRuntimeServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.startupResumeDeadline = this.now() + STARTUP_RESUME_GRACE_MS;
    this.permissionReconcileMs = Math.max(1, options.permissionReconcileMs ?? 15_000);
    this.store = options.store ?? new SwarmStore({
      directory: options.directory, paseoHome: options.paseoHome ?? process.env.PASEO_HOME ?? join(options.homeDir, ".paseo"),
      now: this.now,
    });
    this.watchdog = options.watchdog ?? new SwarmWatchdogScheduler({
      now: this.now,
      // At the instant of expiry the timer must still be allowed to run its drain callback.
      isEnabled: () => this.isReady(),
      expiresAtMs: key => {
        const settings = this.options.getSettings();
        const swarm = resolveSwarmModeState(settings.swarmMode, this.now());
        if (!settings.enabled || !swarm.enabled) return null;
        const state = this.watchdogState(key);
        if (!state || state.corrupted || state.board.status !== "active") return null;
        // drainInactive preserves a pending Brief. Its next decision wakes this Root.
        if (swarm.expired && !checkSwarmBriefPlan(state.board.brief, state.board).ok) return null;
        let deadline = swarm.expiresAt;
        if (!this.views.has(key)) return deadline;
        for (const ticket of state?.reservations ?? []) {
          if (ticket.status !== "reserved") continue;
          const { expiry } = resolveSwarmReservationDeadline(ticket, this.now());
          deadline = Math.min(deadline ?? expiry, expiry);
        }
        return deadline;
      },
      runtimeDeadlineMs: key => {
        const view = this.views.get(key);
        const state = this.watchdogState(key);
        const permission = this.permissionChecks.get(key)?.atMs;
        if (!state || state.corrupted || state.board.status === "completed" ||
            (state.board.status === "active" && !checkSwarmBriefPlan(state.board.brief, state.board).ok && !this.enabled())) {
          return permission ?? null;
        }
        const deadlines = this.dispatchDeadlines(state);
        if (permission !== undefined) deadlines.push(permission);
        if (state.board.status === "draining") {
          deadlines.push(...this.drainingDeadlines(state));
          return deadlines.length ? Math.min(...deadlines) : null;
        }
        if (view) {
          if (view.context.resumeDeadlineMs) deadlines.push(view.context.resumeDeadlineMs);
          if (view.stallDeadlineMs) deadlines.push(view.stallDeadlineMs);
          if (view.heldDeadlineMs) deadlines.push(view.heldDeadlineMs);
          const busy = this.bells.get(state.serverId)?.busyDeadline(state.rootCommanderId);
          if (busy !== undefined) deadlines.push(busy);
        }
        return deadlines.length ? Math.min(...deadlines) : null;
      },
      evaluateRoot: async (key, nowMs) => {
        const check = this.permissionChecks.get(key);
        if (check && check.atMs <= nowMs) {
          const current = this.store.getState(check.serverId, check.rootCommanderId);
          if (!current || !this.needsPermissionCheck(current)) {
            this.permissionChecks.delete(key);
          } else {
            check.atMs = nowMs + this.permissionReconcileMs;
            void this.schedulePermissionRecovery(check, current);
          }
        }
        let view = this.views.get(key);
        // Cold or completed runs can still need a deadline without a live board summary.
        const quiet = {
          evaluatedAtMs: nowMs, warnings: [], warningCount: 0, errorCount: 0, nextDeadlineMs: null,
          bottleneckReason: "none" as const, recommendedAction: "none" as const,
        };
        const permissionOnly = () => this.permissionChecks.has(key) ? quiet : null;
        let state = this.watchdogState(key);
        if (!state || state.corrupted || state.board.status === "completed") return permissionOnly();
        const paseo = view?.paseo ?? check?.paseo ?? this.observedPaseo;
        if (state.board.status === "active" || canAutoResume(state, nowMs)) {
          state = (await this.syncRunStatus(state, paseo)).state;
          if (!state || state.corrupted || state.board.status === "completed") return permissionOnly();
          view = this.views.get(key);
        }
        if (state.board.status === "draining") {
          if (!paseo) return permissionOnly();
          const { serverId, rootCommanderId, board } = state;
          if (this.dispatchDeadlines(state).some(at => at <= nowMs)) {
            // In draining the coordinator can only reconcile existing effects. Admit
            // the exact persisted run under the Root lock, without a live directory.
            if (!state.reconciled) {
              const ready = await this.store.markReconciled(serverId, rootCommanderId, state);
              if (!ready.ok) throw new Error(ready.code);
              state = ready.state;
            }
            await this.dispatcher(paseo, serverId).recover(state, this.signal);
            state = this.store.getState(serverId, rootCommanderId);
            if (state?.board.status !== "draining" || state.corrupted || !matchesRun(state, board)) return permissionOnly();
          }
          if (this.drainingDeadlines(state).some(at => at <= nowMs)) {
            const bell = this.doorbell(paseo, serverId);
            await bell.settleDraining(rootCommanderId);
            if ((bell.busyDeadline(rootCommanderId) ?? Infinity) <= nowMs) await bell.recheckBusy(rootCommanderId, nowMs);
            state = this.store.getState(serverId, rootCommanderId);
            if (state?.board.status !== "draining" || state.corrupted || !matchesRun(state, board)) return permissionOnly();
          }
          if (!this.permissionChecks.has(key) && !this.hasDrainingDeadlines(state) &&
              !view?.watchdogAgents.some(agent => agent.pendingPermissionsCount)) return null;
          if (!view) return quiet;
          return { ...this.evaluate(state, view, nowMs), nextDeadlineMs: null };
        }
        if (!this.enabled()) return permissionOnly();
        const resumedAtMs = this.resumedRoots.get(key);
        if (resumedAtMs !== undefined) {
          const reconciled = await this.reconcileResumed(key, state, paseo, nowMs - resumedAtMs);
          view = this.views.get(key);
          state = this.watchdogState(key);
          if (!state || state.corrupted || state.board.status !== "active") return permissionOnly();
          if (reconciled && view) {
            await this.recoverWork(view, state);
            state = this.store.getState(view.localServerId, view.rootCommanderId);
            if (!state || state.board.status !== "active") return permissionOnly();
          }
        }
        const dispatchDue = this.dispatchDeadlines(state).some(at => at <= nowMs);
        if (!view && !dispatchDue) return permissionOnly();
        if (dispatchDue || (view?.context.resumeDeadlineMs ?? Infinity) <= nowMs || state.reservations.some(ticket =>
          ticket.status === "reserved" && resolveSwarmReservationDeadline(ticket, nowMs).expired)) {
          if (!paseo) throw new SwarmWatchdogRetry("HOST_UNAVAILABLE");
          await this.reconcileDeadline(key, paseo, state, view?.workspaceId);
          view = this.views.get(key);
          state = this.watchdogState(key);
          if (!state || state.corrupted || state.board.status !== "active") return null;
        }
        if (!view) return permissionOnly();
        if (dispatchDue && !this.dispatching(state)) {
          await this.recoverWork(view, state);
          state = this.store.getState(view.localServerId, view.rootCommanderId);
          if (!state || state.board.status !== "active") return null;
        }
        const bell = this.bells.get(state.serverId);
        if (state.reconciled && bell && (bell.busyDeadline(state.rootCommanderId) ?? Infinity) <= nowMs) {
          await bell.recheckBusy(state.rootCommanderId, nowMs);
          state = this.store.getState(view.localServerId, view.rootCommanderId);
          if (!state || state.board.status !== "active") return null;
        }
        if (state.reconciled) {
          this.wakeIdleWorkers(view.paseo, state);
          await this.evaluateStall(state, view, nowMs);
        }
        state = this.store.getState(view.localServerId, view.rootCommanderId);
        if (!state || state.board.status !== "active") return null;
        let summary = this.evaluate(state, view, nowMs);
        // Inspect queues when a task warning would be published, or to observe
        // the release of a previous hold. Normal activity retains the task deadline.
        if (view.heldAgentIds?.size || summary.warnings.some(item => item.taskId && item.agentId)) {
          await this.refreshHeldQueues(state, view);
          if (this.views.get(key) !== view || this.store.getState(view.localServerId, view.rootCommanderId) !== state) {
            return this.watchdog.getSummary(key);
          }
          summary = this.evaluate(state, view, nowMs);
        }
        if (summary.warnings.length || state.journal?.watchdogSignature) {
          const saved = await this.store.saveWatchdogEdges(state, summary.warnings, this.warningEdges.get(key) ?? [], nowMs);
          if (saved.ok) this.warningEdges.set(key, summary.warnings);
        }
        return summary;
      },
    });
    this.permissions = new SwarmPermissionAlerts(this.store, this.signal, ({ serverId, ticket, agentId, paseo }, count) => {
      const key = rootKey(serverId, ticket.rootCommanderId);
      const view = this.views.get(key);
      if (this.disposed) return;
      const state = this.store.getState(serverId, ticket.rootCommanderId);
      if (state) this.trackPermissionCheck(state, paseo);
      if (!view) {
        if (state) this.emit(state, "watchdog");
        return;
      }
      const item = view.watchdogAgents.find(agent => agent.agentId === agentId);
      if (item?.pendingPermissionsCount === count || (!item && !count)) return;
      const updated = { agentId, status: "running", ...item, pendingPermissionsCount: count, updatedAtMs: this.now() };
      view.watchdogAgents = [...view.watchdogAgents.filter(agent => agent !== item), updated];
      void this.watchdog.notifyRootActivity(key).catch(() => {});
    }, () => this.isReady() && this.options.getSettings().enabled);
    this.unsubscribeStore = this.store.subscribe((event, bindings, previous) => {
      const state = this.store.getState(event.serverId, event.rootCommanderId);
      if (!state) return;
      const key = rootKey(state.serverId, state.rootCommanderId);
      const pending = this.pendingOpenViews.get(key);
      const started = event.reason === "reset" || (event.reason === "lifecycle" && event.status === "active");
      // A resumed run keeps its bindings, journal position and caches.
      const resumed = started && previous?.board.runId === event.runId;
      const replaced = started && !resumed;
      if (replaced) this.taskBindings.delete(key);
      if (resumed) this.resumedRoots.set(key, this.now());
      else if (replaced || event.status !== "active") this.resumedRoots.delete(key);
      if (bindings && !event.journalOnly && !(pending && "rollbackWorkspaceId" in pending)) {
        // Additive plans already compare against the locked ledger. Fence scans
        // older than the winning observation, not newer concurrent capacity checks.
        const planScan = event.reason === "board" && !bindings.length ? this.planScans.get(key) : undefined;
        const scanSeq = planScan === undefined ? nextSwarmScanSeq() : Math.max(this.lastCommittedScanSeq.get(key) ?? 0, planScan);
        const occupancyChanged = replaced || bindings.length > 0 || !previous ||
          !isDeepStrictEqual(scanOccupancy(previous), scanOccupancy(state));
        this.recordScanFence(key, scanSeq, occupancyChanged);
        if (bindings.length) {
          const tasks = new Map(this.taskBindings.get(key));
          for (const { runId, taskId, attempt } of bindings) {
            if (runId === state.board.runId) tasks.set(taskId, { runId, attempt, scanSeq });
          }
          this.taskBindings.set(key, tasks);
        }
      }
      this.permissions.reconcile(state);
      if (event.reason === "reset" || event.reason === "lifecycle") {
        this.lastPoolRecovery.delete(key);
        this.schedulers.get(event.serverId)?.clearScaleFailures(key);
      }
      if (replaced || event.status === "completed") {
        this.bells.get(event.serverId)?.cancelRoot(event.rootCommanderId);
        for (const [id, turn] of this.turns) {
          if (turn.rootId === event.rootCommanderId) {
            this.turns.delete(id);
            this.evictedAnonymousTurns.delete(id);
          }
        }
      }
      // The store publishes under the Root lock before saveState resolves.
      // Pair the first binding event with its own scan, never an in-flight write.
      let rollbackWorkspaceId: string | null = null;
      if (event.reason === "capacity") {
        if (pending && "view" in pending) {
          this.publishView(key, pending.view);
        } else if (pending) {
          rollbackWorkspaceId = pending.rollbackWorkspaceId;
        }
      }
      // The receipt and the first event for this revision must use the same occupancy.
      const planView = this.pendingPlanViews.get(key);
      if (planView && (started || event.reason === "board")) {
        this.publishView(key, planView);
        this.pendingPlanViews.delete(key);
      }
      if (replaced) {
        this.emptyRootViews.delete(key);
        this.conflictCache.delete(key);
        this.warningEdges.delete(key);
        this.publishedSeq.delete(key);
      }
      if (this.pendingPermissionRecovery.size && (event.reason === "lifecycle" || event.reason === "reset")) {
        const activeKeys = new Set(this.store.listLoadedRoots().filter(root => this.permissions.hasRecoveryWork(root))
          .map(permissionRecoveryKey));
        for (const pending of this.pendingPermissionRecovery) {
          if (!activeKeys.has(pending)) this.pendingPermissionRecovery.delete(pending);
        }
      }
      const paseo = this.views.get(key)?.paseo ?? this.permissionChecks.get(key)?.paseo ?? this.observedPaseo;
      if (paseo && (state.permissionDeliveries?.length || this.permissionChecks.has(key))) {
        this.trackPermissionCheck(state, paseo);
      }
      const observed = this.views.get(key)?.liveAgentsById;
      const registered = this.registrations.get(key);
      if (registered) {
        for (const ticket of state.reservations) {
          if (ticket.status !== "bound") registered.delete(ticket.dispatchId);
          else if (ticket.boundAgentId && observed?.has(ticket.boundAgentId) && !registered.has(ticket.dispatchId)) {
            registered.set(ticket.dispatchId, nextSwarmScanSeq());
          }
        }
      }
      this.emit(state, event.reason, rollbackWorkspaceId);
      if (event.journalOnly) return;
      if (resumed || (event.reason === "capacity" && this.dispatching(state)) ||
          (event.reason === "board" && !this.enabled() &&
            state.journal?.events.some(item => item.kind === "brief" && item.revision === event.revision))) {
        void this.watchdog.notifyRootActivity(key);
      }
      if ((event.reason === "lifecycle" || event.reason === "reset") && event.status !== "draining" &&
          this.enabled() && !this.pruning) {
        this.pruning = this.pruneExpired(this.now(), 32).catch(() => 0).finally(() => { this.pruning = undefined; });
      }
    });
    this.unsubscribeWatchdog = this.watchdog.subscribe(({ rootKey }) => {
      const view = this.views.get(rootKey);
      const state = view && this.store.getState(view.localServerId, view.rootCommanderId);
      if (state) this.emit(state, "watchdog");
    });
  }

  isReady() {
    return !this.disposed && this.options.isReady();
  }

  private enabled() {
    if (!this.isReady()) return false;
    const settings = this.options.getSettings();
    return settings.enabled && resolveSwarmModeState(settings.swarmMode, this.now()).active;
  }

  private canNotify(state: SwarmRootRuntimeState | null | undefined) {
    if (!state || state.corrupted || state.board.status === "completed" || !this.isReady()) return false;
    const settings = this.options.getSettings();
    if (!settings.enabled || (state.board.status === "active" && !resolveSwarmModeState(settings.swarmMode, this.now()).active)) {
      return false;
    }
    const root = this.views.get(rootKey(state.serverId, state.rootCommanderId))?.root;
    return !root || resolveEffectiveTeamConfig({ ...root, settings, homeDir: this.options.homeDir }).enabled;
  }

  get signal() {
    return this.disposeController.signal;
  }

  observePaseo(paseo: HostPaseoApi) {
    if (this.disposed || !paseo || this.startupRecovery === "complete") return;
    const available = this.isReady() && typeof paseo.hosts?.list === "function";
    const resumed = available && (!this.startupHostAvailable || this.observedPaseo !== paseo);
    this.startupHostAvailable = available;
    this.observedPaseo = paseo;
    if (resumed) {
      if (this.startupRetry) clearTimeout(this.startupRetry);
      this.startupRetry = undefined;
      this.startupRecoveryNextAllowedAtMs = 0;
      if (this.startupRecovery === "running") this.startupRecovery = "rerun";
    }
    this.ensureStartupPermissionRecovery(paseo);
  }

  onSettingsReady() {
    this.ensureStartupPermissionRecovery();
    // The single Watchdog timer may have expired while the settings were invalid.
    const keys = new Set(this.permissionChecks.keys());
    for (const state of this.store.listLoadedRoots()) {
      if (state.corrupted || state.board.status === "completed") continue;
      if (state.board.status === "active" || canAutoResume(state, this.now()) || this.hasDrainingDeadlines(state)) {
        keys.add(rootKey(state.serverId, state.rootCommanderId));
      }
    }
    for (const key of keys) {
      if (!this.watchdog.hasScheduledWork(key)) void this.watchdog.notifyRootActivity(key);
    }
  }

  ensureStartupPermissionRecovery(paseo = this.observedPaseo, attempt = 0) {
    if (!paseo || this.startupRecovery !== "idle" || this.startupRetry ||
        this.now() < this.startupRecoveryNextAllowedAtMs || !this.isReady()) return;
    this.startupHostAvailable = typeof paseo.hosts?.list === "function";
    this.startupRecovery = "running";
    const work = this.recoverStartupPermissions(paseo).catch(() => false).then(complete => {
      this.permissionWork.delete(work);
      if (this.disposed) return;
      if (this.startupRecovery === "rerun") {
        this.startupRecovery = "idle";
        this.ensureStartupPermissionRecovery();
        return;
      }
      this.startupRecovery = complete ? "complete" : "idle";
      if (complete) return;
      const retry = Math.min(attempt, PERMISSION_RETRY_MS.length - 1);
      this.startupRecoveryNextAllowedAtMs = this.now() + PERMISSION_RETRY_MS[retry];
      this.startupRetry = setTimeout(() => {
        this.startupRetry = undefined;
        this.startupRecoveryNextAllowedAtMs = 0;
        this.ensureStartupPermissionRecovery(this.observedPaseo ?? paseo, retry + 1);
      }, PERMISSION_RETRY_MS[retry]);
      this.startupRetry.unref?.();
    });
    this.permissionWork.add(work);
  }

  private async recoverStartupPermissions(paseo: HostPaseoApi) {
    const candidates = await this.store.listPermissionRoots(this.signal, true);
    if (!candidates.length) return true;
    const hosts = await boundedRead(() => paseo.hosts.list(), this.signal, 2_000).catch(() => undefined);
    const serverId = hosts?.self.serverId?.trim();
    if (!serverId) {
      // Address hints can schedule another local check, never authorize a send or withdrawal.
      for (const root of candidates) {
        if (this.signal.aborted || swarmServerId(paseo, root.rootCommanderId) !== root.serverId) continue;
        await this.store.loadUnfinishedRoots(root.serverId, [root.rootCommanderId], this.signal);
        const state = this.store.getState(root.serverId, root.rootCommanderId);
        if (state) this.recordPermissionRecovery(state, paseo, false);
      }
      return false;
    }
    const roots = candidates.filter(root => root.serverId === serverId).map(root => root.rootCommanderId);
    await this.store.loadUnfinishedRoots(serverId, roots, this.signal);
    if (!this.isReady()) return false;
    const recovered = await Promise.allSettled(roots.map(async id => {
      let state = this.store.getState(serverId, id);
      if (!state || state.corrupted) return true;
      const retired = await this.recoverFailedWorkers(paseo, state);
      if (retired && !retired.ok) return false;
      if (retired) state = retired.state;
      // An excluded Root cannot pass discovery. Settle existing receipts directly.
      if (state.board.status === "draining" || !this.enabled() || this.needsColdRootCheck()) {
        const { transitioned } = await this.syncRunStatus(state, paseo);
        if (transitioned) await this.watchdog.notifyRootActivity(rootKey(serverId, id));
        state = this.store.getState(serverId, id);
        if (!state || state.corrupted) return true;
      }
      if (state.board.status === "draining") {
        if (this.hasDrainingDeadlines(state)) await this.watchdog.notifyRootActivity(rootKey(serverId, id));
        state = this.store.getState(serverId, id) ?? state;
        if (!hasNotifications(state)) return this.schedulePermissionRecovery({ paseo }, state);
        if (this.needsColdRootCheck()) {
          const root = await this.coldDrainRoot(state, paseo, this.signal);
          if (root && !resolveEffectiveTeamConfig({ ...root, settings: this.options.getSettings(), homeDir: this.options.homeDir }).enabled) {
            return this.schedulePermissionRecovery({ paseo }, state);
          }
        }
      }
      if (!this.options.getSettings().enabled && !this.needsPermissionCheck(state)) return true;
      const runtimeWork = hasNotifications(state) || state.capacityDeferrals?.length ||
        Object.values(state.deliveryState ?? {}).some(cursor => cursor.inFlightMessageId || cursor.nextRetryAtMs) ||
        state.dispatchJobs?.some(job => !["queued", "started", "failed", "cancelled", "manual"].includes(job.phase)) ||
        (state.board.status === "active" && (state.reservations.some(ticket => ticket.status === "reserved") ||
          state.board.tasks.some(task => activeTask(task) && task.ownerAgentId)));
      const cold = !state.reconciled || !this.views.has(rootKey(serverId, id));
      if (cold && runtimeWork && this.options.getSettings().enabled && state.board.status !== "completed") {
        const result = await this.refreshAgent(paseo, { id }, false).catch(() => null);
        if (!result?.ok) {
          const host = await readAgentBounded(paseo, id, this.signal);
          const asleep = sleepingCommander(host) && swarmServerId(paseo, id) === serverId;
          const recovered = await this.schedulePermissionRecovery({ paseo }, state);
          if (!asleep) return false;
          const delivered = await this.recoverSleepingWorkers(paseo, this.store.getState(serverId, id) ?? state);
          return delivered && recovered;
        }
      }
      return this.schedulePermissionRecovery({ paseo }, this.store.getState(serverId, id) ?? state);
    }));
    return recovered.every(item => item.status === "fulfilled" && item.value);
  }

  private async recoverSleepingWorkers(paseo: HostPaseoApi, state: SwarmRootRuntimeState) {
    const { serverId, rootCommanderId, board, deliveryState } = state;
    const rootDeliveryKey = swarmDeliveryKey(board);
    if (!state.workerPool || board.status !== "active" || !this.enabled() || !this.canNotify(state) ||
        !checkSwarmBriefPlan(board.brief, board).ok || isSwarmTurnPaused(deliveryState?.[rootDeliveryKey]?.pausedReason)) return true;
    if (!state.pendingNotifications?.some(item => item.needsResync || item.deliveryKey !== rootDeliveryKey) &&
        !state.criticalAlerts?.some(item => item.deliveryKey !== rootDeliveryKey) &&
        !Object.entries(deliveryState ?? {}).some(([key, cursor]) => key !== rootDeliveryKey && cursor.inFlightMessageId)) return true;

    const options = { signal: this.signal, allowClosedRootRead: true };
    const context = await this.discover(paseo, { id: rootCommanderId }, options);
    if (!context.ok) return context.code === "TEAM_DISABLED";
    if (context.localServerId !== serverId || context.rootCommanderId !== rootCommanderId ||
        !sleepingCommander(context.root.snapshot)) return false;
    const root = await this.prepare(paseo, context, options);
    if (!root.current) return false;
    // Only routing and capacity see the sleeping parent as present. Do not
    // publish a live view or open the cold run's reconciliation fence.
    const view = sleepingDashboardView(root.view);
    view.liveAgentsById = verifiedLiveAgents(state, view.context);
    const read = this.doorbellReader(serverId, view);
    let invalidated = false;
    const inspect = async (id: string) => {
      const agent = await this.inspectAgent(paseo, serverId, id, view);
      // Queue probes and the durable freeze can outlast a move or archive.
      const parent = await readAgentBounded(paseo, rootCommanderId, this.signal);
      if (!parent || !sleepingCommander(parent) || (parent.workspaceId ?? null) !== view.workspaceId ||
          swarmServerId(paseo, rootCommanderId) !== serverId ||
          !resolveEffectiveTeamConfig({ ...parent, settings: this.options.getSettings(), homeDir: this.options.homeDir }).enabled) {
        invalidated = true;
      }
      return agent;
    };
    const readRootState = () => {
      const current = this.store.getState(serverId, rootCommanderId);
      if (invalidated || !current || !matchesRun(current, board) || current.board.status !== "active" ||
          this.views.has(rootKey(serverId, rootCommanderId)) || this.closedSince(context) ||
          this.validateRoot(root, this.signal, false, undefined, true) ||
          isSwarmTurnPaused(current.deliveryState?.[rootDeliveryKey]?.pausedReason)) return null;
      return read(rootCommanderId);
    };
    const delivered = await this.doorbell(paseo, serverId).recoverWorkers(readRootState, inspect);
    return delivered && !invalidated;
  }

  private needsPermissionCheck(state: SwarmRootRuntimeState) {
    if (state.corrupted) return false;
    if (state.board.status === "completed") return !!state.permissionDeliveries?.length;
    if (!this.options.getSettings().enabled) {
      return !!state.permissionDeliveries?.some(record => record.status === "retract" || record.status === "unacked");
    }
    return this.permissions.hasPending(state) || this.pendingPermissionRecovery.has(permissionRecoveryKey(state));
  }

  private recordPermissionRecovery(state: SwarmRootRuntimeState, paseo: HostPaseoApi, recovered: boolean) {
    if (this.disposed) return;
    const key = permissionRecoveryKey(state);
    if (!recovered && this.permissions.hasRecoveryWork(state)) this.pendingPermissionRecovery.add(key);
    else this.pendingPermissionRecovery.delete(key);
    this.trackPermissionCheck(state, paseo);
  }

  private trackPermissionCheck(state: SwarmRootRuntimeState, paseo: HostPaseoApi) {
    if (this.disposed) return;
    this.observedPaseo ??= paseo;
    const { serverId, rootCommanderId } = state;
    const key = rootKey(serverId, rootCommanderId);
    const existing = this.permissionChecks.get(key);
    if (!this.permissions.hasRecoveryWork(state)) this.pendingPermissionRecovery.delete(permissionRecoveryKey(state));
    if (!this.needsPermissionCheck(state)) {
      if (!this.permissionChecks.delete(key)) return;
    } else if (existing) {
      existing.paseo = paseo;
      return;
    } else {
      this.permissionChecks.set(key, { serverId, rootCommanderId, paseo, atMs: this.now() + this.permissionReconcileMs });
    }
    void this.watchdog.notifyRootActivity(key);
  }

  private schedulePermissionRecovery(source: PermissionSource, state: SwarmRootRuntimeState): Promise<boolean> {
    if (this.signal.aborted || state.corrupted) return Promise.resolve(false);
    const { serverId, rootCommanderId, board } = state;
    const key = permissionRecoveryKey(state);
    const recheck = this.permissionRechecks.get(key);
    if (recheck) {
      clearTimeout(recheck.timer);
      source = mergePermissionSource(recheck.source, source);
      this.permissionRechecks.delete(key);
    }
    const existing = this.permissionRecoveries.get(key);
    if (existing) {
      existing.pendingRerun = mergePermissionSource(existing.pendingRerun, source);
      return existing.work;
    }
    const recover = async (latest: PermissionSource) => {
      const current = this.store.getState(serverId, rootCommanderId);
      if (this.signal.aborted || !current || current.corrupted || current.board.runId !== board.runId) return false;
      this.trackPermissionCheck(current, latest.paseo);
      // Retry failed probes with a full scan even when the directory reports zero approvals.
      const directory = this.pendingPermissionRecovery.has(key) ? undefined : latest.context?.directory;
      const recovered = await this.permissions.recover(latest.paseo, current, directory).catch(() => false);
      const after = this.store.getState(serverId, rootCommanderId);
      if (after?.board.runId === board.runId) this.recordPermissionRecovery(after, latest.paseo, recovered);
      return recovered;
    };
    const work = Promise.resolve().then(async () => {
      try {
        let recovered = false;
        for (let pass = 0; pass < 4 && recovery.pendingRerun && !this.signal.aborted; pass++) {
          const latest = recovery.pendingRerun;
          recovery.pendingRerun = undefined;
          recovered = await recover(latest);
        }
        return recovered;
      } finally {
        this.permissionRecoveries.delete(key);
        this.permissionWork.delete(work);
        // Yield under continuous board activity, even if the last probe saw no pending requests.
        const pending = recovery.pendingRerun;
        if (pending && !this.signal.aborted) {
          const timer = setTimeout(() => {
            this.permissionRechecks.delete(key);
            const current = this.store.getState(serverId, rootCommanderId);
            if (current?.board.runId === board.runId) void this.schedulePermissionRecovery(pending, current);
          }, 50);
          timer.unref?.();
          this.permissionRechecks.set(key, { timer, source: pending });
        }
      }
    });
    const recovery: PermissionRecovery = { work, pendingRerun: source };
    this.permissionRecoveries.set(key, recovery);
    this.permissionWork.add(work);
    return work;
  }

  beginAgentTitleRead() {
    return ++this.titleReadSeq;
  }

  rememberAgentTitle(paseo: HostPaseoApi, serverId: string, agentId: string, raw?: string | null, previousTitle?: string | null) {
    this.commitAgentTitleRead(paseo, serverId, agentId, this.beginAgentTitleRead(), raw ?? null, previousTitle);
  }

  // null is a confirmed clear. An unresolved read can only observe a newer result.
  commitAgentTitleRead(
    paseo: HostPaseoApi, serverId: string, agentId: string, readStartSeq: number, raw: string | null | undefined,
    previousTitle?: string | null,
  ) {
    if (this.disposed || swarmServerId(paseo, agentId) !== serverId) return;
    const key = JSON.stringify([serverId, agentId]);
    const current = this.agentTitles.get(key);
    if (current && current.seq > readStartSeq) return current.title;
    const now = this.now();
    const pending = current?.rename && current.rename.until > now ? current.rename : undefined;
    if (raw === undefined) return pending ? current?.title : undefined;
    // A newer clear may have already fallen out of the bounded cache.
    if (!current && readStartSeq < this.evictedTitleSeq) return;
    const title = safeSessionTitle(raw);
    // The host directory may lag a confirmed write even on a later read.
    // An echo of the new value or another edit ends the grace period.
    if (previousTitle === undefined && pending?.supersededTitles.has(title)) return current?.title;
    let rename;
    if (previousTitle !== undefined) {
      const supersededTitles = new Set(pending?.supersededTitles);
      supersededTitles.add(safeSessionTitle(previousTitle));
      if (current && pending) supersededTitles.add(current.title);
      supersededTitles.delete(title);
      while (supersededTitles.size > MAX_SUPERSEDED_TITLES) {
        supersededTitles.delete(supersededTitles.values().next().value!);
      }
      rename = { supersededTitles, until: now + CONFIRMED_RENAME_GRACE_MS };
    }
    this.agentTitles.delete(key);
    this.agentTitles.set(key, { seq: readStartSeq, title, rename });
    if (this.agentTitles.size > MAX_CACHED_AGENT_TITLES) {
      const [oldest, evicted] = this.agentTitles.entries().next().value!;
      this.evictedTitleSeq = Math.max(this.evictedTitleSeq, evicted.seq);
      this.agentTitles.delete(oldest);
    }
    return title;
  }

  cachedAgentTitle(serverId: string, agentId: string) {
    return this.agentTitles.get(JSON.stringify([serverId, agentId]))?.title ?? undefined;
  }

  private syncDispatchWindow() {
    const now = this.now();
    const settings = this.isReady() && this.options.getSettings();
    const mode = settings && settings.enabled && resolveSwarmModeState(settings.swarmMode, now);
    // The window object is the identity captured by in-flight SDK and preflight callbacks.
    const current = mode && mode.autoDispatchEnabled ? mode : undefined;
    const window = this.dispatchWindow;
    if (!current || !window || window.activatedAt !== current.activatedAt ||
        (window.expiresAt !== null && window.expiresAt <= now)) {
      this.dispatchWindow = current && { activatedAt: current.activatedAt, expiresAt: current.expiresAt };
      for (const serverId of this.dispatchStatus.keys()) this.setDispatchStatus(serverId, null);
    } else {
      window.expiresAt = current.expiresAt;
    }
    this.scheduleStatusExpiry();
    return this.dispatchWindow;
  }

  // A rejected preflight can be the only activity in this window. Expire its
  // warning even when no Root is being watched and no client makes another read.
  private scheduleStatusExpiry() {
    const deadline = this.dispatchStatus.size ? this.dispatchWindow?.expiresAt : null;
    if (this.statusExpiry?.deadline === deadline) return;
    if (this.statusExpiry) clearTimeout(this.statusExpiry.timer);
    this.statusExpiry = undefined;
    if (deadline == null) return;
    const timer = setTimeout(() => {
      this.statusExpiry = undefined;
      this.syncDispatchWindow();
    }, Math.min(2_147_483_647, Math.max(0, deadline - this.now())));
    timer.unref?.();
    this.statusExpiry = { timer, deadline };
  }

  private setDispatchStatus(serverId: string, status: SwarmAutoDispatchRuntimeStatusOutput | null) {
    const prior = this.dispatchStatus.get(serverId);
    if (status) {
      if (prior?.outcome === status.outcome && prior.reasonCode === status.reasonCode && prior.recordedAt === status.recordedAt) return;
      this.dispatchStatus.set(serverId, status);
    } else if (!this.dispatchStatus.delete(serverId)) return;
    for (const entry of this.statusListeners) {
      if (entry.serverId === serverId) entry.listener(status && { ...status });
    }
  }

  autoDispatchStatus(serverId: string) {
    this.syncDispatchWindow();
    const status = this.dispatchStatus.get(serverId);
    return status ? { ...status } : null;
  }

  subscribeDispatchStatus(serverId: string, listener: DispatchStatusListener) {
    const status = this.autoDispatchStatus(serverId);
    const entry = { serverId, listener };
    this.statusListeners.add(entry);
    listener(status);
    return () => { this.statusListeners.delete(entry); };
  }

  private recordDispatchOutcome(
    serverId: string, phase: SwarmDispatchJob["phase"], reasonCode?: string | null,
    window?: DispatchWindow,
  ) {
    const current = this.syncDispatchWindow();
    if (!current || (window && current !== window)) return;
    if (phase === "queued" || phase === "started") {
      this.setDispatchStatus(serverId, null);
    } else if (phase === "manual" || phase === "failed") {
      const reason = SwarmAutoDispatchReasonCodeSchema.safeParse(reasonCode);
      if (!reason.success) return;
      this.setDispatchStatus(serverId, {
        outcome: phase === "manual" ? "manual_fallback" : "policy_rejected", reasonCode: reason.data, recordedAt: this.now(),
      });
    }
    this.scheduleStatusExpiry();
  }

  private async inspectAgent(
    paseo: HostPaseoApi, serverId: string, id: string, recovery?: RootView,
  ): Promise<SwarmDoorbellAgentState | null> {
    const ref = paseo.agents.ref(id);
    if (ref.address.serverId !== serverId) return null;
    const snapshot = await withSwarmReceiptProbe(serverId, () => ref.refresh(), this.signal, 2000);
    if (snapshot?.agent.id !== id || ref.address.serverId !== serverId) return null;
    let agent = snapshot.agent;
    // The host stores "closed" before delivering the hook. During this gap
    // the commander is busy for delivery purposes and can still own a queue.
    const asleep = sleepingCommander(agent) && !!this.store.getState(serverId, id);
    if (recovery && agent.status !== "closed") {
      const state = this.store.getState(serverId, recovery.rootCommanderId);
      const agents = new Map(recovery.context.agentsById).set(id, normalizeAgent(agent));
      if (!state || !resolveSwarmWorkerBinding(state, id, agents, recovery.context.swarm.maxDepth)) return null;
    }
    if (agent.status === "closed" && !this.closedAgents.get(rootKey(serverId, id))?.interrupted) {
      const markers = parseSwarmWorkerMarkers(agent.labels, agent.metadata);
      const view = markers && (recovery ?? this.views.get(rootKey(serverId, markers.rootCommanderId)));
      const state = view && this.store.getState(serverId, view.rootCommanderId);
      if (view && state && !view.context.directory.get(id)?.interrupted &&
          sleepingWorker(view.context, state, id, normalizeAgent(agent))) {
        // Paseo keeps the queue, including held items and delivery receipts,
        // independently of the provider runtime.
        agent = { ...agent, status: "idle" };
      }
    }
    if (!asleep && (agent.archivedAt || ["closed", "archived"].includes(agent.status))) {
      return { ...agent, queue: { held: false, items: [] } };
    }
    const queue = await withSwarmReceiptProbe(serverId, () => ref.queue.list({ timeout: 2000 }), this.signal, 2000);
    if (ref.address.serverId !== serverId) return null;
    return { ...agent, queue, sleepingCommander: asleep };
  }

  private doorbellReader(serverId: string, recovery?: RootView) {
    return (id: string, withdrawalsOnly = false) => {
      const view = recovery ?? this.views.get(rootKey(serverId, id));
      const saved = this.store.getState(serverId, id);
      if (!saved || saved.corrupted) return null;
      if (!recovery && !withdrawalsOnly && saved.board.status === "active" && this.isClosed(serverId, id)) return null;
      const state = recovery ? projectReconciledState(saved, recovery, this.now()) : saved;
      if ((withdrawalsOnly || state.board.status !== "active") && (!view || !state.reconciled)) {
        return { ...state, members: [], swarmActive: false, peerWakeEnabled: false };
      }
      if (!view || !state.reconciled) return null;
      const settings = this.options.getSettings();
      const swarm = resolveSwarmModeState(settings.swarmMode, this.now());
      const routing = routingContext(view.context, state);
      const draining = state.board.status === "draining";
      const capacityReason = (agentId: string): SwarmCapacityDeferral["reason"] | undefined => {
        if (agentId === id) return;
        const team = resolveEffectiveTeamConfig({ ...view.root, settings, homeDir: this.options.homeDir });
        if (!team.enabled) return "settings_disabled";
        if (swarm.providers.length && (!view.catalog.fresh || view.catalog.unchanged === false)) return "catalog_stale";
        // The only eligible member recipient during drain is a verified Lead.
        // Apply the same occupancy and role caps to that wake as during dispatch.
        const { limits } = this.resolveMemberLimits({ root: view.root, team,
          swarm: draining ? { ...swarm, active: true } : swarm }, view.catalog);
        const occupancy = draining ? { ...state, board: { ...state.board, status: "active" as const } } : state;
        return wakeCapacityReason({ ...view, ...limits }, occupancy, this.now(), agentId);
      };
      return {
        ...state, ...routing, capacityReason, resumingOwners: view.context.resumingOwners, sleepingCommander: !!recovery,
        isLiveOwner: (agentId: string) => view.liveAgentsById.has(agentId),
        isModelMissing: (roleId: string, dispatchId: string) => {
          const team = resolveEffectiveTeamConfig({ ...view.root, settings, homeDir: this.options.homeDir });
          if (!team.enabled) return false;
          const { members } = this.resolveMemberLimits({ root: view.root, team, swarm }, view.catalog);
          const [missing] = missingConfiguredModels(members, [roleId]);
          return !!missing && missingModelId(missing) === dispatchId;
        },
        swarmActive: this.canNotify(state) && checkSwarmBriefPlan(state.board.brief, state.board).ok,
        peerWakeEnabled: notificationPolicy(state.board, swarm),
        canWakeAgent: (agentId: string) => !this.options.getDesktopProtectedAgentIds?.().has(agentId) &&
          !this.options.needsWorkerBoard?.(agentId),
        canAdmitWake: (agentId: string) => capacityReason(agentId) === undefined,
      };
    };
  }

  private doorbell(paseo: HostPaseoApi, serverId: string) {
    let bell = this.bells.get(serverId);
    if (bell) return bell;
    const readRootState = this.doorbellReader(serverId);
    bell = new SwarmDoorbell({
      now: this.now,
      withRootLock: (id, fn) => this.store.withRootLock(serverId, id, fn),
      readRootState, currentRootState: readRootState,
      restoreWorkerBoard: async (rootId, id) => {
        if (!this.options.needsWorkerBoard?.(id)) return;
        const view = this.views.get(rootKey(serverId, rootId));
        const state = this.store.getState(serverId, rootId);
        if (!view || !state?.workerPool || !state.reconciled || state.board.status !== "active" || !this.enabled()) return;
        const expected = { board: state.board, workerPool: state.workerPool, authorizationVersion: this.authorizationVersion(state) };
        await queueCommanderWrite(id, hold => this.reloadWorker(paseo, view.context, expected, id, hold));
      },
      refreshCapacity: async id => {
        const key = rootKey(serverId, id);
        const view = this.views.get(key);
        if (!view || !this.enabled() || (view.catalog.fresh && view.catalog.unchanged !== false)) return;
        const observed = view.catalog;
        const catalog = await boundedRead(() => readToolCatalog(
          this.options.catalogCache, paseo, view.root.cwd ?? this.options.homeDir, { timeoutMs: 2000 },
        ), this.signal, 2000).catch(() => null);
        if (!catalog?.fresh || catalog.unchanged === false) return;
        await this.store.withRootLock(serverId, id, async () => {
          if (this.views.get(key) !== view || view.catalog !== observed || !this.enabled() ||
              !catalog.fresh || catalog.unchanged === false) return;
          const settings = this.options.getSettings();
          const team = resolveEffectiveTeamConfig({ ...view.root, settings, homeDir: this.options.homeDir });
          const swarm = resolveSwarmModeState(settings.swarmMode, this.now());
          const { limits } = this.resolveMemberLimits({ root: view.root, team, swarm }, catalog);
          Object.assign(view, limits, { catalog });
        });
      },
      commitRootPatch: (id, patch, receipt) => {
        const state = this.store.getState(serverId, id);
        if (!state || this.disposed || state.corrupted || (receipt === true && state.board.status !== "draining") ||
            (receipt !== "withdrawal" && state.board.status === "completed")) return { ok: false };
        return this.store.saveState(state, patch);
      },
      inspectAgentState: id => this.inspectAgent(paseo, serverId, id),
      withdrawAgentMessage: async (id, messageId) => {
        const ref = paseo.agents.ref(id);
        if (ref.address.serverId !== serverId) return { withdrawn: false, reason: "foreign_server" };
        return await boundedRead(() => ref.queue.withdraw(messageId, { timeout: 2_000 }), this.signal, 2_500);
      },
      listReceiptIds: async id => {
        const ref = paseo.agents.ref(id);
        if (ref.address.serverId !== serverId) throw new Error("FOREIGN_AGENT");
        const queue = await withSwarmReceiptProbe(serverId, () => ref.queue.list({ timeout: 2000 }), this.signal, 2000);
        if (ref.address.serverId !== serverId) throw new Error("FOREIGN_AGENT");
        return new Set(queue.items.map(item => item.id));
      },
      sendAgentMessage: async (id, text, options) => {
        const ref = paseo.agents.ref(id);
        if (!this.isReady() || !this.options.getSettings().enabled ||
            ref.address.serverId !== serverId || options.sourceAgentServerId !== serverId) {
          throw new Error("AGENT_CLOSED");
        }
        await boundedRead(() => ref.send(text, options), this.signal, 30_000);
      },
      onRunningTurn: (id, seq) => {
        const turn = this.turns.get(id);
        if (turn?.openSeq === seq) turn.pendingOutcome = undefined;
      },
      onIdleTurn: (id, seq) => {
        const turn = this.turns.get(id);
        if (turn?.openSeq !== seq) return;
        const pending = turn.pendingOutcome;
        if (pending && turn.remainingAfters) {
          // Keep the fence for stronger afters still owed to this same turn.
          turn.pendingOutcome = undefined;
          turn.settledOutcome = pending.outcome;
          turn.afterReceived = true;
        } else this.turns.delete(id);
        const outstanding = turn.remainingAfters ?? turn.overlapping + 1;
        if (!pending && turn.turnId === null && !turn.afterReceived && outstanding) {
          this.evictedAnonymousTurns.set(id, outstanding);
        }
        return pending;
      },
      onBusyDeadline: id => this.watchdog.notifyRootActivity(rootKey(serverId, id)),
      onPendingWakeupChange: (id, pending) => {
        const key = rootKey(serverId, id);
        const view = this.views.get(key);
        if (!view || !this.isReady() || !this.options.getSettings().enabled) return;
        view.pendingWakeupAgentIds = new Set([...pending, ...this.options.getPendingWakeupAgentIds?.(serverId, id) ?? [],
          ...[...view.context.agentsById.values()].filter(agent => agent.nextTurnPending).map(agent => agent.id)]
          .filter(agentId => !this.isClosed(serverId, agentId)));
        const state = this.store.getState(serverId, id);
        if (state) this.emit(state, "capacity");
      },
    });
    this.bells.set(serverId, bell);
    return bell;
  }

  private dispatching(state: SwarmRootRuntimeState) {
    const coordinator = this.dispatchers.get(state.serverId);
    return state.dispatchJobs?.some(job => coordinator?.isDispatching(job));
  }

  private wakeIdleWorkers(paseo: HostPaseoApi, state: SwarmRootRuntimeState) {
    const { board, workerPool, serverId, rootCommanderId } = state;
    if (!workerPool || board.status !== "active" || !checkSwarmBriefPlan(board.brief, board).ok) return;
    const deficits = new Map(Object.entries(workerPool.desiredByRole));
    const idleRoles = new Set<string>();
    const idleWorkers: string[] = [];
    for (const worker of workerPool.workers) {
      if (worker.state === "retired") continue;
      const { roleId } = worker;
      deficits.set(roleId, (deficits.get(roleId) ?? 0) - 1);
      if (worker.state !== "idle" || worker.assignment) continue;
      idleRoles.add(roleId);
      idleWorkers.push(worker.workerId);
    }
    const key = rootKey(serverId, rootCommanderId);
    const view = this.views.get(key);
    const busy = view && measureSwarmBusyCapacity(capacityInput(view, state, this.now())).capacity;
    // A cold pool may have neither a worker nor an alert yet. Progress updates advance
    // board and pool versions even when the actionable seats and worker counts stay the same.
    // A member that stops working makes room for an idle resident without touching either.
    const ready = rankSwarmPoolTasks(board, this.now()).flatMap(({ task, slot }) => {
      const roleId = slot?.roleId ?? task.roleId;
      const deficit = deficits.get(roleId) ?? 0;
      if (deficit <= 0 && !idleRoles.has(roleId)) return [];
      return [[task.taskId, task.attempt, slot?.slotId, slot?.slotAttempt, roleId, deficit,
        busy && fitsSwarmCapacity(busy, roleId, 1)]];
    });
    if (!ready.length) {
      this.lastPoolRecovery.delete(key);
      return;
    }
    const version = ticketHash(JSON.stringify([board.runId, board.generation, this.authorizationVersion(state), idleWorkers, ready]));
    if (this.lastPoolRecovery.get(key) === version) return;
    this.lastPoolRecovery.set(key, version);
    this.scheduler(paseo, serverId).markDirty(key);
  }

  // Startup and complete_run can arrive before a Root has a live directory.
  // Settle only the failed receipts, without admitting any pending launches.
  private async recoverFailedWorkers(paseo: HostPaseoApi, state: SwarmRootRuntimeState, signal = this.signal) {
    if (!state.workerDispatchJobs?.some(job => job.phase === "failed")) return;
    const { serverId, rootCommanderId } = state;
    const ended = await this.dispatcher(paseo, serverId).probeFailedWorkers(state, signal);
    if (!ended.length || signal.aborted) return;
    return this.store.mutateRoot(serverId, rootCommanderId, current => {
      if (signal.aborted || current.board.status === "completed" || !matchesRun(current, state.board)) return null;
      return retireFailedSwarmWorkers(current, ended, Math.max(this.now(), current.updatedAtMs));
    });
  }

  private async recoverWork(
    observed: RootView, state: SwarmRootRuntimeState, signal = this.signal, mode: "background" | "explicit" = "background",
  ) {
    if (!this.isReady() || signal.aborted || !state.reconciled || state.corrupted) return;
    const { serverId, rootCommanderId } = state;
    const view = this.latestDirectory(observed);
    if (!view) return;
    const { paseo } = view;
    if (state.workerDispatchJobs?.some(job => needsSwarmWorkerRecovery(job, state))) {
      await this.dispatcher(paseo, serverId).recoverWorkers(state, signal, mode);
      state = this.store.getState(serverId, rootCommanderId) ?? state;
    }
    this.schedulePermissionRecovery(view, state);
    if (state.board.status === "draining") {
      await this.doorbell(paseo, serverId).withdrawStaleQueuedMessages(rootCommanderId);
      if (!hasPendingSwarmRuntimeWork(state) && !state.capacityDeferrals?.length) return;
      if (state.dispatchJobs?.length) await this.dispatcher(paseo, serverId).recover(state, signal);
      if (!signal.aborted) {
        await this.doorbell(paseo, serverId).settleDraining(rootCommanderId);
        const current = this.store.getState(serverId, rootCommanderId);
        if (current?.board.status === "draining" && matchesRun(current, state.board) && hasNotifications(current)) {
          await this.ringNotifications(view, current);
        }
        void this.watchdog.notifyRootActivity(rootKey(serverId, rootCommanderId));
      }
      return;
    }
    if (!this.enabled() || state.board.status !== "active" || !checkSwarmBriefPlan(state.board.brief, state.board).ok) return;
    const priorBell = this.bells.get(serverId);
    if (priorBell) {
      for (const member of routingContext(view.context, state).members) {
        if (priorBell.isStopped(member.agentId)) {
          await priorBell.persistStop(rootCommanderId, member.agentId, swarmMemberDeliveryKey(member));
        }
      }
      state = this.store.getState(serverId, rootCommanderId) ?? state;
    }
    const pending = hasPendingSwarmRuntimeWork(state) || !!state.capacityDeferrals?.length;
    if (pending && state.dispatchJobs?.length) await this.dispatcher(paseo, serverId).recover(state, signal);
    const current = this.store.getState(serverId, rootCommanderId);
    if (!current || current.board.runId !== state.board.runId || signal.aborted) return;
    this.wakeIdleWorkers(paseo, current);
    if (!pending) return;
    await this.ringNotifications(view, current);
  }

  private async ringNotifications(view: RootView, current: SwarmRootRuntimeState) {
    const { serverId, rootCommanderId } = current;
    const { members } = routingContext(view.context, current);
    const bell = this.doorbell(view.paseo, serverId);
    const recipients = await ringParentAlerts(bell, current);
    await Promise.allSettled(members.map(async member => {
      if (recipients.has(member.agentId) || !deliveryReady(current, member)) return;
      const deliveryKey = swarmMemberDeliveryKey(member);
      const cursor = current.deliveryState?.[deliveryKey];
      if (current.board.status === "draining" && (cursor?.inFlightMessageId ||
          (member.roleKind !== "commander" && member.roleKind !== "lead"))) return;
      if (!cursor?.inFlightMessageId && !current.capacityDeferrals?.some(item => item.deliveryKey === deliveryKey)) {
        // A completed user turn rings the lane after lifting the pause.
        if (cursor?.pausedReason === "turn_failed" || cursor?.pausedReason === "user_canceled") return;
        if (!current.criticalAlerts?.some(alert => alert.deliveryKey === deliveryKey) &&
            !current.pendingNotifications?.some(item => item.needsResync || item.deliveryKey === deliveryKey)) return;
      }
      // Supersede a merge timer from the seat's previous assignment or peer notification.
      if (member.claimId && current.board.tasks.some(task => task.taskId === member.taskId && task.cancelRequested)) {
        await bell.flush(rootCommanderId, member.agentId, { deliveryKey });
      } else {
        await bell.ring(rootCommanderId, member.agentId, { deliveryKey });
      }
    }));
  }

  private invalidateRetirement(serverId: string, agentId?: string, workspaceId?: string | null) {
    for (const proof of this.verifyingRetirements) {
      if (proof.serverId === serverId && ((agentId && proof.ids.has(agentId)) || proof.workspaceId === workspaceId)) {
        proof.invalidated = true;
      }
    }
  }

  private async retirementEvidence(ref: AgentHandle, serverId: string, rootId: string, id: string) {
    if (ref.address.serverId !== serverId) return;
    const snapshot = await readClaimRecord("agent", id, () => ref.refresh(), this.signal);
    if (!this.isReady() || ref.address.serverId !== serverId) return;
    return snapshot === null ? "missing" : retiredAgentEvidence(snapshot.agent, rootId, id);
  }

  private async retireArchivedMissingWorkspaceRoot(
    paseo: HostPaseoApi, root: RetirementRoot, workspaceId: string,
  ) {
    const { serverId, rootCommanderId } = root;
    const expectedProof = archiveProofDigest(root);
    const holders = workspaceHolderIds(root, workspaceId, this.now());
    if (!holders) return false;
    const { ids } = holders;
    const proof = { serverId, workspaceId, ids, invalidated: false };
    const workspace = paseo.workspaces.ref(workspaceId);
    const missing = async () => await readClaimRecord("workspace", workspaceId, () => workspace.refresh(), this.signal) === null;
    // current() is local to the handle. Keep the handles refreshed by both
    // passes so the commit guard reads those same caches without host I/O.
    const key = rootKey(serverId, rootCommanderId);
    const cached = this.views.get(key)?.context.agentsById;
    const agents = [...ids].map(id => ({
      id, ref: paseo.agents.ref(id), seq: this.options.getOpenSeq?.(id), previous: cached?.get(id),
    }));
    const evidence = new Map<string, string>();
    const cleanup: Array<() => void | Promise<void>> = [];
    let connected: (() => boolean) | undefined;
    const canWrite = () => {
      if (proof.invalidated || !this.enabled()) return false;
      if ((connected && !connected()) || workspace.current?.() != null) {
        proof.invalidated = true;
        return false;
      }
      const view = this.views.get(key);
      for (const { id, ref, seq, previous } of agents) {
        if (this.options.getOpenSeq?.(id) !== seq) return false;
        const current = ref.current?.();
        if (current && retiredAgentEvidence(current, rootCommanderId, id) !== evidence.get(id)) {
          proof.invalidated = true;
          return false;
        }
        // Archiving can leave a live row in the last scan. Both host reads
        // supersede that row. A new scan during verification can still veto.
        const agent = view?.context.agentsById.get(id);
        if (agent && agent !== previous && !agent.archivedAt &&
            (id === rootCommanderId || agent.status !== "closed")) return false;
      }
      return !proof.invalidated;
    };
    this.verifyingRetirements.add(proof);
    try {
      connected = await observeRetirement(paseo, proof, rootCommanderId, evidence, this.signal, cleanup);
      if (proof.invalidated || !this.enabled() || !await missing()) return false;
      for (const { id, ref } of agents) {
        const observed = await this.retirementEvidence(ref, serverId, rootCommanderId, id);
        if (!observed || (evidence.has(id) && evidence.get(id) !== observed)) return false;
        evidence.set(id, observed);
      }
      // Reverse the order so an owner restored during a later lookup,
      // especially the Commander, must be confirmed again before writing.
      for (const { id, ref } of [...agents].reverse()) {
        if (await this.retirementEvidence(ref, serverId, rootCommanderId, id) !== evidence.get(id)) return false;
      }
      if (!await missing() || !canWrite()) return false;
      const result = await this.store.retireWorkspaceClaims(serverId, rootCommanderId, current => {
        if (current.corrupted || archiveProofDigest(current) !== expectedProof) return null;
        return prepareWorkspaceRetirement(current, workspaceId, this.now());
      }, canWrite);
      return result.ok && !workspaceClaimIds(result.state).includes(workspaceId);
    } finally {
      this.verifyingRetirements.delete(proof);
      await Promise.allSettled(cleanup.reverse().map(async release => release()));
    }
  }

  private coordinator(paseo: HostPaseoApi, serverId: string) {
    let coordinator = this.coordinators.get(serverId);
    if (!coordinator) {
      const verifiedDirectories = new Map<string, string>();
      const refreshWorkspace = (id: string) =>
        readClaimRecord("workspace", id, () => paseo.workspaces.ref(id).refresh(), this.signal);
      coordinator = new WorkspaceClaimCoordinator({
        loadRoots: async server => {
          await this.coldPrunes.get(server);
          // Archive verification needs tickets and dispatch jobs omitted by the claim projection.
          const { complete, roots, version, rootDigests } = await this.store.readClaimRoots(server);
          return { complete, roots, version, rootDigests };
        },
        resolveWorkspace: async (server, id) => {
          if (server !== serverId || !this.isReady() || this.store.isRootLockHeld()) throw new Error("UNVERIFIED_WORKSPACE");
          const retained = this.retainedClaims.getStore()?.has(id) && verifiedDirectories.get(id);
          let workspace;
          try {
            workspace = await refreshWorkspace(id);
          } catch (error) {
            if (retained && this.isReady()) return { id, workspaceDirectory: retained };
            throw error;
          }
          if (!this.isReady()) throw new Error("UNVERIFIED_WORKSPACE");
          // Only a retained claim may reuse a verified directory. The coordinator rechecks its physical identity.
          if (workspace === null) return retained ? { id, workspaceDirectory: retained } : null;
          this.invalidateRetirement(server, undefined, id);
          if (workspace.id === id && workspace.workspaceDirectory) verifiedDirectories.set(id, workspace.workspaceDirectory);
          return workspace;
        },
        retireArchivedMissingWorkspaceRoot: async (server, root, missingWorkspaceId) => {
          if (server !== serverId || root.serverId !== server || root.corrupted || !this.enabled() ||
              this.store.isRootLockHeld() || coordinator?.isWorkspaceLockHeld()) return false;
          try {
            return await this.retireArchivedMissingWorkspaceRoot(paseo, root, missingWorkspaceId);
          } catch {
            return false;
          }
        },
      });
      this.coordinators.set(serverId, coordinator);
      this.store.setClaimCoordinator(serverId, coordinator);
    }
    return coordinator;
  }

  // Include all current holders because lease.commit replaces the entire Root's index.
  private async withClaimLocks<T>(
    paseo: HostPaseoApi, serverId: string, rootCommanderId: string, extra: readonly string[],
    run: (lease?: WorkspaceClaimLease) => Promise<T>,
  ) {
    const state = await this.store.ensureLoaded(serverId, rootCommanderId, { readOnly: !this.enabled() });
    const ids = new Set(extra);
    if (state && state.board.status !== "completed") {
      for (const workspaceId of workspaceClaimIds(state)) ids.add(workspaceId);
    }
    if (!ids.size) return run();
    const retained = new Set([...ids].filter(id => !extra.includes(id)));
    return this.retainedClaims.run(retained, () => this.coordinator(paseo, serverId).withWorkspaceLocks({
      serverId, rootCommanderId, workspaceIds: [...ids],
    }, run));
  }

  async ensureRootProtectionLoaded(serverId: string, rootCommanderId: string) {
    try {
      const state = await this.store.ensureLoaded(serverId, rootCommanderId, { readOnly: true });
      if (!state?.corrupted && !this.disposed) return { ok: true as const, state };
    } catch {
      // An unreadable snapshot cannot prove that a candidate is safe to archive.
    }
    return { ok: false as const, failClosed: true as const };
  }

  private needsColdRootCheck() {
    const settings = this.options.getSettings();
    return !settings.autoApplyToNewTopLevelAgents || settings.excludedDirectories.length > 0 ||
      Object.keys(settings.workspaceOverrides).length > 0;
  }

  private async coldDrainRoot(state: SwarmRootRuntimeState, paseo: HostPaseoApi, signal: AbortSignal): Promise<DrainRoot | undefined> {
    const { serverId, rootCommanderId, board } = state;
    if (swarmServerId(paseo, rootCommanderId) !== serverId) return;
    const agent = await readAgentBounded(paseo, rootCommanderId, signal);
    if (signal.aborted || swarmServerId(paseo, rootCommanderId) !== serverId) return;
    if (agent?.cwd) return { ...agent, identityKnown: true };
    // Only a direct child's source workspace belongs to the Root. A Helper
    // or a target worktree can live in an unrelated excluded checkout.
    const ids = new Set(state.reservations.filter(ticket => ticket.parentAgentId === rootCommanderId &&
      ticket.generation === board.generation && ticket.runId === board.runId).map(ticket => ticket.workspaceId));
    const workspaceId = agent?.workspaceId ?? (ids.size === 1 ? [...ids][0] : undefined);
    if (!workspaceId) return;
    const workspace = await boundedRead(() => paseo.workspaces.ref(workspaceId).refresh(), signal, 2000).catch(() => null);
    if (workspace?.id !== workspaceId || !workspace.workspaceDirectory || swarmServerId(paseo, rootCommanderId) !== serverId) return;
    return { ...agent, id: rootCommanderId, workspaceId, cwd: workspace.workspaceDirectory, identityKnown: !!agent };
  }

  private rootInactive(key: string, coldRoot?: DrainRoot) {
    const settings = this.options.getSettings();
    if (!settings.enabled || !resolveSwarmModeState(settings.swarmMode, this.now()).active) return true;
    const root: DrainRoot | undefined = this.views.get(key)?.root ?? coldRoot;
    if (!root) return false;
    const config = resolveEffectiveTeamConfig({ ...root, settings, homeDir: this.options.homeDir });
    // A workspace ticket proves the directory, but cannot establish top-level identity.
    return !config.enabled && (root.identityKnown !== false ||
      config.source === "excluded-directory" || config.source === "workspace-override");
  }

  private drainingGuard(
    key: string, signal: AbortSignal | undefined, seq: number, coldRoot?: DrainRoot, completeRun?: () => boolean,
  ) {
    // A validated complete_run can explicitly retire an active run. An
    // automatic transition must still be justified after the disk rename.
    const explicit = completeRun && !this.rootInactive(key, coldRoot);
    return () => this.isReady() && !signal?.aborted && seq === this.settingsSeq &&
      (explicit || this.rootInactive(key, coldRoot)) && (!completeRun || completeRun());
  }

  /** Make an unfinished run follow the current settings in either direction. */
  private syncRunStatus(
    loaded: SwarmRootRuntimeState, paseo?: HostPaseoApi, signal = this.signal, seq = this.settingsSeq,
  ): Promise<{ state: SwarmRootRuntimeState | null; transitioned?: boolean }> {
    return loaded.board.status === "draining" ? this.resumeDrained(loaded, paseo, signal, seq)
      : this.drainInactive(loaded, paseo, signal, seq);
  }

  private async drainInactive(
    loaded: SwarmRootRuntimeState, paseo?: HostPaseoApi, signal = this.signal, seq = this.settingsSeq,
  ): Promise<{ state: SwarmRootRuntimeState | null; transitioned?: boolean }> {
    if (loaded.corrupted || loaded.board.status !== "active" || !this.isReady() || signal.aborted) return { state: loaded };
    const { serverId, rootCommanderId } = loaded;
    const key = rootKey(serverId, rootCommanderId);
    const checkCold = paseo && !this.views.has(key) && this.enabled() && this.needsColdRootCheck() &&
      !this.store.isRootLockHeld();
    const cold = checkCold ? await this.coldDrainRoot(loaded, paseo, signal) : undefined;
    const shouldDrain = this.drainingGuard(key, signal, seq, cold);
    if (!shouldDrain()) {
      const current = this.store.getState(serverId, rootCommanderId);
      if (checkCold && !cold?.identityKnown && !this.views.has(key) &&
          !signal.aborted && seq === this.settingsSeq && this.enabled() &&
          current?.board.status === "active" && matchesRun(current, loaded.board) &&
          (!this.options.getSettings().autoApplyToNewTopLevelAgents || hasPendingSwarmRuntimeWork(current) ||
            current.capacityDeferrals?.length)) {
        throw new SwarmWatchdogRetry(cold ? "ROOT_IDENTITY_UNAVAILABLE" : "ROOT_DIRECTORY_UNAVAILABLE");
      }
      return { state: current };
    }
    const result = await this.store.withRootLock(serverId, rootCommanderId, async () => {
      const state = this.store.getState(serverId, rootCommanderId);
      if (!state || state.corrupted || state.board.status !== "active" || !matchesRun(state, loaded.board) ||
          !shouldDrain() || !checkSwarmBriefPlan(state.board.brief, state.board).ok) return { state };
      const drained = await this.store.markDraining(serverId, rootCommanderId, shouldDrain);
      if (!drained.ok && drained.code === "VERSION_CONFLICT") return { state: this.store.getState(serverId, rootCommanderId) };
      if (!drained.ok) throw new SwarmWatchdogRetry(drained.code);
      // Only the writer owns reset publication and invalidation of the old timer.
      return { state: drained.state, transitioned: true };
    });
    if (result.transitioned && !this.store.isRootLockHeld()) {
      const bell = paseo ? this.doorbell(paseo, serverId) : this.bells.get(serverId);
      await bell?.withdrawStaleQueuedMessages(rootCommanderId);
    }
    return result;
  }

  private async resumeDrained(loaded: SwarmRootRuntimeState, paseo: HostPaseoApi | undefined, signal: AbortSignal, seq: number) {
    const { serverId, rootCommanderId } = loaded;
    const key = rootKey(serverId, rootCommanderId);
    if (!this.enabled() || signal.aborted || !canAutoResume(loaded, this.now())) return { state: loaded };
    let root: DrainRoot | undefined = this.isClosed(serverId, rootCommanderId) ? undefined : this.views.get(key)?.root;
    if (!root) {
      // Without a live view, only the host knows whether the commander still exists and has the team enabled.
      if (!paseo || this.store.isRootLockHeld()) return { state: loaded };
      root = await this.coldDrainRoot(loaded, paseo, signal);
      if (root && (root.archivedAt || this.rootInactive(key, root))) return { state: this.store.getState(serverId, rootCommanderId) };
      if (!root?.identityKnown) throw new SwarmWatchdogRetry("ROOT_IDENTITY_UNAVAILABLE");
    }
    const shouldResume = () => this.enabled() && !signal.aborted && seq === this.settingsSeq && !this.rootInactive(key, root);
    return this.store.withRootLock(serverId, rootCommanderId, async () => {
      const state = this.store.getState(serverId, rootCommanderId);
      if (!state || !matchesRun(state, loaded.board) || !canAutoResume(state, this.now()) || !shouldResume()) return { state };
      const settings = this.options.getSettings();
      const { presetId } = resolveEffectiveTeamConfig({ ...root, settings, homeDir: this.options.homeDir });
      const resumed = resumeRun(state, settings, presetId, this.now());
      const saved = resumed.ok ? await this.store.saveState(state, { ...resumed.patch, shouldCommit: shouldResume }) : resumed;
      if (saved.ok) return { state: saved.state, transitioned: true };
      if (saved.code !== "VERSION_CONFLICT") throw new SwarmWatchdogRetry(saved.code);
      return { state: this.store.getState(serverId, rootCommanderId) };
    });
  }

  async loadRun(serverId: string, rootCommanderId: string, signal?: AbortSignal) {
    const state = await this.store.ensureLoaded(serverId, rootCommanderId, { readOnly: !this.enabled() });
    if (!state || state.corrupted || state.board.status === "completed") return state;
    // Transactions own their post-lock recovery. Never wait on a host probe
    // under the Root lock, including during an SDK binding callback.
    if (this.store.isRootLockHeld()) return (await this.syncRunStatus(state, this.observedPaseo, signal)).state;
    const key = rootKey(serverId, rootCommanderId);
    const { state: next, transitioned } = await this.syncRunStatus(state, this.observedPaseo, signal).catch(error => {
      if (error instanceof SwarmWatchdogRetry && !signal?.aborted && !this.watchdog.hasScheduledWork(key)) {
        void this.watchdog.notifyRootActivity(key);
      }
      throw error;
    });
    if (!next || next.corrupted || !this.isReady() || signal?.aborted || !matchesRun(next, state.board)) return next;
    const drained = transitioned && next.board.status === "draining";
    if (drained) this.watchdog.removeRoot(key);
    if (transitioned) this.emit(next, "reset");
    // A resumed run has already queued its own evaluation. Opening the commander must not wait for that host scan.
    const coldActive = next.board.status === "active" && !this.views.has(key) &&
      (this.dispatchDeadlines(next).length > 0 ||
        resolveSwarmModeState(this.options.getSettings().swarmMode, this.now()).expiresAt !== null);
    if (drained || (!this.watchdog.hasScheduledWork(key) &&
        (coldActive || (next.board.status === "draining" && this.hasDrainingDeadlines(next))))) {
      await this.watchdog.notifyRootActivity(key);
      return this.store.getState(serverId, rootCommanderId);
    }
    return next;
  }

  private publishView(key: string, view: RootView) {
    if (this.verifyingRetirements.size) {
      for (const agent of view.context.directory.values()) {
        if (!agent.archivedAt && agent.status !== "closed") {
          this.invalidateRetirement(view.localServerId, agent.id, agent.workspaceId);
        }
      }
    }
    // A first plan publishes a provisional view before staging its reservations.
    if (this.emptyRootViews.has(key) && this.store.getState(view.localServerId, view.rootCommanderId)) {
      this.emptyRootViews.delete(key);
    }
    if (view.scanSeq >= (this.views.get(key)?.scanSeq ?? 0)) this.views.set(key, view);
  }

  private publishEmptyOccupancy(key: string, view: RootView) {
    // A late observation cannot replace a newer one, even after its cache entry was evicted.
    if (view.scanSeq <= (this.emptyRootViews.get(key)?.scanSeq ?? this.evictedEmptyOccupancySeq)) return;
    this.emptyRootViews.delete(key);
    const occupied = view.agents.length > 0 || view.pendingWakeupAgentIds.size > 0;
    this.emptyRootViews.set(key, { scanSeq: view.scanSeq, view: occupied ? view : null });
    this.trimEmptyOccupancy();
  }

  private trimEmptyOccupancy() {
    if (this.emptyRootViews.size <= MAX_CLOSED_AGENTS) return;
    for (const [key, { scanSeq }] of this.emptyRootViews) {
      if (this.inFlightScansByRoot.has(key)) continue;
      this.evictedEmptyOccupancySeq = Math.max(this.evictedEmptyOccupancySeq, scanSeq);
      this.emptyRootViews.delete(key);
      if (this.emptyRootViews.size <= MAX_CLOSED_AGENTS) break;
    }
  }

  private planOccupancy(root: PreparedRoot, key: string): PreparedRoot {
    const active = this.views.get(key);
    const empty = this.emptyRootViews.get(key);
    const newerEmpty = empty && empty.scanSeq > (active?.scanSeq ?? 0) ? empty : undefined;
    if (newerEmpty && newerEmpty.scanSeq > root.context.scanSeq && !newerEmpty.view) {
      // A later Doorbell update also reads context.agentsById. Publish a Root-only
      // directory so it cannot restore pending turns from the superseded scan.
      const { context, liveAgentsById } = root.view;
      const { rootCommanderId, localServerId, swarm } = context;
      const agentsById = new Map([[rootCommanderId, context.root]]);
      const tree = buildSwarmRootTree({ rootCommanderId, localServerId, maxDepth: swarm.maxDepth, agents: [context.root] });
      const { scanSeq } = newerEmpty;
      return { ...root, view: {
        ...root.view, scanSeq, agents: [], pendingWakeupAgentIds: new Set(), watchdogAgents: [], depthOverflowAgentIds: [],
        context: { ...context, scanSeq, tree, agentsById, liveAgentsById, directory: agentsById },
      } };
    }
    const published = newerEmpty?.view ?? active;
    if (!published || published.scanSeq <= root.context.scanSeq) return root;
    // Share live observations only. The caller, role limits and catalog still belong to this request.
    const live = (id: string) => !this.isClosed(published.localServerId, id);
    const view = {
      ...root.view, context: published.context, scanSeq: published.scanSeq, registeredAt: published.registeredAt,
      agents: published.agents.filter(agent => live(agent.agentId)),
      pendingWakeupAgentIds: new Set([...published.pendingWakeupAgentIds].filter(live)),
      watchdogAgents: published.watchdogAgents.filter(agent => live(agent.agentId)),
      liveAgentsById: new Map([...published.liveAgentsById].filter(([id]) => live(id))),
    };
    // Keep the live view used by Doorbell and Watchdog when filtering removed
    // nobody and the plan was authorized against the same capacity limits.
    if (published === active && view.agents.length === active.agents.length &&
        view.pendingWakeupAgentIds.size === active.pendingWakeupAgentIds.size &&
        view.watchdogAgents.length === active.watchdogAgents.length && view.liveAgentsById.size === active.liveAgentsById.size &&
        view.capacityKnown === active.capacityKnown && view.totalCap === active.totalCap &&
        isDeepStrictEqual(view.roleCaps, active.roleCaps)) return { ...root, view: active };
    return { ...root, view };
  }

  // An independent board write can publish a newer directory without moving
  // the occupancy fence. Never infer an exit across host or Root migrations.
  private latestDirectory(view: RootView) {
    const latest = this.views.get(rootKey(view.localServerId, view.rootCommanderId));
    if (!latest || latest.scanSeq <= view.scanSeq) return view;
    if (latest.paseo !== view.paseo || latest.workspaceId !== view.workspaceId ||
        latest.root.cwd !== view.root.cwd || latest.root.parentAgentId !== view.root.parentAgentId ||
        latest.root.parentServerId !== view.root.parentServerId || latest.context.swarm.maxDepth !== view.context.swarm.maxDepth ||
        this.closedSince(latest.context)) return;
    return latest;
  }

  private isClosed(serverId: string, id: string, openSeq?: number) {
    if (!this.closedAgents.size) return false;
    const key = rootKey(serverId, id);
    const closed = this.closedAgents.get(key);
    if (!closed) return false;
    openSeq ??= this.options.getOpenSeq?.(id);
    if (openSeq == null || (closed.openSeq != null && openSeq <= closed.openSeq)) return true;
    this.retireClose(key, closed.scanSeq);
    return false;
  }

  private retireClose(key: string, scanSeq: number) {
    noteSwarmCloseBoundary();
    this.closedAgents.delete(key);
    if (this.activeCloseSeqs.get(key) === scanSeq) this.activeCloseSeqs.delete(key);
    // A list can start after the close but before the new open.
    this.rememberClose(this.retiredCloseSeqByAgent, key, { scanSeq: nextSwarmScanSeq(), atMs: this.now() });
  }

  private rememberClose(history: Map<string, CloseEvidence>, key: string, evidence: CloseEvidence) {
    history.delete(key);
    history.set(key, evidence);
    if (history.size <= MAX_CLOSED_AGENTS) return;
    const [oldest, evicted] = history.entries().next().value!;
    this.evictClose(history, oldest, evicted);
  }

  private evictClose(history: Map<string, CloseEvidence>, key: string, evidence: CloseEvidence) {
    noteSwarmEvictionBoundary();
    this.evictedCloseSeq = Math.max(this.evictedCloseSeq, evidence.scanSeq);
    history.delete(key);
  }

  private trimClosedAgents() {
    if (this.closedAgents.size <= MAX_CLOSED_AGENTS) return;
    for (const [key, closed] of this.closedAgents) {
      if (this.activeCloseSeqs.has(key)) continue;
      this.evictClose(this.closedAgents, key, closed);
      if (this.closedAgents.size <= MAX_CLOSED_AGENTS) break;
    }
  }

  private hasCloseAfter(serverId: string, ids: Iterable<string>, scanSeq: number) {
    if (!this.closedAgents.size && !this.retiredCloseSeqByAgent.size && !this.treeCloseSeqByOwner.size) return false;
    for (const id of ids) {
      const key = rootKey(serverId, id);
      const closed = this.closedAgents.get(key) ?? this.retiredCloseSeqByAgent.get(key);
      if ((closed && closed.scanSeq > scanSeq) || (this.treeCloseSeqByOwner.get(key)?.scanSeq ?? 0) > scanSeq) return true;
    }
    return false;
  }

  private closedSince(context: LiveSwarmContext) {
    const { localServerId, agentsById, scanSeq, agentOpenSeqs } = context;
    if (this.hasCloseAfter(localServerId, agentsById.keys(), scanSeq)) return true;
    if (scanSeq >= this.evictedCloseSeq) return false;
    // Liveness alone cannot distinguish two incarnations of the same agent.
    const { getOpenSeq } = this.options;
    if (!getOpenSeq || !agentOpenSeqs) return true;
    for (const id of agentsById.keys()) {
      const seq = agentOpenSeqs.get(id);
      if (typeof seq !== "number" || !Number.isFinite(seq) || seq !== getOpenSeq(id)) return true;
    }
    return false;
  }

  private async verifyScanAgents(paseo: HostPaseoApi, context: LiveSwarmContext, signal?: AbortSignal) {
    if (this.closedSince(context)) return false;
    const live = await Promise.all([...context.agentsById.keys()].map(async id => {
      const agent = await readAgentBounded(paseo, id, signal ?? this.signal);
      return !!agent && agent.status !== "closed" && !agent.archivedAt &&
        swarmServerId(paseo, id) === context.localServerId;
    }));
    return live.every(Boolean) && !this.closedSince(context);
  }

  private recordScanFence(key: string, scanSeq: number, occupancy = true) {
    this.lastCommittedScanSeq.set(key, scanSeq);
    if (occupancy) this.lastOccupancyScanSeq.set(key, scanSeq);
  }

  private clearScanFences(key: string) {
    this.lastCommittedScanSeq.delete(key);
    this.lastOccupancyScanSeq.delete(key);
  }

  private captureScanRollback(key: string, rollbackWorkspaceId: string | null) {
    const previousView = this.views.get(key);
    const previousScanSeq = this.lastCommittedScanSeq.get(key);
    const previousOccupancy = this.lastOccupancyScanSeq.get(key);
    const previousBindings = this.taskBindings.get(key);
    return () => {
      if (previousView) this.views.set(key, previousView);
      else this.views.delete(key);
      this.clearScanFences(key);
      if (previousScanSeq != null) this.lastCommittedScanSeq.set(key, previousScanSeq);
      if (previousOccupancy != null) this.lastOccupancyScanSeq.set(key, previousOccupancy);
      if (previousBindings) this.taskBindings.set(key, previousBindings);
      else this.taskBindings.delete(key);
      // A cold rollback has no previous view or persisted Root workspace.
      // Keep the verified scope until subscribers receive this event.
      this.pendingOpenViews.set(key, { rollbackWorkspaceId });
    };
  }

  // Host workspace IDs may alias a single checkout. Resolve directories outside the Root
  // queue, then require every still-protected ID to have been checked when the lock is taken.
  private async checkReturnedWorktrees(
    paseo: HostPaseoApi, state: SwarmRootRuntimeState, target: string, cwd: string | null | undefined,
    workspace: Awaited<ReturnType<typeof readTargetWorkspace>>,
  ) {
    const checked = new Set<string>();
    for (const { workspaceId } of state.board.returnedWorktrees ?? []) {
      if (!workspaceId || workspaceId === target) throw new Error("Protected Swarm worktree");
      checked.add(workspaceId);
    }
    if (workspace || checked.size) {
      await this.coordinator(paseo, state.serverId).verifyCheckout(
        state.serverId, target, cwd, checked, workspace?.workspaceDirectory,
      );
    }
    return checked;
  }

  // Only the first verified association gives a worktree's static writes a physical location.
  private async withBindingLocks<T>(
    paseo: HostPaseoApi, state: SwarmRootRuntimeState, ticket: SwarmReservation, workspaceId: string,
    cwd: string | null | undefined, workspace: Awaited<ReturnType<typeof readTargetWorkspace>>, denied: T,
    authorize: (lease?: WorkspaceClaimLease) => Promise<T>,
  ): Promise<T> {
    const { serverId, rootCommanderId } = state;
    const checked = await this.checkReturnedWorktrees(paseo, state, workspaceId, cwd, workspace);
    const run = (lease?: WorkspaceClaimLease) => this.store.withRootLock(serverId, rootCommanderId, async () => {
      const current = this.store.getState(serverId, rootCommanderId);
      if (!current || !worktreesStillClear(current.board, checked)) return denied;
      return authorize(lease);
    });
    if (!ticket.targetBranchName || ticket.consumedWorkspaceId) return run();
    const result = await this.withClaimLocks(paseo, serverId, rootCommanderId, [workspaceId],
      async lease => ({ value: await run(lease) }));
    return "value" in result ? result.value : denied;
  }

  private async saveBinding(
    state: SwarmRootRuntimeState, patch: SwarmRootPatch & { reservations: SwarmReservationLedger },
    lease: WorkspaceClaimLease | undefined, current: () => boolean, rollbackScan: () => void,
  ) {
    const persist = async (): Promise<SwarmStoreResult> => {
      const saved = await this.store.saveState(state, patch);
      if (!saved.ok || current()) return saved;
      // Keep compensation inside both locks, so the index never advertises a reverted binding.
      const restored = await this.store.restoreState(saved.state, state, { beforePublish: rollbackScan }).catch(() => null);
      return restored?.ok ? { ok: false, code: "VERSION_CONFLICT" } : committedWriteFailure(saved.state);
    };
    return lease ? lease.commit(projectWorkspaceClaimRoot({ ...state, reservations: [...patch.reservations] }), persist) : persist();
  }

  async checkOpenBrief(paseo: HostPaseoApi, request: SwarmOpenRequest, signal?: AbortSignal) {
    if (request.reason !== "create" || request.purpose !== "interactive" || request.background || !this.enabled()) return;
    // The native create hook has no parent. Only the host's exact open labels establish this relationship.
    const parent = request.labels?.[PARENT_AGENT_ID_LABEL]?.trim();
    if (!parent) return;
    if (resolveSessionIdentity({ labels: request.labels, metadata: request.metadata }).isNestedCommander) return;
    const parentServerId = request.labels?.["paseo.parent-server-id"]?.trim();
    await this.checkParentBrief(paseo, parent, request.agentId, parentServerId, signal);
  }

  async checkOpenDispatchGate(
    paseo: HostPaseoApi, request: SwarmOpenRequest, { signal = this.signal }: { signal?: AbortSignal } = {},
  ): Promise<"allow" | "require-authorization"> {
    if (request.reason !== "create" || request.purpose !== "interactive" || request.background || !this.isReady()) return "allow";
    const settings = this.options.getSettings();
    const swarm = resolveSwarmModeState(settings.swarmMode, this.now());
    if (!settings.enabled || !swarm.enforceSwarmDispatchEnabled) return "allow";
    const identity = resolveSessionIdentity(request);
    const parentId = identity.parentAgentId;
    if (!parentId) {
      // A detached create has the same host identity as a human top-level open.
      if (!hasDetachedMemberMarkers(request)) return "allow";
      const scope = { ...request, settings, homeDir: this.options.homeDir };
      const session = resolveEffectiveTeamConfig(scope);
      // A session opt-in extends enforcement to a disabled workspace. A marked
      // create cannot opt itself out of enforcement already active there.
      if (session.enabled || (session.source === "agent-metadata" &&
          resolveEffectiveTeamConfig({ ...scope, metadata: undefined }).enabled)) return "require-authorization";
      return "allow";
    }
    // Automatic launches already require a matching digest, receipt and tools in the open hook.
    if (request.metadata?.[SWARM_LAUNCH_DIGEST_KEY] !== undefined) return "allow";
    if (identity.isNestedCommander && !hasDetachedMemberMarkers(request)) return "allow";
    const local = swarmServerId(paseo, request.agentId);
    if (!local || parentId === request.agentId) throw new SwarmDispatchVerificationError();
    if ((identity.parentServerId && identity.parentServerId !== local) ||
        (request.parentServerId && request.parentServerId !== local)) return "allow";

    // Only a complete local directory can establish absence after an inconclusive refresh.
    async function readActive(id: string) {
      const host = swarmServerId(paseo, id);
      if (host && host !== local) return null;
      let agent = host ? await readAgentBounded(paseo, id, signal) : null;
      if (!agent) {
        const scan = await scanConsistentSwarmHostAgents(paseo, { localServerId: local, signal });
        if (!scan.ok || signal.aborted || swarmServerId(paseo, request.agentId) !== local ||
            swarmServerId(paseo, id) !== local) throw new SwarmDispatchVerificationError();
        agent = scan.agentsById.get(id)?.snapshot ?? null;
      }
      if (!agent || agent.background || agent.archivedAt || ("archived" in agent && agent.archived) ||
          agent.status === "closed" || readTeamEnabled(agent.metadata) === false) return null;
      if (!["running", "initializing", "idle", "error"].includes(agent.status)) throw new SwarmDispatchVerificationError();
      return agent;
    }

    const parent = await readActive(parentId);
    if (!parent) return "allow";
    const parentIdentity = resolveSessionIdentity(parent);
    let commander = parent;
    let compactLeadDigest: string | undefined;
    if (!parentIdentity.isCommander) {
      const rootId = parentIdentity.parentAgentId;
      if (swarm.maxDepth !== 2 || parentIdentity.kind === "conflict" || !rootId || rootId === request.agentId ||
          (parentIdentity.parentServerId && parentIdentity.parentServerId !== local) ||
          ("parentServerId" in parent && parent.parentServerId && parent.parentServerId !== local)) return "allow";
      // Compact manual launches carry only a ticket. Their Lead flag lives in the private binding.
      const markers = parseSwarmAgentMarkers(parent.labels, parent.metadata);
      if (!markers.leadFlag) {
        const digest = readSwarmTicket(parent);
        if (digest === undefined) return "allow";
        if (digest === null) throw new SwarmDispatchVerificationError();
        compactLeadDigest = digest;
      }
      const root = await readActive(rootId);
      if (!root || !resolveSessionIdentity(root).isCommander) return "allow";
      commander = root;
    }
    if (!this.isReady() || signal.aborted) throw new SwarmDispatchVerificationError();
    if (!resolveSwarmModeState(settings.swarmMode, this.now()).enforceSwarmDispatchEnabled ||
        !resolveEffectiveTeamConfig({ ...commander, settings, homeDir: this.options.homeDir }).enabled) return "allow";
    if (compactLeadDigest) {
      const state = await boundedRead(() => this.store.ensureLoaded(local, commander.id, { readOnly: true }), signal, 1000)
        .catch(() => null);
      if (!state || state.corrupted) throw new SwarmDispatchVerificationError();
      const binding = state.manualBindings?.find(item => item.agentId === parentId && item.parentAgentId === commander.id &&
        item.runId === state.board.runId && item.generation === state.runGeneration);
      if (!binding || !state.reservations.some(ticket => ticket.dispatchId === binding.dispatchId &&
          ticket.boundAgentId === parentId && ticket.ticketDigest === compactLeadDigest && ticket.status === "bound")) {
        throw new SwarmDispatchVerificationError();
      }
      if (!binding.leadFlag) return "allow";
    }

    // This result requires the caller to reject *every* unsuccessful authorizeOpenBefore,
    // including early exits. Only that path checks expiry, binds the ticket and records the open.
    const ticket = readSwarmTicket(request);
    const markers = parseSwarmAgentMarkers(request.labels, request.metadata);
    if (ticket || (ticket === undefined && markers.runId && markers.dispatchId)) return "require-authorization";
    throw new SwarmPlanRequiredError();
  }

  private async checkParentBrief(
    paseo: HostPaseoApi, parent: string, agentId: string, parentServerId?: string | null, signal?: AbortSignal,
  ) {
    const { roots: pending, corruptKeys } = await this.store.readPendingBriefGateState().catch(() => {
      throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE");
    });
    if (!pending.length && !corruptKeys.size) return;
    const serverId = swarmServerId(paseo, agentId);
    if (!serverId) throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE");
    if (parentServerId && parentServerId !== serverId) return;
    const parentHost = swarmServerId(paseo, parent);
    if (parentHost && parentHost !== serverId) return;

    const pendingByAgent = new BriefParentIndex(serverId, corruptKeys);
    for (const root of pending) {
      if (root.serverId !== serverId) continue;
      const id = root.rootCommanderId;
      pendingByAgent.set(id, id);
      for (const memberId of root.memberIds) pendingByAgent.set(memberId, id);
      const view = this.views.get(rootKey(serverId, id));
      for (const agent of view?.agents ?? []) {
        if (agent.sessionKind === "team-member") pendingByAgent.set(agent.agentId, id);
      }
    }
    if (!pendingByAgent.size && !corruptKeys.size) return;
    const result = await resolveCreationParentRoot(paseo, parent, serverId, pendingByAgent, signal ?? this.signal)
      .catch(() => { throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE"); });
    if (result.kind === "verified_unrelated" || !this.enabled()) return;
    if (result.kind === "lookup_failed") {
      const current = await this.store.readPendingBriefGateState();
      if (current.corruptKeys.size || current.roots.some(root => root.serverId === serverId)) {
        throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE");
      }
      return;
    }
    const rootId = result.rootCommanderId;
    await this.store.withRootLock(serverId, rootId, async () => {
      const state = await this.store.ensureLoaded(serverId, rootId, { readOnly: true }).catch(() => null);
      if (!this.enabled()) return;
      if (!state || state.corrupted || this.store.hasCorruptBriefKey(serverId, rootId)) {
        throw new BriefConfirmationRequired("BRIEF_VERIFICATION_UNAVAILABLE");
      }
      const { brief, briefMode, status } = state.board;
      if (!checkSwarmBriefPlan(brief, { briefMode, newRun: status === "completed" }).ok) {
        throw new BriefConfirmationRequired();
      }
    });
  }

  private async verifyAutomaticCreate(paseo: HostPaseoApi, request: SwarmCreateRequest, signal?: AbortSignal) {
    const { metadata, workspaceId } = request;
    const { runId, taskId, dispatchId, createNonce, declaredDepth, leadFlag } = parseSwarmAgentMarkers(undefined, metadata);
    const rootId = metadata?.[SWARM_ROOT_LABEL];
    if (!this.enabled() || signal?.aborted || !workspaceId || !createNonce || typeof rootId !== "string" ||
        !consistentSwarmMarkers(request) || readSwarmTicket(request) !== undefined) return false;
    const serverId = swarmServerId(paseo, rootId);
    if (!serverId) return false;
    const state = await this.store.ensureLoaded(serverId, rootId);
    const resident = parseSwarmWorkerMarkers(request.labels, request.metadata);
    if (resident && state?.board.poolProtocol) {
      const job = state.workerDispatchJobs?.find(row => row.workerId === resident.workerId);
      const settings = this.options.getSettings();
      return !!job && job.phase === "creating" && job.createNonce === createNonce && !signal?.aborted &&
        job.runId === state.board.runId && job.generation === state.runGeneration && state.board.status === "active" &&
        resolveSwarmPoolPolicy(settings.swarmMode).poolEnabled &&
        computeSwarmPoolPolicyGeneration(settings.swarmMode) === state.poolPolicyGeneration &&
        consumeSwarmCreate(createNonce, job, request);
    }
    const job = state?.dispatchJobs?.find(item => item.dispatchId === dispatchId);
    if (!state || !job || job.phase !== "creating" || job.targetWorkspaceId !== workspaceId ||
        job.runId !== runId || job.taskId !== taskId || !job.configDigest || job.configDigest !== metadata?.[SWARM_LAUNCH_DIGEST_KEY] ||
        job.roleId !== metadata[METADATA_KEYS.roleId] || String(job.generation) !== metadata[SWARM_GENERATION_LABEL] ||
        (metadata[PARENT_AGENT_ID_LABEL] && metadata[PARENT_AGENT_ID_LABEL] !== job.parentAgentId) ||
        (request.parentAgentId && request.parentAgentId !== job.parentAgentId)) return false;
    const view = this.views.get(rootKey(serverId, rootId));
    const settings = this.options.getSettings();
    const swarm = resolveSwarmModeState(settings.swarmMode, this.now());
    if (!view || !settings.enabled || !swarm.autoDispatchEnabled || metadata[METADATA_KEYS.presetId] !== view.context.team.presetId) return false;
    const policy = generation(view.context, view.catalog, computeTeamSyncFingerprint(settings), swarm);
    if (!matchesSwarmDispatchGeneration(policy, state.configGeneration)) return false;
    const current = currentSwarmDispatch(state, job);
    if (!current || current.ticket.createNonce !== createNonce || current.ticket.status !== "reserved" ||
        current.ticket.depth !== declaredDepth || current.task.allowLeadSpawn !== leadFlag ||
        current.ticket.consumedWorkspaceId !== workspaceId || state.board.status !== "active" ||
        this.now() >= current.ticket.expiresAtMs || !checkSwarmBriefPlan(state.board.brief, state.board).ok ||
        signal?.aborted) return false;
    return consumeSwarmCreate(createNonce, job, request);
  }

  async authorizeCreateBefore(
    paseo: HostPaseoApi, request: SwarmCreateRequest, requestSignal?: AbortSignal,
  ): Promise<SwarmCreateRequest> {
    const identity = resolveSessionIdentity(request);
    const parent = identity.parentAgentId ?? request.metadata?.[PARENT_AGENT_ID_LABEL];
    if (typeof parent === "string" && parent.trim() && this.enabled() && !identity.isNestedCommander &&
        identity.kind !== "background") {
      await this.checkParentBrief(paseo, parent.trim(), parent.trim(), identity.parentServerId, requestSignal);
    }
    if (request.metadata?.[SWARM_LAUNCH_DIGEST_KEY] !== undefined ||
        request.metadata?.[SWARM_WORKER_LABEL_KEYS.workerId] !== undefined) {
      if (!await this.verifyAutomaticCreate(paseo, request, requestSignal).catch(() => false)) throw new SwarmLaunchRejected();
      return request;
    }
    if (!hasSwarmMarkers(request)) return request;
    const stripped = stripSwarmMarkers(request);
    const { signal, release } = hookSignal(this.signal, requestSignal);
    const current = () => !signal.aborted && this.enabled();
    try {
      if (!current() || !request.config.provider?.trim() || !request.workspaceId) return stripped;
      const { labels, metadata } = request;
      const markers = parseSwarmAgentMarkers(labels, metadata);
      const { runId, dispatchId, taskId, declaredDepth } = markers;
      if (!runId || !dispatchId || !taskId || markers.createNonce || !declaredDepth) return stripped;
      const field = (key: string) => readLabelValue(labels, key) ?? metadata?.[key];
      if (!consistentSwarmMarkers(request)) return stripped;
      const rootId = field(SWARM_ROOT_LABEL);
      if (typeof rootId !== "string") return stripped;
      const serverId = swarmServerId(paseo, rootId);
      if (!serverId) return stripped;
      const loaded = await this.store.ensureLoaded(serverId, rootId);
      if (!loaded || loaded.corrupted) return stripped;
      const prior = loaded.reservations.find(item => item.dispatchId === dispatchId);
      if (!prior || prior.autoDispatch || prior.ticketDigest) return stripped;
      const context = await this.discover(paseo, { id: prior.parentAgentId }, { signal });
      if (!context.ok || context.localServerId !== serverId || context.rootCommanderId !== rootId) return stripped;
      const chain = new Map<string, SwarmScopeAgentRecord>(context.directory);
      if (!await verifySwarmRootAncestors(paseo, context.root, chain, serverId, signal, [prior.parentAgentId])) return stripped;
      const workspace = await readTargetWorkspace(paseo, request.workspaceId, prior, signal);
      const branchName = workspace?.branch ?? null;
      const key = rootKey(serverId, rootId);
      const { view } = this.prepareView(paseo, context);
      return await this.withBindingLocks<SwarmCreateRequest>(
        paseo, loaded, prior, request.workspaceId, request.config.cwd, workspace, stripped, async lease => {
        const state = this.store.getState(serverId, rootId);
        if (state && !checkSwarmBriefPlan(state.board.brief, state.board).ok) throw new BriefConfirmationRequired();
        if (!current() || !state || state.corrupted || state.board.status !== "active" || state.board.runId !== runId ||
            (this.lastCommittedScanSeq.get(key) ?? 0) > context.scanSeq ||
            !resolveEffectiveTeamConfig({ ...context.root, settings: this.options.getSettings(), homeDir: this.options.homeDir }).enabled) {
          return stripped;
        }
        const ticket = state.reservations.find(item => item.dispatchId === dispatchId);
        const task = state.board.tasks.find(item => item.taskId === taskId);
        const identity = resolveSessionIdentity({ ...request, parentAgentId: request.parentAgentId ?? prior.parentAgentId });
        const generation = field(SWARM_GENERATION_LABEL);
        if (!ticket || ticket.runId !== runId || ticket.taskId !== taskId || ticket.generation !== state.runGeneration ||
            generation !== String(ticket.generation) || ticket.depth !== declaredDepth ||
            ticket.parentAgentId !== identity.parentAgentId || (identity.parentServerId && identity.parentServerId !== serverId) ||
            (metadata?.[PARENT_AGENT_ID_LABEL] && metadata[PARENT_AGENT_ID_LABEL] !== ticket.parentAgentId) ||
            identity.kind !== "team-member" || ticket.roleId !== identity.roleId ||
            (metadata?.[METADATA_KEYS.roleId] && metadata[METADATA_KEYS.roleId] !== ticket.roleId) ||
            !task || task.roleId !== ticket.roleId || task.status !== "pending" || task.attempt !== (ticket.taskAttempt ?? 1) ||
            task.allowLeadSpawn !== markers.leadFlag || context.member.workspaceId !== ticket.workspaceId) return stripped;
        if (ticket.depth === 2) {
          const parent = resolveActor(context, state, this.options.getAgentCapabilities?.(ticket.parentAgentId));
          if (!parent.bound || !parent.leadTaskId || parent.leadTaskId !== task.parentTaskId) return stripped;
        }
        const nowMs = Math.max(this.now(), state.updatedAtMs);
        const observed = this.latestDirectory(view);
        if (!observed) return stripped;
        const verifiedView = { ...observed, liveAgentsById: verifiedLiveAgents(state, observed.context) };
        const ledger = reconcileLedger(state, verifiedView, nowMs);
        const createNonce = randomUUID();
        const consumed = consumeSwarmReservation(ledger, {
          dispatchId, nowMs, createNonce, provider: request.config.provider,
          workspaceId: request.workspaceId, branchName, workspaceProvenanceVerified: branchName != null,
        });
        if (!current() || (!consumed.ok && ledger.every((item, i) => item === state.reservations[i]))) return stripped;
        const rollbackScan = this.captureScanRollback(key, verifiedView.workspaceId);
        try {
          const saved = await this.saveBinding(state, {
            ...this.expiryAlerts(state, verifiedView, consumed.ledger, nowMs),
            reservations: consumed.ledger, markReconciled: true,
            shouldCommit: () => current() && (!consumed.ok || this.now() < ticket.expiresAtMs) &&
              exitsStillValid(state, verifiedView, consumed.ledger, nowMs),
            beforePublish: () => this.publishView(key, verifiedView),
          }, lease, current, rollbackScan);
          if (!saved.ok && "committedOnDisk" in saved && saved.committedOnDisk) {
            console.warn("Swarm create rollback failed. Retained committed reservations.", saved.code);
          }
          if (!saved.ok || !consumed.ok || !current()) return stripped;
        } finally {
          this.pendingOpenViews.delete(key);
        }
        return { ...request, metadata: { ...metadata, [SWARM_METADATA_KEYS.createNonce]: createNonce } };
      });
    } catch (error) {
      if (error instanceof BriefConfirmationRequired) throw error;
      return stripped;
    } finally {
      release();
    }
  }

  async authorizeOpenBefore(
    paseo: HostPaseoApi, request: SwarmOpenRequest, { root, parent, maxDepth, signal: requestSignal, openSeq }: SwarmOpenContext,
  ): Promise<SwarmOpenAuthorization> {
    const denied = { authorized: false } as const;
    const reject = (rejectReason: SwarmLaunchRejectReason) => ({ ...denied, rejectReason });
    const { agentId, workspaceId } = request;
    const digest = readSwarmTicket(request);
    if (digest === null) return reject("TICKET_NOT_FOUND");
    const { signal, release } = hookSignal(this.signal, requestSignal);
    const current = () => this.isReady() && !signal.aborted &&
      (openSeq == null || this.options.getOpenSeq?.(agentId) === openSeq);
    try {
      if (!current() || request.purpose !== "interactive" || request.background) return denied;
      if (!workspaceId) return digest ? reject("TARGET_MISMATCH") : denied;
      const serverId = swarmServerId(paseo, root.id);
      if (!serverId || swarmServerId(paseo, agentId) !== serverId ||
          swarmServerId(paseo, parent.id) !== serverId || !consistentSwarmMarkers(request)) return denied;
      const resident = parseSwarmWorkerMarkers(request.labels, request.metadata);
      const reopening = resident?.rootCommanderId === root.id && (request.reason === "resume" || request.reason === "refresh");
      const ordinary = { ...denied, ordinaryMember: true };
      const teamEnabled = () => resolveEffectiveTeamConfig({
        ...root, settings: this.options.getSettings(), homeDir: this.options.homeDir,
      }).enabled;
      const ordinaryOnReopen = (state: SwarmRootRuntimeState | null) => reopening && !state?.corrupted &&
        (workerRunEnded(state, agentId, resident) || (state?.board.status === "active" && !this.enabled()));
      if (reopening && (root.archivedAt || root.archived || root.status === "archived" || !teamEnabled())) return ordinary;
      const loaded = await this.store.ensureLoaded(serverId, root.id, { readOnly: reopening || !this.enabled() });
      if (ordinaryOnReopen(loaded) && current()) return ordinary;
      if (!loaded || loaded.corrupted) return digest && !loaded ? reject("TICKET_NOT_FOUND") : denied;
      if (resident) {
        const job = loaded.workerDispatchJobs?.find(row => row.workerId === resident.workerId);
        if (!resident.createNonce || !job || digest !== undefined || !loaded.board.poolProtocol ||
            resident.rootCommanderId !== root.id || job.parentAgentId !== parent.id || resident.depth > maxDepth ||
            job.preallocatedAgentId !== agentId || job.createNonce !== resident.createNonce ||
            job.targetWorkspaceId !== workspaceId ||
            job.configDigest !== request.metadata?.[SWARM_LAUNCH_DIGEST_KEY] ||
            !request.cwd || !checkSwarmBriefPlan(loaded.board.brief, loaded.board).ok || !current()) return denied;
        if (job.provider !== request.provider) return reopening ? reject("WORKER_MODEL_CHANGED") : denied;
        if (!request.capabilities?.tools || request.capabilities.disabledTools.length) {
          return reopening ? reject("WORKER_TOOLS_CHANGED") : denied;
        }
        const binding = {
          workerId: resident.workerId, workerEpoch: job.workerEpoch, depth: resident.depth,
          roleKind: resident.depth === 2 ? "helper" as const : "worker" as const,
          task: { roleId: job.roleId, taskId: loaded.board.claims?.find(c => c.workerId === job.workerId)?.taskId },
        };
        if (request.reason === "create") {
          if (job.phase !== "creating" || !this.enabled() || loaded.board.status !== "active" ||
              loaded.poolPolicyGeneration !== computeSwarmPoolPolicyGeneration(this.options.getSettings().swarmMode)) return denied;
          const recordTools = swarmOpenReceipt(resident.createNonce, job, {
            ...request, cwd: request.cwd, capabilities: request.capabilities, labels: request.labels ?? {},
            metadata: request.metadata as SwarmWorkerOpenRequest["metadata"], background: false,
          });
          return recordTools ? { authorized: true, binding, recordTools, status: "active" } : denied;
        }
        // The host can still report a closed worker until this resume hook returns.
        const actual = await readAgentBounded(paseo, agentId, signal);
        if (!actual || actual.id !== agentId || actual.archivedAt || ("archived" in actual && actual.archived) ||
            String(actual.status) === "archived" || actual.background || actual.cwd !== request.cwd ||
            actual.workspaceId !== workspaceId || swarmServerId(paseo, agentId) !== serverId) return denied;
        if (actual.provider !== request.provider || (actual.model != null && actual.model !== job.model)) {
          return reopening ? reject("WORKER_MODEL_CHANGED") : denied;
        }
        const identity = resolveSessionIdentity(actual);
        if (identity.kind === "conflict" || (identity.parentAgentId && identity.parentAgentId !== parent.id) ||
            (identity.parentServerId && identity.parentServerId !== serverId) ||
            (request.parentAgentId && request.parentAgentId !== parent.id)) return denied;
        const member = {
          ...actual, id: agentId, status: "initializing" as const, parentAgentId: parent.id, workspaceId, cwd: request.cwd,
          provider: request.provider, model: actual.model ?? job.model,
          labels: request.labels ?? actual.labels, metadata: request.metadata ?? actual.metadata,
        };
        const chain = new Map<string, SwarmScopeAgentRecord>([
          [root.id, asAwake(root)], [parent.id, asAwake(parent)], [agentId, member],
        ]);
        if (!await verifySwarmRootAncestors(paseo, root, chain, serverId, signal, [parent.id, agentId])) return denied;
        const latest = this.store.getState(serverId, root.id) ?? loaded;
        if (current() && (ordinaryOnReopen(latest) || (reopening && !teamEnabled()))) return ordinary;
        if (!current() || latest.corrupted || latest.board.runId !== loaded.board.runId || latest.board.status === "completed" ||
            !checkSwarmBriefPlan(latest.board.brief, latest.board).ok || !teamEnabled()) return denied;
        const live = resolveSwarmWorkerBinding(latest, agentId, chain, maxDepth);
        if (!live) return denied;
        return { authorized: true, binding: { ...binding, task: { roleId: live.worker.roleId, taskId: live.claim?.taskId } },
          status: latest.board.status };
      }
      let manual: SwarmManualBindingRecord | undefined;
      if (digest) {
        const matches = loaded.reservations.filter(item => item.ticketDigest === digest);
        const [ticket] = matches;
        const task = loaded.board.tasks.find(item => item.taskId === ticket?.taskId);
        if (matches.length !== 1 || !task || ticket.autoDispatch ||
            ticket.parentAgentId !== parent.id || ticket.runId !== loaded.board.runId ||
            ticket.generation !== loaded.runGeneration || task.attempt !== (ticket.taskAttempt ?? 1)) {
          return reject("TICKET_NOT_FOUND");
        }
        const reason = manualOpenRejection(ticket, request, Math.max(this.now(), loaded.updatedAtMs));
        if (reason) return reject(reason);
        const preset = resolveEffectiveTeamConfig({ ...root, settings: this.options.getSettings(), homeDir: this.options.homeDir });
        manual = {
          serverId, rootCommanderId: root.id, agentId, workspaceId, provider: request.provider,
          parentAgentId: parent.id, presetId: preset.presetId, roleId: ticket.roleId,
          taskId: task.taskId, attempt: task.attempt, dispatchId: ticket.dispatchId, depth: ticket.depth,
          generation: ticket.generation, runId: ticket.runId, leadFlag: task.allowLeadSpawn,
        };
        const labels = canonicalSwarmLabels(manual, request);
        if (!labels) return denied;
        request = { ...request, labels };
      }
      const markers = parseSwarmAgentMarkers(request.labels, request.metadata);
      const { runId, dispatchId } = markers;
      if (!runId || !dispatchId || loaded.board.runId !== runId) return denied;
      const prior = loaded.reservations.find(item => item.dispatchId === dispatchId);
      if (!prior || (prior.ticketDigest ?? undefined) !== digest ||
          (prior.status !== "reserved" && prior.status !== "bound")) return denied;
      const resuming = prior.status === "bound" && prior.boundAgentId === agentId && request.reason !== "create";
      const sleepingParent = resuming && (root.status === "closed" || parent.status === "closed");
      if (!prior.autoDispatch && request.metadata?.[SWARM_LAUNCH_DIGEST_KEY] !== undefined) return denied;
      if (prior.autoDispatch) {
        const job = loaded.dispatchJobs?.find(item => item.dispatchId === dispatchId);
        if (!job || !currentSwarmDispatch(loaded, job) || job.preallocatedAgentId !== agentId ||
            !job.configDigest || job.configDigest !== request.metadata?.[SWARM_LAUNCH_DIGEST_KEY] || !prior.createNonce ||
            markers.createNonce !== prior.createNonce || job.targetWorkspaceId !== workspaceId ||
            job.parentAgentId !== parent.id || !request.cwd || request.provider !== job.provider) return denied;
        const context = await this.discover(paseo, { id: parent.id }, { signal, resumingParent: sleepingParent });
        if (!context.ok || context.rootCommanderId !== root.id || context.localServerId !== serverId) return denied;
        const prepared = await this.prepare(paseo, context, { signal });
        const launch = await this.launchContext(prepared, job.roleId, signal, job);
        if (!launch) return denied;
        const approval = await evaluateSwarmLaunchPolicy(paseo, {
          ...launch, serverId, rootCommanderId: root.id, callerAgentId: parent.id, callerWorkspaceId: prior.workspaceId,
          targetCwd: request.cwd, targetWorkspaceId: workspaceId, signal,
        }, sleepingParent ? "resume" : "launch");
        if (!approval.allowed || approval.configDigest !== job.configDigest) return denied;
        if (request.reason === "create" && prior.status === "reserved") {
          if (job.phase !== "creating" || !current() || !this.enabled() || loaded.board.status !== "active" ||
              this.now() >= prior.expiresAtMs || prior.consumedWorkspaceId !== workspaceId) return denied;
          const chain = new Map<string, SwarmScopeAgentRecord>(context.agentsById);
          chain.set(agentId, { ...request, id: agentId, parentAgentId: parent.id, status: "initializing" });
          // This provisional binding is only for the opening prompt. Registration
          // and the live policy check are required before publishing a member.
          const binding = resolveSwarmBinding({ ...loaded, reservations: loaded.reservations.map(ticket =>
            ticket === prior ? { ...ticket, status: "bound", boundAgentId: agentId } : ticket) }, agentId, chain, maxDepth);
          const recordTools = binding && swarmOpenReceipt(prior.createNonce, job);
          return binding && recordTools ? { authorized: true, binding, recordTools, status: "active" } : denied;
        }
        if (prior.status !== "bound" || !prior.openedWithSwarmTools) return denied;
        const actual = await boundedRead(() => paseo.agents.ref(agentId).refresh(), signal, 2000);
        // A Helper wakes the Root first, so by the Lead's open hook only the Lead can still look closed.
        const loadingLead = resuming && this.ancestorReloads.has(rootKey(serverId, agentId));
        if (!actual || actual.agent.id !== agentId || actual.agent.cwd !== request.cwd ||
            !verifySpawnedAgentAgainstPolicy(sleepingParent || loadingLead ? asAwake(actual.agent) : actual.agent, approval).ok) return denied;
      }
      // A consumed SDK ticket can cross its deadline while this hook is in flight.
      // Only a real, independently verified directory row may attest to that creation.
      const scan = prior.status === "reserved" && (!loaded.reconciled || prior.consumedAtMs != null) && this.enabled()
        ? await this.discover(paseo, root, { signal, workspaceId: root.workspaceId ?? undefined }) : null;
      if (scan && !scan.ok) return denied;
      const observed = scan?.liveAgentsById.get(agentId);
      const matches = observed?.dispatchId === dispatchId && observed.workspaceId === workspaceId;
      if (matches && observed.workspaceProvenanceVerified === false) return digest ? reject("TARGET_MISMATCH") : denied;
      const workspace = (matches && scan?.checkedWorktrees?.get(agentId)?.workspace) ||
        await readTargetWorkspace(paseo, workspaceId, prior, signal);
      const branchName = workspace?.branch ?? null;
      const member = {
        ...request, id: agentId, status: "initializing", parentAgentId: request.parentAgentId ?? parent.id,
      };
      const chain = new Map<string, SwarmScopeAgentRecord>(scan?.directory);
      chain.set(root.id, sleepingParent ? asAwake(root) : root);
      const parentBinding = loaded.manualBindings?.find(item => item.agentId === parent.id);
      const parentLabels = parentBinding && canonicalSwarmLabels(parentBinding, parent);
      const principal = parentLabels ? { ...parent, labels: parentLabels } : parent;
      chain.set(parent.id, sleepingParent ? asAwake(principal) : principal);
      chain.set(agentId, member);
      if (!await verifySwarmRootAncestors(paseo, root, chain, serverId, signal, [parent.id, agentId])) return denied;
      const prepared = scan ? await this.prepare(paseo, scan, { signal, workspaceId: root.workspaceId ?? undefined }) : null;
      return await this.withBindingLocks<SwarmOpenAuthorization>(
        paseo, loaded, prior, workspaceId, request.cwd, workspace, denied, async lease => {
        const state = await this.loadRun(serverId, root.id);
        if (!current() || !state || state.corrupted || !checkSwarmBriefPlan(state.board.brief, state.board).ok ||
            state.board.runId !== runId || state.board.status === "completed" ||
            !resolveEffectiveTeamConfig({ ...root, settings: this.options.getSettings(), homeDir: this.options.homeDir }).enabled) {
          return denied;
        }
        const ticket = state.reservations.find(item => item.dispatchId === dispatchId);
        if (!ticket || ticket.parentAgentId !== parent.id || (ticket.ticketDigest ?? undefined) !== digest ||
            ticket.createNonce !== prior.createNonce || ticket.autoDispatch !== prior.autoDispatch) {
          return digest ? reject("TICKET_NOT_FOUND") : denied;
        }
        if (digest) {
          const reason = manualOpenRejection(ticket, request, Math.max(this.now(), state.updatedAtMs));
          if (reason) return reject(reason);
        }
        if (ticket.status === "bound") {
          const binding = resolveSwarmBinding(state, agentId, chain, maxDepth);
          return binding ? { authorized: true, binding, status: state.board.status } : denied;
        }
        if (!this.enabled()) return denied;
        const key = rootKey(serverId, root.id);
        if (prepared && this.validateRoot(prepared, signal)) return denied;
        // Positive evidence for this ticket survives an independent sibling binding.
        if (scan && (scan.localServerId !== serverId || scan.rootCommanderId !== root.id ||
            (scan.scanSeq < (this.lastCommittedScanSeq.get(key) ?? 0) &&
              (!state.reconciled || !isDeepStrictEqual(ticket, prior) || this.closedSince(scan))))) return denied;
        if (!state.reconciled && !scan) return denied;
        const nowMs = Math.max(this.now(), state.updatedAtMs);
        if (!state.reconciled && prepared) {
          const view = this.latestDirectory(prepared.view);
          if (!view) return denied;
          prepared.view = { ...view };
        }
        const observed = prepared?.view.context ?? scan;
        const liveAgentsById = observed ? verifiedLiveAgents(state, observed) : new Map<string, SwarmLiveAgent>();
        const bound = stageOpenBinding(state, ticket, member, parent, branchName, nowMs, liveAgentsById);
        if (!bound) return denied;

        // On restart, reconcile the rest of the directory in the same commit.
        // The opening agent may not appear in agents.list until the hook returns.
        if (prepared) prepared.view.liveAgentsById = liveAgentsById;
        const ledger = !state.reconciled && prepared ? reconcileLedger(state, prepared.view, nowMs) : state.reservations;
        const reservations = ledger.map(item => item.dispatchId === dispatchId ? bound : item);
        const manualBindings = manual ? [...state.manualBindings ?? [], manual] : state.manualBindings;
        const binding = resolveSwarmBinding({ ...state, reservations, manualBindings }, agentId, chain, maxDepth);
        if (!binding) return denied;
        const evidence = indexSwarmBindingEvidence(liveAgentsById);
        const shouldCommit = () => current() && this.enabled() &&
          !resolveSwarmReservationDeadline(ticket, this.now(), evidence).expired &&
          (!prepared || exitsStillValid(state, prepared.view, reservations, nowMs));
        const commitDenied = () => digest && this.now() >= ticket.expiresAtMs ? reject("RESERVATION_EXPIRED") : denied;
        if (!shouldCommit()) return commitDenied();
        const rollbackScan = this.captureScanRollback(key, prepared?.view.workspaceId ?? root.workspaceId ?? null);
        if (prepared) this.pendingOpenViews.set(key, { view: prepared.view });
        try {
          const active = () => current() && this.enabled();
          const saved = await this.saveBinding(state, {
            ...(prepared && this.expiryAlerts(state, prepared.view, reservations, nowMs)),
            reservations, ...(manual && { manualBindings }), markReconciled: true, shouldCommit,
          }, lease, active, rollbackScan);
          if (!saved.ok && "committedOnDisk" in saved && saved.committedOnDisk) {
            console.warn("Swarm open rollback failed. Retained committed binding.", saved.code);
          }
          if (!saved.ok || !active()) return commitDenied();
          // The legacy SDK path also uses a nonce. Its binding was committed by
          // this hook, so confirm that exact binding after tool installation.
          const recordTools = ticket.createNonce && request.reason === "create" ? async () =>
            this.store.getState(serverId, root.id)?.reservations.some(item =>
              item.dispatchId === dispatchId && item.createNonce === ticket.createNonce &&
              item.status === "bound" && item.boundAgentId === agentId) === true : undefined;
          return { authorized: true, binding, status: "active", recordTools };
        } finally {
          this.pendingOpenViews.delete(key);
        }
      });
    } catch (error) {
      if (digest && error instanceof SwarmTargetMismatch) return reject("TARGET_MISMATCH");
      return denied;
    } finally {
      release();
    }
  }

  private registrationsFor(key: string) {
    let registered = this.registrations.get(key);
    if (!registered) {
      registered = new Map();
      this.registrations.set(key, registered);
    }
    return registered;
  }

  private observeRegistrations(state: SwarmRootRuntimeState, observed: { has(id: string): boolean }) {
    const registered = this.registrationsFor(rootKey(state.serverId, state.rootCommanderId));
    for (const ticket of state.reservations) {
      if (ticket.status === "bound" && ticket.boundAgentId && observed.has(ticket.boundAgentId) &&
          !registered.has(ticket.dispatchId)) registered.set(ticket.dispatchId, nextSwarmScanSeq());
    }
  }

  private async readInterruptedTurn(paseo: HostPaseoApi, serverId: string, id: string) {
    const ref = paseo.agents.ref(id);
    if (ref.address.serverId !== serverId) return false;
    const page = await boundedRead(() => ref.timeline.refetch({ direction: "tail", limit: 20 }), this.signal, 2_000);
    const agent = page.agent;
    if (ref.address.serverId !== serverId || page.agentId !== id || page.error || page.reset || page.gap ||
        page.staleCursor || page.hasNewer || agent?.id !== id) return null;
    if (agent.status !== "closed" || agent.archivedAt || agent.lastError || !("lastSettledTurnId" in agent)) return false;
    // The first interrupted turn has an explicit null settlement. Older hosts
    // omit this field, and untagged history is not proof of an interruption.
    const settled = agent.lastSettledTurnId;
    const turnId = page.entries.findLast(entry => !!entry.turnId)?.turnId;
    return !!turnId && (settled === null || typeof settled === "string" && !!settled) && turnId !== settled;
  }

  private async interruptedOwner(paseo: HostPaseoApi, state: SwarmRootRuntimeState, claim: SwarmClaim) {
    const { serverId, board: { runId } } = state;
    const { agentId, claimId } = claim;
    const key = rootKey(serverId, agentId);
    if (this.closedAgents.get(key)?.interrupted || this.turns.has(agentId)) return true;
    let probe = this.closedWorkerTurns.get(key);
    if (!probe || probe.runId !== runId || probe.claimId !== claimId) {
      probe = { runId, claimId, attempts: 0 };
      this.closedWorkerTurns.set(key, probe);
      if (this.closedWorkerTurns.size > MAX_CLOSED_AGENTS) {
        this.closedWorkerTurns.delete(this.closedWorkerTurns.keys().next().value!);
      }
    }
    // Share the in-flight read. Only a later scan retries an inconclusive result for the same claim.
    if (!probe.check) {
      if (probe.attempts >= MAX_INTERRUPTED_TURN_READS) return false;
      probe.attempts++;
      probe.check = this.readInterruptedTurn(paseo, serverId, agentId).catch(() => null);
    }
    const check = probe.check;
    const interrupted = await check;
    if (this.closedWorkerTurns.get(key) !== probe || this.disposed || probe.check !== check) return false;
    if (interrupted === null) delete probe.check;
    if (!interrupted) return false;
    const close = this.closedAgents.get(key);
    if (close) close.interrupted = true;
    return true;
  }

  private async checkClosedOwners(paseo: HostPaseoApi, context: LiveSwarmContext, state: SwarmRootRuntimeState) {
    if (!state.workerPool || !state.board.claims?.length || state.board.status !== "active") return context;
    const closed = state.board.claims.filter(claim =>
      isActiveSwarmClaim(claim) && context.directory.get(claim.agentId)?.status === "closed");
    if (!closed.length) return context;
    let directory: Map<string, SwarmHostAgentRecord> | undefined;
    const resumingOwners = new Set<string>();
    const bindingContext = context.root.status === "closed" ? sleepingDashboardContext(context) : context;
    await mapLaunchChecks(closed, async claim => {
      const { agentId } = claim;
      const row = context.directory.get(agentId)!;
      if (closedWorkerBinding(bindingContext, state, agentId, row)?.claim !== claim) return;
      // A paused turn retains its own reason. The exit record can stand alone.
      // Older snapshots may have only the closed cursor and watchdog event.
      const marked = state.deliveryState?.[claimDeliveryKey(state, claim)]?.pausedReason === "closed";
      const alert = currentSwarmExit(state, claim.claimId);
      const reported = alert ? swarmExitReported(state, alert) :
        marked && state.journal?.events.some(event => event.claimId === claim.claimId && event.kind === "watchdog_flagged" &&
          event.warningKind === "agent_exited_unsubmitted");
      if (!reported && !alert && !await this.interruptedOwner(paseo, state, claim)) return;
      // A runtime close observed by this plugin is definitive. At startup
      // Paseo also lists interrupted owners as closed while queuing resumes.
      if (!reported && !this.closedAgents.has(rootKey(state.serverId, agentId)) && !this.turns.has(agentId) &&
          this.now() < this.startupResumeDeadline) {
        resumingOwners.add(agentId);
        return;
      }
      directory ??= new Map(context.directory);
      directory.set(agentId, { ...row, interrupted: true });
    });
    return directory || resumingOwners.size ? { ...context, directory: directory ?? context.directory,
      ...(resumingOwners.size && { resumingOwners, resumeDeadlineMs: this.startupResumeDeadline }) } : context;
  }

  // A directory scan can recover a consumed SDK ticket without an open callback.
  // Recheck existing bindings too, as host workspace aliases can move across restarts.
  private async verifyRecoveryDirectory(
    paseo: HostPaseoApi, context: LiveSwarmContext, signal: AbortSignal, proofOnly = false,
  ): Promise<DiscoveredRoot> {
    const { liveAgentsById, localServerId, rootCommanderId } = context;
    if (!liveAgentsById.size && ![...context.directory.values()].some(row =>
      row.status === "closed" && parseSwarmWorkerMarkers(row.labels, row.metadata)?.rootCommanderId === rootCommanderId)) return context;
    const readOnly = proofOnly || context.root.status === "closed";
    const state = await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: readOnly || !this.enabled() });
    if (!state || state.corrupted) return context;
    if (!proofOnly) context = await this.checkClosedOwners(paseo, context, state);
    if (!readOnly) this.observeRegistrations(state, liveAgentsById);
    const protectedTrees = !!state.board.returnedWorktrees?.length;
    const live = new Map(liveAgentsById);
    const checkedWorktrees = new Map<string, { checked: Set<string>; workspace: Awaited<ReturnType<typeof readTargetWorkspace>> }>();
    const tickets = new Map(state.reservations.map(ticket => [ticket.dispatchId, ticket]));
    for (const [id, agent] of live) {
      const ticket = agent.dispatchId && tickets.get(agent.dispatchId);
      if (!ticket || !agent.workspaceId) continue;
      const recovering = ticket.status === "reserved" && ticket.createNonce && agent.createNonce === ticket.createNonce &&
        agent.workspaceId === ticket.consumedWorkspaceId;
      if (!recovering && !(ticket.status === "bound" && ticket.boundAgentId === id)) continue;
      try {
        if (!protectedTrees && !ticket.targetBranchName) continue;
        const workspace = await readTargetWorkspace(paseo, agent.workspaceId, ticket, signal);
        const cwd = context.agentsById.get(id)?.snapshot.cwd;
        const checked = await this.checkReturnedWorktrees(paseo, state, agent.workspaceId, cwd, workspace);
        checkedWorktrees.set(id, { checked, workspace });
        live.set(id, { ...agent, branchName: workspace?.branch ?? null, workspaceProvenanceVerified: true });
      } catch (error) {
        if (signal.aborted) throw error;
        // A missing or foreign worktree invalidates this candidate only.
        live.set(id, { ...agent, branchName: null, workspaceProvenanceVerified: false });
      }
    }
    return { ...context, liveAgentsById: live, checkedWorktrees };
  }

  private async discover(paseo: HostPaseoApi, caller: SwarmCaller, options: DiscoveryOptions) {
    if (!this.isReady()) return fail("SWARM_INACTIVE");
    const settings = this.options.getSettings();
    if (!settings.enabled) return fail("TEAM_DISABLED");
    if (caller.background || caller.archivedAt) return fail("FORBIDDEN_ROLE");
    const getOpenSeq = this.options.getOpenSeq;
    const initialCaller = getOpenSeq?.(caller.id);
    const hintedRoot = readLabelValue(caller.labels, SWARM_ROOT_LABEL) ?? caller.metadata?.[SWARM_ROOT_LABEL] ?? caller.parentAgentId;
    const initialRoot = typeof hintedRoot === "string" ? getOpenSeq?.(hintedRoot) : undefined;
    let rootOpenSeq: number | undefined;
    const teamSyncFingerprint = computeTeamSyncFingerprint(settings);
    const readStartSeq = this.beginAgentTitleRead();
    const sleeping = options.resumingParent ? new Set<string>() : options.sleeping;
    const context = await resolveLiveSwarmContext(paseo, {
      actorAgentId: caller.id, settings, homeDir: this.options.homeDir, nowMs: this.now(), getOpenSeq,
      isScanClosed: (serverId, ids, seq) => this.hasCloseAfter(serverId, ids, seq),
      signal: options.signal ?? this.signal,
      scanResult: options.scanResult, reportRefreshFailures: true, allowClosedRootRead: options.allowClosedRootRead,
      inspectSleepingAncestors: !!sleeping,
      normalizeBindings: async (serverId, rootId, directory) => {
        rootOpenSeq = rootId === caller.id ? initialCaller : rootId === hintedRoot ? initialRoot : getOpenSeq?.(rootId);
        // Keep closed parents in the hierarchy for descendant occupancy, without
        // allowing a lagging list row to restore a member or a queued turn.
        for (const [id, row] of directory) {
          // Keep the original scoped membership until closedSince checks an explicit scan.
          if (options.scanResult?.ok &&
              (this.closedAgents.get(rootKey(serverId, id))?.scanSeq ?? 0) > options.scanResult.scanSeq) continue;
          if (id !== rootId && this.isClosed(serverId, id)) {
            const interrupted = this.closedAgents.get(rootKey(serverId, id))?.interrupted;
            directory.set(id, { ...row, status: "closed", nextTurnPending: false, interrupted });
          }
        }
        if (sleeping && (options.resumingParent || rootId !== caller.id)) {
          // The binding checks apply to a sleeping parent as they will once it is loaded.
          const parentId = options.resumingParent ? caller.id : directory.get(caller.id)?.parentAgentId;
          for (const id of new Set([rootId, parentId])) {
            const row = id ? directory.get(id) : undefined;
            if (!row || (row.status !== "closed" && !this.isClosed(serverId, row.id))) continue;
            sleeping.add(row.id);
            directory.set(row.id, asAwake(row));
          }
        }
        if (![...directory.values()].some(agent => readSwarmTicket(agent))) return;
        const state = await this.store.ensureLoaded(serverId, rootId, {
          readOnly: !!sleeping?.size || directory.get(rootId)?.status === "closed" || !this.enabled(),
        });
        if (state) applyManualBindings(state, directory);
      },
    });
    if (!context.ok) {
      switch (context.code) {
        case "team-disabled": return fail("TEAM_DISABLED");
        case "depth-overflow": return fail("DEPTH_EXCEEDED");
        case "aborted": return fail("ABORTED");
        case "scan-overlap": return fail("VERSION_CONFLICT");
        case "agent-list-unavailable": case "scan-truncated": case "server-id-unavailable": return fail("HOST_UNAVAILABLE");
        default: return fail("FORBIDDEN_ROLE");
      }
    }
    const proofOnly = !!sleeping?.size;
    if (options.tracking && !proofOnly) options.tracking.context = context;
    if (options.scanResult && (this.closedSince(context) ||
        (context.scanSeq < this.evictedCloseSeq && !await this.verifyScanAgents(paseo, context, options.signal)))) {
      return fail("VERSION_CONFLICT");
    }
    const rootMarkers = parseSwarmAgentMarkers(context.root.labels, context.root.metadata);
    if (rootMarkers.runId || rootMarkers.dispatchId ||
        (caller.parentAgentId && caller.parentAgentId !== context.agentsById.get(caller.id)?.parentAgentId) ||
        (caller.parentServerId && caller.parentServerId !== context.localServerId) ||
        (options.workspaceId && options.workspaceId !== context.root.workspaceId)) return fail("FORBIDDEN_ROLE");
    try {
      const verified = await this.verifyRecoveryDirectory(paseo, context, options.signal ?? this.signal, proofOnly);
      if (swarmServerId(paseo, context.rootCommanderId) !== context.localServerId) return fail("HOST_UNAVAILABLE");
      // Workspace RPCs stage their titles until after the final Commander check.
      if (options.workspaceId === undefined && !proofOnly) {
        for (const agent of context.directory.values()) {
          if (!agent.background && (!agent.parentServerId || agent.parentServerId === context.localServerId)) {
            this.commitAgentTitleRead(paseo, context.localServerId, agent.id, readStartSeq, agent.title ?? null);
          }
        }
      }
      return { ...verified, teamSyncFingerprint, openSeqs: getOpenSeq ? { root: rootOpenSeq, caller: initialCaller } : undefined };
    } catch {
      return fail(options.signal?.aborted ? "ABORTED" : "HOST_UNAVAILABLE");
    }
  }

  private async isCurrentCommander(paseo: HostPaseoApi, context: DiscoveredRoot, options: SwarmRootReadOptions) {
    return this.verifyWorkspaceCommander(paseo, context.localServerId, context.rootCommanderId,
      options.workspaceId ?? context.root.workspaceId ?? null, options.signal,
      options.allowClosedRootRead && context.root.status === "closed");
  }

  async verifyWorkspaceCommander(
    paseo: HostPaseoApi, localServerId: string, rootCommanderId: string, workspaceId: string | null,
    signal: AbortSignal = this.signal, allowClosedRootRead = false,
  ) {
    // Listing, catalog reads and title lookups can overlap a Root migration, archive or policy change.
    let refreshed;
    try {
      refreshed = await boundedRead(() => paseo.agents.ref(rootCommanderId).refresh(), signal, 1000);
    } catch {
      // A host-initiated AbortError says nothing about the Commander's authority.
      return signal.aborted ? false : null;
    }
    const agent = refreshed?.agent;
    if (!this.isReady()) return null;
    if (signal.aborted || !agent || agent.id !== rootCommanderId || agent.archivedAt || ("archived" in agent && agent.archived) ||
        (agent.status === "closed" && !allowClosedRootRead) || (agent.workspaceId ?? null) !== workspaceId) return false;
    const currentServerId = swarmServerId(paseo, agent.id);
    if (!currentServerId) return null;
    return currentServerId === localServerId && resolveSessionIdentity(agent).isCommander &&
      resolveEffectiveTeamConfig({ ...agent, settings: this.options.getSettings(), homeDir: this.options.homeDir }).enabled;
  }

  private resolveMemberLimits(
    { root, team, swarm }: Pick<LiveSwarmContext, "root" | "team" | "swarm">, catalog: ProviderCatalogReadResult,
  ) {
    // A missing provider/model pair outlives refresh throttling. Other slots and new model
    // configurations use their own keys, even for roles sharing the same directory.
    const directory = normalizeDirectoryPath(root.cwd ?? this.options.homeDir, this.options.homeDir);
    const missing = this.missingModelsByDirectory.get(directory) ?? new Set<string>();
    // A model can return while no role in the current preset references it.
    if (catalog.fresh) {
      for (const key of missing) {
        const [provider, model] = JSON.parse(key) as [string, string];
        if (catalog.providers.some(entry => entry.enabled && entry.status === "ready" &&
            entry.provider.trim().toLowerCase() === provider &&
            findSelectableModel(entry.models, model))) missing.delete(key);
      }
    }
    const { resolved } = resolvePresetMembers(team.preset, catalog.providers, root.provider, swarm, {
      catalogFresh: catalog.fresh, knownMissingModels: missing,
      onModelChecked(key, available) {
        if (available) missing.delete(key);
        else missing.add(key);
      },
    });
    if (missing.size) this.missingModelsByDirectory.set(directory, missing);
    else this.missingModelsByDirectory.delete(directory);
    return memberLimits(resolved, swarm, catalog);
  }

  private refreshMissingModels(paseo: HostPaseoApi, cwd: string) {
    const key = normalizeDirectoryPath(cwd, this.options.homeDir);
    const now = this.now();
    for (const [directory, entry] of this.modelRefreshes) {
      if (!entry.pending && entry.retryAtMs <= now) this.modelRefreshes.delete(directory);
    }
    const recent = this.modelRefreshes.get(key);
    if (recent) return recent;
    const cache = this.options.catalogCache;
    const controller = new AbortController();
    const pending = boundedRead(async () => {
      const refresh = cache?.refreshDetailed?.bind(cache);
      if (!refresh) return;
      // Reserve part of the two-second budget for the new epoch even if providers.refresh hangs.
      const deadline = performance.now() + 2_000;
      const snapshot = await boundedRead(() => refresh(paseo, {
        cwd, forceRefresh: true, modelRecovery: controller.signal,
      }), this.signal, 1_500).catch(() => undefined);
      if (snapshot?.fresh && snapshot.providers.length) return snapshot;
      controller.abort();
      const timeoutMs = Math.ceil(deadline - performance.now());
      if (this.signal.aborted || timeoutMs <= 0) return;
      const current = await readToolCatalog(cache, paseo, cwd, { timeoutMs });
      if (current.fresh && current.providers.length) return current;
    }, this.signal, 2_000).catch(() => undefined).finally(() => {
      controller.abort();
      const entry = this.modelRefreshes.get(key);
      if (entry) entry.pending = undefined;
    });
    const entry = { retryAtMs: now + 60_000, pending };
    this.modelRefreshes.set(key, entry);
    return entry;
  }

  private async prepare(
    paseo: HostPaseoApi, context: DiscoveredRoot, options: SwarmRootReadOptions, roles?: ReadonlySet<string>,
  ): Promise<PreparedRoot> {
    const { root } = context;
    const fingerprint = context.teamSyncFingerprint ?? computeTeamSyncFingerprint(this.options.getSettings());
    let catalog: ProviderCatalogReadResult = await boundedRead(() => readToolCatalog(
      this.options.catalogCache, paseo, root.cwd ?? this.options.homeDir, { timeoutMs: 6500 },
    ), options.signal ?? this.signal, 6500).catch(() => ({ providers: [], fresh: false }));
    let prepared = roles && this.prepareView(paseo, context, catalog, options.pendingWakeupAgentIds);
    if (roles && prepared && !options.signal?.aborted && missingConfiguredModels(prepared.members, roles).length) {
      const refreshed = await this.refreshMissingModels(paseo, root.cwd ?? this.options.homeDir).pending;
      if (refreshed?.fresh || catalog.unchanged === false) {
        // Failure during an epoch change leaves evidence of the missing model, never dispatch authority.
        catalog = refreshed?.fresh ? refreshed : { providers: catalog.providers, fresh: false };
        prepared = undefined;
      }
    }
    const current = await this.isCurrentCommander(paseo, context, options);
    prepared ??= this.prepareView(paseo, context, catalog, options.pendingWakeupAgentIds);
    return {
      context, catalog, current, workspaceId: options.workspaceId, ...generation(context, catalog, fingerprint),
      ...prepared, missingModels: roles && missingConfiguredModels(prepared.members, roles),
    };
  }

  private prepareView(
    paseo: HostPaseoApi, context: LiveSwarmContext, read?: ProviderCatalogReadResult, pendingWakeups?: ReadonlySet<string>,
  ): Pick<PreparedRoot, "members" | "view"> {
    const { root, tree, localServerId, rootCommanderId } = context;
    const previous = this.views.get(rootKey(localServerId, rootCommanderId));
    // Creation already has a directory scan. Reuse only a same-directory catalog
    // and its live freshness check, without starting another host read.
    const cached = previous && previous.root.cwd === root.cwd ? previous.catalog : undefined;
    const catalog = read ?? cached ?? { providers: [], fresh: false };
    const { members, limits } = this.resolveMemberLimits(context, catalog);
    const pendingWakeupAgentIds = new Set([
      ...pendingWakeups ?? [],
      ...this.bells.get(localServerId)?.getPendingWakeupAgentIds(rootCommanderId) ?? [],
      ...this.options.getPendingWakeupAgentIds?.(localServerId, rootCommanderId) ?? [],
    ]);
    for (const agent of context.agentsById.values()) {
      if (agent.id !== rootCommanderId && agent.status === "idle" && agent.nextTurnPending) pendingWakeupAgentIds.add(agent.id);
    }
    for (const id of pendingWakeupAgentIds) {
      if (this.isClosed(localServerId, id)) pendingWakeupAgentIds.delete(id);
    }
    const nowMs = this.now();
    const lastActivity = new Map(previous?.watchdogAgents.map(agent => [agent.agentId, agent.updatedAtMs]));
    const watchdogAgents = [...context.agentsById.values()].map(agent => ({
      agentId: agent.id, status: agent.status,
      updatedAtMs: Math.max(lastActivity.get(agent.id) ?? 0, Date.parse(agent.updatedAt ?? "") || 0) || nowMs,
      pendingPermissionsCount: Math.max(agent.pendingPermissionsCount, this.permissions.count(localServerId, agent.id)),
      waitingOn: agent.waitingOn, pendingWakeup: pendingWakeupAgentIds.has(agent.id),
    }));
    return {
      members,
      view: {
        context, paseo, localServerId, rootCommanderId, root, catalog, workspaceId: root.workspaceId ?? null,
        scanSeq: context.scanSeq, registeredAt: this.registrationsFor(rootKey(localServerId, rootCommanderId)),
        ...limits,
        agents: toSwarmCapacityAgents(tree).filter(agent => !this.isClosed(localServerId, agent.agentId)),
        pendingWakeupAgentIds, watchdogAgents, liveAgentsById: new Map(),
        depthOverflowAgentIds: tree.depthOverflowAgentIds,
      },
    };
  }

  private watchdogState(key: string) {
    const [serverId, rootCommanderId] = JSON.parse(key);
    return this.store.getState(serverId, rootCommanderId);
  }

  private hasDrainingDeadlines(state: SwarmRootRuntimeState) {
    return this.dispatchDeadlines(state).length > 0 || this.drainingDeadlines(state).length > 0;
  }

  private drainingDeadlines(state: SwarmRootRuntimeState) {
    const deadlines: number[] = [];
    const busy = this.bells.get(state.serverId)?.busyDeadline(state.rootCommanderId);
    if (busy !== undefined) deadlines.push(busy);
    for (const alert of state.parentAlerts ?? []) {
      if (needsDrainingProbe(alert)) deadlines.push(alert.nextRetryAtMs ?? 0);
    }
    const initial = new Set(state.dispatchJobs?.map(job => job.initialMessageId));
    for (const cursor of Object.values(state.deliveryState ?? {})) {
      if (cursor.inFlightMessageId && !initial.has(cursor.inFlightMessageId)) deadlines.push(cursor.nextRetryAtMs ?? 0);
    }
    return deadlines;
  }

  private dispatchDeadlines(state: SwarmRootRuntimeState) {
    const deadlines: number[] = [];
    for (const job of state.dispatchJobs ?? []) {
      const current = currentSwarmDispatch(state, job);
      if (!current) continue;
      if (state.board.status === "draining" && !state.reconciled &&
          !["queued", "started", "cancelled", "failed", "manual"].includes(job.phase)) {
        deadlines.push(0);
        continue;
      }
      const deadline = swarmDispatchRecoveryDeadline(state, job, current.ticket);
      if (deadline != null) deadlines.push(deadline);
    }
    return deadlines;
  }

  private async evaluateStall(state: SwarmRootRuntimeState, view: RootView, nowMs: number) {
    view.stallDeadlineMs = null;
    const canRemind = () => this.enabled() &&
      resolveSwarmModeState(this.options.getSettings().swarmMode, this.now()).peerWakeEnabled;
    if (!canRemind() && (!state.workerPool || !this.enabled())) return;
    const { serverId, rootCommanderId, board } = state;
    const directory = routingContext(view.context, state);
    const bell = this.bells.get(serverId);
    const busyCapacity = () => state.workerPool && measureSwarmBusyCapacity(capacityInput(view, state, nowMs)).capacity;
    const exitingOwners = new Set(view.context.resumingOwners);
    for (const claim of board.claims ?? []) {
      if (isActiveSwarmClaim(claim) && currentSwarmExit(state, claim.claimId)) exitingOwners.add(claim.agentId);
    }
    const input = {
      ...state, swarmActive: this.enabled(), nowMs, pendingWakeupAgentIds: view.pendingWakeupAgentIds,
      exitingOwners,
      activeTurnAgentIds: bell?.getActiveTurnAgentIds(rootCommanderId) ?? new Set<string>(),
      desktopLockAgentIds: this.options.getDesktopProtectedAgentIds?.(),
    };
    // Cached waits rule out idle seats. Background commands can end between
    // turns, so check their current state with inspectAgent when Stall is due.
    const forecast = evaluateSwarmStall({
      ...input, busyCapacity: busyCapacity(), pendingWakeupAgentIds: new Set(),
      members: directory.members.map(member => {
        const live = member.workerId && !member.claimId ? view.context.agentsById.get(member.agentId) : undefined;
        return { ...member, status: "idle", waitingOn: live?.waitingOn, queue: { held: false, items: [] } };
      }),
    });
    if (forecast.triggerScheduler) {
      this.scheduler(view.paseo, serverId).markDirty(rootKey(serverId, rootCommanderId));
      view.stallDeadlineMs = forecast.nextDeadlineMs;
      return;
    }
    if (!forecast.actor && !forecast.uiOnly) {
      view.stallDeadlineMs = forecast.nextDeadlineMs;
      return;
    }
    const cachedWakeups = new Set(this.options.getPendingWakeupAgentIds?.(serverId, rootCommanderId));
    const inspected = await Promise.all(directory.members.map(async member => {
      const host = await this.inspectAgent(view.paseo, serverId, member.agentId).catch(() => null);
      if (!host || host.archivedAt || host.background || !Array.isArray(host.queue?.items) ||
          typeof host.queue.held !== "boolean") return null;
      return { ...member, ...host };
    }));
    const members = inspected.filter(member => member !== null);
    const pending = () => new Set([
      ...bell?.getPendingWakeupAgentIds(rootCommanderId) ?? [],
      // Fresh host rows supersede old nextTurnPending observations. Retain
      // confirmations that arrived while those rows were being refreshed.
      ...[...this.options.getPendingWakeupAgentIds?.(serverId, rootCommanderId) ?? []].filter(id => !cachedWakeups.has(id)),
      ...members.filter(member => member.nextTurnPending).map(member => member.agentId),
    ].filter(id => !this.isClosed(serverId, id)));
    view.pendingWakeupAgentIds = pending();
    const fresh = {
      ...input, members, busyCapacity: busyCapacity(), refreshFailed: members.length !== inspected.length ||
        state.reservations.some(ticket => ticket.status === "bound" && ticket.runId === board.runId &&
          !members.some(member => member.agentId === ticket.boundAgentId)),
      activeTurnAgentIds: bell?.getActiveTurnAgentIds(rootCommanderId) ?? new Set<string>(),
      pendingWakeupAgentIds: view.pendingWakeupAgentIds, desktopLockAgentIds: this.options.getDesktopProtectedAgentIds?.(),
    };
    const { actor, stallState, nextDeadlineMs, uiOnly, triggerScheduler } = evaluateSwarmStall(fresh);
    view.stallDeadlineMs = nextDeadlineMs;
    if (!this.enabled() || this.views.get(rootKey(serverId, rootCommanderId)) !== view) return;
    if (triggerScheduler) {
      this.scheduler(view.paseo, serverId).markDirty(rootKey(serverId, rootCommanderId));
      return;
    }
    if (!canRemind()) return;
    if (uiOnly) {
      await this.store.saveState(state, { stallState, shouldCommit: canRemind, context: { explicitEvents: [{
        kind: "peer_wake", deliveryStatus: "suppressed", wakeReason: "stall", summary: "NO_SAFE_ACTOR",
      }] } });
      return;
    }
    if (!actor) return;
    const recipient = members.find(member => member.agentId === actor.agentId);
    if (!recipient || !deliveryReady(state, recipient)) return;
    const seq = readSwarmJournal(state).seq + 1;
    const task = board.tasks.find(task => task.taskId === actor.taskId);
    const deliveryKey = swarmMemberDeliveryKey(recipient);
    const source = { actorAgentId: rootCommanderId, actorRoleId: "commander" };
    const target = task ? { taskId: task.taskId, attempt: task.attempt } : {};
    const saved = await this.store.saveState(state, {
      stallState,
      pendingNotifications: [...state.pendingNotifications ?? [], {
        deliveryKey, actorAgentId: rootCommanderId, ...target, wakeReason: "stall" as const, peerWakeRequired: true, fromSeq: seq, throughSeq: seq,
      }],
      context: { explicitEvents: [{ kind: "peer_wake", ...source, ...target, targetAgentId: actor.agentId,
        targetRoleId: recipient.roleId, wakeReason: "stall", deliveryStatus: "deferred",
        fromSeq: seq, throughSeq: seq, count: 1, summary: actor.reason }] },
      shouldCommit: () => {
        const active = bell?.getActiveTurnAgentIds(rootCommanderId);
        const protectedIds = this.options.getDesktopProtectedAgentIds?.();
        const waiting = pending();
        return canRemind() && members.every(member => !active?.has(member.agentId) &&
          !waiting.has(member.agentId) && !protectedIds?.has(member.agentId));
      },
    });
    if (saved.ok) await this.doorbell(view.paseo, serverId).ring(rootCommanderId, actor.agentId, { deliveryKey });
  }

  private async refreshHeldQueues(state: SwarmRootRuntimeState, view: RootView) {
    const heldAgentIds = new Set<string>();
    const owners = new Set(state.board.tasks.filter(activeTask).map(task => task.ownerAgentId));
    const local = view.liveAgentsById;
    await Promise.all([...owners].map(async id => {
      if (!id || !local.has(id) || this.isClosed(state.serverId, id)) return;
      const ref = view.paseo.agents.ref(id);
      if (ref.address.serverId !== state.serverId) return;
      const queue = await withSwarmReceiptProbe(state.serverId, () => ref.queue.list({ timeout: 2000 }),
        this.signal, 2000).catch(() => null);
      if (queue?.held === true && ref.address.serverId === state.serverId && !this.isClosed(state.serverId, id)) {
        heldAgentIds.add(id);
      }
    }));
    view.heldAgentIds = heldAgentIds;
    view.heldDeadlineMs = heldAgentIds.size ? this.now() + SWARM_DOORBELL_LIMITS.minRecipientIntervalMs : undefined;
  }

  private evaluate(state: SwarmRootRuntimeState, view: RootView, nowMs: number) {
    // The first board call may itself require approval. Project the binding
    // only for Watchdog so the real task stays pending until the child claims it.
    const reservations = state.reservations.filter(item => item.generation === state.runGeneration);
    const waiting = new Set(view.watchdogAgents.filter(item => item.pendingPermissionsCount).map(item => item.agentId));
    const preClaim = new Map(reservations.filter(item => item.status === "bound" && item.deliveryOwner === "doorbell" &&
      item.runId === state.board.runId && item.boundAgentId && waiting.has(item.boundAgentId)).map(item => [item.taskId, item]));
    const tasks = preClaim.size ? state.board.tasks.map(task => {
      const ticket = preClaim.get(task.taskId);
      return ticket && task.status === "pending" && !task.ownerAgentId && task.attempt === (ticket.taskAttempt ?? 1)
        ? { ...task, ownerAgentId: ticket.boundAgentId } : task;
    }) : state.board.tasks;
    const capacity = computeSwarmAuthoritativeCapacity(capacityInput(view, state, nowMs));
    // Permission requests remain actionable while the run drains. Only those
    // owners participate in this projection, without any new dispatch deadlines.
    if (state.board.status === "draining" && waiting.size && !state.corrupted) {
      const permissions = evaluateSwarmWatchdog({
        claims: state.board.claims, fileClaims: state.board.fileClaims, workerPool: state.workerPool,
        nowMs, agents: view.watchdogAgents, reservations: [], capacity: { ...capacity, overSubscribedBy: 0 },
        tasks: tasks.filter(task => task.ownerAgentId && waiting.has(task.ownerAgentId)),
      });
      return { ...permissions, bottleneckReason: "draining" as const, recommendedAction: "none" as const, nextDeadlineMs: null };
    }
    const { members } = routingContext(view.context, state);
    const owners = members.filter(member => member.claimId && !view.context.agentsById.has(member.agentId))
      .map(member => member.agentId);
    for (const { status, boundAgentId } of reservations) {
      if (status === "bound" && boundAgentId && helperTasks(view.context, state, boundAgentId).length) owners.push(boundAgentId);
    }
    const agents = view.watchdogAgents.concat(owners.map(agentId => ({ agentId, status: "idle", updatedAtMs: nowMs })));
    const pausedAgentIds = members
      .filter(member => state.deliveryState?.[swarmMemberDeliveryKey(member)]?.pausedReason).map(member => member.agentId);
    if (view.context.resumingOwners) pausedAgentIds.push(...view.context.resumingOwners);
    return evaluateSwarmWatchdog({
      claims: state.board.claims, fileClaims: state.board.fileClaims, workerPool: state.workerPool,
      nowMs, tasks, agents, liveAgentsById: view.liveAgentsById, reservations,
      capacity, pausedAgentIds, heldAgentIds: view.heldAgentIds, completed: state.board.status === "completed",
      desktopLockAgentIds: this.options.getDesktopProtectedAgentIds?.(), depthOverflowAgentIds: view.depthOverflowAgentIds,
      snapshotCorrupt: state.corrupted, draining: state.board.status === "draining", providerScopeLimited: view.providerScopeLimited,
    });
  }

  private async reconcileDeadline(
    key: string, paseo: HostPaseoApi, expected: SwarmRootRuntimeState, workspaceId?: string | null,
  ) {
    const { serverId: localServerId, rootCommanderId } = expected;
    const options = { workspaceId: workspaceId ?? undefined, signal: this.signal };
    const context = await this.discover(paseo, { id: rootCommanderId }, options);
    if (!context.ok || context.localServerId !== localServerId || context.rootCommanderId !== rootCommanderId ||
        !await this.isCurrentCommander(paseo, context, options)) throw new Error("HOST_UNAVAILABLE");
    await this.store.withRootLock(localServerId, rootCommanderId, async () => {
      if (!this.enabled() || this.store.getState(localServerId, rootCommanderId) !== expected ||
          context.scanSeq < (this.lastCommittedScanSeq.get(key) ?? 0)) throw new Error("VERSION_CONFLICT");
      const view = this.latestDirectory(this.prepareView(paseo, context).view);
      if (!view) throw new Error("VERSION_CONFLICT");
      view.liveAgentsById = verifiedLiveAgents(expected, view.context);
      const saved = await this.reconcileLocked(expected, view);
      if (!saved.ok) throw new Error(saved.code);
      this.publishView(key, view);
    });
    const state = this.store.getState(localServerId, rootCommanderId);
    if (state?.board.runId === expected.board.runId && hasUnsettledParentAlerts(state)) {
      await ringParentAlerts(this.doorbell(paseo, localServerId), state);
    }
  }

  // Owners may have left while the run drained. Read the host before their work
  // continues, and give up with the drain's own limit if it stays unreachable.
  private async reconcileResumed(key: string, state: SwarmRootRuntimeState, paseo: HostPaseoApi | undefined, elapsedMs: number) {
    try {
      if (!paseo) throw new Error("HOST_UNAVAILABLE");
      await this.reconcileDeadline(key, paseo, state);
    } catch (error) {
      // A sleeping commander reconciles its run when it opens again.
      const asleep = paseo && sleepingCommander(await readAgentBounded(paseo, state.rootCommanderId, this.signal));
      if (!asleep && elapsedMs < AUTO_RESUME_MS) throw new SwarmWatchdogRetry(error instanceof Error ? error.message : undefined);
      this.resumedRoots.delete(key);
      return false;
    }
    this.resumedRoots.delete(key);
    return true;
  }

  private expiryAlerts(state: SwarmRootRuntimeState, view: RootView, ledger: SwarmReservationLedger, nowMs: number) {
    const alerts: SwarmRuntimePrivateState = {};
    const peerWakeEnabled = notificationPolicy(state.board, resolveSwarmModeState(this.options.getSettings().swarmMode, nowMs));
    for (const [index, ticket] of state.reservations.entries()) {
      if (ledger[index]?.status !== "expired" || ticket.status === "expired") continue;
      if (ticket.status === "bound" && ticket.boundAgentId) {
        stageEndedAlerts(state, view.context, ticket.boundAgentId, alerts, peerWakeEnabled, nowMs);
      } else if (ticket.status === "reserved" && (ticket.deliveryOwner === "doorbell" || peerWakeEnabled)) {
        stageSwarmParentAlert(state, alerts, {
          ticket, kind: "reservation_timeout", peerWakeRequired: ticket.deliveryOwner === "native",
        }, nowMs);
      }
    }
    return alerts;
  }

  // Plan-driven resume must stage cursor recovery and exit alerts in the same draft as the new work.
  private reconciliationPatch(state: SwarmRootRuntimeState, view: RootView, ledger: SwarmReservationLedger, nowMs: number) {
    const patch = this.expiryAlerts(state, view, ledger, nowMs);
    const peerWakeEnabled = notificationPolicy(state.board, resolveSwarmModeState(this.options.getSettings().swarmMode, nowMs));
    // A close seen by this plugin can still belong to a shutdown.
    recoverWorkerExits(view.context, state, patch, peerWakeEnabled, nowMs, agentId =>
      this.now() >= this.startupResumeDeadline && !this.closedAgents.has(rootKey(state.serverId, agentId)));
    return patch;
  }

  private async reconcileLocked(state: SwarmRootRuntimeState, view: RootView, signal?: AbortSignal): Promise<SwarmStoreResult> {
    if (state.corrupted) return { ok: true, state };
    // Recover the same automatic scale fence as stageWorkerFailure. A new plan
    // or explicit retry advances the board revision.
    if (!state.reconciled && state.workerPool && state.board.status === "active") {
      const { serverId, rootCommanderId, board, workerPool } = state;
      for (const alert of state.parentAlerts ?? []) {
        if (alert.kind !== "dispatch_failed" || alert.progressEpoch !== board.revision) continue;
        const job = state.workerDispatchJobs?.find(item => item.workerId === alert.dispatchId);
        if (job?.phase !== "failed" || !job.errorCode || !deterministicDispatchErrors.has(job.errorCode)) continue;
        this.scheduler(view.paseo, serverId).recordScaleFailure(rootKey(serverId, rootCommanderId),
          { board, workerPool, authorizationVersion: this.authorizationVersion(state) }, job.roleId, job.errorCode);
      }
    }
    const nowMs = Math.max(this.now(), state.updatedAtMs);
    const ledger = reconcileLedger(state, view, nowMs);
    const previous = state.reservations;
    const patch = this.reconciliationPatch(state, view, ledger, nowMs);
    if (Object.keys(patch).length || ledger.some((ticket, index) => ticket !== previous[index])) {
      return this.store.saveState(state, {
        ...patch, reservations: ledger, markReconciled: true, shouldCommit: () =>
          !signal?.aborted && !this.closedSince(view.context) && exitsStillValid(state, view, ledger, nowMs),
      });
    }
    return this.store.markReconciled(state.serverId, state.rootCommanderId, state);
  }

  private validateRoot(
    root: PreparedRoot, signal?: AbortSignal, planning = false, command?: SwarmBoardInput, allowClosedRootRead = false,
  ) {
    if (signal?.aborted) return fail("ABORTED");
    if (!this.isReady()) return fail("SWARM_INACTIVE");
    const settings = this.options.getSettings();
    if (!settings.enabled) return fail("TEAM_DISABLED");
    const swarm = resolveSwarmModeState(settings.swarmMode, this.now());
    const { context } = root;
    const { getOpenSeq } = this.options;
    if (getOpenSeq && context.openSeqs && (getOpenSeq(context.rootCommanderId) !== context.openSeqs.root ||
        getOpenSeq(context.member.agentId) !== context.openSeqs.caller)) return fail("FORBIDDEN_ROLE");
    const closedRootRead = allowClosedRootRead && !planning && !command && context.root.status === "closed" &&
      context.member.depth === 0 && context.member.agentId === context.rootCommanderId;
    if (!closedRootRead && (this.isClosed(context.localServerId, context.rootCommanderId) ||
        this.isClosed(context.localServerId, context.member.agentId))) {
      // A disabled legacy host without open generations can still settle an
      // already draining run after the SDK's final send. Never permit a new dispatch.
      if (swarm.active || this.options.getOpenSeq || context.member.depth !== 0 ||
          (command?.action !== "read" && command?.action !== "events" && command?.action !== "complete_run") ||
          this.store.getState(context.localServerId, context.rootCommanderId)?.board.status !== "draining") return fail("FORBIDDEN_ROLE");
    }
    if (!root.current || context.root.archived || context.root.archivedAt || (context.root.status === "closed" && !closedRootRead) ||
        (root.workspaceId && context.root.workspaceId !== root.workspaceId) ||
        !resolveEffectiveTeamConfig({ ...context.root, settings, homeDir: this.options.homeDir }).enabled) return fail("FORBIDDEN_ROLE");
    // Only a new dispatch relies on the catalog epoch and configuration used to stage it.
    if (!planning) return;
    if (!swarm.active) return fail("SWARM_INACTIVE");
    if (root.context.swarm.providers.length && root.catalog.unchanged === false) return fail("CATALOG_STALE");
    const current = generation(root.context, root.catalog, computeTeamSyncFingerprint(settings), swarm);
    if (current.configGeneration !== root.configGeneration || current.legacyDefaultGeneration !== root.legacyDefaultGeneration) {
      return fail("VERSION_CONFLICT");
    }
  }

  // Directory and catalog discovery precede the queue. Issuance checks live
  // privileges again under the lock and at the final write boundary.
  private async transact<T extends { ok: true; replayed?: boolean } | { ok: false; code: string } | null>(
    root: PreparedRoot, signal: AbortSignal | undefined, fn: (state: SwarmRootRuntimeState | null) => T | Promise<T>,
    operation?: SwarmBoardInput | "plan",
  ): Promise<T | SwarmRuntimeFailure> {
    const { localServerId, rootCommanderId } = root.context;
    const key = rootKey(localServerId, rootCommanderId);
    const command = operation === "plan" ? undefined : operation;
    const validate = () => this.validateRoot(root, signal, operation === "plan", command);
    const result = await this.store.withRootLock(localServerId, rootCommanderId, async () => {
      const denied = validate();
      if (denied) {
        if (denied.code === "FORBIDDEN_ROLE" && root.view.scanSeq >= (this.views.get(key)?.scanSeq ?? 0)) this.views.delete(key);
        return denied;
      }
      const lifecycle = command?.action === "complete_run" || command?.action === "reset_corrupted";
      const fence = command && !lifecycle ? this.lastOccupancyScanSeq : this.lastCommittedScanSeq;
      if (root.context.scanSeq < (fence.get(key) ?? 0) || this.closedSince(root.context)) return STALE_SCAN;
      // Lifecycle receipts, final status and reservations must reach disk together.
      // Even a cold, expired active run can complete in one write.
      const events = command?.action === "events";
      const state = lifecycle || operation === "plan" || events
        ? await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: events || !this.enabled() })
        : await this.loadRun(localServerId, rootCommanderId, signal);
      const invalid = validate();
      if (invalid) return invalid;
      if (this.closedSince(root.context)) return STALE_SCAN;
      if (operation !== "plan") {
        const view = this.latestDirectory(root.view);
        if (!view || (view.context !== root.context && !sameCallerBinding(root.context, view.context, state))) {
          return STALE_SCAN;
        }
        // Authorization, reconciliation, exit proofs and post-commit
        // recovery all use the same locked observation.
        root.view = view;
      }
      // Check before publishing the plan's provisional view, which would mask a lost observation.
      if (!state && operation === "plan" && root.context.scanSeq < this.evictedEmptyOccupancySeq &&
          !this.views.has(key) && !this.emptyRootViews.has(key)) return STALE_SCAN;
      if (events && (!state || state.corrupted)) return fn(state);
      if (state) root.view.liveAgentsById = verifiedLiveAgents(state, root.view.context);
      if (state || operation === "plan" || command?.action === "set_brief") this.publishView(key, root.view);
      if (events) return fn(state);
      if (lifecycle) {
        const result = await fn(state);
        if (state?.board.status === "active" && !this.enabled() && !signal?.aborted) {
          await this.loadRun(localServerId, rootCommanderId, signal);
        }
        return result;
      }
      // A plan must check the caller's receipt before any durable reconciliation.
      if (operation === "plan" || !state || command?.action === "send_back" ||
          command?.resolution === "reassign_task" || command?.resolution === "drop_task") {
        return fn(state);
      }
      const loaded = await this.reconcileLocked(state, root.view, signal);
      if (!loaded.ok) return loaded;
      return validate() ?? fn(loaded.state);
    });
    const current = this.store.getState(localServerId, rootCommanderId);
    if (current && current.board.status !== "active" && !this.store.isRootLockHeld()) {
      await this.doorbell(root.view.paseo, localServerId).withdrawStaleQueuedMessages(rootCommanderId);
    }
    if (!current) {
      this.views.delete(key);
      // A member scan can discover a different Root than the initial caller.
      if (!this.inFlightScansByRoot.has(key)) this.clearScanFences(key);
    }
    if (signal?.aborted && !result?.ok && !(result && "committedOnDisk" in result && result.committedOnDisk)) {
      return fail("ABORTED");
    }
    // External operations own their follow-up work. Receipt reads and rejected
    // scans must never initiate a durable recovery or watchdog transition.
    const enabled = this.enabled();
    if (!operation && current && result?.ok) {
      if (this.dispatching(current)) {
        // An SDK create hook must be able to return while a mixed plan's Watchdog is busy.
        if (enabled) void this.watchdog.notifyRootActivity(key).catch(() => {});
      } else {
        if (enabled || current.board.status === "draining") {
          await this.recoverWork(root.view, current, signal);
          await this.watchdog.notifyRootActivity(key);
        }
      }
    }
    if (root.workspaceId && !operation && result?.ok && (this.closedSince(root.context) ||
        this.views.get(key)?.workspaceId !== root.workspaceId)) return fail("VERSION_CONFLICT");
    return result;
  }

  // Start tracking before the first host read so a close can fence even the first plan.
  private async trackScan<T>(serverId: string | null, rootCommanderId: string, read: (tracking: TrackedScan) => Promise<T>): Promise<T> {
    const tracking: TrackedScan = {};
    if (!serverId) return read(tracking);
    const key = rootKey(serverId, rootCommanderId);
    const scans = this.inFlightScansByRoot.get(key) ?? new Set<TrackedScan>();
    scans.add(tracking);
    this.inFlightScansByRoot.set(key, scans);
    try {
      return await read(tracking);
    } finally {
      scans.delete(tracking);
      if (!scans.size) {
        this.inFlightScansByRoot.delete(key);
        this.trimEmptyOccupancy();
        if (!this.store.getState(serverId, rootCommanderId)) {
          this.views.delete(key);
          this.clearScanFences(key);
        }
      }
    }
  }

  async reconcileRoot(paseo: HostPaseoApi, context: LiveSwarmContext, options: Omit<SwarmRootReadOptions, "allowClosedRootRead"> = {}) {
    return this.trackScan(context.localServerId, context.rootCommanderId, async tracking => {
      tracking.context = context;
      const verified = await this.verifyRecoveryDirectory(paseo, context, options.signal ?? this.signal);
      const root = await this.prepare(paseo, verified, options);
      return this.transact(root, options.signal, state => state ? { ok: true as const, state } : fail("ROOT_NOT_FOUND"));
    });
  }

  private async withFreshScan<T>(
    initial: PreparedRoot, caller: SwarmCaller, tracking: TrackedScan, signal: AbortSignal | undefined, operation: ScanOperation<T>,
  ) {
    const { context, catalog, view: { paseo } } = initial;
    const { localServerId, rootCommanderId } = context;
    const key = rootKey(localServerId, rootCommanderId);
    const planning = operation.input !== undefined;
    let root = initial;
    let replayRunId = planning ? operation.launch.observedReplayRunId : undefined;
    for (let refreshes = 0; ; refreshes++) {
      if (signal?.aborted) return fail("ABORTED");
      if (replayRunId && this.store.getState(localServerId, rootCommanderId)?.board.runId !== replayRunId) {
        return fail("VERSION_CONFLICT");
      }
      // Avoid waiting on workspace claims if preflight already lost the scan race.
      const stale = planning && root.context.scanSeq < (this.lastCommittedScanSeq.get(key) ?? 0);
      if (!stale) {
        const result = planning ? await operation.run(root, operation.launch, replayRunId) : await operation.run(root);
        if (result !== STALE_SCAN) return result;
      }
      const denied = this.validateRoot(root, signal, planning);
      if (denied) return denied;
      if (root.catalog.unchanged === false) return fail("CATALOG_STALE");
      if (refreshes >= MAX_SCAN_REFRESHES) return fail("VERSION_CONFLICT");

      // A concurrent retry may have committed. Pin its receipt to that run before rechecking identity.
      if (planning && !replayRunId) {
        const board = this.store.getState(localServerId, rootCommanderId)?.board;
        if (board && findSwarmOperation(board, caller.id, operation.input.operationId)) replayRunId = board.runId;
      }
      const next = await this.discover(paseo, caller, { signal, tracking });
      if (!next.ok) return next;
      if (!sameScanScope(context, next)) return fail("FORBIDDEN_ROLE");
      if (next.team.presetId !== context.team.presetId || next.teamSyncFingerprint !== context.teamSyncFingerprint ||
          next.root.cwd !== context.root.cwd ||
          !isDeepStrictEqual(next.team.sessionMemberOverrides, context.team.sessionMemberOverrides)) {
        return fail("VERSION_CONFLICT");
      }
      const current = await this.isCurrentCommander(paseo, next, { signal });
      if (signal?.aborted) return fail("ABORTED");
      if (catalog.unchanged === false) return fail("CATALOG_STALE");
      // Keep the original generations: a new directory observation must never rebase the launch policy.
      root = { ...initial, context: next, current, ...this.prepareView(paseo, next, catalog) };
      const invalid = this.validateRoot(root, signal, planning);
      if (invalid) return invalid;
      if (planning) {
        operation.launch = await this.preflight(root, operation.input, signal);
        replayRunId ??= operation.launch.observedReplayRunId;
      }
    }
  }

  planSwarm(paseo: HostPaseoApi, caller: SwarmCaller, rawInput: unknown, signal?: AbortSignal) {
    return this.planDispatch(paseo, caller, rawInput, signal, true);
  }

  // Older direct callers use planDispatch for the one-task/one-ticket protocol.
  planDispatch(paseo: HostPaseoApi, caller: SwarmCaller, rawInput: unknown, signal?: AbortSignal, preferPool = false) {
    return this.submitPlan(paseo, caller, rawInput, preferPool ? "swarm" : "direct", signal);
  }

  private async submitPlan(paseo: HostPaseoApi, caller: SwarmCaller, rawInput: unknown, source: PlanSource, signal?: AbortSignal) {
    const parsed = swarmPlanInputSchema.safeParse(rawInput, { reportInput: true });
    if (!parsed.success) return inputFailure(parsed.error.issues);
    return this.trackScan(swarmServerId(paseo, caller.id), caller.id, tracking =>
      this.plan(paseo, caller, parsed.data, tracking, source, signal));
  }

  private async plan(paseo: HostPaseoApi, caller: SwarmCaller, input: SwarmPlanToolInput, tracking: TrackedScan,
    source: PlanSource, signal?: AbortSignal) {
    // Discovery, catalog reads and replay can all outlive a toggle with the same activatedAt.
    const window = this.syncDispatchWindow();
    const context = await this.discoverForTool(paseo, caller, input, tracking, signal);
    if (!context.ok) return context;
    if (!context.swarm.active) return fail("SWARM_INACTIVE");
    const commander = context.member.depth === 0;
    if (!commander && (input.newRun || input.resetCorrupted || input.brief || input.briefApproval)) return fail("FORBIDDEN_ROLE");
    if (!commander && (context.member.depth > 1 || context.swarm.maxDepth === 1)) return fail("DEPTH_EXCEEDED");
    const initial = await this.prepare(paseo, context, { signal }, planRoles(input));
    const denied = this.validateRoot(initial, signal, true);
    if (denied) return denied;
    const { configured } = context.swarm;
    const legacyWindow = configured.autoDispatch === undefined && configured.peerWake === undefined;
    initial.startPool = resolveSwarmPoolPolicy(configured).poolEnabled &&
      (!!usesPoolFields(input) || configured.poolEnabled === true ||
        (source === "swarm" && !legacyWindow && input.autoDispatch === undefined));
    if (initial.startPool) await this.store.ensureLoaded(context.localServerId, context.rootCommanderId, { readOnly: true });
    const launch = await this.preflight(initial, input, signal);
    return this.withFreshScan(initial, caller, tracking, signal, {
      input, launch, run: (root, checked, replayRunId) => this.planFromScan(root, input, checked, window, source, signal, replayRunId),
    });
  }

  private async launchContext(root: PreparedRoot, roleId: string, signal?: AbortSignal,
    target: number | { provider: string; model: string } = 1) {
    const { context } = root;
    const { member, team } = context;
    const resolved = root.members.get(roleId);
    const callerCwd = context.agentsById.get(member.agentId)?.cwd;
    if (!resolved || !callerCwd || !member.workspaceId) return null;
    const index = typeof target === "number" ? target :
      findResolvedPoolCandidateIndex(resolved, target.provider, target.model, root.catalog.providers, context.swarm);
    if (index === null) return null;
    const selected = resolveSwarmCandidate(resolved, index, root.catalog.providers, context.swarm);
    if (!selected.ok) return null;
    const workspace = await boundedRead(() => root.view.paseo.workspaces.ref(member.workspaceId!).refresh(), signal, 2000)
      .catch(() => null);
    if (!workspace?.projectId || workspace.id !== member.workspaceId) return null;
    return {
      member: selected.resolved.member, configured: resolved.configured, configGeneration: root.configGeneration,
      legacyDefaultGeneration: root.legacyDefaultGeneration, stableGeneration: root.stableGeneration,
      presetId: team.presetId, projectId: workspace.projectId, callerCwd, workspaceDirectory: workspace.workspaceDirectory,
      rootWorkspaceId: root.view.workspaceId,
      getAgentCapabilities: (id: string) => this.options.getAgentCapabilities?.(id),
      getDesktopProtectedAgentIds: () => this.options.getDesktopProtectedAgentIds?.() ?? new Set<string>(),
    };
  }

  private authorizationVersion(state: SwarmRootRuntimeState) {
    const settings = this.options.getSettings();
    return JSON.stringify([state.configGeneration, computeSwarmPoolPolicyGeneration(settings.swarmMode), this.settingsSeq,
      this.enabled(), this.options.getOpenSeq?.(state.rootCommanderId), computeTeamSyncFingerprint(settings)]);
  }

  private schedulerRoot(state: SwarmRootRuntimeState, view: RootView): SwarmSchedulerRoot {
    const { board, workerPool, reservations, dispatchJobs } = state;
    const settings = this.options.getSettings();
    const policy = resolveSwarmPoolPolicy(settings.swarmMode);
    const pull = this.pullScope.getStore();
    const worker = workerPool!.workers.find(row => row.workerId === pull?.workerId);
    const policyGeneration = computeSwarmPoolPolicyGeneration(settings.swarmMode);
    if (!this.enabled() || policyGeneration !== state.poolPolicyGeneration || !state.reconciled ||
        (worker && !workerPool!.desiredByRole[worker.roleId])) policy.poolEnabled = false;
    return {
      board, workerPool: workerPool!, reservations, dispatchJobs, policy,
      workerEpochs: new Map(state.workerDispatchJobs?.map(job => [job.workerId, job.workerEpoch])),
      capacityInput: capacityInput(view, state, this.now()),
      authorizationVersion: this.authorizationVersion(state),
    };
  }

  private async reloadWorker(
    paseo: HostPaseoApi, context: LiveSwarmContext,
    expected: Pick<SwarmSchedulerRoot, "board" | "workerPool" | "authorizationVersion">, id: string,
    hold: (mutation: Promise<unknown>) => void,
  ): Promise<"rescan" | "failed" | "stale"> {
    const { localServerId: serverId, rootCommanderId } = context;
    const ref = paseo.agents.ref(id);
    if (ref.address.serverId !== serverId) return "stale";
    // Reload can interrupt a running turn. Check the host immediately before
    // invoking it, then recheck the same pool snapshot without another await.
    const restoring = context.agentsById.has(id);
    if (restoring && !this.options.needsWorkerBoard?.(id)) return "stale";
    const queue = restoring ? await boundedRead(() => ref.queue.list({ timeout: 2_000 }), this.signal, 2_000)
      .catch(() => null) : null;
    const snapshot = await boundedRead(() => ref.refresh(), this.signal, 2_000).catch(() => undefined);
    if (snapshot === undefined) return "stale";
    const agent = snapshot?.agent;
    const state = this.store.getState(serverId, rootCommanderId);
    if (this.disposed || this.closedSince(context) || this.hasCloseAfter(serverId, [id], context.scanSeq) ||
        this.options.getOpenSeq?.(id) !== context.agentOpenSeqs?.get(id) || ref.address.serverId !== serverId ||
        !state?.workerPool || !matchesRun(state, expected.board) || state.board.revision !== expected.board.revision ||
        state.workerPool.poolVersion !== expected.workerPool.poolVersion ||
        this.authorizationVersion(state) !== expected.authorizationVersion ||
        this.options.getDesktopProtectedAgentIds?.().has(id) || this.turns.has(id)) return "stale";
    // Unlike sending a notification, a host reload clears the session's background commands.
    const work = agent?.backgroundWork;
    if ((work?.runningCount ?? work?.count ?? 0) > 0) return "stale";
    if (restoring) {
      if (!agent || agent.id !== id || !queue || isSwarmAgentBusy({ ...agent, queue }) ||
          !this.options.needsWorkerBoard?.(id) || !this.enabled()) return "stale";
      const agents = new Map(context.agentsById);
      agents.set(id, normalizeAgent(agent));
      if (!resolveSwarmWorkerBinding(state, id, agents, context.swarm.maxDepth)) return "stale";
    } else {
      if (!agent || agent.archivedAt) return "failed";
      if (agent.id !== id || agent.status !== "closed" ||
          !sleepingWorker(context, state, id, normalizeAgent(agent))) return "stale";
    }
    try {
      await boundedRead(() => {
        const pending = ref.reload();
        hold(pending);
        return pending;
      }, this.signal, 30_000);
    } catch {
      if (restoring) return "stale";
      if (this.disposed || ref.address.serverId !== serverId) return "stale";
      // A lost reply can hide a successful open. Only a positive observation
      // of closure can retire the worker before the next directory scan.
      const snapshot = await boundedRead(() => ref.refresh(), this.signal, 2_000).catch(() => undefined);
      if (this.disposed || ref.address.serverId !== serverId) return "stale";
      const current = snapshot?.agent;
      if (current?.id === id && (current.archivedAt || current.status === "closed" ||
          String(current.status) === "archived")) return "failed";
    }
    return this.options.needsWorkerBoard?.(id) ? "stale" : "rescan";
  }

  private async schedulerHost(paseo: HostPaseoApi, key: string): Promise<SwarmSchedulerHost | null> {
    const [serverId, rootId] = JSON.parse(key) as [string, string];
    const signal = this.pullScope.getStore()?.signal ?? this.signal;
    const context = await this.discover(paseo, { id: rootId }, { signal });
    if (!context.ok || context.localServerId !== serverId || context.member.depth !== 0) return null;
    const prepared = await this.prepare(paseo, context, { signal });
    const state = this.store.getState(serverId, rootId);
    if (!state?.workerPool || state.corrupted || !state.reconciled || this.validateRoot(prepared, signal)) return null;
    const root = this.schedulerRoot(state, prepared.view);
    const { board, workerPool } = root;
    const workspaceIdentities = new Map<string, string>();
    const directories = new Map<string, string>();
    const worktrees = new Set<string>();
    const workerCandidates = new Map<string, number>();
    const ids = new Set(workspaceClaimIds(state));
    for (const task of board.tasks) {
      if (activeTask(task) && task.workspaceId) ids.add(task.workspaceId);
    }
    for (const worker of workerPool.workers) {
      if (worker.state === "retired") continue;
      ids.add(worker.workspaceId);
      const resolved = prepared.members.get(worker.roleId);
      if (!resolved) continue;
      const index = findResolvedPoolCandidateIndex(resolved, worker.provider, worker.model, prepared.catalog.providers, context.swarm);
      if (index !== null) workerCandidates.set(worker.workerId, index);
    }
    await mapLaunchChecks([...ids], async workspaceId => {
      const workspace = await boundedRead(() => paseo.workspaces.ref(workspaceId).refresh(), signal, 2_000).catch(() => null);
      if (!isActiveSwarmWorkspace(workspace, workspaceId) || !workspace.workspaceDirectory ||
          workspace.setupStatus === "blocked") return;
      const directory = workspace.workspaceDirectory;
      const proof = await verifySwarmCheckoutIdentity({ workspaceId, directory });
      if (!proof.ok) return;
      directories.set(workspaceId, directory);
      workspaceIdentities.set(workspaceId, JSON.stringify([serverId, ...proof.deviceInode.split(":")]));
      if (workspace.workspaceKind === "worktree" && workspace.parentWorkspaceId === context.root.workspaceId &&
          workspaceId !== context.root.workspaceId) worktrees.add(workspaceId);
    });
    const evidence = new Map<string, SwarmWorkerEvidence>();
    const pull = this.pullScope.getStore();
    const members = routingContext(context, state).members;
    let reloadRetryAtMs: number | undefined;
    // A Lead may still be waiting for a Helper whose seat has not been filled yet.
    const activeParents = new Set(workerPool.workers.filter(worker => worker.state !== "retired")
      .map(worker => worker.parentAgentId));
    const parentTaskIds = new Set(board.tasks.filter(activeTask).map(task => task.parentTaskId));
    for (const task of board.tasks) {
      if (task.ownerAgentId && parentTaskIds.has(task.taskId)) activeParents.add(task.ownerAgentId);
    }
    // Shortened task slugs can coincide. Break ties among ready seats in dispatch order.
    const namedSeats = worktrees.size ? rankSwarmWorkerSeats(board, this.now()).filter(({ task }) =>
      task.isolation === "worktree" && !task.workspaceId && !task.branchName) : [];
    await mapLaunchChecks(members, async member => {
      const { workerId, agentId, workspaceId, roleId } = member;
      if (!workerId || !workspaceId) return;
      const worker = workerPool.workers.find(row => row.workerId === workerId)!;
      const live = context.agentsById.get(agentId) ?? context.directory.get(agentId);
      const sleeping = live?.status === "closed" && worker.state === "idle";
      if (!sleeping && this.isClosed(serverId, agentId)) return;
      const directory = directories.get(workspaceId);
      if (!directory || !live?.cwd || live.status === "error") return;
      const checked = await verifySwarmCheckoutIdentity({ workspaceId, directory, agentCwd: live.cwd });
      if (!checked.ok || workspaceIdentities.get(workspaceId) !== JSON.stringify([serverId, ...checked.deviceInode.split(":")])) return;
      const job = state.workerDispatchJobs?.find(item => item.workerId === workerId);
      if (!job?.checkoutDigest) return;
      // Use the same receipt as dispatch. A newly registered directory under an old ID
      // must not inherit the old agent's assignment authority.
      let identity = checked.deviceInode;
      if (!job.branchName) {
        const parent = context.agentsById.get(worker.parentAgentId);
        if (!parent?.cwd || parent.workspaceId !== workspaceId) return;
        const locations = await Promise.all([...new Set([parent.cwd, live.cwd])].map(cwd =>
          this.coordinator(paseo, serverId).verifyCheckout(serverId, workspaceId, cwd, new Set(), directory, true)))
          .catch(() => null);
        if (!locations) return;
        identity = JSON.stringify(locations);
      }
      if (!substituteRebootDevice(identity, this.store.getMigratedDeviceAliases())
        .some(candidate => ticketHash(candidate) === job.checkoutDigest)) return;
      const workerCandidate = workerCandidates.get(workerId);
      const capabilities = this.options.getAgentCapabilities?.(agentId);
      const samePreset = job.presetId === prepared.context.team.presetId;
      const desktopProtected = this.options.getDesktopProtectedAgentIds?.().has(agentId);
      const allowed = (!capabilities || (capabilities.tools && !capabilities.disabledTools.includes("team_swarm_board"))) &&
        workerCandidate !== undefined && samePreset && !desktopProtected && !this.bells.get(serverId)?.isStopped(agentId) &&
        !state.deliveryState?.[swarmMemberDeliveryKey(member)]?.pausedReason;
      const desired = workerPool.desiredByRole[roleId] ?? 0;
      const needsBoard = this.options.needsWorkerBoard?.(agentId);
      const work = live.snapshot.backgroundWork;
      const backgroundBusy = (work?.runningCount ?? work?.count ?? 0) > 0;
      const betweenTurns = live.status === "idle" && !live.nextTurnPending && !live.pendingPermissionsCount &&
        !live.snapshot.activeTurn && !this.turns.has(agentId);
      const idle = betweenTurns && !live.waitingOn && !backgroundBusy && !!desired;
      const unassigned = worker.state === "idle" && !worker.assignment;
      const canYield = unassigned && !!desired && !backgroundBusy && !activeParents.has(agentId) && !desktopProtected;
      const obsoleteModel = workerCandidate === undefined && samePreset && canYield;
      const available = workerCandidate === undefined ? obsoleteModel && (sleeping || idle) : idle;
      const blockedWaiting = canYield && betweenTurns && live.waitingOn && (allowed || obsoleteModel);
      // Keep the reload retry even while background commands exclude this worker from placement.
      if (reloadRetryAtMs === undefined && needsBoard && allowed && desired && unassigned && betweenTurns &&
          backgroundBusy && rankSwarmPoolTasks(board, this.now(), roleId).length) {
        reloadRetryAtMs = this.now() + 2_000;
      }
      // A welcome turn can pull its first claim while it is running.
      const pulling = pull?.workerId === workerId && live.status === "running";
      const actor = { serverId, rootCommanderId: rootId, runId: board.runId, generation: board.generation,
        agentId, roleId, bound: true };
      const verifiedWorktree = worktrees.has(workspaceId);
      const firstWorktreeClaim = verifiedWorktree && job.branchName && worker.state === "idle" &&
        !reachedSwarmClaimLimit(board, workerId, job.workerEpoch, 1);
      const preferredTaskId = firstWorktreeClaim ? namedSeats.find(seat =>
        seat.roleId === roleId && matchesSwarmSeatCandidate(seat.slot ?? seat.task, worker, workerCandidate) &&
        seat.parentAgentId === worker.parentAgentId &&
        workerBranchName(seat.task.taskId, roleId, workerId) === job.branchName)?.task.taskId : undefined;
      evidence.set(workerId, {
        actor, workerCandidate, obsoleteModel, blockedWaiting,
        idle: unassigned && (pulling || available),
        ...((sleeping || (needsBoard && idle)) && allowed && desired && !pull && {
          reload: expected => queueCommanderWrite(agentId, hold => this.reloadWorker(paseo, context, expected, agentId, hold)),
        }),
        verifiedWorktree, preferredTaskId,
        verifiedTaskIds: new Set(allowed && desired ? board.tasks.map(task => task.taskId) : []),
      });
    });
    if (signal.aborted || this.closedSince(context) || this.validateRoot(prepared, signal)) return null;
    this.publishView(key, prepared.view);
    const missing = missingConfiguredModels(prepared.members, Object.keys(workerPool.desiredByRole))
      .filter(({ roleId }) => {
        const desired = workerPool.desiredByRole[roleId];
        if (!desired) return false;
        const active = workerPool.workers.filter(worker => worker.roleId === roleId && worker.state !== "retired");
        return desired > active.length || active.some(worker => worker.state === "idle") &&
          rankSwarmPoolTasks(board, this.now(), roleId).length > 0;
      });
    const pendingAlert = state.parentAlerts?.some(alert => alert.lastErrorCode === "UNRESOLVED_MODEL" &&
      (pendingParentAlert(alert) || alert.queuedReceiptPending));
    return {
      ...root, evidence, workerCandidates, workspaceIdentities, taskWorkspaces: taskWorkspaces(context, state), reloadRetryAtMs,
      canProvisionSeat: ({ task, slot }) => {
        const seat = slot ?? task;
        const resolved = prepared.members.get(seat.roleId);
        return !!resolved && resolveSwarmSeatCandidate(resolved, seat, prepared.catalog.providers, context.swarm).ok;
      },
      ...(missing.length || pendingAlert ? {
        recoverMissingModels: () => this.recoverMissingModels(key, prepared, root, missing, pendingAlert),
      } : {}),
    };
  }

  private async recoverMissingModels(
    key: string, root: PreparedRoot, scope: SwarmSchedulerRoot, missing: MissingModel[], pendingAlert?: boolean,
  ) {
    const { localServerId: serverId, rootCommanderId: rootId } = root.context;
    const { runId } = scope.board;
    const { paseo } = root.view;
    const bell = this.doorbell(paseo, serverId);
    if (pendingAlert) await bell.withdrawStaleQueuedMessages(rootId);
    if (!missing.length) {
      await bell.ring(rootId, rootId);
      return Infinity;
    }
    const refresh = this.refreshMissingModels(paseo, root.context.root.cwd ?? this.options.homeDir);
    const refreshed = await refresh.pending;
    if (this.disposed || !this.enabled()) return Infinity;
    if (refreshed?.fresh) {
      const { members } = this.resolveMemberLimits(root.context, refreshed);
      if (missing.some(({ roleId }) => !members.get(roleId)?.configuredModelsMissing)) {
        // Re-enter normal placement with current capacity, policy and workspace evidence.
        this.scheduler(paseo, serverId).markDirty(key);
        return refresh.retryAtMs;
      }
    }
    const saved = await this.store.mutateRoot(serverId, rootId, state => {
      const { board } = state;
      if (board.runId !== runId || !state.workerPool || !state.reconciled || !this.enabled() ||
          this.authorizationVersion(state) !== scope.authorizationVersion) return null;
      const patch: SwarmRootPatch = {};
      for (const model of missing) {
        // parentDigest adds the run scope. Use a stable anchor independent of task order and board revision.
        const dispatchId = missingModelId(model);
        stageSwarmParentAlert(state, patch, {
          kind: "dispatch_failed", lastErrorCode: "UNRESOLVED_MODEL", progressEpoch: 0, peerWakeRequired: false,
          dispatchHint: missingModelHint([model]),
          ticket: {
            rootCommanderId: rootId, runId, generation: board.generation, parentAgentId: rootId,
            roleId: model.roleId, taskId: dispatchId, dispatchId, deliveryOwner: "doorbell",
          },
        }, this.now());
      }
      return patch;
    });
    if (saved.ok) await ringParentAlerts(bell, saved.state);
    return refresh.retryAtMs;
  }

  private syncWorkerTitle(paseo: HostPaseoApi, serverId: string, rootId: string, claim: SwarmClaim) {
    const { agentId, workspaceId } = claim;
    const getTargetTitle = () => {
      if (this.disposed || this.isClosed(serverId, agentId)) return;
      const state = this.store.getState(serverId, rootId);
      if (!state?.board.claims?.some(row =>
        row.claimId === claim.claimId && row.agentId === agentId && isActiveSwarmClaim(row))) return;
      const task = state.board.tasks.find(row => row.taskId === claim.taskId && row.attempt === claim.taskAttempt);
      if (task) return formatSwarmWorkerTitle(state, claim, task.title);
    };
    // A completed claim still names the worktree until a newer handoff supersedes it.
    const rootWorkspaceId = this.views.get(rootKey(serverId, rootId))?.workspaceId;
    const worktreeTitle = rootWorkspaceId && workspaceId !== rootWorkspaceId && getTargetTitle();
    if (worktreeTitle) {
      const key = JSON.stringify([serverId, workspaceId]);
      this.pendingWorktreeClaims.set(key, claim);
      const latestTitle = () => this.pendingWorktreeClaims.get(key) === claim ? worktreeTitle : undefined;
      void setSwarmWorktreeTitle(paseo, serverId, rootWorkspaceId, workspaceId, latestTitle, this.signal)
        .catch(() => {}).finally(() => {
          if (latestTitle()) this.pendingWorktreeClaims.delete(key);
        });
    }
    const rename = this.options.renameWorkerTitle;
    if (!rename) return;
    void queueCommanderWrite(agentId, async () => {
      const title = getTargetTitle();
      if (!title) return;
      const previousTitle = this.cachedAgentTitle(serverId, agentId) ?? null;
      if (title !== previousTitle) await rename(paseo, serverId, agentId, title, previousTitle);
    }).catch(() => {});
  }

  private scheduler(paseo: HostPaseoApi, serverId: string) {
    const existing = this.schedulers.get(serverId);
    if (existing) return existing;
    const canRotateWorker = (rootId: string, agentId: string) => !this.turns.has(agentId) &&
      !this.bells.get(serverId)?.getActiveTurnAgentIds(rootId).has(agentId) &&
      !this.options.getDesktopProtectedAgentIds?.().has(agentId);
    const scheduler = new SwarmPoolScheduler({
      now: this.now, coordinator: this.coordinator(paseo, serverId),
      setTimeoutFn: (callback, ms) => this.pullScope.exit(() => setTimeout(callback, ms)),
      readHost: key => this.schedulerHost(paseo, key),
      canRotateWorker,
      withRootLock: (key, operation) => {
        const [, rootId] = JSON.parse(key) as [string, string];
        return this.store.withRootLock(serverId, rootId, async () => {
          const state = this.store.getState(serverId, rootId);
          const view = this.views.get(key);
          if (!state?.workerPool || !view || this.disposed) throw new Error("ROOT_NOT_FOUND");
          const root = this.schedulerRoot(state, view);
          return operation(root, async patch => {
            const { actorAgentId, operationId } = patch.context;
            const pull = this.pullScope.getStore();
            const worker = state.workerPool!.workers.find(row => row.agentId === actorAgentId);
            const retiringSleeper = actorAgentId && patch.context.action === "retire_worker" &&
              sleepingWorker(view.context, state, actorAgentId)?.worker === worker;
            if (actorAgentId && patch.context.action !== "retire_worker" && this.options.needsWorkerBoard?.(actorAgentId)) {
              return fail("VERSION_CONFLICT");
            }
            if (!worker || !actorAgentId || (!retiringSleeper && (this.isClosed(serverId, actorAgentId) ||
                !resolveSwarmWorkerBinding(state, actorAgentId, view.context.agentsById, view.context.swarm.maxDepth)))) {
              return fail("UNAUTHORIZED");
            }
            if (pull && pull.operationId === operationId && (pull.workerId !== worker.workerId ||
                pull.workerVersion !== worker.workerVersion || pull.signal?.aborted)) {
              if (patch.context.action === "claim_next" && pull.workerId === worker.workerId && !pull.signal?.aborted) {
                return swarmVersionConflict("workerVersion", worker.workerVersion, worker.state);
              }
              return fail("VERSION_CONFLICT");
            }
            const receipt = findSwarmOperation(patch.board, actorAgentId, operationId!);
            let notification: SwarmRootPatch = {};
            if (patch.context.action === "update_claim" && receipt?.taskId) {
              notification = notificationPatch(view.context, state, { agentId: actorAgentId, roleId: worker.roleId },
                { action: "update", status: "done", taskId: receipt.taskId }, { board: patch.board, receipt },
                state.reservations, patch.context.atMs, patch);
            } else if (!pull && receipt?.claimId && patch.context.action === "claim_next") {
              notification = this.assignmentNotification(state, patch.board, worker, receipt.claimId);
            }
            const saved = await this.store.saveState(state, {
              ...patch, ...notification,
              shouldCommit: () => !this.disposed && !pull?.signal?.aborted &&
                (retiringSleeper || !this.isClosed(serverId, actorAgentId)) &&
                (patch.context.action === "retire_worker" ? canRotateWorker(rootId, actorAgentId)
                  : !this.options.needsWorkerBoard?.(actorAgentId)) &&
                root.authorizationVersion === this.schedulerRoot(state, view).authorizationVersion,
            });
            return saved.ok ? { ok: true } : saved;
          });
        });
      },
      onHandoff: async (key, claim) => {
        const [, rootId] = JSON.parse(key) as [string, string];
        // The scheduler publishes both pushed and pulled claims here after commit, excluding replays.
        this.syncWorkerTitle(paseo, serverId, rootId, claim);
        if (this.pullScope.getStore()) return;
        const state = this.store.getState(serverId, rootId);
        if (!state) return;
        const deliveryKey = swarmDeliveryKey({ ...state.board, agentId: claim.agentId, dispatchId: claim.claimId,
          attempt: claim.workerEpoch });
        await this.doorbell(paseo, serverId).ring(rootId, claim.agentId, { deliveryKey });
      },
      onScaleUp: (key, targets, replacement) => this.scaleWorkers(paseo, key, targets, replacement),
      onRetireIdle: async key => {
        const [, rootId] = JSON.parse(key) as [string, string];
        await this.store.mutateRoot(serverId, rootId, state => {
          const pool = state.workerPool;
          if (!pool) return null;
          const next = reconcileSwarmWorkerPool(pool, {
            expectedPoolVersion: pool.poolVersion, nowMs: this.now(),
            idleRetireMs: resolveSwarmPoolPolicy(this.options.getSettings().swarmMode).idleRetireMs,
          });
          return next.ok && next.retiringWorkerIds.length ? { workerPool: finishRetirement(next.pool, this.now()) } : null;
        });
      },
    });
    this.schedulers.set(serverId, scheduler);
    return scheduler;
  }

  private assignmentNotification(state: SwarmRootRuntimeState, board: SwarmBoard, worker: PoolWorker, claimId: string) {
    const claim = board.claims?.find(row => row.claimId === claimId);
    if (!claim) return {};
    const deliveryKey = swarmDeliveryKey({ runId: board.runId, generation: board.generation, agentId: claim.agentId,
      dispatchId: claimId, attempt: claim.workerEpoch });
    const seq = readSwarmJournal(state).seq + 1;
    return { pendingNotifications: [...state.pendingNotifications ?? [], {
      actorAgentId: worker.parentAgentId, taskId: claim.taskId, attempt: claim.taskAttempt, deliveryKey,
      wakeReason: "dependency" as const, peerWakeRequired: false, fromSeq: seq, throughSeq: seq,
    }] };
  }

  private async scaleWorkers(
    paseo: HostPaseoApi, key: string, targets: readonly SwarmPoolTarget[], replacement?: SwarmRotationSeat,
  ) {
    const [serverId, rootId] = JSON.parse(key) as [string, string];
    const view = this.views.get(key);
    if (!view?.workspaceId || !view.context.swarm.autoDispatchEnabled) return;
    const { members } = this.resolveMemberLimits(view.context, view.catalog);
    const callerWorkspaceId = view.workspaceId;
    const jobs: SwarmWorkerDispatchJob[] = [];
    const scheduler = this.scheduler(paseo, serverId);
    const saved = await this.store.mutateRoot(serverId, rootId, state => {
      if (!state.workerPool || state.board.status !== "active" || !this.enabled() ||
          !checkSwarmBriefPlan(state.board.brief, state.board).ok ||
          state.poolPolicyGeneration !== computeSwarmPoolPolicyGeneration(this.options.getSettings().swarmMode)) return null;
      const nowMs = Math.max(this.now(), state.updatedAtMs);
      const { board } = state;
      const { rootCommanderId, runId, generation } = board;
      let stage: SwarmWorkerDispatchState = { workerPool: state.workerPool, workerDispatchJobs: state.workerDispatchJobs ?? [] };
      const capacity = computeSwarmAuthoritativeCapacity(capacityInput(view, state, nowMs));
      // A claim or approval can change while the retired seat releases capacity.
      const ready = rankSwarmWorkerSeats(board, nowMs, replacement);
      const pending = pendingSwarmWorkers(board, stage.workerPool.workers, view.agents);
      const scope = { board, workerPool: state.workerPool, authorizationVersion: this.authorizationVersion(state) };
      let available = capacity.totalAvailableSlots;
      for (const { roleId, count } of targets) {
        if (scheduler.scaleBlocked(key, scope, roleId)) continue;
        const member = members.get(roleId);
        if (!member || !isSwarmMemberDispatchable(member)) continue;
        const active = stage.workerPool.workers.filter(row => row.roleId === roleId && row.state !== "retired");
        const needed = (stage.workerPool.desiredByRole[roleId] ?? 0) - active.length;
        const amount = Math.min(count, needed, available, capacity.byRole[roleId]?.available ?? 0);
        const pendingWorkers = pending.filter(worker => worker.roleId === roleId && worker.parentAgentId === rootId)
          .map(worker => ({
            worker, index: findResolvedPoolCandidateIndex(member, worker.provider, worker.model, view.catalog.providers, view.context.swarm),
          }));
        const seats = ready.filter(seat => {
          if (seat.roleId !== roleId || seat.parentAgentId !== rootId) return false;
          const covered = pendingWorkers.findIndex(({ worker, index }) =>
            index !== null && matchesSwarmSeatCandidate(seat.slot ?? seat.task, worker, index));
          if (covered < 0) return true;
          pendingWorkers.splice(covered, 1);
          return false;
        });
        // Skip unavailable models without starving other ready seats. Only
        // target capacity beyond the queued seats may default to the primary.
        let remaining = amount;
        for (let index = 0; remaining > 0 && index < Math.max(amount, seats.length); index++) {
          const seat = seats[index];
          const selected = resolveSwarmSeatCandidate(member, seat?.slot ?? seat?.task ?? {}, view.catalog.providers, view.context.swarm);
          if (!selected.ok) continue;
          const workerId = randomUUID();
          const task = seat?.task;
          const worktree = task?.isolation === "worktree";
          const staged = stageSwarmWorkerDispatch({
            board, state: stage, expectedPoolVersion: stage.workerPool.poolVersion, workerEpoch: 1,
            provider: selected.spec.provider, model: selected.spec.model, presetId: view.context.team.presetId,
            callerWorkspaceId, nowMs,
            ...(worktree && { branchName: task.branchName ?? workerBranchName(task.taskId, roleId, workerId),
              baseBranch: task.baseRef ?? undefined, targetWorkspaceId: task.workspaceId }),
            lease: { serverId, rootCommanderId, runId, generation, roleId, workerId, agentId: null,
              parentAgentId: rootId, leaseId: randomUUID(), status: "active", createdAtMs: nowMs,
              expiresAtMs: nowMs + DEFAULT_SWARM_MANUAL_RESERVATION_TTL_MS },
          });
          stage = staged.state;
          jobs.push(staged.job);
          remaining--;
          available--;
        }
      }
      return jobs.length ? { workerPool: stage.workerPool, workerDispatchJobs: [...stage.workerDispatchJobs] } : null;
    });
    if (saved.ok && jobs.length) await this.dispatcher(paseo, serverId).dispatchWorkers(jobs, this.signal);
  }

  private stageWorkerFailure(paseo: HostPaseoApi, state: SwarmRootRuntimeState, next: SwarmWorkerDispatchState,
    job: SwarmWorkerDispatchJob, errorCode: string): SwarmRootPatch | undefined {
    const { board, serverId, rootCommanderId } = state;
    const key = rootKey(serverId, rootCommanderId);
    const scheduler = this.scheduler(paseo, serverId);
    const scope = { board, workerPool: next.workerPool, authorizationVersion: this.authorizationVersion(state) };
    const { roleId, workerId, phaseUpdatedAtMs } = job;
    if (scheduler.scaleBlocked(key, scope, roleId)) return;
    const task = rankSwarmWorkerSeats(board, phaseUpdatedAtMs).find(seat =>
      seat.roleId === roleId && seat.parentAgentId === job.parentAgentId && seat.task.roleId === roleId &&
      (job.branchName ? seat.task.isolation === "worktree" : seat.task.isolation !== "worktree") &&
      (!seat.task.workspaceId || seat.task.workspaceId === job.targetWorkspaceId))?.task;
    const summary = sanitizeSwarmText(errorCode + " " + sanitizeSwarmPublicSummary(roleId), MAX_SWARM_EVENT_SUMMARY_CHARS);
    const patch: SwarmRootPatch = {
      // Install the fence after durable retirement, before the next queued Root mutation can run.
      beforePublish: () => scheduler.recordScaleFailure(key, scope, roleId, errorCode),
      context: { explicitEvents: [{
        kind: "watchdog_flagged", workerId, actorRoleId: roleId, severity: "error", summary,
        warningKind: ["WORKSPACE_CREATE_UNAUTHORIZED", "WORKSPACE_SETUP_BLOCKED", "MODE_CEILING_EXCEEDED", "TOOL_DISABLED"].includes(errorCode)
          ? "awaiting_permission" : "suspected_stall",
        ...(task && { taskId: task.taskId, attempt: task.attempt }),
      }] },
    };
    stageSwarmParentAlert({ ...state, workerPool: next.workerPool, workerDispatchJobs: [...next.workerDispatchJobs] }, patch, {
      dispatchHint: workspaceDispatchHint(errorCode),
      kind: "dispatch_failed", lastErrorCode: errorCode, peerWakeRequired: false, progressEpoch: board.revision,
      recipientId: rootCommanderId, ticket: {
        rootCommanderId, runId: board.runId, generation: board.generation, parentAgentId: job.parentAgentId,
        roleId, taskId: task?.taskId ?? workerId, taskAttempt: task?.attempt ?? 1, dispatchId: workerId, deliveryOwner: "doorbell",
      },
    }, phaseUpdatedAtMs);
    return patch;
  }

  private dispatcher(paseo: HostPaseoApi, serverId: string) {
    let coordinator = this.dispatchers.get(serverId);
    if (!coordinator) {
      coordinator = new SwarmDispatchCoordinator({
        paseo, store: this.store, claims: this.coordinator(paseo, serverId), now: this.now,
        workers: {
          getState: (server, id) => {
            const state = this.store.getState(server, id);
            if (state?.workerPool) return { workerPool: state.workerPool, workerDispatchJobs: state.workerDispatchJobs ?? [] };
          },
          mutateRoot: async (server, id, update) => {
            let changed = false;
            let alert = false;
            const saved = await this.store.mutateRoot(server, id, state => {
              if (!state.workerPool) return null;
              const jobs = state.workerDispatchJobs ?? [];
              const patch = update({ workerPool: state.workerPool, workerDispatchJobs: jobs });
              if (!patch) return null;
              changed = true;
              const failed = patch.workerDispatchJobs.find((job, index) => job.phase === "failed" &&
                jobs[index]?.phase !== "failed" && job.errorCode && deterministicDispatchErrors.has(job.errorCode));
              const failure = failed?.errorCode && state.board.status === "active"
                ? this.stageWorkerFailure(paseo, state, patch, failed, failed.errorCode) : undefined;
              alert = !!failure;
              return { workerPool: patch.workerPool, workerDispatchJobs: [...patch.workerDispatchJobs], ...failure };
            });
            if (saved.ok && alert) {
              // A delivery retry must not turn the committed worker transition into WRITE_FAILED.
              await ringParentAlerts(this.doorbell(paseo, server), saved.state).catch(() =>
                this.watchdog.notifyRootActivity(rootKey(server, id)).catch(() => {}));
            }
            return changed && saved.ok;
          },
          resolveContext: async (job, state, signal) => {
            const context = await this.discover(paseo, { id: job.parentAgentId }, { signal });
            if (!context.ok || !context.swarm.active || !context.swarm.autoDispatchEnabled ||
                context.localServerId !== serverId || context.rootCommanderId !== job.rootCommanderId) return null;
            if (state.poolPolicyGeneration !== computeSwarmPoolPolicyGeneration(context.swarm.configured)) {
              return "SETTINGS_CHANGED";
            }
            const actor = resolveActor(context, state, this.options.getAgentCapabilities?.(job.parentAgentId));
            if (!actor.bound || (context.member.depth && !actor.leadTaskId)) return null;
            const root = await this.prepare(paseo, context, { signal });
            if (this.validateRoot(root, signal, true)) return null;
            const launch = await this.launchContext(root, job.roleId, signal, job);
            const policy = resolveSwarmPoolPolicy(context.swarm.configured);
            return launch && policy.poolEnabled ? { ...launch, crossProviderPolicy: policy.crossProviderPolicy } : null;
          },
        },
        isStopped: agentId => this.bells.get(serverId)?.isStopped(agentId) ?? false,
        captureDispatchOutcome: job => {
          // Independent recovery captures its own window. An in-flight plan owns its SDK outcomes.
          const planned = this.planWindows.get(job.dispatchId);
          const window = planned === undefined ? this.syncDispatchWindow() : planned;
          if (!window || (window.activatedAt !== null && job.phaseUpdatedAtMs < window.activatedAt)) return;
          return outcome => this.recordDispatchOutcome(serverId, outcome.phase, outcome.errorCode, window);
        },
        resolveContext: async (job, state, signal) => {
          const context = await this.discover(paseo, { id: job.parentAgentId }, { signal });
          if (!context.ok || !context.swarm.autoDispatchEnabled || context.localServerId !== job.serverId ||
              context.rootCommanderId !== job.rootCommanderId) return null;
          const actor = resolveActor(context, state, this.options.getAgentCapabilities?.(job.parentAgentId));
          if (!actor.bound || (context.member.depth && !actor.leadTaskId)) return null;
          const root = await this.prepare(paseo, context, { signal });
          if (this.validateRoot(root, signal, true)) return null;
          const launch = await this.launchContext(root, job.roleId, signal, job);
          if (!launch || job.phase !== "waiting_dependency") return launch;
          return {
            ...launch,
            canResume: (current: SwarmRootRuntimeState) => {
              const key = rootKey(job.serverId, job.rootCommanderId);
              const latest = this.views.get(key);
              const view = latest && latest.scanSeq > root.view.scanSeq ? latest : root.view;
              const pending = this.bells.get(serverId)?.getPendingWakeupAgentIds(job.rootCommanderId) ?? [];
              return !wakeCapacityReason({ ...view, pendingWakeupAgentIds: new Set([...view.pendingWakeupAgentIds, ...pending]) },
                current, this.now(), job.preallocatedAgentId);
            },
          };
        },
      });
      this.dispatchers.set(serverId, coordinator);
    }
    return coordinator;
  }

  private async preflight(root: PreparedRoot, input: SwarmPlanToolInput, signal?: AbortSignal): Promise<LaunchPlan> {
    const { context, view } = root;
    const { member, swarm, localServerId, rootCommanderId } = context;
    const auto = swarm.autoDispatchEnabled && input.autoDispatch !== false;
    const compact = input.autoDispatch !== undefined || swarm.configured.autoDispatch !== undefined ||
      swarm.configured.peerWake !== undefined || !!input.tasks?.some(task => task.existingWorkspaceId) ||
      // Only older hosts without the workspace SDK still need six-label dispatches.
      !!(member.workspaceId && typeof view.paseo.workspaces?.ref?.(member.workspaceId)?.agents?.create === "function");
    const plan: LaunchPlan = {
      preflightIds: new Map(), decisions: new Map(), policies: new Map(), disabledTools: new Map(), workspaces: new Map(),
      compact, evaluated: false,
    };
    const previous = this.store.getState(localServerId, rootCommanderId);
    if (previous && findSwarmOperation(previous.board, member.agentId, input.operationId)) {
      plan.observedReplayRunId = previous.board.runId;
      return plan;
    }
    if (root.missingModels?.length) return plan;
    const start = !previous || input.newRun || input.resetCorrupted || previous.board.status === "completed";
    const pool = (start ? root.startPool : previous?.board.poolProtocol) || usesPoolFields(input);
    if (!start && previous?.workerDispatchJobs?.some(job => job.phase === "failed") && matchesRun(previous, input) &&
        (input.expectedVersion === undefined || input.expectedVersion === previous.workerPool?.poolVersion)) {
      plan.endedWorkers = await this.dispatcher(view.paseo, localServerId).probeFailedWorkers(previous, signal ?? this.signal);
    }
    if (pool && !input.tasks?.some(task => task.existingWorkspaceId)) return plan;
    // Six-label hosts can also provide a session capability registry.
    if (this.options.getAgentCapabilities || (compact && view.paseo.workspaces)) {
      for (const id of new Set([member.agentId, rootCommanderId])) {
        plan.disabledTools.set(id, new Set(this.options.getAgentCapabilities?.(id)?.disabledTools));
      }
    }
    // Some six-label hosts expose live provider policy but lack workspace agent creation.
    if (!compact && (!this.options.getAgentCapabilities || !view.paseo.providers?.listControls || !view.paseo.workspaces?.ref)) {
      return plan;
    }
    if (!checkSwarmBriefPlan(previous?.board.brief, { briefMode: previous?.board.briefMode, briefApproval: input.briefApproval,
          newRun: !previous || input.newRun || previous.board.status === "completed" }).ok) return plan;
    let tasks: PlanTask[];
    try {
      const leadTaskId = member.depth ? member.markers.taskId ?? undefined : undefined;
      tasks = expandTasks(input, { leadTaskId }, context);
    } catch {
      return plan; // stagePlan returns INVALID_INPUT after checking the caller and receipt.
    }
    const contexts = new Map<string, ReturnType<SwarmRuntimeService["launchContext"]>>();
    const evaluated = await mapLaunchChecks(tasks, async task => {
      if (pool && !task.existingWorkspaceId) return true;
      const key = task.roleId + ":" + (task.candidate ?? 1);
      if (!contexts.has(key)) contexts.set(key, this.launchContext(root, task.roleId, signal, task.candidate));
      const launch = await contexts.get(key);
      let targetCwd = task.isolation === "inherit" ? launch?.workspaceDirectory : launch?.callerCwd;
      if (task.isolation === "inherit" && launch && targetCwd && member.workspaceId) {
        const checked = await this.coordinator(view.paseo, localServerId).verifyCheckout(
          localServerId, member.workspaceId, launch.callerCwd, new Set(), targetCwd, true,
        ).catch(() => null);
        if (!checked) targetCwd = undefined;
      }
      if (task.existingWorkspaceId && launch && member.workspaceId) {
        const snapshot = await this.store.readClaimRoots(localServerId);
        if (!snapshot.complete) return;
        const verified = await verifyExistingSwarmWorkspace(view.paseo, {
          serverId: localServerId, rootServerId: localServerId, projectId: launch.projectId,
          parentWorkspaceId: member.workspaceId, existingWorkspaceId: task.existingWorkspaceId,
          expectedBranchName: task.branchName, baseBranch: task.baseRef, signal,
          returnedWorktrees: snapshot.roots.flatMap(item => item.board.returnedWorktrees ?? []),
          deviceAliases: this.store.getMigratedDeviceAliases(),
          getDesktopProtectedAgentIds: launch.getDesktopProtectedAgentIds,
        });
        plan.workspaces.set(task.existingWorkspaceId, verified);
        if (!verified.ok) return;
        targetCwd = verified.directory;
      }
      if (pool) return true;
      const policy = launch && targetCwd && member.workspaceId ? {
        ...launch, serverId: localServerId, rootCommanderId, callerAgentId: member.agentId,
        callerWorkspaceId: member.workspaceId, targetWorkspaceId: task.workspaceId, targetCwd, signal,
      } : undefined;
      plan.policies.set(task.taskId, policy);
      const decision: SwarmLaunchDecision = policy ? await evaluateSwarmLaunchPolicy(view.paseo, policy)
        : { allowed: false, code: "CALLER_UNVERIFIED", reason: "Workspace unavailable", fallbackToManual: true };
      // Explicit manual mode and legacy dispatch still honor hard denials.
      if ((compact && auto) || !decision.allowed) plan.decisions.set(task.taskId, decision);
      return true;
    });
    plan.evaluated = !pool && evaluated.every(Boolean);
    return plan;
  }

  private toolsRevoked(launch: LaunchPlan) {
    for (const [id, disabled] of launch.disabledTools) {
      const current = this.options.getAgentCapabilities?.(id);
      if (current?.tools !== true || !Array.isArray(current.disabledTools) || current.disabledTools.some(tool =>
        tool === "create_agent" || tool === "send_agent_prompt" || !disabled.has(tool))) return true;
    }
    return false;
  }

  private async recheckLaunch(paseo: HostPaseoApi, launch: LaunchPlan, taskIds?: ReadonlySet<string>) {
    // Preserve explicit manual mode and earlier denials. Only narrow existing approvals.
    const selected = taskIds && new Set([...taskIds].map(id => launch.preflightIds.get(id) ?? id));
    await mapLaunchChecks([...launch.policies], async ([id, policy]) => {
      const prior = launch.decisions.get(id);
      if (!policy || (selected && !selected.has(id)) || (prior && !prior.allowed && !prior.fallbackToManual)) return;
      const decision = await evaluateSwarmLaunchPolicy(paseo, policy);
      if (!decision.allowed || prior?.allowed) launch.decisions.set(id, decision);
    });
  }

  private ticketCommitGuard(
    root: PreparedRoot, launch: LaunchPlan, issuing: readonly SwarmReservation[],
    current: () => boolean, outcome: TicketCommitOutcome, signal?: AbortSignal,
  ): NonNullable<SwarmRootPatch["shouldCommit"]> {
    if (!issuing.length) return current;
    const { context, view: { paseo } } = root;
    const valid = () => {
      if (this.toolsRevoked(launch)) outcome.failure = "TOOL_DISABLED";
      return !outcome.failure && current();
    };
    const beforeRename = async () => {
      if (context.scanSeq < this.evictedCloseSeq && !await this.verifyScanAgents(paseo, context, signal)) {
        outcome.staleScan = true;
        return false;
      }
      const tasks = new Set(issuing.map(ticket => ticket.taskId));
      if (launch.evaluated) await this.recheckLaunch(paseo, launch, tasks);
      if (!valid()) return false;
      for (const id of tasks) {
        const denial = launchDenial(launch, id);
        if (denial) {
          outcome.failure = denial;
          outcome.narrowed = true;
          return false;
        }
      }
      const nowMs = this.now();
      if (issuing.some(ticket => !ticket.autoDispatch && ticket.expiresAtMs <= nowMs)) {
        outcome.failure = "RESERVATION_UNAVAILABLE";
        return false;
      }
      return true;
    };
    return (phase = "beforeRename") => {
      if (!valid()) return false;
      return phase === "beforeRename" ? beforeRename() : true;
    };
  }

  private async settleMixedTickets(
    root: PreparedRoot, runId: string, launch: LaunchPlan, manual: ReadonlyMap<string, string>, signal?: AbortSignal,
  ) {
    const { localServerId, rootCommanderId } = root.context;
    const current = this.store.getState(localServerId, rootCommanderId);
    if (!current || current.board.runId !== runId) return;
    const tickets = current.reservations.filter(ticket => manual.has(ticket.dispatchId) &&
      ticket.status === "reserved" && !ticket.autoDispatch && !ticket.createNonce);
    if (!tickets.length) return;
    if (!signal?.aborted) await this.recheckLaunch(root.view.paseo, launch, new Set(tickets.map(ticket => ticket.taskId)));
    const invalid = () => {
      if (signal?.aborted) return "CANCELLED";
      if (this.toolsRevoked(launch)) return "TOOL_DISABLED";
      return this.validateRoot(root, signal, true)?.code;
    };
    const denial = (taskId: string) => launchDenial(launch, taskId);
    // Known manual items already have a digest. Only a late downgrade or a
    // revocation needs another write, and all such items settle together.
    if (tickets.every(ticket => ticket.ticketDigest && !denial(ticket.taskId)) && !invalid()) return;
    const outcome: TicketCommitOutcome = {};
    const settle = (failure?: string) => this.store.mutateRoot(localServerId, rootCommanderId, state => {
      if (state.board.runId !== runId) return null;
      const nowMs = Math.max(this.now(), state.updatedAtMs);
      const errors = new Map<string, string>();
      const blocked = failure ?? invalid();
      let issuing = false;
      const reservations = state.reservations.map(ticket => {
        const digest = manual.get(ticket.dispatchId);
        if (!digest || ticket.status !== "reserved" || ticket.autoDispatch || ticket.createNonce) return ticket;
        const error = blocked ?? denial(ticket.taskId) ?? (state.board.status !== "active" ? "RUN_DRAINING" :
          ticket.expiresAtMs <= nowMs ? "RESERVATION_EXPIRED" : undefined);
        if (error) {
          errors.set(ticket.dispatchId, error);
          return { ...ticket, status: "released" as const, releaseReason: "cancelled" as const, updatedAtMs: nowMs };
        }
        if (ticket.ticketDigest) return ticket;
        issuing = true;
        return issueManualTicket(ticket, digest, nowMs);
      });
      if (!issuing && !errors.size) return null;
      const dispatchJobs = state.dispatchJobs?.map(job => {
        const errorCode = errors.get(job.dispatchId);
        if (!errorCode || job.phase !== "manual") return job;
        return { ...job, phase: errorCode === "CANCELLED" ? "cancelled" as const : "failed" as const,
          errorCode, phaseUpdatedAtMs: nowMs };
      });
      if (!issuing) return { reservations, dispatchJobs };
      const eligible = reservations.filter(ticket => manual.has(ticket.dispatchId) &&
        ticket.status === "reserved" && !ticket.autoDispatch && !ticket.createNonce);
      const shouldCommit = this.ticketCommitGuard(root, launch, eligible, () => !invalid(), outcome, signal);
      return { reservations, dispatchJobs, shouldCommit };
    });
    let saved = await settle();
    if (outcome.narrowed && !saved.ok && saved.code === "VERSION_CONFLICT") {
      outcome.failure = undefined;
      saved = await settle();
    }
    if (!saved.ok && !saved.committedOnDisk) {
      // Issuance can lose authorization during rename. Cleanup must outlive the cancelled request.
      await settle(invalid() ?? outcome.failure ?? saved.code);
    }
  }

  private expireUndeliveredTickets(state: SwarmRootRuntimeState, ids: ReadonlySet<string>, deadline: number) {
    return this.store.mutateRoot(state.serverId, state.rootCommanderId, current => {
      if (current.board.runId !== state.board.runId) return null;
      const nowMs = Math.max(deadline, current.updatedAtMs, this.now());
      const expired = new Set<string>();
      const reservations = current.reservations.map(ticket => {
        if (!ids.has(ticket.dispatchId) || ticket.autoDispatch || ticket.createNonce ||
            ticket.status !== "reserved" || ticket.expiresAtMs > nowMs) return ticket;
        expired.add(ticket.dispatchId);
        return { ...ticket, status: "expired" as const, releaseReason: "timeout" as const, updatedAtMs: nowMs };
      });
      if (!expired.size) return null;
      const dispatchJobs = current.dispatchJobs?.map(job =>
        expired.has(job.dispatchId) && job.phase === "manual"
          ? { ...job, phase: "failed" as const, errorCode: "RESERVATION_UNAVAILABLE", phaseUpdatedAtMs: nowMs }
          : job);
      return { reservations, dispatchJobs };
    });
  }

  private async planFromScan(
    root: PreparedRoot, input: SwarmPlanToolInput, launch: LaunchPlan, window: DispatchWindow | undefined,
    source: PlanSource, signal?: AbortSignal, replayRunId?: string,
  ) {
    const { context, view: { paseo } } = root;
    const { localServerId, rootCommanderId, member } = context;
    const commander = member.depth === 0;
    const key = rootKey(localServerId, rootCommanderId);
    if (launch.evaluated) await this.recheckLaunch(paseo, launch);
    const scanCurrent = () => context.scanSeq >= (this.lastCommittedScanSeq.get(key) ?? 0) &&
      !this.closedSince(context);
    const currentRoot = (outcome?: TicketCommitOutcome) => {
      if (this.validateRoot(root, signal, true)) return false;
      if (scanCurrent()) return true;
      if (outcome) outcome.staleScan = true;
      return false;
    };
    if (this.evictedCloseSeq && context.scanSeq >= this.evictedCloseSeq) {
      // Even a fresh list may lag a close that has left the bounded history.
      const agents = await Promise.all([...new Set([rootCommanderId, member.agentId])].map(id =>
        readAgentBounded(paseo, id, signal ?? this.signal)));
      if (signal?.aborted) return fail("ABORTED");
      if (agents.some(agent => !agent || agent.status === "closed" || agent.archivedAt ||
          swarmServerId(paseo, agent.id) !== localServerId)) return fail("FORBIDDEN_ROLE");
    }
    let restage = false;
    let restaged = false;
    const run = (lease?: WorkspaceClaimLease) => this.transact(root, signal, async current => {
      const observed = this.planOccupancy(root, key);
      if (!matchesRun(current, input)) return runConflict(context, current);
      if (current?.corrupted && !input.newRun && !input.resetCorrupted) return fail("SNAPSHOT_CORRUPTED");
      if (replayRunId && current?.board.runId !== replayRunId) return fail("VERSION_CONFLICT");
      const capabilities = this.options.getAgentCapabilities?.(member.agentId);
      const start = !current || !!input.newRun || current.corrupted || current.board.status === "completed";
      if (current && !current.corrupted) {
        const actor = resolveActor(context, current, capabilities);
        if (!actor.bound || (!commander && !actor.leadTaskId)) return fail("FORBIDDEN_ROLE");
        const prior = findSwarmOperation(current.board, actor.agentId, input.operationId);
        if (prior) return replayPlan(observed.view, current, prior, input, Math.max(this.now(), current.updatedAtMs));
        if (replayRunId) return fail("VERSION_CONFLICT");
      }
      if (!commander && start) return fail("FORBIDDEN_ROLE");
      const resuming = !start && current?.board.status === "draining";
      if (resuming && (!commander || source !== "swarm")) return fail("RUN_DRAINING");
      // A completed run can implicitly start another, but its approval belongs to that run only.
      const gate = checkSwarmBriefPlan(current?.board.brief, {
        newRun: start, briefMode: current?.board.briefMode, briefApproval: input.briefApproval,
      });
      if (!gate.ok) {
        // Persist an empty policy-bearing board before rejecting the first required request.
        // Its revision stays zero for the subsequent set_brief. Never replace an active batch.
        if (commander && input.briefApproval === "required" && current?.board.briefMode !== "required" && !current?.corrupted) {
          const saved = await this.requireBrief(root, current, () => currentRoot());
          if (!saved.ok) return saved;
        }
        return gate;
      }
      if (start && current?.board.returnedWorktrees?.length) {
        return fail("INVALID_TRANSITION", "请先用 resolve 的 settle_returned_worktree 结算退回的工作树，再开启新运行。");
      }
      if (current && !current.corrupted && !resuming) {
        const loaded = await this.reconcileLocked(current, observed.view, signal);
        if (!loaded.ok) return loaded;
        const denied = this.validateRoot(root, signal, true);
        if (denied) return denied;
        current = loaded.state;
        if (!scanCurrent()) return STALE_SCAN;
      }
      if (root.missingModels?.length) {
        return { ...fail("UNRESOLVED_MODEL"), missingModels: root.missingModels, hint: missingModelHint(root.missingModels) };
      }
      if (context.swarm.providers.length && !root.catalog.fresh) return fail("CATALOG_STALE");
      if (root.view.providerScopeLimited) return fail("PROVIDER_SCOPE");
      if (input.resetCorrupted && !current?.corrupted) return fail("INVALID_TRANSITION", "当前无需重置，请省略 resetCorrupted。");
      let state = current;
      let resumePatch: SwarmRootPatch | undefined;
      let canResume = () => true;
      if (resuming && current) {
        // Reconcile into the draft too. Even an expired ticket must not produce
        // an intermediate write if the new plan fails validation or loses its CAS.
        const original = current;
        const nowMs = Math.max(this.now(), original.updatedAtMs);
        const projected = projectReconciledState(original, observed.view, nowMs);
        const resumed = resumeRun(projected, this.options.getSettings(), context.team.presetId, nowMs);
        if (!resumed.ok) return resumed;
        const recovery = this.reconciliationPatch(original, observed.view, projected.reservations, nowMs);
        resumePatch = { ...resumed.patch, ...recovery, markReconciled: true };
        state = { ...projected, ...resumed.patch, ...recovery };
        canResume = () => exitsStillValid(original, observed.view, projected.reservations, nowMs);
      }
      if (start) {
        // Stage the first dispatch and the lifecycle change as one durable snapshot.
        const runGeneration = await this.store.nextRunGeneration(localServerId, rootCommanderId, current);
        const nowMs = Math.max(this.now(), current?.updatedAtMs ?? 0);
        const draft = createSwarmBoard({ serverId: localServerId, rootCommanderId, runId: randomUUID(), generation: runGeneration, nowMs });
        if (!draft.ok) return draft;
        state = {
          version: 1, serverId: localServerId, rootCommanderId, runGeneration,
          configGeneration: runConfigGeneration(root),
          board: draft.board, reservations: current?.reservations.filter(item => item.status === "bound") ?? [],
          reconciled: true, corrupted: false, updatedAtMs: nowMs,
        };
      }
      if (!state) return fail("ROOT_NOT_FOUND");
      if (start && root.startPool) {
        state = { ...state, ...initialPool(state.board, context) };
      }
      if (!state.board.poolProtocol && usesPoolFields(input)) {
        return fail("INVALID_TRANSITION", "旧版运行请省略 pool、expectedVersion、claimMode 和 priority。需要工人池时请先结束旧运行。");
      }
      const base = state;
      const expected = current ?? base;
      if (context.scanSeq < this.evictedCloseSeq && !await this.verifyScanAgents(paseo, context, signal)) {
        return STALE_SCAN;
      }
      if (launch.evaluated) await this.recheckLaunch(paseo, launch);
      const denied = this.validateRoot(root, signal, true);
      if (denied) return denied;
      if (!scanCurrent()) return STALE_SCAN;
      // A Lead's native tool capabilities may have changed during reconciliation.
      const actor = resolveActor(context, base, this.options.getAgentCapabilities?.(member.agentId));
      if (!actor.bound || (!commander && !actor.leadTaskId)) return fail("FORBIDDEN_ROLE");
      if (base.board.poolProtocol) {
        const staged = stagePoolPlan(observed, base, actor, input, Math.max(this.now(), base.updatedAtMs), launch);
        if (!staged.ok) return staged;
        const shouldCommit = () => currentRoot() && canResume() &&
          computeSwarmPoolPolicyGeneration(this.options.getSettings().swarmMode) === staged.patch.poolPolicyGeneration;
        // Only a manager resize authorizes a new generation. Commit it with the resize receipt, before scaling.
        const refresh = source === "manager_scale" && commander && base.poolPolicyGeneration === staged.patch.poolPolicyGeneration;
        const save = () => start
          ? this.store.getOrCreateRun(localServerId, rootCommanderId, base.configGeneration, {
            newRun: input.newRun || input.resetCorrupted, initial: staged.patch, shouldCommit,
          })
          : this.store.saveState(expected, { ...resumePatch, ...staged.patch, shouldCommit,
            ...(refresh && { configGeneration: runConfigGeneration(root, true) }),
            context: { actorAgentId: actor.agentId, actorRoleId: actor.roleId,
              action: resuming ? "resume_run" : "enqueue", operationId: input.operationId } });
        const saved = lease ? await lease.commit(projectWorkspaceClaimRoot({ ...base, ...staged.patch }), save) : await save();
        return saved.ok ? poolReceipt(saved.state, observed.view, staged.receipt, false) : saved;
      }
      if (this.toolsRevoked(launch)) {
        if (!launch.compact) return fail("TOOL_DISABLED");
        for (const id of launch.policies.keys()) {
          launch.decisions.set(id, {
            allowed: false, code: "TOOL_DISABLED", reason: "Session tools changed", fallbackToManual: false,
          });
        }
      }
      if (!launch.compact) {
        for (const id of launch.policies.keys()) {
          const denial = launchDenial(launch, id);
          if (denial) return fail(denial);
        }
      }
      const stageAndSave = async () => {
        const staged = stagePlan(observed, base, actor, input, Math.max(this.now(), base.updatedAtMs), launch, !start);
        if (!staged.ok) return staged;
        if (start && current && !current.corrupted && current.board.status !== "completed" &&
            current.board.tasks.some(activeTask)) return fail("INVALID_TRANSITION", "请先结清活跃任务，再用 newRun 开启新运行。");
        const ids = new Set([...staged.tickets.keys(), ...staged.result.dispatches.map(item => item.dispatchId)]);
        const issuing = staged.reservations.filter(ticket => ids.has(ticket.dispatchId));
        const outcome: TicketCommitOutcome = {};
        const shouldCommit = this.ticketCommitGuard(root, launch, issuing, () => currentRoot(outcome) && canResume(), outcome, signal);
        const patch = { ...staged.extensions, board: staged.board, reservations: staged.reservations };
        const save = async () => {
          if (observed !== root) this.pendingPlanViews.set(key, observed.view);
          try {
            if (start) return await this.store.getOrCreateRun(localServerId, rootCommanderId, root.configGeneration, {
              newRun: input.newRun || input.resetCorrupted, shouldCommit, initial: patch,
            });
            this.planScans.set(key, context.scanSeq);
            return await this.store.saveState(expected, {
              ...resumePatch, ...patch, shouldCommit,
              context: { ...resumePatch?.context, actorAgentId: actor.agentId, actorRoleId: actor.roleId },
            });
          } finally {
            this.pendingPlanViews.delete(key);
            this.planScans.delete(key);
          }
        };
        const saved = lease ? await lease.commit(projectWorkspaceClaimRoot({ ...base, ...patch }), save) : await save();
        if (saved.ok) return { ...staged.result, staged, ...journalPosition(saved.state) };
        if (saved.code === "VERSION_CONFLICT" && outcome.staleScan && !saved.committedOnDisk) return STALE_SCAN;
        if (saved.code === "VERSION_CONFLICT" && outcome.failure) {
          restage = launch.compact && !!outcome.narrowed && !restaged;
          return fail(outcome.failure);
        }
        return saved;
      };
      const saved = await stageAndSave();
      if (!restage || lease) return saved;
      restaged = true;
      restage = false;
      return stageAndSave();
    }, "plan");
    const writes = input.tasks?.some(task => task.writePaths?.length && task.isolation !== "worktree") ||
      (input.fanout?.writePaths?.length && input.fanout.isolation !== "worktree");
    const workspaceId = member.workspaceId ?? context.root.workspaceId;
    if (writes && !workspaceId) return fail("CLAIM_INDEX_UNAVAILABLE");
    const targets = [...launch.workspaces.values()].flatMap(check => check.ok ? [check.workspaceId] : []);
    if (writes) targets.push(workspaceId!);
    let saved = await this.withClaimLocks(paseo, localServerId, rootCommanderId, targets, run);
    if (restage) {
      // A workspace lease is single-use. Rebuild its claim projection from the narrowed batch.
      restaged = true;
      restage = false;
      saved = await this.withClaimLocks(paseo, localServerId, rootCommanderId, targets, run);
    }
    if (saved.ok && "poolVersion" in saved && !saved.replayed) {
      await this.scheduler(paseo, localServerId).schedule(key);
      void this.watchdog.notifyRootActivity(key).catch(() => {});
      const current = this.store.getState(localServerId, rootCommanderId);
      if (current?.workerPool && current.board.runId === saved.runId) {
        const receipt = findSwarmOperation(current.board, member.agentId, input.operationId);
        if (receipt) return poolReceipt(current, root.view, receipt, false);
      }
    }
    if (!saved.ok || !("staged" in saved)) return saved;
    const { staged, ...result } = saved;
    // Preflight denials and manual fallbacks never enter the SDK coordinator.
    if (result.results && window && context.swarm.autoDispatchEnabled && input.autoDispatch !== false) {
      for (const item of result.results) {
        if (item.errorCode) this.recordDispatchOutcome(localServerId, item.state, item.errorCode, window);
      }
    }
    if (result.results && staged.jobs.length) {
      const known = result.results.filter(item => item.mode === "manual")
        .map(item => staged.candidates.get(item.taskId)!.dispatchId);
      for (const job of staged.jobs) this.planWindows.set(job.dispatchId, window ?? null);
      try {
        void this.watchdog.notifyRootActivity(key).catch(() => {});
        const outcomes = await this.store.withManualLeases(known, new Set(staged.jobs.map(job => job.dispatchId)),
          () => this.dispatcher(paseo, localServerId).dispatchAll(staged.jobs, signal));
        result.results = result.results.map(item => outcomes.find(next => next.taskId === item.taskId) ?? item);
      } finally {
        for (const job of staged.jobs) this.planWindows.delete(job.dispatchId);
      }
      const manual = new Map<string, string>();
      for (const item of result.results) {
        if (item.mode !== "manual") continue;
        const id = staged.candidates.get(item.taskId)!.dispatchId;
        manual.set(id, ticketHash(staged.tickets.get(id)!));
      }
      if (manual.size) await this.settleMixedTickets(root, result.runId, launch, manual, signal);
    }
    const manualIds = new Set(result.dispatches.map(item => item.dispatchId));
    for (const item of result.results ?? []) {
      if (item.mode === "manual") manualIds.add(staged.candidates.get(item.taskId)!.dispatchId);
    }
    let latest = this.store.getState(localServerId, rootCommanderId);
    let nowMs = this.now();
    // A batch may cross another lease deadline while persisting the first expiry.
    while (latest?.board.runId === result.runId && latest.reservations.some(ticket =>
      manualIds.has(ticket.dispatchId) && ticket.status === "reserved" && !ticket.createNonce &&
      !ticket.autoDispatch && ticket.expiresAtMs <= nowMs)) {
      const expired = await this.expireUndeliveredTickets(latest, manualIds, nowMs);
      if (!expired.ok) {
        void this.watchdog.notifyRootActivity(key).catch(() => {});
        return expired;
      }
      latest = this.store.getState(localServerId, rootCommanderId);
      nowMs = this.now();
    }
    const deliverable = (id: string) => {
      if (latest?.board.runId !== result.runId || latest.board.status !== "active") return;
      const ticket = latest.reservations.find(item => item.dispatchId === id);
      if (ticket?.status === "reserved" && !ticket.createNonce && !ticket.autoDispatch && ticket.expiresAtMs > nowMs) return ticket;
    };
    if (!result.results) result.dispatches = result.dispatches.filter(spec => deliverable(spec.dispatchId));
    for (const [index, item] of result.results?.entries() ?? []) {
      if (item.mode !== "manual") continue;
      const spec = staged.candidates.get(item.taskId)!;
      const value = staged.tickets.get(spec.dispatchId)!;
      const published = deliverable(spec.dispatchId);
      if (published?.ticketDigest !== ticketHash(value)) {
        const job = latest?.dispatchJobs?.find(entry => entry.dispatchId === spec.dispatchId);
        result.results![index] = job && job.phase !== "manual" ? swarmDispatchResult(job)
          : { ...item, state: "failed", errorCode: "RESERVATION_UNAVAILABLE" };
        continue;
      }
      spec.expiresAtMs = published.expiresAtMs;
      if (item.errorCode) {
        result.fallbackReason ??= item.errorCode;
        result.hint = "直派授权不足，请按宿主权限手动创建并订阅，勿提升模式。";
      }
      result.dispatches.push(manualDispatch(spec, value, item.roleId, context.team.presetId, item.errorCode));
    }
    if (latest && latest.board.runId === result.runId) {
      if (hasUnsettledParentAlerts(latest)) {
        await ringParentAlerts(this.doorbell(paseo, localServerId), latest);
      }
      Object.assign(result, journalPosition(latest));
      const observed = this.planOccupancy(root, key);
      result.authoritativeCapacity = computeSwarmAuthoritativeCapacity(capacityInput(observed.view, latest, nowMs));
    }
    void this.watchdog.notifyRootActivity(key).catch(() => {});
    return result;
  }

  // Store lifecycle transitions use internal operation IDs. Reserve the zero
  // length fingerprint namespace (ordinary board commands always have JSON)
  // for caller retries of these two commands across a process restart.
  private async lifecycle(
    root: PreparedRoot, state: SwarmRootRuntimeState, input: SwarmBoardInput, shouldCommit: () => boolean, lease?: WorkspaceClaimLease,
  ) {
    const { serverId, rootCommanderId } = state;
    if (root.context.member.depth !== 0) return fail("FORBIDDEN_ROLE");
    const reset = input.action === "reset_corrupted";
    const operationId = input.operationId!;
    const fingerprint = (reset ? "0:1:" : "0:2:") + input.expectedVersion;
    const prior = findSwarmOperation(state.board, rootCommanderId, operationId);
    if (prior && prior.fingerprint !== fingerprint) return fail("OPERATION_ID_CONFLICT");
    if (prior && (reset || state.board.status === "completed")) return boardResult(state.board, true);
    // The receipt finishes the drain that it began, never a run that was resumed since.
    if ((!prior && input.expectedVersion !== state.board.revision) || (prior && state.board.status === "active")) {
      return swarmVersionConflict("boardRevision", state.board.revision, state.board.status);
    }
    const receipt = { operationId, fingerprint };
    if (!reset && !prior && state.board.status === "completed") return fail("RUN_DRAINING");
    if (!reset && hasUnsettledParentAlerts(state)) {
      return fail("INVALID_TRANSITION", "请先用 events 核对并处理未结告警，再执行 complete_run。");
    }
    const save = () => reset
      ? this.store.resetCorruptedRoot(serverId, rootCommanderId, root.configGeneration, receipt, shouldCommit)
      : this.store.completeRun(serverId, rootCommanderId, prior ? undefined : receipt, shouldCommit);
    const committed = lease ? await lease.commit({
      serverId, rootCommanderId, board: { status: "completed", tasks: [] },
    }, save) : await save();
    if (!committed.ok && committed.code === "INVALID_TRANSITION") {
      return fail("INVALID_TRANSITION", reset ? "仅快照损坏时可重置，请先 read 核对运行。"
        : "请先结清活跃任务和退回的工作树，等待派发与通知处理完成，再执行 complete_run。");
    }
    return committed.ok ? boardResult(committed.state.board, !!prior) : committed;
  }

  async isFormerWorker(paseo: HostPaseoApi, agentId: string, markers: SwarmWorkerMarkers) {
    const serverId = swarmServerId(paseo, agentId);
    if (!serverId || serverId !== swarmServerId(paseo, markers.rootCommanderId)) return false;
    const state = this.store.getState(serverId, markers.rootCommanderId) ??
      await this.store.ensureLoaded(serverId, markers.rootCommanderId, { readOnly: true });
    return workerRunEnded(state, agentId, markers);
  }

  async executeBoardAction(paseo: HostPaseoApi, caller: SwarmCaller, rawInput: unknown, signal?: AbortSignal) {
    if (this.options.needsWorkerBoard?.(caller.id)) return fail("FORBIDDEN_ROLE");
    const parsed = swarmBoardInputSchema.safeParse(rawInput, { reportInput: true });
    if (!parsed.success) return inputFailure(parsed.error.issues);
    return this.trackScan(swarmServerId(paseo, caller.id), caller.id, tracking =>
      this.boardAction(paseo, caller, parsed.data, tracking, signal));
  }

  private async requireBrief(root: PreparedRoot, state: SwarmRootRuntimeState | null, shouldCommit: () => boolean) {
    if (state && state.board.status !== "completed") {
      if (state.board.status !== "active" || state.board.tasks.length) return fail("BRIEF_FROZEN");
      return this.store.saveState(state, { board: { ...state.board, briefMode: "required" }, shouldCommit });
    }
    const { localServerId: serverId, rootCommanderId } = root.context;
    const generation = await this.store.nextRunGeneration(serverId, rootCommanderId, state);
    if (!shouldCommit()) return fail("VERSION_CONFLICT");
    const draft = createSwarmBoard({
      serverId, rootCommanderId, runId: randomUUID(), generation,
      nowMs: Math.max(this.now(), state?.updatedAtMs ?? 0), briefMode: "required",
    });
    if (!draft.ok) return draft;
    return this.store.getOrCreateRun(serverId, rootCommanderId, runConfigGeneration(root), {
      shouldCommit,
      initial: { board: draft.board, reservations: state?.reservations.filter(ticket => ticket.status === "bound") ?? [],
        ...(root.startPool && initialPool(draft.board, root.context)) },
    });
  }

  private async createBrief(
    root: PreparedRoot, input: SwarmBoardInput, previous: SwarmRootRuntimeState | null, shouldCommit: () => boolean,
  ) {
    const { context } = root;
    const startPool = context.swarm.configured.poolEnabled === true;
    if (context.member.depth !== 0) return fail("FORBIDDEN_ROLE");
    const { localServerId: serverId, rootCommanderId } = context;
    const nowMs = Math.max(this.now(), previous?.updatedAtMs ?? 0);
    const generation = await this.store.nextRunGeneration(serverId, rootCommanderId, previous);
    if (!shouldCommit()) return fail("VERSION_CONFLICT");
    const draft = createSwarmBoard({
      serverId, rootCommanderId, runId: randomUUID(), generation, nowMs, briefMode: previous?.board.briefMode ?? "auto",
    });
    if (!draft.ok) return draft;
    const actor = buildSwarmActorFromContext(context, draft.board);
    const result = setSwarmBrief(draft.board, {
      actor, operationId: input.operationId!, expectedVersion: input.expectedVersion!, nowMs, ...briefFields(input)!,
    });
    if (!result.ok) return result;
    const created = await this.store.getOrCreateRun(serverId, rootCommanderId, runConfigGeneration(root, startPool), {
      initial: { board: result.board, reservations: [],
        ...(startPool && initialPool(result.board, context)) }, shouldCommit,
    });
    return created.ok ? {
      ...boardResult(result.board, false), ...journalPosition(created.state), brief: publicBriefSummary(result.board.brief!),
    } : created;
  }

  private async changeFiles(
    state: SwarmRootRuntimeState, context: LiveSwarmContext, actor: SwarmActor, input: SwarmBoardInput,
    lease: WorkspaceClaimLease, nowMs: number, shouldCommit: () => boolean,
  ) {
    const { serverId, rootCommanderId, board } = state;
    const { workspaceId, markers } = context.member;
    const binding = board.claims?.find(item => item.agentId === actor.agentId);
    if (!workspaceId || (binding?.taskId ?? markers.taskId) !== input.taskId ||
        (input.claimId && input.claimId !== binding?.claimId) || actor.agentId === rootCommanderId) return fail("FORBIDDEN_ROLE");
    const target = {
      actor, operationId: input.operationId!, nowMs, taskId: input.taskId!,
      paths: input.paths!, attempt: input.attempt!, expectedVersion: input.expectedVersion!,
    };
    const scope = { ...lease.claimContext(workspaceId), claimId: binding?.claimId, taskWorkspaces: taskWorkspaces(context, state) };
    if (input.action === "release_files") return releaseSwarmFiles(board, target, scope);
    try {
      scope.pathTypes = await lease.pathTypes(workspaceId, target.paths);
    } catch {
      return fail("INVALID_CLAIM_PATH");
    }
    if (!shouldCommit()) return fail("VERSION_CONFLICT");
    const key = rootKey(serverId, rootCommanderId);
    const { result, cache, replayed } = claimSwarmFilesWithReplay(board, target, scope, this.conflictCache.get(key));
    if (!result.ok && result.code === "CLAIM_SCOPE_VIOLATION") {
      const task = board.tasks.find(item => item.taskId === target.taskId);
      if (!task) return result;
      if (!task.claimScopes?.length) {
        const hint = task.writePaths.length
          ? "本任务使用静态 writePaths 授权（无 claimScopes），无需调用 claim_files；claim 任务后可直接写入 writePaths 范围内文件，勿因无 claimScopes 标记 blocked。"
          : "本任务为只读任务（无 writePaths 与 claimScopes），禁止写入或认领文件。";
        return { ...result, hint };
      }
      if (task.writePaths.length) {
        return {
          ...result,
          hint: "请先 read 核对任务的 claimScopes，仅认领 claimScopes 范围内的动态文件；静态 writePaths 内文件无需 claim_files，claim 任务后可直接写入。",
        };
      }
    }
    if (result.ok || !result.conflicts) return result;
    if (replayed) return { ...result, ...this.conflictAudits.get(result.conflicts) };
    // An external holder deliberately omits the path. Record only our own matching request.
    const conflict = result.conflicts[0];
    const path = "requestedPath" in conflict ? conflict.requestedPath
      : target.paths.find(path => findSwarmFileConflicts(board, target.taskId, [path], scope).length);
    const saved = await this.store.saveState(state, {
      shouldCommit,
      context: {
        actorAgentId: actor.agentId, actorRoleId: actor.roleId,
        explicitEvents: [{
          kind: "file_conflict", taskId: target.taskId, attempt: target.attempt,
          path,
          summary: "文件已被认领",
        }],
      },
    }).catch(() => null);
    if (!saved?.ok && !shouldCommit()) return fail("VERSION_CONFLICT");
    const audit = saved?.ok ? { eventSeq: saved.state.journal?.seq ?? 0 }
      : { hint: "文件认领冲突，日志写入失败。请重新读取黑板后使用新的 operationId 重试。" };
    this.conflictCache.set(key, cache);
    this.conflictAudits.set(result.conflicts, audit);
    return { ...result, ...audit };
  }

  private async pullForWorker(root: PreparedRoot, input: SwarmBoardInput, signal?: AbortSignal) {
    const { context, view: { paseo } } = root;
    const { localServerId, rootCommanderId, member } = context;
    const key = rootKey(localServerId, rootCommanderId);
    const operationId = input.operationId!;
    const prepared = await this.transact(root, signal, state => {
      if (!matchesRun(state, input)) return runConflict(observedBoardRoot(root).context, state);
      if (!state?.workerPool || state.corrupted) {
        return { ...fail("VERSION_CONFLICT", "请先 read 核实工人池和当前绑定。旧版运行请按 taskId 认领或更新。"), retry: "read" as const };
      }
      const observed = observedBoardRoot(root).context;
      const actor = resolveActor(observed, state);
      const binding = resolveSwarmWorkerBinding(state, actor.agentId, observed.agentsById, observed.swarm.maxDepth);
      if (!actor.bound || !binding || !member.depth) return fail("FORBIDDEN_ROLE");
      const { worker, workerEpoch } = binding;
      const prior = findSwarmOperation(state.board, actor.agentId, operationId);
      if (input.action === "claim_next") {
        if (!prior && state.board.status === "draining") return fail("RUN_DRAINING");
        if (!prior && worker.workerVersion !== input.expectedVersion) {
          return swarmVersionConflict("workerVersion", worker.workerVersion, worker.state);
        }
      } else {
        const task = state.board.tasks.find(item => item.taskId === input.taskId);
        if (!task || (binding.claim && binding.claim.claimId === input.claimId ? task.taskId !== binding.claim.taskId :
            !task.participations?.some(item => item.claimId === input.claimId && item.agentId === actor.agentId))) {
          return fail("CLAIM_NOT_FOUND");
        }
      }
      return { ok: true as const, actor, worker, workerEpoch };
    }, input);
    if (!prepared.ok) return prepared;
    const { worker, actor, workerEpoch } = prepared;
    const { workerId } = worker;
    // A receipt can expire between the initial lookup and the locked grant.
    const workerVersion = input.action === "claim_next" ? input.expectedVersion! : worker.workerVersion;
    const scheduler = this.scheduler(paseo, localServerId);
    const turn = this.turns.get(actor.agentId);
    const request = { workerId, actor, workerEpoch, operationId };
    const result = await this.pullScope.run({ workerId, workerVersion, operationId, signal }, () =>
      input.action === "claim_next" ? scheduler.claimNextForWorker(key, request) :
        scheduler.doneAndClaimNext(key, { ...request, claimId: input.claimId!, claimVersion: input.expectedVersion!,
          evidence: input.evidence!, progressNote: input.summary }));
    if (!result.ok) return result;
    const state = this.store.getState(localServerId, rootCommanderId);
    if (!state || state.board.runId !== actor.runId) return fail("VERSION_CONFLICT");
    if (!result.replayed) {
      // A welcome turn starts before its first claim. Bind it once, never across done+next.
      if (input.action === "claim_next" && result.claim && turn && !turn.claimId &&
          this.turns.get(actor.agentId) === turn && turn.workerId === workerId && turn.workerEpoch === workerEpoch &&
          turn.turnGeneration === this.turnGenerations.get(actor.agentId)) {
        const scope = this.turnScope(paseo, { id: actor.agentId });
        if (scope?.claimId === result.claim.claimId) {
          turn.claimId = result.claim.claimId;
          turn.deliveryKey = scope.deliveryKey;
          turn.turnGeneration.deliveryKey = scope.deliveryKey;
          await this.bells.get(localServerId)?.bindTurnScope(actor.agentId, turn.openSeq, scope, turn.turnId === null);
        }
      }
      await this.doorbell(paseo, localServerId).withdrawStaleQueuedMessages(rootCommanderId);
      if (input.action === "update" && state.pendingNotifications?.length) {
        await this.recoverWork(root.view, state, signal);
      }
      void this.watchdog.notifyRootActivity(key).catch(() => {});
    }
    const { receipt, claim, status } = result;
    return {
      ...boardResult(state.board, result.replayed), ...journalPosition(state), status, runStatus: state.board.status,
      revision: receipt?.revision ?? state.board.revision, workerId, workerEpoch,
      workerVersion: state.workerPool?.workers.find(row => row.workerId === workerId)?.workerVersion,
      taskId: receipt?.taskId, taskVersion: receipt?.taskVersion, claimId: receipt?.claimId,
      claimVersion: receipt?.claimVersion, nextClaimId: receipt?.nextClaimId, lateProposal: receipt?.lateProposal,
      claim, ...(input.next && { next: claim }),
    };
  }

  private async boardAction(paseo: HostPaseoApi, caller: SwarmCaller, input: SwarmBoardInput, tracking: TrackedScan, signal?: AbortSignal) {
    // A close can force a fresh list inside discovery. Keep the original binding fence across those retries.
    const dropStarted = input.resolution === "drop_task" ? nextSwarmScanSeq() : undefined;
    const context = await this.discoverForTool(paseo, caller, input, tracking, signal);
    if (!context.ok) return context;
    const initial = await this.prepare(paseo, context, { signal });
    return this.withFreshScan(initial, caller, tracking, signal, {
      run: async root => input.action === "claim_next" || (input.action === "update" && input.next)
        ? this.pullForWorker(root, input, signal) : this.boardFromScan(root, dropStarted, caller, input, signal),
    });
  }

  private async boardFromScan(
    root: PreparedRoot, dropStarted: number | undefined, caller: SwarmCaller, input: SwarmBoardInput, signal?: AbortSignal,
  ) {
    const { context, view: { paseo } } = root;
    const { action, resolution } = input;
    const files = action === "claim_files" || action === "release_files";
    const shouldCommit = () => !this.validateRoot(root, signal, false, input) && !this.closedSince(context) &&
      (root.view.context === context || !this.closedSince(root.view.context));
    const run = (lease?: WorkspaceClaimLease) => this.transact(root, signal, async state => {
      if (!matchesRun(state, input)) return runConflict(observedBoardRoot(root).context, state);
      if (state && (action === "complete_run" || (action === "reset_corrupted" && this.enabled()))) {
        return this.lifecycle(root, state, input, shouldCommit, lease);
      }
      if (state?.board.status === "draining") {
        if (!settlesWhileDraining(input)) return fail("RUN_DRAINING");
      } else if (!this.enabled()) return fail("SWARM_INACTIVE");
      if (action === "set_brief" && (!state || state.board.status === "completed")) return this.createBrief(root, input, state, shouldCommit);
      if (!state) return fail("ROOT_NOT_FOUND");
      if (state.corrupted) return fail("SNAPSHOT_CORRUPTED");
      const observed = observedBoardRoot(root);
      const actor = resolveActor(observed.context, state, this.options.getAgentCapabilities?.(caller.id));
      if (!actor.bound) return fail("FORBIDDEN_ROLE");
      if (action === "read") return readBoard(observed, state, actor, input, this.now());
      if (action === "events") return readEvents(observed.context, state, actor, input);
      const nowMs = Math.max(this.now(), state.updatedAtMs);
      if (dropStarted !== undefined && input.taskId) {
        const binding = this.taskBindings.get(rootKey(localServerId, rootCommanderId))?.get(input.taskId);
        if (binding && binding.scanSeq > dropStarted && binding.runId === state.board.runId &&
            binding.attempt === state.board.tasks.find(task => task.taskId === input.taskId)?.attempt) return fail("VERSION_CONFLICT");
      }
      const result = files && lease ? await this.changeFiles(state, observed.context, actor, input, lease, nowMs, shouldCommit)
        : boardWrite(observed, state, actor, input, nowMs);
      if (signal?.aborted) return fail("ABORTED");
      if (!result.ok) return result;
      let committed = state;
      if (!result.replayed) {
        // A ticket deadline revokes creation authority. Neither passing it nor
        // dropping/reassigning the task proves a remote call has settled.
        if ((action === "send_back" || resolution === "reassign_task" || resolution === "drop_task") &&
            state.dispatchJobs?.some(job => job.taskId === input.taskId && holdsSwarmDispatchSlot(job))) {
          return fail("INVALID_TRANSITION", "请等待派发结束，核对当前负责人和 attempt 后再操作。");
        }
        const reservations = "reservations" in result && Array.isArray(result.reservations) ? result.reservations : state.reservations;
        // A dashboard split carries full plan tasks, whose notes the worker tool does not accept.
        const noted = resolution === "split_task" ? stagePoolHandoffs(state, { board: result.board },
          input.tasks!.map((task, index) => ({ ...task, taskId: result.receipt.taskIds![index] }))) : undefined;
        if (noted && !noted.ok) return noted;
        const save = () => this.store.saveState(state, {
          board: result.board, reservations, ...noted?.patch,
          ...notificationPatch(observed.context, state, actor, input, result, reservations, nowMs),
          shouldCommit: () => shouldCommit() && (resolution !== "drop_task" || exitsStillValid(state, root.view, reservations, nowMs)),
        });
        const saved = lease ? await lease.commit(projectWorkspaceClaimRoot({
          ...state, board: result.board, reservations: [...reservations],
        }), save) : await save();
        if (!saved.ok) return saved;
        committed = saved.state;
      }
      const { taskId, taskVersion, messageId, contractKey, contractVersion, attempt, deduplicated, dropped, rulingDecision,
        claimedPaths, alreadyHeldPaths, releasedPaths, returnedBy, reviewedBy, feedback } = result.receipt;
      return {
        ...boardResult(result.board, result.replayed), eventSeq: committed.journal?.seq ?? 0, taskId, taskVersion, attempt,
        ...(rulingDecision && { rulingDecision, revision: result.receipt.revision }),
        ...(committed.workerPool && { claimId: result.receipt.claimId, claimVersion: result.receipt.claimVersion,
          taskIds: result.receipt.taskIds, lateProposal: result.receipt.lateProposal,
          revokedClaimIds: result.receipt.revokedClaimIds, poolVersion: committed.workerPool.poolVersion,
          workerVersion: committed.workerPool.workers.find(row => row.agentId === actor.agentId)?.workerVersion }),
        ...(action === "send_back" && { taskStatus: "pending" as const, returnedBy, reviewedBy, feedback }),
        ...(action === "set_brief" && { brief: publicBriefSummary(result.board.brief!) }),
        ...(files ? { claimedPaths, alreadyHeldPaths, releasedPaths } : { messageId, contractKey, contractVersion, deduplicated, dropped }),
      };
    }, input);
    if (files) {
      const member = context.agentsById.get(caller.id);
      const resident = member && parseSwarmWorkerMarkers(member.labels, member.metadata);
      if (!context.member.workspaceId || (!resident && context.member.markers.taskId !== input.taskId)) return fail("FORBIDDEN_ROLE");
    }
    const ownership = action === "claim" || action === "update" || resolution === "unblock_task";
    if (ownership && context.member.depth && context.liveAgentsById.get(caller.id)?.workspaceProvenanceVerified === false) {
      return fail("FORBIDDEN_ROLE");
    }
    const settle = resolution === "settle_task" || resolution === "cancel_task" || resolution === "settle_returned_worktree" || action === "send_back" || action === "complete_run" || resolution === "drop_task" || resolution === "reassign_task";
    const { localServerId, rootCommanderId } = context;
    // complete_run can be the first action after restart. Reconcile the
    // ledger, then probe frozen IDs before taking any workspace claim lock.
    if (action === "complete_run" && context.member.depth === 0 && !this.validateRoot(root, signal, false, input)) {
      const previous = await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: true });
      if (signal?.aborted) return fail("ABORTED");
      const prior = previous && findSwarmOperation(previous.board, rootCommanderId, input.operationId!);
      const fingerprint = "0:2:" + input.expectedVersion;
      const closingActive = previous?.board.status === "active" && matchesRun(previous, input) && !prior &&
        previous.board.revision === input.expectedVersion;
      if (closingActive && hasUnsettledParentAlerts(previous)) {
        if (previous.board.returnedWorktrees?.length || previous.board.tasks.some(task =>
          task.status === "claimed" || task.status === "in_progress" || task.status === "blocked")) {
          return fail("INVALID_TRANSITION", "请先结清活跃任务和退回的工作树，再执行 complete_run。");
        }
        // Persist the caller receipt on the draining edge. A retry after a crash
        // may then settle the same IDs using the original expectedVersion.
        const drained = await this.transact(root, signal, async state => state === previous
          ? this.store.markDraining(localServerId, rootCommanderId,
            this.drainingGuard(rootKey(localServerId, rootCommanderId), signal, this.settingsSeq, context.root, shouldCommit),
            { operationId: input.operationId!, fingerprint })
          : STALE_SCAN, input);
        if (!drained.ok) return drained;
        await this.doorbell(paseo, localServerId).withdrawStaleQueuedMessages(rootCommanderId);
        return STALE_SCAN;
      }
      if (closingActive) {
        const recovered = await this.recoverFailedWorkers(paseo, previous, signal);
        if (recovered && !recovered.ok) return recovered;
      }
      if (previous?.board.status === "draining" && matchesRun(previous, input) &&
          (prior ? prior.fingerprint === fingerprint : previous.board.revision === input.expectedVersion) &&
          (hasPendingSwarmRuntimeWork(previous) || previous.capacityDeferrals?.length)) {
        const snapshot = await this.transact(root, signal, state => ({ ok: true as const, state }), { action: "read" });
        if (!snapshot.ok) return snapshot;
        if (snapshot.state?.board.status === "draining") await this.recoverWork(root.view, snapshot.state, signal, "explicit");
      }
    }
    const result = !files && !ownership && !settle ? await run()
      : await this.withClaimLocks(paseo, localServerId, rootCommanderId, files ? [context.member.workspaceId!] : [], run);
    if (!result.ok) return result;
    const current = this.store.getState(localServerId, rootCommanderId);
    if (!current || current.board.runId !== result.runId) return result;
    if (action !== "events" && action !== "read" && !("replayed" in result && result.replayed)) {
      await this.doorbell(paseo, localServerId).withdrawStaleQueuedMessages(rootCommanderId);
      // Progress keeps the worker assigned. recoverWork still wakes idle
      // workers with ready tasks without scheduling a host scan for each report.
      const progressOnly = action === "update" && input.status === "in_progress";
      if (current.workerPool && current.board.status === "active" && !progressOnly) {
        this.scheduler(paseo, localServerId).markDirty(rootKey(localServerId, rootCommanderId));
      }
    }
    if (current.board.status === "draining") {
      if (action !== "events") await this.recoverWork(root.view, current, signal);
      return result;
    }
    if (!this.enabled()) return result;
    if (action === "read" || action === "events") {
      if ((context.swarm.peerWakeEnabled || current.deliveryState || current.pendingNotifications) && current.reconciled) {
        const member = routingContext(root.view.context, current).members.find(member => member.agentId === caller.id);
        const rootFailures = caller.id === rootCommanderId && input.kind === "peer_wake";
        if (member && (!input.kind || rootFailures) && "eventSeq" in result && result.eventSeq && !("needsResync" in result && result.needsResync)) {
          const events = new Set("events" in result ? result.events.map(event => event.seq) : []);
          const messages = new Set("messages" in result ? result.messages.map(message => message.messageId) : []);
          const tasks = new Set("tasks" in result ? result.tasks.map(task => task.taskId) : []);
          const contracts = new Set("contracts" in result ? result.contracts.map(contract => contract.contractKey) : []);
          const through = "events" in result ? result.events.at(-1)?.seq : result.eventSeq;
          if (through) await this.doorbell(paseo, localServerId).markAgentRead(rootCommanderId, caller.id, through,
            swarmMemberDeliveryKey(member), event => {
              if (action === "events") return events.has(event.seq) && (!rootFailures ||
                (event.targetAgentId === rootCommanderId && (event.summary?.startsWith("TURN_") || event.summary === "DISPATCH_FAILED")));
              if (event.messageId) return messages.has(event.messageId);
              if (event.contractKey) return contracts.has(event.contractKey);
              if (input.taskId) return input.taskId === event.taskId && tasks.has(input.taskId);
              if (event.kind === "peer_wake") return event.deliveryStatus !== "deferred" ||
                (event.wakeReason !== "stall" && !["TASK_FAILED", "TASK_BLOCKED"].includes(event.summary ?? ""));
              return event.taskId ? tasks.has(event.taskId) : event.kind === "brief" || event.kind === "run_status_changed";
            }, input.taskId, action);
        }
      }
    }
    if (action !== "events") {
      if (!("replayed" in result && result.replayed)) await this.recoverWork(root.view, current, signal);
      await this.watchdog.notifyRootActivity(rootKey(localServerId, rootCommanderId));
    }
    return result;
  }

  private async wakeCommander(paseo: HostPaseoApi, context: DiscoveredRoot, signal: AbortSignal) {
    const { localServerId: serverId, rootCommanderId: id } = context;
    const ref = paseo.agents.ref(id);
    // A reload can interrupt a live turn. Verify the current session first.
    const current = (await boundedRead(() => ref.refresh(), signal, 1_000))?.agent;
    const identity = current && resolveSessionIdentity(current);
    if (current?.id !== id || this.disposed || signal.aborted || ref.address.serverId !== serverId ||
        current.background || current.archivedAt || ("archived" in current && current.archived) ||
        current.workspaceId !== context.root.workspaceId || identity?.kind !== "root-commander" ||
        (identity.parentServerId && identity.parentServerId !== serverId) ||
        !resolveEffectiveTeamConfig({ ...current, settings: this.options.getSettings(), homeDir: this.options.homeDir }).enabled ||
        this.closedSince(context) || !this.enabled()) return false;
    if (!this.ancestorReloads.has(rootKey(serverId, id))) {
      if (current.status !== "closed") return true;
      if (this.turns.has(id) || this.options.getOpenSeq?.(id) !== context.openSeqs?.root) return false;
    }
    await this.loadAncestor(serverId, ref, id, signal, ANCESTOR_RELOAD_TIMEOUT_MS);
    return true;
  }

  // Dashboard writes and member tools share one reload per session, including
  // callers that time out. Opening a session needs the Root lock, so never wait
  // here while holding it. A lost reply can hide an open.
  private async loadAncestor(serverId: string, ref: AgentHandle, id: string, signal: AbortSignal, timeoutMs: number) {
    const key = rootKey(serverId, id);
    let pending = this.ancestorReloads.get(key);
    if (!pending) {
      pending = ref.reload().catch(() => null).finally(() => this.ancestorReloads.delete(key));
      this.ancestorReloads.set(key, pending);
    }
    await boundedRead(() => pending, signal, timeoutMs);
  }

  // A member can be awake while its parents sleep. Prove its binding on the
  // sleeping chain, load the parents from the Commander down, then discover
  // again so that the operation itself runs exactly as it does under live parents.
  private async discoverForTool(
    paseo: HostPaseoApi, caller: SwarmCaller, input: SwarmBoardInput | SwarmPlanToolInput, tracking: TrackedScan,
    signal = this.signal,
  ) {
    const callerSeq = this.options.getOpenSeq?.(caller.id);
    const attempted = new Set<string>();
    let deadline = Infinity;
    for (let refreshes = 0; ;) {
      const sleeping = new Set<string>();
      const context = await this.discover(paseo, caller, { signal, tracking, sleeping });
      if (!context.ok) return context;
      const { localServerId: serverId, rootCommanderId, tree } = context;
      const ancestors = collectSwarmAncestorIds(tree, caller.id).reverse();
      const id = ancestors.find(id => sleeping.has(id) ||
        (!attempted.has(id) && this.ancestorReloads.has(rootKey(serverId, id))));
      if (!id) return context;
      if (attempted.has(id) || Date.now() >= deadline) return fail("COMMANDER_WAKE_FAILED");

      // A reload also restores an archived session and interrupts a live turn.
      // Read the chain directly, then decide without another await.
      const rows = await Promise.all([caller.id, ...ancestors].map(async agentId => {
        const ref = paseo.agents.ref(agentId);
        const agent = (await boundedRead(() => ref.refresh(), signal, 1_000))?.agent;
        return agent?.id === agentId && ref.address.serverId === serverId ? { ref, agent: normalizeAgent(agent) } : null;
      })).catch(() => undefined);
      if (signal.aborted) return fail("ABORTED");
      if (!rows) return fail("COMMANDER_WAKE_FAILED");
      const chain = new Map<string, SwarmHostAgentRecord>();
      for (const row of rows) {
        if (!row || row.agent.archived || row.agent.archivedAt || row.agent.background ||
            row.agent.status === "archived") return fail("FORBIDDEN_ROLE");
        const { agent } = row;
        const listed = context.agentsById.get(agent.id);
        if (!listed || agent.parentAgentId !== listed.parentAgentId || agent.parentServerId !== listed.parentServerId ||
            agent.workspaceId !== listed.workspaceId || agent.cwd !== listed.cwd) return fail("FORBIDDEN_ROLE");
        chain.set(agent.id, agent.id === caller.id ? agent : asAwake(agent));
      }
      const root = chain.get(rootCommanderId)!;
      const markers = parseSwarmAgentMarkers(root.labels, root.metadata);
      if (this.options.getOpenSeq?.(caller.id) !== callerSeq || markers.runId || markers.dispatchId ||
          !resolveEffectiveTeamConfig({ ...root, settings: this.options.getSettings(), homeDir: this.options.homeDir }).enabled) {
        return fail("FORBIDDEN_ROLE");
      }
      const state = this.store.getState(serverId, rootCommanderId);
      if (!matchesRun(state, input)) return runConflict(context, state);
      if (!this.isReady() || (!this.enabled() && !("action" in input && settlesWhileDraining(input)))) return fail("SWARM_INACTIVE");
      if (!state) return fail("ROOT_NOT_FOUND");
      if (state.corrupted) return fail("SNAPSHOT_CORRUPTED");
      applyManualBindings(state, chain);
      if (!resolveActor(context, state).bound || !resolveActor({ ...context, agentsById: chain }, state).bound) {
        return fail("FORBIDDEN_ROLE");
      }
      const target = rows.find(row => row!.agent.id === id)!;
      const openSeq = id === rootCommanderId ? context.openSeqs?.root : context.agentOpenSeqs?.get(id);
      // The list can lag behind a close or an open. Let a fresh scan settle it.
      if (!this.ancestorReloads.has(rootKey(serverId, id)) && (target.agent.status !== "closed" ||
          this.turns.has(id) || this.options.getOpenSeq?.(id) !== openSeq)) {
        if (refreshes++ >= MAX_SCAN_REFRESHES) return fail("COMMANDER_WAKE_FAILED");
        continue;
      }
      attempted.add(id);
      deadline = Math.min(deadline, Date.now() + ANCESTOR_RELOAD_TIMEOUT_MS);
      await this.loadAncestor(serverId, target.ref, id, signal, deadline - Date.now()).catch(() => {});
      if (signal.aborted) return fail("ABORTED");
    }
  }

  private async dashboardRoot(paseo: HostPaseoApi, caller: SwarmCaller | null | undefined,
    scope: Pick<SwarmPoolDetailInput, "serverId" | "rootCommanderId" | "workspaceId" | "runId" | "generation">,
    kind: "detail" | "pool" | "brief" | "finding", signal = this.signal, allowWake = true) {
    if (!caller?.id || caller.id !== scope.rootCommanderId || caller.parentAgentId || caller.background ||
        (caller.openSeq !== undefined && caller.openSeq !== this.options.getOpenSeq?.(caller.id)) ||
        caller.archivedAt || (caller.identity && !caller.identity.isCommander)) return fail("UNAUTHORIZED");
    const { workspaceId } = scope;
    const hostId = swarmServerId(paseo, caller.id);
    const loading = hostId && this.ancestorReloads.has(rootKey(hostId, caller.id));
    const context = await this.discover(paseo, caller, { workspaceId, signal, allowClosedRootRead: allowWake || kind === "detail" });
    if (signal.aborted) return fail("ABORTED");
    if (!context.ok || context.member.depth !== 0 || context.rootCommanderId !== caller.id ||
        (scope.serverId && context.localServerId !== scope.serverId)) {
      return fail(kind === "brief" ? "FORBIDDEN_ROLE" : "UNAUTHORIZED");
    }
    const state = await this.store.ensureLoaded(context.localServerId, context.rootCommanderId, { readOnly: true });
    if (!matchesRun(state, scope)) return fail("VERSION_CONFLICT");
    const sleeping = context.root.status === "closed";
    if (kind !== "brief" && state && (state.corrupted || (kind !== "finding" && (!state.board.poolProtocol || !state.workerPool)) ||
        (!sleeping && !resolveActor(context, state).bound))) {
      return fail("UNAUTHORIZED");
    }
    if ((sleeping || loading) && kind !== "detail") {
      if (!allowWake || state?.corrupted || !this.enabled()) return fail("FORBIDDEN_ROLE");
      const loaded = await this.wakeCommander(paseo, context, signal).catch(() => false);
      if (signal.aborted) return fail("ABORTED");
      if (!loaded) return fail("COMMANDER_WAKE_FAILED");
      const fresh = await this.discover(paseo, caller, { workspaceId, signal, allowClosedRootRead: true });
      if (!fresh.ok || fresh.root.status === "closed") return fail("COMMANDER_WAKE_FAILED");
      if (fresh.localServerId !== context.localServerId || fresh.rootCommanderId !== caller.id ||
          fresh.member.depth !== 0 || (state && !resolveActor(fresh, state).bound)) return fail("UNAUTHORIZED");
      return { ok: true as const, context: fresh, state };
    }
    return { ok: true as const, context, state };
  }

  private async poolManager(paseo: HostPaseoApi, caller: SwarmCaller | null | undefined,
    scope: SwarmPoolDetailInput | SwarmPoolDecideInput | SwarmPoolMutateInput, signal?: AbortSignal) {
    const detail = !("action" in scope || "decision" in scope);
    const finding = "decision" in scope && (scope.decision === "accept_finding" || scope.decision === "reject_finding");
    const access = await this.dashboardRoot(paseo, caller, scope, detail ? "detail" : finding ? "finding" : "pool", signal);
    if (!access.ok) return access;
    const { context, state } = access;
    const approval = "decision" in scope && scope.decision === "approve_authorization" && state?.workerDispatchJobs?.find(job =>
      job.phase === "awaiting_authorization" && (job.workerId === scope.authorizationId || job.leaseId === scope.authorizationId));
    const root = await this.prepare(paseo, context, { workspaceId: scope.workspaceId, signal, allowClosedRootRead: detail },
      approval ? new Set([approval.roleId]) : undefined);
    const denied = this.validateRoot(root, signal, false, undefined, detail);
    if (denied) return denied;
    return { ok: true as const, root, state };
  }

  async mutateSwarmPool(paseo: HostPaseoApi, caller: SwarmCaller | null | undefined,
    input: SwarmPoolMutateInput, signal?: AbortSignal): Promise<SwarmPoolMutateOutput> {
    const parsed = swarmPoolMutateInputSchema.safeParse(input);
    if (!parsed.success) return { ok: false, mode: "rejected", code: "INVALID_INPUT" };
    const data = parsed.data;
    const manager = await this.poolManager(paseo, caller, data, signal);
    if (!manager.ok) return { ok: false, mode: "rejected", code: manager.code };
    const { action, taskId, tasks, expectedVersion, operationId, claimId, attempt, feedback, evidence, priority } = data;
    const scope = { operationId, expectedVersion, runId: manager.state?.board.runId, generation: manager.state?.runGeneration };
    if (action === "enqueue" || action === "scale_pool") {
      const result = await this.submitPlan(paseo, caller!, { ...scope, tasks, pool: data.pool ?? [] },
        action === "scale_pool" ? "manager_scale" : "direct", signal);
      if (!result.ok) return { ok: false, mode: "rejected", code: result.code };
      const pool = this.store.getState(manager.root.context.localServerId, data.rootCommanderId)?.workerPool;
      return { ok: true, mode: "applied", revision: result.revision, replayed: result.replayed,
        poolVersion: pool?.poolVersion, enqueued: tasks?.length ?? 0 };
    }
    if (!manager.state) return { ok: false, mode: "rejected", code: "ROOT_NOT_FOUND" };
    // RPC split accepts the full task shape. The worker tool only admits the scoped subset.
    const result = await this.boardFromScan(manager.root, undefined, caller!, {
      ...scope, taskId, claimId, attempt, feedback, evidence, priority, tasks,
      ...(action === "send_back" ? { action } : { action: "resolve", resolution: action }),
    }, signal);
    if (!result.ok) return { ok: false, mode: "rejected", code: result.code };
    return { ok: true, mode: "applied", revision: result.revision,
      poolVersion: "poolVersion" in result ? result.poolVersion : manager.state.workerPool?.poolVersion,
      replayed: "replayed" in result && result.replayed };
  }

  async decideSwarmPool(paseo: HostPaseoApi, caller: SwarmCaller | null | undefined,
    input: SwarmPoolDecideInput, signal?: AbortSignal): Promise<SwarmPoolDecideOutput> {
    const parsed = swarmPoolDecideInputSchema.safeParse(input);
    if (!parsed.success) return { ok: false, mode: "rejected", code: "INVALID_INPUT" };
    const data = parsed.data;
    const manager = await this.poolManager(paseo, caller, data, signal);
    if (!manager.ok) return { ok: false, mode: "rejected", code: manager.code };
    if (!manager.state) return { ok: false, mode: "rejected", code: "ROOT_NOT_FOUND" };
    const { decision, taskId, expectedVersion, operationId, reason, authorizationId } = data;
    const finding = decision === "accept_finding" || decision === "reject_finding";
    if (finding || decision === "approve_task" || decision === "reject_task") {
      const result = await this.executeBoardAction(paseo, caller!, {
        action: "resolve", expectedVersion, operationId, reason,
        ...(finding ? { resolution: "rule_finding", messageId: data.messageId,
          decision: decision === "accept_finding" ? "accepted" : "rejected" } : { resolution: decision, taskId }),
        runId: manager.state.board.runId, generation: manager.state.runGeneration,
      }, signal);
      if (!result.ok) return { ok: false, mode: "rejected", code: result.code };
      return { ok: true, mode: "applied", revision: result.revision, poolVersion: manager.state.workerPool?.poolVersion,
        replayed: "replayed" in result && result.replayed };
    }
    const { root } = manager;
    const result = await this.transact(root, signal, async state => {
      if (!state?.workerPool || !matchesRun(state, manager.state!.board) || state.board.status !== "active") {
        return fail("VERSION_CONFLICT");
      }
      const actor = resolveActor(root.context, state);
      const nowMs = Math.max(this.now(), state.updatedAtMs);
      const job = state.workerDispatchJobs?.find(item => item.workerId === authorizationId || item.leaseId === authorizationId);
      const pool = state.workerPool;
      const approved = decision === "approve_authorization";
      const receipt = writeSwarmPool(state.board, decision, authorizationInput,
        { actor, operationId, nowMs, authorizationId, expectedVersion, reason }, () => {
          if (expectedVersion !== pool.poolVersion) return { ok: false, code: "VERSION_CONFLICT" };
          if (!job || !pendingAuthorizationWorkerIds(state).has(job.workerId)) {
            return { ok: false, code: "INVALID_TRANSITION" };
          }
          return { ok: true, patch: {} };
        });
      if (!receipt.ok) return receipt;
      if (receipt.replayed) return { ok: true as const, state, replayed: true };
      if (!job) return fail("INVALID_TRANSITION");
      const next: SwarmWorkerDispatchJob = { ...job, phase: approved ? "staged" : "failed", phaseUpdatedAtMs: nowMs,
        workerVersion: job.workerVersion + 1, errorCode: approved ? null : "AUTHORIZATION_REJECTED" };
      if (approved) {
        const binding = currentSwarmWorkerDispatch({ workerPool: pool, workerDispatchJobs: state.workerDispatchJobs! }, job);
        if (!binding || binding.lease.status !== "active") return fail("INVALID_TRANSITION");
        const resolved = root.members.get(job.roleId);
        if (!resolved) return { ok: false as const, code: "ROLE_REMOVED" as const };
        if (!isSwarmMemberDispatchable(resolved)) {
          const missing = missingConfiguredModels(root.members, [job.roleId]);
          return { ...fail("UNRESOLVED_MODEL"), hint: missing.length ? missingModelHint(missing) : "请刷新模型列表或更换模型。" };
        }
        // The host pins the entire create intent to its key. Rotate all derived IDs
        // atomically, including when the previous session opened before authorization failed.
        next.workerEpoch++;
        Object.assign(next, swarmWorkerDispatchIdentity(next));
        next.createNonce = null;
        next.openedWithSwarmTools = false;
        next.presetId = root.context.team.presetId;
        const original = findResolvedPoolCandidateIndex(resolved, job.provider, job.model, root.catalog.providers, root.context.swarm);
        // A changed primary can be reapproved. Never substitute it for a missing alternative.
        if (original === null) {
          if (!isProviderIncludedInSwarm(job.provider, root.context.swarm)) return fail("PROVIDER_SCOPE");
          const configured = resolved.configured.additionalModels?.some(spec =>
            spec.provider === job.provider && spec.model === job.model);
          const needsAlternative = rankSwarmWorkerSeats(state.board, nowMs).some(seat =>
            seat.roleId === job.roleId && seat.parentAgentId === job.parentAgentId &&
            effectiveSwarmSeatCandidate(seat.task, seat.slot) > 1);
          if (configured || needsAlternative) return fail("UNRESOLVED_MODEL");
        }
        const selected = resolveSwarmCandidate(resolved, original ?? 1, root.catalog.providers, root.context.swarm);
        if (!selected.ok) return fail(selected.code);
        next.provider = selected.spec.provider;
        next.model = selected.spec.model;
        next.configDigest = null;
        if (next.provisioningDigest) {
          // The worktree is already provisioned. Its original creation ref is not
          // a base constraint for verification of the pinned checkout.
          delete next.provisioningDigest;
          delete next.baseBranch;
        }
      }
      const workers = pool.workers.map(worker => {
        if (worker.workerId !== job.workerId) return worker;
        const state = worker.state === "unknown" ? "opening" : worker.state;
        return { ...worker, state: approved ? state : "retired" as const, agentId: next.preallocatedAgentId,
          provider: next.provider, model: next.model,
          workerVersion: next.workerVersion, updatedAtMs: nowMs };
      });
      const leases = pool.leases.map(lease => lease.leaseId !== job.leaseId ? lease : approved ?
        { ...lease, agentId: next.preallocatedAgentId, expiresAtMs: nowMs + DEFAULT_SWARM_MANUAL_RESERVATION_TTL_MS }
        : { ...lease, status: "released" as const });
      const desiredByRole = { ...pool.desiredByRole };
      if (!approved) desiredByRole[job.roleId] = Math.max(0, (desiredByRole[job.roleId] ?? 0) - 1);
      const poolPolicyGeneration = computeSwarmPoolPolicyGeneration(root.context.swarm.configured);
      const saved = await this.store.saveState(state, {
        board: receipt.board, workerPool: { ...pool, workers, leases, desiredByRole, poolVersion: pool.poolVersion + 1 },
        ...(approved && {
          configGeneration: runConfigGeneration(root, true), poolPolicyGeneration,
          context: { actorAgentId: actor.agentId, actorRoleId: actor.roleId,
            explicitEvents: [{ kind: "worker_changed", workerId: job.workerId, summary: "authorization_approved" }] },
        }),
        workerDispatchJobs: state.workerDispatchJobs!.map(row => row === job ? next : row),
        shouldCommit: () => !this.validateRoot(root, signal, true) &&
          (!approved || poolPolicyGeneration === computeSwarmPoolPolicyGeneration(this.options.getSettings().swarmMode)),
      });
      return saved.ok ? { ...saved, replayed: false, launch: approved ? next : undefined } : saved;
    }, { action: "resolve" });
    if (!result.ok) return { ok: false, mode: "rejected", code: result.code,
      ...("hint" in result && result.hint && { message: result.hint }) };
    if ("launch" in result && result.launch) {
      const { serverId, rootCommanderId } = result.state;
      await this.dispatcher(paseo, serverId).dispatchWorker(result.launch, this.signal);
      const current = this.store.getState(serverId, rootCommanderId);
      if (!this.disposed && current?.workerPool && current.board.status === "active" && matchesRun(current, result.state.board)) {
        this.scheduler(paseo, serverId).markDirty(rootKey(serverId, rootCommanderId));
      }
    }
    const latest = this.store.getState(result.state.serverId, data.rootCommanderId);
    const current = latest && matchesRun(latest, result.state.board) ? latest : result.state;
    const waiting = decision === "approve_authorization" && current.workerDispatchJobs?.find(job =>
      job.phase === "awaiting_authorization" && (job.workerId === authorizationId || job.leaseId === authorizationId));
    return { ok: true, mode: "applied", revision: result.state.board.revision, replayed: result.replayed,
      poolVersion: current.workerPool?.poolVersion, ...(waiting && { code: waiting.errorCode ?? "MODE_CEILING_UNVERIFIED" }) };
  }

  async getSwarmPoolDetail(paseo: HostPaseoApi, caller: SwarmCaller | null | undefined,
    input: SwarmPoolDetailInput, signal?: AbortSignal): Promise<SwarmPoolDetailOutput> {
    const parsed = swarmPoolDetailInputSchema.safeParse(input);
    const denied = (code: string): SwarmPoolDetailOutput => ({
      ok: false, taskId: parsed.success ? parsed.data.taskId : "invalid", claimMode: "exclusive",
      participants: [], participations: [], code,
    });
    if (!parsed.success) return denied("INVALID_INPUT");
    const manager = await this.poolManager(paseo, caller, parsed.data, signal);
    if (!manager.ok) return denied(manager.code);
    const board = manager.state?.board;
    const task = board?.tasks.find(item => item.taskId === parsed.data.taskId);
    if (!task?.claimMode || !board) return denied("TASK_NOT_FOUND");
    const participants = (board.claims ?? []).filter(row => row.taskId === task.taskId).map(row => {
      const note = row.progressNote ?? row.blocker;
      return {
        claimId: row.claimId, slotId: row.slotId, workerId: row.workerId, agentId: row.agentId, roleId: row.roleId,
        workspaceId: row.workspaceId, status: row.status, updatedAtMs: row.lastProgressAtMs ?? row.claimedAtMs,
        ...(note && { summary: sanitizeSwarmReadableMessage(note, 300) }),
      };
    });
    const participations = task.participations?.map(({ version, workerEpoch, ...entry }) =>
      ({ ...entry, summary: sanitizeSwarmReadableMessage(entry.summary, 300) })) ?? [];
    const output = swarmPoolDetailOutputSchema.safeParse({
      ok: true, taskId: task.taskId, claimMode: task.claimMode, settlement: task.settlement, quorum: task.quorum,
      participants, participations,
      ...(parsed.data.includeLateProposals && { lateProposals: task.lateProposals.map(({ evidence, blocker, ...item }) =>
        ({ ...item, summary: sanitizeSwarmReadableMessage(evidence ?? blocker ?? item.status, 300) })) }),
    });
    return output.success ? output.data : denied("INVALID_SNAPSHOT");
  }

  async decideBrief(paseo: HostPaseoApi, input: SwarmBriefDecisionInput, signal?: AbortSignal, allowWake = true) {
    if (Object.values(input).some(value => typeof value === "string" && detectSensitiveSwarmUrlUserinfo(value))) {
      return fail("SENSITIVE_CONTENT_REJECTED");
    }
    const { rootCommanderId, workspaceId, operationId, expectedVersion, briefVersion, decision } = input;
    const access = await this.dashboardRoot(paseo, { id: rootCommanderId }, input, "brief", signal, allowWake);
    if (!access.ok) return access;
    const { context } = access;
    const root = await this.prepare(paseo, context, { workspaceId, signal });
    return this.transact(root, signal, async state => {
      if (!state || !matchesRun(state, input)) return fail("VERSION_CONFLICT");
      if (!this.enabled()) return fail("SWARM_INACTIVE");
      const actor = resolveActor(context, state);
      const result = decideSwarmBrief(state.board, {
        actor, operationId, expectedVersion, briefVersion, decision, nowMs: Math.max(state.updatedAtMs, this.now()),
      });
      if (!result.ok) return result;
      const settled = !result.replayed && result.board.status === "completed"
        ? settleCompletingPool(state, result.board.updatedAtMs) : {};
      if (!settled) return fail("INVALID_TRANSITION");
      const saved = result.replayed ? { ok: true as const, state } : await this.store.saveState(state, {
        ...settled, board: result.board, context: { action: "decide_brief", actorAgentId: rootCommanderId, actorRoleId: actor.roleId },
        shouldCommit: () => !this.validateRoot(root, signal) && this.enabled(),
      });
      if (!saved.ok) return saved;
      return {
        ok: true as const, boardStatus: result.board.status, revision: result.board.revision, eventSeq: saved.state.journal?.seq ?? 0,
        brief: result.board.brief ? publicBriefSummary(result.board.brief) : null,
      };
    });
  }

  async getWorkspaceBoardSnapshot(
    paseo: HostPaseoApi, rootCommanderId: string, options?: SwarmRootReadOptions & { dashboardVersion?: undefined },
  ): Promise<WorkspaceBoardSnapshot | null>;
  async getWorkspaceBoardSnapshot(
    paseo: HostPaseoApi, rootCommanderId: string, options: SwarmRootReadOptions & { dashboardVersion: 1 },
  ): Promise<(WorkspaceBoardSnapshot & { dashboard: SwarmDashboardProjectionV1 }) | EmptyWorkspaceBoardSnapshot | null>;
  async getWorkspaceBoardSnapshot(
    paseo: HostPaseoApi, rootCommanderId: string, options: SwarmRootReadOptions,
  ): Promise<WorkspaceBoardSnapshot | EmptyWorkspaceBoardSnapshot | null>;
  async getWorkspaceBoardSnapshot(paseo: HostPaseoApi, rootCommanderId: string, options: SwarmRootReadOptions = {}) {
    return this.trackScan(swarmServerId(paseo, rootCommanderId), rootCommanderId,
      tracking => this.readWorkspaceBoard(paseo, rootCommanderId, { ...options, tracking }));
  }

  private async readWorkspaceBoard(
    paseo: HostPaseoApi, rootCommanderId: string, options: DiscoveryOptions, refreshed = false,
  ): Promise<WorkspaceBoardSnapshot | EmptyWorkspaceBoardSnapshot | null> {
    const context = await this.discover(paseo, { id: rootCommanderId }, options);
    if (!context.ok || context.rootCommanderId !== rootCommanderId) return null;
    const { localServerId, swarm } = context;
    const closedRootRead = options.allowClosedRootRead === true && context.root.status === "closed";
    let state = closedRootRead ? null
      : await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: !this.enabled() });
    const dashboardRequested = options.dashboardVersion === 1;
    if (!state && !closedRootRead && (!dashboardRequested || !swarm.active)) return null;
    const root = await this.prepare(paseo, context, options);
    function directoryFor(source: LiveSwarmContext) {
      const agentsById = new Map([[rootCommanderId, source.root]]);
      // A message can reference a former member. Keep title clears separate from panel membership.
      const titleDirectory: WorkspaceBoardDirectory["titleDirectory"] = new Map();
      for (const agent of source.directory.values()) {
        if (agent.background || (agent.parentServerId && agent.parentServerId !== localServerId)) continue;
        titleDirectory.set(agent.id, { id: agent.id, title: agent.title, status: agent.status });
      }
      return { agentsById, titleDirectory };
    }
    const key = rootKey(localServerId, rootCommanderId);
    const canRefresh = !options.scanResult && !refreshed;
    let view = closedRootRead ? sleepingDashboardView(root.view) : root.view;
    if (!state) {
      // Observe sleeping Roots and empty boards under the lock. Only live Roots can publish occupancy or recover work.
      const observed = await this.store.withRootLock(localServerId, rootCommanderId, async () => {
        const saved = await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: true });
        if (saved && !closedRootRead) return saved;
        if (this.validateRoot(root, options.signal, false, undefined, closedRootRead) ||
            this.closedSince(context) || context.scanSeq < (this.lastCommittedScanSeq.get(key) ?? 0)) return null;
        if (saved) return saved;
        if (!dashboardRequested || !this.enabled()) return null;
        const { dashboard } = workspaceDashboard(view, null);
        const authoritativeCapacity = computeSwarmAuthoritativeCapacity({
          ...root.view, currentGeneration: 0, reservations: [], nowMs: this.now(),
        });
        if (!closedRootRead) this.publishEmptyOccupancy(key, root.view);
        return { ...directoryFor(context), pendingWakeupAgentIds: root.view.pendingWakeupAgentIds,
          serverId: localServerId, state: null, summary: null, dashboard, authoritativeCapacity };
      });
      if (!observed || !("board" in observed)) return observed;
      if (!closedRootRead && canRefresh && !options.signal?.aborted) {
        return this.readWorkspaceBoard(paseo, rootCommanderId, options, true);
      }
      state = observed;
    }
    if (closedRootRead) {
      view.liveAgentsById = verifiedLiveAgents(state, view.context);
    } else {
      const result = await this.transact(root, options.signal, state => ({ ok: true as const, state }));
      if (result === STALE_SCAN && canRefresh && !options.signal?.aborted) {
        return this.readWorkspaceBoard(paseo, rootCommanderId, options, true);
      }
      if (!result?.ok || !result.state) return null;
      view = root.view;
      view.pendingWakeupAgentIds = this.views.get(key)?.pendingWakeupAgentIds ?? view.pendingWakeupAgentIds;
      // A watchdog edge can commit immediately after the business snapshot.
      const latest = this.store.getState(localServerId, rootCommanderId);
      state = latest?.board.runId === result.state.board.runId && latest.board.revision === result.state.board.revision
        ? latest : result.state;
    }
    const { pendingWakeupAgentIds } = view;
    const { board } = state;
    const publicProjection = dashboardRequested || options.publicMessagesOnly;
    if ((publicProjection || closedRootRead) && (state.corrupted || (!this.enabled() && board.status !== "draining"))) return null;
    const projection = publicProjection ? workspaceDashboard(view, state) : null;
    const nowMs = this.now();
    const counts: WorkspaceSwarmBoardCounts = {
      total: board.tasks.length, pending: 0, claimed: 0, inProgress: 0, blocked: 0, done: 0, failed: 0, cancelled: 0,
    };
    const workspaces = taskWorkspaces(view.context, state);
    const waitingRefs = createSwarmWaitingRefResolver(board.tasks, board.contracts);
    const claimCounts = new Map<string, number>();
    const isolation = new Map(board.tasks.map(task => [task.taskId, task.isolation]));
    for (const claim of board.fileClaims ?? []) claimCounts.set(claim.taskId, (claimCounts.get(claim.taskId) ?? 0) + 1);
    const tasks = board.tasks.map(task => {
      counts[task.status === "in_progress" ? "inProgress" : task.status]++;
      const owner = task.ownerAgentId && view.liveAgentsById.get(task.ownerAgentId);
      const ownerWorkspaceId = (owner && owner.workspaceId) || null;
      const review = task.reviewHistory?.at(-1);
      const refs = waitingRefs(task.waitingOn, task.taskId);
      return {
        ...taskSummary(task, refs, ownerWorkspaceId ?? workspaces.get(task.taskId) ?? task.workspaceId),
        waitingRefs: refs, attempt: task.attempt,
        blockerSummary: task.blocker ? sanitizeSwarmReadableSummary(task.blocker) : null,
        needsContractReview: task.needsContractReview, ownerWorkspaceId, ownerNavigable: !!ownerWorkspaceId && !ownerExited(view.context, task),
        claimCount: claimCounts.get(task.taskId) ?? 0,
        reviewSummary: review ? {
          returnedBy: review.returnedBy, reviewedBy: review.reviewedBy, feedback: sanitizeSwarmReadableSummary(review.feedback),
          attempt: review.attempt, returnedAtMs: review.returnedAtMs,
        } : null,
      };
    });
    const contracts = board.contracts.slice(-64).map(contract => ({
      // A legacy key can be a host path. Keep the contract row without publishing that identifier.
      contractKey: isSafeSwarmPublicId(contract.contractKey) ? contract.contractKey : "[REDACTED]",
      version: contract.version, status: contract.status,
      summary: sanitizeSwarmReadableMessage(contract.title, 300),
      taskId: contract.taskId ?? null, breaking: contract.breaking, updatedAtMs: contract.updatedAtMs,
    }));
    const fileClaims = (board.fileClaims ?? []).slice(-128).map(claim => ({
      path: claim.path, taskId: claim.taskId, ownerAgentId: claim.ownerAgentId, ownerRoleId: claim.roleId,
      isolation: isolation.get(claim.taskId), workspaceId: claim.workspaceId, claimedAtMs: claim.claimedAtMs,
    }));
    const recentMessages = projection?.recentMessages ?? projectVisibleSwarmMessages(
      routingContext(view.context, state), rootCommanderId, "board",
    ).slice(-50).map(message => ({
      messageId: message.messageId, kind: message.kind, fromAgentId: message.authorAgentId,
      ...swarmMessageReviewFields(message),
      fromRoleId: message.authorRoleId, toAgentId: message.toAgentIds[0] ?? null, toRoleId: message.toRoleIds[0] ?? null,
      ...(message.toTaskId && { toTaskId: message.toTaskId }),
      taskId: message.taskId ?? null, createdAtMs: message.createdAtMs,
      body: message.body,
    }));
    const summary = WorkspaceSwarmBoardSummarySchema.parse({
      snapshotUpdatedAtMs: nowMs, contracts, fileClaims, ...journalPosition(state),
      brief: board.brief ? publicBriefSummary(board.brief) : null,
      runId: board.runId, generation: board.generation, status: board.status, revision: board.revision,
      maxDepth: swarm.maxDepth, authoritativeCapacity: computeSwarmAuthoritativeCapacity(capacityInput(view, state, nowMs)),
      counts, tasks, recentMessages, watchdog: this.evaluate(state, view, nowMs),
    });
    // Panel membership requires a completed binding. Unverified rows still
    // count toward host occupancy but cannot supply a Swarm role or task.
    const { agentsById, titleDirectory } = directoryFor(root.view.context);
    for (const ticket of state.reservations) {
      const id = ticket.boundAgentId;
      if (ticket.status !== "bound" || !id || !view.liveAgentsById.has(id)) continue;
      const member = view.context.agentsById.get(id);
      if (member) agentsById.set(id, member);
    }
    return { summary, state, agentsById, titleDirectory, pendingWakeupAgentIds,
      ...(dashboardRequested && projection && { dashboard: projection.dashboard }) };
  }

  async getWorkspaceBoardSummary(paseo: HostPaseoApi, rootCommanderId: string, options: SwarmRootReadOptions = {}) {
    return (await this.getWorkspaceBoardSnapshot(paseo, rootCommanderId, options))?.summary ?? null;
  }

  async eventPage(
    paseo: HostPaseoApi, input: SwarmEventsInput, signal?: AbortSignal,
  ) {
    const { rootCommanderId, workspaceId, runId, generation, poolProjectionVersion, includeReviewRulings, ...query } = input;
    const options = { signal, workspaceId, allowClosedRootRead: true };
    const context = await this.discover(paseo, { id: rootCommanderId }, options);
    if (!context.ok || context.rootCommanderId !== rootCommanderId || context.member.depth !== 0) return null;
    const state = await this.store.ensureLoaded(context.localServerId, rootCommanderId, { readOnly: true });
    if (!state || state.corrupted || !matchesRun(state, input)) return null;
    if (!await this.isCurrentCommander(paseo, context, options) || !this.isReady() || signal?.aborted) return null;
    if (context.root.status === "closed" && !this.enabled() && state.board.status !== "draining") return null;
    return projectedEventPage(state, query, poolProjectionVersion === SWARM_POOL_PROJECTION_VERSION, includeReviewRulings);
  }

  async changes(
    paseo: HostPaseoApi, input: SwarmChangesInput, signal?: AbortSignal,
    onAgents?: (agentsById: ReadonlyMap<string, { id: string; title?: string | null; status?: string }>,
      serverId: string, summary: WorkspaceSwarmBoardSummary) => void,
  ) {
    const { rootCommanderId, workspaceId, afterSeq, limit, poolProjectionVersion } = input;
    const poolRequested = poolProjectionVersion === SWARM_POOL_PROJECTION_VERSION;
    const snapshot = await this.getWorkspaceBoardSnapshot(paseo, rootCommanderId, {
      workspaceId, signal, allowClosedRootRead: true, dashboardVersion: input.dashboardVersion, publicMessagesOnly: poolRequested,
    });
    if (!snapshot?.state || snapshot.state.corrupted || !matchesRun(snapshot.state, input)) return null;
    const { summary, dashboard, pool } = projectSwarmBoardSnapshot(snapshot, poolProjectionVersion);
    onAgents?.(snapshot.titleDirectory, snapshot.state.serverId, summary);
    const { nextBeforeSeq, ...page } = projectedEventPage(snapshot.state, { afterSeq, limit }, poolRequested, input.includeReviewRulings);
    const { sections, ids } = changedFields(page.events);
    const includeMessages = page.events.some(event =>
      event.kind === "message_posted" || event.kind === "contract_updated" || event.kind === "finding_ruled");
    const { tasks, counts, contracts, fileClaims, recentMessages, authoritativeCapacity, watchdog, brief } = summary;
    return {
      ...page, ...pool, changedSections: [...sections],
      // Workers and file claims can change pending reasons without an event for the waiting task.
      tasks: tasks.filter(task => ids.has(task.taskId) || (pool && task.status === "pending") ||
        (dashboard && task.ownerAgentId !== null && !task.ownerNavigable)),
      counts, contracts, fileClaims, ...(includeMessages && { recentMessages }), authoritativeCapacity, watchdog, brief,
      ...(dashboard && { dashboard }),
    };
  }

  async loadBadgeRuns(serverId: string, roots: readonly string[], signal: AbortSignal) {
    if (this.isReady()) await this.store.loadUnfinishedRoots(serverId, roots, signal);
  }

  badgeRuns(serverId: string) {
    return this.store.listLoadedRoots().filter(state => state.serverId === serverId && !state.corrupted).map(state => {
      const watchdog = this.watchdog.getSummary(rootKey(serverId, state.rootCommanderId));
      return {
        rootCommanderId: state.rootCommanderId, status: state.board.status,
        boundAgentIds: new Set(state.reservations.flatMap(ticket =>
          ticket.status === "bound" && ticket.boundAgentId && ticket.runId === state.board.runId &&
          ticket.generation === state.runGeneration ? [ticket.boundAgentId] : [])),
        blockedTasks: state.board.tasks.filter(task => task.status === "blocked").length,
        warnings: watchdog?.warningCount ?? 0, errors: (watchdog?.errorCount ?? 0) + Number(state.board.brief?.status === "pending"),
      };
    });
  }

  async getRosterSwarmProgress(paseo: HostPaseoApi, rootCommanderId: string, options: SwarmRootReadOptions = {}) {
    const summary = await this.getWorkspaceBoardSummary(paseo, rootCommanderId, options);
    if (!summary) return null;
    return this.rosterProgress(summary);
  }

  rosterProgress(summary: NonNullable<Awaited<ReturnType<SwarmRuntimeService["getWorkspaceBoardSummary"]>>>) {
    const { runId, revision, status, tasks, counts, authoritativeCapacity, watchdog } = summary;
    const owned = tasks.filter(task => task.ownerAgentId && task.status !== "failed" && task.status !== "done");
    return RosterSwarmProgressSchema.parse({
      runId, revision, status,
      leadCount: owned.filter(task => task.allowLeadSpawn && !task.parentTaskId).length,
      helperCount: owned.filter(task => task.parentTaskId).length,
      totalTasks: counts.total, pendingTasks: counts.pending, activeTasks: counts.claimed + counts.inProgress,
      blockedTasks: counts.blocked, doneTasks: counts.done, failedTasks: counts.failed,
      reservedCount: authoritativeCapacity.totalReserved, warningCount: watchdog.warningCount,
      errorCount: watchdog.errorCount, bottleneckReason: watchdog.bottleneckReason,
    });
  }

  getProtectedAgentIdsForRoot(serverId: string, rootCommanderId: string): Set<string> {
    const state = this.store.getState(serverId, rootCommanderId);
    if (!state || state.board.status === "completed") return new Set();
    const key = rootKey(serverId, rootCommanderId);
    const view = this.views.get(key);
    const protectedIds = computeSwarmProtectedAgentIds({
      rootCommanderId, localServerId: serverId, currentGeneration: state.runGeneration, nowMs: this.now(),
      agents: view?.agents ?? [], reservations: state.reservations, liveAgentsById: view?.liveAgentsById,
      poolWorkers: state.workerPool?.workers, workerLeases: state.workerPool?.leases,
      pendingWakeupAgentIds: new Set([
        ...view?.pendingWakeupAgentIds ?? [], ...this.options.getPendingWakeupAgentIds?.(serverId, rootCommanderId) ?? [],
      ]),
    });
    for (const id of this.bells.get(serverId)?.getPendingWakeupAgentIds(rootCommanderId) ?? []) protectedIds.add(id);
    for (const job of state.dispatchJobs ?? []) {
      if (!["failed", "manual", "cancelled", "started"].includes(job.phase)) protectedIds.add(job.preallocatedAgentId);
    }
    for (const claim of state.board.fileClaims ?? []) protectedIds.add(claim.ownerAgentId);
    for (const tree of state.board.returnedWorktrees ?? []) protectedIds.add(tree.ownerAgentId);
    for (const task of state.board.tasks) {
      if (task.ownerAgentId && (activeTask(task) || (task.isolation === "worktree" && task.integrationStatus !== "merged" && !task.dropped))) {
        protectedIds.add(task.ownerAgentId);
      }
    }
    const pendingKeys = new Set(state.pendingNotifications?.flatMap(item => item.needsResync ? [] : [item.deliveryKey]));
    for (const alert of state.criticalAlerts ?? []) pendingKeys.add(alert.deliveryKey);
    for (const ticket of state.reservations) {
      const agentId = ticket.boundAgentId;
      if (ticket.status !== "bound" || !agentId) continue;
      const { runId, generation, dispatchId, taskAttempt } = ticket;
      const deliveryKey = swarmDeliveryKey({ runId, generation, agentId, dispatchId, attempt: taskAttempt ?? 1 });
      if (pendingKeys.has(deliveryKey) || state.deliveryState?.[deliveryKey]?.inFlightMessageId ||
          !state.reconciled || !view || registrationPending(view, ticket, this.now())) protectedIds.add(agentId);
    }
    for (const warning of this.watchdog.getSummary(key)?.warnings ?? []) {
      if (warning.agentId && !this.isClosed(serverId, warning.agentId)) protectedIds.add(warning.agentId);
    }
    return protectedIds;
  }

  getAllProtectedAgentIds(): Set<string> {
    const ids = new Set<string>();
    for (const state of this.store.listLoadedRoots()) {
      for (const id of this.getProtectedAgentIdsForRoot(state.serverId, state.rootCommanderId)) ids.add(id);
    }
    return ids;
  }

  // Worker calls cannot enter a closed Commander's board. Verify a reopen
  // from its read-only directory and retire only that claim's private exit.
  private async verifyWorkerReopen(paseo: HostPaseoApi, agent: SwarmCaller) {
    if (!this.enabled() || agent.background || agent.archivedAt) return;
    const scope = this.turnScope(paseo, agent);
    const rootId = scope?.claimId ? scope.rootId : parseSwarmWorkerMarkers(agent.labels, agent.metadata)?.rootCommanderId;
    if (!rootId || rootId === agent.id) return;
    const options = { signal: this.signal, allowClosedRootRead: true };
    const context = await this.discover(paseo, { id: rootId }, options);
    if (!context.ok || context.root.status !== "closed" || !context.agentsById.has(agent.id) ||
        (agent.parentAgentId && context.agentsById.get(agent.id)?.parentAgentId !== agent.parentAgentId) ||
        (agent.parentServerId && context.localServerId !== agent.parentServerId) ||
        context.localServerId !== swarmServerId(paseo, agent.id) || !await this.isCurrentCommander(paseo, context, options)) return;
    const { localServerId, swarm } = context;
    const { agentsById } = sleepingDashboardContext(context);
    const current = () => !this.disposed && this.enabled() && !this.closedSince(context) &&
      !this.isClosed(localServerId, agent.id, agent.openSeq);
    await this.store.mutateRoot(localServerId, rootId, state => {
      if (!current() || state.board.status !== "active") return null;
      const claim = resolveSwarmWorkerBinding(state, agent.id, agentsById, swarm.maxDepth)?.claim;
      if (!claim || !isActiveSwarmClaim(claim) || (scope?.claimId && scope.claimId !== claim.claimId)) return null;
      const patch: SwarmRootPatch = { shouldCommit: current };
      clearWorkerExit(state, patch, claimDeliveryKey(state, claim), claim, Math.max(state.updatedAtMs, this.now()));
      return patch;
    });
  }

  private async refreshAgent(paseo: HostPaseoApi, agent: SwarmCaller, turn: boolean) {
    if (!this.isReady()) return;
    const context = await this.discover(paseo, agent, { signal: this.signal });
    if (this.disposed) return;
    if (!context.ok) {
      if (context.code === "FORBIDDEN_ROLE") await this.verifyWorkerReopen(paseo, agent);
      return;
    }
    const { localServerId, rootCommanderId } = context;
    if (!await this.store.ensureLoaded(localServerId, rootCommanderId, { readOnly: !this.enabled() })) return;
    const root = await this.prepare(paseo, context, { signal: this.signal });
    if (this.disposed) return;
    if (turn) {
      const current = root.view.watchdogAgents.find(item => item.agentId === agent.id);
      if (current) root.view.watchdogAgents = root.view.watchdogAgents.map(item =>
        item === current ? { ...current, updatedAtMs: this.now() } : item);
    }
    return this.transact(root, this.signal, state => state ? { ok: true as const, state } : null);
  }

  onAgentCreated(paseo: HostPaseoApi, agent: SwarmCaller) {
    // Record create.after synchronously so a scan already awaiting the host cannot prove exit.
    const serverId = swarmServerId(paseo, agent.id);
    if (serverId) this.invalidateRetirement(serverId, agent.id);
    if (serverId && !this.disposed && !agent.background) {
      const observed = new Set([agent.id]);
      for (const state of this.store.listLoadedRoots()) {
        if (state.serverId === serverId) this.observeRegistrations(state, observed);
      }
    }
    return this.refreshAgent(paseo, agent, false);
  }

  // Observe the lifecycle edge before settings or tool attachment can delay the open hook.
  onAgentLifecycleOpened(
    paseo: HostPaseoApi, agentId: string, labels?: SwarmCaller["labels"], metadata?: SwarmCaller["metadata"],
  ) {
    if (this.disposed) return;
    const serverId = swarmServerId(paseo, agentId);
    if (!serverId) return;
    this.invalidateRetirement(serverId, agentId);
    const parentServers = [
      readLabelValue(labels, "paseo.parent-server-id"), metadata?.["paseo.parent-server-id"], metadata?.parentServerId,
    ];
    if (parentServers.some(id => id != null && id !== serverId)) return;
    this.permissions.rootOpened(serverId, agentId);
  }

  onAgentOpened(paseo: HostPaseoApi, agent: SwarmCaller) {
    const serverId = swarmServerId(paseo, agent.id);
    if (serverId) this.invalidateRetirement(serverId, agent.id);
    if (serverId && !agent.background && (!agent.parentServerId || agent.parentServerId === serverId)) {
      const key = rootKey(serverId, agent.id);
      const closed = this.closedAgents.get(key);
      const openSeq = agent.openSeq ?? this.options.getOpenSeq?.(agent.id);
      if (closed && closed.openSeq == null && openSeq == null) this.retireClose(key, closed.scanSeq);
      else if (this.isClosed(serverId, agent.id, openSeq)) return Promise.resolve();
      this.closedWorkerTurns.delete(key);
      this.rememberAgentTitle(paseo, serverId, agent.id, agent.title);
    }
    return this.refreshAgent(paseo, agent, false);
  }

  onAgentTurn(paseo: HostPaseoApi, agent: SwarmCaller) {
    const serverId = swarmServerId(paseo, agent.id);
    if (serverId) this.invalidateRetirement(serverId, agent.id);
    return this.refreshAgent(paseo, agent, true);
  }

  private turnScope(paseo: HostPaseoApi, agent: SwarmCaller, includeWelcome = false) {
    const serverId = swarmServerId(paseo, agent.id);
    if (!serverId || agent.background || this.disposed) return;
    for (const state of this.store.listLoadedRoots()) {
      if (state.serverId !== serverId || state.corrupted || state.board.status === "completed") continue;
      const { rootCommanderId: rootId, runGeneration: generation, board: { runId } } = state;
      if (rootId === agent.id) return { rootId, serverId, deliveryKey: swarmDeliveryKey({ runId, generation, rootCommanderId: rootId }) };
      const worker = state.workerPool?.workers.find(item => item.agentId === agent.id && item.state !== "retired");
      const job = worker && state.workerDispatchJobs?.find(item => item.workerId === worker.workerId);
      if (job?.openedWithSwarmTools && (job.phase === "queued" ||
          (includeWelcome && job.inFlightMessageId === job.initialMessageId))) {
        const claim = state.board.claims?.find(row => row.workerId === job.workerId && row.workerEpoch === job.workerEpoch);
        const deliveryKey = swarmDeliveryKey({ runId, generation, agentId: agent.id,
          dispatchId: claim?.claimId ?? job.workerId, attempt: job.workerEpoch });
        return { rootId, serverId, deliveryKey, workerId: job.workerId, workerEpoch: job.workerEpoch, claimId: claim?.claimId };
      }
      const ticket = state.reservations.find(item => item.status === "bound" && item.boundAgentId === agent.id &&
        item.runId === runId && item.generation === generation);
      if (ticket) {
        const deliveryKey = swarmDeliveryKey({ runId, generation, agentId: agent.id,
          dispatchId: ticket.dispatchId, attempt: ticket.taskAttempt ?? 1 });
        return { rootId, serverId, deliveryKey };
      }
    }
  }

  private consumeEvictedAfter(agentId: string) {
    const count = this.evictedAnonymousTurns.get(agentId);
    if (!count) return;
    if (count === 1) this.evictedAnonymousTurns.delete(agentId);
    else this.evictedAnonymousTurns.set(agentId, count - 1);
  }

  async onAgentTurnBefore(paseo: HostPaseoApi, agent: SwarmCaller, turnId: string | null) {
    const serverId = swarmServerId(paseo, agent.id);
    if (serverId) this.invalidateRetirement(serverId, agent.id);
    if (!serverId || this.disposed || agent.background) return;
    const sessionSeq = agent.openSeq ?? this.options.getOpenSeq?.(agent.id);
    if (this.isClosed(serverId, agent.id, sessionSeq) ||
        (this.options.getOpenSeq && this.options.getOpenSeq(agent.id) !== sessionSeq)) return;
    const scope = this.turnScope(paseo, agent);
    const bell = this.doorbell(paseo, serverId);
    const previous = this.turns.get(agent.id);
    if (turnId !== null) {
      this.evictedAnonymousTurns.delete(agent.id);
    } else if (previous?.turnId === null && previous.remainingAfters !== undefined) {
      // An after reserves its place before any await. Transfer only callbacks
      // still owed, even if an earlier refresh or a queued settlement is pending.
      if (previous.remainingAfters) this.evictedAnonymousTurns.set(agent.id, previous.remainingAfters);
      else this.evictedAnonymousTurns.delete(agent.id);
    }
    const evicted = this.evictedAnonymousTurns.get(agent.id) ?? 0;
    const prior = this.turnGenerations.get(agent.id);
    const ambiguous = turnId === null && agent.openSeq === undefined && !!prior;
    const turnGeneration = nextTurnGeneration(prior, sessionSeq, scope?.deliveryKey);
    this.turnGenerations.set(agent.id, turnGeneration);
    const idleWorker = scope?.workerId && !scope.claimId;
    const openSeq = bell.markTurnStarted(agent.id, {
      ...scope, turnId, deliveryKey: idleWorker ? undefined : scope?.deliveryKey,
      isCurrent: () => this.turnGenerations.get(agent.id) === turnGeneration &&
        (!this.options.getOpenSeq || this.options.getOpenSeq(agent.id) === sessionSeq) &&
        !this.isClosed(serverId, agent.id, sessionSeq) &&
        (!scope || this.turnScope(paseo, agent)?.deliveryKey === turnGeneration.deliveryKey),
    });
    const overlapping = turnId === null && previous?.turnId === null && !previous.afterReceived
      ? Math.min(previous.overlapping + 1, previous.remainingAfters ?? Infinity) : 0;
    // The callback count bounds outstanding work, but cannot identify which turn ended last.
    const changedScope = prior ? prior.deliveryKey !== scope?.deliveryKey || prior.sessionSeq !== sessionSeq
      : this.retiredCloseSeqByAgent.has(rootKey(serverId, agent.id));
    const verifyAnonymous = turnId === null && !!(evicted || overlapping || changedScope);
    const countAfters = evicted > 0 || (verifyAnonymous && scope?.workerId);
    const token = { openSeq, turnId, turnGeneration, startedAtMs: this.now(), verifyAnonymous,
      deliveryKey: scope?.deliveryKey, rootId: scope?.rootId, sessionSeq,
      workerId: scope?.workerId, workerEpoch: scope?.workerEpoch, claimId: scope?.claimId,
      remainingAfters: countAfters ? Math.max(evicted, overlapping) + 1 : undefined,
      overlapping, ambiguous };
    this.turns.set(agent.id, token);
    const result = await this.onAgentTurn(paseo, agent);
    const current = this.turnScope(paseo, agent);
    if (current && this.turns.get(agent.id) === token && (!scope || scope.deliveryKey === current.deliveryKey)) {
      token.deliveryKey = current.deliveryKey;
      turnGeneration.deliveryKey = current.deliveryKey;
      if (turnId === null && current.workerId) {
        const host = this.views.get(rootKey(serverId, current.rootId))?.context.agentsById.get(agent.id)?.snapshot;
        const active = host?.activeTurn;
        if (active?.turnId && active.turnId !== prior?.hostTurnId && active.startedAt &&
            Date.parse(active.startedAt) >= token.startedAtMs) turnGeneration.hostTurnId = active.turnId;
      }
      token.rootId = current.rootId;
      token.workerId = current.workerId;
      token.workerEpoch = current.workerEpoch;
      token.claimId = current.claimId;
      if (!idleWorker) await bell.bindTurnScope(agent.id, openSeq, current, turnId === null);
      // Resolve the origin in the background so a slow host cannot hold up turn.before.
      const cursor = this.store.getState(serverId, current.rootId)?.deliveryState?.[current.deliveryKey];
      const active = this.turns.get(agent.id);
      if (active === token && turnId && cursor?.pausedReason === "user_canceled" &&
          cursor.lastOutcomeTurnId !== turnId && turnGeneration.userMessageAtStopMs === undefined) {
        active.origin = captureSwarmTurnOrigin({
          paseo, agentId: agent.id, serverId, turnId, signal: this.signal,
          isCurrent: () => this.turns.get(agent.id) === token,
        });
      }
    }
    return result;
  }

  private async resumeAfterCompletedTurn(
    agentId: string, scope: { serverId: string; rootId: string; deliveryKey: string },
    cursor: SwarmDeliveryState, currentTurn: () => boolean,
  ) {
    const { serverId, rootId, deliveryKey } = scope;
    await this.store.mutateRoot(serverId, rootId, state => {
      const current = state.deliveryState?.[deliveryKey];
      const view = this.views.get(rootKey(serverId, rootId));
      if (!view || !currentTurn() || !state.reconciled || state.board.status === "completed" ||
          this.turns.has(agentId) || this.bells.get(serverId)?.isStopped(agentId) ||
          current?.pausedReason !== cursor.pausedReason || current.lastOutcomeTurnId !== cursor.lastOutcomeTurnId) return null;
      const member = routingContext(view.context, state).members.find(item => item.agentId === agentId);
      if (!member || swarmMemberDeliveryKey(member) !== deliveryKey) return null;
      return { deliveryState: { ...state.deliveryState, [deliveryKey]: { ...current, pausedReason: null } } };
    });
  }

  private async reportWelcomeFailure(
    paseo: HostPaseoApi, agentId: string, job: SwarmWorkerDispatchJob, currentTurn: () => boolean,
  ) {
    // The hook can precede send() returning and handBack/hold. The initial
    // message is already durable while dispatching, and stays queued on failure.
    const { serverId, rootCommanderId, initialMessageId, workerId, workerEpoch } = job;
    const queue = await boundedRead(() => paseo.agents.ref(agentId).queue.list({ timeout: 2000 }), this.signal, 2000)
      .catch(() => null);
    if (!currentTurn() || !queue?.items.some(item => item.id === initialMessageId)) return;
    const saved = await this.store.mutateRoot(serverId, rootCommanderId, state => {
      if (!currentTurn() || !this.canNotify(state)) return null;
      const patch: SwarmRootPatch = { shouldCommit: currentTurn };
      // One initial message per worker epoch. Its durable alert digest also
      // fences replay after the recipient has read the alert or the plugin reloads.
      stageSwarmParentAlert(state, patch, {
        kind: "dispatch_failed", lastErrorCode: "TURN_START_FAILED", peerWakeRequired: false,
        recipientId: rootCommanderId, progressEpoch: workerEpoch,
        ticket: { ...job, taskId: workerId, taskAttempt: 1, dispatchId: initialMessageId, deliveryOwner: "doorbell" },
      }, this.now());
      return patch.parentAlerts || patch.parentAlertOverflows ? patch : null;
    });
    if (saved.ok) {
      if (!saved.state.reconciled) await this.onAgentTurn(paseo, { id: rootCommanderId });
      await this.doorbell(paseo, serverId).ring(rootCommanderId, rootCommanderId);
    }
  }

  async onAgentTurnAfter(
    paseo: HostPaseoApi, agent: SwarmCaller, turnId: string | null, outcome: TurnOutcome,
  ) {
    const serverId = swarmServerId(paseo, agent.id);
    if (!serverId || this.disposed || agent.background) return;
    // The host does not await the previous after hook before trying the next
    // start. Its rejection can race both refresh() and the old doorbell fence.
    const previous = this.turnGenerations.get(agent.id);
    if (turnId === null && outcome === "failed" && previous?.finishing) {
      await previous.finishing;
      if (this.turnGenerations.get(agent.id) !== previous ||
          this.turnScope(paseo, agent)?.deliveryKey !== previous.deliveryKey) return;
    }
    const before = this.turns.get(agent.id);
    const missingStart = !before && turnId === null && outcome === "failed";
    let scope = this.turnScope(paseo, agent, missingStart);
    // Never take the baseline from the cancellation refresh. By then the user
    // may already have submitted the prompt that should lift this pause.
    const stoppedAt = outcome === "canceled" ? this.now() : undefined;
    const cachedUserAt = stoppedAt !== undefined && scope ? userMessageTime(
      this.views.get(rootKey(serverId, scope.rootId))?.context.agentsById.get(agent.id)?.snapshot.lastUserMessageAt,
    ) : undefined;
    const sessionSeq = agent.openSeq ?? before?.sessionSeq ?? this.options.getOpenSeq?.(agent.id);
    let turnGeneration = before?.turnGeneration ?? this.turnGenerations.get(agent.id);
    const currentTurn = () => !this.disposed && this.turnGenerations.get(agent.id) === turnGeneration &&
      (!this.options.getOpenSeq || this.options.getOpenSeq(agent.id) === sessionSeq) &&
      !this.isClosed(serverId, agent.id, sessionSeq) &&
      (before || !this.retiredCloseSeqByAgent.has(rootKey(serverId, agent.id))) &&
      (!scope || this.turnScope(paseo, agent, missingStart)?.deliveryKey === scope.deliveryKey);
    const wakeWorkerPool = () => {
      if (outcome !== "completed" || !scope?.workerId || !currentTurn() || !this.enabled() ||
          this.bells.get(serverId)?.isStopped(agent.id)) return;
      const state = this.store.getState(serverId, scope.rootId);
      if (state?.board.status === "active" && !state.deliveryState?.[scope.deliveryKey]?.pausedReason) {
        this.scheduler(paseo, serverId).markDirty(rootKey(serverId, scope.rootId));
      }
    };
    if (!currentTurn()) return;
    if (!before && turnGeneration && (!missingStart || this.evictedAnonymousTurns.has(agent.id))) {
      if (turnId === null) this.consumeEvictedAfter(agent.id);
      return;
    }
    if (!before && !scope) {
      // The first hook after restart can precede the Root scan. A label is
      // only a lookup hint. Require the persisted binding before staging a stop.
      if (agent.archivedAt || (turnId === null && outcome === "completed")) return;
      const root = readLabelValue(agent.labels, SWARM_ROOT_LABEL) ?? agent.metadata?.[SWARM_ROOT_LABEL] ??
        agent.parentAgentId ?? agent.id;
      if (typeof root !== "string" || !root || this.store.getState(serverId, root)) return;
      await this.store.ensureLoaded(serverId, root, { readOnly: true });
      if (!currentTurn()) return;
      scope = this.turnScope(paseo, agent, missingStart);
      if (!scope) return;
    }
    if (scope?.workerId && before) {
      if (before.workerId !== scope.workerId || before.workerEpoch !== scope.workerEpoch ||
          before.sessionSeq !== sessionSeq || before.turnId !== turnId) return;
      if (before.claimId !== scope.claimId) {
        this.turns.delete(agent.id);
        await this.bells.get(serverId)?.markTurnEnded(agent.id, "completed", {
          turnId, openSeq: before.openSeq, rootId: before.rootId, deliveryKey: before.deliveryKey,
          claimId: before.claimId, workerEpoch: before.workerEpoch,
        });
        wakeWorkerPool();
        return;
      }
    }
    if (!before && turnId === null && outcome === "completed") return;
    if (before && (before.turnId !== turnId || (before.deliveryKey && before.deliveryKey !== scope?.deliveryKey) ||
        (before.sessionSeq !== undefined && agent.openSeq !== undefined && before.sessionSeq !== agent.openSeq))) return;
    // Count callbacks at ingress, including those waiting behind a slow probe.
    // A replacement token inherits the remainder and owns its own counter.
    if (before?.remainingAfters !== undefined) {
      if (!before.remainingAfters) return;
      before.remainingAfters--;
      while (before.settling) {
        await before.settling;
        if (this.turns.get(agent.id) !== before || !currentTurn()) return;
      }
    }
    const evicted = turnId === null ? this.evictedAnonymousTurns.get(agent.id) ?? 0 : 0;
    const bell = this.doorbell(paseo, serverId);
    const verifyWorkerTurn = before?.verifyAnonymous && !!scope?.workerId;
    if (before && turnId === null && before.overlapping && !evicted && !verifyWorkerTurn) {
      before.overlapping--;
      return;
    }
    if (before?.turnGeneration.finishing) return;
    const release = before && bell.beginTurnSettlement(agent.id, turnId, before.openSeq);
    const releaseCheck = !before && scope && outcome === "canceled"
      ? bell.beginStopCheck(agent.id, scope.rootId, scope.deliveryKey) : undefined;
    let finish: (() => void) | undefined;
    if (before?.turnId) {
      before.turnGeneration.finishing = new Promise(resolve => { finish = resolve; });
    } else if (before && (verifyWorkerTurn || evicted || before.pendingOutcome || before.settledOutcome)) {
      before.settling = new Promise(resolve => { finish = resolve; });
    }
    try {
      let unconfirmed = false;
      if (before && verifyWorkerTurn) {
        // Neither an idle host nor the last anonymous callback proves a failure. Keep the
        // active fence for recheckBusy unless the host identifies this turn's own output.
        const host = await this.inspectAgent(paseo, serverId, agent.id).catch(() => null);
        if (this.turns.get(agent.id) !== before || !currentTurn() || !host || host.archivedAt || host.activeTurn ||
            !["idle", "error"].includes(host.status) || !before.turnGeneration.hostTurnId) return;
      } else if (before && turnId === null) {
        // A late completion may belong to the evicted turn while its successor runs.
        before.afterReceived = !!before.settledOutcome || !evicted;
        if (!before.settledOutcome && (evicted || before.pendingOutcome || before.ambiguous)) {
          const live = await boundedRead(() => paseo.agents.ref(agent.id).refresh(), this.signal, 2000).catch(() => null);
          if (this.turns.get(agent.id) !== before || !currentTurn()) return;
          const host = live?.agent?.id === agent.id ? live.agent : undefined;
          if (host?.status === "running" || before.overlapping) {
            before.pendingOutcome = undefined;
            if (before.overlapping) before.overlapping--;
            if (!evicted) before.remainingAfters = undefined;
            before.afterReceived = false;
            return;
          }
          unconfirmed = !!(evicted || before.pendingOutcome) && !host?.archivedAt &&
            (!host || !["idle", "error", "closed", "archived"].includes(host.status));
        }
        before.afterReceived = !unconfirmed;
      }
      let errorOutputCode: SwarmTurnErrorCode | undefined;
      const canReport = () => !!scope && this.canNotify(this.store.getState(serverId, scope.rootId));
      let replaced = false;
      let startFailed = false;
      let userAtStop: number | undefined;
      if (scope && ((outcome === "canceled" && !evicted && !verifyWorkerTurn) || missingStart)) {
        const host = await readAgentBounded(paseo, agent.id, this.signal);
        if (!currentTurn() || this.turns.get(agent.id) !== before) return;
        // lastSettledTurnId was added after the SDK version we compile against.
        const hasSettlement = host && "lastSettledTurnId" in host;
        const settled = hasSettlement && typeof host.lastSettledTurnId === "string" ? host.lastSettledTurnId : undefined;
        if (outcome === "canceled") {
          const latest = host?.activeTurn ? host.activeTurn.turnId : settled;
          replaced = !!host && !host.archivedAt &&
            (host.nextTurnPending === true || !!(turnId && latest && latest !== turnId));
          // A failed refresh cannot rule out a prompt recorded between the
          // directory scan and Stop. A prompt after Stop is already a resume.
          const observed = userMessageTime(host?.lastUserMessageAt);
          if (cachedUserAt !== undefined && observed !== undefined && stoppedAt !== undefined &&
              (observed === cachedUserAt || observed > stoppedAt)) userAtStop = cachedUserAt;
        } else if (hasSettlement) {
          if (!canReport() || agent.archivedAt || host.archivedAt || host.status !== "error" || host.activeTurn ||
              host.nextTurnPending || !settled || scope.rootId === agent.id) return;
          if (scope.workerId) {
            const { workerId } = scope;
            const job = this.store.getState(serverId, scope.rootId)?.workerDispatchJobs?.find(row => row.workerId === workerId);
            if (!job || job.preallocatedAgentId !== host.id || job.workerEpoch !== scope.workerEpoch ||
                job.createNonce !== host.metadata?.[SWARM_METADATA_KEYS.createNonce] ||
                String(job.workerEpoch) !== agent.metadata?.[PLUGIN_ID + ".swarm-worker-epoch"]) return;
            if (!scope.claimId) return this.reportWelcomeFailure(paseo, agent.id, job, currentTurn);
          }
          turnId = settled;
          startFailed = true;
        } else if (!host || turnGeneration || scope.workerId) {
          // Only a legacy ticket's first cold failure predates settlement IDs.
          return;
        }
      }
      const state = scope && this.store.getState(serverId, scope.rootId);
      const cursor = scope && (!before || before.deliveryKey === scope.deliveryKey)
        ? state?.deliveryState?.[scope.deliveryKey] : undefined;
      // Legacy dispatches still fence a cold stop before the first queue recovery.
      // Changing an existing pause or acting on a resident needs positive turn evidence.
      const verifyCold = !before && !replaced && !startFailed &&
        (scope?.rootId === agent.id || !!scope?.workerId || !!cursor?.pausedReason || outcome === "completed");
      if (verifyCold && (!turnId || !canReport() || !state || agent.archivedAt)) return;
      let claimedAtMs: number | undefined;
      if (!before && scope?.workerId && !replaced) {
        const claim = state?.board.claims?.find(item => item.claimId === scope?.claimId);
        if (!claim || claim.workerId !== scope.workerId || claim.workerEpoch !== scope.workerEpoch ||
            claim.agentId !== agent.id || agent.metadata?.[PLUGIN_ID + ".swarm-worker-epoch"] !== String(claim.workerEpoch)) return;
        claimedAtMs = claim.claimedAtMs;
      }
      // Several anonymous callbacks can settle the same token. Remember whether
      // the cancellation was already present before the first settlement.
      if (before && evicted) before.priorCancellation ??= cursor?.pausedReason === "user_canceled";
      const recovering = cursor && (turnId === null || cursor.lastOutcomeTurnId !== turnId) &&
        (cursor.pausedReason === "turn_failed" || (cursor.pausedReason === "user_canceled" && !!turnId));
      const actionable = () => {
        if (!scope) return false;
        if (scope.rootId === agent.id) return recovering;
        const state = this.store.getState(serverId, scope.rootId);
        if (scope.claimId) return state?.board.claims?.some(claim => claim.claimId === scope?.claimId &&
          claim.workerId === scope?.workerId && claim.workerEpoch === scope?.workerEpoch && claim.agentId === agent.id);
        const ticket = state?.reservations.find(item => item.status === "bound" && item.boundAgentId === agent.id);
        return state?.board.tasks.some(task => task.taskId === ticket?.taskId && task.attempt === (ticket.taskAttempt ?? 1) &&
          activeTask(task) && !task.dropped && !task.awaitingRedispatch);
      };
      if (startFailed) {
        if (!actionable()) return;
        turnGeneration = nextTurnGeneration(turnGeneration, sessionSeq, scope?.deliveryKey);
        this.turnGenerations.set(agent.id, turnGeneration);
      }
      const startedAt = before?.startedAtMs;
      const checkOrigin = !startFailed && recovering && cursor.pausedReason === "user_canceled" && outcome !== "canceled";
      let userContinued: boolean | undefined;
      if (checkOrigin && turnGeneration?.userMessageAtStopMs !== undefined) {
        const host = await readAgentBounded(paseo, agent.id, this.signal);
        if (!currentTurn() || this.turns.get(agent.id) !== before) return;
        const latest = userMessageTime(host?.lastUserMessageAt);
        if (latest !== undefined) userContinued = latest > turnGeneration.userMessageAtStopMs;
      }
      const origin = checkOrigin && before?.origin ? await before.origin : undefined;
      if (origin && (!currentTurn() || this.turns.get(agent.id) !== before)) return;
      let startedByUser = userContinued ?? !!origin?.userMessage;
      const findUserMessage = checkOrigin && userContinued === undefined && !startedByUser;
      let resumeCursor: SwarmDeliveryState | undefined;
      const inspectOutput = (outcome === "completed" || verifyWorkerTurn || findUserMessage) && canReport() &&
        (recovering || actionable()) && (turnId || (startedAt !== undefined && Number.isFinite(startedAt) && startedAt > 0));
      if (verifyCold || inspectOutput) {
        const probe = { paseo, serverId, agentId: agent.id, turnStartedAtMs: startedAt, claimedAtMs,
          turnId: verifyWorkerTurn ? turnGeneration?.hostTurnId : turnId, isCurrent: currentTurn,
          findUserMessage, originCursor: origin?.endCursor,
          claimId: scope?.claimId, workerEpoch: scope?.workerEpoch, signal: this.signal };
        const output = await inspectSwarmTurnOutput(probe);
        if (!currentTurn() || this.turns.get(agent.id) !== before) return;
        if (verifyCold) {
          if (output.turn !== "matched") return;
          // This completion now owns the generation, fencing duplicate callbacks and later reads.
          turnGeneration = { sessionSeq, deliveryKey: scope?.deliveryKey };
          this.turnGenerations.set(agent.id, turnGeneration);
        }
        startedByUser ||= !!output.userMessage;
        if (output.code && (outcome === "completed" || verifyWorkerTurn) && actionable()) {
          outcome = "failed";
          errorOutputCode = output.code;
        }
        // A host completion suffices after failure. Cancellation requires a
        // matching user prompt (agent messages and schedules are tool calls).
        const userTurn = userContinued || (output.turn === "matched" && startedByUser);
        if (recovering && !output.code && output.turn !== "different" && (cursor.pausedReason === "turn_failed" || userTurn)) {
          resumeCursor = cursor;
        }
      }
      if (verifyWorkerTurn && !errorOutputCode) return;
      // Finish the old turn without inspecting its successor's output or
      // claiming a successful user prompt to clear an existing pause.
      if (replaced) outcome = "completed";
      // Unknown host state is not an idle observation. Retain the strongest result
      // on this generation until a later after or the busy probe can settle it.
      if (before?.pendingOutcome && turnOutcomePriority[before.pendingOutcome.outcome] > turnOutcomePriority[outcome]) {
        ({ outcome, errorOutputCode } = before.pendingOutcome);
      }
      if (before && unconfirmed) {
        before.pendingOutcome = { outcome, errorOutputCode };
        return;
      }
      if (before) before.pendingOutcome = undefined;
      const prior = before?.settledOutcome;
      if (!evicted) this.turns.delete(agent.id);
      if (prior && turnOutcomePriority[prior] >= turnOutcomePriority[outcome]) return;
      if (before && evicted) before.settledOutcome = outcome;
      if (outcome === "canceled" && turnGeneration) turnGeneration.userMessageAtStopMs = userAtStop;
      const turn = { ...scope, turnId, openSeq: before?.openSeq, startedByUser, errorOutputCode, startFailed, upgrade: !!prior,
        priorCancellation: before?.priorCancellation,
        isCurrent: () => currentTurn() && (!(errorOutputCode || startFailed) || (canReport() && !!actionable())) };
      // Fence senders synchronously, including the first callbacks after restart.
      if (outcome !== "completed") bell.registerStop(agent.id, outcome, turn);
      releaseCheck?.();
      const result = await this.onAgentTurn(paseo, agent);
      const current = this.turnScope(paseo, agent);
      if (current && currentTurn()) {
        if (outcome === "completed") {
          if (resumeCursor) await this.resumeAfterCompletedTurn(agent.id, current, resumeCursor, currentTurn);
          await bell.markTurnEnded(agent.id, outcome, { ...turn, ...current });
          wakeWorkerPool();
        } else await bell.persistStop(current.rootId, agent.id, current.deliveryKey);
        await this.watchdog.notifyRootActivity(rootKey(current.serverId, current.rootId));
      } else if (!result?.ok && currentTurn()) {
        // A session without a role cannot be scanned as a member, but it did hold a slot.
        for (const [key, view] of this.views) {
          if (view.localServerId !== serverId || !view.agents.some(item => item.agentId === agent.id)) continue;
          view.agents = view.agents.map(item => item.agentId === agent.id ? { ...item, status: "idle" } : item);
          await this.watchdog.notifyRootActivity(key);
        }
      }
      return result;
    } finally {
      if (before && finish) {
        // A successor already excluded this callback when it inherited remainingAfters.
        if (this.turns.get(agent.id) === before) this.consumeEvictedAfter(agent.id);
        before.turnGeneration.finishing = undefined;
        before.settling = undefined;
        finish();
      }
      releaseCheck?.();
      release?.();
    }
  }

  async onAgentPermissionRequested(paseo: HostPaseoApi, agent: SwarmCaller, request: SwarmPermissionRequest) {
    if (this.isReady()) await this.permissions.handle(paseo, agent, request);
  }

  async onAgentPermissionResolved(
    paseo: HostPaseoApi, agent: SwarmCaller, requestId: string, _resolution: SwarmPermissionResolution,
  ) {
    await this.permissions.handle(paseo, agent, requestId);
  }

  private recordTreeClose(serverId: string, agent: SwarmCaller, root: unknown, evidence: CloseEvidence) {
    const self = rootKey(serverId, agent.id);
    const identity = agent.identity ?? resolveSessionIdentity(agent);
    if (identity.isNestedCommander) {
      this.rememberClose(this.treeCloseSeqByOwner, self, evidence);
      return;
    }
    const owners = new Set<string>();
    // Archive events describe the end of the child's membership in its former pool.
    if (isCommanderSwarmPoolChild({ background: agent.background, archivedAt: null, isCommander: identity.isCommander })) {
      if (identity.parentAgentId) owners.add(rootKey(serverId, identity.parentAgentId));
      if (typeof root === "string" && root) owners.add(rootKey(serverId, root));
    }
    // Even a zero-occupancy Root has a registration map after its view is prepared.
    if (this.inFlightScansByRoot.has(self) || this.registrations.has(self) || this.treeCloseSeqByOwner.has(self)) {
      owners.add(self);
    }
    const observe = (context: LiveSwarmContext, pending?: ReadonlySet<string>) => {
      if (context.localServerId === serverId && (context.agentsById.has(agent.id) || pending?.has(agent.id))) {
        owners.add(rootKey(serverId, context.rootCommanderId));
      }
    };
    for (const view of this.views.values()) observe(view.context, view.pendingWakeupAgentIds);
    for (const { view } of this.emptyRootViews.values()) {
      if (view) observe(view.context, view.pendingWakeupAgentIds);
    }
    for (const scans of this.inFlightScansByRoot.values()) {
      for (const scan of scans) if (scan.context) observe(scan.context);
    }
    for (const state of this.store.listLoadedRoots()) {
      if (state.serverId !== serverId) continue;
      if (state.rootCommanderId === agent.id || state.board.tasks.some(task => task.ownerAgentId === agent.id) ||
          state.reservations.some(ticket => ticket.boundAgentId === agent.id || ticket.parentAgentId === agent.id ||
            ticket.reuseAgentId === agent.id)) owners.add(rootKey(serverId, state.rootCommanderId));
    }
    // Unrelated top-level sessions must not displace evidence for observed trees.
    for (const key of owners) this.rememberClose(this.treeCloseSeqByOwner, key, evidence);
  }

  async onAgentEnded(paseo: HostPaseoApi, agent: SwarmCaller, archived = false) {
    if (this.disposed || agent.background) return;
    const serverId = swarmServerId(paseo, agent.id);
    if (!serverId) return;
    this.invalidateRetirement(serverId, agent.id);
    const foreignParent = agent.parentServerId && agent.parentServerId !== serverId;
    const openSeq = this.options.getOpenSeq?.(agent.id);
    if (openSeq != null && agent.openSeq != null && openSeq !== agent.openSeq) return;
    const endedSeq = agent.openSeq ?? openSeq;
    const agentKey = rootKey(serverId, agent.id);
    const previous = this.closedAgents.get(agentKey);
    if (previous?.openSeq != null && endedSeq != null && previous.openSeq > endedSeq) return;
    const turn = this.turns.get(agent.id);
    if (turn?.sessionSeq != null && endedSeq != null && turn.sessionSeq > endedSeq) return;
    // A local session with a remote parent still registered local turn hooks.
    // Its close carries no authority over a Swarm binding or reservation.
    if (foreignParent && (!this.turnGenerations.has(agent.id) || turn?.rootId || this.turnScope(paseo, agent))) return;
    // The bounded close history fences late hooks. Both turn counters allocate
    // globally unique tokens, so deleting them also invalidates in-flight probes.
    this.turns.delete(agent.id);
    this.turnGenerations.delete(agent.id);
    this.evictedAnonymousTurns.delete(agent.id);
    this.bells.get(serverId)?.forgetAgent(turn?.rootId ?? agent.id, agent.id);
    const scanSeq = nextSwarmScanSeq();
    const evidence = { scanSeq, atMs: this.now() };
    if (!foreignParent) this.activeCloseSeqs.set(agentKey, scanSeq);
    this.retiredCloseSeqByAgent.delete(agentKey);
    this.closedAgents.delete(agentKey);
    const interrupted = archived || !!agent.archivedAt || !!turn || previous?.interrupted;
    this.closedAgents.set(agentKey, { openSeq: endedSeq, interrupted, ...evidence });
    this.trimClosedAgents();
    if (foreignParent) return;
    const root = readLabelValue(agent.labels, SWARM_ROOT_LABEL) ?? agent.metadata?.[SWARM_ROOT_LABEL];
    noteSwarmCloseBoundary();
    this.recordTreeClose(serverId, agent, root, evidence);
    this.emptyRootViews.delete(agentKey);
    if (this.inFlightScansByRoot.has(agentKey)) this.recordScanFence(agentKey, scanSeq);
    const isCloseStale = () => {
      const current = this.options.getOpenSeq?.(agent.id);
      return this.activeCloseSeqs.get(agentKey) !== scanSeq || (current != null && (endedSeq == null || current > endedSeq));
    };
    try {
      await this.permissions.cancel(serverId, agent.id, paseo, typeof root === "string" ? root : undefined);
      if (typeof root === "string" && this.isReady() && this.options.getSettings().enabled) {
        await this.store.ensureLoaded(serverId, root, { readOnly: true });
      } else if (!agent.parentAgentId && this.enabled() && !this.store.getState(serverId, agent.id)) {
        await this.store.loadUnfinishedRoots(serverId, [agent.id], this.signal);
      }
      await this.finishAgentClose(paseo, serverId, agent, archived, isCloseStale);
    } finally {
      if (this.activeCloseSeqs.get(agentKey) === scanSeq) this.activeCloseSeqs.delete(agentKey);
      this.trimClosedAgents();
    }
  }

  private async retainSleepingWorker(
    paseo: HostPaseoApi, state: SwarmRootRuntimeState, id: string, isCloseStale: () => boolean,
  ) {
    const { serverId, rootCommanderId } = state;
    if (this.closedAgents.get(rootKey(serverId, id))?.interrupted ||
        !state.workerPool?.workers.some(worker => worker.agentId === id && (worker.assignment || worker.state === "idle"))) return false;
    const key = rootKey(serverId, rootCommanderId);
    if (!this.views.has(key)) {
      const observed = await this.discover(paseo, { id: rootCommanderId },
        { signal: this.signal, allowClosedRootRead: true }).catch(() => null);
      if (!observed?.ok || observed.localServerId !== serverId || isCloseStale()) return false;
      const context = observed.root.status === "closed" ? sleepingDashboardContext(observed) : observed;
      return !!sleepingWorker(context, state, id);
    }
    const host = await readAgentBounded(paseo, id, this.signal);
    const view = this.views.get(key);
    const current = this.store.getState(serverId, rootCommanderId);
    if (this.disposed || isCloseStale() || host?.status !== "closed" || !view || !current ||
        swarmServerId(paseo, id) !== serverId) return false;
    const row = normalizeAgent(host);
    const binding = sleepingWorker(view.context, current, id, row);
    if (!binding || (binding.claim && await this.interruptedOwner(paseo, current, binding.claim)) ||
        this.disposed || isCloseStale()) return false;
    this.keepSleeper(view, id, row);
    return true;
  }

  // An old run has no worker pool. An awake Helper still answers to its sleeping
  // Lead, so the Lead keeps its seat until its last Helper leaves.
  private async retainSleepingLead(
    paseo: HostPaseoApi, { serverId, rootCommanderId, reservations }: SwarmRootRuntimeState, id: string, isCloseStale: () => boolean,
  ) {
    if (id === rootCommanderId || !reservations.some(ticket => ticket.status === "bound" && ticket.parentAgentId === id)) return [];
    const observed = await this.discover(paseo, { id: rootCommanderId }, { signal: this.signal, allowClosedRootRead: true })
      .catch(() => null);
    const host = await readAgentBounded(paseo, id, this.signal);
    const state = this.store.getState(serverId, rootCommanderId);
    if (!observed?.ok || observed.localServerId !== serverId || observed.rootCommanderId !== rootCommanderId ||
        host?.status !== "closed" || swarmServerId(paseo, id) !== serverId || !state || this.disposed || isCloseStale()) return [];
    const directory = new Map([[id, normalizeAgent(host)]]);
    applyManualBindings(state, directory);
    const row = directory.get(id)!;
    const tasks = helperTasks(observed, state, id, row);
    const view = this.views.get(rootKey(serverId, rootCommanderId));
    if (tasks.length && view) this.keepSleeper(view, id, row);
    return tasks;
  }

  // Preserve already queued notices and fence the previous live scan.
  private keepSleeper(view: RootView, id: string, row: SwarmHostAgentRecord) {
    this.recordScanFence(rootKey(view.localServerId, view.rootCommanderId), nextSwarmScanSeq());
    const agentsById = new Map(view.context.agentsById);
    agentsById.delete(id);
    view.context = { ...view.context, agentsById, directory: new Map(view.context.directory).set(id, row) };
    view.liveAgentsById.delete(id);
    view.agents = view.agents.filter(item => item.agentId !== id);
    view.watchdogAgents = view.watchdogAgents.filter(item => item.agentId !== id);
  }

  private async finishAgentClose(
    paseo: HostPaseoApi, serverId: string, agent: SwarmCaller, archived: boolean, isCloseStale: () => boolean,
  ) {
    if (this.disposed || isCloseStale()) return;
    const markers = parseSwarmAgentMarkers(agent.labels, agent.metadata);
    // A child may close between native creation and the first directory scan.
    // The close hook is then the only observation that can release its ticket.
    const endedTicket = (ticket: SwarmReservationLedger[number]) => ticket.status === "reserved" &&
      ticket.dispatchId === markers.dispatchId && ticket.runId === markers.runId && ticket.taskId === markers.taskId &&
      ticket.parentAgentId === agent.parentAgentId && !!ticket.createNonce && markers.createNonce === ticket.createNonce;
    for (const loaded of this.store.listLoadedRoots()) {
      if (loaded.serverId !== serverId) continue;
      const { rootCommanderId } = loaded;
      const key = rootKey(serverId, rootCommanderId);
      const view = this.views.get(key);
      const tracked = loaded.reservations.some(ticket => ticket.boundAgentId === agent.id || ticket.parentAgentId === agent.id ||
        endedTicket(ticket) || ticket.reuseAgentId === agent.id)
        || loaded.workerPool?.workers.some(worker => worker.agentId === agent.id)
        || loaded.parentAlerts?.some(alert => alert.sourceAgentId === agent.id || alert.recipientId === agent.id)
        || loaded.board.tasks.some(task => task.ownerAgentId === agent.id) || view?.agents.some(item => item.agentId === agent.id);
      if (!tracked && agent.id !== rootCommanderId) continue;
      const endedWorkers = loaded.workerDispatchJobs?.some(job => job.phase === "failed" && job.preallocatedAgentId === agent.id)
        ? await this.dispatcher(paseo, serverId).probeFailedWorkers(loaded, this.signal, agent.id) : [];
      if (agent.id === rootCommanderId && !archived && !agent.archivedAt) {
        // The close hook has no reason. Idle cleanup leaves a resumable host
        // record. A failed lookup also cannot prove that the run was deleted.
        const snapshot = await readClaimRecord("agent", agent.id,
          () => paseo.agents.ref(agent.id).refresh(), this.signal).catch(() => undefined);
        if (this.disposed || isCloseStale()) return;
        const current = snapshot?.agent;
        if (snapshot === undefined || (current?.id === agent.id && sleepingCommander(current))) {
          this.recordScanFence(key, nextSwarmScanSeq());
          this.views.delete(key);
          this.bells.get(serverId)?.suspendRoot(rootCommanderId);
          if (!this.permissionChecks.has(key)) this.watchdog.removeRoot(key);
          continue;
        }
      }
      if (!archived && await this.retainSleepingWorker(paseo, loaded, agent.id, isCloseStale)) continue;
      const helpers = archived ? [] : await this.retainSleepingLead(paseo, loaded, agent.id, isCloseStale);
      // Working Helpers will wake this Lead. An interrupted turn, or a Lead that
      // nobody will wake, is still reported like any other exit.
      if (helpers.some(activeTask) && !this.closedAgents.get(rootKey(serverId, agent.id))?.interrupted) continue;
      const seated = helpers.length > 0;
      // A close can be the first host event after restart. Inspect the remaining
      // directory before locking so an absent cache cannot retire a live Lead.
      let coldContext: LiveSwarmContext | undefined;
      const incomplete = !view || loaded.reservations.some(ticket => ticket.status === "bound" && ticket.boundAgentId &&
        ticket.boundAgentId !== agent.id && !view.context.agentsById.has(ticket.boundAgentId));
      if (incomplete && agent.id !== rootCommanderId && this.canNotify(loaded) &&
          loaded.reservations.some(ticket => ticket.status === "bound" && ticket.boundAgentId === agent.id)) {
        const observed = await this.discover(paseo, { id: rootCommanderId }, { signal: this.signal }).catch(() => null);
        if (observed?.ok && observed.localServerId === serverId && observed.rootCommanderId === rootCommanderId) {
          coldContext = observed;
        }
      }
      await this.store.withRootLock(serverId, rootCommanderId, async () => {
        const state = this.store.getState(serverId, rootCommanderId);
        if (this.disposed || isCloseStale() || !state || state.corrupted ||
            state.board.runId !== loaded.board.runId || state.runGeneration !== loaded.runGeneration) return;
        const nowMs = Math.max(this.now(), state.updatedAtMs);
        const rootClosed = agent.id === rootCommanderId;
        const affected = (job: SwarmDispatchJob) => !seated &&
          (rootClosed || job.preallocatedAgentId === agent.id || job.parentAgentId === agent.id);
        const uncertain = new Set(state.dispatchJobs?.filter(job => affected(job) &&
          holdsSwarmDispatchSlot(job)).map(job => job.dispatchId));
        const alerts: SwarmRuntimePrivateState = {};
        // Shutdown closes sessions concurrently. A paused worker also exits
        // through this path, keeping its original pause reason on the cursor.
        const claim = state.board.claims?.find(item => item.agentId === agent.id && isActiveSwarmClaim(item));
        const claimKey = claim && claimDeliveryKey(state, claim);
        const cursor = claimKey ? state.deliveryState?.[claimKey] : undefined;
        const interrupted = !archived && this.closedAgents.get(rootKey(serverId, agent.id))?.interrupted;
        if (!rootClosed && this.canNotify(state) &&
            ((claim && (interrupted || cursor?.pausedReason)) || !this.isClosed(serverId, rootCommanderId))) {
          const peerWakeEnabled = notificationPolicy(state.board, resolveSwarmModeState(this.options.getSettings().swarmMode, nowMs));
          const live = this.views.get(key)?.context;
          const context = coldContext && (!live || coldContext.scanSeq > live.scanSeq) ? coldContext : live;
          stageEndedAlerts(state, context, agent.id, alerts, peerWakeEnabled, nowMs);
        }
        let ledger: SwarmReservationLedger = state.reservations;
        for (const ticket of state.reservations) {
          if (seated || uncertain.has(ticket.dispatchId)) continue;
          if (ticket.boundAgentId === agent.id || endedTicket(ticket) || (ticket.status === "reserved" &&
              (ticket.reuseAgentId === agent.id || ticket.parentAgentId === agent.id))) {
            ledger = releaseSwarmReservation(ledger, { dispatchId: ticket.dispatchId, reason: "ended", nowMs }).ledger;
          }
        }
        const closed = new Set(state.reservations.filter(ticket => !seated && ticket.boundAgentId === agent.id)
          .map(ticket => swarmDeliveryKey({ runId: ticket.runId, generation: ticket.generation, agentId: agent.id,
            dispatchId: ticket.dispatchId, attempt: ticket.taskAttempt ?? 1 })));
        if (rootClosed) closed.add(swarmDeliveryKey({ runId: state.board.runId, generation: state.runGeneration, rootCommanderId }));
        let delivery = state.deliveryState;
        if (interrupted && claimKey && !cursor?.pausedReason) {
          delivery = { ...delivery, [claimKey]: {
            ...cursor ?? initialSwarmDeliveryState(state.journal?.seq ?? 0), pausedReason: "closed",
          } };
        }
        let publishedSeq: number | undefined;
        const retired = retireFailedSwarmWorkers(state, endedWorkers, nowMs);
        if (retired || delivery !== state.deliveryState || ledger !== state.reservations || uncertain.size || hasUnsettledParentAlerts(alerts) ||
            (rootClosed && hasPendingSwarmRuntimeWork(state))) {
          const saved = await this.store.saveState(state, {
            ...alerts, ...retired,
            ...(state.capacityDeferrals && { capacityDeferrals: state.capacityDeferrals.filter(item =>
              !rootClosed && !closed.has(item.deliveryKey)) }),
            ...(state.criticalAlerts && { criticalAlerts: state.criticalAlerts.filter(alert =>
              !rootClosed && !closed.has(alert.deliveryKey)) }),
            ...(state.pendingNotifications && { pendingNotifications: state.pendingNotifications.filter(item =>
              !rootClosed && (item.needsResync || !closed.has(item.deliveryKey))) }),
            ...(delivery && { deliveryState: Object.fromEntries(Object.entries(delivery)
              .filter(([key, cursor]) => cursor.inFlightMessageId || cursor.queuedWithdrawals?.length ||
                (!rootClosed && !closed.has(key)))) }),
            ...(state.dispatchJobs && { dispatchJobs: state.dispatchJobs.map(job => {
              if (!affected(job)) return job;
              if (uncertain.has(job.dispatchId)) {
                return { ...job, phase: "outcome_unknown" as const, errorCode: "PARENT_CLOSED", phaseUpdatedAtMs: nowMs,
                  ...(job.errorCode === "SEND_REJECTED" && { initialSendRefused: true as const }) };
              }
              return ["staged", "waiting_dependency", "workspace_ready"].includes(job.phase)
                ? { ...job, phase: "cancelled" as const, phaseUpdatedAtMs: nowMs } : job;
            }) }),
            reservations: ledger, shouldCommit: () => !isCloseStale(),
          });
          if (!saved.ok) {
            if (saved.committedOnDisk) {
              console.warn("Swarm close rollback failed. Retained committed release.", saved.code);
              return;
            }
            if (saved.code === "VERSION_CONFLICT" && isCloseStale()) return;
            throw new Error(saved.code);
          }
          // The store guards rename itself. Also cover a newer open queued
          // between its publication and this continuation under the same lock.
          if (isCloseStale()) {
            const restored = await this.store.restoreState(saved.state, state);
            if (!restored.ok) throw new Error(restored.code);
            return;
          }
          publishedSeq = this.lastCommittedScanSeq.get(key);
        }
        // Even a close that only persists alerts invalidates the directory.
        this.recordScanFence(key, publishedSeq ?? nextSwarmScanSeq());
        const current = this.views.get(key);
        if (current && !seated) {
          current.liveAgentsById.delete(agent.id);
          current.agents = current.agents.filter(item => item.agentId !== agent.id);
          if (state.workerPool && !rootClosed) {
            // A stale live binding would turn a real exit into a paused owner
            // until the next board read. Sleepers returned before this path.
            const agentsById = new Map(current.context.agentsById);
            const directory = new Map(current.context.directory);
            agentsById.delete(agent.id);
            directory.delete(agent.id);
            current.context = { ...current.context, agentsById, directory };
          }
          current.pendingWakeupAgentIds = new Set([...current.pendingWakeupAgentIds].filter(id => id !== agent.id));
          current.watchdogAgents = current.watchdogAgents.map(item => item.agentId === agent.id
            ? { agentId: agent.id, status: archived ? "archived" : "closed", updatedAtMs: nowMs } : item);
        }
      });
      if (!isCloseStale()) {
        this.turns.delete(agent.id);
        if (!seated) await this.doorbell(paseo, serverId).onAgentEnded(rootCommanderId, agent.id);
        if (isCloseStale()) return;
        // The last Helper has left. Settle the sleeping Lead that kept its seat for it.
        const leads = new Set(loaded.reservations.filter(ticket => ticket.status === "bound" && ticket.boundAgentId === agent.id)
          .map(ticket => ticket.parentAgentId));
        const live = this.views.get(key)?.context.agentsById;
        if (this.store.getState(serverId, rootCommanderId)?.reservations.some(({ status, boundAgentId }) =>
          status === "bound" && !!boundAgentId && leads.has(boundAgentId) && !live?.has(boundAgentId))) {
          await this.refreshAgent(paseo, { id: rootCommanderId }, false);
        }
        const state = this.store.getState(serverId, rootCommanderId);
        if (state?.board.status === "active" && !this.views.has(key) && this.enabled() &&
            state.board.claims?.some(claim => claim.agentId === agent.id && isActiveSwarmClaim(claim))) {
          await this.refreshAgent(paseo, { id: rootCommanderId }, false);
        }
        if (state && this.canNotify(state) && agent.id !== rootCommanderId && hasUnsettledParentAlerts(state)) {
          if (!this.views.has(key) || !state.reconciled) await this.refreshAgent(paseo, { id: rootCommanderId }, false);
          else await ringParentAlerts(this.doorbell(paseo, serverId), state);
        }
        if (agent.id === rootCommanderId && !this.permissionChecks.has(key)) this.watchdog.removeRoot(key);
        else if (this.enabled() || this.permissionChecks.has(key)) await this.watchdog.notifyRootActivity(key);
      }
    }
  }

  async onDesktopReleased(agentId: string) {
    if (!this.enabled()) return;
    for (const [key, view] of this.views) {
      if (agentId !== view.rootCommanderId && !view.liveAgentsById.has(agentId)) continue;
      const bell = this.bells.get(view.localServerId);
      if (bell?.getPendingWakeupAgentIds(view.rootCommanderId).has(agentId)) {
        await bell.flush(view.rootCommanderId, agentId, { turnEnded: true });
      }
      await this.watchdog.notifyRootActivity(key);
    }
  }

  async onSettingsChanged(_next: TeamSettingsValues, prev: TeamSettingsValues) {
    const seq = ++this.settingsSeq;
    this.syncDispatchWindow();
    const teamEnabled = this.options.getSettings().enabled;
    if (!teamEnabled) this.permissions.pauseDeliveries();
    if (teamEnabled && !prev.enabled) {
      if (this.startupRetry) clearTimeout(this.startupRetry);
      this.startupRetry = undefined;
      this.startupRecoveryNextAllowedAtMs = 0;
      this.startupRecovery = this.startupRecovery === "running" || this.startupRecovery === "rerun" ? "rerun" : "idle";
      this.ensureStartupPermissionRecovery();
    }
    await Promise.all(this.store.listLoadedRoots().map(async cached => {
      const { serverId, rootCommanderId } = cached;
      const key = rootKey(serverId, rootCommanderId);
      this.schedulers.get(serverId)?.clearScaleFailures(key);
      const paseo = this.views.get(key)?.paseo ?? this.permissionChecks.get(key)?.paseo ?? this.observedPaseo;
      if (paseo) this.trackPermissionCheck(cached, paseo);
      try {
        // An earlier change may have passed its last check without being published
        // yet. Wait for that write, or this change would act on the state before it.
        const loaded = await this.store.withRootLock(serverId, rootCommanderId, () => this.store.getState(serverId, rootCommanderId));
        if (!loaded || seq !== this.settingsSeq || this.disposed) return;
        const { state: synced, transitioned } = await this.syncRunStatus(loaded, paseo, this.signal, seq);
        if (seq !== this.settingsSeq || this.disposed) return;
        if (transitioned && synced) {
          const drained = synced.board.status === "draining";
          if (drained) this.watchdog.removeRoot(key);
          this.emit(synced, "reset");
          if (drained && synced.reconciled && paseo && hasUnsettledSwarmDispatch(synced)) {
            await this.dispatcher(paseo, serverId).recover(synced, this.signal);
          }
        }
        if (seq !== this.settingsSeq) return;
        const state = this.store.getState(serverId, rootCommanderId);
        const active = state?.board.status === "active" && this.enabled();
        const view = this.views.get(key);
        if (view && state?.board.status === "draining" && state.reconciled && this.canNotify(state) && hasNotifications(state)) {
          await this.ringNotifications(view, state);
        }
        if (active && state.workerPool) {
          const scheduler = paseo ? this.scheduler(paseo, serverId) : this.schedulers.get(serverId);
          scheduler?.markDirty(key);
        }
        const drainingWork = state?.board.status === "draining" && this.hasDrainingDeadlines(state);
        if (!active && !drainingWork && !this.permissionChecks.has(key)) {
          if (!transitioned) this.watchdog.removeRoot(key);
          return;
        }
        if (!active && !transitioned && this.watchdog.hasScheduledWork(key)) return;
        if (active && paseo && hasUnsettledParentAlerts(state) &&
            resolveSwarmModeState(this.options.getSettings().swarmMode, this.now()).peerWakeEnabled &&
            !resolveSwarmModeState(prev.swarmMode, this.now()).peerWakeEnabled) {
          await ringParentAlerts(this.doorbell(paseo, serverId), state);
        }
        if (seq === this.settingsSeq) await this.watchdog.notifyRootActivity(key);
      } catch (error) {
        if (!this.disposed && seq === this.settingsSeq) {
          if (!(error instanceof SwarmWatchdogRetry)) console.warn("Swarm settings reconciliation failed for one Root.");
          await this.watchdog.notifyRootActivity(key);
        }
      }
    }));
    if (seq !== this.settingsSeq || this.disposed || this.enabled() || this.permissionChecks.size) return;
    // A failed transition may leave an active Root waiting for its next write retry.
    const pending = this.store.listLoadedRoots().some(state =>
      (state.board.status === "draining" && this.hasDrainingDeadlines(state)) ||
      (state.board.status === "active" && this.watchdog.hasScheduledWork(rootKey(state.serverId, state.rootCommanderId))));
    if (!pending) this.watchdog.clearAll();
  }

  // A handshake is private to its subscriber. It must not advance the shared publication cursor.
  async subscriptionSync(
    paseo: HostPaseoApi, serverId: string, workspaceId: string, rootCommanderId: string, signal: AbortSignal,
  ): Promise<SubscriptionSyncResult> {
    const stopped = () => signal.aborted || !this.isReady();
    const readFailure = (error: unknown): SubscriptionSyncResult => {
      if (stopped() || error instanceof InvalidSwarmSnapshotError ||
          (error instanceof Error && error.name === "AbortError")) return { kind: "none" };
      return { kind: "retryable" };
    };
    try {
      const options = { workspaceId, signal, allowClosedRootRead: true };
      const context = await this.discover(paseo, { id: rootCommanderId }, options);
      if (stopped()) return { kind: "none" };
      if (!context.ok) return context.code === "HOST_UNAVAILABLE" ? { kind: "retryable" } : { kind: "none" };
      if (context.localServerId !== serverId || context.rootCommanderId !== rootCommanderId) return { kind: "none" };
      const root = await this.prepare(paseo, context, options);
      if (stopped() || root.current === false) return { kind: "none" };
      if (root.current === null) return { kind: "retryable" };
      return await this.store.withRootLock<SubscriptionSyncResult>(serverId, rootCommanderId, async () => {
        const state = await this.store.ensureLoaded(serverId, rootCommanderId, { readOnly: true });
        if (this.validateRoot(root, signal, false, undefined, options.allowClosedRootRead)) return { kind: "none" };
        const currentServerId = swarmServerId(paseo, rootCommanderId);
        if (!currentServerId) return { kind: "retryable" };
        if (currentServerId !== serverId) return { kind: "none" };
        const nowMs = this.now();
        const key = rootKey(serverId, rootCommanderId);
        const latest = this.views.get(key);
        if (latest && latest.workspaceId !== workspaceId) return { kind: "none" };
        const view = latest && context.scanSeq < Math.max(latest.scanSeq, this.lastCommittedScanSeq.get(key) ?? 0) ? latest : root.view;
        if (state && view === root.view) view.liveAgentsById = verifiedLiveAgents(state, context);
        const projected = state && !state.corrupted ? projectReconciledState(state, view, nowMs) : state;
        const capacity = projected && computeSwarmAuthoritativeCapacity(capacityInput(view, projected, nowMs));
        const watchdog = projected && this.evaluate(projected, view, nowMs);
        const event = swarmUpdatesEventSchema.parse({
          reason: "sync", rootCommanderId, runId: state?.board.runId ?? null, generation: state?.board.generation ?? 0,
          revision: state?.board.revision ?? 0, status: state?.board.status ?? null,
          ...(state ? journalPosition(state) : { eventSeq: 0, evictedThroughSeq: 0 }),
          warningCount: watchdog?.warningCount ?? 0, errorCount: watchdog?.errorCount ?? 0,
          totalAvailableSlots: capacity?.totalAvailableSlots ?? 0, totalReserved: capacity?.totalReserved ?? 0,
          updatedAtMs: Math.max(nowMs, state?.updatedAtMs ?? 0),
        });
        return { kind: "event", event };
      });
    } catch (error) {
      return readFailure(error);
    }
  }

  subscribeUpdates(filter: UpdateFilter, listener: UpdateListener): () => void {
    const subscription = { filter, listener };
    if (!this.disposed) this.listeners.add(subscription);
    return () => { this.listeners.delete(subscription); };
  }

  private emit(state: SwarmRootRuntimeState, reason: SwarmUpdatesEvent["reason"], rollbackWorkspaceId: string | null = null) {
    if (!this.listeners.size) return;
    const { serverId, rootCommanderId, board } = state;
    const key = rootKey(serverId, rootCommanderId);
    const view = this.views.get(key);
    const workspaceId = view ? view.workspaceId : rollbackWorkspaceId;
    const watchdog = this.watchdog.getSummary(key);
    const nowMs = this.now();
    const capacity = view && computeSwarmAuthoritativeCapacity(capacityInput(view, state, nowMs));
    const { eventSeq, evictedThroughSeq } = journalPosition(state);
    const since = this.publishedSeq.get(key) ?? 0;
    const { sections, ids } = changedFields((state.journal?.events ?? []).filter(event => event.seq > since));
    if (reason === "watchdog") sections.add("watchdog");
    if (reason === "capacity") sections.add("capacity");
    this.publishedSeq.set(key, eventSeq);
    const event = swarmUpdatesEventSchema.parse({
      eventSeq, evictedThroughSeq, changedTaskIds: [...ids].slice(0, 32), changedSections: [...sections],
      requiresFullRefresh: since < evictedThroughSeq || ids.size > 32 || reason === "lifecycle" || reason === "reset",
      rootCommanderId, runId: board.runId, generation: board.generation, revision: board.revision, status: board.status,
      reason, warningCount: watchdog?.warningCount ?? 0, errorCount: watchdog?.errorCount ?? 0,
      totalAvailableSlots: capacity?.totalAvailableSlots ?? 0, totalReserved: capacity?.totalReserved ?? 0,
      updatedAtMs: Math.max(nowMs, state.updatedAtMs),
    });
    for (const subscription of this.listeners) {
      const { filter, listener } = subscription;
      if ((filter.workspaceId && filter.workspaceId !== workspaceId) ||
          (filter.serverId && filter.serverId !== serverId) ||
          (filter.rootCommanderId && filter.rootCommanderId !== rootCommanderId)) continue;
      void Promise.resolve().then(() => {
        const current = this.views.get(key);
        if (filter.workspaceId && filter.workspaceId !== (current ? current.workspaceId : rollbackWorkspaceId)) return;
        if (this.listeners.has(subscription)) return listener({ ...event });
      }).catch(() => {});
    }
  }

  getRootRunSnapshot(serverId: string, rootCommanderId: string) {
    return this.store.getState(serverId, rootCommanderId);
  }

  /** The same set as in `getWorkspaceBoardSnapshot`, without a new scan. */
  getPendingWakeupAgentIds(serverId: string, rootCommanderId: string): ReadonlySet<string> | undefined {
    return this.views.get(rootKey(serverId, rootCommanderId))?.pendingWakeupAgentIds;
  }

  async pruneExpired(nowMs = this.now(), limit?: number) {
    const removed = await this.store.pruneExpiredSnapshots(nowMs, limit, async ({ serverId, rootCommanderId }, remove) => {
      const coordinator = this.coordinators.get(serverId);
      if (coordinator) {
        // The coordinator includes every current key held by this Root, even if its workspace was removed.
        return coordinator.withWorkspaceLocks({ serverId, rootCommanderId, workspaceIds: [] }, lease =>
          lease.commit({ serverId, rootCommanderId, board: { status: "completed", tasks: [] } }, remove));
      }
      // A first index build racing a cold sweep must observe the post-unlink snapshot.
      const pending = remove();
      this.coldPrunes.set(serverId, pending);
      try {
        await pending;
      } finally {
        this.coldPrunes.delete(serverId);
      }
    });
    for (const [key, view] of this.views) {
      if (!this.store.getState(view.localServerId, view.rootCommanderId)) {
        this.watchdog.removeRoot(key);
        this.conflictCache.delete(key);
        this.publishedSeq.delete(key);
        this.warningEdges.delete(key);
        this.views.delete(key);
      }
    }
    const loadedKeys = new Set(this.store.listLoadedRoots().map(state => rootKey(state.serverId, state.rootCommanderId)));
    for (const [key, { scanSeq }] of this.emptyRootViews) {
      if (loadedKeys.has(key)) this.emptyRootViews.delete(key);
      else if (!this.inFlightScansByRoot.has(key)) {
        this.evictedEmptyOccupancySeq = Math.max(this.evictedEmptyOccupancySeq, scanSeq);
        this.emptyRootViews.delete(key);
      }
    }
    for (const key of this.registrations.keys()) {
      if (!loadedKeys.has(key)) this.registrations.delete(key);
    }
    for (const key of this.taskBindings.keys()) {
      if (!loadedKeys.has(key)) this.taskBindings.delete(key);
    }
    for (const history of [this.closedAgents, this.retiredCloseSeqByAgent, this.treeCloseSeqByOwner]) {
      for (const [key, evidence] of history) {
        if (history === this.closedAgents && this.activeCloseSeqs.has(key)) continue;
        if (nowMs - evidence.atMs > SWARM_SNAPSHOT_RETENTION_MS) this.evictClose(history, key, evidence);
      }
    }
    for (const key of this.lastCommittedScanSeq.keys()) {
      if (!loadedKeys.has(key) && !this.views.has(key) && !this.inFlightScansByRoot.has(key)) {
        this.clearScanFences(key);
      }
    }
    return removed;
  }

  async flush() {
    await this.watchdog.flush();
    await Promise.allSettled(this.permissionWork);
    await this.permissions.flush();
    await this.watchdog.flush();
    await this.store.flush();
  }

  async dispose() {
    this.disposed = true;
    this.disposeController.abort();
    if (this.startupRetry) clearTimeout(this.startupRetry);
    this.startupRetry = undefined;
    this.observedPaseo = undefined;
    this.permissions.dispose();
    this.permissionChecks.clear();
    this.pendingPermissionRecovery.clear();
    this.permissionRecoveries.clear();
    for (const { timer } of this.permissionRechecks.values()) clearTimeout(timer);
    this.permissionRechecks.clear();
    this.agentTitles.clear();
    this.pendingWorktreeClaims.clear();
    if (this.statusExpiry) clearTimeout(this.statusExpiry.timer);
    this.statusListeners.clear();
    this.dispatchStatus.clear();
    this.unsubscribeStore();
    this.unsubscribeWatchdog();
    this.listeners.clear();
    for (const scheduler of this.schedulers.values()) scheduler.dispose();
    this.schedulers.clear();
    this.lastPoolRecovery.clear();
    this.missingModelsByDirectory.clear();
    this.modelRefreshes.clear();
    this.watchdog.dispose();
    for (const bell of this.bells.values()) bell.dispose();
    this.bells.clear();
    this.turns.clear();
    this.turnGenerations.clear();
    this.evictedAnonymousTurns.clear();
    await Promise.all([...this.dispatchers.values()].map(coordinator => coordinator.dispose()));
    this.dispatchers.clear();
    this.ancestorReloads.clear();
    await Promise.allSettled(this.permissionWork);
    this.permissionWork.clear();
    await this.store.dispose();
    this.views.clear();
    this.emptyRootViews.clear();
    this.lastCommittedScanSeq.clear();
    this.lastOccupancyScanSeq.clear();
    this.pendingPlanViews.clear();
    this.planScans.clear();
    this.taskBindings.clear();
    this.closedAgents.clear();
    this.closedWorkerTurns.clear();
    this.activeCloseSeqs.clear();
    this.retiredCloseSeqByAgent.clear();
    this.treeCloseSeqByOwner.clear();
    this.registrations.clear();
    this.inFlightScansByRoot.clear();
    this.resumedRoots.clear();
    this.warningEdges.clear();
    this.publishedSeq.clear();
    this.conflictCache.clear();
    this.coordinators.clear();
  }
}

export type SwarmPlanResult = Awaited<ReturnType<SwarmRuntimeService["planDispatch"]>>;
export type SwarmBoardActionResult = Awaited<ReturnType<SwarmRuntimeService["executeBoardAction"]>>;
