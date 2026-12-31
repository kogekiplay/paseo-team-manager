import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { ProviderCatalogEntry } from "../shared/contracts.ts";
import type { TeamPreset } from "../shared/settings.ts";
import { getAccentTextColor } from "./accent-text.ts";
import { messages } from "./messages.ts";
import {
  buildImportedTeamPreset,
  buildProjectImportSessionKey,
  reconcileProjectImportSession,
  type ProjectAvailableModel,
  type ProjectImportApplyScope,
  type ProjectImportDraftSession,
  type ProjectImportOperationState,
  type ProjectTeamPreviewAnalysis,
} from "./project-team-model.ts";
import type { AppendTeamPresetResult } from "./settings-store.ts";

export interface ProjectTeamPreviewProps {
  fileId: string;
  relativePath: string;
  analysis: ProjectTeamPreviewAnalysis;
  providers: readonly ProviderCatalogEntry[];
  availableModels?: readonly ProjectAvailableModel[] | null;
  draftSession?: ProjectImportDraftSession;
  onDraftSessionChange?: (
    updater: (prev: ProjectImportDraftSession) => ProjectImportDraftSession,
  ) => void;
  operationState?: ProjectImportOperationState;
  onSetSaveError?: (error: string | null) => void;
  onSubmitImportSave?: (preset: TeamPreset) => Promise<void>;
  onSubmitImportApplyScope?: (scope: ProjectImportApplyScope) => Promise<void>;
  workspaceId: string;
  workspaceLabel: string;
  theme: PluginSurfaceProps["theme"];
  onSavePreset: (preset: TeamPreset) => Promise<AppendTeamPresetResult>;
  onApplyScope: (options: {
    presetId: string;
    setAsDefault?: boolean;
    workspaceId?: string;
  }) => Promise<boolean>;
  onEditSavedPreset: (presetId: string) => void;
  onCancel: () => void;
}

