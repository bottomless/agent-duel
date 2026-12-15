import React, { act, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { fireEvent, within } from "@testing-library/dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DictationComposerPanel } from "./dictation-controls";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const unmounts: Array<() => void> = [];

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
});

interface PanelProps {
  phase: "recording" | "paused" | "processing" | "failed";
  transcript: string;
  errorText?: string;
  onRetry?: () => void;
  onDiscard?: () => void;
}

function Panel({ phase, transcript, ...rest }: PanelProps) {
  const view = useMemo(
    () => ({ phase, transcript, canRetry: phase === "failed" }),
    [phase, transcript],
  );
  return <DictationComposerPanel view={view} {...rest} />;
}

function renderPanel(props: PanelProps) {
  const container = document.createElement("div");
  container.style.width = "320px";
  document.body.appendChild(container);
  const root = createRoot(container);
  unmounts.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  act(() => root.render(<Panel {...props} />));
  return container;
}

it("wraps a long transcript and grows with it so the whole sentence stays visible", () => {
  const short = renderPanel({ phase: "recording", transcript: "hello" });
  const shortHeight = within(short).getByTestId("composer-dictation-transcript").offsetHeight;

  const long = renderPanel({
    phase: "recording",
    transcript: `${"word ".repeat(80)}latest`,
  });
  const line = within(long).getByTestId("composer-dictation-transcript");
  expect(getComputedStyle(line).whiteSpace).toBe("pre-wrap");
  expect(line.offsetHeight).toBeGreaterThan(shortHeight * 2);
  expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth);
  expect(line.textContent).toMatch(/latest$/);
});

it("wraps right-to-left text without clipping its end", () => {
  const container = renderPanel({
    phase: "recording",
    transcript: `${"كلمة ".repeat(60)}أخيرة`,
  });
  const line = within(container).getByTestId("composer-dictation-transcript");
  expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth);
  expect(line.getBoundingClientRect().right).toBeLessThanOrEqual(
    container.getBoundingClientRect().right,
  );
});

it("keeps retry and discard inside the panel after a failure", () => {
  const onRetry = vi.fn();
  const onDiscard = vi.fn();
  const container = renderPanel({
    phase: "failed",
    transcript: "",
    errorText: "network down",
    onRetry,
    onDiscard,
  });
  expect(within(container).getByTestId("composer-dictation-status")).toBeTruthy();
  fireEvent.click(within(container).getByTestId("composer-dictation-retry"));
  fireEvent.click(within(container).getByTestId("composer-dictation-discard"));
  expect(onRetry).toHaveBeenCalledTimes(1);
  expect(onDiscard).toHaveBeenCalledTimes(1);
});

it("offers no retry while recording or processing", () => {
  for (const phase of ["recording", "paused", "processing"] as const) {
    const container = renderPanel({ phase, transcript: "so far" });
    expect(within(container).queryByTestId("composer-dictation-retry")).toBeNull();
    expect(within(container).queryByTestId("composer-dictation-discard")).toBeNull();
  }
});
