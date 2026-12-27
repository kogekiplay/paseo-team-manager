import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type PlanningModelChoice,
  type ProviderCatalogEntry,
  type ProviderCatalogOutput,
  type TeamPlanningRequest,
  type ValidateTeamProposalOutput,
} from "../../shared/contracts.ts";
import {
  AUTO_PROVIDER,
  DEFAULT_TEAM_SETTINGS,
} from "../../shared/settings.ts";
import {
  analyzeValidatedProposal,
  beginTeamPlannerApply,
  beginTeamPlannerPrepare,
  beginTeamPlannerSave,
  beginTeamPlannerTimelineRead,
  beginTeamPlannerValidation,
  buildPlannedProposalSessionKey,
  buildPlannedTeamPreset,
  buildTeamPlanningPrompt,
  computeValidatedProposalDigest,
  countSelectableCatalogModels,
  createInitialPlannedSelections,
  createPlanningRequestId,
  createTeamPlannerAsyncState,
  extractJsonCandidateFromPastedText,
  extractTeamProposalFromTimeline,
  finishTeamPlannerApply,
  finishTeamPlannerSave,
  finishTeamPlannerTimelineRead,
  finishTeamPlannerValidation,
  getOrReconcilePlannedProposalSession,
  invalidateTeamPlannerInputEdit,
  invalidateTeamPlannerTimeline,
  isComposerDraftConfirmationValid,
  isEligiblePlanningAgent,
  isPlanningContextCurrent,
  isPlanningRequestCurrent,
  isTeamPlannerApplyTokenCurrent,
  isTeamPlannerPrepareTokenCurrent,
  isTeamPlannerSaveTokenCurrent,
  isTeamPlannerTimelineTokenCurrent,
  isTeamPlannerValidateTokenCurrent,
  planComposerInsertion,
  reconcilePlannedProposalSession,
  resetTeamPlannerAsyncContext,
  resolveComposerWriteAction,
  resolvePlanningCatalogCwd,
  selectEligiblePlanningAgents,
  selectEligiblePlanningWorkspaces,
  settleTeamPlannerPrepare,
  shouldApplyScopedCatalogResult,
  type AgentSnapshotLike,
  type PlannedProposalDraftSession,
  type PlanningContextSnapshot,
  type TimelineEntryLike,
} from "../team-planner-model.ts";

const SAMPLE_PROVIDERS: ProviderCatalogEntry[] = [
  {
    provider: "claude",
    label: "Claude",
    enabled: true,
    status: "ready",
    defaultModeId: null,
    models: [
      {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        isSelectable: true,
        thinkingOptions: [],
      },
      {
        id: "claude-fable-4-6",
        label: "Claude Fable 4.6",
        isSelectable: true,
        thinkingOptions: [],
      },
    ],
    modes: [],
    controls: [],
  },
];

const SAMPLE_CATALOG: ProviderCatalogOutput = {
  homeDir: "/Users/dev",
  fetchedAt: "2026-12-27T04:00:00Z",
  catalogVersion: "cat-v1",
  catalogFresh: true,
  providers: SAMPLE_PROVIDERS,
};

const SAMPLE_REQUEST: TeamPlanningRequest = {
  requestId: "plan-abc12345-deadbeef",
  workspaceId: "ws-1",
  agentId: "agent-1",
  goal: "Build a React Native + Node fullstack web app with automated UI verification",
  maxMembers: 4,
  allowHighCost: false,
  catalogVersion: "cat-v1",
};

const SAMPLE_CHOICES: PlanningModelChoice[] = [
  {
    key: "m01",
    provider: "claude",
    model: "claude-sonnet-4-6",
  },
  {
    key: "m02",
    provider: "claude",
    model: "claude-fable-4-6",
  },
  {
    key: "m03",
    provider: "codex",
    model: "gpt-5.3-codex",
  },
];

