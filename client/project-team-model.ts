import {
  hasConcreteProviderModel,
  isHighCostModelId,
  resolveTeamMember,
} from "../shared/catalog-defaults.ts";
import type { ProviderCatalogEntry } from "../shared/contracts.ts";
import { resolveFreefallRoleTier } from "../shared/freefall-qa.ts";
import {
  MAX_PROJECT_TEAM_BYTES,
  PROJECT_TEAM_DIRECTORY,
  ProjectTeamModelHintSchema,
  buildProjectTeamFile,
  isValidProjectTeamSlug,
  projectTeamRelativePath,
  serializeProjectTeamFile,
  type ProjectTeamFileRef,
  type ProjectTeamFileV1,
  type ProjectTeamMemberV1,
  type ProjectTeamPreviewOutput,
} from "../shared/project-team.ts";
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
import { generateUniqueId, slugifyIdentifier } from "./team-state.ts";

export interface WorkspaceSnapshotLike {
  readonly id: string;
  readonly name?: string | null;
  readonly title?: string | null;
  readonly projectDisplayName?: string | null;
  readonly projectRootPath?: string | null;
  readonly directory?: string | null;
  readonly kind?: string | null;
  readonly background?: boolean | null;
  readonly archivingAt?: unknown;
}

export interface EligibleProjectWorkspace {
  workspaceId: string;
  label: string;
  projectDisplayName: string;
  projectRootPath: string;
  directory: string;
  kind: string | null;
}

export type ProjectTeamModelStatus = "hint_available" | "hint_unavailable" | "auto_default";

export interface ProjectTeamMemberMapping {
  roleId: string;
  /** External display name from the manifest (preview-only; never silently copied into prompts). */
  name: string;
  /** Safe local member name used on import: local known template name or normalized roleId. */
  localSafeName: string;
  purpose: string;
  fileConcurrency: number;
  defaultConcurrency: number;
  modelHint: { provider: string; model: string } | null;
  modelStatus: ProjectTeamModelStatus;
  resolvedPreview: { provider: string; model: string } | null;
  highCostHint: boolean;
  qaRisk: boolean;
  qaTier: "operator" | "observer" | null;
  localMatchStatus: "matched" | "added";
  localMatchSource: "compare" | "builtin" | null;
  localTemplateName: string | null;
  localTemplateConcurrency: number | null;
  localResponsibilities: string;
  localRolePrompt: string;
  nameChanged: boolean;
  concurrencyChanged: boolean;
}

export interface ProjectTeamRemovedRoleDiff {
  roleId: string;
  name: string;
}

export interface ProjectTeamPreviewAnalysis {
  digest: string;
  team: ProjectTeamFileV1;
  suggestedPresetName: string;
  suggestedPresetId: string;
  nameCollided: boolean;
  memberMappings: ProjectTeamMemberMapping[];
  removedCompareRoles: ProjectTeamRemovedRoleDiff[];
  hasDesktopQaWarning: boolean;
  hasModelUnavailableWarning: boolean;
  hasHighCostWarning: boolean;
  warnings: string[];
  strippedUntrustedFields: readonly string[];
}

export interface ProjectTeamImportMemberSelection {
  roleId: string;
  included: boolean;
  useModelHint: boolean;
  maxConcurrency: number;
  customProvider?: string;
  customModel?: string;
}

export interface ProjectAvailableModel {
  readonly provider: string;
  readonly model: string;
}

export const DEFAULT_IMPORTED_PROJECT_TEAM_PRESET_NAME = "project-team";

export interface ProjectTeamOverwriteDiffItem {
  roleId: string;
  status: "added" | "removed" | "changed" | "unchanged";
  beforeName: string | null;
  afterName: string | null;
  nameChanged: boolean;
  beforePurpose: string | null;
  afterPurpose: string | null;
  purposeChanged: boolean;
  beforeConcurrency: number | null;
  afterConcurrency: number | null;
  concurrencyChanged: boolean;
  beforeModelHint: string | null;
  afterModelHint: string | null;
  modelHintChanged: boolean;
}

export interface ProjectTeamOverwriteDiff {
  nameChanged: boolean;
  beforeName: string | null;
  afterName: string;
  descriptionChanged: boolean;
  beforeDescription: string | null;
  afterDescription: string | null;
  hasAnyChange: boolean;
  items: ProjectTeamOverwriteDiffItem[];
  addedCount: number;
  removedCount: number;
  changedCount: number;
}

export const MAX_PROJECT_TEAM_MEMBERS = 32;

export type ProjectTeamExportErrorCode =
  | "INVALID_SLUG"
  | "EMPTY_PRESET"
  | "TOO_MANY_MEMBERS"
  | "SERIALIZE_FAILED";

export interface ProjectTeamExportPreview {
  validSlug: boolean;
  slug: string;
  relativePath: string | null;
  json: string | null;
  contentDigest: string | null;
  bytes: number;
  exceedsMaxBytes: boolean;
  memberCount: number;
  team: ProjectTeamFileV1 | null;
  existingFile: ProjectTeamFileRef | null;
  requiresOverwriteConfirmation: boolean;
  errorCode: ProjectTeamExportErrorCode | null;
}

export type ProjectTeamOverwriteDiffStatus =
  | "not_needed"
  | "loading"
  | "ready"
  | "error"
  | "unparsed";

export interface OverwriteConfirmationBinding {
  readonly existingFileDigest: string;
  readonly candidateContentDigest: string;
}

export interface OverwriteConfirmationGate {
  readonly canCheckConfirm: boolean;
  readonly isConfirmedForCurrentState: boolean;
  readonly canSubmitOverwrite: boolean;
  readonly blockReason:
    | "LOADING"
    | "DIFF_UNAVAILABLE"
    | "UNPARSED_EXISTING"
    | "CONFIRM_REQUIRED"
    | null;
}

export interface ProjectImportDraftSession {
  readonly sessionKey: string;
  readonly fixedPresetId: string;
  readonly presetName: string;
  readonly nameCollided: boolean;
  readonly selections: Record<string, ProjectTeamImportMemberSelection>;
  readonly savedPreset: TeamPreset | null;
  readonly appliedDefault: boolean;
  readonly appliedWorkspace: boolean;
}

export type ProjectImportApplyScope = "default" | "workspace";

export interface ProjectImportOperationState {
  readonly saving: boolean;
  readonly saveError: string | null;
  readonly applyingScope: ProjectImportApplyScope | null;
}

export const IDLE_PROJECT_IMPORT_OPERATION_STATE: ProjectImportOperationState = {
  saving: false,
  saveError: null,
  applyingScope: null,
};

