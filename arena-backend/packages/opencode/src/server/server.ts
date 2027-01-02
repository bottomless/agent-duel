import { timingSafeEqual } from "node:crypto"
import { Context, Effect, Exit, Layer, Result, Scope } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { OpenApi } from "effect/http-api"
import { Bus } from "@opencode/core/bus"
import { CodeModeApi } from "@opencode/core/codemode/api"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { Session as CoreSession } from "@opencode/core/session"
import { WellKnown } from "@opencode/core/wellknown"
import { Agent } from "@opencode/schema/agent"
import { Model as CoreModel } from "@opencode/schema/model"
import { ConfigFlag } from "@opencode/schema/config/flag"
import { Provider } from "@opencode/schema/provider"
import { createRoutes } from "@opencode/server/routes"
import type { ServerOptions } from "@opencode/server/options"
import { Api } from "@opencode/server/api"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Observability } from "@opencode/util/observability"
import { sanitizeV2, type HiddenError } from "@/arena/v2-privacy"
import { arenaCredentials, hashArenaControlToken } from "@/arena/credentials"
import { engineDatabaseFilename, fenceLegacyEnginesLayer } from "@/arena/database-upgrade"
import { routeLayer as arenaRouteLayer } from "@/arena/http-runtime"
import { ArenaRuntime } from "@/arena/runtime"
import { ArenaService, type NormalTurnStart } from "@/arena/service"
import { appendCommand, splitMessage } from "@/arena/session-runtime/message-attachments"
import { SLOT_PATH_PATTERN } from "@/arena/domain"
import { LOCAL_STATE_DIRNAME } from "@/worktree/layout"
import { MessageID, SessionID } from "@/session/schema"
import { version as opencodeVersion } from "../../package.json"
;(globalThis as typeof globalThis & { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false

export type Listener = {
  hostname: string
  port: number
  url: URL
  stop: (close?: boolean) => Promise<void>
}

type ServerApp = {
  fetch(request: Request): Response | Promise<Response>
  request(input: string | URL | Request, init?: RequestInit): Response | Promise<Response>
}

type ListenOptions = ServerOptions & {
  port: number
  hostname: string
  mdns?: boolean
  mdnsDomain?: string
}

type Runtime = {
  readonly scope: Scope.Closeable
  readonly handler: (request: Request) => Promise<Response>
}

let currentRuntime: Runtime | undefined
let defaultPending: Promise<Runtime> | undefined
export let url: URL | undefined

function expectedControlToken(request: Request) {
  const expected = arenaCredentials()?.controlTokenHash
  const supplied = request.headers.get("x-paseo-control-token")
  if (!expected || !supplied) return false
  const actual = Buffer.from(hashArenaControlToken(supplied), "hex")
  const digest = Buffer.from(expected, "hex")
  return actual.byteLength === digest.byteLength && timingSafeEqual(actual, digest)
}

function allowed(request: Request) {
  const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/"
  return request.method === "GET" && path === "/global/health" ? true : expectedControlToken(request)
}

function unauthorized() {
  return new Response(null, { status: 404 })
}

function databaseOptions(options: ServerOptions): ServerOptions {
  if (options.database) return options
  return { ...options, database: { path: engineDatabaseFilename() } }
}

const AGENT_STARTS = new Set(["/command", "/shell", "/compact", "/synthetic"])

async function protectedSessionMutation(
  request: Request,
  pathname: string,
  context: Context.Context<never>,
): Promise<"refuse" | "unchanged" | Response | undefined> {
  if (!ArenaRuntime.enabled() || request.method === "GET" || request.method === "HEAD") return undefined
  const match = /^\/api\/session\/([^/]+)/.exec(pathname)
  if (!match) return undefined
  // Waiting is a read-side synchronization primitive. It may block while a
  // battle is active, so keep it available for canonical-session observers.
  const suffix = pathname.slice(match[0].length)
  if (suffix === "/wait") return undefined
  const sessionID = decodeURIComponent(match[1])
  if (await ArenaRuntime.isUnresolvedContestantSession(sessionID)) return "refuse"
  // The daemon reapplies canonical launch variables after an SSE reconnect.
  // Keep this process-local sync available while Arena owns the conversation.
  if (request.method === "PUT" && suffix === "/environment") return undefined
  // These start the agent as a prompt does, so they wait for the chat's recovery as a prompt does
  // (`beginNormalTurn`). 400 is the refusal status every one of them declares.
  if (request.method === "POST" && AGENT_STARTS.has(suffix)) {
    try {
      const arena = Context.getUnsafe(context, ArenaService.Service)
      await Effect.runPromise(Effect.provideContext(arena.requireRecovered(sessionID as SessionID), context))
    } catch (cause) {
      return arenaRefusal(arenaRefusalMessage(cause), 400)
    }
  }
  if (!(await ArenaRuntime.isBattleActiveCanonicalSession(sessionID))) return undefined
  return (await unchangedSelection(request, sessionID, suffix, context)) ? "unchanged" : "refuse"
}

/**
 * Does this agent or model switch name the canonical session's current value?
 *
 * The daemon reapplies the chat's stored agent and model every time it resumes the canonical
 * session, so reopening a chat whose battle waits for its vote sends both. The boundary answers
 * such a request itself instead of forwarding it: upstream's agent route appends an
 * `agent-switched` row even when nothing changes, and the canonical session must stay untouched
 * until the winner is grafted. A switch to a different value is still refused.
 */
async function unchangedSelection(
  request: Request,
  sessionID: string,
  suffix: string,
  context: Context.Context<never>,
) {
  if (request.method !== "POST" || (suffix !== "/agent" && suffix !== "/model")) return false
  let body: unknown
  try {
    body = await request.clone().json()
  } catch {
    return false
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return false
  let current: { readonly agent?: string; readonly model?: CoreModel.Ref }
  try {
    const sessions = Context.getUnsafe(context, CoreSession.Service)
    current = await Effect.runPromise(Effect.provideContext(sessions.get(sessionID as CoreSession.ID), context))
  } catch {
    return false
  }
  if (suffix === "/agent") {
    const agent = (body as { readonly agent?: unknown }).agent
    return typeof agent === "string" && agent === current.agent
  }
  const model = (body as { readonly model?: unknown }).model
  if (!model || typeof model !== "object" || !current.model) return false
  const requested = model as { readonly providerID?: unknown; readonly id?: unknown; readonly variant?: unknown }
  // Upstream `Session.switchModel` compares the same way: a missing variant means "default".
  return (
    requested.providerID === current.model.providerID &&
    requested.id === current.model.id &&
    (requested.variant ?? "default") === (current.model.variant ?? "default")
  )
}

/**
 * An Arena refusal the daemon can show. The generated client reads an error body only for a
 * status the route declares, and reports any other status as a bare `UnexpectedStatus`. Every
 * session route declares 400, so the session guard uses it; the prompt route declares 409, so
 * prompt admission keeps it. The client turns `message` into the thrown error's text.
 */
function arenaRefusal(message: string, status: 400 | 409) {
  return new Response(JSON.stringify({ _tag: "ArenaRefusal", message }), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function copyHeaders(source: Response) {
  const headers = new Headers(source.headers)
  headers.delete("content-length")
  return headers
}

// History reads and every event subscriber carry the same error again. Log each one once.
const loggedHiddenErrors = new Set<string>()

/**
 * The client gets generic text for most engine errors. Write the original to stderr, which the
 * daemon keeps in its log, so a failed run can still be diagnosed.
 */
function logHiddenError(error: HiddenError) {
  const key = JSON.stringify(error)
  if (loggedHiddenErrors.has(key)) return
  if (loggedHiddenErrors.size >= 500) loggedHiddenErrors.clear()
  loggedHiddenErrors.add(key)
  console.error(`Arena hid an engine error from the client ${key}`)
}

async function sanitizeJson(response: Response) {
  try {
    const body = await response.json()
    return new Response(JSON.stringify(sanitizeV2(body, logHiddenError)), {
      status: response.status,
      statusText: response.statusText,
      headers: copyHeaders(response),
    })
  } catch {
    return response
  }
}

async function sanitizeCatalogJson(response: Response) {
  try {
    const body = await response.json()
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const output = { ...(body as Record<string, unknown>) }
      if (Array.isArray(output.data)) output.data = []
      else if (Array.isArray(output.models)) output.models = []
      else if (Array.isArray(output.providers)) output.providers = []
      return new Response(JSON.stringify(output), {
        status: response.status,
        statusText: response.statusText,
        headers: copyHeaders(response),
      })
    }
    return new Response(JSON.stringify({ data: [] }), {
      status: response.status,
      statusText: response.statusText,
      headers: copyHeaders(response),
    })
  } catch {
    return response
  }
}

function sanitizeSse(response: Response) {
  if (!response.body) return response
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let pending = ""
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true })
      let boundary = pending.indexOf("\n\n")
      while (boundary !== -1) {
        const frame = pending.slice(0, boundary + 2)
        pending = pending.slice(boundary + 2)
        controller.enqueue(encoder.encode(sanitizeSseFrame(frame)))
        boundary = pending.indexOf("\n\n")
      }
    },
    flush(controller) {
      pending += decoder.decode()
      if (pending) controller.enqueue(encoder.encode(sanitizeSseFrame(pending)))
    },
  })
  return new Response(response.body.pipeThrough(transform), {
    status: response.status,
    statusText: response.statusText,
    headers: copyHeaders(response),
  })
}

