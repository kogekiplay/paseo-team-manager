import { createHash } from "node:crypto";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { readLabelValue, resolveSessionIdentity } from "../shared/policy.ts";
import { PARENT_AGENT_ID_LABEL, PLUGIN_ID } from "../shared/settings.ts";
import type { SwarmReservation } from "../shared/swarm-capacity.ts";
import { isSafeSwarmPublicId } from "../shared/swarm-plan.ts";
import { MAX_SWARM_PERMISSION_IDS, type SwarmPermissionDelivery } from "../shared/swarm-runtime-state.ts";
import { swarmClaimTicket } from "../shared/swarm-routing.ts";
import { parseSwarmAgentMarkers, parseSwarmWorkerMarkers } from "../shared/swarm-scope.ts";
import { SWARM_GENERATION_LABEL, SWARM_ROOT_LABEL, swarmServerId } from "./hooks.ts";
import type { HostPaseoApi } from "./paseo-types.ts";
import { swarmSendRefused, withSwarmReceiptProbe } from "./swarm-dispatch-recovery.ts";
import type { SwarmCaller } from "./swarm-runtime.ts";
import { boundedRead, type SwarmHostAgentRecord } from "./swarm-scope.ts";
import type { SwarmRootRuntimeState, SwarmStore } from "./swarm-store.ts";

export type SwarmPermissionRequest = PluginHookEvents["agent.permission.before"]["request"];
export type SwarmPermissionResolution = PluginHookEvents["agent.permission.after"]["resolution"];
export const PERMISSION_RETRY_MS = [2_000, 10_000, 30_000];
const UNACKED_RETRY_MS = [250, 1_000, 3_000, 10_000];
const UNACKED_EMPTY_CONFIRMATIONS = UNACKED_RETRY_MS.length + 1;

interface Alert {
  status: "in_flight" | "retrying" | "failed_retryable" | "outcome_unknown" | "delivered";
  digest: string;
  messageId: string;
  timer?: ReturnType<typeof setTimeout>;
  recipientId?: string;
  routeLocked?: boolean;
  uncertain: boolean;
  cancelled?: boolean;
  refusedLead?: boolean;
}

export interface SwarmPermissionContext {
  claimId?: string;
  workerEpoch?: number;
}

type PermissionTicket = Pick<SwarmReservation,
  "rootCommanderId" | "generation" | "runId" | "parentAgentId" | "taskId" | "dispatchId" | "roleId" | "depth" |
  "boundAgentId"> & SwarmPermissionContext & { workerId?: string };

interface Binding {
  paseo: HostPaseoApi;
  serverId: string;
  agentId: string;
  ticket: PermissionTicket;
  scope: string;
  pending: Map<string, Alert>;
  resolved: Set<string>;
}

interface Withdrawal {
  work?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  rerun?: boolean;
  terminal: boolean;
  known: boolean;
  attempt: number;
  emptyConfirmations: number;
}

interface RootFence {
  runId?: string;
  generation?: number;
}

function isCurrentDoorbell(state: SwarmRootRuntimeState, ticket: SwarmReservation) {
  return !state.corrupted && (state.board.status === "active" || state.board.status === "draining") &&
    ticket.status === "bound" && ticket.deliveryOwner === "doorbell" && ticket.boundAgentId !== state.rootCommanderId &&
    ticket.rootCommanderId === state.rootCommanderId && ticket.generation === state.runGeneration &&
    ticket.runId === state.board.runId;
}

function boundTickets(state: SwarmRootRuntimeState, agentId?: string): PermissionTicket[] {
  if (state.corrupted || state.board.status === "completed") return [];
  const tickets: PermissionTicket[] = [];
  for (const ticket of state.reservations) {
    if (!ticket.boundAgentId || (agentId && ticket.boundAgentId !== agentId) || !isCurrentDoorbell(state, ticket)) continue;
    const task = state.board.tasks.find(item => item.taskId === ticket.taskId);
    if (!task?.claimMode) {
      tickets.push(ticket);
      continue;
    }
    const claim = state.board.claims?.find(item => item.agentId === ticket.boundAgentId && item.taskId === ticket.taskId &&
      item.taskAttempt === (ticket.taskAttempt ?? 1) && item.roleId === ticket.roleId);
    if (claim && !task.cancelRequested) tickets.push({ ...ticket, claimId: claim.claimId, workerEpoch: claim.workerEpoch });
  }
  for (const claim of state.board.claims ?? []) {
    if (agentId && claim.agentId !== agentId) continue;
    const ticket = swarmClaimTicket(state, claim);
    if (ticket && !tickets.some(item => item.boundAgentId === ticket.boundAgentId)) tickets.push(ticket);
  }
  return tickets;
}

function boundTicket(state: SwarmRootRuntimeState, agentId: string) {
  const matches = boundTickets(state, agentId);
  return matches.length === 1 ? matches[0] : undefined;
}

function matchesParent(agent: SwarmCaller, serverId: string, parentId: string) {
  const identity = resolveSessionIdentity(agent);
  const parents = [identity.parentAgentId, agent.metadata?.[PARENT_AGENT_ID_LABEL], agent.metadata?.parentAgentId];
  const servers = [agent.parentServerId, identity.parentServerId,
    agent.metadata?.["paseo.parent-server-id"], agent.metadata?.parentServerId];
  return identity.kind !== "conflict" && parents.every(id => id == null || id === parentId) &&
    servers.every(id => id == null || id === serverId);
}

function unavailable(agent: SwarmCaller & { status?: string; archived?: boolean }) {
  return agent.background || agent.archivedAt || agent.archived || agent.status === "closed" || agent.status === "archived";
}

