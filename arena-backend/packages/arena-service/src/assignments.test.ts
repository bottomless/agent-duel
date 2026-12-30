import { NAMES_MEDIUM_HEADER } from "./assignment-decision"
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { recordAssignmentGenerationMetrics, reserveRoutingAssignment } from "./assignments"
import { connectMongoDb } from "./mongo"
import type { ModelPool } from "./pool"
import { createArenaService } from "./service"
import type { ResolveDetails, ResolveExtension } from "./context"

const uri = process.env.OPENCODE_ARENA_MONGODB_URI
const database = `agent_duel_assignments_test_${crypto.randomUUID().replaceAll("-", "")}`
let mongo: Awaited<ReturnType<typeof connectMongoDb>>

// The control plane's development profiles, so the expected model names stay meaningful.
const pool: ModelPool = [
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
]

beforeAll(async () => {
  if (!uri) throw new Error("OPENCODE_ARENA_MONGODB_URI must be set to run the assignment tests")
  mongo = await connectMongoDb({ uri, database })
})

beforeEach(async () => {
  await mongo.db.collection("arenaAssignmentSets").deleteMany({})
  await mongo.db.collection("arenaAssignmentGenerationMetrics").deleteMany({})
})

afterAll(async () => {
  if (!uri) return
  await mongo.client.db(database).dropDatabase()
  await mongo.client.close()
})

