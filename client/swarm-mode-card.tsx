import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsCard,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { SwarmPoolProjection } from "../shared/contracts.ts";
import { MAX_MEMBER_CONCURRENCY } from "../shared/settings.ts";
import {
  DEFAULT_LEAD_MAX_HELPERS,
  isSwarmFixedExpiryInPast,
  MAX_SWARM_MULTIPLIER,
  resolveSwarmPoolPolicy,
  SWARM_DISPATCH_STYLES,
  SWARM_DURATION_PRESETS_HOURS,
  SWARM_MAX_DEPTH_VALUES,
  SWARM_MULTIPLIER_PRESETS,
  SWARM_PROVIDER_POLICIES,
  SWARM_TARGET_PRESETS,
  type ResolvedSwarmPoolPolicy,
  type SwarmConcurrencyMode,
  type SwarmDispatchStyle,
  type SwarmDurationHours,
  type SwarmMaxDepth,
  type SwarmModeSettings,
  type SwarmProviderPolicy,
} from "../shared/swarm-mode.ts";
import { messages } from "./messages.ts";
import { getSwarmBadgePalette } from "./model-spec-pills.tsx";
import {
  applySwarmProviderMutation,
  buildSwarmFixedExpiryPatch,
  computeSwarmFixedExpiryPresets,
  createInitialSwarmFixedExpiryDraft,
  deriveSwarmAutoDispatchNotice,
  formatSwarmLocalDeadlineShort,
  formatSwarmProviderScope,
  formatSwarmRemainingTime,
  formatSwarmStrategyWithDispatchStyle,
  parseMemberConcurrencyInput,
  partitionSwarmProviderOptions,
  planSwarmFixedExpiryPresetsRefreshDelayMs,
  refreshSwarmFixedExpiryDraftOnBoundary,
  resolveSwarmAutoDispatchReasonKey,
  resolveSwarmDispatchStyleHintKey,
  resolveSwarmDispatchStyleLabelKey,
  resolveSwarmFixedExpiryApply,
  subscribeSwarmVisibilityRefresh,
  type SwarmAutoDispatchRuntimeStatus,
  type SwarmBannerView,
  type SwarmFixedExpiryDraftState,
  type SwarmFixedExpiryPresetOption,
  type SwarmFixedExpiryValidationError,
  type SwarmModePatchInput,
  type SwarmOverrideResolutionStatus,
  type SwarmProviderMutation,
  type SwarmProviderOption,
} from "./settings-layout-model.ts";
import { buildSwarmPoolMetrics } from "./swarm-dashboard-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

type Str = string;
type Bool = boolean;

export interface SwarmModeCardProps {
  readonly banner: SwarmBannerView;
  readonly availableProviders: readonly SwarmProviderOption[];
  readonly overrideResolution?: SwarmOverrideResolutionStatus;
  readonly autoDispatchStatus?: SwarmAutoDispatchRuntimeStatus | null;
  readonly locale: Str;
  readonly theme: PluginSurfaceProps["theme"];
  readonly isNarrow: Bool;
  readonly isCompactLayout: Bool;
  readonly embedded?: Bool;
  readonly disabled?: Bool;
  readonly resetRevision?: number;
  /** The live worker pool of a run. Adds its counts to the pool summary. */
  readonly pool?: SwarmPoolProjection | null;
  /** The saved settings. The pool summary shows their pool preferences, if there are any. */
  readonly swarmMode?: SwarmModeSettings | null;
  readonly onToggle: (enabled: Bool) => Promise<Bool> | void;
  readonly onPatch: (patch: SwarmModePatchInput) => Promise<Bool> | void;
  readonly onExpiredFixedToggleBlocked?: () => void;
  readonly onMutateProviders?: (
    mutation: SwarmProviderMutation,
  ) => Promise<Bool> | void;
}

type ExpirySegmentOption =
  | {
      readonly kind: "duration";
      readonly hours: Exclude<SwarmDurationHours, null>;
    }
  | { readonly kind: "until" }
  | { readonly kind: "manual" };

const EXPIRY_SEGMENT_OPTIONS: readonly ExpirySegmentOption[] = [
  ...SWARM_DURATION_PRESETS_HOURS.map(
    (hours): ExpirySegmentOption => ({ kind: "duration", hours }),
  ),
  { kind: "until" },
  { kind: "manual" },
];

export function clampSwarmMultiplierInput(
  raw: Str,
  fallback: number,
): number {
  const safeFallback = Math.max(
    2,
    Math.min(MAX_SWARM_MULTIPLIER, Math.trunc(fallback)),
  );
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return safeFallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return safeFallback;
  }
  return Math.max(2, Math.min(MAX_SWARM_MULTIPLIER, Math.trunc(parsed)));
}

export function clampSwarmTargetInput(raw: Str, fallback: number): number {
  return parseMemberConcurrencyInput(raw, fallback);
}

/** The pool policy, or null when the settings don't have any pool preference. */
function readSwarmPoolPreferences(
  swarmMode: SwarmModeSettings | null,
): ResolvedSwarmPoolPolicy | null {
  if (!swarmMode) return null;
  const policy = resolveSwarmPoolPolicy(swarmMode);
  const keys = Object.keys(policy) as (keyof ResolvedSwarmPoolPolicy)[];
  return keys.some((key) => swarmMode[key] !== undefined) ? policy : null;
}

