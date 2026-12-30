import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { createArenaService, type Fetch, type ModelPool } from "@agent-duel/arena-service"
import { mediumModel, unnamedMediumModel } from "@agent-duel/arena-service/default-pool"
import { utilityModels } from "@agent-duel/arena-service/utility-model"
import { connectLocalStore } from "@/arena/local-store"

// Same three profiles as the control plane's development pool, so the
// expectations below name real models.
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

const [glm, qwen, grok] = pool

type Upstream = {
  readonly url: string
  readonly authorization: string | null
  readonly body: Record<string, unknown>
}

function upstreamBody(body: RequestInit["body"]) {
  const text = typeof body === "string" ? body : new TextDecoder().decode(body as ArrayBuffer)
  return JSON.parse(text) as Record<string, unknown>
}

/** A service over a fresh SQLite local store, with every source of randomness fixed. */
async function localService(input: {
  readonly ids: string[]
  readonly random: number[]
  readonly busyProvider?: string
}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "arena-service-sqlite-"))
  const store = await connectLocalStore({ directory })
  const upstream: Upstream[] = []
  const endpointRequests: string[] = []
  let catalogRequests = 0
  const fetch: Fetch = async (url, init) => {
    if (String(url) === "https://openrouter.ai/api/v1/models/user") {
      catalogRequests++
      const data = [...pool, mediumModel, unnamedMediumModel].map((profile, index) => ({
        canonical_slug: profile.canonicalSlug,
        context_length: profile.contextWindow,
        top_provider: { max_completion_tokens: [450_000, null, 450_000, 128_000, 128_000][index] },
        architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
        supported_parameters: ["reasoning", "reasoning_effort", "tool_choice", "tools"],
        reasoning: { supported_efforts: ["high", "xhigh"] },
      }))
      return Response.json({ data })
    }
    if (String(url).endsWith("/endpoints")) {
      endpointRequests.push(String(url))
      const limits = String(url).includes(glm.slug) ? [450_000, 131_072] : [450_000]
      const endpoints = limits.map((limit, index) => ({
        tag: `host-${index}/fp8`,
        quantization: "fp8",
        max_completion_tokens: limit,
        pricing: { prompt: "0.000001", completion: "0.000002" },
        supported_parameters: ["tools", "reasoning", "reasoning_effort", "max_tokens"],
      }))
      return Response.json({ data: { endpoints } })
    }
    const body = upstreamBody(init?.body)
    upstream.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization"), body })
    if (input.busyProvider && upstream.length === 1) {
      return Response.json({ error: { code: 429, metadata: { provider_name: input.busyProvider } } }, { status: 429 })
    }
    return Response.json({
      id: "provider-generation",
      model: body.model,
      provider: "hidden-provider",
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.123 },
      choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
    })
  }
  const service = createArenaService({
    resolveCaller: async () => ({ id: "local" }),
    db: async () => store.db,
    pool,
    openRouterApiKey: "user-key",
    fetch,
    uuid: () => input.ids.shift() ?? crypto.randomUUID(),
    random: () => input.random.shift() ?? 0,
    now: () => new Date("2000-01-01T00:00:00.000Z"),
  })
  async function send(request: Request) {
    const response = await service.route(request)
    if (!response) throw new Error(`No Arena route answered ${request.url}`)
    return response
  }
  return {
    db: store.db,
    upstream,
    endpointRequests,
    get catalogRequests() {
      return catalogRequests
    },
    assignments: (body: unknown) =>
      send(
        new Request("http://arena.local/api/arena/assignments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      ),
    contestant: (scopeID: string, assignmentID: string, generationID?: string, model = "contestant") =>
      send(
        new Request("http://arena.local/api/openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Arena-Assignment-ID": assignmentID,
            "X-Arena-Scope-ID": scopeID,
            ...(generationID ? { "X-Arena-Generation-ID": generationID } : {}),
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "fix it" }],
            stream: false,
            max_tokens: 256_000,
          }),
        }),
      ),
    comparison: (scopeID: string) =>
      send(
        new Request("http://arena.local/api/arena/comparison", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scopeID, messages: [{ role: "user", content: "compare" }], temperature: 0 }),
        }),
      ),
    async [Symbol.asyncDispose]() {
      await store.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

const generationA = `gen_${"a".repeat(32)}`
const generationB = `gen_${"b".repeat(32)}`

describe("Arena service on the desktop SQLite local store", () => {
  // A store restored behind the control plane reuses turn IDs. The draw says whether the set it
  // hands back was already decided, so the engine needs no round trip of its own to find out.
  test("marks a redrawn battle set decided once a vote resolved it", async () => {
    await using arena = await localService({ ids: ["assignment-a", "assignment-b"], random: [0, 0.999] })
    const pair = [{ assignmentID: "assignment-a" }, { assignmentID: "assignment-b" }]

    const created = await arena.assignments({ action: "create", kind: "battle", scopeID: "turn-reused" })
    expect(await created.json()).toEqual({ assignments: pair, decided: false })
    const redrawnOpen = await arena.assignments({ action: "create", kind: "battle", scopeID: "turn-reused" })
    expect(await redrawnOpen.json()).toEqual({ assignments: pair, decided: false })
    expect(arena.catalogRequests).toBe(1)
    expect(arena.endpointRequests).toEqual([])

    const resolved = await arena.assignments({
      action: "resolve",
      kind: "battle",
      scopeID: "turn-reused",
      decision: "select:a",
    })
    expect(resolved.status).toBe(200)
    const redrawnDecided = await arena.assignments({ action: "create", kind: "battle", scopeID: "turn-reused" })
    expect(await redrawnDecided.json()).toEqual({ assignments: pair, decided: true })
  })
  test("keeps the model ceiling across a retry and restores the shared limit on the next step", async () => {
    await using arena = await localService({ ids: ["side"], random: [0], busyProvider: "Host 1" })
    const created = await arena.assignments({ action: "create", kind: "single", scopeID: "turn" })
    expect(await created.json()).toEqual({ assignments: [{ assignmentID: "side" }], decided: false })
    expect((await arena.contestant("turn", "side", generationA)).status).toBe(200)
    expect((await arena.contestant("turn", "side", generationB)).status).toBe(200)
    expect(arena.upstream.map(({ body }) => body.max_tokens)).toEqual([131_072, 256_000, 131_072])
    expect(arena.upstream[1]?.body.provider).toEqual({ ...glm.routing, ignore: ["host-1"] })
    expect(arena.endpointRequests).toEqual([`https://openrouter.ai/api/v1/models/${glm.slug}/endpoints`])
  })

  // Sets used to be looked up by the dotted path "assignments.assignmentID",
  // which matches 0 rows here because the query emulation cannot reach into an
  // array, so every contestant call answered 403.
  test("keeps both providers available on the first request even when one accepts the full output", async () => {
    await using arena = await localService({ ids: ["assignment-a", "assignment-b"], random: [0, 0.999] })

    const created = await arena.assignments({ action: "create", kind: "battle", scopeID: "turn-1" })
    expect(created.status).toBe(200)
    expect(await created.json()).toEqual({
      assignments: [{ assignmentID: "assignment-a" }, { assignmentID: "assignment-b" }],
      decided: false,
    })

    const sideA = await arena.contestant("turn-1", "assignment-a", generationA)
    expect(sideA.status).toBe(200)
    const sideAText = await sideA.text()
    expect(sideAText).not.toContain(glm.slug)
    expect(sideAText).not.toContain("hidden-provider")

    const sideB = await arena.contestant("turn-1", "assignment-b", generationB)
    expect(sideB.status).toBe(200)
    expect(await sideB.text()).not.toContain(grok.slug)

    expect(arena.upstream).toHaveLength(2)
    expect(arena.upstream[0]).toEqual({
      url: "https://openrouter.ai/api/v1/chat/completions",
      authorization: "Bearer user-key",
      body: {
        model: glm.slug,
        max_tokens: 131_072,
        messages: [{ role: "user", content: "fix it" }],
        stream: false,
        reasoning: { effort: "high" },
        provider: glm.routing,
        session_id: "assignment-a",
        prompt_cache_key: "assignment-a",
        stream_options: { include_usage: true },
      },
    })
    expect(arena.upstream[1]?.body).toMatchObject({
      model: grok.slug,
      max_tokens: 256_000,
      provider: grok.routing,
      session_id: "assignment-b",
      prompt_cache_key: "assignment-b",
    })

    const unknown = await arena.contestant("turn-1", "assignment-unknown")
    expect(unknown.status).toBe(403)
    expect(arena.upstream).toHaveLength(2)

    const comparison = await arena.comparison("turn-1")
    expect(comparison.status).toBe(200)
    expect(arena.upstream).toHaveLength(3)
    expect(arena.upstream[2]?.body).toMatchObject({ model: utilityModels[0].id, provider: utilityModels[0].routing })

    const resolved = await arena.assignments({
      action: "resolve",
      kind: "battle",
      scopeID: "turn-1",
      decision: "select:b",
    })
    expect(resolved.status).toBe(200)
    // The control plane keeps the provider that served each call; the reveal returns usage only.
    const stored = await arena.db.collection("arenaAssignmentGenerationMetrics").find({ scopeID: "turn-1" }).toArray()
    expect(stored.map((item) => item.provider)).toEqual(["hidden-provider", "hidden-provider"])
    const revealed = await resolved.json()
    expect(JSON.stringify(revealed)).not.toContain("hidden-provider")
    expect(revealed).toMatchObject({
      decision: "select:b",
      assignments: [
        {
          assignmentID: "assignment-a",
          model: glm.displayName,
          metrics: [
            { generationID: generationA, usage: { promptTokens: 10, completionTokens: 5 }, finishReason: "stop" },
          ],
        },
        {
          assignmentID: "assignment-b",
          model: grok.displayName,
          metrics: [
            { generationID: generationB, usage: { promptTokens: 10, completionTokens: 5 }, finishReason: "stop" },
          ],
        },
      ],
    })

    const afterVote = await arena.contestant("turn-1", "assignment-a")
    expect(afterVote.status).toBe(403)
    expect(await afterVote.json()).toEqual({ error: { message: "Arena assignment is invalid" } })
    expect((await arena.comparison("turn-1")).status).toBe(403)
    expect(arena.upstream).toHaveLength(3)
  })

  test("routes a single-contestant call (a dotted-path assignment lookup matches 0 rows on SQLite)", async () => {
    await using arena = await localService({ ids: ["assignment-single"], random: [0.5] })

    const created = await arena.assignments({
      action: "create",
      kind: "single",
      scopeID: "turn-single",
      modelSize: "frontier",
    })
    expect(created.status).toBe(200)
    expect(await created.json()).toEqual({ assignments: [{ assignmentID: "assignment-single" }], decided: false })

    const routed = await arena.contestant("turn-single", "assignment-single")
    expect(routed.status).toBe(200)
    expect(await routed.text()).not.toContain(qwen.slug)
    expect(arena.upstream).toHaveLength(1)
    expect(arena.upstream[0]?.body).toMatchObject({ model: qwen.slug, provider: qwen.routing, max_tokens: 32_000 })
    expect(arena.endpointRequests).toEqual([])

    expect((await arena.contestant("turn-other", "assignment-single")).status).toBe(403)
    expect(arena.upstream).toHaveLength(1)
  })

  test("routes an older desktop's Medium assignment with its catalog output and xhigh reasoning", async () => {
    await using arena = await localService({ ids: ["assignment-medium"], random: [0.5] })

    const created = await arena.assignments({
      action: "create",
      kind: "single",
      scopeID: "turn-medium",
      modelSize: "medium",
    })
    expect(created.status).toBe(200)
    expect(await created.json()).toEqual({ assignments: [{ assignmentID: "assignment-medium" }], decided: false })

    const routed = await arena.contestant("turn-medium", "assignment-medium", undefined, "medium")
    expect(routed.status).toBe(200)
    expect(arena.upstream[0]?.body).toMatchObject({
      max_tokens: 128_000,
      model: "openai/gpt-5.6-luna",
      reasoning: { effort: "xhigh" },
    })
  })
})
