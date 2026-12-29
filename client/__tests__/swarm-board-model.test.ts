import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  SWARM_EVENT_KINDS,
  SwarmEventSchema,
} from "../../shared/swarm-events.ts";
import type {
  SwarmDashboardMessageRoute,
  SwarmEvent,
  SwarmPoolWorkerSummary,
  SwarmTaskParticipantSummary,
  WorkspaceSwarmBoardSummary,
  WorkspaceSwarmFileClaimSummary,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../../shared/contracts.ts";
import {
  buildBoardActivityNotes,
  buildBoardFileOccupancy,
  buildBoardMessageIndex,
  buildBoardMessagePresentation,
  buildBoardTaskCounts,
  DEFAULT_BOARD_MESSAGE_FILTER,
  filterBoardActivity,
  filterBoardFileOccupancy,
  filterBoardMessages,
  formatLocalTimeHHMM,
  hasActiveBoardMessageFilter,
  isLegacySwarmAnnouncementMessage,
  isSwarmBoardDefensivePrivateMessage,
  isSwarmBoardPrivatePlaceholder,
  listBoardCollaborators,
  normalizeBoardSearchText,
  parseBoardMessageRevision,
  resolveBoardJump,
  resolveBoardReference,
  resolveSwarmRoleIconName,
  SWARM_BOARD_SEARCH_MAX_LENGTH,
  tokenizeBoardReferences,
} from "../swarm-board-model.ts";
import { buildSwarmDashboardAgentDisplayPartsMap } from "../swarm-dashboard-model.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");

