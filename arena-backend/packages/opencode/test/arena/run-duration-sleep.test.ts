import { $ } from "bun"
import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { connectLocalStore } from "@/arena/local-store"
import type { RunDocument } from "@/arena/records"
import { SleepWatch } from "@/arena/sleep-watch"
import { pauseSpans, workedMs } from "@/arena/user-wait"

const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

// The run's request starts at 22:00; `at(ms)` is a moment after that.
const startedAt = new Date("2026-09-03T22:00:00.000Z")
const at = (ms: number) => new Date(startedAt.getTime() + ms)

type TimedRun = Pick<RunDocument, "_id" | "turnID" | "runState" | "durationMs" | "startedAt" | "completedAt">

describe("a run's time while the machine sleeps", () => {
  let directory: string | undefined

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
    directory = undefined
  })

  /** An engine that watches for sleeps, on a clock the test moves. */
  async function watchingEngine() {
    const home = (directory ??= await mkdtemp(path.join(os.tmpdir(), "arena-sleep-")))
    let store = await connectLocalStore({ directory: home })
    const clock = { now: startedAt.getTime(), processor: 0 }
    const watchClock = () =>
      new SleepWatch(
        (sleep) => store.recordSleep(sleep),
        () => clock.now,
        () => clock.processor,
      )
    let watch = watchClock()
    return {
      async start() {
        await store.db.collection<TimedRun>("runs").insertOne({
          _id: "run",
          turnID: "turn",
          runState: "pending",
          durationMs: null,
          startedAt: new Date(clock.now),
        })
      },
      /** The engine runs until `ms`, reading the clock every second. */
      async awakeUntil(ms: number) {
        while (clock.now < at(ms).getTime()) {
          clock.now += SECOND
          await watch.check()
        }
      },
      /** The machine sleeps until `ms`; the engine first reads the clock again after that. */
      async sleepUntil(ms: number) {
        clock.now = at(ms).getTime()
        await watch.check()
      },
      /** One long step keeps the engine from reading the clock until `ms`. */
      async blockedUntil(ms: number) {
        clock.processor += at(ms).getTime() - clock.now
        clock.now = at(ms).getTime()
        await watch.check()
      },
      async restartEngine() {
        watch.close()
        await store.close()
        store = await connectLocalStore({ directory: home })
        watch = watchClock()
      },
      async complete() {
        await store.db
          .collection<TimedRun>("runs")
          .updateOne({ _id: "run" }, { $set: { runState: "complete", completedAt: new Date(clock.now) } })
      },
      /** What the settled duration of a run that ends now would be. */
      async worked() {
        const run = (await this.run())!
        return workedMs(run, run.startedAt!, new Date(clock.now))
      },
      run: () => store.run("run"),
      ask: (ms: number) => store.recordUserWaitAsked("run", "per_1", at(ms)),
      answer: (ms: number) => store.recordUserWaitEnded("run", "per_1", at(ms)),
      reply: () => store.resetRunForReply("run", new Date(clock.now)),
      async close() {
        watch.close()
        await store.close()
      },
    }
  }

  /** The same engine with a run that starts at once. */
  async function watchedRun() {
    const engine = await watchingEngine()
    await engine.start()
    return engine
  }

  // Issue #224: 10 minutes of work around a 6 hour sleep read 6h 10m once the run ended.
  test("leaves out a sleep in the middle of the run", async () => {
    const engine = await watchedRun()
    await engine.awakeUntil(4 * MINUTE)
    await engine.sleepUntil(4 * MINUTE + 6 * HOUR)
    await engine.awakeUntil(10 * MINUTE + 6 * HOUR)
    expect(await engine.worked()).toBe(10 * MINUTE)
    await engine.close()
  })

  test("leaves out every sleep of the run, and counts all of a run without one", async () => {
    const engine = await watchedRun()
    await engine.awakeUntil(5 * MINUTE)
    expect((await engine.run())?.sleeps).toBeUndefined()
    expect(await engine.worked()).toBe(5 * MINUTE)
    await engine.sleepUntil(1 * HOUR)
    await engine.awakeUntil(1 * HOUR + 5 * MINUTE)
    await engine.sleepUntil(3 * HOUR)
    await engine.awakeUntil(3 * HOUR + 5 * MINUTE)
    expect(await engine.worked()).toBe(15 * MINUTE)
    await engine.close()
  })

  test("counts an engine too busy to read its clock for a few seconds as working", async () => {
    const engine = await watchedRun()
    await engine.awakeUntil(MINUTE)
    await engine.sleepUntil(MINUTE + 9 * SECOND)
    expect((await engine.run())?.sleeps).toBeUndefined()
    await engine.close()
  })

  test("counts a long step that blocks the engine as working, and a sleep after it as a sleep", async () => {
    const engine = await watchedRun()
    await engine.awakeUntil(MINUTE)
    await engine.blockedUntil(MINUTE + 30 * SECOND)
    expect(await engine.worked()).toBe(MINUTE + 30 * SECOND)
    await engine.sleepUntil(2 * HOUR)
    expect(await engine.worked()).toBe(MINUTE + 30 * SECOND)
    await engine.close()
  })

  // The lid stays closed all night: macOS sleeps 8 minutes at a time and wakes 45 seconds in between.
  test("counts a night of short wakes as one sleep", async () => {
    const engine = await watchedRun()
    await engine.awakeUntil(10 * MINUTE)
    let end = 10 * MINUTE
    for (let nap = 0; nap < 5; nap++) {
      await engine.sleepUntil((end += 8 * MINUTE))
      if (nap < 4) await engine.awakeUntil((end += 45 * SECOND))
    }
    expect(pauseSpans((await engine.run())!)).toEqual([
      { start: at(10 * MINUTE).getTime(), end: at(end).getTime() },
    ])
    await engine.awakeUntil(end + 2 * MINUTE)
    expect(await engine.worked()).toBe(12 * MINUTE)
    await engine.close()
  })

  // Opening the lid for half a minute to start a battle is not a wake inside the sleep before it.
  test("counts a run started in a short wake from its start", async () => {
    const engine = await watchingEngine()
    await engine.sleepUntil(1 * HOUR)
    await engine.awakeUntil(1 * HOUR + 10 * SECOND)
    await engine.start()
    await engine.awakeUntil(1 * HOUR + 30 * SECOND)
    await engine.sleepUntil(3 * HOUR)
    await engine.awakeUntil(3 * HOUR + 5 * MINUTE)
    expect(await engine.worked()).toBe(5 * MINUTE + 20 * SECOND)
    await engine.close()
  })

  test("counts a sleep and a wait for the user that overlap once", async () => {
    const engine = await watchedRun()
    // Asked at 22:05, the lid closed from 22:10 to 04:10, answered at 04:15.
    await engine.awakeUntil(5 * MINUTE)
    await engine.ask(5 * MINUTE)
    await engine.awakeUntil(10 * MINUTE)
    await engine.sleepUntil(10 * MINUTE + 6 * HOUR)
    expect(pauseSpans((await engine.run())!)).toEqual([{ start: at(5 * MINUTE).getTime(), end: null }])
    await engine.awakeUntil(15 * MINUTE + 6 * HOUR)
    await engine.answer(15 * MINUTE + 6 * HOUR)
    await engine.awakeUntil(20 * MINUTE + 6 * HOUR)
    expect(await engine.worked()).toBe(10 * MINUTE)
    await engine.close()
  })

  test("a follow-up keeps only the time worked before it, after an engine restart too", async () => {
    const engine = await watchedRun()
    await engine.awakeUntil(4 * MINUTE)
    await engine.sleepUntil(4 * MINUTE + 6 * HOUR)
    await engine.restartEngine()
    await engine.awakeUntil(10 * MINUTE + 6 * HOUR)
    await engine.complete()
    // The machine sleeps again before the follow-up. The run has ended, so this one is not its.
    await engine.sleepUntil(10 * MINUTE + 14 * HOUR)
    const followUp = await engine.reply()
    expect(Object.keys(followUp.sleeps ?? {})).toHaveLength(1)
    expect(followUp.priorDurationMs).toBe(10 * MINUTE)
    await engine.close()
  })
})

