import { isDeepStrictEqual } from "node:util";
import { checkWorkflowParameters, WorkflowStepSchema, type AxParameters, type AxTableBinding, type TrustedValueResolver,
  type WorkflowStep, type WorkflowTarget } from "../shared/freefall-workflow.ts";
import { evaluateScrollResult } from "../shared/freefall-progress.ts";
import type { AxBindingProof } from "../shared/freefall-strategy.ts";
import { findSemanticControl, formatProcessIdentity, matchesProcessIdentity,
  type AxControl, type AxReadResult, type AxTree, type MacAccessibilityReader } from "./macos-ax-reader.ts";
import { compileSafeActBatch, isTrustedCaptureGeometry, resolveSafeJpegTarget,
  type CaptureBinding, type MappingContext, type JpegTarget, type SafeActStep } from "./freefall-coordinate-mapping.ts";
import type { FreefallAxAdapter } from "./freefall-ax-adapter.ts";

export type PixelFailure = "geometry-unverified" | "session-mismatch" | "stale-frame" |
  "mapping-unverified" | "target-ambiguous" | "target-occluded" | "target-not-visible";

export interface PixelCapture {
  routeId: string;
  expected: CaptureBinding;
  /** PID and integer Unix launch milliseconds, separated by a colon. */
  processIdentity: string;
  context: MappingContext;
  signature: string;
}

// Both sides of the binding must come from the trusted executor, never from discovery or MCP input.
interface PixelOptions {
  reader: Pick<MacAccessibilityReader, "readTree">;
  capture?: (target: WorkflowTarget, signal: AbortSignal) => Promise<PixelCapture | null>;
  executor?: Pick<FreefallAxAdapter, "executeBoundBatch" | "waitForState">;
}
export interface PixelSnapshot {
  tree: AxTree;
  capture: PixelCapture;
  binding: AxTableBinding;
  signature: string;
  proof: AxBindingProof;
}

const reject = (reason: PixelFailure, stepId = "") => ({ ok: false, reason, stepId } as const);

function locate(tree: AxTree, step: WorkflowStep) {
  const l = step.semanticLocator;
  if (l.window || l.hierarchyPath || l.isModal != null || l.placeholder || l.ancestor || l.relativePosition ||
      step.verificationStatus === "pending-recovery" || step.verificationStatus === "failed") return;
  const match = findSemanticControl(tree, { axIdentifier: l.axIdentifier, role: l.role, title: l.title, label: l.label,
    scrollable: step.operation === "scroll" && !l.axIdentifier && !l.title && !l.label ? true : undefined });
  if (match.status !== "matched") return;
  const control = match.control;
  if (l.axIdentifier && l.axIdentifier !== control.identifier || l.isOverlay != null && l.isOverlay !== control.overlay ||
      l.title && l.title !== control.title || l.label && l.label !== control.title && l.label !== control.description) return;
  return control;
}

function processKey({ pid, launchTime }: Pick<AxReadResult, "pid" | "launchTime">) {
  if (!pid || !Number.isSafeInteger(pid) || pid < 1 || !launchTime || !Number.isFinite(launchTime) || launchTime <= 0) return;
  return formatProcessIdentity(pid, launchTime);
}

function position(control: AxControl, step: WorkflowStep) {
  const horizontal = step.direction === "left" || step.direction === "right";
  if (horizontal ? control.hasVerticalScrollBar !== false || !control.hasHorizontalScrollBar :
      control.hasVerticalScrollBar === false) return;
  return control.scrollPosition ?? undefined;
}

// The reader flattens AXChildren in preorder. Stop at the first sibling, even if another
// scroll area has identical roles and bounds. Keep only positions relative to this viewport.
function visibleItems(tree: AxTree, viewport: AxControl, axis: "x" | "y") {
  const items = new Map<string, number>();
  const duplicates = new Set<string>();
  const { position, size } = viewport;
  if (!position || !size || viewport.visible !== true) return items;
  const depth = viewport.ancestorRoles.length;
  for (let i = tree.nodes.indexOf(viewport) + 1; i < tree.nodes.length; i++) {
    const node = tree.nodes[i];
    if (node.ancestorRoles.length <= depth) break;
    if (node.ancestorRoles[depth] !== viewport.role || node.visible !== true || node.overlay ||
        !node.position || !node.size || !node.role || node.role === "AXScrollBar") continue;
    const x = node.position.x - position.x, y = node.position.y - position.y;
    if (node.size.width <= 0 || node.size.height <= 0 || x >= size.width || y >= size.height ||
        x + node.size.width <= 0 || y + node.size.height <= 0) continue;
    const identity = node.identifier || node.title;
    if (!identity) continue;
    const key = JSON.stringify([node.role, identity]);
    if (items.has(key)) duplicates.add(key);
    items.set(key, axis === "x" ? x : y);
  }
  for (const key of duplicates) items.delete(key);
  return items;
}

