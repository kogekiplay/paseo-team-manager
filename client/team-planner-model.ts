import { hasConcreteProviderModel, isHighCostModelId } from "../shared/catalog-defaults.ts";
import type { ProviderCatalogEntry, ProviderCatalogOutput } from "../shared/contracts.ts";
import { resolveFreefallRoleTier } from "../shared/freefall-qa.ts";
import {
  AUTO_PROVIDER,
  MAX_MEMBER_CONCURRENCY,
  TeamPresetSchema,
  createDefault3dModelingPreset,
  createDefaultPresets,
  type TeamMember,
  type TeamPreset,
  type TeamSettingsValues,
} from "../shared/settings.ts";
import {
  MAX_TEAM_PROPOSAL_BYTES,
  SuggestedTeamSchema,
  type PlanningModelChoice,
  type SuggestedTeam,
  type TeamPlanningRequest,
  type ValidateTeamProposalOutput,
} from "../shared/team-planning.ts";
import {
  isCatalogModelSelectable,
  resolveSafeImportPresetIdentity,
  sha256Hex,
  type WorkspaceSnapshotLike,
} from "./project-team-model.ts";
import { generateUniqueId, slugifyIdentifier } from "./team-state.ts";

export interface AgentSnapshotLike {
  readonly id: string;
  readonly workspaceId: string;
  readonly title?: string | null;
  readonly cwd?: string | null;
  readonly status: string;
  readonly provider: string;
  readonly model?: string | null;
  readonly background?: boolean | null;
  readonly parentAgentId?: string | null;
  readonly updatedAt: string;
}

export interface EligiblePlanningWorkspace {
  workspaceId: string;
  label: string;
}

export interface EligiblePlanningAgent {
  agentId: string;
  workspaceId: string;
  title: string;
  cwd: string | null;
  status: string;
  provider: string;
  model: string | null;
}

export interface ComposerDraftConfirmation {
  readonly requestId: string;
  readonly agentId: string;
  readonly draftSnapshot: string;
}

export interface ComposerInsertionPlan {
  hasExistingDraft: boolean;
  existingDraftLength: number;
  textToInsert: string;
  mergedPrompt: string;
}

export type ComposerWriteResolution =
  | {
      readonly kind: "confirm_required";
      readonly nextConfirmation: ComposerDraftConfirmation;
      readonly existingDraftLength: number;
    }
  | {
      readonly kind: "write";
      readonly nextPrompt: string;
      readonly cursorOffset: number;
    };

export interface PlannedProposalDraftSession {
  readonly sessionKey: string;
  readonly fixedPresetId: string;
  readonly presetName: string;
  readonly nameCollided: boolean;
  readonly selections: Record<string, PlannedMemberSelection>;
  readonly savedPreset: TeamPreset | null;
  readonly appliedDefault: boolean;
  readonly appliedWorkspace: boolean;
}

export type TimelineProposalExtractionResult =
  | { status: "found"; json: string; entryId: string | null }
  | { status: "ambiguous"; candidateCount: number }
  | { status: "not_found" };

export interface ValidatedPlannedMemberView {
  roleId: string;
  name: string;
  purpose: string;
  modelKey: string;
  provider: string;
  model: string;
  suggestedConcurrency: number;
  isHighCost: boolean;
  isModelAvailableNow: boolean;
  qaRisk: boolean;
  qaTier: "operator" | "observer" | null;
  localTemplateName: string | null;
  localResponsibilities: string;
  localRolePrompt: string;
}

export interface ValidatedProposalAnalysis {
  catalogVersion: string;
  team: SuggestedTeam;
  suggestedPresetName: string;
  suggestedPresetId: string;
  nameCollided: boolean;
  members: ValidatedPlannedMemberView[];
  hasDesktopQaRisk: boolean;
  hasHighCostWarning: boolean;
  hasUnavailableModelWarning: boolean;
}

export interface PlannedMemberSelection {
  roleId: string;
  included: boolean;
  maxConcurrency: number;
  provider: string;
  model: string;
}

const textEncoder = new TextEncoder();

export function createPlanningRequestId(nowMs = Date.now(), randomHex?: string): string {
  const entropy = randomHex
    ?? (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(16).slice(2, 14).padEnd(12, "0"));
  return `plan-${nowMs.toString(36)}-${entropy}`;
}

export function isEligiblePlanningWorkspace(
  workspace: WorkspaceSnapshotLike | null | undefined,
): boolean {
  if (!workspace || workspace.background || workspace.archivingAt) return false;
  return Boolean(workspace.id?.trim());
}

