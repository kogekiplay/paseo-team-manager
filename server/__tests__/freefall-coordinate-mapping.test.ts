import test from "node:test";
import assert from "node:assert/strict";
import {
  computePrivateCaptureRegion, quartzPointToJpegPixel, jpegPixelToQuartzPoint,
  resolveSafeJpegTarget, compileSafeActBatch, isTrustedCaptureGeometry,
  type MappableControl, type MappingContext, type SafeActStep,
} from "../freefall-coordinate-mapping.ts";

const region = { x: -1000, y: 50, widthPt: 800, heightPt: 600 };
const size = { width: 1200, height: 900 };
const windowBounds = { x: -990, y: 60, width: 780, height: 580 };
const context: MappingContext = {
  windowValidated: true, isolationVerified: true, targetWindow: windowBounds,
  captureRegion: region, jpegSize: size, unobstructed: true,
};
const control: MappableControl = {
  position: { x: -620, y: 340 }, size: { width: 40, height: 20 }, role: "AXTextField",
  focused: true, enabled: true, visible: true, secure: false,
};

test("crop ignores tiny windows, rounds outward, clips and rejects less than 16 points", () => {
  assert.deepEqual(computePrivateCaptureRegion([
    { x: -1002, y: 105.8, width: 250, height: 90 },
    { x: -500, y: 502, width: 30.2, height: 200 },
    { x: -210, y: 50, width: 7.99, height: 150 },
  ], region), { x: -1000, y: 97, widthPt: 539, heightPt: 553 });
  assert.equal(computePrivateCaptureRegion([], region), null);
  assert.equal(computePrivateCaptureRegion([{ x: -207, y: 100, width: 20, height: 20 }], region), null);
  assert.deepEqual(computePrivateCaptureRegion([{ x: -990, y: 80, width: 8, height: 8 }], region),
    { x: -998, y: 72, widthPt: 24, heightPt: 24 });
  assert.equal(computePrivateCaptureRegion([windowBounds], region, NaN), null);
});

test("half-open regions, no Retina multiplier, pixel centers and Swift rounding on negative displays", () => {
  assert.deepEqual(quartzPointToJpegPixel({ x: -1000, y: 50 }, region, size), { x: 0, y: 0 });
  assert.deepEqual(quartzPointToJpegPixel({ x: -200.1, y: 649.9 }, region, size), { x: 1199, y: 899 });
  for (const p of [{ x: -200, y: 99 }, { x: -500, y: 650 }, { x: -500, y: 49 }, { x: NaN, y: 50 }])
    assert.equal(quartzPointToJpegPixel(p, region, size), null);
  assert.deepEqual(jpegPixelToQuartzPoint({ x: 0, y: 0 }, region, { width: 1600, height: 1200 }),
    { x: -999.8, y: 50.3 });
  assert.equal(jpegPixelToQuartzPoint({ x: -1, y: 0 }, region, size), null);
  assert.equal(jpegPixelToQuartzPoint({ x: 0, y: 900 }, region, size), null);
  for (let x = 0; x < 1200; x += 7) {
    const pixel = { x, y: x % 900 };
    const p = jpegPixelToQuartzPoint(pixel, region, size)!;
    assert.deepEqual(quartzPointToJpegPixel(p, region, size), pixel);
  }
});

