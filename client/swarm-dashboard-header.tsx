import { useHosts, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useCallback } from "react";
import { Pressable, Text, View } from "react-native";
import type { WorkspaceSwarmBoardSummary } from "../shared/contracts.ts";
import { TEAM_MANAGER_ICON } from "../shared/icon.ts";
import type { SwarmAuthoritativeCapacity } from "../shared/swarm-capacity.ts";
import { useSwarmActivity } from "./swarm-activity-hooks.tsx";
import type {
  SwarmActivityController,
  SwarmActivitySnapshot,
  SwarmSyncProblem,
} from "./swarm-activity-store.ts";
import {
  resolveSwarmDashboardLiveBadge,
  type SwarmDashboardDegradationNotices,
  type SwarmDashboardTab,
} from "./swarm-dashboard-model.ts";
import type { DashboardPartProps } from "./swarm-dashboard-parts.tsx";
import { swarmMessages } from "./swarm-translations.ts";

function getRunStatusLabelKey(
  status: WorkspaceSwarmBoardSummary["status"],
):
  | "dashboard.statusActive"
  | "dashboard.statusDraining"
  | "dashboard.statusCompleted" {
  switch (status) {
    case "active":
      return "dashboard.statusActive";
    case "draining":
      return "dashboard.statusDraining";
    case "completed":
      return "dashboard.statusCompleted";
  }
}

interface ActivityPartProps extends DashboardPartProps {
  readonly controller: SwarmActivityController | null;
}

const selectSyncing = ({ syncing }: SwarmActivitySnapshot) => syncing;

/** Follows `syncing` itself, so that a sync without news renders nothing else. */
const RefreshButton = memo(function RefreshButton({
  controller,
  label,
  theme,
  styles,
}: ActivityPartProps & { readonly label: string }) {
  const syncing = useSwarmActivity(controller, selectSyncing);
  return (
    <Pressable
      accessibilityRole="button"
      disabled={syncing}
      onPress={() => void controller?.refreshFull()}
      style={[styles.btn, syncing ? styles.btnDisabled : null]}
    >
      <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
      <Text style={styles.btnText}>{label}</Text>
    </Pressable>
  );
});

/** How the app is connected to a host. Undefined if it doesn't tell. */
function useHostStatus(hostId: string) {
  const hosts = typeof useHosts === "function" ? useHosts() : [];
  return hosts.find(({ serverId }) => serverId === hostId)?.status;
}

interface LiveBadgeProps extends Omit<ActivityPartProps, "theme"> {
  readonly hostId: string;
  readonly isLegacyServer: boolean;
}

/** Follows the connection itself, for the same reason as `RefreshButton`. */
const LiveBadge = memo(function LiveBadge({
  controller,
  hostId,
  isLegacyServer,
  styles,
}: LiveBadgeProps) {
  const { t } = useTranslation(swarmMessages);
  const hostStatus = useHostStatus(hostId);
  const selectBadge = useCallback(
    (snapshot: SwarmActivitySnapshot) =>
      resolveSwarmDashboardLiveBadge({
        ...snapshot,
        hostStatus,
        directoryRevoked: Boolean(snapshot.directoryRevoked),
        isLegacyServer,
      }),
    [hostStatus, isLegacyServer],
  );
  const { tone, labelKey } = useSwarmActivity(controller, selectBadge);
  const [pillStyle, textStyle] =
    tone === "success"
      ? [styles.pillSuccess, styles.pillTextSuccess]
      : tone === "warning"
        ? [styles.pillWarning, styles.pillTextWarning]
        : [styles.pillDanger, styles.pillTextDanger];
  return (
    <View style={[styles.pill, pillStyle]}>
      <Text style={textStyle}>{t(labelKey)}</Text>
    </View>
  );
});

const selectRunPosition = ({ board, consumedSeq }: SwarmActivitySnapshot) =>
  board && {
    runId: board.runId,
    revision: board.revision,
    eventSeq: consumedSeq,
  };