function permissionFailure(error: unknown): "unknown" | "recipient_gone" | "refused" {
  if (!error || typeof error !== "object") return "unknown";
  const failure = error as { code?: unknown; accepted?: unknown; outcomeUnknown?: unknown; name?: string; message?: string };
  if (failure.outcomeUnknown || failure.accepted === true) return "unknown";
  const detail = [failure.code, failure.name, failure.message].join(" ");
  if (/timed?[\s_-]*out|abort|disconnect|host read|outcome[\s_-]*unknown|network|socket|connection|transport|ECONN|EPIPE/i.test(detail) ||
      /not[\s_-]+connected|daemon[\s_-]+client[\s_-]+(?:is[\s_-]+)?closed/i.test(detail)) {
    return "unknown";
  }
  // @getpaseo/client drops the accepted flag and throws the daemon's plain rejection text.
  const text = error instanceof Error ? error.message.trim() : "";
  if (["AGENT_CLOSED", "AGENT_ARCHIVED", "AGENT_NOT_FOUND"].includes(String(failure.code).toUpperCase()) ||
      /^agent(?:\s+\S+)?\s+(?:(?:is|was|has been)\s+)?(?:not found|closed|archived)\b/i.test(text)) return "recipient_gone";
  if (swarmSendRefused(error) ||
      /^agent(?:\s+\S+)?\s+already\s+has\s+\d+\s+queued\s+messages\b/i.test(text) ||
      /^(?:(?:agent )?(?:message )?queue (?:is )?full|too many queued (?:agent )?messages|rate limit exceeded)\b/i.test(text) ||
      /^(?:(?:agent )?message delivery (?:is )?closed|(?:queued )?(?:agent )?message (?:was )?(?:withdrawn|not (?:en)?queued))\b/i.test(text) ||
      /^(?:(?:sendAgentMessage|message|send(?: message)?|agent(?:\s+\S+)?)\s+(?:was\s+)?rejected|rejected|cannot send)\b/i.test(text)) {
    return "refused";
  }
  return "unknown";
}

function matchesChild(agent: SwarmCaller, serverId: string, ticket: PermissionTicket) {
  if (ticket.workerId) {
    const resident = parseSwarmWorkerMarkers(agent.labels, agent.metadata);
    const epoch = agent.metadata?.[PLUGIN_ID + ".swarm-worker-epoch"];
    if (!resident || resident.workerId !== ticket.workerId || resident.runId !== ticket.runId ||
        resident.rootCommanderId !== ticket.rootCommanderId || resident.generation !== ticket.generation ||
        resident.depth !== ticket.depth || String(epoch) !== String(ticket.workerEpoch)) return false;
  }
  const markers = parseSwarmAgentMarkers(agent.labels, agent.metadata);
  const generation = readLabelValue(agent.labels, SWARM_GENERATION_LABEL) ?? agent.metadata?.[SWARM_GENERATION_LABEL];
  const root = readLabelValue(agent.labels, SWARM_ROOT_LABEL) ?? agent.metadata?.[SWARM_ROOT_LABEL];
  return matchesParent(agent, serverId, ticket.parentAgentId) &&
    (root == null || root === ticket.rootCommanderId) && (generation == null || String(generation) === String(ticket.generation)) &&
    (!markers.taskId || markers.taskId === ticket.taskId) &&
    (!markers.runId || markers.runId === ticket.runId) && (!markers.dispatchId || markers.dispatchId === ticket.dispatchId);
}

function hash128(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

// The suffix identifies a child's records even if its last request disappeared
// while the plugin was offline. The prefix is the deterministic message UUID seed.
function childScope(state: SwarmRootRuntimeState, agentId: string, ticket = boundTicket(state, agentId)) {
  // Keep the legacy digest stable. A resident can receive the same request ID on its next assignment.
  const seat = ticket?.claimId ? [ticket.claimId, ticket.workerEpoch] : [];
  return hash128([state.serverId, state.rootCommanderId, state.board.runId, state.runGeneration, agentId, ...seat]);
}

function boundScope(state: SwarmRootRuntimeState, digest: string) {
  return boundTickets(state).some(ticket => ticket.boundAgentId &&
    digest.endsWith(childScope(state, ticket.boundAgentId, ticket)));
}

function retracting(record: SwarmPermissionDelivery) {
  return record.status === "retract" || record.status === "unacked";
}

function fingerprint({ scope }: Pick<Binding, "scope">, requestId: string) {
  return hash128(["permission-required", scope, requestId]) + scope;
}

function messageId(digest: string) {
  const bytes = Buffer.from(digest.slice(0, 32), "hex");
  bytes[6] = (bytes[6] & 15) | 0x80;
  bytes[8] = (bytes[8] & 63) | 0x80;
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.*)$/, "$1-$2-$3-$4-$5");
}

function toolId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/.test(value) && isSafeSwarmPublicId(value);
}

function publicId(value: string) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/.test(value) && isSafeSwarmPublicId(value)
    ? value : "[REDACTED]";
}

function permissionText({ agentId, ticket }: Binding, request: SwarmPermissionRequest) {
  // Host titles, descriptions and labels can all be verbatim shell commands.
  const summary = {
    agentId: publicId(agentId), taskId: publicId(ticket.taskId), roleId: publicId(ticket.roleId), requestId: publicId(request.id),
    ...(ticket.claimId && { claimId: publicId(ticket.claimId), workerEpoch: ticket.workerEpoch }),
    kind: ["tool", "plan", "question", "mode", "other"].includes(request.kind) ? request.kind : "unknown",
    name: toolId(request.name) ? request.name : undefined,
    mcp: request.mcp && toolId(request.mcp.server) && toolId(request.mcp.tool)
      ? { server: request.mcp.server, tool: request.mcp.tool } : undefined,
    actions: request.actions?.filter(action => toolId(action.id)).map(action => ({
      id: action.id, behavior: ["allow", "deny"].includes(action.behavior) ? action.behavior : "unknown",
    })),
  };
  return [
    "[Swarm permission-required] " + JSON.stringify(summary),
    "Verify context with list_pending_permissions. Use respond_to_permission with " +
      '{ agentId, requestId, response: { behavior: "allow" | "deny", selectedActionId?: string } }, ' +
      "or ask the user to decide.",
  ].join("\n");
}

