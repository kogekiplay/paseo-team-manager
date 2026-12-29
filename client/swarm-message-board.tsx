import {
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import type {
  SwarmDashboardMessageRoute,
  SwarmEvent,
  SwarmPoolProjection,
  SwarmRoleKind,
  WorkspaceSwarmMessageSummary,
  WorkspaceSwarmTaskSummary,
} from "../shared/contracts.ts";
import {
  BOARD_MESSAGE_FILTER_KINDS,
  BOARD_MESSAGE_SCOPE_FILTERS,
  buildBoardMessageIndex,
  buildBoardMessagePresentation,
  buildBoardTaskCounts,
  DEFAULT_BOARD_MESSAGE_FILTER,
  filterBoardMessages,
  listBoardCollaborators,
  normalizeBoardSearchText,
  resolveBoardJump,
  resolveBoardParticipantDisplay,
  SWARM_BOARD_SEARCH_MAX_LENGTH,
  tokenizeBoardReferences,
  type BoardAgentDisplayMap,
  type BoardJumpTarget,
  type BoardMessageFilter,
  type BoardMessageKindFilter,
  type BoardMessageScopeFilter,
  type BoardOutOfWindowActivityClue,
  type BoardParticipantDisplay,
} from "./swarm-board-model.ts";
import { swarmMessages } from "./swarm-translations.ts";

type PluginTheme = PluginSurfaceProps["theme"];

export const SWARM_MESSAGE_HIGHLIGHT_DURATION_MS = 2_400;
const SCROLL_RETRY_TIMEOUT_MS = 600;
const NO_AGENT_IDS: readonly string[] = [];

export type SwarmMessageBoardTranslator = (
  key: string,
  params?: Record<string, string | number>,
) => string;

export interface SwarmMessageBoardJumpRequest {
  readonly kind: "message" | "messageId";
  readonly revision?: number;
  readonly messageId?: string;
  readonly nonce: number;
}

export interface BoardMessageHighlightState {
  readonly messageId: string | null;
  readonly nonce: number;
}

export const INITIAL_BOARD_MESSAGE_HIGHLIGHT_STATE: BoardMessageHighlightState = {
  messageId: null,
  nonce: 0,
};

export function triggerBoardMessageHighlight(
  prev: BoardMessageHighlightState,
  messageId: string,
): BoardMessageHighlightState {
  const trimmed = messageId.trim();
  if (!trimmed) return prev;
  return {
    messageId: trimmed,
    nonce: prev.nonce + 1,
  };
}

export function clearBoardMessageHighlightIfMatching(
  prev: BoardMessageHighlightState,
  nonce: number,
): BoardMessageHighlightState {
  if (prev.nonce !== nonce || prev.messageId === null) {
    return prev;
  }
  return {
    messageId: null,
    nonce: prev.nonce,
  };
}

export function countActiveBoardMessageFilters(
  filter: BoardMessageFilter | null | undefined,
): number {
  if (!filter) return 0;
  let count = 0;
  if (normalizeBoardSearchText(filter.query).length > 0) count += 1;
  if (filter.kind && filter.kind !== "all") count += 1;
  if (filter.scope && filter.scope !== "all") count += 1;
  if (typeof filter.fromAgentId === "string" && filter.fromAgentId.trim()) {
    count += 1;
  }
  if (typeof filter.toAgentId === "string" && filter.toAgentId.trim()) {
    count += 1;
  }
  if (
    typeof filter.participantAgentId === "string" &&
    filter.participantAgentId.trim()
  ) {
    count += 1;
  }
  // One filter, no matter how many participants are selected.
  if (filter.participantAgentIds?.length) count += 1;
  if (typeof filter.taskId === "string" && filter.taskId.trim()) {
    count += 1;
  }
  if (typeof filter.focusMemberId === "string" && filter.focusMemberId.trim()) {
    count += 1;
  }
  return count;
}

export interface SwarmMessageBoardProps {
  /** Recent messages window (up to 50 messages from board.recentMessages). */
  readonly messages: readonly WorkspaceSwarmMessageSummary[];
  /** Multi-recipient routes from dashboard v1 projection (null/undefined on legacy servers). */
  readonly messageRoutes?: readonly SwarmDashboardMessageRoute[] | null;
  /** Current board tasks used to recognize explicit task references in public body text. */
  readonly tasks?: readonly WorkspaceSwarmTaskSummary[] | null;
  /**
   * The run's worker pool, from the activity store's snapshot. Turns on the participant
   * filter and the seat and file counts next to each task. Without it, the Board stays
   * as in v0.21.
   */
  readonly pool?: SwarmPoolProjection | null;
  /** Loaded activity events used to look up out-of-window #N clues. */
  readonly events?: readonly SwarmEvent[] | null;
  /** Map of agentId to SwarmAgentDisplayParts or plain label string. */
  readonly agentDisplayMap?: BoardAgentDisplayMap | null;
  /** Optional roleKind lookup by agentId for sender/recipient role icons. */
  readonly roleKindByAgentId?: ReadonlyMap<string, SwarmRoleKind> | null;
  /** Optional navigability lookup by agentId. Only entries explicitly mapped to `true` are navigable. */
  readonly navigableByAgentId?: ReadonlyMap<string, boolean> | null;
  /** Optional predicate determining whether an agentId is navigable. When omitted, only known directory entries with `navigableByAgentId.get(id) === true` can navigate. */
  readonly canNavigateAgent?: (agentId: string) => boolean;
  /** Controlled message filter. When omitted, the component manages local filter state. */
  readonly filter?: BoardMessageFilter | null;
  /** Called whenever the user updates, clears, or restores the board filter. */
  readonly onFilterChange?: (next: BoardMessageFilter) => void;
  /** Focused member ID passed from the Graph view. */
  readonly focusMemberId?: string | null;
  /** Called when the user clears the Graph member focus from the Board banner. */
  readonly onClearFocusMember?: () => void;
  /** Optional external jump trigger (e.g. from deep links or other tabs). */
  readonly jumpRequest?: SwarmMessageBoardJumpRequest | null;
  /** True when connected to a legacy server without dashboard v1 projection. */
  readonly isLegacyServer?: boolean;
  /** True when the commander has an authoritative empty run (no active Swarm run). */
  readonly emptyRun?: boolean;
  /** Number of off-board subagents under this commander (used for empty-run guidance copy). */
  readonly otherAgentsCount?: number;
  /** True when the directory scope has been revoked; hides sensitive data safely. */
  readonly directoryRevoked?: boolean;
  /** True when older events exist beyond the recent 50 message window. */
  readonly hasMoreOlder?: boolean;
  /** Optional root commander ID used to classify legacy-server @all announcements consistently with Graph. */
  readonly rootCommanderId?: string | null;
  /** Scope identifier; changing it resets transient UI states (highlight, banners, expansion). */
  readonly scopeKey?: string | null;
  /** Responsive layout density hint. */
  readonly layoutMode?: "compact" | "medium" | "wide";
  /** Renders an internal ScrollView when true (default). Set false if hosted inside an outer ScrollView. */
  readonly scrollable?: boolean;
  /** Called when `scrollable={false}` to request the outer scroll container to scroll to a card offset inside the board. Must return `true` when scrolling succeeded. */
  readonly onRequestExternalScroll?: (offsetYInBoard: number) => boolean;
  /** Monotonic version bumped by an outer scroll container when its layout completes, prompting retry of any pending external scroll. */
  readonly externalScrollLayoutVersion?: number;
  /** Called when clicking a task pill or explicit task reference in message text. */
  readonly onJumpToTask?: (taskId: string) => void;
  /** Called when clicking a contract badge on a message card. */
  readonly onJumpToContract?: (
    contractKey: string,
    contractVersion?: number | null,
  ) => void;
  /** Called when clicking a navigable sender or recipient chip. */
  readonly onOpenAgent?: (agentId: string) => void;
  /** Called when clicking an out-of-window activity clue or the bottom activity continuation CTA. */
  readonly onJumpToActivityEvent?: (
    clue?: BoardOutOfWindowActivityClue | null,
  ) => void;
  /** Optional toast callback for subtle non-blocking feedback. */
  readonly onToast?: (message: string) => void;
  /** Optional translator override; defaults to `useTranslation(swarmMessages)`. */
  readonly t?: SwarmMessageBoardTranslator;
  /** Paseo plugin theme. */
  readonly theme: PluginTheme;
}

type JumpFeedbackBanner =
  | {
      readonly kind: "unfiltered";
      readonly revision: number | null;
      readonly messageId: string;
      readonly previousFilter: BoardMessageFilter;
      readonly restoredFocusMemberId: string | null;
    }
  | {
      readonly kind: "out-of-window";
      readonly revision: number | null;
      readonly messageId: string | null;
      readonly activityEvent: BoardOutOfWindowActivityClue | null;
    }
  | {
      readonly kind: "invalid";
    };

const KIND_LABEL_KEY: Record<BoardMessageKindFilter, string> = {
  all: "board.filterKindAll",
  finding: "board.filterKindFinding",
  evidence: "board.filterKindEvidence",
  mention: "board.filterKindMention",
  handoff: "board.filterKindHandoff",
  contract: "board.filterKindContract",
  blocker: "board.filterKindBlocker",
};

const SCOPE_LABEL_KEY: Record<BoardMessageScopeFilter, string> = {
  all: "board.filterScopeAll",
  ordinary: "board.filterScopeOrdinary",
  direct: "board.filterScopeDirect",
  announcement: "board.filterScopeAnnouncement",
};

interface MeasurableViewRef {
  readonly measureLayout?: (
    relativeToNativeNode: unknown,
    onSuccess: (x: number, y: number, width: number, height: number) => void,
    onFail?: () => void,
  ) => void;
}

function normalizeOptionalId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseRootCommanderIdFromScopeKey(
  scopeKey: string | null | undefined,
): string | null {
  if (typeof scopeKey !== "string") return null;
  const trimmed = scopeKey.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      Array.isArray(parsed) &&
      parsed.length === 5 &&
      (parsed[0] === null || typeof parsed[0] === "string") &&
      typeof parsed[1] === "string" &&
      typeof parsed[2] === "string" &&
      (parsed[3] === null || typeof parsed[3] === "string") &&
      typeof parsed[4] === "number"
    ) {
      return normalizeOptionalId(parsed[2]);
    }
  } catch {
    return null;
  }
  return null;
}

