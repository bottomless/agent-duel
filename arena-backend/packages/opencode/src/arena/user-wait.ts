import type { RunDocument } from "./records"

/** A stretch the run waited for the user, in epoch milliseconds. `end` is null while it still waits. */
export type WaitSpan = { readonly start: number; readonly end: number | null }

type MergedSpan = { start: number; end: number | null }

/**
 * The stretches the run waited for the user, oldest first: each question and permission request
 * from when it was asked until it was settled, merged where several were open at once so that time
 * counts once. A request still open ends at `openUntil` when one is given, and otherwise leaves the
 * last stretch open.
 */
export function waitSpans(waits: RunDocument["userWaits"], openUntil?: Date): WaitSpan[] {
  const requests = Object.values(waits ?? {})
    .map((wait) => ({ start: wait.askedAt.getTime(), end: (wait.endedAt ?? openUntil)?.getTime() ?? null }))
    .filter((wait) => wait.end === null || wait.end > wait.start)
    .toSorted((left, right) => left.start - right.start)
  const spans: MergedSpan[] = []
  for (const request of requests) {
    const last = spans.at(-1)
    if (!last || (last.end !== null && request.start > last.end)) spans.push({ ...request })
    else if (last.end !== null && request.end === null) last.end = null
    else if (last.end !== null && request.end !== null) last.end = Math.max(last.end, request.end)
  }
  return spans
}

/** How much of `from`..`to` the run spent waiting for the user. An open stretch runs to `to`. */
export function waitedMs(spans: readonly WaitSpan[], from: number, to: number): number {
  return spans.reduce((total, span) => {
    const start = Math.max(from, span.start)
    const end = Math.min(to, span.end ?? to)
    return end > start ? total + end - start : total
  }, 0)
}

/**
 * Time worked from `from` to `to`, less the time the run waited for the user. A request still open
 * at `to` was waited on until then.
 */
export function workedMs(waits: RunDocument["userWaits"], from: Date, to: Date): number {
  const spans = waitSpans(waits, to)
  return Math.max(0, to.getTime() - from.getTime() - waitedMs(spans, from.getTime(), to.getTime()))
}

export * as ArenaUserWait from "./user-wait"
