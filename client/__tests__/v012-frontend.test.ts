import { settle as flushReact, byText, collectNodesByPredicate, press } from "./helpers/renderer.ts";
import { sampleWorkspace } from "./helpers/samples.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  SessionTeamStateOutput,
  WorkspaceTeamAgent,
} from "../../shared/contracts.ts";
import {
  DEFAULT_TEAM_SETTINGS,
  LABEL_KEYS,
  METADATA_KEYS,
  PARENT_AGENT_ID_LABEL,
  SESSION_KIND_COMMANDER,
} from "../../shared/settings.ts";
import {
  isSessionActionLocked,
  notifySessionStateRefresh,
  runWithSessionActionLock,
  subscribeSessionActionLocks,
  subscribeSessionStateRefresh,
} from "../session-action-lock.ts";
import {
  buildAgentDisplaySignature,
  buildPanelAgentGroupKey,
  buildSessionPillRefreshSignature,
  deriveComposerAutoOptionDescriptionKind,
  deriveComposerAutoOptionDisplay,
  deriveComposerTeamPillView,
  deriveSessionTitlePanelView,
} from "../settings-layout-model.ts";
import {
  collectLocalCommanderIds,
  computeRoleSlotCounts,
  groupPanelSubagents,
  planTeamSlashExecution,
  planToggleSessionTeamMode,
  resolveTeamSlashCommand,
} from "../team-state.ts";

function makeSessionState(
  overrides: Partial<SessionTeamStateOutput> = {},
): SessionTeamStateOutput {
  return {
    agentId: "agent-1",
    sessionKind: "root-commander",
    isCommander: true,
    isNestedCommander: false,
    commanderSource: "top-level",
    conflictReason: null,
    protectedFromParentArchive: true,
    parentAgentId: null,
    parentTitle: null,
    roleId: null,
    roleSource: null,
    globalEnabled: true,
    effectiveEnabled: true,
    decisionSource: "global-default",
    excludedByDirectory: null,
    activePresetId: "default-fullstack",
    activePresetName: "全栈开发团队",
    explicitTeamEnabled: null,
    explicitPresetId: null,
    hasPendingHistoricalConfirmation: false,
    pendingReload: false,
    capabilities: {
      tools: true,
      appendSystemPrompt: true,
      disabledTools: [],
      limited: false,
      reasons: [],
    },
    status: "idle",
    workspaceId: "ws-1",
    cwd: "/repo",
    ...overrides,
  };
}

function makeWorkspaceAgent(
  overrides: Partial<WorkspaceTeamAgent> & { readonly agentId: string },
): WorkspaceTeamAgent {
  return {
    title: overrides.agentId,
    roleId: null,
    presetId: "default-fullstack",
    parentAgentId: null,
    provider: "codex",
    model: "gpt-6.3-astra",
    modeId: null,
    thinkingOptionId: "xhigh",
    status: "idle",
    agentWorkspaceId: "ws-1",
    cwd: "/repo",
    isExternalWorktree: false,
    isCommander: false,
    background: false,
    updatedAt: "2026-12-20T10:00:00.000Z",
    ...overrides,
  };
}

