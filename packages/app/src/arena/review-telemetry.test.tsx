/**
 * @vitest-environment jsdom
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

import type { ArenaReviewEvent } from "@getpaseo/protocol/arena/rpc-schemas";
import { useSessionStore } from "@/stores/session-store";
import { useArenaReviewStore } from "./review-state";
import { useArenaReviewTelemetry } from "./review-telemetry";

const SERVER = "srv-1";
const AGENT = "agent-1";
const TURN = "turn-1";

let sent: ArenaReviewEvent[] = [];
let container: HTMLDivElement;
let root: Root;

function Harness({ settled }: { settled: boolean }) {
  useArenaReviewTelemetry({
    serverId: SERVER,
    agentId: AGENT,
    turnId: TURN,
    focused: false,
    settled,
    enabled: true,
  });
  return null;
}

function mount({ settled = true }: { settled?: boolean } = {}) {
  act(() => {
    root.render(<Harness settled={settled} />);
  });
}

/** A control the card renders, so a pointer can reach it. */
function control(testId: string) {
  const element = document.createElement("button");
  element.setAttribute("data-testid", testId);
  container.appendChild(element);
  return element;
}

function hover(element: Element) {
  act(() => {
    element.dispatchEvent(new Event("pointerover", { bubbles: true }));
  });
}

function types() {
  return sent.map((event) => event.type);
}

/** Pins an element's box, which jsdom does not lay out. */
function placeAt(element: Element, top: number, height: number) {
  element.getBoundingClientRect = () => ({ top, bottom: top + height, height }) as DOMRect;
}

/** The chat's scroll, 600px tall at the top of the window. */
function chatScroll() {
  const scroller = document.createElement("div");
  placeAt(scroller, 0, 600);
  container.appendChild(scroller);
  return scroller;
}

/**
 * A diff viewer for `file`, inside the review of `turn` (or outside any review for null) in the
 * chat, at `top` in the window and `height` tall.
 */
function diffViewer(
  scroller: HTMLElement,
  turn: string | null,
  file: string,
  { top = 0, height = 2000 }: { top?: number; height?: number } = {},
) {
  const review = document.createElement("div");
  if (turn) review.setAttribute("data-review-turn", turn);
  const viewer = document.createElement("div");
  viewer.setAttribute("data-testid", "arena-inline-diff");
  viewer.setAttribute("data-diff-file", file);
  placeAt(viewer, top, height);
  review.appendChild(viewer);
  scroller.appendChild(review);
  return viewer;
}

/** The reader turning the wheel over the chat, which is what makes the next scroll theirs. */
function wheel(scroller: HTMLElement) {
  scroller.dispatchEvent(new Event("wheel", { bubbles: true }));
}

function scrolled() {
  return sent.flatMap((event) =>
    event.type === "diff.scrolled" ? [{ file: event.file, depth: event.depth }] : [],
  );
}

