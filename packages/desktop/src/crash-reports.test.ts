import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  app: { getVersion: () => "merge-test", getPath: () => "/tmp/arena-merge-user", on: vi.fn() },
  graphicsCrash: vi.fn(),
  record: vi.fn(),
  release: vi.fn(),
  sessionEnding: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("electron", () => ({ app: mocks.app }));
vi.mock("electron-log/main", () => ({
  default: {
    transports: { file: { getFile: () => ({ path: "/tmp/arena-app.log" }) } },
    warn: mocks.warn,
  },
}));
vi.mock("@getpaseo/server/crash-reports", () => ({
  resolvePaseoHome: () => "/tmp/arena-merge-desktop",
  claimRunningMarker: () => null,
  describeError: (error: Error) => error.message,
  describeUncleanShutdown: () => "unclean exit",
  recordCrashReport: mocks.record,
  recordSessionEnding: mocks.sessionEnding,
  releaseRunningMarker: mocks.release,
  startSystemStateSampling: vi.fn(),
}));
vi.mock("./crash-report-electron.js", () => ({
  describeElectronState: () => ({ title: "electron", lines: ["commit: 1 GiB free of 32 GiB"] }),
  startElectronStateSampling: vi.fn(),
}));

vi.mock("./features/graphics-acceleration.js", () => ({
  recordGraphicsCrash: mocks.graphicsCrash,
}));

import { startCrashReporting } from "./crash-reports.js";
import { noteGpuRestart, noteGpuRestartsFailed } from "./window/compositor-watchdog/gpu-restart.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

beforeEach(() => {
  // Most cases below are what production reported on Windows, where an exit code is the code.
  Object.defineProperty(process, "platform", { value: "win32" });
  mocks.app.on.mockClear();
  mocks.record.mockClear();
  mocks.release.mockClear();
  mocks.sessionEnding.mockClear();
  mocks.warn.mockClear();
  mocks.graphicsCrash.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(process, "platform", platform);
});

function appListener(name: string) {
  return mocks.app.on.mock.calls.find(([event]) => event === name)?.[1];
}

test("desktop startup monitors crashes and clears its marker on quit", () => {
  const on = vi.spyOn(process, "on").mockReturnValue(process);
  try {
    startCrashReporting();
    expect(on).toHaveBeenCalledWith("uncaughtExceptionMonitor", expect.any(Function));
    const renderer = appListener("render-process-gone");
    const quit = appListener("before-quit");
    expect(renderer).toBeTypeOf("function");
    expect(quit).toBeTypeOf("function");
    renderer({}, {}, { reason: "crashed", exitCode: 9 });
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({
        crash: {
          process: "window",
          kind: "exit",
          message: "A window's renderer process ended: crashed",
          exitCode: 9,
          signal: null,
          external: false,
        },
        logPaths: ["/tmp/arena-app.log", path.join("/tmp/arena-merge-desktop", "daemon.log")],
        sections: [{ title: "electron", lines: ["commit: 1 GiB free of 32 GiB"] }],
      }),
    );
    quit();
    expect(mocks.release).toHaveBeenCalledWith("/tmp/arena-merge-desktop", "app");
    renderer({}, {}, { reason: "killed", exitCode: 9 });
    expect(mocks.record).toHaveBeenCalledTimes(1);
  } finally {
    on.mockRestore();
  }
});

test("the end of the Windows session marks every run as stopping and reports nothing after it", () => {
  const on = vi.spyOn(process, "on").mockReturnValue(process);
  try {
    startCrashReporting();
    const windowCreated = appListener("browser-window-created");
    const childGone = appListener("child-process-gone");
    const window = { on: vi.fn() };
    windowCreated({}, window);
    const sessionEnd = window.on.mock.calls.find(([event]) => event === "session-end")?.[1];
    expect(sessionEnd).toBeTypeOf("function");

    sessionEnd({ reasons: ["shutdown"] });

    expect(mocks.sessionEnding).toHaveBeenCalledWith("/tmp/arena-merge-desktop");
    // The system then ends Electron's own services; production saw these exit with 0x40010004.
    childGone(
      {},
      { type: "Utility", reason: "killed", exitCode: 1073807364, name: "Audio Service" },
    );
    expect(mocks.record).not.toHaveBeenCalled();
  } finally {
    on.mockRestore();
  }
});

test("the compositor watchdog's own GPU restart is not reported as a crash", () => {
  const on = vi.spyOn(process, "on").mockReturnValue(process);
  try {
    startCrashReporting();
    const childGone = appListener("child-process-gone");
    // What production reported: macOS, exit code 9, `killed`.
    const gpuKilled = { type: "GPU", reason: "killed", exitCode: 9 };

    // A GPU process something else ended is still a crash.
    childGone({}, gpuKilled);
    expect(mocks.record).toHaveBeenCalledTimes(1);
    mocks.record.mockClear();

    noteGpuRestart();
    childGone({}, gpuKilled);
    expect(mocks.record).not.toHaveBeenCalled();

    // The announcement covers the GPU process alone.
    childGone(
      {},
      { type: "Utility", reason: "killed", exitCode: 1073807364, name: "Audio Service" },
    );
    expect(mocks.record).toHaveBeenCalledTimes(1);
  } finally {
    on.mockRestore();
  }
});

