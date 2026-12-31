import {
  useRpc,
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  FlatList,
  Icon,
  Modal,
  SettingsCard,
  SettingsRow,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  findSelectableModel,
  pickCatalogDefaultModel,
  resolveRoleFromCatalog,
  resolveTeamMember,
} from "../shared/catalog-defaults.ts";
import {
  getProviderControlsRpc,
  type ProviderCatalogControl,
  type ProviderCatalogEntry,
  type ProviderCatalogModel,
} from "../shared/contracts.ts";
import { TEAM_MANAGER_ICON } from "../shared/icon.ts";
import {
  AUTO_PROVIDER,
  getMemberMaxConcurrency,
  MAX_MEMBER_CONCURRENCY,
  TeamMemberSchema,
  type FeatureValue,
  type MemberModelSpec,
  type TeamMember,
} from "../shared/settings.ts";
import { getAccentTextColor } from "./accent-text.ts";
import { messages } from "./messages.ts";
import { ModelPoolPillsList } from "./model-spec-pills.tsx";
import {
  MEMBER_CONCURRENCY_PRESETS,
  parseMemberConcurrencyInput,
  shouldResetMemberEditorDraft,
} from "./settings-layout-model.ts";
import {
  applyModelSelectionToSlot,
  buildModelPickerItems,
  filterModelPickerItems,
  findNextCandidateSpec,
  generateUniqueId,
  hasDuplicatePoolModel,
  isValidRoleId,
  localizeModeLabel,
  localizeProviderControl,
  localizeThinkingLabel,
  MAX_MODEL_POOL_SIZE,
  promotePoolSlotToPrimary,
  removePoolSlot,
  resolveCatalogModelLabel,
  shouldApplyModelPickerSelection,
  shouldUseModelPicker,
  slugifyIdentifier,
  type ModelPickerItem,
} from "./team-state.ts";

type Str = string;
type Bool = boolean;
type NullableStr = Str | null;
type FeatureMap = Record<Str, FeatureValue>;
type FeatureDefaultMap = Record<Str, FeatureValue | null>;
type ControlList = readonly ProviderCatalogControl[];
type AsyncSaveResult = Promise<Bool>;

interface MemberDraft {
  readonly id: Str;
  readonly roleId: Str;
  readonly name: Str;
  readonly enabled: Bool;
  readonly maxConcurrency: number;
  readonly provider: Str;
  readonly model: Str;
  readonly thinkingOptionId: Str;
  readonly modeId: Str;
  readonly features: FeatureMap;
  readonly additionalModels: MemberModelSpec[];
  readonly responsibilities: Str;
  readonly rolePrompt: Str;
}

interface ModelPickerTarget {
  readonly slotIndex: number;
  readonly provider: Str;
}

export interface MemberEditorModalProps {
  readonly open: Bool;
  readonly initialMember: TeamMember | null;
  readonly existingMembers: readonly TeamMember[];
  readonly providers: readonly ProviderCatalogEntry[];
  readonly theme: PluginSurfaceProps["theme"];
  readonly layout: PluginSurfaceProps["layout"];
  readonly onClose: () => void;
  readonly onSave: (member: TeamMember) => AsyncSaveResult;
}

const EMPTY_OPTION_VALUE = "__default__";

function cloneSpec(spec: MemberModelSpec): MemberModelSpec {
  return {
    provider: spec.provider,
    model: spec.model,
    thinkingOptionId: spec.thinkingOptionId,
    modeId: spec.modeId,
    features: { ...spec.features },
  };
}

function formatShortModelLabel(modelId: Str): Str {
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  const slashIdx = trimmed.lastIndexOf("/");
  return slashIdx >= 0 && slashIdx < trimmed.length - 1
    ? trimmed.slice(slashIdx + 1)
    : trimmed;
}

function isModelSelectable(model: ProviderCatalogModel): Bool {
  return (model as ProviderCatalogModel & { readonly isSelectable?: Bool }).isSelectable !== false;
}

function getSelectableModels(entry: ProviderCatalogEntry | undefined): ProviderCatalogModel[] {
  if (!entry) return [];
  return entry.models.filter(isModelSelectable);
}

function pickDefaultModel(entry: ProviderCatalogEntry | undefined): ProviderCatalogModel | undefined {
  return (
    pickCatalogDefaultModel(entry, { excludeHighCost: true }) ??
    pickCatalogDefaultModel(entry)
  );
}

function pickDefaultThinking(
  providerId: Str,
  model: ProviderCatalogModel | undefined,
): Str {
  if (
    providerId === "codex" &&
    model?.thinkingOptions.some((opt) => opt.id === "xhigh")
  ) {
    return "xhigh";
  }
  return model?.defaultThinkingOptionId ?? "";
}

function pickDefaultFeatures(entry: ProviderCatalogEntry | undefined): FeatureMap {
  if (!entry) return {};
  const supportsDefaultServiceTier = entry.controls.some(
    (control) =>
      control.type === "select" &&
      control.key === "service_tier" &&
      control.choices.some((choice) => choice.value === "default"),
  );
  return supportsDefaultServiceTier ? { service_tier: "default" } : {};
}

function getDraftSlots(draft: MemberDraft): MemberModelSpec[] {
  return [
    {
      provider: draft.provider,
      model: draft.model,
      thinkingOptionId: draft.thinkingOptionId,
      modeId: draft.modeId,
      features: { ...draft.features },
    },
    ...draft.additionalModels.map(cloneSpec),
  ];
}

function applySlotsToDraft(
  draft: MemberDraft,
  slots: readonly MemberModelSpec[],
): MemberDraft {
  const primary = slots[0];
  if (!primary) return draft;
  return {
    ...draft,
    provider: primary.provider,
    model: primary.model,
    thinkingOptionId: primary.thinkingOptionId,
    modeId: primary.modeId,
    features: { ...primary.features },
    additionalModels: slots.slice(1).map(cloneSpec),
  };
}

function buildInitialDraft(
  initialMember: TeamMember | null,
): MemberDraft {
  if (initialMember) {
    return {
      id: initialMember.id,
      roleId: initialMember.roleId,
      name: initialMember.name,
      enabled: initialMember.enabled,
      maxConcurrency: getMemberMaxConcurrency(initialMember),
      provider: initialMember.provider,
      model: initialMember.model,
      thinkingOptionId: initialMember.thinkingOptionId,
      modeId: initialMember.modeId,
      features: { ...initialMember.features },
      additionalModels: (initialMember.additionalModels ?? []).map(cloneSpec),
      responsibilities: initialMember.responsibilities,
      rolePrompt: initialMember.rolePrompt,
    };
  }

  return {
    id: "",
    roleId: "",
    name: "",
    enabled: true,
    maxConcurrency: 1,
    provider: AUTO_PROVIDER,
    model: "",
    thinkingOptionId: "",
    modeId: "",
    features: {},
    additionalModels: [],
    responsibilities: "",
    rolePrompt: "",
  };
}

