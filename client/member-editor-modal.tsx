import {
  useRpc,
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  SettingsCard,
  SettingsRow,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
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
  TeamMemberSchema,
  type FeatureValue,
  type MemberModelSpec,
  type TeamMember,
} from "../shared/settings.ts";
import { messages } from "./messages.ts";
import { ModelPoolPillsList } from "./model-spec-pills.tsx";
import {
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
  slugifyIdentifier,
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
  readonly provider: Str;
  readonly model: Str;
  readonly thinkingOptionId: Str;
  readonly modeId: Str;
  readonly features: FeatureMap;
  readonly additionalModels: MemberModelSpec[];
  readonly responsibilities: Str;
  readonly rolePrompt: Str;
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
  const [modelPickerOpen, setModelPickerOpen] = useState<Bool>(false);
  const controlsRequestRef = useRef(0);
  const lastControlsScopeRef = useRef("");
  const wasOpenRef = useRef(false);

  const resetControlsState = useCallback(() => {
    controlsRequestRef.current += 1;
    lastControlsScopeRef.current = "";
    setControls([]);
    setControlDefaults({});
    setControlsError(null);
  }, []);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    setDraft(buildInitialDraft(initialMember));
    setActiveSlotIndex(0);
    setRoleIdTouched(Boolean(initialMember));
    setNameError(null);
    setRoleIdError(null);
    setProviderError(null);
    setModelError(null);
    setPoolError(null);
    resetControlsState();
    setSubmitting(false);
    setModelPickerOpen(false);
  }, [open, initialMember, resetControlsState]);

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

  const selectedModelEntry = useMemo(
    () => selectableModels.find((item) => item.id === effectiveModelId),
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
      model: activeSlot.model.trim() || undefined,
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

  const modelOptions = useMemo(() => {
    const list = selectableModels.map((item) => ({
      value: item.id,
      label: item.label || item.id,
    }));
    if (activeSlot.model && !list.some((item) => item.value === activeSlot.model)) {
      list.unshift({
        value: activeSlot.model,
        label: t("memberModal.modelUnavailable", { label: activeSlot.model }),
      });
    }
    return list;
  }, [selectableModels, activeSlot.model, t]);

  const selectedModelLabel = useMemo(() => {
    const match = modelOptions.find((item) => item.value === draft.model);
    return match?.label ?? t("memberModal.modelPlaceholder");
  }, [modelOptions, draft.model, t]);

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

  const handleProviderChange = useCallback(
    (nextProvider: Str) => {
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
    [resetControlsState, safeActiveIndex, providers, updateActiveSlot],
  );

  const handleModelChange = useCallback(
    (nextModelId: Str) => {
      setModelError(null);
      setPoolError(null);
      const nextModel = selectableModels.find((item) => item.id === nextModelId);
      updateActiveSlot((slot) => {
        const validThinking =
          slot.thinkingOptionId &&
          nextModel?.thinkingOptions.some(
            (opt) => opt.id === slot.thinkingOptionId,
          );
        return {
          ...slot,
          model: nextModelId,
          thinkingOptionId: validThinking
            ? slot.thinkingOptionId
            : (nextModel?.defaultThinkingOptionId ?? ""),
        };
      });
    },
    [selectableModels, updateActiveSlot],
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
    setProviderError(null);
    setModelError(null);
    setPoolError(null);
    setActiveSlotIndex(0);
    setDraft((current) =>
      applySlotsToDraft(current, autoResolvedPreview.resolvedPool),
    );
  }, [autoResolvedPreview]);

  const handleAddCandidate = useCallback(() => {
    if (isAutoProvider || allSlots.length >= MAX_MODEL_POOL_SIZE) return;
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
  }, [resetControlsState, isAutoProvider, allSlots, providers, draft.provider]);

  const handlePromoteActiveSlot = useCallback(() => {
    if (safeActiveIndex <= 0) return;
    resetControlsState();
    setPoolError(null);
    setDraft((current) => {
      const slots = getDraftSlots(current);
      return applySlotsToDraft(current, promotePoolSlotToPrimary(slots, safeActiveIndex));
    });
    setActiveSlotIndex(0);
  }, [resetControlsState, safeActiveIndex]);

  const handleRemoveActiveSlot = useCallback(() => {
    if (allSlots.length <= 1) return;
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
  }, [resetControlsState, allSlots.length, safeActiveIndex]);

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

    if (!isAuto && hasDuplicatePoolModel(trimmedSlots)) {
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

    const parsed = TeamMemberSchema.safeParse({
      id: finalId,
      roleId: trimmedRoleId,
      name: trimmedName,
      enabled: draft.enabled,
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
  }, [submitting, draft, existingMembers, initialMember, onSave, t]);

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
        selectChevron: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
        },
        pickerBackBtn: {
          alignSelf: "flex-start",
          paddingHorizontal: 2,
          paddingVertical: 4,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        pickerBackText: {
          color: theme.colors.accent,
          fontSize: 13.5,
          fontWeight: "500",
        },
        optionRow: {
          paddingHorizontal: layout.compact ? 14 : 16,
          paddingVertical: 12,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        },
        optionRowPressed: {
          backgroundColor: theme.colors.surface2,
        },
        optionLabel: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          flexShrink: 1,
        },
        optionLabelSelected: {
          color: theme.colors.accent,
          fontWeight: "600",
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
          color: theme.colors.accent,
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
        },
        slotTabTextActive: {
          color: theme.colors.accentForeground,
          fontSize: 12,
          fontWeight: "600",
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
          color: theme.colors.accent,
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
          color: theme.colors.accent,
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

  return (
    <Modal
      title={
        modelPickerOpen
          ? t("memberModal.modelPickerTitle")
          : initialMember
            ? t("memberModal.editTitle")
            : t("memberModal.addTitle")
      }
      icon={<Icon icon={TEAM_MANAGER_ICON} size={18} color={theme.colors.foreground} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) return;
        // Compact layouts and native bottom sheets may have already dismissed themselves,
        // so the parent must really close to keep the host visibility tracker in sync.
        if (modelPickerOpen && Platform.OS === "web" && !layout.compact) {
          setModelPickerOpen(false);
          return;
        }
        onClose();
      }}
    >
      <Modal.Content>
        {modelPickerOpen ? (
          <View style={styles.body}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("memberModal.modelPickerBack")}
              onPress={() => setModelPickerOpen(false)}
              style={({ pressed }) => [
                styles.pickerBackBtn,
                pressed ? styles.selectFieldPressed : null,
              ]}
            >
              <Text style={styles.pickerBackText}>
                {t("memberModal.modelPickerBack")}
              </Text>
            </Pressable>

            <SettingsCard>
              {modelOptions.map((option) => {
                const selected = option.value === draft.model;
                return (
                  <Pressable
                    key={option.value}
                    accessibilityRole="button"
                    accessibilityLabel={option.label}
                    accessibilityState={{ selected }}
                    onPress={() => {
                      handleModelChange(option.value);
                      setModelPickerOpen(false);
                    }}
                    style={({ pressed }) => [
                      styles.optionRow,
                      pressed ? styles.optionRowPressed : null,
                    ]}
                  >
                    <Text
                      numberOfLines={2}
                      style={[
                        styles.optionLabel,
                        selected ? styles.optionLabelSelected : null,
                      ]}
                    >
                      {option.label}
                    </Text>
                    {selected ? (
                      <Icon name="Check" size={16} color={theme.colors.accent} />
                    ) : null}
                  </Pressable>
                );
              })}
            </SettingsCard>
          </View>
        ) : (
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
                    const shortModel = formatShortModelLabel(slot.model);
                    const tabLabel = shortModel
                      ? `${rankText} · ${shortModel}`
                      : rankText;
                    return (
                      <Pressable
                        key={`slot-${index}`}
                        accessibilityRole="button"
                        onPress={() => {
                          if (index !== safeActiveIndex) {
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
            ) : modelOptions.length > 0 ? (
              <SettingsRow label={t("memberModal.modelLabel")} error={modelError}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${t("memberModal.modelLabel")}: ${selectedModelLabel}`}
                  accessibilityHint={t("memberModal.modelPickerTitle")}
                  onPress={() => setModelPickerOpen(true)}
                  style={({ pressed }) => [
                    styles.textInput,
                    styles.rowTextInput,
                    styles.selectField,
                    pressed ? styles.selectFieldPressed : null,
                  ]}
                >
                  <Text numberOfLines={1} style={styles.selectValueText}>
                    {selectedModelLabel}
                  </Text>
                  <Text style={styles.selectChevron}>{"▾"}</Text>
                </Pressable>
              </SettingsRow>
            ) : selectableModels.length > 0 ? (
              <SettingsSelect<Str>
                label={t("memberModal.modelLabel")}
                error={modelError}
                value={activeSlot.model}
                options={modelOptions}
                onValueChange={handleModelChange}
              />
            ) : (
              <SettingsRow label={t("memberModal.modelLabel")} error={modelError}>
                <TextInput
                  value={activeSlot.model}
                  placeholder="auto/gpt-6.2-sol"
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
        )}
      </Modal.Content>
    </Modal>
  );
}
