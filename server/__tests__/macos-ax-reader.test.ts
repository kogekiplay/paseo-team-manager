import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  MacAccessibilityReader, comparePageTrees, findSemanticControl, type AxReaderDependencies,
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
  return new MacAccessibilityReader({ platform: "darwin", execFile: async () => ({ stdout: JSON.stringify(data) }), ...options });
}

test("the fixed native script prunes protected controls before reading metadata or descendants", async () => {
  const reads: string[] = [];
  const list = (items: unknown[]) => ({ count: items.length, objectAtIndex: (n: number) => items[n] });
  const win = { AXRole: "AXWindow", AXChildren: list([
    { AXRole: "AXTextField", AXSubrole: "AXSecureTextField", sensitive: true },
    { AXRole: "AXGroup", AXProtectedContent: true, sensitive: true },
    { AXRole: "AXTextField", AXTitle: "Label", AXValue: "private" },
  ]) };
  const identity = (a: unknown) => a;
  const app = { processIdentifier: 123, bundleIdentifier: target.bundleId, launchDate: { timeIntervalSince1970: 45 } };
  const $ = Object.assign(identity, {
    AXIsProcessTrusted: () => true, NSRunningApplication: { runningApplicationsWithBundleIdentifier: () => list([app]) },
    AXUIElementCreateApplication: () => ({ AXWindows: list([win]) }),
    AXUIElementCopyAttributeValue(el: Record<string, unknown>, key: string, ref: unknown[]) {
      reads.push((el.sensitive ? "secure:" : "") + key);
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
    assert.doesNotMatch(args[3], /org\.fixture|System Events|PerformAction|SetAttribute|bindFunction/);
    const run = runInNewContext(args[3] + "\nrun", {
      $, ObjC: { import: () => {}, unwrap: identity, castRefToObject: identity }, Ref: () => [],
    });
    return { stdout: run([args[4]]) };
  } }).readTree(target);
  assert.equal(result.failureReason, null);
  assert.deepEqual(result.tree?.nodes.map(n => n.role), ["AXWindow", "AXTextField"]);
  assert.ok(reads.includes("secure:AXProtectedContent"));
  assert.ok(!reads.some(key => /secure:AX(Title|Children|Description)|AXValue/.test(key)));
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(result.freefallElementTableAvailable, false);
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
