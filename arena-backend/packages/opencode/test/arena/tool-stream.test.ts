import { describe, expect, test, spyOn } from "bun:test"
import { castDraft, produce } from "immer"
import { ai, AI, Message, StreamEvent } from "@opencode/ai/effect"
import { AISDK } from "@opencode/core/aisdk"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import type { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { update, type Adapter } from "@opencode/core/session/message-updater"
import { createStreamEventPublisher } from "@opencode/core/session/runner/publish-stream-event"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { SessionSchema } from "@opencode/core/session/schema"
import { Agent } from "@opencode/core/agent"
import { Event } from "@opencode/schema/event"
import { MockLanguageModelV3 } from "ai/test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { createOpenRouter } from "@openrouter/ai-sdk-provider"
import { Effect, Layer, Schema, Stream } from "effect"
import { HttpClient } from "effect/http"
import { AssignmentRegistry, proxy } from "../../src/arena/proxy"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { withHeldToolCalls } from "../../src/arena/engine-runtime/tool-stream"

const client = AI.layer.pipe(
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP request")),
    ),
  ),
)

const model: Model.RuntimeInfo = {
  ...Model.Info.make({
    ...Model.Info.default(Provider.ID.make("arena"), Model.ID.make("contestant")),
    package: Provider.aisdk("@openrouter/ai-sdk-provider"),
    limit: { context: 100, output: 20 },
  }),
  settings: {},
}

const chunk = (delta: unknown, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "x", model: "m", object: "chat.completion.chunk", created: 1, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

/** One SSE body with each call's argument pieces in turn. The first piece carries the id and name. */
const sse = (calls: ReadonlyArray<ReadonlyArray<string>>, end: "finish" | "cut" = "finish") => {
  const lines = calls.flatMap((pieces, index) =>
    pieces.map((args, piece) =>
      chunk({
        role: "assistant",
        tool_calls: [
          piece === 0
            ? { index, id: `call_${index}`, type: "function", function: { name: "read", arguments: args } }
            : { index, function: { arguments: args } },
        ],
      }),
    ),
  )
  return end === "cut" ? lines.join("") : `${lines.join("")}${chunk({}, "tool_calls")}data: [DONE]\n\n`
}

const respond = (body: string) => async () => new Response(body, { headers: { "content-type": "text/event-stream" } })

const reset = (body: string) => async () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body))
        setTimeout(() => controller.error(new Error("connection reset")), 20)
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )

/** Real OpenRouter SDK, the wrapper, and Core's AI SDK adapter: what the session publisher receives. */
const events = (
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  messages: ReturnType<typeof toLLMMessages> = [],
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const aisdk = yield* AISDK.Service
      yield* aisdk.hook.sdk((event) => {
        event.sdk = createOpenRouter({ apiKey: "test", fetch })
      })
      yield* aisdk.hook.language((event) => {
        event.language = withHeldToolCalls(event.sdk.languageModel("contestant"))
      })
      const resolved = yield* aisdk.model(model)
      const stream = ai.stream(ai.request({ model: resolved, messages: [...messages, Message.user("Go")] }))
      const result: StreamEvent[] = []
      yield* stream.pipe(
        Stream.runForEach((event) => Effect.sync(() => void result.push(event))),
        Effect.catch((error) =>
          Effect.sync(() => void result.push({ type: "failed", error } as unknown as StreamEvent)),
        ),
      )
      return result
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(AISDK.locationLayer, client))),
  )

const toolEvents = (all: readonly StreamEvent[]) =>
  all.flatMap((event): string[] => {
    switch (event.type) {
      case "tool-input-start":
        return [`start ${event.id}`]
      case "tool-input-delta":
        return [`delta ${event.id} ${event.text}`]
      case "tool-input-end":
        return [`end ${event.id}`]
      case "tool-call":
        return [`call ${event.id} ${JSON.stringify(event.input)}`]
      case "tool-input-error":
        return [`invalid ${event.id} ${event.raw}`]
      case "finish":
        return ["finish"]
      default:
        return []
    }
  })