/** Which run this is and how far the panel has read it. */
const RunPosition = memo(function RunPosition({
  controller,
  styles,
}: Omit<ActivityPartProps, "theme">) {
  const { t } = useTranslation(swarmMessages);
  const position = useSwarmActivity(controller, selectRunPosition);
  return position ? (
    <Text style={styles.diagnosticsText}>
      {t("dashboard.subtitle", position)}
    </Text>
  ) : null;
});

export interface SwarmDashboardHeaderProps extends ActivityPartProps {
  readonly hostId: string;
  /** Null without a run. */
  readonly status: WorkspaceSwarmBoardSummary["status"] | null;
  readonly eventCount: number;
  readonly doneTaskCount: number;
  readonly taskCount: number;
  readonly messageCount: number;
  readonly memberCount: number;
  readonly otherAgentCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly capacity: SwarmAuthoritativeCapacity | null;
  readonly canResync: boolean;
  readonly isLegacyServer: boolean;
  readonly directoryRevoked: boolean;
  readonly diagnosticsExpanded: boolean;
  readonly activeTab: SwarmDashboardTab;
  readonly onOpenEvents: () => void;
  readonly onToggleDiagnostics: () => void;
  readonly onSelectTab: (tab: SwarmDashboardTab) => void;
}

/** The state of the run in numbers, and the tabs. */
export const SwarmDashboardHeader = memo(function SwarmDashboardHeader({
  controller,
  hostId,
  status,
  eventCount,
  doneTaskCount,
  taskCount,
  messageCount,
  memberCount,
  otherAgentCount,
  errorCount,
  warningCount,
  capacity,
  canResync,
  isLegacyServer,
  directoryRevoked,
  diagnosticsExpanded,
  activeTab,
  theme,
  styles,
  onOpenEvents,
  onToggleDiagnostics,
  onSelectTab,
}: SwarmDashboardHeaderProps) {
  const { t } = useTranslation(swarmMessages);
  const [statusPillStyle, statusTextStyle] =
    status === "active"
      ? [styles.pillAccent, styles.pillTextAccent]
      : status === "completed"
        ? [styles.pillSuccess, styles.pillTextSuccess]
        : [styles.pillWarning, styles.pillTextWarning];
  const tabItems: readonly {
    readonly id: SwarmDashboardTab;
    readonly label: string;
  }[] = [
    { id: "overview", label: t("dashboard.tabOverview") },
    {
      id: "board",
      label:
        messageCount > 0
          ? t("dashboard.tabBoardWithCount", { count: messageCount })
          : t("dashboard.tabMessagesBoard"),
    },
    {
      id: "members",
      label:
        memberCount > 0
          ? t("dashboard.tabMembersWithCount", { count: memberCount })
          : t("dashboard.tabMembers"),
    },
    { id: "graph", label: t("dashboard.tabGraph") },
  ];

  return (
    <View style={styles.headerCard}>
      <View style={styles.headerTop}>
        <View style={styles.titleGroup}>
          <Icon
            icon={TEAM_MANAGER_ICON}
            size={18}
            color={theme.colors.foreground}
          />
          <View>
            <Text style={styles.titleText}>{t("dashboard.title")}</Text>
            <Text style={styles.subtitleText}>
              {status
                ? t(getRunStatusLabelKey(status))
                : t("dashboard.subtitleNoRun")}
            </Text>
          </View>
        </View>

        <View style={styles.actionsRow}>
          {status ? (
            <Pressable
              accessibilityRole="button"
              onPress={onOpenEvents}
              style={styles.btn}
            >
              <Icon name="Activity" size={12} color={theme.colors.foreground} />
              <Text style={styles.btnText}>
                {t("dashboard.openEventsAction", { count: eventCount })}
              </Text>
            </Pressable>
          ) : null}

          {status ? (
            <Pressable
              accessibilityRole="button"
              onPress={onToggleDiagnostics}
              style={styles.btn}
            >
              <Text style={styles.btnText}>
                {diagnosticsExpanded
                  ? t("dashboard.diagnosticsToggleHide")
                  : t("dashboard.diagnosticsToggleShow")}
              </Text>
            </Pressable>
          ) : null}

          {canResync ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => void controller?.refreshFull()}
              style={[styles.btn, styles.btnPrimary]}
            >
              <Icon
                name="RefreshCw"
                size={12}
                color={theme.colors.accentForeground}
              />
              <Text style={styles.btnTextPrimary}>
                {t("dashboard.resyncAction")}
              </Text>
            </Pressable>
          ) : null}

          <RefreshButton
            controller={controller}
            label={t("dashboard.refreshAction")}
            theme={theme}
            styles={styles}
          />
        </View>
      </View>

      {diagnosticsExpanded ? (
        <RunPosition controller={controller} styles={styles} />
      ) : null}

      <View style={styles.metaRow}>
        {status ? (
          <View style={[styles.pill, statusPillStyle]}>
            <Text style={statusTextStyle}>
              {t(getRunStatusLabelKey(status))}
            </Text>
          </View>
        ) : null}

        <LiveBadge
          controller={controller}
          hostId={hostId}
          isLegacyServer={isLegacyServer}
          styles={styles}
        />

        {status && taskCount > 0 ? (
          <View style={[styles.pill, styles.pillMuted]}>
            <Text style={styles.pillTextMuted}>
              {t("dashboard.overviewMetricsProgress", {
                done: doneTaskCount,
                total: taskCount,
              })}
            </Text>
          </View>
        ) : null}

        {!directoryRevoked && (status || memberCount > 0) ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onSelectTab("members")}
            style={[styles.pill, styles.pillMuted]}
          >
            <Text style={styles.pillTextMuted}>
              {t("dashboard.overviewMetricsMembers", { count: memberCount })}
            </Text>
          </Pressable>
        ) : null}

        {!directoryRevoked && otherAgentCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onSelectTab("members")}
            style={[styles.pill, styles.pillAccent]}
          >
            <Text style={styles.pillTextAccent}>
              {t("dashboard.overviewMetricsOtherAgents", {
                count: otherAgentCount,
              })}
            </Text>
          </Pressable>
        ) : null}

        {capacity ? (
          <View style={[styles.pill, styles.pillMuted]}>
            <Text style={styles.pillTextMuted}>
              {capacity.capacityKnown && capacity.totalCap !== null
                ? t("dashboard.capacitySummary", {
                    running: capacity.totalRunning,
                    cap: capacity.totalCap,
                    reserved: capacity.totalReserved,
                    available: capacity.totalAvailableSlots,
                  })
                : t("dashboard.capacityUnknown", {
                    running: capacity.totalRunning,
                    available: capacity.totalAvailableSlots,
                  })}
            </Text>
          </View>
        ) : null}

        {errorCount > 0 || warningCount > 0 ? (
          <View
            style={[
              styles.pill,
              errorCount > 0 ? styles.pillDanger : styles.pillWarning,
            ]}
          >
            <Icon
              name="AlertTriangle"
              size={11}
              color={
                errorCount > 0
                  ? theme.colors.statusDanger
                  : theme.colors.statusWarning
              }
            />
            <Text
              style={
                errorCount > 0 ? styles.pillTextDanger : styles.pillTextWarning
              }
            >
              {t("dashboard.watchdogSummary", {
                errors: errorCount,
                warnings: warningCount,
              })}
            </Text>
          </View>
        ) : null}
      </View>

      {/* Four-Tab Underline Navigation */}
      <View accessibilityRole="tablist" style={styles.underlineTabBar}>
        {tabItems.map((item) => {
          const selected = activeTab === item.id;
          return (
            <Pressable
              key={`tab-${item.id}`}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => onSelectTab(item.id)}
              style={[
                styles.underlineTabBtn,
                selected ? styles.underlineTabBtnActive : null,
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.underlineTabText,
                  selected ? styles.underlineTabTextActive : null,
                ]}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
});

export interface SwarmDashboardNoticesProps extends ActivityPartProps {
  readonly directoryRevoked: boolean;
  readonly syncProblem: SwarmSyncProblem | null;
  readonly degradation: SwarmDashboardDegradationNotices;
}

/** Why the page may be out of date or incomplete. Renders nothing if it isn't. */
export const SwarmDashboardNotices = memo(function SwarmDashboardNotices({
  controller,
  directoryRevoked,
  syncProblem,
  degradation,
  theme,
  styles,
}: SwarmDashboardNoticesProps) {
  const { t } = useTranslation(swarmMessages);
  const renderDegradation = (text: string, testID?: string) => (
    <View style={styles.noticeBanner} testID={testID}>
      <Icon name="Info" size={13} color={theme.colors.foregroundMuted} />
      <Text style={styles.noticeBannerText}>{text}</Text>
    </View>
  );

  return (
    <>
      {directoryRevoked ? (
        <View
          style={styles.revokedBanner}
          testID="swarm-dashboard-revoked-banner"
        >
          <View style={styles.revokedBannerCopy}>
            <Icon
              name="ShieldAlert"
              size={16}
              color={theme.colors.statusDanger}
            />
            <View style={styles.revokedBannerTextWrap}>
              <Text style={styles.revokedBannerTitle}>
                {t("dashboard.revokedTitle")}
              </Text>
              <Text style={styles.revokedBannerBody}>
                {t("dashboard.revokedBody")}
              </Text>
              {syncProblem === "noResponse" ? (
                <Text style={styles.errorText}>
                  {t("dashboard.syncProblem.noResponse")}
                </Text>
              ) : null}
            </View>
          </View>
          <RefreshButton
            controller={controller}
            label={t("dashboard.refreshAction")}
            theme={theme}
            styles={styles}
          />
        </View>
      ) : null}

      {syncProblem && !directoryRevoked ? (
        <View
          testID="swarm-dashboard-sync-problem"
          accessibilityRole="alert"
          style={[styles.noticeBanner, styles.pillDanger]}
        >
          <Icon
            name="AlertCircle"
            size={13}
            color={theme.colors.statusDanger}
          />
          <Text
            style={[
              styles.noticeBannerText,
              { color: theme.colors.foreground },
            ]}
          >
            {t(`dashboard.syncProblem.${syncProblem}`)}
          </Text>
          <RefreshButton
            controller={controller}
            label={t("dashboard.retryAction")}
            theme={theme}
            styles={styles}
          />
        </View>
      ) : null}

      {degradation.showProjectionDegradedNotice
        ? renderDegradation(
            t("dashboard.legacyServerLimitedNotice"),
            "swarm-dashboard-projection-degraded-notice",
          )
        : null}
      {degradation.showDirectorySubscriptionDegradedNotice
        ? renderDegradation(
            t("dashboard.directoryDegradedNotice"),
            "swarm-dashboard-directory-degraded-notice",
          )
        : null}
      {degradation.showDirectoryIncompleteNotice
        ? renderDegradation(t("dashboard.directoryIncompleteNotice"))
        : null}
      {degradation.showProjectionTruncatedNotice
        ? renderDegradation(t("dashboard.projectionTruncatedNotice"))
        : null}
    </>
  );
});

interface DashboardProblemProps extends DashboardPartProps {
  readonly title: string;
  /** What to do about it. */
  readonly hint?: string;
  /** What went wrong, as the server or the connection put it. */
  readonly error?: string | null;
  readonly onRetry: () => void;
}

/** Takes the place of the whole page when there is nothing to show. */
export function DashboardProblem({
  title,
  hint,
  error,
  theme,
  styles,
  onRetry,
}: DashboardProblemProps) {
  const { t } = useTranslation(swarmMessages);
  return (
    <View style={styles.emptyCard}>
      {hint ? (
        <Icon
          name="ShieldAlert"
          size={22}
          color={theme.colors.statusWarning}
        />
      ) : null}
      <Text style={styles.emptyTitle}>{title}</Text>
      {hint ? <Text style={styles.emptyBody}>{hint}</Text> : null}
      {error ? <Text style={styles.errorText}>{error}</Text> : null}
      <Pressable
        accessibilityRole="button"
        onPress={onRetry}
        style={[styles.btn, styles.btnPrimary]}
      >
        <Icon
          name="RefreshCw"
          size={13}
          color={theme.colors.accentForeground}
        />
        <Text style={styles.btnTextPrimary}>{t("dashboard.retryAction")}</Text>
      </Pressable>
    </View>
  );
}