export function toPlanningWorkspaceOption(
  workspace: WorkspaceSnapshotLike | null | undefined,
): EligiblePlanningWorkspace | null {
  if (!isEligiblePlanningWorkspace(workspace) || !workspace) return null;
  const workspaceId = workspace.id.trim();
  const projectName = workspace.projectDisplayName?.trim() || "";
  const workspaceTitle = workspace.title?.trim() || workspace.name?.trim() || workspaceId;
  const label = projectName && projectName !== workspaceTitle
    ? `${projectName} · ${workspaceTitle}`
    : workspaceTitle;
  return { workspaceId, label };
}

export function comparePlanningWorkspaces(
  left: WorkspaceSnapshotLike,
  right: WorkspaceSnapshotLike,
): number {
  const leftLabel = toPlanningWorkspaceOption(left)?.label ?? left.id;
  const rightLabel = toPlanningWorkspaceOption(right)?.label ?? right.id;
  return leftLabel.localeCompare(rightLabel);
}

export function selectEligiblePlanningWorkspaces(
  workspaces: readonly WorkspaceSnapshotLike[],
): EligiblePlanningWorkspace[] {
  const result: EligiblePlanningWorkspace[] = [];
  const seen = new Set<string>();
  for (const workspace of workspaces) {
    const option = toPlanningWorkspaceOption(workspace);
    if (!option || seen.has(option.workspaceId)) continue;
    seen.add(option.workspaceId);
    result.push(option);
  }
  return result;
}

export function isEligiblePlanningAgent(
  agent: AgentSnapshotLike | null | undefined,
  workspaceId: string,
): boolean {
  const trimmedWorkspaceId = workspaceId.trim();
  if (!trimmedWorkspaceId || !agent) return false;
  return (
    !agent.background &&
    agent.status !== "closed" &&
    agent.workspaceId === trimmedWorkspaceId &&
    !agent.parentAgentId
  );
}

export function comparePlanningAgents(
  left: AgentSnapshotLike,
  right: AgentSnapshotLike,
): number {
  return right.updatedAt.localeCompare(left.updatedAt);
}

export function toPlanningAgentOption(
  agent: AgentSnapshotLike | null | undefined,
): EligiblePlanningAgent | null {
  if (!agent || !agent.id?.trim()) return null;
  return {
    agentId: agent.id,
    workspaceId: agent.workspaceId,
    title: agent.title?.trim() || agent.id,
    cwd: agent.cwd?.trim() || null,
    status: agent.status,
    provider: agent.provider,
    model: agent.model ?? null,
  };
}

export function resolvePlanningCatalogCwd(
  agent: Pick<AgentSnapshotLike, "cwd"> | null | undefined,
): string | undefined {
  const cwd = agent?.cwd?.trim();
  return cwd ? cwd : undefined;
}

export interface PlanningContextSnapshot {
  readonly contextEpoch: number;
  readonly workspaceId: string;
  readonly agentId: string;
  readonly cwd: string | undefined;
}

export function isPlanningContextCurrent(
  captured: PlanningContextSnapshot,
  current: PlanningContextSnapshot,
): boolean {
  return (
    captured.contextEpoch === current.contextEpoch &&
    captured.workspaceId === current.workspaceId &&
    captured.agentId === current.agentId &&
    captured.cwd === current.cwd
  );
}

export function isPlanningRequestCurrent(params: {
  capturedContext: PlanningContextSnapshot;
  currentContext: PlanningContextSnapshot;
  requestSeq: number;
  currentSeq: number;
  expectedRequestId?: string | null;
  currentRequestId?: string | null;
  isPreparing?: boolean;
}): boolean {
  if (params.isPreparing) {
    return false;
  }
  if (!isPlanningContextCurrent(params.capturedContext, params.currentContext)) {
    return false;
  }
  if (params.requestSeq !== params.currentSeq) {
    return false;
  }
  if (
    params.expectedRequestId !== undefined &&
    params.expectedRequestId !== params.currentRequestId
  ) {
    return false;
  }
  return true;
}

export type TeamPlannerApplyScope = "default" | "workspace";

export interface TeamPlannerAsyncState {
  readonly contextEpoch: number;
  readonly prepareEpoch: number;
  readonly timelineEpoch: number;
  readonly validateEpoch: number;
  readonly saveEpoch: number;
  readonly applyEpoch: number;
  readonly preparing: boolean;
  readonly readingTimeline: boolean;
  readonly validating: boolean;
  readonly saving: boolean;
  readonly applyingScope: TeamPlannerApplyScope | null;
  readonly activeRequestId: string | null;
}

export interface TeamPlannerPrepareToken {
  readonly context: PlanningContextSnapshot;
  readonly prepareEpoch: number;
}

export interface TeamPlannerTimelineToken {
  readonly context: PlanningContextSnapshot;
  readonly timelineEpoch: number;
  readonly requestId: string;
}

