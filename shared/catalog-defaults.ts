import {
  AUTO_PROVIDER,
  getMemberMaxConcurrency,
  getMemberModelSpecs,
  hasAutoModelOverride,
  TeamMemberSchema,
  type FeatureValue,
  type TeamMember,
  type TeamPreset,
} from "./settings.ts";
import {
  isProviderIncludedInSwarm, resolveEffectiveMemberConcurrency, shouldOverrideMemberProviderForSwarm,
  type ResolvedSwarmModeState,
} from "./swarm-mode.ts";
import type {
  ProviderCatalogControl,
  ProviderCatalogEntry,
  ProviderCatalogModel,
  ResolvedMemberSummary,
  ResolvedModelSpec,
} from "./contracts.ts";

export type MemberResolutionStatus = "explicit" | "auto-matched" | "fallback-host" | "fallback-caller" | "unresolved";
export { evaluateSubagentSync, resolveMemberModelId } from "./team-sync.ts";

export interface ResolvedTeamMember<Configured extends TeamMember = TeamMember> {
  member: TeamMember & { additionalModels: ResolvedModelSpec[]; maxConcurrency: number };
  configured: Configured;
  resolvedPool: ResolvedModelSpec[];
  /** Only unambiguous aliases of models in the resolved pool, scoped to their provider. */
  modelAliases?: ReadonlyMap<string, string>;
  catalogVerifiedProvider: string | null;
  catalogVerifiedModel?: boolean;
  /** No explicit slot (including a same-family replacement) survived catalog resolution. */
  configuredModelsMissing?: boolean;
  status: MemberResolutionStatus;
  fallbackReason: string | null;
  swarmProviderOverridden?: boolean;
  swarmPoolTrimmed?: boolean;
}

interface PreferredPoolTarget {
  provider: string;
  modelIds: string[];
  thinkingIds: string[];
  allowHighCost?: boolean;
}

interface RolePreferences {
  providers: string[];
  preferredPoolTargets?: PreferredPoolTarget[];
  preferredModelsByProvider?: Record<string, string[]>;
  modelIds: string[];
  thinkingIds: string[];
}

const ROLE_ALIASES: Record<string, string> = {
  ui: "frontend",
  design: "frontend",
  architect: "advisor",
  consultant: "advisor",
  "second-opinion": "advisor",
  ops: "devops",
  sre: "devops",
  deploy: "devops",
  release: "devops",
  infra: "devops",
  review: "reviewer",
  audit: "reviewer",
  research: "explorer",
  recon: "explorer",
  modeling: "modeler",
  geometry: "modeler",
  cad: "modeler",
  "3d-modeler": "modeler",
  shading: "lookdev",
  lighting: "lookdev",
  material: "lookdev",
  render: "lookdev",
  renderer: "lookdev",
  "visual-advisor": "art-director",
  "art-review": "art-director",
  director: "art-director",
  "tech-artist": "exporter",
  export: "exporter",
  "asset-qa": "exporter",
  packaging: "exporter",
  rigging: "rigger",
  animation: "rigger",
  animator: "rigger",
  reference: "concept",
  moodboard: "concept",
  "concept-art": "concept",
  "blender-scout": "scene-scout",
  "asset-scout": "scene-scout",
};

const CODEX_ASTRA_MODEL_IDS = ["gpt-6.3-astra", "auto/gpt-6.3-astra"];
const CODEX_SOL_MODEL_IDS = ["gpt-6.2-sol", "auto/gpt-6.2-sol"];
const CODEX_LIGHT_FIRST_MODEL_IDS = [
  "gpt-6-luna", "auto/gpt-6-luna", "gpt-6.1-terra", "auto/gpt-6.1-terra",
  ...CODEX_SOL_MODEL_IDS, ...CODEX_ASTRA_MODEL_IDS,
];
const ANTIGRAVITY_HELIUM_MODEL_IDS = ["gemini-helium", "gemini-4-helium"];
const ANTIGRAVITY_LIGHT_MODEL_IDS = [...ANTIGRAVITY_HELIUM_MODEL_IDS, "gemini-4-argon"];
const LIGHT_MODEL_IDS_BY_PROVIDER = {
  antigravity: ANTIGRAVITY_LIGHT_MODEL_IDS,
  claude: ["claude-haiku"],
};

