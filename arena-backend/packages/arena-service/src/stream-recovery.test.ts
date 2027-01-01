import { afterEach, describe, expect, jest, test } from "bun:test"
import type { ArenaDb } from "./collection"
import { createArenaService, type ArenaServiceOptions } from "./service"
import { HEARTBEAT_HEADER, HEARTBEAT_LINE, HEARTBEAT_MS, REPLAY_PATH, REPLAY_UNAVAILABLE_LINE } from "./stream-recovery"

const generationID = "gen_0123456789abcdef0123456789abcdef"
const encoder = new TextEncoder()

const assignmentSet = {
  userId: "user-1",
  scopeID: "turn-1",
  assignments: [
    {
      assignmentID: "opaque-id",
      model: {
        displayName: "Hidden",
        slug: "provider/hidden",
        canonicalSlug: "provider/hidden",
        contextWindow: 1_000_000,
        routing: {},
      },
    },
  ],
}

function memoryDb() {
  const replays = new Map<string, Record<string, unknown>>()
  const db = {
    collection: (name: string) => {
      if (name === "arenaAssignmentSets") {
        return {
          find: (filter: { userId: string; scopeID: string }) => ({
            toArray: async () =>
              filter.userId === assignmentSet.userId && filter.scopeID === assignmentSet.scopeID ? [assignmentSet] : [],
          }),
        }
      }
      if (name === "arenaAssignmentGenerationMetrics") {
        return { replaceOne: async () => ({ acknowledged: true, matchedCount: 0, modifiedCount: 0 }) }
      }
      if (name === "arenaGenerationReplays") {
        return {
          findOne: async (filter: { _id: string; userId: string }) => {
            const row = replays.get(filter._id)
            return row && row.userId === filter.userId ? row : null
          },
          replaceOne: async (filter: { _id: string }, document: Record<string, unknown>) => {
            replays.set(filter._id, document)
            return { acknowledged: true, matchedCount: 1, modifiedCount: 1 }
          },
        }
      }
      throw new Error(`Unexpected Arena collection: ${name}`)
    },
  } as unknown as ArenaDb
  return { db, replays: () => [...replays.values()] }
}

function service(options: Omit<Partial<ArenaServiceOptions>, "db"> & { readonly db: ArenaDb }) {
  const { db, ...rest } = options
  return createArenaService({
    resolveCaller: async () => ({ id: "user-1" }),
    db: async () => db,
    pool: [],
    openRouterApiKey: "server-secret",
    fetch: async () => {
      throw new Error("OpenRouter must not be contacted")
    },
    ...rest,
  }).openrouter
}

function contestantRequest(path = "/api/v1/chat/completions", headers: Record<string, string> = {}) {
  return new Request(`https://control.test/api/openrouter${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Arena-Assignment-ID": "opaque-id",
      "X-Arena-Scope-ID": "turn-1",
      "X-Arena-Generation-ID": generationID,
      ...headers,
    },
    body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
  })
}

const content = (text: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`

afterEach(() => {
  jest.useRealTimers()
})

describe("contestant stream recovery", () => {
  test("writes heartbeats into a quiet stream and records what it sent for replay", async () => {
    jest.useFakeTimers()
    const store = memoryDb()
    let finish!: () => void
    const upstream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(content("thinking done")))
        await new Promise<void>((resolve) => (finish = resolve))
        controller.enqueue(encoder.encode(`${content("answer")}data: [DONE]\n\n`))
        controller.close()
      },
    })
    const proxy = service({
      db: store.db,
      fetch: async () => new Response(upstream, { headers: { "content-type": "text/event-stream" } }),
    })
    const response = await proxy(contestantRequest())
    expect(response.headers.get(HEARTBEAT_HEADER)).toBe(String(HEARTBEAT_MS))
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let sent = ""
    while (!sent.includes('thinking done"}}]}\n\n')) sent += decoder.decode((await reader.read()).value)
    jest.advanceTimersByTime(HEARTBEAT_MS + HEARTBEAT_MS / 4)
    expect(decoder.decode((await reader.read()).value)).toBe(`${HEARTBEAT_LINE}\n`)
    finish()
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      sent += decoder.decode(next.value)
    }
    expect(sent).toContain("answer")
    expect(sent).not.toContain(HEARTBEAT_LINE)
    expect(store.replays()).toMatchObject([{ state: "complete", body: sent, userId: "user-1" }])
  })

  test("replays a recorded response only to its own account, scope, assignment and generation", async () => {
    const store = memoryDb()
    const proxy = service({
      db: store.db,
      fetch: async () =>
        new Response(`${content("recorded")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }),
    })
    const original = await (await proxy(contestantRequest())).text()

    const replay = await proxy(contestantRequest(REPLAY_PATH))
    expect(replay.status).toBe(200)
    expect(replay.headers.get("content-type")).toBe("text/event-stream")
    expect(await replay.text()).toBe(original)

    const otherGeneration = await proxy(
      contestantRequest(REPLAY_PATH, { "X-Arena-Generation-ID": "gen_ffffffffffffffffffffffffffffffff" }),
    )
    expect(otherGeneration.status).toBe(404)
    expect(await otherGeneration.text()).not.toContain("recorded")

    const otherAccount = service({ db: store.db, resolveCaller: async () => ({ id: "user-2" }) })
    expect((await otherAccount(contestantRequest(REPLAY_PATH))).status).toBe(403)

    const otherScope = await proxy(contestantRequest(REPLAY_PATH, { "X-Arena-Scope-ID": "turn-2" }))
    expect(otherScope.status).toBe(403)

    const noGeneration = await proxy(contestantRequest(REPLAY_PATH, { "X-Arena-Generation-ID": "" }))
    expect(noGeneration.status).toBe(400)
  })

  test("waits for a response that is still streaming, then replays it", async () => {
    const store = memoryDb()
    let finish!: () => void
    const proxy = service({
      db: store.db,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode(content("first")))
              await new Promise<void>((resolve) => (finish = resolve))
              controller.enqueue(encoder.encode(`${content("second")}data: [DONE]\n\n`))
              controller.close()
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    })
    // The desktop stopped reading; the function keeps sending into the dead connection.
    const original = proxy(contestantRequest()).then((response) => response.text())
    await new Promise((resolve) => setTimeout(resolve, 50))
    const replay = proxy(contestantRequest(REPLAY_PATH))
    setTimeout(() => finish(), 300)
    const replayed = await (await replay).text()
    expect(replayed).toBe(await original)
    expect(replayed).toContain("second")
  })

  test("ends a waiting replay as unavailable when the original stream fails", async () => {
    const store = memoryDb()
    let fail!: () => void
    const proxy = service({
      db: store.db,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode(content("first")))
              await new Promise<void>((resolve) => (fail = resolve))
              controller.error(new Error("private upstream failure"))
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    })
    const original = proxy(contestantRequest()).then((response) => response.text())
    await new Promise((resolve) => setTimeout(resolve, 50))
    const replay = proxy(contestantRequest(REPLAY_PATH))
    setTimeout(() => fail(), 300)
    expect(await (await replay).text()).toBe(`${REPLAY_UNAVAILABLE_LINE}\n`)
    expect(await original).toContain("arena_retryable_stream_error")
    expect(store.replays()).toMatchObject([{ state: "failed" }])
  })

  test("sends no heartbeats and keeps no replay where the service runs on the user's machine", async () => {
    const store = memoryDb()
    const proxy = service({
      db: store.db,
      streamRecovery: false,
      fetch: async () =>
        new Response(`${content("local")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }),
    })
    const response = await proxy(contestantRequest())
    expect(response.headers.get(HEARTBEAT_HEADER)).toBeNull()
    await response.text()
    expect(store.replays()).toEqual([])
    expect((await proxy(contestantRequest(REPLAY_PATH))).status).toBe(400)
  })
})

