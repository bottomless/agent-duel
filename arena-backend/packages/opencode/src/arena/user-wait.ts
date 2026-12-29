import type { RunDocument } from "./records"

/** A stretch the run did not work, in epoch milliseconds. `end` is null while it still waits for the user. */
export type PauseSpan = { readonly start: number; readonly end: number | null }

type Pauses = Pick<RunDocument, "userWaits" | "sleeps">

type MergedSpan = { start: number; end: number | null }

/**
 * With the lid closed macOS wakes every few minutes for up to 46 seconds and sleeps again, without
 * telling apps that it resumed. A wake this short between two sleeps of a run belongs to the sleep:
 * the app's live clock leaves it out as well.
 */
const SHORT_WAKE_MS = 60_000

/**
 * The stretches the run did not work, oldest first: each question and permission request from when
 * it was asked until it was settled, and each sleep of the machine with the short wakes inside it,
 * merged where they overlap so that time counts once. A request still open ends at `openUntil` when one is given, and otherwise
 * leaves the last stretch open.
 */
export function pauseSpans(run: Pauses, openUntil?: Date): PauseSpan[] {
  const waits = Object.values(run.userWaits ?? {}).map((wait) => ({
    start: wait.askedAt.getTime(),
    end: (wait.endedAt ?? openUntil)?.getTime() ?? null,
  }))
  const sleeps: { start: number; end: number }[] = []
  for (const sleep of Object.values(run.sleeps ?? {}).toSorted((left, right) => +left.startedAt - +right.startedAt)) {
    const last = sleeps.at(-1)
    if (last && sleep.startedAt.getTime() - last.end <= SHORT_WAKE_MS) last.end = sleep.endedAt.getTime()
    else sleeps.push({ start: sleep.startedAt.getTime(), end: sleep.endedAt.getTime() })
  }
  const pauses = [...waits, ...sleeps]
    .filter((pause) => pause.end === null || pause.end > pause.start)
    .toSorted((left, right) => left.start - right.start)
  const spans: MergedSpan[] = []
  for (const pause of pauses) {
    const last = spans.at(-1)
    if (!last || (last.end !== null && pause.start > last.end)) spans.push({ ...pause })
    else if (last.end !== null && pause.end === null) last.end = null
    else if (last.end !== null && pause.end !== null) last.end = Math.max(last.end, pause.end)
  }
  return spans
}

/** How much of `from`..`to` the stretches cover. An open stretch runs to `to`. */
export function pausedMs(spans: readonly PauseSpan[], from: number, to: number): number {
  return spans.reduce((total, span) => {
    const start = Math.max(from, span.start)
    const end = Math.min(to, span.end ?? to)
    return end > start ? total + end - start : total
  }, 0)
}

/**
 * Time worked from `from` to `to`, less the time the run waited for the user or the machine slept.
 * A request still open at `to` was waited on until then.
 */
export function workedMs(run: Pauses, from: Date, to: Date): number {
  const spans = pauseSpans(run, to)
  return Math.max(0, to.getTime() - from.getTime() - pausedMs(spans, from.getTime(), to.getTime()))
}

export * as ArenaUserWait from "./user-wait"
