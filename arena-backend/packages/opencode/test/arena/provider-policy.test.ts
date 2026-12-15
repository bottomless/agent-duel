import { describe, expect, it } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Context, Effect, Layer, Scope, Exit } from "effect"
import { HttpServer } from "effect/http"
import { createRoutes } from "@opencode/server/routes"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session as CoreSession } from "@opencode/core/session"
import { AssignmentRegistry } from "@/arena/proxy"
import { createArenaEnginePlugin } from "@/arena/engine-runtime"

const reply =
  'data: {"id":"r","choices":[{"index":0,"delta":{"content":"policy reply"},"finish_reason":null}]}\n\n' +
  'data: {"id":"r","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n'

async function run(config: Record<string, unknown>) {
  const directory = await mkdtemp(path.join(tmpdir(), "arena-provider-policy-"))
  await writeFile(path.join(directory, "opencode.json"), JSON.stringify(config))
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
    const sessions = Context.get(context, CoreSession.Service)
    const info = await Effect.runPromise(
      sessions.create({ location: { directory }, model: { providerID: "arena", id: "contestant", variant: "high" } }),
    )
    await Effect.runPromise(sessions.prompt({ sessionID: info.id, text: "reply once", resume: true }))
    await Effect.runPromise(sessions.wait(info.id).pipe(Effect.timeout("10 seconds")))
    const messages = await Effect.runPromise(sessions.messages({ sessionID: info.id, order: "asc" }))
    return { requests, transcript: JSON.stringify(messages) }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    await rm(directory, { recursive: true, force: true })
  }
}

describe("Arena provider and OpenCode provider policy", () => {
  it("keeps the Arena provider when a config allows only other providers", async () => {
    const result = await run({ enabled_providers: ["anthropic"] })
    expect(result.transcript).not.toContain("Model unavailable: arena/contestant")
    expect(result.requests).toBeGreaterThanOrEqual(1)
  }, 30_000)

  it("keeps the Arena provider when a config disables it by name", async () => {
    const result = await run({ disabled_providers: ["arena"] })
    expect(result.transcript).not.toContain("Model unavailable: arena/contestant")
    expect(result.requests).toBeGreaterThanOrEqual(1)
  }, 30_000)
})
