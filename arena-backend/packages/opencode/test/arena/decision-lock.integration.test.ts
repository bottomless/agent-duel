import { REDACTED_THINKING, thinkingEvent } from "@agent-duel/arena-service/reasoning"
import { $ } from "bun"
import { afterEach, expect, test } from "bun:test"
import { resolveAssignments } from "@/arena/assignment-client"
import { arenaCredentials, setArenaCredentials } from "@/arena/credentials"
import { connectLocalStore } from "@/arena/local-store"
import { registry, setStoreForTest } from "@/arena/runtime"
import { tmpdir } from "../fixture/fixture"
import { arenaRequest, installOpenRouterStub, json, type PublicSnapshot, signInAs, waitForTurn } from "./harness"

afterEach(() => {
  delete process.env.OPENCODE_ARENA
  setStoreForTest(undefined)
  registry.assignments.clear()
})

async function battle(options: Parameters<typeof installOpenRouterStub>[0] = {}) {
  const directory = await tmpdir({ git: true, config: { formatter: false, lsp: false, watcher: { ignore: [".git"] } } })
  await $`git add opencode.json && git commit -qm fixture`.cwd(directory.path).quiet()
  const database = await tmpdir()
  let store = await connectLocalStore({ directory: database.path })
  process.env.OPENCODE_ARENA = "1"
  setStoreForTest(store)
  // Simulate distinct edits after the initial snapshot has been verified and before either
  // side can finalize. The model stub only needs to control when each answer ends.
  const update = store.updateRun.bind(store)
  store.updateRun = async (id, patch) => {
    if (patch.environmentReadyAt) {
      const run = await store.run(id)
      if (!run) throw new Error("Missing contestant")
      await Bun.write(`${run.worktree}/arena-result.txt`, run.side)
    }
    return update(id, patch)
  }
  const router = installOpenRouterStub({ emptyOrdinals: [1, 2], ...options })
  const headers = { "content-type": "application/json", "x-opencode-directory": directory.path }
  const post = (path: string, body?: unknown) =>
    arenaRequest(path, { method: "POST", headers, body: JSON.stringify(body) })
  const dispose = async () => {
    router.restore()
    await store.close()
    await database[Symbol.asyncDispose]()
    await directory[Symbol.asyncDispose]()
  }
  try {
    const created = await post("/api/session", {
      location: { directory: directory.path },
      model: { providerID: "arena", id: "medium" },
    })
    const { data } = await json<{ data: { id: string } }>(created)
    const session = `/arena/sessions/${data.id}`
    const attached = await json<PublicSnapshot>(await arenaRequest(session, { headers }))
    const admitted = await json<PublicSnapshot>(
      await post(`/arena/chats/${attached.chat.id}/turns`, { prompt: "Write the result." }),
    )
    const id = admitted.turn?.id
    if (!id) throw new Error("Battle was not admitted")
    const send = (action: string, body?: unknown, signal?: AbortSignal) =>
      arenaRequest(`/arena/turns/${id}/${action}`, { method: "POST", headers, body: JSON.stringify(body), signal })
    const firstSide = async () => {
      const turn = await waitForTurn(store, id, "running", (current) => current.selectableSides?.length === 1)
      const side = turn.selectableSides?.[0]
      if (!side) throw new Error("Missing early choice")
      return side
    }
    return {
      get store() {
        return store
      },
      async snapshot() {
        return json<PublicSnapshot>(await arenaRequest(`/arena/turns/${id}`, { headers }))
      },
      async reopen() {
        await store.close()
        store = await connectLocalStore({ directory: database.path })
        setStoreForTest(store)
        return this.snapshot()
      },
      id,
      send,
      root: directory.path,
      firstSide,
      resolvedTokens: router.resolvedTokens,
      archive: () => post(`${session}/archive`),
      async [Symbol.asyncDispose]() {
        try {
          const chat = await store.chat(attached.chat.id)
          if (chat && chat.status !== "archived") await post(`/arena/sessions/${chat.canonicalSessionID}/archive`)
        } finally {
          await dispose()
        }
      },
    }
  } catch (error) {
    await dispose()
    throw error
  }
}

test("an early pick becomes a regular vote when the other side finishes during reveal", async () => {
  const finish = Promise.withResolvers<void>()
  await using b = await battle({
    async contestantRequest(ordinal) {
      if (ordinal === 2) await finish.promise
      return undefined
    },
    async afterResolve() {
      finish.resolve()
      await waitForTurn(b.store, b.id, "awaiting_vote")
    },
  })
  const side = await b.firstSide()
  const result = await json<PublicSnapshot>(await b.send("vote", { vote: side, context: { revision: 0, early: true } }))
  expect(result.turn?.appliedSide).toBe(side)
  const turn = await waitForTurn(b.store, b.id, "complete")
  expect(turn.resolution).toEqual({ kind: "vote", vote: side, appliedSide: side })
  expect(await Bun.file(`${b.root}/arena-result.txt`).text()).toBe(side)
}, 45_000)

function unavailable() {
  return Response.json({ error: { message: "Provider rejected the request", code: 400 } }, { status: 400 })
}

// Give the competing request a chance to finish during the stub's network round trip.
// With the lock it cannot answer until we let the first request proceed.
async function overlap(request: Promise<Response>) {
  await Promise.race([request, Bun.sleep(500)])
}

for (const action of ["reply", "retry", "stop"] as const) {
  test(`a pick excludes a concurrent ${action} until the choice is recorded`, async () => {
    let competing: Promise<Response> | undefined
    const slow = Promise.withResolvers<void>()
    await using b = await battle({
      async contestantRequest(ordinal) {
        if (action === "retry" && ordinal === 1 && !competing) return unavailable()
        if (action === "stop" && ordinal === 2) await slow.promise
        return undefined
      },
      async afterResolve() {
        competing = b.send(action, action === "reply" ? { prompt: "Try again", target: "a" } : undefined)
        await overlap(competing)
      },
    })
    const side =
      action === "stop" ? await b.firstSide() : (await waitForTurn(b.store, b.id, "awaiting_vote")).selectableSides?.[0]
    if (!side) throw new Error("Expected a selectable contestant")
    if (action === "retry") expect((await b.store.runsForTurn(b.id)).map((run) => run.runState)).toContain("error")
    const voted = await b.send("vote", { vote: side, context: { revision: 0, early: action === "stop" } })
    slow.resolve()
    expect((await competing)?.status).toBe(400)
    expect((await json<PublicSnapshot>(voted)).turn?.appliedSide).toBe(side)
    const turn = await waitForTurn(b.store, b.id, "complete")
    expect(turn.appliedSide).toBe(side)
    expect((await b.store.runsForTurn(b.id)).map((run) => run.manualRetries ?? 0)).toEqual([0, 0])
  }, 45_000)
}

