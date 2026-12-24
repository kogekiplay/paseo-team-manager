export interface QuartzPoint { x: number; y: number }
export interface QuartzRect extends QuartzPoint { width: number; height: number }
export interface CaptureRegion extends QuartzPoint { widthPt: number; heightPt: number }
export interface JpegSize { width: number; height: number }
export interface JpegPixel { x: number; y: number }

function validRect(r: QuartzRect) {
  return [r.x, r.y, r.width, r.height, r.x + r.width, r.y + r.height].every(Number.isFinite) &&
    r.width > 0 && r.height > 0;
}

function rect(r: CaptureRegion): QuartzRect {
  return { x: r.x, y: r.y, width: r.widthPt, height: r.heightPt };
}

function contains(r: QuartzRect, p: QuartzPoint) {
  return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
}

function int32(value: number) { return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647; }
function validSize(s: JpegSize) { return int32(s.width) && int32(s.height) && s.width > 0 && s.height > 0; }

// CaptureSource.cropRegion takes the same target window set as the Freefall mask.
export function computePrivateCaptureRegion(windows: readonly QuartzRect[], displayBounds: CaptureRegion,
  paddingPt = 8): CaptureRegion | null {
  const d = rect(displayBounds);
  if (!validRect(d) || !Number.isFinite(paddingPt) || paddingPt < 0) return null;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const w of windows) {
    if (!validRect(w) || w.width < 8 || w.height < 8) continue;
    left = Math.min(left, w.x);
    top = Math.min(top, w.y);
    right = Math.max(right, w.x + w.width);
    bottom = Math.max(bottom, w.y + w.height);
  }
  const x = Math.max(d.x, Math.floor(left - paddingPt));
  const y = Math.max(d.y, Math.floor(top - paddingPt));
  const widthPt = Math.min(d.x + d.width, Math.ceil(right + paddingPt)) - x;
  const heightPt = Math.min(d.y + d.height, Math.ceil(bottom + paddingPt)) - y;
  return widthPt >= 16 && heightPt >= 16 ? { x, y, widthPt, heightPt } : null;
}

export function quartzPointToJpegPixel(point: QuartzPoint, captureRegion: CaptureRegion, jpegSize: JpegSize): JpegPixel | null {
  const r = rect(captureRegion);
  if (!validSize(jpegSize) || !validRect(r) || !Number.isFinite(point.x) || !Number.isFinite(point.y) || !contains(r, point)) return null;
  const x = Math.floor((point.x - r.x) * jpegSize.width / r.width);
  const y = Math.floor((point.y - r.y) * jpegSize.height / r.height);
  return x < jpegSize.width && y < jpegSize.height ? { x, y } : null;
}

// Swift rounds half away from zero, also on displays to the left of the main screen.
function tenth(value: number) {
  return Math.sign(value) * Math.round(Math.abs(value) * 10) / 10 || 0;
}

export function jpegPixelToQuartzPoint(pixel: JpegPixel, captureRegion: CaptureRegion, jpegSize: JpegSize): QuartzPoint | null {
  const r = rect(captureRegion);
  if (!validSize(jpegSize) || !validRect(r) || !int32(pixel.x) || !int32(pixel.y) ||
      pixel.x < 0 || pixel.y < 0 || pixel.x >= jpegSize.width || pixel.y >= jpegSize.height) return null;
  return { x: tenth(r.x + (pixel.x + 0.5) * r.width / jpegSize.width),
    y: tenth(r.y + (pixel.y + 0.5) * r.height / jpegSize.height) };
}

export interface MappableControl {
  role: string | null;
  subrole?: string | null;
  position: QuartzPoint | null;
  size: { width: number; height: number } | null;
  enabled: boolean | null;
  visible: boolean | null;
  secure: boolean | null;
  focused?: boolean | null;
}

export interface MappingContext {
  isolationVerified: boolean;
  /** A single window, or one unambiguously selected and validated for this frame. */
  windowValidated: boolean;
  targetWindow: QuartzRect | null;
  /** Actual capture geometry and encoded size of this frame, never inferred from scale. */
  captureRegion: CaptureRegion | null;
  jpegSize: JpegSize | null;
  unobstructed: boolean | null;
  geometry?: CaptureGeometryMetadata;
}

export interface CaptureBinding {
  sessionIdentity: string;
  windowIdentity: string;
  displayIdentity: string;
  frameSeq: number;
}

export type CaptureGeometryMetadata =
  | ({ source: "trusted-capture" } & CaptureBinding)
  | { source: "inferred" | "unknown" };

