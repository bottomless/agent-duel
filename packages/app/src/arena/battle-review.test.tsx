/**
 * @vitest-environment jsdom
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Text } from "react-native";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

vi.mock("@/components/markdown/renderer", () => ({
  MarkdownRenderer: ({ text }: { text: string }) => <Text>{text}</Text>,
}));

// The summary card animates with reanimated, which jsdom cannot host; the
// review only borrows two static pieces of it.
vi.mock("./battle-summary", () => ({
  IdenticalBattleResult: () => <Text>Results are identical</Text>,
  SummaryOmissionNotice: () => null,
}));

// The tooltip animates with reanimated too. Its trigger is the button itself, so the
// stand-in keeps that button and drops the hover label.
vi.mock("@/components/ui/tooltip", async () => {
  const { Pressable } = await import("react-native");
  return {
    Tooltip: ({ children }: { children: React.ReactElement }) => children,
    TooltipTrigger: (props: React.ComponentProps<typeof Pressable>) => <Pressable {...props} />,
    TooltipContent: () => null,
  };
});

// The list carries no contents; each diff reads its file from what the fixtures served.
vi.mock("./file-diff-query", async () =>
  (await import("./review-fixtures.test-helpers")).fileDiffQueryStandIn(),
);

import { HoldStreamPositionProvider, type HoldStreamPosition } from "@/agent-stream/hold-position";
import { BattleReview } from "./battle-review";
import { useArenaReviewStore } from "./review-state";
import { useArenaDiffLayoutStore } from "./diff-layout";
import { verdictFolds } from "./summary-fold";
import { arenaChangesRows } from "./changes-rows";
import { comparisonDiff, shortConflict, threeWayFile } from "./review-fixtures.test-helpers";

const NOOP = () => {};
const COMPARISON = { state: "completed", output: "The judge's report" } as never;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // The tab and the verdict fold live in a shared store now, so a case that
  // switches tabs would otherwise decide where the next one opens.
  useArenaReviewStore.setState({ byTurn: {} });
  // The layout choice is per chat, so a case that picks one would set the next case's.
  useArenaDiffLayoutStore.setState({ layoutByChat: {} });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function byTestId(testId: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

// jsdom has no ResizeObserver, so react-native-web never measures; the
// handler it stores on the node stands in for the layout event.
function layoutProse(height: number) {
  const prose = byTestId("arena-verdict-prose") as HTMLElement & {
    __reactLayoutHandler?: (event: { nativeEvent: { layout: { height: number } } }) => void;
  };
  act(() => {
    prose.__reactLayoutHandler?.({ nativeEvent: { layout: { height } } });
  });
}

/**
 * A battle where both sides changed `count` files, all diverging, or only the one at
 * `firstDiverging` when it is given, which is then the file Changes opens on.
 */
function manyFiles(count: number, firstDiverging?: number) {
  const files = Array.from({ length: count }, (_, index) => `src/f${index}.py`);
  return comparisonDiff({
    files: files.map((file) => threeWayFile({ file, base: "x = 1\n", a: "x = 2\n", b: "x = 3\n" })),
    divergence: files.map((file, index) => ({
      file,
      status:
        firstDiverging === undefined || index >= firstDiverging
          ? ("diverging" as const)
          : ("identical" as const),
    })),
  });
}

function render(input: {
  summaryAvailable: boolean;
  waitingFor?: "a" | "b";
  onOpenInPanel?: (file: string | null) => void;
  diff?: ReturnType<typeof shortConflict>;
  comparison?: typeof COMPARISON;
  /** The chat's position hold, as its transcript provides it. */
  hold?: HoldStreamPosition;
}) {
  const diff = input.diff ?? shortConflict();
  const review = (
    <BattleReview
      serverId="server-1"
      agentId="agent-1"
      turnId="turn-1"
      summaryAvailable={input.summaryAvailable}
      summaryPending={false}
      summaryFailed={false}
      waitingFor={input.waitingFor ?? null}
      comparison={input.comparison ?? COMPARISON}
      retrying={false}
      onRetry={NOOP}
      onRetryDiff={NOOP}
      retryingDiff={false}
      diff={diff}
      diffError={null}
      rows={arenaChangesRows(diff)}
    />
  );
  act(() => {
    root.render(
      input.hold ? (
        <HoldStreamPositionProvider value={input.hold}>{review}</HoldStreamPositionProvider>
      ) : (
        review
      ),
    );
  });
}

