import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sampleWorkspace } from "./helpers/samples.ts";
import { collectNodesByPredicate, press, settle, textContent } from "./helpers/renderer.ts";
import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  ROSTER_TIMELINE_KIND,
  ROSTER_TIMELINE_VERSION,
  RosterTimelineItemDataSchema,
  type RosterSnapshot,
  type RosterSnapshotMember,
  type RosterSwarmProgress,
} from "../../shared/roster-timeline.ts";
import {
  deriveRosterTimelineCapacityView,
  deriveSwarmRosterProgressPill,
  planSwarmExpiryRefreshRetry,
  resolveLiveFallbackSwarmExpiresAtMs,
} from "../settings-layout-model.ts";
import {
  deriveAgentQueueBadge,
  describeAgentQueueBadge,
  describeRosterCardHeaderState,
  formatLocalTimeHms,
  formatRosterMemberConfig,
  getAgentQueueBadgeTone,
  getAgentRuntimeStatusTone,
  getAgentStatusLabelKey,
  getAgentSyncStatusTone,
  getHeaderSummaryTone,
  getRosterMemberPoolSpecs,
  groupRosterMembers,
  isPendingSyncStatus,
  shouldAutoFetchRosterDetail,
  shouldRenderEmbeddedRosterText,
  summarizeRosterSnapshot,
  toSafeIsoTimestamp,
  transformRosterToolCall,
} from "../roster-timeline-model.ts";

const cleanProgress: RosterSwarmProgress = {
  runId: "run-17",
  revision: 8,
  status: "active",
  leadCount: 2,
  helperCount: 3,
  totalTasks: 8,
  pendingTasks: 1,
  activeTasks: 3,
  blockedTasks: 0,
  doneTasks: 4,
  failedTasks: 0,
  reservedCount: 2,
  warningCount: 0,
  errorCount: 0,
  bottleneckReason: "none",
};

