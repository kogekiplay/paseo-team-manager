import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

export interface AxTarget {
  bundleId: string;
  pid?: number;
  launchTime?: number;
  window?: { index?: number; identifier?: string; title?: string };
}

export interface AxWindow {
  index: number;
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
  targetValidated: boolean;
  semanticTreeAvailable: boolean;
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
  execFile?: (file: string, args: string[], options: ExecutionOptions) => Promise<{ stdout: string }>;
  timeoutMs?: number;
  maxDepth?: number;
  maxNodes?: number;
  maxBytes?: number;
}

const exec = promisify(execFile);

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
  result.launchTime = Number(app.launchDate.timeIntervalSince1970)
  if (result.bundleId !== t.bundleId || (t.launchTime && t.launchTime !== result.launchTime))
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
    if (!obj) return null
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
    return /Secure|Password|Protected/i.test((role || "") + " " + (subrole || "")) ||
      scalar(el,"AXProtectedContent") === true || scalar(el,"AXSecure") === true ||
      scalar(el,"AXIsPasswordField") === true || scalar(el,"AXProtected") === true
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
    m.index = j
    result.windows.push(m)
    if ((selector.index == null || selector.index === j) &&
        (selector.identifier == null || selector.identifier === m.identifier) &&
        (selector.title == null || selector.title === m.title)) selected.push(j)
  }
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

function bounded(value: number | undefined, limit: number, minimum = 1) {
  return value !== undefined && Number.isInteger(value) && value >= minimum ? Math.min(limit, value) : limit;
}

type Action = "list" | "validate" | "tree";
export class MacAccessibilityReader {
  private deps: AxReaderDependencies;

  constructor(deps: AxReaderDependencies = {}) { this.deps = deps; }

  listWindows(target: AxTarget) { return this.read(target, "list"); }
  validateTarget(target: AxTarget) { return this.read(target, "validate"); }
  readTree(target: AxTarget) { return this.read(target, "tree"); }

  private async read(target: AxTarget, action: Action): Promise<AxReadResult> {
    const result: AxReadResult = { axTrusted: null, targetValidated: false, semanticTreeAvailable: false,
      freefallElementTableAvailable: false, failureReason: null, bundleId: target.bundleId, pid: null,
      launchTime: null, windows: [], tree: null };
    function fail(failureReason: AxFailure) { return { ...result, failureReason }; }
    if ((this.deps.platform ?? process.platform) !== "darwin") return fail("non-macos");
    if (!/^[a-zA-Z0-9.-]{1,255}$/.test(target.bundleId) ||
        (target.pid !== undefined && (!Number.isSafeInteger(target.pid) || target.pid < 1))) return fail("reader-error");
    const window = target.window;
    if ((target.launchTime !== undefined && (!Number.isFinite(target.launchTime) || target.launchTime <= 0)) ||
        (window?.index !== undefined && (!Number.isInteger(window.index) || window.index < 0)) ||
        [window?.identifier, window?.title].some(v => v !== undefined && (typeof v !== "string" || !v || v.length > 512)))
      return fail("reader-error");
    const maxDepth = bounded(this.deps.maxDepth, 10, 0);
    const maxNodes = bounded(this.deps.maxNodes, 400);
    const options: ExecutionOptions = { encoding: "utf8", timeout: bounded(this.deps.timeoutMs, 2500),
      maxBuffer: bounded(this.deps.maxBytes, 256 * 1024) };
    try {
      const request = JSON.stringify({
        target: { bundleId: target.bundleId, pid: target.pid, launchTime: target.launchTime,
          window: window && { index: window.index, identifier: window.identifier, title: window.title } },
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
          (target.pid !== undefined && target.pid !== data.pid) ||
          (target.launchTime !== undefined && target.launchTime !== data.launchTime)) return fail("target-process-changed");
      result.pid = data.pid;
      result.launchTime = Number.isFinite(data.launchTime) ? data.launchTime : null;
      if (!Array.isArray(data.windows) || data.windows.length > 64) return fail("window-ambiguous");
      result.windows = data.windows.map((w: Raw, index: number) => ({ ...geometry(w), index }));
      if (action === "list") return result;
      const selector = target.window;
      const matches = result.windows.filter(w =>
        (selector?.index === undefined || w.index === selector.index) &&
        (selector?.identifier === undefined || w.identifier === selector.identifier) &&
        (selector?.title === undefined || w.title === selector.title));
      if (matches.length !== 1 || matches[0].index !== data.selected) return fail("window-ambiguous");
      result.targetValidated = true;
      if (action === "validate") return result;
      if (!data.root) return fail("reader-error");
      const nodes: AxControl[] = [];
      let truncated = data.truncated === true;
      const visit = (raw: Raw, ancestors: AxControl["ancestorRoles"], index: number) => {
        if (nodes.length >= maxNodes || ancestors.length > maxDepth) { truncated = true; return; }
        const role = text(raw.role), subrole = text(raw.subrole);
        if (/Secure|Password|Protected/i.test([role, subrole].join(" ")) || raw.secure || raw.protectedContent) return;
        nodes.push({ ...geometry(raw), role, subrole, description: text(raw.description), help: text(raw.help),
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
  role?: string;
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
  if (locator.identifier) predicates.push(n => n.identifier === locator.identifier);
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
  for (const predicate of predicates) {
    const matches = tree.nodes.filter(predicate);
    if (matches.length > 1) return { status: "ambiguous" };
    if (matches.length === 1) return { status: "matched", control: matches[0] };
  }
  return { status: "not-found" };
}
