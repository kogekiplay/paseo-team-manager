import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { ProviderCatalogEntry } from "../shared/contracts.ts";
import {
  buildModelSpecPills,
  isDarkSurfaceColor,
  type MemberConfigSummaryInput,
  type ModePillTone,
  type ModelSpecPill,
  type ThinkingPillTier,
} from "./team-state.ts";

export interface PillPalette {
  readonly bg: string;
  readonly border: string;
  readonly text: string;
}

export interface ProviderPillPalette extends PillPalette {
  readonly dot: string;
}

interface DualPalette<T> {
  readonly light: T;
  readonly dark: T;
}

const PROVIDER_BRAND_PALETTES: Readonly<
  Record<string, DualPalette<ProviderPillPalette>>
> = {
  codex: {
    light: { bg: "#E6F6F0", border: "#8ED5BC", text: "#0B6B52", dot: "#10A37F" },
    dark: { bg: "#122E27", border: "#1F6E59", text: "#6EE7C7", dot: "#34D399" },
  },
  antigravity: {
    light: { bg: "#EAF2FF", border: "#9EC2FA", text: "#1B52C2", dot: "#3B82F6" },
    dark: { bg: "#152540", border: "#2E5AA8", text: "#8BB8FF", dot: "#60A5FA" },
  },
  claude: {
    light: { bg: "#FDF0EB", border: "#EEB49E", text: "#B24722", dot: "#D97757" },
    dark: { bg: "#38211A", border: "#8F4830", text: "#F7AA8E", dot: "#E38C6D" },
  },
};

const CUSTOM_PROVIDER_PALETTES: readonly DualPalette<ProviderPillPalette>[] = [
  // Indigo violet
  {
    light: { bg: "#EEF0FF", border: "#B8C0F7", text: "#3C46B8", dot: "#5B67E5" },
    dark: { bg: "#1D2040", border: "#464FA6", text: "#A8B2FF", dot: "#7E8BFF" },
  },
  // Lake cyan
  {
    light: { bg: "#E6F6F8", border: "#91D1DC", text: "#0E6877", dot: "#149BB0" },
    dark: { bg: "#122B30", border: "#246A78", text: "#7CD8E8", dot: "#38BFD4" },
  },
  // Rose magenta
  {
    light: { bg: "#FCEEF4", border: "#EBB0C9", text: "#A32A60", dot: "#D94B8A" },
    dark: { bg: "#361926", border: "#8A365B", text: "#F5A3C6", dot: "#EB6BA4" },
  },
  // Slate teal
  {
    light: { bg: "#EAF3F5", border: "#A4C6CE", text: "#2C5E6B", dot: "#478596" },
    dark: { bg: "#18282E", border: "#3B626E", text: "#98C5D1", dot: "#66A3B5" },
  },
];

const THINKING_PALETTES: Readonly<
  Record<ThinkingPillTier, DualPalette<PillPalette>>
> = {
  max: {
    light: { bg: "#F3ECFF", border: "#C7AEF8", text: "#6B2FD0" },
    dark: { bg: "#261B3D", border: "#6942B8", text: "#CCB3FF" },
  },
  high: {
    light: { bg: "#EDF0FF", border: "#B5C0FA", text: "#3E4AC9" },
    dark: { bg: "#1C2140", border: "#4854AD", text: "#AAB7FF" },
  },
  standard: {
    light: { bg: "#ECF7FC", border: "#A8D6EB", text: "#1E698A" },
    dark: { bg: "#162A36", border: "#326B87", text: "#8BD4F4" },
  },
};

const MODE_PALETTES: Readonly<Record<ModePillTone, DualPalette<PillPalette>>> = {
  elevated: {
    light: { bg: "#FEF1E6", border: "#F3B07A", text: "#BF4A0C" },
    dark: { bg: "#382012", border: "#9C4E1D", text: "#FDB880" },
  },
  auto: {
    light: { bg: "#E7F7FA", border: "#97D6E4", text: "#0D6A7D" },
    dark: { bg: "#122C33", border: "#256E7D", text: "#79DAEC" },
  },
  safe: {
    light: { bg: "#FCEEF5", border: "#EDB2CF", text: "#A62869" },
    dark: { bg: "#36192A", border: "#8D3666", text: "#F5A5CD" },
  },
  neutral: {
    light: { bg: "#F2F4F7", border: "#D0D7DE", text: "#4B5563" },
    dark: { bg: "#232730", border: "#434A59", text: "#B8C0CE" },
  },
};