function makeMember(
  overrides: Partial<RosterSnapshotMember> = {},
): RosterSnapshotMember {
  return {
    roleId: "backend",
    name: "Backend Engineer",
    enabled: true,
    responsibilities: "APIs and storage",
    status: "explicit",
    configuredProvider: "codex",
    configuredModel: "gpt-5.4",
    provider: "codex",
    model: "gpt-5.4",
    thinkingOptionId: "high",
    modeId: "auto",
    fallbackReason: null,
    overriddenInSession: false,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<RosterSnapshot> = {}): RosterSnapshot {
  return {
    enabled: true,
    presetId: "default-fullstack",
    presetName: "Full-stack Development Team",
    source: "global-default",
    excludedByDirectory: null,
    members: [
      makeMember({ roleId: "backend", name: "Backend", enabled: true }),
      makeMember({
        roleId: "frontend",
        name: "Frontend",
        enabled: true,
        status: "auto-matched",
      }),
      makeMember({
        roleId: "qa",
        name: "QA Engineer",
        enabled: false,
        status: "fallback-host",
        fallbackReason: "Configured provider unavailable",
      }),
    ],
    agents: [
      {
        agentId: "ag-1",
        roleId: "backend",
        title: "Backend worker",
        provider: "codex",
        model: "gpt-5.4",
        status: "running",
        syncStatus: "in-sync",
        syncReason: null,
        targetProviderModel: null,
      },
      {
        agentId: "ag-2",
        roleId: "frontend",
        title: "Frontend worker",
        provider: "codex",
        model: "gpt-5.3",
        status: "idle",
        syncStatus: "update-in-place",
        syncReason: "Model changed",
        targetProviderModel: "codex/gpt-5.4",
      },
      {
        agentId: "ag-3",
        roleId: "qa",
        title: "Closed QA worker",
        provider: "claude",
        model: "claude-sonnet",
        status: "closed",
        syncStatus: "replace-provider",
        syncReason: "Provider changed",
        targetProviderModel: "codex/gpt-5.4",
      },
    ],
    agentListError: null,
    markdownText: null,
    ...overrides,
  };
}

describe("transformRosterToolCall", () => {
  it("returns undefined for non-roster tool calls", () => {
    const item: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-1",
      name: "team_update_member_model",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: {}, output: null },
    };
    assert.equal(transformRosterToolCall({ item, phase: "complete" }), undefined);

    const shellItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-2",
      name: "shell",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "ls" },
    };
    assert.equal(
      transformRosterToolCall({ item: shellItem, phase: "complete" }),
      undefined,
    );
  });

  it("transforms Antigravity empty-output roster calls into valid plugin timeline items", () => {
    for (const name of [
      "team_get_roster",
      "paseo.team_get_roster",
      "paseo_local.team_get_roster",
      "mcp_paseo_team_get_roster",
      "mcp__paseo__team_get_roster",
      "mcp__paseo_dev__team_get_roster",
    ]) {
      const item: ToolCallTimelineItem = {
        type: "tool_call",
        callId: `call-${name}`,
        name,
        status: "completed",
        error: null,
        detail: { type: "unknown", input: {}, output: null },
      };
      const result = transformRosterToolCall({ item, phase: "complete" });
      assert.ok(result, `Expected transform result for ${name}`);
      assert.equal(result.items.length, 1);
      const pluginItem = result.items[0];
      assert.equal(pluginItem.type, "plugin");
      assert.equal(pluginItem.id, item.callId);
      assert.equal(pluginItem.kind, ROSTER_TIMELINE_KIND);
      assert.equal(pluginItem.version, ROSTER_TIMELINE_VERSION);

      const parsed = RosterTimelineItemDataSchema.safeParse(pluginItem.data);
      assert.equal(parsed.success, true);
      if (parsed.success) {
        assert.equal(parsed.data.callId, item.callId);
        assert.equal(parsed.data.toolName, name);
        assert.equal(parsed.data.status, "completed");
        assert.equal(parsed.data.phase, "complete");
        assert.equal(parsed.data.errorText, null);
        assert.equal(parsed.data.embeddedSnapshot, null);
        assert.equal(parsed.data.embeddedText, null);
      }
    }
  });

  it("extracts embedded structured snapshots when provider returns MCP output", () => {
    const snapshot = makeSnapshot();
    const item: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-embedded",
      name: "team_get_roster",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: {
          structuredContent: snapshot,
          content: [{ type: "text", text: "## Team Roster" }],
        },
      },
    };
    const result = transformRosterToolCall({ item, phase: "complete" });
    assert.ok(result);
    const parsed = RosterTimelineItemDataSchema.parse(result.items[0].data);
    assert.equal(parsed.embeddedSnapshot?.presetId, "default-fullstack");
    assert.equal(parsed.embeddedSnapshot?.members.length, 3);
    assert.equal(parsed.embeddedText, "## Team Roster");
    assert.equal(parsed.errorText, null);
  });

  it("falls back to embedded text when output has text blocks but no structured snapshot", () => {
    const item: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-text",
      name: "team_get_roster",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: {
          content: [{ type: "text", text: "Plain roster summary" }],
        },
      },
    };
    const result = transformRosterToolCall({ item, phase: "complete" });
    assert.ok(result);
    const parsed = RosterTimelineItemDataSchema.parse(result.items[0].data);
    assert.equal(parsed.embeddedSnapshot, null);
    assert.equal(parsed.embeddedText, "Plain roster summary");
  });

  it("ignores non-unknown detail payloads and extracts errorText only on failed status", () => {
    const failedItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-failed",
      name: "team_get_roster",
      status: "failed",
      error: { message: "Daemon unreachable" },
      detail: { type: "plain_text", text: "ignored" },
    };
    const result = transformRosterToolCall({
      item: failedItem,
      phase: "streaming",
    });
    assert.ok(result);
    const parsed = RosterTimelineItemDataSchema.parse(result.items[0].data);
    assert.equal(parsed.phase, "streaming");
    assert.equal(parsed.status, "failed");
    assert.equal(parsed.errorText, "Daemon unreachable");
    assert.equal(parsed.embeddedSnapshot, null);
    assert.equal(parsed.embeddedText, null);
  });

  it("transforms Lazy MCP call_mcp_tool shell wrappers with JSON structuredContent, plain Markdown, and empty output", () => {
    const snapshot = makeSnapshot();
    const structuredShellItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-lazy-shell-json",
      name: "call_mcp_tool",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: "MCP Tool team_get_roster",
        output: JSON.stringify({
          structuredContent: snapshot,
          content: [{ type: "text", text: "## Team Roster" }],
        }),
      },
    };
    const structuredResult = transformRosterToolCall({
      item: structuredShellItem,
      phase: "complete",
    });
    assert.ok(structuredResult);
    const parsedStructured = RosterTimelineItemDataSchema.parse(
      structuredResult.items[0].data,
    );
    assert.equal(parsedStructured.callId, "call-lazy-shell-json");
    assert.equal(parsedStructured.toolName, "team_get_roster");
    assert.equal(parsedStructured.embeddedSnapshot?.presetId, "default-fullstack");
    assert.equal(parsedStructured.embeddedSnapshot?.members.length, 3);
    assert.equal(parsedStructured.embeddedText, "## Team Roster");

    const markdownShellItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-lazy-shell-md",
      name: "call_mcp_tool",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: "MCP Tool team_get_roster",
        output: "## Team Roster\n- backend: codex/gpt-5.4",
      },
    };
    const markdownResult = transformRosterToolCall({
      item: markdownShellItem,
      phase: "complete",
    });
    assert.ok(markdownResult);
    const parsedMarkdown = RosterTimelineItemDataSchema.parse(
      markdownResult.items[0].data,
    );
    assert.equal(parsedMarkdown.toolName, "team_get_roster");
    assert.equal(parsedMarkdown.embeddedSnapshot, null);
    assert.equal(
      parsedMarkdown.embeddedText,
      "## Team Roster\n- backend: codex/gpt-5.4",
    );
    assert.equal(shouldAutoFetchRosterDetail(parsedMarkdown), true);

    const emptyShellItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-lazy-shell-empty",
      name: "call_mcp_tool",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: "MCP Tool team_get_roster",
      },
    };
    const emptyResult = transformRosterToolCall({
      item: emptyShellItem,
      phase: "complete",
    });
    assert.ok(emptyResult);
    const parsedEmpty = RosterTimelineItemDataSchema.parse(
      emptyResult.items[0].data,
    );
    assert.equal(parsedEmpty.toolName, "team_get_roster");
    assert.equal(parsedEmpty.embeddedSnapshot, null);
    assert.equal(parsedEmpty.embeddedText, null);
  });

  it("transforms Lazy MCP call_mcp_tool unknown wrappers for Paseo roster calls", () => {
    const snapshot = makeSnapshot();
    const unknownItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-lazy-unknown",
      name: "call_mcp_tool",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { ServerName: "paseo", ToolName: "team_get_roster" },
        output: {
          structuredContent: snapshot,
          content: [{ type: "text", text: "## Team Roster" }],
        },
      },
    };
    const result = transformRosterToolCall({
      item: unknownItem,
      phase: "complete",
    });
    assert.ok(result);
    const parsed = RosterTimelineItemDataSchema.parse(result.items[0].data);
    assert.equal(parsed.callId, "call-lazy-unknown");
    assert.equal(parsed.toolName, "paseo.team_get_roster");
    assert.equal(parsed.embeddedSnapshot?.presetId, "default-fullstack");
    assert.equal(parsed.embeddedText, "## Team Roster");
  });

  it("returns undefined for call_mcp_tool wrappers targeting non-roster tools or non-Paseo servers", () => {
    const cases: ToolCallTimelineItem[] = [
      {
        type: "tool_call",
        callId: "call-magpie-unknown",
        name: "call_mcp_tool",
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          input: { ServerName: "magpie", ToolName: "team_get_roster" },
          output: "## Not Paseo",
        },
      },
      {
        type: "tool_call",
        callId: "call-non-roster-unknown",
        name: "call_mcp_tool",
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          input: { ServerName: "paseo", ToolName: "create_agent" },
          output: null,
        },
      },
      {
        type: "tool_call",
        callId: "call-non-roster-shell",
        name: "call_mcp_tool",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: "MCP Tool create_agent",
          output: "ok",
        },
      },
      {
        type: "tool_call",
        callId: "call-magpie-shell",
        name: "call_mcp_tool",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: "MCP Tool magpie.team_get_roster",
          output: "ok",
        },
      },
    ];

    for (const item of cases) {
      assert.equal(
        transformRosterToolCall({ item, phase: "complete" }),
        undefined,
        `Expected undefined for ${item.callId}`,
      );
    }
  });

  it("drops embeddedText and embeddedSnapshot when failed tool calls duplicate error text in detail.output", () => {
    const errorMsg = 'calling "tools/call": Tool team_get_roster not found';

    const failedShellItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-failed-lazy-shell",
      name: "call_mcp_tool",
      status: "failed",
      error: errorMsg,
      detail: {
        type: "shell",
        command: "MCP Tool team_get_roster",
        output: errorMsg,
      },
    };
    const shellResult = transformRosterToolCall({
      item: failedShellItem,
      phase: "complete",
    });
    assert.ok(shellResult);
    const parsedShell = RosterTimelineItemDataSchema.parse(
      shellResult.items[0].data,
    );
    assert.equal(parsedShell.status, "failed");
    assert.equal(parsedShell.errorText, errorMsg);
    assert.equal(parsedShell.embeddedText, null);
    assert.equal(parsedShell.embeddedSnapshot, null);

    const failedDirectItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-failed-direct",
      name: "team_get_roster",
      status: "failed",
      error: { message: errorMsg },
      detail: {
        type: "unknown",
        input: {},
        output: {
          structuredContent: makeSnapshot(),
          content: [{ type: "text", text: errorMsg }],
        },
      },
    };
    const directResult = transformRosterToolCall({
      item: failedDirectItem,
      phase: "complete",
    });
    assert.ok(directResult);
    const parsedDirect = RosterTimelineItemDataSchema.parse(
      directResult.items[0].data,
    );
    assert.equal(parsedDirect.status, "failed");
    assert.equal(parsedDirect.errorText, errorMsg);
    assert.equal(parsedDirect.embeddedText, null);
    assert.equal(parsedDirect.embeddedSnapshot, null);
  });

  it("falls back to detail.output text for errorText when failed tool call has empty item.error", () => {
    const outputError = 'calling "tools/call": Tool team_get_roster not found';

    const failedShellWithoutError: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-failed-fallback-shell",
      name: "call_mcp_tool",
      status: "failed",
      error: null,
      detail: {
        type: "shell",
        command: "MCP Tool team_get_roster",
        output: outputError,
      },
    };
    const shellResult = transformRosterToolCall({
      item: failedShellWithoutError,
      phase: "complete",
    });
    assert.ok(shellResult);
    const parsedShell = RosterTimelineItemDataSchema.parse(
      shellResult.items[0].data,
    );
    assert.equal(parsedShell.status, "failed");
    assert.equal(parsedShell.errorText, outputError);
    assert.equal(parsedShell.embeddedText, null);
    assert.equal(parsedShell.embeddedSnapshot, null);

    const failedDirectWithBlankError: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-failed-fallback-direct",
      name: "team_get_roster",
      status: "failed",
      error: { message: "   " },
      detail: {
        type: "unknown",
        input: {},
        output: {
          content: [{ type: "text", text: outputError }],
        },
      },
    };
    const directResult = transformRosterToolCall({
      item: failedDirectWithBlankError,
      phase: "complete",
    });
    assert.ok(directResult);
    const parsedDirect = RosterTimelineItemDataSchema.parse(
      directResult.items[0].data,
    );
    assert.equal(parsedDirect.status, "failed");
    assert.equal(parsedDirect.errorText, outputError);
    assert.equal(parsedDirect.embeddedText, null);
    assert.equal(parsedDirect.embeddedSnapshot, null);
  });
});

