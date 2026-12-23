import { describe, expect, spyOn, test } from "bun:test"
import type { ArenaDb } from "./collection"
import type { Fetch } from "./context"
import { defaultPool, mediumModel, unnamedMediumModel } from "./default-pool"
import { probeRouting } from "./openrouter"
import type { ModelPool } from "./pool"
import { createArenaService, type ArenaServiceOptions } from "./service"

// The proxy never samples from the pool; the service still needs one.
const pool: ModelPool = [
  {
    displayName: "GLM 5.2",
    slug: "z-ai/glm-5.2-20260616",
    canonicalSlug: "z-ai/glm-5.2-20260616",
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
]

function openrouter(options: Partial<ArenaServiceOptions> = {}) {
  return createArenaService({
    resolveCaller: async () => ({ id: "user-1" }),
    db: async () => {
      throw new Error("The Arena store must not be opened")
    },
    pool,
    openRouterApiKey: "server-secret",
    fetch: async () => {
      throw new Error("OpenRouter must not be contacted")
    },
    ...options,
  }).openrouter
}

/**
 * Answers the collections the proxy touches. `assignmentSets` decides
 * which sets a find returns; `recordMetrics` sees each metrics document the
 * proxy writes.
 */
function fakeDb(input: {
  readonly assignmentSets: (filter: Record<string, unknown>) => readonly unknown[]
  readonly recordMetrics?: (document: Record<string, unknown>) => void
  readonly calibration?: Map<string, Record<string, unknown>>
  readonly fileInputSteps?: Map<string, Record<string, unknown>>
}) {
  const calibration = input.calibration ?? new Map<string, Record<string, unknown>>()
  const fileInputSteps = input.fileInputSteps ?? new Map<string, Record<string, unknown>>()
  return {
    collection: (name: string) => {
      if (name === "arenaFileInputSteps") {
        return {
          findOne: async (filter: { _id: string }) => fileInputSteps.get(filter._id) ?? null,
          replaceOne: async (filter: { _id: string }, document: Record<string, unknown>) => {
            fileInputSteps.set(filter._id, document)
            return { acknowledged: true, matchedCount: 0, modifiedCount: 0 }
          },
        }
      }
      if (name === "arenaRequestCalibration") {
        return {
          findOne: async (filter: { _id: string }) => calibration.get(filter._id) ?? null,
          replaceOne: async (filter: { _id: string }, document: Record<string, unknown>) => {
            calibration.set(filter._id, document)
            return { acknowledged: true, matchedCount: 0, modifiedCount: 0 }
          },
        }
      }
      if (name === "arenaAssignmentSets") {
        return {
          find: (filter: Record<string, unknown>) => ({
            toArray: async () => [...input.assignmentSets(filter)],
          }),
        }
      }
      if (name === "arenaAssignmentGenerationMetrics") {
        return {
          replaceOne: async (_filter: unknown, document: Record<string, unknown>) => {
            input.recordMetrics?.(document)
            return { acknowledged: true, matchedCount: 0, modifiedCount: 0 }
          },
        }
      }
      throw new Error(`Unexpected Arena collection: ${name}`)
    },
  } as unknown as ArenaDb
}

const pdfData = "data:application/pdf;base64,JVBERi0xLjQ="
const fileRoutingRefusal = { code: 404, message: "No endpoints found that support file input." }

function endpointCatalog(limits: Record<string, number>) {
  const endpoints = Object.entries(limits).map(([tag, max_completion_tokens]) => ({
    tag,
    quantization: "fp8",
    pricing: { prompt: "0.000001", completion: "0.000002" },
    supported_parameters: ["tools", "max_tokens", "reasoning", "reasoning_effort"],
    max_completion_tokens,
  }))
  return Response.json({ data: { endpoints } })
}

function routingProxy(fetch: Fetch, model = pool[0]!, endpoints: Record<string, number> = { host: 256_000 }) {
  const db = fakeDb({
    assignmentSets: () => [
      { userId: "user-1", scopeID: "routing", assignments: [{ assignmentID: "opaque-id", model }] },
    ],
  })
  const proxy = openrouter({
    db: async () => db,
    fetch: (url, init) => {
      if (String(url) === `https://openrouter.ai/api/v1/models/${model.slug}/endpoints`) {
        return Promise.resolve(endpointCatalog(endpoints))
      }
      return fetch(url, init)
    },
  })
  return (route: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    proxy(
      new Request(`https://control.test/api/openrouter/api/v1/${route}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "routing",
          ...headers,
        },
        body: JSON.stringify({ model: "contestant", ...body }),
      }),
    )
}

const chatPdf = {
  messages: [{ role: "user", content: [{ type: "file", file: { filename: "paper.pdf", file_data: pdfData } }] }],
}

describe("OpenRouter proxy", () => {
  test.each([
    { route: "chat/completions", body: chatPdf, output: { choices: [{ message: { content: "PDF read" } }] } },
    {
      route: "responses",
      body: { input: [{ role: "user", content: [{ type: "input_file", filename: "paper.pdf", file_data: pdfData }] }] },
      output: {
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "PDF read" }] }],
      },
    },
  ])("retries a $route PDF routing refusal with OCR on the same assignment", async ({ route, body, output }) => {
    const sent: Record<string, unknown>[] = []
    const send = routingProxy(async (url, init) => {
      expect(new Request(url).url).toBe(`https://openrouter.ai/api/v1/${route}`)
      sent.push(JSON.parse(await new Response(init?.body).text()))
      return sent.length === 1
        ? Response.json({ error: fileRoutingRefusal }, { status: 404 })
        : Response.json({ ...output, model: pool[0]!.slug, provider: "Private endpoint" })
    })
    const response = await send(route, body)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(output)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({ ...body, model: pool[0]!.slug, provider: pool[0]!.routing })
    expect(sent[0]).not.toHaveProperty("plugins")
    expect(sent[1]).toEqual({ ...sent[0], plugins: [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }] })
  })

  test.each([
    {
      name: "image-only input",
      body: {
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x.test/scan.png" } }] }],
      },
      status: 404,
      error: fileRoutingRefusal,
    },
    {
      name: "non-PDF file input",
      body: {
        messages: [
          {
            role: "user",
            content: [{ type: "file", file: { filename: "paper.pdf", file_data: "data:text/plain;base64,ABC=" } }],
          },
        ],
      },
      status: 404,
      error: fileRoutingRefusal,
    },
    {
      name: "another 404",
      body: chatPdf,
      status: 404,
      error: { code: 404, message: "No endpoints found for private model." },
    },
    {
      name: "quoted routing refusal",
      body: chatPdf,
      status: 404,
      error: { code: 404, message: `Provider returned error: ${fileRoutingRefusal.message}` },
    },
    { name: "non-routing status", body: chatPdf, status: 429, error: fileRoutingRefusal },
    {
      name: "content refusal",
      body: chatPdf,
      status: 404,
      error: { ...fileRoutingRefusal, type: "content_policy_violation" },
    },
  ])("does not start OCR on $name", async ({ body, status, error }) => {
    let calls = 0
    const send = routingProxy(async () => {
      calls++
      return Response.json({ error }, { status })
    })
    const response = await send("chat/completions", body)
    expect(calls).toBe(1)
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({
      error: { message: "Arena contestant request failed", type: "arena_upstream_error" },
    })
  })

  test("does not retry a file routing message received in a stream after output", async () => {
    let calls = 0
    const send = routingProxy(async () => {
      calls++
      return new Response(
        `data: {"choices":[{"delta":{"content":"First answer"}}]}\n\ndata: ${JSON.stringify({ error: fileRoutingRefusal })}\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      )
    })
    const response = await send("chat/completions", { ...chatPdf, stream: true })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toBe(
      'data: {"choices":[{"delta":{"content":"First answer"}}]}\n\n' +
        'data: {"error":{"message":"Arena contestant request failed","type":"arena_upstream_error"}}\n\n',
    )
    expect(calls).toBe(1)
  })

  test.each([
    {
      route: "chat/completions",
      input: { messages: [{ role: "user", content: "x".repeat(20_000) }], max_tokens: 9_999 },
    },
    {
      route: "responses",
      input: {
        input: [{ role: "user", content: [{ type: "input_text", text: "x".repeat(20_000) }] }],
        max_output_tokens: 9_999,
      },
    },
  ])("preflights $route against private endpoint context and output limits", async ({ route, input }) => {
    let model = {
      ...pool[0],
      limits: { context: 4_000, output: 500 },
    }
    let contacted = 0
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "budget", assignments: [{ assignmentID: "opaque-id", model }] },
      ],
    })
    const proxy = openrouter({
      db: async () => db,
      fetch: async () => {
        contacted++
        return Response.json({ choices: [] })
      },
    })
    const invoke = () =>
      proxy(
        new Request(`https://control.test/api/openrouter/api/v1/${route}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "budget",
          },
          body: JSON.stringify({ model: "contestant", ...input }),
        }),
      )

    const narrow = await invoke()
    expect(narrow.status).toBe(413)
    expect(await narrow.json()).toEqual({
      error: { message: "Arena request needs compaction", type: "arena_compaction_required", overflow: true },
    })
    expect(contacted).toBe(0)

    model = { ...pool[0], limits: { context: 100_000, output: 500 } }
    const large = await invoke()
    expect(large.status).toBe(200)
    expect(contacted).toBe(1)
  })

  test("counts instructions, tools, response format and media allowance before contacting the provider", async () => {
    let contacted = false
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "full-request",
          assignments: [
            { assignmentID: "opaque-id", model: { ...pool[0], limits: { context: 20_000, output: 2_000 } } },
          ],
        },
      ],
    })
    const proxy = openrouter({
      db: async () => db,
      fetch: async () => {
        contacted = true
        return Response.json({ choices: [] })
      },
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "full-request",
        },
        body: JSON.stringify({
          model: "contestant",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "x".repeat(60_000) },
                { type: "image_url", image_url: { url: "A".repeat(2_000_000) } },
              ],
            },
          ],
          instructions: "system".repeat(4_000),
          tools: [{ type: "function", function: { name: "read", description: "tool".repeat(4_000), parameters: {} } }],
          response_format: { type: "json_schema", json_schema: { name: "answer", schema: {} } },
        }),
      }),
    )
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({
      error: { message: "Arena request needs compaction", type: "arena_compaction_required", overflow: true },
    })
    expect(contacted).toBe(false)
  })

  test.each([
    { route: "chat/completions", key: "max_tokens", result: 200 },
    { route: "chat/completions", key: "max_completion_tokens", result: 404 },
    { route: "responses", key: "max_output_tokens", result: 200 },
  ])("tries a smaller $key once when no endpoint accepts the parameters", async ({ route, key, result }) => {
    const sent: Record<string, unknown>[] = []
    const send = routingProxy(
      async (url, init) => {
        sent.push(await new Request(url, init).json())
        if (sent.length > 1 && result === 200) return Response.json({ choices: [] })
        const message = "No endpoints found that can handle the requested parameters."
        return Response.json({ error: { code: 404, message } }, { status: 404 })
      },
      { ...pool[0]!, maxCompletionTokens: 131_072 },
    )
    const response = await send(route, { [route === "responses" ? "input" : "messages"]: [], [key]: 256_000 })
    expect(response.status).toBe(result)
    expect(sent.map((body) => body[key])).toEqual([131_072, 32_000])
    expect(sent[1]).toEqual({ ...sent[0], [key]: 32_000 })
    expect(await response.text()).not.toContain("No endpoints")
  })

  test.each([
    { name: "missing model", message: "No endpoints found for private model.", max_tokens: 256_000 },
    {
      name: "provider data policy",
      message: "0 endpoints out of 1 requested are available matching your guardrail restrictions and data policy.",
      max_tokens: 256_000,
    },
    {
      name: "existing small budget",
      message: "No endpoints found that can handle the requested parameters.",
      max_tokens: 32_000,
    },
  ])("does not resend a 404 for $name", async ({ message, max_tokens }) => {
    let attempts = 0
    const send = routingProxy(
      async () => {
        attempts++
        return Response.json({ error: { code: 404, message } }, { status: 404 })
      },
      { ...pool[0]!, maxCompletionTokens: 131_072 },
    )
    const response = await send("chat/completions", { messages: [], max_tokens })
    expect(response.status).toBe(404)
    expect(attempts).toBe(1)
  })

  test("fits a large catalog output to the remaining window before asking for compaction", async () => {
    const outputs: number[] = []
    const send = routingProxy(
      async (url, init) => {
        const body = await new Request(url, init).json()
        outputs.push(body.max_tokens)
        return Response.json({ choices: [] })
      },
      { ...pool[0]!, contextWindow: 100_000, maxCompletionTokens: 90_000 },
    )
    const invoke = (chars: number, max_tokens: number) =>
      send(
        "chat/completions",
        { messages: [{ role: "user", content: "x".repeat(chars) }], max_tokens },
        { "X-Arena-Compaction": "auto" },
      )

    expect((await invoke(1_000, 256_000)).status).toBe(200)
    expect((await invoke(200_000, 256_000)).status).toBe(200)
    expect((await invoke(200_000, 4_096)).status).toBe(200)
    expect(outputs[0]).toBe(90_000)
    // Without a measured sample, allow Core's 15% margin on the estimated input.
    expect(outputs[1]).toBeGreaterThan(41_000)
    expect(outputs[1]).toBeLessThan(41_500)
    expect(outputs[2]).toBe(4_096)
    const compact = await invoke(280_000, 256_000)
    expect(compact.status).toBe(413)
    expect(await compact.json()).toEqual({
      error: { type: "arena_compaction_required", message: "Arena request needs compaction" },
    })
    expect(outputs).toHaveLength(3)
  })

  test("shrinks an uncompacted reply to the Core minimum, then signals a hard overflow", async () => {
    const outputs: number[] = []
    const send = routingProxy(
      async (url, init) => {
        outputs.push((await new Request(url, init).json()).max_tokens)
        return Response.json({ choices: [] })
      },
      { ...pool[0]!, contextWindow: 100_000, maxCompletionTokens: 100_000 },
    )
    const invoke = (chars: number) =>
      send("chat/completions", { messages: [{ role: "user", content: "x".repeat(chars) }], max_tokens: 256_000 })
    expect((await invoke(392_000)).status).toBe(200)
    expect(outputs).toEqual([1_024])
    const past = await invoke(396_000)
    expect(past.status).toBe(413)
    expect(await past.json()).toMatchObject({ error: { type: "arena_compaction_required", overflow: true } })
    expect(outputs).toHaveLength(1)
  })

  test("compacts only a request the engine can compact at the model's level", async () => {
    let contacted = 0
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "level",
          assignments: [
            {
              assignmentID: "opaque-id",
              model: { ...pool[0], limits: { context: 100_000, output: 1_000, compactAt: 10_000 } },
            },
          ],
        },
      ],
    })
    const proxy = openrouter({
      db: async () => db,
      fetch: async () => {
        contacted++
        return Response.json({ choices: [] })
      },
    })
    // 80,000 characters is about 20k estimated tokens: above the level, far below the endpoint.
    const invoke = (compaction?: string, chars = 80_000) =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "level",
            ...(compaction ? { "X-Arena-Compaction": compaction } : {}),
          },
          body: JSON.stringify({ model: "contestant", messages: [{ role: "user", content: "x".repeat(chars) }] }),
        }),
      )

    const auto = await invoke("auto")
    expect(auto.status).toBe(413)
    expect(await auto.json()).toEqual({
      error: { message: "Arena request needs compaction", type: "arena_compaction_required" },
    })
    // Past the endpoint too, so the engine must not resend it unchanged as its summary request.
    const past = await invoke("auto", 420_000)
    expect(past.status).toBe(413)
    expect(await past.json()).toEqual({
      error: { message: "Arena request needs compaction", type: "arena_compaction_required", overflow: true },
    })
    expect(contacted).toBe(0)
    // A summary, a request the engine cannot shrink, and an engine that predates the level all go through.
    expect((await invoke("summary")).status).toBe(200)
    expect((await invoke()).status).toBe(200)
    expect((await invoke("unknown")).status).toBe(200)
    expect(contacted).toBe(3)
  })

  test("scales the estimate by the input the provider measured for the assignment's last call", async () => {
    const calibration = new Map<string, Record<string, unknown>>()
    let promptTokens = 0
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "calibrated",
          assignments: [
            {
              assignmentID: "opaque-id",
              model: { ...pool[0], limits: { context: 100_000, output: 1_000, compactAt: 10_000 } },
            },
          ],
        },
      ],
      calibration,
    })
    const proxy = openrouter({
      db: async () => db,
      fetch: async () =>
        Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: promptTokens } }),
    })
    const invoke = (chars: number) =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "calibrated",
            "X-Arena-Compaction": "auto",
          },
          body: JSON.stringify({ model: "contestant", messages: [{ role: "user", content: "x".repeat(chars) }] }),
        }),
      )

    // About 8k estimated tokens: below the level while nothing has been measured.
    promptTokens = 6_000
    expect((await invoke(16_000)).status).toBe(200)
    const [first] = [...calibration.values()]
    expect(first).toMatchObject({ assignmentID: "opaque-id", promptTokens: 6_000 })
    expect(first?.estimate).toBeGreaterThan(4_000)
    expect(first?.estimate).toBeLessThan(4_100)
    // That call measured 1.5 tokens per estimated token, so the same 8k is now 12k: above the level.
    expect((await invoke(32_000)).status).toBe(413)
    // A tokenizer that counts fewer tokens than the estimate moves the level the other way.
    promptTokens = 2_000
    expect((await invoke(16_000)).status).toBe(200)
    expect((await invoke(36_000)).status).toBe(200)
  })

  test.each([
    [{ code: 403, metadata: { error_type: "content_policy_violation", provider_code: "SAFETY" } }, true],
    [{ code: 403, metadata: { error_type: "access_denied" } }, false],
    [{ code: "data_inspection_failed", message: "private detail" }, true],
    [
      {
        code: 400,
        metadata: {
          raw: JSON.stringify({ error: { type: "data_inspection_failed", message: "private context length detail" } }),
        },
      },
      true,
    ],
    [
      {
        code: 400,
        metadata: {
          error_type: "data_inspection_failed",
          provider_name: "Google AI Studio",
          raw: JSON.stringify({
            error: { code: 400, status: "INVALID_ARGUMENT", message: "Request contains an invalid argument." },
          }),
        },
      },
      true,
    ],
    [
      {
        code: 400,
        metadata: {
          error_type: "invalid_request",
          provider_code: "data_inspection_failed",
        },
      },
      true,
    ],
    [
      {
        code: 400,
        metadata: {
          provider_name: "Alibaba",
          provider_error_code: "data_inspection_failed",
        },
      },
      true,
    ],
    [
      {
        code: 400,
        metadata: {
          raw: JSON.stringify({
            error: { type: "invalid_request_error", code: "conversation_blocked", message: "private provider detail" },
          }),
        },
      },
      "conversation_blocked",
    ],
    [{ code: 400, message: "Invalid tool argument: conversation_blocked" }, false],
    [{ code: 400, message: "Invalid tool argument: data_inspection_failed", metadata: { raw: "not JSON" } }, false],
  ] as const)("returns a blinded terminal error only for a structured policy refusal: %j", async (error, blocked) => {
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "turn",
          assignments: [{ assignmentID: "opaque-id", model: { ...pool[0], slug: "google/gemini-4-carbon" } }],
        },
      ],
    })
    let calls = 0
    const proxy = openrouter({
      db: async () => db,
      fetch: async () => {
        calls++
        return Response.json({ error }, { status: error.code === 403 ? 403 : 400 })
      },
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: { "X-Arena-Assignment-ID": "opaque-id", "X-Arena-Scope-ID": "turn" },
        body: JSON.stringify({
          model: "contestant",
          messages: [{ role: "tool", tool_call_id: "call-1", content: "Plain text" }],
        }),
      }),
    )
    expect(response.status).toBe(!blocked && error.code === 403 ? 403 : 400)
    if (blocked === "conversation_blocked") {
      expect(await response.json()).toEqual({
        error: { type: "arena_conversation_blocked", message: "The provider declined to continue this conversation." },
      })
      expect(calls).toBe(1)
      return
    }
    expect(await response.json()).toEqual({
      error: blocked
        ? { type: "content_filter", message: "A content filter blocked this response." }
        : { type: "arena_upstream_error", message: "Arena contestant request failed" },
    })
    expect(calls).toBe(1)
  })

  test.each([
    [
      {
        code: 403,
        message: "Gemini blocked the request: SAFETY.",
        metadata: { error_type: "content_policy_violation", provider_code: "SAFETY" },
      },
      true,
    ],
    [{ code: 403, message: "Gemini blocked the request: SAFETY.", metadata: { error_type: "access_denied" } }, false],
    [
      {
        code: 400,
        message: "Input text data may contain inappropriate content.",
        metadata: { error_type: "invalid_request", provider_code: "data_inspection_failed" },
      },
      true,
    ],
    [
      {
        code: 400,
        message: "Provider returned error",
        metadata: { provider_name: "Alibaba", provider_error_code: "data_inspection_failed" },
      },
      true,
    ],
    [
      {
        code: 400,
        message: "Provider returned error",
        metadata: {
          raw: JSON.stringify({ error: { code: "DataInspectionFailed", message: "private detail" } }),
        },
      },
      true,
    ],
    [{ code: 400, message: "Invalid tool argument: data_inspection_failed", metadata: { raw: "not JSON" } }, false],
  ] as const)(
    "rewrites an HTTP 200 SSE structured policy refusal into a content_filter finish: %j",
    async (error, blocked) => {
      const recorded: Record<string, unknown>[] = []
      const db = fakeDb({
        assignmentSets: () => [
          {
            userId: "user-1",
            scopeID: "turn",
            assignments: [{ assignmentID: "opaque-id", model: pool[0] }],
          },
        ],
        recordMetrics: (document) => recorded.push(document),
      })
      const generationID = "gen_00000000000000000000000000000042"
      const proxy = openrouter({
        db: async () => db,
        fetch: async () =>
          new Response(
            ": OPENROUTER PROCESSING\n\n" +
              `data: ${JSON.stringify({
                id: "gen-upstream-1",
                object: "chat.completion.chunk",
                model: "qwen/qwen4-max",
                provider: "Alibaba",
                choices: [],
                error,
              })}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          ),
      })
      const response = await proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn",
            "X-Arena-Generation-ID": generationID,
          },
          body: JSON.stringify({ model: "contestant", stream: true, messages: [] }),
        }),
      )
      expect(response.status).toBe(200)
      const body = await response.text()
      expect(body).not.toContain("Alibaba")
      expect(body).not.toContain("Gemini blocked")
      expect(body).not.toContain("inappropriate content")
      expect(body).not.toContain("data_inspection_failed")
      const events = body
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice("data:".length).trim()) as unknown)
      expect(events).toEqual(
        blocked
          ? [
              {
                id: generationID,
                choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }],
              },
            ]
          : [{ error: { message: "Arena contestant request failed", type: "arena_upstream_error" } }],
      )
      if (blocked) expect(recorded[0]).toMatchObject({ provider: "Alibaba", finishReason: "content_filter" })
    },
  )

  test("does not append a retryable stream error when the upstream drops after an SSE inspection refusal", async () => {
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "turn",
          assignments: [{ assignmentID: "opaque-id", model: pool[0] }],
        },
      ],
    })
    const generationID = "gen_00000000000000000000000000000043"
    const proxy = openrouter({
      db: async () => db,
      fetch: async () => {
        const encoder = new TextEncoder()
        let step = 0
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (step++ === 0) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    id: "gen-upstream-2",
                    object: "chat.completion.chunk",
                    provider: "Alibaba",
                    choices: [],
                    error: {
                      code: 400,
                      message: "Input text data may contain inappropriate content.",
                      metadata: { error_type: "invalid_request", provider_code: "data_inspection_failed" },
                    },
                  })}\n\n`,
                ),
              )
              return
            }
            controller.error(new Error("connection reset"))
          },
        })
        return new Response(body, { headers: { "content-type": "text/event-stream" } })
      },
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn",
          "X-Arena-Generation-ID": generationID,
        },
        body: JSON.stringify({ model: "contestant", stream: true, messages: [] }),
      }),
    )
    const body = await response.text()
    expect(body).not.toContain("arena_retryable_stream_error")
    const events = body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice("data:".length).trim()) as unknown)
    expect(events).toEqual([
      {
        id: generationID,
        choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }],
      },
    ])
  })

  test("turns an HTTP 200 JSON structured inspection refusal into a blinded HTTP 400 content filter", async () => {
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "turn",
          assignments: [{ assignmentID: "opaque-id", model: pool[0] }],
        },
      ],
    })
    const proxy = openrouter({
      db: async () => db,
      fetch: async () =>
        Response.json({
          error: {
            code: 400,
            message: "Input text data may contain inappropriate content.",
            metadata: { error_type: "invalid_request", provider_code: "data_inspection_failed" },
          },
        }),
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: { "X-Arena-Assignment-ID": "opaque-id", "X-Arena-Scope-ID": "turn" },
        body: JSON.stringify({ model: "contestant", messages: [] }),
      }),
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: { type: "content_filter", message: "A content filter blocked this response." },
    })
  })

  test("records a filtered stream as an error and keeps the usage it carried", async () => {
    const written: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => written.push(document),
    })
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await openrouter({
        db: async () => db,
        fetch: async () =>
          new Response(
            'data: {"id":"upstream-1","provider":"Alibaba","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":"content_filter"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"cost":0.01}}\n\n' +
              "data: [DONE]\n",
            { headers: { "content-type": "text/event-stream" } },
          ),
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_00000000000000000000000000000044",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
        }),
      )
      expect(response.status).toBe(200)
      const body = await response.text()
      expect(body).not.toContain("Alibaba")
      expect(body).not.toContain("cost")
      expect(body).toContain("content_filter")
      expect(body).toContain("partial")
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        outcome: "error",
        finishReason: "content_filter",
        provider: "Alibaba",
        usage: { promptTokens: 10, completionTokens: 5 },
      })
    } finally {
      error.mockRestore()
    }
  })

  test("keeps usage that arrives after a filtered stream's finish", async () => {
    const written: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => written.push(document),
    })
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await openrouter({
        db: async () => db,
        fetch: async () =>
          new Response(
            'data: {"id":"upstream-1","provider":"Alibaba","choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}\n\n' +
              'data: {"id":"upstream-1","choices":[],"usage":{"prompt_tokens":20,"completion_tokens":7}}\n\n' +
              "data: [DONE]\n",
            { headers: { "content-type": "text/event-stream" } },
          ),
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_00000000000000000000000000000045",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
        }),
      )
      expect(response.status).toBe(200)
      await response.text()
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        outcome: "error",
        finishReason: "content_filter",
        usage: { promptTokens: 20, completionTokens: 7 },
      })
    } finally {
      error.mockRestore()
    }
  })

  test("blinds a complete response whose choice finished on a content filter and records it as an error", async () => {
    const written: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => written.push(document),
    })
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await openrouter({
        db: async () => db,
        fetch: async () =>
          Response.json({
            id: "upstream-1",
            provider: "Alibaba",
            choices: [{ message: { content: "partial answer" }, finish_reason: "content_filter" }],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 4,
              cost: 0.01,
              cost_details: { upstream_inference_cost: 1 },
            },
          }),
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_00000000000000000000000000000046",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: false }),
        }),
      )
      expect(response.status).toBe(400)
      // The engine records the refused call's tokens from this body; the answer, provider and cost stay behind.
      expect(await response.json()).toEqual({
        error: { type: "content_filter", message: "A content filter blocked this response." },
        usage: { prompt_tokens: 12, completion_tokens: 4 },
      })
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        outcome: "error",
        finishReason: "content_filter",
        usage: { promptTokens: 12, completionTokens: 4 },
      })
    } finally {
      error.mockRestore()
    }
  })

  test("blinds a complete response carrying a content_filter error and records it as an error", async () => {
    const written: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => written.push(document),
    })
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await openrouter({
        db: async () => db,
        fetch: async () => Response.json({ error: { type: "content_filter", message: "private policy detail" } }),
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_00000000000000000000000000000047",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: false }),
        }),
      )
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: { type: "content_filter", message: "A content filter blocked this response." },
      })
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({ outcome: "error", finishReason: "content_filter" })
    } finally {
      error.mockRestore()
    }
  })

  test("sanitizes recognized provider context overflow refusals", async () => {
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "overflow", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
    })
    const proxy = openrouter({
      db: async () => db,
      fetch: async () =>
        Response.json({ error: { code: "context_length_exceeded", message: "private model 999999" } }, { status: 400 }),
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-SCOPE-ID": "overflow",
        },
        body: JSON.stringify({ model: "contestant", messages: [] }),
      }),
    )
    expect(response.status).toBe(413)
    // Marked as the provider's own refusal, with none of its text or numbers.
    expect(await response.json()).toEqual({
      error: { message: "Arena request needs compaction", type: "arena_compaction_required", overflow: true },
    })
  })

  test("answers a provider's temporary model suspension as a busy provider, with none of its text", async () => {
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "suspended", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
    })
    // OpenRouter's answer while Anthropic suspended claude-opus-5-5 for its account on 2026-12-15.
    const raw = {
      type: "error",
      error: {
        type: "permission_error",
        message: 'model: "claude-opus-5-5" is suspended for this account until 2026-12-15T07:17:34Z.',
        details: { error_code: "model_access_suspended" },
      },
    }
    const proxy = openrouter({
      db: async () => db,
      fetch: async () =>
        Response.json(
          {
            error: {
              message: "Provider returned error",
              code: 403,
              metadata: {
                raw: JSON.stringify(raw),
                provider_name: "Anthropic",
                is_byok: false,
                provider_error_code: "model_access_suspended",
              },
            },
          },
          { status: 403 },
        ),
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: { "X-Arena-Assignment-ID": "opaque-id", "X-Arena-Scope-ID": "suspended" },
        body: JSON.stringify({ model: "contestant", messages: [] }),
      }),
    )
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: { message: "Arena contestant request failed", type: "arena_upstream_error" },
    })
  })

  test("answers a provider refusing OpenRouter's account as a busy provider, and passes other provider errors", async () => {
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "refused", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
    })
    // OpenRouter's answer while Google refused its Gemini calls on 2026-12-15.
    const providerError = (code: string) =>
      Response.json(
        {
          error: {
            message: "Provider returned error",
            code: 502,
            metadata: {
              raw: JSON.stringify({
                error: {
                  code: Number(code),
                  message:
                    "Access requires an eligible paid billing account in a supported region, subject to our terms and policies.",
                  status: "PERMISSION_DENIED",
                },
              }),
              provider_name: "Google",
              is_byok: false,
              provider_error_code: code,
            },
          },
        },
        { status: 502 },
      )
    const send = async (code: string) => {
      const proxy = openrouter({ db: async () => db, fetch: async () => providerError(code) })
      return proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: { "X-Arena-Assignment-ID": "opaque-id", "X-Arena-Scope-ID": "refused" },
          body: JSON.stringify({ model: "contestant", messages: [] }),
        }),
      )
    }
    const refused = await send("403")
    expect(refused.status).toBe(503)
    expect(await refused.json()).toEqual({
      error: { message: "Arena contestant request failed", type: "arena_upstream_error" },
    })
    expect((await send("401")).status).toBe(503)
    // Any other provider failure keeps its status.
    expect((await send("500")).status).toBe(502)
  })

  test.each(["done", "eof", "unterminated-eof"])(
    "flushes buffered reasoning at %s without a finish event",
    async (ending) => {
      const db = fakeDb({
        assignmentSets: () => [
          { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
        ],
      })
      const delta = {
        reasoning_details: [{ type: "reasoning.text", text: "Private thought", signature: "signature", index: 0 }],
      }
      const chunk = `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}`
      let body: Record<string, unknown> | undefined
      const proxy = openrouter({
        db: async () => db,
        fetch: async (_input, init) => {
          body = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
          return new Response(chunk + (ending === "done" ? "\n\ndata: [DONE]" : ending === "eof" ? "\n\n" : ""), {
            headers: { "content-type": "text/event-stream" },
          })
        },
      })
      const invoke = (messages: unknown[]) =>
        proxy(
          new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Arena-Assignment-ID": "opaque-id",
              "X-Arena-Scope-ID": "turn-1",
            },
            body: JSON.stringify({ model: "contestant", messages, stream: true }),
          }),
        )
      const text = await (await invoke([])).text()
      expect(text).not.toContain("Private thought")
      expect(text).not.toContain("signature")
      const events = text
        .split("\n\n")
        .map((event) => event.trim())
        .filter(Boolean)
      const details = events
        .filter((event) => event !== "data: [DONE]")
        .flatMap((event) => {
          const value = JSON.parse(event.slice(6)) as { choices: { delta: { reasoning_details: unknown[] } }[] }
          return value.choices.flatMap((choice) => choice.delta.reasoning_details)
        })
      expect(details.filter((detail) => (detail as { type: string }).type === "reasoning.encrypted")).toHaveLength(1)
      if (ending === "done") expect(events.at(-1)).toBe("data: [DONE]")
      await (await invoke([{ role: "assistant", reasoning_details: details }])).text()
      expect(body?.messages).toEqual([{ role: "assistant", ...delta }])
    },
  )

  test.each([false, true])(
    "redacts nested Responses reasoning and restores it for continuation (stream=%s)",
    async (stream) => {
      const db = fakeDb({
        assignmentSets: () => [
          {
            userId: "user-1",
            scopeID: "turn-1",
            assignments: [{ assignmentID: "opaque-id", model: pool[0] }],
          },
        ],
      })
      const item = {
        type: "reasoning",
        id: "rs_private",
        summary: [{ type: "summary_text", text: "private deliberation" }],
        encrypted_content: "private signature",
      }
      const upstream = { id: "private-response", model: "private-model", output: [item] }
      let body: Record<string, unknown> | undefined
      const proxy = openrouter({
        db: async () => db,
        fetch: async (_input, init) => {
          body = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
          return stream
            ? new Response(
                `data: ${JSON.stringify({ type: "response.completed", response: upstream })}\n\ndata: [DONE]\n\n`,
                { headers: { "content-type": "text/event-stream" } },
              )
            : Response.json(upstream)
        },
      })
      const invoke = (input: unknown[]) =>
        proxy(
          new Request("https://control.test/api/openrouter/api/v1/responses", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Arena-Assignment-ID": "opaque-id",
              "X-Arena-Scope-ID": "turn-1",
            },
            body: JSON.stringify({ model: "contestant", input, stream }),
          }),
        )
      const response = await invoke([])
      const text = await response.text()
      expect(text).not.toContain("private")
      expect(text).toContain("Thinking redacted")
      const payload = JSON.parse(stream ? text.split("\n")[0]!.slice(6) : text) as {
        output: unknown[]
        response: { output: unknown[] }
      }
      await (await invoke(stream ? payload.response.output : payload.output)).text()
      expect(body?.input).toEqual([item])
    },
  )

  test("keeps reasoning pins until file input is refused, then drops them and remembers it", async () => {
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
    })
    const details = [
      { type: "reasoning.encrypted", data: "upstream-pin", format: "unknown", id: "rs_upstream" },
      { type: "reasoning.text", text: "Private thought", index: 0 },
    ]
    const sent: Record<string, unknown>[] = []
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        const body = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        sent.push(body)
        const pinned = JSON.stringify(body.messages ?? []).includes("upstream-pin")
        if (pinned && JSON.stringify(body.messages).includes('"type":"file"')) {
          return Response.json({ error: fileRoutingRefusal }, { status: 404 })
        }
        return Response.json({
          choices: [{ message: { role: "assistant", content: "ok", reasoning_details: details } }],
        })
      },
    })
    const invoke = (messages: unknown[]) =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", messages }),
        }),
      )
    const first = (await (await invoke([])).json()) as {
      choices: { message: { reasoning_details: unknown[] } }[]
    }
    const assistant = {
      role: "assistant",
      content: "ok",
      reasoning_details: first.choices[0]!.message.reasoning_details,
    }
    const file = {
      role: "user",
      content: [
        { type: "text", text: "Attached media from tool result:" },
        { type: "file", file: { filename: "paper.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjQ=" } },
      ],
    }
    sent.length = 0
    // The first file request goes out with its pin. Only the refusal drops it.
    expect((await invoke([assistant, file])).status).toBe(200)
    expect(sent.map((body) => body.messages)).toEqual([
      [{ role: "assistant", content: "ok", reasoning_details: details }, file],
      [{ role: "assistant", content: "ok", reasoning_details: [details[1]] }, file],
    ])
    expect(sent[1]).not.toHaveProperty("plugins")
    // The side's next file request skips the refused attempt.
    sent.length = 0
    expect((await invoke([assistant, file])).status).toBe(200)
    expect(sent.map((body) => body.messages)).toEqual([
      [{ role: "assistant", content: "ok", reasoning_details: [details[1]] }, file],
    ])
    // A request without a file part keeps the pin, and an image is not file input.
    const plain = { role: "user", content: "continue" }
    const image = { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }
    sent.length = 0
    await (await invoke([assistant, plain])).text()
    await (await invoke([assistant, image])).text()
    expect(sent.map((body) => body.messages)).toEqual([
      [{ role: "assistant", content: "ok", reasoning_details: details }, plain],
      [{ role: "assistant", content: "ok", reasoning_details: details }, image],
    ])
  })

  test("asks for OCR after a refusal without reasoning, and starts there on the side's next call", async () => {
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
    })
    const item = { type: "reasoning", id: "rs_private", summary: [], encrypted_content: "upstream-pin" }
    const sent: Record<string, unknown>[] = []
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        const body = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        sent.push(body)
        if (JSON.stringify(body.input ?? []).includes("input_file") && !body.plugins) {
          return Response.json({ error: fileRoutingRefusal }, { status: 404 })
        }
        return Response.json({ id: "private-response", output: [item] })
      },
    })
    const invoke = (input: unknown[]) =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/responses", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", input }),
        }),
      )
    const first = (await (await invoke([])).json()) as { output: unknown[] }
    const file = {
      role: "user",
      content: [
        { type: "input_text", text: "Attached media from tool result:" },
        { type: "input_file", filename: "paper.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjQ=" },
      ],
    }
    const ocr = [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }]
    sent.length = 0
    expect((await invoke([...first.output, file])).status).toBe(200)
    expect(sent).toHaveLength(3)
    expect(sent[0]!.input).toEqual([item, file])
    expect(sent[1]!.input).toEqual([file])
    expect(sent[1]).not.toHaveProperty("plugins")
    expect(sent[2]).toEqual({ ...sent[1], plugins: ocr })
    sent.length = 0
    expect((await invoke([...first.output, file])).status).toBe(200)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.input).toEqual([file])
    expect(sent[0]!.plugins).toEqual(ocr)
  })

  test("sends a file request whose history holds signatures from two Gemini providers", async () => {
    const gemini = { ...pool[0]!, slug: "google/gemini-4-carbon", canonicalSlug: "google/gemini-4-carbon" }
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: gemini }] },
      ],
    })
    const sent: Record<string, unknown>[] = []
    let provider = "Google"
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        sent.push(JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>)
        return Response.json({
          provider,
          choices: [
            {
              message: {
                role: "assistant",
                content: "ok",
                reasoning_details: [
                  { type: "reasoning.encrypted", data: `sig-${provider}`, format: "google-gemini-v1" },
                ],
              },
            },
          ],
        })
      },
    })
    const invoke = (messages: unknown[]) =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", messages }),
        }),
      )
    const answer = async (messages: unknown[]) => {
      const body = (await (await invoke(messages)).json()) as { choices: { message: Record<string, unknown> }[] }
      return body.choices[0]!.message
    }
    const vertex = await answer([{ role: "user", content: "hi" }])
    provider = "Google AI Studio"
    const studio = await answer([{ role: "user", content: "hi" }])
    const file = { role: "user", content: [{ type: "file", file: { filename: "paper.pdf", file_data: pdfData } }] }
    // Only the newest signer's signatures go, pinned to it, with or without a file part.
    for (const last of [{ role: "user", content: "go on" }, file]) {
      sent.length = 0
      expect((await invoke([vertex, studio, last])).status).toBe(200)
      expect(sent).toHaveLength(1)
      expect(sent[0]!.provider).toEqual({ ...gemini.routing, only: ["google-ai-studio"] })
      expect(JSON.stringify(sent[0]!.messages)).toContain("sig-Google AI Studio")
      expect(JSON.stringify(sent[0]!.messages)).not.toContain('sig-Google"')
    }
  })

  test("drops an older Gemini signer's text signatures and keeps the text", async () => {
    const gemini = { ...pool[0]!, slug: "google/gemini-4-carbon", canonicalSlug: "google/gemini-4-carbon" }
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: gemini }] },
      ],
    })
    const sent: Record<string, unknown>[] = []
    let provider = "Google"
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        sent.push(JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>)
        const detail =
          provider === "Google"
            ? { type: "reasoning.text", text: "thought", signature: "sig-vertex", format: "google-gemini-v1" }
            : { type: "reasoning.encrypted", data: "sig-studio", format: "google-gemini-v1" }
        return Response.json({
          provider,
          choices: [{ message: { role: "assistant", content: "ok", reasoning_details: [detail] } }],
        })
      },
    })
    const invoke = (messages: unknown[]) =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", messages }),
        }),
      )
    const answer = async (messages: unknown[]) => {
      const body = (await (await invoke(messages)).json()) as { choices: { message: Record<string, unknown> }[] }
      return body.choices[0]!.message
    }
    const vertex = await answer([{ role: "user", content: "hi" }])
    provider = "Google AI Studio"
    const studio = await answer([{ role: "user", content: "hi" }])
    sent.length = 0
    expect((await invoke([vertex, studio, { role: "user", content: "go on" }])).status).toBe(200)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.provider).toEqual({ ...gemini.routing, only: ["google-ai-studio"] })
    expect(JSON.stringify(sent[0]!.messages)).not.toContain("sig-vertex")
    expect(JSON.stringify(sent[0]!.messages)).toContain("sig-studio")
    expect(JSON.stringify(sent[0]!.messages)).toContain("thought")
  })

  const busy = (status: number, provider: string) =>
    Response.json(
      { error: { message: "Provider returned error", code: status, metadata: { provider_name: provider } } },
      { status },
    )

  test.each([
    { route: "chat/completions", key: "max_tokens", requested: 256_000 },
    { route: "chat/completions", key: "max_completion_tokens", requested: 150_000 },
    { route: "responses", key: "max_output_tokens", requested: 256_000 },
  ])("recomputes $key from the original request after excluding a busy host", async ({ route, key, requested }) => {
    const sent: Record<string, unknown>[] = []
    const routing = { ...pool[0]!.routing, only: ["first", "second/fp8"] }
    const send = routingProxy(
      async (url, init) => {
        sent.push(await new Request(url, init).json())
        return sent.length === 1 ? busy(429, "First") : Response.json({ choices: [] })
      },
      { ...pool[0]!, routing, maxCompletionTokens: 450_000 },
      { "first/fp8": 131_072, "second/fp8": 262_144 },
    )
    const body = { [route === "responses" ? "input" : "messages"]: [], [key]: requested }
    expect((await send(route, body)).status).toBe(200)
    expect(sent.map((request) => request[key])).toEqual([131_072, requested])
    expect(sent[1]?.provider).toEqual({ ...routing, ignore: ["first"] })
    expect((await send(route, body)).status).toBe(200)
    expect(sent[2]?.[key]).toBe(131_072)
  })

  test("keeps an explicit parameter fallback when a later retry excludes a busy host", async () => {
    const outputs: number[] = []
    const send = routingProxy(
      async (url, init) => {
        outputs.push((await new Request(url, init).json()).max_tokens)
        if (outputs.length === 1) {
          const message = "No endpoints found that can handle the requested parameters."
          return Response.json({ error: { code: 404, message } }, { status: 404 })
        }
        if (outputs.length === 2) return busy(503, "First")
        return Response.json({ choices: [] })
      },
      { ...pool[0]!, maxCompletionTokens: 256_000 },
      { first: 131_072, second: 256_000 },
    )
    expect((await send("chat/completions", { messages: [], max_tokens: 256_000 })).status).toBe(200)
    expect(outputs).toEqual([131_072, 32_000, 32_000])
  })

  test("retries a call a busy provider refused once without that provider", async () => {
    const sol = {
      ...pool[0]!,
      slug: "openai/gpt-6.2-sol",
      canonicalSlug: "openai/gpt-6.2-sol",
      routing: { sort: "throughput", require_parameters: true, only: ["openai", "azure", "amazon-bedrock"] },
    }
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: sol }] },
      ],
    })
    const sent: Record<string, unknown>[] = []
    let answers: Response[] = []
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        sent.push(JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>)
        return answers.shift() ?? Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] })
      },
    })
    const invoke = () =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", messages: [{ role: "user", content: "hi" }] }),
        }),
      )

    for (const status of [429, 503]) {
      sent.length = 0
      answers = [busy(status, "Amazon Bedrock")]
      expect((await invoke()).status).toBe(200)
      expect(sent).toHaveLength(2)
      expect(sent[0]!.provider).toEqual(sol.routing)
      expect(sent[1]!.provider).toEqual({ ...sol.routing, ignore: ["amazon-bedrock"] })
    }

    // Once only: a second busy provider's refusal goes back to the engine, which retries it.
    sent.length = 0
    answers = [busy(429, "Amazon Bedrock"), busy(429, "Azure")]
    expect((await invoke()).status).toBe(429)
    expect(sent).toHaveLength(2)

    // A fallback excluded by the account's data policy leaves the original route busy.
    const noEligibleFallback = () =>
      Response.json(
        {
          error: {
            code: 404,
            message:
              "0 endpoints out of 1 requested are available matching your guardrail restrictions and data policy.",
          },
        },
        { status: 404 },
      )
    const limited = busy(429, "Amazon Bedrock")
    limited.headers.set("retry-after", "3")
    sent.length = 0
    answers = [limited, noEligibleFallback()]
    const transient = await invoke()
    expect(transient.status).toBe(429)
    expect(transient.headers.get("retry-after")).toBe("3")
    expect(sent).toHaveLength(2)
    expect(sent[1]!.provider).toEqual({ ...sol.routing, ignore: ["amazon-bedrock"] })
    // The engine's next attempt starts with the original approved routing.
    expect((await invoke()).status).toBe(200)
    expect(sent[2]!.provider).toEqual(sol.routing)
    answers = [noEligibleFallback()]
    expect((await invoke()).status).toBe(404)
    answers = [
      busy(429, "Amazon Bedrock"),
      Response.json({ error: { code: 404, message: "Model not found" } }, { status: 404 }),
    ]
    expect((await invoke()).status).toBe(404)

    // Other refusals are about the request, not the provider.
    sent.length = 0
    answers = [busy(400, "Amazon Bedrock")]
    expect((await invoke()).status).toBe(400)
    expect(sent).toHaveLength(1)
  })

  test("does not leave out the only provider a model's policy allows", async () => {
    const model = {
      ...pool[0]!,
      routing: { sort: "throughput", require_parameters: true, only: ["amazon-bedrock/us-east-1"] },
    }
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model }] },
      ],
    })
    let calls = 0
    const proxy = openrouter({
      db: async () => db,
      fetch: async () => {
        calls++
        return busy(429, "Amazon Bedrock")
      },
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
        },
        body: JSON.stringify({ model: "contestant", messages: [{ role: "user", content: "hi" }] }),
      }),
    )
    expect(response.status).toBe(429)
    expect(calls).toBe(1)
  })

  test("moves a Gemini side off its busy signer without the signatures, then pins it to the new signer", async () => {
    const gemini = {
      ...pool[0]!,
      slug: "google/gemini-4-carbon",
      canonicalSlug: "google/gemini-4-carbon",
      maxCompletionTokens: 450_000,
      routing: { sort: "throughput", require_parameters: true, only: ["google-vertex", "google-ai-studio"] },
    }
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: gemini }] },
      ],
    })
    const sent: Record<string, unknown>[] = []
    let refuse: string | undefined
    let catalogReads = 0
    const proxy = openrouter({
      db: async () => db,
      fetch: async (url, init) => {
        if (String(url).endsWith("/endpoints")) {
          catalogReads++
          return endpointCatalog({ "google-ai-studio": 32_768, "google-vertex/global": 450_000 })
        }
        const body = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        sent.push(body)
        if (refuse) {
          const response = busy(503, refuse)
          refuse = undefined
          return response
        }
        // Start on AI Studio, respecting the signer's pin and any busy host on subsequent calls.
        const routing = body.provider as { only?: string[]; ignore?: string[] }
        const studio = routing.only?.includes("google-ai-studio") && !routing.ignore?.includes("google-ai-studio")
        const provider = studio ? "Google AI Studio" : "Google"
        return Response.json({
          provider,
          choices: [
            {
              message: {
                role: "assistant",
                content: "ok",
                reasoning_details: [
                  { type: "reasoning.encrypted", data: `sig-${provider}`, format: "google-gemini-v1" },
                ],
              },
            },
          ],
        })
      },
    })
    const invoke = (messages: unknown[]) =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", messages }),
        }),
      )
    const answer = async (messages: unknown[]) => {
      const response = await invoke(messages)
      expect(response.status).toBe(200)
      const body = (await response.json()) as { choices: { message: Record<string, unknown> }[] }
      return body.choices[0]!.message
    }

    const studio = await answer([{ role: "user", content: "hi" }])
    expect(sent[0]!.max_tokens).toBe(32_768)
    sent.length = 0
    refuse = "Google AI Studio"
    const vertex = await answer([{ role: "user", content: "hi" }, studio, { role: "user", content: "go on" }])
    expect(sent).toHaveLength(2)
    expect(sent.map((request) => request.max_tokens)).toEqual([32_768, 256_000])
    expect(sent[0]!.provider).toEqual({ ...gemini.routing, only: ["google-ai-studio"] })
    expect(sent[1]!.provider).toEqual({ ...gemini.routing, ignore: ["google-ai-studio"] })
    expect(JSON.stringify(sent[1]!.messages)).not.toContain("sig-")

    sent.length = 0
    await answer([{ role: "user", content: "hi" }, studio, { role: "user", content: "go on" }, vertex])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.provider).toEqual({ ...gemini.routing, only: ["google-vertex"] })
    expect(sent[0]!.max_tokens).toBe(256_000)
    expect(JSON.stringify(sent[0]!.messages)).toContain('sig-Google"')
    expect(JSON.stringify(sent[0]!.messages)).not.toContain("sig-Google AI Studio")

    sent.length = 0
    refuse = "Google"
    await answer([{ role: "user", content: "hi" }, vertex, { role: "user", content: "continue" }])
    expect(sent.map((request) => request.max_tokens)).toEqual([256_000, 32_768])
    expect(sent[1]!.provider).toEqual({ ...gemini.routing, ignore: ["google-vertex"] })
    expect(catalogReads).toBe(1)
  })

  test("sends a refused Claude file request to OCR with its reasoning, and starts there next time", async () => {
    const claude = { ...pool[0]!, slug: "anthropic/claude-opus-5-5", canonicalSlug: "anthropic/claude-opus-5-5" }
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: claude }] },
      ],
    })
    const details = [{ type: "reasoning.encrypted", data: "redacted-thinking", format: "anthropic-claude-v1" }]
    const sent: Record<string, unknown>[] = []
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        const body = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        sent.push(body)
        if (JSON.stringify(body.messages ?? []).includes('"type":"file"') && !body.plugins) {
          return Response.json({ error: fileRoutingRefusal }, { status: 404 })
        }
        return Response.json({
          choices: [{ message: { role: "assistant", content: "ok", reasoning_details: details } }],
        })
      },
    })
    const invoke = (messages: unknown[]) =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", messages }),
        }),
      )
    const first = (await (await invoke([])).json()) as { choices: { message: Record<string, unknown> }[] }
    const assistant = {
      role: "assistant",
      content: "ok",
      reasoning_details: first.choices[0]!.message.reasoning_details,
    }
    const file = { role: "user", content: [{ type: "file", file: { filename: "paper.pdf", file_data: pdfData } }] }
    const ocr = [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }]
    sent.length = 0
    expect((await invoke([assistant, file])).status).toBe(200)
    expect(sent).toHaveLength(2)
    expect(sent[1]!.messages).toEqual(sent[0]!.messages)
    expect(JSON.stringify(sent[1]!.messages)).toContain("redacted-thinking")
    expect(sent[1]!.plugins).toEqual(ocr)
    sent.length = 0
    expect((await invoke([assistant, file])).status).toBe(200)
    expect(sent).toHaveLength(1)
    expect(JSON.stringify(sent[0]!.messages)).toContain("redacted-thinking")
    expect(sent[0]!.plugins).toEqual(ocr)
  })

  test("remembers no step when the retry that would prove it fails", async () => {
    let ocrStatus = 503
    const sent: Record<string, unknown>[] = []
    const send = routingProxy(async (_url, init) => {
      const body = JSON.parse(await new Response(init?.body).text()) as Record<string, unknown>
      sent.push(body)
      if (!body.plugins) return Response.json({ error: fileRoutingRefusal }, { status: 404 })
      return ocrStatus === 200
        ? Response.json({ choices: [{ message: { content: "PDF read" } }] })
        : Response.json({ error: { code: ocrStatus, message: "busy" } }, { status: ocrStatus })
    })
    expect((await send("chat/completions", chatPdf)).status).toBe(503)
    sent.length = 0
    ocrStatus = 200
    expect((await send("chat/completions", chatPdf)).status).toBe(200)
    // Nothing was remembered, so the side starts with its normal request again.
    expect(sent.map((body) => body.plugins)).toEqual([
      undefined,
      [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }],
    ])
    sent.length = 0
    expect((await send("chat/completions", chatPdf)).status).toBe(200)
    expect(sent).toHaveLength(1)
  })

  test("runs Gemini's tool-result rewrite after a file retry when the retry needs it", async () => {
    const gemini = { ...pool[0]!, slug: "google/gemini-4-carbon", canonicalSlug: "google/gemini-4-carbon" }
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: gemini }] },
      ],
    })
    const sent: Record<string, unknown>[] = []
    const plainToolResult = { role: "tool", tool_call_id: "call-1", content: "file listing" }
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        const body = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        sent.push(body)
        const text = JSON.stringify(body.messages ?? [])
        if (text.includes("sig-")) return Response.json({ error: fileRoutingRefusal }, { status: 404 })
        if (text.includes('"content":"file listing"')) {
          return Response.json(
            {
              error: {
                code: 400,
                message: "Provider returned error",
                metadata: {
                  provider_name: "Google AI Studio",
                  raw: JSON.stringify({
                    error: { code: 400, status: "INVALID_ARGUMENT", message: "Request contains an invalid argument." },
                  }),
                },
              },
            },
            { status: 400 },
          )
        }
        return Response.json({
          provider: "Google",
          choices: [
            {
              message: {
                role: "assistant",
                content: "ok",
                reasoning_details: [{ type: "reasoning.encrypted", data: "sig-vertex", format: "google-gemini-v1" }],
              },
            },
          ],
        })
      },
    })
    const invoke = (messages: unknown[]) =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", messages }),
        }),
      )
    const first = (await (await invoke([{ role: "user", content: "hi" }])).json()) as {
      choices: { message: Record<string, unknown> }[]
    }
    const file = { role: "user", content: [{ type: "file", file: { filename: "paper.pdf", file_data: pdfData } }] }
    sent.length = 0
    const response = await invoke([file, first.choices[0]!.message, plainToolResult])
    expect(response.status).toBe(200)
    expect(sent).toHaveLength(3)
    expect(JSON.stringify(sent[2]!.messages)).toContain(JSON.stringify(JSON.stringify({ output: "file listing" })))
  })

  test("removes file-parser annotations from JSON and streamed answers, and keeps other annotations", async () => {
    const fileNote = { type: "file", file: { hash: "parsed-hash", name: "paper.pdf", content: [{ type: "text" }] } }
    const citation = { type: "url_citation", url_citation: { url: "https://example.test" } }
    let stream = false
    const send = routingProxy(async () =>
      stream
        ? new Response(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "PDF", annotations: [fileNote] } }] })}\n\ndata: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          )
        : Response.json({ choices: [{ message: { content: "PDF read", annotations: [fileNote, citation] } }] }),
    )
    const json = (await (await send("chat/completions", chatPdf)).json()) as { choices: { message: unknown }[] }
    expect(json.choices[0]!.message).toEqual({ content: "PDF read", annotations: [citation] })
    stream = true
    const text = await (await send("chat/completions", { ...chatPdf, stream: true })).text()
    expect(text).toContain('"content":"PDF"')
    expect(text).not.toContain("parsed-hash")
  })

  test.each([1, 4096])(
    "reads SSE lines split across %i-byte chunks",
    async (chunkSize) => {
      const content = chunkSize === 1 ? "héllo 🌍" : "code🌍".repeat(8000)
      const payload = {
        id: "private-id",
        model: "private-model",
        choices: [{ delta: { content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0, cost_details: { upstream_inference_cost: 0.123 } },
      }
      const bytes = new TextEncoder().encode(`: keepalive\n\ndata: ${JSON.stringify(payload)}\n\ndata: [DONE]`)
      let offset = 0
      const metrics: Record<string, unknown>[] = []
      const db = fakeDb({
        assignmentSets: () => [
          {
            userId: "user-1",
            scopeID: "turn-1",
            assignments: [{ assignmentID: "opaque-id", model: pool[0] }],
          },
        ],
        recordMetrics: (document) => metrics.push(document),
      })
      const response = await openrouter({
        db: async () => db,
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (offset === bytes.length) {
                  controller.close()
                  return
                }
                const end = Math.min(offset + chunkSize, bytes.length)
                controller.enqueue(bytes.slice(offset, end))
                offset = end
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          ),
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_00000000000000000000000000000001",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
        }),
      )

      const body = await response.text()
      expect(body).toContain(JSON.stringify(payload.choices))
      expect(body).toEndWith("data: [DONE]\n\n")
      expect(body).not.toContain("private-")
      expect(body).not.toContain("cost")
      expect(metrics).toHaveLength(1)
      expect(metrics[0]).toMatchObject({
        generationID: "gen_00000000000000000000000000000001",
        finishReason: "stop",
        usage: { promptTokens: 10, completionTokens: 5, cost: 0, upstreamInferenceCost: 0.123 },
      })
    },
    2000,
  )

  test("rejects a request before contacting OpenRouter when the session is invalid", async () => {
    let contacted = false
    const response = await openrouter({
      resolveCaller: async () => undefined,
      fetch: async () => {
        contacted = true
        return new Response()
      },
    })(new Request("https://control.test/api/openrouter/api/v1/models"))

    expect(response.status).toBe(401)
    expect(contacted).toBe(false)
  })

  test("rejects a request without assignment scope before contacting OpenRouter", async () => {
    let contacted = false
    const response = await openrouter({
      fetch: async () => {
        contacted = true
        return Response.json({ choices: [] })
      },
    })(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: "Bearer desktop-session",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "provider/chosen-by-client", messages: [] }),
      }),
    )

    expect(response.status).toBe(400)
    expect(contacted).toBe(false)
  })

  test("does not expose arbitrary OpenRouter paths", async () => {
    const response = await openrouter()(new Request("https://control.test/api/openrouter/oauth/callback"))

    expect(response.status).toBe(404)
  })

  test("rejects every request missing assignment headers", async () => {
    let contacted = false
    const proxy = openrouter({
      fetch: async () => {
        contacted = true
        return Response.json({ choices: [] })
      },
    })
    const invoke = (body: Record<string, unknown>) =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      )

    expect((await invoke({ model: "provider/other", messages: [] })).status).toBe(400)
    expect((await invoke({ model: "qwen/qwen3.8-27b", messages: [] })).status).toBe(400)
    expect(contacted).toBe(false)
  })

  test("rejects partial assignment headers without falling through to utility access", async () => {
    let contacted = false
    const response = await openrouter({
      fetch: async () => {
        contacted = true
        return Response.json({ choices: [] })
      },
    })(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "",
        },
        body: JSON.stringify({ model: "qwen/qwen3.8-27b", messages: [] }),
      }),
    )

    expect(response.status).toBe(400)
    expect(contacted).toBe(false)
  })

  test("rejects query selectors and malformed JSON", async () => {
    let contacted = false
    const proxy = openrouter({
      fetch: async () => {
        contacted = true
        return Response.json({ choices: [] })
      },
    })
    const request = (url: string, body: BodyInit) =>
      proxy(
        new Request(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        }),
      )

    expect(
      (
        await request(
          "https://control.test/api/openrouter/api/v1/chat/completions?preset=other",
          JSON.stringify({ model: "contestant", messages: [] }),
        )
      ).status,
    ).toBe(400)
    expect((await request("https://control.test/api/openrouter/api/v1/chat/completions", '{"model":')).status).toBe(400)
    expect(contacted).toBe(false)
  })

  test("resolves an opaque assignment and removes identity and cost before returning it", async () => {
    let upstreamBody: Record<string, unknown> | undefined
    let recordedMetrics: Record<string, unknown> | undefined
    const assignmentSet = {
      userId: "user-1",
      scopeID: "turn-1",
      assignments: [
        {
          assignmentID: "opaque-id",
          model: {
            displayName: "Hidden Model",
            slug: "provider/hidden-model",
            canonicalSlug: "provider/hidden-model-version",
            contextWindow: 1_000_000,
            routing: { sort: "throughput", max_price: { prompt: 2, completion: 6 } },
          },
        },
      ],
    }
    const db = fakeDb({
      assignmentSets: () => [assignmentSet],
      recordMetrics: (document) => {
        recordedMetrics = document
      },
    })
    let upstreamFailure: Response | undefined
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        if (upstreamFailure) return upstreamFailure
        upstreamBody = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        return Response.json(
          {
            id: "provider-generation",
            model: "provider/hidden-model",
            provider: "hidden-provider",
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              cost: 0,
              cost_details: { upstream_inference_cost: 0.456 },
            },
            choices: [{ message: { content: "done" } }],
          },
          { headers: { "x-openrouter-provider": "hidden-provider" } },
        )
      },
    })
    const invoke = () =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: "Bearer desktop-session",
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_00000000000000000000000000000001",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: false, max_tokens: 999_999 }),
        }),
      )

    const response = await invoke()
    expect(upstreamBody).toEqual({
      model: "provider/hidden-model",
      messages: [],
      stream: false,
      max_tokens: 32_000,
      reasoning: { effort: "high" },
      provider: { sort: "throughput", max_price: { prompt: 2, completion: 6 } },
      session_id: "opaque-id",
      prompt_cache_key: "opaque-id",
      stream_options: { include_usage: true },
    })
    expect(response.headers.get("x-openrouter-provider")).toBeNull()
    const payload = (await response.json()) as Record<string, unknown>
    expect(JSON.stringify(payload)).not.toContain("hidden-model")
    expect(JSON.stringify(payload)).not.toContain("hidden-provider")
    expect(JSON.stringify(payload)).not.toContain("0.123")
    expect(payload.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5 })
    expect(recordedMetrics).toMatchObject({
      userId: "user-1",
      scopeID: "turn-1",
      assignmentID: "opaque-id",
      generationID: "gen_00000000000000000000000000000001",
      usage: { promptTokens: 10, completionTokens: 5, cost: 0, upstreamInferenceCost: 0.456 },
      provider: "hidden-provider",
    })
    for (const [source, code] of [
      ["openrouter_in_flight_budget", "arena_temporary_budget"],
      ["openrouter_key_limit", "arena_credit_limit"],
      ["openrouter_credits", "arena_credit_limit"],
      ["unrecognized", "arena_payment_required"],
    ]) {
      upstreamFailure = Response.json(
        {
          error: {
            message: "hidden-model at hidden-provider",
            metadata: { limit_source: source, provider: "hidden-provider", remedy_hint: "private" },
          },
        },
        { status: 402, headers: { "retry-after": "60", "x-openrouter-provider": "hidden-provider" } },
      )
      const failed = await invoke()
      expect(failed.status).toBe(402)
      expect(failed.headers.get("retry-after")).toBe("60")
      expect(failed.headers.get("x-openrouter-provider")).toBeNull()
      const body = await failed.text()
      expect(body).toContain(code!)
      expect(body).not.toMatch(/hidden|private|openrouter/)
    }
    upstreamFailure = new Response("not JSON", { status: 402 })
    expect(await (await invoke()).text()).toContain("arena_payment_required")
  })

  test("logs why OpenRouter refused a contestant request, and keeps the client's answer neutral", async () => {
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "turn|38:chat|30:ses_refused|1:4",
          assignments: [{ assignmentID: "opaque-id", model: pool[2] }],
        },
      ],
    })
    let upstreamFailure: Response = new Response()
    const invoke = openrouter({ db: async () => db, fetch: async () => upstreamFailure })
    const request = () =>
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn|38:chat|30:ses_refused|1:4",
          "X-Arena-Generation-ID": "gen_00000000000000000000000000000009",
        },
        body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
      })
    const logged: Array<{ readonly message: unknown; readonly detail: unknown }> = []
    const error = spyOn(console, "error").mockImplementation((message: unknown, detail: unknown) => {
      logged.push({ message, detail })
    })
    const lastRecord = () => JSON.parse(String(logged.at(-1)?.detail))
    try {
      upstreamFailure = Response.json(
        {
          error: {
            code: 400,
            message: "Provider returned error",
            metadata: { provider_name: "xAI", raw: `{"error":"Too many images: ${"x".repeat(10_000)}"}` },
          },
        },
        { status: 400 },
      )
      const refused = await invoke(request())
      expect(refused.status).toBe(400)
      expect(await refused.text()).toBe(
        JSON.stringify({ error: { message: "Arena contestant request failed", type: "arena_upstream_error" } }),
      )
      expect(logged).toHaveLength(1)
      expect(logged[0]?.message).toBe("[arena-service] OpenRouter refused a contestant request")
      const record = lastRecord()
      expect(record).toMatchObject({
        scopeID: "turn|38:chat|30:ses_refused|1:4",
        assignmentID: "opaque-id",
        generationID: "gen_00000000000000000000000000000009",
        userId: "user-1",
        model: "x-ai/grok-4.6",
        status: 400,
      })
      expect(String(record.upstream)).toContain("Provider returned error")
      expect(String(record.upstream)).toContain("Too many images")
      expect(String(logged[0]?.detail).length).toBeLessThan(5_000)

      upstreamFailure = new Response("upstream gateway text", { status: 400 })
      await invoke(request())
      expect(lastRecord()).toMatchObject({ status: 400, upstream: "upstream gateway text" })

      upstreamFailure = Response.json(
        { error: { message: "Insufficient credits", metadata: { limit_source: "openrouter_credits" } } },
        { status: 402 },
      )
      const payment = await invoke(request())
      expect(await payment.text()).toContain("arena_credit_limit")
      expect(lastRecord()).toMatchObject({ status: 402 })
      expect(String(lastRecord().upstream)).toContain("openrouter_credits")
    } finally {
      error.mockRestore()
    }
  })

  test.each([
    ["absent", undefined, undefined],
    ["null", null, undefined],
    ["zero", 0, 0],
    ["negative", -0.1, undefined],
    ["non-numeric", "0.1", undefined],
  ])("keeps only a finite non-negative upstream inference cost when %s", async (_name, upstream, expected) => {
    let recordedMetrics: Record<string, unknown> | undefined
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "turn-cost-details",
          assignments: [{ assignmentID: "opaque-id", model: pool[0] }],
        },
      ],
      recordMetrics: (document) => {
        recordedMetrics = document
      },
    })
    const response = await openrouter({
      db: async () => db,
      fetch: async () =>
        Response.json({
          usage: {
            prompt_tokens: 1,
            completion_tokens: 1,
            cost: 0,
            ...(upstream === undefined ? {} : { cost_details: { upstream_inference_cost: upstream } }),
          },
        }),
    })(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-cost-details",
          "X-Arena-Generation-ID": "gen_00000000000000000000000000000003",
        },
        body: JSON.stringify({ model: "contestant", messages: [], stream: false }),
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ usage: { prompt_tokens: 1, completion_tokens: 1 } })
    const usage = recordedMetrics?.usage as Record<string, unknown>
    if (expected === undefined) expect(usage).not.toHaveProperty("upstreamInferenceCost")
    else expect(usage).toMatchObject({ cost: 0, upstreamInferenceCost: expected })
  })

  test("asks OpenRouter to cache Anthropic prompts and records the cache use", async () => {
    const slug = "anthropic/hidden-model"
    const upstreamBodies: Record<string, unknown>[] = []
    let recordedMetrics: Record<string, unknown> | undefined
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "turn-1",
          assignments: [
            {
              assignmentID: "opaque-id",
              model: {
                displayName: "Hidden Model",
                slug,
                canonicalSlug: slug,
                contextWindow: 1_000_000,
                routing: { sort: "throughput" },
              },
            },
          ],
        },
      ],
      recordMetrics: (document) => {
        recordedMetrics = document
      },
    })
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        upstreamBodies.push(JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>)
        return Response.json({
          choices: [{ message: { content: "done" } }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 5,
            prompt_tokens_details: { cached_tokens: 900, cache_write_tokens: 80 },
          },
        })
      },
    })
    const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }]
    const invoke = (route: string, fields: Record<string, unknown> = {}) =>
      proxy(
        new Request(`https://control.test/api/openrouter/api/v1/${route}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_00000000000000000000000000000001",
          },
          body: JSON.stringify({ model: "contestant", messages: [], tools, stream: false, ...fields }),
        }),
      )

    expect((await invoke("chat/completions")).status).toBe(200)
    expect(recordedMetrics).toMatchObject({ usage: { promptTokens: 1000, cacheReadTokens: 900, cacheWriteTokens: 80 } })
    expect((await invoke("responses")).status).toBe(200)
    expect(upstreamBodies.map((body) => body.cache_control)).toEqual([{ type: "ephemeral" }, { type: "ephemeral" }])

    // A body that marks its own breakpoints is forwarded as sent.
    const marker = { type: "ephemeral", ttl: "1h" }
    const messages = [{ role: "user", content: [{ type: "text", text: "hi", cache_control: marker }] }]
    await invoke("chat/completions", { messages })
    expect(upstreamBodies.at(-1)).not.toHaveProperty("cache_control")
    expect(upstreamBodies.at(-1)?.messages).toEqual(messages)
    await invoke("chat/completions", { cache_control: marker })
    expect(upstreamBodies.at(-1)?.cache_control).toEqual(marker)

    // Compaction summaries and titles carry no tools, and no later request reads their prefix.
    for (const fields of [{ tools: undefined }, { tools: [] }]) {
      await invoke("chat/completions", fields)
      expect(upstreamBodies.at(-1)).not.toHaveProperty("cache_control")
    }
  })

  test("records a stream the client's abort broke as cancelled, not failed", async () => {
    const recorded: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => recorded.push(document),
    })
    const client = new AbortController()
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await openrouter({
        db: async () => db,
        streamRecovery: false,
        // The upstream fetch shares the client's signal: its abort breaks the read first.
        fetch: async (_input, init) => {
          let sent = false
          return new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (!sent) {
                  sent = true
                  controller.enqueue(
                    new TextEncoder().encode(
                      `data: ${JSON.stringify({ id: "upstream-1", provider: "Private Provider", choices: [] })}\n\n`,
                    ),
                  )
                  return
                }
                return new Promise<void>((resolve) => {
                  init?.signal?.addEventListener("abort", () => {
                    controller.error(new Error("aborted"))
                    resolve()
                  })
                })
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )
        },
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          signal: client.signal,
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_00000000000000000000000000000010",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
        }),
      )
      const reader = response.body!.getReader()
      await reader.read()
      const rest = reader.read()
      client.abort()
      await rest.catch(() => undefined)
      while (!(await reader.read().catch(() => ({ done: true }))).done) {
        // Drain whatever the stream still writes.
      }

      expect(recorded).toHaveLength(1)
      expect(recorded[0]).toMatchObject({
        generationID: "gen_00000000000000000000000000000010",
        outcome: "cancelled",
        provider: "Private Provider",
      })
    } finally {
      error.mockRestore()
    }
  })

  test("records a stream that closed before its finish, without a finish reason", async () => {
    const recorded: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => recorded.push(document),
    })
    const response = await openrouter({
      db: async () => db,
      fetch: async () =>
        new Response(
          `data: ${JSON.stringify({
            id: "upstream-cut",
            provider: "Private Provider",
            choices: [{ delta: { content: "partial" }, finish_reason: null }],
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    })(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
          "X-Arena-Generation-ID": "gen_00000000000000000000000000000009",
        },
        body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
      }),
    )

    expect(await response.text()).not.toContain("Private Provider")
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      generationID: "gen_00000000000000000000000000000009",
      outcome: "complete",
      provider: "Private Provider",
      upstreamGenerationID: "upstream-cut",
    })
    expect(recorded[0]).not.toHaveProperty("finishReason")
    expect(recorded[0]).not.toHaveProperty("usage")
  })

  test("keeps each side of a turn on one provider and its cache, and records that provider privately", async () => {
    const upstreamBodies: Record<string, unknown>[] = []
    const recorded: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => recorded.push(document),
    })
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        upstreamBodies.push(JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>)
        return new Response(
          `data: ${JSON.stringify({
            id: "private-id",
            provider: "Private Provider",
            choices: [{ delta: { content: "done" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
          "X-Arena-Generation-ID": "gen_00000000000000000000000000000001",
        },
        // A client's own keys would let it steer the routing of a hidden model.
        body: JSON.stringify({
          model: "contestant",
          messages: [],
          stream: true,
          session_id: "client",
          prompt_cache_key: "client",
        }),
      }),
    )

    expect(await response.text()).not.toContain("Private Provider")
    expect(upstreamBodies[0]).toMatchObject({ session_id: "opaque-id", prompt_cache_key: "opaque-id" })
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ provider: "Private Provider", finishReason: "stop" })
  })

  test("forwards a keep-alive ping only for Claude, and answers every model the same way", async () => {
    const claude = {
      displayName: "Hidden Model",
      slug: "anthropic/hidden-model",
      canonicalSlug: "anthropic/hidden-model",
      routing: { sort: "throughput" },
    }
    const upstreamBodies: Record<string, unknown>[] = []
    const recorded: Record<string, unknown>[] = []
    const info = spyOn(console, "info").mockImplementation(() => {})
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "turn-1",
          assignments: [
            { assignmentID: "claude-side", model: claude },
            { assignmentID: "other-side", model: pool[0] },
          ],
        },
      ],
      recordMetrics: (document) => recorded.push(document),
    })
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        upstreamBodies.push(JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>)
        return new Response(
          `data: ${JSON.stringify({
            provider: "Private Provider",
            choices: [{ delta: { content: "o" }, finish_reason: "length" }],
            usage: { prompt_tokens: 20_000, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 19_990 } },
          })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }]
    const ping = (assignmentID: string, route = "chat/completions") =>
      proxy(
        new Request(`https://control.test/api/openrouter/api/v1/${route}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": assignmentID,
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Keep-Alive": "1",
          },
          body: JSON.stringify({
            model: "contestant",
            messages: [{ role: "user", content: "hi" }],
            tools,
            stream: true,
            max_tokens: 1,
            max_completion_tokens: 32_000,
          }),
        }),
      )

    try {
      const answers = [await ping("claude-side"), await ping("other-side"), await ping("claude-side", "responses")]
      for (const answer of answers) {
        expect(answer.status).toBe(204)
        expect(answer.headers.get("X-Arena-Keep-Alive")).toBe("1")
        expect(await answer.text()).toBe("")
      }
      // Only the Claude ping on the route Claude sides use reaches OpenRouter, with the fields of a real call.
      expect(upstreamBodies).toHaveLength(1)
      expect(upstreamBodies[0]).toMatchObject({
        model: claude.slug,
        max_tokens: 1,
        cache_control: { type: "ephemeral" },
        session_id: "claude-side",
        prompt_cache_key: "claude-side",
        reasoning: { effort: "high" },
        messages: [{ role: "user", content: "hi" }],
      })
      expect(upstreamBodies[0]).not.toHaveProperty("max_completion_tokens")
      expect(recorded).toEqual([])
      expect(info.mock.calls.at(-1)?.[1]).toBe(
        JSON.stringify({
          provider: "Private Provider",
          promptTokens: 20_000,
          cacheReadTokens: 19_990,
          cacheWriteTokens: 0,
        }),
      )
    } finally {
      info.mockRestore()
    }
  })

  test("retries transient keep-alive failures once and stops on a blocked conversation", async () => {
    const claude = {
      displayName: "Hidden Model",
      slug: "anthropic/hidden-model",
      canonicalSlug: "anthropic/hidden-model",
      routing: { sort: "throughput" },
    }
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "claude-side", model: claude }] },
      ],
    })
    const upstream: (() => Response)[] = [
      () => new Response("overloaded", { status: 529 }),
      () => new Response(`data: ${JSON.stringify({ usage: { prompt_tokens: 10 } })}\n\ndata: [DONE]\n\n`),
      () => {
        throw new TypeError("fetch failed")
      },
      () => {
        throw new TypeError("fetch failed")
      },
      () =>
        Response.json(
          {
            error: { metadata: { raw: JSON.stringify({ error: { code: "conversation_blocked" } }) } },
          },
          { status: 400 },
        ),
    ]
    let sent = 0
    const proxy = openrouter({
      db: async () => db,
      fetch: async () => upstream[sent++]!(),
    })
    const ping = () =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "claude-side",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Keep-Alive": "1",
          },
          body: JSON.stringify({ model: "contestant", messages: [{ role: "user", content: "hi" }], stream: true }),
        }),
      )
    const info = spyOn(console, "info").mockImplementation(() => {})
    const warn = spyOn(console, "warn").mockImplementation(() => {})

    try {
      const recovered = await ping()
      expect(sent).toBe(2)
      const failed = await ping()
      expect(sent).toBe(4)
      const blocked = await ping()
      expect(sent).toBe(5)
      for (const answer of [recovered, failed, blocked]) {
        expect(answer.status).toBe(204)
        expect(answer.headers.get("X-Arena-Keep-Alive")).toBe("1")
      }
      expect(warn.mock.calls.map((call) => call[1])).toEqual([
        JSON.stringify({ status: 529 }),
        JSON.stringify({ status: "unsent" }),
        JSON.stringify({ status: "unsent" }),
        JSON.stringify({ status: 400 }),
      ])
    } finally {
      info.mockRestore()
      warn.mockRestore()
    }
  })

  test("keeps a single-agent chat on one opaque key across its messages", async () => {
    const sessionID = "ses_private-session"
    const scope = (session: string, message: string) =>
      `single-agent|${session.length}:${session}|${message.length}:${message}`
    const sets = [
      { userId: "user-1", scopeID: scope(sessionID, "msg_1"), assignmentID: "first-id", modelSize: "medium" },
      { userId: "user-1", scopeID: scope(sessionID, "msg_2"), assignmentID: "second-id", modelSize: "frontier" },
      { userId: "user-1", scopeID: scope("ses_other", "msg_1"), assignmentID: "other-chat-id", modelSize: "medium" },
      { userId: "user-2", scopeID: scope(sessionID, "msg_3"), assignmentID: "other-user-id", modelSize: "medium" },
      // A battle scope that copies the single-agent shape still keys on its assignment.
      { userId: "user-1", scopeID: scope(sessionID, "msg_4"), assignmentID: "battle-id" },
    ]
    const db = fakeDb({
      assignmentSets: (filter) =>
        sets
          .filter((set) => set.userId === filter.userId && set.scopeID === filter.scopeID)
          .map(({ userId, scopeID, assignmentID, modelSize }) => ({
            userId,
            scopeID,
            assignments: [{ assignmentID, ...(modelSize ? { modelSize } : {}), model: pool[1] }],
          })),
    })
    const upstreamBodies: { session_id?: unknown; prompt_cache_key?: unknown }[] = []
    const keyFor = async ({ userId, scopeID, assignmentID, modelSize }: (typeof sets)[number]) => {
      const response = await openrouter({
        resolveCaller: async () => ({ id: userId }),
        db: async () => db,
        fetch: async (_input, init) => {
          upstreamBodies.push(await new Response(init?.body).json())
          return Response.json({ choices: [] })
        },
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": assignmentID,
            "X-Arena-Scope-ID": scopeID,
          },
          body: JSON.stringify({ model: modelSize === "medium" ? "medium" : "contestant", messages: [] }),
        }),
      )
      expect(response.status).toBe(200)
      const body = upstreamBodies.at(-1)
      expect(body?.session_id).toBe(body?.prompt_cache_key)
      return body?.prompt_cache_key
    }
    const keys: unknown[] = []
    for (const set of sets) keys.push(await keyFor(set))
    const [first, second, otherChat, otherUser, battle] = keys

    expect(first).toBe(second)
    expect(first).toMatch(/^[0-9a-f]{32}$/)
    expect(String(first)).not.toContain("private-session")
    expect(otherChat).not.toBe(first)
    expect(otherUser).not.toBe(first)
    expect(battle).toBe("battle-id")
  })

  test("records the metrics a responses stream nests in its event", async () => {
    let recordedMetrics: Record<string, unknown> | undefined
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => {
        recordedMetrics = document
      },
    })
    const response = await openrouter({
      db: async () => db,
      fetch: async () =>
        new Response(
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "private-id",
              provider: "Private Provider",
              status: "completed",
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    })(
      new Request("https://control.test/api/openrouter/api/v1/responses", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
          "X-Arena-Generation-ID": "gen_00000000000000000000000000000003",
        },
        body: JSON.stringify({ model: "contestant", input: [], stream: true }),
      }),
    )

    expect(await response.text()).not.toContain("Private Provider")
    expect(recordedMetrics).toMatchObject({
      usage: { promptTokens: 10, completionTokens: 5 },
      finishReason: "completed",
      provider: "Private Provider",
    })
  })

  test("probes every pool profile with the routing fields the proxy adds", async () => {
    const bodies: string[] = []
    const execute = async (_input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? init.body : ""
      bodies.push(body)
      return body.includes(pool[1]!.slug)
        ? Response.json(
            { error: { message: "No endpoints found that can handle the requested parameters." } },
            { status: 404 },
          )
        : Response.json({ choices: [] })
    }

    const failure = await probeRouting(pool, "key", execute).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure instanceof Error && failure.message).toMatch(/Qwen 3\.8 Max \(404\) .*No endpoints found/)
    expect(bodies).toHaveLength(2)
    const first = JSON.parse(bodies[0]!)
    expect(first).toMatchObject({ model: pool[0]!.slug, provider: pool[0]!.routing, reasoning: { effort: "high" } })
    expect(first.session_id).toEqual(expect.any(String))
    expect(first.prompt_cache_key).toBe(first.session_id)
  })

  // Spends one OpenRouter call per profile, so it runs only when asked:
  // ARENA_PROBE_OPENROUTER_KEY=... bun test src/openrouter.test.ts -t "accepts the routing fields"
  test.skipIf(!process.env.ARENA_PROBE_OPENROUTER_KEY)(
    "the default pool and Medium accept the routing fields on OpenRouter",
    async () => {
      await probeRouting([...defaultPool, mediumModel, unnamedMediumModel], process.env.ARENA_PROBE_OPENROUTER_KEY!)
    },
    120_000,
  )

  const answered = (logprobs: unknown) =>
    Response.json({ choices: [{ index: 0, message: { content: "OK" }, logprobs }] })
  const okLogprobs = { content: [{ token: "OK", logprob: -0.01, top_logprobs: [{ token: "OK", logprob: -0.01 }] }] }

  test("probes a profile that collects logprobs with the logprob fields, and checks they come back", async () => {
    const bodies: Record<string, unknown>[] = []
    await probeRouting([{ ...pool[1]!, topLogprobs: 5 }, pool[0]!], "key", async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return answered(okLogprobs)
    })
    expect(bodies).toHaveLength(3)
    expect(bodies[0]).toMatchObject({ logprobs: true, top_logprobs: 5, tools: expect.any(Array) })
    // The logprob check asks without tools, so the model answers in text.
    expect(bodies[1]).toMatchObject({ model: pool[1]!.slug, logprobs: true, top_logprobs: 5 })
    expect(bodies[1]).not.toHaveProperty("tools")
    expect(bodies[2]).not.toHaveProperty("logprobs")
    expect(bodies[2]).not.toHaveProperty("top_logprobs")
  })

  test("fails a profile whose provider accepts logprobs but sends none, as xAI does", async () => {
    let calls = 0
    const failure = await probeRouting([{ ...pool[1]!, topLogprobs: 5 }], "key", async () => {
      calls++
      return answered(null)
    }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure instanceof Error && failure.message).toBe("Arena contestant returned no logprobs: Qwen 3.8 Max")
    expect(calls).toBe(3)
  })

  test("passes a profile whose provider skips logprobs on one call only", async () => {
    let calls = 0
    await probeRouting([{ ...pool[1]!, topLogprobs: 5 }], "key", async () => {
      calls++
      return answered(calls === 3 ? okLogprobs : null)
    })
    expect(calls).toBe(3)
  })

  test.each([
    { name: "a profile that collects them", topLogprobs: 5, stream: true },
    { name: "a profile that collects them, unstreamed", topLogprobs: 0, stream: false },
    { name: "a profile that does not", topLogprobs: undefined, stream: true },
  ])("asks for logprobs only for $name, and never returns them to the client", async ({ topLogprobs, stream }) => {
    let upstreamBody: Record<string, unknown> | undefined
    const logprobs = { content: [{ token: "Ins", logprob: -0.01, top_logprobs: [{ token: "Ins", logprob: -0.01 }] }] }
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "turn-1",
          assignments: [{ assignmentID: "opaque-id", model: { ...pool[0], topLogprobs } }],
        },
      ],
    })
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        upstreamBody = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        if (!stream) return Response.json({ choices: [{ index: 0, message: { content: "Insertion" }, logprobs }] })
        return new Response(
          [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Insertion" }, logprobs }] })}`,
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
        },
        // The engine cannot know whether its hidden model returns them.
        body: JSON.stringify({ model: "contestant", messages: [], stream, logprobs: false, top_logprobs: 2 }),
      }),
    )

    const body = await response.text()
    expect(response.status).toBe(200)
    expect(body).toContain("Insertion")
    expect(body).not.toContain("logprob")
    if (topLogprobs === undefined) {
      expect(upstreamBody).not.toHaveProperty("logprobs")
      expect(upstreamBody).not.toHaveProperty("top_logprobs")
    } else {
      expect(upstreamBody).toMatchObject({ logprobs: true, top_logprobs: topLogprobs })
    }
  })

  test("asks for no logprobs on a responses call", async () => {
    let upstreamBody: Record<string, unknown> | undefined
    const proxy = openrouter({
      db: async () =>
        fakeDb({
          assignmentSets: () => [
            {
              userId: "user-1",
              scopeID: "turn-1",
              assignments: [{ assignmentID: "opaque-id", model: { ...pool[0], topLogprobs: 5 } }],
            },
          ],
        }),
      fetch: async (_input, init) => {
        upstreamBody = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        return Response.json({ output: [] })
      },
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/responses", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
        },
        body: JSON.stringify({ model: "contestant", input: [], stream: false }),
      }),
    )

    expect(response.status).toBe(200)
    expect(upstreamBody).not.toHaveProperty("logprobs")
    expect(upstreamBody).not.toHaveProperty("top_logprobs")
  })

  test("leaves sampling to each provider, because the engine cannot choose it for a hidden model", async () => {
    let upstreamBody: Record<string, unknown> | undefined
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "turn-1",
          assignments: [
            {
              assignmentID: "opaque-id",
              model: {
                displayName: "Hidden Model",
                slug: "provider/hidden-model",
                canonicalSlug: "provider/hidden-model",
                contextWindow: 1_000_000,
                routing: { require_parameters: true },
              },
            },
          ],
        },
      ],
    })
    const proxy = openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        upstreamBody = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        return Response.json({ choices: [{ message: { content: "A title" } }] })
      },
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
        },
        body: JSON.stringify({
          model: "contestant",
          messages: [],
          stream: false,
          temperature: 0.5,
          top_p: 0.9,
          top_k: 40,
          max_tokens: 32_000,
        }),
      }),
    )

    expect(response.status).toBe(200)
    expect(upstreamBody).not.toHaveProperty("temperature")
    expect(upstreamBody).not.toHaveProperty("top_p")
    expect(upstreamBody).not.toHaveProperty("top_k")
    expect(upstreamBody).toMatchObject({ model: "provider/hidden-model", max_tokens: 32_000 })
  })

  test.each([
    { name: "enabled without effort", reasoningEffort: null, expected: { enabled: true } },
    { name: "xhigh effort", reasoningEffort: "xhigh", expected: { effort: "xhigh" } },
  ])("uses the assigned profile's reasoning setting ($name)", async ({ reasoningEffort, expected }) => {
    let upstreamBody: Record<string, unknown> | undefined
    const messages = [
      { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/ui.png" } }] },
    ]
    const tools = [
      { type: "function", function: { name: "inspect_ui", parameters: { type: "object", properties: {} } } },
    ]
    const proxy = openrouter({
      db: async () =>
        fakeDb({
          assignmentSets: () => [
            {
              userId: "user-1",
              scopeID: "turn-1",
              assignments: [{ assignmentID: "opaque-id", model: { ...pool[0], reasoningEffort } }],
            },
          ],
        }),
      fetch: async (_input, init) => {
        upstreamBody = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        return Response.json({ choices: [] })
      },
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
        },
        body: JSON.stringify({ model: "contestant", messages, tools, reasoning: { enabled: false, effort: "low" } }),
      }),
    )

    expect(response.status).toBe(200)
    expect(upstreamBody?.reasoning).toEqual(expected)
    expect(upstreamBody).toMatchObject({ messages, tools })
  })

  test("forces xhigh reasoning for a medium assignment whose profile sets none", async () => {
    let upstreamBody: Record<string, unknown> | undefined
    const proxy = openrouter({
      db: async () =>
        fakeDb({
          assignmentSets: () => [
            {
              userId: "user-1",
              scopeID: "medium-scope",
              assignments: [
                {
                  assignmentID: "medium-id",
                  modelSize: "medium",
                  model: {
                    displayName: "GPT Luna 5.6 Xhigh",
                    slug: "openai/gpt-5.6-luna",
                    canonicalSlug: "openai/gpt-5.6-luna",
                    contextWindow: 1_050_000,
                    routing: { sort: "throughput" },
                  },
                },
              ],
            },
          ],
        }),
      fetch: async (_input, init) => {
        upstreamBody = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        return Response.json({ choices: [] })
      },
    })
    const response = await proxy(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "medium-id",
          "X-Arena-Scope-ID": "medium-scope",
        },
        body: JSON.stringify({ model: "medium", messages: [], reasoning: { effort: "low" } }),
      }),
    )
    expect(response.status).toBe(200)
    expect(upstreamBody).toMatchObject({
      model: "openai/gpt-5.6-luna",
      reasoning: { effort: "xhigh" },
    })
  })

  test("does not limit assigned request size", async () => {
    const content = "x".repeat(2 * 1024 * 1024 + 1)
    let upstreamContentLength = 0
    const assignmentSet = {
      userId: "user-1",
      scopeID: "turn-1",
      assignments: [
        {
          assignmentID: "opaque-id",
          model: {
            displayName: "Hidden Model",
            slug: "provider/hidden-model",
            canonicalSlug: "provider/hidden-model-version",
            contextWindow: 1_000_000,
            routing: { sort: "throughput" },
          },
        },
      ],
    }
    const db = fakeDb({ assignmentSets: () => [assignmentSet] })
    const response = await openrouter({
      db: async () => db,
      fetch: async (_input, init) => {
        const upstream = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as {
          messages: Array<{ content: string }>
        }
        upstreamContentLength = upstream.messages[0]?.content.length ?? 0
        return Response.json({ choices: [{ message: { content: "done" } }] })
      },
    })(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
        },
        body: JSON.stringify({ model: "contestant", messages: [{ role: "user", content }] }),
      }),
    )

    expect(response.status).toBe(200)
    expect(upstreamContentLength).toBe(content.length)
  })

  test("rejects alternate model and routing selectors and server-side tools on assigned requests", async () => {
    const assignmentSet = {
      userId: "user-1",
      scopeID: "turn-1",
      assignments: [
        {
          assignmentID: "opaque-id",
          model: {
            displayName: "Hidden Model",
            slug: "provider/hidden-model",
            canonicalSlug: "provider/hidden-model-version",
            contextWindow: 1_000_000,
            routing: { sort: "throughput" },
          },
        },
      ],
    }
    const db = fakeDb({ assignmentSets: () => [assignmentSet] })
    let contacted = false
    const proxy = openrouter({
      db: async () => db,
      fetch: async () => {
        contacted = true
        return Response.json({ choices: [] })
      },
    })
    const invoke = (extra: Record<string, unknown>) =>
      proxy(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", messages: [], ...extra }),
        }),
      )

    for (const extra of [
      { models: ["other/model"] },
      { route: "fallback" },
      { plugins: [{ id: "web" }] },
      { ...chatPdf, plugins: [{ id: "file-parser", pdf: { engine: "mistral-ocr" } }] },
      { tools: [{ type: "web_search" }] },
    ]) {
      expect((await invoke(extra)).status).toBe(400)
    }
    expect(contacted).toBe(false)
  })

  test.each([
    { args: '{"text":"cut', tokens: 128_000, cut: true },
    { args: '{"text":"cut', tokens: 32_000, cut: false },
    { args: '{"text":"ok"}', tokens: 128_000, cut: false },
  ])(
    "checks incomplete tools against the private output limit with late usage ($tokens, $args)",
    async ({ args, tokens, cut }) => {
      const parts = [
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        { choices: [], usage: { completion_tokens: tokens } },
      ]
      const stream = parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("") + "data: [DONE]\n\n"
      const send = routingProxy(
        async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
        { ...pool[0]!, maxCompletionTokens: 128_000 },
      )
      const response = await send("chat/completions", { messages: [], stream: true, max_tokens: 256_000 })
      expect(response.status).toBe(200)
      const body = await response.text()
      expect(body.includes('"finish_reason":"length"')).toBe(cut)
      expect(body).not.toContain("max_tokens")
    },
  )

  test("scrubs identity metadata from assigned event streams", async () => {
    let recordedMetrics: Record<string, unknown> | undefined
    const assignmentSet = {
      userId: "user-1",
      scopeID: "turn-1",
      assignments: [
        {
          assignmentID: "opaque-id",
          model: {
            displayName: "Hidden Model",
            slug: "provider/hidden-model",
            canonicalSlug: "provider/hidden-model-version",
            contextWindow: 1_000_000,
            routing: { sort: "throughput" },
          },
        },
      ],
    }
    const db = fakeDb({
      assignmentSets: () => [assignmentSet],
      recordMetrics: (document) => {
        recordedMetrics = document
      },
    })
    const response = await openrouter({
      db: async () => db,
      fetch: async () =>
        new Response(
          [
            "event: hidden-provider",
            'data: {"id":"provider-id","model":"provider/hidden-model","provider":"hidden-provider","choices":[{"delta":{"content":"done"}}]}',
            'data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"cost":0,"cost_details":{"upstream_inference_cost":0.789}},"system_fingerprint":"hidden-fingerprint"}',
            'data: {"error":{"code":503,"message":"private hidden-provider outage"}}',
            'data: {"error":{"code":402,"message":"private hidden-provider billing"}}',
            "data: [DONE]",
            "",
          ].join("\n\n"),
          {
            headers: {
              "content-type": "text/event-stream",
              "x-openrouter-provider": "hidden-provider",
            },
          },
        ),
    })(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
          "X-Arena-Generation-ID": "gen_00000000000000000000000000000002",
        },
        body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
      }),
    )

    const body = await response.text()
    expect(response.headers.get("x-openrouter-provider")).toBeNull()
    expect(body).toContain('"content":"done"')
    expect(body).toContain('"prompt_tokens":10')
    expect(body).toContain('"type":"arena_retryable_stream_error"')
    expect(body).toContain('"type":"arena_upstream_error"')
    expect(body).not.toContain("provider-id")
    expect(body).not.toContain("hidden-model")
    expect(body).not.toContain("hidden-provider")
    expect(body).not.toContain("hidden-fingerprint")
    expect(body).not.toContain("0.123")
    expect(body).not.toContain("private")
    expect(recordedMetrics).toMatchObject({
      generationID: "gen_00000000000000000000000000000002",
      usage: { promptTokens: 10, completionTokens: 5, cost: 0, upstreamInferenceCost: 0.789 },
    })
  })

  test("turns an upstream stream break into a safe retryable event", async () => {
    const assignmentSet = {
      userId: "user-1",
      scopeID: "turn-1",
      assignments: [
        {
          assignmentID: "opaque-id",
          model: {
            displayName: "Hidden Model",
            slug: "provider/hidden-model",
            canonicalSlug: "provider/hidden-model-version",
            contextWindow: 1_000_000,
            routing: { sort: "throughput" },
          },
        },
      ],
    }
    const db = fakeDb({ assignmentSets: () => [assignmentSet] })
    let first = true
    const response = await openrouter({
      db: async () => db,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (first) {
                first = false
                controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'))
                return
              }
              controller.error(new Error("private transport failure"))
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    })(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
        },
        body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
      }),
    )

    const body = await response.text()
    expect(body).toContain('"content":"partial"')
    expect(body).toContain('"type":"arena_retryable_stream_error"')
    expect(body).not.toContain("private")
  })

  test.each(["cancelled", "failed"] as const)(
    "logs the provider and upstream generation id when a contestant stream ends early (%s)",
    async (ending) => {
      const assignmentSet = {
        userId: "user-1",
        scopeID: "turn-1",
        assignments: [
          {
            assignmentID: "opaque-id",
            model: {
              displayName: "Hidden Model",
              slug: "provider/hidden-model",
              canonicalSlug: "provider/hidden-model-version",
              contextWindow: 1_000_000,
              routing: { sort: "throughput" },
            },
          },
        ],
      }
      const db = fakeDb({ assignmentSets: () => [assignmentSet] })
      let clock = 1_000_000
      const now = spyOn(Date, "now").mockImplementation(() => clock)
      const logged: Array<{ readonly level: string; readonly message: unknown; readonly detail: unknown }> = []
      const error = spyOn(console, "error").mockImplementation((message: unknown, detail: unknown) => {
        logged.push({ level: "error", message, detail })
      })
      const info = spyOn(console, "info").mockImplementation((message: unknown, detail: unknown) => {
        logged.push({ level: "info", message, detail })
      })
      const payload = {
        id: "private-upstream-id",
        provider: "Private Provider",
        choices: [{ delta: { content: "secret output", reasoning: "secret thought" } }],
      }
      let pulls = 0
      let secondPullStarted: (() => void) | undefined
      const secondPull = new Promise<void>((resolve) => {
        secondPullStarted = resolve
      })
      let failUpstream: (() => void) | undefined
      let release: (() => void) | undefined
      try {
        const response = await openrouter({
          db: async () => db,
          streamRecovery: false,
          fetch: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  pulls++
                  if (pulls === 1) {
                    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`))
                    return
                  }
                  secondPullStarted?.()
                  if (ending === "failed") {
                    return new Promise<void>((resolve) => {
                      failUpstream = () => {
                        controller.error(new Error("private transport failure"))
                        resolve()
                      }
                    })
                  }
                  // The client cuts a stalled stream before the next upstream event arrives.
                  return new Promise<void>((resolve) => {
                    release = resolve
                  })
                },
                cancel() {
                  release?.()
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            ),
        })(
          new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Arena-Assignment-ID": "opaque-id",
              "X-Arena-Scope-ID": "turn-1",
              "X-Arena-Generation-ID": "gen_00000000000000000000000000000007",
            },
            body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
          }),
        )
        const reader = response.body!.getReader()
        const first = await reader.read()
        expect(new TextDecoder().decode(first.value)).toContain("secret output")
        await secondPull
        if (ending === "cancelled") {
          clock += 750
          await reader.cancel()
        } else {
          clock += 640
          failUpstream?.()
          while (!(await reader.read()).done) {
            // Drain the safe retryable event the client still receives.
          }
        }

        expect(logged).toHaveLength(1)
        // A cancel this soon is a Stop or a vote; a broken connection is the provider's.
        expect(logged[0]?.level).toBe(ending === "cancelled" ? "info" : "error")
        expect(logged[0]?.message).toBe("[arena-service] OpenRouter contestant stream ended early")
        const detail = String(logged[0]?.detail)
        expect(JSON.parse(detail)).toEqual({
          generationID: "gen_00000000000000000000000000000007",
          upstreamGenerationID: "private-upstream-id",
          provider: "Private Provider",
          outcome: ending,
          quietMs: ending === "cancelled" ? 750 : 640,
        })
        expect(detail).not.toContain("secret output")
        expect(detail).not.toContain("secret thought")
      } finally {
        error.mockRestore()
        info.mockRestore()
        now.mockRestore()
      }
    },
  )

  test("measures quiet time across OpenRouter processing comments and logs the idle cut as an error", async () => {
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
    })
    const upstream = new TransformStream<Uint8Array, Uint8Array>()
    const writer = upstream.writable.getWriter()
    const encoder = new TextEncoder()
    let clock = 1_000_000
    const now = spyOn(Date, "now").mockImplementation(() => clock)
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await openrouter({
        db: async () => db,
        streamRecovery: false,
        fetch: async () => new Response(upstream.readable, { headers: { "content-type": "text/event-stream" } }),
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
        }),
      )
      const reader = response.body!.getReader()

      clock += 1_000
      await writer.write(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'))
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('"content":"partial"')
      await reader.read() // Event separator.
      for (let index = 0; index < 2; index++) {
        clock += 50_000
        await writer.write(encoder.encode(": OPENROUTER PROCESSING\n\n"))
        await reader.read()
        await reader.read()
      }
      clock += 25_000
      await writer.write(new Uint8Array())
      clock += 25_000
      await reader.cancel()

      expect(error).toHaveBeenCalledTimes(1)
      expect(JSON.parse(String(error.mock.calls[0]?.[1]))).toMatchObject({ outcome: "cancelled", quietMs: 150_000 })
    } finally {
      error.mockRestore()
      now.mockRestore()
    }
  })

  test("records a complete answer with its usage, provider and OpenRouter generation id", async () => {
    const written: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => {
        written.push(document)
      },
    })
    const response = await openrouter({
      db: async () => db,
      fetch: async () =>
        Response.json({
          id: "upstream-generation",
          provider: "Private Provider",
          usage: { prompt_tokens: 10, completion_tokens: 5 },
          choices: [{ message: { content: "done" }, finish_reason: "stop" }],
        }),
    })(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
          "X-Arena-Generation-ID": "gen_0000000000000000000000000000000a",
        },
        body: JSON.stringify({ model: "contestant", messages: [], stream: false }),
      }),
    )

    const body = await response.text()
    expect(body).not.toContain("upstream-generation")
    expect(body).not.toContain("Private Provider")
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({
      generationID: "gen_0000000000000000000000000000000a",
      outcome: "complete",
      upstreamGenerationID: "upstream-generation",
      provider: "Private Provider",
      usage: { promptTokens: 10, completionTokens: 5 },
      finishReason: "stop",
    })
  })

  test("records a cancelled stream with the silence it waited through and no usage", async () => {
    const written: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => {
        written.push(document)
      },
    })
    const upstream = new TransformStream<Uint8Array, Uint8Array>()
    const writer = upstream.writable.getWriter()
    const encoder = new TextEncoder()
    let clock = 1_000_000
    const now = spyOn(Date, "now").mockImplementation(() => clock)
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await openrouter({
        db: async () => db,
        streamRecovery: false,
        fetch: async () => new Response(upstream.readable, { headers: { "content-type": "text/event-stream" } }),
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_0000000000000000000000000000000b",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
        }),
      )
      const reader = response.body!.getReader()
      await writer.write(
        encoder.encode(
          'data: {"id":"upstream-generation","provider":"Private Provider","choices":[{"delta":{"content":"partial"}}]}\n\n',
        ),
      )
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('"content":"partial"')
      await reader.read() // Event separator.
      clock += 150_000
      await reader.cancel()

      expect(error).toHaveBeenCalledTimes(1)
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        generationID: "gen_0000000000000000000000000000000b",
        outcome: "cancelled",
        quietMs: 150_000,
        upstreamGenerationID: "upstream-generation",
        provider: "Private Provider",
      })
      expect(written[0]).not.toHaveProperty("usage")
    } finally {
      error.mockRestore()
      now.mockRestore()
    }
  })

  test("records a broken stream as failed with the silence before the break and no usage", async () => {
    const written: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => {
        written.push(document)
      },
    })
    const encoder = new TextEncoder()
    let pulls = 0
    let secondPullStarted: (() => void) | undefined
    const secondPull = new Promise<void>((resolve) => {
      secondPullStarted = resolve
    })
    let failUpstream: (() => void) | undefined
    let clock = 1_000_000
    const now = spyOn(Date, "now").mockImplementation(() => clock)
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await openrouter({
        db: async () => db,
        streamRecovery: false,
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                pulls++
                if (pulls === 1) {
                  controller.enqueue(
                    encoder.encode(
                      'data: {"id":"upstream-generation","provider":"Private Provider","choices":[{"delta":{"content":"partial"}}]}\n\n',
                    ),
                  )
                  return
                }
                secondPullStarted?.()
                return new Promise<void>((resolve) => {
                  failUpstream = () => {
                    controller.error(new Error("private transport failure"))
                    resolve()
                  }
                })
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_0000000000000000000000000000000c",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
        }),
      )
      const text = response.text()
      await secondPull
      clock += 640
      failUpstream?.()
      expect(await text).toContain('"type":"arena_retryable_stream_error"')

      expect(error).toHaveBeenCalledTimes(1)
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        generationID: "gen_0000000000000000000000000000000c",
        outcome: "failed",
        quietMs: 640,
        upstreamGenerationID: "upstream-generation",
        provider: "Private Provider",
      })
      expect(written[0]).not.toHaveProperty("usage")
    } finally {
      error.mockRestore()
      now.mockRestore()
    }
  })

  test("records an OpenRouter refusal as an error with its status and the provider it names", async () => {
    const written: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => {
        written.push(document)
      },
    })
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await openrouter({
        db: async () => db,
        fetch: async () =>
          Response.json(
            { error: { code: 400, message: "Provider returned error", metadata: { provider: "xAI" } } },
            { status: 400 },
          ),
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_0000000000000000000000000000000d",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
        }),
      )

      expect(response.status).toBe(400)
      expect(await response.text()).toContain("arena_upstream_error")
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        generationID: "gen_0000000000000000000000000000000d",
        outcome: "error",
        status: 400,
        provider: "xAI",
      })
      expect(written[0]).not.toHaveProperty("usage")
    } finally {
      error.mockRestore()
    }
  })

  test("records a fetch rejected before any answer as failed", async () => {
    const written: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        { userId: "user-1", scopeID: "turn-1", assignments: [{ assignmentID: "opaque-id", model: pool[0] }] },
      ],
      recordMetrics: (document) => {
        written.push(document)
      },
    })
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await openrouter({
        db: async () => db,
        fetch: async () => {
          throw new Error("private transport failure")
        },
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_0000000000000000000000000000000e",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
        }),
      )

      expect(response.status).toBe(502)
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        generationID: "gen_0000000000000000000000000000000e",
        outcome: "failed",
      })
      expect(written[0]).not.toHaveProperty("usage")
      expect(written[0]).not.toHaveProperty("quietMs")
    } finally {
      error.mockRestore()
    }
  })

  test.each([
    {
      label: "tool result",
      messages: [{ role: "tool", content: "plain result" }],
      refusal: "Request contains an invalid argument.",
      retriedMessages: [{ role: "tool", content: '{"output":"plain result"}' }],
    },
    {
      label: "assistant continuation",
      messages: [{ role: "assistant", content: "Prior answer" }],
      refusal: "Requests ending with a model turn are not supported.",
      retriedMessages: [
        { role: "assistant", content: "Prior answer" },
        { role: "user", content: "Continue the previous response." },
      ],
    },
  ])("records one completed generation after a Gemini $label retry", async ({ messages, refusal, retriedMessages }) => {
    const written: Record<string, unknown>[] = []
    const db = fakeDb({
      assignmentSets: () => [
        {
          userId: "user-1",
          scopeID: "turn-1",
          assignments: [
            {
              assignmentID: "opaque-id",
              model: { ...pool[0], slug: "google/gemini-4-carbon", canonicalSlug: "google/gemini-4-carbon" },
            },
          ],
        },
      ],
      recordMetrics: (document) => {
        written.push(document)
      },
    })
    let calls = 0
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const response = await openrouter({
        db: async () => db,
        fetch: async (_url, init) => {
          calls++
          const sent = JSON.parse(await new Response(init?.body).text())
          expect(sent.messages).toEqual(calls === 1 ? messages : retriedMessages)
          if (calls === 1) {
            return Response.json(
              {
                error: {
                  code: 400,
                  metadata: {
                    provider_name: "Google AI Studio",
                    raw: JSON.stringify({
                      error: {
                        code: 400,
                        status: "INVALID_ARGUMENT",
                        message: refusal,
                      },
                    }),
                  },
                },
              },
              { status: 400 },
            )
          }
          return Response.json({
            id: "retried-generation",
            provider: "Google AI Studio",
            usage: { prompt_tokens: 7, completion_tokens: 3 },
            choices: [{ message: { content: "done" }, finish_reason: "stop" }],
          })
        },
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
            "X-Arena-Generation-ID": "gen_0000000000000000000000000000000f",
          },
          body: JSON.stringify({
            model: "contestant",
            messages,
            stream: false,
          }),
        }),
      )

      expect(response.status).toBe(200)
      expect(calls).toBe(2)
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        generationID: "gen_0000000000000000000000000000000f",
        outcome: "complete",
        upstreamGenerationID: "retried-generation",
        usage: { promptTokens: 7, completionTokens: 3 },
      })
    } finally {
      error.mockRestore()
    }
  })

  test("ends every stream that stops early on an event boundary, so the client can read its error", async () => {
    const assignmentSet = {
      userId: "user-1",
      scopeID: "turn-1",
      assignments: [
        {
          assignmentID: "opaque-id",
          model: {
            displayName: "Hidden Model",
            slug: "provider/hidden-model",
            canonicalSlug: "x",
            contextWindow: 1_000_000,
            routing: {},
          },
        },
      ],
    }
    const partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
    // A slow connection stops wherever the bytes ran out, not on an event boundary.
    for (const [sent, end] of [
      [`${partial}data: {"choi`, "close"],
      [partial.slice(0, -1), "close"],
      [`${partial}data: {"choi`, "error"],
      [partial.slice(0, -1), "error"],
    ] as const) {
      let first = true
      const response = await openrouter({
        db: async () => fakeDb({ assignmentSets: () => [assignmentSet] }),
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (first) {
                  first = false
                  controller.enqueue(new TextEncoder().encode(sent))
                  return
                }
                if (end === "close") controller.close()
                else controller.error(new Error("private transport failure"))
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
        }),
      )

      const body = await response.text()
      // An SSE client joins the data lines of one event; each event must still be one JSON value.
      const events = body
        .split("\n\n")
        .map((event) =>
          event
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice("data:".length).trim())
            .join("\n"),
        )
        .filter(Boolean)
        .map((data) => JSON.parse(data) as Record<string, unknown>)
      expect({ sent, end, endsEvent: body.endsWith("\n\n") }).toEqual({ sent, end, endsEvent: true })
      expect(events[0]).toMatchObject({ choices: [{ delta: { content: "partial" } }] })
      // A clean close after a whole line is not an error here: the engine finds no finish and retries.
      if (end === "error" || sent.endsWith('{"choi')) expect(events.at(-1)).toHaveProperty("error")
      else expect(events).toHaveLength(1)
    }
  })

  test("answers an unreadable upstream body with a 502", async () => {
    const assignmentSet = {
      userId: "user-1",
      scopeID: "turn-1",
      assignments: [
        {
          assignmentID: "opaque-id",
          model: {
            displayName: "Hidden Model",
            slug: "provider/hidden-model",
            canonicalSlug: "provider/hidden-model-version",
            contextWindow: 1_000_000,
            routing: { sort: "throughput" },
          },
        },
      ],
    }
    const db = fakeDb({ assignmentSets: () => [assignmentSet] })
    const response = await openrouter({
      db: async () => db,
      fetch: async () => new Response("not JSON", { headers: { "content-type": "application/json" } }),
    })(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "opaque-id",
          "X-Arena-Scope-ID": "turn-1",
        },
        body: JSON.stringify({ model: "contestant", messages: [], stream: false }),
      }),
    )

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: { message: "OpenRouter request failed" } })
  })

  test("answers an offline machine with the network body only where the service runs locally", async () => {
    const assignmentSet = {
      userId: "user-1",
      scopeID: "turn-1",
      assignments: [
        {
          assignmentID: "opaque-id",
          model: {
            displayName: "Hidden Model",
            slug: "provider/hidden-model",
            canonicalSlug: "provider/hidden-model-version",
            contextWindow: 1_000_000,
            routing: { sort: "throughput" },
          },
        },
      ],
    }
    const db = fakeDb({ assignmentSets: () => [assignmentSet] })
    const failure = new Error("Unable to connect. Is the computer able to access the url?")
    const send = (options: Partial<ArenaServiceOptions>) =>
      openrouter({
        db: async () => db,
        fetch: async () => {
          throw failure
        },
        ...options,
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": "opaque-id",
            "X-Arena-Scope-ID": "turn-1",
          },
          body: JSON.stringify({ model: "contestant", messages: [], stream: true }),
        }),
      )

    const local = await send({ networkUnavailable: async (error) => error === failure })
    expect(local.status).toBe(503)
    expect(await local.json()).toEqual({
      error: { message: "Arena network is unavailable", type: "arena_network_unavailable" },
    })
    expect((await send({ networkUnavailable: async () => false })).status).toBe(502)
    expect((await send({})).status).toBe(502)
  })

  test("rejects cross-account, cross-scope, and incomplete assignment credentials", async () => {
    const assignmentSet = {
      userId: "user-1",
      scopeID: "turn-1",
      assignments: [
        {
          assignmentID: "opaque-id",
          model: {
            displayName: "Hidden Model",
            slug: "provider/hidden-model",
            canonicalSlug: "provider/hidden-model-version",
            contextWindow: 1_000_000,
            routing: { sort: "throughput" },
          },
        },
      ],
    }
    let contacted = 0
    // The assignment ID is not part of the filter: the proxy matches it
    // inside the sets the account and scope select.
    const db = fakeDb({
      assignmentSets: (filter) =>
        filter.userId === assignmentSet.userId && filter.scopeID === assignmentSet.scopeID ? [assignmentSet] : [],
    })
    const invoke = (userId: string, scopeID?: string, assignmentID = "opaque-id") =>
      openrouter({
        resolveCaller: async () => ({ id: userId }),
        db: async () => db,
        fetch: async () => {
          contacted++
          return Response.json({ choices: [] })
        },
      })(
        new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": assignmentID,
            ...(scopeID ? { "X-Arena-Scope-ID": scopeID } : {}),
          },
          body: JSON.stringify({ model: "contestant", messages: [] }),
        }),
      )

    expect((await invoke("user-2", "turn-1")).status).toBe(403)
    expect((await invoke("user-1", "turn-2")).status).toBe(403)
    expect((await invoke("user-1", "turn-1", "other-id")).status).toBe(403)
    expect((await invoke("user-1")).status).toBe(400)
    expect(contacted).toBe(0)
  })
})
