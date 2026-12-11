import os from "node:os";
import path from "node:path";
import { app } from "electron";
import log from "electron-log/main";
import {
  claimRunningMarker,
  describeError,
  describeUncleanShutdown,
  recordCrashReport,
  recordSessionEnding,
  releaseRunningMarker,
  resolvePaseoHome,
  startSystemStateSampling,
} from "@getpaseo/server/crash-reports";
import { describeElectronState, startElectronStateSampling } from "./crash-report-electron.js";
import { recordGraphicsCrash } from "./features/graphics-acceleration.js";
import {
  isExpectedGpuRestart,
  onGpuRestartsFailed,
} from "./window/compositor-watchdog/gpu-restart.js";

type CrashInput = Parameters<typeof recordCrashReport>[0]["crash"];

/**
 * A GPU process that ends after this long, for the first time in a run, is not reported. Chromium
 * starts a new one and the app carries on: production reported GPU exits 2 and 34 well into a
 * session, and those apps kept running. One that ends sooner, or a second one, is a GPU the app
 * cannot rely on; one machine's ended 2 seconds into every start.
 */
const GPU_EXIT_STARTUP_MS = 60_000;
// The reasons after which Chromium starts a new GPU process. After `launch-failed` or
// `integrity-failure` none started, so those are always reported.
const GPU_RESTARTED_REASONS: ReadonlySet<string> = new Set([
  "crashed",
  "abnormal-exit",
  "killed",
  "oom",
]);

// The reasons whose exit code Chromium reads from waitpid on macOS and Linux. A process that never
// started (`launch-failed`, `integrity-failure`) has Chromium's own launch result code instead.
const WAIT_STATUS_REASONS: ReadonlySet<string> = new Set([
  "crashed",
  "abnormal-exit",
  "killed",
  "oom",
  "memory-eviction",
]);

/**
 * Whether another process ended the child, such as Activity Monitor or the system reclaiming
 * memory. Such a report waits for the user's approval before it is sent.
 */
function endedFromOutside(reason: string): boolean {
  return reason === "killed" || reason === "memory-eviction";
}

/**
 * How a child process ended. Electron gives waitpid's status on macOS and Linux, so a process
 * killed by SIGKILL reads 9 and one that exited with code 3 reads 768.
 */
function childExit(reason: string, status: number): Pick<CrashInput, "exitCode" | "signal"> {
  if (process.platform === "win32" || !WAIT_STATUS_REASONS.has(reason)) {
    return { exitCode: status, signal: null };
  }
  const signal = status & 0x7f;
  if (signal === 0) return { exitCode: status >> 8, signal: null };
  const name = Object.entries(os.constants.signals).find(([, number]) => number === signal)?.[0];
  return { exitCode: null, signal: name ?? `signal ${signal}` };
}

function desktopLogPath(): string | undefined {
  try {
    return log.transports.file.getFile().path;
  } catch {
    return undefined;
  }
}

/**
 * Records the desktop app's crashes in the daemon's crash folder. The daemon sends them as
 * feedback (`packages/server/src/server/crash-reports/sender.ts`), so a build without any
 * reporting key reports too. Call once, after the single-instance lock: a second instance must not
 * take the running marker of the first. Call it before the first window opens, so every window
 * passes on the end of the session.
 */
export function startCrashReporting(): void {
  const home = resolvePaseoHome(process.env);
  const version = app.getVersion();
  const startedAt = Date.now();
  let quitting = false;
  let gpuExits = 0;
  // The daemon's log says what the app was asking of it, and its latest runtime metrics.
  const daemonLogPath = path.join(home, "daemon.log");
  const record = (crash: CrashInput) => {
    const logPath = desktopLogPath();
    return recordCrashReport({
      home,
      crash,
      appVersion: version,
      logPaths: logPath ? [logPath, daemonLogPath] : [daemonLogPath],
      sections: [describeElectronState()],
    });
  };
  startElectronStateSampling();
  startSystemStateSampling();

  const previous = claimRunningMarker({ home, name: "app", version });
  if (previous) {
    record({
      process: "app",
      kind: "unclean_shutdown",
      message: describeUncleanShutdown("Agent Duel", previous),
    });
  }
  // The quit lifecycle ends with app.exit(), which skips Electron's later quit events, so the
  // marker goes when the quit starts. `exit` covers every other way the process ends on its own.
  app.on("before-quit", () => {
    quitting = true;
    releaseRunningMarker(home, "app");
  });
  process.on("exit", () => releaseRunningMarker(home, "app"));

  // Windows skips `before-quit` when the user shuts down, restarts or signs out, and tells only the
  // windows. It then ends the app and the daemon without a signal, so their markers must say so now.
  app.on("browser-window-created", (_event, window) => {
    window.on("session-end", () => {
      quitting = true;
      recordSessionEnding(home);
    });
  });

  // A monitor records the exception and leaves Electron's own handling of it unchanged.
  process.on("uncaughtExceptionMonitor", (error) => {
    record({ process: "app", kind: "exception", message: describeError(error) });
  });
  app.on("render-process-gone", (_event, _contents, details) => {
    if (details.reason === "clean-exit" || quitting) return;
    record({
      process: "window",
      kind: "exit",
      message: `A window's renderer process ended: ${details.reason}`,
      ...childExit(details.reason, details.exitCode),
      external: endedFromOutside(details.reason),
    });
  });
  onGpuRestartsFailed((attempts) => {
    record({
      process: "window",
      kind: "exit",
      message: `A window stopped drawing, and restarting the GPU process ${attempts} times did not bring it back`,
      exitCode: null,
      signal: null,
    });
  });
  app.on("child-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || quitting) return;
    // The macOS compositor watchdog SIGKILLs the GPU process to unfreeze a window. That is the
    // app's own recovery, not something outside it ending a process.
    if (isExpectedGpuRestart(details.type)) return;
    const ended = `Electron's ${details.type} process ended: ${details.reason}${details.name ? ` (${details.name})` : ""}`;
    const exit = childExit(details.reason, details.exitCode);
    let when = "";
    if (details.type === "GPU") {
      gpuExits += 1;
      // Something outside ending it, such as macOS reclaiming memory, is not the GPU's fault.
      if (!endedFromOutside(details.reason)) recordGraphicsCrash(app.getPath("userData"));
      const sinceStart = Date.now() - startedAt;
      if (
        gpuExits === 1 &&
        sinceStart >= GPU_EXIT_STARTUP_MS &&
        GPU_RESTARTED_REASONS.has(details.reason)
      ) {
        // In the desktop log, so a later report's tail shows it.
        log.warn(
          `[crash-reports] ${ended}; Chromium starts a new one, so it is not reported`,
          exit,
        );
        return;
      }
      // Without numbers, so the same crash on every start reads as one message; the system
      // section's uptime says how long the app had run.
      if (gpuExits > 1) when = ", again since the app started";
      else if (sinceStart < GPU_EXIT_STARTUP_MS) when = ", within a minute of the app starting";
    }
    record({
      process: "app",
      kind: "exit",
      message: `${ended}${when}`,
      ...exit,
      external: endedFromOutside(details.reason),
    });
  });
}
