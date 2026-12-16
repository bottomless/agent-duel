import { arenaSuspendGapMs, type ArenaSleepInterval } from "./run-stats";

// A short tick, so the clock recovers within a second of the machine waking.
const SLEEP_CHECK_INTERVAL_MS = 1_000;

// Past this much monotonic time with nobody watching, the last sample is too old
// to say when a sleep happened, so watching starts over from now.
const SAMPLE_MAX_AGE_MS = 30_000;

const NO_SLEEPS: readonly ArenaSleepInterval[] = [];

let sleeps = NO_SLEEPS;
let watcherCount = 0;
// The last clock sample outlives the detector, so a sleep that falls between one
// battle header unmounting and the next mounting is still seen on its first tick.
let lastWallMs = Date.now();
let lastMonotonicMs = performance.now();
let stopWatching: (() => void) | null = null;
const listeners = new Set<() => void>();

/**
 * Starts the one detector of the app. Each tick compares how far the wall
 * clock moved with how far the monotonic clock moved; the monotonic clock does
 * not run while the machine sleeps, so the difference is the sleep, and a
 * throttled timer in a hidden window does not show up in it.
 *
 * Detection only runs while a running battle's heading is mounted, and the
 * sleeps it records live in memory, so a window reload forgets them.
 */
function startWatching(): () => void {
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
    sleeps = [...sleeps, { startMs: wallMs - gapMs, endMs: wallMs }];
    for (const listener of listeners) listener();
  }, SLEEP_CHECK_INTERVAL_MS);
  return () => clearInterval(interval);
}

/** Subscribes to the sleeps seen since the app started; the first subscriber starts the detector. */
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