export interface TeamPlannerValidateToken {
  readonly context: PlanningContextSnapshot;
  readonly validateEpoch: number;
  readonly requestId: string;
}

export interface TeamPlannerMutationToken {
  readonly context: PlanningContextSnapshot;
  readonly mutationEpoch: number;
  readonly requestId: string;
}

export function createTeamPlannerAsyncState(): TeamPlannerAsyncState {
  return {
    contextEpoch: 0,
    prepareEpoch: 0,
    timelineEpoch: 0,
    validateEpoch: 0,
    saveEpoch: 0,
    applyEpoch: 0,
    preparing: false,
    readingTimeline: false,
    validating: false,
    saving: false,
    applyingScope: null,
    activeRequestId: null,
  };
}

export function resetTeamPlannerAsyncContext(
  state: TeamPlannerAsyncState,
): TeamPlannerAsyncState {
  return {
    contextEpoch: state.contextEpoch + 1,
    prepareEpoch: state.prepareEpoch + 1,
    timelineEpoch: state.timelineEpoch + 1,
    validateEpoch: state.validateEpoch + 1,
    saveEpoch: state.saveEpoch + 1,
    applyEpoch: state.applyEpoch + 1,
    preparing: false,
    readingTimeline: false,
    validating: false,
    saving: false,
    applyingScope: null,
    activeRequestId: null,
  };
}

export function beginTeamPlannerPrepare(
  state: TeamPlannerAsyncState,
  context: PlanningContextSnapshot,
): {
  readonly started: boolean;
  readonly state: TeamPlannerAsyncState;
  readonly token: TeamPlannerPrepareToken | null;
} {
  if (state.preparing) {
    return { started: false, state, token: null };
  }
  const prepareEpoch = state.prepareEpoch + 1;
  // R3-P1-1: Starting Prepare B synchronously invalidates A's prepared/validated/pending
  // state and bumps every downstream epoch so stale A operations cannot land or lock buttons.
  const nextState: TeamPlannerAsyncState = {
    contextEpoch: state.contextEpoch,
    prepareEpoch,
    timelineEpoch: state.timelineEpoch + 1,
    validateEpoch: state.validateEpoch + 1,
    saveEpoch: state.saveEpoch + 1,
    applyEpoch: state.applyEpoch + 1,
    preparing: true,
    readingTimeline: false,
    validating: false,
    saving: false,
    applyingScope: null,
    activeRequestId: null,
  };
  return {
    started: true,
    state: nextState,
    token: { context, prepareEpoch },
  };
}

export function isTeamPlannerPrepareTokenCurrent(
  state: TeamPlannerAsyncState,
  currentContext: PlanningContextSnapshot,
  token: TeamPlannerPrepareToken,
): boolean {
  return (
    isPlanningContextCurrent(token.context, currentContext) &&
    state.prepareEpoch === token.prepareEpoch
  );
}

export function settleTeamPlannerPrepare(
  state: TeamPlannerAsyncState,
  currentContext: PlanningContextSnapshot,
  token: TeamPlannerPrepareToken,
  nextRequestId: string | null,
): {
  readonly accepted: boolean;
  readonly state: TeamPlannerAsyncState;
} {
  if (!isTeamPlannerPrepareTokenCurrent(state, currentContext, token)) {
    return { accepted: false, state };
  }
  return {
    accepted: true,
    state: {
      contextEpoch: state.contextEpoch,
      prepareEpoch: state.prepareEpoch,
      timelineEpoch: state.timelineEpoch + 1,
      validateEpoch: state.validateEpoch + 1,
      saveEpoch: state.saveEpoch + 1,
      applyEpoch: state.applyEpoch + 1,
      preparing: false,
      readingTimeline: false,
      validating: false,
      saving: false,
      applyingScope: null,
      activeRequestId: nextRequestId,
    },
  };
}

export function invalidateTeamPlannerTimeline(
  state: TeamPlannerAsyncState,
): TeamPlannerAsyncState {
  return {
    ...state,
    timelineEpoch: state.timelineEpoch + 1,
    readingTimeline: false,
  };
}

export function invalidateTeamPlannerInputEdit(
  state: TeamPlannerAsyncState,
): TeamPlannerAsyncState {
  return {
    ...state,
    timelineEpoch: state.timelineEpoch + 1,
    validateEpoch: state.validateEpoch + 1,
    readingTimeline: false,
    validating: false,
  };
}