function request(body: unknown) {
  return new Request("https://control.test/api/arena/assignments", {
    method: "POST",
    headers: { Authorization: "Bearer session", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

function service(
  options: {
    readonly userId?: string
    readonly ids?: readonly string[]
    readonly random?: readonly number[]
    readonly extendResolve?: ResolveExtension
  } = {},
) {
  const ids = [...(options.ids ?? ["assignment-a", "assignment-b"])]
  const random = [...(options.random ?? [0, 0.999])]
  return createArenaService({
    resolveCaller: async () => ({ id: options.userId ?? "user-1" }),
    db: async () => mongo.db,
    pool,
    openRouterApiKey: "server-secret",
    uuid: () => ids.shift() ?? crypto.randomUUID(),
    random: () => random.shift() ?? 0,
    now: () => new Date("2000-01-01T00:00:00.000Z"),
    validateModels: async () => undefined,
    extendResolve: options.extendResolve,
  })
}

describe("Arena assignment control plane", () => {
  test("invalidation and an in-flight resolve race on the same assignment epoch", async () => {
    const start = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const api = service({
      extendResolve: async () => {
        start.resolve()
        await release.promise
        return { extra: "late" }
      },
    })
    const turn = { kind: "battle", scopeID: "late" }
    const cancel = { ...turn, action: "invalidate", decisionEpoch: 0, pair: ["assignment-a", "assignment-b"] }
    await api.assignments(request({ ...turn, action: "create" }))
    const late = api.assignments(request({ ...turn, action: "resolve", decision: "select:a", token: "voter" }))
    await start.promise
    try {
      const wrong = await api.assignments(request({ ...cancel, pair: ["other-a", "other-b"] }))
      expect(wrong.status).toBe(404)
      const answer = await api.assignments(request(cancel))
      expect(await answer.json()).toEqual({
        assignments: [{ assignmentID: "assignment-a" }, { assignmentID: "assignment-b" }],
        decided: false,
        decisionEpoch: 1,
      })
      expect(await (await api.assignments(request(cancel))).json()).toMatchObject({ decisionEpoch: 1 })
    } finally {
      release.resolve()
    }
    const refused = await late
    expect(refused.status).toBe(409)
    expect(await refused.json()).not.toHaveProperty("assignments")
    const accepted = await api.assignments(
      request({ ...turn, action: "resolve", decision: "select:b", decisionEpoch: 1 }),
    )
    expect(await accepted.json()).toMatchObject({ decision: "select:b" })
    const check = await api.assignments(request({ ...cancel, decisionEpoch: 1 }))
    expect(await check.json()).toMatchObject({ decided: true, decisionEpoch: 1 })
    const saved = await mongo.db.collection("arenaAssignmentSets").findOne({ scopeID: turn.scopeID })
    expect(saved).not.toHaveProperty("extra")
  })

  test("keeps the model mapping private until an immutable decision is committed", async () => {
    const create = await service().assignments(request({ action: "create", kind: "battle", scopeID: "turn-1" }))
    const publicPayload = (await create.json()) as Record<string, unknown>
    expect(publicPayload).toEqual({
      assignments: [{ assignmentID: "assignment-a" }, { assignmentID: "assignment-b" }],
      decided: false,
    })
    expect(JSON.stringify(publicPayload)).not.toContain("routingToken")
    expect(JSON.stringify(publicPayload)).not.toContain("GLM")
    expect(JSON.stringify(publicPayload)).not.toContain("Grok")

    const stored = await mongo.db
      .collection<{
        _id: string
        assignments: readonly { assignmentID: string; model: { displayName: string } }[]
        expiresAt?: Date
      }>("arenaAssignmentSets")
      .findOne({ scopeID: "turn-1" })
    expect(stored?.assignments.map((value: { model: { displayName: string } }) => value.model.displayName)).toEqual([
      "GLM 5.3 FlashX",
      "Grok 4.6",
    ])
    expect(stored?.assignments.every((value) => !("routingToken" in value))).toBe(true)
    expect(stored?.expiresAt).toBeUndefined()
    const listed = (await mongo.db.command({ listIndexes: "arenaAssignmentSets" })) as {
      cursor?: { firstBatch?: Array<{ key: Record<string, number>; expireAfterSeconds?: number }> }
    }
    const indexes = listed.cursor?.firstBatch ?? []
    expect(indexes.some((index) => index.key.expiresAt === 1 || index.expireAfterSeconds !== undefined)).toBe(false)

    const retry = await service().assignments(request({ action: "create", kind: "battle", scopeID: "turn-1" }))
    expect(await retry.json()).toEqual(publicPayload)

    const resolved = await service().assignments(
      request({ action: "resolve", kind: "battle", scopeID: "turn-1", decision: "select:a" }),
    )
    expect(await resolved.json()).toEqual({
      decision: "select:a",
      assignments: [
        { assignmentID: "assignment-a", model: "GLM 5.3 FlashX" },
        { assignmentID: "assignment-b", model: "Grok 4.6" },
      ],
    })

    // A store restored behind the control plane draws this scope again: the same pair comes back,
    // marked decided, so the engine moves to another turn instead of running a revealed pair.
    const redrawn = await service().assignments(request({ action: "create", kind: "battle", scopeID: "turn-1" }))
    expect(await redrawn.json()).toEqual({ ...publicPayload, decided: true })
  })

  test("rejects invalid decisions without revealing or resolving the assignment", async () => {
    await service().assignments(request({ action: "create", kind: "battle", scopeID: "turn-invalid" }))

    for (const decision of ["anything", "rate:up", "select:c", ""]) {
      const response = await service().assignments(
        request({ action: "resolve", kind: "battle", scopeID: "turn-invalid", decision }),
      )
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: "Arena assignment decision is invalid" })
    }

    const stored = await mongo.db
      .collection<{ _id: string; decision?: string }>("arenaAssignmentSets")
      .findOne({ scopeID: "turn-invalid" })
    expect(stored?.decision).toBeUndefined()
    expect(await reserveRoutingAssignment(mongo.db, "user-1", "turn-invalid", "assignment-a")).toBeDefined()
  })

  test("returns server-held generation metrics only with the committed resolution", async () => {
    await service().assignments(request({ action: "create", kind: "battle", scopeID: "turn-metrics" }))
    await recordAssignmentGenerationMetrics(mongo.db, {
      userId: "user-1",
      scopeID: "turn-metrics",
      assignmentID: "assignment-a",
      metrics: {
        generationID: "gen_00000000000000000000000000000001",
        usage: {
          promptTokens: 10,
          completionTokens: 5,
          reasoningTokens: 2,
          totalTokens: 15,
          cacheReadTokens: 3,
          cacheWriteTokens: 0,
          cost: 0.123,
          upstreamInferenceCost: 0.456,
          attempts: 1,
          latencyMs: 250,
        },
        finishReason: "tool_calls",
        provider: "hidden-provider",
      },
    })

    const retry = await service().assignments(request({ action: "create", kind: "battle", scopeID: "turn-metrics" }))
    expect(JSON.stringify(await retry.json())).not.toContain("promptTokens")

    const resolved = await service().assignments(
      request({ action: "resolve", kind: "battle", scopeID: "turn-metrics", decision: "select:a" }),
    )
    const revealed = await resolved.json()
    expect(JSON.stringify(revealed)).not.toContain("hidden-provider")
    expect(revealed).toMatchObject({
      decision: "select:a",
      assignments: [
        {
          assignmentID: "assignment-a",
          model: "GLM 5.3 FlashX",
          metrics: [
            {
              generationID: "gen_00000000000000000000000000000001",
              usage: { promptTokens: 10, completionTokens: 5, cost: 0.123, upstreamInferenceCost: 0.456 },
              finishReason: "tool_calls",
            },
          ],
        },
        { assignmentID: "assignment-b", model: "Grok 4.6" },
      ],
    })
  })

  test("reveals only calls that completed", async () => {
    await service().assignments(request({ action: "create", kind: "battle", scopeID: "turn-outcomes" }))
    await recordAssignmentGenerationMetrics(mongo.db, {
      userId: "user-1",
      scopeID: "turn-outcomes",
      assignmentID: "assignment-a",
      metrics: {
        generationID: "gen_00000000000000000000000000000001",
        outcome: "complete",
        usage: {
          promptTokens: 10,
          completionTokens: 5,
          reasoningTokens: 0,
          totalTokens: 15,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cost: 0.123,
          attempts: 1,
          latencyMs: 250,
        },
        finishReason: "tool_calls",
        provider: "hidden-provider",
      },
    })
    await recordAssignmentGenerationMetrics(mongo.db, {
      userId: "user-1",
      scopeID: "turn-outcomes",
      assignmentID: "assignment-a",
      metrics: {
        generationID: "gen_00000000000000000000000000000002",
        outcome: "cancelled",
        quietMs: 150_000,
        provider: "hidden-provider",
        upstreamGenerationID: "upstream-generation",
      },
    })
    // A row written before outcomes existed is complete.
    await recordAssignmentGenerationMetrics(mongo.db, {
      userId: "user-1",
      scopeID: "turn-outcomes",
      assignmentID: "assignment-b",
      metrics: { generationID: "gen_00000000000000000000000000000003", finishReason: "stop" },
    })

    const resolved = await service().assignments(
      request({ action: "resolve", kind: "battle", scopeID: "turn-outcomes", decision: "select:a" }),
    )
    const revealed = await resolved.json()
    expect(JSON.stringify(revealed)).not.toContain("hidden-provider")
    expect(JSON.stringify(revealed)).not.toContain("quietMs")
    expect(JSON.stringify(revealed)).not.toContain("upstream-generation")
    expect(revealed).toMatchObject({
      decision: "select:a",
      assignments: [
        {
          assignmentID: "assignment-a",
          model: "GLM 5.3 FlashX",
          metrics: [
            {
              generationID: "gen_00000000000000000000000000000001",
              usage: { promptTokens: 10, completionTokens: 5, cost: 0.123 },
              finishReason: "tool_calls",
            },
          ],
        },
        {
          assignmentID: "assignment-b",
          model: "Grok 4.6",
          metrics: [{ generationID: "gen_00000000000000000000000000000003", finishReason: "stop" }],
        },
      ],
    })
  })

  test("rejects the removed reveal action", async () => {
    const response = await service().assignments(
      request({ action: "reveal", kind: "battle", scopeID: "turn-removed", decision: "select:a" }),
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "Arena assignment action is invalid" })
  })

  test("returns the first committed decision when resolution is retried", async () => {
    await service().assignments(request({ action: "create", kind: "battle", scopeID: "turn-resolve" }))

    const first = await service().assignments(
      request({ action: "resolve", kind: "battle", scopeID: "turn-resolve", decision: "select:a" }),
    )
    expect(await first.json()).toEqual({
      decision: "select:a",
      assignments: [
        { assignmentID: "assignment-a", model: "GLM 5.3 FlashX" },
        { assignmentID: "assignment-b", model: "Grok 4.6" },
      ],
    })

    const retry = await service().assignments(
      request({ action: "resolve", kind: "battle", scopeID: "turn-resolve", decision: "select:b" }),
    )
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual({
      decision: "select:a",
      assignments: [
        { assignmentID: "assignment-a", model: "GLM 5.3 FlashX" },
        { assignmentID: "assignment-b", model: "Grok 4.6" },
      ],
    })
  })

  test("validates single-agent decisions separately", async () => {
    await service().assignments(request({ action: "create", kind: "single", scopeID: "rating-1" }))

    const invalid = await service().assignments(
      request({ action: "resolve", kind: "single", scopeID: "rating-1", decision: "select:a" }),
    )
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({ error: "Arena assignment decision is invalid" })

    const resolved = await service().assignments(
      request({ action: "resolve", kind: "single", scopeID: "rating-1", decision: "rate:down" }),
    )
    expect(await resolved.json()).toMatchObject({ decision: "rate:down" })
  })

  test("names and routes the fixed Medium model for a desktop that shows the answered name", async () => {
    const arena = service({ ids: ["medium-assignment", "frontier-assignment", "assignment-a", "assignment-b"] })
    const create = (input: Record<string, unknown>) => {
      const asked = request({ action: "create", ...input })
      asked.headers.set(NAMES_MEDIUM_HEADER, "1")
      return arena.assignments(asked)
    }
    const medium = { kind: "single", scopeID: "rating-named", modelSize: "medium" }
    const named = {
      assignments: [{ assignmentID: "medium-assignment", model: "DeepSeek V4.1 Flash 1214" }],
      decided: false,
    }
    expect(await (await create(medium)).json()).toEqual(named)
    // A retry reads the saved draw.
    expect(await (await create(medium)).json()).toEqual(named)
    const stored = await mongo.db
      .collection<{
        _id: string
        assignments: readonly { model: { slug: string; reasoningEffort: string } }[]
      }>("arenaAssignmentSets")
      .findOne({ scopeID: "rating-named" })
    expect(stored?.assignments[0]?.model).toMatchObject({
      slug: "deepseek/deepseek-v4.1-flash-1214",
      reasoningEffort: "high",
    })

    // The header never names a contestant.
    const frontier = await create({ kind: "single", scopeID: "rating-frontier", modelSize: "frontier" })
    expect(await frontier.json()).toEqual({
      assignments: [{ assignmentID: "frontier-assignment" }],
      decided: false,
    })
    const battle = await create({ kind: "battle", scopeID: "turn-named" })
    expect(await battle.json()).toEqual({
      assignments: [{ assignmentID: "assignment-a" }, { assignmentID: "assignment-b" }],
      decided: false,
    })
  })

  test("keeps Medium on the model an older desktop names itself", async () => {
    const response = await service({ ids: ["medium-assignment"] }).assignments(
      request({ action: "create", kind: "single", scopeID: "rating-medium", modelSize: "medium" }),
    )
    expect(await response.json()).toEqual({ assignments: [{ assignmentID: "medium-assignment" }], decided: false })
    const stored = await mongo.db
      .collection<{
        _id: string
        assignments: readonly { modelSize?: string; model: { displayName: string; slug: string } }[]
      }>("arenaAssignmentSets")
      .findOne({ scopeID: "rating-medium" })
    expect(stored?.assignments[0]).toMatchObject({
      modelSize: "medium",
      model: {
        displayName: "GPT Luna 5.6 Xhigh",
        slug: "openai/gpt-5.6-luna",
      },
    })
  })

  test("keeps a single-agent assignment without modelSize on the contestant route", async () => {
    // Desktop builds released before model sizes send no modelSize and route as `contestant`.
    const created = await service({ ids: ["legacy-assignment"] }).assignments(
      request({ action: "create", kind: "single", scopeID: "rating-legacy" }),
    )
    expect(await created.json()).toEqual({ assignments: [{ assignmentID: "legacy-assignment" }], decided: false })
    const stored = await mongo.db
      .collection<{
        _id: string
        assignments: readonly { modelSize?: string; model: { displayName: string } }[]
      }>("arenaAssignmentSets")
      .findOne({ scopeID: "rating-legacy" })
    expect(stored?.assignments[0]?.modelSize).toBe("frontier")
    expect(pool.some((profile) => profile.displayName === stored?.assignments[0]?.model.displayName)).toBe(true)

    let upstreamBody: Record<string, unknown> | undefined
    const proxied = await createArenaService({
      resolveCaller: async () => ({ id: "user-1" }),
      db: async () => mongo.db,
      pool,
      openRouterApiKey: "server-secret",
      validateModels: async () => undefined,
      fetch: async (_input, init) => {
        upstreamBody = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Record<string, unknown>
        return Response.json({ choices: [] })
      },
    }).openrouter(
      new Request("https://control.test/api/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: "Bearer session",
          "Content-Type": "application/json",
          "X-Arena-Assignment-ID": "legacy-assignment",
          "X-Arena-Scope-ID": "rating-legacy",
        },
        body: JSON.stringify({ model: "contestant", messages: [] }),
      }),
    )
    expect(proxied.status).toBe(200)
    expect(upstreamBody).toMatchObject({ reasoning: { effort: "high" } })
  })

  test("rejects client-directed assignment exclusions", async () => {
    const response = await service().assignments(
      request({
        action: "create",
        kind: "single",
        scopeID: "rating-exclusion-oracle",
        excludeAssignmentID: "assignment-a",
      }),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "Arena assignment request contains an unsupported field" })
    expect(await mongo.db.collection("arenaAssignmentSets").findOne({ scopeID: "rating-exclusion-oracle" })).toBeNull()
  })

  test("retains assignments and scopes routing to the signed-in account and battle", async () => {
    await service().assignments(request({ action: "create", kind: "battle", scopeID: "turn-2" }))

    expect((await reserveRoutingAssignment(mongo.db, "user-1", "turn-2", "assignment-a"))?.model.displayName).toBe(
      "GLM 5.3 FlashX",
    )
    expect(await reserveRoutingAssignment(mongo.db, "user-2", "turn-2", "assignment-a")).toBeUndefined()
    expect(await reserveRoutingAssignment(mongo.db, "user-1", "turn-other", "assignment-a")).toBeUndefined()

    const resolved = await service().assignments(
      request({ action: "resolve", kind: "battle", scopeID: "turn-2", decision: "select:a" }),
    )
    expect(resolved.status).toBe(200)
    expect(await resolved.json()).toEqual({
      decision: "select:a",
      assignments: [
        { assignmentID: "assignment-a", model: "GLM 5.3 FlashX" },
        { assignmentID: "assignment-b", model: "Grok 4.6" },
      ],
    })
    expect(await reserveRoutingAssignment(mongo.db, "user-1", "turn-2", "assignment-a")).toBeUndefined()
  })

  test("finds single and battle assignments by assignment id until their set is resolved", async () => {
    const battle = await service({ ids: ["battle-a", "battle-b"] }).assignments(
      request({ action: "create", kind: "battle", scopeID: "turn-kinds" }),
    )
    expect(battle.status).toBe(200)
    const single = await service({ ids: ["single-a"], random: [0.5] }).assignments(
      request({ action: "create", kind: "single", scopeID: "turn-kinds", modelSize: "frontier" }),
    )
    expect(single.status).toBe(200)

    expect((await reserveRoutingAssignment(mongo.db, "user-1", "turn-kinds", "battle-a"))?.model.displayName).toBe(
      "GLM 5.3 FlashX",
    )
    expect((await reserveRoutingAssignment(mongo.db, "user-1", "turn-kinds", "battle-b"))?.model.displayName).toBe(
      "Grok 4.6",
    )
    expect((await reserveRoutingAssignment(mongo.db, "user-1", "turn-kinds", "single-a"))?.model.displayName).toBe(
      "Qwen 3.8 Max",
    )
    expect(await reserveRoutingAssignment(mongo.db, "user-1", "turn-kinds", "missing")).toBeUndefined()

    const resolvedSingle = await service().assignments(
      request({ action: "resolve", kind: "single", scopeID: "turn-kinds", decision: "rate:up" }),
    )
    expect(resolvedSingle.status).toBe(200)
    expect(await reserveRoutingAssignment(mongo.db, "user-1", "turn-kinds", "single-a")).toBeUndefined()
    expect(await reserveRoutingAssignment(mongo.db, "user-1", "turn-kinds", "battle-a")).toBeDefined()

    const resolvedBattle = await service().assignments(
      request({ action: "resolve", kind: "battle", scopeID: "turn-kinds", decision: "select:b" }),
    )
    expect(resolvedBattle.status).toBe(200)
    expect(await reserveRoutingAssignment(mongo.db, "user-1", "turn-kinds", "battle-a")).toBeUndefined()
    expect(await reserveRoutingAssignment(mongo.db, "user-1", "turn-kinds", "battle-b")).toBeUndefined()
  })

  test("does not limit inference calls while an assignment remains unresolved", async () => {
    await service().assignments(request({ action: "create", kind: "battle", scopeID: "turn-unlimited" }))

    for (let requestIndex = 0; requestIndex < 513; requestIndex += 1) {
      expect(await reserveRoutingAssignment(mongo.db, "user-1", "turn-unlimited", "assignment-a")).toBeDefined()
    }
    const stored = await mongo.db
      .collection<{ _id: string; assignments: readonly Record<string, unknown>[] }>("arenaAssignmentSets")
      .findOne({ scopeID: "turn-unlimited" })
    expect(stored?.assignments.every((value) => !("requestCount" in value))).toBe(true)
    expect(await mongo.db.collection("arenaInferenceBudgets").find({}).toArray()).toHaveLength(0)
  })

  test("does not limit assignment scope length", async () => {
    const scopeID = `turn-${"x".repeat(4_096)}`
    const response = await service().assignments(request({ action: "create", kind: "battle", scopeID }))

    expect(response.status).toBe(200)
    expect(await mongo.db.collection("arenaAssignmentSets").findOne({ scopeID })).toBeDefined()
  })

  test("stores a deployment's fields with the first decision and returns none of them", async () => {
    const received: ResolveDetails[] = []
    const extending = service({
      extendResolve: async (details) => {
        received.push(details)
        return { extra: received.length }
      },
    })
    await extending.assignments(request({ action: "create", kind: "battle", scopeID: "turn-extended" }))

    const first = await extending.assignments(
      request({ action: "resolve", kind: "battle", scopeID: "turn-extended", decision: "select:a", token: "t-1" }),
    )
    expect(Object.keys((await first.json()) as Record<string, unknown>).sort()).toEqual(["assignments", "decision"])
    await extending.assignments(
      request({ action: "resolve", kind: "battle", scopeID: "turn-extended", decision: "select:a", token: null }),
    )

    expect(received).toEqual([
      { callerID: "user-1", kind: "battle", scopeID: "turn-extended", decision: "select:a", token: "t-1" },
      { callerID: "user-1", kind: "battle", scopeID: "turn-extended", decision: "select:a", token: null },
    ])
    const stored = await mongo.db.collection("arenaAssignmentSets").findOne({ scopeID: "turn-extended" })
    expect(stored).toMatchObject({ decision: "select:a", extra: 1 })
  })

  test("runs no extension for a decision without a token field", async () => {
    const received: ResolveDetails[] = []
    const extending = service({
      extendResolve: async (details) => {
        received.push(details)
        return {}
      },
    })
    await extending.assignments(request({ action: "create", kind: "battle", scopeID: "turn-no-token" }))

    const discard = await extending.assignments(
      request({ action: "resolve", kind: "battle", scopeID: "turn-no-token", decision: "discard" }),
    )
    expect(await discard.json()).toMatchObject({ decision: "discard" })
    expect(received).toEqual([])
  })

  test("accepts a token where no extension is configured", async () => {
    await service().assignments(request({ action: "create", kind: "battle", scopeID: "turn-plain" }))

    const vote = await service().assignments(
      request({ action: "resolve", kind: "battle", scopeID: "turn-plain", decision: "tie", token: "t-1" }),
    )
    expect(await vote.json()).toMatchObject({ decision: "tie" })
  })
})