/** The source must come from the capture provider. Compare it with the live binding before submission. */
export function isTrustedCaptureGeometry(context: MappingContext, expected?: CaptureBinding): boolean {
  const { geometry, captureRegion, jpegSize, targetWindow } = context;
  if (geometry?.source !== "trusted-capture" || !captureRegion || !validRect(rect(captureRegion)) ||
      !jpegSize || !validSize(jpegSize) || !targetWindow || !validRect(targetWindow) ||
      !Number.isSafeInteger(geometry.frameSeq) || geometry.frameSeq < 0) return false;
  return (!expected || expected.frameSeq === geometry.frameSeq) &&
    (["sessionIdentity", "windowIdentity", "displayIdentity"] as const).every(key =>
      typeof geometry[key] === "string" && geometry[key].trim().length > 0 && (!expected || expected[key] === geometry[key]));
}

export type JpegTarget = Readonly<{ ok: true; x: number; y: number; captureRegion: CaptureRegion }>
  | { ok: false; reason: "mapping-unverified" | "window-ambiguous" | "secure-field" | "control-disabled"
      | "control-not-visible" | "out-of-bounds" | "obstruction-unknown" };

// Keep provenance local to this process. Caller-supplied JSON cannot stand in for a verified target.
interface ResolvedTarget {
  acceptsText: boolean;
  bounds: QuartzRect;
  window: QuartzRect;
  jpegSize: JpegSize;
  frame: string;
}
const resolved = new WeakMap<JpegTarget, ResolvedTarget>();

export function resolveSafeJpegTarget(control: MappableControl, context: MappingContext): JpegTarget {
  const { captureRegion: region, jpegSize, targetWindow } = context;
  if ((context.geometry !== undefined && !isTrustedCaptureGeometry(context)) ||
      context.isolationVerified !== true || !region || !validRect(rect(region)) || !jpegSize || !validSize(jpegSize))
    return { ok: false, reason: "mapping-unverified" };
  if (context.windowValidated !== true || !targetWindow || !validRect(targetWindow))
    return { ok: false, reason: "window-ambiguous" };
  if (control.secure !== false || /secure|password|protected/i.test([control.role, control.subrole].join(" ")))
    return { ok: false, reason: "secure-field" };
  if (control.enabled !== true) return { ok: false, reason: "control-disabled" };
  if (control.visible !== true) return { ok: false, reason: "control-not-visible" };
  if (context.unobstructed !== true) return { ok: false, reason: "obstruction-unknown" };
  if (!control.position || !control.size) return { ok: false, reason: "mapping-unverified" };
  const bounds = { ...control.position, ...control.size };
  if (!validRect(bounds)) return { ok: false, reason: "mapping-unverified" };
  const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  const pixel = quartzPointToJpegPixel(point, region, jpegSize);
  const landing = pixel && jpegPixelToQuartzPoint(pixel, region, jpegSize);
  if (!pixel || !landing || !contains(targetWindow, point) || !contains(targetWindow, landing) ||
      !contains(rect(region), landing) || !contains(bounds, landing))
    return { ok: false, reason: "out-of-bounds" };
  const target = Object.freeze({ ok: true as const, ...pixel, captureRegion: Object.freeze({ ...region }) });
  const geometry = context.geometry?.source === "trusted-capture" ? context.geometry : null;
  const frame = JSON.stringify([region.x, region.y, region.widthPt, region.heightPt, jpegSize.width, jpegSize.height,
    targetWindow.x, targetWindow.y, targetWindow.width, targetWindow.height,
    geometry?.sessionIdentity, geometry?.windowIdentity, geometry?.displayIdentity, geometry?.frameSeq]);
  resolved.set(target, {
    acceptsText: control.focused === true && ["AXTextField", "AXTextArea", "AXComboBox"].includes(control.role ?? ""),
    bounds, window: { ...targetWindow }, jpegSize: { ...jpegSize }, frame,
  });
  return target;
}

type ScrollStep = { kind: "scroll"; target: string; targetRegion?: QuartzRect } & (
  | { dx: number; dy: number }
  | { direction: "up" | "down" | "left" | "right"; steps: number }
);

export type SafeActStep = {
  endsBatch?: boolean;
  windowChange?: "launch" | "switch" | "popup" | "navigation" | "focus";
} & (
  | { kind: "click" | "double"; target: string }
  | { kind: "type"; target: string; text: string }
  | { kind: "press"; key: string }
  | ScrollStep
  | { kind: "wait"; ms: number }
);

