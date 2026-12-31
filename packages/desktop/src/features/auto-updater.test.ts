import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UUID } from "builder-util-runtime";
import { describe, expect, it, vi } from "vitest";

const { appQuit, autoUpdaterMock, deploymentConfigMock, squirrelMock } = vi.hoisted(() => {
  // Hoisted above the imports, so the module is loaded here.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter } = require("node:events") as typeof import("node:events");
  const handlers = new Map<string, (value: unknown) => void>();
  return {
    appQuit: vi.fn(),
    squirrelMock: new EventEmitter(),
    deploymentConfigMock: { updatesEnabled: true },
    autoUpdaterMock: {
      handlers,
      logger: {
        debug: vi.fn(),
        error: vi.fn((message: unknown) => console.error(message)),
        info: vi.fn(),
        warn: vi.fn(),
      },
      checkForUpdates: vi.fn(),
      downloadUpdate: vi.fn(),
      on: vi.fn((event: string, handler: (value: unknown) => void) => {
        handlers.set(event, handler);
      }),
      quitAndInstall: vi.fn(),
    },
  };
});

vi.mock("../deployment-config.js", () => ({
  readPackagedDeploymentConfig: () => ({
    controlPlane: { url: "https://agent-duel.test", sessionPublicKey: "public-key" },
    updatesEnabled: deploymentConfigMock.updatesEnabled,
    debuggingAllowed: false,
    arenaBuildSha: "0123456789abcdef0123456789abcdef01234567",
  }),
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(),
    isPackaged: true,
    quit: appQuit,
  },
  autoUpdater: squirrelMock,
}));

vi.mock("electron-updater", () => ({
  autoUpdater: autoUpdaterMock,
}));

import {
  bucketFromStagingUserId,
  checkForAppUpdate,
  createAppUpdateLifecycleLogger,
  installAppUpdateOnLaunch,
  resolveStagingUserId,
  rolloutManifestSchema,
  shouldAdmitToRollout,
  linuxPackageLauncher,
  installsAppUpdatesUnasked,
} from "./auto-updater";

