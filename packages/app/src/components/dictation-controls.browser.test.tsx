import React, { act, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DictationCancelButton,
  DictationComposerPanel,
  DictationWaveform,
} from "./dictation-controls";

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

function mount(node: React.ReactElement, width = 320) {
  const container = document.createElement("div");
  container.style.width = `${width}px`;
  container.style.display = "flex";
  document.body.appendChild(container);
  const root = createRoot(container);
  unmounts.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  act(() => root.render(node));
  return container;
}

it("fills the toolbar slot with dots and rests as equal static dots without a level", async () => {
  const container = mount(<DictationWaveform volume={0} live={false} reducedMotion />);
  const waveform = within(container).getByTestId("composer-dictation-waveform");
  expect(waveform.getBoundingClientRect().width).toBeGreaterThan(280);
  const dots = await within(container).findAllByTestId("composer-dictation-waveform-dot");
  expect(dots.length).toBeGreaterThan(30);
  expect(new Set(dots.map((dot) => dot.offsetHeight)).size).toBe(1);
  expect(waveform.getAttribute("aria-hidden")).toBe("true");
});

it("draws live input levels as taller dots on the right, and holds still with reduced motion", async () => {
  const live = mount(<DictationWaveform volume={1} live reducedMotion={false} />);
  await waitFor(() => {
    const dots = within(live).getAllByTestId("composer-dictation-waveform-dot");
    expect(dots[dots.length - 1].offsetHeight).toBeGreaterThan(dots[0].offsetHeight);
  });

  const still = mount(<DictationWaveform volume={1} live reducedMotion />);
  const stillDots = await within(still).findAllByTestId("composer-dictation-waveform-dot");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(new Set(stillDots.map((dot) => dot.offsetHeight)).size).toBe(1);
});

it("offers an accessible cancel button that fires once", () => {
  const onPress = vi.fn();
  const container = mount(
    <DictationCancelButton onPress={onPress} style={undefined} iconSize={16} />,
  );
  fireEvent.click(within(container).getByTestId("composer-dictation-cancel"));
  expect(within(container).getByLabelText("message.dictation.cancel")).toBeTruthy();
  expect(onPress).toHaveBeenCalledTimes(1);
});