function sanitizeSseFrame(frame: string) {
  return frame
    .split(/(\r?\n)/)
    .map((line) => {
      if (!line.startsWith("data:")) return line
      const prefix = line.slice(0, 5)
      const text = line.slice(5).trimStart()
      try {
        return `${prefix} ${JSON.stringify(sanitizeV2(JSON.parse(text), logHiddenError))}`
      } catch {
        return line
      }
    })
    .join("")
}

type NativePromptAdmission = {
  readonly sessionID: SessionID
  readonly messageID: MessageID
}

type PreparedNativePrompt = {
  readonly request: Request
  readonly admission?: NativePromptAdmission
  readonly revert?: () => Promise<void>
}

function arenaRefusalMessage(cause: unknown) {
  const message = cause instanceof Error ? cause.message : ""
  // Arena's own coordination errors are safe and actionable. Upstream/provider errors are
  // intentionally collapsed so credentials, model identities, and transport details stay private.
  if (message.startsWith("Arena ")) return message
  return "Arena refused this turn"
}

/** The daemon sets this on a prompt whose text starts with a command (`opencode/v2/turns.ts`). */
const COMMAND_METADATA_KEY = "arenaCommand"

async function prepareNativePrompt(
  request: Request,
  context: Context.Context<never>,
): Promise<Request | Response | PreparedNativePrompt> {
  const requestURL = new URL(request.url)
  const match = /^\/api\/session\/([^/]+)\/prompt$/.exec(requestURL.pathname)
  if (request.method !== "POST" || !match || !ArenaRuntime.enabled()) return request
  let body: Record<string, unknown>
  try {
    const parsed: unknown = await request.clone().json()
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return request
    body = { ...(parsed as Record<string, unknown>) }
  } catch {
    return request
  }
  const sessionID = decodeURIComponent(match[1]) as CoreSession.ID
  const messageID = typeof body.id === "string" ? body.id : MessageID.ascending()
  body.id = messageID
  const metadata = body.metadata
  const details =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? { ...(metadata as Record<string, unknown>) }
      : undefined
  const clientMessageID = details?.paseoClientMessageId
  const namesCommand = details?.[COMMAND_METADATA_KEY] === true && typeof body.text === "string"
  if (details) delete details[COMMAND_METADATA_KEY]
  let persisted: Pick<CoreSession.Info, "model" | "agent"> | undefined
  try {
    const sessions = Context.getUnsafe(context, CoreSession.Service)
    persisted = await Effect.runPromise(Effect.provideContext(sessions.get(sessionID), context))
  } catch {
    // Let the official route return its normal not-found response without creating an Arena
    // reservation for an invalid session.
    return request
  }
  const requested = body.model
  const requestedModel =
    requested && typeof requested === "object" && !Array.isArray(requested)
      ? {
          providerID:
            typeof (requested as Record<string, unknown>).providerID === "string"
              ? (requested as Record<string, string>).providerID
              : undefined,
          modelID:
            typeof (requested as Record<string, unknown>).modelID === "string"
              ? (requested as Record<string, string>).modelID
              : typeof (requested as Record<string, unknown>).id === "string"
                ? (requested as Record<string, string>).id
                : undefined,
        }
      : undefined
  const model =
    requestedModel?.providerID && requestedModel.modelID
      ? requestedModel
      : persisted.model
        ? { providerID: persisted.model.providerID, modelID: persisted.model.id }
        : undefined
  // The native v2 prompt schema selects the session model, so this private
  // request hint must not be forwarded as an unknown payload field.
  delete body.model
  // Before the turn is reserved, so a command that cannot run leaves nothing behind. Its own message
  // says why: a missing argument, or no goal to resume.
  let command: Effect.Success<ReturnType<ArenaService.Interface["expandPrompt"]>>
  if (namesCommand) {
    const arena = Context.getUnsafe(context, ArenaService.Service)
    const words = splitMessage(body.text as string, details).words.trim()
    const expanded = await Effect.runPromise(
      Effect.provideContext(Effect.result(arena.expandPrompt(sessionID as SessionID, words)), context),
    )
    if (Result.isFailure(expanded)) return arenaRefusal(expanded.failure.message, 409)
    command = expanded.success
    if (command && !command.message) {
      // It changes the session's goal and sends the model nothing, which the daemon reads from the
      // missing message.
      const changed = await Effect.runPromise(Effect.provideContext(Effect.result(command.commit), context))
      return Result.isFailure(changed) ? arenaRefusal(changed.failure.message, 409) : Response.json({ data: null })
    }
    if (command?.message) {
      Object.assign(
        body,
        appendCommand(body.text as string, details, { name: command.name, text: command.message.text }),
      )
      body.metadata = { ...(body.metadata as Record<string, unknown>), ...command.message.metadata }
      if (command.message.files?.length) {
        body.files = [...(Array.isArray(body.files) ? body.files : []), ...command.message.files]
      }
    } else body.metadata = details
  }
  let started: NormalTurnStart | undefined
  // Puts the goal and the agent back for a prompt the session did not take.
  const revert = async () => {
    if (!command) return
    const sessions = Context.getUnsafe(context, CoreSession.Service)
    const agent = command.agent && persisted?.agent
    await Effect.runPromise(
      Effect.provideContext(
        Effect.all([command.revert, agent ? sessions.switchAgent({ sessionID, agent }) : Effect.void], {
          mode: "result",
          discard: true,
        }),
        context,
      ),
    )
  }
  try {
    const arena = Context.getUnsafe(context, ArenaService.Service)
    const sessions = Context.getUnsafe(context, CoreSession.Service)
    started = await Effect.runPromise(
      Effect.provideContext(
        arena.beginNormalTurn({
          sessionID,
          messageID: messageID as MessageID,
          ...(typeof clientMessageID === "string" ? { clientMessageID } : {}),
          ...(model?.providerID && model.modelID
            ? { model: { providerID: Provider.ID.make(model.providerID), modelID: CoreModel.ID.make(model.modelID) } }
            : {}),
        }),
        context,
      ),
    )
    if (started) {
      const turn = started
      await Effect.runPromise(
        Effect.provideContext(
          Effect.gen(function* () {
            yield* sessions.switchModel({
              sessionID,
              model: {
                id: CoreModel.ID.make(turn.model.modelID),
                providerID: turn.model.providerID,
                variant: CoreModel.VariantID.make(turn.variant),
              },
            })
            // Keep the workspace warning beside the user's prompt for the model, while the
            // native user row and its public timeline retain the exact submitted text.
            if (turn.note) yield* sessions.synthetic({ sessionID, text: turn.note, resume: false })
            if (command?.agent) yield* sessions.switchAgent({ sessionID, agent: Agent.ID.make(command.agent) })
            if (command) yield* command.commit
          }),
          context,
        ),
      )
    }
  } catch (cause) {
    if (started) {
      await revert().catch(() => undefined)
      try {
        const arena = Context.getUnsafe(context, ArenaService.Service)
        await Effect.runPromise(
          Effect.provideContext(
            arena.recordNormalTurn({ sessionID: sessionID as SessionID, messageID: messageID as MessageID }),
            context,
          ),
        )
      } catch {
        // The refusal remains generic; Arena's reconciliation logs the detailed cause.
      }
    }
    return arenaRefusal(arenaRefusalMessage(cause), 409)
  }
  return {
    request: new Request(request, { body: JSON.stringify(body) }),
    ...(started ? { admission: { sessionID: sessionID as SessionID, messageID: messageID as MessageID }, revert } : {}),
  }
}