// Freefall instant.py uses 120 screenshot pixels per notch. Match the workflow's 20-step limit.
const notchPixels = 120;
const maxScrollSteps = 20;
function scrollDelta(step: ScrollStep): [number, number] {
  if ("direction" in step) {
    if ("dx" in step || "dy" in step || !int32(step.steps) || step.steps < 1 || step.steps > maxScrollSteps)
      throw new Error("invalid-scroll");
    const distance = step.steps * notchPixels;
    switch (step.direction) {
      case "up": return [0, -distance];
      case "down": return [0, distance];
      case "left": return [-distance, 0];
      case "right": return [distance, 0];
      default: throw new Error("invalid-scroll");
    }
  }
  if ("steps" in step || !int32(step.dx) || !int32(step.dy) || (!step.dx && !step.dy) ||
      Math.max(Math.abs(step.dx), Math.abs(step.dy)) > notchPixels * maxScrollSteps) throw new Error("invalid-scroll");
  return [step.dx, step.dy];
}

function encloses(outer: QuartzRect, inner: QuartzRect) {
  return inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}

function compileScroll(step: ScrollStep, target: Extract<JpegTarget, { ok: true }>, proof: ResolvedTarget) {
  const area = step.targetRegion === undefined ? proof.bounds : step.targetRegion;
  const point = jpegPixelToQuartzPoint(target, target.captureRegion, proof.jpegSize);
  if (!area || !validRect(area) || !point || !contains(area, point) ||
      !encloses(proof.window, area) || !encloses(rect(target.captureRegion), area))
    throw new Error("invalid-scroll-region");
  const [dx, dy] = scrollDelta(step);
  return `scroll ${target.x} ${target.y} ${dx} ${dy}`;
}

const keyPattern = /^(?:(?:cmd|command|ctrl|control|option|alt|shift|fn)\+){0,5}(?:[a-z0-9]|f[1-9]|f1[0-2]|return|enter|tab|space|delete|backspace|forwarddelete|escape|esc|home|end|pageup|pagedown|left|right|up|down)$/i;
const windowShortcut = /^(?:(?:cmd|command)\+(?:shift\+)?(?:tab|n|w|o|q|h|m|space)|(?:ctrl|control)\+(?:shift\+)?tab)$/i;

/** Compile one newline-separated freefall_act payload or throw before returning any commands. */
export function compileSafeActBatch(steps: readonly SafeActStep[], resolvedTargets: ReadonlyMap<string, JpegTarget>): string {
  if (!Array.isArray(steps) || !steps.length) throw new Error("empty-batch");
  const lines: string[] = [];
  let focus: JpegTarget | null | undefined;
  let frame: string | undefined;
  for (const step of steps) {
    if (lines.length < steps.length - 1 && (step?.endsBatch || step?.windowChange !== undefined ||
        (step?.kind === "press" && windowShortcut.test(step.key)))) throw new Error("batch-boundary");
    if (step?.kind === "wait") {
      if (!int32(step.ms) || step.ms < 0 || step.ms > 10000) throw new Error("invalid-wait");
      lines.push("wait " + step.ms);
    } else if (step?.kind === "press") {
      if (typeof step.key !== "string" || !keyPattern.test(step.key)) throw new Error("invalid-key");
      lines.push("press " + step.key);
      focus = null;
    } else if (["click", "double", "scroll", "type"].includes(step?.kind)) {
      if (typeof step.target !== "string" || !step.target || /^#\d/.test(step.target)) throw new Error("invalid-target");
      const t = resolvedTargets.get(step.target);
      const proof = t?.ok ? resolved.get(t) : null;
      if (!t?.ok || !proof) throw new Error("mapping-unverified");
      frame ??= proof.frame;
      if (frame !== proof.frame) throw new Error("batch-boundary");
      if (step.kind === "type") {
        if (!proof.acceptsText || (focus !== undefined && focus !== t)) throw new Error("unsafe-input");
        focus = t;
        // Python splitlines also splits on NEL, VT, FF, and Unicode line/paragraph separators.
        if (typeof step.text !== "string" || !step.text || [...step.text].length > 2000 ||
            /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/.test(step.text)) throw new Error("invalid-text");
        lines.push("type " + JSON.stringify(step.text));
      } else if (step.kind === "scroll") {
        lines.push(compileScroll(step, t, proof));
        focus = null;
      } else {
        focus = t;
        lines.push(`${step.kind} ${t.x} ${t.y}`);
      }
    } else throw new Error("unsupported-operation");
  }
  return lines.join("\n");
}