const CODEX_MAIN_PREFERENCES: RolePreferences = {
  providers: ["codex", "claude", "antigravity"],
  modelIds: [...CODEX_ASTRA_MODEL_IDS, ...CODEX_SOL_MODEL_IDS],
  thinkingIds: ["xhigh", "high", "medium"],
};

const VISUAL_PREFERENCES: RolePreferences = {
  providers: ["antigravity", "claude", "codex"],
  modelIds: ["gemini-4-neon", "gemini-4-carbon"],
  thinkingIds: ["high", "medium"],
};

const LOOKDEV_PREFERENCES: RolePreferences = {
  providers: ["codex", "antigravity", "claude"],
  preferredPoolTargets: [
    {
      provider: "codex",
      modelIds: [...CODEX_ASTRA_MODEL_IDS, ...CODEX_SOL_MODEL_IDS],
      thinkingIds: ["xhigh", "high", "medium"],
    },
    {
      provider: "antigravity",
      modelIds: ["gemini-4-neon", "gemini-4-carbon"],
      thinkingIds: ["high", "medium"],
    },
  ],
  modelIds: [...CODEX_MAIN_PREFERENCES.modelIds, "gemini-4-neon", "gemini-4-carbon"],
  thinkingIds: ["xhigh", "high", "medium"],
};

const ADVISOR_PREFERENCES: RolePreferences = {
  providers: ["codex", "antigravity", "claude"],
  preferredPoolTargets: [
    {
      provider: "codex",
      modelIds: [...CODEX_ASTRA_MODEL_IDS, "gpt-6.2-astra", "auto/gpt-6.2-astra"],
      thinkingIds: ["max", "xhigh", "high"],
      allowHighCost: true,
    },
    { provider: "antigravity", modelIds: ["gemini-4-carbon"], thinkingIds: ["high", "medium"] },
  ],
  modelIds: ["gemini-4-carbon", "gemini-4-neon", ...CODEX_MAIN_PREFERENCES.modelIds],
  thinkingIds: ["xhigh", "high", "medium"],
};

const DEVOPS_PREFERENCES: RolePreferences = {
  providers: ["codex", "claude", "antigravity"],
  preferredPoolTargets: [
    {
      provider: "antigravity",
      modelIds: ANTIGRAVITY_HELIUM_MODEL_IDS,
      thinkingIds: ["high", "medium", "low"],
    },
    {
      provider: "codex",
      modelIds: [...CODEX_ASTRA_MODEL_IDS, ...CODEX_SOL_MODEL_IDS],
      thinkingIds: ["medium", "high", "xhigh"],
    },
  ],
  modelIds: [...ANTIGRAVITY_HELIUM_MODEL_IDS, ...CODEX_ASTRA_MODEL_IDS, ...CODEX_SOL_MODEL_IDS],
  thinkingIds: ["medium", "high", "xhigh"],
};

const EXPORTER_PREFERENCES: RolePreferences = {
  providers: ["codex", "claude", "antigravity"],
  preferredModelsByProvider: LIGHT_MODEL_IDS_BY_PROVIDER,
  modelIds: [...CODEX_LIGHT_FIRST_MODEL_IDS, ...ANTIGRAVITY_LIGHT_MODEL_IDS],
  thinkingIds: ["high", "medium", "xhigh"],
};

const EXPLORER_PREFERENCES: RolePreferences = {
  providers: ["antigravity", "claude", "codex"],
  preferredModelsByProvider: { ...LIGHT_MODEL_IDS_BY_PROVIDER, codex: CODEX_LIGHT_FIRST_MODEL_IDS },
  modelIds: [...ANTIGRAVITY_LIGHT_MODEL_IDS, ...CODEX_LIGHT_FIRST_MODEL_IDS],
  thinkingIds: ["medium", "low", "high"],
};

const ROLE_PREFERENCES: Record<string, RolePreferences> = {
  backend: CODEX_MAIN_PREFERENCES,
  frontend: VISUAL_PREFERENCES,
  advisor: ADVISOR_PREFERENCES,
  devops: DEVOPS_PREFERENCES,
  reviewer: CODEX_MAIN_PREFERENCES,
  qa: CODEX_MAIN_PREFERENCES,
  explorer: EXPLORER_PREFERENCES,
  modeler: CODEX_MAIN_PREFERENCES,
  lookdev: LOOKDEV_PREFERENCES,
  "art-director": ADVISOR_PREFERENCES,
  exporter: EXPORTER_PREFERENCES,
  rigger: CODEX_MAIN_PREFERENCES,
  concept: VISUAL_PREFERENCES,
  "scene-scout": EXPLORER_PREFERENCES,
};