test("Stop waits for a claimed Retry to reset its run", async () => {
  let stopped: Promise<Response> | undefined
  const slow = Promise.withResolvers<void>()
  await using b = await battle({
    async contestantRequest(ordinal, signal) {
      if (ordinal === 1 && !stopped) return unavailable()
      signal?.addEventListener("abort", () => slow.resolve(), { once: true })
      await slow.promise
      return undefined
    },
  })
  await waitForTurn(b.store, b.id, "running", (turn) => turn.finalizedSides?.length === 1)
  let stateBeforeReset: string | undefined
  const reset = b.store.resetRunForReply.bind(b.store)
  b.store.resetRunForReply = async (id) => {
    stopped = b.send("stop")
    await overlap(stopped)
    stateBeforeReset = (await b.store.turn(b.id))?.state
    return reset(id)
  }
  const retry = await b.send("retry")
  expect(retry.status).toBe(200)
  expect((await stopped)?.status).toBe(200)
  await waitForTurn(b.store, b.id, "awaiting_stop_resolution")
  slow.resolve()
  expect(stateBeforeReset).toBe("running")
  expect((await b.store.runsForTurn(b.id)).map((run) => run.runState)).toEqual(["stopped", "stopped"])
}, 45_000)

test("archive finishes a vote committed before the engine stopped", async () => {
  await using b = await battle()
  await waitForTurn(b.store, b.id, "awaiting_vote")
  await resolveAssignments("battle", b.id, "select:b")
  const archived = await json<PublicSnapshot>(await b.archive())
  expect(archived.chat.status).toBe("archived")
  expect(await Bun.file(`${b.root}/arena-result.txt`).text()).toBe("b")
  expect((await b.store.turn(b.id))?.resolution).toEqual({ kind: "vote", vote: "b", appliedSide: "b" })
}, 45_000)

test("discard honors a stopped choice committed before the engine stopped", async () => {
  const slow = Promise.withResolvers<void>()
  await using b = await battle({
    async contestantRequest(ordinal, signal) {
      if (ordinal !== 2) return undefined
      signal?.addEventListener("abort", () => slow.resolve(), { once: true })
      await slow.promise
      return undefined
    },
  })
  const side = await b.firstSide()
  expect((await b.send("stop")).status).toBe(200)
  await waitForTurn(b.store, b.id, "awaiting_stop_resolution")
  await resolveAssignments("battle", b.id, `select:${side}`)
  const result = await json<PublicSnapshot>(await b.send("stop-resolution", { resolution: "discard", revision: 0 }))
  expect(result.turn?.appliedSide).toBe(side)
  const turn = await waitForTurn(b.store, b.id, "complete")
  expect(turn.resolution).toEqual({ kind: "stopped", resolution: `apply_${side}`, appliedSide: side })
}, 45_000)