/**
 * Stop on a session outside a battle also ends the background subagents its turn started and holds
 * the results of its background work (`stopNormalTurn`), before the route interrupts the session
 * itself. The guard has already refused an interrupt of a contestant or of a chat with an active
 * battle.
 */
async function stopNormalTurnWork(request: Request, requestPath: string, context: Context.Context<never>) {
  if (request.method !== "POST" || !ArenaRuntime.enabled()) return
  const match = /^\/api\/session\/([^/]+)\/interrupt$/.exec(requestPath)
  if (!match) return
  const arena = Context.getUnsafe(context, ArenaService.Service)
  await Effect.runPromise(
    Effect.provideContext(arena.stopNormalTurn(decodeURIComponent(match[1]) as SessionID), context),
  )
}

/** The proxy answers a session only with an assignment, which no prompt has brought this compaction. */
async function prepareCompaction(request: Request, requestPath: string, context: Context.Context<never>) {
  if (request.method !== "POST" || !ArenaRuntime.enabled()) return undefined
  const match = /^\/api\/session\/([^/]+)\/compact$/.exec(requestPath)
  if (!match) return undefined
  const arena = Context.getUnsafe(context, ArenaService.Service)
  const ready = await Effect.runPromise(
    Effect.provideContext(Effect.result(arena.beginCompaction(decodeURIComponent(match[1]) as SessionID)), context),
  )
  return Result.isFailure(ready) ? arenaRefusal(arenaRefusalMessage(ready.failure), 409) : undefined
}

