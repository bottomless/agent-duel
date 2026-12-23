/**
 * @vitest-environment jsdom
 */
import React from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";

vi.stubGlobal("React", React);

// The live clock is the only thing here that reaches for Reanimated; the stand-in
// keeps the start it is given, which is all the sleep tests read.
const liveElapsed = vi.hoisted(() => vi.fn((_props: { startedAt: Date }) => null));
vi.mock("@/components/message", () => ({ LiveElapsed: liveElapsed }));

// Electron is detected once and then cached, so a test that plays the desktop app says so here.
const platform = vi.hoisted(() => ({ isElectron: false }));
vi.mock("@/constants/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/constants/platform")>()),
  getIsElectron: () => platform.isElectron,
}));

import { ArenaRunMeta } from "./run-meta";

const FINISHED_RUN = {
  id: "run-a",
  side: "a",
  sessionID: "session-a",
  descendantSessionIDs: [],
  worktree: "/tmp/a",
  worktreeName: "a",
  worktreeActive: true,
  runState: "complete",
  durationMs: 1000,
  selectable: true,
  applicable: true,
  startedAt: "2026-09-14T12:00:00.000Z",
  promptMessageID: "prompt",
  messages: [],
  parts: {},
  diff: { files: 9, additions: 132, deletions: 26 },
} satisfies ArenaRun;

const UNCHANGED_RUN = {
  ...FINISHED_RUN,
  diff: { files: 0, additions: 0, deletions: 0 },
} satisfies ArenaRun;

describe("ArenaRunMeta", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  // Each rerender supplies a new immutable server snapshot.
  /* oxlint-disable react-perf/jsx-no-new-object-as-prop */
  it("changes from working to quiet and back when activity arrives", () => {
    vi.useFakeTimers();
    const start = new Date("2026-09-25T10:00:00Z");
    vi.setSystemTime(start);
    const run = {
      ...FINISHED_RUN,
      runState: "pending" as const,
      durationMs: null,
      startedAt: start.toISOString(),
      lastEventAt: start.toISOString(),
      diff: undefined,
    };
    const view = render(<ArenaRunMeta run={run} side="a" active />);
    const label = () => view.getByTestId("arena-run-meta-a").textContent;
    act(() => vi.advanceTimersByTime(89_999));
    expect(label()).toBe("Working·");
    act(() => vi.advanceTimersByTime(1));
    expect(label()).toBe("No recent activity·");
    view.rerender(
      <ArenaRunMeta run={{ ...run, lastEventAt: new Date().toISOString() }} side="a" active />,
    );
    expect(label()).toBe("Working·");
  });

  it("prioritizes input, retry and terminal state over silence in the rendered line", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-25T10:00:00Z"));
    const run = {
      ...FINISHED_RUN,
      runState: "pending" as const,
      durationMs: null,
      status: { type: "retry" },
      questions: [{ id: "question" }],
      diff: undefined,
    };
    const view = render(<ArenaRunMeta run={run} side="a" active />);
    const label = () => view.getByTestId("arena-run-meta-a").textContent;
    expect(label()).toBe("Waiting for your answer·");
    view.rerender(<ArenaRunMeta run={{ ...run, questions: [] }} side="a" active />);
    expect(label()).toBe("Retrying·");
    view.rerender(
      <ArenaRunMeta run={{ ...run, runState: "error", durationMs: 1000 }} side="a" active />,
    );
    expect(label()).toContain("Failed");
    expect(label()).not.toMatch(/Retrying|Waiting|No recent/);
  });

  it.each(["Continuing after response limit", "Continuing after model timeout"])(
    "shows %s and clears it when the run settles",
    (message) => {
      const run = {
        ...FINISHED_RUN,
        runState: "pending" as const,
        status: { type: "retry", attempt: 1, message },
      };
      const view = render(<ArenaRunMeta run={run} side="a" active />);
      expect(view.getByTestId("arena-run-meta-a").textContent).toContain(message);
      view.rerender(<ArenaRunMeta run={{ ...run, runState: "error" }} side="a" active />);
      expect(view.getByTestId("arena-run-meta-a").textContent).toContain("Failed");
      expect(view.getByTestId("arena-run-meta-a").textContent).not.toContain("Continuing");
    },
  );

  it("refreshes the clock and activity when a retained chat becomes active again", () => {
    vi.useFakeTimers();
    const start = new Date("2026-09-25T10:00:00Z");
    vi.setSystemTime(start);
    const run = {
      ...FINISHED_RUN,
      runState: "pending" as const,
      durationMs: null,
      startedAt: start.toISOString(),
      lastEventAt: start.toISOString(),
      diff: undefined,
    };
    const view = render(<ArenaRunMeta run={run} side="a" active />);
    view.rerender(<ArenaRunMeta run={run} side="a" active={false} />);
    act(() => vi.advanceTimersByTime(120_000));
    view.rerender(<ArenaRunMeta run={run} side="a" active />);
    expect(view.getByTestId("arena-run-meta-a").textContent).toBe("No recent activity·");
    view.rerender(
      <ArenaRunMeta run={{ ...run, lastEventAt: new Date().toISOString() }} side="a" active />,
    );
    expect(view.getByTestId("arena-run-meta-a").textContent).toBe("Working·");
  });

  /* oxlint-enable react-perf/jsx-no-new-object-as-prop */

  it("opens the run's changes from its diff stats", () => {
    const onOpenChanges = vi.fn();
    const view = render(
      <ArenaRunMeta run={FINISHED_RUN} side="a" active onOpenChanges={onOpenChanges} />,
    );

    const stat = view.getByTestId("arena-run-diff-open-a");
    expect(stat.textContent).toContain("9 files");
    fireEvent.click(stat);
    expect(onOpenChanges).toHaveBeenCalledTimes(1);
  });

  it("still reports the size of a change nothing can open", () => {
    const view = render(<ArenaRunMeta run={FINISHED_RUN} side="b" active />);

    expect(view.queryByTestId("arena-run-diff-open-b")).toBeNull();
    expect(view.getByTestId("arena-run-meta-b").textContent).toContain("9 files");
  });

  it("leaves a run with no changes alone", () => {
    const view = render(
      <ArenaRunMeta run={UNCHANGED_RUN} side="a" active onOpenChanges={vi.fn()} />,
    );

    expect(view.queryByTestId("arena-run-diff-open-a")).toBeNull();
    expect(view.getByTestId("arena-run-diff-a").textContent).toBe("No changes");
  });
});