function pruneCardOffsetsForVisibleOrderChange(
  cache: Map<string, number>,
  prevIds: readonly string[],
  nextIds: readonly string[],
): boolean {
  let firstChangeIndex = 0;
  const minLen = Math.min(prevIds.length, nextIds.length);
  while (
    firstChangeIndex < minLen &&
    prevIds[firstChangeIndex] === nextIds[firstChangeIndex]
  ) {
    firstChangeIndex += 1;
  }
  if (firstChangeIndex === prevIds.length && firstChangeIndex === nextIds.length) {
    return false;
  }
  const preservedPrefixIds = new Set<string>();
  for (let i = 0; i < firstChangeIndex; i += 1) {
    const id = nextIds[i];
    if (id !== undefined) {
      preservedPrefixIds.add(id);
    }
  }
  for (const cachedId of [...cache.keys()]) {
    if (!preservedPrefixIds.has(cachedId)) {
      cache.delete(cachedId);
    }
  }
  return true;
}

function isAgentNavigable(
  agentId: string,
  canNavigateAgent?: ((agentId: string) => boolean) | null,
  navigableByAgentId?: ReadonlyMap<string, boolean> | null,
): boolean {
  const trimmed = agentId.trim();
  if (!trimmed) return false;
  if (canNavigateAgent) {
    return canNavigateAgent(trimmed) === true;
  }
  if (!navigableByAgentId) return false;
  return navigableByAgentId.get(trimmed) === true;
}

