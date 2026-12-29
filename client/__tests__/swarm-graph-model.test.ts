import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { SwarmCoParticipationEdge } from "../../shared/contracts.ts";
import {
  buildSwarmGraphCoParticipationEdges,
  buildSwarmGraphModel,
  buildSwarmGraphParentEdges,
  buildSwarmGraphTopology,
  clipSegmentToRect,
  computeCenterRotatedSegment,
  computeSwarmEdgeGeometry,
  computeSwarmGraphColumns,
  computeSwarmGraphEdges,
  filterSwarmGraphEdgesByRelation,
  layoutSwarmGraph,
  placeSwarmEdgeBadges,
  rectsOverlap,
  resolveGraphFocus,
  resolveSwarmGraphDensityBudget,
  resolveSwarmGraphRelation,
  segmentIntersectsRect,
  selectVisibleSwarmEdges,
  SWARM_GRAPH_ARROW_CLEARANCE,
  SWARM_GRAPH_ARROW_HEAD_ANGLE_DEG,
  SWARM_GRAPH_ARROW_HEAD_LENGTH,
  SWARM_GRAPH_BADGE_CANDIDATE_T,
  SWARM_GRAPH_BIDIRECTIONAL_BADGE_T,
  SWARM_GRAPH_BIDIRECTIONAL_LANE_OFFSET,
  SWARM_GRAPH_DEFAULT_GAP_X,
  SWARM_GRAPH_DEFAULT_GAP_Y,
  SWARM_GRAPH_DEFAULT_NODE_HEIGHT,
  SWARM_GRAPH_DEFAULT_NODE_WIDTH,
  SWARM_GRAPH_DEFAULT_PADDING,
  SWARM_GRAPH_DEFAULT_ROOT_NODE_WIDTH,
  SWARM_GRAPH_MAX_COLUMNS,
  SWARM_GRAPH_MIN_COLUMNS,
  SWARM_GRAPH_RELATIONS,
  type SwarmGraphComputedEdge,
  type SwarmGraphEdgeInput,
  type SwarmGraphLayoutNode,
  type SwarmGraphNodeInput,
  type SwarmGraphPoint,
  type SwarmGraphRotatedSegment,
} from "../swarm-graph-model.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");