export function ProjectTeamPreview({
  fileId,
  relativePath,
  analysis,
  providers,
  availableModels,
  draftSession: controlledDraftSession,
  onDraftSessionChange,
  operationState: controlledOperationState,
  onSetSaveError,
  onSubmitImportSave,
  onSubmitImportApplyScope,
  workspaceId,
  workspaceLabel,
  theme,
  onSavePreset,
  onApplyScope,
  onEditSavedPreset,
  onCancel,
}: ProjectTeamPreviewProps) {
  const { t } = useTranslation(messages);
  const sessionKey = buildProjectImportSessionKey(fileId, analysis.digest);
  const [localDraftSession, setLocalDraftSession] =
    useState<ProjectImportDraftSession>(() =>
      reconcileProjectImportSession(null, sessionKey, analysis),
    );
  const [localSaving, setLocalSaving] = useState(false);
  const [localSaveError, setLocalSaveError] = useState<string | null>(null);
  const [localApplyingScope, setLocalApplyingScope] =
    useState<ProjectImportApplyScope | null>(null);

  const isControlled =
    controlledDraftSession !== undefined && onDraftSessionChange !== undefined;
  const isOperationControlled = controlledOperationState !== undefined;
  const draftSession = isControlled
    ? controlledDraftSession
    : localDraftSession;
  const saving = isOperationControlled
    ? controlledOperationState.saving
    : localSaving;
  const saveError = isOperationControlled
    ? controlledOperationState.saveError
    : localSaveError;
  const applyingScope = isOperationControlled
    ? controlledOperationState.applyingScope
    : localApplyingScope;

  const setSaveError = (nextError: string | null) => {
    if (onSetSaveError) {
      onSetSaveError(nextError);
    } else if (!isOperationControlled) {
      setLocalSaveError(nextError);
    }
  };

  const updateDraftSession = (
    updater: (prev: ProjectImportDraftSession) => ProjectImportDraftSession,
  ) => {
    if (onDraftSessionChange) {
      onDraftSessionChange(updater);
    } else {
      setLocalDraftSession(updater);
    }
  };

  // Lock fixedPresetId, user edits, and saved state by immutable (fileId, digest)
  // so post-save settings snapshots or tab switches never regenerate IDs or clear saved actions (R3-P1-2).
  useEffect(() => {
    if (!isControlled) {
      setLocalDraftSession((prev) => {
        if (prev.sessionKey === sessionKey) return prev;
        return reconcileProjectImportSession(prev, sessionKey, analysis);
      });
    }
  }, [analysis, isControlled, sessionKey]);

  useEffect(() => {
    if (!isOperationControlled) {
      setLocalSaveError(null);
    }
  }, [isOperationControlled, sessionKey]);

  const {
    fixedPresetId,
    presetName,
    nameCollided,
    selections,
    savedPreset,
    appliedDefault,
    appliedWorkspace,
  } = draftSession;

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          gap: 10,
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        headerRow: {
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 8,
        },
        headerMeta: {
          flex: 1,
          gap: 2,
        },
        title: {
          fontSize: 15,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        pathText: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
        },
        digestText: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        closeButton: {
          padding: 6,
          borderRadius: 6,
        },
        descriptionText: {
          fontSize: 12,
          color: theme.colors.foreground,
        },
        noticeCard: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          padding: 8,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.accent,
        },
        noticeText: {
          flex: 1,
          fontSize: 12,
          color: theme.colors.foreground,
          lineHeight: 17,
        },
        warningCard: {
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          padding: 8,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.statusWarning,
        },
        warningText: {
          flex: 1,
          fontSize: 12,
          color: theme.colors.statusWarning,
          lineHeight: 17,
        },
        fieldBlock: {
          gap: 4,
        },
        fieldLabel: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        fieldHint: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        textInput: {
          color: theme.colors.foreground,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          backgroundColor: theme.colors.surface0,
          fontSize: 13,
        },
        sectionHeading: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
          marginTop: 2,
        },
        memberList: {
          gap: 8,
        },
        memberCard: {
          gap: 6,
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
        },
        memberCardExcluded: {
          opacity: 0.62,
        },
        memberCardQaRisk: {
          borderColor: theme.colors.statusWarning,
        },
        memberHeader: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
        },
        checkPill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 999,
          borderWidth: 1,
        },
        checkPillActive: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        checkPillInactive: {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
        checkPillText: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
          fontWeight: "600",
        },
        checkPillTextActive: {
          color: theme.colors.accentForeground,
        },
        memberTitleGroup: {
          flex: 1,
          minWidth: 120,
          flexDirection: "row",
          alignItems: "baseline",
          flexWrap: "wrap",
          gap: 6,
        },
        memberName: {
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        memberRoleId: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        badgeRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 4,
        },
        badge: {
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 999,
          borderWidth: 1,
        },
        badgeNeutral: {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        badgeAdded: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface1,
        },
        badgeDanger: {
          borderColor: theme.colors.statusDanger,
          backgroundColor: theme.colors.surface1,
        },
        badgeText: {
          fontSize: 10,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        badgeDangerText: {
          fontSize: 10,
          fontWeight: "600",
          color: theme.colors.statusDanger,
        },
        purposeText: {
          fontSize: 12,
          color: theme.colors.foreground,
          lineHeight: 16,
        },
        mappingDetailText: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        controlsRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          marginTop: 2,
        },
        modelStatusGroup: {
          flexShrink: 1,
        },
        toggleChip: {
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        toggleChipSelected: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface0,
        },
        toggleChipText: {
          fontSize: 11,
          color: theme.colors.foreground,
        },
        toggleChipTextSelected: {
          color: getAccentTextColor(theme.colors, [theme.colors.surface0]),
          fontWeight: "600",
        },
        fallbackText: {
          fontSize: 11,
          color: theme.colors.statusWarning,
        },
        autoModelText: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        concurrencyStaticText: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        diffRemovedBox: {
          padding: 8,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        diffRemovedText: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        errorBox: {
          padding: 8,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.statusDanger,
        },
        errorText: {
          fontSize: 12,
          color: theme.colors.statusDanger,
        },
        savedCard: {
          gap: 8,
          padding: 10,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.statusSuccess,
        },
        savedTitle: {
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.statusSuccess,
        },
        savedHint: {
          fontSize: 12,
          color: theme.colors.foreground,
        },
        savedActionsRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
        },
        footerRow: {
          flexDirection: "row",
          justifyContent: "flex-end",
          flexWrap: "wrap",
          gap: 8,
          marginTop: 4,
        },
        primaryActionButton: {
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
        },
        primaryActionText: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.accentForeground,
        },
        secondaryActionButton: {
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
        },
        secondaryActionText: {
          fontSize: 12,
          fontWeight: "500",
          color: theme.colors.foreground,
        },
        actionButtonDone: {
          borderColor: theme.colors.statusSuccess,
        },
        buttonDisabled: {
          opacity: 0.45,
        },
        buttonPressed: {
          opacity: 0.78,
        },
      }),
    [theme],
  );

  const includedCount = useMemo(
    () => Object.values(selections).filter((item) => item.included).length,
    [selections],
  );

  const toggleInclude = (roleKey: string) => {
    setSaveError(null);
    updateDraftSession((prev) => {
      const current = prev.selections[roleKey];
      if (!current) return prev;
      return {
        ...prev,
        selections: {
          ...prev.selections,
          [roleKey]: { ...current, included: !current.included },
        },
      };
    });
  };

  const toggleUseModelHint = (roleKey: string) => {
    setSaveError(null);
    updateDraftSession((prev) => {
      const current = prev.selections[roleKey];
      if (!current) return prev;
      return {
        ...prev,
        selections: {
          ...prev.selections,
          [roleKey]: { ...current, useModelHint: !current.useModelHint },
        },
      };
    });
  };

  const toggleConcurrency = (roleKey: string, fileConcurrency: number) => {
    setSaveError(null);
    updateDraftSession((prev) => {
      const current = prev.selections[roleKey];
      if (!current) return prev;
      const next = current.maxConcurrency === 1 ? fileConcurrency : 1;
      return {
        ...prev,
        selections: {
          ...prev.selections,
          [roleKey]: { ...current, maxConcurrency: next },
        },
      };
    });
  };

  const handleSave = async () => {
    if (saving || savedPreset) return;
    setSaveError(null);
    const built = buildImportedTeamPreset({
      analysis,
      presetId: fixedPresetId,
      presetName,
      selections,
      providers,
      availableModels,
    });
    if (!built.ok) {
      if (built.error === "INVALID_NAME") {
        setSaveError(t("settings.projectTeams.preview.invalidNameError"));
      } else if (built.error === "NO_MEMBERS_SELECTED") {
        setSaveError(t("settings.projectTeams.preview.noMembersSelectedError"));
      } else {
        setSaveError(t("settings.projectTeams.preview.invalidPresetError"));
      }
      return;
    }

    if (onSubmitImportSave) {
      await onSubmitImportSave(built.preset);
      return;
    }

    setLocalSaving(true);
    try {
      const result = await onSavePreset(built.preset);
      if (result.ok) {
        updateDraftSession((prev) =>
          prev.sessionKey === sessionKey
            ? { ...prev, savedPreset: result.preset }
            : prev,
        );
      } else if (result.code === "PRESET_ID_CONFLICT") {
        setSaveError(t("settings.projectTeams.preview.idConflictError"));
      } else {
        setSaveError(
          t("settings.projectTeams.preview.saveFailedError", {
            error: result.error,
          }),
        );
      }
    } finally {
      setLocalSaving(false);
    }
  };

  const handleApplyDefault = async () => {
    if (!savedPreset || appliedDefault || applyingScope !== null) return;
    if (onSubmitImportApplyScope) {
      await onSubmitImportApplyScope("default");
      return;
    }
    setLocalApplyingScope("default");
    try {
      const ok = await onApplyScope({
        presetId: savedPreset.id,
        setAsDefault: true,
      });
      if (ok) {
        updateDraftSession((prev) =>
          prev.sessionKey === sessionKey
            ? { ...prev, appliedDefault: true }
            : prev,
        );
      }
    } finally {
      setLocalApplyingScope(null);
    }
  };

  const handleApplyWorkspace = async () => {
    if (!savedPreset || !workspaceId || appliedWorkspace || applyingScope !== null) {
      return;
    }
    if (onSubmitImportApplyScope) {
      await onSubmitImportApplyScope("workspace");
      return;
    }
    setLocalApplyingScope("workspace");
    try {
      const ok = await onApplyScope({
        presetId: savedPreset.id,
        workspaceId,
      });
      if (ok) {
        updateDraftSession((prev) =>
          prev.sessionKey === sessionKey
            ? { ...prev, appliedWorkspace: true }
            : prev,
        );
      }
    } finally {
      setLocalApplyingScope(null);
    }
  };

  return (
    <View style={styles.container}>
      <View style={styles.headerRow}>
        <View style={styles.headerMeta}>
          <Text style={styles.title}>{analysis.team.name}</Text>
          <Text style={styles.pathText} numberOfLines={2}>
            {t("settings.projectTeams.preview.sourcePathLabel", {
              path: relativePath,
            })}
          </Text>
          <Text style={styles.digestText}>
            {t("settings.projectTeams.preview.digestLabel", {
              digest: analysis.digest.slice(0, 12),
            })}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          disabled={saving || applyingScope !== null}
          onPress={onCancel}
          style={({ pressed }) => [
            styles.closeButton,
            (saving || applyingScope !== null) && styles.buttonDisabled,
            pressed && styles.buttonPressed,
          ]}
        >
          <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      {analysis.team.description ? (
        <Text style={styles.descriptionText}>{analysis.team.description}</Text>
      ) : null}

      <View style={styles.noticeCard}>
        <Icon name="Shield" size={14} color={theme.colors.accent} />
        <Text style={styles.noticeText}>
          {t("settings.projectTeams.preview.untrustedStrippedNotice")}
        </Text>
      </View>

      {analysis.hasDesktopQaWarning ? (
        <View style={styles.warningCard}>
          <Icon
            name="AlertTriangle"
            size={14}
            color={theme.colors.statusWarning}
          />
          <Text style={styles.warningText}>
            {t("settings.projectTeams.preview.desktopQaWarning")}
          </Text>
        </View>
      ) : null}

      {analysis.hasModelUnavailableWarning ? (
        <View style={styles.warningCard}>
          <Icon name="Info" size={14} color={theme.colors.statusWarning} />
          <Text style={styles.warningText}>
            {t("settings.projectTeams.preview.modelUnavailableWarning")}
          </Text>
        </View>
      ) : null}

      <View style={styles.fieldBlock}>
        <Text style={styles.fieldLabel}>
          {t("settings.projectTeams.preview.newPresetNameLabel")}
        </Text>
        <TextInput
          value={presetName}
          onChangeText={(value) => {
            updateDraftSession((prev) => ({ ...prev, presetName: value }));
            setSaveError(null);
          }}
          editable={!savedPreset && !saving}
          placeholder={t("settings.projectTeams.preview.newPresetNamePlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={styles.textInput}
        />
        <Text style={styles.fieldHint}>
          {t("settings.projectTeams.preview.fixedPresetIdHint", {
            id: fixedPresetId,
          })}
          {nameCollided
            ? ` · ${t("settings.projectTeams.preview.nameCollisionHint")}`
            : ""}
        </Text>
      </View>

      <Text style={styles.sectionHeading}>
        {t("settings.projectTeams.preview.membersHeading", {
          selected: includedCount,
          total: analysis.memberMappings.length,
        })}
      </Text>

      <View style={styles.memberList}>
        {analysis.memberMappings.map((mapping) => {
          const roleKey = mapping.roleId.toLowerCase();
          const selection = selections[roleKey];
          const included = selection?.included ?? false;
          const useModelHint = selection?.useModelHint ?? false;
          const chosenConcurrency = selection?.maxConcurrency ?? 1;

          return (
            <View
              key={mapping.roleId}
              style={[
                styles.memberCard,
                !included && styles.memberCardExcluded,
                mapping.qaRisk && styles.memberCardQaRisk,
              ]}
            >
              <View style={styles.memberHeader}>
                <Pressable
                  accessibilityRole="button"
                  disabled={Boolean(savedPreset) || saving}
                  onPress={() => toggleInclude(roleKey)}
                  style={({ pressed }) => [
                    styles.checkPill,
                    included ? styles.checkPillActive : styles.checkPillInactive,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  <Icon
                    name={included ? "Check" : "Plus"}
                    size={12}
                    color={
                      included
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    style={[
                      styles.checkPillText,
                      included && styles.checkPillTextActive,
                    ]}
                  >
                    {included
                      ? t("settings.projectTeams.preview.includedBadge")
                      : t("settings.projectTeams.preview.excludedBadge")}
                  </Text>
                </Pressable>

                <View style={styles.memberTitleGroup}>
                  <Text style={styles.memberName}>{mapping.name}</Text>
                  <Text style={styles.memberRoleId}>{mapping.roleId}</Text>
                </View>

                <View style={styles.badgeRow}>
                  <View
                    style={[
                      styles.badge,
                      mapping.localMatchStatus === "matched"
                        ? styles.badgeNeutral
                        : styles.badgeAdded,
                    ]}
                  >
                    <Text style={styles.badgeText}>
                      {mapping.localMatchStatus === "matched"
                        ? t("settings.projectTeams.preview.localMatchedBadge")
                        : t("settings.projectTeams.preview.localAddedBadge")}
                    </Text>
                  </View>
                  {mapping.qaRisk ? (
                    <View style={[styles.badge, styles.badgeDanger]}>
                      <Text style={styles.badgeDangerText}>
                        {t("settings.projectTeams.preview.qaOperatorRiskBadge")}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>

              {mapping.purpose ? (
                <Text style={styles.purposeText}>
                  {t("settings.projectTeams.preview.previewPurposeLabel", {
                    purpose: mapping.purpose,
                  })}
                </Text>
              ) : null}

              <Text style={styles.mappingDetailText}>
                {mapping.localMatchSource
                  ? t("settings.projectTeams.preview.templateReusedHint", {
                      name: mapping.localTemplateName ?? mapping.roleId,
                    })
                  : t("settings.projectTeams.preview.unknownRoleEmptyPromptHint")}
              </Text>
              {mapping.name.trim() !== mapping.localSafeName.trim() ? (
                <Text style={styles.mappingDetailText}>
                  {t("settings.projectTeams.preview.savedLocalMemberNameHint", {
                    name: mapping.localSafeName,
                  })}
                </Text>
              ) : null}

              <View style={styles.controlsRow}>
                <View style={styles.modelStatusGroup}>
                  {mapping.modelStatus === "hint_available" && mapping.modelHint ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={!included || Boolean(savedPreset) || saving}
                      onPress={() => toggleUseModelHint(roleKey)}
                      style={({ pressed }) => [
                        styles.toggleChip,
                        useModelHint && styles.toggleChipSelected,
                        pressed && styles.buttonPressed,
                      ]}
                    >
                      <Text
                        style={[
                          styles.toggleChipText,
                          useModelHint && styles.toggleChipTextSelected,
                        ]}
                      >
                        {useModelHint
                          ? t("settings.projectTeams.preview.usingHintChip", {
                              model: `${mapping.modelHint.provider}/${mapping.modelHint.model}`,
                            })
                          : t("settings.projectTeams.preview.adoptHintChip", {
                              model: `${mapping.modelHint.provider}/${mapping.modelHint.model}`,
                            })}
                      </Text>
                    </Pressable>
                  ) : mapping.modelStatus === "hint_unavailable" ? (
                    <Text style={styles.fallbackText}>
                      {t("settings.projectTeams.preview.modelHintFallbackText", {
                        hint: mapping.modelHint
                          ? `${mapping.modelHint.provider}/${mapping.modelHint.model}`
                          : "-",
                      })}
                    </Text>
                  ) : (
                    <Text style={styles.autoModelText}>
                      {t("settings.projectTeams.preview.autoModelText")}
                    </Text>
                  )}
                </View>

                {mapping.fileConcurrency > 1 ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={!included || Boolean(savedPreset) || saving}
                    onPress={() =>
                      toggleConcurrency(roleKey, mapping.fileConcurrency)
                    }
                    style={({ pressed }) => [
                      styles.toggleChip,
                      chosenConcurrency > 1 && styles.toggleChipSelected,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text
                      style={[
                        styles.toggleChipText,
                        chosenConcurrency > 1 && styles.toggleChipTextSelected,
                      ]}
                    >
                      {chosenConcurrency > 1
                        ? t("settings.projectTeams.preview.concurrencyAdopted", {
                            count: chosenConcurrency,
                          })
                        : t("settings.projectTeams.preview.concurrencyDefault", {
                            suggested: mapping.fileConcurrency,
                          })}
                    </Text>
                  </Pressable>
                ) : (
                  <Text style={styles.concurrencyStaticText}>
                    {t("settings.projectTeams.preview.concurrencyStatic", {
                      count: 1,
                    })}
                  </Text>
                )}
              </View>
            </View>
          );
        })}
      </View>

      {analysis.removedCompareRoles.length > 0 ? (
        <View style={styles.diffRemovedBox}>
          <Text style={styles.diffRemovedText}>
            {t("settings.projectTeams.preview.compareRolesOmitted", {
              roles: analysis.removedCompareRoles
                .map((item) => `${item.name} (${item.roleId})`)
                .join(", "),
            })}
          </Text>
        </View>
      ) : null}

      {saveError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{saveError}</Text>
        </View>
      ) : null}

      {savedPreset ? (
        <View style={styles.savedCard}>
          <Text style={styles.savedTitle}>
            {t("settings.projectTeams.preview.savedSuccessTitle", {
              name: savedPreset.name,
            })}
          </Text>
          <Text style={styles.savedHint}>
            {t("settings.projectTeams.preview.savedNotAutoAppliedHint")}
          </Text>
          <View style={styles.savedActionsRow}>
            <Pressable
              accessibilityRole="button"
              onPress={() => onEditSavedPreset(savedPreset.id)}
              style={({ pressed }) => [
                styles.secondaryActionButton,
                pressed && styles.buttonPressed,
              ]}
            >
              <Text style={styles.secondaryActionText}>
                {t("settings.projectTeams.preview.editSavedPresetAction")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={appliedDefault || applyingScope !== null}
              onPress={() => void handleApplyDefault()}
              style={({ pressed }) => [
                styles.secondaryActionButton,
                appliedDefault && styles.actionButtonDone,
                !appliedDefault &&
                  applyingScope !== null &&
                  styles.buttonDisabled,
                pressed && styles.buttonPressed,
              ]}
            >
              <Text style={styles.secondaryActionText}>
                {appliedDefault
                  ? t("settings.projectTeams.preview.appliedAsDefaultBadge")
                  : t("settings.projectTeams.preview.setAsDefaultAction")}
              </Text>
            </Pressable>
            {workspaceId ? (
              <Pressable
                accessibilityRole="button"
                disabled={appliedWorkspace || applyingScope !== null}
                onPress={() => void handleApplyWorkspace()}
                style={({ pressed }) => [
                  styles.secondaryActionButton,
                  appliedWorkspace && styles.actionButtonDone,
                  !appliedWorkspace &&
                    applyingScope !== null &&
                    styles.buttonDisabled,
                  pressed && styles.buttonPressed,
                ]}
              >
                <Text style={styles.secondaryActionText}>
                  {appliedWorkspace
                    ? t("settings.projectTeams.preview.appliedToWorkspaceBadge")
                    : t("settings.projectTeams.preview.applyToWorkspaceAction", {
                        workspace: workspaceLabel,
                      })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : (
        <View style={styles.footerRow}>
          <Pressable
            accessibilityRole="button"
            onPress={onCancel}
            disabled={saving}
            style={({ pressed }) => [
              styles.secondaryActionButton,
              pressed && styles.buttonPressed,
            ]}
          >
            <Text style={styles.secondaryActionText}>
              {t("settings.projectTeams.preview.cancelAction")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => void handleSave()}
            disabled={saving || includedCount === 0}
            style={({ pressed }) => [
              styles.primaryActionButton,
              (saving || includedCount === 0) && styles.buttonDisabled,
              pressed && styles.buttonPressed,
            ]}
          >
            <Text style={styles.primaryActionText}>
              {saving
                ? t("settings.projectTeams.preview.savingAction")
                : t("settings.projectTeams.preview.importAsNewPresetAction")}
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}
