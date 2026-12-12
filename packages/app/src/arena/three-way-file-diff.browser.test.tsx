import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ArenaThreeWayFile } from "@getpaseo/protocol/arena/rpc-schemas";
import { ThreeWayDiffViewer } from "./three-way-file-diff";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function content(text: string) {
  return { content: text, truncated: false, missing: false };
}

// A short changed line next to a long, ordinarily tokenized one, both in the same
// file, so the column's scrollable content is wider than the viewport but the short
// row's own text is not -- the same shape as the battle diff in GitHub issue #5.
const LONG_LINE =
  "const releaseNotesSummary = buildReleaseNotesSummary(previousRelease, currentRelease, contributorList);";
const FILE: ArenaThreeWayFile = {
  file: "src/index.ts",
  binary: false,
  additionsA: 1,
  deletionsA: 1,
  additionsB: 0,
  deletionsB: 0,
  base: content(`const slogan = 'Brewed for the night shift'\n${LONG_LINE}`),
  a: content(`const slogan = 'Sleep can wait.'\n${LONG_LINE}`),
  b: content(`const slogan = 'Brewed for the night shift'\n${LONG_LINE}`),
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  // A column's scroller needs a bounded viewport to actually scroll past: without a
  // width constraint on the host, the browser sizes it to the content instead.
  container.style.width = "500px";
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// A column's rows sit directly under its scroller pre-fix, and one level deeper
// post-fix (columnContent wraps them) -- find the row cells either way.
function rowCells(scroller: Element): HTMLElement[] {
  const direct = Array.from(scroller.children) as HTMLElement[];
  if (direct.length === 1 && direct[0].children.length > 1) {
    return Array.from(direct[0].children) as HTMLElement[];
  }
  return direct;
}

it("stretches every row's background to the widest row in the column, not just the viewport", () => {
  act(() => {
    root.render(<ThreeWayDiffViewer files={[FILE]} labelA="Agent A" labelB="Agent B" />);
  });
  const header = Array.from(container.querySelectorAll('[role="button"]')).find((element) =>
    element.textContent?.includes("src/index.ts"),
  ) as HTMLElement;
  act(() => {
    header.click();
  });

  // Every candidate/base column scrolls independently; walk each one. Unistyles
  // compiles styles to hashed class names, so find the scrollers by their one
  // distinguishing computed style instead of by class or test id. The viewer also
  // has an outer vertical scroller that happens to compute overflow-x: auto too
  // (its content never exceeds the viewport, so it has nothing to cut off); the per
  // column scrollers are the narrow ones, one third of the file section's width.
  const scrollers = Array.from(container.querySelectorAll("div")).filter(
    (element) => getComputedStyle(element).overflowX === "auto" && element.clientWidth < 300,
  );
  expect(scrollers.length).toBe(3);

  for (const scroller of scrollers) {
    const cellRows = rowCells(scroller);
    expect(cellRows.length).toBeGreaterThan(0);
    const widths = cellRows.map((row) => row.getBoundingClientRect().width);
    const maxWidth = Math.max(...widths);
    // The long line's row has to actually be wider than the viewport for this to be a
    // real test of the cutoff rather than of the viewport-filling case alone.
    expect(maxWidth).toBeGreaterThan(500);
    for (const width of widths) {
      // Every row, including the short changed line, should stretch to the widest
      // row's width rather than stopping at its own content width.
      expect(width).toBeGreaterThanOrEqual(maxWidth - 1);
    }
  }
});