// The pending maps contain fingerprints and routing state, never raw permission requests.
export class SwarmPermissionAlerts {
  private readonly bindings = new Map<string, Binding>();
  private readonly withdrawals = new Map<string, Withdrawal>();
  private readonly inFlightSends = new Map<string, Promise<void>>();
  private readonly closedRoots = new Map<string, RootFence>();
  private readonly activeRootChecks = new Map<string, Set<{ invalidated: boolean }>>();
  private disposed = false;
  private readonly store: SwarmStore;
  private readonly signal: AbortSignal;
  private readonly notify: (binding: Binding, count: number) => void;
  private readonly canDeliver: () => boolean;

  constructor(
    store: SwarmStore, signal: AbortSignal, notify: (binding: Binding, count: number) => void,
    canDeliver: () => boolean = () => true,
  ) {
    this.store = store;
    this.signal = signal;
    this.notify = notify;
    this.canDeliver = canDeliver;
  }

  private invalidateRootChecks(key: string) {
    const checks = this.activeRootChecks.get(key);
    if (!checks) return;
    for (const token of checks) token.invalidated = true;
  }

  rootOpened(serverId: string, agentId: string) {
    const key = JSON.stringify([serverId, agentId]);
    this.invalidateRootChecks(key);
    this.closedRoots.delete(key);
  }

  private closed(state: SwarmRootRuntimeState) {
    const fence = this.closedRoots.get(JSON.stringify([state.serverId, state.rootCommanderId]));
    return fence && (!fence.runId || (fence.runId === state.board.runId && fence.generation === state.runGeneration));
  }

  private current(binding: Binding) {
    const { ticket, serverId, agentId } = binding;
    if (this.disposed || this.signal.aborted || this.bindings.get(JSON.stringify([serverId, agentId])) !== binding) return;
    const state = this.store.getState(serverId, ticket.rootCommanderId);
    if (!state || this.closed(state)) return;
    const live = boundTicket(state, agentId);
    if (live && live.claimId === ticket.claimId && live.workerEpoch === ticket.workerEpoch &&
        live.dispatchId === ticket.dispatchId && live.generation === ticket.generation &&
        live.runId === ticket.runId && live.parentAgentId === ticket.parentAgentId) return state;
  }

  private bind(paseo: HostPaseoApi, state: SwarmRootRuntimeState, agent: SwarmCaller, recovering = false) {
    if (this.closed(state)) return;
    const { serverId } = state;
    const ticket = boundTicket(state, agent.id);
    if (!ticket || (!recovering && !matchesChild(agent, serverId, ticket)) || this.signal.aborted) return;
    const key = JSON.stringify([serverId, agent.id]);
    let binding = this.bindings.get(key);
    const scope = childScope(state, agent.id, ticket);
    if (binding && binding.scope !== scope && !this.current(binding)) {
      this.bindings.delete(key);
      void this.resolve(binding, [...binding.pending.keys()]).catch(() => {});
      binding = undefined;
    }
    if (!binding) {
      binding = { paseo, serverId, agentId: agent.id, ticket, scope, pending: new Map(), resolved: new Set() };
      this.bindings.set(key, binding);
      const current = this.current(binding);
      if (!current) {
        this.bindings.delete(key);
        return;
      }
      for (const { digest, recipientId, status } of current.permissionDeliveries ?? []) {
        if (!digest.endsWith(scope)) continue;
        binding.pending.set(digest, {
          digest, recipientId, routeLocked: true, messageId: messageId(digest),
          uncertain: status === "pending" || status === "unacked",
          status: status === "settled" && !this.withdrawals.has(digest) ? "delivered" : "failed_retryable",
        });
      }
    }
    if (binding.ticket.rootCommanderId === state.rootCommanderId && binding.ticket.dispatchId === ticket.dispatchId &&
        binding.ticket.runId === ticket.runId && binding.ticket.generation === ticket.generation) return binding;
  }

  async handle(paseo: HostPaseoApi, agent: SwarmCaller, event: SwarmPermissionRequest | string,
    context: SwarmPermissionContext = {}) {
    if (this.disposed || this.signal.aborted || agent.background) return;
    if (typeof event !== "string" && (!this.canDeliver() || unavailable(agent))) return;
    const root = readLabelValue(agent.labels, SWARM_ROOT_LABEL) ?? agent.metadata?.[SWARM_ROOT_LABEL];
    if (!root && !this.store.listLoadedRoots().some(state => boundTicket(state, agent.id))) return;
    const serverId = swarmServerId(paseo, agent.id);
    if (!serverId) return;
    // The marker is only a lookup hint. Authorization comes from the persisted ticket.
    if (typeof root === "string" && root && !this.store.getState(serverId, root)) {
      await this.store.ensureLoaded(serverId, root, { readOnly: true });
    }
    if (typeof event !== "string" && !this.canDeliver()) return;
    for (const state of this.store.listLoadedRoots()) {
      if (state.serverId !== serverId) continue;
      const current = boundTicket(state, agent.id);
      if ((context.claimId !== undefined && current?.claimId !== context.claimId) ||
          (context.workerEpoch !== undefined && current?.workerEpoch !== context.workerEpoch)) continue;
      if (typeof event === "string" && this.closed(state) && boundTicket(state, agent.id)) {
        const digest = fingerprint({ scope: childScope(state, agent.id) }, event);
        return this.withdraw(paseo, serverId, state.rootCommanderId, digest, { terminal: true });
      }
      const binding = this.bind(paseo, state, agent);
      if (!binding) continue;
      if (typeof event === "string") return this.resolve(binding, [fingerprint(binding, event)]);
      return this.request(binding, fingerprint(binding, event.id));
    }
  }