export function beginTeamPlannerTimelineRead(
  state: TeamPlannerAsyncState,
  context: PlanningContextSnapshot,
  expectedRequestId: string | null,
): {
  readonly started: boolean;
  readonly state: TeamPlannerAsyncState;
  readonly token: TeamPlannerTimelineToken | null;
} {
  if (
    state.preparing ||
    state.readingTimeline ||
    state.validating ||
    !expectedRequestId ||
    state.activeRequestId !== expectedRequestId
  ) {
    return { started: false, state, token: null };
  }
  const timelineEpoch = state.timelineEpoch + 1;
  return {
    started: true,
    state: {
      ...state,
      timelineEpoch,
      readingTimeline: true,
    },
    token: {
      context,
      timelineEpoch,
      requestId: expectedRequestId,
    },
  };
}

export function isTeamPlannerTimelineTokenCurrent(
  state: TeamPlannerAsyncState,
  currentContext: PlanningContextSnapshot,
  token: TeamPlannerTimelineToken,
): boolean {
  return (
    !state.preparing &&
    isPlanningContextCurrent(token.context, currentContext) &&
    state.timelineEpoch === token.timelineEpoch &&
    state.activeRequestId === token.requestId
  );
}

export function finishTeamPlannerTimelineRead(
  state: TeamPlannerAsyncState,
  currentContext: PlanningContextSnapshot,
  token: TeamPlannerTimelineToken,
): {
  readonly accepted: boolean;
  readonly state: TeamPlannerAsyncState;
} {
  if (!isTeamPlannerTimelineTokenCurrent(state, currentContext, token)) {
    return { accepted: false, state };
  }
  return {
    accepted: true,
    state: {
      ...state,
      readingTimeline: false,
    },
  };
}

export function beginTeamPlannerValidation(
  state: TeamPlannerAsyncState,
  context: PlanningContextSnapshot,
  expectedRequestId: string | null,
  options?: { readonly fromTimelineToken?: TeamPlannerTimelineToken },
): {
  readonly started: boolean;
  readonly state: TeamPlannerAsyncState;
  readonly token: TeamPlannerValidateToken | null;
} {
  if (
    state.preparing ||
    state.validating ||
    !expectedRequestId ||
    state.activeRequestId !== expectedRequestId
  ) {
    return { started: false, state, token: null };
  }
  if (options?.fromTimelineToken) {
    if (
      !isTeamPlannerTimelineTokenCurrent(
        state,
        context,
        options.fromTimelineToken,
      )
    ) {
      return { started: false, state, token: null };
    }
  }
  const baseState = options?.fromTimelineToken
    ? state
    : invalidateTeamPlannerTimeline(state);
  const validateEpoch = baseState.validateEpoch + 1;
  return {
    started: true,
    state: {
      ...baseState,
      validateEpoch,
      validating: true,
    },
    token: {
      context,
      validateEpoch,
      requestId: expectedRequestId,
    },
  };
}

export function isTeamPlannerValidateTokenCurrent(
  state: TeamPlannerAsyncState,
  currentContext: PlanningContextSnapshot,
  token: TeamPlannerValidateToken,
): boolean {
  return (
    !state.preparing &&
    isPlanningContextCurrent(token.context, currentContext) &&
    state.validateEpoch === token.validateEpoch &&
    state.activeRequestId === token.requestId
  );
}

export function finishTeamPlannerValidation(
  state: TeamPlannerAsyncState,
  currentContext: PlanningContextSnapshot,
  token: TeamPlannerValidateToken,
): {
  readonly accepted: boolean;
  readonly state: TeamPlannerAsyncState;
} {
  if (!isTeamPlannerValidateTokenCurrent(state, currentContext, token)) {
    return { accepted: false, state };
  }
  return {
    accepted: true,
    state: {
      ...state,
      validating: false,
    },
  };
}

export function beginTeamPlannerSave(
  state: TeamPlannerAsyncState,
  context: PlanningContextSnapshot,
  expectedRequestId: string | null,
): {
  readonly started: boolean;
  readonly state: TeamPlannerAsyncState;
  readonly token: TeamPlannerMutationToken | null;
} {
  if (
    state.preparing ||
    state.saving ||
    !expectedRequestId ||
    state.activeRequestId !== expectedRequestId
  ) {
    return { started: false, state, token: null };
  }
  const mutationEpoch = state.saveEpoch + 1;
  return {
    started: true,
    state: {
      ...state,
      saveEpoch: mutationEpoch,
      saving: true,
    },
    token: {
      context,
      mutationEpoch,
      requestId: expectedRequestId,
    },
  };
}

export function isTeamPlannerSaveTokenCurrent(
  state: TeamPlannerAsyncState,
  currentContext: PlanningContextSnapshot,
  token: TeamPlannerMutationToken,
): boolean {
  return (
    !state.preparing &&
    isPlanningContextCurrent(token.context, currentContext) &&
    state.saveEpoch === token.mutationEpoch &&
    state.activeRequestId === token.requestId
  );
}

