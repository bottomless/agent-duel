import { isDeepStrictEqual } from "node:util";
import { limitAgentTimelineItemContent } from "../agent/agent-timeline-content.js";
import type { AgentTimelineRow } from "../agent/agent-timeline-store-types.js";
import type { AgentStreamEvent } from "../agent/agent-sdk-types.js";
import type { ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";

interface Running {
  key: string;
  winners: readonly string[];
  promise: Promise<void>;
  abort: AbortController;
}

interface Hydration {
  /** Every winner a finished load has covered, including ones a later rewind took out. */
  loaded: Set<string>;
  running?: Running;
}

// The active agent is shared across windows and released on close. Window-local
// caches would rebuild and broadcast the same canonical history once per subscriber.
const agents = new WeakMap<object, Hydration>();

export async function hydrateArenaWinner(
  owner: object,
  snapshot: ArenaSnapshot,
  hydrate: (signal: AbortSignal) => Promise<void>,
  supersedeAfterMs: number,
): Promise<void> {
  if (snapshot.chat.status !== "ready" && !parkedAfterGraft(snapshot)) return;
  // Tell winners apart by identity, not by their place in the history or `turn.index`: a rewind
  // takes turns out, so the next winner can sit lower than one already loaded, and a fork's own
  // turns number from 0 again.
  const winners = snapshot.history.flatMap((turn) => {
    const side = turn.appliedSide ?? turn.resolution?.appliedSide;
    if (side === undefined) return [];
    return JSON.stringify([
      snapshot.chat.id,
      snapshot.chat.canonicalSessionID,
      turn.id,
      side,
      turn.canonicalUserMessageID,
    ]);
  });
  const key = winners.at(-1);
  if (key === undefined) return;
  let state = agents.get(owner);
  if (!state) {
    state = { loaded: new Set() };
    agents.set(owner, state);
  }
  while (state.running) {
    const running = state.running;
    if (running.key === key) return running.promise;
    if (state.loaded.has(key) || running.winners.includes(key)) {
      // An older winner never takes over from a newer one; its caller bounds its own wait.
      await running.promise.catch(() => {});
      continue;
    }
    // A failed earlier winner must not prevent a newer canonical version from loading, and one
    // that never settles must not hold it: a load reads the chat's whole current history, so it
    // brings the older winner too, unless a rewind took it out.
    const settled = await settlesWithin(running.promise, supersedeAfterMs);
    if (!settled && state.running === running) {
      running.abort.abort();
      state.running = undefined;
    }
  }
  if (state.loaded.has(key)) return;
  const current = state;
  const abort = new AbortController();
  const promise = Promise.resolve()
    .then(() => hydrate(abort.signal))
    .then(() => {
      if (!abort.signal.aborted) winners.forEach((winner) => current.loaded.add(winner));
      return undefined;
    })
    .finally(() => {
      if (current.running?.abort === abort) current.running = undefined;
    });
  current.running = { key, winners, promise, abort };
  return promise;
}

/**
 * A winner whose apply is parked on the developer's answer. The engine finishes copying its
 * transcript before it parks (`settleGraft`) and the copy stays whatever the answer is, so the
 * chat shows the battle's prompt and kept answer while the review stands. Until then the chat
 * is still `battle_active`, and waiting for `ready` hid both above the review.
 */
function parkedAfterGraft(snapshot: ArenaSnapshot): boolean {
  const turn = snapshot.turn;
  if (snapshot.chat.status !== "battle_active" || turn?.state !== "application_failed")
    return false;
  return snapshot.history.some(
    (item) => item.id === turn.id && item.canonicalLastMessageID !== undefined,
  );
}

async function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function isArenaTimelinePrefix(
  rows: readonly AgentTimelineRow[],
  history: readonly Extract<AgentStreamEvent, { type: "timeline" }>[],
): boolean {
  return (
    rows.length > 0 &&
    rows.length <= history.length &&
    rows.every((row, index) => {
      const event = history[index];
      return (
        row.seq === index + 1 &&
        row.providerMessageId === undefined &&
        row.timestamp === event.timestamp &&
        isDeepStrictEqual(row.item, limitAgentTimelineItemContent(event.item))
      );
    })
  );
}
