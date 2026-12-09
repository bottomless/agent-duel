import { BrowserWindow, ipcMain } from "electron";

export interface RunningWork {
  report(windowId: number, running: boolean): void;
  closed(windowId: number): void;
  hasRunningWork(): boolean;
}

/**
 * Whether an agent or a battle side is working, as the windows last reported it. Quit asks the
 * renderer, not the daemon: the daemon refuses every connection without the renderer's signed-in
 * session. A closed window's report goes with it, except the last window's. On macOS the app
 * outlives its windows, and work that was running when they closed can still be running at quit;
 * if it finished since, quit asks once for nothing.
 */
export function createRunningWork(): RunningWork {
  const windows = new Map<number, boolean>();
  let lastClosedRunning = false;
  return {
    report(windowId, running) {
      windows.set(windowId, running);
    },
    closed(windowId) {
      const running = windows.get(windowId);
      windows.delete(windowId);
      if (windows.size === 0 && running !== undefined) lastClosedRunning = running;
    },
    hasRunningWork() {
      if (windows.size === 0) return lastClosedRunning;
      return Array.from(windows.values()).some(Boolean);
    },
  };
}

export function registerRunningWork(runningWork: RunningWork): void {
  const tracked = new WeakSet<BrowserWindow>();
  ipcMain.handle("paseo:window:setRunningWork", (event, running: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || typeof running !== "boolean") return;
    if (!tracked.has(win)) {
      tracked.add(win);
      const id = win.id;
      win.once("closed", () => runningWork.closed(id));
    }
    runningWork.report(win.id, running);
  });
}
