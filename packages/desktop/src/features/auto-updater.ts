import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { app, autoUpdater as electronAutoUpdater } from "electron";
import { UUID } from "builder-util-runtime";
import log from "electron-log/main";
import { autoUpdater } from "electron-updater";
import {
  recordSessionEnding,
  resolvePaseoHome,
  withdrawSessionEnding,
} from "@getpaseo/server/crash-reports";
import { readPackagedDeploymentConfig } from "../deployment-config.js";
import {
  createAppUpdateService,
  type AppUpdateCheckResult,
  type AppUpdateInstallRequest,
  type AppUpdateInstallResult,
  type AppUpdateRuntime,
  type AppUpdateRuntimeConfiguration,
  type RuntimeUpdateCheckResult,
  type RuntimeUpdateInfo,
} from "./app-update-service.js";
import {
  bucketFromStagingUserId,
  rolloutManifestSchema,
  shouldAdmitAppUpdate,
  type AppReleaseChannel,
  type AppUpdateCheckIntent,
} from "./app-update-rollout.js";
import { startWindowsInstaller } from "./windows-installer.js";

export {
  bucketFromStagingUserId,
  rolloutManifestSchema,
  shouldAdmitAppUpdate,
  type AppReleaseChannel,
  type AppUpdateCheckIntent,
  type AppUpdateCheckResult,
  type AppUpdateInstallResult,
};

let cachedStagingUserIdPromise: Promise<string> | null = null;

const UPDATE_CHANNEL_NOT_PUBLISHED_CODE = "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND";
// Longer than the app's quit can take (stopping the daemon allows about 50 seconds): an app still
// running after it did not install.
const INSTALL_QUIT_GRACE_MS = 5 * 60_000;

function arePackagedUpdatesEnabled(): boolean {
  if (!app.isPackaged) return false;
  try {
    return readPackagedDeploymentConfig().updatesEnabled;
  } catch (error) {
    console.error("[auto-updater] Packaged update configuration is invalid:", error);
    return false;
  }
}

interface AppUpdateLogSink {
  info(message: string, details: object): void;
}

interface AppUpdateCheckLogDetails {
  currentVersion: string;
  releaseChannel: AppReleaseChannel;
  intent: AppUpdateCheckIntent;
}

interface AppUpdateCheckCompletedLogDetails extends AppUpdateCheckLogDetails {
  targetVersion: string;
  hasUpdate: boolean;
  readyToInstall: boolean;
  errorMessage: string | null;
}

export function createAppUpdateLifecycleLogger(logger: AppUpdateLogSink) {
  return {
    checkStarted(details: AppUpdateCheckLogDetails): void {
      logger.info("[auto-updater] check started", details);
    },
    checkCompleted(details: AppUpdateCheckCompletedLogDetails): void {
      logger.info("[auto-updater] check completed", details);
    },
    updateAvailable(targetVersion: string): void {
      logger.info("[auto-updater] update available", { targetVersion });
    },
    updateDownloaded(targetVersion: string): void {
      logger.info("[auto-updater] update downloaded", { targetVersion });
    },
    downloadRequested(targetVersion: string): void {
      logger.info("[auto-updater] download requested", { targetVersion });
    },
    quitAndInstallRequested(details: AppUpdateInstallRequest): void {
      logger.info("[auto-updater] quitAndInstall requested", details);
    },
  };
}

const updateLifecycleLog = createAppUpdateLifecycleLogger(log);

function isUpdateChannelNotPublished(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === UPDATE_CHANNEL_NOT_PUBLISHED_CODE
  );
}

export function shouldAdmitToRollout(args: {
  channel: AppReleaseChannel;
  rolloutHours: number | undefined;
  releaseDate: string | undefined;
  now: number;
  bucket: number;
}): boolean {
  return shouldAdmitAppUpdate({ ...args, intent: "automatic" });
}

export async function resolveStagingUserId(filePath: string): Promise<string> {
  try {
    const id = (await readFile(filePath, "utf8")).trim();
    if (UUID.check(id)) {
      return id;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[auto-updater] Couldn't read staging user ID, creating a blank one: ${error}`);
    }
  }

  const id = UUID.v5(randomBytes(4096), UUID.OID);

  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, id);
  } catch (error) {
    console.warn(`[auto-updater] Couldn't write out staging user ID: ${error}`);
  }

  return id;
}

export function getStagingUserId(): Promise<string> {
  if (cachedStagingUserIdPromise == null) {
    cachedStagingUserIdPromise = resolveStagingUserId(
      path.join(app.getPath("userData"), ".updaterId"),
    );
  }
  return cachedStagingUserIdPromise;
}