// A uniform stream opens with the thinking marker before the model answers.
test("a battle discarded while only the thinking marker showed names nobody", async () => {
  await using b = await battle({
    async contestantRequest(_ordinal, signal) {
      const open = new TextEncoder().encode(`data: ${JSON.stringify(thinkingEvent("contestant", true))}\n\n`)
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(open)
            signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true })
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  // Both panes show the marker before the battle is stopped.
  const showsMarker = (run: PublicSnapshot["runs"][number]) =>
    JSON.stringify(run.parts ?? run.messages ?? {}).includes(REDACTED_THINKING)
  const deadline = Date.now() + 15_000
  let shown = 0
  while (shown < 2 && Date.now() < deadline) {
    shown = (await b.snapshot()).runs.filter(showsMarker).length
    if (shown < 2) await Bun.sleep(50)
  }
  expect(shown).toBe(2)
  expect((await b.send("stop")).status).toBe(200)
  await waitForTurn(b.store, b.id, "awaiting_stop_resolution")
  const result = await json<PublicSnapshot>(await b.send("stop-resolution", { resolution: "discard", revision: 0 }))
  expect(result.turn?.state).toBe("discarded")
  expect(result.turn?.identities).toBeUndefined()
  const turn = await b.store.turn(b.id)
  expect(turn?.resolution).toEqual({ kind: "stopped", resolution: "discard", revealed: false })
  expect([turn?.placement.a.model, turn?.placement.b.model]).toEqual([undefined, undefined])
}, 45_000)

test("an undecided discard leaves the checkout unchanged", async () => {
  await using b = await battle()
  await waitForTurn(b.store, b.id, "awaiting_vote")
  const result = await json<PublicSnapshot>(await b.send("stop-resolution", { resolution: "discard", revision: 0 }))
  expect(result.turn?.state).toBe("discarded")
  expect(await Bun.file(`${b.root}/arena-result.txt`).exists()).toBe(false)
}, 45_000)

test("a vote queued behind Retry cannot turn into an unconfirmed early pick", async () => {
  let voted: Promise<Response> | undefined
  const slow = Promise.withResolvers<void>()
  await using b = await battle({
    async contestantRequest(ordinal) {
      if (ordinal !== 1) return undefined
      if (!voted) return unavailable()
      await slow.promise
      return undefined
    },
  })
  const turn = await waitForTurn(b.store, b.id, "awaiting_vote")
  const side = turn.selectableSides?.[0]
  if (!side) throw new Error("Missing finished side")
  const claim = b.store.claimReplyContinuation.bind(b.store)
  b.store.claimReplyContinuation = async (...args) => {
    voted = b.send("vote", { vote: side })
    await overlap(voted)
    return claim(...args)
  }
  const retried = await b.send("retry")
  const response = await voted
  slow.resolve()
  expect(retried.status).toBe(200)
  expect(response?.status).toBe(400)
  expect((await waitForTurn(b.store, b.id, "awaiting_vote")).resolution).toBeUndefined()
  const tied = await json<PublicSnapshot>(await b.send("vote", { vote: "tie", context: { revision: 1, early: false } }))
  expect(tied.turn?.vote).toBe("tie")
  expect((await waitForTurn(b.store, b.id, "complete")).appliedSide).toBe("a")
}, 45_000)

test("a vote finishes a previously committed discard without applying a side", async () => {
  await using b = await battle()
  await waitForTurn(b.store, b.id, "awaiting_vote")
  await resolveAssignments("battle", b.id, "discard")
  const result = await json<PublicSnapshot>(await b.send("vote", { vote: "a" }))
  expect(result.turn?.state).toBe("discarded")
  expect(await Bun.file(`${b.root}/arena-result.txt`).exists()).toBe(false)
}, 45_000)

test("Retry already reopened the turn when the previous screen's vote arrives", async () => {
  const slow = Promise.withResolvers<void>()
  let queued: Promise<Response> | undefined
  await using b = await battle({
    async contestantRequest(ordinal) {
      if (ordinal !== 1) return undefined
      if (!queued) return unavailable()
      await slow.promise
      return undefined
    },
  })
  const turn = await waitForTurn(b.store, b.id, "awaiting_vote")
  const side = turn.selectableSides?.[0]
  if (!side) throw new Error("Missing finished side")
  const reset = b.store.resetRunForReply.bind(b.store)
  b.store.resetRunForReply = async (id) => {
    queued = b.send("vote", { vote: side, context: { revision: 0, early: false } })
    await overlap(queued)
    return reset(id)
  }
  try {
    const resumed = await json<PublicSnapshot>(await b.send("retry"))
    expect((await queued)?.status).toBe(400)
    expect(resumed.turn?.decisionRevision).toBe(1)
    expect((await b.send("vote", { vote: side })).status).toBe(400)
    expect((await b.send("vote", { vote: side, context: { revision: 0, early: true } })).status).toBe(400)
    expect((await b.store.turn(b.id))?.resolution).toBeUndefined()
  } finally {
    slow.resolve()
  }
  await waitForTurn(b.store, b.id, "awaiting_vote")
  expect((await b.send("vote", { vote: side })).status).toBe(400)
  expect((await b.send("vote", { vote: side, context: { revision: 0, early: false } })).status).toBe(400)
  expect((await b.send("vote", { vote: side, context: { revision: 1, early: false } })).status).toBe(200)
  await waitForTurn(b.store, b.id, "complete")
}, 45_000)

for (const afterWrite of [false, true]) {
  test(`a lost local write ${afterWrite ? "acknowledgment" : "attempt"} finishes the original vote once`, async () => {
    let reveals = 0
    await using b = await battle({
      async afterResolve() {
        reveals++
      },
    })
    await waitForTurn(b.store, b.id, "awaiting_vote")
    const record = b.store.recordResolution.bind(b.store)
    let interrupted = false
    b.store.recordResolution = async (input) => {
      if (interrupted) return record(input)
      interrupted = true
      if (afterWrite) await record(input)
      throw new Error("Lost local write")
    }
    const result = await json<PublicSnapshot>(await b.send("vote", { vote: "a" }))
    expect(result.turn?.appliedSide).toBe("a")
    await waitForTurn(b.store, b.id, "complete")
    expect(reveals).toBe(1)
    expect(await Bun.file(`${b.root}/arena-result.txt`).text()).toBe("a")
  }, 45_000)
}

test("a persistent write error allows only recovery of the accepted choice", async () => {
  await using b = await battle()
  await waitForTurn(b.store, b.id, "awaiting_vote")
  const record = b.store.recordResolution.bind(b.store)
  b.store.recordResolution = async () => {
    throw new Error("Write unavailable")
  }
  const result = await json<PublicSnapshot>(await b.send("vote", { vote: "a" }))
  expect(result.turn?.canRetryResolution).toBe(true)
  expect(result.turn?.canVote).toBe(false)
  expect(result.turn?.canDiscardBattle).toBe(false)
  b.store.recordResolution = record
  expect((await b.send("vote", { vote: "b" })).status).toBe(400)
  expect((await b.send("stop-resolution", { resolution: "discard", revision: 0 })).status).toBe(400)
  expect((await b.send("reply", { prompt: "Try again", target: "a" })).status).toBe(400)
  expect(await Bun.file(`${b.root}/arena-result.txt`).exists()).toBe(false)
  expect((await b.send("retry-resolution", {})).status).toBe(200)
  const turn = await waitForTurn(b.store, b.id, "complete")
  expect(turn.appliedSide).toBe("a")
  expect(turn.pendingChoice).toBeUndefined()
}, 45_000)

test("a discard confirmed on an older revision cannot discard a successful retry", async () => {
  let retry = false
  await using b = await battle({
    async contestantRequest(ordinal) {
      return ordinal === 1 && !retry ? unavailable() : undefined
    },
  })
  const original = await waitForTurn(b.store, b.id, "awaiting_vote")
  expect(original.selectableSides).toHaveLength(1)
  const confirmation = { resolution: "discard", revision: original.decisionRevision ?? 0 }
  retry = true
  expect((await b.send("retry")).status).toBe(200)
  const current = await waitForTurn(b.store, b.id, "awaiting_vote")
  expect(current.selectableSides).toHaveLength(2)
  expect(current.decisionRevision).toBe(1)
  expect((await b.send("stop-resolution", confirmation)).status).toBe(400)
  expect((await b.store.turn(b.id))?.resolution).toBeUndefined()
  const vote = await json<PublicSnapshot>(await b.send("vote", { vote: "b", context: { revision: 1, early: false } }))
  expect(vote.turn?.appliedSide).toBe("b")
  await waitForTurn(b.store, b.id, "complete")
}, 45_000)

test("a lost reveal response recovers the accepted side before reopening the ballot", async () => {
  let replies = 0
  await using b = await battle({
    async afterResolve() {
      if (++replies === 1) throw new Error("Lost reveal response")
    },
  })
  await waitForTurn(b.store, b.id, "awaiting_vote")
  const vote = await json<PublicSnapshot>(await b.send("vote", { vote: "a", token: "test-token" }))
  expect(b.resolvedTokens).toEqual(["test-token", undefined])
  expect(vote.turn?.appliedSide).toBe("a")
  expect((await waitForTurn(b.store, b.id, "complete")).vote).toBe("a")
  expect(await Bun.file(`${b.root}/arena-result.txt`).text()).toBe("a")
}, 45_000)

for (const accepted of [false, true]) {
  test(`retry checks an offline vote that was ${accepted ? "accepted" : "never submitted"}`, async () => {
    let offline = false
    await using b = await battle({
      beforeAssignment(action) {
        if (offline && (!accepted || action !== "resolve")) throw new Error("Offline")
      },
      async afterResolve() {
        if (offline) throw new Error("Lost response")
      },
    })
    await waitForTurn(b.store, b.id, "awaiting_vote")
    offline = true
    try {
      const vote = await json<PublicSnapshot>(await b.send("vote", { vote: "a" }))
      expect(vote.turn?.canRetryResolution).toBe(true)
      expect((await b.send("vote", { vote: "b" })).status).toBe(400)
    } finally {
      offline = false
    }
    const retry = await json<PublicSnapshot>(await b.send("retry-resolution", {}))
    if (!accepted) {
      expect(retry.turn?.canVote).toBe(true)
      expect(b.resolvedTokens).toHaveLength(0)
      expect((await b.send("vote", { vote: "b" })).status).toBe(200)
    }
    const turn = await waitForTurn(b.store, b.id, "complete")
    expect(turn.appliedSide).toBe(accepted ? "a" : "b")
    expect(turn.pendingChoice).toBeUndefined()
  }, 45_000)
}

for (const fault of ["before", "after", "persistent", "reveal"] as const) {
  test(`an early choice still cancels the loser (fault: ${fault})`, async () => {
    const slow = Promise.withResolvers<void>()
    let reveals = 0
    await using b = await battle({
      async contestantRequest(ordinal) {
        if (ordinal === 2) await slow.promise
        return undefined
      },
      async afterResolve() {
        if (++reveals === 1 && fault === "reveal") throw new Error("Lost early reveal response")
      },
    })
    const claim = b.store.claimEarlyResolution.bind(b.store)
    let writes = 0
    try {
      const side = await b.firstSide()
      b.store.claimEarlyResolution = async (input) => {
        writes++
        if (fault === "persistent" || (fault === "before" && writes === 1)) throw new Error("Write failed")
        const result = await claim(input)
        if (fault === "after" && writes === 1) throw new Error("Acknowledgment lost")
        return result
      }
      const vote = await json<PublicSnapshot>(
        await b.send("vote", { vote: side, context: { revision: 0, early: true } }),
      )
      if (fault === "persistent") {
        expect(vote.turn?.canRetryResolution).toBe(true)
        expect((await b.send("stop")).status).toBe(400)
        expect((await b.send("stop-resolution", { resolution: "discard", revision: 0 })).status).toBe(400)
        b.store.claimEarlyResolution = claim
        expect((await b.send("retry-resolution", {})).status).toBe(200)
      } else {
        expect(vote.turn?.appliedSide).toBe(side)
      }
      const turn = await waitForTurn(b.store, b.id, "complete")
      expect(turn.resolution?.kind).toBe("early")
      expect(turn.pendingChoice).toBeUndefined()
      expect(turn.appliedSide).toBe(side)
      expect((await b.store.runsForTurn(b.id)).find((run) => run.side !== side)?.runState).toBe("stopped")
      if (fault === "before" || fault === "after") expect(reveals).toBe(1)
    } finally {
      b.store.claimEarlyResolution = claim
      slow.resolve()
    }
  }, 45_000)
}

for (const stage of ["vote", "early", "write", "discard", "keep"] as const) {
  test(`disconnect during ${stage} cannot abandon a submitted decision`, async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const slow = Promise.withResolvers<void>()
    const pause = async () => {
      entered.resolve()
      await release.promise
    }
    await using b = await battle({
      async contestantRequest(ordinal, signal) {
        if (ordinal !== 2 || (stage !== "early" && stage !== "keep")) return undefined
        signal?.addEventListener("abort", () => slow.resolve(), { once: true })
        await slow.promise
        return undefined
      },
      async afterResolve() {
        if (stage !== "write") await pause()
      },
    })
    const record = b.store.recordResolution.bind(b.store)
    const controller = new AbortController()
    try {
      const side = stage === "early" || stage === "keep" ? await b.firstSide() : "a"
      if (stage === "keep") {
        expect((await b.send("stop")).status).toBe(200)
        await waitForTurn(b.store, b.id, "awaiting_stop_resolution")
      } else if (stage !== "early") await waitForTurn(b.store, b.id, "awaiting_vote")
      if (stage === "write") {
        b.store.recordResolution = async (input) => {
          const result = await record(input)
          await pause()
          return result
        }
      }
      const request =
        stage === "discard" || stage === "keep"
          ? b.send(
              "stop-resolution",
              { resolution: stage === "discard" ? "discard" : `apply_${side}`, revision: 0 },
              controller.signal,
            )
          : b.send("vote", { vote: side, context: { revision: 0, early: stage === "early" } }, controller.signal)
      await entered.promise
      controller.abort()
      // The client leaves before the engine sees the reveal or the local write acknowledgment.
      expect(await Promise.race([request.then((response) => response.status), Bun.sleep(2000)])).toBe(499)
      release.resolve()
      const turn = await waitForTurn(b.store, b.id, stage === "discard" ? "discarded" : "complete")
      expect(turn.pendingChoice).toBeUndefined()
      if (stage === "discard") {
        expect(await Bun.file(`${b.root}/arena-result.txt`).exists()).toBe(false)
        return
      }
      expect(turn.appliedSide).toBe(side)
      expect(await Bun.file(`${b.root}/arena-result.txt`).text()).toBe(side)
      if (stage === "early") {
        expect((await b.store.runsForTurn(b.id)).find((run) => run.side !== side)?.runState).toBe("stopped")
      }
    } finally {
      release.resolve()
      slow.resolve()
      b.store.recordResolution = record
    }
  }, 60_000)
}

