import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import type { MongoClient } from "mongodb"
import type { Caller } from "./context"
import type { EndpointCatalog } from "./endpoint-label"
import { loadGenerationCapture } from "./generation-capture"
import { MEDIA_PATH, MEDIA_TYPE_HEADER, mediaReference } from "./media"
import { memoryMediaStore } from "./memory-media-store"
import { connectMongoDb, type MongoDb } from "./mongo"
import { DEFAULT_MODEL_OUTPUT_LIMIT, type ModelPool } from "./pool"
import { createArenaService, type ArenaService, type ArenaServiceOptions } from "./service"
import { utilityModels } from "./utility-model"

const uri = process.env.OPENCODE_ARENA_MONGODB_URI
const database = `agent_duel_service_test_${crypto.randomUUID().replaceAll("-", "")}`
let client: MongoClient
let db: MongoDb

const testPool = [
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
] as const satisfies ModelPool

const fixedNow = new Date("2000-01-01T00:00:00.000Z")
const generationID = "gen_00000000000000000000000000000001"

beforeAll(async () => {
  if (!uri) throw new Error("OPENCODE_ARENA_MONGODB_URI must be set to run the Arena service tests")
  ;({ client, db } = await connectMongoDb({ uri, database }))
})

beforeEach(async () => {
  await db.collection("arenaAssignmentSets").deleteMany({})
  await db.collection("arenaAssignmentGenerationMetrics").deleteMany({})
  await db.collection("arenaGenerationCaptures").deleteMany({})
  await db.collection("arenaGenerationParts").deleteMany({})
  await db.collection("arenaEndpointCatalog").deleteMany({})
})

afterAll(async () => {
  if (!uri) return
  await client.db(database).dropDatabase()
  await client.close()
})

type UpstreamCall = {
  readonly url: string
  readonly headers: Headers
  readonly body: Record<string, unknown>
}

/** Callers authenticate as `Bearer <user id>`; no Authorization header means no caller. */
async function callerFromHeader(request: Request): Promise<Caller | undefined> {
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "")
  return token ? { id: token } : undefined
}

function createService(overrides: Partial<ArenaServiceOptions> = {}) {
  const ids = ["assignment-a", "assignment-b"]
  const random = [0, 0.999]
  const upstream: UpstreamCall[] = []
  const validated: string[] = []
  const service = createArenaService({
    resolveCaller: callerFromHeader,
    db: async () => db,
    pool: testPool,
    openRouterApiKey: "server-secret",
    uuid: () => ids.shift() ?? crypto.randomUUID(),
    random: () => random.shift() ?? 0,
    now: () => fixedNow,
    validateModels: async (apiKey) => {
      validated.push(apiKey)
    },
    fetch: async (input, init) => {
      const raw = init?.body
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw as ArrayBuffer)
      const body = JSON.parse(text) as Record<string, unknown>
      upstream.push({ url: String(input), headers: new Headers(init?.headers), body })
      if (body.model === utilityModels[0].id) return Response.json({ choices: [{ message: { content: "A" } }] })
      return Response.json(
        {
          id: "provider-generation",
          model: body.model,
          provider: "hidden-provider",
          usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.123 },
          choices: [{ message: { content: "done" }, finish_reason: "stop" }],
        },
        { headers: { "x-openrouter-provider": "hidden-provider" } },
      )
    },
    ...overrides,
  })
  return { service, upstream, validated }
}

async function send(service: ArenaService, request: Request) {
  const response = await service.route(request)
  if (!response) throw new Error(`Arena service did not route ${new URL(request.url).pathname}`)
  return response
}

