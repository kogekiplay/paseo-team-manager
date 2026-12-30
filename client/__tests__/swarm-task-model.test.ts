import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type SwarmPendingReason,
  type SwarmTaskParticipantSummary,
  type WorkspaceSwarmTaskSummary,
  WorkspaceSwarmTaskSummarySchema,
} from "../../shared/contracts.ts";
import { groupDashboardTasks } from "../swarm-dashboard-model.ts";
import {
  buildSwarmTaskCardModel,
  canOpenSwarmAgentSession,
  clearTaskHighlightIfMatching,
  INITIAL_TASK_HIGHLIGHT_STATE,
  navigateToSwarmAgent,
  normalizeTaskDependencies,
  openSwarmDashboardPanel,
  resolveTaskJumpTarget,
  SWARM_DASHBOARD_PANEL_ID,
  type SwarmTaskGroupKey,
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

function makeParticipant(
  id: string,
  status: SwarmTaskParticipantSummary["status"] = "in_progress",
): SwarmTaskParticipantSummary {
  return {
    claimId: `claim-${id}`,
    workerId: `worker-${id}`,
    agentId: `agent-${id}`,
    roleId: "backend",
    workspaceId: `ws-${id}`,
    status,
    updatedAtMs: 1_700_000_000_000,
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

  it("knows whether navigateToSwarmAgent will open the session itself, without opening anything", () => {
    const calls: string[] = [];
    const openAgent = () => {
      calls.push("openAgent");
    };
    const openWorkspace = () => {
      calls.push("openWorkspace");
    };
    const workspaceLayout = {
      open: () => {
        calls.push("workspaceLayout");
        return { tabId: "tab-agent", paneId: "main" };
      },
    };
    const worker = { agentId: "agent-1", currentWorkspaceId: "ws-main" };
    const elsewhere = { ...worker, ownerWorkspaceId: "ws-worktree" };
    for (const [target, capabilities, call, canOpen] of [
      [elsewhere, { openAgent, openWorkspace, workspaceLayout }, "openAgent", true],
      [elsewhere, { openWorkspace, workspaceLayout }, "openWorkspace", false],
      [elsewhere, { workspaceLayout }, null, false],
      [worker, { openAgent, openWorkspace, workspaceLayout }, "openAgent", true],
      [worker, { openWorkspace, workspaceLayout }, "workspaceLayout", true],
      [worker, { openWorkspace }, null, false],
      [{ ...worker, agentId: " " }, { openAgent }, null, false],
      [{ ...worker, ownerNavigable: false }, { openAgent }, null, false],
    ] as const) {
      assert.equal(canOpenSwarmAgentSession(target, capabilities), canOpen);
      assert.deepEqual(calls, []);
      navigateToSwarmAgent(target, capabilities);
      assert.deepEqual(calls.splice(0), call ? [call] : []);
    }
  });

  it("reports a host action that throws, and passes focusHost on to it", () => {
    const calls: unknown[] = [];
    const result = navigateToSwarmAgent(
      {
        agentId: "agent-1",
        ownerWorkspaceId: "ws-worktree",
        currentWorkspaceId: "ws-main",
      },
      {
        openAgent: (input) => {
          calls.push(input);
          throw new Error("host is gone");
        },
        focusHost: false,
      },
    );
    assert.deepEqual(calls, [{ agentId: "agent-1", focusHost: false }]);
    assert.deepEqual(result, {
      ok: false,
      reason: "error",
      agentId: "agent-1",
      workspaceId: "ws-worktree",
      isCrossWorkspace: true,
      detail: "host is gone",
    });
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

describe("swarm-task-model (v0.22.0 task pool and collaboration)", () => {
  // Parsing keeps every fixture within what the RPC can actually deliver.
  const cardFor = (overrides: Partial<WorkspaceSwarmTaskSummary>) =>
    buildSwarmTaskCardModel(
      WorkspaceSwarmTaskSummarySchema.parse(
        makeTask({ taskId: "t-pool", ...overrides }),
      ),
    );
  const collaborationFor = (overrides: Partial<WorkspaceSwarmTaskSummary>) => {
    const { collaboration } = cardFor({
      claimMode: "collaborative",
      ...overrides,
    });
    assert.ok(collaboration);
    return collaboration;
  };

  it("gives legacy exclusive tasks their old group and no pool data in every status", () => {
    const cases: ReadonlyArray<
      [WorkspaceSwarmTaskSummary["status"], SwarmTaskGroupKey]
    > = [
      ["claimed", "active"],
      ["in_progress", "active"],
      ["pending", "pending"],
      ["blocked", "blocked"],
      ["done", "done"],
      ["failed", "done"],
    ];
    for (const [status, group] of cases) {
      assert.deepEqual(cardFor({ status, ownerAgentId: "agent-owner" }), {
        group,
        pendingReason: null,
        priorityBadge: null,
        collaboration: null,
      });
    }
  });

  it("gives exclusive pool tasks a reason and priority but no collaboration data", () => {
    assert.deepEqual(
      cardFor({ claimMode: "exclusive", priority: 5, pendingReason: "ready" }),
      {
        group: "pending",
        pendingReason: "ready",
        priorityBadge: { value: 5, label: "P5" },
        collaboration: null,
      },
    );
  });

  it("exposes every pending reason, and only inside the pending group", () => {
    const reasons: readonly SwarmPendingReason[] = [
      "ready",
      "waiting_dependency",
      "waiting_resource",
      "waiting_role_capacity",
      "waiting_approval",
    ];
    for (const pendingReason of reasons) {
      assert.equal(cardFor({ pendingReason }).pendingReason, pendingReason);
    }
    for (const status of [
      "claimed",
      "in_progress",
      "blocked",
      "done",
      "failed",
    ] as const) {
      const card = cardFor({ status, pendingReason: "ready", priority: 9 });
      assert.equal(card.pendingReason, null);
      assert.equal(card.priorityBadge, null);
    }
  });

  it("labels priorities P0 to P9 and omits the badge when no priority was sent", () => {
    for (let priority = 0; priority <= 9; priority += 1) {
      assert.deepEqual(cardFor({ priority }).priorityBadge, {
        value: priority,
        label: `P${priority}`,
      });
    }
    assert.equal(cardFor({}).priorityBadge, null);
  });

  it("keeps dashboard grouping and order unchanged when tasks carry pool fields", () => {
    const grouped = groupDashboardTasks([
      makeTask({ taskId: "t-low", priority: 0, pendingReason: "ready" }),
      makeTask({
        taskId: "t-collab",
        status: "in_progress",
        claimMode: "collaborative",
      }),
      makeTask({ taskId: "t-legacy" }),
      makeTask({ taskId: "t-blocked", status: "blocked", priority: 9 }),
      makeTask({ taskId: "t-high", priority: 9, pendingReason: "ready" }),
      makeTask({ taskId: "t-claimed", status: "claimed" }),
      makeTask({ taskId: "t-done", status: "done", priority: 1 }),
    ]);
    const expected: Record<SwarmTaskGroupKey, readonly string[]> = {
      active: ["t-collab", "t-claimed"],
      pending: ["t-low", "t-legacy", "t-high"],
      blocked: ["t-blocked"],
      done: ["t-done"],
    };
    for (const group of ["active", "pending", "blocked", "done"] as const) {
      assert.deepEqual(
        grouped[group].map((task) => task.taskId),
        expected[group],
      );
      for (const task of grouped[group]) {
        assert.equal(buildSwarmTaskCardModel(task).group, group);
      }
    }
  });

  it("aggregates a collaborative task and opens a participant's real session", () => {
    const participants = [
      makeParticipant("a", "submitted"),
      makeParticipant("b"),
      makeParticipant("c", "blocked"),
      makeParticipant("d"),
      makeParticipant("e", "claimed"),
    ];
    const collaboration = collaborationFor({
      status: "in_progress",
      settlement: "quorum",
      quorum: 3,
      maxParticipants: 6,
      participantCount: 5,
      submittedCount: 1,
      participants,
    });
    assert.deepEqual(collaboration, {
      participants,
      visibleParticipants: participants.slice(0, 3),
      overflowCount: 2,
      participantCount: 5,
      submittedCount: 1,
      maxParticipants: 6,
      settlement: "quorum",
      quorumTarget: 3,
    });

    const participant = collaboration.visibleParticipants[1]!;
    const opened: unknown[] = [];
    const result = navigateToSwarmAgent(
      {
        agentId: participant.agentId,
        ownerWorkspaceId: participant.workspaceId,
        currentWorkspaceId: "ws-main",
      },
      { openAgent: (input) => opened.push(input) },
    );
    assert.deepEqual(opened, [{ agentId: "agent-b" }]);
    assert.equal(result.workspaceId, "ws-b");
    assert.equal(result.isCrossWorkspace, true);
  });

  it("adds +N only past the third participant", () => {
    const ids = ["a", "b", "c", "d"];
    for (let count = 0; count <= ids.length; count += 1) {
      const collaboration = collaborationFor({
        participants: ids.slice(0, count).map((id) => makeParticipant(id)),
      });
      assert.equal(collaboration.visibleParticipants.length, Math.min(count, 3));
      assert.equal(collaboration.overflowCount, Math.max(count - 3, 0));
    }
  });

  it("keeps working participants visible and leaves failed or revoked seats out of derived counts", () => {
    const collaboration = collaborationFor({
      participants: [
        makeParticipant("a", "failed"),
        makeParticipant("b"),
        makeParticipant("c", "revoked"),
        makeParticipant("d", "submitted"),
        makeParticipant("e", "claimed"),
      ],
    });
    assert.deepEqual(
      collaboration.participants.map((participant) => participant.agentId),
      ["agent-b", "agent-d", "agent-e", "agent-a", "agent-c"],
    );
    assert.deepEqual(
      collaboration.visibleParticipants.map((participant) => participant.agentId),
      ["agent-b", "agent-d", "agent-e"],
    );
    assert.equal(collaboration.overflowCount, 2);
    assert.equal(collaboration.participantCount, 3);
    assert.equal(collaboration.submittedCount, 1);
  });

  it("trusts server counts and includes unlisted participants in +N", () => {
    const collaboration = collaborationFor({
      participantCount: 5,
      submittedCount: 2,
      participants: [makeParticipant("a")],
    });
    assert.equal(collaboration.visibleParticipants.length, 1);
    assert.equal(collaboration.overflowCount, 4);
    assert.equal(collaboration.participantCount, 5);
    assert.equal(collaboration.submittedCount, 2);
  });

  it("resolves how many submissions each settlement policy needs", () => {
    const targetFor = (overrides: Partial<WorkspaceSwarmTaskSummary>) => {
      const { settlement, quorumTarget } = collaborationFor(overrides);
      return { settlement, quorumTarget };
    };
    assert.deepEqual(targetFor({ settlement: "all", maxParticipants: 4 }), {
      settlement: "all",
      quorumTarget: 4,
    });
    assert.deepEqual(
      targetFor({ settlement: "quorum", quorum: 2, maxParticipants: 4 }),
      { settlement: "quorum", quorumTarget: 2 },
    );
    assert.deepEqual(
      targetFor({ settlement: "review", quorum: 3, maxParticipants: 4 }),
      { settlement: "review", quorumTarget: 3 },
    );
    assert.deepEqual(targetFor({ settlement: "review", maxParticipants: 4 }), {
      settlement: "review",
      quorumTarget: 1,
    });
    assert.deepEqual(targetFor({ maxParticipants: 4 }), {
      settlement: "all",
      quorumTarget: 4,
    });
    assert.deepEqual(targetFor({}), { settlement: "all", quorumTarget: null });
  });
});
