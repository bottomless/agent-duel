import { afterEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { HttpServer } from "effect/http"
import { createRoutes } from "@opencode/server/routes"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Session as CoreSession } from "@opencode/core/session"
import { AssignmentRegistry } from "@/arena/proxy"
import { createArenaEnginePlugin } from "@/arena/engine-runtime"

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

async function catalog() {
  Object.assign(process.env, keys)
  const directory = await mkdtemp(path.join(tmpdir(), "arena-provider-catalog-"))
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
          {
            app: { version: "test" },
            database: { path: ":memory:" },
            fs: { filewatcher: false },
            models: { fetch: false },
          },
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
        return {
          providers: (yield* providers.available()).map((provider) => String(provider.id)).sort(),
          models: (yield* models.available(["chat", "image", "video", "decision"])).map(
            (model) => `${model.providerID}/${model.id}`,
          ),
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
})