export const MAX_PROJECT_TEAM_PROBE_MODELS = 128;

export interface WorkspaceModelAvailabilityState {
  readonly fetched: boolean;
  readonly loaded: boolean;
  readonly availableModels: readonly ProjectAvailableModel[];
  readonly probedKeys: ReadonlySet<string>;
  readonly error?: string | null;
}

export type PostProbeExportDecision =
  | {
      readonly kind: "proceed";
      readonly preview: ProjectTeamExportPreview;
    }
  | {
      readonly kind: "abort_error";
      readonly errorCode: string;
    }
  | {
      readonly kind: "preview_updated";
      readonly preview: ProjectTeamExportPreview;
      readonly errorCode: "CONTENT_CHANGED" | "FILE_EXISTS";
    };

export interface ProjectTeamExportErrorGuidance {
  code: string;
  recommendCopyJson: boolean;
  requireOverwriteConfirm: boolean;
  requireRefresh: boolean;
}

const textEncoder = new TextEncoder();

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure TypeScript FIPS 180-4 SHA-256 returning 64-char lowercase hex.
 * Runs synchronously across browser, React Native, and Node without Node-specific crypto modules.
 */
export function sha256Hex(input: string): string {
  const bytes = textEncoder.encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

export function deriveSafeProjectTeamPresetName(params: {
  relativePath?: string | null;
  /** @deprecated Ignored for trust-boundary safety: untrusted external team.name must never enter local preset names. */
  fallbackName?: string | null;
}): string {
  const pathMatch = params.relativePath
    ?.trim()
    .match(/^\.agents\/teams\/([a-z0-9][a-z0-9-]{0,63})\.team\.json$/i);
  if (pathMatch && pathMatch[1]) {
    const slug = pathMatch[1].toLowerCase();
    if (isValidProjectTeamSlug(slug)) {
      return slug;
    }
  }
  return DEFAULT_IMPORTED_PROJECT_TEAM_PRESET_NAME;
}

export function buildProjectImportSessionKey(fileId: string, digest: string): string {
  return `${fileId.trim()}:${digest.trim()}`;
}

export function reconcileProjectImportSession(
  current: ProjectImportDraftSession | null,
  sessionKey: string,
  analysis: ProjectTeamPreviewAnalysis,
): ProjectImportDraftSession {
  if (current !== null && current.sessionKey === sessionKey) {
    return current;
  }
  return {
    sessionKey,
    fixedPresetId: analysis.suggestedPresetId,
    presetName: analysis.suggestedPresetName,
    nameCollided: analysis.nameCollided,
    selections: createInitialImportSelections(analysis),
    savedPreset: null,
    appliedDefault: false,
    appliedWorkspace: false,
  };
}

export function getOrReconcileProjectImportSession(
  sessions: Readonly<Record<string, ProjectImportDraftSession>>,
  sessionKey: string,
  analysis: ProjectTeamPreviewAnalysis,
): ProjectImportDraftSession {
  return reconcileProjectImportSession(
    sessions[sessionKey] ?? null,
    sessionKey,
    analysis,
  );
}

export function getProjectImportOperationState(
  operations: Readonly<Record<string, ProjectImportOperationState>>,
  sessionKey: string | null | undefined,
): ProjectImportOperationState {
  if (!sessionKey) return IDLE_PROJECT_IMPORT_OPERATION_STATE;
  return operations[sessionKey] ?? IDLE_PROJECT_IMPORT_OPERATION_STATE;
}

export function beginProjectImportSave(
  operations: Readonly<Record<string, ProjectImportOperationState>>,
  sessionKey: string,
  alreadySaved: boolean,
): {
  readonly started: boolean;
  readonly nextOperations: Record<string, ProjectImportOperationState>;
} {
  const current = getProjectImportOperationState(operations, sessionKey);
  if (alreadySaved || current.saving) {
    return { started: false, nextOperations: { ...operations } };
  }
  return {
    started: true,
    nextOperations: {
      ...operations,
      [sessionKey]: {
        ...current,
        saving: true,
        saveError: null,
      },
    },
  };
}

export function finishProjectImportSave(
  operations: Readonly<Record<string, ProjectImportOperationState>>,
  sessionKey: string,
  saveError: string | null,
): Record<string, ProjectImportOperationState> {
  const current = getProjectImportOperationState(operations, sessionKey);
  return {
    ...operations,
    [sessionKey]: {
      ...current,
      saving: false,
      saveError,
    },
  };
}

export function setProjectImportSaveError(
  operations: Readonly<Record<string, ProjectImportOperationState>>,
  sessionKey: string,
  saveError: string | null,
): Record<string, ProjectImportOperationState> {
  const current = getProjectImportOperationState(operations, sessionKey);
  if (current.saveError === saveError) {
    return { ...operations };
  }
  return {
    ...operations,
    [sessionKey]: {
      ...current,
      saveError,
    },
  };
}

export function beginProjectImportApplyScope(
  operations: Readonly<Record<string, ProjectImportOperationState>>,
  sessionKey: string,
  scope: ProjectImportApplyScope,
  alreadyApplied: boolean,
): {
  readonly started: boolean;
  readonly nextOperations: Record<string, ProjectImportOperationState>;
} {
  const current = getProjectImportOperationState(operations, sessionKey);
  if (alreadyApplied || current.applyingScope !== null) {
    return { started: false, nextOperations: { ...operations } };
  }
  return {
    started: true,
    nextOperations: {
      ...operations,
      [sessionKey]: {
        ...current,
        applyingScope: scope,
      },
    },
  };
}

export function finishProjectImportApplyScope(
  operations: Readonly<Record<string, ProjectImportOperationState>>,
  sessionKey: string,
): Record<string, ProjectImportOperationState> {
  const current = getProjectImportOperationState(operations, sessionKey);
  return {
    ...operations,
    [sessionKey]: {
      ...current,
      applyingScope: null,
    },
  };
}

export function formatWorkspaceModelKey(provider: string, model: string): string {
  return `${provider.trim()}\u0000${model.trim()}`;
}

const PLACEHOLDER_MODEL_TOKEN_PATTERN = /^(?:<|fallback-caller$)/i;

/**
 * Validates whether a (provider, model) pair can be probed, imported, or exported as a
 * project-team model hint. Allows concrete providers with a literal model ID of `"auto"`
 * (e.g. `codex/auto`), while rejecting `provider === "auto"`, empty strings, placeholder
 * tokens (`<pick>`, `fallback-caller`), control characters/newlines, or sensitive secrets.
 */
export function isValidProjectTeamModelHint(spec: {
  readonly provider?: string | null;
  readonly model?: string | null;
}): spec is ProjectAvailableModel {
  if (typeof spec.provider !== "string" || typeof spec.model !== "string") {
    return false;
  }
  const provider = spec.provider.trim();
  const model = spec.model.trim();
  if (!provider || provider.toLowerCase() === AUTO_PROVIDER || !model) {
    return false;
  }
  if (
    PLACEHOLDER_MODEL_TOKEN_PATTERN.test(provider) ||
    PLACEHOLDER_MODEL_TOKEN_PATTERN.test(model)
  ) {
    return false;
  }
  return ProjectTeamModelHintSchema.safeParse({
    provider: spec.provider,
    model: spec.model,
  }).success;
}

export function collectPresetModelHintsForProbe(
  presets: readonly Pick<TeamPreset, "members">[],
  maxModels = MAX_PROJECT_TEAM_PROBE_MODELS,
): ProjectAvailableModel[] {
  const limit = Math.max(0, Math.min(MAX_PROJECT_TEAM_PROBE_MODELS, Math.trunc(maxModels)));
  if (limit === 0) return [];
  const result: ProjectAvailableModel[] = [];
  const seen = new Set<string>();
  for (const preset of presets) {
    for (const member of preset.members) {
      if (
        !isValidProjectTeamModelHint({
          provider: member.provider,
          model: member.model,
        })
      ) {
        continue;
      }
      const key = formatWorkspaceModelKey(member.provider, member.model);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ provider: member.provider, model: member.model });
      if (result.length >= limit) {
        return result;
      }
    }
  }
  return result;
}

