import { Clock, Duration, Effect, Exit } from "effect"

/** A last resort for a hung background child, not an ordinary execution deadline. */
export const CHILD_WAIT_TIMEOUT_MS = 5 * 60 * 60_000

/** How often the limit asks whether the side is paused; an interval counts whole, or not at all. */
export const CHILD_WAIT_CHECK_MS = 5_000

/** How often the wait checks whether a child is still making progress. */
const PROGRESS_POLL_INTERVAL_MS = 30_000

/**
 * How long a pause lasts after it was last seen. A session shows Waiting for network only between
 * attempts: while a reconnect attempt runs it shows busy, so a check that lands on an attempt would
 * otherwise count that interval although the outage goes on.
 */
export const CHILD_WAIT_PAUSE_HOLD_MS = 60_000

/** The run's background agents and commands were cancelled; its Retry tells the model so. */
export class ChildWaitLimitError extends Error {
  constructor(readonly limitMs: number) {
    super(
      `Background child agents or commands exceeded the ${Duration.format(Duration.millis(limitMs))} wait time limit`,
    )
  }
}

/**
 * Ends a side's wait for its background children after `limitMs`, counting only time the side was
 * not `paused` and resetting whenever the background work makes progress. A side waiting for the
 * network, a sign-in or the terms waits for the user's machine or account, not for a hung child: on
 * 2026-12-15 a helper agent's four hours of Waiting for network used up the limit and failed the
 * side, while the other side's main agent waited the same hours with no limit and went on. A pause
 * holds for `CHILD_WAIT_PAUSE_HOLD_MS` after it was last seen, so the reconnect attempts of one
 * outage do not split it into counted intervals.
 */
export function withChildWaitLimit<A, E, R, E2, R2, R3>(
  wait: Effect.Effect<Exit.Exit<A, Error>, E, R>,
  options: {
    readonly runID: string
    readonly cancel: Effect.Effect<void, E2, R2>
    readonly limitMs?: number
    readonly paused?: Effect.Effect<boolean, never, R3>
    /** A value that changes when the background work makes progress; each change resets the wait. */
    readonly progress?: Effect.Effect<number, never, R3>
  },
) {
  const limitMs = options.limitMs ?? CHILD_WAIT_TIMEOUT_MS
  const progress = options.progress
  const progressInterval = progress
    ? Math.max(1, Math.min(PROGRESS_POLL_INTERVAL_MS, Math.floor(limitMs / 4)))
    : CHILD_WAIT_CHECK_MS
  const checkMs = Math.min(CHILD_WAIT_CHECK_MS, progressInterval)
  const expiry = Effect.gen(function* () {
    let counted = 0
    let last = yield* Clock.currentTimeMillis
    let pausedAt: number | undefined
    let lastProgress = progress ? yield* progress.pipe(Effect.orElseSucceed(() => undefined)) : undefined
    let lastProgressCheck = last
    while (counted < limitMs) {
      yield* Effect.sleep(Duration.millis(Math.min(checkMs, limitMs - counted)))
      const now = yield* Clock.currentTimeMillis
      if (options.paused && (yield* options.paused)) pausedAt = now
      if (progress && now - lastProgressCheck >= progressInterval) {
        lastProgressCheck = now
        const next = yield* progress.pipe(Effect.orElseSucceed(() => undefined))
        if (next !== undefined && next !== lastProgress) {
          lastProgress = next
          counted = 0
          last = now
          continue
        }
      }
      if (pausedAt === undefined || now - pausedAt > CHILD_WAIT_PAUSE_HOLD_MS) counted += now - last
      last = now
    }
  })
  return Effect.gen(function* () {
    const ended = yield* Effect.raceFirst(
      wait.pipe(Effect.map((exit) => ({ exit }))),
      expiry.pipe(Effect.as(undefined)),
    )
    if (ended) return ended.exit
    // The wait is interrupted by now, so a late child cannot change the worktree after the cancel.
    const reason = new ChildWaitLimitError(limitMs)
    yield* Effect.logWarning(reason.message, { runID: options.runID, limitMs })
    yield* options.cancel.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Arena could not cancel timed-out child agents", { runID: options.runID, cause }),
      ),
    )
    // Return a failed prompt exit so normal side finalization stores the reason.
    return Exit.fail(reason) as Exit.Exit<A, Error>
  })
}
