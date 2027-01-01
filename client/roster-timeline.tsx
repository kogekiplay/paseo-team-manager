import {
  useRpc,
  useTranslation,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  getRosterCallDetailRpc,
  type AgentSyncStatus,
} from "../shared/contracts.ts";
import { TEAM_MANAGER_ICON } from "../shared/icon.ts";
import type {
  RosterCallSource,
  RosterSnapshot,
  RosterSnapshotMember,
  RosterTimelineItemData,
} from "../shared/roster-timeline.ts";
import {
  formatProviderModel,
  getMemberMaxConcurrency,
} from "../shared/settings.ts";
import { getToneTextColor } from "./accent-text.ts";
import { messages } from "./messages.ts";
import { resolveMonospaceFontFamily } from "./platform.ts";
import {
  getParallelBadgePalette,
  getPoolBadgePalette,
  getSwarmBadgePalette,
  getWorktreeBadgePalette,
  ModelPoolPillsList,
} from "./model-spec-pills.tsx";
import {
  deriveAgentQueueBadge,
  describeAgentQueueBadge,
  describeRosterCardHeaderState,
  formatLocalTimeHms,
  getAgentQueueBadgeTone,
  getAgentRuntimeStatusTone,
  getAgentStatusLabelKey,
  getAgentSyncStatusTone,
  getHeaderSummaryTone,
  getRosterMemberPoolSpecs,
  groupRosterMembers,
  isPendingSyncStatus,
  shouldAutoFetchRosterDetail,
  shouldRenderEmbeddedRosterText,
  toSafeIsoTimestamp,
} from "./roster-timeline-model.ts";
import {
  deriveRosterTimelineCapacityView,
  deriveSwarmRosterProgressPill,
  isLiveFallbackSwarmExpired,
  planSwarmCountdownSchedule,
  planSwarmExpiryRefreshRetry,
  resolveLiveFallbackSwarmExpiresAtMs,
  resolveSwarmTimerTickNowMs,
  subscribeSwarmVisibilityRefresh,
} from "./settings-layout-model.ts";
import { formatWorktreeShortPath } from "./team-state.ts";

type NullableError = string | null;

interface CachedRosterFetch {
  readonly source: RosterCallSource | null;
  readonly recordedAt: string | null;
  readonly snapshot: RosterSnapshot | null;
}

function getSyncBadgeLabelKey(
  syncStatus: AgentSyncStatus,
):
  | "rosterTimeline.syncInSyncBadge"
  | "rosterTimeline.syncUpdateInPlaceBadge"
  | "rosterTimeline.syncReplaceProviderBadge"
  | "rosterTimeline.syncUnresolvedBadge" {
  if (syncStatus === "in-sync") return "rosterTimeline.syncInSyncBadge";
  if (syncStatus === "update-in-place") {
    return "rosterTimeline.syncUpdateInPlaceBadge";
  }
  if (syncStatus === "replace-provider") {
    return "rosterTimeline.syncReplaceProviderBadge";
  }
  return "rosterTimeline.syncUnresolvedBadge";
}