export function resolveProjectTeamsListAvailability(
  output: {
    readonly ok: boolean;
    readonly error?: string | null;
    readonly availableModels?: readonly ProjectAvailableModel[];
    readonly availableModelsLoaded?: boolean;
  },
  probedModels: readonly ProjectAvailableModel[] = [],
): WorkspaceModelAvailabilityState {
  if (!output.ok) {
    return {
      fetched: false,
      loaded: false,
      availableModels: [],
      probedKeys: new Set(),
      error: output.error ?? "FILE_ACCESS_FAILED",
    };
  }
  const loaded =
    output.availableModelsLoaded !== false &&
    Array.isArray(output.availableModels);
  if (!loaded) {
    return {
      fetched: true,
      loaded: false,
      availableModels: [],
      probedKeys: new Set(),
      error: null,
    };
  }
  const probedKeys = new Set<string>();
  for (const item of probedModels) {
    probedKeys.add(formatWorkspaceModelKey(item.provider, item.model));
  }
  for (const item of output.availableModels ?? []) {
    probedKeys.add(formatWorkspaceModelKey(item.provider, item.model));
  }
  return {
    fetched: true,
    loaded: true,
    availableModels: [...(output.availableModels ?? [])],
    probedKeys,
    error: null,
  };
}

export function needsWorkspaceModelProbe(params: {
  readonly availability: WorkspaceModelAvailabilityState | null | undefined;
  readonly preset: Pick<TeamPreset, "members"> | null;
}): boolean {
  if (!params.preset) return false;
  const required = collectPresetModelHintsForProbe([params.preset]);
  if (required.length === 0) return false;
  if (!params.availability || !params.availability.fetched) {
    return true;
  }
  if (!params.availability.loaded) {
    return false;
  }
  return required.some(
    (item) =>
      !params.availability!.probedKeys.has(
        formatWorkspaceModelKey(item.provider, item.model),
      ),
  );
}

export function isProjectTeamExportProbePending(params: {
  readonly includeModelHints: boolean;
  readonly workspaceId: string;
  readonly preset: Pick<TeamPreset, "members"> | null;
  readonly availability: WorkspaceModelAvailabilityState | null | undefined;
}): boolean {
  if (!params.includeModelHints || !params.workspaceId || !params.preset) {
    return false;
  }
  if (!params.availability?.fetched) {
    return true;
  }
  return needsWorkspaceModelProbe({
    availability: params.availability,
    preset: params.preset,
  });
}

export function canSubmitProjectTeamExport(params: {
  readonly workspaceId: string;
  readonly exportPreview: ProjectTeamExportPreview | null;
  readonly includeModelHints: boolean;
  readonly preset: Pick<TeamPreset, "members"> | null;
  readonly availability: WorkspaceModelAvailabilityState | null | undefined;
  readonly discovering: boolean;
  readonly exporting: boolean;
  readonly canSubmitOverwrite: boolean;
}): boolean {
  if (
    !params.workspaceId ||
    !params.exportPreview?.validSlug ||
    !params.exportPreview.json ||
    params.exportPreview.exceedsMaxBytes ||
    params.discovering ||
    params.exporting
  ) {
    return false;
  }
  if (
    isProjectTeamExportProbePending({
      includeModelHints: params.includeModelHints,
      workspaceId: params.workspaceId,
      preset: params.preset,
      availability: params.availability,
    })
  ) {
    return false;
  }
  if (
    params.exportPreview.requiresOverwriteConfirmation &&
    !params.canSubmitOverwrite
  ) {
    return false;
  }
  return true;
}

export function resolvePostProbeExportAction(params: {
  readonly probeResult: {
    readonly ok: boolean;
    readonly error?: string | null;
    readonly files: readonly ProjectTeamFileRef[];
    readonly availability: WorkspaceModelAvailabilityState;
  };
  readonly preset: TeamPreset;
  readonly slug: string;
  readonly includeModelHints: boolean;
  readonly initialDigest: string;
  readonly confirmedOverwriteBinding: OverwriteConfirmationBinding | null;
}): PostProbeExportDecision {
  if (!params.probeResult.ok) {
    return {
      kind: "abort_error",
      errorCode: params.probeResult.error ?? "FILE_ACCESS_FAILED",
    };
  }
  const effectivePreview = buildProjectTeamExportPreview({
    preset: params.preset,
    slug: params.slug,
    existingFiles: params.probeResult.files,
    includeModelHints: params.includeModelHints,
    availableModels: params.probeResult.availability.availableModels,
    availableModelsLoaded: params.probeResult.availability.loaded,
  });
  if (
    !effectivePreview.validSlug ||
    !effectivePreview.json ||
    !effectivePreview.contentDigest ||
    effectivePreview.exceedsMaxBytes
  ) {
    return {
      kind: "abort_error",
      errorCode: effectivePreview.errorCode ?? "CONTENT_CHANGED",
    };
  }
  if (effectivePreview.contentDigest !== params.initialDigest) {
    return {
      kind: "preview_updated",
      preview: effectivePreview,
      errorCode: "CONTENT_CHANGED",
    };
  }
  if (effectivePreview.requiresOverwriteConfirmation) {
    const existingDigest = effectivePreview.existingFile?.digest ?? "";
    const matchesConfirmedBinding = Boolean(
      params.confirmedOverwriteBinding &&
        existingDigest &&
        params.confirmedOverwriteBinding.existingFileDigest === existingDigest &&
        params.confirmedOverwriteBinding.candidateContentDigest ===
          effectivePreview.contentDigest,
    );
    if (!matchesConfirmedBinding) {
      return {
        kind: "preview_updated",
        preview: effectivePreview,
        errorCode: params.confirmedOverwriteBinding
          ? "CONTENT_CHANGED"
          : "FILE_EXISTS",
      };
    }
  }
  return {
    kind: "proceed",
    preview: effectivePreview,
  };
}