/** Real publisher and history projection, with only the message store kept in memory. */
const failedHistory = (all: readonly StreamEvent[], providerID: string, type: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const messages: SessionMessage.Info[] = []
      const editAssistant = (id: SessionMessage.ID, recipe: (draft: any) => void) =>
        Effect.sync(() => {
          const index = messages.findIndex((message) => message.type === "assistant" && message.id === id)
          if (index >= 0) messages[index] = produce(messages[index] as SessionMessage.Assistant, recipe)
        })
      const adapter: Adapter = {
        getAgent: () => Effect.succeed(undefined),
        getModel: () => Effect.succeed(undefined),
        getLocation: () => Effect.succeed(undefined),
        getCurrentAssistant: () => Effect.succeed(messages.findLast((message) => message.type === "assistant")),
        getLatestAssistant: () => Effect.succeed(messages.findLast((message) => message.type === "assistant")),
        getAssistant: (id) =>
          Effect.succeed(messages.find((message) => message.type === "assistant" && message.id === id)),
        getShell: () => Effect.succeed(undefined),
        getCompaction: () => Effect.succeed(undefined),
        updateAssistant: (message) =>
          Effect.sync(() => {
            messages[messages.findIndex((item) => item.id === message.id)] = message
          }),
        appendAssistantPart: (id, part) =>
          editAssistant(id, (draft) => {
            draft.content.push(castDraft(part))
          }),
        updateAssistantPart: (id, match, recipe) =>
          editAssistant(id, (draft) => {
            const found = draft.content.findLast(
              (item: any) =>
                item.type === match.type &&
                (match.callID === undefined || (item.type === "tool" && item.id === match.callID)) &&
                (!match.incompleteReasoning || (item.type === "reasoning" && !item.time?.completed)),
            )
            if (found) recipe(found)
          }),
        replaceAssistantParts: (id, parts) =>
          editAssistant(id, (draft) => {
            draft.content = castDraft([...parts])
          }),
        updateShell: () => Effect.die("Unexpected shell update"),
        updateCompaction: () => Effect.die("Unexpected compaction update"),
        appendMessage: (message) =>
          Effect.sync(() => {
            messages.push(message)
          }),
      }
      const bus: Pick<Bus.Interface, "publish"> = {
        publish: (definition, data) =>
          Effect.gen(function* () {
            const event = Schema.decodeUnknownSync(definition)(
              JSON.parse(
                JSON.stringify({
                  id: Event.ID.create(),
                  type: definition.type,
                  data,
                  created: 0,
                  durable: { aggregateID: "ses_held", seq: 0, version: definition.durable?.version },
                }),
              ),
            )
            if (definition.durable) yield* update(adapter, Schema.decodeUnknownSync(SessionEvent.Durable)(event))
            return event
          }),
      }
      const ref = { id: model.id, providerID: Provider.ID.make(providerID) }
      const publisher = createStreamEventPublisher(bus, {
        sessionID: SessionSchema.ID.make("ses_held"),
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.defaultID,
        model: ref,
        metadataKey: "openai",
        started: 0,
      })
      for (const event of all) {
        if (event.type === "tool-input-start" || event.type === "tool-input-delta") yield* publisher.publish(event)
      }
      yield* publisher.failAssistant({ type, message: "Stream cut" })
      yield* publisher.publishStepFailure()
      return { messages, history: toLLMMessages(messages, ref) }
    }),
  )