describe("roster snapshot grouping and summary helpers", () => {
  it("groups enabled and optional members preserving order", () => {
    const snapshot = makeSnapshot();
    const grouped = groupRosterMembers(snapshot.members);
    assert.deepEqual(
      grouped.enabled.map((item) => item.roleId),
      ["backend", "frontend"],
    );
    assert.deepEqual(
      grouped.optional.map((item) => item.roleId),
      ["qa"],
    );
  });

  it("computes enabled, total, live subagent, running, and pending sync counts", () => {
    const snapshot = makeSnapshot();
    const stats = summarizeRosterSnapshot(snapshot);
    assert.deepEqual(stats, {
      enabledCount: 2,
      optionalCount: 1,
      totalMembers: 3,
      liveAgentCount: 2,
      runningAgentCount: 1,
      pendingSyncCount: 1,
    });
  });

  it("describes collapsed header state and summary tone across lifecycle states", () => {
    const snapshot = makeSnapshot();
    const withDrift = describeRosterCardHeaderState({
      status: "completed",
      snapshot,
      hasEmbeddedText: false,
      hasError: false,
    });
    assert.equal(withDrift.kind, "snapshot");
    if (withDrift.kind === "snapshot") {
      assert.equal(withDrift.presetName, "Full-stack Development Team");
      assert.equal(withDrift.enabledCount, 2);
      assert.equal(withDrift.liveAgentCount, 2);
      assert.equal(withDrift.runningAgentCount, 1);
      assert.equal(withDrift.pendingSyncCount, 1);
    }
    assert.equal(getHeaderSummaryTone(withDrift), "statusWarning");

    const cleanSnapshot = makeSnapshot({
      agents: [
        {
          agentId: "ag-1",
          roleId: "backend",
          title: "Backend",
          provider: "codex",
          model: "gpt-5.4",
          status: "idle",
          syncStatus: "in-sync",
          syncReason: null,
          targetProviderModel: null,
        },
      ],
    });
    const cleanState = describeRosterCardHeaderState({
      status: "completed",
      snapshot: cleanSnapshot,
      hasEmbeddedText: false,
      hasError: false,
    });
    assert.equal(getHeaderSummaryTone(cleanState), "foregroundMuted");

    const runningState = describeRosterCardHeaderState({
      status: "running",
      snapshot: null,
      hasEmbeddedText: false,
      hasError: false,
    });
    assert.equal(runningState.kind, "running");
    assert.equal(getHeaderSummaryTone(runningState), "accent");

    const failedState = describeRosterCardHeaderState({
      status: "failed",
      snapshot: null,
      hasEmbeddedText: false,
      hasError: true,
    });
    assert.equal(failedState.kind, "failed");
    assert.equal(getHeaderSummaryTone(failedState), "statusDanger");

    // Even when the user manually views the current live roster, failed/canceled headers stay protected
    const failedWithManualSnapshot = describeRosterCardHeaderState({
      status: "failed",
      snapshot,
      hasEmbeddedText: false,
      hasError: false,
    });
    assert.equal(failedWithManualSnapshot.kind, "failed");
    assert.equal(getHeaderSummaryTone(failedWithManualSnapshot), "statusDanger");

    const canceledWithSnapshot = describeRosterCardHeaderState({
      status: "canceled",
      snapshot,
      hasEmbeddedText: false,
      hasError: false,
    });
    assert.equal(canceledWithSnapshot.kind, "canceled");
    assert.equal(getHeaderSummaryTone(canceledWithSnapshot), "foregroundMuted");

    const lazyState = describeRosterCardHeaderState({
      status: "completed",
      snapshot: null,
      hasEmbeddedText: false,
      hasError: false,
    });
    assert.equal(lazyState.kind, "lazy");
    assert.equal(getHeaderSummaryTone(lazyState), "foregroundMuted");
  });
});

