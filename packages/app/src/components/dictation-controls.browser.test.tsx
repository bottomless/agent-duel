import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { within } from "@testing-library/dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DictationOverlay } from "./dictation-controls";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const unmounts: Array<() => void> = [];

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
});

const noop = () => {};

function renderOverlay(previewText: string | null) {
  const container = document.createElement("div");
  container.style.width = "500px";
  document.body.appendChild(container);
  const root = createRoot(container);
  unmounts.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  const setPreviewText = (text: string | null) =>
    act(() =>
      root.render(
        <DictationOverlay
          volume={0.2}
          duration={3}
          isRecording
          isProcessing={false}
          status="recording"
          previewText={text}
          onCancel={noop}
          onAccept={noop}
          onAcceptAndSend={noop}
        />,
      ),
    );
  setPreviewText(previewText);
  return { container, setPreviewText };
}

/** Box of the rendered glyphs, not of the element that holds them. */
function inkRect(element: HTMLElement): DOMRect {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range.getBoundingClientRect();
}

function horizontalCenter(rect: DOMRect): number {
  return rect.left + rect.width / 2;
}

it("shows the live partial while recording and keeps the newest words visible", () => {
  const { container } = renderOverlay(`${"word ".repeat(60)}latest`);
  const line = within(container).getByText(/latest$/);
  const slot = line.parentElement as HTMLElement;
  expect(getComputedStyle(slot).overflow).toBe("hidden");
  expect(getComputedStyle(line).whiteSpace).toBe("pre");
  const lineRect = line.getBoundingClientRect();
  const slotRect = slot.getBoundingClientRect();
  expect(lineRect.width).toBeGreaterThan(slotRect.width);
  expect(Math.round(lineRect.right)).toBeLessThanOrEqual(Math.round(slotRect.right));
});

it("keeps the meter in place when the first partial arrives", () => {
  const { container, setPreviewText } = renderOverlay(null);
  const timerTop = within(container).getByText("00:03").getBoundingClientRect().top;

  setPreviewText("hello");

  expect(within(container).getByText("00:03").getBoundingClientRect().top).toBe(timerTop);
  const pill = container.firstElementChild as HTMLElement;
  expect(within(container).getByText("hello").getBoundingClientRect().bottom).toBeLessThanOrEqual(
    pill.getBoundingClientRect().bottom,
  );
});

it("centers a short partial under the meter", () => {
  const { container } = renderOverlay("hello");
  const meterRow = within(container).getByText("00:03").parentElement as HTMLElement;
  const text = inkRect(within(container).getByText("hello"));
  expect(horizontalCenter(text)).toBeCloseTo(horizontalCenter(meterRow.getBoundingClientRect()), 0);
});

it.each([
  ["English", `${"word ".repeat(60)}latest`, /latest$/, "latest"],
  ["Arabic", `${"كلمة ".repeat(60)}أخيرة`, /أخيرة$/, "أخيرة"],
])("keeps the last word of a long %s line inside the slot", (_name, text, pattern, lastWord) => {
  const { container } = renderOverlay(text);
  const line = within(container).getByText(pattern);
  const slot = line.parentElement as HTMLElement;
  const textNode = line.firstChild as Text;
  const start = textNode.data.lastIndexOf(lastWord);
  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, start + lastWord.length);
  const word = range.getBoundingClientRect();
  const slotRect = slot.getBoundingClientRect();
  expect(word.width).toBeGreaterThan(0);
  expect(Math.round(word.left)).toBeGreaterThanOrEqual(Math.round(slotRect.left));
  expect(Math.round(word.right)).toBeLessThanOrEqual(Math.round(slotRect.right));
});