beforeEach(() => {
  sent = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useArenaReviewStore.setState({ byTurn: {} });
  const client = {
    arenaRecordReview: async (_agentId: string, _turnId: string, events: ArenaReviewEvent[]) => {
      sent.push(...events);
      return { received: events.length, accepted: events.length };
    },
  };
  useSessionStore.setState({ sessions: { [SERVER]: { client } } } as never);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe("useArenaReviewTelemetry", () => {
  it("records the file the card shows on arrival, not only the ones clicked", () => {
    // The regression this exists for: the card auto-selects a file when Changes
    // opens, and counting only explicit clicks lost the first file of every
    // review. Two files seen has to read as two files seen.
    mount();
    act(() => {
      useArenaReviewStore.getState().setShownTab(TURN, "changes");
      useArenaReviewStore.getState().setShownFile(TURN, "src/a.ts", 0);
    });
    act(() => {
      useArenaReviewStore.getState().setFiles(TURN, ["src/a.ts", "src/b.ts"]);
      useArenaReviewStore.getState().setShownFile(TURN, "src/b.ts", 1);
    });
    act(() => {
      root.unmount();
    });

    const files = sent.filter((event) => event.type === "file.selected");
    expect(files).toHaveLength(2);
    expect(files.map((event) => "file" in event && event.file)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(files.map((event) => "index" in event && event.index)).toEqual([0, 1]);
  });

  it("measures how far the chat has scrolled through each open diff", () => {
    // The diffs scroll with the chat. Several can be open at once, and each is credited with its
    // own depth, not the file opened last. 2000px in a 600px view leaves 1400px to scroll.
    mount();
    act(() => {
      useArenaReviewStore.getState().setShownFile(TURN, "src/a.ts", 0);
      useArenaReviewStore.getState().setShownFile(TURN, "src/b.ts", 1);
    });
    const scroller = chatScroll();
    const a = diffViewer(scroller, TURN, "src/a.ts", { top: -700, height: 2000 });
    const b = diffViewer(scroller, TURN, "src/b.ts", { top: 1400, height: 2000 });
    act(() => {
      wheel(scroller);
      scroller.dispatchEvent(new Event("scroll"));
    });
    // Further down, A's end is in view and B's top has reached the top.
    placeAt(a, -1500, 2000);
    placeAt(b, 0, 2000);
    act(() => {
      wheel(scroller);
      scroller.dispatchEvent(new Event("scroll"));
    });
    act(() => {
      root.unmount();
    });
    expect(scrolled()).toEqual([
      { file: "src/a.ts", depth: 0.5 },
      { file: "src/a.ts", depth: 1 },
    ]);
  });

  it("records nothing when the chat scrolls on its own", () => {
    // Opening a chat at its end, or following its output, carries a long diff past the view
    // without the reader reading any of it.
    mount();
    const scroller = chatScroll();
    diffViewer(scroller, TURN, "src/a.ts", { top: -1400, height: 2000 });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    act(() => {
      root.unmount();
    });
    expect(types()).not.toContain("diff.scrolled");
  });

  it("records nothing for a diff that fits in the view", () => {
    mount();
    const scroller = chatScroll();
    diffViewer(scroller, TURN, "src/a.ts", { top: -100, height: 400 });
    act(() => {
      wheel(scroller);
      scroller.dispatchEvent(new Event("scroll"));
    });
    act(() => {
      root.unmount();
    });
    expect(types()).not.toContain("diff.scrolled");
  });

  it("ignores another battle's diff", () => {
    // An archived battle in the chat draws its diffs with the same viewer.
    mount();
    const scroller = chatScroll();
    diffViewer(scroller, "turn-2", "src/a.ts", { top: -700 });
    diffViewer(scroller, null, "src/b.ts", { top: -700 });
    act(() => {
      wheel(scroller);
      scroller.dispatchEvent(new Event("scroll"));
    });
    act(() => {
      root.unmount();
    });
    expect(types()).not.toContain("diff.scrolled");
  });

  it("records the reader opening the file they opened last once more", () => {
    // Closing a diff records nothing and leaves the shown file on it, so opening
    // it again would otherwise look like no change at all.
    mount();
    act(() => {
      useArenaReviewStore.getState().openFile(TURN, "src/a.ts", 0);
    });
    act(() => {
      useArenaReviewStore.getState().setFiles(TURN, []);
    });
    act(() => {
      useArenaReviewStore.getState().openFile(TURN, "src/a.ts", 0);
    });
    act(() => {
      root.unmount();
    });
    expect(sent.filter((event) => event.type === "file.selected")).toHaveLength(2);
  });

  it("does not emit for a file that is merely re-shown", () => {
    mount();
    act(() => {
      useArenaReviewStore.getState().setShownFile(TURN, "src/a.ts", 0);
    });
    act(() => {
      // Leaving Changes and coming back to the same file shows it again; the
      // reader has not seen a second file.
      useArenaReviewStore.getState().setShownTab(TURN, "verdict");
      useArenaReviewStore.getState().setShownTab(TURN, "changes");
      useArenaReviewStore.getState().setShownFile(TURN, "src/a.ts", 0);
    });
    act(() => {
      root.unmount();
    });
    expect(sent.filter((event) => event.type === "file.selected")).toHaveLength(1);
  });

  it("seeds from state the card wrote before this subscribed", () => {
    // React runs a child's effects before its parent's, so the card has already
    // recorded the tab and file it landed on by the time the observer mounts.
    // Waiting for a transition would lose the pane every reader starts on.
    useArenaReviewStore.getState().setShownTab(TURN, "verdict");
    useArenaReviewStore.getState().setShownFile(TURN, "src/a.ts", 0);
    mount();
    act(() => {
      root.unmount();
    });
    expect(types()).toEqual(["battle.opened", "tab.viewed", "file.selected"]);
    const tab = sent.find((event) => event.type === "tab.viewed");
    expect(tab && "tab" in tab && tab.tab).toBe("verdict");
  });

  it("records the tab the reader lands on, not only the ones they switch to", () => {
    mount();
    act(() => {
      useArenaReviewStore.getState().setShownTab(TURN, "verdict");
    });
    act(() => {
      useArenaReviewStore.getState().setShownTab(TURN, "changes");
    });
    act(() => {
      root.unmount();
    });
    const tabs = sent.filter((event) => event.type === "tab.viewed");
    expect(tabs.map((event) => ("tab" in event ? event.tab : null))).toEqual([
      "verdict",
      "changes",
    ]);
  });

  it("opens the stream and reports tab and verdict transitions", () => {
    mount();
    act(() => {
      useArenaReviewStore.getState().setShownTab(TURN, "changes");
      useArenaReviewStore.getState().setVerdictExpanded(TURN, true);
    });
    act(() => {
      root.unmount();
    });
    expect(types()).toEqual(["battle.opened", "tab.viewed", "verdict.expanded"]);
  });

  it("reports the fold being offered, not only the reader taking it", () => {
    mount();
    act(() => {
      useArenaReviewStore.getState().setVerdictFolded(TURN);
    });
    act(() => {
      useArenaReviewStore.getState().setVerdictExpanded(TURN, true);
    });
    act(() => {
      // The card writes this on every measure; only the first is an event.
      useArenaReviewStore.getState().setVerdictFolded(TURN);
    });
    act(() => {
      root.unmount();
    });
    expect(types()).toEqual(["battle.opened", "verdict.folded", "verdict.expanded"]);
  });

  it("reports each preview open once, per contestant", () => {
    mount();
    act(() => {
      useArenaReviewStore.getState().addPreviewOpened(TURN, "a");
    });
    act(() => {
      // Opening the same contestant's app again is the same preview.
      useArenaReviewStore.getState().addPreviewOpened(TURN, "a");
      useArenaReviewStore.getState().addPreviewOpened(TURN, "b");
    });
    act(() => {
      root.unmount();
    });
    const previews = sent.filter((event) => event.type === "preview.opened");
    expect(previews.map((event) => ("side" in event ? event.side : null))).toEqual(["a", "b"]);
  });

  it("gives each mounting its own id, so timelines never merge", () => {
    mount();
    act(() => {
      useArenaReviewStore.getState().setShownTab(TURN, "changes");
    });
    act(() => {
      root.unmount();
    });
    const first = sent.map((event) => event.mountId);
    expect(new Set(first).size).toBe(1);

    // Same turn, mounted again: offsets restart, so the id has to change.
    root = createRoot(container);
    mount();
    act(() => {
      useArenaReviewStore.getState().setShownFile(TURN, "src/a.ts", 0);
    });
    act(() => {
      root.unmount();
    });
    const second = sent.map((event) => event.mountId).filter((id) => !first.includes(id));
    expect(second.length).toBeGreaterThan(0);
    expect(new Set(second).size).toBe(1);
    expect(second[0]).not.toBe(first[0]);
  });

  it("starts when one side finishes and says so", () => {
    // The early pick is offered from here. Recording only from the review
    // missed every early vote and the wait before every late one.
    mount({ settled: false });
    act(() => {
      root.unmount();
    });
    expect(types()).toEqual(["battle.opened", "battle.waiting"]);
  });

  it("keeps one timeline from the first result into the review", () => {
    // The other side finishing must not restart the card: offsets restart with
    // a new mount, and the wait would be cut off from the review that follows.
    mount({ settled: false });
    mount({ settled: true });
    act(() => {
      useArenaReviewStore.getState().setShownTab(TURN, "verdict");
    });
    act(() => {
      root.unmount();
    });
    expect(types()).toEqual(["battle.opened", "battle.waiting", "battle.settled", "tab.viewed"]);
    expect(new Set(sent.map((event) => event.mountId)).size).toBe(1);
  });

  it("does not report a wait for a card opened after both sides finished", () => {
    mount();
    act(() => {
      root.unmount();
    });
    expect(types()).not.toContain("battle.waiting");
    expect(types()).not.toContain("battle.settled");
  });

  it("counts the early pick apart from the vote, once per side", () => {
    // Reaching for the early pick while the other side works is a different act
    // from deliberating over the vote, and the rollup keeps them apart.
    mount({ settled: false });
    const early = control("arena-pick-early-b-now");
    hover(early);
    hover(early);
    act(() => {
      root.unmount();
    });
    const hovered = sent.filter((event) => event.type === "early_pick.hovered");
    expect(hovered.map((event) => "side" in event && event.side)).toEqual(["b"]);
    expect(types()).not.toContain("vote.hovered");
  });

  it("still counts the vote hover once per side", () => {
    mount();
    const vote = control("arena-choose-a");
    hover(vote);
    hover(vote);
    act(() => {
      root.unmount();
    });
    const hovered = sent.filter((event) => event.type === "vote.hovered");
    expect(hovered.map((event) => "side" in event && event.side)).toEqual(["a"]);
  });

  it("stamps every event with an id and a monotonic offset", () => {
    mount();
    act(() => {
      useArenaReviewStore.getState().setShownTab(TURN, "changes");
    });
    act(() => {
      root.unmount();
    });
    expect(sent.length).toBeGreaterThan(1);
    expect(new Set(sent.map((event) => event.id)).size).toBe(sent.length);
    const offsets = sent.map((event) => event.offsetMs);
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);
    expect(offsets[0]).toBeGreaterThanOrEqual(0);
  });
});
