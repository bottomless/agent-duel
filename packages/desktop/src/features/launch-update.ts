import { readFile, writeFile } from "node:fs/promises";

// The release check runs while the window loads, so a normal launch does not wait for it. This is
// for a network that is up but does not answer.
const CHECK_LIMIT_MS = 5_000;
// A full update is about 220 MB, which 30 seconds covers at 60 Mbit/s; most are much smaller, since
// only the changed blocks are downloaded. A slower download goes on in the background and installs
// at the next launch, or on macOS when the app quits.
const DOWNLOAD_LIMIT_MS = 30_000;
// Stopping an idle daemon can take 20 seconds, then macOS unpacks the update and checks its
// signature before the app quits.
const INSTALL_LIMIT_MS = 60_000;

/** The version the last launch tried to install, so an install that fails is not tried again. */
export interface LaunchUpdateAttempt {
  read(): Promise<string | null>;
  write(version: string): Promise<void>;
}

export interface LaunchUpdateDeps {
  attempt: LaunchUpdateAttempt;
  /** Whether a daemon kept running after the last quit is still finishing an agent or a battle. */
  isDaemonWorking(): Promise<boolean>;
  stopDaemon(): Promise<void>;
  install(input: {
    signal: AbortSignal;
    shouldInstall: (version: string) => Promise<boolean>;
    onBeforeQuit: () => Promise<void>;
  }): Promise<void>;
  log(message: string, details?: object): void;
}

export interface LaunchUpdate {
  /** The version this launch is updating to, or null when it opens the current one. */
  version: Promise<string | null>;
  /** Resolves when the current version should open. Stays pending while the app quits to install. */
  finished: Promise<void>;
}

export const NO_LAUNCH_UPDATE: LaunchUpdate = {
  version: Promise.resolve(null),
  finished: Promise.resolve(),
};

export function createLaunchUpdateAttempt(filePath: string): LaunchUpdateAttempt {
  return {
    read: () => readFile(filePath, "utf8").catch(() => null),
    write: (version) => writeFile(filePath, version),
  };
}

export function startLaunchUpdate(deps: LaunchUpdateDeps): LaunchUpdate {
  let announce!: (version: string | null) => void;
  const version = new Promise<string | null>((resolve) => {
    announce = resolve;
  });
  const finished = updateOnLaunch(deps, announce)
    .catch((error: unknown) => {
      deps.log("update on launch failed, opening the current version", { error });
    })
    .then(() => announce(null));
  return { version, finished };
}

async function updateOnLaunch(
  deps: LaunchUpdateDeps,
  announce: (version: string) => void,
): Promise<void> {
  const limit = new AbortController();
  const expired = new Promise<void>((resolve) => {
    limit.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  let timer: NodeJS.Timeout | undefined;
  const allow = (step: string, ms: number) => {
    limit.signal.throwIfAborted();
    clearTimeout(timer);
    timer = setTimeout(() => {
      deps.log("opening the current version, the update took too long", { step });
      limit.abort();
    }, ms);
  };

  const update = async () => {
    if (await deps.isDaemonWorking()) {
      deps.log("not updating on launch, the daemon is still working");
      return;
    }
    let target = "";
    await deps.install({
      signal: limit.signal,
      shouldInstall: async (version) => {
        if ((await deps.attempt.read()) === version) {
          deps.log("not updating on launch, this version failed to install before", { version });
          return false;
        }
        target = version;
        allow("download", DOWNLOAD_LIMIT_MS);
        announce(version);
        return true;
      },
      onBeforeQuit: async () => {
        allow("install", INSTALL_LIMIT_MS);
        if (await deps.isDaemonWorking()) throw new Error("The daemon started working");
        // Written first: a version whose install fails must not be tried again at every launch.
        await deps.attempt.write(target);
        await deps.stopDaemon();
      },
    });
  };

  allow("check", CHECK_LIMIT_MS);
  try {
    await Promise.race([expired, update()]);
  } finally {
    clearTimeout(timer);
  }
}
