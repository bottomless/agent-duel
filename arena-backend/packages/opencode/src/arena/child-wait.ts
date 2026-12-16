import { Clock, Duration, Effect, Exit } from "effect"

/** A last resort for a hung background child, not an ordinary execution deadline. */
export const CHILD_WAIT_TIMEOUT_MS = 5 * 60 * 60_000

/** How often the limit asks whether the side is paused; an interval counts whole, or not at all. */
export const CHILD_WAIT_CHECK_MS = 30_000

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
 * not `paused`. A side waiting for the network, a sign-in or the terms waits for the user's machine
 * or account, not for a hung child: on 2026-12-15 a helper agent's four hours of Waiting for network
 * used up the limit and failed the side, while the other side's main agent waited the same hours
 * with no limit and went on.
 */
export function withChildWaitLimit<A, E, R, E2, R2, R3>(
  wait: Effect.Effect<Exit.Exit<A, Error>, E, R>,
  options: {
    readonly runID: string
    readonly cancel: Effect.Effect<void, E2, R2>
    readonly limitMs?: number
    readonly paused?: Effect.Effect<boolean, never, R3>
  },
) {
  const limitMs = options.limitMs ?? CHILD_WAIT_TIMEOUT_MS
  const expiry = Effect.gen(function* () {
    let counted = 0
    let last = yield* Clock.currentTimeMillis
    while (counted < limitMs) {
      yield* Effect.sleep(Duration.millis(Math.min(CHILD_WAIT_CHECK_MS, limitMs - counted)))
      const now = yield* Clock.currentTimeMillis
      if (!(options.paused ? yield* options.paused : false)) counted += now - last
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