describe("status tones, config formatting, timestamps, and auto-fetch guard", () => {
  it("maps sync and runtime statuses to theme color tokens and label keys", () => {
    assert.equal(getAgentSyncStatusTone("in-sync"), "statusSuccess");
    assert.equal(getAgentSyncStatusTone("update-in-place"), "statusWarning");
    assert.equal(getAgentSyncStatusTone("replace-provider"), "statusDanger");
    assert.equal(getAgentSyncStatusTone("unresolved"), "statusDanger");
    assert.equal(getAgentSyncStatusTone(null), "foregroundMuted");

    assert.equal(isPendingSyncStatus("in-sync"), false);
    assert.equal(isPendingSyncStatus("update-in-place"), true);
    assert.equal(isPendingSyncStatus("replace-provider"), true);
    assert.equal(isPendingSyncStatus("unresolved"), true);

    assert.equal(getAgentRuntimeStatusTone("running"), "accent");
    assert.equal(getAgentRuntimeStatusTone("idle"), "statusSuccess");
    assert.equal(getAgentRuntimeStatusTone("initializing"), "statusWarning");
    assert.equal(getAgentRuntimeStatusTone("error"), "statusDanger");
    assert.equal(getAgentRuntimeStatusTone("closed"), "foregroundMuted");

    assert.equal(getAgentStatusLabelKey("running"), "panel.agentStatuses.running");
    assert.equal(getAgentStatusLabelKey("idle"), "panel.agentStatuses.idle");
    assert.equal(getAgentStatusLabelKey("unknown"), "panel.agentStatuses.closed");
  });

  it("formats member provider/model with localized thinking and mode labels", () => {
    const member = makeMember({
      provider: "codex",
      model: "gpt-5.4",
      thinkingOptionId: "high",
      modeId: "read-only",
    });
    assert.equal(
      formatRosterMemberConfig(member, "en"),
      "codex/gpt-5.4 · high · read-only",
    );
    assert.equal(
      formatRosterMemberConfig(member, "zh-CN"),
      "codex/gpt-5.4 · 高 · 只读",
    );
    assert.equal(
      formatRosterMemberConfig(
        makeMember({ provider: "auto", model: "", thinkingOptionId: "", modeId: "" }),
        "zh-CN",
      ),
      "",
    );
  });

  it("formats valid timestamps as local HH:mm:ss and rejects invalid inputs safely", () => {
    const sample = new Date(2026, 4, 15, 9, 5, 7);
    assert.equal(formatLocalTimeHms(sample), "09:05:07");
    assert.match(formatLocalTimeHms(sample.toISOString()) ?? "", /^\d{2}:\d{2}:\d{2}$/);
    assert.equal(formatLocalTimeHms("not-a-date"), null);
    assert.equal(formatLocalTimeHms(new Date(Number.NaN)), null);
    assert.equal(formatLocalTimeHms(""), null);
    assert.equal(formatLocalTimeHms(null), null);

    assert.equal(toSafeIsoTimestamp(sample), sample.toISOString());
    assert.equal(toSafeIsoTimestamp(new Date(Number.NaN)), undefined);
    assert.equal(toSafeIsoTimestamp("invalid"), undefined);
    assert.equal(toSafeIsoTimestamp(null), undefined);
  });

  it("decides when expanding a card should trigger on-demand RPC loading", () => {
    assert.equal(
      shouldAutoFetchRosterDetail({
        status: "completed",
        embeddedSnapshot: null,
        embeddedText: null,
        errorText: null,
      }),
      true,
    );
    assert.equal(
      shouldAutoFetchRosterDetail({
        status: "completed",
        embeddedSnapshot: null,
        embeddedText: "raw text",
        errorText: null,
      }),
      true,
    );
    assert.equal(
      shouldAutoFetchRosterDetail({
        status: "completed",
        embeddedSnapshot: makeSnapshot(),
        embeddedText: null,
        errorText: null,
      }),
      false,
    );
    assert.equal(
      shouldAutoFetchRosterDetail({
        status: "completed",
        embeddedSnapshot: makeSnapshot(),
        embeddedText: "raw text",
        errorText: null,
      }),
      false,
    );
    assert.equal(
      shouldAutoFetchRosterDetail({
        status: "running",
        embeddedSnapshot: null,
        embeddedText: null,
        errorText: null,
      }),
      false,
    );
    assert.equal(
      shouldAutoFetchRosterDetail({
        status: "running",
        embeddedSnapshot: null,
        embeddedText: "partial text",
        errorText: null,
      }),
      false,
    );
    assert.equal(
      shouldAutoFetchRosterDetail({
        status: "failed",
        embeddedSnapshot: null,
        embeddedText: null,
        errorText: "boom",
      }),
      false,
    );
    assert.equal(
      shouldAutoFetchRosterDetail({
        status: "failed",
        embeddedSnapshot: null,
        embeddedText: "raw text",
        errorText: null,
      }),
      false,
    );
    assert.equal(
      shouldAutoFetchRosterDetail({
        status: "canceled",
        embeddedSnapshot: null,
        embeddedText: null,
        errorText: null,
      }),
      false,
    );
    assert.equal(
      shouldAutoFetchRosterDetail({
        status: "canceled",
        embeddedSnapshot: null,
        embeddedText: "raw text",
        errorText: null,
      }),
      false,
    );
  });

  it("guards embedded raw text rendering against failed status, active snapshots, waiting state, and null text", () => {
    assert.equal(
      shouldRenderEmbeddedRosterText({
        status: "failed",
        isWaiting: false,
        hasActiveSnapshot: false,
        embeddedText: 'calling "tools/call": Tool team_get_roster not found',
      }),
      false,
    );
    assert.equal(
      shouldRenderEmbeddedRosterText({
        status: "completed",
        isWaiting: false,
        hasActiveSnapshot: false,
        embeddedText: "## Team Roster",
      }),
      true,
    );
    assert.equal(
      shouldRenderEmbeddedRosterText({
        status: "completed",
        isWaiting: false,
        hasActiveSnapshot: true,
        embeddedText: "## Team Roster",
      }),
      false,
    );
    assert.equal(
      shouldRenderEmbeddedRosterText({
        status: "completed",
        isWaiting: true,
        hasActiveSnapshot: false,
        embeddedText: "## Team Roster",
      }),
      false,
    );
    assert.equal(
      shouldRenderEmbeddedRosterText({
        status: "completed",
        isWaiting: false,
        hasActiveSnapshot: false,
        embeddedText: null,
      }),
      false,
    );
    assert.equal(
      shouldRenderEmbeddedRosterText({
        status: "canceled",
        isWaiting: false,
        hasActiveSnapshot: false,
        embeddedText: "Partial output",
      }),
      true,
    );
  });

  it("extracts multi-model pool specs and falls back cleanly for legacy snapshots without poolModels", () => {
    const dualPoolMember = makeMember({
      roleId: "advisor",
      name: "Architecture Advisor",
      status: "auto-matched",
      provider: "antigravity",
      model: "gemini-4-carbon",
      thinkingOptionId: "high",
      modeId: "",
      poolModels: [
        {
          provider: "antigravity",
          model: "gemini-4-carbon",
          thinkingOptionId: "high",
          modeId: "",
          features: {},
        },
        {
          provider: "codex",
          model: "auto/gpt-6.2-astra",
          thinkingOptionId: "xhigh",
          modeId: "",
          features: { service_tier: "default" },
        },
      ],
    });
    assert.deepEqual(getRosterMemberPoolSpecs(dualPoolMember), dualPoolMember.poolModels);

    // Legacy snapshot member omitting poolModels builds 1-item fallback spec
    const legacyMember = makeMember({
      provider: "codex",
      model: "gpt-5.4",
      thinkingOptionId: "high",
      modeId: "read-only",
      poolModels: undefined,
    });
    assert.deepEqual(getRosterMemberPoolSpecs(legacyMember), [
      {
        provider: "codex",
        model: "gpt-5.4",
        thinkingOptionId: "high",
        modeId: "read-only",
        features: {},
      },
    ]);

    // Unresolved auto member without poolModels returns empty array
    const unresolvedAuto = makeMember({
      provider: "auto",
      model: "",
      thinkingOptionId: "",
      modeId: "",
      poolModels: [],
    });
    assert.deepEqual(getRosterMemberPoolSpecs(unresolvedAuto), []);

    // Embedded multi-model snapshot round-trips through transformRosterToolCall
    const embeddedItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-multi-pool",
      name: "team_get_roster",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: {
          structuredContent: makeSnapshot({ members: [dualPoolMember] }),
        },
      },
    };
    const transformed = transformRosterToolCall({
      item: embeddedItem,
      phase: "complete",
    });
    assert.ok(transformed);
    const parsed = RosterTimelineItemDataSchema.parse(transformed.items[0].data);
    assert.equal(parsed.embeddedSnapshot?.members[0]?.poolModels.length, 2);
    assert.deepEqual(
      parsed.embeddedSnapshot?.members[0]?.poolModels[1],
      dualPoolMember.poolModels?.[1],
    );
  });

  it("counts running and initializing subagents and preserves v0.5.0 concurrency/worktree fields with legacy v1 compatibility", () => {
    const parallelSnapshot = makeSnapshot({
      members: [
        makeMember({
          roleId: "backend",
          name: "Backend",
          maxConcurrency: 3,
          runningCount: 2,
          idleCount: 1,
          availableSlots: 1,
        }),
      ],
      agents: [
        {
          agentId: "ag-run",
          roleId: "backend",
          title: "[backend #1] API",
          provider: "codex",
          model: "gpt-5.4",
          status: "running",
          agentWorkspaceId: "ws-main",
          cwd: "/Users/dev/app",
          isExternalWorktree: false,
          syncStatus: "in-sync",
          syncReason: null,
          targetProviderModel: null,
        },
        {
          agentId: "ag-init-wt",
          roleId: "backend",
          title: "[backend #2] Worker",
          provider: "codex",
          model: "gpt-5.4",
          status: "initializing",
          agentWorkspaceId: "ws-wt-2",
          cwd: "/Users/dev/.paseo/worktrees/wt-backend-2",
          isExternalWorktree: true,
          syncStatus: "in-sync",
          syncReason: null,
          targetProviderModel: null,
        },
        {
          agentId: "ag-idle",
          roleId: "backend",
          title: "[backend #3] Idle",
          provider: "codex",
          model: "gpt-5.4",
          status: "idle",
          syncStatus: "in-sync",
          syncReason: null,
          targetProviderModel: null,
        },
        {
          agentId: "ag-closed",
          roleId: "backend",
          title: "[backend #4] Closed",
          provider: "codex",
          model: "gpt-5.4",
          status: "closed",
          syncStatus: "in-sync",
          syncReason: null,
          targetProviderModel: null,
        },
      ],
    });

    const stats = summarizeRosterSnapshot(parallelSnapshot);
    assert.equal(stats.liveAgentCount, 3);
    assert.equal(stats.runningAgentCount, 2);

    const header = describeRosterCardHeaderState({
      status: "completed",
      snapshot: parallelSnapshot,
      hasEmbeddedText: false,
      hasError: false,
    });
    assert.equal(header.kind, "snapshot");
    if (header.kind === "snapshot") {
      assert.equal(header.runningAgentCount, 2);
      assert.equal(header.liveAgentCount, 3);
      assert.equal(header.pendingSyncCount, 0);
    }

    // Legacy v1 snapshot omitting all v0.5.0 fields parses and summarizes safely
    const legacyRawSnapshot = {
      enabled: true,
      presetId: "default-fullstack",
      presetName: "Legacy Team",
      members: [
        {
          roleId: "backend",
          name: "Backend",
          enabled: true,
          status: "explicit",
          configuredProvider: "codex",
          configuredModel: "gpt-5.4",
          provider: "codex",
          model: "gpt-5.4",
        },
      ],
      agents: [
        {
          agentId: "ag-legacy",
          roleId: "backend",
          title: "Legacy backend",
          provider: "codex",
          model: "gpt-5.4",
          status: "idle",
        },
      ],
    };

    const legacyItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-legacy-v1",
      name: "team_get_roster",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: { structuredContent: legacyRawSnapshot },
      },
    };
    const transformed = transformRosterToolCall({
      item: legacyItem,
      phase: "complete",
    });
    assert.ok(transformed);
    const parsed = RosterTimelineItemDataSchema.parse(transformed.items[0].data);
    assert.equal(parsed.embeddedSnapshot?.members[0]?.maxConcurrency, 1);
    assert.equal(parsed.embeddedSnapshot?.members[0]?.runningCount, 0);
    assert.equal(parsed.embeddedSnapshot?.members[0]?.idleCount, 0);
    assert.equal(parsed.embeddedSnapshot?.members[0]?.availableSlots, 0);
    assert.equal(parsed.embeddedSnapshot?.agents[0]?.isExternalWorktree, false);
    assert.equal(parsed.embeddedSnapshot?.agents[0]?.agentWorkspaceId, null);
    assert.equal(parsed.embeddedSnapshot?.agents[0]?.cwd, null);
    assert.equal(
      summarizeRosterSnapshot(parsed.embeddedSnapshot!).runningAgentCount,
      0,
    );
  });

  it("handles v0.13.0 messageQueue summaries, null unknown state, and omitted legacy snapshots cleanly", () => {
    const queueSnapshot = makeSnapshot({
      agents: [
        {
          agentId: "ag-queued",
          roleId: "backend",
          title: "Backend worker",
          provider: "codex",
          model: "gpt-6.3-astra",
          status: "running",
          messageQueue: {
            queuedCount: 3,
            commanderQueuedCount: 2,
            humanQueuedCount: 1,
            dispatchingCount: 0,
            held: false,
            oldestWaitMs: 420_000,
          },
          syncStatus: "in-sync",
          syncReason: null,
          targetProviderModel: null,
        },
        {
          agentId: "ag-unknown",
          roleId: "frontend",
          title: "Frontend worker",
          provider: "antigravity",
          model: "gemini-4-neon",
          status: "running",
          messageQueue: null,
          syncStatus: "in-sync",
          syncReason: null,
          targetProviderModel: null,
        },
        {
          agentId: "ag-legacy",
          roleId: "qa",
          title: "Legacy worker",
          provider: "codex",
          model: "gpt-6.3-astra",
          status: "idle",
          syncStatus: "in-sync",
          syncReason: null,
          targetProviderModel: null,
        },
      ],
    });

    const item: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-v013-queue",
      name: "team_get_roster",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: { structuredContent: queueSnapshot },
      },
    };
    const transformed = transformRosterToolCall({ item, phase: "complete" });
    assert.ok(transformed);
    const parsed = RosterTimelineItemDataSchema.parse(transformed.items[0].data);
    const agents = parsed.embeddedSnapshot?.agents ?? [];
    assert.equal(agents.length, 3);

    // 1. Populated messageQueue -> warning badge + human/wait detail
    const queuedBadge = deriveAgentQueueBadge(agents[0].messageQueue);
    assert.deepEqual(queuedBadge, {
      kind: "queued",
      tone: "warning",
      queuedCount: 3,
      commanderQueuedCount: 2,
      humanQueuedCount: 1,
      waitMinutes: "7",
    });
    assert.equal(getAgentQueueBadgeTone(queuedBadge!.tone), "statusWarning");
    assert.deepEqual(describeAgentQueueBadge(queuedBadge!), {
      label: {
        key: "panel.queueQueuedCommanderBadge",
        params: { count: 3, commander: 2 },
      },
      detailParts: [
        { key: "panel.queueHumanDetail", params: { count: 1 } },
        { key: "panel.queueWaitMinutes", params: { minutes: "7" } },
      ],
    });

    // 2. messageQueue === null -> muted unknown badge
    const unknownBadge = deriveAgentQueueBadge(agents[1].messageQueue);
    assert.deepEqual(unknownBadge, { kind: "unknown", tone: "muted" });
    assert.equal(getAgentQueueBadgeTone(unknownBadge!.tone), "foregroundMuted");
    assert.deepEqual(describeAgentQueueBadge(unknownBadge!), {
      label: { key: "panel.queueUnknownBadge" },
      detailParts: [],
    });

    // 3. Omitted legacy snapshot -> undefined -> null (no badge rendered)
    assert.equal(agents[2].messageQueue, undefined);
    assert.equal(deriveAgentQueueBadge(agents[2].messageQueue), null);
    assert.equal(getAgentQueueBadgeTone("neutral"), "foreground");
  });

  it("handles v0.17.0 swarmProgress with/without alerts and preserves compatibility with legacy snapshots", () => {
    const cleanItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-v017-swarm-clean",
      name: "team_get_roster",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: {
          structuredContent: makeSnapshot({ swarmProgress: cleanProgress }),
        },
      },
    };
    const transformedClean = transformRosterToolCall({
      item: cleanItem,
      phase: "complete",
    });
    assert.ok(transformedClean);
    const parsedClean = RosterTimelineItemDataSchema.parse(
      transformedClean.items[0].data,
    );
    const cleanPill = deriveSwarmRosterProgressPill(
      parsedClean.embeddedSnapshot?.swarmProgress,
    );
    assert.notEqual(cleanPill, null);
    assert.equal(cleanPill!.done, 4);
    assert.equal(cleanPill!.total, 8);
    assert.equal(cleanPill!.inProgress, 3);
    assert.equal(cleanPill!.reserved, 2);
    assert.equal(cleanPill!.blocked, 0);
    assert.equal(cleanPill!.alertCount, 0);
    assert.equal(cleanPill!.severity, "none");

    // Progress with watchdog warnings/errors and blocked tasks highlights severity
    const alertProgress: RosterSwarmProgress = {
      ...cleanProgress,
      blockedTasks: 2,
      warningCount: 1,
      errorCount: 1,
      bottleneckReason: "dependency_wait",
    };
    const alertItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-v017-swarm-alert",
      name: "team_get_roster",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: {
          structuredContent: makeSnapshot({ swarmProgress: alertProgress }),
        },
      },
    };
    const transformedAlert = transformRosterToolCall({
      item: alertItem,
      phase: "complete",
    });
    assert.ok(transformedAlert);
    const parsedAlert = RosterTimelineItemDataSchema.parse(
      transformedAlert.items[0].data,
    );
    const alertPill = deriveSwarmRosterProgressPill(
      parsedAlert.embeddedSnapshot?.swarmProgress,
    );
    assert.notEqual(alertPill, null);
    assert.equal(alertPill!.blocked, 2);
    assert.equal(alertPill!.alertCount, 2);
    assert.equal(alertPill!.severity, "error");
    assert.equal(alertPill!.bottleneck, "dependency_wait");

    // Legacy snapshot omitting swarmProgress or carrying null yields null pill (zero visual impact)
    const legacyItem: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call-v017-legacy-no-swarm",
      name: "team_get_roster",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: { structuredContent: makeSnapshot() },
      },
    };
    const transformedLegacy = transformRosterToolCall({
      item: legacyItem,
      phase: "complete",
    });
    assert.ok(transformedLegacy);
    const parsedLegacy = RosterTimelineItemDataSchema.parse(
      transformedLegacy.items[0].data,
    );
    assert.equal(parsedLegacy.embeddedSnapshot?.swarmProgress, undefined);
    assert.equal(
      deriveSwarmRosterProgressPill(parsedLegacy.embeddedSnapshot?.swarmProgress),
      null,
    );
    assert.equal(deriveSwarmRosterProgressPill(null), null);

    // Draining status exposes isDraining: true even with zero alerts (Fix #6 / #3 P2-3)
    const drainingPill = deriveSwarmRosterProgressPill({
      ...cleanProgress,
      status: "draining",
      bottleneckReason: "draining",
    });
    assert.notEqual(drainingPill, null);
    assert.equal(drainingPill!.status, "draining");
    assert.equal(drainingPill!.isDraining, true);
    assert.equal(drainingPill!.severity, "none");

    // Live-fallback multiplier mode snapshot with swarmProgress (no swarmCapacity) triggers expiry timer (Fix #7 / #3 P2-4)
    const multiplierExpiresAt = "2026-12-27T05:30:00.000Z";
    assert.equal(
      resolveLiveFallbackSwarmExpiresAtMs({
        source: "live-fallback",
        snapshot: makeSnapshot({
          swarmExpiresAt: multiplierExpiresAt,
          swarmProgress: cleanProgress,
        }),
      }),
      Date.parse(multiplierExpiresAt),
    );

    // Wave 7C (P2-4): live-fallback local expiry hides BOTH expired swarmCapacity AND expired swarmProgress
    const expiresAtMs = Date.parse(multiplierExpiresAt);
    const beforeExpiry = deriveRosterTimelineCapacityView({
      source: "live-fallback",
      snapshot: makeSnapshot({
        swarmExpiresAt: multiplierExpiresAt,
        swarmProgress: cleanProgress,
      }),
      nowMs: expiresAtMs - 10_000,
    });
    assert.equal(beforeExpiry.isLiveSwarmExpired, false);
    assert.equal(beforeExpiry.effectiveSwarmProgress?.runId, "run-17");

    const afterExpiry = deriveRosterTimelineCapacityView({
      source: "live-fallback",
      snapshot: makeSnapshot({
        swarmExpiresAt: multiplierExpiresAt,
        swarmCapacity: {
          totalCap: 8,
          totalRunning: 2,
          totalIdle: 1,
          totalAvailableSlots: 6,
          capacityKnown: true,
        },
        swarmProgress: cleanProgress,
      }),
      nowMs: expiresAtMs + 1,
    });
    assert.equal(afterExpiry.isLiveSwarmExpired, true);
    assert.equal(afterExpiry.effectiveSwarmCapacity, null);
    assert.equal(afterExpiry.effectiveSwarmProgress, null);

    // Embedded historical snapshot preserves swarmProgress even after swarmExpiresAt
    const embeddedAfterExpiry = deriveRosterTimelineCapacityView({
      source: "embedded",
      snapshot: makeSnapshot({
        swarmExpiresAt: multiplierExpiresAt,
        swarmProgress: cleanProgress,
      }),
      nowMs: expiresAtMs + 60_000,
    });
    assert.equal(embeddedAfterExpiry.isLiveSwarmExpired, false);
    assert.equal(embeddedAfterExpiry.effectiveSwarmProgress?.runId, "run-17");

    // Bounded expiry retry schedule allows finite retries then exhausts cleanly
    const retry0 = planSwarmExpiryRefreshRetry({
      isStaleAfterExpiry: true,
      isVisible: true,
      attemptCount: 0,
    });
    const retryExhausted = planSwarmExpiryRefreshRetry({
      isStaleAfterExpiry: true,
      isVisible: true,
      attemptCount: 3,
    });
    assert.equal(retry0.action, "schedule");
    assert.equal(retryExhausted.action, "exhausted");
  });
});

