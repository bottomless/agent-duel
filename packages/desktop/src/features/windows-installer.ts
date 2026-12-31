import { spawn } from "node:child_process";

// An installer that Windows or an antivirus blocks ends well within this. One that runs starts
// closing the app after about this long, so the app quits by itself first.
const STARTED_MS = 1_500;

/**
 * Starts a downloaded update's installer the way electron-updater does. Resolves once it keeps
 * running, and rejects when it could not start or ended right away.
 */
export function startWindowsInstaller(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const installer = spawn(file, ["--updated", "--force-run"], {
      detached: true,
      stdio: "ignore",
    });
    const started = setTimeout(resolve, STARTED_MS);
    const fail = (error: Error) => {
      clearTimeout(started);
      reject(error);
    };
    installer.once("error", fail);
    installer.once("exit", (code, signal) =>
      fail(new Error(`The installer ended right away (${signal ?? code})`)),
    );
    installer.unref();
  });
}