/** Whether an update may install without a click, when the app quits or opens. */
export function installsAppUpdatesUnasked(
  platform: NodeJS.Platform,
  when: "quit" | "launch",
): boolean {
  // Linux installs only from Install & restart. AppImage's no-relaunch install path blocks while
  // launching the replacement binary, which can hang after the running file has already been
  // replaced. The deb and rpm install through pkexec (or sudo), so a root prompt would appear on
  // quit or launch and hold it until someone answers.
  if (platform === "linux") return false;
  // The Windows installer takes about 20 seconds after a quit. If the user opens the app in that
  // time, the installer closes it and does not open it again, so Windows installs at launch only.
  return platform !== "win32" || when === "launch";
}

/**
 * The launcher a deb or rpm update must reopen the app through, or null to let the updater relaunch.
 * DebUpdater and RpmUpdater relaunch with a plain app.relaunch(), which starts agent-duel.bin and
 * skips the agent-duel launcher next to it. Ubuntu 24.04's AppArmor profile covers only the
 * launcher, so the new version's sandbox is denied and it crashes. The AppImage updater relaunches
 * the AppImage itself.
 */
export function linuxPackageLauncher(input: {
  platform: NodeJS.Platform;
  execPath: string;
  isAppImage: boolean;
  exists: (file: string) => boolean;
}): string | null {
  if (input.platform !== "linux" || input.isAppImage || !input.execPath.endsWith(".bin"))
    return null;
  const launcher = input.execPath.slice(0, -".bin".length);
  return input.exists(launcher) ? launcher : null;
}

class ElectronAppUpdateRuntime implements AppUpdateRuntime {
  private configured = false;
  private restartListeners: (() => void)[] = [];
  private isRestartCancelled = false;
  private downloaded: { version: string; file: string } | null = null;
  private reportError: (error: unknown) => void = () => undefined;

  configure(input: AppUpdateRuntimeConfiguration): void {
    autoUpdater.autoDownload = true;
    autoUpdater.autoRunAppAfterInstall = true;
    // Agent Duel revalidates the current manifest before explicitly installing on quit.
    // Electron's built-in handler would install an older download without checking
    // whether a newer release has superseded it.
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowPrerelease = input.releaseChannel === "beta";
    autoUpdater.channel = input.releaseChannel === "beta" ? "beta" : "latest";
    autoUpdater.allowDowngrade = false;
    autoUpdater.isUserWithinRollout = async (info) => {
      try {
        return await input.shouldAdmitUpdate(info as RuntimeUpdateInfo);
      } catch {
        return true;
      }
    };

    if (this.configured) return;
    this.configured = true;
    this.reportError = input.onError;

    // electron-updater logs every emitted error before consumers can classify it.
    // Agent Duel reports genuine check, runtime, and install failures through the
    // callbacks below, so leave internal error logging disabled to avoid both
    // duplicate logs and expected missing-channel noise.
    const updaterLogger = autoUpdater.logger;
    autoUpdater.logger = {
      debug: updaterLogger?.debug ? (message) => updaterLogger.debug?.(message) : undefined,
      error: () => undefined,
      info: (message) => updaterLogger?.info(message),
      warn: (message) => updaterLogger?.warn(message),
    };

    autoUpdater.on("update-available", (info) => {
      const updateInfo = info as RuntimeUpdateInfo;
      updateLifecycleLog.updateAvailable(updateInfo.version);
      input.onUpdateAvailable(updateInfo);
    });
    autoUpdater.on("update-downloaded", (info) => {
      const updateInfo = info as RuntimeUpdateInfo;
      updateLifecycleLog.updateDownloaded(updateInfo.version);
      this.downloaded = { version: info.version, file: info.downloadedFile };
      input.onUpdateDownloaded(updateInfo);
    });
    autoUpdater.on("error", (error) => {
      if (isUpdateChannelNotPublished(error)) return;
      input.onError(error);
    });
  }

  async checkForUpdates(): Promise<RuntimeUpdateCheckResult | null> {
    try {
      const result = await autoUpdater.checkForUpdates();
      if (!result) return null;
      return {
        isUpdateAvailable: result.isUpdateAvailable,
        updateInfo: result.updateInfo as RuntimeUpdateInfo,
      };
    } catch (error) {
      if (isUpdateChannelNotPublished(error)) return null;
      throw error;
    }
  }

  downloadUpdate(targetVersion: string): Promise<unknown> {
    updateLifecycleLog.downloadRequested(targetVersion);
    return autoUpdater.downloadUpdate();
  }

