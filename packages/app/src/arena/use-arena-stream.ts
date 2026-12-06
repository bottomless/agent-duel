import { useRetainedPanelActive } from "@/components/retained-panel";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { useReplicaQuery } from "@/data/query";
import { useSessionStore } from "@/stores/session-store";
import { arenaSubscription } from "./stream-subscription";

const listenNothing = () => () => {};
// A closed chat's snapshot, often megabytes, leaves memory this long after its last viewer goes.
// Opening the chat subscribes again and gets a fresh one, so this only decides whether the old copy
// shows while it loads. A closed workspace stays mounted in the deck for ten minutes first.
const SNAPSHOT_GC_TIME_MS = 10 * 60_000;
const noError = () => null;
const PUSH_EVENT = "arena.stream.update";
const NO_CHANGE_PROPS: [] = [];
const UPDATED_AT: ["dataUpdatedAt"] = ["dataUpdatedAt"];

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
    gcTime: SNAPSHOT_GC_TIME_MS,
    // An observer's options become the query's own, so this stays off for every observer: a
    // deep comparison of each packet's snapshot costs more than the renders it would save.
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

/**
 * When the chat's stream last published. It renders the caller again for a packet only while
 * `watch` is on.
 */
export function useArenaSessionUpdatedAt(serverId: string, agentId: string, watch: boolean) {
  return useReplicaQuery<ArenaSnapshot>({
    queryKey: arenaStreamQueryKey(serverId, agentId),
    pushEvent: PUSH_EVENT,
    enabled: false,
    structuralSharing: false,
    notifyOnChangeProps: watch ? UPDATED_AT : NO_CHANGE_PROPS,
  }).dataUpdatedAt;
}
