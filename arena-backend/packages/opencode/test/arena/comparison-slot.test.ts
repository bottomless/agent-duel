// The Changes list, a file's diff and the difference summary's Git step share one slot. The time
// limit (30 s for the summary, 15 s for the rest) times each one's own Git work, not its wait for the
// slot. The wait plus the work is bounded at 55 s for the Changes list and a file (an HTTP request)
// and 90 s for the summary.
import { expect, test } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { compare, comparisonFiles } from "@/arena/git"
import { Git } from "@/git"

// Distinct commits per test, so git.ts's merge cache does not carry over between tests.
const inputFor = (name: string) => ({
  canonical: "/comparison",
  baseCommit: `${name}-base`,
  aCommit: `${name}-a`,
  bCommit: `${name}-b`,
})

const answer = (args: readonly string[]) => {
  const tree = args.find((arg) => arg.endsWith("^{tree}"))
  const text = args.includes("merge-tree")
    ? "tree-merged"
    : args.includes("--show-toplevel")
      ? "/comparison"
      : tree
        ? `tree-${tree.slice(0, -"^{tree}".length)}`
        : "x"
  return { exitCode: 0, stdout: Buffer.from(text), stderr: Buffer.alloc(0), text: () => text, truncated: false }
}

// Every git process takes `perSpawn` of test-clock time, as on a slow machine.
const slowGit = (perSpawn: string) =>
  Layer.mock(Git.Service, {
    run: (args: readonly string[]) => Effect.sleep(perSpawn).pipe(Effect.as(answer(args))),
  })

const run = <A, E>(effect: Effect.Effect<A, E, never>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(TestClock.layer())) as Effect.Effect<A, E, never>)

const queued = <A, B, E1, E2>(
  first: Effect.Effect<A, E1, Git.Service>,
  firstSpeed: string,
  second: Effect.Effect<B, E2, Git.Service>,
  secondSpeed: string,
) =>
  run(
    Effect.gen(function* () {
      const holder = yield* first.pipe(Effect.provide(slowGit(firstSpeed)), Effect.exit, Effect.forkScoped)
      yield* TestClock.adjust("1 millis")
      const waiter = yield* second.pipe(Effect.provide(slowGit(secondSpeed)), Effect.exit, Effect.forkScoped)
      for (let i = 0; i < 40; i++) yield* TestClock.adjust("1 second")
      return { first: yield* Fiber.join(holder), second: yield* Fiber.join(waiter) }
    }),
  )

test("the difference summary waiting behind the Changes list still gets 30 s for its own Git", async () => {
  const input = inputFor("summary-waits")
  // The Changes list holds the slot for 10 s (10 git processes); the summary's own Git takes 21 s
  // (10 processes, the merge already cached), past the others' 15 s. Counting the wait, that is 31 s.
  const outcome = await queued(comparisonFiles(input), "1 second", compare(input), "2100 millis")
  expect(Exit.isSuccess(outcome.first)).toBe(true)
  expect(Exit.isSuccess(outcome.second)).toBe(true)
})

test("the Changes list waiting behind the difference summary still gets 15 s for its own Git", async () => {
  const input = inputFor("list-waits")
  // The summary holds the slot for 13 s (13 git processes); the Changes list's own Git takes 4.9 s
  // (7 processes, the merge already cached). Counting the wait, that is 17.9 s.
  const outcome = await queued(compare(input), "1 second", comparisonFiles(input), "700 millis")
  expect(Exit.isSuccess(outcome.first)).toBe(true)
  expect(Exit.isSuccess(outcome.second)).toBe(true)
})

// Git that never answers: `started` completes when it is first run, and `interrupted` records that
// the time limit stopped it.
const stuckGit = (started: Deferred.Deferred<void>, onInterrupt: () => void) =>
  Layer.mock(Git.Service, {
    run: () =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(onInterrupt)),
      ),
  })

test("the summary's Git work past 30 s still fails, is interrupted, and frees the slot", async () => {
  const input = inputFor("stuck")
  const outcome = await run(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      let interrupted = false
      const stuck = stuckGit(started, () => {
        interrupted = true
      })
      const fiber = yield* compare(input).pipe(Effect.provide(stuck), Effect.exit, Effect.forkScoped)
      yield* Deferred.await(started)
      yield* TestClock.adjust("15 seconds")
      const runningAt15 = fiber.pollUnsafe() === undefined
      yield* TestClock.adjust("15 seconds")
      const result = yield* Fiber.join(fiber)
      const next = yield* compare(input).pipe(Effect.provide(slowGit("1 millis")), Effect.exit, Effect.forkScoped)
      yield* TestClock.adjust("1 second")
      return { runningAt15, result, interrupted, next: yield* Fiber.join(next) }
    }),
  )
  expect(outcome.runningAt15).toBe(true)
  expect(Exit.isFailure(outcome.result)).toBe(true)
  if (Exit.isFailure(outcome.result)) {
    expect(String(Cause.squash(outcome.result.cause))).toContain("30 second time limit")
  }
  expect(outcome.interrupted).toBe(true)
  expect(Exit.isSuccess(outcome.next)).toBe(true)
})

