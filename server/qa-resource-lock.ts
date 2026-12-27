import { randomUUID } from "node:crypto";

export interface QaDeviceResource {
  kind: "ios-simulator" | "android-emulator";
  deviceId: string;
}

export interface QaResourceRequest {
  ownerAgentId: string;
  desktopLock: boolean;
  deviceResource?: QaDeviceResource;
  signal?: AbortSignal;
}

export interface QaLeaseIdentity {
  ownerAgentId: string;
  generation: number;
  leaseToken: string;
}

export interface QaResourceLease extends QaLeaseIdentity {
  status: "held" | "recovering";
  expiresAt: number;
  queueWaitMs: number;
  desktopLock: boolean;
  deviceResource?: QaDeviceResource;
  signal: AbortSignal;
}

export type QaLockStatus = QaResourceLease | { status: "queued"; position: number } | { status: "idle" };

export interface QaResourceLockOptions {
  ttlMs?: number;
  ticketTtlMs?: number;
  now?: () => number;
  leaseToken?: () => string;
  onResourceReleased?: (agentId: string) => void;
}

export function normalizeQaDevice(device: QaDeviceResource): QaDeviceResource {
  const { kind, deviceId } = device;
  if (typeof deviceId !== "string") throw new Error("invalid-device");
  if (kind === "ios-simulator" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(deviceId))
    return { kind, deviceId: deviceId.toUpperCase() };
  // Emulator console serials and explicit ADB network endpoints. Never resolve aliases here.
  if (kind === "android-emulator") {
    const emulator = /^emulator-([1-9]\d{0,4})$/.exec(deviceId);
    if (emulator && +emulator[1] <= 65535) return { kind, deviceId };
    const network = /^((?:\d{1,3}\.){3}\d{1,3}):([1-9]\d{0,4})$/.exec(deviceId);
    if (network && +network[2] <= 65535 && network[1].split(".").every(octet => +octet <= 255 && String(+octet) === octet))
      return { kind, deviceId };
  }
  throw new Error("invalid-device");
}

interface Ticket {
  ownerAgentId: string;
  desktopLock: boolean;
  deviceResource?: QaDeviceResource;
  resources: string[];
  queuedAt: number;
  expiresAt: number;
  detach: () => void;
}
interface Holder {
  ticket: Ticket;
  generation: number;
  leaseToken: string;
  controller: AbortController;
  expiresAt: number;
  queueWaitMs: number;
  recovering: boolean;
}

function duration(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error("invalid-ttl");
  return value;
}

/**
 * One instance per daemon across workspaces. All transitions are synchronous.
 * A recovering lease permits inspection only. Check isHeld before dispatch and
 * on completion. After an abnormal exit, prove the resource idle before finishRecovery.
 */
export class QaResourceLock {
  private holders = new Map<string, Holder>();
  private queue: Ticket[] = [];
  private unsafe = new Set<string>();
  private generation = 0;
  private timer?: NodeJS.Timeout;
  private ttl: number;
  private ticketTtl: number;
  private now: () => number;
  private token: () => string;
  private readonly onRelease?: (agentId: string) => void;
  private disposed = false;

  constructor(options: QaResourceLockOptions = {}) {
    this.ttl = duration(options.ttlMs ?? 120_000);
    this.ticketTtl = duration(options.ticketTtlMs ?? 600_000);
    this.now = options.now ?? Date.now;
    this.token = options.leaseToken ?? randomUUID;
    this.onRelease = options.onResourceReleased;
  }

  acquire(request: QaResourceRequest): QaLockStatus {
    if (this.disposed) throw new Error("disposed");
    const { ownerAgentId: id, desktopLock, signal } = request;
    if (typeof id !== "string" || !id.trim() || typeof desktopLock !== "boolean") throw new Error("invalid-request");
    const deviceResource = request.deviceResource === undefined ? undefined : normalizeQaDevice(request.deviceResource);
    this.reconcile();
    // Expired-lease abort listeners can dispose the coordinator or cancel this request.
    if (this.disposed) throw new Error("disposed");
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    if (this.holders.has(id) || this.queue.some(t => t.ownerAgentId === id)) throw new Error("already-requested");
    const resources = desktopLock ? ["desktop"] : [];
    if (deviceResource) resources.push(deviceResource.kind + ":" + deviceResource.deviceId);
    const now = this.now();
    const ticket: Ticket = { ownerAgentId: id, desktopLock, deviceResource, resources, queuedAt: now,
      expiresAt: now + this.ticketTtl, detach: () => signal?.removeEventListener("abort", abort) };
    const abort = () => this.cancel(id);
    signal?.addEventListener("abort", abort, { once: true });
    this.queue.push(ticket);
    return this.status(id);
  }

  private drop(holder: Holder, uncertain: boolean) {
    this.holders.delete(holder.ticket.ownerAgentId);
    this.notifyReleased(holder.ticket.ownerAgentId);
    holder.ticket.detach();
    if (uncertain) for (const key of holder.ticket.resources) this.unsafe.add(key);
  }