for (const fault of ["reveal", "write", "ack", "persistent", "offline"] as const) {
  test(`discard does not invite a new vote (fault: ${fault})`, async () => {
    let first = true
    let offline = false
    await using b = await battle({
      async contestantRequest(ordinal) {
        return ordinal === 1 ? unavailable() : undefined
      },
      beforeAssignment(action) {
        if (offline && action !== "resolve") throw new Error("Service unavailable")
      },
      async afterResolve() {
        if (first && (fault === "reveal" || fault === "offline")) {
          first = false
          offline = fault === "offline"
          throw new Error("Missing discard response")
        }
      },
    })
    const record = b.store.recordResolution.bind(b.store)
    try {
      const original = await waitForTurn(b.store, b.id, "awaiting_vote")
      expect(original.selectableSides).toHaveLength(1)
      b.store.recordResolution = async (input) => {
        if (fault === "persistent") throw new Error("Write still unavailable")
        if (first && (fault === "write" || fault === "ack")) {
          first = false
          if (fault === "ack") await record(input)
          throw new Error("Discard write interrupted")
        }
        return record(input)
      }
      const response = await json<PublicSnapshot>(
        await b.send("stop-resolution", { resolution: "discard", revision: 0, discardReason: "changed_mind" }),
      )
      expect(response.turn?.canVote).toBe(false)
      expect(response.turn?.canRetry).toBe(false)
      if (fault === "persistent" || fault === "offline") {
        expect(response.turn?.canRetryResolution).toBe(true)
        expect((await b.send("retry")).status).toBe(400)
        expect((await b.send("vote", { vote: original.selectableSides?.[0] })).status).toBe(400)
        offline = false
        b.store.recordResolution = record
        expect((await b.send("retry-resolution", {})).status).toBe(200)
      }
      const turn = await waitForTurn(b.store, b.id, "discarded")
      expect(turn.pendingChoice).toBeUndefined()
      expect(turn.discardReason).toBe("changed_mind")
      expect((await b.store.chat(turn.chatID))?.status).toBe("ready")
      expect(await Bun.file(`${b.root}/arena-result.txt`).exists()).toBe(false)
    } finally {
      b.store.recordResolution = record
      offline = false
    }
  }, 45_000)
}