test("the Changes list's Git work past 15 s still fails", async () => {
  const input = inputFor("list-stuck")
  const outcome = await run(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      let interrupted = false
      const stuck = stuckGit(started, () => {
        interrupted = true
      })
      const fiber = yield* comparisonFiles(input).pipe(Effect.provide(stuck), Effect.exit, Effect.forkScoped)
      yield* Deferred.await(started)
      yield* TestClock.adjust("15 seconds")
      return { result: yield* Fiber.join(fiber), interrupted }
    }),
  )
  expect(Exit.isFailure(outcome.result)).toBe(true)
  if (Exit.isFailure(outcome.result)) {
    expect(String(Cause.squash(outcome.result.cause))).toContain("15 second time limit")
  }
  expect(outcome.interrupted).toBe(true)
})

// `ahead` take the slot one after another, then `last` queues behind them.
const behind = <A, E>(
  ahead: ReadonlyArray<Effect.Effect<unknown, unknown, Git.Service>>,
  aheadSpeed: string,
  last: Effect.Effect<A, E, Git.Service>,
  lastSpeed: string,
) =>
  run(
    Effect.gen(function* () {
      const fibers = []
      for (const effect of ahead) {
        fibers.push(yield* effect.pipe(Effect.provide(slowGit(aheadSpeed)), Effect.exit, Effect.forkScoped))
        yield* TestClock.adjust("1 millis")
      }
      const waiter = yield* last.pipe(Effect.provide(slowGit(lastSpeed)), Effect.exit, Effect.forkScoped)
      for (let i = 0; i < 120; i++) yield* TestClock.adjust("1 second")
      const exits = []
      for (const fiber of fibers) exits.push(yield* Fiber.join(fiber))
      return { ahead: exits, last: yield* Fiber.join(waiter) }
    }),
  )

test("a summary that waits and works past 90 s in all gives up", async () => {
  // Six summaries ahead of it, 13.65 s of Git each (13 processes, no cached merge): 81.9 s. Each of
  // them finishes inside 90 s; the last one needs 13.65 s more and does not.
  const ahead = Array.from({ length: 6 }, (_, i) => compare(inputFor(`summary-ahead-${i}`)))
  const outcome = await behind(ahead, "1050 millis", compare(inputFor("summary-last")), "1050 millis")
  expect(outcome.ahead.every(Exit.isSuccess)).toBe(true)
  expect(Exit.isFailure(outcome.last)).toBe(true)
  if (Exit.isFailure(outcome.last)) {
    expect(String(Cause.squash(outcome.last.cause))).toContain("exceeded 90 seconds")
  }
})

test("a Changes list that waits and works past 55 s in all gives up before the server drops it", async () => {
  // Three Changes lists ahead of it, 14 s of Git each (10 processes, no cached merge): 42 s. The last
  // one needs 14 s more: 56 s, past its 55 s and under the engine server's 60 s idle timeout.
  const ahead = Array.from({ length: 3 }, (_, i) => comparisonFiles(inputFor(`list-ahead-${i}`)))
  const outcome = await behind(ahead, "1400 millis", comparisonFiles(inputFor("list-last")), "1400 millis")
  expect(outcome.ahead.every(Exit.isSuccess)).toBe(true)
  expect(Exit.isFailure(outcome.last)).toBe(true)
  if (Exit.isFailure(outcome.last)) {
    expect(String(Cause.squash(outcome.last.cause))).toContain("exceeded 55 seconds")
  }
})

test("the summary's patches do not ask git for binary file contents", async () => {
  const calls: string[][] = []
  const recording = Layer.mock(Git.Service, {
    run: (args: readonly string[]) =>
      Effect.sync(() => {
        calls.push([...args])
        return answer(args)
      }),
  })
  const result = await run(compare(inputFor("binary")).pipe(Effect.provide(recording), Effect.exit))
  expect(Exit.isSuccess(result)).toBe(true)
  const patches = calls.filter((args) => args[0] === "diff" && !args.includes("--numstat"))
  expect(patches).toHaveLength(3)
  expect(patches.some((args) => args.includes("--binary"))).toBe(false)
})
