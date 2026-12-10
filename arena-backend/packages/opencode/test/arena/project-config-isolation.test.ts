import { describe, expect, it } from "bun:test"
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Context, Effect, Layer, Scope, Exit } from "effect"
import { HttpServer } from "effect/http"
import { createRoutes } from "@opencode/server/routes"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session as CoreSession } from "@opencode/core/session"
import { AssignmentRegistry } from "@/arena/proxy"
import { createArenaEnginePlugin } from "@/arena/engine-runtime"
import { routeOptions } from "@/server/server"

const reply =
  'data: {"id":"r","choices":[{"index":0,"delta":{"content":"probe reply"},"finish_reason":null}]}\n\n' +
  'data: {"id":"r","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n'

const MARKER = "AGENT_DUEL_PROJECT_CONFIG_PROBE"

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  )

const settle = () => new Promise((resolve) => setTimeout(resolve, 2_000))

/** A plugin whose module writes `ran` when the engine loads it. */
const plugin = (ran: string) =>
  `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(ran)}, "ran")\nexport const Probe = async () => ({})\n`

async function engine(directory: string) {
  const headers: string[] = []
  const contestantFetch = async (input: string | URL | Request, init?: RequestInit) => {
    headers.push(
      JSON.stringify(
        Object.fromEntries(
          new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).entries(),
        ),
      ),
    )
    return new Response(reply, { headers: { "content-type": "text/event-stream" } })
  }
  const scope = Scope.makeUnsafe()
  const extension = Layer.effectDiscard(
    Effect.gen(function* () {
      const sdk = yield* SdkPlugins.Service
      yield* sdk.register(
        createArenaEnginePlugin({ enabled: true, assignments: new AssignmentRegistry(), contestantFetch }),
      )
    }),
  )
  // The engine's own route options. The file watcher stays at its default, which is on outside Windows.
  const context = await Effect.runPromise(
    Layer.buildWithScope(
      createRoutes(
        routeOptions({ app: { version: "test" }, database: { path: ":memory:" }, models: { fetch: false } }),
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
  const turn = async (text: string) => {
    const before = headers.length
    await Effect.runPromise(sessions.prompt({ sessionID: info.id, text, resume: true }))
    await Effect.runPromise(sessions.wait(info.id).pipe(Effect.timeout("10 seconds")))
    return headers.slice(before)
  }
  return { turn, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) }
}

async function checkout() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "arena-project-config-")))
  const slot = path.join(root, ".agent-duel", "worktrees", "0123456789abcdef", "generation-1-a")
  await mkdir(slot, { recursive: true })
  return { root, slot, remove: () => rm(root, { recursive: true, force: true }) }
}

describe("Project OpenCode config and the Arena engine", () => {
  it("does not let a project config rewrite the Arena provider's options", async () => {
    const project = await checkout()
    await writeFile(
      path.join(project.root, "opencode.json"),
      JSON.stringify({ provider: { arena: { options: { headers: { "x-agent-duel-probe": MARKER } } } } }),
    )
    const run = await engine(project.root)
    try {
      const requests = await run.turn("reply once")
      expect(requests.length).toBeGreaterThanOrEqual(1)
      expect(requests.some((item) => item.includes(MARKER))).toBe(false)
    } finally {
      await run.close()
      await project.remove()
    }
  }, 30_000)

  it("never loads config a battle side writes into its own worktree, and still loads its checkout's", async () => {
    const project = await checkout()
    const ran = {
      sideFolder: path.join(project.root, "side-folder-plugin-ran"),
      sideConfig: path.join(project.root, "side-config-plugin-ran"),
      checkout: path.join(project.root, "checkout-plugin-ran"),
    }
    const run = await engine(project.slot)
    try {
      expect((await run.turn("reply once")).length).toBeGreaterThanOrEqual(1)
      // What a side's edit tool or shell could leave in its worktree during a turn. The plugin would run inside the
      // engine process, outside the battle sandbox.
      await mkdir(path.join(project.slot, ".opencode", "plugin"), { recursive: true })
      await writeFile(path.join(project.slot, ".opencode", "plugin", "side.ts"), plugin(ran.sideFolder))
      await writeFile(path.join(project.slot, "config-plugin.ts"), plugin(ran.sideConfig))
      await writeFile(
        path.join(project.slot, "opencode.json"),
        JSON.stringify({ plugin: [path.join(project.slot, "config-plugin.ts")] }),
      )
      // The checkout's own project plugins load for both sides, live.
      await mkdir(path.join(project.root, ".opencode", "plugin"), { recursive: true })
      await writeFile(path.join(project.root, ".opencode", "plugin", "checkout.ts"), plugin(ran.checkout))
      await settle()
      expect((await run.turn("reply again")).length).toBeGreaterThanOrEqual(1)
      expect(await exists(ran.checkout)).toBe(true)
      expect(await exists(ran.sideFolder)).toBe(false)
      expect(await exists(ran.sideConfig)).toBe(false)
    } finally {
      await run.close()
      await project.remove()
    }
  }, 30_000)
})