describe("ArenaRunMeta after the machine sleeps", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    platform.isElectron = false;
    delete window.paseoDesktop;
  });

  const HOUR = 3_600_000;
  // The sleeps a test records stay app-wide, so each test runs on a day of its own.
  // A sleep stops the monotonic clock while the wall clock moves on.
  function sleepFor(ms: number) {
    vi.setSystemTime(Date.now() + ms);
  }
  function pendingRun(start: Date, extra: Partial<ArenaRun> = {}): ArenaRun {
    return {
      ...FINISHED_RUN,
      runState: "pending",
      durationMs: null,
      startedAt: start.toISOString(),
      lastEventAt: start.toISOString(),
      diff: undefined,
      ...extra,
    };
  }
  const startedAt = () => liveElapsed.mock.lastCall?.[0].startedAt.getTime();

  it("leaves the sleep out of the live clock but keeps the wall clock for the stall line", () => {
    vi.useFakeTimers();
    const start = new Date("2026-10-01T10:00:00Z");
    vi.setSystemTime(start);
    const view = render(<ArenaRunMeta run={pendingRun(start)} side="a" active />);
    expect(startedAt()).toBe(start.getTime());
    sleepFor(6 * HOUR);
    act(() => vi.advanceTimersByTime(1_000));
    expect(startedAt()).toBe(start.getTime() + 6 * HOUR);
    act(() => vi.advanceTimersByTime(9_000));
    const woke = new Date();
    view.rerender(
      <ArenaRunMeta run={pendingRun(start, { lastEventAt: woke.toISOString() })} side="a" active />,
    );
    expect(view.getByTestId("arena-run-meta-a").textContent).toBe("Working·");
    act(() => vi.advanceTimersByTime(90_000));
    expect(view.getByTestId("arena-run-meta-a").textContent).toBe("No recent activity·");
  });

  it("leaves out a sleep before a question, and one during it only once", () => {
    vi.useFakeTimers();
    const start = new Date("2026-10-02T10:00:00Z");
    vi.setSystemTime(start);
    const view = render(<ArenaRunMeta run={pendingRun(start)} side="a" active />);
    act(() => vi.advanceTimersByTime(30 * 60_000));
    sleepFor(2 * HOUR);
    act(() => vi.advanceTimersByTime(30 * 60_000));
    const askedAt = new Date().toISOString();
    view.rerender(
      <ArenaRunMeta
        run={pendingRun(start, {
          questions: [{ id: "question" }],
          userWaits: [{ startedAt: askedAt }],
        })}
        side="a"
        active
      />,
    );
    expect(view.getByTestId("arena-run-elapsed-a").textContent).toBe("1h");
    sleepFor(8 * HOUR);
    act(() => vi.advanceTimersByTime(5 * 60_000));
    expect(view.getByTestId("arena-run-elapsed-a").textContent).toBe("1h");
    const answeredAt = new Date();
    view.rerender(
      <ArenaRunMeta
        run={pendingRun(start, {
          userWaits: [{ startedAt: askedAt, endedAt: answeredAt.toISOString() }],
        })}
        side="a"
        active
      />,
    );
    expect(startedAt()).toBe(answeredAt.getTime() - HOUR);
  });

  it("keeps a sleep an inactive panel saw off the clock after the line remounts", () => {
    vi.useFakeTimers();
    const start = new Date("2026-10-03T10:00:00Z");
    vi.setSystemTime(start);
    const run = pendingRun(start);
    render(<ArenaRunMeta run={run} side="a" active={false} />);
    sleepFor(6 * HOUR);
    act(() => vi.advanceTimersByTime(1_000));
    expect(startedAt()).toBe(start.getTime() + 6 * HOUR);
    cleanup();
    render(<ArenaRunMeta run={run} side="a" active />);
    expect(startedAt()).toBe(start.getTime() + 6 * HOUR);
  });

  it("keeps a sleep that falls between two mounts of the line, before any check sees it", () => {
    vi.useFakeTimers();
    const start = new Date("2026-10-04T10:00:00Z");
    vi.setSystemTime(start);
    const run = pendingRun(start);
    render(<ArenaRunMeta run={run} side="a" active />);
    act(() => vi.advanceTimersByTime(5_000));
    sleepFor(6 * HOUR);
    cleanup();
    render(<ArenaRunMeta run={run} side="a" active />);
    expect(startedAt()).toBe(start.getTime());
    act(() => vi.advanceTimersByTime(1_000));
    expect(startedAt()).toBe(start.getTime() + 6 * HOUR);
  });

  it("leaves out a sleep the desktop app reports while the monotonic clock kept counting", async () => {
    vi.useFakeTimers();
    const start = new Date("2026-10-05T10:00:00Z");
    vi.setSystemTime(start);
    let reportSleep: (sleep: unknown) => void = () => {};
    platform.isElectron = true;
    window.paseoDesktop = {
      invoke: async () => [],
      events: {
        on: async (event, handler) => {
          if (event === "system-sleep") reportSleep = handler;
          return () => {};
        },
      },
    };
    render(<ArenaRunMeta run={pendingRun(start)} side="a" active />);
    await act(async () => {});
    act(() => vi.advanceTimersByTime(2 * 60_000));
    const suspendedAt = Date.now();
    // Windows' monotonic clock counts the sleep too, so the clock check sees nothing.
    act(() => vi.advanceTimersByTime(5 * 60_000));
    expect(startedAt()).toBe(start.getTime());
    act(() => reportSleep({ startMs: suspendedAt, endMs: Date.now() }));
    expect(startedAt()).toBe(start.getTime() + 5 * 60_000);
  });
});
