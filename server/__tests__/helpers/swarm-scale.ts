import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { success, swarmHost } from "./swarm-host.ts";

export async function runScale(t: TestContext, count: number) {
  const host = await swarmHost(t, { concurrency: count, pageSize: count / 2, timers: t.mock.timers });
  const claims = await host.start(count);
  assert.equal(new Set(claims.map(claim => claim.agentId)).size, count);
  assert.equal(new Set(claims.map(claim => claim.taskId)).size, count);
  const active = success(await host.board({ action: "read" }));
  for (const [index, claim] of claims.entries()) {
    success(await host.board({
      action: "update", status: "done", taskId: claim.taskId, claimId: claim.claimId,
      operationId: "finish-" + index, expectedVersion: claim.version, evidence: "verified",
    }, host.agent(index)));
  }
  const read = success(await host.board({ action: "read" }));
  const full = success(await host.board({ action: "read", includeCompleted: true }));
  const { saved, bytes } = await host.snapshot();
  assert.equal(saved.board.tasks.filter(task => task.status === "done").length, count);
  assert.ok("tasks" in active && active.tasks.length === count);
  assert.ok("tasks" in full && full.tasks.length === count);
  const metrics = {
    scans: host.scans(), pages: host.calls.get("agents.list")!, writes: host.writes(), bytes,
    activeReadBytes: Buffer.byteLength(JSON.stringify(active)),
    readBytes: Buffer.byteLength(JSON.stringify(read)), fullReadBytes: Buffer.byteLength(JSON.stringify(full)),
  };
  t.diagnostic(JSON.stringify(metrics));
  assert.ok(metrics.scans > 0 && metrics.scans <= 16 * count);
  assert.ok(metrics.pages > metrics.scans && metrics.pages <= 48 * count);
  assert.ok(metrics.writes >= 2 * count && metrics.writes <= 12 * count);
  assert.ok(bytes < count * 12 * 1024);
  assert.ok(metrics.activeReadBytes < count * 4 * 1024);
  assert.ok(metrics.readBytes < count * 2 * 1024 && metrics.fullReadBytes < count * 4 * 1024);
  await host.verify();
}