/** A command or a compaction the user starts after Stop ends its hold, as a prompt does (`beginNormalTurn`). */
async function releaseStoppedWork(
  request: Request,
  requestPath: string,
  response: Response,
  context: Context.Context<never>,
) {
  if (request.method !== "POST" || !response.ok || !ArenaRuntime.enabled()) return
  const match = /^\/api\/session\/([^/]+)\/(?:command|compact)$/.exec(requestPath)
  if (!match) return
  const arena = Context.getUnsafe(context, ArenaService.Service)
  await Effect.runPromise(
    Effect.provideContext(arena.releaseStoppedWork(decodeURIComponent(match[1]) as SessionID), context),
  )
}

async function boundary(
  request: Request,
  handler: (request: Request) => Promise<Response>,
  context: Context.Context<never>,
) {
  if (!allowed(request)) return unauthorized()
  const requestURL = new URL(request.url)
  const requestPath = requestURL.pathname.replace(/\/+$/, "") || "/"
  if (request.method === "GET" && requestPath === "/global/health") {
    return Response.json({ healthy: true, version: opencodeVersion })
  }
  if ((requestPath === "/doc" || requestPath === "/openapi.json") && process.env.OPENCODE_ARENA_ENABLE_DOCS !== "1") {
    return unauthorized()
  }
  const guard = await protectedSessionMutation(request, requestPath, context)
  if (guard instanceof Response) return guard
  if (guard === "unchanged") return new Response(null, { status: 204 })
  if (guard === "refuse") {
    return arenaRefusal(
      "This chat has an unresolved battle. Wait for it to finish, then vote or discard it before you change the agent, the model, or the conversation.",
      400,
    )
  }
  await stopNormalTurnWork(request, requestPath, context)
  const refused = await prepareCompaction(request, requestPath, context)
  if (refused) return refused
  const prepared = await prepareNativePrompt(request, context)
  if (prepared instanceof Response) return prepared
  const preparedRequest = prepared instanceof Request ? prepared : prepared.request
  const response = await handler(preparedRequest)
  await releaseStoppedWork(request, requestPath, response, context)
  if (!(prepared instanceof Request) && prepared.admission && !response.ok) {
    await prepared.revert?.().catch(() => undefined)
    try {
      const arena = Context.getUnsafe(context, ArenaService.Service)
      await Effect.runPromise(Effect.provideContext(arena.recordNormalTurn(prepared.admission), context))
    } catch {
      // Preserve the route's failure. The reconciliation path also releases the reservation.
    }
  }
  const pathname = requestPath
  if (pathname !== "/api" && !pathname.startsWith("/api/")) return response
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
  if (contentType.includes("text/event-stream")) return sanitizeSse(response)
  if (contentType.includes("application/json")) {
    if (requestPath === "/api/model" || requestPath === "/api/provider") return sanitizeCatalogJson(response)
    return sanitizeJson(response)
  }
  return response
}

