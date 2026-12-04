import { useEffect, useRef } from "react";
import {
  ARENA_REVIEW_FLUSH_LIMIT,
  type ArenaReviewEvent,
} from "@getpaseo/protocol/arena/rpc-schemas";
import { isWeb } from "@/constants/platform";
import { useSessionStore } from "@/stores/session-store";
import { useArenaDiffLayoutStore } from "./diff-layout";
import { useArenaReviewStore, type ArenaReviewState } from "./review-state";

/**
 * What a voter did while reviewing, observed rather than instrumented. Every
 * event here is a transition in state the card already holds, so the review
 * components carry no telemetry and the taxonomy lives in this one file.
 *
 * Scroll depth and vote hover are not state anywhere, so they are the two read off
 * the DOM below rather than observed on the store. The vote itself is deliberately absent:
 * `turns.voteAt` records it already. See [analytics](../../../../docs/analytics.md).
 */

const FLUSH_INTERVAL_MS = 15_000;
// What the reader does to scroll, and how long after it a scroll is still theirs: a keyed or
// flung scroll eases on for a moment after the input that started it. One second is a guess.
const READER_INPUTS = ["wheel", "touchmove", "keydown", "pointermove"] as const;
const READER_SCROLL_MS = 1000;
const SCROLL_KEYS = new Set([" ", "PageDown", "PageUp", "ArrowDown", "ArrowUp", "Home", "End"]);
// A failed flush is retried, so the buffer has to have a ceiling. Past this the
// oldest events go: a truncated review is worth more than an unbounded buffer.
const BUFFER_LIMIT = ARENA_REVIEW_FLUSH_LIMIT * 2;

type Distribute<T> = T extends unknown
  ? Omit<T, "id" | "mountId" | "offsetMs" | "clientAtMs">
  : never;

/** An event before the envelope the sink stamps onto it. */
export type ArenaReviewSignal = Distribute<ArenaReviewEvent>;

interface ArenaReviewSink {
  push: (signal: ArenaReviewSignal) => void;
  /** Whether both sides have finished. Call it at once and on every change. */
  settled: (settled: boolean) => void;
  flush: () => void;
  dispose: () => void;
}

function eventId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function createSink(send: (events: ArenaReviewEvent[]) => Promise<unknown>): ArenaReviewSink {
  // The reference every offset is measured from. Dwell comes from these, never
  // from the wall clock, which a skewed client makes useless. Both are per
  // mount: a card mounted twice produces two timelines, and `mountId` is what
  // stops the rollup interleaving them.
  const startedAt = Date.now();
  const mountId = eventId();
  let buffer: ArenaReviewEvent[] = [];
  let inFlight = false;
  // The first report decides: a card that opened on one finished side says so,
  // and says again when the other finishes. One opened after both says neither.
  let phase: "unknown" | "waiting" | "settled" = "unknown";

  const flush = () => {
    if (inFlight || buffer.length === 0) return;
    const batch = buffer.slice(0, ARENA_REVIEW_FLUSH_LIMIT);
    buffer = buffer.slice(batch.length);
    inFlight = true;
    void send(batch)
      .catch(() => {
        // Telemetry never surfaces an error and never blocks a decision. Put the
        // batch back so a dropped connection does not silently bias the set
        // toward voters with good ones.
        buffer = [...batch, ...buffer].slice(-BUFFER_LIMIT);
      })
      .finally(() => {
        inFlight = false;
      });
  };

  const push = (signal: ArenaReviewSignal) => {
    const at = Date.now();
    buffer.push({ ...signal, id: eventId(), mountId, offsetMs: at - startedAt, clientAtMs: at });
    if (buffer.length > BUFFER_LIMIT) buffer = buffer.slice(-BUFFER_LIMIT);
  };

  return {
    push,
    settled: (settled) => {
      if (phase === "unknown") {
        phase = settled ? "settled" : "waiting";
        if (!settled) push({ type: "battle.waiting" });
      } else if (phase === "waiting" && settled) {
        phase = "settled";
        push({ type: "battle.settled" });
      }
    },
    flush,
    dispose: () => {
      flush();
      buffer = [];
    },
  };
}

function reviewState(byTurn: Record<string, ArenaReviewState>, turnId: string): ArenaReviewState {
  return byTurn[turnId] ?? {};
}

