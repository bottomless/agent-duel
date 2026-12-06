import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * How long a closed chat's or shown battle's snapshot stays cached, so reopening it soon draws at
 * once. A workspace the user left stays mounted for minutes on its own
 * (`WORKSPACE_DECK_INACTIVE_TTL_MS`), so this only has to bridge a pane closing and reopening.
 */
export const ARENA_SNAPSHOT_RETAIN_MS = 60_000;

const retiring = new WeakSet<QueryClient>();

function isArenaSnapshotKey(key: QueryKey): boolean {
  return key[0] === "arena" && (key[1] === "session" || key[1] === "turn");
}

/**
 * Drops a chat's or shown battle's snapshot once no pane has read it for `ARENA_SNAPSHOT_RETAIN_MS`.
 *
 * They are replica queries, which React Query never collects (`replicaQueryOptions`), so every chat
 * and battle opened since the window started stayed in memory, each a whole battle. A pane cannot
 * lower that: React Query only ever raises a query's gcTime. The cache's observer events show when
 * the last pane leaves, and a pane in a hidden workspace still observes, so it keeps its snapshot.
 */
export function retireClosedArenaSnapshots(queryClient: QueryClient): void {
  if (retiring.has(queryClient)) return;
  retiring.add(queryClient);
  const cache = queryClient.getQueryCache();
  const timers = new Map<Query, ReturnType<typeof setTimeout>>();
  cache.subscribe((event) => {
    if (
      event.type !== "observerAdded" &&
      event.type !== "observerRemoved" &&
      event.type !== "removed"
    )
      return;
    const { query } = event;
    if (!isArenaSnapshotKey(query.queryKey)) return;
    clearTimeout(timers.get(query));
    timers.delete(query);
    if (event.type !== "observerRemoved" || query.getObserversCount() > 0) return;
    timers.set(
      query,
      setTimeout(() => {
        timers.delete(query);
        if (query.getObserversCount() === 0) cache.remove(query);
      }, ARENA_SNAPSHOT_RETAIN_MS),
    );
  });
}
