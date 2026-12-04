import { createContext, useContext } from "react";

/**
 * Brings an element to the top of the transcript when part of it is out of view, and keeps it
 * there while the content around it resizes. The transcript stops following its output, whose end
 * is somewhere else. An element already in view is left alone, and so is the transcript.
 *
 * The reveal stands until the reader scrolls the transcript or jumps to its end. While it stands,
 * `revealAgain` brings an element back the same way, and the transcript returns to following its
 * output if the revealed element leaves. Once the reader has moved, both leave the transcript alone.
 *
 * `clearance` is the height of what sticks to the transcript's top over the element, such as the
 * battle's pane headings, so the element comes into view under it.
 */
export interface RevealInStream {
  reveal: (element: HTMLElement, clearance?: number) => void;
  revealAgain: (element: HTMLElement, clearance?: number) => void;
}

const RevealInStreamContext = createContext<RevealInStream | null>(null);

export const RevealInStreamProvider = RevealInStreamContext.Provider;

/** Null outside the web transcript, where nothing can be revealed. */
export function useRevealInStream(): RevealInStream | null {
  return useContext(RevealInStreamContext);
}

// Room between the transcript's top edge and a revealed element.
const REVEAL_TOP_INSET_PX = 12;

export interface RevealBounds {
  top: number;
  bottom: number;
}

export interface RevealGeometry {
  viewport: RevealBounds;
  element: RevealBounds;
}

/**
 * How far to scroll so the element starts under the viewport's top; zero while all of it shows.
 * An element that covers the viewport counts as showing: no offset shows more of it.
 */
export function revealScrollDelta({ viewport, element }: RevealGeometry): number {
  const cutOffAbove = element.top < viewport.top;
  const cutOffBelow = element.bottom > viewport.bottom;
  if (cutOffAbove === cutOffBelow) return 0;
  return element.top - viewport.top - REVEAL_TOP_INSET_PX;
}

/**
 * How far to scroll to keep a revealed element where the reveal left it, `heldTop` being where its
 * top was. Its top stays there until the element grows past the viewport's bottom; then it moves
 * up as far as its end needs, but never closer to the viewport's top than a reveal puts it. A
 * battle's panes grow at their end, where a queued reply's Send now sits, and the viewport's
 * bottom is above the floating decision row, which would cover it.
 */
export function revealHoldDelta({
  viewport,
  element,
  heldTop,
}: RevealGeometry & { heldTop: number }): number {
  const keepTop = element.top - heldTop;
  const overflow = element.bottom - keepTop - viewport.bottom;
  const room = heldTop - viewport.top - REVEAL_TOP_INSET_PX;
  if (overflow <= 0 || room <= 0) return keepTop;
  return keepTop + Math.min(overflow, room);
}
