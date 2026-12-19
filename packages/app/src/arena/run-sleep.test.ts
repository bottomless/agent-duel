/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArenaSleepInterval } from "./run-stats";

const HOUR = 3_600_000;

/**
 * Answers like the desktop app's main process: it records every sleep for as long as the app runs
 * and sends each new one to the windows listening for it.
 */
function installDesktop(recorded: ArenaSleepInterval[] = []) {
  const listeners = new Set<(payload: unknown) => void>();
  window.paseoDesktop = {
    invoke: async (command) => (command === "desktop_get_system_sleeps" ? [...recorded] : null),
    events: {
      on: async (event, handler) => {
        if (event !== "system-sleep") return () => {};
        listeners.add(handler);
        return () => {
          listeners.delete(handler);
        };
      },
    },
  };
  return {
    sleep(sleep: ArenaSleepInterval) {
      recorded.push(sleep);
      for (const listener of listeners) listener(sleep);
    },
    listenerCount: () => listeners.size,
  };
}

// The store is app-wide, so each test loads it afresh.
async function loadStore() {
  vi.resetModules();
  return await import("./run-sleep");
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe("the sleeps a running clock leaves out", () => {
  afterEach(() => {
    delete window.paseoDesktop;
    vi.useRealTimers();
  });

  it("include a sleep the desktop app reports though the monotonic clock kept counting", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-05T10:00:00Z"));
    const desktop = installDesktop();
    const { getArenaSleeps, subscribeArenaSleeps } = await loadStore();
    const stop = subscribeArenaSleeps(() => {});
    await settle();
    const suspendedAt = Date.now();
    // On Windows both clocks run on through a sleep, so the clock check sees nothing.
    vi.advanceTimersByTime(5 * 60_000);
    expect(getArenaSleeps()).toEqual([]);
    desktop.sleep({ startMs: suspendedAt, endMs: Date.now() });
    expect(getArenaSleeps()).toEqual([{ startMs: suspendedAt, endMs: suspendedAt + 5 * 60_000 }]);
    stop();
  });

  it("include the sleeps the desktop app recorded before the first battle heading mounted", async () => {
    const before = { startMs: Date.now() - 3 * HOUR, endMs: Date.now() - HOUR };
    installDesktop([before]);
    const { getArenaSleeps, subscribeArenaSleeps } = await loadStore();
    const stop = subscribeArenaSleeps(() => {});
    await settle();
    expect(getArenaSleeps()).toEqual([before]);
    stop();
  });

  it("catch up on a sleep reported while no battle heading was mounted", async () => {
    const desktop = installDesktop();
    const { getArenaSleeps, subscribeArenaSleeps } = await loadStore();
    const first = subscribeArenaSleeps(() => {});
    await settle();
    first();
    expect(desktop.listenerCount()).toBe(0);
    const unseen = { startMs: Date.now() - 2 * HOUR, endMs: Date.now() - HOUR };
    desktop.sleep(unseen);
    expect(getArenaSleeps()).toEqual([]);
    const second = subscribeArenaSleeps(() => {});
    await settle();
    expect(getArenaSleeps()).toEqual([unseen]);
    second();
  });

  it("count a sleep that both the desktop app and the clock check saw once", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-06T10:00:00Z"));
    const desktop = installDesktop();
    const { getArenaSleeps, subscribeArenaSleeps } = await loadStore();
    const notified = vi.fn();
    const stop = subscribeArenaSleeps(notified);
    await settle();
    vi.advanceTimersByTime(5_000);
    const suspendedAt = Date.now();
    // On macOS and Linux the monotonic clock stops while the machine sleeps.
    vi.setSystemTime(suspendedAt + 6 * HOUR);
    vi.advanceTimersByTime(1_000);
    expect(getArenaSleeps()).toEqual([
      { startMs: suspendedAt + 1_000, endMs: suspendedAt + 6 * HOUR + 1_000 },
    ]);
    desktop.sleep({ startMs: suspendedAt, endMs: suspendedAt + 6 * HOUR + 200 });
    expect(getArenaSleeps()).toEqual([
      { startMs: suspendedAt, endMs: suspendedAt + 6 * HOUR + 200 },
    ]);
    expect(notified).toHaveBeenCalledTimes(2);
    stop();
  });
});
