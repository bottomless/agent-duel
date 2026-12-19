import { getIsElectron } from "@/constants/platform";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { invokeDesktopCommand } from "@/desktop/electron/invoke";
import { arenaSuspendGapMs, mergeArenaSleeps, type ArenaSleepInterval } from "./run-stats";

// A short tick, so the clock recovers within a second of the machine waking.
const SLEEP_CHECK_INTERVAL_MS = 1_000;

// Past this much monotonic time with nobody watching, the last sample is too old
// to say when a sleep happened, so watching starts over from now.
const SAMPLE_MAX_AGE_MS = 30_000;

const SYSTEM_SLEEP_EVENT = "system-sleep";
const SYSTEM_SLEEPS_COMMAND = "desktop_get_system_sleeps";

const NO_SLEEPS: readonly ArenaSleepInterval[] = [];

// The sleeps the clock check saw and the ones the desktop app reported; `sleeps`
// holds both, a sleep that both saw once.
let detectedSleeps = NO_SLEEPS;
let reportedSleeps = NO_SLEEPS;
let sleeps = NO_SLEEPS;
let watcherCount = 0;
// The last clock sample outlives the detector, so a sleep that falls between one
// battle header unmounting and the next mounting is still seen on its first tick.
let lastWallMs = Date.now();
let lastMonotonicMs = performance.now();
let stopWatching: (() => void) | null = null;
const listeners = new Set<() => void>();

function publish(): void {
  sleeps = mergeArenaSleeps(reportedSleeps, detectedSleeps);
  for (const listener of listeners) listener();
}

/**
 * Starts the one clock check of the app. Each tick compares how far the wall
 * clock moved with how far the monotonic clock moved; on macOS and Linux the
 * monotonic clock does not run while the machine sleeps, so the difference is the
 * sleep, and a throttled timer in a hidden window does not show up in it. On
 * Windows it keeps running, so there only the desktop app's report shows a sleep.
 *
 * The check only runs while a running battle's heading is mounted, and the
 * sleeps it records live in memory, so a window reload forgets them.
 */
function startClockCheck(): () => void {
  const monotonicAgeMs = performance.now() - lastMonotonicMs;
  if (monotonicAgeMs < 0 || monotonicAgeMs > SAMPLE_MAX_AGE_MS) {
    lastWallMs = Date.now();
    lastMonotonicMs = performance.now();
  }
  const interval = setInterval(() => {
    const wallMs = Date.now();
    const monotonicMs = performance.now();
    const gapMs = arenaSuspendGapMs(wallMs - lastWallMs, monotonicMs - lastMonotonicMs);
    lastWallMs = wallMs;
    lastMonotonicMs = monotonicMs;
    if (gapMs === 0) return;
    detectedSleeps = [...detectedSleeps, { startMs: wallMs - gapMs, endMs: wallMs }];
    publish();
  }, SLEEP_CHECK_INTERVAL_MS);
  return () => clearInterval(interval);
}

function isSleepInterval(value: unknown): value is ArenaSleepInterval {
  return (
    typeof value === "object" &&
    value !== null &&
    "startMs" in value &&
    "endMs" in value &&
    typeof value.startMs === "number" &&
    typeof value.endMs === "number"
  );
}

function isReported(sleep: ArenaSleepInterval): boolean {
  return reportedSleeps.some(
    (known) => known.startMs === sleep.startMs && known.endMs === sleep.endMs,
  );
}

function addReportedSleeps(payload: unknown): void {
  const reported = Array.isArray(payload) ? payload.filter(isSleepInterval) : [];
  const unseen = reported.filter((sleep) => !isReported(sleep));
  if (unseen.length === 0) return;
  reportedSleeps = [...reportedSleeps, ...unseen];
  publish();
}

/**
 * Follows the sleeps the desktop app records. Its main process sees every suspend
 * and resume while the app runs, so this first reads the ones already recorded,
 * from before the heading mounted or the window reloaded, then each new one. The
 * listener is in place before the read, so a sleep that lands in between is not
 * lost; one that arrives both ways is kept once.
 */
function followSystemSleeps(): () => void {
  let stopped = false;
  let unlisten: (() => void) | null = null;
  void listenToDesktopEvent<unknown>(SYSTEM_SLEEP_EVENT, (sleep) =>
    addReportedSleeps([sleep]),
  ).then((stop) => {
    if (stopped) stop();
    else unlisten = stop;
    return undefined;
  });
  void invokeDesktopCommand<unknown>(SYSTEM_SLEEPS_COMMAND).then(addReportedSleeps);
  return () => {
    stopped = true;
    unlisten?.();
  };
}

function startWatching(): () => void {
  const stopClockCheck = startClockCheck();
  const stopFollowing = getIsElectron() ? followSystemSleeps() : null;
  return () => {
    stopClockCheck();
    stopFollowing?.();
  };
}

/** Subscribes to the sleeps seen since the app started; the first subscriber starts watching. */
export function subscribeArenaSleeps(listener: () => void): () => void {
  listeners.add(listener);
  watcherCount += 1;
  if (watcherCount === 1) stopWatching = startWatching();
  return () => {
    listeners.delete(listener);
    watcherCount -= 1;
    if (watcherCount === 0) {
      stopWatching?.();
      stopWatching = null;
    }
  };
}

export function getArenaSleeps(): readonly ArenaSleepInterval[] {
  return sleeps;
}