describe("checkForAppUpdate", () => {
  it("does not contact the update provider when updates are disabled for the build", async () => {
    const previousCallCount = autoUpdaterMock.checkForUpdates.mock.calls.length;
    deploymentConfigMock.updatesEnabled = false;

    const result = await checkForAppUpdate({
      currentVersion: "1.2.3",
      releaseChannel: "stable",
      intent: "automatic",
    });

    deploymentConfigMock.updatesEnabled = true;
    expect(result.hasUpdate).toBe(false);
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(previousCallCount);
  });

  it("treats an unpublished channel manifest as an unavailable update", async () => {
    const error = Object.assign(new Error("Cannot find latest-mac.yml"), {
      code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      autoUpdaterMock.logger.error(error);
      autoUpdaterMock.handlers.get("error")?.(error);
      throw error;
    });

    const result = await checkForAppUpdate({
      currentVersion: "1.2.3",
      releaseChannel: "stable",
      intent: "manual",
    });

    expect(result).toEqual({
      hasUpdate: false,
      readyToInstall: false,
      currentVersion: "1.2.3",
      latestVersion: "1.2.3",
      body: null,
      date: null,
      errorMessage: null,
    });
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("keeps genuine updater failures visible", async () => {
    const error = new Error("network down");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      autoUpdaterMock.logger.error(error);
      autoUpdaterMock.handlers.get("error")?.(error);
      throw error;
    });

    const result = await checkForAppUpdate({
      currentVersion: "1.2.3",
      releaseChannel: "stable",
      intent: "manual",
    });

    expect(result.errorMessage).toBe("network down");
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("logs the update handoff with current and selected target versions", () => {
    const info = vi.fn();
    const lifecycleLog = createAppUpdateLifecycleLogger({ info });

    lifecycleLog.checkStarted({
      currentVersion: "1.2.3",
      releaseChannel: "stable",
      intent: "manual",
    });
    lifecycleLog.checkCompleted({
      currentVersion: "1.2.3",
      targetVersion: "1.2.5",
      releaseChannel: "stable",
      intent: "manual",
      hasUpdate: true,
      readyToInstall: true,
      errorMessage: null,
    });
    lifecycleLog.updateDownloaded("1.2.4");
    lifecycleLog.downloadRequested("1.2.5");
    lifecycleLog.quitAndInstallRequested({
      targetVersion: "1.2.5",
      isSilent: false,
      isForceRunAfter: true,
      canStayOpen: false,
    });

    expect(info).toHaveBeenCalledWith("[auto-updater] check started", {
      currentVersion: "1.2.3",
      releaseChannel: "stable",
      intent: "manual",
    });
    expect(info).toHaveBeenCalledWith("[auto-updater] update downloaded", {
      targetVersion: "1.2.4",
    });
    expect(info).toHaveBeenCalledWith("[auto-updater] download requested", {
      targetVersion: "1.2.5",
    });
    expect(info).toHaveBeenCalledWith("[auto-updater] quitAndInstall requested", {
      targetVersion: "1.2.5",
      isSilent: false,
      isForceRunAfter: true,
      canStayOpen: false,
    });
  });
});

describe("installsAppUpdatesUnasked", () => {
  it("keeps every Linux package on the manual install path", () => {
    expect(installsAppUpdatesUnasked("linux", "quit")).toBe(false);
    expect(installsAppUpdatesUnasked("linux", "launch")).toBe(false);
  });

  it("installs on macOS when the app quits or opens", () => {
    expect(installsAppUpdatesUnasked("darwin", "quit")).toBe(true);
    expect(installsAppUpdatesUnasked("darwin", "launch")).toBe(true);
  });

  it("installs on Windows only when the app opens, so its installer cannot close a reopened app", () => {
    expect(installsAppUpdatesUnasked("win32", "quit")).toBe(false);
    expect(installsAppUpdatesUnasked("win32", "launch")).toBe(true);
  });
});

describe("installAppUpdateOnLaunch", () => {
  const input = {
    currentVersion: "1.2.3",
    releaseChannel: "stable" as const,
    signal: new AbortController().signal,
    shouldInstall: async () => true,
    onBeforeQuit: async () => undefined,
  };

  it("leaves Linux on the manual install path", async () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const checks = autoUpdaterMock.checkForUpdates.mock.calls.length;
    await installAppUpdateOnLaunch(input);
    platform.mockRestore();
    expect(autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(checks);
  });

  it("does not restart a running app when Squirrel finishes after a failed install", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "install-on-launch-"));
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("PASEO_HOME", home);
    const updateInfo = { version: "1.2.4" };
    const otherListener = vi.fn();
    const restart = vi.fn();
    squirrelMock.on("update-downloaded", otherListener);
    autoUpdaterMock.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo });
    autoUpdaterMock.downloadUpdate.mockResolvedValueOnce([]);
    autoUpdaterMock.quitAndInstall.mockImplementationOnce(() => {
      squirrelMock.on("update-downloaded", restart);
      autoUpdaterMock.handlers.get("error")?.(new Error("bad signature"));
    });
    try {
      await installAppUpdateOnLaunch(input);
      expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledOnce();
      squirrelMock.emit("update-downloaded");
      expect(restart).not.toHaveBeenCalled();
      expect(otherListener).toHaveBeenCalledOnce();
    } finally {
      squirrelMock.removeAllListeners();
      vi.unstubAllEnvs();
      consoleError.mockRestore();
      platform.mockRestore();
      await rm(home, { recursive: true, force: true });
    }
  });

  // A shell script stands in for the installer, so this needs a POSIX host.
  it.skipIf(process.platform === "win32")(
    "quits on Windows only once the installer keeps running",
    async () => {
      const home = await mkdtemp(path.join(os.tmpdir(), "install-on-launch-"));
      const installer = path.join(home, "setup.sh");
      const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const quitForUpdate = vi.fn();
      squirrelMock.on("before-quit-for-update", quitForUpdate);
      vi.stubEnv("PASEO_HOME", home);
      autoUpdaterMock.quitAndInstall.mockClear();
      const launchWith = async (version: string, script: string) => {
        await writeFile(installer, `#!/bin/sh\n${script}\n`);
        await chmod(installer, 0o755);
        const updateInfo = { version };
        autoUpdaterMock.checkForUpdates.mockResolvedValueOnce({
          isUpdateAvailable: true,
          updateInfo,
        });
        autoUpdaterMock.downloadUpdate.mockImplementationOnce(async () => {
          autoUpdaterMock.handlers.get("update-downloaded")?.({
            ...updateInfo,
            downloadedFile: installer,
          });
        });
        return installAppUpdateOnLaunch(input);
      };
      try {
        await launchWith("1.2.5", "exit 1");
        expect(appQuit).not.toHaveBeenCalled();
        expect(quitForUpdate).not.toHaveBeenCalled();
        expect(consoleError).toHaveBeenCalledWith(
          "[auto-updater] Updater event failed:",
          expect.objectContaining({ message: "The installer ended right away (1)" }),
        );

        void launchWith("1.2.6", "sleep 3");
        await vi.waitFor(() => expect(appQuit).toHaveBeenCalledOnce(), 5_000);
        expect(quitForUpdate).toHaveBeenCalledOnce();
        expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
      } finally {
        squirrelMock.removeAllListeners();
        vi.unstubAllEnvs();
        consoleError.mockRestore();
        platform.mockRestore();
        await rm(home, { recursive: true, force: true });
      }
    },
  );
});

describe("linuxPackageLauncher", () => {
  const exists = (file: string) => file === "/opt/Agent Duel/agent-duel";

  it("reopens a deb or rpm through the launcher next to the Electron binary", () => {
    expect(
      linuxPackageLauncher({
        platform: "linux",
        execPath: "/opt/Agent Duel/agent-duel.bin",
        isAppImage: false,
        exists,
      }),
    ).toBe("/opt/Agent Duel/agent-duel");
  });

  it("leaves the relaunch to the updater for the AppImage, other platforms, and no launcher", () => {
    const deb = { platform: "linux" as const, execPath: "/opt/Agent Duel/agent-duel.bin", exists };
    expect(linuxPackageLauncher({ ...deb, isAppImage: true })).toBeNull();
    expect(linuxPackageLauncher({ ...deb, platform: "darwin", isAppImage: false })).toBeNull();
    expect(linuxPackageLauncher({ ...deb, isAppImage: false, exists: () => false })).toBeNull();
    expect(
      linuxPackageLauncher({ ...deb, execPath: "/opt/Agent Duel/agent-duel", isAppImage: false }),
    ).toBeNull();
  });
});