const FEATURE_PALETTE: DualPalette<PillPalette> = {
  light: { bg: "#FBF5E4", border: "#E5CC8A", text: "#875F0E" },
  dark: { bg: "#302714", border: "#7A5E21", text: "#EDD07E" },
};

const RANK_PRIMARY_PALETTE: DualPalette<PillPalette> = {
  light: { bg: "#E7F7EE", border: "#8FD6AE", text: "#0F7043" },
  dark: { bg: "#132E20", border: "#256E49", text: "#73E0A9" },
};

const RANK_CANDIDATE_PALETTE: DualPalette<PillPalette> = {
  light: { bg: "#F0F3F7", border: "#CBD4DF", text: "#526071" },
  dark: { bg: "#1F242D", border: "#3F4858", text: "#A7B3C4" },
};

const POOL_BADGE_PALETTE: DualPalette<PillPalette> = {
  light: { bg: "#EFEAFF", border: "#BEB0F8", text: "#5B34C7" },
  dark: { bg: "#251C42", border: "#5E43B5", text: "#C5B3FF" },
};

const PARALLEL_BADGE_PALETTE: DualPalette<PillPalette> = {
  light: { bg: "#E6F6F8", border: "#88CFD9", text: "#0E6877" },
  dark: { bg: "#122B30", border: "#246A78", text: "#7CD8E8" },
};

const WORKTREE_BADGE_PALETTE: DualPalette<PillPalette> = {
  light: { bg: "#EDF3F6", border: "#A7C2CE", text: "#2A5868" },
  dark: { bg: "#192930", border: "#3B6474", text: "#96C7D8" },
};

const SWARM_BADGE_PALETTE: DualPalette<PillPalette> = {
  light: { bg: "#FEF3C7", border: "#F59E0B", text: "#B45309" },
  dark: { bg: "#3B270B", border: "#D97706", text: "#FCD34D" },
};

const UNAVAILABLE_BADGE_PALETTE: DualPalette<PillPalette> = {
  light: { bg: "#FEF3E6", border: "#F3B77A", text: "#B45309" },
  dark: { bg: "#382210", border: "#9A5218", text: "#FDBA74" },
};

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function getProviderPalette(
  providerKey: string | undefined,
  isDark: boolean,
): ProviderPillPalette {
  const key = (providerKey ?? "").trim().toLowerCase();
  const known = PROVIDER_BRAND_PALETTES[key];
  if (known) {
    return isDark ? known.dark : known.light;
  }
  const idx = hashString(key || "custom") % CUSTOM_PROVIDER_PALETTES.length;
  const fallback = CUSTOM_PROVIDER_PALETTES[idx];
  return isDark ? fallback.dark : fallback.light;
}

export function getPoolBadgePalette(
  surfaceColor: string,
  foregroundColor?: string | null,
): PillPalette {
  const isDark = isDarkSurfaceColor(surfaceColor, foregroundColor);
  return isDark ? POOL_BADGE_PALETTE.dark : POOL_BADGE_PALETTE.light;
}

export function getParallelBadgePalette(
  surfaceColor: string,
  foregroundColor?: string | null,
): PillPalette {
  const isDark = isDarkSurfaceColor(surfaceColor, foregroundColor);
  return isDark ? PARALLEL_BADGE_PALETTE.dark : PARALLEL_BADGE_PALETTE.light;
}

export function getWorktreeBadgePalette(
  surfaceColor: string,
  foregroundColor?: string | null,
): PillPalette {
  const isDark = isDarkSurfaceColor(surfaceColor, foregroundColor);
  return isDark ? WORKTREE_BADGE_PALETTE.dark : WORKTREE_BADGE_PALETTE.light;
}

