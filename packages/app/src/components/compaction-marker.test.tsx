/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);

vi.mock("@/components/markdown/renderer", () => ({
  MarkdownRenderer: ({ text }: { text: string }) => (
    <div data-testid="summary-markdown">{text}</div>
  ),
}));

const { CompactionMarker } = await import("./message");

afterEach(cleanup);

describe("CompactionMarker", () => {
  it("opens the summary the agent continued from", () => {
    const view = render(<CompactionMarker status="completed" summary="## Objective" />);
    expect(view.queryByTestId("compaction-summary")).toBeNull();

    fireEvent.click(view.getByTestId("compaction-marker-toggle"));
    expect(view.getByTestId("summary-markdown").textContent).toBe("## Objective");

    fireEvent.click(view.getByTestId("compaction-marker-toggle"));
    expect(view.queryByTestId("compaction-summary")).toBeNull();
  });

  it.each([
    { status: "loading", summary: "## Objective", label: "Compacting..." },
    { status: "completed", summary: undefined, label: "Context compacted" },
    { status: "failed", summary: undefined, label: "Context compaction failed" },
  ] as const)(
    "has nothing to open while $status without a summary",
    ({ status, summary, label }) => {
      const view = render(<CompactionMarker status={status} summary={summary} />);
      expect(view.getByText(label)).toBeTruthy();
      expect(view.queryByTestId("compaction-marker-toggle")).toBeNull();
    },
  );
});