describe("withHeldToolCalls", () => {
  test("drops the empty chunk Qwen 3.8 Max sends after the closing brace", async () => {
    // The order captured from the live route: arguments in pieces, then one chunk with "".
    expect(toolEvents(await events(respond(sse([['{"path":', '"a.js"}', ""]]))))).toEqual([
      "start call_0",
      'delta call_0 {"path":',
      'delta call_0 "a.js"}',
      "end call_0",
      'call call_0 {"path":"a.js"}',
      "finish",
    ])
  })

  test("keeps the same arguments when a whitespace chunk follows", async () => {
    expect(toolEvents(await events(respond(sse([['{"path":"a.js"}', "\n"]]))))).toEqual([
      "start call_0",
      'delta call_0 {"path":"a.js"}',
      "delta call_0 \n",
      "end call_0",
      'call call_0 {"path":"a.js"}',
      "finish",
    ])
  })

  test("does not call a tool with the arguments a late chunk would change", async () => {
    // Without the hold the SDK delivers call {} here, and the tool starts before the real arguments.
    const seen = toolEvents(await events(respond(sse([["{}", '{"path":"a.js"}']]))))
    expect(seen.filter((event) => event.startsWith("call"))).toEqual([])
    expect(seen).toEqual([
      "start call_0",
      "delta call_0 {}",
      'delta call_0 {"path":"a.js"}',
      "end call_0",
      'invalid call_0 {}{"path":"a.js"}',
      "finish",
    ])
  })

  test("delivers parallel calls in order, each with its own arguments", async () => {
    const seen = toolEvents(
      await events(
        respond(
          sse([
            ['{"a":1}', ""],
            ['{"b":2}', ""],
          ]),
        ),
      ),
    )
    expect(seen.filter((event) => event.startsWith("call"))).toEqual(['call call_0 {"a":1}', 'call call_1 {"b":2}'])
    expect(seen.at(-1)).toBe("finish")
  })

  test.each(["stream", "SSE data_inspection_failed", "HTTP 400"])(
    "a %s moderation refusal reaches Core without executing a held call",
    async (kind) => {
      const registry = new AssignmentRegistry()
      registry.assign("session", {
        runID: "run",
        rootSessionID: "session",
        scopeID: "scope",
        assignmentID: "opaque",
        telemetry: true,
      })
      let calls = 0
      const chunks: string[] = []
      const seen = await events(async (_input, init) => {
        const request = new Request("http://arena.invalid/api/v1/chat/completions", init)
        request.headers.set("X-Session-Id", "session")
        request.headers.set("x-arena-request-id", crypto.randomUUID())
        return proxy(request, registry, {
          upstream: "https://control.invalid",
          telemetry: {
            rawChunk: (_metadata, chunk) => {
              chunks.push(chunk)
            },
          },
          fetch: async () => {
            calls++
            if (kind === "HTTP 400")
              return Response.json({ error: { type: "content_filter", message: "private reason" } }, { status: 400 })
            if (kind === "SSE data_inspection_failed")
              return respond(
                ": OPENROUTER PROCESSING\n\n" +
                  chunk({ content: "Partial answer" }) +
                  sse([['{"path":"a.js"}']], "cut") +
                  `data: ${JSON.stringify({
                    id: "gen-upstream",
                    object: "chat.completion.chunk",
                    model: "qwen/qwen4-max",
                    provider: "Alibaba",
                    choices: [],
                    error: {
                      code: 400,
                      message: "private reason",
                      metadata: { error_type: "invalid_request", provider_code: "data_inspection_failed" },
                    },
                  })}\n\n` +
                  // A following error must not replace the refusal or make the request retryable.
                  'data: {"error":{"type":"arena_retryable_stream_error"}}\n\n',
              )()
            return respond(
              chunk({ content: "Partial answer" }) +
                sse([['{"path":"a.js"}']], "cut") +
                'data: {"choices":[{"index":0,"finish_reason":"tool_calls","delta":{},"native_finish_reason":"content_filter","content_filter_results":{"label":"private reason"}}]}\n\n' +
                // A following error must not replace the refusal or make the request retryable.
                'data: {"error":{"type":"arena_retryable_stream_error"}}\n\n',
            )()
          },
        })
      })
      expect(calls).toBe(1)
      expect(chunks.join("")).not.toContain("private reason")
      expect(chunks.join("")).not.toContain("Alibaba")
      expect(chunks.join("")).not.toContain("data_inspection_failed")
      expect(seen.filter((part) => part.type === "tool-call")).toEqual([])
      if (kind !== "HTTP 400") {
        expect(seen.filter((part) => part.type === "text-delta").map((part) => part.text)).toEqual(["Partial answer"])
        expect(seen.at(-1)).toMatchObject({ type: "finish", reason: "content-filter" })
      } else {
        const failure = seen.at(-1)
        expect(failure).toMatchObject({ type: "failed" })
        if (!failure || !("error" in failure)) throw new Error("Missing provider error")
        expect(toSessionError(failure.error)).toMatchObject({ type: "provider.content-filter", status: 400 })
      }
    },
  )

  test("a standalone HTTP 200 SSE data_inspection_failed chunk finishes as content-filter without retrying", async () => {
    const registry = new AssignmentRegistry()
    registry.assign("session", {
      runID: "run",
      rootSessionID: "session",
      scopeID: "scope",
      assignmentID: "opaque",
      telemetry: true,
    })
    let calls = 0
    const seen = await events(async (_input, init) => {
      const request = new Request("http://arena.invalid/api/v1/chat/completions", init)
      request.headers.set("X-Session-Id", "session")
      request.headers.set("x-arena-request-id", crypto.randomUUID())
      return proxy(request, registry, {
        upstream: "https://control.invalid",
        fetch: async () => {
          calls++
          return respond(
            ": OPENROUTER PROCESSING\n\n" +
              `data: ${JSON.stringify({
                id: "gen-upstream-empty",
                object: "chat.completion.chunk",
                model: "unknown",
                provider: "Alibaba",
                choices: [],
                error: {
                  code: 400,
                  message: "Input text data may contain inappropriate content.",
                  metadata: { error_type: "invalid_request", provider_code: "data_inspection_failed" },
                },
              })}\n\n`,
          )()
        },
      })
    })
    expect(calls).toBe(1)
    expect(seen.at(-1)).toMatchObject({ type: "finish", reason: "content-filter" })
  })

  test("runs nothing when the stream breaks before the model finishes", async () => {
    const seen = await events(reset(sse([['{"path":"a.js"}']], "cut")))
    expect(toolEvents(seen).filter((event) => event.startsWith("call") || event === "finish")).toEqual([])
    expect(seen.at(-1)?.type).not.toBe("finish")
  })

  test("keeps complete held input on the failed Arena message and replays no call that never ran", async () => {
    const seen = await events(reset(sse([['{"path":"a.js"}', ""]], "cut")))
    expect(toolEvents(seen)).toEqual(["start call_0", 'delta call_0 {"path":"a.js"}'])
    for (const type of ["provider.internal", "provider.transport", "aborted"]) {
      const { messages, history } = await failedHistory(seen, "arena", type)
      expect(messages).toMatchObject([
        {
          content: [
            {
              id: "call_0",
              state: { status: "error", input: { path: "a.js" }, error: { type } },
            },
          ],
        },
      ])
      expect(
        messages
          .flatMap((message) => (message.type === "assistant" ? message.content : []))
          .filter((part) => part.type === "tool")
          .map((part) => part.time.ran),
      ).toEqual([undefined])
      // Core replays a cut stream only up to its last call that ran, so the retry starts over.
      expect(
        history
          .flatMap((message) => message.content)
          .filter((part) => part.type === "tool-call" || part.type === "tool-result"),
      ).toEqual([])
      let outbound = ""
      await events(async (_input, init) => {
        outbound = String(init?.body)
        return respond(`${chunk({ role: "assistant", content: "hi" })}${chunk({}, "stop")}data: [DONE]\n\n`)()
      }, history)
      expect(outbound).not.toContain("call_0")
    }
    const unchanged = await failedHistory(seen, "opencode", "provider.internal")
    expect(unchanged.messages).toMatchObject([{ content: [{ state: { status: "error", input: {} } }] }])
    const incomplete = await failedHistory(
      [
        StreamEvent.toolInputStart({ id: "call_0", name: "read" }),
        StreamEvent.toolInputDelta({ id: "call_0", name: "read", text: '{"path":' }),
      ],
      "arena",
      "aborted",
    )
    expect(incomplete.messages).toMatchObject([{ content: [{ state: { status: "error", input: {} } }] }])
    const resent = await events(respond(sse([['{"path":"a.js"}', ""]])))
    expect(toolEvents([...seen, ...resent]).filter((event) => event.startsWith("call"))).toEqual([
      'call call_0 {"path":"a.js"}',
    ])
  })

  test("leaves a stream without tool calls alone", async () => {
    const body = `${chunk({ role: "assistant", content: "hi" })}${chunk({}, "stop")}data: [DONE]\n\n`
    const seen = await events(respond(body))
    expect(seen.filter((event) => event.type === "text-delta").map((event) => event.text)).toEqual(["hi"])
    expect(toolEvents(seen)).toEqual(["finish"])
  })
})

