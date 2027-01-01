import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute, resolve } from "node:path";
import { LABEL_KEYS, METADATA_KEYS, PLUGIN_ID } from "../shared/settings.ts";
import { isSwarmTaskReady, type SwarmBoard, type SwarmTask } from "../shared/swarm-board.ts";
import { computeSwarmGeneration, type SwarmGenerationInput, type SwarmModeSettings } from "../shared/swarm-mode.ts";
import { checkSwarmBriefPlan } from "../shared/swarm-brief.ts";
import { bindSwarmReservation, consumeSwarmReservation, holdsSwarmDispatchSlot, type SwarmReservation, type SwarmReservationRequest } from "../shared/swarm-capacity.ts";
import { formatSwarmAgentTitle, isSafeSwarmPublicId, sanitizeSwarmHint, type SwarmDispatchResultItem } from "../shared/swarm-plan.ts";
import {
  initialSwarmDeliveryState, SwarmDispatchJobSchema, swarmDeliveryKey, type SwarmDispatchJob,
} from "../shared/swarm-runtime-state.ts";
import { SWARM_LABEL_KEYS, SWARM_METADATA_KEYS } from "../shared/swarm-scope.ts";
import { type SwarmCreateRequest, consistentSwarmMarkers, SWARM_GENERATION_LABEL, SWARM_ROOT_LABEL } from "./hooks.ts";
import type { HostPaseoApi } from "./paseo-types.ts";
import {
  digest, DispatchFailure, stableId, SWARM_LAUNCH_DIGEST_KEY,
  currentSwarmDispatch, probeSwarmDispatch, probeSwarmWorkspace, SWARM_WORKSPACE_RECEIPT_KEY, workspaceRequestDigest,
  swarmCreationRefusal, swarmDispatchDeadline, swarmSendRefused, workspaceCreationRefusal,
  SWARM_DISPATCH_LEASES, type SwarmDispatchLeases, type SwarmSpawnedAgent,
} from "./swarm-dispatch-recovery.ts";
import {
  computeSwarmLaunchConfigDigest, evaluateSwarmLaunchPolicy, SWARM_LAUNCH_POLICY_VERSION,
  verifySpawnedAgentAgainstPolicy, type SwarmLaunchApproval, type SwarmLaunchDecision, type SwarmLaunchPolicyInput,
} from "./swarm-launch-policy.ts";
import { boundedRead } from "./swarm-scope.ts";
import { queueCommanderWrite } from "./tools.ts";
import type { SwarmRootPatch, SwarmRootRuntimeState, SwarmStore } from "./swarm-store.ts";
import {
  isActiveSwarmWorkspace, provisionSwarmWorktree, verifyExistingSwarmWorkspace, type VerifiedSwarmWorkspace,
} from "./swarm-workspace.ts";
import { workspaceClaimIds, type WorkspaceClaimCoordinator, type WorkspaceClaimLease } from "./workspace-claim-coordinator.ts";
import { stageSwarmParentAlert, type SwarmDoorbellPatch } from "./swarm-doorbell.ts";
import {
  executeSwarmWorkerDispatch, matchesSwarmDispatchGeneration, needsSwarmWorkerRecovery, probeFailedSwarmWorker,
  swarmWorkerDispatchResult, SwarmWorkerDispatchJobSchema, validWorkerCreate, validWorkerOpen,
  type SwarmWorkerDispatchJob, type SwarmWorkerDispatchPort, type SwarmWorkerDispatchResult, type SwarmWorkerOpenRequest,
} from "./swarm-worker-dispatch.ts";

export { matchesSwarmDispatchGeneration, SWARM_LAUNCH_DIGEST_KEY };
export const SWARM_DISPATCH_LIMITS = Object.freeze({ perRoot: 8, perHost: 16 });
export const SWARM_WORKTREE_LIMITS = Object.freeze({ perRoot: 4, perHost: 8 });
export const MAX_DISPATCH_WORKSPACE_SET_RETRIES = 3;
const worktreeTitleKey = PLUGIN_ID + ".swarm-workspace-title";
const MAX_WORKTREE_TITLES = 4;

// The host checks the complete create request on replay. Rename only after the worktree exists.
export async function setSwarmWorktreeTitle(
  paseo: HostPaseoApi, serverId: string, rootWorkspaceId: string | null | undefined, workspaceId: string,
  getTargetTitle: () => string | undefined, signal: AbortSignal,
) {
  if (!rootWorkspaceId || workspaceId === rootWorkspaceId) return;
  const key = JSON.stringify(["worktree", serverId, workspaceId]);
  return queueCommanderWrite(key, async hold => {
    if (signal.aborted || !getTargetTitle()) return;
    const handle = paseo.workspaces.ref(workspaceId);
    const readWorktree = async () => {
      const workspace = await boundedRead(() => handle.refresh(), signal, 2_000);
      if (workspace?.id !== workspaceId || workspace.workspaceKind !== "worktree" ||
          !Object.hasOwn(workspace.metadata ?? {}, SWARM_WORKSPACE_RECEIPT_KEY)) return;
      return workspace;
    };
    const workspace = await readWorktree();
    if (!workspace) return;
    const title = getTargetTitle();
    const current = workspace.title;
    if (!title || current === title) return;
    const managed = workspace.metadata?.[worktreeTitleKey];
    const history = Array.isArray(managed) && managed.length <= MAX_WORKTREE_TITLES &&
      managed.every(value => typeof value === "string") ? managed : [];
    if (current && !history.includes(current)) return;

    // Timeouts release the caller, but the queue must wait for the actual host write.
    const write = (start: () => Promise<unknown>) => boundedRead(() => {
      const pending = start();
      hold(pending);
      return pending;
    }, signal, 2_000);
    // A write queued before a restart can still land while this rename is pending.
    const pendingTitles = [...new Set(history)].filter(value => value && value !== title);
    if (pendingTitles.length === MAX_WORKTREE_TITLES) {
      // Keep the observed title eligible if this write also fails.
      pendingTitles.splice(pendingTitles.findIndex(value => value !== current), 1);
    }
    pendingTitles.push(title);
    await write(() => handle.setMetadata({ [worktreeTitleKey]: pendingTitles }));
    const latest = await readWorktree();
    if (!latest || latest.title !== current || getTargetTitle() !== title) return;
    await write(() => handle.setTitle(title));
    if (pendingTitles.length > 1) {
      await write(() => handle.setMetadata({ [worktreeTitleKey]: [title] })).catch(() => {});
    }
  });
}

export interface SwarmDispatchGenerations {
  configGeneration: string;
  legacyDefaultGeneration?: string;
  /** Stable across catalog refreshes for a run pinned to the same settings. */
  stableGeneration?: string;
}

export function swarmDispatchGenerations(
  input: SwarmGenerationInput, configured: Pick<SwarmModeSettings, "autoDispatch" | "peerWake">,
): SwarmDispatchGenerations {
  const configGeneration = computeSwarmGeneration(input);
  const stableGeneration = input.catalogVersion === null
    ? configGeneration : computeSwarmGeneration({ ...input, catalogVersion: null });
  if (configured.autoDispatch !== undefined && configured.peerWake !== undefined) return { configGeneration, stableGeneration };
  // v0.19.0 hashed each omitted switch as false. Keep every explicit choice and the rest of this scan pinned.
  return {
    configGeneration, stableGeneration,
    legacyDefaultGeneration: computeSwarmGeneration({
      ...input,
      autoDispatch: configured.autoDispatch ?? false,
      peerWake: configured.peerWake ?? false,
    }),
  };
}

export interface SwarmDispatchContext extends SwarmDispatchGenerations,
  Pick<SwarmLaunchPolicyInput, "member" | "configured" | "getAgentCapabilities"> {
  presetId: string;
  projectId: string;
  rootWorkspaceId?: string | null;
  callerCwd: string;
  workspaceDirectory?: string;
  getDesktopProtectedAgentIds(): ReadonlySet<string>;
  canResume?(state: SwarmRootRuntimeState): boolean;
}

export interface SwarmDispatchDependencies {
  paseo: HostPaseoApi;
  store: SwarmStore;
  /** Use the same host index as plan, open and claim_files. */
  claims: WorkspaceClaimCoordinator;
  workers?: SwarmWorkerDispatchPort;
  /** Resolve current settings, the real parent chain and the original member before fallback. */
  resolveContext(job: SwarmDispatchJob, state: SwarmRootRuntimeState, signal: AbortSignal):
    Promise<SwarmDispatchContext | null>;
  isStopped?(agentId: string): boolean;
  captureDispatchOutcome?(job: SwarmDispatchJob): ((outcome: SwarmDispatchJob) => void) | undefined;
  now?: () => number;
  leases?: Partial<SwarmDispatchLeases>;
}

export interface SwarmDispatchStage {
  board: SwarmBoard;
  reservation: SwarmReservation;
  operationId: string;
  model: string;
  decision: SwarmLaunchDecision;
  nowMs: number;
}

type DispatchJob = SwarmDispatchJob | SwarmWorkerDispatchJob;

function workerHoldsSlot(job: SwarmWorkerDispatchJob) {
  return job.phase === "provisioning" || job.phase === "creating" || job.phase === "outcome_unknown" ||
    (job.phase === "bound" && !!job.inFlightMessageId);
}

function workspacePending(job: DispatchJob) {
  if (!job.branchName || job.targetWorkspaceId) return false;
  return job.phase === "provisioning" || job.phase === "outcome_unknown";
}

function needsHostProbe(job: SwarmDispatchJob, state: SwarmRootRuntimeState | null) {
  if (workspacePending(job) || state?.board.status === "draining") return true;
  if (job.phase === "bound") return state?.deliveryState?.[deliveryKey(job)]?.inFlightMessageId === job.initialMessageId;
  return job.phase === "outcome_unknown" && !!job.targetWorkspaceId;
}

export function swarmDispatchRecoveryDeadline(
  state: SwarmRootRuntimeState, job: SwarmDispatchJob, ticket: SwarmReservation,
  leases: SwarmDispatchLeases = SWARM_DISPATCH_LEASES,
) {
  const deadline = swarmDispatchDeadline(job, ticket, leases);
  // A draining handoff cannot be replayed. Keep checking its exact queued ID
  // at the queueing interval after the normal recovery probes are exhausted.
  if (deadline === null && state.board.status === "draining" && job.phase === "outcome_unknown" &&
      ticket.status === "bound" && state.deliveryState?.[deliveryKey(job)]?.inFlightMessageId === job.initialMessageId) {
    return job.phaseUpdatedAtMs + leases.queueing;
  }
  return deadline;
}

