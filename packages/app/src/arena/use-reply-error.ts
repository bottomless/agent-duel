import { useMemo } from "react";
import { createStore } from "zustand/vanilla";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";

// The decision bar replaces the composer while the last side finishes. A refused
// steer needs to stay with the draft through that gap, and expire with the turn.
export function useArenaReplyError(turn: ArenaSnapshot["turn"]) {
  const replying =
    turn?.state === "running" || turn?.state === "finalizing" || turn?.state === "awaiting_vote";
  const turnId = replying && !turn.spendingLimit ? turn.id : undefined;
  return useMemo(() => (turnId ? createStore<string | null>(() => null) : undefined), [turnId]);
}
