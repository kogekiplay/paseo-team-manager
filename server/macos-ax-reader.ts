import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

// AppKit reports Unix seconds with fractional precision. Capture providers may use Unix milliseconds.
function launchMilliseconds(time: number) {
  return Math.trunc(time < 100_000_000_000 ? time * 1000 : time);
}

export function formatProcessIdentity(pid: number, launchTime: number) {
  return pid + ":" + launchMilliseconds(launchTime);
}

export function matchesProcessIdentity(expected: string, supplied: string) {
  if (expected === supplied) return true;
  const parts = /^(\d+):(\d+(?:\.\d+)?)$/.exec(supplied);
  return !!parts && formatProcessIdentity(Number(parts[1]), Number(parts[2])) === expected;
}

export interface AxTarget {
  bundleId: string;
  pid?: number;
  /** Unix seconds or milliseconds, compared at millisecond precision. */
  launchTime?: number;
  windowIdentity?: string;
  window?: { index?: number; identifier?: string; title?: string; windowNumber?: number };
}

export interface AxWindow {
  index: number;
  windowNumber?: number | null;
  windowIdentity?: string | null;
  title: string | null;
  identifier: string | null;
  position: { x: number; y: number } | null;
  size: { width: number; height: number } | null;
}

export interface AxControl extends Omit<AxWindow, "index"> {
  role: string | null;
  subrole: string | null;
  description: string | null;
  help: string | null;
  enabled: boolean | null;
  focused: boolean | null;
  visible: boolean | null;
  overlay: boolean | null;
  ancestorRoles: (string | null)[];
  siblingIndex: number;
  scrollable?: boolean | null;
  hasVerticalScrollBar?: boolean | null;
  hasHorizontalScrollBar?: boolean | null;
  /** Normalized vertical position, or horizontal when there is only a horizontal bar. */
  scrollPosition?: number | null;
  visibleItemCount?: number | null;
}

export interface AxTree {
  bundleId: string;
  pid: number;
  launchTime: number | null;
  window: AxWindow;
  nodes: AxControl[];
  truncated: boolean;
  treeVersion: string;
}

export type AxFailure = "ax-permission-denied" | "target-not-running" | "target-process-changed"
  | "window-ambiguous" | "secure-field" | "non-macos" | "reader-timeout" | "reader-error";

export interface AxReadResult {
  axTrusted: boolean | null;
  readerAxTrusted?: boolean | null;
  targetValidated: boolean;
  semanticTreeAvailable: boolean;
  semanticDiscoveryAvailable?: boolean;
  windowIdentity?: string | null;
  freefallElementTableAvailable: false;
  failureReason: AxFailure | null;
  bundleId: string;
  pid: number | null;
  launchTime: number | null;
  windows: AxWindow[];
  tree: AxTree | null;
}

type ExecutionOptions = { timeout: number; maxBuffer: number; encoding: "utf8" };
export interface AxReaderDependencies {
  platform?: NodeJS.Platform;
  checkTrust?: () => boolean | null | Promise<boolean | null>;
  execFile?: (file: string, args: string[], options: ExecutionOptions) => Promise<{ stdout: string }>;
  timeoutMs?: number;
  maxDepth?: number;
  maxNodes?: number;
  maxBytes?: number;
}

const exec = promisify(execFile);

/** Query the host process itself. A child process may have a different TCC grant. */
export async function checkAccessibilityTrusted(deps: AxReaderDependencies = {}): Promise<boolean | null> {
  if ((deps.platform ?? process.platform) !== "darwin") return null;
  try {
    if (deps.checkTrust) return flag(await deps.checkTrust());
    const ffi = process.getBuiltinModule?.("node:ffi");
    if (!ffi) return null;
    const { lib, functions } = ffi.dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", {
      AXIsProcessTrusted: { arguments: [], return: "u8" },
    });
    try { return functions.AXIsProcessTrusted() !== 0; }
    finally { lib.close(); }
  } catch { return null; }
}