/**
 * Mount once per battle card, from its first result to its resolution, so the
 * time the early pick is on offer is recorded with the review that follows.
 * Pushes nothing into React state, so it re-renders nothing.
 */
export function useArenaReviewTelemetry({
  serverId,
  agentId,
  turnId,
  focused,
  settled,
  enabled,
}: {
  serverId: string;
  agentId: string;
  turnId: string;
  /** The card's Focus control, which is a hook rather than store state. */
  focused: boolean;
  /** Both sides have finished. Until then the early pick is what is on offer. */
  settled: boolean;
  enabled: boolean;
}) {
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const sink = useRef<ArenaReviewSink | null>(null);

  useEffect(() => {
    if (!enabled || !isWeb || !client || !turnId) return;
    const current = createSink((events) => client.arenaRecordReview(agentId, turnId, events));
    sink.current = current;
    current.push({ type: "battle.opened" });

    // The card writes what it renders from its own effect, and React runs a
    // child's effects before its parent's — so by the time this subscribes, the
    // landing tab and file are already in the store and no transition is coming.
    // Seed from what is there rather than waiting for a change that never fires.
    const initial = reviewState(useArenaReviewStore.getState().byTurn, turnId);
    if (initial.shownTab) current.push({ type: "tab.viewed", tab: initial.shownTab });
    if (initial.shownFile) {
      current.push({
        type: "file.selected",
        file: initial.shownFile,
        index: initial.shownIndex ?? 0,
      });
    }
    if (initial.verdictFolded === true) current.push({ type: "verdict.folded" });
    if (initial.verdictExpanded === true) current.push({ type: "verdict.expanded" });
    for (const side of initial.previewsOpened ?? []) current.push({ type: "preview.opened", side });

    let previousReview = initial;
    const unsubscribeReview = useArenaReviewStore.subscribe((state) => {
      const next = reviewState(state.byTurn, turnId);
      const previous = previousReview;
      previousReview = next;
      if (next.shownTab && next.shownTab !== previous.shownTab)
        current.push({ type: "tab.viewed", tab: next.shownTab });
      // `shownFile`, not `files`: the diff on arrival is the card's default and
      // the reader reads it without clicking anything. `fileOpens` catches the
      // reader opening the file they opened last once more.
      if (
        next.shownFile &&
        (next.shownFile !== previous.shownFile || next.fileOpens !== previous.fileOpens)
      ) {
        current.push({ type: "file.selected", file: next.shownFile, index: next.shownIndex ?? 0 });
      }
      if (next.verdictFolded === true && previous.verdictFolded !== true) {
        current.push({ type: "verdict.folded" });
      }
      if (next.verdictExpanded === true && previous.verdictExpanded !== true) {
        current.push({ type: "verdict.expanded" });
      }
      const seen = previous.previewsOpened ?? [];
      for (const side of next.previewsOpened ?? []) {
        if (!seen.includes(side)) current.push({ type: "preview.opened", side });
      }
    });

    let previousLayout = useArenaDiffLayoutStore.getState().layoutByChat[agentId];
    const unsubscribeLayout = useArenaDiffLayoutStore.subscribe((state) => {
      const next = state.layoutByChat[agentId];
      const previous = previousLayout;
      previousLayout = next;
      if (next && next !== previous) current.push({ type: "layout.changed", layout: next });
    });

    // The two below are the only events not derived from store state. They are read
    // off the DOM here rather than pushed from the components, so the review
    // components stay free of telemetry and the taxonomy stays in this file.

    // Which contestant's vote the pointer visited, counted once per side like
    // `previewsOpened`: a reader sweeping back and forth is deliberating, not
    // doing it twice. Only a pointer can cause this, so unlike `tab.viewed` it
    // can never be the card acting on its own.
    // The early pick is counted apart, so a voter who reached for it while the
    // other side still worked is not taken for one deliberating over the vote.
    const hoveredVotes = new Set<string>();
    const hoveredEarlyPicks = new Set<string>();
    const onPointerOver = (event: Event) => {
      const target = event.target as Element | null;
      const control = target?.closest?.("[data-testid^='arena-choose-']");
      const side = control?.getAttribute("data-testid")?.slice("arena-choose-".length);
      if (side === "a" || side === "b") {
        if (hoveredVotes.has(side)) return;
        hoveredVotes.add(side);
        current.push({ type: "vote.hovered", side });
        return;
      }
      const early = target?.closest?.("[data-testid^='arena-pick-early-']");
      const earlySide = early
        ?.getAttribute("data-testid")
        ?.match(/^arena-pick-early-([ab])-now$/)?.[1];
      if ((earlySide !== "a" && earlySide !== "b") || hoveredEarlyPicks.has(earlySide)) return;
      hoveredEarlyPicks.add(earlySide);
      current.push({ type: "early_pick.hovered", side: earlySide });
    };

    // How far down a diff the reader actually got. The diffs have no scroll of their own, so a
    // scroll of the chat measures each of this battle's open diffs against the chat's height: 0
    // with a diff's top at the top of the view, 1 with its end at the bottom. A diff that fits in
    // the view takes no scrolling and reports nothing, as one that fitted in its own box did.
    // Reported as new ground only, in 5% steps, so a long read is bounded at twenty events per
    // file rather than one per frame. Scroll does not bubble, hence the capture listener. Only
    // this battle's review counts: an archived battle's diff in the chat is the same viewer.
    // The chat also scrolls on its own (opening at its end, following output, holding a row in
    // place), so only a scroll soon after the reader's wheel, touch, key or drag counts.
    const deepest = new Map<string, number>();
    let readerScrollUntil = 0;
    const onReaderInput = (event: Event) => {
      if (event.type === "pointermove" && (event as PointerEvent).buttons === 0) return;
      if (event.type === "keydown" && !SCROLL_KEYS.has((event as KeyboardEvent).key)) return;
      readerScrollUntil = Date.now() + READER_SCROLL_MS;
    };
    let review: Element | null = null;
    const reviewIn = (scroller: HTMLElement) => {
      if (!review?.isConnected) {
        review =
          Array.from(document.querySelectorAll("[data-review-turn]")).find(
            (element) => element.getAttribute("data-review-turn") === turnId,
          ) ?? null;
      }
      return review && scroller.contains(review) ? review : null;
    };
    const onScroll = (event: Event) => {
      if (Date.now() > readerScrollUntil) return;
      const scroller = event.target;
      if (!(scroller instanceof HTMLElement)) return;
      const shown = reviewIn(scroller);
      if (!shown) return;
      const view = scroller.getBoundingClientRect();
      for (const viewer of shown.querySelectorAll('[data-testid="arena-inline-diff"]')) {
        const file = viewer.getAttribute("data-diff-file");
        if (!file) continue;
        const box = viewer.getBoundingClientRect();
        const travel = box.height - view.height;
        if (travel <= 0) continue;
        const depth = Math.min(1, Math.max(0, (view.top - box.top) / travel));
        if (depth <= (deepest.get(file) ?? 0) + 0.05) continue;
        deepest.set(file, depth);
        current.push({ type: "diff.scrolled", file, depth });
      }
    };

    const onFocus = () => current.push({ type: "window.focus" });
    const onBlur = () => current.push({ type: "window.blur" });
    // A card open behind another window is not review, and the rollup subtracts
    // these spans from every dwell it computes.
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("pointerover", onPointerOver, { passive: true });
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    for (const type of READER_INPUTS)
      document.addEventListener(type, onReaderInput, { capture: true, passive: true });
    const onVisibility = () => {
      if (document.visibilityState === "hidden") current.flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    const timer = setInterval(current.flush, FLUSH_INTERVAL_MS);

    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("pointerover", onPointerOver);
      document.removeEventListener("scroll", onScroll, { capture: true });
      for (const type of READER_INPUTS)
        document.removeEventListener(type, onReaderInput, { capture: true });
      document.removeEventListener("visibilitychange", onVisibility);
      unsubscribeReview();
      unsubscribeLayout();
      current.dispose();
      sink.current = null;
    };
  }, [agentId, client, enabled, serverId, turnId]);

  // Declared after the sink's effect so it reports into the sink that effect just
  // made, and keyed on the same inputs so a new sink hears where the battle stands.
  useEffect(() => {
    sink.current?.settled(settled);
  }, [agentId, client, enabled, serverId, settled, turnId]);

  // Focus is a hook rather than store state, so it is observed on its own and
  // must not re-create the sink when it changes.
  const previousFocused = useRef(focused);
  useEffect(() => {
    if (previousFocused.current === focused) return;
    previousFocused.current = focused;
    sink.current?.push({ type: "focus.toggled", on: focused });
  }, [focused]);
}
