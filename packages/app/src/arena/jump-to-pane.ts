import type { ArenaSide } from "@getpaseo/protocol/arena/rpc-schemas";

/**
 * A request to bring a side's pane, at its latest content, into view.
 *
 * The decision pill and the panes sit in different halves of the chat (`agent-panel.tsx` vs.
 * `battle-view.tsx`), so this is the same cross-half signal shape as `reply-sent.ts`. Two places
 * hear it: the pane scrolls its own thread, and the panes scroll the chat.
 */
type ArenaJumpToPaneListener = (side: ArenaSide) => void;

const listenersByTurn = new Map<string, Set<ArenaJumpToPaneListener>>();

export function announceArenaJumpToPane(turnId: string, side: ArenaSide): void {
  for (const listener of listenersByTurn.get(turnId) ?? []) listener(side);
}

export function subscribeArenaJumpToPane(
  turnId: string,
  listener: ArenaJumpToPaneListener,
): () => void {
  const listeners = listenersByTurn.get(turnId) ?? new Set<ArenaJumpToPaneListener>();
  listenersByTurn.set(turnId, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByTurn.delete(turnId);
  };
}