export function finishTeamPlannerSave(
  state: TeamPlannerAsyncState,
  currentContext: PlanningContextSnapshot,
  token: TeamPlannerMutationToken,
): {
  readonly accepted: boolean;
  readonly state: TeamPlannerAsyncState;
} {
  if (!isTeamPlannerSaveTokenCurrent(state, currentContext, token)) {
    return { accepted: false, state };
  }
  return {
    accepted: true,
    state: {
      ...state,
      saving: false,
    },
  };
}

export function beginTeamPlannerApply(
  state: TeamPlannerAsyncState,
  context: PlanningContextSnapshot,
  expectedRequestId: string | null,
  scope: TeamPlannerApplyScope,
): {
  readonly started: boolean;
  readonly state: TeamPlannerAsyncState;
  readonly token: TeamPlannerMutationToken | null;
} {
  if (
    state.preparing ||
    state.applyingScope !== null ||
    !expectedRequestId ||
    state.activeRequestId !== expectedRequestId
  ) {
    return { started: false, state, token: null };
  }
  const mutationEpoch = state.applyEpoch + 1;
  return {
    started: true,
    state: {
      ...state,
      applyEpoch: mutationEpoch,
      applyingScope: scope,
    },
    token: {
      context,
      mutationEpoch,
      requestId: expectedRequestId,
    },
  };
}

export function isTeamPlannerApplyTokenCurrent(
  state: TeamPlannerAsyncState,
  currentContext: PlanningContextSnapshot,
  token: TeamPlannerMutationToken,
): boolean {
  return (
    !state.preparing &&
    isPlanningContextCurrent(token.context, currentContext) &&
    state.applyEpoch === token.mutationEpoch &&
    state.activeRequestId === token.requestId
  );
}

export function finishTeamPlannerApply(
  state: TeamPlannerAsyncState,
  currentContext: PlanningContextSnapshot,
  token: TeamPlannerMutationToken,
): {
  readonly accepted: boolean;
  readonly state: TeamPlannerAsyncState;
} {
  if (!isTeamPlannerApplyTokenCurrent(state, currentContext, token)) {
    return { accepted: false, state };
  }
  return {
    accepted: true,
    state: {
      ...state,
      applyingScope: null,
    },
  };
}

export function shouldApplyScopedCatalogResult(params: {
  requestEpoch: number;
  currentEpoch: number;
  requestAgentId: string;
  currentAgentId: string;
  requestCwd: string | undefined;
  currentCwd: string | undefined;
  requestWorkspaceId?: string;
  currentWorkspaceId?: string;
  requestContextEpoch?: number;
  currentContextEpoch?: number;
}): boolean {
  if (
    params.requestWorkspaceId !== undefined &&
    params.requestWorkspaceId !== params.currentWorkspaceId
  ) {
    return false;
  }
  if (
    params.requestContextEpoch !== undefined &&
    params.requestContextEpoch !== params.currentContextEpoch
  ) {
    return false;
  }
  return (
    params.requestEpoch === params.currentEpoch &&
    params.requestAgentId === params.currentAgentId &&
    params.requestCwd === params.currentCwd
  );
}

export function selectEligiblePlanningAgents(
  agents: readonly AgentSnapshotLike[],
  workspaceId: string,
): EligiblePlanningAgent[] {
  return agents
    .filter((agent) => isEligiblePlanningAgent(agent, workspaceId))
    .sort(comparePlanningAgents)
    .map((agent) => toPlanningAgentOption(agent))
    .filter((item): item is EligiblePlanningAgent => item !== null);
}

export function countSelectableCatalogModels(catalog: ProviderCatalogOutput | null | undefined): {
  fresh: boolean;
  catalogVersion: string;
  selectableCount: number;
  readyProviderCount: number;
} {
  if (!catalog) {
    return { fresh: false, catalogVersion: "", selectableCount: 0, readyProviderCount: 0 };
  }
  const fresh = catalog.catalogFresh === true;
  const catalogVersion = catalog.catalogVersion?.trim() || catalog.fetchedAt || "";
  let selectableCount = 0;
  let readyProviderCount = 0;
  for (const provider of catalog.providers) {
    if (!provider.enabled || provider.status !== "ready") continue;
    readyProviderCount += 1;
    for (const model of provider.models) {
      if (model.isSelectable === false) continue;
      if (hasConcreteProviderModel({ provider: provider.provider, model: model.id })) {
        selectableCount += 1;
      }
    }
  }
  return { fresh, catalogVersion, selectableCount, readyProviderCount };
}

