import { useMemo, useSyncExternalStore } from "react";
import { createKeeper } from "./stable-data.ts";
import {
  EMPTY_SWARM_ACTIVITY_SNAPSHOT,
  type SwarmActivityController,
  type SwarmActivitySnapshot,
} from "./swarm-activity-store.ts";

/** Times that every answer of the server has anew, and that the dashboard never shows. */
const UNSHOWN_TIMES: ReadonlySet<string> = new Set([
  "snapshotUpdatedAtMs",
  "evaluatedAtMs",
  "elapsedMs",
]);

const subscribeToNothing = () => () => {};

/**
 * Returns what `select` takes from the activity store. The component renders again
 * only when that says something new, and parts that have not changed stay the same
 * objects. Always pass the same `select` function.
 */
export function useSwarmActivity<Selected>(
  controller: SwarmActivityController | null,
  select: (snapshot: SwarmActivitySnapshot) => Selected,
): Selected {
  const read = useMemo(() => {
    const keep = createKeeper<Selected>(UNSHOWN_TIMES);
    return () =>
      keep(select(controller?.getSnapshot() ?? EMPTY_SWARM_ACTIVITY_SNAPSHOT));
  }, [controller, select]);
  return useSyncExternalStore(
    controller?.subscribe ?? subscribeToNothing,
    read,
  );
}
