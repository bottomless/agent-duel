/**
 * @vitest-environment jsdom
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

// The tooltip animates with reanimated, which jsdom cannot host. Its trigger is the button
// itself, so the stand-in keeps that button and drops the hover label.
vi.mock("@/components/ui/tooltip", async () => {
  const { Pressable } = await import("react-native");
  return {
    Tooltip: ({ children }: { children: React.ReactElement }) => children,
    TooltipTrigger: (props: React.ComponentProps<typeof Pressable>) => <Pressable {...props} />,
    TooltipContent: () => null,
  };
});

vi.mock("./file-diff-query", async () =>
  (await import("./review-fixtures.test-helpers")).fileDiffQueryStandIn(),
);

import { InlineFileDiff, openChangesFiles, toggleChangesFile } from "./inline-file-diff";
import { copiedCode } from "./base-relative-view";
import { arenaChangesRows } from "./changes-rows";
import type { ArenaComparisonDiff, ArenaSide } from "@getpaseo/protocol/arena/rpc-schemas";
import type { ArenaDiffLayout } from "./diff-layout";
import {
  rewrite,
  sameResult,
  sameResultPastBudget,
  servedFileDiffs,
  shortConflict,
} from "./review-fixtures.test-helpers";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function byTestId(testId: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

/** `main.py`'s diff as `fixture` served it; building a fixture is what serves its files. */
function mainDiff(
  _fixture: ArenaComparisonDiff,
  layout: ArenaDiffLayout,
  turnId = "turn-1",
  waitingFor?: ArenaSide,
) {
  return (
    <InlineFileDiff
      serverId="server-1"
      agentId="agent-1"
      turnId={turnId}
      file="main.py"
      layout={layout}
      waitingFor={waitingFor}
    />
  );
}

describe("copiedCode", () => {
  it("empties the blank lines' placeholders and keeps a line that is one space", () => {
    expect(copiedCode("a\n\u00a0\nb\n \nc")).toBe("a\n\nb\n \nc");
  });
});