// Controlled prompt: includes ONLY explicit user goal + server-issued requestId & modelKey whitelist.
// Never concatenates repo files, AGENTS.md, README, or environment variables (§14.5).
export function buildTeamPlanningPrompt(
  request: TeamPlanningRequest,
  choices: readonly PlanningModelChoice[],
): string {
  const modelLines = choices.map((choice) => `- "${choice.key}": ${choice.provider}/${choice.model}`);
  const sampleKey = choices[0]?.key ?? "m01";
  const schemaExample = JSON.stringify(
    {
      format: "paseo-team-proposal",
      version: 1,
      requestId: request.requestId,
      name: "Suggested Team Name",
      members: [
        {
          roleId: "backend",
          name: "Backend Engineer",
          purpose: "Own APIs, schemas, and data layer",
          modelKey: sampleKey,
          suggestedConcurrency: 1,
        },
      ],
    },
    null,
    2,
  );

  return [
    "Design a Paseo agent team proposal for the goal below.",
    "Do NOT execute tools, modify files, or read external secrets. Reply ONLY with a single JSON code block matching the strict schema.",
    "",
    `Goal: ${request.goal.trim()}`,
    "",
    "Constraints:",
    `- format must be "paseo-team-proposal", version must be 1`,
    `- requestId must be "${request.requestId}"`,
    `- members: 1 to ${request.maxMembers} unique roleId items (ASCII letters/digits/hyphen/underscore, max 48 chars)`,
    "- suggestedConcurrency: integer 1 to 8",
    "- purpose: concise role summary (max 300 chars)",
    "- modelKey MUST be chosen strictly from the allowed list below (never invent providers, models, prompts, or permissions)",
    "- Do NOT include unknown keys (no systemPrompt, commanderRules, rolePrompt, permissions, or commands)",
    "",
    "Allowed modelKey choices:",
    ...modelLines,
    "",
    "Required JSON format:",
    "```json",
    schemaExample,
    "```",
  ].join("\n");
}

export function planComposerInsertion(existingPrompt: string, promptText: string): ComposerInsertionPlan {
  // R3-P2-1: Preserve whitespace-only drafts (e.g. " \n ") by checking raw length > 0 instead of trim().
  const hasExistingDraft = existingPrompt.length > 0;
  const separator = !hasExistingDraft
    ? ""
    : existingPrompt.endsWith("\n\n")
      ? ""
      : existingPrompt.endsWith("\n")
        ? "\n"
        : "\n\n";
  const textToInsert = `${separator}${promptText}`;
  const mergedPrompt = hasExistingDraft ? `${existingPrompt}${textToInsert}` : promptText;
  return {
    hasExistingDraft,
    existingDraftLength: existingPrompt.length,
    textToInsert,
    mergedPrompt,
  };
}

export function isComposerDraftConfirmationValid(
  confirmation: ComposerDraftConfirmation | null,
  current: {
    requestId: string;
    agentId: string;
    currentDraft: string;
  },
): boolean {
  return (
    confirmation !== null &&
    confirmation.requestId === current.requestId &&
    confirmation.agentId === current.agentId &&
    confirmation.draftSnapshot === current.currentDraft
  );
}

export function resolveComposerWriteAction(params: {
  requestId: string;
  agentId: string;
  promptText: string;
  currentDraft: string;
  confirmation: ComposerDraftConfirmation | null;
}): ComposerWriteResolution {
  const plan = planComposerInsertion(params.currentDraft, params.promptText);
  if (
    plan.hasExistingDraft &&
    !isComposerDraftConfirmationValid(params.confirmation, {
      requestId: params.requestId,
      agentId: params.agentId,
      currentDraft: params.currentDraft,
    })
  ) {
    return {
      kind: "confirm_required",
      nextConfirmation: {
        requestId: params.requestId,
        agentId: params.agentId,
        draftSnapshot: params.currentDraft,
      },
      existingDraftLength: plan.existingDraftLength,
    };
  }
  return {
    kind: "write",
    nextPrompt: plan.mergedPrompt,
    cursorOffset: plan.mergedPrompt.length,
  };
}

export function computeValidatedProposalDigest(team: SuggestedTeam): string {
  return sha256Hex(JSON.stringify(team));
}

export function buildPlannedProposalSessionKey(
  requestId: string,
  proposalDigest: string,
): string {
  return `${requestId.trim()}:${proposalDigest.trim()}`;
}

export function reconcilePlannedProposalSession(
  current: PlannedProposalDraftSession | null,
  sessionKey: string,
  analysis: ValidatedProposalAnalysis,
): PlannedProposalDraftSession {
  if (current !== null && current.sessionKey === sessionKey) {
    return current;
  }
  return {
    sessionKey,
    fixedPresetId: analysis.suggestedPresetId,
    presetName: analysis.suggestedPresetName,
    nameCollided: analysis.nameCollided,
    selections: createInitialPlannedSelections(analysis),
    savedPreset: null,
    appliedDefault: false,
    appliedWorkspace: false,
  };
}