export function getSwarmBadgePalette(
  surfaceColor: string,
  foregroundColor?: string | null,
): PillPalette {
  const isDark = isDarkSurfaceColor(surfaceColor, foregroundColor);
  return isDark ? SWARM_BADGE_PALETTE.dark : SWARM_BADGE_PALETTE.light;
}

export interface ModelSpecPillsRowProps {
  readonly spec: MemberConfigSummaryInput;
  readonly theme: PluginSurfaceProps["theme"];
  readonly compact?: boolean;
  readonly locale?: string;
  readonly providers?: readonly ProviderCatalogEntry[];
  readonly rankLabel?: string;
  readonly isPrimaryRank?: boolean;
  readonly muted?: boolean;
  readonly unavailableLabel?: string;
}

type SlotIndex = number;

export interface ModelPoolPillsListProps {
  readonly specs: readonly MemberConfigSummaryInput[];
  readonly theme: PluginSurfaceProps["theme"];
  readonly compact?: boolean;
  readonly locale?: string;
  readonly providers?: readonly ProviderCatalogEntry[];
  readonly primaryLabel: string;
  readonly candidateLabel: (index: number) => string;
  readonly muted?: boolean;
  readonly unavailableIndices?: ReadonlySet<SlotIndex>;
  readonly unavailableLabel?: string;
}