/** Pure plan-time projection. Commit both outputs with the task and handoff before calling dispatch. */
export function stageSwarmDispatch(input: SwarmDispatchStage) {
  const { reservation, nowMs } = input;
  if (reservation.status !== "reserved" || reservation.consumedAtMs != null || reservation.createNonce || reservation.ticketDigest) {
    throw new Error("INVALID_DISPATCH");
  }
  const job = buildSwarmDispatchJob(input);
  if (job.phase === "staged" && job.branchName) {
    job.stagedDeadlineMs = Math.min(reservation.expiresAtMs, reservation.createdAtMs + SWARM_DISPATCH_LEASES.provisioning);
  }
  const ticket: SwarmReservation = {
    ...reservation, targetWorkspaceId: job.targetWorkspaceId, targetBranchName: job.branchName, autoDispatch: job.phase === "staged",
    deliveryOwner: job.deliveryOwner, updatedAtMs: nowMs,
    ...(job.phase === "failed" && { status: "released", releaseReason: "cancelled" }),
  };
  return { job, reservation: ticket };
}

// A denied task has a replayable result but never needs a capacity reservation.
export function buildSwarmDispatchJob({ board, reservation, operationId, model, decision, nowMs }:
  Omit<SwarmDispatchStage, "reservation"> & { reservation: SwarmReservationRequest }) {
  if (board.poolProtocol) throw new DispatchFailure("POOL_DISPATCH_REQUIRED");
  const { serverId, rootCommanderId, generation, runId } = board;
  const { dispatchId, taskId, roleId, parentAgentId, targetProvider: provider } = reservation;
  const task = board.tasks.find(item => item.taskId === taskId);
  if (!task || task.status !== "pending" || task.awaitingRedispatch || task.roleId !== roleId ||
      !checkSwarmBriefPlan(board.brief, board).ok || board.status !== "active" ||
      reservation.rootCommanderId !== rootCommanderId || reservation.generation !== generation || reservation.runId !== runId ||
      reservation.isReuse || task.attempt !== (reservation.taskAttempt ?? 1) ||
      (task.parentTaskId ? reservation.depth !== 2 || !board.tasks.some(parent => parent.taskId === task.parentTaskId &&
        parent.ownerAgentId === parentAgentId && parent.allowLeadSpawn) : reservation.depth !== 1 || parentAgentId !== rootCommanderId)) {
    throw new Error("INVALID_DISPATCH");
  }
  const { attempt } = task;
  const scope = [rootCommanderId, runId, generation, taskId, attempt].map(part => encodeURIComponent(part)).join(":");
  // A separator after a safe task name such as "check-nonce" can resemble a credential assignment.
  const key = "ptm:swarm:v1:" + (scope.length > 230 || !isSafeSwarmPublicId(scope) ? digest(scope) : scope);
  const targetWorkspaceId = reservation.targetWorkspaceId ?? task.workspaceId ??
    (task.isolation === "inherit" ? reservation.workspaceId : null);
  const branchName = reservation.targetBranchName ?? task.branchName ?? null;
  if ((task.workspaceId && task.workspaceId !== targetWorkspaceId) ||
      (task.isolation === "inherit" && (targetWorkspaceId !== reservation.workspaceId || branchName)) ||
      (task.isolation === "worktree" && (targetWorkspaceId === reservation.workspaceId || (!targetWorkspaceId && !branchName)))) {
    throw new Error("INVALID_WORKTREE_REQUEST");
  }
  if (decision.allowed && (decision.parentAgentId !== parentAgentId || decision.serverId !== serverId ||
      decision.targetWorkspaceId !== targetWorkspaceId || decision.launchConfig.provider !== provider + "/" + model ||
      decision.policyVersion !== SWARM_LAUNCH_POLICY_VERSION ||
      computeSwarmLaunchConfigDigest(decision.launchConfig, targetWorkspaceId, decision.policyVersion, decision.targetCwd) !== decision.configDigest)) {
    throw new Error("INVALID_LAUNCH_APPROVAL");
  }
  const manual = decision.allowed ? !targetWorkspaceId && !decision.canCreateWorktree : decision.fallbackToManual;
  const phase = manual ? "manual" : decision.allowed ? "staged" : "failed";
  return SwarmDispatchJobSchema.parse({
    serverId, rootCommanderId, generation, runId, operationId, dispatchId, taskId, attempt, parentAgentId, roleId,
    provider, model, targetWorkspaceId, branchName, phase, phaseUpdatedAtMs: nowMs, recoveryCount: 0,
    preallocatedAgentId: stableId(key + ":agent"), initialMessageId: stableId(key + ":initial"),
    agentIdempotencyKey: key, workspaceIdempotencyKey: key + ":workspace",
    policyVersion: SWARM_LAUNCH_POLICY_VERSION, deliveryOwner: manual ? "native" : "doorbell",
    configDigest: decision.allowed ? decision.configDigest : digest("denied:" + decision.code),
    errorCode: !decision.allowed ? decision.code : manual ? "WORKSPACE_CREATE_UNAUTHORIZED" : null,
  });
}

export function workspaceDispatchHint(code: string | null) {
  if (code === "WORKSPACE_SETUP_BLOCKED") return "工作区来源未受信任。请用户在 Paseo 中批准工作区初始化后再派发。";
  if (code === "BASE_BRANCH_NOT_FOUND") return "基准分支不存在。请将 baseBranch 改为已有分支，或省略它使用默认分支。";
  if (code === "UNKNOWN_BRANCH") return "分支不存在。请核对分支名和 baseBranch 后再派发。";
}

export function swarmDispatchResult(job: SwarmDispatchJob): SwarmDispatchResultItem {
  const hint = job.errorCode === "LAUNCH_POLICY_DRIFT"
    ? "会话实态与授权配置不一致，派发已停止。请核对成员的提供商、模型、权限模式和工具限制后重新派发。"
    : workspaceDispatchHint(job.errorCode);
  return {
    taskId: job.taskId, attempt: job.attempt, state: job.phase, roleId: job.roleId,
    mode: job.phase === "manual" ? "manual" : "auto",
    ...(job.targetWorkspaceId && { workspaceId: job.targetWorkspaceId }),
    ...(job.branchName && { branchName: job.branchName }),
    ...(["bound", "queued", "started", "waiting_dependency"].includes(job.phase) && { agentId: job.preallocatedAgentId }),
    ...(job.errorCode && { errorCode: job.errorCode }),
    ...(hint && { hint: sanitizeSwarmHint(hint) }),
  };
}

export function stageSwarmDispatchAlert(
  state: Pick<SwarmRootRuntimeState, "board" | "reservations" | "parentAlerts" | "parentAlertOverflows" | "parentAlertDedupKeys">,
  patch: Pick<SwarmDoorbellPatch, "parentAlerts" | "parentAlertOverflows" | "parentAlertDedupKeys">, job: SwarmDispatchJob,
) {
  if (job.deliveryOwner !== "doorbell" || (job.phase !== "failed" && job.phase !== "outcome_unknown") ||
      job.errorCode === "PARENT_CLOSED") return;
  const ticket = state.reservations.find(ticket => ticket.dispatchId === job.dispatchId);
  return stageSwarmParentAlert(state, patch, {
    ticket: ticket ?? { ...job, taskAttempt: job.attempt },
    kind: job.phase === "failed" ? "dispatch_failed" : "dispatch_outcome_unknown",
  }, job.phaseUpdatedAtMs);
}

type Current = NonNullable<ReturnType<typeof currentSwarmDispatch>>;
type Handle = ReturnType<HostPaseoApi["agents"]["ref"]>;
type Phase = SwarmDispatchJob["phase"];
type Change = Partial<Pick<SwarmDispatchJob, "targetWorkspaceId" | "branchName" | "configDigest" | "errorCode" | "completedWorkspaceId">>;

const persistenceErrors = new Set(["WRITE_FAILED", "SNAPSHOT_TOO_LARGE", "INVALID_SNAPSHOT", "SNAPSHOT_CORRUPTED"]);

interface HeldSlot {
  root: string;
  worktree: boolean;
}

interface Slot {
  key: string;
  recovered: ReadonlyMap<string, HeldSlot | string>;
  worktree?: boolean;
  server: string;
  root: string;
  signal: AbortSignal;
  calls: number;
  finished: boolean;
  start(busy: boolean): void;
}
// Retain physical host slots across module reloads in this process.
const poolKey = Symbol.for("paseo-team-manager.swarm-dispatch-pool");
const host = globalThis as typeof globalThis & { [poolKey]?: { pending: Slot[]; running: Map<AbortSignal, Slot> } };
const { pending, running } = host[poolKey] ??= { pending: [], running: new Map<AbortSignal, Slot>() };

// The SDK may resolve after a local timeout. Keep that slot occupied while
// the host is still processing a creation or send, even after reconciliation.
function trackCall<T>(signal: AbortSignal, call: Promise<T>): Promise<T> {
  const slot = running.get(signal)!;
  slot.calls++;
  return call.finally(() => {
    slot.calls--;
    if (slot.finished && !slot.calls && running.delete(signal)) pump();
  });
}

// The shared pool may contain slots from the previous module during hot reload.
// An old cold slot carried only its Root ID, so conservatively count it as a tree.
function blockedBy(slot: Slot) {
  const active = [...running.values()].filter(item => item.server === slot.server);
  const cold = new Map(slot.recovered);
  cold.delete(slot.key);
  for (const item of active) cold.delete(item.key);
  const held = [...cold.values()].map(item => typeof item === "string" ? { root: item, worktree: true } : item);
  const root = active.filter(item => item.root === slot.root);
  const coldRoot = held.filter(item => item.root === slot.root);
  if (slot.worktree) {
    const trees = root.filter(item => item.worktree !== false);
    if (trees.length + coldRoot.filter(item => item.worktree).length >= SWARM_WORKTREE_LIMITS.perRoot) return trees;
    const allTrees = active.filter(item => item.worktree !== false);
    if (allTrees.length + held.filter(item => item.worktree).length >= SWARM_WORKTREE_LIMITS.perHost) return allTrees;
  }
  if (root.length + coldRoot.length >= SWARM_DISPATCH_LIMITS.perRoot) return root;
  if (active.length + held.length >= SWARM_DISPATCH_LIMITS.perHost) return active;
}

