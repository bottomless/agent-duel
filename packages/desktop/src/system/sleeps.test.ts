import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  powerMonitor: null as EventEmitter | null,
  sent: [] as { window: string; channel: string; payload: unknown }[],
  windows: [] as string[],
}));
vi.mock("electron", () => ({
  powerMonitor: {
    on: (event: string, listener: () => void) => mocks.powerMonitor?.on(event, listener),
  },
  BrowserWindow: {
    getAllWindows: () =>
      mocks.windows.map((window) => ({
        webContents: {
          send: (channel: string, payload: unknown) =>
            mocks.sent.push({ window, channel, payload }),
        },
      })),
  },
}));

// The record lives for the whole app, so each test loads it afresh.
async function loadSleeps() {
  vi.resetModules();
  return await import("./sleeps");
}

describe("the machine's sleeps the desktop app records", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T01:23:23Z"));
    mocks.powerMonitor = new EventEmitter();
    mocks.sent.length = 0;
    mocks.windows = ["main", "second"];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends each suspend-to-resume to every window and keeps it for later readers", async () => {
    const { listSystemSleeps, recordSystemSleeps } = await loadSleeps();
    recordSystemSleeps();
    const suspendedAt = Date.now();
    mocks.powerMonitor?.emit("suspend");
    vi.setSystemTime(suspendedAt + 320_000);
    mocks.powerMonitor?.emit("resume");

    const sleep = { startMs: suspendedAt, endMs: suspendedAt + 320_000 };
    expect(mocks.sent).toEqual([
      { window: "main", channel: "paseo:event:system-sleep", payload: sleep },
      { window: "second", channel: "paseo:event:system-sleep", payload: sleep },
    ]);
    vi.setSystemTime(suspendedAt + 3_600_000);
    mocks.powerMonitor?.emit("suspend");
    vi.setSystemTime(suspendedAt + 7_200_000);
    mocks.powerMonitor?.emit("resume");
    expect(listSystemSleeps()).toEqual([
      sleep,
      { startMs: suspendedAt + 3_600_000, endMs: suspendedAt + 7_200_000 },
    ]);
  });

  it("records nothing for a resume it saw no suspend for", async () => {
    const { listSystemSleeps, recordSystemSleeps } = await loadSleeps();
    recordSystemSleeps();
    mocks.powerMonitor?.emit("resume");
    expect(listSystemSleeps()).toEqual([]);
    expect(mocks.sent).toEqual([]);
  });
});
