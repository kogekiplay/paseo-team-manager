import {
  useComposer,
  useTranslation,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo } from "react";
import { TEAM_MANAGER_ICON } from "../shared/icon.ts";
import { messages } from "./messages.ts";
import { useTeamSettingsStore } from "./settings-store.ts";
import {
  buildComposerMetadataPatch,
  COMPOSER_AUTO_VALUE,
  COMPOSER_OFF_VALUE,
  COMPOSER_PRESET_PREFIX,
  encodeComposerTeamValue,
  type ComposerTeamValue,
} from "./team-state.ts";

export function ComposerTeamControl(props: PluginComposerItemProps) {
  const { t } = useTranslation(messages);
  const composer = useComposer();
  const { values, saving } = useTeamSettingsStore();

  const workspaceId =
    typeof (props as { readonly workspaceId?: unknown }).workspaceId === "string"
      ? (props as { readonly workspaceId?: string }).workspaceId
      : typeof (composer as { readonly workspaceId?: unknown }).workspaceId === "string"
        ? (composer as { readonly workspaceId?: string }).workspaceId
        : undefined;

  const fallbackPresetId =
    (workspaceId ? values.workspaceOverrides[workspaceId]?.presetId : undefined) ??
    values.defaultPresetId;

  const currentValue = useMemo(
    () =>
      encodeComposerTeamValue(
        composer.agent.metadata,
        values.presets,
        fallbackPresetId,
      ),
    [composer.agent.metadata, values.presets, fallbackPresetId],
  );

  const defaultPreset = useMemo(
    () =>
      (fallbackPresetId
        ? values.presets.find((item) => item.id === fallbackPresetId)
        : undefined) ??
      values.presets.find((item) => item.id === values.defaultPresetId) ??
      values.presets[0],
    [values.presets, values.defaultPresetId, fallbackPresetId],
  );

  const options = useMemo(() => {
    const autoEnabled = values.enabled && values.autoApplyToNewTopLevelAgents;
    const autoDescription = autoEnabled && defaultPreset
      ? t("composer.autoDescDefault", { preset: defaultPreset.name })
      : t("composer.autoDescDisabled");

    const baseOptions: {
      readonly value: ComposerTeamValue;
      readonly label: string;
      readonly description: string;
    }[] = [
      {
        value: COMPOSER_AUTO_VALUE,
        label: t("composer.autoLabel"),
        description: autoDescription,
      },
      {
        value: COMPOSER_OFF_VALUE,
        label: t("composer.offLabel"),
        description: t("composer.offDesc"),
      },
    ];

    const presetOptions = values.presets.map((preset) => {
      const activeCount = preset.members.filter((member) => member.enabled).length;
      return {
        value: `${COMPOSER_PRESET_PREFIX}${preset.id}` as ComposerTeamValue,
        label: preset.name,
        description: t("composer.presetDesc", { count: activeCount }),
      };
    });

    return [...baseOptions, ...presetOptions];
  }, [values.enabled, values.autoApplyToNewTopLevelAgents, values.presets, defaultPreset, t]);

  const handleValueChange = useCallback(
    async ({ value }: { readonly value: ComposerTeamValue }) => {
      await composer.setMetadata(buildComposerMetadataPatch(value));
    },
    [composer],
  );

  // Existing agent sessions are rendered via the identity-aware ComposerTeamPill.
  if (composer.context === "agent") {
    return null;
  }

  return (
    <Select<ComposerTeamValue>
      title={t("composer.title")}
      icon={TEAM_MANAGER_ICON}
      value={currentValue}
      options={options}
      disabled={saving}
      onValueChange={handleValueChange}
    />
  );
}
