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
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { MAX_MEMBER_CONCURRENCY } from "../shared/settings.ts";
import {
  MAX_SWARM_MULTIPLIER,
  SWARM_DURATION_PRESETS_HOURS,
  SWARM_MAX_DEPTH_VALUES,
  SWARM_MULTIPLIER_PRESETS,
  SWARM_PROVIDER_POLICIES,
  SWARM_TARGET_PRESETS,
  type SwarmConcurrencyMode,
  type SwarmDurationHours,
  type SwarmMaxDepth,
  type SwarmProviderPolicy,
} from "../shared/swarm-mode.ts";
import { messages } from "./messages.ts";
import { getSwarmBadgePalette } from "./model-spec-pills.tsx";
import {
  applySwarmProviderMutation,
  deriveSwarmAutoDispatchNotice,
  formatSwarmProviderScope,
  formatSwarmRemainingTime,
  parseMemberConcurrencyInput,
  partitionSwarmProviderOptions,
  type SwarmAutoDispatchRuntimeStatus,
  type SwarmBannerView,
  type SwarmModePatchInput,
  type SwarmOverrideResolutionStatus,
  type SwarmProviderMutation,
  type SwarmProviderOption,
} from "./settings-layout-model.ts";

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
  readonly onToggle: (enabled: Bool) => Promise<Bool> | void;
  readonly onPatch: (patch: SwarmModePatchInput) => Promise<Bool> | void;
  readonly onMutateProviders?: (
    mutation: SwarmProviderMutation,
  ) => Promise<Bool> | void;
}