describe("v0.12.0 ComposerTeamPill view-model derivation", () => {
  it("handles loading, error, background, and global-disabled without exposing fake active state", () => {
    const loadingAgent = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: false,
      sessionState: null,
      loading: true,
      error: null,
    });
    assert.equal(loadingAgent.state, "loading");
    assert.equal(loadingAgent.pillDisabled, true);
    assert.equal(loadingAgent.canMutate, false);

    const errored = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: null,
      loading: false,
      error: "RPC timeout",
    });
    assert.equal(errored.state, "error");
    assert.equal(errored.pillDisabled, false);
    assert.equal(errored.canMutate, false);

    const bg = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        sessionKind: "background",
        isCommander: false,
        effectiveEnabled: false,
      }),
      loading: false,
      error: null,
    });
    assert.equal(bg.state, "background");
    assert.equal(bg.visible, false);
    assert.equal(bg.canMutate, false);

    // Master switch off overrides even an active commander snapshot.
    const globalOff = deriveComposerTeamPillView({
      globalEnabled: false,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        sessionKind: "root-commander",
        globalEnabled: true,
        effectiveEnabled: true,
      }),
      loading: false,
      error: null,
    });
    assert.equal(globalOff.state, "global-disabled");
    assert.equal(globalOff.effectiveEnabled, false);
    assert.equal(globalOff.canMutate, false);
  });

  it("derives root-commander modes (default, explicit preset, off) accurately", () => {
    const followingDefault = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        explicitTeamEnabled: null,
        explicitPresetId: null,
        effectiveEnabled: true,
      }),
      loading: false,
      error: null,
    });
    assert.equal(followingDefault.state, "root-commander");
    assert.equal(followingDefault.isFollowingDefault, true);
    assert.equal(followingDefault.activeModeSelection, "auto");
    assert.equal(followingDefault.canSwitchCommanderMode, true);
    assert.equal(followingDefault.canDisableNestedCommander, false);

    const explicitPreset = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        explicitTeamEnabled: true,
        explicitPresetId: "default-3d-modeling",
        activePresetId: "default-3d-modeling",
        activePresetName: "3D 建模团队",
      }),
      loading: false,
      error: null,
    });
    assert.equal(explicitPreset.isFollowingDefault, false);
    assert.equal(explicitPreset.activeModeSelection, "preset:default-3d-modeling");

    const turnedOff = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        explicitTeamEnabled: false,
        effectiveEnabled: false,
      }),
      loading: false,
      error: null,
    });
    assert.equal(turnedOff.activeModeSelection, "off");
    assert.equal(turnedOff.effectiveEnabled, false);
  });

  it("covers the ee09de8d lifecycle: unmanaged-child -> historical confirmation -> metadata nested-commander vs label-managed nested-commander", () => {
    // 1. Fresh unmanaged child session
    const unmanagedFresh = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        agentId: "ee09de8d",
        sessionKind: "unmanaged-child",
        isCommander: false,
        isNestedCommander: false,
        commanderSource: null,
        parentAgentId: "root-1",
        parentTitle: "Main Commander",
        effectiveEnabled: false,
        hasPendingHistoricalConfirmation: false,
      }),
      loading: false,
      error: null,
    });
    assert.equal(unmanagedFresh.state, "unmanaged-child");
    assert.equal(unmanagedFresh.effectiveEnabled, false);
    assert.equal(unmanagedFresh.canEnableNestedCommander, true);
    assert.equal(unmanagedFresh.canSwitchCommanderMode, false);
    assert.equal(unmanagedFresh.hasPendingHistoricalConfirmation, false);
    assert.equal(unmanagedFresh.tone, "muted");

    // 2. Historical unmanaged child with pending confirmation
    const unmanagedHistorical = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        agentId: "ee09de8d",
        sessionKind: "unmanaged-child",
        isCommander: false,
        isNestedCommander: false,
        commanderSource: null,
        parentAgentId: "root-1",
        parentTitle: "Main Commander",
        effectiveEnabled: false,
        explicitTeamEnabled: true,
        explicitPresetId: "default-fullstack",
        hasPendingHistoricalConfirmation: true,
      }),
      loading: false,
      error: null,
    });
    assert.equal(unmanagedHistorical.state, "unmanaged-child");
    assert.equal(unmanagedHistorical.hasPendingHistoricalConfirmation, true);
    assert.equal(unmanagedHistorical.canEnableNestedCommander, true);
    assert.equal(unmanagedHistorical.canSwitchCommanderMode, false);
    assert.equal(unmanagedHistorical.effectiveEnabled, false);
    assert.equal(unmanagedHistorical.tone, "warning");

    // 3. After explicit promotion (metadata-managed nested commander)
    const promotedMetadata = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        agentId: "ee09de8d",
        sessionKind: "nested-commander",
        isCommander: true,
        isNestedCommander: true,
        commanderSource: "metadata",
        parentAgentId: "root-1",
        parentTitle: "Main Commander",
        effectiveEnabled: true,
        explicitTeamEnabled: true,
        explicitPresetId: "default-fullstack",
      }),
      loading: false,
      error: null,
    });
    assert.equal(promotedMetadata.state, "nested-commander");
    assert.equal(promotedMetadata.canSwitchCommanderMode, true);
    assert.equal(promotedMetadata.canDisableNestedCommander, true);
    assert.equal(promotedMetadata.disableNestedCommanderBlockedByLabel, false);
    assert.equal(promotedMetadata.parentTitle, "Main Commander");
    assert.equal(promotedMetadata.effectiveEnabled, true);

    // 4. Label-managed nested commander: cannot remove commander kind, must use Off
    const labelManaged = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        agentId: "nested-label-1",
        sessionKind: "nested-commander",
        isCommander: true,
        isNestedCommander: true,
        commanderSource: "label",
        parentAgentId: "root-1",
        parentTitle: "Main Commander",
        effectiveEnabled: true,
      }),
      loading: false,
      error: null,
    });
    assert.equal(labelManaged.state, "nested-commander");
    assert.equal(labelManaged.canSwitchCommanderMode, true);
    assert.equal(labelManaged.canDisableNestedCommander, false);
    assert.equal(labelManaged.disableNestedCommanderBlockedByLabel, true);
  });

  it("handles team-member, conflict, pendingReload status gating, and capabilities.limited accurately", () => {
    const member = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        sessionKind: "team-member",
        isCommander: false,
        roleId: "frontend",
        roleSource: "label",
        parentAgentId: "root-1",
        parentTitle: "Main Commander",
        effectiveEnabled: false,
      }),
      loading: false,
      error: null,
    });
    assert.equal(member.state, "team-member");
    assert.equal(member.canMutate, false);
    assert.equal(member.canEnableNestedCommander, false);
    assert.equal(member.roleId, "frontend");

    const conflict = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        sessionKind: "conflict",
        isCommander: false,
        conflictReason: "role-and-commander-conflict",
        effectiveEnabled: false,
      }),
      loading: false,
      error: null,
    });
    assert.equal(conflict.state, "conflict");
    assert.equal(conflict.canMutate, false);
    assert.equal(conflict.conflictReason, "role-and-commander-conflict");
    assert.equal(conflict.tone, "danger");

    const pendingReload = (liveStatus: string) => deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      liveStatus,
      sessionState: makeSessionState({ pendingReload: true, status: "idle" }),
      loading: false,
      error: null,
    });
    for (const status of ["idle", "closed"]) {
      const pending = pendingReload(status);
      assert.equal(pending.showPendingReload, true);
      assert.equal(pending.canReloadNow, true);
      assert.equal(pending.tone, "warning");
    }

    for (const busyStatus of ["running", "initializing", "error"]) {
      const pendingBusy = pendingReload(busyStatus);
      assert.equal(pendingBusy.showPendingReload, true);
      assert.equal(
        pendingBusy.canReloadNow,
        false,
        `Status ${busyStatus} must not allow reload`,
      );
    }

    // capabilities.limited surfaces reasons and disabledTools
    const limited = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        capabilities: {
          tools: false,
          appendSystemPrompt: true,
          disabledTools: ["team_get_roster"],
          limited: true,
          reasons: ["tools-unavailable", "disabled-tools"],
        },
      }),
      loading: false,
      error: null,
    });
    assert.equal(limited.capabilitiesLimited, true);
    assert.deepEqual(limited.capabilityReasons, [
      "tools-unavailable",
      "disabled-tools",
    ]);
    assert.deepEqual(limited.disabledTools, ["team_get_roster"]);
    assert.equal(limited.tone, "warning");
  });
});

