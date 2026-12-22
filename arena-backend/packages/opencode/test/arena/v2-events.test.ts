import { describe, expect, test } from "bun:test"
import { Effect, Exit, Layer, Queue, Schema, Scope, Stream } from "effect"
import { Bus } from "@opencode/core/bus"
import { Session as CoreSession } from "@opencode/core/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Session } from "@opencode/schema/session"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { project } from "@/arena/session-runtime/projection"
import { layer as bridgeLayer, utf16DeltaOffset } from "@/arena/v2-events"

describe("Arena V2 event projection", () => {
  test("keeps reasoning, text, tool, and trailing text IDs aligned with canonical content order", () => {
    const sessionID = Session.ID.make("ses_v2_projection")
    const messageID = "msg_v2_projection"
    const message = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: messageID,
      type: "assistant",
      agent: "build",
      model: { providerID: "arena", id: "contestant" },
      content: [
        { type: "reasoning", text: "private reasoning", time: { created: 1, completed: 2 } },
        { type: "text", text: "before tool" },
        {
          type: "tool",
          id: "call-native-bridge",
          name: "edit",
          state: {
            status: "completed",
            input: { path: "bridge-marker.txt" },
            content: [{ type: "text", text: "Edited bridge-marker.txt" }],
            metadata: {},
          },
          time: { created: 3, ran: 4, completed: 5 },
        },
        { type: "text", text: "after tool" },
      ],
      time: { created: 1, completed: 6 },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    })

    const entry = project([message], sessionID)[0]
    expect(entry?.parts.map((part) => part.type)).toEqual(["reasoning", "text", "tool", "text"])
    expect(entry?.parts.map((part) => part.id)).toEqual([
      `prt_${messageID.slice(4)}_0`,
      `prt_${messageID.slice(4)}_1`,
      `prt_${messageID.slice(4)}_2`,
      `prt_${messageID.slice(4)}_3`,
    ])
    expect(new Set(entry?.parts.map((part) => part.id)).size).toBe(4)
    const tool = entry?.parts.find((part) => part.type === "tool")
    expect(tool).toMatchObject({
      type: "tool",
      callID: "call-native-bridge",
      state: { status: "completed", output: "Edited bridge-marker.txt" },
    })
    expect(utf16DeltaOffset("before 😀", "😀")).toBe(7)
  })

  test("a finished tool call publishes its own part, and the step's end republishes every part", async () => {
    const sessionID = "ses_v2_parallel_tools"
    const messageID = "msg_v2_parallel_tools"
    const calls = Array.from({ length: 10 }, (_, index) => `call_${index}`)
    const message = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: messageID,
      type: "assistant",
      agent: "build",
      model: { providerID: "arena", id: "contestant" },
      content: [
        { type: "reasoning", text: "plan", time: { created: 1, completed: 2 } },
        { type: "text", text: "Reading them all." },
        ...calls.map((id) => ({
          type: "tool",
          id,
          name: "read",
          state: { status: "completed", input: { path: id }, content: [{ type: "text", text: id }], metadata: {} },
          time: { created: 3, ran: 4, completed: 5 },
        })),
        { type: "text", text: "Done." },
      ],
      time: { created: 1 },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    let loads = 0
    const sessions = {
      get: () => Effect.succeed({ id: sessionID, location: { directory: "/fixture" } }),
      message: () => Effect.sync(() => (loads++, message)),
    } as unknown as CoreSession.Interface
    const emitted: Record<string, unknown>[] = []
    const settled = new Map<string, () => void>()
    const listener = (event: GlobalEvent) => {
      emitted.push(event.payload)
      settled.get(String(event.payload.type))?.()
    }
    GlobalBus.on("event", listener)
    const events = Effect.runSync(Queue.unbounded<unknown>())
    const bus = { subscribe: () => Stream.fromQueue(events) } as unknown as Bus.Interface
    let sent = 0
    const send = async (batch: readonly { type: string; data: Record<string, unknown> }[]) => {
      const marker = `test.settled.${++sent}`
      const done = new Promise<void>((resolve) => settled.set(marker, resolve))
      for (const [index, event] of [...batch, { type: marker, data: {} }].entries())
        Queue.offerUnsafe(events, {
          id: `evt_${sent}_${index}`,
          ...event,
          data: { sessionID, ...event.data },
        })
      await done
      return emitted.splice(0).filter((payload) => payload.type !== marker)
    }
    const count = (payloads: Record<string, unknown>[], type: string) =>
      payloads.filter((payload) => payload.type === type)
    const parts = (payloads: Record<string, unknown>[]) =>
      count(payloads, "message.part.updated").map(
        (payload) => (payload.properties as { part: Record<string, unknown> }).part,
      )
    const scope = Effect.runSync(Scope.make())
    try {
      await Effect.runPromise(
        Layer.buildWithScope(
          bridgeLayer.pipe(
            Layer.provide(Layer.succeed(Bus.Service, bus)),
            Layer.provide(Layer.succeed(CoreSession.Service, sessions)),
          ),
          scope,
        ),
      )
      const completions = await send(
        calls.map((id) => ({
          type: "session.tool.success",
          data: { assistantMessageID: messageID, id, name: "read", content: [{ type: "text", text: id }] },
        })),
      )
      // One part per completion. The whole step (13 parts) used to follow each one: 140 parts.
      expect(parts(completions).map((part) => part.callID)).toEqual(calls)
      expect(parts(completions).map((part) => (part.state as { status: string }).status)).toEqual(
        calls.map(() => "completed"),
      )
      expect(count(completions, "message.updated")).toHaveLength(1)
      expect(loads).toBe(calls.length)

      const end = await send([{ type: "session.step.ended", data: { assistantMessageID: messageID } }])
      expect(parts(end).map((part) => part.id)).toEqual(
        project([message], Session.ID.make(sessionID))[0]!.parts.map((part) => part.id),
      )
      expect(count(end, "message.updated")).toHaveLength(1)
    } finally {
      GlobalBus.off("event", listener)
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("a finished tool call does not send its unchanged message again", async () => {
    const calls = ["call_0", "call_1", "call_2"]
    const step = await bridgeStep("ses_v2_unchanged", "msg_v2_unchanged", calls)
    try {
      expect(updates(await step.send([{ type: "session.step.started", data: {} }]))).toHaveLength(1)
      const completions = await step.send(calls.map((id) => ({ type: "session.tool.success", data: { id } })))
      expect(completions.filter((payload) => payload.type === "message.part.updated")).toHaveLength(calls.length)
      expect(updates(completions)).toHaveLength(0)
      step.finish()
      expect(updates(await step.send([{ type: "session.step.ended", data: {} }]))).toHaveLength(1)
    } finally {
      await step.close()
    }
  })

  test("a finished tool call still sends its message when the message changed", async () => {
    const calls = ["call_0", "call_1"]
    const step = await bridgeStep("ses_v2_changed", "msg_v2_changed", calls)
    try {
      expect(updates(await step.send([{ type: "session.step.started", data: {} }]))).toHaveLength(1)
      step.charge(42)
      const changed = updates(await step.send([{ type: "session.tool.success", data: { id: calls[0] } }]))
      expect(
        changed.map((payload) => (payload.properties as { info: { tokens: { input: number } } }).info.tokens.input),
      ).toEqual([42])
      expect(updates(await step.send([{ type: "session.tool.success", data: { id: calls[1] } }]))).toHaveLength(0)
    } finally {
      await step.close()
    }
  })

  test("a message sent by a content update is not sent again at a tool's end", async () => {
    const step = await bridgeStep("ses_v2_content", "msg_v2_content", ["call_0"])
    try {
      expect(updates(await step.send([{ type: "session.step.started", data: {} }]))).toHaveLength(1)
      step.charge(7)
      const content = [{ type: "session.message.content.updated", data: { messageID: "msg_v2_content" } }]
      expect(updates(await step.send(content))).toHaveLength(1)
      expect(updates(await step.send([{ type: "session.tool.success", data: { id: "call_0" } }]))).toHaveLength(0)
    } finally {
      await step.close()
    }
  })
})

const updates = (payloads: Record<string, unknown>[]) =>
  payloads.filter((payload) => payload.type === "message.updated")

/** One assistant step through the bridge, with a fake Core whose message `finish` and `charge` change. */
async function bridgeStep(sessionID: string, messageID: string, calls: readonly string[]) {
  let finished = false
  let input = 0
  const message = () =>
    Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: messageID,
      type: "assistant",
      agent: "build",
      model: { providerID: "arena", id: "contestant" },
      content: calls.map((id) => ({
        type: "tool",
        id,
        name: "read",
        state: { status: "completed", input: { path: id }, content: [{ type: "text", text: id }], metadata: {} },
        time: { created: 3, ran: 4, completed: 5 },
      })),
      time: finished ? { created: 1, completed: 9 } : { created: 1 },
      ...(finished ? { finish: "tool-calls" } : {}),
      cost: 0,
      tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    })
  const sessions = {
    get: () => Effect.succeed({ id: sessionID, location: { directory: "/fixture" } }),
    message: () => Effect.sync(message),
  } as unknown as CoreSession.Interface
  const emitted: Record<string, unknown>[] = []
  const settled = new Map<string, () => void>()
  const listener = (event: GlobalEvent) => {
    emitted.push(event.payload)
    settled.get(String(event.payload.type))?.()
  }
  GlobalBus.on("event", listener)
  const events = Effect.runSync(Queue.unbounded<unknown>())
  const bus = { subscribe: () => Stream.fromQueue(events) } as unknown as Bus.Interface
  const scope = Effect.runSync(Scope.make())
  await Effect.runPromise(
    Layer.buildWithScope(
      bridgeLayer.pipe(
        Layer.provide(Layer.succeed(Bus.Service, bus)),
        Layer.provide(Layer.succeed(CoreSession.Service, sessions)),
      ),
      scope,
    ),
  )
  let sent = 0
  return {
    finish: () => {
      finished = true
    },
    charge: (tokens: number) => {
      input = tokens
    },
    send: async (batch: readonly { type: string; data: Record<string, unknown> }[]) => {
      const marker = `test.settled.${++sent}`
      const done = new Promise<void>((resolve) => settled.set(marker, resolve))
      for (const [index, event] of [...batch, { type: marker, data: {} }].entries())
        Queue.offerUnsafe(events, {
          id: `evt_${sessionID}_${sent}_${index}`,
          ...event,
          data: { sessionID, assistantMessageID: messageID, name: "read", ...event.data },
        })
      await done
      return emitted.splice(0).filter((payload) => payload.type !== marker)
    },
    close: async () => {
      GlobalBus.off("event", listener)
      await Effect.runPromise(Scope.close(scope, Exit.void))
    },
  }
}
