import { useRetainedPanelActive } from "@/components/retained-panel";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { useReplicaQuery } from "@/data/query";
import { useSessionStore } from "@/stores/session-store";
import { retireClosedArenaSnapshots } from "./snapshot-retention";
import { arenaSubscription } from "./stream-subscription";

const listenNothing = () => () => {};
const noError = () => null;
const PUSH_EVENT = "arena.stream.update";

function arenaStreamQueryKey(serverId: string, agentId: string, turnId?: string): QueryKey {
  return turnId
    ? ["arena", "turn", serverId, agentId, turnId]
    : ["arena", "session", serverId, agentId];
}

/**
 * Keeps the chat's stream, or one turn's, open while the panel is active, and reports its error.
 * Each caller holds the stream itself, so it stays open while any of them is mounted.
 */
export function useArenaStreamConnection(serverId: string, agentId: string, turnId?: string) {
  const queryClient = useQueryClient();
  const active = useRetainedPanelActive();
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.arena === true,
  );
  const subscription = useMemo(
    () =>
      active && client && supported && agentId
        ? arenaSubscription(
            queryClient,
            client,
            agentId,
            turnId ? { kind: "turn", turnId } : { kind: "current" },
            arenaStreamQueryKey(serverId, agentId, turnId),
          )
        : null,
    [queryClient, client, supported, serverId, agentId, turnId, active],
  );
  useEffect(() => subscription?.retain(), [subscription]);
  useEffect(() => retireClosedArenaSnapshots(queryClient), [queryClient]);
  const error = useSyncExternalStore(
    subscription?.listen ?? listenNothing,
    subscription?.getError ?? noError,
    noError,
  );
  return { client, supported, subscription, error };
}

/**
 * The stream's snapshot, or what `select` makes of it. A caller renders again only when that
 * result changes, so a selector that returns the same value across a packet keeps it out.
 */
export function useArenaStream<TData = ArenaSnapshot>(
  serverId: string,
  agentId: string,
  turnId?: string,
  select?: (snapshot: ArenaSnapshot) => TData,
) {
  const { client, supported, subscription, error } = useArenaStreamConnection(
    serverId,
    agentId,
    turnId,
  );
  const query = useReplicaQuery<ArenaSnapshot, Error, TData>({
    queryKey: arenaStreamQueryKey(serverId, agentId, turnId),
    pushEvent: PUSH_EVENT,
    enabled: false,
    // An observer's options become the query's own, so this stays off for every observer. Writers
    // keep unchanged objects by ID (reconcileArenaSnapshot); comparing here would walk the whole
    // battle on every packet and match messages by position.
    structuralSharing: false,
    ...(select ? { select } : {}),
  });
  // Read `data` alone: Query renders a caller again when any field it read changes, and every
  // packet changes `dataUpdatedAt`.
  const data = query.data;
  return {
    data,
    client,
    supported,
    subscription,
    error,
    isError: Boolean(error),
    isLoading: Boolean(subscription) && data === undefined && !error,
    refetch: subscription?.refresh ?? (() => Promise.resolve({ isError: true })),
  };
}