describe("v0.12.0 multi-commander panel grouping, slot isolation, and identity signatures", () => {
  it("isolates A -> backend and B -> backend buckets, keeps nested-commander out of role buckets, and guards against cycles", () => {
    const agents: WorkspaceTeamAgent[] = [
      makeWorkspaceAgent({
        agentId: "cmd-A",
        title: "Root Commander A",
        isCommander: true,
        sessionKind: "root-commander",
        commanderSource: "top-level",
        updatedAt: "2026-12-20T10:10:00.000Z",
      }),
      makeWorkspaceAgent({
        agentId: "be-A1",
        roleId: "backend",
        parentAgentId: "cmd-A",
        sessionKind: "team-member",
        status: "running",
        updatedAt: "2026-12-20T10:09:00.000Z",
      }),
      makeWorkspaceAgent({
        agentId: "be-A2",
        roleId: "backend",
        parentAgentId: "cmd-A",
        sessionKind: "team-member",
        status: "idle",
        updatedAt: "2026-12-20T10:08:00.000Z",
      }),
      makeWorkspaceAgent({
        agentId: "cmd-B",
        title: "Release Sub-commander B",
        isCommander: true,
        sessionKind: "nested-commander",
        commanderSource: "label",
        parentAgentId: "cmd-A",
        updatedAt: "2026-12-20T10:07:00.000Z",
      }),
      makeWorkspaceAgent({
        agentId: "be-B1",
        roleId: "backend",
        parentAgentId: "cmd-B",
        sessionKind: "team-member",
        status: "running",
        updatedAt: "2026-12-20T10:06:00.000Z",
      }),
      makeWorkspaceAgent({
        agentId: "be-B2",
        roleId: "backend",
        parentAgentId: "cmd-B",
        sessionKind: "team-member",
        status: "running",
        updatedAt: "2026-12-20T10:05:00.000Z",
      }),
      makeWorkspaceAgent({
        agentId: "conflict-1",
        roleId: "backend",
        parentAgentId: "cmd-B",
        sessionKind: "conflict",
        conflictReason: "role-and-commander-conflict",
        status: "idle",
        updatedAt: "2026-12-20T10:04:00.000Z",
      }),
    ];

    const grouped = groupPanelSubagents(agents);
    assert.equal(grouped.length, 5);

    // Block A: cmd-A followed by its own backend role-group
    assert.equal(grouped[0].kind, "agent");
    if (grouped[0].kind === "agent") {
      assert.equal(grouped[0].agent.agentId, "cmd-A");
    }

    assert.equal(grouped[1].kind, "role-group");
    if (grouped[1].kind === "role-group") {
      assert.equal(grouped[1].parentAgentId, "cmd-A");
      assert.equal(grouped[1].roleId, "backend");
      assert.deepEqual(
        grouped[1].agents.map((a) => a.agentId),
        ["be-A1", "be-A2"],
      );
      assert.equal(grouped[1].runningCount, 1);
      assert.equal(grouped[1].idleCount, 1);
    }

    // Block B (nested under A): cmd-B stays standalone, never in any role bucket
    assert.equal(grouped[2].kind, "agent");
    if (grouped[2].kind === "agent") {
      assert.equal(grouped[2].agent.agentId, "cmd-B");
      assert.equal(grouped[2].agent.sessionKind, "nested-commander");
    }

    // B's backend role-group is completely isolated from A's backend role-group and excludes conflict-1
    assert.equal(grouped[3].kind, "role-group");
    if (grouped[3].kind === "role-group") {
      assert.equal(grouped[3].parentAgentId, "cmd-B");
      assert.equal(grouped[3].roleId, "backend");
      assert.deepEqual(
        grouped[3].agents.map((a) => a.agentId),
        ["be-B1", "be-B2"],
      );
      assert.equal(grouped[3].runningCount, 2);
      assert.equal(grouped[3].idleCount, 0);
    }

    // Conflict session remains standalone
    assert.equal(grouped[4].kind, "agent");
    if (grouped[4].kind === "agent") {
      assert.equal(grouped[4].agent.agentId, "conflict-1");
    }

    // Slot counts per explicit commander are independent; omitted commander with multiple commanders returns {}
    assert.deepEqual(computeRoleSlotCounts(agents, "cmd-A"), {
      backend: { runningCount: 1, idleCount: 1, totalActiveCount: 2 },
    });
    assert.deepEqual(computeRoleSlotCounts(agents, "cmd-B"), {
      backend: { runningCount: 2, idleCount: 0, totalActiveCount: 2 },
    });
    assert.deepEqual(computeRoleSlotCounts(agents), {});

    // Defensive cycle test: cyclic commander parent links terminate cleanly
    const cyclic = groupPanelSubagents([
      makeWorkspaceAgent({
        agentId: "cyc-1",
        isCommander: true,
        sessionKind: "nested-commander",
        parentAgentId: "cyc-2",
      }),
      makeWorkspaceAgent({
        agentId: "cyc-2",
        isCommander: true,
        sessionKind: "nested-commander",
        parentAgentId: "cyc-1",
      }),
    ]);
    assert.equal(cyclic.length, 2);
  });

  it("collectLocalCommanderIds includes only local workspace commanders and excludes external commanders or non-commanders", () => {
    const ids = collectLocalCommanderIds({
      workspaceId: "ws-local",
      agentId: "member-1",
      isAgentCommander: false,
      currentAgentRecord: makeWorkspaceAgent({
        agentId: "member-1",
        agentWorkspaceId: "ws-local",
        isCommander: false,
        sessionKind: "team-member",
      }),
      activeCommanderId: "cmd-root",
      workspaceCommanderIds: ["cmd-root", "cmd-nested-local"],
      agents: [
        makeWorkspaceAgent({
          agentId: "cmd-root",
          agentWorkspaceId: "ws-local",
          isCommander: true,
          sessionKind: "root-commander",
        }),
        makeWorkspaceAgent({
          agentId: "cmd-nested-local",
          agentWorkspaceId: "ws-local",
          isCommander: true,
          sessionKind: "nested-commander",
          parentAgentId: "cmd-root",
        }),
        makeWorkspaceAgent({
          agentId: "cmd-external",
          agentWorkspaceId: "ws-other",
          isExternalWorktree: true,
          isCommander: true,
          sessionKind: "nested-commander",
          parentAgentId: "cmd-root",
        }),
      ],
    });
    assert.deepEqual(ids, ["cmd-nested-local", "cmd-root"]);
  });

  it("tracks parentAgentId, sessionKind, commanderSource, roleId, presetId, and conflictReason in keys and display signatures", () => {
    const base = {
      id: "agent-x",
      status: "idle",
      workspaceId: "ws-1",
      cwd: "/repo",
      provider: "codex",
      model: "gpt-6.3-astra",
      currentModeId: null,
      thinkingOptionId: "xhigh",
      title: "Worker",
      parentAgentId: "root-1",
      labels: { [PARENT_AGENT_ID_LABEL]: "root-1" } as Record<string, string>,
      metadata: {} as Record<string, unknown>,
    };

    const asNestedMeta = {
      ...base,
      metadata: {
        [METADATA_KEYS.kind]: SESSION_KIND_COMMANDER,
        [METADATA_KEYS.teamEnabled]: true,
        [METADATA_KEYS.presetId]: "default-fullstack",
      },
    };
    const asNestedLabel = {
      ...base,
      labels: {
        ...base.labels,
        [LABEL_KEYS.kind]: SESSION_KIND_COMMANDER,
        [LABEL_KEYS.preset]: "default-3d-modeling",
      },
    };
    const asMember = {
      ...base,
      labels: {
        ...base.labels,
        [LABEL_KEYS.role]: "backend",
      },
    };
    const asConflict = {
      ...base,
      labels: {
        ...base.labels,
        [LABEL_KEYS.kind]: SESSION_KIND_COMMANDER,
        [LABEL_KEYS.role]: "backend",
      },
    };
    const differentParent = {
      ...asMember,
      parentAgentId: "root-2",
      labels: {
        [PARENT_AGENT_ID_LABEL]: "root-2",
        [LABEL_KEYS.role]: "backend",
      },
    };

    const variants = [
      base,
      asNestedMeta,
      asNestedLabel,
      asMember,
      asConflict,
      differentParent,
    ];
    const groupKeys = new Set(variants.map((v) => buildPanelAgentGroupKey(v)));
    const displaySigs = new Set(
      variants.map((v) => buildAgentDisplaySignature(v)),
    );
    const pillSigs = new Set(
      variants.map((v) => buildSessionPillRefreshSignature(v)),
    );

    assert.equal(groupKeys.size, variants.length);
    assert.equal(displaySigs.size, variants.length);
    assert.equal(pillSigs.size, variants.length);
  });

  it("allows explicit-agentId nested-commander in deriveSessionTitlePanelView while keeping workspace overview and non-commanders hidden", () => {
    const summary = {
      status: "disabled" as const,
      capabilityAvailable: true,
      capabilityReason: null,
      managedTitle: null,
      currentTitle: "Release Sub-commander",
    };

    const nestedVisible = deriveSessionTitlePanelView({
      agentId: "nested-1",
      sessionKind: "nested-commander",
      isCommanderSession: true,
      agentStatus: "idle",
      effectiveEnabled: true,
      summary,
    });
    assert.equal(nestedVisible.visible, true);
    assert.equal(nestedVisible.canEnable, true);

    // Workspace overview (no agentId) stays strictly hidden even for nested-commander
    const workspaceOverview = deriveSessionTitlePanelView({
      agentId: undefined,
      sessionKind: "nested-commander",
      isCommanderSession: true,
      agentStatus: "idle",
      effectiveEnabled: true,
      summary,
    });
    assert.equal(workspaceOverview.visible, false);

    for (const kind of [
      "unmanaged-child",
      "team-member",
      "conflict",
      "background",
    ] as const) {
      assert.equal(
        deriveSessionTitlePanelView({
          agentId: "child-1",
          sessionKind: kind,
          agentStatus: "idle",
          effectiveEnabled: true,
          summary,
        }).visible,
        false,
        `Kind ${kind} must not show rename controls`,
      );
    }
  });
});

