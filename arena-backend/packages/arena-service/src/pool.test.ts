import { describe, expect, spyOn, test } from "bun:test"
import type { ArenaDb } from "./collection"
import {
  DEFAULT_MODEL_OUTPUT_LIMIT,
  MAX_MODEL_OUTPUT_LIMIT,
  modelLimits,
  sampleOne,
  samplePair,
  validateCatalog,
  validateOpenRouter,
  type ModelPool,
  type ModelProfile,
} from "./pool"
import { endpointOutputReader } from "./endpoint-output"
import { createArenaService } from "./service"
import { mediumModel } from "./default-pool"

// The control plane's development profiles, so the expectations name real contestants.
const pool = [
  {
    displayName: "GLM 5.3 FlashX",
    slug: "z-ai/glm-5.3-flashx",
    canonicalSlug: "z-ai/glm-5.3-flashx-20260918",
    contextWindow: 1_048_576,
    routing: {
      sort: "throughput",
      require_parameters: true,
      max_price: { prompt: 2.1, completion: 6.6 },
    },
  },
  {
    displayName: "Qwen 3.8 Max",
    slug: "qwen/qwen3.8-max-0902",
    canonicalSlug: "qwen/qwen3.8-max-20260902",
    contextWindow: 1_000_000,
    routing: {
      sort: "throughput",
      require_parameters: true,
      max_price: { prompt: 3, completion: 9 },
    },
  },
  {
    displayName: "Grok 4.6",
    slug: "x-ai/grok-4.6",
    canonicalSlug: "x-ai/grok-4.6-20260810",
    contextWindow: 500_000,
    routing: {
      sort: "throughput",
      require_parameters: true,
      max_price: { prompt: 3, completion: 9 },
    },
  },
] as const satisfies ModelPool

function catalogModel(profile: ModelProfile) {
  return {
    canonical_slug: profile.canonicalSlug,
    context_length: profile.contextWindow,
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    supported_parameters: ["reasoning", "reasoning_effort", "tool_choice", "tools"],
    reasoning: { supported_efforts: [profile.reasoningEffort ?? "high"] },
  }
}

function sequence(...values: number[]) {
  return () => values.shift() ?? 0
}