  private allowedRecipient({ agentId, ticket }: Binding, id: string) {
    return id !== agentId && (id === ticket.parentAgentId || id === ticket.rootCommanderId);
  }

  private async confirmWithdrawal(
    paseo: HostPaseoApi, serverId: string, record: SwarmPermissionDelivery,
  ): Promise<"confirmed" | "empty" | "retry"> {
    const ref = paseo.agents.ref(record.recipientId);
    if (ref.address.serverId !== serverId || !await this.isLocal(paseo, serverId)) return "retry";
    const id = messageId(record.digest);
    const probe = <T>(read: () => Promise<T>) => withSwarmReceiptProbe(serverId, () => {
      if (ref.address.serverId !== serverId) throw new Error("Permission recipient moved");
      return read();
    }, this.signal, 2_000);
    const result = await probe(() => ref.queue.withdraw(id, { timeout: 2_000 })).catch(() => undefined);
    if (ref.address.serverId !== serverId) return "retry";
    if (result?.withdrawn === true) return "confirmed";
    const queue = await probe(() => ref.queue.list({ timeout: 2_000 })).catch(() => undefined);
    if (ref.address.serverId !== serverId) return "retry";
    const absent = queue && !queue.items.some(item => item.id === id);
    if (record.status === "retract" && absent) return "confirmed";
    const snapshot = await probe(() => ref.refresh()).catch(error =>
      record.status === "retract" && permissionFailure(error) === "recipient_gone" ? null : undefined);
    if (ref.address.serverId !== serverId) return "retry";
    if (snapshot === null) return "confirmed";
    if (snapshot?.agent.id !== record.recipientId || snapshot.agent.background) return "retry";
    if (unavailable(snapshot.agent)) return "confirmed";
    // The host has no receipt lookup. An unknown send needs a series of successful, paired probes.
    return result?.withdrawn === false && absent ? "empty" : "retry";
  }

  private async withdrawOnce(paseo: HostPaseoApi, serverId: string, rootId: string, digest: string, job: Withdrawal) {
    const marked = await this.store.mutateRoot(serverId, rootId, state => {
      const records = state.permissionDeliveries ?? [];
      const record = records.find(item => item.digest === digest);
      if (!record || record.status === "retract" || (record.status === "unacked" && !job.known)) return null;
      if (record.status === "standby") {
        if (!job.terminal && boundScope(state, digest)) return null;
        return { permissionDeliveries: records.filter(item => item !== record) };
      }
      const status = record.status === "pending" && !job.known ? "unacked" : "retract";
      return { permissionDeliveries: records.map(item => item === record ? { ...item, status } : item) };
    });
    if (!marked.ok) return "retry";
    const record = marked.state.permissionDeliveries?.find(item => item.digest === digest);
    if (!record || record.status === "standby") return "done";
    if (this.inFlightSends.has(digest)) return "deferred";
    // The SDK may have settled while the unacked write was committing.
    if (record.status === "unacked" && job.known) return "deferred";
    if (!retracting(record)) return "retry";
    const evidence = await this.confirmWithdrawal(paseo, serverId, record);
    job.emptyConfirmations = evidence === "empty" ? job.emptyConfirmations + 1 : 0;
    if (evidence !== "confirmed" && job.emptyConfirmations < UNACKED_EMPTY_CONFIRMATIONS) return "retry";
    const cleared = await this.store.mutateRoot(serverId, rootId, state => {
      const records = state.permissionDeliveries ?? [];
      const current = records.find(item => item.digest === digest);
      if (!current || !retracting(current) || current.recipientId !== record.recipientId) return null;
      // A closed Root can reopen. Preserve either recipient until the approval or its binding ends.
      if (!job.terminal && boundScope(state, digest)) {
        return { permissionDeliveries: records.map(item => item === current ? { ...item, status: "standby" } : item) };
      }
      return { permissionDeliveries: records.filter(item => item !== current) };
    });
    return cleared.ok ? "done" : "retry";
  }

  private withdraw(
    paseo: HostPaseoApi, serverId: string, rootId: string, digest: string,
    options: { terminal?: boolean; known?: boolean; immediate?: boolean } = {},
  ): Promise<void> | undefined {
    if (this.disposed || this.signal.aborted) return;
    const job: Withdrawal = this.withdrawals.get(digest) ?? {
      terminal: false, known: false, attempt: 0, emptyConfirmations: 0,
    };
    job.terminal ||= !!options.terminal;
    job.known ||= !!options.known;
    if (job.work) {
      job.rerun = true;
      return job.work;
    }
    if (job.timer) {
      if (!options.immediate) return;
      clearTimeout(job.timer);
      job.timer = undefined;
      job.emptyConfirmations = 0;
    }
    this.withdrawals.set(digest, job);
    const resume = () => this.withdraw(paseo, serverId, rootId, digest);
    job.work = this.withdrawOnce(paseo, serverId, rootId, digest, job).catch(() => {
      job.emptyConfirmations = 0;
      return "retry";
    }).then(outcome => {
      job.work = undefined;
      if (this.disposed || this.signal.aborted) return;
      // send's finally can join after the sending check but before this continuation.
      const rerun = job.rerun;
      job.rerun = false;
      if (outcome === "deferred") return this.inFlightSends.has(digest) ? undefined : resume();
      if (outcome === "done") {
        // A resolution can arrive while standby is being committed.
        if (rerun && job.terminal) return resume();
        this.withdrawals.delete(digest);
        return;
      }
      const delay = UNACKED_RETRY_MS[job.emptyConfirmations - 1] ??
        PERMISSION_RETRY_MS[Math.min(job.attempt++, PERMISSION_RETRY_MS.length - 1)];
      job.timer = setTimeout(() => {
        job.timer = undefined;
        void resume();
      }, delay);
      job.timer.unref?.();
    });
    return job.work;
  }