function visibleItemsMoved(before: AxTree, start: AxControl, after: AxTree, end: AxControl, step: WorkflowStep) {
  if (!isDeepStrictEqual(start.size, end.size)) return false;
  const axis = step.direction === "left" || step.direction === "right" ? "x" : "y";
  const direction = step.direction === "down" || step.direction === "right" ? -1 : 1;
  const previous = visibleItems(before, start, axis);
  const current = visibleItems(after, end, axis);
  let moved = false;
  let shared = false;
  for (const [key, offset] of previous) {
    const next = current.get(key);
    if (next === undefined) continue;
    shared = true;
    const delta = (next - offset) * direction;
    if (delta < 0) return false;
    if (delta > 0) moved = true;
  }
  // A whole page can replace all rows. A single changed label or an appended message is insufficient.
  return moved || (!shared && previous.size > 1 && current.size > 1);
}

export class FreefallPixelAdapter {
  private readonly options: PixelOptions;
  private readonly compiled = new WeakMap<string[], PixelSnapshot>();
  constructor(options: PixelOptions) { this.options = options; }

  async snapshot(target: WorkflowTarget, frameSeq: number, signal: AbortSignal) {
    const capture = await this.options.capture?.(target, signal).catch(() => null);
    if (!capture || !this.options.executor || signal.aborted) return reject("geometry-unverified");
    const { context, expected, processIdentity, routeId, signature } = capture;
    if (!context || !expected || !isTrustedCaptureGeometry(context) || context.geometry?.source !== "trusted-capture") return reject("geometry-unverified");
    if (expected.frameSeq !== frameSeq || context.geometry.frameSeq !== frameSeq) return reject("stale-frame");
    if (!isTrustedCaptureGeometry(context, expected) || typeof routeId !== "string" || !routeId.trim() ||
        typeof signature !== "string" || !signature.trim() ||
        context.isolationVerified !== true) return reject("session-mismatch");
    if (context.windowValidated !== true) return reject("target-ambiguous");
    if (context.unobstructed !== true) return reject("target-occluded");
    const read = await this.options.reader.readTree({ bundleId: target.bundleId,
      windowIdentity: expected.windowIdentity }).catch(() => null);
    const tree = read?.tree;
    if (!tree || signal.aborted || !read?.axTrusted || !read.targetValidated || !read.semanticTreeAvailable ||
        read.readerAxTrusted === false || read.semanticDiscoveryAvailable === false || tree.truncated)
      return reject(read?.failureReason === "window-ambiguous" ? "target-ambiguous" : "mapping-unverified");
    const process = processKey(tree);
    if (read.bundleId !== target.bundleId || tree.bundleId !== target.bundleId || !process ||
        processKey(read) !== process || !matchesProcessIdentity(process, processIdentity) ||
        tree.window.windowIdentity !== expected.windowIdentity ||
        (read.windowIdentity != null && read.windowIdentity !== expected.windowIdentity)) return reject("session-mismatch");
    if (!tree.window.position || !tree.window.size ||
        !isDeepStrictEqual(context.targetWindow, { ...tree.window.position, ...tree.window.size })) return reject("mapping-unverified");
    const binding: AxTableBinding = { sessionId: expected.sessionIdentity, targetBundleId: target.bundleId,
      windowId: expected.windowIdentity, processIdentity: process, captureMode: "private", frameSeq,
      tableId: "pixel:" + expected.displayIdentity + ":" + frameSeq };
    const proof: AxBindingProof = { routeId, sessionIdentity: expected.sessionIdentity, targetBound: true,
      sameSessionBound: true, axAdapterReady: false, tableConsistentOnSubmit: false, pixelBindingVerified: true,
      geometryVerified: true, pixelConsistentOnSubmit: true,
      axCapabilities: { axTrusted: true, semanticTreeAvailable: true, targetValidated: true,
        coordinateMappingAvailable: true, freefallElementTableAvailable: false, failureReason: null,
        semanticDiscoveryAvailable: true, officialTableExecutionAvailable: false, fastExecutionAvailable: true,
        pixelExecutionAvailable: true, executionPath: "verified-pixel" } };
    const snapshot: PixelSnapshot = { tree, capture: { ...capture, processIdentity: process }, binding, signature, proof };
    return { ok: true, snapshot } as const;
  }