const DEFAULT_PREFERENCES: RolePreferences = {
  providers: ["codex", "claude", "antigravity"],
  modelIds: [],
  thinkingIds: ["xhigh", "high", "medium"],
};
const RETIRED_ANTIGRAVITY_MODEL = /gemini-3\.8-flash|gemini(?:-\d+(?:\.\d+)*)?-hydrogen/i;

export function isHighCostModelId(modelId: string): boolean {
  if (/fable/i.test(modelId)) return true;
  if (!/astra/i.test(modelId)) return false;
  const parsed = parseModelVersion(splitModelId(modelId).name);
  return !parsed || compareModelVersions(parsed.version, [6, 3]) < 0;
}

function canonicalProvider(provider: string): string {
  return provider.trim().toLowerCase();
}

export function findSelectableModel<Model extends Pick<ProviderCatalogModel, "id" | "aliases" | "isSelectable">>(
  models: readonly Model[], modelId: string,
): Model | undefined {
  // The host can publish an unselectable compatibility row with the alias as its ID.
  const exact = models.find(model => model.isSelectable !== false && model.id === modelId);
  if (exact) return exact;
  if (!modelId) return;
  let match: Model | undefined;
  for (const model of models) {
    if (model.isSelectable === false || !model.aliases?.includes(modelId)) continue;
    if (match && match.id !== model.id) return;
    match = model;
  }
  return match;
}

export function selectableModelAliases(models: readonly ProviderCatalogModel[], model: ProviderCatalogModel): string[] {
  return model.aliases?.filter(alias => alias !== model.id && findSelectableModel(models, alias)?.id === model.id) ?? [];
}

function poolAliases(pool: readonly ResolvedModelSpec[], providers: readonly ProviderCatalogEntry[]) {
  const aliases = new Map<string, string>();
  for (const spec of pool) {
    const provider = canonicalProvider(spec.provider);
    const entry = providers.find(item => isReady(item) && canonicalProvider(item.provider) === provider);
    if (!entry) continue;
    const model = findSelectableModel(entry.models, spec.model);
    if (!model) continue;
    for (const alias of selectableModelAliases(entry.models, model)) {
      aliases.set(`${provider}/${alias}`, spec.model);
    }
  }
  return aliases.size ? aliases : undefined;
}

export function isAntigravityNativeModel(model: Pick<ProviderCatalogModel, "id">): boolean {
  return /gemini/i.test(model.id) && !RETIRED_ANTIGRAVITY_MODEL.test(model.id) && !/claude/i.test(model.id);
}

function splitModelId(id: string) {
  const nameStart = id.lastIndexOf("/") + 1;
  return { prefix: id.slice(0, nameStart), name: id.slice(nameStart) };
}

