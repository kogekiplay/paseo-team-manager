// The one place in client/ that reads what only a browser has. The same code also runs in the
// native apps, so nothing here may count on it being there.

export interface AppStateSubscriptionLike {
  readonly remove?: () => void;
}

export interface AppStateLike {
  readonly currentState?: string;
  readonly addEventListener?: (
    type: "change",
    listener: (nextAppState: string) => void,
  ) => AppStateSubscriptionLike | void;
}

export interface VisibilityRefreshTarget {
  readonly document?: {
    readonly visibilityState?: string;
    readonly addEventListener?: (type: string, listener: () => void) => void;
    readonly removeEventListener?: (
      type: string,
      listener: () => void,
    ) => void;
  };
  readonly window?: {
    readonly addEventListener?: (type: string, listener: () => void) => void;
    readonly removeEventListener?: (
      type: string,
      listener: () => void,
    ) => void;
  };
  readonly appState?: AppStateLike;
}

/** Whether the page is out of sight. A native app has no page, so there it never is. */
export function isPageHidden(env: VisibilityRefreshTarget): boolean {
  return env.document?.visibilityState === "hidden";
}

function isAppStateBackgrounded(state: string | undefined): boolean {
  return state === "background" || state === "inactive";
}

export function createAppStateTracker(appState: AppStateLike | undefined): {
  readonly hasListenerSupport: boolean;
  readonly recordPush: (nextState: string) => void;
  readonly isBackgrounded: () => boolean;
} {
  const hasListenerSupport = typeof appState?.addEventListener === "function";
  let pushedState: string | undefined = undefined;
  let currentStateAtLastPush: string | undefined = undefined;

  return {
    hasListenerSupport,
    recordPush(nextState: string) {
      pushedState = nextState;
      currentStateAtLastPush = appState?.currentState;
    },
    isBackgrounded() {
      const liveState = appState?.currentState;
      if (!hasListenerSupport || pushedState === undefined) {
        return isAppStateBackgrounded(liveState);
      }
      if (liveState !== undefined && liveState !== currentStateAtLastPush) {
        return isAppStateBackgrounded(liveState);
      }
      return isAppStateBackgrounded(pushedState);
    },
  };
}

export function subscribeSwarmVisibilityRefresh(
  onRefresh: () => void,
  env: VisibilityRefreshTarget = globalThis as unknown as VisibilityRefreshTarget,
  options?: {
    readonly onHide?: () => void;
    readonly appState?: AppStateLike;
    readonly onAppStateChange?: (nextState: string) => void;
  },
): () => void {
  const doc = env.document;
  const win = env.window;
  const appState = options?.appState ?? env.appState;
  const appStateTracker = createAppStateTracker(appState);

  const handleVisibilityChange = () => {
    if (doc?.visibilityState === "hidden") {
      options?.onHide?.();
      return;
    }
    if (
      !appStateTracker.isBackgrounded() &&
      (!doc ||
        doc.visibilityState === undefined ||
        doc.visibilityState === "visible")
    ) {
      onRefresh();
    }
  };
  const handleFocus = () => {
    if (doc?.visibilityState === "hidden" || appStateTracker.isBackgrounded()) {
      return;
    }
    onRefresh();
  };
  const handleAppStateChange = (nextState: string) => {
    appStateTracker.recordPush(nextState);
    options?.onAppStateChange?.(nextState);
    if (isAppStateBackgrounded(nextState)) {
      options?.onHide?.();
      return;
    }
    if (nextState === "active") {
      if (doc?.visibilityState === "hidden") {
        return;
      }
      onRefresh();
    }
  };

  doc?.addEventListener?.("visibilitychange", handleVisibilityChange);
  win?.addEventListener?.("focus", handleFocus);
  const appStateSubscription = appStateTracker.hasListenerSupport
    ? appState?.addEventListener?.("change", handleAppStateChange)
    : undefined;

  return () => {
    doc?.removeEventListener?.("visibilitychange", handleVisibilityChange);
    win?.removeEventListener?.("focus", handleFocus);
    appStateSubscription?.remove?.();
  };
}