export function getOrReconcilePlannedProposalSession(
  sessions: Readonly<Record<string, PlannedProposalDraftSession>>,
  sessionKey: string,
  analysis: ValidatedProposalAnalysis,
): PlannedProposalDraftSession {
  return reconcilePlannedProposalSession(
    sessions[sessionKey] ?? null,
    sessionKey,
    analysis,
  );
}

function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          results.push(text.slice(start, index + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

export function extractJsonCandidateFromPastedText(rawInput: string): {
  ok: true;
  json: string;
} | {
  ok: false;
  error: "EMPTY_INPUT" | "PROPOSAL_TOO_LARGE" | "INVALID_JSON";
} {
  const trimmed = rawInput.trim();
  if (!trimmed) return { ok: false, error: "EMPTY_INPUT" };

  let candidate = trimmed;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]?.trim()) {
    candidate = fenced[1].trim();
  }

  if (textEncoder.encode(candidate).length > MAX_TEAM_PROPOSAL_BYTES) {
    return { ok: false, error: "PROPOSAL_TOO_LARGE" };
  }

  try {
    JSON.parse(candidate);
    return { ok: true, json: candidate };
  } catch {
    const objects = extractBalancedJsonObjects(trimmed);
    if (objects.length === 1) {
      if (textEncoder.encode(objects[0]).length > MAX_TEAM_PROPOSAL_BYTES) {
        return { ok: false, error: "PROPOSAL_TOO_LARGE" };
      }
      try {
        JSON.parse(objects[0]);
        return { ok: true, json: objects[0] };
      } catch {
        return { ok: false, error: "INVALID_JSON" };
      }
    }
    return { ok: false, error: "INVALID_JSON" };
  }
}

export interface TimelineEntryLike {
  id?: string;
  item?: {
    type?: string;
    text?: unknown;
  };
}

// Reads ONLY assistant_message items from projected timeline; ignores reasoning/tool calls (§14.3).
export function extractTeamProposalFromTimeline(
  entries: readonly TimelineEntryLike[],
  requestId: string,
): TimelineProposalExtractionResult {
  const expectedRequestId = requestId.trim();
  if (!expectedRequestId) return { status: "not_found" };

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry?.item || entry.item.type !== "assistant_message") continue;
    const text = typeof entry.item.text === "string" ? entry.item.text : "";
    if (!text.includes(expectedRequestId)) continue;

    const candidates = extractBalancedJsonObjects(text);
    const matched: string[] = [];
    const seenCanonical = new Set<string>();

    for (const candidate of candidates) {
      if (textEncoder.encode(candidate).length > MAX_TEAM_PROPOSAL_BYTES) continue;
      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(candidate);
      } catch {
        continue;
      }
      const parsed = SuggestedTeamSchema.safeParse(parsedRaw);
      if (!parsed.success || parsed.data.requestId !== expectedRequestId) continue;
      const canonical = JSON.stringify(parsed.data);
      if (!seenCanonical.has(canonical)) {
        seenCanonical.add(canonical);
        matched.push(candidate);
      }
    }

    if (matched.length === 1) {
      return { status: "found", json: matched[0], entryId: entry.id ?? null };
    }
    if (matched.length > 1) {
      return { status: "ambiguous", candidateCount: matched.length };
    }
  }

  return { status: "not_found" };
}

function buildBuiltinRoleTemplateMap(): Map<string, TeamMember> {
  const map = new Map<string, TeamMember>();
  const defaults = [...createDefaultPresets(), createDefault3dModelingPreset()];
  for (const preset of defaults) {
    for (const member of preset.members) {
      const key = member.roleId.toLowerCase();
      if (!map.has(key)) map.set(key, member);
    }
  }
  return map;
}