export function SwarmModeCard({
  banner,
  availableProviders,
  overrideResolution,
  autoDispatchStatus = null,
  locale,
  theme,
  isNarrow,
  isCompactLayout,
  embedded = false,
  disabled = false,
  resetRevision = 0,
  pool = null,
  swarmMode = null,
  onToggle,
  onPatch,
  onExpiredFixedToggleBlocked,
  onMutateProviders,
}: SwarmModeCardProps) {
  const { t, locale: translationLocale } = useTranslation(messages);
  const { t: ts } = useTranslation(swarmMessages);
  const effectiveLocale = locale || translationLocale;
  const [expanded, setExpanded] = useState<Bool>(
    () => !embedded || banner.active || banner.expired,
  );
  const [offlineProvidersExpanded, setOfflineProvidersExpanded] =
    useState<Bool>(false);
  const [safetyExpanded, setSafetyExpanded] = useState<Bool>(false);
  const [multiplierInput, setMultiplierInput] = useState<Str>(() =>
    String(banner.multiplier),
  );
  const [targetInput, setTargetInput] = useState<Str>(() =>
    String(banner.targetConcurrency),
  );
  const [untilEditorOpen, setUntilEditorOpen] = useState<Bool>(
    () => banner.expiryMode === "until",
  );
  const [presetClockNowMs, setPresetClockNowMs] = useState<number>(() =>
    Date.now(),
  );
  const [fixedExpiryDraft, setFixedExpiryDraft] =
    useState<SwarmFixedExpiryDraftState>(() =>
      createInitialSwarmFixedExpiryDraft(banner.fixedExpiresAt, Date.now()),
    );
  const [fixedExpiryError, setFixedExpiryError] =
    useState<SwarmFixedExpiryValidationError | null>(null);

  useEffect(() => {
    setMultiplierInput(String(banner.multiplier));
  }, [banner.multiplier, resetRevision]);

  useEffect(() => {
    setTargetInput(String(banner.targetConcurrency));
  }, [banner.targetConcurrency, resetRevision]);

  useEffect(() => {
    const now = Date.now();
    setUntilEditorOpen(banner.expiryMode === "until");
    setPresetClockNowMs(now);
    setFixedExpiryDraft(
      createInitialSwarmFixedExpiryDraft(banner.fixedExpiresAt, now),
    );
    setFixedExpiryError(null);
  }, [banner.expiryMode, banner.fixedExpiresAt, resetRevision]);

  useEffect(() => {
    if (!embedded || banner.active) {
      setExpanded(true);
    }
  }, [embedded, banner.active]);

  const isUntilEditorVisible =
    untilEditorOpen || banner.expiryMode === "until";
  const fixedExpiryBoundaryMs =
    fixedExpiryDraft.source === "auto"
      ? fixedExpiryDraft.autoDraftTimestampMs
      : fixedExpiryDraft.source === "saved"
        ? fixedExpiryDraft.preservedSavedTimestampMs
        : null;

  useEffect(() => {
    if (!isUntilEditorVisible) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const scheduleBoundary = (nowMs: number) => {
      clearTimer();
      const delayMs = planSwarmFixedExpiryPresetsRefreshDelayMs(
        nowMs,
        undefined,
        fixedExpiryBoundaryMs,
      );
      if (delayMs === null) return;
      timer = setTimeout(() => {
        timer = null;
        refreshClock();
      }, delayMs);
    };
    const refreshClock = () => {
      const now = Date.now();
      setPresetClockNowMs(now);
      setFixedExpiryDraft((prev) =>
        refreshSwarmFixedExpiryDraftOnBoundary(prev, banner.fixedExpiresAt, now),
      );
      scheduleBoundary(now);
    };
    const unsubscribeVisibility = subscribeSwarmVisibilityRefresh(
      refreshClock,
      undefined,
      {
        onHide: clearTimer,
      },
    );
    scheduleBoundary(Date.now());
    return () => {
      clearTimer();
      unsubscribeVisibility();
    };
  }, [
    isUntilEditorVisible,
    banner.fixedExpiresAt,
    fixedExpiryBoundaryMs,
  ]);

  const partitionedProviders = useMemo(
    () => partitionSwarmProviderOptions(availableProviders, banner.providers),
    [availableProviders, banner.providers],
  );

  const autoDispatchNotice = useMemo(
    () =>
      deriveSwarmAutoDispatchNotice({
        autoDispatch: banner.autoDispatch,
        runtimeStatus: autoDispatchStatus,
      }),
    [banner.autoDispatch, autoDispatchStatus],
  );

  const swarmPalette = useMemo(
    () => getSwarmBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const providerLabels = useMemo(
    () =>
      new Map<Str, Str>(
        availableProviders.map((option) => [option.id, option.label]),
      ),
    [availableProviders],
  );

  const scopeLabel = useMemo(
    () =>
      formatSwarmProviderScope({
        providers: banner.providers,
        providerPolicy: banner.providerPolicy,
        providerLabels,
        locale: effectiveLocale,
        overrideResolution,
      }),
    [
      banner.providers,
      banner.providerPolicy,
      providerLabels,
      effectiveLocale,
      overrideResolution,
    ],
  );

  const strategyLabel =
    banner.concurrencyMode === "multiplier"
      ? t("settings.swarm.strategyMultiplierShort", {
          multiplier: banner.multiplier,
        })
      : t("settings.swarm.strategyTargetShort", {
          target: banner.targetConcurrency,
        });

  const dispatchStyleLabel = t(
    resolveSwarmDispatchStyleLabelKey(banner.dispatchStyle),
  );
  const strategyWithStyleLabel = formatSwarmStrategyWithDispatchStyle(
    strategyLabel,
    dispatchStyleLabel,
  );

  const remainingLabel = formatSwarmRemainingTime(
    banner.remainingMs,
    effectiveLocale,
  );

  const effectiveNowMs = useMemo(
    () => Math.max(Date.now(), presetClockNowMs),
    [
      presetClockNowMs,
      banner.active,
      banner.remainingMs,
      banner.expiresAt,
      banner.fixedExpiresAt,
      untilEditorOpen,
    ],
  );

  const fixedExpiryPresets = useMemo(
    () => computeSwarmFixedExpiryPresets(presetClockNowMs),
    [presetClockNowMs],
  );

  const untilDeadlineLabel = useMemo(
    () =>
      formatSwarmLocalDeadlineShort(
        banner.fixedExpiresAt ?? banner.expiresAt,
        effectiveNowMs,
      ),
    [banner.fixedExpiresAt, banner.expiresAt, effectiveNowMs],
  );

  const baseSummarySubtitle = banner.active
    ? banner.expiryMode === "until" &&
      untilDeadlineLabel !== null &&
      remainingLabel !== null
      ? t("settings.swarm.subtitleActiveUntil", {
          strategy: strategyWithStyleLabel,
          until: untilDeadlineLabel,
          remaining: remainingLabel,
        })
      : banner.manual || remainingLabel === null
        ? t("settings.swarm.subtitleActiveManual", {
            strategy: strategyWithStyleLabel,
          })
        : t("settings.swarm.subtitleActiveTimed", {
            strategy: strategyWithStyleLabel,
            remaining: remainingLabel,
          })
    : banner.expired
      ? t("settings.swarm.subtitleExpired")
      : t("settings.swarm.subtitleOff");

  const summarySubtitle =
    scopeLabel !== null
      ? `${baseSummarySubtitle} · ${scopeLabel}`
      : baseSummarySubtitle;

  const handleToggleSwitch = useCallback(
    (nextEnabled: Bool) => {
      if (nextEnabled) {
        setExpanded(true);
        const now = Date.now();
        if (
          banner.expiryMode === "until" &&
          (banner.fixedExpiresAt === null ||
            isSwarmFixedExpiryInPast(banner.fixedExpiresAt, now))
        ) {
          setUntilEditorOpen(true);
          setPresetClockNowMs(now);
          setFixedExpiryDraft(createInitialSwarmFixedExpiryDraft(null, now));
          setFixedExpiryError("in_past");
          onExpiredFixedToggleBlocked?.();
          return;
        }
      }
      void onToggle(nextEnabled);
    },
    [
      banner.expiryMode,
      banner.fixedExpiresAt,
      onExpiredFixedToggleBlocked,
      onToggle,
    ],
  );

  const dispatchProviderMutation = useCallback(
    (mutation: SwarmProviderMutation) => {
      if (onMutateProviders) {
        void onMutateProviders(mutation);
        return;
      }
      void onPatch((confirmedSwarm) => ({
        providers: applySwarmProviderMutation(
          confirmedSwarm?.providers,
          mutation,
        ),
      }));
    },
    [onMutateProviders, onPatch],
  );

  const handleCommitMultiplier = useCallback(() => {
    const next = clampSwarmMultiplierInput(multiplierInput, banner.multiplier);
    setMultiplierInput(String(next));
    if (next !== banner.multiplier) {
      void onPatch({ multiplier: next });
    }
  }, [multiplierInput, banner.multiplier, onPatch]);

  const handleCommitTarget = useCallback(() => {
    const next = clampSwarmTargetInput(targetInput, banner.targetConcurrency);
    setTargetInput(String(next));
    if (next !== banner.targetConcurrency) {
      void onPatch({ targetConcurrency: next });
    }
  }, [targetInput, banner.targetConcurrency, onPatch]);

  const handleApplyFixedExpiry = useCallback(() => {
    const now = Date.now();
    setPresetClockNowMs(now);
    const parsed = resolveSwarmFixedExpiryApply({
      draft: fixedExpiryDraft,
      nowMs: now,
    });
    if (!parsed.ok) {
      setFixedExpiryError(parsed.error);
      return;
    }
    setFixedExpiryDraft({
      input: parsed.normalizedInput,
      source: "saved",
      preservedSavedTimestampMs: parsed.timestampMs,
      autoDraftTimestampMs: null,
    });
    setFixedExpiryError(null);
    setUntilEditorOpen(true);
    if (
      banner.expiryMode !== "until" ||
      banner.fixedExpiresAt !== parsed.timestampMs
    ) {
      void onPatch(buildSwarmFixedExpiryPatch(parsed.timestampMs));
    }
  }, [fixedExpiryDraft, banner.expiryMode, banner.fixedExpiresAt, onPatch]);

  const handleSelectFixedExpiryPreset = useCallback(
    (preset: SwarmFixedExpiryPresetOption) => {
      const now = Date.now();
      if (preset.disabled || isSwarmFixedExpiryInPast(preset.timestampMs, now)) {
        setPresetClockNowMs(now);
        setFixedExpiryError("in_past");
        return;
      }
      setFixedExpiryDraft({
        input: preset.formattedInput,
        source: "saved",
        preservedSavedTimestampMs: preset.timestampMs,
        autoDraftTimestampMs: null,
      });
      setFixedExpiryError(null);
      setUntilEditorOpen(true);
      if (
        banner.expiryMode !== "until" ||
        banner.fixedExpiresAt !== preset.timestampMs
      ) {
        void onPatch(buildSwarmFixedExpiryPatch(preset.timestampMs));
      }
    },
    [banner.expiryMode, banner.fixedExpiresAt, onPatch],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        cardWrapper: {
          borderRadius: 12,
          borderWidth: banner.active ? 1.5 : 0,
          borderColor: banner.active ? swarmPalette.border : "transparent",
          overflow: "hidden",
        },
        headerRow: {
          flexDirection: isNarrow ? "column" : "row",
          alignItems: isNarrow ? "stretch" : "center",
          justifyContent: "space-between",
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingVertical: 11,
          gap: 8,
        },
        headerLeft: {
          flex: isNarrow ? undefined : 1,
          width: isNarrow ? "100%" : undefined,
          minWidth: 0,
          gap: 3,
        },
        headerSubtitle: {
          flexShrink: 1,
        },
        titleRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        titleText: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "600",
        },
        headerActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        poolSummaryRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingBottom: 11,
        },
        badgeBase: {
          borderRadius: 999,
          borderWidth: 1,
          paddingHorizontal: 8,
          paddingVertical: 2.5,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        },
        swarmBadge: {
          backgroundColor: swarmPalette.bg,
          borderColor: swarmPalette.border,
        },
        swarmBadgeText: {
          color: swarmPalette.text,
          fontSize: 11,
          fontWeight: "700",
        },
        warningBadge: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusWarning,
        },
        warningBadgeText: {
          color: theme.colors.statusWarning,
          fontSize: 11,
          fontWeight: "600",
        },
        mutedBadge: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
        },
        mutedBadgeText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "500",
        },
        body: {
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        fieldBlock: {
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingVertical: 10,
          gap: 7,
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        fieldBlockFirst: {
          borderTopWidth: 0,
        },
        twoColRow: {
          flexDirection: isCompactLayout ? "column" : "row",
          alignItems: isCompactLayout ? "stretch" : "flex-start",
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        twoColCell: {
          flex: isCompactLayout ? undefined : 1,
          minWidth: 0,
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingVertical: 10,
          gap: 7,
        },
        twoColCellDivider: {
          borderTopColor: theme.colors.border,
          borderTopWidth: isCompactLayout ? StyleSheet.hairlineWidth : 0,
          borderLeftColor: theme.colors.border,
          borderLeftWidth: isCompactLayout ? 0 : StyleSheet.hairlineWidth,
        },
        policySwitchCell: {
          flex: isCompactLayout ? undefined : 1,
          minWidth: 0,
        },
        fieldLabel: {
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "500",
        },
        fieldLabelRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 17,
        },
        offlineToggleBtn: {
          alignSelf: "flex-start",
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 7,
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
        },
        offlineToggleText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "500",
        },
        accordionHeaderBtn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingVertical: 10,
          gap: 8,
        },
        accordionHeaderLeft: {
          flex: 1,
          minWidth: 0,
          gap: 2,
        },
        accordionTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        accordionBody: {
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingTop: 2,
          paddingBottom: 12,
          gap: 8,
        },
        segmentBar: {
          flexDirection: "row",
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 9,
          padding: 3,
          gap: 3,
        },
        segmentBarWrap: {
          flexWrap: isNarrow ? "wrap" : "nowrap",
        },
        segmentBtn: {
          flex: isNarrow ? undefined : 1,
          flexGrow: isNarrow ? 1 : undefined,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: 6,
          paddingHorizontal: 8,
          paddingVertical: 6,
          minHeight: 30,
        },
        segmentBtnActive: {
          backgroundColor: theme.colors.accent,
        },
        segmentBtnSwarmActive: {
          backgroundColor: swarmPalette.bg,
          borderColor: swarmPalette.border,
          borderWidth: 1,
        },
        segmentText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: "500",
        },
        segmentTextActive: {
          color: theme.colors.accentForeground,
          fontWeight: "600",
        },
        segmentTextSwarmActive: {
          color: swarmPalette.text,
          fontWeight: "700",
        },
        presetsAndInputRow: {
          flexDirection: isCompactLayout ? "column" : "row",
          alignItems: isCompactLayout ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 8,
        },
        presetsRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
        },
        presetPill: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 10,
          paddingVertical: 5,
          minWidth: 40,
          alignItems: "center",
          justifyContent: "center",
        },
        presetPillActive: {
          backgroundColor: swarmPalette.bg,
          borderColor: swarmPalette.border,
        },
        presetPillText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500",
        },
        presetPillTextActive: {
          color: swarmPalette.text,
          fontSize: 12,
          fontWeight: "700",
        },
        providerPill: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 10,
          paddingVertical: 5,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
        },
        providerPillActive: {
          backgroundColor: swarmPalette.bg,
          borderColor: swarmPalette.border,
        },
        providerPillOfflineTag: {
          color: theme.colors.foregroundMuted,
          fontSize: 10.5,
          fontWeight: "500",
        },
        policySubBlock: {
          gap: 6,
          paddingTop: 4,
        },
        customInputRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        numberInput: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "600",
          paddingHorizontal: 8,
          paddingVertical: 5,
          width: 68,
          textAlign: "center",
        },
        fixedExpiryPanel: {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 9,
          gap: 8,
        },
        fixedExpiryInputRow: {
          flexDirection: isNarrow ? "column" : "row",
          alignItems: isNarrow ? "stretch" : "center",
          gap: 8,
        },
        fixedExpiryInput: {
          flex: isNarrow ? undefined : 1,
          minWidth: 0,
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "500",
          paddingHorizontal: 10,
          paddingVertical: 6,
        },
        fixedExpiryInputError: {
          borderColor: theme.colors.statusDanger,
        },
        fixedExpiryErrorText: {
          color: theme.colors.statusDanger,
          fontSize: 11.5,
          lineHeight: 16,
          fontWeight: "500",
        },
        chipBtn: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 9,
          paddingVertical: 5,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        },
        chipBtnSwarm: {
          backgroundColor: swarmPalette.bg,
          borderColor: swarmPalette.border,
        },
        chipBtnText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500",
        },
        chipBtnTextSwarm: {
          color: swarmPalette.text,
          fontSize: 12,
          fontWeight: "700",
        },
        chipBtnDisabled: {
          opacity: 0.45,
        },
        expiredBanner: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusWarning,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          flexDirection: isNarrow ? "column" : "row",
          alignItems: isNarrow ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 8,
        },
        expiredText: {
          flex: isNarrow ? undefined : 1,
          width: isNarrow ? "100%" : undefined,
          minWidth: 0,
          color: theme.colors.statusWarning,
          fontSize: 12,
          lineHeight: 17,
          fontWeight: "500",
        },
        safetyBox: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 11,
          paddingVertical: 9,
          gap: 4,
        },
        safetyHeader: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        safetyTitle: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "600",
        },
        safetyBody: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 17,
        },
        autoDispatchNoticeBox: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusWarning,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 11,
          paddingVertical: 9,
          gap: 4,
        },
        autoDispatchNoticeTitle: {
          flex: 1,
          color: theme.colors.statusWarning,
          fontSize: 12,
          fontWeight: "600",
        },
        advancedSwitchesBox: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          overflow: "hidden",
        },
        advancedSwitchItem: {
          paddingHorizontal: 11,
          paddingVertical: 9,
        },
        advancedSwitchDivider: {
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        },
      }),
    [theme, isNarrow, isCompactLayout, banner.active, swarmPalette],
  );

  const modeOptions: readonly {
    readonly id: SwarmConcurrencyMode;
    readonly label: Str;
  }[] = [
    { id: "multiplier", label: t("settings.swarm.modeMultiplier") },
    { id: "target", label: t("settings.swarm.modeTarget") },
  ];

  const policyOptions: readonly {
    readonly id: SwarmProviderPolicy;
    readonly label: Str;
  }[] = SWARM_PROVIDER_POLICIES.map((policy) => ({
    id: policy,
    label:
      policy === "override"
        ? t("settings.swarm.providerPolicyOverride")
        : t("settings.swarm.providerPolicyFilter"),
  }));

  const depthOptions: readonly {
    readonly id: SwarmMaxDepth;
    readonly label: Str;
  }[] = SWARM_MAX_DEPTH_VALUES.map((depth) => ({
    id: depth,
    label:
      depth === 1
        ? t("settings.swarm.maxDepth1")
        : t("settings.swarm.maxDepth2"),
  }));

  const dispatchStyleOptions: readonly {
    readonly id: SwarmDispatchStyle;
    readonly label: Str;
  }[] = SWARM_DISPATCH_STYLES.map((style) => ({
    id: style,
    label: t(resolveSwarmDispatchStyleLabelKey(style)),
  }));

  const bodyVisible = !embedded || expanded;

  const poolPolicy = readSwarmPoolPreferences(swarmMode);
  const poolMetrics = buildSwarmPoolMetrics(null, pool);
  // Without saved preferences, a live pool means that pool mode is on.
  const poolEnabled = poolPolicy?.poolEnabled ?? true;
  const poolHighlighted = banner.active && poolEnabled;

  const renderProviderPill = (option: SwarmProviderOption) => {
    const selected = banner.providers.includes(option.id);
    return (
      <Pressable
        key={`swarm-provider-${option.id}`}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        disabled={disabled}
        onPress={() => {
          dispatchProviderMutation({
            kind: "set_provider",
            provider: option.id,
            selected: !selected,
          });
        }}
        style={[
          styles.providerPill,
          selected ? styles.providerPillActive : null,
          disabled ? styles.chipBtnDisabled : null,
        ]}
      >
        <Text
          style={selected ? styles.presetPillTextActive : styles.presetPillText}
        >
          {option.label}
        </Text>
        {!option.ready ? (
          <Text style={styles.providerPillOfflineTag}>
            {t("settings.swarm.providerOfflineTag")}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  return (
    <View style={styles.cardWrapper}>
      <SettingsCard>
        <View style={styles.headerRow}>
          {embedded ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={() => setExpanded((prev) => !prev)}
              style={styles.headerLeft}
            >
              <View style={styles.titleRow}>
                <Icon
                  name="Zap"
                  size={15}
                  color={
                    banner.active
                      ? swarmPalette.text
                      : banner.expired
                        ? theme.colors.statusWarning
                        : theme.colors.foregroundMuted
                  }
                />
                <Text style={styles.titleText}>{t("settings.swarm.title")}</Text>
                <View
                  style={[
                    styles.badgeBase,
                    banner.active
                      ? styles.swarmBadge
                      : banner.expired
                        ? styles.warningBadge
                        : styles.mutedBadge,
                  ]}
                >
                  <Text
                    style={
                      banner.active
                        ? styles.swarmBadgeText
                        : banner.expired
                          ? styles.warningBadgeText
                          : styles.mutedBadgeText
                    }
                  >
                    {banner.active
                      ? t("settings.swarm.badgeActive")
                      : banner.expired
                        ? t("settings.swarm.badgeExpired")
                        : t("settings.swarm.badgeOff")}
                  </Text>
                </View>
                {scopeLabel !== null ? (
                  <View
                    style={[
                      styles.badgeBase,
                      banner.active && overrideResolution === "unverified"
                        ? styles.warningBadge
                        : banner.active
                          ? styles.swarmBadge
                          : styles.mutedBadge,
                    ]}
                  >
                    <Text
                      style={
                        banner.active && overrideResolution === "unverified"
                          ? styles.warningBadgeText
                          : banner.active
                            ? styles.swarmBadgeText
                            : styles.mutedBadgeText
                      }
                    >
                      {scopeLabel}
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text
                numberOfLines={isNarrow ? undefined : 2}
                style={[styles.mutedText, styles.headerSubtitle]}
              >
                {summarySubtitle}
              </Text>
            </Pressable>
          ) : (
            <View style={styles.headerLeft}>
              <View style={styles.titleRow}>
                <Icon
                  name="Zap"
                  size={15}
                  color={
                    banner.active
                      ? swarmPalette.text
                      : banner.expired
                        ? theme.colors.statusWarning
                        : theme.colors.foregroundMuted
                  }
                />
                <View
                  style={[
                    styles.badgeBase,
                    banner.active
                      ? styles.swarmBadge
                      : banner.expired
                        ? styles.warningBadge
                        : styles.mutedBadge,
                  ]}
                >
                  <Text
                    style={
                      banner.active
                        ? styles.swarmBadgeText
                        : banner.expired
                          ? styles.warningBadgeText
                          : styles.mutedBadgeText
                    }
                  >
                    {banner.active
                      ? t("settings.swarm.badgeActive")
                      : banner.expired
                        ? t("settings.swarm.badgeExpired")
                        : t("settings.swarm.badgeOff")}
                  </Text>
                </View>
                {scopeLabel !== null ? (
                  <View
                    style={[
                      styles.badgeBase,
                      banner.active && overrideResolution === "unverified"
                        ? styles.warningBadge
                        : banner.active
                          ? styles.swarmBadge
                          : styles.mutedBadge,
                    ]}
                  >
                    <Text
                      style={
                        banner.active && overrideResolution === "unverified"
                          ? styles.warningBadgeText
                          : banner.active
                            ? styles.swarmBadgeText
                            : styles.mutedBadgeText
                      }
                    >
                      {scopeLabel}
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text style={[styles.mutedText, styles.headerSubtitle]}>
                {summarySubtitle}
              </Text>
            </View>
          )}

          <View style={styles.headerActions}>
            <Pressable
              accessibilityRole="button"
              disabled={disabled}
              onPress={() => handleToggleSwitch(!banner.active)}
              style={[
                styles.chipBtn,
                banner.active ? null : styles.chipBtnSwarm,
                disabled ? styles.chipBtnDisabled : null,
              ]}
            >
              <Text
                style={
                  banner.active ? styles.chipBtnText : styles.chipBtnTextSwarm
                }
              >
                {banner.active
                  ? t("settings.overview.swarmDisableAction")
                  : banner.expired
                    ? t("settings.swarm.reenableAction")
                    : t("settings.overview.swarmEnableAction")}
              </Text>
            </Pressable>

            {embedded ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded }}
                onPress={() => setExpanded((prev) => !prev)}
                style={styles.chipBtn}
              >
                <Text style={styles.chipBtnText}>
                  {expanded
                    ? t("settings.swarm.collapseAction")
                    : t("settings.swarm.configureAction")}
                </Text>
                <Icon
                  name={expanded ? "ChevronDown" : "ChevronRight"}
                  size={13}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>
            ) : null}
          </View>
        </View>

        {poolPolicy || poolMetrics ? (
          <View testID="swarm-mode-pool-summary" style={styles.poolSummaryRow}>
            <View
              style={[
                styles.badgeBase,
                poolHighlighted ? styles.swarmBadge : styles.mutedBadge,
              ]}
            >
              <Text
                style={
                  poolHighlighted ? styles.swarmBadgeText : styles.mutedBadgeText
                }
              >
                {`${ts("members.workerPool.title")} · ${
                  poolEnabled ? t("panel.segmentOn") : t("panel.segmentOff")
                }`}
              </Text>
            </View>
            {poolPolicy?.poolEnabled ? (
              <View style={[styles.badgeBase, styles.mutedBadge]}>
                <Text style={styles.mutedBadgeText}>
                  {`${
                    poolPolicy.workerPosting === "propose"
                      ? ts("board.workerProposedBadge")
                      : ts("board.workerPostedBadge")
                  } · ${
                    poolPolicy.workerPosting === "off"
                      ? t("panel.segmentOff")
                      : t("panel.segmentOn")
                  }`}
                </Text>
              </View>
            ) : null}
            {poolMetrics ? (
              <Text style={styles.mutedText}>
                {[
                  ts("members.workerPool.target", {
                    count: poolMetrics.desiredWorkers,
                  }),
                  ts("members.workerPool.working", {
                    count: poolMetrics.workingWorkers,
                  }),
                  ts("members.workerPool.idle", {
                    count: poolMetrics.idleWorkers,
                  }),
                  ...(poolMetrics.stoppedWorkers > 0
                    ? [
                        ts("members.workerPool.stopped", {
                          count: poolMetrics.stoppedWorkers,
                        }),
                      ]
                    : []),
                ].join(" · ")}
              </Text>
            ) : null}
          </View>
        ) : null}

        {bodyVisible ? (
          <View style={styles.body}>
            {embedded ? (
              <SettingsSwitch
                label={t("settings.swarm.switchLabel")}
                hint={t("settings.swarm.switchHint")}
                value={banner.active}
                disabled={disabled}
                onValueChange={handleToggleSwitch}
              />
            ) : null}

            {banner.expired ? (
              <View style={[styles.fieldBlock, !embedded ? styles.fieldBlockFirst : null]}>
                <View style={styles.expiredBanner}>
                  <Text style={styles.expiredText}>
                    {t("settings.swarm.expiredNotice")}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={disabled}
                    onPress={() => handleToggleSwitch(true)}
                    style={[
                      styles.chipBtn,
                      styles.chipBtnSwarm,
                      disabled ? styles.chipBtnDisabled : null,
                    ]}
                  >
                    <Text style={styles.chipBtnTextSwarm}>
                      {t("settings.swarm.reenableAction")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            {/* Target provider scope (online + selected offline visible; unselected offline collapsed) */}
            <View
              style={[
                styles.fieldBlock,
                !embedded && !banner.expired ? styles.fieldBlockFirst : null,
              ]}
            >
              <Text style={styles.fieldLabel}>
                {t("settings.swarm.providerScopeLabel")}
              </Text>
              <View style={styles.presetsRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{
                    selected: banner.providers.length === 0,
                  }}
                  disabled={disabled}
                  onPress={() => {
                    if (banner.providers.length > 0) {
                      dispatchProviderMutation({ kind: "clear_all" });
                    }
                  }}
                  style={[
                    styles.providerPill,
                    banner.providers.length === 0
                      ? styles.providerPillActive
                      : null,
                    disabled ? styles.chipBtnDisabled : null,
                  ]}
                >
                  <Text
                    style={
                      banner.providers.length === 0
                        ? styles.presetPillTextActive
                        : styles.presetPillText
                    }
                  >
                    {t("settings.swarm.providerAllOption")}
                  </Text>
                </Pressable>

                {partitionedProviders.visible.map(renderProviderPill)}
                {offlineProvidersExpanded
                  ? partitionedProviders.collapsedOffline.map(renderProviderPill)
                  : null}
              </View>

              {partitionedProviders.hiddenOfflineCount > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: offlineProvidersExpanded }}
                  onPress={() =>
                    setOfflineProvidersExpanded((prev) => !prev)
                  }
                  style={styles.offlineToggleBtn}
                >
                  <Text style={styles.offlineToggleText}>
                    {offlineProvidersExpanded
                      ? t("settings.swarm.hideOfflineProvidersAction", {
                          count: partitionedProviders.hiddenOfflineCount,
                        })
                      : t("settings.swarm.showOfflineProvidersAction", {
                          count: partitionedProviders.hiddenOfflineCount,
                        })}
                  </Text>
                  <Icon
                    name={offlineProvidersExpanded ? "ChevronUp" : "ChevronDown"}
                    size={13}
                    color={theme.colors.foregroundMuted}
                  />
                </Pressable>
              ) : null}
            </View>

            {/* Row 2: Other-provider policy + Concurrency scaling mode (2-col on wide, 1-col on compact) */}
            <View style={styles.twoColRow}>
              {banner.providers.length > 0 ? (
                <View style={styles.twoColCell}>
                  <Text style={styles.fieldLabel}>
                    {t("settings.swarm.providerPolicyLabel")}
                  </Text>
                  <View
                    accessibilityRole="tablist"
                    style={[styles.segmentBar, styles.segmentBarWrap]}
                  >
                    {policyOptions.map((option) => {
                      const selected = banner.providerPolicy === option.id;
                      return (
                        <Pressable
                          key={`policy-${option.id}`}
                          accessibilityRole="tab"
                          accessibilityState={{ selected }}
                          disabled={disabled}
                          onPress={() => {
                            if (banner.providerPolicy !== option.id) {
                              void onPatch({ providerPolicy: option.id });
                            }
                          }}
                          style={[
                            styles.segmentBtn,
                            selected ? styles.segmentBtnSwarmActive : null,
                            disabled ? styles.chipBtnDisabled : null,
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.segmentText,
                              selected ? styles.segmentTextSwarmActive : null,
                            ]}
                          >
                            {option.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              <View
                style={[
                  styles.twoColCell,
                  banner.providers.length > 0 ? styles.twoColCellDivider : null,
                ]}
              >
                <Text style={styles.fieldLabel}>
                  {t("settings.swarm.modeLabel")}
                </Text>
                <View accessibilityRole="tablist" style={styles.segmentBar}>
                  {modeOptions.map((option) => {
                    const selected = banner.concurrencyMode === option.id;
                    return (
                      <Pressable
                        key={option.id}
                        accessibilityRole="tab"
                        accessibilityState={{ selected }}
                        disabled={disabled}
                        onPress={() => {
                          if (banner.concurrencyMode !== option.id) {
                            void onPatch({ concurrencyMode: option.id });
                          }
                        }}
                        style={[
                          styles.segmentBtn,
                          selected ? styles.segmentBtnSwarmActive : null,
                          disabled ? styles.chipBtnDisabled : null,
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.segmentText,
                            selected ? styles.segmentTextSwarmActive : null,
                          ]}
                        >
                          {option.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>

            {/* Row 3: Concurrency presets/custom input + Swarm hierarchy depth (2-col on wide, 1-col on compact) */}
            <View style={styles.twoColRow}>
              <View style={styles.twoColCell}>
                {banner.concurrencyMode === "multiplier" ? (
                  <>
                    <Text style={styles.fieldLabel}>
                      {t("settings.swarm.multiplierLabel", {
                        max: MAX_SWARM_MULTIPLIER,
                      })}
                    </Text>
                    <View style={styles.presetsRow}>
                      {SWARM_MULTIPLIER_PRESETS.map((preset) => {
                        const selected = banner.multiplier === preset;
                        return (
                          <Pressable
                            key={`mult-${preset}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            disabled={disabled}
                            onPress={() => {
                              setMultiplierInput(String(preset));
                              if (banner.multiplier !== preset) {
                                void onPatch({ multiplier: preset });
                              }
                            }}
                            style={[
                              styles.presetPill,
                              selected ? styles.presetPillActive : null,
                              disabled ? styles.chipBtnDisabled : null,
                            ]}
                          >
                            <Text
                              style={
                                selected
                                  ? styles.presetPillTextActive
                                  : styles.presetPillText
                              }
                            >
                              ×{preset}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                    <View style={styles.customInputRow}>
                      <Text style={styles.mutedText}>
                        {t("settings.swarm.multiplierCustomLabel")}
                      </Text>
                      <TextInput
                        value={multiplierInput}
                        keyboardType="number-pad"
                        editable={!disabled}
                        accessibilityLabel={t(
                          "settings.swarm.multiplierLabel",
                          { max: MAX_SWARM_MULTIPLIER },
                        )}
                        style={styles.numberInput}
                        onChangeText={setMultiplierInput}
                        onBlur={handleCommitMultiplier}
                        onSubmitEditing={handleCommitMultiplier}
                      />
                      <Text style={styles.mutedText}>
                        2–{MAX_SWARM_MULTIPLIER}
                      </Text>
                    </View>
                  </>
                ) : (
                  <>
                    <Text style={styles.fieldLabel}>
                      {t("settings.swarm.targetLabel", {
                        max: MAX_MEMBER_CONCURRENCY,
                      })}
                    </Text>
                    <View style={styles.presetsRow}>
                      {SWARM_TARGET_PRESETS.map((preset) => {
                        const selected = banner.targetConcurrency === preset;
                        return (
                          <Pressable
                            key={`target-${preset}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            disabled={disabled}
                            onPress={() => {
                              setTargetInput(String(preset));
                              if (banner.targetConcurrency !== preset) {
                                void onPatch({ targetConcurrency: preset });
                              }
                            }}
                            style={[
                              styles.presetPill,
                              selected ? styles.presetPillActive : null,
                              disabled ? styles.chipBtnDisabled : null,
                            ]}
                          >
                            <Text
                              style={
                                selected
                                  ? styles.presetPillTextActive
                                  : styles.presetPillText
                              }
                            >
                              {preset}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                    <View style={styles.customInputRow}>
                      <Text style={styles.mutedText}>
                        {t("settings.swarm.targetCustomLabel")}
                      </Text>
                      <TextInput
                        value={targetInput}
                        keyboardType="number-pad"
                        editable={!disabled}
                        accessibilityLabel={t("settings.swarm.targetLabel", {
                          max: MAX_MEMBER_CONCURRENCY,
                        })}
                        style={styles.numberInput}
                        onChangeText={setTargetInput}
                        onBlur={handleCommitTarget}
                        onSubmitEditing={handleCommitTarget}
                      />
                      <Text style={styles.mutedText}>
                        1–{MAX_MEMBER_CONCURRENCY}
                      </Text>
                    </View>
                  </>
                )}
              </View>

              <View style={[styles.twoColCell, styles.twoColCellDivider]}>
                <Text style={styles.fieldLabel}>
                  {t("settings.swarm.maxDepthLabel")}
                </Text>
                <View
                  accessibilityRole="tablist"
                  style={[styles.segmentBar, styles.segmentBarWrap]}
                >
                  {depthOptions.map((option) => {
                    const selected = banner.maxDepth === option.id;
                    return (
                      <Pressable
                        key={`depth-${option.id}`}
                        accessibilityRole="tab"
                        accessibilityState={{ selected }}
                        disabled={disabled}
                        onPress={() => {
                          if (banner.maxDepth !== option.id) {
                            void onPatch({ maxDepth: option.id });
                          }
                        }}
                        style={[
                          styles.segmentBtn,
                          selected ? styles.segmentBtnSwarmActive : null,
                          disabled ? styles.chipBtnDisabled : null,
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.segmentText,
                            selected ? styles.segmentTextSwarmActive : null,
                          ]}
                        >
                          {option.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>

            {/* Task scheduling style (balanced / aggressive) */}
            <View style={styles.fieldBlock}>
              <Text style={styles.fieldLabel}>
                {t("settings.swarm.dispatchStyleLabel")}
              </Text>
              <View
                accessibilityRole="tablist"
                style={[styles.segmentBar, styles.segmentBarWrap]}
              >
                {dispatchStyleOptions.map((option) => {
                  const selected = banner.dispatchStyle === option.id;
                  return (
                    <Pressable
                      key={`dispatch-style-${option.id}`}
                      accessibilityRole="tab"
                      accessibilityState={{ selected, disabled }}
                      disabled={disabled}
                      onPress={() => {
                        if (banner.dispatchStyle !== option.id) {
                          void onPatch({ dispatchStyle: option.id });
                        }
                      }}
                      style={[
                        styles.segmentBtn,
                        selected ? styles.segmentBtnSwarmActive : null,
                        disabled ? styles.chipBtnDisabled : null,
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.segmentText,
                          selected ? styles.segmentTextSwarmActive : null,
                        ]}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text style={styles.mutedText}>
                {t(resolveSwarmDispatchStyleHintKey(banner.dispatchStyle))}
              </Text>
            </View>

            {/* Row 4: Auto-expiry duration / fixed-time / manual segmented switcher */}
            <View style={styles.fieldBlock}>
              <Text style={styles.fieldLabel}>
                {t("settings.swarm.durationLabel")}
              </Text>
              <View
                accessibilityRole="tablist"
                style={[styles.segmentBar, styles.segmentBarWrap]}
              >
                {EXPIRY_SEGMENT_OPTIONS.map((option) => {
                  const isUntilVisible =
                    untilEditorOpen || banner.expiryMode === "until";
                  const selected =
                    option.kind === "until"
                      ? isUntilVisible
                      : option.kind === "manual"
                        ? !untilEditorOpen && banner.expiryMode === "manual"
                        : !untilEditorOpen &&
                          banner.expiryMode === "duration" &&
                          banner.durationHours === option.hours;
                  const key =
                    option.kind === "duration"
                      ? `dur-${option.hours}`
                      : option.kind;
                  const label =
                    option.kind === "until"
                      ? t("settings.swarm.durationUntilOption")
                      : option.kind === "manual"
                        ? t("settings.swarm.durationManualOption")
                        : t("settings.swarm.durationHoursOption", {
                            hours: option.hours,
                          });
                  return (
                    <Pressable
                      key={key}
                      accessibilityRole="tab"
                      accessibilityState={{ selected }}
                      disabled={disabled}
                      onPress={() => {
                        if (option.kind === "until") {
                          const now = Date.now();
                          setUntilEditorOpen(true);
                          setPresetClockNowMs(now);
                          setFixedExpiryError(null);
                          if (
                            fixedExpiryDraft.source !== "user" ||
                            !fixedExpiryDraft.input.trim()
                          ) {
                            setFixedExpiryDraft(
                              createInitialSwarmFixedExpiryDraft(
                                banner.fixedExpiresAt,
                                now,
                              ),
                            );
                          }
                          return;
                        }
                        setUntilEditorOpen(false);
                        setFixedExpiryError(null);
                        setFixedExpiryDraft(
                          createInitialSwarmFixedExpiryDraft(
                            banner.fixedExpiresAt,
                            Date.now(),
                          ),
                        );
                        if (option.kind === "manual") {
                          if (
                            banner.expiryMode !== "manual" ||
                            banner.durationHours !== null
                          ) {
                            void onPatch({ durationHours: null });
                          }
                          return;
                        }
                        if (
                          banner.expiryMode !== "duration" ||
                          banner.durationHours !== option.hours
                        ) {
                          void onPatch({ durationHours: option.hours });
                        }
                      }}
                      style={[
                        styles.segmentBtn,
                        selected ? styles.segmentBtnSwarmActive : null,
                        disabled ? styles.chipBtnDisabled : null,
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.segmentText,
                          selected ? styles.segmentTextSwarmActive : null,
                        ]}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {untilEditorOpen || banner.expiryMode === "until" ? (
                <View style={styles.fixedExpiryPanel}>
                  <View style={styles.fixedExpiryInputRow}>
                    <TextInput
                      value={fixedExpiryDraft.input}
                      placeholder={t("settings.swarm.fixedExpiryPlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      editable={!disabled}
                      autoCapitalize="none"
                      autoCorrect={false}
                      accessibilityLabel={t("settings.swarm.fixedExpiryInputA11y")}
                      style={[
                        styles.fixedExpiryInput,
                        fixedExpiryError ? styles.fixedExpiryInputError : null,
                      ]}
                      onChangeText={(text) => {
                        setFixedExpiryDraft({
                          input: text,
                          source: "user",
                          preservedSavedTimestampMs: null,
                          autoDraftTimestampMs: null,
                        });
                        if (fixedExpiryError !== null) {
                          setFixedExpiryError(null);
                        }
                      }}
                      onSubmitEditing={handleApplyFixedExpiry}
                    />
                    <Pressable
                      accessibilityRole="button"
                      disabled={disabled}
                      onPress={handleApplyFixedExpiry}
                      style={[
                        styles.chipBtn,
                        styles.chipBtnSwarm,
                        disabled ? styles.chipBtnDisabled : null,
                      ]}
                    >
                      <Text style={styles.chipBtnTextSwarm}>
                        {t("settings.swarm.fixedExpiryApplyAction")}
                      </Text>
                    </Pressable>
                  </View>

                  <View style={styles.presetsRow}>
                    {fixedExpiryPresets.map((preset) => {
                      const presetSelected =
                        banner.expiryMode === "until" &&
                        banner.fixedExpiresAt === preset.timestampMs;
                      const presetDisabled = disabled || preset.disabled;
                      const presetLabel =
                        preset.id === "tonight_2359"
                          ? t("settings.swarm.fixedExpiryPresetTonight")
                          : preset.id === "tomorrow_0900"
                            ? t("settings.swarm.fixedExpiryPresetTomorrowMorning")
                            : t("settings.swarm.fixedExpiryPresetTomorrowNight");
                      return (
                        <Pressable
                          key={`fixed-preset-${preset.id}`}
                          accessibilityRole="button"
                          accessibilityState={{
                            selected: presetSelected,
                            disabled: presetDisabled,
                          }}
                          disabled={presetDisabled}
                          onPress={() =>
                            handleSelectFixedExpiryPreset(preset)
                          }
                          style={[
                            styles.presetPill,
                            presetSelected ? styles.presetPillActive : null,
                            presetDisabled ? styles.chipBtnDisabled : null,
                          ]}
                        >
                          <Text
                            style={
                              presetSelected
                                ? styles.presetPillTextActive
                                : styles.presetPillText
                            }
                          >
                            {presetLabel}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  {fixedExpiryError ? (
                    <Text style={styles.fixedExpiryErrorText}>
                      {fixedExpiryError === "in_past"
                        ? t("settings.swarm.fixedExpiryErrorPast")
                        : fixedExpiryError === "invalid_date"
                          ? t("settings.swarm.fixedExpiryErrorInvalidDate")
                          : t("settings.swarm.fixedExpiryErrorFormat")}
                    </Text>
                  ) : (
                    <Text style={styles.mutedText}>
                      {t("settings.swarm.fixedExpiryFormatHint")}
                    </Text>
                  )}
                </View>
              ) : null}
            </View>

            {/* Runtime fallback / rejection warning (only shown when a real runtime downgrade/rejection occurs) */}
            {autoDispatchNotice.visible &&
            (autoDispatchNotice.state === "policy_rejected" ||
              autoDispatchNotice.state === "fallback_manual") ? (
              <View style={styles.fieldBlock}>
                <View style={styles.autoDispatchNoticeBox}>
                  <View style={styles.safetyHeader}>
                    <Icon
                      name="AlertTriangle"
                      size={13}
                      color={theme.colors.statusWarning}
                    />
                    <Text style={styles.autoDispatchNoticeTitle}>
                      {autoDispatchNotice.state === "policy_rejected"
                        ? t("settings.swarm.autoDispatchStatusRejectedTitle")
                        : t("settings.swarm.autoDispatchStatusFallbackTitle")}
                    </Text>
                  </View>
                  <Text style={styles.safetyBody}>
                    {t(
                      resolveSwarmAutoDispatchReasonKey(
                        autoDispatchNotice.reasonCode,
                        autoDispatchNotice.state,
                      ),
                    )}
                  </Text>
                </View>
              </View>
            ) : null}

            {/* Secondary default-collapsed accordion: Advanced options & notes */}
            <View style={styles.body}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: safetyExpanded }}
                onPress={() => setSafetyExpanded((prev) => !prev)}
                style={styles.accordionHeaderBtn}
              >
                <View style={styles.accordionHeaderLeft}>
                  <View style={styles.accordionTitleRow}>
                    <Icon
                      name="Info"
                      size={13}
                      color={
                        banner.active
                          ? swarmPalette.text
                          : theme.colors.foregroundMuted
                      }
                    />
                    <Text style={styles.safetyTitle}>
                      {t("settings.swarm.advancedNotesTitle")}
                    </Text>
                  </View>
                  <Text numberOfLines={1} style={styles.mutedText}>
                    {t("settings.swarm.advancedNotesSummary")}
                  </Text>
                </View>
                <Icon
                  name={safetyExpanded ? "ChevronDown" : "ChevronRight"}
                  size={15}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>

              {safetyExpanded ? (
                <View style={styles.accordionBody}>
                  <View style={styles.advancedSwitchesBox}>
                    <View style={styles.advancedSwitchItem}>
                      <SettingsSwitch
                        label={t("settings.swarm.autoDispatchLabel")}
                        hint={t("settings.swarm.autoDispatchShortHint")}
                        value={banner.autoDispatch}
                        disabled={disabled}
                        onValueChange={(nextValue) => {
                          if (banner.autoDispatch !== nextValue) {
                            void onPatch({ autoDispatch: nextValue });
                          }
                        }}
                      />
                    </View>
                    <View
                      style={[
                        styles.advancedSwitchItem,
                        styles.advancedSwitchDivider,
                      ]}
                    >
                      <SettingsSwitch
                        label={t("settings.swarm.peerWakeLabel")}
                        hint={t("settings.swarm.peerWakeShortHint")}
                        value={banner.peerWake}
                        disabled={disabled}
                        onValueChange={(nextValue) => {
                          if (banner.peerWake !== nextValue) {
                            void onPatch({ peerWake: nextValue });
                          }
                        }}
                      />
                    </View>
                    <View
                      style={[
                        styles.advancedSwitchItem,
                        styles.advancedSwitchDivider,
                      ]}
                    >
                      <SettingsSwitch
                        label={t("settings.swarm.enforceSwarmDispatchLabel")}
                        hint={t("settings.swarm.enforceSwarmDispatchHint")}
                        value={banner.enforceSwarmDispatch}
                        disabled={disabled}
                        onValueChange={(nextValue) => {
                          if (banner.enforceSwarmDispatch !== nextValue) {
                            void onPatch({ enforceSwarmDispatch: nextValue });
                          }
                        }}
                      />
                    </View>
                  </View>

                  <View style={styles.safetyBox}>
                    <View style={styles.safetyHeader}>
                      <Icon
                        name="Info"
                        size={13}
                        color={
                          banner.active
                            ? swarmPalette.text
                            : theme.colors.foregroundMuted
                        }
                      />
                      <Text style={styles.safetyTitle}>
                        {t("settings.swarm.safetyNoticeTitle")}
                      </Text>
                    </View>
                    <Text style={styles.safetyBody}>
                      {t("settings.swarm.safetyNoticeBody")}
                    </Text>
                    <Text style={styles.safetyBody}>
                      {t("settings.swarm.providerScopeHint")}
                    </Text>
                    {banner.providers.length > 0 ? (
                      <Text style={styles.safetyBody}>
                        {banner.providerPolicy === "override"
                          ? t("settings.swarm.providerPolicyOverrideHint")
                          : t("settings.swarm.providerPolicyFilterHint")}
                      </Text>
                    ) : null}
                    <Text style={styles.safetyBody}>
                      {banner.concurrencyMode === "multiplier"
                        ? t("settings.swarm.multiplierHint", {
                            cap: MAX_MEMBER_CONCURRENCY,
                          })
                        : t("settings.swarm.targetHint")}
                    </Text>
                    <Text style={styles.safetyBody}>
                      {t("settings.swarm.maxDepthHint", {
                        count: DEFAULT_LEAD_MAX_HELPERS,
                      })}
                    </Text>
                    <Text style={styles.safetyBody}>
                      {t("settings.swarm.durationHint")}
                    </Text>
                    <Text style={styles.safetyBody}>
                      {t("settings.swarm.autoDispatchHint")}
                    </Text>
                    <Text style={styles.safetyBody}>
                      {t("settings.swarm.peerWakeHint")}
                    </Text>
                  </View>
                </View>
              ) : null}
            </View>
          </View>
        ) : null}
      </SettingsCard>
    </View>
  );
}