test("restart keeps the explanation for a discard accepted before the local write", async () => {
  await using b = await battle()
  await waitForTurn(b.store, b.id, "awaiting_vote")
  const record = b.store.recordResolution
  const discardReasonText = "Both answers changed an unrelated file."
  b.store.recordResolution = async () => {
    throw new Error("Local write unavailable")
  }
  try {
    const response = await json<PublicSnapshot>(
      await b.send("stop-resolution", { resolution: "discard", revision: 0, discardReason: "other", discardReasonText }),
    )
    expect(response.turn?.canRetryResolution).toBe(true)
    expect((await b.store.turn(b.id))?.pendingChoice).toMatchObject({ vote: "discard", discardReasonText })
  } finally {
    b.store.recordResolution = record
  }
  await b.reopen()
  const turn = await waitForTurn(b.store, b.id, "discarded")
  expect(turn.pendingChoice).toBeUndefined()
  expect(turn).toMatchObject({ discardReason: "other", discardReasonText, discardStage: "vote" })
}, 45_000)

test("a slow finalization cannot reopen a committed early choice", async () => {
  const slow = Promise.withResolvers<void>()
  const finalizing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let reveals = 0
  await using b = await battle({
    beforeAssignment(action) {
      if (action === "resolve" && ++reveals > 1) throw new Error("Offline after the accepted reveal")
    },
    async contestantRequest(ordinal) {
      if (ordinal === 2) await slow.promise
      return undefined
    },
    async afterResolve() {
      slow.resolve()
      await finalizing.promise
    },
  })
  const transition = b.store.transitionTurn.bind(b.store)
  b.store.transitionTurn = async (...args) => {
    if (args[1] === "awaiting_vote") {
      finalizing.resolve()
      await release.promise
    }
    return transition(...args)
  }
  try {
    const side = await b.firstSide()
    const result = await json<PublicSnapshot>(
      await b.send("vote", { vote: side, context: { revision: 0, early: true } }),
    )
    expect(result.turn?.canVote).toBe(false)
    expect(result.turn?.canRetryResolution).toBe(false)
    expect((await b.store.turn(b.id))?.pendingChoice?.vote).toBe(side)
    release.resolve()
    const turn = await waitForTurn(b.store, b.id, "complete")
    expect(reveals).toBe(1)
    expect(turn.vote).toBe(side)
    expect(turn.selectedEarly).toBe(false)
    expect(turn.pendingChoice).toBeUndefined()
    expect(await Bun.file(`${b.root}/arena-result.txt`).text()).toBe(side)
  } finally {
    slow.resolve()
    finalizing.resolve()
    release.resolve()
    b.store.transitionTurn = transition
  }
}, 65_000)

test("disconnect before submission leaves no delayed vote", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const controller = new AbortController()
  await using b = await battle()
  await waitForTurn(b.store, b.id, "awaiting_vote")
  const runs = b.store.runsForTurn.bind(b.store)
  b.store.runsForTurn = async (id) => {
    entered.resolve()
    await release.promise
    return runs(id)
  }
  try {
    const vote = b.send("vote", { vote: "a" }, controller.signal)
    await entered.promise
    controller.abort()
    expect(await Promise.race([vote.then((response) => response.status), Bun.sleep(2000)])).toBe(499)
  } finally {
    b.store.runsForTurn = runs
    release.resolve()
  }
  const result = await json<PublicSnapshot>(await b.send("vote", { vote: "b" }))
  expect(result.turn?.appliedSide).toBe("b")
  expect(b.resolvedTokens).toHaveLength(1)
  await waitForTurn(b.store, b.id, "complete")
}, 45_000)

test("a discard already submitted finishes after the response deadline", async () => {
  const release = Promise.withResolvers<void>()
  let accepted = false
  await using b = await battle({
    async afterResolve() {
      accepted = true
      await release.promise
    },
  })
  await waitForTurn(b.store, b.id, "awaiting_vote")
  const previous = process.env.OPENCODE_ARENA_DISCARD_REQUEST_TIMEOUT_MS
  process.env.OPENCODE_ARENA_DISCARD_REQUEST_TIMEOUT_MS = "500"
  try {
    const response = await b.send("stop-resolution", { resolution: "discard", revision: 0 })
    expect(accepted).toBe(true)
    const snapshot = await json<PublicSnapshot>(response)
    expect(snapshot.turn?.canVote).toBe(false)
    expect(snapshot.turn?.canTie).toBe(false)
    expect(snapshot.turn?.canRetry).toBe(false)
    expect(snapshot.turn?.canDiscardBattle).toBe(false)
    expect(snapshot.turn?.canRetryResolution).toBe(false)
    expect(snapshot.turn?.state).toBe("finalizing")
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_ARENA_DISCARD_REQUEST_TIMEOUT_MS
    else process.env.OPENCODE_ARENA_DISCARD_REQUEST_TIMEOUT_MS = previous
    release.resolve()
  }
  const turn = await waitForTurn(b.store, b.id, "discarded")
  expect((await b.store.chat(turn.chatID))?.status).toBe("ready")
}, 45_000)