export function TeamRosterTimelineCard({
  agentId,
  item,
  timestamp,
  theme,
  layout,
}: PluginTimelineItemProps<RosterTimelineItemData>) {
  const { t, locale } = useTranslation(messages);
  const fetchRosterDetail = useRpc(getRosterCallDetailRpc);
  const data = item.data;

  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [fetched, setFetched] = useState<CachedRosterFetch | null>(null);
  const [rpcError, setRpcError] = useState<NullableError>(null);
  const [clockNowMs, setClockNowMs] = useState(() => Date.now());
  const [expiryRetryState, setExpiryRetryState] = useState<{
    readonly key: string;
    readonly attempt: number;
    readonly exhausted: boolean;
  }>({ key: "", attempt: 0, exhausted: false });

  const mountedRef = useRef(true);
  const reqIdRef = useRef(0);
  const hasAutoRequestedRef = useRef(false);
  const expiryRefreshKeyRef = useRef<string | null>(null);
  const identityKeyRef = useRef(`${agentId}:${data.callId}`);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqIdRef.current += 1;
    };
  }, []);

  const identityKey = `${agentId}:${data.callId}`;
  useEffect(() => {
    if (identityKeyRef.current === identityKey) return;
    identityKeyRef.current = identityKey;
    reqIdRef.current += 1;
    hasAutoRequestedRef.current = false;
    expiryRefreshKeyRef.current = null;
    setExpanded(false);
    setLoading(false);
    setFetched(null);
    setRpcError(null);
    setExpiryRetryState({ key: "", attempt: 0, exhausted: false });
  }, [identityKey]);

  const timestampIso = useMemo(
    () => toSafeIsoTimestamp(timestamp),
    [timestamp],
  );
  const isCallFailed = data.status === "failed";
  const hasFallbackEmbeddedText = !isCallFailed && data.embeddedText !== null;

  const loadDetail = useCallback(async (): Promise<
    "fresh" | "stale" | "failed" | "aborted"
  > => {
    const reqId = reqIdRef.current + 1;
    reqIdRef.current = reqId;
    setLoading(true);
    setRpcError(null);
    try {
      const result = await fetchRosterDetail({
        agentId,
        callId: data.callId || undefined,
        timestamp: timestampIso,
      });
      if (!mountedRef.current || reqIdRef.current !== reqId) return "aborted";
      if (result.snapshot) {
        const commitNowMs = Date.now();
        // Advance render clock in the exact same state update batch as snapshot publication
        // so responses arriving past swarmExpiresAt hide stale capacity & swarmProgress on frame 0.
        setClockNowMs((prev) => Math.max(prev, commitNowMs));
        setFetched({
          source: result.source,
          recordedAt: result.recordedAt,
          snapshot: result.snapshot,
        });
        setRpcError(hasFallbackEmbeddedText ? null : (result.error ?? null));
        const stillExpired =
          result.source === "live-fallback" &&
          isLiveFallbackSwarmExpired(
            result.source,
            result.snapshot.swarmExpiresAt,
            commitNowMs,
          );
        return stillExpired ? "stale" : "fresh";
      }
      if (!hasFallbackEmbeddedText) {
        setRpcError(result.error ?? t("rosterTimeline.emptyDetail"));
      }
      return "failed";
    } catch (err) {
      if (!mountedRef.current || reqIdRef.current !== reqId) return "aborted";
      if (!hasFallbackEmbeddedText) {
        setRpcError(err instanceof Error ? err.message : String(err));
      }
      return "failed";
    } finally {
      if (mountedRef.current && reqIdRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [
    fetchRosterDetail,
    agentId,
    data.callId,
    timestampIso,
    hasFallbackEmbeddedText,
    t,
  ]);

  const autoFetchEligible = shouldAutoFetchRosterDetail(data);

  useEffect(() => {
    if (!expanded || !autoFetchEligible || hasAutoRequestedRef.current) return;
    hasAutoRequestedRef.current = true;
    void loadDetail();
  }, [expanded, autoFetchEligible, loadDetail]);

  const activeSnapshot =
    (isCallFailed ? null : data.embeddedSnapshot) ?? fetched?.snapshot ?? null;
  const activeSource: RosterCallSource | null =
    !isCallFailed && data.embeddedSnapshot
      ? "embedded"
      : fetched?.snapshot
        ? (fetched.source ?? "live-fallback")
        : hasFallbackEmbeddedText
          ? "embedded"
          : null;
  const effectiveError = hasFallbackEmbeddedText
    ? null
    : (rpcError ?? data.errorText ?? null);

  const capacityView = useMemo(
    () =>
      deriveRosterTimelineCapacityView({
        source: activeSource,
        snapshot: activeSnapshot,
        nowMs: clockNowMs,
      }),
    [activeSource, activeSnapshot, clockNowMs],
  );

  const swarmProgressPill = useMemo(
    () =>
      deriveSwarmRosterProgressPill(
        capacityView.isLiveSwarmExpired
          ? null
          : capacityView.effectiveSwarmProgress,
      ),
    [capacityView.isLiveSwarmExpired, capacityView.effectiveSwarmProgress],
  );

  const liveFallbackExpiresAtMs = useMemo(
    () =>
      resolveLiveFallbackSwarmExpiresAtMs({
        source: activeSource,
        snapshot: activeSnapshot,
      }),
    [
      activeSource,
      activeSnapshot?.swarmCapacity,
      activeSnapshot?.swarmProgress,
      activeSnapshot?.swarmExpiresAt,
    ],
  );

  useEffect(() => {
    if (
      !expanded ||
      liveFallbackExpiresAtMs === null ||
      capacityView.isLiveSwarmExpired
    ) {
      return;
    }
    const plan = planSwarmCountdownSchedule({
      active: true,
      expiresAt: liveFallbackExpiresAtMs,
      isVisible: expanded,
      nowMs: Date.now(),
    });
    if (plan.action === "refresh_now") {
      setClockNowMs((prev) => Math.max(prev, Date.now()));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (plan.action === "schedule" && plan.delayMs !== null) {
      timer = setTimeout(() => {
        if (!mountedRef.current) return;
        const tickedNowMs = resolveSwarmTimerTickNowMs({
          actualNowMs: Date.now(),
          expiresAt: liveFallbackExpiresAtMs,
          isFinalDeadlineTick: plan.isFinalDeadlineTick,
        });
        setClockNowMs((prev) => Math.max(prev, tickedNowMs));
      }, plan.delayMs);
    }
    const unsubscribeVisibility = subscribeSwarmVisibilityRefresh(() => {
      if (!mountedRef.current) return;
      setClockNowMs((prev) => Math.max(prev, Date.now()));
    });
    return () => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      unsubscribeVisibility();
    };
  }, [
    expanded,
    liveFallbackExpiresAtMs,
    capacityView.isLiveSwarmExpired,
    clockNowMs,
  ]);

  const isStaleLiveSwarmAfterExpiry =
    expanded &&
    capacityView.isLiveSwarmExpired &&
    activeSource === "live-fallback" &&
    Boolean(activeSnapshot?.swarmExpiresAt);

  useEffect(() => {
    if (!isStaleLiveSwarmAfterExpiry || !activeSnapshot?.swarmExpiresAt) {
      expiryRefreshKeyRef.current = null;
      if (
        expiryRetryState.key !== "" ||
        expiryRetryState.attempt > 0 ||
        expiryRetryState.exhausted
      ) {
        setExpiryRetryState({ key: "", attempt: 0, exhausted: false });
      }
      return;
    }

    const refreshKey = `${agentId}:${data.callId}:${activeSnapshot.swarmExpiresAt}`;
    let cancelled = false;

    if (expiryRefreshKeyRef.current !== refreshKey) {
      expiryRefreshKeyRef.current = refreshKey;
      let initialSettled = false;
      void loadDetail().then((outcome) => {
        initialSettled = true;
        if (
          cancelled ||
          !mountedRef.current ||
          identityKeyRef.current !== identityKey
        ) {
          return;
        }
        if (outcome === "fresh") {
          return;
        }
        setExpiryRetryState({
          key: refreshKey,
          attempt: 1,
          exhausted: false,
        });
      });
      return () => {
        cancelled = true;
        if (!initialSettled && expiryRefreshKeyRef.current === refreshKey) {
          expiryRefreshKeyRef.current = null;
        }
      };
    }

    if (
      expiryRetryState.key !== refreshKey ||
      expiryRetryState.attempt <= 0 ||
      expiryRetryState.exhausted
    ) {
      return;
    }

    const plan = planSwarmExpiryRefreshRetry({
      isStaleAfterExpiry: true,
      isVisible: expanded,
      attemptCount: expiryRetryState.attempt - 1,
    });
    if (plan.action === "exhausted") {
      setExpiryRetryState({
        key: refreshKey,
        attempt: expiryRetryState.attempt,
        exhausted: true,
      });
      return;
    }
    if (plan.action !== "schedule" || plan.delayMs === null) {
      return;
    }

    const scheduledAttempt = expiryRetryState.attempt;
    const timer = setTimeout(() => {
      if (
        cancelled ||
        !mountedRef.current ||
        identityKeyRef.current !== identityKey
      ) {
        return;
      }
      void loadDetail().then((outcome) => {
        if (
          cancelled ||
          !mountedRef.current ||
          identityKeyRef.current !== identityKey
        ) {
          return;
        }
        if (outcome === "fresh") {
          return;
        }
        setExpiryRetryState((prev) =>
          prev.key === refreshKey && prev.attempt === scheduledAttempt
            ? {
                key: refreshKey,
                attempt: scheduledAttempt + 1,
                exhausted: false,
              }
            : prev,
        );
      });
    }, plan.delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    agentId,
    data.callId,
    identityKey,
    expanded,
    isStaleLiveSwarmAfterExpiry,
    activeSnapshot?.swarmExpiresAt,
    expiryRetryState.key,
    expiryRetryState.attempt,
    expiryRetryState.exhausted,
    loadDetail,
  ]);

  const headerState = useMemo(
    () =>
      describeRosterCardHeaderState({
        status: data.status,
        snapshot: activeSnapshot,
        hasEmbeddedText: hasFallbackEmbeddedText,
        hasError: effectiveError !== null,
      }),
    [data.status, activeSnapshot, hasFallbackEmbeddedText, effectiveError],
  );

  const headerSummaryText = useMemo(() => {
    if (headerState.kind === "snapshot") {
      if (headerState.pendingSyncCount > 0) {
        if (headerState.runningAgentCount > 0) {
          return t("rosterTimeline.snapshotSummaryRunningWithDrift", {
            preset: headerState.presetName,
            enabled: headerState.enabledCount,
            agents: headerState.liveAgentCount,
            running: headerState.runningAgentCount,
            pending: headerState.pendingSyncCount,
          });
        }
        return t("rosterTimeline.snapshotSummaryWithDrift", {
          preset: headerState.presetName,
          enabled: headerState.enabledCount,
          agents: headerState.liveAgentCount,
          pending: headerState.pendingSyncCount,
        });
      }
      if (headerState.runningAgentCount > 0) {
        return t("rosterTimeline.snapshotSummaryRunning", {
          preset: headerState.presetName,
          enabled: headerState.enabledCount,
          agents: headerState.liveAgentCount,
          running: headerState.runningAgentCount,
        });
      }
      return t("rosterTimeline.snapshotSummary", {
        preset: headerState.presetName,
        enabled: headerState.enabledCount,
        agents: headerState.liveAgentCount,
      });
    }
    if (headerState.kind === "running") {
      return t("rosterTimeline.runningSummary");
    }
    if (headerState.kind === "failed") {
      return t("rosterTimeline.failedSummary");
    }
    if (headerState.kind === "canceled") {
      return t("rosterTimeline.canceledSummary");
    }
    if (headerState.kind === "text") {
      return t("rosterTimeline.textOutputHint");
    }
    return t("rosterTimeline.viewRosterHint");
  }, [headerState, t]);

  const headerSummaryColor = getToneTextColor(
    theme.colors,
    theme.colors[getHeaderSummaryTone(headerState)],
    [theme.colors.surface1],
  );
  const headerIconColor =
    headerState.kind === "failed"
      ? theme.colors.statusDanger
      : headerState.kind === "running"
        ? theme.colors.accent
        : theme.colors.foreground;

  const groupedMembers = useMemo(
    () => (activeSnapshot ? groupRosterMembers(activeSnapshot.members) : null),
    [activeSnapshot],
  );

  const formattedRecordedTime = useMemo(
    () => formatLocalTimeHms(fetched?.recordedAt ?? null),
    [fetched?.recordedAt],
  );

  const isWaiting =
    loading || (data.status === "running" && !activeSnapshot && !data.embeddedText);

  const monospaceFontFamily = resolveMonospaceFontFamily(
    layout.platform,
    Platform?.OS,
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        card: {
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          overflow: "hidden",
        },
        headerPressable: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: layout.compact ? 10 : 12,
          paddingVertical: layout.compact ? 8 : 9,
          gap: 8,
        },
        headerPressed: {
          backgroundColor: theme.colors.surface2,
        },
        headerLeft: {
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          flex: 1,
          minWidth: 0,
        },
        headerTitle: {
          color: theme.colors.foreground,
          fontSize: layout.compact ? 12.5 : 13,
          fontWeight: "600",
          flexShrink: 0,
        },
        headerSummary: {
          fontSize: layout.compact ? 12 : 12.5,
          flexShrink: 1,
          minWidth: 0,
        },
        headerRight: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexShrink: 0,
        },
        runningDot: {
          width: 7,
          height: 7,
          borderRadius: 999,
          backgroundColor: theme.colors.accent,
        },
        bodyWrapper: {
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        },
        bodyScroll: {
          maxHeight: layout.compact ? 320 : 380,
        },
        bodyContent: {
          padding: layout.compact ? 10 : 12,
          gap: 10,
        },
        metaHeader: {
          gap: 6,
        },
        metaTopRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        },
        metaTitleRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          flex: 1,
          minWidth: 0,
        },
        presetTitle: {
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "600",
        },
        presetIdText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        sourceRow: {
          flexDirection: layout.compact ? "column" : "row",
          alignItems: layout.compact ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 6,
        },
        sourceLabelRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          flex: layout.compact ? undefined : 1,
          width: layout.compact ? "100%" : undefined,
          minWidth: 0,
        },
        sourceText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          flexShrink: 1,
        },
        sourceWarningText: {
          color: theme.colors.statusWarning,
          fontSize: 11.5,
          flexShrink: 1,
        },
        section: {
          gap: 6,
        },
        sectionTitle: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: "600",
        },
        listGap: {
          gap: 6,
        },
        itemCard: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: layout.compact ? 8 : 10,
          paddingVertical: layout.compact ? 7 : 8,
          gap: 4,
        },
        itemRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        },
        itemName: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "600",
        },
        itemMeta: {
          color: theme.colors.foreground,
          fontSize: 12,
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        warningText: {
          color: theme.colors.statusWarning,
          fontSize: 11.5,
        },
        dangerText: {
          color: theme.colors.statusDanger,
          fontSize: 12,
        },
        pill: {
          borderRadius: 999,
          borderWidth: 1,
          paddingHorizontal: 7,
          paddingVertical: 1.5,
          backgroundColor: theme.colors.surface1,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        },
        pillText: {
          fontSize: 11,
          fontWeight: "600",
        },
        statusDot: {
          width: 7,
          height: 7,
          borderRadius: 999,
        },
        actionBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          paddingHorizontal: 9,
          paddingVertical: 4,
          alignSelf: "flex-start",
        },
        actionBtnDisabled: {
          opacity: 0.45,
        },
        actionBtnText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          fontWeight: "500",
        },
        errorBox: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.statusDanger,
          borderWidth: 1,
          borderRadius: 8,
          padding: 10,
          gap: 6,
        },
        errorHeader: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        errorTitle: {
          color: theme.colors.statusDanger,
          fontSize: 12.5,
          fontWeight: "600",
        },
        loadingRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          paddingVertical: 4,
        },
        rawBox: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          padding: 10,
        },
        rawText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          lineHeight: 17,
          fontFamily: monospaceFontFamily,
        },
      }),
    [theme, layout.compact, monospaceFontFamily],
  );

  const poolBadgePalette = useMemo(
    () => getPoolBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const parallelBadgePalette = useMemo(
    () =>
      getParallelBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const worktreeBadgePalette = useMemo(
    () =>
      getWorktreeBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const swarmBadgePalette = useMemo(
    () => getSwarmBadgePalette(theme.colors.surface0, theme.colors.foreground),
    [theme.colors.surface0, theme.colors.foreground],
  );

  const renderPill = (
    label: string,
    color: string,
    backgroundColor?: string,
    borderColor?: string,
  ) => (
    <View
      style={[
        styles.pill,
        {
          borderColor: borderColor ?? color,
          ...(backgroundColor ? { backgroundColor } : null),
        },
      ]}
    >
      <Text
        style={[
          styles.pillText,
          {
            color: getToneTextColor(theme.colors, color, [
              backgroundColor ?? theme.colors.surface1,
            ]),
          },
        ]}
      >
        {label}
      </Text>
    </View>
  );

  const renderMemberCard = (member: RosterSnapshotMember, isOptional: boolean) => {
    const poolSpecs = getRosterMemberPoolSpecs(member);
    const isFallback =
      member.status === "fallback-host" || member.status === "fallback-caller";
    const maxConcurrency = getMemberMaxConcurrency({
      maxConcurrency:
        capacityView.isLiveSwarmExpired &&
        member.baseMaxConcurrency !== undefined
          ? member.baseMaxConcurrency
          : member.maxConcurrency,
    });
    const runningCount = member.runningCount ?? 0;
    const idleCount = member.idleCount ?? 0;
    const showSlotSummary =
      capacityView.isCapacityUnknown ||
      maxConcurrency >= 2 ||
      runningCount > 0 ||
      idleCount > 0;
    const isSlotFull =
      !capacityView.isCapacityUnknown &&
      (runningCount >= maxConcurrency ||
        (!capacityView.isLiveSwarmExpired && member.availableSlots === 0) ||
        capacityView.isTotalPoolFull);
    const slotColor = capacityView.isCapacityUnknown
      ? theme.colors.foregroundMuted
      : isSlotFull
        ? theme.colors.statusWarning
        : runningCount > 0
          ? theme.colors.accent
          : theme.colors.foregroundMuted;

    return (
      <View key={member.roleId} style={styles.itemCard}>
        <View style={styles.itemRow}>
          <Text style={styles.itemName}>{member.name}</Text>
          {renderPill(
            member.roleId,
            isOptional ? theme.colors.foregroundMuted : theme.colors.statusSuccess,
          )}
          {member.overriddenInSession
            ? renderPill(
                t("rosterTimeline.sessionOverrideBadge"),
                theme.colors.accent,
              )
            : null}
          {member.swarmProviderOverridden
            ? renderPill(
                t("rosterTimeline.swarmProviderOverriddenBadge", {
                  provider: member.provider,
                }),
                swarmBadgePalette.text,
                swarmBadgePalette.bg,
                swarmBadgePalette.border,
              )
            : null}
          {poolSpecs.length > 1
            ? renderPill(
                t("rosterTimeline.poolCountBadge", { count: poolSpecs.length }),
                poolBadgePalette.text,
                poolBadgePalette.bg,
                poolBadgePalette.border,
              )
            : null}
          {maxConcurrency >= 2
            ? renderPill(
                t("rosterTimeline.parallelBadge", { count: maxConcurrency }),
                parallelBadgePalette.text,
                parallelBadgePalette.bg,
                parallelBadgePalette.border,
              )
            : null}
          {showSlotSummary
            ? renderPill(
                capacityView.isCapacityUnknown
                  ? t("rosterTimeline.slotSummaryUnknownBadge", {
                      max: maxConcurrency,
                    })
                  : t("rosterTimeline.slotSummaryBadge", {
                      running: runningCount,
                      max: maxConcurrency,
                      idle: idleCount,
                    }),
                slotColor,
              )
            : null}
          {member.status === "auto-matched"
            ? renderPill(t("rosterTimeline.autoBadge"), theme.colors.accent)
            : isFallback
              ? renderPill(
                  t("rosterTimeline.fallbackBadge"),
                  theme.colors.statusWarning,
                )
              : member.status === "unresolved"
                ? renderPill(
                    t("rosterTimeline.unresolvedBadge"),
                    theme.colors.statusDanger,
                  )
                : null}
        </View>

        {poolSpecs.length > 0 ? (
          <ModelPoolPillsList
            specs={poolSpecs}
            theme={theme}
            compact={layout.compact}
            locale={locale}
            primaryLabel={t("settings.members.primaryRankLabel")}
            candidateLabel={(index) =>
              t("settings.members.candidateRankLabel", { index })
            }
            muted={isOptional}
          />
        ) : (
          <Text style={isOptional ? styles.mutedText : styles.itemMeta}>
            {t("panel.autoUnresolvedHint")}
          </Text>
        )}

        {member.fallbackReason ? (
          <Text style={styles.warningText}>{member.fallbackReason}</Text>
        ) : null}
      </View>
    );
  };

  const renderRefreshButton = (label: string) => (
    <Pressable
      accessibilityRole="button"
      disabled={loading}
      onPress={() => void loadDetail()}
      style={[styles.actionBtn, loading ? styles.actionBtnDisabled : null]}
    >
      <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
      <Text style={styles.actionBtnText}>{label}</Text>
    </Pressable>
  );

  return (
    <View style={styles.card}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((prev) => !prev)}
        style={({ pressed }) => [
          styles.headerPressable,
          pressed ? styles.headerPressed : null,
        ]}
      >
        <View style={styles.headerLeft}>
          <Icon icon={TEAM_MANAGER_ICON} size={15} color={headerIconColor} />
          <Text style={styles.headerTitle} numberOfLines={1}>
            {t("rosterTimeline.title")}
          </Text>
          <Text
            style={[styles.headerSummary, { color: headerSummaryColor }]}
            numberOfLines={1}
          >
            {headerSummaryText}
          </Text>
        </View>
        <View style={styles.headerRight}>
          {data.status === "running" ? <View style={styles.runningDot} /> : null}
          <Icon
            name={expanded ? "ChevronDown" : "ChevronRight"}
            size={15}
            color={theme.colors.foregroundMuted}
          />
        </View>
      </Pressable>

      {expanded ? (
        <View style={styles.bodyWrapper}>
          <ScrollView
            style={styles.bodyScroll}
            contentContainerStyle={styles.bodyContent}
            nestedScrollEnabled
          >
            {isCallFailed || effectiveError ? (
              <View style={styles.errorBox}>
                <View style={styles.errorHeader}>
                  <Icon
                    name="AlertCircle"
                    size={14}
                    color={theme.colors.statusDanger}
                  />
                  <Text style={styles.errorTitle}>
                    {isCallFailed
                      ? t("rosterTimeline.failedSummary")
                      : t("rosterTimeline.errorTitle")}
                  </Text>
                </View>
                <Text style={styles.dangerText}>
                  {effectiveError ?? t("rosterTimeline.failedDetailFallback")}
                </Text>
                {renderRefreshButton(
                  isCallFailed
                    ? t("rosterTimeline.viewCurrentRosterAction")
                    : t("rosterTimeline.retryAction"),
                )}
              </View>
            ) : null}

            {isWaiting ? (
              <View style={styles.loadingRow}>
                <Icon name="Loader" size={14} color={theme.colors.accent} />
                <Text style={styles.mutedText}>
                  {data.status === "running"
                    ? t("rosterTimeline.runningDetail")
                    : t("rosterTimeline.loadingDetail")}
                </Text>
              </View>
            ) : null}

            {activeSnapshot && groupedMembers ? (
              <>
                <View style={styles.metaHeader}>
                  <View style={styles.metaTopRow}>
                    <View style={styles.metaTitleRow}>
                      <Text style={styles.presetTitle}>
                        {activeSnapshot.presetName || activeSnapshot.presetId}
                      </Text>
                      <Text style={styles.presetIdText}>
                        ({activeSnapshot.presetId})
                      </Text>
                    </View>
                    {renderPill(
                      activeSnapshot.enabled
                        ? t("rosterTimeline.statusEnabled")
                        : t("rosterTimeline.statusDisabled"),
                      activeSnapshot.enabled
                        ? theme.colors.statusSuccess
                        : theme.colors.foregroundMuted,
                    )}
                  </View>

                  {activeSource ? (
                    <View style={styles.sourceRow}>
                      <View style={styles.sourceLabelRow}>
                        <Icon
                          name={
                            activeSource === "live-fallback"
                              ? "Info"
                              : activeSource === "recorded"
                                ? "History"
                                : "CheckCircle2"
                          }
                          size={12}
                          color={
                            activeSource === "live-fallback"
                              ? theme.colors.statusWarning
                              : theme.colors.foregroundMuted
                          }
                        />
                        <Text
                          style={
                            activeSource === "live-fallback"
                              ? styles.sourceWarningText
                              : styles.sourceText
                          }
                        >
                          {activeSource === "embedded"
                            ? t("rosterTimeline.sourceEmbedded")
                            : activeSource === "recorded"
                              ? formattedRecordedTime
                                ? t("rosterTimeline.sourceRecordedAt", {
                                    time: formattedRecordedTime,
                                  })
                                : t("rosterTimeline.sourceRecorded")
                              : t("rosterTimeline.sourceLiveFallback")}
                        </Text>
                      </View>
                      {activeSource === "live-fallback"
                        ? renderRefreshButton(t("rosterTimeline.refreshAction"))
                        : null}
                    </View>
                  ) : null}

                  {activeSnapshot.excludedByDirectory ? (
                    <Text style={styles.warningText}>
                      {t("panel.excludedByLabel", {
                        rule: activeSnapshot.excludedByDirectory,
                      })}
                    </Text>
                  ) : null}

                  {capacityView.effectiveSwarmCapacity || swarmProgressPill ? (
                    <View style={styles.itemRow}>
                      {capacityView.effectiveSwarmCapacity
                        ? !capacityView.isCapacityUnknown &&
                          capacityView.effectiveSwarmCapacity.capacityKnown
                          ? renderPill(
                              t("rosterTimeline.swarmTotalCapacityBadge", {
                                running:
                                  capacityView.effectiveSwarmCapacity
                                    .totalRunning,
                                cap: capacityView.effectiveSwarmCapacity
                                  .totalCap,
                                available:
                                  capacityView.effectiveSwarmCapacity
                                    .totalAvailableSlots,
                              }),
                              capacityView.effectiveSwarmCapacity
                                .totalAvailableSlots === 0
                                ? theme.colors.statusWarning
                                : swarmBadgePalette.text,
                              capacityView.effectiveSwarmCapacity
                                .totalAvailableSlots === 0
                                ? undefined
                                : swarmBadgePalette.bg,
                              capacityView.effectiveSwarmCapacity
                                .totalAvailableSlots === 0
                                ? theme.colors.statusWarning
                                : swarmBadgePalette.border,
                            )
                          : renderPill(
                              t(
                                "rosterTimeline.swarmTotalCapacityUnknownBadge",
                                {
                                  cap: capacityView.effectiveSwarmCapacity
                                    .totalCap,
                                },
                              ),
                              theme.colors.statusWarning,
                            )
                        : null}

                      {swarmProgressPill ? (
                        <View
                          style={[
                            styles.pill,
                            {
                              borderColor:
                                swarmProgressPill.severity === "error"
                                  ? theme.colors.statusDanger
                                  : swarmProgressPill.severity === "warn" ||
                                      swarmProgressPill.blocked > 0 ||
                                      swarmProgressPill.isDraining
                                    ? theme.colors.statusWarning
                                    : swarmBadgePalette.border,
                              backgroundColor:
                                swarmProgressPill.severity === "none" &&
                                swarmProgressPill.blocked === 0 &&
                                !swarmProgressPill.isDraining
                                  ? swarmBadgePalette.bg
                                  : theme.colors.surface1,
                            },
                          ]}
                        >
                          {swarmProgressPill.severity !== "none" ||
                          swarmProgressPill.blocked > 0 ||
                          swarmProgressPill.isDraining ? (
                            <View
                              style={[
                                styles.statusDot,
                                {
                                  backgroundColor:
                                    swarmProgressPill.severity === "error"
                                      ? theme.colors.statusDanger
                                      : theme.colors.statusWarning,
                                },
                              ]}
                            />
                          ) : null}
                          <Text
                            style={[
                              styles.pillText,
                              {
                                color:
                                  swarmProgressPill.severity === "error"
                                    ? theme.colors.statusDanger
                                    : swarmProgressPill.severity === "warn" ||
                                        swarmProgressPill.blocked > 0 ||
                                        swarmProgressPill.isDraining
                                      ? theme.colors.statusWarning
                                      : swarmBadgePalette.text,
                              },
                            ]}
                          >
                            {(swarmProgressPill.alertCount > 0
                              ? t(
                                  "rosterTimeline.swarmProgressWithAlertsBadge",
                                  {
                                    done: swarmProgressPill.done,
                                    total: swarmProgressPill.total,
                                    inProgress: swarmProgressPill.inProgress,
                                    reserved: swarmProgressPill.reserved,
                                    alerts: swarmProgressPill.alertCount,
                                  },
                                )
                              : t("rosterTimeline.swarmProgressBadge", {
                                  done: swarmProgressPill.done,
                                  total: swarmProgressPill.total,
                                  inProgress: swarmProgressPill.inProgress,
                                  reserved: swarmProgressPill.reserved,
                                })) +
                              (swarmProgressPill.isDraining
                                ? ` · ${t("rosterTimeline.swarmProgressDrainingSuffix")}`
                                : "") +
                              (swarmProgressPill.blocked > 0
                                ? ` · ${t("rosterTimeline.swarmProgressBlockedSuffix", { blocked: swarmProgressPill.blocked })}`
                                : "")}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </View>

                <View style={styles.section}>
                  <Text style={styles.sectionTitle}>
                    {t("rosterTimeline.activeMembersTitle", {
                      count: groupedMembers.enabled.length,
                    })}
                  </Text>
                  {groupedMembers.enabled.length === 0 ? (
                    <Text style={styles.mutedText}>
                      {t("rosterTimeline.noMembers")}
                    </Text>
                  ) : (
                    <View style={styles.listGap}>
                      {groupedMembers.enabled.map((member) =>
                        renderMemberCard(member, false),
                      )}
                    </View>
                  )}
                </View>

                {groupedMembers.optional.length > 0 ? (
                  <View style={styles.section}>
                    <Text style={styles.sectionTitle}>
                      {t("rosterTimeline.optionalMembersTitle", {
                        count: groupedMembers.optional.length,
                      })}
                    </Text>
                    <View style={styles.listGap}>
                      {groupedMembers.optional.map((member) =>
                        renderMemberCard(member, true),
                      )}
                    </View>
                  </View>
                ) : null}

                <View style={styles.section}>
                  <Text style={styles.sectionTitle}>
                    {t("rosterTimeline.agentsTitle", {
                      count: activeSnapshot.agents.length,
                    })}
                  </Text>
                  {activeSnapshot.agentListError !== null ? (
                    <Text style={styles.warningText}>
                      {activeSnapshot.agentListError.trim().length > 0
                        ? activeSnapshot.agentListError
                        : t("rosterTimeline.errorTitle")}
                    </Text>
                  ) : null}
                  {activeSnapshot.agents.length === 0 ? (
                    activeSnapshot.agentListError === null ? (
                      <Text style={styles.mutedText}>
                        {t("rosterTimeline.noAgents")}
                      </Text>
                    ) : null
                  ) : (
                    <View style={styles.listGap}>
                      {activeSnapshot.agents.map((agent) => {
                        const runtimeColor =
                          theme.colors[getAgentRuntimeStatusTone(agent.status)];
                        const syncColor = agent.syncStatus
                          ? theme.colors[getAgentSyncStatusTone(agent.syncStatus)]
                          : theme.colors.foregroundMuted;
                        const providerLabel = formatProviderModel(
                          agent.provider,
                          agent.model ?? "",
                        );
                        const showSyncDetail =
                          isPendingSyncStatus(agent.syncStatus) &&
                          Boolean(agent.targetProviderModel || agent.syncReason);
                        const isExternalWorktree =
                          agent.isExternalWorktree === true;
                        const worktreePath = isExternalWorktree
                          ? formatWorktreeShortPath(
                              agent.cwd,
                              agent.agentWorkspaceId,
                            )
                          : null;
                        const queueBadge = deriveAgentQueueBadge(
                          agent.messageQueue,
                        );
                        const queueDesc = queueBadge
                          ? describeAgentQueueBadge(queueBadge)
                          : null;
                        const queueLabelText = queueDesc
                          ? "params" in queueDesc.label
                            ? t(queueDesc.label.key, queueDesc.label.params)
                            : t(queueDesc.label.key)
                          : null;
                        const queueDetailText =
                          queueDesc && queueDesc.detailParts.length > 0
                            ? queueDesc.detailParts
                                .map((part) =>
                                  "params" in part
                                    ? t(part.key, part.params)
                                    : t(part.key),
                                )
                                .join(" · ")
                            : null;

                        return (
                          <View key={agent.agentId} style={styles.itemCard}>
                            <View style={styles.itemRow}>
                              <View
                                style={[
                                  styles.statusDot,
                                  { backgroundColor: runtimeColor },
                                ]}
                              />
                              {renderPill(
                                agent.roleId,
                                theme.colors.statusSuccess,
                              )}
                              <Text style={styles.itemName}>
                                {agent.title || agent.agentId}
                              </Text>
                              {isExternalWorktree
                                ? renderPill(
                                    t("rosterTimeline.worktreeBadge"),
                                    worktreeBadgePalette.text,
                                    worktreeBadgePalette.bg,
                                    worktreeBadgePalette.border,
                                  )
                                : null}
                              {agent.syncStatus
                                ? renderPill(
                                    t(getSyncBadgeLabelKey(agent.syncStatus)),
                                    syncColor,
                                  )
                                : null}
                              {queueBadge && queueLabelText
                                ? renderPill(
                                    queueLabelText,
                                    theme.colors[
                                      getAgentQueueBadgeTone(queueBadge.tone)
                                    ],
                                    undefined,
                                    queueBadge.tone === "warning"
                                      ? theme.colors.statusWarning
                                      : theme.colors.border,
                                  )
                                : null}
                            </View>
                            <Text style={styles.mutedText}>
                              {t(getAgentStatusLabelKey(agent.status))} ·{" "}
                              {providerLabel}
                            </Text>
                            {queueBadge && queueDetailText ? (
                              <Text
                                style={
                                  queueBadge.tone === "warning"
                                    ? styles.warningText
                                    : styles.mutedText
                                }
                              >
                                {queueDetailText}
                              </Text>
                            ) : null}
                            {worktreePath ? (
                              <Text
                                style={[
                                  styles.mutedText,
                                  { color: worktreeBadgePalette.text },
                                ]}
                                numberOfLines={1}
                                ellipsizeMode="middle"
                              >
                                {t("rosterTimeline.worktreePathLabel", {
                                  path: worktreePath,
                                })}
                              </Text>
                            ) : null}
                            {showSyncDetail ? (
                              <Text style={[styles.warningText, { color: syncColor }]}>
                                {agent.targetProviderModel
                                  ? t("rosterTimeline.syncTargetHint", {
                                      target: agent.targetProviderModel,
                                    })
                                  : ""}
                                {agent.targetProviderModel && agent.syncReason
                                  ? ` · ${agent.syncReason}`
                                  : (agent.syncReason ?? "")}
                              </Text>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  )}
                </View>
              </>
            ) : shouldRenderEmbeddedRosterText({
                status: data.status,
                isWaiting,
                hasActiveSnapshot: Boolean(activeSnapshot && groupedMembers),
                embeddedText: data.embeddedText,
              }) && data.embeddedText !== null ? (
              <View style={styles.section}>
                <View style={styles.sourceRow}>
                  <View style={styles.sourceLabelRow}>
                    <Icon
                      name="CheckCircle2"
                      size={12}
                      color={theme.colors.foregroundMuted}
                    />
                    <Text style={styles.sourceText}>
                      {t("rosterTimeline.sourceEmbedded")}
                    </Text>
                  </View>
                  {renderRefreshButton(t("rosterTimeline.refreshAction"))}
                </View>
                <View style={styles.rawBox}>
                  <Text selectable style={styles.rawText}>
                    {data.embeddedText}
                  </Text>
                </View>
              </View>
            ) : !isWaiting && !effectiveError && !isCallFailed ? (
              <View style={styles.section}>
                <Text style={styles.mutedText}>
                  {data.status === "canceled"
                    ? t("rosterTimeline.canceledDetail")
                    : t("rosterTimeline.emptyDetail")}
                </Text>
                {data.status !== "canceled"
                  ? renderRefreshButton(t("rosterTimeline.refreshAction"))
                  : null}
              </View>
            ) : null}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}