export function isProjectTeamRequestCurrent(params: {
  requestWorkspaceId: string;
  currentWorkspaceId: string;
  requestEpoch: number;
  currentEpoch: number;
}): boolean {
  return (
    params.requestWorkspaceId === params.currentWorkspaceId &&
    params.requestEpoch === params.currentEpoch
  );
}

export function shouldInvalidateProjectTeamPreview(params: {
  selectedFileId: string | null;
  previewDigest: string | null;
  requestedDigest?: string | null;
  nextFiles: readonly ProjectTeamFileRef[];
}): boolean {
  if (!params.selectedFileId) return false;
  const matched = params.nextFiles.find(
    (item) => item.fileId === params.selectedFileId,
  );
  if (!matched) return true;
  if (matched.status !== "valid" || !matched.digest) return true;
  const expectedDigest = params.previewDigest ?? params.requestedDigest ?? null;
  if (expectedDigest !== null && matched.digest !== expectedDigest) {
    return true;
  }
  return false;
}

export function canApplyProjectTeamPreviewResponse(params: {
  requestWorkspaceId: string;
  currentWorkspaceId: string;
  requestEpoch: number;
  currentEpoch: number;
  fileId: string;
  expectedDigest: string;
  responseDigest?: string | null;
  currentFiles: readonly ProjectTeamFileRef[];
}): boolean {
  if (
    !isProjectTeamRequestCurrent({
      requestWorkspaceId: params.requestWorkspaceId,
      currentWorkspaceId: params.currentWorkspaceId,
      requestEpoch: params.requestEpoch,
      currentEpoch: params.currentEpoch,
    })
  ) {
    return false;
  }
  const matched = params.currentFiles.find(
    (item) => item.fileId === params.fileId,
  );
  if (!matched || matched.status !== "valid" || !matched.digest) {
    return false;
  }
  if (matched.digest !== params.expectedDigest) {
    return false;
  }
  if (
    params.responseDigest !== undefined &&
    params.responseDigest !== null &&
    params.responseDigest !== params.expectedDigest
  ) {
    return false;
  }
  return true;
}

export interface ProjectTeamScanState {
  readonly workspaceSession: number;
  readonly latestEpoch: number;
  readonly activeCount: number;
}

export interface ProjectTeamScanToken {
  readonly workspaceSession: number;
  readonly epoch: number;
}

export function createProjectTeamScanState(
  workspaceSession = 0,
): ProjectTeamScanState {
  return { workspaceSession, latestEpoch: 0, activeCount: 0 };
}

export function beginProjectTeamScan(state: ProjectTeamScanState): {
  readonly nextState: ProjectTeamScanState;
  readonly token: ProjectTeamScanToken;
} {
  const nextEpoch = state.latestEpoch + 1;
  return {
    nextState: {
      workspaceSession: state.workspaceSession,
      latestEpoch: nextEpoch,
      activeCount: state.activeCount + 1,
    },
    token: {
      workspaceSession: state.workspaceSession,
      epoch: nextEpoch,
    },
  };
}

export function isProjectTeamScanTokenCurrent(
  state: ProjectTeamScanState,
  token: ProjectTeamScanToken,
): boolean {
  return (
    state.workspaceSession === token.workspaceSession &&
    state.latestEpoch === token.epoch
  );
}

export function finishProjectTeamScan(
  state: ProjectTeamScanState,
  token: ProjectTeamScanToken,
): ProjectTeamScanState {
  if (state.workspaceSession !== token.workspaceSession) {
    return state;
  }
  return {
    ...state,
    activeCount: Math.max(0, state.activeCount - 1),
  };
}

export function resetProjectTeamScanState(
  state: ProjectTeamScanState,
): ProjectTeamScanState {
  return {
    workspaceSession: state.workspaceSession + 1,
    latestEpoch: state.latestEpoch + 1,
    activeCount: 0,
  };
}

export function evaluateOverwriteConfirmationGate(params: {
  requiresOverwrite: boolean;
  existingFile: ProjectTeamFileRef | null;
  diffStatus: ProjectTeamOverwriteDiffStatus;
  candidateContentDigest: string | null;
  confirmedBinding: OverwriteConfirmationBinding | null;
}): OverwriteConfirmationGate {
  if (!params.requiresOverwrite) {
    return {
      canCheckConfirm: false,
      isConfirmedForCurrentState: true,
      canSubmitOverwrite: true,
      blockReason: null,
    };
  }
  const existingDigest = params.existingFile?.digest?.trim() ?? "";
  if (
    !params.existingFile ||
    params.existingFile.status !== "valid" ||
    !existingDigest
  ) {
    return {
      canCheckConfirm: false,
      isConfirmedForCurrentState: false,
      canSubmitOverwrite: false,
      blockReason: "UNPARSED_EXISTING",
    };
  }
  if (params.diffStatus === "loading") {
    return {
      canCheckConfirm: false,
      isConfirmedForCurrentState: false,
      canSubmitOverwrite: false,
      blockReason: "LOADING",
    };
  }
  if (params.diffStatus === "unparsed") {
    return {
      canCheckConfirm: false,
      isConfirmedForCurrentState: false,
      canSubmitOverwrite: false,
      blockReason: "UNPARSED_EXISTING",
    };
  }
  if (params.diffStatus !== "ready" || !params.candidateContentDigest) {
    return {
      canCheckConfirm: false,
      isConfirmedForCurrentState: false,
      canSubmitOverwrite: false,
      blockReason: "DIFF_UNAVAILABLE",
    };
  }
  const isConfirmedForCurrentState =
    params.confirmedBinding !== null &&
    params.confirmedBinding.existingFileDigest === existingDigest &&
    params.confirmedBinding.candidateContentDigest === params.candidateContentDigest;
  return {
    canCheckConfirm: true,
    isConfirmedForCurrentState,
    canSubmitOverwrite: isConfirmedForCurrentState,
    blockReason: isConfirmedForCurrentState ? null : "CONFIRM_REQUIRED",
  };
}