const DURATION_OPTIONS: readonly SwarmDurationHours[] = [
  ...SWARM_DURATION_PRESETS_HOURS,
  null,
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
  onToggle,
  onPatch,
  onMutateProviders,
}: SwarmModeCardProps) {
  const { t, locale: translationLocale } = useTranslation(messages);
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

  useEffect(() => {
    setMultiplierInput(String(banner.multiplier));
  }, [banner.multiplier, resetRevision]);

  useEffect(() => {
    setTargetInput(String(banner.targetConcurrency));
  }, [banner.targetConcurrency, resetRevision]);

  useEffect(() => {
    if (!embedded || banner.active) {
      setExpanded(true);
    }
  }, [embedded, banner.active]);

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

  const remainingLabel = formatSwarmRemainingTime(
    banner.remainingMs,
    effectiveLocale,
  );

  const baseSummarySubtitle = banner.active
    ? banner.manual || remainingLabel === null
      ? t("settings.swarm.subtitleActiveManual", { strategy: strategyLabel })
      : t("settings.swarm.subtitleActiveTimed", {
          strategy: strategyLabel,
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
      }
      void onToggle(nextEnabled);
    },
    [onToggle],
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
          alignItems: isNarrow ? "flex-start" : "center",
          justifyContent: "space-between",
          paddingHorizontal: isNarrow ? 12 : 16,
          paddingVertical: 11,
          gap: 8,
        },
        headerLeft: {
          flex: 1,
          gap: 3,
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
          flex: 1,
          color: theme.colors.statusWarning,
          fontSize: 12,
          lineHeight: 17,
          fontWeight: "500",
        },
        safetyBox: {
          backgroundColor: theme.colors.surface2,
          borderColor: banner.active ? swarmPalette.border : theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          gap: 4,
        },
        safetyHeader: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
        },
        safetyTitle: {
          color: banner.active ? swarmPalette.text : theme.colors.foreground,
          fontSize: 12,
          fontWeight: "600",
        },
        safetyBody: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 17,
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

  const bodyVisible = !embedded || expanded;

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
              <Text numberOfLines={2} style={styles.mutedText}>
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
              <Text numberOfLines={1} style={styles.mutedText}>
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

            {/* Row 4: Auto-expiry duration segmented switcher */}
            <View style={styles.fieldBlock}>
              <Text style={styles.fieldLabel}>
                {t("settings.swarm.durationLabel")}
              </Text>
              <View
                accessibilityRole="tablist"
                style={[styles.segmentBar, styles.segmentBarWrap]}
              >
                {DURATION_OPTIONS.map((duration) => {
                  const selected = banner.durationHours === duration;
                  const label =
                    duration === null
                      ? t("settings.swarm.durationManualOption")
                      : t("settings.swarm.durationHoursOption", {
                          hours: duration,
                        });
                  return (
                    <Pressable
                      key={duration === null ? "manual" : `dur-${duration}`}
                      accessibilityRole="tab"
                      accessibilityState={{ selected }}
                      disabled={disabled}
                      onPress={() => {
                        if (banner.durationHours !== duration) {
                          void onPatch({ durationHours: duration });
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
            </View>

            {/* Row 5: Direct auto-dispatch + P2P peer wake switches (2-col on wide, 1-col on compact) */}
            <View style={styles.twoColRow}>
              <View style={styles.policySwitchCell}>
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
                style={[styles.policySwitchCell, styles.twoColCellDivider]}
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
            </View>

            {/* Truthful auto-dispatch policy precondition & runtime verification/fallback status */}
            {autoDispatchNotice.state !== "disabled" ? (
              <View style={styles.safetyBox}>
                <View style={styles.safetyHeader}>
                  <Icon
                    name={
                      autoDispatchNotice.tone === "warning"
                        ? "AlertTriangle"
                        : "Info"
                    }
                    size={13}
                    color={
                      autoDispatchNotice.tone === "warning"
                        ? theme.colors.statusWarning
                        : autoDispatchNotice.tone === "success"
                          ? theme.colors.statusSuccess
                          : theme.colors.accent
                    }
                  />
                  <Text style={styles.safetyTitle}>
                    {autoDispatchNotice.state === "policy_evaluated_per_dispatch"
                      ? t("settings.swarm.autoDispatchPolicyTitle")
                      : autoDispatchNotice.state === "policy_rejected"
                        ? t("settings.swarm.autoDispatchStatusRejectedTitle")
                        : autoDispatchNotice.state === "fallback_manual"
                          ? t("settings.swarm.autoDispatchStatusFallbackTitle")
                          : autoDispatchNotice.state === "worktree_verified"
                            ? t("settings.swarm.autoDispatchStatusVerifiedTitle")
                            : t("settings.swarm.autoDispatchStatusUnverifiedTitle")}
                  </Text>
                </View>
                <Text style={styles.safetyBody}>
                  {autoDispatchNotice.state === "policy_evaluated_per_dispatch"
                    ? t("settings.swarm.autoDispatchPolicyBody")
                    : autoDispatchNotice.state === "policy_rejected"
                      ? t("settings.swarm.autoDispatchRejectedReasonBody", {
                          reason:
                            autoDispatchNotice.detail ??
                            autoDispatchNotice.reasonCode ??
                            "",
                        })
                      : autoDispatchNotice.state === "fallback_manual"
                        ? autoDispatchNotice.reasonCode ===
                          "WORKSPACE_CREATE_UNAUTHORIZED"
                          ? t(
                              "settings.swarm.autoDispatchFallbackUnauthorizedBody",
                            )
                          : t("settings.swarm.autoDispatchFallbackReasonBody", {
                              reason:
                                autoDispatchNotice.detail ??
                                autoDispatchNotice.reasonCode ??
                                "",
                            })
                        : autoDispatchNotice.state === "worktree_verified"
                          ? t("settings.swarm.autoDispatchStatusVerifiedBody")
                          : t(
                              "settings.swarm.autoDispatchStatusUnverifiedBody",
                            )}
                </Text>
              </View>
            ) : null}

            {/* Secondary default-collapsed accordion: Advanced notes & safety policy */}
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
                      {t("settings.swarm.maxDepthHint")}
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
