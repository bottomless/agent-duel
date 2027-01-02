import { i18n } from "@/i18n/i18next";
import type { ArenaRun } from "@getpaseo/protocol/arena/rpc-schemas";
import { arenaLongRunningTool, isArenaRunPossiblyStalled } from "./run-liveness";

/** The engine's retry status while a contestant waits for a new sign-in. */
export const ARENA_SIGN_IN_WAIT_MESSAGE = "Waiting for sign-in";

/** The engine's retry status while a contestant waits for the network. */
export const ARENA_NETWORK_WAIT_MESSAGE = "Waiting for network";

const ARENA_TERMS_WAIT_MESSAGE = "Waiting for terms acceptance";

const RETRY_MESSAGES: Record<string, string> = {
  [ARENA_NETWORK_WAIT_MESSAGE]: "arena.waitingNetwork",
  [ARENA_TERMS_WAIT_MESSAGE]: "arena.waitingTerms",
  [ARENA_SIGN_IN_WAIT_MESSAGE]: "arena.waitingSignIn",
  "Continuing after response limit": "arena.continuingLimit",
  "Continuing after model timeout": "arena.continuingTimeout",
};

type ArenaRunTiming = Pick<
  ArenaRun,
  "runState" | "startedAt" | "completedAt" | "durationMs" | "priorDurationMs" | "userWaits"
>;

function parseTime(value: string | undefined): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * How long a contestant has worked, or null before it starts.
 *
 * A settled run reports the engine's own duration so the number stops moving
 * the moment the run finalizes; a pending run counts from when it started.
 * Both include the requests before a follow-up or a retry and leave out the
 * time the run waited for the user or the machine slept, as the engine's
 * duration does.
 */
export function arenaRunElapsedMs(run: ArenaRunTiming, now: number): number | null {
  if (typeof run.durationMs === "number" && run.durationMs >= 0) return run.durationMs;
  const startedAt = parseTime(run.startedAt);
  if (startedAt === null) return null;
  const completedAt = parseTime(run.completedAt);
  if (completedAt === null && run.runState !== "pending") return null;
  const end = completedAt ?? now;
  const workedMs = end - startedAt - arenaRunWaitedMs(run, startedAt, end);
  return Math.max(0, (run.priorDurationMs ?? 0) + workedMs);
}

/**
 * How long the run did not work between `from` and `to`: it waited for an
 * answer or a permission, from when it asked until it was settled, or the
 * engine saw the machine sleep. The engine merges stretches that overlap, and
 * a wait still open runs to `to`.
 */
export function arenaRunWaitedMs(
  run: Pick<ArenaRun, "userWaits">,
  from: number,
  to: number,
): number {
  let waitedMs = 0;
  for (const wait of run.userWaits ?? []) {
    const start = Math.max(from, parseTime(wait.startedAt) ?? to);
    const end = Math.min(to, parseTime(wait.endedAt) ?? to);
    if (end > start) waitedMs += end - start;
  }
  return waitedMs;
}

export interface ArenaRunClock {
  /**
   * When the clock would have started had the run worked without a break: the
   * current request's start, moved back by the time worked before it and on by
   * the time this request waited for the user.
   */
  startedAt: number;
  /** While the run waits for the user, when it began to; the clock holds there. */
  heldAt: number | null;
}

/** The clock of a running contestant: it reads `(heldAt ?? now) - startedAt`. */
export function arenaRunClock(
  run: Pick<ArenaRun, "startedAt" | "priorDurationMs" | "userWaits">,
): ArenaRunClock | null {
  const startedAt = parseTime(run.startedAt);
  if (startedAt === null) return null;
  const clockStart = startedAt - (run.priorDurationMs ?? 0);
  const waiting = run.userWaits?.find((wait) => wait.endedAt === undefined);
  if (!waiting) {
    const waitedMs = arenaRunWaitedMs(run, startedAt, Number.POSITIVE_INFINITY);
    return { startedAt: clockStart + waitedMs, heldAt: null };
  }
  const heldAt = Math.max(startedAt, parseTime(waiting.startedAt) ?? startedAt);
  return { startedAt: clockStart + arenaRunWaitedMs(run, startedAt, heldAt), heldAt };
}

/** A stretch of wall-clock time the machine slept through. */
export interface ArenaSleepInterval {
  startMs: number;
  endMs: number;
}

/**
 * A wall-clock jump past the monotonic clock smaller than this is timer
 * jitter or a small clock adjustment, not a sleep.
 */
export const ARENA_SUSPEND_MIN_MS = 60_000;

/**
 * How long the machine slept between two ticks: how much further the wall
 * clock moved than the monotonic clock, which does not run while the machine
 * sleeps. 0 when the difference is within what jitter explains.
 */
export function arenaSuspendGapMs(wallDeltaMs: number, monotonicDeltaMs: number): number {
  const gapMs = wallDeltaMs - monotonicDeltaMs;
  return gapMs >= ARENA_SUSPEND_MIN_MS ? gapMs : 0;
}