function makeTask(
  overrides: Partial<WorkspaceSwarmTaskSummary> & { readonly taskId: string },
): WorkspaceSwarmTaskSummary {
  return {
    parentTaskId: null,
    roleId: "backend",
    title: `Task ${overrides.taskId}`,
    status: "in_progress",
    ownerAgentId: "agent-a",
    ownerRoleId: "backend",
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

function makeMessage(
  overrides: Partial<WorkspaceSwarmMessageSummary> & {
    readonly messageId: string;
  },
): WorkspaceSwarmMessageSummary {
  return {
    kind: "finding",
    fromAgentId: "agent-a",
    fromRoleId: "backend",
    toAgentId: null,
    toRoleId: null,
    toTaskId: null,
    taskId: "api",
    body: "Completed API compatibility check.",
    createdAtMs: Date.UTC(2026, 5, 1, 14, 32, 0),
    ...overrides,
  };
}

function makeBoardForDisplayMap(
  tasks: readonly WorkspaceSwarmTaskSummary[],
  messages: readonly WorkspaceSwarmMessageSummary[],
  agentTitles?: readonly { readonly agentId: string; readonly title: string }[],
): WorkspaceSwarmBoardSummary {
  return {
    runId: "run-1",
    generation: 1,
    status: "active",
    revision: 40,
    eventSeq: 88,
    evictedThroughSeq: 0,
    maxDepth: 2,
    authoritativeCapacity: {
      totalCap: 8,
      totalRunning: 2,
      totalStandby: 1,
      totalReserved: 0,
      totalPendingWakeup: 0,
      totalAvailableSlots: 6,
      capacityKnown: true,
      overSubscribedBy: 0,
      byRole: {},
    },
    counts: {
      total: tasks.length,
      pending: 0,
      claimed: 0,
      inProgress: tasks.length,
      blocked: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
    },
    tasks: [...tasks],
    recentMessages: [...messages],
    watchdog: {
      evaluatedAtMs: 1_700_000_000_000,
      warnings: [],
      warningCount: 0,
      errorCount: 0,
      nextDeadlineMs: null,
      bottleneckReason: "none",
      recommendedAction: "none",
    },
    ...(agentTitles ? { agentTitles: [...agentTitles] } : {}),
  };
}

describe("swarm-board-model (v0.20.0 Wave 2A)", () => {
  it("normalizes search text (trim, collapse whitespace, Unicode NFKC, lowercase, 128-char cap, surrogate-safe)", () => {
    assert.equal(normalizeBoardSearchText(null), "");
    assert.equal(normalizeBoardSearchText("   \t\n  "), "");
    assert.equal(
      normalizeBoardSearchText("  ＡＰＩ　Ｖ２   接口\t兼容检查  "),
      "api v2 接口 兼容检查",
    );

    // Regex special characters remain literal (never compiled as RegExp)
    const regexChars = "  [a-z]+(foo|bar).*?\\d^$  ";
    assert.equal(normalizeBoardSearchText(regexChars), "[a-z]+(foo|bar).*?\\d^$");

    // 128-char truncation
    const longAscii = "A".repeat(160);
    const normalizedLong = normalizeBoardSearchText(longAscii);
    assert.equal(normalizedLong.length, SWARM_BOARD_SEARCH_MAX_LENGTH);
    assert.equal(normalizedLong, "a".repeat(128));

    // Surrogate pair at the 128 code-unit boundary is never split into an unpaired high surrogate
    const emojiBoundary = `${"a".repeat(127)}🚀tail`;
    const normalizedEmoji = normalizeBoardSearchText(emojiBoundary);
    assert.equal(normalizedEmoji.length, 127);
    assert.equal(normalizedEmoji, "a".repeat(127));
  });

  it("parses message revisions strictly from route.revision or exact ^message-([1-9][0-9]*)$ without index/eventSeq fallback", () => {
    assert.equal(parseBoardMessageRevision("legacy-custom-id", 28), 28);
    assert.equal(parseBoardMessageRevision("message-28", null), 28);
    assert.equal(parseBoardMessageRevision("message-9007199254740991", null), Number.MAX_SAFE_INTEGER);

    // Invalid formats or unsafe integers MUST return null
    assert.equal(parseBoardMessageRevision("message-0", null), null);
    assert.equal(parseBoardMessageRevision("message-01", null), null);
    assert.equal(parseBoardMessageRevision("message-12-extra", null), null);
    assert.equal(parseBoardMessageRevision("prefix-message-12", null), null);
    assert.equal(parseBoardMessageRevision("message-9007199254740992", null), null);
    assert.equal(parseBoardMessageRevision("msg-12", null), null);
    assert.equal(parseBoardMessageRevision("message-12", 0), 12); // invalid routeRevision falls back to messageId
    assert.equal(parseBoardMessageRevision("custom-id", Number.MAX_SAFE_INTEGER + 1), null);
  });

  it("builds message index with multi-recipient routes, task/member indices, and safe legacy degradation", () => {
    const tasks = [makeTask({ taskId: "api" }), makeTask({ taskId: "web" })];
    const msg1 = makeMessage({
      messageId: "message-24",
      kind: "finding",
      fromAgentId: "cmd-root",
      fromRoleId: "commander",
      toAgentId: "fe-1",
      toRoleId: null,
      taskId: "api",
      toTaskId: "web",
      body: "已完成接口兼容检查，请前端联调。",
    });
    const msg2 = makeMessage({
      messageId: "message-28",
      kind: "contract",
      fromAgentId: "be-1",
      fromRoleId: "backend",
      toAgentId: null,
      taskId: "api",
      toTaskId: null,
      body: "Published OpenAPI schema v2.",
    });
    const msg3 = makeMessage({
      messageId: "legacy-uuid-9",
      kind: "mention",
      fromAgentId: "cmd-root",
      fromRoleId: "commander",
      toAgentId: null,
      taskId: null,
      body: "Global announcement for all members.",
    });

    const routes: SwarmDashboardMessageRoute[] = [
      {
        messageId: "message-24",
        revision: 24,
        toAgentIds: ["fe-1", "fe-2", "qa-1", "docs-1"],
        audience: "direct",
        recipientCount: 6,
        recipientsTruncated: true,
      },
      {
        messageId: "message-28",
        revision: 28,
        toAgentIds: ["fe-1"],
        audience: "task",
        recipientCount: 1,
        recipientsTruncated: false,
        contractKey: "openapi-v2",
        contractVersion: 2,
      },
      {
        messageId: "legacy-uuid-9",
        revision: 30,
        toAgentIds: [],
        audience: "announcement",
        recipientCount: 0,
        recipientsTruncated: false,
      },
    ];

    const index = buildBoardMessageIndex([msg1, msg2, msg3], routes, tasks);
    assert.equal(index.routesDegraded, false);
    assert.equal(index.entries.length, 3);
    assert.equal(index.minRevision, 24);
    assert.equal(index.maxRevision, 30);
    assert.equal(index.byRevision.get(24)?.messageId, "message-24");
    assert.equal(index.byRevision.get(30)?.messageId, "legacy-uuid-9");
    assert.equal(index.byTaskId.get("api")?.length, 2);
    assert.equal(index.byTaskId.get("web")?.length, 1);
    assert.equal(index.byMemberId.get("qa-1")?.length, 1);
    assert.equal(index.byMemberId.get("fe-1")?.length, 2);
    assert.equal(index.byMessageId.get("message-28")?.contractKey, "openapi-v2");
    assert.equal(index.byMessageId.get("message-28")?.contractVersion, 2);

    // Legacy server without messageRoutes degrades safely to recentMessages
    const legacyIndex = buildBoardMessageIndex([msg1, msg3], undefined, tasks);
    assert.equal(legacyIndex.routesDegraded, true);
    assert.equal(legacyIndex.byMessageId.get("message-24")?.routeDegraded, true);
    assert.deepEqual(legacyIndex.byMessageId.get("message-24")?.toAgentIds, ["fe-1"]);
    assert.equal(legacyIndex.byMessageId.get("message-24")?.audience, "direct");
    assert.equal(legacyIndex.byMessageId.get("legacy-uuid-9")?.revision, null);
    assert.equal(legacyIndex.byMessageId.get("legacy-uuid-9")?.audience, "unknown");
  });

  it("filters messages by Chinese/English keywords, regex metacharacters, disambiguated names, kind, scope, task, and Graph focus member while never searching private placeholders", () => {
    const tasks = [
      makeTask({ taskId: "api", ownerAgentId: "agent-worker-alpha-1111", ownerRoleId: "backend" }),
      makeTask({ taskId: "web", ownerAgentId: "agent-worker-beta-2222", ownerRoleId: "backend" }),
    ];
    const messages = [
      makeMessage({
        messageId: "message-10",
        kind: "finding",
        fromAgentId: "agent-worker-alpha-1111",
        fromRoleId: "backend",
        taskId: "api",
        body: "已完成接口兼容检查，正则字面量 [a-z]+(foo|bar).*? 已通过验证。",
      }),
      makeMessage({
        messageId: "message-11",
        kind: "blocker",
        fromAgentId: "agent-worker-beta-2222",
        fromRoleId: "backend",
        toAgentId: "cmd-root",
        taskId: "web",
        body: "[REDACTED]",
      }),
      makeMessage({
        messageId: "message-12",
        kind: "evidence",
        fromAgentId: "cmd-root",
        fromRoleId: "commander",
        taskId: null,
        body: "All services passed smoke test.",
      }),
      makeMessage({
        messageId: "message-13",
        kind: "contract",
        fromAgentId: "agent-worker-alpha-1111",
        fromRoleId: "backend",
        taskId: "api",
        body: "Locked auth schema.",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      {
        messageId: "message-10",
        revision: 10,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
      },
      {
        messageId: "message-11",
        revision: 11,
        toAgentIds: ["cmd-root"],
        audience: "direct",
        recipientCount: 1,
        recipientsTruncated: false,
      },
      {
        messageId: "message-12",
        revision: 12,
        toAgentIds: [],
        audience: "announcement",
        recipientCount: 0,
        recipientsTruncated: false,
      },
      {
        messageId: "message-13",
        revision: 13,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
        contractKey: "auth-schema",
        contractVersion: 3,
      },
    ];

    // Two distinct agents with identical role and identical title trigger disambiguation
    const board = makeBoardForDisplayMap(tasks, messages, [
      { agentId: "agent-worker-alpha-1111", title: "[backend] API Worker" },
      { agentId: "agent-worker-beta-2222", title: "[backend] API Worker" },
      { agentId: "cmd-root", title: "Team Commander" },
    ]);
    const displayMap = buildSwarmDashboardAgentDisplayPartsMap(board);
    const alphaDisambiguator = displayMap.get("agent-worker-alpha-1111")?.disambiguator;
    const betaDisambiguator = displayMap.get("agent-worker-beta-2222")?.disambiguator;
    assert.ok(alphaDisambiguator && betaDisambiguator);
    assert.notEqual(alphaDisambiguator, betaDisambiguator);

    const index = buildBoardMessageIndex(messages, routes, tasks, displayMap);

    // Chinese keyword search
    const zhRes = filterBoardMessages(index, { query: "接口兼容" });
    assert.deepEqual(zhRes.items.map((e) => e.messageId), ["message-10"]);

    // English public keyword search
    const publicEnglishRes = filterBoardMessages(index, { query: "SMOKE TEST" });
    assert.deepEqual(publicEnglishRes.items.map((e) => e.messageId), ["message-12"]);

    // R4-3-P1-1: private contract entry (message-13) MUST return 0 hits for keyword search
    const contractRes = filterBoardMessages(index, { query: "AUTH-SCHEMA" });
    assert.equal(contractRes.matchedCount, 0);

    // Literal regex metacharacters search (never compiled as RegExp)
    const regexLiteralRes = filterBoardMessages(index, {
      query: "[a-z]+(foo|bar).*?",
    });
    assert.deepEqual(regexLiteralRes.items.map((e) => e.messageId), ["message-10"]);

    // Disambiguator tag search matches public entries only (never private contract message-13)
    const alphaSearch = filterBoardMessages(index, {
      query: alphaDisambiguator,
    });
    assert.deepEqual(alphaSearch.items.map((e) => e.messageId), [
      "message-10",
    ]);

    // Private placeholder body MUST NEVER be searchable by "redacted"
    const redactedSearch = filterBoardMessages(index, { query: "redacted" });
    assert.equal(redactedSearch.matchedCount, 0);
    // Yet message-11 is still filterable by its public kind/task metadata
    const blockerRes = filterBoardMessages(index, { kind: "blocker", taskId: "web" });
    assert.deepEqual(blockerRes.items.map((e) => e.messageId), ["message-11"]);

    // Scope filters: announcement vs direct vs ordinary
    assert.deepEqual(
      filterBoardMessages(index, { scope: "announcement" }).items.map((e) => e.messageId),
      ["message-12"],
    );
    assert.deepEqual(
      filterBoardMessages(index, { scope: "direct" }).items.map((e) => e.messageId),
      ["message-11"],
    );
    assert.deepEqual(
      filterBoardMessages(index, { scope: "ordinary" }).items.map((e) => e.messageId),
      ["message-10", "message-13"],
    );

    // Graph focus member matches both sender and recipient
    assert.deepEqual(
      filterBoardMessages(index, { focusMemberId: "cmd-root" }).items.map((e) => e.messageId),
      ["message-11", "message-12"],
    );

    // Handoff filter kind supported gracefully
    assert.equal(filterBoardMessages(index, { kind: "handoff" }).matchedCount, 0);
    assert.equal(hasActiveBoardMessageFilter(DEFAULT_BOARD_MESSAGE_FILTER), false);
    assert.equal(hasActiveBoardMessageFilter({ focusMemberId: "cmd-root" }), true);
  });

  it("tokenizes valid #N message refs and explicit known task refs while rejecting invalid boundaries and unsafe integers", () => {
    const knownTasks = new Set(["api", "web-ui", "v2.0"]);

    // Valid Chinese + English #N and explicit task refs
    const text1 = "已完成检查，参见 #24 和 #26。详见 task:api 与 任务：web-ui (任务 v2.0)。";
    const tokens1 = tokenizeBoardReferences(text1, knownTasks);
    assert.equal(tokens1.map((t) => t.raw).join(""), text1);
    assert.deepEqual(
      tokens1.filter((t) => t.kind !== "text"),
      [
        { kind: "message", raw: "#24", revision: 24 },
        { kind: "message", raw: "#26", revision: 26 },
        { kind: "task", raw: "task:api", taskId: "api" },
        { kind: "task", raw: "任务：web-ui", taskId: "web-ui" },
        { kind: "task", raw: "任务 v2.0", taskId: "v2.0" },
      ],
    );

    // Invalid boundaries, zero, leading zeros, unsafe integers, unknown tasks, bare task IDs
    const text2 =
      "#0 #01 #-5 ##12 foo#12 https://host/#12 #24a #24_1 #24-2 #24.5 #9007199254740992 task:unknown subtask:api api";
    const tokens2 = tokenizeBoardReferences(text2, knownTasks);
    assert.deepEqual(tokens2, [{ kind: "text", raw: text2 }]);

    // Valid MAX_SAFE_INTEGER and punctuation boundaries
    const text3 = `See #${Number.MAX_SAFE_INTEGER}. Also (#7) and 参见#9。`;
    const tokens3 = tokenizeBoardReferences(text3, knownTasks);
    assert.equal(tokens3.map((t) => t.raw).join(""), text3);
    assert.deepEqual(
      tokens3.filter((t) => t.kind !== "text"),
      [
        {
          kind: "message",
          raw: `#${Number.MAX_SAFE_INTEGER}`,
          revision: Number.MAX_SAFE_INTEGER,
        },
        { kind: "message", raw: "#7", revision: 7 },
        { kind: "message", raw: "#9", revision: 9 },
      ],
    );
  });

  it("resolves #N jumps with minimal filter relaxation, full filter restore, and out-of-window activity clues", () => {
    const tasks = [makeTask({ taskId: "api" }), makeTask({ taskId: "web" })];
    const messages = [
      makeMessage({
        messageId: "message-20",
        kind: "finding",
        fromAgentId: "be-1",
        fromRoleId: "backend",
        taskId: "api",
        body: "API payload ready.",
      }),
      makeMessage({
        messageId: "message-25",
        kind: "blocker",
        fromAgentId: "fe-1",
        fromRoleId: "frontend",
        taskId: "api",
        body: "Blocked on CORS header.",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      {
        messageId: "message-20",
        revision: 20,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
      },
      {
        messageId: "message-25",
        revision: 25,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
      },
    ];
    const index = buildBoardMessageIndex(messages, routes, tasks);

    // Filter has 4 active constraints:
    // - kind: "blocker" (CONFLICTS with message-20)
    // - scope: "ordinary" (COMPATIBLE with message-20 -> MUST be kept!)
    // - taskId: "api" (COMPATIBLE with message-20 -> MUST be kept!)
    // - query: "cors" (CONFLICTS with message-20)
    const activeFilter = {
      query: "cors",
      kind: "blocker" as const,
      scope: "ordinary" as const,
      taskId: "api",
    };

    const jump = resolveBoardJump(
      { kind: "message", revision: 20 },
      activeFilter,
      index,
    );
    assert.equal(jump.status, "unfiltered");
    assert.equal(jump.targetMessageId, "message-20");
    assert.equal(jump.targetRevision, 20);
    assert.deepEqual(jump.clearedFilterKeys, ["query", "kind"]);
    // Non-conflicting filters remain intact
    assert.equal(jump.nextFilter.scope, "ordinary");
    assert.equal(jump.nextFilter.taskId, "api");
    assert.equal(jump.nextFilter.kind, "all");
    assert.equal(jump.nextFilter.query, "");

    // Re-filtering with nextFilter reveals #20
    const afterJump = filterBoardMessages(index, jump.nextFilter);
    assert.ok(afterJump.items.some((e) => e.messageId === "message-20"));

    // Restoring previousFilter restores exact prior filtered state
    assert.ok(jump.previousFilter);
    const restored = filterBoardMessages(index, jump.previousFilter);
    assert.deepEqual(restored.items.map((e) => e.messageId), ["message-25"]);

    // Already visible jump does not clear anything
    const visibleJump = resolveBoardJump(
      { kind: "message", revision: 25 },
      activeFilter,
      index,
    );
    assert.equal(visibleJump.status, "visible");
    assert.deepEqual(visibleJump.clearedFilterKeys, []);
    assert.equal(visibleJump.previousFilter, null);

    // Out-of-window #5 with public message_posted activity event clue
    const events: SwarmEvent[] = [
      {
        seq: 14,
        revision: 5,
        atMs: 1_700_000_000_000,
        kind: "message_posted",
        messageId: "message-5",
        actorAgentId: "be-1",
        taskId: "api",
        summary: "Initial kickoff message",
      },
    ];
    const outOfWindowWithClue = resolveBoardJump(
      { kind: "message", revision: 5 },
      activeFilter,
      index,
      events,
    );
    assert.equal(outOfWindowWithClue.status, "out-of-window");
    assert.equal(outOfWindowWithClue.targetRevision, 5);
    assert.equal(outOfWindowWithClue.activityEvent?.seq, 14);
    assert.equal(outOfWindowWithClue.activityEvent?.messageId, "message-5");

    // Out-of-window #2 without any activity clue
    const outOfWindowNoClue = resolveBoardReference(
      { kind: "message", revision: 2 },
      index,
      events,
    );
    assert.equal(outOfWindowNoClue.kind, "message");
    assert.equal(outOfWindowNoClue.status, "out-of-window");
    assert.equal(outOfWindowNoClue.activityEvent, null);

    // Invalid revision
    const invalidRef = resolveBoardJump(
      { kind: "message", revision: 0 },
      activeFilter,
      index,
    );
    assert.equal(invalidRef.status, "invalid");
  });

  it("builds card presentation with collapsed recipients (+N), role icons, deterministic HH:mm, taskId vs toTaskId, and private placeholders", () => {
    const msgDirectedMulti = makeMessage({
      messageId: "message-42",
      kind: "finding",
      fromAgentId: "cmd-1",
      fromRoleId: "commander",
      taskId: "api",
      body: "Directed multi-recipient note.",
      createdAtMs: Date.UTC(2026, 5, 1, 9, 5, 0),
    });
    const msgPublicScoped = makeMessage({
      messageId: "message-43",
      kind: "finding",
      fromAgentId: "cmd-1",
      fromRoleId: "commander",
      taskId: "api",
      body: "Sync complete.",
      createdAtMs: Date.UTC(2026, 5, 1, 9, 6, 0),
    });
    const msgPrivate = makeMessage({
      messageId: "opaque-legacy-id-abcdef123456",
      kind: "blocker",
      fromAgentId: "be-1",
      fromRoleId: "backend",
      toAgentId: "cmd-1",
      taskId: "api",
      toTaskId: null,
      body: "[REDACTED]",
      createdAtMs: Date.UTC(2026, 5, 1, 23, 59, 0),
    });

    const routes: SwarmDashboardMessageRoute[] = [
      {
        messageId: "message-42",
        revision: 42,
        toAgentIds: ["fe-1", "fe-2", "qa-1"],
        audience: "direct",
        recipientCount: 5,
        recipientsTruncated: true,
      },
      {
        messageId: "message-43",
        revision: 43,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
      },
    ];

    const displayMap = new Map([
      ["cmd-1", { label: "Commander", disambiguator: null, fullLabel: "Commander" }],
      ["fe-1", { label: "Frontend", disambiguator: "fe-1", fullLabel: "Frontend · fe-1" }],
      ["fe-2", { label: "Frontend", disambiguator: "fe-2", fullLabel: "Frontend · fe-2" }],
      ["qa-1", { label: "QA", disambiguator: null, fullLabel: "QA" }],
      ["be-1", { label: "Backend", disambiguator: null, fullLabel: "Backend" }],
    ]);

    const index = buildBoardMessageIndex(
      [msgDirectedMulti, msgPublicScoped, msgPrivate],
      routes,
      [],
      displayMap,
    );
    const utcFormatter = (ms: number) => formatLocalTimeHHMM(ms, { utc: true });

    const presDirected = buildBoardMessagePresentation(
      index.byMessageId.get("message-42")!,
      {
        agentDisplayMap: displayMap,
        formatTime: utcFormatter,
        roleKindByAgentId: new Map([["cmd-1", "commander"]]),
      },
    );
    assert.equal(presDirected.numberLabel, "#42");
    assert.equal(presDirected.canReferenceByNumber, true);
    assert.equal(presDirected.timeLabel, "09:05");
    assert.equal(presDirected.from.iconName, "Crown");
    assert.equal(presDirected.visibleRecipients.length, 2);
    assert.equal(presDirected.recipients.length, 3);
    assert.equal(presDirected.hiddenRecipientCount, 3); // 5 total - 2 visible
    assert.equal(presDirected.truncatedRecipientCount, 2); // 5 total - 3 public
    assert.equal(presDirected.recipientsTruncated, true);
    assert.equal(presDirected.sourceTaskId, "api");
    assert.equal(presDirected.targetTaskId, null);
    assert.equal(presDirected.isPrivatePlaceholder, true);
    assert.equal(presDirected.displayBody, null);

    const presPublic = buildBoardMessagePresentation(
      index.byMessageId.get("message-43")!,
      {
        agentDisplayMap: displayMap,
        formatTime: utcFormatter,
        roleKindByAgentId: new Map([["cmd-1", "commander"]]),
      },
    );
    assert.equal(presPublic.numberLabel, "#43");
    assert.equal(presPublic.isPrivatePlaceholder, false);
    assert.equal(presPublic.displayBody, "Sync complete.");

    const presPrivate = buildBoardMessagePresentation(
      index.byMessageId.get("opaque-legacy-id-abcdef123456")!,
      {
        agentDisplayMap: displayMap,
        formatTime: utcFormatter,
      },
    );
    assert.equal(presPrivate.numberLabel, null);
    assert.equal(presPrivate.canReferenceByNumber, false);
    assert.equal(presPrivate.fallbackIdLabel, "opaque…3456");
    assert.equal(presPrivate.timeLabel, "23:59");
    assert.equal(presPrivate.from.iconName, "Server");
    assert.equal(presPrivate.isPrivatePlaceholder, true);
    assert.equal(presPrivate.displayBody, null);
    assert.equal(presPrivate.routeDegraded, true);

    assert.equal(isSwarmBoardPrivatePlaceholder("[REDACTED]"), true);
    assert.equal(isSwarmBoardPrivatePlaceholder("  [PRIVATE]  "), true);
    assert.equal(isSwarmBoardPrivatePlaceholder("Public message"), false);
    assert.equal(resolveSwarmRoleIconName("frontend", "worker"), "Layout");
    assert.equal(resolveSwarmRoleIconName("custom", "helper"), "Sparkles");
  });

  it("P1-1: defensively redacts legacy unredacted directed and contract messages before presentation and search indexing", () => {
    const messages = [
      makeMessage({
        messageId: "message-101",
        kind: "finding",
        fromAgentId: "be-1",
        toAgentId: "fe-1",
        body: "TOPSECRET_DIRECT_LEGACY_PAYLOAD",
      }),
      makeMessage({
        messageId: "message-102",
        kind: "finding",
        fromAgentId: "be-1",
        toRoleId: "qa",
        body: "TOPSECRET_ROLE_LEGACY_PAYLOAD",
      }),
      makeMessage({
        messageId: "message-103",
        kind: "finding",
        fromAgentId: "be-1",
        toTaskId: "task-secret",
        body: "TOPSECRET_TASK_LEGACY_PAYLOAD",
      }),
      makeMessage({
        messageId: "message-104",
        kind: "contract",
        fromAgentId: "be-1",
        body: "TOPSECRET_CONTRACT_LEGACY_PAYLOAD",
      }),
      makeMessage({
        messageId: "message-105",
        kind: "finding",
        fromAgentId: "be-1",
        body: "TOPSECRET_DIRECT_ROUTE_PAYLOAD",
      }),
    ];
    // Routes omit 101-103 (legacy server degradation) and mark 105 as direct
    const routes: SwarmDashboardMessageRoute[] = [
      {
        messageId: "message-104",
        revision: 104,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
      },
      {
        messageId: "message-105",
        revision: 105,
        toAgentIds: ["fe-1"],
        audience: "direct",
        recipientCount: 1,
        recipientsTruncated: false,
      },
    ];

    const index = buildBoardMessageIndex(messages, routes);
    for (const id of [
      "message-101",
      "message-102",
      "message-103",
      "message-104",
      "message-105",
    ]) {
      const entry = index.byMessageId.get(id)!;
      assert.equal(entry.isPrivate, true, `${id} must be marked isPrivate=true`);
      assert.equal(entry.isPrivatePlaceholder, true);
      assert.equal(entry.message.body.includes("TOPSECRET"), false);
      assert.equal(entry.searchableText.includes("topsecret"), false);
      const pres = buildBoardMessagePresentation(entry);
      assert.equal(pres.isPrivate, true);
      assert.equal(pres.isPrivatePlaceholder, true);
      assert.equal(pres.displayBody, null);
    }

    // Searching any leaked plaintext keyword MUST return 0 hits!
    for (const secret of [
      "TOPSECRET_DIRECT_LEGACY_PAYLOAD",
      "TOPSECRET_ROLE_LEGACY_PAYLOAD",
      "TOPSECRET_TASK_LEGACY_PAYLOAD",
      "TOPSECRET_CONTRACT_LEGACY_PAYLOAD",
      "TOPSECRET_DIRECT_ROUTE_PAYLOAD",
      "TOPSECRET",
    ]) {
      assert.equal(
        filterBoardMessages(index, { query: secret }).matchedCount,
        0,
        `Search for "${secret}" must return 0 hits`,
      );
    }
  });

  it("P1-3: blocks #N and messageId jumps targeting private/redacted messages without clearing active filters", () => {
    const messages = [
      makeMessage({
        messageId: "message-30",
        kind: "finding",
        fromAgentId: "be-1",
        toAgentId: "fe-1",
        body: "Secret directed payload",
      }),
      makeMessage({
        messageId: "message-31",
        kind: "evidence",
        fromAgentId: "cmd-1",
        body: "Public announcement",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      {
        messageId: "message-30",
        revision: 30,
        toAgentIds: ["fe-1"],
        audience: "direct",
        recipientCount: 1,
        recipientsTruncated: false,
      },
      {
        messageId: "message-31",
        revision: 31,
        toAgentIds: [],
        audience: "announcement",
        recipientCount: 0,
        recipientsTruncated: false,
      },
    ];
    const index = buildBoardMessageIndex(messages, routes);
    const activeFilter = {
      ...DEFAULT_BOARD_MESSAGE_FILTER,
      query: "announcement",
      kind: "evidence" as const,
      scope: "announcement" as const,
    };

    const byRev = resolveBoardJump(
      { kind: "message", revision: 30 },
      activeFilter,
      index,
    );
    assert.equal(byRev.status, "blocked");
    assert.equal(byRev.targetMessageId, "message-30");
    assert.deepEqual(byRev.clearedFilterKeys, []);
    assert.equal(byRev.previousFilter, null);
    assert.deepEqual(byRev.nextFilter, activeFilter);

    const byId = resolveBoardJump(
      { kind: "messageId", messageId: "message-30" },
      activeFilter,
      index,
    );
    assert.equal(byId.status, "blocked");
    assert.deepEqual(byId.clearedFilterKeys, []);
    assert.deepEqual(byId.nextFilter, activeFilter);
  });

  it("R2-3-P1-1 & #3: combines all route and summary directed evidence across scoped+toRoleId, unknown+toAgentIds, and legacy toTaskIds/toAgentIds/toRoleId/toTaskId", () => {
    const legacyWithTaskIds = {
      ...makeMessage({
        messageId: "message-203",
        kind: "finding",
        fromAgentId: "be-1",
        taskId: "api",
        body: "LEAKED_LEGACY_TOTASKIDS_SECRET",
      }),
      toTaskIds: ["task-target-9"],
    } as WorkspaceSwarmMessageSummary;
    const legacyWithAgentIds = {
      ...makeMessage({
        messageId: "message-204",
        kind: "finding",
        fromAgentId: "be-1",
        body: "LEAKED_LEGACY_TOAGENTIDS_SECRET",
      }),
      toAgentIds: ["fe-2"],
    } as WorkspaceSwarmMessageSummary;

    const messages: WorkspaceSwarmMessageSummary[] = [
      // Combo 1: audience "scoped" with non-empty msg.toRoleId
      makeMessage({
        messageId: "message-201",
        kind: "finding",
        fromAgentId: "be-1",
        toRoleId: "reviewer",
        taskId: "api",
        body: "LEAKED_SCOPED_TOROLE_SECRET",
      }),
      // Combo 2: audience "unknown" with non-empty route.toAgentIds
      makeMessage({
        messageId: "message-202",
        kind: "finding",
        fromAgentId: "be-1",
        body: "LEAKED_UNKNOWN_ROUTE_AGENTS_SECRET",
      }),
      // Combo 3: legacy/extra directed fields (toTaskIds, toAgentIds, toRoleId, toTaskId)
      legacyWithTaskIds,
      legacyWithAgentIds,
      makeMessage({
        messageId: "message-205",
        kind: "finding",
        fromAgentId: "be-1",
        toTaskId: "task-secret",
        body: "LEAKED_SCOPED_TOTASKID_SECRET",
      }),
      // Control: plain public task-scoped message without any directed target remains public
      makeMessage({
        messageId: "message-206",
        kind: "evidence",
        fromAgentId: "be-1",
        taskId: "api",
        body: "PUBLIC_SCOPED_PROGRESS_NOTE",
      }),
    ];

    const routes: SwarmDashboardMessageRoute[] = [
      {
        messageId: "message-201",
        revision: 201,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
      },
      {
        messageId: "message-202",
        revision: 202,
        toAgentIds: ["fe-1"],
        audience: "unknown",
        recipientCount: 1,
        recipientsTruncated: false,
      },
      {
        messageId: "message-205",
        revision: 205,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
      },
      {
        messageId: "message-206",
        revision: 206,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
      },
    ];

    const index = buildBoardMessageIndex(messages, routes);
    const activeFilter = {
      ...DEFAULT_BOARD_MESSAGE_FILTER,
      kind: "evidence" as const,
    };

    for (const [id, rev, secret] of [
      ["message-201", 201, "LEAKED_SCOPED_TOROLE_SECRET"],
      ["message-202", 202, "LEAKED_UNKNOWN_ROUTE_AGENTS_SECRET"],
      ["message-203", 203, "LEAKED_LEGACY_TOTASKIDS_SECRET"],
      ["message-204", 204, "LEAKED_LEGACY_TOAGENTIDS_SECRET"],
      ["message-205", 205, "LEAKED_SCOPED_TOTASKID_SECRET"],
    ] as const) {
      const entry = index.byMessageId.get(id)!;
      assert.equal(entry.isPrivate, true, `${id} must be private`);
      assert.equal(entry.isPrivatePlaceholder, true, `${id} must be redacted`);
      const pres = buildBoardMessagePresentation(entry);
      assert.equal(pres.isPrivate, true);
      assert.equal(pres.displayBody, null);

      // Search must return 0 hits for leaked secret body
      assert.equal(filterBoardMessages(index, { query: secret }).matchedCount, 0);

      // Both #N and messageId jumps MUST return blocked and preserve kind filter
      const revJump = resolveBoardJump(
        { kind: "message", revision: rev },
        activeFilter,
        index,
      );
      assert.equal(revJump.status, "blocked");
      assert.deepEqual(revJump.clearedFilterKeys, []);
      assert.deepEqual(revJump.nextFilter, activeFilter);

      const idJump = resolveBoardJump(
        { kind: "messageId", messageId: id },
        activeFilter,
        index,
      );
      assert.equal(idJump.status, "blocked");
      assert.deepEqual(idJump.clearedFilterKeys, []);
      assert.deepEqual(idJump.nextFilter, activeFilter);
    }

    // Control: plain public task-scoped message stays public & searchable
    const publicEntry = index.byMessageId.get("message-206")!;
    assert.equal(publicEntry.isPrivate, false);
    assert.equal(
      buildBoardMessagePresentation(publicEntry).displayBody,
      "PUBLIC_SCOPED_PROGRESS_NOTE",
    );
    assert.equal(
      filterBoardMessages(index, { query: "PUBLIC_SCOPED_PROGRESS_NOTE" })
        .matchedCount,
      1,
    );
  });

  it("P2-3: enforces strict contiguous literal substring matching for multi-word search queries", () => {
    const messages = [
      makeMessage({
        messageId: "message-50",
        kind: "finding",
        fromAgentId: "be-1",
        body: "Deploy to staging, then roll back.",
      }),
    ];
    const routes: SwarmDashboardMessageRoute[] = [
      {
        messageId: "message-50",
        revision: 50,
        toAgentIds: [],
        audience: "announcement",
        recipientCount: 0,
        recipientsTruncated: false,
      },
    ];
    const index = buildBoardMessageIndex(messages, routes);

    // Reordered / non-contiguous multi-word query MUST NOT match
    assert.equal(
      filterBoardMessages(index, { query: "staging deploy" }).matchedCount,
      0,
    );
    assert.equal(
      filterBoardMessages(index, { query: "deploy back" }).matchedCount,
      0,
    );
    // Exact contiguous literal substring MUST match (case/whitespace normalized)
    assert.deepEqual(
      filterBoardMessages(index, { query: "Deploy to staging" }).items.map(
        (e) => e.messageId,
      ),
      ["message-50"],
    );
    assert.deepEqual(
      filterBoardMessages(index, { query: "  deploy   to   staging  " }).items.map(
        (e) => e.messageId,
      ),
      ["message-50"],
    );
  });

  it("R3-3-P1-1: defensively redacts scoped finding with route.contractKey or msg.contractKey while preserving plain public scoped updates", () => {
    const legacyMsgWithContractKey = {
      ...makeMessage({
        messageId: "message-302",
        kind: "finding",
        fromAgentId: "be-1",
        taskId: "api",
        body: "LEAKED_LEGACY_MSG_CONTRACT_KEY_SECRET",
      }),
      contractKey: "schema.legacy",
    } as WorkspaceSwarmMessageSummary;

    const messages: WorkspaceSwarmMessageSummary[] = [
      makeMessage({
        messageId: "message-301",
        kind: "finding",
        fromAgentId: "be-1",
        taskId: "api",
        body: "LEAKED_ROUTE_CONTRACT_KEY_SECRET",
      }),
      legacyMsgWithContractKey,
      makeMessage({
        messageId: "message-303",
        kind: "finding",
        fromAgentId: "be-1",
        taskId: "api",
        body: "PUBLIC_PLAIN_SCOPED_PROGRESS_UPDATE",
      }),
      makeMessage({
        messageId: "message-304",
        kind: "evidence",
        fromAgentId: "be-1",
        taskId: "api",
        body: "Visible evidence anchor",
      }),
    ];

    const routes: SwarmDashboardMessageRoute[] = [
      {
        messageId: "message-301",
        revision: 301,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
        contractKey: "openapi.v3",
        contractVersion: 1,
      },
      {
        messageId: "message-303",
        revision: 303,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
      },
      {
        messageId: "message-304",
        revision: 304,
        toAgentIds: [],
        audience: "scoped",
        recipientCount: 0,
        recipientsTruncated: false,
      },
    ];

    assert.equal(
      isSwarmBoardDefensivePrivateMessage(messages[0]!, routes[0]!, "scoped"),
      true,
    );
    assert.equal(
      isSwarmBoardDefensivePrivateMessage(messages[1]!, null, "scoped"),
      true,
    );
    assert.equal(
      isSwarmBoardDefensivePrivateMessage(messages[2]!, routes[1]!, "scoped"),
      false,
    );

    const index = buildBoardMessageIndex(messages, routes);
    const activeFilter = {
      ...DEFAULT_BOARD_MESSAGE_FILTER,
      kind: "evidence" as const,
    };

    for (const [id, rev, secret] of [
      ["message-301", 301, "LEAKED_ROUTE_CONTRACT_KEY_SECRET"],
      ["message-302", 302, "LEAKED_LEGACY_MSG_CONTRACT_KEY_SECRET"],
    ] as const) {
      const entry = index.byMessageId.get(id)!;
      assert.equal(entry.isPrivate, true, `${id} must be redacted`);
      assert.equal(entry.isPrivatePlaceholder, true);
      assert.equal(entry.message.body.includes(secret), false);
      assert.equal(buildBoardMessagePresentation(entry).displayBody, null);
      assert.equal(filterBoardMessages(index, { query: secret }).matchedCount, 0);

      const byRev = resolveBoardJump(
        { kind: "message", revision: rev },
        activeFilter,
        index,
      );
      assert.equal(byRev.status, "blocked");
      assert.deepEqual(byRev.clearedFilterKeys, []);
      assert.deepEqual(byRev.nextFilter, activeFilter);

      const byId = resolveBoardJump(
        { kind: "messageId", messageId: id },
        activeFilter,
        index,
      );
      assert.equal(byId.status, "blocked");
      assert.deepEqual(byId.clearedFilterKeys, []);
      assert.deepEqual(byId.nextFilter, activeFilter);
    }

    // Control: plain public scoped finding without contractKey remains visible, searchable, and jumpable
    const publicEntry = index.byMessageId.get("message-303")!;
    assert.equal(publicEntry.isPrivate, false);
    assert.equal(publicEntry.isPrivatePlaceholder, false);
    assert.equal(
      buildBoardMessagePresentation(publicEntry).displayBody,
      "PUBLIC_PLAIN_SCOPED_PROGRESS_UPDATE",
    );
    assert.equal(
      filterBoardMessages(index, { query: "PUBLIC_PLAIN_SCOPED_PROGRESS_UPDATE" })
        .matchedCount,
      1,
    );
    const publicJump = resolveBoardJump(
      { kind: "message", revision: 303 },
      activeFilter,
      index,
    );
    assert.equal(publicJump.status, "unfiltered");
    assert.equal(publicJump.targetMessageId, "message-303");

    // R4-3-P1-1: Private/redacted entries MUST return 0 hits for ANY keyword search
    // (contractKey, contractKey@v1, contractVersion, #301, sender, task), while empty-query
    // filters still show placeholders and public keyword search remains intact.
    assert.equal(index.byMessageId.get("message-301")?.searchableText, "");
    assert.equal(index.byMessageId.get("message-302")?.searchableText, "");
    for (const privateMetadataQuery of [
      "openapi.v3",
      "openapi.v3@v1",
      "@v1",
      "v1",
      "#301",
      "#302",
      "schema.legacy",
    ]) {
      assert.equal(
        filterBoardMessages(index, { query: privateMetadataQuery }).matchedCount,
        0,
        `Private metadata query "${privateMetadataQuery}" must return 0 hits`,
      );
    }
    // Public entry search by body, revision #303, and taskId still matches only public entries
    assert.deepEqual(
      filterBoardMessages(index, { query: "#303" }).items.map((e) => e.messageId),
      ["message-303"],
    );
    assert.deepEqual(
      filterBoardMessages(index, { query: "api" }).items.map((e) => e.messageId),
      ["message-303", "message-304"],
    );
    // Empty query keeps private placeholder cards visible under kind/scope filters
    assert.deepEqual(
      filterBoardMessages(index, { query: "   ", kind: "finding" }).items.map(
        (e) => e.messageId,
      ),
      ["message-301", "message-302", "message-303"],
    );
  });

  it("R3-3-P2-1: classifies legacy commander broadcasts via shared isLegacySwarmAnnouncementMessage helper", () => {
    const legacyAnnouncement = makeMessage({
      messageId: "message-401",
      kind: "finding",
      fromAgentId: "cmd-root",
      fromRoleId: "commander",
      toAgentId: null,
      toRoleId: null,
      toTaskId: null,
      taskId: null,
      body: "Global kickoff for everyone.",
    });
    const legacyScopedCommander = makeMessage({
      messageId: "message-402",
      kind: "finding",
      fromAgentId: "cmd-root",
      fromRoleId: "commander",
      taskId: "api",
      body: "Task-scoped commander update.",
    });
    const legacyContractCommander = makeMessage({
      messageId: "message-403",
      kind: "contract",
      fromAgentId: "cmd-root",
      fromRoleId: "commander",
      taskId: null,
      body: "Contract note.",
    });
    const legacyDirectedCommander = makeMessage({
      messageId: "message-404",
      kind: "mention",
      fromAgentId: "cmd-root",
      fromRoleId: "commander",
      toAgentId: "worker-1",
      taskId: null,
      body: "Direct ping.",
    });
    const legacyWorkerBroadcast = makeMessage({
      messageId: "message-405",
      kind: "finding",
      fromAgentId: "worker-1",
      fromRoleId: "frontend",
      taskId: null,
      body: "Worker note without task.",
    });

    assert.equal(isLegacySwarmAnnouncementMessage(legacyAnnouncement, "cmd-root"), true);
    assert.equal(isLegacySwarmAnnouncementMessage(legacyAnnouncement, null), false);
    assert.equal(isLegacySwarmAnnouncementMessage(legacyScopedCommander, "cmd-root"), false);
    assert.equal(isLegacySwarmAnnouncementMessage(legacyContractCommander, "cmd-root"), false);
    assert.equal(isLegacySwarmAnnouncementMessage(legacyDirectedCommander, "cmd-root"), false);
    assert.equal(isLegacySwarmAnnouncementMessage(legacyWorkerBroadcast, "cmd-root"), false);

    const legacyIndex = buildBoardMessageIndex(
      [
        legacyAnnouncement,
        legacyScopedCommander,
        legacyContractCommander,
        legacyDirectedCommander,
        legacyWorkerBroadcast,
      ],
      null,
      [],
      null,
      "cmd-root",
    );
    assert.equal(legacyIndex.byMessageId.get("message-401")?.audience, "announcement");
    assert.equal(legacyIndex.byMessageId.get("message-402")?.audience, "scoped");
    assert.equal(legacyIndex.byMessageId.get("message-403")?.audience, "scoped");
    assert.equal(legacyIndex.byMessageId.get("message-404")?.audience, "direct");
    assert.equal(legacyIndex.byMessageId.get("message-405")?.audience, "unknown");

    const announcementFilterRes = filterBoardMessages(legacyIndex, {
      scope: "announcement",
    });
    assert.deepEqual(
      announcementFilterRes.items.map((e) => e.messageId),
      ["message-401"],
    );
  });

  it("keeps swarm-board-model.ts free of React, DOM, timers, and dynamic RegExp compilation", () => {
    const source = fs.readFileSync(
      path.join(REPO_ROOT, "client", "swarm-board-model.ts"),
      "utf8",
    );
    assert.doesNotMatch(source, /from\s+["']react["']/);
    assert.doesNotMatch(source, /from\s+["']react-native["']/);
    assert.doesNotMatch(
      source,
      /\b(?:window\.|document\.|globalThis\.window|globalThis\.document|setInterval\s*\(|setTimeout\s*\()/,
    );
    assert.doesNotMatch(source, /\bnew\s+RegExp\s*\(/);
  });
});

function makeSeat(
  overrides: Partial<SwarmTaskParticipantSummary> & { readonly agentId: string },
): SwarmTaskParticipantSummary {
  return {
    claimId: `claim-${overrides.agentId}`,
    workerId: `worker-${overrides.agentId}`,
    roleId: "backend",
    status: "in_progress",
    updatedAtMs: 100,
    ...overrides,
  };
}

function makeFileClaim(
  overrides: Partial<WorkspaceSwarmFileClaimSummary> = {},
): WorkspaceSwarmFileClaimSummary {
  return {
    path: "src/api.ts",
    taskId: "api",
    ownerAgentId: "agent-a",
    ownerRoleId: "backend",
    isolation: "inherit",
    workspaceId: "ws-main",
    claimedAtMs: 100,
    ...overrides,
  };
}

function makeWorker(
  overrides: Partial<SwarmPoolWorkerSummary> & { readonly workerId: string },
): SwarmPoolWorkerSummary {
  return {
    agentId: null,
    roleId: "backend",
    provider: "codex",
    workspaceId: "ws-main",
    state: "idle",
    currentClaimId: null,
    currentTaskId: null,
    completedCount: 0,
    lastActiveAtMs: 100,
    idleSinceMs: null,
    retireRequested: false,
    ...overrides,
  };
}

/** Parsed with the shared schema, so a fixture cannot drift from what the server sends. */
function makeEvent(
  overrides: Partial<SwarmEvent> & Pick<SwarmEvent, "seq" | "kind">,
): SwarmEvent {
  return SwarmEventSchema.parse({ revision: 10, atMs: 100, ...overrides });
}

describe("swarm-board-model: collaborators, files, and counts (v0.22.0)", () => {
  const messages = [
    makeMessage({ messageId: "message-1", fromAgentId: "agent-a", toAgentId: "agent-b" }),
    makeMessage({ messageId: "message-2", fromAgentId: "agent-c" }),
    makeMessage({ messageId: "message-3", fromAgentId: "agent-d" }),
  ];

  it("filters messages by several participants at once", () => {
    const index = buildBoardMessageIndex(messages);
    const idsFor = (filter: Parameters<typeof filterBoardMessages>[1]) =>
      filterBoardMessages(index, filter).items.map((entry) => entry.messageId);

    assert.deepEqual(idsFor({ participantAgentIds: ["agent-b", "agent-c"] }), [
      "message-1",
      "message-2",
    ]);
    assert.deepEqual(
      idsFor({ participantAgentIds: ["agent-b", "agent-c"], participantAgentId: "agent-a" }),
      ["message-1"],
    );
    assert.deepEqual(idsFor({ participantAgentIds: ["agent-z"] }), []);
    assert.equal(hasActiveBoardMessageFilter({ participantAgentIds: ["agent-b"] }), true);

    // Nothing selected, or a filter saved before the field existed.
    for (const filter of [{ participantAgentIds: [] }, { participantAgentIds: null }, {}]) {
      assert.equal(hasActiveBoardMessageFilter(filter), false);
      assert.equal(filterBoardMessages(index, filter).hasActiveFilter, false);
      assert.equal(idsFor(filter).length, messages.length);
    }
    assert.equal(hasActiveBoardMessageFilter(DEFAULT_BOARD_MESSAGE_FILTER), false);
  });

  it("clears the participant selection on a jump only when it hides the target", () => {
    const index = buildBoardMessageIndex(messages);
    const filter = { participantAgentIds: ["agent-b", "agent-c"], taskId: "api" };

    const hidden = resolveBoardJump({ kind: "message", revision: 3 }, filter, index);
    assert.equal(hidden.status, "unfiltered");
    assert.deepEqual(hidden.clearedFilterKeys, ["participantAgentIds"]);
    assert.equal(hidden.nextFilter.participantAgentIds, null);
    assert.equal(hidden.nextFilter.taskId, "api");
    assert.deepEqual(hidden.previousFilter?.participantAgentIds, filter.participantAgentIds);

    const visible = resolveBoardJump({ kind: "message", revision: 2 }, filter, index);
    assert.equal(visible.status, "visible");
    assert.deepEqual(visible.nextFilter.participantAgentIds, filter.participantAgentIds);
  });

  it("offers everyone with a seat in a collaborative task as a filter option", () => {
    const tasks = [
      makeTask({
        taskId: "review",
        claimMode: "collaborative",
        participants: [
          makeSeat({ agentId: "agent-f", roleId: "frontend" }),
          makeSeat({ agentId: "agent-b", status: "submitted" }),
        ],
      }),
      makeTask({
        taskId: "design",
        claimMode: "collaborative",
        participants: [makeSeat({ agentId: "agent-b", claimId: "claim-b2" })],
      }),
      makeTask({
        taskId: "solo",
        claimMode: "exclusive",
        participants: [makeSeat({ agentId: "agent-s" })],
      }),
      makeTask({ taskId: "legacy" }),
    ];
    const collaborators = listBoardCollaborators(tasks, new Map([["agent-f", "Mina"]]));
    assert.deepEqual(
      collaborators.map(({ agentId, roleId, fullLabel, taskIds }) => ({
        agentId,
        roleId,
        fullLabel,
        taskIds,
      })),
      [
        {
          agentId: "agent-b",
          roleId: "backend",
          fullLabel: "backend · agent-b",
          taskIds: ["review", "design"],
        },
        { agentId: "agent-f", roleId: "frontend", fullLabel: "Mina", taskIds: ["review"] },
      ],
    );
    assert.deepEqual(listBoardCollaborators([makeTask({ taskId: "legacy" })]), []);
    assert.deepEqual(listBoardCollaborators(undefined), []);
  });

  it("groups held files by claim, workspace, and path", () => {
    const pooled = makeFileClaim({ claimId: "c1", slotAttempt: 1 });
    const rows = buildBoardFileOccupancy(
      [
        pooled,
        { ...pooled, claimedAtMs: 300, slotAttempt: 2 },
        { ...pooled, claimedAtMs: 200 },
        { ...pooled, workspaceId: "ws-tree", isolation: "worktree" },
        { ...pooled, claimId: "c2", ownerAgentId: "agent-b" },
        { ...pooled, path: "src/web.ts" },
      ],
      new Map([["agent-a", "Avery"]]),
    );
    assert.deepEqual(
      rows.map((row) => [
        row.claimId,
        row.workspaceId,
        row.path,
        row.claimedAtMs,
        row.slotAttempt,
        row.holder.fullLabel,
      ]),
      [
        ["c1", "ws-main", "src/api.ts", 300, 2, "Avery"],
        ["c1", "ws-tree", "src/api.ts", 100, 1, "Avery"],
        ["c2", "ws-main", "src/api.ts", 100, 1, "backend · agent-b"],
        ["c1", "ws-main", "src/web.ts", 100, 1, "Avery"],
      ],
    );
    assert.equal(new Set(rows.map((row) => row.key)).size, rows.length);

    assert.deepEqual(filterBoardFileOccupancy(rows, ["agent-b"]), [rows[2]]);
    assert.deepEqual(filterBoardFileOccupancy(rows, []), rows);
    assert.deepEqual(buildBoardFileOccupancy(undefined), []);
  });

  it("keeps file claims without a claim ID apart by task and owner", () => {
    const claims = [
      makeFileClaim(),
      makeFileClaim({ taskId: "web" }),
      makeFileClaim({ ownerAgentId: "agent-b" }),
      makeFileClaim({ workspaceId: null }),
    ];
    const rows = buildBoardFileOccupancy(claims);
    assert.equal(new Set(rows.map((row) => row.key)).size, claims.length);
    assert.deepEqual(
      rows.map(({ key: _key, holder: _holder, ...claim }) => claim),
      claims,
    );
  });

  it("never mixes held files with seats", () => {
    const review = makeTask({
      taskId: "review",
      claimMode: "collaborative",
      claimCount: 5,
      participantCount: 3,
      submittedCount: 1,
    });
    assert.deepEqual(buildBoardTaskCounts(review), {
      claimCount: 5,
      participantCount: 3,
      submittedCount: 1,
    });
    assert.deepEqual(
      buildBoardTaskCounts(
        makeTask({
          taskId: "review",
          claimMode: "collaborative",
          claimCount: 0,
          participants: [
            makeSeat({ agentId: "agent-a" }),
            makeSeat({ agentId: "agent-b", status: "submitted" }),
            makeSeat({ agentId: "agent-c", status: "revoked" }),
          ],
        }),
        [makeFileClaim({ taskId: "review" })],
      ),
      { claimCount: 0, participantCount: 2, submittedCount: 1 },
    );

    // A single-worker task has no seats to count, even when the pool reports its worker.
    const api = makeTask({ taskId: "api", claimMode: "exclusive", participantCount: 1 });
    const claims = [makeFileClaim(), makeFileClaim({ path: "b.ts" }), makeFileClaim({ taskId: "web" })];
    assert.deepEqual(buildBoardTaskCounts(api, claims), {
      claimCount: 2,
      participantCount: null,
      submittedCount: null,
    });
    assert.deepEqual(buildBoardTaskCounts(makeTask({ taskId: "api" })), {
      claimCount: null,
      participantCount: null,
      submittedCount: null,
    });
  });
});

describe("swarm-board-model: pool activity (v0.22.0)", () => {
  const seat = (agentId: string, taskId: string, summary: string) => ({
    kind: "participant_changed" as const,
    taskId,
    claimId: `${taskId}-${agentId}`,
    workerId: `worker-${agentId}`,
    ownerAgentId: agentId,
    summary,
  });
  const parts = (fullLabel: string) => {
    const [label, disambiguator = null] = fullLabel.split(" · ");
    return { label, disambiguator, fullLabel };
  };
  const context = {
    tasks: [
      makeTask({ taskId: "idea", status: "pending", pendingReason: "waiting_approval" }),
      makeTask({ taskId: "fix", status: "pending", pendingReason: "ready" }),
    ],
    workerSummaries: [
      makeWorker({ workerId: "worker-agent-a", agentId: "agent-a" }),
      makeWorker({ workerId: "worker-agent-b", agentId: "agent-b", roleId: "qa" }),
      makeWorker({ workerId: "worker-new", state: "opening" }),
    ],
    agentDisplayMap: new Map([["agent-a", "Avery"]]),
  };
  const avery = parts("Avery");

  it("tells tasks posted by pool workers from tasks anyone else created", () => {
    const post = { kind: "task_created" as const, actorAgentId: "agent-b", actorRoleId: "qa" };
    const notes = buildBoardActivityNotes(
      [
        makeEvent({ ...post, seq: 1, taskId: "fix" }),
        makeEvent({ ...post, seq: 2, taskId: "idea" }),
        makeEvent({ ...post, seq: 3, taskId: "plan", actorAgentId: "root", actorRoleId: "commander" }),
        makeEvent({ ...post, seq: 4, taskId: "child", actorAgentId: "lead-1", actorRoleId: "lead" }),
      ],
      context,
    );
    const worker = parts("qa · agent-b");
    assert.deepEqual([...notes], [
      [1, { kind: "worker_post", worker, taskId: "fix", awaitingApproval: false }],
      [2, { kind: "worker_post", worker, taskId: "idea", awaitingApproval: true }],
    ]);
  });

  it("reads a submission and a new claim in one commit as a handoff", () => {
    const events = [
      makeEvent({ ...seat("agent-a", "api", "submitted"), seq: 1 }),
      makeEvent({ ...seat("agent-b", "docs", "in_progress"), seq: 2 }),
      makeEvent({ ...seat("agent-a", "web", "claimed"), seq: 3 }),
    ];
    const expected = [
      [1, { kind: "claim", worker: avery, taskId: "api", status: "submitted" }],
      [2, { kind: "claim", worker: parts("qa · agent-b"), taskId: "docs", status: "in_progress" }],
      [3, { kind: "handoff", worker: avery, fromTaskId: "api", toTaskId: "web" }],
    ];
    assert.deepEqual([...buildBoardActivityNotes(events, context)], expected);
    // The drawer lists the newest event first.
    assert.deepEqual(
      [...buildBoardActivityNotes([...events].reverse(), context)],
      [...expected].reverse(),
    );
  });

  it("does not read unrelated claims as a handoff", () => {
    const claimed = (agentId: string) => ({ ...seat(agentId, "web", "claimed"), seq: 2 });
    const cases: Record<string, readonly [Partial<SwarmEvent>, Partial<SwarmEvent>]> = {
      "a later commit": [seat("agent-a", "api", "submitted"), { ...claimed("agent-a"), revision: 11 }],
      "another worker": [seat("agent-a", "api", "submitted"), claimed("agent-b")],
      "a revoked seat": [seat("agent-a", "api", "revoked"), claimed("agent-a")],
      "the same task": [seat("agent-a", "web", "submitted"), claimed("agent-a")],
    };
    for (const [name, [first, second]] of Object.entries(cases)) {
      const notes = buildBoardActivityNotes(
        [
          makeEvent({ kind: "participant_changed", seq: 1, ...first }),
          makeEvent({ kind: "participant_changed", seq: 2, ...second }),
        ],
        context,
      );
      assert.deepEqual([...notes.values()].map((note) => note.kind), ["claim", "claim"], name);
    }
  });

  it("names workers by agent, then by worker ID, and pool changes by who made them", () => {
    const notes = buildBoardActivityNotes(
      [
        makeEvent({
          kind: "worker_changed",
          seq: 1,
          workerId: "worker-agent-a",
          ownerAgentId: "agent-a",
          summary: "working",
          taskId: "api",
          attempt: 1,
        }),
        makeEvent({ kind: "worker_changed", seq: 2, workerId: "worker-new", summary: "opening" }),
        // This worker is gone from the snapshot, so its earlier event names it.
        makeEvent({
          kind: "worker_changed",
          seq: 3,
          workerId: "worker-old",
          ownerAgentId: "agent-old",
          summary: "retired",
        }),
        makeEvent({ kind: "worker_changed", seq: 4, workerId: "worker-old", summary: "removed" }),
        // The agent this worker ran before keeps its own name.
        makeEvent({
          kind: "worker_changed",
          seq: 5,
          workerId: "worker-agent-b",
          ownerAgentId: "agent-b0",
          summary: "unknown",
        }),
        makeEvent({
          kind: "pool_changed",
          seq: 6,
          actorAgentId: "root",
          actorRoleId: "commander",
        }),
        makeEvent({ kind: "pool_changed", seq: 7 }),
      ],
      context,
    );
    assert.deepEqual([...notes.values()], [
      { kind: "worker_state", worker: avery, state: "working", taskId: "api" },
      { kind: "worker_state", worker: parts("backend · worker-new"), state: "opening", taskId: null },
      { kind: "worker_state", worker: parts("agent-old"), state: "retired", taskId: null },
      { kind: "worker_state", worker: parts("agent-old"), state: "removed", taskId: null },
      { kind: "worker_state", worker: parts("qa · agent-b0"), state: "unknown", taskId: null },
      { kind: "pool", actor: parts("commander · root") },
      { kind: "pool", actor: null },
    ]);
  });

  it("adds no note to legacy events or to a status it does not know", () => {
    const poolKinds = ["participant_changed", "worker_changed", "pool_changed"];
    const legacy = SWARM_EVENT_KINDS.filter((kind) => !poolKinds.includes(kind)).map(
      // Not every kind allows all of these fields, but the notes must not care.
      (kind, index): SwarmEvent => ({
        seq: index + 1,
        revision: 10,
        atMs: 100,
        kind,
        taskId: "api",
        actorAgentId: "lead-1",
        ownerAgentId: "agent-a",
        summary: "submitted",
      }),
    );
    assert.equal(buildBoardActivityNotes(legacy).size, 0);
    assert.equal(buildBoardActivityNotes(legacy, context).size, 0);

    for (const summary of ["[REDACTED]", "paused_by_policy", "constructor", undefined]) {
      const unknown = [
        makeEvent({ ...seat("agent-a", "api", "claimed"), seq: 1, summary }),
        makeEvent({ kind: "worker_changed", seq: 2, workerId: "worker-agent-a", summary }),
      ];
      assert.equal(buildBoardActivityNotes(unknown, context).size, 0, String(summary));
    }
    assert.equal(buildBoardActivityNotes(undefined).size, 0);
  });

  it("filters activity by everyone an event involves", () => {
    const events = [
      makeEvent({ kind: "task_created", seq: 1, taskId: "api", actorAgentId: "agent-a" }),
      makeEvent({ ...seat("agent-b", "api", "claimed"), seq: 2 }),
      makeEvent({
        kind: "review_rejected",
        seq: 3,
        taskId: "api",
        attempt: 2,
        actorAgentId: "root",
        previousOwnerAgentId: "agent-a",
      }),
      makeEvent({ kind: "peer_wake", seq: 4, actorAgentId: "root", targetAgentId: "agent-a" }),
      makeEvent({ kind: "pool_changed", seq: 5 }),
    ];
    const seqsFor = (ids: readonly string[] | null) =>
      filterBoardActivity(events, ids).map((event) => event.seq);
    assert.deepEqual(seqsFor(["agent-a"]), [1, 3, 4]);
    assert.deepEqual(seqsFor(["agent-b", "agent-z"]), [2]);
    assert.deepEqual(seqsFor([]), [1, 2, 3, 4, 5]);
    assert.deepEqual(seqsFor(null), [1, 2, 3, 4, 5]);
  });
});