function parseModelVersion(name: string) {
  const withoutDate = name.replace(/-(?:19|20)\d{2}(?:\d{4}|-\d{2}-\d{2})$/, "");
  const match = /^([a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*)-(\d+(?:[.-]\d+)*)(?:-([a-z][a-z0-9]*(?:-[a-z0-9]+)*))?$/i.exec(withoutDate);
  if (!match) return;
  const [, head, digits, tail] = match;
  const version = digits.split(/[.-]/).map(Number);
  if (!version.every(Number.isSafeInteger)) return;
  return { family: tail ? `${head}:${tail}` : head, version };
}

function compareModelVersions(left: readonly number[], right: readonly number[]): number {
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

function isStandardRoute(prefix: string): boolean {
  return prefix === "" || prefix === "auto/";
}

function findPreferredModel<Model extends Pick<ProviderCatalogModel, "id">>(
  models: readonly Model[], preferredId: string, purpose: "automatic" | "explicit-fallback" = "automatic",
): Model | undefined {
  const preferred = splitModelId(preferredId);
  const preferredVersion = parseModelVersion(preferred.name);
  if (purpose === "explicit-fallback" && !preferredVersion) return;
  const standardPreference = isStandardRoute(preferred.prefix);
  let best: { model: Model; version: number[]; routePriority: number; matchPriority: number } | undefined;
  for (const model of models) {
    const { prefix, name } = splitModelId(model.id);
    const samePrefix = prefix === preferred.prefix;
    if (!samePrefix && !(isStandardRoute(prefix) && (standardPreference || purpose === "explicit-fallback"))) continue;

    const parsed = preferredVersion && parseModelVersion(name);
    if (preferredVersion ? parsed?.family !== preferredVersion.family : name !== preferred.name) continue;
    const version = parsed?.version ?? [];
    // A custom explicit route takes precedence over standard routes, even on an older version.
    const routePriority = !standardPreference && !samePrefix ? 1 : 0;
    const matchPriority = model.id === preferredId ? 0 : samePrefix ? 1 : 2;
    if (!best || (routePriority - best.routePriority || compareModelVersions(best.version, version) ||
      matchPriority - best.matchPriority) < 0) {
      best = { model, version, routePriority, matchPriority };
    }
  }
  return best?.model;
}

type CatalogDefaultModel = Pick<ProviderCatalogModel, "id" | "isSelectable" | "isDefault">;
type CatalogModels<Model> = { provider: string; models?: readonly Model[] };

function catalogDefaultCandidates<Model extends CatalogDefaultModel>(entry: CatalogModels<Model>, excludeHighCost: boolean): Model[] {
  const antigravity = canonicalProvider(entry.provider) === "antigravity";
  return (entry.models ?? []).filter((model) =>
    model.isSelectable !== false && !RETIRED_ANTIGRAVITY_MODEL.test(model.id) &&
    (!antigravity || isAntigravityNativeModel(model)) && (!excludeHighCost || !isHighCostModelId(model.id)));
}

function findCatalogPreference<Model extends CatalogDefaultModel>(models: readonly Model[], preferredIds: readonly string[]): Model | undefined {
  for (const preferredId of preferredIds) {
    const match = findPreferredModel(models, preferredId);
    if (match) return match;
  }
}

export function pickCatalogDefaultModel<Model extends CatalogDefaultModel>(
  entry: CatalogModels<Model> | undefined,
  { preferredIds = [], excludeHighCost = false }: { preferredIds?: readonly string[]; excludeHighCost?: boolean } = {},
): Model | undefined {
  if (!entry) return;
  const pool = catalogDefaultCandidates(entry, excludeHighCost);
  return findCatalogPreference(pool, preferredIds) ?? pool.find((model) => model.isDefault) ?? pool[0];
}

export function getCatalogControlDefaults(
  spec: Pick<ResolvedModelSpec, "provider" | "model">,
  providers: readonly ProviderCatalogEntry[],
): Readonly<Record<string, FeatureValue>> | undefined {
  const entry = providers.find((item) => isReady(item) && canonicalProvider(item.provider) === canonicalProvider(spec.provider));
  if (!entry) return;
  const model = findSelectableModel(entry.models, spec.model);
  if (!model || pickCatalogDefaultModel(entry)?.id !== model.id) return;
  return Object.fromEntries(entry.controls.flatMap(({ key, defaultValue }) =>
    defaultValue === undefined ? [] : [[key, defaultValue] as const]));
}

function chooseOption(options: readonly { id: string; isDefault?: boolean }[], preferred: readonly string[], fallback: string): string {
  for (const id of preferred) if (options.some((option) => option.id === id)) return id;
  return options.find((option) => option.isDefault)?.id ?? options[0]?.id ?? fallback;
}

function hasDefaultServiceTier(controls: readonly ProviderCatalogControl[]): boolean {
  return controls.some((control) => control.type === "select" && control.key === "service_tier" && control.choices.some((choice) => choice.value === "default"));
}

function isReady(entry: ProviderCatalogEntry): boolean {
  return entry.enabled && entry.status === "ready";
}

function chooseEntry(preferences: RolePreferences, providers: readonly ProviderCatalogEntry[]): ProviderCatalogEntry | null {
  const available = providers.filter((entry) => isReady(entry) &&
    pickCatalogDefaultModel(entry, { excludeHighCost: true }) !== undefined);
  let fallback: ProviderCatalogEntry | undefined;
  for (const preferredProvider of preferences.providers) {
    const entry = available.find((candidate) => canonicalProvider(candidate.provider) === preferredProvider);
    if (!entry) continue;
    const ids = preferences.preferredModelsByProvider?.[preferredProvider];
    if (!ids || findCatalogPreference(catalogDefaultCandidates(entry, true), ids)) return entry;
    // Try the next provider's lightweight models before using a regular default.
    fallback ??= entry;
  }
  return fallback ?? available[0] ?? null;
}

function canonicalRole(roleId: string): string {
  const key = roleId.trim().toLowerCase();
  return ROLE_ALIASES[key] ?? key;
}

function resolveCatalogModel(entry: ProviderCatalogEntry, model: ProviderCatalogModel, thinkingIds: readonly string[]): ResolvedModelSpec {
  return {
    provider: entry.provider,
    model: model.id,
    thinkingOptionId: chooseOption(model.thinkingOptions, thinkingIds, model.defaultThinkingOptionId ?? ""),
    modeId: "",
    features: hasDefaultServiceTier(entry.controls) ? { service_tier: "default" } : {},
  };
}

function resolvePoolTarget(
  target: PreferredPoolTarget,
  providers: readonly ProviderCatalogEntry[],
  preferredThinking: string | undefined,
  excludeHighCost: boolean,
): ResolvedModelSpec | null {
  const entry = providers.find((candidate) => canonicalProvider(candidate.provider) === target.provider && isReady(candidate));
  if (!entry) return null;
  const model = findCatalogPreference(catalogDefaultCandidates(entry, excludeHighCost), target.modelIds);
  if (!model) return null;
  const thinkingIds = preferredThinking ? [preferredThinking, ...target.thinkingIds] : target.thinkingIds;
  return resolveCatalogModel(entry, model, thinkingIds);
}

function resolvePreferredPool(member: TeamMember, providers: readonly ProviderCatalogEntry[]): ResolvedModelSpec[] {
  const targets = ROLE_PREFERENCES[canonicalRole(member.roleId)]?.preferredPoolTargets ?? [];
  const pool: ResolvedModelSpec[] = [];
  for (const target of targets) {
    const spec = resolvePoolTarget(target, providers, member.thinkingOptionId, !target.allowHighCost);
    if (!spec) continue;
    pool.push(spec);
    if (hasAutoModelOverride(member)) break;
  }
  return pool;
}

export function resolveRoleFromCatalog(
  roleId: string,
  providers: readonly ProviderCatalogEntry[],
  options: { preferredThinking?: string } = {},
): ResolvedModelSpec | null {
  const role = canonicalRole(roleId);
  const preferences = ROLE_PREFERENCES[role] ?? DEFAULT_PREFERENCES;
  for (const target of preferences.preferredPoolTargets ?? []) {
    // Only a member's automatic pool can opt into legacy high-cost Astra.
    const spec = resolvePoolTarget(target, providers, options.preferredThinking, true);
    if (spec) return spec;
  }
  const entry = chooseEntry(preferences, providers);
  if (!entry) return null;
  const modelIds = preferences.preferredModelsByProvider?.[canonicalProvider(entry.provider)] ?? preferences.modelIds;
  const model = pickCatalogDefaultModel(entry, { preferredIds: modelIds, excludeHighCost: true });
  if (!model) return null;
  return resolveCatalogModel(entry, model, options.preferredThinking ? [options.preferredThinking, ...preferences.thinkingIds] : preferences.thinkingIds);
}

function sanitizeExplicitFeatures(features: ResolvedModelSpec["features"], entry: ProviderCatalogEntry, modelId: string) {
  // The controls belong to the model the catalog queried.
  if (pickCatalogDefaultModel(entry)?.id !== modelId) return features;
  return Object.fromEntries(Object.entries(features).filter(([key, value]) => {
    const control = entry.controls.find((item) => item.key === key);
    if (!control) return true;
    return control.type === "toggle" ? typeof value === "boolean" : control.choices.some((choice) => choice.value === value);
  }));
}

interface MemberResolutionOptions {
  catalogFresh?: boolean;
  /** Swarm can retain a confirmed miss when the host omits a provider's model list. */
  knownMissingModels?: ReadonlySet<string>;
  onModelChecked?: (key: string, available: boolean) => void;
}

function resolveExplicitModel(
  spec: ResolvedModelSpec, providers: readonly ProviderCatalogEntry[], options: MemberResolutionOptions,
): {
  spec: ResolvedModelSpec; fallbackReason: string | null;
} | null {
  const key = options.knownMissingModels || options.onModelChecked ? modelSpecKey(spec) : undefined;
  const knownMissing = key !== undefined && options.knownMissingModels?.has(key);
  if (providers.length === 0) return knownMissing ? null : { spec, fallbackReason: null };
  const entry = providers.find((candidate) => canonicalProvider(candidate.provider) === canonicalProvider(spec.provider) && isReady(candidate));
  if (!entry) return null;
  const direct = findSelectableModel(entry.models, spec.model);
  const model = direct ?? findPreferredModel(
    entry.models.filter(({ isSelectable }) => isSelectable !== false), spec.model, "explicit-fallback",
  );
  if (entry.models.length && options.catalogFresh !== false) {
    if (key !== undefined && hasConcreteProviderModel(spec)) options.onModelChecked?.(key, !!direct);
  }
  if (!model && (entry.models.length > 0 || knownMissing)) return null;
  const modelId = model?.id ?? spec.model;
  const replaced = !direct && !!model;
  const validThinking = !model || model.defaultThinkingOptionId === spec.thinkingOptionId ||
    model.thinkingOptions.some(({ id }) => id === spec.thinkingOptionId);
  return {
    spec: {
      ...spec,
      provider: entry.provider,
      model: modelId,
      thinkingOptionId: validThinking ? spec.thinkingOptionId : "",
      modeId: !replaced && entry.modes.some(({ id }) => id === spec.modeId) ? spec.modeId : "",
      features: sanitizeExplicitFeatures(spec.features, entry, modelId),
    },
    fallbackReason: replaced
      ? `Configured model ${spec.model} is unavailable in provider ${entry.provider}. Selected ${modelId} from the same model family.`
      : null,
  };
}

function modelSpecKey(spec: ResolvedModelSpec): string {
  return JSON.stringify([canonicalProvider(spec.provider), spec.model]);
}

export function hasConcreteProviderModel(spec: Pick<ResolvedModelSpec, "provider" | "model">, modelVerified?: boolean): boolean {
  const provider = spec.provider?.trim();
  const model = spec.model?.trim();
  const placeholder = /^(?:<|fallback-caller$)/i;
  if (!provider || provider.toLowerCase() === AUTO_PROVIDER || placeholder.test(provider)) return false;
  if (!model || placeholder.test(model)) return false;
  // Some hosts expose a selectable model literally named "auto".
  return model.toLowerCase() !== AUTO_PROVIDER || modelVerified === true;
}

export function isCatalogModelVerified(spec: ResolvedModelSpec | undefined, providers: readonly ProviderCatalogEntry[]): boolean {
  if (!spec) return false;
  const provider = canonicalProvider(spec.provider);
  return providers.some(entry => isReady(entry) && canonicalProvider(entry.provider) === provider &&
    !!findSelectableModel(entry.models, spec.model));
}

function isSwarmConcreteSpec(spec: ResolvedModelSpec, providers: readonly ProviderCatalogEntry[]): boolean {
  return hasConcreteProviderModel(spec, isCatalogModelVerified(spec, providers)) &&
    TeamMemberSchema.shape.features.safeParse(spec.features).success;
}

function verifiedPoolProvider(pool: readonly ResolvedModelSpec[], providers: readonly ProviderCatalogEntry[]): string | null {
  const primary = pool[0];
  if (!primary) return null;
  const provider = canonicalProvider(primary.provider);
  return providers.some(entry => isReady(entry) && canonicalProvider(entry.provider) === provider) ? primary.provider : null;
}

function resolveBaseTeamMember<Configured extends TeamMember>(
  member: Configured,
  providers: readonly ProviderCatalogEntry[],
  fallbackProvider: string | null | undefined,
  resolution: MemberResolutionOptions,
): ResolvedTeamMember<Configured> {
  let configuredModelsMissing = false;
  function withPool(
    resolvedPool: ResolvedModelSpec[],
    status: MemberResolutionStatus,
    fallbackReason: string | null = null,
    fallback?: Partial<ResolvedModelSpec>,
  ): ResolvedTeamMember<Configured> {
    return {
      member: {
        ...member, ...(resolvedPool[0] ?? fallback),
        additionalModels: resolvedPool.slice(1), maxConcurrency: getMemberMaxConcurrency(member),
      },
      configured: member,
      resolvedPool,
      modelAliases: poolAliases(resolvedPool, providers),
      catalogVerifiedProvider: verifiedPoolProvider(resolvedPool, providers),
      catalogVerifiedModel: isCatalogModelVerified(resolvedPool[0], providers),
      ...(configuredModelsMissing && { configuredModelsMissing }),
      status,
      fallbackReason,
    };
  }

  const options = { preferredThinking: member.thinkingOptionId || undefined };
  const callerProvider = fallbackProvider?.trim();
  if (canonicalProvider(member.provider) === AUTO_PROVIDER) {
    const pool = resolvePreferredPool(member, providers);
    if (pool.length) return withPool(pool, "auto-matched");
    const resolved = resolveRoleFromCatalog(member.roleId, providers, options);
    if (resolved) return withPool([resolved], "auto-matched");
    if (callerProvider) {
      return withPool([], "fallback-caller",
        `No ready catalog model matched role ${member.roleId}. Select an available model for the caller provider ${callerProvider}.`,
        { provider: callerProvider, model: "", thinkingOptionId: "", modeId: "", features: {} });
    }
    return withPool([], "unresolved", `No ready provider model matched role ${member.roleId}.`, { modeId: "" });
  }

  const slots = getMemberModelSpecs(member).map(spec => resolveExplicitModel(spec, providers, resolution)).filter(slot => slot !== null);
  // Reserve exact matches before considering replacements in configured order.
  const exactModels = new Set(slots.filter(({ fallbackReason }) => !fallbackReason).map(({ spec }) => modelSpecKey(spec)));
  const seenModels = new Set<string>();
  const readyPool: ResolvedModelSpec[] = [];
  const fallbackReasons: string[] = [];
  for (const { spec, fallbackReason } of slots) {
    const key = modelSpecKey(spec);
    if (seenModels.has(key) || (fallbackReason && exactModels.has(key))) continue;
    seenModels.add(key);
    if (fallbackReason) fallbackReasons.push(fallbackReason);
    readyPool.push(spec);
  }
  if (fallbackReasons.length > 0) return withPool(readyPool, "fallback-host", fallbackReasons.join(" "));
  if (readyPool.length > 0) return withPool(readyPool, "explicit");
  configuredModelsMissing = hasConcreteProviderModel(member);
  const entry = providers.find((candidate) => canonicalProvider(candidate.provider) === canonicalProvider(member.provider) && isReady(candidate));
  const sameProvider = entry ? resolveRoleFromCatalog(member.roleId, [entry], options) : null;
  const resolved = sameProvider ?? resolveRoleFromCatalog(member.roleId, providers, options);
  if (resolved) {
    return withPool([resolved], "fallback-host", sameProvider
      ? `Configured model ${member.model} is unavailable in provider ${member.provider}. Selected an available model from the same provider.`
      : `No configured model is available. Selected an available provider and model from the host catalog.`);
  }
  if (callerProvider) {
    return withPool([], "fallback-caller",
      `No configured model or host catalog fallback is available. Select an available model for the caller provider ${callerProvider}.`,
      { provider: callerProvider, model: "", thinkingOptionId: "", modeId: "", features: {} });
  }
  return withPool([], "unresolved", `Configured provider ${member.provider} and model ${member.model} are unavailable.`, { modeId: "" });
}

function resolveSwarmCatalogPool(member: TeamMember, catalog: readonly ProviderCatalogEntry[]): ResolvedModelSpec[] {
  // A catalog may itself list a placeholder as the default ahead of a selectable model.
  const providers = catalog.filter(isReady).map(entry => ({
    ...entry,
    models: entry.models.filter(model => model.isSelectable !== false &&
      hasConcreteProviderModel({ provider: entry.provider, model: model.id }, true)),
  }));
  const preferred = resolvePreferredPool(member, providers);
  if (preferred.length) return preferred;
  const preferredThinking = member.thinkingOptionId || undefined;
  const roleModel = resolveRoleFromCatalog(member.roleId, providers, { preferredThinking });
  if (roleModel) return [roleModel];
  // An explicit Swarm override may opt into a catalog with only high-cost models.
  for (const entry of providers) {
    const model = pickCatalogDefaultModel(entry, { excludeHighCost: false });
    if (model) return [resolveCatalogModel(entry, model, preferredThinking ? [preferredThinking] : [])];
  }
  return [];
}

export function resolveTeamMember<Configured extends TeamMember>(
  member: Configured,
  providers: readonly ProviderCatalogEntry[],
  fallbackProvider?: string | null,
  swarmMode?: ResolvedSwarmModeState | null,
  options: MemberResolutionOptions = {},
): ResolvedTeamMember<Configured> {
  const { catalogFresh = true } = options;
  const base = resolveBaseTeamMember(member, providers, fallbackProvider, options);
  // An earlier catalog can resolve the normal model, but cannot authorize scoped Swarm.
  const original = catalogFresh ? base : { ...base, catalogVerifiedProvider: null };
  if (!swarmMode?.active) return original;

  function withPool(resolvedPool: ResolvedModelSpec[]): ResolvedTeamMember<Configured> {
    return {
      ...base,
      member: { ...base.member, ...resolvedPool[0], additionalModels: resolvedPool.slice(1) },
      resolvedPool,
      modelAliases: poolAliases(resolvedPool, providers),
      catalogVerifiedProvider: catalogFresh ? verifiedPoolProvider(resolvedPool, providers) : null,
      catalogVerifiedModel: isCatalogModelVerified(resolvedPool[0], providers),
    };
  }

  const concretePool = base.resolvedPool.filter(spec => isSwarmConcreteSpec(spec, providers));
  if (catalogFresh && providers.length && shouldOverrideMemberProviderForSwarm(swarmMode)) {
    const matchingPool = concretePool.filter(spec => isProviderIncludedInSwarm(spec.provider, swarmMode));
    const resolvedPool = matchingPool.length ? matchingPool : resolveSwarmCatalogPool(
      member, providers.filter(entry => isProviderIncludedInSwarm(entry.provider, swarmMode)),
    );
    if (resolvedPool.length) {
      // Explicit provider overrides authorize a catalog choice even without a matching configured slot.
      delete base.configuredModelsMissing;
      const switchedPrimary = resolvedPool[0] !== base.resolvedPool[0];
      if (!switchedPrimary && resolvedPool.length === base.resolvedPool.length) return base;
      return {
        ...withPool(resolvedPool),
        status: matchingPool.length ? base.status : "auto-matched",
        fallbackReason: matchingPool.length ? base.fallbackReason : null,
        ...(switchedPrimary ? { swarmProviderOverridden: true } : { swarmPoolTrimmed: true }),
      };
    }
  }

  // Ordinary candidate promotion is not a provider override.
  if (!concretePool.length) return { ...base, catalogVerifiedProvider: null };
  return concretePool[0] === base.resolvedPool[0] ? original : withPool(concretePool);
}

export function resolvePresetMembers(
  preset: TeamPreset,
  providers: readonly ProviderCatalogEntry[],
  fallbackProvider?: string | null,
  swarmMode?: ResolvedSwarmModeState | null,
  options?: MemberResolutionOptions,
) {
  const resolved = preset.members.map(member => resolveTeamMember(member, providers, fallbackProvider, swarmMode, options));
  return { preset, resolved };
}

export function summarizeResolvedMember(
  resolved: ResolvedTeamMember, overriddenInSession = false, swarmMode?: ResolvedSwarmModeState,
): ResolvedMemberSummary {
  return {
    memberId: resolved.configured.id,
    roleId: resolved.configured.roleId,
    status: resolved.status,
    configuredProvider: resolved.configured.provider,
    configuredModel: resolved.configured.model,
    provider: resolved.member.provider,
    model: resolved.member.model,
    thinkingOptionId: resolved.member.thinkingOptionId,
    modeId: resolved.member.modeId,
    features: resolved.member.features,
    poolModels: resolved.resolvedPool,
    baseMaxConcurrency: getMemberMaxConcurrency(resolved.configured),
    maxConcurrency: resolveEffectiveMemberConcurrency(resolved.configured, swarmMode, resolved.catalogVerifiedProvider),
    fallbackReason: resolved.fallbackReason,
    overriddenInSession,
    ...(resolved.catalogVerifiedProvider !== null ? { swarmProviderVerified: true } : {}),
    ...(resolved.swarmProviderOverridden === true ? { swarmProviderOverridden: true } : {}),
    ...(resolved.swarmPoolTrimmed === true ? { swarmPoolTrimmed: true } : {}),
  };
}
