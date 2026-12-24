import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowStore } from "../workflow-store.ts";
import { unavailableFreefallAxAdapter } from "../freefall-ax-adapter.ts";
import type { ReusableQaWorkflow } from "../../shared/freefall-workflow.ts";

const enabled = { enabled: true, reuseWorkflows: true };
const workflow: ReusableQaWorkflow = {
  schemaVersion: 1, workflowId: "send", workflowVersion: 1, scopeKey: "workspace", channel: "native-freefall",
  bundleId: "test.fixture", appVersion: "1", pageSignature: "start", preconditions: ["empty"], assertions: ["visible"],
  steps: [{ id: "send", semanticLocator: { role: "AXButton" }, operation: "press", expectedState: "sent", hasSideEffect: true }],
  settlePolicy: { settleMs: 350, framePollMs: 80, frameTimeoutMs: 3000, adaptiveWait: true },
  lastDurationMs: null, successCount: 1, failureCount: 0, lastVerifiedAt: 42, invalidSteps: [],
};
async function temporaryHome(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "qa-workflows-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("official AX fallback cannot resolve or execute an action", async () => {
  const adapter = unavailableFreefallAxAdapter;
  assert.deepEqual(await adapter.probe(), { available: false, reason: "ax-table-unavailable", sameSessionConsistent: false });
  const signal = new AbortController().signal;
  assert.equal(await adapter.snapshot(workflow, signal), null);
  const binding = { sessionId: "s", targetBundleId: "test.fixture", processIdentity: "p", windowId: "w",
    captureMode: "private" as const, tableId: "t", frameSeq: 1 };
  assert.equal(adapter.resolve(workflow.steps, { ...binding, elements: [], signature: "s",
    frameSize: { width: 1, height: 1 } }, binding, []).ok, false);
  assert.equal(await adapter.executeBoundBatch({ binding, signal, lines: [], isCurrent: () => true }), null);
  assert.equal(await adapter.waitForState({ binding, signal, expectedState: "sent", delayMs: 80 }), null);
});

test("disabled and reuse-off calls short-circuit before any disk access", async (t) => {
  const paseoHome = await temporaryHome(t);
  let checks = 0;
  const store = new WorkflowStore({ paseoHome, enabled: () => { checks++; return true; } });
  for (const policy of [{ enabled: false, reuseWorkflows: true }, { enabled: true, reuseWorkflows: false }]) {
    assert.equal(await store.lookup(workflow, policy), null);
    assert.equal(await store.save(workflow, policy), false);
  }
  assert.equal(checks, 0);
  assert.equal(await store.save({ ...workflow, rawTask: "private" }, enabled), false);
  const cancelled = new WorkflowStore({ paseoHome, enabled: () => false });
  assert.equal(await cancelled.save(workflow, enabled), false);
  assert.equal(await cancelled.lookup(workflow, enabled), null);
  assert.deepEqual(await readdir(paseoHome), []);
});

test("serialized atomic writes, private mode, scope isolation and a maximum of 100 unique workflows", async (t) => {
  const paseoHome = await temporaryHome(t);
  const store = new WorkflowStore({ paseoHome });
  const directory = join(paseoHome, "plugin-data", "paseo-team-manager");
  const file = join(directory, "v3", "workflows.v1.json");
  assert.ok((await Promise.all(Array.from({ length: 101 }, (_, i) =>
    store.save({ ...workflow, workflowId: "send-" + i }, enabled)))).every(Boolean));
  await store.flush();
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(directory, "v3")), ["workflows.v1.json"]);
  assert.equal(JSON.parse(await readFile(file, "utf8")).length, 100);
  const other = new WorkflowStore({ directory });
  assert.equal(await other.lookup({ ...workflow, workflowId: "send-0" }, enabled), null);
  const key = { ...workflow, workflowId: "send-100" };
  assert.deepEqual(await other.lookup(key, enabled), { ...key, schemaVersion: 3 });
  for (const change of [{ scopeKey: "other" }, { channel: "simulated" as const }, { appVersion: "2" },
    { pageSignature: "new" }, { workflowVersion: 2 }, { bundleId: "other" }]) {
    assert.equal(await other.lookup({ ...key, ...change }, enabled), null);
  }
});

test("corrupt or polluted workflow files are cache misses and the next valid save repairs the file", async (t) => {
  const directory = await temporaryHome(t);
  const store = new WorkflowStore({ directory });
  const file = join(directory, "workflows.v1.json");
  for (const contents of ["{", "null", JSON.stringify([{ ...workflow, screenshot: "bad" }])]) {
    await writeFile(file, contents);
    assert.equal(await store.lookup(workflow, enabled), null);
  }
  assert.equal(await store.save(workflow, enabled), true);
  assert.deepEqual(await store.lookup(workflow, enabled), { ...workflow, schemaVersion: 3 });
});
