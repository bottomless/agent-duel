/**
 * Whether a summary folds, and where it is cut: before the row or block that starts nearest
 * `FOLDED_HEIGHT`. The fold's line then sits where that row's own hairline would, with the space
 * the rows keep above it. Cut at a fixed height, it ran through a row's text or along its underside.
 */

// About fourteen lines of the judge's prose: the opening and the first table,
// which is where the decision usually is. The rest is one tap away.
export const FOLDED_HEIGHT = 360;
// A report up to this tall shows whole. The judge is asked for a short report
// (the opening and the differences table), and a fold that hides one row of
// that table costs the reader more than the extra height.
const FOLDS_FROM = 480;
// So a fold hides at least this much, wherever it is cut.
const LEAST_HIDDEN = FOLDS_FROM - FOLDED_HEIGHT;

/** Marks a row the fold can cut before. Markdown's rows and blocks are found by their tags. */
export const FOLD_ROW_DATASET = { foldRow: "" } as const;

const BLOCKS = "[data-fold-row], tr, li, p, h1, h2, h3, h4, h5, h6, pre, blockquote";

/** Whether a report of this height folds; unmeasured prose does not. */
export function verdictFolds(proseHeight: number | null): boolean {
  return proseHeight !== null && proseHeight > FOLDS_FROM;
}

/** How far down its prose a folded summary is cut. */
export function foldCut(prose: HTMLElement): number {
  const { top, height } = prose.getBoundingClientRect();
  let cut = FOLDED_HEIGHT;
  let nearest = LEAST_HIDDEN;
  for (const block of prose.querySelectorAll(BLOCKS)) {
    // Rounded down, so no sliver of the row's own hairline shows under the fold's.
    const start = Math.floor(block.getBoundingClientRect().top - top);
    const distance = Math.abs(start - FOLDED_HEIGHT);
    if (distance < nearest && height - start >= LEAST_HIDDEN) {
      cut = start;
      nearest = distance;
    }
  }
  return cut;
}