export const STRIPPED_UNTRUSTED_PROJECT_FIELDS = [
  "systemPrompt",
  "commanderRules",
  "rolePrompt",
  "permissions",
  "additionalModels",
  "features",
  "autoEnable",
] as const;

export function isEligibleProjectWorkspace(
  workspace: WorkspaceSnapshotLike | null | undefined,
): boolean {
  if (!workspace || workspace.background || workspace.archivingAt) return false;
  const workspaceId = workspace.id?.trim();
  const projectRootPath = workspace.projectRootPath?.trim() || "";
  const directory = workspace.directory?.trim() || "";
  return Boolean(workspaceId && (projectRootPath || directory));
}

export function toProjectWorkspaceOption(
  workspace: WorkspaceSnapshotLike | null | undefined,
): EligibleProjectWorkspace | null {
  if (!isEligibleProjectWorkspace(workspace) || !workspace) return null;
  const workspaceId = workspace.id.trim();
  const projectRootPath = workspace.projectRootPath?.trim() || "";
  const directory = workspace.directory?.trim() || "";
  const projectDisplayName =
    workspace.projectDisplayName?.trim() ||
    workspace.title?.trim() ||
    workspace.name?.trim() ||
    workspaceId;
  const workspaceTitle =
    workspace.title?.trim() || workspace.name?.trim() || workspaceId;
  const label =
    workspaceTitle === projectDisplayName
      ? projectDisplayName
      : `${projectDisplayName} · ${workspaceTitle}`;
  return {
    workspaceId,
    label,
    projectDisplayName,
    projectRootPath: projectRootPath || directory,
    directory: directory || projectRootPath,
    kind: workspace.kind ?? null,
  };
}

export function compareProjectWorkspaces(
  left: WorkspaceSnapshotLike,
  right: WorkspaceSnapshotLike,
): number {
  const leftLabel = toProjectWorkspaceOption(left)?.label ?? left.id;
  const rightLabel = toProjectWorkspaceOption(right)?.label ?? right.id;
  return leftLabel.localeCompare(rightLabel);
}

export function selectEligibleProjectWorkspaces(
  workspaces: readonly WorkspaceSnapshotLike[],
): EligibleProjectWorkspace[] {
  const result: EligibleProjectWorkspace[] = [];
  const seen = new Set<string>();
  for (const workspace of workspaces) {
    const option = toProjectWorkspaceOption(workspace);
    if (!option || seen.has(option.workspaceId)) continue;
    seen.add(option.workspaceId);
    result.push(option);
  }
  return result;
}

export function isCatalogModelSelectable(
  providers: readonly ProviderCatalogEntry[],
  providerId: string,
  modelId: string,
): boolean {
  const normalizedProvider = providerId.trim().toLowerCase();
  const normalizedModel = modelId.trim();
  if (!normalizedProvider || normalizedProvider === AUTO_PROVIDER || !normalizedModel) return false;
  const entry = providers.find((item) => item.provider.toLowerCase() === normalizedProvider);
  if (!entry || !entry.enabled || entry.status !== "ready") return false;
  const model = entry.models.find((item) => item.id === normalizedModel);
  if (!model || model.isSelectable === false) return false;
  return hasConcreteProviderModel({ provider: entry.provider, model: model.id }, true);
}

export function isProjectModelAvailable(params: {
  availableModels?: readonly ProjectAvailableModel[] | null;
  availableModelsLoaded?: boolean;
  providers?: readonly ProviderCatalogEntry[];
  provider: string;
  model: string;
}): boolean {
  const { availableModels, availableModelsLoaded, provider, model } = params;
  // R3-P2-5: Never fall back to global provider catalog for workspace-scoped export
  // availability; when workspace catalog is unloaded/unavailable, treat as empty set
  // to stay 100% aligned with server export serialization.
  if (availableModelsLoaded === false) {
    return false;
  }
  if (!availableModels || availableModels.length === 0) {
    return false;
  }
  return availableModels.some(
    (item) => item.provider === provider && item.model === model,
  );
}

export function collectReservedPresetIds(
  settings: Pick<TeamSettingsValues, "presets" | "defaultPresetId" | "workspaceOverrides">,
): Set<string> {
  const reserved = new Set<string>();
  for (const preset of settings.presets) {
    if (preset.id.trim()) reserved.add(preset.id.trim());
  }
  if (settings.defaultPresetId.trim()) {
    reserved.add(settings.defaultPresetId.trim());
  }
  for (const override of Object.values(settings.workspaceOverrides ?? {})) {
    if (override?.presetId?.trim()) {
      reserved.add(override.presetId.trim());
    }
  }
  return reserved;
}

export function resolveSafeImportPresetIdentity(
  desiredName: string,
  settings: Pick<TeamSettingsValues, "presets" | "defaultPresetId" | "workspaceOverrides">,
  suffixLabel = "Imported",
): { name: string; id: string; nameCollided: boolean } {
  const trimmed = desiredName.trim().slice(0, 80) || "Project Team";
  const existingNames = new Set(settings.presets.map((preset) => preset.name.trim().toLowerCase()));
  const nameCollided = existingNames.has(trimmed.toLowerCase());

  let candidateName = trimmed;
  if (nameCollided) {
    const suffix = ` (${suffixLabel})`;
    const base = trimmed.slice(0, Math.max(1, 80 - suffix.length)).trim();
    candidateName = `${base}${suffix}`;
    let counter = 2;
    while (existingNames.has(candidateName.toLowerCase())) {
      const numberedSuffix = ` (${suffixLabel} ${counter})`;
      const numberedBase = trimmed.slice(0, Math.max(1, 80 - numberedSuffix.length)).trim();
      candidateName = `${numberedBase}${numberedSuffix}`;
      counter += 1;
    }
  }

  const reservedIds = collectReservedPresetIds(settings);
  const baseSlug = slugifyIdentifier(candidateName, "project-team").slice(0, 56);
  const id = generateUniqueId(baseSlug, [...reservedIds]).slice(0, 64);

  return { name: candidateName, id, nameCollided };
}

function buildBuiltinRoleTemplateMap(): Map<string, TeamMember> {
  const map = new Map<string, TeamMember>();
  const defaults = [...createDefaultPresets(), createDefault3dModelingPreset()];
  for (const preset of defaults) {
    for (const member of preset.members) {
      const key = member.roleId.toLowerCase();
      if (!map.has(key)) {
        map.set(key, member);
      }
    }
  }
  return map;
}