// The only native calls made by this script are queries. In particular, never read AXValue
// text. AXValueGetValue below unboxes geometry into 16 bytes owned by NSMutableData, avoiding
// custom Objective-C struct bindings. Decode the pair of CGFloat doubles in Node.
const script = String.raw`
ObjC.import("Cocoa")
ObjC.import("ApplicationServices")
function run(argv) {
  var req = JSON.parse(argv[0]), t = req.target
  var result = { axTrusted: !!$.AXIsProcessTrusted(), windows: [], truncated: false }
  function finish(reason) {
    result.failureReason = reason || null
    return JSON.stringify(result)
  }
  if (!result.axTrusted) return finish("ax-permission-denied")
  var apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(t.bundleId)
  var app = null
  for (var i = 0; i < Number(apps.count); i++) {
    var candidate = apps.objectAtIndex(i)
    if (t.pid && candidate.processIdentifier !== t.pid) continue
    if (app) return finish("window-ambiguous")
    app = candidate
  }
  if (!app) return finish(t.pid ? "target-process-changed" : "target-not-running")
  result.pid = app.processIdentifier
  result.bundleId = ObjC.unwrap(app.bundleIdentifier)
  var launchDate = app.launchDate
  if (!launchDate || (typeof launchDate.isNil === "function" && launchDate.isNil())) return finish("window-ambiguous")
  result.launchTime = Number(launchDate.timeIntervalSince1970)
  if (result.bundleId !== t.bundleId || (t.launchTimeMs && t.launchTimeMs !== Math.floor(result.launchTime * 1000)))
    return finish("target-process-changed")

  function attr(el, key) {
    var out = Ref()
    var code = $.AXUIElementCopyAttributeValue(el, $(key), out)
    if (code === -25211) result.axTrusted = false
    if (code !== 0) return null
    return ObjC.castRefToObject(out[0])
  }
  function scalar(el, key) {
    var obj = attr(el,key)
    if (obj == null) return null
    var value = ObjC.unwrap(obj)
    if (typeof value === "string") return value.slice(0, 512)
    return typeof value === "boolean" ? value : null
  }
  function geometry(el, key, type) {
    var obj = attr(el,key)
    if (!obj || $.CFGetTypeID(obj) !== $.AXValueGetTypeID() || $.AXValueGetType(obj) !== type) return null
    var data = $.NSMutableData.dataWithLength(16)
    if (!$.AXValueGetValue(obj, type, data.mutableBytes)) return null
    return ObjC.unwrap(data.base64EncodedStringWithOptions(0))
  }
  function metadata(el) {
    return {identifier:scalar(el,"AXIdentifier"), title:scalar(el,"AXTitle"),
      position:geometry(el,"AXPosition",1), size:geometry(el,"AXSize",2)}
  }
  function secure(el,role,subrole) {
    return /Secure|Password|Protected|Sensitive/i.test((role || "") + " " + (subrole || "")) ||
      scalar(el,"AXProtectedContent") === true || scalar(el,"AXSecure") === true ||
      scalar(el,"AXIsPasswordField") === true || scalar(el,"AXProtected") === true ||
      scalar(el,"AXSensitive") === true || scalar(el,"AXIsSensitive") === true
  }
  function numberAttr(el, key) {
    var obj = attr(el,key)
    if (obj == null) return null
    var value = ObjC.unwrap(obj)
    return typeof value === "number" && isFinite(value) ? value : null
  }
  function scrollBar(el, key) {
    var bar = attr(el,key)
    if (!bar || scalar(bar,"AXRole") !== "AXScrollBar" || secure(bar,"AXScrollBar",scalar(bar,"AXSubrole"))) return null
    return bar
  }
  function scrollInfo(el, n) {
    if (!/^(AXScrollArea|AXList|AXTable|AXOutline|AXWebArea|AXBrowser|AXGrid)$/.test(n.role)) return
    var vertical = scrollBar(el,"AXVerticalScrollBar"), horizontal = scrollBar(el,"AXHorizontalScrollBar")
    n.hasVerticalScrollBar = !!vertical
    n.hasHorizontalScrollBar = !!horizontal
    n.scrollable = !!(vertical || horizontal) || scalar(el,"AXScrollable")
    var bar = vertical || horizontal
    if (bar) {
      var position = numberAttr(bar,"AXValue")
      if (position !== null && position >= 0 && position <= 1) n.scrollPosition = position
    }
    var visible = attr(el,"AXVisibleRows") || attr(el,"AXVisibleChildren")
    if (visible) n.visibleItemCount = Number(visible.count)
  }
  var application = $.AXUIElementCreateApplication(result.pid)
  var wins = attr(application, "AXWindows")
  if (!result.axTrusted) return finish("ax-permission-denied")
  if (!wins) return finish("reader-error")
  if (Number(wins.count) > 64) return finish("window-ambiguous")
  var selected = [], selector = t.window || {}
  for (var j = 0; j < Number(wins.count); j++) {
    var win = wins.objectAtIndex(j)
    if (secure(win,scalar(win,"AXRole"),scalar(win,"AXSubrole"))) return finish("secure-field")
    var m = metadata(win)
    m.windowNumber = numberAttr(win,"AXWindowNumber")
    m.index = j
    result.windows.push(m)
    if ((selector.index == null || selector.index === j) &&
        (selector.windowNumber == null || selector.windowNumber === m.windowNumber) &&
        (selector.identifier == null || selector.identifier === m.identifier) &&
        (selector.title == null || selector.title === m.title)) selected.push(j)
  }
  if (!result.axTrusted) return finish("ax-permission-denied")
  if (app.terminated) return finish("target-process-changed")
  if (req.action === "list") return finish()
  if (selected.length !== 1) return finish("window-ambiguous")
  result.selected = selected[0]
  var visited = 0
  function visit(el, index, depth) {
    visited++
    var role = scalar(el,"AXRole"), subrole = scalar(el,"AXSubrole")
    if (secure(el,role,subrole)) return null
    var n = metadata(el)
    n.role = role
    n.subrole = subrole
    n.siblingIndex = index
    n.description = scalar(el,"AXDescription")
    n.help = scalar(el,"AXHelp")
    n.enabled = scalar(el,"AXEnabled")
    n.focused = scalar(el,"AXFocused")
    n.visible = scalar(el,"AXVisible")
    n.overlay = /Sheet|Popover|Dialog/.test((role || "") + (subrole || "")) ? true : scalar(el,"AXModal")
    scrollInfo(el,n)
    n.children = []
    var kids = attr(el, "AXChildren")
    if (kids) {
      for (var k = 0; k < Number(kids.count); k++) {
        if (depth >= req.maxDepth || visited >= req.maxNodes) {result.truncated = true; break}
        var child = visit(kids.objectAtIndex(k), k, depth + 1)
        if (child) n.children.push(child)
      }
    }
    return n
  }
  if (req.action === "tree") {
    result.root = visit(wins.objectAtIndex(result.selected),result.selected,0)
    if (!result.root) return finish("secure-field")
  }
  if (!result.axTrusted) return finish("ax-permission-denied")
  if (app.terminated) return finish("target-process-changed")
  return finish()
}`;