for (const stage of ["vote", "stopped"] as const) {
  test(`startup finishes a recorded discard before cleanup (${stage})`, async () => {
    const slow = Promise.withResolvers<void>()
    await using b = await battle({
      async contestantRequest(ordinal, signal) {
        if (stage === "stopped" && ordinal === 2) {
          signal?.addEventListener("abort", () => slow.resolve(), { once: true })
          await slow.promise
        }
        return undefined
      },
    })
    if (stage === "stopped") {
      await b.firstSide()
      expect((await b.send("stop")).status).toBe(200)
      slow.resolve()
      await waitForTurn(b.store, b.id, "awaiting_stop_resolution")
    } else {
      await waitForTurn(b.store, b.id, "awaiting_vote")
    }
    const transition = b.store.transitionTurn.bind(b.store)
    b.store.transitionTurn = async (...args) => {
      if (args[1] === "discarding") throw new Error("Interrupted before cleanup")
      return transition(...args)
    }
    await b.send("stop-resolution", { resolution: "discard", revision: 0, discardReason: "changed_mind" })
    expect((await b.store.turn(b.id))?.resolution).toMatchObject({ kind: "stopped", resolution: "discard" })
    // Run startup with the same fault still present, then reopen SQLite with the fault removed.
    setStoreForTest(b.store)
    const blocked = await b.snapshot()
    expect(blocked.turn?.canRetryResolution).toBe(true)
    expect(blocked.turn?.canVote).toBe(false)
    const fresh = await b.reopen()
    expect(fresh.chat.status).toBe("ready")
    expect(fresh.turn?.state).toBe("discarded")
    expect((await b.store.turn(b.id))?.discardReason).toBe("changed_mind")
    expect(await Bun.file(`${b.root}/arena-result.txt`).exists()).toBe(false)
  }, 45_000)
}

for (const decision of ["select:a", "discard"] as const) {
  test(`startup respects an existing remote ${decision} without a local marker`, async () => {
    await using b = await battle({
      async contestantRequest(ordinal) {
        return decision === "discard" && ordinal === 1 ? unavailable() : undefined
      },
    })
    await waitForTurn(b.store, b.id, "awaiting_vote")
    await resolveAssignments("battle", b.id, decision)
    const fresh = await b.reopen()
    expect(fresh.turn?.canVote).toBe(false)
    expect(fresh.turn?.canRetry).toBe(false)
    expect(fresh.turn?.canDiscardBattle).toBe(false)
    const turn = await waitForTurn(b.store, b.id, decision === "discard" ? "discarded" : "complete")
    expect(turn.pendingChoice).toBeUndefined()
    const file = Bun.file(`${b.root}/arena-result.txt`)
    if (decision === "discard") expect(await file.exists()).toBe(false)
    else expect(await file.text()).toBe("a")
  }, 45_000)
}

for (const committed of [true, false]) {
  test(`restart while offline verifies the original submission (accepted: ${committed})`, async () => {
    let offline = false
    await using b = await battle({
      beforeAssignment() {
        if (offline) throw new Error("Unavailable")
      },
    })
    await waitForTurn(b.store, b.id, "awaiting_vote")
    await b.store.updateTurn(b.id, { pendingChoice: { vote: "a", verify: true } })
    if (committed) await resolveAssignments("battle", b.id, "select:a")
    offline = true
    try {
      const fresh = await b.reopen()
      expect(fresh.turn?.canVote).toBe(false)
      expect(fresh.turn?.canRetryResolution).toBe(true)
      expect((await b.send("vote", { vote: "b" })).status).toBe(400)
    } finally {
      offline = false
    }
    const retry = await json<PublicSnapshot>(await b.send("retry-resolution", {}))
    if (!committed) {
      expect(b.resolvedTokens).toHaveLength(0)
      expect(retry.turn?.canVote).toBe(true)
      expect((await b.send("vote", { vote: "b" })).status).toBe(200)
    }
    expect((await waitForTurn(b.store, b.id, "complete")).appliedSide).toBe(committed ? "a" : "b")
  }, 45_000)
}

test("the pending choice is durable before sending a vote and contains no voting token", async () => {
  const held = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  await using b = await battle({
    async afterResolve() {
      started.resolve()
      await held.promise
    },
  })
  await waitForTurn(b.store, b.id, "awaiting_vote")
  const response = b.send("vote", { vote: "a", token: "private-vote-token" })
  await started.promise
  const saved = await b.store.turn(b.id)
  held.resolve()
  await response
  expect(saved?.pendingChoice).toMatchObject({ vote: "a", verify: true })
  expect(JSON.stringify(saved)).not.toContain("private-vote-token")
  expect(saved?.placement.a.model).toBeUndefined()
  expect((await waitForTurn(b.store, b.id, "complete")).pendingChoice).toBeUndefined()
}, 45_000)

test("a failed pending write cannot submit the vote", async () => {
  let reveals = 0
  await using b = await battle({
    beforeAssignment(action) {
      if (action === "resolve") reveals++
    },
  })
  await waitForTurn(b.store, b.id, "awaiting_vote")
  const update = b.store.updateTurn.bind(b.store)
  b.store.updateTurn = async (id, patch) => {
    if (patch.pendingChoice) throw new Error("Cannot persist the submission")
    return update(id, patch)
  }
  try {
    expect((await b.send("vote", { vote: "a" })).ok).toBe(false)
    expect(reveals).toBe(0)
    expect((await b.store.turn(b.id))?.pendingChoice).toBeUndefined()
  } finally {
    b.store.updateTurn = update
  }
  expect((await b.send("vote", { vote: "b" })).status).toBe(200)
  expect((await waitForTurn(b.store, b.id, "complete")).appliedSide).toBe("b")
}, 45_000)

test("an unmarked ballot stays closed while offline and reopens only after verification", async () => {
  let offline = false
  let reveals = 0
  await using b = await battle({
    beforeAssignment(action) {
      if (action === "resolve") reveals++
      if (offline) throw new Error("Offline")
    },
  })
  await waitForTurn(b.store, b.id, "awaiting_vote")
  offline = true
  try {
    const fresh = await b.reopen()
    expect(fresh.turn?.canVote).toBe(false)
    expect(fresh.turn?.canRetryResolution).toBe(true)
  } finally {
    offline = false
  }
  const verified = await json<PublicSnapshot>(await b.send("retry-resolution", {}))
  expect(reveals).toBe(0)
  expect(verified.turn?.canVote).toBe(true)
  expect(verified.turn?.canRetryResolution).toBe(false)
  expect((await b.send("vote", { vote: "tie" })).status).toBe(200)
  expect((await waitForTurn(b.store, b.id, "complete")).vote).toBe("tie")
}, 45_000)