  quitAndInstall({
    targetVersion,
    isSilent,
    isForceRunAfter,
    canStayOpen,
  }: AppUpdateInstallRequest): void {
    updateLifecycleLog.quitAndInstallRequested({
      targetVersion,
      isSilent,
      isForceRunAfter,
      canStayOpen,
    });
    // The installer ends whatever is still running, the daemon included when the app could not
    // stop it first. Those ends are the update, not crashes, so their next runs report nothing.
    // An install that fails or is cancelled leaves the app running past the time its quit takes,
    // so the marks are taken back and a later crash is reported again.
    const marks = recordSessionEnding(resolvePaseoHome(process.env));
    setTimeout(() => withdrawSessionEnding(marks), INSTALL_QUIT_GRACE_MS).unref();
    const launcher = isForceRunAfter
      ? linuxPackageLauncher({
          platform: process.platform,
          execPath: process.execPath,
          isAppImage: Boolean(process.env.APPIMAGE),
          exists: existsSync,
        })
      : null;
    if (launcher) {
      // Fired only after the package installed, so a failed or cancelled install leaves no relaunch.
      electronAutoUpdater.once("before-quit-for-update", () =>
        app.relaunch({ execPath: launcher }),
      );
      autoUpdater.autoRunAppAfterInstall = false;
      autoUpdater.quitAndInstall(isSilent, false);
      return;
    }
    if (process.platform === "win32" && canStayOpen && this.downloaded?.version === targetVersion) {
      void this.quitOnceInstallerRuns(this.downloaded.file);
      return;
    }
    autoUpdater.autoRunAppAfterInstall = isForceRunAfter;
    const listeners = electronAutoUpdater.listeners("update-downloaded");
    autoUpdater.quitAndInstall(isSilent, isForceRunAfter);
    this.restartListeners = electronAutoUpdater
      .listeners("update-downloaded")
      .filter((listener) => !listeners.includes(listener)) as (() => void)[];
  }

  /**
   * electron-updater quits right after it starts the Windows installer, so one that is blocked or
   * broken leaves the user with a closed app.
   */
  private async quitOnceInstallerRuns(file: string): Promise<void> {
    this.isRestartCancelled = false;
    try {
      await startWindowsInstaller(file);
    } catch (error) {
      log.error("[auto-updater] the installer did not keep running", error);
      this.reportError(error);
      return;
    }
    if (this.isRestartCancelled) return;
    // What electron-updater does to quit for an install.
    electronAutoUpdater.emit("before-quit-for-update");
    app.quit();
  }

  cancelRestart(): void {
    this.isRestartCancelled = true;
    // On macOS quitAndInstall only asks Squirrel for the update and restarts the app from this
    // event, however late it comes. Squirrel still installs what it prepared when the app quits.
    for (const listener of this.restartListeners) {
      electronAutoUpdater.removeListener("update-downloaded", listener);
    }
    this.restartListeners = [];
  }
}

const appUpdateService = createAppUpdateService({
  runtime: new ElectronAppUpdateRuntime(),
  isPackaged: arePackagedUpdatesEnabled,
  now: () => Date.now(),
  bucket: async () => bucketFromStagingUserId(await getStagingUserId()),
  reportCheckError: (error) => {
    console.error("[auto-updater] Failed to check for updates:", error);
  },
  reportRuntimeError: (error) => {
    console.error("[auto-updater] Updater event failed:", error);
  },
  reportInstallError: (message) => {
    console.error("[auto-updater] Failed to download/install update:", message);
  },
});

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function checkForAppUpdate({
  currentVersion,
  releaseChannel,
  intent,
}: {
  currentVersion: string;
  releaseChannel: AppReleaseChannel;
  intent: AppUpdateCheckIntent;
}): Promise<AppUpdateCheckResult> {
  updateLifecycleLog.checkStarted({ currentVersion, releaseChannel, intent });
  const result = await appUpdateService.checkForAppUpdate({
    currentVersion,
    releaseChannel,
    intent,
  });
  updateLifecycleLog.checkCompleted({
    currentVersion,
    targetVersion: result.latestVersion,
    releaseChannel,
    intent,
    hasUpdate: result.hasUpdate,
    readyToInstall: result.readyToInstall,
    errorMessage: result.errorMessage,
  });
  return result;
}

export async function downloadAndInstallUpdate(
  {
    currentVersion,
    releaseChannel,
  }: {
    currentVersion: string;
    releaseChannel: AppReleaseChannel;
  },
  onBeforeQuit?: () => Promise<void>,
): Promise<AppUpdateInstallResult> {
  return appUpdateService.downloadAndInstallUpdate(
    { currentVersion, releaseChannel },
    onBeforeQuit,
  );
}

export async function installAppUpdateOnQuit({
  currentVersion,
  releaseChannel,
  signal,
}: {
  currentVersion: string;
  releaseChannel: AppReleaseChannel;
  signal: AbortSignal;
}): Promise<boolean> {
  if (!installsAppUpdatesUnasked(process.platform, "quit")) {
    return false;
  }

  return appUpdateService.installUpdateOnQuit({
    currentVersion,
    releaseChannel,
    signal,
  });
}

export async function installAppUpdateOnLaunch(input: {
  currentVersion: string;
  releaseChannel: AppReleaseChannel;
  signal: AbortSignal;
  shouldInstall: (version: string) => Promise<boolean>;
  onBeforeQuit: () => Promise<void>;
}): Promise<void> {
  if (!installsAppUpdatesUnasked(process.platform, "launch")) return;
  return appUpdateService.installUpdateOnLaunch(input);
}
