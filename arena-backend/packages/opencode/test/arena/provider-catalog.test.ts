import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { HttpServer } from "effect/http"
import { createRoutes } from "@opencode/server/routes"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Integration } from "@opencode/core/integration"
import { Provider } from "@opencode/core/provider"
import { Session as CoreSession } from "@opencode/core/session"
import { AssignmentRegistry } from "@/arena/proxy"
import { createArenaEnginePlugin } from "@/arena/engine-runtime"
import { routeOptions } from "@/server/server"

type ServerOptions = Parameters<typeof routeOptions>[0]

const reply =
  'data: {"id":"r","choices":[{"index":0,"delta":{"content":"catalog reply"},"finish_reason":null}]}\n\n' +
  'data: {"id":"r","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n'

// Keys a user's login shell commonly exports. The packaged app copies that environment into the daemon, and the
// engine inherits it; the daemon drops only `OPENROUTER_API_KEY`.
const keys = { ANTHROPIC_API_KEY: "test-anthropic-key", OPENAI_API_KEY: "test-openai-key" }
const saved = new Map(Object.keys(keys).map((name) => [name, process.env[name]]))

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

async function catalog(input: { models?: ServerOptions["models"]; config?: unknown } = {}) {
  Object.assign(process.env, keys)
  const directory = await mkdtemp(path.join(tmpdir(), "arena-provider-catalog-"))
  if (input.config) await writeFile(path.join(directory, "opencode.json"), JSON.stringify(input.config))
  let requests = 0
  const contestantFetch = async () => {
    requests++
    return new Response(reply, { headers: { "content-type": "text/event-stream" } })
  }
  const scope = Scope.makeUnsafe()
  try {
    const extension = Layer.effectDiscard(
      Effect.gen(function* () {
        const sdk = yield* SdkPlugins.Service
        yield* sdk.register(
          createArenaEnginePlugin({ enabled: true, assignments: new AssignmentRegistry(), contestantFetch }),
        )
      }),
    )
    const context = await Effect.runPromise(
      Layer.buildWithScope(
        createRoutes(
          routeOptions({
            app: { version: "test" },
            database: { path: ":memory:" },
            fs: { filewatcher: false },
            models: input.models,
          }),
          () => [],
          [],
          extension,
        ).pipe(Layer.provide(HttpServer.layerServices)),
        scope,
      ),
    )
    // A turn first, so the location's plugins have all registered before the catalog is read.
    const sessions = Context.get(context, CoreSession.Service)
    const info = await Effect.runPromise(
      sessions.create({ location: { directory }, model: { providerID: "arena", id: "contestant", variant: "high" } }),
    )
    await Effect.runPromise(sessions.prompt({ sessionID: info.id, text: "reply once", resume: true }))
    await Effect.runPromise(sessions.wait(info.id).pipe(Effect.timeout("10 seconds")))
    const locations = Context.get(context, LocationServiceMap.Service)
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const providers = yield* Provider.Service
        const models = yield* Model.Service
        const integrations = yield* Integration.Service
        const anthropic = yield* integrations.get(Integration.ID.make("anthropic"))
        const available = yield* providers.available()
        const listed = yield* models.available(["chat", "image", "video", "decision"])
        return {
          providers: available.map((provider) => String(provider.id)).sort(),
          models: listed.map((model) => `${model.providerID}/${model.id}`).sort(),
          anthropicKeys: anthropic?.connections.map((connection) => connection.type) ?? [],
          details: JSON.parse(JSON.stringify({ available, listed, chosen: yield* models.default() })),
        }
      }).pipe(Effect.provide(locations.get({ directory })), Effect.scoped),
    )
    return { ...read, requests }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    await rm(directory, { recursive: true, force: true })
  }
}

describe("the engine's provider catalog", () => {
  it("holds only Arena's provider when the user's environment has provider keys", async () => {
    const result = await catalog()
    expect(result.requests).toBeGreaterThanOrEqual(1)
    expect(result.providers).toEqual(["arena"])
    expect(result.models.every((model) => model.startsWith("arena/"))).toBe(true)
  }, 30_000)

  // `routeOptions` leaves the bundled models.dev list out to save its memory. An OpenCode sync that starts to need it
  // for a chat or battle shows up here.
  it("resolves the same models without the bundled models.dev list", async () => {
    const bundled = await catalog({ models: { snapshot: true } })
    const engine = await catalog()
    expect(engine.details).toEqual(bundled.details)
    expect(engine.details.chosen).toMatchObject({ providerID: "arena", id: "contestant" })
  }, 60_000)

  it("connects a project's own provider to the key its config names", async () => {
    const provider = { npm: "@ai-sdk/anthropic", models: { "claude-sonnet-5": {} } }
    const unnamed = await catalog({ config: { provider: { anthropic: provider } } })
    const named = await catalog({
      config: { provider: { anthropic: { ...provider, env: ["ANTHROPIC_API_KEY"] } } },
    })
    for (const result of [unnamed, named]) {
      expect(result.models).toContain("anthropic/claude-sonnet-5")
      expect(result.details.chosen).toMatchObject({ providerID: "arena", id: "contestant" })
    }
    expect(unnamed.anthropicKeys).toEqual([])
    expect(named.anthropicKeys).toEqual(["env"])
  }, 60_000)
})
