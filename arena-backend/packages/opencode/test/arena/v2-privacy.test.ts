import { describe, expect, test } from "bun:test"
import { REDACTED_THINKING } from "@agent-duel/arena-service/reasoning"
import { conversationBlockedMessage, requestTooLargeMessage, singleAgentAllowanceMessage } from "@agent-duel/arena-service/request-error"
import { ArenaResponseRecovery } from "@/arena/response-recovery"
import { sanitizeV2 } from "@/arena/v2-privacy"

describe("sanitizeV2", () => {
  test("keeps native assistant and tool shapes while hiding provider replay data", () => {
    const value = sanitizeV2({
      type: "message.updated",
      data: {
        info: {
          role: "assistant",
          model: { id: "gpt-5-secret", providerID: "vendor-secret", variant: "fast" },
          cost: 12.3,
          tokens: { input: 20, output: 10 },
          providerState: { raw: "provider replay" },
          native: { raw: "native provider replay" },
          content: [
            { type: "reasoning", text: "private chain of thought", state: { raw: "secret" } },
            { type: "reasoning", text: "private native thought", native: { signature: "native secret" } },
            { type: "text", text: "ordinary assistant prose", native: { thoughtSignature: "native secret" } },
            {
              type: "tool",
              id: "provider-call-id",
              name: "shell",
              native: { itemId: "native secret" },
              state: {
                status: "completed",
                input: { command: "echo hello" },
                content: [{ type: "text", text: "hello" }],
                providerState: { raw: "secret" },
                metadata: { provider: "vendor-secret", title: "Shell" },
              },
            },
          ],
        },
      },
      models: [{ id: "gpt-5-secret", providerID: "vendor-secret" }],
      providers: [{ id: "vendor-secret" }],
    }) as any

    const encoded = JSON.stringify(value)
    expect(encoded).not.toContain("gpt-5-secret")
    expect(encoded).not.toContain("vendor-secret")
    expect(encoded).not.toContain("provider replay")
    expect(encoded).not.toContain("native secret")
    expect(encoded).not.toContain("private chain of thought")
    expect(encoded).not.toContain("private native thought")
    expect(value.data.info.cost).toBe(0)
    expect(value.data.info.tokens).toEqual({ input: 0, output: 0 })
    expect(value.models).toBeUndefined()
    expect(value.providers).toBeUndefined()
    expect(value.data.info.model).toEqual({ id: "contestant", providerID: "arena", variant: "fast" })
    expect(value.data.info.content[0]).toMatchObject({ type: "reasoning", text: REDACTED_THINKING })
    expect(value.data.info.content[1]).toEqual({ type: "reasoning", text: REDACTED_THINKING })
    expect(value.data.info.content[2]).toEqual({ type: "text", text: "ordinary assistant prose" })
    expect(value.data.info.content[3].state.input).toEqual({ command: "echo hello" })
    expect(value.data.info.content[3].state.content).toEqual([{ type: "text", text: "hello" }])
    expect(value.data.info.content[3].id).toMatch(/^call_arena_/)

    const catalogEntry = sanitizeV2({
      model: {
        id: "medium",
        modelID: "medium",
        providerID: "vendor-secret",
        name: "Vendor Secret Model",
        family: "vendor-family",
        package: "vendor-package",
        capabilities: { tools: true, input: ["text"], output: ["text"] },
      },
      providerInfo: { id: "vendor-secret", name: "Vendor Secret", activation: "auto", package: "vendor-package" },
    }) as any
    expect(catalogEntry.model).toMatchObject({
      id: "medium",
      modelID: "medium",
      providerID: "arena",
      name: "Arena model",
      family: "arena",
      package: "",
    })
    expect(catalogEntry.providerInfo).toMatchObject({ id: "arena", name: "Arena", package: "" })
    expect(JSON.stringify(catalogEntry)).not.toContain("vendor-secret")
    expect(JSON.stringify(catalogEntry)).not.toContain("vendor-package")
  })

  test("links native history, permissions and each tool lifecycle event to its assistant step", () => {
    const row = (id: string) => ({
      type: "assistant",
      id,
      content: ["read_0", "read_1", "call_arena_private-provider"].map((id) => ({ type: "tool", id, name: "read" })),
    })
    const history = sanitizeV2([row("msg_first"), row("msg_second")])
    const ids = history.flatMap((message) => message.content.map((part) => part.id))
    expect(new Set(ids).size).toBe(6)
    for (const id of ids) expect(id).toMatch(/^call_arena_[0-9a-f]{32}$/)
    expect(sanitizeV2(history)).toEqual(history)
    for (const message of history) {
      for (const event of [
        "session.tool.input.started",
        "session.tool.called",
        "session.tool.success",
        "session.tool.failed",
      ]) {
        const value = sanitizeV2({
          type: event,
          id: "evt_safe",
          data: { sessionID: "ses_example", assistantMessageID: message.id, id: "read_0", input: { id: "user-data" } },
        })
        expect(value.id).toBe("evt_safe")
        expect(value.data.id).toBe(message.content[0].id)
        expect(value.data.input.id).toBe("user-data")
      }
      expect(sanitizeV2({ source: { type: "tool", messageID: message.id, id: "read_1" } }).source.id).toBe(
        message.content[1].id,
      )
    }
  })

  test("sanitizes streaming envelopes without changing event order or safe errors", () => {
    const value = sanitizeV2([
      { type: "session.text.delta", data: { delta: "hello", sequence: 1 } },
      { type: "session.text.delta", data: { delta: " world", sequence: 2 } },
      { type: "session.step.failed", data: { error: "vendor-secret payment quota exhausted" } },
      { type: "session.status", data: { status: { type: "idle" } } },
    ]) as any
    expect(value.map((event: any) => event.type)).toEqual([
      "session.text.delta",
      "session.text.delta",
      "session.step.failed",
      "session.status",
    ])
    expect(value[0].data.delta).toBe("hello")
    expect(value[1].data.delta).toBe(" world")
    expect(value[2].data.error).toBe("The agent could not complete this run.")

    const structured = sanitizeV2({
      error: {
        name: "APIError",
        data: { message: "vendor-secret failed", statusCode: 503, responseBody: "raw vendor replay" },
      },
    }) as any
    expect(structured.error).toEqual({
      name: "APIError",
      data: { message: "The agent could not complete this run.", statusCode: 503 },
      message: "The agent could not complete this run.",
    })
    expect(JSON.stringify(structured)).not.toContain("vendor-secret")
    expect(JSON.stringify(structured)).not.toContain("raw vendor replay")
  })

  test("redacts native reasoning and session errors while preserving event shapes", () => {
    const value = sanitizeV2([
      { type: "session.reasoning.delta", data: { delta: "private reasoning", ordinal: 0 } },
      { type: "session.reasoning.ended", data: { text: "private conclusion", ordinal: 0 } },
      { type: "session.text.delta", data: { delta: "ordinary prose" } },
      {
        type: "session.error",
        data: {
          error: {
            name: "APIError",
            data: { message: "vendor failure", statusCode: 503, responseBody: "private replay" },
          },
        },
      },
    ]) as Array<{
      type: string
      data: Record<string, unknown>
    }>

    expect(value[0]).toEqual({
      type: "session.reasoning.delta",
      data: { delta: REDACTED_THINKING, ordinal: 0 },
    })
    expect(value[1]).toEqual({
      type: "session.reasoning.ended",
      data: { text: REDACTED_THINKING, ordinal: 0 },
    })
    expect(value[2]).toEqual({ type: "session.text.delta", data: { delta: "ordinary prose" } })
    expect(value[3].data.error).toEqual({
      name: "APIError",
      data: { message: "The agent could not complete this run.", statusCode: 503 },
      message: "The agent could not complete this run.",
    })
    const encoded = JSON.stringify(value)
    expect(encoded).not.toContain("private reasoning")
    expect(encoded).not.toContain("private conclusion")
    expect(encoded).not.toContain("vendor failure")
    expect(encoded).not.toContain("private replay")
  })

  test("reports the original text of each error it hides, and only those", () => {
    const hidden: unknown[] = []
    const value = sanitizeV2(
      [
        { type: "session.execution.failed", data: { error: { type: "unknown", message: "Session not found: ses_1" } } },
        {
          type: "session.error",
          data: { error: { name: "APIError", data: { message: "vendor failure", statusCode: 503 } } },
        },
        { type: "session.step.failed", data: { error: "The agent could not complete this run." } },
      ],
      (error) => hidden.push(error),
    ) as any
    expect(value[0].data.error.message).toBe("The agent could not complete this run.")
    expect(hidden).toEqual([
      { message: "Session not found: ses_1", type: "unknown" },
      { message: "vendor failure", name: "APIError", statusCode: 503 },
    ])

    // The reporter belongs to one call.
    sanitizeV2({ error: "another failure" })
    expect(hidden).toHaveLength(2)
  })
})