type Raw = Record<string, unknown>;
function text(value: unknown) { return typeof value === "string" ? value.slice(0, 512) : null; }
function flag(value: unknown) { return typeof value === "boolean" ? value : null; }
function pair(value: unknown) {
  if (typeof value !== "string" || value.length !== 24) return null;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 16) return null;
  const a = bytes.readDoubleLE(), b = bytes.readDoubleLE(8);
  return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
}
function geometry(raw: Raw) {
  const p = pair(raw.position), s = pair(raw.size);
  return { identifier: text(raw.identifier), title: text(raw.title), position: p && { x: p[0], y: p[1] },
    size: s && s[0] > 0 && s[1] > 0 ? { width: s[0], height: s[1] } : null };
}

function scrollMetadata(raw: Raw, role: string | null) {
  if (!role || !["AXScrollArea", "AXList", "AXTable", "AXOutline", "AXWebArea", "AXBrowser", "AXGrid"].includes(role))
    return {};
  const hasVerticalScrollBar = flag(raw.hasVerticalScrollBar);
  const hasHorizontalScrollBar = flag(raw.hasHorizontalScrollBar);
  const hasBar = hasVerticalScrollBar === true || hasHorizontalScrollBar === true;
  const position = raw.scrollPosition, count = raw.visibleItemCount;
  return {
    scrollable: hasBar || flag(raw.scrollable), hasVerticalScrollBar, hasHorizontalScrollBar,
    scrollPosition: hasBar && typeof position === "number" && position >= 0 && position <= 1 ? position : null,
    visibleItemCount: typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null,
  };
}

