import type { AxBindingProof, FrameObservation } from "../shared/freefall-strategy.ts";
import type {
  AxParameters, AxTableBinding, AxTableSnapshot, resolveWorkflowBatchFromAxTable, WorkflowStep, WorkflowTarget,
} from "../shared/freefall-workflow.ts";

export type { AxTableSnapshot } from "../shared/freefall-workflow.ts";
type Unavailable = { available: false; reason: "ax-table-unavailable"; sameSessionConsistent: false };
type Probe = Unavailable | ({ available: true; sameSessionConsistent: true } & AxBindingProof);
export type AxBatchResult = { result: unknown[] } | { reason: "stale_target" | "user-takeover"; stepId?: string };

// Internal trusted extension only. executeBoundBatch must re-check the exact live table and
// isCurrent immediately before submitting lines to the same Freefall session, or reject without input.
export interface FreefallAxAdapter {
  probe(target?: WorkflowTarget): Promise<Probe>;
  snapshot(target: WorkflowTarget, signal: AbortSignal): Promise<AxTableSnapshot | null>;
  resolve(steps: readonly WorkflowStep[], table: AxTableSnapshot, binding: AxTableBinding,
    parameters: AxParameters): ReturnType<typeof resolveWorkflowBatchFromAxTable>;
  executeBoundBatch(request: {
    binding: AxTableBinding; lines: string[]; signal: AbortSignal; isCurrent: () => boolean;
  }): Promise<AxBatchResult | null>;
  waitForState(request: {
    binding: AxTableBinding; expectedState: string; delayMs: number; signal: AbortSignal;
  }): Promise<FrameObservation | null>;
}

export const unavailableFreefallAxAdapter: FreefallAxAdapter = {
  async probe() { return { available: false, reason: "ax-table-unavailable", sameSessionConsistent: false }; },
  async snapshot() { return null; },
  resolve() { return { ok: false, reason: "stale_target", stepId: "" }; },
  async executeBoundBatch() { return null; },
  async waitForState() { return null; },
};
