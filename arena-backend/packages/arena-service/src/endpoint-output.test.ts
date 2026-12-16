import { describe, expect, test } from "bun:test"
import { endpointOutputReader } from "./endpoint-output"
import type { ModelProfile } from "./pool"

const model: ModelProfile = {
  displayName: "Example",
  slug: "example/model",
  canonicalSlug: "example/model-20261201",
  contextWindow: 500_000,
  routing: {
    only: ["host", "other/fp8"],
    ignore: ["host/slow"],
    quantizations: ["fp8", "unknown"],
    max_price: { prompt: 2.1, completion: 6.6 },
    require_parameters: true,
  },
}

const endpoint = {
  tag: "host/fp8",
  quantization: "fp8",
  pricing: { prompt: "0.0000021", completion: "0.0000066" },
  supported_parameters: ["tools", "reasoning", "reasoning_effort", "max_tokens"],
  max_completion_tokens: 262_144,
}

const chat = { tools: [{ type: "function" }] }
const now = () => new Date(0)
const response = (...endpoints: unknown[]) => Response.json({ data: { endpoints } })

describe("Arena endpoint output budget", () => {
  test("only endpoints that could answer the previous request constrain a larger one", async () => {
    const low = { ...endpoint, max_completion_tokens: 32_768 }
    const read = endpointOutputReader(
      async () =>
        response(
          endpoint,
          { ...endpoint, tag: "other/fp8", max_completion_tokens: 131_072 },
          { ...low, tag: "other/fp16" },
          { ...low, tag: "host/slow/fp8" },
          { ...low, tag: "host-2" },
          { ...low, quantization: "int4" },
          { ...low, pricing: { ...low.pricing, prompt: "0.0000022" } },
          { ...low, pricing: { ...low.pricing, completion: "0.0000067" } },
          { ...low, supported_parameters: ["reasoning", "reasoning_effort", "max_tokens"] },
          { ...low, max_completion_tokens: 16_384 },
        ),
      now,
    )
    expect(await read(model, 256_000, chat)).toBe(131_072)
    expect(await read(model, 256_000, {})).toBe(32_768)
    expect(await read(model, 65_536, chat)).toBe(65_536)
    expect(await read({ ...model, limits: { output: 200_000 } }, 256_000, chat)).toBe(131_072)
  })

  test("applies the profile's reasoning and logprob requirements to a shared list", async () => {
    const read = endpointOutputReader(
      async () =>
        response(
          { ...endpoint, supported_parameters: [...endpoint.supported_parameters, "logprobs", "top_logprobs"] },
          { ...endpoint, tag: "other/fp8", max_completion_tokens: 131_072 },
          {
            ...endpoint,
            tag: "host",
            quantization: null,
            max_completion_tokens: 32_768,
            supported_parameters: ["tools", "reasoning", "max_tokens"],
          },
        ),
      now,
    )
    expect(await read(model, 256_000, chat)).toBe(131_072)
    const collecting = { ...model, topLogprobs: 5 }
    expect(await read(collecting, 256_000, { ...chat, logprobs: true, top_logprobs: 5 })).toBe(256_000)
    expect(await read(collecting, 256_000, chat)).toBe(131_072)
    expect(await read({ ...model, reasoningEffort: null }, 256_000, chat)).toBe(32_768)
  })

  test("shares concurrent lookups and refreshes the next request after expiry", async () => {
    let time = 0
    let requests = 0
    const read = endpointOutputReader(
      async () => {
        requests++
        return response({ ...endpoint, max_completion_tokens: requests === 1 ? 131_072 : 32_768 })
      },
      () => new Date(time),
    )
    expect(await read(model, 32_000, chat)).toBe(32_000)
    expect(await read(model, 16_384, chat)).toBe(16_384)
    expect(await read({ ...model, limits: { output: 8_192 } }, 256_000, chat)).toBe(8_192)
    expect(requests).toBe(0)
    expect(await Promise.all([read(model, 256_000, chat), read(model, 256_000, chat)])).toEqual([131_072, 131_072])
    expect(requests).toBe(1)
    time += 16 * 60_000
    expect(await read(model, 256_000, chat)).toBe(32_768)
    expect(requests).toBe(2)
  })

  test("a failed or malformed lookup keeps the old budget and can recover on the next request", async () => {
    const replies = [new Response(null, { status: 503 }), response({ bad: true }), response(endpoint)]
    const read = endpointOutputReader(async () => replies.shift()!, now)
    expect(await read(model, 256_000, chat)).toBe(32_000)
    expect(await read({ ...model, contextWindow: 65_536 }, 256_000, chat)).toBe(16_384)
    expect(await read(model, 256_000, chat)).toBe(256_000)
  })

  test("missing endpoint limits and empty matches cannot silently exclude a provider", async () => {
    const unknown = endpointOutputReader(
      async () =>
        response(endpoint, {
          ...endpoint,
          tag: "other/fp8",
          max_completion_tokens: null,
        }),
      now,
    )
    expect(await unknown(model, 256_000, chat)).toBe(32_000)
    expect(await unknown({ ...model, routing: { only: ["unlisted"] } }, 256_000, chat)).toBe(32_000)
  })
})
