/**
 * The box the chat scrolls in, which carries the review: neither the summary nor a diff has a
 * scroll of its own.
 */
export function scrollingAncestor(node: HTMLElement): HTMLElement | null {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === "auto" || overflowY === "scroll") return parent;
  }
  return document.scrollingElement instanceof HTMLElement ? document.scrollingElement : null;
}

/** Where that box shows on screen. */
export function scrollerBounds(scroller: HTMLElement): { top: number; bottom: number } {
  return scroller === document.scrollingElement
    ? { top: 0, bottom: window.innerHeight }
    : scroller.getBoundingClientRect();
}