describe("client/team-planner-model", () => {
  it("creates unique request IDs and filters eligible workspaces & top-level agents", () => {
    const id = createPlanningRequestId(1_700_000_000_000, "abcdef123456");
    assert.ok(id.startsWith("plan-"));
    assert.ok(id.endsWith("-abcdef123456"));

    const workspaces = selectEligiblePlanningWorkspaces([
      { id: "ws-bg", name: "BG", background: true },
      { id: "ws-arch", name: "Arch", archivingAt: "2026-12-01" },
      { id: "ws-1", name: "main", title: "main", projectDisplayName: "TeamMgr" },
    ]);
    assert.deepEqual(workspaces, [{ workspaceId: "ws-1", label: "TeamMgr · main" }]);

    const agents: AgentSnapshotLike[] = [
      {
        id: "ag-sub",
        workspaceId: "ws-1",
        title: "Subagent",
        status: "running",
        provider: "claude",
        model: "claude-sonnet-4-6",
        background: false,
        parentAgentId: "ag-top-1",
        updatedAt: "2026-12-27T04:10:00Z",
      },
      {
        id: "ag-closed",
        workspaceId: "ws-1",
        title: "Closed",
        status: "closed",
        provider: "claude",
        model: null,
        background: false,
        parentAgentId: null,
        updatedAt: "2026-12-27T04:09:00Z",
      },
      {
        id: "ag-bg",
        workspaceId: "ws-1",
        title: "BG",
        status: "idle",
        provider: "claude",
        model: null,
        background: true,
        parentAgentId: null,
        updatedAt: "2026-12-27T04:08:00Z",
      },
      {
        id: "ag-old",
        workspaceId: "ws-1",
        title: "Older Commander",
        status: "idle",
        provider: "claude",
        model: "claude-sonnet-4-6",
        background: false,
        parentAgentId: null,
        updatedAt: "2026-12-27T03:00:00Z",
      },
      {
        id: "ag-new",
        workspaceId: "ws-1",
        title: "Newest Commander",
        status: "idle",
        provider: "claude",
        model: "claude-sonnet-4-6",
        background: false,
        parentAgentId: null,
        updatedAt: "2026-12-27T04:05:00Z",
      },
    ];

    assert.equal(isEligiblePlanningAgent(agents[0], "ws-1"), false);
    assert.equal(isEligiblePlanningAgent(agents[4], "ws-1"), true);

    const eligible = selectEligiblePlanningAgents(agents, "ws-1");
    assert.deepEqual(
      eligible.map((item) => item.agentId),
      ["ag-new", "ag-old"],
    );
  });

  it("counts selectable catalog models and detects stale catalogs", () => {
    const freshStats = countSelectableCatalogModels(SAMPLE_CATALOG);
    assert.equal(freshStats.fresh, true);
    assert.equal(freshStats.readyProviderCount, 1);
    assert.equal(freshStats.selectableCount, 2);

    const staleStats = countSelectableCatalogModels({
      ...SAMPLE_CATALOG,
      catalogFresh: false,
    });
    assert.equal(staleStats.fresh, false);
  });

  it("builds a controlled planning prompt containing ONLY user goal, requestId, and modelKey allowlist", () => {
    const prompt = buildTeamPlanningPrompt(SAMPLE_REQUEST, SAMPLE_CHOICES);
    assert.ok(prompt.includes(SAMPLE_REQUEST.requestId));
    assert.ok(prompt.includes(SAMPLE_REQUEST.goal));
    assert.ok(prompt.includes("m01"));
    assert.ok(prompt.includes("claude/claude-sonnet-4-6"));
    // Must not inject workspace paths or repo files
    assert.equal(prompt.includes("/Users/"), false);
  });

  it("plans composer insertion safely for empty and non-empty drafts", () => {
    const emptyPlan = planComposerInsertion("", "PROMPT_BODY");
    assert.equal(emptyPlan.hasExistingDraft, false);
    assert.equal(emptyPlan.textToInsert, "PROMPT_BODY");

    const draftPlan = planComposerInsertion("Existing draft text", "PROMPT_BODY");
    assert.equal(draftPlan.hasExistingDraft, true);
    assert.equal(draftPlan.textToInsert, "\n\nPROMPT_BODY");
  });

  it("extracts JSON candidates from raw text, fenced code blocks, and rejects invalid/oversized input", () => {
    const raw = JSON.stringify({
      requestId: SAMPLE_REQUEST.requestId,
      name: "Web Team",
      members: [
        {
          roleId: "frontend",
          name: "Frontend",
          purpose: "Build UI",
          modelKey: "m1",
          suggestedConcurrency: 1,
        },
      ],
    });
    assert.equal(extractJsonCandidateFromPastedText(raw).ok, true);

    const fenced = `Here is the plan:\n\`\`\`json\n${raw}\n\`\`\`\nDone.`;
    const fencedRes = extractJsonCandidateFromPastedText(fenced);
    assert.equal(fencedRes.ok, true);
    if (fencedRes.ok) {
      assert.equal(fencedRes.json, raw);
    }

    const huge = `{"a":"${"x".repeat(40_000)}"}`;
    const hugeRes = extractJsonCandidateFromPastedText(huge);
    assert.equal(hugeRes.ok, false);
    if (!hugeRes.ok) {
      assert.equal(hugeRes.error, "PROPOSAL_TOO_LARGE");
    }

    const emptyRes = extractJsonCandidateFromPastedText("   ");
    assert.equal(emptyRes.ok, false);
    if (!emptyRes.ok) {
      assert.equal(emptyRes.error, "EMPTY_INPUT");
    }
  });

  it("recovers proposal ONLY from assistant_message entries matching exact requestId", () => {
    const validProposal = JSON.stringify({
      format: "paseo-team-proposal",
      version: 1,
      requestId: SAMPLE_REQUEST.requestId,
      name: "AI Planned Team",
      members: [
        {
          roleId: "frontend",
          name: "Frontend",
          purpose: "UI",
          modelKey: "m01",
          suggestedConcurrency: 1,
        },
      ],
    });
    const wrongRequestProposal = JSON.stringify({
      format: "paseo-team-proposal",
      version: 1,
      requestId: "plan-different-request",
      name: "Wrong Req",
      members: [
        {
          roleId: "frontend",
          name: "Frontend",
          purpose: "UI",
          modelKey: "m01",
          suggestedConcurrency: 1,
        },
      ],
    });

    // Reasoning and tool_call MUST be ignored even if they contain valid JSON with matching requestId!
    const ignoredEntries: TimelineEntryLike[] = [
      { item: { type: "user_message", text: validProposal } },
      { item: { type: "reasoning", text: validProposal } },
      { item: { type: "tool_call", text: validProposal } },
      { item: { type: "assistant_message", text: wrongRequestProposal } },
    ];
    const notFound = extractTeamProposalFromTimeline(
      ignoredEntries,
      SAMPLE_REQUEST.requestId,
    );
    assert.equal(notFound.status, "not_found");

    // Valid assistant_message matches cleanly
    const entriesWithAssistant: TimelineEntryLike[] = [
      ...ignoredEntries,
      {
        item: {
          type: "assistant_message",
          text: `\`\`\`json\n${validProposal}\n\`\`\``,
        },
      },
    ];
    const found = extractTeamProposalFromTimeline(
      entriesWithAssistant,
      SAMPLE_REQUEST.requestId,
    );
    assert.equal(found.status, "found");
    if (found.status === "found") {
      assert.equal(found.json, validProposal);
    }

    // Multiple distinct proposals in one assistant message -> ambiguous
    const secondProposal = JSON.stringify({
      format: "paseo-team-proposal",
      version: 1,
      requestId: SAMPLE_REQUEST.requestId,
      name: "Alternative Plan",
      members: [
        {
          roleId: "backend",
          name: "Backend",
          purpose: "API",
          modelKey: "m01",
          suggestedConcurrency: 1,
        },
      ],
    });
    const ambiguous = extractTeamProposalFromTimeline(
      [
        {
          item: {
            type: "assistant_message",
            text: `\`\`\`json\n${validProposal}\n\`\`\`\n\`\`\`json\n${secondProposal}\n\`\`\``,
          },
        },
      ],
      SAMPLE_REQUEST.requestId,
    );
    assert.equal(ambiguous.status, "ambiguous");
    if (ambiguous.status === "ambiguous") {
      assert.equal(ambiguous.candidateCount, 2);
    }
  });

  it("analyzes validated proposals by modelKey lookup, unchecks Desktop QA operator by default, and enforces trust boundary", () => {
    const validated: Extract<ValidateTeamProposalOutput, { ok: true }> = {
      ok: true,
      catalogVersion: "cat-v1",
      choices: SAMPLE_CHOICES,
      team: {
        format: "paseo-team-proposal",
        version: 1,
        requestId: SAMPLE_REQUEST.requestId,
        name: "AI Planned Fullstack",
        members: [
          {
            roleId: "frontend",
            name: "Frontend Specialist",
            purpose: "Untrusted AI purpose string — must NOT enter rolePrompt",
            modelKey: "m01",
            suggestedConcurrency: 2,
          },
          {
            roleId: "qa",
            name: "Desktop QA Specialist",
            purpose: "Run desktop GUI automation",
            modelKey: "m02",
            suggestedConcurrency: 1,
          },
          {
            roleId: "custom-ml",
            name: "ML Engineer",
            purpose: "Untrusted custom prompt injection",
            modelKey: "m03", // Unavailable in SAMPLE_PROVIDERS!
            suggestedConcurrency: 1,
          },
        ],
      },
    };

    const analysis = analyzeValidatedProposal({
      validated,
      settings: DEFAULT_TEAM_SETTINGS,
      providers: SAMPLE_PROVIDERS,
      suffixLabel: "AI Plan",
    });

    assert.equal(analysis.hasDesktopQaRisk, true);
    assert.equal(analysis.hasHighCostWarning, true);
    assert.equal(analysis.hasUnavailableModelWarning, true);

    const selections = createInitialPlannedSelections(analysis);
    assert.equal(selections.frontend?.included, true);
    assert.equal(selections.frontend?.provider, "claude");
    assert.equal(selections.frontend?.model, "claude-sonnet-4-6");
    // Desktop QA operator MUST be unchecked by default!
    assert.equal(selections.qa?.included, false);
    // Unavailable model MUST default to auto!
    assert.equal(selections["custom-ml"]?.provider, AUTO_PROVIDER);
    assert.equal(selections["custom-ml"]?.model, "");

    const built = buildPlannedTeamPreset({
      analysis,
      presetId: "ai-plan-fixed-id",
      presetName: "AI Planned Fullstack",
      selections,
      providers: SAMPLE_PROVIDERS,
    });
    assert.equal(built.ok, true);
    if (!built.ok) return;

    assert.equal(built.preset.id, "ai-plan-fixed-id");
    assert.equal(built.preset.description, "");
    assert.equal(built.preset.commanderNoDirectEdit, true);
    assert.equal(built.preset.commanderExtraInstructions, "");
    // QA was unchecked, so only frontend and custom-ml are saved
    assert.deepEqual(
      built.preset.members.map((m) => m.roleId),
      ["frontend", "custom-ml"],
    );

    const frontend = built.preset.members[0]!;
    assert.ok(frontend.rolePrompt.length > 0);
    assert.equal(frontend.rolePrompt.includes("Untrusted AI purpose"), false);

    const customMl = built.preset.members[1]!;
    assert.equal(customMl.responsibilities, "");
    assert.equal(customMl.rolePrompt, "");
    assert.equal(customMl.provider, AUTO_PROVIDER);
  });

  it("scopes catalog cwd to selected session and rejects out-of-order catalog responses (R3-P1-1)", () => {
    assert.equal(resolvePlanningCatalogCwd({ cwd: "/Users/dev/project-a" }), "/Users/dev/project-a");
    assert.equal(resolvePlanningCatalogCwd({ cwd: "   " }), undefined);
    assert.equal(resolvePlanningCatalogCwd(null), undefined);

    assert.equal(
      shouldApplyScopedCatalogResult({
        requestEpoch: 2,
        currentEpoch: 2,
        requestAgentId: "ag-1",
        currentAgentId: "ag-1",
        requestCwd: "/Users/dev/project-a",
        currentCwd: "/Users/dev/project-a",
      }),
      true,
    );
    // Switching session or cwd or superseding epoch drops late response
    assert.equal(
      shouldApplyScopedCatalogResult({
        requestEpoch: 1,
        currentEpoch: 2,
        requestAgentId: "ag-1",
        currentAgentId: "ag-1",
        requestCwd: "/Users/dev/project-a",
        currentCwd: "/Users/dev/project-a",
      }),
      false,
    );
    assert.equal(
      shouldApplyScopedCatalogResult({
        requestEpoch: 2,
        currentEpoch: 2,
        requestAgentId: "ag-1",
        currentAgentId: "ag-2",
        requestCwd: "/Users/dev/project-a",
        currentCwd: "/Users/dev/project-a",
      }),
      false,
    );
    assert.equal(
      shouldApplyScopedCatalogResult({
        requestEpoch: 2,
        currentEpoch: 2,
        requestAgentId: "ag-1",
        currentAgentId: "ag-1",
        requestCwd: "/Users/dev/project-a",
        currentCwd: "/Users/dev/project-b",
      }),
      false,
    );
  });

  it("binds composer confirmation to {requestId, agentId, draftSnapshot} and merges full draft non-destructively (R3-P1-2)", () => {
    const emptyWrite = resolveComposerWriteAction({
      requestId: "req-1",
      agentId: "ag-1",
      promptText: "PLAN_PROMPT",
      currentDraft: "",
      confirmation: null,
    });
    assert.equal(emptyWrite.kind, "write");
    if (emptyWrite.kind === "write") {
      assert.equal(emptyWrite.nextPrompt, "PLAN_PROMPT");
      assert.equal(emptyWrite.cursorOffset, "PLAN_PROMPT".length);
    }

    // Non-empty draft requires bound confirmation
    const firstAttempt = resolveComposerWriteAction({
      requestId: "req-1",
      agentId: "ag-1",
      promptText: "PLAN_PROMPT",
      currentDraft: "User important draft",
      confirmation: null,
    });
    assert.equal(firstAttempt.kind, "confirm_required");
    if (firstAttempt.kind !== "confirm_required") return;
    assert.deepEqual(firstAttempt.nextConfirmation, {
      requestId: "req-1",
      agentId: "ag-1",
      draftSnapshot: "User important draft",
    });

    // Confirmation MUST invalidate if agentId, requestId, or draft text changes!
    assert.equal(
      isComposerDraftConfirmationValid(firstAttempt.nextConfirmation, {
        requestId: "req-1",
        agentId: "ag-2",
        currentDraft: "User important draft",
      }),
      false,
    );
    assert.equal(
      isComposerDraftConfirmationValid(firstAttempt.nextConfirmation, {
        requestId: "req-2",
        agentId: "ag-1",
        currentDraft: "User important draft",
      }),
      false,
    );
    assert.equal(
      isComposerDraftConfirmationValid(firstAttempt.nextConfirmation, {
        requestId: "req-1",
        agentId: "ag-1",
        currentDraft: "User edited draft!",
      }),
      false,
    );

    // Exact match writes full original draft + separator + prompt (never clobbering selected text)
    const confirmedWrite = resolveComposerWriteAction({
      requestId: "req-1",
      agentId: "ag-1",
      promptText: "PLAN_PROMPT",
      currentDraft: "User important draft",
      confirmation: firstAttempt.nextConfirmation,
    });
    assert.equal(confirmedWrite.kind, "write");
    if (confirmedWrite.kind === "write") {
      assert.equal(
        confirmedWrite.nextPrompt,
        "User important draft\n\nPLAN_PROMPT",
      );
      assert.equal(
        confirmedWrite.cursorOffset,
        "User important draft\n\nPLAN_PROMPT".length,
      );
    }
  });

  it("locks AI planned preset ID and saved state across post-save settings updates (R3-P1-3)", () => {
    const validated: Extract<ValidateTeamProposalOutput, { ok: true }> = {
      ok: true,
      catalogVersion: "cat-v1",
      choices: SAMPLE_CHOICES,
      team: {
        format: "paseo-team-proposal",
        version: 1,
        requestId: SAMPLE_REQUEST.requestId,
        name: "Independent Review",
        members: [
          {
            roleId: "frontend",
            name: "Frontend",
            purpose: "UI review",
            modelKey: "m01",
            suggestedConcurrency: 1,
          },
        ],
      },
    };

    const initialAnalysis = analyzeValidatedProposal({
      validated,
      settings: DEFAULT_TEAM_SETTINGS,
      providers: SAMPLE_PROVIDERS,
      suffixLabel: "AI Plan",
    });
    const sessionKey = buildPlannedProposalSessionKey(
      validated.team.requestId,
      computeValidatedProposalDigest(validated.team),
    );
    const initialSession = reconcilePlannedProposalSession(
      null,
      sessionKey,
      initialAnalysis,
    );
    assert.equal(initialSession.fixedPresetId, "independent-review");

    const built = buildPlannedTeamPreset({
      analysis: initialAnalysis,
      presetId: initialSession.fixedPresetId,
      presetName: initialSession.presetName,
      selections: initialSession.selections,
      providers: SAMPLE_PROVIDERS,
    });
    assert.equal(built.ok, true);
    if (!built.ok) return;

    const savedSession = {
      ...initialSession,
      savedPreset: built.preset,
      appliedWorkspace: true,
    };

    // After saving, settings include "independent-review" -> recomputed analysis suggests "-ai-plan"
    const updatedSettings = {
      ...DEFAULT_TEAM_SETTINGS,
      presets: [...DEFAULT_TEAM_SETTINGS.presets, built.preset],
    };
    const recomputedAnalysis = analyzeValidatedProposal({
      validated,
      settings: updatedSettings,
      providers: SAMPLE_PROVIDERS,
      suffixLabel: "AI Plan",
    });
    assert.notEqual(recomputedAnalysis.suggestedPresetId, "independent-review");

    // Reconciling with same (requestId, proposalDigest) MUST keep fixedPresetId and saved state intact!
    const reconciledSame = reconcilePlannedProposalSession(
      savedSession,
      sessionKey,
      recomputedAnalysis,
    );
    assert.equal(reconciledSame, savedSession);
    assert.equal(reconciledSame.fixedPresetId, "independent-review");
    assert.equal(reconciledSame.savedPreset?.id, "independent-review");
    assert.equal(reconciledSame.appliedWorkspace, true);
  });

  it("guards planning async boundaries with monotonic contextEpoch and workspace/agent/cwd/requestId checks (R3-P1-1)", () => {
    const contextA: PlanningContextSnapshot = {
      contextEpoch: 3,
      workspaceId: "ws-a",
      agentId: "ag-a",
      cwd: "/repo/a",
    };
    const contextB: PlanningContextSnapshot = {
      contextEpoch: 4,
      workspaceId: "ws-b",
      agentId: "ag-b",
      cwd: "/repo/b",
    };

    assert.equal(isPlanningContextCurrent(contextA, contextA), true);
    assert.equal(isPlanningContextCurrent(contextA, contextB), false);
    assert.equal(
      isPlanningRequestCurrent({
        capturedContext: contextA,
        currentContext: contextA,
        requestSeq: 2,
        currentSeq: 2,
        expectedRequestId: "plan-1",
        currentRequestId: "plan-1",
      }),
      true,
    );
    // Late response after contextEpoch bump (close/reopen or switch) is rejected
    assert.equal(
      isPlanningRequestCurrent({
        capturedContext: contextA,
        currentContext: { ...contextA, contextEpoch: 4 },
        requestSeq: 2,
        currentSeq: 2,
      }),
      false,
    );
    // Late validation/timeline response from previous requestId is rejected
    assert.equal(
      isPlanningRequestCurrent({
        capturedContext: contextA,
        currentContext: contextA,
        requestSeq: 2,
        currentSeq: 2,
        expectedRequestId: "plan-1",
        currentRequestId: "plan-2",
      }),
      false,
    );
    // Scoped catalog guard also rejects workspace or contextEpoch changes
    assert.equal(
      shouldApplyScopedCatalogResult({
        requestEpoch: 1,
        currentEpoch: 1,
        requestAgentId: "ag-a",
        currentAgentId: "ag-a",
        requestCwd: "/repo/a",
        currentCwd: "/repo/a",
        requestWorkspaceId: "ws-a",
        currentWorkspaceId: "ws-b",
        requestContextEpoch: 3,
        currentContextEpoch: 3,
      }),
      false,
    );
  });

  it("preserves saved proposal session across re-validation of the same proposal via session map (R3-P1-2)", () => {
    const validated: Extract<ValidateTeamProposalOutput, { ok: true }> = {
      ok: true,
      catalogVersion: "cat-v1",
      choices: SAMPLE_CHOICES,
      team: {
        format: "paseo-team-proposal",
        version: 1,
        requestId: SAMPLE_REQUEST.requestId,
        name: "Round Two",
        members: [
          {
            roleId: "frontend",
            name: "Frontend",
            purpose: "UI",
            modelKey: "m01",
            suggestedConcurrency: 1,
          },
        ],
      },
    };
    const initialAnalysis = analyzeValidatedProposal({
      validated,
      settings: DEFAULT_TEAM_SETTINGS,
      providers: SAMPLE_PROVIDERS,
      suffixLabel: "AI Plan",
    });
    const sessionKey = buildPlannedProposalSessionKey(
      validated.team.requestId,
      computeValidatedProposalDigest(validated.team),
    );
    const sessions: Record<string, PlannedProposalDraftSession> = {};
    const first = getOrReconcilePlannedProposalSession(
      sessions,
      sessionKey,
      initialAnalysis,
    );
    assert.equal(first.fixedPresetId, "round-two");

    const built = buildPlannedTeamPreset({
      analysis: initialAnalysis,
      presetId: first.fixedPresetId,
      presetName: first.presetName,
      selections: first.selections,
      providers: SAMPLE_PROVIDERS,
    });
    assert.equal(built.ok, true);
    if (!built.ok) return;

    sessions[sessionKey] = {
      ...first,
      presetName: "Edited Round Two",
      savedPreset: built.preset,
      appliedDefault: true,
    };

    // Re-validating same proposal after save (settings now includes round-two) MUST NOT allocate round-two-ai-plan
    const postSaveAnalysis = analyzeValidatedProposal({
      validated,
      settings: {
        ...DEFAULT_TEAM_SETTINGS,
        presets: [...DEFAULT_TEAM_SETTINGS.presets, built.preset],
      },
      providers: SAMPLE_PROVIDERS,
      suffixLabel: "AI Plan",
    });
    assert.notEqual(postSaveAnalysis.suggestedPresetId, "round-two");

    const restored = getOrReconcilePlannedProposalSession(
      sessions,
      sessionKey,
      postSaveAnalysis,
    );
    assert.equal(restored.fixedPresetId, "round-two");
    assert.equal(restored.presetName, "Edited Round Two");
    assert.equal(restored.savedPreset?.id, "round-two");
    assert.equal(restored.appliedDefault, true);
  });

  it("protects whitespace-only composer drafts with confirmation and preserves exact raw prefix (R3-P2-1)", () => {
    const whitespaceDraft = " \n ";
    const plan = planComposerInsertion(whitespaceDraft, "PLAN_PROMPT");
    assert.equal(plan.hasExistingDraft, true);
    assert.equal(plan.existingDraftLength, 3);
    assert.equal(plan.mergedPrompt, " \n \n\nPLAN_PROMPT");

    const first = resolveComposerWriteAction({
      requestId: "req-ws",
      agentId: "ag-1",
      promptText: "PLAN_PROMPT",
      currentDraft: whitespaceDraft,
      confirmation: null,
    });
    assert.equal(first.kind, "confirm_required");
    if (first.kind !== "confirm_required") return;
    assert.equal(first.nextConfirmation.draftSnapshot, whitespaceDraft);
    assert.equal(first.existingDraftLength, 3);

    const confirmed = resolveComposerWriteAction({
      requestId: "req-ws",
      agentId: "ag-1",
      promptText: "PLAN_PROMPT",
      currentDraft: whitespaceDraft,
      confirmation: first.nextConfirmation,
    });
    assert.equal(confirmed.kind, "write");
    if (confirmed.kind === "write") {
      assert.equal(confirmed.nextPrompt, " \n \n\nPLAN_PROMPT");
      assert.equal(confirmed.cursorOffset, " \n \n\nPLAN_PROMPT".length);
    }
  });

  it("synchronously invalidates request A when Prepare B starts and handles both response orders without cross-talk or locked buttons (R3-P1-1)", () => {
    const makeCtx = (epoch: number): PlanningContextSnapshot => ({
      contextEpoch: epoch,
      workspaceId: "ws-1",
      agentId: "ag-1",
      cwd: "/repo",
    });

    // 1. Complete Prepare A and start validation + timeline read on A
    let state = createTeamPlannerAsyncState();
    let ctx = makeCtx(state.contextEpoch);
    const prepA = beginTeamPlannerPrepare(state, ctx);
    assert.equal(prepA.started, true);
    assert.ok(prepA.token);
    state = prepA.state;
    assert.equal(state.preparing, true);
    assert.equal(state.activeRequestId, null);

    const settledA = settleTeamPlannerPrepare(state, ctx, prepA.token, "req-A");
    assert.equal(settledA.accepted, true);
    state = settledA.state;
    assert.equal(state.preparing, false);
    assert.equal(state.activeRequestId, "req-A");

    // Start timeline read on A, then manual validation on A (timeline read A becomes superseded, start another timeline test on Order 2)
    const tlA = beginTeamPlannerTimelineRead(state, ctx, "req-A");
    assert.equal(tlA.started, true);
    assert.ok(tlA.token);
    state = tlA.state;
    assert.equal(state.readingTimeline, true);

    const valA = beginTeamPlannerValidation(state, ctx, "req-A", {
      fromTimelineToken: tlA.token,
    });
    assert.equal(valA.started, true);
    assert.ok(valA.token);
    state = valA.state;
    assert.equal(state.validating, true);

    // 2. Start Prepare B while A's validation & timeline read are still pending
    const prepB = beginTeamPlannerPrepare(state, ctx);
    assert.equal(prepB.started, true);
    assert.ok(prepB.token);
    state = prepB.state;

    // Immediately invalidates A and clears stale loading flags synchronously
    assert.equal(state.preparing, true);
    assert.equal(state.activeRequestId, null);
    assert.equal(state.validating, false);
    assert.equal(state.readingTimeline, false);
    assert.equal(state.saving, false);
    assert.equal(state.applyingScope, null);

    // Attempting to validate or save A while B is pending is rejected
    assert.equal(
      isPlanningRequestCurrent({
        capturedContext: ctx,
        currentContext: ctx,
        requestSeq: state.validateEpoch,
        currentSeq: state.validateEpoch,
        expectedRequestId: "req-A",
        currentRequestId: state.activeRequestId,
        isPreparing: state.preparing,
      }),
      false,
    );
    assert.equal(beginTeamPlannerValidation(state, ctx, "req-A").started, false);
    assert.equal(beginTeamPlannerSave(state, ctx, "req-A").started, false);
    assert.equal(isTeamPlannerValidateTokenCurrent(state, ctx, valA.token), false);
    assert.equal(isTeamPlannerTimelineTokenCurrent(state, ctx, tlA.token), false);

    // Order 1: A's delayed validation/timeline responses arrive BEFORE Prepare B settles
    const lateValA = finishTeamPlannerValidation(state, ctx, valA.token);
    assert.equal(lateValA.accepted, false);
    state = lateValA.state;
    const lateTlA = finishTeamPlannerTimelineRead(state, ctx, tlA.token);
    assert.equal(lateTlA.accepted, false);
    state = lateTlA.state;
    assert.equal(state.preparing, true);
    assert.equal(state.activeRequestId, null);

    // Now Prepare B settles
    assert.equal(isTeamPlannerPrepareTokenCurrent(state, ctx, prepB.token), true);
    const settledB = settleTeamPlannerPrepare(state, ctx, prepB.token, "req-B");
    assert.equal(settledB.accepted, true);
    state = settledB.state;
    assert.equal(state.preparing, false);
    assert.equal(state.activeRequestId, "req-B");
    assert.equal(state.validating, false);
    assert.equal(state.readingTimeline, false);

    // A still cannot be validated or saved under B
    assert.equal(beginTeamPlannerValidation(state, ctx, "req-A").started, false);
    assert.equal(beginTeamPlannerSave(state, ctx, "req-A").started, false);
    assert.equal(beginTeamPlannerApply(state, ctx, "req-A", "default").started, false);

    // Order 2: Start Prepare C while B has in-flight timeline/validation/save/apply;
    // Prepare C settles FIRST, then stale B callbacks resolve late -> buttons stay unlocked!
    const tlB = beginTeamPlannerTimelineRead(state, ctx, "req-B");
    assert.equal(tlB.started, true);
    assert.ok(tlB.token);
    state = tlB.state;
    const valB = beginTeamPlannerValidation(state, ctx, "req-B", {
      fromTimelineToken: tlB.token,
    });
    assert.equal(valB.started, true);
    assert.ok(valB.token);
    state = valB.state;
    const saveB = beginTeamPlannerSave(state, ctx, "req-B");
    assert.equal(saveB.started, true);
    assert.ok(saveB.token);
    state = saveB.state;
    const applyB = beginTeamPlannerApply(state, ctx, "req-B", "default");
    assert.equal(applyB.started, true);
    assert.ok(applyB.token);
    state = applyB.state;

    const prepC = beginTeamPlannerPrepare(state, ctx);
    assert.equal(prepC.started, true);
    assert.ok(prepC.token);
    state = prepC.state;
    assert.equal(state.validating, false);
    assert.equal(state.readingTimeline, false);
    assert.equal(state.saving, false);
    assert.equal(state.applyingScope, null);

    // Prepare C finishes BEFORE stale B callbacks resolve
    const settledC = settleTeamPlannerPrepare(state, ctx, prepC.token, "req-C");
    assert.equal(settledC.accepted, true);
    state = settledC.state;
    assert.equal(state.preparing, false);
    assert.equal(state.activeRequestId, "req-C");
    assert.equal(state.validating, false);
    assert.equal(state.readingTimeline, false);

    // User triggers validation on C while stale B callbacks finish late
    const valC = beginTeamPlannerValidation(state, ctx, "req-C");
    assert.equal(valC.started, true);
    assert.ok(valC.token);
    state = valC.state;
    assert.equal(state.validating, true);

    // Stale B callbacks settle late -> MUST NOT accept B or clear C's active loading!
    assert.equal(isTeamPlannerValidateTokenCurrent(state, ctx, valB.token), false);
    assert.equal(isTeamPlannerTimelineTokenCurrent(state, ctx, tlB.token), false);
    assert.equal(isTeamPlannerSaveTokenCurrent(state, ctx, saveB.token), false);
    assert.equal(isTeamPlannerApplyTokenCurrent(state, ctx, applyB.token), false);
    assert.equal(finishTeamPlannerValidation(state, ctx, valB.token).accepted, false);
    assert.equal(finishTeamPlannerTimelineRead(state, ctx, tlB.token).accepted, false);
    assert.equal(finishTeamPlannerSave(state, ctx, saveB.token).accepted, false);
    assert.equal(finishTeamPlannerApply(state, ctx, applyB.token).accepted, false);
    assert.equal(state.validating, true);
    assert.equal(isTeamPlannerValidateTokenCurrent(state, ctx, valC.token), true);

    // C's own validation finishes cleanly
    const finishedC = finishTeamPlannerValidation(state, ctx, valC.token);
    assert.equal(finishedC.accepted, true);
    state = finishedC.state;
    assert.equal(state.validating, false);

    // Context reset invalidates everything
    state = resetTeamPlannerAsyncContext(state);
    ctx = makeCtx(state.contextEpoch);
    assert.equal(state.activeRequestId, null);
    assert.equal(isTeamPlannerPrepareTokenCurrent(state, ctx, prepC.token), false);
  });

  it("drops delayed timeline read response A after manual edit or manual validation of proposal B (P1-3)", () => {
    let state = createTeamPlannerAsyncState();
    const ctx: PlanningContextSnapshot = {
      contextEpoch: state.contextEpoch,
      workspaceId: "ws-1",
      agentId: "ag-1",
      cwd: "/repo",
    };
    const prep = beginTeamPlannerPrepare(state, ctx);
    assert.ok(prep.token);
    state = settleTeamPlannerPrepare(prep.state, ctx, prep.token, "req-1").state;

    let editorJson = "";
    let validatedProposalName: string | null = null;
    let savedProposalName: string | null = null;

    // 1. User triggers "Read from timeline" (remains pending)
    const tlReq = beginTeamPlannerTimelineRead(state, ctx, "req-1");
    assert.equal(tlReq.started, true);
    assert.ok(tlReq.token);
    state = tlReq.state;
    assert.equal(state.readingTimeline, true);

    // 2. Before timeline returns, user manually pastes Proposal B into the editor
    editorJson = '{"name":"Proposal B"}';
    state = invalidateTeamPlannerTimeline(state);
    assert.equal(state.readingTimeline, false);

    // 3. User clicks manual Validate on Proposal B
    const valB = beginTeamPlannerValidation(state, ctx, "req-1");
    assert.equal(valB.started, true);
    assert.ok(valB.token);
    state = valB.state;
    assert.equal(isTeamPlannerValidateTokenCurrent(state, ctx, valB.token), true);
    validatedProposalName = "Proposal B";
    state = finishTeamPlannerValidation(state, ctx, valB.token).state;

    // 4. Delayed timeline read returns Proposal A -> MUST be discarded!
    const delayedTimelineProposal = '{"name":"Proposal A"}';
    if (isTeamPlannerTimelineTokenCurrent(state, ctx, tlReq.token)) {
      editorJson = delayedTimelineProposal;
      validatedProposalName = "Proposal A";
    }
    const staleTlFinish = finishTeamPlannerTimelineRead(state, ctx, tlReq.token);
    assert.equal(staleTlFinish.accepted, false);
    state = staleTlFinish.state;

    // 5. Saving uses Proposal B; editor & validated state were never overwritten by A
    savedProposalName = validatedProposalName;
    assert.equal(editorJson, '{"name":"Proposal B"}');
    assert.equal(validatedProposalName, "Proposal B");
    assert.equal(savedProposalName, "Proposal B");

    // Also verify direct manual Validate (without prior text edit) automatically invalidates in-flight timeline read
    const tlReq2 = beginTeamPlannerTimelineRead(state, ctx, "req-1");
    assert.equal(tlReq2.started, true);
    assert.ok(tlReq2.token);
    state = tlReq2.state;
    assert.equal(isTeamPlannerTimelineTokenCurrent(state, ctx, tlReq2.token), true);

    const manualVal = beginTeamPlannerValidation(state, ctx, "req-1");
    assert.equal(manualVal.started, true);
    state = manualVal.state;
    assert.equal(isTeamPlannerTimelineTokenCurrent(state, ctx, tlReq2.token), false);
    assert.equal(state.readingTimeline, false);
  });

  it("invalidates pending timeline-triggered validation A on manual paste B so late A cannot publish or save, while preserving re-validation of unchanged input (R4-3-P1-1)", () => {
    let state = createTeamPlannerAsyncState();
    const ctx: PlanningContextSnapshot = {
      contextEpoch: state.contextEpoch,
      workspaceId: "ws-1",
      agentId: "ag-1",
      cwd: "/repo",
    };
    const prep = beginTeamPlannerPrepare(state, ctx);
    assert.ok(prep.token);
    state = settleTeamPlannerPrepare(prep.state, ctx, prep.token, SAMPLE_REQUEST.requestId).state;

    const proposalAJson = JSON.stringify({
      format: "paseo-team-proposal",
      version: 1,
      requestId: SAMPLE_REQUEST.requestId,
      name: "Timeline Proposal A",
      members: [
        {
          roleId: "backend",
          name: "Backend",
          purpose: "API",
          modelKey: "m01",
          suggestedConcurrency: 1,
        },
      ],
    });
    const proposalBJson = JSON.stringify({
      format: "paseo-team-proposal",
      version: 1,
      requestId: SAMPLE_REQUEST.requestId,
      name: "Manual Proposal B",
      members: [
        {
          roleId: "frontend",
          name: "Frontend",
          purpose: "UI",
          modelKey: "m01",
          suggestedConcurrency: 1,
        },
      ],
    });

    let pastedJsonRef = "";
    const validatedStateBox: {
      current: {
        readonly validated: Extract<ValidateTeamProposalOutput, { ok: true }>;
        readonly requestId: string;
        readonly sourceJson: string;
      } | null;
    } = { current: null };
    const savedNames: string[] = [];
    const trySaveCurrentValidated = () => {
      const current = validatedStateBox.current;
      if (current && current.sourceJson === pastedJsonRef) {
        savedNames.push(current.validated.team.name);
      }
    };

    // 1. Timeline read returns Proposal A and starts automatic validation (stays pending)
    const tlRead = beginTeamPlannerTimelineRead(state, ctx, SAMPLE_REQUEST.requestId);
    assert.equal(tlRead.started, true);
    assert.ok(tlRead.token);
    state = tlRead.state;
    pastedJsonRef = proposalAJson;

    const valA = beginTeamPlannerValidation(state, ctx, SAMPLE_REQUEST.requestId, {
      fromTimelineToken: tlRead.token,
    });
    assert.equal(valA.started, true);
    assert.ok(valA.token);
    state = valA.state;
    assert.equal(state.validating, true);

    // 2. While A's validation is still pending, user manually pastes Proposal B
    pastedJsonRef = proposalBJson;
    state = invalidateTeamPlannerInputEdit(state);
    validatedStateBox.current =
      validatedStateBox.current &&
      validatedStateBox.current.sourceJson === proposalBJson
        ? validatedStateBox.current
        : null;

    // Validate button is immediately re-enabled and A's preview is empty
    assert.equal(state.readingTimeline, false);
    assert.equal(state.validating, false);
    assert.equal(validatedStateBox.current, null);
    assert.equal(isTeamPlannerTimelineTokenCurrent(state, ctx, tlRead.token), false);
    assert.equal(isTeamPlannerValidateTokenCurrent(state, ctx, valA.token), false);

    // 3. Delayed Proposal A validation response settles -> MUST NOT publish preview or allow saving A!
    const lateOutputA: Extract<ValidateTeamProposalOutput, { ok: true }> = {
      ok: true,
      catalogVersion: "cat-v1",
      choices: SAMPLE_CHOICES,
      team: JSON.parse(proposalAJson),
    };
    if (
      isTeamPlannerValidateTokenCurrent(state, ctx, valA.token) &&
      pastedJsonRef === proposalAJson
    ) {
      validatedStateBox.current = {
        validated: lateOutputA,
        requestId: SAMPLE_REQUEST.requestId,
        sourceJson: proposalAJson,
      };
    }
    const finishA = finishTeamPlannerValidation(state, ctx, valA.token);
    assert.equal(finishA.accepted, false);
    state = finishA.state;
    assert.equal(validatedStateBox.current, null);

    // Attempting to save cannot submit A
    trySaveCurrentValidated();
    assert.equal(savedNames.length, 0);

    // 4. User validates Proposal B -> succeeds, publishes B, and saves ONLY B
    const valB = beginTeamPlannerValidation(state, ctx, SAMPLE_REQUEST.requestId);
    assert.equal(valB.started, true);
    assert.ok(valB.token);
    state = valB.state;
    const outputB: Extract<ValidateTeamProposalOutput, { ok: true }> = {
      ok: true,
      catalogVersion: "cat-v1",
      choices: SAMPLE_CHOICES,
      team: JSON.parse(proposalBJson),
    };
    assert.equal(isTeamPlannerValidateTokenCurrent(state, ctx, valB.token), true);
    assert.equal(pastedJsonRef, proposalBJson);
    validatedStateBox.current = {
      validated: outputB,
      requestId: SAMPLE_REQUEST.requestId,
      sourceJson: proposalBJson,
    };
    state = finishTeamPlannerValidation(state, ctx, valB.token).state;
    assert.equal(state.validating, false);

    const validatedB = validatedStateBox.current;
    assert.ok(validatedB);
    const analysisB = analyzeValidatedProposal({
      validated: validatedB.validated,
      settings: DEFAULT_TEAM_SETTINGS,
      providers: SAMPLE_PROVIDERS,
      suffixLabel: "AI Plan",
    });
    const sessionKeyB = buildPlannedProposalSessionKey(
      validatedB.requestId,
      computeValidatedProposalDigest(validatedB.validated.team),
    );
    const sessions: Record<string, PlannedProposalDraftSession> = {};
    const draftB = getOrReconcilePlannedProposalSession(
      sessions,
      sessionKeyB,
      analysisB,
    );
    const builtB = buildPlannedTeamPreset({
      analysis: analysisB,
      presetId: draftB.fixedPresetId,
      presetName: draftB.presetName,
      selections: draftB.selections,
      providers: SAMPLE_PROVIDERS,
    });
    assert.equal(builtB.ok, true);
    if (builtB.ok && validatedB.sourceJson === pastedJsonRef) {
      savedNames.push(builtB.preset.name);
      sessions[sessionKeyB] = { ...draftB, savedPreset: builtB.preset };
    }
    assert.deepEqual(savedNames, ["Manual Proposal B"]);

    // 5. Re-validating the same unchanged input B preserves fixedPresetId and saved state (R2-3-P1-2)
    const revalB = beginTeamPlannerValidation(state, ctx, SAMPLE_REQUEST.requestId);
    assert.equal(revalB.started, true);
    assert.ok(revalB.token);
    state = finishTeamPlannerValidation(revalB.state, ctx, revalB.token).state;
    const restoredB = getOrReconcilePlannedProposalSession(
      sessions,
      sessionKeyB,
      analysisB,
    );
    assert.equal(restoredB.fixedPresetId, draftB.fixedPresetId);
    assert.equal(restoredB.savedPreset?.name, "Manual Proposal B");
  });
});
