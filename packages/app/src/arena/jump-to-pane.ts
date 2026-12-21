import type { ArenaSide } from "@getpaseo/protocol/arena/rpc-schemas";

/**
 * A request to bring a side's pane to its latest content, announced to the pane itself.
 *
 * The decision pill and the pane sit in different halves of the chat (`agent-panel.tsx` vs.
 * `battle-view.tsx`), so this is the same cross-half signal shape as `reply-sent.ts`.
 */
type ArenaJumpToPaneListener = () => void;

const listenersByTurnAndSide = new Map<string, ArenaJumpToPaneListener>();

function key(turnId: string, side: ArenaSide): string {
  return `${turnId}:${side}`;
}

export function announceArenaJumpToPane(turnId: string, side: ArenaSide): void {
  listenersByTurnAndSide.get(key(turnId, side))?.();
}

export function subscribeArenaJumpToPane(
  turnId: string,
  side: ArenaSide,
  listener: ArenaJumpToPaneListener,
): () => void {
  listenersByTurnAndSide.set(key(turnId, side), listener);
  return () => {
    if (listenersByTurnAndSide.get(key(turnId, side)) === listener) {
      listenersByTurnAndSide.delete(key(turnId, side));
    }
  };
}