function overlapsAny(sleep: ArenaSleepInterval, others: readonly ArenaSleepInterval[]): boolean {
  return others.some((other) => sleep.startMs < other.endMs && other.startMs < sleep.endMs);
}

/**
 * The sleeps a running clock leaves out: every one the system reported, and every one the clock
 * check detected that no reported sleep overlaps, so a sleep both saw counts once, as reported.
 */
export function mergeArenaSleeps(
  reported: readonly ArenaSleepInterval[],
  detected: readonly ArenaSleepInterval[],
): readonly ArenaSleepInterval[] {
  const unreported = detected.filter((sleep) => !overlapsAny(sleep, reported));
  return [...reported, ...unreported];
}

/**
 * The engine records a sleep about a second after the machine wakes, and its
 * record is what the settled duration leaves out. The app times the same sleep a
 * few seconds longer, as macOS and Windows announce a sleep before it begins.
 * What is left of a sleep within this is that difference, not time slept.
 */
const SLEEP_TIMING_SLACK_MS = 15_000;

/**
 * The time of the sleeps that the run's clock still counts: the part of each
 * sleep inside the run, up to `to`, that the engine's `userWaits` do not
 * already leave out of the clock, as a wait for the user or as the same sleep.
 */
export function arenaRunSleptMs(
  run: Pick<ArenaRun, "startedAt" | "userWaits">,
  sleeps: readonly ArenaSleepInterval[],
  to: number,
): number {
  const startedAt = parseTime(run.startedAt);
  if (startedAt === null) return 0;
  let sleptMs = 0;
  for (const sleep of sleeps) {
    const from = Math.max(startedAt, sleep.startMs);
    const end = Math.min(to, sleep.endMs);
    if (end <= from) continue;
    const countedMs = end - from - arenaRunWaitedMs(run, from, end);
    if (countedMs > SLEEP_TIMING_SLACK_MS) sleptMs += countedMs;
  }
  return sleptMs;
}

/** What the run is blocked on and needs the voter for, if anything. */
export function arenaRunWaitingReason(run: ArenaRun): "question" | "permission" | null {
  if (run.runState !== "pending") return null;
  if (run.questions?.length) return "question";
  if (run.permissions?.length) return "permission";
  return null;
}

export function arenaRunStatusLabel(run: ArenaRun, now: number): string {
  if (run.waitingForFile) return i18n.t("arena.waitingToSave");
  switch (run.runState) {
    case "pending": {
      const waiting = arenaRunWaitingReason(run);
      if (waiting === "question") return i18n.t("arena.waitingAnswer");
      if (waiting === "permission") return i18n.t("arena.permissionWait");
      if (
        typeof run.status === "object" &&
        run.status !== null &&
        "type" in run.status &&
        run.status.type === "retry"
      )
        // The engine's neutral recovery and offline-wait messages preserve blinding.
        return "message" in run.status &&
          typeof run.status.message === "string" &&
          Object.hasOwn(RETRY_MESSAGES, run.status.message)
          ? i18n.t(RETRY_MESSAGES[run.status.message])
          : i18n.t("arena.retryingStatus");
      switch (arenaLongRunningTool(run, now)) {
        case "command":
          return i18n.t("arena.runningCommand");
        case "tool":
          return i18n.t("arena.runningTool");
      }
      return isArenaRunPossiblyStalled(run, now)
        ? i18n.t("arena.noRecentActivity")
        : i18n.t("arena.workingStatus");
    }
    case "complete":
      return i18n.t("arena.finished");
    case "stopped":
      return i18n.t("arena.stopped");
    case "interrupted":
      return i18n.t("arena.interrupted");
    case "error":
      return i18n.t("arena.failed");
  }
}

export function arenaRunFilesLabel(diff: ArenaRun["diff"]): string | null {
  if (!diff) return null;
  return i18n.t(diff.files === 1 ? "arena.oneFile" : "arena.fileCount", { total: diff.files });
}

/** The wait of a contestant whose session the app should recheck, if any. */
export function arenaRunAccountWait(
  run: Pick<ArenaRun, "runState" | "status">,
): "sign-in" | "network" | "terms" | null {
  if (
    run.runState !== "pending" ||
    typeof run.status !== "object" ||
    run.status === null ||
    !("type" in run.status) ||
    run.status.type !== "retry" ||
    !("message" in run.status)
  ) {
    return null;
  }
  if (run.status.message === ARENA_TERMS_WAIT_MESSAGE) return "terms";
  if (run.status.message === ARENA_SIGN_IN_WAIT_MESSAGE) return "sign-in";
  if (run.status.message === ARENA_NETWORK_WAIT_MESSAGE) return "network";
  return null;
}

/** Whether a contestant is waiting because the control plane refused the account session. */
export function arenaRunWaitsForSignIn(run: Pick<ArenaRun, "runState" | "status">): boolean {
  return arenaRunAccountWait(run) === "sign-in";
}