describe("a battle the machine sleeps through", () => {
  let originalFetch: typeof globalThis.fetch | undefined
  let home: string | undefined
  const previousArena = process.env.OPENCODE_ARENA
  const previousHome = process.env.PASEO_HOME

  afterEach(async () => {
    setSystemTime()
    if (originalFetch) globalThis.fetch = originalFetch
    originalFetch = undefined
    const [{ ArenaRuntime }, credentials] = await Promise.all([
      import("@/arena/runtime"),
      import("@/arena/credentials"),
    ])
    await ArenaRuntime.closeStore()
    credentials.setArenaCredentials(undefined)
    if (previousArena === undefined) delete process.env.OPENCODE_ARENA
    else process.env.OPENCODE_ARENA = previousArena
    if (previousHome === undefined) delete process.env.PASEO_HOME
    else process.env.PASEO_HOME = previousHome
    if (home) await rm(home, { recursive: true, force: true })
    home = undefined
  })

  /** A battle whose contestants answer once `release` is called. */
  async function battle() {
    const [{ Server }, credentials] = await Promise.all([import("@/server/server"), import("@/arena/credentials")])
    home = await mkdtemp(path.join(os.tmpdir(), "agent-duel-sleep-home-"))
    const directory = await mkdtemp(path.join(home, "workspace-"))
    await $`git init`.cwd(directory).quiet()
    await $`git config user.email test@example.com`.cwd(directory).quiet()
    await $`git config user.name test`.cwd(directory).quiet()
    await writeFile(path.join(directory, "opencode.json"), "{}\n")
    await $`git add opencode.json`.cwd(directory).quiet()
    await $`git commit -m initial`.cwd(directory).quiet()

    let asked = 0
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const answer = (content: string) =>
      new Response(
        `data: ${JSON.stringify({ id: "r", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n`,
        { headers: { "content-type": "text/event-stream" } },
      )
    originalFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
      if (url.origin !== "https://control.test") return originalFetch!(input, init)
      const request = new Request(input, init)
      if (url.pathname === "/api/research") {
        const batch = (await request.json()) as { records: unknown[] }
        return Response.json({ received: batch.records.length, stored: batch.records.length })
      }
      if (url.pathname === "/api/arena/assignments")
        return Response.json({ assignments: [{ assignmentID: "a-1" }, { assignmentID: "b-1" }], decided: false })
      if (url.pathname === "/api/arena/comparison")
        return Response.json({ provider: "test", choices: [{ message: { content: "comparison" } }] })
      if (url.pathname !== "/api/openrouter/api/v1/chat/completions") return originalFetch!(input, init)
      const body = (await request.json()) as { tools?: readonly unknown[] }
      if (!body.tools?.length) return answer("Battle title")
      asked += 1
      await released
      return answer("done")
    }) as typeof globalThis.fetch

    const controlToken = "sleep-token"
    credentials.setArenaCredentials({
      mode: "hosted",
      token: "test-token",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: credentials.hashArenaControlToken(controlToken),
      researchAccountID: "test-account",
      researchPartition: "test-partition",
    })
    process.env.PASEO_HOME = home
    process.env.OPENCODE_ARENA = "1"
    const app = Server.Default().app
    const call = async (route: string, body?: object) => {
      const response = await app.request(route, {
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        headers: {
          "content-type": "application/json",
          "x-paseo-control-token": controlToken,
          "x-opencode-directory": directory,
        },
      })
      if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`)
      return response.json()
    }
    const source = (await call("/api/session", { location: { directory }, model: { providerID: "arena", id: "medium" } }))
      .data as { id: string }
    const { chat } = (await call(`/arena/sessions/${source.id}`)) as { chat: { id: string } }
    await call(`/arena/chats/${chat.id}/turns`, { prompt: "Answer once the machine is awake again." })

    type Snapshot = {
      turn?: { state: string }
      runs?: readonly {
        runState: string
        durationMs: number | null
        userWaits?: readonly { startedAt: string; endedAt?: string }[]
      }[]
    }
    /** Waits on the monotonic clock, since the tests move the other one. */
    const until = async (done: (current: Snapshot) => boolean, what: string) => {
      const started = performance.now()
      while (true) {
        const current = (await call(`/arena/sessions/${source.id}`)) as Snapshot
        if (done(current)) return current
        if (performance.now() - started > 20_000) throw new Error(`Timed out waiting for ${what}`)
        await Bun.sleep(50)
      }
    }
    return { release: () => release(), asked: () => asked, until }
  }

  test("both sides settle on the time they worked, not the 6 hours the machine slept", async () => {
    const { asked, release, until } = await battle()
    await until(() => asked() === 2, "both sides to ask their model")

    setSystemTime(new Date(Date.now() + 6 * HOUR))
    release()
    const settled = await until((current) => current.turn?.state === "awaiting_vote", "the vote")

    expect(settled.runs?.map((run) => run.runState)).toEqual(["complete", "complete"])
    for (const run of settled.runs ?? []) {
      expect(run.durationMs).toBeLessThan(MINUTE)
      // The app's clock leaves out the same stretch.
      const [sleep, ...others] = run.userWaits ?? []
      expect(others).toEqual([])
      expect(Date.parse(sleep!.endedAt!) - Date.parse(sleep!.startedAt)).toBeGreaterThanOrEqual(6 * HOUR)
    }
  }, 60_000)
})
