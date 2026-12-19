import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsCard,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import {
  DesktopQaSettingsPatchSchema,
  ResolvedDesktopQaSettingsSchema,
  type DesktopQaSettings,
  type DesktopQaSettingsPatch,
  type ResolvedDesktopQaSettings,
} from "../shared/desktop-qa-settings.ts";
import type {
  AxCapabilities,
  DesktopQaHealthSnapshot,
  DesktopQaStatusOutput,
  TaskOutcome,
  VerificationResult,
} from "../shared/freefall-contracts.ts";
import { messages } from "./messages.ts";

export type DesktopQaNumericField =
  | "settleMs"
  | "framePollMs"
  | "frameTimeoutMs"
  | "maxStepRetries";

export interface DesktopQaNumericDrafts {
  readonly settleMs: string;
  readonly framePollMs: string;
  readonly frameTimeoutMs: string;
  readonly maxStepRetries: string;
}

export type DesktopQaNumericError =
  | { readonly kind: "integer" }
  | { readonly kind: "range"; readonly min: number; readonly max: number }
  | { readonly kind: "timeout-lte-settle"; readonly settleMs: number }
  | { readonly kind: "settle-gte-timeout"; readonly frameTimeoutMs: number };

export type DesktopQaNumericErrors = Partial<
  Record<DesktopQaNumericField, DesktopQaNumericError>
>;

export type DesktopQaGeminiStatusKind =
  | "not-configured"
  | "pending-auth"
  | "ready";

export type DesktopQaLockHolderKind =
  | "idle"
  | "current-team"
  | "other-workspace"
  | "external-busy"
  | "recovering";

export type DesktopQaEnabledStatus = Extract<
  DesktopQaStatusOutput,
  { enabled: true }
>;

export type DesktopQaLockStatus = DesktopQaEnabledStatus["lock"];

export type DesktopQaStatusViewSummary =
  | { readonly available: false }
  | {
      readonly available: true;
      readonly installed: boolean;
      readonly versionLabel: string | null;
      readonly connection: {
        readonly freefallRunning: boolean;
        readonly brainOnline: boolean;
        readonly clientConnected: boolean;
        readonly mcpAvailable: boolean;
        readonly mode: DesktopQaHealthSnapshot["mode"];
        readonly blockedReason: DesktopQaHealthSnapshot["blockedReason"];
      };
      readonly permissions: {
        readonly screenRecording: DesktopQaHealthSnapshot["screenRecording"];
        readonly accessibility: DesktopQaHealthSnapshot["accessibility"];
        readonly microphone: DesktopQaHealthSnapshot["microphone"];
        readonly talkShortcut: DesktopQaHealthSnapshot["talkShortcut"];
        readonly diagnosticFreshness: DesktopQaHealthSnapshot["diagnosticFreshness"];
      };
      readonly models: {
        readonly configuredPlanner: DesktopQaHealthSnapshot["configuredPlanner"];
        readonly runningPlanner: DesktopQaHealthSnapshot["runningPlanner"];
        readonly configuredDecider: DesktopQaHealthSnapshot["configuredDecider"];
        readonly runningDecider: DesktopQaHealthSnapshot["runningDecider"];
        readonly decisionBackend: DesktopQaHealthSnapshot["decisionBackend"];
        readonly effectiveDecider:
          | DesktopQaHealthSnapshot["runningDecider"]
          | DesktopQaHealthSnapshot["decisionBackend"];
        readonly geminiStatus: DesktopQaGeminiStatusKind;
      };
      readonly ax: {
        readonly available: boolean;
        readonly failureReason: AxCapabilities["failureReason"];
      };
      readonly lock: {
        readonly state: DesktopQaLockStatus["state"];
        readonly holder: DesktopQaLockHolderKind;
        readonly queueLength: number;
        readonly waitMs: number | null;
        readonly waitFormatted: string | null;
      };
      readonly metrics: {
        readonly hasData: boolean;
        readonly sampleCount: number;
        readonly lastDurationFormatted: string | null;
        readonly p50Formatted: string | null;
        readonly p95Formatted: string | null;
        readonly operationToVisibleP50Formatted: string | null;
        readonly successRateFormatted: string | null;
        readonly firstAttemptPassRateFormatted: string | null;
        readonly lastTaskOutcome: Exclude<TaskOutcome, null> | null;
        readonly lastVerificationResult: VerificationResult | null;
        readonly lastFailureReason: DesktopQaHealthSnapshot["blockedReason"];
      };
    };

export const DESKTOP_QA_NUMERIC_BOUNDS: Record<
  DesktopQaNumericField,
  { readonly min: number; readonly max: number }
> = {
  settleMs: { min: 0, max: 2000 },
  framePollMs: { min: 50, max: 100 },
  frameTimeoutMs: { min: 500, max: 30000 },
  maxStepRetries: { min: 0, max: 1 },
};