describe("InlineFileDiff", () => {
  it("shows the original line alongside both independently changed results", () => {
    act(() => {
      root.render(mainDiff(shortConflict(), "split"));
    });
    expect(
      Array.from(container.querySelectorAll("[data-change=remove]")).some(
        (element) => element.textContent === "y = 2",
      ),
    ).toBe(true);
    expect(container.textContent).toContain("y = 20");
    expect(container.textContent).toContain("y = 200");
  });

  it("stacks each region's A and B diffs in one column", () => {
    act(() => {
      root.render(mainDiff(shortConflict(), "single"));
    });
    expect(byTestId("arena-inline-diff")).not.toBeNull();
    expect(
      Array.from(container.querySelectorAll("[data-comparison-side]")).map((node) =>
        node.getAttribute("data-comparison-side"),
      ),
    ).toEqual(["a", "b"]);
    expect(container.textContent).toContain("Agent A");
    expect(container.textContent).toContain("y = 2");
    expect(container.textContent).toContain("y = 200");
    expect(byTestId("arena-combined-direct-note")).toBeNull();
  });

  it("faces the two versions of a conflict side by side", () => {
    act(() => {
      root.render(mainDiff(shortConflict(), "split"));
    });
    expect(byTestId("arena-inline-diff")).not.toBeNull();
    expect(byTestId("arena-combined-conflict")).toBeNull();
    expect(container.textContent).toContain("Agent A");
    expect(container.textContent).toContain("y = 20");
    expect(container.textContent).toContain("y = 200");
  });

  it("keeps the original visible for a rewrite in either layout", () => {
    act(() => {
      root.render(mainDiff(rewrite(), "single"));
    });
    expect(byTestId("arena-combined-direct-note")).toBeNull();
    expect(container.textContent).toContain("x = 0");
    expect(byTestId("arena-combined-conflict")).toBeNull();
    expect(container.textContent).toContain("a_0 = 0");
    expect(container.textContent).toContain("b_0 = 0");
    act(() => {
      root.render(mainDiff(rewrite(), "split"));
    });
    expect(byTestId("arena-combined-direct-note")).toBeNull();
    expect(container.textContent).toContain("x = 0");
    expect(container.textContent).toContain("a_0 = 0");
    expect(container.textContent).toContain("b_0 = 0");
  });

  it("reads a file both changed the same way as the change both made", () => {
    act(() => {
      root.render(mainDiff(sameResult(), "single"));
    });
    expect(byTestId("arena-inline-diff-note")).toBeNull();
    expect(byTestId("arena-inline-diff")).not.toBeNull();
    expect(container.textContent).toContain("y = 2");
    expect(container.querySelector('[aria-label="Added by both agents"]')).not.toBeNull();
    act(() => {
      root.render(mainDiff(sameResult(), "split"));
    });
    expect(byTestId("arena-inline-diff")).not.toBeNull();
    expect(container.textContent).toContain("y = 2");
  });

  it("shows shared removals without a limitation note past the matrix budget", () => {
    act(() => {
      root.render(mainDiff(sameResultPastBudget(), "single"));
    });
    expect(byTestId("arena-inline-diff-note")).toBeNull();
    expect(byTestId("arena-inline-diff")).not.toBeNull();
    expect(byTestId("arena-combined-base-note")).toBeNull();
    expect(container.textContent).toContain("line 0");
    expect(container.querySelector('[aria-label="Removed by both agents"]')).not.toBeNull();
  });

  it("says so when both produced the same file and there is no base to read it against", () => {
    const diff = sameResult();
    delete servedFileDiffs.get("main.py")!.file.base;
    act(() => {
      root.render(mainDiff(diff, "single"));
    });
    expect(byTestId("arena-inline-diff")).toBeNull();
    expect(byTestId("arena-inline-diff-note")?.textContent).toContain("The original was not sent");
  });

  it("expands one agent into the full viewer and restores the diff's place and keyboard focus", () => {
    // The diff scrolls with the chat it sits in, so Back puts the diff back where it was on screen.
    container.style.overflowY = "auto";
    const diff = shortConflict();
    act(() => root.render(mainDiff(diff, "split")));
    const viewer = byTestId("arena-inline-diff")!;
    // jsdom lays nothing out: the diff sits 1000px down the chat.
    viewer.getBoundingClientRect = () => ({ top: 1000 - container.scrollTop }) as DOMRect;
    container.scrollTop = 120;
    const expand = container.querySelector<HTMLElement>('[aria-label="Expand Agent A"]')!;
    act(() => expand.click());
    expect(viewer.getAttribute("data-detail-side")).toBe("a");
    expect(container.querySelector('[data-comparison-side="b"]')).toBeNull();
    expect(container.textContent).toContain("y = 2");
    expect(container.textContent).not.toContain("y = 200");
    container.scrollTop = 400;
    act(() => container.querySelector<HTMLElement>('[aria-label="Back to comparison"]')!.click());
    expect(viewer.getAttribute("data-detail-side")).toBe("both");
    expect(container.scrollTop).toBe(120);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Expand Agent A");
    act(() => container.querySelector<HTMLElement>('[aria-label="Expand Agent B"]')!.click());
    act(() => viewer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(viewer.getAttribute("data-detail-side")).toBe("both");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Expand Agent B");
  });

  it("says it is reading a file whose contents have not arrived", () => {
    servedFileDiffs.delete("other.py");
    act(() =>
      root.render(
        <InlineFileDiff
          serverId="server-1"
          agentId="agent-1"
          turnId="turn-1"
          file="other.py"
          layout="split"
        />,
      ),
    );
    expect(byTestId("arena-inline-diff")).toBeNull();
    expect(byTestId("arena-inline-diff-loading")?.textContent).toContain("Loading diff");
  });

  it("keeps the working side's column as a placeholder beside the finished side", () => {
    act(() => {
      root.render(mainDiff(shortConflict(), "split", "turn-1", "a"));
    });
    expect(byTestId("arena-diff-pending-a")?.textContent).toContain("Agent A is still working");
    expect(container.textContent).toContain("y = 200");
    expect(container.textContent).not.toContain("y = 20\n");
    expect(byTestId("arena-diff-back")).toBeNull();
    expect(container.querySelector('[aria-label="Expand Agent A"]')).toBeNull();
    expect(container.querySelector('[aria-label="Expand Agent B"]')).not.toBeNull();
  });

  it("stacks the working side as one line per region in one column", () => {
    act(() => {
      root.render(mainDiff(shortConflict(), "single", "turn-1", "b"));
    });
    const pending = byTestId("arena-diff-pending-b");
    expect(pending?.textContent).toBe(
      "Agent Bis still working · its version of this region appears here",
    );
    expect(container.textContent).toContain("y = 20");
    expect(container.textContent).not.toContain("y = 200");
    expect(container.querySelector('[aria-label="Expand Agent B"]')).toBeNull();
  });

  it("keeps the first result's diff while the full one is read", () => {
    act(() => root.render(mainDiff(shortConflict(), "split", "turn-1", "b")));
    expect(byTestId("arena-diff-pending-b")).not.toBeNull();
    // The other side landed, so the file is read again, and nothing has arrived yet.
    servedFileDiffs.delete("main.py");
    act(() =>
      root.render(
        <InlineFileDiff
          serverId="server-1"
          agentId="agent-1"
          turnId="turn-1"
          file="main.py"
          layout="split"
        />,
      ),
    );
    expect(byTestId("arena-inline-diff-loading")).toBeNull();
    expect(byTestId("arena-diff-pending-b")).not.toBeNull();
  });

  it("names its file on the viewer, so a scroll is credited to the right diff", () => {
    act(() => root.render(mainDiff(shortConflict(), "split")));
    expect(byTestId("arena-inline-diff")?.getAttribute("data-diff-file")).toBe("main.py");
  });

  it("resets detail mode when the layout or turn changes", () => {
    const diff = shortConflict();
    act(() => root.render(mainDiff(diff, "split")));
    act(() => container.querySelector<HTMLElement>('[aria-label="Expand Agent A"]')!.click());
    act(() => root.render(mainDiff(diff, "single")));
    expect(byTestId("arena-inline-diff")?.getAttribute("data-detail-side")).toBe("both");
    act(() => container.querySelector<HTMLElement>('[aria-label="Expand Agent A"]')!.click());
    act(() => root.render(mainDiff(diff, "single", "next-turn")));
    expect(byTestId("arena-inline-diff")?.getAttribute("data-detail-side")).toBe("both");
  });
});

describe("openChangesFiles", () => {
  const rows = arenaChangesRows(shortConflict());

  it("opens the default file until the reader chooses", () => {
    expect(openChangesFiles(rows, undefined)).toEqual(["main.py"]);
  });

  it("keeps every diff closed once the reader closed them", () => {
    expect(openChangesFiles(rows, [])).toEqual([]);
  });

  it("drops chosen files that are gone, and falls back to the default when none are left", () => {
    expect(openChangesFiles(rows, ["deleted.py", "main.py"])).toEqual(["main.py"]);
    expect(openChangesFiles(rows, ["deleted.py"])).toEqual(["main.py"]);
  });
});

describe("toggleChangesFile", () => {
  it("opens a closed file after the ones already open and closes an open one", () => {
    expect(toggleChangesFile(["a.py"], "b.py")).toEqual(["a.py", "b.py"]);
    expect(toggleChangesFile(["a.py", "b.py"], "a.py")).toEqual(["b.py"]);
    expect(toggleChangesFile(["a.py"], "a.py")).toEqual([]);
  });
});