describe("uniform thinking", () => {
  const data = (text: string) => text.split("\n").filter((line) => line.startsWith("data: {"))
  const chunk = (delta: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, ...rest }] })}\n\n`
  const thought = (text: string) => chunk({ role: "assistant", content: "", reasoning: text })
  const answer = `${chunk({ content: "Done." })}${chunk({ content: "" }, { finish_reason: "stop" })}data: [DONE]\n\n`
  const events = (body: string) => body.replaceAll(/arena_reasoning_v1\.[\w-]+/g, (sealed) => `sealed ${sealed.length}`)

  function stream(store: ReturnType<typeof memoryDb>) {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const upstream = new ReadableStream<Uint8Array>({ start: (value) => void (controller = value) })
    const proxy = service({
      db: store.db,
      uniformThinking: true,
      fetch: async () => new Response(upstream, { headers: { "content-type": "text/event-stream" } }),
    })
    return { proxy, send: (text: string) => controller.enqueue(encoder.encode(text)), close: () => controller.close() }
  }

  test("every reply has the same events", async () => {
    const read = async (thinking: string) => {
      const { proxy, send, close } = stream(memoryDb())
      const response = await proxy(contestantRequest())
      send(`${thinking}${answer}`)
      close()
      return events(await response.text())
    }
    const none = await read("")
    expect(data(none)).toHaveLength(3)
    expect(JSON.parse(data(none)[0]!.slice(6)).choices[0].delta.reasoning).toBe("[Thinking redacted]")
    expect(await read(thought("Let me look."))).toBe(none)
    expect(await read(`: OPENROUTER PROCESSING\n\n${"Let me look.".split("").map(thought).join("")}`)).toBe(none)
  })

  test("long thinking shows progress on a clock, a silent provider shows none, and a replay has the same events", async () => {
    jest.useFakeTimers()
    const store = memoryDb()
    const { proxy, send, close } = stream(store)
    const response = await proxy(contestantRequest())
    const text = response.text()
    const wait = async (seconds: number) => {
      for (let second = 0; second < seconds; second++) {
        jest.advanceTimersByTime(1_000)
        for (let turn = 0; turn < 5; turn++) await Promise.resolve()
      }
    }
    // Thinks for 70 seconds, then says nothing for 100.
    for (let second = 0; second < 70; second++) {
      send(thought("x"))
      await wait(1)
    }
    await wait(100)
    send(answer)
    close()
    const body = await text
    const thinking = data(body).filter((line) => line.includes("arena_redacted_thinking"))
    // The opening one, two while it thinks, and one for its last words.
    expect(thinking).toHaveLength(4)
    expect(body).toContain(": arena-heartbeat")
    jest.useRealTimers()
    const replay = await (await proxy(contestantRequest("/api/v1/arena/replay"))).text()
    expect(data(replay)).toEqual(data(body))
  })
})