test("retry finishes an interrupted discard without relaunching or resubmitting it", async () => {
  let reveals = 0
  await using b = await battle({
    beforeAssignment(action) {
      if (action === "resolve") reveals++
    },
  })
  await waitForTurn(b.store, b.id, "awaiting_vote")
  const transition = b.store.transitionTurn.bind(b.store)
  b.store.transitionTurn = async (...args) => {
    if (args[1] === "discarding") throw new Error("Cannot start cleanup")
    return transition(...args)
  }
  try {
    expect((await b.send("stop-resolution", { resolution: "discard", revision: 0 })).ok).toBe(false)
    const snapshot = await b.snapshot()
    expect(snapshot.turn?.canRetryResolution).toBe(true)
    expect(snapshot.turn?.canVote).toBe(false)
    expect(snapshot.turn?.canRetry).toBe(false)
  } finally {
    b.store.transitionTurn = transition
  }
  const done = await json<PublicSnapshot>(await b.send("retry-resolution", {}))
  expect(done.chat.status).toBe("ready")
  expect(done.turn?.state).toBe("discarded")
  expect(done.turn?.canRetryResolution).toBe(false)
  expect(reveals).toBe(1)
}, 45_000)

for (const timing of ["during retry", "after retry", "after restart"] as const) {
  test(`a delayed discard cannot commit ${timing}`, async () => {
    let delayed = true
    await using b = await battle({
      async contestantRequest(ordinal) {
        return delayed && ordinal === 1 ? unavailable() : undefined
      },
      beforeAssignment(action) {
        if (action === "resolve" && delayed) throw new Error("Connection lost before the server wrote Discard")
      },
    })
    await waitForTurn(b.store, b.id, "awaiting_vote")
    const first = await b.send("stop-resolution", { resolution: "discard", revision: 0 })
    expect(first.ok).toBe(false)
    delayed = false
    const fresh = timing === "after restart" ? await b.reopen() : await b.snapshot()
    expect(fresh.turn?.canRetry).toBe(true)
    expect((await b.store.turn(b.id))?.decisionEpoch).toBe(1)
    expect((await b.send("retry")).status).toBe(200)
    if (timing !== "during retry") await waitForTurn(b.store, b.id, "awaiting_vote")
    // Deliver the original request with its original epoch after the ballot has reopened.
    expect(await resolveAssignments("battle", b.id, "discard").catch((cause: unknown) => cause)).toEqual(
      new Error("Expired decision"),
    )
    const ready = await waitForTurn(b.store, b.id, "awaiting_vote")
    expect(ready.selectableSides).toHaveLength(2)
    const result = await json<PublicSnapshot>(
      await b.send("vote", { vote: "b", context: { revision: 1, early: false } }),
    )
    expect(result.turn?.appliedSide).toBe("b")
    expect((await waitForTurn(b.store, b.id, "complete")).vote).toBe("b")
    expect(await Bun.file(`${b.root}/arena-result.txt`).text()).toBe("b")
  }, 45_000)
}

for (const cut of ["after discarding", "before discarded", "after discarded", "before chat release"] as const) {
  test(`retry continues cleanup ${cut} without applying or voting again`, async () => {
    let reveals = 0
    await using b = await battle({
      beforeAssignment(action) {
        if (action === "resolve") reveals++
      },
    })
    await waitForTurn(b.store, b.id, "awaiting_vote")
    const transition = b.store.transitionTurn.bind(b.store)
    const complete = b.store.completeTurn.bind(b.store)
    b.store.transitionTurn = async (...args) => {
      if (cut === "before discarded" && args[1] === "discarded") throw new Error("Write failed")
      const updated = await transition(...args)
      if (
        (cut === "after discarding" && args[1] === "discarding") ||
        (cut === "after discarded" && args[1] === "discarded")
      )
        throw new Error("Acknowledgement lost")
      return updated
    }
    if (cut === "before chat release")
      b.store.completeTurn = async () => {
        throw new Error("Chat write failed")
      }
    try {
      const failed = await b.send("stop-resolution", {
        resolution: "discard",
        revision: 0,
        discardReason: "changed_mind",
      })
      expect(failed.ok).toBe(false)
      const pending = await b.snapshot()
      expect(pending.chat.status).toBe("battle_active")
      expect(pending.turn?.canRetryResolution).toBe(true)
      expect(pending.turn?.canVote).toBe(false)
      expect(pending.turn?.canRetry).toBe(false)
    } finally {
      b.store.transitionTurn = transition
      b.store.completeTurn = complete
    }
    let releases = 0
    b.store.completeTurn = async (input) => {
      releases++
      return complete(input)
    }
    const done = await json<PublicSnapshot>(await b.send("retry-resolution", {}))
    expect(done.turn?.state).toBe("discarded")
    expect(done.chat.status).toBe("ready")
    expect(done.turn?.canRetryResolution).toBe(false)
    expect((await b.store.turn(b.id))?.discardReason).toBe("changed_mind")
    await b.send("retry-resolution", {})
    expect(releases).toBe(1)
    expect(reveals).toBe(1)
    expect(await Bun.file(`${b.root}/arena-result.txt`).exists()).toBe(false)
  }, 45_000)
}

test("restart after invalidation but before saving its epoch resumes the same ballot", async () => {
  let disconnect = true
  await using b = await battle({
    beforeAssignment(action) {
      if (action === "resolve" && disconnect) throw new Error("Lost request")
    },
  })
  await waitForTurn(b.store, b.id, "awaiting_vote")
  const clear = b.store.clearUnconfirmedChoice.bind(b.store)
  b.store.clearUnconfirmedChoice = async () => {
    throw new Error("Interrupted local write")
  }
  try {
    expect((await b.send("vote", { vote: "a" })).ok).toBe(false)
    const blocked = await b.snapshot()
    expect(blocked.turn?.canVote).toBe(false)
    expect(blocked.turn?.canRetryResolution).toBe(true)
  } finally {
    b.store.clearUnconfirmedChoice = clear
    disconnect = false
  }
  const reopened = await b.reopen()
  expect(reopened.turn?.canVote).toBe(true)
  expect((await b.store.turn(b.id))?.decisionEpoch).toBe(1)
  expect(await resolveAssignments("battle", b.id, "select:a").catch((cause: unknown) => cause)).toEqual(
    new Error("Expired decision"),
  )
  expect((await b.send("vote", { vote: "b" })).ok).toBe(true)
  expect((await waitForTurn(b.store, b.id, "complete")).appliedSide).toBe("b")
}, 45_000)

// The owner's summary starts when the vote opens; a switch without a restart would let it land after.
const summarized = (turn: { comparisonState?: string }) =>
  turn.comparisonState !== "pending" && turn.comparisonState !== "running"