function assertApprox(actual: number, expected: number, eps = 1e-6, label = ""): void {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label ? `${label}: ` : ""}expected ${actual} to be within ${eps} of ${expected}`,
  );
}

/**
 * Simulates React Native's center-origin rotation (`transform: [{ rotate: angleDeg }]`)
 * on a View positioned at `(left, top, width, height)` and returns the world-space
 * coordinates of its two centerline endpoints.
 */
function reconstructRotatedEndpoints(
  seg: SwarmGraphRotatedSegment,
): readonly [SwarmGraphPoint, SwarmGraphPoint] {
  const cx = seg.left + seg.width / 2;
  const cy = seg.top + seg.height / 2;
  const rad = (seg.angleDeg * Math.PI) / 180;
  const half = seg.width / 2;
  const dx = Math.cos(rad) * half;
  const dy = Math.sin(rad) * half;
  return [
    { x: cx - dx, y: cy - dy },
    { x: cx + dx, y: cy + dy },
  ];
}

function makeRectNode(
  id: string,
  x: number,
  y: number,
  width = SWARM_GRAPH_DEFAULT_NODE_WIDTH,
  height = SWARM_GRAPH_DEFAULT_NODE_HEIGHT,
): SwarmGraphLayoutNode {
  return {
    id,
    agentId: id,
    taskId: null,
    roleId: "worker",
    roleKind: "worker",
    parentId: "root",
    resolvedParentId: "root",
    tier: "depth1",
    depth: 1,
    anomalyReason: null,
    title: id,
    status: "running",
    isRoot: false,
    isActive: true,
    isBlocked: false,
    badgeCount: 0,
    worktreeBranch: null,
    x,
    y,
    width,
    height,
    centerX: x + width / 2,
    centerY: y + height / 2,
    rowIndex: 1,
    columnIndex: 0,
    groupKey: "depth1",
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

describe("swarm-graph-model: purity, constants & responsive columns", () => {
  it("keeps client/swarm-graph-model.ts 100% pure TypeScript with zero React/DOM/SVG/Canvas/timer/random/Date.now usage", () => {
    const source = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-graph-model.ts"),
      "utf8",
    );
    const forbiddenPatterns = [
      /from\s+["']react["']/,
      /from\s+["']react-native["']/,
      /\bdocument\./,
      /\bwindow\./,
      /\bSVGElement\b/,
      /<svg\b/i,
      /\bHTMLCanvasElement\b/,
      /\bsetInterval\b/,
      /\bsetTimeout\b/,
      /\bMath\.random\b/,
      /\bDate\.now\b/,
    ];
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        pattern.test(source),
        false,
        `Forbidden pattern matched in swarm-graph-model.ts: ${pattern}`,
      );
    }
  });

  it("exports recommended default constants and computes responsive columns via clamp(floor((W - 2P + G)/(NW + G)), 2, 6)", () => {
    assert.equal(SWARM_GRAPH_DEFAULT_NODE_WIDTH, 160);
    assert.equal(SWARM_GRAPH_DEFAULT_ROOT_NODE_WIDTH, 196);
    assert.equal(SWARM_GRAPH_DEFAULT_NODE_HEIGHT, 46);
    assert.equal(SWARM_GRAPH_DEFAULT_GAP_X, 28);
    assert.equal(SWARM_GRAPH_DEFAULT_GAP_Y, 64);
    assert.equal(SWARM_GRAPH_DEFAULT_PADDING, 24);
    assert.equal(SWARM_GRAPH_MIN_COLUMNS, 2);
    assert.equal(SWARM_GRAPH_MAX_COLUMNS, 6);
    assert.equal(SWARM_GRAPH_ARROW_CLEARANCE, 4);
    assert.equal(SWARM_GRAPH_ARROW_HEAD_LENGTH, 7);
    assert.equal(SWARM_GRAPH_ARROW_HEAD_ANGLE_DEG, 28);
    assert.equal(SWARM_GRAPH_BIDIRECTIONAL_LANE_OFFSET, 5);
    assert.deepEqual(SWARM_GRAPH_BIDIRECTIONAL_BADGE_T, {
      positive: 0.42,
      negative: 0.58,
    });
    assert.deepEqual(SWARM_GRAPH_BADGE_CANDIDATE_T, [
      0.5, 0.42, 0.58, 0.33, 0.67,
    ]);

    assert.equal(computeSwarmGraphColumns(120), 2);
    assert.equal(computeSwarmGraphColumns(400), 2);
    assert.equal(computeSwarmGraphColumns(584), 3);
    assert.equal(computeSwarmGraphColumns(772), 4);
    assert.equal(computeSwarmGraphColumns(960), 5);
    assert.equal(computeSwarmGraphColumns(1148), 6);
    assert.equal(computeSwarmGraphColumns(2400), 6);
    assert.equal(computeSwarmGraphColumns(Number.NaN), 2);
    assert.equal(computeSwarmGraphColumns(-100), 2);
  });
});

describe("swarm-graph-model: center-rotated geometry, rect clipping & arrowhead", () => {
  it("computes exact center-rotated RN frames for zero-length, horizontal, vertical, and arbitrary-angle segments", () => {
    // Zero-length
    const zero = computeCenterRotatedSegment({ x: 42, y: 18 }, { x: 42, y: 18 }, 2);
    assert.equal(zero.length, 0);
    assert.equal(zero.width, 0);
    assert.equal(zero.height, 2);
    assert.equal(zero.angleDeg, 0);
    assert.equal(zero.left, 42);
    assert.equal(zero.top, 17);

    // Horizontal rightward
    const horiz = computeCenterRotatedSegment({ x: 10, y: 50 }, { x: 110, y: 50 }, 2);
    assertApprox(horiz.length, 100);
    assertApprox(horiz.angleDeg, 0);
    assertApprox(horiz.left, 10);
    assertApprox(horiz.top, 49);
    const [h0, h1] = reconstructRotatedEndpoints(horiz);
    assertApprox(h0.x, 10);
    assertApprox(h0.y, 50);
    assertApprox(h1.x, 110);
    assertApprox(h1.y, 50);

    // Horizontal leftward
    const horizLeft = computeCenterRotatedSegment({ x: 110, y: 50 }, { x: 10, y: 50 }, 2);
    assertApprox(horizLeft.length, 100);
    assertApprox(horizLeft.angleDeg, 180);
    const [hl0, hl1] = reconstructRotatedEndpoints(horizLeft);
    assertApprox(hl0.x, 110);
    assertApprox(hl0.y, 50);
    assertApprox(hl1.x, 10);
    assertApprox(hl1.y, 50);

    // Vertical downward
    const vert = computeCenterRotatedSegment({ x: 30, y: 20 }, { x: 30, y: 140 }, 4);
    assertApprox(vert.length, 120);
    assertApprox(vert.angleDeg, 90);
    assertApprox(vert.left, 30 - 60);
    assertApprox(vert.top, 80 - 2);
    const [v0, v1] = reconstructRotatedEndpoints(vert);
    assertApprox(v0.x, 30);
    assertApprox(v0.y, 20);
    assertApprox(v1.x, 30);
    assertApprox(v1.y, 140);

    // Arbitrary angle (3-4-5 triangle -> ~36.8699 deg)
    const diag = computeCenterRotatedSegment({ x: 10, y: 20 }, { x: 90, y: 80 }, 3);
    assertApprox(diag.length, 100);
    assertApprox(diag.angleDeg, (Math.atan2(60, 80) * 180) / Math.PI);
    assertApprox(diag.left, 50 - 50);
    assertApprox(diag.top, 50 - 1.5);
    const [d0, d1] = reconstructRotatedEndpoints(diag);
    assertApprox(d0.x, 10);
    assertApprox(d0.y, 20);
    assertApprox(d1.x, 90);
    assertApprox(d1.y, 80);
  });

  it("clips edges cleanly to axis-aligned node boundaries, enforces 4px arrow clearance, and emits two 7px/28deg wing segments", () => {
    const src = makeRectNode("a", 0, 0, 160, 46); // [0..160] x [0..46]
    const tgt = makeRectNode("b", 260, 0, 160, 46); // [260..420] x [0..46]
    const geom = computeSwarmEdgeGeometry(src, tgt);

    assert.equal(geom.isDegenerate, false);
    assertApprox(geom.start.x, 160);
    assertApprox(geom.start.y, 23);
    assertApprox(geom.targetBoundary.x, 260);
    assertApprox(geom.targetBoundary.y, 23);
    assertApprox(geom.end.x, 256); // 4px clearance from targetBoundary (260)
    assertApprox(geom.end.y, 23);
    assertApprox(geom.shaft.length, 96);
    assertApprox(geom.shaft.angleDeg, 0);

    // Verify 2 arrowhead segments: 7px length, 28deg angle from reverse direction (-1, 0)
    assert.equal(geom.arrowSegments.length, 2);
    for (const wing of geom.arrowSegments) {
      assertApprox(wing.length, 7);
      assertApprox(wing.start.x, geom.end.x);
      assertApprox(wing.start.y, geom.end.y);
      const wx = (wing.end.x - wing.start.x) / wing.length;
      const wy = (wing.end.y - wing.start.y) / wing.length;
      // Dot product with reverse unit vector (-1, 0) equals cos(28deg)
      const cosAngle = wx * -1 + wy * 0;
      assertApprox(cosAngle, Math.cos((28 * Math.PI) / 180), 1e-6);

      // Center rotation reconstructs exact endpoints
      const [r0, r1] = reconstructRotatedEndpoints(wing);
      assertApprox(r0.x, wing.start.x);
      assertApprox(r0.y, wing.start.y);
      assertApprox(r1.x, wing.end.x);
      assertApprox(r1.y, wing.end.y);
    }
    // Wings must be symmetric on opposite sides of shaft
    assertApprox(geom.arrowSegments[0].end.y + geom.arrowSegments[1].end.y, 2 * 23);
    assert.ok(Math.abs(geom.arrowSegments[0].end.y - geom.arrowSegments[1].end.y) > 6);

    // Diagonal clipping + clearance verification
    const diagTgt = makeRectNode("c", 220, 140, 160, 46);
    const diagGeom = computeSwarmEdgeGeometry(src, diagTgt);
    assert.equal(diagGeom.isDegenerate, false);
    // Start lies on src boundary
    const startOnSrcEdge =
      Math.abs(diagGeom.start.x - 160) < 1e-6 ||
      Math.abs(diagGeom.start.y - 46) < 1e-6;
    assert.equal(startOnSrcEdge, true);
    // Target boundary lies on tgt boundary
    const tgtOnEdge =
      Math.abs(diagGeom.targetBoundary.x - 220) < 1e-6 ||
      Math.abs(diagGeom.targetBoundary.y - 140) < 1e-6;
    assert.equal(tgtOnEdge, true);
    // Exact 4px gap between end (arrow tip) and targetBoundary
    assertApprox(
      Math.hypot(
        diagGeom.targetBoundary.x - diagGeom.end.x,
        diagGeom.targetBoundary.y - diagGeom.end.y,
      ),
      4,
    );
  });

  it("handles zero-length, self-loop, and overlapping nodes safely without NaN", () => {
    const a = makeRectNode("a", 100, 100, 160, 46);
    const selfGeom = computeSwarmEdgeGeometry(a, a);
    assert.equal(selfGeom.isDegenerate, true);
    assert.equal(selfGeom.shaft.length, 0);
    assert.equal(selfGeom.arrowSegments.length, 0);
    assert.ok(Number.isFinite(selfGeom.shaft.left));
    assert.ok(Number.isFinite(selfGeom.shaft.top));
    assert.ok(Number.isFinite(selfGeom.shaft.angleDeg));

    // Coincident centers with different IDs
    const sameCenter = makeRectNode("b", 100, 100, 160, 46);
    const zeroGeom = computeSwarmEdgeGeometry(a, sameCenter, { bidirectional: true });
    assert.equal(zeroGeom.isDegenerate, true);
    assert.equal(zeroGeom.shaft.length, 0);
    assert.equal(zeroGeom.arrowSegments.length, 0);

    // Adjacent nodes closer than 4px arrow clearance -> degenerate without NaN
    const near = makeRectNode("c", 262, 100, 160, 46); // 2px gap < 4px clearance
    const tightGeom = computeSwarmEdgeGeometry(a, near);
    assert.equal(tightGeom.isDegenerate, true);
    assert.equal(tightGeom.arrowSegments.length, 0);
  });
});

describe("swarm-graph-model: bidirectional dual-lane canonical normal", () => {
  it("separates bidirectional pairs via unordered endpoint lexicographical normal n=(-uy,ux) into +5px (42%) and -5px (58%) with recomputed intersections", () => {
    const nodeA = makeRectNode("agent-a", 40, 40, 160, 46);
    const nodeB = makeRectNode("agent-b", 320, 160, 160, 46);

    const ab = computeSwarmEdgeGeometry(nodeA, nodeB, { bidirectional: true });
    const ba = computeSwarmEdgeGeometry(nodeB, nodeA, { bidirectional: true });

    assert.equal(ab.isDegenerate, false);
    assert.equal(ba.isDegenerate, false);

    // Same canonical normal regardless of edge direction
    const dx = nodeB.centerX - nodeA.centerX;
    const dy = nodeB.centerY - nodeA.centerY;
    const dist = Math.hypot(dx, dy);
    const expectedNormal = { x: -dy / dist, y: dx / dist };
    assertApprox(ab.canonicalNormal.x, expectedNormal.x);
    assertApprox(ab.canonicalNormal.y, expectedNormal.y);
    assertApprox(ba.canonicalNormal.x, expectedNormal.x);
    assertApprox(ba.canonicalNormal.y, expectedNormal.y);

    // Lane offsets & preferred badge anchor ratios
    assert.equal(ab.lane, "positive");
    assert.equal(ab.laneOffsetPx, 5);
    assert.equal(ab.preferredBadgeT, 0.42);
    assert.equal(ba.lane, "negative");
    assert.equal(ba.laneOffsetPx, -5);
    assert.equal(ba.preferredBadgeT, 0.58);

    // Signed perpendicular separation between the two parallel shafts is exactly 10px
    const perpProjectionAB =
      (ab.shaft.midpoint.x - nodeA.centerX) * expectedNormal.x +
      (ab.shaft.midpoint.y - nodeA.centerY) * expectedNormal.y;
    const perpProjectionBA =
      (ba.shaft.midpoint.x - nodeA.centerX) * expectedNormal.x +
      (ba.shaft.midpoint.y - nodeA.centerY) * expectedNormal.y;
    assertApprox(perpProjectionAB, 5);
    assertApprox(perpProjectionBA, -5);
    assertApprox(perpProjectionAB - perpProjectionBA, 10);

    // Recomputed intersections lie strictly on each node's rectangle boundary
    const onRectBoundary = (p: SwarmGraphPoint, r: SwarmGraphLayoutNode): boolean => {
      const inX = p.x >= r.x - 1e-6 && p.x <= r.x + r.width + 1e-6;
      const inY = p.y >= r.y - 1e-6 && p.y <= r.y + r.height + 1e-6;
      const onX =
        Math.abs(p.x - r.x) < 1e-6 || Math.abs(p.x - (r.x + r.width)) < 1e-6;
      const onY =
        Math.abs(p.y - r.y) < 1e-6 || Math.abs(p.y - (r.y + r.height)) < 1e-6;
      return inX && inY && (onX || onY);
    };
    assert.equal(onRectBoundary(ab.start, nodeA), true);
    assert.equal(onRectBoundary(ab.targetBoundary, nodeB), true);
    assert.equal(onRectBoundary(ba.start, nodeB), true);
    assert.equal(onRectBoundary(ba.targetBoundary, nodeA), true);

    // Badge anchors at 42% (+5px) and 58% (-5px) do NOT coincide along axis or normal
    const ux = dx / dist;
    const uy = dy / dist;
    const axialAB =
      (ab.badgeAnchorPoint.x - nodeA.centerX) * ux +
      (ab.badgeAnchorPoint.y - nodeA.centerY) * uy;
    const axialBA =
      (ba.badgeAnchorPoint.x - nodeA.centerX) * ux +
      (ba.badgeAnchorPoint.y - nodeA.centerY) * uy;
    assert.ok(
      axialBA - axialAB > 15,
      `Expected 58% anchor (${axialBA}) to be well ahead of 42% anchor (${axialAB}) along canonical axis`,
    );
    const anchorDist = Math.hypot(
      ab.badgeAnchorPoint.x - ba.badgeAnchorPoint.x,
      ab.badgeAnchorPoint.y - ba.badgeAnchorPoint.y,
    );
    assert.ok(anchorDist > 20, `Badge anchors must be clearly separated, got ${anchorDist}`);
  });

  it("produces identical dual-lane geometry regardless of edge list input ordering", () => {
    const nodes: SwarmGraphNodeInput[] = [
      { id: "root", roleKind: "commander", parentId: null },
      { id: "lead-a", roleKind: "lead", parentId: "root" },
      { id: "lead-b", roleKind: "lead", parentId: "root" },
    ];
    const edgeAB: SwarmGraphEdgeInput = {
      id: "e-ab",
      sourceId: "lead-a",
      targetId: "lead-b",
      kind: "peer_wake",
      label: "wake 2",
      count: 2,
    };
    const edgeBA: SwarmGraphEdgeInput = {
      id: "e-ba",
      sourceId: "lead-b",
      targetId: "lead-a",
      kind: "message",
      label: "reply 3",
      count: 3,
    };

    const m1 = buildSwarmGraphModel({
      nodes,
      edges: [edgeAB, edgeBA],
      viewportWidth: 960,
    });
    const m2 = buildSwarmGraphModel({
      nodes: [...nodes].reverse(),
      edges: [edgeBA, edgeAB],
      viewportWidth: 960,
    });

    assert.deepEqual(m1.allEdges, m2.allEdges);
    assert.deepEqual(m1.badges, m2.badges);
  });
});

describe("swarm-graph-model: badge collision avoidance & detailOnlyEdges overflow", () => {
  it("tries 0.5 / 0.42 / 0.58 / 0.33 / 0.67 to avoid nodes and existing badges, and routes unplaceable badges to detailOnlyEdges", () => {
    // Two widely spaced nodes with an obstacle node directly over the midpoint (t = 0.5)
    const left = makeRectNode("left", 24, 100, 160, 46); // right edge x=184, centerY=123
    const right = makeRectNode("right", 624, 100, 160, 46); // left edge x=624, centerY=123
    // Midpoint of [184, 620] is x=402, y=123 -> place obstacle node right over x=402
    const obstacle = makeRectNode("mid-blocker", 360, 100, 84, 46);

    const geom = computeSwarmEdgeGeometry(left, right);
    const edge: SwarmGraphComputedEdge = {
      id: "e1",
      sourceId: "left",
      targetId: "right",
      kind: "message",
      count: 4,
      weight: 4,
      lastSeq: 10,
      lastAtMs: 1000,
      label: "4 msgs",
      badgeWidth: 56,
      badgeHeight: 20,
      bidirectional: false,
      geometry: geom,
    };

    const res = placeSwarmEdgeBadges([edge], [left, right, obstacle]);
    assert.equal(res.badges.length, 1);
    assert.equal(res.detailOnlyEdges.length, 0);
    // 0.5 collided with obstacle -> fell back to 0.42 (or 0.33 if 0.42 also overlaps)
    assert.notEqual(res.badges[0].t, 0.5);
    assert.ok(SWARM_GRAPH_BADGE_CANDIDATE_T.includes(res.badges[0].t));
    // Verify placed badge does not overlap any node (including clearance)
    for (const node of [left, right, obstacle]) {
      assert.equal(rectsOverlap(res.badges[0], node, 4), false);
    }

    // Now test short edge where ALL 5 candidates collide with the endpoint nodes
    const tightLeft = makeRectNode("tl", 24, 24, 160, 46);
    const tightRight = makeRectNode("tr", 212, 24, 160, 46); // 28px gap, badge width 80px won't fit anywhere
    const tightEdge: SwarmGraphComputedEdge = {
      id: "e-tight",
      sourceId: "tl",
      targetId: "tr",
      kind: "message",
      count: 2,
      weight: 2,
      lastSeq: 5,
      lastAtMs: 500,
      label: "overflow-badge",
      badgeWidth: 80,
      badgeHeight: 22,
      bidirectional: false,
      geometry: computeSwarmEdgeGeometry(tightLeft, tightRight),
    };

    const tightRes = placeSwarmEdgeBadges([tightEdge], [tightLeft, tightRight]);
    assert.equal(tightRes.badges.length, 0);
    assert.equal(tightRes.collisionSkippedCount, 1);
    assert.deepEqual(tightRes.detailOnlyEdgeIds, ["e-tight"]);
    assert.equal(tightRes.detailOnlyEdges[0].reason, "collision");
  });

  it("enforces maxVisibleBadges budget and routes surplus edges to detailOnlyEdges with budget_exceeded", () => {
    const nodes: SwarmGraphLayoutNode[] = [
      makeRectNode("a", 24, 24, 160, 46),
      makeRectNode("b", 524, 24, 160, 46),
      makeRectNode("c", 24, 224, 160, 46),
      makeRectNode("d", 524, 224, 160, 46),
    ];
    const edges: SwarmGraphComputedEdge[] = [
      ["a", "b", "e1"],
      ["c", "d", "e2"],
      ["a", "c", "e3"],
    ].map(([s, t, id], i) => ({
      id,
      sourceId: s,
      targetId: t,
      kind: "message",
      count: 3 - i,
      weight: 3 - i,
      lastSeq: 10 - i,
      lastAtMs: 1000,
      label: `m${i + 1}`,
      badgeWidth: 40,
      badgeHeight: 20,
      bidirectional: false,
      geometry: computeSwarmEdgeGeometry(
        nodes.find((n) => n.id === s)!,
        nodes.find((n) => n.id === t)!,
      ),
    }));

    const res = placeSwarmEdgeBadges(edges, nodes, { maxVisibleBadges: 2 });
    assert.equal(res.badges.length, 2);
    assert.equal(res.budgetSkippedCount, 1);
    assert.deepEqual(res.detailOnlyEdgeIds, ["e3"]);
    assert.equal(res.detailOnlyEdges[0].reason, "budget_exceeded");
  });
});

describe("swarm-graph-model: 4-tier density budget, edge priority & cross-row crossing demotion", () => {
  it("resolves exact 4-tier density budgets across 1-10, 11-30, 31-64, and 65-129 nodes", () => {
    assert.deepEqual(resolveSwarmGraphDensityBudget(1), {
      tier: "1-10",
      minNodes: 1,
      maxNodes: 10,
      maxVisibleEdges: 36,
      maxVisibleBadges: 24,
    });
    assert.deepEqual(resolveSwarmGraphDensityBudget(10), {
      tier: "1-10",
      minNodes: 1,
      maxNodes: 10,
      maxVisibleEdges: 36,
      maxVisibleBadges: 24,
    });
    assert.deepEqual(resolveSwarmGraphDensityBudget(11), {
      tier: "11-30",
      minNodes: 11,
      maxNodes: 30,
      maxVisibleEdges: 60,
      maxVisibleBadges: 32,
    });
    assert.deepEqual(resolveSwarmGraphDensityBudget(30), {
      tier: "11-30",
      minNodes: 11,
      maxNodes: 30,
      maxVisibleEdges: 60,
      maxVisibleBadges: 32,
    });
    assert.deepEqual(resolveSwarmGraphDensityBudget(31), {
      tier: "31-64",
      minNodes: 31,
      maxNodes: 64,
      maxVisibleEdges: 72,
      maxVisibleBadges: 24,
    });
    assert.deepEqual(resolveSwarmGraphDensityBudget(64), {
      tier: "31-64",
      minNodes: 31,
      maxNodes: 64,
      maxVisibleEdges: 72,
      maxVisibleBadges: 24,
    });
    assert.deepEqual(resolveSwarmGraphDensityBudget(65), {
      tier: "65-129",
      minNodes: 65,
      maxNodes: 129,
      maxVisibleEdges: 96,
      maxVisibleBadges: 24,
    });
    assert.deepEqual(resolveSwarmGraphDensityBudget(129), {
      tier: "65-129",
      minNodes: 65,
      maxNodes: 129,
      maxVisibleEdges: 96,
      maxVisibleBadges: 24,
    });
  });

  it("ranks edges strictly as focus_incident > node_strongest > root_lead > frequency_recency and reports hiddenEdgeCount", () => {
    const nodes: SwarmGraphNodeInput[] = [
      { id: "root", roleKind: "commander", parentId: null },
      { id: "lead-1", roleKind: "lead", parentId: "root", taskId: "t1" },
      { id: "lead-2", roleKind: "lead", parentId: "root", taskId: "t2" },
      { id: "worker-1", roleKind: "worker", parentId: "root", taskId: "t3" },
      { id: "worker-2", roleKind: "worker", parentId: "root", taskId: "t4" },
    ];
    const edges: SwarmGraphEdgeInput[] = [
      // Strong interaction edges that capture node_strongest for root, lead-1, lead-2, worker-1
      { id: "e-strong-root-w1", sourceId: "root", targetId: "worker-1", kind: "message", count: 20, lastSeq: 20 },
      { id: "e-strong-l1-l2", sourceId: "lead-1", targetId: "lead-2", kind: "peer_wake", count: 15, lastSeq: 15 },
      // Root-Lead hierarchy edge (neither node's strongest -> Tier 3 root_lead)
      { id: "e-root-lead2", sourceId: "root", targetId: "lead-2", kind: "hierarchy", count: 1, lastSeq: 1 },
      // Focus edge on worker-2 (low count, but Tier 1 focus_incident when worker-2 is focused)
      { id: "e-focus-w2", sourceId: "worker-2", targetId: "lead-1", kind: "message", count: 1, lastSeq: 2 },
      // High-freq/recent non-strongest edge (Tier 4 frequency_recency)
      { id: "e-freq-hi", sourceId: "worker-1", targetId: "lead-2", kind: "message", count: 8, lastSeq: 18 },
      { id: "e-freq-lo", sourceId: "worker-1", targetId: "lead-1", kind: "message", count: 2, lastSeq: 5 },
    ];

    const model = buildSwarmGraphModel({
      nodes,
      edges,
      viewportWidth: 1000,
      focusNodeId: "worker-2",
      budgetOverride: { maxVisibleEdges: 4 },
    });

    assert.equal(model.visibleEdges.length, 4);
    assert.equal(model.hiddenEdgeCount, 2);
    assert.equal(model.hiddenEdges.length, 2);

    // Tier 1 focus_incident must be first
    assert.equal(model.visibleEdges[0].id, "e-focus-w2");
    assert.equal(model.visibleEdges[0].priorityBucket, "focus_incident");

    // Tier 2 node_strongest next
    const buckets = model.visibleEdges.map((e) => e.priorityBucket);
    assert.deepEqual(buckets, [
      "focus_incident",
      "node_strongest",
      "node_strongest",
      "root_lead",
    ]);
    assert.equal(model.visibleEdges[3].id, "e-root-lead2");
    // Remaining frequency_recency edges are hidden in frequency/recency order
    assert.deepEqual(
      model.hiddenEdges.map((e) => e.id),
      ["e-freq-hi", "e-freq-lo"],
    );
  });

  it("detects cross-row edges passing through intermediate nodes, demotes them in priority, and emits crossRowCrossingHints", () => {
    // Row 0: root centered; Row 1: single lead directly below root; Row 2: single helper directly below lead
    // An edge directly from root (row 0) to helper (row 2) passes straight through lead (row 1)!
    const nodes: SwarmGraphNodeInput[] = [
      { id: "root", roleKind: "commander", parentId: null },
      { id: "lead-1", roleKind: "lead", parentId: "root", taskId: "t1" },
      { id: "helper-1", roleKind: "helper", parentId: "lead-1", taskId: "t2" },
    ];
    const layout = layoutSwarmGraph(nodes, 800);
    const rootNode = layout.nodeById.get("root")!;
    const leadNode = layout.nodeById.get("lead-1")!;
    const helperNode = layout.nodeById.get("helper-1")!;
    assert.equal(rootNode.rowIndex, 0);
    assert.equal(leadNode.rowIndex, 1);
    assert.equal(helperNode.rowIndex, 2);
    assertApprox(rootNode.centerX, leadNode.centerX);
    assertApprox(leadNode.centerX, helperNode.centerX);

    const edges: SwarmGraphEdgeInput[] = [
      // Strongest edges so our Tier 4 comparison edges both land in frequency_recency
      { id: "e-root-lead-strong", sourceId: "root", targetId: "lead-1", kind: "message", count: 20, lastSeq: 20 },
      { id: "e-lead-helper-strong", sourceId: "lead-1", targetId: "helper-1", kind: "message", count: 20, lastSeq: 20 },
      // Tier 4 cross-row edge passing straight through lead-1 (higher count=10, yet crosses intermediate row node!)
      { id: "e-cross-row", sourceId: "root", targetId: "helper-1", kind: "message", count: 10, lastSeq: 15 },
      // Tier 4 clean edge between adjacent rows (lower count=5, does NOT cross any intermediate node)
      { id: "e-clean-adj", sourceId: "lead-1", targetId: "helper-1", kind: "contract", count: 5, lastSeq: 10 },
    ];

    const model = buildSwarmGraphModel({
      nodes,
      edges,
      viewportWidth: 800,
    });

    const cleanIdx = model.visibleEdges.findIndex((e) => e.id === "e-clean-adj");
    const crossIdx = model.visibleEdges.findIndex((e) => e.id === "e-cross-row");
    assert.ok(cleanIdx >= 0 && crossIdx >= 0);
    assert.ok(
      cleanIdx < crossIdx,
      `Expected clean Tier 4 edge (rank ${cleanIdx}) to outrank cross-row crossing edge (rank ${crossIdx})`,
    );

    const crossEdge = model.visibleEdges[crossIdx];
    assert.equal(crossEdge.crossesIntermediateNode, true);
    assert.equal(crossEdge.crossesIntermediateRow, true);
    assert.equal(crossEdge.demotedByCrossing, true);
    assert.deepEqual(crossEdge.crossedNodeIds, ["lead-1"]);

    assert.equal(model.crossRowDemotedCount, 1);
    assert.equal(model.crossRowCrossingHints.length, 1);
    assert.deepEqual(model.crossRowCrossingHints[0], {
      edgeId: "e-cross-row",
      sourceId: "root",
      targetId: "helper-1",
      crossedNodeIds: ["lead-1"],
      crossesIntermediateRow: true,
      keptVisible: true,
      demoted: true,
    });
  });
});

describe("swarm-graph-model: 129-node scale determinism, coordinate invariance & anomaly tolerance", () => {
  function build129NodeFixture(): {
    nodes: SwarmGraphNodeInput[];
    edges: SwarmGraphEdgeInput[];
  } {
    const nodes: SwarmGraphNodeInput[] = [
      {
        id: "root-cmd",
        agentId: "root-cmd",
        roleId: "commander",
        roleKind: "commander",
        parentId: null,
        title: "Root Commander",
        status: "running",
        isRoot: true,
      },
    ];
    const edges: SwarmGraphEdgeInput[] = [];

    // 8 Leads + 8 direct Workers at Depth 1 (16 nodes)
    for (let i = 1; i <= 8; i += 1) {
      const leadId = `lead-${String(i).padStart(2, "0")}`;
      nodes.push({
        id: leadId,
        agentId: leadId,
        taskId: `task-L${String(i).padStart(2, "0")}`,
        roleId: "frontend",
        roleKind: "lead",
        parentId: "root-cmd",
        title: `Lead ${i}`,
        status: "running",
      });
      edges.push({
        id: `h-root-${leadId}`,
        sourceId: "root-cmd",
        targetId: leadId,
        kind: "hierarchy",
        count: 1,
        lastSeq: i,
      });

      const workerId = `worker-${String(i).padStart(2, "0")}`;
      nodes.push({
        id: workerId,
        agentId: workerId,
        taskId: `task-W${String(i).padStart(2, "0")}`,
        roleId: "backend",
        roleKind: "worker",
        parentId: "root-cmd",
        title: `Worker ${i}`,
        status: "idle",
      });
      edges.push({
        id: `h-root-${workerId}`,
        sourceId: "root-cmd",
        targetId: workerId,
        kind: "hierarchy",
        count: 1,
        lastSeq: 10 + i,
      });
    }

    // 112 Helpers distributed across the 8 Leads (14 helpers per lead) => 1 + 16 + 112 = 129 nodes
    for (let leadIdx = 1; leadIdx <= 8; leadIdx += 1) {
      const leadId = `lead-${String(leadIdx).padStart(2, "0")}`;
      for (let h = 1; h <= 14; h += 1) {
        const helperId = `helper-${String(leadIdx).padStart(2, "0")}-${String(h).padStart(2, "0")}`;
        nodes.push({
          id: helperId,
          agentId: helperId,
          taskId: `task-H${String(leadIdx).padStart(2, "0")}-${String(h).padStart(2, "0")}`,
          roleId: "qa",
          roleKind: "helper",
          parentId: leadId,
          title: `Helper ${leadIdx}.${h}`,
          status: h % 3 === 0 ? "blocked" : "running",
        });
        edges.push({
          id: `h-${leadId}-${helperId}`,
          sourceId: leadId,
          targetId: helperId,
          kind: "hierarchy",
          count: 1,
          lastSeq: leadIdx * 100 + h,
        });
        // Add dense interaction edges to exceed 96-edge budget
        if (h % 2 === 0) {
          edges.push({
            id: `msg-${helperId}-${leadId}`,
            sourceId: helperId,
            targetId: leadId,
            kind: "message",
            count: (h % 5) + 1,
            lastSeq: 1000 + leadIdx * 20 + h,
            label: `${(h % 5) + 1} msgs`,
          });
        }
      }
    }

    return { nodes, edges };
  }

  it("lays out 129 nodes (Root + 128) deterministically with zero overlaps, Depth 2 Lead grouping, budget enforcement, and input immutability", () => {
    const fixture = build129NodeFixture();
    assert.equal(fixture.nodes.length, 129);
    deepFreeze(fixture);

    const modelA = buildSwarmGraphModel({
      nodes: fixture.nodes,
      edges: fixture.edges,
      viewportWidth: 1200,
    });
    const modelB = buildSwarmGraphModel({
      nodes: fixture.nodes,
      edges: fixture.edges,
      viewportWidth: 1200,
    });

    // 100% repeatability
    assert.deepEqual(modelA.nodes, modelB.nodes);
    assert.deepEqual(modelA.visibleEdges, modelB.visibleEdges);
    assert.deepEqual(modelA.badges, modelB.badges);

    // Root centered at top with 196px width
    const root = modelA.layout.nodeById.get("root-cmd")!;
    assert.equal(root.tier, "root");
    assert.equal(root.rowIndex, 0);
    assert.equal(root.width, 196);
    assert.equal(root.height, 46);
    assertApprox(root.centerX, modelA.layout.canvasWidth / 2);

    // Every node stays within padded canvas bounds and zero pairs overlap
    for (const node of modelA.nodes) {
      assert.ok(node.x >= SWARM_GRAPH_DEFAULT_PADDING - 1e-6);
      assert.ok(
        node.x + node.width <= modelA.layout.canvasWidth - SWARM_GRAPH_DEFAULT_PADDING + 1e-6,
      );
      assert.ok(node.y >= SWARM_GRAPH_DEFAULT_PADDING - 1e-6);
      assert.ok(
        node.y + node.height <= modelA.layout.canvasHeight - SWARM_GRAPH_DEFAULT_PADDING + 1e-6,
      );
    }
    for (let i = 0; i < modelA.nodes.length; i += 1) {
      for (let j = i + 1; j < modelA.nodes.length; j += 1) {
        assert.equal(
          rectsOverlap(modelA.nodes[i], modelA.nodes[j], 0),
          false,
          `Nodes ${modelA.nodes[i].id} and ${modelA.nodes[j].id} overlap`,
        );
      }
    }

    // Depth 1 leads precede direct workers in stable order
    const depth1Nodes = modelA.nodes.filter((n) => n.tier === "depth1");
    assert.equal(depth1Nodes.length, 16);
    for (let i = 0; i < 8; i += 1) {
      assert.equal(depth1Nodes[i].roleKind, "lead");
    }
    for (let i = 8; i < 16; i += 1) {
      assert.equal(depth1Nodes[i].roleKind, "worker");
    }

    // Depth 2 helpers are grouped strictly per parent Lead (each Depth 2 row has a single parentId)
    const depth2Rows = modelA.layout.rows.filter((r) => r.tier === "depth2");
    assert.ok(depth2Rows.length >= 8 * 3); // 14 helpers / 6 cols = 3 rows per lead
    for (const row of depth2Rows) {
      assert.ok(row.parentId !== null);
      for (const nid of row.nodeIds) {
        assert.equal(modelA.layout.nodeById.get(nid)!.resolvedParentId, row.parentId);
      }
    }

    // 65-129 density budget enforced
    assert.equal(modelA.budget.tier, "65-129");
    assert.ok(modelA.visibleEdges.length <= 96);
    assert.ok(modelA.hiddenEdgeCount > 0);
    assert.equal(
      modelA.visibleEdges.length + modelA.hiddenEdgeCount,
      modelA.allEdges.length,
    );
    assert.ok(modelA.badges.length <= 24);

    // Every placed badge is collision-free against every node and every other badge
    for (let i = 0; i < modelA.badges.length; i += 1) {
      const badge = modelA.badges[i];
      for (const node of modelA.nodes) {
        assert.equal(rectsOverlap(badge, node, 4), false);
      }
      for (let j = i + 1; j < modelA.badges.length; j += 1) {
        assert.equal(rectsOverlap(badge, modelA.badges[j], 4), false);
      }
    }

    // Coordinate invariance under input shuffle + title/status mutation + focus change
    const reversedMutatedNodes = [...fixture.nodes]
      .reverse()
      .map((node, idx) => ({
        ...node,
        title: `Renamed Title #${idx} — Long Label Suffix`,
        status: idx % 2 === 0 ? "blocked" : "done",
        isActive: idx % 3 === 0,
        isBlocked: idx % 4 === 0,
        badgeCount: idx * 7,
      }));

    const modelMutatedFocused = buildSwarmGraphModel({
      nodes: reversedMutatedNodes,
      edges: [...fixture.edges].reverse(),
      viewportWidth: 1200,
      focusNodeId: "lead-03",
    });

    assert.equal(modelMutatedFocused.nodes.length, modelA.nodes.length);
    for (const orig of modelA.nodes) {
      const next = modelMutatedFocused.layout.nodeById.get(orig.id)!;
      assert.equal(next.x, orig.x);
      assert.equal(next.y, orig.y);
      assert.equal(next.width, orig.width);
      assert.equal(next.height, orig.height);
      assert.equal(next.rowIndex, orig.rowIndex);
      assert.equal(next.columnIndex, orig.columnIndex);
    }
  });

  it("isolates cycles, orphans, missing parents, invalid parents, and depth>2 nodes into fallback rows without crashing", () => {
    const nodes: SwarmGraphNodeInput[] = [
      { id: "root", roleKind: "commander", parentId: null },
      { id: "lead-1", roleKind: "lead", parentId: "root", taskId: "t1" },
      { id: "worker-1", roleKind: "worker", parentId: "root", taskId: "t2" },
      { id: "helper-ok", roleKind: "helper", parentId: "lead-1", taskId: "t3" },
      // Anomalies:
      { id: "self-loop", roleKind: "lead", parentId: "self-loop", taskId: "t4" },
      { id: "cyc-a", roleKind: "lead", parentId: "cyc-b", taskId: "t5" },
      { id: "cyc-b", roleKind: "lead", parentId: "cyc-a", taskId: "t6" },
      { id: "cyc-child", roleKind: "helper", parentId: "cyc-a", taskId: "t7" },
      { id: "orphan-worker", roleKind: "worker", parentId: null, taskId: "t8" },
      { id: "missing-parent", roleKind: "helper", parentId: "ghost-lead", taskId: "t9" },
      { id: "helper-under-root", roleKind: "helper", parentId: "root", taskId: "t10" },
      { id: "helper-under-worker", roleKind: "helper", parentId: "worker-1", taskId: "t11" },
      { id: "depth-3-node", roleKind: "helper", parentId: "helper-ok", taskId: "t12" },
      { id: "extra-commander", roleKind: "commander", parentId: "root", taskId: "t13" },
    ];

    const layout = layoutSwarmGraph(nodes, 960);
    assert.equal(layout.rootNodeId, "root");

    assert.equal(layout.nodeById.get("root")!.tier, "root");
    assert.equal(layout.nodeById.get("lead-1")!.tier, "depth1");
    assert.equal(layout.nodeById.get("worker-1")!.tier, "depth1");
    assert.equal(layout.nodeById.get("helper-ok")!.tier, "depth2");

    const expectedFallbackReasons: Record<string, string> = {
      "self-loop": "cycle",
      "cyc-a": "cycle",
      "cyc-b": "cycle",
      "cyc-child": "cycle",
      "orphan-worker": "orphan",
      "missing-parent": "missing_parent",
      "helper-under-root": "invalid_parent",
      "helper-under-worker": "invalid_parent",
      "depth-3-node": "depth_exceeded",
      "extra-commander": "invalid_parent",
    };

    const maxValidRow = Math.max(
      layout.nodeById.get("root")!.rowIndex,
      layout.nodeById.get("lead-1")!.rowIndex,
      layout.nodeById.get("helper-ok")!.rowIndex,
    );

    assert.equal(
      layout.fallbackNodeIds.length,
      Object.keys(expectedFallbackReasons).length,
    );
    for (const [id, reason] of Object.entries(expectedFallbackReasons)) {
      const node = layout.nodeById.get(id)!;
      assert.equal(node.tier, "fallback", `${id} should be in fallback tier`);
      assert.equal(node.anomalyReason, reason, `${id} anomalyReason mismatch`);
      assert.ok(
        node.rowIndex > maxValidRow,
        `${id} fallback row (${node.rowIndex}) must be below all valid rows (${maxValidRow})`,
      );
    }

    // Reversed input order must preserve exact fallback classification and coordinates
    const reversedLayout = layoutSwarmGraph([...nodes].reverse(), 960);
    assert.deepEqual(reversedLayout.nodes, layout.nodes);
    assert.deepEqual(reversedLayout.fallbackNodeIds, layout.fallbackNodeIds);

    // Empty graph & rootless graph tolerance
    const emptyLayout = layoutSwarmGraph([], 800);
    assert.equal(emptyLayout.nodes.length, 0);
    assert.equal(emptyLayout.rootNodeId, null);

    const rootless = layoutSwarmGraph(
      [
        { id: "o1", roleKind: "worker", parentId: null },
        { id: "o2", roleKind: "worker", parentId: "missing" },
      ],
      800,
    );
    assert.equal(rootless.rootNodeId, null);
    assert.deepEqual(rootless.fallbackNodeIds, ["o1", "o2"]);
  });
});

