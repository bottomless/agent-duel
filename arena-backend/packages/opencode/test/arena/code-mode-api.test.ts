import { describe, expect, it } from "bun:test"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { HttpServer } from "effect/http"
import { CodeModeApi } from "@opencode/core/codemode/api"
import { createRoutes } from "@opencode/server/routes"
import { engineReplacements, routeOptions } from "@/server/server"

// Code Mode's `fetch("opencode://…")` reaches every session in the process, so one side could read or prompt the other.
describe("Code Mode's OpenCode API and the Arena engine", () => {
  async function api(replacements: typeof engineReplacements) {
    const scope = Scope.makeUnsafe()
    try {
      const routes = createRoutes(
        routeOptions({ app: { version: "test" }, database: { path: ":memory:" }, models: { fetch: false } }),
        () => [],
        replacements,
      ).pipe(Layer.provide(HttpServer.layerServices))
      const context = await Effect.runPromise(Layer.buildWithScope(routes, scope))
      const service = Context.get(context, CodeModeApi.Service)
      const listed = await Effect.runPromiseExit(service.fetch(new Request(`${CodeModeApi.origin}/api/session`)))
      return { available: CodeModeApi.isAvailable(service), status: Exit.isSuccess(listed) ? listed.value.status : undefined }
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  }

  it("lists sessions in stock OpenCode", async () => {
    expect(await api([])).toEqual({ available: true, status: 200 })
  })

  it("is unavailable in the engine", async () => {
    expect(await api(engineReplacements)).toEqual({ available: false, status: undefined })
  })
})
