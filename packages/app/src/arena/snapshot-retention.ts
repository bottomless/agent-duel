import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import { useArenaShownBattleStore } from "./shown-battle";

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
 * Whether `query` is the battle its chat shows while the chat's own snapshot is cached. Newer tabs
 * in a pane unmount the chat's tab, and the shown battle's pane with it, while the workspace stays
 * open and keeps the chat's snapshot; going back to the tab draws the battle again.
 */
function shownByCachedChat(queryClient: QueryClient, query: Query): boolean {
  const [, kind, serverId, agentId, turnId] = query.queryKey;
  if (kind !== "turn" || typeof agentId !== "string") return false;
  if (useArenaShownBattleStore.getState().byAgent[agentId] !== turnId) return false;
  return queryClient.getQueryData(["arena", "session", serverId, agentId]) !== undefined;
}

/**
 * Drops a chat's or shown battle's snapshot once no pane has read it for `ARENA_SNAPSHOT_RETAIN_MS`.
 * A battle its chat still shows waits for the chat's snapshot to go first.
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
  const kept = (query: Query) =>
    query.getObserversCount() > 0 || shownByCachedChat(queryClient, query);
  const retire = (query: Query) => {
    if (timers.has(query) || kept(query)) return;
    timers.set(
      query,
      setTimeout(() => {
        timers.delete(query);
        if (!kept(query)) cache.remove(query);
      }, ARENA_SNAPSHOT_RETAIN_MS),
    );
  };
  // Hiding a battle, or the chat's snapshot going, leaves an unread battle to retire as usual.
  const retireBattles = () => {
    for (const query of cache.getAll())
      if (query.queryKey[0] === "arena" && query.queryKey[1] === "turn") retire(query);
  };
  useArenaShownBattleStore.subscribe(retireBattles);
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
    if (event.type === "observerRemoved") retire(query);
    else if (event.type === "removed" && query.queryKey[1] === "session") retireBattles();
  });
}