export function analyzeProjectTeamPreview(params: {
  preview: ProjectTeamPreviewOutput;
  settings: Pick<TeamSettingsValues, "presets" | "defaultPresetId" | "workspaceOverrides">;
  providers: readonly ProviderCatalogEntry[];
  availableModels?: readonly ProjectAvailableModel[] | null;
  comparePreset?: TeamPreset | null;
  relativePath?: string | null;
  suffixLabel?: string;
}): ProjectTeamPreviewAnalysis | null {
  const {
    preview,
    settings,
    providers,
    availableModels,
    comparePreset,
    relativePath,
    suffixLabel,
  } = params;
  if (!preview.ok || !preview.team || !preview.digest) return null;

  const team = preview.team;
  const rawMemberMap = new Map<string, ProjectTeamMemberV1>();
  for (const rawMember of preview.rawTeam?.members ?? []) {
    rawMemberMap.set(rawMember.roleId.toLowerCase(), rawMember);
  }
  const builtinRoles = buildBuiltinRoleTemplateMap();
  const compareRoleMap = new Map<string, TeamMember>();
  for (const member of comparePreset?.members ?? []) {
    compareRoleMap.set(member.roleId.toLowerCase(), member);
  }

  // R1-P2-6 / R3-P2-7 trust boundary: external team.name stays preview-only; default local
  // preset name derives strictly from a validated manifest slug or fixed local fallback.
  const safeDefaultPresetName = deriveSafeProjectTeamPresetName({
    relativePath,
  });
  const identity = resolveSafeImportPresetIdentity(
    safeDefaultPresetName,
    settings,
    suffixLabel,
  );
  const importedRoleSet = new Set<string>();

  const memberMappings: ProjectTeamMemberMapping[] = team.members.map((member) => {
    const roleKey = member.roleId.toLowerCase();
    importedRoleSet.add(roleKey);
    const compareMatch = compareRoleMap.get(roleKey) ?? null;
    const builtinMatch = builtinRoles.get(roleKey) ?? null;
    const localTemplate = compareMatch ?? builtinMatch;
    const localMatchSource = compareMatch ? "compare" : builtinMatch ? "builtin" : null;
    const localSafeName = localTemplate?.name.trim() || member.roleId.trim();
    const qaTier = resolveFreefallRoleTier(member.roleId);
    const qaRisk = qaTier === "operator";
    const fileConcurrency = Math.max(1, Math.min(MAX_MEMBER_CONCURRENCY, member.maxConcurrency ?? 1));
    const verifiedHint = member.modelHint
      ? { provider: member.modelHint.provider, model: member.modelHint.model }
      : null;
    const rawMemberHint = rawMemberMap.get(roleKey)?.modelHint;
    const rawHint = rawMemberHint
      ? { provider: rawMemberHint.provider, model: rawMemberHint.model }
      : null;

    const autoResolved = providers.length > 0
      ? resolveTeamMember(
          {
            id: member.roleId,
            roleId: member.roleId,
            name: localSafeName,
            enabled: true,
            provider: AUTO_PROVIDER,
            model: "",
            thinkingOptionId: "",
            modeId: "",
            features: {},
            additionalModels: [],
            maxConcurrency: 1,
            responsibilities: "",
            rolePrompt: "",
          },
          providers,
        )
      : null;
    const autoPreview = autoResolved && autoResolved.status !== "unresolved"
      && autoResolved.member.provider !== AUTO_PROVIDER
      && autoResolved.member.model
      ? { provider: autoResolved.member.provider, model: autoResolved.member.model }
      : null;

    // R3-P2-5: Trust server-verified preview.team.members[i].modelHint directly against
    // preview.rawTeam so 513+ workspace catalog models are never falsely downgraded by
    // the 512-entry RPC list cap. Only mark unavailable when rawTeam had a hint that
    // the server stripped from preview.team.
    let modelHint: { provider: string; model: string } | null = null;
    let modelStatus: ProjectTeamModelStatus = "auto_default";
    let resolvedPreview: { provider: string; model: string } | null = autoPreview;
    let highCostHint = false;

    if (verifiedHint && isValidProjectTeamModelHint(verifiedHint)) {
      modelHint = verifiedHint;
      modelStatus = "hint_available";
      resolvedPreview = { provider: verifiedHint.provider, model: verifiedHint.model };
      highCostHint = isHighCostModelId(verifiedHint.model);
    } else if (rawHint) {
      modelHint = rawHint;
      modelStatus = "hint_unavailable";
      resolvedPreview = autoPreview;
      highCostHint = isHighCostModelId(rawHint.model);
    }

    return {
      roleId: member.roleId,
      name: member.name,
      localSafeName,
      purpose: member.purpose ?? "",
      fileConcurrency,
      defaultConcurrency: 1,
      modelHint,
      modelStatus,
      resolvedPreview,
      highCostHint,
      qaRisk,
      qaTier,
      localMatchStatus: compareMatch ? "matched" : "added",
      localMatchSource,
      localTemplateName: localTemplate?.name ?? null,
      localTemplateConcurrency: compareMatch?.maxConcurrency ?? null,
      localResponsibilities: localTemplate?.responsibilities ?? "",
      localRolePrompt: localTemplate?.rolePrompt ?? "",
      nameChanged: compareMatch ? compareMatch.name.trim() !== member.name.trim() : false,
      concurrencyChanged: compareMatch ? compareMatch.maxConcurrency !== fileConcurrency : false,
    };
  });

  const removedCompareRoles: ProjectTeamRemovedRoleDiff[] = (comparePreset?.members ?? [])
    .filter((member) => !importedRoleSet.has(member.roleId.toLowerCase()))
    .map((member) => ({ roleId: member.roleId, name: member.name }));

  const warnings = [...preview.warnings];
  const hasDesktopQaWarning = warnings.includes("DESKTOP_QA_REVIEW_REQUIRED")
    || memberMappings.some((mapping) => mapping.qaRisk);
  const hasModelUnavailableWarning = warnings.includes("MODEL_UNAVAILABLE")
    || memberMappings.some((mapping) => mapping.modelStatus === "hint_unavailable");
  const hasHighCostWarning = memberMappings.some((mapping) => mapping.highCostHint);

  return {
    digest: preview.digest,
    team,
    suggestedPresetName: identity.name,
    suggestedPresetId: identity.id,
    nameCollided: identity.nameCollided,
    memberMappings,
    removedCompareRoles,
    hasDesktopQaWarning,
    hasModelUnavailableWarning,
    hasHighCostWarning,
    warnings,
    strippedUntrustedFields: STRIPPED_UNTRUSTED_PROJECT_FIELDS,
  };
}

