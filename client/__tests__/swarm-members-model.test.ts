import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { defineTranslations } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import type {
  SwarmDashboardGraph,
  SwarmDashboardMember,
  SwarmDashboardOtherAgent,
  SwarmDashboardProjectionV1,
  SwarmPoolWorkerSummary,
  SwarmTaskParticipantSummary,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import {
  swarmPoolMutateInputSchema,
  SwarmPoolProjectionSchema,
  WorkspaceSwarmTaskSummarySchema,
} from "../../shared/contracts.ts";
import { PoolWorkerStateSchema } from "../../shared/swarm-worker-pool.ts";
import { buildSwarmDashboardAgentDisplayPartsMap } from "../swarm-dashboard-model.ts";
import {
  buildMemberInteractionStatsMap,
  buildOfficialMembersModel,
  buildOtherAgentsModel,
  buildSwarmHeaderMetricsSummary,
  buildSwarmPoolScaleInput,
  resolveMemberStatusBadge,
  resolveOtherAgentStatusBadge,
} from "../swarm-members-model.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const LOCALES_DIR = path.join(REPO_ROOT, "client", "locales");

type LocaleMap = Map<string, string>;

function flattenLocaleResource(
  obj: Record<string, unknown>,
  prefix = "",
  out: LocaleMap = new Map(),
): LocaleMap {
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out.set(fullKey, value);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      flattenLocaleResource(value as Record<string, unknown>, fullKey, out);
    }
  }
  return out;
}

function extractDoubleBracePlaceholders(template: string): string[] {
  const names: string[] = [];
  const re = /\{\{([a-zA-Z0-9_]+)\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(template)) !== null) {
    if (match[1]) names.push(match[1]);
  }
  return names.sort();
}

function makeTask(
  overrides: Partial<WorkspaceSwarmTaskSummary> & { readonly taskId: string },
): WorkspaceSwarmTaskSummary {
  return {
    parentTaskId: null,
    roleId: "backend",
    title: `Task ${overrides.taskId}`,
    status: "in_progress",
    ownerAgentId: null,
    ownerRoleId: null,
    dependsOn: [],
    isolation: "inherit",
    workspaceId: "ws-main",
    branchName: null,
    allowLeadSpawn: false,
    waitingOn: null,
    integrationStatus: "none",
    updatedAtMs: 1_700_000_000_000,
    version: 1,
    ...overrides,
  };
}

function makeBoard(overrides?: Partial<WorkspaceSwarmBoardSummary>): WorkspaceSwarmBoardSummary {
  return {
    runId: "run-20",
    generation: 2,
    status: "active",
    revision: 15,
    eventSeq: 30,
    evictedThroughSeq: 0,
    maxDepth: 2,
    authoritativeCapacity: {
      totalCap: 8,
      totalRunning: 4,
      totalStandby: 2,
      totalReserved: 1,
      totalPendingWakeup: 1,
      totalAvailableSlots: 2,
      capacityKnown: true,
      overSubscribedBy: 0,
      byRole: {},
    },
    counts: {
      total: 5,
      pending: 1,
      claimed: 1,
      inProgress: 1,
      blocked: 1,
      done: 1,
      failed: 0,
      cancelled: 0,
    },
    tasks: [],
    recentMessages: [],
    watchdog: {
      evaluatedAtMs: 1_700_000_000_000,
      warnings: [],
      warningCount: 0,
      errorCount: 0,
      nextDeadlineMs: null,
      bottleneckReason: "none",
      recommendedAction: "none",
    },
    ...overrides,
  };
}