function mountRoster(snapshot: RosterSnapshot | null) {
  const { renderer, clock, samples } = sampleWorkspace();
  const renders: string[] = [];
  const translate = (key: string) => {
    renders.push(key);
    return key;
  };
  Object.assign(renderer.sdk, { useTranslation: () => ({ t: translate, locale: "en" }) });
  const { TeamRosterTimelineCard } = renderer.load<typeof import("../roster-timeline.tsx")>("roster-timeline.tsx");
  const data = { callId: "roster", status: "completed", embeddedSnapshot: snapshot, embeddedText: null, errorText: null };
  const view = renderer.mount<object>(TeamRosterTimelineCard as (props: object) => unknown, {
    ...samples.TeamWorkspacePanel[1], timestamp: 1000, agentId: "root", item: { data },
  });
  return {
    renderer, clock, view, renders,
    expand() {
      press(collectNodesByPredicate(view.tree, node => !!node.props.onPress)[0]!);
    },
  };
}

it("renders alert and draining progress alongside an unknown capacity warning", () => {
  const { view, expand } = mountRoster(makeSnapshot({
    swarmProgress: { ...cleanProgress, warningCount: 1, status: "draining" },
    agentListError: "Roster unavailable",
  }));
  expand();
  const text = textContent(view.tree);
  assert.match(text, /swarmProgressWithAlertsBadge/);
  assert.match(text, /swarmProgressDrainingSuffix/);
  assert.match(text, /slotSummaryUnknownBadge/);
  assert.match(text, /Roster unavailable/);
});