export function ModelSpecPillsRow({
  spec,
  theme,
  compact = false,
  locale,
  providers,
  rankLabel,
  isPrimaryRank = false,
  muted = false,
  unavailableLabel,
}: ModelSpecPillsRowProps) {
  const pills = useMemo(
    () => buildModelSpecPills(spec, locale, providers),
    [spec, locale, providers],
  );
  const isDark = useMemo(
    () => isDarkSurfaceColor(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const rankPalette = isPrimaryRank
    ? isDark
      ? RANK_PRIMARY_PALETTE.dark
      : RANK_PRIMARY_PALETTE.light
    : isDark
      ? RANK_CANDIDATE_PALETTE.dark
      : RANK_CANDIDATE_PALETTE.light;

  const featurePalette = isDark ? FEATURE_PALETTE.dark : FEATURE_PALETTE.light;
  const unavailablePalette = isDark
    ? UNAVAILABLE_BADGE_PALETTE.dark
    : UNAVAILABLE_BADGE_PALETTE.light;

  const styles = useMemo(
    () =>
      StyleSheet.create({
        row: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: compact ? 5 : 6,
          opacity: muted ? 0.85 : 1,
        },
        pillBase: {
          borderRadius: 999,
          borderWidth: 1,
          paddingHorizontal: compact ? 7 : 8.5,
          paddingVertical: 2.5,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          maxWidth: "100%",
        },
        providerDot: {
          width: 6,
          height: 6,
          borderRadius: 999,
          flexShrink: 0,
        },
        providerText: {
          fontSize: compact ? 11.5 : 12,
          fontWeight: "700",
          flexShrink: 1,
        },
        modelText: {
          color: muted ? theme.colors.foregroundMuted : theme.colors.foreground,
          fontSize: compact ? 11.5 : 12,
          fontWeight: "600",
          flexShrink: 1,
        },
        secondaryText: {
          fontSize: compact ? 11 : 11.5,
          fontWeight: "600",
          flexShrink: 1,
        },
        rankText: {
          fontSize: compact ? 11 : 11.5,
          fontWeight: isPrimaryRank ? "600" : "500",
          flexShrink: 1,
        },
      }),
    [theme, compact, muted, isPrimaryRank],
  );

  const renderPill = (pill: ModelSpecPill) => {
    if (pill.kind === "provider") {
      const palette = getProviderPalette(pill.providerKey, isDark);
      return (
        <View
          key={pill.key}
          style={[
            styles.pillBase,
            { backgroundColor: palette.bg, borderColor: palette.border },
          ]}
        >
          <View
            style={[styles.providerDot, { backgroundColor: palette.dot }]}
          />
          <Text
            numberOfLines={1}
            style={[styles.providerText, { color: palette.text }]}
          >
            {pill.label}
          </Text>
        </View>
      );
    }

    if (pill.kind === "model") {
      const providerPalette = getProviderPalette(pill.providerKey, isDark);
      return (
        <View
          key={pill.key}
          style={[
            styles.pillBase,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: providerPalette.border,
            },
          ]}
        >
          <Text numberOfLines={1} style={styles.modelText}>
            {pill.label}
          </Text>
        </View>
      );
    }

    if (pill.kind === "thinking") {
      const tier = pill.thinkingTier ?? "standard";
      const palette = isDark
        ? THINKING_PALETTES[tier].dark
        : THINKING_PALETTES[tier].light;
      return (
        <View
          key={pill.key}
          style={[
            styles.pillBase,
            { backgroundColor: palette.bg, borderColor: palette.border },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[styles.secondaryText, { color: palette.text }]}
          >
            {pill.label}
          </Text>
        </View>
      );
    }

    if (pill.kind === "mode") {
      const tone = pill.modeTone ?? (pill.elevated ? "elevated" : "neutral");
      const palette = isDark
        ? MODE_PALETTES[tone].dark
        : MODE_PALETTES[tone].light;
      return (
        <View
          key={pill.key}
          style={[
            styles.pillBase,
            { backgroundColor: palette.bg, borderColor: palette.border },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[styles.secondaryText, { color: palette.text }]}
          >
            {pill.label}
          </Text>
        </View>
      );
    }

    return (
      <View
        key={pill.key}
        style={[
          styles.pillBase,
          {
            backgroundColor: featurePalette.bg,
            borderColor: featurePalette.border,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[styles.secondaryText, { color: featurePalette.text }]}
        >
          {pill.label}
        </Text>
      </View>
    );
  };

  return (
    <View style={styles.row}>
      {rankLabel ? (
        <View
          style={[
            styles.pillBase,
            {
              backgroundColor: rankPalette.bg,
              borderColor: rankPalette.border,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[styles.rankText, { color: rankPalette.text }]}
          >
            {rankLabel}
          </Text>
        </View>
      ) : null}
      {pills.map(renderPill)}
      {unavailableLabel ? (
        <View
          style={[
            styles.pillBase,
            {
              backgroundColor: unavailablePalette.bg,
              borderColor: unavailablePalette.border,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[styles.secondaryText, { color: unavailablePalette.text }]}
          >
            {unavailableLabel}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function ModelPoolPillsList({
  specs,
  theme,
  compact = false,
  locale,
  providers,
  primaryLabel,
  candidateLabel,
  muted = false,
  unavailableIndices,
  unavailableLabel,
}: ModelPoolPillsListProps) {
  const styles = useMemo(
    () =>
      StyleSheet.create({
        list: {
          gap: compact ? 5 : 6,
        },
      }),
    [compact],
  );

  if (specs.length === 0) {
    return null;
  }

  if (specs.length === 1) {
    const slotUnavailable = Boolean(unavailableIndices?.has(0));
    return (
      <ModelSpecPillsRow
        spec={specs[0]}
        theme={theme}
        compact={compact}
        locale={locale}
        providers={providers}
        muted={muted || slotUnavailable}
        unavailableLabel={slotUnavailable ? unavailableLabel : undefined}
      />
    );
  }

  return (
    <View style={styles.list}>
      {specs.map((spec, index) => {
        const slotUnavailable = Boolean(unavailableIndices?.has(index));
        return (
          <ModelSpecPillsRow
            key={`${spec.provider}/${spec.model}#${index}`}
            spec={spec}
            theme={theme}
            compact={compact}
            locale={locale}
            providers={providers}
            rankLabel={index === 0 ? primaryLabel : candidateLabel(index + 1)}
            isPrimaryRank={index === 0}
            muted={muted || slotUnavailable}
            unavailableLabel={slotUnavailable ? unavailableLabel : undefined}
          />
        );
      })}
    </View>
  );
}