test("all target safety conditions are affirmative, even after pixel quantization", () => {
  assert.deepEqual(resolveSafeJpegTarget(control, context), { ok: true, x: 600, y: 450, captureRegion: region });
  const cases: [Partial<MappableControl>, Partial<MappingContext>, string][] = [
    [{}, { isolationVerified: false }, "mapping-unverified"],
    [{}, { jpegSize: { width: 1.5, height: 100 } }, "mapping-unverified"],
    [{}, { captureRegion: null }, "mapping-unverified"],
    [{}, { windowValidated: false }, "window-ambiguous"],
    [{}, { targetWindow: null }, "window-ambiguous"],
    [{}, { unobstructed: null }, "obstruction-unknown"],
    [{ secure: true }, {}, "secure-field"], [{ secure: null }, {}, "secure-field"],
    [{ subrole: "AXSecureTextField" }, {}, "secure-field"],
    [{ enabled: null }, {}, "control-disabled"], [{ visible: null }, {}, "control-not-visible"],
    [{ position: null }, {}, "mapping-unverified"],
    [{ position: { x: -1019, y: 90 } }, {}, "out-of-bounds"],
    [{ position: { x: -800, y: 80 } }, { jpegSize: { width: 1, height: 1 } }, "out-of-bounds"],
  ];
  for (const [c, ctx, reason] of cases) {
    assert.deepEqual(resolveSafeJpegTarget({ ...control, ...c }, { ...context, ...ctx }), { ok: false, reason });
  }
});

test("compile only safe semantic operations with one escaped line per step", () => {
  const targets = new Map([["input", resolveSafeJpegTarget(control, context)]]);
  const commands = compileSafeActBatch([
    { kind: "click", target: "input" }, { kind: "double", target: "input" },
    { kind: "type", target: "input", text: 'a "b" \\ c' }, { kind: "press", key: "cmd+shift+t" },
    { kind: "scroll", target: "input", dx: -3, dy: 7 }, { kind: "wait", ms: 0 }, { kind: "wait", ms: 10000 },
  ], targets);
  assert.deepEqual(commands.split("\n"), ["click 600 450", "double 600 450", 'type "a \\"b\\" \\\\ c"',
    "press cmd+shift+t", "scroll 600 450 -3 7", "wait 0", "wait 10000"]);
  assert.doesNotThrow(() => compileSafeActBatch([{ kind: "type", target: "input", text: "🙂".repeat(2000) }], targets));
});

test("reject forged or unfocused input, raw lines, numbered targets, invalid keys, bounds and line separators", () => {
  const t = resolveSafeJpegTarget(control, context);
  const targets = new Map([["input", t], ["forged", { ...t }], ["password", resolveSafeJpegTarget({ ...control, secure: true }, context)],
    ["unfocused", resolveSafeJpegTarget({ ...control, focused: null }, context)]]);
  assert.throws(() => compileSafeActBatch([{ kind: "press", key: "tab" },
    { kind: "type", target: "input", text: "a" }], targets), /unsafe-input/);
  for (const step of [
    "click #2", { kind: "copy" }, { kind: "task" }, { kind: "open" }, { kind: "raw", command: "click 1 1" },
    { kind: "click", target: "#1" }, { kind: "click", target: "forged" }, { kind: "press", key: "#1" },
    { kind: "press", key: "enter\nopen app" }, { kind: "wait", ms: -1 }, { kind: "wait", ms: 10001 },
    { kind: "scroll", target: "input", dx: "0\nopen", dy: 0 }, { kind: "type", target: "password", text: "a" },
    { kind: "type", target: "unfocused", text: "a" },
    ...["", "x".repeat(2001), "a\nb", "a\rb", "a\u0085b", "a\u2028b", "a\u2029b"].map(text => ({ kind: "type", target: "input", text })),
  ]) assert.throws(() => compileSafeActBatch([step as SafeActStep], targets));
});