export function MemberEditorModal({
  open,
  initialMember,
  existingMembers,
  providers,
  theme,
  layout,
  onClose,
  onSave,
}: MemberEditorModalProps) {
  const { t, locale } = useTranslation(messages);
  const fetchProviderControls = useRpc(getProviderControlsRpc);

  const [draft, setDraft] = useState<MemberDraft>(() =>
    buildInitialDraft(initialMember),
  );
  const [maxConcurrencyInput, setMaxConcurrencyInput] = useState<Str>(() =>
    String(buildInitialDraft(initialMember).maxConcurrency),
  );
  const [activeSlotIndex, setActiveSlotIndex] = useState(0);
  const [roleIdTouched, setRoleIdTouched] = useState<Bool>(Boolean(initialMember));
  const [nameError, setNameError] = useState<NullableStr>(null);
  const [roleIdError, setRoleIdError] = useState<NullableStr>(null);
  const [providerError, setProviderError] = useState<NullableStr>(null);
  const [modelError, setModelError] = useState<NullableStr>(null);
  const [poolError, setPoolError] = useState<NullableStr>(null);

  const [controls, setControls] = useState<ControlList>([]);
  const [controlDefaults, setControlDefaults] = useState<FeatureDefaultMap>({});
  const [controlsLoading, setControlsLoading] = useState<Bool>(false);
  const [controlsError, setControlsError] = useState<NullableStr>(null);
  const [submitting, setSubmitting] = useState<Bool>(false);
  const [modelPickerTarget, setModelPickerTarget] =
    useState<ModelPickerTarget | null>(null);
  const [modelSearchQuery, setModelSearchQuery] = useState<Str>("");
  const controlsRequestRef = useRef(0);
  const lastControlsScopeRef = useRef("");
  const lastEditorStateRef = useRef<{
    readonly open: Bool;
    readonly memberId: NullableStr;
  }>({ open: false, memberId: null });

  const closeModelPicker = useCallback(() => {
    setModelPickerTarget(null);
    setModelSearchQuery("");
  }, []);

  const resetControlsState = useCallback(() => {
    controlsRequestRef.current += 1;
    lastControlsScopeRef.current = "";
    setControls([]);
    setControlDefaults({});
    setControlsError(null);
  }, []);

  useEffect(() => {
    const nextEditorState = {
      open,
      memberId: initialMember?.id ?? null,
    };
    const shouldReset = shouldResetMemberEditorDraft(
      lastEditorStateRef.current,
      nextEditorState,
    );
    lastEditorStateRef.current = nextEditorState;
    if (!shouldReset) return;
    const nextDraft = buildInitialDraft(initialMember);
    setDraft(nextDraft);
    setMaxConcurrencyInput(String(nextDraft.maxConcurrency));
    setActiveSlotIndex(0);
    setRoleIdTouched(Boolean(initialMember));
    setNameError(null);
    setRoleIdError(null);
    setProviderError(null);
    setModelError(null);
    setPoolError(null);
    resetControlsState();
    setSubmitting(false);
    closeModelPicker();
  }, [open, initialMember, resetControlsState, closeModelPicker]);

  const isAutoProvider = draft.provider === AUTO_PROVIDER;

  const allSlots = useMemo(() => getDraftSlots(draft), [draft]);
  const safeActiveIndex = isAutoProvider
    ? 0
    : Math.min(activeSlotIndex, Math.max(0, allSlots.length - 1));
  const activeSlot = allSlots[safeActiveIndex] ?? allSlots[0];
  const isMultiModelPool = !isAutoProvider && allSlots.length >= 2;
  const canAddCandidate = !isAutoProvider && allSlots.length < MAX_MODEL_POOL_SIZE;

  const updateActiveSlot = useCallback(
    (updater: (slot: MemberModelSpec, current: MemberDraft) => MemberModelSpec) => {
      setDraft((current) => {
        if (current.provider === AUTO_PROVIDER) {
          const updatedPrimary = updater(
            {
              provider: current.provider,
              model: current.model,
              thinkingOptionId: current.thinkingOptionId,
              modeId: current.modeId,
              features: { ...current.features },
            },
            current,
          );
          return {
            ...current,
            provider: updatedPrimary.provider,
            model: updatedPrimary.model,
            thinkingOptionId: updatedPrimary.thinkingOptionId,
            modeId: updatedPrimary.modeId,
            features: { ...updatedPrimary.features },
          };
        }
        const slots = getDraftSlots(current);
        const idx = Math.min(activeSlotIndex, Math.max(0, slots.length - 1));
        const nextSlot = updater(slots[idx], current);
        const nextSlots = slots.map((item, i) => (i === idx ? nextSlot : item));
        return applySlotsToDraft(current, nextSlots);
      });
    },
    [activeSlotIndex],
  );

  const autoResolvedPreview = useMemo(() => {
    if (!isAutoProvider) return null;
    const previewMember: TeamMember = {
      id: draft.id || "preview",
      roleId: draft.roleId.trim() || "custom",
      name: draft.name.trim() || "Role",
      enabled: draft.enabled,
      maxConcurrency: draft.maxConcurrency,
      provider: AUTO_PROVIDER,
      model: "",
      thinkingOptionId: draft.thinkingOptionId.trim(),
      modeId: "",
      features: {},
      additionalModels: [],
      responsibilities: "",
      rolePrompt: "",
    };
    return resolveTeamMember(previewMember, providers);
  }, [
    isAutoProvider,
    draft.id,
    draft.roleId,
    draft.name,
    draft.enabled,
    draft.maxConcurrency,
    draft.thinkingOptionId,
    providers,
  ]);

  const effectiveProviderId = isAutoProvider
    ? (autoResolvedPreview?.status === "auto-matched"
        ? autoResolvedPreview.member.provider
        : "")
    : activeSlot.provider;

  const effectiveModelId = isAutoProvider
    ? (autoResolvedPreview?.status === "auto-matched"
        ? autoResolvedPreview.member.model
        : "")
    : activeSlot.model;

  const selectedProviderEntry = useMemo(
    () => providers.find((item) => item.provider === effectiveProviderId),
    [providers, effectiveProviderId],
  );

  const selectableModels = useMemo(
    () => getSelectableModels(selectedProviderEntry),
    [selectedProviderEntry],
  );

  const useModelPicker = shouldUseModelPicker(
    isAutoProvider,
    selectableModels.length,
  );

  const isModelPickerOpen =
    open &&
    useModelPicker &&
    modelPickerTarget !== null &&
    modelPickerTarget.slotIndex === safeActiveIndex &&
    modelPickerTarget.provider === activeSlot.provider;

  useEffect(() => {
    if (modelPickerTarget === null) return;
    if (
      !open ||
      !useModelPicker ||
      modelPickerTarget.slotIndex !== safeActiveIndex ||
      modelPickerTarget.provider !== activeSlot.provider
    ) {
      closeModelPicker();
    }
  }, [
    open,
    useModelPicker,
    modelPickerTarget,
    safeActiveIndex,
    activeSlot.provider,
    closeModelPicker,
  ]);

  const selectedModelEntry = useMemo(
    () => findSelectableModel(selectableModels, effectiveModelId.trim()),
    [selectableModels, effectiveModelId],
  );

  useEffect(() => {
    if (!open || isAutoProvider || !activeSlot.provider.trim()) {
      lastControlsScopeRef.current = "";
      setControls([]);
      setControlDefaults({});
      setControlsLoading(false);
      setControlsError(null);
      return;
    }
    const scopeKey = `${safeActiveIndex}:${activeSlot.provider.trim().toLowerCase()}`;
    if (lastControlsScopeRef.current !== scopeKey) {
      lastControlsScopeRef.current = scopeKey;
      setControls([]);
      setControlDefaults({});
    }
    const reqId = controlsRequestRef.current + 1;
    controlsRequestRef.current = reqId;
    setControlsLoading(true);
    setControlsError(null);

    void fetchProviderControls({
      provider: activeSlot.provider,
      model: selectedModelEntry?.id ?? (activeSlot.model.trim() || undefined),
      modeId: activeSlot.modeId.trim() || undefined,
    })
      .then((result) => {
        if (controlsRequestRef.current !== reqId) return;
        setControls(result.controls);
        setControlDefaults(result.defaults);
        setControlsError(result.error);
      })
      .catch((error: unknown) => {
        if (controlsRequestRef.current !== reqId) return;
        setControls(selectedProviderEntry?.controls ?? []);
        setControlDefaults({});
        setControlsError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (controlsRequestRef.current === reqId) {
          setControlsLoading(false);
        }
      });
  }, [
    open,
    isAutoProvider,
    safeActiveIndex,
    activeSlot.provider,
    activeSlot.model,
    activeSlot.modeId,
    fetchProviderControls,
    selectedProviderEntry,
    selectedModelEntry,
  ]);

  const providerOptions = useMemo(() => {
    const concrete = providers.map((entry) => ({
      value: entry.provider,
      label:
        entry.enabled && entry.status === "ready"
          ? entry.label
          : t("memberModal.providerUnavailable", { label: entry.label }),
    }));
    const list =
      safeActiveIndex === 0
        ? [{ value: AUTO_PROVIDER, label: t("memberModal.providerAuto") }, ...concrete]
        : [...concrete];
    if (
      activeSlot.provider &&
      activeSlot.provider !== AUTO_PROVIDER &&
      !list.some((item) => item.value === activeSlot.provider)
    ) {
      list.push({
        value: activeSlot.provider,
        label: t("memberModal.providerUnavailable", { label: activeSlot.provider }),
      });
    }
    return list;
  }, [providers, safeActiveIndex, activeSlot.provider, t]);

  const modelPickerItems = useMemo(
    () =>
      buildModelPickerItems({
        selectableModels,
        activeSlotModel: activeSlot.model,
        activeSlotProvider: activeSlot.provider,
        allSlots,
        activeSlotIndex: safeActiveIndex,
        formatUnavailableLabel: (modelId) =>
          t("memberModal.modelUnavailable", { label: modelId }),
      }),
    [
      selectableModels,
      activeSlot.model,
      activeSlot.provider,
      allSlots,
      safeActiveIndex,
      t,
    ],
  );

  const filteredModelPickerItems = useMemo(
    () => filterModelPickerItems(modelPickerItems, modelSearchQuery),
    [modelPickerItems, modelSearchQuery],
  );

  const selectedModelLabel = useMemo(() => {
    const match = modelPickerItems.find((item) => item.isSelected);
    return (
      match?.label ??
      (activeSlot.model.trim() || t("memberModal.modelPlaceholder"))
    );
  }, [modelPickerItems, activeSlot.model, t]);

  const thinkingOptions = useMemo(() => {
    const base = [
      { value: EMPTY_OPTION_VALUE, label: t("memberModal.thinkingDefault") },
    ];
    const fromModel = (selectedModelEntry?.thinkingOptions ?? []).map((item) => ({
      value: item.id,
      label: localizeThinkingLabel(item.id, item.label || item.id, locale),
    }));
    const list = [...base, ...fromModel];
    if (
      activeSlot.thinkingOptionId &&
      !list.some((item) => item.value === activeSlot.thinkingOptionId)
    ) {
      list.push({
        value: activeSlot.thinkingOptionId,
        label: localizeThinkingLabel(
          activeSlot.thinkingOptionId,
          activeSlot.thinkingOptionId,
          locale,
        ),
      });
    }
    return list;
  }, [selectedModelEntry, activeSlot.thinkingOptionId, locale, t]);

  const modeOptions = useMemo(() => {
    const base = [
      { value: EMPTY_OPTION_VALUE, label: t("memberModal.modeDefault") },
    ];
    const fromProvider = (selectedProviderEntry?.modes ?? []).map((item) => ({
      value: item.id,
      label: localizeModeLabel(item.id, item.label || item.id, locale),
    }));
    const list = [...base, ...fromProvider];
    if (activeSlot.modeId && !list.some((item) => item.value === activeSlot.modeId)) {
      list.push({
        value: activeSlot.modeId,
        label: localizeModeLabel(activeSlot.modeId, activeSlot.modeId, locale),
      });
    }
    return list;
  }, [selectedProviderEntry, activeSlot.modeId, locale, t]);

  const handleSelectConcurrencyPreset = useCallback((count: number) => {
    const normalized = getMemberMaxConcurrency({ maxConcurrency: count });
    setMaxConcurrencyInput(String(normalized));
    setDraft((current) => ({ ...current, maxConcurrency: normalized }));
  }, []);

  const handleChangeConcurrencyInput = useCallback((raw: Str) => {
    setMaxConcurrencyInput(raw);
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return;
    const parsed = Number.parseInt(trimmed, 10);
    if (
      Number.isFinite(parsed) &&
      parsed >= 1 &&
      parsed <= MAX_MEMBER_CONCURRENCY
    ) {
      setDraft((current) => ({ ...current, maxConcurrency: parsed }));
    }
  }, []);

  const handleBlurConcurrencyInput = useCallback(() => {
    const normalized = parseMemberConcurrencyInput(
      maxConcurrencyInput,
      draft.maxConcurrency,
    );
    setMaxConcurrencyInput(String(normalized));
    setDraft((current) => ({ ...current, maxConcurrency: normalized }));
  }, [maxConcurrencyInput, draft.maxConcurrency]);

  const handleProviderChange = useCallback(
    (nextProvider: Str) => {
      closeModelPicker();
      resetControlsState();
      setProviderError(null);
      setModelError(null);
      setPoolError(null);
      if (safeActiveIndex === 0 && nextProvider === AUTO_PROVIDER) {
        setActiveSlotIndex(0);
        setDraft((current) => ({
          ...current,
          provider: AUTO_PROVIDER,
          model: "",
          thinkingOptionId: "",
          modeId: "",
          features: {},
          additionalModels: [],
        }));
        return;
      }
      if (nextProvider === AUTO_PROVIDER) {
        return;
      }
      const nextEntry = providers.find((item) => item.provider === nextProvider);
      updateActiveSlot((_slot, current) => {
        const resolvedForProvider = nextEntry
          ? resolveRoleFromCatalog(current.roleId.trim() || "custom", [nextEntry])
          : null;
        if (resolvedForProvider) {
          return {
            provider: nextProvider,
            model: resolvedForProvider.model,
            thinkingOptionId: resolvedForProvider.thinkingOptionId,
            modeId: "",
            features: { ...resolvedForProvider.features },
          };
        }
        const nextDefaultModel = pickDefaultModel(nextEntry);
        return {
          provider: nextProvider,
          model: nextDefaultModel?.id ?? "",
          thinkingOptionId: pickDefaultThinking(nextProvider, nextDefaultModel),
          modeId: "",
          features: pickDefaultFeatures(nextEntry),
        };
      });
    },
    [closeModelPicker, resetControlsState, safeActiveIndex, providers, updateActiveSlot],
  );

  const handleModelChange = useCallback(
    (nextModelId: Str) => {
      setModelError(null);
      setPoolError(null);
      updateActiveSlot((slot) =>
        applyModelSelectionToSlot(slot, nextModelId, selectableModels),
      );
    },
    [selectableModels, updateActiveSlot],
  );

  const handleOpenModelPicker = useCallback(() => {
    if (!useModelPicker) return;
    setModelSearchQuery("");
    setModelPickerTarget({
      slotIndex: safeActiveIndex,
      provider: activeSlot.provider,
    });
  }, [useModelPicker, safeActiveIndex, activeSlot.provider]);

  const handleSelectModelPickerItem = useCallback(
    (item: ModelPickerItem) => {
      if (
        !modelPickerTarget ||
        modelPickerTarget.slotIndex !== safeActiveIndex ||
        modelPickerTarget.provider !== activeSlot.provider
      ) {
        closeModelPicker();
        return;
      }
      if (item.occupiedBySlotIndex !== null) {
        return;
      }
      if (
        shouldApplyModelPickerSelection(
          selectedModelEntry?.id ?? activeSlot.model,
          item.value,
          item.occupiedBySlotIndex,
        )
      ) {
        handleModelChange(item.value);
      }
      closeModelPicker();
    },
    [
      modelPickerTarget,
      safeActiveIndex,
      activeSlot.provider,
      activeSlot.model,
      selectedModelEntry,
      handleModelChange,
      closeModelPicker,
    ],
  );

  const handleFeatureChange = useCallback(
    (key: Str, value: FeatureValue | null) => {
      updateActiveSlot((slot) => {
        const nextFeatures: FeatureMap = { ...slot.features };
        if (value === null) {
          delete nextFeatures[key];
        } else {
          nextFeatures[key] = value;
        }
        return {
          ...slot,
          features: nextFeatures,
        };
      });
    },
    [updateActiveSlot],
  );

  const handleConvertAutoToManualPool = useCallback(() => {
    if (
      !autoResolvedPreview ||
      autoResolvedPreview.status !== "auto-matched" ||
      autoResolvedPreview.resolvedPool.length === 0
    ) {
      return;
    }
    closeModelPicker();
    setProviderError(null);
    setModelError(null);
    setPoolError(null);
    setActiveSlotIndex(0);
    setDraft((current) =>
      applySlotsToDraft(current, autoResolvedPreview.resolvedPool),
    );
  }, [autoResolvedPreview, closeModelPicker]);

  const handleAddCandidate = useCallback(() => {
    if (isAutoProvider || allSlots.length >= MAX_MODEL_POOL_SIZE) return;
    closeModelPicker();
    resetControlsState();
    setProviderError(null);
    setModelError(null);
    setPoolError(null);

    const suggested = findNextCandidateSpec(providers, allSlots);
    const fallbackProvider =
      providers.find((entry) => entry.enabled && entry.status === "ready")?.provider ??
      providers[0]?.provider ??
      draft.provider;
    const nextCandidate: MemberModelSpec = suggested ?? {
      provider: fallbackProvider === AUTO_PROVIDER ? "" : fallbackProvider,
      model: "",
      thinkingOptionId: "",
      modeId: "",
      features: {},
    };

    const nextIndex = allSlots.length;
    setDraft((current) => ({
      ...current,
      additionalModels: [...current.additionalModels, cloneSpec(nextCandidate)],
    }));
    setActiveSlotIndex(nextIndex);
  }, [
    closeModelPicker,
    resetControlsState,
    isAutoProvider,
    allSlots,
    providers,
    draft.provider,
  ]);

  const handlePromoteActiveSlot = useCallback(() => {
    if (safeActiveIndex <= 0) return;
    closeModelPicker();
    resetControlsState();
    setPoolError(null);
    setDraft((current) => {
      const slots = getDraftSlots(current);
      return applySlotsToDraft(current, promotePoolSlotToPrimary(slots, safeActiveIndex));
    });
    setActiveSlotIndex(0);
  }, [closeModelPicker, resetControlsState, safeActiveIndex]);

  const handleRemoveActiveSlot = useCallback(() => {
    if (allSlots.length <= 1) return;
    closeModelPicker();
    resetControlsState();
    setProviderError(null);
    setModelError(null);
    setPoolError(null);
    const nextLength = allSlots.length - 1;
    setDraft((current) => {
      const slots = getDraftSlots(current);
      return applySlotsToDraft(current, removePoolSlot(slots, safeActiveIndex));
    });
    setActiveSlotIndex(Math.max(0, Math.min(safeActiveIndex, nextLength - 1)));
  }, [closeModelPicker, resetControlsState, allSlots.length, safeActiveIndex]);

  const handleSave = useCallback(async () => {
    if (submitting) return;
    const trimmedName = draft.name.trim();
    const trimmedRoleId = draft.roleId.trim();
    const trimmedProvider = draft.provider.trim();
    const trimmedModel = draft.model.trim();

    let hasError = false;
    if (!trimmedName) {
      setNameError(t("memberModal.nameRequired"));
      hasError = true;
    } else {
      setNameError(null);
    }

    if (!isValidRoleId(trimmedRoleId)) {
      setRoleIdError(t("memberModal.roleIdInvalid"));
      hasError = true;
    } else {
      const duplicate = existingMembers.some(
        (member) =>
          member.id !== initialMember?.id &&
          member.roleId.toLowerCase() === trimmedRoleId.toLowerCase(),
      );
      if (duplicate) {
        setRoleIdError(t("memberModal.roleIdDuplicate"));
        hasError = true;
      } else {
        setRoleIdError(null);
      }
    }

    const isAuto = trimmedProvider === AUTO_PROVIDER;
    const trimmedSlots = isAuto
      ? []
      : getDraftSlots(draft).map((slot) => ({
          provider: slot.provider.trim(),
          model: slot.model.trim(),
          thinkingOptionId: slot.thinkingOptionId.trim(),
          modeId: slot.modeId.trim(),
          features: { ...slot.features },
        }));

    if (!trimmedProvider) {
      setActiveSlotIndex(0);
      setProviderError(t("memberModal.providerRequired"));
      hasError = true;
    } else if (!isAuto) {
      const missingProviderIdx = trimmedSlots.findIndex(
        (slot) => !slot.provider || slot.provider.toLowerCase() === AUTO_PROVIDER,
      );
      if (missingProviderIdx >= 0) {
        setActiveSlotIndex(missingProviderIdx);
        setProviderError(t("memberModal.providerRequired"));
        hasError = true;
      } else {
        setProviderError(null);
      }
    } else {
      setProviderError(null);
    }

    if (!isAuto) {
      const missingModelIdx = trimmedSlots.findIndex((slot) => !slot.model);
      if (missingModelIdx >= 0) {
        setActiveSlotIndex(missingModelIdx);
        setModelError(t("memberModal.modelRequired"));
        hasError = true;
      } else {
        setModelError(null);
      }
    } else {
      setModelError(null);
    }

    if (!isAuto && hasDuplicatePoolModel(trimmedSlots, providers)) {
      setPoolError(t("memberModal.duplicatePoolModelError"));
      hasError = true;
    } else {
      setPoolError(null);
    }

    if (hasError) return;

    const finalId =
      initialMember?.id ||
      generateUniqueId(
        trimmedRoleId,
        existingMembers.map((item) => item.id),
      );

    const normalizedMaxConcurrency = parseMemberConcurrencyInput(
      maxConcurrencyInput,
      draft.maxConcurrency,
    );
    setMaxConcurrencyInput(String(normalizedMaxConcurrency));

    const parsed = TeamMemberSchema.safeParse({
      id: finalId,
      roleId: trimmedRoleId,
      name: trimmedName,
      enabled: draft.enabled,
      maxConcurrency: normalizedMaxConcurrency,
      provider: trimmedProvider,
      model: isAuto ? "" : trimmedModel,
      thinkingOptionId: draft.thinkingOptionId.trim(),
      modeId: isAuto ? "" : draft.modeId.trim(),
      features: isAuto ? {} : { ...draft.features },
      additionalModels: isAuto ? [] : trimmedSlots.slice(1),
      responsibilities: draft.responsibilities,
      rolePrompt: draft.rolePrompt,
    });

    if (!parsed.success) {
      const isDuplicateIssue = parsed.error.issues.some((issue) =>
        issue.message.toLowerCase().includes("duplicate"),
      );
      setPoolError(
        isDuplicateIssue
          ? t("memberModal.duplicatePoolModelError")
          : t("memberModal.poolValidationError"),
      );
      return;
    }

    setSubmitting(true);
    try {
      await onSave(parsed.data);
    } finally {
      setSubmitting(false);
    }
  }, [submitting, draft, maxConcurrencyInput, existingMembers, initialMember, onSave, providers, t]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        body: {
          gap: layout.compact ? 14 : 16,
        },
        fieldBlock: {
          paddingHorizontal: layout.compact ? 14 : 16,
          paddingVertical: 12,
          gap: 8,
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        fieldBlockFirst: {
          borderTopWidth: 0,
        },
        fieldLabel: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "500",
        },
        textInput: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          color: theme.colors.foreground,
          fontSize: 13.5,
          paddingHorizontal: 10,
          paddingVertical: layout.compact ? 8 : 9,
        },
        rowTextInput: {
          minWidth: layout.compact ? undefined : 220,
        },
        concurrencyHeaderRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        },
        concurrencyInputGroup: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        concurrencyInput: {
          width: 78,
          textAlign: "center",
          fontWeight: "600",
        },
        concurrencyPresetsRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
        },
        concurrencyPill: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 10,
          paddingVertical: 5,
          minWidth: 36,
          alignItems: "center",
          justifyContent: "center",
        },
        concurrencyPillActive: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        concurrencyPillText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500",
        },
        concurrencyPillTextActive: {
          color: theme.colors.accentForeground,
          fontSize: 12,
          fontWeight: "700",
        },
        selectField: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        selectFieldPressed: {
          opacity: 0.7,
        },
        selectValueText: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          flexShrink: 1,
        },
        selectValuePlaceholder: {
          color: theme.colors.foregroundMuted,
        },
        pickerContainer: {
          flex: 1,
          minHeight: 0,
          gap: 10,
        },
        pickerHeader: {
          gap: 8,
        },
        pickerSummaryBar: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 7,
        },
        pickerSummaryText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12.5,
          fontWeight: "500",
        },
        pickerSearchRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
        },
        pickerSearchInput: {
          flex: 1,
          minWidth: 0,
          color: theme.colors.foreground,
          fontSize: 13.5,
          paddingVertical: layout.compact ? 8 : 9,
        },
        pickerSearchClearBtn: {
          padding: 4,
          borderRadius: 6,
        },
        pickerListCard: {
          flex: 1,
          minHeight: 0,
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          overflow: "hidden",
        },
        pickerList: {
          flex: 1,
          minHeight: 0,
        },
        pickerListEmptyContent: {
          flexGrow: 1,
          justifyContent: "center",
        },
        pickerListEmptyContainer: {
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: 16,
          paddingVertical: 28,
          gap: 12,
        },
        pickerEmptyText: {
          color: theme.colors.foregroundMuted,
          fontSize: 13,
          textAlign: "center",
        },
        optionRow: {
          minHeight: 44,
          paddingHorizontal: layout.compact ? 14 : 16,
          paddingVertical: 10,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        },
        optionRowDivider: {
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        optionRowPressed: {
          backgroundColor: theme.colors.surface2,
        },
        optionRowDisabled: {
          opacity: 0.55,
        },
        optionTextCol: {
          flex: 1,
          minWidth: 0,
          gap: 2,
        },
        optionLabel: {
          color: theme.colors.foreground,
          fontSize: 13.5,
        },
        optionLabelSelected: {
          color: getAccentTextColor(theme.colors, [theme.colors.surface1]),
          fontWeight: "600",
        },
        optionLabelDisabled: {
          color: theme.colors.foregroundMuted,
        },
        optionSecondaryId: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
        },
        occupiedPill: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 8,
          paddingVertical: 3,
          flexShrink: 0,
        },
        occupiedPillText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "500",
        },
        multilineInput: {
          width: "100%",
          minHeight: layout.compact ? 76 : 84,
          textAlignVertical: "top",
        },
        promptInput: {
          width: "100%",
          minHeight: layout.compact ? 96 : 112,
          textAlignVertical: "top",
        },
        autoPreviewBox: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.accent,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 11,
          paddingVertical: 10,
          gap: 8,
        },
        autoPreviewLabel: {
          color: getAccentTextColor(theme.colors, [theme.colors.surface2]),
          fontSize: 12,
          fontWeight: "600",
        },
        autoPreviewText: {
          color: theme.colors.foreground,
          fontSize: 12.5,
        },
        autoPreviewActionRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
        },
        poolTabBar: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        slotTab: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: layout.compact ? 9 : 11,
          paddingVertical: 5,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          maxWidth: "100%",
        },
        slotTabActive: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        slotTabText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500",
          flexShrink: 1,
        },
        slotTabTextActive: {
          color: theme.colors.accentForeground,
          fontSize: 12,
          fontWeight: "600",
          flexShrink: 1,
        },
        slotAddTab: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: layout.compact ? 9 : 10,
          paddingVertical: 5,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        },
        slotAddTabText: {
          color: getAccentTextColor(theme.colors, [theme.colors.surface1]),
          fontSize: 12,
          fontWeight: "600",
        },
        slotActionRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
        },
        chipBtn: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: layout.compact ? 10 : 12,
          paddingVertical: 6,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          alignSelf: "flex-start",
        },
        chipBtnAccent: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.accent,
        },
        chipBtnDanger: {
          borderColor: theme.colors.statusDanger,
        },
        chipBtnText: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "500",
        },
        chipBtnTextAccent: {
          color: getAccentTextColor(theme.colors, [theme.colors.surface1]),
          fontSize: 12.5,
          fontWeight: "600",
        },
        chipBtnTextDanger: {
          color: theme.colors.statusDanger,
          fontSize: 12.5,
          fontWeight: "500",
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12.5,
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 12.5,
        },
        footerRow: {
          flexDirection: layout.compact ? "column-reverse" : "row",
          justifyContent: "flex-end",
          gap: 10,
          paddingTop: 4,
        },
        primaryBtn: {
          backgroundColor: theme.colors.accent,
          borderRadius: 8,
          paddingHorizontal: 16,
          paddingVertical: 10,
          alignItems: "center",
          justifyContent: "center",
          flexDirection: "row",
          gap: 6,
        },
        primaryBtnText: {
          color: theme.colors.accentForeground,
          fontSize: 13.5,
          fontWeight: "600",
        },
        primaryBtnDisabled: {
          opacity: 0.55,
        },
        secondaryBtn: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 16,
          paddingVertical: 10,
          alignItems: "center",
          justifyContent: "center",
        },
        secondaryBtnText: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "500",
        },
      }),
    [theme, layout.compact],
  );

  const primarySlotLabel = t("memberModal.primarySlotLabel");
  const formatCandidateSlotLabel = useCallback(
    (index: number) => t("memberModal.candidateSlotLabel", { index }),
    [t],
  );
  const formatOccupiedSlotLabel = useCallback(
    (slotIndex: number) =>
      slotIndex === 0
        ? t("memberModal.modelPickerUsedPrimary")
        : t("memberModal.modelPickerUsedCandidate", {
            index: slotIndex + 1,
          }),
    [t],
  );

  const activeSlotRankLabel =
    safeActiveIndex === 0
      ? primarySlotLabel
      : formatCandidateSlotLabel(safeActiveIndex + 1);
  const pickerSummaryText = isMultiModelPool
    ? t("memberModal.modelPickerSlotSummary", {
        slot: activeSlotRankLabel,
        model: selectedModelLabel,
      })
    : t("memberModal.modelPickerCurrentSummary", {
        model: selectedModelLabel,
      });

  const renderModelPickerItem = useCallback(
    ({
      item,
      index,
    }: {
      readonly item: ModelPickerItem;
      readonly index: number;
    }) => {
      const isOccupied = item.occupiedBySlotIndex !== null;
      const occupiedLabel =
        item.occupiedBySlotIndex !== null
          ? formatOccupiedSlotLabel(item.occupiedBySlotIndex)
          : null;
      const rowA11yLabel = occupiedLabel
        ? t("memberModal.modelPickerOptionOccupiedA11y", {
            label: item.label,
            status: occupiedLabel,
          })
        : item.label;

      return (
        <Pressable
          disabled={isOccupied}
          accessibilityRole="button"
          accessibilityLabel={rowA11yLabel}
          accessibilityState={{
            selected: item.isSelected,
            disabled: isOccupied,
          }}
          onPress={() => handleSelectModelPickerItem(item)}
          style={({ pressed }) => [
            styles.optionRow,
            index > 0 ? styles.optionRowDivider : null,
            isOccupied ? styles.optionRowDisabled : null,
            !isOccupied && pressed ? styles.optionRowPressed : null,
          ]}
        >
          <View style={styles.optionTextCol}>
            <Text
              numberOfLines={2}
              style={[
                styles.optionLabel,
                item.isSelected ? styles.optionLabelSelected : null,
                isOccupied ? styles.optionLabelDisabled : null,
              ]}
            >
              {item.label}
            </Text>
            {item.secondaryId ? (
              <Text numberOfLines={1} style={styles.optionSecondaryId}>
                {item.secondaryId}
              </Text>
            ) : null}
          </View>
          {occupiedLabel ? (
            <View style={styles.occupiedPill}>
              <Text numberOfLines={1} style={styles.occupiedPillText}>
                {occupiedLabel}
              </Text>
            </View>
          ) : item.isSelected ? (
            <Icon name="Check" size={16} color={theme.colors.accent} />
          ) : null}
        </Pressable>
      );
    },
    [
      formatOccupiedSlotLabel,
      handleSelectModelPickerItem,
      styles,
      t,
      theme.colors.accent,
    ],
  );

  return (
    <>
      <Modal
        title={
          initialMember
            ? t("memberModal.editTitle")
            : t("memberModal.addTitle")
        }
        icon={<Icon icon={TEAM_MANAGER_ICON} size={18} color={theme.colors.foreground} />}
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose();
        }}
      >
        <Modal.Content>
          <View style={styles.body}>
          <SettingsCard>
            <SettingsRow label={t("memberModal.nameLabel")} error={nameError}>
              <TextInput
                value={draft.name}
                placeholder={t("memberModal.namePlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[styles.textInput, styles.rowTextInput]}
                onChangeText={(name) => {
                  setNameError(null);
                  setDraft((current) => {
                    if (!roleIdTouched && !initialMember) {
                      const suggested = slugifyIdentifier(name, "");
                      return { ...current, name, roleId: suggested };
                    }
                    return { ...current, name };
                  });
                }}
              />
            </SettingsRow>

            <SettingsRow
              label={t("memberModal.roleIdLabel")}
              hint={t("memberModal.roleIdHint")}
              error={roleIdError}
            >
              <TextInput
                value={draft.roleId}
                placeholder={t("memberModal.roleIdPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                style={[styles.textInput, styles.rowTextInput]}
                onChangeText={(roleId) => {
                  setRoleIdTouched(true);
                  setRoleIdError(null);
                  setDraft((current) => ({ ...current, roleId }));
                }}
              />
            </SettingsRow>

            <SettingsSwitch
              label={t("memberModal.enabledLabel")}
              hint={t("memberModal.enabledHint")}
              value={draft.enabled}
              onValueChange={(enabled) =>
                setDraft((current) => ({ ...current, enabled }))
              }
            />

            <View style={styles.fieldBlock}>
              <View style={styles.concurrencyHeaderRow}>
                <Text style={styles.fieldLabel}>
                  {t("memberModal.maxConcurrencyLabel")}
                </Text>
                <View style={styles.concurrencyInputGroup}>
                  <TextInput
                    value={maxConcurrencyInput}
                    keyboardType="number-pad"
                    accessibilityLabel={t("memberModal.maxConcurrencyInputA11y", {
                      max: MAX_MEMBER_CONCURRENCY,
                    })}
                    placeholder="1"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[styles.textInput, styles.concurrencyInput]}
                    onChangeText={handleChangeConcurrencyInput}
                    onBlur={handleBlurConcurrencyInput}
                    onSubmitEditing={handleBlurConcurrencyInput}
                  />
                  <Text style={styles.mutedText}>
                    1–{MAX_MEMBER_CONCURRENCY}
                  </Text>
                </View>
              </View>

              <View style={styles.concurrencyPresetsRow}>
                {MEMBER_CONCURRENCY_PRESETS.map((presetCount) => {
                  const selected = draft.maxConcurrency === presetCount;
                  return (
                    <Pressable
                      key={`concurrency-${presetCount}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => handleSelectConcurrencyPreset(presetCount)}
                      style={[
                        styles.concurrencyPill,
                        selected ? styles.concurrencyPillActive : null,
                      ]}
                    >
                      <Text
                        style={
                          selected
                            ? styles.concurrencyPillTextActive
                            : styles.concurrencyPillText
                        }
                      >
                        {presetCount}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Text style={styles.mutedText}>
                {t("memberModal.maxConcurrencyRangeHint", {
                  max: MAX_MEMBER_CONCURRENCY,
                })}
              </Text>
              <Text style={styles.mutedText}>
                {t("memberModal.maxConcurrencyHint")}
              </Text>
            </View>
          </SettingsCard>

          <SettingsCard>
            {isMultiModelPool ? (
              <View style={[styles.fieldBlock, styles.fieldBlockFirst]}>
                <View style={styles.poolTabBar}>
                  {allSlots.map((slot, index) => {
                    const isActive = index === safeActiveIndex;
                    const rankText =
                      index === 0
                        ? primarySlotLabel
                        : formatCandidateSlotLabel(index + 1);
                    const trimmedModel = slot.model.trim();
                    const resolvedModelLabel = resolveCatalogModelLabel(
                      slot.provider,
                      slot.model,
                      providers,
                    );
                    const displayModel =
                      resolvedModelLabel && resolvedModelLabel !== trimmedModel
                        ? resolvedModelLabel
                        : formatShortModelLabel(slot.model);
                    const tabLabel = displayModel
                      ? `${rankText} · ${displayModel}`
                      : rankText;
                    return (
                      <Pressable
                        key={`slot-${index}`}
                        accessibilityRole="button"
                        onPress={() => {
                          if (index !== safeActiveIndex) {
                            closeModelPicker();
                            resetControlsState();
                          }
                          setActiveSlotIndex(index);
                          setProviderError(null);
                          setModelError(null);
                        }}
                        style={[
                          styles.slotTab,
                          isActive ? styles.slotTabActive : null,
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={
                            isActive
                              ? styles.slotTabTextActive
                              : styles.slotTabText
                          }
                        >
                          {tabLabel}
                        </Text>
                      </Pressable>
                    );
                  })}

                  {canAddCandidate ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={handleAddCandidate}
                      style={styles.slotAddTab}
                    >
                      <Text style={styles.slotAddTabText}>
                        {t("memberModal.addSlotShortAction")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                <Text style={styles.mutedText}>
                  {t("memberModal.poolSlotHint")}
                </Text>

                <View style={styles.slotActionRow}>
                  {safeActiveIndex > 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={handlePromoteActiveSlot}
                      style={[styles.chipBtn, styles.chipBtnAccent]}
                    >
                      <Icon
                        name="ArrowUp"
                        size={13}
                        color={theme.colors.accent}
                      />
                      <Text style={styles.chipBtnTextAccent}>
                        {t("memberModal.setPrimaryAction")}
                      </Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    onPress={handleRemoveActiveSlot}
                    style={[styles.chipBtn, styles.chipBtnDanger]}
                  >
                    <Icon
                      name="Trash2"
                      size={13}
                      color={theme.colors.statusDanger}
                    />
                    <Text style={styles.chipBtnTextDanger}>
                      {t("memberModal.removeSlotAction")}
                    </Text>
                  </Pressable>
                </View>

                {poolError ? (
                  <Text accessibilityRole="alert" style={styles.errorText}>
                    {poolError}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {providers.length > 0 ? (
              <SettingsSelect<Str>
                label={t("memberModal.providerLabel")}
                error={providerError}
                value={activeSlot.provider}
                options={providerOptions}
                onValueChange={handleProviderChange}
              />
            ) : (
              <SettingsRow
                label={t("memberModal.providerLabel")}
                error={providerError}
              >
                <TextInput
                  value={activeSlot.provider}
                  placeholder={t("memberModal.providerPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={styles.textInput}
                  onChangeText={handleProviderChange}
                />
              </SettingsRow>
            )}

            {isAutoProvider ? (
              <View style={styles.fieldBlock}>
                <View style={styles.autoPreviewBox}>
                  <Text style={styles.autoPreviewLabel}>
                    {t("memberModal.autoPreviewLabel")}
                  </Text>
                  {autoResolvedPreview?.status === "auto-matched" &&
                  autoResolvedPreview.resolvedPool.length > 0 ? (
                    <>
                      <ModelPoolPillsList
                        specs={autoResolvedPreview.resolvedPool}
                        theme={theme}
                        compact={layout.compact}
                        locale={locale}
                        providers={providers}
                        primaryLabel={primarySlotLabel}
                        candidateLabel={formatCandidateSlotLabel}
                      />
                      <View style={styles.autoPreviewActionRow}>
                        <Pressable
                          accessibilityRole="button"
                          onPress={handleConvertAutoToManualPool}
                          style={[styles.chipBtn, styles.chipBtnAccent]}
                        >
                          <Icon
                            name="SlidersHorizontal"
                            size={13}
                            color={theme.colors.accent}
                          />
                          <Text style={styles.chipBtnTextAccent}>
                            {t("memberModal.editAsManualPoolAction")}
                          </Text>
                        </Pressable>
                      </View>
                    </>
                  ) : (
                    <Text style={styles.autoPreviewText}>
                      {t("memberModal.autoPreviewUnresolved")}
                    </Text>
                  )}
                  <Text style={styles.mutedText}>
                    {t("memberModal.autoModeHint")}
                  </Text>
                </View>
              </View>
            ) : useModelPicker ? (
              <SettingsRow label={t("memberModal.modelLabel")} error={modelError}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("memberModal.modelFieldA11y", {
                    label: t("memberModal.modelLabel"),
                    value: selectedModelLabel,
                  })}
                  accessibilityHint={t("memberModal.modelPickerTitle")}
                  onPress={handleOpenModelPicker}
                  style={({ pressed }) => [
                    styles.textInput,
                    styles.rowTextInput,
                    styles.selectField,
                    pressed ? styles.selectFieldPressed : null,
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.selectValueText,
                      !activeSlot.model.trim()
                        ? styles.selectValuePlaceholder
                        : null,
                    ]}
                  >
                    {selectedModelLabel}
                  </Text>
                  <Icon
                    name="ChevronDown"
                    size={14}
                    color={theme.colors.foregroundMuted}
                  />
                </Pressable>
              </SettingsRow>
            ) : (
              <SettingsRow label={t("memberModal.modelLabel")} error={modelError}>
                <TextInput
                  value={activeSlot.model}
                  placeholder="gpt-6.3-astra"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={styles.textInput}
                  onChangeText={handleModelChange}
                />
              </SettingsRow>
            )}

            <SettingsSelect<Str>
              label={t("memberModal.thinkingLabel")}
              value={activeSlot.thinkingOptionId || EMPTY_OPTION_VALUE}
              options={thinkingOptions}
              onValueChange={(value) =>
                updateActiveSlot((slot) => ({
                  ...slot,
                  thinkingOptionId: value === EMPTY_OPTION_VALUE ? "" : value,
                }))
              }
            />

            {!isAutoProvider ? (
              <SettingsSelect<Str>
                label={t("memberModal.modeLabel")}
                value={activeSlot.modeId || EMPTY_OPTION_VALUE}
                options={modeOptions}
                onValueChange={(value) =>
                  updateActiveSlot((slot) => ({
                    ...slot,
                    modeId: value === EMPTY_OPTION_VALUE ? "" : value,
                  }))
                }
              />
            ) : null}

            {!isAutoProvider && !isMultiModelPool && canAddCandidate ? (
              <View style={styles.fieldBlock}>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleAddCandidate}
                  style={styles.chipBtn}
                >
                  <Text style={styles.chipBtnText}>
                    {t("memberModal.addCandidateAction")}
                  </Text>
                </Pressable>
                {poolError ? (
                  <Text accessibilityRole="alert" style={styles.errorText}>
                    {poolError}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </SettingsCard>

          {!isAutoProvider && (controlsLoading || controlsError || controls.length > 0) ? (
            <SettingsCard>
              <SettingsRow label={t("memberModal.controlsTitle")}>
                {controlsLoading ? (
                  <Text style={styles.mutedText}>
                    {t("memberModal.controlsLoading")}
                  </Text>
                ) : controlsError ? (
                  <Text style={styles.errorText}>
                    {t("memberModal.controlsError", { error: controlsError })}
                  </Text>
                ) : null}
              </SettingsRow>

              {controls.map((rawControl) => {
                const control = localizeProviderControl(rawControl, locale);
                if (control.type === "toggle") {
                  const rawValue = activeSlot.features[control.key];
                  const fallbackDefault =
                    typeof controlDefaults[control.key] === "boolean"
                      ? Boolean(controlDefaults[control.key])
                      : Boolean(control.defaultValue);
                  const checked =
                    typeof rawValue === "boolean" ? rawValue : fallbackDefault;
                  return (
                    <SettingsSwitch
                      key={control.key}
                      label={control.label}
                      hint={control.description}
                      value={checked}
                      onValueChange={(value) =>
                        handleFeatureChange(
                          control.key,
                          value === fallbackDefault ? null : value,
                        )
                      }
                    />
                  );
                }

                const rawValue = activeSlot.features[control.key];
                const defaultVal =
                  typeof controlDefaults[control.key] === "string"
                    ? String(controlDefaults[control.key])
                    : (control.defaultValue ?? "");
                const effectiveVal =
                  typeof rawValue === "string"
                    ? rawValue
                    : defaultVal || EMPTY_OPTION_VALUE;

                const choiceOptions = [
                  ...(defaultVal
                    ? []
                    : [
                        {
                          value: EMPTY_OPTION_VALUE,
                          label: t("memberModal.controlsDefaultOption"),
                        },
                      ]),
                  ...control.choices.map((choice) => ({
                    value: choice.value,
                    label: choice.label,
                  })),
                ];
                if (
                  effectiveVal !== EMPTY_OPTION_VALUE &&
                  !choiceOptions.some((item) => item.value === effectiveVal)
                ) {
                  choiceOptions.push({
                    value: effectiveVal,
                    label: effectiveVal,
                  });
                }

                return (
                  <SettingsSelect<Str>
                    key={control.key}
                    label={control.label}
                    hint={control.description}
                    value={effectiveVal}
                    options={choiceOptions}
                    onValueChange={(value) =>
                      handleFeatureChange(
                        control.key,
                        value === EMPTY_OPTION_VALUE ? null : value,
                      )
                    }
                  />
                );
              })}
            </SettingsCard>
          ) : null}

          <SettingsCard>
            <View style={[styles.fieldBlock, styles.fieldBlockFirst]}>
              <Text style={styles.fieldLabel}>
                {t("memberModal.responsibilitiesLabel")}
              </Text>
              <TextInput
                value={draft.responsibilities}
                placeholder={t("memberModal.responsibilitiesPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline={true}
                numberOfLines={3}
                style={[styles.textInput, styles.multilineInput]}
                onChangeText={(responsibilities) =>
                  setDraft((current) => ({ ...current, responsibilities }))
                }
              />
            </View>

            <View style={styles.fieldBlock}>
              <Text style={styles.fieldLabel}>
                {t("memberModal.rolePromptLabel")}
              </Text>
              <TextInput
                value={draft.rolePrompt}
                placeholder={t("memberModal.rolePromptPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline={true}
                numberOfLines={4}
                style={[styles.textInput, styles.promptInput]}
                onChangeText={(rolePrompt) =>
                  setDraft((current) => ({ ...current, rolePrompt }))
                }
              />
            </View>
          </SettingsCard>

          <View style={styles.footerRow}>
            <Pressable
              accessibilityRole="button"
              disabled={submitting}
              onPress={onClose}
              style={[
                styles.secondaryBtn,
                submitting ? styles.primaryBtnDisabled : null,
              ]}
            >
              <Text style={styles.secondaryBtnText}>
                {t("memberModal.cancelAction")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={submitting}
              onPress={() => void handleSave()}
              style={[
                styles.primaryBtn,
                submitting ? styles.primaryBtnDisabled : null,
              ]}
            >
              <Icon
                name="Check"
                size={15}
                color={theme.colors.accentForeground}
              />
              <Text style={styles.primaryBtnText}>
                {submitting
                  ? t("memberModal.savingAction")
                  : t("memberModal.saveAction")}
              </Text>
            </Pressable>
          </View>
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title={t("memberModal.modelPickerTitle")}
        icon={
          <Icon
            icon={TEAM_MANAGER_ICON}
            size={18}
            color={theme.colors.foreground}
          />
        }
        open={open && isModelPickerOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeModelPicker();
        }}
      >
        <Modal.Content scrollable={false}>
          <View style={styles.pickerContainer}>
            <View style={styles.pickerHeader}>
              <View style={styles.pickerSummaryBar}>
                <Text numberOfLines={1} style={styles.pickerSummaryText}>
                  {pickerSummaryText}
                </Text>
              </View>

              <View style={styles.pickerSearchRow}>
                <Icon
                  name="Search"
                  size={15}
                  color={theme.colors.foregroundMuted}
                />
                <TextInput
                  value={modelSearchQuery}
                  onChangeText={setModelSearchQuery}
                  placeholder={t("memberModal.modelPickerSearchPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  accessibilityLabel={t(
                    "memberModal.modelPickerSearchPlaceholder",
                  )}
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="search"
                  style={styles.pickerSearchInput}
                />
                {modelSearchQuery.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("memberModal.modelPickerClearSearch")}
                    hitSlop={8}
                    onPress={() => setModelSearchQuery("")}
                    style={({ pressed }) => [
                      styles.pickerSearchClearBtn,
                      pressed ? styles.selectFieldPressed : null,
                    ]}
                  >
                    <Icon
                      name="X"
                      size={14}
                      color={theme.colors.foregroundMuted}
                    />
                  </Pressable>
                ) : null}
              </View>
            </View>

            <View style={styles.pickerListCard}>
              <FlatList
                data={filteredModelPickerItems}
                keyExtractor={(item) => item.value}
                renderItem={renderModelPickerItem}
                style={styles.pickerList}
                contentContainerStyle={
                  filteredModelPickerItems.length === 0
                    ? styles.pickerListEmptyContent
                    : undefined
                }
                keyboardShouldPersistTaps="handled"
                ListEmptyComponent={
                  <View style={styles.pickerListEmptyContainer}>
                    <Text style={styles.pickerEmptyText}>
                      {t("memberModal.modelPickerNoMatches")}
                    </Text>
                    {modelSearchQuery.length > 0 ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t(
                          "memberModal.modelPickerClearSearch",
                        )}
                        onPress={() => setModelSearchQuery("")}
                        style={({ pressed }) => [
                          styles.chipBtn,
                          styles.chipBtnAccent,
                          pressed ? styles.selectFieldPressed : null,
                        ]}
                      >
                        <Text style={styles.chipBtnTextAccent}>
                          {t("memberModal.modelPickerClearSearch")}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                }
              />
            </View>
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}