  compile(snapshot: PixelSnapshot, steps: readonly WorkflowStep[], parameters: AxParameters = [], trusted?: TrustedValueResolver) {
    const targets = new Map<string, JpegTarget>();
    const actions: SafeActStep[] = [];
    const groups: string[][] = [];
    const { capture, tree } = snapshot;
    if (!isTrustedCaptureGeometry(capture.context, capture.expected)) return reject("geometry-unverified");
    for (const step of steps) {
      if (!WorkflowStepSchema.safeParse(step).success || targets.has(step.id)) return reject("mapping-unverified", step.id);
      const control = locate(tree, step);
      if (!control) return reject("target-ambiguous", step.id);
      // MacAccessibilityReader excludes protected nodes. An explicit protection flag still wins.
      const point = resolveSafeJpegTarget({ secure: false, ...control }, capture.context);
      if (!point.ok) return reject(point.reason === "obstruction-unknown" ? "target-occluded" :
        ["control-not-visible", "out-of-bounds"].includes(point.reason) ? "target-not-visible" : "mapping-unverified", step.id);
      targets.set(step.id, point);
      if (step.operation === "scroll") {
        if (control.scrollable !== true || !step.direction || step.maxScrollSteps === undefined)
          return reject("mapping-unverified", step.id);
        actions.push({ kind: "scroll", target: step.id, direction: step.direction, steps: step.maxScrollSteps, endsBatch: true });
      } else if (step.operation === "type") {
        const ref = step.valueRef ?? step.parameterRef;
        const value = step.sensitive && ref ? trusted?.({ stepId: step.id, valueRef: ref }) :
          parameters.find(p => p.ref === ref)?.value;
        const check = checkWorkflowParameters([step], parameters, () => value);
        if (!check.ok || !value) return { ...check, ok: false, reason: "invalid_parameter", stepId: step.id } as const;
        actions.push({ kind: "type", target: step.id, text: value });
      } else {
        actions.push({ kind: "click", target: step.id, endsBatch: true });
      }
      groups.push([step.id]);
      if (step.endsBatch || step.operation !== "type" || step.hasSideEffect) break;
    }
    try {
      const lines = compileSafeActBatch(actions, targets).split("\n");
      Object.freeze(lines);
      this.compiled.set(lines, snapshot);
      return { ok: true, lines, groups } as const;
    } catch { return reject("mapping-unverified", steps[0]?.id); }
  }

  async execute(target: WorkflowTarget, previous: PixelSnapshot, lines: string[], signal: AbortSignal, isCurrent: () => boolean) {
    if (this.compiled.get(lines) !== previous || signal.aborted || !isCurrent()) return { reason: "stale_target" } as const;
    this.compiled.delete(lines);
    const fresh = await this.snapshot(target, previous.binding.frameSeq, signal);
    if (!fresh.ok || !isCurrent() || signal.aborted || !isDeepStrictEqual(previous.binding, fresh.snapshot.binding) ||
        !isDeepStrictEqual(previous.capture, fresh.snapshot.capture) || !isDeepStrictEqual(previous.tree, fresh.snapshot.tree))
      return { reason: "stale_target" } as const;
    return this.options.executor!.executeBoundBatch({ binding: previous.binding, signal, lines, isCurrent });
  }

  waitForState(request: Parameters<FreefallAxAdapter["waitForState"]>[0]) {
    return this.options.executor?.waitForState(request) ?? Promise.resolve(null);
  }

  async verifyScroll(before: PixelSnapshot, step: WorkflowStep, relocationCount = 0) {
    const { tree, binding } = before;
    const read = await this.options.reader.readTree({ bundleId: tree.bundleId, pid: tree.pid,
      launchTime: tree.launchTime!, windowIdentity: binding.windowId }).catch(() => null);
    const after = read?.tree;
    const start = locate(tree, step);
    if (!start || !after || !read?.targetValidated || !read.axTrusted || read.readerAxTrusted === false ||
        !read.semanticTreeAvailable || after.truncated) return evaluateScrollResult({ relocationCount });
    const end = locate(after, step);
    const process = processKey(tree);
    if (!end || !process || processKey(read) !== process || read.bundleId !== tree.bundleId ||
        read.windowIdentity != null && read.windowIdentity !== binding.windowId ||
        after.bundleId !== tree.bundleId || processKey(after) !== process ||
        after.window.windowIdentity !== binding.windowId || end.identifier !== start.identifier)
      return evaluateScrollResult({ targetMatches: false, relocationCount });
    const positionBefore = position(start, step), positionAfter = position(end, step);
    const boundary = step.direction === "up" || step.direction === "left" ? 0 : 1;
    if (positionBefore !== undefined && positionAfter !== undefined &&
        (boundary === 1 ? positionAfter < positionBefore : positionAfter > positionBefore))
      return evaluateScrollResult({ targetMatches: true, commandResult: "failed", relocationCount });
    return evaluateScrollResult({ targetMatches: true, scrollable: end.scrollable ?? undefined, relocationCount,
      visibleItemsMoved: (positionBefore === undefined || positionAfter === undefined) &&
        visibleItemsMoved(tree, start, after, end, step),
      positionBefore, positionAfter, atBoundary: positionAfter === boundary && positionBefore === positionAfter,
      confirmedNoProgress: positionBefore !== undefined && positionBefore === positionAfter });
  }
}
