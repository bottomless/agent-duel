import { describe, expect, test } from "bun:test"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Logger } from "effect"
import { TestClock } from "effect/testing"
import { CHILD_WAIT_CHECK_MS, CHILD_WAIT_PAUSE_HOLD_MS, CHILD_WAIT_TIMEOUT_MS, withChildWaitLimit } from "@/arena/child-wait"

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.provide(TestClock.layer()), Effect.scoped, Effect.runPromise)

const waitingSide = Effect.gen(function* () {
  const ended = yield* Deferred.make<Exit.Exit<string, Error>>()
  const events: string[] = []
  const logs: unknown[] = []
  const fiber = yield* withChildWaitLimit(
    Deferred.await(ended).pipe(Effect.ensuring(Effect.sync(() => events.push("wait ended")))),
    {
      runID: "side-a",
      limitMs: 50,
      cancel: Effect.sync(() => {
        events.push("cancel children")
      }),
    },
  ).pipe(
    Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make((entry) => logs.push(entry.message))])),
    Effect.forkChild,
  )
  yield* Effect.yieldNow
  return { ended, events, fiber, logs }
})

describe("Arena background child wait limit", () => {
  test("a hung child expires, cancels through the supplied Stop path, and returns a logged side failure", () =>
    run(
      Effect.gen(function* () {
        expect(CHILD_WAIT_TIMEOUT_MS).toBe(18_000_000)
        const side = yield* waitingSide
        yield* TestClock.adjust("49 millis")
        expect(side.events).toEqual([])
        yield* TestClock.adjust("1 millis")
        const result = yield* Fiber.join(side.fiber)
        expect(Exit.isFailure(result)).toBe(true)
        if (!Exit.isFailure(result)) throw new Error("Expected a failed side")
        const reason = Cause.pretty(result.cause)
        expect(reason).toContain("Background child agents or commands exceeded the 50ms wait time limit")
        expect(JSON.stringify(side.logs)).toContain(
          "Background child agents or commands exceeded the 50ms wait time limit",
        )
        expect(JSON.stringify(side.logs)).toContain("side-a")
        expect(side.events).toEqual(["wait ended", "cancel children"])
        yield* TestClock.adjust("1 hour")
        expect(side.events).toHaveLength(2)
      }),
    ))

  test("time the side waits for the network does not count toward the limit", () =>
    run(
      Effect.gen(function* () {
        const limitMs = 3 * CHILD_WAIT_CHECK_MS
        const network = { waiting: true }
        const events: string[] = []
        const fiber = yield* withChildWaitLimit(Effect.never, {
          runID: "side-b",
          limitMs,
          paused: Effect.sync(() => network.waiting),
          cancel: Effect.sync(() => {
            events.push("cancel children")
          }),
        }).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        // Four hours offline, as on 2026-12-15, use none of the limit.
        yield* TestClock.adjust("4 hours")
        expect(events).toEqual([])
        network.waiting = false
        // The pause holds a minute past the outage, then the limit counts again.
        yield* TestClock.adjust(Duration.millis(CHILD_WAIT_PAUSE_HOLD_MS + limitMs - 1))
        expect(events).toEqual([])
        yield* TestClock.adjust(Duration.millis(2 * CHILD_WAIT_CHECK_MS))
        const result = yield* Fiber.join(fiber)
        expect(Exit.isFailure(result)).toBe(true)
        expect(events).toEqual(["cancel children"])
      }),
    ))

  test("reconnect attempts during one outage do not count toward the limit", () =>
    run(
      Effect.gen(function* () {
        const limitMs = 10 * 60_000
        const network = { waiting: true }
        const events: string[] = []
        const fiber = yield* withChildWaitLimit(Effect.never, {
          runID: "side-b",
          limitMs,
          paused: Effect.sync(() => network.waiting),
          cancel: Effect.sync(() => {
            events.push("cancel children")
          }),
        }).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        // Two hours offline: each reconnect attempt shows busy for 20 seconds, then Waiting for network
        // for 10 seconds until the next one, so most checks land on an attempt.
        for (let cycle = 0; cycle < 240; cycle++) {
          network.waiting = false
          yield* TestClock.adjust("20 seconds")
          network.waiting = true
          yield* TestClock.adjust("10 seconds")
        }
        expect(events).toEqual([])
        network.waiting = false
        yield* TestClock.adjust(Duration.millis(CHILD_WAIT_PAUSE_HOLD_MS + limitMs + 2 * CHILD_WAIT_CHECK_MS))
        expect(Exit.isFailure(yield* Fiber.join(fiber))).toBe(true)
        expect(events).toEqual(["cancel children"])
      }),
    ))

  test("Stop ends the wait immediately and its old timer cannot cancel the side later", () =>
    run(
      Effect.gen(function* () {
        const side = yield* waitingSide
        yield* TestClock.adjust("1 millis")
        yield* Deferred.succeed(side.ended, Exit.succeed("stopped"))
        // No clock advance: Stop must not wait for the remaining limit.
        expect(yield* Fiber.join(side.fiber)).toEqual(Exit.succeed("stopped"))
        yield* TestClock.adjust("1 hour")
        expect(side.events).toEqual(["wait ended"])
        expect(side.logs).toEqual([])
      }),
    ))

  test("a child that finishes normally clears the timer", () =>
    run(
      Effect.gen(function* () {
        const side = yield* waitingSide
        yield* TestClock.adjust("49 millis")
        yield* Deferred.succeed(side.ended, Exit.succeed("parent answered the child"))
        expect(yield* Fiber.join(side.fiber)).toEqual(Exit.succeed("parent answered the child"))
        yield* TestClock.adjust("1 hour")
        expect(side.events).toEqual(["wait ended"])
        expect(side.logs).toEqual([])
      }),
    ))

  test("progress from an active child resets the wait limit", () =>
    run(
      Effect.gen(function* () {
        const ended = yield* Deferred.make<Exit.Exit<string, Error>>()
        let progress = 0
        const fiber = yield* withChildWaitLimit(Deferred.await(ended), {
          runID: "side-a",
          limitMs: 50,
          cancel: Effect.void,
          progress: Effect.sync(() => progress),
        }).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* TestClock.adjust("40 millis")
        progress = 1
        yield* TestClock.adjust("20 millis")
        expect(fiber.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("30 millis")
        expect(fiber.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(ended, Exit.succeed("done"))
        expect(yield* Fiber.join(fiber)).toEqual(Exit.succeed("done"))
      }),
    ))

  test("a side that fails or is interrupted leaves no timeout action behind", () =>
    run(
      Effect.gen(function* () {
        const failed = yield* waitingSide
        const failure = Exit.fail(new Error("parent failed"))
        yield* Deferred.succeed(failed.ended, failure)
        expect(yield* Fiber.join(failed.fiber)).toEqual(failure)
        const interrupted = yield* waitingSide
        yield* Fiber.interrupt(interrupted.fiber)
        yield* TestClock.adjust("1 hour")
        for (const side of [failed, interrupted]) {
          expect(side.events).toEqual(["wait ended"])
          expect(side.logs).toEqual([])
        }
      }),
    ))
})