  private async resolve(binding: Binding, digests: string[], rootClosing = false) {
    const { serverId, ticket, pending, resolved } = binding;
    const records = this.store.getState(serverId, ticket.rootCommanderId)?.permissionDeliveries ?? [];
    const work = [];
    for (const digest of digests) {
      const alert = pending.get(digest);
      if (alert) {
        clearTimeout(alert.timer);
        alert.cancelled = true;
        pending.delete(digest);
      }
      // Fence a stale directory read and a delayed before hook for the same request.
      resolved.add(digest);
      if (resolved.size > MAX_SWARM_PERMISSION_IDS) resolved.delete(resolved.values().next().value!);
      const record = records.find(item => item.digest === digest);
      if (record && this.allowedRecipient(binding, record.recipientId)) {
        work.push(this.withdraw(binding.paseo, serverId, ticket.rootCommanderId, digest, {
          terminal: !rootClosing, known: alert?.uncertain === false,
        }));
      }
    }
    this.notify(binding, pending.size);
    await Promise.all(work);
  }

  private async isLocal(paseo: HostPaseoApi, serverId: string) {
    const hosts = await boundedRead(() => paseo.hosts.list(), this.signal, 2_000);
    return hosts.self.serverId === serverId;
  }

  private async refresh(paseo: HostPaseoApi, serverId: string, agentId: string) {
    const failed = { status: "unavailable" } as const;
    try {
      const ref = paseo.agents.ref(agentId);
      if (ref.address.serverId !== serverId) return failed;
      const snapshot = await withSwarmReceiptProbe(serverId, () => ref.refresh(), this.signal, 2_000);
      if (this.signal.aborted || ref.address.serverId !== serverId) return failed;
      // Both recovery and delivery verify the local host before probing.
      if (snapshot === null) return { status: "missing" } as const;
      if (snapshot?.agent.id !== agentId) return failed;
      return { status: "found", agent: snapshot.agent } as const;
    } catch {
      return failed;
    }
  }

  hasRecoveryWork(state: SwarmRootRuntimeState) {
    return !!state.permissionDeliveries?.length || boundTickets(state).length > 0;
  }