describe("swarm-graph-model: upstream & downstream focus resolution", () => {
  it("resolves direct and transitive upstream/downstream relations cleanly, including bidirectional neighbors and cycles", () => {
    const nodes = [
      { id: "a" },
      { id: "b" },
      { id: "c" },
      { id: "d" },
      { id: "e" },
      { id: "isolated" },
    ];
    const edges = [
      { id: "e-ab", sourceId: "a", targetId: "b" },
      { id: "e-bc", sourceId: "b", targetId: "c" },
      { id: "e-cb", sourceId: "c", targetId: "b" }, // bidirectional with focus c
      { id: "e-cd", sourceId: "c", targetId: "d" },
      { id: "e-de", sourceId: "d", targetId: "e" },
      { id: "e-ea", sourceId: "e", targetId: "a" }, // creates full cycle a->b->c->d->e->a
    ];

    // Inactive focus
    const inactive = resolveGraphFocus(nodes, edges, null);
    assert.equal(inactive.active, false);
    assert.equal(inactive.focusNodeId, null);
    assert.equal(inactive.dimmedNodeIds.length, 0);
    assert.equal(inactive.nodeRoles.c, "normal");

    // Unknown node focus
    const unknown = resolveGraphFocus(nodes, edges, "does-not-exist");
    assert.equal(unknown.active, false);

    // Direct mode around "c"
    const direct = resolveGraphFocus(nodes, edges, "c", { mode: "direct" });
    assert.equal(direct.active, true);
    assert.equal(direct.focusNodeId, "c");
    assert.deepEqual(direct.upstreamNodeIds, ["b"]);
    assert.deepEqual(direct.downstreamNodeIds, ["b", "d"]);
    assert.deepEqual(direct.incomingEdgeIds, ["e-bc"]);
    assert.deepEqual(direct.outgoingEdgeIds, ["e-cb", "e-cd"]);
    assert.deepEqual(direct.incidentEdgeIds, ["e-bc", "e-cb", "e-cd"]);
    assert.deepEqual(direct.highlightedNodeIds, ["b", "c", "d"]);
    assert.deepEqual(direct.dimmedNodeIds, ["a", "e", "isolated"]);
    assert.equal(direct.nodeRoles.c, "focused");
    assert.equal(direct.nodeRoles.b, "both");
    assert.equal(direct.nodeRoles.d, "downstream");
    assert.equal(direct.nodeRoles.a, "dimmed");
    assert.equal(direct.nodeRoles.isolated, "dimmed");
    assert.equal(direct.edgeRoles["e-bc"], "incoming");
    assert.equal(direct.edgeRoles["e-cb"], "outgoing");
    assert.equal(direct.edgeRoles["e-ab"], "dimmed");

    // Transitive mode around "c" — cycle-safe, excludes "c" from its own upstream/downstream
    const transitive = resolveGraphFocus(nodes, edges, "c", { mode: "transitive" });
    assert.deepEqual(transitive.transitiveUpstreamNodeIds, ["a", "b", "d", "e"]);
    assert.deepEqual(transitive.transitiveDownstreamNodeIds, ["a", "b", "d", "e"]);
    assert.deepEqual(transitive.highlightedNodeIds, ["a", "b", "c", "d", "e"]);
    assert.deepEqual(transitive.dimmedNodeIds, ["isolated"]);
    assert.equal(transitive.nodeRoles.isolated, "dimmed");
    assert.equal(transitive.nodeRoles.c, "focused");
  });

  it("verifies segmentIntersectsRect and clipSegmentToRect boundary helpers", () => {
    const box = { x: 100, y: 100, width: 100, height: 50 };
    assert.equal(
      segmentIntersectsRect({ x: 0, y: 125 }, { x: 300, y: 125 }, box),
      true,
    );
    assert.equal(
      segmentIntersectsRect({ x: 0, y: 200 }, { x: 300, y: 200 }, box),
      false,
    );
    const clip = clipSegmentToRect({ x: 0, y: 125 }, { x: 300, y: 125 }, box);
    assert.ok(clip !== null);
    assertApprox(clip[0], 100 / 300);
    assertApprox(clip[1], 200 / 300);
  });

  it("P2-2: places bidirectional edge badges outward on their respective lanes with zero overlap against both lanes, arrowheads, and nodes", () => {
    const assertNoSegmentOverlap = (
      badge: { x: number; y: number; width: number; height: number },
      edges: readonly SwarmGraphComputedEdge[],
    ) => {
      for (const e of edges) {
        const shaftPad = e.geometry.shaft.height / 2;
        const expandedShaft = {
          x: badge.x - shaftPad,
          y: badge.y - shaftPad,
          width: badge.width + shaftPad * 2,
          height: badge.height + shaftPad * 2,
        };
        assert.equal(
          segmentIntersectsRect(
            e.geometry.shaft.start,
            e.geometry.shaft.end,
            expandedShaft,
          ),
          false,
          `Badge must not overlap shaft of ${e.id}`,
        );
        for (const wing of e.geometry.arrowSegments) {
          const wingPad = wing.height / 2;
          const expandedWing = {
            x: badge.x - wingPad,
            y: badge.y - wingPad,
            width: badge.width + wingPad * 2,
            height: badge.height + wingPad * 2,
          };
          assert.equal(
            segmentIntersectsRect(wing.start, wing.end, expandedWing),
            false,
            `Badge must not overlap arrowhead of ${e.id}`,
          );
        }
      }
    };

    const scenarios: ReadonlyArray<{
      name: string;
      nodeA: SwarmGraphLayoutNode;
      nodeB: SwarmGraphLayoutNode;
    }> = [
      {
        name: "horizontal",
        nodeA: makeRectNode("a", 40, 120, 160, 46),
        nodeB: makeRectNode("b", 460, 120, 160, 46),
      },
      {
        name: "vertical",
        nodeA: makeRectNode("a", 200, 40, 160, 46),
        nodeB: makeRectNode("b", 200, 260, 160, 46),
      },
      {
        name: "diagonal",
        nodeA: makeRectNode("a", 60, 60, 160, 46),
        nodeB: makeRectNode("b", 440, 260, 160, 46),
      },
    ];

    for (const scenario of scenarios) {
      const geomAB = computeSwarmEdgeGeometry(scenario.nodeA, scenario.nodeB, {
        bidirectional: true,
      });
      const geomBA = computeSwarmEdgeGeometry(scenario.nodeB, scenario.nodeA, {
        bidirectional: true,
      });
      const edgeAB: SwarmGraphComputedEdge = {
        id: "a->b",
        sourceId: "a",
        targetId: "b",
        kind: "message",
        count: 3,
        weight: 3,
        lastSeq: 10,
        lastAtMs: 1000,
        label: "3",
        badgeWidth: 36,
        badgeHeight: 18,
        bidirectional: true,
        geometry: geomAB,
      };
      const edgeBA: SwarmGraphComputedEdge = {
        id: "b->a",
        sourceId: "b",
        targetId: "a",
        kind: "message",
        count: 5,
        weight: 5,
        lastSeq: 11,
        lastAtMs: 1100,
        label: "5",
        badgeWidth: 36,
        badgeHeight: 18,
        bidirectional: true,
        geometry: geomBA,
      };

      const res = placeSwarmEdgeBadges(
        [edgeAB, edgeBA],
        [scenario.nodeA, scenario.nodeB],
      );
      assert.equal(
        res.badges.length,
        2,
        `[${scenario.name}] expected both bidirectional badges placed`,
      );
      assert.equal(res.detailOnlyEdges.length, 0);

      const badgeAB = res.badges.find((b) => b.edgeId === "a->b")!;
      const badgeBA = res.badges.find((b) => b.edgeId === "b->a")!;

      // Badges sit on opposite outward sides of the canonical axis
      const midX = (scenario.nodeA.centerX + scenario.nodeB.centerX) / 2;
      const midY = (scenario.nodeA.centerY + scenario.nodeB.centerY) / 2;
      const n = geomAB.canonicalNormal;
      const sideAB = (badgeAB.centerX - midX) * n.x + (badgeAB.centerY - midY) * n.y;
      const sideBA = (badgeBA.centerX - midX) * n.x + (badgeBA.centerY - midY) * n.y;
      assert.ok(sideAB > 0, `[${scenario.name}] positive lane badge must be on +n side`);
      assert.ok(sideBA < 0, `[${scenario.name}] negative lane badge must be on -n side`);

      // Zero overlap with both lanes, arrowheads, nodes, and each other
      assert.equal(rectsOverlap(badgeAB, badgeBA, 4), false);
      assertNoSegmentOverlap(badgeAB, [edgeAB, edgeBA]);
      assertNoSegmentOverlap(badgeBA, [edgeAB, edgeBA]);
      for (const node of [scenario.nodeA, scenario.nodeB]) {
        assert.equal(rectsOverlap(badgeAB, node, 4), false);
        assert.equal(rectsOverlap(badgeBA, node, 4), false);
      }
    }

    // When outward placement is completely blocked by obstacles, badges hide cleanly into detailOnlyEdges
    const crampedA = makeRectNode("a", 40, 120, 160, 46);
    const crampedB = makeRectNode("b", 260, 120, 160, 46);
    const topWall = makeRectNode("wall-top", 180, 60, 100, 75);
    const botWall = makeRectNode("wall-bot", 180, 150, 100, 75);
    const blockedAB: SwarmGraphComputedEdge = {
      id: "a->b",
      sourceId: "a",
      targetId: "b",
      kind: "message",
      count: 2,
      weight: 2,
      lastSeq: 1,
      lastAtMs: 100,
      label: "2",
      badgeWidth: 40,
      badgeHeight: 18,
      bidirectional: true,
      geometry: computeSwarmEdgeGeometry(crampedA, crampedB, { bidirectional: true }),
    };
    const blockedBA: SwarmGraphComputedEdge = {
      id: "b->a",
      sourceId: "b",
      targetId: "a",
      kind: "message",
      count: 4,
      weight: 4,
      lastSeq: 2,
      lastAtMs: 200,
      label: "4",
      badgeWidth: 40,
      badgeHeight: 18,
      bidirectional: true,
      geometry: computeSwarmEdgeGeometry(crampedB, crampedA, { bidirectional: true }),
    };
    const blockedRes = placeSwarmEdgeBadges(
      [blockedAB, blockedBA],
      [crampedA, crampedB, topWall, botWall],
    );
    assert.equal(blockedRes.badges.length, 0);
    assert.equal(blockedRes.collisionSkippedCount, 2);
    assert.deepEqual(blockedRes.detailOnlyEdgeIds, ["a->b", "b->a"]);
  });
});