function assignmentsRequest(body: unknown, userId: string | undefined = "user-1") {
  return new Request("https://control.test/api/arena/assignments", {
    method: "POST",
    headers: { ...(userId ? { Authorization: `Bearer ${userId}` } : {}), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

function comparisonRequest(scopeID: string, userId: string | undefined = "user-1") {
  return new Request("https://control.test/api/arena/comparison", {
    method: "POST",
    headers: { ...(userId ? { Authorization: `Bearer ${userId}` } : {}), "Content-Type": "application/json" },
    body: JSON.stringify({ scopeID, messages: [{ role: "user", content: "compare" }], temperature: 0 }),
  })
}

function contestantRequest(
  input: { readonly assignmentID: string; readonly scopeID: string; readonly model?: string },
  userId: string | undefined = "user-1",
) {
  return new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
    method: "POST",
    headers: {
      ...(userId ? { Authorization: `Bearer ${userId}` } : {}),
      "Content-Type": "application/json",
      "X-Arena-Assignment-ID": input.assignmentID,
      "X-Arena-Scope-ID": input.scopeID,
      "X-Arena-Generation-ID": generationID,
    },
    body: JSON.stringify({
      model: input.model ?? "contestant",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
    }),
  })
}

describe("Arena service", () => {
  test("routes only its three paths", async () => {
    let resolved = 0
    const { service } = createService({
      resolveCaller: async (request) => {
        resolved += 1
        return callerFromHeader(request)
      },
    })

    for (const path of [
      "/api/unknown",
      "/api/arena/assignments/extra",
      "/api/arena",
      "/api/openrouter",
      "/openrouter/api/v1/chat/completions",
    ]) {
      expect(
        await service.route(new Request(`https://control.test${path}`, { method: "POST", body: "{}" })),
      ).toBeUndefined()
    }
    expect(resolved).toBe(0)

    const assignments = await send(service, assignmentsRequest({ action: "unknown" }))
    expect(assignments.status).toBe(400)
    expect(await assignments.json()).toEqual({ error: "Arena assignment action is invalid" })

    const comparison = await send(
      service,
      new Request("https://control.test/api/arena/comparison", {
        method: "POST",
        headers: { Authorization: "Bearer user-1", "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    )
    expect(comparison.status).toBe(400)
    expect(await comparison.json()).toEqual({ error: "Arena comparison request is invalid" })

    const openrouter = await send(
      service,
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: "Bearer user-1", "Content-Type": "application/json" },
        body: JSON.stringify({ model: "contestant", messages: [] }),
      }),
    )
    expect(openrouter.status).toBe(400)
    expect(await openrouter.json()).toEqual({ error: { message: "Arena assignment scope is invalid" } })
    expect(resolved).toBe(3)
  })

  test("answers 400 for a bad assignment request and 500 for its own failure, and logs which it was", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {})
    const logged = () => errors.mock.calls.splice(0).map(([, details]) => JSON.parse(String(details)))
    try {
      const { service } = createService()
      const invalid = { action: "resolve", kind: "battle", scopeID: "turn-1", decision: "select:c" }
      const refused = await send(service, assignmentsRequest(invalid))
      expect(refused.status).toBe(400)
      expect(logged()).toEqual([
        {
          status: 400,
          action: "resolve",
          kind: "battle",
          scopeID: "turn-1",
          error: "Arena assignment decision is invalid",
        },
      ])

      const withBody = (body: BodyInit) =>
        new Request("https://control.test/api/arena/assignments", {
          method: "POST",
          headers: { Authorization: "Bearer user-1" },
          body,
        })
      expect((await send(service, withBody('{"action":"cre'))).status).toBe(400)
      expect(logged()).toEqual([{ status: 400, error: "Arena assignment request is not valid JSON" }])

      const lost = new ReadableStream({ pull: (controller) => controller.error(new Error("socket closed")) })
      expect((await send(service, withBody(lost))).status).toBe(500)
      expect(logged()).toEqual([{ status: 500, error: "socket closed" }])

      const { service: withoutDatabase } = createService({
        db: async () => {
          throw new Error("connection pool closed", { cause: new Error("socket hang up") })
        },
      })
      // As long as a real battle ID, which has to stay whole for a log search to find it.
      const scopeID = `turn|${"x".repeat(128)}`
      const create = { action: "create", kind: "battle", scopeID }
      const failed = await send(withoutDatabase, assignmentsRequest(create))
      expect(failed.status).toBe(500)
      expect(await failed.json()).toEqual({ error: "connection pool closed" })
      expect(logged()).toEqual([
        {
          status: 500,
          action: "create",
          kind: "battle",
          scopeID,
          error: "connection pool closed",
          cause: "Error: socket hang up",
        },
      ])
    } finally {
      errors.mockRestore()
    }
  })

  test("logs an assignment request refused with 404, 409 or 503, and answers it as before", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {})
    const { service } = createService()
    const { service: withoutKey } = createService({ openRouterApiKey: undefined })
    const refuse = async (on: ArenaService, input: Record<string, unknown>, status: number, error: string) => {
      const refused = await send(on, assignmentsRequest(input))
      expect(refused.status).toBe(status)
      expect(await refused.json()).toEqual({ error })
      const { action, kind, scopeID } = input
      expect(errors.mock.calls.splice(0).map(([line, details]) => [line, JSON.parse(String(details))])).toEqual([
        ["[arena-service] Arena assignment request failed", { status, action, kind, scopeID, error }],
      ])
    }
    try {
      const battle = { kind: "battle", scopeID: "turn-1" }
      const resolve = { ...battle, action: "resolve", decision: "select:a" }
      const invalidate = { ...battle, action: "invalidate", decisionEpoch: 0 }
      const create = { ...battle, action: "create" }

      await refuse(withoutKey, create, 503, "Arena contestants are unavailable")
      await refuse(service, resolve, 404, "Arena assignment was not found")
      await send(service, assignmentsRequest(create))
      await refuse(service, { ...invalidate, pair: ["x", "y"] }, 404, "Arena assignment was not found")
      const pair = ["assignment-a", "assignment-b"]
      expect((await send(service, assignmentsRequest({ ...invalidate, pair }))).status).toBe(200)
      expect(errors).not.toHaveBeenCalled()
      await refuse(service, resolve, 409, "Arena decision has expired")
    } finally {
      errors.mockRestore()
    }
  })

  test("keeps the OpenRouter key out of a failed assignment request's answer and log", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {})
    try {
      // What Node's fetch throws for a key with a line break in it.
      const refused = 'Headers.append: "Bearer server\nsecret" is an invalid header value.'
      const { service } = createService({
        openRouterApiKey: "server\nsecret",
        validateModels: async () => {
          throw new Error(refused, { cause: new Error(refused) })
        },
      })
      const failed = await send(service, assignmentsRequest({ action: "create", kind: "battle", scopeID: "turn-1" }))
      const error = 'Headers.append: "Bearer [OpenRouter key]" is an invalid header value.'
      expect(failed.status).toBe(500)
      expect(await failed.json()).toEqual({ error })
      expect(errors.mock.calls.map(([, details]) => JSON.parse(String(details)))).toEqual([
        { status: 500, action: "create", kind: "battle", scopeID: "turn-1", error, cause: `Error: ${error}` },
      ])
    } finally {
      errors.mockRestore()
    }
  })

  test("a deployment can read an assignment request again while it opens the database", async () => {
    const create = { action: "create", kind: "battle", scopeID: "turn-1" }
    const request = assignmentsRequest(create)
    const seen: unknown[] = []
    const { service } = createService({
      db: async () => {
        seen.push(await request.clone().json())
        return db
      },
    })
    const created = await send(service, request)
    expect(await created.json()).toEqual({
      assignments: [{ assignmentID: "assignment-a" }, { assignmentID: "assignment-b" }],
      decided: false,
    })
    expect(created.status).toBe(200)
    expect(seen).toEqual([create])
  })

  test("runs a battle from assignment to resolution for one caller", async () => {
    const { service, upstream, validated } = createService()

    const created = await send(service, assignmentsRequest({ action: "create", kind: "battle", scopeID: "turn-1" }))
    expect(created.status).toBe(200)
    const publicPayload = await created.json()
    expect(publicPayload).toEqual({
      assignments: [{ assignmentID: "assignment-a" }, { assignmentID: "assignment-b" }],
      decided: false,
    })
    for (const profile of testPool) {
      expect(JSON.stringify(publicPayload)).not.toContain(profile.displayName)
      expect(JSON.stringify(publicPayload)).not.toContain(profile.slug)
    }
    expect(validated).toEqual(["server-secret"])

    const routed = await send(service, contestantRequest({ assignmentID: "assignment-a", scopeID: "turn-1" }))
    expect(routed.status).toBe(200)
    expect(upstream).toHaveLength(1)
    const contestantCall = upstream[0]!
    expect(contestantCall.url).toBe("https://openrouter.ai/api/v1/chat/completions")
    expect(contestantCall.headers.get("authorization")).toBe("Bearer server-secret")
    expect(contestantCall.body).toEqual({
      model: "z-ai/glm-5.2-20260616",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
      reasoning: { effort: "high" },
      provider: {
        sort: "throughput",
        require_parameters: true,
        max_price: { prompt: 2.1, completion: 6.6 },
      },
      // One cache key per contestant keeps its provider cache warm across steps.
      prompt_cache_key: "assignment-a",
      session_id: "assignment-a",
      // A request without an output cap gets the private one, so the provider cannot pick a larger default.
      max_tokens: DEFAULT_MODEL_OUTPUT_LIMIT,
      stream_options: { include_usage: true },
    })
    expect(routed.headers.get("x-openrouter-provider")).toBeNull()
    const routedPayload = (await routed.json()) as Record<string, unknown>
    expect(routedPayload).toEqual({
      id: generationID,
      usage: { prompt_tokens: 10, completion_tokens: 5 },
      choices: [{ message: { content: "done" }, finish_reason: "stop" }],
    })
    expect(JSON.stringify(routedPayload)).not.toContain("z-ai/glm")
    expect(JSON.stringify(routedPayload)).not.toContain("hidden-provider")
    expect(JSON.stringify(routedPayload)).not.toContain("0.123")

    const compared = await send(service, comparisonRequest("turn-1"))
    expect(compared.status).toBe(200)
    expect(await compared.json()).toEqual({ choices: [{ message: { content: "A" } }] })
    expect(upstream).toHaveLength(2)
    expect(upstream[1]!.url).toBe("https://openrouter.ai/api/v1/chat/completions")
    expect(upstream[1]!.body).toEqual({
      model: utilityModels[0].id,
      messages: [{ role: "user", content: "compare" }],
      temperature: 0,
      reasoning: utilityModels[0].reasoning,
      provider: utilityModels[0].routing,
    })

    const resolved = await send(
      service,
      assignmentsRequest({ action: "resolve", kind: "battle", scopeID: "turn-1", decision: "select:a" }),
    )
    expect(resolved.status).toBe(200)
    expect(await resolved.json()).toEqual({
      decision: "select:a",
      assignments: [
        {
          assignmentID: "assignment-a",
          model: "GLM 5.2",
          metrics: [
            {
              generationID,
              usage: {
                promptTokens: 10,
                completionTokens: 5,
                reasoningTokens: 0,
                totalTokens: 15,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                cost: 0.123,
                attempts: 1,
                latencyMs: expect.any(Number),
              },
              finishReason: "stop",
            },
          ],
        },
        { assignmentID: "assignment-b", model: "Grok 4.6" },
      ],
    })
    const stored = await db
      .collection<{ _id: string; createdAt: Date; decision?: string; revealedAt?: Date }>("arenaAssignmentSets")
      .findOne({ scopeID: "turn-1" })
    expect(stored).toMatchObject({ createdAt: fixedNow, decision: "select:a", revealedAt: fixedNow })

    const afterResolution = await send(service, contestantRequest({ assignmentID: "assignment-a", scopeID: "turn-1" }))
    expect(afterResolution.status).toBe(403)
    expect(await afterResolution.json()).toEqual({ error: { message: "Arena assignment is invalid" } })
    const comparedAfterResolution = await send(service, comparisonRequest("turn-1"))
    expect(comparedAfterResolution.status).toBe(403)
    expect(await comparedAfterResolution.json()).toEqual({ error: "Arena comparison scope is invalid" })
    expect(upstream).toHaveLength(2)
  })

  test("captures a battle call with its media in MongoDB", async () => {
    const { service, upstream } = createService({ captureGenerations: true })
    await send(service, assignmentsRequest({ action: "create", kind: "battle", scopeID: "turn-1" }))
    const image = `data:image/png;base64,${Buffer.from([0, 1, 2, 250, 251, 252]).toString("base64")}`
    const request = new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: "Bearer user-1",
        "Content-Type": "application/json",
        "X-Arena-Assignment-ID": "assignment-a",
        "X-Arena-Scope-ID": "turn-1",
        "X-Arena-Generation-ID": generationID,
      },
      body: JSON.stringify({
        model: "contestant",
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: image } }] }],
        stream: false,
      }),
    })
    expect((await send(service, request)).status).toBe(200)

    const loaded = await loadGenerationCapture(db, "user-1", generationID)
    expect(loaded?.verified).toBe(true)
    expect(loaded!.body).toEqual(upstream[0]!.body)
    expect(loaded!.capture.response).toMatchObject({ state: "complete", status: 200 })
    expect(loaded!.capture.response?.body).toContain("hidden-provider")
    const media = await db.collection("arenaGenerationParts").findOne({ userId: "user-1", kind: "media" })
    expect(media).not.toBeNull()
  })

  test("captures single-agent turns linked to their ratings", async () => {
    const { service, upstream } = createService({ captureGenerations: true })
    const sessionID = "ses_single"
    const scope = (message: string) => `single-agent|${sessionID.length}:${sessionID}|${message.length}:${message}`
    const frontier = scope("msg_frontier")
    const medium = scope("msg_medium")
    await send(
      service,
      assignmentsRequest({ action: "create", kind: "single", scopeID: frontier, modelSize: "frontier" }),
    )
    await send(service, assignmentsRequest({ action: "create", kind: "single", scopeID: medium, modelSize: "medium" }))
    expect((await send(service, contestantRequest({ assignmentID: "assignment-a", scopeID: frontier }))).status).toBe(
      200,
    )
    const mediumGenerationID = "gen_00000000000000000000000000000002"
    const mediumRequest = new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: "Bearer user-1",
        "Content-Type": "application/json",
        "X-Arena-Assignment-ID": "assignment-b",
        "X-Arena-Scope-ID": medium,
        "X-Arena-Generation-ID": mediumGenerationID,
      },
      body: JSON.stringify({ model: "medium", messages: [{ role: "user", content: "hello" }], stream: false }),
    })
    expect((await send(service, mediumRequest)).status).toBe(200)

    const loadedFrontier = await loadGenerationCapture(db, "user-1", generationID)
    expect(loadedFrontier?.verified).toBe(true)
    expect(loadedFrontier!.body).toEqual(upstream[0]!.body)
    expect(loadedFrontier!.capture.scopeID).toBe(frontier)
    expect(loadedFrontier!.capture.response).toMatchObject({ state: "complete", status: 200 })
    const loadedMedium = await loadGenerationCapture(db, "user-1", mediumGenerationID)
    expect(loadedMedium?.verified).toBe(true)
    expect(loadedMedium!.capture.scopeID).toBe(medium)
    expect(loadedMedium!.capture.response).toMatchObject({ state: "complete", status: 200 })
  })

  test("a battle call that names an upload keeps its own copy, apart from the expiring upload", async () => {
    const media = memoryMediaStore(() => fixedNow)
    const { service, upstream } = createService({ captureGenerations: true, mediaStore: media.store })
    await send(service, assignmentsRequest({ action: "create", kind: "battle", scopeID: "turn-1" }))
    const routing = {
      Authorization: "Bearer user-1",
      "X-Arena-Assignment-ID": "assignment-a",
      "X-Arena-Scope-ID": "turn-1",
    }
    const bytes = Buffer.from([9, 8, 7, 6, 5, 4])
    const uploaded = await send(
      service,
      new Request(`https://control.test/api/openrouter${MEDIA_PATH}`, {
        method: "POST",
        headers: { ...routing, "Content-Type": "application/octet-stream", [MEDIA_TYPE_HEADER]: "image/png" },
        body: bytes,
      }),
    )
    const { sha256 } = (await uploaded.json()) as { sha256: string }
    const request = new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
      method: "POST",
      headers: { ...routing, "Content-Type": "application/json", "X-Arena-Generation-ID": generationID },
      body: JSON.stringify({
        model: "contestant",
        messages: [
          { role: "user", content: [{ type: "image_url", image_url: { url: mediaReference(sha256, "image/png") } }] },
        ],
        stream: false,
      }),
    })
    expect((await send(service, request)).status).toBe(200)
    expect(JSON.stringify(upstream[0]!.body)).toContain(bytes.toString("base64"))

    const loaded = await loadGenerationCapture(db, "user-1", generationID)
    expect(loaded?.verified).toBe(true)
    expect(
      await db.collection("arenaGenerationParts").findOne({ userId: "user-1", kind: "media", sha256 }),
    ).not.toBeNull()
    // The upload itself is in the store, which deletes it; Mongo holds only the capture's copy.
    expect(media.files.get(`arena-media/user-1/${sha256}`)?.expiresAt).toEqual(
      new Date(fixedNow.getTime() + 3 * 24 * 60 * 60 * 1000),
    )
  })

  const labelledPool = [
    {
      ...testPool[0],
      routing: { ...testPool[0].routing, only: ["novita/fp8"], quantizations: ["fp8", "unknown"] },
      endpointPolicy: { firstParty: ["z-ai"], trustedHosts: [], approved: ["novita/fp8"] },
    },
    testPool[1],
    testPool[2],
  ] as const satisfies ModelPool

  async function callAssignmentA(service: ArenaService) {
    await send(service, assignmentsRequest({ action: "create", kind: "battle", scopeID: "turn-1" }))
    const request = new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: "Bearer user-1",
        "Content-Type": "application/json",
        "X-Arena-Assignment-ID": "assignment-a",
        "X-Arena-Scope-ID": "turn-1",
        "X-Arena-Generation-ID": generationID,
      },
      body: JSON.stringify({ model: "contestant", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    expect((await send(service, request)).status).toBe(200)
    return db.collection("arenaAssignmentGenerationMetrics").findOne({ assignmentID: "assignment-a" })
  }

  const servedByNovita = async (_input: string | URL | Request, init?: RequestInit) =>
    Response.json({
      id: "provider-generation",
      provider: "Novita",
      model: JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)).model,
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.1 },
      choices: [{ message: { content: "done" }, finish_reason: "stop" }],
    })

  test("stores the catalog label on the request row and keeps it out of the reveal", async () => {
    const capturedAt = new Date("2026-11-05T10:00:00.000Z")
    const catalog = db.collection<EndpointCatalog>("arenaEndpointCatalog")
    await catalog.insertOne({
      _id: "older",
      slug: testPool[0].slug,
      capturedAt: new Date("2026-11-01T10:00:00.000Z"),
      endpoints: [{ tag: "novita/fp8", providerName: "Novita", quantization: "bf16" }],
    })
    await catalog.insertOne({
      _id: "latest",
      slug: testPool[0].slug,
      capturedAt,
      endpoints: [{ tag: "novita/fp8", providerName: "Novita", quantization: "fp8" }],
    })
    const { service } = createService({ pool: labelledPool, recordEndpointLabels: true, fetch: servedByNovita })

    const row = await callAssignmentA(service)

    expect(row).toMatchObject({
      provider: "Novita",
      quantization: "fp8",
      admittedBy: "label",
      catalogAt: capturedAt,
      startedAt: expect.any(Date),
    })
    const resolved = await send(
      service,
      assignmentsRequest({ action: "resolve", kind: "battle", scopeID: "turn-1", decision: "select:a" }),
    )
    const reveal = JSON.stringify(await resolved.json())
    for (const hidden of ["quantization", "admittedBy", "catalogAt", "Novita"]) expect(reveal).not.toContain(hidden)
  })

  test("keeps the metrics of a call when the catalog cannot be read", async () => {
    const realCollection = db.collection.bind(db)
    const failing = Object.create(db) as MongoDb
    failing.collection = ((name: string) => {
      if (name === "arenaEndpointCatalog") throw new Error("catalog offline")
      return realCollection(name)
    }) as MongoDb["collection"]
    const { service } = createService({
      pool: labelledPool,
      recordEndpointLabels: true,
      fetch: servedByNovita,
      db: async () => failing,
    })

    expect(await callAssignmentA(service)).toMatchObject({
      provider: "Novita",
      usage: { promptTokens: 10 },
      quantization: "unresolved",
      admittedBy: "unresolved",
    })
  })

  test("leaves the label off the request row unless the deployment turns it on", async () => {
    const { service } = createService({ pool: labelledPool, fetch: servedByNovita })
    const row = await callAssignmentA(service)
    expect(row).toMatchObject({ provider: "Novita", startedAt: expect.any(Date) })
    expect(row).not.toHaveProperty("quantization")
    expect(row).not.toHaveProperty("admittedBy")
  })

  test("closes the capture of a call whose answer cannot be read", async () => {
    const answers = [
      () => new Response("{not json", { headers: { "content-type": "application/json" } }),
      () => Promise.reject(new Error("socket hang up")),
    ]
    const { service } = createService({
      captureGenerations: true,
      fetch: async () => answers.shift()!(),
    })
    await send(service, assignmentsRequest({ action: "create", kind: "battle", scopeID: "turn-1" }))

    expect((await send(service, contestantRequest({ assignmentID: "assignment-a", scopeID: "turn-1" }))).status).toBe(
      502,
    )
    const malformed = await loadGenerationCapture(db, "user-1", generationID)
    expect(malformed!.capture.response).toMatchObject({ state: "failed", status: 200, body: "{not json" })

    await db.collection("arenaGenerationCaptures").deleteMany({})
    expect((await send(service, contestantRequest({ assignmentID: "assignment-b", scopeID: "turn-1" }))).status).toBe(
      502,
    )
    const rejected = await loadGenerationCapture(db, "user-1", generationID)
    expect(rejected!.capture.response).toMatchObject({ state: "failed", body: "" })
    expect(rejected!.capture.response?.status).toBeUndefined()
  })

  test("stores a cancelled stream's capture before the cancel settles", async () => {
    const { service } = createService({
      captureGenerations: true,
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    })
    await send(service, assignmentsRequest({ action: "create", kind: "battle", scopeID: "turn-1" }))
    const response = await send(service, contestantRequest({ assignmentID: "assignment-a", scopeID: "turn-1" }))
    const reader = response.body!.getReader()
    await reader.read()
    await reader.cancel()

    const loaded = await loadGenerationCapture(db, "user-1", generationID)
    expect(loaded!.capture.response).toMatchObject({ state: "cancelled", status: 200 })
    expect(loaded!.capture.response?.body).toContain('"hi"')
  })

  test("does not let another caller use an assignment", async () => {
    const { service, upstream } = createService()
    const created = await send(service, assignmentsRequest({ action: "create", kind: "battle", scopeID: "turn-1" }))
    expect(created.status).toBe(200)

    const stolen = await send(service, contestantRequest({ assignmentID: "assignment-a", scopeID: "turn-1" }, "user-2"))
    expect(stolen.status).toBe(403)
    expect(await stolen.json()).toEqual({ error: { message: "Arena assignment is invalid" } })
    const compared = await send(service, comparisonRequest("turn-1", "user-2"))
    expect(compared.status).toBe(403)
    expect(upstream).toHaveLength(0)

    const owned = await send(service, contestantRequest({ assignmentID: "assignment-a", scopeID: "turn-1" }))
    expect(owned.status).toBe(200)
    expect(upstream).toHaveLength(1)
  })

  describe("caller resolution", () => {
    const routes = [
      {
        name: "assignments",
        request: () => assignmentsRequest({ action: "create", kind: "battle", scopeID: "turn-1" }, undefined),
        error: (message: string) => ({ error: message }),
      },
      {
        name: "comparison",
        request: () => comparisonRequest("turn-1", undefined),
        error: (message: string) => ({ error: message }),
      },
      {
        name: "openrouter",
        request: () => contestantRequest({ assignmentID: "assignment-a", scopeID: "turn-1" }, undefined),
        error: (message: string) => ({ error: { message } }),
      },
    ] as const

    function isolatedService(resolveCaller: ArenaServiceOptions["resolveCaller"]) {
      let dbCalls = 0
      const created = createService({
        resolveCaller,
        db: async () => {
          dbCalls += 1
          return db
        },
      })
      return { ...created, dbCalls: () => dbCalls }
    }

    for (const route of routes) {
      test(`${route.name} answers 401 when there is no caller`, async () => {
        const { service, upstream, validated, dbCalls } = isolatedService(async () => undefined)
        const response = await send(service, route.request())
        expect(response.status).toBe(401)
        expect(await response.json()).toEqual(route.error("Unauthorized"))
        expect(dbCalls()).toBe(0)
        expect(validated).toEqual([])
        expect(upstream).toHaveLength(0)
      })

      test(`${route.name} answers with a Response the deployment throws`, async () => {
        const { service, upstream, validated, dbCalls } = isolatedService(async () => {
          throw Response.json({ error: "Too many requests" }, { status: 429, headers: { "retry-after": "60" } })
        })
        const response = await send(service, route.request())
        expect(response.status).toBe(429)
        expect(response.headers.get("retry-after")).toBe("60")
        expect(await response.json()).toEqual({ error: "Too many requests" })
        expect(dbCalls()).toBe(0)
        expect(validated).toEqual([])
        expect(upstream).toHaveLength(0)
      })

      test(`${route.name} answers 503 when caller resolution fails`, async () => {
        const { service, upstream, validated, dbCalls } = isolatedService(async () => {
          throw new Error("accounts database is down")
        })
        const response = await send(service, route.request())
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual(route.error("Arena accounts are unavailable"))
        expect(dbCalls()).toBe(0)
        expect(validated).toEqual([])
        expect(upstream).toHaveLength(0)
      })
    }
  })
})