describe("Arena model pool", () => {
  test("retries a failed server-side catalog validation", async () => {
    let calls = 0
    const execute = async (_input: string | URL | Request, init?: RequestInit) => {
      calls++
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer server-secret")
      const data = pool.map(catalogModel)
      return Response.json({ data: calls === 1 ? data.slice(0, 2) : data })
    }

    await expect(validateOpenRouter(pool, "server-secret", execute)).rejects.toThrow("Arena contestant is unavailable")
    await expect(validateOpenRouter(pool, "server-secret", execute)).resolves.toEqual(new Map())
    expect(calls).toBe(2)
  })

  test("keeps only positive integer output limits for the exact catalog models", () => {
    const first = { ...catalogModel(pool[0]), top_provider: { max_completion_tokens: 65_536 } }
    for (const invalid of [undefined, null, 0, -1, 2.5, "90000", Number.MAX_SAFE_INTEGER + 1]) {
      const second = { ...catalogModel(pool[1]), top_provider: { max_completion_tokens: invalid } }
      const outputs = validateCatalog(pool, { data: [second, catalogModel(pool[2]), first] })
      expect(outputs).toEqual(new Map([[pool[0].canonicalSlug, 65_536]]))
    }
  })

  test("a catalog output limit below the default leaves a new assignment's cap to its endpoints", async () => {
    const warnings: unknown[][] = []
    const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => void warnings.push(args))
    const saved: { assignments: { model: ModelProfile }[] }[] = []
    const outputs = new Map<string, number>([
      [pool[0].canonicalSlug, 4_096],
      [pool[1].canonicalSlug, 65_536],
    ])
    const arena = createArenaService({
      resolveCaller: async () => ({ id: "user-1" }),
      db: async () =>
        ({
          collection: () => ({
            findOne: async () => null,
            insertOne: async (document: (typeof saved)[number]) => void saved.push(document),
          }),
        }) as unknown as ArenaDb,
      pool: [pool[0], pool[1]],
      openRouterApiKey: "server-secret",
      fetch: async () =>
        Response.json({
          data: [pool[0], pool[1], mediumModel].map((profile) => ({
            ...catalogModel(profile),
            top_provider: { max_completion_tokens: outputs.get(profile.canonicalSlug) },
          })),
        }),
    })
    try {
      const response = await arena.assignments(
        new Request("https://control.test/api/arena/assignments", {
          method: "POST",
          headers: { Authorization: "Bearer session", "Content-Type": "application/json" },
          body: JSON.stringify({ action: "create", kind: "battle", scopeID: "turn-1" }),
        }),
      )
      expect(response.status).toBe(200)
    } finally {
      warn.mockRestore()
    }
    const models = new Map(saved[0]!.assignments.map(({ model }) => [model.canonicalSlug, model]))
    const low = models.get(pool[0].canonicalSlug)!
    expect(low.maxCompletionTokens).toBe(MAX_MODEL_OUTPUT_LIMIT)
    const requested = (response: () => Response) =>
      endpointOutputReader(async () => response(), () => new Date(0))(low, modelLimits(low).output, {})
    const endpoint = (limit: number) => () =>
      Response.json({
        data: {
          endpoints: [
            {
              tag: "host",
              pricing: { prompt: "0", completion: "0" },
              supported_parameters: ["max_tokens", "reasoning", "reasoning_effort"],
              max_completion_tokens: limit,
            },
          ],
        },
      })
    expect(await requested(endpoint(131_072))).toBe(131_072)
    expect(await requested(endpoint(4_096))).toBe(DEFAULT_MODEL_OUTPUT_LIMIT)
    expect(models.get(pool[1].canonicalSlug)!.maxCompletionTokens).toBe(65_536)
    expect(warnings).toEqual([
      ["[arena-service] Ignoring a catalog output limit below the default", pool[0].canonicalSlug, 4_096],
    ])
    // A smaller limit from the profile itself still applies.
    expect(modelLimits({ ...low, limits: { output: 4_096 } }).output).toBe(4_096)
  })

  test("a batch variant sharing the canonical slug cannot supply the chat limit", () => {
    const chat = { ...catalogModel(pool[0]), id: pool[0].slug, top_provider: { max_completion_tokens: 65_536 } }
    const batch = { ...chat, id: `${chat.id}:batch`, top_provider: { max_completion_tokens: 943_718 } }
    const outputs = validateCatalog([pool[0]], { data: [batch, chat] })
    expect(outputs.get(pool[0].canonicalSlug)).toBe(65_536)
    expect(() => validateCatalog([pool[0]], { data: [batch] })).toThrow("Arena contestant is unavailable")
  })

  test("refuses a contestant that cannot read images", () => {
    const data = pool.map((profile, index) => ({
      ...catalogModel(profile),
      architecture: { input_modalities: index === 0 ? ["text"] : ["text", "image"], output_modalities: ["text"] },
    }))

    expect(() => validateCatalog(pool, { data })).toThrow(`Arena contestant cannot read images: ${pool[0].displayName}`)
  })

  test("requires an explicit profile opt-in for reasoning without effort control", () => {
    const model = {
      ...catalogModel(pool[0]),
      supported_parameters: ["reasoning", "tool_choice", "tools"],
      reasoning: { mandatory: false },
    }
    const enabled = { ...pool[0], reasoningEffort: null }

    expect(() => validateCatalog([enabled], { data: [model] })).not.toThrow()
    expect(() => validateCatalog([pool[0]], { data: [model] })).toThrow("does not support high reasoning")
    expect(() =>
      validateCatalog([enabled], {
        data: [{ ...model, supported_parameters: ["tool_choice", "tools"] }],
      }),
    ).toThrow("does not support enabled reasoning")
    expect(() =>
      validateCatalog([enabled], {
        data: [{ ...model, architecture: { input_modalities: ["text"], output_modalities: ["text"] } }],
      }),
    ).toThrow("cannot read images")
  })

  test("collects logprobs only from a model whose catalog lists them, within OpenRouter's range", () => {
    const listed = {
      ...catalogModel(pool[0]),
      supported_parameters: [...catalogModel(pool[0]).supported_parameters, "logprobs", "top_logprobs"],
    }
    const collecting = { ...pool[0], topLogprobs: 5 }

    expect(() => validateCatalog([collecting], { data: [listed] })).not.toThrow()
    expect(() => validateCatalog([pool[0]], { data: [catalogModel(pool[0])] })).not.toThrow()
    expect(() => validateCatalog([collecting], { data: [catalogModel(pool[0])] })).toThrow(
      `Arena contestant does not return logprobs: ${pool[0].displayName}`,
    )
    for (const topLogprobs of [-1, 21, 2.5]) {
      expect(() => validateCatalog([{ ...pool[0], topLogprobs }], { data: [listed] })).toThrow(
        "logprob count is invalid",
      )
    }
  })

  test("the service retries a failed catalog validation and keeps a successful one", async () => {
    let calls = 0
    const arena = createArenaService({
      resolveCaller: async () => ({ id: "user-1" }),
      // No saved pair, which would be answered without reading the catalog.
      db: async () =>
        ({ collection: () => ({ findOne: async () => null, insertOne: async () => {} }) }) as unknown as ArenaDb,
      pool,
      openRouterApiKey: "server-secret",
      fetch: async (input, init) => {
        calls++
        expect(String(input)).toBe("https://openrouter.ai/api/v1/models/user")
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer server-secret")
        const data = [...pool, mediumModel].map(catalogModel)
        return Response.json({ data: calls === 1 ? data.slice(0, 2) : data })
      },
    })
    const create = () =>
      arena.assignments(
        new Request("https://control.test/api/arena/assignments", {
          method: "POST",
          headers: { Authorization: "Bearer session", "Content-Type": "application/json" },
          body: JSON.stringify({ action: "create", kind: "battle", scopeID: "turn-1" }),
        }),
      )

    const failed = await create()
    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual({ error: "Arena contestant is unavailable: Grok 4.6" })
    expect((await create()).status).toBe(200)
    expect((await create()).status).toBe(200)
    expect(calls).toBe(2)
  })

  test("validates only the injected pool against the catalog", () => {
    expect(() => validateCatalog(pool, { data: pool.map(catalogModel) })).not.toThrow()
    expect(() => validateCatalog([pool[0]], { data: [catalogModel(pool[0])] })).not.toThrow()
    expect(() =>
      validateCatalog(pool, {
        data: pool.map((profile) => ({
          ...catalogModel(profile),
          context_length: profile.displayName === "Qwen 3.8 Max" ? 262_144 : profile.contextWindow,
        })),
      }),
    ).toThrow("Arena contestant context window drifted: Qwen 3.8 Max")
  })

  test("rejects invalid private endpoint limits during catalog validation", () => {
    const invalid = { ...pool[0], limits: { output: pool[0].contextWindow } }
    expect(() => validateCatalog([invalid], { data: [catalogModel(invalid)] })).toThrow(
      "Arena model output limit is invalid",
    )
  })

  test("samples contestants from the injected pool", () => {
    expect(samplePair(pool, sequence(0, 0.999)).map((profile) => profile.displayName)).toEqual([
      "GLM 5.3 FlashX",
      "Grok 4.6",
    ])
    expect(samplePair(pool, sequence(0.5, 0)).map((profile) => profile.displayName)).toEqual([
      "Qwen 3.8 Max",
      "GLM 5.3 FlashX",
    ])
    expect(sampleOne(pool, () => 0.5).displayName).toBe("Qwen 3.8 Max")
    expect(sampleOne([pool[2]], () => 0.999).displayName).toBe("Grok 4.6")
    expect(() => samplePair(pool, () => 1)).toThrow("Arena assignment randomness must return a finite value in [0, 1)")
  })
})