test("directional scrolling maps to signed deltas and remains bound to the verified area after quantization", () => {
  const targets = new Map([["list", resolveSafeJpegTarget(control, context)]]);
  const targetRegion = { x: -620, y: 340, width: 40, height: 20 };
  for (const [direction, delta] of [["up", "0 -240"], ["down", "0 240"], ["left", "-240 0"], ["right", "240 0"]] as const) {
    assert.equal(compileSafeActBatch([{ kind: "scroll", target: "list", targetRegion, direction, steps: 2 }], targets),
      "scroll 600 450 " + delta);
  }
  const step = { kind: "scroll", target: "list", direction: "down", steps: 20 } as const;
  assert.equal(compileSafeActBatch([step], targets), "scroll 600 450 0 2400");
  for (const invalid of [null, { ...targetRegion, x: Infinity }, { ...targetRegion, width: 0 },
    { ...targetRegion, y: 360 }, { ...targetRegion, height: 999 },
    { x: -600, y: 350, width: 0.1, height: 0.1 }]) {
    assert.throws(() => compileSafeActBatch([{ ...step, targetRegion: invalid } as SafeActStep], targets), /invalid-scroll-region/);
  }
  for (const invalid of [{ direction: "other" }, { dx: 0, dy: 1 },
    ...[0, 0.2, 21, NaN, Infinity, -1].map(steps => ({ steps }))]) {
    assert.throws(() => compileSafeActBatch([{ ...step, ...invalid } as SafeActStep], targets), /invalid-scroll/);
  }
  for (const dy of [0, 2401, -2401, NaN, 1.1]) {
    assert.throws(() => compileSafeActBatch([{ kind: "scroll", target: "list", dx: 0, dy }], targets), /invalid-scroll/);
  }
  assert.throws(() => compileSafeActBatch([step], new Map([["list", { ...targets.get("list")! }]])), /mapping-unverified/);
});

test("endsBatch, window transitions, switching keys and frame changes force new proofs before input", () => {
  const targets = new Map([["input", resolveSafeJpegTarget(control, context)]]);
  const input = { kind: "type", target: "input", text: "fixture" } as const;
  const click = { kind: "click", target: "input" } as const;
  for (const boundary of [{ ...click, endsBatch: true },
    ...(["launch", "switch", "popup", "navigation", "focus"] as const).map(windowChange => ({ ...click, windowChange })),
    { kind: "press" as const, key: "cmd+tab" }]) {
    assert.throws(() => compileSafeActBatch([boundary, input], targets), /batch-boundary/);
    assert.throws(() => compileSafeActBatch([boundary, { kind: "wait", ms: 20 }, click], targets), /batch-boundary/);
    assert.doesNotThrow(() => compileSafeActBatch([boundary], targets));
  }
  assert.throws(() => compileSafeActBatch([{ kind: "open" } as unknown as SafeActStep, input], targets));
  targets.set("moved", resolveSafeJpegTarget(control, { ...context, targetWindow: { ...windowBounds, x: -980 } }));
  assert.throws(() => compileSafeActBatch([click, { ...click, target: "moved" }], targets), /batch-boundary/);
});

test("require same-frame capture evidence when provenance is provided, preserving legacy geometry", () => {
  const binding = { sessionIdentity: "brain", windowIdentity: "main", displayIdentity: "display", frameSeq: 10 };
  const verified: MappingContext = { ...context, geometry: { source: "trusted-capture", ...binding } };
  assert.equal(isTrustedCaptureGeometry(context), false);
  assert.equal(isTrustedCaptureGeometry(verified, binding), true);
  assert.equal(isTrustedCaptureGeometry({ ...verified, jpegSize: null }), false);
  assert.equal(isTrustedCaptureGeometry(verified, { ...binding, windowIdentity: "other" }), false);
  assert.equal(isTrustedCaptureGeometry(verified, { ...binding, frameSeq: 11 }), false);
  for (const source of ["inferred", "unknown"] as const) {
    const unsafe = { ...context, geometry: { source } };
    assert.equal(isTrustedCaptureGeometry(unsafe), false);
    assert.deepEqual(resolveSafeJpegTarget(control, unsafe), { ok: false, reason: "mapping-unverified" });
  }
  const next: MappingContext = { ...verified, geometry: { source: "trusted-capture", ...binding, frameSeq: 11 } };
  const targets = new Map([["one", resolveSafeJpegTarget(control, verified)], ["two", resolveSafeJpegTarget(control, next)]]);
  assert.throws(() => compileSafeActBatch([{ kind: "click", target: "one" }, { kind: "click", target: "two" }], targets),
    /batch-boundary/);
});