for (const inFlight of [false, true]) {
  test(`another account leaves a battle untouched for the account that started it (${inFlight ? "vote in flight" : "open ballot"})`, async () => {
    await using b = await battle()
    await waitForTurn(b.store, b.id, "awaiting_vote", summarized)
    if (inFlight) {
      await b.store.updateTurn(b.id, { pendingChoice: { vote: "a", verify: true } })
      await resolveAssignments("battle", b.id, "select:a")
    }
    const decision = (turn: Awaited<ReturnType<typeof b.store.turn>>) => ({
      state: turn?.state,
      pendingChoice: turn?.pendingChoice,
      decisionEpoch: turn?.decisionEpoch,
      resolution: turn?.resolution,
    })
    const before = decision(await b.store.turn(b.id))
    {
      using other = signInAs("other-account")
      await b.reopen()
      // A transcript archive written now would be uploaded under this account.
      const [run] = await b.store.runsForTurn(b.id)
      await b.store.sessionArchives.deleteOne({ runID: run._id })
      // An open ballot has no saved choice to retry, so only a pending one offers that.
      const actions: ReadonlyArray<readonly [string, object]> = [
        ["vote", { vote: "b" }],
        ["reply", { prompt: "Keep going", target: "a" }],
        ["retry", {}],
        ["stop-resolution", { resolution: "discard", revision: 0 }],
        ...(inFlight ? ([["retry-resolution", {}]] as const) : []),
      ]
      const refusal = async (response: Response) => ({
        status: response.status,
        code: ((await response.json()) as { data?: { code?: string } }).data?.code,
      })
      const refused = { status: 400, code: "arena_battle_other_account" }
      for (const [action, body] of actions) {
        expect({ action, ...(await refusal(await b.send(action, body))) }).toEqual({ action, ...refused })
      }
      expect(await refusal(await b.archive())).toEqual(refused)
      expect(other.requests).toEqual([])
      expect(await b.store.sessionArchive(run._id)).toBeNull()
      expect(decision(await b.store.turn(b.id))).toEqual(before)
    }
    await b.reopen()
    if (!inFlight) expect((await b.send("vote", { vote: "a" })).status).toBe(200)
    expect((await waitForTurn(b.store, b.id, "complete")).appliedSide).toBe("a")
  }, 45_000)
}

test("another account can still finish a discard the first account saved", async () => {
  await using b = await battle()
  await waitForTurn(b.store, b.id, "awaiting_vote", summarized)
  const transition = b.store.transitionTurn.bind(b.store)
  b.store.transitionTurn = async (...args) => {
    if (args[1] === "discarding") throw new Error("Cannot start cleanup")
    return transition(...args)
  }
  try {
    expect((await b.send("stop-resolution", { resolution: "discard", revision: 0 })).ok).toBe(false)
  } finally {
    b.store.transitionTurn = transition
  }
  // Startup after a switch finishes this cleanup too; Retry covers a cleanup that fails there again.
  using other = signInAs("other-account")
  const done = await json<PublicSnapshot>(await b.send("retry-resolution", {}))
  expect(done.turn?.state).toBe("discarded")
  expect(done.chat.status).toBe("ready")
  expect(other.requests).toEqual([])
}, 45_000)

test("a bring-your-own-key engine leaves a signed-in account's battle alone", async () => {
  await using b = await battle()
  await waitForTurn(b.store, b.id, "awaiting_vote", summarized)
  const hosted = arenaCredentials()
  if (hosted?.mode !== "hosted") throw new Error("Hosted test credentials are missing")
  setArenaCredentials({ mode: "byok", openRouterApiKey: "test-key", controlTokenHash: hosted.controlTokenHash })
  try {
    await b.reopen()
    const voted = await b.send("vote", { vote: "a" })
    expect(voted.status).toBe(400)
    expect(((await voted.json()) as { data?: { code?: string } }).data?.code).toBe("arena_battle_other_account")
    expect((await b.store.turn(b.id))?.pendingChoice).toBeUndefined()
  } finally {
    setArenaCredentials(hosted)
  }
  await b.reopen()
  expect((await b.send("vote", { vote: "a" })).status).toBe(200)
  expect((await waitForTurn(b.store, b.id, "complete")).appliedSide).toBe("a")
}, 45_000)

test("startup asks nothing for another account's battle it opens to the vote", async () => {
  await using b = await battle()
  await waitForTurn(b.store, b.id, "awaiting_vote", summarized)
  // The engine stopped after both sides finished and before the vote opened, as a switch can stop it,
  // so the summary was never written.
  await b.store.comparisons.deleteOne({ turnID: b.id })
  await b.store.updateTurn(b.id, { state: "finalizing", comparisonState: "pending" })
  {
    using other = signInAs("other-account")
    expect((await b.reopen()).turn?.state).toBe("awaiting_vote")
    // The allowance check and the summary would start in the background once the vote opens. Work
    // that never starts has no signal to wait for; a slow host can only miss a regression here.
    await Bun.sleep(1_000)
    expect(other.requests).toEqual([])
    const summary = await b.send("retry-comparison")
    expect({ status: summary.status, code: ((await summary.json()) as { data?: { code?: string } }).data?.code }).toEqual({
      status: 400,
      code: "arena_battle_other_account",
    })
    expect(other.requests).toEqual([])
  }
  await b.reopen()
  expect((await b.send("retry-comparison")).status).toBe(200)
  await waitForTurn(b.store, b.id, "awaiting_vote", (turn) => turn.comparisonState === "complete")
  expect((await b.send("vote", { vote: "a" })).status).toBe(200)
  expect((await waitForTurn(b.store, b.id, "complete")).appliedSide).toBe("a")
}, 45_000)

test("the account that started a battle recorded before the owner was can still vote on it", async () => {
  await using b = await battle()
  await waitForTurn(b.store, b.id, "awaiting_vote", summarized)
  expect((await b.store.turn(b.id))?.userId).toBeDefined()
  await b.store.turns.updateOne({ _id: b.id }, { $unset: { userId: "" } })
  await b.reopen()
  expect((await b.store.turn(b.id))?.userId).toBeUndefined()
  expect((await b.send("vote", { vote: "a" })).status).toBe(200)
  expect((await waitForTurn(b.store, b.id, "complete")).appliedSide).toBe("a")
}, 45_000)

test("another account ends a battle that never started without asking about it", async () => {
  await using b = await battle()
  await waitForTurn(b.store, b.id, "awaiting_vote", summarized)
  await b.store.updateTurn(b.id, { state: "creation_failed" })
  using other = signInAs("other-account")
  await b.reopen()
  // The control plane's close is forked before the cleanup, so it has gone out by the time the turn ends.
  const ended = await waitForTurn(b.store, b.id, "discarded")
  expect(ended.resolution?.kind).toBe("aborted")
  expect((await b.store.chat(ended.chatID))?.status).toBe("ready")
  expect(other.requests).toEqual([])
}, 45_000)