/**
 * Every experimental flag turned off, in `OPENCODE_FLAGS` form. The engine has no release channel, so flags start off,
 * but `experimental.<flag>` or `experimental.all_flags` in a user's or project's opencode.json would turn them on, and
 * a contestant's winning edit can put that file in the project. Full Code Mode, machines, artifacts and the rest change
 * what contestants can do. `OPENCODE_FLAGS` outranks config.
 */
export const engineFlags = Object.keys(ConfigFlag.registry)
  .map((key) => `-${key}`)
  .join(",")

/** The options the engine's route graph runs with. */
export function routeOptions(options: ServerOptions): ServerOptions {
  return {
    ...databaseOptions(options),
    // Arena supplies its two opaque models through the Arena provider. Avoid the
    // upstream models.dev fetch, which adds latency and can fail before the daemon
    // reaches its authenticated native boundary. Explicit test/CLI options may opt in.
    // Skip the bundled copy too: Arena removes every provider it lists, and the parsed
    // list stays in memory for the engine's life.
    models: { fetch: false, snapshot: false, ...options.models },
    // OpenCode 2.3 falls back to CLAUDE.md in a directory without an AGENTS.md and to
    // ~/.claude/CLAUDE.md without a global AGENTS.md. With imports, the user's switches decide
    // whether a project's or their own files load (`config/imported-setup.ts` in core); without
    // them only AGENTS.md loads, so a user's personal Claude Code instructions never reach both
    // contestants unasked.
    instructions: { claude: Boolean(process.env.AGENT_DUEL_IMPORTED_CONFIG), ...options.instructions },
    // The daemon has its own private control-token boundary. Do not enable
    // upstream Basic-auth middleware on the embedded route graph.
    password: undefined,
    app: { version: opencodeVersion, ...(options.app ?? {}) },
    config: {
      // The daemon imports the user's Claude Code, Codex and OpenCode setup into this root, behind their switches
      // (`packages/server/src/server/agent-plugins/`).
      imported: process.env.AGENT_DUEL_IMPORTED_CONFIG,
      // The user's own OpenCode config, the system config dir and MDM preferences never reach the engine: a provider
      // policy in them removed Arena's provider, and a plugin in them ran inside both contestants.
      userConfig: false,
      // A side's own opencode.json and .opencode dir never load; both sides load their checkout's config.
      slots: engineSlots,
      ...options.config,
    },
  }
}

