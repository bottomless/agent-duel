import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, StyleSheet, View } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { useArenaReviewStore } from "./review-state";
import { VerdictFold } from "./verdict-body";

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

/** A summary 600 px tall, so it folds, at the top of a chat that scrolls. */
async function renderInChat(): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted = { root, container };
  act(() =>
    root.render(
      <div data-testid="chat" style={CHAT_STYLE}>
        <VerdictFold turnId="turn-1">
          <View style={styles.summary}>
            <Pressable accessibilityRole="button" style={styles.shownLink} testID="shown-link" />
            <Pressable accessibilityRole="button" style={styles.cutLink} testID="cut-link" />
          </View>
        </VerdictFold>
        <div style={REST_OF_CHAT_STYLE} />
      </div>,
    ),
  );
  await vi.waitFor(() => expect(folded()).toBe(true));
  return find("chat");
}

describe("a folded summary", () => {
  it("leaves the wheel to the chat", async () => {
    const chat = await renderInChat();
    await userEvent.wheel(find("arena-verdict-body"), { delta: { y: 120 } });
    await vi.waitFor(() => expect(chat.scrollTop).toBeGreaterThan(0));
    // Its text did not scroll under it.
    const body = find("arena-verdict-body").getBoundingClientRect();
    expect(find("arena-verdict-prose").getBoundingClientRect().top).toBe(body.top);
    expect(folded()).toBe(true);
  });

  it("opens when Tab reaches a link past the cut", async () => {
    const chat = await renderInChat();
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
});

const styles = StyleSheet.create({
  summary: { height: 600 },
  shownLink: { position: "absolute", top: 100, width: 20, height: 20 },
  cutLink: { position: "absolute", top: 450, width: 20, height: 20 },
});