function projectWindows(raw: Raw[], bundleId: string, pid: number, launchTime: number): AxWindow[] {
  const windows = raw.map((w, index) => ({
    ...geometry(w), index,
    windowNumber: typeof w.windowNumber === "number" && Number.isSafeInteger(w.windowNumber) && w.windowNumber > 0
      ? w.windowNumber : null,
  }));
  return windows.map(w => {
    // A window index is mutable. Prefer the OS number, then a unique AX identifier or title.
    const key = (["windowNumber", "identifier", "title"] as const).find(k =>
      w[k] && windows.filter(other => other[k] === w[k]).length === 1);
    const windowIdentity = key ? createHash("sha256")
      .update(JSON.stringify([bundleId, pid, launchMilliseconds(launchTime), key, w[key]])).digest("hex") : null;
    return { ...w, windowIdentity };
  });
}

function bounded(value: number | undefined, limit: number, minimum = 1) {
  return value !== undefined && Number.isInteger(value) && value >= minimum ? Math.min(limit, value) : limit;
}

type Action = "list" | "validate" | "tree";
export class MacAccessibilityReader {
  private deps: AxReaderDependencies;

  constructor(deps: AxReaderDependencies = {}) { this.deps = deps; }

  checkAccessibilityTrusted() { return checkAccessibilityTrusted(this.deps); }
  listWindows(target: AxTarget) { return this.read(target, "list"); }
  validateTarget(target: AxTarget) { return this.read(target, "validate"); }
  readTree(target: AxTarget) { return this.read(target, "tree"); }