describe("v0.12.0 agent-context /team slash command and toggle command planning", () => {
  const presets = DEFAULT_TEAM_SETTINGS.presets;

  it("resolves direct preset IDs alongside standard /team subcommands", () => {
    assert.deepEqual(
      resolveTeamSlashCommand("default-3d-modeling", presets),
      { kind: "preset", presetId: "default-3d-modeling" },
    );
    assert.deepEqual(
      resolveTeamSlashCommand("preset default-fullstack", presets),
      { kind: "preset", presetId: "default-fullstack" },
    );
    assert.deepEqual(resolveTeamSlashCommand("unknown-arg", presets), {
      kind: "invalid",
      raw: "unknown-arg",
    });
  });

  it("enforces commander boundaries for /team prune, reset-overrides, on/off/auto/preset", () => {
    const rootCmd = makeSessionState({
      agentId: "root-1",
      sessionKind: "root-commander",
      isCommander: true,
    });
    const nestedCmd = makeSessionState({
      agentId: "nested-1",
      sessionKind: "nested-commander",
      isCommander: true,
      isNestedCommander: true,
      commanderSource: "metadata",
      parentAgentId: "root-1",
    });
    const unmanaged = makeSessionState({
      agentId: "child-1",
      sessionKind: "unmanaged-child",
      isCommander: false,
      parentAgentId: "root-1",
      effectiveEnabled: false,
    });
    const member = makeSessionState({
      agentId: "member-1",
      sessionKind: "team-member",
      isCommander: false,
      roleId: "frontend",
      parentAgentId: "root-1",
      effectiveEnabled: false,
    });
    const conflict = makeSessionState({
      agentId: "conflict-1",
      sessionKind: "conflict",
      isCommander: false,
      conflictReason: "parent-mismatch",
      effectiveEnabled: false,
    });

    // prune & reset-overrides only succeed for valid commanders (root & nested)
    assert.deepEqual(
      planTeamSlashExecution({ kind: "prune" }, rootCmd, presets),
      { kind: "prune", commanderId: "root-1" },
    );
    assert.deepEqual(
      planTeamSlashExecution({ kind: "prune" }, nestedCmd, presets),
      { kind: "prune", commanderId: "nested-1" },
    );
    assert.deepEqual(
      planTeamSlashExecution({ kind: "reset-overrides" }, nestedCmd, presets),
      { kind: "reset-overrides", agentId: "nested-1" },
    );
    for (const nonCommander of [unmanaged, member, conflict]) {
      assert.deepEqual(
        planTeamSlashExecution({ kind: "prune" }, nonCommander, presets),
        { kind: "error", code: "prune-requires-commander" },
      );
      assert.deepEqual(
        planTeamSlashExecution(
          { kind: "reset-overrides" },
          nonCommander,
          presets,
        ),
        { kind: "error", code: "reset-requires-commander" },
      );
    }

    // unmanaged-child explicit /team on & /team preset promote via enable_nested_commander; off/auto rejected
    assert.deepEqual(
      planTeamSlashExecution({ kind: "on" }, unmanaged, presets),
      {
        kind: "set-mode",
        input: { agentId: "child-1", action: "enable_nested_commander" },
      },
    );
    assert.deepEqual(
      planTeamSlashExecution(
        { kind: "preset", presetId: "default-3d-modeling" },
        unmanaged,
        presets,
      ),
      {
        kind: "set-mode",
        input: {
          agentId: "child-1",
          action: "enable_nested_commander",
          presetId: "default-3d-modeling",
        },
      },
    );
    assert.deepEqual(
      planTeamSlashExecution({ kind: "off" }, unmanaged, presets),
      { kind: "error", code: "unmanaged-child-confirm-required" },
    );
    assert.deepEqual(
      planTeamSlashExecution({ kind: "auto" }, unmanaged, presets),
      { kind: "error", code: "unmanaged-child-confirm-required" },
    );

    // team-member & conflict are always rejected for mode changes
    assert.deepEqual(
      planTeamSlashExecution({ kind: "on" }, member, presets),
      { kind: "error", code: "member-cannot-switch" },
    );
    assert.deepEqual(
      planTeamSlashExecution({ kind: "on" }, conflict, presets),
      {
        kind: "error",
        code: "conflict-cannot-switch",
        conflictReason: "parent-mismatch",
      },
    );

    // Commanders use setSessionTeamModeRpc actions cleanly
    assert.deepEqual(
      planTeamSlashExecution({ kind: "off" }, nestedCmd, presets),
      { kind: "set-mode", input: { agentId: "nested-1", action: "off" } },
    );
    assert.deepEqual(
      planTeamSlashExecution({ kind: "auto" }, nestedCmd, presets),
      { kind: "set-mode", input: { agentId: "nested-1", action: "auto" } },
    );
    assert.deepEqual(
      planTeamSlashExecution({ kind: "on" }, nestedCmd, presets),
      {
        kind: "set-mode",
        input: {
          agentId: "nested-1",
          action: "preset",
          presetId: "default-fullstack",
        },
      },
    );
  });

  it("plans toggle-session-team-mode safely without writing dirty metadata on non-commanders", () => {
    assert.deepEqual(
      planToggleSessionTeamMode(
        makeSessionState({ agentId: "cmd-1", effectiveEnabled: true }),
      ),
      { kind: "set-mode", input: { agentId: "cmd-1", action: "off" } },
    );
    assert.deepEqual(
      planToggleSessionTeamMode(
        makeSessionState({
          agentId: "cmd-1",
          effectiveEnabled: false,
          activePresetId: "default-3d-modeling",
        }),
      ),
      {
        kind: "set-mode",
        input: {
          agentId: "cmd-1",
          action: "preset",
          presetId: "default-3d-modeling",
        },
      },
    );
    assert.deepEqual(
      planToggleSessionTeamMode(
        makeSessionState({
          sessionKind: "unmanaged-child",
          isCommander: false,
          effectiveEnabled: false,
        }),
      ),
      { kind: "error", code: "unmanaged-child-confirm-required" },
    );
    assert.deepEqual(
      planToggleSessionTeamMode(
        makeSessionState({
          sessionKind: "team-member",
          isCommander: false,
          roleId: "backend",
          effectiveEnabled: false,
        }),
      ),
      { kind: "error", code: "member-cannot-switch" },
    );
    assert.deepEqual(
      planToggleSessionTeamMode(
        makeSessionState({
          sessionKind: "conflict",
          isCommander: false,
          conflictReason: "role-and-commander-conflict",
          effectiveEnabled: false,
        }),
      ),
      {
        kind: "error",
        code: "conflict-cannot-switch",
        conflictReason: "role-and-commander-conflict",
      },
    );
    assert.deepEqual(
      planToggleSessionTeamMode(makeSessionState({ globalEnabled: false })),
      { kind: "error", code: "global-disabled" },
    );
  });

  it("tracks provider, model, modeId/currentModeId, thinkingOptionId, and stable memberOverrides in panel group key and display signature (Phase 3B P2 #2)", () => {
    const base = {
      id: "sub-1",
      status: "idle",
      workspaceId: "ws-1",
      provider: "codex",
      model: "gpt-6.3-astra",
      currentModeId: "auto",
      thinkingOptionId: "xhigh",
      title: "[backend] API",
      parentAgentId: "cmd-1",
      labels: {
        [PARENT_AGENT_ID_LABEL]: "cmd-1",
        [LABEL_KEYS.role]: "backend",
      },
      metadata: {
        [METADATA_KEYS.memberOverrides]: {
          backend: {
            provider: "codex",
            model: "gpt-6.3-astra",
            thinkingOptionId: "xhigh",
          },
          frontend: {
            provider: "antigravity",
            model: "gemini-4-neon",
            thinkingOptionId: "high",
          },
        },
      },
    };

    // Identical memberOverrides with different key order must produce the exact same signature
    const reorderedOverrides = {
      ...base,
      metadata: {
        [METADATA_KEYS.memberOverrides]: {
          frontend: {
            thinkingOptionId: "high",
            model: "gemini-4-neon",
            provider: "antigravity",
          },
          backend: {
            thinkingOptionId: "xhigh",
            model: "gpt-6.3-astra",
            provider: "codex",
          },
        },
      },
    };
    assert.equal(
      buildAgentDisplaySignature(base),
      buildAgentDisplaySignature(reorderedOverrides),
    );
    assert.equal(
      buildPanelAgentGroupKey(base),
      buildPanelAgentGroupKey(reorderedOverrides),
    );

    // Every drift-relevant field change must alter BOTH display signature and panel group key
    const changedProvider = { ...base, provider: "antigravity" };
    const changedModel = { ...base, model: "gpt-6.2-sol" };
    const changedMode = { ...base, currentModeId: "plan" };
    const changedModeAlias = {
      ...base,
      currentModeId: undefined,
      modeId: "full-access",
    };
    const changedThinking = { ...base, thinkingOptionId: "high" };
    const changedOverrides = {
      ...base,
      metadata: {
        [METADATA_KEYS.memberOverrides]: {
          backend: {
            provider: "codex",
            model: "gpt-6.2-sol",
            thinkingOptionId: "high",
          },
        },
      },
    };

    for (const mutated of [
      changedProvider,
      changedModel,
      changedMode,
      changedModeAlias,
      changedThinking,
      changedOverrides,
    ]) {
      assert.notEqual(
        buildAgentDisplaySignature(base),
        buildAgentDisplaySignature(mutated),
      );
      assert.notEqual(
        buildPanelAgentGroupKey(base),
        buildPanelAgentGroupKey(mutated),
      );
    }
  });

  it("distinguishes nested-commander vs root-commander auto mode descriptions (Phase 3B P2 #3)", () => {
    // Nested commander defaults ON even when autoApplyToNewTopLevelAgents is false
    assert.equal(
      deriveComposerAutoOptionDescriptionKind({
        state: "nested-commander",
        globalEnabled: true,
        autoApplyToNewTopLevelAgents: false,
        workspaceOverrideEnabled: null,
        excludedByDirectory: null,
        hasDefaultPreset: true,
      }),
      "nested-default",
    );

    // Root commander respects autoApplyToNewTopLevelAgents=false
    assert.equal(
      deriveComposerAutoOptionDescriptionKind({
        state: "root-commander",
        globalEnabled: true,
        autoApplyToNewTopLevelAgents: false,
        workspaceOverrideEnabled: null,
        excludedByDirectory: null,
        hasDefaultPreset: true,
      }),
      "disabled",
    );

    // Root commander with autoApplyToNewTopLevelAgents=true uses standard default
    assert.equal(
      deriveComposerAutoOptionDescriptionKind({
        state: "root-commander",
        globalEnabled: true,
        autoApplyToNewTopLevelAgents: true,
        workspaceOverrideEnabled: null,
        excludedByDirectory: null,
        hasDefaultPreset: true,
      }),
      "default",
    );

    // Workspace override off / excluded directory / global off still disable auto mode for nested commanders
    assert.equal(
      deriveComposerAutoOptionDescriptionKind({
        state: "nested-commander",
        globalEnabled: true,
        autoApplyToNewTopLevelAgents: true,
        workspaceOverrideEnabled: false,
        excludedByDirectory: null,
        hasDefaultPreset: true,
      }),
      "workspace-disabled",
    );
    assert.equal(
      deriveComposerAutoOptionDescriptionKind({
        state: "nested-commander",
        globalEnabled: true,
        autoApplyToNewTopLevelAgents: true,
        workspaceOverrideEnabled: null,
        excludedByDirectory: "/tmp/excluded",
        hasDefaultPreset: true,
      }),
      "excluded-directory",
    );
    assert.equal(
      deriveComposerAutoOptionDescriptionKind({
        state: "nested-commander",
        globalEnabled: false,
        autoApplyToNewTopLevelAgents: true,
        workspaceOverrideEnabled: true,
        excludedByDirectory: null,
        hasDefaultPreset: true,
      }),
      "disabled",
    );
  });

  it("prefers authoritative server autoModePreview for label-preset nested commanders and directory-level disabled overrides", () => {
    // 1. Nested commander with label preset "alt" -> shows "Alt Team" instead of global default preset
    const pillViewWithLabelPreset = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        agentId: "nested-alt-1",
        sessionKind: "nested-commander",
        isCommander: true,
        isNestedCommander: true,
        commanderSource: "label",
        parentAgentId: "root-1",
        activePresetId: "alt",
        activePresetName: "Alt Team",
        autoModePreview: {
          effectiveEnabled: true,
          decisionSource: "global-default",
          excludedByDirectory: null,
          presetId: "alt",
          presetName: "Alt Team",
        },
      }),
      loading: false,
      error: null,
    });
    assert.deepEqual(
      deriveComposerAutoOptionDisplay({
        state: pillViewWithLabelPreset.state,
        globalEnabled: true,
        autoApplyToNewTopLevelAgents: false,
        workspaceOverrideEnabled: null,
        excludedByDirectory: pillViewWithLabelPreset.excludedByDirectory,
        defaultPresetName: "全栈开发团队",
        autoModePreview: pillViewWithLabelPreset.autoModePreview,
      }),
      { kind: "nested-default", presetName: "Alt Team" },
    );

    // 2. Directory-level workspace override off (no workspaceId override entry locally) -> shows disabled instead of default on
    const pillViewDirectoryDisabled = deriveComposerTeamPillView({
      globalEnabled: true,
      settingsLoaded: true,
      agentReady: true,
      sessionState: makeSessionState({
        agentId: "nested-dir-off",
        sessionKind: "nested-commander",
        isCommander: true,
        isNestedCommander: true,
        commanderSource: "metadata",
        parentAgentId: "root-1",
        effectiveEnabled: false,
        decisionSource: "workspace-override",
        autoModePreview: {
          effectiveEnabled: false,
          decisionSource: "workspace-override",
          excludedByDirectory: null,
          presetId: "default-fullstack",
          presetName: "全栈开发团队",
        },
      }),
      loading: false,
      error: null,
    });
    assert.deepEqual(
      deriveComposerAutoOptionDisplay({
        state: pillViewDirectoryDisabled.state,
        globalEnabled: true,
        autoApplyToNewTopLevelAgents: true,
        workspaceOverrideEnabled: null,
        excludedByDirectory: null,
        defaultPresetName: "全栈开发团队",
        autoModePreview: pillViewDirectoryDisabled.autoModePreview,
      }),
      { kind: "workspace-disabled", presetName: "全栈开发团队" },
    );

    // 3. Excluded directory reported by autoModePreview -> shows excluded-directory
    assert.deepEqual(
      deriveComposerAutoOptionDisplay({
        state: "nested-commander",
        globalEnabled: true,
        autoApplyToNewTopLevelAgents: true,
        workspaceOverrideEnabled: null,
        excludedByDirectory: null,
        defaultPresetName: "全栈开发团队",
        autoModePreview: {
          effectiveEnabled: false,
          decisionSource: "excluded-directory",
          excludedByDirectory: "/tmp/skip",
          presetId: "default-fullstack",
          presetName: "全栈开发团队",
        },
      }),
      { kind: "excluded-directory", presetName: "全栈开发团队" },
    );

    // 4. Legacy response without autoModePreview falls back cleanly to local estimation
    assert.deepEqual(
      deriveComposerAutoOptionDisplay({
        state: "nested-commander",
        globalEnabled: true,
        autoApplyToNewTopLevelAgents: false,
        workspaceOverrideEnabled: null,
        excludedByDirectory: null,
        defaultPresetName: "全栈开发团队",
        autoModePreview: undefined,
      }),
      { kind: "nested-default", presetName: "全栈开发团队" },
    );
  });

  it("shares per-agentId re-entrancy lock across surfaces and always releases on error (Phase 3B P2 #4)", async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let lockTransitions = 0;
    const unsubscribeLocks = subscribeSessionActionLocks(() => {
      lockTransitions += 1;
    });

    try {
      assert.equal(isSessionActionLocked("agent-lock-1"), false);

      let executions = 0;
      const firstRun = runWithSessionActionLock("agent-lock-1", async () => {
        executions += 1;
        assert.equal(isSessionActionLocked("agent-lock-1"), true);
        await gate;
        return "done";
      });

      // Concurrent trigger on same agentId is blocked
      const duplicateRun = await runWithSessionActionLock(
        " agent-lock-1 ",
        async () => {
          executions += 1;
          return "duplicate";
        },
      );
      assert.deepEqual(duplicateRun, { acquired: false });
      assert.equal(executions, 1);

      // Independent agentId is NOT blocked
      const otherAgentRun = await runWithSessionActionLock(
        "agent-lock-2",
        async () => "independent",
      );
      assert.deepEqual(otherAgentRun, { acquired: true, value: "independent" });

      releaseFirst();
      assert.deepEqual(await firstRun, { acquired: true, value: "done" });
      assert.equal(isSessionActionLocked("agent-lock-1"), false);
      assert.ok(lockTransitions >= 2);

      // Error inside task must still release lock cleanly
      await assert.rejects(
        () =>
          runWithSessionActionLock("agent-lock-1", async () => {
            assert.equal(isSessionActionLocked("agent-lock-1"), true);
            throw new Error("boom");
          }),
        /boom/,
      );
      assert.equal(isSessionActionLocked("agent-lock-1"), false);

      // Subsequent acquisition after error succeeds
      const afterError = await runWithSessionActionLock(
        "agent-lock-1",
        async () => "recovered",
      );
      assert.deepEqual(afterError, { acquired: true, value: "recovered" });

      // Refresh pub/sub notifies only target agentId listeners
      let refreshCount = 0;
      const unsubRefresh = subscribeSessionStateRefresh("agent-lock-1", () => {
        refreshCount += 1;
      });
      try {
        notifySessionStateRefresh("agent-lock-2");
        assert.equal(refreshCount, 0);
        notifySessionStateRefresh("agent-lock-1");
        assert.equal(refreshCount, 1);
      } finally {
        unsubRefresh();
      }
      notifySessionStateRefresh("agent-lock-1");
      assert.equal(refreshCount, 1);
    } finally {
      unsubscribeLocks();
    }
  });
});

