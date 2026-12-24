import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  MacAccessibilityReader, checkAccessibilityTrusted, comparePageTrees, findSemanticControl, formatProcessIdentity,
  type AxReaderDependencies,
} from "../macos-ax-reader.ts";

const target = { bundleId: "org.fixture" };
function pair(a: number, b: number) {
  const bytes = Buffer.alloc(16);
  bytes.writeDoubleLE(a);
  bytes.writeDoubleLE(b, 8);
  return bytes.toString("base64");
}
const windowInfo = { position: pair(-50, 20), size: pair(200, 100), title: "Main", identifier: "main" };
const child = { role: "AXButton", title: "Save", position: pair(30, 60), size: pair(40, 20), enabled: true };
const success = { ...target, pid: 123, launchTime: 45, axTrusted: true, selected: 0, windows: [windowInfo],
  root: { ...windowInfo, role: "AXWindow", children: [{ ...child, identifier: "save" }, child] } };
function reader(data: unknown = success, options: AxReaderDependencies = {}) {
  return new MacAccessibilityReader({ platform: "darwin", checkTrust: () => true,
    execFile: async () => ({ stdout: JSON.stringify(data) }), ...options });
}

test("the fixed native script prunes protected controls before reading metadata or descendants", async () => {
  const reads: string[] = [];
  const list = (items: unknown[]) => ({ count: items.length, objectAtIndex: (n: number) => items[n] });
  const win = { AXRole: "AXWindow", AXChildren: list([
    { AXRole: "AXTextField", AXSubrole: "AXSecureTextField", sensitive: true },
    { AXRole: "AXGroup", AXProtectedContent: true, sensitive: true },
    { AXRole: "AXTextField", AXTitle: "Label", AXValue: "private" },
    { AXRole: "AXScrollArea", AXVerticalScrollBar: { AXRole: "AXScrollBar", AXValue: 0 },
      AXVisibleRows: list([{ AXValue: "private" }]) },
    { AXRole: "AXTable", AXHorizontalScrollBar: { AXRole: "AXTextField", AXValue: "private", sensitive: true } },
    { AXRole: "AXList", AXVerticalScrollBar: { AXRole: "AXScrollBar", AXSecure: true, sensitive: true } },
  ]) };
  const identity = (a: unknown) => a;
  const app = { processIdentifier: 123, bundleIdentifier: target.bundleId, launchDate: { timeIntervalSince1970: 45 } };
  const $ = Object.assign(identity, {
    AXIsProcessTrusted: () => true, NSRunningApplication: { runningApplicationsWithBundleIdentifier: () => list([app]) },
    AXUIElementCreateApplication: () => ({ AXWindows: list([win]) }),
    AXUIElementCopyAttributeValue(el: Record<string, unknown>, key: string, ref: unknown[]) {
      reads.push((el.sensitive ? "secure:" : el.AXRole === "AXScrollBar" ? "bar:" : "") + key);
      if (!(key in el)) return -25205;
      ref[0] = el[key];
      return 0;
    },
  });
  const result = await reader(null, { execFile: async (file, args, options) => {
    assert.equal(file, "/usr/bin/osascript");
    assert.deepEqual(args.slice(0, 3), ["-l", "JavaScript", "-e"]);
    assert.equal(options.timeout, 2500);
    assert.equal(options.maxBuffer, 262144);
    assert.doesNotMatch(args[3], /org\.fixture|System Events|PerformAction|SetAttribute|bindFunction|activate/i);
    const run = runInNewContext(args[3] + "\nrun", {
      $, ObjC: { import: () => {}, unwrap: identity, castRefToObject: identity }, Ref: () => [],
    });
    const stdout = run([args[4]]);
    Object.assign(app, { launchDate: null });
    assert.equal(JSON.parse(run([args[4]])).failureReason, "window-ambiguous");
    return { stdout };
  } }).readTree(target);
  assert.equal(result.failureReason, null);
  assert.deepEqual(result.tree?.nodes.map(n => n.role), ["AXWindow", "AXTextField", "AXScrollArea", "AXTable", "AXList"]);
  assert.partialDeepStrictEqual(result.tree?.nodes[2], { scrollable: true, hasVerticalScrollBar: true,
    hasHorizontalScrollBar: false, scrollPosition: 0, visibleItemCount: 1 });
  assert.equal(result.tree?.nodes[3].scrollPosition, null);
  assert.equal(result.tree?.nodes[3].hasHorizontalScrollBar, false);
  assert.equal(result.tree?.nodes[4].scrollPosition, null);
  assert.equal(result.tree?.nodes[4].hasVerticalScrollBar, false);
  assert.ok(reads.includes("secure:AXProtectedContent"));
  assert.ok(!reads.some(key => /secure:AX(Title|Children|Description)/.test(key)));
  assert.deepEqual(reads.filter(key => key.endsWith("AXValue")), ["bar:AXValue"]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(result.freefallElementTableAvailable, false);
});

test("process and window identities compare native fractions and capture milliseconds at one precision", async () => {
  const seconds = 1_786_123_456.1234;
  const milliseconds = 1_786_123_456_123;
  assert.equal(formatProcessIdentity(123, seconds), "123:1786123456123");
  assert.equal(formatProcessIdentity(123, milliseconds), formatProcessIdentity(123, seconds));
  const listing = await reader({ ...success, launchTime: seconds }).listWindows(target);
  const read = await reader({ ...success, launchTime: seconds + 0.0001 })
    .readTree({ ...target, launchTime: milliseconds });
  assert.equal(read.targetValidated, true);
  assert.equal(read.windowIdentity, listing.windows[0].windowIdentity);
  assert.equal((await reader({ ...success, launchTime: seconds })
    .readTree({ ...target, launchTime: milliseconds + 1 })).failureReason, "target-process-changed");
});

test("native target listing, process identity and selected-window uniqueness are checked", async () => {
  const multi = { ...success, windows: [windowInfo, { ...windowInfo, identifier: "secondary" }] };
  const r = reader(multi);
  const listing = await r.listWindows(target);
  assert.equal(listing.windows.length, 2);
  assert.equal(listing.targetValidated, false);
  assert.equal((await r.validateTarget(target)).failureReason, "window-ambiguous");
  assert.equal((await r.validateTarget({ ...target, window: { title: "Main" } })).failureReason, "window-ambiguous");
  const bound = await r.validateTarget({ ...target, window: { identifier: "main" } });
  assert.equal(bound.targetValidated, true);
  assert.equal(bound.semanticTreeAvailable, false);
  for (const changed of [{ pid: 124 }, { launchTime: 46 }, { bundleId: "org.other" }]) {
    assert.equal((await r.readTree({ ...target, ...changed })).failureReason, "target-process-changed");
  }
});

test("deterministic versions, safe field projection, geometry, null attributes and semantic priority", async () => {
  const first = (await reader().readTree(target)).tree!;
  const second = (await reader().readTree(target)).tree!;
  assert.equal(comparePageTrees(first, second).changed, false);
  assert.equal(first.nodes[0].enabled, null);
  assert.equal(first.nodes[0].visible, null);
  assert.equal(first.nodes[0].overlay, null);
  assert.deepEqual(first.window.position, { x: -50, y: 20 });
  assert.deepEqual(first.nodes[1].size, { width: 40, height: 20 });
  assert.equal(findSemanticControl(first, { identifier: "save", role: "AXButton", title: "Save" }).status, "matched");
  assert.equal(findSemanticControl(first, { role: "AXButton", label: "Save" }).status, "ambiguous");
  assert.equal(findSemanticControl(first, { ancestorPath: ["AXWindow"], relativePosition: 1 }).status, "matched");
  assert.equal(findSemanticControl(first, { identifier: "other" }).status, "not-found");
  const after = (await reader({ ...success, root: { ...success.root, children: [
    { ...child, value: "private" }, { role: "AXSecureTextField", title: "private", children: [{ title: "private" }] },
  ] } }).readTree(target)).tree!;
  assert.equal(comparePageTrees(first, after).changed, true);
  assert.doesNotMatch(JSON.stringify(after), /private/);
  assert.equal(findSemanticControl(after, { identifier: "gone", role: "AXButton", title: "Save" }).status, "matched");
  assert.equal(findSemanticControl(after, { ancestorPath: ["AXWindow"], relativePosition: { x: 0.5, y: 0.5 } }).status, "matched");
});

test("incomplete trees cannot certify unique matches, secure roots are rejected", async () => {
  for (const limits of [{ maxNodes: 1 }, { maxDepth: 0 }]) {
    const tree = (await reader(success, limits).readTree(target)).tree!;
    assert.equal(tree.nodes.length, 1);
    assert.equal(tree.truncated, true);
    assert.equal(findSemanticControl(tree, { identifier: "main" }).status, "incomplete");
  }
  const secure = await reader({ ...success, root: { role: "AXTextField", subrole: "AXSecureTextField" } }).readTree(target);
  assert.equal(secure.failureReason, "secure-field");
  assert.equal(secure.tree, null);
});

test("denied permission, absent target, unsupported platform, malformed data and process errors", async () => {
  assert.equal((await reader({ axTrusted: false }).readTree(target)).failureReason, "ax-permission-denied");
  assert.equal((await reader({ axTrusted: true, failureReason: "target-not-running" }).readTree(target)).failureReason, "target-not-running");
  assert.equal((await reader(null, { platform: "linux" }).readTree(target)).failureReason, "non-macos");
  assert.equal((await reader(success, { maxBytes: 10 }).readTree(target)).failureReason, "reader-error");
  assert.equal((await reader(null, { execFile: async () => ({ stdout: "{" }) }).readTree(target)).failureReason, "reader-error");
  for (const [error, reason] of [[{ killed: true }, "reader-timeout"], [{ code: "ETIMEDOUT" }, "reader-timeout"],
    [{ code: 1 }, "reader-error"]] as const) {
    const result = await reader(null, { execFile: async () => { throw error; } }).readTree(target);
    assert.equal(result.failureReason, reason);
    assert.equal(result.semanticTreeAvailable, false);
  }
});

test("host trust is probed without touching targets and semantic discovery requires both grants", async () => {
  let calls = 0;
  const denied = reader(success, { checkTrust: async () => false, execFile: async () => {
    calls++;
    throw new Error();
  } });
  assert.equal(await denied.checkAccessibilityTrusted(), false);
  assert.equal((await denied.readTree(target)).failureReason, "ax-permission-denied");
  assert.equal(await checkAccessibilityTrusted({ platform: "linux", checkTrust: () => { calls++; return true; } }), null);
  assert.equal(calls, 0);
  assert.equal((await reader().readTree(target)).semanticDiscoveryAvailable, true);
  for (const r of [reader(success, { checkTrust: () => { throw new Error(); } }), reader(success, { maxNodes: 1 }),
    reader({ axTrusted: false }), reader({ axTrusted: true, failureReason: "target-not-running" })]) {
    const result = await r.readTree(target);
    assert.equal(result.semanticDiscoveryAvailable, false);
    assert.equal(result.freefallElementTableAvailable, false);
  }
});

test("bind an independently listed window to the same process instance and reject duplicate or recycled IDs", async () => {
  const windows = [{ ...windowInfo, windowNumber: 9 }, { ...windowInfo, windowNumber: 10 }];
  const r = reader({ ...success, windows, selected: 1 });
  const listing = await r.listWindows(target);
  const windowIdentity = listing.windows[1].windowIdentity!;
  assert.match(windowIdentity, /^[a-f0-9]{64}$/);
  assert.notEqual(windowIdentity, listing.windows[0].windowIdentity);
  const bound = { ...target, windowIdentity, launchTime: 45, pid: 123 };
  assert.equal((await r.validateTarget(bound)).targetValidated, true);
  assert.equal((await r.readTree({ ...bound, window: { windowNumber: 10 } })).windowIdentity, windowIdentity);
  assert.equal((await reader({ ...success, launchTime: 46 }).listWindows(bound)).failureReason, "target-process-changed");
  assert.equal((await reader({ ...success, launchTime: null }).validateTarget(target)).failureReason, "target-process-changed");
  assert.equal((await reader(success).readTree(bound)).failureReason, "window-ambiguous");
  assert.equal((await reader({ ...success, windows: [windowInfo, windowInfo] })
    .validateTarget({ ...target, window: { index: 0 } })).failureReason, "window-ambiguous");
});

test("semantic scroll metadata accepts normalized numeric positions and bounded item counts only", async () => {
  const container = { role: "AXScrollArea", identifier: "content", hasVerticalScrollBar: true,
    hasHorizontalScrollBar: false, visibleItemCount: 5, scrollPosition: 0.75 };
  const result = await reader({ ...success, root: { role: "AXWindow", children: [
    container, { ...container, role: "AXButton", identifier: "other" },
    { ...container, protectedContent: true, title: "private" },
    ...["private", -1, 1.1].map(scrollPosition => ({ ...container, identifier: null, scrollPosition, visibleItemCount: -1 })),
  ] } }).readTree(target);
  const tree = result.tree!;
  const match = findSemanticControl(tree, { axIdentifier: "content", role: "AXScrollArea", scrollable: true });
  assert.equal(match.status, "matched");
  assert.equal(match.control.scrollPosition, 0.75);
  assert.equal(match.control.visibleItemCount, 5);
  assert.equal(tree.nodes[2].scrollPosition, undefined);
  assert.ok(tree.nodes.slice(3).every(n => n.scrollPosition === null && n.visibleItemCount === null));
  assert.equal(findSemanticControl(tree, { identifier: "content", role: "AXButton" }).status, "not-found");
  assert.equal(findSemanticControl(tree, { role: "AXScrollArea", scrollable: true }).status, "ambiguous");
  assert.doesNotMatch(JSON.stringify(result), /private/);
});