let pumpScheduled = false;
function pump() {
  if (pumpScheduled || !pending.length) return;
  // Gather synchronous submissions, then rotate each admitted Root to the end.
  pumpScheduled = true;
  queueMicrotask(() => {
    pumpScheduled = false;
    let skipped = 0;
    while (skipped < pending.length) {
      const slot = pending[skipped];
      const blocked = blockedBy(slot);
      if (blocked?.some(item => !item.finished)) {
        skipped++;
        continue;
      }
      pending.splice(skipped, 1);
      // A timed-out SDK promise retains its physical slot until settlement.
      if (!blocked) running.set(slot.signal, slot);
      slot.start(!!blocked);
      const siblings = pending.filter(item => item.server === slot.server && item.root === slot.root);
      if (siblings.length) {
        const others = pending.filter(item => item.server !== slot.server || item.root !== slot.root);
        pending.splice(0, pending.length, ...others, ...siblings);
      }
      skipped = 0;
    }
  });
}

async function withSlot<T>(
  job: DispatchJob, signal: AbortSignal, recovered: Map<string, HeldSlot>, run: () => Promise<T>,
): Promise<T> {
  let slot: Slot;
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      const index = pending.indexOf(slot);
      if (index >= 0) pending.splice(index, 1);
      reject(new DispatchFailure("CANCELLED"));
    };
    slot = { key: job.agentIdempotencyKey, worktree: !!job.branchName && !job.targetWorkspaceId, recovered, server: job.serverId, root: job.rootCommanderId, signal, calls: 0, finished: false, start(busy) {
      signal.removeEventListener("abort", abort);
      if (busy) reject(new DispatchFailure("DISPATCH_BUSY"));
      else resolve();
    } };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    pending.push(slot);
    pump();
  });
  try {
    return await run();
  } finally {
    slot!.finished = true;
    if (!slot!.calls) running.delete(signal);
    pump();
  }
}

// A metadata nonce alone is never an authorization. Only the originating SDK
// call can supply a live, one-use grant and its subsequent open receipt.
const creations = new Map<string, {
  approval: SwarmLaunchApproval; consumed: boolean; opening: boolean;
} & ({
  job: SwarmDispatchJob; store: SwarmStore; verifyCheckout(): Promise<boolean>;
} | {
  job: SwarmWorkerDispatchJob; current(): boolean; recordOpen(): Promise<boolean>;
})>();

export function consumeSwarmCreate(nonce: string, job: DispatchJob, request: SwarmCreateRequest) {
  const grant = creations.get(nonce);
  if (!grant || grant.consumed || !isDeepStrictEqual(grant.job, job)) return false;
  if ("current" in grant && (!grant.current() || !validWorkerCreate(grant.job, request))) return false;
  const { config, workspaceId, env } = request;
  const { launchConfig, targetCwd } = grant.approval;
  const options = config.providerOptions ?? {};
  if (!config.cwd || !isAbsolute(config.cwd) || resolve(config.cwd) !== targetCwd ||
      workspaceId !== job.targetWorkspaceId || config.provider !== job.provider || config.model !== job.model ||
      config.modeId !== launchConfig.modeId || config.thinkingOptionId !== launchConfig.thinkingOptionId ||
      !isDeepStrictEqual(options, launchConfig.options ?? {}) ||
      (config.featureValues !== undefined && !isDeepStrictEqual(config.featureValues, options)) ||
      config.toolPolicy !== undefined || config.internal || Object.keys(config.mcpServers ?? {}).length ||
      (env !== undefined && !isDeepStrictEqual(env, {}))) return false;
  grant.consumed = true;
  return true;
}

export function swarmOpenReceipt(nonce: string, job: DispatchJob, request?: SwarmWorkerOpenRequest) {
  const grant = creations.get(nonce);
  if (!grant?.consumed || grant.opening || !isDeepStrictEqual(grant.job, job)) return;
  if ("recordOpen" in grant) {
    if (!request || !grant.current() || !validWorkerOpen(grant.job, request, grant.approval)) return;
    grant.opening = true;
    let recorded = false;
    return async () => {
      if (recorded || creations.get(nonce) !== grant || !grant.current()) return false;
      recorded = true;
      return grant.recordOpen();
    };
  }
  if ("workerEpoch" in job) return;
  grant.opening = true;
  return async () => {
    if (!await grant.verifyCheckout()) return false;
    const result = await grant.store.mutateRoot(job.serverId, job.rootCommanderId, state => {
      const current = currentSwarmDispatch(state, job);
      if (creations.get(nonce) !== grant || state.board.status !== "active" ||
          current?.ticket.createNonce !== nonce || current.ticket.status !== "reserved") return null;
      return { reservations: state.reservations.map(ticket => ticket === current.ticket
        ? { ...ticket, openedWithSwarmTools: true } : ticket) };
    });
    return result.ok && result.state.reservations.some(ticket => ticket.createNonce === nonce && ticket.openedWithSwarmTools);
  };
}

function markers({ job, ticket, task }: Current, presetId: string) {
  if (!job.configDigest) throw new DispatchFailure("INVALID_LAUNCH_APPROVAL");
  const labels = {
    [LABEL_KEYS.role]: job.roleId, [LABEL_KEYS.preset]: presetId,
    [SWARM_ROOT_LABEL]: job.rootCommanderId, [SWARM_GENERATION_LABEL]: String(job.generation),
    [SWARM_LABEL_KEYS.runId]: job.runId, [SWARM_LABEL_KEYS.taskId]: job.taskId,
    [SWARM_LABEL_KEYS.dispatchId]: job.dispatchId, [SWARM_LABEL_KEYS.depth]: String(ticket.depth),
    ...(task.allowLeadSpawn && { [SWARM_LABEL_KEYS.lead]: "true" }),
  };
  const metadata = {
    ...labels, [METADATA_KEYS.presetId]: presetId,
    [SWARM_METADATA_KEYS.createNonce]: ticket.createNonce!, [SWARM_LAUNCH_DIGEST_KEY]: job.configDigest,
  };
  return { labels, metadata };
}

function verifiedSpawn(current: Current, presetId: string, handle: Handle, agent: SwarmSpawnedAgent,
  approval: SwarmLaunchApproval) {
  const { ticket, job } = current;
  const expected = markers(current, presetId);
  if (handle.address.serverId !== job.serverId || agent.id !== job.preallocatedAgentId ||
      !ticket.createNonce || ticket.consumedWorkspaceId !== job.targetWorkspaceId || !consistentSwarmMarkers(agent) ||
      !Object.entries(expected.labels).every(([key, value]) => agent.labels?.[key] === value) ||
      !Object.entries(expected.metadata).every(([key, value]) => agent.metadata?.[key] === value)) {
    return "AGENT_IDENTITY_MISMATCH";
  }
  if (!verifySpawnedAgentAgainstPolicy(agent, approval).ok) return "LAUNCH_POLICY_DRIFT";
}

function handoff(task: SwarmTask) {
  // The same message ID must always carry identical bytes, even if a contract
  // receives a new version between a refusal and retry.
  const scope = { writePaths: task.writePaths, claimScopes: task.claimScopes ?? [],
    contractKeys: task.contractRefs.map(ref => ref.contractKey) };
  const boundary = JSON.stringify(scope);
  return "任务 " + task.taskId + "，attempt " + task.attempt + "，已就绪。"
    + (boundary.length <= 700 ? "边界 " + boundary + "。" : "写入边界及契约见黑板。")
    + '先调用 team_swarm_board(action:"read", taskId:' + JSON.stringify(task.taskId)
    + ") 核实绑定、交接和权限，再 claim。边界不明时停止。";
}

function deliveryKey(job: SwarmDispatchJob) {
  const { runId, generation, dispatchId, attempt, preallocatedAgentId: agentId } = job;
  return swarmDeliveryKey({ runId, generation, dispatchId, attempt, agentId });
}

export class SwarmDispatchCoordinator {
  private readonly deps: SwarmDispatchDependencies;
  private readonly now: () => number;
  private readonly leases: SwarmDispatchLeases;
  private readonly active = new Map<string, {
    controller: AbortController; promise: Promise<SwarmDispatchResultItem>; lastCommitted: SwarmDispatchJob;
    report?: (outcome: SwarmDispatchJob) => void;
  }>();
  private readonly activeWorkers = new Map<string, {
    controller: AbortController; promise: Promise<SwarmWorkerDispatchResult>;
  }>();
  private readonly failedProbeAfter = new Map<string, number>();
  private disposed = false;
  private readonly receipts = new Set<Promise<void>>();
  private readonly scans = new Map<string, Promise<Map<string, HeldSlot>>>();

  private recoverSlots(serverId: string) {
    const scanning = this.scans.get(serverId);
    if (scanning) return scanning;
    const scan = this.deps.store.readClaimRoots(serverId).then(snapshot => {
      if (!snapshot.complete) throw new DispatchFailure("CLAIM_INDEX_UNAVAILABLE");
      const held = new Map<string, HeldSlot>();
      for (const state of snapshot.roots) {
        for (const job of state.dispatchJobs ?? []) {
          if (holdsSwarmDispatchSlot(job)) {
            held.set(job.agentIdempotencyKey, { root: job.rootCommanderId, worktree: workspacePending(job) });
          }
        }
        const pool = this.deps.workers?.getState(serverId, state.rootCommanderId);
        for (const job of pool?.workerDispatchJobs ?? []) {
          if (workerHoldsSlot(job)) {
            held.set(job.agentIdempotencyKey, { root: job.rootCommanderId, worktree: workspacePending(job) });
          }
        }
      }
      return held;
    }).catch(error => {
      this.scans.delete(serverId);
      throw error;
    });
    this.scans.set(serverId, scan);
    return scan;
  }

