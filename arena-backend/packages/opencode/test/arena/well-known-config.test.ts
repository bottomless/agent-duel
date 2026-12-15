import { afterAll, describe, expect, it } from "bun:test"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { HttpServer } from "effect/http"
import { KV } from "@opencode/core/kv"
import { WellKnown } from "@opencode/core/wellknown"
import { createRoutes } from "@opencode/server/routes"
import { engineReplacements, routeOptions } from "@/server/server"

// An organization source the user added with `opencode auth login <url>` stays registered in the engine's store. Its
// manifest carries the organization's config, which would reach every battle.
const manifest = { auth: { command: ["echo", "token"], env: "ORG_TOKEN" }, config: { enabled_providers: ["org"] } }

describe("Well-known organization config and the Arena engine", () => {
  const server = Bun.serve({ port: 0, fetch: () => Response.json(manifest) })
  const origin = `http://127.0.0.1:${server.port}`

  afterAll(() => server.stop())

  async function registered(replacements: typeof engineReplacements) {
    const scope = Scope.makeUnsafe()
    try {
      const routes = createRoutes(
        routeOptions({ app: { version: "test" }, database: { path: ":memory:" }, models: { fetch: false } }),
        () => [],
        replacements,
      ).pipe(Layer.provide(HttpServer.layerServices))
      const context = await Effect.runPromise(Layer.buildWithScope(routes, scope))
      await Effect.runPromise(Context.get(context, KV.Service).set("wellknown:sources", [origin]))
      return await Effect.runPromise(Context.get(context, WellKnown.Service).entries())
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  }

  it("loads a registered source in stock OpenCode", async () => {
    expect((await registered([])).map((entry) => entry.origin)).toEqual([origin])
  })

  it("loads no source in the engine", async () => {
    expect(await registered(engineReplacements)).toEqual([])
  })
})
