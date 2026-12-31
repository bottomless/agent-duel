import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLaunchUpdateAttempt,
  startLaunchUpdate,
  type LaunchUpdateDeps,
} from "./launch-update";

const NEVER = new Promise<never>(() => {});

type Install = LaunchUpdateDeps["install"];

/** Offers a release the way the updater does; `quit` stands in for the installer taking over. */
function release(
  version: string,
  {
    download = Promise.resolve(),
    quit = NEVER,
  }: { download?: Promise<void>; quit?: Promise<void> },
): Install {
  return async ({ signal, shouldInstall, onBeforeQuit }) => {
    if (!(await shouldInstall(version))) return;
    await download;
    if (signal.aborted) return;
    await onBeforeQuit();
    await quit;
  };
}

function launch(
  install: Install,
  { attempted = null, working = [] }: { attempted?: string | null; working?: boolean[] } = {},
) {
  const steps: string[] = [];
  let marker = attempted;
  const update = startLaunchUpdate({
    attempt: {
      read: async () => marker,
      write: async (version) => {
        marker = version;
        steps.push("marked");
      },
    },
    isDaemonWorking: async () => working.shift() ?? false,
    stopDaemon: async () => {
      steps.push("daemon stopped");
    },
    install,
    log: () => undefined,
  });
  let version: string | null | undefined;
  let isOpen = false;
  void update.version.then((value) => (version = value));
  void update.finished.then(() => (isOpen = true));
  return {
    steps,
    marker: () => marker,
    /** What the window shows: nothing yet, the version it updates to, or the workspace. */
    shows: () => {
      if (isOpen) return "workspace";
      return version ? `updating to ${version}` : "nothing";
    },
  };
}

describe("startLaunchUpdate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens the current version when there is no newer release", async () => {
    const app = launch(async () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(app.shows()).toBe("workspace");
    expect(app.steps).toEqual([]);
  });

  it("stays on the updating screen until a newer release has taken over", async () => {
    const app = launch(release("1.2.4", {}));
    await vi.advanceTimersByTimeAsync(0);
    expect(app.shows()).toBe("updating to 1.2.4");
    // The marker is there before anything that can fail.
    expect(app.steps).toEqual(["marked", "daemon stopped"]);
  });

  it("opens the current version when the release check does not answer", async () => {
    const app = launch(() => NEVER);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(app.shows()).toBe("nothing");
    await vi.advanceTimersByTimeAsync(1);
    expect(app.shows()).toBe("workspace");
  });

  it("opens the current version when the release check fails", async () => {
    const app = launch(async () => {
      throw new Error("offline");
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(app.shows()).toBe("workspace");
  });

  it("does not start an install once a late check has opened the current version", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const app = launch(async (input) => {
      await answered;
      await release("1.2.4", {})(input);
    });
    await vi.advanceTimersByTimeAsync(5_000);
    answer();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(app.shows()).toBe("workspace");
    expect(app.steps).toEqual([]);
  });

  it("opens the current version when the download is slow, and tries it again next time", async () => {
    let downloaded!: () => void;
    const download = new Promise<void>((resolve) => (downloaded = resolve));
    const app = launch(release("1.2.4", { download }));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(app.shows()).toBe("updating to 1.2.4");
    await vi.advanceTimersByTimeAsync(1);
    expect(app.shows()).toBe("workspace");

    downloaded();
    await vi.advanceTimersByTimeAsync(0);
    expect(app.steps).toEqual([]);
    expect(app.marker()).toBeNull();
  });

  it("opens the current version when the install fails, and leaves that version alone next time", async () => {
    const first = launch(release("1.2.4", { quit: Promise.resolve() }));
    await vi.advanceTimersByTimeAsync(0);
    expect(first.shows()).toBe("workspace");
    expect(first.marker()).toBe("1.2.4");

    const second = launch(release("1.2.4", {}), { attempted: first.marker() });
    await vi.advanceTimersByTimeAsync(0);
    expect(second.shows()).toBe("workspace");
    expect(second.steps).toEqual([]);

    const nextRelease = launch(release("1.2.5", {}), { attempted: first.marker() });
    await vi.advanceTimersByTimeAsync(0);
    expect(nextRelease.shows()).toBe("updating to 1.2.5");
  });

  it("opens the current version when the installer never takes over", async () => {
    const app = launch(release("1.2.4", {}));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(app.shows()).toBe("updating to 1.2.4");
    await vi.advanceTimersByTimeAsync(1);
    expect(app.shows()).toBe("workspace");
  });

  it("does not look for a release while a kept daemon is working", async () => {
    const install = vi.fn(async () => undefined);
    const app = launch(install, { working: [true] });
    await vi.advanceTimersByTimeAsync(0);
    expect(app.shows()).toBe("workspace");
    expect(install).not.toHaveBeenCalled();
  });

  it("leaves a daemon alone that started working during the download", async () => {
    const app = launch(release("1.2.4", {}), { working: [false, true] });
    await vi.advanceTimersByTimeAsync(0);
    expect(app.shows()).toBe("workspace");
    expect(app.steps).toEqual([]);
  });
});

describe("createLaunchUpdateAttempt", () => {
  it("remembers the last version across launches", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "launch-update-"));
    try {
      const file = path.join(dir, "attempt");
      expect(await createLaunchUpdateAttempt(file).read()).toBeNull();
      await createLaunchUpdateAttempt(file).write("1.2.4");
      expect(await createLaunchUpdateAttempt(file).read()).toBe("1.2.4");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