export function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function formatDesktopQaDuration(
  ms: number | null | undefined,
): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${Math.round(ms / 100) / 10} s`;
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  if (seconds === 60) return `${minutes + 1}m 0s`;
  return `${minutes}m ${seconds}s`;
}

export function formatDesktopQaPercent(
  rate: number | null | undefined,
): string | null {
  if (rate == null || !Number.isFinite(rate)) return null;
  const clamped = Math.max(0, Math.min(1, rate));
  return `${Math.round(clamped * 1000) / 10}%`;
}

export function classifyDesktopQaGeminiStatus(
  health: Pick<
    DesktopQaHealthSnapshot,
    "geminiConfigured" | "geminiAuthorized"
  >,
): DesktopQaGeminiStatusKind {
  if (!health.geminiConfigured) return "not-configured";
  if (!health.geminiAuthorized) return "pending-auth";
  return "ready";
}

export function classifyDesktopQaLockHolder(
  lock: DesktopQaLockStatus,
): DesktopQaLockHolderKind {
  if (lock.state === "idle") return "idle";
  if (lock.state === "recovering") return "recovering";
  if (lock.state === "waiting-external") return "external-busy";
  if (lock.ownedByCurrentTeam) return "current-team";
  if (lock.occupiedByOtherWorkspace) return "other-workspace";
  return "external-busy";
}

export function summarizeDesktopQaStatusView(
  status: DesktopQaStatusOutput | null | undefined,
): DesktopQaStatusViewSummary {
  if (!status || !status.enabled) {
    return { available: false };
  }

  const { health, metrics, lock } = status;
  const versionLabel = health.appVersion
    ? health.build
      ? `v${health.appVersion} (${health.build})`
      : `v${health.appVersion}`
    : null;
  const hasMetricsData = Boolean(metrics && metrics.sampleCount > 0);

  return {
    available: true,
    installed: health.installed,
    versionLabel,
    connection: {
      freefallRunning: health.freefallRunning,
      brainOnline: health.brainOnline,
      clientConnected: health.clientConnected,
      mcpAvailable: health.mcpAvailable,
      mode: health.mode,
      blockedReason: health.blockedReason,
    },
    permissions: {
      screenRecording: health.screenRecording,
      accessibility: health.accessibility,
      microphone: health.microphone,
      talkShortcut: health.talkShortcut,
      diagnosticFreshness: health.diagnosticFreshness,
    },
    models: {
      configuredPlanner: health.configuredPlanner,
      runningPlanner: health.runningPlanner,
      configuredDecider: health.configuredDecider,
      runningDecider: health.runningDecider,
      decisionBackend: health.decisionBackend,
      effectiveDecider: health.runningDecider ?? health.decisionBackend,
      geminiStatus: classifyDesktopQaGeminiStatus(health),
    },
    ax: {
      available: health.axAdapterAvailable,
      failureReason: health.axCapabilities.failureReason,
    },
    lock: {
      state: lock.state,
      holder: classifyDesktopQaLockHolder(lock),
      queueLength: lock.queueLength,
      waitMs: lock.waitMs,
      waitFormatted: formatDesktopQaDuration(lock.waitMs),
    },
    metrics:
      hasMetricsData && metrics
        ? {
            hasData: true,
            sampleCount: metrics.sampleCount,
            lastDurationFormatted: formatDesktopQaDuration(
              metrics.lastDurationMs,
            ),
            p50Formatted: formatDesktopQaDuration(metrics.p50Ms),
            p95Formatted: formatDesktopQaDuration(metrics.p95Ms),
            operationToVisibleP50Formatted: formatDesktopQaDuration(
              metrics.operationToVisibleP50Ms,
            ),
            successRateFormatted: formatDesktopQaPercent(metrics.successRate),
            firstAttemptPassRateFormatted: formatDesktopQaPercent(
              metrics.firstAttemptPassRate,
            ),
            lastTaskOutcome: metrics.lastTaskOutcome ?? null,
            lastVerificationResult: metrics.lastVerificationResult ?? null,
            lastFailureReason: metrics.lastFailureReason,
          }
        : {
            hasData: false,
            sampleCount: 0,
            lastDurationFormatted: null,
            p50Formatted: null,
            p95Formatted: null,
            operationToVisibleP50Formatted: null,
            successRateFormatted: null,
            firstAttemptPassRateFormatted: null,
            lastTaskOutcome: null,
            lastVerificationResult: null,
            lastFailureReason: null,
          },
  };
}

export function validateDesktopQaNumericDrafts(
  drafts: DesktopQaNumericDrafts,
  saved: Pick<ResolvedDesktopQaSettings, DesktopQaNumericField> | DesktopQaSettings,
): {
  readonly parsed: Partial<Record<DesktopQaNumericField, number>>;
  readonly errors: DesktopQaNumericErrors;
} {
  const parsed: Partial<Record<DesktopQaNumericField, number>> = {};
  const errors: DesktopQaNumericErrors = {};

  const fields: readonly DesktopQaNumericField[] = [
    "settleMs",
    "framePollMs",
    "frameTimeoutMs",
    "maxStepRetries",
  ];

  for (const field of fields) {
    const num = parseNonNegativeInt(drafts[field]);
    if (num === null) {
      errors[field] = { kind: "integer" };
      continue;
    }
    const { min, max } = DESKTOP_QA_NUMERIC_BOUNDS[field];
    if (num < min || num > max) {
      errors[field] = { kind: "range", min, max };
      continue;
    }
    parsed[field] = num;
  }

  const effectiveSettle = parsed.settleMs ?? saved.settleMs;
  const effectiveTimeout = parsed.frameTimeoutMs ?? saved.frameTimeoutMs;
  if (
    parsed.settleMs !== undefined &&
    parsed.frameTimeoutMs !== undefined &&
    parsed.frameTimeoutMs <= parsed.settleMs
  ) {
    if (parsed.settleMs !== saved.settleMs) {
      errors.settleMs = {
        kind: "settle-gte-timeout",
        frameTimeoutMs: parsed.frameTimeoutMs,
      };
    }
    if (
      parsed.frameTimeoutMs !== saved.frameTimeoutMs ||
      parsed.settleMs === saved.settleMs
    ) {
      errors.frameTimeoutMs = {
        kind: "timeout-lte-settle",
        settleMs: parsed.settleMs,
      };
    }
  } else if (
    parsed.settleMs !== undefined &&
    parsed.frameTimeoutMs === undefined &&
    effectiveTimeout <= parsed.settleMs
  ) {
    errors.settleMs = {
      kind: "settle-gte-timeout",
      frameTimeoutMs: effectiveTimeout,
    };
  } else if (
    parsed.frameTimeoutMs !== undefined &&
    parsed.settleMs === undefined &&
    parsed.frameTimeoutMs <= effectiveSettle
  ) {
    errors.frameTimeoutMs = {
      kind: "timeout-lte-settle",
      settleMs: effectiveSettle,
    };
  }

  return { parsed, errors };
}

export interface DesktopQaSettingsSectionProps {
  readonly value: ResolvedDesktopQaSettings;
  readonly theme: PluginSurfaceProps["theme"];
  readonly layout: PluginSurfaceProps["layout"];
  readonly onPatch: (
    patch: DesktopQaSettingsPatch,
  ) => void | Promise<boolean | void>;
  readonly status?: DesktopQaStatusOutput | null;
  readonly statusLoading?: boolean;
  readonly statusError?: string | null;
  readonly onRefreshStatus?: () => void | Promise<void>;
}

type StatusTone = "success" | "warning" | "danger" | "accent" | "muted";

export function DesktopQaSettingsSection({
  value,
  theme,
  layout,
  onPatch,
  status,
  statusLoading = false,
  statusError = null,
  onRefreshStatus,
}: DesktopQaSettingsSectionProps) {
  const { t } = useTranslation(messages);
  const [healthOpen, setHealthOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0) {
      setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    }
  }, []);

  const isNarrow =
    containerWidth !== null ? containerWidth < 480 : layout.compact;
  const isCompactLayout =
    containerWidth !== null ? containerWidth < 720 : layout.compact;

  const [drafts, setDrafts] = useState<DesktopQaNumericDrafts>(() => ({
    settleMs: String(value.settleMs),
    framePollMs: String(value.framePollMs),
    frameTimeoutMs: String(value.frameTimeoutMs),
    maxStepRetries: String(value.maxStepRetries),
  }));

  useEffect(() => {
    setDrafts((current) => {
      const next: DesktopQaNumericDrafts = {
        settleMs: String(value.settleMs),
        framePollMs: String(value.framePollMs),
        frameTimeoutMs: String(value.frameTimeoutMs),
        maxStepRetries: String(value.maxStepRetries),
      };
      if (
        current.settleMs === next.settleMs &&
        current.framePollMs === next.framePollMs &&
        current.frameTimeoutMs === next.frameTimeoutMs &&
        current.maxStepRetries === next.maxStepRetries
      ) {
        return current;
      }
      return next;
    });
  }, [
    value.settleMs,
    value.framePollMs,
    value.frameTimeoutMs,
    value.maxStepRetries,
  ]);

  const validation = useMemo(
    () => validateDesktopQaNumericDrafts(drafts, value),
    [drafts, value],
  );

  const statusView = useMemo(
    () => summarizeDesktopQaStatusView(status),
    [status],
  );

  const formatNumericError = useCallback(
    (err?: DesktopQaNumericError): string | null => {
      if (!err) return null;
      switch (err.kind) {
        case "integer":
          return t("settings.desktopQA.validationInteger");
        case "range":
          return t("settings.desktopQA.validationRange", {
            min: err.min,
            max: err.max,
          });
        case "timeout-lte-settle":
          return t("settings.desktopQA.validationTimeoutExceedsSettle", {
            settleMs: err.settleMs,
          });
        case "settle-gte-timeout":
          return t("settings.desktopQA.validationSettleBelowTimeout", {
            frameTimeoutMs: err.frameTimeoutMs,
          });
      }
    },
    [t],
  );

  const updateDraft = useCallback(
    (field: DesktopQaNumericField, text: string) => {
      setDrafts((current) => ({ ...current, [field]: text }));
    },
    [],
  );

  const commitNumericField = useCallback(
    (field: DesktopQaNumericField) => {
      if (validation.errors[field]) return;
      const nextValue = validation.parsed[field];
      if (nextValue === undefined) return;

      const patch: DesktopQaSettingsPatch = {};
      if (field === "settleMs" || field === "frameTimeoutMs") {
        const settleValid =
          !validation.errors.settleMs &&
          validation.parsed.settleMs !== undefined;
        const timeoutValid =
          !validation.errors.frameTimeoutMs &&
          validation.parsed.frameTimeoutMs !== undefined;
        if (settleValid && validation.parsed.settleMs !== value.settleMs) {
          patch.settleMs = validation.parsed.settleMs;
        }
        if (
          timeoutValid &&
          validation.parsed.frameTimeoutMs !== value.frameTimeoutMs
        ) {
          patch.frameTimeoutMs = validation.parsed.frameTimeoutMs;
        }
      } else if (nextValue !== value[field]) {
        patch[field] = nextValue;
      }

      if (Object.keys(patch).length === 0) return;

      const patchCheck = DesktopQaSettingsPatchSchema.safeParse(patch);
      if (!patchCheck.success) return;

      const verified = ResolvedDesktopQaSettingsSchema.safeParse({
        ...value,
        ...patchCheck.data,
      });
      if (!verified.success) return;

      void onPatch(patchCheck.data);
    },
    [onPatch, validation, value],
  );

  const strategyOptions = useMemo(
    () =>
      [
        {
          value: "hybrid",
          label: t("settings.desktopQA.strategyOptions.hybrid"),
        },
        {
          value: "fast",
          label: t("settings.desktopQA.strategyOptions.fast"),
        },
        {
          value: "explore",
          label: t("settings.desktopQA.strategyOptions.explore"),
        },
      ] as const,
    [t],
  );

  const deciderOptions = useMemo(
    () =>
      [
        {
          value: "inherit",
          label: t("settings.desktopQA.deciderOptions.inherit"),
        },
        {
          value: "openai:gpt-6-luna",
          label: t("settings.desktopQA.deciderOptions.openaiLuna"),
        },
        {
          value: "gemini:gemini-decision-2",
          label: t("settings.desktopQA.deciderOptions.geminiDecision2"),
        },
      ] as const,
    [t],
  );

  const plannerOptions = useMemo(
    () =>
      [
        {
          value: "inherit",
          label: t("settings.desktopQA.plannerOptions.inherit"),
        },
        {
          value: "ollama:codex/gpt-6.1-terra",
          label: t("settings.desktopQA.plannerOptions.ollamaTerra"),
        },
        {
          value: "openai-compatible:codex/gpt-6.1-terra",
          label: t("settings.desktopQA.plannerOptions.openaiCompatibleTerra"),
        },
      ] as const,
    [t],
  );

  const strategyHint = useMemo(() => {
    switch (value.strategy) {
      case "fast":
        return t("settings.desktopQA.strategyHints.fast");
      case "explore":
        return t("settings.desktopQA.strategyHints.explore");
      case "hybrid":
      default:
        return t("settings.desktopQA.strategyHints.hybrid");
    }
  }, [t, value.strategy]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        root: {
          gap: isNarrow ? 12 : 14,
        },
        guideHeader: {
          paddingHorizontal: isNarrow ? 14 : 16,
          paddingTop: 14,
          paddingBottom: 10,
          gap: 6,
        },
        guideTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        guideTitle: {
          color: theme.colors.foreground,
          fontSize: 14,
          fontWeight: "600",
        },
        guideBody: {
          color: theme.colors.foregroundMuted,
          fontSize: 12.5,
          lineHeight: 18,
        },
        alertBanner: {
          flexDirection: isNarrow ? "column" : "row",
          alignItems: isNarrow ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 8,
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusWarning,
          borderWidth: 1,
          borderRadius: 10,
          paddingHorizontal: 12,
          paddingVertical: 10,
        },
        alertBannerDanger: {
          borderColor: theme.colors.statusDanger,
        },
        alertBannerLeft: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          flex: 1,
        },
        alertBannerText: {
          flex: 1,
          color: theme.colors.statusWarning,
          fontSize: 12.5,
          lineHeight: 17,
          fontWeight: "500",
        },
        alertBannerTextDanger: {
          color: theme.colors.statusDanger,
        },
        accordionHeaderBtn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: isNarrow ? 14 : 16,
          paddingVertical: 12,
          gap: 8,
        },
        accordionHeaderLeft: {
          flex: 1,
          gap: 3,
        },
        accordionTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexWrap: "wrap",
        },
        accordionHeaderTitle: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "600",
        },
        accordionHeaderSummary: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 16,
        },
        accordionBody: {
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        statusInner: {
          paddingHorizontal: isNarrow ? 14 : 16,
          paddingVertical: 12,
          gap: 10,
        },
        statusToolbar: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        statusTitle: {
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "600",
        },
        refreshBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 5,
        },
        refreshBtnDisabled: {
          opacity: 0.5,
        },
        refreshBtnText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500",
        },
        statusErrorBox: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 6,
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.statusDanger,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 9,
          paddingVertical: 7,
        },
        statusErrorText: {
          flex: 1,
          color: theme.colors.statusDanger,
          fontSize: 12,
          lineHeight: 16,
        },
        statusMutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 17,
        },
        diagGroup: {
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          paddingTop: 9,
          gap: 6,
        },
        diagGroupTitle: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "600",
          letterSpacing: 0.2,
        },
        diagRow: {
          flexDirection: isNarrow ? "column" : "row",
          justifyContent: "space-between",
          alignItems: isNarrow ? "flex-start" : "center",
          gap: isNarrow ? 2 : 10,
        },
        diagLabelWrap: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          flexShrink: 1,
        },
        diagLabel: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        diagNote: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
        },
        diagValue: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "500",
          flexShrink: 1,
          textAlign: isNarrow ? "left" : "right",
        },
        diagValueDanger: {
          color: theme.colors.statusDanger,
        },
        diagValueWarning: {
          color: theme.colors.statusWarning,
        },
        pillWrap: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
        },
        pill: {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 999,
          paddingHorizontal: 8,
          paddingVertical: 3,
        },
        pillSuccess: {
          borderColor: theme.colors.statusSuccess,
        },
        pillWarning: {
          borderColor: theme.colors.statusWarning,
        },
        pillDanger: {
          borderColor: theme.colors.statusDanger,
        },
        pillAccent: {
          borderColor: theme.colors.accent,
        },
        pillText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "500",
        },
        pillTextSuccess: {
          color: theme.colors.statusSuccess,
          fontWeight: "600",
        },
        pillTextWarning: {
          color: theme.colors.statusWarning,
          fontWeight: "600",
        },
        pillTextDanger: {
          color: theme.colors.statusDanger,
          fontWeight: "600",
        },
        pillTextAccent: {
          color: theme.colors.accent,
          fontWeight: "600",
        },
        numericGrid: {
          paddingHorizontal: isNarrow ? 14 : 16,
          paddingVertical: 12,
          gap: 12,
        },
        numericRow: {
          flexDirection: isCompactLayout ? "column" : "row",
          gap: 12,
        },
        numericField: {
          flex: 1,
          gap: 6,
        },
        fieldHeader: {
          gap: 2,
        },
        fieldLabel: {
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "500",
        },
        fieldHint: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
        },
        numericInput: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          color: theme.colors.foreground,
          fontSize: 13.5,
          paddingHorizontal: 10,
          paddingVertical: isNarrow ? 8 : 9,
          width: "100%",
        },
        numericInputError: {
          borderColor: theme.colors.statusDanger,
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 12,
        },
        noticeWrap: {
          paddingHorizontal: isNarrow ? 14 : 16,
          paddingVertical: 12,
        },
        noticeBox: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 9,
        },
        noticeIconWrap: {
          paddingTop: 1,
        },
        noticeText: {
          flex: 1,
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 17,
        },
      }),
    [theme, isNarrow, isCompactLayout],
  );

  const renderBadge = useCallback(
    (label: string, tone: StatusTone) => {
      const boxStyle =
        tone === "success"
          ? styles.pillSuccess
          : tone === "warning"
            ? styles.pillWarning
            : tone === "danger"
              ? styles.pillDanger
              : tone === "accent"
                ? styles.pillAccent
                : null;
      const textStyle =
        tone === "success"
          ? styles.pillTextSuccess
          : tone === "warning"
            ? styles.pillTextWarning
            : tone === "danger"
              ? styles.pillTextDanger
              : tone === "accent"
                ? styles.pillTextAccent
                : null;
      return (
        <View style={[styles.pill, boxStyle]}>
          <Text style={[styles.pillText, textStyle]}>{label}</Text>
        </View>
      );
    },
    [styles],
  );

  const permissionTone = (
    perm: DesktopQaHealthSnapshot["screenRecording"],
    blocking: boolean,
  ): StatusTone => {
    if (perm === "granted") return "success";
    if (perm === "denied") return blocking ? "danger" : "muted";
    return "muted";
  };

  const talkShortcutTone = (
    shortcut: DesktopQaHealthSnapshot["talkShortcut"],
  ): StatusTone => {
    if (shortcut === "available") return "success";
    if (shortcut === "conflict") return "warning";
    return "muted";
  };

  const geminiTone = (kind: DesktopQaGeminiStatusKind): StatusTone => {
    if (kind === "ready") return "success";
    if (kind === "pending-auth") return "warning";
    return "muted";
  };

  const lockTone = (holder: DesktopQaLockHolderKind): StatusTone => {
    switch (holder) {
      case "idle":
        return "success";
      case "current-team":
        return "accent";
      case "other-workspace":
      case "external-busy":
        return "warning";
      case "recovering":
        return "danger";
    }
  };

  const settleError = formatNumericError(validation.errors.settleMs);
  const pollError = formatNumericError(validation.errors.framePollMs);
  const timeoutError = formatNumericError(validation.errors.frameTimeoutMs);
  const retryError = formatNumericError(validation.errors.maxStepRetries);

  const healthAlert = useMemo((): {
    readonly severity: "danger" | "warning";
    readonly message: string;
  } | null => {
    if (statusError) {
      return {
        severity: "danger",
        message: t("settings.desktopQA.statusPanel.errorPrefix", {
          error: statusError,
        }),
      };
    }
    if (!statusView.available) return null;
    if (!statusView.installed) {
      return {
        severity: "danger",
        message: t("settings.desktopQA.healthAlertNotInstalled"),
      };
    }
    if (statusView.connection.blockedReason) {
      return {
        severity: "danger",
        message: t("settings.desktopQA.healthAlertBlocked", {
          reason: t(
            `settings.desktopQA.statusPanel.reasons.${statusView.connection.blockedReason}`,
          ),
        }),
      };
    }
    if (
      statusView.permissions.screenRecording === "denied" ||
      statusView.permissions.accessibility === "denied"
    ) {
      return {
        severity: "danger",
        message: t("settings.desktopQA.healthAlertPermission"),
      };
    }
    if (
      !statusView.connection.freefallRunning ||
      !statusView.connection.clientConnected ||
      !statusView.connection.mcpAvailable
    ) {
      return {
        severity: "danger",
        message: t("settings.desktopQA.healthAlertDisconnected"),
      };
    }
    if (
      value.decider === "gemini:gemini-decision-2" &&
      statusView.models.geminiStatus !== "ready"
    ) {
      return {
        severity: "warning",
        message: t("settings.desktopQA.healthAlertGeminiUnready"),
      };
    }
    return null;
  }, [statusError, statusView, value.decider, t]);

  const healthSummaryLine = useMemo(() => {
    if (!statusView.available) {
      return statusLoading
        ? t("settings.desktopQA.healthSummaryLoading")
        : t("settings.desktopQA.healthSummaryUnavailable");
    }
    const connText = !statusView.installed
      ? t("settings.desktopQA.healthSummaryNotInstalled")
      : statusView.connection.freefallRunning &&
          statusView.connection.clientConnected &&
          statusView.connection.mcpAvailable
        ? t("settings.desktopQA.healthSummaryConnected")
        : t("settings.desktopQA.healthSummaryDisconnected");
    const lockText = t("settings.desktopQA.healthSummaryLock", {
      holder: t(
        `settings.desktopQA.statusPanel.lockHolders.${statusView.lock.holder}`,
      ),
    });
    const metricsText = statusView.metrics.hasData
      ? t("settings.desktopQA.healthSummaryMetrics", {
          rate: statusView.metrics.successRateFormatted ?? "-",
          p50: statusView.metrics.p50Formatted ?? "-",
        })
      : t("settings.desktopQA.healthSummaryNoMetrics");
    return `${connText} · ${lockText} · ${metricsText}`;
  }, [statusView, statusLoading, t]);

  if (!value.enabled) {
    return (
      <View onLayout={handleLayout} style={styles.root}>
        <SettingsCard>
          <View style={styles.guideHeader}>
            <View style={styles.guideTitleRow}>
              <Icon name="Monitor" size={16} color={theme.colors.accent} />
              <Text style={styles.guideTitle}>
                {t("settings.desktopQA.disabledGuideTitle")}
              </Text>
            </View>
            <Text style={styles.guideBody}>
              {t("settings.desktopQA.disabledGuideBody")}
            </Text>
          </View>
          <SettingsSwitch
            label={t("settings.desktopQA.enabledLabel")}
            hint={t("settings.desktopQA.enabledHint")}
            value={value.enabled}
            onValueChange={(enabled) => void onPatch({ enabled })}
          />
        </SettingsCard>
      </View>
    );
  }

  return (
    <View onLayout={handleLayout} style={styles.root}>
      {/* 1. Core high-frequency configuration */}
      <SettingsCard>
        <SettingsSelect<ResolvedDesktopQaSettings["strategy"]>
          label={t("settings.desktopQA.strategyLabel")}
          hint={strategyHint}
          value={value.strategy}
          options={strategyOptions}
          onValueChange={(strategy) => void onPatch({ strategy })}
        />

        <SettingsSelect<ResolvedDesktopQaSettings["decider"]>
          label={t("settings.desktopQA.deciderLabel")}
          hint={t("settings.desktopQA.deciderHint")}
          value={value.decider}
          options={deciderOptions}
          onValueChange={(decider) => void onPatch({ decider })}
        />

        <SettingsSwitch
          label={t("settings.desktopQA.reuseWorkflowsLabel")}
          hint={t("settings.desktopQA.reuseWorkflowsHint")}
          value={value.reuseWorkflows}
          onValueChange={(reuseWorkflows) => void onPatch({ reuseWorkflows })}
        />

        <SettingsSwitch
          label={t("settings.desktopQA.performanceReportLabel")}
          hint={t("settings.desktopQA.performanceReportHint")}
          value={value.performanceReport}
          onValueChange={(performanceReport) =>
            void onPatch({ performanceReport })
          }
        />
      </SettingsCard>

      {/* 2. Compact alert strip (only when abnormal) + Health & Metrics accordion (default collapsed) */}
      {healthAlert ? (
        <View
          accessibilityRole="alert"
          style={[
            styles.alertBanner,
            healthAlert.severity === "danger" ? styles.alertBannerDanger : null,
          ]}
        >
          <View style={styles.alertBannerLeft}>
            <Icon
              name="AlertCircle"
              size={15}
              color={
                healthAlert.severity === "danger"
                  ? theme.colors.statusDanger
                  : theme.colors.statusWarning
              }
            />
            <Text
              style={[
                styles.alertBannerText,
                healthAlert.severity === "danger"
                  ? styles.alertBannerTextDanger
                  : null,
              ]}
            >
              {healthAlert.message}
            </Text>
          </View>
          {onRefreshStatus ? (
            <Pressable
              accessibilityRole="button"
              disabled={statusLoading}
              onPress={() => void onRefreshStatus()}
              style={[
                styles.refreshBtn,
                statusLoading ? styles.refreshBtnDisabled : null,
              ]}
            >
              <Icon
                name="RefreshCw"
                size={12}
                color={theme.colors.foreground}
              />
              <Text style={styles.refreshBtnText}>
                {statusLoading
                  ? t("settings.desktopQA.statusPanel.refreshingAction")
                  : t("settings.desktopQA.statusPanel.refreshAction")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <SettingsCard>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: healthOpen }}
          onPress={() => setHealthOpen((open) => !open)}
          style={styles.accordionHeaderBtn}
        >
          <View style={styles.accordionHeaderLeft}>
            <View style={styles.accordionTitleRow}>
              <Icon
                name="ShieldCheck"
                size={15}
                color={
                  healthAlert?.severity === "danger"
                    ? theme.colors.statusDanger
                    : healthAlert?.severity === "warning"
                      ? theme.colors.statusWarning
                      : theme.colors.accent
                }
              />
              <Text style={styles.accordionHeaderTitle}>
                {t("settings.desktopQA.healthAccordionTitle")}
              </Text>
            </View>
            <Text numberOfLines={2} style={styles.accordionHeaderSummary}>
              {healthSummaryLine}
            </Text>
          </View>
          <Icon
            name={healthOpen ? "ChevronDown" : "ChevronRight"}
            size={16}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>

        {healthOpen ? (
          <View style={styles.accordionBody}>
            <View style={styles.statusInner}>
              <View style={styles.statusToolbar}>
                <Text style={styles.statusTitle}>
                  {t("settings.desktopQA.statusPanel.title")}
                </Text>
                {onRefreshStatus ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={statusLoading}
                    onPress={() => void onRefreshStatus()}
                    style={[
                      styles.refreshBtn,
                      statusLoading ? styles.refreshBtnDisabled : null,
                    ]}
                  >
                    <Icon
                      name="RefreshCw"
                      size={12}
                      color={theme.colors.foreground}
                    />
                    <Text style={styles.refreshBtnText}>
                      {statusLoading
                        ? t("settings.desktopQA.statusPanel.refreshingAction")
                        : t("settings.desktopQA.statusPanel.refreshAction")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {statusError ? (
                <View style={styles.statusErrorBox}>
                  <Icon
                    name="AlertCircle"
                    size={14}
                    color={theme.colors.statusDanger}
                  />
                  <Text
                    accessibilityRole="alert"
                    style={styles.statusErrorText}
                  >
                    {t("settings.desktopQA.statusPanel.errorPrefix", {
                      error: statusError,
                    })}
                  </Text>
                </View>
              ) : null}

              {!statusView.available ? (
                <Text style={styles.statusMutedText}>
                  {statusLoading
                    ? t("settings.desktopQA.statusPanel.loading")
                    : t("settings.desktopQA.statusPanel.unavailable")}
                </Text>
              ) : (
                <>
                  {/* 1. Freefall version & connection */}
                  <View style={styles.diagGroup}>
                    <Text style={styles.diagGroupTitle}>
                      {t("settings.desktopQA.statusPanel.connectionTitle")}
                    </Text>
                    <View style={styles.diagRow}>
                      <Text style={styles.diagLabel}>
                        {t("settings.desktopQA.statusPanel.versionLabel")}
                      </Text>
                      <Text style={styles.diagValue}>
                        {statusView.versionLabel ??
                          (statusView.installed
                            ? t(
                                "settings.desktopQA.statusPanel.versionInstalledUnknown",
                              )
                            : t("settings.desktopQA.statusPanel.notInstalled"))}
                      </Text>
                    </View>
                    <View style={styles.pillWrap}>
                      {renderBadge(
                        `${t("settings.desktopQA.statusPanel.freefallRunningLabel")}: ${
                          statusView.connection.freefallRunning
                            ? t("settings.desktopQA.statusPanel.online")
                            : t("settings.desktopQA.statusPanel.offline")
                        }`,
                        statusView.connection.freefallRunning
                          ? "success"
                          : "muted",
                      )}
                      {renderBadge(
                        `${t("settings.desktopQA.statusPanel.brainOnlineLabel")}: ${
                          statusView.connection.brainOnline
                            ? t("settings.desktopQA.statusPanel.online")
                            : t("settings.desktopQA.statusPanel.offline")
                        }`,
                        statusView.connection.brainOnline ? "success" : "muted",
                      )}
                      {renderBadge(
                        `${t("settings.desktopQA.statusPanel.clientConnectedLabel")}: ${
                          statusView.connection.clientConnected
                            ? t("settings.desktopQA.statusPanel.online")
                            : t("settings.desktopQA.statusPanel.offline")
                        }`,
                        statusView.connection.clientConnected
                          ? "success"
                          : "muted",
                      )}
                      {renderBadge(
                        `${t("settings.desktopQA.statusPanel.mcpAvailableLabel")}: ${
                          statusView.connection.mcpAvailable
                            ? t("settings.desktopQA.statusPanel.available")
                            : t(
                                "settings.desktopQA.statusPanel.unavailableValue",
                              )
                        }`,
                        statusView.connection.mcpAvailable
                          ? "success"
                          : "warning",
                      )}
                    </View>
                    <View style={styles.diagRow}>
                      <Text style={styles.diagLabel}>
                        {t("settings.desktopQA.statusPanel.modeLabel")}
                      </Text>
                      <Text style={styles.diagValue}>
                        {t(
                          `settings.desktopQA.statusPanel.modes.${statusView.connection.mode}`,
                        )}
                      </Text>
                    </View>
                    {statusView.connection.blockedReason ? (
                      <View style={styles.diagRow}>
                        <Text style={styles.diagLabel}>
                          {t(
                            "settings.desktopQA.statusPanel.blockedReasonLabel",
                          )}
                        </Text>
                        <Text
                          style={[styles.diagValue, styles.diagValueDanger]}
                        >
                          {t(
                            `settings.desktopQA.statusPanel.reasons.${statusView.connection.blockedReason}`,
                          )}
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  {/* 2. Permission health */}
                  <View style={styles.diagGroup}>
                    <Text style={styles.diagGroupTitle}>
                      {t("settings.desktopQA.statusPanel.permissionsTitle")}
                    </Text>
                    <View style={styles.diagRow}>
                      <Text style={styles.diagLabel}>
                        {t(
                          "settings.desktopQA.statusPanel.screenRecordingLabel",
                        )}
                      </Text>
                      {renderBadge(
                        t(
                          `settings.desktopQA.statusPanel.permissions.${statusView.permissions.screenRecording}`,
                        ),
                        permissionTone(
                          statusView.permissions.screenRecording,
                          true,
                        ),
                      )}
                    </View>
                    <View style={styles.diagRow}>
                      <Text style={styles.diagLabel}>
                        {t("settings.desktopQA.statusPanel.accessibilityLabel")}
                      </Text>
                      {renderBadge(
                        t(
                          `settings.desktopQA.statusPanel.permissions.${statusView.permissions.accessibility}`,
                        ),
                        permissionTone(
                          statusView.permissions.accessibility,
                          true,
                        ),
                      )}
                    </View>
                    <View style={styles.diagRow}>
                      <View style={styles.diagLabelWrap}>
                        <Text style={styles.diagLabel}>
                          {t("settings.desktopQA.statusPanel.microphoneLabel")}
                        </Text>
                        <Text style={styles.diagNote}>
                          {t("settings.desktopQA.statusPanel.microphoneNote")}
                        </Text>
                      </View>
                      {renderBadge(
                        t(
                          `settings.desktopQA.statusPanel.permissions.${statusView.permissions.microphone}`,
                        ),
                        permissionTone(
                          statusView.permissions.microphone,
                          false,
                        ),
                      )}
                    </View>
                    <View style={styles.diagRow}>
                      <View style={styles.diagLabelWrap}>
                        <Text style={styles.diagLabel}>
                          {t(
                            "settings.desktopQA.statusPanel.talkShortcutLabel",
                          )}
                        </Text>
                        <Text style={styles.diagNote}>
                          {t("settings.desktopQA.statusPanel.talkShortcutNote")}
                        </Text>
                      </View>
                      {renderBadge(
                        t(
                          `settings.desktopQA.statusPanel.talkShortcuts.${statusView.permissions.talkShortcut}`,
                        ),
                        talkShortcutTone(statusView.permissions.talkShortcut),
                      )}
                    </View>
                    <View style={styles.diagRow}>
                      <Text style={styles.diagLabel}>
                        {t(
                          "settings.desktopQA.statusPanel.diagnosticFreshnessLabel",
                        )}
                      </Text>
                      <Text style={styles.diagValue}>
                        {t(
                          `settings.desktopQA.statusPanel.freshness.${statusView.permissions.diagnosticFreshness}`,
                        )}
                      </Text>
                    </View>
                  </View>

                  {/* 3. Models & AX adapter */}
                  <View style={styles.diagGroup}>
                    <Text style={styles.diagGroupTitle}>
                      {t("settings.desktopQA.statusPanel.modelsAxTitle")}
                    </Text>
                    <View style={styles.diagRow}>
                      <Text style={styles.diagLabel}>
                        {t("settings.desktopQA.statusPanel.plannerLabel")}
                      </Text>
                      <Text style={styles.diagValue}>
                        {statusView.models.runningPlanner ??
                          t("settings.desktopQA.statusPanel.notDetected")}
                        {t("settings.desktopQA.statusPanel.configuredSuffix", {
                          value: statusView.models.configuredPlanner,
                        })}
                      </Text>
                    </View>
                    <View style={styles.diagRow}>
                      <Text style={styles.diagLabel}>
                        {t("settings.desktopQA.statusPanel.deciderLabel")}
                      </Text>
                      <Text style={styles.diagValue}>
                        {statusView.models.effectiveDecider ??
                          t("settings.desktopQA.statusPanel.notDetected")}
                        {t("settings.desktopQA.statusPanel.configuredSuffix", {
                          value: statusView.models.configuredDecider,
                        })}
                      </Text>
                    </View>
                    <View style={styles.diagRow}>
                      <Text style={styles.diagLabel}>
                        {t("settings.desktopQA.statusPanel.geminiLabel")}
                      </Text>
                      {renderBadge(
                        t(
                          `settings.desktopQA.statusPanel.geminiStates.${statusView.models.geminiStatus}`,
                        ),
                        geminiTone(statusView.models.geminiStatus),
                      )}
                    </View>
                    <View style={styles.diagRow}>
                      <Text style={styles.diagLabel}>
                        {t("settings.desktopQA.statusPanel.axAdapterLabel")}
                      </Text>
                      {renderBadge(
                        statusView.ax.available
                          ? t("settings.desktopQA.statusPanel.available")
                          : t(
                              "settings.desktopQA.statusPanel.unavailableValue",
                            ),
                        statusView.ax.available ? "success" : "muted",
                      )}
                    </View>
                    {!statusView.ax.available && statusView.ax.failureReason ? (
                      <View style={styles.diagRow}>
                        <Text style={styles.diagLabel}>
                          {t("settings.desktopQA.statusPanel.axReasonLabel")}
                        </Text>
                        <Text
                          style={[styles.diagValue, styles.diagValueWarning]}
                        >
                          {t(
                            `settings.desktopQA.statusPanel.axReasons.${statusView.ax.failureReason}`,
                          )}
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  {/* 4. Desktop lock & wait queue */}
                  <View style={styles.diagGroup}>
                    <Text style={styles.diagGroupTitle}>
                      {t("settings.desktopQA.statusPanel.lockTitle")}
                    </Text>
                    <View style={styles.diagRow}>
                      <Text style={styles.diagLabel}>
                        {t("settings.desktopQA.statusPanel.lockHolderLabel")}
                      </Text>
                      {renderBadge(
                        t(
                          `settings.desktopQA.statusPanel.lockHolders.${statusView.lock.holder}`,
                        ),
                        lockTone(statusView.lock.holder),
                      )}
                    </View>
                    <View style={styles.diagRow}>
                      <Text style={styles.diagLabel}>
                        {t("settings.desktopQA.statusPanel.lockQueueLabel")}
                      </Text>
                      <Text style={styles.diagValue}>
                        {t("settings.desktopQA.statusPanel.lockQueueCount", {
                          count: statusView.lock.queueLength,
                        })}
                      </Text>
                    </View>
                    {statusView.lock.waitFormatted ? (
                      <View style={styles.diagRow}>
                        <Text style={styles.diagLabel}>
                          {t("settings.desktopQA.statusPanel.lockWaitLabel")}
                        </Text>
                        <Text style={styles.diagValue}>
                          {statusView.lock.waitFormatted}
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  {/* 5. Recent execution timing & metrics */}
                  <View style={styles.diagGroup}>
                    <Text style={styles.diagGroupTitle}>
                      {t("settings.desktopQA.statusPanel.metricsTitle")}
                    </Text>
                    {!statusView.metrics.hasData ? (
                      <Text style={styles.statusMutedText}>
                        {t("settings.desktopQA.statusPanel.noMetrics")}
                      </Text>
                    ) : (
                      <>
                        <View style={styles.diagRow}>
                          <Text style={styles.diagLabel}>
                            {t(
                              "settings.desktopQA.statusPanel.sampleCountLabel",
                            )}
                          </Text>
                          <Text style={styles.diagValue}>
                            {statusView.metrics.sampleCount}
                          </Text>
                        </View>
                        {statusView.metrics.lastDurationFormatted ? (
                          <View style={styles.diagRow}>
                            <Text style={styles.diagLabel}>
                              {t(
                                "settings.desktopQA.statusPanel.lastDurationLabel",
                              )}
                            </Text>
                            <Text style={styles.diagValue}>
                              {statusView.metrics.lastDurationFormatted}
                            </Text>
                          </View>
                        ) : null}
                        {statusView.metrics.p50Formatted ||
                        statusView.metrics.p95Formatted ? (
                          <View style={styles.diagRow}>
                            <Text style={styles.diagLabel}>
                              {t("settings.desktopQA.statusPanel.p50P95Label")}
                            </Text>
                            <Text style={styles.diagValue}>
                              {t(
                                "settings.desktopQA.statusPanel.p50P95Value",
                                {
                                  p50: statusView.metrics.p50Formatted ?? "-",
                                  p95: statusView.metrics.p95Formatted ?? "-",
                                },
                              )}
                            </Text>
                          </View>
                        ) : null}
                        {statusView.metrics.operationToVisibleP50Formatted ? (
                          <View style={styles.diagRow}>
                            <Text style={styles.diagLabel}>
                              {t(
                                "settings.desktopQA.statusPanel.operationToVisibleP50Label",
                              )}
                            </Text>
                            <Text style={styles.diagValue}>
                              {
                                statusView.metrics
                                  .operationToVisibleP50Formatted
                              }
                            </Text>
                          </View>
                        ) : null}
                        {statusView.metrics.successRateFormatted ? (
                          <View style={styles.diagRow}>
                            <Text style={styles.diagLabel}>
                              {t(
                                "settings.desktopQA.statusPanel.successRateLabel",
                              )}
                            </Text>
                            <Text style={styles.diagValue}>
                              {statusView.metrics.successRateFormatted}
                            </Text>
                          </View>
                        ) : null}
                        {statusView.metrics.firstAttemptPassRateFormatted ? (
                          <View style={styles.diagRow}>
                            <Text style={styles.diagLabel}>
                              {t(
                                "settings.desktopQA.statusPanel.firstAttemptPassRateLabel",
                              )}
                            </Text>
                            <Text style={styles.diagValue}>
                              {statusView.metrics.firstAttemptPassRateFormatted}
                            </Text>
                          </View>
                        ) : null}
                        {statusView.metrics.lastTaskOutcome ? (
                          <View style={styles.diagRow}>
                            <Text style={styles.diagLabel}>
                              {t(
                                "settings.desktopQA.statusPanel.lastOutcomeLabel",
                              )}
                            </Text>
                            <Text style={styles.diagValue}>
                              {t(
                                `settings.desktopQA.statusPanel.outcomes.${statusView.metrics.lastTaskOutcome}`,
                              )}
                            </Text>
                          </View>
                        ) : null}
                        {statusView.metrics.lastVerificationResult ? (
                          <View style={styles.diagRow}>
                            <Text style={styles.diagLabel}>
                              {t(
                                "settings.desktopQA.statusPanel.lastVerificationLabel",
                              )}
                            </Text>
                            <Text style={styles.diagValue}>
                              {t(
                                `settings.desktopQA.statusPanel.verifications.${statusView.metrics.lastVerificationResult}`,
                              )}
                            </Text>
                          </View>
                        ) : null}
                        {statusView.metrics.lastFailureReason ? (
                          <View style={styles.diagRow}>
                            <Text style={styles.diagLabel}>
                              {t(
                                "settings.desktopQA.statusPanel.lastFailureReasonLabel",
                              )}
                            </Text>
                            <Text
                              style={[styles.diagValue, styles.diagValueDanger]}
                            >
                              {t(
                                `settings.desktopQA.statusPanel.reasons.${statusView.metrics.lastFailureReason}`,
                              )}
                            </Text>
                          </View>
                        ) : null}
                      </>
                    )}
                  </View>
                </>
              )}
            </View>
          </View>
        ) : null}
      </SettingsCard>

      {/* 3. Advanced wait & reliability parameters (default collapsed) */}
      <SettingsCard>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: advancedOpen }}
          onPress={() => setAdvancedOpen((open) => !open)}
          style={styles.accordionHeaderBtn}
        >
          <View style={styles.accordionHeaderLeft}>
            <Text style={styles.accordionHeaderTitle}>
              {advancedOpen
                ? t("settings.desktopQA.advancedToggleHide")
                : t("settings.desktopQA.advancedToggleShow")}
            </Text>
            <Text style={styles.accordionHeaderSummary}>
              {t("settings.desktopQA.advancedSummary", {
                settleMs: value.settleMs,
                framePollMs: value.framePollMs,
                frameTimeoutMs: value.frameTimeoutMs,
                maxStepRetries: value.maxStepRetries,
              })}
            </Text>
          </View>
          <Icon
            name={advancedOpen ? "ChevronDown" : "ChevronRight"}
            size={16}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>

        {advancedOpen ? (
          <View style={styles.accordionBody}>
            <SettingsSelect<ResolvedDesktopQaSettings["planner"]>
              label={t("settings.desktopQA.plannerLabel")}
              hint={t("settings.desktopQA.plannerHint")}
              value={value.planner}
              options={plannerOptions}
              onValueChange={(planner) => void onPatch({ planner })}
            />

            <View style={styles.numericGrid}>
              <View style={styles.numericRow}>
                <View style={styles.numericField}>
                  <View style={styles.fieldHeader}>
                    <Text style={styles.fieldLabel}>
                      {t("settings.desktopQA.settleMsLabel")}
                    </Text>
                    <Text style={styles.fieldHint}>
                      {t("settings.desktopQA.settleMsHint")}
                    </Text>
                  </View>
                  <TextInput
                    accessibilityLabel={t("settings.desktopQA.settleMsLabel")}
                    value={drafts.settleMs}
                    keyboardType="number-pad"
                    placeholder="350"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.numericInput,
                      settleError ? styles.numericInputError : null,
                    ]}
                    onChangeText={(text) => updateDraft("settleMs", text)}
                    onBlur={() => commitNumericField("settleMs")}
                    onSubmitEditing={() => commitNumericField("settleMs")}
                  />
                  {settleError ? (
                    <Text accessibilityRole="alert" style={styles.errorText}>
                      {settleError}
                    </Text>
                  ) : null}
                </View>

                <View style={styles.numericField}>
                  <View style={styles.fieldHeader}>
                    <Text style={styles.fieldLabel}>
                      {t("settings.desktopQA.framePollMsLabel")}
                    </Text>
                    <Text style={styles.fieldHint}>
                      {t("settings.desktopQA.framePollMsHint")}
                    </Text>
                  </View>
                  <TextInput
                    accessibilityLabel={t(
                      "settings.desktopQA.framePollMsLabel",
                    )}
                    value={drafts.framePollMs}
                    keyboardType="number-pad"
                    placeholder="80"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.numericInput,
                      pollError ? styles.numericInputError : null,
                    ]}
                    onChangeText={(text) => updateDraft("framePollMs", text)}
                    onBlur={() => commitNumericField("framePollMs")}
                    onSubmitEditing={() => commitNumericField("framePollMs")}
                  />
                  {pollError ? (
                    <Text accessibilityRole="alert" style={styles.errorText}>
                      {pollError}
                    </Text>
                  ) : null}
                </View>
              </View>

              <View style={styles.numericRow}>
                <View style={styles.numericField}>
                  <View style={styles.fieldHeader}>
                    <Text style={styles.fieldLabel}>
                      {t("settings.desktopQA.frameTimeoutMsLabel")}
                    </Text>
                    <Text style={styles.fieldHint}>
                      {t("settings.desktopQA.frameTimeoutMsHint")}
                    </Text>
                  </View>
                  <TextInput
                    accessibilityLabel={t(
                      "settings.desktopQA.frameTimeoutMsLabel",
                    )}
                    value={drafts.frameTimeoutMs}
                    keyboardType="number-pad"
                    placeholder="3000"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.numericInput,
                      timeoutError ? styles.numericInputError : null,
                    ]}
                    onChangeText={(text) =>
                      updateDraft("frameTimeoutMs", text)
                    }
                    onBlur={() => commitNumericField("frameTimeoutMs")}
                    onSubmitEditing={() =>
                      commitNumericField("frameTimeoutMs")
                    }
                  />
                  {timeoutError ? (
                    <Text accessibilityRole="alert" style={styles.errorText}>
                      {timeoutError}
                    </Text>
                  ) : null}
                </View>

                <View style={styles.numericField}>
                  <View style={styles.fieldHeader}>
                    <Text style={styles.fieldLabel}>
                      {t("settings.desktopQA.maxStepRetriesLabel")}
                    </Text>
                    <Text style={styles.fieldHint}>
                      {t("settings.desktopQA.maxStepRetriesHint")}
                    </Text>
                  </View>
                  <TextInput
                    accessibilityLabel={t(
                      "settings.desktopQA.maxStepRetriesLabel",
                    )}
                    value={drafts.maxStepRetries}
                    keyboardType="number-pad"
                    placeholder="1"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.numericInput,
                      retryError ? styles.numericInputError : null,
                    ]}
                    onChangeText={(text) =>
                      updateDraft("maxStepRetries", text)
                    }
                    onBlur={() => commitNumericField("maxStepRetries")}
                    onSubmitEditing={() =>
                      commitNumericField("maxStepRetries")
                    }
                  />
                  {retryError ? (
                    <Text accessibilityRole="alert" style={styles.errorText}>
                      {retryError}
                    </Text>
                  ) : null}
                </View>
              </View>
            </View>

            <SettingsSwitch
              label={t("settings.desktopQA.requireOutcomeCheckLabel")}
              hint={t("settings.desktopQA.requireOutcomeCheckHint")}
              value={value.requireOutcomeCheck}
              onValueChange={(requireOutcomeCheck) =>
                void onPatch({ requireOutcomeCheck })
              }
            />

            <SettingsSwitch
              label={t("settings.desktopQA.requireVisualVerificationLabel")}
              hint={t("settings.desktopQA.requireVisualVerificationHint")}
              value={value.requireVisualVerification}
              onValueChange={(requireVisualVerification) =>
                void onPatch({ requireVisualVerification })
              }
            />

            <SettingsSwitch
              label={t("settings.desktopQA.allowLocalRecoveryLabel")}
              hint={t("settings.desktopQA.allowLocalRecoveryHint")}
              value={value.allowLocalRecovery}
              onValueChange={(allowLocalRecovery) =>
                void onPatch({ allowLocalRecovery })
              }
            />

            <SettingsSwitch
              label={t("settings.desktopQA.adaptiveWaitLabel")}
              hint={t("settings.desktopQA.adaptiveWaitHint")}
              value={value.adaptiveWait}
              onValueChange={(adaptiveWait) => void onPatch({ adaptiveWait })}
            />

            <SettingsSwitch
              label={t("settings.desktopQA.preferPrivateModeLabel")}
              hint={t("settings.desktopQA.preferPrivateModeHint")}
              value={value.preferPrivateMode}
              onValueChange={(preferPrivateMode) =>
                void onPatch({ preferPrivateMode })
              }
            />

            <SettingsSwitch
              label={t("settings.desktopQA.preferAccessibilityLabel")}
              hint={t("settings.desktopQA.preferAccessibilityHint")}
              value={value.preferAccessibility}
              onValueChange={(preferAccessibility) =>
                void onPatch({ preferAccessibility })
              }
            />

            <SettingsSwitch
              label={t("settings.desktopQA.batchActionsLabel")}
              hint={t("settings.desktopQA.batchActionsHint")}
              value={value.batchActions}
              onValueChange={(batchActions) => void onPatch({ batchActions })}
            />

            <SettingsSwitch
              label={t("settings.desktopQA.batchVerificationLabel")}
              hint={t("settings.desktopQA.batchVerificationHint")}
              value={value.batchVerification}
              onValueChange={(batchVerification) =>
                void onPatch({ batchVerification })
              }
            />
          </View>
        ) : null}
      </SettingsCard>

      {/* 4. Usage notes & cross-platform limits (default collapsed) */}
      <SettingsCard>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: noticeOpen }}
          onPress={() => setNoticeOpen((open) => !open)}
          style={styles.accordionHeaderBtn}
        >
          <View style={styles.accordionHeaderLeft}>
            <View style={styles.accordionTitleRow}>
              <Icon name="Info" size={14} color={theme.colors.foregroundMuted} />
              <Text style={styles.accordionHeaderTitle}>
                {t("settings.desktopQA.noticeAccordionTitle")}
              </Text>
            </View>
            <Text style={styles.accordionHeaderSummary}>
              {t("settings.desktopQA.noticeAccordionSummary")}
            </Text>
          </View>
          <Icon
            name={noticeOpen ? "ChevronDown" : "ChevronRight"}
            size={16}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>

        {noticeOpen ? (
          <View style={styles.accordionBody}>
            <View style={styles.noticeWrap}>
              <View style={styles.noticeBox}>
                <View style={styles.noticeIconWrap}>
                  <Icon
                    name="Info"
                    size={14}
                    color={theme.colors.foregroundMuted}
                  />
                </View>
                <Text style={styles.noticeText}>
                  {t("settings.desktopQA.readonlyNotice")}
                </Text>
              </View>
            </View>
          </View>
        ) : null}
      </SettingsCard>
    </View>
  );
}