describe("swarm-graph-model: relations and shared tasks (v0.22.0)", () => {
  const nodes: readonly SwarmGraphNodeInput[] = deepFreeze([
    { id: "root", roleKind: "commander" },
    { id: "lead-1", roleKind: "lead", parentId: "root", taskId: "api" },
    { id: "helper-1", roleKind: "helper", parentId: "lead-1", taskId: "docs" },
    { id: "w-a", roleKind: "worker", parentId: "root", taskId: "tests" },
    { id: "w-b", roleKind: "worker", parentId: "root", taskId: "ui" },
  ]);
  // Shared-task lines run from w-a to w-b, against the first message edge.
  const messages: readonly SwarmGraphEdgeInput[] = deepFreeze([
    { id: "b-to-a", sourceId: "w-b", targetId: "w-a", kind: "message", count: 3, lastSeq: 9, label: "3" },
    { id: "lead-to-a", sourceId: "lead-1", targetId: "w-a", kind: "contract", count: 1, lastSeq: 4, label: "1" },
  ]);

  function share(
    fromAgentId: string,
    toAgentId: string,
    taskId: string,
    claimIds: string[] = [`${taskId}-${fromAgentId}`, `${taskId}-${toAgentId}`],
  ): SwarmCoParticipationEdge {
    return { fromAgentId, toAgentId, taskId, claimIds };
  }

  it("keeps reporting lines, messages, and shared tasks in separate, filterable sources", () => {
    const layout = layoutSwarmGraph(
      [...nodes, { id: "stray", roleKind: "worker", parentId: "gone" }],
      900,
    );
    const parent = buildSwarmGraphParentEdges(layout.nodes);
    // A node whose parent is missing gets no made-up reporting line.
    assert.deepEqual(parent.map((edge) => edge.id).sort(), [
      "lead-1->helper-1:hierarchy",
      "root->lead-1:hierarchy",
      "root->w-a:hierarchy",
      "root->w-b:hierarchy",
    ]);

    const coParticipation = buildSwarmGraphCoParticipationEdges([share("w-a", "w-b", "t1")]);
    const sources = { parent, message: messages, coParticipation };
    assert.deepEqual(SWARM_GRAPH_RELATIONS, ["parent", "message", "coParticipation"]);
    for (const relation of SWARM_GRAPH_RELATIONS) {
      const filtered = filterSwarmGraphEdgesByRelation(sources, relation);
      assert.deepEqual(filtered, sources[relation]);
      assert.ok(filtered.every((edge) => resolveSwarmGraphRelation(edge.kind!) === relation));
    }
    assert.deepEqual(filterSwarmGraphEdgesByRelation(sources, "all"), [
      ...parent,
      ...messages,
      ...coParticipation,
    ]);
    for (const kind of ["peer_wake", "message", "dependency", "contract", "blocker"] as const) {
      assert.equal(resolveSwarmGraphRelation(kind), "message");
    }
  });

  it("merges the server's per-task edges into one undirected line per pair", () => {
    const serverEdges = deepFreeze([
      share("w-b", "w-a", "t2", ["c3", "c4"]),
      share("w-a", "w-b", "t1", ["c1", "c2"]),
      share("w-a", "w-b", "t1", ["c2", "c1"]),
      share("w-a", "lead-1", "t1", ["c1", "c5"]),
    ]);
    const expected = [
      {
        id: "lead-1->w-a:co_participation",
        sourceId: "lead-1",
        targetId: "w-a",
        kind: "co_participation",
        count: 1,
        sharedTaskIds: ["t1"],
        claimIds: ["c1", "c5"],
      },
      {
        id: "w-a->w-b:co_participation",
        sourceId: "w-a",
        targetId: "w-b",
        kind: "co_participation",
        count: 2,
        sharedTaskIds: ["t1", "t2"],
        claimIds: ["c1", "c2", "c3", "c4"],
      },
    ];
    assert.deepEqual(buildSwarmGraphCoParticipationEdges(serverEdges), expected);
    assert.deepEqual(buildSwarmGraphCoParticipationEdges([...serverEdges].reverse()), expected);
    // Older servers don't send the field.
    assert.deepEqual(buildSwarmGraphCoParticipationEdges(undefined), []);
    assert.deepEqual(buildSwarmGraphCoParticipationEdges(null), []);
  });

  it("leaves message edges, badges, and upstream/downstream alone when shared tasks are added", () => {
    const build = (edges: readonly SwarmGraphEdgeInput[]) =>
      buildSwarmGraphModel({
        nodes,
        edges,
        viewportWidth: 900,
        focusNodeId: "w-a",
        layout: { gapX: 140 }, // Room for a badge between neighbors.
      });
    const before = build(messages);
    assert.equal(before.badges.length, 2);

    // Even a labeled line that runs right beside a message edge must not push its badge away.
    const shared = buildSwarmGraphCoParticipationEdges([
      share("w-a", "w-b", "t1"),
      share("w-a", "w-b", "t2"),
      share("w-a", "helper-1", "t1"),
    ]).map((edge) => ({ ...edge, label: `Shared tasks: ${edge.count}` }));
    const after = build([...shared, ...messages]);

    const isMessage = (edge: { readonly kind: string }) => edge.kind !== "co_participation";
    const isMessageBadge = (badge: { readonly edgeId: string }) =>
      messages.some((edge) => edge.id === badge.edgeId);
    assert.equal(after.allEdges.length, messages.length + shared.length);
    assert.equal(after.droppedEdgeCount, 0);
    assert.deepEqual(after.allEdges.filter(isMessage), before.allEdges);
    assert.deepEqual(after.visibleEdges.filter(isMessage), before.visibleEdges);
    assert.deepEqual(after.badges.filter(isMessageBadge), before.badges);
    // Focus can rank a shared-task line above a message, but its label still goes last.
    assert.deepEqual(
      placeSwarmEdgeBadges(
        [...after.visibleEdges.filter((edge) => !isMessage(edge)), ...before.visibleEdges],
        after.nodes,
      ).badges.filter(isMessageBadge),
      placeSwarmEdgeBadges(before.visibleEdges, before.nodes).badges,
    );
    for (const key of [
      "upstreamNodeIds",
      "downstreamNodeIds",
      "incidentEdgeIds",
      "transitiveUpstreamNodeIds",
      "transitiveDownstreamNodeIds",
    ] as const) {
      assert.deepEqual(after.focus[key], before.focus[key], key);
    }
    assert.deepEqual(before.focus.coParticipantNodeIds, []);
    assert.deepEqual(after.focus.coParticipantNodeIds, ["helper-1", "w-b"]);
  });

  it("draws shared-task lines without arrowheads, stepping aside for a single message edge", () => {
    const layout = layoutSwarmGraph(nodes, 900);
    const shared = buildSwarmGraphCoParticipationEdges([share("w-a", "w-b", "t1")]);
    const reply: SwarmGraphEdgeInput = { id: "a-to-b", sourceId: "w-a", targetId: "w-b", kind: "message" };
    const lanes = (edges: readonly SwarmGraphEdgeInput[]) =>
      Object.fromEntries(
        computeSwarmGraphEdges(layout, edges).edges.map((edge) => [edge.id, edge.geometry.lane]),
      );
    const sharedId = "w-a->w-b:co_participation";

    assert.deepEqual(lanes(shared), { [sharedId]: "center" });
    const beside = lanes([messages[0], ...shared]);
    assert.equal(beside["b-to-a"], "center");
    assert.notEqual(beside[sharedId], "center");
    const besideEdges = computeSwarmGraphEdges(layout, [messages[0], ...shared]).edges;
    assert.ok(besideEdges.every((edge) => !edge.bidirectional));
    // Two opposite message edges already use both side lanes.
    const between = lanes([messages[0], reply, ...shared]);
    assert.equal(between[sharedId], "center");
    assert.deepEqual([between["a-to-b"], between["b-to-a"]].sort(), ["negative", "positive"]);

    const { geometry } = computeSwarmGraphEdges(layout, shared).edges[0];
    const [a, b] = [layout.nodeById.get("w-a")!, layout.nodeById.get("w-b")!];
    const gap = Math.abs(a.centerX - b.centerX) - a.width;
    assert.deepEqual(geometry.arrowSegments, []);
    assertApprox(geometry.shaft.width, gap, 1e-6, "the line reaches both nodes");
  });

  it("never spends the edge budget on shared tasks before messages", () => {
    const shared = buildSwarmGraphCoParticipationEdges([
      share("w-a", "w-b", "t1"),
      share("w-a", "w-b", "t2"),
      share("w-a", "w-b", "t3"),
      share("w-a", "w-b", "t4"),
    ]);
    assert.equal(shared[0].count, 4);
    for (const focusNodeId of [null, "w-a"]) {
      const model = buildSwarmGraphModel({
        nodes,
        edges: [...shared, ...messages],
        viewportWidth: 900,
        focusNodeId,
        budgetOverride: { maxVisibleEdges: 2 },
      });
      assert.deepEqual(model.visibleEdges.map((edge) => edge.id).sort(), ["b-to-a", "lead-to-a"]);
      assert.deepEqual(model.hiddenEdges.map((edge) => edge.id), [shared[0].id]);
    }
  });

  it("highlights the focused member's co-participants without following them further", () => {
    const edges = [
      { id: "shared-ab", sourceId: "a", targetId: "b", kind: "co_participation" },
      { id: "shared-bc", sourceId: "b", targetId: "c", kind: "co_participation" },
      { id: "message-db", sourceId: "d", targetId: "b", kind: "message" },
      { id: "message-ae", sourceId: "a", targetId: "e", kind: "message" },
      { id: "shared-ae", sourceId: "a", targetId: "e", kind: "co_participation" },
    ] as const;
    const members = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
    for (const mode of ["direct", "transitive"] as const) {
      const focus = resolveGraphFocus(members, edges, "a", { mode });
      assert.deepEqual(focus.upstreamNodeIds, []);
      assert.deepEqual(focus.downstreamNodeIds, ["e"]);
      assert.deepEqual(focus.incidentEdgeIds, ["message-ae"]);
      assert.deepEqual(focus.coParticipantNodeIds, ["b", "e"]);
      assert.deepEqual(focus.coParticipationEdgeIds, ["shared-ab", "shared-ae"]);
      assert.deepEqual(focus.dimmedNodeIds, ["c", "d"]);
      assert.equal(focus.nodeRoles.b, "co_participant");
      // A message says more about the pair than a shared task does.
      assert.equal(focus.nodeRoles.e, "downstream");
      assert.equal(focus.edgeRoles["shared-ab"], "co_participation");
      assert.equal(focus.edgeRoles["shared-bc"], "dimmed");
      assert.equal(focus.edgeRoles["message-db"], "dimmed");
    }
  });
});

