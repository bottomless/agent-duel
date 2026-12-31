import React, { act, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DictationCancelButton,
  DictationComposerPanel,
  DictationDraft,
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

function Draft({ draft, transcript, maxHeight }: DraftProps) {
  const view = useMemo(() => ({ phase: "recording" as const, transcript }), [transcript]);
  const style = useMemo(
    () => ({ display: "flex", flexDirection: "column", width: "100%", maxHeight }) as const,
    [maxHeight],
  );
  return (
    <div style={style}>
      <DictationDraft draft={draft} view={view} textStyle={undefined} />
    </div>
  );
}

interface DraftProps {
  draft: string;
  transcript: string;
  maxHeight?: number;
}

function renderDraft(props: DraftProps) {
  const container = mount(<Draft {...props} />);
  return within(container).getByTestId("composer-dictation-draft");
}

it("reads the draft and the spoken words as the one message they become", () => {
  expect(renderDraft({ draft: "Read the file.", transcript: "Then fix it." }).textContent).toBe(
    "Read the file. Then fix it.",
  );
  expect(renderDraft({ draft: "", transcript: "Then fix it." }).textContent).toBe("Then fix it.");
  expect(renderDraft({ draft: "Read the file.", transcript: "" }).textContent).toBe(
    "Read the file. message.dictation.listening",
  );
});

it("wraps a long transcript and grows with it, then follows its newest words", async () => {
  const transcript = `${"word ".repeat(80)}latest`;
  const short = renderDraft({ draft: "", transcript: "hello" });
  const long = renderDraft({ draft: "", transcript });
  expect(long.offsetHeight).toBeGreaterThan(short.offsetHeight * 2);
  expect(long.scrollWidth).toBeLessThanOrEqual(long.clientWidth);

  const capped = renderDraft({ draft: "", transcript, maxHeight: 60 });
  expect(capped.offsetHeight).toBe(60);
  await waitFor(() =>
    expect(capped.scrollTop + capped.clientHeight).toBeGreaterThanOrEqual(capped.scrollHeight - 1),
  );
});

it("wraps right-to-left text without clipping its end", () => {
  const draft = renderDraft({ draft: "", transcript: `${"كلمة ".repeat(60)}أخيرة` });
  expect(draft.scrollWidth).toBeLessThanOrEqual(draft.clientWidth);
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

it("keeps the words of a failed take in the panel, and leaves them to the draft before that", () => {
  const failed = renderPanel({ phase: "failed", transcript: "so far" });
  expect(within(failed).getByTestId("composer-dictation-transcript").textContent).toBe("so far");
  const processing = renderPanel({ phase: "processing", transcript: "so far" });
  expect(within(processing).queryByTestId("composer-dictation-transcript")).toBeNull();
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

it("shortens to a meter at the end of the row that follows the voice with reduced motion", async () => {
  const container = mount(<DictationWaveform volume={1} live reducedMotion compact />);
  const waveform = within(container).getByTestId("composer-dictation-waveform");
  expect(waveform.getBoundingClientRect().width).toBe(112);
  expect(waveform.getBoundingClientRect().left).toBeGreaterThan(
    container.getBoundingClientRect().left + 150,
  );
  await waitFor(() => {
    const dots = within(container).getAllByTestId("composer-dictation-waveform-dot");
    expect(dots[dots.length - 1].offsetHeight).toBeGreaterThan(dots[0].offsetHeight);
  });
});

it("cancels from an accessible button, and keeps it in place but inert when disabled", () => {
  const onPress = vi.fn();
  const enabled = mount(
    <DictationCancelButton onPress={onPress} disabled={false} style={undefined} iconSize={16} />,
  );
  expect(within(enabled).getByLabelText("message.dictation.cancel")).toBeTruthy();
  fireEvent.click(within(enabled).getByTestId("composer-dictation-cancel"));
  expect(onPress).toHaveBeenCalledTimes(1);

  const disabled = mount(
    <DictationCancelButton onPress={onPress} disabled style={undefined} iconSize={16} />,
  );
  fireEvent.click(within(disabled).getByTestId("composer-dictation-cancel"));
  expect(onPress).toHaveBeenCalledTimes(1);
});