describe("BattleReview", () => {
  it("opens the summary when it is on its way, unless the reader chose Changes", () => {
    render({ summaryAvailable: false, waitingFor: "b" });
    expect(byTestId("arena-summary-waiting")).not.toBeNull();
    render({ summaryAvailable: true });
    expect(container.textContent).toContain("The judge's report");
    expect(byTestId("arena-inline-diff")).toBeNull();

    useArenaReviewStore.setState({ byTurn: {} });
    render({ summaryAvailable: false, waitingFor: "b" });
    act(() => fireEvent.click(byTestId("arena-review-tab-changes") as HTMLElement));
    expect(byTestId("arena-inline-diff")).not.toBeNull();
    render({ summaryAvailable: true });
    expect(byTestId("arena-inline-diff")).not.toBeNull();
    expect(container.textContent).not.toContain("The judge's report");
  });

  it("reviews the first result while the other side still works", () => {
    render({ summaryAvailable: false, waitingFor: "b" });
    expect(byTestId("arena-review-tabs")).not.toBeNull();
    // The summary tab opens first and says when the summary comes; the decision pill below says
    // who is still at it, so the tab does not repeat it.
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.shownTab).toBe("verdict");
    expect(byTestId("arena-summary-waiting")?.textContent).toBe(
      "The summary appears once both agents finish.",
    );

    act(() => fireEvent.click(byTestId("arena-review-tab-changes") as HTMLElement));
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.shownTab).toBe("changes");
    // A's counts beside B's "working"; no verdict on a pair that is not in yet.
    const row = byTestId("arena-changes-row-main.py");
    expect(row?.textContent).toContain("working");
    expect(row?.textContent).not.toContain("unchanged");
    expect(container.textContent).not.toContain("diverging");
    expect(byTestId("arena-diff-layout")).not.toBeNull();
    // jsdom measures no width, so the card opens in one column: B's slot is one line per region.
    expect(byTestId("arena-diff-pending-b")?.textContent).toBe(
      "Agent Bis still working · its version of this region appears here",
    );
    // Side by side, B's column is one placeholder beside A's diff; only A expands.
    act(() => fireEvent.click(byTestId("arena-diff-layout-split") as HTMLElement));
    expect(byTestId("arena-diff-pending-b")?.textContent).toBe(
      "Agent B is still workingIts version of this file appears here when it finishes.",
    );
    expect(container.textContent).toContain("y = 20");
    expect(container.textContent).not.toContain("y = 200");
    expect(container.querySelector('[aria-label="Expand Agent A"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Expand Agent B"]')).toBeNull();
  });

  it("keeps the file it opened on the first result open once both are in", () => {
    const files = ["src/f0.py", "src/f1.py"];
    const firstResult = comparisonDiff({
      files: files.map((file) =>
        threeWayFile({ file, base: "x = 1\n", a: "x = 2\n", b: "x = 1\n" }),
      ),
      divergence: files.map((file) => ({ file, status: "only_a" as const })),
    });
    render({ summaryAvailable: false, waitingFor: "b", diff: firstResult });
    act(() => fireEvent.click(byTestId("arena-review-tab-changes") as HTMLElement));
    expect(byTestId("arena-changes-diff-src/f0.py")).not.toBeNull();

    // Both results make src/f1.py the first diverging file, which would be the default.
    render({ summaryAvailable: true, diff: manyFiles(2, 1) });
    expect(byTestId("arena-changes-diff-src/f0.py")).not.toBeNull();
    expect(byTestId("arena-changes-diff-src/f1.py")).toBeNull();
  });

  it("waits to show anything while the finished side changed nothing", () => {
    render({
      summaryAvailable: false,
      waitingFor: "a",
      diff: comparisonDiff({ treesEqual: true, files: [], divergence: [] }),
    });
    // No summary yet and no file to open: no tabs that would only say "nothing yet".
    expect(byTestId("arena-review-tabs")).toBeNull();
    expect(container.textContent).toBe("");
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.shownTab).toBeUndefined();

    // Once both are in, the review shows as usual.
    render({
      summaryAvailable: true,
      diff: comparisonDiff({ treesEqual: true, files: [], divergence: [] }),
    });
    expect(byTestId("arena-review-tabs")).not.toBeNull();
  });

  it("shows nothing once both are in when neither changed a file and there is no summary", () => {
    render({
      summaryAvailable: false,
      diff: comparisonDiff({ treesEqual: true, files: [], divergence: [] }),
    });
    // Identical results get no summary, and every column would say "No changes".
    expect(byTestId("arena-review-tabs")).toBeNull();
    expect(container.textContent).toBe("");
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.shownTab).toBeUndefined();
  });

  it("shows a short verdict whole, with nothing to unfold", () => {
    render({ summaryAvailable: true });
    expect(byTestId("arena-verdict-body")).not.toBeNull();
    expect(container.textContent).toContain("The judge's report");
    layoutProse(200);
    expect(byTestId("arena-verdict-more")).toBeNull();
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.verdictFolded).toBeUndefined();
  });

  it("folds a long verdict to its opening until the reader asks for the rest", () => {
    render({ summaryAvailable: true });
    expect(byTestId("arena-verdict-more")).toBeNull();
    // A verdict that never folded records no offer, so leaving it unexpanded is
    // distinguishable from there being nothing to expand.
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.verdictFolded).toBeUndefined();
    layoutProse(900);
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.verdictFolded).toBe(true);
    expect(byTestId("arena-verdict-more")).not.toBeNull();
    act(() => {
      fireEvent.click(byTestId("arena-verdict-more") as HTMLElement);
    });
    expect(byTestId("arena-verdict-more")).toBeNull();
    expect(container.textContent).toContain("The judge's report");
  });

  it("holds the summary where it is as it unfolds, so the rest opens below it", () => {
    let foldedWhenHeld: boolean | null = null;
    const hold = vi.fn<HoldStreamPosition>(() => {
      foldedWhenHeld = byTestId("arena-verdict-more") !== null;
    });
    render({ summaryAvailable: true, hold });
    layoutProse(900);
    act(() => {
      fireEvent.click(byTestId("arena-verdict-more") as HTMLElement);
    });
    expect(hold).toHaveBeenCalledTimes(1);
    expect(hold).toHaveBeenCalledWith(byTestId("arena-verdict-body"));
    expect(foldedWhenHeld).toBe(true);
    expect(byTestId("arena-verdict-more")).toBeNull();
  });

  it("folds a long report laid out on the answers' columns the same way", () => {
    const columnsReport = [
      "What each agent did",
      "Agent A created the draft and started the server. Agent B created the same draft.",
      "",
      "Where they differ",
      "| Aspect | Agent A | Agent B |",
      "| --- | --- | --- |",
      "| Frontmatter timestamp | 10:30:46 | 10:30:55 |",
    ].join("\n");
    render({
      summaryAvailable: true,
      comparison: { state: "completed", output: columnsReport } as never,
    });
    expect(byTestId("arena-summary-columns")).not.toBeNull();
    layoutProse(900);
    expect(byTestId("arena-verdict-more")).not.toBeNull();
    act(() => {
      fireEvent.click(byTestId("arena-verdict-more") as HTMLElement);
    });
    expect(byTestId("arena-verdict-more")).toBeNull();
    expect(byTestId("arena-summary-columns")).not.toBeNull();
  });

  it("lays each compared aspect out across both sides, so a longer cell keeps the row level", () => {
    const columnsReport = [
      "What each agent did",
      "Agent A added a footer. Agent B added a footer with a link.",
      "",
      "Where they differ",
      "| Aspect | Agent A | Agent B |",
      "| --- | --- | --- |",
      "| Footer text | A much longer value that wraps onto a second line | Short |",
      "| Markup | Plain | Link |",
    ].join("\n");
    render({
      summaryAvailable: true,
      comparison: { state: "completed", output: columnsReport } as never,
    });
    const cellsOf = (aspect: string) =>
      Array.from(container.querySelectorAll("div")).filter(
        (cell) => cell.childElementCount === 2 && cell.firstElementChild?.textContent === aspect,
      );
    for (const aspect of ["Footer text", "Markup"]) {
      const [a, b] = cellsOf(aspect);
      // Both sides' cells sit in one row, which takes the taller one's height.
      expect(a?.parentElement).toBe(b?.parentElement);
    }
    const sentenceA = byTestId("arena-summary-column-a");
    expect(sentenceA?.parentElement).toBe(byTestId("arena-summary-column-b")?.parentElement);
  });

  it("spans a brief's lead and closing line across both sides", () => {
    const brief = [
      "Agent A retries a failed upload; Agent B gives up after the first error.",
      "",
      "| Aspect | Agent A | Agent B |",
      "| --- | --- | --- |",
      "| Failed upload | Retries three times | Shows the error |",
      "",
      "Neither tests a slow network.",
    ].join("\n");
    render({
      summaryAvailable: true,
      comparison: { state: "completed", output: brief } as never,
    });
    expect(byTestId("arena-summary-columns")).not.toBeNull();
    // The lead is about both agents, so it sits in neither column.
    expect(byTestId("arena-summary-column-a")).toBeNull();
    const lead = Array.from(container.querySelectorAll("div")).find(
      (node) =>
        node.textContent ===
        "Agent A retries a failed upload; Agent B gives up after the first error.",
    );
    expect(lead?.closest('[data-testid="arena-summary-rows"]')).toBeNull();
    expect(byTestId("arena-summary-note")?.textContent).toBe("Neither tests a slow network.");
    expect(
      byTestId("arena-summary-note")?.closest('[data-testid="arena-summary-rows"]'),
    ).toBeNull();
    expect(byTestId("arena-summary-rows")?.textContent).toContain("Retries three times");
  });

  it("opens the change a summary value links to, marked on that side, until a tab is picked", () => {
    const brief = [
      "Agent A sets y to 20; Agent B sets it to 200.",
      "",
      "| Aspect | Agent A | Agent B |",
      "| --- | --- | --- |",
      "| New y | `y = 20` | `y = 200` |",
    ].join("\n");
    // B's link names a file Files changed does not list, so it leads nowhere and shows no icon.
    const links = [
      { row: 0, side: "a", file: "main.py", change: "add", line: 2, text: "y = 20" },
      { row: 0, side: "b", file: "gone.py", change: "add", line: 2, text: "y = 200" },
    ];
    render({
      summaryAvailable: true,
      comparison: { state: "completed", output: brief, links } as never,
    });
    expect(byTestId("arena-summary-link-0-b")).toBeNull();
    expect(byTestId("arena-inline-diff")).toBeNull();

    act(() => fireEvent.click(byTestId("arena-summary-link-0-a") as HTMLElement));
    const review = () => useArenaReviewStore.getState().byTurn["turn-1"];
    expect(review()?.tab).toBe("changes");
    expect(review()?.files).toEqual(["main.py"]);
    // The diff brought it into view, so opening the file again leaves the chat where it is.
    expect(review()?.link).toMatchObject({ file: "main.py", id: 1, shown: true });
    // Only the linked line, on its side.
    const marks = Array.from(container.querySelectorAll('[data-testid="arena-diff-link-mark"]'));
    expect(marks).toHaveLength(1);
    expect(marks[0]?.closest("[data-comparison-side]")?.getAttribute("data-comparison-side")).toBe(
      "a",
    );
    expect(marks[0]?.parentElement?.textContent).toContain("y = 20");

    act(() => fireEvent.click(byTestId("arena-review-tab-verdict") as HTMLElement));
    act(() => fireEvent.click(byTestId("arena-review-tab-changes") as HTMLElement));
    expect(review()?.link).toBeUndefined();
    expect(container.querySelector('[data-testid="arena-diff-link-mark"]')).toBeNull();
  });

  it("folds only above the height a short report stays under", () => {
    expect(verdictFolds(null)).toBe(false);
    expect(verdictFolds(0)).toBe(false);
    expect(verdictFolds(480)).toBe(false);
    expect(verdictFolds(481)).toBe(true);
  });

  it("opens on Verdict when it is already available", () => {
    render({ summaryAvailable: true });
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.shownTab).toBe("verdict");
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.tab).toBeUndefined();
  });

  it("opens on the changes when there is no verdict to land on", () => {
    render({ summaryAvailable: false });
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.shownTab).toBe("changes");
  });

  it("records the file it opens on, not only the ones the reader clicks", () => {
    // The card auto-selects a file when Changes opens. That file is on screen
    // and read, so telemetry has to see it; counting only clicks loses the
    // first file of every review.
    render({ summaryAvailable: true });
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.shownFile).toBeUndefined();

    act(() => {
      fireEvent.click(byTestId("arena-review-tab-changes") as HTMLElement);
    });
    const opened = useArenaReviewStore.getState().byTurn["turn-1"];
    expect(opened?.shownFile).toBe("main.py");
    expect(opened?.shownIndex).toBe(0);
    // Nothing was clicked, so the reader has still chosen no file of their own.
    expect(opened?.files).toBeUndefined();
  });

  it("closes the open diff from its row and opens it again", () => {
    render({ summaryAvailable: false });
    const row = () => byTestId("arena-changes-row-main.py") as HTMLElement;
    expect(byTestId("arena-inline-diff")).not.toBeNull();
    expect(row().getAttribute("aria-label")).toBe("Hide the diff of main.py");

    act(() => fireEvent.click(row()));
    expect(byTestId("arena-inline-diff")).toBeNull();
    expect(row().getAttribute("aria-label")).toBe("Show the diff of main.py");
    // Closed is the reader's choice, so the default file does not reopen on its own.
    render({ summaryAvailable: false });
    expect(byTestId("arena-inline-diff")).toBeNull();

    act(() => fireEvent.click(row()));
    expect(byTestId("arena-inline-diff")).not.toBeNull();
  });

  it("marks its diffs as this battle's, so review telemetry can tell them from another's", () => {
    render({ summaryAvailable: false });
    const viewer = byTestId("arena-inline-diff") as HTMLElement;
    expect(viewer.closest("[data-review-turn]")?.getAttribute("data-review-turn")).toBe("turn-1");
  });

  it("keeps several diffs open at once, each under its own row", () => {
    render({ summaryAvailable: false, diff: manyFiles(3) });
    const row = (file: string) => byTestId(`arena-changes-row-${file}`) as HTMLElement;
    act(() => fireEvent.click(row("src/f2.py")));
    expect(byTestId("arena-changes-diff-src/f0.py")).not.toBeNull();
    expect(byTestId("arena-changes-diff-src/f1.py")).toBeNull();
    expect(byTestId("arena-changes-diff-src/f2.py")).not.toBeNull();
    // The diff sits between its own row and the next one, not under the list, in one box with its
    // row so the row sticks only while its own diff is in view.
    const band = byTestId("arena-changes-diff-src/f0.py") as HTMLElement;
    expect(band.parentElement?.contains(row("src/f0.py"))).toBe(true);
    expect(band.parentElement?.contains(row("src/f1.py"))).toBe(false);
    expect(row("src/f0.py").compareDocumentPosition(band)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(band.compareDocumentPosition(row("src/f1.py"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(useArenaReviewStore.getState().byTurn["turn-1"]?.files).toEqual([
      "src/f0.py",
      "src/f2.py",
    ]);
  });

  it("records each file the reader opens, and nothing when one closes", () => {
    render({ summaryAvailable: false, diff: manyFiles(3) });
    const row = (file: string) => byTestId(`arena-changes-row-${file}`) as HTMLElement;
    const shown = () => useArenaReviewStore.getState().byTurn["turn-1"];
    expect(shown()?.shownFile).toBe("src/f0.py");
    act(() => fireEvent.click(row("src/f1.py")));
    expect(shown()?.shownFile).toBe("src/f1.py");
    expect(shown()?.shownIndex).toBe(1);
    // Closing the newest diff leaves the earlier one open but is not a new read of it.
    act(() => fireEvent.click(row("src/f1.py")));
    expect(shown()?.shownFile).toBe("src/f1.py");
    // Opening the same file again is a new opening, though the shown file does not change.
    const opens = shown()?.fileOpens;
    act(() => fireEvent.click(row("src/f1.py")));
    expect(shown()?.shownFile).toBe("src/f1.py");
    expect(shown()?.fileOpens).toBe((opens ?? 0) + 1);
  });

  it("shows eight rows and keeps the rest behind Show more, never hiding an open one", () => {
    render({ summaryAvailable: false, diff: manyFiles(12) });
    const rows = () => container.querySelectorAll('[data-testid^="arena-changes-row-"]');
    const more = () => byTestId("arena-changes-more") as HTMLElement;
    expect(rows()).toHaveLength(8);
    expect(more().textContent).toContain("Show 4 more files");

    act(() => fireEvent.click(more()));
    expect(rows()).toHaveLength(12);
    act(() => fireEvent.click(byTestId("arena-changes-row-src/f11.py") as HTMLElement));
    act(() => fireEvent.click(more()));
    // f11 is open, so it stays after the first eight on its own.
    expect(rows()).toHaveLength(9);
    expect(byTestId("arena-changes-diff-src/f11.py")).not.toBeNull();
    expect(more().textContent).toContain("Show 3 more files");
  });

  it("counts every file the battle changed, past the rows it shows", () => {
    render({ summaryAvailable: false, diff: manyFiles(30) });
    // The tab's count is a badge after its label.
    const changesTab = (byTestId("arena-review-tab-changes") as HTMLElement).textContent;
    expect(changesTab).toContain("Files changed");
    expect(changesTab?.endsWith("30")).toBe(true);
    expect(changesTab).not.toContain("(30)");
    expect((byTestId("arena-changes-more") as HTMLElement).textContent).toContain(
      "Show 22 more files",
    );
  });

  it("opens on a diverging file deep in the list without showing every row above it", () => {
    render({ summaryAvailable: false, diff: manyFiles(30, 20) });
    const rows = () =>
      Array.from(container.querySelectorAll('[data-testid^="arena-changes-row-"]')).map((row) =>
        row.getAttribute("data-testid"),
      );
    expect(rows()).toHaveLength(9);
    expect(rows()[8]).toBe("arena-changes-row-src/f20.py");
    expect(byTestId("arena-changes-diff-src/f20.py")).not.toBeNull();
    expect((byTestId("arena-changes-more") as HTMLElement).textContent).toContain(
      "Show 21 more files",
    );

    // Closing it leaves the row where it was, under the pointer that pressed it.
    act(() => fireEvent.click(byTestId("arena-changes-row-src/f20.py") as HTMLElement));
    expect(byTestId("arena-changes-diff-src/f20.py")).toBeNull();
    expect(rows()).toHaveLength(9);
    expect(rows()[8]).toBe("arena-changes-row-src/f20.py");
  });

  it("shows the changes alone when there is no verdict to read", () => {
    render({ summaryAvailable: false });
    // The switch holds Changes alone, so the review keeps the same head.
    expect(byTestId("arena-review-tab-verdict")).toBeNull();
    expect(byTestId("arena-review-tab-changes")).not.toBeNull();
    expect(byTestId("arena-inline-diff")).not.toBeNull();
  });

  it("lets the reader switch the diff between A beside B and one column", () => {
    render({ summaryAvailable: false });
    // jsdom measures no width, so the card opens in one column.
    expect(byTestId("arena-diff-layout")).not.toBeNull();
    const region = () => container.querySelector('[data-testid^="arena-diff-region-"]');
    expect(region()?.textContent).toContain("Agent A");
    expect(region()?.textContent).toContain("Agent B");
    act(() => {
      fireEvent.click(byTestId("arena-diff-layout-split") as HTMLElement);
    });
    expect(region()?.textContent).not.toContain("Agent A");
    expect(container.textContent).toContain("y = 20");
    expect(container.textContent).toContain("y = 200");
    act(() => {
      fireEvent.click(byTestId("arena-diff-layout-single") as HTMLElement);
    });
    expect(region()?.textContent).toContain("Agent A");
    expect(region()?.textContent).toContain("Agent B");
  });
});