export function analyzeValidatedProposal(params: {
  validated: Extract<ValidateTeamProposalOutput, { ok: true }>;
  settings: Pick<TeamSettingsValues, "presets" | "defaultPresetId" | "workspaceOverrides">;
  providers: readonly ProviderCatalogEntry[];
  suffixLabel?: string;
}): ValidatedProposalAnalysis {
  const { validated, settings, providers, suffixLabel } = params;
  const builtinRoles = buildBuiltinRoleTemplateMap();
  const identity = resolveSafeImportPresetIdentity(validated.team.name, settings, suffixLabel ?? "AI Plan");

  const choiceByKey = new Map<string, PlanningModelChoice>(
    validated.choices.map((choice) => [choice.key, choice]),
  );

  const members: ValidatedPlannedMemberView[] = validated.team.members.map((member) => {
    const choice = choiceByKey.get(member.modelKey);
    const provider = choice?.provider ?? AUTO_PROVIDER;
    const model = choice?.model ?? "";
    const isModelAvailableNow = providers.length === 0
      ? Boolean(provider && model)
      : isCatalogModelSelectable(providers, provider, model);
    const qaTier = resolveFreefallRoleTier(member.roleId);
    const qaRisk = qaTier === "operator";
    const localTemplate = builtinRoles.get(member.roleId.toLowerCase()) ?? null;

    return {
      roleId: member.roleId,
      name: member.name,
      purpose: member.purpose,
      modelKey: member.modelKey,
      provider,
      model,
      suggestedConcurrency: member.suggestedConcurrency,
      isHighCost: isHighCostModelId(model),
      isModelAvailableNow,
      qaRisk,
      qaTier,
      localTemplateName: localTemplate?.name ?? null,
      localResponsibilities: localTemplate?.responsibilities ?? "",
      localRolePrompt: localTemplate?.rolePrompt ?? "",
    };
  });

  return {
    catalogVersion: validated.catalogVersion,
    team: validated.team,
    suggestedPresetName: identity.name,
    suggestedPresetId: identity.id,
    nameCollided: identity.nameCollided,
    members,
    hasDesktopQaRisk: members.some((member) => member.qaRisk),
    hasHighCostWarning: members.some((member) => member.isHighCost),
    hasUnavailableModelWarning: members.some((member) => !member.isModelAvailableNow),
  };
}

export function createInitialPlannedSelections(
  analysis: ValidatedProposalAnalysis,
): Record<string, PlannedMemberSelection> {
  const selections: Record<string, PlannedMemberSelection> = {};
  for (const member of analysis.members) {
    selections[member.roleId.toLowerCase()] = {
      roleId: member.roleId,
      // Desktop QA operator roles require explicit user opt-in.
      included: !member.qaRisk,
      maxConcurrency: Math.max(1, Math.min(8, member.suggestedConcurrency)),
      provider: member.isModelAvailableNow ? member.provider : AUTO_PROVIDER,
      model: member.isModelAvailableNow ? member.model : "",
    };
  }
  return selections;
}

export function buildPlannedTeamPreset(params: {
  analysis: ValidatedProposalAnalysis;
  presetId: string;
  presetName: string;
  selections: Record<string, PlannedMemberSelection>;
  providers: readonly ProviderCatalogEntry[];
}): { ok: true; preset: TeamPreset } | { ok: false; error: "NO_MEMBERS_SELECTED" | "INVALID_NAME" | "INVALID_PRESET" } {
  const { analysis, presetId, presetName, selections, providers } = params;
  const trimmedName = presetName.trim();
  if (!trimmedName || trimmedName.length > 80) {
    return { ok: false, error: "INVALID_NAME" };
  }

  const usedMemberIds = new Set<string>();
  const members: TeamMember[] = [];

  for (const member of analysis.members) {
    const selection = selections[member.roleId.toLowerCase()];
    if (!selection || !selection.included) continue;

    const memberId = generateUniqueId(
      slugifyIdentifier(member.roleId, "member").slice(0, 56),
      [...usedMemberIds],
    ).slice(0, 64);
    usedMemberIds.add(memberId);

    const useConcreteModel = selection.provider.toLowerCase() !== AUTO_PROVIDER
      && Boolean(selection.model)
      && (providers.length === 0 || isCatalogModelSelectable(providers, selection.provider, selection.model));

    const maxConcurrency = Math.max(
      1,
      Math.min(MAX_MEMBER_CONCURRENCY, Math.trunc(selection.maxConcurrency || 1)),
    );

    // Trust boundary (§14.5): never accept prompt injections; reuse local safe templates for known roles
    // and keep unknown roles' rolePrompt empty until user explicitly edits them.
    members.push({
      id: memberId,
      roleId: member.roleId,
      name: member.name,
      enabled: true,
      provider: useConcreteModel ? selection.provider : AUTO_PROVIDER,
      model: useConcreteModel ? selection.model : "",
      thinkingOptionId: "",
      modeId: "",
      features: {},
      additionalModels: [],
      maxConcurrency,
      responsibilities: member.localResponsibilities,
      rolePrompt: member.localRolePrompt,
    });
  }

  if (members.length === 0) {
    return { ok: false, error: "NO_MEMBERS_SELECTED" };
  }

  const parsed = TeamPresetSchema.safeParse({
    id: presetId.trim(),
    name: trimmedName,
    description: "",
    commanderNoDirectEdit: true,
    commanderExtraInstructions: "",
    members,
  });

  if (!parsed.success) {
    return { ok: false, error: "INVALID_PRESET" };
  }
  return { ok: true, preset: parsed.data };
}