  // A completion callback can arrive before the local timeout CAS or after
  // the request has returned. Serialize it behind its own dispatch, then pin
  // the receipt on disk even when the host cannot yet refresh the workspace.
  private observeWorkspace(original: SwarmDispatchJob, id: string, signal: AbortSignal) {
    const owner = this.active.get(this.key(original));
    const settle = async () => {
      await owner?.promise;
      const state = this.deps.store.getState(original.serverId, original.rootCommanderId);
      const job = state?.dispatchJobs?.find(item => item.dispatchId === original.dispatchId);
      if (!job || !workspacePending(job) || job.completedWorkspaceId || !isDeepStrictEqual(job, {
        ...original, phase: job.phase, phaseUpdatedAtMs: job.phaseUpdatedAtMs, errorCode: job.errorCode,
        recoveryCount: job.recoveryCount,
      })) return;
      const pinned = await this.transition(job, "outcome_unknown", {
        completedWorkspaceId: id, errorCode: job.errorCode ?? "WORKSPACE_CREATE_UNKNOWN",
      });
      // A keyed terminal event can precede resolution of the SDK transport
      // promise. Its persisted ID ends this physical create, even if refresh
      // must wait for the next directory scan.
      const slot = running.get(signal);
      if (slot?.finished && slot.key === pinned.agentIdempotencyKey && running.delete(signal)) pump();
      if (!this.disposed) await this.dispatch(pinned);
    };
    const receipt = settle().catch(error => {
      if (!this.disposed && (!(error instanceof DispatchFailure) || error.message !== "VERSION_CONFLICT")) {
        console.warn("Swarm workspace receipt persistence failed. Recovery will check the host directory.");
      }
    }).finally(() => this.receipts.delete(receipt));
    this.receipts.add(receipt);
  }

  private async unresolved(state: SwarmRootRuntimeState, job: SwarmDispatchJob, ticket: SwarmReservation) {
    const deadline = swarmDispatchRecoveryDeadline(state, job, ticket, this.leases);
    if (job.phase !== "outcome_unknown" || deadline === null || this.now() < deadline) return swarmDispatchResult(job);
    const next = await this.transition(job, "outcome_unknown", { errorCode: job.errorCode }, { recovery: true });
    return swarmDispatchResult(next);
  }

  private settleDrainingHandoff(job: SwarmDispatchJob, unavailable: boolean, refused = false) {
    if (unavailable && !refused) {
      return this.transition(job, "outcome_unknown", { errorCode: "DELIVERY_UNKNOWN" }, { recovery: true });
    }
    return this.transition(job, "failed", { errorCode: refused ? "SEND_REJECTED" : "DELIVERY_UNKNOWN" },
      { recovery: true, clearIntent: true });
  }

  /** Probe existing side effects only. Never cross into prepare, create or send from this path. */
  private async settleExisting(job: SwarmDispatchJob, signal: AbortSignal) {
    const { state, ticket, task } = this.current(job);
    const draining = state.board.status === "draining";
    if (signal.aborted || this.disposed || ["started", "manual", "failed", "cancelled"].includes(job.phase)) return swarmDispatchResult(job);
    if (workspacePending(job)) {
      const receipt = await probeSwarmWorkspace(this.deps.paseo, job, ticket.workspaceId, signal, this.leases.probe);
      if (signal.aborted) return swarmDispatchResult(job);
      if (receipt) {
        // The original launch authority ended with the interrupted call. Keep
        // the actual directory for explicit reuse and release the reservation.
        return swarmDispatchResult(await this.transition(job, "cancelled", { ...receipt, errorCode: "WORKSPACE_RECOVERED" },
          { recovery: true, release: true }));
      }
      if (job.phase === "provisioning") {
        return swarmDispatchResult(await this.transition(job, "outcome_unknown",
          { errorCode: "WORKSPACE_CREATE_UNKNOWN" }, { recovery: true }));
      }
      return this.unresolved(state, job, ticket);
    }
    const intent = state.deliveryState?.[deliveryKey(job)]?.inFlightMessageId;
    if (draining && job.phase === "queued") {
      return swarmDispatchResult(task.ownerAgentId === job.preallocatedAgentId ? await this.transition(job, "started") : job);
    }
    if (draining && !intent && ["staged", "workspace_ready", "waiting_dependency", "bound", "provisioning"].includes(job.phase)) {
      return swarmDispatchResult(await this.transition(job, "cancelled", { errorCode: "RUN_DRAINING" }, { release: true }));
    }
    const probe = await probeSwarmDispatch(this.deps.paseo, job, signal, this.leases.probe);
    if (signal.aborted) return swarmDispatchResult(job);
    if (probe.status === "missing" && ticket.status === "bound" && !intent &&
        (job.initialSendRefused || job.errorCode === "SEND_REJECTED")) {
      return swarmDispatchResult(await this.transition(job, "failed", { errorCode: "SEND_REJECTED" },
        { recovery: true, release: true }));
    }
    const verified = probe.status === "found" && ticket.openedWithSwarmTools && ticket.createNonce &&
      probe.agent.metadata?.[SWARM_METADATA_KEYS.createNonce] === ticket.createNonce &&
      probe.agent.metadata?.[SWARM_LAUNCH_DIGEST_KEY] === job.configDigest &&
      probe.agent.workspaceId === job.targetWorkspaceId;
    if (ticket.status === "bound" && intent === job.initialMessageId) {
      if (verified && probe.queued) {
        const phase = task.ownerAgentId === job.preallocatedAgentId ? "started" : "queued";
        return swarmDispatchResult(await this.transition(job, phase, {}, { recovery: true, clearIntent: true }));
      }
      if (draining) {
        if (probe.status === "unknown" && job.phase === "outcome_unknown") return this.unresolved(state, job, ticket);
        return swarmDispatchResult(await this.settleDrainingHandoff(job, probe.status === "unknown"));
      }
      if (job.phase === "bound") {
        return swarmDispatchResult(await this.transition(job, "outcome_unknown", { errorCode: "DELIVERY_UNKNOWN" }, { recovery: true }));
      }
    }
    if (verified && !intent && (draining || probe.agent.archivedAt || probe.agent.status === "closed")) {
      return swarmDispatchResult(await this.transition(job, "cancelled", {}, { recovery: true, release: true }));
    }
    if (job.phase === "creating") {
      return swarmDispatchResult(await this.transition(job, "outcome_unknown",
        { errorCode: "AGENT_CREATE_UNKNOWN" }, { recovery: true }));
    }
    return this.unresolved(state, job, ticket);
  }