  private async read(target: AxTarget, action: Action): Promise<AxReadResult> {
    const result: AxReadResult = { axTrusted: null, readerAxTrusted: null, targetValidated: false, semanticTreeAvailable: false,
      semanticDiscoveryAvailable: false, windowIdentity: null,
      freefallElementTableAvailable: false, failureReason: null, bundleId: target.bundleId, pid: null,
      launchTime: null, windows: [], tree: null };
    function fail(failureReason: AxFailure) { return { ...result, failureReason }; }
    if ((this.deps.platform ?? process.platform) !== "darwin") return fail("non-macos");
    if (!/^[a-zA-Z0-9.-]{1,255}$/.test(target.bundleId) ||
        (target.pid !== undefined && (!Number.isSafeInteger(target.pid) || target.pid < 1))) return fail("reader-error");
    const window = target.window;
    if ((target.launchTime !== undefined && (!Number.isFinite(target.launchTime) || target.launchTime <= 0)) ||
        (target.windowIdentity !== undefined && !/^[a-f0-9]{64}$/.test(target.windowIdentity)) ||
        (window?.windowNumber !== undefined && (!Number.isSafeInteger(window.windowNumber) || window.windowNumber <= 0)) ||
        (window?.index !== undefined && (!Number.isInteger(window.index) || window.index < 0)) ||
        [window?.identifier, window?.title].some(v => v !== undefined && (typeof v !== "string" || !v || v.length > 512)))
      return fail("reader-error");
    if (action !== "list" && target.windowIdentity && !window) {
      const listing = await this.listWindows(target);
      if (listing.failureReason) return listing;
      const selected = listing.windows.find(w => w.windowIdentity === target.windowIdentity);
      if (!selected || !listing.pid || !listing.launchTime) return fail("window-ambiguous");
      return this.read({ ...target, pid: listing.pid, launchTime: listing.launchTime,
        window: { index: selected.index } }, action);
    }
    result.readerAxTrusted = await this.checkAccessibilityTrusted();
    if (result.readerAxTrusted === false) {
      result.axTrusted = false;
      return fail("ax-permission-denied");
    }
    const maxDepth = bounded(this.deps.maxDepth, 10, 0);
    const maxNodes = bounded(this.deps.maxNodes, 400);
    const options: ExecutionOptions = { encoding: "utf8", timeout: bounded(this.deps.timeoutMs, 2500),
      maxBuffer: bounded(this.deps.maxBytes, 256 * 1024) };
    try {
      const request = JSON.stringify({
        target: { bundleId: target.bundleId, pid: target.pid,
          launchTimeMs: target.launchTime === undefined ? undefined : launchMilliseconds(target.launchTime),
          window: window && { index: window.index, identifier: window.identifier, title: window.title,
            windowNumber: window.windowNumber } },
        action, maxDepth, maxNodes,
      });
      const { stdout } = await (this.deps.execFile ?? exec)("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, request], options);
      if (Buffer.byteLength(stdout) > options.maxBuffer) return fail("reader-error");
      const data = JSON.parse(stdout);
      result.axTrusted = flag(data.axTrusted);
      if (result.axTrusted === false) return fail("ax-permission-denied");
      if (!result.axTrusted) return fail("reader-error");
      if (data.failureReason) {
        const known = ["target-not-running", "target-process-changed", "window-ambiguous", "secure-field"];
        return fail(known.includes(data.failureReason) ? data.failureReason : "reader-error");
      }
      if (!Number.isSafeInteger(data.pid) || data.pid < 1 || target.bundleId !== data.bundleId ||
          !Number.isFinite(data.launchTime) || data.launchTime <= 0 ||
          (target.pid !== undefined && target.pid !== data.pid) ||
          (target.launchTime !== undefined && launchMilliseconds(target.launchTime) !== launchMilliseconds(data.launchTime))) return fail("target-process-changed");
      result.pid = data.pid;
      result.launchTime = launchMilliseconds(data.launchTime) / 1000;
      if (!Array.isArray(data.windows) || data.windows.length > 64) return fail("window-ambiguous");
      result.windows = projectWindows(data.windows, target.bundleId, data.pid, data.launchTime);
      if (action === "list") {
        if (target.windowIdentity && !result.windows.some(w => w.windowIdentity === target.windowIdentity))
          return fail("window-ambiguous");
        return result;
      }
      const selector = target.window;
      const matches = result.windows.filter(w =>
        (selector?.index === undefined || w.index === selector.index) &&
        (selector?.windowNumber === undefined || w.windowNumber === selector.windowNumber) &&
        (target.windowIdentity === undefined || w.windowIdentity === target.windowIdentity) &&
        (selector?.identifier === undefined || w.identifier === selector.identifier) &&
        (selector?.title === undefined || w.title === selector.title));
      if (matches.length !== 1 || matches[0].index !== data.selected ||
          (result.windows.length > 1 && !matches[0].windowIdentity)) return fail("window-ambiguous");
      result.windowIdentity = matches[0].windowIdentity;
      result.targetValidated = true;
      if (action === "validate") return result;
      if (!data.root) return fail("reader-error");
      const nodes: AxControl[] = [];
      let truncated = data.truncated === true;
      const visit = (raw: Raw, ancestors: AxControl["ancestorRoles"], index: number) => {
        if (nodes.length >= maxNodes || ancestors.length > maxDepth) { truncated = true; return; }
        const role = text(raw.role), subrole = text(raw.subrole);
        if (/Secure|Password|Protected|Sensitive/i.test([role, subrole].join(" ")) ||
            raw.secure || raw.protectedContent || raw.isPasswordField || raw.protected || raw.sensitive) return;
        nodes.push({ ...geometry(raw), ...scrollMetadata(raw, role), role, subrole,
          description: text(raw.description), help: text(raw.help),
          enabled: flag(raw.enabled), focused: flag(raw.focused), visible: flag(raw.visible), overlay: flag(raw.overlay),
          ancestorRoles: ancestors, siblingIndex: typeof raw.siblingIndex === "number" ? raw.siblingIndex : index });
        if (Array.isArray(raw.children)) raw.children.forEach((child, i) => visit(child, [...ancestors, role], i));
      };
      visit(data.root, [], matches[0].index);
      if (!nodes.length) return fail("secure-field");
      const tree = { bundleId: result.bundleId, pid: data.pid as number, launchTime: result.launchTime,
        window: matches[0], nodes, truncated };
      result.tree = { ...tree, treeVersion: createHash("sha256").update(JSON.stringify(tree)).digest("hex") };
      result.semanticTreeAvailable = true;
      result.semanticDiscoveryAvailable = result.readerAxTrusted === true && !truncated;
      return result;
    } catch (error) {
      const e = error as NodeJS.ErrnoException & { killed?: boolean };
      return fail(e?.code === "ETIMEDOUT" || (e?.killed && !e.code) ? "reader-timeout" : "reader-error");
    }
  }
}

export function comparePageTrees(before: AxTree, after: AxTree) {
  return { changed: before.treeVersion !== after.treeVersion, beforeVersion: before.treeVersion, afterVersion: after.treeVersion };
}

export interface SemanticLocator {
  identifier?: string;
  axIdentifier?: string;
  role?: string;
  scrollable?: boolean;
  title?: string;
  label?: string;
  ancestorPath?: readonly string[];
  /** Sibling index or normalized control center relative to the selected window. */
  relativePosition?: number | { x: number; y: number; tolerance?: number };
}

export type SemanticMatch = { status: "matched"; control: AxControl } | { status: "ambiguous" | "not-found" | "incomplete" };
export function findSemanticControl(tree: AxTree, locator: SemanticLocator): SemanticMatch {
  if (tree.truncated) return { status: "incomplete" };
  const predicates: ((n: AxControl) => boolean)[] = [];
  const identifier = locator.identifier ?? locator.axIdentifier;
  if (identifier && locator.axIdentifier && identifier !== locator.axIdentifier) return { status: "not-found" };
  if (identifier) predicates.push(n => n.identifier === identifier);
  const label = locator.title || locator.label;
  if (locator.role && label) predicates.push(n => n.role === locator.role && (n.title === label || n.description === label));
  const path = locator.ancestorPath, pos = locator.relativePosition;
  if (path?.length && pos !== undefined) predicates.push(n => {
    if (locator.role && n.role !== locator.role) return false;
    if (n.ancestorRoles.length !== path.length || !path.every((role, i) => role === n.ancestorRoles[i])) return false;
    if (typeof pos === "number") return n.siblingIndex === pos;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || pos.x < 0 || pos.x > 1 || pos.y < 0 || pos.y > 1 ||
        !Number.isFinite(pos.tolerance ?? 0.02) || (pos.tolerance ?? 0.02) < 0) return false;
    const w = tree.window;
    if (!w.position || !w.size || !n.position || !n.size) return false;
    const x = (n.position.x + n.size.width / 2 - w.position.x) / w.size.width;
    const y = (n.position.y + n.size.height / 2 - w.position.y) / w.size.height;
    return Math.hypot(x - pos.x, y - pos.y) <= (pos.tolerance ?? 0.02);
  });
  if (!predicates.length && locator.role && locator.scrollable !== undefined)
    predicates.push(n => n.role === locator.role);
  for (const predicate of predicates) {
    const matches = tree.nodes.filter(n => predicate(n) && (!locator.role || n.role === locator.role) &&
      (locator.scrollable === undefined || n.scrollable === locator.scrollable) &&
      !/Secure|Password|Protected|Sensitive/i.test([n.role, n.subrole].join(" ")));
    if (matches.length > 1) return { status: "ambiguous" };
    if (matches.length === 1) return { status: "matched", control: matches[0] };
  }
  return { status: "not-found" };
}