export function SwarmMessageBoard({
  messages,
  messageRoutes,
  tasks,
  pool,
  events,
  agentDisplayMap,
  roleKindByAgentId,
  navigableByAgentId,
  canNavigateAgent,
  filter: controlledFilter,
  onFilterChange,
  focusMemberId: focusMemberIdProp,
  onClearFocusMember,
  jumpRequest,
  isLegacyServer = false,
  emptyRun = false,
  otherAgentsCount = 0,
  directoryRevoked = false,
  hasMoreOlder = false,
  rootCommanderId: rootCommanderIdProp,
  scopeKey,
  layoutMode = "medium",
  scrollable = true,
  onRequestExternalScroll,
  externalScrollLayoutVersion,
  onJumpToTask,
  onJumpToContract,
  onOpenAgent,
  onJumpToActivityEvent,
  onToast,
  t: customTranslate,
  theme,
}: SwarmMessageBoardProps) {
  const { t: sdkTranslate } = useTranslation(swarmMessages);
  const translate = useCallback<SwarmMessageBoardTranslator>(
    (key, params) => {
      if (customTranslate) {
        return customTranslate(key, params);
      }
      const invoke = sdkTranslate as unknown as SwarmMessageBoardTranslator;
      return invoke(key, params);
    },
    [customTranslate, sdkTranslate],
  );

  const [uncontrolledFilter, setUncontrolledFilter] =
    useState<BoardMessageFilter>(DEFAULT_BOARD_MESSAGE_FILTER);
  const [suppressedFocusMemberId, setSuppressedFocusMemberId] = useState<
    string | null
  >(null);
  const [expandedRecipientIds, setExpandedRecipientIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [highlightState, setHighlightState] =
    useState<BoardMessageHighlightState>(INITIAL_BOARD_MESSAGE_HIGHLIGHT_STATE);
  const [jumpBanner, setJumpBanner] = useState<JumpFeedbackBanner | null>(null);

  const scrollViewRef = useRef<NativeScrollView | null>(null);
  const boardRootRef = useRef<View | null>(null);
  const listContainerRef = useRef<View | null>(null);
  const cardRefs = useRef<Map<string, View>>(new Map());
  const normalizedScopeKey = scopeKey ?? "";
  const scopeKeyRef = useRef<string>(normalizedScopeKey);
  scopeKeyRef.current = normalizedScopeKey;
  const listLayoutEpochRef = useRef<number>(1);
  const cardLayoutVersionRef = useRef<number>(1);
  const lastFullResetSignatureRef = useRef<string | null>(null);
  const lastAboveListSignatureRef = useRef<string | null>(null);
  const lastVisibleMessageIdsRef = useRef<readonly string[] | null>(null);
  const listContainerOffsetYRef = useRef<{
    readonly y: number;
    readonly epoch: number;
  } | null>(null);
  const listMeasureRequestIdRef = useRef<number>(0);
  const measuringListRequestRef = useRef<{
    readonly id: number;
    readonly epoch: number;
    readonly scopeKey: string;
  } | null>(null);
  const cardOffsetYRef = useRef<Map<string, number>>(new Map());
  const cardMeasureRequestIdRef = useRef<number>(0);
  const measuringCardRequestsRef = useRef<
    Map<
      string,
      {
        readonly id: number;
        readonly version: number;
        readonly scopeKey: string;
      }
    >
  >(new Map());
  const pendingScrollMessageIdRef = useRef<string | null>(null);
  const scrollRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const lastHandledJumpNonceRef = useRef<number>(0);

  const isControlled = controlledFilter !== undefined && controlledFilter !== null;
  const baseFilter = isControlled ? controlledFilter : uncontrolledFilter;

  const normalizedFocusProp = normalizeOptionalId(focusMemberIdProp);
  const activeFocusProp =
    normalizedFocusProp !== null &&
    normalizedFocusProp !== suppressedFocusMemberId
      ? normalizedFocusProp
      : null;

  const effectiveFocusMemberId =
    activeFocusProp ?? normalizeOptionalId(baseFilter.focusMemberId);

  const effectiveFilter = useMemo<BoardMessageFilter>(
    () => ({
      ...DEFAULT_BOARD_MESSAGE_FILTER,
      ...baseFilter,
      focusMemberId: effectiveFocusMemberId,
    }),
    [baseFilter, effectiveFocusMemberId],
  );

  const updateFilter = useCallback(
    (next: BoardMessageFilter) => {
      if (!isControlled) {
        setUncontrolledFilter(next);
      }
      onFilterChange?.(next);
    },
    [isControlled, onFilterChange],
  );

  const clearScrollRetryTimer = useCallback(() => {
    if (scrollRetryTimerRef.current !== null) {
      clearTimeout(scrollRetryTimerRef.current);
      scrollRetryTimerRef.current = null;
    }
  }, []);

  // Reset suppressed external focus whenever the parent focus prop changes.
  useEffect(() => {
    setSuppressedFocusMemberId(null);
  }, [normalizedFocusProp]);

  // Reset transient state when switching workspace/run scope.
  useEffect(() => {
    setHighlightState(INITIAL_BOARD_MESSAGE_HIGHLIGHT_STATE);
    setJumpBanner(null);
    setExpandedRecipientIds(new Set());
    setSuppressedFocusMemberId(null);
    listLayoutEpochRef.current += 1;
    cardLayoutVersionRef.current += 1;
    listContainerOffsetYRef.current = null;
    measuringListRequestRef.current = null;
    cardOffsetYRef.current.clear();
    cardRefs.current.clear();
    measuringCardRequestsRef.current.clear();
    pendingScrollMessageIdRef.current = null;
    clearScrollRetryTimer();
  }, [scopeKey, clearScrollRetryTimer]);

  // Clear pending scroll and cached layout coordinates if directory access is revoked.
  useEffect(() => {
    if (!directoryRevoked) return;
    listLayoutEpochRef.current += 1;
    cardLayoutVersionRef.current += 1;
    listContainerOffsetYRef.current = null;
    measuringListRequestRef.current = null;
    cardOffsetYRef.current.clear();
    cardRefs.current.clear();
    measuringCardRequestsRef.current.clear();
    pendingScrollMessageIdRef.current = null;
    clearScrollRetryTimer();
  }, [directoryRevoked, clearScrollRetryTimer]);

  // Auto-clear message highlight after 2.4s using nonce guard; clean up on unmount.
  useEffect(() => {
    if (!highlightState.messageId || highlightState.nonce === 0) return;
    const targetNonce = highlightState.nonce;
    const timer = setTimeout(() => {
      setHighlightState((prev) =>
        clearBoardMessageHighlightIfMatching(prev, targetNonce),
      );
    }, SWARM_MESSAGE_HIGHLIGHT_DURATION_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [highlightState.messageId, highlightState.nonce]);

  // Clean up any pending scroll retry timer and in-flight measurement identities on unmount.
  useEffect(() => {
    return () => {
      clearScrollRetryTimer();
      pendingScrollMessageIdRef.current = null;
      measuringListRequestRef.current = null;
      measuringCardRequestsRef.current.clear();
    };
  }, [clearScrollRetryTimer]);

  const effectiveRootCommanderId = useMemo(() => {
    const explicit = normalizeOptionalId(rootCommanderIdProp);
    if (explicit) return explicit;
    if (roleKindByAgentId) {
      for (const [agentId, roleKind] of roleKindByAgentId.entries()) {
        if (roleKind === "commander") {
          const normalized = normalizeOptionalId(agentId);
          if (normalized) return normalized;
        }
      }
    }
    return parseRootCommanderIdFromScopeKey(scopeKey);
  }, [roleKindByAgentId, rootCommanderIdProp, scopeKey]);

  const index = useMemo(
    () =>
      directoryRevoked
        ? buildBoardMessageIndex([], [], [], null, null)
        : buildBoardMessageIndex(
            messages,
            messageRoutes,
            tasks,
            agentDisplayMap,
            effectiveRootCommanderId,
          ),
    [
      directoryRevoked,
      messages,
      messageRoutes,
      tasks,
      agentDisplayMap,
      effectiveRootCommanderId,
    ],
  );

  const filterResult = useMemo(
    () => filterBoardMessages(index, effectiveFilter),
    [index, effectiveFilter],
  );

  const activeFilterCount = useMemo(
    () => countActiveBoardMessageFilters(effectiveFilter),
    [effectiveFilter],
  );

  const visibleMessageIds = useMemo(
    () => filterResult.items.map((item) => item.messageId),
    [filterResult.items],
  );
  const showLegacyBanner = isLegacyServer;
  const showRoutesDegradedBanner =
    !isLegacyServer && index.routesDegraded && index.entries.length > 0;
  const rawSearchQuery = effectiveFilter.query ?? "";
  const isSearchTruncated =
    rawSearchQuery.trim().length > SWARM_BOARD_SEARCH_MAX_LENGTH;

  const hasActiveFilters = activeFilterCount > 0;

  const hasPool = pool != null;
  const selectedParticipantIds =
    effectiveFilter.participantAgentIds ?? NO_AGENT_IDS;
  const participantOptions = useMemo<readonly BoardParticipantDisplay[]>(() => {
    const collaborators = hasPool
      ? listBoardCollaborators(tasks, agentDisplayMap)
      : [];
    const listedIds = new Set(collaborators.map(({ agentId }) => agentId));
    // A selected member can lose their seat. Keep them listed, so the filter in
    // effect can always be seen and undone.
    const unlisted = selectedParticipantIds
      .filter((agentId) => !listedIds.has(agentId))
      .map((agentId) =>
        resolveBoardParticipantDisplay(
          agentId,
          null,
          agentDisplayMap,
          roleKindByAgentId?.get(agentId) ?? null,
        ),
      );
    return [...collaborators, ...unlisted];
  }, [
    agentDisplayMap,
    hasPool,
    roleKindByAgentId,
    selectedParticipantIds,
    tasks,
  ]);
  const showParticipantFilter = participantOptions.length > 0;

  // Axis 1: Full geometry reset (scope/layoutMode/scrollable/empty/revoked or list unmount).
  const fullResetSignature = useMemo(
    () =>
      [
        normalizedScopeKey,
        layoutMode,
        scrollable ? "1" : "0",
        directoryRevoked ? "1" : "0",
        emptyRun ? "1" : "0",
        visibleMessageIds.length > 0 ? "1" : "0",
      ].join("|"),
    [
      directoryRevoked,
      emptyRun,
      layoutMode,
      normalizedScopeKey,
      scrollable,
      visibleMessageIds.length,
    ],
  );

  // Axis 2: Above-list structural changes that can actually alter listContainer Y
  // (banners, jump feedback banner, focus bar, search truncation hint, participant filter row,
  // active filter chips, and reset-filters button visibility). In-place pill selection switches
  // that preserve the same above-list rows and banners (e.g. scope "all" -> "ordinary" with a
  // kind filter already active) keep the valid listContainerOffsetYRef instead of stranding
  // subsequent jumps.
  const aboveListSignature = useMemo(
    () =>
      [
        showLegacyBanner ? "1" : "0",
        showRoutesDegradedBanner ? "1" : "0",
        jumpBanner?.kind ?? "none",
        effectiveFocusMemberId ?? "",
        isSearchTruncated ? "1" : "0",
        hasActiveFilters ? "1" : "0",
        effectiveFilter.fromAgentId ?? "",
        effectiveFilter.toAgentId ?? "",
        effectiveFilter.participantAgentId ?? "",
        selectedParticipantIds.join(","),
        showParticipantFilter ? "1" : "0",
        effectiveFilter.taskId ?? "",
      ].join("|"),
    [
      effectiveFilter.fromAgentId,
      effectiveFilter.participantAgentId,
      effectiveFilter.taskId,
      effectiveFilter.toAgentId,
      effectiveFocusMemberId,
      hasActiveFilters,
      isSearchTruncated,
      jumpBanner?.kind,
      selectedParticipantIds,
      showLegacyBanner,
      showParticipantFilter,
      showRoutesDegradedBanner,
    ],
  );

  if (lastFullResetSignatureRef.current === null) {
    lastFullResetSignatureRef.current = fullResetSignature;
  } else if (lastFullResetSignatureRef.current !== fullResetSignature) {
    lastFullResetSignatureRef.current = fullResetSignature;
    listLayoutEpochRef.current += 1;
    cardLayoutVersionRef.current += 1;
    listContainerOffsetYRef.current = null;
    measuringListRequestRef.current = null;
    cardOffsetYRef.current.clear();
    measuringCardRequestsRef.current.clear();
  }

  if (lastAboveListSignatureRef.current === null) {
    lastAboveListSignatureRef.current = aboveListSignature;
  } else if (lastAboveListSignatureRef.current !== aboveListSignature) {
    lastAboveListSignatureRef.current = aboveListSignature;
    listLayoutEpochRef.current += 1;
    listContainerOffsetYRef.current = null;
    measuringListRequestRef.current = null;
  }

  // Axis 3: Card list order/prefix diff.
  // Preserves relative Y for all unchanged prefix cards (e.g. appending #20 below #10)
  // and invalidates only unmounted cards or cards at/after the first change index.
  if (lastVisibleMessageIdsRef.current === null) {
    lastVisibleMessageIdsRef.current = visibleMessageIds;
  } else {
    const orderChanged = pruneCardOffsetsForVisibleOrderChange(
      cardOffsetYRef.current,
      lastVisibleMessageIdsRef.current,
      visibleMessageIds,
    );
    if (orderChanged) {
      cardLayoutVersionRef.current += 1;
      measuringCardRequestsRef.current.clear();
      const visibleIdSet = new Set(visibleMessageIds);
      for (const id of [...cardRefs.current.keys()]) {
        if (!visibleIdSet.has(id)) {
          cardRefs.current.delete(id);
        }
      }
    }
    lastVisibleMessageIdsRef.current = visibleMessageIds;
  }

  const attemptScrollToMessage = useCallback(
    (messageId: string): boolean => {
      const currentListEpoch = listLayoutEpochRef.current;
      const listLayout = listContainerOffsetYRef.current;
      if (listLayout === null || listLayout.epoch !== currentListEpoch) {
        return false;
      }
      const cardY = cardOffsetYRef.current.get(messageId);
      if (cardY === undefined || !Number.isFinite(cardY)) {
        return false;
      }
      const targetY = Math.max(0, listLayout.y + cardY - 16);
      if (!scrollable) {
        if (!onRequestExternalScroll) {
          return false;
        }
        return onRequestExternalScroll(targetY) === true;
      }
      if (!scrollViewRef.current) {
        return false;
      }
      scrollViewRef.current.scrollTo({
        y: targetY,
        animated: true,
      });
      return true;
    },
    [onRequestExternalScroll, scrollable],
  );

  const tryMeasureCardOffsetFallback = useCallback(
    (messageId: string) => {
      if (cardOffsetYRef.current.has(messageId)) return;
      const capturedCardVersion = cardLayoutVersionRef.current;
      const capturedScopeKey = scopeKeyRef.current;
      const inFlight = measuringCardRequestsRef.current.get(messageId);
      if (
        inFlight !== undefined &&
        inFlight.version === capturedCardVersion &&
        inFlight.scopeKey === capturedScopeKey
      ) {
        return;
      }
      const listNode = listContainerRef.current;
      const cardNode = cardRefs.current.get(messageId) as
        | (View & MeasurableViewRef)
        | undefined;
      if (
        !listNode ||
        !cardNode ||
        typeof cardNode.measureLayout !== "function"
      ) {
        return;
      }
      const request = {
        id: ++cardMeasureRequestIdRef.current,
        version: capturedCardVersion,
        scopeKey: capturedScopeKey,
      };
      measuringCardRequestsRef.current.set(messageId, request);
      try {
        cardNode.measureLayout(
          listNode,
          (_x, y) => {
            // Request-identity guard (R5-3-P1): if a newer card onLayout, reset,
            // measurement, or unmount already cleared/replaced this request, ignore
            // the late callback so stale coordinates never overwrite fresh ones.
            if (measuringCardRequestsRef.current.get(messageId) !== request) {
              return;
            }
            measuringCardRequestsRef.current.delete(messageId);
            if (
              !Number.isFinite(y) ||
              cardLayoutVersionRef.current !== capturedCardVersion ||
              scopeKeyRef.current !== capturedScopeKey
            ) {
              return;
            }
            cardOffsetYRef.current.set(messageId, y);
            if (
              pendingScrollMessageIdRef.current === messageId &&
              attemptScrollToMessage(messageId)
            ) {
              pendingScrollMessageIdRef.current = null;
              clearScrollRetryTimer();
            }
          },
          () => {
            if (measuringCardRequestsRef.current.get(messageId) === request) {
              measuringCardRequestsRef.current.delete(messageId);
            }
          },
        );
      } catch {
        if (measuringCardRequestsRef.current.get(messageId) === request) {
          measuringCardRequestsRef.current.delete(messageId);
        }
      }
    },
    [attemptScrollToMessage, clearScrollRetryTimer],
  );

  const tryMeasureListOffsetFallback = useCallback(() => {
    const capturedEpoch = listLayoutEpochRef.current;
    const existing = listContainerOffsetYRef.current;
    if (existing !== null && existing.epoch === capturedEpoch) {
      return;
    }
    const capturedScopeKey = scopeKeyRef.current;
    const inFlight = measuringListRequestRef.current;
    if (
      inFlight !== null &&
      inFlight.epoch === capturedEpoch &&
      inFlight.scopeKey === capturedScopeKey
    ) {
      return;
    }
    const boardRootNode = boardRootRef.current;
    const listNode = listContainerRef.current as
      | (View & MeasurableViewRef)
      | null;
    if (
      !boardRootNode ||
      !listNode ||
      typeof listNode.measureLayout !== "function"
    ) {
      return;
    }
    const request = {
      id: ++listMeasureRequestIdRef.current,
      epoch: capturedEpoch,
      scopeKey: capturedScopeKey,
    };
    measuringListRequestRef.current = request;
    try {
      listNode.measureLayout(
        boardRootNode,
        (_x, y) => {
          // Request-identity guard (R5-3-P1): if a same-epoch onLayout, reset,
          // newer measurement, or unmount already cleared/replaced `request`,
          // ignore this late callback so stale coordinates never overwrite fresh ones.
          if (measuringListRequestRef.current !== request) {
            return;
          }
          measuringListRequestRef.current = null;
          if (
            !Number.isFinite(y) ||
            listLayoutEpochRef.current !== capturedEpoch ||
            scopeKeyRef.current !== capturedScopeKey
          ) {
            return;
          }
          listContainerOffsetYRef.current = {
            y,
            epoch: capturedEpoch,
          };
          const pending = pendingScrollMessageIdRef.current;
          if (!pending) return;
          if (attemptScrollToMessage(pending)) {
            pendingScrollMessageIdRef.current = null;
            clearScrollRetryTimer();
          } else if (!cardOffsetYRef.current.has(pending)) {
            tryMeasureCardOffsetFallback(pending);
          }
        },
        () => {
          if (measuringListRequestRef.current === request) {
            measuringListRequestRef.current = null;
          }
        },
      );
    } catch {
      if (measuringListRequestRef.current === request) {
        measuringListRequestRef.current = null;
      }
    }
  }, [
    attemptScrollToMessage,
    clearScrollRetryTimer,
    tryMeasureCardOffsetFallback,
  ]);

  const scheduleScrollToMessage = useCallback(
    (
      messageId: string,
      options?: {
        readonly awaitListRelayout?: boolean;
        readonly invalidateTargetCard?: boolean;
      },
    ) => {
      clearScrollRetryTimer();
      if (options?.awaitListRelayout) {
        listLayoutEpochRef.current += 1;
        listContainerOffsetYRef.current = null;
        measuringListRequestRef.current = null;
      }
      if (options?.invalidateTargetCard) {
        cardLayoutVersionRef.current += 1;
        cardOffsetYRef.current.delete(messageId);
        measuringCardRequestsRef.current.delete(messageId);
      }
      if (
        !options?.awaitListRelayout &&
        !options?.invalidateTargetCard &&
        attemptScrollToMessage(messageId)
      ) {
        pendingScrollMessageIdRef.current = null;
        return;
      }
      pendingScrollMessageIdRef.current = messageId;
      if (!options?.awaitListRelayout) {
        tryMeasureListOffsetFallback();
        if (pendingScrollMessageIdRef.current !== messageId) {
          return;
        }
      }
      if (!options?.invalidateTargetCard) {
        tryMeasureCardOffsetFallback(messageId);
        if (pendingScrollMessageIdRef.current !== messageId) {
          return;
        }
      }
      scrollRetryTimerRef.current = setTimeout(() => {
        scrollRetryTimerRef.current = null;
        const pending = pendingScrollMessageIdRef.current;
        if (!pending) return;
        if (attemptScrollToMessage(pending)) {
          pendingScrollMessageIdRef.current = null;
        } else {
          const listReady =
            listContainerOffsetYRef.current !== null &&
            listContainerOffsetYRef.current.epoch ===
              listLayoutEpochRef.current;
          if (!listReady) {
            tryMeasureListOffsetFallback();
          }
          if (
            pendingScrollMessageIdRef.current === pending &&
            !cardOffsetYRef.current.has(pending)
          ) {
            tryMeasureCardOffsetFallback(pending);
          }
        }
      }, SCROLL_RETRY_TIMEOUT_MS);
    },
    [
      attemptScrollToMessage,
      clearScrollRetryTimer,
      tryMeasureCardOffsetFallback,
      tryMeasureListOffsetFallback,
    ],
  );

  const flushPendingScroll = useCallback(() => {
    const pending = pendingScrollMessageIdRef.current;
    if (!pending) return;
    if (attemptScrollToMessage(pending)) {
      pendingScrollMessageIdRef.current = null;
      clearScrollRetryTimer();
    } else if (
      listContainerOffsetYRef.current !== null &&
      listContainerOffsetYRef.current.epoch === listLayoutEpochRef.current &&
      !cardOffsetYRef.current.has(pending)
    ) {
      tryMeasureCardOffsetFallback(pending);
    }
  }, [
    attemptScrollToMessage,
    clearScrollRetryTimer,
    tryMeasureCardOffsetFallback,
  ]);

  useEffect(() => {
    flushPendingScroll();
  }, [flushPendingScroll, externalScrollLayoutVersion]);

  const handleJumpToReference = useCallback(
    (target: BoardJumpTarget) => {
      const resolution = resolveBoardJump(
        target,
        effectiveFilter,
        index,
        events,
      );

      if (resolution.status === "blocked") {
        return;
      }

      if (resolution.status === "invalid") {
        setJumpBanner({ kind: "invalid" });
        onToast?.(translate("board.outOfWindowNoActivityNote"));
        return;
      }

      if (resolution.status === "out-of-window") {
        setJumpBanner({
          kind: "out-of-window",
          revision: resolution.targetRevision,
          messageId: resolution.targetMessageId,
          activityEvent: resolution.activityEvent,
        });
        return;
      }

      const targetMessageId = resolution.targetMessageId;
      if (!targetMessageId) return;

      const willListRelayout =
        resolution.status === "unfiltered" || jumpBanner !== null;
      const invalidateTargetCard = resolution.status === "unfiltered";

      if (resolution.status === "unfiltered") {
        const clearedFocus =
          resolution.clearedFilterKeys.includes("focusMemberId");
        const restoredFocus = clearedFocus ? activeFocusProp : null;
        if (clearedFocus && activeFocusProp !== null) {
          setSuppressedFocusMemberId(activeFocusProp);
        }
        updateFilter(resolution.nextFilter);
        setJumpBanner({
          kind: "unfiltered",
          revision: resolution.targetRevision,
          messageId: targetMessageId,
          previousFilter: resolution.previousFilter ?? effectiveFilter,
          restoredFocusMemberId: restoredFocus,
        });
      } else {
        setJumpBanner(null);
      }

      setHighlightState((prev) =>
        triggerBoardMessageHighlight(prev, targetMessageId),
      );
      scheduleScrollToMessage(targetMessageId, {
        awaitListRelayout: willListRelayout,
        invalidateTargetCard,
      });
    },
    [
      activeFocusProp,
      effectiveFilter,
      events,
      index,
      jumpBanner,
      onToast,
      scheduleScrollToMessage,
      translate,
      updateFilter,
    ],
  );

  // React to external jump requests (e.g. deep links or cross-tab jumps).
  useEffect(() => {
    if (!jumpRequest || directoryRevoked) return;
    if (jumpRequest.nonce === lastHandledJumpNonceRef.current) return;
    lastHandledJumpNonceRef.current = jumpRequest.nonce;

    if (
      jumpRequest.kind === "message" &&
      typeof jumpRequest.revision === "number"
    ) {
      handleJumpToReference({ kind: "message", revision: jumpRequest.revision });
    } else if (
      jumpRequest.kind === "messageId" &&
      typeof jumpRequest.messageId === "string"
    ) {
      handleJumpToReference({
        kind: "messageId",
        messageId: jumpRequest.messageId,
      });
    }
  }, [directoryRevoked, handleJumpToReference, jumpRequest]);

  const handleRestoreJumpFilter = useCallback(() => {
    if (jumpBanner?.kind !== "unfiltered") return;
    if (jumpBanner.restoredFocusMemberId !== null) {
      setSuppressedFocusMemberId(null);
    }
    updateFilter(jumpBanner.previousFilter);
    setJumpBanner(null);
  }, [jumpBanner, updateFilter]);

  const handleResetFilters = useCallback(() => {
    setJumpBanner(null);
    setSuppressedFocusMemberId(null);
    updateFilter({ ...DEFAULT_BOARD_MESSAGE_FILTER });
    if (normalizedFocusProp !== null) {
      onClearFocusMember?.();
    }
  }, [normalizedFocusProp, onClearFocusMember, updateFilter]);

  const handleClearFocus = useCallback(() => {
    setSuppressedFocusMemberId(null);
    if (effectiveFilter.focusMemberId) {
      updateFilter({
        ...effectiveFilter,
        focusMemberId: null,
      });
    }
    onClearFocusMember?.();
  }, [effectiveFilter, onClearFocusMember, updateFilter]);

  const handleSearchChange = useCallback(
    (text: string) => {
      updateFilter({
        ...effectiveFilter,
        query: text,
      });
    },
    [effectiveFilter, updateFilter],
  );

  const handleKindSelect = useCallback(
    (kind: BoardMessageKindFilter) => {
      updateFilter({
        ...effectiveFilter,
        kind,
      });
    },
    [effectiveFilter, updateFilter],
  );

  const handleScopeSelect = useCallback(
    (scope: BoardMessageScopeFilter) => {
      updateFilter({
        ...effectiveFilter,
        scope,
      });
    },
    [effectiveFilter, updateFilter],
  );

  const handleParticipantSelect = useCallback(
    (participantAgentIds: readonly string[]) => {
      updateFilter({
        ...effectiveFilter,
        participantAgentIds:
          participantAgentIds.length > 0 ? participantAgentIds : null,
      });
    },
    [effectiveFilter, updateFilter],
  );

  const handleParticipantPress = useCallback(
    (participant: BoardParticipantDisplay) => {
      const navigable = isAgentNavigable(
        participant.agentId,
        canNavigateAgent,
        navigableByAgentId,
      );
      if (navigable && onOpenAgent) {
        onOpenAgent(participant.agentId);
        return;
      }
      const nextParticipant =
        effectiveFilter.participantAgentId === participant.agentId
          ? null
          : participant.agentId;
      updateFilter({
        ...effectiveFilter,
        participantAgentId: nextParticipant,
      });
    },
    [
      canNavigateAgent,
      effectiveFilter,
      navigableByAgentId,
      onOpenAgent,
      updateFilter,
    ],
  );

  const toggleExpandedRecipients = useCallback(
    (messageId: string) => {
      const idx = visibleMessageIds.indexOf(messageId);
      if (idx >= 0) {
        cardLayoutVersionRef.current += 1;
        for (let i = idx + 1; i < visibleMessageIds.length; i += 1) {
          const id = visibleMessageIds[i];
          if (id !== undefined) {
            cardOffsetYRef.current.delete(id);
          }
        }
      }
      setExpandedRecipientIds((prev) => {
        const next = new Set(prev);
        if (next.has(messageId)) {
          next.delete(messageId);
        } else {
          next.add(messageId);
        }
        return next;
      });
    },
    [visibleMessageIds],
  );

  const handleTaskPress = useCallback(
    (taskId: string) => {
      if (onJumpToTask) {
        onJumpToTask(taskId);
      }
    },
    [onJumpToTask],
  );

  const focusMemberDisplay = useMemo(() => {
    if (!effectiveFocusMemberId) return null;
    return resolveBoardParticipantDisplay(
      effectiveFocusMemberId,
      null,
      agentDisplayMap,
      roleKindByAgentId?.get(effectiveFocusMemberId) ?? null,
    );
  }, [effectiveFocusMemberId, agentDisplayMap, roleKindByAgentId]);

  const participantFilterDisplay = useMemo(() => {
    const id = normalizeOptionalId(effectiveFilter.participantAgentId);
    if (!id) return null;
    return resolveBoardParticipantDisplay(
      id,
      null,
      agentDisplayMap,
      roleKindByAgentId?.get(id) ?? null,
    );
  }, [effectiveFilter.participantAgentId, agentDisplayMap, roleKindByAgentId]);

  const fromFilterDisplay = useMemo(() => {
    const id = normalizeOptionalId(effectiveFilter.fromAgentId);
    if (!id) return null;
    return resolveBoardParticipantDisplay(
      id,
      null,
      agentDisplayMap,
      roleKindByAgentId?.get(id) ?? null,
    );
  }, [effectiveFilter.fromAgentId, agentDisplayMap, roleKindByAgentId]);

  const toFilterDisplay = useMemo(() => {
    const id = normalizeOptionalId(effectiveFilter.toAgentId);
    if (!id) return null;
    return resolveBoardParticipantDisplay(
      id,
      null,
      agentDisplayMap,
      roleKindByAgentId?.get(id) ?? null,
    );
  }, [effectiveFilter.toAgentId, agentDisplayMap, roleKindByAgentId]);

  // Empty without a pool, which leaves the task pills as they were in v0.21.
  const pooledTasksById = useMemo(
    () =>
      new Map(
        (hasPool ? (tasks ?? []) : []).map((task) => [task.taskId, task]),
      ),
    [hasPool, tasks],
  );

  const compact = layoutMode === "compact";

  const styles = useMemo(
    () =>
      StyleSheet.create({
        root: {
          flex: 1,
          gap: 10,
        },
        scrollContent: {
          paddingBottom: 16,
        },
        scrollInner: {
          gap: 10,
        },
        toolbarCard: {
          padding: compact ? 9 : 11,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        },
        searchRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 9,
          paddingVertical: compact ? 5 : 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        searchInput: {
          flex: 1,
          minWidth: 0,
          color: theme.colors.foreground,
          fontSize: 12,
          paddingVertical: 0,
        },
        clearIconButton: {
          padding: 2,
          borderRadius: 999,
        },
        filterSectionRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 5,
        },
        filterGroupLabel: {
          color: theme.colors.foregroundMuted,
          fontSize: 10.5,
          fontWeight: "700",
          marginRight: 2,
        },
        filterPill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        filterPillActive: {
          borderColor: `${theme.colors.accent}70`,
          backgroundColor: `${theme.colors.accent}1C`,
        },
        filterPillText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600",
        },
        filterPillTextActive: {
          color: theme.colors.accent,
          fontSize: 11,
          fontWeight: "700",
        },
        participantFilterRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
        },
        participantFilterScroll: {
          flex: 1,
          minWidth: 0,
        },
        participantFilterOptions: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
        },
        participantFilterPill: {
          maxWidth: 220,
        },
        participantFilterLabel: {
          flexShrink: 1,
          minWidth: 0,
        },
        summaryBar: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 6,
        },
        activeChipsRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
          flexShrink: 1,
        },
        activeChip: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: `${theme.colors.accent}55`,
          backgroundColor: `${theme.colors.accent}14`,
        },
        activeChipText: {
          color: theme.colors.accent,
          fontSize: 10.5,
          fontWeight: "600",
        },
        resetButton: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        resetButtonText: {
          color: theme.colors.foreground,
          fontSize: 11,
          fontWeight: "600",
        },
        noticeBanner: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        noticeBannerAccent: {
          borderColor: `${theme.colors.accent}55`,
          backgroundColor: `${theme.colors.accent}14`,
        },
        noticeBannerWarning: {
          borderColor: `${theme.colors.statusWarning}55`,
          backgroundColor: `${theme.colors.statusWarning}14`,
        },
        noticeContentRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flex: 1,
          minWidth: 0,
        },
        noticeText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          lineHeight: 16,
          flexShrink: 1,
        },
        noticeActionsRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        bannerActionButton: {
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: `${theme.colors.accent}60`,
          backgroundColor: `${theme.colors.accent}1A`,
        },
        bannerActionText: {
          color: theme.colors.accent,
          fontSize: 11,
          fontWeight: "700",
        },
        messageList: {
          gap: 8,
        },
        messageCard: {
          padding: compact ? 10 : 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          gap: 7,
        },
        messageCardBlocker: {
          borderColor: `${theme.colors.statusDanger}55`,
        },
        messageCardContract: {
          borderColor: `${theme.colors.accent}45`,
        },
        messageCardHighlighted: {
          borderColor: theme.colors.accent,
          backgroundColor: `${theme.colors.accent}18`,
        },
        cardHeader: {
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        },
        routeCluster: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 5,
          flex: 1,
          minWidth: 0,
        },
        metaCluster: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexShrink: 0,
        },
        participantChip: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          maxWidth: "100%",
          flexShrink: 1,
        },
        participantChipInteractive: {
          borderColor: `${theme.colors.accent}45`,
          backgroundColor: `${theme.colors.accent}10`,
        },
        participantLabel: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          fontWeight: "700",
          flexShrink: 1,
          minWidth: 0,
        },
        disambiguatorTag: {
          color: theme.colors.foregroundMuted,
          fontSize: 10,
          fontWeight: "600",
          flexShrink: 0,
        },
        arrowText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontWeight: "700",
        },
        pill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 999,
          borderWidth: 1,
        },
        pillMuted: {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        pillAccent: {
          borderColor: `${theme.colors.accent}50`,
          backgroundColor: `${theme.colors.accent}16`,
        },
        pillSuccess: {
          borderColor: `${theme.colors.statusSuccess}50`,
          backgroundColor: `${theme.colors.statusSuccess}16`,
        },
        pillWarning: {
          borderColor: `${theme.colors.statusWarning}50`,
          backgroundColor: `${theme.colors.statusWarning}16`,
        },
        pillDanger: {
          borderColor: `${theme.colors.statusDanger}55`,
          backgroundColor: `${theme.colors.statusDanger}18`,
        },
        pillTextMuted: {
          color: theme.colors.foregroundMuted,
          fontSize: 10.5,
          fontWeight: "600",
        },
        pillTextAccent: {
          color: theme.colors.accent,
          fontSize: 10.5,
          fontWeight: "700",
        },
        pillTextSuccess: {
          color: theme.colors.statusSuccess,
          fontSize: 10.5,
          fontWeight: "700",
        },
        pillTextWarning: {
          color: theme.colors.statusWarning,
          fontSize: 10.5,
          fontWeight: "700",
        },
        pillTextDanger: {
          color: theme.colors.statusDanger,
          fontSize: 10.5,
          fontWeight: "700",
        },
        numberLabel: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "700",
        },
        timeLabel: {
          color: theme.colors.foregroundMuted,
          fontSize: 10.5,
        },
        bodyText: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          lineHeight: 18,
        },
        inlineReferenceLink: {
          color: theme.colors.accent,
          fontWeight: "700",
          textDecorationLine: "underline",
        },
        privatePlaceholderBox: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 9,
          paddingVertical: 7,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        privatePlaceholderText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          fontStyle: "italic",
          flexShrink: 1,
        },
        footerRow: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
        },
        mutedText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          lineHeight: 15,
        },
        stateCard: {
          padding: 18,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          alignItems: "center",
          gap: 8,
        },
        stateTitle: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "700",
          textAlign: "center",
        },
        stateBody: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 17,
          textAlign: "center",
        },
        olderFooterButton: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          paddingHorizontal: 12,
          paddingVertical: 9,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        olderFooterText: {
          color: theme.colors.accent,
          fontSize: 12,
          fontWeight: "600",
        },
      }),
    [compact, theme],
  );

  const renderParticipantChip = (
    participant: BoardParticipantDisplay,
    keyPrefix: string,
  ) => {
    const navigable = isAgentNavigable(
      participant.agentId,
      canNavigateAgent,
      navigableByAgentId,
    );
    const interactive = Boolean(onOpenAgent && navigable);

    return (
      <Pressable
        key={`${keyPrefix}-${participant.agentId}`}
        accessibilityRole="button"
        accessibilityLabel={participant.fullLabel}
        onPress={() => handleParticipantPress(participant)}
        style={[
          styles.participantChip,
          interactive ? styles.participantChipInteractive : null,
        ]}
        testID={`board-participant-${keyPrefix}-${participant.agentId}`}
      >
        <Icon
          name={participant.iconName}
          size={12}
          color={interactive ? theme.colors.accent : theme.colors.foregroundMuted}
        />
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={styles.participantLabel}
        >
          {participant.label}
        </Text>
        {participant.disambiguator ? (
          <Text numberOfLines={1} style={styles.disambiguatorTag}>
            {participant.disambiguator}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  // The server counts both seats and held files as claims, so each gets its own pill.
  const renderTaskCounts = (taskId: string, messageId: string) => {
    const task = pooledTasksById.get(taskId);
    if (!task) return null;
    const { claimCount, participantCount, submittedCount } =
      buildBoardTaskCounts(task);
    const seatCount = task.maxParticipants ?? participantCount;

    return (
      <>
        {participantCount !== null && seatCount !== null ? (
          <View
            style={[styles.pill, styles.pillMuted]}
            testID={`board-task-participants-${messageId}-${taskId}`}
          >
            <Icon name="Users" size={10} color={theme.colors.foregroundMuted} />
            <Text style={styles.pillTextMuted}>
              {`${translate("overview.participantCount", {
                count: participantCount,
                max: seatCount,
              })} · ${translate("overview.submittedProgress", {
                submitted: submittedCount ?? 0,
                total: seatCount,
              })}`}
            </Text>
          </View>
        ) : null}
        {claimCount ? (
          <View
            style={[styles.pill, styles.pillMuted]}
            testID={`board-task-files-${messageId}-${taskId}`}
          >
            <Icon
              name="FileCode"
              size={10}
              color={theme.colors.foregroundMuted}
            />
            <Text style={styles.pillTextMuted}>
              {translate("panel.fileClaimsCountBadge", { count: claimCount })}
            </Text>
          </View>
        ) : null}
      </>
    );
  };

  if (directoryRevoked) {
    return (
      <View style={styles.root} testID="swarm-message-board-revoked">
        <View style={styles.stateCard}>
          <Icon name="ShieldAlert" size={22} color={theme.colors.statusWarning} />
          <Text style={styles.stateTitle}>
            {translate("dashboard.unresolvedRootTitle")}
          </Text>
          <Text style={styles.stateBody}>
            {translate("dashboard.unresolvedRootBody")}
          </Text>
        </View>
      </View>
    );
  }

  if (emptyRun && index.entries.length === 0) {
    const safeOtherAgentsCount =
      typeof otherAgentsCount === "number" &&
      Number.isFinite(otherAgentsCount) &&
      otherAgentsCount > 0
        ? Math.trunc(otherAgentsCount)
        : 0;
    return (
      <View style={styles.root} testID="swarm-message-board-empty-run">
        <View style={styles.stateCard}>
          <Icon name="MessageSquare" size={22} color={theme.colors.foregroundMuted} />
          <Text style={styles.stateTitle}>
            {translate("board.emptyRunTitle")}
          </Text>
          <Text style={styles.stateBody}>
            {safeOtherAgentsCount > 0
              ? translate("board.emptyRunWithOtherAgents", {
                  count: safeOtherAgentsCount,
                })
              : translate("board.emptyRunNoOtherAgents")}
          </Text>
        </View>
      </View>
    );
  }

  const content = (
    <>
      {/* 1. Top Filter & Search Toolbar */}
      <View style={styles.toolbarCard} testID="swarm-message-board-toolbar">
        {/* Search Input */}
        <View style={styles.searchRow}>
          <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
          <TextInput
            value={rawSearchQuery}
            onChangeText={handleSearchChange}
            placeholder={translate("board.searchPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.searchInput}
            accessibilityLabel={translate("board.searchPlaceholder")}
            testID="swarm-message-board-search-input"
          />
          {rawSearchQuery.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={translate("board.searchClearAction")}
              onPress={() => handleSearchChange("")}
              style={styles.clearIconButton}
              testID="swarm-message-board-search-clear"
            >
              <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>

        {isSearchTruncated ? (
          <Text style={styles.mutedText} testID="swarm-message-board-search-truncated">
            {translate("board.searchTruncatedHint", {
              max: SWARM_BOARD_SEARCH_MAX_LENGTH,
            })}
          </Text>
        ) : null}

        {/* Kind Filter Pills */}
        <View style={styles.filterSectionRow}>
          <Text style={styles.filterGroupLabel}>
            {translate("board.filterKindLabel")}
          </Text>
          {BOARD_MESSAGE_FILTER_KINDS.map((kind) => {
            const selected = (effectiveFilter.kind ?? "all") === kind;
            return (
              <Pressable
                key={`kind-${kind}`}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => handleKindSelect(kind)}
                style={[
                  styles.filterPill,
                  selected ? styles.filterPillActive : null,
                ]}
                testID={`board-filter-kind-${kind}`}
              >
                <Text
                  style={
                    selected
                      ? styles.filterPillTextActive
                      : styles.filterPillText
                  }
                >
                  {translate(KIND_LABEL_KEY[kind])}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* Scope / Audience Filter Pills */}
        <View style={styles.filterSectionRow}>
          <Text style={styles.filterGroupLabel}>
            {translate("board.filterScopeLabel")}
          </Text>
          {BOARD_MESSAGE_SCOPE_FILTERS.map((scope) => {
            const selected = (effectiveFilter.scope ?? "all") === scope;
            return (
              <Pressable
                key={`scope-${scope}`}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => handleScopeSelect(scope)}
                style={[
                  styles.filterPill,
                  selected ? styles.filterPillActive : null,
                ]}
                testID={`board-filter-scope-${scope}`}
              >
                <Text
                  style={
                    selected
                      ? styles.filterPillTextActive
                      : styles.filterPillText
                  }
                >
                  {translate(SCOPE_LABEL_KEY[scope])}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* Participant Filter Pills: one line that scrolls, since a pool can be large */}
        {showParticipantFilter ? (
          <View
            style={styles.participantFilterRow}
            testID="board-filter-participants"
          >
            <Text style={styles.filterGroupLabel}>
              {translate("board.filterParticipantLabel")}
            </Text>
            <ScrollView
              horizontal
              style={styles.participantFilterScroll}
              contentContainerStyle={styles.participantFilterOptions}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{
                  selected: selectedParticipantIds.length === 0,
                }}
                onPress={() => handleParticipantSelect([])}
                style={[
                  styles.filterPill,
                  selectedParticipantIds.length === 0
                    ? styles.filterPillActive
                    : null,
                ]}
                testID="board-filter-participant-all"
              >
                <Text
                  style={
                    selectedParticipantIds.length === 0
                      ? styles.filterPillTextActive
                      : styles.filterPillText
                  }
                >
                  {translate("board.filterParticipantAll")}
                </Text>
              </Pressable>
              {participantOptions.map((participant) => {
                const selected = selectedParticipantIds.includes(
                  participant.agentId,
                );
                return (
                  <Pressable
                    key={`participant-${participant.agentId}`}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: selected }}
                    accessibilityLabel={participant.fullLabel}
                    onPress={() =>
                      handleParticipantSelect(
                        selected
                          ? selectedParticipantIds.filter(
                              (id) => id !== participant.agentId,
                            )
                          : [...selectedParticipantIds, participant.agentId],
                      )
                    }
                    style={[
                      styles.filterPill,
                      styles.participantFilterPill,
                      selected ? styles.filterPillActive : null,
                    ]}
                    testID={`board-filter-participant-${participant.agentId}`}
                  >
                    <Icon
                      name={participant.iconName}
                      size={11}
                      color={
                        selected
                          ? theme.colors.accent
                          : theme.colors.foregroundMuted
                      }
                    />
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="tail"
                      style={[
                        selected
                          ? styles.filterPillTextActive
                          : styles.filterPillText,
                        styles.participantFilterLabel,
                      ]}
                    >
                      {participant.label}
                    </Text>
                    {participant.disambiguator ? (
                      <Text numberOfLines={1} style={styles.disambiguatorTag}>
                        {participant.disambiguator}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        ) : null}

        {/* Focus Member Banner */}
        {focusMemberDisplay ? (
          <View
            style={[styles.noticeBanner, styles.noticeBannerAccent]}
            testID="swarm-message-board-focus-banner"
          >
            <View style={styles.noticeContentRow}>
              <Icon name="Compass" size={13} color={theme.colors.accent} />
              <Text style={styles.noticeText}>
                {translate("board.filterFocusMemberBanner", {
                  member: focusMemberDisplay.fullLabel,
                })}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              onPress={handleClearFocus}
              style={styles.bannerActionButton}
              testID="swarm-message-board-clear-focus"
            >
              <Text style={styles.bannerActionText}>
                {translate("board.filterClearFocusAction")}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {/* Active Chips + Result Count + Reset */}
        <View style={styles.summaryBar}>
          <View style={styles.activeChipsRow}>
            <Text style={styles.mutedText} testID="swarm-message-board-result-count">
              {translate("board.resultCountSummary", {
                shown: filterResult.matchedCount,
                total: filterResult.totalCount,
              })}
            </Text>

            {participantFilterDisplay ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  updateFilter({
                    ...effectiveFilter,
                    participantAgentId: null,
                  })
                }
                style={styles.activeChip}
                testID="board-active-chip-participant"
              >
                <Text style={styles.activeChipText}>
                  {participantFilterDisplay.fullLabel}
                </Text>
                <Icon name="X" size={11} color={theme.colors.accent} />
              </Pressable>
            ) : null}

            {fromFilterDisplay ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  updateFilter({
                    ...effectiveFilter,
                    fromAgentId: null,
                  })
                }
                style={styles.activeChip}
                testID="board-active-chip-from"
              >
                <Text style={styles.activeChipText}>
                  {`${translate("board.filterFromLabel")}: ${fromFilterDisplay.fullLabel}`}
                </Text>
                <Icon name="X" size={11} color={theme.colors.accent} />
              </Pressable>
            ) : null}

            {toFilterDisplay ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  updateFilter({
                    ...effectiveFilter,
                    toAgentId: null,
                  })
                }
                style={styles.activeChip}
                testID="board-active-chip-to"
              >
                <Text style={styles.activeChipText}>
                  {`${translate("board.filterToLabel")}: ${toFilterDisplay.fullLabel}`}
                </Text>
                <Icon name="X" size={11} color={theme.colors.accent} />
              </Pressable>
            ) : null}

            {effectiveFilter.taskId ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  updateFilter({
                    ...effectiveFilter,
                    taskId: null,
                  })
                }
                style={styles.activeChip}
                testID="board-active-chip-task"
              >
                <Text style={styles.activeChipText}>
                  {`${translate("board.filterTaskLabel")}: ${effectiveFilter.taskId}`}
                </Text>
                <Icon name="X" size={11} color={theme.colors.accent} />
              </Pressable>
            ) : null}
          </View>

          {activeFilterCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={handleResetFilters}
              style={styles.resetButton}
              testID="swarm-message-board-reset-filters"
            >
              <Icon
                name="RotateCcw"
                size={11}
                color={theme.colors.foregroundMuted}
              />
              <Text style={styles.resetButtonText}>
                {translate("board.filterResetAction")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* 2. Legacy / Degraded Routes Notice */}
      {showLegacyBanner ? (
        <View
          style={[styles.noticeBanner, styles.noticeBannerWarning]}
          testID="swarm-message-board-legacy-banner"
        >
          <View style={styles.noticeContentRow}>
            <Icon name="Info" size={13} color={theme.colors.statusWarning} />
            <Text style={styles.noticeText}>
              {translate("dashboard.legacyServerLimitedNotice")}
            </Text>
          </View>
        </View>
      ) : showRoutesDegradedBanner ? (
        <View
          style={styles.noticeBanner}
          testID="swarm-message-board-routes-degraded-banner"
        >
          <View style={styles.noticeContentRow}>
            <Icon name="Info" size={13} color={theme.colors.foregroundMuted} />
            <Text style={styles.noticeText}>
              {translate("board.legacyRoutesLimitedNote")}
            </Text>
          </View>
        </View>
      ) : null}

      {/* 3. Jump Feedback Banner (Unfiltered / Out-of-Window / Invalid) */}
      {jumpBanner?.kind === "unfiltered" ? (
        <View
          style={[styles.noticeBanner, styles.noticeBannerAccent]}
          testID="swarm-message-board-jump-unfiltered-banner"
        >
          <View style={styles.noticeContentRow}>
            <Icon name="CornerDownRight" size={13} color={theme.colors.accent} />
            <Text style={styles.noticeText}>
              {translate("board.jumpClearedFiltersBanner", {
                revision: jumpBanner.revision ?? jumpBanner.messageId,
              })}
            </Text>
          </View>
          <View style={styles.noticeActionsRow}>
            <Pressable
              accessibilityRole="button"
              onPress={handleRestoreJumpFilter}
              style={styles.bannerActionButton}
              testID="swarm-message-board-restore-filters"
            >
              <Text style={styles.bannerActionText}>
                {translate("board.restoreFilterAction")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => setJumpBanner(null)}
              style={styles.clearIconButton}
              testID="swarm-message-board-dismiss-jump-banner"
            >
              <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>
      ) : jumpBanner?.kind === "out-of-window" ? (
        <View
          style={[styles.noticeBanner, styles.noticeBannerWarning]}
          testID="swarm-message-board-jump-out-of-window-banner"
        >
          <View style={styles.noticeContentRow}>
            <Icon
              name="AlertCircle"
              size={13}
              color={theme.colors.statusWarning}
            />
            <Text style={styles.noticeText}>
              {jumpBanner.revision !== null
                ? translate("board.outOfWindowNotice", {
                    revision: jumpBanner.revision,
                  })
                : translate("board.outOfWindowNoActivityNote")}
            </Text>
          </View>
          <View style={styles.noticeActionsRow}>
            {jumpBanner.activityEvent && onJumpToActivityEvent ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onJumpToActivityEvent(jumpBanner.activityEvent)}
                style={styles.bannerActionButton}
                testID="swarm-message-board-open-activity-clue"
              >
                <Text style={styles.bannerActionText}>
                  {translate("board.outOfWindowOpenActivityAction", {
                    seq: jumpBanner.activityEvent.seq,
                  })}
                </Text>
              </Pressable>
            ) : (
              <Text style={styles.mutedText}>
                {translate("board.outOfWindowNoActivityNote")}
              </Text>
            )}
            <Pressable
              accessibilityRole="button"
              onPress={() => setJumpBanner(null)}
              style={styles.clearIconButton}
              testID="swarm-message-board-dismiss-jump-banner"
            >
              <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>
      ) : jumpBanner?.kind === "invalid" ? (
        <View
          style={styles.noticeBanner}
          testID="swarm-message-board-jump-invalid-banner"
        >
          <View style={styles.noticeContentRow}>
            <Icon name="Info" size={13} color={theme.colors.foregroundMuted} />
            <Text style={styles.noticeText}>
              {translate("board.outOfWindowNoActivityNote")}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={() => setJumpBanner(null)}
            style={styles.clearIconButton}
            testID="swarm-message-board-dismiss-jump-banner"
          >
            <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}

      {/* 4. Message Feed or Empty States */}
      {index.entries.length === 0 ? (
        <View style={styles.stateCard} testID="swarm-message-board-empty">
          <Icon
            name="MessageSquare"
            size={20}
            color={theme.colors.foregroundMuted}
          />
          <Text style={styles.stateTitle}>{translate("board.emptyTitle")}</Text>
          <Text style={styles.stateBody}>{translate("board.emptyBody")}</Text>
        </View>
      ) : filterResult.items.length === 0 ? (
        <View
          style={styles.stateCard}
          testID="swarm-message-board-empty-filtered"
        >
          <Icon name="Search" size={20} color={theme.colors.foregroundMuted} />
          <Text style={styles.stateTitle}>
            {translate("board.emptyFilteredTitle")}
          </Text>
          <Text style={styles.stateBody}>
            {translate("board.emptyFilteredBody")}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={handleResetFilters}
            style={styles.bannerActionButton}
            testID="swarm-message-board-empty-reset"
          >
            <Text style={styles.bannerActionText}>
              {translate("board.filterResetAction")}
            </Text>
          </Pressable>
        </View>
      ) : (
        <View
          ref={listContainerRef}
          style={styles.messageList}
          onLayout={(event: LayoutChangeEvent) => {
            const y = event.nativeEvent.layout.y;
            if (!Number.isFinite(y)) return;
            listContainerOffsetYRef.current = {
              y,
              epoch: listLayoutEpochRef.current,
            };
            measuringListRequestRef.current = null;
            flushPendingScroll();
          }}
          testID="swarm-message-board-list"
        >
          {filterResult.items.map((entry) => {
            const presentation = buildBoardMessagePresentation(entry, {
              agentDisplayMap,
              roleKindByAgentId,
            });
            const isHighlighted = highlightState.messageId === entry.messageId;
            const isRecipientsExpanded = expandedRecipientIds.has(
              entry.messageId,
            );
            const displayedRecipients = isRecipientsExpanded
              ? presentation.recipients
              : presentation.visibleRecipients;
            const canExpandLocalRecipients =
              presentation.recipients.length >
              presentation.visibleRecipients.length;
            const showOverflowBadge =
              !isRecipientsExpanded && presentation.hiddenRecipientCount > 0;
            const showTruncatedNote =
              presentation.recipientsTruncated &&
              presentation.truncatedRecipientCount > 0;

            const kindPillStyle = presentation.isBlocker
              ? styles.pillDanger
              : presentation.kind === "evidence"
                ? styles.pillSuccess
                : presentation.kind === "mention"
                  ? styles.pillWarning
                  : presentation.isContract
                    ? styles.pillAccent
                    : styles.pillMuted;

            const kindTextStyle = presentation.isBlocker
              ? styles.pillTextDanger
              : presentation.kind === "evidence"
                ? styles.pillTextSuccess
                : presentation.kind === "mention"
                  ? styles.pillTextWarning
                  : presentation.isContract
                    ? styles.pillTextAccent
                    : styles.pillTextMuted;

            const kindLabelKey =
              KIND_LABEL_KEY[
                presentation.kind as BoardMessageKindFilter
              ] ?? "board.filterKindFinding";

            const bodyTokens =
              !presentation.isPrivatePlaceholder && presentation.displayBody
                ? tokenizeBoardReferences(
                    presentation.displayBody,
                    index.knownTaskIds,
                  )
                : [];

            const showSourceTaskPill = Boolean(
              presentation.sourceTaskId &&
                presentation.sourceTaskId !== presentation.targetTaskId,
            );
            const showTargetTaskPill = Boolean(presentation.targetTaskId);
            const showContractPill = Boolean(presentation.contractKey);

            return (
              <View
                key={entry.messageId}
                ref={(node: View | null) => {
                  if (node) {
                    cardRefs.current.set(entry.messageId, node);
                  } else {
                    cardRefs.current.delete(entry.messageId);
                  }
                }}
                onLayout={(event: LayoutChangeEvent) => {
                  const y = event.nativeEvent.layout.y;
                  if (!Number.isFinite(y)) return;
                  cardOffsetYRef.current.set(entry.messageId, y);
                  measuringCardRequestsRef.current.delete(entry.messageId);
                  if (pendingScrollMessageIdRef.current === entry.messageId) {
                    flushPendingScroll();
                  }
                }}
                style={[
                  styles.messageCard,
                  presentation.isBlocker ? styles.messageCardBlocker : null,
                  presentation.isContract ? styles.messageCardContract : null,
                  isHighlighted ? styles.messageCardHighlighted : null,
                ]}
                testID={`board-message-card-${entry.messageId}`}
              >
                {/* Header Row: Sender -> Recipients + Kind + #N + HH:mm */}
                <View style={styles.cardHeader}>
                  <View style={styles.routeCluster}>
                    {renderParticipantChip(presentation.from, "from")}
                    <Text style={styles.arrowText}>→</Text>

                    {presentation.isAnnouncement ? (
                      <View
                        style={[styles.pill, styles.pillAccent]}
                        testID={`board-announcement-badge-${entry.messageId}`}
                      >
                        <Icon
                          name="Megaphone"
                          size={10}
                          color={theme.colors.accent}
                        />
                        <Text style={styles.pillTextAccent}>
                          {translate("board.announcementBadge")}
                        </Text>
                      </View>
                    ) : displayedRecipients.length > 0 ? (
                      <>
                        {displayedRecipients.map((recipient) =>
                          renderParticipantChip(
                            recipient,
                            `to-${entry.messageId}`,
                          ),
                        )}
                        {showOverflowBadge ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={translate(
                              "board.recipientsExpandAction",
                              { count: presentation.totalRecipientCount },
                            )}
                            onPress={() => {
                              if (canExpandLocalRecipients) {
                                toggleExpandedRecipients(entry.messageId);
                              }
                            }}
                            style={[styles.pill, styles.pillAccent]}
                            testID={`board-recipients-expand-${entry.messageId}`}
                          >
                            <Text style={styles.pillTextAccent}>
                              {translate("board.recipientsOverflowBadge", {
                                count: presentation.hiddenRecipientCount,
                              })}
                            </Text>
                          </Pressable>
                        ) : null}
                        {isRecipientsExpanded && canExpandLocalRecipients ? (
                          <Pressable
                            accessibilityRole="button"
                            onPress={() =>
                              toggleExpandedRecipients(entry.messageId)
                            }
                            style={[styles.pill, styles.pillMuted]}
                            testID={`board-recipients-collapse-${entry.messageId}`}
                          >
                            <Text style={styles.pillTextMuted}>
                              {translate("board.recipientsCollapseAction")}
                            </Text>
                          </Pressable>
                        ) : null}
                      </>
                    ) : presentation.toRoleId ? (
                      <View style={[styles.pill, styles.pillMuted]}>
                        <Text style={styles.pillTextMuted}>
                          {translate("board.roleTargetLabel", {
                            role: presentation.toRoleId,
                          })}
                        </Text>
                      </View>
                    ) : presentation.targetTaskId ? (
                      <View style={[styles.pill, styles.pillAccent]}>
                        <Text style={styles.pillTextAccent}>
                          {translate("board.targetTaskBadge", {
                            taskId: presentation.targetTaskId,
                          })}
                        </Text>
                      </View>
                    ) : (
                      <View style={[styles.pill, styles.pillMuted]}>
                        <Text style={styles.pillTextMuted}>
                          {translate("collaboration.messageBroadcast")}
                        </Text>
                      </View>
                    )}
                  </View>

                  <View style={styles.metaCluster}>
                    <View style={[styles.pill, kindPillStyle]}>
                      {presentation.isBlocker ? (
                        <Icon
                          name="AlertTriangle"
                          size={10}
                          color={theme.colors.statusDanger}
                        />
                      ) : null}
                      <Text style={kindTextStyle}>{translate(kindLabelKey)}</Text>
                    </View>
                    <Text
                      style={styles.numberLabel}
                      testID={`board-message-number-${entry.messageId}`}
                    >
                      {presentation.revision !== null
                        ? translate("board.messageNumber", {
                            revision: presentation.revision,
                          })
                        : presentation.fallbackIdLabel}
                    </Text>
                    {presentation.timeLabel ? (
                      <Text
                        style={styles.timeLabel}
                        testID={`board-message-time-${entry.messageId}`}
                      >
                        {presentation.timeLabel}
                      </Text>
                    ) : null}
                  </View>
                </View>

                {/* Truncated Recipients Server Note */}
                {showTruncatedNote ? (
                  <Text
                    style={styles.mutedText}
                    testID={`board-recipients-truncated-${entry.messageId}`}
                  >
                    {translate("board.recipientsTruncatedNote", {
                      count: presentation.truncatedRecipientCount,
                    })}
                  </Text>
                ) : null}

                {/* Body: Private Placeholder OR Tokenized Public Text */}
                {presentation.isPrivatePlaceholder ? (
                  <View
                    style={styles.privatePlaceholderBox}
                    testID={`board-message-private-${entry.messageId}`}
                  >
                    <Icon
                      name="Lock"
                      size={12}
                      color={theme.colors.foregroundMuted}
                    />
                    <Text style={styles.privatePlaceholderText}>
                      {translate("board.privateMessagePlaceholder")}
                    </Text>
                  </View>
                ) : (
                  <Text
                    style={styles.bodyText}
                    testID={`board-message-body-${entry.messageId}`}
                  >
                    {bodyTokens.map((token, idx) => {
                      if (token.kind === "text") {
                        return (
                          <Text key={`txt-${idx}`}>{token.raw}</Text>
                        );
                      }
                      if (token.kind === "message") {
                        const targetEntry = index.byRevision.get(
                          token.revision,
                        );
                        if (
                          targetEntry &&
                          (targetEntry.isPrivate ||
                            targetEntry.isPrivatePlaceholder)
                        ) {
                          return (
                            <Text key={`msgref-private-${idx}-${token.revision}`}>
                              {token.raw}
                            </Text>
                          );
                        }
                        return (
                          <Text
                            key={`msgref-${idx}-${token.revision}`}
                            accessibilityRole="link"
                            accessibilityLabel={translate(
                              "board.jumpToMessageHint",
                              { revision: token.revision },
                            )}
                            onPress={() =>
                              handleJumpToReference({
                                kind: "message",
                                revision: token.revision,
                              })
                            }
                            style={styles.inlineReferenceLink}
                            testID={`board-ref-message-${entry.messageId}-${token.revision}`}
                          >
                            {token.raw}
                          </Text>
                        );
                      }
                      return (
                        <Text
                          key={`taskref-${idx}-${token.taskId}`}
                          accessibilityRole="link"
                          onPress={() => handleTaskPress(token.taskId)}
                          style={styles.inlineReferenceLink}
                          testID={`board-ref-task-${entry.messageId}-${token.taskId}`}
                        >
                          {token.raw}
                        </Text>
                      );
                    })}
                  </Text>
                )}

                {/* Footer Row: Source Task / Target Task / Contract Pills */}
                {showSourceTaskPill || showTargetTaskPill || showContractPill ? (
                  <View style={styles.footerRow}>
                    {showSourceTaskPill && presentation.sourceTaskId ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          handleTaskPress(presentation.sourceTaskId!)
                        }
                        style={[styles.pill, styles.pillMuted]}
                        testID={`board-source-task-${entry.messageId}-${presentation.sourceTaskId}`}
                      >
                        <Icon
                          name="Tag"
                          size={10}
                          color={theme.colors.foregroundMuted}
                        />
                        <Text style={styles.pillTextMuted}>
                          {translate("board.sourceTaskBadge", {
                            taskId: presentation.sourceTaskId,
                          })}
                        </Text>
                      </Pressable>
                    ) : null}
                    {showSourceTaskPill && presentation.sourceTaskId
                      ? renderTaskCounts(
                          presentation.sourceTaskId,
                          entry.messageId,
                        )
                      : null}

                    {showTargetTaskPill && presentation.targetTaskId ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          handleTaskPress(presentation.targetTaskId!)
                        }
                        style={[styles.pill, styles.pillAccent]}
                        testID={`board-target-task-${entry.messageId}-${presentation.targetTaskId}`}
                      >
                        <Icon
                          name="CornerDownRight"
                          size={10}
                          color={theme.colors.accent}
                        />
                        <Text style={styles.pillTextAccent}>
                          {translate("board.targetTaskBadge", {
                            taskId: presentation.targetTaskId,
                          })}
                        </Text>
                      </Pressable>
                    ) : null}
                    {showTargetTaskPill && presentation.targetTaskId
                      ? renderTaskCounts(
                          presentation.targetTaskId,
                          entry.messageId,
                        )
                      : null}

                    {showContractPill && presentation.contractKey ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          onJumpToContract?.(
                            presentation.contractKey!,
                            presentation.contractVersion,
                          )
                        }
                        style={[styles.pill, styles.pillAccent]}
                        testID={`board-contract-${entry.messageId}-${presentation.contractKey}`}
                      >
                        <Icon
                          name="FileText"
                          size={10}
                          color={theme.colors.accent}
                        />
                        <Text style={styles.pillTextAccent}>
                          {presentation.contractVersion !== null
                            ? translate("board.contractBadge", {
                                contractKey: presentation.contractKey,
                                version: presentation.contractVersion,
                              })
                            : translate("board.contractKeyOnlyBadge", {
                                contractKey: presentation.contractKey,
                              })}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {/* 5. Bottom Window Transition for Older Activity Events */}
      {hasMoreOlder && onJumpToActivityEvent ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => onJumpToActivityEvent(null)}
          style={styles.olderFooterButton}
          testID="swarm-message-board-load-older"
        >
          <Icon name="History" size={14} color={theme.colors.accent} />
          <Text style={styles.olderFooterText}>
            {translate("events.loadOlderAction")}
          </Text>
        </Pressable>
      ) : null}
    </>
  );

  if (!scrollable) {
    return (
      <View ref={boardRootRef} style={styles.root} testID="swarm-message-board">
        {content}
      </View>
    );
  }

  return (
    <ScrollView
      ref={scrollViewRef}
      style={styles.root}
      contentContainerStyle={styles.scrollContent}
      testID="swarm-message-board"
    >
      <View
        ref={boardRootRef}
        style={styles.scrollInner}
        testID="swarm-message-board-scroll-content"
      >
        {content}
      </View>
    </ScrollView>
  );
}
