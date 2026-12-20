import { BrowserWindow, powerMonitor } from "electron";

/** A stretch of wall-clock time the machine slept through, from its suspend to its resume. */
export interface SystemSleep {
  startMs: number;
  endMs: number;
}

const SYSTEM_SLEEP_EVENT = "paseo:event:system-sleep";

const sleeps: SystemSleep[] = [];
let suspendedAtMs: number | null = null;

/**
 * Records every sleep of the machine for a running battle's clock to leave out. The renderer
 * cannot see a sleep on Windows by itself: Chromium's monotonic clock keeps counting through one
 * there. The record lasts as long as the app, so a window that reloads or mounts its first battle
 * heading after a sleep still reads it. Call after the app is ready.
 */
export function recordSystemSleeps(): void {
  powerMonitor.on("suspend", () => {
    suspendedAtMs = Date.now();
  });
  powerMonitor.on("resume", () => {
    if (suspendedAtMs === null) return;
    const sleep = { startMs: suspendedAtMs, endMs: Date.now() };
    suspendedAtMs = null;
    sleeps.push(sleep);
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(SYSTEM_SLEEP_EVENT, sleep);
    }
  });
}

export function listSystemSleeps(): SystemSleep[] {
  return [...sleeps];
}
