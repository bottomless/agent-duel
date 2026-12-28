import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { GlobalBus } from "@/bus/global"
import { Recorder } from "@/arena/events"
import { connectLocalStore } from "@/arena/local-store"
import type { Store } from "@/arena/mongo"
import type { RunDocument } from "@/arena/records"
import { pauseSpans, workedMs } from "@/arena/user-wait"

// The run's request starts at 10:00; `at(minutes)` is a moment after that.
const startedAt = new Date("2026-09-03T10:00:00.000Z")
const at = (minutes: number) => new Date(startedAt.getTime() + minutes * 60_000)
const minutes = (count: number) => count * 60_000

const SESSION = "session-a"

type TimedRun = Pick<RunDocument, "_id" | "turnID" | "runState" | "durationMs" | "startedAt" | "completedAt">

/** A pending run whose events a recorder keeps, on a clock the test sets. */
async function recordedRun(directory: string) {
  const store = await connectLocalStore({ directory })
  await store.db.collection<TimedRun>("runs").insertOne({
    _id: "run",
    turnID: "turn",
    runState: "pending",
    durationMs: null,
    startedAt,
  })
  const clock = { now: startedAt }
  const recorder = new Recorder(store, () => clock.now)
  await recorder.register({
    turnID: "turn",
    runID: "run",
    rootSessionID: SESSION,
    directory,
    assignment: { runID: "run", rootSessionID: SESSION, scopeID: "turn", assignmentID: "assignment", telemetry: true },
  })
  return {
    store,
    /** Delivers an event from the run's session at `minute`, as the engine's event bridge does. */
    async event(minute: number, type: string, properties: Record<string, unknown>) {
      clock.now = at(minute)
      GlobalBus.emit("event", { directory, payload: { type, properties: { ...properties, sessionID: SESSION } } })
      await recorder.flush("turn")
    },
    async waits() {
      return (await store.run("run"))?.userWaits
    },
    async close() {
      recorder.unregister("run")
      recorder.close()
      await store.close()
    },
  }
}

function question(id: string) {
  return { form: { id, sessionID: SESSION, title: "Questions", fields: [] } }
}

async function withDirectory(work: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "arena-user-wait-"))
  try {
    await work(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function complete(store: Store, minute: number) {
  await store.db
    .collection<TimedRun>("runs")
    .updateOne({ _id: "run" }, { $set: { runState: "complete", completedAt: at(minute) } })
}

describe("a run's time waiting for the user", () => {
  // Issue #295: the side works 3 minutes, asks at 10:03, the user answers at 12:22, and it works 3
  // more minutes. A follow-up a minute later keeps 6 minutes, not 2h 25m.
  test("a follow-up keeps only the time worked, not the 2h 19m spent waiting for an answer", async () => {
    await withDirectory(async (directory) => {
      const run = await recordedRun(directory)
      await run.event(3, "form.created", question("frm_1"))
      await run.event(142, "form.replied", { id: "frm_1", answer: { db: "Postgres" } })
      await complete(run.store, 145)

      const followUp = await run.store.resetRunForReply("run", at(146))

      expect(followUp.priorDurationMs).toBe(minutes(6))
      await run.close()
    })
  })

  test("counts overlapping requests once, and ends each at its answer, rejection or withdrawal", async () => {
    await withDirectory(async (directory) => {
      const run = await recordedRun(directory)
      // A permission and a question open together; the permission is rejected, then the question.
      await run.event(3, "permission.asked", { id: "per_1", action: "bash", resources: [] })
      await run.event(5, "form.created", question("frm_1"))
      await run.event(10, "permission.replied", { requestID: "per_1", reply: "reject" })
      await run.event(12, "form.cancelled", { id: "frm_1" })
      // A permission granted once.
      await run.event(20, "permission.asked", { id: "per_2", action: "bash", resources: [] })
      await run.event(25, "permission.replied", { requestID: "per_2", reply: "once" })
      // A question still open holds the clock.
      await run.event(30, "form.created", question("frm_2"))
      expect(pauseSpans({ userWaits: await run.waits() })).toEqual([
        { start: at(3).getTime(), end: at(12).getTime() },
        { start: at(20).getTime(), end: at(25).getTime() },
        { start: at(30).getTime(), end: null },
      ])
      expect(workedMs({ userWaits: await run.waits() }, startedAt, at(35))).toBe(minutes(35 - 9 - 5 - 5))

      // Send now withdraws it at 10:40. Core's later cancellation does not move that end, and an end
      // for a request the run never recorded adds nothing.
      await run.store.endUserWaits("run", at(40))
      await run.event(41, "form.cancelled", { id: "frm_2" })
      await run.event(42, "permission.replied", { requestID: "per_9", reply: "once" })

      expect(await run.waits()).toEqual({
        per_1: { askedAt: at(3), endedAt: at(10) },
        frm_1: { askedAt: at(5), endedAt: at(12) },
        per_2: { askedAt: at(20), endedAt: at(25) },
        frm_2: { askedAt: at(30), endedAt: at(40) },
      })
      await complete(run.store, 50)
      const followUp = await run.store.resetRunForReply("run", at(60))
      expect(followUp.priorDurationMs).toBe(minutes(50 - 9 - 5 - 10))
      await run.close()
    })
  })

  test("a request still open when the run ends was waited on until then, and not after", async () => {
    await withDirectory(async (directory) => {
      const run = await recordedRun(directory)
      // The run ends while a permission waits, which Core withdraws without an event, as at Stop.
      await run.event(3, "permission.asked", { id: "per_1", action: "bash", resources: [] })
      await complete(run.store, 10)

      const retry = await run.store.resetRunForReply("run", at(20))

      expect(retry.priorDurationMs).toBe(minutes(3))
      expect(retry.userWaits).toEqual({ per_1: { askedAt: at(3), endedAt: at(10) } })
      expect(pauseSpans(retry).at(-1)?.end).toBe(at(10).getTime())
      await run.close()
    })
  })
})