describe("shouldAdmitToRollout", () => {
  it("admits beta, missing rollout hours, zero-hour rollout, and missing release date", () => {
    expect(
      shouldAdmitToRollout({
        channel: "beta",
        rolloutHours: 24,
        releaseDate: "2026-04-28T00:00:00.000Z",
        now: Date.parse("2026-04-28T01:00:00.000Z"),
        bucket: 0.99,
      }),
    ).toBe(true);
    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: undefined,
        releaseDate: "2026-04-28T00:00:00.000Z",
        now: Date.parse("2026-04-28T01:00:00.000Z"),
        bucket: 0.99,
      }),
    ).toBe(true);
    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: 0,
        releaseDate: "2026-04-28T00:00:00.000Z",
        now: Date.parse("2026-04-28T01:00:00.000Z"),
        bucket: 0.99,
      }),
    ).toBe(true);
    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: 24,
        releaseDate: undefined,
        now: Date.parse("2026-04-28T01:00:00.000Z"),
        bucket: 0.99,
      }),
    ).toBe(true);
  });

  it("blocks future releases and respects the linear threshold mid-rollout", () => {
    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: 24,
        releaseDate: "2026-04-28T02:00:00.000Z",
        now: Date.parse("2026-04-28T01:00:00.000Z"),
        bucket: 0,
      }),
    ).toBe(false);
    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: 24,
        releaseDate: "2026-04-28T00:00:00.000Z",
        now: Date.parse("2026-04-28T12:00:00.000Z"),
        bucket: 0.49,
      }),
    ).toBe(true);
    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: 24,
        releaseDate: "2026-04-28T00:00:00.000Z",
        now: Date.parse("2026-04-28T12:00:00.000Z"),
        bucket: 0.51,
      }),
    ).toBe(false);
  });

  it("blocks the bucket-zero client at exact release time, admits as soon as time advances", () => {
    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: 24,
        releaseDate: "2026-04-28T00:00:00.000Z",
        now: Date.parse("2026-04-28T00:00:00.000Z"),
        bucket: 0,
      }),
    ).toBe(false);
    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: 24,
        releaseDate: "2026-04-28T00:00:00.000Z",
        now: Date.parse("2026-04-28T00:00:00.001Z"),
        bucket: 0,
      }),
    ).toBe(true);
  });

  it("admits the highest-bucket client at and past the rollout end", () => {
    const maxBucket = (0x100000000 - 1) / 0x100000000;
    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: 24,
        releaseDate: "2026-04-28T00:00:00.000Z",
        now: Date.parse("2026-04-29T00:00:00.000Z"),
        bucket: maxBucket,
      }),
    ).toBe(true);
    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: 24,
        releaseDate: "2026-04-28T00:00:00.000Z",
        now: Date.parse("2027-04-28T00:00:00.000Z"),
        bucket: maxBucket,
      }),
    ).toBe(true);
  });

  it("admits when releaseDate is unparseable", () => {
    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: 24,
        releaseDate: "not a date",
        now: Date.parse("2026-04-28T12:00:00.000Z"),
        bucket: 0.99,
      }),
    ).toBe(true);
  });

  it("treats garbage manifest rollout fields as missing and admits", () => {
    const parsed = rolloutManifestSchema.parse({
      rolloutHours: "not a number",
      releaseDate: 12345,
    });

    expect(
      shouldAdmitToRollout({
        channel: "stable",
        rolloutHours: parsed.rolloutHours,
        releaseDate: parsed.releaseDate,
        now: Date.parse("2026-04-28T12:00:00.000Z"),
        bucket: 0.99,
      }),
    ).toBe(true);
  });

  it("maps the maximum 32-bit slot to a bucket strictly less than 1", () => {
    const allOnes = "ffffffff-ffff-ffff-ffff-ffffffffffff";
    const allZeros = "00000000-0000-0000-0000-000000000000";
    expect(bucketFromStagingUserId(allOnes)).toBeLessThan(1);
    expect(bucketFromStagingUserId(allOnes)).toBeGreaterThan(0.999);
    expect(bucketFromStagingUserId(allZeros)).toBe(0);
  });

  it("creates and then reuses the on-disk staging user id", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "paseo-updater-id-"));
    const filePath = path.join(tempDir, ".updaterId");

    try {
      const first = await resolveStagingUserId(filePath);
      const stored = (await readFile(filePath, "utf8")).trim();
      const second = await resolveStagingUserId(filePath);

      expect(UUID.check(stored)).toBeTruthy();
      expect(second).toBe(first);
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }
  });
});