test.each([
  [requestTooLargeMessage, requestTooLargeMessage],
  [conversationBlockedMessage, "The agent could not complete this run."],
])("blinds the native refusal %s while hiding upstream details", (message, shown) => {
  const result = sanitizeV2({
    type: "session.step.failed",
    data: {
      error: {
        type: "provider.invalid-request",
        message,
        response: { body: "private provider limit" },
      },
    },
  })
  expect(result).toEqual({
    type: "session.step.failed",
    data: { error: { type: "provider.invalid-request", message: shown } },
  })
})

test("keeps the single-agent limit refusal on a failed step while hiding upstream details", () => {
  const result = sanitizeV2({
    type: "session.step.failed",
    data: {
      error: {
        type: "provider.api",
        message: singleAgentAllowanceMessage,
        response: { body: "private control plane text" },
      },
    },
  })
  expect(result).toEqual({
    type: "session.step.failed",
    data: { error: { type: "provider.api", message: singleAgentAllowanceMessage } },
  })
})

test("keeps neutral timeout exhaustion explanations while hiding upstream details", () => {
  for (const message of [ArenaResponseRecovery.IDLE_EXHAUSTED, ArenaResponseRecovery.HEADER_TIMEOUT_EXHAUSTED]) {
    const result = sanitizeV2({
      type: "session.step.failed",
      data: {
        error: {
          type: "provider.unknown",
          message,
          response: { body: "private upstream text" },
        },
      },
    })
    expect(result).toEqual({
      type: "session.step.failed",
      data: { error: { type: "provider.unknown", message } },
    })
  }
})
