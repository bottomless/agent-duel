import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { defaultPool, mediumModel } from "@agent-duel/arena-service/default-pool"
import { utilityModels } from "@agent-duel/arena-service/utility-model"
import { createBattleAssignments, invalidateBattleDecision, resolveAssignments } from "@/arena/assignment-client"
import { createArenaBackend } from "@/arena/backend"
import { hashArenaControlToken, setArenaCredentials } from "@/arena/credentials"
import { backend, closeStore, contestantFetch, registry, store } from "@/arena/runtime"
import { tmpdir } from "../fixture/fixture"

type NetworkRequest = {
  readonly url: string
  readonly authorization: string | null
  readonly body: Record<string, unknown> | undefined
}

const originalFetch = globalThis.fetch
const originalHome = process.env.PASEO_HOME

afterEach(async () => {
  mock.restore()
  await closeStore()
  setArenaCredentials(undefined)
  globalThis.fetch = originalFetch
  if (originalHome === undefined) delete process.env.PASEO_HOME
  else process.env.PASEO_HOME = originalHome
})

/** Stands in for the whole network. By default only OpenRouter answers. Set preview to simulate a hosted draw. */
function fakeNetwork(catalogAvailable = true, preview?: boolean) {
  const requests: NetworkRequest[] = []
  const execute = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const request = new Request(input, init)
    const text = await request.text()
    requests.push({
      url: request.url,
      authorization: request.headers.get("authorization"),
      body: text ? (JSON.parse(text) as Record<string, unknown>) : undefined,
    })
    if (preview !== undefined && requests.at(-1)?.body?.action === "create") {
      return Response.json(
        { assignments: [{ assignmentID: "a" }, { assignmentID: "b" }], decided: false },
        { headers: preview ? { "x-arena-prompt-preview": "1" } : {} },
      )
    }
    if (request.url === "https://openrouter.ai/api/v1/models/user") {
      if (!catalogAvailable) return new Response(null, { status: 503 })
      return Response.json({
        data: [...defaultPool, mediumModel].map((profile) => ({
          canonical_slug: profile.canonicalSlug,
          context_length: profile.contextWindow,
          architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
          supported_parameters: ["tools", "tool_choice", "reasoning", "reasoning_effort"],
          reasoning: { supported_efforts: ["high", "xhigh"] },
        })),
      })
    }
    if (request.url === "https://openrouter.ai/api/v1/chat/completions") {
      return Response.json({
        id: "provider-generation",
        model: "provider/model-version",
        provider: "hidden-provider",
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0, cost_details: { upstream_inference_cost: 0.456 } },
        choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
      })
    }
    throw new Error(`Unexpected network request: ${request.url}`)
  }
  globalThis.fetch = Object.assign(execute, { preconnect: originalFetch.preconnect.bind(originalFetch) })
  return requests
}