/** A battle slot's path below its checkout, `.agent-duel/worktrees/<chat>/<slot>`, for `config.slots`. */
export const engineSlots = `${LOCAL_STATE_DIRNAME.replaceAll(".", "\\.")}/worktrees/${SLOT_PATH_PATTERN}`

/**
 * Well-known config comes from an organization the user signed in to with `opencode auth login <url>`, and the engine
 * imported those sources from their OpenCode credentials. It carries the organization's providers, MCP servers and
 * policies, so it is turned off like the user's own config.
 */
const noWellKnown = WellKnown.node.replace(
  Layer.succeed(
    WellKnown.Service,
    WellKnown.Service.of({
      entries: () => Effect.succeed([]),
      snapshot: () => [],
      refresh: () => Effect.succeed(false),
      add: (origin) => Effect.fail(new Error(`Agent Duel does not load well-known config: ${origin}`)),
      remove: () => Effect.void,
      resolve: () => Effect.succeed([]),
      cached: () => Effect.succeed([]),
      clearCached: () => Effect.void,
    }),
  ),
)

/**
 * Code Mode scripts can call the engine's own API with `fetch("opencode://…")` since OpenCode 2.7. It lists, reads,
 * prompts and deletes any session, so a contestant could reach the other side, and it skips this server's `boundary`.
 * Core compares against its own `unavailable` object to leave the API out of the model's instructions too.
 */
const noCodeModeApi = CodeModeApi.node.replace(Layer.succeed(CodeModeApi.Service, CodeModeApi.unavailable))

