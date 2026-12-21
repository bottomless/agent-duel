import { expect, test } from "bun:test"
import { streamDeadline } from "@/arena/engine-runtime/idle"

const encoder = new TextEncoder()
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// An SSE response that writes `steps` in order, waiting each step's delay first, and stays open after the last one.
function sse(steps: ReadonlyArray<{ readonly after: number; readonly text: string }>, signal?: AbortSignal | null) {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const step of steps) {
        await sleep(step.after)
        if (signal?.aborted) return
        controller.enqueue(encoder.encode(step.text))
      }
    },
  })
  return new Response(body, { headers: { "content-type": "text/event-stream" } })
}

async function read(response: Response) {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (true) {
    const part = await reader.read()
    if (part.done) return text
    text += decoder.decode(part.value, { stream: true })
  }
}

test("keep-alive comments do not move the deadline, and the stalled request is aborted", async () => {
  let signal: AbortSignal | null | undefined
  const send = streamDeadline(async (_input, init) => {
    signal = init?.signal
    return sse(
      [
        { after: 0, text: 'data: {"n":1}\n\n' },
        ...Array.from({ length: 10 }, () => ({ after: 20, text: ": OPENROUTER PROCESSING\n\n" })),
      ],
      init?.signal,
    )
  }, 100)
  const started = Date.now()
  const failure = await read(await send("https://arena.local/chat")).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toBe("SSE read timed out")
  expect(Date.now() - started).toBeLessThan(400)
  expect(signal?.aborted).toBe(true)
})

test("each parsed event moves the deadline", async () => {
  const send = streamDeadline(
    async (_input, init) =>
      sse(
        Array.from({ length: 6 }, (_, index) => ({ after: 60, text: `data: {"n":${index}}\n\n` })),
        init?.signal,
      ),
    100,
  )
  const response = await send("https://arena.local/chat")
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (!text.includes('"n":5')) {
    const part = await reader.read()
    if (part.done) break
    text += decoder.decode(part.value, { stream: true })
  }
  // Six events 60 ms apart outlast a 100 ms deadline that only the first one would have set.
  expect(text).toContain('"n":5')
  await reader.cancel()
})

test("a response that is not an event stream passes through", async () => {
  const response = new Response("{}", { headers: { "content-type": "application/json" } })
  const send = streamDeadline(async () => response, 100)
  expect(await send("https://arena.local/chat")).toBe(response)
})