  constructor(deps: SwarmDispatchDependencies) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.leases = { ...SWARM_DISPATCH_LEASES, ...deps.leases };
    if (Object.values(this.leases).some(value => !Number.isSafeInteger(value) || value < 1)) {
      throw new RangeError("INVALID_DISPATCH_LEASE");
    }
  }

  isDispatching(job: SwarmDispatchJob) {
    return this.active.has(this.key(job));
  }

  private key(job: SwarmDispatchJob) {
    return JSON.stringify([job.serverId, job.rootCommanderId, job.runId, job.generation, job.dispatchId, job.attempt]);
  }

  dispatch(job: SwarmDispatchJob, signal?: AbortSignal): Promise<SwarmDispatchResultItem> {
    if (this.deps.store.isRootLockHeld() || this.deps.claims.isWorkspaceLockHeld()) {
      return Promise.reject(new DispatchFailure("DISPATCH_LOCK_HELD"));
    }
    const key = this.key(job);
    const running = this.active.get(key);
    if (running) return running.promise;
    if (this.disposed || signal?.aborted) return Promise.resolve(swarmDispatchResult(job));
    const report = this.deps.captureDispatchOutcome?.(job);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const execute = async () => {
      const snapshot = this.deps.store.getState(job.serverId, job.rootCommanderId);
      if (needsHostProbe(job, snapshot)) return this.settleExisting(job, controller.signal);
      const held = await this.recoverSlots(job.serverId).catch(error => {
        // An unrelated corrupt claim blocks admission, but an interrupted
        // creation can still be inspected without creating or sending.
        if (job.phase === "creating") return null;
        throw error;
      });
      if (!held) return this.settleExisting(job, controller.signal);
      return withSlot(job, controller.signal, held, () => this.execute(job, controller.signal));
    };
    const promise = execute()
      .catch(error => {
        const current = this.deps.store.getState(job.serverId, job.rootCommanderId);
        const latest = current?.dispatchJobs?.find(item => this.key(item) === key);
        const result = swarmDispatchResult(latest ?? job);
        if (controller.signal.aborted || latest?.phase === "started") return result;
        const code = error instanceof DispatchFailure ? error.message : "DISPATCH_UNAVAILABLE";
        return { ...result, errorCode: code };
      }).finally(() => {
        signal?.removeEventListener("abort", abort);
        this.active.delete(key);
      });
    this.active.set(key, { controller, promise, lastCommitted: job, report });
    return promise;
  }

  dispatchAll(jobs: readonly SwarmDispatchJob[], signal?: AbortSignal) {
    return Promise.all(jobs.map(job => this.dispatch(job, signal)));
  }

  dispatchWorker(expected: SwarmWorkerDispatchJob, signal?: AbortSignal, batchSignal?: AbortSignal): Promise<SwarmWorkerDispatchResult> {
    const { store, claims, workers, paseo } = this.deps;
    if (!workers) return Promise.reject(new DispatchFailure("POOL_DISPATCH_REQUIRED"));
    if (store.isRootLockHeld() || claims.isWorkspaceLockHeld()) {
      return Promise.reject(new DispatchFailure("DISPATCH_LOCK_HELD"));
    }
    const parsed = SwarmWorkerDispatchJobSchema.safeParse(expected);
    if (!parsed.success) return Promise.reject(new DispatchFailure("INVALID_DISPATCH"));
    const job = parsed.data;
    // A stale batch must not share a promise with a concurrent approved launch under the same key.
    if (job.phase === "awaiting_authorization") return Promise.resolve(swarmWorkerDispatchResult(job));
    const key = job.agentIdempotencyKey;
    const prior = this.activeWorkers.get(key);
    if (prior) return prior.promise;
    if (this.disposed || signal?.aborted) return Promise.resolve(swarmWorkerDispatchResult(job));
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const local = controller.signal;
    const { serverId, rootCommanderId } = job;
    const updateSlot = (held: Map<string, HeldSlot>) => {
      const latest = workers.getState(serverId, rootCommanderId)?.workerDispatchJobs.find(row => row.agentIdempotencyKey === key);
      if (latest && workerHoldsSlot(latest)) held.set(key, { root: rootCommanderId, worktree: workspacePending(latest) });
      else held.delete(key);
      pump();
    };
    const execute = async () => {
      await store.ensureLoaded(serverId, rootCommanderId);
      return executeSwarmWorkerDispatch(job, {
        paseo, store, port: workers, signal: local, batchSignal: batchSignal ?? local, leases: this.leases, now: this.now,
        root: () => store.getState(serverId, rootCommanderId), isStopped: this.deps.isStopped,
        withSlot: async (current, run) => {
          const held = await this.recoverSlots(serverId);
          return withSlot(current, local, held, () => run().finally(() => updateSlot(held)));
        },
        track: call => trackCall(local, call),
        observeSend: (request, confirmed) => {
          // The SDK may settle after the bounded wait. Serialize only the receipt
          // behind its owner. Disposal never waits on a hung SDK promise.
          const owner = this.activeWorkers.get(key);
          void request.then(() => {
            if (this.disposed) return;
            const receipt = Promise.resolve(owner?.promise).then(async () => {
              if (this.disposed) return;
              await confirmed();
              await this.scans.get(serverId)?.then(updateSlot);
            }).catch(error => {
              if (!(error instanceof DispatchFailure) || error.message !== "VERSION_CONFLICT") {
                console.warn("Swarm worker send receipt persistence failed. Recovery will check the host.");
              }
            }).finally(() => this.receipts.delete(receipt));
            this.receipts.add(receipt);
          }, () => {});
        },
        grant: (creating, approval, current, recordOpen) => {
          const nonce = creating.createNonce!;
          creations.set(nonce, { job: creating, approval, current, recordOpen, consumed: false, opening: false });
          return () => { creations.delete(nonce); };
        },
        placement: async (current, context, cwd) => {
          const placement = await this.verifyPlacement(current, context, local, cwd);
          return { identity: placement.identity, directory: placement.workspace?.directory ?? placement.directory! };
        },
        provision: async (current, context, duration, beforeCreate) => {
          const scope = await this.workspaceScope(current, context, local);
          return this.provisionTarget(current, context, local, scope, duration, current.baseBranch, beforeCreate);
        },
      });
    };
    const promise = execute().catch(error => {
      const code = error instanceof DispatchFailure ? error.message : "DISPATCH_UNAVAILABLE";
      return swarmWorkerDispatchResult(job, code);
    }).finally(() => {
      signal?.removeEventListener("abort", abort);
      this.activeWorkers.delete(key);
      void this.scans.get(serverId)?.then(updateSlot, () => {});
    });
    this.activeWorkers.set(key, { controller, promise });
    return promise;
  }

  async dispatchWorkers(jobs: readonly SwarmWorkerDispatchJob[], signal?: AbortSignal) {
    const batches = new Map<string, AbortController>();
    const abort = () => batches.forEach(controller => controller.abort());
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.all(jobs.map(job => {
        const scope = JSON.stringify([job.serverId, job.rootCommanderId, job.runId, job.generation]);
        let batch = batches.get(scope);
        if (!batch) {
          batch = new AbortController();
          batches.set(scope, batch);
        }
        return this.dispatchWorker(job, signal, batch.signal);
      }));
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  // Cold lifecycle events and plan preflight can inspect failed receipts before
  // reconciliation. Neither path may resume a launch or a welcome message.
  async probeFailedWorkers(state: SwarmRootRuntimeState, signal?: AbortSignal, agentId?: string) {
    if (this.disposed || signal?.aborted || !state.board.poolProtocol || state.corrupted || state.board.status === "completed" ||
        this.deps.store.isRootLockHeld() || this.deps.claims.isWorkspaceLockHeld()) return [];
    const jobs = state.workerDispatchJobs?.filter(job => job.phase === "failed" &&
      (agentId === undefined || job.preallocatedAgentId === agentId) && needsSwarmWorkerRecovery(job, state)) ?? [];
    const ended = await Promise.all(jobs.map(job => probeFailedSwarmWorker(this.deps.paseo, job, signal, this.leases.probe)));
    return jobs.filter((_, index) => ended[index]);
  }

  async recoverWorkers(state: SwarmRootRuntimeState, signal?: AbortSignal, mode: "background" | "explicit" = "explicit") {
    if (!state.board.poolProtocol || state.corrupted || !state.reconciled || state.board.status === "completed") return [];
    const projection = this.deps.workers?.getState(state.serverId, state.rootCommanderId);
    // Turn hooks and board updates can arrive in bursts. Only another event
    // can retry a failed worker, and explicit recovery may always recheck it.
    const nowMs = this.now();
    for (const [key, deadline] of this.failedProbeAfter) {
      if (deadline <= nowMs) this.failedProbeAfter.delete(key);
    }
    const jobs = projection?.workerDispatchJobs.filter(job => needsSwarmWorkerRecovery(job, projection) &&
      (job.phase !== "failed" || mode === "explicit" || !this.failedProbeAfter.has(job.agentIdempotencyKey)) &&
      job.runId === state.board.runId && job.generation === state.runGeneration) ?? [];
    for (const job of jobs) {
      if (job.phase === "failed") this.failedProbeAfter.set(job.agentIdempotencyKey, nowMs + this.leases.probe);
    }
    const probes = jobs.filter(job => job.phase === "failed" || job.inFlightMessageId || job.phase === "outcome_unknown" ||
      job.phase === "creating" || job.phase === "provisioning");
    const settled = await this.dispatchWorkers(probes, signal);
    if (state.board.status === "active") {
      settled.push(...await this.dispatchWorkers(jobs.filter(job => !probes.includes(job)), signal));
    }
    const failed = settled.find(item => item.errorCode && persistenceErrors.has(item.errorCode));
    if (failed) throw new DispatchFailure(failed.errorCode);
    return settled;
  }

  private async recoverBatch(jobs: readonly SwarmDispatchJob[], signal?: AbortSignal) {
    const results = await this.dispatchAll(jobs, signal);
    // Direct dispatch reports per-job errors. Recovery must fail before filtering
    // repeated outcome_unknown results so Watchdog retains its write retry count.
    const failed = results.find(item => item.errorCode && persistenceErrors.has(item.errorCode));
    if (failed) throw new DispatchFailure(failed.errorCode);
    return results;
  }

  /** Call after authoritative Root reconciliation, and again on dependency or claim edges. */
  async recover(state: SwarmRootRuntimeState, signal?: AbortSignal) {
    if (this.deps.workers && state.board.poolProtocol) await this.recoverWorkers(state, signal, "background");
    // Probe uncertain receipts before admitting new work. A confirmed queue
    // item can free the last cold slot for a staged sibling in this same pass.
    const probes = state.dispatchJobs?.filter(job => needsHostProbe(job, state) &&
      !(state.board.status === "draining" && this.isDispatching(job)) &&
      !["failed", "cancelled", "manual", "started"].includes(job.phase)) ?? [];
    const settled = (await this.recoverBatch(probes, signal))
      .filter((result, index) => result.state !== "outcome_unknown" || probes[index].phase !== "outcome_unknown");
    if (state.board.status !== "active") return settled;
    const jobs = state.dispatchJobs?.filter(job => {
      if (job.phase === "outcome_unknown" || probes.includes(job)) return false;
      if (["failed", "cancelled", "manual", "started"].includes(job.phase)) return false;
      if (job.phase === "waiting_dependency") return isSwarmTaskReady(state.board, job.taskId);
      if (job.phase === "queued") return state.board.tasks.some(task => task.taskId === job.taskId &&
        task.ownerAgentId === job.preallocatedAgentId && task.attempt === job.attempt);
      return true;
    });
    return [...settled, ...await this.recoverBatch(jobs ?? [], signal)];
  }

  async dispose() {
    this.disposed = true;
    const pending = [...this.active.values(), ...this.activeWorkers.values()];
    for (const entry of pending) entry.controller.abort();
    await Promise.allSettled(pending.map(entry => entry.promise));
    await Promise.allSettled(this.receipts);
    this.scans.clear();
    pump();
  }

  private current(job: SwarmDispatchJob) {
    const value = currentSwarmDispatch(this.deps.store.getState(job.serverId, job.rootCommanderId), job);
    if (!value) throw new DispatchFailure("VERSION_CONFLICT");
    if (!value.state.reconciled) throw new DispatchFailure("NOT_RECONCILED");
    return value;
  }

  private live(job: SwarmDispatchJob, signal: AbortSignal) {
    if (signal.aborted || this.disposed) throw new DispatchFailure("CANCELLED");
    const result = this.current(job);
    const { board } = result.state;
    if (board.status !== "active" || !checkSwarmBriefPlan(board.brief, board).ok || result.task.awaitingRedispatch ||
        result.task.dropped || result.task.returnedBy === job.preallocatedAgentId ||
        board.returnedWorktrees?.some(tree => !tree.workspaceId || tree.workspaceId === job.targetWorkspaceId)) {
      throw new DispatchFailure("RUN_DRAINING");
    }
    return result;
  }

  /** All continuations enter with an immutable expected job, never a whole stale Root patch. */
  private async transition(
    job: SwarmDispatchJob, phase: Phase, change: Change = {},
    options: {
      recovery?: boolean;
      signal?: AbortSignal;
      workspace?: VerifiedSwarmWorkspace;
      intent?: string;
      clearIntent?: boolean;
      bind?: boolean;
      canResume?: SwarmDispatchContext["canResume"];
      release?: boolean;
    } = {},
  ): Promise<SwarmDispatchJob> {
    const { store, claims } = this.deps;
    const { serverId, rootCommanderId, dispatchId } = job;
    const { workspace, signal } = options;
    const apply = (lease?: WorkspaceClaimLease) => store.withRootLock(serverId, rootCommanderId, async () => {
      const { state, task, ticket } = signal ? this.live(job, signal) : this.current(job);
      if (phase === "manual" && state.board.poolProtocol) {
        phase = "failed";
        options.release = true;
      }
      if (job.phase === "waiting_dependency" && options.canResume?.(state) === false) {
        return { ok: true as const, state };
      }
      const nowMs = Math.max(this.now(), job.phaseUpdatedAtMs, state.updatedAtMs);
      const next: SwarmDispatchJob = {
        ...job, phase, errorCode: null, ...change, phaseUpdatedAtMs: nowMs,
        recoveryCount: job.recoveryCount + (options.recovery ? 1 : 0),
        deliveryOwner: phase === "manual" ? "native" : job.deliveryOwner,
      };
      if (options.intent || phase === "queued" || phase === "started") delete next.initialSendRefused;
      if (options.clearIntent && change.errorCode === "SEND_REJECTED") next.initialSendRefused = true;
      const patch: SwarmRootPatch = {
        dispatchJobs: state.dispatchJobs!.map(item => item.dispatchId === dispatchId ? next : item),
        ...(signal && { shouldCommit: () => !signal.aborted && !this.disposed }),
      };
      let updated = ticket;
      if (job.phase === "staged" && phase === "provisioning" &&
          nowMs >= swarmDispatchDeadline(job, ticket, this.leases)!) throw new DispatchFailure("DISPATCH_TIMEOUT");
      if (phase === "provisioning" || phase === "workspace_ready" || phase === "creating") {
        if (ticket.status !== "reserved" || task.status !== "pending" || nowMs >= ticket.expiresAtMs) {
          throw new DispatchFailure("RESERVATION_EXPIRED");
        }
        const expiresAtMs = swarmDispatchDeadline(next, ticket, this.leases)!;
        if (expiresAtMs <= nowMs) throw new DispatchFailure("DISPATCH_TIMEOUT");
        updated = { ...ticket, expiresAtMs, updatedAtMs: nowMs, targetWorkspaceId: next.targetWorkspaceId,
          targetBranchName: next.branchName };
      }
      if (phase === "creating") {
        const consumed = consumeSwarmReservation([updated], {
          dispatchId, createNonce: randomUUID(), nowMs, provider: job.provider, workspaceId: job.targetWorkspaceId,
          branchName: job.branchName, workspaceProvenanceVerified: task.isolation === "worktree" && !!workspace,
        });
        if (!consumed.ok) throw new DispatchFailure("RESERVATION_MISMATCH");
        updated = consumed.reservation;
      }
      if (options.bind && ticket.status !== "bound") {
        const evidence = {
          agentId: job.preallocatedAgentId, dispatchId, generation: job.generation, parentAgentId: job.parentAgentId,
          rootCommanderId, roleId: job.roleId, provider: job.provider, taskAttempt: job.attempt, createNonce: ticket.createNonce,
          workspaceId: job.targetWorkspaceId, branchName: job.branchName, workspaceProvenanceVerified: task.isolation === "worktree",
        };
        const bound = bindSwarmReservation([ticket], {
          ...evidence, nowMs, liveAgentsById: new Map([[job.preallocatedAgentId, evidence]]),
        });
        if (!bound.ok) throw new DispatchFailure("BINDING_REJECTED");
        updated = bound.reservation;
      }
      if (options.release) {
        updated = { ...ticket, status: "released", releaseReason: "cancelled", updatedAtMs: nowMs };
      } else if (phase === "manual") {
        if (ticket.createNonce || ticket.status !== "reserved") throw new DispatchFailure("VERSION_CONFLICT");
        updated = { ...ticket, autoDispatch: false, deliveryOwner: "native", updatedAtMs: nowMs,
          expiresAtMs: nowMs + this.leases.total };
      }
      if (updated !== ticket) patch.reservations = state.reservations.map(item => item === ticket ? updated : item);
      stageSwarmDispatchAlert(state, patch, next);
      if (options.intent || options.clearIntent) {
        const key = deliveryKey(job);
        const head = state.journal?.seq ?? 0;
        const cursor = state.deliveryState?.[key] ?? initialSwarmDeliveryState(head);
        if (options.intent && (!isSwarmTaskReady(state.board, job.taskId) || ticket.status !== "bound" ||
            cursor.inFlightMessageId || cursor.pausedReason || handoff(task) !== options.intent)) {
          throw new DispatchFailure("VERSION_CONFLICT");
        }
        if (options.intent || cursor.inFlightMessageId === job.initialMessageId) {
          patch.deliveryState = { ...state.deliveryState, [key]: {
            ...cursor, inFlightMessageId: options.intent ? job.initialMessageId : null,
            inFlightThroughSeq: options.intent ? head : null,
            inFlightPayloadHash: options.intent ? digest(options.intent) : null,
          } };
        }
      }
      const persist = () => store.saveState(state, patch);
      if (!lease) return persist();
      if (workspace) {
        const context = lease.claimContext(workspace.workspaceId);
        const key = JSON.stringify([serverId, ...workspace.deviceInode.split(":")]);
        if (!context.indexAvailable || context.workspaceIdentity(workspace.workspaceId) !== key) {
          throw new DispatchFailure("WORKSPACE_CHANGED");
        }
      }
      return lease.commit({ ...state, ...patch, board: state.board }, persist);
    });

    const savedJob = (state: SwarmRootRuntimeState) => {
      const updated = state.dispatchJobs!.find(item => item.dispatchId === dispatchId)!;
      const active = this.active.get(this.key(job));
      if (active) active.lastCommitted = updated;
      // Notify once, after the durable transition. A later claim only acknowledges an accepted send.
      if (phase === "manual" || phase === "failed" || phase === "queued" ||
          (phase === "started" && job.phase !== "queued")) active?.report?.(updated);
      if (!holdsSwarmDispatchSlot(updated)) {
        void this.scans.get(job.serverId)?.then(held => {
          held.delete(job.agentIdempotencyKey);
          pump();
        }, () => {});
      }
      return updated;
    };
    const current = this.current(job);
    if (workspace || (options.release && (current.task.isolation === "worktree" || current.task.writePaths.length))) {
      // A sibling may publish another new checkout while resolving these IDs.
      // Rebuild from the current Root if the acquired set is no longer complete.
      for (let retry = 0; retry <= MAX_DISPATCH_WORKSPACE_SET_RETRIES; retry++) {
        const ids = new Set(workspaceClaimIds(this.current(job).state));
        if (workspace) ids.add(workspace.workspaceId);
        const saved = await claims.withWorkspaceLocks({ serverId, rootCommanderId, workspaceIds: [...ids] }, async lease => {
          if (workspaceClaimIds(this.current(job).state).some(id => !ids.has(id))) return null;
          return apply(lease);
        });
        if (!saved) continue;
        if (!saved.ok) throw new DispatchFailure(saved.code);
        return savedJob(saved.state);
      }
      throw new DispatchFailure("VERSION_CONFLICT");
    }
    const saved = await apply();
    if (!saved.ok) throw new DispatchFailure(saved.code);
    return savedJob(saved.state);
  }

  private async context(job: SwarmDispatchJob, signal: AbortSignal) {
    const { state } = this.live(job, signal);
    const context = await boundedRead(() => this.deps.resolveContext(job, state, signal), signal, this.leases.probe);
    if (!context || !matchesSwarmDispatchGeneration(context, state.configGeneration) ||
        context.member.provider !== job.provider || context.member.model !== job.model) {
      throw new DispatchFailure("MODE_REAPPROVAL_REQUIRED");
    }
    return context;
  }

  private async policy(job: SwarmDispatchJob, context: SwarmDispatchContext, signal: AbortSignal,
    workspace?: VerifiedSwarmWorkspace) {
    const { ticket } = this.live(job, signal);
    const targetWorkspaceId = workspace?.workspaceId ?? job.targetWorkspaceId;
    const decision = await evaluateSwarmLaunchPolicy(this.deps.paseo, {
      ...context, serverId: job.serverId, rootCommanderId: job.rootCommanderId, callerAgentId: job.parentAgentId,
      callerWorkspaceId: ticket.workspaceId, targetWorkspaceId, signal,
      targetCwd: workspace?.directory ?? (targetWorkspaceId === ticket.workspaceId ? context.workspaceDirectory : undefined)
        ?? context.callerCwd,
    });
    if (decision.allowed && (job.policyVersion !== decision.policyVersion ||
        computeSwarmLaunchConfigDigest(decision.launchConfig, job.targetWorkspaceId, job.policyVersion,
          job.targetWorkspaceId ? decision.targetCwd : context.callerCwd) !== job.configDigest)) {
      throw new DispatchFailure("MODE_REAPPROVAL_REQUIRED");
    }
    return decision;
  }

  private async workspaceScope(job: DispatchJob, context: SwarmDispatchContext, signal: AbortSignal) {
    const snapshot = await this.deps.store.readClaimRoots(job.serverId);
    if (!snapshot.complete) throw new DispatchFailure("CLAIM_INDEX_UNAVAILABLE");
    const parentWorkspaceId = "workerEpoch" in job ? job.callerWorkspaceId : this.live(job, signal).ticket.workspaceId;
    return {
      serverId: job.serverId, rootServerId: job.serverId, projectId: context.projectId, parentWorkspaceId,
      returnedWorktrees: snapshot.roots.flatMap(root => root.board.returnedWorktrees ?? []),
      deviceAliases: this.deps.store.getMigratedDeviceAliases(),
      getDesktopProtectedAgentIds: context.getDesktopProtectedAgentIds, signal,
    };
  }

  private async verifyPlacement(job: DispatchJob, context: SwarmDispatchContext, signal: AbortSignal, agentCwd?: string) {
    const current = "workerEpoch" in job ? undefined : this.live(job, signal);
    const { paseo, claims } = this.deps;
    const id = job.targetWorkspaceId;
    if (!id) throw new DispatchFailure("WORKSPACE_UNAVAILABLE");
    if (current ? current.task.isolation === "worktree" : !!job.branchName) {
      const scope = await this.workspaceScope(job, context, signal);
      let baseBranch = current?.task.workspaceId ? current.task.baseRef ?? undefined : undefined;
      // Only a pre-existing worktree pins a base. Provisioning can branch off a ref such as HEAD.
      if ("workerEpoch" in job && !job.provisioningDigest) baseBranch = job.baseBranch;
      const result = await verifyExistingSwarmWorkspace(paseo, {
        ...scope, existingWorkspaceId: id, expectedBranchName: job.branchName ?? undefined, baseBranch, agentCwd,
      });
      if (!result.ok) throw new DispatchFailure(result.code);
      return { workspace: result, identity: result.deviceInode };
    }
    const [parent, workspace, index] = await Promise.all([
      boundedRead(() => paseo.agents.ref(job.parentAgentId).refresh(), signal, this.leases.probe),
      boundedRead(() => paseo.workspaces.ref(id).refresh(), signal, this.leases.probe),
      this.workspaceScope(job, context, signal),
    ]);
    if (index.parentWorkspaceId !== id || !isActiveSwarmWorkspace(workspace, id) ||
        workspace.projectId !== context.projectId || parent?.agent.id !== job.parentAgentId ||
        parent.agent.workspaceId !== id || !isAbsolute(context.callerCwd)) throw new DispatchFailure("PARENT_MISMATCH");
    if (workspace.setupStatus === "blocked") throw new DispatchFailure("WORKSPACE_SETUP_BLOCKED");
    if (!workspace.workspaceDirectory || !isAbsolute(workspace.workspaceDirectory)) {
      throw new DispatchFailure("MODE_REAPPROVAL_REQUIRED");
    }
    const protectedIds = new Set<string>();
    for (const tree of index.returnedWorktrees) {
      if (!tree.workspaceId) throw new DispatchFailure("CLAIM_INDEX_UNAVAILABLE");
      if (tree.workspaceId === id) throw new DispatchFailure("RETURNED_WORKTREE");
      protectedIds.add(tree.workspaceId);
    }
    try {
      if (await realpath(parent.agent.cwd) !== await realpath(context.callerCwd)) throw new Error();
      const directories = new Set([context.callerCwd, agentCwd ?? workspace.workspaceDirectory]);
      const locations = [];
      for (const cwd of directories) {
        locations.push(await claims.verifyCheckout(job.serverId, id, cwd, protectedIds, workspace.workspaceDirectory, true));
      }
      return { workspace: undefined, identity: JSON.stringify(locations), directory: workspace.workspaceDirectory };
    } catch {
      throw new DispatchFailure("CHECKOUT_UNVERIFIED");
    }
  }

  private async provision(job: SwarmDispatchJob, context: SwarmDispatchContext, signal: AbortSignal) {
    const scope = await this.workspaceScope(job, context, signal);
    const { task, ticket } = this.live(job, signal);
    const duration = swarmDispatchDeadline(job, ticket, this.leases)! - this.now();
    const destination = await this.provisionTarget(job, context, signal, scope, duration, task.baseRef ?? undefined, () => {
      if (this.now() >= ticket.expiresAtMs) throw new DispatchFailure("DISPATCH_TIMEOUT");
      this.live(job, signal);
    });
    if (destination.ok) return destination;
    const { code } = destination;
    const unknown = code === "WORKSPACE_CREATE_UNKNOWN";
    return this.transition(job, unknown ? "outcome_unknown" : "failed",
      { errorCode: code, targetWorkspaceId: unknown ? null : destination.workspaceId ?? null }, { release: !unknown });
  }

  private async provisionTarget(
    job: DispatchJob, context: SwarmDispatchContext, signal: AbortSignal,
    scope: Awaited<ReturnType<SwarmDispatchCoordinator["workspaceScope"]>>, duration: number,
    baseBranch: string | undefined, beforeCreate: () => void,
  ) {
    if (duration <= 0) throw new DispatchFailure("DISPATCH_TIMEOUT");
    // provisionSwarmWorktree collapses transport exceptions to an unknown outcome.
    // Classify the matching host snapshot before the SDK throws a plain Error.
    const { paseo } = this.deps;
    let refusal: string | undefined;
    let outcomeUnknown = false;
    let expired = false;
    let completedId: string | undefined;
    const completed = (id: string) => {
      if (!completedId) {
        completedId = id;
        if (!("workerEpoch" in job)) this.observeWorkspace(job, id, signal);
      }
    };
    const observed: HostPaseoApi = {
      ...paseo, workspaces: {
        ...paseo.workspaces,
        create: async request => {
          if (expired) throw new DispatchFailure("DISPATCH_TIMEOUT");
          beforeCreate();
          try {
            const created = await trackCall(signal, paseo.workspaces.create({
              ...request, metadata: { [SWARM_WORKSPACE_RECEIPT_KEY]: workspaceRequestDigest(job) },
              onEvent(event) {
                if (event.kind !== "workspace" || event.idempotencyKey !== job.workspaceIdempotencyKey) return;
                if (event.phase === "completed" && event.workspaceId && !event.outcomeUnknown) {
                  completed(event.workspaceId);
                }
                const rejected = event.phase === "failed" && !completedId
                  ? workspaceCreationRefusal(event, request.source.kind === "worktree" ? request.source.refName : undefined)
                  : undefined;
                outcomeUnknown ||= !!event.outcomeUnknown && !rejected;
                if (event.phase === "failed" && !outcomeUnknown) {
                  refusal = rejected ?? swarmCreationRefusal({ code: event.errorCode }) ?? "WORKSPACE_CREATE_FAILED";
                }
              },
            }));
            completed(created.id);
            return created;
          } catch (error) {
            refusal ??= swarmCreationRefusal(error);
            throw error;
          }
        },
      },
    };
    const destination = await boundedRead(() => provisionSwarmWorktree(observed, {
      ...scope, canCreateWorktree: true, idempotencyKey: job.workspaceIdempotencyKey,
      callerAgentId: job.parentAgentId, cwd: context.callerCwd, branchName: job.branchName!,
      baseBranch,
    }), signal, duration).catch(() => null).finally(() => { expired = true; });
    if (signal.aborted) throw new DispatchFailure("CANCELLED");
    if (destination?.ok) return destination;
    const code = outcomeUnknown ? "WORKSPACE_CREATE_UNKNOWN" : refusal ?? destination?.code ?? "WORKSPACE_CREATE_UNKNOWN";
    return { ok: false as const, code, workspaceId: destination?.workspaceId ?? completedId };
  }

  private async prepare(job: SwarmDispatchJob, context: SwarmDispatchContext, signal: AbortSignal) {
    const { ticket } = this.live(job, signal);
    const deadline = swarmDispatchDeadline(job, ticket, this.leases)!;
    if (this.now() >= deadline || this.now() >= ticket.expiresAtMs) throw new DispatchFailure("DISPATCH_TIMEOUT");
    let workspace: VerifiedSwarmWorkspace | undefined;
    if (job.targetWorkspaceId) {
      const placement = await this.verifyPlacement(job, context, signal);
      workspace = placement.workspace;
      if (!workspace) context = { ...context, workspaceDirectory: placement.directory };
    }
    let decision = await this.policy(job, context, signal, workspace);
    if (!decision.allowed) return this.transition(job, decision.fallbackToManual ? "manual" : "failed",
      { errorCode: decision.code }, { signal, release: !decision.fallbackToManual });
    if (!job.targetWorkspaceId && !decision.canCreateWorktree) {
      return this.transition(job, "manual", { errorCode: "WORKSPACE_CREATE_UNAUTHORIZED" }, { signal });
    }
    if (job.phase === "staged") job = await this.transition(job, "provisioning", {}, { signal, workspace });
    if (!job.targetWorkspaceId) {
      const destination = await this.provision(job, context, signal);
      if ("phase" in destination) return destination;
      workspace = destination;
      decision = await this.policy(job, context, signal, workspace);
      if (!decision.allowed) {
        return this.transition(job, "failed", { errorCode: decision.code, targetWorkspaceId: workspace.workspaceId,
          branchName: workspace.branch }, { release: true });
      }
    }
    if (job.phase === "provisioning") {
      job = await this.transition(job, "workspace_ready", {
        targetWorkspaceId: workspace?.workspaceId ?? job.targetWorkspaceId,
        branchName: workspace?.branch ?? null, configDigest: decision.configDigest,
      }, { signal, workspace });
    }
    const creating = await this.transition(job, "creating", {}, { signal, workspace });
    return this.create(creating, context, decision, signal);
  }

  private async create(job: SwarmDispatchJob, context: SwarmDispatchContext, approval: SwarmLaunchApproval, signal: AbortSignal) {
    const current = this.live(job, signal);
    const deadline = swarmDispatchDeadline(job, current.ticket, this.leases)!;
    let handle: Handle;
    let refusal: string | undefined;
    let outcomeUnknown = false;
    const nonce = current.ticket.createNonce!;
    const approved = await this.verifyPlacement(job, context, signal, approval.targetCwd);
    const duration = deadline - this.now();
    if (duration <= 0 || this.now() >= current.ticket.expiresAtMs) throw new DispatchFailure("DISPATCH_TIMEOUT");
    creations.set(nonce, {
      job, approval, store: this.deps.store, consumed: false, opening: false,
      verifyCheckout: async () => {
        const fresh = await this.verifyPlacement(job, context, signal, approval.targetCwd);
        return fresh.identity === approved.identity;
      },
    });
    try {
      this.live(job, signal);
      const title = formatSwarmAgentTitle(job.roleId, current.task.title);
      if (current.task.isolation === "worktree") {
        const rootWorkspaceId = job.parentAgentId === job.rootCommanderId ? current.ticket.workspaceId : context.rootWorkspaceId;
        const dispatchKey = this.key(job);
        const getTargetTitle = () => {
          const state = this.deps.store.getState(job.serverId, job.rootCommanderId);
          const latest = state?.dispatchJobs?.find(row => this.key(row) === dispatchKey);
          if (!latest || latest.targetWorkspaceId !== job.targetWorkspaceId ||
              latest.phase === "failed" || latest.phase === "cancelled") return;
          this.live(latest, signal);
          return title;
        };
        void setSwarmWorktreeTitle(this.deps.paseo, job.serverId, rootWorkspaceId, job.targetWorkspaceId!,
          getTargetTitle, signal).catch(() => {});
      }
      handle = await boundedRead(() => trackCall(signal, this.deps.paseo.workspaces.ref(job.targetWorkspaceId!).agents.create({
        agentId: job.preallocatedAgentId, idempotencyKey: job.agentIdempotencyKey,
        parent: job.parentAgentId, title,
        config: approval.launchConfig, ...markers(current, context.presetId),
        onEvent(event) {
          if (event.idempotencyKey !== job.agentIdempotencyKey) return;
          outcomeUnknown ||= !!event.outcomeUnknown;
          if (event.phase === "failed" && !outcomeUnknown) {
            refusal = swarmCreationRefusal({ code: event.errorCode }) ?? "AGENT_CREATE_FAILED";
          }
        },
      })), signal, duration);
    } catch (error) {
      if (signal.aborted) throw new DispatchFailure("CANCELLED");
      return this.reconcile(job, context, signal, outcomeUnknown ? undefined : refusal ?? swarmCreationRefusal(error));
    } finally {
      creations.delete(nonce);
    }
    const snapshot = await boundedRead(() => handle.refresh(), signal, this.leases.probe).catch(() => null);
    if (!snapshot) return this.reconcile(job, context, signal);
    return this.confirm(job, context, approval, handle, snapshot.agent, signal, false, false);
  }

  private async reconcile(job: SwarmDispatchJob, context: SwarmDispatchContext, signal: AbortSignal, refusal?: string) {
    const probe = await probeSwarmDispatch(this.deps.paseo, job, signal, this.leases.probe);
    const { ticket } = this.live(job, signal);
    if (probe.status !== "found") {
      if (ticket.status === "bound" && (job.initialSendRefused || job.errorCode === "SEND_REJECTED")) {
        if (probe.status === "unknown") return job;
        return this.transition(job, "failed", { errorCode: "SEND_REJECTED" }, { recovery: true, release: true });
      }
      if (refusal && probe.status === "missing" && ticket.status !== "bound") {
        return this.transition(job, "failed", { errorCode: refusal }, { recovery: true, release: true });
      }
      return this.transition(job, "outcome_unknown", {
        errorCode: job.phase === "creating" ? "AGENT_CREATE_UNKNOWN" : "DELIVERY_UNKNOWN",
      }, { recovery: true });
    }
    const destination = job.targetWorkspaceId;
    if (!destination) throw new DispatchFailure("WORKSPACE_UNAVAILABLE");
    // A queued message is already accepted. A busy reader must never trigger
    // another send. Still re-check the actual agent, nonce and launch policy.
    const target = await boundedRead(() => this.deps.paseo.workspaces.ref(destination).refresh(), signal, this.leases.probe);
    if (target?.id !== destination || target.projectId !== context.projectId) throw new DispatchFailure("WORKSPACE_CHANGED");
    const approval = await this.policy(job, { ...context, callerCwd: target.workspaceDirectory, workspaceDirectory: target.workspaceDirectory }, signal);
    if (!approval.allowed) return this.transition(job, "failed", { errorCode: approval.code }, { recovery: true, release: true });
    return this.confirm(job, context, approval, probe.handle, probe.agent, signal, true, probe.queued);
  }

  private async confirm(
    job: SwarmDispatchJob, context: SwarmDispatchContext, approval: SwarmLaunchApproval, handle: Handle,
    agent: SwarmSpawnedAgent, signal: AbortSignal, recovery: boolean, queued: boolean,
  ) {
    const current = this.live(job, signal);
    const errorCode = verifiedSpawn(current, context.presetId, handle, agent, approval) ??
      (current.ticket.openedWithSwarmTools === true ? undefined : "SWARM_TOOLS_UNVERIFIED");
    if (errorCode) {
      return this.transition(job, "failed", { errorCode },
        { recovery, release: true, clearIntent: true });
    }
    if (queued) {
      return this.transition(job, queued && !current.task.ownerAgentId ? "queued" : "started", {},
        { recovery, bind: true, clearIntent: true });
    }
    const cursor = current.state.deliveryState?.[deliveryKey(job)];
    if (cursor?.inFlightMessageId === job.initialMessageId) {
      return this.transition(job, "outcome_unknown", { errorCode: "DELIVERY_UNKNOWN" }, { recovery });
    }
    const { workspace, identity, directory } = await this.verifyPlacement(job, context, signal, agent.cwd);
    // Creation may have waited on host setup. Re-read the caller ceiling and
    // the actual child before allowing newly granted work to leave the plugin.
    const latestContext = await this.context(job, signal);
    const latestPolicy = await this.policy(job, { ...latestContext, workspaceDirectory: directory }, signal, workspace);
    if (!latestPolicy.allowed) return this.transition(job, "failed", { errorCode: latestPolicy.code }, { release: true });
    const actual = await boundedRead(() => handle.refresh(), signal, this.leases.probe);
    if (!actual) throw new DispatchFailure("AGENT_UNAVAILABLE");
    const drift = verifiedSpawn(this.live(job, signal), latestContext.presetId, handle, actual.agent, latestPolicy);
    if (drift || agent.cwd !== actual.agent.cwd) {
      return this.transition(job, "failed", { errorCode: drift ?? "CHECKOUT_UNVERIFIED" }, { release: true });
    }
    const bound = await this.transition(job, "bound", {}, { recovery, bind: true, signal, canResume: latestContext.canResume });
    if (bound.phase === "waiting_dependency") return bound;
    const { state, task } = this.live(bound, signal);
    if (!isSwarmTaskReady(state.board, job.taskId)) {
      return this.transition(bound, "waiting_dependency", {}, { signal });
    }
    if (this.deps.isStopped?.(job.preallocatedAgentId) || state.deliveryState?.[deliveryKey(job)]?.pausedReason) {
      return bound;
    }
    const text = handoff(task);
    const sending = await this.transition(bound, "bound", {}, { intent: text, signal });
    try {
      const lastContext = await this.context(sending, signal);
      const lastPolicy = await this.policy(sending, { ...lastContext, workspaceDirectory: directory }, signal, workspace);
      if (!lastPolicy.allowed) throw new DispatchFailure(lastPolicy.code);
      const fresh = await boundedRead(() => handle.refresh(), signal, this.leases.probe);
      if (!fresh) throw new DispatchFailure("AGENT_UNAVAILABLE");
      const mismatch = verifiedSpawn(this.live(sending, signal), lastContext.presetId, handle, fresh.agent, lastPolicy);
      if (mismatch) throw new DispatchFailure(mismatch);
      const checked = await this.verifyPlacement(sending, lastContext, signal, fresh.agent.cwd);
      if (checked.identity !== identity) throw new DispatchFailure("CHECKOUT_UNVERIFIED");
      const final = this.live(sending, signal);
      const intent = final.state.deliveryState?.[deliveryKey(job)];
      if (intent?.inFlightMessageId !== job.initialMessageId ||
          !isSwarmTaskReady(final.state.board, job.taskId)) throw new DispatchFailure("SEND_REJECTED");
      if (intent.pausedReason || this.deps.isStopped?.(job.preallocatedAgentId)) {
        return this.transition(sending, "bound", {}, { clearIntent: true, signal });
      }
    } catch (error) {
      if (signal.aborted) throw error;
      return this.transition(sending, "failed", {
        errorCode: error instanceof DispatchFailure ? error.message : "LAUNCH_POLICY_DRIFT",
      }, { release: true, clearIntent: true });
    }
    try {
      await boundedRead(() => trackCall(signal, handle.send(text, {
        sourceAgentId: job.parentAgentId, sourceAgentServerId: job.serverId, activeTurnBehavior: "queue", messageId: job.initialMessageId,
      })), signal, this.leases.queueing);
    } catch (error) {
      if (signal.aborted) throw new DispatchFailure("CANCELLED");
      const probe = await probeSwarmDispatch(this.deps.paseo, sending, signal, this.leases.probe);
      const receipt = this.sendReceiptJob(sending);
      const { state } = this.current(receipt);
      if (probe.status !== "found" || !probe.queued) {
        if (state.board.status === "draining") {
          return this.settleDrainingHandoff(receipt, probe.status === "unknown", swarmSendRefused(error));
        }
        if (swarmSendRefused(error)) {
          const missing = probe.status === "missing";
          return this.transition(receipt, missing ? "failed" : "bound", { errorCode: "SEND_REJECTED" },
            { recovery: true, clearIntent: true, release: missing });
        }
        return this.transition(sending, "outcome_unknown", { errorCode: "DELIVERY_UNKNOWN" }, { recovery: true });
      }
      return this.transition(receipt, "queued", {}, { recovery: true, clearIntent: true });
    }
    return this.transition(this.sendReceiptJob(sending), "queued", {}, { clearIntent: true });
  }

  // A parent-close callback can fence the assignment while send() is in
  // progress. Accept only that exact handoff across the draining transition.
  private sendReceiptJob(sending: SwarmDispatchJob) {
    const state = this.deps.store.getState(sending.serverId, sending.rootCommanderId);
    if (state?.board.status !== "draining" ||
        state.deliveryState?.[deliveryKey(sending)]?.inFlightMessageId !== sending.initialMessageId) return sending;
    const current = state.dispatchJobs?.find(job => job.dispatchId === sending.dispatchId);
    if (current && isDeepStrictEqual(current, {
      ...sending, phase: "outcome_unknown", errorCode: "PARENT_CLOSED", phaseUpdatedAtMs: current.phaseUpdatedAtMs,
    })) return current;
    return sending;
  }

  private async execute(expected: SwarmDispatchJob, signal: AbortSignal): Promise<SwarmDispatchResultItem> {
    if (["manual", "started", "failed", "cancelled", "outcome_unknown"].includes(expected.phase)) {
      return swarmDispatchResult(expected);
    }
    const { store } = this.deps;
    await store.ensureLoaded(expected.serverId, expected.rootCommanderId);
    const { state, task } = this.current(expected);
    if (state.board.status === "draining") return this.settleExisting(expected, signal);
    if (expected.phase === "queued") {
      return swarmDispatchResult(task.ownerAgentId === expected.preallocatedAgentId
        ? await this.transition(expected, "started") : expected);
    }
    if (expected.phase === "waiting_dependency" && !isSwarmTaskReady(state.board, task.taskId)) return swarmDispatchResult(expected);
    try {
      const context = await this.context(expected, signal);
      const next = ["creating", "bound", "waiting_dependency"].includes(expected.phase)
        ? await this.reconcile(expected, context, signal)
        : await this.prepare(expected, context, signal);
      return swarmDispatchResult(next);
    } catch (error) {
      if (signal.aborted) throw error;
      const code = error instanceof DispatchFailure ? error.message : "DISPATCH_UNAVAILABLE";
      if (persistenceErrors.has(code) || code === "VERSION_CONFLICT" || code === "NOT_RECONCILED") throw error;
      const current = store.getState(expected.serverId, expected.rootCommanderId);
      const job = this.active.get(this.key(expected))?.lastCommitted;
      if (!job || !currentSwarmDispatch(current, job)) throw error;
      if (job.phase === "provisioning" && !job.targetWorkspaceId) {
        return swarmDispatchResult(await this.transition(job, "outcome_unknown", { errorCode: "WORKSPACE_CREATE_UNKNOWN" }));
      }
      const unknown = job.phase === "creating" || job.phase === "bound";
      const phase = unknown ? "outcome_unknown" : code === "MODE_REAPPROVAL_REQUIRED" && job.phase === "staged" ? "manual" : "failed";
      return swarmDispatchResult(await this.transition(job, phase, { errorCode: code }, { release: phase === "failed" }));
    }
  }
}
