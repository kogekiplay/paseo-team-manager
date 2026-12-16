import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  DesktopQaSettingsSchema,
  type DesktopQaSettings,
  type DesktopQaSettingsPatch,
} from "../shared/desktop-qa-settings.ts";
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

export function validateDesktopQaNumericDrafts(
  drafts: DesktopQaNumericDrafts,
  saved: DesktopQaSettings,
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
  readonly value: DesktopQaSettings;
  readonly theme: PluginSurfaceProps["theme"];
  readonly layout: PluginSurfaceProps["layout"];
  readonly onPatch: (
    patch: DesktopQaSettingsPatch,
  ) => void | Promise<boolean | void>;
}

export function DesktopQaSettingsSection({
  value,
  theme,
  layout,
  onPatch,
}: DesktopQaSettingsSectionProps) {
  const { t } = useTranslation(messages);
  const [advancedOpen, setAdvancedOpen] = useState(false);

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

      const verified = DesktopQaSettingsSchema.safeParse({
        ...value,
        ...patch,
      });
      if (!verified.success) return;

      void onPatch(patch);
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
        subContainer: {
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        advancedHeaderBtn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: layout.compact ? 14 : 16,
          paddingVertical: 12,
          gap: 8,
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        advancedHeaderLeft: {
          flex: 1,
          gap: 2,
        },
        advancedHeaderTitle: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "500",
        },
        advancedHeaderSummary: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        advancedBody: {
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        numericGrid: {
          paddingHorizontal: layout.compact ? 14 : 16,
          paddingVertical: 12,
          gap: 12,
        },
        numericRow: {
          flexDirection: layout.compact ? "column" : "row",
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
          paddingVertical: layout.compact ? 8 : 9,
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
          paddingHorizontal: layout.compact ? 14 : 16,
          paddingVertical: 12,
          borderTopColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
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
    [theme, layout.compact],
  );

  const settleError = formatNumericError(validation.errors.settleMs);
  const pollError = formatNumericError(validation.errors.framePollMs);
  const timeoutError = formatNumericError(validation.errors.frameTimeoutMs);
  const retryError = formatNumericError(validation.errors.maxStepRetries);

  return (
    <View>
      <SettingsSwitch
        label={t("settings.desktopQA.enabledLabel")}
        hint={t("settings.desktopQA.enabledHint")}
        value={value.enabled}
        onValueChange={(enabled) => void onPatch({ enabled })}
      />

      {value.enabled ? (
        <View style={styles.subContainer}>
          <SettingsSelect<DesktopQaSettings["strategy"]>
            label={t("settings.desktopQA.strategyLabel")}
            hint={strategyHint}
            value={value.strategy}
            options={strategyOptions}
            onValueChange={(strategy) => void onPatch({ strategy })}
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

          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: advancedOpen }}
            onPress={() => setAdvancedOpen((open) => !open)}
            style={styles.advancedHeaderBtn}
          >
            <View style={styles.advancedHeaderLeft}>
              <Text style={styles.advancedHeaderTitle}>
                {advancedOpen
                  ? t("settings.desktopQA.advancedToggleHide")
                  : t("settings.desktopQA.advancedToggleShow")}
              </Text>
              <Text style={styles.advancedHeaderSummary}>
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
            <View style={styles.advancedBody}>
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
    </View>
  );
}
