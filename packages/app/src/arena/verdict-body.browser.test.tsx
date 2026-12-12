import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, StyleSheet, View } from "react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { useArenaReviewStore } from "./review-state";
import { parseSummaryColumns } from "./summary-columns";
import { SummaryColumnsView } from "./summary-columns-view";
import { VerdictBody, VerdictFold } from "./verdict-body";

const CHAT_STYLE = { height: 500, overflowY: "auto" } as const;
const REST_OF_CHAT_STYLE = { height: 1000 } as const;

let mounted: { root: Root; container: HTMLElement } | null = null;

afterEach(() => {
  act(() => mounted?.root.unmount());
  mounted?.container.remove();
  mounted = null;
  useArenaReviewStore.setState({ byTurn: {} });
});

function find(testId: string): HTMLElement {
  const element = document.querySelector(`[data-testid="${testId}"]`);
  if (!(element instanceof HTMLElement)) throw new Error(`${testId} is not on the page`);
  return element;
}

const folded = () => document.querySelector('[data-testid="arena-verdict-more"]') !== null;

/** Puts a summary tall enough to fold at the top of a chat that scrolls. */
async function renderInChat(summary: ReactNode, width?: number): Promise<HTMLElement> {
  const container = document.createElement("div");
  if (width) container.style.width = `${width}px`;
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted = { root, container };
  const queryClient = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <div data-testid="chat" style={CHAT_STYLE}>
          {summary}
          <div style={REST_OF_CHAT_STYLE} />
        </div>
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(folded()).toBe(true));
  return find("chat");
}

/** A summary 600 px tall with no rows, and a link on each side of where it is cut. */
function LinkedSummary() {
  return (
    <VerdictFold turnId="turn-1">
      <View style={styles.summary}>
        <Pressable accessibilityRole="button" style={styles.shownLink} testID="shown-link" />
        <Pressable accessibilityRole="button" style={styles.cutLink} testID="cut-link" />
      </View>
    </VerdictFold>
  );
}

const REPORT = [
  "Both add due dates to the list, but only Agent A's list still shows the completed tasks.",
  "",
  "| Aspect | Agent A | Agent B |",
  "|---|---|---|",
  ...Array.from(
    { length: 12 },
    (_, index) => `| Aspect ${index + 1} | What \`a\` does here | What \`b\` does here instead |`,
  ),
].join("\n");

function ReportOnColumns() {
  return (
    <VerdictFold turnId="turn-1">
      <SummaryColumnsView columns={parseSummaryColumns(REPORT)!} />
    </VerdictFold>
  );
}

/** Every line of text in the summary, shown or not. */
function textLines(): DOMRect[] {
  const walker = document.createTreeWalker(find("arena-verdict-prose"), NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const lines: DOMRect[] = [];
  while (walker.nextNode()) {
    range.selectNodeContents(walker.currentNode);
    lines.push(...range.getClientRects());
  }
  return lines;
}

describe("a folded summary", () => {
  it("leaves the wheel to the chat", async () => {
    const chat = await renderInChat(<LinkedSummary />);
    await userEvent.wheel(find("arena-verdict-body"), { delta: { y: 120 } });
    await vi.waitFor(() => expect(chat.scrollTop).toBeGreaterThan(0));
    // Its text did not scroll under it.
    const body = find("arena-verdict-body").getBoundingClientRect();
    expect(find("arena-verdict-prose").getBoundingClientRect().top).toBe(body.top);
    expect(folded()).toBe(true);
  });

  it("opens when Tab reaches a link past the cut", async () => {
    const chat = await renderInChat(<LinkedSummary />);
    act(() => find("shown-link").focus());
    expect(folded()).toBe(true);
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(find("cut-link"));
    await vi.waitFor(() => expect(folded()).toBe(false));
    const link = find("cut-link").getBoundingClientRect();
    const view = chat.getBoundingClientRect();
    expect(link.top).toBeGreaterThanOrEqual(view.top);
    expect(link.bottom).toBeLessThanOrEqual(view.bottom);
  });

  it.each([
    { layout: "on the answers' columns", width: 1000, summary: <ReportOnColumns /> },
    { layout: "with one side above the other", width: 380, summary: <ReportOnColumns /> },
    {
      layout: "as Markdown",
      width: 560,
      summary: <VerdictBody turnId="turn-1" output={REPORT} />,
    },
  ])("is cut between two rows, laid out $layout", async ({ width, summary }) => {
    await renderInChat(summary, width);
    const cut = find("arena-verdict-prose").parentElement!.getBoundingClientRect().bottom;
    const lines = textLines();
    const shown = lines.filter((line) => line.top < cut);
    expect(shown.length).toBeLessThan(lines.length);
    expect(cut - Math.max(...shown.map((line) => line.bottom))).toBeGreaterThanOrEqual(8);
  });
});

const styles = StyleSheet.create({
  summary: { height: 600 },
  shownLink: { position: "absolute", top: 100, width: 20, height: 20 },
  cutLink: { position: "absolute", top: 450, width: 20, height: 20 },
});