describe("swarm-graph-model: stable topology for the worker pool (v0.22.0)", () => {
  const team = (taskIds: readonly (string | null)[]): readonly SwarmGraphNodeInput[] =>
    deepFreeze([
      { id: "root", agentId: "root", roleKind: "commander" as const },
      ...taskIds.map((taskId, index) => ({
        id: `worker-${index + 1}`,
        agentId: `worker-${index + 1}`,
        roleId: "backend",
        roleKind: "worker" as const,
        parentId: "root",
        taskId,
      })),
    ]);
  const positions = (nodes: readonly SwarmGraphNodeInput[]) =>
    Object.fromEntries(layoutSwarmGraph(nodes, 900).nodes.map(({ id, x, y }) => [id, { x, y }]));

  it("keeps pool workers in place while they switch tasks", () => {
    const before = buildSwarmGraphTopology(team(["t1", "t2", "t3"]), { poolMode: true });
    for (const taskIds of [["t3", "t1", "t2"], ["t9", null, "t2"], [null, null, null]]) {
      const after = buildSwarmGraphTopology(team(taskIds), { poolMode: true });
      assert.equal(after.key, before.key);
      assert.deepEqual(positions(after.nodes), positions(before.nodes));
    }
  });

  it("still lays out by task without the pool", () => {
    const nodes = team(["t1", "t2", "t3"]);
    const switched = team(["t3", "t1", "t2"]);
    const topology = buildSwarmGraphTopology(nodes);
    assert.equal(topology.nodes, nodes);
    assert.notEqual(buildSwarmGraphTopology(switched).key, topology.key);
    assert.notDeepEqual(positions(switched), positions(nodes));
  });

  it("changes the key for a new structure, but not for display data or input order", () => {
    const nodes = team(["t1", "t2"]);
    const [root, first, second] = nodes;
    for (const poolMode of [true, false]) {
      const keyOf = (input: readonly SwarmGraphNodeInput[]) =>
        buildSwarmGraphTopology(input, { poolMode }).key;
      const key = keyOf(nodes);
      assert.equal(
        keyOf([
          { ...second, title: "Renamed", status: "blocked", isBlocked: true, badgeCount: 7 },
          first,
          { ...root, isActive: true },
        ]),
        key,
      );
      const restructured = {
        added: [...nodes, { ...second, id: "worker-9", agentId: "worker-9" }],
        removed: [root, first],
        "new role": [root, first, { ...second, roleId: "qa" }],
        "new role kind": [root, { ...first, roleKind: "lead" as const }, second],
        "new parent": [root, first, { ...second, parentId: "worker-1" }],
      };
      for (const [change, input] of Object.entries(restructured)) {
        assert.notEqual(keyOf(input), key, `${change}, poolMode ${poolMode}`);
      }
    }
  });
});