  private async verifyRoot(paseo: HostPaseoApi, state: SwarmRootRuntimeState) {
    const { serverId, rootCommanderId } = state;
    const key = JSON.stringify([serverId, rootCommanderId]);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.disposed || this.signal.aborted) return false;
      if (!this.canDeliver()) return true;
      const token = { invalidated: false };
      let checks = this.activeRootChecks.get(key);
      if (!checks) {
        checks = new Set();
        this.activeRootChecks.set(key, checks);
      }
      checks.add(token);
      let root;
      try {
        root = await this.refresh(paseo, serverId, rootCommanderId);
      } finally {
        checks.delete(token);
        if (!checks.size) this.activeRootChecks.delete(key);
      }
      // Both opens and closes supersede a snapshot taken before the event.
      if (token.invalidated) continue;
      if (this.disposed || this.signal.aborted) return false;
      if (root.status === "unavailable") return false;
      const current = this.store.getState(serverId, rootCommanderId);
      if (!current || current.board.runId !== state.board.runId || current.runGeneration !== state.runGeneration) return false;
      if (!this.canDeliver()) return true;
      if (root.status === "missing" || unavailable(root.agent) || !resolveSessionIdentity(root.agent).isCommander) {
        if (!this.closed(current)) await this.cancel(serverId, rootCommanderId, paseo);
      } else {
        // The host may publish the reopened Root after the open hook and a first Watchdog check.
        this.closedRoots.delete(key);
      }
      return true;
    }
    return false;
  }

  // A missing directory denotes startup. Inspect every bound child, even before the first board read.
  async recover(paseo: HostPaseoApi, state: SwarmRootRuntimeState, directory?: ReadonlyMap<string, SwarmHostAgentRecord>) {
    const { serverId, rootCommanderId } = state;
    if (!this.hasRecoveryWork(state)) return true;
    if (!await this.isLocal(paseo, serverId).catch(() => false)) return false;
    let rootVerified = true;
    if (state.board.status !== "completed") rootVerified = await this.verifyRoot(paseo, state);
    if (!rootVerified && !this.closed(state)) return false;
    const latest = this.store.getState(serverId, rootCommanderId);
    if (!latest || latest.board.runId !== state.board.runId || latest.runGeneration !== state.runGeneration) return false;
    // A failed Root check permits cleanup only while the same run is still fenced.
    if (!rootVerified && !this.closed(latest)) return false;
    state = latest;
    const records = state.permissionDeliveries ?? [];
    const terminal = state.board.status === "completed";
    if (terminal || !this.canDeliver()) {
      await Promise.all(records.filter(record => terminal || retracting(record))
        .map(record => this.withdraw(paseo, serverId, rootCommanderId, record.digest, { terminal })));
      return rootVerified;
    }
    const children: Binding[] = [];
    const paused: string[] = [];
    const scopes = new Set<string>();
    for (const ticket of boundTickets(state)) {
      const id = ticket.boundAgentId;
      if (!id) continue;
      const scope = childScope(state, id, ticket);
      scopes.add(scope);
      if (this.closed(state)) {
        if (records.some(item => item.digest.endsWith(scope))) paused.push(id);
        continue;
      }
      const child = directory?.get(id);
      const tracked = this.bindings.has(JSON.stringify([state.serverId, id]));
      if (directory && !tracked && !records.length &&
          !child?.pendingPermissionsCount && !child?.pendingPermission) continue;
      // A projection may lag a reopen or omit labels. Validate the live child in recoverChild.
      const binding = this.bind(paseo, state, { id }, true);
      if (binding) children.push(binding);
    }
    const withdrawals = records.filter(item => retracting(item) || !scopes.has(item.digest.slice(32)) ||
      (this.closed(state) && item.status !== "standby"));
    if (!children.length && !withdrawals.length && !paused.length) return rootVerified;
    const results = await Promise.allSettled([
      ...children.map(binding => this.recoverChild(binding)),
      ...paused.map(async id => {
        const result = await this.refresh(paseo, state.serverId, id);
        if (result.status === "unavailable") return false;
        const pending = result.status === "missing" || unavailable(result.agent) ? [] : result.agent.pendingPermissions;
        if (!Array.isArray(pending)) return false;
        const scope = childScope(state, id);
        const live = new Set(pending.map(item => fingerprint({ scope }, item.id)));
        await Promise.all(records.filter(item => item.digest.endsWith(scope) && !live.has(item.digest))
          .map(item => this.withdraw(paseo, state.serverId, state.rootCommanderId, item.digest, { terminal: true })));
        return true;
      }),
      ...withdrawals.map(async item => {
        const current = this.store.getState(state.serverId, state.rootCommanderId);
        const latest = current?.permissionDeliveries?.find(record => record.digest === item.digest);
        if (current && latest && (retracting(latest) || this.closed(current) || !boundScope(current, item.digest))) {
          await this.withdraw(paseo, state.serverId, state.rootCommanderId, item.digest);
        }
        return true;
      }),
    ]);
    return rootVerified && results.every(item => item.status === "fulfilled" && item.value);
  }

  private async recoverChild(binding: Binding) {
    const state = this.current(binding);
    if (!state || !this.canDeliver()) return true;
    const { paseo, serverId, agentId, ticket } = binding;
    const previous = new Set(binding.pending.keys());
    const retiring = new Set<string>();
    for (const record of state.permissionDeliveries ?? []) {
      if (!record.digest.endsWith(binding.scope)) continue;
      // A retiring Lead leaves its Helper bound but removes the alert from memory.
      previous.add(record.digest);
      if (retracting(record)) retiring.add(record.digest);
    }
    const result = await this.refresh(paseo, serverId, agentId);
    if (!this.current(binding) || !this.canDeliver()) return true;
    if (result.status === "unavailable") return false;
    if (result.status === "missing" || unavailable(result.agent) || !matchesChild(result.agent, serverId, ticket)) {
      await this.cancel(serverId, agentId);
      return true;
    }
    const { agent } = result;
    if (!Array.isArray(agent.pendingPermissions)) return false;
    const live = agent.pendingPermissions.map(request => fingerprint(binding, request.id));
    for (const digest of live) previous.delete(digest);
    // Retire only requests that predate the read, including cold, write-ahead records.
    if (previous.size) await this.resolve(binding, [...previous]);
    if (!this.current(binding)) return true;
    const sends = live.filter(digest => !retiring.has(digest)).map(digest => this.request(binding, digest));
    this.notify(binding, binding.pending.size);
    await Promise.allSettled(sends);
    return true;
  }

  private async request(binding: Binding, digest: string) {
    const state = this.current(binding);
    if (!state || !this.canDeliver() || binding.resolved.has(digest)) return;
    const record = state.permissionDeliveries?.find(item => item.digest === digest);
    if (record && (retracting(record) || this.withdrawals.has(digest))) {
      return this.withdraw(binding.paseo, binding.serverId, binding.ticket.rootCommanderId, digest);
    }
    let alert = binding.pending.get(digest);
    if (alert && alert.status !== "failed_retryable" && alert.status !== "outcome_unknown") return;
    if (!alert) {
      alert = { digest, messageId: messageId(digest), status: "in_flight", uncertain: record?.status === "pending",
        recipientId: record?.recipientId, routeLocked: !!record };
      binding.pending.set(digest, alert);
      this.notify(binding, binding.pending.size);
    }
    if (record?.status === "standby") alert.uncertain = false;
    await this.deliver(binding, alert, 0);
  }

  private async recipient(binding: Binding, alert: Alert) {
    const { paseo, serverId, ticket: { rootCommanderId, parentAgentId, depth } } = binding;
    const pinned = alert.recipientId;
    if (alert.routeLocked && !pinned) throw new Error("Missing permission route");
    const candidates = pinned ? [pinned] : alert.refusedLead ? [rootCommanderId] : [parentAgentId, rootCommanderId];
    for (const id of new Set(candidates)) {
      if (!this.allowedRecipient(binding, id)) continue;
      const result = await this.refresh(paseo, serverId, id);
      if (result.status !== "found" || unavailable(result.agent)) continue;
      const parent = result.agent;
      const identity = resolveSessionIdentity(parent);
      if (id === rootCommanderId) {
        if (identity.isCommander) return id;
      } else if (depth === 2 && identity.parentAgentId === rootCommanderId && !identity.isCommander &&
          matchesParent(parent, serverId, rootCommanderId)) {
        // A cold plugin may have missed the Root's close while the Lead stayed open.
        const root = await this.refresh(paseo, serverId, rootCommanderId);
        if (root.status === "found" && !unavailable(root.agent) && resolveSessionIdentity(root.agent).isCommander) return id;
        break;
      }
    }
    throw new Error("Permission recipient unavailable");
  }

  private active(binding: Binding, alert: Alert) {
    return binding.pending.get(alert.digest) === alert && !!this.current(binding);
  }

  private async record(binding: Binding, alert: Alert, recipientId: string, status: "pending" | "settled") {
    const { digest } = alert;
    // Validate new intent through the atomic rename. An accepted send still needs its receipt.
    const active = () => this.active(binding, alert) && (status === "settled" || this.canDeliver());
    const result = await this.store.mutateRoot(binding.serverId, binding.ticket.rootCommanderId, state => {
      if (!active()) return null;
      const records = state.permissionDeliveries ?? [];
      const prior = records.find(item => item.digest === digest);
      if (prior) {
        if (prior.status !== "pending" && prior.status !== "standby") return null;
        if (prior.recipientId !== recipientId && (alert.routeLocked || prior.status === "standby" || !alert.refusedLead)) return null;
        if (prior.recipientId === recipientId && prior.status === status) return null;
      } else if (records.length >= MAX_SWARM_PERMISSION_IDS) {
        throw new Error("Permission delivery capacity exhausted");
      }
      const next = { digest, recipientId, status };
      return { permissionDeliveries: prior ? records.map(item => item === prior ? next : item) : [...records, next],
        shouldCommit: active };
    });
    const saved = result.ok && result.state.permissionDeliveries?.find(item => item.digest === digest);
    if (!saved || saved.recipientId !== recipientId || saved.status !== status) throw new Error("Permission write failed");
  }

  private async queued(binding: Binding, alert: Alert, id: string) {
    if (!this.allowedRecipient(binding, id)) return;
    const { serverId, paseo } = binding;
    try {
      const ref = paseo.agents.ref(id);
      if (ref.address.serverId !== serverId) return;
      const queue = await withSwarmReceiptProbe(serverId, () => ref.queue.list({ timeout: 2_000 }), this.signal, 2_000);
      if (ref.address.serverId === serverId) return queue.items.some(item => item.id === alert.messageId);
    } catch {
      // An unavailable queue cannot prove a refusal.
    }
  }

  private async liveRequest(binding: Binding, alert: Alert) {
    const { serverId, agentId, ticket, paseo } = binding;
    const result = await this.refresh(paseo, serverId, agentId);
    if (!this.active(binding, alert)) return;
    if (result.status === "unavailable") throw new Error("Permission agent unavailable");
    if (result.status === "missing") {
      await this.cancel(serverId, agentId);
      return;
    }
    const { agent } = result;
    if (!unavailable(agent) && matchesChild(agent, serverId, ticket)) {
      if (!Array.isArray(agent.pendingPermissions)) throw new Error("Permission list unavailable");
      const request = agent.pendingPermissions.find(item => fingerprint(binding, item.id) === alert.digest);
      if (request) return request;
    }
    await this.resolve(binding, [alert.digest]);
  }

  private async markDelivered(binding: Binding, alert: Alert) {
    if (!this.active(binding, alert)) return;
    clearTimeout(alert.timer);
    alert.status = "delivered";
    alert.uncertain = false;
    // Keep the write-ahead route if receipt persistence fails.
    await this.record(binding, alert, alert.recipientId!, "settled").catch(() => {});
  }

  private async send(binding: Binding, alert: Alert): Promise<void> {
    const { serverId, agentId, ticket, paseo } = binding;
    const { digest } = alert;
    const active = () => this.active(binding, alert) && this.canDeliver();
    if (!active()) return;
    if (this.inFlightSends.has(digest)) throw new Error("Permission send still in flight");
    if (this.withdrawals.has(digest)) throw new Error("Previous permission withdrawal pending");
    if (alert.recipientId && await this.queued(binding, alert, alert.recipientId)) {
      if (active() && await this.liveRequest(binding, alert)) await this.markDelivered(binding, alert);
      return;
    }
    if (!active()) return;
    const recipientId = await this.recipient(binding, alert);
    if (!active()) return;
    alert.recipientId = recipientId;
    await this.record(binding, alert, recipientId, "pending");
    if (!active()) return;
    // Check again after the disk write, including for the first hook and a Lead-to-Root fallback.
    const request = await this.liveRequest(binding, alert);
    if (!request || !active()) return;
    const ref = paseo.agents.ref(recipientId);
    if (ref.address.serverId !== serverId || swarmServerId(paseo, agentId) !== serverId) throw new Error("Agent moved");
    const previouslyUncertain = alert.uncertain;
    const submit = async () => {
      let known = true;
      try {
        if (!active()) return;
        alert.uncertain = true;
        await ref.send(permissionText(binding, request), {
          sourceAgentId: agentId, sourceAgentServerId: serverId, activeTurnBehavior: "queue", messageId: alert.messageId,
        });
      } catch (error) {
        known = permissionFailure(error) !== "unknown";
        // A late refusal may arrive after boundedRead has already returned to the retry loop.
        if (known && !previouslyUncertain) alert.uncertain = false;
        throw error;
      } finally {
        // A local deadline only stops our wait. The actual SDK operation owns this UUID until settlement.
        this.inFlightSends.delete(digest);
        if (alert.cancelled || this.withdrawals.has(digest)) {
          await this.withdraw(paseo, serverId, ticket.rootCommanderId, digest, { immediate: true, known });
        }
      }
      await this.markDelivered(binding, alert);
    };
    if (this.inFlightSends.has(digest)) throw new Error("Permission send still in flight");
    try {
      await boundedRead(() => {
        const sending = Promise.resolve().then(submit);
        this.inFlightSends.set(digest, sending);
        return sending;
      }, this.signal, 30_000);
    } catch (error) {
      if (!active() || permissionFailure(error) === "unknown") throw error;
      const accepted = await this.queued(binding, alert, recipientId);
      if (accepted) {
        if (active() && await this.liveRequest(binding, alert)) await this.markDelivered(binding, alert);
        return;
      }
      // A rejected replay says nothing about an earlier, possibly consumed send.
      if (previouslyUncertain || accepted !== false || !active()) throw error;
      alert.uncertain = false;
      if (alert.routeLocked || recipientId === ticket.rootCommanderId) throw error;
      alert.refusedLead = true;
      alert.recipientId = undefined;
      return this.send(binding, alert);
    }
  }

  private pauseAlert(alert: Alert) {
    clearTimeout(alert.timer);
    alert.timer = undefined;
    alert.status = alert.uncertain ? "outcome_unknown" : "failed_retryable";
  }

  pauseDeliveries() {
    for (const binding of this.bindings.values()) {
      for (const alert of binding.pending.values()) {
        if (alert.status === "retrying") this.pauseAlert(alert);
      }
    }
  }

  private async deliver(binding: Binding, alert: Alert, attempt: number) {
    const pending = () => this.active(binding, alert) && alert.status !== "delivered";
    if (!pending()) return;
    if (!this.canDeliver()) return this.pauseAlert(alert);
    alert.status = "in_flight";
    try {
      if (!await this.isLocal(binding.paseo, binding.serverId)) throw new Error("Nonlocal host");
      if (pending()) await this.send(binding, alert);
    } catch {
      if (!pending()) return;
      if (!this.canDeliver() || attempt >= PERMISSION_RETRY_MS.length) return this.pauseAlert(alert);
      alert.status = "retrying";
      alert.timer = setTimeout(() => {
        void this.deliver(binding, alert, attempt + 1).catch(() => {});
      }, PERMISSION_RETRY_MS[attempt]);
      alert.timer.unref?.();
      return;
    }
    if (pending()) this.pauseAlert(alert);
  }

  count(serverId: string, agentId: string) {
    return this.bindings.get(JSON.stringify([serverId, agentId]))?.pending.size ?? 0;
  }

  hasPending(state: SwarmRootRuntimeState) {
    if (state.permissionDeliveries?.length) return true;
    return boundTickets(state).some(ticket => ticket.boundAgentId && this.count(state.serverId, ticket.boundAgentId) > 0);
  }

  async cancel(serverId: string, agentId: string, paseo?: HostPaseoApi, childRootId?: string) {
    // Fence a loaded run synchronously. A cold close blocks binding until its scope is known.
    const key = JSON.stringify([serverId, agentId]);
    this.invalidateRootChecks(key);
    const root = this.store.getState(serverId, agentId);
    const fence: RootFence = {};
    const close = (state: SwarmRootRuntimeState) => {
      fence.runId = state.board.runId;
      fence.generation = state.runGeneration;
    };
    if (root || paseo) this.closedRoots.set(key, fence);
    if (root) close(root);
    const work: Promise<void>[] = [];
    const retiring = new Set<string>();
    for (const [key, binding] of this.bindings) {
      if (binding.serverId !== serverId) continue;
      if (binding.agentId !== agentId && binding.ticket.rootCommanderId !== agentId) {
        // Closing a Lead only retires its queue entries. The Helper's approvals remain live.
        let changed = false;
        for (const [digest, alert] of binding.pending) {
          if (alert.recipientId !== agentId) continue;
          clearTimeout(alert.timer);
          alert.cancelled = true;
          binding.pending.delete(digest);
          retiring.add(digest);
          changed = true;
          const withdrawal = this.withdraw(binding.paseo, serverId, binding.ticket.rootCommanderId, digest, {
            terminal: false, known: !alert.uncertain, immediate: true,
          });
          if (withdrawal) work.push(withdrawal);
        }
        if (changed) this.notify(binding, binding.pending.size);
        continue;
      }
      this.bindings.delete(key);
      const digests = [...binding.pending.keys()];
      for (const digest of digests) retiring.add(digest);
      work.push(this.resolve(binding, digests, binding.ticket.rootCommanderId === agentId));
    }
    if (paseo) {
      // A cold Root close carries no child marker. Inspect the Root itself as well as loaded child scopes.
      if (!root) {
        await this.store.ensureLoaded(serverId, agentId, { readOnly: true }).catch(() => {});
        if (this.closedRoots.get(key) !== fence) {
          await Promise.all(work);
          return;
        }
        const loaded = this.store.getState(serverId, agentId);
        if (loaded) close(loaded);
        else this.closedRoots.delete(key);
      }
      if (childRootId && !this.store.getState(serverId, childRootId)) {
        await this.store.ensureLoaded(serverId, childRootId, { readOnly: true }).catch(() => {});
      }
      for (const state of this.store.listLoadedRoots()) {
        if (state.serverId !== serverId) continue;
        const rootId = state.rootCommanderId;
        if (agentId === rootId && !this.closed(state)) continue;
        const scope = childScope(state, agentId);
        for (const record of state.permissionDeliveries ?? []) {
          const { digest } = record;
          const recipientEnded = agentId === record.recipientId && record.status !== "standby";
          const childEnded = digest.endsWith(scope);
          if (retiring.has(digest) || (agentId !== rootId && !childEnded && !recipientEnded)) continue;
          const withdrawal = this.withdraw(paseo, serverId, rootId, digest, { terminal: childEnded, immediate: recipientEnded });
          if (withdrawal) work.push(withdrawal);
        }
      }
    }
    await Promise.all(work);
  }

  reconcile(state: SwarmRootRuntimeState) {
    // Publishing a new generation retires an old fence without fabricating an open event.
    if (!this.closed(state)) this.closedRoots.delete(JSON.stringify([state.serverId, state.rootCommanderId]));
    for (const binding of this.bindings.values()) {
      if (binding.serverId === state.serverId && binding.ticket.rootCommanderId === state.rootCommanderId &&
          !this.current(binding)) void this.cancel(binding.serverId, binding.agentId);
    }
  }

  async flush() {
    await Promise.all([...this.withdrawals.values()].map(job => job.work));
  }

  dispose() {
    this.disposed = true;
    for (const job of this.withdrawals.values()) clearTimeout(job.timer);
    this.withdrawals.clear();
    this.closedRoots.clear();
    this.activeRootChecks.clear();
    for (const binding of this.bindings.values()) {
      for (const alert of binding.pending.values()) clearTimeout(alert.timer);
    }
    this.bindings.clear();
  }
}