it("expires live progress and bounds retries separately for each returned deadline", async () => {
  const { view, expand, renderer, clock } = mountRoster(null);
  let calls = 0;
  let expires = clock.globals.Date.now() + 1000;
  renderer.state.rpcHandler = async () => {
    calls++;
    return { source: "live-fallback", snapshot: makeSnapshot({
      swarmProgress: cleanProgress, swarmExpiresAt: new Date(expires).toISOString(),
    }) };
  };
  await settle(expand);
  assert.match(textContent(view.tree), /swarmProgressBadge/);
  clock.advance(1000);
  await settle();
  assert.doesNotMatch(textContent(view.tree), /swarmProgressBadge/);
  assert.equal(calls, 2);
  expires += 500;
  clock.advance(2000);
  await settle();
  assert.equal(calls, 4);
  for (const delay of [2000, 5000, 10000]) {
    assert.deepEqual(clock.delays, [delay]);
    clock.advance(delay);
    await settle();
  }
  assert.equal(calls, 7);
  assert.equal(clock.size, 0);
});

it("never paints progress when the first live response arrives past expiry", async () => {
  const { expand, renderer, clock, renders } = mountRoster(null);
  let respond!: (value: unknown) => void;
  const pending = new Promise(resolve => { respond = resolve; });
  const swarmExpiresAt = new Date(clock.globals.Date.now() + 500).toISOString();
  renderer.state.rpcHandler = () => pending;
  expand();
  clock.advance(1000);
  await settle(() => respond({
    source: "live-fallback", snapshot: makeSnapshot({ swarmExpiresAt, swarmProgress: cleanProgress }),
  }));
  assert.ok(!renders.includes("rosterTimeline.swarmProgressBadge"));
  assert.deepEqual(clock.delays, [2000]);
});