/**
 * Since OpenCode 2.7 a child agent's report waits until the child's background commands end, and its job runs as
 * long. A dev server the child leaves for Preview never ends, so its side would never finish. Here a child reports
 * when its turn ends; a command that ends later wakes the child, which reports again, and `awaitedShells` decides
 * which commands a side waits for. Only that hold reads `unacknowledgedBackground`.
 */
const childReportsWithoutCommands = Job.node.replace(
  makeGlobalNode({
    service: Job.Service,
    layer: Layer.effect(
      Job.Service,
      Effect.map(Job.make, (jobs) =>
        Job.Service.of({
          ...jobs,
          unacknowledgedBackground: jobs.unacknowledgedBackground.pipe(
            Effect.map((items) => items.filter((item) => item.recovery.kind !== "shell")),
          ),
        }),
      ),
    ),
    deps: [Database.node, Bus.node],
  }),
)

/** What the engine replaces in OpenCode's standard route graph. */
export const engineReplacements = [noWellKnown, noCodeModeApi, childReportsWithoutCommands]

async function buildRuntime(options: ServerOptions): Promise<Runtime> {
  // Read when each Location's flags are built, so set it before the route graph exists.
  process.env.OPENCODE_FLAGS = engineFlags
  const scope = Scope.makeUnsafe()
  try {
    const routes = createRoutes(
      routeOptions(options),
      () => [],
      engineReplacements,
      Layer.merge(arenaRouteLayer, fenceLegacyEnginesLayer),
    )
    // The V2 route graph does not use the legacy app runtimes that installed Observability.
    // Own the daemon's file logger here so startup, requests and background fibers share its scope.
    const loggedRoutes = process.env.OPENCODE_LOG_FILE ? routes.pipe(Layer.provideMerge(Observability.layer())) : routes
    // The Bun host supplies the platform services at runtime. The official route
    // graph carries a broad inferred environment through its extension layer; keep
    // that implementation detail at this one host boundary.
    const build = Effect.provide(HttpServer.layerServices)(Layer.buildWithScope(loggedRoutes, scope))
    const context = await Effect.runPromise(build)
    const routeHandler = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(context))
    const handler = async (request: Request) => boundary(request, routeHandler, context)
    return { scope, handler }
  } catch (cause) {
    await Effect.runPromise(Scope.close(scope, Exit.fail(cause)).pipe(Effect.ignore))
    throw cause
  }
}

function defaultApp(): ServerApp {
  const fetch = (request: Request) => {
    const pending = currentRuntime
      ? Promise.resolve(currentRuntime)
      : (defaultPending ??= buildRuntime({ app: { version: opencodeVersion } }).then((runtime) => {
          currentRuntime ??= runtime
          return runtime
        }))
    pending.catch(() => {
      defaultPending = undefined
    })
    return pending.then((runtime) => runtime.handler(request))
  }
  return {
    fetch,
    request(input, init) {
      return fetch(input instanceof Request ? input : new Request(new URL(input, "http://localhost"), init))
    },
  }
}

let defaultValue: { app: ServerApp } | undefined
export function Default() {
  return (defaultValue ??= { app: defaultApp() })
}

export async function openapi() {
  return OpenApi.fromApi(Api)
}

export async function dispose() {
  const runtime = currentRuntime
  currentRuntime = undefined
  if (runtime) await Effect.runPromise(Scope.close(runtime.scope, Exit.void))
}

export async function listen(opts: ListenOptions): Promise<Listener> {
  const runtime = await buildRuntime({ ...opts, hostname: undefined, port: undefined })
  // Native event heartbeats are 15 seconds apart; Bun's default idle timeout is 10.
  const server = Bun.serve({ hostname: opts.hostname, port: opts.port, fetch: runtime.handler, idleTimeout: 60 })
  const listenerPort = server.port ?? opts.port
  const listenerUrl = new URL(`http://${opts.hostname}:${listenerPort}`)
  url = listenerUrl
  currentRuntime = runtime
  return {
    hostname: opts.hostname,
    port: listenerPort,
    url: listenerUrl,
    stop: async (close = false) => {
      server.stop(close)
      await Effect.runPromise(Scope.close(runtime.scope, Exit.void))
      if (currentRuntime === runtime) currentRuntime = undefined
      if (url === listenerUrl) url = undefined
    },
  }
}

export * as Server from "./server"
