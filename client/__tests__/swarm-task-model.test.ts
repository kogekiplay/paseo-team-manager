import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceSwarmTaskSummary } from "../../shared/contracts.ts";
import {
  clearTaskHighlightIfMatching,
  INITIAL_TASK_HIGHLIGHT_STATE,
  navigateToSwarmAgent,
  normalizeTaskDependencies,
  openSwarmDashboardPanel,
  resolveTaskJumpTarget,
  SWARM_DASHBOARD_PANEL_ID,
  triggerTaskHighlight,
} from "../swarm-task-model.ts";

function makeTask(
  overrides: Partial<WorkspaceSwarmTaskSummary> & { taskId: string },
): WorkspaceSwarmTaskSummary {
  return {
    parentTaskId: null,
    roleId: "backend",
    title: overrides.taskId,
    status: "pending",
    ownerAgentId: null,
    ownerRoleId: null,
    dependsOn: [],
    isolation: "inherit",
    workspaceId: null,
    branchName: null,
    allowLeadSpawn: false,
    waitingOn: null,
    integrationStatus: "none",
    updatedAtMs: 1_700_000_000_000,
    version: 1,
    ...overrides,
  };
}

describe("swarm-task-model (v0.18.0 Wave 2B + Fix Wave 4B)", () => {
  it("normalizes structured waitingRefs, dependsOn, and legacy waitingOn tokens cleanly", () => {
    const boardIds = new Set(["t-api-1", "t-api-2"]);
    const task = makeTask({
      taskId: "t-ui-1",
      dependsOn: ["t-api-1"],
      waitingRefs: [
        { kind: "task", taskId: "t-api-2" },
        { kind: "contract", contractKey: "auth-api", version: 2 },
        { kind: "external", label: "CI approval" },
      ],
    });

    const normalized = normalizeTaskDependencies(task, boardIds);
    assert.deepEqual(
      normalized.map((d) => ({ kind: d.kind, label: d.label })),
      [
        { kind: "task", label: "t-api-2" },
        { kind: "contract", label: "auth-api@v2" },
        { kind: "external", label: "CI approval" },
        { kind: "task", label: "t-api-1" },
      ],
    );

    const legacy = normalizeTaskDependencies(
      makeTask({
        taskId: "t-legacy",
        waitingOn: "task:t-api-1, contract:schema-v1@v3",
      }),
      boardIds,
    );
    assert.deepEqual(
      legacy.map((d) => ({ kind: d.kind, label: d.label })),
      [
        { kind: "task", label: "t-api-1" },
        { kind: "contract", label: "schema-v1@v3" },
      ],
    );
  });

  it("resolves jump targets including finished tasks that require expanding collapsed section", () => {
    const tasks = [
      makeTask({ taskId: "t-active", status: "in_progress" }),
      makeTask({ taskId: "t-blocked", status: "blocked" }),
      makeTask({ taskId: "t-done", status: "done" }),
      makeTask({ taskId: "t-failed", status: "failed" }),
    ];

    const rActive = resolveTaskJumpTarget(tasks, "t-active");
    assert.equal(rActive.found, true);
    assert.equal(rActive.targetGroup, "active");
    assert.equal(rActive.shouldExpandFinished, false);

    const rDone = resolveTaskJumpTarget(tasks, "t-done");
    assert.equal(rDone.found, true);
    assert.equal(rDone.targetGroup, "done");
    assert.equal(rDone.shouldExpandFinished, true);

    const rFailed = resolveTaskJumpTarget(tasks, "t-failed");
    assert.equal(rFailed.found, true);
    assert.equal(rFailed.targetGroup, "done");
    assert.equal(rFailed.shouldExpandFinished, true);

    const rMissing = resolveTaskJumpTarget(tasks, "t-nope");
    assert.equal(rMissing.found, false);
    assert.equal(rMissing.targetGroup, null);
  });

  it("manages monotonic task highlight nonces so overlapping jumps never cancel newer highlights", () => {
    const s1 = triggerTaskHighlight(INITIAL_TASK_HIGHLIGHT_STATE, "t-1");
    assert.equal(s1.taskId, "t-1");
    assert.equal(s1.nonce, 1);

    const s2 = triggerTaskHighlight(s1, "t-2");
    assert.equal(s2.taskId, "t-2");
    assert.equal(s2.nonce, 2);

    // Stale nonce 1 does NOT clear highlight for t-2
    assert.equal(clearTaskHighlightIfMatching(s2, 1), s2);
    // Matching nonce 2 clears highlight
    const cleared = clearTaskHighlightIfMatching(s2, 2);
    assert.equal(cleared.taskId, null);
    assert.equal(cleared.nonce, 2);
  });

  it("P2-7: navigates to task owner using strict SDK 0.22.3 openAgent signature without workspaceId and flags workspace degradation", () => {
    const agentCalls: Array<Record<string, unknown>> = [];
    const workspaceCalls: Array<Record<string, unknown>> = [];

    // 1. Primary path (cross-workspace): openAgent({ agentId, serverId? }) — NEVER passes workspaceId!
    const res1 = navigateToSwarmAgent(
      {
        agentId: "agent-worker-1",
        ownerWorkspaceId: "ws-worktree-1",
        currentWorkspaceId: "ws-main",
      },
      {
        openAgent: (input) =>
          agentCalls.push({ ...(input as Record<string, unknown>) }),
        openWorkspace: (input) =>
          workspaceCalls.push({ ...(input as Record<string, unknown>) }),
        serverId: "host-prod",
      },
    );
    assert.equal(res1.ok, true);
    if (res1.ok) {
      assert.equal(res1.method, "navigation.openAgent");
      assert.equal(res1.degradedToWorkspace, false);
    }
    assert.deepEqual(agentCalls, [
      { agentId: "agent-worker-1", serverId: "host-prod" },
    ]);
    assert.equal("workspaceId" in agentCalls[0]!, false);

    // 2. Fallback to openWorkspace when openAgent is unavailable -> marks degradedToWorkspace: true
    const res2 = navigateToSwarmAgent(
      {
        agentId: "agent-worker-2",
        ownerWorkspaceId: "ws-worktree-2",
        currentWorkspaceId: "ws-main",
      },
      {
        openWorkspace: (input) =>
          workspaceCalls.push({ ...(input as Record<string, unknown>) }),
        serverId: "host-prod",
      },
    );
    assert.equal(res2.ok, true);
    if (res2.ok) {
      assert.equal(res2.method, "navigation.openWorkspace");
      assert.equal(res2.degradedToWorkspace, true);
    }
    assert.deepEqual(workspaceCalls, [
      { workspaceId: "ws-worktree-2", serverId: "host-prod" },
    ]);

    // 3. Fallback to workspaceLayout.open when navigation actions are absent
    const layoutCalls: Array<{ target: unknown; options: unknown }> = [];
    const res3 = navigateToSwarmAgent(
      {
        agentId: "agent-worker-3",
        ownerWorkspaceId: null,
        currentWorkspaceId: "ws-main",
      },
      {
        workspaceLayout: {
          open: (target, options) => {
            layoutCalls.push({ target, options });
            return { tabId: "tab-agent-3", paneId: "main" };
          },
        },
      },
    );
    assert.equal(res3.ok, true);
    if (res3.ok) {
      assert.equal(res3.method, "workspaceLayout.open");
      assert.equal(res3.degradedToWorkspace, false);
    }
    assert.equal(layoutCalls.length, 1);

    // 4. Missing owner agentId fails cleanly
    const resMissing = navigateToSwarmAgent(
      { agentId: "   ", currentWorkspaceId: "ws-main" },
      { openAgent: () => {} },
    );
    assert.equal(resMissing.ok, false);
    if (!resMissing.ok) {
      assert.equal(resMissing.reason, "missing_agent");
    }

    // 5. No navigation capability fails cleanly
    const resUnavailable = navigateToSwarmAgent(
      { agentId: "agent-worker-4", currentWorkspaceId: "ws-main" },
      {},
    );
    assert.equal(resUnavailable.ok, false);
    if (!resUnavailable.ok) {
      assert.equal(resUnavailable.reason, "navigation_unavailable");
    }
  });

  it("P2-5: opens Swarm Dashboard panel via workspaceLayout.open with flat params including contractKey and contractVersion", () => {
    const calls: Array<{ target: unknown; options: unknown }> = [];
    const res = openSwarmDashboardPanel(
      {
        open: (target, options) => {
          calls.push({ target, options });
          return { tabId: "tab-dash", paneId: "main" };
        },
      },
      {
        agentId: "cmd-root-1",
        taskId: "t-7",
        tab: "collaboration",
        contractKey: "auth-api",
        contractVersion: 3,
      },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(calls[0]?.target, {
      panelId: SWARM_DASHBOARD_PANEL_ID,
      params: {
        agentId: "cmd-root-1",
        taskId: "t-7",
        tab: "collaboration",
        contractKey: "auth-api",
        contractVersion: 3,
      },
    });

    const fail = openSwarmDashboardPanel(null, { agentId: "cmd-root-1" });
    assert.equal(fail.ok, false);
  });
});