test("long tool argument streams keep reporting activity without executing a held call", async () => {
  let now = 1_000
  const clock = spyOn(Date, "now").mockImplementation(() => now)
  let source!: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  const activity: string[] = []
  try {
    const language = withHeldToolCalls(
      new MockLanguageModelV3({
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              source = controller
            },
          }),
        }),
      }),
      (sessionID) => activity.push(sessionID),
    )
    const result = await language.doStream({ prompt: [], headers: { "x-arena-session-id": "streaming-session" } })
    const reader = result.stream.getReader()
    source.enqueue({ type: "tool-input-start", id: "call", toolName: "read" })
    await reader.read()
    for (let seconds = 0; seconds < 360; seconds += 6) {
      now += 6_000
      source.enqueue({ type: "tool-input-delta", id: "call", delta: "bytes" })
      expect((await reader.read()).value?.type).toBe("tool-input-delta")
    }
    // The start counts too, then each delta at least 5 s after the last report.
    expect(activity).toEqual(Array(61).fill("streaming-session"))
    now += 6_000
    source.enqueue({ type: "tool-input-delta", id: "call", delta: "" })
    await reader.read()
    expect(activity).toHaveLength(61)
    source.close()
    await reader.cancel()
  } finally {
    clock.mockRestore()
  }
})

test("sealed reasoning with no text keeps reporting activity", async () => {
  let now = 1_000
  const clock = spyOn(Date, "now").mockImplementation(() => now)
  let source!: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  const activity: string[] = []
  try {
    const language = withHeldToolCalls(
      new MockLanguageModelV3({
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              source = controller
            },
          }),
        }),
      }),
      (sessionID) => activity.push(sessionID),
    )
    const result = await language.doStream({ prompt: [], headers: { "x-arena-session-id": "reasoning-session" } })
    const reader = result.stream.getReader()
    source.enqueue({ type: "reasoning-start", id: "r" })
    await reader.read()
    // Ten minutes of empty reasoning deltas, one a second, as a sealed-reasoning provider sends them.
    for (let seconds = 0; seconds < 600; seconds++) {
      now += 1_000
      source.enqueue({ type: "reasoning-delta", id: "r", delta: "" })
      expect((await reader.read()).value?.type).toBe("reasoning-delta")
    }
    // One report at the start, then one every 5 s: never 90 s of silence.
    expect(activity).toHaveLength(121)
    source.close()
    await reader.cancel()
  } finally {
    clock.mockRestore()
  }
})