describe("Arena backend", () => {
  test("BYOK reopens a saved battle without the catalog but still validates a new draw", async () => {
    await using directory = await tmpdir()
    process.env.PASEO_HOME = directory.path
    const credentials = {
      mode: "byok" as const,
      openRouterApiKey: "sk-or-v1-user-key",
      controlTokenHash: hashArenaControlToken("local-control-token"),
    }
    fakeNetwork()
    setArenaCredentials(credentials)
    const saved = await createBattleAssignments("saved")
    await closeStore()

    // A fresh backend has no cached catalog validation.
    const requests = fakeNetwork(false)
    setArenaCredentials({ ...credentials })
    expect(await createBattleAssignments("saved")).toEqual(saved)
    expect((await resolveAssignments("battle", "saved", "select:b")).decision).toBe("select:b")
    expect(await createBattleAssignments("saved")).toEqual({ ...saved, decided: true })
    expect(requests).toHaveLength(0)
    expect(await createBattleAssignments("new").catch((cause: unknown) => cause)).toEqual(
      new Error("OpenRouter model catalog request failed with status 503"),
    )
    expect(requests).toHaveLength(1)
  })

  test("BYOK invalidates a delayed decision exactly once per epoch in SQLite", async () => {
    await using directory = await tmpdir()
    process.env.PASEO_HOME = directory.path
    fakeNetwork()
    setArenaCredentials({
      mode: "byok",
      openRouterApiKey: "sk-or-v1-user-key",
      controlTokenHash: hashArenaControlToken("local-control-token"),
    })
    const id = "turn-invalidate"
    const { a, b } = await createBattleAssignments(id)
    const pair = [a.assignmentID, b.assignmentID] as const
    expect(await invalidateBattleDecision(id, [a.assignmentID, "other"], 0).catch((cause: unknown) => cause)).toEqual(
      new Error("Arena assignment was not found"),
    )
    expect((await invalidateBattleDecision(id, pair, 0)).decisionEpoch).toBe(1)
    expect((await invalidateBattleDecision(id, pair, 0)).decisionEpoch).toBe(1)
    expect(await resolveAssignments("battle", id, "discard").catch((cause: unknown) => cause)).toEqual(
      new Error("Arena decision has expired"),
    )
    expect((await invalidateBattleDecision(id, pair, 1)).decisionEpoch).toBe(2)
    expect(await resolveAssignments("battle", id, "select:a", undefined, 1).catch((cause: unknown) => cause)).toEqual(
      new Error("Arena decision has expired"),
    )
    expect((await resolveAssignments("battle", id, "select:b", undefined, 2)).decision).toBe("select:b")
    expect((await invalidateBattleDecision(id, pair, 2)).decided).toBe(true)
    expect((await resolveAssignments("battle", id, "discard")).decision).toBe("select:b")
  })

  test("BYOK credentials answer assignments and contestant calls in process from the local SQLite store", async () => {
    await using directory = await tmpdir()
    process.env.PASEO_HOME = directory.path
    const network = fakeNetwork()
    const warn = spyOn(console, "warn")
    setArenaCredentials({
      mode: "byok",
      openRouterApiKey: "sk-or-v1-user-key",
      controlTokenHash: hashArenaControlToken("local-control-token"),
    })

    const { a, b, decided } = await createBattleAssignments("turn-byok")
    // BYOK answers from the local arena-service, so its draw says whether the set is decided and the
    // start never needs the replay probe.
    expect(decided).toBe(false)
    const local = await store()
    const sets = await local.db.collection("arenaAssignmentSets").find({}).toArray()
    expect(sets).toEqual([
      expect.objectContaining({
        userId: "local",
        scopeID: "turn-byok",
        kind: "battle",
        assignments: [
          expect.objectContaining({ assignmentID: a.assignmentID }),
          expect.objectContaining({ assignmentID: b.assignmentID }),
        ],
      }),
    ])

    registry.assign("byok-session-a", {
      runID: "byok-run-a",
      rootSessionID: "byok-session-a",
      scopeID: "turn-byok",
      assignmentID: a.assignmentID,
      telemetry: false,
    })
    const response = await contestantFetch("http://localhost/arena/openrouter/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Session-Id": "byok-session-a",
        "x-arena-request-id": "00000000-0000-4000-8000-000000000001",
      },
      body: JSON.stringify({ model: "contestant", messages: [{ role: "user", content: "fix it" }], stream: false }),
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain("done")
    expect(text).not.toContain("provider/model-version")
    expect(text).not.toContain("hidden-provider")

    const target = backend()
    if (!target) throw new Error("BYOK credentials did not produce an Arena backend")
    const comparison = await target.fetch(`${target.url}/api/arena/comparison`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scopeID: "turn-byok", messages: [{ role: "user", content: "compare" }], temperature: 0 }),
    })
    expect(comparison.status).toBe(200)

    const resolved = await resolveAssignments("battle", "turn-byok", "select:a")
    expect(resolved.decision).toBe("select:a")
    const names: readonly string[] = defaultPool.map((profile) => profile.displayName)
    expect(resolved.assignments.map((assignment) => names.includes(assignment.model))).toEqual([true, true])
    expect(resolved.assignments[0]?.metrics).toEqual([
      expect.objectContaining({
        usage: expect.objectContaining({
          promptTokens: 10,
          completionTokens: 5,
          cost: 0,
          upstreamInferenceCost: 0.456,
        }),
      }),
    ])

    const slugs: readonly string[] = defaultPool.map((profile) => profile.slug)
    expect(network.map((request) => request.url)).toEqual([
      "https://openrouter.ai/api/v1/models/user",
      "https://openrouter.ai/api/v1/chat/completions",
      "https://openrouter.ai/api/v1/chat/completions",
    ])
    expect(network.every((request) => request.authorization === "Bearer sk-or-v1-user-key")).toBe(true)
    expect(slugs).toContain(String(network[1]?.body?.model))
    expect(network[2]?.body).toMatchObject({ model: utilityModels[0].id })

    // A hosted build would have buffered this for upload and warned about it when the store closed.
    await local.saveEvent({
      _id: "byok-event-1",
      turnID: "turn-byok",
      sequence: 1,
      receivedAt: new Date("2026-10-05T00:00:00Z"),
      type: "message.part.updated",
      payload: { text: "stays local" },
      redactionVersion: "arena-privacy-v1",
      normalizationVersion: "arena-events-v1",
      coalesced: false,
      gap: false,
    })
    await closeStore()
    expect(warn.mock.calls.filter(([message]) => String(message).startsWith("[arena-research]"))).toEqual([])
    expect(network).toHaveLength(3)
  })

  test("only a supporting hosted draw triggers a bounded prompt preview", async () => {
    const network = fakeNetwork(true, true)
    setArenaCredentials({
      mode: "hosted",
      researchPartition: "test-research-partition",
      researchAccountID: "test-account",
      token: "test-session",
      controlPlaneUrl: "https://control.test",
      controlTokenHash: hashArenaControlToken("local-control-token"),
    })
    const prefix = "x".repeat(16_384)
    const draw = { action: "create", kind: "battle", scopeID: "turn-hosted" }
    // The preview request fails. The original assignment must still succeed.
    expect((await createBattleAssignments("turn-hosted", prefix + "omitted")).a.assignmentID).toBe("a")
    await createBattleAssignments("turn-hosted")
    expect(network.map((entry) => entry.body)).toEqual([
      draw,
      { action: "prepare_prompt", scopeID: "turn-hosted", promptPreview: prefix },
      draw,
    ])
    await createBattleAssignments("turn-hosted", prefix, prefix.length)
    expect(network.at(-1)?.body).toMatchObject({ action: "prepare_prompt", fullyPastedChars: prefix.length })
    await createBattleAssignments("turn-hosted", prefix, 500)
    expect(network.at(-1)?.body).not.toHaveProperty("fullyPastedChars")
    const legacy = fakeNetwork(true, false)
    await createBattleAssignments("turn-hosted", prefix)
    expect(legacy.map((entry) => entry.body)).toEqual([draw])
  })

  test("hosted credentials send the account capability to the control plane", async () => {
    const network = fakeNetwork()
    const hosted = createArenaBackend(
      {
        mode: "hosted",
        researchPartition: "test-research-partition",
        researchAccountID: "test-account",
        token: "test-session",
        controlPlaneUrl: "https://control.test",
        controlTokenHash: hashArenaControlToken("local-control-token"),
      },
      async () => {
        throw new Error("A hosted backend never opens the local database")
      },
    )
    await expect(
      hosted.fetch(`${hosted.url}/api/arena/assignments`, {
        method: "POST",
        headers: { Authorization: "Bearer caller-supplied", "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", kind: "battle", scopeID: "turn-hosted" }),
      }),
    ).rejects.toThrow("Unexpected network request: https://control.test/api/arena/assignments")
    expect(network).toEqual([
      {
        url: "https://control.test/api/arena/assignments",
        authorization: "Bearer test-session",
        body: { action: "create", kind: "battle", scopeID: "turn-hosted" },
      },
    ])
  })
})