  private notifyReleased(id: string) {
    if (this.onRelease) queueMicrotask(() => {
      if (!this.disposed && !this.holders.has(id) && !this.queue.some(item => item.ownerAgentId === id)) {
        this.onRelease?.(id);
      }
    });
  }

  private reconcile() {
    if (this.disposed) return;
    const now = this.now();
    const expired: Holder[] = [];
    const busy = new Set<string>();
    let next = Infinity;
    for (const holder of this.holders.values()) {
      if (holder.expiresAt <= now) {
        this.drop(holder, true);
        expired.push(holder);
      } else {
        holder.ticket.resources.forEach(key => busy.add(key));
        next = Math.min(next, holder.expiresAt);
      }
    }
    let desktopQueued = false;
    this.queue = this.queue.filter(ticket => {
      if (ticket.expiresAt <= now) {
        ticket.detach();
        this.notifyReleased(ticket.ownerAgentId);
        return false;
      }
      if ((ticket.desktopLock && desktopQueued) || ticket.resources.some(key => busy.has(key))) {
        if (ticket.desktopLock) desktopQueued = true;
        next = Math.min(next, ticket.expiresAt);
        return true;
      }
      // No resource is reserved while waiting. The oldest desktop ticket alone can win the desktop.
      ticket.resources.forEach(key => busy.add(key));
      const expiresAt = now + this.ttl;
      next = Math.min(next, expiresAt);
      this.holders.set(ticket.ownerAgentId, { ticket, expiresAt, generation: ++this.generation,
        leaseToken: this.token(), controller: new AbortController(), queueWaitMs: Math.max(0, now - ticket.queuedAt),
        recovering: ticket.resources.some(key => this.unsafe.has(key)) });
      return false;
    });
    clearTimeout(this.timer);
    if (next !== Infinity) this.timer = setTimeout(() => this.reconcile(), Math.max(1, next - now)).unref();
    // Abort listeners can synchronously re-enter the lock. Publish the full transition first.
    for (const holder of expired) holder.controller.abort();
  }

  private lease(h: Holder): QaResourceLease {
    const { ownerAgentId, desktopLock, deviceResource } = h.ticket;
    return { ownerAgentId, desktopLock, deviceResource: deviceResource && { ...deviceResource },
      status: h.recovering ? "recovering" : "held", signal: h.controller.signal, generation: h.generation,
      leaseToken: h.leaseToken, expiresAt: h.expiresAt, queueWaitMs: h.queueWaitMs };
  }

  status(id: string): QaLockStatus {
    this.reconcile();
    const holder = this.holders.get(id);
    if (holder) return this.lease(holder);
    const index = this.queue.findIndex(t => t.ownerAgentId === id);
    return index < 0 ? { status: "idle" } : { status: "queued", position: index + 1 };
  }

  private match(identity: QaLeaseIdentity) {
    this.reconcile();
    const h = this.holders.get(identity.ownerAgentId);
    return h && h.generation === identity.generation && h.leaseToken === identity.leaseToken ? h : null;
  }

  isHeld(identity: QaLeaseIdentity) {
    const h = this.match(identity);
    return !!h && !h.recovering && !h.controller.signal.aborted;
  }

  renew(identity: QaLeaseIdentity): QaResourceLease | null {
    const h = this.match(identity);
    if (!h) return null;
    h.expiresAt = this.now() + this.ttl;
    return this.lease(h);
  }

  finishRecovery(identity: QaLeaseIdentity): QaResourceLease | null {
    const h = this.match(identity);
    if (!h?.recovering) return null;
    h.ticket.resources.forEach(key => this.unsafe.delete(key));
    const previous = h.controller;
    h.controller = new AbortController();
    h.recovering = false;
    h.generation = ++this.generation;
    h.leaseToken = this.token();
    h.expiresAt = this.now() + this.ttl;
    previous.abort();
    return this.holders.get(identity.ownerAgentId) === h ? this.lease(h) : null;
  }

  release(identity: QaLeaseIdentity, options: { recovering?: boolean } = {}) {
    const h = this.match(identity);
    if (!h) return false;
    this.drop(h, options.recovering === true);
    this.reconcile();
    h.controller.abort();
    return true;
  }

  /** Coordinator lifecycle hook for takeover, turn end, or external cancellation. */
  cancel(ownerAgentId: string) {
    const h = this.holders.get(ownerAgentId);
    if (h) this.drop(h, true);
    this.queue = this.queue.filter(ticket => {
      if (ticket.ownerAgentId !== ownerAgentId) return true;
      this.notifyReleased(ownerAgentId);
      ticket.detach();
      return false;
    });
    this.reconcile();
    h?.controller.abort();
  }

  getProtectedAgentIds(): ReadonlySet<string> {
    this.reconcile();
    return new Set([...this.holders.keys(), ...this.queue.map(t => t.ownerAgentId)]);
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    const holders = [...this.holders.values()];
    this.holders.clear();
    this.queue.forEach(t => t.detach());
    this.queue = [];
    this.unsafe.clear();
    holders.forEach(h => h.ticket.detach());
    holders.forEach(h => h.controller.abort());
  }
}