it("hides the new-session selector in an existing agent composer", t => {
  const { renderer, samples } = sampleWorkspace();
  const composer = { context: "new", agent: { metadata: {} } };
  Object.assign(renderer.sdk, { useComposer: () => composer });
  Object.assign(renderer.ui, { Select: "Select" });
  Object.assign(renderer.modules, {
    "./settings-store.ts": { useTeamSettingsStore: () => ({ values: DEFAULT_TEAM_SETTINGS, saving: false }) },
  });
  const { ComposerTeamControl } = renderer.load<Record<string, (props: object) => unknown>>("composer-control.tsx");
  const view = renderer.mount(ComposerTeamControl, samples.TeamSettingsScreen[1]);
  t.after(view.unmount);
  assert.equal(view.tree.type, "Select");
  composer.context = "agent";
  assert.equal(view.rerender({}), null);
});

it("shows the server auto preset and reloads the pill's own idle session once for two simultaneous presses", async t => {
  const { renderer, samples } = sampleWorkspace();
  const session = makeSessionState({
    pendingReload: true,
    autoModePreview: {
      effectiveEnabled: true, decisionSource: "global-default", excludedByDirectory: null,
      presetId: "remote", presetName: "Remote team",
    },
  });
  const agent = { ...session, id: session.agentId, labels: {}, metadata: {} };
  Object.assign(renderer.sdk, {
    useAgent: (id: string, select: (row: typeof agent) => unknown) => id === agent.id ? select(agent) : null,
  });
  Object.assign(renderer.ui, { ComposerPill: "ComposerPill" });
  Object.assign(renderer.modules, {
    "./settings-store.ts": { useTeamSettingsStore: () => ({ values: DEFAULT_TEAM_SETTINGS, loaded: true, revision: "1" }) },
  });
  const reads: unknown[] = [];
  const writes: unknown[] = [];
  renderer.state.rpcHandler = async (def, input) => {
    if ((def as { name: string }).name === "team.session_state") {
      reads.push(input);
      return session;
    }
    writes.push({ name: (def as { name: string }).name, input });
    return { ok: true, reloaded: true };
  };
  type Component = (props: object) => unknown;
  const { ComposerTeamPill } = renderer.load<Record<string, Component>>("composer-team-pill.tsx");
  const popovers: Component[] = [];
  const props = { ...samples.TeamSettingsScreen[1], agentId: agent.id, workspaceId: session.workspaceId,
    openPopover: (component: Component) => popovers.push(component) };
  const pill = renderer.mount(ComposerTeamPill, props);
  await flushReact();
  assert.deepEqual(reads[0], { agentId: agent.id, workspaceId: session.workspaceId, cwd: session.cwd });
  press(pill.tree);
  pill.unmount();
  const view = renderer.mount(popovers[0], props);
  t.after(view.unmount);
  await flushReact();
  assert.equal(byText(view.tree, 'composer.autoDescDefault:{"preset":"Remote team"}').length, 1);
  const reload = collectNodesByPredicate(view.tree, node =>
    typeof node.props.onPress === "function" && byText(node, "composer.reloadNowAction").length === 1)[0];
  press(reload);
  press(reload);
  await flushReact();
  assert.deepEqual(writes, [{ name: "team.set_session_mode", input: { agentId: agent.id, action: "reload_if_idle" } }]);
});