test("a GPU process that ends well into a run is logged, not reported, until it ends again", () => {
  // Far from the real clock, so the watchdog restart announced above is long past.
  vi.useFakeTimers({ now: new Date("2030-01-01T09:00:00.000Z") });
  const on = vi.spyOn(process, "on").mockReturnValue(process);
  try {
    startCrashReporting();
    const childGone = appListener("child-process-gone");

    // What production reported on Windows while the app kept running.
    vi.advanceTimersByTime(45 * 60_000);
    childGone({}, { type: "GPU", reason: "crashed", exitCode: 2 });
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      "[crash-reports] Electron's GPU process ended: crashed; Chromium starts a new one, so it is not reported",
      { exitCode: 2, signal: null },
    );

    vi.advanceTimersByTime(10 * 60_000);
    childGone({}, { type: "GPU", reason: "crashed", exitCode: 34 });
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({
        crash: {
          process: "app",
          kind: "exit",
          message: "Electron's GPU process ended: crashed, again since the app started",
          exitCode: 34,
          signal: null,
          external: false,
        },
      }),
    );
  } finally {
    on.mockRestore();
  }
});

test("a GPU process that ends while the app starts is reported", () => {
  vi.useFakeTimers({ now: new Date("2030-01-01T09:00:00.000Z") });
  const on = vi.spyOn(process, "on").mockReturnValue(process);
  try {
    startCrashReporting();
    const childGone = appListener("child-process-gone");

    // One Windows 10 machine's GPU process hit a breakpoint 2 seconds into every start.
    vi.advanceTimersByTime(2_000);
    childGone({}, { type: "GPU", reason: "crashed", exitCode: 0x80000003 });
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({
        crash: {
          process: "app",
          kind: "exit",
          message: "Electron's GPU process ended: crashed, within a minute of the app starting",
          exitCode: 0x80000003,
          signal: null,
          external: false,
        },
      }),
    );
  } finally {
    on.mockRestore();
  }
});

test("a GPU process that cannot start again is reported, even well into a run", () => {
  vi.useFakeTimers({ now: new Date("2030-01-01T09:00:00.000Z") });
  const on = vi.spyOn(process, "on").mockReturnValue(process);
  try {
    startCrashReporting();
    const childGone = appListener("child-process-gone");

    // No new GPU process follows `launch-failed`, so the app is left without one.
    vi.advanceTimersByTime(45 * 60_000);
    childGone({}, { type: "GPU", reason: "launch-failed", exitCode: 0 });
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({
        crash: {
          process: "app",
          kind: "exit",
          message: "Electron's GPU process ended: launch-failed",
          exitCode: 0,
          signal: null,
          external: false,
        },
      }),
    );
  } finally {
    on.mockRestore();
  }
});

test("on macOS a child process's exit reads as the signal or the code in Electron's wait status", () => {
  vi.useFakeTimers({ now: new Date("2030-01-01T09:00:00.000Z") });
  Object.defineProperty(process, "platform", { value: "darwin" });
  const on = vi.spyOn(process, "on").mockReturnValue(process);
  try {
    startCrashReporting();
    const childGone = appListener("child-process-gone");

    // `kill -9` of the GPU process on a Mac.
    childGone({}, { type: "GPU", reason: "killed", exitCode: 9 });
    expect(mocks.record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        crash: expect.objectContaining({ exitCode: null, signal: "SIGKILL", external: true }),
      }),
    );

    // A utility process that called exit(3).
    childGone(
      {},
      { type: "Utility", reason: "abnormal-exit", exitCode: 768, name: "Audio Service" },
    );
    expect(mocks.record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        crash: expect.objectContaining({ exitCode: 3, signal: null }),
      }),
    );

    // A process the system evicted for memory is ended from outside, by SIGKILL.
    childGone(
      {},
      { type: "Utility", reason: "memory-eviction", exitCode: 9, name: "Audio Service" },
    );
    expect(mocks.record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        crash: expect.objectContaining({ exitCode: null, signal: "SIGKILL", external: true }),
      }),
    );

    // A process that never started carries Chromium's launch result, not a wait status.
    childGone({}, { type: "GPU", reason: "launch-failed", exitCode: 1003 });
    expect(mocks.record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        crash: expect.objectContaining({ exitCode: 1003, signal: null }),
      }),
    );
  } finally {
    on.mockRestore();
  }
});

test("only a GPU process that ended on its own counts toward turning acceleration off", () => {
  // Past any watchdog restart an earlier case announced.
  vi.useFakeTimers({ now: Date.now() + 60_000 });
  startCrashReporting();
  const childGone = appListener("child-process-gone");
  childGone({}, { type: "GPU", reason: "killed", exitCode: 9 });
  childGone({}, { type: "Utility", reason: "crashed", exitCode: 1 });
  expect(mocks.graphicsCrash).not.toHaveBeenCalled();
  childGone({}, { type: "GPU", reason: "crashed", exitCode: 34 });
  expect(mocks.graphicsCrash).toHaveBeenCalledExactlyOnceWith("/tmp/arena-merge-user");
});

test("a window the GPU restarts did not bring back is reported", () => {
  startCrashReporting();
  noteGpuRestartsFailed(3);
  expect(mocks.record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      crash: expect.objectContaining({
        process: "window",
        message:
          "A window stopped drawing, and restarting the GPU process 3 times did not bring it back",
      }),
    }),
  );
});