describe("swarm-members-model (v0.20.0 Wave 2A)", () => {
  it("groups Root Commander first, Leads with indented Helpers underneath, direct Workers, and preserves orphan Helpers deterministically", () => {
    const members: SwarmDashboardMember[] = [
      // Deliberately shuffled input order
      {
        agentId: "helper-b",
        roleId: "frontend",
        roleKind: "helper",
        parentAgentId: "lead-fe",
        taskId: "t-sub-b",
        status: "idle",
        pendingWakeup: true,
        agentWorkspaceId: "ws-wt-2",
        navigable: true,
      },
      {
        agentId: "worker-be",
        roleId: "backend",
        roleKind: "worker",
        parentAgentId: "cmd-root",
        taskId: "t-api",
        status: "error",
        pendingWakeup: false,
        agentWorkspaceId: "ws-main",
        navigable: true,
      },
      {
        agentId: "helper-a",
        roleId: "frontend",
        roleKind: "helper",
        parentAgentId: "lead-fe",
        taskId: "t-sub-a",
        status: "running",
        pendingWakeup: false,
        agentWorkspaceId: "ws-main",
        navigable: true,
      },
      {
        agentId: "lead-fe",
        roleId: "frontend",
        roleKind: "lead",
        parentAgentId: "cmd-root",
        taskId: "t-fe",
        status: "initializing",
        pendingWakeup: false,
        agentWorkspaceId: "ws-main",
        navigable: true,
      },
      {
        agentId: "helper-orphan",
        roleId: "qa",
        roleKind: "helper",
        parentAgentId: "missing-lead",
        taskId: null,
        status: "idle",
        pendingWakeup: false,
        agentWorkspaceId: null,
        navigable: false,
      },
      {
        agentId: "cmd-root",
        roleId: "commander",
        roleKind: "commander",
        parentAgentId: null,
        taskId: null,
        status: "running",
        pendingWakeup: false,
        agentWorkspaceId: "ws-main",
        navigable: true,
      },
    ];

    const tasks = [
      makeTask({ taskId: "t-fe", title: "Frontend Shell", ownerAgentId: "lead-fe", status: "in_progress" }),
      makeTask({ taskId: "t-api", title: "API Endpoints", ownerAgentId: "worker-be", status: "blocked" }),
      makeTask({ taskId: "t-sub-a", title: "Board Feed", ownerAgentId: "helper-a", status: "in_progress" }),
      makeTask({ taskId: "t-sub-b", title: "Members List", ownerAgentId: "helper-b", status: "claimed" }),
    ];

    const graph: SwarmDashboardGraph = {
      edges: [
        { fromAgentId: "cmd-root", toAgentId: "lead-fe", count: 4, lastRevision: 10 },
        { fromAgentId: "cmd-root", toAgentId: "worker-be", count: 3, lastRevision: 9 },
        { fromAgentId: "lead-fe", toAgentId: "helper-a", count: 2, lastRevision: 11 },
        { fromAgentId: "helper-a", toAgentId: "lead-fe", count: 1, lastRevision: 12 },
      ],
      rootAnnouncementCount: 2,
      retainedMessageCount: 12,
      evictedThroughRevision: 0,
      edgesTruncated: false,
    };

    const board = makeBoard({
      tasks,
      agentTitles: [
        { agentId: "helper-a", title: "[frontend] Subtask Worker" },
        { agentId: "helper-b", title: "[frontend] Subtask Worker" },
        { agentId: "cmd-root", title: "Commander" },
      ],
    });
    const displayMap = buildSwarmDashboardAgentDisplayPartsMap(board);

    const model = buildOfficialMembersModel({
      members,
      rootCommanderId: "cmd-root",
      tasks,
      graph,
      currentWorkspaceId: "ws-main",
      agentDisplayMap: displayMap,
    });

    assert.equal(model.commander?.agentId, "cmd-root");
    assert.equal(model.commander?.isRootCommander, true);
    assert.equal(model.commander?.iconName, "Crown");
    assert.equal(model.leadGroups.length, 1);
    assert.equal(model.leadGroups[0]?.lead.agentId, "lead-fe");
    assert.deepEqual(
      model.leadGroups[0]?.helpers.map((h) => h.agentId),
      ["helper-a", "helper-b"],
    );
    assert.deepEqual(
      model.orderedRows.map((r) => [r.agentId, r.indentLevel, r.isOrphanHelper]),
      [
        ["cmd-root", 0, false],
        ["lead-fe", 0, false],
        ["helper-a", 1, false],
        ["helper-b", 1, false],
        ["worker-be", 0, false],
        ["helper-orphan", 0, true],
      ],
    );

    // Status badges cover all 5 states
    assert.equal(model.byAgentId.get("cmd-root")?.statusBadge, "running");
    assert.equal(model.byAgentId.get("lead-fe")?.statusBadge, "initializing");
    assert.equal(model.byAgentId.get("helper-b")?.statusBadge, "pendingWakeup");
    assert.equal(model.byAgentId.get("worker-be")?.statusBadge, "error");
    assert.equal(model.byAgentId.get("helper-orphan")?.statusBadge, "idle");

    // Cross-workspace & navigability
    assert.equal(model.byAgentId.get("helper-b")?.isCrossWorkspace, true);
    assert.equal(model.byAgentId.get("helper-b")?.navigable, true);
    assert.equal(model.byAgentId.get("helper-a")?.isCrossWorkspace, false);
    assert.equal(model.byAgentId.get("helper-orphan")?.navigable, false);

    // Task binding
    assert.equal(model.byAgentId.get("worker-be")?.taskId, "t-api");
    assert.equal(model.byAgentId.get("worker-be")?.taskTitle, "API Endpoints");
    assert.equal(model.byAgentId.get("worker-be")?.taskStatus, "blocked");

    // Same-title Helpers receive distinct disambiguators
    const dispA = model.byAgentId.get("helper-a")?.display;
    const dispB = model.byAgentId.get("helper-b")?.display;
    assert.ok(dispA?.disambiguator && dispB?.disambiguator);
    assert.notEqual(dispA.fullLabel, dispB.fullLabel);

    // Interaction counts from graph.edges
    assert.equal(model.interactionsDegraded, false);
    assert.equal(model.interactionsSource, "graph");
    assert.equal(model.byAgentId.get("cmd-root")?.interactions.outgoingCount, 7);
    assert.equal(model.byAgentId.get("cmd-root")?.interactions.incomingCount, 0);
    assert.equal(model.byAgentId.get("lead-fe")?.interactions.incomingCount, 5);
    assert.equal(model.byAgentId.get("lead-fe")?.interactions.outgoingCount, 2);
    assert.equal(model.byAgentId.get("lead-fe")?.interactions.incomingPeerCount, 2);
  });

  it("degrades interaction counts to recentMessages when graph is absent (legacy server) and ignores duplicates/self-loops", () => {
    const recentMessages: WorkspaceSwarmMessageSummary[] = [
      {
        messageId: "message-1",
        kind: "finding",
        fromAgentId: "cmd-root",
        fromRoleId: "commander",
        toAgentId: "be-1",
        toRoleId: "backend",
        taskId: "t1",
        body: "Start API",
        createdAtMs: 1_700_000_000_000,
      },
      // Duplicate messageId ignored
      {
        messageId: "message-1",
        kind: "finding",
        fromAgentId: "cmd-root",
        fromRoleId: "commander",
        toAgentId: "be-1",
        toRoleId: "backend",
        taskId: "t1",
        body: "Start API",
        createdAtMs: 1_700_000_000_000,
      },
      // Self-loop ignored
      {
        messageId: "message-2",
        kind: "finding",
        fromAgentId: "be-1",
        fromRoleId: "backend",
        toAgentId: "be-1",
        toRoleId: "backend",
        taskId: "t1",
        body: "Note to self",
        createdAtMs: 1_700_000_000_100,
      },
      // Broadcast (no toAgentId) does not add directed edge
      {
        messageId: "message-3",
        kind: "finding",
        fromAgentId: "cmd-root",
        fromRoleId: "commander",
        toAgentId: null,
        toRoleId: null,
        taskId: null,
        body: "Broadcast",
        createdAtMs: 1_700_000_000_200,
      },
    ];

    const summary = buildMemberInteractionStatsMap(null, recentMessages);
    assert.equal(summary.degraded, true);
    assert.equal(summary.source, "recent_messages_fallback");
    assert.equal(summary.byAgentId.get("cmd-root")?.outgoingCount, 1);
    assert.equal(summary.byAgentId.get("be-1")?.incomingCount, 1);
    assert.equal(summary.byAgentId.get("be-1")?.outgoingCount, 0);
  });

  it("sorts off-board otherAgents strictly by running -> initializing -> pendingWakeup -> idle + stable agentId and enforces strict isolation", () => {
    const otherAgents: SwarmDashboardOtherAgent[] = [
      {
        agentId: "sub-idle-b",
        roleId: "advisor",
        status: "idle",
        pendingWakeup: false,
        agentWorkspaceId: "ws-main",
        navigable: true,
      },
      {
        agentId: "sub-idle-a",
        roleId: "advisor",
        status: "idle",
        pendingWakeup: false,
        agentWorkspaceId: "ws-other",
        navigable: true,
      },
      {
        agentId: "sub-wake-1",
        roleId: "backend",
        status: "idle",
        pendingWakeup: true,
        agentWorkspaceId: "ws-main",
        navigable: true,
      },
      {
        agentId: "sub-init-1",
        roleId: "frontend",
        status: "initializing",
        pendingWakeup: false,
        agentWorkspaceId: "ws-main",
        navigable: false,
      },
      {
        agentId: "sub-run-z",
        roleId: "backend",
        status: "running",
        pendingWakeup: false,
        agentWorkspaceId: "ws-wt-9",
        navigable: true,
      },
      {
        agentId: "sub-run-a",
        roleId: null,
        status: "running",
        pendingWakeup: false,
        agentWorkspaceId: null,
        navigable: false,
      },
      // Defense-in-depth: official member or root leaked in input MUST be excluded
      {
        agentId: "official-worker-1",
        roleId: "backend",
        status: "running",
        pendingWakeup: false,
        agentWorkspaceId: "ws-main",
        navigable: true,
      },
      {
        agentId: "cmd-root",
        roleId: "commander",
        status: "running",
        pendingWakeup: false,
        agentWorkspaceId: "ws-main",
        navigable: true,
      },
    ];

    const model = buildOtherAgentsModel({
      otherAgents,
      rootCommanderId: "cmd-root",
      officialMemberIds: new Set(["cmd-root", "official-worker-1"]),
      currentWorkspaceId: "ws-main",
      previewLimit: 3,
    });

    assert.deepEqual(
      model.items.map((a) => [a.agentId, a.statusBadge]),
      [
        ["sub-run-a", "running"],
        ["sub-run-z", "running"],
        ["sub-init-1", "initializing"],
        ["sub-wake-1", "pendingWakeup"],
        ["sub-idle-a", "idle"],
        ["sub-idle-b", "idle"],
      ],
    );

    // Strict isolation flags on every item
    for (const item of model.items) {
      assert.equal(item.isBoardMember, false);
      assert.equal(item.canDispatch, false);
      assert.equal("taskId" in item, false);
      assert.equal("roleKind" in item, false);
    }

    // Capacity usage: running (2) + initializing (1) + pendingWakeup (1) = 4; idle (2) do NOT consume slot
    assert.equal(model.capacityUsingCount, 4);
    assert.equal(model.items.find((i) => i.agentId === "sub-idle-a")?.consumesCapacitySlot, false);
    assert.equal(model.items.find((i) => i.agentId === "sub-wake-1")?.consumesCapacitySlot, true);

    // Cross-workspace & navigability
    assert.equal(model.items.find((i) => i.agentId === "sub-run-z")?.isCrossWorkspace, true);
    assert.equal(model.items.find((i) => i.agentId === "sub-run-z")?.navigable, true);
    assert.equal(model.items.find((i) => i.agentId === "sub-run-a")?.navigable, false);
    assert.equal(model.items.find((i) => i.agentId === "sub-init-1")?.navigable, false);

    // Overview 3-item preview + overflow count
    assert.equal(model.previewItems.length, 3);
    assert.equal(model.hasOverflow, true);
    assert.equal(model.overflowCount, 3);

    // Status badge helpers
    assert.equal(resolveMemberStatusBadge("error", true), "error");
    assert.equal(resolveOtherAgentStatusBadge("idle", true), "pendingWakeup");
  });

  it("computes header metrics with strict separation of official vs otherAgents and reads authoritativeCapacity across active and empty runs", () => {
    const board = makeBoard({
      recentMessages: [
        {
          messageId: "message-1",
          kind: "finding",
          fromAgentId: "cmd-root",
          fromRoleId: "commander",
          toAgentId: "w-1",
          toRoleId: "backend",
          taskId: "t1",
          body: "hello",
          createdAtMs: 1_700_000_000_000,
        },
      ],
    });
    const dashboard: SwarmDashboardProjectionV1 = {
      version: 1,
      rootCommanderId: "cmd-root",
      runId: "run-20",
      generation: 2,
      revision: 15,
      members: [
        {
          agentId: "cmd-root",
          roleId: "commander",
          roleKind: "commander",
          parentAgentId: null,
          taskId: null,
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-main",
          navigable: true,
        },
        {
          agentId: "w-1",
          roleId: "backend",
          roleKind: "worker",
          parentAgentId: "cmd-root",
          taskId: "t1",
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-main",
          navigable: true,
        },
      ],
      otherAgents: [
        {
          agentId: "off-1",
          roleId: "backend",
          status: "running",
          pendingWakeup: false,
          agentWorkspaceId: "ws-main",
          navigable: true,
        },
        {
          agentId: "off-2",
          roleId: "advisor",
          status: "idle",
          pendingWakeup: false,
          agentWorkspaceId: "ws-main",
          navigable: true,
        },
        {
          agentId: "off-3",
          roleId: "qa",
          status: "idle",
          pendingWakeup: true,
          agentWorkspaceId: "ws-main",
          navigable: true,
        },
      ],
      messageRoutes: [],
      graph: {
        edges: [],
        rootAnnouncementCount: 0,
        retainedMessageCount: 1,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
      membersTotal: 2,
      otherAgentsTotal: 3,
      truncated: false,
      directoryComplete: true,
    };

    const activeMetrics = buildSwarmHeaderMetricsSummary({ board, dashboard });
    // Strictly separated: 2 official, 3 off-board (never 5!)
    assert.equal(activeMetrics.officialMemberCount, 2);
    assert.equal(activeMetrics.otherAgentCount, 3);
    assert.equal(activeMetrics.otherAgentCapacityUsingCount, 2);
    assert.equal(activeMetrics.visibleMessageCount, 1);
    assert.equal(activeMetrics.tasks.total, 5);
    assert.equal(activeMetrics.tasks.done, 1);
    assert.equal(activeMetrics.tasks.active, 2); // claimed + inProgress
    assert.equal(activeMetrics.tasks.blocked, 1);
    assert.equal(activeMetrics.tasks.completionPercent, 20);
    assert.equal(activeMetrics.capacity.known, true);
    assert.equal(activeMetrics.capacity.totalCap, 8);
    assert.equal(activeMetrics.capacity.running, 4);
    assert.equal(activeMetrics.capacity.reserved, 1);
    assert.equal(activeMetrics.capacity.pendingWakeup, 1);
    assert.equal(activeMetrics.capacity.availableSlots, 2);
    assert.equal(activeMetrics.memberCountsDegraded, false);

    // Empty run with off-board agents + top-level authoritativeCapacity
    const emptyRunDashboard: SwarmDashboardProjectionV1 = {
      ...dashboard,
      runId: null,
      generation: 0,
      revision: 0,
      members: [],
      membersTotal: 0,
      graph: {
        edges: [],
        rootAnnouncementCount: 0,
        retainedMessageCount: 0,
        evictedThroughRevision: 0,
        edgesTruncated: false,
      },
    };
    const emptyMetrics = buildSwarmHeaderMetricsSummary({
      board: null,
      dashboard: emptyRunDashboard,
      authoritativeCapacity: {
        totalCap: 6,
        totalRunning: 1,
        totalStandby: 1,
        totalReserved: 0,
        totalPendingWakeup: 1,
        totalAvailableSlots: 4,
        capacityKnown: true,
        overSubscribedBy: 0,
        byRole: {},
      },
    });
    assert.equal(emptyMetrics.hasActiveRun, false);
    assert.equal(emptyMetrics.officialMemberCount, 0);
    assert.equal(emptyMetrics.otherAgentCount, 3);
    assert.equal(emptyMetrics.tasks.total, 0);
    assert.equal(emptyMetrics.capacity.availableSlots, 4);

    // Legacy server without dashboard projection
    const legacyMetrics = buildSwarmHeaderMetricsSummary({ board, dashboard: null });
    assert.equal(legacyMetrics.memberCountsDegraded, true);
    assert.equal(legacyMetrics.otherAgentCount, 0);
  });

  it("enforces 100% bilingual parity, double-brace {{var}} placeholders, zero em-dashes in en, and exact §5.3 copy across swarm.*.json", () => {
    const enRaw = JSON.parse(
      fs.readFileSync(path.join(LOCALES_DIR, "swarm.en.json"), "utf8"),
    ) as Record<string, unknown>;
    const zhRaw = JSON.parse(
      fs.readFileSync(path.join(LOCALES_DIR, "swarm.zh-CN.json"), "utf8"),
    ) as Record<string, unknown>;

    const enMap = flattenLocaleResource(enRaw);
    const zhMap = flattenLocaleResource(zhRaw);

    assert.deepEqual([...enMap.keys()].sort(), [...zhMap.keys()].sort());

    const singleBraceRe = /(?<!\{)\{[a-zA-Z0-9_]+\}(?!\})/g;
    for (const [key, enVal] of enMap) {
      const zhVal = zhMap.get(key);
      assert.ok(zhVal !== undefined && zhVal.trim().length > 0, `Missing/empty zh-CN key: ${key}`);
      assert.ok(enVal.trim().length > 0, `Empty en key: ${key}`);
      assert.equal(
        enVal.includes("—"),
        false,
        `swarm.en.json key "${key}" must not contain em-dash (—)`,
      );
      assert.deepEqual(
        [...enVal.matchAll(singleBraceRe)],
        [],
        `Single-brace placeholder in swarm.en.json "${key}"`,
      );
      assert.deepEqual(
        [...zhVal.matchAll(singleBraceRe)],
        [],
        `Single-brace placeholder in swarm.zh-CN.json "${key}"`,
      );
      assert.deepEqual(
        extractDoubleBracePlaceholders(zhVal),
        extractDoubleBracePlaceholders(enVal),
        `Placeholder mismatch for "${key}"`,
      );
    }

    // Exact Blueprint §5.3 + Wave 5C P2-1 capacity wording (running, initializing, pending wake-up)
    assert.equal(
      enMap.get("members.otherAgentsDescription"),
      "These sessions belong to this commander and are outside the current task board. Running, initializing, and pending wake-up sessions use team capacity.",
    );
    assert.equal(
      zhMap.get("members.otherAgentsDescription"),
      "这些会话由当前指挥管理，尚未加入本轮任务板。运行中、初始化中和等待唤醒的会话会占用团队并发额度。",
    );

    // Required 4-tab and new namespaces present
    for (const requiredKey of [
      "dashboard.tabOverview",
      "dashboard.tabMessagesBoard",
      "dashboard.tabBoardWithCount",
      "dashboard.tabMembers",
      "dashboard.tabMembersWithCount",
      "dashboard.tabGraph",
      "board.searchPlaceholder",
      "board.privateMessagePlaceholder",
      "board.jumpClearedFiltersBanner",
      "board.restoreFilterAction",
      "board.outOfWindowNotice",
      "members.otherAgentsTitle",
      "members.otherAgentsDescription",
      "members.crossWorkspaceOpenHint",
      "graph.announcementPill",
      "graph.announcementExplainBody",
      "graph.windowScopeLabel",
      "graph.edgesBudgetCollapsedNotice",
    ]) {
      assert.ok(enMap.has(requiredKey), `Missing required en key: ${requiredKey}`);
      assert.ok(zhMap.has(requiredKey), `Missing required zh-CN key: ${requiredKey}`);
    }

    // Verify every interpolated key renders cleanly through Paseo SDK PluginTranslationRuntime
    const bundle = defineTranslations({
      resources: {
        en: enRaw as Record<string, never>,
        "zh-CN": zhRaw as Record<string, never>,
      },
    });
    let locale: "en" | "zh-CN" = "en";
    const listeners = new Set<() => void>();
    const runtime = new PluginTranslationRuntime({
      getLocale: () => locale,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    try {
      for (const targetLocale of ["en", "zh-CN"] as const) {
        locale = targetLocale;
        for (const listener of listeners) listener();
        for (const [key, template] of enMap) {
          const vars = extractDoubleBracePlaceholders(template);
          if (vars.length === 0) continue;
          const params: Record<string, string | number> = {};
          for (const v of vars) params[v] = `v_${v}`;
          const out = (
            runtime.t as (
              m: typeof bundle,
              k: string,
              opts?: Record<string, string | number>,
            ) => string
          )(bundle, key, params);
          assert.equal(
            out.includes("{") || out.includes("}"),
            false,
            `Uninterpolated brace in [${targetLocale}] "${key}": ${out}`,
          );
          for (const v of vars) {
            assert.ok(
              out.includes(`v_${v}`),
              `Missing interpolated value for "${v}" in [${targetLocale}] "${key}": ${out}`,
            );
          }
        }
      }
    } finally {
      runtime.dispose();
    }
  });

  it("P2-1: prefers authoritative otherAgentsActiveCount when truncated (>96) and falls back cleanly on legacy servers", () => {
    const mkOther = (
      overrides: Partial<SwarmDashboardOtherAgent> & { agentId: string },
    ): SwarmDashboardOtherAgent => ({
      roleId: "worker",
      status: "running",
      pendingWakeup: false,
      agentWorkspaceId: "ws-main",
      navigable: true,
      ...overrides,
    });
    const truncated96: SwarmDashboardOtherAgent[] = Array.from(
      { length: 96 },
      (_, idx) =>
        mkOther({
          agentId: `off-run-${String(idx).padStart(3, "0")}`,
          status: idx < 80 ? "running" : "initializing",
          pendingWakeup: false,
        }),
    );

    const withAuthoritative = buildOtherAgentsModel({
      otherAgents: truncated96,
      otherAgentsTotal: 120,
      otherAgentsActiveCount: 120,
      truncated: true,
    });
    assert.equal(withAuthoritative.count, 96);
    assert.equal(withAuthoritative.totalCount, 120);
    assert.equal(withAuthoritative.activeCount, 120);
    assert.equal(withAuthoritative.capacityUsingCount, 120);
    assert.equal(withAuthoritative.truncated, true);

    const legacyFallback = buildOtherAgentsModel({
      otherAgents: [
        mkOther({ agentId: "a1", status: "running", pendingWakeup: false }),
        mkOther({ agentId: "a2", status: "initializing", pendingWakeup: false }),
        mkOther({ agentId: "a3", status: "idle", pendingWakeup: true }),
        mkOther({ agentId: "a4", status: "idle", pendingWakeup: false }),
      ],
      otherAgentsTotal: 4,
    });
    assert.equal(legacyFallback.activeCount, 3);
    assert.equal(legacyFallback.capacityUsingCount, 3);

    // R2-3-P2-1: 96 running + 1 truncated idle pendingWakeup -> authoritative 97 without double counting
    const truncated96Running: SwarmDashboardOtherAgent[] = Array.from(
      { length: 96 },
      (_, idx) =>
        mkOther({
          agentId: `off-only-run-${String(idx).padStart(3, "0")}`,
          status: "running",
          pendingWakeup: false,
        }),
    );
    const model97 = buildOtherAgentsModel({
      otherAgents: truncated96Running,
      otherAgentsTotal: 97,
      otherAgentsActiveCount: 97,
      truncated: true,
    });
    assert.equal(model97.count, 96);
    assert.equal(model97.totalCount, 97);
    assert.equal(model97.activeCount, 97);
    assert.equal(model97.capacityUsingCount, 97);

    // Non-truncated mixed case with authoritative otherAgentsActiveCount must NOT double-count pendingWakeup
    const mixedNoDoubleCount = buildOtherAgentsModel({
      otherAgents: [
        mkOther({ agentId: "m1", status: "running", pendingWakeup: false }),
        mkOther({ agentId: "m2", status: "idle", pendingWakeup: true }),
        mkOther({ agentId: "m3", status: "idle", pendingWakeup: false }),
      ],
      otherAgentsTotal: 3,
      otherAgentsActiveCount: 2,
    });
    assert.equal(mixedNoDoubleCount.activeCount, 2);
    assert.equal(mixedNoDoubleCount.capacityUsingCount, 2);

    const truncatedDashboard97: SwarmDashboardProjectionV1 = {
      version: 1,
      rootCommanderId: "cmd-root",
      runId: "run-1",
      generation: 1,
      revision: 1,
      directoryComplete: true,
      truncated: true,
      members: [],
      membersTotal: 0,
      otherAgents: truncated96Running,
      otherAgentsTotal: 97,
      otherAgentsActiveCount: 97,
      messageRoutes: [],
      graph: {
        retainedMessageCount: 0,
        evictedThroughRevision: 0,
        edgesTruncated: false,
        rootAnnouncementCount: 0,
        edges: [],
      },
    };
    const metrics97 = buildSwarmHeaderMetricsSummary({
      board: makeBoard(),
      dashboard: truncatedDashboard97,
    });
    assert.equal(metrics97.otherAgentCount, 97);
    assert.equal(metrics97.otherAgentCapacityUsingCount, 97);

    const truncatedDashboard: SwarmDashboardProjectionV1 = {
      version: 1,
      rootCommanderId: "cmd-root",
      runId: "run-1",
      generation: 1,
      revision: 1,
      directoryComplete: true,
      truncated: true,
      members: [],
      membersTotal: 0,
      otherAgents: truncated96,
      otherAgentsTotal: 120,
      otherAgentsActiveCount: 118,
      messageRoutes: [],
      graph: {
        retainedMessageCount: 0,
        evictedThroughRevision: 0,
        edgesTruncated: false,
        rootAnnouncementCount: 0,
        edges: [],
      },
    };
    const metrics = buildSwarmHeaderMetricsSummary({
      board: makeBoard(),
      dashboard: truncatedDashboard,
    });
    assert.equal(metrics.otherAgentCount, 120);
    assert.equal(metrics.otherAgentCapacityUsingCount, 118);
  });

  it("keeps swarm-members-model.ts free of React, DOM, and timers", () => {
    const source = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-members-model.ts"),
      "utf8",
    );
    assert.doesNotMatch(source, /from\s+["']react["']/);
    assert.doesNotMatch(source, /from\s+["']react-native["']/);
    assert.doesNotMatch(source, /\b(?:window|document|setInterval|setTimeout)\b/);
  });
});

const T0 = 1_700_000_000_000;

function makeMember(
  overrides: Partial<SwarmDashboardMember> & { readonly agentId: string },
): SwarmDashboardMember {
  return {
    roleId: "backend",
    roleKind: "worker",
    parentAgentId: "cmd-root",
    taskId: null,
    status: "idle",
    pendingWakeup: false,
    agentWorkspaceId: "ws-main",
    navigable: true,
    ...overrides,
  };
}

function makeWorker(
  workerId: string,
  overrides: Partial<SwarmPoolWorkerSummary> = {},
): SwarmPoolWorkerSummary {
  return {
    workerId,
    agentId: `agent-${workerId}`,
    roleId: "backend",
    provider: "codex",
    workspaceId: "ws-main",
    state: "idle",
    currentClaimId: null,
    currentTaskId: null,
    completedCount: 0,
    lastActiveAtMs: T0,
    idleSinceMs: null,
    retireRequested: false,
    ...overrides,
  };
}

function holding(
  taskId: string,
  state: SwarmPoolWorkerSummary["state"] = "working",
): Partial<SwarmPoolWorkerSummary> {
  return { state, currentClaimId: `claim-${taskId}`, currentTaskId: taskId };
}

function seat(
  claimId: string,
  workerId: string,
  status: SwarmTaskParticipantSummary["status"],
  updatedAtMs = T0,
  agentId = `agent-${workerId}`,
): SwarmTaskParticipantSummary {
  return { claimId, workerId, agentId, roleId: "backend", status, updatedAtMs };
}

/** Tasks and pool go through the wire schemas, so each test uses data a server can send. */
function buildPoolModel(input: {
  readonly workers: readonly SwarmPoolWorkerSummary[];
  /** Defaults to one row per worker session. */
  readonly members?: readonly SwarmDashboardMember[];
  readonly tasks?: readonly WorkspaceSwarmTaskSummary[];
  readonly desiredByRole?: Readonly<Record<string, number>>;
}) {
  const { workers, tasks = [], desiredByRole = { backend: 2 } } = input;
  const members =
    input.members ??
    workers.flatMap(({ agentId, roleId, currentTaskId }) =>
      agentId ? [makeMember({ agentId, roleId, taskId: currentTaskId })] : [],
    );
  const model = buildOfficialMembersModel({
    members,
    tasks: tasks.map((task) => WorkspaceSwarmTaskSummarySchema.parse(task)),
    pool: SwarmPoolProjectionSchema.parse({
      poolProjectionVersion: 1,
      poolVersion: 7,
      desiredByRole,
      workerSummaries: workers,
      queueSummary: {
        ready: 0,
        waitingDependency: 0,
        waitingResource: 0,
        waitingRoleCapacity: 0,
        waitingApproval: 0,
        pendingProposals: 0,
      },
    }),
  });
  assert.ok(model.pool);
  return { ...model, pool: model.pool };
}

describe("swarm-members-model worker pool (v0.22.0)", () => {
  it("keeps a worker's finished tasks out of its bound tasks as it takes one task after another", () => {
    // An exclusive task keeps its owner after it ends, so the board lists all of these under one session.
    const owned = (
      taskId: string,
      status: WorkspaceSwarmTaskSummary["status"],
      updatedAtMs: number,
    ) => makeTask({ taskId, status, ownerAgentId: "agent-w1", updatedAtMs });
    const viewAt = (
      tasks: readonly WorkspaceSwarmTaskSummary[],
      summary: Partial<SwarmPoolWorkerSummary>,
    ) => {
      const model = buildPoolModel({ workers: [makeWorker("w1", summary)], tasks });
      const row = model.byAgentId.get("agent-w1");
      const worker = row?.poolWorker;
      assert.ok(row && worker);
      const current = [row.taskId, row.taskTitle, row.taskStatus];
      assert.deepEqual(
        [worker.currentTaskId, worker.currentTaskTitle, worker.currentTaskStatus],
        current,
      );
      assert.deepEqual(row.historyTasks, worker.historyTasks);
      return {
        state: worker.state,
        completedCount: worker.completedCount,
        current,
        boundTaskIds: row.boundTaskIds,
        history: worker.historyTasks.map((task) => [task.taskId, task.outcome]),
      };
    };

    assert.deepEqual(
      viewAt([owned("t-1", "in_progress", T0)], holding("t-1")),
      {
        state: "working",
        completedCount: 0,
        current: ["t-1", "Task t-1", "in_progress"],
        boundTaskIds: ["t-1"],
        history: [],
      },
    );
    assert.deepEqual(
      viewAt(
        [owned("t-1", "done", T0 + 1), owned("t-2", "blocked", T0 + 2)],
        { ...holding("t-2", "blocked"), completedCount: 1 },
      ),
      {
        state: "blocked",
        completedCount: 1,
        current: ["t-2", "Task t-2", "blocked"],
        boundTaskIds: ["t-2"],
        history: [["t-1", "submitted"]],
      },
    );
    assert.deepEqual(
      viewAt(
        [
          owned("t-1", "done", T0 + 1),
          owned("t-2", "failed", T0 + 3),
          owned("t-3", "done", T0 + 4),
        ],
        { completedCount: 2 },
      ),
      {
        state: "idle",
        completedCount: 2,
        current: [null, null, null],
        boundTaskIds: [],
        history: [
          ["t-3", "submitted"],
          ["t-2", "failed"],
          ["t-1", "submitted"],
        ],
      },
    );
  });

  it("follows the worker's claim when the member row names another task", () => {
    const model = buildPoolModel({
      workers: [makeWorker("w1", holding("t-2")), makeWorker("w2")],
      members: [
        makeMember({ agentId: "agent-w1", taskId: "t-1" }),
        makeMember({ agentId: "agent-w2", taskId: "t-1" }),
      ],
      tasks: [makeTask({ taskId: "t-1" }), makeTask({ taskId: "t-2" })],
    });
    assert.deepEqual(
      model.orderedRows.map((row) => [row.agentId, row.taskId, row.boundTaskIds]),
      [
        ["agent-w1", "t-2", ["t-2"]],
        ["agent-w2", null, []],
      ],
    );
  });

  it("builds history from how each of the worker's own claims ended", () => {
    const model = buildPoolModel({
      workers: [
        makeWorker("w1", holding("t-retry")),
        makeWorker("w2", holding("t-open")),
      ],
      tasks: [
        // w1 has submitted its seat while w2 is still working on the task.
        makeTask({
          taskId: "t-open",
          claimMode: "collaborative",
          participants: [
            seat("c1", "w1", "submitted", T0 + 2),
            seat("claim-t-open", "w2", "in_progress", T0 + 9),
          ],
        }),
        // Quorum was reached without w1, which closed its seat.
        makeTask({
          taskId: "t-quorum",
          claimMode: "collaborative",
          status: "done",
          participants: [
            seat("c3", "w2", "submitted", T0 + 3),
            seat("c4", "w1", "revoked", T0 + 3),
          ],
        }),
        // The commander took this one back from w1. The task itself just reads as failed.
        makeTask({
          taskId: "t-revoked",
          status: "failed",
          ownerAgentId: "agent-w1",
          updatedAtMs: T0 + 8,
          participants: [seat("c8", "w1", "revoked", T0 + 2)],
        }),
        // w1 did this one in a session that has since been replaced.
        makeTask({
          taskId: "t-reopened",
          status: "done",
          ownerAgentId: "agent-w1-old",
          participants: [seat("c5", "w1", "submitted", T0 + 1, "agent-w1-old")],
        }),
        // w1 failed here once and has claimed it again.
        makeTask({
          taskId: "t-retry",
          claimMode: "collaborative",
          participants: [
            seat("c6", "w1", "failed", T0 + 4),
            seat("claim-t-retry", "w1", "in_progress", T0 + 5),
          ],
        }),
      ],
    });
    assert.deepEqual(
      model.pool.workers.map((worker) => [
        worker.workerId,
        worker.currentTaskId,
        worker.historyTasks.map((task) => [task.taskId, task.outcome]),
      ]),
      [
        [
          "w1",
          "t-retry",
          [
            ["t-quorum", "revoked"],
            ["t-open", "submitted"],
            ["t-revoked", "revoked"],
            ["t-reopened", "submitted"],
          ],
        ],
        ["w2", "t-open", [["t-quorum", "submitted"]]],
      ],
    );
  });

  it("ends a claim as soon as the board does, even if the pool data is older", () => {
    const model = buildPoolModel({
      workers: [
        makeWorker("w1", holding("t-done")),
        makeWorker("w2", holding("t-shared")),
        makeWorker("w3", { ...holding("t-shared"), currentClaimId: "c3" }),
      ],
      tasks: [
        makeTask({ taskId: "t-done", status: "done", ownerAgentId: "agent-w1" }),
        makeTask({
          taskId: "t-shared",
          claimMode: "collaborative",
          participants: [
            seat("claim-t-shared", "w2", "submitted"),
            seat("c3", "w3", "in_progress"),
          ],
        }),
      ],
    });
    assert.deepEqual(
      model.orderedRows.map((row) => [
        row.agentId,
        row.boundTaskIds,
        row.poolWorker?.currentClaimId,
        row.historyTasks?.map((task) => task.taskId),
      ]),
      [
        ["agent-w1", [], null, ["t-done"]],
        ["agent-w2", [], null, ["t-shared"]],
        ["agent-w3", ["t-shared"], "c3", []],
      ],
    );
  });

  it("also separates history for members that are not pool workers", () => {
    const model = buildPoolModel({
      // This worker has retired, and its session was then bound to a task directly.
      workers: [makeWorker("w1", { state: "retired" })],
      members: [
        makeMember({ agentId: "lead-1", roleKind: "lead", taskId: "t-lead" }),
        makeMember({ agentId: "agent-w1", taskId: "t-direct" }),
      ],
      tasks: [
        makeTask({ taskId: "t-before", status: "done", ownerAgentId: "lead-1" }),
        makeTask({ taskId: "t-lead", ownerAgentId: "lead-1" }),
        makeTask({ taskId: "t-direct", ownerAgentId: "agent-w1" }),
      ],
    });
    assert.deepEqual(
      model.orderedRows.map((row) => [
        row.agentId,
        row.boundTaskIds,
        row.historyTasks?.map((task) => task.taskId),
        row.poolWorker,
      ]),
      [
        ["lead-1", ["t-lead"], ["t-before"], undefined],
        ["agent-w1", ["t-direct"], [], undefined],
      ],
    );
  });

  it("keeps worker rows in place when they swap tasks", () => {
    const orderWith = (first: string, second: string) =>
      buildPoolModel({
        workers: [makeWorker("w1", holding(first)), makeWorker("w2", holding(second))],
      }).orderedRows.map((row) => row.agentId);
    assert.deepEqual(orderWith("t-1", "t-2"), ["agent-w1", "agent-w2"]);
    assert.deepEqual(orderWith("t-2", "t-1"), ["agent-w1", "agent-w2"]);
  });

  it("counts each role's workers by state next to its desired headcount", () => {
    const claimed = new Set(["assigned", "working", "blocked"]);
    const { pool } = buildPoolModel({
      workers: [
        ...PoolWorkerStateSchema.options.map((state) =>
          makeWorker(`w-${state}`, claimed.has(state) ? holding(`t-${state}`, state) : { state }),
        ),
        makeWorker("w-ui", { roleId: "Frontend" }),
      ],
      desiredByRole: { backend: 12, qa: 3 },
    });
    const none = {
      desired: 0,
      total: 0,
      stopped: 0,
      working: 0,
      blocked: 0,
      idle: 0,
      starting: 0,
      paused: 0,
      retiring: 0,
      unknown: 0,
    };
    assert.deepEqual(pool.roles, [
      {
        roleId: "backend",
        desired: 12,
        // Every state except `retired`.
        total: 9,
        stopped: 0,
        working: 2,
        blocked: 1,
        idle: 1,
        starting: 2,
        paused: 1,
        retiring: 1,
        unknown: 1,
      },
      { ...none, roleId: "frontend", total: 1, idle: 1 },
      { ...none, roleId: "qa", desired: 3 },
    ]);
  });

  it("lists workers that have no member row yet", () => {
    const { pool } = buildPoolModel({
      workers: [
        makeWorker("w-new", { agentId: null, state: "provisioning" }),
        makeWorker("w-gone", { state: "retired" }),
        makeWorker("w-hidden", { state: "paused", pauseReason: "Waiting for approval" }),
        makeWorker("w-shown"),
      ],
      members: [makeMember({ agentId: "agent-w-shown" })],
    });
    assert.deepEqual(
      pool.unlistedWorkers.map((worker) => [worker.workerId, worker.state]),
      [
        ["w-hidden", "paused"],
        ["w-new", "provisioning"],
      ],
    );
    assert.equal(pool.unlistedWorkers[0]?.pauseReason, "Waiting for approval");
    // Without a session, the worker ID identifies the row.
    assert.equal(pool.unlistedWorkers[1]?.display.fullLabel, "backend · w-new");
  });

  it("puts stopped workers before the commander, and out of every other list and count", () => {
    const failed = { pauseReason: "turn_failed" };
    const model = buildPoolModel({
      workers: [
        makeWorker("w-busy", holding("t-1")),
        makeWorker("w-canceled", { pauseReason: "user_canceled" }),
        makeWorker("w-closed", { ...holding("t-2"), pauseReason: "closed" }),
        makeWorker("w-failed", { ...holding("t-3"), ...failed }),
        makeWorker("w-leaving", { state: "retiring", ...failed }),
        makeWorker("w-on-hold", { pauseReason: "circuit_breaker" }),
      ],
      members: [
        makeMember({ agentId: "cmd-root", roleKind: "commander", parentAgentId: null }),
        ...["busy", "canceled", "failed", "leaving", "on-hold"].map((name) =>
          makeMember({ agentId: `agent-w-${name}` }),
        ),
      ],
    });

    assert.deepEqual(
      model.orderedRows.map((row) => [row.agentId, row.poolWorker?.stopReason]),
      [
        ["agent-w-canceled", "user_canceled"],
        ["agent-w-failed", "turn_failed"],
        ["cmd-root", undefined],
        ["agent-w-busy", null],
        ["agent-w-leaving", null],
        ["agent-w-on-hold", null],
      ],
    );
    assert.deepEqual(model.stoppedRows, model.orderedRows.slice(0, 2));
    assert.deepEqual(model.directWorkers, model.orderedRows.slice(3));
    assert.deepEqual(
      model.pool.unlistedStoppedWorkers.map((worker) => worker.workerId),
      ["w-closed"],
    );
    assert.deepEqual(model.pool.unlistedWorkers, []);

    const [{ total, stopped, working, idle, retiring }] = model.pool.roles;
    assert.deepEqual(
      { total, stopped, working, idle, retiring },
      { total: 6, stopped: 3, working: 1, idle: 1, retiring: 1 },
    );
  });

  it("still lists the helpers of a lead that has stopped", () => {
    const model = buildPoolModel({
      workers: [makeWorker("w1", { pauseReason: "turn_failed" })],
      members: [
        makeMember({ agentId: "agent-w1", roleKind: "lead" }),
        makeMember({ agentId: "helper-1", roleKind: "helper", parentAgentId: "agent-w1" }),
      ],
    });
    assert.deepEqual(
      model.orderedRows.map((row) => row.agentId),
      ["agent-w1", "helper-1"],
    );
    assert.deepEqual(model.leadGroups, []);
  });

  it("returns the v0.21 model when the server sends no pool projection", () => {
    const params = {
      members: [
        makeMember({ agentId: "agent-a", taskId: "t-3" }),
        makeMember({ agentId: "agent-b", taskId: "t-2" }),
      ],
      tasks: [
        makeTask({ taskId: "t-1", status: "done", ownerAgentId: "agent-b" }),
        makeTask({ taskId: "t-2", ownerAgentId: "agent-b" }),
        makeTask({ taskId: "t-3", ownerAgentId: "agent-a" }),
      ],
    };
    const legacy = buildOfficialMembersModel(params);
    // v0.21 binds every owned task and sorts rows by task ID.
    assert.deepEqual(
      legacy.orderedRows.map((row) => [row.agentId, row.boundTaskIds]),
      [
        ["agent-b", ["t-2", "t-1"]],
        ["agent-a", ["t-3"]],
      ],
    );
    assert.equal("pool" in legacy, false);
    for (const row of legacy.orderedRows) {
      assert.equal("historyTasks" in row, false);
      assert.equal("poolWorker" in row, false);
    }
    for (const pool of [null, makeBoard(), { poolVersion: 7, desiredByRole: { backend: 2 } }]) {
      assert.deepEqual(buildOfficialMembersModel({ ...params, pool }), legacy);
    }
  });

  it("builds a scale_pool request from the targets that changed", () => {
    const { pool } = buildPoolModel({
      workers: [],
      desiredByRole: { backend: 2, docs: 1, qa: 1 },
    });
    const scale = (
      targets: Readonly<Record<string, number>>,
      poolVersion: number | null = pool.poolVersion,
    ) =>
      buildSwarmPoolScaleInput({
        workspaceId: "ws-main",
        rootCommanderId: "cmd-root",
        board: makeBoard(),
        pool: { ...pool, poolVersion },
        targets,
        operationId: "scale-1",
      });

    const input = scale({ QA: 0, backend: 2, frontend: 500, docs: 3.9 });
    assert.deepEqual(input, {
      workspaceId: "ws-main",
      rootCommanderId: "cmd-root",
      runId: "run-20",
      generation: 2,
      operationId: "scale-1",
      // The pool version, not the board revision (15).
      expectedVersion: 7,
      action: "scale_pool",
      pool: [
        { roleId: "docs", count: 3 },
        { roleId: "frontend", count: 128 },
        { roleId: "qa", count: 0 },
      ],
    });
    assert.deepEqual(swarmPoolMutateInputSchema.parse(input), input);
    assert.deepEqual(scale({ qa: -5 })?.pool, [{ roleId: "qa", count: 0 }]);
    // Version 0 is a pool that has never been resized.
    assert.equal(scale({ qa: 2 }, 0)?.expectedVersion, 0);

    assert.equal(scale({}), null);
    assert.equal(scale({ backend: 2, frontend: 0, qa: Number.NaN }), null);
    assert.equal(scale({ qa: 2 }, null), null);
  });
});
