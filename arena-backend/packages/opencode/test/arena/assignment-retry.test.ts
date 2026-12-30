import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, expect, test } from "bun:test"
import { createArenaService } from "@agent-duel/arena-service"
import { defaultPool } from "@agent-duel/arena-service/default-pool"
import {
  checkBattleReply,
  createBattleAssignments,
  createSingleAssignment,
  invalidateBattleDecision,
  resolveAssignments,
} from "@/arena/assignment-client"
import { hashArenaControlToken, setArenaCredentials } from "@/arena/credentials"
import { connectLocalStore } from "@/arena/local-store"

const originalFetch = globalThis.fetch

afterEach(() => {
  setArenaCredentials(undefined)
  globalThis.fetch = originalFetch
})

type Answer = (request: Request) => Response | Promise<Response>

/** A hosted engine whose assignment route gives these answers in order. Returns the bodies it was sent. */
function hosted(...answers: Answer[]) {
  setArenaCredentials({
    mode: "hosted",
    token: "runtime-token",
    controlPlaneUrl: "https://control.test",
    researchAccountID: "account",
    researchPartition: "partition",
    researchDestination: "https://control.test",
    controlTokenHash: hashArenaControlToken("local-control-token"),
  })
  const sent: string[] = []
  const execute = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const request = new Request(input, init)
    expect(request.url).toBe("https://control.test/api/arena/assignments")
    sent.push(await request.clone().text())
    const answer = answers.shift()
    if (!answer) throw new Error("Unexpected assignment request")
    return answer(request)
  }
  globalThis.fetch = Object.assign(execute, { preconnect: originalFetch.preconnect.bind(originalFetch) })
  return sent
}

const message = "Agent Duel could not complete this request. Try again. [arena_control_plane_failed]"
const refuse = (status: number) => () => Response.json({ error: message }, { status })
const drop = () => {
  throw Object.assign(new Error("The socket connection was closed unexpectedly"), { code: "ECONNRESET" })
}
const pair = () => Response.json({ assignments: [{ assignmentID: "a" }, { assignmentID: "b" }], decided: false })
const failure = (work: Promise<unknown>) => work.then(() => undefined, (cause: unknown) => cause)

test.each([
  ["a 400", refuse(400)],
  ["a 500", refuse(500)],
  ["a 502", refuse(502)],
  ["a dropped connection", drop],
  ["an answer cut off half way", () => new Response('{"assignments":[{"assi')],
])("sends a draw and a reply check again after %s", async (_name, fail) => {
  const draws = hosted(fail, pair)
  expect(await createBattleAssignments("turn")).toMatchObject({ a: { assignmentID: "a" }, b: { assignmentID: "b" } })
  expect(draws).toHaveLength(2)
  expect(draws[1]).toBe(draws[0]!)

  const singles = hosted(fail, () => Response.json({ assignments: [{ assignmentID: "one" }] }))
  expect(await createSingleAssignment("message")).toEqual({ assignmentID: "one" })
  expect(singles).toHaveLength(2)
  expect(singles[1]).toBe(singles[0]!)

  const checks = hosted(fail, () => Response.json({ assignments: [] }))
  expect(await checkBattleReply("turn", "both")).toBeUndefined()
  expect(checks).toHaveLength(2)
  expect(checks[1]).toBe(checks[0]!)
})

test("a draw whose answer was lost is the same draw the second time", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "arena-assignment-retry-"))
  const store = await connectLocalStore({ directory })
  try {
    const service = createArenaService({
      resolveCaller: async () => ({ id: "account" }),
      db: async () => store.db,
      pool: defaultPool,
      openRouterApiKey: "sk-test",
      validateModels: async () => undefined,
    })
    const saved: unknown[] = []
    const sent = hosted(
      async (request) => {
        saved.push(await (await service.assignments(request)).json())
        return drop()
      },
      (request) => service.assignments(request),
    )
    const { a, b } = await createBattleAssignments("turn")
    expect(sent).toHaveLength(2)
    expect(saved).toEqual([{ assignments: [a, b], decided: false }])
    expect(await store.db.collection("arenaAssignmentSets").find({}).toArray()).toHaveLength(1)
  } finally {
    await store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("a reply check that fails once still reports the spending limit", async () => {
  const sent = hosted(refuse(400), () => Response.json({ code: "battle_spend_limit" }, { status: 403 }))
  expect(await checkBattleReply("turn", "both")).toBe("battle_spend_limit")
  expect(sent).toHaveLength(2)
})

test("gives up after the second failure and keeps its error", async () => {
  const sent = hosted(drop, refuse(400))
  expect(await failure(createBattleAssignments("turn"))).toEqual(new Error(message))
  expect(sent).toHaveLength(2)
})

test("does not repeat a refusal that a second request cannot change", async () => {
  for (const status of [401, 402, 403, 404, 409]) {
    const sent = hosted(refuse(status))
    expect(await failure(createBattleAssignments("turn"))).toEqual(new Error(message))
    expect(sent).toHaveLength(1)
  }
  const limited = hosted(() => Response.json({ code: "battle_spend_limit" }, { status: 403 }))
  expect(await checkBattleReply("turn", "one")).toBe("battle_spend_limit")
  expect(limited).toHaveLength(1)
})

test("never repeats a vote, a discard or an invalidation", async () => {
  for (const fail of [refuse(400), refuse(500), drop]) {
    for (const send of [
      () => resolveAssignments("battle", "turn", "select:a", { token: "vote-token" }),
      () => resolveAssignments("battle", "turn", "discard"),
      () => resolveAssignments("single", "message", "rate:up", { token: null }),
      () => invalidateBattleDecision("turn", ["a", "b"], 0),
    ]) {
      const sent = hosted(fail)
      expect(await failure(send())).toBeInstanceOf(Error)
      expect(sent).toHaveLength(1)
    }
  }
})

test.each([
  [4_000, 2],
  [5_001, 1],
])("after a first attempt that took %d ms, sends %d in all", async (elapsed, attempts) => {
  const realNow = performance.now.bind(performance)
  let skipped = 0
  performance.now = () => realNow() + skipped
  try {
    const sent = hosted(() => {
      skipped = elapsed
      return refuse(502)()
    }, refuse(502))
    expect(await failure(createBattleAssignments("turn"))).toEqual(new Error(message))
    expect(sent).toHaveLength(attempts)
  } finally {
    performance.now = realNow
  }
})