export function createInitialImportSelections(
  analysis: ProjectTeamPreviewAnalysis,
): Record<string, ProjectTeamImportMemberSelection> {
  const selections: Record<string, ProjectTeamImportMemberSelection> = {};
  for (const mapping of analysis.memberMappings) {
    selections[mapping.roleId.toLowerCase()] = {
      roleId: mapping.roleId,
      // Desktop QA operator roles require explicit user opt-in per §13.3 #13.
      included: !mapping.qaRisk,
      // Default to local auto resolution; user can opt into verified hints explicitly.
      useModelHint: false,
      // Default concurrency is 1 until user explicitly adopts the file's suggested concurrency (§13.3 #11).
      maxConcurrency: 1,
    };
  }
  return selections;
}

export function buildImportedTeamPreset(params: {
  analysis: ProjectTeamPreviewAnalysis;
  presetId: string;
  presetName: string;
  selections: Record<string, ProjectTeamImportMemberSelection>;
  providers: readonly ProviderCatalogEntry[];
  availableModels?: readonly ProjectAvailableModel[] | null;
}): { ok: true; preset: TeamPreset } | { ok: false; error: "NO_MEMBERS_SELECTED" | "INVALID_NAME" | "INVALID_PRESET" } {
  const { analysis, presetId, presetName, selections, providers, availableModels } = params;
  const trimmedName = presetName.trim();
  if (!trimmedName || trimmedName.length > 80) {
    return { ok: false, error: "INVALID_NAME" };
  }

  const usedMemberIds = new Set<string>();
  const members: TeamMember[] = [];

  for (const mapping of analysis.memberMappings) {
    const selection = selections[mapping.roleId.toLowerCase()];
    if (!selection || !selection.included) continue;

    const memberId = generateUniqueId(
      slugifyIdentifier(mapping.roleId, "member").slice(0, 56),
      [...usedMemberIds],
    ).slice(0, 64);
    usedMemberIds.add(memberId);

    let provider = AUTO_PROVIDER;
    let model = "";
    if (
      selection.customProvider
      && selection.customProvider.toLowerCase() !== AUTO_PROVIDER
      && selection.customModel
      && (isProjectModelAvailable({
        availableModels,
        provider: selection.customProvider,
        model: selection.customModel,
      }) || isCatalogModelSelectable(
        providers,
        selection.customProvider,
        selection.customModel,
      ))
    ) {
      provider = selection.customProvider;
      model = selection.customModel;
    } else if (
      selection.useModelHint
      && mapping.modelHint
      && mapping.modelStatus === "hint_available"
      && isValidProjectTeamModelHint(mapping.modelHint)
    ) {
      provider = mapping.modelHint.provider;
      model = mapping.modelHint.model;
    }

    const maxConcurrency = Math.max(
      1,
      Math.min(MAX_MEMBER_CONCURRENCY, Math.trunc(selection.maxConcurrency || 1)),
    );

    // Trust boundary (§13.3 + R1-P2-6): external name/purpose/description stay preview-only.
    // Reuse local safe template name/responsibilities/rolePrompt for known roles; use normalized roleId
    // and empty prompts for unknown roles so untrusted text never silently enters system prompts.
    members.push({
      id: memberId,
      roleId: mapping.roleId,
      name: mapping.localSafeName,
      enabled: true,
      provider,
      model,
      thinkingOptionId: "",
      modeId: "",
      features: {},
      additionalModels: [],
      maxConcurrency,
      responsibilities: mapping.localResponsibilities,
      rolePrompt: mapping.localRolePrompt,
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

export function suggestProjectTeamSlug(preset: Pick<TeamPreset, "id" | "name">): string {
  const fromName = slugifyIdentifier(preset.name, "").toLowerCase();
  const fromId = slugifyIdentifier(preset.id, "team").toLowerCase();
  const candidate = (fromName || fromId || "team")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (isValidProjectTeamSlug(candidate)) {
    return candidate;
  }
  const fallback = `team-${candidate || "preset"}`.replace(/[^a-z0-9-]+/g, "-").slice(0, 64);
  return isValidProjectTeamSlug(fallback) ? fallback : "team-preset";
}

export function buildProjectTeamExportPreview(params: {
  preset: TeamPreset;
  slug: string;
  existingFiles: readonly ProjectTeamFileRef[];
  includeModelHints: boolean;
  providers?: readonly ProviderCatalogEntry[];
  availableModels?: readonly ProjectAvailableModel[] | null;
  availableModelsLoaded?: boolean;
}): ProjectTeamExportPreview {
  const {
    preset,
    slug,
    existingFiles,
    includeModelHints,
    availableModels,
    availableModelsLoaded,
  } = params;
  const trimmedSlug = slug.trim().toLowerCase();
  const slugValid = isValidProjectTeamSlug(trimmedSlug);
  const memberCount = preset.members.length;

  if (memberCount === 0) {
    return {
      validSlug: slugValid,
      slug: trimmedSlug,
      relativePath: slugValid ? projectTeamRelativePath(trimmedSlug) : null,
      json: null,
      contentDigest: null,
      bytes: 0,
      exceedsMaxBytes: false,
      memberCount,
      team: null,
      existingFile: null,
      requiresOverwriteConfirmation: false,
      errorCode: "EMPTY_PRESET",
    };
  }

  if (memberCount > MAX_PROJECT_TEAM_MEMBERS) {
    return {
      validSlug: slugValid,
      slug: trimmedSlug,
      relativePath: slugValid ? projectTeamRelativePath(trimmedSlug) : null,
      json: null,
      contentDigest: null,
      bytes: 0,
      exceedsMaxBytes: false,
      memberCount,
      team: null,
      existingFile: null,
      requiresOverwriteConfirmation: false,
      errorCode: "TOO_MANY_MEMBERS",
    };
  }

  const isAvailable = (provider: string, model: string) =>
    isProjectModelAvailable({
      availableModels,
      availableModelsLoaded,
      provider,
      model,
    });
  let team: ProjectTeamFileV1;
  let json: string;
  try {
    team = buildProjectTeamFile(preset, includeModelHints, isAvailable);
    json = serializeProjectTeamFile(preset, includeModelHints, isAvailable);
  } catch {
    return {
      validSlug: slugValid,
      slug: trimmedSlug,
      relativePath: slugValid ? projectTeamRelativePath(trimmedSlug) : null,
      json: null,
      contentDigest: null,
      bytes: 0,
      exceedsMaxBytes: false,
      memberCount,
      team: null,
      existingFile: null,
      requiresOverwriteConfirmation: false,
      errorCode: "SERIALIZE_FAILED",
    };
  }

  const bytes = textEncoder.encode(json).length;
  const contentDigest = sha256Hex(json);
  const relativePath = slugValid ? projectTeamRelativePath(trimmedSlug) : null;
  const existingFile = relativePath
    ? existingFiles.find((file) => file.relativePath.toLowerCase() === relativePath.toLowerCase()) ?? null
    : null;

  return {
    validSlug: slugValid,
    slug: trimmedSlug,
    relativePath,
    json,
    contentDigest,
    bytes,
    exceedsMaxBytes: bytes > MAX_PROJECT_TEAM_BYTES,
    memberCount,
    team,
    existingFile,
    requiresOverwriteConfirmation: existingFile !== null,
    errorCode: slugValid ? null : "INVALID_SLUG",
  };
}

function formatModelHint(member: ProjectTeamMemberV1 | null): string | null {
  if (!member?.modelHint) return null;
  return `${member.modelHint.provider}/${member.modelHint.model}`;
}

export function selectExistingTeamForOverwriteDiff(
  preview: Pick<ProjectTeamPreviewOutput, "ok" | "rawTeam" | "team"> | null | undefined,
): ProjectTeamFileV1 | null {
  if (!preview?.ok) return null;
  return preview.rawTeam ?? preview.team ?? null;
}

export function buildExportOverwriteDiff(
  existingTeam: ProjectTeamFileV1 | null,
  nextTeam: ProjectTeamFileV1,
): ProjectTeamOverwriteDiff {
  const beforeMap = new Map<string, ProjectTeamMemberV1>();
  for (const member of existingTeam?.members ?? []) {
    beforeMap.set(member.roleId.toLowerCase(), member);
  }
  const afterMap = new Map<string, ProjectTeamMemberV1>();
  for (const member of nextTeam.members) {
    afterMap.set(member.roleId.toLowerCase(), member);
  }

  const items: ProjectTeamOverwriteDiffItem[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let changedCount = 0;

  for (const after of nextTeam.members) {
    const key = after.roleId.toLowerCase();
    const before = beforeMap.get(key) ?? null;
    if (!before) {
      addedCount += 1;
      const afterHint = formatModelHint(after);
      items.push({
        roleId: after.roleId,
        status: "added",
        beforeName: null,
        afterName: after.name,
        nameChanged: true,
        beforePurpose: null,
        afterPurpose: after.purpose ?? null,
        purposeChanged: Boolean(after.purpose),
        beforeConcurrency: null,
        afterConcurrency: after.maxConcurrency ?? 1,
        concurrencyChanged: true,
        beforeModelHint: null,
        afterModelHint: afterHint,
        modelHintChanged: afterHint !== null,
      });
      continue;
    }

    const beforeConcurrency = before.maxConcurrency ?? 1;
    const afterConcurrency = after.maxConcurrency ?? 1;
    const beforeHint = formatModelHint(before);
    const afterHint = formatModelHint(after);
    const beforePurpose = before.purpose ?? "";
    const afterPurpose = after.purpose ?? "";
    const nameChanged = before.name !== after.name;
    const concurrencyChanged = beforeConcurrency !== afterConcurrency;
    const modelHintChanged = beforeHint !== afterHint;
    const purposeChanged = beforePurpose !== afterPurpose;
    const isChanged = nameChanged || concurrencyChanged || modelHintChanged || purposeChanged;
    if (isChanged) changedCount += 1;
    items.push({
      roleId: after.roleId,
      status: isChanged ? "changed" : "unchanged",
      beforeName: before.name,
      afterName: after.name,
      nameChanged,
      beforePurpose: before.purpose ?? null,
      afterPurpose: after.purpose ?? null,
      purposeChanged,
      beforeConcurrency,
      afterConcurrency,
      concurrencyChanged,
      beforeModelHint: beforeHint,
      afterModelHint: afterHint,
      modelHintChanged,
    });
  }

  for (const before of existingTeam?.members ?? []) {
    const key = before.roleId.toLowerCase();
    if (!afterMap.has(key)) {
      removedCount += 1;
      const beforeHint = formatModelHint(before);
      items.push({
        roleId: before.roleId,
        status: "removed",
        beforeName: before.name,
        afterName: null,
        nameChanged: true,
        beforePurpose: before.purpose ?? null,
        afterPurpose: null,
        purposeChanged: Boolean(before.purpose),
        beforeConcurrency: before.maxConcurrency ?? 1,
        afterConcurrency: null,
        concurrencyChanged: true,
        beforeModelHint: beforeHint,
        afterModelHint: null,
        modelHintChanged: beforeHint !== null,
      });
    }
  }

  const beforeDescription = existingTeam?.description ?? null;
  const afterDescription = nextTeam.description ?? null;
  const nameChanged = existingTeam !== null && existingTeam.name !== nextTeam.name;
  const descriptionChanged =
    existingTeam !== null && (beforeDescription ?? "") !== (afterDescription ?? "");
  const hasAnyChange =
    nameChanged || descriptionChanged || addedCount > 0 || removedCount > 0 || changedCount > 0;

  return {
    nameChanged,
    beforeName: existingTeam?.name ?? null,
    afterName: nextTeam.name,
    descriptionChanged,
    beforeDescription,
    afterDescription,
    hasAnyChange,
    items,
    addedCount,
    removedCount,
    changedCount,
  };
}

export function classifyProjectTeamExportError(errorCode: string | undefined): ProjectTeamExportErrorGuidance {
  const code = (errorCode || "WRITE_FAILED").trim();
  if (code === "WRITE_UNSUPPORTED") {
    return { code, recommendCopyJson: true, requireOverwriteConfirm: false, requireRefresh: false };
  }
  if (code === "FILE_EXISTS" || code === "CONFIRMATION_REQUIRED" || code === "DIGEST_REQUIRED") {
    return { code, recommendCopyJson: false, requireOverwriteConfirm: true, requireRefresh: true };
  }
  if (
    code === "DIGEST_MISMATCH" ||
    code === "FILE_CHANGED" ||
    code === "DIRECTORY_CHANGED" ||
    code === "CONTENT_CHANGED"
  ) {
    return { code, recommendCopyJson: true, requireOverwriteConfirm: true, requireRefresh: true };
  }
  return { code, recommendCopyJson: true, requireOverwriteConfirm: false, requireRefresh: false };
}

export { PROJECT_TEAM_DIRECTORY, isValidProjectTeamSlug };
